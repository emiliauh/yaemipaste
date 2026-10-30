import { encodeFileTokenFromName, fileIdFromFileName } from './fileTokens'

const MAGIC_V1_BYTES = new TextEncoder().encode('RPENC1\n')
const MAGIC_V2_BYTES = new TextEncoder().encode('RPENC2\n')
const MAGIC_LENGTH = MAGIC_V1_BYTES.byteLength
const HEADER_LENGTH_BYTES = 4
const MAX_HEADER_BYTES = 16 * 1024
// v2 layout: magic | uint32 BE header length | header JSON | sealed chunks.
// Every chunk is AES-GCM sealed separately with the nonce
// noncePrefix (7) | uint32 BE chunk counter (4) | final flag (1) and the whole
// serialized prefix as additionalData, so truncation, reordering, substitution
// and header edits all fail authentication.
const V2_ALG = 'AES-GCM-STREAM'
const V2_CHUNK_BYTES = 4 * 1024 * 1024
const V2_MAX_CHUNK_BYTES = 64 * 1024 * 1024
const V2_NONCE_PREFIX_BYTES = 7
const V2_MAX_CHUNKS = 2 ** 32
const GCM_TAG_BYTES = 16
const BLOB_MERGE_BYTES = 64 * 1024 * 1024
/** Enough for the header and first chunk of anything this app writes. */
export const ENCRYPTED_PREFIX_BYTES = MAGIC_LENGTH + HEADER_LENGTH_BYTES + MAX_HEADER_BYTES + V2_CHUNK_BYTES + GCM_TAG_BYTES
const WRONG_KEY_MESSAGE = 'Decryption failed. The key or password is incorrect.'
const CORRUPTED_MESSAGE = 'Decryption failed. The encrypted file is corrupted or incomplete.'
const BLOB_STORAGE_MESSAGE = 'The browser could not hold this file in temporary storage. Private windows have a low limit, and a browser that just started may need a few seconds. Try again in a normal window, or free up disk space.'
const KEY_STORAGE = 'rp_e2ee_keys'
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/
const BLOCKED_STORAGE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
export interface EncryptedMetadata {
  name: string
  type: string
  size: number
  createdAt: string
  uploader: string
}

interface EncryptedHeader extends EncryptedMetadata {
  v: 1
  alg: 'AES-GCM'
  iv: string
}

interface EncryptedHeaderV2 extends EncryptedMetadata {
  v: 2
  alg: typeof V2_ALG
  chunkSize: number
  noncePrefix: string
}

export type CryptoProgress = (percent: number) => void

interface StoredKey extends EncryptedMetadata {
  key: string
  origin: string
}

export interface EncryptionResult {
  blob: Blob
  key: string
  metadata: EncryptedMetadata
}

export interface DecryptionResult {
  blob: Blob
  metadata: EncryptedMetadata
}

export function supportsBrowserEncryption(): boolean {
  if (!globalThis.crypto?.subtle) return false
  if (typeof window === 'undefined') return true
  return window.isSecureContext
}

function requireBrowserEncryption(): void {
  if (supportsBrowserEncryption()) return
  throw new Error('Browser encryption requires HTTPS or localhost.')
}

function hasMagicBytes(payload: Uint8Array, magic: Uint8Array): boolean {
  if (payload.byteLength < magic.byteLength) return false
  for (let i = 0; i < magic.byteLength; i += 1) {
    if (payload[i] !== magic[i]) return false
  }
  return true
}

/** True when `prefix` (the first bytes of a payload) starts with a known format magic. */
export function hasEncryptedMagic(prefix: Uint8Array): boolean {
  return hasMagicBytes(prefix, MAGIC_V1_BYTES) || hasMagicBytes(prefix, MAGIC_V2_BYTES)
}

/** Smallest possible stored size of `size` plaintext bytes once encrypted. */
export function minimumEncryptedSize(size: number): number {
  const chunks = Math.max(1, Math.ceil(size / V2_CHUNK_BYTES))
  return size + MAGIC_LENGTH + HEADER_LENGTH_BYTES + chunks * GCM_TAG_BYTES
}

/**
 * Collects large output in Blob parts, merging them regularly so the bytes
 * leave the JS heap (browsers spill Blobs to disk).
 */
