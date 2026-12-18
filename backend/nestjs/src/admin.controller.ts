import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common'
import { compare, hash } from 'bcryptjs'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename, relative } from 'node:path'
import type { Request, Response } from 'express'
import { AuthService } from './auth.service.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import { ConfigService } from './config.service.js'
import { apiError } from './errors.js'
import { isPreviewAbortError, MediaPreviewService, type PreviewTokenKind } from './media-preview.service.js'
import { StorageService } from './storage.service.js'
import { assertPublicHttpUrl } from './safe-http.js'
import { safeRawFileHeaders, sendJsonWithEtag, streamFile } from './serve-file.js'

const CONFIRM_DELETE_USER = 'DELETE USER'
const CONFIRM_PURGE_UPLOADS = 'PURGE UPLOADS'
const CONFIRM_PURGE_EXPIRED = 'PURGE EXPIRED'
const MAX_CLAIM_TTL_SECONDS = 2_592_000
const ADMIN_STREAM_TOKEN_TTL_SECONDS = 7_200

function events(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    throw apiError(400, 'events must be an array of strings')
  }
  return [...new Set(value.map(item => item.trim().toLowerCase()).filter(Boolean))]
}

function preview(value: string) { return value.length <= 8 ? `${value.slice(0, 3)}…` : `${value.slice(0, 4)}…${value.slice(-4)}` }
function webhookUrl(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) throw apiError(400, 'Invalid webhook URL')
  let parsed: URL
  try { parsed = new URL(value) } catch { throw apiError(400, 'Invalid webhook URL') }
  // Delegate to the same blocklist that guards actual delivery (requestPinnedHttp) so this
  // upfront check can never drift out of sync with the real enforcement point.
  try { assertPublicHttpUrl(parsed) } catch { throw apiError(400, 'Webhook URL must use a public HTTP(S) host') }
  return parsed.toString()
}

function parsePositiveId(value: string, label: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw apiError(400, `Invalid ${label} ID`)
  return parsed
}

/** Normalize a stored accent color into a 6-digit lowercase hex (#rrggbb). Returns '' when absent/invalid. */
function accentThemeColor(value: unknown): string {
  let v = String(value ?? '').trim()
  if (!v) return ''
  v = v.replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split('').map(c => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(v)) return ''
  return '#' + v.toLowerCase()
}

/** Sanitize branding title into safe printable ASCII HTML-escaped text for HTTP headers. */
function safeBrandingTitle(value: unknown): string {
  const raw = String(value ?? '').trim() || 'yaemipaste'
  const folded = raw
    .replace(/[\u2013\u2014]/g, '-')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/\s+/g, ' ')
    .trim() || 'yaemipaste'
  return folded.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] ?? c))
}

async function verifyClaimSecret(candidate: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('sha256:')) {
    const expected = Buffer.from(storedHash.slice(7), 'hex')
    const actual = createHash('sha256').update(candidate).digest()
    return expected.length === actual.length && timingSafeEqual(actual, expected)
  }
  if (/^[a-f0-9]{64}$/i.test(storedHash)) {
    const expected = Buffer.from(storedHash, 'hex')
    const actual = createHash('sha256').update(candidate).digest()
    return expected.length === actual.length && timingSafeEqual(actual, expected)
  }
  return await compare(candidate, storedHash)
}

@Controller('auth/admin')
export class AdminController {
  constructor(
    private readonly auth: AuthService,
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly storage: StorageService,
    private readonly mediaPreview: MediaPreviewService,
  ) {}

  private brandingHeaders(settings: Record<string, string>) {
    const publicTitle = settings.public_title?.trim() || settings.app_name?.trim() || 'yaemipaste'
    return {
      'X-Branding-Title': safeBrandingTitle(publicTitle),
      'X-Branding-Accent': accentThemeColor(settings.accent_color),
    }
  }

  @Get('branding-meta')
  brandingMeta(@Res() response: Response) {
    const settings = this.auth.settings()
    response.set({
      ...this.brandingHeaders(settings),
      'Cache-Control': 'no-cache',
    })
    return response.status(204).end()
  }

  @Get('public-settings')
  publicSettings(@Req() request: Request, @Res() response: Response) {
    const settings = this.auth.settings()
    const turnstileSecretConfigured = !!(settings.turnstile_secret_key?.trim() || process.env.TURNSTILE_SECRET_KEY?.trim())
    // Expose the resolved title and accent as headers so a caching reverse proxy
    // (nginx) can inject them into the served SPA shell before first paint.
    response.set(this.brandingHeaders(settings))
    const payload = { app_name: settings.app_name || 'yaemipaste', public_title: settings.public_title || 'yaemipaste', registration_enabled: settings.registration_enabled !== 'false', base_api_url: settings.base_api_url || '', file_size_limit_bytes: Number(settings.file_size_limit_bytes || 0), file_size_limit_unlimited: settings.file_size_limit_unlimited === 'true', upload_access_mode: settings.upload_access_mode === 'public' ? 'public' : 'private', passkeys_enabled: this.auth.passkeysEnabled(), turnstile_site_key: settings.turnstile_site_key || '', turnstile_required: settings.turnstile_enabled === 'true' && !!settings.turnstile_site_key?.trim() && turnstileSecretConfigured, accent_color: settings.accent_color || '', logo_type: settings.logo_type || '', logo_preset: settings.logo_preset || '', branding_logo: settings.branding_logo || '' }
    return sendJsonWithEtag(request, response, payload, 'private, no-cache')
  }

