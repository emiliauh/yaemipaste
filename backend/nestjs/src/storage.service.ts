import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { createHash, randomBytes, randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { AuthService } from './auth.service.js'
import { ConfigService, type RandomUrlConfig } from './config.service.js'
import { DatabaseService } from './database.service.js'
import { apiError } from './errors.js'
import { SettingsService } from './settings.service.js'
import { validateRedirectTarget } from './safe-http.js'
import { sha256File, tempDirName } from './temp-files.js'
import { backfillUploadsFromDisk } from './uploads-backfill.js'

export type UploadKind = 'file' | 'url' | 'oneshot' | 'oneshot_url'
export type UploadMetadata = { keep_file_name: boolean; original_name: string; uploader: string; source: string; password_salt?: string }
export type LocatedFile = { path: string; root: string; name: string; storageKey: string; kind: UploadKind; id: number; userId: number | null; ownerScope: string; fileName: string; displayName: string | null; uploader: string | null; source: string | null; passwordSalt: string | null; sizeBytes: number; mimeType: string; createdAt: number; expiresAt: number | null }
export type StoredFile = { fileName: string; storedName: string; storageKey: string; root: string; path: string; size: number }

export const previewCacheDirName = '.rpcache'
export const maxLinkBytes = 64 * 1024

function parseDuration(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i)
  if (!match) return undefined
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2].toLowerCase() as 'ms' | 's' | 'm' | 'h' | 'd']
  return Number(match[1]) * unit
}

function utcSeconds(value: number): string {
  return new Date(Math.floor(value / 1000) * 1000).toISOString()
}

function expiryFromName(name: string): number | undefined {
  const value = name.slice(name.lastIndexOf('.') + 1)
  return /^\d{10,}$/.test(value) ? Number(value) : undefined
}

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
  const ext = extname(stripExpiry(name)).toLowerCase()
  const values: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.svg': 'image/svg+xml', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg',
    '.pdf': 'application/pdf', '.json': 'application/json', '.html': 'text/html', '.htm': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.txt': 'text/plain', '.md': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv', '.xml': 'text/xml',
  }
  return values[ext] ?? 'application/octet-stream'
}

export interface AdminUploadsQuery {
  page?: number
  pageSize?: number
  q?: string
  owner?: string
  kind?: string
}