export class BlobSpool {
  private parts: BlobPart[] = []
  private pendingBytes = 0

  append(part: Uint8Array) {
    this.parts.push(part as BlobPart)
    this.pendingBytes += part.byteLength
    if (this.pendingBytes < BLOB_MERGE_BYTES) return
    this.parts = [new Blob(this.parts)]
    this.pendingBytes = 0
  }

  async finish(type: string): Promise<Blob> {
    const blob = new Blob(this.parts, { type })
    this.parts = []
    this.pendingBytes = 0
    // A Blob over the browser's storage quota is only reported when it is read.
    try {
      await blob.slice(-1).arrayBuffer()
    } catch (error) {
      console.error('Blob storage failed', { size: blob.size, error })
      throw new Error(BLOB_STORAGE_MESSAGE)
    }
    return blob
  }
}

// Not setTimeout/requestAnimationFrame: both are throttled or paused in
// background tabs, which would stall a long encryption to a crawl.
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

async function importAesKey(rawKey: string): Promise<CryptoKey> {
  requireBrowserEncryption()
  const normalized = normalizeToBase64Url(rawKey)
  if (!normalized) throw new Error('Invalid decryption key')
  const keyBytes = base64UrlToBytes(normalized)
  if (keyBytes.byteLength !== 32) throw new Error('Invalid decryption key')
  return crypto.subtle.importKey('raw', bytesToArrayBuffer(keyBytes), 'AES-GCM', false, ['decrypt'])
}

function normalizeToBase64Url(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (BASE64URL_RE.test(trimmed)) return trimmed
  if (!BASE64_RE.test(trimmed)) return null
  return trimmed.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function readStoredKeys(): Record<string, StoredKey> {
  const parsed: unknown = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY_STORAGE) ?? '{}')
    } catch {
      return {}
    }
  })()

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const safeKeys: Record<string, StoredKey> = Object.create(null)
  for (const [fileName, value] of Object.entries(parsed)) {
    if (!isSafeStorageKey(fileName)) continue
    const normalized = normalizeStoredKey(value, fileName)
    if (normalized) safeKeys[fileName] = normalized
  }

  return safeKeys
}

function writeStoredKeys(keys: Record<string, StoredKey>) {
  const safeKeys: Record<string, StoredKey> = Object.create(null)
  for (const [fileName, value] of Object.entries(keys)) {
    if (!isSafeStorageKey(fileName)) continue
    const normalized = normalizeStoredKey(value, fileName)
    if (normalized) safeKeys[fileName] = normalized
  }
  localStorage.setItem(KEY_STORAGE, JSON.stringify(safeKeys))
}

function isSafeStorageKey(fileName: string): boolean {
  return !!fileName && !BLOCKED_STORAGE_KEYS.has(fileName)
}

function normalizeStoredKey(value: unknown, fallbackName: string): StoredKey | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Partial<StoredKey>
  if (typeof candidate.key !== 'string') return null
  // allow base64url key OR 'pw:{base64url_salt}' for password-encrypted files
  const isPwKey = candidate.key.startsWith('pw:')
  const keyPayload = isPwKey ? candidate.key.slice(3) : candidate.key
  const normalizedPayload = normalizeToBase64Url(keyPayload)
  if (!normalizedPayload) return null
  const normalizedKey = isPwKey ? `pw:${normalizedPayload}` : normalizedPayload
  const origin = typeof candidate.origin === 'string' && candidate.origin.trim()
    ? candidate.origin
    : window.location.origin
  const type = typeof candidate.type === 'string' && candidate.type.trim()
    ? candidate.type
    : 'application/octet-stream'
  const createdAt = typeof candidate.createdAt === 'string' ? candidate.createdAt : ''
  const uploader = typeof candidate.uploader === 'string' && candidate.uploader
    ? candidate.uploader
    : 'Unknown (token user)'
  const size = Number.isFinite(candidate.size) && Number(candidate.size) >= 0 ? Number(candidate.size) : 0
  const name = typeof candidate.name === 'string' && candidate.name ? candidate.name : fallbackName
  return {
    key: normalizedKey,
    origin,
    name,
    type,
    size,
    createdAt,
    uploader,
  }
}

