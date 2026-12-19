import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { DatabaseService } from './database.service.js'

const HIDDEN_DIRS = new Set(['.rpmeta', '.rpcache', '.rptmp', 'url', 'oneshot', 'oneshot_url'])
const UPLOAD_SUBDIRS = [
  ['', 'file'],
  ['url', 'url'],
  ['oneshot', 'oneshot'],
  ['oneshot_url', 'oneshot_url'],
] as const

export interface BackfillResult {
  inserted: number
  skippedExisting: number
  orphanedSidecars: number
  pinsImported: number
}

function expiryFromName(name: string): number | null {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return null
  const tail = name.slice(dot + 1)
  return /^\d{10,}$/.test(tail) ? Number(tail) : null
}

function stripExpiry(name: string): string {
  const expiry = expiryFromName(name)
  return expiry != null ? name.slice(0, name.lastIndexOf('.')) : name
}

function parseMetadataJson(raw: string): Record<string, any> | undefined {
  const metadata = JSON.parse(raw)
  if (metadata && metadata.password_salt == null && typeof metadata.passwordSalt === 'string') {
    metadata.password_salt = metadata.passwordSalt
  }
  return metadata && typeof metadata === 'object' ? metadata : undefined
}

function readSidecarMap(storeRoot: string): { byName: Map<string, string>; entries: string[] } {
  const metaDir = join(storeRoot, '.rpmeta')
  const byName = new Map<string, string>()
  let entries: string[] = []
  if (!existsSync(metaDir)) return { byName, entries }
  try {
    entries = readdirSync(metaDir).filter(entry => entry.endsWith('.json'))
    for (const entry of entries) {
      byName.set(entry, join(metaDir, entry))
    }
  } catch {
    return { byName: new Map(), entries: [] }
  }
  return { byName, entries }
}

function matchSidecar(
  sidecars: { byName: Map<string, string>; entries: string[] },
  storedName: string,
  fileName: string,
): { entryName: string; path: string } | undefined {
  const direct = `${storedName.replaceAll('/', '_')}.json`
  const directPath = sidecars.byName.get(direct)
  if (directPath) return { entryName: direct, path: directPath }

  const stripped = `${fileName.replaceAll('/', '_')}.json`
  const strippedPath = sidecars.byName.get(stripped)
  if (strippedPath) return { entryName: stripped, path: strippedPath }

  const prefix = `${fileName}.`
  const found = sidecars.entries.find(entry => entry.startsWith(prefix) && entry.endsWith('.json'))
  if (found) {
    const foundPath = sidecars.byName.get(found)
    if (foundPath) return { entryName: found, path: foundPath }
  }
  return undefined
}

function safeTokenDirHash(rawDirName: string): string {
  try {
    const decoded = Buffer.from(rawDirName, 'base64url').toString('utf8')
    return createHash('sha256').update(decoded).digest('hex').slice(0, 24)
  } catch {
    return createHash('sha256').update(rawDirName).digest('hex').slice(0, 24)
  }
}

/**
 * Pure read-only filesystem scanner that backfills the `uploads` table and
 * `users.pins` from legacy disk storage, `.rpmeta/*.json`, `.pins.json`, and
 * expiry filename suffixes. Never writes to, renames, or deletes anything in
 * `uploadRoot`.
 */
