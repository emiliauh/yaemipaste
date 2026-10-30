import { BlobSpool, ENCRYPTED_PREFIX_BYTES, hasEncryptedMagic, verifyEncryptedPrefix } from './e2ee'

// Only the magic is needed to recognise an encrypted payload.
const SNIFF_BYTES = 16
// Removing the frame must never race a slow server's first byte.
const DOWNLOAD_FRAME_LIFETIME_MS = 60 * 60 * 1000

/** Hovering must stay cheap: nothing above this is ever fetched for a hover card. */
export const HOVER_PREVIEW_MAX_BYTES = 24 * 1024 * 1024
/** Above this, previews stream from the URL (or need a download) instead of being held in a Blob. */
export const BLOB_PREVIEW_MAX_BYTES = 64 * 1024 * 1024
/** Above this, decrypting needs an explicit click and an in-app preview is not offered. */
export const LARGE_ENCRYPTED_BYTES = 512 * 1024 * 1024

export interface PayloadPrefix {
  ok: boolean
  status: number
  bytes: Uint8Array<ArrayBuffer>
  encrypted: boolean
  /** Full size of the file when the server reported it. */
  totalSize: number | null
  contentType: string
}

function reportedTotalSize(response: Response): number | null {
  const range = response.headers.get('content-range')?.match(/\/(\d+)\s*$/)
  if (range) return Number(range[1])
  if (response.status !== 200 || response.headers.has('content-encoding')) return null
  const length = response.headers.get('content-length')
  return length && /^\d+$/.test(length) ? Number(length) : null
}

async function readPrefix(response: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const prefix = new Uint8Array(maxBytes)
  const reader = response.body?.getReader()
  let length = 0
  if (!reader) return prefix.slice(0, 0)
  try {
    while (length < maxBytes) {
      const { done, value } = await reader.read()
      if (done) break
      const take = value.subarray(0, maxBytes - length)
      prefix.set(take, length)
      length += take.byteLength
    }
  } finally {
    // A server that ignored Range is mid-way through the whole file: stop it.
    void reader.cancel().catch(() => undefined)
  }
  return prefix.slice(0, length)
}

/**
 * Reads at most `maxBytes` from the start of a file. Asks for a Range, and
 * still only reads the start of the body if the server answers 200 anyway.
 */
export async function fetchPayloadPrefix(url: string, maxBytes: number, init: RequestInit = {}): Promise<PayloadPrefix> {
  const request = (headers: HeadersInit) => fetch(url, { cache: 'no-store', ...init, headers })
  let response: Response
  try {
    response = await request({ ...(init.headers as Record<string, string> | undefined), Range: `bytes=0-${maxBytes - 1}` })
  } catch (error) {
    if ((error as DOMException | null)?.name === 'AbortError') throw error
    // A proxy or older API that rejects the Range header in a CORS preflight.
    response = await request(init.headers ?? {})
  }
  // 416 is the answer to any Range on an empty file.
  const empty = response.status === 416
  const ok = response.ok || empty
  const bytes = ok && !empty ? await readPrefix(response, maxBytes) : new Uint8Array(0)
  if (!ok || empty) void response.body?.cancel().catch(() => undefined)
  return {
    ok,
    status: response.status,
    bytes,
    encrypted: hasEncryptedMagic(bytes),
    totalSize: empty ? 0 : reportedTotalSize(response),
    contentType: response.headers.get('content-type') ?? '',
  }
}

/** Checks whether a file is encrypted without transferring it. */
export function sniffPayload(url: string, init: RequestInit = {}): Promise<PayloadPrefix> {
  return fetchPayloadPrefix(url, SNIFF_BYTES, init)
}

/** Reads a response into a disk-spillable Blob without holding it all in the JS heap. */
export async function readResponseToBlob(response: Response, onProgress?: (percent: number) => void): Promise<Blob> {
  const type = response.headers.get('content-type') ?? 'application/octet-stream'
  const reader = response.body?.getReader()
  if (!reader) return new Blob([], { type })
  const total = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length') ?? 0)
  const spool = new BlobSpool()
  let loaded = 0
  let lastPercent = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    spool.append(value)
    loaded += value.byteLength
    if (!onProgress || !Number.isFinite(total) || total <= 0) continue
    const percent = Math.max(1, Math.min(99, Math.floor((loaded / total) * 100)))
    if (percent === lastPercent) continue
    lastPercent = percent
    onProgress(percent)
  }
  onProgress?.(100)
  return spool.finish(type)
}

/** Reads the part of an encrypted file that is enough to check a key. */
export function fetchEncryptedPrefix(url: string, init: RequestInit = {}): Promise<PayloadPrefix> {
  return fetchPayloadPrefix(url, ENCRYPTED_PREFIX_BYTES, init)
}

function isWholePayload(prefix: PayloadPrefix): boolean {
  return prefix.totalSize === null
    ? prefix.bytes.byteLength < ENCRYPTED_PREFIX_BYTES
    : prefix.totalSize === prefix.bytes.byteLength
}

/** Throws the wrong-key error when the prefix proves `key` cannot open this file. */
export function verifyPrefixKey(prefix: PayloadPrefix, key: CryptoKey): Promise<void> {
  return verifyEncryptedPrefix(prefix.bytes, key, isWholePayload(prefix))
}

/**
 * Turns a checked prefix into the full payload. A prefix that is already the
 * whole file is reused: reaching EOF consumes a one-shot file, so a second
 * request would 404. A shorter Range leaves one-shot files alone.
 */
export async function readFullPayload(
  url: string,
  prefix: PayloadPrefix,
  init: RequestInit = {},
  onProgress?: (percent: number) => void,
): Promise<Blob> {
  if (isWholePayload(prefix)) {
    onProgress?.(100)
    return new Blob([prefix.bytes], { type: prefix.contentType || 'application/octet-stream' })
  }
  const response = await fetch(url, { cache: 'no-store', ...init })
  if (!response.ok) throw new Error('Could not download encrypted payload')
  return readResponseToBlob(response, onProgress)
}

/** Downloads a whole payload, but only once its first bytes accept `key`. */
export async function fetchEncryptedPayloadBlob(
  url: string,
  key: CryptoKey,
  init: RequestInit = {},
  onProgress?: (percent: number) => void,
): Promise<Blob> {
  const prefix = await fetchEncryptedPrefix(url, init)
  if (!prefix.ok) throw new Error('Could not download encrypted payload')
  if (!prefix.encrypted) throw new Error('File payload is not encrypted')
  await verifyPrefixKey(prefix, key)
  return readFullPayload(url, prefix, init, onProgress)
}

/**
 * Starts a streamed browser download in a hidden iframe. On a split API host a
 * link would be a top-level navigation: an error page would replace the app and
 * abort any upload, and a second click could supersede a pending first one.
 * Relies on the URL answering with Content-Disposition: attachment.
 */
export function startDirectDownload(url: string) {
  const frame = document.createElement('iframe')
  frame.hidden = true
  frame.tabIndex = -1
  frame.setAttribute('aria-hidden', 'true')
  frame.dataset.directDownload = ''
  frame.src = url
  document.body.appendChild(frame)
  window.setTimeout(() => frame.remove(), DOWNLOAD_FRAME_LIFETIME_MS)
}
