import { Injectable } from '@nestjs/common'
import { apiError } from './errors.js'
import { DatabaseService, nowSeconds } from './database.service.js'
import {
  BRANDING_LOGO_ALLOWED_MIMES,
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  parseDataUrlImage,
  type ParsedDataUrlImage,
} from './crypto.js'

const SETTINGS_ALLOWED_KEYS = [
  'app_name',
  'public_title',
  'base_api_url',
  'registration_enabled',
  'file_size_limit_bytes',
  'file_size_limit_unlimited',
  'upload_access_mode',
  'passkeys_enabled',
  'turnstile_enabled',
  'turnstile_site_key',
  'turnstile_secret_key',
  'accent_color',
  'logo_type',
  'logo_preset',
  'branding_logo',
] as const

const BOOL_KEYS = new Set(['registration_enabled', 'file_size_limit_unlimited', 'passkeys_enabled', 'turnstile_enabled'])
const STRING_KEYS = new Set([
  'app_name',
  'public_title',
  'base_api_url',
  'upload_access_mode',
  'turnstile_site_key',
  'turnstile_secret_key',
  'accent_color',
  'logo_type',
  'logo_preset',
  'branding_logo',
])

export function accentThemeColor(value: unknown): string {
  let v = String(value ?? '').trim()
  if (!v) return ''
  v = v.replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(v)) v = v.split('').map(c => c + c).join('')
  if (!/^[0-9a-f]{6}$/i.test(v)) return ''
  return '#' + v.toLowerCase()
}

