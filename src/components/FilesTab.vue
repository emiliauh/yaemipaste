<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  formatBytes,
  formatGigabytes,
  publicRawFileUrl,
  publicSiteOrigin,
  uploadFile,
  uploadLimitError,
  type UploadProgress,
} from '../lib/api'
import { supportsBrowserEncryption } from '../lib/e2ee'
import { defaultExpiryValue, expiryOptions, isValidExpiryValue, type ExpiryValue } from '../lib/expiry'
import { usePublicSettings } from '../lib/publicSettings'
import { formatShortcut, hasOpenModalDialog, isEditableEventTarget, useShortcuts } from '../lib/shortcuts'
import { useNotificationStore } from '../stores/notifications'
import ExpirySelector from './ExpirySelector.vue'

type EncryptMode = 'public' | 'key' | 'password'
type QueueItemStatus = 'queued' | 'encrypting' | 'uploading' | 'processing' | 'error' | 'cancelled'

interface UploadQueueItem {
  id: number
  file: File
  name: string
  size: number
  status: QueueItemStatus
  percent: number
  error: string | null
  mode: EncryptMode
  password: string
  expiry: ExpiryValue
  keepFileName: boolean
  isTextPaste: boolean
  resolveDone?: (succeeded: boolean) => void
}

interface ShareLinkItem {
  id: number
  name: string
  fileName: string
  previewUrl: string
  rawUrl: string | null
  keyValue: string | null
  mode: EncryptMode
  expiryLabel: string
  size: number
}

const EXPIRY_KEY = 'rp_expiry'
const KEEP_NAME_KEY = 'rp_keep_file_name'
const HISTORY_REFRESH_EVENT = 'rp:history-refresh'

const savedExpiry = typeof localStorage !== 'undefined' ? localStorage.getItem(EXPIRY_KEY) : null
const keepNameSaved = typeof localStorage !== 'undefined' ? localStorage.getItem(KEEP_NAME_KEY) : null

const expireValue = ref<ExpiryValue>(isValidExpiryValue(savedExpiry) ? savedExpiry : defaultExpiryValue)
const keepOriginalName = ref(keepNameSaved !== '0')
const encryptMode = ref<EncryptMode>('public')
const encryptPassword = ref('')
const showPassword = ref(false)
const stagedFiles = ref<File[]>([])

const text = ref('')
const textFileName = ref('')
const submittingText = ref(false)

const zoneDragging = ref(false)
const windowDragging = ref(false)
let dragDepth = 0

const fileInput = ref<HTMLInputElement | null>(null)
const passwordInputRef = ref<HTMLInputElement | null>(null)
const textAreaRef = ref<HTMLTextAreaElement | null>(null)
const radioRefs = ref<Array<HTMLButtonElement | null>>([])

const uploadQueue = ref<UploadQueueItem[]>([])
const shareLinks = ref<ShareLinkItem[]>([])
const copiedTarget = ref<string | null>(null)
const activeControllers = new Map<number, AbortController>()

let nextQueueId = 0
let nextShareId = 0
let queueRunning = false
let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null

const browserEncryptionReady = supportsBrowserEncryption()
const notificationStore = useNotificationStore()
const { publicSettings, refreshPublicSettings } = usePublicSettings()

const isTouchViewport = ref(
  typeof window !== 'undefined'
  && (
    window.matchMedia?.('(pointer: coarse)').matches
    || window.matchMedia?.('(max-width: 640px)').matches
    || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
  ),
)
let touchMediaQuery: MediaQueryList | null = null
let widthMediaQuery: MediaQueryList | null = null

function updateTouchViewport() {
  if (typeof window === 'undefined') return
  isTouchViewport.value = Boolean(
    window.matchMedia?.('(pointer: coarse)').matches
    || window.matchMedia?.('(max-width: 640px)').matches
    || (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0),
  )
}

const isMac = typeof navigator !== 'undefined' && /mac|iphone|ipad|ipod/i.test(navigator.platform)
const pasteShortcutLabel = formatShortcut('Mod+V', { mac: isMac })
const submitShortcutLabel = isMac ? '⌘↵' : 'Ctrl+↵'

void refreshPublicSettings()

const uploadSizeLimitBytes = computed(() => {
  const { file_size_limit_bytes: limit, file_size_limit_unlimited: unlimited } = publicSettings.value
  return limit > 0 && !unlimited ? limit : 0
})

const uploadSizeLimitText = computed(() => {
  const limit = uploadSizeLimitBytes.value
  if (!limit) return ''
  return limit >= 1024 ** 3 && limit % 1024 ** 3 === 0 ? formatGigabytes(limit) : formatBytes(limit)
})

const selectedExpiryLabel = computed(() => {
  return expiryOptions.find((option) => option.value === expireValue.value)?.label ?? '14 days'
})

const policyPrivacyText = computed(() => {
  if (encryptMode.value === 'key') return 'Encrypted in browser'
  if (encryptMode.value === 'password') return 'Password-protected'
  return 'Public link'
})

const policyRetentionText = computed(() => {
  return expireValue.value === 'never' ? 'Kept forever' : `Expires in ${selectedExpiryLabel.value}`
})

const loading = computed(() => submittingText.value)

const textByteCount = computed(() => new TextEncoder().encode(text.value).byteLength)
const textCharLabel = computed(() => {
  const count = text.value.length
  return `${count.toLocaleString()} ${count === 1 ? 'char' : 'chars'}`
})
const textByteLabel = computed(() => formatBytes(textByteCount.value))

const primaryProgressId = computed(() => {
  const active = uploadQueue.value.find(
    (item) => item.status === 'encrypting' || item.status === 'uploading' || item.status === 'processing' || item.status === 'queued',
  )
  return active?.id ?? uploadQueue.value[uploadQueue.value.length - 1]?.id ?? null
})

const latestShare = computed(() => shareLinks.value[0] ?? null)
const olderShares = computed(() => shareLinks.value.slice(1))

watch(expireValue, (value) => {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(EXPIRY_KEY, value)
  }
})

watch(keepOriginalName, (value) => {
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(KEEP_NAME_KEY, value ? '1' : '0')
  }
})

function showToast(msg: string, type: 'success' | 'error' = 'success') {
  notificationStore.push(msg, type)
}

function notifyHistoryRefresh() {
  window.dispatchEvent(new CustomEvent(HISTORY_REFRESH_EVENT))
}

function absolutePublicUrl(value: string): string {
  return new URL(value, publicSiteOrigin()).toString()
}

