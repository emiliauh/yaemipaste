import { reactive, readonly, ref } from 'vue'
import { clearDerivedKeyCache } from '../e2ee'
import { decodeLegacyOrModernFileToken, encodeFileTokenFromName } from '../fileTokens'
import type { PublicAdminSettings } from './admin'

function readEnvFlag(raw: unknown, fallback: boolean): boolean {
  if (typeof raw !== 'string') return fallback
  const normalized = raw.trim().toLowerCase()
  if (!normalized) return fallback
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

const AUTH_ENABLED = readEnvFlag(
  typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_ENABLE_AUTH : undefined,
  true,
)

export function isAuthEnabled(): boolean {
  return AUTH_ENABLED
}

export function normalizeApiBase(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '/') return '/api'
  return trimmed.replace(/\/$/, '')
}

export const DEFAULT_PASTE_API = normalizeApiBase(
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PASTE_API : undefined) ?? '/api',
)
export const AUTH_API = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_AUTH_API : undefined) ?? '/auth'
).replace(/\/$/, '')
export const SHAREX_ENABLED = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_ENABLE_SHAREX : undefined) ?? '1'
).trim() === '1'
export const PUBLIC_SITE_ORIGIN = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PUBLIC_SITE_ORIGIN : undefined) ?? ''
).trim().replace(/\/$/, '')
export const FILE_RESOLVE_BASE = (() => {
  const configured = typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_FILE_RESOLVE_BASE : undefined
  if (typeof configured !== 'string') return '/resolve'
  return configured.trim().replace(/\/$/, '')
})()

const API_BASE_KEY = 'rp_api_base'
const REMEMBER_ME_KEY = 'rp_remember_me'
const AUTH_KEYS = ['rp_jwt', 'rp_token', 'rp_username', 'rp_is_admin'] as const
const FILE_TOKEN_MAP_KEY = 'rp_file_token_map'
const AVATAR_CACHE_KEY = 'yp_avatar'
const DEFAULT_FETCH_TIMEOUT_MS = 20_000

export let runtimePublicSettings: PublicAdminSettings | null = null

export function applyRuntimePublicSettings(settings: PublicAdminSettings) {
  runtimePublicSettings = settings
}

export interface AuthMe {
  username: string
  is_admin: boolean
  created_at?: number
  avatar_color?: string | null
  avatar_url?: string | null
  avatar_image?: string | null
  paste_token?: string
  [key: string]: unknown
}

export interface AuthState {
  loggedIn: boolean
  username: string
  isAdmin: boolean
  token: string
  createdAt: number | null
  avatarColor: string | null
  avatarImage: string | null
}

export interface AuthSessionResponse {
  access_token: string
  paste_token: string
  username: string
  is_admin?: boolean
}

export const _authState = reactive<AuthState>({
  loggedIn: false,
  username: '',
  isAdmin: false,
  token: '',
  createdAt: null,
  avatarColor: null,
  avatarImage: null,
})

export const authState: Readonly<AuthState> = readonly(_authState)
export const isOnline = ref(typeof navigator !== 'undefined' ? navigator.onLine : true)
export const SESSION_INVALIDATED_EVENT = 'rp:session-invalidated'

let sessionInvalidationDispatched = false
const sessionClearHooks = new Set<() => void>()
const sessionInvalidateListeners = new Set<() => void>()
let resolvedFileNamesCache: Record<string, string> | null = null

export function registerSessionClearHook(hook: () => void): () => void {
  sessionClearHooks.add(hook)
  return () => {
    sessionClearHooks.delete(hook)
  }
}

export function onSessionMeInvalidate(listener: () => void): () => void {
  sessionInvalidateListeners.add(listener)
  return () => {
    sessionInvalidateListeners.delete(listener)
  }
}

export function notifySessionMeInvalidate() {
  for (const listener of sessionInvalidateListeners) {
    try { listener() } catch { /* isolate */ }
  }
}

function readAuthValue(key: (typeof AUTH_KEYS)[number]): string {
  const fromLocal = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  if (fromLocal != null) return fromLocal
  const fromSession = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null
  return fromSession ?? ''
}

function syncAuthStateFromStorage() {
  if (typeof localStorage === 'undefined' || typeof sessionStorage === 'undefined') {
    _authState.loggedIn = !isAuthEnabled()
    _authState.username = ''
    _authState.isAdmin = false
    _authState.token = ''
    return
  }
  const token = readAuthValue('rp_token')
  const jwt = readAuthValue('rp_jwt')
  _authState.token = token
  _authState.username = readAuthValue('rp_username')
  _authState.isAdmin = readAuthValue('rp_is_admin') === '1'
  _authState.loggedIn = !isAuthEnabled() || !!token || !!jwt
}

