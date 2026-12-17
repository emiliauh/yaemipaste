import { createRouter, createWebHistory } from 'vue-router'
import { encodeFileToken, getSessionMe, isAuthAdmin, isLoggedIn, rememberResolvedFileName } from '../lib/api'
import { rawFileNameFromPublicPath } from '../lib/e2ee'
import { isAuthEnabled } from '../lib/features'
import { usePublicSettings } from '../lib/publicSettings'

const { publicTitle, refreshPublicSettings } = usePublicSettings()
const adminView = () => import('../views/AdminView.vue')

const ADMIN_SECTION_TITLES: Record<string, string> = {
  overview: 'Admin · Overview',
  users: 'Admin · Users',
  uploads: 'Admin · Uploads',
  settings: 'Admin · Settings',
  webhooks: 'Admin · Webhooks',
  audit: 'Admin · Audit',
}

export function resolveRoutePageTitle(to: { path: string; params?: Record<string, unknown>; meta?: Record<string, unknown> }, siteTitle?: string): string {
  const base = (siteTitle ?? publicTitle.value).trim() || 'yaemipaste'
  if (to.path.startsWith('/admin')) {
    const section = typeof to.params?.section === 'string' ? to.params.section : ''
    const label = section ? (ADMIN_SECTION_TITLES[section] ?? 'Admin') : (to.path === '/admin/claim' ? 'Claim Admin' : 'Admin')
    return `${label} · ${base}`
  }
  const metaTitle = typeof to.meta?.title === 'string' ? to.meta.title.trim() : ''
  return metaTitle ? `${metaTitle} · ${base}` : base
}

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/',
      redirect: () => {
        // backward compat: old hash-based encrypted links (#/file?f=...&k=...)
        const hash = window.location.hash
        if (hash.startsWith('#/file?')) {
          const params = new URLSearchParams(hash.slice('#/file?'.length))
          const f = params.get('f')
          const k = params.get('k')
          if (f) rememberResolvedFileName(f)
          if (f && k) {
            if (k.startsWith('pw:')) return { path: `/file/${encodeFileToken(f)}+${k}/preview`, hash: '' }
            return { path: `/file/${encodeFileToken(f)}/preview`, hash: `#${encodeURIComponent(k)}` }
          }
          if (f) return { path: `/file/${encodeFileToken(f)}/preview`, hash: '' }
        }
        // backward compat: old hash-based public preview links (#/preview?p=...&f=...)
        if (hash.startsWith('#/preview?')) {
          const params = new URLSearchParams(hash.slice('#/preview?'.length))
          const p = params.get('p') ?? ''
          const f = params.get('f') ?? ''
          const filename = rawFileNameFromPublicPath(p || f)
          if (filename) {
            rememberResolvedFileName(filename)
            return { path: `/file/${encodeFileToken(filename)}/preview`, hash: '' }
          }
        }
        return '/files'
      },
    },
    { path: '/login', component: () => import('../views/LoginView.vue'), meta: { title: 'Log in', transition: 'login-fade' } },
    { path: '/register', component: () => import('../views/RegisterView.vue'), meta: { title: 'Create account', transition: 'login-fade' } },
    {
      path: '/account-settings',
      component: () => import('../views/AccountSettingsView.vue'),
      meta: { title: 'Account settings', requiresAuth: isAuthEnabled(), workspace: true },
    },
    { path: '/admin/claim', component: () => import('../views/AdminClaimView.vue'), meta: { title: 'Claim Admin' } },
    {
      path: '/admin',
      component: adminView,
      meta: { title: 'Admin', requiresAuth: isAuthEnabled(), requiresAdmin: true, workspace: true },
    },
    {
      path: '/admin/:section(overview|users|uploads|settings|webhooks|audit)',
      component: adminView,
      meta: { title: 'Admin', requiresAuth: isAuthEnabled(), requiresAdmin: true, workspace: true },
    },
    { path: '/file/:filekey/preview', component: () => import('../views/FileView.vue'), meta: { title: 'File preview' } },
    { path: '/file/:filekey/raw', component: () => import('../views/RawRedirectView.vue'), meta: { title: 'Opening file' } },
    { path: '/file/:filekey/download', component: () => import('../views/DownloadRedirectView.vue'), meta: { title: 'Downloading file' } },
    {
      path: '/view/:filename',
      redirect: (to) => {
        const filename = String(to.params.filename)
        rememberResolvedFileName(filename)
        return `/file/${encodeFileToken(filename)}/preview`
      },
    },
    {
      path: '/files',
      component: () => import('../views/DashboardView.vue'),
      meta: { title: 'Files', requiresAuth: isAuthEnabled(), workspace: true },
    },
    {
      path: '/history',
      component: () => import('../views/DashboardView.vue'),
      meta: { title: 'History', workspace: true },
    },
    // backward compat: old /{id}/file.ext style direct URLs
    {
      path: '/:id/:tail',
      redirect: (to) => {
        const id = String(to.params.id)
        const tail = String(to.params.tail)
        const filename = rawFileNameFromPublicPath(`${id}/${tail}`)
        if (filename) {
          rememberResolvedFileName(filename)
          return `/file/${encodeFileToken(filename)}/preview`
        }
        return '/files'
      },
    },
    // backward compat: single-segment filenames like /name.ext
    {
      path: '/:pathMatch(.*)*',
      redirect: (to) => {
        const seg = (to.params.pathMatch as string[]).join('/')
        if (seg && seg.includes('.') && !seg.includes('/')) {
          rememberResolvedFileName(seg)
          return `/file/${encodeFileToken(seg)}/preview`
        }
        return '/files'
      },
    },
  ],
})

const PUBLIC_GUEST_PATHS = new Set(['/files', '/history'])

router.beforeEach(async (to) => {
  const normalizedPath = to.path.replace(/\/+$/, '') || '/'
  if (normalizedPath === '/files' && to.query.tab === 'history') return '/history'
  if (!isAuthEnabled() && to.path === '/history') return '/files'
  if (!isAuthEnabled() && (to.path === '/login' || to.path === '/register' || to.path === '/account-settings' || to.path.startsWith('/admin'))) return '/files'
  if (PUBLIC_GUEST_PATHS.has(to.path) && to.meta.requiresAuth && !isLoggedIn()) {
    const settings = await refreshPublicSettings()
    if (settings.upload_access_mode === 'public') return
  }
  if (to.meta.requiresAuth && !isLoggedIn()) return '/login'
  if (to.meta.requiresAdmin) {
    // Use deduplicated/cached getSessionMe() instead of hitting /auth/me on every admin tab switch.
    const me = await getSessionMe()
    if (me ? !me.is_admin : !isAuthAdmin()) return '/files'
  }
})

router.afterEach((to) => {
  if (typeof document !== 'undefined') {
    document.title = resolveRoutePageTitle(to)
  }
})

const CHUNK_RELOAD_GUARD_KEY = 'yp_chunk_reload_at'

router.onError((error, to) => {
  const message = String((error as { message?: unknown })?.message ?? error ?? '')
  const isChunkError = /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i.test(message)
  if (!isChunkError || typeof window === 'undefined') return
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY) ?? 0)
    if (Date.now() - last > 15_000) {
      sessionStorage.setItem(CHUNK_RELOAD_GUARD_KEY, String(Date.now()))
      window.location.assign(to.fullPath || window.location.href)
    }
  } catch {
    // ignore storage failures
  }
})

export default router
