import { Body, CanActivate, Controller, Delete, ExecutionContext, Get, Headers, HttpCode, HttpException, Injectable, Param, Post, Put, Query, Req, Res, UploadedFiles, UseGuards, UseInterceptors } from '@nestjs/common'
import { AnyFilesInterceptor } from '@nestjs/platform-express'
import type { Request, Response } from 'express'
import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { basename } from 'node:path'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { apiError } from './errors.js'
import { requestPinnedHttp, assertSafeRedirect, validateRedirectTarget } from './safe-http.js'
import { safeRawFileHeaders, sendJsonWithEtag, streamFile } from './serve-file.js'
import { isPreviewAbortError, MediaPreviewService, type PreviewTokenKind } from './media-preview.service.js'
import { StorageService, maxLinkBytes, type LocatedFile, type StoredFile, type UploadMetadata } from './storage.service.js'
import { diskFull, maxUploadFiles, removeTempFile, saveRemoteBody, sha256File, tempFilePath, uploadOverheadBytes, uploadSizeLimit } from './temp-files.js'

function flag(value: unknown) { return ['1', 'true', 'yes'].includes(String(value ?? '').trim().toLowerCase()) }
function jsonBody(value: unknown): Record<string, any> {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value as Record<string, any> : {}
  try { const parsed = JSON.parse(value); return parsed && typeof parsed === 'object' ? parsed : {} } catch { return {} }
}

function html(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character] ?? character))
}

/** Normalize a stored accent color into a 6-digit lowercase hex (#rrggbb) usable by
 *  crawler theme-color tags (Discord ignores non-hex or short values). Returns '' when absent/invalid. */
function accentThemeColor(value: unknown): string {
  let v = String(value ?? '').trim()
  if (!v) return ''
  v = v.replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split('').map(c => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(v)) return ''
  return '#' + v.toLowerCase()
}

type UploadPart = { fieldname: string; buffer?: Buffer; path?: string; originalname: string }

async function remoteTarget(part: UploadPart): Promise<URL> {
  const size = part.path ? (await stat(part.path)).size : part.buffer?.length ?? 0
  if (size > maxLinkBytes) throw apiError(413, 'url is too long')
  const value = part.path ? await readFile(part.path) : part.buffer ?? Buffer.alloc(0)
  try { return new URL(value.toString('utf8').trim()) } catch { throw apiError(400, 'invalid URL') }
}

async function fetchRemoteFile(start: URL, path: string, timeoutMs: number, maximumBytes: number): Promise<string> {
  let current = start
  for (let attempt = 0; attempt < 5; attempt++) {
    let response: IncomingMessage
    try {
      response = await requestPinnedHttp(current, { method: 'GET', timeoutMs })
    } catch (error) {
      const message = String(error instanceof Error ? error.message : error)
      if (message.includes('private')) throw apiError(403, 'remote uploads cannot target private addresses')
      if (message.includes('credentials') || message.includes('HTTP(S)')) throw apiError(400, 'remote upload URL must be public HTTP(S) without credentials')
      throw apiError(400, 'could not resolve remote URL')
    }
    const status = response.statusCode ?? 0
    if (status >= 300 && status < 400) {
      const locationHeader = response.headers.location
      const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
      response.resume()
      if (!location) throw apiError(502, 'remote upload redirect is invalid')
      let nextUrl: URL
      try { nextUrl = new URL(location, current) } catch { throw apiError(502, 'remote upload redirect is invalid') }
      try {
        assertSafeRedirect(current, nextUrl)
      } catch (error) {
        const message = String(error instanceof Error ? error.message : error)
        if (message.includes('private')) throw apiError(403, 'remote uploads cannot target private addresses')
        throw apiError(400, 'remote upload redirect is invalid')
      }
      current = nextUrl
      continue
    }
    if (status < 200 || status >= 300) {
      response.resume()
      throw apiError(502, 'remote upload failed')
    }
    await saveRemoteBody(response, path, maximumBytes).catch(error => {
      if (error instanceof HttpException) throw error
      throw error?.code === 'ENOSPC' ? diskFull() : apiError(502, 'remote upload failed')
    })
    return basename(current.pathname) || 'file'
  }
  throw apiError(502, 'too many remote upload redirects')
}