syncAuthStateFromStorage()

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (event) => {
    if (!event.key || event.key === FILE_TOKEN_MAP_KEY) {
      resolvedFileNamesCache = null
    }
    if (!event.key || (AUTH_KEYS as readonly string[]).includes(event.key)) {
      notifySessionMeInvalidate()
      syncAuthStateFromStorage()
    }
  })
  window.addEventListener('online', () => { isOnline.value = true })
  window.addEventListener('offline', () => { isOnline.value = false })
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
): Promise<Response> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return fetch(input, init)
  }
  const callerSignal = init.signal ?? undefined
  if (callerSignal?.aborted) {
    if (typeof callerSignal.throwIfAborted === 'function') callerSignal.throwIfAborted()
    throw callerSignal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    if (!callerSignal) return fetch(input, { ...init, signal: timeoutSignal })
    if (typeof AbortSignal.any === 'function') {
      return fetch(input, { ...init, signal: AbortSignal.any([callerSignal, timeoutSignal]) })
    }
  }
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort(callerSignal?.reason)
  callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = globalThis.setTimeout(() => {
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'))
  }, timeoutMs)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } finally {
    globalThis.clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
}

export function getToken(): string {
  return readAuthValue('rp_token')
}

export function getJwt(): string {
  return readAuthValue('rp_jwt')
}

export function requireAuthEnabled() {
  if (!isAuthEnabled()) throw new Error('Authentication is disabled for this deployment')
}

export function tokenHeader(): Record<string, string> {
  const token = getToken().trim()
  return token ? { Authorization: token } : {}
}

export function jwtBearerHeader(): Record<string, string> {
  const jwt = getJwt().trim()
  return jwt ? { Authorization: `Bearer ${jwt}` } : {}
}

export function resolveAuthAssetUrl(path: string | null | undefined, authBase = AUTH_API): string | null {
  if (typeof path !== 'string') return null
  const trimmed = path.trim()
  if (!trimmed) return null
  if (/^(?:https?:\/\/|data:)/i.test(trimmed)) return trimmed
  const base = authBase.replace(/\/$/, '')
  if (trimmed.startsWith('/auth/')) return `${base}${trimmed.slice('/auth'.length)}`
  if (trimmed.startsWith('/')) return `${base}${trimmed}`
  return `${base}/${trimmed}`
}

function isSafeApiBase(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return false
  if (trimmed.startsWith('/')) return true
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:'].includes(parsed.protocol)) return false
    if (parsed.username || parsed.password) return false
    return !!parsed.host
  } catch {
    return false
  }
}

function sanitizePublicOrigin(origin: string): string | null {
  const trimmed = origin.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    if (parsed.username || parsed.password) return null
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return null
  }
}

export function runtimeBaseApi(): string | null {
  const value = runtimePublicSettings?.base_api_url?.trim() ?? ''
  return value && isSafeApiBase(value) ? normalizeApiBase(value) : null
}

function publicOriginFromApiOrigin(origin: string): string {
  try {
    const url = new URL(origin)
    if (url.hostname.startsWith('papi.')) {
      return `${url.protocol}//paste.${url.hostname.slice(5)}${url.port ? `:${url.port}` : ''}`
    }
  } catch {
    // fallback to provided origin
  }
  return origin
}

export function safeWindowOrigin(): string {
  return typeof window !== 'undefined' && window.location ? window.location.origin : ''
}

export function publicSiteOrigin(origin = safeWindowOrigin()): string {
  const runtimeApi = runtimeBaseApi()
  if (runtimeApi) return publicOriginFromApiOrigin(sanitizePublicOrigin(runtimeApi) ?? origin)
  if (PUBLIC_SITE_ORIGIN) {
    const configured = sanitizePublicOrigin(PUBLIC_SITE_ORIGIN)
    if (configured) return configured
  }
  return publicOriginFromApiOrigin(sanitizePublicOrigin(getPasteApiBase()) ?? origin)
}

export function getDefaultPasteApiBase(): string {
  return runtimeBaseApi() ?? DEFAULT_PASTE_API
}

