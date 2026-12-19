import {
  encryptedShareUrl,
  encryptFile,
  encryptFileWithPassword,
  forgetEncryptedFile,
  getStoredEncryptedFile,
  minimumEncryptedSize,
  originFromUrl,
  passwordEncryptedShareUrl,
  publicPathFromFileName,
  rawFileNameFromPublicPath,
  rememberEncryptedFile,
  type EncryptedMetadata,
} from '../e2ee'
import { tokenNeedsFileResolution } from '../fileTokens'
import { getDemoRuntimeHooks } from '../demo/hooks'
import { uploaderIdentity } from './auth'
import {
  AUTH_API,
  FILE_RESOLVE_BASE,
  decodeFileToken,
  encodeFileToken,
  ensureResolvedFileNamesCache,
  fetchWithTimeout,
  forgetResolvedFileName,
  formatBytes,
  getPasteApiBase,
  getToken,
  handleConfirmedSessionInvalid,
  normalizeApiBase,
  publicSiteOrigin,
  readJson,
  rememberResolvedFileName,
  rememberResolvedFileNames,
  resolveAuthAssetUrl,
  responseDetail,
  runtimePublicSettings,
  safeWindowOrigin,
  tokenHeader,
} from './client'

const DEFAULT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000

export interface UploadProgress {
  phase: 'encrypting' | 'uploading' | 'processing' | 'complete'
  percent: number
}

export interface UploadResult {
  fileName: string
  url: string
}

export interface PasteFile {
  file_name: string
  file_size: number
  expires_at: string | null
  created_at: string | null
  display_name?: string | null
  source?: string | null
  mime_type?: string | null
  password_salt?: string | null
}

interface RawPasteFile {
  file_name: string
  file_size: number
  expires_at_utc?: string | null
  creation_date_utc?: string | null
  display_name?: string | null
  source?: string | null
  mime_type?: string | null
  password_salt?: string | null
}

export async function listFiles(): Promise<PasteFile[]> {
  const hadToken = !!getToken().trim()
  const configuredBase = getPasteApiBase()
  const sameOriginBase = `${publicSiteOrigin()}/api`
  const request = (base: string) => fetchWithTimeout(`${base}/list`, {
    cache: 'no-cache',
    headers: tokenHeader(),
  })
  let r: Response
  try {
    r = await request(configuredBase)
  } catch (error) {
    if (configuredBase === sameOriginBase) throw error
    r = await request(sameOriginBase)
  }
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadToken)
    throw new Error(await responseDetail(r, 'Failed to list files'))
  }
  const data = await readJson<RawPasteFile[]>(r, 'Failed to list files')
  rememberResolvedFileNames(data.map((f) => f.file_name))
  return data.map((f) => ({
    file_name: f.file_name,
    file_size: f.file_size,
    expires_at: f.expires_at_utc ?? null,
    created_at: f.creation_date_utc ?? null,
    ...(f.display_name !== undefined ? { display_name: f.display_name } : {}),
    ...(f.source !== undefined ? { source: f.source } : {}),
    ...(f.mime_type !== undefined ? { mime_type: f.mime_type } : {}),
    ...(f.password_salt !== undefined ? { password_salt: f.password_salt } : {}),
  }))
}

export async function getPins(): Promise<string[]> {
  const hadToken = !!getToken().trim()
  const configuredBase = getPasteApiBase()
  const sameOriginBase = `${publicSiteOrigin()}/api`
  const request = (base: string) => fetchWithTimeout(`${base}/pins`, { cache: 'no-cache', headers: tokenHeader() })
  let r: Response
  try {
    r = await request(configuredBase)
  } catch (error) {
    if (configuredBase === sameOriginBase) throw error
    r = await request(sameOriginBase)
  }
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadToken)
    throw new Error(await responseDetail(r, 'Failed to load pinned files'))
  }
  const data = await readJson<{ pins?: unknown }>(r, 'Failed to load pinned files')
  return Array.isArray(data.pins) ? data.pins.map(String) : []
}