/** Runs before Multer so a rejected client never gets a byte onto disk. Length checks only reject what can't possibly fit; store() has the exact ones. */
@Injectable()
class UploadAccessGuard implements CanActivate {
  constructor(private readonly auth: AuthService, private readonly storage: StorageService) {}

  canActivate(context: ExecutionContext) {
    const http = context.switchToHttp()
    const request = http.getRequest<Request & { [uploadSizeLimit]?: number }>()
    try {
      this.auth.requireUploadAccess(request)
      const limit = this.auth.fileSizeLimit()
      const length = Number(request.headers['content-length'])
      if (limit != null && length > limit * maxUploadFiles + uploadOverheadBytes) throw apiError(413, 'file exceeds the configured file size limit')
      const remaining = this.storage.remainingQuota()
      if (remaining != null && length > remaining + uploadOverheadBytes) throw apiError(507, 'upload directory size limit exceeded')
      request[uploadSizeLimit] = limit
      return true
    } catch (error) {
      // The body stays unread, so don't let it hold the connection open.
      http.getResponse<Response>().set('Connection', 'close')
      throw error
    }
  }
}

@Controller()
export class ApiController {
  constructor(
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly storage: StorageService,
    private readonly mediaPreview: MediaPreviewService,
  ) {}

  @Get('/')
  index(@Res() response: Response) {
    const page = this.config.value.landingPage
    if (page?.file) {
      try { return response.type(page.contentType ?? 'text/plain; charset=utf-8').send(readFileSync(page.file, 'utf8')) } catch { return response.redirect(302, 'https://github.com/emiliauh/yaemipaste') }
    }
    if (page?.text != null) return response.type(page.contentType ?? 'text/plain; charset=utf-8').send(page.text)
    return response.redirect(302, 'https://github.com/emiliauh/yaemipaste')
  }

  @Get('version')
  version(@Req() request: Request) {
    if (!this.auth.uploadToken(request)) throw apiError(401, 'Unauthorized')
    if (!this.config.value.exposeVersion) throw apiError(404, '')
    return `${process.env.npm_package_version || '0.1.0'}\n`
  }

  @Get('list')
  list(@Req() request: Request, @Res() response: Response) {
    const token = this.auth.uploadToken(request)
    if (!token) throw apiError(401, 'Unauthorized')
    if (!this.config.value.exposeList) throw apiError(404, '')
    return sendJsonWithEtag(request, response, this.storage.listFiles(this.storage.rootForToken(token)))
  }

  @Get('pins')
  pins(@Req() request: Request) {
    const token = this.auth.uploadToken(request)
    if (!token) throw apiError(401, 'Unauthorized')
    return { pins: this.storage.readPins(token) }
  }

  @Put('pins')
  updatePins(@Req() request: Request, @Body() body: { pins?: unknown }) {
    const token = this.auth.uploadToken(request)
    if (!token) throw apiError(401, 'Unauthorized')
    if (!Array.isArray(body?.pins)) throw apiError(400, 'pins must be an array of strings')
    if (body.pins.length > 500) throw apiError(400, 'Too many pinned files (max 500)')
    if (body.pins.some(item => typeof item !== 'string' || item.length > 512)) throw apiError(400, 'Invalid pin entry')
    const pins = body.pins.map(value => value.trim()).filter(Boolean)
    this.storage.writePins(token, pins)
    return { pins: this.storage.readPins(token) }
  }

  @Get('resolve/:token')
  resolve(@Param('token') token: string) {
    const resolved = this.storage.resolveToken(token)
    return { file_name: resolved.fileName, raw_path: resolved.rawPath, uploader: resolved.uploader ?? null }
  }

  @Get('token-owner')
  tokenOwner(@Req() request: Request) {
    if (!this.auth.rateLimit(`token-owner:${request.ip}`, 30, 60_000)) throw apiError(429, 'Too many token checks')
    const token = this.auth.tokenForRequest(request)
    const user = token ? this.auth.userByToken(token) : undefined
    if (!user) throw apiError(404, 'token not found')
    return { username: user.username }
  }

