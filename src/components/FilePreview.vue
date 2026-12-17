<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { adminUploadStreamUrl, browserFileUrl, downloadFileUrl, getAuthJwt, type PasteFile, fileUrl, formatBytes, publicFileUrl, publicRawFileUrl, shareUrl } from '../lib/api'
import { useDialogFocusTrap } from '../lib/dialogFocus'
import {
  BlobSpool,
  encryptedShareUrl,
  getStoredEncryptedFile,
  hasEncryptedMagic,
  passwordEncryptedShareUrl,
  resolveDecryptionKey,
  sanitizeDecryptedMimeType,
} from '../lib/e2ee'
import {
  BLOB_PREVIEW_MAX_BYTES,
  fetchAndDecryptEncryptedFile,
  fetchPayloadPrefix,
  sniffPayload,
} from '../lib/filePayload'
import { usePublicSettings } from '../lib/publicSettings'
import { isEditableEventTarget, useShortcuts } from '../lib/shortcuts'
import { useNotificationStore } from '../stores/notifications'

const props = defineProps<{
  file: PasteFile
  sourceUrl?: string
  displayName?: string
  mimeType?: string
  textContent?: string
  textTruncated?: boolean
  loading?: boolean
  passwordSalt?: string
  tooLarge?: boolean
}>()

const emit = defineEmits<{ close: []; download: [file: PasteFile] }>()

const notificationStore = useNotificationStore()
const { publicSettings, refreshPublicSettings } = usePublicSettings()

const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000
const EXPIRY_SUFFIX = '(?:\\.\\d{6,})?'
const IMAGE_EXT_RE = new RegExp(`\\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?|ico)${EXPIRY_SUFFIX}$`, 'i')
const VIDEO_EXT_RE = new RegExp(`\\.(mp4|webm|mov|avi|mkv|ogv|m4v|3gp)${EXPIRY_SUFFIX}$`, 'i')
const TEXT_EXT_RE = new RegExp(
  `\\.(txt|md|markdown|csv|log|json|xml|ya?ml|toml|ini|conf|cfg|js|ts|tsx|jsx|py|rs|go|java|c|cc|cpp|h|hpp|css|html?)${EXPIRY_SUFFIX}$`,
  'i',
)

const encryptedModalRef = ref<HTMLElement | null>(null)
const encryptedKeyInputRef = ref<HTMLInputElement | null>(null)
const previewModalRef = ref<HTMLElement | null>(null)
const closePreviewBtnRef = ref<HTMLButtonElement | null>(null)
const openMenuBtnRef = ref<HTMLButtonElement | null>(null)
const copyMenuBtnRef = ref<HTMLButtonElement | null>(null)
const openMenuRef = ref<HTMLElement | null>(null)
const copyMenuRef = ref<HTMLElement | null>(null)
const previewImage = ref<HTMLImageElement | null>(null)

const decryptedUrl = ref('')
const decryptedName = ref('')
const decryptedMimeType = ref('')
const decryptedPayload = ref<Blob | null>(null)
const decryptedSourceSize = ref<number | null>(null)
const detectedEncrypted = ref(false)
const decryptionKey = ref('')
const showDecryptionKey = ref(false)
const decryptionBusy = ref(false)
const decryptionError = ref('')
const legacyPasswordLink = ref('')

const textPreview = ref('')
const textError = ref('')
const textLoading = ref(false)
const textPreviewTruncated = ref(false)
const copiedTextButton = ref(false)

const mediaUrl = ref('')
const ownedMediaBlobUrl = ref('')
const mediaError = ref('')
const mediaTooLarge = ref(false)

const copyMenuOpen = ref(false)
const openMenuOpen = ref(false)
const copiedPreview = ref(false)

let copiedPreviewTimer: ReturnType<typeof setTimeout> | null = null
let copiedTextTimer: ReturnType<typeof setTimeout> | null = null
let mediaRequest = 0
let textRequest = 0
let mediaAbortController: AbortController | null = null
let decryptAbortController: AbortController | null = null

const url = computed(() => decryptedUrl.value || props.sourceUrl || fileUrl(props.file.file_name))
const isAdminContentUrl = computed(() => url.value.includes('/auth/admin/uploads/content'))

// Admin upload records may use a server-side storage name while the local
// encryption record is keyed by the original display name.
const storedEncrypted = computed(() =>
  getStoredEncryptedFile(props.file.file_name)
  ?? (props.displayName ? getStoredEncryptedFile(props.displayName) : null),
)

const passwordSalt = computed(() => {
  if (storedEncrypted.value?.key.startsWith('pw:')) return storedEncrypted.value.key.slice(3)
  if (props.passwordSalt) return props.passwordSalt
  const match = legacyPasswordLink.value.match(/\+pw:([A-Za-z0-9_-]{22})(?:\/|$)/)
  return match?.[1] ?? ''
})

