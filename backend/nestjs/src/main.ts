import { BaseExceptionFilter, NestFactory } from '@nestjs/core'
import { Catch, HttpException, type ArgumentsHost } from '@nestjs/common'
import { json, urlencoded, type NextFunction, type Request, type Response } from 'express'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { AppModule } from './app.module.js'
import { ConfigService } from './config.service.js'

const activeUploads = new Map<string, number>()
const maximumTrackedClients = 10_000
const aggregateUploadLimitExceeded = Symbol('aggregateUploadLimitExceeded')
const idleTimeoutMs = 10 * 60_000
const compressionMinBytes = 512
const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

type GuardedRequest = Request & { [aggregateUploadLimitExceeded]?: boolean }

@Catch()
class AggregateUploadLimitFilter extends BaseExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const context = host.switchToHttp()
    const request = context.getRequest<GuardedRequest>()
    const response = context.getResponse<Response>()
    // Nobody is left to answer once a client aborts mid-body, and an
    // over-limit upload was answered before Multer reported its error.
    if ((request?.destroyed && !request.complete) || response?.headersSent) return
    if (request?.[aggregateUploadLimitExceeded]) {
      response.status(413).json({ code: 'payload_too_large', detail: 'payload too large' })
      return
    }
    if (!(exception instanceof HttpException)) {
      const status = Number((exception as any)?.status ?? (exception as any)?.statusCode ?? 0)
      if (exception instanceof URIError || status === 400) {
        response.status(400).json({ code: 'bad_request', detail: exception instanceof URIError ? 'malformed URL encoding' : 'bad request' })
        return
      }
      if (status === 413) {
        response.status(413).json({ code: 'payload_too_large', detail: 'payload too large' })
        return
      }
    }
    super.catch(exception, host)
  }
}

function configuredConcurrentUploadLimit(): number {
  const value = Number(process.env.MAX_CONCURRENT_UPLOADS_PER_CLIENT ?? 4)
  return Number.isInteger(value) && value > 0 ? value : 4
}

function isMultipartUpload(request: Request): boolean {
  // The same type-is match Multer applies, so nothing it parses can skip these limits.
  return request.method === 'POST' && !!request.is('multipart')
}

function isTrackedUpload(request: Request): boolean {
  return isMultipartUpload(request) || (request.method === 'POST' && request.path === '/')
}

function preferredCompression(header: string | string[] | undefined): 'br' | 'gzip' | null {
  const raw = Array.isArray(header) ? header.join(',') : header
  if (!raw) return null
  const tokens = raw.toLowerCase().split(',').map(part => part.trim())
  const accepts = (name: string) => tokens.some(token => {
    if (token === name) return true
    if (!token.startsWith(`${name};`)) return false
    const qMatch = token.match(/;\s*q=([0-9.]+)/)
    return !qMatch || Number(qMatch[1]) > 0
  })
  if (accepts('br')) return 'br'
  if (accepts('gzip')) return 'gzip'
  return null
}

function isCompressibleContentType(value: unknown): boolean {
  return typeof value === 'string' && /^(?:application\/json|text\/|image\/svg\+xml)(?:;|\s|$)/i.test(value.trim())
}

function appendVary(response: Response, header: string) {
  const existing = response.getHeader('Vary')
  const values = (Array.isArray(existing) ? existing.join(',') : String(existing ?? '')).split(',').map(v => v.trim()).filter(Boolean)
  if (!values.some(v => v.toLowerCase() === header.toLowerCase())) {
    values.push(header)
    response.setHeader('Vary', values.join(', '))
  }
}