export function backfillUploadsFromDisk(
  db: DatabaseService,
  uploadRoot: string,
  contentTypeFn: (name: string) => string,
): BackfillResult {
  const root = resolve(uploadRoot)
  if (!existsSync(root)) {
    return { inserted: 0, skippedExisting: 0, orphanedSidecars: 0, pinsImported: 0 }
  }

  const users = db.query<{ id: number; token: string; pins: string | null }>(
    'SELECT id, token, pins FROM users',
  )
  const usersByTokenDir = new Map<string, { id: number; pins: string | null }>()
  for (const user of users) {
    usersByTokenDir.set(Buffer.from(user.token).toString('base64url'), { id: Number(user.id), pins: user.pins })
  }

  const stores: Array<{ dir: string; userId: number | null; ownerScope: string; existingPins: string | null }> = [
    { dir: root, userId: null, ownerScope: 'anon', existingPins: '__skip__' },
  ]
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || HIDDEN_DIRS.has(entry.name)) continue
    const user = usersByTokenDir.get(entry.name)
    stores.push({
      dir: join(root, entry.name),
      userId: user ? user.id : null,
      ownerScope: user ? `user:${user.id}` : `token:${safeTokenDirHash(entry.name)}`,
      existingPins: user ? user.pins : '__skip__',
    })
  }

  let inserted = 0
  let skippedExisting = 0
  let orphanedSidecars = 0
  let pinsImported = 0

  const insertUpload = db.db.prepare(`
    INSERT OR IGNORE INTO uploads (
      user_id, owner_scope, file_name, storage_key, kind,
      size_bytes, mime_type, display_name, uploader, source,
      password_salt, created_at, expires_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const updatePins = db.db.prepare('UPDATE users SET pins = ? WHERE id = ? AND pins IS NULL')

  db.db.exec('BEGIN IMMEDIATE')
  try {
    for (const store of stores) {
      const sidecars = readSidecarMap(store.dir)
      const matchedSidecars = new Set<string>()

      if (store.userId != null && store.existingPins == null) {
        const pinsPath = join(store.dir, '.pins.json')
        if (existsSync(pinsPath)) {
          try {
            const parsed = JSON.parse(readFileSync(pinsPath, 'utf8'))
            if (Array.isArray(parsed)) {
              const cleanPins = Array.from(new Set(
                parsed.filter((item): item is string => typeof item === 'string' && item.trim() !== ''),
              ))
              const result = updatePins.run(JSON.stringify(cleanPins), store.userId)
              if (Number(result.changes ?? 0) > 0) pinsImported += 1
            }
          } catch {
            // Leave users.pins unset if legacy file is malformed.
          }
        }
      }

      for (const [subDir, kind] of UPLOAD_SUBDIRS) {
        const dirPath = subDir ? join(store.dir, subDir) : store.dir
        if (!existsSync(dirPath)) continue
        for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
          if (!entry.isFile() || entry.name.startsWith('.') || entry.name.endsWith('.consumed')) continue
          const filePath = join(dirPath, entry.name)
          let stat
          try {
            stat = statSync(filePath)
          } catch {
            continue
          }
          const fileName = stripExpiry(entry.name)
          const expiresAt = expiryFromName(entry.name)
          const matched = matchSidecar(sidecars, entry.name, fileName)
          let meta: Record<string, any> | undefined
          if (matched) {
            matchedSidecars.add(matched.entryName)
            try {
              meta = parseMetadataJson(readFileSync(matched.path, 'utf8'))
            } catch {
              meta = undefined
            }
          }
          const displayName = typeof meta?.display_name === 'string' && meta.display_name.trim()
            ? meta.display_name.trim()
            : null
          const uploader = typeof meta?.uploader === 'string' && meta.uploader.trim()
            ? meta.uploader.trim()
            : null
          const source = typeof meta?.source === 'string' && meta.source.trim()
            ? meta.source.trim()
            : null
          const passwordSalt = typeof meta?.password_salt === 'string' && /^[A-Za-z0-9_-]{22}$/.test(meta.password_salt)
            ? meta.password_salt
            : null
          const displayMime = displayName ? contentTypeFn(displayName) : 'application/octet-stream'
          const mimeType = displayMime !== 'application/octet-stream' ? displayMime : contentTypeFn(fileName)
          const storageKey = relative(root, filePath).replaceAll('\\', '/')
          const createdAt = Math.floor(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs)

          const res = insertUpload.run(
            store.userId,
            store.ownerScope,
            fileName,
            storageKey,
            kind,
            stat.size,
            mimeType,
            displayName,
            uploader,
            source,
            passwordSalt,
            createdAt,
            expiresAt,
          )
          if (Number(res.changes ?? 0) > 0) inserted += 1
          else skippedExisting += 1
        }
      }

      for (const entryName of sidecars.entries) {
        if (!matchedSidecars.has(entryName)) orphanedSidecars += 1
      }
    }

    db.db.exec('COMMIT')
  } catch (error) {
    try { db.db.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }

  return { inserted, skippedExisting, orphanedSidecars, pinsImported }
}