function isRpencFileName(value: string): boolean {
  return /\.rpenc(?:$|[?#])/i.test(value.trim())
}

const hasEncryptedSuffix = computed(() =>
  isRpencFileName(props.file.file_name)
  || isRpencFileName(props.displayName ?? '')
  || isRpencFileName(url.value),
)

const isEncrypted = computed(() => !!storedEncrypted.value || hasEncryptedSuffix.value || detectedEncrypted.value)
const isDecryptedBlobSource = computed(() => url.value.startsWith('blob:'))

// A locally stored key is enough to expose the normal file-details modal and
// its copy actions. Password-encrypted files still require an explicit
// password entry because the stored value is only a salt.
const encryptedPreviewLocked = computed(() => isEncrypted.value
  && !isDecryptedBlobSource.value
  && (!storedEncrypted.value || storedEncrypted.value.key.startsWith('pw:')))

const previewPageUrl = computed(() => {
  const origin = storedEncrypted.value?.origin || window.location.origin
  if (passwordSalt.value) return passwordEncryptedShareUrl(props.file.file_name, passwordSalt.value, origin)
  if (storedEncrypted.value) return encryptedShareUrl(props.file.file_name, storedEncrypted.value.key, origin)
  return shareUrl(props.file.file_name)
})

const rawFileUrl = computed(() => {
  // Copy the canonical direct-media route that social clients can embed.
  void publicSettings.value.base_api_url
  if (isAdminContentUrl.value) return publicFileUrl(props.file.file_name)
  return publicRawFileUrl(props.file.file_name)
})

const copyUrl = computed(() => previewPageUrl.value)
const name = computed(() => decryptedName.value || props.displayName || props.file.file_name)
const effectiveMimeType = computed(() => decryptedMimeType.value || props.mimeType || '')

const isImage = computed(() => (
  effectiveMimeType.value
    ? effectiveMimeType.value.startsWith('image/')
    : IMAGE_EXT_RE.test(name.value)
))

const isVideo = computed(() => (
  effectiveMimeType.value
    ? effectiveMimeType.value.startsWith('video/')
    : VIDEO_EXT_RE.test(name.value)
))

const isText = computed(() => (
  effectiveMimeType.value
    ? effectiveMimeType.value.startsWith('text/')
    : TEXT_EXT_RE.test(name.value)
))

const isFallbackPreview = computed(() => !isImage.value && !isVideo.value && !isText.value)
const isBlobPreviewDisabledForCopy = computed(() => !!decryptedUrl.value || (isDecryptedBlobSource.value && isEncrypted.value))
const openRawUrl = computed(() => ((decryptedUrl.value || (isDecryptedBlobSource.value && isEncrypted.value)) && !isFallbackPreview.value) ? url.value : rawFileUrl.value)
const openShortcutUrl = computed(() => ((decryptedUrl.value || (isDecryptedBlobSource.value && isEncrypted.value)) && !isFallbackPreview.value) ? url.value : previewPageUrl.value)
const sizeLabel = computed(() => formatBytes(decryptedSourceSize.value ?? props.file.file_size ?? 0))
const textLineCount = computed(() => {
  if (!textPreview.value) return 0
  return textPreview.value.split(/\r\n|\r|\n/).length
})
const textHeaderMeta = computed(() => {
  const lines = `${textLineCount.value} ${textLineCount.value === 1 ? 'line' : 'lines'}`
  return textPreviewTruncated.value ? `${lines} (excerpt) · ${sizeLabel.value}` : `${lines} · ${sizeLabel.value}`
})

function getAuthToken(): string {
  return localStorage.getItem('rp_token') ?? sessionStorage.getItem('rp_token') ?? ''
}

function contentHeaders(): Record<string, string> {
  if (isAdminContentUrl.value) {
    const jwt = getAuthJwt().trim()
    return jwt ? { Authorization: `Bearer ${jwt}` } : {}
  }
  const token = getAuthToken().trim()
  return token ? { Authorization: token } : {}
}

function stripRpencSuffix(value: string): string {
  return value.toLowerCase().endsWith('.rpenc') ? value.slice(0, -6) : value
}

function isProbablyTextBeforeDecrypt(): boolean {
  if (props.mimeType && props.mimeType.toLowerCase().startsWith('text/')) return true
  const candidate = stripRpencSuffix(props.displayName || props.file.file_name)
  return TEXT_EXT_RE.test(candidate)
}

function clearDecryptedUrl() {
  if (decryptedUrl.value.startsWith('blob:')) URL.revokeObjectURL(decryptedUrl.value)
  decryptedUrl.value = ''
  decryptedName.value = ''
  decryptedMimeType.value = ''
  decryptedPayload.value = null
  decryptedSourceSize.value = null
}

function clearMediaUrl() {
  if (ownedMediaBlobUrl.value && ownedMediaBlobUrl.value.startsWith('blob:')) {
    URL.revokeObjectURL(ownedMediaBlobUrl.value)
  }
  ownedMediaBlobUrl.value = ''
  mediaUrl.value = ''
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || (typeof error === 'object' && error !== null && 'name' in error && (error as { name?: unknown }).name === 'AbortError')
}

async function decryptPreview() {
  const key = decryptionKey.value.trim()
  if (!key || decryptionBusy.value) {
    if (!key) decryptionError.value = `Decryption ${passwordSalt.value ? 'password' : 'key'} is required.`
    return
  }
  decryptAbortController?.abort()
  const controller = new AbortController()
  decryptAbortController = controller
  decryptionBusy.value = true
  decryptionError.value = ''
  try {
    const keyPromise = resolveDecryptionKey(
      passwordSalt.value ? { password: key, salt: passwordSalt.value } : { rawKey: key },
    )
    const candidateUrls = props.sourceUrl
      ? [props.sourceUrl]
      : Array.from(new Set([
          fileUrl(props.file.file_name),
          downloadFileUrl(props.file.file_name),
          browserFileUrl(props.file.file_name),
          publicRawFileUrl(props.file.file_name),
        ].filter(Boolean)))
    const decrypted = await fetchAndDecryptEncryptedFile(candidateUrls, keyPromise, {
      probePrefixFirst: true,
      headers: contentHeaders(),
      signal: controller.signal,
      ...(isProbablyTextBeforeDecrypt() ? { maxPlaintextBytes: TEXT_PREVIEW_BYTES } : {}),
    })
    const safeMime = sanitizeDecryptedMimeType(decrypted.metadata.type, 'preview')
    const safeBlob = decrypted.blob.type === safeMime
      ? decrypted.blob
      : new Blob([decrypted.blob], { type: safeMime })
    clearDecryptedUrl()
    decryptedPayload.value = safeBlob
    decryptedUrl.value = URL.createObjectURL(safeBlob)
    decryptedName.value = decrypted.metadata.name
    decryptedMimeType.value = safeMime
    decryptedSourceSize.value = decrypted.metadata.size
    decryptionKey.value = ''
    showDecryptionKey.value = false
  } catch (error) {
    if (isAbortError(error)) return
    decryptionError.value = error instanceof Error ? error.message : 'Could not decrypt file'
  } finally {
    if (decryptAbortController === controller) decryptAbortController = null
    decryptionBusy.value = false
  }
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function truncateText(value: string, forceTruncated = false) {
  const truncated = forceTruncated || value.length > TEXT_PREVIEW_CHARS
  return {
    text: truncated ? `${value.slice(0, TEXT_PREVIEW_CHARS)}\n\n…` : value,
    truncated,
  }
}

async function readTextPreviewFromResponse(response: Response, forceTruncated = false) {
  const reader = response.body?.getReader()
  if (!reader) return truncateText('', forceTruncated)

  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  let truncated = forceTruncated

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.byteLength
    text += decoder.decode(value, { stream: true })
    if (bytes >= TEXT_PREVIEW_BYTES || text.length >= TEXT_PREVIEW_CHARS) {
      truncated = true
      await reader.cancel().catch(() => undefined)
      break
    }
    await yieldToBrowser()
  }
  text += decoder.decode()
  return truncateText(text, truncated)
}

async function loadTextPreview() {
  const request = ++textRequest
  textPreview.value = ''
  textError.value = ''
  textPreviewTruncated.value = false
  textLoading.value = false
  if (!isText.value || props.loading || encryptedPreviewLocked.value) return
  textLoading.value = true
  try {
    if (typeof props.textContent === 'string') {
      await yieldToBrowser()
      if (request !== textRequest) return
      const result = truncateText(props.textContent, Boolean(props.textTruncated))
      textPreview.value = result.text
      textPreviewTruncated.value = result.truncated
      return
    }
    if (decryptedPayload.value) {
      const wasStreamTruncated = decryptedSourceSize.value !== null
        && decryptedPayload.value.size < decryptedSourceSize.value
      const result = await readTextPreviewFromResponse(
        new Response(decryptedPayload.value),
        wasStreamTruncated,
      )
      if (request !== textRequest) return
      textPreview.value = result.text
      textPreviewTruncated.value = result.truncated
      return
    }
    // One byte past the limit shows whether the file continues beyond it.
    const prefix = await fetchPayloadPrefix(url.value, TEXT_PREVIEW_BYTES + 1, { headers: contentHeaders() })
    if (request !== textRequest) return
    if (!prefix.ok) throw new Error('Could not load text preview')
    if (prefix.encrypted) {
      detectedEncrypted.value = true
      return
    }
    const result = await readTextPreviewFromResponse(
      new Response(prefix.bytes.subarray(0, TEXT_PREVIEW_BYTES)),
      prefix.bytes.byteLength > TEXT_PREVIEW_BYTES,
    )
    if (request !== textRequest) return
    textPreview.value = result.text
    textPreviewTruncated.value = result.truncated
  } catch {
    if (request === textRequest) textError.value = 'Could not load text preview'
  } finally {
    if (request === textRequest) textLoading.value = false
  }
}

function reportedResponseLength(response: Response): number | null {
  if (response.headers.has('content-encoding')) return null
  const length = response.headers.get('content-length')
  return length && /^\d+$/.test(length) ? Number(length) : null
}

async function readAdminMediaStream(response: Response, signal: AbortSignal): Promise<{ encrypted: boolean; tooLarge: boolean; blob?: Blob }> {
  const mimeType = sanitizeDecryptedMimeType(
    response.headers.get('content-type') || effectiveMimeType.value || 'application/octet-stream',
    'preview',
  )
  const declaredLength = reportedResponseLength(response)
  if (declaredLength !== null && declaredLength > BLOB_PREVIEW_MAX_BYTES) {
    void response.body?.cancel().catch(() => undefined)
    return { encrypted: false, tooLarge: true }
  }

  const reader = response.body?.getReader()
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (hasEncryptedMagic(bytes.subarray(0, 16))) return { encrypted: true, tooLarge: false }
    if (bytes.byteLength > BLOB_PREVIEW_MAX_BYTES) return { encrypted: false, tooLarge: true }
    return { encrypted: false, tooLarge: false, blob: new Blob([bytes], { type: mimeType }) }
  }

  const spool = new BlobSpool()
  const magicProbe = new Uint8Array(16)
  let magicLength = 0
  let totalBytes = 0

  try {
    while (true) {
      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.byteLength) continue

      if (magicLength < 16) {
        const take = Math.min(16 - magicLength, value.byteLength)
        magicProbe.set(value.subarray(0, take), magicLength)
        magicLength += take
        if (magicLength >= 7 && hasEncryptedMagic(magicProbe.subarray(0, magicLength))) {
          await reader.cancel().catch(() => undefined)
          return { encrypted: true, tooLarge: false }
        }
      }

      totalBytes += value.byteLength
      if (totalBytes > BLOB_PREVIEW_MAX_BYTES) {
        await reader.cancel().catch(() => undefined)
        return { encrypted: false, tooLarge: true }
      }

      spool.append(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // already released
    }
  }

  return { encrypted: false, tooLarge: false, blob: await spool.finish(mimeType) }
}

function extractAdminContentPath(rawUrl: string): string {
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost'
    return new URL(rawUrl, base).searchParams.get('path') ?? ''
  } catch {
    return ''
  }
}

