import {
  BlobSpool,
  decryptStreamFromVerifiedPrefix,
  decryptStreamWithCryptoKey,
  ENCRYPTED_PREFIX_BYTES,
  hasEncryptedMagic,
  prefixCoversPlaintext,
  verifyAndOpenEncryptedPrefix,
  verifyEncryptedPrefix,
  type CryptoProgress,
  type DecryptionResult,
  type DecryptStreamOptions,
  type EncryptedMetadata,
  type VerifiedEncryptedPrefix,
} from './e2ee'

// Only the magic is needed to recognise an encrypted payload.
const SNIFF_BYTES = 16
// Removing the frame must never race a slow server's first byte.
const DOWNLOAD_FRAME_LIFETIME_MS = 60 * 60 * 1000

/** Caps automatic client-side decryption of encrypted `.rpenc` files on hover; plaintext media uses lightweight server previews. */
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

function withRangeHeader(base: HeadersInit | undefined, range: string): Headers {
  const headers = new Headers(base)
  headers.set('Range', range)
  return headers
}

function contentRangeStartsAt(response: Response, expectedStart: number): boolean {
  if (response.status !== 206 || response.headers.has('content-encoding')) return false
  const header = response.headers.get('content-range')?.trim() ?? ''
  const match = header.match(/^bytes\s+(\d+)-(\d+)\/(?:\d+|\*)$/i)
  return Boolean(match && Number(match[1]) === expectedStart)
}

function openVerifiedPrefix(prefix: PayloadPrefix, key: CryptoKey): Promise<VerifiedEncryptedPrefix | null> {
  return verifyAndOpenEncryptedPrefix(prefix.bytes, key, isWholePayload(prefix))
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

/** Backward-compatible alias for `fetchEncryptedPayloadBlob`. */
export const fetchEncryptedPayload = fetchEncryptedPayloadBlob

export interface FetchAndDecryptOptions extends DecryptStreamOptions {
  headers?: HeadersInit
  requestInit?: RequestInit
  /**
   * Fetch a bounded encrypted prefix (`Range: bytes=0-4210714`) first so
   * wrong V2 keys, unconfirmed huge files, one-shot payloads, and Chunk-0
   * text previews never trigger a full-file GET.
   */
  probePrefixFirst?: boolean
  onPrefix?: (info: { totalSize: number | null; bytes: Uint8Array<ArrayBuffer> }) => void | 'abort'
}

function isAbortDomError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (typeof error === 'object' && error !== null && 'name' in error && (error as { name?: unknown }).name === 'AbortError')
}

function throwSignalIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
}

function isIgnorableNonPayloadType(contentType: string, sawHtml: { value: boolean }): boolean {
  const normalized = contentType.toLowerCase()
  if (normalized.includes('text/html')) {
    sawHtml.value = true
    return true
  }
  return normalized.includes('application/json')
}

/**
 * Fetches and decrypts an encrypted file in a streaming pass.
 * Overlaps `keyPromise` (PBKDF2 / key import) with the first network request.
 * When `probePrefixFirst` is enabled, requests `ENCRYPTED_PREFIX_BYTES` first
 * to fail fast on wrong keys, confirm huge files, and avoid re-fetching small
 * or Chunk-0-satisfied payloads.
 */