export function getPasteApiBase(): string {
  const defaultBase = runtimeBaseApi() ?? DEFAULT_PASTE_API
  if (typeof localStorage === 'undefined') return defaultBase
  const configured = localStorage.getItem(API_BASE_KEY)
  if (configured?.trim()) {
    if (isSafeApiBase(configured)) return normalizeApiBase(configured)
    localStorage.removeItem(API_BASE_KEY)
  }
  return runtimeBaseApi() ?? DEFAULT_PASTE_API
}

export function setPasteApiBase(value: string) {
  if (typeof localStorage === 'undefined') return
  if (!isSafeApiBase(value)) throw new Error('Invalid API base URL. Use a relative path or http(s) URL.')
  if (!value.trim()) localStorage.removeItem(API_BASE_KEY)
  else localStorage.setItem(API_BASE_KEY, normalizeApiBase(value))
}

export async function responseDetail(response: Response, fallback: string): Promise<string> {
  const jsonProbe = response.clone()
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('application/json')) {
    try {
      const payload = await jsonProbe.json() as { detail?: unknown; message?: unknown }
      const detail = typeof payload.detail === 'string' ? payload.detail
        : typeof payload.message === 'string' ? payload.message
          : ''
      if (detail.trim()) return detail.trim()
    } catch {
      // fallback below
    }
  }
  const text = (await response.text()).trim()
  if (!text) return fallback
  try {
    const payload = JSON.parse(text) as { detail?: unknown; message?: unknown }
    const detail = typeof payload.detail === 'string' ? payload.detail
      : typeof payload.message === 'string' ? payload.message
        : ''
    if (detail.trim()) return detail.trim()
  } catch {
    // plain text fallback
  }
  return text.length > 180 ? `${text.slice(0, 177)}...` : text
}

export async function readJson<T>(response: Response, fallback: string): Promise<T> {
  try {
    return await response.json() as T
  } catch {
    throw new Error(fallback)
  }
}

export function clearAuthTokens() {
  for (const key of AUTH_KEYS) {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key)
  }
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(AVATAR_CACHE_KEY)
    } catch {
      // ignore storage failures
    }
  }
  notifySessionMeInvalidate()
  clearDerivedKeyCache()
  for (const hook of sessionClearHooks) {
    try { hook() } catch { /* isolate cleanup hooks */ }
  }
  _authState.loggedIn = !isAuthEnabled()
  _authState.username = ''
  _authState.isAdmin = false
  _authState.token = ''
  _authState.createdAt = null
  _authState.avatarColor = null
  _authState.avatarImage = null
}

export function handleConfirmedSessionInvalid(hadCredentials: boolean) {
  if (!hadCredentials) return
  clearAuthTokens()
  if (sessionInvalidationDispatched) return
  sessionInvalidationDispatched = true
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SESSION_INVALIDATED_EVENT))
}

export function writeAuthUsername(username: string) {
  const normalized = username.trim()
  if (
    typeof localStorage !== 'undefined'
    && (localStorage.getItem('rp_username') != null || localStorage.getItem('rp_token') != null || localStorage.getItem('rp_jwt') != null)
  ) {
    if (normalized) localStorage.setItem('rp_username', normalized)
    else localStorage.removeItem('rp_username')
  }
  if (
    typeof sessionStorage !== 'undefined'
    && (sessionStorage.getItem('rp_username') != null || sessionStorage.getItem('rp_token') != null || sessionStorage.getItem('rp_jwt') != null)
  ) {
    if (normalized) sessionStorage.setItem('rp_username', normalized)
    else sessionStorage.removeItem('rp_username')
  }
  _authState.username = normalized
}

export function encodeFileToken(filename: string): string {
  return encodeFileTokenFromName(filename)
}

export function decodeFileToken(token: string): string {
  return decodeLegacyOrModernFileToken(token)
}

export function ensureResolvedFileNamesCache(): Record<string, string> {
  if (resolvedFileNamesCache !== null) return resolvedFileNamesCache
  if (typeof localStorage === 'undefined') {
    resolvedFileNamesCache = {}
    return resolvedFileNamesCache
  }
  try {
    const parsed = JSON.parse(localStorage.getItem(FILE_TOKEN_MAP_KEY) ?? '{}') as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      resolvedFileNamesCache = {}
      return resolvedFileNamesCache
    }
    const next: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string' && value.trim()) next[key] = value
    }
    resolvedFileNamesCache = next
    return resolvedFileNamesCache
  } catch {
    resolvedFileNamesCache = {}
    return resolvedFileNamesCache
  }
}

