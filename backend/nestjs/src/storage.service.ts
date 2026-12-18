import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, join, relative, resolve } from 'node:path'
import { ConfigService, type RandomUrlConfig } from './config.service.js'
import { apiError } from './errors.js'
import { AuthService } from './auth.service.js'
import { validateRedirectTarget } from './safe-http.js'
import { sha256File, tempDirName } from './temp-files.js'

export type UploadMetadata = { keep_file_name: boolean; original_name: string; uploader: string; source: string; password_salt?: string }
export type LocatedFile = { path: string; root: string; name: string; kind: 'file' | 'url' | 'oneshot' | 'oneshot_url' }

export type StoredFile = { fileName: string; storedName: string; root: string; path: string; size: number }

export const previewCacheDirName = '.rpcache'
const hiddenDirs = new Set(['.rpmeta', previewCacheDirName, tempDirName, 'url', 'oneshot', 'oneshot_url'])
/** Link targets are read into memory when served, so they stay small. */
export const maxLinkBytes = 64 * 1024

function parseDuration(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i)
  if (!match) return undefined
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase() as 'ms' | 's' | 'm' | 'h' | 'd']
  return Number(match[1]) * unit
}

function expiryFromName(name: string): number | undefined {
  const value = name.slice(name.lastIndexOf('.') + 1)
  return /^\d{10,}$/.test(value) ? Number(value) : undefined
}

function utcSeconds(value: number): string { return new Date(Math.floor(value / 1000) * 1000).toISOString() }

function stripExpiry(name: string): string {
  const expiry = expiryFromName(name)
  return expiry ? name.slice(0, name.lastIndexOf('.')) : name
}

function randomName(config: RandomUrlConfig): string {
  if (config.type === 'alphanumeric') {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const bytes = randomBytes(config.length ?? 8)
    return Array.from(bytes, byte => alphabet[byte % alphabet.length]).join('')
  }
  const words = ['amber', 'cedar', 'cobalt', 'crimson', 'maple', 'meadow', 'north', 'orbit', 'river', 'silver', 'violet', 'winter']
  return Array.from({ length: config.words ?? 2 }, () => words[randomInt(words.length)]).join(config.separator ?? '-')
}

function safeChild(root: string, name: string): string {
  const clean = basename(name)
  if (!clean || clean === '.' || clean === '..' || clean.startsWith('.') || clean !== name || name.includes('\0') || name.includes('\\') || /[\u0000-\u001f\u007f]/.test(name)) {
    throw apiError(400, 'invalid filename')
  }
  const resolvedRoot = resolve(root)
  const candidate = resolve(resolvedRoot, clean)
  if (relative(resolvedRoot, candidate).startsWith('..')) throw apiError(400, 'invalid filename')
  return candidate
}

