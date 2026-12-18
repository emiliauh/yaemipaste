import { Injectable, type OnModuleDestroy } from '@nestjs/common'
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { AuthService } from './auth.service.js'
import { StorageService } from './storage.service.js'

const execFileAsync = promisify(execFile)

const PREVIEW_TOKEN_TTL_SECONDS = 600
const DEFAULT_MAX_CONCURRENCY = 4
const HIGH_RES_MAX_CONCURRENCY = 2
const DEFAULT_CACHE_MAX_BYTES = 128 * 1024 * 1024
const DEFAULT_CACHE_MAX_FILES = 2000
const FALLBACK_DIRECT_IMAGE_MAX_BYTES = 24 * 1024 * 1024
const ANIMATED_GIF_DIRECT_MAX_BYTES = 4 * 1024 * 1024
const WARM_STORYBOARD_MAX_BYTES = 50 * 1024 * 1024
const FFPROBE_TIMEOUT_MS = 10_000
const IMAGE_THUMB_TIMEOUT_MS = 10_000
const FRAME_EXTRACT_TIMEOUT_MS = 12_000
const STITCH_TIMEOUT_MS = 10_000
const HIGH_RES_PIXEL_THRESHOLD = 3_700_000
const SUBPROCESS_MAX_BUFFER = 2 * 1024 * 1024

const RASTER_THUMB_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.tif', '.tiff'])
const VIDEO_THUMB_EXTS = new Set(['.mp4', '.webm', '.mov', '.avi', '.mkv', '.ogv', '.m4v', '.3gp'])
const PASSTHROUGH_IMAGE_EXTS = new Set(['.svg', '.ico'])
const BROWSER_SAFE_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
])

export type PreviewTokenKind = 'thumb' | 'sprite'
export type SubprocessPriority = 'high' | 'normal' | 'low'

const PRIORITY_RANK: Record<SubprocessPriority, number> = {
  low: 0,
  normal: 1,
  high: 2,
}

export interface PreviewRequestOptions {
  signal?: AbortSignal
  priority?: SubprocessPriority
}

export interface VideoStoryboardManifest {
  supported: boolean
  duration: number | null
  frame_count: number
  frame_width: number
  frame_height: number
  timestamps: number[]
  sprite_path: string | null
}

export type ThumbnailResult =
  | { kind: 'cached' | 'original'; path: string; contentType: string }
  | { kind: 'unsupported' }

/**
 * Distributes evenly-spaced storyboard capture timestamps between ~5% and ~95%
 * of `durationSec`, scaling frame count gently with video length.
 */
export function computeStoryboardTimestamps(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec < 1) {
    return [0]
  }
  const targetCount = durationSec < 3
    ? 4
    : durationSec < 15
      ? 6
      : durationSec < 120
        ? 8
        : 10
  const maxSeek = Math.max(0, durationSec - 0.05)
  const out: number[] = []
  const seen = new Set<number>()
  for (let i = 0; i < targetCount; i += 1) {
    const fraction = 0.05 + (0.9 * i) / (targetCount - 1)
    const clamped = Math.min(maxSeek, Math.max(0, durationSec * fraction))
    const rounded = Math.round(clamped * 1000) / 1000
    if (!seen.has(rounded)) {
      seen.add(rounded)
      out.push(rounded)
    }
  }
  return out.length ? out : [0]
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000)
}

function stripTrailingExpiry(name: string): string {
  return name.replace(/\.\d{10,}$/, '')
}

function normalizeEvenDim(value: number, minimum = 2): number {
  const floored = Math.floor(value / 2) * 2
  return Math.max(minimum, floored)
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const message = typeof reason === 'string' && reason ? reason : 'The operation was aborted.'
  return new DOMException(message, 'AbortError')
}

export function isPreviewAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (typeof error === 'object' && error !== null && 'name' in error && (error as { name?: unknown }).name === 'AbortError')
}

interface QueuedSlot {
  priority: SubprocessPriority
  highRes: boolean
  settled: boolean
  resolve: () => void
  cleanup?: () => void
}

interface InflightJob<T> {
  promise: Promise<T>
  waiters: number
  controller: AbortController
  priority: SubprocessPriority
}

interface StoredStoryboardMetadata {
  duration: number | null
  frame_count: number
  frame_width: number
  frame_height: number
  timestamps: number[]
}

@Injectable()
export class MediaPreviewService implements OnModuleDestroy {
  private readonly binaryAvailability = new Map<string, Promise<boolean>>()
  private readonly inflight = new Map<string, InflightJob<unknown>>()
  private readonly waitQueue: QueuedSlot[] = []
  private readonly warmTasks = new Set<Promise<void>>()
  private readonly shutdownController = new AbortController()
  private activeSubprocesses = 0
  private activeHighResSubprocesses = 0
  private activeInteractiveCount = 0

