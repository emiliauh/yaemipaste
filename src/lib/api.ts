import { reactive, readonly, ref } from 'vue'
import {
  clearDerivedKeyCache,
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
} from './e2ee'
import { decodeLegacyOrModernFileToken, encodeFileTokenFromName, tokenNeedsFileResolution } from './fileTokens'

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

function isAuthEnabled(): boolean {
  return AUTH_ENABLED
}

const DEFAULT_PASTE_API = normalizeApiBase(
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PASTE_API : undefined) ?? '/api',
)
const AUTH_API = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_AUTH_API : undefined) ?? '/auth'
).replace(/\/$/, '')
const SHAREX_ENABLED = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_ENABLE_SHAREX : undefined) ?? '1'
).trim() === '1'
const PUBLIC_SITE_ORIGIN = (
  (typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PUBLIC_SITE_ORIGIN : undefined) ?? ''
).trim().replace(/\/$/, '')
const FILE_RESOLVE_BASE = (() => {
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
const DEFAULT_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000
const SESSION_ME_TTL_MS = 60_000
let runtimePublicSettings: PublicAdminSettings | null = null

export interface AuthMe {
  username: string
  is_admin: boolean
  created_at?: number
  avatar_color?: string | null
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

const _authState = reactive<AuthState>({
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

const sessionClearHooks = new Set<() => void>()

/** Registers a module cleanup callback invoked on logout / session invalidation. */
export function registerSessionClearHook(hook: () => void): () => void {
  sessionClearHooks.add(hook)
  return () => {
    sessionClearHooks.delete(hook)
  }
}

let sessionMeCache: { data: AuthMe; fetchedAt: number } | null = null
let sessionMeInflight: Promise<AuthMe> | null = null
let sessionMeEpoch = 0
let resolvedFileNamesCache: Record<string, string> | null = null

function invalidateSessionMe() {
  sessionMeEpoch += 1
  sessionMeCache = null
  sessionMeInflight = null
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
      invalidateSessionMe()
      syncAuthStateFromStorage()
    }
  })
  window.addEventListener('online', () => {
    isOnline.value = true
  })
  window.addEventListener('offline', () => {
    isOnline.value = false
  })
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
    if (!callerSignal) {
      return fetch(input, { ...init, signal: timeoutSignal })
    }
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

/**
 * Fired when the server has confirmed - via a 401 on a JWT/paste-token-guarded
 * endpoint - that a locally stored session is no longer valid (expired,
 * revoked, or the token itself is invalid). A 403 (suspended account,
 * insufficient role) is a permission problem, not a dead session, and must
 * never reach this path: clearing tokens there would log out a suspended or
 * non-admin user for no reason.
 */
export const SESSION_INVALIDATED_EVENT = 'rp:session-invalidated'

// Several requests can 401 in the same instant (e.g. the admin dashboard's
// parallel fetches all sharing one dead JWT). Notify and redirect once per
// dead session rather than once per failed request.
let sessionInvalidationDispatched = false

export interface UploadProgress {
  phase: 'encrypting' | 'uploading' | 'processing' | 'complete'
  percent: number
}

export interface UploadResult {
  fileName: string
  url: string
}

function getToken(): string {
  return readAuthValue('rp_token')
}

function getJwt(): string {
  return readAuthValue('rp_jwt')
}

function requireAuthEnabled() {
  if (!isAuthEnabled()) throw new Error('Authentication is disabled for this deployment')
}

function tokenHeader(): Record<string, string> {
  const token = getToken().trim()
  return token ? { Authorization: token } : {}
}

function jwtBearerHeader(): Record<string, string> {
  const jwt = getJwt().trim()
  return jwt ? { Authorization: `Bearer ${jwt}` } : {}
}

function normalizeApiBase(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed === '/') return '/api'
  return trimmed.replace(/\/$/, '')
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

function runtimeBaseApi(): string | null {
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

export function applyRuntimePublicSettings(settings: PublicAdminSettings) {
  runtimePublicSettings = settings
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

interface AuthSessionResponse {
  access_token: string
  paste_token: string
  username: string
  is_admin?: boolean
}

async function responseDetail(response: Response, fallback: string): Promise<string> {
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

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  try {
    return await response.json() as T
  } catch {
    throw new Error(fallback)
  }
}

function readAuthValue(key: (typeof AUTH_KEYS)[number]): string {
  const fromLocal = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  if (fromLocal != null) return fromLocal
  const fromSession = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null
  return fromSession ?? ''
}

function clearAuthTokens() {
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
  invalidateSessionMe()
  clearDerivedKeyCache()
  for (const hook of sessionClearHooks) {
    try {
      hook()
    } catch {
      // isolate cleanup hooks
    }
  }
  _authState.loggedIn = !isAuthEnabled()
  _authState.username = ''
  _authState.isAdmin = false
  _authState.token = ''
  _authState.createdAt = null
  _authState.avatarColor = null
  _authState.avatarImage = null
}

/**
 * A 401 only means the session is truly dead when the caller actually had
 * credentials to begin with - an anonymous request rejected because a
 * deployment requires login is not a session that needs invalidating.
 */
function handleConfirmedSessionInvalid(hadCredentials: boolean) {
  if (!hadCredentials) return
  clearAuthTokens()
  if (sessionInvalidationDispatched) return
  sessionInvalidationDispatched = true
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SESSION_INVALIDATED_EVENT))
}

function writeAuthUsername(username: string) {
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

function ensureResolvedFileNamesCache(): Record<string, string> {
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

/** Clears the in-memory file token resolution cache (useful in tests). */
export function clearResolvedFileNamesCache() {
  resolvedFileNamesCache = null
}

/**
 * Remembers multiple resolved file names in memory and writes to `localStorage`
 * at most once for the entire batch if any entry changed.
 */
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

function forgetResolvedFileName(fileName: string) {
  if (typeof localStorage === 'undefined') return
  const token = decodeFileToken(encodeFileToken(fileName))
  if (!token) return
  const entries = ensureResolvedFileNamesCache()
  if (!(token in entries)) return
  delete entries[token]
  writeResolvedFileNames(entries)
}

function saveAuthSession(data: AuthSessionResponse, rememberMe = true) {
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
  invalidateSessionMe()
}

export function getRememberPreference(): boolean {
  if (typeof localStorage === 'undefined') return true
  return localStorage.getItem(REMEMBER_ME_KEY) !== '0'
}

export function setRememberPreference(rememberMe: boolean) {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(REMEMBER_ME_KEY, rememberMe ? '1' : '0')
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

// ── Auth service ────────────────────────────────────────────────────────────

export async function authRegister(username: string, password: string, token: string) {
  requireAuthEnabled()
  const r = await fetchWithTimeout(`${AUTH_API}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password, token }),
  })
  if (!r.ok) throw new Error(await responseDetail(r, 'Registration failed'))
  return readJson(r, 'Registration failed')
}

export async function authLogin(
  username: string,
  password: string,
  options: { rememberMe?: boolean; turnstileToken?: string } = {},
) {
  requireAuthEnabled()
  const r = await fetchWithTimeout(`${AUTH_API}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username,
      password,
      turnstile_token: options.turnstileToken ?? '',
    }),
  })
  if (!r.ok) throw new Error(await responseDetail(r, 'Login failed'))
  const data = await readJson<AuthSessionResponse>(r, 'Login failed')
  saveAuthSession(data, options.rememberMe ?? getRememberPreference())
  return data
}

function applySessionMe(data: AuthMe) {
  const username = typeof data.username === 'string' ? data.username.trim() : ''
  if (username) writeAuthUsername(username)
  const isAdmin = data.is_admin === true
  const hasSessionJwt = typeof sessionStorage !== 'undefined' && !!sessionStorage.getItem('rp_jwt')
  const storage = hasSessionJwt ? sessionStorage : (typeof localStorage !== 'undefined' ? localStorage : null)
  storage?.setItem('rp_is_admin', isAdmin ? '1' : '0')
  _authState.loggedIn = true
  _authState.isAdmin = isAdmin
  _authState.createdAt = typeof data.created_at === 'number' ? data.created_at : null
  _authState.avatarColor = typeof data.avatar_color === 'string' && data.avatar_color ? data.avatar_color : null
  _authState.avatarImage = typeof data.avatar_image === 'string' && data.avatar_image ? data.avatar_image : null
}

function fetchSessionMePromise(force = false): Promise<AuthMe> {
  if (!force && sessionMeCache && Date.now() - sessionMeCache.fetchedAt < SESSION_ME_TTL_MS) {
    return Promise.resolve(sessionMeCache.data)
  }
  if (!force && sessionMeInflight) {
    return sessionMeInflight
  }
  const epoch = sessionMeEpoch
  const hadJwt = !!getJwt().trim()
  const request = (async () => {
    const r = await fetchWithTimeout(`${AUTH_API}/me`, {
      headers: jwtBearerHeader(),
    })
    if (!r.ok) {
      if (r.status === 401 && epoch === sessionMeEpoch) handleConfirmedSessionInvalid(hadJwt)
      throw new Error(await responseDetail(r, 'Unauthorized'))
    }
    const data = await readJson<AuthMe>(r, 'Could not load account details')
    if (epoch === sessionMeEpoch) {
      sessionMeCache = { data, fetchedAt: Date.now() }
      applySessionMe(data)
    }
    return data
  })().finally(() => {
    if (sessionMeInflight === request) {
      sessionMeInflight = null
    }
  })
  sessionMeInflight = request
  return request
}

/**
 * Deduplicates and caches `/auth/me` with a 60s TTL across boot checks,
 * route guards, avatar sync, and account settings.
 */
export async function getSessionMe(options: { force?: boolean } = {}): Promise<AuthMe | null> {
  if (!isAuthEnabled() || !hasAccountAuth()) return null
  try {
    return await fetchSessionMePromise(Boolean(options.force))
  } catch {
    return null
  }
}

export async function authMe(): Promise<AuthMe> {
  requireAuthEnabled()
  return fetchSessionMePromise(false)
}

/**
 * Confirms a locally stored account session is still accepted by the
 * server. Meant to run unconditionally as soon as the page loads: a dead
 * JWT would otherwise only surface reactively, whenever some unrelated
 * feature happened to call an authenticated endpoint - or, for uploads in a
 * deployment that allows anonymous uploads, never at all, since an invalid
 * token there is silently accepted as an anonymous upload rather than
 * rejected. Errors other than a confirmed 401 (network hiccups, a
 * deployment with auth disabled, etc.) are swallowed - this only ever acts
 * on a definitive "the server says this token is dead" answer.
 *
 * Every account always has both a JWT and a paste token together (see
 * saveAuthSession) - there is no current way to hold a paste token without
 * one, so this only needs to check hasAccountAuth().
 */
export async function verifyStoredSession(): Promise<void> {
  await getSessionMe()
}

/** Refresh the cached role so admin changes are reflected without a relogin. */
export async function refreshAuthAdmin(): Promise<boolean> {
  if (!hasAccountAuth()) return isAuthAdmin()
  const me = await getSessionMe()
  if (!me) return isAuthAdmin()
  return me.is_admin === true
}

export async function hydrateSessionIdentity(): Promise<string> {
  if (!isAuthEnabled()) return ''
  const current = getAuthUsername().trim()
  if (current) return current

  const me = await getSessionMe()
  const username = typeof me?.username === 'string' ? me.username.trim() : ''
  return username || current
}

export function authLogout() {
  clearAuthTokens()
}

export async function authChangePassword(currentPassword: string, nextPassword: string) {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const payload = {
    old_password: currentPassword,
    new_password: nextPassword,
  }
  const endpoints = [`${AUTH_API}/password/change`, `${AUTH_API}/change-password`]
  for (const endpoint of endpoints) {
    const r = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        ...jwtBearerHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    })
    if (r.status === 404) continue
    if (!r.ok) {
      if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
      throw new Error(await responseDetail(r, 'Could not change password'))
    }
    invalidateSessionMe()
    return
  }
  throw new Error('Password change endpoint is not available on this server')
}

export async function authLogoutAllDevices() {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const endpoints = [`${AUTH_API}/logout-all-devices`, `${AUTH_API}/sessions/logout-all`]
  for (const endpoint of endpoints) {
    const r = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: jwtBearerHeader(),
    })
    if (r.status === 404) continue
    if (!r.ok) {
      if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
      throw new Error(await responseDetail(r, 'Could not log out all devices'))
    }
    clearAuthTokens()
    return
  }
  throw new Error('Global logout endpoint is not available on this server')
}

