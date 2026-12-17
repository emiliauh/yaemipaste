import { ref } from 'vue'

export type ThemeMode = 'system' | 'light' | 'dark'
export type AppliedTheme = 'light' | 'dark'

const THEME_KEY = 'rp_theme_mode'
const DARK_QUERY = '(prefers-color-scheme: dark)'

const themeMode = ref<ThemeMode>('system')
const appliedTheme = ref<AppliedTheme>('dark')

let mediaQuery: MediaQueryList | null = null
let initialized = false

function resolveTheme(mode: ThemeMode): AppliedTheme {
  if (mode === 'system') {
    if (mediaQuery) return mediaQuery.matches ? 'dark' : 'light'
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
    }
    return 'dark'
  }
  return mode
}

function syncColorSchemeMeta(theme: AppliedTheme) {
  if (typeof document === 'undefined') return
  let meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
  if (!meta && document.head) {
    meta = document.createElement('meta')
    meta.name = 'color-scheme'
    document.head.appendChild(meta)
  }
  if (meta) meta.content = theme === 'dark' ? 'dark' : 'light'
}

function applyTheme(theme: AppliedTheme) {
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
  syncColorSchemeMeta(theme)
  appliedTheme.value = theme
}

function handleSystemChange() {
  if (themeMode.value !== 'system') return
  applyTheme(resolveTheme('system'))
}

function readStoredMode(): ThemeMode {
  const value = localStorage.getItem(THEME_KEY)
  if (value === 'light' || value === 'dark' || value === 'system') return value
  return 'system'
}

export function setThemeMode(mode: ThemeMode) {
  themeMode.value = mode
  localStorage.setItem(THEME_KEY, mode)
  applyTheme(resolveTheme(mode))
}

export function initTheme() {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  mediaQuery = window.matchMedia(DARK_QUERY)
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', handleSystemChange)
  } else if (typeof mediaQuery.addListener === 'function') {
    mediaQuery.addListener(handleSystemChange)
  }
  const mode = readStoredMode()
  themeMode.value = mode
  applyTheme(resolveTheme(mode))
}

export function useTheme() {
  return {
    themeMode,
    appliedTheme,
    setThemeMode,
  }
}