async function loadMediaPreview() {
  const request = ++mediaRequest
  mediaAbortController?.abort()
  mediaAbortController = null
  clearMediaUrl()
  mediaError.value = ''
  mediaTooLarge.value = false
  if ((!isImage.value && !isVideo.value) || props.loading || encryptedPreviewLocked.value) return
  if (!isAdminContentUrl.value) {
    mediaUrl.value = url.value
    return
  }

  const controller = new AbortController()
  mediaAbortController = controller

  // Admin content requires authorization: probe the first 16 bytes for encryption,
  // then stream videos of any size with a short-lived path-scoped stream token so
  // the browser can issue native HTTP Range requests.
  try {
    if (isVideo.value || (props.file.file_size ?? 0) > BLOB_PREVIEW_MAX_BYTES) {
      const probe = await sniffPayload(url.value, { headers: contentHeaders(), signal: controller.signal })
      if (request !== mediaRequest) return
      if (!probe.ok) throw new Error('Could not load media preview')
      if (probe.encrypted) {
        detectedEncrypted.value = true
        return
      }
      if (isVideo.value) {
        const adminPath = extractAdminContentPath(url.value)
        try {
          const streamUrl = await adminUploadStreamUrl(adminPath || props.file.file_name)
          if (request !== mediaRequest) return
          mediaUrl.value = streamUrl
          return
        } catch (streamError) {
          if (request !== mediaRequest) return
          if ((props.file.file_size ?? 0) > BLOB_PREVIEW_MAX_BYTES) {
            throw streamError instanceof Error ? streamError : new Error('Could not load video preview')
          }
        }
      } else {
        mediaTooLarge.value = true
        return
      }
    }

    const response = await fetch(url.value, {
      cache: 'no-store',
      headers: contentHeaders(),
      signal: controller.signal,
    })
    if (request !== mediaRequest) {
      void response.body?.cancel().catch(() => undefined)
      return
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new Error(`Could not load media preview (HTTP ${response.status})`)
    }

    const streamed = await readAdminMediaStream(response, controller.signal)
    if (request !== mediaRequest) return
    if (streamed.encrypted) {
      detectedEncrypted.value = true
      return
    }
    if (streamed.tooLarge || !streamed.blob) {
      mediaTooLarge.value = true
      return
    }

    const objectUrl = URL.createObjectURL(streamed.blob)
    if (request !== mediaRequest) {
      URL.revokeObjectURL(objectUrl)
      return
    }
    ownedMediaBlobUrl.value = objectUrl
    mediaUrl.value = objectUrl
  } catch (error) {
    if (isAbortError(error)) return
    if (request === mediaRequest) {
      clearMediaUrl()
      mediaError.value = error instanceof Error && error.message ? error.message : 'Could not load media preview'
    }
  } finally {
    if (mediaAbortController === controller) mediaAbortController = null
  }
}

