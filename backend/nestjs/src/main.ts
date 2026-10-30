import { BaseExceptionFilter, NestFactory } from '@nestjs/core'
import { Catch, type ArgumentsHost } from '@nestjs/common'
import { json, urlencoded, type NextFunction, type Request, type Response } from 'express'
import { AppModule } from './app.module.js'
import { ConfigService } from './config.service.js'

const activeMultipartUploads = new Map<string, number>()
const maximumTrackedClients = 10_000
const aggregateUploadLimitExceeded = Symbol('aggregateUploadLimitExceeded')
const idleTimeoutMs = 10 * 60_000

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

/** Closing stops the client sending a body nothing here will read. */
function rejectBusy(response: Response, detail: string) {
  return response.status(429).set('Connection', 'close').json({ code: 'rate_limited', detail })
}

function releaseUpload(client: string) {
  const active = activeMultipartUploads.get(client)
  if (active == null || active <= 1) activeMultipartUploads.delete(client)
  else activeMultipartUploads.set(client, active - 1)
}

export async function createApp() {
  const app = await NestFactory.create(AppModule, { bodyParser: false })
  const config = app.get(ConfigService)
  app.useGlobalFilters(new AggregateUploadLimitFilter(app.getHttpAdapter()))
  const maximumConcurrentUploadsPerClient = configuredConcurrentUploadLimit()
  app.getHttpAdapter().getInstance().set('trust proxy', Number(process.env.TRUST_PROXY_HOPS ?? 1))
  // CORS runs first so that a cross-origin client can read early 413/429 rejections.
  app.enableCors({ origin: config.value.corsOrigins.length ? config.value.corsOrigins : false, methods: config.value.corsMethods, allowedHeaders: config.value.corsHeaders, exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition'], credentials: false })
  app.use((request: Request, response: Response, next: NextFunction) => {
    const length = Number(request.headers['content-length'] ?? 0)
    if (config.value.maxContentLength != null && Number.isFinite(length) && length > config.value.maxContentLength) return response.status(413).json({ code: 'payload_too_large', detail: 'payload too large' })
    if (!isMultipartUpload(request)) return next()

    const client = request.ip || request.socket.remoteAddress || 'unknown'
    const active = activeMultipartUploads.get(client) ?? 0
    if (active >= maximumConcurrentUploadsPerClient) return rejectBusy(response, 'too many concurrent uploads')
    if (!active && activeMultipartUploads.size >= maximumTrackedClients) return rejectBusy(response, 'too many concurrent upload clients')
    activeMultipartUploads.set(client, active + 1)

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
    if (config.value.maxContentLength != null) queueMicrotask(() => {
      if (!request.readableEnded && !request.destroyed) request.on('data', guardChunk)
    })
  })
  // Multipart uploads are handled by Multer. Keep a finite JSON limit even
  // when file uploads are unlimited, since JSON payloads are not file data.
  app.use(json({ limit: config.value.maxContentLength != null ? `${Math.ceil(config.value.maxContentLength / 1024 / 1024)}mb` : '100mb' }))
  app.use(urlencoded({ extended: true, limit: '1mb' }))
  return { app, config }
}

export async function bootstrap() {
  const { app, config } = await createApp()
  const server = app.getHttpServer()
  // Node's 5 minute default would kill any slower upload; headersTimeout still applies.
  // Inactivity is then what ends a stalled transfer, however long it has been running.
  server.requestTimeout = 0
  server.timeout = idleTimeoutMs
  await app.listen(config.value.port, config.value.host)
  console.log(`yaemipaste NestJS API listening on ${config.value.host}:${config.value.port}`)
}

if (process.env.YAEMIPASTE_START !== '0') void bootstrap()
