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
const MAX_CACHED_KEYS = 64
const YIELD_INTERVAL_MS = 16
const UNSAFE_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
])
const UNSAFE_MIME_SUBSTRINGS = ['javascript', 'ecmascript', 'script', 'svg', 'html']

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

export interface StoredEncryptedFile extends EncryptedMetadata {
  key: string
  origin: string
}

type StoredKey = StoredEncryptedFile

export interface EncryptionResult {
  blob: Blob
  key: string
  metadata: EncryptedMetadata
}

export interface DecryptionResult {
  blob: Blob
  metadata: EncryptedMetadata
}

export interface DecryptStreamOptions {
  maxBytes?: number
  maxPlaintextBytes?: number
  onHeader?: (meta: EncryptedMetadata) => 'continue' | 'abort' | void
  onProgress?: CryptoProgress
  signal?: AbortSignal
}

export interface VerifiedEncryptedPrefix {
  header: EncryptedHeaderV2
  metadata: EncryptedMetadata
  prefixBytes: Uint8Array<ArrayBuffer>
  chunk0Plaintext: Uint8Array<ArrayBuffer>
  remainderCiphertext: Uint8Array<ArrayBuffer>
  chunkCount: number
}

class LruCache<K, V> {
  private readonly max: number
  private readonly entries = new Map<K, V>()

  constructor(max: number) {
    this.max = max
  }

  get(key: K): V | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: K, value: V): void {
    if (this.entries.has(key)) {
      this.entries.delete(key)
    } else if (this.entries.size >= this.max) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(key, value)
  }

  delete(key: K): void {
    this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }
}

const rawKeyCache = new LruCache<string, Promise<CryptoKey>>(MAX_CACHED_KEYS)
const derivedKeyCache = new LruCache<string, Promise<CryptoKey>>(MAX_CACHED_KEYS)
let derivedKeyEpoch = 0

let cachedKeys: Record<string, StoredEncryptedFile> | null = null
const aliasIndex = new Map<string, string>()
let storageListenerRegistered = false
let lastYieldAt = 0

function safeLocationOrigin(): string {
  return typeof window !== 'undefined' && window.location ? window.location.origin : ''
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function abortError(message = 'Decryption aborted'): DOMException {
  return new DOMException(message, 'AbortError')
}

/**
 * Coerces active/scriptable MIME types to a safe passive representation
 * depending on whether the decrypted payload is being previewed or downloaded.
 */
export function sanitizeDecryptedMimeType(type: string, mode: 'preview' | 'download'): string {
  const normalized = (type ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? ''
  if (!normalized) return 'application/octet-stream'
  if (
    UNSAFE_MIME_TYPES.has(normalized)
    || UNSAFE_MIME_SUBSTRINGS.some((token) => normalized.includes(token))
  ) {
    return mode === 'preview' ? 'text/plain' : 'application/octet-stream'
  }
  return normalized
}

/** Clears cached password-derived CryptoKey promises (should run on logout). */
export function clearDerivedKeyCache(): void {
  derivedKeyEpoch += 1
  derivedKeyCache.clear()
}

/** Clears the in-memory `rp_e2ee_keys` cache and alias index. */
export function clearEncryptedKeyCache(): void {
  cachedKeys = null
  aliasIndex.clear()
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
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (now - lastYieldAt < YIELD_INTERVAL_MS) return Promise.resolve()
  lastYieldAt = now
  if (typeof MessageChannel !== 'undefined') {
    return new Promise((resolve) => {
      const channel = new MessageChannel()
      channel.port1.onmessage = () => {
        channel.port1.onmessage = null
        channel.port1.close()
        channel.port2.close()
        resolve()
      }
      channel.port2.postMessage(null)
    })
  }
  return new Promise((resolve) => setTimeout(resolve, 0))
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
  const cached = rawKeyCache.get(normalized)
  if (cached) return cached
  const keyBytes = base64UrlToBytes(normalized)
  if (keyBytes.byteLength !== 32) throw new Error('Invalid decryption key')
  const pending = crypto.subtle
    .importKey('raw', bytesToArrayBuffer(keyBytes), 'AES-GCM', false, ['decrypt'])
    .catch((err) => {
      rawKeyCache.delete(normalized)
      throw err
    })
  rawKeyCache.set(normalized, pending)
  return pending
}

function normalizeToBase64Url(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  if (BASE64URL_RE.test(trimmed)) return trimmed
  if (!BASE64_RE.test(trimmed)) return null
  return trimmed.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function ensureStorageListener(): void {
  if (storageListenerRegistered || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return
  }
  storageListenerRegistered = true
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key === KEY_STORAGE) {
      clearEncryptedKeyCache()
    }
  })
}

