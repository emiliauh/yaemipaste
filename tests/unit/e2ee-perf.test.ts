import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import {
  clearDerivedKeyCache,
  clearEncryptedKeyCache,
  decryptBlobWithCryptoKey,
  decryptEncryptedBlob,
  decryptStreamWithCryptoKey,
  encryptFile,
  forgetEncryptedFile,
  getStoredEncryptedFile,
  rememberEncryptedFile,
  resolveDecryptionKey,
  sanitizeDecryptedMimeType,
  type EncryptedMetadata,
} from '../../src/lib/e2ee.ts'
import { fetchAndDecryptEncryptedFile } from '../../src/lib/filePayload.ts'
import {
  clearResolvedFileNamesCache,
  deleteFile,
  fetchWithTimeout,
  getSessionMe,
  rememberResolvedFileNames,
  resolveFileLookup,
  saveAuthToken,
  setPasteApiBase,
  authLogout,
  authState,
} from '../../src/lib/api/index.ts'
import { loadAdminScope, clearAdminDataCache } from '../../src/lib/adminData.ts'
import { DEFAULT_ACCENT, PRESET_ICONS, presetInnerSvg } from '../../src/lib/branding.ts'
import { usePublicSettings } from '../../src/lib/publicSettings.ts'
import { createShortcutManager, formatShortcut } from '../../src/lib/shortcuts.ts'
import { useNotificationStore } from '../../src/stores/notifications.ts'
import { PREVIEW_CACHE_MAX_BYTES, useHistoryStore } from '../../src/stores/history.ts'

class MockStorage {
  private readonly store = new Map<string, string>()
  getCalls = 0
  setCalls = 0
  removeCalls = 0

  getItem(key: string): string | null {
    this.getCalls += 1
    return this.store.get(key) ?? null
  }

  setItem(key: string, value: string): void {
    this.setCalls += 1
    this.store.set(key, String(value))
  }

  removeItem(key: string): void {
    this.removeCalls += 1
    this.store.delete(key)
  }

  clear(): void {
    this.store.clear()
  }

  resetCounters(): void {
    this.getCalls = 0
    this.setCalls = 0
    this.removeCalls = 0
  }
}

function installMockLocalStorage(): MockStorage {
  const storage = new MockStorage()
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  })
  return storage
}

async function encryptV1Payload(
  plaintext: Uint8Array<ArrayBuffer>,
  key: CryptoKey,
  metadata: EncryptedMetadata,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const headerBytes = new TextEncoder().encode(JSON.stringify({
    v: 1,
    alg: 'AES-GCM',
    iv: Buffer.from(iv).toString('base64url'),
    ...metadata,
  }))
  const headerLen = new Uint8Array(4)
  new DataView(headerLen.buffer).setUint32(0, headerBytes.byteLength)
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext))
  const magic = new TextEncoder().encode('RPENC1\n')
  const out = new Uint8Array(magic.byteLength + headerLen.byteLength + headerBytes.byteLength + ciphertext.byteLength)
  let offset = 0
  out.set(magic, offset); offset += magic.byteLength
  out.set(headerLen, offset); offset += headerLen.byteLength
  out.set(headerBytes, offset); offset += headerBytes.byteLength
  out.set(ciphertext, offset)
  return out
}

async function buildCustomChunkedV2Payload(
  plaintext: Uint8Array<ArrayBuffer>,
  key: CryptoKey,
  metadata: EncryptedMetadata,
  chunkSize: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const noncePrefix = crypto.getRandomValues(new Uint8Array(7))
  const headerBytes = new TextEncoder().encode(JSON.stringify({
    v: 2,
    alg: 'AES-GCM-STREAM',
    chunkSize,
    noncePrefix: Buffer.from(noncePrefix).toString('base64url'),
    ...metadata,
  }))
  const magic = new TextEncoder().encode('RPENC2\n')
  const prefix = new Uint8Array(magic.byteLength + 4 + headerBytes.byteLength)
  prefix.set(magic)
  new DataView(prefix.buffer).setUint32(magic.byteLength, headerBytes.byteLength)
  prefix.set(headerBytes, magic.byteLength + 4)

  const chunkCount = Math.max(1, Math.ceil(plaintext.byteLength / chunkSize))
  const parts: Uint8Array[] = [prefix]
  for (let index = 0; index < chunkCount; index += 1) {
    const start = index * chunkSize
    const slice = plaintext.subarray(start, Math.min(plaintext.byteLength, start + chunkSize))
    const nonce = new Uint8Array(12)
    nonce.set(noncePrefix)
    new DataView(nonce.buffer).setUint32(7, index)
    nonce[11] = index === chunkCount - 1 ? 1 : 0
    const sealed = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: prefix },
      key,
      slice,
    ))
    parts.push(sealed)
  }

  const totalLength = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const full = new Uint8Array(totalLength)
  let offset = 0
  for (const part of parts) {
    full.set(part, offset)
    offset += part.byteLength
  }
  return full
}

