import { Injectable } from '@nestjs/common'
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { AuthService } from './auth.service.js'
import { StorageService } from './storage.service.js'

const execFileAsync = promisify(execFile)

const PREVIEW_TOKEN_TTL_SECONDS = 600
const DEFAULT_MAX_CONCURRENCY = 2
const DEFAULT_CACHE_MAX_BYTES = 128 * 1024 * 1024
const DEFAULT_CACHE_MAX_FILES = 2000
const FALLBACK_DIRECT_IMAGE_MAX_BYTES = 24 * 1024 * 1024
const ANIMATED_GIF_DIRECT_MAX_BYTES = 4 * 1024 * 1024
const FFPROBE_TIMEOUT_MS = 10_000
const IMAGE_THUMB_TIMEOUT_MS = 10_000
const FRAME_EXTRACT_TIMEOUT_MS = 12_000
const STITCH_TIMEOUT_MS = 10_000
const HIGH_RES_PIXEL_THRESHOLD = 3_700_000
const SUBPROCESS_MAX_BUFFER = 2 * 1024 * 1024

const RASTER_THUMB_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp', '.tif', '.tiff'])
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

interface StoredStoryboardMetadata {
  duration: number | null
  frame_count: number
  frame_width: number
  frame_height: number
  timestamps: number[]
}

@Injectable()
export class MediaPreviewService {
  private readonly binaryAvailability = new Map<string, Promise<boolean>>()
  private readonly inflight = new Map<string, Promise<unknown>>()
  private readonly waitQueue: Array<() => void> = []
  private activeSubprocesses = 0

  constructor(
    private readonly storage: StorageService,
    private readonly auth: AuthService,
  ) {}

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

  private async withSubprocessSlot<T>(task: () => Promise<T>): Promise<T> {
    const limit = this.maxConcurrency()
    if (this.activeSubprocesses >= limit) {
      await new Promise<void>(resolveSlot => this.waitQueue.push(resolveSlot))
    }
    this.activeSubprocesses += 1
    try {
      return await task()
    } finally {
      this.activeSubprocesses -= 1
      const next = this.waitQueue.shift()
      if (next) next()
    }
  }

  private dedupe<T>(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key) as Promise<T> | undefined
    if (existing) return existing
    const pending = work().finally(() => {
      if (this.inflight.get(key) === pending) {
        this.inflight.delete(key)
      }
    })
    this.inflight.set(key, pending)
    return pending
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

  async getImageThumbnail(filePath: string, displayName: string): Promise<ThumbnailResult> {
    const absPath = resolve(filePath)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(absPath)
    } catch {
      return { kind: 'unsupported' }
    }
    const cleanName = stripTrailingExpiry(displayName)
    const ext = extname(cleanName).toLowerCase()
    const contentType = this.storage.contentType(cleanName)

    if (PASSTHROUGH_IMAGE_EXTS.has(ext)) {
      return { kind: 'original', path: absPath, contentType }
    }
    if (ext === '.gif' && stat.size <= ANIMATED_GIF_DIRECT_MAX_BYTES) {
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
      if (BROWSER_SAFE_IMAGE_MIMES.has(contentType.toLowerCase()) && stat.size <= FALLBACK_DIRECT_IMAGE_MAX_BYTES) {
        return { kind: 'original', path: absPath, contentType }
      }
      return { kind: 'unsupported' }
    }

    if (!RASTER_THUMB_EXTS.has(ext) && !contentType.startsWith('image/')) {
      return { kind: 'unsupported' }
    }

    const ffmpeg = this.ffmpegBin()
    if (!(await this.hasBinary(ffmpeg))) {
      return fallbackToOriginal()
    }