function onMediaElementError() {
  if (!mediaUrl.value || props.loading) return
  clearMediaUrl()
  mediaError.value = 'Could not load media preview'
}

function retryMediaPreview() {
  void loadMediaPreview()
}

watch(
  () => [props.file.file_name, props.sourceUrl] as const,
  ([fileName, sourceUrl], prev) => {
    if (!prev || (fileName === prev[0] && sourceUrl === prev[1])) return
    mediaRequest += 1
    textRequest += 1
    mediaAbortController?.abort()
    decryptAbortController?.abort()
    clearMediaUrl()
    clearDecryptedUrl()
    detectedEncrypted.value = false
    decryptionKey.value = ''
    showDecryptionKey.value = false
    decryptionError.value = ''
    legacyPasswordLink.value = ''
    mediaError.value = ''
    mediaTooLarge.value = false
    textPreview.value = ''
    textError.value = ''
    textPreviewTruncated.value = false
    copyMenuOpen.value = false
    openMenuOpen.value = false
  },
)

watch(
  [url, isText, () => props.loading, () => props.textContent, () => props.textTruncated, encryptedPreviewLocked, decryptedPayload],
  () => {
    void loadTextPreview()
  },
  { immediate: true },
)

watch(
  [url, isImage, isVideo, () => props.loading, encryptedPreviewLocked],
  () => {
    void loadMediaPreview()
  },
  { immediate: true },
)

function closeOpenMenu(restoreFocus = false) {
  if (!openMenuOpen.value) return
  openMenuOpen.value = false
  if (restoreFocus) void nextTick(() => openMenuBtnRef.value?.focus())
}

function closeCopyMenu(restoreFocus = false) {
  if (!copyMenuOpen.value) return
  copyMenuOpen.value = false
  if (restoreFocus) void nextTick(() => copyMenuBtnRef.value?.focus())
}

function toggleOpenMenu() {
  const next = !openMenuOpen.value
  copyMenuOpen.value = false
  openMenuOpen.value = next
  if (next) {
    void nextTick(() => {
      openMenuRef.value?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    })
  }
}

function toggleCopyMenu() {
  const next = !copyMenuOpen.value
  openMenuOpen.value = false
  copyMenuOpen.value = next
  if (next) {
    void nextTick(() => {
      copyMenuRef.value?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus()
    })
  }
}

function onPopupMenuKeydown(event: KeyboardEvent, menu: 'open' | 'copy') {
  const container = menu === 'open' ? openMenuRef.value : copyMenuRef.value
  if (!container) return
  const items = Array.from(container.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'))
  if (!items.length) return
  const currentIndex = items.indexOf(document.activeElement as HTMLElement)
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    items[(currentIndex + 1 + items.length) % items.length].focus()
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    items[(currentIndex - 1 + items.length) % items.length].focus()
  } else if (event.key === 'Home') {
    event.preventDefault()
    items[0].focus()
  } else if (event.key === 'End') {
    event.preventDefault()
    items[items.length - 1].focus()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (menu === 'open') closeOpenMenu(true)
    else closeCopyMenu(true)
  } else if (event.key === 'Tab') {
    openMenuOpen.value = false
    copyMenuOpen.value = false
  }
}

useDialogFocusTrap({
  open: () => encryptedPreviewLocked.value,
  containerRef: encryptedModalRef,
  busy: () => decryptionBusy.value,
  initialFocusRef: encryptedKeyInputRef,
  onClose: () => {
    if (!decryptionBusy.value) emit('close')
  },
})

useDialogFocusTrap({
  open: () => !encryptedPreviewLocked.value,
  containerRef: previewModalRef,
  busy: () => decryptionBusy.value,
  initialFocusRef: closePreviewBtnRef,
  onClose: () => {
    if (openMenuOpen.value) {
      closeOpenMenu(true)
      return
    }
    if (copyMenuOpen.value) {
      closeCopyMenu(true)
      return
    }
    emit('close')
  },
})

useShortcuts(() => [
  {
    keys: 'd',
    description: 'Download open preview',
    allowInModal: true,
    when: () => !encryptedPreviewLocked.value && !decryptionBusy.value,
    handler: () => {
      emit('download', props.file)
    },
  },
  {
    keys: 'o',
    description: 'Open preview in new tab',
    allowInModal: true,
    when: () => !encryptedPreviewLocked.value && !decryptionBusy.value,
    handler: () => {
      window.open(openShortcutUrl.value, '_blank', 'noopener,noreferrer')
    },
  },
])