function readStoredKeys(): Record<string, StoredKey> {
  if (typeof localStorage === 'undefined') return Object.create(null)
  const parsed: unknown = (() => {
    try {
      return JSON.parse(localStorage.getItem(KEY_STORAGE) ?? '{}')
    } catch {
      return {}
    }
  })()

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return Object.create(null)
  const safeKeys: Record<string, StoredKey> = Object.create(null)
  for (const [fileName, value] of Object.entries(parsed)) {
    if (!isSafeStorageKey(fileName)) continue
    const normalized = normalizeStoredKey(value, fileName)
    if (normalized) safeKeys[fileName] = normalized
  }

  return safeKeys
}

function writeStoredKeys(keys: Record<string, StoredKey>) {
  if (typeof localStorage === 'undefined') return
  const safeKeys: Record<string, StoredKey> = Object.create(null)
  for (const [fileName, value] of Object.entries(keys)) {
    if (!isSafeStorageKey(fileName)) continue
    const normalized = normalizeStoredKey(value, fileName)
    if (normalized) safeKeys[fileName] = normalized
  }
  localStorage.setItem(KEY_STORAGE, JSON.stringify(safeKeys))
}

function rebuildAliasIndex(keys: Record<string, StoredKey>): void {
  aliasIndex.clear()
  const entries = Object.keys(keys)
  // Pass 1: exact and leading-slash-stripped names take highest priority.
  for (const canonical of entries) {
    if (!isSafeStorageKey(canonical)) continue
    aliasIndex.set(canonical, canonical)
    const cleaned = canonical.replace(/^\/+/, '')
    if (cleaned && isSafeStorageKey(cleaned) && !aliasIndex.has(cleaned)) {
      aliasIndex.set(cleaned, canonical)
    }
  }
  // Pass 2: .rpenc suffix toggle aliases.
  for (const canonical of entries) {
    const cleaned = canonical.replace(/^\/+/, '')
    if (!cleaned || !isSafeStorageKey(cleaned)) continue
    const toggled = cleaned.toLowerCase().endsWith('.rpenc') ? cleaned.slice(0, -6) : `${cleaned}.rpenc`
    if (isSafeStorageKey(toggled) && !aliasIndex.has(toggled)) {
      aliasIndex.set(toggled, canonical)
    }
  }
  // Pass 3: base fileId aliases.
  for (const canonical of entries) {
    const cleaned = canonical.replace(/^\/+/, '')
    if (!cleaned) continue
    const fileId = fileIdFromFileName(cleaned)
    if (!fileId) continue
    if (isSafeStorageKey(fileId) && !aliasIndex.has(fileId)) {
      aliasIndex.set(fileId, canonical)
    }
    const idWithExt = `${fileId}.rpenc`
    if (isSafeStorageKey(idWithExt) && !aliasIndex.has(idWithExt)) {
      aliasIndex.set(idWithExt, canonical)
    }
  }
}

function ensureKeyCache(): Record<string, StoredKey> {
  ensureStorageListener()
  if (cachedKeys !== null) return cachedKeys
  cachedKeys = readStoredKeys()
  rebuildAliasIndex(cachedKeys)
  return cachedKeys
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
    : safeLocationOrigin()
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

async function sealFile(
  file: File,
  key: CryptoKey,
  metadata: EncryptedMetadata,
  onProgress?: CryptoProgress,
  signal?: AbortSignal,
): Promise<Blob> {
  throwIfAborted(signal)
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
    throwIfAborted(signal)
    const start = index * V2_CHUNK_BYTES
    const plaintext = await file.slice(start, start + V2_CHUNK_BYTES).arrayBuffer()
    throwIfAborted(signal)
    const sealed = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: streamNonce(noncePrefix, index, index === chunkCount - 1), additionalData: prefix },
      key,
      plaintext,
    )
    throwIfAborted(signal)
    spool.append(new Uint8Array(sealed))
    reportProgress(onProgress, index + 1, chunkCount, progress)
    await yieldToEventLoop()
  }
  throwIfAborted(signal)
  return spool.finish('application/octet-stream')
}