function parseHeaderMetadata(header: Record<string, unknown>): EncryptedMetadata {
  const type = typeof header.type === 'string' && header.type.trim()
    ? header.type
    : 'application/octet-stream'
  const size = Number.isFinite(header.size) && Number(header.size) >= 0 ? Number(header.size) : 0
  return {
    name: typeof header.name === 'string' && header.name ? header.name : 'decrypted-file',
    type,
    size,
    createdAt: typeof header.createdAt === 'string' ? header.createdAt : '',
    uploader: typeof header.uploader === 'string' && header.uploader ? header.uploader : 'Unknown (token user)',
  }
}

function parseEncryptedHeader(value: unknown): EncryptedHeader {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Encrypted file header is invalid')
  const header = value as Record<string, unknown>
  if (header.v !== 1 || header.alg !== 'AES-GCM') throw new Error('Unsupported encrypted file format')
  if (typeof header.iv !== 'string' || !BASE64URL_RE.test(header.iv)) {
    throw new Error('Encrypted file header is invalid')
  }
  return { v: 1, alg: 'AES-GCM', iv: header.iv, ...parseHeaderMetadata(header) }
}

function parseEncryptedHeaderV2(value: unknown): EncryptedHeaderV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Encrypted file header is invalid')
  const header = value as Record<string, unknown>
  if (header.v !== 2 || header.alg !== V2_ALG) throw new Error('Unsupported encrypted file format')
  const { chunkSize, noncePrefix } = header
  if (typeof chunkSize !== 'number' || !Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > V2_MAX_CHUNK_BYTES) {
    throw new Error('Encrypted file header is invalid')
  }
  if (typeof noncePrefix !== 'string' || !BASE64URL_RE.test(noncePrefix)
    || base64UrlToBytes(noncePrefix).byteLength !== V2_NONCE_PREFIX_BYTES) {
    throw new Error('Encrypted file header is invalid')
  }
  return { v: 2, alg: V2_ALG, chunkSize, noncePrefix, ...parseHeaderMetadata(header) }
}

function normalizeFileName(fileName: string): string {
  return fileName.replace(/^\/+/, '').replace(/[\u0000-\u001F\u007F]/g, '').trim()
}

function sanitizePathSegment(segment: string): string {
  return encodeURIComponent(segment.replace(/[\u0000-\u001F\u007F]/g, ''))
}

function encodePath(fileName: string): string {
  return normalizeFileName(fileName).split('/').map(sanitizePathSegment).join('/')
}

function streamNonce(prefix: Uint8Array, counter: number, final: boolean): Uint8Array<ArrayBuffer> {
  if (counter >= V2_MAX_CHUNKS) throw new Error('File is too large to encrypt')
  const nonce = new Uint8Array(V2_NONCE_PREFIX_BYTES + 5)
  nonce.set(prefix)
  new DataView(nonce.buffer).setUint32(V2_NONCE_PREFIX_BYTES, counter)
  nonce[nonce.byteLength - 1] = final ? 1 : 0
  return nonce
}

function reportProgress(onProgress: CryptoProgress | undefined, done: number, total: number, last: { percent: number }) {
  if (!onProgress) return
  const percent = total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 100
  if (percent === last.percent) return
  last.percent = percent
  onProgress(percent)
}

function fileMetadata(file: File, uploader: string): EncryptedMetadata {
  return {
    name: file.name,
    type: file.type || 'application/octet-stream',
    size: file.size,
    createdAt: new Date().toISOString(),
    uploader,
  }
}