  @Get('claim/status') claimStatus() { return { admin_exists: this.auth.adminExists(), pending_claim: this.auth.pendingClaimExists(), claim_available: !this.auth.adminExists() && this.auth.pendingClaimExists() } }

  @Post('claim/init')
  @HttpCode(200)
  claimInit(@Req() request: Request, @Body() body: { reset?: unknown; ttl_seconds?: unknown }) {
    if (!this.auth.rateLimit(`claim-init:${request.ip}`, 6, 60_000)) throw apiError(429, 'Too many claim initialization attempts')
    this.auth.requireAdminBearer(request)
    if (body?.reset !== undefined && typeof body.reset !== 'boolean') throw apiError(400, 'reset must be a boolean')
    let ttlSeconds = 86_400
    if (body?.ttl_seconds !== undefined) {
      if (typeof body.ttl_seconds !== 'number' || !Number.isSafeInteger(body.ttl_seconds) || body.ttl_seconds < 1 || body.ttl_seconds > MAX_CLAIM_TTL_SECONDS) {
        throw apiError(400, `ttl_seconds must be an integer between 1 and ${MAX_CLAIM_TTL_SECONDS}`)
      }
      ttlSeconds = body.ttl_seconds
    }
    if (this.auth.adminExists()) throw apiError(409, 'An administrator already exists; admin claim tokens are only for the first administrator')
    if (this.auth.pendingClaimExists() && !body?.reset) throw apiError(409, 'A claim token is already pending and cannot be shown again; reset it explicitly if needed')
    const token = randomBytes(64).toString('base64url')
    const tokenHash = 'sha256:' + createHash('sha256').update(token).digest('hex')
    const now = nowSeconds()
    const expires = now + ttlSeconds
    this.db.run('UPDATE admin_claims SET used_at=? WHERE used_at IS NULL', [now])
    this.db.run('INSERT INTO admin_claims (token_hash,created_at,expires_at) VALUES (?,?,?)', [tokenHash, now, expires])
    this.auth.audit('installer', 'admin.claim.init', null, 'success')
    return { token, expires_at: expires, detail: 'Admin claim token generated; it will not be shown again' }
  }

  @Post('claim')
  @HttpCode(200)
  async claim(@Req() request: Request, @Body() body: { claim_token?: unknown; username?: unknown; password?: unknown; upload_token?: unknown }) {
    if (!this.auth.rateLimit(`claim:${request.ip}`, 8, 60_000)) throw apiError(429, 'Too many claim attempts')
    if (typeof body?.claim_token !== 'string' || typeof body?.username !== 'string' || typeof body?.password !== 'string') {
      throw apiError(400, 'claim_token, username, and password must be strings')
    }
    if (body.upload_token !== undefined && typeof body.upload_token !== 'string') throw apiError(400, 'upload_token must be a string')
    const username = body.username.trim().toLowerCase()
    if (this.auth.adminExists()) throw apiError(409, 'Admin access has already been claimed')
    const row = this.db.get<{ id: number; token_hash: string; expires_at: number | null }>('SELECT id,token_hash,expires_at FROM admin_claims WHERE used_at IS NULL ORDER BY id DESC LIMIT 1')
    if (!row) throw apiError(403, 'No active admin claim token')
    if (row.expires_at != null && row.expires_at <= nowSeconds()) throw apiError(403, 'Admin claim token expired')
    if (!body.claim_token || !(await verifyClaimSecret(body.claim_token, row.token_hash))) throw apiError(403, 'Invalid admin claim token')
    const created = await this.auth.claimAdminUser(row.id, username, body.password, body.upload_token ?? '')
    const session = { access_token: this.auth.createJwt(username), paste_token: created.token, username, is_admin: true }
    this.auth.audit(username, 'admin.claim', username, 'success')
    return session
  }

  private actor(request: Request) { return this.auth.requireJwtAdmin(request) }

  private uploadRows() {
    const usersByToken = new Map(this.db.query<{ token: string; username: string }>('SELECT token,username FROM users').map(user => [user.token, user.username]))
    const rows: any[] = []
    for (const item of this.storage.allUploadFiles()) {
      let stat: ReturnType<typeof statSync>
      try { stat = statSync(item.path) } catch { continue }
      const meta = this.storage.metadataForPath(item.path, item.root, item.name)
      const relativePath = relative(this.storage.uploadRoot, item.path).replaceAll('\\', '/')
      const first = relativePath.split('/')[0]
      const isRootStore = item.root === this.storage.uploadRoot
      let dirOwner: string | undefined
      if (!isRootStore) {
        const dirToken = Buffer.from(first, 'base64url').toString()
        dirOwner = usersByToken.get(dirToken)
      }
      const owner = isRootStore ? (meta?.uploader || null) : (dirOwner ?? null)
      const expires = this.storage.expiresAt(item.name)
      const cleanFileName = item.name.replace(/\.\d{10,}$/, '')
      const displayMime = meta?.display_name ? this.storage.contentType(meta.display_name) : 'application/octet-stream'
      const contentType = displayMime !== 'application/octet-stream' ? displayMime : this.storage.contentType(cleanFileName)
      rows.push({ path: relativePath, owner, file_name: item.name, display_name: meta?.display_name ?? null, uploader: meta?.uploader ?? null, source: meta?.source ?? null, size_bytes: stat.size, created_at: Math.floor(stat.birthtimeMs / 1000), expires_at: expires ? Math.floor(expires / 1000) : null, expired: !!expires && expires <= Date.now(), content_type: contentType, password_salt: meta?.password_salt ?? meta?.passwordSalt ?? null })
    }
    return rows.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
  }