export interface AvatarPayload {
  color: string
  image: string | null
}

export async function authUpdateAvatar(payload: AvatarPayload) {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/me/avatar`, {
    method: 'PUT',
    headers: {
      ...jwtBearerHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ color: payload.color, image: payload.image }),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not save profile picture'))
  }
  _authState.avatarColor = payload.color
  _authState.avatarImage = payload.image
  invalidateSessionMe()
  return readJson(r, 'Could not save profile picture')
}

export interface PasskeySummary {
  id: number
  credential_id: string
  created_at: number
  last_used_at: number | null
  transports: string[]
  name?: string | null
}

export async function authPasskeysList(): Promise<PasskeySummary[]> {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys`, {
    cache: 'no-cache',
    headers: jwtBearerHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not load passkeys'))
  }
  return readJson(r, 'Could not load passkeys')
}

export async function authPasskeyRegisterBegin() {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/register/begin`, {
    method: 'POST',
    headers: jwtBearerHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not start passkey registration'))
  }
  return readJson(r, 'Could not start passkey registration')
}

export async function authPasskeyRegisterFinish(credential: unknown) {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/register/finish`, {
    method: 'POST',
    headers: {
      ...jwtBearerHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ credential }),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not register passkey'))
  }
  return readJson(r, 'Could not register passkey')
}