  @Get('meta/:file')
  publicMeta(@Req() request: Request, @Res() response: Response, @Query('raw') _raw: string, @Query('download') _download: string) {
    const requested = String(request.params.file ?? '')
    const located = this.storage.locate(requested, this.auth.uploadToken(request))
    if (!['file', 'oneshot'].includes(located.kind)) throw apiError(404, 'file is not found or expired :(')
    const meta = this.storage.metadataFor(located)
    const stat = this.storage.fileStat(located)
    return response.set({
      'Cache-Control': 'no-store',
      'CDN-Cache-Control': 'no-store',
      'Cloudflare-CDN-Cache-Control': 'no-store',
    }).json({
      file_name: requested,
      display_name: meta?.display_name ?? requested,
      uploader: meta?.uploader ?? 'Unknown (token user)',
      source: meta?.source ?? null,
      upload_date_utc: new Date(Math.floor(stat.birthtimeMs / 1000) * 1000).toISOString(),
      download_name: meta?.display_name ?? requested,
      file_size: stat.size,
      mime_type: this.storage.contentType(requested),
    })
  }

  @Get('file/:token/:mode')
  fileRoute(@Req() _request: Request, @Res() response: Response, @Headers('x-preview-embed') previewEmbed?: string, @Query('embed') embed?: string) {
    const token = String(_request.params.token).split('+')[0]
    const mode = String(_request.params.mode)
    if (!['preview', 'raw', 'download'].includes(mode)) throw apiError(404, 'file is not found or expired :(')
    const resolved = this.storage.resolveToken(token)
    const acceptsHtml = String(_request.headers.accept ?? '').includes('text/html')
    if ((mode === 'raw' || mode === 'download') && resolved.fileName.endsWith('.rpenc') && acceptsHtml && !_request.headers.range) {
      return response.redirect(302, `/file/${_request.params.token}/preview`)
    }
    // Keep canonical raw links direct. This makes /file/<token>/raw usable by
    // media crawlers and clients that do not follow SPA redirects (Discord).
    if (mode === 'raw') return this.serve(_request, response, resolved.fileName, '1', '')
    if (mode === 'preview' && (flag(previewEmbed) || flag(embed) || String(_request.headers.accept ?? '').includes('text/html'))) {
      return this.previewEmbed(response, token, resolved.fileName, resolved.uploader, resolved.located)
    }
    return response.redirect(302, this.storage.publicPath(resolved.fileName))
  }

