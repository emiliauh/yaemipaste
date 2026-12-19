import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

export const SECRET_KEY_PURPOSE = 'yaemipaste-webhook-secret:'

export function isInstallerSecret(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value) && !/^([a-f0-9])\1{63}$/.test(value)
}

export function deriveSecretKey(jwtSecret: string, purpose = SECRET_KEY_PURPOSE): Buffer {
  return createHash('sha256').update(purpose).update(jwtSecret).digest()
}

export function encryptSecret(key: Buffer, plaintext: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${encrypted.toString('base64url')}`
}

export function decryptSecret(key: Buffer, ciphertext: string | null | undefined): string | null {
  if (!ciphertext) return null
  try {
    const parts = ciphertext.split(':')
    if (parts.length !== 4 || parts[0] !== 'v1') return null
    const iv = Buffer.from(parts[1], 'base64url')
    const tag = Buffer.from(parts[2], 'base64url')
    const encrypted = Buffer.from(parts[3], 'base64url')
    if (iv.length !== 12 || tag.length !== 16) return null
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
  } catch {
    return null
  }
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  if (!value || !value.startsWith('v1:')) return false
  const parts = value.split(':')
  return parts.length === 4 && parts[1].length > 0 && parts[2].length > 0 && parts[3].length > 0
}

export function tokenPreview(value: string): string {
  return value.length <= 8 ? `${value.slice(0, 3)}…` : `${value.slice(0, 4)}…${value.slice(-4)}`
}

export interface ParsedDataUrlImage {
  mime: string
  buffer: Buffer
  hash: string
}

export const AVATAR_ALLOWED_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp'])
export const BRANDING_LOGO_ALLOWED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/x-icon',
  'image/svg+xml',
])

export function parseDataUrlImage(
  dataUrl: string,
  allowedMimes: Set<string>,
  maxChars: number,
  options: { strictBase64?: boolean } = {},
): ParsedDataUrlImage | null {
  const value = dataUrl.trim()
  if (!value || value.length > maxChars) return null
  const match = value.match(/^data:(image\/(?:png|jpeg|jpg|gif|webp|x-icon|svg\+xml));base64,([A-Za-z0-9+/=]+)$/)
  if (!match) return null
  const mime = match[1] === 'image/jpg' ? 'image/jpeg' : match[1]
  if (!allowedMimes.has(mime)) return null
  const b64 = match[2]
  if (options.strictBase64) {
    if (b64.length % 4 !== 0) return null
    const buffer = Buffer.from(b64, 'base64')
    if (buffer.toString('base64') !== b64) return null
    return {
      mime,
      buffer,
      hash: createHash('sha256').update(buffer).digest('base64url').slice(0, 16),
    }
  }
  const buffer = Buffer.from(b64, 'base64')
  if (!buffer.length) return null
  return {
    mime,
    buffer,
    hash: createHash('sha256').update(buffer).digest('base64url').slice(0, 16),
  }
}