function mimeFromName(name: string): string {
  const ext = extname(name).toLowerCase()
  const values: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
    '.pdf': 'application/pdf', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.txt': 'text/plain', '.md': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv', '.xml': 'text/xml',
  }
  return values[ext] ?? 'application/octet-stream'
}

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly root: string
  private readonly ensuredDirs = new Set<string>()
  private cleanupTimer?: ReturnType<typeof setInterval>

  constructor(private readonly config: ConfigService, private readonly auth: AuthService) {
    this.root = resolve(config.value.uploadPath)
    this.ensureDir(this.root)
    this.ensureDir(this.previewCacheRoot)
    for (const directory of ['', 'url', 'oneshot', 'oneshot_url']) this.ensureDir(join(this.root, directory))
    // Anything still here was abandoned by a previous process.
    rmSync(this.tempRoot, { recursive: true, force: true })
    mkdirSync(this.tempRoot, { recursive: true })
  }

  private ensureDir(directory: string) {
    if (this.ensuredDirs.has(directory)) return
    mkdirSync(directory, { recursive: true })
    this.ensuredDirs.add(directory)
  }

  get uploadRoot() { return this.root }
  get tempRoot() { return join(this.root, tempDirName) }
  get previewCacheRoot() { return join(this.root, previewCacheDirName) }

  onModuleInit() {
    if (this.config.value.cleanupEnabled) {
      this.cleanupExpired()
      this.cleanupTimer = setInterval(() => this.cleanupExpired(), this.config.value.cleanupIntervalMs)
      this.cleanupTimer.unref?.()
    }
  }

  onModuleDestroy() { if (this.cleanupTimer) clearInterval(this.cleanupTimer) }

  /** Bytes left under the upload quota, or undefined when there is no quota. */
  remainingQuota(): number | undefined {
    const quota = this.config.value.maxUploadDirSize
    return quota == null ? undefined : quota - this.directorySize(this.root)
  }

  resolveAdminPath(value: string, allowDotfiles = true): string {
    const clean = value.replaceAll('\\', '/')
    const candidate = resolve(this.root, clean)
    const path = relative(this.root, candidate)
    const first = path.split('/')[0]
    if (path.startsWith('..') || first === tempDirName || first === previewCacheDirName) throw apiError(400, 'invalid upload path')
    if (!allowDotfiles && path.split('/').some(segment => segment.startsWith('.'))) throw apiError(404, 'File not found')
    if (existsSync(candidate)) {
      const target = realpathSync(candidate)
      if (relative(realpathSync(this.root), target).startsWith('..')) throw apiError(400, 'invalid upload path')
    }
    return candidate
  }

  /** Canonical relative path within `uploadRoot` used for cache keys and preview HMACs. */
  canonicalPathFor(filePath: string): string {
    return relative(this.root, resolve(filePath)).replaceAll('\\', '/')
  }

  /** Removes all cached preview thumbnails/storyboards associated with `filePath`. */
  purgePreviewCacheForPath(filePath: string): void {
    const canonical = this.canonicalPathFor(filePath)
    if (!canonical || canonical.startsWith('..')) return
    const pathHash = createHash('sha256').update(canonical).digest('hex').slice(0, 16)
    const prefix = `${pathHash}-`
    try {
      for (const entry of readdirSync(this.previewCacheRoot)) {
        if (entry.startsWith(prefix)) {
          try { unlinkSync(join(this.previewCacheRoot, entry)) } catch { /* ignore */ }
        }
      }
    } catch {
      // Cache directory is best-effort.
    }
  }

  rootForToken(token?: string): string {
    const root = token ? join(this.root, this.auth.tokenDirectory(token)) : this.root
    for (const directory of ['', 'url', 'oneshot', 'oneshot_url']) this.ensureDir(join(root, directory))
    return root
  }

  parseExpiry(value: string | undefined): number | undefined {
    const custom = parseDuration(value)
    const duration = custom ?? this.config.value.defaultExpiryMs
    return duration && duration > 0 ? Date.now() + duration : undefined
  }

  private applyNameRules(original: string): string {
    let name = basename(original || 'file')
    if (name === '-') name = 'stdin'
    if (name === '.' || !name) name = 'file'
    if (this.config.value.handleSpaces === 'replace') name = name.replaceAll(' ', '_')
    if (this.config.value.handleSpaces === 'encode') name = name.replaceAll(' ', '%20')
    const detectedExtension = extname(name).slice(1) || this.config.value.mimeOverride.find(item => item.regex?.test(name))?.mime.split('/')[1] || this.config.value.defaultExtension
    let stem = name.slice(0, name.length - extname(name).length) || 'file'
    let extension = detectedExtension
    const random = this.config.value.randomUrl
    if (random && random.enabled !== false) {
      const value = randomName(random ?? {})
      if (random?.suffix_mode) extension = `${value}.${extension}`
      else stem = value
    }
    if (random?.no_extension) extension = ''
    return extension ? `${stem}.${extension}` : stem
  }

  private metadataPath(root: string, fileName: string) { return join(root, '.rpmeta', `${fileName.replaceAll('/', '_')}.json`) }

  writeMetadata(root: string, storedName: string, metadata: UploadMetadata) {
    if (!metadata.keep_file_name && !metadata.uploader.trim() && !metadata.source.trim() && !metadata.password_salt?.trim()) return
    this.ensureDir(join(root, '.rpmeta'))
    const body = {
      display_name: metadata.keep_file_name && metadata.original_name.trim() ? metadata.original_name.trim() : undefined,
      uploader: metadata.uploader.trim() || undefined,
      source: metadata.source.trim() || undefined,
      password_salt: metadata.password_salt && /^[A-Za-z0-9_-]{22}$/.test(metadata.password_salt) ? metadata.password_salt : undefined,
    }
    writeFileSync(this.metadataPath(root, storedName), JSON.stringify(body))
  }

  private parseMetadataJson(value: string) {
    const metadata = JSON.parse(value)
    if (metadata && metadata.password_salt == null && typeof metadata.passwordSalt === 'string') {
      metadata.password_salt = metadata.passwordSalt
    }
    return metadata
  }

  readMetadata(root: string, name: string): any | undefined {
    const candidates = [name, stripExpiry(name)]
    for (const candidate of candidates) {
      try { return this.parseMetadataJson(readFileSync(this.metadataPath(root, candidate), 'utf8')) } catch { /* try the next compatible sidecar name */ }
    }
    try {
      const prefix = `${stripExpiry(name)}.`
      const sidecar = readdirSync(join(root, '.rpmeta')).find(entry => entry.startsWith(prefix) && entry.endsWith('.json'))
      if (sidecar) return this.parseMetadataJson(readFileSync(join(root, '.rpmeta', sidecar), 'utf8'))
    } catch { /* metadata is optional */ }
    return undefined
  }

  private isBlacklistedName(name: string): boolean {
    const blacklist = this.config.value.mimeBlacklist
    if (!blacklist.length) return false
    return blacklist.includes(this.contentType(name)) || blacklist.includes(mimeFromName(name))
  }

  async store(type: 'file' | 'remote' | 'oneshot' | 'url' | 'oneshot_url', input: Buffer | string | { path: string }, originalName: string, expiry: number | undefined, headerName: string | undefined, metadata: UploadMetadata, token?: string): Promise<StoredFile> {
    let sanitizedHeader: string | undefined
    if (headerName !== undefined) {
      const trimmed = headerName.trim()
      if (!trimmed || trimmed.startsWith('.') || trimmed.includes('/') || trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw apiError(400, 'invalid filename')
      }
      sanitizedHeader = trimmed
    }
    const root = this.rootForToken(token)
    const directory = type === 'file' || type === 'remote' ? root : join(root, type)
    this.ensureDir(directory)
    const source = typeof input === 'object' && !Buffer.isBuffer(input) ? input.path : undefined
    let data = source == null ? Buffer.from(input as Buffer | string) : undefined
    const size = data?.length ?? statSync(source as string).size
    if (this.isBlacklistedName(originalName)) throw apiError(415, 'this file type is not permitted')
    if (size === 0) throw apiError(400, 'invalid file size')
    const limit = this.auth.fileSizeLimit()
    if (limit != null && size > limit) throw apiError(413, 'file exceeds the configured file size limit')
    if (this.config.value.maxContentLength && size > this.config.value.maxContentLength) throw apiError(413, 'payload too large')
    if ((type === 'url' || type === 'oneshot_url') && size > maxLinkBytes) throw apiError(413, 'url is too long')
    if (type === 'url' || type === 'oneshot_url') {
      const rawUrl = (data ?? readFileSync(source as string)).toString('utf8')
      const validUrl = validateRedirectTarget(rawUrl)
      if (data != null) data = Buffer.from(validUrl, 'utf8')
      else writeFileSync(source as string, validUrl, 'utf8')
    }
    if (type === 'remote' && !this.config.value.duplicateFiles && expiry == null) {
      const existing = await this.findDuplicate(data ?? (source as string), size)
      if (existing) return { fileName: stripExpiry(existing.name), storedName: existing.name, root: existing.root, path: existing.path, size }
    }
    if (this.config.value.maxUploadDirSize != null && this.directorySize(this.root) + size > this.config.value.maxUploadDirSize) throw apiError(507, 'upload directory size limit exceeded')
    let name = type === 'url' || type === 'oneshot_url' ? (sanitizedHeader || (this.config.value.randomUrl ? randomName(this.config.value.randomUrl) : type)) : this.applyNameRules(sanitizedHeader || originalName)
    if (sanitizedHeader) name = sanitizedHeader
    if (this.isBlacklistedName(name)) throw apiError(415, 'this file type is not permitted')
    const path = safeChild(directory, name)
    if (existsSync(path) && !expiry) throw apiError(409, 'file already exists')
    const storedName = expiry ? `${name}.${expiry}` : name
    const storedPath = safeChild(directory, storedName)
    if (existsSync(storedPath)) throw apiError(409, 'file already exists')
    if (source == null) writeFileSync(storedPath, data as Buffer)
    else renameSync(source, storedPath)
    this.writeMetadata(root, storedName, metadata)
    return { fileName: name, storedName, root, path: storedPath, size }
  }

  private async findDuplicate(input: Buffer | string, size: number) {
    const sameSize = this.allUploadFiles().filter(item => {
      try { return !expiryFromName(item.name) && statSync(item.path).size === size } catch { return false }
    })
    if (!sameSize.length) return undefined
    const digest = typeof input === 'string' ? await sha256File(input) : createHash('sha256').update(input).digest('hex')
    for (const item of sameSize) if (await sha256File(item.path).catch(() => undefined) === digest) return item
    return undefined
  }

  private candidateNames(directory: string, requested: string): string[] {
    const clean = basename(requested)
    if (clean !== requested) return []
    const found: string[] = []
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (entry.name === clean || stripExpiry(entry.name) === clean) {
        const expiry = expiryFromName(entry.name)
        if (!expiry || expiry > Date.now()) found.push(entry.name)
      }
    }
    return found.sort()
  }

  locate(requested: string, token?: string): LocatedFile {
    const clean = requested.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) throw apiError(404, 'file is not found or expired :(')
    const roots = token ? [this.rootForToken(token)] : [this.root]
    if (!token) {
      for (const entry of readdirSync(this.root, { withFileTypes: true })) if (entry.isDirectory() && !hiddenDirs.has(entry.name)) roots.push(join(this.root, entry.name))
    }
    const locations: Array<[string, 'file' | 'url' | 'oneshot' | 'oneshot_url']> = []
    for (const root of roots) {
      const accountRootWithoutToken = !token && root !== this.root
      const directories = accountRootWithoutToken
        ? [['', 'file'] as const]
        : [['', 'file'], ['url', 'url'], ['oneshot', 'oneshot'], ['oneshot_url', 'oneshot_url']] as const
      for (const [dir, kind] of directories) locations.push([join(root, dir), kind])
    }
    for (const [directory, kind] of locations) {
      if (!existsSync(directory)) continue
      const matches = this.candidateNames(directory, clean)
      if (matches.length === 1) {
        const root = roots.filter(candidate => directory === candidate || directory.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0] ?? this.root
        return { path: join(directory, matches[0]), root, name: matches[0], kind }
      }
    }
    throw apiError(404, 'file is not found or expired :(')
  }

  /** Returns all active stored non-oneshot file candidates matching `requested` across user roots. */
  locateFileCandidates(requested: string): LocatedFile[] {
    const clean = requested.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) return []
    const roots = [this.root]
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && !hiddenDirs.has(entry.name)) roots.push(join(this.root, entry.name))
    }
    const found: LocatedFile[] = []
    for (const root of roots) {
      if (!existsSync(root)) continue
      const matches = this.candidateNames(root, clean)
      if (matches.length === 1) {
        found.push({ path: join(root, matches[0]), root, name: matches[0], kind: 'file' })
      }
    }
    return found
  }

  resolveToken(token: string): { fileName: string; rawPath: string; uploader?: string; located: LocatedFile } {
    const clean = token.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) throw apiError(404, 'file is not found or expired :(')
    const matches: Array<{ located: LocatedFile; owner?: string }> = []
    const roots = [this.root]
    for (const entry of readdirSync(this.root, { withFileTypes: true })) if (entry.isDirectory() && !hiddenDirs.has(entry.name)) roots.push(join(this.root, entry.name))
    for (const root of roots) {
      for (const directory of [root, join(root, 'url'), join(root, 'oneshot'), join(root, 'oneshot_url')]) {
        if (!existsSync(directory)) continue
        for (const name of readdirSync(directory)) {
          if (name.startsWith('.')) continue
          if ((stripExpiry(name) === clean || stripExpiry(name).split('.')[0] === clean) && (!expiryFromName(name) || (expiryFromName(name) as number) > Date.now())) {
            const located: LocatedFile = { path: join(directory, name), root, name, kind: directory.endsWith('/url') ? 'url' : directory.endsWith('/oneshot') ? 'oneshot' : directory.endsWith('/oneshot_url') ? 'oneshot_url' : 'file' }
            const ownerToken = root === this.root ? undefined : Buffer.from(root.split('/').pop()!, 'base64url').toString()
            matches.push({ located, owner: ownerToken ? this.auth.userByToken(ownerToken)?.username : undefined })
          }
        }
      }
    }
    if (matches.length !== 1) throw apiError(404, 'file is not found or expired :(')
    const fileName = stripExpiry(matches[0].located.name)
    return { fileName, rawPath: this.publicPath(fileName), uploader: matches[0].owner, located: matches[0].located }
  }

  publicPath(fileName: string) {
    const dot = fileName.indexOf('.')
    return dot < 0 ? `/${fileName}/file` : `/${fileName.slice(0, dot)}/file.${fileName.slice(dot + 1)}`
  }

  contentType(name: string): string {
    for (const matcher of this.config.value.mimeOverride) if (matcher.regex?.test(name)) return matcher.mime
    return mimeFromName(name)
  }

  remove(located: LocatedFile) {
    try { unlinkSync(located.path) } catch { throw apiError(404, 'file is not found or expired :(') }
    this.purgePreviewCacheForPath(located.path)
    const sidecar = this.metadataPath(located.root, located.name)
    try { unlinkSync(sidecar) } catch { /* metadata is optional */ }
  }

  storeRootForAdminPath(filePath: string): string {
    const relativePath = relative(this.root, filePath).replaceAll('\\', '/')
    const first = relativePath.split('/')[0]
    const isRootStore = first === relativePath || ['url', 'oneshot', 'oneshot_url'].includes(first)
    return isRootStore ? this.root : join(this.root, first)
  }

  removeAdminFile(filePath: string): number {
    let size = 0
    try {
      const stat = statSync(filePath)
      if (!stat.isFile()) return 0
      size = stat.size
      unlinkSync(filePath)
    } catch {
      return 0
    }
    this.purgePreviewCacheForPath(filePath)
    const storeRoot = this.storeRootForAdminPath(filePath)
    try { unlinkSync(this.metadataPath(storeRoot, basename(filePath))) } catch { /* metadata is optional */ }
    return size
  }

  expiresAt(name: string) { return expiryFromName(name) }
  metadataFor(located: LocatedFile) { return this.readMetadata(located.root, located.name) }
  fileStat(located: LocatedFile) { return statSync(located.path) }
  read(located: LocatedFile) { return readFileSync(located.path) }
  renameForOneshot(located: LocatedFile) { renameSync(located.path, `${located.path}.consumed`) }
  restoreOneshot(located: LocatedFile) { renameSync(`${located.path}.consumed`, located.path) }
  listFiles(root: string) {
    const rows: any[] = []
    const metaDir = join(root, '.rpmeta')
    let metaFiles: Set<string> | undefined
    let metaFileList: string[] | undefined
    try {
      metaFileList = readdirSync(metaDir)
      metaFiles = new Set(metaFileList)
    } catch {
      metaFiles = undefined
    }
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue
      const expiry = expiryFromName(entry.name)
      if (expiry && expiry <= Date.now()) continue
      let stat: ReturnType<typeof statSync>
      try { stat = statSync(join(root, entry.name)) } catch { continue }
      const fileName = stripExpiry(entry.name)
      let meta: any
      if (metaFiles) {
        const direct = `${entry.name.replaceAll('/', '_')}.json`
        const stripped = `${fileName.replaceAll('/', '_')}.json`
        const sidecarName = metaFiles.has(direct)
          ? direct
          : metaFiles.has(stripped)
            ? stripped
            : metaFileList?.find(item => item.startsWith(`${fileName}.`) && item.endsWith('.json'))
        if (sidecarName) {
          try { meta = this.parseMetadataJson(readFileSync(join(metaDir, sidecarName), 'utf8')) } catch { /* metadata is optional */ }
        }
      }
      const displayName = meta?.display_name ?? null
      const displayMime = displayName ? this.contentType(displayName) : 'application/octet-stream'
      const mimeType = displayMime !== 'application/octet-stream' ? displayMime : this.contentType(fileName)
      rows.push({
        file_name: fileName,
        file_size: stat.size,
        creation_date_utc: utcSeconds(stat.birthtimeMs),
        expires_at_utc: expiry ? utcSeconds(expiry) : null,
        display_name: displayName,
        source: meta?.source ?? null,
        mime_type: mimeType,
        password_salt: meta?.password_salt ?? meta?.passwordSalt ?? null,
      })
    }
    return rows
  }

  metadataForPath(path: string, root: string, requested: string) { return this.readMetadata(root, basename(path)) ?? this.readMetadata(root, requested) }
  private directorySize(path: string): number {
    if (!existsSync(path)) return 0
    return readdirSync(path, { withFileTypes: true }).reduce((total, entry) => {
      const child = join(path, entry.name)
      // In-flight temp and preview cache files are not user uploads.
      if (entry.isDirectory()) return entry.name === tempDirName || entry.name === previewCacheDirName ? total : total + this.directorySize(child)
      try { return total + statSync(child).size } catch { return total }
    }, 0)
  }

  cleanupExpired() {
    for (const item of this.allUploadFiles()) {
      const expiry = expiryFromName(item.name)
      if (!expiry || expiry > Date.now()) continue
      try { unlinkSync(item.path) } catch { continue }
      this.purgePreviewCacheForPath(item.path)
      try { unlinkSync(this.metadataPath(item.root, item.name)) } catch { /* metadata is optional */ }
    }
  }

  allUploadFiles() {
    const roots = [this.root, ...readdirSync(this.root, { withFileTypes: true }).filter(entry => entry.isDirectory() && !hiddenDirs.has(entry.name)).map(entry => join(this.root, entry.name))]
    return roots.flatMap(root => [root, join(root, 'oneshot'), join(root, 'url'), join(root, 'oneshot_url')]).flatMap(directory => {
      if (!existsSync(directory)) return []
      const root = roots.filter(candidate => directory === candidate || directory.startsWith(`${candidate}/`)).sort((a, b) => b.length - a.length)[0] ?? this.root
      return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.startsWith('.')).map(entry => ({ path: join(directory, entry.name), root, name: entry.name }))
    })
  }

  /** Load the pinned filenames for a user's upload token (persisted per-user). */
  readPins(token: string | undefined): string[] {
    const pinsFile = join(this.rootForToken(token), '.pins.json')
    try {
      const parsed = JSON.parse(readFileSync(pinsFile, 'utf8'))
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []
    } catch {
      return []
    }
  }

  /** Persist a user's pinned filenames. */
  writePins(token: string | undefined, pins: string[]) {
    const pinsFile = join(this.rootForToken(token), '.pins.json')
    writeFileSync(pinsFile, JSON.stringify(Array.from(new Set(pins)).filter((value): value is string => typeof value === 'string' && value.trim() !== '')), 'utf8')
  }
}
