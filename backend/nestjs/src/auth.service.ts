import { Injectable } from '@nestjs/common'
import { compare, hash, hashSync } from 'bcryptjs'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { cpSync, existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import jwt, { type JwtPayload } from 'jsonwebtoken'
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { apiError } from './errors.js'
import { ConfigService } from './config.service.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import { assertSafeRedirect, requestPinnedHttp } from './safe-http.js'

const PASSKEY_CEREMONY_TTL_SECONDS = 5 * 60
const BCRYPT_COST = 12
const MAX_RATE_LIMIT_ENTRIES = 10_000
const WEBHOOK_BATCH_TIMEOUT_MS = 10_000

/**
 * Stable 16-byte user handle for WebAuthn. iOS/Safari and many hardware
 * security keys (e.g. YubiKey) reject user handles shorter than 16 bytes, so
 * we derive a fixed-width handle from the numeric user id instead of using a
 * tiny Buffer.from(String(id)).
 */
function userHandle(id: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(16));
  const view = new DataView(out.buffer);
  view.setUint32(0, id >>> 0, false);
  view.setUint32(4, 0x59_6d_70, false); // "Ymp" marker
  return out;
}

export type AuthUser = {
  id: number
  username: string
  token: string
  is_admin: boolean
  suspended_at: number | null
  suspended_reason: string | null
  created_at: number
  session_revoked_at: number | null
  session_version: number
  avatar_color: string | null
  avatar_image: string | null
}

export type WebhookDeliveryOutcome = {
  delivery_id: number
  status: 'delivered' | 'failed'
  status_code: number | null
  error: string | null
  delivered_at: number
}

function normalized(value: unknown): string { return String(value ?? '').trim().toLowerCase() }
export function isInstallerSecret(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value) && !/^([a-f0-9])\1{63}$/.test(value)
}

function isDiscordWebhook(url: URL): boolean {
  return /(^|\.)discord(?:app)?\.com$/i.test(url.hostname) && url.pathname.startsWith('/api/webhooks/')
}

function discordValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value == null) return 'null'
  try { return JSON.stringify(value) } catch { return String(value) }
}

function discordCode(value: unknown): string {
  return `\`${discordValue(value).replaceAll('`', 'ˋ')}\``
}

function discordFieldValue(value: unknown): string {
  const text = discordValue(value)
  return text === 'null' || text === '' ? 'N/A' : text
}

function discordEventTitle(event: string): string {
  return ({
    'file.uploaded': 'File uploaded',
    'file.deleted': 'File deleted',
    'user.created': 'User created',
    'user.deleted': 'User deleted',
    'user.suspended': 'User suspended',
    'storage.threshold_reached': 'Storage threshold reached',
    'admin.purge.completed': 'Purge completed',
    'admin.settings.updated': 'Admin settings updated',
    'admin.webhook.test': 'Webhook test',
  } as Record<string, string>)[event] ?? event.replaceAll('.', ' ').replace(/\b\w/g, value => value.toUpperCase())
}

function discordFields(event: string, payload: Record<string, unknown>): Array<{ name: string; value: string; inline?: boolean }> {
  const field = (name: string, value: unknown, inline = true) => ({ name, value: discordFieldValue(value), inline })
  if (event === 'file.uploaded') {
    const file = discordFieldValue(payload.file)
    const url = typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url) ? payload.url : ''
    return [
      { name: 'File', value: url ? `[${discordCode(file)}](${url})` : discordCode(file), inline: false },
      field('Uploader', payload.uploader),
      field('Source', payload.source),
      field('Size', payload.size_bytes == null ? 'N/A' : `${payload.size_bytes} bytes`),
    ]
  }
  if (event === 'file.deleted') {
    return [
      field('File', payload.file, false),
      field('Owner', payload.owner),
      field('Size removed', payload.bytes_removed == null ? 'N/A' : `${payload.bytes_removed} bytes`),
    ]
  }
  if (event === 'admin.webhook.test') return []
  return Object.entries(payload).slice(0, 25).map(([key, value]) => field(key.replaceAll('_', ' ').replace(/\b\w/g, item => item.toUpperCase()), discordValue(value)))
}

function discordPayload(event: string, createdAt: number, payload: Record<string, unknown>): string {
  const fileUrl = typeof payload.url === 'string' && /^https?:\/\//i.test(payload.url) ? payload.url : undefined
  const embed = {
    title: discordEventTitle(event),
    ...(fileUrl ? { url: fileUrl } : {}),
    color: event === 'admin.webhook.test' ? 0xb18cff : 0x74b7ff,
    description: `**yaemipaste** · ${discordCode(event)}`,
    fields: discordFields(event, payload),
    footer: { text: 'yaemipaste' },
    timestamp: new Date(createdAt * 1000).toISOString(),
  }
  return JSON.stringify({ username: 'yaemipaste', embeds: [embed], allowed_mentions: { parse: [] } })
}

function webhookPayload(url: URL, event: string, createdAt: number, payload: Record<string, unknown>): string {
  return isDiscordWebhook(url)
    ? discordPayload(event, createdAt, payload)
    : JSON.stringify({ event, created_at: createdAt, payload })
}

function webhookRequestUrl(url: URL): URL {
  if (!isDiscordWebhook(url)) return url
  const next = new URL(url)
  // Discord defaults to wait=false, which can hide validation failures. Ask
  // it to confirm the message so the delivery record reflects the real result.
  next.searchParams.set('wait', 'true')
  return next
}

@Injectable()
export class AuthService {
  readonly jwtSecret: string
  readonly jwtTtlSeconds: number
  private readonly webhookKey: Buffer
  private readonly rateLimits = new Map<string, { count: number; resetAt: number }>()
  private cachedSettings?: Record<string, string>
  // Compared against in login() when no user row exists, so a missing username takes the
  // same bcrypt-compare time as a real one instead of short-circuiting (timing side channel).
  private readonly dummyPasswordHash = hashSync(randomBytes(32).toString('hex'), BCRYPT_COST)

