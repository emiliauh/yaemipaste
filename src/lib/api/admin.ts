import {
  AUTH_API,
  fetchWithTimeout,
  getJwt,
  handleConfirmedSessionInvalid,
  jwtBearerHeader,
  readJson,
  requireAuthEnabled,
  responseDetail,
  saveAuthSession,
  type AuthSessionResponse,
} from './client'
import { getDemoRuntimeHooks } from '../demo/hooks'
import { adminUploadContentUrl } from './files'

export interface AdminUpload {
  path: string
  owner: string | null
  file_name: string | null
  display_name?: string | null
  uploader?: string | null
  source?: string | null
  size_bytes: number
  created_at: number | null
  expires_at?: number | null
  expired: boolean
  content_type: string | null
  password_salt?: string | null
}

export interface AdminUploadsPageResponse {
  items: AdminUpload[]
  total: number
  owners: string[]
  page: number
  page_size: number
  server_paginated: boolean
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
  users?: AdminUser[]
  recent_uploads: AdminUpload[]
  recent_audit: AdminAuditEntry[]
  failed_webhook_deliveries: WebhookDelivery[]
  webhook_failure_summary?: WebhookFailureSummary
  config_status: Record<string, unknown>
  warnings?: string[]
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
  branding_logo_url?: string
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
  branding_logo_url?: string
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
    if (response.status === 401) handleConfirmedSessionInvalid(hadJwt)
    throw new Error(await responseDetail(response, fallback))
  }
  return readJson<T>(response, fallback)
}

export async function adminUploadStreamUrl(path: string): Promise<string> {
  const demoUrl = getDemoRuntimeHooks()?.resolveDirectMediaUrl(path)
  if (demoUrl) return demoUrl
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
  return adminRequest<AdminUpload[] | AdminUploadsPageResponse>('/uploads', {}, 'Could not load uploads')
    .then((data) => (Array.isArray(data) ? data : data.items))
}

export async function adminUploadsPage(params: {
  page: number
  pageSize: number
  q?: string
  owner?: string
  kind?: string
}): Promise<AdminUploadsPageResponse> {
  const qs = new URLSearchParams()
  qs.set('page', String(params.page))
  qs.set('page_size', String(params.pageSize))
  if (params.q?.trim()) qs.set('q', params.q.trim())
  if (params.owner && params.owner !== 'all') qs.set('owner', params.owner)
  if (params.kind && params.kind !== 'all') qs.set('kind', params.kind)
  const raw = await adminRequest<AdminUpload[] | AdminUploadsPageResponse>(
    `/uploads?${qs.toString()}`,
    {},
    'Could not load uploads',
  )
  if (Array.isArray(raw)) {
    const owners = Array.from(new Set(raw.map((item) => item.owner || item.uploader).filter((v): v is string => !!v))).sort()
    return { items: raw, total: raw.length, owners, page: 1, page_size: raw.length || params.pageSize, server_paginated: false }
  }
  return { ...raw, server_paginated: true }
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

export function adminUpdateSettings(payload: {
  app_name?: string
  public_title?: string
  base_api_url?: string
  registration_enabled?: boolean
  file_size_limit_bytes?: number
  file_size_limit_unlimited?: boolean
  upload_access_mode?: 'private' | 'public'
  passkeys_enabled?: boolean
  turnstile_enabled?: boolean
  turnstile_site_key?: string
  turnstile_secret_key?: string
  accent_color?: string
  logo_type?: string
  logo_preset?: string
  branding_logo?: string
}) {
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
  return adminRequest<WebhookDelivery[] | { items: WebhookDelivery[] }>('/webhooks/deliveries', {}, 'Could not load webhook deliveries')
    .then((data) => (Array.isArray(data) ? data : data.items))
}

export function adminAuditLog() {
  return adminRequest<AdminAuditEntry[] | { items: AdminAuditEntry[] }>('/audit', {}, 'Could not load audit log')
    .then((data) => (Array.isArray(data) ? data : data.items))
}
