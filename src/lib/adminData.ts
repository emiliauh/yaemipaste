import {
  adminAuditLog,
  adminDashboard,
  adminSettings,
  adminUploads,
  adminUsers,
  adminWebhookDeliveries,
  adminWebhooks,
  registerSessionClearHook,
  type AdminAuditEntry,
  type AdminDashboard,
  type AdminSettings,
  type AdminUpload,
  type AdminUser,
  type AdminWebhook,
  type WebhookDelivery,
} from './api'

export type AdminScope = 'overview' | 'users' | 'uploads' | 'settings' | 'webhooks' | 'audit'

export interface AdminDataSnapshot {
  dashboard: AdminDashboard
  users: AdminUser[]
  uploads: AdminUpload[]
  settings: AdminSettings
  webhooks: AdminWebhook[]
  deliveries: WebhookDelivery[]
  audit: AdminAuditEntry[]
}

const ALL_ADMIN_SCOPES: AdminScope[] = ['overview', 'users', 'uploads', 'settings', 'webhooks', 'audit']

let cached: AdminDataSnapshot | null = null
let inflight: Promise<AdminDataSnapshot> | null = null
let scopedCache: Partial<AdminDataSnapshot> = {}
const loadedScopes = new Set<AdminScope>()
const scopeInflight = new Map<AdminScope, Promise<Partial<AdminDataSnapshot>>>()
let cacheEpoch = 0

function maybePromoteFullSnapshot(): AdminDataSnapshot | null {
  if (
    scopedCache.dashboard
    && scopedCache.users
    && scopedCache.uploads
    && scopedCache.settings
    && scopedCache.webhooks
    && scopedCache.deliveries
    && scopedCache.audit
  ) {
    cached = {
      dashboard: scopedCache.dashboard,
      users: scopedCache.users,
      uploads: scopedCache.uploads,
      settings: scopedCache.settings,
      webhooks: scopedCache.webhooks,
      deliveries: scopedCache.deliveries,
      audit: scopedCache.audit,
    }
    return cached
  }
  return null
}

export function clearAdminDataCache(): void {
  cacheEpoch += 1
  cached = null
  inflight = null
  scopedCache = {}
  loadedScopes.clear()
  scopeInflight.clear()
}

registerSessionClearHook(clearAdminDataCache)

export function peekAdminData(): AdminDataSnapshot | null {
  return cached
}

export function peekAdminScope(): Partial<AdminDataSnapshot> {
  return { ...scopedCache }
}

export function updateCachedAdminUploads(uploads: AdminUpload[]) {
  scopedCache = { ...scopedCache, uploads }
  if (cached) cached = { ...cached, uploads }
}

/**
 * Loads only the endpoints needed by a specific admin tab, deduplicating
 * concurrent requests per scope and caching until invalidated or forced.
 */
export function loadAdminScope(scope: AdminScope, force = false): Promise<Partial<AdminDataSnapshot>> {
  if (!force && loadedScopes.has(scope)) {
    return Promise.resolve({ ...scopedCache })
  }
  const existing = scopeInflight.get(scope)
  if (!force && existing) {
    return existing
  }

  const epoch = cacheEpoch
  const fetchScope = async (): Promise<Partial<AdminDataSnapshot>> => {
    if (scope === 'overview') {
      const dashboard = await adminDashboard()
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, dashboard }
    } else if (scope === 'users') {
      const users = await adminUsers()
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, users }
    } else if (scope === 'uploads') {
      const uploads = await adminUploads()
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, uploads }
    } else if (scope === 'settings') {
      const settings = await adminSettings()
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, settings }
    } else if (scope === 'webhooks') {
      const [webhooks, deliveries] = await Promise.all([adminWebhooks(), adminWebhookDeliveries()])
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, webhooks, deliveries }
    } else if (scope === 'audit') {
      const audit = await adminAuditLog()
      if (epoch === cacheEpoch) scopedCache = { ...scopedCache, audit }
    }

    if (epoch === cacheEpoch) {
      loadedScopes.add(scope)
      maybePromoteFullSnapshot()
    }
    return { ...scopedCache }
  }

  const promise = fetchScope().finally(() => {
    if (scopeInflight.get(scope) === promise) {
      scopeInflight.delete(scope)
    }
  })
  scopeInflight.set(scope, promise)
  return promise
}

/** Refreshes a targeted subset of admin scopes in parallel. */
export async function refreshAdminScopes(
  scopes: AdminScope[],
  force = true,
): Promise<Partial<AdminDataSnapshot>> {
  const unique = scopes.filter((scope, index, all) => all.indexOf(scope) === index)
  if (!unique.length) return { ...scopedCache }
  await Promise.all(unique.map((scope) => loadAdminScope(scope, force)))
  return { ...scopedCache }
}

/** Prefetches only the lightweight admin overview scope ahead of navigation. */
export function prefetchAdminData(): Promise<Partial<AdminDataSnapshot>> {
  return loadAdminScope('overview', false)
}

export function loadAdminData(force = false): Promise<AdminDataSnapshot> {
  if (!force && cached) return Promise.resolve(cached)
  if (!force && inflight) return inflight
  const epoch = cacheEpoch
  const promise = refreshAdminScopes(ALL_ADMIN_SCOPES, force).then((snapshot) => {
    const full = maybePromoteFullSnapshot()
    if (full) return full
    return {
      dashboard: snapshot.dashboard!,
      users: snapshot.users!,
      uploads: snapshot.uploads!,
      settings: snapshot.settings!,
      webhooks: snapshot.webhooks!,
      deliveries: snapshot.deliveries!,
      audit: snapshot.audit!,
    }
  }).finally(() => {
    if (inflight === promise && epoch === cacheEpoch) inflight = null
    else if (inflight === promise) inflight = null
  })
  inflight = promise
  return promise
}