export async function encryptFile(
  file: File,
  uploader: string,
  onProgress?: CryptoProgress,
  signal?: AbortSignal,
): Promise<EncryptionResult> {
  requireBrowserEncryption()
  throwIfAborted(signal)
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  throwIfAborted(signal)
  const rawKey = bytesToBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', key)))
  const metadata = fileMetadata(file, uploader)
  return {
    blob: await sealFile(file, key, metadata, onProgress, signal),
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
  return { blob: await spool.finish(sanitizeDecryptedMimeType(metadata.type, 'preview')), metadata }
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
    blob: new Blob([plaintext], { type: sanitizeDecryptedMimeType(metadata.type, 'preview') }),
    metadata,
  }
}

class ResponseByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | null
  private fallbackLoaded = false
  private readonly chunks: Uint8Array[] = []
  private headOffset = 0
  private queuedBytes = 0
  private eof = false
  private closed = false
  private totalRead = 0
  private readonly response: Response | null

  constructor(response: Response | null, initialBytes?: Uint8Array) {
    this.response = response
    this.reader = response?.body?.getReader() ?? null
    if (!response) {
      this.fallbackLoaded = true
    }
    if (initialBytes && initialBytes.byteLength > 0) {
      this.chunks.push(initialBytes)
      this.queuedBytes = initialBytes.byteLength
      this.totalRead = initialBytes.byteLength
    }
    if (!response && this.queuedBytes === 0) {
      this.eof = true
    }
  }

  get bytesRead(): number {
    return this.totalRead
  }

  get availableBytes(): number {
    return this.queuedBytes
  }

  async cancel(): Promise<void> {
    if (this.closed) return
    this.closed = true
    if (this.reader) {
      await this.reader.cancel().catch(() => undefined)
      try {
        this.reader.releaseLock()
      } catch {
        // already released
      }
    }
  }

  async readNextChunk(signal?: AbortSignal): Promise<boolean> {
    if (this.eof) return false
    throwIfAborted(signal)
    if (!this.reader) {
      if (!this.fallbackLoaded && this.response) {
        this.fallbackLoaded = true
        const buf = new Uint8Array(await this.response.arrayBuffer())
        throwIfAborted(signal)
        if (buf.byteLength > 0) {
          this.chunks.push(buf)
          this.queuedBytes += buf.byteLength
          this.totalRead += buf.byteLength
        }
      }
      this.eof = true
      return this.queuedBytes > 0
    }
    const { done, value } = await this.reader.read()
    throwIfAborted(signal)
    if (done) {
      this.eof = true
      return false
    }
    if (value && value.byteLength > 0) {
      this.chunks.push(value)
      this.queuedBytes += value.byteLength
      this.totalRead += value.byteLength
    }
    return true
  }

  async fillUntil(needed: number, signal?: AbortSignal): Promise<boolean> {
    while (this.queuedBytes < needed && !this.eof) {
      await this.readNextChunk(signal)
    }
    return this.queuedBytes >= needed
  }

  peek(length: number): Uint8Array<ArrayBuffer> {
    const take = Math.min(length, this.queuedBytes)
    const out = new Uint8Array(take)
    let copied = 0
    let chunkIndex = 0
    let offset = this.headOffset
    while (copied < take && chunkIndex < this.chunks.length) {
      const chunk = this.chunks[chunkIndex]
      const available = chunk.byteLength - offset
      const n = Math.min(available, take - copied)
      out.set(chunk.subarray(offset, offset + n), copied)
      copied += n
      chunkIndex += 1
      offset = 0
    }
    return out
  }

  consume(length: number): Uint8Array<ArrayBuffer> {
    const take = Math.min(length, this.queuedBytes)
    const out = new Uint8Array(take)
    let copied = 0
    while (copied < take && this.chunks.length > 0) {
      const chunk = this.chunks[0]
      const available = chunk.byteLength - this.headOffset
      const n = Math.min(available, take - copied)
      out.set(chunk.subarray(this.headOffset, this.headOffset + n), copied)
      copied += n
      this.headOffset += n
      this.queuedBytes -= n
      if (this.headOffset >= chunk.byteLength) {
        this.chunks.shift()
        this.headOffset = 0
      }
    }
    return out
  }

  async hasExtraBytes(signal?: AbortSignal): Promise<boolean> {
    if (this.queuedBytes > 0) return true
    if (this.eof) return false
    await this.fillUntil(1, signal)
    return this.queuedBytes > 0
  }
}