export async function authPasskeyDelete(id: number) {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/${id}`, {
    method: 'DELETE',
    headers: jwtBearerHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not delete passkey'))
  }
}

export async function authPasskeyRename(id: number, name: string) {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/${id}`, {
    method: 'PATCH',
    headers: {
      ...jwtBearerHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ name }),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not rename passkey'))
  }
}

export async function authPasskeyLoginBegin(username: string) {
  requireAuthEnabled()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/auth/begin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username }),
  })
  if (!r.ok) throw new Error(await responseDetail(r, 'Could not start passkey login'))
  return readJson(r, 'Could not start passkey login')
}

export async function authPasskeyLoginFinish(username: string, credential: unknown, rememberMe = getRememberPreference()) {
  requireAuthEnabled()
  const r = await fetchWithTimeout(`${AUTH_API}/passkeys/auth/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, credential }),
  })
  if (!r.ok) throw new Error(await responseDetail(r, 'Passkey login failed'))
  const data = await readJson<AuthSessionResponse>(r, 'Passkey login failed')
  saveAuthSession(data, rememberMe)
  return data
}

async function uploaderIdentity(): Promise<string> {
  const username = (await hydrateSessionIdentity()).trim() || getAuthUsername().trim()
  return username || 'Anonymous'
}


export async function getShareXConfig(): Promise<Blob> {
  requireAuthEnabled()
  if (!SHAREX_ENABLED) throw new Error('ShareX integration is disabled for this deployment')
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/sharex`, {
    headers: jwtBearerHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Failed to get ShareX config'))
  }
  const raw = await r.text()
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>
  } catch {
    throw new Error('ShareX config payload is invalid')
  }

  const headers = (!parsed.Headers || typeof parsed.Headers !== 'object' || Array.isArray(parsed.Headers))
    ? {}
    : { ...(parsed.Headers as Record<string, unknown>) }
  headers['X-Upload-Client'] = 'ShareX'
  parsed.Headers = headers

  // Override URL to return the frontend preview link instead of the raw API URL.
  // ShareX reserves `|` as the syntax parameter delimiter, so regex templates must
  // avoid unescaped pipes entirely unless they are the final capture-group selector.
  // We only need the first file token from supported response shapes like:
  // - `hash.ext`
  // - `hash/file.ext`
  // - `file/hash/preview`
  parsed.URL = `${publicSiteOrigin()}/file/{regex:^(?:https?://[^/]+/)?(?:file/)?([A-Za-z0-9_-]+)|1}/preview`

  // Ownership and provenance are separate fields.  Keeping the account name
  // canonical here prevents the Admin library from rendering both a
  // "name (ShareX)" label and a ShareX badge for the same upload.
  const uploaderLabel = await uploaderIdentity()
  const replaceUploaderSyntax = (value: string): string => value
    .replace(/\$uploader[^$]*\$/gi, uploaderLabel)
    .replace(/%uploader%/gi, uploaderLabel)
    .replace(/\{uploader[^}]*\}/gi, uploaderLabel)
  const sanitizeUploaderSyntax = (value: unknown): unknown => {
    if (typeof value === 'string') return replaceUploaderSyntax(value)
    if (Array.isArray(value)) return value.map((item) => sanitizeUploaderSyntax(item))
    if (value && typeof value === 'object') {
      const next: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        next[key] = sanitizeUploaderSyntax(item)
      }
      return next
    }
    return value
  }

  const rawArgs = parsed.Arguments && typeof parsed.Arguments === 'object' && !Array.isArray(parsed.Arguments)
    ? { ...(parsed.Arguments as Record<string, unknown>) }
    : {}
  const args: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawArgs)) {
    const normalizedKey = key.toLowerCase()
    if (normalizedKey === 'uploader' || normalizedKey === 'meta' || normalizedKey === 'source') continue
    args[key] = sanitizeUploaderSyntax(value)
  }
  // ShareX parses argument values through its own placeholder engine before upload.
  // Keep uploader/source as flat multipart fields instead of embedding JSON in `meta`.
  args.uploader = uploaderLabel
  args.source = 'ShareX'
  parsed.Arguments = args

  return new Blob([JSON.stringify(parsed, null, 2)], { type: 'application/json' })
}