  constructor(private readonly db: DatabaseService, private readonly config: ConfigService) {
    this.jwtSecret = process.env.JWT_SECRET || 'change-me-in-production'
    if (process.env.NODE_ENV === 'production') {
      if (!isInstallerSecret(this.jwtSecret)) throw new Error('JWT_SECRET must be a non-degenerate 64-character lowercase hex secret in production')
      const adminBearers = (process.env.AUTH_ADMIN_BEARER || '').split(',').map(value => value.trim()).filter(Boolean)
      if (!adminBearers.length || adminBearers.some(value => !isInstallerSecret(value))) throw new Error('every AUTH_ADMIN_BEARER value must be a non-degenerate 64-character lowercase hex secret in production')
    }
    this.webhookKey = createHash('sha256').update('yaemipaste-webhook-secret:').update(this.jwtSecret).digest()
    this.jwtTtlSeconds = Math.max(1, Number(process.env.JWT_TTL_SECONDS || 60 * 60 * 24 * 30))
    setInterval(() => this.sweepRateLimits(), 10 * 60_000).unref()
  }

  rateLimit(key: string, maximum: number, windowMs: number): boolean {
    const now = Date.now()
    const previous = this.rateLimits.get(key)
    if (!previous || previous.resetAt <= now) {
      if (!previous && this.rateLimits.size >= MAX_RATE_LIMIT_ENTRIES) {
        this.sweepRateLimits()
        while (this.rateLimits.size >= MAX_RATE_LIMIT_ENTRIES) {
          const oldest = this.rateLimits.keys().next().value
          if (oldest === undefined) break
          this.rateLimits.delete(oldest)
        }
      }
      this.rateLimits.set(key, { count: 1, resetAt: now + windowMs })
      return true
    }
    if (previous.count >= maximum) return false
    previous.count++
    return true
  }

  private sweepRateLimits() {
    const now = Date.now()
    for (const [key, entry] of this.rateLimits) if (entry.resetAt <= now) this.rateLimits.delete(key)
  }