@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name)
  private readonly root: string
  private readonly ensuredDirs = new Set<string>()
  private readonly consumedExpiries = new Map<string, number | null>()
  private cleanupTimer?: ReturnType<typeof setInterval>

  constructor(
    private readonly config: ConfigService,
    private readonly auth: AuthService,
    private readonly settings: SettingsService,
    private readonly db: DatabaseService,
  ) {
    this.root = resolve(config.value.uploadPath)
    this.ensureDir(this.root)
    this.ensureDir(this.previewCacheRoot)
    for (const directory of ['', 'url', 'oneshot', 'oneshot_url']) this.ensureDir(join(this.root, directory))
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
    const backfill = backfillUploadsFromDisk(this.db, this.root, name => this.contentType(name))
    if (backfill.inserted > 0 || backfill.orphanedSidecars > 0 || backfill.pinsImported > 0) {
      this.logger.log(
        `Uploads backfill: inserted=${backfill.inserted}, skipped=${backfill.skippedExisting}, orphaned_sidecars=${backfill.orphanedSidecars}, pins_imported=${backfill.pinsImported}`,
      )
    }
    if (this.config.value.cleanupEnabled) {
      this.cleanupExpired()
      this.cleanupTimer = setInterval(() => this.cleanupExpired(), this.config.value.cleanupIntervalMs)
      this.cleanupTimer.unref?.()
    }
  }

  onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
  }

  remainingQuota(): number | undefined {
    const quota = this.config.value.maxUploadDirSize
    return quota == null ? undefined : quota - this.totalStoredBytes()
  }

  totalStoredBytes(): number {
    const row = this.db.get<{ total: number }>('SELECT COALESCE(SUM(size_bytes), 0) AS total FROM uploads')
    return Number(row?.total ?? 0)
  }

  resolveAdminPath(value: string, allowDotfiles = true): string {
    const clean = value.replaceAll('\\', '/')
    const candidate = resolve(this.root, clean)
    const rel = relative(this.root, candidate)
    const first = rel.split('/')[0]
    if (rel.startsWith('..') || first === tempDirName || first === previewCacheDirName) {
      throw apiError(400, 'invalid upload path')
    }
    if (!allowDotfiles && rel.split('/').some(segment => segment.startsWith('.'))) {
      throw apiError(404, 'File not found')
    }
    if (existsSync(candidate)) {
      const target = realpathSync(candidate)
      if (relative(realpathSync(this.root), target).startsWith('..')) throw apiError(400, 'invalid upload path')
    }
    return candidate
  }

  canonicalPathFor(filePath: string): string {
    return relative(this.root, resolve(filePath)).replaceAll('\\', '/')
  }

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

  private legacyMetadataPath(root: string, fileName: string) {
    return join(root, '.rpmeta', `${fileName.replaceAll('/', '_')}.json`)
  }

  private isBlacklistedName(name: string): boolean {
    const blacklist = this.config.value.mimeBlacklist
    if (!blacklist.length) return false
    return blacklist.includes(this.contentType(name)) || blacklist.includes(mimeFromName(name))
  }

  private rowToLocated(row: any): LocatedFile {
    const storageKey = String(row.storage_key)
    const fullPath = resolve(this.root, storageKey)
    const storeRoot = this.storeRootForAdminPath(fullPath)
    return {
      id: Number(row.id),
      userId: row.user_id == null ? null : Number(row.user_id),
      ownerScope: String(row.owner_scope),
      fileName: String(row.file_name),
      storageKey,
      path: fullPath,
      root: storeRoot,
      name: basename(storageKey),
      kind: row.kind as UploadKind,
      displayName: row.display_name ?? null,
      uploader: row.uploader ?? null,
      source: row.source ?? null,
      passwordSalt: row.password_salt ?? null,
      sizeBytes: Number(row.size_bytes),
      mimeType: String(row.mime_type),
      createdAt: Number(row.created_at),
      expiresAt: row.expires_at == null ? null : Number(row.expires_at),
    }
  }

  private isLiveFile(located: LocatedFile): boolean {
    if (located.expiresAt != null && located.expiresAt <= Date.now()) return false
    return existsSync(located.path)
  }

  async store(
    type: 'file' | 'remote' | 'oneshot' | 'url' | 'oneshot_url',
    input: Buffer | string | { path: string },
    originalName: string,
    expiry: number | undefined,
    headerName: string | undefined,
    metadata: UploadMetadata,
    token?: string,
  ): Promise<StoredFile> {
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
    const kind: UploadKind = type === 'remote' ? 'file' : type
    const source = typeof input === 'object' && !Buffer.isBuffer(input) ? input.path : undefined
    let data = source == null ? Buffer.from(input as Buffer | string) : undefined
    const size = data?.length ?? statSync(source as string).size
    if (this.isBlacklistedName(originalName)) throw apiError(415, 'this file type is not permitted')
    if (size === 0) throw apiError(400, 'invalid file size')
    const limit = this.settings.fileSizeLimit()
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
      if (existing) {
        return {
          fileName: existing.fileName,
          storedName: existing.name,
          storageKey: existing.storageKey,
          root: existing.root,
          path: existing.path,
          size: existing.sizeBytes,
        }
      }
    }
    if (this.config.value.maxUploadDirSize != null && this.totalStoredBytes() + size > this.config.value.maxUploadDirSize) {
      throw apiError(507, 'upload directory size limit exceeded')
    }
    let name = type === 'url' || type === 'oneshot_url'
      ? (sanitizedHeader || (this.config.value.randomUrl ? randomName(this.config.value.randomUrl) : type))
      : this.applyNameRules(sanitizedHeader || originalName)
    if (sanitizedHeader) name = sanitizedHeader
    if (this.isBlacklistedName(name)) throw apiError(415, 'this file type is not permitted')

    const { userId, ownerScope } = this.auth.ownerScopeForToken(token)
    const cleanPath = safeChild(directory, name)
    let storedPath = cleanPath
    let storedName = name
    const existingRow = this.db.get(
      'SELECT * FROM uploads WHERE storage_key=? LIMIT 1',
      [relative(this.root, cleanPath).replaceAll('\\', '/')],
    )
    if (existingRow) {
      const existingLocated = this.rowToLocated(existingRow)
      if (existingLocated.expiresAt != null && existingLocated.expiresAt <= Date.now()) {
        this.remove(existingLocated)
      } else if (!expiry) {
        throw apiError(409, 'file already exists')
      } else {
        storedName = `${name}.${expiry}`
        storedPath = safeChild(directory, storedName)
      }
    } else if (existsSync(cleanPath)) {
      if (!expiry) throw apiError(409, 'file already exists')
      storedName = `${name}.${expiry}`
      storedPath = safeChild(directory, storedName)
    }
    if (existsSync(storedPath)) throw apiError(409, 'file already exists')

    if (source == null) writeFileSync(storedPath, data as Buffer)
    else renameSync(source, storedPath)

    const storageKey = relative(this.root, storedPath).replaceAll('\\', '/')
    const displayName = metadata.keep_file_name && metadata.original_name.trim() ? metadata.original_name.trim() : null
    const uploader = metadata.uploader.trim() || null
    const uploadSource = metadata.source.trim() || null
    const passwordSalt = metadata.password_salt && /^[A-Za-z0-9_-]{22}$/.test(metadata.password_salt)
      ? metadata.password_salt
      : null
    const displayMime = displayName ? this.contentType(displayName) : 'application/octet-stream'
    const mimeType = displayMime !== 'application/octet-stream' ? displayMime : this.contentType(name)
    const nowMs = Date.now()

    try {
      this.db.run(
        `INSERT INTO uploads (
          user_id, owner_scope, file_name, storage_key, kind,
          size_bytes, mime_type, display_name, uploader, source,
          password_salt, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, ownerScope, name, storageKey, kind, size, mimeType, displayName, uploader, uploadSource, passwordSalt, nowMs, expiry ?? null],
      )
    } catch (error) {
      try { unlinkSync(storedPath) } catch { /* ignore */ }
      throw error
    }

    return { fileName: name, storedName, storageKey, root, path: storedPath, size }
  }

  private async findDuplicate(input: Buffer | string, size: number): Promise<LocatedFile | undefined> {
    const candidates = this.db.query(
      'SELECT * FROM uploads WHERE expires_at IS NULL AND size_bytes = ?',
      [size],
    ).map(row => this.rowToLocated(row)).filter(item => this.isLiveFile(item))
    if (!candidates.length) return undefined
    const digest = typeof input === 'string' ? await sha256File(input) : createHash('sha256').update(input).digest('hex')
    for (const item of candidates) {
      if (await sha256File(item.path).catch(() => undefined) === digest) return item
    }
    return undefined
  }

  locate(requested: string, token?: string): LocatedFile {
    const clean = requested.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) {
      throw apiError(404, 'file is not found or expired :(')
    }
    const nowMs = Date.now()
    if (token) {
      const { ownerScope } = this.auth.ownerScopeForToken(token)
      const rows = this.db.query(
        `SELECT * FROM uploads
         WHERE owner_scope = ? AND file_name = ? AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY CASE kind WHEN 'file' THEN 0 WHEN 'url' THEN 1 WHEN 'oneshot' THEN 2 ELSE 3 END, id ASC`,
        [ownerScope, clean, nowMs],
      )
      const live = rows.map(row => this.rowToLocated(row)).filter(item => this.isLiveFile(item))
      if (live.length === 1) return live[0]
      if (live.length > 1) {
        const byKind = new Map<UploadKind, LocatedFile[]>()
        for (const item of live) {
          const group = byKind.get(item.kind) ?? []
          group.push(item)
          byKind.set(item.kind, group)
        }
        for (const kind of ['file', 'url', 'oneshot', 'oneshot_url'] as const) {
          const group = byKind.get(kind)
          if (group?.length === 1) return group[0]
        }
      }
      throw apiError(404, 'file is not found or expired :(')
    }

    const rows = this.db.query(
      `SELECT * FROM uploads
       WHERE file_name = ? AND (expires_at IS NULL OR expires_at > ?)
         AND (owner_scope = 'anon' OR kind = 'file')
       ORDER BY CASE owner_scope WHEN 'anon' THEN 0 ELSE 1 END,
                CASE kind WHEN 'file' THEN 0 WHEN 'url' THEN 1 WHEN 'oneshot' THEN 2 ELSE 3 END,
                id ASC`,
      [clean, nowMs],
    ).map(row => this.rowToLocated(row)).filter(item => this.isLiveFile(item))

    const anonMatches = rows.filter(item => item.ownerScope === 'anon')
    for (const kind of ['file', 'url', 'oneshot', 'oneshot_url'] as const) {
      const group = anonMatches.filter(item => item.kind === kind)
      if (group.length === 1) return group[0]
    }
    const userFileMatches = rows.filter(item => item.ownerScope !== 'anon' && item.kind === 'file')
    if (userFileMatches.length === 1) return userFileMatches[0]
    throw apiError(404, 'file is not found or expired :(')
  }

  locateFileCandidates(requested: string): LocatedFile[] {
    const clean = requested.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) return []
    const rows = this.db.query(
      "SELECT * FROM uploads WHERE kind = 'file' AND file_name = ? AND (expires_at IS NULL OR expires_at > ?)",
      [clean, Date.now()],
    )
    return rows.map(row => this.rowToLocated(row)).filter(item => this.isLiveFile(item))
  }

  resolveToken(token: string): { fileName: string; rawPath: string; uploader?: string; located: LocatedFile } {
    const clean = token.replace(/^\/+/, '')
    if (!clean || clean.includes('/') || clean.includes('\\') || clean.startsWith('.')) {
      throw apiError(404, 'file is not found or expired :(')
    }
    const rows = this.db.query(
      `SELECT u.*, usr.username AS owner_username
       FROM uploads u
       LEFT JOIN users usr ON usr.id = u.user_id
       WHERE (u.file_name = ? OR u.file_name LIKE ?)
         AND (u.expires_at IS NULL OR u.expires_at > ?)`,
      [clean, `${clean}.%`, Date.now()],
    )
    const matches = rows
      .filter(row => {
        const fn = String(row.file_name)
        return fn === clean || fn.split('.')[0] === clean
      })
      .map(row => ({ located: this.rowToLocated(row), owner: row.owner_username ?? undefined }))
      .filter(entry => this.isLiveFile(entry.located))

    if (matches.length !== 1) throw apiError(404, 'file is not found or expired :(')
    return {
      fileName: matches[0].located.fileName,
      rawPath: this.publicPath(matches[0].located.fileName),
      uploader: matches[0].owner,
      located: matches[0].located,
    }
  }

  publicPath(fileName: string) {
    const dot = fileName.indexOf('.')
    return dot < 0 ? `/${fileName}/file` : `/${fileName.slice(0, dot)}/file.${fileName.slice(dot + 1)}`
  }

  contentType(name: string): string {
    for (const matcher of this.config.value.mimeOverride) {
      if (matcher.regex?.test(name)) return matcher.mime
    }
    return mimeFromName(name)
  }

  remove(located: LocatedFile) {
    try { unlinkSync(located.path) } catch { throw apiError(404, 'file is not found or expired :(') }
    this.purgePreviewCacheForPath(located.path)
    try { unlinkSync(this.legacyMetadataPath(located.root, located.name)) } catch { /* optional */ }
    this.db.run('DELETE FROM uploads WHERE storage_key = ?', [located.storageKey])
  }

  storeRootForAdminPath(filePath: string): string {
    const relativePath = relative(this.root, filePath).replaceAll('\\', '/')
    const first = relativePath.split('/')[0]
    const isRootStore = first === relativePath || ['url', 'oneshot', 'oneshot_url'].includes(first)
    return isRootStore ? this.root : join(this.root, first)
  }

  removeAdminFile(filePath: string): number {
    const storageKey = this.canonicalPathFor(filePath)
    let size = 0
    try {
      const stat = statSync(filePath)
      if (!stat.isFile()) return 0
      size = stat.size
      unlinkSync(filePath)
    } catch {
      this.db.run('DELETE FROM uploads WHERE storage_key = ?', [storageKey])
      return 0
    }
    this.purgePreviewCacheForPath(filePath)
    const storeRoot = this.storeRootForAdminPath(filePath)
    try { unlinkSync(this.legacyMetadataPath(storeRoot, basename(filePath))) } catch { /* optional */ }
    this.db.run('DELETE FROM uploads WHERE storage_key = ?', [storageKey])
    return size
  }

  findUploadByPath(filePath: string): LocatedFile | undefined {
    const storageKey = this.canonicalPathFor(filePath)
    const row = this.db.get('SELECT * FROM uploads WHERE storage_key = ? LIMIT 1', [storageKey])
    return row ? this.rowToLocated(row) : undefined
  }

  expiresAt(locatedOrName: LocatedFile | string) {
    if (typeof locatedOrName === 'string') return expiryFromName(locatedOrName)
    return locatedOrName.expiresAt ?? undefined
  }

  metadataFor(located: LocatedFile) {
    return {
      display_name: located.displayName ?? undefined,
      uploader: located.uploader ?? undefined,
      source: located.source ?? undefined,
      password_salt: located.passwordSalt ?? undefined,
    }
  }

  fileStat(located: LocatedFile) { return statSync(located.path) }
  read(located: LocatedFile) { return readFileSync(located.path) }

  renameForOneshot(located: LocatedFile) {
    this.consumedExpiries.set(located.storageKey, located.expiresAt)
    renameSync(located.path, `${located.path}.consumed`)
    this.db.run('UPDATE uploads SET expires_at = 0 WHERE storage_key = ?', [located.storageKey])
  }

  restoreOneshot(located: LocatedFile) {
    const prevExpiry = this.consumedExpiries.get(located.storageKey) ?? null
    this.consumedExpiries.delete(located.storageKey)
    renameSync(`${located.path}.consumed`, located.path)
    this.db.run('UPDATE uploads SET expires_at = ? WHERE storage_key = ?', [prevExpiry, located.storageKey])
  }

  listFiles(token?: string) {
    const { ownerScope } = this.auth.ownerScopeForToken(token)
    const rows = this.db.query(
      `SELECT file_name, size_bytes, created_at, expires_at, display_name, source, mime_type, password_salt
       FROM uploads
       WHERE owner_scope = ? AND kind = 'file' AND (expires_at IS NULL OR expires_at > ?)
       ORDER BY created_at DESC, id DESC`,
      [ownerScope, Date.now()],
    )
    return rows.map(row => {
      const item: Record<string, any> = {
        file_name: row.file_name,
        file_size: Number(row.size_bytes),
        creation_date_utc: utcSeconds(Number(row.created_at)),
        mime_type: row.mime_type,
      }
      if (row.expires_at != null) item.expires_at_utc = utcSeconds(Number(row.expires_at))
      if (row.display_name) item.display_name = row.display_name
      if (row.source) item.source = row.source
      if (row.password_salt) item.password_salt = row.password_salt
      return item
    })
  }

  private mapAdminRow(row: any, nowMs: number) {
    const expiresMs = row.expires_at == null ? null : Number(row.expires_at)
    const owner = row.user_id != null ? (row.owner_username ?? null) : (row.uploader ?? null)
    const item: Record<string, any> = {
      path: row.storage_key,
      owner,
      file_name: basename(String(row.storage_key)),
      size_bytes: Number(row.size_bytes),
      created_at: Math.floor(Number(row.created_at) / 1000),
      expired: expiresMs != null && expiresMs <= nowMs,
      content_type: row.mime_type,
    }
    if (row.display_name) item.display_name = row.display_name
    if (row.uploader) item.uploader = row.uploader
    if (row.source) item.source = row.source
    if (expiresMs != null) item.expires_at = Math.floor(expiresMs / 1000)
    if (row.password_salt) item.password_salt = row.password_salt
    return item
  }

  listAdminUploads(query: AdminUploadsQuery = {}) {
    const nowMs = Date.now()
    const conditions: string[] = []
    const params: any[] = []
    const q = query.q?.trim().toLowerCase()
    if (q) {
      const like = `%${q}%`
      conditions.push("(LOWER(u.file_name) LIKE ? OR LOWER(COALESCE(u.display_name,'')) LIKE ? OR LOWER(COALESCE(usr.username, u.uploader, '')) LIKE ? OR LOWER(COALESCE(u.source,'')) LIKE ? OR LOWER(u.storage_key) LIKE ?)")
      params.push(like, like, like, like, like)
    }
    const owner = query.owner?.trim().toLowerCase()
    if (owner && owner !== 'all') {
      if (owner === '__anonymous__' || owner === 'unattributed' || owner === 'anonymous') {
        conditions.push("u.user_id IS NULL AND (u.uploader IS NULL OR LOWER(u.uploader) IN ('', 'anonymous'))")
      } else {
        conditions.push("LOWER(COALESCE(usr.username, u.uploader, '')) = ?")
        params.push(owner)
      }
    }
    const kind = query.kind?.trim().toLowerCase()
    if (kind && kind !== 'all') {
      if (kind === 'image') conditions.push("u.mime_type LIKE 'image/%'")
      else if (kind === 'video') conditions.push("u.mime_type LIKE 'video/%'")
      else if (kind === 'encrypted') conditions.push("(LOWER(u.file_name) LIKE '%.rpenc' OR LOWER(COALESCE(u.display_name,'')) LIKE '%.rpenc' OR u.password_salt IS NOT NULL)")
      else if (kind === 'text') conditions.push("(u.mime_type LIKE 'text/%' OR u.mime_type IN ('application/json','application/xml','application/javascript'))")
      else if (kind === 'expired') {
        conditions.push('u.expires_at IS NOT NULL AND u.expires_at <= ?')
        params.push(nowMs)
      } else if (kind === 'active') {
        conditions.push('(u.expires_at IS NULL OR u.expires_at > ?)')
        params.push(nowMs)
      }
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    if (query.page != null || query.pageSize != null) {
      const pageSize = Math.min(200, Math.max(1, query.pageSize ?? 15))
      const page = Math.max(1, query.page ?? 1)
      const total = Number(
        this.db.get<{ count: number }>(
          `SELECT COUNT(*) AS count FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id ${where}`,
          params,
        )?.count ?? 0,
      )
      const offset = (page - 1) * pageSize
      const rows = this.db.query(
        `SELECT u.*, usr.username AS owner_username
         FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id
         ${where}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT ? OFFSET ?`,
        [...params, pageSize, offset],
      )
      const owners = this.db.query<{ owner: string }>(
        `SELECT DISTINCT COALESCE(usr.username, u.uploader) AS owner
         FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id
         WHERE COALESCE(usr.username, u.uploader) IS NOT NULL AND COALESCE(usr.username, u.uploader) != ''
         ORDER BY owner`,
      ).map(r => r.owner)
      return {
        items: rows.map(row => this.mapAdminRow(row, nowMs)),
        total,
        owners,
        page,
        page_size: pageSize,
      }
    }

    const rows = this.db.query(
      `SELECT u.*, usr.username AS owner_username
       FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id
       ${where}
       ORDER BY u.created_at DESC, u.id DESC`,
      params,
    )
    return rows.map(row => this.mapAdminRow(row, nowMs))
  }

  uploadsByUsername(username: string) {
    const nowMs = Date.now()
    const clean = username.trim().toLowerCase()
    const rows = this.db.query(
      `SELECT u.*, usr.username AS owner_username
       FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id
       WHERE LOWER(COALESCE(usr.username, u.uploader, '')) = ?
       ORDER BY u.created_at DESC, u.id DESC`,
      [clean],
    )
    return rows.map(row => this.mapAdminRow(row, nowMs))
  }

  adminUploadStats() {
    const row = this.db.get<{ upload_count: number; total_bytes: number }>(
      'SELECT COUNT(*) AS upload_count, COALESCE(SUM(size_bytes), 0) AS total_bytes FROM uploads',
    )
    return {
      upload_count: Number(row?.upload_count ?? 0),
      total_disk_usage_bytes: Number(row?.total_bytes ?? 0),
    }
  }

  recentAdminUploads(limit = 10) {
    const nowMs = Date.now()
    const rows = this.db.query(
      `SELECT u.*, usr.username AS owner_username
       FROM uploads u LEFT JOIN users usr ON usr.id = u.user_id
       ORDER BY u.created_at DESC, u.id DESC
       LIMIT ?`,
      [limit],
    )
    return rows.map(row => this.mapAdminRow(row, nowMs))
  }

  userUploadStatsMap(): Map<number, { count: number; bytes: number }> {
    const rows = this.db.query<{ user_id: number; count: number; bytes: number }>(
      'SELECT user_id, COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes FROM uploads WHERE user_id IS NOT NULL GROUP BY user_id',
    )
    const map = new Map<number, { count: number; bytes: number }>()
    for (const row of rows) {
      map.set(Number(row.user_id), { count: Number(row.count), bytes: Number(row.bytes) })
    }
    return map
  }

  purgeExpiredAdmin(): { deleted: number; bytes_removed: number } {
    const expiredRows = this.db.query(
      'SELECT * FROM uploads WHERE expires_at IS NOT NULL AND expires_at <= ?',
      [Date.now()],
    ).map(row => this.rowToLocated(row))
    let deleted = 0
    let bytes = 0
    for (const located of expiredRows) {
      bytes += located.sizeBytes
      const removed = this.removeAdminFile(located.path)
      if (removed > 0 || !existsSync(located.path)) deleted += 1
    }
    return { deleted, bytes_removed: bytes }
  }

  cleanupExpired() {
    const expiredRows = this.db.query(
      'SELECT * FROM uploads WHERE expires_at IS NOT NULL AND expires_at <= ?',
      [Date.now()],
    ).map(row => this.rowToLocated(row))
    for (const item of expiredRows) {
      try { unlinkSync(item.path) } catch { /* may already be consumed/deleted */ }
      try { unlinkSync(`${item.path}.consumed`) } catch { /* optional */ }
      this.purgePreviewCacheForPath(item.path)
      try { unlinkSync(this.legacyMetadataPath(item.root, item.name)) } catch { /* optional */ }
      this.db.run('DELETE FROM uploads WHERE id = ?', [item.id])
    }
  }

  allUploadFiles() {
    return this.db.query('SELECT * FROM uploads').map(row => {
      const located = this.rowToLocated(row)
      return { path: located.path, root: located.root, name: located.name }
    })
  }

  readPins(token: string | undefined): string[] {
    if (!token) return []
    const user = this.auth.userByToken(token)
    if (user) {
      const row = this.db.get<{ pins: string | null }>('SELECT pins FROM users WHERE id=?', [user.id])
      if (!row?.pins) return []
      try {
        const parsed = JSON.parse(row.pins)
        return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []
      } catch {
        return []
      }
    }
    const pinsFile = join(this.rootForToken(token), '.pins.json')
    try {
      const parsed = JSON.parse(readFileSync(pinsFile, 'utf8'))
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []
    } catch {
      return []
    }
  }

  writePins(token: string | undefined, pins: string[]) {
    const clean = Array.from(new Set(pins)).filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    if (!token) return
    const user = this.auth.userByToken(token)
    if (user) {
      this.db.run('UPDATE users SET pins=? WHERE id=?', [JSON.stringify(clean), user.id])
      return
    }
    const pinsFile = join(this.rootForToken(token), '.pins.json')
    writeFileSync(pinsFile, JSON.stringify(clean), 'utf8')
  }
}