  constructor(
    private readonly storage: StorageService,
    private readonly auth: AuthService,
  ) {}

  async onModuleDestroy(): Promise<void> {
    this.shutdownController.abort()
    for (const job of this.inflight.values()) {
      job.controller.abort()
    }
    this.inflight.clear()
    if (this.warmTasks.size > 0) {
      await Promise.race([
        Promise.allSettled([...this.warmTasks]),
        new Promise<void>(resolveTimeout => setTimeout(resolveTimeout, 1_500)),
      ])
    }
  }

  private ffmpegBin(): string {
    return (process.env.FFMPEG_PATH || 'ffmpeg').trim() || 'ffmpeg'
  }

  private ffprobeBin(): string {
    return (process.env.FFPROBE_PATH || 'ffprobe').trim() || 'ffprobe'
  }

  private maxConcurrency(): number {
    const parsed = Number(process.env.PREVIEW_MAX_CONCURRENCY ?? DEFAULT_MAX_CONCURRENCY)
    return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_CONCURRENCY
  }

  private cacheMaxBytes(): number {
    const parsed = Number(process.env.PREVIEW_CACHE_MAX_BYTES ?? DEFAULT_CACHE_MAX_BYTES)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_MAX_BYTES
  }

  private cacheMaxFiles(): number {
    const parsed = Number(process.env.PREVIEW_CACHE_MAX_FILES ?? DEFAULT_CACHE_MAX_FILES)
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_CACHE_MAX_FILES
  }

  private hasBinary(bin: string): Promise<boolean> {
    const key = bin
    const existing = this.binaryAvailability.get(key)
    if (existing) return existing
    const probe = execFileAsync(bin, ['-version'], {
      timeout: 3_000,
      killSignal: 'SIGKILL',
      maxBuffer: 128 * 1024,
    }).then(
      () => true,
      (error: any) => {
        if (error?.code === 'ENOENT' || error?.code === 'EACCES') return false
        return false
      },
    )
    this.binaryAvailability.set(key, probe)
    return probe
  }

  private hasInteractiveWaiter(): boolean {
    return this.waitQueue.some(item => !item.settled && item.priority !== 'low')
  }

  private pickNextWaiterIndex(allowHighRes: boolean): number {
    for (let i = 0; i < this.waitQueue.length; i += 1) {
      const item = this.waitQueue[i]
      if (!item.settled && item.priority === 'high' && (allowHighRes || !item.highRes)) return i
    }
    for (let i = this.waitQueue.length - 1; i >= 0; i -= 1) {
      const item = this.waitQueue[i]
      if (!item.settled && item.priority === 'normal' && (allowHighRes || !item.highRes)) return i
    }
    for (let i = 0; i < this.waitQueue.length; i += 1) {
      const item = this.waitQueue[i]
      if (!item.settled && item.priority === 'low' && (allowHighRes || !item.highRes)) return i
    }
    return -1
  }

  private dispatchWaiters(): void {
    const limit = this.maxConcurrency()
    while (this.activeSubprocesses < limit) {
      const allowHighRes = this.activeHighResSubprocesses < HIGH_RES_MAX_CONCURRENCY
      const nextIndex = this.pickNextWaiterIndex(allowHighRes)
      if (nextIndex < 0) break
      const [entry] = this.waitQueue.splice(nextIndex, 1)
      if (!entry || entry.settled) continue
      entry.settled = true
      entry.cleanup?.()
      this.activeSubprocesses += 1
      if (entry.highRes) this.activeHighResSubprocesses += 1
      entry.resolve()
    }
  }