export async function updatePins(pins: string[]): Promise<string[]> {
  const hadToken = !!getToken().trim()
  const configuredBase = getPasteApiBase()
  const sameOriginBase = `${publicSiteOrigin()}/api`
  const request = (base: string) => fetchWithTimeout(`${base}/pins`, {
    method: 'PUT',
    cache: 'no-store',
    headers: { ...tokenHeader(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ pins }),
  })
  let r: Response
  try {
    r = await request(configuredBase)
  } catch (error) {
    if (configuredBase === sameOriginBase) throw error
    r = await request(sameOriginBase)
  }
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadToken)
    throw new Error(await responseDetail(r, 'Failed to save pinned files'))
  }
  const data = await readJson<{ pins?: unknown }>(r, 'Failed to save pinned files')
  return Array.isArray(data.pins) ? data.pins.map(String) : []
}

export interface UploadOptions {
  expiry?: string
  encrypt?: boolean
  password?: string
  keepFileName?: boolean
  onProgress?: (progress: UploadProgress) => void
  signal?: AbortSignal
  timeoutMs?: number
}

interface UploadMeta {
  keepFileName: boolean
  originalName: string
  uploader: string
  source: string
  passwordSalt?: string
}

function extractUploadTargetFromJson(value: unknown): string | null {
  if (typeof value === 'string') {
    const normalized = value.trim()
    return normalized || null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = extractUploadTargetFromJson(item)
      if (nested) return nested
    }
    return null
  }
  if (!value || typeof value !== 'object') return null
  const payload = value as Record<string, unknown>
  const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : ''
  const message = typeof payload.message === 'string' ? payload.message.toLowerCase() : ''
  if (status === 'ok' && message.includes('api root')) {
    throw new Error('Upload endpoint returned unexpected JSON. Check your VITE_PASTE_API routing.')
  }
  const preferredKeys = [
    'url', 'file_url', 'link', 'href', 'location', 'path',
    'target', 'file', 'file_name', 'filename', 'name',
  ] as const
  for (const key of preferredKeys) {
    const nested = extractUploadTargetFromJson(payload[key])
    if (nested) return nested
  }
  for (const containerKey of ['data', 'result', 'payload']) {
    const nested = extractUploadTargetFromJson(payload[containerKey])
    if (nested) return nested
  }
  return null
}

function extractUploadTarget(responseText: string): string {
  const normalized = responseText.trim()
  if (!normalized) throw new Error('Upload endpoint returned an empty response')
  try {
    const payload = JSON.parse(normalized) as unknown
    const target = extractUploadTargetFromJson(payload)
    if (!target) {
      throw new Error('Upload endpoint returned unexpected JSON. Check your VITE_PASTE_API routing.')
    }
    return target
  } catch (error) {
    if (error instanceof Error && error.message.includes('unexpected JSON')) throw error
  }
  const firstLine = normalized.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? ''
  if (!firstLine) throw new Error('Upload endpoint returned an empty response')
  if (firstLine.startsWith('{') || firstLine.startsWith('[')) {
    throw new Error('Upload endpoint returned unexpected JSON. Check your VITE_PASTE_API routing.')
  }
  return firstLine
}

function uploadSizeLimit(): number {
  if (!runtimePublicSettings || runtimePublicSettings.file_size_limit_unlimited) return 0
  return Math.max(0, Number(runtimePublicSettings.file_size_limit_bytes) || 0)
}

export function uploadLimitError(file: File, encrypted: boolean): string | null {
  const limit = uploadSizeLimit()
  if (!limit || (encrypted ? minimumEncryptedSize(file.size) : file.size) <= limit) return null
  return `${file.name} (${formatBytes(file.size)}) exceeds the ${formatBytes(limit)} file size limit${encrypted ? ' once encrypted' : ''}.`
}

function jsonErrorDetail(body: string): string {
  try {
    const payload = JSON.parse(body) as { detail?: unknown; message?: unknown }
    const detail = payload.detail ?? payload.message
    if (typeof detail === 'string') return detail.trim()
    if (Array.isArray(detail)) return detail.filter((item) => typeof item === 'string').join(', ')
  } catch {
    // not JSON
  }
  return ''
}

function uploadErrorMessage(status: number, body: string): string {
  if (status === 413) return 'This file is too large for the server to accept.'
  if (status === 429) return 'Too many uploads right now. Wait a moment and try again.'
  if (status === 507) return 'The server is out of storage space. Try again later or contact the administrator.'
  const text = body.trim()
  const detail = jsonErrorDetail(text)
  if (detail) return detail
  if (!text || text.startsWith('<') || text.startsWith('{') || text.startsWith('[')) return `Upload failed (HTTP ${status}).`
  return text.length > 180 ? `${text.slice(0, 177)}...` : text
}