function makeChunkedResponse(
  payload: Uint8Array<ArrayBuffer>,
  sliceSize: number,
  options: {
    headers?: Record<string, string>
    onChunkRead?: (chunkIndex: number, offsetEnd: number) => void
    onCancel?: () => void
  } = {},
): Response {
  let offset = 0
  let chunkIndex = 0
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.byteLength) {
        controller.close()
        return
      }
      const nextEnd = Math.min(payload.byteLength, offset + sliceSize)
      const chunk = payload.slice(offset, nextEnd)
      offset = nextEnd
      options.onChunkRead?.(chunkIndex, nextEnd)
      chunkIndex += 1
      controller.enqueue(chunk)
    },
    cancel() {
      options.onCancel?.()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'application/octet-stream',
      ...(options.headers ?? {}),
    },
  })
}

test('1. legacy V1 (RPENC1) compatibility across blob and stream decryption', async () => {
  const plaintext = new TextEncoder().encode('legacy RPENC1 payload content 12345')
  const metadata: EncryptedMetadata = {
    name: 'legacy-note.txt',
    type: 'text/plain',
    size: plaintext.byteLength,
    createdAt: '2026-01-01T00:00:00.000Z',
    uploader: 'legacy-tester',
  }
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const rawKey = Buffer.from(await crypto.subtle.exportKey('raw', key)).toString('base64url')
  const payload = await encryptV1Payload(plaintext, key, metadata)

  const blobDecrypted = await decryptBlobWithCryptoKey(new Blob([payload]), await resolveDecryptionKey({ rawKey }))
  assert.equal(await blobDecrypted.blob.text(), 'legacy RPENC1 payload content 12345')
  assert.deepEqual(blobDecrypted.metadata, metadata)

  const streamDecrypted = await decryptStreamWithCryptoKey(
    makeChunkedResponse(payload, 17),
    await resolveDecryptionKey({ rawKey }),
  )
  assert.equal(await streamDecrypted.blob.text(), 'legacy RPENC1 payload content 12345')
  assert.deepEqual(streamDecrypted.metadata, metadata)

  // V1 respects maxBytes
  await assert.rejects(
    decryptStreamWithCryptoKey(
      makeChunkedResponse(payload, 16, { headers: { 'content-length': String(payload.byteLength) } }),
      key,
      { maxBytes: 32 },
    ),
    /exceeds maximum allowed size/,
  )
})

test('2. V2 (RPENC2) multi-chunk (> 4 MiB), 0-byte empty file, and wrong-key cancellation', async () => {
  // Multi-chunk > 4 MiB
  const multiBytes = new Uint8Array(randomBytes(4 * 1024 * 1024 + 512 * 1024 + 17))
  const multiFile = new File([multiBytes], 'multi.bin', { type: 'application/octet-stream' })
  const progressEvents: number[] = []
  const encrypted = await encryptFile(multiFile, 'tester', (p) => progressEvents.push(p))
  assert.equal(progressEvents.at(-1), 100)

  const sealedBytes = new Uint8Array(await encrypted.blob.arrayBuffer())
  const decryptedViaBlob = await decryptEncryptedBlob(encrypted.blob, encrypted.key)
  assert.equal(Buffer.compare(new Uint8Array(await decryptedViaBlob.blob.arrayBuffer()), multiBytes), 0)

  const key = await resolveDecryptionKey({ rawKey: encrypted.key })
  const decryptedViaStream = await decryptStreamWithCryptoKey(
    makeChunkedResponse(sealedBytes, 256 * 1024),
    key,
  )
  assert.equal(Buffer.compare(new Uint8Array(await decryptedViaStream.blob.arrayBuffer()), multiBytes), 0)
  assert.deepEqual(decryptedViaStream.metadata, encrypted.metadata)

  // 0-byte empty file
  const emptyFile = new File([], 'empty.txt', { type: 'text/plain' })
  const encryptedEmpty = await encryptFile(emptyFile, 'tester')
  const emptyBytes = new Uint8Array(await encryptedEmpty.blob.arrayBuffer())
  const emptyDecrypted = await decryptStreamWithCryptoKey(
    makeChunkedResponse(emptyBytes, 8),
    await resolveDecryptionKey({ rawKey: encryptedEmpty.key }),
  )
  assert.equal(emptyDecrypted.blob.size, 0)
  assert.equal(emptyDecrypted.metadata.size, 0)

  // Wrong key cancels stream immediately on Chunk 0 without reading trailing chunks
  const threeChunkBytes = new Uint8Array(randomBytes(9 * 1024 * 1024 + 321))
  const threeChunkEncrypted = await encryptFile(
    new File([threeChunkBytes], 'three-chunks.bin', { type: 'application/octet-stream' }),
    'tester',
  )
  const threeChunkSealed = new Uint8Array(await threeChunkEncrypted.blob.arrayBuffer())
  const wrongKey = await resolveDecryptionKey({ rawKey: Buffer.alloc(32, 9).toString('base64url') })
  let cancelled = false
  let bytesPulled = 0
  await assert.rejects(
    decryptStreamWithCryptoKey(
      makeChunkedResponse(threeChunkSealed, 512 * 1024, {
        onChunkRead: (_idx, end) => {
          bytesPulled = end
        },
        onCancel: () => {
          cancelled = true
        },
      }),
      wrongKey,
    ),
    /key or password is incorrect/,
  )
  assert.equal(cancelled, true)
  assert.ok(
    bytesPulled < threeChunkSealed.byteLength,
    `expected early cancel, pulled ${bytesPulled} / ${threeChunkSealed.byteLength}`,
  )
})