function extractKeyFragment(url: string): string | null {
  try {
    const parsed = new URL(url, publicSiteOrigin())
    const raw = parsed.hash.replace(/^#/, '')
    return raw ? decodeURIComponent(raw) : null
  } catch {
    const hashIndex = url.indexOf('#')
    if (hashIndex === -1) return null
    const raw = url.slice(hashIndex + 1)
    return raw ? decodeURIComponent(raw) : null
  }
}

function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true
  return Boolean(error && typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'AbortError')
}

function sanitizePasteFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[/\\]+/g, '-')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'paste.txt'
  return cleaned
}

function setEncryptMode(mode: EncryptMode, options: { focusPassword?: boolean } = {}) {
  if (mode !== 'public' && !browserEncryptionReady) {
    showToast('Browser encryption requires HTTPS or localhost.', 'error')
    return
  }
  encryptMode.value = mode
  if (mode !== 'password') {
    stagedFiles.value = []
    if (mode === 'public') {
      encryptPassword.value = ''
      showPassword.value = false
    }
  } else if (options.focusPassword) {
    void nextTick(() => passwordInputRef.value?.focus())
  }
}

function onPrivacyRadioKeydown(event: KeyboardEvent, currentIndex: number) {
  const modes: EncryptMode[] = browserEncryptionReady ? ['public', 'key', 'password'] : ['public']
  if (modes.length <= 1) return

  let nextIndex: number | null = null
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % modes.length
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + modes.length) % modes.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = modes.length - 1
  }

  if (nextIndex === null) return
  event.preventDefault()
  setEncryptMode(modes[nextIndex])
  void nextTick(() => radioRefs.value[nextIndex]?.focus())
}

function setRadioRef(index: number, el: unknown) {
  radioRefs.value[index] = el instanceof HTMLButtonElement ? el : null
}

function clearStagedFiles() {
  stagedFiles.value = []
}

async function uploadStagedFiles() {
  if (!stagedFiles.value.length) return
  if (!encryptPassword.value.trim()) {
    showToast('Enter a password before uploading', 'error')
    void nextTick(() => passwordInputRef.value?.focus())
    return
  }
  const files = [...stagedFiles.value]
  stagedFiles.value = []
  await enqueueFiles(files)
}

function onPasswordEnter() {
  if (stagedFiles.value.length > 0) {
    void uploadStagedFiles()
  }
}

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value)
    return true
  } catch {
    return false
  }
}

function markCopied(target: string) {
  copiedTarget.value = target
  if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer)
  copyFeedbackTimer = setTimeout(() => {
    copiedTarget.value = null
    copyFeedbackTimer = null
  }, 2000)
}

async function copyWithFeedback(value: string, target: string) {
  const ok = await copyText(value.trim())
  if (ok) {
    markCopied(target)
  } else {
    showToast('Copy failed', 'error')
  }
}

async function copyAllShares() {
  if (!shareLinks.value.length) return
  const payload = shareLinks.value.map((item) => item.previewUrl).join('\n')
  const ok = await copyText(payload)
  if (ok) {
    markCopied('all')
  } else {
    showToast('Copy failed', 'error')
  }
}

function clearShareLinks() {
  shareLinks.value = []
}

function pushShareLink(item: UploadQueueItem, uploadFileName: string, rawUrlValue: string) {
  const previewUrl = absolutePublicUrl(rawUrlValue.trim())
  const expiryLabel = expiryOptions.find((option) => option.value === item.expiry)?.label ?? '14 days'
  const entry: ShareLinkItem = {
    id: ++nextShareId,
    name: item.name,
    fileName: uploadFileName,
    previewUrl,
    rawUrl: item.mode === 'public' ? publicRawFileUrl(uploadFileName) : null,
    keyValue: item.mode === 'key' ? extractKeyFragment(previewUrl) : null,
    mode: item.mode,
    expiryLabel,
    size: item.size,
  }
  shareLinks.value = [
    entry,
    ...shareLinks.value.filter((existing) => existing.previewUrl !== entry.previewUrl),
  ].slice(0, 20)
  void nextTick(() => {
    document.querySelector('.share-result')?.scrollIntoView({ block: 'nearest', behavior: 'instant' as ScrollBehavior })
  })
}

function modeBadgeLabel(mode: EncryptMode): string {
  if (mode === 'key') return 'Encrypted'
  if (mode === 'password') return 'Password'
  return 'Public'
}

function queueStatusLabel(item: UploadQueueItem): string {
  if (item.status === 'queued') return 'Waiting…'
  if (item.status === 'encrypting') return 'Encrypting…'
  if (item.status === 'uploading') return 'Uploading…'
  if (item.status === 'processing') return 'Finishing on the server'
  if (item.status === 'cancelled') return 'Cancelled'
  return 'Failed'
}

function queueMetricsLabel(item: UploadQueueItem): string {
  if (item.status === 'encrypting' || item.status === 'uploading') {
    const doneBytes = Math.min(item.size, Math.max(0, Math.round((item.percent / 100) * item.size)))
    return `${formatBytes(doneBytes)} / ${formatBytes(item.size)} · ${item.percent}%`
  }
  if (item.status === 'processing') {
    return `${formatBytes(item.size)} · Finishing on the server`
  }
  if (item.status === 'cancelled') {
    return `${formatBytes(item.size)} · Cancelled`
  }
  return formatBytes(item.size)
}

function progressValueText(item: UploadQueueItem): string {
  if (item.status === 'queued') return 'Waiting to upload'
  if (item.status === 'encrypting') return `Encrypting (${item.percent}%)`
  if (item.status === 'uploading') return `Uploading (${item.percent}%)`
  if (item.status === 'processing') return 'Finishing on the server'
  return queueStatusLabel(item)
}

function isQueueItemActive(item: UploadQueueItem): boolean {
  return item.status === 'queued' || item.status === 'encrypting' || item.status === 'uploading' || item.status === 'processing'
}

function removeQueueItem(id: number) {
  uploadQueue.value = uploadQueue.value.filter((entry) => entry.id !== id)
}

function cancelQueueItem(id: number) {
  const item = uploadQueue.value.find((entry) => entry.id === id)
  if (!item) return
  const wasQueued = item.status === 'queued'
  const controller = activeControllers.get(id)
  activeControllers.delete(id)
  item.status = 'cancelled'
  item.percent = 0
  item.error = null
  if (controller) {
    controller.abort(new DOMException('Upload cancelled', 'AbortError'))
  }
  if (wasQueued) {
    item.resolveDone?.(false)
    item.resolveDone = undefined
  }
}

function retryQueueItem(id: number) {
  const item = uploadQueue.value.find((entry) => entry.id === id)
  if (!item) return
  if (item.mode === 'password' && !item.password.trim()) {
    const currentPw = encryptPassword.value.trim()
    if (!currentPw) {
      showToast('Enter a password before uploading', 'error')
      void nextTick(() => passwordInputRef.value?.focus())
      return
    }
    item.password = currentPw
  }
  item.status = 'queued'
  item.percent = 0
  item.error = null
  void processQueue()
}