function compressionMiddleware(request: Request, response: Response, next: NextFunction) {
  if (request.method === 'HEAD' || request.headers.range) return next()
  const encoding = preferredCompression(request.headers['accept-encoding'])
  if (!encoding) return next()

  let chunked = false
  const origWrite = response.write.bind(response)
  const origEnd = response.end.bind(response)

  response.write = ((chunk: any, enc?: any, cb?: any) => {
    chunked = true
    return origWrite(chunk, enc, cb)
  }) as typeof response.write

  response.end = ((chunk?: any, enc?: any, cb?: any) => {
    let body = chunk
    let bodyEncoding: BufferEncoding | undefined
    let callback = cb
    if (typeof body === 'function') {
      callback = body
      body = undefined
    } else if (typeof enc === 'function') {
      callback = enc
    } else if (typeof enc === 'string') {
      bodyEncoding = enc as BufferEncoding
    }

    if (
      chunked ||
      response.headersSent ||
      body == null ||
      response.statusCode === 204 ||
      response.statusCode === 304 ||
      response.statusCode === 206 ||
      response.getHeader('Content-Encoding') ||
      response.getHeader('Accept-Ranges') ||
      response.getHeader('Content-Range') ||
      !isCompressibleContentType(response.getHeader('Content-Type'))
    ) {
      return origEnd(chunk, enc, cb)
    }

    const buffer = Buffer.isBuffer(body)
      ? body
      : typeof body === 'string'
        ? Buffer.from(body, bodyEncoding ?? 'utf8')
        : Buffer.from(body)

    if (buffer.length < compressionMinBytes) {
      return origEnd(chunk, enc, cb)
    }

    const compress = encoding === 'br'
      ? brotliAsync(buffer, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
      : gzipAsync(buffer, { level: 6 })

    void compress.then(compressed => {
      if (response.destroyed || response.writableEnded) return
      appendVary(response, 'Accept-Encoding')
      if (compressed.length < buffer.length) {
        response.setHeader('Content-Encoding', encoding)
        response.setHeader('Content-Length', String(compressed.length))
        origEnd(compressed, callback)
      } else {
        origEnd(buffer, callback)
      }
    }, () => {
      if (!response.destroyed && !response.writableEnded) origEnd(buffer, callback)
    })

    return response
  }) as typeof response.end

  next()
}

/** Closing stops the client sending a body nothing here will read. */
function rejectBusy(response: Response, detail: string) {
  return response.status(429).set('Connection', 'close').json({ code: 'rate_limited', detail })
}

function releaseUpload(client: string) {
  const active = activeUploads.get(client)
  if (active == null || active <= 1) activeUploads.delete(client)
  else activeUploads.set(client, active - 1)
}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { bodyParser: false })
  const config = app.get(ConfigService)
  app.useGlobalFilters(new AggregateUploadLimitFilter(app.getHttpAdapter()))
  const maximumConcurrentUploadsPerClient = configuredConcurrentUploadLimit()
  const expressApp = app.getHttpAdapter().getInstance()
  expressApp.disable('x-powered-by')
  expressApp.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1))
  // CORS runs first so that a cross-origin client can read early 413/429 rejections.
  app.enableCors({ origin: config.value.corsOrigins.length ? config.value.corsOrigins : false, methods: config.value.corsMethods, allowedHeaders: config.value.corsHeaders, exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition'], credentials: false })
  app.use((_request: Request, response: Response, next: NextFunction) => {
    response.setHeader('X-Content-Type-Options', 'nosniff')
    response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin')
    response.setHeader('X-Frame-Options', 'DENY')
    if (!response.getHeader('Content-Security-Policy')) {
      response.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    }
    next()
  })
  app.use(compressionMiddleware)
  app.use((request: Request, response: Response, next: NextFunction) => {
    const length = Number(request.headers['content-length'] ?? 0)
    if (config.value.maxContentLength != null && Number.isFinite(length) && length > config.value.maxContentLength) return response.status(413).json({ code: 'payload_too_large', detail: 'payload too large' })
    if (!isTrackedUpload(request)) return next()

    const client = request.ip || request.socket.remoteAddress || 'unknown'
    const active = activeUploads.get(client) ?? 0
    if (active >= maximumConcurrentUploadsPerClient) return rejectBusy(response, 'too many concurrent uploads')
    if (!active && activeUploads.size >= maximumTrackedClients) return rejectBusy(response, 'too many concurrent upload clients')
    activeUploads.set(client, active + 1)

    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseUpload(client)
    }
    response.once('finish', release)
    response.once('close', release)

    let total = 0
    let rejected = false
    const guardChunk = (chunk: Buffer) => {
      if (rejected) return
      total += chunk.length
      if (config.value.maxContentLength == null || total <= config.value.maxContentLength) return
      rejected = true
      const guardedRequest = request as GuardedRequest
      guardedRequest[aggregateUploadLimitExceeded] = true
      if (!response.headersSent) response.status(413).json({ code: 'payload_too_large', detail: 'payload too large' })
      request.destroy()
    }

    // Let Multer attach its multipart parser before observing the stream. Adding
    // a data listener first switches IncomingMessage into flowing mode.
    next()
    if (config.value.maxContentLength != null && isMultipartUpload(request)) queueMicrotask(() => {
      if (!request.readableEnded && !request.destroyed) request.on('data', guardChunk)
    })
  })
  // Multipart uploads are handled by Multer. Keep a finite JSON limit even
  // when file uploads are unlimited, since JSON payloads are not file data.
  app.use(json({ limit: '4mb' }))
  app.use(urlencoded({ extended: false, limit: '4mb' }))
  return { app, config }
}

export async function bootstrap() {
  const { app, config } = await createApp()
  app.enableShutdownHooks(['SIGINT', 'SIGTERM'])
  const server = app.getHttpServer()
  // Node's 5 minute default would kill any slower upload; headersTimeout still applies.
  // Inactivity is then what ends a stalled transfer, however long it has been running.
  server.requestTimeout = 0
  server.timeout = idleTimeoutMs
  await app.listen(config.value.port, config.value.host)
  console.log(`yaemipaste NestJS API listening on ${config.value.host}:${config.value.port}`)
}

if (process.env.YAEMIPASTE_START !== '0') {
  bootstrap().catch(error => {
    console.error('Failed to start yaemipaste NestJS API:', error)
    process.exitCode = 1
  })
}