async function copyPreviewContent(fromTextButton = false) {
  copyMenuOpen.value = false
  openMenuOpen.value = false
  try {
    if (isText.value) {
      if (textLoading.value || textError.value) throw new Error('Text preview is not ready')
      await writeTextToClipboard(textPreview.value)
      if (fromTextButton) {
        copiedTextButton.value = true
        if (copiedTextTimer) clearTimeout(copiedTextTimer)
        copiedTextTimer = setTimeout(() => {
          copiedTextButton.value = false
          copiedTextTimer = null
        }, 1000)
      }
    } else if (isImage.value) {
      if (!previewImage.value?.complete || !previewImage.value.naturalWidth) throw new Error('Image preview is not ready')
      if (!('ClipboardItem' in window) || !navigator.clipboard?.write) throw new Error('This browser does not allow image clipboard access')
      const canvas = document.createElement('canvas')
      canvas.width = previewImage.value.naturalWidth
      canvas.height = previewImage.value.naturalHeight
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Could not prepare image')
      context.drawImage(previewImage.value, 0, 0)
      const png = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((value) => (value ? resolve(value) : reject(new Error('Could not encode image'))), 'image/png')
      })
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    } else {
      await writeTextToClipboard(copyUrl.value)
    }
    notificationStore.push('Copied!')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not copy preview content'
    notificationStore.push(message, 'error')
  }
}

function showCopiedPreviewFeedback() {
  copiedPreview.value = true
  if (copiedPreviewTimer) clearTimeout(copiedPreviewTimer)
  copiedPreviewTimer = setTimeout(() => {
    copiedPreview.value = false
    copiedPreviewTimer = null
  }, 1000)
}

async function copyUrlValue(value: string, showFeedback = false) {
  copyMenuOpen.value = false
  openMenuOpen.value = false
  try {
    await writeTextToClipboard(value)
    if (showFeedback) showCopiedPreviewFeedback()
    notificationStore.push('Copied!')
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not copy URL'
    notificationStore.push(message, 'error')
  }
}

async function writeTextToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const copied = document.execCommand('copy')
  textarea.remove()
  if (!copied) throw new Error('Could not copy preview content')
}

function onWindowKeydown(event: KeyboardEvent) {
  if (
    (event.ctrlKey || event.metaKey)
    && !event.altKey
    && !event.shiftKey
    && event.key.toLowerCase() === 'c'
  ) {
    if (encryptedPreviewLocked.value) return
    if (isEditableEventTarget(event.target) || isEditableEventTarget(document.activeElement)) return
    const selectedText = window.getSelection()?.toString() ?? ''
    if (selectedText.length > 0) return
    event.preventDefault()
    void copyPreviewContent()
  }
}

function onWindowClick() {
  copyMenuOpen.value = false
  openMenuOpen.value = false
}

function onWindowScroll() {
  copyMenuOpen.value = false
  openMenuOpen.value = false
}

onMounted(() => {
  void refreshPublicSettings()
  window.addEventListener('keydown', onWindowKeydown)
  window.addEventListener('click', onWindowClick)
  window.addEventListener('scroll', onWindowScroll, true)
})