function writeResolvedFileNames(entries: Record<string, string>) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(FILE_TOKEN_MAP_KEY, JSON.stringify(entries))
}

export function clearResolvedFileNamesCache() {
  resolvedFileNamesCache = null
}

export function rememberResolvedFileNames(names: string[]) {
  if (typeof localStorage === 'undefined' || !names.length) return
  const entries = ensureResolvedFileNamesCache()
  let dirty = false
  for (const fileName of names) {
    const token = decodeFileToken(encodeFileToken(fileName))
    if (!token || entries[token] === fileName) continue
    entries[token] = fileName
    dirty = true
  }
  if (!dirty) return
  const limited = Object.entries(entries)
  if (limited.length > 200) {
    resolvedFileNamesCache = Object.fromEntries(limited.slice(-200))
  }
  writeResolvedFileNames(resolvedFileNamesCache!)
}

export function rememberResolvedFileName(fileName: string) {
  rememberResolvedFileNames([fileName])
}

export function forgetResolvedFileName(fileName: string) {
  if (typeof localStorage === 'undefined') return
  const token = decodeFileToken(encodeFileToken(fileName))
  if (!token) return
  const entries = ensureResolvedFileNamesCache()
  if (!(token in entries)) return
  delete entries[token]
  writeResolvedFileNames(entries)
}

export function getRememberPreference(): boolean {
  if (typeof localStorage === 'undefined') return true
  return localStorage.getItem(REMEMBER_ME_KEY) !== '0'
}

export function setRememberPreference(rememberMe: boolean) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(REMEMBER_ME_KEY, rememberMe ? '1' : '0')
}

export function saveAuthSession(data: AuthSessionResponse, rememberMe = true) {
  clearAuthTokens()
  sessionInvalidationDispatched = false
  const storage = rememberMe || typeof sessionStorage === 'undefined' ? localStorage : sessionStorage
  storage.setItem('rp_jwt', data.access_token)
  storage.setItem('rp_token', data.paste_token)
  storage.setItem('rp_username', data.username)
  storage.setItem('rp_is_admin', data.is_admin ? '1' : '0')
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(REMEMBER_ME_KEY, rememberMe ? '1' : '0')
  }
  _authState.loggedIn = true
  _authState.username = data.username
  _authState.isAdmin = Boolean(data.is_admin)
  _authState.token = data.paste_token
}

export function saveAuthToken(token: string, rememberMe = getRememberPreference()) {
  const normalized = token.trim()
  const storage = rememberMe || typeof sessionStorage === 'undefined' ? localStorage : sessionStorage
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem('rp_token')
    localStorage.setItem(REMEMBER_ME_KEY, rememberMe ? '1' : '0')
  }
  if (typeof sessionStorage !== 'undefined') {
    sessionStorage.removeItem('rp_token')
  }
  if (normalized) storage.setItem('rp_token', normalized)
  _authState.token = normalized
  _authState.loggedIn = !isAuthEnabled() || !!normalized || !!getJwt()
  notifySessionMeInvalidate()
}

export function getAuthUsername(): string {
  void _authState.username
  return readAuthValue('rp_username')
}

export function getAuthJwt(): string {
  void _authState.loggedIn
  return getJwt()
}

export function isAuthAdmin(): boolean {
  void _authState.isAdmin
  return readAuthValue('rp_is_admin') === '1'
}

export function hasAccountAuth(): boolean {
  if (!isAuthEnabled()) return false
  void _authState.loggedIn
  return !!readAuthValue('rp_jwt')
}

export function isLoggedIn(): boolean {
  if (!isAuthEnabled()) return true
  void _authState.loggedIn
  void _authState.token
  return !!getToken()
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 ** 3) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes < 1024 ** 4) return `${(bytes / (1024 ** 3)).toFixed(1)} GiB`
  return `${(bytes / (1024 ** 4)).toFixed(1)} TiB`
}

export function formatGigabytes(bytes: number): string {
  const gigabytes = bytes / (1024 ** 3)
  return `${Number.isInteger(gigabytes) ? gigabytes : gigabytes.toFixed(1)} GB`
}

export function formatTimestamp(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') return 'N/A'
  const numericValue = typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value)
    : value
  const date = typeof numericValue === 'number'
    ? new Date(numericValue * 1000)
    : new Date(numericValue)
  if (Number.isNaN(date.getTime())) return 'N/A'
  return date.toLocaleString()
}