export function isShareXEnabled(): boolean {
  return SHAREX_ENABLED
}

// ── File API ────────────────────────────────────────────────────────────────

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
  // Always revalidate authenticated list responses with the server while allowing
  // ETag / 304 Not Modified revalidation.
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

function pasteUploadUrl(): string {
  return `${getPasteApiBase()}/`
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
    'url',
    'file_url',
    'link',
    'href',
    'location',
    'path',
    'target',
    'file',
    'file_name',
    'filename',
    'name',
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

/** The configured per-file limit in bytes, or 0 when uploads are unlimited. */
function uploadSizeLimit(): number {
  if (!runtimePublicSettings || runtimePublicSettings.file_size_limit_unlimited) return 0
  return Math.max(0, Number(runtimePublicSettings.file_size_limit_bytes) || 0)
}

/** Explains why `file` would be refused by the server, before any bytes are sent. */
export function uploadLimitError(file: File, encrypted: boolean): string | null {
  const limit = uploadSizeLimit()
  // The server limits the stored size, which is the ciphertext when encrypting.
  if (!limit || (encrypted ? minimumEncryptedSize(file.size) : file.size) <= limit) return null
  return `${file.name} (${formatBytes(file.size)}) exceeds the ${formatBytes(limit)} file size limit${encrypted ? ' once encrypted' : ''}.`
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
  const expiry = options.expiry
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
  if (expiry) headers.expire = expiry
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

function jsonErrorDetail(body: string): string {
  try {
    const payload = JSON.parse(body) as { detail?: unknown; message?: unknown }
    const detail = payload.detail ?? payload.message
    if (typeof detail === 'string') return detail.trim()
    // Nest validation errors report a list of messages.
    if (Array.isArray(detail)) return detail.filter((item) => typeof item === 'string').join(', ')
  } catch {
    // Not JSON.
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
  // Proxies answer with HTML error pages, which are no use in a toast.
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
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'))
      return
    }
    const xhr = new XMLHttpRequest()
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => xhr.abort()
    signal?.addEventListener('abort', onAbort, { once: true })

    xhr.open('POST', pasteUploadUrl())
    xhr.timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
    for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value)
    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) {
        onProgress?.({ phase: 'uploading', percent: 10 })
        return
      }
      onProgress?.({ phase: 'uploading', percent: Math.max(1, Math.min(99, Math.round((event.loaded / event.total) * 100))) })
    }
    // The server may still spend minutes storing a large file after the last byte.
    xhr.upload.onload = () => onProgress?.({ phase: 'processing', percent: 100 })
    xhr.onload = () => {
      cleanup()
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.responseText)
        return
      }
      // A private-mode deployment rejects an invalid token outright; a
      // public-mode one instead silently accepts the upload as anonymous
      // (verifyStoredSession() at boot is what catches that case instead).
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
  '',
  'application/octet-stream',
  'binary/octet-stream',
  'application/force-download',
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
  const candidates = [
    meta?.download_name,
    meta?.display_name,
    fallback,
    meta?.file_name,
  ]
  for (const candidate of candidates) {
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
  const candidates = [
    meta?.download_name,
    meta?.display_name,
    fallback,
    meta?.file_name,
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const inferred = inferMimeTypeFromFileName(candidate)
    if (inferred) return inferred
  }
  return reported || 'application/octet-stream'
}