function uploadForm(
  form: FormData,
  headers: Record<string, string>,
  onProgress?: (progress: UploadProgress) => void,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
): Promise<string> {
  const demo = getDemoRuntimeHooks()
  if (demo) {
    return demo.uploadForm(form, headers, onProgress, signal)
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'))
      return
    }
    const xhr = new XMLHttpRequest()
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })

    xhr.open('POST', `${getPasteApiBase()}/`)
    xhr.timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value)
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) {
        onProgress?.({ phase: 'uploading', percent: 10 })
        return
      }
      onProgress?.({ phase: 'uploading', percent: Math.max(1, Math.min(99, Math.round((event.loaded / event.total) * 100))) })
    }
    xhr.upload.onload = () => onProgress?.({ phase: 'processing', percent: 100 })
    xhr.onload = () => {
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText)
        return
      }
      if (xhr.status === 401) handleConfirmedSessionInvalid(!!headers.Authorization)
      reject(new Error(uploadErrorMessage(xhr.status, xhr.responseText)))
    }
    xhr.onerror = () => {
      cleanup()
      reject(new Error('Connection lost during upload. Check your network and try again.'))
    }
    xhr.ontimeout = () => {
      cleanup()
      reject(new Error('Upload timed out. Check your network and try again.'))
    }
    xhr.onabort = () => {
      cleanup()
      reject(new DOMException('Upload cancelled', 'AbortError'))
    }
    xhr.send(form)
  })
}

export async function uploadFile(file: File, options: UploadOptions = {}): Promise<UploadResult> {
  if (options.signal?.aborted) {
    if (typeof options.signal.throwIfAborted === 'function') options.signal.throwIfAborted()
    throw options.signal.reason ?? new DOMException('Upload cancelled', 'AbortError')
  }
  const shouldEncrypt = options.encrypt ?? false
  const password = options.password?.trim() ?? ''
  const shouldEncryptWithPassword = !!password
  const isAnyEncrypt = shouldEncrypt || shouldEncryptWithPassword
  const shouldKeepFileName = options.keepFileName ?? true
  const onProgress = options.onProgress
  const limitError = uploadLimitError(file, isAnyEncrypt)
  if (limitError) throw new Error(limitError)
  const onEncryptProgress = (percent: number) => onProgress?.({ phase: 'encrypting', percent })
  let uploadFileValue = file
  let encryptedKey: string | null = null
  let encryptedSalt: string | null = null
  let encryptedMetadata: EncryptedMetadata | null = null
  const resolvedUploader = await uploaderIdentity()
  onProgress?.({ phase: isAnyEncrypt ? 'encrypting' : 'uploading', percent: isAnyEncrypt ? 0 : 1 })
  if (shouldEncryptWithPassword) {
    const encrypted = await encryptFileWithPassword(file, password, resolvedUploader, onEncryptProgress, options.signal)
    uploadFileValue = new File([encrypted.blob], `${file.name}.rpenc`, { type: 'application/octet-stream' })
    encryptedSalt = encrypted.salt
    encryptedMetadata = encrypted.metadata
  } else if (shouldEncrypt) {
    const encrypted = await encryptFile(file, resolvedUploader, onEncryptProgress, options.signal)
    uploadFileValue = new File([encrypted.blob], `${file.name}.rpenc`, { type: 'application/octet-stream' })
    encryptedKey = encrypted.key
    encryptedMetadata = encrypted.metadata
  }
  const form = new FormData()
  const uploadMeta: UploadMeta = {
    keepFileName: shouldKeepFileName,
    originalName: file.name,
    uploader: resolvedUploader,
    source: 'WebUI',
    ...(encryptedSalt ? { passwordSalt: encryptedSalt } : {}),
  }
  form.append('meta', JSON.stringify(uploadMeta))
  form.append('file', uploadFileValue)
  const headers: Record<string, string> = tokenHeader()
  if (options.expiry) headers.expire = options.expiry
  const uploadTarget = extractUploadTarget(
    await uploadForm(form, headers, onProgress, options.signal, options.timeoutMs),
  )
  const fileName = fileNameFromUrl(uploadTarget)
  if (!fileName || fileName.includes('{') || fileName.includes('}') || fileName.includes('"')) {
    throw new Error('Upload endpoint returned an invalid file URL')
  }
  const origin = publicSiteOrigin(originFromUrl(uploadTarget))
  rememberResolvedFileName(fileName)
  if (encryptedSalt && encryptedMetadata) {
    rememberEncryptedFile(fileName, `pw:${encryptedSalt}`, encryptedMetadata, origin)
  } else if (encryptedKey && encryptedMetadata) {
    rememberEncryptedFile(fileName, encryptedKey, encryptedMetadata, origin)
  } else {
    forgetEncryptedFile(fileName)
  }
  onProgress?.({ phase: 'complete', percent: 100 })
  if (encryptedSalt) return { fileName, url: passwordEncryptedShareUrl(fileName, encryptedSalt, origin) }
  if (encryptedKey) return { fileName, url: encryptedShareUrl(fileName, encryptedKey, origin) }
  return { fileName, url: publicPreviewUrl(fileName, origin) }
}