/**
 * Decrypts an encrypted HTTP `Response` in a single streaming pass without
 * buffering the whole payload or issuing a separate Range preflight.
 */
export async function decryptStreamWithCryptoKey(
  response: Response,
  key: CryptoKey,
  options: DecryptStreamOptions = {},
): Promise<DecryptionResult> {
  requireBrowserEncryption()
  throwIfAborted(options.signal)

  const byteReader = new ResponseByteReader(response)
  const onAbort = () => {
    void byteReader.cancel()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const hasMagic = await byteReader.fillUntil(MAGIC_LENGTH, options.signal)
    if (!hasMagic) throw new Error('This file is not a supported encrypted file')
    const magic = byteReader.peek(MAGIC_LENGTH)

    if (hasMagicBytes(magic, MAGIC_V2_BYTES)) {
      const hasLength = await byteReader.fillUntil(MAGIC_LENGTH + HEADER_LENGTH_BYTES, options.signal)
      if (!hasLength) throw new Error('Encrypted file header is incomplete')
      const lengthProbe = byteReader.peek(MAGIC_LENGTH + HEADER_LENGTH_BYTES)
      const headerLength = new DataView(lengthProbe.buffer, lengthProbe.byteOffset + MAGIC_LENGTH, HEADER_LENGTH_BYTES).getUint32(0)
      if (!headerLength || headerLength > MAX_HEADER_BYTES) {
        throw new Error('Encrypted file header is invalid')
      }

      const bodyOffset = MAGIC_LENGTH + HEADER_LENGTH_BYTES + headerLength
      const hasHeader = await byteReader.fillUntil(bodyOffset, options.signal)
      if (!hasHeader) throw new Error('Encrypted file header is incomplete')

      const prefix = byteReader.consume(bodyOffset)
      const { header } = readHeader(prefix, parseEncryptedHeaderV2)
      const metadata: EncryptedMetadata = {
        name: header.name,
        type: header.type,
        size: header.size,
        createdAt: header.createdAt,
        uploader: header.uploader,
      }

      if (options.maxBytes !== undefined && metadata.size > options.maxBytes) {
        await byteReader.cancel()
        throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
      }
      if (options.onHeader?.(metadata) === 'abort') {
        await byteReader.cancel()
        throw abortError()
      }

      const noncePrefix = base64UrlToBytes(header.noncePrefix)
      const chunkCount = Math.max(1, Math.ceil(header.size / header.chunkSize))
      const spool = new BlobSpool()
      const progress = { percent: -1 }
      let plaintextBytes = 0
      let stoppedForPreview = false
      const maxPlaintext = options.maxPlaintextBytes !== undefined
        ? Math.max(0, options.maxPlaintextBytes)
        : undefined

      reportProgress(options.onProgress, 0, chunkCount, progress)

      for (let index = 0; index < chunkCount; index += 1) {
        throwIfAborted(options.signal)
        const isFinal = index === chunkCount - 1
        const expectedPlaintextBytes = isFinal ? (header.size - index * header.chunkSize) : header.chunkSize
        if (expectedPlaintextBytes < 0) throw new Error(CORRUPTED_MESSAGE)
        const expectedSealedBytes = expectedPlaintextBytes + GCM_TAG_BYTES

        const hasChunk = await byteReader.fillUntil(expectedSealedBytes, options.signal)
        if (!hasChunk) {
          await byteReader.cancel()
          throw new Error(CORRUPTED_MESSAGE)
        }

        const sealed = byteReader.consume(expectedSealedBytes)
        let plaintext: ArrayBuffer
        try {
          plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: streamNonce(noncePrefix, index, isFinal), additionalData: prefix },
            key,
            sealed,
          )
        } catch {
          await byteReader.cancel()
          throw new Error(index === 0 ? WRONG_KEY_MESSAGE : CORRUPTED_MESSAGE)
        }
        throwIfAborted(options.signal)

        const plainView = new Uint8Array(plaintext)
        if (maxPlaintext !== undefined) {
          const remaining = Math.max(0, maxPlaintext - plaintextBytes)
          if (plainView.byteLength >= remaining) {
            if (remaining > 0) spool.append(plainView.subarray(0, remaining))
            plaintextBytes += remaining
            stoppedForPreview = true
            reportProgress(options.onProgress, chunkCount, chunkCount, progress)
            await byteReader.cancel()
            break
          }
        }

        spool.append(plainView)
        plaintextBytes += plainView.byteLength
        reportProgress(options.onProgress, index + 1, chunkCount, progress)
        await yieldToEventLoop()
      }

      if (!stoppedForPreview) {
        if (await byteReader.hasExtraBytes(options.signal)) {
          await byteReader.cancel()
          throw new Error(CORRUPTED_MESSAGE)
        }
        if (plaintextBytes !== header.size) {
          throw new Error(CORRUPTED_MESSAGE)
        }
      }

      return {
        blob: await spool.finish(sanitizeDecryptedMimeType(metadata.type, 'preview')),
        metadata,
      }
    }

    if (!hasMagicBytes(magic, MAGIC_V1_BYTES)) {
      await byteReader.cancel()
      throw new Error('This file is not a supported encrypted file')
    }

    // Legacy V1 payloads: single AES-GCM ciphertext, bounded by maxBytes.
    const rawContentLength = response.headers.has('content-encoding')
      ? null
      : response.headers.get('content-length')
    const contentLength = rawContentLength && /^\d+$/.test(rawContentLength) ? Number(rawContentLength) : null
    if (options.maxBytes !== undefined && contentLength !== null && contentLength > options.maxBytes) {
      await byteReader.cancel()
      throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
    }

    const hasLength = await byteReader.fillUntil(MAGIC_LENGTH + HEADER_LENGTH_BYTES, options.signal)
    if (!hasLength) throw new Error('Encrypted file header is incomplete')
    const lengthProbe = byteReader.peek(MAGIC_LENGTH + HEADER_LENGTH_BYTES)
    const headerLength = new DataView(lengthProbe.buffer, lengthProbe.byteOffset + MAGIC_LENGTH, HEADER_LENGTH_BYTES).getUint32(0)
    if (!headerLength || headerLength > MAX_HEADER_BYTES) {
      throw new Error('Encrypted file header is invalid')
    }
    const bodyOffset = MAGIC_LENGTH + HEADER_LENGTH_BYTES + headerLength
    if (options.maxBytes !== undefined && bodyOffset > options.maxBytes) {
      await byteReader.cancel()
      throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
    }
    const hasHeader = await byteReader.fillUntil(bodyOffset, options.signal)
    if (!hasHeader) throw new Error('Encrypted file header is incomplete')

    const prefix = byteReader.consume(bodyOffset)
    const { header } = readHeader(prefix, parseEncryptedHeader)
    const metadata: EncryptedMetadata = {
      name: header.name,
      type: header.type,
      size: header.size,
      createdAt: header.createdAt,
      uploader: header.uploader ?? 'Unknown (token user)',
    }
    if (options.maxBytes !== undefined && metadata.size > options.maxBytes) {
      await byteReader.cancel()
      throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
    }
    if (options.onHeader?.(metadata) === 'abort') {
      await byteReader.cancel()
      throw abortError()
    }

    const progress = { percent: -1 }
    reportProgress(options.onProgress, 0, contentLength ?? 100, progress)
    while (await byteReader.readNextChunk(options.signal)) {
      if (options.maxBytes !== undefined && byteReader.bytesRead > options.maxBytes) {
        await byteReader.cancel()
        throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
      }
      if (contentLength && contentLength > 0) {
        reportProgress(options.onProgress, Math.min(byteReader.bytesRead, contentLength), contentLength, progress)
      }
    }
    if (options.maxBytes !== undefined && byteReader.bytesRead > options.maxBytes) {
      throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
    }

    const ciphertext = byteReader.consume(byteReader.availableBytes)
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

    let plainView = new Uint8Array(plaintext)
    if (options.maxPlaintextBytes !== undefined && plainView.byteLength > options.maxPlaintextBytes) {
      plainView = plainView.subarray(0, Math.max(0, options.maxPlaintextBytes))
    }
    options.onProgress?.(100)
    return {
      blob: new Blob([plainView], { type: sanitizeDecryptedMimeType(metadata.type, 'preview') }),
      metadata,
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    await byteReader.cancel()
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

export async function decryptStreamFromVerifiedPrefix(
  verified: VerifiedEncryptedPrefix,
  tailResponse: Response | null,
  key: CryptoKey,
  options: DecryptStreamOptions = {},
): Promise<DecryptionResult> {
  requireBrowserEncryption()
  const cancelTail = async () => {
    await tailResponse?.body?.cancel().catch(() => undefined)
  }
  if (options.signal?.aborted) {
    await cancelTail()
    throwIfAborted(options.signal)
  }

  const { header, metadata, prefixBytes, chunk0Plaintext, remainderCiphertext, chunkCount } = verified
  if (options.maxBytes !== undefined && metadata.size > options.maxBytes) {
    await cancelTail()
    throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
  }
  if (options.onHeader?.(metadata) === 'abort') {
    await cancelTail()
    throw abortError()
  }

  const byteReader = new ResponseByteReader(tailResponse, remainderCiphertext)
  const onAbort = () => {
    void byteReader.cancel()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const noncePrefix = base64UrlToBytes(header.noncePrefix)
    const spool = new BlobSpool()
    const progress = { percent: -1 }
    let plaintextBytes = 0
    let stoppedForPreview = false
    const maxPlaintext = options.maxPlaintextBytes !== undefined
      ? Math.max(0, options.maxPlaintextBytes)
      : undefined

    reportProgress(options.onProgress, 0, chunkCount, progress)

    if (maxPlaintext !== undefined) {
      const remaining = Math.max(0, maxPlaintext - plaintextBytes)
      if (chunk0Plaintext.byteLength >= remaining) {
        if (remaining > 0) spool.append(chunk0Plaintext.subarray(0, remaining))
        plaintextBytes += remaining
        stoppedForPreview = true
        reportProgress(options.onProgress, chunkCount, chunkCount, progress)
        await byteReader.cancel()
      } else {
        spool.append(chunk0Plaintext)
        plaintextBytes += chunk0Plaintext.byteLength
        reportProgress(options.onProgress, 1, chunkCount, progress)
      }
    } else {
      spool.append(chunk0Plaintext)
      plaintextBytes += chunk0Plaintext.byteLength
      reportProgress(options.onProgress, 1, chunkCount, progress)
    }

    if (!stoppedForPreview) {
      for (let index = 1; index < chunkCount; index += 1) {
        throwIfAborted(options.signal)
        const isFinal = index === chunkCount - 1
        const expectedPlaintextBytes = isFinal ? (header.size - index * header.chunkSize) : header.chunkSize
        if (expectedPlaintextBytes < 0) throw new Error(CORRUPTED_MESSAGE)
        const expectedSealedBytes = expectedPlaintextBytes + GCM_TAG_BYTES

        const hasChunk = await byteReader.fillUntil(expectedSealedBytes, options.signal)
        if (!hasChunk) {
          await byteReader.cancel()
          throw new Error(CORRUPTED_MESSAGE)
        }

        const sealed = byteReader.consume(expectedSealedBytes)
        let plaintext: ArrayBuffer
        try {
          plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: streamNonce(noncePrefix, index, isFinal), additionalData: prefixBytes },
            key,
            sealed,
          )
        } catch {
          await byteReader.cancel()
          throw new Error(CORRUPTED_MESSAGE)
        }
        throwIfAborted(options.signal)

        const plainView = new Uint8Array(plaintext)
        if (maxPlaintext !== undefined) {
          const remaining = Math.max(0, maxPlaintext - plaintextBytes)
          if (plainView.byteLength >= remaining) {
            if (remaining > 0) spool.append(plainView.subarray(0, remaining))
            plaintextBytes += remaining
            stoppedForPreview = true
            reportProgress(options.onProgress, chunkCount, chunkCount, progress)
            await byteReader.cancel()
            break
          }
        }

        spool.append(plainView)
        plaintextBytes += plainView.byteLength
        reportProgress(options.onProgress, index + 1, chunkCount, progress)
        await yieldToEventLoop()
      }
    }

    if (!stoppedForPreview) {
      if (await byteReader.hasExtraBytes(options.signal)) {
        await byteReader.cancel()
        throw new Error(CORRUPTED_MESSAGE)
      }
      if (plaintextBytes !== header.size) {
        throw new Error(CORRUPTED_MESSAGE)
      }
    }

    return {
      blob: await spool.finish(sanitizeDecryptedMimeType(metadata.type, 'preview')),
      metadata,
    }
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
    await byteReader.cancel()
  }
}