export async function fetchAndDecryptEncryptedFile(
  urls: string[],
  keyPromise: Promise<CryptoKey>,
  options: FetchAndDecryptOptions = {},
): Promise<DecryptionResult> {
  const candidates = urls.filter((url, index, all) => Boolean(url) && all.indexOf(url) === index)
  if (!candidates.length) throw new Error('Could not download encrypted payload')

  throwSignalIfAborted(options.signal)

  const init: RequestInit = {
    cache: 'no-store',
    ...options.requestInit,
    headers: options.headers ?? options.requestInit?.headers,
    signal: options.signal,
  }
  const streamOptions: DecryptStreamOptions = {
    maxBytes: options.maxBytes,
    maxPlaintextBytes: options.maxPlaintextBytes,
    onHeader: options.onHeader,
    onProgress: options.onProgress,
    signal: options.signal,
  }

  const settledKeyPromise = keyPromise.then(
    (key) => ({ ok: true as const, key }),
    (error) => ({ ok: false as const, error }),
  )

  let sawNotFound = false
  const sawHtmlPayload = { value: false }
  let lastError: unknown = null

  if (options.probePrefixFirst) {
    type PrefixOutcome = { ok: true; prefix: PayloadPrefix } | { ok: false; error: unknown }
    const attemptPrefix = (url: string): Promise<PrefixOutcome> =>
      fetchEncryptedPrefix(url, init).then(
        (prefix) => ({ ok: true as const, prefix }),
        (error) => ({ ok: false as const, error }),
      )

    const [firstPrefixOutcome, keyOutcome] = await Promise.all([
      attemptPrefix(candidates[0]),
      settledKeyPromise,
    ])

    throwSignalIfAborted(options.signal)

    for (let index = 0; index < candidates.length; index += 1) {
      const outcome = index === 0 ? firstPrefixOutcome : await attemptPrefix(candidates[index])
      if (!outcome.ok) {
        if (isAbortDomError(outcome.error)) throw outcome.error
        lastError = outcome.error
        continue
      }

      const { prefix } = outcome
      if (!prefix.ok) {
        if (prefix.status === 404) {
          sawNotFound = true
          continue
        }
        if (prefix.status === 401) throw new Error('Unauthorized')
        if (prefix.status === 403) throw new Error('Access denied')
        lastError = new Error(`Could not download encrypted payload (HTTP ${prefix.status})`)
        continue
      }

      if (isIgnorableNonPayloadType(prefix.contentType, sawHtmlPayload)) continue
      if (!prefix.encrypted) throw new Error('File payload is not encrypted')
      if (!keyOutcome.ok) throw keyOutcome.error
      const key = keyOutcome.key
      if (options.maxBytes !== undefined && prefix.totalSize !== null && prefix.totalSize > options.maxBytes) {
        throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
      }

      const verified = await openVerifiedPrefix(prefix, key)
      if (options.onPrefix?.({ totalSize: prefix.totalSize, bytes: prefix.bytes }) === 'abort') {
        throw new DOMException('The operation was aborted.', 'AbortError')
      }

      if (verified) {
        if (options.maxBytes !== undefined && verified.metadata.size > options.maxBytes) {
          throw new Error(`Encrypted file exceeds maximum allowed size (${options.maxBytes} bytes)`)
        }
        const maxPlaintext = options.maxPlaintextBytes !== undefined ? Math.max(0, options.maxPlaintextBytes) : undefined
        const satisfiedByPrefix = isWholePayload(prefix)
          || verified.chunkCount === 1
          || (maxPlaintext !== undefined && verified.chunk0Plaintext.byteLength >= maxPlaintext)
        if (satisfiedByPrefix) {
          return await decryptStreamFromVerifiedPrefix(verified, null, key, streamOptions)
        }

        if (options.onHeader?.(verified.metadata) === 'abort') {
          throw new DOMException('The operation was aborted.', 'AbortError')
        }

        const headerAlreadyHandled: DecryptStreamOptions = { ...streamOptions, onHeader: undefined }
        const tailOffset = prefix.bytes.byteLength
        const fetchWithTailRange = () => fetch(candidates[index], {
          ...init,
          headers: withRangeHeader(init.headers, `bytes=${tailOffset}-`),
        })
        let tailResponse: Response
        try {
          tailResponse = await fetchWithTailRange()
        } catch (error) {
          if (isAbortDomError(error)) throw error
          tailResponse = await fetch(candidates[index], init)
        }

        if (!tailResponse.ok) {
          void tailResponse.body?.cancel().catch(() => undefined)
          if (tailResponse.status === 404) {
            sawNotFound = true
            continue
          }
          if (tailResponse.status === 401) throw new Error('Unauthorized')
          if (tailResponse.status === 403) throw new Error('Access denied')
          lastError = new Error(`Could not download encrypted payload (HTTP ${tailResponse.status})`)
          continue
        }
        if (isIgnorableNonPayloadType(tailResponse.headers.get('content-type') ?? '', sawHtmlPayload)) {
          void tailResponse.body?.cancel().catch(() => undefined)
          continue
        }
        if (contentRangeStartsAt(tailResponse, tailOffset)) {
          return await decryptStreamFromVerifiedPrefix(verified, tailResponse, key, headerAlreadyHandled)
        }
        return await decryptStreamWithCryptoKey(tailResponse, key, headerAlreadyHandled)
      }

      const coveredByPrefix = isWholePayload(prefix)
        || (options.maxPlaintextBytes !== undefined && prefixCoversPlaintext(prefix.bytes, options.maxPlaintextBytes))
      if (coveredByPrefix) {
        const prefixResponse = new Response(prefix.bytes, {
          headers: prefix.contentType ? { 'content-type': prefix.contentType } : {},
        })
        return await decryptStreamWithCryptoKey(prefixResponse, key, streamOptions)
      }

      const fullResponse = await fetch(candidates[index], init)
      if (!fullResponse.ok) {
        void fullResponse.body?.cancel().catch(() => undefined)
        if (fullResponse.status === 404) {
          sawNotFound = true
          continue
        }
        if (fullResponse.status === 401) throw new Error('Unauthorized')
        if (fullResponse.status === 403) throw new Error('Access denied')
        lastError = new Error(`Could not download encrypted payload (HTTP ${fullResponse.status})`)
        continue
      }
      if (isIgnorableNonPayloadType(fullResponse.headers.get('content-type') ?? '', sawHtmlPayload)) {
        void fullResponse.body?.cancel().catch(() => undefined)
        continue
      }

      return await decryptStreamWithCryptoKey(fullResponse, key, streamOptions)
    }
  } else {
    type FetchOutcome = { ok: true; response: Response } | { ok: false; error: unknown }
    const attemptFetch = (url: string): Promise<FetchOutcome> =>
      fetch(url, init).then(
        (response) => ({ ok: true as const, response }),
        (error) => ({ ok: false as const, error }),
      )

    const [firstFetchOutcome, keyOutcome] = await Promise.all([
      attemptFetch(candidates[0]),
      settledKeyPromise,
    ])

    if (!keyOutcome.ok) {
      if (firstFetchOutcome.ok) void firstFetchOutcome.response.body?.cancel().catch(() => undefined)
      throw keyOutcome.error
    }

    if (options.signal?.aborted) {
      if (firstFetchOutcome.ok) void firstFetchOutcome.response.body?.cancel().catch(() => undefined)
      throwSignalIfAborted(options.signal)
    }

    const key = keyOutcome.key
    for (let index = 0; index < candidates.length; index += 1) {
      const outcome = index === 0 ? firstFetchOutcome : await attemptFetch(candidates[index])
      if (!outcome.ok) {
        if (isAbortDomError(outcome.error)) throw outcome.error
        lastError = outcome.error
        continue
      }

      const { response } = outcome
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined)
        if (response.status === 404) {
          sawNotFound = true
          continue
        }
        if (response.status === 401) throw new Error('Unauthorized')
        if (response.status === 403) throw new Error('Access denied')
        lastError = new Error(`Could not download encrypted payload (HTTP ${response.status})`)
        continue
      }

      if (isIgnorableNonPayloadType(response.headers.get('content-type') ?? '', sawHtmlPayload)) {
        void response.body?.cancel().catch(() => undefined)
        continue
      }

      return await decryptStreamWithCryptoKey(response, key, streamOptions)
    }
  }

  if (sawNotFound) throw new Error('File not found or expired')
  if (sawHtmlPayload.value) {
    throw new Error('Could not load encrypted payload on this device. Try opening the same link in your browser.')
  }
  if (lastError instanceof Error) throw lastError
  throw new Error('Could not download encrypted payload')
}

export type { CryptoProgress, DecryptionResult, DecryptStreamOptions, EncryptedMetadata }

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
