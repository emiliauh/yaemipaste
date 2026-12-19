import { Injectable } from '@nestjs/common'
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { AuditService } from './audit.service.js'
import { AuthService } from './auth.service.js'
import { ConfigService } from './config.service.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import { apiError } from './errors.js'

const PASSKEY_CEREMONY_TTL_SECONDS = 5 * 60
const MAX_CEREMONIES = 10_000

interface CeremonyEntry {
  challenge: string
  origins: string[]
  rpId: string
  allowAnyPort?: boolean
  allowSubdomains?: boolean
  issuedAt: number
}

function userHandle(id: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(16))
  const view = new DataView(out.buffer)
  view.setUint32(0, id >>> 0, false)
  view.setUint32(4, 0x59_6d_70, false)
  return out
}

@Injectable()
export class PasskeyService {
  private readonly regCeremonies = new Map<number, CeremonyEntry>()
  private readonly authCeremonies = new Map<number, CeremonyEntry>()

  constructor(
    private readonly db: DatabaseService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {
    setInterval(() => this.sweepCeremonies(), 5 * 60_000).unref?.()
  }

  private setCeremony(map: Map<number, CeremonyEntry>, userId: number, entry: CeremonyEntry) {
    if (!map.has(userId) && map.size >= MAX_CEREMONIES) {
      this.sweepCeremonies()
      while (map.size >= MAX_CEREMONIES) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        map.delete(oldest)
      }
    }
    map.set(userId, entry)
  }

  private sweepCeremonies() {
    const now = nowSeconds()
    for (const map of [this.regCeremonies, this.authCeremonies]) {
      for (const [userId, entry] of map) {
        if (now - entry.issuedAt > PASSKEY_CEREMONY_TTL_SECONDS) map.delete(userId)
      }
    }
  }

  invalidateCeremonies() {
    this.regCeremonies.clear()
    this.authCeremonies.clear()
  }

  private requireEnabled() {
    if (!this.auth.passkeysEnabled()) throw apiError(400, 'Passkeys are disabled')
  }

  private consumeCeremony(map: Map<number, CeremonyEntry>, userId: number, kind: 'registration' | 'authentication'): CeremonyEntry {
    const entry = map.get(userId)
    map.delete(userId)
    if (!entry) throw apiError(400, `No passkey ${kind} is pending`)
    const now = nowSeconds()
    if (!Number.isFinite(entry.issuedAt) || entry.issuedAt <= 0 || entry.issuedAt > now + 30 || now - entry.issuedAt > PASSKEY_CEREMONY_TTL_SECONDS) {
      throw apiError(400, `Passkey ${kind} state expired`)
    }
    return entry
  }