  private async withSubprocessSlot<T>(
    task: () => Promise<T>,
    options: { priority?: SubprocessPriority; highRes?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const priority = options.priority ?? 'normal'
    const highRes = Boolean(options.highRes)
    const signal = options.signal
    if (signal?.aborted) throw createAbortError(signal.reason)

    const limit = this.maxConcurrency()
    const canAcquireDirectly = this.waitQueue.length === 0
      && this.activeSubprocesses < limit
      && (!highRes || this.activeHighResSubprocesses < HIGH_RES_MAX_CONCURRENCY)

    if (canAcquireDirectly) {
      this.activeSubprocesses += 1
      if (highRes) this.activeHighResSubprocesses += 1
    } else {
      await new Promise<void>((resolveSlot, rejectSlot) => {
        const entry: QueuedSlot = {
          priority,
          highRes,
          settled: false,
          resolve: resolveSlot,
        }
        const onAbort = () => {
          if (entry.settled) return
          entry.settled = true
          const idx = this.waitQueue.indexOf(entry)
          if (idx >= 0) this.waitQueue.splice(idx, 1)
          entry.cleanup?.()
          rejectSlot(createAbortError(signal?.reason))
        }
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true })
          entry.cleanup = () => signal.removeEventListener('abort', onAbort)
        }
        this.waitQueue.push(entry)
        this.dispatchWaiters()
      })
    }

    try {
      if (signal?.aborted) throw createAbortError(signal.reason)
      return await task()
    } finally {
      this.activeSubprocesses -= 1
      if (highRes) this.activeHighResSubprocesses -= 1
      this.dispatchWaiters()
    }
  }

  private dedupeCancelable<T>(
    key: string,
    signal: AbortSignal | undefined,
    priority: SubprocessPriority,
    work: (jobSignal: AbortSignal, getPriority: () => SubprocessPriority) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(createAbortError(signal.reason))

    let job = this.inflight.get(key) as InflightJob<T> | undefined
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController()
      const nextJob: InflightJob<T> = {
        promise: Promise.resolve() as Promise<T>,
        waiters: 0,
        controller,
        priority,
      }
      nextJob.promise = work(controller.signal, () => nextJob.priority).finally(() => {
        if (this.inflight.get(key) === nextJob) {
          this.inflight.delete(key)
        }
      })
      // Suppress unhandled rejections if all waiters disconnect and cancel the shared job.
      nextJob.promise.catch(() => undefined)
      this.inflight.set(key, nextJob)
      job = nextJob
    } else if (PRIORITY_RANK[priority] > PRIORITY_RANK[job.priority]) {
      job.priority = priority
    }

    const activeJob = job
    activeJob.waiters += 1

    return new Promise<T>((resolveResult, rejectResult) => {
      let finished = false
      const cleanupListener = () => {
        signal?.removeEventListener('abort', onCallerAbort)
      }
      const releaseWaiter = (aborted: boolean) => {
        if (finished) return
        finished = true
        cleanupListener()
        activeJob.waiters = Math.max(0, activeJob.waiters - 1)
        if (aborted && activeJob.waiters === 0) {
          if (this.inflight.get(key) === activeJob) {
            this.inflight.delete(key)
          }
          activeJob.controller.abort(createAbortError(signal?.reason))
        }
      }
      const onCallerAbort = () => {
        releaseWaiter(true)
        rejectResult(createAbortError(signal?.reason))
      }
      if (signal) {
        signal.addEventListener('abort', onCallerAbort, { once: true })
      }
      activeJob.promise.then(
        value => {
          const alreadyDone = finished
          releaseWaiter(false)
          if (!alreadyDone) resolveResult(value)
        },
        error => {
          const alreadyDone = finished
          releaseWaiter(false)
          if (!alreadyDone) rejectResult(error)
        },
      )
    })
  }

  canonicalPathFor(filePath: string): string {
    return this.storage.canonicalPathFor(filePath)
  }

  private cachePrefixFor(filePath: string, size: number, mtimeMs: number): string {
    const canonical = this.canonicalPathFor(filePath)
    const pathHash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
    const versionHash = createHash('sha256').update(`${size}\0${Math.floor(mtimeMs)}`).digest('hex').slice(0, 12)
    return `${pathHash}-${versionHash}`
  }

  private touchMtime(targetPath: string): void {
    const now = new Date()
    try {
      utimesSync(targetPath, now, now)
    } catch {
      // Best-effort LRU touch.
    }
  }

  private atomicWriteBytes(targetPath: string, writeTemp: (tmpPath: string) => Promise<void> | void): Promise<void> {
    const tmpPath = `${targetPath}.tmp.${randomBytes(6).toString('hex')}`
    return Promise.resolve()
      .then(() => writeTemp(tmpPath))
      .then(() => {
        renameSync(tmpPath, targetPath)
      })
      .catch(error => {
        try { unlinkSync(tmpPath) } catch { /* ignore */ }
        throw error
      })
  }

  private pruneCache(preservePaths: string[] = []): void {
    const root = this.storage.previewCacheRoot
    const maxBytes = this.cacheMaxBytes()
    const maxFiles = this.cacheMaxFiles()
    const preserve = new Set(preservePaths.map(item => resolve(item)))
    let entries: Array<{ path: string; size: number; mtimeMs: number }> = []
    try {
      const now = Date.now()
      for (const name of readdirSync(root)) {
        const full = join(root, name)
        let stat: ReturnType<typeof statSync>
        try {
          stat = statSync(full)
        } catch {
          continue
        }
        if (!stat.isFile()) continue
        if (name.includes('.tmp.')) {
          if (now - stat.mtimeMs > 5 * 60_000) {
            try { unlinkSync(full) } catch { /* ignore */ }
          }
          continue
        }
        entries.push({ path: full, size: stat.size, mtimeMs: stat.mtimeMs })
      }
    } catch {
      return
    }
    let totalBytes = entries.reduce((sum, item) => sum + item.size, 0)
    let totalFiles = entries.length
    if (totalBytes <= maxBytes && totalFiles <= maxFiles) return
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const item of entries) {
      if (totalBytes <= maxBytes && totalFiles <= maxFiles) break
      if (preserve.has(resolve(item.path))) continue
      try {
        unlinkSync(item.path)
        totalBytes = Math.max(0, totalBytes - item.size)
        totalFiles = Math.max(0, totalFiles - 1)
      } catch {
        // Ignore files already deleted concurrently.
      }
    }
  }

  signPreviewToken(kind: PreviewTokenKind, canonicalPath: string, expiresAt = nowSeconds() + PREVIEW_TOKEN_TTL_SECONDS): string {
    const sig = createHmac('sha256', `${this.auth.jwtSecret}:media-preview`)
      .update(`${kind}\0${expiresAt}\0${canonicalPath}`)
      .digest('hex')
    return `${expiresAt}.${sig}`
  }

  verifyPreviewToken(kind: PreviewTokenKind, token: string, canonicalPath: string): boolean {
    const dot = token.indexOf('.')
    if (dot <= 0) return false
    const expRaw = token.slice(0, dot)
    const sigHex = token.slice(dot + 1)
    if (!/^\d+$/.test(expRaw) || !/^[a-f0-9]{64}$/i.test(sigHex)) return false
    const expiresAt = Number(expRaw)
    if (!Number.isSafeInteger(expiresAt) || expiresAt < nowSeconds()) return false
    const expectedToken = this.signPreviewToken(kind, canonicalPath, expiresAt)
    const expectedHex = expectedToken.slice(expectedToken.indexOf('.') + 1)
    return timingSafeEqual(Buffer.from(sigHex, 'hex'), Buffer.from(expectedHex, 'hex'))
  }

  private async invokeSubprocess(
    bin: string,
    args: string[],
    options: { timeout: number; priority: SubprocessPriority; highRes?: boolean; signal?: AbortSignal },
  ): Promise<{ stdout: string; stderr: string }> {
    return this.withSubprocessSlot(
      () =>
        execFileAsync(bin, args, {
          timeout: options.timeout,
          killSignal: 'SIGKILL',
          maxBuffer: SUBPROCESS_MAX_BUFFER,
          signal: options.signal,
        }),
      {
        priority: options.priority,
        highRes: options.highRes,
        signal: options.signal,
      },
    )
  }

  async getImageThumbnail(filePath: string, displayName: string, options: PreviewRequestOptions = {}): Promise<ThumbnailResult> {
    const signal = options.signal
    const priority = options.priority ?? 'high'
    if (signal?.aborted) throw createAbortError(signal.reason)

    const absPath = resolve(filePath)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(absPath)
    } catch {
      return { kind: 'unsupported' }
    }
    const cleanName = stripTrailingExpiry(displayName)
    const ext = extname(cleanName).toLowerCase()
    const pathExt = extname(stripTrailingExpiry(basename(absPath))).toLowerCase()
    const effectiveExt = ext || pathExt
    const contentType = this.storage.contentType(cleanName)
    const isVideo = VIDEO_THUMB_EXTS.has(effectiveExt) || contentType.toLowerCase().startsWith('video/')

    if (!isVideo && PASSTHROUGH_IMAGE_EXTS.has(effectiveExt)) {
      return { kind: 'original', path: absPath, contentType }
    }
    if (!isVideo && effectiveExt === '.gif' && stat.size <= ANIMATED_GIF_DIRECT_MAX_BYTES) {
      return { kind: 'original', path: absPath, contentType: 'image/gif' }
    }

    const prefix = this.cachePrefixFor(absPath, stat.size, stat.mtimeMs)
    const thumbPath = join(this.storage.previewCacheRoot, `${prefix}.thumb.jpg`)
    if (existsSync(thumbPath)) {
      try {
        if (statSync(thumbPath).size > 0) {
          this.touchMtime(thumbPath)
          return { kind: 'cached', path: thumbPath, contentType: 'image/jpeg' }
        }
      } catch {
        // Fall through to regeneration.
      }
    }

    const fallbackToOriginal = (): ThumbnailResult => {
      if (!isVideo && BROWSER_SAFE_IMAGE_MIMES.has(contentType.toLowerCase()) && stat.size <= FALLBACK_DIRECT_IMAGE_MAX_BYTES) {
        return { kind: 'original', path: absPath, contentType }
      }
      return { kind: 'unsupported' }
    }

    if (!isVideo && !RASTER_THUMB_EXTS.has(effectiveExt) && !contentType.startsWith('image/')) {
      return { kind: 'unsupported' }
    }

    const ffmpeg = this.ffmpegBin()
    if (!(await this.hasBinary(ffmpeg))) {
      return fallbackToOriginal()
    }

    const trackInteractive = priority !== 'low'
    if (trackInteractive) this.activeInteractiveCount += 1
    try {
      return await this.dedupeCancelable(`thumb:${prefix}`, signal, priority, async (jobSignal, getPriority) => {
        if (existsSync(thumbPath) && statSync(thumbPath).size > 0) {
          this.touchMtime(thumbPath)
          return { kind: 'cached', path: thumbPath, contentType: 'image/jpeg' } as ThumbnailResult
        }

        const runVideoThumbAttempt = async (tmpPath: string, seekSeconds: number, useNokey: boolean): Promise<boolean> => {
          const args = [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-threads',
            '1',
            '-ss',
            seekSeconds.toFixed(3),
            '-noaccurate_seek',
            ...(useNokey ? ['-skip_frame', 'nokey'] : []),
            '-i',
            absPath,
            '-an',
            '-sn',
            '-dn',
            '-frames:v',
            '1',
            '-vf',
            "scale='min(480,iw)':'min(360,ih)':force_original_aspect_ratio=decrease",
            '-q:v',
            '4',
            '-f',
            'image2',
            tmpPath,
          ]
          try {
            await this.invokeSubprocess(ffmpeg, args, {
              timeout: IMAGE_THUMB_TIMEOUT_MS,
              priority: getPriority(),
              signal: jobSignal,
            })
            return existsSync(tmpPath) && statSync(tmpPath).size > 0
          } catch (err) {
            if (jobSignal.aborted || isPreviewAbortError(err)) throw err
            return false
          }
        }

        try {
          await this.atomicWriteBytes(thumbPath, async tmpPath => {
            if (isVideo) {
              const firstOk = await runVideoThumbAttempt(tmpPath, 0.5, true)
              if (firstOk) return
              if (jobSignal.aborted) throw createAbortError(jobSignal.reason)
              try {
                if (existsSync(tmpPath)) unlinkSync(tmpPath)
              } catch { /* ignore */ }
              const fallbackOk = await runVideoThumbAttempt(tmpPath, 0, false)
              if (!fallbackOk) throw new Error('empty video thumbnail output')
              return
            }

            await this.invokeSubprocess(
              ffmpeg,
              [
                '-nostdin',
                '-hide_banner',
                '-loglevel',
                'error',
                '-y',
                '-threads',
                '2',
                '-i',
                absPath,
                '-an',
                '-sn',
                '-dn',
                '-frames:v',
                '1',
                '-vf',
                "scale='min(480,iw)':'min(360,ih)':force_original_aspect_ratio=decrease",
                '-q:v',
                '4',
                '-f',
                'image2',
                tmpPath,
              ],
              {
                timeout: IMAGE_THUMB_TIMEOUT_MS,
                priority: getPriority(),
                signal: jobSignal,
              },
            )
            if (!existsSync(tmpPath) || statSync(tmpPath).size <= 0) {
              throw new Error('empty thumbnail output')
            }
          })
          this.pruneCache([thumbPath])
          return { kind: 'cached', path: thumbPath, contentType: 'image/jpeg' } as ThumbnailResult
        } catch (err) {
          if (jobSignal.aborted || isPreviewAbortError(err)) throw err
          return fallbackToOriginal()
        }
      })
    } finally {
      if (trackInteractive) this.activeInteractiveCount = Math.max(0, this.activeInteractiveCount - 1)
    }
  }

  private async probeVideo(
    absPath: string,
    signal: AbortSignal,
    getPriority: () => SubprocessPriority,
  ): Promise<{ duration: number | null; tileW: number; tileH: number; sourceW: number; sourceH: number } | null> {
    const ffprobe = this.ffprobeBin()
    if (!(await this.hasBinary(ffprobe))) return null
    try {
      const { stdout } = await this.invokeSubprocess(
        ffprobe,
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'format=duration:stream=duration,width,height,codec_type:stream_tags=rotate:stream_side_data=rotation',
          '-of',
          'json',
          absPath,
        ],
        {
          timeout: FFPROBE_TIMEOUT_MS,
          priority: getPriority(),
          signal,
        },
      )
      const parsed = JSON.parse(stdout || '{}') as {
        format?: { duration?: unknown }
        streams?: Array<{
          width?: unknown
          height?: unknown
          duration?: unknown
          codec_type?: unknown
          tags?: { rotate?: unknown }
          side_data_list?: Array<{ rotation?: unknown }>
        }>
      }
      const stream = parsed.streams?.find(item => item.codec_type === 'video') ?? parsed.streams?.[0]
      if (!stream) return null
      const streamDur = Number(stream.duration)
      const formatDur = Number(parsed.format?.duration)
      const duration = Number.isFinite(streamDur) && streamDur > 0
        ? streamDur
        : Number.isFinite(formatDur) && formatDur > 0
          ? formatDur
          : null

      let width = Number(stream.width)
      let height = Number(stream.height)
      const sideRot = stream.side_data_list?.find(item => item.rotation != null)?.rotation
      const rot = Number(sideRot ?? stream.tags?.rotate ?? 0)
      if (Number.isFinite(rot) && Math.abs(Math.round(rot)) % 180 === 90) {
        ;[width, height] = [height, width]
      }
      let tileW = 320
      let tileH = 180
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
        const scale = Math.min(320 / width, 200 / height, 1)
        tileW = normalizeEvenDim(width * scale, 2)
        tileH = normalizeEvenDim(height * scale, 2)
      }
      const sourceW = Number.isFinite(width) && width > 0 ? Math.round(width) : tileW
      const sourceH = Number.isFinite(height) && height > 0 ? Math.round(height) : tileH
      return { duration, tileW, tileH, sourceW, sourceH }
    } catch (err) {
      if (signal.aborted || isPreviewAbortError(err)) throw err
      return null
    }
  }

  private async extractSingleStoryboardFrame(
    ffmpeg: string,
    absPath: string,
    timestamp: number,
    tileW: number,
    tileH: number,
    highRes: boolean,
    framePath: string,
    signal: AbortSignal,
    getPriority: () => SubprocessPriority,
  ): Promise<boolean> {
    const buildArgs = (useNokey: boolean) => [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-threads',
      '1',
      '-ss',
      timestamp.toFixed(3),
      '-noaccurate_seek',
      ...(useNokey ? ['-skip_frame', 'nokey'] : []),
      '-i',
      absPath,
      '-an',
      '-sn',
      '-dn',
      '-frames:v',
      '1',
      '-vf',
      `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2:color=#141210,setsar=1`,
      '-q:v',
      '5',
      '-f',
      'image2',
      framePath,
    ]

    const attempt = async (useNokey: boolean): Promise<boolean> => {
      try {
        await this.invokeSubprocess(ffmpeg, buildArgs(useNokey), {
          timeout: FRAME_EXTRACT_TIMEOUT_MS,
          priority: getPriority(),
          highRes,
          signal,
        })
        return existsSync(framePath) && statSync(framePath).size > 0
      } catch (err) {
        if (signal.aborted || isPreviewAbortError(err)) throw err
        return false
      }
    }

    if (await attempt(true)) return true
    if (signal.aborted) throw createAbortError(signal.reason)
    try {
      if (existsSync(framePath)) unlinkSync(framePath)
    } catch { /* ignore */ }
    return attempt(false)
  }

  private async runStoryboardFfmpeg(
    ffmpeg: string,
    absPath: string,
    timestamps: number[],
    tileW: number,
    tileH: number,
    sourceW: number,
    sourceH: number,
    spritePath: string,
    thumbPath: string | null,
    signal: AbortSignal,
    getPriority: () => SubprocessPriority,
  ): Promise<number[]> {
    const highRes = sourceW * sourceH > HIGH_RES_PIXEL_THRESHOLD
    const maxSlots = this.maxConcurrency()
    const frameBatchConcurrency = Math.min(maxSlots, highRes ? 2 : Math.max(1, Math.min(3, maxSlots)))
    const batchId = randomBytes(6).toString('hex')
    const framePaths = timestamps.map((_, idx) => `${spritePath}.f${idx}.tmp.${batchId}.jpg`)
    const extracted = new Array<boolean>(timestamps.length).fill(false)

    try {
      let cursor = 0
      const workerCount = Math.min(frameBatchConcurrency, timestamps.length)
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < timestamps.length) {
            if (signal.aborted) throw createAbortError(signal.reason)
            const idx = cursor
            cursor += 1
            extracted[idx] = await this.extractSingleStoryboardFrame(
              ffmpeg,
              absPath,
              timestamps[idx],
              tileW,
              tileH,
              highRes,
              framePaths[idx],
              signal,
              getPriority,
            )
          }
        }),
      )

      if (signal.aborted) throw createAbortError(signal.reason)

      const succeededFrames: string[] = []
      const succeededTimestamps: number[] = []
      for (let i = 0; i < timestamps.length; i += 1) {
        if (extracted[i]) {
          succeededFrames.push(framePaths[i])
          succeededTimestamps.push(timestamps[i])
        }
      }

      if (succeededFrames.length === 0) {
        throw new Error('empty storyboard output')
      }

      if (thumbPath && !existsSync(thumbPath)) {
        try {
          await this.atomicWriteBytes(thumbPath, tmpPath => {
            copyFileSync(succeededFrames[0], tmpPath)
          })
        } catch {
          // Best-effort poster warm alongside storyboard generation.
        }
      }

      if (succeededFrames.length === 1) {
        renameSync(succeededFrames[0], spritePath)
        return succeededTimestamps
      }

      const stitchInputs: string[] = []
      const stitchLabels: string[] = []
      for (let i = 0; i < succeededFrames.length; i += 1) {
        stitchInputs.push('-i', succeededFrames[i])
        stitchLabels.push(`[${i}:v:0]`)
      }
      const filterGraph = `${stitchLabels.join('')}hstack=inputs=${succeededFrames.length}[out]`

      await this.atomicWriteBytes(spritePath, async tmpPath => {
        await this.invokeSubprocess(
          ffmpeg,
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-threads',
            '1',
            ...stitchInputs,
            '-filter_complex',
            filterGraph,
            '-map',
            '[out]',
            '-frames:v',
            '1',
            '-q:v',
            '5',
            '-f',
            'image2',
            tmpPath,
          ],
          {
            timeout: STITCH_TIMEOUT_MS,
            priority: getPriority(),
            signal,
          },
        )
        if (!existsSync(tmpPath) || statSync(tmpPath).size <= 0) {
          throw new Error('empty storyboard output')
        }
      })
      return succeededTimestamps
    } finally {
      for (const fp of framePaths) {
        if (existsSync(fp)) {
          try { unlinkSync(fp) } catch { /* ignore */ }
        }
      }
    }
  }

  private async ensureStoryboardArtifacts(
    filePath: string,
    options: PreviewRequestOptions = {},
  ): Promise<{ metadata: StoredStoryboardMetadata; spritePath: string } | null> {
    const signal = options.signal
    const priority = options.priority ?? 'normal'
    if (signal?.aborted) throw createAbortError(signal.reason)

    const absPath = resolve(filePath)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(absPath)
    } catch {
      return null
    }
    const ffmpeg = this.ffmpegBin()
    const ffprobe = this.ffprobeBin()
    if (!(await this.hasBinary(ffmpeg)) || !(await this.hasBinary(ffprobe))) {
      return null
    }

    const prefix = this.cachePrefixFor(absPath, stat.size, stat.mtimeMs)
    const manifestPath = join(this.storage.previewCacheRoot, `${prefix}.storyboard.json`)
    const spritePath = join(this.storage.previewCacheRoot, `${prefix}.sprite.jpg`)
    const thumbPath = join(this.storage.previewCacheRoot, `${prefix}.thumb.jpg`)

    if (existsSync(manifestPath) && existsSync(spritePath)) {
      try {
        if (statSync(spritePath).size > 0) {
          const cached = JSON.parse(readFileSync(manifestPath, 'utf8')) as StoredStoryboardMetadata
          if (cached && cached.frame_count > 0 && Array.isArray(cached.timestamps)) {
            this.touchMtime(manifestPath)
            this.touchMtime(spritePath)
            return { metadata: cached, spritePath }
          }
        }
      } catch {
        // Regenerate corrupt/incomplete cache files below.
      }
    }

    const trackInteractive = priority !== 'low'
    if (trackInteractive) this.activeInteractiveCount += 1
    try {
      return await this.dedupeCancelable(`storyboard:${prefix}`, signal, priority, async (jobSignal, getPriority) => {
        if (existsSync(manifestPath) && existsSync(spritePath) && statSync(spritePath).size > 0) {
          try {
            const cached = JSON.parse(readFileSync(manifestPath, 'utf8')) as StoredStoryboardMetadata
            if (cached && cached.frame_count > 0 && Array.isArray(cached.timestamps)) {
              this.touchMtime(manifestPath)
              this.touchMtime(spritePath)
              return { metadata: cached, spritePath }
            }
          } catch {
            // Proceed with fresh generation.
          }
        }

        const probe = await this.probeVideo(absPath, jobSignal, getPriority)
        if (!probe) return null

        let timestamps = probe.duration != null ? computeStoryboardTimestamps(probe.duration) : [0]
        let generated = false
        try {
          timestamps = await this.runStoryboardFfmpeg(
            ffmpeg,
            absPath,
            timestamps,
            probe.tileW,
            probe.tileH,
            probe.sourceW,
            probe.sourceH,
            spritePath,
            thumbPath,
            jobSignal,
            getPriority,
          )
          generated = timestamps.length > 0
        } catch (err) {
          if (jobSignal.aborted || isPreviewAbortError(err)) throw err
          const singleSeek = probe.duration != null ? Math.round(Math.min(1, Math.max(0, probe.duration * 0.1)) * 1000) / 1000 : 0
          const fallbacks = singleSeek > 0 ? [singleSeek, 0] : [0]
          for (const t of fallbacks) {
            if (jobSignal.aborted) throw createAbortError(jobSignal.reason)
            try {
              timestamps = await this.runStoryboardFfmpeg(
                ffmpeg,
                absPath,
                [t],
                probe.tileW,
                probe.tileH,
                probe.sourceW,
                probe.sourceH,
                spritePath,
                thumbPath,
                jobSignal,
                getPriority,
              )
              generated = timestamps.length > 0
              if (generated) break
            } catch (fallbackErr) {
              if (jobSignal.aborted || isPreviewAbortError(fallbackErr)) throw fallbackErr
              // Try the next safe fallback timestamp.
            }
          }
        }

        if (!generated) return null

        const metadata: StoredStoryboardMetadata = {
          duration: probe.duration != null ? Math.round(probe.duration * 1000) / 1000 : null,
          frame_count: timestamps.length,
          frame_width: probe.tileW,
          frame_height: probe.tileH,
          timestamps,
        }
        await this.atomicWriteBytes(manifestPath, tmpPath => {
          writeFileSync(tmpPath, JSON.stringify(metadata), 'utf8')
        })
        const preserve = [spritePath, manifestPath]
        if (existsSync(thumbPath)) preserve.push(thumbPath)
        this.pruneCache(preserve)
        return { metadata, spritePath }
      })
    } finally {
      if (trackInteractive) this.activeInteractiveCount = Math.max(0, this.activeInteractiveCount - 1)
    }
  }

  async getVideoStoryboard(
    filePath: string,
    requestedName: string,
    buildSpritePath?: (token: string) => string,
    options: PreviewRequestOptions = {},
  ): Promise<VideoStoryboardManifest> {
    const result = await this.ensureStoryboardArtifacts(filePath, options)
    if (!result) {
      return {
        supported: false,
        duration: null,
        frame_count: 0,
        frame_width: 0,
        frame_height: 0,
        timestamps: [],
        sprite_path: null,
      }
    }
    const canonical = this.canonicalPathFor(filePath)
    const token = this.signPreviewToken('sprite', canonical)
    const spritePath = buildSpritePath
      ? buildSpritePath(token)
      : `/preview/storyboard/${encodeURIComponent(requestedName)}/sprite?pt=${encodeURIComponent(token)}`
    return {
      supported: true,
      duration: result.metadata.duration,
      frame_count: result.metadata.frame_count,
      frame_width: result.metadata.frame_width,
      frame_height: result.metadata.frame_height,
      timestamps: result.metadata.timestamps,
      sprite_path: spritePath,
    }
  }

  async getVideoStoryboardSprite(filePath: string, options: PreviewRequestOptions = {}): Promise<string | null> {
    const result = await this.ensureStoryboardArtifacts(filePath, options)
    return result?.spritePath ?? null
  }

  /**
   * Low-priority, non-blocking background cache warming for newly uploaded
   * plaintext images and videos. Yields cleanly to interactive preview requests
   * and aborts safely on service shutdown.
   */
  warmUploadPreview(filePath: string, displayName: string): void {
    const explicit = process.env.PREVIEW_WARM_ON_UPLOAD
    const enabled = explicit === '1' || (explicit !== '0' && process.env.YAEMIPASTE_START !== '0')
    if (!enabled || this.shutdownController.signal.aborted) return

    const absPath = resolve(filePath)
    const base = basename(absPath)
    if (/\.rpenc(?:\.\d{10,})?$/i.test(displayName) || /\.rpenc(?:\.\d{10,})?$/i.test(base)) {
      return
    }

    const cleanName = stripTrailingExpiry(displayName || base)
    const ext = extname(cleanName).toLowerCase() || extname(stripTrailingExpiry(base)).toLowerCase()
    const contentType = this.storage.contentType(cleanName).toLowerCase()
    const isVideo = VIDEO_THUMB_EXTS.has(ext) || contentType.startsWith('video/')
    const isImage = !isVideo && (RASTER_THUMB_EXTS.has(ext) || contentType.startsWith('image/'))
    if (!isImage && !isVideo) return

    const taskPromise = (async () => {
      await Promise.resolve()
      try {
        await this.getImageThumbnail(absPath, displayName || base, {
          signal: this.shutdownController.signal,
          priority: 'low',
        })
        if (!isVideo || this.shutdownController.signal.aborted) return
        const stat = statSync(absPath)
        if (
          stat.size <= WARM_STORYBOARD_MAX_BYTES
          && this.activeInteractiveCount === 0
          && this.activeSubprocesses === 0
          && !this.hasInteractiveWaiter()
        ) {
          await this.ensureStoryboardArtifacts(absPath, {
            signal: this.shutdownController.signal,
            priority: 'low',
          })
        }
      } catch {
        // Background warming is strictly best-effort.
      }
    })().finally(() => {
      this.warmTasks.delete(taskPromise)
    })

    this.warmTasks.add(taskPromise)
  }
}