test('3. streaming V2 onHeader abort before body and maxPlaintextBytes Chunk-0 preview fast-path', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const chunkSize = 512 * 1024
  const totalSize = 6 * chunkSize // 3 MiB across 6 chunks
  const plaintext = new Uint8Array(totalSize)
  for (let i = 0; i < plaintext.byteLength; i += 1) {
    plaintext[i] = 65 + (i % 26)
  }
  const metadata: EncryptedMetadata = {
    name: 'huge-log.txt',
    type: 'text/plain',
    size: totalSize,
    createdAt: '2026-04-17T00:00:00.000Z',
    uploader: 'tester',
  }
  const v2Payload = await buildCustomChunkedV2Payload(plaintext, key, metadata, chunkSize)

  // A) onHeader abort cancels immediately before reading body chunks
  let headerAbortPulled = 0
  let headerAbortCancelled = false
  let seenHeaderMeta: EncryptedMetadata | null = null
  await assert.rejects(
    decryptStreamWithCryptoKey(
      makeChunkedResponse(v2Payload, 64 * 1024, {
        onChunkRead: (_idx, end) => {
          headerAbortPulled = end
        },
        onCancel: () => {
          headerAbortCancelled = true
        },
      }),
      key,
      {
        onHeader: (meta) => {
          seenHeaderMeta = meta
          return 'abort'
        },
      },
    ),
    (err: unknown) => err instanceof Error && err.name === 'AbortError',
  )
  assert.equal(headerAbortCancelled, true)
  assert.deepEqual(seenHeaderMeta, metadata)
  assert.ok(
    headerAbortPulled <= 2 * 64 * 1024 && headerAbortPulled < v2Payload.byteLength / 10,
    `expected body not downloaded, pulled ${headerAbortPulled}`,
  )

  // B) maxPlaintextBytes = 256 KiB stops after Chunk 0 without reading Chunks 1..5
  let fastPathPulled = 0
  let fastPathCancelled = false
  const previewLimit = 256 * 1024
  const previewResult = await decryptStreamWithCryptoKey(
    makeChunkedResponse(v2Payload, 128 * 1024, {
      onChunkRead: (_idx, end) => {
        fastPathPulled = end
      },
      onCancel: () => {
        fastPathCancelled = true
      },
    }),
    key,
    { maxPlaintextBytes: previewLimit },
  )
  assert.equal(fastPathCancelled, true)
  assert.equal(previewResult.blob.size, previewLimit)
  assert.equal(previewResult.metadata.size, totalSize)
  assert.ok(
    fastPathPulled < v2Payload.byteLength / 2,
    `expected early cancellation on Chunk 0, pulled ${fastPathPulled} of ${v2Payload.byteLength}`,
  )
  const expectedText = new TextDecoder().decode(plaintext.subarray(0, previewLimit))
  assert.equal(await previewResult.blob.text(), expectedText)
})