export async function uploadText(text: string, options: UploadOptions = {}): Promise<UploadResult> {
  return uploadFile(new File([text], 'paste.txt', { type: 'text/plain' }), options)
}

export async function deleteFile(filename: string): Promise<void> {
  const hadToken = !!getToken().trim()
  const r = await fetchWithTimeout(`${getPasteApiBase()}/${encodeURIComponent(filename)}`, {
    method: 'DELETE',
    headers: tokenHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadToken)
    throw new Error(await responseDetail(r, 'Delete failed'))
  }
  forgetEncryptedFile(filename)
  forgetResolvedFileName(filename)
}

export interface PublicFileMeta {
  file_name: string
  display_name: string
  uploader: string
  source?: string | null
  upload_date_utc: string | null
  download_name: string
  file_size: number
  mime_type: string
}

export function displayUploaderName(value: string | null | undefined): string {
  const normalized = value?.trim() ?? ''
  if (!normalized || ['unknown', 'unknown (token user)', 'unattributed'].includes(normalized.toLowerCase())) return 'Anonymous'
  return normalized
}

const GENERIC_PUBLIC_MIME_TYPES = new Set([
  '', 'application/octet-stream', 'binary/octet-stream', 'application/force-download',
])

function isNumericExtensionSegment(value: string): boolean {
  return /^\d{6,}$/.test(value)
}

