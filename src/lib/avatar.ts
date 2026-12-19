import { ref } from 'vue'
import { authUpdateAvatar, getSessionMe, hasAccountAuth, registerSessionClearHook, resolveAuthAssetUrl } from './api'

export interface AvatarPrefs {
  /** Background color used while no picture is set (and behind it). */
  color: string
  /** Resized picture as a data URL, or null to show the username initials. */
  image: string | null
}

const AVATAR_KEY = 'yp_avatar'
const AVATAR_TILE_SIZE = 128
const MAX_SOURCE_BYTES = 5 * 1024 * 1024
const MAX_STORED_CHARS = 350_000

export const AVATAR_COLORS = [
  '#b45309',
  '#d97706',
  '#b91c1c',
  '#366356',
  '#1d4ed8',
  '#7c3aed',
  '#0f766e',
  '#57534e',
] as const

export const DEFAULT_AVATAR: AvatarPrefs = { color: AVATAR_COLORS[0], image: null }

function readStoredAvatar(): AvatarPrefs | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(AVATAR_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AvatarPrefs>
    if (typeof parsed.color !== 'string') return null
    if (parsed.image !== undefined && parsed.image !== null && typeof parsed.image !== 'string') return null
    return { color: parsed.color, image: parsed.image ?? null }
  } catch {
    return null
  }
}

const avatarPrefs = ref<AvatarPrefs>(readStoredAvatar() ?? DEFAULT_AVATAR)

function persistLocal(prefs: AvatarPrefs) {
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(AVATAR_KEY, JSON.stringify(prefs))
  }
}

/** Clears the reactive avatar state and its localStorage cache (called on logout). */
export function clearAvatarCache() {
  avatarPrefs.value = { ...DEFAULT_AVATAR }
  if (typeof window !== 'undefined' && 'localStorage' in window) {
    try {
      window.localStorage.removeItem(AVATAR_KEY)
    } catch {
      // ignore storage failures
    }
  }
}

registerSessionClearHook(clearAvatarCache)

/** Apply avatar prefs to the reactive store and the local cache. */
export function applyAvatar(prefs: AvatarPrefs) {
  avatarPrefs.value = { ...prefs }
  persistLocal(avatarPrefs.value)
}

/**
 * Load the server-side avatar for the signed-in account and apply it. This is
 * the source of truth, so the picture follows the account across devices.
 */
export async function loadAvatarFromServer() {
  if (typeof window === 'undefined') return
  if (!hasAccountAuth()) return
  try {
    const me = await getSessionMe()
    if (!me) return
    // Only override the local cache when the server actually has avatar
    // data. A fresh account (or a mock without avatar fields) must not
    // clobber a picture the user already chose in this browser.
    const serverAvatarUrl = typeof me.avatar_url === 'string' && me.avatar_url.trim()
      ? resolveAuthAssetUrl(me.avatar_url)
      : (typeof me.avatar_image === 'string' && me.avatar_image.trim() ? me.avatar_image : null)
    if (typeof me.avatar_color === 'string' && me.avatar_color && serverAvatarUrl) {
      applyAvatar({ color: me.avatar_color, image: serverAvatarUrl })
    } else if (serverAvatarUrl) {
      applyAvatar({ color: avatarPrefs.value.color, image: serverAvatarUrl })
    } else if (typeof me.avatar_color === 'string' && me.avatar_color) {
      applyAvatar({ color: me.avatar_color, image: avatarPrefs.value.image })
    }
  } catch {
    // Session/network failure: keep whatever is cached locally.
  }
}

export function useAvatar() {
  async function save(next: AvatarPrefs) {
    applyAvatar(next)
    if (hasAccountAuth()) {
      try {
        const updated = await authUpdateAvatar({ color: next.color, image: next.image })
        const url = typeof updated?.avatar_url === 'string' && updated.avatar_url.trim()
          ? resolveAuthAssetUrl(updated.avatar_url)
          : null
        if (url) applyAvatar({ color: next.color, image: url })
      } catch {
        // Non-fatal: the local copy is already updated; a later load re-syncs.
      }
    }
  }
  return { avatarPrefs, save }
}

/** Text painted inside the avatar tile when no picture is set. */
export function avatarGlyph(name: string): string {
  return name.slice(0, 2).toUpperCase()
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Could not read the image'))
    reader.readAsDataURL(file)
  })
}

/**
 * Loads a picture file, crops it to a square, downscales it to the avatar
 * tile size, and returns a compact PNG data URL that fits in localStorage.
 */
export async function readAvatarImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file')
  if (file.size > MAX_SOURCE_BYTES) throw new Error('Image is too large (max 5 MB)')

  const source = await readFileAsDataUrl(file)
  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('Could not read the image'))
    img.src = source
  })

  const canvas = document.createElement('canvas')
  canvas.width = AVATAR_TILE_SIZE
  canvas.height = AVATAR_TILE_SIZE
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Could not prepare the image')

  // Center-crop the source into a square before scaling.
  const side = Math.min(image.width, image.height)
  const sx = (image.width - side) / 2
  const sy = (image.height - side) / 2
  context.drawImage(image, sx, sy, side, side, 0, 0, AVATAR_TILE_SIZE, AVATAR_TILE_SIZE)

  const resized = canvas.toDataURL('image/png')
  if (resized.length > MAX_STORED_CHARS) throw new Error('Image is too large after resizing')
  return resized
}