onBeforeUnmount(() => {
  mediaRequest += 1
  textRequest += 1
  mediaAbortController?.abort()
  decryptAbortController?.abort()
  clearMediaUrl()
  clearDecryptedUrl()
  decryptionKey.value = ''
  if (copiedPreviewTimer) clearTimeout(copiedPreviewTimer)
  if (copiedTextTimer) clearTimeout(copiedTextTimer)
  window.removeEventListener('keydown', onWindowKeydown)
  window.removeEventListener('click', onWindowClick)
  window.removeEventListener('scroll', onWindowScroll, true)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="encryptedPreviewLocked" class="modal-backdrop" @click.self="!decryptionBusy && emit('close')">
      <div
        ref="encryptedModalRef"
        class="password-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="encrypted-preview-title"
        aria-describedby="encrypted-preview-desc"
      >
        <div class="password-modal-header">
          <strong id="encrypted-preview-title">Preview encrypted file</strong>
          <button
            type="button"
            class="modal-close btn-ghost icon-close"
            :disabled="decryptionBusy"
            aria-label="Close key prompt"
            @click="emit('close')"
          >
            ✕
          </button>
        </div>
        <div id="encrypted-preview-desc" class="password-modal-copy">
          Enter the decryption {{ passwordSalt ? 'password' : 'key' }} to preview this file in-app.
        </div>
        <form class="password-form" @submit.prevent="decryptPreview">
          <div class="password-field">
            <label for="preview-decrypt-key">Decryption {{ passwordSalt ? 'password' : 'key' }}</label>
            <div class="input-with-toggle">
              <input
                id="preview-decrypt-key"
                ref="encryptedKeyInputRef"
                v-model="decryptionKey"
                :type="showDecryptionKey ? 'text' : 'password'"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                :placeholder="passwordSalt ? 'Enter decryption password' : 'Paste decryption key'"
                :disabled="decryptionBusy"
              />
              <button
                type="button"
                class="btn-ghost btn-xs password-toggle-btn"
                :aria-label="showDecryptionKey ? `Hide ${passwordSalt ? 'password' : 'key'}` : `Show ${passwordSalt ? 'password' : 'key'}`"
                :aria-pressed="showDecryptionKey"
                :disabled="decryptionBusy"
                @click="showDecryptionKey = !showDecryptionKey"
              >
                {{ showDecryptionKey ? 'Hide' : 'Show' }}
              </button>
            </div>
          </div>
          <div v-if="!passwordSalt" class="password-field">
            <label for="preview-legacy-pw-link">Password-encrypted file link</label>
            <input
              id="preview-legacy-pw-link"
              v-model="legacyPasswordLink"
              type="url"
              autocomplete="off"
              placeholder="Paste the complete +pw: preview link"
              :disabled="decryptionBusy"
            />
          </div>
          <div v-if="decryptionError" class="password-modal-error" role="alert">{{ decryptionError }}</div>
          <div class="password-modal-actions">
            <button type="button" class="btn-ghost" :disabled="decryptionBusy" @click="emit('close')">Cancel</button>
            <button type="submit" class="btn-primary" :disabled="decryptionBusy || !decryptionKey.trim()">
              {{ decryptionBusy ? 'Decrypting…' : 'Preview file' }}
            </button>
          </div>
        </form>
      </div>
    </div>

    <div v-else class="modal-backdrop" @click.self="emit('close')">
      <div
        ref="previewModalRef"
        class="modal"
        role="dialog"
        aria-modal="true"
        :aria-label="`Preview ${name}`"
        :class="{
          'modal-text': isText,
          'modal-media': isImage || isVideo,
          'modal-fallback': isFallbackPreview,
        }"
      >
        <div class="modal-header">
          <span class="modal-title" :title="name">{{ name }}</span>
          <button
            ref="closePreviewBtnRef"
            type="button"
            class="btn-ghost btn-icon-close icon-close"
            aria-label="Close preview"
            @click="emit('close')"
          >
            ✕
          </button>
        </div>

        <div class="modal-body">
          <div v-if="props.loading" class="preview-loading" aria-live="polite">
            <div class="loading-copy">
              <span class="loading-kicker">Loading preview</span>
              <span>Fetching the file details and reserving the preview space.</span>
            </div>
            <div class="preview-skeleton" aria-hidden="true">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </div>

          <img
            v-else-if="isImage && mediaUrl"
            ref="previewImage"
            :src="mediaUrl"
            :alt="name"
            class="preview-img"
            @error="onMediaElementError"
          />

          <video
            v-else-if="isVideo && mediaUrl"
            :src="mediaUrl"
            :aria-label="`Video preview: ${name}`"
            controls
            preload="metadata"
            playsinline
            class="preview-video"
            @error="onMediaElementError"
          />

          <div v-else-if="isImage && mediaTooLarge" class="fallback-preview" data-testid="preview-too-large">
            <div class="fallback-title">Too large to preview here</div>
            <div class="fallback-meta">File size: {{ sizeLabel }}. Use Download below.</div>
          </div>

          <div v-else-if="(isImage || isVideo) && mediaError" class="fallback-preview media-error-card" role="alert">
            <div class="fallback-title">Could not load media preview</div>
            <div class="fallback-meta">{{ mediaError }}</div>
            <div class="media-error-actions">
              <button type="button" class="btn-secondary btn-sm" @click="retryMediaPreview">Retry</button>
            </div>
          </div>

          <div v-else-if="isImage || isVideo" class="preview-loading" aria-live="polite">
            <span class="loading-kicker">Preparing media preview</span>
            <div class="preview-skeleton" aria-hidden="true">
              <span></span>
              <span></span>
              <span></span>
            </div>
          </div>

          <div v-else-if="isText" class="text-preview-shell">
            <div v-if="textLoading" class="text-loading" aria-live="polite">
              <span class="loading-kicker">Preparing text preview</span>
              <div class="preview-skeleton" aria-hidden="true">
                <span></span>
                <span></span>
                <span></span>
              </div>
            </div>
            <div v-else-if="textError" class="text-preview error" role="alert">{{ textError }}</div>
            <div v-else class="code-preview-frame">
              <div class="code-preview-header">
                <span class="code-preview-meta">{{ textHeaderMeta }}</span>
                <button
                  type="button"
                  class="btn-ghost btn-xs code-copy-btn"
                  :disabled="textLoading || !!textError"
                  @click="copyPreviewContent(true)"
                >
                  {{ copiedTextButton ? 'Copied' : 'Copy text' }}
                </button>
              </div>
              <pre class="text-preview">{{ textPreview }}</pre>
            </div>
            <p v-if="textPreviewTruncated && !textError && !textLoading" class="preview-note">
              Preview truncated for performance. Open in a tab or download to view the full file.
            </p>
          </div>

          <div v-else class="fallback-preview">
            <div class="fallback-title">{{ props.tooLarge ? 'Too large to preview here' : 'No inline preview available' }}</div>
            <div class="fallback-meta">File size: {{ sizeLabel }}. Use Download below.</div>
          </div>
        </div>

        <div class="modal-footer">
          <span class="footer-size">Size: {{ sizeLabel }}</span>
          <div class="footer-actions">
            <button
              type="button"
              class="btn-primary btn-download"
              :aria-label="`Download ${name}`"
              @click="emit('download', props.file)"
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 2.5v7.25m0 0L5.25 7m2.75 2.75L10.75 7M3 11.75v1a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.75v-1" />
              </svg>
              <span>Download</span>
            </button>

            <div class="open-actions">
              <button
                ref="openMenuBtnRef"
                type="button"
                class="btn-secondary btn-open"
                aria-label="Open file preview or raw content"
                aria-haspopup="menu"
                :aria-expanded="openMenuOpen"
                @click.stop="toggleOpenMenu"
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M6.5 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5a1.25 1.25 0 0 0 1.25 1.25h7.5a1.25 1.25 0 0 0 1.25-1.25V9.5" />
                  <path d="M9 2.5h4.5V7M13.25 2.75 7.5 8.5" />
                </svg>
                <span>Open</span>
                <svg class="copy-chevron" :class="{ 'is-open': openMenuOpen }" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="m4.5 6 3.5 3.5L11.5 6" />
                </svg>
              </button>
              <Transition name="dropdown-fade">
                <div
                  v-if="openMenuOpen"
                  ref="openMenuRef"
                  class="copy-menu open-menu"
                  role="menu"
                  aria-label="Open options"
                  @keydown="onPopupMenuKeydown($event, 'open')"
                >
                  <a :href="previewPageUrl" target="_blank" rel="noopener" role="menuitem" class="copy-menu-item">
                    <span class="copy-menu-title">Open preview</span>
                    <span class="copy-menu-note">Share page in a new tab</span>
                  </a>
                  <a :href="openRawUrl" target="_blank" rel="noopener" role="menuitem" class="copy-menu-item">
                    <span class="copy-menu-title">Open raw</span>
                    <span class="copy-menu-note">{{ isBlobPreviewDisabledForCopy ? 'Decrypted file in a new tab' : 'Direct file in a new tab' }}</span>
                  </a>
                </div>
              </Transition>
            </div>

            <div class="copy-actions">
              <button
                type="button"
                class="btn-secondary btn-copy"
                :aria-label="copiedPreview ? 'Copied' : 'Copy file content or URL'"
                @click="copyUrlValue(previewPageUrl, true)"
              >
                <Transition name="copy-feedback" mode="out-in">
                  <svg v-if="copiedPreview" key="copied" class="copy-feedback-icon" viewBox="0 0 24 24" aria-hidden="true">
                    <path d="m5 12 4 4L19 6" />
                  </svg>
                  <svg v-else key="copy" viewBox="0 0 16 16" aria-hidden="true">
                    <rect x="5.25" y="5.25" width="7.25" height="8.25" rx="1" />
                    <path d="M10.25 5.25V3.5a1 1 0 0 0-1-1H3.5a1 1 0 0 0-1 1v7.25a1 1 0 0 0 1 1h1.75" />
                  </svg>
                </Transition>
                <span>{{ copiedPreview ? 'Copied' : 'Copy' }}</span>
              </button>
              <button
                ref="copyMenuBtnRef"
                type="button"
                class="btn-ghost btn-copy-menu"
                aria-label="More copy options"
                aria-haspopup="menu"
                :aria-expanded="copyMenuOpen"
                @click.stop="toggleCopyMenu"
              >
                <svg class="copy-chevron" :class="{ 'is-open': copyMenuOpen }" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="m4.5 6 3.5 3.5L11.5 6" />
                </svg>
              </button>
              <Transition name="dropdown-fade">
                <div
                  v-if="copyMenuOpen"
                  ref="copyMenuRef"
                  class="copy-menu"
                  role="menu"
                  aria-label="Copy options"
                  @keydown="onPopupMenuKeydown($event, 'copy')"
                >
                  <button type="button" role="menuitem" @click="copyPreviewContent()">
                    <span class="copy-menu-title">Copy content</span>
                    <span class="copy-menu-note">{{ isImage ? 'Image' : isText ? 'Preview text' : 'File link' }}</span>
                  </button>
                  <button type="button" role="menuitem" @click="copyUrlValue(previewPageUrl)">
                    <span class="copy-menu-title">Copy preview URL</span>
                    <span class="copy-menu-note">Share page</span>
                  </button>
                  <button type="button" role="menuitem" :disabled="isBlobPreviewDisabledForCopy" @click="copyUrlValue(rawFileUrl)">
                    <span class="copy-menu-title">Copy raw URL</span>
                    <span class="copy-menu-note">{{ isBlobPreviewDisabledForCopy ? 'Decrypted blobs cannot be shared as URLs' : 'Direct file' }}</span>
                  </button>
                </div>
              </Transition>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: var(--modal-bg);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-3);
  z-index: 400;
  animation: backdrop-in var(--duration-fast) var(--ease-out) both;
}
.modal {
  position: relative;
  background: var(--bg1);
  border: 1px solid color-mix(in srgb, var(--border2) 78%, transparent);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg), var(--card-inset);
  width: min(540px, 92vw);
  max-width: 92vw;
  max-height: min(640px, 86dvh);
  display: flex;
  flex-direction: column;
  /* Menus belong to the modal's action bar but must be able to escape the
     card so they are not clipped at the card edge or by the mobile footer. */
  overflow: visible;
  min-width: 300px;
  animation: modal-in var(--duration-base) var(--ease-out) both;
}
.modal.modal-text {
  width: min(740px, 92vw);
  max-height: min(600px, 82dvh);
}
.modal.modal-media {
  width: auto;
  max-width: 92vw;
  max-height: 90dvh;
}
.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border-bottom: 1px solid var(--border);
  font-size: var(--fs-sm);
  color: var(--text2);
}
.modal-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 440px;
  color: var(--text);
  font-family: var(--font-mono);
  font-weight: 500;
}
.modal-body {
  flex: 1;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.modal-text .modal-body {
  flex: 0 1 auto;
  align-items: stretch;
}
.preview-img {
  max-width: 100%;
  max-height: 70vh;
  object-fit: contain;
  border-radius: var(--radius-md);
}
.preview-video {
  width: min(760px, 84vw);
  max-width: 100%;
  max-height: 70vh;
  background: #000;
  border-radius: var(--radius-md);
}
.text-preview-shell {
  display: grid;
  gap: var(--space-2);
  width: min(700px, 100%);
}
.code-preview-frame {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.code-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border);
  background: var(--bg2);
}
.code-preview-meta {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
}
.code-copy-btn {
  min-height: 26px;
}
.text-preview {
  max-height: min(380px, 48dvh);
  overflow: auto;
  background: var(--bg);
  color: var(--text2);
  padding: var(--space-3);
  margin: 0;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.text-preview.error {
  border: 1px solid var(--error-border);
  border-radius: var(--radius-md);
  color: var(--red-h);
  background: var(--danger-bg);
}
.preview-note {
  color: var(--accent-h);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.preview-loading,
.text-loading {
  width: min(520px, 100%);
  display: grid;
  gap: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg2);
  color: var(--text2);
  padding: var(--space-4);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.loading-copy {
  display: grid;
  gap: var(--space-1);
}
.loading-kicker {
  color: var(--text);
  font-size: var(--fs-body);
  font-weight: 600;
}
.preview-skeleton {
  display: grid;
  gap: var(--space-2);
}
.preview-skeleton span {
  display: block;
  height: 12px;
  border-radius: var(--radius-full);
  background: linear-gradient(90deg, var(--bg), var(--bg1), var(--bg));
  background-size: 220% 100%;
  animation: skeleton-sweep 1.4s var(--ease-out) infinite;
}
.preview-skeleton span:first-child { width: 92%; }
.preview-skeleton span:nth-child(2) { width: 74%; }
.preview-skeleton span:last-child { width: 46%; }
.fallback-preview {
  width: min(440px, 100%);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  align-items: flex-start;
  background: var(--bg1);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: calc(var(--space-4) + var(--space-1));
}
.media-error-card {
  border-color: var(--error-border);
  background: var(--danger-bg);
}
.media-error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
.fallback-title {
  font-size: var(--fs-body);
  font-weight: 600;
  line-height: var(--lh-tight);
  color: var(--text);
}
.fallback-meta {
  font-size: var(--fs-sm);
  color: var(--text2);
}
.password-modal {
  width: min(440px, 100%);
  box-sizing: border-box;
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  padding: var(--space-5);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.password-modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-2);
}
.password-modal-header strong {
  color: var(--text);
  font-size: var(--fs-h2);
}
.password-modal-copy {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  margin-bottom: var(--space-2);
}
.password-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-3);
}
.password-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.password-field label {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.password-field input {
  width: 100%;
  background: var(--bg);
  border-color: var(--input-border);
}
.input-with-toggle {
  position: relative;
  display: flex;
  align-items: center;
}
.input-with-toggle input {
  padding-right: 60px;
}
.password-toggle-btn {
  position: absolute;
  right: 6px;
  min-height: 24px;
  padding: 2px 8px;
  font-size: var(--fs-xs);
  color: var(--text2);
}
.password-modal-error {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red-h);
  font-size: var(--fs-sm);
}
.password-modal-actions {
  margin-top: var(--space-2);
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
.modal-footer {
  padding: var(--space-2) var(--space-4);
  border-top: 1px solid var(--border);
  font-size: var(--fs-sm);
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  align-items: center;
}
.footer-size {
  color: var(--text2);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.footer-actions {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
}
.open-actions {
  position: relative;
  display: inline-flex;
  align-items: stretch;
}
.btn-download,
.btn-open,
.btn-copy {
  height: 32px;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-sizing: border-box;
  padding: var(--space-1) var(--space-3);
  font-size: var(--fs-sm);
  border-radius: var(--radius-sm);
}
.btn-open,
.btn-copy {
  width: 92px;
  padding: var(--space-1) var(--space-2);
}
.btn-copy-menu {
  display: inline-flex;
  flex: 0 0 28px;
  align-items: center;
  justify-content: center;
  width: 28px;
  min-width: 28px;
  height: 32px;
  min-height: 32px;
  margin-left: -1px;
  padding: var(--space-1);
  border-color: var(--border2);
  border-left-color: var(--border);
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
  background: var(--bg1);
}
.btn-copy:has(+ .btn-copy-menu) {
  border-radius: var(--radius-sm) 0 0 var(--radius-sm);
}
.btn-download svg,
.btn-open svg,
.btn-copy svg,
.btn-copy-menu svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.5;
  flex: none;
}
.copy-actions {
  position: relative;
  display: inline-flex;
  align-items: stretch;
}
.copy-chevron {
  width: 12px !important;
  height: 12px !important;
  margin-left: 2px;
  transition: transform var(--duration-fast) var(--ease-out);
}
.btn-copy-menu .copy-chevron {
  margin-left: 0;
}
.copy-chevron.is-open {
  transform: rotate(180deg);
}
.copy-menu {
  position: absolute;
  right: 0;
  bottom: calc(100% + 8px);
  z-index: 20;
  width: 224px;
  padding: 4px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-md);
}
.open-menu { left: 0; right: auto; }
.copy-actions .copy-menu { left: auto; right: 0; }
.copy-menu button,
.copy-menu-item {
  display: grid;
  width: 100%;
  gap: 2px;
  padding: 8px 10px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
  text-decoration: none;
}
.copy-menu button:hover:not(:disabled),
.copy-menu button:focus-visible,
.copy-menu-item:hover,
.copy-menu-item:focus-visible {
  background: var(--surface2);
}
.copy-menu-title {
  font-size: var(--fs-sm);
  font-weight: 500;
}
.copy-menu-note {
  color: var(--text3);
  font-size: var(--fs-xs);
}