    return this.dedupe(`thumb:${prefix}`, async () => {
      if (existsSync(thumbPath) && statSync(thumbPath).size > 0) {
        this.touchMtime(thumbPath)
        return { kind: 'cached', path: thumbPath, contentType: 'image/jpeg' } as ThumbnailResult
      }
      try {
        await this.withSubprocessSlot(() =>
          this.atomicWriteBytes(thumbPath, async tmpPath => {
            await execFileAsync(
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
                killSignal: 'SIGKILL',
                maxBuffer: SUBPROCESS_MAX_BUFFER,
              },
            )
            if (!existsSync(tmpPath) || statSync(tmpPath).size <= 0) {
              throw new Error('empty thumbnail output')
            }
          }),
        )
        this.pruneCache([thumbPath])
        return { kind: 'cached', path: thumbPath, contentType: 'image/jpeg' } as ThumbnailResult
      } catch {
        return fallbackToOriginal()
      }
    })
  }

  private async probeVideo(absPath: string): Promise<{ duration: number | null; tileW: number; tileH: number; sourceW: number; sourceH: number } | null> {
    const ffprobe = this.ffprobeBin()
    if (!(await this.hasBinary(ffprobe))) return null
    try {
      const { stdout } = await this.withSubprocessSlot(() =>
        execFileAsync(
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
            killSignal: 'SIGKILL',
            maxBuffer: SUBPROCESS_MAX_BUFFER,
          },
        ),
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
    } catch {
      return null
    }
  }

  private async extractSingleStoryboardFrame(
    ffmpeg: string,
    absPath: string,
    timestamp: number,
    tileW: number,
    tileH: number,
    threads: number,
    framePath: string,
  ): Promise<boolean> {
    try {
      await this.withSubprocessSlot(() =>
        execFileAsync(
          ffmpeg,
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-threads',
            String(threads),
            '-ss',
            timestamp.toFixed(3),
            '-noaccurate_seek',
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
          ],
          {
            timeout: FRAME_EXTRACT_TIMEOUT_MS,
            killSignal: 'SIGKILL',
            maxBuffer: SUBPROCESS_MAX_BUFFER,
          },
        ),
      )
      return existsSync(framePath) && statSync(framePath).size > 0
    } catch {
      return false
    }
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
  ): Promise<number[]> {
    const highRes = sourceW * sourceH > HIGH_RES_PIXEL_THRESHOLD
    const threads = highRes ? 1 : 2
    const frameBatchConcurrency = highRes ? 1 : 2
    const batchId = randomBytes(6).toString('hex')
    const framePaths = timestamps.map((_, idx) => `${spritePath}.f${idx}.tmp.${batchId}.jpg`)
    const extracted = new Array<boolean>(timestamps.length).fill(false)

    try {
      let cursor = 0
      const workerCount = Math.min(frameBatchConcurrency, timestamps.length)
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < timestamps.length) {
            const idx = cursor
            cursor += 1
            extracted[idx] = await this.extractSingleStoryboardFrame(
              ffmpeg,
              absPath,
              timestamps[idx],
              tileW,
              tileH,
              threads,
              framePaths[idx],
            )
          }
        }),
      )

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

      await this.withSubprocessSlot(() =>
        this.atomicWriteBytes(spritePath, async tmpPath => {
          await execFileAsync(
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
              killSignal: 'SIGKILL',
              maxBuffer: SUBPROCESS_MAX_BUFFER,
            },
          )
          if (!existsSync(tmpPath) || statSync(tmpPath).size <= 0) {
            throw new Error('empty storyboard output')
          }
        }),
      )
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
  ): Promise<{ metadata: StoredStoryboardMetadata; spritePath: string } | null> {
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

    return this.dedupe(`storyboard:${prefix}`, async () => {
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

      const probe = await this.probeVideo(absPath)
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
        )
        generated = timestamps.length > 0
      } catch {
        const singleSeek = probe.duration != null ? Math.round(Math.min(1, Math.max(0, probe.duration * 0.1)) * 1000) / 1000 : 0
        const fallbacks = singleSeek > 0 ? [singleSeek, 0] : [0]
        for (const t of fallbacks) {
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
            )
            generated = timestamps.length > 0
            if (generated) break
          } catch {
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
      this.pruneCache([spritePath, manifestPath])
      return { metadata, spritePath }
    })
  }

  async getVideoStoryboard(
    filePath: string,
    requestedName: string,
    buildSpritePath?: (token: string) => string,
  ): Promise<VideoStoryboardManifest> {
    const result = await this.ensureStoryboardArtifacts(filePath)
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

  async getVideoStoryboardSprite(filePath: string): Promise<string | null> {
    const result = await this.ensureStoryboardArtifacts(filePath)
    return result?.spritePath ?? null
  }
}
