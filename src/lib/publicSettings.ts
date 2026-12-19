import { computed, readonly, ref } from 'vue'
import { adminPublicSettings, applyRuntimePublicSettings, resolveAuthAssetUrl, type PublicAdminSettings } from './api'
import { applyBranding, persistBrandingTitle, readCachedBrandingTitle } from './branding'

const cachedTitle = readCachedBrandingTitle()

const FALLBACK_SETTINGS: PublicAdminSettings = {
  app_name: cachedTitle || 'yaemipaste',
  public_title: cachedTitle || 'yaemipaste',
  registration_enabled: true,
  base_api_url: '',
  turnstile_site_key: '',
  turnstile_required: false,
  file_size_limit_bytes: 0,
  file_size_limit_unlimited: false,
  upload_access_mode: 'private',
  passkeys_enabled: false,
  accent_color: undefined,
  logo_type: undefined,
  logo_preset: undefined,
  branding_logo_url: undefined,
  branding_logo: undefined,
}

const BRANDING_CACHE_KEY = 'yp_branding'

const publicSettings = ref<PublicAdminSettings>({ ...FALLBACK_SETTINGS })
let loaded = false
let inflight: Promise<PublicAdminSettings> | null = null

export function hasCachedPublicSettings(): boolean {
  if (typeof window === 'undefined' || !('localStorage' in window)) return false
  try {
    return !!window.localStorage.getItem(BRANDING_CACHE_KEY)
  } catch {
    return false
  }
}

function applyDocumentTitle(settings: PublicAdminSettings) {
  if (typeof document === 'undefined') return
  const title = settings.public_title?.trim() || settings.app_name?.trim() || FALLBACK_SETTINGS.public_title
  persistBrandingTitle(title)
}

export function usePublicSettings() {
  async function refreshPublicSettings(force = false): Promise<PublicAdminSettings> {
    if (loaded && !force) return publicSettings.value
    if (inflight && !force) return inflight
    const request = adminPublicSettings()
      .then((settings) => {
        const resolvedLogoUrl = settings.branding_logo_url
          ? (resolveAuthAssetUrl(settings.branding_logo_url) ?? settings.branding_logo_url)
          : undefined
        publicSettings.value = {
          ...FALLBACK_SETTINGS,
          ...settings,
          branding_logo_url: resolvedLogoUrl,
          app_name: settings.app_name?.trim() || FALLBACK_SETTINGS.app_name,
          public_title: settings.public_title?.trim() || settings.app_name?.trim() || FALLBACK_SETTINGS.public_title,
        }
        applyRuntimePublicSettings(publicSettings.value)
        applyBranding(publicSettings.value)
        loaded = true
        applyDocumentTitle(publicSettings.value)
        return publicSettings.value
      })
      .catch(() => {
        // Keep `loaded` false so transient boot errors retry cleanly on next navigation.
        if (typeof document !== 'undefined' && !document.title) {
          document.title = FALLBACK_SETTINGS.public_title
        }
        return publicSettings.value
      })
      .finally(() => {
        if (inflight === request) inflight = null
      })
    inflight = request
    return request
  }

  return {
    publicSettings: readonly(publicSettings),
    appName: computed(() => publicSettings.value.app_name || FALLBACK_SETTINGS.app_name),
    publicTitle: computed(() => publicSettings.value.public_title || publicSettings.value.app_name || FALLBACK_SETTINGS.public_title),
    refreshPublicSettings,
  }
}