@keyframes skeleton-sweep {
  from { background-position: 120% 0; }
  to { background-position: -120% 0; }
}
@keyframes backdrop-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes modal-in {
  from { opacity: 0; transform: translateY(12px) scale(0.98); }
  to { opacity: 1; transform: translateY(0) scale(1); }
}
@media (prefers-reduced-motion: reduce) {
  .modal-backdrop,
  .modal,
  .preview-skeleton span {
    animation: none;
  }
}

@media (max-width: 600px) {
  .modal {
    width: min(520px, 96vw);
    max-width: 96vw;
    max-height: 92dvh;
  }
  .modal.modal-text {
    width: min(680px, 96vw);
    max-height: 86dvh;
  }
  .modal-header {
    padding: var(--space-2) var(--space-3);
  }
  .modal-body {
    padding: var(--space-3);
  }
  .preview-img,
  .preview-video {
    width: 100%;
    max-height: 50vh;
  }
  .fallback-preview {
    width: 100%;
  }
  .modal-footer {
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-2);
  }
  .footer-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    align-items: stretch;
    gap: var(--space-1);
  }
  .btn-download {
    grid-column: 1 / -1;
    width: 100%;
    height: 40px;
    min-height: 40px;
  }
  .open-actions {
    width: 100%;
    min-width: 0;
  }
  .footer-actions .copy-actions {
    width: 100%;
    min-width: 0;
  }
  .footer-actions .btn-copy {
    width: auto;
    min-width: 0;
    flex: 1 1 auto;
  }
  .footer-actions .btn-copy-menu {
    height: 40px;
    min-height: 40px;
  }
  .footer-actions .btn-open,
  .footer-actions .btn-copy {
    width: 100%;
    height: 40px;
    min-height: 40px;
  }
  .copy-menu {
    right: 0;
    width: min(220px, calc(100vw - 32px));
    max-width: calc(100vw - 32px);
    box-sizing: border-box;
  }
  .open-menu {
    left: 0;
    right: auto;
  }
  .copy-actions .copy-menu {
    left: auto;
    right: 0;
  }
}
</style>