  private passkeySettings() {
    const defaultOrigins = process.env.NODE_ENV === 'production'
      ? [this.config.value.publicUrl]
      : [this.config.value.publicUrl, 'http://localhost:5173', 'http://127.0.0.1:5173']
    const origins = this.config.value.passkeyOrigins.length ? this.config.value.passkeyOrigins : defaultOrigins
    const first = new URL(origins[0])
    return {
      origins,
      rpId: this.config.value.passkeyRpId || first.hostname,
      allowAnyPort: this.config.value.passkeyAllowAnyPort,
      allowSubdomains: this.config.value.passkeyAllowSubdomains,
    }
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
      } catch {
        return false
      }
    })
  }

  private ceremonyOrigin(response: any, settings: { origins: string[]; allowAnyPort: boolean; allowSubdomains: boolean }): string {
    try {
      const clientData = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON ?? ''), 'base64url').toString('utf8')) as { origin?: string }
      if (typeof clientData.origin === 'string' && this.originAllowed(clientData.origin, settings)) return clientData.origin
    } catch { /* verifier returns generic failure */ }
    throw apiError(400, 'Passkey origin is not allowed')
  }

  list(request: { headers: Record<string, any> }) {
    const user = this.auth.currentUser(request)
    return this.db.query(
      'SELECT id,credential_id,created_at,last_used_at,transports,name FROM passkeys WHERE user_id=? ORDER BY created_at DESC',
      [user.id],
    ).map(row => ({ ...row, transports: row.transports ? String(row.transports).split(',').filter(Boolean) : [] }))
  }

  rename(request: { headers: Record<string, any> }, id: number, name: string) {
    const user = this.auth.currentUser(request)
    const value = String(name ?? '').trim().slice(0, 100)
    const result: any = this.db.run('UPDATE passkeys SET name=? WHERE id=? AND user_id=?', [value || null, id, user.id])
    if (!result.changes) throw apiError(404, 'Passkey not found')
    return { detail: 'Passkey renamed' }
  }

  async registerBegin(request: { headers: Record<string, any> }) {
    this.requireEnabled()
    const user = this.auth.currentUser(request)
    const { origins, rpId } = this.passkeySettings()
    const existing = this.db.query<{ credential_id: string; transports: string | null }>(
      'SELECT credential_id,transports FROM passkeys WHERE user_id=?',
      [user.id],
    )
    const options = await generateRegistrationOptions({
      rpName: this.config.value.passkeyRpName,
      rpID: rpId,
      userName: user.username,
      userID: userHandle(user.id),
      userDisplayName: user.username,
      attestationType: 'none',
      excludeCredentials: existing.map(row => ({
        id: row.credential_id,
        transports: row.transports ? row.transports.split(',') as any : undefined,
      })),
    })
    this.setCeremony(this.regCeremonies, user.id, {
      challenge: options.challenge,
      origins,
      rpId,
      allowAnyPort: this.config.value.passkeyAllowAnyPort,
      allowSubdomains: this.config.value.passkeyAllowSubdomains,
      issuedAt: nowSeconds(),
    })
    return options
  }

  async registerFinish(request: { headers: Record<string, any> }, credential: unknown) {
    this.requireEnabled()
    const user = this.auth.currentUser(request)
    if (!credential || typeof credential !== 'object') throw apiError(400, 'No passkey registration is pending')
    const ceremony = this.consumeCeremony(this.regCeremonies, user.id, 'registration')
    const expectedOrigin = this.ceremonyOrigin(credential, {
      origins: ceremony.origins,
      allowAnyPort: ceremony.allowAnyPort ?? this.config.value.passkeyAllowAnyPort,
      allowSubdomains: ceremony.allowSubdomains ?? this.config.value.passkeyAllowSubdomains,
    })
    let verification: any
    try {
      verification = await verifyRegistrationResponse({
        response: credential as any,
        expectedChallenge: ceremony.challenge,
        expectedOrigin,
        expectedRPID: ceremony.rpId,
      })
    } catch {
      throw apiError(400, 'Could not verify passkey registration')
    }
    if (!verification.verified || !verification.registrationInfo) {
      throw apiError(400, 'Could not verify passkey registration')
    }
    const info = verification.registrationInfo
    const credentialId = String(info.credential.id)
    const publicKey = Buffer.from(info.credential.publicKey)
    const transports = Array.isArray((credential as any).response?.transports)
      ? (credential as any).response.transports.join(',')
      : null
    this.db.run(
      'INSERT INTO passkeys (user_id,credential_id,public_key,sign_count,transports,created_at,last_used_at) VALUES (?,?,?,?,?,?,NULL)',
      [user.id, credentialId, publicKey, info.credential.counter, transports, nowSeconds()],
    )
    return { detail: 'Passkey registered' }
  }

  delete(request: { headers: Record<string, any> }, id: number) {
    const user = this.auth.currentUser(request)
    const result: any = this.db.run('DELETE FROM passkeys WHERE id=? AND user_id=?', [id, user.id])
    if (!result.changes) throw apiError(404, 'Passkey not found')
    return { detail: 'Passkey deleted' }
  }

  async authBegin(usernameValue: string) {
    this.requireEnabled()
    const user = this.auth.userByName(usernameValue)
    if (!user) throw apiError(404, 'User not found')
    const { origins, rpId } = this.passkeySettings()
    const credentials = this.db.query<{ credential_id: string; transports: string | null }>(
      'SELECT credential_id,transports FROM passkeys WHERE user_id=?',
      [user.id],
    )
    if (!credentials.length) throw apiError(404, 'No passkeys registered')
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      allowCredentials: credentials.map(row => ({
        id: row.credential_id,
        transports: row.transports ? row.transports.split(',') as any : undefined,
      })),
      userVerification: 'preferred',
    })
    this.setCeremony(this.authCeremonies, user.id, {
      challenge: options.challenge,
      origins,
      rpId,
      allowAnyPort: this.config.value.passkeyAllowAnyPort,
      allowSubdomains: this.config.value.passkeyAllowSubdomains,
      issuedAt: nowSeconds(),
    })
    return options
  }

  async authFinish(usernameValue: string, credential: unknown) {
    this.requireEnabled()
    const user = this.auth.userByName(usernameValue)
    if (!user || user.suspended_at || !this.auth.isValidPasteToken(user.token)) {
      throw apiError(401, 'Invalid passkey login')
    }
    if (!credential || typeof credential !== 'object') {
      throw apiError(400, 'No passkey authentication is pending')
    }
    const ceremony = this.consumeCeremony(this.authCeremonies, user.id, 'authentication')
    const expectedOrigin = this.ceremonyOrigin(credential, {
      origins: ceremony.origins,
      allowAnyPort: ceremony.allowAnyPort ?? this.config.value.passkeyAllowAnyPort,
      allowSubdomains: ceremony.allowSubdomains ?? this.config.value.passkeyAllowSubdomains,
    })
    const credentialId = String((credential as any).id ?? '')
    const canonicalId = Buffer.from(credentialId, 'base64url').toString('base64url')
    const row = this.db.get<{ id: number; credential_id: string; public_key: Uint8Array; sign_count: number; transports: string | null }>(
      'SELECT id,credential_id,public_key,sign_count,transports FROM passkeys WHERE user_id=? AND (credential_id=? OR credential_id=?)',
      [user.id, credentialId, canonicalId],
    )
    if (!row) throw apiError(401, 'Unknown passkey')
    let verification: any
    try {
      verification = await verifyAuthenticationResponse({
        response: credential as any,
        expectedChallenge: ceremony.challenge,
        expectedOrigin,
        expectedRPID: ceremony.rpId,
        credential: {
          id: row.credential_id,
          publicKey: new Uint8Array(Buffer.from(row.public_key)),
          counter: Number(row.sign_count),
          transports: row.transports ? row.transports.split(',').filter(Boolean) as any : [],
        },
      })
    } catch {
      throw apiError(401, 'Could not verify passkey login')
    }
    if (!verification.verified) throw apiError(401, 'Could not verify passkey login')
    this.db.run('UPDATE passkeys SET sign_count=?,last_used_at=? WHERE id=?', [
      verification.authenticationInfo.newCounter,
      nowSeconds(),
      row.id,
    ])
    if (user.is_admin) this.audit.record(user.username, 'admin.login', null, 'success')
    return {
      access_token: this.auth.createJwt(user.username),
      paste_token: user.token,
      username: user.username,
      is_admin: user.is_admin,
    }
  }
}