function dismissQueueItem(id: number) {
  const item = uploadQueue.value.find((entry) => entry.id === id)
  const controller = activeControllers.get(id)
  activeControllers.delete(id)
  controller?.abort(new DOMException('Upload cancelled', 'AbortError'))
  if (item?.resolveDone) {
    item.resolveDone(false)
    item.resolveDone = undefined
  }
  removeQueueItem(id)
}

function applyProgressToItem(item: UploadQueueItem, progress: UploadProgress) {
  if (item.status === 'cancelled') return
  if (progress.phase === 'encrypting') {
    item.status = 'encrypting'
    item.percent = progress.percent
  } else if (progress.phase === 'uploading') {
    item.status = 'uploading'
    item.percent = progress.percent
  } else if (progress.phase === 'processing') {
    item.status = 'processing'
    item.percent = 100
  }
}

async function runQueueItem(item: UploadQueueItem): Promise<boolean> {
  if (item.status !== 'queued') return false

  const controller = new AbortController()
  activeControllers.set(item.id, controller)
  item.error = null
  item.status = item.mode !== 'public' ? 'encrypting' : 'uploading'
  item.percent = item.mode !== 'public' ? 0 : 1

  try {
    await refreshPublicSettings()
    if (uploadLimitError(item.file, item.mode !== 'public')) {
      await refreshPublicSettings(true)
    }
    if (controller.signal.aborted || (item.status as QueueItemStatus) === 'cancelled') {
      throw new DOMException('Upload cancelled', 'AbortError')
    }

    const upload = await uploadFile(item.file, {
      expiry: item.expiry === 'never' ? undefined : item.expiry,
      encrypt: item.mode === 'key',
      password: item.mode === 'password' ? item.password : undefined,
      keepFileName: item.keepFileName,
      signal: controller.signal,
      onProgress: (progress) => {
        if (activeControllers.get(item.id) !== controller) return
        applyProgressToItem(item, progress)
      },
    })

    const url = upload.url.trim()
    pushShareLink(item, upload.fileName, url)

    const label = item.mode === 'password'
      ? (item.isTextPaste ? 'Text password-encrypted' : 'Password-encrypted')
      : item.mode === 'key'
        ? (item.isTextPaste ? 'Text encrypted' : 'Encrypted')
        : (item.isTextPaste ? 'Text uploaded' : 'Uploaded')

    const copied = await copyText(url)
    if (item.isTextPaste) {
      showToast(copied ? `${label} & copied` : `${label}. Copy the link below.`)
    } else {
      showToast(copied ? `${label} & copied: ${item.name}` : `${label}: ${item.name}. Copy the link below.`)
    }

    notifyHistoryRefresh()
    removeQueueItem(item.id)
    return true
  } catch (error: unknown) {
    if (isAbortError(error) || (item.status as QueueItemStatus) === 'cancelled') {
      item.status = 'cancelled'
      item.percent = 0
      item.error = null
      return false
    }
    const message = error instanceof Error && error.message ? error.message : 'Upload failed'
    item.status = 'error'
    item.error = message
    showToast(message, 'error')
    return false
  } finally {
    if (activeControllers.get(item.id) === controller) {
      activeControllers.delete(item.id)
    }
  }
}

async function processQueue() {
  if (queueRunning) return
  queueRunning = true
  try {
    while (true) {
      const next = uploadQueue.value.find((item) => item.status === 'queued')
      if (!next) break
      const succeeded = await runQueueItem(next)
      next.resolveDone?.(succeeded)
      next.resolveDone = undefined
    }
  } finally {
    queueRunning = false
    if (uploadQueue.value.some((item) => item.status === 'queued')) {
      void processQueue()
    }
  }
}

function createQueueItem(
  file: File,
  options: {
    mode: EncryptMode
    password: string
    expiry: ExpiryValue
    keepFileName: boolean
    isTextPaste: boolean
    resolveDone?: (succeeded: boolean) => void
  },
): UploadQueueItem {
  return {
    id: ++nextQueueId,
    file,
    name: file.name,
    size: file.size,
    status: 'queued',
    percent: 0,
    error: null,
    mode: options.mode,
    password: options.password,
    expiry: options.expiry,
    keepFileName: options.keepFileName,
    isTextPaste: options.isTextPaste,
    resolveDone: options.resolveDone,
  }
}

async function enqueueFiles(files: FileList | File[]) {
  const arr = Array.from(files)
  if (!arr.length) return

  if (encryptMode.value === 'password' && !encryptPassword.value.trim()) {
    stagedFiles.value = [...stagedFiles.value, ...arr]
    void nextTick(() => passwordInputRef.value?.focus())
    return
  }

  const mode = encryptMode.value
  const password = encryptPassword.value.trim()
  const expiry = expireValue.value
  const keepFileName = keepOriginalName.value

  const items = arr.map((file) =>
    createQueueItem(file, {
      mode,
      password,
      expiry,
      keepFileName,
      isTextPaste: false,
    }),
  )
  uploadQueue.value.push(...items)
  await processQueue()
}

async function submitText() {
  if (!text.value.trim() || submittingText.value) return
  if (encryptMode.value === 'password' && !encryptPassword.value.trim()) {
    showToast('Enter a password before uploading', 'error')
    void nextTick(() => passwordInputRef.value?.focus())
    return
  }

  submittingText.value = true
  const resolvedName = sanitizePasteFileName(textFileName.value)
  const file = new File([text.value], resolvedName, { type: 'text/plain' })
  const mode = encryptMode.value
  const password = encryptPassword.value.trim()
  const expiry = expireValue.value
  const keepFileName = keepOriginalName.value

  try {
    const succeeded = await new Promise<boolean>((resolve) => {
      uploadQueue.value.push(
        createQueueItem(file, {
          mode,
          password,
          expiry,
          keepFileName,
          isTextPaste: true,
          resolveDone: resolve,
        }),
      )
      void processQueue()
    })
    if (succeeded) {
      text.value = ''
      textFileName.value = ''
    }
  } finally {
    submittingText.value = false
  }
}

function clearTextComposer() {
  text.value = ''
  textFileName.value = ''
}

function openFilePicker() {
  fileInput.value?.click()
}

function onClickZone() {
  openFilePicker()
}

function onZoneKeydown(event: KeyboardEvent) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    openFilePicker()
  }
}

function onFileSelect(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.length) {
    void enqueueFiles(input.files)
  }
  input.value = ''
}

function resetDragState() {
  dragDepth = 0
  windowDragging.value = false
  zoneDragging.value = false
}

