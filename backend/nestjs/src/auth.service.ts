import { Injectable } from '@nestjs/common'
import { compare, hash, hashSync } from 'bcryptjs'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import jwt, { type JwtPayload } from 'jsonwebtoken'
import { AuditService } from './audit.service.js'
import { ConfigService } from './config.service.js'
import {
  AVATAR_ALLOWED_MIMES,
  deriveSecretKey,
  isInstallerSecret,
  parseDataUrlImage,
  tokenPreview,
} from './crypto.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import { apiError } from './errors.js'
import { RateLimitService } from './rate-limit.service.js'
import { SettingsService } from './settings.service.js'

export { isInstallerSecret }

const BCRYPT_COST = 12
const MAX_CLAIM_TTL_SECONDS = 2_592_000

export type AuthUser = {
  id: number
  username: string
  token: string
  is_admin: boolean
  suspended_at: number | null
  suspended_reason: string | null
  created_at: number
  session_version: number
  avatar_color: string | null
  avatar_hash: string | null
}

function normalized(value: unknown): string { return String(value ?? '').trim().toLowerCase() }

function tokenDirHash(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 24)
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

@Injectable()
export class AuthService {
  readonly jwtSecret: string
  readonly jwtTtlSeconds: number
  private readonly avatarKey: Buffer
  private readonly dummyPasswordHash = hashSync(randomBytes(32).toString('hex'), BCRYPT_COST)

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly settingsService: SettingsService,
    private readonly auditService: AuditService,
    private readonly rateLimiter: RateLimitService,
  ) {
    this.jwtSecret = process.env.JWT_SECRET || 'change-me-in-production'
    if (process.env.NODE_ENV === 'production') {
      if (!isInstallerSecret(this.jwtSecret)) {
        throw new Error('JWT_SECRET must be a non-degenerate 64-character lowercase hex secret in production')
      }
      const adminBearers = (process.env.AUTH_ADMIN_BEARER || '').split(',').map(value => value.trim()).filter(Boolean)
      if (!adminBearers.length || adminBearers.some(value => !isInstallerSecret(value))) {
        throw new Error('every AUTH_ADMIN_BEARER value must be a non-degenerate 64-character lowercase hex secret in production')
      }
    }
    this.avatarKey = deriveSecretKey(this.jwtSecret, 'yaemipaste-avatar:')
    this.jwtTtlSeconds = Math.max(1, Number(process.env.JWT_TTL_SECONDS || 60 * 60 * 24 * 30))
  }

  rateLimit(key: string, maximum: number, windowMs: number): boolean {
    return this.rateLimiter.allow(key, maximum, windowMs)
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
      try {
        for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
          if (line.trim()) values.add(line.trim())
        }
      } catch {
        // fail closed
      }
    }
    for (const token of (kind === 'auth' ? this.config.value.authTokens : this.config.value.deleteTokens) ?? []) {
      values.add(token)
    }
    return values
  }

  private rowToUser(row: any): AuthUser {
    return {
      id: Number(row.id),
      username: row.username,
      token: row.token,
      is_admin: Number(row.is_admin) === 1,
      suspended_at: row.suspended_at == null ? null : Number(row.suspended_at),
      suspended_reason: row.suspended_reason ?? null,
      created_at: Number(row.created_at),
      session_version: Number(row.session_version ?? 0),
      avatar_color: row.avatar_color ?? null,
      avatar_hash: row.avatar_hash ?? null,
    }
  }

  userByName(username: string): AuthUser | undefined {
    const row = this.db.get(
      'SELECT id, username, token, created_at, is_admin, suspended_at, suspended_reason, session_version, avatar_color, avatar_hash FROM users WHERE username=? LIMIT 1',
      [normalized(username)],
    )
    return row ? this.rowToUser(row) : undefined
  }

  userByToken(token: string): AuthUser | undefined {
    const row = this.db.get(
      'SELECT id, username, token, created_at, is_admin, suspended_at, suspended_reason, session_version, avatar_color, avatar_hash FROM users WHERE token=? LIMIT 1',
      [token],
    )
    return row ? this.rowToUser(row) : undefined
  }

  ownerScopeForToken(token?: string): { userId: number | null; ownerScope: string } {
    if (!token) return { userId: null, ownerScope: 'anon' }
    const user = this.userByToken(token)
    if (user) return { userId: user.id, ownerScope: `user:${user.id}` }
    return { userId: null, ownerScope: `token:${tokenDirHash(token)}` }
  }

  isRevoked(token: string): boolean {
    return !!this.db.get(
      "SELECT 1 FROM tokens WHERE token_value=? AND (kind='revoked' OR (kind='registration' AND revoked_at IS NOT NULL)) LIMIT 1",
      [token],
    )
  }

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
    if (!token && !this.settingsService.isAnonymousUploadsEnabled()) throw apiError(401, 'Unauthorized')
    return token
  }

  uploadOwner(request: { headers: Record<string, any> }): string {
    const token = this.uploadToken(request)
    return token ? this.userByToken(token)?.username ?? 'Unknown (token user)' : 'Anonymous'
  }

  tokenDirectory(token: string): string {
    return Buffer.from(token).toString('base64url')
  }

  createJwt(username: string): string {
    const version = Number(
      this.db.get<{ session_version: number }>('SELECT session_version FROM users WHERE username=?', [normalized(username)])?.session_version ?? 0,
    )
    return jwt.sign({ sub: username, session_version: version }, this.jwtSecret, { algorithm: 'HS256', expiresIn: this.jwtTtlSeconds })
  }

  currentUser(request: { headers: Record<string, any> }): AuthUser {
    const token = this.bearerForRequest(request)
    if (!token) throw apiError(401, 'Invalid token')
    let payload: JwtPayload
    try {
      payload = jwt.verify(token, this.jwtSecret, { algorithms: ['HS256'] }) as JwtPayload
    } catch (error: any) {
      throw apiError(401, error?.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token')
    }
    const username = typeof payload.sub === 'string' ? payload.sub : ''
    const user = this.userByName(username)
    if (!user) throw apiError(401, 'Invalid token')
    if (user.suspended_at) throw apiError(403, 'Account is suspended')
    if (Number(payload.session_version ?? 0) !== user.session_version) throw apiError(401, 'Session revoked')
    return user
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

  passkeysEnabled() {
    return this.settingsService.passkeysEnabled(this.config.value.passkeysEnabled)
  }

  tokenStatus(token: string): 'available' | 'used' | 'invalid' {
    const clean = typeof token === 'string' ? token.trim() : ''
    if (!clean) return 'invalid'
    if (this.userByToken(clean)) return 'used'
    if (this.isRevoked(clean)) return 'invalid'
    const row = this.db.get<{ expires_at: number | null; revoked_at: number | null }>(
      "SELECT expires_at,revoked_at FROM tokens WHERE kind='registration' AND token_value=?",
      [clean],
    )
    if (row) {
      return row.revoked_at != null || (row.expires_at != null && row.expires_at <= nowSeconds())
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
    const settings = this.settingsService.raw()
    if (settings.turnstile_enabled !== 'true') return
    const turnstileSecret = this.settingsService.turnstileSecret()
    const token = typeof turnstileToken === 'string' ? turnstileToken : ''
    if (!turnstileSecret || !(await this.verifyTurnstile(turnstileSecret, token))) {
      throw apiError(400, 'Security check failed')
    }
  }

  private async verifyTurnstile(secret: string, token: string): Promise<boolean> {
    if (!token.trim()) return false
    try {
      const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret, response: token }),
        signal: AbortSignal.timeout(5_000),
      })
      if (!response.ok) return false
      const result = await response.json() as { success?: boolean }
      return result.success === true
    } catch {
      return false
    }
  }

  private adoptStaticUploads(userId: number, token: string) {
    const oldScope = `token:${tokenDirHash(token)}`
    this.db.run(
      'UPDATE uploads SET user_id=?, owner_scope=? WHERE owner_scope=?',
      [userId, `user:${userId}`, oldScope],
    )
  }

  async register(usernameValue: string, password: string, token: string, turnstileToken = '') {
    if (typeof token !== 'string') throw apiError(400, 'Token is required')
    const username = this.validateUserCredentials(usernameValue, password)
    const cleanToken = token.trim()
    if (!cleanToken) throw apiError(400, 'Token is required')
    if (cleanToken.length > 256) throw apiError(400, 'Token is too long')
    if (!this.settingsService.registrationEnabled()) throw apiError(403, 'Registration is disabled')
    await this.assertTurnstile(turnstileToken)
    if (this.tokenStatus(cleanToken) !== 'available') throw apiError(400, 'Invalid or unrecognised token')
    const passwordHash = await hash(password, BCRYPT_COST)
    try {
      const res: any = this.db.run(
        'INSERT INTO users (username,password,token,created_at) VALUES (?,?,?,?)',
        [username, passwordHash, cleanToken, nowSeconds()],
      )
      this.adoptStaticUploads(Number(res.lastInsertRowid), cleanToken)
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
    const passwordMatches = await compare(typeof password === 'string' ? password : '', row?.password ?? this.dummyPasswordHash)
    if (!row || !passwordMatches) throw apiError(401, 'Invalid credentials')
    if (row.suspended_at != null) throw apiError(403, 'Account is suspended')
    if (!this.isValidPasteToken(row.token)) throw apiError(401, 'Invalid credentials')
    if (Number(row.is_admin) === 1) this.auditService.record(row.username, 'admin.login', null, 'success')
    return {
      access_token: this.createJwt(row.username),
      paste_token: row.token,
      username: row.username,
      is_admin: Number(row.is_admin) === 1,
    }
  }

  createRegistrationToken(label = 'generated', ttlSeconds?: number) {
    const token = this.randomToken()
    const expires = ttlSeconds && ttlSeconds > 0 ? nowSeconds() + ttlSeconds : null
    this.db.run(
      `INSERT INTO tokens (kind,token_value,label,created_at,expires_at,used_at,revoked_at)
       VALUES ('registration',?,?,?,?,NULL,NULL)
       ON CONFLICT(token_value) DO UPDATE SET kind='registration',label=excluded.label,created_at=excluded.created_at,expires_at=excluded.expires_at,used_at=NULL,revoked_at=NULL`,
      [token, label.trim() || 'generated', nowSeconds(), expires],
    )
    return token
  }

  listRegistrationTokens() {
    const now = nowSeconds()
    const usersByToken = new Map(
      this.db.query<{ token: string; username: string; created_at: number }>('SELECT token,username,created_at FROM users')
        .map(user => [user.token, { username: user.username, created_at: Number(user.created_at) }]),
    )
    const rows = this.db.query<{ token_value: string; label: string | null; created_at: number; expires_at: number | null; revoked_at: number | null }>(
      "SELECT token_value,label,created_at,expires_at,revoked_at FROM tokens WHERE kind='registration' ORDER BY created_at DESC",
    )
    return rows.map(row => {
      const usedBy = usersByToken.get(row.token_value)
      const status = row.revoked_at != null
        ? 'revoked'
        : usedBy
          ? 'used'
          : row.expires_at != null && row.expires_at <= now
            ? 'expired'
            : 'available'
      return {
        token_ref: createHash('sha256').update(row.token_value).digest('hex'),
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
  }

  clearRegistrationTokenHistory(): number {
    // Convert revoked registration tokens to kind='revoked' so they stay permanently
    // blocked even after disappearing from the invite token history table.
    const converted = this.db.run(
      "UPDATE tokens SET kind='revoked', label=NULL, expires_at=NULL WHERE kind='registration' AND revoked_at IS NOT NULL",
    )
    const deleted = this.db.run(
      "DELETE FROM tokens WHERE kind='registration' AND ((expires_at IS NOT NULL AND expires_at <= ?) OR EXISTS (SELECT 1 FROM users WHERE users.token = tokens.token_value))",
      [nowSeconds()],
    )
    return Number(converted.changes ?? 0) + Number(deleted.changes ?? 0)
  }

  revokeRegistrationTokenByRef(tokenRef: string) {
    const row = this.db.query<{ token_value: string; expires_at: number | null; revoked_at: number | null }>(
      "SELECT token_value,expires_at,revoked_at FROM tokens WHERE kind='registration'",
    ).find(item => createHash('sha256').update(item.token_value).digest('hex') === tokenRef)
    if (!row) throw apiError(404, 'Registration token not found')
    if (row.revoked_at != null || (row.expires_at != null && row.expires_at <= nowSeconds()) || this.userByToken(row.token_value)) {
      throw apiError(409, 'Registration token is no longer active')
    }
    this.revokeToken(row.token_value)
  }

  revokeToken(token: string) {
    if (!token.trim()) throw apiError(400, 'Token is required')
    const now = nowSeconds()
    const updated = this.db.run(
      "UPDATE tokens SET revoked_at=? WHERE token_value=? AND kind='registration'",
      [now, token],
    )
    if (!updated.changes) {
      this.db.run(
        `INSERT INTO tokens (kind,token_value,label,created_at,expires_at,used_at,revoked_at)
         VALUES ('revoked',?,NULL,?,NULL,NULL,?)
         ON CONFLICT(token_value) DO UPDATE SET revoked_at=excluded.revoked_at`,
        [token, now, now],
      )
    }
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
    } else {
      token = this.createRegistrationToken('bootstrap')
    }
    const created = await this.createUser(username, password, token, false)
    return { detail: 'Initial user created', token: created.token }
  }

  adminExists() { return !!this.db.get('SELECT 1 FROM users WHERE is_admin=1 LIMIT 1') }

  pendingClaimExists() {
    return !!this.db.get(
      "SELECT 1 FROM tokens WHERE kind='admin_claim' AND used_at IS NULL AND (expires_at IS NULL OR expires_at>?) LIMIT 1",
      [nowSeconds()],
    )
  }

  claimStatus() {
    const adminExists = this.adminExists()
    const pendingClaim = this.pendingClaimExists()
    return { admin_exists: adminExists, pending_claim: pendingClaim, claim_available: !adminExists && pendingClaim }
  }

  claimInit(body: { reset?: unknown; ttl_seconds?: unknown }) {
    if (body?.reset !== undefined && typeof body.reset !== 'boolean') throw apiError(400, 'reset must be a boolean')
    let ttlSeconds = 86_400
    if (body?.ttl_seconds !== undefined) {
      if (typeof body.ttl_seconds !== 'number' || !Number.isSafeInteger(body.ttl_seconds) || body.ttl_seconds < 1 || body.ttl_seconds > MAX_CLAIM_TTL_SECONDS) {
        throw apiError(400, `ttl_seconds must be an integer between 1 and ${MAX_CLAIM_TTL_SECONDS}`)
      }
      ttlSeconds = body.ttl_seconds
    }
    if (this.adminExists()) throw apiError(409, 'An administrator already exists; admin claim tokens are only for the first administrator')
    if (this.pendingClaimExists() && !body?.reset) throw apiError(409, 'A claim token is already pending and cannot be shown again; reset it explicitly if needed')
    const token = randomBytes(64).toString('base64url')
    const tokenHash = 'sha256:' + createHash('sha256').update(token).digest('hex')
    const now = nowSeconds()
    const expires = now + ttlSeconds
    this.db.run("UPDATE tokens SET used_at=? WHERE kind='admin_claim' AND used_at IS NULL", [now])
    this.db.run(
      "INSERT INTO tokens (kind,token_value,label,created_at,expires_at,used_at,revoked_at) VALUES ('admin_claim',?,NULL,?,?,NULL,NULL)",
      [tokenHash, now, expires],
    )
    this.auditService.record('installer', 'admin.claim.init', null, 'success')
    return { token, expires_at: expires, detail: 'Admin claim token generated; it will not be shown again' }
  }

  async claim(body: { claim_token?: unknown; username?: unknown; password?: unknown; upload_token?: unknown }) {
    if (typeof body?.claim_token !== 'string' || typeof body?.username !== 'string' || typeof body?.password !== 'string') {
      throw apiError(400, 'claim_token, username, and password must be strings')
    }
    if (body.upload_token !== undefined && typeof body.upload_token !== 'string') throw apiError(400, 'upload_token must be a string')
    const username = normalized(body.username)
    if (this.adminExists()) throw apiError(409, 'Admin access has already been claimed')
    const row = this.db.get<{ id: number; token_value: string; expires_at: number | null }>(
      "SELECT id,token_value,expires_at FROM tokens WHERE kind='admin_claim' AND used_at IS NULL ORDER BY id DESC LIMIT 1",
    )
    if (!row) throw apiError(403, 'No active admin claim token')
    if (row.expires_at != null && row.expires_at <= nowSeconds()) throw apiError(403, 'Admin claim token expired')
    if (!body.claim_token || !(await verifyClaimSecret(body.claim_token, row.token_value))) throw apiError(403, 'Invalid admin claim token')
    const created = await this.claimAdminUser(row.id, username, body.password, body.upload_token ?? '')
    const session = { access_token: this.createJwt(username), paste_token: created.token, username, is_admin: true }
    this.auditService.record(username, 'admin.claim', username, 'success')
    return session
  }

  async createUser(usernameValue: string, password: string, requestedToken = '', isAdmin = false) {
    if (typeof requestedToken !== 'string') throw apiError(400, 'Upload token must be a string')
    const username = this.validateUserCredentials(usernameValue, password)
    let token = requestedToken.trim()
    if (token.length > 256) throw apiError(400, 'Token is too long')
    if (!token) token = this.createRegistrationToken('user')
    if (this.tokenStatus(token) !== 'available') throw apiError(400, 'Upload token is not available')
    const passwordHash = await hash(password, BCRYPT_COST)
    try {
      const res: any = this.db.run(
        'INSERT INTO users (username,password,token,created_at,is_admin) VALUES (?,?,?,?,?)',
        [username, passwordHash, token, nowSeconds(), isAdmin ? 1 : 0],
      )
      this.adoptStaticUploads(Number(res.lastInsertRowid), token)
    } catch (error: any) {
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
      const claimed: any = this.db.run(
        "UPDATE tokens SET used_at=? WHERE id=? AND kind='admin_claim' AND used_at IS NULL",
        [now, claimId],
      )
      if (!claimed.changes) throw apiError(409, 'Admin claim token already used')
      if (!cleanToken) {
        this.db.run(
          "INSERT OR REPLACE INTO tokens (kind,token_value,label,created_at,expires_at,used_at,revoked_at) VALUES ('registration',?,'user',?,NULL,NULL,NULL)",
          [token, now],
        )
      } else if (this.tokenStatus(token) !== 'available') {
        throw apiError(400, 'Upload token is not available')
      }
      try {
        const res: any = this.db.run(
          'INSERT INTO users (username,password,token,created_at,is_admin) VALUES (?,?,?,?,1)',
          [username, passwordHash, token, now],
        )
        this.adoptStaticUploads(Number(res.lastInsertRowid), token)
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

  /**
   * DB-only token rotation: existing upload blobs stay untouched at their
   * canonical `uploads.storage_key`, linked permanently to `users.id`.
   */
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
      this.revokeToken(user.token)
      this.db.db.exec('COMMIT')
    } catch (error) {
      try { this.db.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
    return token
  }

  listUsers(statsByUserId: Map<number, { count: number; bytes: number }>) {
    return this.db.query(
      'SELECT id,username,token,created_at,is_admin,suspended_at,suspended_reason FROM users ORDER BY username',
    ).map(row => {
      const stats = statsByUserId.get(Number(row.id))
      return {
        username: row.username,
        created_at: Number(row.created_at),
        is_admin: Number(row.is_admin) === 1,
        suspended_at: row.suspended_at == null ? null : Number(row.suspended_at),
        suspended_reason: row.suspended_reason ?? null,
        upload_token_preview: tokenPreview(row.token),
        upload_count: stats?.count ?? 0,
        disk_usage_bytes: stats?.bytes ?? 0,
      }
    })
  }

  userSummaryCounts() {
    const row = this.db.get<{ user_count: number; suspended_user_count: number; admin_count: number }>(
      `SELECT
        COUNT(*) AS user_count,
        SUM(CASE WHEN suspended_at IS NOT NULL THEN 1 ELSE 0 END) AS suspended_user_count,
        SUM(CASE WHEN is_admin = 1 THEN 1 ELSE 0 END) AS admin_count
       FROM users`,
    )
    return {
      user_count: Number(row?.user_count ?? 0),
      suspended_user_count: Number(row?.suspended_user_count ?? 0),
      admin_count: Number(row?.admin_count ?? 0),
    }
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
      this.db.run(
        'UPDATE users SET suspended_at=?,suspended_reason=? WHERE username=?',
        [updates.suspended ? nowSeconds() : null, updates.suspended ? (reason || 'Suspended by administrator') : null, username],
      )
    }
    if (updates.is_admin !== undefined) {
      if (typeof updates.is_admin !== 'boolean') throw apiError(400, 'is_admin must be a boolean')
      if (target.is_admin && !updates.is_admin && Number(this.db.get<{ count: number }>('SELECT COUNT(*) AS count FROM users WHERE is_admin=1')?.count ?? 0) <= 1) {
        throw apiError(400, 'Cannot remove the last administrator')
      }
      this.db.run('UPDATE users SET is_admin=? WHERE username=?', [updates.is_admin ? 1 : 0, username])
    }
    return { detail: 'User updated' }
  }

  deleteUserRecord(target: AuthUser) {
    this.db.run('DELETE FROM users WHERE username=?', [target.username])
    this.revokeToken(target.token)
  }

  private signAvatar(userId: number, hashValue: string): string {
    return createHmac('sha256', this.avatarKey).update(`${userId}:${hashValue}`).digest('base64url').slice(0, 16)
  }

  avatarUrlForUser(user: Pick<AuthUser, 'id' | 'avatar_hash'>): string | null {
    if (!user.avatar_hash) return null
    const sig = this.signAvatar(user.id, user.avatar_hash)
    return `/auth/avatar/${user.id}?v=${encodeURIComponent(user.avatar_hash)}&sig=${encodeURIComponent(sig)}`
  }

  userData(user: AuthUser) {
    return {
      username: user.username,
      created_at: user.created_at,
      is_admin: user.is_admin,
      suspended_at: user.suspended_at,
      suspended_reason: user.suspended_reason,
      avatar_color: user.avatar_color,
      avatar_url: this.avatarUrlForUser(user),
    }
  }

  updateAvatar(user: AuthUser, colorRaw: unknown, imageRaw: unknown) {
    if (colorRaw !== undefined && colorRaw !== null && typeof colorRaw !== 'string') {
      throw apiError(400, 'Invalid avatar color')
    }
    const color = typeof colorRaw === 'string' && /^#[0-9a-f]{3}(?:[0-9a-f]{3})?$/i.test(colorRaw.trim())
      ? colorRaw.trim().toLowerCase()
      : null

    let mime: string | null = null
    let blob: Buffer | null = null
    let imgHash: string | null = null

    if (imageRaw !== null && imageRaw !== undefined) {
      if (typeof imageRaw !== 'string') throw apiError(400, 'Avatar image must be a compact base64 image data URL')
      const value = imageRaw.trim()
      if (value) {
        const parsed = parseDataUrlImage(value, AVATAR_ALLOWED_MIMES, 1_000_000, { strictBase64: true })
        if (!parsed) throw apiError(400, 'Avatar image must be a PNG, JPEG, or WebP base64 data URL')
        mime = parsed.mime
        blob = parsed.buffer
        imgHash = parsed.hash
      }
    }

    this.db.run(
      'UPDATE users SET avatar_color=?, avatar_mime=?, avatar_blob=?, avatar_hash=? WHERE id=?',
      [color, mime, blob, imgHash, user.id],
    )
    return this.userData(this.userByName(user.username)!)
  }

  getAvatarBinary(userId: number, versionHash: string, sig: string): { mime: string; buffer: Buffer; etag: string } {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !versionHash || !sig) {
      throw apiError(404, 'Avatar not found')
    }
    const expected = this.signAvatar(userId, versionHash)
    const expectedBuf = Buffer.from(expected)
    const actualBuf = Buffer.from(sig)
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      throw apiError(403, 'Invalid avatar signature')
    }
    const row = this.db.get<{ avatar_mime: string | null; avatar_blob: Uint8Array | null; avatar_hash: string | null }>(
      'SELECT avatar_mime, avatar_blob, avatar_hash FROM users WHERE id=? LIMIT 1',
      [userId],
    )
    if (!row || !row.avatar_blob || !row.avatar_mime || !row.avatar_hash || row.avatar_hash !== versionHash) {
      throw apiError(404, 'Avatar not found')
    }
    return {
      mime: row.avatar_mime,
      buffer: Buffer.from(row.avatar_blob),
      etag: `"${row.avatar_hash}"`,
    }
  }

  async changePassword(request: { headers: Record<string, any> }, oldPassword: string, newPassword: string) {
    if (typeof oldPassword !== 'string' || typeof newPassword !== 'string') throw apiError(400, 'Passwords must be strings')
    if (newPassword.length < 6) throw apiError(400, 'Password must be at least 6 characters')
    if (newPassword.length > 1024) throw apiError(400, 'Password is too long')
    const user = this.currentUser(request)
    const row = this.db.get<{ password: string }>('SELECT password FROM users WHERE id=?', [user.id])
    if (!row || !(await compare(oldPassword, row.password))) throw apiError(400, 'Current password is incorrect')
    const nextHash = await hash(newPassword, BCRYPT_COST)
    this.db.run('UPDATE users SET password=?, session_version=session_version+1 WHERE id=?', [nextHash, user.id])
    this.auditService.record(user.username, 'account.password_changed', user.username, 'success')
    return { detail: 'Password changed' }
  }

  logoutAllDevices(request: { headers: Record<string, any> }) {
    const user = this.currentUser(request)
    this.db.run('UPDATE users SET session_version=session_version+1 WHERE id=?', [user.id])
    this.auditService.record(user.username, 'account.logout_all_devices', user.username, 'success')
    return { detail: 'Logged out of all devices' }
  }
}
