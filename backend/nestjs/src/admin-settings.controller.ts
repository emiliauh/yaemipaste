import { Body, Controller, Get, HttpCode, Post, Put, Query, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { AuditService } from './audit.service.js'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { apiError } from './errors.js'
import { PasskeyService } from './passkey.service.js'
import { matchesIfNoneMatch, sendJsonWithEtag } from './serve-file.js'
import { SettingsService } from './settings.service.js'
import { WebhookService } from './webhook.service.js'

@Controller('auth/admin')
export class AdminSettingsController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
    private readonly webhooks: WebhookService,
    private readonly passkeys: PasskeyService,
  ) {}

  @Get('branding-meta')
  brandingMeta(@Res() response: Response) {
    response.set({
      ...this.settingsService.brandingHeaders(),
      'Cache-Control': 'no-cache',
    })
    return response.status(204).end()
  }

  @Get('branding-logo')
  brandingLogo(@Req() request: Request, @Res() response: Response, @Query('v') version?: string) {
    const logo = this.settingsService.brandingLogoBinary()
    if (!logo) throw apiError(404, 'Branding logo not set')
    const cacheControl = version && version === logo.hash
      ? 'public, max-age=31536000, immutable'
      : 'public, no-cache'
    response.set({
      'Content-Type': logo.mime,
      ETag: logo.etag,
      'Cache-Control': cacheControl,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    if (matchesIfNoneMatch(request.headers['if-none-match'], logo.etag)) {
      return response.status(304).end()
    }
    response.setHeader('Content-Length', String(logo.buffer.length))
    return response.end(logo.buffer)
  }

  @Get('public-settings')
  publicSettings(@Req() request: Request, @Res() response: Response) {
    response.set(this.settingsService.brandingHeaders())
    const payload = this.settingsService.publicSettings(this.config.value.passkeysEnabled)
    return sendJsonWithEtag(request, response, payload, 'private, no-cache')
  }

  @Get('claim/status')
  claimStatus() {
    return this.auth.claimStatus()
  }

  @Post('claim/init')
  @HttpCode(200)
  claimInit(@Req() request: Request, @Body() body: { reset?: unknown; ttl_seconds?: unknown }) {
    if (!this.auth.rateLimit(`claim-init:${request.ip}`, 6, 60_000)) throw apiError(429, 'Too many claim initialization attempts')
    this.auth.requireAdminBearer(request)
    return this.auth.claimInit(body)
  }

  @Post('claim')
  @HttpCode(200)
  async claim(@Req() request: Request, @Body() body: { claim_token?: unknown; username?: unknown; password?: unknown; upload_token?: unknown }) {
    if (!this.auth.rateLimit(`claim:${request.ip}`, 8, 60_000)) throw apiError(429, 'Too many claim attempts')
    return await this.auth.claim(body)
  }

  @Get('settings')
  getSettings(@Req() request: Request, @Res() response: Response) {
    this.auth.requireJwtAdmin(request)
    return sendJsonWithEtag(request, response, this.settingsService.safeSettings())
  }

  @Put('settings')
  updateSettings(@Req() request: Request, @Body() body: Record<string, any>) {
    const actor = this.auth.requireJwtAdmin(request)
    const { updatedKeys, passkeysDisabled } = this.settingsService.update(body, actor.username)
    if (passkeysDisabled) this.passkeys.invalidateCeremonies()
    this.auditService.record(actor.username, 'admin.settings.update', null, 'success')
    this.webhooks.dispatchWebhook('admin.settings.updated', { actor: actor.username, keys: updatedKeys })
    return this.settingsService.safeSettings()
  }

  @Get('audit')
  audit(
    @Req() request: Request,
    @Res() response: Response,
    @Query('page') page?: string,
    @Query('page_size') pageSize?: string,
    @Query('q') q?: string,
    @Query('status') status?: string,
  ) {
    this.auth.requireJwtAdmin(request)
    const parsedPage = page != null && /^\d+$/.test(page) ? Number(page) : undefined
    const parsedSize = pageSize != null && /^\d+$/.test(pageSize) ? Number(pageSize) : undefined
    const statusFilter = status === 'success' || status === 'failed' ? status : undefined
    const data = this.auditService.list({
      page: parsedPage,
      pageSize: parsedSize,
      q,
      status: statusFilter,
    })
    return sendJsonWithEtag(request, response, data)
  }
}