function onZoneDrop(event: DragEvent) {
  event.preventDefault()
  event.stopPropagation()
  const files = event.dataTransfer?.files
  resetDragState()
  if (files?.length) {
    void enqueueFiles(files)
  }
}

function hasDraggedFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types
  if (!types) return false
  return Array.from(types).includes('Files')
}

function onWindowDragEnter(event: DragEvent) {
  if (!hasDraggedFiles(event)) return
  event.preventDefault()
  dragDepth += 1
  windowDragging.value = true
}

function onWindowDragOver(event: DragEvent) {
  if (!hasDraggedFiles(event) && !windowDragging.value) return
  event.preventDefault()
  if (event.dataTransfer) {
    event.dataTransfer.dropEffect = 'copy'
  }
}

function onWindowDragLeave(event: DragEvent) {
  if (dragDepth <= 0 && !windowDragging.value) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (
    dragDepth === 0
    || (event.relatedTarget === null && (event.target === document || event.target === document.documentElement))
  ) {
    dragDepth = 0
    windowDragging.value = false
  }
}

function onWindowDrop(event: DragEvent) {
  const files = event.dataTransfer?.files
  if (!hasDraggedFiles(event) && !windowDragging.value && !files?.length) return
  event.preventDefault()
  resetDragState()
  if (files?.length) {
    void enqueueFiles(files)
  }
}

async function handleClipboardPasteEvent(event: ClipboardEvent): Promise<boolean> {
  const dataTransfer = event.clipboardData
  if (!dataTransfer) return false

  const files: File[] = []
  let plainText = dataTransfer.getData('text/plain') || ''
  let hasStringPlainTextItem = false

  for (const item of Array.from(dataTransfer.items ?? [])) {
    if (item.kind === 'file') {
      const file = item.getAsFile()
      if (file) files.push(file)
    } else if (!plainText && item.kind === 'string' && item.type === 'text/plain') {
      hasStringPlainTextItem = true
    }
  }

  if (files.length) {
    void enqueueFiles(files)
    return true
  }

  if (!plainText && hasStringPlainTextItem) {
    for (const item of Array.from(dataTransfer.items ?? [])) {
      if (item.kind === 'string' && item.type === 'text/plain') {
        plainText += await new Promise<string>((resolve) => item.getAsString((value) => resolve(value)))
      }
    }
  }

  if (plainText) {
    text.value = plainText
    showToast('Pasted from clipboard')
    void nextTick(() => textAreaRef.value?.focus())
    return true
  }
  return false
}

function onGlobalPaste(event: ClipboardEvent) {
  if (hasOpenModalDialog()) return

  const target = event.target as HTMLElement | null
  const isEditable = isEditableEventTarget(target)
  const items = Array.from(event.clipboardData?.items ?? [])
  const hasFiles = items.some((item) => item.kind === 'file')

  if (isEditable) {
    if (target === textAreaRef.value && hasFiles) {
      event.preventDefault()
      void handleClipboardPasteEvent(event)
    }
    return
  }

  const hasPlainText = Boolean(event.clipboardData?.getData('text/plain'))
    || items.some((item) => item.kind === 'string' && item.type === 'text/plain')

  if (!hasFiles && !hasPlainText) return
  event.preventDefault()
  void handleClipboardPasteEvent(event)
}

async function pasteFromClipboard() {
  try {
    if (typeof navigator.clipboard?.read === 'function') {
      try {
        const clipboardItems = await navigator.clipboard.read()
        const files: File[] = []
        let pastedText = ''
        for (const clipboardItem of clipboardItems) {
          for (const type of clipboardItem.types) {
            if (type.startsWith('image/')) {
              const blob = await clipboardItem.getType(type)
              const ext = type.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') ?? 'png'
              files.push(new File([blob], `clipboard.${ext}`, { type }))
            } else if (type === 'text/plain') {
              const blob = await clipboardItem.getType(type)
              pastedText += await blob.text()
            }
          }
        }
        if (files.length) {
          void enqueueFiles(files)
          return
        }
        if (pastedText) {
          text.value = pastedText
          showToast('Pasted from clipboard')
          void nextTick(() => textAreaRef.value?.focus())
          return
        }
      } catch {
        // Fall back to readText() when clipboard.read() is unsupported or blocked.
      }
    }

    if (typeof navigator.clipboard?.readText === 'function') {
      const pastedText = await navigator.clipboard.readText()
      if (pastedText) {
        text.value = pastedText
        showToast('Pasted from clipboard')
        void nextTick(() => textAreaRef.value?.focus())
        return
      }
      showToast('Nothing to paste', 'error')
      return
    }

    showToast('Clipboard access is unavailable', 'error')
  } catch {
    showToast('Clipboard permission blocked', 'error')
  }
}

useShortcuts([
  {
    keys: 'u',
    description: 'Choose files to upload',
    handler: () => openFilePicker(),
  },
  {
    keys: 't',
    description: 'Focus text paste composer',
    handler: () => textAreaRef.value?.focus(),
  },
])

onMounted(() => {
  updateTouchViewport()
  touchMediaQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(pointer: coarse)') : null
  widthMediaQuery = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(max-width: 640px)') : null
  touchMediaQuery?.addEventListener?.('change', updateTouchViewport)
  widthMediaQuery?.addEventListener?.('change', updateTouchViewport)
  window.addEventListener('paste', onGlobalPaste)
  window.addEventListener('dragenter', onWindowDragEnter)
  window.addEventListener('dragover', onWindowDragOver)
  window.addEventListener('dragleave', onWindowDragLeave)
  window.addEventListener('drop', onWindowDrop)
  window.addEventListener('dragend', resetDragState)
  window.addEventListener('blur', resetDragState)
})

onBeforeUnmount(() => {
  touchMediaQuery?.removeEventListener?.('change', updateTouchViewport)
  widthMediaQuery?.removeEventListener?.('change', updateTouchViewport)
  window.removeEventListener('paste', onGlobalPaste)
  window.removeEventListener('dragenter', onWindowDragEnter)
  window.removeEventListener('dragover', onWindowDragOver)
  window.removeEventListener('dragleave', onWindowDragLeave)
  window.removeEventListener('drop', onWindowDrop)
  window.removeEventListener('dragend', resetDragState)
  window.removeEventListener('blur', resetDragState)
  if (copyFeedbackTimer) {
    clearTimeout(copyFeedbackTimer)
    copyFeedbackTimer = null
  }
  for (const controller of activeControllers.values()) {
    controller.abort(new DOMException('Upload cancelled', 'AbortError'))
  }
  activeControllers.clear()
  for (const item of uploadQueue.value) {
    item.resolveDone?.(false)
    item.resolveDone = undefined
  }
})
</script>