function knownMimeFromExtension(value: string): string {
  const ext = value.toLowerCase()
  if (['jpg', 'jpeg'].includes(ext)) return 'image/jpeg'
  if (ext === 'png') return 'image/png'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'avif') return 'image/avif'
  if (ext === 'svg') return 'image/svg+xml'
  if (ext === 'bmp') return 'image/bmp'
  if (['tif', 'tiff'].includes(ext)) return 'image/tiff'
  if (ext === 'ico') return 'image/x-icon'
  if (ext === 'mp4') return 'video/mp4'
  if (ext === 'webm') return 'video/webm'
  if (ext === 'mov') return 'video/quicktime'
  if (ext === 'avi') return 'video/x-msvideo'
  if (ext === 'mkv') return 'video/x-matroska'
  if (ext === 'ogv') return 'video/ogg'
  if (ext === 'm4v') return 'video/x-m4v'
  if (ext === '3gp') return 'video/3gpp'
  if (ext === 'pdf') return 'application/pdf'
  if (['txt', 'log', 'md', 'markdown', 'csv', 'json', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg'].includes(ext)) return 'text/plain'
  if (['js', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'css', 'htm', 'html'].includes(ext)) return 'text/plain'
  return ''
}

function cleanFileNameCandidate(value: string): string {
  return value.replace(/^\/+/, '').trim()
}

function inferMimeTypeFromFileName(fileName: string): string {
  const normalized = cleanFileNameCandidate(fileName)
  if (!normalized) return ''
  const lastSegment = normalized.split('/').pop() ?? normalized
  const parts = lastSegment.split('.').filter(Boolean)
  if (parts.length < 2) return ''
  for (let index = parts.length - 1; index >= 1; index -= 1) {
    const segment = parts[index].toLowerCase()
    if (isNumericExtensionSegment(segment)) continue
    const mime = knownMimeFromExtension(segment)
    if (mime) return mime
  }
  return ''
}

function stripGeneratedPreviewSuffix(fileName: string): string {
  const normalized = cleanFileNameCandidate(fileName)
  const lastSegment = normalized.split('/').pop() ?? normalized
  const parts = lastSegment.split('.')
  if (parts.length < 3) return normalized
  const tail = parts[parts.length - 1]
  const ext = parts[parts.length - 2]
  if (!isNumericExtensionSegment(tail) || !knownMimeFromExtension(ext)) return normalized
  return parts.slice(0, -1).join('.')
}

export function preferredPublicFileName(meta: PublicFileMeta | null | undefined, fallback = ''): string {
  for (const candidate of [meta?.download_name, meta?.display_name, fallback, meta?.file_name]) {
    if (typeof candidate !== 'string') continue
    const normalized = cleanFileNameCandidate(candidate)
    if (!normalized) continue
    return stripGeneratedPreviewSuffix(normalized)
  }
  return ''
}

export function effectivePublicMimeType(meta: PublicFileMeta | null | undefined, fallback = ''): string {
  const reported = (meta?.mime_type ?? '').trim().toLowerCase()
  if (!GENERIC_PUBLIC_MIME_TYPES.has(reported)) return reported
  for (const candidate of [meta?.download_name, meta?.display_name, fallback, meta?.file_name]) {
    if (typeof candidate !== 'string') continue
    const inferred = inferMimeTypeFromFileName(candidate)
    if (inferred) return inferred
  }
  return reported || 'application/octet-stream'
}

export async function getPublicFileMeta(fileName: string, includeAuth = false): Promise<PublicFileMeta> {
  const encodedName = encodeURIComponent(fileName)
  const metaCacheBust = typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PUBLIC_META_CACHE_BUST : undefined
  const cacheBust = metaCacheBust === '1' ? `?cb=${Date.now().toString(36)}` : ''
  const urls = [
    `${getPasteApiBase()}/meta/${encodedName}${cacheBust}`,
    `${publicSiteOrigin()}/api/meta/${encodedName}${cacheBust}`,
  ].filter((url, index, all) => all.indexOf(url) === index)
  let notFound = false
  let lastError = 'Could not load file metadata'
  for (const url of urls) {
    try {
      const response = await fetchWithTimeout(url, includeAuth ? { headers: tokenHeader() } : undefined)
      if (response.ok) {
        rememberResolvedFileName(fileName)
        return readJson(response, 'Could not load file metadata')
      }
      if (response.status === 404) notFound = true
      else lastError = await responseDetail(response, lastError)
    } catch {
      // fallback to next URL
    }
  }
  throw new Error(notFound ? 'File not found or expired' : lastError)
}

export function publicFileUrl(fileName: string, origin = publicSiteOrigin()): string {
  return `${origin}/${publicPathFromFileName(fileName)}`
}

export function publicPreviewUrl(fileName: string, origin = publicSiteOrigin()): string {
  return `${origin}/file/${encodeFileToken(fileName)}/preview`
}

export function publicDownloadUrl(fileName: string, origin = publicSiteOrigin()): string {
  return `${origin}/file/${encodeFileToken(fileName)}/download`
}

export function publicPathRawFileUrl(fileName: string): string {
  return publicRawFileUrl(fileName)
}

export function publicRawFileUrl(fileName: string): string {
  return `${publicSiteOrigin()}/file/${encodeFileToken(fileName)}/raw`
}

export function publicDownloadFileUrl(fileName: string): string {
  return `${getPasteApiBase()}/${encodeURIComponent(fileName)}?download=true`
}

export function browserFileUrl(fileName: string, query = ''): string {
  const base = getPasteApiBase()
  return `${base}/${encodeURIComponent(fileName)}${query ? `?${query}` : ''}`
}

export function fileUrl(filename: string): string {
  const demoUrl = getDemoRuntimeHooks()?.resolveDirectMediaUrl(filename)
  if (demoUrl) return demoUrl
  return `${getPasteApiBase()}/file/${encodeFileToken(filename)}/raw`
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

export function previewThumbUrl(fileName: string): string {
  return `${getPasteApiBase()}/preview/thumb/${encodeURIComponent(fileName)}`
}

export function previewStoryboardUrl(fileName: string): string {
  return `${getPasteApiBase()}/preview/storyboard/${encodeURIComponent(fileName)}`
}

export function resolvePreviewPath(path: string, apiBase = getPasteApiBase()): string {
  const trimmed = path.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const base = normalizeApiBase(apiBase)
  return `${base}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`
}

export function adminUploadThumbUrl(path: string): string {
  return `${AUTH_API}/admin/uploads/thumb?path=${encodeURIComponent(path)}`
}

export function adminUploadStoryboardUrl(path: string): string {
  return `${AUTH_API}/admin/uploads/storyboard?path=${encodeURIComponent(path)}`
}

export function resolveAdminPreviewPath(path: string, authBase = AUTH_API): string {
  return resolveAuthAssetUrl(path, authBase) ?? path
}

export function adminUploadContentUrl(path: string): string {
  return `${AUTH_API}/admin/uploads/content?path=${encodeURIComponent(path)}`
}

export function downloadFileUrl(filename: string): string {
  return browserFileUrl(filename, 'download=true')
}

export function shareUrl(filename: string): string {
  const encrypted = getStoredEncryptedFile(filename)
  if (encrypted) return encryptedShareUrl(filename, encrypted.key, publicSiteOrigin(encrypted.origin))
  return publicPreviewUrl(filename, publicSiteOrigin())
}

export function fileNameFromUrl(value: string): string {
  try {
    const base = safeWindowOrigin() || 'http://localhost'
    const path = decodeURIComponent(new URL(value, base).pathname.replace(/^\/+/, ''))
    const [first = '', second = ''] = path.split('/')
    if (first === 'file' && second) {
      const decoded = decodeFileToken(second.split('+')[0])
      if (decoded) return decoded
    }
    return path.includes('/') ? rawFileNameFromPublicPath(path) : path
  } catch {
    const path = value.replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '')
    const [first = '', second = ''] = path.split('/')
    if (first === 'file' && second) {
      const decoded = decodeFileToken(second.split('+')[0])
      if (decoded) return decoded
    }
    return path.includes('/') ? rawFileNameFromPublicPath(path) : path
  }
}

export interface ResolvedFileLookup {
  fileName: string
  uploader: string | null
}

function fileResolveUrls(token: string, origin = publicSiteOrigin()): string[] {
  const bases = [FILE_RESOLVE_BASE, '/resolve', '/api/resolve']
    .filter((base, index, all): base is string => !!base && all.indexOf(base) === index)
  if (bases.length === 0) throw new Error('Public file-token resolution is disabled for this deployment')
  const cleanToken = decodeFileToken(token)
  const cacheBuster = `cb=${Date.now().toString(36)}`
  return bases.map((base) => {
    if (/^https?:\/\//i.test(base)) return `${base}/${encodeURIComponent(cleanToken)}?${cacheBuster}`
    return `${publicSiteOrigin(origin)}${base}/${encodeURIComponent(cleanToken)}?${cacheBuster}`
  })
}

function normalizeResolvedUploader(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'unknown (token user)' || trimmed.toLowerCase() === 'unknown') return null
  return trimmed
}

export async function resolveFileLookup(tokenOrFileName: string, origin = publicSiteOrigin()): Promise<ResolvedFileLookup> {
  const decoded = decodeFileToken(tokenOrFileName)
  if (!decoded) throw new Error('Missing file name')
  if (!tokenNeedsFileResolution(decoded)) return { fileName: decoded, uploader: null }
  const localMatch = ensureResolvedFileNamesCache()[decoded]
  if (localMatch) return { fileName: localMatch, uploader: null }
  if (!FILE_RESOLVE_BASE) {
    throw new Error('This file link needs resolver support, but resolver fallback is disabled on this deployment')
  }
  let lastError = 'Could not resolve the file URL'
  let sawNotFound = false
  for (const url of fileResolveUrls(decoded, origin)) {
    let response: Response
    try {
      response = await fetchWithTimeout(url, { cache: 'no-store' })
    } catch {
      continue
    }
    if (!response.ok) {
      if (response.status === 404) {
        sawNotFound = true
        continue
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(await responseDetail(response, 'Could not resolve the file URL'))
      }
      lastError = await responseDetail(response, 'Could not resolve the file URL')
      continue
    }
    try {
      const payload = await readJson<{ file_name?: string; uploader?: unknown; owner?: unknown }>(response, 'Could not resolve the file URL')
      if (!payload.file_name || typeof payload.file_name !== 'string') {
        lastError = 'Could not resolve the file URL'
        continue
      }
      const uploader = normalizeResolvedUploader(payload.uploader) ?? normalizeResolvedUploader(payload.owner)
      return { fileName: payload.file_name, uploader }
    } catch {
      lastError = 'Could not resolve the file URL'
    }
  }
  throw new Error(sawNotFound ? 'File not found or expired' : lastError)
}

export async function resolveFileName(tokenOrFileName: string, origin = publicSiteOrigin()): Promise<string> {
  const resolved = await resolveFileLookup(tokenOrFileName, origin)
  return resolved.fileName
}