async function sealFile(file: File, key: CryptoKey, metadata: EncryptedMetadata, onProgress?: CryptoProgress): Promise<Blob> {
  // Each file has its own key (random, or derived with a fresh salt), and the
  // counter is unique per chunk, so a nonce can never repeat under one key.
  const noncePrefix = crypto.getRandomValues(new Uint8Array(V2_NONCE_PREFIX_BYTES))
  const header: EncryptedHeaderV2 = {
    v: 2,
    alg: V2_ALG,
    chunkSize: V2_CHUNK_BYTES,
    noncePrefix: bytesToBase64Url(noncePrefix),
    ...metadata,
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  if (headerBytes.byteLength > MAX_HEADER_BYTES) throw new Error('File name is too long to encrypt')
  const prefix = new Uint8Array(MAGIC_LENGTH + HEADER_LENGTH_BYTES + headerBytes.byteLength)
  prefix.set(MAGIC_V2_BYTES)
  new DataView(prefix.buffer).setUint32(MAGIC_LENGTH, headerBytes.byteLength)
  prefix.set(headerBytes, MAGIC_LENGTH + HEADER_LENGTH_BYTES)

  const spool = new BlobSpool()
  spool.append(prefix)
  const chunkCount = Math.max(1, Math.ceil(file.size / V2_CHUNK_BYTES))
  const progress = { percent: -1 }
  reportProgress(onProgress, 0, chunkCount, progress)
  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * V2_CHUNK_BYTES
    const plaintext = await file.slice(start, start + V2_CHUNK_BYTES).arrayBuffer()
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: streamNonce(noncePrefix, index, index === chunkCount - 1), additionalData: prefix },
      key,
      plaintext,
    )
    spool.append(new Uint8Array(sealed))
    reportProgress(onProgress, index + 1, chunkCount, progress)
    await yieldToEventLoop()
  }
  return spool.finish('application/octet-stream')
}

export async function encryptFile(file: File, uploader: string, onProgress?: CryptoProgress): Promise<EncryptionResult> {
  requireBrowserEncryption()
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const rawKey = bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
  const metadata = fileMetadata(file, uploader)
  return {
    blob: await sealFile(file, key, metadata, onProgress),
    key: rawKey,
    metadata,
  }
}

async function openChunkedBlob(blob: Blob, key: CryptoKey, head: Uint8Array, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  const { header, bodyOffset } = readHeader(head, parseEncryptedHeaderV2)
  const additionalData = head.slice(0, bodyOffset)
  const noncePrefix = base64UrlToBytes(header.noncePrefix)
  const sealedChunkBytes = header.chunkSize + GCM_TAG_BYTES
  const bodyBytes = blob.size - bodyOffset
  // The writer always ends on a non-empty final chunk, except for an empty
  // plaintext which is one lone tag.
  const chunkCount = Math.max(1, Math.ceil(bodyBytes / sealedChunkBytes))
  const finalChunkBytes = bodyBytes - (chunkCount - 1) * sealedChunkBytes
  if (finalChunkBytes < GCM_TAG_BYTES || (chunkCount > 1 && finalChunkBytes === GCM_TAG_BYTES)) {
    throw new Error(CORRUPTED_MESSAGE)
  }

  const spool = new BlobSpool()
  const progress = { percent: -1 }
  let plaintextBytes = 0
  reportProgress(onProgress, 0, chunkCount, progress)
  for (let index = 0; index < chunkCount; index += 1) {
    const start = bodyOffset + index * sealedChunkBytes
    const sealed = await blob.slice(start, start + sealedChunkBytes).arrayBuffer()
    let plaintext: ArrayBuffer
    try {
      plaintext = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: streamNonce(noncePrefix, index, index === chunkCount - 1), additionalData },
        key,
        sealed,
      )
    } catch {
      throw new Error(index === 0 ? WRONG_KEY_MESSAGE : CORRUPTED_MESSAGE)
    }
    plaintextBytes += plaintext.byteLength
    spool.append(new Uint8Array(plaintext))
    reportProgress(onProgress, index + 1, chunkCount, progress)
    await yieldToEventLoop()
  }
  if (plaintextBytes !== header.size) throw new Error(CORRUPTED_MESSAGE)
  const metadata = {
    name: header.name,
    type: header.type,
    size: header.size,
    createdAt: header.createdAt,
    uploader: header.uploader,
  }
  return { blob: await spool.finish(metadata.type), metadata }
}

function readHeader<T>(payload: Uint8Array, parse: (value: unknown) => T): { header: T; bodyOffset: number } {
  if (payload.byteLength < MAGIC_LENGTH + HEADER_LENGTH_BYTES) {
    throw new Error('Encrypted file header is incomplete')
  }
  const headerOffset = MAGIC_LENGTH + HEADER_LENGTH_BYTES
  const headerLength = new DataView(payload.buffer, payload.byteOffset + MAGIC_LENGTH, HEADER_LENGTH_BYTES).getUint32(0)
  if (!headerLength || headerLength > MAX_HEADER_BYTES || headerOffset + headerLength > payload.byteLength) {
    throw new Error('Encrypted file header is invalid')
  }
  const headerBytes = payload.subarray(headerOffset, headerOffset + headerLength)
  try {
    return { header: parse(JSON.parse(new TextDecoder().decode(headerBytes))), bodyOffset: headerOffset + headerLength }
  } catch (error) {
    if (error instanceof Error && !(error instanceof SyntaxError)) throw error
    throw new Error('Encrypted file header is invalid')
  }
}