<template>
  <div class="files-tab">
    <header class="page-head">
      <h1>Share a file or paste</h1>
      <p class="policy-summary">
        <span>{{ policyPrivacyText }}</span>
        <span aria-hidden="true"> · </span>
        <span>{{ policyRetentionText }}</span>
        <span v-if="uploadSizeLimitText" class="upload-limit-note"> · Max {{ uploadSizeLimitText }}</span>
        <span v-if="!browserEncryptionReady" class="policy-warning"> · HTTPS required for browser encryption</span>
      </p>
    </header>

    <section class="upload-panel" aria-label="Upload composer">
      <!-- Zone A: Upload Options Bar -->
      <div class="upload-options-bar">
        <div class="privacy-segmented" role="radiogroup" aria-label="Upload privacy">
          <button
            :ref="(el) => setRadioRef(0, el)"
            type="button"
            role="radio"
            class="seg-option"
            :class="{ active: encryptMode === 'public' }"
            :aria-checked="encryptMode === 'public'"
            data-testid="encrypt-mode-public"
            @click="setEncryptMode('public')"
            @keydown="onPrivacyRadioKeydown($event, 0)"
          >
            <svg class="seg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
            <span>Public</span>
          </button>

          <button
            :ref="(el) => setRadioRef(1, el)"
            type="button"
            role="radio"
            class="seg-option is-key"
            :class="{ active: encryptMode === 'key' }"
            :aria-checked="encryptMode === 'key'"
            :disabled="!browserEncryptionReady"
            :title="browserEncryptionReady ? 'Encrypted in browser with a random link key' : 'Browser encryption requires HTTPS or localhost.'"
            data-testid="encrypt-toggle"
            @click="setEncryptMode('key')"
            @keydown="onPrivacyRadioKeydown($event, 1)"
          >
            <span class="seg-inner" data-testid="encrypt-mode-key">
              <svg class="seg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
              </svg>
              <span>Encrypted</span>
            </span>
          </button>

          <button
            :ref="(el) => setRadioRef(2, el)"
            type="button"
            role="radio"
            class="seg-option is-password"
            :class="{ active: encryptMode === 'password' }"
            :aria-checked="encryptMode === 'password'"
            :disabled="!browserEncryptionReady"
            :title="browserEncryptionReady ? 'Encrypted in browser with a password you choose' : 'Browser encryption requires HTTPS or localhost.'"
            data-testid="encrypt-mode-password"
            @click="setEncryptMode('password', { focusPassword: true })"
            @keydown="onPrivacyRadioKeydown($event, 2)"
          >
            <svg class="seg-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
            <span>Password</span>
          </button>
        </div>

        <div class="options-bar-right">
          <ExpirySelector v-model="expireValue" />
          <label class="keep-name-control">
            <input v-model="keepOriginalName" type="checkbox" data-testid="keep-name-toggle" />
            <span>Keep filename</span>
          </label>
        </div>
      </div>

      <!-- Conditional Password Row -->
      <Transition name="pw-row">
        <div v-if="encryptMode === 'password'" class="password-row">
          <div class="password-row-main">
            <label for="upload-encrypt-password" class="visually-hidden">Encryption password</label>
            <div class="password-input-wrap">
              <input
                id="upload-encrypt-password"
                ref="passwordInputRef"
                v-model="encryptPassword"
                :type="showPassword ? 'text' : 'password'"
                class="password-input"
                autocomplete="new-password"
                placeholder="Enter encryption password…"
                @keydown.enter.prevent="onPasswordEnter"
              />
              <button
                type="button"
                class="password-visibility-btn"
                :aria-label="showPassword ? 'Hide password' : 'Show password'"
                :title="showPassword ? 'Hide password' : 'Show password'"
                @click="showPassword = !showPassword"
              >
                <svg v-if="showPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 3l18 18" />
                  <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                  <path d="M9.9 4.2A10.8 10.8 0 0 1 12 4c5.3 0 9.5 4.2 10.5 8-.4 1.6-1.5 3.3-3 4.8" />
                  <path d="M6.2 6.2C4.3 7.7 2.9 9.8 2 12c1 3.8 5.2 8 10 8 1 0 2-.2 2.9-.5" />
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d="M2 12s3.8-8 10-8 10 8 10 8-3.8 8-10 8-10-8-10-8z" />
                  <circle cx="12" cy="12" r="3" />
                </svg>
              </button>
            </div>
            <p v-if="!stagedFiles.length" class="password-note">
              Used to encrypt locally; never sent to the server.
            </p>
          </div>

          <div v-if="stagedFiles.length" class="staged-files-bar" role="status">
            <span class="staged-note">
              {{ stagedFiles.length }} {{ stagedFiles.length === 1 ? 'file' : 'files' }} staged. Enter password and click Upload staged.
            </span>
            <div class="staged-actions">
              <button
                type="button"
                class="btn-primary btn-sm"
                :disabled="!encryptPassword.trim() || loading"
                @click="uploadStagedFiles"
              >
                Upload staged
              </button>
              <button type="button" class="btn-ghost btn-xs" @click="clearStagedFiles">
                Clear
              </button>
            </div>
          </div>
        </div>
      </Transition>

      <!-- Zone B: Tactile Dropzone + Single-Click Clipboard Paste -->
      <div class="dropzone-section">
        <div
          class="upload-zone"
          :class="{ 'drag-over': zoneDragging || windowDragging }"
          role="button"
          tabindex="0"
          aria-label="Drop files, browse, or paste from clipboard"
          @click="onClickZone"
          @keydown="onZoneKeydown"
          @dragover.prevent="zoneDragging = true"
          @dragleave="zoneDragging = false"
          @drop="onZoneDrop"
        >
          <input
            ref="fileInput"
            type="file"
            multiple
            class="visually-hidden"
            tabindex="-1"
            aria-hidden="true"
            @change="onFileSelect"
          />

          <div class="upload-icon-tile" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="16 16 12 12 8 16" />
              <line x1="12" y1="12" x2="12" y2="21" />
              <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
            </svg>
          </div>

          <div class="upload-zone-title">
            {{ isTouchViewport ? 'Choose files or paste from clipboard' : `Drop files, browse, or press ${pasteShortcutLabel}` }}
          </div>
          <p class="upload-zone-subtitle">
            {{ isTouchViewport ? 'Select one or multiple files to share' : 'Any file type · multiple files supported' }}
          </p>

          <div class="upload-zone-actions" @click.stop>
            <button type="button" class="btn-secondary btn-sm" @click="openFilePicker">
              Browse files
            </button>
            <button
              type="button"
              class="btn-secondary btn-sm"
              data-testid="paste-area"
              @click="pasteFromClipboard"
            >
              Paste from clipboard
            </button>
          </div>
        </div>
      </div>

      <!-- Zone C: Upload Queue / Progress Strip -->
      <div
        v-if="uploadQueue.length"
        class="upload-queue-section"
        role="region"
        aria-label="Upload progress"
      >
        <div
          v-for="item in uploadQueue"
          :key="item.id"
          class="queue-item"
          :class="[`is-${item.status}`]"
          :data-testid="item.id === primaryProgressId ? 'upload-progress' : undefined"
        >
          <div class="queue-item-header">
            <div class="queue-item-title">
              <span class="queue-item-name">{{ item.name }}</span>
              <span class="queue-item-phase">{{ queueStatusLabel(item) }}</span>
            </div>
            <div class="queue-item-right">
              <span class="queue-item-metrics">{{ queueMetricsLabel(item) }}</span>
              <button
                v-if="isQueueItemActive(item)"
                type="button"
                class="btn-ghost btn-xs"
                @click="cancelQueueItem(item.id)"
              >
                Cancel
              </button>
              <template v-else>
                <button
                  type="button"
                  class="btn-secondary btn-xs"
                  @click="retryQueueItem(item.id)"
                >
                  Retry
                </button>
                <button
                  type="button"
                  class="btn-ghost btn-xs"
                  @click="dismissQueueItem(item.id)"
                >
                  Dismiss
                </button>
              </template>
            </div>
          </div>

          <div
            v-if="item.status !== 'error' && item.status !== 'cancelled'"
            class="progress-track"
            role="progressbar"
            :aria-label="`Upload progress for ${item.name}`"
            :aria-valuenow="item.status === 'processing' ? undefined : item.percent"
            :aria-valuetext="progressValueText(item)"
            aria-valuemin="0"
            aria-valuemax="100"
          >
            <div
              class="progress-fill"
              :class="{ indeterminate: item.status === 'processing' || item.status === 'queued' }"
              :style="item.status === 'processing' || item.status === 'queued' ? undefined : { width: `${item.percent}%` }"
            />
          </div>

          <p v-if="item.status === 'error' && item.error" class="queue-item-error" role="alert">
            {{ item.error }}
          </p>
        </div>
      </div>

      <!-- Zone D: Text Paste Composer -->
      <div class="text-composer-section">
        <div class="text-composer-header">
          <div class="text-composer-title-group">
            <label for="text-paste-input" class="text-composer-label">Or paste text</label>
            <input
              v-model="textFileName"
              type="text"
              class="paste-filename-input"
              placeholder="paste.txt"
              aria-label="Paste filename"
              autocomplete="off"
              spellcheck="false"
            />
          </div>
          <span class="text-composer-stats">{{ textCharLabel }} · {{ textByteLabel }}</span>
        </div>

        <textarea
          id="text-paste-input"
          ref="textAreaRef"
          v-model="text"
          data-testid="text-paste"
          class="text-paste-input"
          rows="5"
          placeholder="Paste logs, code, notes, or snippets…"
          @keydown.ctrl.enter.prevent="submitText"
          @keydown.meta.enter.prevent="submitText"
        />

        <div class="text-composer-footer">
          <button
            type="button"
            class="btn-ghost btn-sm"
            :disabled="!text.trim() && !textFileName.trim()"
            @click="clearTextComposer"
          >
            Clear
          </button>

          <div class="text-composer-submit-group">
            <span class="submit-shortcut-hint" aria-hidden="true">
              <kbd>{{ submitShortcutLabel }}</kbd>
              <span>to upload</span>
            </span>
            <button
              type="button"
              class="btn-primary"
              :disabled="loading || !text.trim()"
              @click="submitText"
            >
              {{ loading ? 'Uploading…' : 'Upload Text' }}
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- Zone E: Recent Share Result Card -->
    <section v-if="latestShare" class="share-result" aria-label="Share links">
      <div class="share-latest" data-testid="share-row">
        <div class="share-latest-header">
          <div class="share-latest-identity">
            <svg class="share-check-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <polyline points="9 12 11.5 14.5 15.5 9.5" />
            </svg>
            <span class="share-file">{{ latestShare.name }}</span>
            <span class="share-meta-line">
              <span :class="`mode-${latestShare.mode}`">{{ modeBadgeLabel(latestShare.mode) }}</span>
              <span aria-hidden="true"> · </span>
              <span>{{ latestShare.expiryLabel }}</span>
              <span aria-hidden="true"> · </span>
              <span>{{ formatBytes(latestShare.size) }}</span>
            </span>
          </div>

          <div v-if="shareLinks.length > 1" class="share-session-actions">
            <button type="button" class="btn-ghost btn-xs" @click="copyAllShares">
              <svg v-if="copiedTarget === 'all'" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copiedTarget === 'all' ? 'Copied' : 'Copy all' }}</span>
            </button>
            <button type="button" class="btn-ghost btn-xs" @click="clearShareLinks">
              Clear
            </button>
          </div>
        </div>

        <div class="share-url-row">
          <div class="share-url-box">
            <a :href="latestShare.previewUrl" target="_blank" rel="noopener" class="share-url-link">
              {{ latestShare.previewUrl }}
            </a>
          </div>

          <div class="share-actions">
            <button
              type="button"
              class="btn-secondary btn-sm share-action-btn"
              @click="copyWithFeedback(latestShare.previewUrl, `link-${latestShare.id}`)"
            >
              <svg v-if="copiedTarget === `link-${latestShare.id}`" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copiedTarget === `link-${latestShare.id}` ? 'Copied' : 'Copy Link' }}</span>
            </button>

            <button
              v-if="latestShare.mode === 'public' && latestShare.rawUrl"
              type="button"
              class="btn-ghost btn-sm share-action-btn"
              @click="copyWithFeedback(latestShare.rawUrl ?? '', `raw-${latestShare.id}`)"
            >
              <svg v-if="copiedTarget === `raw-${latestShare.id}`" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copiedTarget === `raw-${latestShare.id}` ? 'Copied' : 'Copy Raw' }}</span>
            </button>

            <button
              v-else-if="latestShare.mode === 'key' && latestShare.keyValue"
              type="button"
              class="btn-ghost btn-sm share-action-btn"
              @click="copyWithFeedback(latestShare.keyValue ?? '', `key-${latestShare.id}`)"
            >
              <svg v-if="copiedTarget === `key-${latestShare.id}`" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copiedTarget === `key-${latestShare.id}` ? 'Copied' : 'Copy Key' }}</span>
            </button>

            <a
              class="btn-ghost btn-sm share-open-link"
              :href="latestShare.previewUrl"
              target="_blank"
              rel="noopener"
            >
              Open ↗
            </a>
          </div>
        </div>
      </div>

      <div v-if="olderShares.length" class="share-history-list">
        <div
          v-for="share in olderShares"
          :key="share.id"
          class="share-history-row"
          data-testid="share-row"
        >
          <div class="share-history-meta">
            <span class="share-file">{{ share.name }}</span>
            <a :href="share.previewUrl" target="_blank" rel="noopener" class="share-history-url">
              {{ share.previewUrl }}
            </a>
          </div>
          <div class="share-history-actions">
            <button
              type="button"
              class="btn-ghost btn-xs share-action-btn"
              @click="copyWithFeedback(share.previewUrl, `link-${share.id}`)"
            >
              <svg v-if="copiedTarget === `link-${share.id}`" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>{{ copiedTarget === `link-${share.id}` ? 'Copied' : 'Copy' }}</span>
            </button>
            <a
              class="btn-ghost btn-xs share-open-link"
              :href="share.previewUrl"
              target="_blank"
              rel="noopener"
            >
              Open ↗
            </a>
          </div>
        </div>
      </div>
    </section>

    <Teleport to="body">
      <Transition name="drop-overlay-fade">
        <div v-if="windowDragging" class="window-drop-overlay" aria-hidden="true">
          <div class="window-drop-card">
            <div class="window-drop-icon">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="16 16 12 12 8 16" />
                <line x1="12" y1="12" x2="12" y2="21" />
                <path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3" />
              </svg>
            </div>
            <div class="window-drop-title">Drop files anywhere to upload</div>
            <p class="window-drop-sub">{{ policyPrivacyText }} · {{ policyRetentionText }}</p>
          </div>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.files-tab {
  width: 100%;
  max-width: 780px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  padding-bottom: 18px;
}