test('4. O(1) getStoredEncryptedFile lookup makes 0 localStorage calls after hydration', () => {
  const storage = installMockLocalStorage()
  clearEncryptedKeyCache()

  const rawKey = Buffer.alloc(32, 3).toString('base64url')
  const seed: Record<string, StoredTestEntry> = {}
  interface StoredTestEntry {
    key: string
    origin: string
    name: string
    type: string
    size: number
    createdAt: string
    uploader: string
  }
  for (let i = 0; i < 250; i += 1) {
    seed[`file_${i}.png.rpenc`] = {
      key: rawKey,
      origin: 'https://paste.example.test',
      name: `file_${i}.png`,
      type: 'image/png',
      size: 100 + i,
      createdAt: '2026-04-18T00:00:00Z',
      uploader: 'tester',
    }
  }
  storage.setItem('rp_e2ee_keys', JSON.stringify(seed))
  storage.resetCounters()

  // Initial lookup hydrates cache once
  const first = getStoredEncryptedFile('file_0.png.rpenc')
  assert.ok(first)
  assert.equal(storage.getCalls, 1)
  assert.equal(storage.setCalls, 0)

  storage.resetCounters()

  // 1,000 lookups (exact + alias without .rpenc + fileId) must perform 0 localStorage calls
  const start = performance.now()
  for (let i = 0; i < 1000; i += 1) {
    const idx = i % 250
    const exact = getStoredEncryptedFile(`file_${idx}.png.rpenc`)
    const alias = getStoredEncryptedFile(`file_${idx}.png`)
    const byId = getStoredEncryptedFile(`file_${idx}`)
    assert.equal(exact?.name, `file_${idx}.png`)
    assert.equal(alias?.name, `file_${idx}.png`)
    assert.equal(byId?.name, `file_${idx}.png`)
  }
  const elapsedMs = performance.now() - start
  assert.equal(storage.getCalls, 0)
  assert.equal(storage.setCalls, 0)
  assert.ok(elapsedMs < 200, `expected O(1) lookups to finish fast, took ${elapsedMs}ms`)

  // rememberEncryptedFile & forgetEncryptedFile keep cache consistent
  rememberEncryptedFile(
    'fresh.txt.rpenc',
    rawKey,
    { name: 'fresh.txt', type: 'text/plain', size: 5, createdAt: '', uploader: 'u' },
    'https://paste.example.test',
  )
  storage.resetCounters()
  assert.equal(getStoredEncryptedFile('fresh.txt')?.name, 'fresh.txt')
  assert.equal(storage.getCalls, 0)
  assert.equal(storage.setCalls, 0)

  forgetEncryptedFile('fresh.txt.rpenc')
  assert.equal(getStoredEncryptedFile('fresh.txt.rpenc'), null)
  clearEncryptedKeyCache()
})