export function safeBrandingTitle(value: unknown): string {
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

export interface BrandingLogoBinary extends ParsedDataUrlImage {
  etag: string
}

@Injectable()
export class SettingsService {
  private cachedSettings?: Record<string, string>
  private cachedLogo?: BrandingLogoBinary | null

  constructor(private readonly db: DatabaseService) {}

  raw(): Record<string, string> {
    if (this.cachedSettings) return { ...this.cachedSettings }
    const rows = this.db.query<{ key: string; value: string }>('SELECT key, value FROM admin_settings')
    this.cachedSettings = Object.fromEntries(rows.map(row => [row.key, row.value]))
    return { ...this.cachedSettings }
  }

  invalidate() {
    this.cachedSettings = undefined
    this.cachedLogo = undefined
  }

  brandingLogoBinary(): BrandingLogoBinary | null {
    if (this.cachedLogo !== undefined) return this.cachedLogo
    const rawLogo = this.raw().branding_logo?.trim() || ''
    if (!rawLogo) {
      this.cachedLogo = null
      return null
    }
    const parsed = parseDataUrlImage(rawLogo, BRANDING_LOGO_ALLOWED_MIMES, 1_500_000)
    if (!parsed) {
      this.cachedLogo = null
      return null
    }
    this.cachedLogo = { ...parsed, etag: `"${parsed.hash}"` }
    return this.cachedLogo
  }

  brandingLogoUrl(): string {
    const logo = this.brandingLogoBinary()
    return logo ? `/auth/admin/branding-logo?v=${logo.hash}` : ''
  }

  brandingHeaders(settings = this.raw()) {
    const publicTitle = settings.public_title?.trim() || settings.app_name?.trim() || 'yaemipaste'
    return {
      'X-Branding-Title': safeBrandingTitle(publicTitle),
      'X-Branding-Accent': accentThemeColor(settings.accent_color),
    }
  }

  registrationEnabled(): boolean {
    return this.raw().registration_enabled !== 'false'
  }

  isAnonymousUploadsEnabled(): boolean {
    return this.raw().upload_access_mode === 'public'
  }

  fileSizeLimit(): number | undefined {
    const settings = this.raw()
    if (settings.file_size_limit_unlimited === 'true') return undefined
    const value = Number(settings.file_size_limit_bytes || 0)
    return value > 0 ? value : undefined
  }

  passkeysEnabled(fallbackDefault: boolean): boolean {
    const setting = this.raw().passkeys_enabled
    return setting === undefined ? fallbackDefault : setting !== 'false'
  }

  turnstileSecret(): string {
    const stored = this.raw().turnstile_secret_key?.trim() || ''
    if (stored) {
      if (isEncryptedSecret(stored)) {
        const decrypted = decryptSecret(this.db.secretKey, stored)
        if (decrypted) return decrypted
      } else {
        return stored
      }
    }
    return process.env.TURNSTILE_SECRET_KEY?.trim() || ''
  }

  turnstileSecretConfigured(): boolean {
    return !!this.turnstileSecret()
  }

  publicSettings(passkeysDefault: boolean) {
    const settings = this.raw()
    const turnstileConfigured = this.turnstileSecretConfigured()
    return {
      app_name: settings.app_name || 'yaemipaste',
      public_title: settings.public_title || 'yaemipaste',
      registration_enabled: settings.registration_enabled !== 'false',
      base_api_url: settings.base_api_url || '',
      file_size_limit_bytes: Number(settings.file_size_limit_bytes || 0),
      file_size_limit_unlimited: settings.file_size_limit_unlimited === 'true',
      upload_access_mode: settings.upload_access_mode === 'public' ? 'public' : 'private',
      passkeys_enabled: this.passkeysEnabled(passkeysDefault),
      turnstile_site_key: settings.turnstile_site_key || '',
      turnstile_required: settings.turnstile_enabled === 'true' && !!settings.turnstile_site_key?.trim() && turnstileConfigured,
      accent_color: settings.accent_color || '',
      logo_type: settings.logo_type || '',
      logo_preset: settings.logo_preset || '',
      branding_logo_url: this.brandingLogoUrl(),
    }
  }

  safeSettings(): Record<string, string> {
    const settings = this.raw()
    const configured = !!settings.turnstile_secret_key?.trim()
    delete settings.turnstile_secret_key
    delete settings.branding_logo
    settings.turnstile_secret_configured = String(configured)
    settings.branding_logo_url = this.brandingLogoUrl()
    return settings
  }

  update(body: Record<string, any>, actorUsername: string): { updatedKeys: string[]; passkeysDisabled: boolean } {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw apiError(400, 'Invalid settings payload')
    }
    const now = nowSeconds()
    const updatedKeys: string[] = []
    let passkeysDisabled = false
    const upsert = (key: string, value: string) => {
      this.db.run(
        'INSERT INTO admin_settings (key,value,updated_at,updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by',
        [key, value, now, actorUsername],
      )
      updatedKeys.push(key)
    }

    for (const key of SETTINGS_ALLOWED_KEYS) {
      if (body[key] === undefined) continue
      let value = body[key]
      if (BOOL_KEYS.has(key)) {
        if (typeof value === 'boolean') value = value ? 'true' : 'false'
        else if (typeof value !== 'string' || !['true', 'false'].includes(value)) throw apiError(400, `${key} must be a boolean`)
        if (key === 'passkeys_enabled' && String(value).toLowerCase() === 'false') passkeysDisabled = true
      } else if (key === 'file_size_limit_bytes') {
        const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN
        if (!Number.isSafeInteger(parsed) || parsed < 0) throw apiError(400, 'file_size_limit_bytes must be a non-negative integer')
        value = String(parsed)
      } else if (STRING_KEYS.has(key)) {
        if (typeof value !== 'string') throw apiError(400, `${key} must be a string`)
      }
      if ((key === 'app_name' || key === 'public_title') && String(value).length > 100) {
        throw apiError(400, `${key} must be at most 100 characters`)
      }
      if (key === 'upload_access_mode' && !['private', 'public'].includes(value)) {
        throw apiError(400, 'Invalid upload access mode')
      }
      if (key === 'base_api_url' && value) {
        if (value.length > 2048 || /[\s\r\n\0]/.test(value)) throw apiError(400, 'Base API URL must be http(s) without credentials')
        let parsed: URL
        try { parsed = new URL(value) } catch { throw apiError(400, 'Base API URL must be http(s) without credentials') }
        if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
          throw apiError(400, 'Base API URL must be http(s) without credentials')
        }
      }
      if (key === 'accent_color' && value && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(value))) {
        throw apiError(400, 'Accent color must be a hex value like #fbbf24')
      }
      if (key === 'logo_type' && !['', 'preset', 'upload'].includes(String(value))) {
        throw apiError(400, 'Invalid logo type')
      }
      if (key === 'logo_preset' && value && !/^[a-z0-9-]{1,32}$/.test(String(value))) {
        throw apiError(400, 'Invalid logo preset')
      }
      if (key === 'branding_logo') {
        const strVal = String(value)
        if (strVal) {
          if (!/^data:image\/(?:png|jpeg|jpg|gif|webp|x-icon|svg\+xml);base64,/.test(strVal)) {
            throw apiError(400, 'Logo must be a base64 image data URL')
          }
          if (strVal.length > 1_500_000) throw apiError(400, 'Logo image is too large (max ~1 MB)')
        }
      }
      if (key === 'turnstile_secret_key') {
        const trimmed = String(value).trim()
        value = trimmed ? (isEncryptedSecret(trimmed) ? trimmed : encryptSecret(this.db.secretKey, trimmed)) : ''
      }
      upsert(key, String(value))
    }
    this.invalidate()
    return { updatedKeys, passkeysDisabled }
  }
}
