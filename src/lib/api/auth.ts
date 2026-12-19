import {
  AUTH_API,
  SHAREX_ENABLED,
  _authState,
  clearAuthTokens,
  fetchWithTimeout,
  getAuthUsername,
  getJwt,
  getRememberPreference,
  handleConfirmedSessionInvalid,
  hasAccountAuth,
  isAuthAdmin,
  isAuthEnabled,
  jwtBearerHeader,
  notifySessionMeInvalidate,
  onSessionMeInvalidate,
  publicSiteOrigin,
  readJson,
  requireAuthEnabled,
  resolveAuthAssetUrl,
  responseDetail,
  saveAuthSession,
  writeAuthUsername,
  type AuthMe,
  type AuthSessionResponse,
} from './client'

const SESSION_ME_TTL_MS = 60_000

let sessionMeCache: { data: AuthMe; fetchedAt: number } | null = null
let sessionMeInflight: Promise<AuthMe> | null = null
let sessionMeEpoch = 0

onSessionMeInvalidate(() => {
  sessionMeEpoch += 1
  sessionMeCache = null
  sessionMeInflight = null
})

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

function resolveAvatarFromMe(data: AuthMe): string | null {
  if (typeof data.avatar_url === 'string' && data.avatar_url.trim()) {
    return resolveAuthAssetUrl(data.avatar_url)
  }
  if (typeof data.avatar_image === 'string' && data.avatar_image.trim()) {
    return data.avatar_image
  }
  return null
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
  _authState.avatarImage = resolveAvatarFromMe(data)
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
    if (sessionMeInflight === request) sessionMeInflight = null
  })
  sessionMeInflight = request
  return request
}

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

export async function verifyStoredSession(): Promise<void> {
  await getSessionMe()
}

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
  const r = await fetchWithTimeout(`${AUTH_API}/password/change`, {
    method: 'POST',
    headers: {
      ...jwtBearerHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      old_password: currentPassword,
      new_password: nextPassword,
    }),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not change password'))
  }
  notifySessionMeInvalidate()
}

export async function authLogoutAllDevices() {
  requireAuthEnabled()
  const hadJwt = !!getJwt().trim()
  const r = await fetchWithTimeout(`${AUTH_API}/logout-all-devices`, {
    method: 'POST',
    headers: jwtBearerHeader(),
  })
  if (!r.ok) {
    if (r.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(r, 'Could not log out all devices'))
  }
  clearAuthTokens()
}

export interface AvatarPayload {
  color: string
  image: string | null
}

export async function authUpdateAvatar(payload: AvatarPayload): Promise<AuthMe> {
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
  const data = await readJson<AuthMe>(r, 'Could not save profile picture')
  _authState.avatarColor = payload.color
  _authState.avatarImage = resolveAvatarFromMe(data)
  notifySessionMeInvalidate()
  return data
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

export async function uploaderIdentity(): Promise<string> {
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
  parsed.URL = `${publicSiteOrigin()}/file/{regex:^(?:https?://[^/]+/)?(?:file/)?([A-Za-z0-9_-]+)|1}/preview`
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
  args.uploader = uploaderLabel
  args.source = 'ShareX'
  parsed.Arguments = args
  return new Blob([JSON.stringify(parsed, null, 2)], { type: 'application/json' })
}

export function isShareXEnabled(): boolean {
  return SHAREX_ENABLED
}
