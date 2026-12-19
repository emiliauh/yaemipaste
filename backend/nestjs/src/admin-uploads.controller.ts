import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename, relative } from 'node:path'
import type { Request, Response } from 'express'
import { AuditService } from './audit.service.js'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { nowSeconds } from './database.service.js'
import { apiError } from './errors.js'
import { MediaPreviewService, type PreviewTokenKind } from './media-preview.service.js'
import { previewImageHeaders, previewStoryboardHeaders, runWithDisconnectAbort } from './preview-http.js'
import { safeRawFileHeaders, sendJsonWithEtag, streamFile } from './serve-file.js'
import { SettingsService } from './settings.service.js'
import { StorageService } from './storage.service.js'
import { WebhookService } from './webhook.service.js'

const CONFIRM_PURGE_UPLOADS = 'PURGE UPLOADS'
const CONFIRM_PURGE_EXPIRED = 'PURGE EXPIRED'
const ADMIN_STREAM_TOKEN_TTL_SECONDS = 7_200

@Controller('auth/admin')
export class AdminUploadsController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
    private readonly mediaPreview: MediaPreviewService,
    private readonly audit: AuditService,
    private readonly webhooks: WebhookService,
  ) {}

  @Get('dashboard')
  dashboard(@Req() request: Request, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    const uploadStats = this.storage.adminUploadStats()
    const userCounts = this.auth.userSummaryCounts()
    const { summary } = this.webhooks.healthState()
    const payload = {
      ...uploadStats,
      ...userCounts,
      recent_uploads: this.storage.recentAdminUploads(10),
      recent_audit: this.audit.recent(20),
      failed_webhook_deliveries: this.webhooks.recentFailedDeliveries(10),
      webhook_failure_summary: summary,
      config_status: {
        upload_path: this.storage.uploadRoot,
        max_content_length_bytes: this.config.value.maxContentLength,
        max_upload_dir_size_bytes: this.config.value.maxUploadDirSize ?? null,
        delete_expired_files_enabled: true,
        registration_enabled: this.settings.registrationEnabled(),
      },
    }
    return sendJsonWithEtag(request, response, payload)
  }

  @Get('uploads')
  uploads(
    @Req() request: Request,
    @Res() response: Response,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
    @Query('q') q?: string,
    @Query('owner') owner?: string,
    @Query('kind') kind?: string,
  ) {
    this.auth.requireJwtAdmin(request)
    const parsedPage = page != null && /^\d+$/.test(page) ? Number(page) : undefined
    const parsedSize = pageSize != null && /^\d+$/.test(pageSize) ? Number(pageSize) : undefined
    const data = this.storage.listAdminUploads({
      page: parsedPage,
      pageSize: parsedSize,
      q,
      owner,
      kind,
    })
    return sendJsonWithEtag(request, response, data)
  }

  private signAdminStreamToken(canonicalPath: string, expiresAt: number): string {
    return createHmac('sha256', `${this.auth.jwtSecret}:admin-stream`)
      .update(`${expiresAt}\0${canonicalPath}`)
      .digest('hex')
  }

  private verifyAdminStreamToken(token: string, canonicalPath: string): boolean {
    const dot = token.indexOf('.')
    if (dot <= 0) return false
    const expRaw = token.slice(0, dot)
    const sigHex = token.slice(dot + 1)
    if (!/^\d+$/.test(expRaw) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
    const expiresAt = Number(expRaw)
    if (!Number.isSafeInteger(expiresAt) || expiresAt < nowSeconds()) return false
    const expectedHex = this.signAdminStreamToken(canonicalPath, expiresAt)
    return timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedHex, 'hex'))
  }

  @Post('uploads/stream-token')
  @HttpCode(200)
  createUploadStreamToken(@Req() request: Request, @Body() body: { path?: unknown }) {
    this.auth.requireJwtAdmin(request)
    if (typeof body?.path !== 'string' || !body.path.trim()) throw apiError(400, 'path is required')
    const file = this.storage.resolveAdminPath(body.path, false)
    if (!existsSync(file) || !statSync(file).isFile()) throw apiError(404, 'File not found')
    const canonicalPath = relative(this.storage.uploadRoot, file)
    const expiresAt = nowSeconds() + ADMIN_STREAM_TOKEN_TTL_SECONDS
    const streamToken = `${expiresAt}.${this.signAdminStreamToken(canonicalPath, expiresAt)}`
    return { stream_token: streamToken, expires_at: expiresAt }
  }

  private resolveAdminPreviewFile(
    request: Request,
    path: string | undefined,
    kind: PreviewTokenKind | 'storyboard',
    previewToken?: string,
  ): { file: string; canonicalPath: string; displayName: string } {
    if (!this.auth.rateLimit(`preview:admin:${request.ip}`, 360, 60_000)) throw apiError(429, 'Too many preview requests')
    if (!path) throw apiError(400, 'path is required')
    const file = this.storage.resolveAdminPath(path, false)
    const canonicalPath = this.mediaPreview.canonicalPathFor(file)
    if (request.headers.authorization) {
      this.auth.requireJwtAdmin(request)
    } else if ((kind === 'thumb' || kind === 'sprite') && previewToken) {
      if (!this.mediaPreview.verifyPreviewToken(kind, previewToken, canonicalPath)) {
        throw apiError(401, 'Unauthorized')
      }
    } else {
      throw apiError(401, 'Unauthorized')
    }
    if (!existsSync(file) || !statSync(file).isFile()) throw apiError(404, 'File not found')
    const baseName = basename(file)
    if (/\.rpenc(?:\.\d{10,})?$/i.test(baseName)) {
      throw apiError(415, 'Encrypted files do not support server previews')
    }
    const row = this.storage.findUploadByPath(file)
    return {
      file,
      canonicalPath,
      displayName: row?.displayName ?? baseName,
    }
  }

  @Get('uploads/thumb')
  async uploadThumb(
    @Req() request: Request,
    @Res() response: Response,
    @Query('path') path?: string,
    @Query('pt') pt?: string,
  ) {
    const { file, displayName } = this.resolveAdminPreviewFile(request, path, 'thumb', pt)
    const outcome = await runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getImageThumbnail(file, displayName, { signal, priority: 'high' }),
    )
    if (!outcome.completed) return
    const result = outcome.value
    if (result.kind === 'unsupported') throw apiError(501, 'Thumbnail preview unavailable')
    response.set(previewImageHeaders(result.contentType))
    return streamFile(request, response, result.path)
  }

  @Get('uploads/storyboard/sprite')
  async uploadStoryboardSprite(
    @Req() request: Request,
    @Res() response: Response,
    @Query('path') path?: string,
    @Query('pt') pt?: string,
  ) {
    const { file } = this.resolveAdminPreviewFile(request, path, 'sprite', pt)
    const outcome = await runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboardSprite(file, { signal, priority: 'normal' }),
    )
    if (!outcome.completed) return
    const spritePath = outcome.value
    if (!spritePath) throw apiError(404, 'Storyboard preview unavailable')
    response.set(previewImageHeaders('image/jpeg'))
    return streamFile(request, response, spritePath)
  }

  @Get('uploads/storyboard')
  async uploadStoryboard(@Req() request: Request, @Res() response: Response, @Query('path') path?: string) {
    if (!request.headers.authorization) throw apiError(401, 'Unauthorized')
    const { file } = this.resolveAdminPreviewFile(request, path, 'storyboard')
    const encodedPath = encodeURIComponent(path ?? '')
    const outcome = await runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboard(
        file,
        basename(file),
        token => `/auth/admin/uploads/storyboard/sprite?path=${encodedPath}&pt=${encodeURIComponent(token)}`,
        { signal, priority: 'normal' },
      ),
    )
    if (!outcome.completed) return
    response.set(previewStoryboardHeaders())
    return response.json(outcome.value)
  }

  @Get('uploads/content')
  uploadContent(@Req() request: Request, @Res() response: Response, @Query('path') path?: string, @Query('stream_token') streamToken?: string) {
    if (!path) throw apiError(400, 'path is required')
    const file = this.storage.resolveAdminPath(path, false)
    const canonicalPath = relative(this.storage.uploadRoot, file)
    if (request.headers.authorization) {
      this.auth.requireJwtAdmin(request)
    } else if (!streamToken || !this.verifyAdminStreamToken(streamToken, canonicalPath)) {
      throw apiError(401, 'Unauthorized')
    }
    if (!existsSync(file) || !statSync(file).isFile()) throw apiError(404, 'File not found')
    const name = basename(file)
    response.set({
      ...safeRawFileHeaders(this.storage.contentType(name), name, false),
      ...(streamToken ? { 'Referrer-Policy': 'no-referrer' } : {}),
    })
    return streamFile(request, response, file)
  }

  @Delete('uploads')
  deleteUpload(@Req() request: Request, @Query('path') path?: string) {
    const actor = this.auth.requireJwtAdmin(request)
    if (!path) throw apiError(400, 'path is required')
    const bytes = this.storage.removeAdminFile(this.storage.resolveAdminPath(path))
    if (!bytes) throw apiError(404, 'File not found')
    this.audit.record(actor.username, 'admin.upload.delete', path, 'success')
    return { detail: 'Upload deleted', bytes_removed: bytes }
  }

  @Post('uploads/bulk-delete')
  @HttpCode(200)
  bulkDelete(@Req() request: Request, @Body() body: { paths?: unknown; confirmation?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_UPLOADS) {
      throw apiError(400, 'Confirmation text mismatch')
    }
    if (body?.paths !== undefined && (!Array.isArray(body.paths) || body.paths.some(item => typeof item !== 'string'))) {
      throw apiError(400, 'paths must be an array of strings')
    }
    let deleted = 0
    let bytes = 0
    const errors: any[] = []
    for (const path of (body?.paths as string[] | undefined) ?? []) {
      try {
        const size = this.storage.removeAdminFile(this.storage.resolveAdminPath(path))
        if (!size) throw new Error('File not found')
        deleted++
        bytes += size
      } catch (error) {
        errors.push({ path, error: String(error) })
      }
    }
    this.audit.record(actor.username, 'admin.uploads.bulk_delete', null, 'success')
    return { deleted, bytes_removed: bytes, errors }
  }

  @Post('uploads/purge-expired')
  @HttpCode(200)
  purgeExpired(@Req() request: Request, @Body() body: { confirmation?: unknown }) {
    const actor = this.auth.requireJwtAdmin(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_EXPIRED) {
      throw apiError(400, 'Confirmation text mismatch')
    }
    const result = this.storage.purgeExpiredAdmin()
    this.audit.record(actor.username, 'admin.uploads.purge_expired', null, 'success')
    return result
  }
}