  private users(precomputedUploads?: ReturnType<AdminController['uploadRows']>) {
    const uploads = precomputedUploads ?? this.uploadRows()
    const statsByOwner = new Map<string, { count: number; bytes: number }>()
    for (const upload of uploads) {
      if (!upload.owner) continue
      const current = statsByOwner.get(upload.owner)
      if (current) {
        current.count++
        current.bytes += upload.size_bytes
      } else {
        statsByOwner.set(upload.owner, { count: 1, bytes: upload.size_bytes })
      }
    }
    return this.db.query('SELECT id,username,token,created_at,is_admin,suspended_at,suspended_reason FROM users ORDER BY username').map(row => {
      const stats = statsByOwner.get(row.username)
      return { username: row.username, created_at: Number(row.created_at), is_admin: Number(row.is_admin) === 1, suspended_at: row.suspended_at == null ? null : Number(row.suspended_at), suspended_reason: row.suspended_reason ?? null, upload_token_preview: preview(row.token), upload_count: stats?.count ?? 0, disk_usage_bytes: stats?.bytes ?? 0 }
    })
  }

  @Get('dashboard') dashboard(@Req() request: Request) {
    const actor = this.actor(request); const uploads = this.uploadRows(); const users = this.users(uploads)
    const { summary } = this.webhookHealthState()
    this.auth.audit(actor.username, 'admin.dashboard.view', null, 'success')
    return { total_disk_usage_bytes: uploads.reduce((sum, item) => sum + item.size_bytes, 0), upload_count: uploads.length, user_count: users.length, suspended_user_count: users.filter(user => user.suspended_at != null).length, admin_count: users.filter(user => user.is_admin).length, users, recent_uploads: uploads.slice(0, 10), recent_audit: this.db.query('SELECT id,created_at,actor,action,target,status,reason FROM audit_log ORDER BY created_at DESC LIMIT 20'), failed_webhook_deliveries: this.db.query("SELECT id,webhook_id,event,status,status_code,error,created_at,delivered_at,dismissed_at FROM webhook_deliveries WHERE status='failed' AND dismissed_at IS NULL ORDER BY id DESC LIMIT 10"), webhook_failure_summary: summary, config_status: { upload_path: this.storage.uploadRoot, max_content_length_bytes: this.config.value.maxContentLength, max_upload_dir_size_bytes: this.config.value.maxUploadDirSize ?? null, delete_expired_files_enabled: true, registration_enabled: this.auth.registrationEnabled() }, warnings: [] }
  }

  @Get('users') listUsers(@Req() request: Request) { this.actor(request); return this.users() }

  @Post('users')
  @HttpCode(200)
  async createUser(@Req() request: Request, @Body() body: { username?: unknown; password?: unknown; upload_token?: unknown; is_admin?: unknown }) {
    const actor = this.actor(request)
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string') throw apiError(400, 'username and password must be strings')
    if (body.upload_token !== undefined && typeof body.upload_token !== 'string') throw apiError(400, 'upload_token must be a string')
    if (body.is_admin !== undefined && typeof body.is_admin !== 'boolean') throw apiError(400, 'is_admin must be a boolean')
    const created = await this.auth.createUser(body.username, body.password, body.upload_token ?? '', !!body.is_admin)
    this.auth.audit(actor.username, 'admin.user.create', created.username, 'success')
    this.auth.dispatchWebhook('user.created', { username: created.username, is_admin: created.is_admin })
    return { detail: 'User created', username: created.username, upload_token: created.token }
  }

  @Post('registration-tokens')
  @HttpCode(200)
  createRegistrationToken(@Req() request: Request, @Body() body: { label?: unknown; ttl_seconds?: unknown }) {
    const actor = this.actor(request)
    if (body?.label !== undefined && body.label !== null && typeof body.label !== 'string') throw apiError(400, 'label must be a string')
    const rawTtl = body?.ttl_seconds
    const ttlSeconds = rawTtl == null || rawTtl === '' ? undefined : Number(rawTtl)
    if (ttlSeconds != null && (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 0)) throw apiError(400, 'Token expiration must be a non-negative number of seconds')
    const label = String(body?.label ?? '').trim().slice(0, 100) || 'generated'
    const token = this.auth.createRegistrationToken(label, ttlSeconds)
    const expiresAt = this.db.get<{ expires_at: number | null }>('SELECT expires_at FROM registration_tokens WHERE token=?', [token])?.expires_at ?? null
    this.auth.audit(actor.username, 'admin.registration_token.create', label, 'success')
    return { detail: 'Registration token created', token, label, expires_at: expiresAt }
  }