export async function verifyAndOpenEncryptedPrefix(
  prefix: Uint8Array,
  key: CryptoKey,
  complete: boolean,
): Promise<VerifiedEncryptedPrefix | null> {
  requireBrowserEncryption()
  if (!hasMagicBytes(prefix, MAGIC_V2_BYTES)) return null
  const { header, bodyOffset } = readHeader(prefix, parseEncryptedHeaderV2)
  const chunkCount = Math.max(1, Math.ceil(header.size / header.chunkSize))
  const isFinal = chunkCount === 1
  const expectedPlaintextBytes = isFinal ? header.size : header.chunkSize
  const sealedBytes = expectedPlaintextBytes + GCM_TAG_BYTES
  if (prefix.byteLength - bodyOffset < sealedBytes) {
    if (complete) throw new Error(CORRUPTED_MESSAGE)
    return null
  }
  const prefixBytes = prefix.slice(0, bodyOffset)
  let plaintext: ArrayBuffer
  try {
    plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: streamNonce(base64UrlToBytes(header.noncePrefix), 0, isFinal), additionalData: prefixBytes },
      key,
      prefix.slice(bodyOffset, bodyOffset + sealedBytes),
    )
  } catch {
    throw new Error(WRONG_KEY_MESSAGE)
  }
  const chunk0Plaintext = new Uint8Array(plaintext)
  if (chunk0Plaintext.byteLength !== expectedPlaintextBytes) {
    throw new Error(CORRUPTED_MESSAGE)
  }
  return {
    header,
    metadata: {
      name: header.name,
      type: header.type,
      size: header.size,
      createdAt: header.createdAt,
      uploader: header.uploader,
    },
    prefixBytes,
    chunk0Plaintext,
    remainderCiphertext: prefix.subarray(bodyOffset + sealedBytes) as Uint8Array<ArrayBuffer>,
    chunkCount,
  }
}