async function decryptBlobWithKey(blob: Blob, key: CryptoKey, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  requireBrowserEncryption()
  const head = new Uint8Array(await blob.slice(0, MAGIC_LENGTH + HEADER_LENGTH_BYTES + MAX_HEADER_BYTES).arrayBuffer())
  if (hasMagicBytes(head, MAGIC_V2_BYTES)) return openChunkedBlob(blob, key, head, onProgress)
  if (!hasMagicBytes(head, MAGIC_V1_BYTES)) {
    throw new Error('This file is not a supported encrypted file')
  }

  // Existing v1 share links: one AES-GCM message, so it has to be read whole.
  const payload = new Uint8Array(await blob.arrayBuffer())
  const { header, bodyOffset } = readHeader(payload, parseEncryptedHeader)
  const ciphertext = payload.subarray(bodyOffset)
  if (!ciphertext.byteLength) throw new Error('Encrypted payload is empty')
  let plaintext: ArrayBuffer
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlToBytes(header.iv) as unknown as BufferSource },
      key,
      ciphertext as unknown as BufferSource,
    )
  } catch {
    throw new Error(WRONG_KEY_MESSAGE)
  }
  const metadata = {
    name: header.name,
    type: header.type,
    size: header.size,
    createdAt: header.createdAt,
    uploader: header.uploader ?? 'Unknown (token user)',
  }

  return {
    blob: new Blob([plaintext], { type: metadata.type }),
    metadata,
  }
}

export type DecryptionSecret = { rawKey: string } | { password: string; salt: string }

/** Prepares a key once, so verifying and decrypting don't each run PBKDF2. */
export function resolveDecryptionKey(secret: DecryptionSecret): Promise<CryptoKey> {
  if ('rawKey' in secret) return importAesKey(secret.rawKey)
  return deriveKeyFromPassword(secret.password, base64UrlToBytes(secret.salt))
}

/** Decrypts with a key from resolveDecryptionKey(). */
export function decryptBlobWithCryptoKey(blob: Blob, key: CryptoKey, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  return decryptBlobWithKey(blob, key, onProgress)
}

/**
 * Rejects a wrong key from the start of a payload alone. `complete` says the
 * prefix is the whole file. v1 is one GCM message, so it can only be checked
 * whole; a v2 first chunk beyond the prefix (a chunkSize this app never writes)
 * is left to the full decrypt too, since the header must not choose how much
 * gets fetched.
 */
export async function verifyEncryptedPrefix(prefix: Uint8Array, key: CryptoKey, complete: boolean): Promise<void> {
  requireBrowserEncryption()
  if (!hasMagicBytes(prefix, MAGIC_V2_BYTES)) return
  const { header, bodyOffset } = readHeader(prefix, parseEncryptedHeaderV2)
  const isFinal = header.size <= header.chunkSize
  const sealedBytes = Math.min(header.size, header.chunkSize) + GCM_TAG_BYTES
  if (prefix.byteLength - bodyOffset < sealedBytes) {
    if (complete) throw new Error(CORRUPTED_MESSAGE)
    return
  }
  try {
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: streamNonce(base64UrlToBytes(header.noncePrefix), 0, isFinal), additionalData: prefix.slice(0, bodyOffset) },
      key,
      prefix.slice(bodyOffset, bodyOffset + sealedBytes),
    )
  } catch {
    throw new Error(WRONG_KEY_MESSAGE)
  }
}

export async function decryptEncryptedBlob(blob: Blob, rawKey: string, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  const key = await importAesKey(rawKey)
  return decryptBlobWithKey(blob, key, onProgress)
}