  private configuredTokens(kind: 'auth' | 'delete' = 'auth'): Set<string> {
    const values = new Set<string>()
    const keys = kind === 'auth' ? ['TOKEN', 'AUTH_TOKEN'] : ['TOKEN', 'DELETE_TOKEN']
    for (const key of keys) {
      const value = process.env[key]?.trim()
      if (value) values.add(value)
    }
    for (const key of kind === 'auth' ? ['TOKENS_FILE', 'AUTH_TOKENS_FILE'] : ['TOKENS_FILE', 'DELETE_TOKENS_FILE']) {
      const path = process.env[key]
      if (!path) continue
      try { for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) if (line.trim()) values.add(line.trim()) } catch { /* fail closed */ }
    }
    for (const token of (kind === 'auth' ? this.config.value.authTokens : this.config.value.deleteTokens) ?? []) values.add(token)
    return values
  }

  private rowToUser(row: any): AuthUser {
    return {
      id: Number(row.id), username: row.username, token: row.token, is_admin: Number(row.is_admin) === 1,
      suspended_at: row.suspended_at == null ? null : Number(row.suspended_at),
      suspended_reason: row.suspended_reason ?? null, created_at: Number(row.created_at),
      session_revoked_at: row.session_revoked_at == null ? null : Number(row.session_revoked_at),
      session_version: Number(row.session_version ?? 0),
      avatar_color: row.avatar_color ?? null, avatar_image: row.avatar_image ?? null,
    }
  }

  userByName(username: string): AuthUser | undefined {
    const row = this.db.get('SELECT id, username, token, created_at, is_admin, suspended_at, suspended_reason, session_revoked_at, session_version, avatar_color FROM users WHERE username=? LIMIT 1', [normalized(username)])
    return row ? this.rowToUser(row) : undefined
  }

  userByNameWithAvatar(username: string): AuthUser | undefined {
    const row = this.db.get('SELECT id, username, token, created_at, is_admin, suspended_at, suspended_reason, session_revoked_at, session_version, avatar_color, avatar_image FROM users WHERE username=? LIMIT 1', [normalized(username)])
    return row ? this.rowToUser(row) : undefined
  }

  userByToken(token: string): AuthUser | undefined {
    const row = this.db.get('SELECT id, username, token, created_at, is_admin, suspended_at, suspended_reason, session_revoked_at, session_version, avatar_color FROM users WHERE token=? LIMIT 1', [token])
    return row ? this.rowToUser(row) : undefined
  }

  isRevoked(token: string): boolean { return !!this.db.get('SELECT 1 FROM revoked_tokens WHERE token=? LIMIT 1', [token]) }

  isValidPasteToken(token: string): boolean {
    if (!token.trim()) return false
    const user = this.userByToken(token)
    if (user) return !user.suspended_at
    if (this.isRevoked(token)) return false
    const configured = this.configuredTokens('auth')
    return configured.size > 0 && configured.has(token)
  }

  tokenForRequest(request: { headers: Record<string, any> }): string | undefined {
    const value = request.headers.authorization
    if (typeof value !== 'string' || !value.trim()) return undefined
    return value.trim().split(/\s+/).pop() || undefined
  }

  bearerForRequest(request: { headers: Record<string, any> }): string | undefined {
    const value = request.headers.authorization
    return typeof value === 'string' && value.startsWith('Bearer ') ? value.slice(7).trim() || undefined : undefined
  }

  uploadToken(request: { headers: Record<string, any> }): string | undefined {
    const token = this.tokenForRequest(request)
    return token && this.isValidPasteToken(token) ? token : undefined
  }

  deleteToken(request: { headers: Record<string, any> }): string | undefined {
    const token = this.tokenForRequest(request)
    if (!token) return undefined
    const user = this.userByToken(token)
    if (user) return user.suspended_at ? undefined : token
    if (this.isRevoked(token)) return undefined
    const configured = this.configuredTokens('delete')
    return configured.has(token) ? token : undefined
  }

  requireUploadAccess(request: { headers: Record<string, any> }) {
    const token = this.uploadToken(request)
    if (!token && !this.isAnonymousUploadsEnabled()) throw apiError(401, 'Unauthorized')
    return token
  }

  isAnonymousUploadsEnabled(): boolean {
    const value = this.settings().upload_access_mode
    return value === 'public'
  }

  uploadOwner(request: { headers: Record<string, any> }): string {
    const token = this.uploadToken(request)
    return token ? this.userByToken(token)?.username ?? 'Unknown (token user)' : 'Anonymous'
  }

  tokenDirectory(token: string): string {
    return Buffer.from(token).toString('base64url')
  }

  createJwt(username: string): string {
    const version = Number(this.db.get<{ session_version: number }>('SELECT session_version FROM users WHERE username=?', [normalized(username)])?.session_version ?? 0)
    return jwt.sign({ sub: username, session_version: version }, this.jwtSecret, { algorithm: 'HS256', expiresIn: this.jwtTtlSeconds })
  }

  currentUser(request: { headers: Record<string, any> }, includeAvatar = false): AuthUser {
    const token = this.bearerForRequest(request)
    if (!token) throw apiError(401, 'Invalid token')
    let payload: JwtPayload
    try { payload = jwt.verify(token, this.jwtSecret, { algorithms: ['HS256'] }) as JwtPayload } catch (error: any) { throw apiError(401, error?.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token') }
    const username = typeof payload.sub === 'string' ? payload.sub : ''
    const user = includeAvatar ? this.userByNameWithAvatar(username) : this.userByName(username)
    // 401, not 404: a JWT for a since-deleted account is just as dead as an invalid one, and
    // the frontend only clears its stored session on a confirmed 401.
    if (!user) throw apiError(401, 'Invalid token')
    if (user.suspended_at) throw apiError(403, 'Account is suspended')
    if (Number(payload.session_version ?? 0) !== user.session_version) throw apiError(401, 'Session revoked')
    return user
  }

  currentUserWithAvatar(request: { headers: Record<string, any> }): AuthUser {
    return this.currentUser(request, true)
  }

  requireAdminBearer(request: { headers: Record<string, any> }) {
    const allowed = (process.env.AUTH_ADMIN_BEARER || '').split(',').map(value => value.trim()).filter(Boolean)
    if (!allowed.length) throw apiError(403, 'Admin operations are disabled')
    const token = this.bearerForRequest(request)
    if (!token) throw apiError(401, 'Missing admin token')
    const tokenBuffer = Buffer.from(token)
    const matches = allowed.some(candidate => {
      const candidateBuffer = Buffer.from(candidate)
      return candidateBuffer.length === tokenBuffer.length && timingSafeEqual(candidateBuffer, tokenBuffer)
    })
    if (!matches) throw apiError(401, 'Invalid admin token')
  }

  requireJwtAdmin(request: { headers: Record<string, any> }): AuthUser {
    const user = this.currentUser(request)
    if (!user.is_admin) throw apiError(403, 'Administrator access required')
    return user
  }

  settings(): Record<string, string> {
    if (this.cachedSettings) return { ...this.cachedSettings }
    const rows = this.db.query<{ key: string; value: string }>('SELECT key,value FROM admin_settings')
    this.cachedSettings = Object.fromEntries(rows.map(row => [row.key, row.value]))
    return { ...this.cachedSettings }
  }

  invalidateSettingsCache() {
    this.cachedSettings = undefined
  }

  audit(actor: string | null, action: string, target: string | null, status: string, reason: string | null = null) {
    this.db.run('INSERT INTO audit_log (created_at,actor,action,target,status,reason) VALUES (?,?,?,?,?,?)', [nowSeconds(), actor, action, target, status, reason])
  }

  registrationEnabled() { return this.settings().registration_enabled !== 'false' }
  fileSizeLimit(): number | undefined {
    const settings = this.settings()
    if (settings.file_size_limit_unlimited === 'true') return undefined
    const value = Number(settings.file_size_limit_bytes || 0)
    return value > 0 ? value : undefined
  }

  tokenStatus(token: string): 'available' | 'used' | 'invalid' {
    const clean = typeof token === 'string' ? token.trim() : ''
    if (!clean) return 'invalid'
    if (this.userByToken(clean)) return 'used'
    if (this.isRevoked(clean)) return 'invalid'
    const registration = this.db.get<{ expires_at: number | null; revoked_at: number | null }>('SELECT expires_at,revoked_at FROM registration_tokens WHERE token=?', [clean])
    if (registration) {
      return registration.revoked_at != null || (registration.expires_at != null && registration.expires_at <= nowSeconds())
        ? 'invalid'
        : 'available'
    }
    return this.configuredTokens('auth').has(clean) ? 'available' : 'invalid'
  }

  private randomToken() { return randomBytes(36).toString('base64url') }

  private validateUserCredentials(usernameValue: string, password: string) {
    if (typeof usernameValue !== 'string' || typeof password !== 'string') throw apiError(400, 'Username and password must be strings')
    const username = normalized(usernameValue)
    if (username.length < 2) throw apiError(400, 'Username too short')
    if (username.length > 64) throw apiError(400, 'Username too long')
    if (password.length < 6) throw apiError(400, 'Password must be at least 6 characters')
    if (password.length > 1024) throw apiError(400, 'Password is too long')
    return username
  }

  private async assertTurnstile(turnstileToken: unknown) {
    const settings = this.settings()
    const turnstileEnabled = settings.turnstile_enabled === 'true'
    if (!turnstileEnabled) return
    const turnstileSecret = settings.turnstile_secret_key?.trim() || process.env.TURNSTILE_SECRET_KEY?.trim() || ''
    const token = typeof turnstileToken === 'string' ? turnstileToken : ''
    if (!turnstileSecret || !(await this.verifyTurnstile(turnstileSecret, token))) {
      throw apiError(400, 'Security check failed')
    }
  }

  async register(usernameValue: string, password: string, token: string, turnstileToken = '') {
    if (typeof token !== 'string') throw apiError(400, 'Token is required')
    const username = this.validateUserCredentials(usernameValue, password)
    const cleanToken = token.trim()
    if (!cleanToken) throw apiError(400, 'Token is required')
    if (cleanToken.length > 256) throw apiError(400, 'Token is too long')
    if (!this.registrationEnabled()) throw apiError(403, 'Registration is disabled')
    await this.assertTurnstile(turnstileToken)
    if (this.tokenStatus(cleanToken) !== 'available') throw apiError(400, 'Invalid or unrecognised token')
    const passwordHash = await hash(password, BCRYPT_COST)
    try {
      this.db.run('INSERT INTO users (username,password,token,created_at) VALUES (?,?,?,?)', [username, passwordHash, cleanToken, nowSeconds()])
    } catch (error: any) {
      const message = String(error?.message ?? '')
      if (message.includes('username')) throw apiError(400, 'Username already taken')
      if (message.includes('token')) throw apiError(400, 'Token already used')
      throw apiError(500, 'Could not create account')
    }
    return { detail: 'Account created' }
  }

  async login(usernameValue: string, password: string, turnstileToken = '') {
    await this.assertTurnstile(turnstileToken)
    const username = normalized(usernameValue)
    const row = this.db.get('SELECT username,password,token,is_admin,suspended_at FROM users WHERE username=?', [username])
    // Always run a bcrypt compare, even for a nonexistent user, so response time doesn't
    // reveal whether the username exists (compare is ~tens of ms; the lookup above isn't).
    const passwordMatches = await compare(typeof password === 'string' ? password : '', row?.password ?? this.dummyPasswordHash)
    if (!row || !passwordMatches) throw apiError(401, 'Invalid credentials')
    if (row.suspended_at != null) throw apiError(403, 'Account is suspended')
    if (!this.isValidPasteToken(row.token)) throw apiError(401, 'Invalid credentials')
    if (Number(row.is_admin) === 1) this.audit(row.username, 'admin.login', null, 'success')
    return { access_token: this.createJwt(row.username), paste_token: row.token, username: row.username, is_admin: Number(row.is_admin) === 1 }
  }

  private async verifyTurnstile(secret: string, token: string): Promise<boolean> {
    if (!token.trim()) return false
    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret, response: token }), signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) return false
      const result = await response.json() as { success?: boolean }
      return result.success === true
    } catch { return false }
  }

  createRegistrationToken(label = 'generated', ttlSeconds?: number) {
    const token = this.randomToken()
    const expires = ttlSeconds && ttlSeconds > 0 ? nowSeconds() + ttlSeconds : null
    this.db.run('INSERT OR REPLACE INTO registration_tokens (token,label,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)', [token, label.trim() || 'generated', nowSeconds(), expires])
    return token
  }

  revokeToken(token: string) {
    if (!token.trim()) throw apiError(400, 'Token is required')
    this.db.run('INSERT OR REPLACE INTO revoked_tokens (token,revoked_at) VALUES (?,?)', [token, nowSeconds()])
    this.db.run('UPDATE registration_tokens SET revoked_at=? WHERE token=?', [nowSeconds(), token])
    return { detail: 'Token revoked' }
  }

  async bootstrap(username: string, password: string, requestedToken = '') {
    const configured = this.configuredTokens('auth')
    let token = typeof requestedToken === 'string' ? requestedToken.trim() : ''
    if (token) {
      if (this.tokenStatus(token) !== 'available') throw apiError(400, 'Token is not available')
    } else if (configured.size) {
      token = [...configured].sort().find(value => this.tokenStatus(value) === 'available') ?? ''
      if (!token) throw apiError(409, 'No available configured tokens left')
    } else token = this.createRegistrationToken('bootstrap')
    const created = await this.createUser(username, password, token, false)
    return { detail: 'Initial user created', token: created.token }
  }

  adminExists() { return !!this.db.get('SELECT 1 FROM users WHERE is_admin=1 LIMIT 1') }
  pendingClaimExists() { return !!this.db.get('SELECT 1 FROM admin_claims WHERE used_at IS NULL AND (expires_at IS NULL OR expires_at>?) LIMIT 1', [nowSeconds()]) }

  async createUser(usernameValue: string, password: string, requestedToken = '', isAdmin = false) {
    if (typeof requestedToken !== 'string') throw apiError(400, 'Upload token must be a string')
    const username = this.validateUserCredentials(usernameValue, password)
    let token = requestedToken.trim()
    if (token.length > 256) throw apiError(400, 'Token is too long')
    if (!token) token = this.createRegistrationToken('user')
    if (this.tokenStatus(token) !== 'available') throw apiError(400, 'Upload token is not available')
    const passwordHash = await hash(password, BCRYPT_COST)
    try { this.db.run('INSERT INTO users (username,password,token,created_at,is_admin) VALUES (?,?,?,?,?)', [username, passwordHash, token, nowSeconds(), isAdmin ? 1 : 0]) } catch (error: any) {
      const message = String(error?.message ?? '')
      if (message.includes('username')) throw apiError(400, 'Username already taken')
      if (message.includes('token')) throw apiError(400, 'Token already used')
      throw apiError(500, 'Could not create user')
    }
    return { username, token, is_admin: isAdmin }
  }

  async claimAdminUser(claimId: number, usernameValue: string, password: string, requestedToken = '') {
    if (typeof requestedToken !== 'string') throw apiError(400, 'Upload token must be a string')
    const username = this.validateUserCredentials(usernameValue, password)
    const cleanToken = requestedToken.trim()
    if (cleanToken.length > 256) throw apiError(400, 'Token is too long')
    if (cleanToken && this.tokenStatus(cleanToken) !== 'available') throw apiError(400, 'Upload token is not available')
    const passwordHash = await hash(password, BCRYPT_COST)
    const token = cleanToken || this.randomToken()
    const now = nowSeconds()

    this.db.db.exec('BEGIN IMMEDIATE')
    try {
      if (this.adminExists()) throw apiError(409, 'Admin access has already been claimed')
      const claimed: any = this.db.run('UPDATE admin_claims SET used_at=? WHERE id=? AND used_at IS NULL', [now, claimId])
      if (!claimed.changes) throw apiError(409, 'Admin claim token already used')
      if (!cleanToken) {
        this.db.run('INSERT OR REPLACE INTO registration_tokens (token,label,created_at,expires_at,revoked_at) VALUES (?,?,?,?,NULL)', [token, 'user', now, null])
      } else if (this.tokenStatus(token) !== 'available') {
        throw apiError(400, 'Upload token is not available')
      }
      try {
        this.db.run('INSERT INTO users (username,password,token,created_at,is_admin) VALUES (?,?,?,?,1)', [username, passwordHash, token, now])
      } catch (error: any) {
        const message = String(error?.message ?? '')
        if (message.includes('username')) throw apiError(400, 'Username already taken')
        if (message.includes('token')) throw apiError(400, 'Token already used')
        throw apiError(500, 'Could not create user')
      }
      this.db.db.exec('COMMIT')
    } catch (error) {
      try { this.db.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    return { username, token, is_admin: true }
  }

  rotateUserToken(usernameValue: string, requestedToken = '') {
    if (typeof requestedToken !== 'string') throw apiError(400, 'Token must be a string')
    const username = normalized(usernameValue)
    const user = this.userByName(username)
    if (!user) throw apiError(404, 'User not found')
    let token = requestedToken.trim()
    if (token.length > 256) throw apiError(400, 'Token is too long')
    if (!token) token = this.createRegistrationToken('rotated')
    if (this.tokenStatus(token) !== 'available') throw apiError(400, 'Upload token is not available')
    this.db.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.run('UPDATE users SET token=? WHERE username=?', [token, username])
      this.db.run('INSERT OR REPLACE INTO revoked_tokens (token,revoked_at) VALUES (?,?)', [user.token, nowSeconds()])
      const uploadRoot = resolve(this.config.value.uploadPath)
      const oldDir = join(uploadRoot, this.tokenDirectory(user.token))
      const newDir = join(uploadRoot, this.tokenDirectory(token))
      if (oldDir !== newDir && existsSync(oldDir)) {
        if (!existsSync(newDir)) {
          renameSync(oldDir, newDir)
        } else {
          cpSync(oldDir, newDir, { recursive: true })
          rmSync(oldDir, { recursive: true, force: true })
        }
      }
      this.db.db.exec('COMMIT')
    } catch (error) {
      try { this.db.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    return token
  }

  updateUser(usernameValue: string, updates: { suspended?: unknown; suspension_reason?: unknown; is_admin?: unknown }, actor: AuthUser) {
    const username = normalized(usernameValue)
    if (username === actor.username) throw apiError(400, 'You cannot modify your own account')
    const target = this.userByName(username)
    if (!target) throw apiError(404, 'User not found')
    if (updates.suspended !== undefined) {
      if (typeof updates.suspended !== 'boolean') throw apiError(400, 'suspended must be a boolean')
      if (updates.suspension_reason !== undefined && updates.suspension_reason !== null && typeof updates.suspension_reason !== 'string') {
        throw apiError(400, 'suspension_reason must be a string')
      }
      const reason = typeof updates.suspension_reason === 'string' ? updates.suspension_reason.trim().slice(0, 500) : ''
      this.db.run('UPDATE users SET suspended_at=?,suspended_reason=? WHERE username=?', [updates.suspended ? nowSeconds() : null, updates.suspended ? (reason || 'Suspended by administrator') : null, username])
    }
    if (updates.is_admin !== undefined) {
      if (typeof updates.is_admin !== 'boolean') throw apiError(400, 'is_admin must be a boolean')
      if (target.is_admin && !updates.is_admin && Number(this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users WHERE is_admin=1')?.count ?? 0) <= 1) throw apiError(400, 'Cannot remove the last administrator')
      this.db.run('UPDATE users SET is_admin=? WHERE username=?', [updates.is_admin ? 1 : 0, username])
    }
    return { detail: 'User updated' }
  }

  userData(user: AuthUser) { return { username: user.username, created_at: user.created_at, is_admin: user.is_admin, suspended_at: user.suspended_at, suspended_reason: user.suspended_reason, avatar_color: user.avatar_color, avatar_image: user.avatar_image } }

  updateAvatar(user: AuthUser, color: string | null, image: string | null) {
    this.db.run('UPDATE users SET avatar_color=?, avatar_image=? WHERE id=?', [color, image, user.id])
    return this.userData(this.userByNameWithAvatar(user.username)!)
  }

  async changePassword(request: { headers: Record<string, any> }, oldPassword: string, newPassword: string) {
    if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') throw apiError(400, 'Passwords must be strings')
    if (newPassword.length < 6) throw apiError(400, 'Password must be at least 6 characters')
    if (newPassword.length > 1024) throw apiError(400, 'Password is too long')
    const user = this.currentUser(request)
    const row = this.db.get<{ password: string }>('SELECT password FROM users WHERE id=?', [user.id])
    if (!row || !(await compare(oldPassword, row.password))) throw apiError(400, 'Current password is incorrect')
    const nextHash = await hash(newPassword, BCRYPT_COST)
    this.db.run('UPDATE users SET password=? WHERE id=?', [nextHash, user.id])
    this.db.run('UPDATE users SET session_revoked_at=?,session_version=session_version+1 WHERE id=?', [nowSeconds(), user.id])
    this.audit(user.username, 'account.password_changed', user.username, 'success')
    return { detail: 'Password changed' }
  }

  logoutAllDevices(request: { headers: Record<string, any> }) {
    const user = this.currentUser(request)
    this.db.run('UPDATE users SET session_revoked_at=?,session_version=session_version+1 WHERE id=?', [nowSeconds(), user.id])
    this.audit(user.username, 'account.logout_all_devices', user.username, 'success')
    return { detail: 'Logged out of all devices' }
  }

  encryptSecret(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.webhookKey, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`
  }

  decryptSecret(ciphertext: string | null | undefined): string | null {
    if (!ciphertext) return null
    try {
      const parts = ciphertext.split(':')
      if (parts.length !== 4 || parts[0] !== 'v1') return null
      const iv = Buffer.from(parts[1], 'base64url')
      const tag = Buffer.from(parts[2], 'base64url')
      const encrypted = Buffer.from(parts[3], 'base64url')
      if (iv.length !== 12 || tag.length !== 16) return null
      const decipher = createDecipheriv('aes-256-gcm', this.webhookKey, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  hasWebhookFor(event: string): boolean {
    return this.db.query<{ events: string }>('SELECT events FROM webhooks WHERE enabled=1').some(hook => hook.events.split(',').map(value => value.trim()).includes(event))
  }

  private async deliverToHook(
    hook: { id: number; url: string; events: string; secret_enc: string | null },
    event: string,
    payload: Record<string, unknown>,
    createdAt: number,
    signal?: AbortSignal,
  ): Promise<WebhookDeliveryOutcome> {
    const target = new URL(hook.url)
    const body = webhookPayload(target, event, createdAt, payload)
    const delivery = this.db.run('INSERT INTO webhook_deliveries (webhook_id,event,payload,status,created_at) VALUES (?,?,?,?,?)', [hook.id, event, body, 'pending', createdAt])
    const deliveryId = Number(delivery.lastInsertRowid)
    let statusCode: number | null = null
    let error = ''
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(body)),
      }
      const secret = this.decryptSecret(hook.secret_enc)
      if (secret) {
        const timestamp = String(createdAt)
        const sig = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
        headers['X-Yaemipaste-Timestamp'] = timestamp
        headers['X-Yaemipaste-Signature-256'] = `sha256=${sig}`
      }
      let current = webhookRequestUrl(target)
      let response: Awaited<ReturnType<typeof requestPinnedHttp>> | undefined
      for (let attempt = 0; attempt < 5; attempt++) {
        response = await requestPinnedHttp(current, { method: 'POST', headers, body, timeoutMs: 5_000, signal })
        const status = response.statusCode ?? 0
        if (status < 300 || status >= 400) break
        const locationHeader = response.headers.location
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader
        response.destroy()
        if (!location) throw new Error('webhook redirect is invalid')
        const nextUrl = new URL(location, current)
        assertSafeRedirect(current, nextUrl)
        current = nextUrl
      }
      if (!response) throw new Error('webhook request failed')
      statusCode = response.statusCode ?? null
      if (statusCode == null || statusCode < 200 || statusCode >= 300) error = `HTTP ${statusCode ?? 0}`
      response.destroy()
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause)
    }
    const finalStatus: 'delivered' | 'failed' = error ? 'failed' : 'delivered'
    const deliveredAt = nowSeconds()
    this.db.run('UPDATE webhook_deliveries SET status=?,status_code=?,error=?,delivered_at=? WHERE id=?', [finalStatus, statusCode, error || null, deliveredAt, deliveryId])
    return {
      delivery_id: deliveryId,
      status: finalStatus,
      status_code: statusCode,
      error: error || null,
      delivered_at: deliveredAt,
    }
  }

  async deliverWebhookNow(hookId: number, event: string, payload: Record<string, unknown>): Promise<WebhookDeliveryOutcome | null> {
    const hook = this.db.get<{ id: number; url: string; events: string; secret_enc: string | null }>('SELECT id,url,events,secret_enc FROM webhooks WHERE id=? AND enabled=1', [hookId])
    if (!hook) return null
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(new Error('webhook delivery deadline exceeded')), WEBHOOK_BATCH_TIMEOUT_MS)
    deadline.unref?.()
    try {
      return await this.deliverToHook(hook, event, payload, nowSeconds(), controller.signal)
    } finally {
      clearTimeout(deadline)
    }
  }

  dispatchWebhook(event: string, payload: Record<string, unknown>) {
    void (async () => {
      type HookRow = { id: number; url: string; events: string; secret_enc: string | null }
      const hooks: HookRow[] = event === 'admin.webhook.test'
        ? this.db.query<HookRow>('SELECT id,url,events,secret_enc FROM webhooks WHERE id=? AND enabled=1', [Number(payload.webhook_id)])
        : this.db.query<HookRow>('SELECT id,url,events,secret_enc FROM webhooks WHERE enabled=1')
          .filter(hook => hook.events.split(',').map(value => value.trim()).includes(event))
      if (!hooks.length) return

      const createdAt = nowSeconds()
      const controller = new AbortController()
      const deadline = setTimeout(() => controller.abort(new Error('webhook delivery deadline exceeded')), WEBHOOK_BATCH_TIMEOUT_MS)
      deadline.unref?.()

      try {
        await Promise.allSettled(hooks.map(hook => this.deliverToHook(hook, event, payload, createdAt, controller.signal)))
      } finally {
        clearTimeout(deadline)
      }
    })().catch(() => { /* webhook delivery is best-effort and is recorded when possible */ })
  }

  passkeysEnabled() {
    const setting = this.settings().passkeys_enabled
    return setting === undefined ? this.config.value.passkeysEnabled : setting !== 'false'
  }

  private requirePasskeysEnabled() {
    if (!this.passkeysEnabled()) throw apiError(400, 'Passkeys are disabled')
  }

  invalidatePasskeyCeremonies() {
    this.db.run('UPDATE users SET passkey_reg_state=NULL,passkey_auth_state=NULL WHERE passkey_reg_state IS NOT NULL OR passkey_auth_state IS NOT NULL')
  }

  private readPasskeyCeremony(state: string, userId: number, field: 'passkey_reg_state' | 'passkey_auth_state') {
    let ceremony: any
    try { ceremony = JSON.parse(state) } catch { ceremony = null }
    const issuedAt = Number(ceremony?.issued_at)
    const now = nowSeconds()
    if (!ceremony || !Number.isFinite(issuedAt) || issuedAt <= 0 || issuedAt > now + 30 || now - issuedAt > PASSKEY_CEREMONY_TTL_SECONDS) {
      this.db.run(`UPDATE users SET ${field}=NULL WHERE id=?`, [userId])
      const label = field === 'passkey_reg_state' ? 'registration' : 'authentication'
      throw apiError(400, `Passkey ${label} state expired`)
    }
    return ceremony as { challenge: string; origins: string[]; rpId: string; allowAnyPort?: boolean; allowSubdomains?: boolean; issued_at: number }
  }

  private passkeySettings() {
    const defaultOrigins = process.env.NODE_ENV === 'production'
      ? [this.config.value.publicUrl]
      : [this.config.value.publicUrl, 'http://localhost:5173', 'http://127.0.0.1:5173']
    const origins = this.config.value.passkeyOrigins.length ? this.config.value.passkeyOrigins : defaultOrigins
    const first = new URL(origins[0])
    return { origins, rpId: this.config.value.passkeyRpId || first.hostname, allowAnyPort: this.config.value.passkeyAllowAnyPort, allowSubdomains: this.config.value.passkeyAllowSubdomains }
  }

  private originAllowed(origin: string, settings: { origins: string[]; allowAnyPort: boolean; allowSubdomains: boolean }): boolean {
    let actual: URL
    try { actual = new URL(origin) } catch { return false }
    return settings.origins.some(value => {
      try {
        const expected = new URL(value)
        const hostMatches = actual.hostname === expected.hostname || (settings.allowSubdomains && actual.hostname.endsWith(`.${expected.hostname}`))
        const portMatches = settings.allowAnyPort || actual.port === expected.port
        return actual.protocol === expected.protocol && hostMatches && portMatches && actual.pathname === expected.pathname
      } catch { return false }
    })
  }

  private ceremonyOrigin(response: any, settings: { origins: string[]; allowAnyPort: boolean; allowSubdomains: boolean }): string {
    try {
      const clientData = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON ?? ''), 'base64url').toString('utf8')) as { origin?: string }
      if (typeof clientData.origin === 'string' && this.originAllowed(clientData.origin, settings)) return clientData.origin
    } catch { /* the verifier will return a generic failure for malformed ceremony data */ }
    throw apiError(400, 'Passkey origin is not allowed')
  }

  passkeyList(request: { headers: Record<string, any> }) {
    const user = this.currentUser(request)
    return this.db.query('SELECT id,credential_id,created_at,last_used_at,transports,name FROM passkeys WHERE user_id=? ORDER BY created_at DESC', [user.id]).map(row => ({ ...row, transports: row.transports ? String(row.transports).split(',').filter(Boolean) : [] }))
  }

  passkeyRename(request: { headers: Record<string, any> }, id: number, name: string) {
    const user = this.currentUser(request)
    const value = String(name ?? '').trim().slice(0, 100)
    const result: any = this.db.run('UPDATE passkeys SET name=? WHERE id=? AND user_id=?', [value || null, id, user.id])
    if (!result.changes) throw apiError(404, 'Passkey not found')
    return { detail: 'Passkey renamed' }
  }

  passkeyRegisterBegin(request: { headers: Record<string, any> }) {
    this.requirePasskeysEnabled(); const user = this.currentUser(request); const { origins, rpId } = this.passkeySettings()
    const existing = this.db.query<{ credential_id: string; transports: string | null }>('SELECT credential_id,transports FROM passkeys WHERE user_id=?', [user.id])
    return generateRegistrationOptions({ rpName: this.config.value.passkeyRpName, rpID: rpId, userName: user.username, userID: userHandle(user.id), userDisplayName: user.username, attestationType: 'none', excludeCredentials: existing.map(row => ({ id: row.credential_id, transports: row.transports ? row.transports.split(',') as any : undefined })) }).then(options => {
      this.db.run('UPDATE users SET passkey_reg_state=? WHERE id=?', [JSON.stringify({ challenge: options.challenge, origins, rpId, allowAnyPort: this.config.value.passkeyAllowAnyPort, allowSubdomains: this.config.value.passkeyAllowSubdomains, issued_at: nowSeconds() }), user.id])
      return options
    })
  }

  private consumePasskeyState(userId: number, field: 'passkey_reg_state' | 'passkey_auth_state'): string | null {
    this.db.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.db.get<Record<string, string | null>>(`SELECT ${field} FROM users WHERE id=?`, [userId])?.[field] ?? null
      if (state) this.db.run(`UPDATE users SET ${field}=NULL WHERE id=?`, [userId])
      this.db.db.exec('COMMIT')
      return state
    } catch (error) {
      try { this.db.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  async passkeyRegisterFinish(request: { headers: Record<string, any> }, credential: unknown) {
    this.requirePasskeysEnabled(); const user = this.currentUser(request)
    if (!credential || typeof credential !== 'object') throw apiError(400, 'No passkey registration is pending')
    const state = this.consumePasskeyState(user.id, 'passkey_reg_state')
    if (!state) throw apiError(400, 'No passkey registration is pending')
    const ceremony = this.readPasskeyCeremony(state, user.id, 'passkey_reg_state')
    const expectedOrigin = this.ceremonyOrigin(credential, { origins: ceremony.origins, allowAnyPort: ceremony.allowAnyPort ?? this.config.value.passkeyAllowAnyPort, allowSubdomains: ceremony.allowSubdomains ?? this.config.value.passkeyAllowSubdomains })
    let verification: any
    try { verification = await verifyRegistrationResponse({ response: credential as any, expectedChallenge: ceremony.challenge, expectedOrigin, expectedRPID: ceremony.rpId }) } catch { throw apiError(400, 'Could not verify passkey registration') }
    if (!verification.verified || !verification.registrationInfo) throw apiError(400, 'Could not verify passkey registration')
    const info = verification.registrationInfo
    const credentialId = String(info.credential.id)
    const publicKey = Buffer.from(info.credential.publicKey)
    const transports = Array.isArray((credential as any).response?.transports) ? (credential as any).response.transports.join(',') : null
    this.db.run('INSERT INTO passkeys (user_id,credential_id,public_key,sign_count,transports,created_at,last_used_at,passkey_data) VALUES (?,?,?,?,?,?,NULL,?)', [user.id, credentialId, publicKey, info.credential.counter, transports, nowSeconds(), JSON.stringify({ id: credentialId, publicKey: publicKey.toString('base64url'), counter: info.credential.counter, transports: transports ? transports.split(',') : [] })])
    return { detail: 'Passkey registered' }
  }

  passkeyDelete(request: { headers: Record<string, any> }, id: number) {
    const user = this.currentUser(request)
    const result: any = this.db.run('DELETE FROM passkeys WHERE id=? AND user_id=?', [id, user.id])
    if (!result.changes) throw apiError(404, 'Passkey not found')
    return { detail: 'Passkey deleted' }
  }

  async passkeyAuthBegin(usernameValue: string) {
    this.requirePasskeysEnabled(); const username = normalized(usernameValue); const user = this.userByName(username)
    if (!user) throw apiError(404, 'User not found')
    const { origins, rpId } = this.passkeySettings()
    const credentials = this.db.query<{ credential_id: string; transports: string | null }>('SELECT credential_id,transports FROM passkeys WHERE user_id=?', [user.id])
    if (!credentials.length) throw apiError(404, 'No passkeys registered')
    const options = await generateAuthenticationOptions({ rpID: rpId, allowCredentials: credentials.map(row => ({ id: row.credential_id, transports: row.transports ? row.transports.split(',') as any : undefined })), userVerification: 'preferred' })
    this.db.run('UPDATE users SET passkey_auth_state=? WHERE id=?', [JSON.stringify({ challenge: options.challenge, origins, rpId, allowAnyPort: this.config.value.passkeyAllowAnyPort, allowSubdomains: this.config.value.passkeyAllowSubdomains, issued_at: nowSeconds() }), user.id])
    return options
  }

  async passkeyAuthFinish(usernameValue: string, credential: unknown) {
    this.requirePasskeysEnabled(); const username = normalized(usernameValue); const user = this.userByName(username)
    if (!user || user.suspended_at || !this.isValidPasteToken(user.token)) throw apiError(401, 'Invalid passkey login')
    if (!credential || typeof credential !== 'object') throw apiError(400, 'No passkey authentication is pending')
    const state = this.consumePasskeyState(user.id, 'passkey_auth_state')
    if (!state) throw apiError(400, 'No passkey authentication is pending')
    const ceremony = this.readPasskeyCeremony(state, user.id, 'passkey_auth_state')
    const expectedOrigin = this.ceremonyOrigin(credential, { origins: ceremony.origins, allowAnyPort: ceremony.allowAnyPort ?? this.config.value.passkeyAllowAnyPort, allowSubdomains: ceremony.allowSubdomains ?? this.config.value.passkeyAllowSubdomains })
    const credentialId = String((credential as any).id ?? '')
    const row = this.db.get<{ id: number; passkey_data: string | null; public_key: Uint8Array; sign_count: number; transports: string | null }>('SELECT id,passkey_data,public_key,sign_count,transports FROM passkeys WHERE user_id=? AND (credential_id=? OR credential_id=?)', [user.id, credentialId, Buffer.from(credentialId, 'base64url').toString('base64url')])
    if (!row) throw apiError(401, 'Unknown passkey')
    let stored: any
    try { stored = row.passkey_data ? JSON.parse(row.passkey_data) : null } catch { stored = null }
    if (!stored) stored = { id: credentialId, publicKey: Buffer.from(row.public_key).toString('base64url'), transports: row.transports?.split(',') ?? [] }
    let verification: any
    try { verification = await verifyAuthenticationResponse({ response: credential as any, expectedChallenge: ceremony.challenge, expectedOrigin, expectedRPID: ceremony.rpId, credential: { id: stored.id, publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')), counter: Number(row.sign_count), transports: stored.transports } as any }) } catch { throw apiError(401, 'Could not verify passkey login') }
    if (!verification.verified) throw apiError(401, 'Could not verify passkey login')
    this.db.run('UPDATE passkeys SET sign_count=?,last_used_at=? WHERE id=?', [verification.authenticationInfo.newCounter, nowSeconds(), row.id])
    if (user.is_admin) this.audit(user.username, 'admin.login', null, 'success')
    return { access_token: this.createJwt(user.username), paste_token: user.token, username: user.username, is_admin: user.is_admin }
  }
}