export async function getPublicFileMeta(fileName: string, includeAuth = false): Promise<PublicFileMeta> {
  const encodedName = encodeURIComponent(fileName)
  const metaCacheBust = typeof import.meta.env !== 'undefined' ? import.meta.env.VITE_PUBLIC_META_CACHE_BUST : undefined
  const cacheBust = metaCacheBust === '1'
    ? `?cb=${Date.now().toString(36)}`
    : ''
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
      // A public preview remains usable when a separately configured API host is unavailable.
    }
  }
  throw new Error(notFound ? 'File not found or expired' : lastError)
}

function safeWindowOrigin(): string {
  return typeof window !== 'undefined' && window.location ? window.location.origin : ''
}

export function publicSiteOrigin(origin = safeWindowOrigin()): string {
  // A live server/API setting takes precedence over a build-time fallback so
  // copied public links stay paired with the API the browser is using.
  const runtimeApi = runtimeBaseApi()
  if (runtimeApi) return publicOriginFromApiOrigin(sanitizePublicOrigin(runtimeApi) ?? origin)
  if (PUBLIC_SITE_ORIGIN) {
    const configured = sanitizePublicOrigin(PUBLIC_SITE_ORIGIN)
    if (configured) return configured
  }
  return publicOriginFromApiOrigin(sanitizePublicOrigin(getPasteApiBase()) ?? origin)
}

export function publicFileUrl(fileName: string, origin = publicSiteOrigin()): string {
  return `${origin}/${publicPathFromFileName(fileName)}`
}

export function encodeFileToken(filename: string): string {
  return encodeFileTokenFromName(filename)
}