  @Get('registration-tokens')
  listRegistrationTokens(@Req() request: Request) {
    this.actor(request)
    const now = nowSeconds()
    const usersByToken = new Map(this.db.query<{ token: string; username: string; created_at: number }>('SELECT token,username,created_at FROM users').map(user => [user.token, { username: user.username, created_at: Number(user.created_at) }]))
    const rows = this.db.query<{ token: string; label: string | null; created_at: number; expires_at: number | null; revoked_at: number | null }>('SELECT token,label,created_at,expires_at,revoked_at FROM registration_tokens ORDER BY created_at DESC')
    const tokens = rows.map(row => {
      const usedBy = usersByToken.get(row.token)
      const status = row.revoked_at != null
        ? 'revoked'
        : usedBy
          ? 'used'
          : row.expires_at != null && row.expires_at <= now
            ? 'expired'
            : 'available'
      return {
        token_ref: createHash('sha256').update(row.token).digest('hex'),
        label: row.label || 'generated',
        created_at: Number(row.created_at),
        expires_at: row.expires_at == null ? null : Number(row.expires_at),
        revoked_at: row.revoked_at == null ? null : Number(row.revoked_at),
        status,
        used_by: usedBy?.username ?? null,
        used_at: usedBy?.created_at ?? null,
      }
    }).sort((left, right) => {
      const rank = { available: 0, used: 1, expired: 2, revoked: 3 } as Record<string, number>
      return (rank[left.status] - rank[right.status]) || (right.created_at - left.created_at)
    })
    return tokens
  }

  @Delete('registration-tokens/history')
  clearRegistrationTokenHistory(@Req() request: Request) {
    const actor = this.actor(request)
    const result = this.db.run('DELETE FROM registration_tokens WHERE revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?) OR EXISTS (SELECT 1 FROM users WHERE users.token = registration_tokens.token)', [nowSeconds()])
    const removed = Number(result.changes ?? 0)
    this.auth.audit(actor.username, 'admin.registration_token.history.clear', String(removed), 'success')
    return { detail: 'Registration token history cleared', removed }
  }

  @Delete('registration-tokens/:tokenRef')
  revokeRegistrationToken(@Req() request: Request, @Param('tokenRef') tokenRef: string) {
    const actor = this.actor(request)
    const row = this.db.query<{ token: string; expires_at: number | null; revoked_at: number | null }>('SELECT token,expires_at,revoked_at FROM registration_tokens').find(item => createHash('sha256').update(item.token).digest('hex') === tokenRef)
    if (!row) throw apiError(404, 'Registration token not found')
    if (row.revoked_at != null || (row.expires_at != null && row.expires_at <= nowSeconds()) || this.auth.userByToken(row.token)) throw apiError(409, 'Registration token is no longer active')
    this.auth.revokeToken(row.token)
    this.auth.audit(actor.username, 'admin.registration_token.revoke', tokenRef, 'success')
    return { detail: 'Registration token revoked' }
  }