/**
 * Rejects a wrong key from the start of a payload alone. `complete` says the
 * prefix is the whole file. v1 is one GCM message, so it can only be checked
 * whole; a v2 first chunk beyond the prefix (a chunkSize this app never writes)
 * is left to the full decrypt too, since the header must not choose how much
 * gets fetched.
 */
export async function verifyEncryptedPrefix(prefix: Uint8Array, key: CryptoKey, complete: boolean): Promise<void> {
  await verifyAndOpenEncryptedPrefix(prefix, key, complete)
}

/**
 * True when `prefix` is a complete V2 header plus all ciphertext bytes needed
 * to decrypt Chunk 0 and produce at least `maxPlaintextBytes` plaintext bytes
 * (or the entire file when smaller).
 */
export function prefixCoversPlaintext(prefix: Uint8Array, maxPlaintextBytes: number): boolean {
  if (!hasMagicBytes(prefix, MAGIC_V2_BYTES)) return false
  try {
    const { header, bodyOffset } = readHeader(prefix, parseEncryptedHeaderV2)
    if (maxPlaintextBytes > header.chunkSize && header.size > header.chunkSize) return false
    const chunk0SealedBytes = Math.min(header.size, header.chunkSize) + GCM_TAG_BYTES
    return prefix.byteLength >= bodyOffset + chunk0SealedBytes
  } catch {
    return false
  }
}

