import './lib/promiseWithResolvers'
import './style.css'
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import router from './router'
import { getSessionMe, isOnline } from './lib/api'
import { initTheme } from './lib/theme'
import { applyCachedBranding } from './lib/branding'
import { loadAvatarFromServer } from './lib/avatar'
import { hasCachedPublicSettings, usePublicSettings } from './lib/publicSettings'
import { useNotificationStore } from './stores/notifications'

export { isOnline }

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (typeof error === 'object' && error !== null && 'name' in error) {
    return (error as { name?: unknown }).name === 'AbortError'
  }
  return false
}

function formatUnhandledError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim()
  if (typeof error === 'string' && error.trim()) return error.trim()
  return fallback
}

initTheme()
// Fast path: restore the last-applied accent/favicon synchronously.
applyCachedBranding()

const pinia = createPinia()
const app = createApp(App).use(pinia).use(router)

app.config.errorHandler = (err, _instance, info) => {
  if (isAbortError(err)) return
  console.error('Unhandled application error', info, err)
  useNotificationStore(pinia).push(formatUnhandledError(err, 'An unexpected error occurred'), 'error')
}

if (typeof window !== 'undefined') {
  window.addEventListener('unhandledrejection', (event) => {
    if (isAbortError(event.reason)) {
      event.preventDefault()
      return
    }
    console.error('Unhandled promise rejection', event.reason)
    useNotificationStore(pinia).push(formatUnhandledError(event.reason, 'An unexpected error occurred'), 'error')
  })
}

async function boot() {
  if (import.meta.env.VITE_DEMO_MODE === '1' || import.meta.env.VITE_DEMO_MODE === 'true') {
    const { installDemoRuntime } = await import('./lib/demo/runtime')
    await installDemoRuntime()
  }
  const { refreshPublicSettings } = usePublicSettings()
  if (hasCachedPublicSettings()) {
    // Mount immediately with cached branding and revalidate public settings in background.
    void refreshPublicSettings()
  } else {
    // Block initial mount briefly when no cached branding exists so themed colors apply before first paint.
    await Promise.race([
      refreshPublicSettings(),
      new Promise((resolve) => setTimeout(resolve, 1500)),
    ])
  }

  app.mount('#app')

  // Single deduplicated /auth/me call verifies the session, hydrates identity, and syncs avatar.
  void getSessionMe().then(() => loadAvatarFromServer())
}
void boot()