  @Patch('users/:username')
  updateUser(@Req() request: Request, @Param('username') username: string, @Body() body: { suspended?: unknown; suspension_reason?: unknown; is_admin?: unknown }) {
    const actor = this.actor(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Invalid request body')
    const result = this.auth.updateUser(username, body, actor)
    this.auth.audit(actor.username, 'admin.user.update', username, 'success')
    return result
  }

  @Post('users/:username/token')
  @HttpCode(200)
  rotateToken(@Req() request: Request, @Param('username') username: string, @Body() body: { token?: unknown }) {
    const actor = this.actor(request)
    if (body?.token !== undefined && typeof body.token !== 'string') throw apiError(400, 'token must be a string')
    const token = this.auth.rotateUserToken(username, body?.token ?? '')
    this.auth.audit(actor.username, 'admin.user.token.rotate', username, 'success')
    return { detail: 'Token rotated', upload_token: token }
  }

  @Delete('users/:username')
  deleteUser(@Req() request: Request, @Param('username') username: string, @Body() body: { confirmation?: unknown }) {
    const actor = this.actor(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_DELETE_USER) throw apiError(400, 'Confirmation text mismatch')
    const normalized = username.trim().toLowerCase()
    if (normalized === actor.username) throw apiError(400, 'You cannot modify your own account')
    const target = this.auth.userByName(normalized)
    if (!target) throw apiError(404, 'User not found')
    if (target.is_admin && Number(this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users WHERE is_admin=1')?.count ?? 0) <= 1) throw apiError(400, 'Cannot delete the last administrator')
    const owned = this.uploadRows().filter(row => row.owner === normalized)
    for (const row of owned) this.deleteRelative(row.path)
    this.db.run('DELETE FROM users WHERE username=?', [normalized])
    this.db.run('INSERT OR REPLACE INTO revoked_tokens (token,revoked_at) VALUES (?,?)', [target.token, nowSeconds()])
    this.auth.audit(actor.username, 'admin.user.delete', normalized, 'success')
    this.auth.dispatchWebhook('user.deleted', { username: normalized })
    return { detail: 'User deleted' }
  }

  @Post('users/:username/purge')
  @HttpCode(200)
  purgeUser(@Req() request: Request, @Param('username') username: string, @Body() body: { confirmation?: unknown }) {
    const actor = this.actor(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_UPLOADS) throw apiError(400, 'Confirmation text mismatch')
    const rows = this.uploadRows().filter(row => row.owner === username.trim().toLowerCase())
    let bytes = 0
    for (const row of rows) { bytes += row.size_bytes; this.deleteRelative(row.path) }
    this.auth.audit(actor.username, 'admin.uploads.purge_user', username, 'success')
    return { detail: 'User uploads purged', bytes_removed: bytes }
  }

  @Get('users/:username/uploads') userUploads(@Req() request: Request, @Param('username') username: string) { this.actor(request); return this.uploadRows().filter(row => row.owner === username.trim().toLowerCase()) }
  @Get('uploads') uploads(@Req() request: Request, @Res() response: Response) { this.actor(request); return sendJsonWithEtag(request, response, this.uploadRows()) }

  private deleteRelative(path: string) {
    const file = this.storage.resolveAdminPath(path)
    return this.storage.removeAdminFile(file)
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
    this.actor(request)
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
      this.actor(request)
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
    const storeRoot = this.storage.storeRootForAdminPath(file)
    const meta = this.storage.metadataForPath(file, storeRoot, baseName)
    return {
      file,
      canonicalPath,
      displayName: meta?.display_name ?? baseName,
    }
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

  @Get('uploads/thumb')
  async uploadThumb(
    @Req() request: Request,
    @Res() response: Response,
    @Query('path') path?: string,
    @Query('pt') pt?: string,
  ) {
    const { file, displayName } = this.resolveAdminPreviewFile(request, path, 'thumb', pt)
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getImageThumbnail(file, displayName, { signal, priority: 'high' }),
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

  @Get('uploads/storyboard/sprite')
  async uploadStoryboardSprite(
    @Req() request: Request,
    @Res() response: Response,
    @Query('path') path?: string,
    @Query('pt') pt?: string,
  ) {
    const { file } = this.resolveAdminPreviewFile(request, path, 'sprite', pt)
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboardSprite(file, { signal, priority: 'normal' }),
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

  @Get('uploads/storyboard')
  async uploadStoryboard(@Req() request: Request, @Res() response: Response, @Query('path') path?: string) {
    if (!request.headers.authorization) throw apiError(401, 'Unauthorized')
    const { file } = this.resolveAdminPreviewFile(request, path, 'storyboard')
    const encodedPath = encodeURIComponent(path ?? '')
    const outcome = await this.runWithDisconnectAbort(response, signal =>
      this.mediaPreview.getVideoStoryboard(
        file,
        basename(file),
        token => `/auth/admin/uploads/storyboard/sprite?path=${encodedPath}&pt=${encodeURIComponent(token)}`,
        { signal, priority: 'normal' },
      ),
    )
    if (!outcome.completed) return
    response.set({
      'Cache-Control': 'private, no-store',
    })
    return response.json(outcome.value)
  }

  @Get('uploads/content')
  uploadContent(@Req() request: Request, @Res() response: Response, @Query('path') path?: string, @Query('stream_token') streamToken?: string) {
    if (!path) throw apiError(400, 'path is required')
    const file = this.storage.resolveAdminPath(path, false)
    const canonicalPath = relative(this.storage.uploadRoot, file)
    if (request.headers.authorization) {
      this.actor(request)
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

  @Delete('uploads') deleteUpload(@Req() request: Request, @Query('path') path?: string) { const actor = this.actor(request); if (!path) throw apiError(400, 'path is required'); const bytes = this.deleteRelative(path); if (!bytes) throw apiError(404, 'File not found'); this.auth.audit(actor.username, 'admin.upload.delete', path, 'success'); return { detail: 'Upload deleted', bytes_removed: bytes } }

  @Post('uploads/bulk-delete')
  @HttpCode(200)
  bulkDelete(@Req() request: Request, @Body() body: { paths?: unknown; confirmation?: unknown }) {
    const actor = this.actor(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_UPLOADS) throw apiError(400, 'Confirmation text mismatch')
    if (body?.paths !== undefined && (!Array.isArray(body.paths) || body.paths.some(item => typeof item !== 'string'))) {
      throw apiError(400, 'paths must be an array of strings')
    }
    let deleted = 0; let bytes = 0; const errors: any[] = []
    for (const path of (body?.paths as string[] | undefined) ?? []) {
      try {
        const size = this.deleteRelative(path)
        if (!size) throw new Error('File not found')
        deleted++
        bytes += size
      } catch (error) {
        errors.push({ path, error: String(error) })
      }
    }
    this.auth.audit(actor.username, 'admin.uploads.bulk_delete', null, 'success')
    return { deleted, bytes_removed: bytes, errors }
  }

  @Post('uploads/purge-expired')
  @HttpCode(200)
  purgeExpired(@Req() request: Request, @Body() body: { confirmation?: unknown }) {
    const actor = this.actor(request)
    if (typeof body?.confirmation !== 'string' || body.confirmation.trim() !== CONFIRM_PURGE_EXPIRED) throw apiError(400, 'Confirmation text mismatch')
    let deleted = 0; let bytes = 0
    for (const row of this.uploadRows()) if (row.expired) { bytes += row.size_bytes; if (this.deleteRelative(row.path)) deleted++ }
    this.auth.audit(actor.username, 'admin.uploads.purge_expired', null, 'success')
    return { deleted, bytes_removed: bytes }
  }

  private safeSettings() { const settings = this.auth.settings(); const configured = !!settings.turnstile_secret_key?.trim(); delete settings.turnstile_secret_key; settings.turnstile_secret_configured = String(configured); return settings }
  @Get('settings') settings(@Req() request: Request) { this.actor(request); return this.safeSettings() }

  @Put('settings')
  updateSettings(@Req() request: Request, @Body() body: Record<string, any>) {
    const actor = this.actor(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Invalid settings payload')
    const allowed = ['app_name', 'public_title', 'base_api_url', 'registration_enabled', 'file_size_limit_bytes', 'file_size_limit_unlimited', 'upload_access_mode', 'passkeys_enabled', 'turnstile_enabled', 'turnstile_site_key', 'turnstile_secret_key', 'accent_color', 'logo_type', 'logo_preset', 'branding_logo']
    const boolKeys = new Set(['registration_enabled', 'file_size_limit_unlimited', 'passkeys_enabled', 'turnstile_enabled'])
    const stringKeys = new Set(['app_name', 'public_title', 'base_api_url', 'upload_access_mode', 'turnstile_site_key', 'turnstile_secret_key', 'accent_color', 'logo_type', 'logo_preset', 'branding_logo'])
    const now = nowSeconds()
    for (const key of allowed) {
      if (body[key] === undefined) continue
      let value = body[key]
      if (boolKeys.has(key)) {
        if (typeof value === 'boolean') value = value ? 'true' : 'false'
        else if (typeof value !== 'string' || !['true', 'false'].includes(value)) throw apiError(400, `${key} must be a boolean`)
      } else if (key === 'file_size_limit_bytes') {
        const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw apiError(400, 'file_size_limit_bytes must be a non-negative integer')
        value = String(parsed)
      } else if (stringKeys.has(key)) {
        if (typeof value !== 'string') throw apiError(400, `${key} must be a string`)
      }
      if ((key === 'app_name' || key === 'public_title') && String(value).length > 100) throw apiError(400, `${key} must be at most 100 characters`)
      if (key === 'upload_access_mode' && !['private', 'public'].includes(value)) throw apiError(400, 'Invalid upload access mode')
      if (key === 'base_api_url' && value) {
        if (value.length > 2048 || /[\s\r\n\0]/.test(value)) throw apiError(400, 'Base API URL must be http(s) without credentials')
        let parsed: URL
        try { parsed = new URL(value) } catch { throw apiError(400, 'Base API URL must be http(s) without credentials') }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) throw apiError(400, 'Base API URL must be http(s) without credentials')
      }
      if (key === 'accent_color' && value && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(value))) throw apiError(400, 'Accent color must be a hex value like #fbbf24')
      if (key === 'logo_type' && !['', 'preset', 'upload'].includes(String(value))) throw apiError(400, 'Invalid logo type')
      if (key === 'logo_preset' && value && !/^[a-z0-9-]{1,32}$/.test(String(value))) throw apiError(400, 'Invalid logo preset')
      if (key === 'branding_logo' && value && !/^data:image\/(?:png|jpeg|jpg|gif|webp|x-icon|svg\+xml);base64,/.test(String(value))) throw apiError(400, 'Logo must be a base64 image data URL')
      if (key === 'branding_logo' && String(value).length > 1_500_000) throw apiError(400, 'Logo image is too large (max ~1 MB)')
      this.db.run('INSERT INTO admin_settings (key,value,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by', [key, String(value), now, actor.username])
    }
    this.auth.invalidateSettingsCache()
    if (body.passkeys_enabled !== undefined && String(body.passkeys_enabled).toLowerCase() === 'false') this.auth.invalidatePasskeyCeremonies()
    this.auth.audit(actor.username, 'admin.settings.update', null, 'success')
    this.auth.dispatchWebhook('admin.settings.updated', { actor: actor.username, keys: allowed.filter(key => body[key] !== undefined) })
    return this.safeSettings()
  }

  private webhookHealthState() {
    const webhookRows = this.db.query<{
      id: number
      url: string
      events: string
      enabled: number
      secret_preview: string | null
      created_at: number
      updated_at: number
      updated_by: string | null
    }>('SELECT id,url,events,enabled,secret_preview,created_at,updated_at,updated_by FROM webhooks ORDER BY id')

    const latestCompletedByWebhook = new Map<number, { status: string; status_code: number | null; error: string | null; delivered_at: number | null; created_at: number }>()
    for (const row of this.db.query<{ webhook_id: number; status: string; status_code: number | null; error: string | null; delivered_at: number | null; created_at: number }>(
      "SELECT webhook_id,status,status_code,error,delivered_at,created_at FROM webhook_deliveries WHERE webhook_id IS NOT NULL AND status IN ('delivered','failed') ORDER BY id DESC",
    )) {
      if (!latestCompletedByWebhook.has(row.webhook_id)) latestCompletedByWebhook.set(row.webhook_id, row)
    }

    const latestAnyByWebhook = new Map<number, { status: string; status_code: number | null; error: string | null; delivered_at: number | null; created_at: number }>()
    for (const row of this.db.query<{ webhook_id: number; status: string; status_code: number | null; error: string | null; delivered_at: number | null; created_at: number }>(
      'SELECT webhook_id,status,status_code,error,delivered_at,created_at FROM webhook_deliveries WHERE webhook_id IS NOT NULL ORDER BY id DESC',
    )) {
      if (!latestAnyByWebhook.has(row.webhook_id)) latestAnyByWebhook.set(row.webhook_id, row)
    }

    const undismissedByWebhook = new Map<number, number>()
    let orphanedFailureCount = 0
    for (const row of this.db.query<{ webhook_id: number | null; count: number }>(
      "SELECT webhook_id, COUNT(*) AS count FROM webhook_deliveries WHERE status='failed' AND dismissed_at IS NULL GROUP BY webhook_id",
    )) {
      if (row.webhook_id == null) orphanedFailureCount += Number(row.count ?? 0)
      else undismissedByWebhook.set(row.webhook_id, Number(row.count ?? 0))
    }

    const failingWebhookIds: number[] = []
    const dismissibleWebhookIds: number[] = []
    let activeFailingCount = 0
    let dismissibleCount = orphanedFailureCount

    const webhooks = webhookRows.map(row => {
      const enabled = Number(row.enabled) === 1
      const latestCompleted = latestCompletedByWebhook.get(row.id)
      const latestAny = latestAnyByWebhook.get(row.id)
      const currentlyFailing = enabled && latestCompleted?.status === 'failed'
      const undismissedFailureCount = undismissedByWebhook.get(row.id) ?? 0
      const failuresDismissible = undismissedFailureCount > 0 && !currentlyFailing

      if (currentlyFailing) {
        failingWebhookIds.push(row.id)
        activeFailingCount += undismissedFailureCount
      } else if (failuresDismissible) {
        dismissibleWebhookIds.push(row.id)
        dismissibleCount += undismissedFailureCount
      }

      return {
        ...row,
        events: String(row.events).split(',').filter(Boolean),
        enabled,
        secret_configured: !!row.secret_preview,
        currently_failing: currentlyFailing,
        undismissed_failure_count: undismissedFailureCount,
        failures_dismissible: failuresDismissible,
        last_delivery_status: latestAny?.status ?? null,
        last_delivery_at: latestAny ? Number(latestAny.delivered_at ?? latestAny.created_at) : null,
        last_delivery_status_code: latestAny?.status_code == null ? null : Number(latestAny.status_code),
        last_delivery_error: latestAny?.error ?? null,
      }
    })

    const totalUndismissed = activeFailingCount + dismissibleCount
    return {
      webhooks,
      summary: {
        failing_webhook_ids: failingWebhookIds,
        dismissible_webhook_ids: dismissibleWebhookIds,
        active_failing_count: activeFailingCount,
        dismissible_count: dismissibleCount,
        total_undismissed: totalUndismissed,
        has_orphaned_failures: orphanedFailureCount > 0,
        can_dismiss_all: totalUndismissed > 0 && activeFailingCount === 0,
        can_dismiss_resolved: dismissibleCount > 0,
      },
    }
  }

  @Get('webhooks') listWebhooks(@Req() request: Request) { this.actor(request); return this.webhookHealthState().webhooks }

  @Post('webhooks')
  @HttpCode(200)
  async createWebhook(@Req() request: Request, @Body() body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown }) {
    const actor = this.actor(request)
    const url = webhookUrl(body?.url)
    const list = events(body?.events)
    if (!list.length) throw apiError(400, 'At least one webhook event is required')
    if (body?.secret !== undefined && body.secret !== null && typeof body.secret !== 'string') throw apiError(400, 'secret must be a string or null')
    if (body?.enabled !== undefined && typeof body.enabled !== 'boolean') throw apiError(400, 'enabled must be a boolean')
    const secret = typeof body?.secret === 'string' ? body.secret.trim() : ''
    const now = nowSeconds()
    const secretHash = secret ? await hash(secret, 12) : null
    const secretEnc = secret ? this.auth.encryptSecret(secret) : null
    const result: any = this.db.run('INSERT INTO webhooks (url,events,secret_hash,secret_preview,secret_enc,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?,?)', [url, list.join(','), secretHash, secret ? preview(secret) : null, secretEnc, body?.enabled === false ? 0 : 1, now, now, actor.username])
    this.auth.audit(actor.username, 'admin.webhook.create', url, 'success')
    return { detail: 'Webhook created', id: Number(result.lastInsertRowid) }
  }

  @Post('webhooks/failures/dismiss')
  @HttpCode(200)
  dismissAllWebhookFailures(@Req() request: Request) {
    const actor = this.actor(request)
    const { summary } = this.webhookHealthState()
    if (summary.total_undismissed === 0) {
      return {
        detail: 'No failed webhook alerts to dismiss',
        dismissed: 0,
        remaining_active_failures: 0,
        blocked_webhook_ids: [] as number[],
      }
    }
    if (summary.dismissible_count === 0) {
      throw apiError(409, 'Active webhook failures cannot be dismissed until a test or delivery succeeds')
    }
    const now = nowSeconds()
    const result: any = summary.failing_webhook_ids.length > 0
      ? this.db.run(
          `UPDATE webhook_deliveries SET dismissed_at=? WHERE status='failed' AND dismissed_at IS NULL AND (webhook_id IS NULL OR webhook_id NOT IN (${summary.failing_webhook_ids.map(() => '?').join(',')}))`,
          [now, ...summary.failing_webhook_ids],
        )
      : this.db.run("UPDATE webhook_deliveries SET dismissed_at=? WHERE status='failed' AND dismissed_at IS NULL", [now])
    const dismissed = Number(result.changes ?? 0)
    this.auth.audit(actor.username, 'admin.webhook.failures.dismiss_all', null, 'success', `${dismissed} dismissed`)
    return {
      detail: summary.active_failing_count > 0
        ? `Dismissed ${dismissed} resolved failure${dismissed === 1 ? '' : 's'}; ${summary.active_failing_count} active remaining`
        : 'Webhook failures dismissed',
      dismissed,
      remaining_active_failures: summary.active_failing_count,
      blocked_webhook_ids: summary.failing_webhook_ids,
    }
  }

  @Patch('webhooks/:id')
  async updateWebhook(@Req() request: Request, @Param('id') id: string, @Body() body: { url?: unknown; events?: unknown; secret?: unknown; enabled?: unknown }) {
    const actor = this.actor(request)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'Invalid request body')
    const hookId = parsePositiveId(id, 'webhook')
    const current = this.db.get('SELECT * FROM webhooks WHERE id=?', [hookId])
    if (!current) throw apiError(404, 'Webhook not found')
    if (body.url !== undefined) this.db.run('UPDATE webhooks SET url=? WHERE id=?', [webhookUrl(body.url), hookId])
    if (body.events !== undefined) {
      const list = events(body.events)
      if (!list.length) throw apiError(400, 'At least one webhook event is required')
      this.db.run('UPDATE webhooks SET events=? WHERE id=?', [list.join(','), hookId])
    }
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw apiError(400, 'enabled must be a boolean')
      this.db.run('UPDATE webhooks SET enabled=? WHERE id=?', [body.enabled ? 1 : 0, hookId])
    }
    if (body.secret !== undefined) {
      if (body.secret !== null && typeof body.secret !== 'string') throw apiError(400, 'secret must be a string or null')
      const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
      const secretHash = secret ? await hash(secret, 12) : null
      const secretEnc = secret ? this.auth.encryptSecret(secret) : null
      this.db.run('UPDATE webhooks SET secret_hash=?,secret_preview=?,secret_enc=? WHERE id=?', [secretHash, secret ? preview(secret) : null, secretEnc, hookId])
    }
    this.db.run('UPDATE webhooks SET updated_at=?,updated_by=? WHERE id=?', [nowSeconds(), actor.username, hookId])
    return { detail: 'Webhook updated' }
  }

  @Delete('webhooks/:id')
  deleteWebhook(@Req() request: Request, @Param('id') id: string) {
    const actor = this.actor(request)
    const hookId = parsePositiveId(id, 'webhook')
    const result: any = this.db.run('DELETE FROM webhooks WHERE id=?', [hookId])
    if (!result.changes) throw apiError(404, 'Webhook not found')
    this.auth.audit(actor.username, 'admin.webhook.delete', String(hookId), 'success')
    return { detail: 'Webhook deleted' }
  }

  @Post('webhooks/:id/dismiss-failures')
  @HttpCode(200)
  dismissWebhookFailures(@Req() request: Request, @Param('id') id: string) {
    const actor = this.actor(request)
    const hookId = parsePositiveId(id, 'webhook')
    const hook = this.db.get<{ id: number; enabled: number }>('SELECT id,enabled FROM webhooks WHERE id=?', [hookId])
    if (!hook) throw apiError(404, 'Webhook not found')
    if (Number(hook.enabled) === 1) {
      const latest = this.db.get<{ status: string }>(
        "SELECT status FROM webhook_deliveries WHERE webhook_id=? AND status IN ('delivered','failed') ORDER BY id DESC LIMIT 1",
        [hookId],
      )
      if (latest?.status === 'failed') {
        throw apiError(409, 'Webhook is still failing. Run a passing test before dismissing.')
      }
    }
    const result: any = this.db.run(
      "UPDATE webhook_deliveries SET dismissed_at=? WHERE webhook_id=? AND status='failed' AND dismissed_at IS NULL",
      [nowSeconds(), hookId],
    )
    const dismissed = Number(result.changes ?? 0)
    this.auth.audit(actor.username, 'admin.webhook.failures.dismiss', String(hookId), 'success', `${dismissed} dismissed`)
    return {
      detail: dismissed ? 'Webhook failures dismissed' : 'No failed deliveries to dismiss',
      dismissed,
      webhook_id: hookId,
    }
  }

  @Post('webhooks/:id/test')
  @HttpCode(200)
  async testWebhook(@Req() request: Request, @Param('id') id: string) {
    const actor = this.actor(request)
    const hookId = parsePositiveId(id, 'webhook')
    const hook = this.db.get<{ id: number; enabled: number }>('SELECT id,enabled FROM webhooks WHERE id=?', [hookId])
    if (!hook) throw apiError(404, 'Webhook not found')
    if (Number(hook.enabled) !== 1) {
      this.auth.audit(actor.username, 'admin.webhook.test', String(hookId), 'skipped')
      return { detail: 'Webhook test disabled', delivered: false }
    }
    const outcome = await this.auth.deliverWebhookNow(hookId, 'admin.webhook.test', { webhook_id: hookId, actor: actor.username })
    if (!outcome) {
      this.auth.audit(actor.username, 'admin.webhook.test', String(hookId), 'skipped')
      return { detail: 'Webhook test disabled', delivered: false }
    }
    const delivered = outcome.status === 'delivered'
    this.auth.audit(actor.username, 'admin.webhook.test', String(hookId), delivered ? 'success' : 'failed', outcome.error)
    return {
      detail: delivered
        ? (outcome.status_code ? `Webhook test passed (HTTP ${outcome.status_code})` : 'Webhook test passed')
        : (outcome.error ? `Webhook test failed: ${outcome.error}` : 'Webhook test failed'),
      delivered,
      status: outcome.status,
      status_code: outcome.status_code,
      error: outcome.error,
      delivery_id: outcome.delivery_id,
    }
  }

  @Get('webhooks/deliveries') deliveries(@Req() request: Request) { this.actor(request); return this.db.query('SELECT id,webhook_id,event,status,status_code,error,created_at,delivered_at,dismissed_at FROM webhook_deliveries ORDER BY id DESC LIMIT 100') }
  @Get('audit') audit(@Req() request: Request) { this.actor(request); return this.db.query('SELECT id,created_at,actor,action,target,status,reason FROM audit_log ORDER BY created_at DESC LIMIT 200') }
}