export function decodeFileToken(token: string): string {
  return decodeLegacyOrModernFileToken(token)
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
  // Keep in-app requests on the active API base so custom and split-host API
  // settings continue to work, while publicRawFileUrl() uses the share host.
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
  const trimmed = path.trim()
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  const base = authBase.replace(/\/$/, '')
  if (trimmed.startsWith('/auth/')) {
    return `${base}${trimmed.slice('/auth'.length)}`
  }
  return `${base}${trimmed.startsWith('/') ? trimmed : `/${trimmed}`}`
}

export function adminUploadContentUrl(path: string): string {
  return `${AUTH_API}/admin/uploads/content?path=${encodeURIComponent(path)}`
}

export async function adminUploadStreamUrl(path: string): Promise<string> {
  const data = await adminRequest<{ stream_token?: string }>(
    '/uploads/stream-token',
    {
      method: 'POST',
      body: JSON.stringify({ path }),
    },
    'Could not start media stream',
  )
  const token = String(data?.stream_token ?? '').trim()
  if (!token) throw new Error('Could not start media stream')
  return `${adminUploadContentUrl(path)}&stream_token=${encodeURIComponent(token)}`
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
  const bases = [
    FILE_RESOLVE_BASE,
    '/resolve',
    '/api/resolve',
  ].filter((base, index, all): base is string => !!base && all.indexOf(base) === index)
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
      // A SPA fallback or another non-JSON resolver response should not block
      // the next compatible resolver endpoint.
      lastError = 'Could not resolve the file URL'
    }
  }
  throw new Error(sawNotFound ? 'File not found or expired' : lastError)
}

export async function resolveFileName(tokenOrFileName: string, origin = publicSiteOrigin()): Promise<string> {
  const resolved = await resolveFileLookup(tokenOrFileName, origin)
  return resolved.fileName
}


export interface AdminUpload {
  path: string
  owner: string | null
  file_name: string | null
  display_name: string | null
  uploader: string | null
  source: string | null
  size_bytes: number
  created_at: number | null
  expires_at: number | null
  expired: boolean
  content_type: string | null
  password_salt?: string | null
}

export interface AdminUser {
  username: string
  created_at: number
  is_admin: boolean
  suspended_at: number | null
  suspended_reason: string | null
  upload_token_preview: string
  upload_count: number
  disk_usage_bytes: number
}

export interface WebhookFailureSummary {
  failing_webhook_ids: number[]
  dismissible_webhook_ids: number[]
  active_failing_count: number
  dismissible_count: number
  total_undismissed: number
  has_orphaned_failures: boolean
  can_dismiss_all: boolean
  can_dismiss_resolved: boolean
}

export interface WebhookTestResult {
  detail: string
  delivered: boolean
  status?: 'delivered' | 'failed'
  status_code?: number | null
  error?: string | null
  delivery_id?: number
}

export interface AdminDashboard {
  total_disk_usage_bytes: number
  upload_count: number
  user_count: number
  suspended_user_count: number
  admin_count: number
  users: AdminUser[]
  recent_uploads: AdminUpload[]
  recent_audit: AdminAuditEntry[]
  failed_webhook_deliveries: WebhookDelivery[]
  webhook_failure_summary?: WebhookFailureSummary
  config_status: Record<string, unknown>
  warnings: string[]
}

export interface AdminSettings {
  app_name?: string
  public_title?: string
  registration_enabled?: string
  file_size_limit_bytes?: string
  file_size_limit_unlimited?: string
  upload_access_mode?: string
  passkeys_enabled?: string
  base_api_url?: string
  turnstile_enabled?: string
  turnstile_site_key?: string
  turnstile_secret_configured?: string
  accent_color?: string
  logo_type?: string
  logo_preset?: string
  branding_logo?: string
}

export interface PublicAdminSettings {
  app_name: string
  public_title: string
  registration_enabled: boolean
  base_api_url?: string
  file_size_limit_bytes: number
  file_size_limit_unlimited: boolean
  upload_access_mode: 'private' | 'public'
  passkeys_enabled: boolean
  turnstile_site_key?: string
  turnstile_required?: boolean
  accent_color?: string
  logo_type?: string
  logo_preset?: string
  branding_logo?: string
}

export interface AdminWebhook {
  id: number
  url: string
  events: string[]
  enabled: boolean
  secret_configured: boolean
  secret_preview: string | null
  created_at: number
  updated_at: number
  updated_by: string | null
  currently_failing?: boolean
  undismissed_failure_count?: number
  failures_dismissible?: boolean
  last_delivery_status?: string | null
  last_delivery_at?: number | null
  last_delivery_status_code?: number | null
  last_delivery_error?: string | null
}