async function deriveKeyFromPassword(password: string, salt: Uint8Array): Promise<CryptoKey> {
  requireBrowserEncryption()
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: bytesToArrayBuffer(salt), iterations: 200_000, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export interface PasswordEncryptionResult {
  blob: Blob
  salt: string
  metadata: EncryptedMetadata
}

export async function encryptFileWithPassword(file: File, password: string, uploader: string, onProgress?: CryptoProgress): Promise<PasswordEncryptionResult> {
  requireBrowserEncryption()
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const saltStr = bytesToBase64Url(salt)
  const key = await deriveKeyFromPassword(password, salt)
  const metadata = fileMetadata(file, uploader)
  return {
    blob: await sealFile(file, key, metadata, onProgress),
    salt: saltStr,
    metadata,
  }
}

export async function decryptBlobWithPassword(blob: Blob, password: string, salt: string, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  requireBrowserEncryption()
  const saltBytes = base64UrlToBytes(salt)
  const key = await deriveKeyFromPassword(password, saltBytes)
  return decryptBlobWithKey(blob, key, onProgress)
}

export async function isEncryptedBlob(blob: Blob): Promise<boolean> {
  return hasEncryptedMagic(new Uint8Array(await blob.slice(0, MAGIC_LENGTH).arrayBuffer()))
}

export function rememberEncryptedFile(fileName: string, key: string, metadata: EncryptedMetadata, origin: string) {
  if (!isSafeStorageKey(fileName)) throw new Error('Invalid encrypted file identifier')
  const keys = readStoredKeys()
  keys[fileName] = { key, origin, ...metadata }
  writeStoredKeys(keys)
}

export function forgetEncryptedFile(fileName: string) {
  if (!isSafeStorageKey(fileName)) return
  const keys = readStoredKeys()
  delete keys[fileName]
  writeStoredKeys(keys)
}

function keyLookupCandidates(fileName: string): string[] {
  const cleaned = fileName.replace(/^\/+/, '')
  const candidates = new Set<string>([cleaned])
  if (cleaned.toLowerCase().endsWith('.rpenc')) candidates.add(cleaned.slice(0, -6))
  else candidates.add(`${cleaned}.rpenc`)
  const fileId = fileIdFromFileName(cleaned)
  if (fileId) {
    candidates.add(fileId)
    candidates.add(`${fileId}.rpenc`)
  }
  return [...candidates].filter(isSafeStorageKey)
}

export function getStoredEncryptedFile(fileName: string): StoredKey | null {
  if (!isSafeStorageKey(fileName)) return null
  const keys = readStoredKeys()
  for (const candidate of keyLookupCandidates(fileName)) {
    const stored = keys[candidate]
    if (!stored) continue
    if (candidate !== fileName) {
      keys[fileName] = stored
      writeStoredKeys(keys)
    }
    return stored
  }
  return null
}

export function encryptedShareUrl(fileName: string, key: string, origin = window.location.origin): string {
  if (key.startsWith('pw:')) return passwordEncryptedShareUrl(fileName, key.slice(3), origin)
  return `${origin}/file/${encodeFileTokenFromName(fileName)}/preview#${encodeURIComponent(key)}`
}

export function passwordEncryptedShareUrl(fileName: string, salt: string, origin = window.location.origin): string {
  return `${origin}/file/${encodeFileTokenFromName(fileName)}+pw:${salt}/preview`
}

export function originFromUrl(value: string): string {
  try {
    return new URL(value).origin
  } catch {
    return window.location.origin
  }
}

export function publicPathFromFileName(fileName: string): string {
  const normalized = normalizeFileName(fileName)
  const [id, ...rest] = normalized.split('.')
  if (!id) return encodePath(normalized)
  const suffix = rest.join('.')
  const tail = suffix ? `file.${suffix}` : 'file'
  return `${sanitizePathSegment(id)}/${sanitizePathSegment(tail)}`
}

export function rawFileNameFromPublicPath(pathname: string): string {
  const cleaned = normalizeFileName(pathname)
  const [idSegment = '', tailSegment = ''] = cleaned.split('/', 2)
  const id = decodeURIComponent(idSegment)
  const tail = decodeURIComponent(tailSegment)
  if (!id) return ''
  if (!tail) return id
  if (tail === 'file') return id
  if (tail.startsWith('file.')) return `${id}.${tail.slice(5)}`
  return `${id}.${tail}`
}