export async function decryptEncryptedBlob(blob: Blob, rawKey: string, onProgress?: CryptoProgress): Promise<DecryptionResult> {
  const key = await importAesKey(rawKey)
  return decryptBlobWithKey(blob, key, onProgress)
}

async function deriveKeyFromPassword(password: string, salt: Uint8Array): Promise<CryptoKey> {
  requireBrowserEncryption()
  const cacheKey = `${bytesToBase64Url(salt)}:${password}`
  const cached = derivedKeyCache.get(cacheKey)
  if (cached) return cached
  const epoch = derivedKeyEpoch
  const pending = (async () => {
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
  })().catch((err) => {
    if (derivedKeyEpoch === epoch) derivedKeyCache.delete(cacheKey)
    throw err
  })
  if (derivedKeyEpoch === epoch) derivedKeyCache.set(cacheKey, pending)
  return pending
}

export interface PasswordEncryptionResult {
  blob: Blob
  salt: string
  metadata: EncryptedMetadata
}

export async function encryptFileWithPassword(
  file: File,
  password: string,
  uploader: string,
  onProgress?: CryptoProgress,
  signal?: AbortSignal,
): Promise<PasswordEncryptionResult> {
  requireBrowserEncryption()
  throwIfAborted(signal)
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const saltStr = bytesToBase64Url(salt)
  const key = await deriveKeyFromPassword(password, salt)
  throwIfAborted(signal)
  const metadata = fileMetadata(file, uploader)
  return {
    blob: await sealFile(file, key, metadata, onProgress, signal),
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
  const keys = ensureKeyCache()
  const normalized = normalizeStoredKey({ key, origin, ...metadata }, fileName)
  if (!normalized) throw new Error('Invalid encrypted key')
  keys[fileName] = normalized
  rebuildAliasIndex(keys)
  writeStoredKeys(keys)
}

export function forgetEncryptedFile(fileName: string) {
  if (!isSafeStorageKey(fileName)) return
  const keys = ensureKeyCache()
  const cleaned = fileName.replace(/^\/+/, '')
  let changed = false
  if (fileName in keys) {
    delete keys[fileName]
    changed = true
  }
  if (cleaned && cleaned in keys) {
    delete keys[cleaned]
    changed = true
  }
  if (!changed) return
  rebuildAliasIndex(keys)
  writeStoredKeys(keys)
}

function lookupAliasCanonical(keys: Record<string, StoredKey>, fileName: string): StoredKey | null {
  const cleaned = fileName.replace(/^\/+/, '')
  if (!cleaned) return null
  const exactAlias = aliasIndex.get(cleaned)
  if (exactAlias && keys[exactAlias]) return keys[exactAlias]
  const toggled = cleaned.toLowerCase().endsWith('.rpenc') ? cleaned.slice(0, -6) : `${cleaned}.rpenc`
  if (isSafeStorageKey(toggled)) {
    const toggledAlias = aliasIndex.get(toggled)
    if (toggledAlias && keys[toggledAlias]) return keys[toggledAlias]
  }
  const fileId = fileIdFromFileName(cleaned)
  if (fileId) {
    if (isSafeStorageKey(fileId)) {
      const idAlias = aliasIndex.get(fileId)
      if (idAlias && keys[idAlias]) return keys[idAlias]
    }
    const idWithExt = `${fileId}.rpenc`
    if (isSafeStorageKey(idWithExt)) {
      const idExtAlias = aliasIndex.get(idWithExt)
      if (idExtAlias && keys[idExtAlias]) return keys[idExtAlias]
    }
  }
  return null
}

export function getStoredEncryptedFile(fileName: string): StoredKey | null {
  if (!isSafeStorageKey(fileName)) return null
  const keys = ensureKeyCache()
  const direct = keys[fileName]
  if (direct) return direct
  const cleaned = fileName.replace(/^\/+/, '')
  if (cleaned && isSafeStorageKey(cleaned) && keys[cleaned]) return keys[cleaned]
  return lookupAliasCanonical(keys, fileName)
}

export function encryptedShareUrl(fileName: string, key: string, origin = safeLocationOrigin()): string {
  if (key.startsWith('pw:')) return passwordEncryptedShareUrl(fileName, key.slice(3), origin)
  return `${origin}/file/${encodeFileTokenFromName(fileName)}/preview#${encodeURIComponent(key)}`
}

export function passwordEncryptedShareUrl(fileName: string, salt: string, origin = safeLocationOrigin()): string {
  return `${origin}/file/${encodeFileTokenFromName(fileName)}+pw:${salt}/preview`
}

export function originFromUrl(value: string): string {
  try {
    return new URL(value).origin
  } catch {
    return safeLocationOrigin()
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