.page-head {
  margin-bottom: 16px;
}

.page-head h1 {
  margin: 0;
  color: var(--text);
  font-size: var(--fs-display);
  font-weight: 600;
  letter-spacing: -0.025em;
  line-height: var(--lh-tight);
}

.policy-summary {
  margin-top: 6px;
  color: var(--text2);
  font-size: 13px;
  line-height: 1.5;
}

.upload-limit-note {
  color: var(--text2);
}

.policy-warning {
  color: var(--amber);
  font-weight: 500;
}

/* Unified Composer Surface */
.upload-panel {
  position: relative;
  background: var(--bg1);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: none;
  overflow: visible;
  display: flex;
  flex-direction: column;
}

/* Zone A: Upload Options Bar */
.upload-options-bar {
  background: color-mix(in srgb, var(--bg2) 55%, var(--bg1));
  border-bottom: 1px solid var(--border);
  border-top-left-radius: calc(var(--radius-lg) - 1px);
  border-top-right-radius: calc(var(--radius-lg) - 1px);
  padding: 12px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.privacy-segmented {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  gap: 2px;
  background: var(--bg2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.seg-option {
  min-height: 30px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: calc(var(--radius-sm) - 2px);
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out),
    border-color var(--duration-fast) var(--ease-out),
    box-shadow var(--duration-fast) var(--ease-out);
}

.seg-inner {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.seg-icon {
  flex: none;
  color: var(--text3);
  transition: color var(--duration-fast) var(--ease-out);
}

.seg-option:hover:not(:disabled):not(.active) {
  color: var(--text);
  background: color-mix(in srgb, var(--bg1) 50%, transparent);
}

.seg-option:hover:not(:disabled):not(.active) .seg-icon {
  color: var(--text2);
}

.seg-option.active {
  background: var(--bg1);
  color: var(--text);
  font-weight: 600;
  border-color: var(--border);
  box-shadow: var(--shadow-sm);
}

.seg-option.active .seg-icon {
  color: var(--text);
}

.seg-option.is-key.active .seg-icon {
  color: var(--accent);
}

.seg-option.is-password.active .seg-icon {
  color: var(--amber);
}

.options-bar-right {
  display: inline-flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.keep-name-control {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
  padding: 0 2px;
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
  cursor: pointer;
  user-select: none;
}

.keep-name-control:hover {
  color: var(--text);
}

/* Conditional Password Row */
.password-row {
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--amber-bg) 38%, var(--bg1));
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.password-row-main {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.password-input-wrap {
  position: relative;
  flex: 1 1 240px;
  max-width: 340px;
}

.password-input {
  width: 100%;
  min-height: 36px;
  padding-right: 40px;
  font-size: var(--fs-sm);
  background: var(--bg1);
}

.password-visibility-btn {
  position: absolute;
  right: 4px;
  top: 50%;
  transform: translateY(-50%);
  width: 30px;
  height: 30px;
  min-width: 30px;
  min-height: 30px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.password-visibility-btn:hover {
  color: var(--text);
  background: var(--surface2);
}

.password-note {
  margin: 0;
  color: var(--text2);
  font-size: var(--fs-xs);
}

.staged-files-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border: 1px solid var(--amber-border);
  border-radius: var(--radius-sm);
  background: var(--amber-bg);
}

.staged-note {
  color: var(--amber);
  font-size: var(--fs-xs);
  font-weight: 500;
}

.staged-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.pw-row-enter-active,
.pw-row-leave-active {
  transition: opacity var(--duration-fast) var(--ease-out), transform var(--duration-fast) var(--ease-out);
}

.pw-row-enter-from,
.pw-row-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

/* Zone B: Tactile Dropzone */
.dropzone-section {
  padding: 20px 20px 16px;
}

.upload-zone {
  border: 1px dashed var(--border2);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--bg2) 32%, var(--bg1));
  color: var(--text2);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 172px;
  padding: 28px 20px;
  text-align: center;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    background var(--duration-fast) var(--ease-out);
}

.upload-zone:hover,
.upload-zone.drag-over {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.upload-icon-tile {
  width: 44px;
  height: 44px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border2);
  background: var(--bg1);
  color: var(--text2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: 2px;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.upload-zone:hover .upload-icon-tile,
.upload-zone.drag-over .upload-icon-tile {
  border-color: color-mix(in srgb, var(--accent) 50%, var(--border2));
  color: var(--accent);
}

.upload-zone-title {
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 600;
  letter-spacing: -0.015em;
}

.upload-zone-subtitle {
  margin: 0;
  color: var(--text2);
  font-size: var(--fs-sm);
}

.upload-zone-actions {
  margin-top: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}

/* Zone C: Upload Queue / Progress Strip */
.upload-queue-section {
  padding: 0 20px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.queue-item {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg2);
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.queue-item.is-error {
  border-color: var(--error-border);
  background: color-mix(in srgb, var(--danger-bg) 55%, var(--bg1));
}

.queue-item-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.queue-item-title {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.queue-item-name {
  color: var(--text);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.queue-item-phase {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}

.queue-item.is-error .queue-item-phase {
  color: var(--red);
}

.queue-item-right {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.queue-item-metrics {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
}

.progress-track {
  width: 100%;
  height: 6px;
  background: var(--bg);
  border: 1px solid var(--border2);
  border-radius: var(--radius-xs);
  overflow: hidden;
  position: relative;
}

.progress-fill {
  height: 100%;
  width: 0;
  background: var(--accent);
  border-radius: var(--radius-xs);
  transition: width 0.14s ease;
}

.progress-fill.indeterminate {
  width: 40%;
  position: relative;
  animation: progress-indeterminate 1.2s var(--ease-out) infinite;
}

@keyframes progress-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(260%); }
}

.queue-item-error {
  margin: 0;
  color: var(--red);
  font-size: var(--fs-xs);
  line-height: 1.4;
}

/* Zone D: Text Paste Composer */
.text-composer-section {
  border-top: 1px solid var(--border);
  padding: 16px 20px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.text-composer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.text-composer-title-group {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.text-composer-label {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
}

.paste-filename-input {
  width: 164px;
  min-height: 28px;
  height: 28px;
  padding: 2px 9px;
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  background: var(--bg2);
  border-color: var(--border2);
}

.text-composer-stats {
  color: var(--text3);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
}

.text-paste-input {
  width: 100%;
  min-height: 132px;
  resize: vertical;
  border-radius: var(--radius-md);
  padding: 12px 14px;
  background: var(--bg);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}

.text-composer-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.text-composer-submit-group {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-left: auto;
}

.submit-shortcut-hint {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--text3);
  font-size: var(--fs-xs);
}

/* Zone E: Recent Share Result Card */
.share-result {
  margin-top: 16px;
  background: var(--bg1);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.share-latest {
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.share-latest-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.share-latest-identity {
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.share-check-icon {
  flex: none;
  color: var(--accent);
}

.share-file {
  color: var(--text);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 600;
  overflow-wrap: anywhere;
}

.share-meta-line {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  color: var(--text3);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
}

.share-meta-line .mode-key {
  color: var(--accent);
  font-weight: 500;
}

.share-meta-line .mode-password {
  color: var(--amber);
  font-weight: 500;
}

.share-session-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.share-url-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.share-url-box {
  flex: 1 1 260px;
  min-width: 0;
  padding: 7px 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}

.share-url-link {
  display: block;
  color: var(--accent-h);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.share-url-link:hover {
  text-decoration: underline;
}

.share-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.share-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.share-open-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  text-decoration: none;
  border-radius: var(--radius-sm);
  font-family: var(--font);
  font-weight: 500;
  white-space: nowrap;
  transition:
    background var(--duration-fast) var(--ease-out),
    border-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.share-history-list {
  border-top: 1px solid var(--border);
  background: color-mix(in srgb, var(--bg2) 35%, var(--bg1));
  display: flex;
  flex-direction: column;
}

.share-history-row {
  padding: 10px 16px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  border-top: 1px solid var(--border);
}

.share-history-row:first-child {
  border-top: 0;
}

.share-history-meta {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.share-history-meta .share-file {
  font-size: var(--fs-xs);
}

.share-history-url {
  color: var(--text2);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.share-history-url:hover {
  color: var(--accent-h);
  text-decoration: underline;
}

.share-history-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}

/* Full-Window Drag-and-Drop Overlay */
.window-drop-overlay {
  position: fixed;
  inset: 0;
  z-index: 1200;
  pointer-events: none;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  backdrop-filter: blur(4px);
}

.window-drop-card {
  width: min(440px, 100%);
  padding: 32px 28px;
  border: 2px dashed var(--accent);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-lg), var(--card-inset);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  text-align: center;
}

.window-drop-icon {
  width: 52px;
  height: 52px;
  border-radius: var(--radius-md);
  background: var(--accent-soft);
  color: var(--accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.window-drop-title {
  color: var(--text);
  font-size: var(--fs-h1);
  font-weight: 600;
}

.window-drop-sub {
  margin: 0;
  color: var(--text2);
  font-size: var(--fs-sm);
}

.drop-overlay-fade-enter-active,
.drop-overlay-fade-leave-active {
  transition: opacity var(--duration-fast) var(--ease-out);
}

.drop-overlay-fade-enter-from,
.drop-overlay-fade-leave-to {
  opacity: 0;
}

@media (max-width: 640px) {
  .upload-options-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
    padding: 12px;
  }

  .privacy-segmented {
    width: 100%;
    display: flex;
    flex-wrap: wrap;
  }

  .seg-option {
    flex: 1 1 auto;
    min-height: 40px;
    height: auto;
    justify-content: center;
    padding: 6px 10px;
  }

  .options-bar-right {
    width: 100%;
    justify-content: space-between;
    gap: 10px;
  }

  .keep-name-control {
    min-height: 40px;
  }

  .password-row {
    padding: 12px;
  }

  .password-input-wrap {
    max-width: none;
  }

  .password-input {
    min-height: 40px;
  }

  .password-visibility-btn {
    width: 40px;
    height: 40px;
    min-width: 40px;
    min-height: 40px;
    right: 0;
  }

  .dropzone-section {
    padding: 14px 12px 12px;
  }

  .upload-zone {
    min-height: 156px;
    padding: 22px 14px;
  }

  .upload-zone-actions {
    width: 100%;
  }

  .upload-zone-actions button {
    min-height: 40px;
    flex: 1 1 140px;
  }

  .upload-queue-section {
    padding: 0 12px 12px;
  }

  .queue-item-right button {
    min-height: 40px;
  }

  .text-composer-section {
    padding: 14px 12px 16px;
  }

  .paste-filename-input {
    min-height: 40px;
    height: 40px;
    width: 100%;
    max-width: 220px;
  }

  .text-composer-footer {
    align-items: stretch;
  }

  .text-composer-footer button,
  .staged-actions button {
    min-height: 40px;
  }

  .submit-shortcut-hint {
    display: none;
  }

  .share-result {
    scroll-margin-bottom: calc(var(--mobile-bar-space) + var(--space-2));
  }

  .share-latest {
    padding: 12px;
  }

  .share-url-row {
    flex-direction: column;
    align-items: stretch;
  }

  .share-url-box {
    flex-basis: auto;
  }

  .share-actions {
    justify-content: flex-start;
  }

  .share-actions .btn-sm,
  .share-session-actions .btn-xs,
  .share-history-actions .btn-xs {
    min-height: 40px;
    padding: 6px 12px;
  }

  .share-history-row {
    padding: 10px 12px;
    flex-direction: column;
    align-items: stretch;
  }

  .share-history-actions {
    justify-content: flex-end;
  }
}
</style>