  private previewEmbed(response: Response, token: string, fileName: string, uploader: string | undefined, located: ReturnType<StorageService['locate']>) {
    const metadata = this.storage.metadataFor(located)
    const stat = this.storage.fileStat(located)
    const displayName = metadata?.display_name ?? fileName
    const contentType = this.storage.contentType(displayName)
    const origin = this.config.value.publicUrl
    const previewUrl = `${origin}/file/${encodeURIComponent(token)}/preview`
    // Social crawlers need a public URL that resolves directly to the media.
    // The canonical token route works through both the bundled Nginx proxy
    // and split-host reverse proxies without a query-string redirect.
    const rawUrl = `${origin}/file/${encodeURIComponent(token)}/raw`
    const description = `${contentType} · ${stat.size.toLocaleString('en-US')} bytes${uploader ? ` · ${uploader}` : ''}`
    const isImage = contentType.startsWith('image/')
    const isVideo = contentType.startsWith('video/')
    const isAudio = contentType.startsWith('audio/')
    const mediaType = isVideo ? 'video.other' : isAudio ? 'music.song' : 'website'
    const imageMeta = isImage
      ? `<meta property="og:image" content="${html(rawUrl)}"><meta property="og:image:url" content="${html(rawUrl)}"><meta property="og:image:secure_url" content="${html(rawUrl)}"><meta property="og:image:type" content="${html(contentType)}"><meta property="og:image:alt" content="${html(displayName)}">`
      : ''
    const videoMeta = isVideo
      ? `<meta property="og:video" content="${html(rawUrl)}"><meta property="og:video:secure_url" content="${html(rawUrl)}"><meta property="og:video:type" content="${html(contentType)}">`
      : ''
    const audioMeta = isAudio
      ? `<meta property="og:audio" content="${html(rawUrl)}"><meta property="og:audio:secure_url" content="${html(rawUrl)}"><meta property="og:audio:type" content="${html(contentType)}">`
      : ''
    const themeColor = accentThemeColor(this.auth.settings().accent_color)
    const themeColorMeta = themeColor ? `<meta name="theme-color" content="${themeColor}">` : ''
    const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${html(displayName)} · yaemipaste</title>${themeColorMeta}<meta name="description" content="${html(description)}"><link rel="canonical" href="${html(previewUrl)}"><meta property="og:type" content="${mediaType}"><meta property="og:title" content="${html(displayName)}"><meta property="og:description" content="${html(description)}"><meta property="og:url" content="${html(previewUrl)}">${imageMeta}${videoMeta}${audioMeta}<meta name="twitter:card" content="${isImage ? 'summary_large_image' : 'summary'}"><meta name="twitter:title" content="${html(displayName)}"><meta name="twitter:description" content="${html(description)}">${isImage ? `<meta name="twitter:image" content="${html(rawUrl)}">` : ''}</head><body><main><h1>${html(displayName)}</h1><p>${html(description)}</p><p><a href="${html(previewUrl)}">Open preview</a></p></main></body></html>`
    return response.status(200).set({
      'Cache-Control': 'no-store',
      'CDN-Cache-Control': 'no-store',
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      Vary: 'Accept, User-Agent',
    }).send(body)
  }

  private async runWithDisconnectAbort<T>(
    response: Response,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<{ completed: true; value: T } | { completed: false }> {
    const controller = new AbortController()
    const onClose = () => {
      if (!response.writableEnded) controller.abort()
    }
    response.on('close', onClose)
    try {
      const value = await task(controller.signal)
      return { completed: true, value }
    } catch (error) {
      if (controller.signal.aborted || isPreviewAbortError(error)) {
        if (!response.headersSent && !response.writableEnded && !response.destroyed) {
          response.status(499).end()
        }
        return { completed: false }
      }
      throw error
    } finally {
      response.off('close', onClose)
    }
  }

  @Get('preview/thumb/:file')
  async previewThumb(@Req() request: Request, @Res() response: Response, @Query('pt') pt?: string) {
    const requested = String(request.params.file ?? '')
    const located = this.locateForPreview(request, requested, 'thumb', pt)
    const meta = this.storage.metadataFor(located)
    const displayName = meta?.display_name ?? requested
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getImageThumbnail(located.path, displayName, { signal, priority: 'high' }),
    )
    if (!outcome.completed) return
    const result = outcome.value
    if (result.kind === 'unsupported') throw apiError(501, 'Thumbnail preview unavailable')
    response.set({
      'Content-Type': result.contentType,
      'Cache-Control': 'private, max-age=3600',
      Vary: 'Authorization',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    return streamFile(request, response, result.path)
  }

  @Get('preview/storyboard/:file/sprite')
  async previewStoryboardSprite(@Req() request: Request, @Res() response: Response, @Query('pt') pt?: string) {
    const requested = String(request.params.file ?? '')
    const located = this.locateForPreview(request, requested, 'sprite', pt)
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboardSprite(located.path, { signal, priority: 'normal' }),
    )
    if (!outcome.completed) return
    const spritePath = outcome.value
    if (!spritePath) throw apiError(404, 'Storyboard preview unavailable')
    response.set({
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'private, max-age=3600',
      Vary: 'Authorization',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    return streamFile(request, response, spritePath)
  }

  @Get('preview/storyboard/:file')
  async previewStoryboard(@Req() request: Request, @Res() response: Response) {
    const requested = String(request.params.file ?? '')
    if (!request.headers.authorization) throw apiError(401, 'Unauthorized')
    const located = this.locateForPreview(request, requested, 'storyboard')
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboard(located.path, requested, undefined, { signal, priority: 'normal' }),
    )
    if (!outcome.completed) return
    response.set({
      'Cache-Control': 'private, no-store',
    })
    return response.json(outcome.value)
  }

  private locateForPreview(
    request: Request,
    requested: string,
    kind: PreviewTokenKind | 'storyboard',
    previewToken?: string,
  ): LocatedFile {
    if (!this.auth.rateLimit(`preview:${request.ip}`, 360, 60_000)) throw apiError(429, 'Too many preview requests')
    let located: LocatedFile
    if (request.headers.authorization) {
      const token = this.auth.uploadToken(request)
      if (!token) throw apiError(401, 'Unauthorized')
      located = this.storage.locate(requested, token)
    } else if ((kind === 'thumb' || kind === 'sprite') && previewToken) {
      const matched = this.storage
        .locateFileCandidates(requested)
        .find(candidate => this.mediaPreview.verifyPreviewToken(kind, previewToken, this.mediaPreview.canonicalPathFor(candidate.path)))
      if (!matched) throw apiError(401, 'Unauthorized')
      located = matched
    } else {
      throw apiError(401, 'Unauthorized')
    }

    if (located.kind !== 'file') throw apiError(404, 'file is not found or expired :(')
    if (/\.rpenc(?:\.\d{10,})?$/i.test(requested) || /\.rpenc(?:\.\d{10,})?$/i.test(located.name)) {
      throw apiError(415, 'Encrypted files do not support server previews')
    }
    return located
  }

  @Get(':id/:name')
  shortFile(@Req() request: Request, @Res() response: Response, @Query('raw') raw: string, @Query('download') download: string) {
    const id = String(request.params.id)
    const name = String(request.params.name)
    const resolvedName = name === 'file' ? id : name.startsWith('file.') ? `${id}.${name.slice(5)}` : `${id}.${name}`
    return this.serve(request, response, resolvedName, raw, download)
  }

  @Get(':file')
  file(@Req() request: Request, @Res() response: Response, @Query('raw') raw: string, @Query('download') download: string) {
    return this.serve(request, response, String(request.params.file ?? ''), raw, download)
  }

  private serve(request: Request, response: Response, requested: string, raw: string, download: string) {
    const located = this.storage.locate(requested, this.auth.uploadToken(request))
    const forceRaw = flag(raw)
    const forceDownload = flag(download)
    if ((located.kind === 'url' || located.kind === 'oneshot_url')) {
      const destination = validateRedirectTarget(this.storage.read(located).toString('utf8'))
      if (located.kind === 'oneshot_url' && request.method !== 'HEAD') this.storage.renameForOneshot(located)
      return response.redirect(302, destination)
    }
    const acceptsHtml = String(request.headers.accept ?? '').includes('text/html')
    if (!forceRaw && !forceDownload && acceptsHtml && !located.name.endsWith('.rpenc')) {
      const dot = requested.indexOf('.')
      const fileToken = encodeURIComponent(dot < 0 ? requested : requested.slice(0, dot))
      return response.status(302).set({ 'Location': `${this.config.value.publicUrl}/file/${fileToken}/preview`, 'Cache-Control': 'no-store', Vary: 'Accept' }).send()
    }
    const meta = this.storage.metadataFor(located)
    const rawMime = this.storage.contentType(meta?.display_name ?? requested)
    const downloadName = basename(meta?.display_name ?? requested).replace(/[\u0000-\u001f\u007f"]/g, '') || 'file'
    response.set(safeRawFileHeaders(rawMime, downloadName, forceDownload))
    return streamFile(request, response, located.path, located.kind === 'oneshot' ? this.oneshotDelivery(located) : undefined)
  }

  /** These run outside any request handler, and a concurrent download may have got there first. */
  private oneshotDelivery(located: ReturnType<StorageService['locate']>) {
    let consumed = false
    return {
      sending: () => { try { this.storage.renameForOneshot(located); consumed = true } catch { /* already consumed or removed */ } },
      failed: () => { try { if (consumed) this.storage.restoreOneshot(located) } catch { /* removed meanwhile */ } },
    }
  }

  @Post('/')
  @HttpCode(200)
  @UseGuards(UploadAccessGuard)
  @UseInterceptors(AnyFilesInterceptor())
  async upload(@Req() request: Request, @Res() response: Response, @UploadedFiles() files?: UploadPart[]) {
    const tempPaths = (files ?? []).flatMap(file => file.path ?? [])
    // The body is in. The client now just waits, which may be a long, silent remote fetch or hash.
    request.socket.setTimeout(0)
    try {
      const token = this.auth.requireUploadAccess(request)
      const owner = this.auth.uploadOwner(request)
      const body = request.body ?? {}
      const meta = jsonBody(body.meta)
      const source = String(body.source ?? meta.source ?? (String(request.headers['x-upload-client'] ?? '').toLowerCase() === 'sharex' ? 'ShareX' : '')).trim()
      const metadata: UploadMetadata = {
        keep_file_name: flag(body.keepFileName ?? body.keep_file_name ?? meta.keepFileName ?? meta.keep_file_name),
        original_name: String(body.originalName ?? body.original_name ?? meta.originalName ?? meta.original_name ?? ''),
        uploader: owner,
        source,
        password_salt: String(body.passwordSalt ?? body.password_salt ?? meta.passwordSalt ?? meta.password_salt ?? ''),
      }
      const expiry = this.storage.parseExpiry(String(request.headers.expire ?? ''))
      const rawHeaderName = Array.isArray(request.headers.filename) ? request.headers.filename[0] : request.headers.filename
      const headerName = rawHeaderName ? String(rawHeaderName) : undefined
      const results: string[] = []
      const candidates: UploadPart[] = files?.length ? files : Object.entries(body).filter(([key]) => ['file', 'remote', 'url', 'oneshot', 'oneshot_url'].includes(key)).map(([fieldname, value]) => ({ fieldname, buffer: Buffer.from(String(value)), originalname: fieldname }))
      if (!candidates.length) throw apiError(400, 'file data not present')
      for (const file of candidates) {
        const field = String(file.fieldname)
        const type: 'file' | 'remote' | 'oneshot' | 'url' | 'oneshot_url' = field === 'remote' || field === 'url' || field === 'oneshot' || field === 'oneshot_url' ? field : 'file'
        let input: Buffer | { path: string } = file.path ? { path: file.path } : file.buffer ?? Buffer.alloc(0)
        let name = file.originalname || 'file'
        if (type === 'remote') {
          if (!this.config.value.remoteUploadsEnabled) throw apiError(403, 'remote uploads are disabled')
          const url = await remoteTarget(file)
          const remotePath = tempFilePath(this.storage.tempRoot)
          tempPaths.push(remotePath)
          name = await fetchRemoteFile(url, remotePath, this.config.value.timeoutMs, Math.min(this.auth.fileSizeLimit() ?? Infinity, this.config.value.maxContentLength ?? Infinity))
          input = { path: remotePath }
        }
        const stored = await this.storage.store(type, input, name, expiry, headerName, metadata, token)
        results.push(`${this.config.value.publicUrl}${this.storage.publicPath(stored.fileName)}\n`)
        this.notifyUploaded(stored, metadata, owner)
        if (type === 'file' || type === 'remote') {
          this.mediaPreview.warmUploadPreview(stored.path, metadata.original_name || stored.fileName)
        }
      }
      return response.type('text/plain').send(results.join(''))
    } finally {
      await Promise.all(tempPaths.map(removeTempFile))
    }
  }

  /** Hashing a large file takes a while, so this never holds up the upload response. */
  private notifyUploaded(stored: StoredFile, metadata: UploadMetadata, owner: string) {
    void (async () => {
      if (!this.auth.hasWebhookFor('file.uploaded')) return
      this.auth.dispatchWebhook('file.uploaded', {
        file: stored.fileName,
        url: `${this.config.value.publicUrl}${this.storage.publicPath(stored.fileName)}`,
        uploader: metadata.uploader || owner,
        source: metadata.source || null,
        size_bytes: stored.size,
        sha256: await sha256File(stored.path).catch(() => null),
      })
    })().catch(() => { /* webhook delivery is best-effort */ })
  }

  @Delete('*file')
  delete(@Req() request: Request) {
    const token = this.auth.deleteToken(request)
    if (!token) throw apiError(401, 'Unauthorized')
    const wildcard = (request.params as Record<string, unknown>).file
    const rawValue = Array.isArray(wildcard) ? wildcard.join('/') : String(wildcard ?? '')
    const rawPath = rawValue.replace(/^\/+/, '')
    const segments = rawPath.split('/')
    const requested = segments.length === 1
      ? segments[0]
      : segments.length === 2
        ? segments[1] === 'file'
          ? segments[0]
          : segments[1].startsWith('file.')
            ? `${segments[0]}.${segments[1].slice(5)}`
            : `${segments[0]}.${segments[1]}`
        : rawPath
    const located = this.storage.locate(requested, token)
    const bytes = this.storage.fileStat(located).size
    this.storage.remove(located)
    this.auth.dispatchWebhook('file.deleted', { file: rawPath, owner: this.auth.userByToken(token)?.username ?? null, bytes_removed: bytes })
    return 'file deleted\n'
  }
}