export interface WebhookDelivery {
  id: number
  webhook_id: number | null
  event: string
  status: string
  status_code: number | null
  error: string | null
  created_at: number
  delivered_at: number | null
  dismissed_at?: number | null
}

export interface AdminAuditEntry {
  id: number
  created_at: number
  actor: string | null
  action: string
  target: string | null
  status: string
  reason: string | null
}

export interface AdminClaimStatus {
  admin_exists: boolean
  pending_claim: boolean
  claim_available: boolean
}

export interface AdminRegistrationToken {
  token_ref: string
  label: string
  created_at: number
  expires_at: number | null
  revoked_at: number | null
  status: 'available' | 'used' | 'expired' | 'revoked'
  used_by: string | null
  used_at: number | null
}

export interface AdminClaimInitResponse {
  token: string | null
  expires_at: number | null
  detail: string
}

async function adminRequest<T>(path: string, options: RequestInit = {}, fallback = 'Admin request failed'): Promise<T> {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const headers = new Headers(options.headers)
  if (!headers.has('Content-Type') && options.body) headers.set('Content-Type', 'application/json')
  for (const [key, value] of Object.entries(jwtBearerHeader())) headers.set(key, value)
  const method = (options.method ?? 'GET').toString().toUpperCase()
  const response = await fetchWithTimeout(`${AUTH_API}/admin${path}`, {
    cache: method === 'GET' ? 'no-cache' : 'no-store',
    ...options,
    headers,
  })
  if (!response.ok) {
    // 401 means the JWT itself is dead (expired/invalid/revoked) - safe to
    // clear. 403 means a valid session lacks permission (suspended, not an
    // admin) and must be left alone; clearing there would log out someone
    // whose credentials are perfectly fine.
    if (response.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(response, fallback))
  }
  return readJson<T>(response, fallback)
}

export async function adminPublicSettings(): Promise<PublicAdminSettings> {
  const response = await fetchWithTimeout(`${AUTH_API}/admin/public-settings`, { cache: 'no-cache' })
  if (!response.ok) throw new Error(await responseDetail(response, 'Could not load public settings'))
  return readJson<PublicAdminSettings>(response, 'Could not load public settings')
}

export async function adminClaimStatus(): Promise<AdminClaimStatus> {
  requireAuthEnabled()
  const response = await fetchWithTimeout(`${AUTH_API}/admin/claim/status`)
  if (!response.ok) throw new Error(await responseDetail(response, 'Could not load admin claim status'))
  return readJson<AdminClaimStatus>(response, 'Could not load admin claim status')
}

export async function adminClaim(claimToken: string, username: string, password: string, uploadToken = '') {
  requireAuthEnabled()
  const response = await fetchWithTimeout(`${AUTH_API}/admin/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ claim_token: claimToken, username, password, upload_token: uploadToken || undefined }),
  })
  if (!response.ok) throw new Error(await responseDetail(response, 'Admin claim failed'))
  const data = await readJson<AuthSessionResponse>(response, 'Admin claim failed')
  saveAuthSession(data, true)
  return data
}

export function adminDashboard() {
  return adminRequest<AdminDashboard>('/dashboard', {}, 'Could not load admin dashboard')
}

export function adminUsers() {
  return adminRequest<AdminUser[]>('/users', {}, 'Could not load users')
}

export function adminCreateUser(payload: { username: string; password: string; upload_token?: string; is_admin?: boolean }) {
  return adminRequest<{ detail: string; username: string; upload_token: string }>('/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, 'Could not create user')
}

export function adminCreateRegistrationToken(payload: { label?: string; ttl_seconds?: number }) {
  return adminRequest<{ detail: string; token: string; label: string; expires_at: number | null }>('/registration-tokens', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, 'Could not create registration token')
}

export function adminListRegistrationTokens() {
  return adminRequest<AdminRegistrationToken[]>('/registration-tokens', {}, 'Could not load registration tokens')
}

export function adminRevokeRegistrationToken(tokenRef: string) {
  return adminRequest<{ detail: string }>(`/registration-tokens/${encodeURIComponent(tokenRef)}`, {
    method: 'DELETE',
  }, 'Could not revoke registration token')
}

export function adminClearRegistrationTokenHistory() {
  return adminRequest<{ detail: string; removed: number }>('/registration-tokens/history', {
    method: 'DELETE',
  }, 'Could not clear registration token history')
}

export function adminUpdateUser(username: string, payload: { suspended?: boolean; suspension_reason?: string; is_admin?: boolean }) {
  return adminRequest<{ detail: string }>(`/users/${encodeURIComponent(username)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }, 'Could not update user')
}