test('5. sanitizeDecryptedMimeType coerces active/scriptable MIME types and preserves passive ones', () => {
  assert.equal(sanitizeDecryptedMimeType('text/html', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('text/html; charset=utf-8', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('text/html', 'download'), 'application/octet-stream')
  assert.equal(sanitizeDecryptedMimeType('application/xhtml+xml', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('image/svg+xml', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('image/svg+xml', 'download'), 'application/octet-stream')
  assert.equal(sanitizeDecryptedMimeType('text/xml', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('application/xml', 'download'), 'application/octet-stream')
  assert.equal(sanitizeDecryptedMimeType('application/javascript', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('text/ecmascript', 'download'), 'application/octet-stream')
  assert.equal(sanitizeDecryptedMimeType('application/x-my-script-type', 'preview'), 'text/plain')

  assert.equal(sanitizeDecryptedMimeType('image/png', 'preview'), 'image/png')
  assert.equal(sanitizeDecryptedMimeType('video/mp4', 'preview'), 'video/mp4')
  assert.equal(sanitizeDecryptedMimeType('text/plain', 'preview'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('text/plain', 'download'), 'text/plain')
  assert.equal(sanitizeDecryptedMimeType('', 'preview'), 'application/octet-stream')
})

test('6. rememberResolvedFileNames batches multiple writes into a single localStorage.setItem', async () => {
  const storage = installMockLocalStorage()
  clearResolvedFileNamesCache()
  storage.resetCounters()

  rememberResolvedFileNames(['alpha.png', 'beta.txt', 'gamma.mp4', 'delta.bin'])
  assert.equal(storage.setCalls, 1)

  // Calling again with identical names is a no-op (dirty === false)
  rememberResolvedFileNames(['alpha.png', 'beta.txt'])
  assert.equal(storage.setCalls, 1)

  const resolved = await resolveFileLookup('gamma')
  assert.equal(resolved.fileName, 'gamma.mp4')
})

test('7. fetchAndDecryptEncryptedFile overlaps keyPromise with fetch and handles 404 fallback', async () => {
  const plaintext = new TextEncoder().encode('streamed after fallback')
  const encrypted = await encryptFile(new File([plaintext], 'note.txt', { type: 'text/plain' }), 'tester')
  const payload = new Uint8Array(await encrypted.blob.arrayBuffer())
  const originalFetch = globalThis.fetch

  const events: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    events.push(`fetch:${url}`)
    if (url.endsWith('/missing')) {
      return new Response('Not found', { status: 404 })
    }
    return makeChunkedResponse(payload, 32)
  }) as typeof fetch

  try {
    let resolveKeyStart!: () => void
    const keyStarted = new Promise<void>((resolve) => {
      resolveKeyStart = resolve
    })
    const keyPromise = (async () => {
      await Promise.resolve()
      events.push('key:start')
      resolveKeyStart()
      const key = await resolveDecryptionKey({ rawKey: encrypted.key })
      events.push('key:done')
      return key
    })()

    const originalFetchFn = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      events.push(`fetch:${url}`)
      if (url.endsWith('/missing')) {
        await keyStarted
        return new Response('Not found', { status: 404 })
      }
      return makeChunkedResponse(payload, 32)
    }) as typeof fetch

    try {
      const result = await fetchAndDecryptEncryptedFile(
        ['https://example.test/missing', 'https://example.test/ok'],
        keyPromise,
      )
      assert.equal(await result.blob.text(), 'streamed after fallback')
      assert.equal(events[0], 'fetch:https://example.test/missing')
      assert.ok(events.indexOf('key:start') < events.indexOf('fetch:https://example.test/ok'))
      assert.ok(events.includes('fetch:https://example.test/ok'))
    } finally {
      globalThis.fetch = originalFetchFn
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('8. derived key cache clears cleanly on clearDerivedKeyCache and history store evicts LRU previews with URL cleanup', async () => {
  clearDerivedKeyCache()
  const salt = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url')
  const k1 = await resolveDecryptionKey({ password: 'secret-password', salt })
  const k2 = await resolveDecryptionKey({ password: 'secret-password', salt })
  assert.equal(k1, k2)

  clearDerivedKeyCache()
  const k3 = await resolveDecryptionKey({ password: 'secret-password', salt })
  assert.notEqual(k1, k3)

  // History store LRU eviction & revokeObjectURL
  setActivePinia(createPinia())
  const historyStore = useHistoryStore()
  const notifications = useNotificationStore()
  const revoked: string[] = []
  const origRevoke = URL.revokeObjectURL
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url)
  }
  try {
    const chunk25 = new Blob([new Uint8Array(25 * 1024 * 1024)])
    const chunk25b = new Blob([new Uint8Array(25 * 1024 * 1024)])
    const chunk25c = new Blob([new Uint8Array(25 * 1024 * 1024)])
    const meta: EncryptedMetadata = { name: 'a.bin', type: 'application/octet-stream', size: 1, createdAt: '', uploader: 'u' }

    historyStore.setCachedPreview('a', { blob: chunk25, metadata: meta, objectUrl: 'blob:a' })
    historyStore.setCachedPreview('b', { blob: chunk25b, metadata: meta, objectUrl: 'blob:b' })
    // Touch 'a' so 'b' becomes LRU
    assert.ok(historyStore.getCachedPreview('a'))
    // Adding 'c' (25+25+25 > 64 MiB) must evict 'b' and revoke 'blob:b'
    historyStore.setCachedPreview('c', { blob: chunk25c, metadata: meta, objectUrl: 'blob:c' })

    assert.equal(historyStore.getCachedPreview('b'), undefined)
    assert.ok(historyStore.getCachedPreview('a'))
    assert.ok(historyStore.getCachedPreview('c'))
    assert.ok(historyStore.previewCacheBytes <= PREVIEW_CACHE_MAX_BYTES)
    assert.deepEqual(revoked, ['blob:b'])

    historyStore.reset()
    assert.deepEqual(revoked, ['blob:b', 'blob:a', 'blob:c'])
    assert.equal(historyStore.previewCacheBytes, 0)

    const id = notifications.push('Paused error', 'error', 120)
    notifications.pause(id)
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(notifications.notifications.length, 1)
    notifications.resume(id)
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(notifications.notifications.length, 0)
  } finally {
    URL.revokeObjectURL = origRevoke
  }
})

test('9. shortcut manager handles single keys, 2-key chords, modifier combos, and editable guards', () => {
  const manager = createShortcutManager()
  const fired: string[] = []

  manager.register({ keys: '?', handler: () => fired.push('help') })
  manager.register({ keys: 'g h', handler: () => fired.push('go-history') })
  manager.register({ keys: 'Mod+S', allowInInput: true, handler: () => fired.push('save') })
  manager.register({ keys: 'u', handler: () => fired.push('upload') })

  const makeKeyEvent = (init: { key: string; ctrlKey?: boolean; shiftKey?: boolean; tagName?: string }): KeyboardEvent => {
    const target = init.tagName ? ({ tagName: init.tagName, isContentEditable: false } as unknown as EventTarget) : null
    return {
      key: init.key,
      ctrlKey: Boolean(init.ctrlKey),
      metaKey: false,
      altKey: false,
      shiftKey: Boolean(init.shiftKey),
      repeat: false,
      isComposing: false,
      defaultPrevented: false,
      target,
      preventDefault() {},
    } as unknown as KeyboardEvent
  }

  manager.handleKeydown(makeKeyEvent({ key: '?', shiftKey: true }))
  manager.handleKeydown(makeKeyEvent({ key: 'g' }))
  manager.handleKeydown(makeKeyEvent({ key: 'h' }))
  manager.handleKeydown(makeKeyEvent({ key: 'u', tagName: 'INPUT' })) // ignored in input
  manager.handleKeydown(makeKeyEvent({ key: 's', ctrlKey: true, tagName: 'INPUT' })) // allowed in input
  manager.handleKeydown(makeKeyEvent({ key: 'u' }))

  assert.deepEqual(fired, ['help', 'go-history', 'save', 'u'.replace('u', 'upload')])
  assert.equal(formatShortcut('Mod+S', { mac: true }), '⌘S')
  assert.equal(formatShortcut('Mod+S', { mac: false }), 'Ctrl+S')
  manager.destroy()
})

test('10. decryptStreamWithCryptoKey handles null-body Response fallback and rejects V2 tampering', async () => {
  const plaintext = new TextEncoder().encode('bodyless response fallback payload')
  const file = new File([plaintext], 'fallback.txt', { type: 'text/plain' })
  const encrypted = await encryptFile(file, 'tester')
  const bytes = new Uint8Array(await encrypted.blob.arrayBuffer())
  const key = await resolveDecryptionKey({ rawKey: encrypted.key })

  // Mock a Response-like object without a ReadableStream body
  const bodyless = {
    body: null,
    headers: new Headers({ 'content-type': 'application/octet-stream' }),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response

  const result = await decryptStreamWithCryptoKey(bodyless, key)
  assert.equal(await result.blob.text(), 'bodyless response fallback payload')

  // Trailing bytes after final chunk must fail authentication/integrity check
  const withTrailing = new Uint8Array(bytes.byteLength + 4)
  withTrailing.set(bytes)
  await assert.rejects(
    decryptStreamWithCryptoKey(makeChunkedResponse(withTrailing, 64), key),
    /corrupted or incomplete/,
  )
})

test('11. api resilience: isSafeApiBase rejects //, deleteFile encodes filename, getSessionMe deduplicates, and logout resets state', async () => {
  const storage = installMockLocalStorage()
  const originalFetch = globalThis.fetch

  assert.throws(() => setPasteApiBase('//evil.example/api'), /Invalid API base URL/)
  assert.throws(() => setPasteApiBase('/\\evil.example/api'), /Invalid API base URL/)
  setPasteApiBase('/api')
  assert.equal(storage.getItem('rp_api_base'), '/api')

  let meCalls = 0
  let deletedUrl = ''
  storage.setItem('rp_jwt', 'jwt-123')
  storage.setItem('rp_token', 'tok-123')
  saveAuthToken('tok-123')

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/auth/me')) {
      meCalls += 1
      await new Promise((r) => setTimeout(r, 15))
      return new Response(
        JSON.stringify({ username: 'alice', is_admin: true, created_at: 1700000000 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (init?.method === 'DELETE') {
      deletedUrl = url
      return new Response(JSON.stringify({ detail: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const [m1, m2, m3] = await Promise.all([getSessionMe(), getSessionMe(), getSessionMe()])
    assert.equal(meCalls, 1)
    assert.equal(m1?.username, 'alice')
    assert.equal(m2?.username, 'alice')
    assert.equal(m3?.is_admin, true)
    assert.equal(authState.username, 'alice')
    assert.equal(authState.isAdmin, true)
    assert.equal(authState.createdAt, 1700000000)

    // Subsequent call uses 60s TTL cache
    await getSessionMe()
    assert.equal(meCalls, 1)

    await assert.rejects(deleteFile('a b#c.txt'), /Forbidden/)
    assert.equal(deletedUrl, '/api/a%20b%23c.txt')

    authLogout()
    assert.equal(authState.username, '')
    assert.equal(authState.isAdmin, false)
    assert.equal(authState.token, '')

    // fetchWithTimeout aborts slow requests
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'))
        })
      })) as typeof fetch
    await assert.rejects(fetchWithTimeout('https://example.test/slow', {}, 25))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('12. adminData loadAdminScope hits only tab endpoints, publicSettings retries after errors, and branding guards prototypes', async () => {
  const storage = installMockLocalStorage()
  storage.setItem('rp_jwt', 'admin-jwt')
  clearAdminDataCache()

  const originalFetch = globalThis.fetch
  const requestedUrls: string[] = []
  let failSettings = true

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    requestedUrls.push(url)
    if (url.endsWith('/auth/admin/public-settings')) {
      if (failSettings) {
        return new Response('unavailable', { status: 503 })
      }
      return new Response(
        JSON.stringify({ app_name: 'RecoveredApp', public_title: 'RecoveredTitle' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.endsWith('/auth/admin/users')) {
      return new Response(JSON.stringify([{ username: 'bob', created_at: 1, is_admin: false, suspended_at: null, suspended_reason: null, upload_token_preview: 't', upload_count: 0, disk_usage_bytes: 0 }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  try {
    const usersData = await loadAdminScope('users')
    assert.equal(usersData.users?.length, 1)
    assert.deepEqual(requestedUrls, ['/auth/admin/users'])

    const { publicSettings, refreshPublicSettings } = usePublicSettings()
    await refreshPublicSettings()
    assert.equal(publicSettings.value.app_name, 'yaemipaste')

    // Because failed refresh did NOT mark loaded=true, next call without force retries!
    failSettings = false
    await refreshPublicSettings()
    assert.equal(publicSettings.value.app_name, 'RecoveredApp')

    assert.equal(DEFAULT_ACCENT, '#f5b32e')
    assert.equal(presetInnerSvg('__proto__'), PRESET_ICONS.trash)
    assert.equal(presetInnerSvg('constructor'), PRESET_ICONS.trash)
  } finally {
    clearAdminDataCache()
    globalThis.fetch = originalFetch
  }
})

test('13. probePrefixFirst rejects wrong keys, honors onPrefix abort, and reuses single Range for small/Chunk-0 payloads', async () => {
  const originalFetch = globalThis.fetch

  // Small V2 file (fits in single prefix)
  const smallText = new TextEncoder().encode('one-shot prefix payload')
  const smallEncrypted = await encryptFile(new File([smallText], 'small.txt', { type: 'text/plain' }), 'tester')
  const smallBytes = new Uint8Array(await smallEncrypted.blob.arrayBuffer())

  // Multi-chunk V2 text file (> 4 MiB)
  const bigChunkText = new TextEncoder().encode('chunk-zero-head-'.repeat(300_000)) // ~4.8 MB
  const bigEncrypted = await encryptFile(new File([bigChunkText], 'big.txt', { type: 'text/plain' }), 'tester')
  const bigBytes = new Uint8Array(await bigEncrypted.blob.arrayBuffer())

  const wrongKey = await resolveDecryptionKey({ rawKey: Buffer.alloc(32, 7).toString('base64url') })
  const seenRanges: string[] = []
  let activeBody = bigBytes
  let declaredTotalSize: number | null = null

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = new Headers(init?.headers)
    const range = hdrs.get('range') ?? ''
    seenRanges.push(range)
    const match = range.match(/^bytes=0-(\d+)$/)
    const total = declaredTotalSize ?? activeBody.byteLength
    if (match) {
      const end = Math.min(Number(match[1]), activeBody.byteLength - 1)
      const slice = activeBody.subarray(0, end + 1)
      return new Response(slice, {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': `bytes 0-${end}/${total}`,
        },
      })
    }
    return new Response(activeBody, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }) as typeof fetch

  try {
    // 1. Wrong key on large V2 fails after 1 bounded Range request
    await assert.rejects(
      fetchAndDecryptEncryptedFile(['https://example.test/big.txt.rpenc'], Promise.resolve(wrongKey), {
        probePrefixFirst: true,
      }),
      /incorrect/i,
    )
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])

    // 2. Small file inside prefix decrypts in 1 Range request total
    seenRanges.length = 0
    activeBody = smallBytes
    const smallRes = await fetchAndDecryptEncryptedFile(
      ['https://example.test/small.txt.rpenc'],
      resolveDecryptionKey({ rawKey: smallEncrypted.key }),
      { probePrefixFirst: true },
    )
    assert.equal(await smallRes.blob.text(), 'one-shot prefix payload')
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])

    // 3. onPrefix abort stops after 1 Range request (simulating huge >512 MiB confirmation)
    seenRanges.length = 0
    activeBody = bigBytes
    declaredTotalSize = 600 * 1024 * 1024
    let abortedSize = 0
    await assert.rejects(
      fetchAndDecryptEncryptedFile(
        ['https://example.test/huge.bin.rpenc'],
        resolveDecryptionKey({ rawKey: bigEncrypted.key }),
        {
          probePrefixFirst: true,
          onPrefix: ({ totalSize }) => {
            if ((totalSize ?? 0) > 512 * 1024 * 1024) {
              abortedSize = totalSize!
              return 'abort'
            }
          },
        },
      ),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError',
    )
    assert.equal(abortedSize, 600 * 1024 * 1024)
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])

    // 4. Multi-chunk V2 text preview with maxPlaintextBytes inside Chunk 0 decrypts in 1 Range request
    seenRanges.length = 0
    declaredTotalSize = null
    const previewRes = await fetchAndDecryptEncryptedFile(
      ['https://example.test/big.txt.rpenc'],
      resolveDecryptionKey({ rawKey: bigEncrypted.key }),
      { probePrefixFirst: true, maxPlaintextBytes: 1024 },
    )
    assert.equal(previewRes.blob.size, 1024)
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('14. probePrefixFirst reports File payload is not encrypted before key failure on plain payloads', async () => {
  const originalFetch = globalThis.fetch
  const plainBytes = new TextEncoder().encode('plain preview content')
  globalThis.fetch = (async () =>
    new Response(plainBytes, {
      status: 206,
      headers: {
        'content-type': 'text/plain',
        'content-range': `bytes 0-${plainBytes.byteLength - 1}/${plainBytes.byteLength}`,
      },
    })) as typeof fetch

  const rejectingKey = Promise.reject(new Error('Invalid decryption key'))
  // Attach noop catch so Node does not flag an unhandled rejection while Promise.all awaits the prefix.
  rejectingKey.catch(() => undefined)

  try {
    await assert.rejects(
      fetchAndDecryptEncryptedFile(['https://example.test/plain-fragment.txt'], rejectingKey, {
        probePrefixFirst: true,
      }),
      /File payload is not encrypted/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('15. probePrefixFirst reuses verified V2 Chunk 0 and fetches only tail Range without duplicate crypto', async () => {
  const originalFetch = globalThis.fetch
  const subtleTarget = crypto.subtle as unknown as { decrypt: typeof crypto.subtle.decrypt }
  const originalDecrypt = subtleTarget.decrypt.bind(crypto.subtle)
  let decryptCalls = 0
  subtleTarget.decrypt = (async (...args: Parameters<typeof crypto.subtle.decrypt>) => {
    decryptCalls += 1
    return originalDecrypt(...args)
  }) as typeof crypto.subtle.decrypt

  const smallPlain = new TextEncoder().encode('single chunk e2ee reuse')
  const smallEncrypted = await encryptFile(new File([smallPlain], 'small.bin', { type: 'application/octet-stream' }), 'tester')
  const smallBytes = new Uint8Array(await smallEncrypted.blob.arrayBuffer())

  // > 4 MiB plaintext spans 2 V2 chunks (4 MiB + 320 KiB)
  const multiPlain = new Uint8Array(randomBytes(4 * 1024 * 1024 + 320 * 1024 + 9))
  const multiEncrypted = await encryptFile(new File([multiPlain], 'two-chunks.bin', { type: 'application/octet-stream' }), 'tester')
  const multiBytes = new Uint8Array(await multiEncrypted.blob.arrayBuffer())

  const seenRanges: string[] = []
  let activeBody: Uint8Array<ArrayBuffer> = smallBytes
  let ignoreTailRange = false

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = new Headers(init?.headers)
    const range = hdrs.get('range') ?? ''
    seenRanges.push(range)
    const prefixMatch = range.match(/^bytes=0-(\d+)$/)
    if (prefixMatch) {
      const end = Math.min(Number(prefixMatch[1]), activeBody.byteLength - 1)
      return new Response(activeBody.subarray(0, end + 1), {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': `bytes 0-${end}/${activeBody.byteLength}`,
        },
      })
    }
    const tailMatch = range.match(/^bytes=(\d+)-$/)
    if (tailMatch && !ignoreTailRange) {
      const start = Number(tailMatch[1])
      const end = activeBody.byteLength - 1
      return new Response(activeBody.subarray(start), {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-range': `bytes ${start}-${end}/${activeBody.byteLength}`,
        },
      })
    }
    return new Response(activeBody, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }) as typeof fetch

  try {
    // A) Single-chunk V2 decrypts Chunk 0 exactly ONCE (no duplicate decrypt!)
    decryptCalls = 0
    seenRanges.length = 0
    activeBody = smallBytes
    const smallRes = await fetchAndDecryptEncryptedFile(
      ['https://example.test/small.bin.rpenc'],
      resolveDecryptionKey({ rawKey: smallEncrypted.key }),
      { probePrefixFirst: true },
    )
    assert.equal(await smallRes.blob.text(), 'single chunk e2ee reuse')
    assert.equal(decryptCalls, 1)
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])

    // B) Multi-chunk V2 fetches only bytes=4210715- after prefix and decrypts each chunk ONCE (2 calls total)
    decryptCalls = 0
    seenRanges.length = 0
    activeBody = multiBytes
    let headerCalls = 0
    const multiRes = await fetchAndDecryptEncryptedFile(
      ['https://example.test/two-chunks.bin.rpenc'],
      resolveDecryptionKey({ rawKey: multiEncrypted.key }),
      {
        probePrefixFirst: true,
        onHeader: () => { headerCalls += 1 },
      },
    )
    assert.equal(Buffer.compare(new Uint8Array(await multiRes.blob.arrayBuffer()), multiPlain), 0)
    assert.equal(headerCalls, 1)
    assert.equal(decryptCalls, 2)
    assert.deepEqual(seenRanges, ['bytes=0-4210714', 'bytes=4210715-'])

    // C) onHeader abort stops BEFORE issuing tail request
    seenRanges.length = 0
    await assert.rejects(
      fetchAndDecryptEncryptedFile(
        ['https://example.test/two-chunks.bin.rpenc'],
        resolveDecryptionKey({ rawKey: multiEncrypted.key }),
        {
          probePrefixFirst: true,
          onHeader: () => 'abort',
        },
      ),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError',
    )
    assert.deepEqual(seenRanges, ['bytes=0-4210714'])

    // D) Server ignoring tail Range (200 OK) falls back cleanly without failing
    seenRanges.length = 0
    ignoreTailRange = true
    const fallbackRes = await fetchAndDecryptEncryptedFile(
      ['https://example.test/two-chunks.bin.rpenc'],
      resolveDecryptionKey({ rawKey: multiEncrypted.key }),
      { probePrefixFirst: true },
    )
    assert.equal(Buffer.compare(new Uint8Array(await fallbackRes.blob.arrayBuffer()), multiPlain), 0)
  } finally {
    subtleTarget.decrypt = originalDecrypt
    globalThis.fetch = originalFetch
  }
})
