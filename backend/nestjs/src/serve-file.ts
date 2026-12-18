import type { Request, Response } from 'express'
import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { Transform, pipeline } from 'node:stream'

const SAFE_INLINE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'text/plain',
  'application/pdf',
  'application/json',
  'text/csv',
  'text/markdown',
  'text/css',
])

function isSafeInlineMime(mime: string): boolean {
  return SAFE_INLINE_TYPES.has(mime) || mime.startsWith('video/') || mime.startsWith('audio/')
}

/** Build Content-Type, Content-Disposition, and sandbox CSP headers for raw file delivery. */
export function safeRawFileHeaders(rawMime: string, downloadName: string, forceDownload: boolean): Record<string, string> {
  const mime = rawMime.split(';')[0].trim().toLowerCase()
  if (forceDownload) {
    return {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': contentDisposition('attachment', downloadName),
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    }
  }
  if (isSafeInlineMime(mime)) {
    return {
      'Content-Type': rawMime,
      'Content-Disposition': contentDisposition('inline', downloadName),
      'Content-Security-Policy': mime === 'application/pdf' ? "default-src 'none'; object-src 'self'" : "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    }
  }
  return {
    'Content-Type': mime.startsWith('text/') ? 'text/plain' : 'application/octet-stream',
    'Content-Disposition': contentDisposition('attachment', downloadName),
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
  }
}

export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (!raw) return false
  return raw.split(',').some(part => {
    const trimmed = part.trim()
    return trimmed === '*' || trimmed === etag || trimmed === `W/${etag}`
  })
}

export function sendJsonWithEtag(request: Request, response: Response, payload: unknown, cacheControl = 'private, no-cache') {
  const body = JSON.stringify(payload)
  const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`
  response.set({
    ETag: etag,
    'Cache-Control': cacheControl,
  })
  if (matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    return response.status(304).end()
  }
  return response.type('application/json').send(body)
}

/** ASCII fallback plus RFC 5987 form: Node rejects non-Latin-1 header values outright. */
export function contentDisposition(type: 'inline' | 'attachment', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\%]/g, '_')
  // Round-trip through a Buffer because encodeURIComponent throws on lone surrogates.
  const encoded = encodeURIComponent(Buffer.from(name).toString()).replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

/** The range to send, null when unsatisfiable (416), undefined to ignore the header (200). */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | undefined {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/i)
  if (!match || (!match[1] && !match[2])) return undefined
  if (!match[1]) {
    const suffix = Number(match[2])
    return suffix > 0 && size > 0 ? { start: Math.max(0, size - suffix), end: size - 1 } : null
  }
  const start = Number(match[1])
  const end = match[2] ? Number(match[2]) : size - 1
  if (match[2] && end < start) return undefined
  return start < size ? { start, end: Math.min(end, size - 1) } : null
}

/**
 * Stream a file with Range support so media can seek and downloads can resume.
 * lastByte.sending runs just before the file's last chunk is written, since by the
 * response's finish event the client already has it and could request the file again.
 * lastByte.failed then runs if that delivery does not finish.
 */
export function streamFile(request: Request, response: Response, path: string, lastByte?: { sending: () => void; failed: () => void }) {
  const stat = statSync(path)
  const size = stat.size
  const etag = `"${size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`
  const ifRange = request.headers['if-range']
  const range = request.method === 'GET' && (!ifRange || ifRange === etag) ? parseRange(request.headers.range, size) : undefined
  if (range === null) return response.status(416).set({ 'Content-Range': `bytes */${size}` }).end()
  const existingCacheControl = response.getHeader('Cache-Control')
  response.set({
    'Accept-Ranges': 'bytes',
    ETag: etag,
    ...(lastByte
      ? { 'Cache-Control': 'no-store' }
      : existingCacheControl
        ? {}
        : { 'Cache-Control': 'private, no-cache' }),
  })
  if (!lastByte && !range && (request.method === 'GET' || request.method === 'HEAD') && matchesIfNoneMatch(request.headers['if-none-match'], etag)) {
    return response.status(304).end()
  }
  response.set({ 'Content-Length': String(range ? range.end - range.start + 1 : size) })
  if (range) response.status(206).set({ 'Content-Range': `bytes ${range.start}-${range.end}/${size}` })
  if (request.method === 'HEAD') return response.end()
  const source = createReadStream(path, range ?? {})
  // pipeline destroys the read stream on disconnect; pipe() would leak its descriptor.
  if (!lastByte || (range && range.end !== size - 1)) {
    pipeline(source, response, () => undefined)
    return response
  }
  let remaining = range ? range.end - range.start + 1 : size
  const watch = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      remaining -= chunk.length
      if (remaining === 0) lastByte.sending()
      callback(null, chunk)
    },
  })
  pipeline(source, watch, response, error => { if (error && remaining === 0) lastByte.failed() })
  return response
}