export function adminRotateUserToken(username: string, token = '') {
  return adminRequest<{ detail: string; upload_token: string }>(`/users/${encodeURIComponent(username)}/token`, {
    method: 'POST',
    body: JSON.stringify({ token: token || undefined }),
  }, 'Could not rotate user token')
}

export function adminDeleteUser(username: string, confirmation: string) {
  return adminRequest<{ detail: string }>(`/users/${encodeURIComponent(username)}`, {
    method: 'DELETE',
    body: JSON.stringify({ confirmation }),
  }, 'Could not delete user')
}

export function adminPurgeUserUploads(username: string, confirmation: string) {
  return adminRequest<{ detail: string; bytes_removed: number }>(`/users/${encodeURIComponent(username)}/purge`, {
    method: 'POST',
    body: JSON.stringify({ confirmation }),
  }, 'Could not purge user uploads')
}

export function adminUploads() {
  return adminRequest<AdminUpload[]>('/uploads', {}, 'Could not load uploads')
}

export function adminDeleteUpload(path: string) {
  return adminRequest<{ detail: string; bytes_removed: number }>(`/uploads?path=${encodeURIComponent(path)}`, {
    method: 'DELETE',
  }, 'Could not delete upload')
}

export function adminBulkDeleteUploads(paths: string[], confirmation: string) {
  return adminRequest<{ deleted: number; bytes_removed: number; errors: unknown[] }>('/uploads/bulk-delete', {
    method: 'POST',
    body: JSON.stringify({ paths, confirmation }),
  }, 'Could not bulk delete uploads')
}

export function adminPurgeExpired(confirmation: string) {
  return adminRequest<{ deleted: number; bytes_removed: number }>('/uploads/purge-expired', {
    method: 'POST',
    body: JSON.stringify({ confirmation }),
  }, 'Could not purge expired uploads')
}

export function adminSettings() {
  return adminRequest<AdminSettings>('/settings', {}, 'Could not load settings')
}

export function adminUpdateSettings(payload: { app_name?: string; public_title?: string; base_api_url?: string; registration_enabled?: boolean; file_size_limit_bytes?: number; file_size_limit_unlimited?: boolean; upload_access_mode?: 'private' | 'public'; passkeys_enabled?: boolean; turnstile_enabled?: boolean; turnstile_site_key?: string; turnstile_secret_key?: string; accent_color?: string; logo_type?: string; logo_preset?: string; branding_logo?: string }) {
  return adminRequest<AdminSettings>('/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  }, 'Could not update settings')
}

export function adminWebhooks() {
  return adminRequest<AdminWebhook[]>('/webhooks', {}, 'Could not load webhooks')
}

export function adminCreateWebhook(payload: { url: string; events: string[]; secret?: string; enabled?: boolean }) {
  return adminRequest<{ detail: string; id: number }>('/webhooks', {
    method: 'POST',
    body: JSON.stringify(payload),
  }, 'Could not create webhook')
}

export function adminUpdateWebhook(id: number, payload: { url?: string; events?: string[]; secret?: string; enabled?: boolean }) {
  return adminRequest<{ detail: string }>(`/webhooks/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  }, 'Could not update webhook')
}

export function adminDeleteWebhook(id: number) {
  return adminRequest<{ detail: string }>(`/webhooks/${id}`, {
    method: 'DELETE',
  }, 'Could not delete webhook')
}

export function adminTestWebhook(id: number) {
  return adminRequest<WebhookTestResult>(`/webhooks/${id}/test`, {
    method: 'POST',
  }, 'Could not test webhook')
}

export function adminDismissWebhookFailures(id: number) {
  return adminRequest<{ detail: string; dismissed: number; webhook_id: number }>(`/webhooks/${id}/dismiss-failures`, {
    method: 'POST',
  }, 'Could not dismiss webhook failures')
}

export function adminDismissAllWebhookFailures() {
  return adminRequest<{ detail: string; dismissed: number; remaining_active_failures: number; blocked_webhook_ids: number[] }>('/webhooks/failures/dismiss', {
    method: 'POST',
  }, 'Could not dismiss webhook failures')
}

export function adminWebhookDeliveries() {
  return adminRequest<WebhookDelivery[]>('/webhooks/deliveries', {}, 'Could not load webhook deliveries')
}

export function adminAuditLog() {
  return adminRequest<AdminAuditEntry[]>('/audit', {}, 'Could not load audit log')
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

export function isLoggedIn(): boolean {
  if (!isAuthEnabled()) return true
  void _authState.loggedIn
  void _authState.token
  return !!getToken()
}
