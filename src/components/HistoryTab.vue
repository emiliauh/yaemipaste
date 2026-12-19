<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { storeToRefs } from 'pinia'
import { useRouter } from 'vue-router'
import { zip } from 'fflate'
import {
  browserFileUrl,
  deleteFile,
  downloadFileUrl,
  fileUrl,
  formatBytes,
  formatTimestamp,
  getPins,
  getPublicFileMeta,
  isOnline,
  listFiles,
  previewStoryboardUrl,
  previewThumbUrl,
  publicPathRawFileUrl,
  resolvePreviewPath,
  shareUrl,
  updatePins,
  uploadFile,
  type PasteFile,
  type PublicFileMeta,
  type VideoStoryboardManifest,
} from '../lib/api'
import { useDialogFocusTrap } from '../lib/dialogFocus'
import {
  encryptedShareUrl,
  getStoredEncryptedFile,
  rememberEncryptedFile,
  resolveDecryptionKey,
  sanitizeDecryptedMimeType,
  type DecryptionResult,
} from '../lib/e2ee'
import {
  BLOB_PREVIEW_MAX_BYTES,
  fetchAndDecryptEncryptedFile,
  fetchPayloadPrefix,
  HOVER_PREVIEW_MAX_BYTES,
  LARGE_ENCRYPTED_BYTES,
  sniffPayload,
  startDirectDownload,
} from '../lib/filePayload'
import { computeStoryboardTimestamps, formatMediaTime, prefersReducedMotion, supportsDesktopHover } from '../lib/mediaPreview'
import { usePublicSettings } from '../lib/publicSettings'
import { useShortcuts } from '../lib/shortcuts'
import {
  HOVER_THUMB_CACHE_MAX_BYTES,
  STORYBOARD_CACHE_MAX_BYTES,
  useHistoryStore,
  type CachedHistoryPreview,
} from '../stores/history'
import { useNotificationStore } from '../stores/notifications'
import ActionConfirmDialog from './ActionConfirmDialog.vue'
import FilePreview from './FilePreview.vue'
import ShareXBadge from './ShareXBadge.vue'
import SortArrow from './SortArrow.vue'

type HistoryFileEntry = PasteFile & {
  display_name?: string | null
  source?: string | null
  mime_type?: string | null
  password_salt?: string | null
}

interface PreviewState {
  file: PasteFile
  url: string
  ownsUrl: boolean
  name: string
  type: string
  textContent?: string
  textTruncated?: boolean
  tooLarge?: boolean
  x: number
  y: number
  loading: boolean
}

interface HoverPreviewState {
  file: PasteFile
  mode: 'loading' | 'image' | 'storyboard' | 'video-fallback'
  url: string
  ownsUrl: boolean
  name: string
  sizeLabel: string
  x: number
  y: number
  duration: number | null
  frameCount: number
  frameIndex: number
  frameWidth: number
  frameHeight: number
  timestamps: number[]
  loadingStoryboard?: boolean
}

type DeleteConfirmMode = 'all' | 'selected'
type PageSize = 15 | 30 | 45
type SortKey = 'file_name' | 'file_size' | 'expires_at' | 'created_at'

const PAGE_SIZES: PageSize[] = [15, 30, 45]
const HISTORY_REFRESH_EVENT = 'rp:history-refresh'
const AUTO_REFRESH_MS = 20_000
const AUTO_REFRESH_MAX_MS = 60_000
const FOCUS_REFRESH_COOLDOWN_MS = 3_000
const HOVER_DEBOUNCE_MS = 100
const HOVER_FRAME_CYCLE_MS = 750
const HOVER_STAGE_WIDTH = 248
const HOVER_STAGE_HEIGHT = 148
const STORYBOARD_NEGATIVE_TTL_MS = 60_000
const SEARCH_DEBOUNCE_MS = 150
const PASSWORD_CHANGE_LIMIT = 3
const PASSWORD_CHANGE_COUNT_KEY = 'rp_pw_change_counts'
const HISTORY_WS_ENV = (import.meta.env.VITE_HISTORY_WS ?? '').trim()
const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000
const DELETE_CONCURRENCY = 6
const ZIP_DOWNLOAD_CONCURRENCY = 4
// fflate zip builds the archive in memory, and typed arrays top out near 2 GiB.
const ZIP_MAX_TOTAL_BYTES = 1024 * 1024 * 1024
// Paces separate downloads instead of starting them all in one burst.
const DIRECT_DOWNLOAD_SPACING_MS = 1_000

const historyStore = useHistoryStore()
const { files, pinnedFiles, fileMetaMap } = storeToRefs(historyStore)
const notificationStore = useNotificationStore()
const router = useRouter()
const { refreshPublicSettings } = usePublicSettings()

function getAuthToken(): string {
  return localStorage.getItem('rp_token') ?? sessionStorage.getItem('rp_token') ?? ''
}

function authHeaders(): Record<string, string> {
  const token = getAuthToken().trim()
  return token ? { Authorization: token } : {}
}

function fileCandidateUrls(fileName: string): string[] {
  return Array.from(new Set([
    fileUrl(fileName),
    downloadFileUrl(fileName),
    browserFileUrl(fileName),
    publicPathRawFileUrl(fileName),
  ].filter(Boolean)))
}

const accountRequired = computed(() => !getAuthToken())
const loading = ref(!historyStore.loaded && !accountRequired.value)
const error = ref('')
const passwordSaltMap = ref<Record<string, string>>({})
const search = ref('')
const debouncedSearch = ref('')
const searching = ref(false)
const searchInputRef = ref<HTMLInputElement | null>(null)
const sortKey = ref<SortKey>('created_at')
const sortDir = ref<1 | -1>(-1)
const preview = ref<PreviewState | null>(null)
const hoverPreview = ref<HoverPreviewState | null>(null)
const hoverVideoRef = ref<HTMLVideoElement | null>(null)
const deleting = ref<Set<string>>(new Set())
const selectedFiles = ref<Set<string>>(new Set())
const activeRowName = ref<string | null>(null)

const rowMoreOpen = ref<string | null>(null)
const rowMoreTrigger = ref<HTMLButtonElement | null>(null)
const rowMoreMenuRef = ref<HTMLElement | null>(null)
const rowMoreMenuStyle = ref<Record<string, string>>({})
let lastMenuOpen = 0

const copiedFileName = ref<string | null>(null)
const bulkDeleting = ref(false)
const bulkDownloading = ref(false)
const pageSize = ref<PageSize>(15)
const currentPage = ref(1)

const passwordModalOpen = ref(false)
const passwordModalFile = ref<PasteFile | null>(null)
const passwordModalRef = ref<HTMLElement | null>(null)
const passwordModalCurrentInputRef = ref<HTMLInputElement | null>(null)
const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const showChangePasswords = ref(false)
const changingPassword = ref(false)
const passwordChangeError = ref('')
const passwordChangeStatus = ref('')
const passwordChangePercent = ref(0)

const passwordPreviewOpen = ref(false)
const passwordPreviewFile = ref<PasteFile | null>(null)
const passwordPreviewModalRef = ref<HTMLElement | null>(null)
const passwordPreviewInputRef = ref<HTMLInputElement | null>(null)
const passwordPreviewValue = ref('')
const showPasswordPreviewValue = ref(false)
const passwordPreviewBusy = ref(false)
const passwordPreviewError = ref('')
const passwordPromptAction = ref<'preview' | 'download'>('preview')

const keyPreviewOpen = ref(false)
const keyPreviewFile = ref<PasteFile | null>(null)
const keyPreviewModalRef = ref<HTMLElement | null>(null)
const keyPreviewInputRef = ref<HTMLInputElement | null>(null)
const keyPreviewValue = ref('')
const showKeyPreviewValue = ref(false)
const keyPreviewBusy = ref(false)
const keyPreviewError = ref('')
const keyPromptAction = ref<'preview' | 'download'>('preview')

const deleteConfirmOpen = ref(false)
const deleteConfirmMode = ref<DeleteConfirmMode>('selected')
const deleteAcknowledged = ref(false)
const wsConnected = ref(false)
const compactFileNames = ref(typeof window !== 'undefined' ? window.matchMedia('(max-width: 820px)').matches : false)

let lastPointerType = 'mouse'
let hoverToken = 0
let hoverTimer: ReturnType<typeof setTimeout> | null = null
let hoverCycleTimer: ReturnType<typeof setInterval> | null = null
let hoverClientX = 0
let hoverClientY = 0
let hoverAbortController: AbortController | null = null
let previewToken = 0
let compactFileNamesMediaQuery: MediaQueryList | null = null
let historyRequestSequence = 0
let copiedFileTimer: ReturnType<typeof setTimeout> | null = null
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let refreshBackoffMs = AUTO_REFRESH_MS
let lastForegroundRefreshAt = 0
let isUnmounted = false
let historySocket: WebSocket | null = null
let historySocketReconnectTimer: ReturnType<typeof setTimeout> | null = null
let historySocketReconnectDelay = 1_000

const inflightMeta = new Set<string>()
// A successful delete can race the periodic/WebSocket refresh with a briefly
// stale server snapshot. Keep the row hidden until a snapshot confirms that
// the server has removed it, so the UI never resurrects deleted history.
const optimisticDeletedFiles = new Set<string>()

function isAbortError(value: unknown): boolean {
  return (value instanceof DOMException && value.name === 'AbortError')
    || (typeof value === 'object' && value !== null && 'name' in value && (value as { name?: unknown }).name === 'AbortError')
}

function showToast(msg: string, type: 'success' | 'error' = 'success') {
  notificationStore.push(msg, type)
}

function clearPreviewObjectUrl(state: { ownsUrl: boolean; url: string } | null) {
  if (state?.ownsUrl && state.url.startsWith('blob:')) {
    URL.revokeObjectURL(state.url)
  }
}

function getFreshCachedStoryboard(fileName: string) {
  const cached = historyStore.getCachedStoryboard(fileName)
  if (!cached) return undefined
  if (!cached.manifest.supported && cached.cachedAt != null && Date.now() - cached.cachedAt >= STORYBOARD_NEGATIVE_TTL_MS) {
    historyStore.deleteCachedHoverMedia(fileName)
    return undefined
  }
  return cached
}

function reconcileHistoryFiles(nextFiles: HistoryFileEntry[]): HistoryFileEntry[] {
  const serverNames = new Set(nextFiles.map((file) => file.file_name))
  for (const fileName of optimisticDeletedFiles) {
    if (!serverNames.has(fileName)) optimisticDeletedFiles.delete(fileName)
  }
  return nextFiles.filter((file) => !optimisticDeletedFiles.has(file.file_name))
}

function hasInlineListMeta(item: HistoryFileEntry): boolean {
  return !(
    item.display_name === undefined
    && item.source === undefined
    && item.mime_type === undefined
    && item.password_salt === undefined
  )
}

function mergeListMetadata(items: HistoryFileEntry[]) {
  const metaUpdates: Record<string, PublicFileMeta> = {}
  let saltChanged = false
  const nextSalts = { ...passwordSaltMap.value }

  for (const item of items) {
    if (typeof item.password_salt === 'string' && item.password_salt.trim()) {
      if (nextSalts[item.file_name] !== item.password_salt.trim()) {
        nextSalts[item.file_name] = item.password_salt.trim()
        saltChanged = true
      }
    }
    if (!hasInlineListMeta(item)) continue
    const existing = fileMetaMap.value[item.file_name]
    const resolvedDisplay = item.display_name ?? existing?.display_name ?? item.file_name
    metaUpdates[item.file_name] = {
      file_name: item.file_name,
      display_name: resolvedDisplay,
      uploader: existing?.uploader ?? 'Unknown (token user)',
      source: item.source !== undefined ? item.source : (existing?.source ?? null),
      upload_date_utc: existing?.upload_date_utc ?? item.created_at ?? null,
      download_name: resolvedDisplay,
      file_size: item.file_size,
      mime_type: item.mime_type ?? existing?.mime_type ?? 'application/octet-stream',
    }
  }

  if (Object.keys(metaUpdates).length) {
    historyStore.mergeFileMeta(metaUpdates)
  }
  if (saltChanged) {
    passwordSaltMap.value = nextSalts
  }
}

function prunePasswordSalts(knownNames: Set<string>) {
  const entries = Object.entries(passwordSaltMap.value)
  if (!entries.length) return
  const next: Record<string, string> = {}
  let changed = false
  for (const [name, salt] of entries) {
    if (knownNames.has(name)) next[name] = salt
    else changed = true
  }
  if (changed) passwordSaltMap.value = next
}

async function readPreviewText(blob: Blob): Promise<{ text: string; truncated: boolean }> {
  const previewText = await blob.slice(0, TEXT_PREVIEW_BYTES).text()
  const truncated = blob.size > TEXT_PREVIEW_BYTES || previewText.length > TEXT_PREVIEW_CHARS
  return {
    text: truncated ? `${previewText.slice(0, TEXT_PREVIEW_CHARS)}\n\n…` : previewText,
    truncated,
  }
}

function readPasswordChangeCounts(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PASSWORD_CHANGE_COUNT_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const next: Record<string, number> = {}
    for (const [name, count] of Object.entries(parsed as Record<string, unknown>)) {
      if (Number.isFinite(count) && Number(count) >= 0) next[name] = Number(count)
    }
    return next
  } catch {
    return {}
  }
}

function writePasswordChangeCounts(counts: Record<string, number>) {
  localStorage.setItem(PASSWORD_CHANGE_COUNT_KEY, JSON.stringify(counts))
}

function getPasswordChangeCount(fileName: string): number {
  return readPasswordChangeCounts()[fileName] ?? 0
}

function setPasswordChangeCount(fileName: string, count: number) {
  const counts = readPasswordChangeCounts()
  counts[fileName] = count
  writePasswordChangeCounts(counts)
}

function passwordChangesRemaining(fileName: string): number {
  return Math.max(0, PASSWORD_CHANGE_LIMIT - getPasswordChangeCount(fileName))
}

function mapRawHistoryFile(raw: Record<string, unknown>): HistoryFileEntry | null {
  if (typeof raw.file_name !== 'string' || !raw.file_name) return null
  const fileSize = Number(raw.file_size)
  const entry: HistoryFileEntry = {
    file_name: raw.file_name,
    file_size: Number.isFinite(fileSize) ? fileSize : 0,
    expires_at: typeof raw.expires_at_utc === 'string' ? raw.expires_at_utc : null,
    created_at: typeof raw.creation_date_utc === 'string' ? raw.creation_date_utc : null,
  }
  if ('display_name' in raw) {
    entry.display_name = typeof raw.display_name === 'string' ? raw.display_name : null
  }
  if ('source' in raw) {
    entry.source = typeof raw.source === 'string' ? raw.source : null
  }
  if ('mime_type' in raw) {
    entry.mime_type = typeof raw.mime_type === 'string' ? raw.mime_type : null
  }
  if ('password_salt' in raw) {
    entry.password_salt = typeof raw.password_salt === 'string' ? raw.password_salt : null
  }
  return entry
}

function sameHistoryList(a: HistoryFileEntry[], b: HistoryFileEntry[]): boolean {
  if (a.length !== b.length) return false
  return a.every((file, index) => {
    const other = b[index]
    return file.file_name === other.file_name
      && file.file_size === other.file_size
      && file.expires_at === other.expires_at
      && file.created_at === other.created_at
      && file.display_name === other.display_name
      && file.source === other.source
      && file.mime_type === other.mime_type
      && file.password_salt === other.password_salt
  })
}

function reconcileAndApplyFiles(nextFiles: HistoryFileEntry[]): boolean {
  const reconciled = reconcileHistoryFiles(nextFiles)
  mergeListMetadata(reconciled)
  const changed = !sameHistoryList(files.value as HistoryFileEntry[], reconciled)
  if (!changed && historyStore.loaded) return false
  historyStore.setFiles(reconciled)
  const knownNames = new Set(reconciled.map((file) => file.file_name))
  selectedFiles.value = new Set([...selectedFiles.value].filter((name) => knownNames.has(name)))
  historyStore.pruneForKnownFiles(knownNames)
  prunePasswordSalts(knownNames)
  return true
}

function applyHistorySnapshot(rawFiles: unknown[]) {
  const parsed: HistoryFileEntry[] = []
  for (const item of rawFiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const normalized = mapRawHistoryFile(item as Record<string, unknown>)
    if (normalized) parsed.push(normalized)
  }
  if (reconcileAndApplyFiles(parsed)) {
    void ensureVisibleMeta()
  }
}

function resolveHistorySocketUrl(): string | null {
  if (!HISTORY_WS_ENV) return null
  try {
    const url = new URL(HISTORY_WS_ENV, window.location.origin)
    if (window.location.protocol === 'https:' && url.protocol !== 'wss:') return null
    return getAuthToken() ? url.toString() : null
  } catch {
    return null
  }
}

function clearRefreshTimer() {
  if (!refreshTimer) return
  clearTimeout(refreshTimer)
  refreshTimer = null
}

function scheduleNextRefresh() {
  clearRefreshTimer()
  if (
    isUnmounted
    || accountRequired.value
    || wsConnected.value
    || typeof document === 'undefined'
    || document.visibilityState !== 'visible'
    || !isOnline.value
  ) {
    return
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    if (
      !isUnmounted
      && !wsConnected.value
      && document.visibilityState === 'visible'
      && isOnline.value
      && !accountRequired.value
    ) {
      void refreshSilently()
    }
  }, refreshBackoffMs)
}

async function load() {
  const sequence = ++historyRequestSequence
  if (!historyStore.loaded) loading.value = true
  error.value = ''
  const pinsPromise = loadPins()
  try {
    const nextFiles = await listFiles()
    if (sequence !== historyRequestSequence) return
    reconcileAndApplyFiles(nextFiles as HistoryFileEntry[])
    await pinsPromise
    if (sequence !== historyRequestSequence) return
    await ensureVisibleMeta()
    refreshBackoffMs = AUTO_REFRESH_MS
    lastForegroundRefreshAt = Date.now()
  } catch (e: any) {
    if (sequence === historyRequestSequence) error.value = e.message ?? 'Could not load history'
  } finally {
    if (sequence === historyRequestSequence) {
      loading.value = false
      scheduleNextRefresh()
    }
  }
}

async function refreshSilently() {
  const sequence = ++historyRequestSequence
  try {
    const nextFiles = await listFiles()
    if (sequence !== historyRequestSequence) return
    if (error.value) error.value = ''
    const changed = reconcileAndApplyFiles(nextFiles as HistoryFileEntry[])
    refreshBackoffMs = AUTO_REFRESH_MS
    lastForegroundRefreshAt = Date.now()
    if (changed) await ensureVisibleMeta()
  } catch (e) {
    refreshBackoffMs = Math.min(AUTO_REFRESH_MAX_MS, refreshBackoffMs * 2)
    console.error('History auto-refresh failed', e)
  } finally {
    if (sequence === historyRequestSequence) {
      loading.value = false
      scheduleNextRefresh()
    }
  }
}

function triggerForegroundRefresh() {
  if (
    accountRequired.value
    || typeof document === 'undefined'
    || document.visibilityState !== 'visible'
    || !isOnline.value
  ) {
    return
  }
  const now = Date.now()
  if (now - lastForegroundRefreshAt < FOCUS_REFRESH_COOLDOWN_MS) return
  lastForegroundRefreshAt = now
  void refreshSilently()
}

function normalizeShareXField(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function hasShareXBadge(fileName: string): boolean {
  const meta = fileMetaMap.value[fileName]
  return normalizeShareXField(meta?.source) === 'sharex'
}

async function ensureVisibleMeta() {
  const missing: string[] = []
  for (const file of visibleRows.value) {
    const name = file.file_name
    if (fileMetaMap.value[name] || inflightMeta.has(name)) continue
    const entry = file as HistoryFileEntry
    if (hasInlineListMeta(entry)) {
      mergeListMetadata([entry])
      continue
    }
    missing.push(name)
  }
  if (!missing.length) return
  for (const name of missing) inflightMeta.add(name)
  try {
    const entries = await Promise.all(missing.map(async (fileName) => {
      try {
        const meta = await getPublicFileMeta(fileName, true)
        return [fileName, meta] as const
      } catch {
        return null
      } finally {
        inflightMeta.delete(fileName)
      }
    }))
    const merged: Record<string, PublicFileMeta> = {}
    for (const entry of entries) {
      if (entry) merged[entry[0]] = entry[1]
    }
    if (Object.keys(merged).length) historyStore.mergeFileMeta(merged)
  } finally {
    for (const name of missing) inflightMeta.delete(name)
  }
}

function setSort(key: SortKey) {
  if (sortKey.value === key) sortDir.value = sortDir.value === 1 ? -1 : 1
  else {
    sortKey.value = key
    sortDir.value = 1
  }
}

function ariaSortFor(key: SortKey): 'ascending' | 'descending' | 'none' {
  if (sortKey.value !== key) return 'none'
  return sortDir.value === 1 ? 'ascending' : 'descending'
}

function passwordSaltForFile(f: PasteFile): string {
  const stored = getStoredEncryptedFile(f.file_name)
  if (stored?.key.startsWith('pw:')) return stored.key.slice(3)
  const inlineSalt = (f as HistoryFileEntry).password_salt
  if (typeof inlineSalt === 'string' && inlineSalt.trim()) return inlineSalt.trim()
  return passwordSaltMap.value[f.file_name] ?? ''
}

function isPasswordEncryptedFile(f: PasteFile): boolean {
  return !!passwordSaltForFile(f)
}

function isEncryptedFile(f: PasteFile): boolean {
  return f.file_name.toLowerCase().endsWith('.rpenc')
    || !!getStoredEncryptedFile(f.file_name)
    || !!passwordSaltForFile(f)
}

function canDownloadEncrypted(f: PasteFile): boolean {
  const stored = getStoredEncryptedFile(f.file_name)
  return !!stored && !stored.key.startsWith('pw:')
}

function canChangeDecryptionPassword(f: PasteFile): boolean {
  return isPasswordEncryptedFile(f) && passwordChangesRemaining(f.file_name) > 0
}

function previewName(f: PasteFile): string {
  const stored = getStoredEncryptedFile(f.file_name)
  if (stored?.name) return stored.name
  const metadataName = fileMetaMap.value[f.file_name]?.display_name?.trim()
  if (metadataName) {
    if (f.file_name.toLowerCase().endsWith('.rpenc') && metadataName.toLowerCase().endsWith('.rpenc')) {
      return metadataName.slice(0, -6)
    }
    return metadataName
  }
  if (f.file_name.toLowerCase().endsWith('.rpenc')) return f.file_name.slice(0, -6)
  return f.file_name
}

function matchesSearchQuery(f: PasteFile, q: string): boolean {
  if (!q) return true
  return f.file_name.toLowerCase().includes(q) || previewName(f).toLowerCase().includes(q)
}

const filtered = computed(() => {
  const q = debouncedSearch.value.trim().toLowerCase()
  return [...files.value]
    .filter((f) => matchesSearchQuery(f, q))
    .filter((f) => !pinnedFiles.value.includes(f.file_name))
    .sort((a, b) => {
      if (sortKey.value === 'file_size') return (Number(a.file_size) - Number(b.file_size)) * sortDir.value
      if (sortKey.value === 'created_at') {
        const at = a.created_at ? Date.parse(a.created_at) : 0
        const bt = b.created_at ? Date.parse(b.created_at) : 0
        const aVal = Number.isFinite(at) ? at : 0
        const bVal = Number.isFinite(bt) ? bt : 0
        return (aVal - bVal) * sortDir.value
      }
      if (sortKey.value === 'expires_at') {
        const at = a.expires_at ? Date.parse(a.expires_at) : Infinity
        const bt = b.expires_at ? Date.parse(b.expires_at) : Infinity
        const aVal = Number.isFinite(at) ? at : Infinity
        const bVal = Number.isFinite(bt) ? bt : Infinity
        if (aVal === bVal) return 0
        return (aVal < bVal ? -1 : 1) * sortDir.value
      }
      return previewName(a).localeCompare(previewName(b)) * sortDir.value
    })
})

const pinnedFiltered = computed(() => {
  const q = debouncedSearch.value.trim().toLowerCase()
  const byName = new Map(files.value.map((f) => [f.file_name, f]))
  return pinnedFiles.value
    .map((name) => byName.get(name))
    .filter((f): f is PasteFile => !!f && matchesSearchQuery(f, q))
})

const hasActiveSearch = computed(() => debouncedSearch.value.trim().length > 0)
const matchingFiles = computed(() => [...pinnedFiltered.value, ...filtered.value])
const totalPages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize.value)))
const paginatedFiles = computed(() => {
  const start = (currentPage.value - 1) * pageSize.value
  return filtered.value.slice(start, start + pageSize.value)
})
// Pinned files render first (always), followed by the current page of
// unpinned history so they stay pinned to the top and blend in visually.
const visibleRows = computed(() => [...pinnedFiltered.value, ...paginatedFiles.value])
const summarySourceFiles = computed(() => (hasActiveSearch.value ? matchingFiles.value : files.value))
const totalBytes = computed(() => summarySourceFiles.value.reduce((sum, file) => sum + file.file_size, 0))
const encryptedCount = computed(() => summarySourceFiles.value.filter(isEncryptedFile).length)
const expiringCount = computed(() => summarySourceFiles.value.filter((file) => !!file.expires_at).length)

const latestFileDate = computed(() => {
  const timestamps = files.value
    .map((file) => (file.created_at ? Date.parse(file.created_at) : 0))
    .filter((time) => Number.isFinite(time) && time > 0)
  if (!timestamps.length) return 'No uploads yet'
  return new Date(Math.max(...timestamps)).toLocaleString()
})

const selectedFilesList = computed(() => files.value.filter((file) => selectedFiles.value.has(file.file_name)))
const selectedCount = computed(() => selectedFiles.value.size)
const hasSelection = computed(() => selectedCount.value > 0)
const allVisibleSelected = computed(
  () => visibleRows.value.length > 0 && visibleRows.value.every((file) => selectedFiles.value.has(file.file_name)),
)
const someVisibleSelected = computed(
  () => visibleRows.value.some((file) => selectedFiles.value.has(file.file_name)),
)
const allFilteredSelected = computed(
  () => matchingFiles.value.length > 0 && matchingFiles.value.every((file) => selectedFiles.value.has(file.file_name)),
)
const deleteAllTargetFiles = computed(() => (hasActiveSearch.value ? matchingFiles.value : files.value))
const deleteConfirmFiles = computed(() => (deleteConfirmMode.value === 'all' ? deleteAllTargetFiles.value : selectedFilesList.value))
const deleteConfirmCount = computed(() => deleteConfirmFiles.value.length)
const deleteConfirmTitle = computed(() => {
  if (deleteConfirmMode.value === 'all') {
    return hasActiveSearch.value ? 'Delete matching files?' : 'Delete all files?'
  }
  return 'Delete selected files?'
})
const deleteConfirmMessage = computed(() => {
  const count = deleteConfirmCount.value
  const noun = `${count} ${hasActiveSearch.value && deleteConfirmMode.value === 'all' ? 'matching ' : deleteConfirmMode.value === 'selected' ? 'selected ' : ''}file${count === 1 ? '' : 's'}`
  if (deleteConfirmMode.value === 'all') return `This will permanently delete ${noun} from your history.`
  return `This will permanently delete ${noun}.`
})
// A mixed selection still offers Pin: that action makes every selected file
// pinned. It switches to Unpin only once the whole selection is pinned.
const selectedFilesAreAllPinned = computed(() => {
  const selected = selectedFilesList.value
  return selected.length > 0 && selected.every((file) => isPinned(file.file_name))
})

const activeRowFile = computed(() => visibleRows.value.find((file) => file.file_name === activeRowName.value) ?? null)
const activeRowMoreFile = computed(() => visibleRows.value.find((file) => file.file_name === rowMoreOpen.value) ?? null)

function rowMoreMenuId(fileName: string): string {
  return `history-row-menu-${encodeURIComponent(fileName).replace(/%/g, '_')}`
}

async function copy(f: PasteFile) {
  try {
    const stored = getStoredEncryptedFile(f.file_name)
    const link = stored ? encryptedShareUrl(f.file_name, stored.key, stored.origin) : shareUrl(f.file_name)
    await navigator.clipboard.writeText(link)
    copiedFileName.value = f.file_name
    if (copiedFileTimer) clearTimeout(copiedFileTimer)
    copiedFileTimer = setTimeout(() => {
      if (copiedFileName.value === f.file_name) copiedFileName.value = null
      copiedFileTimer = null
    }, 1000)
    showToast(stored ? 'Copied link with decryption key' : 'Copied to clipboard')
  } catch {
    showToast('Copy failed', 'error')
  }
}

async function del(f: PasteFile) {
  if (deleting.value.has(f.file_name)) return
  if (rowMoreOpen.value === f.file_name) closeRowMoreMenu(false)
  if (passwordModalOpen.value && passwordModalFile.value?.file_name === f.file_name) closePasswordModal()
  if (passwordPreviewOpen.value && passwordPreviewFile.value?.file_name === f.file_name) closePasswordPreviewModal()
  if (keyPreviewOpen.value && keyPreviewFile.value?.file_name === f.file_name) closeKeyPreviewModal()
  if (hoverPreview.value?.file.file_name === f.file_name) hideHover()
  if (preview.value?.file.file_name === f.file_name) closePreview()
  deleting.value.add(f.file_name)
  try {
    await deleteFile(f.file_name)
    optimisticDeletedFiles.add(f.file_name)
    historyStore.deleteCachedPreview(f.file_name)
    historyStore.setFiles(files.value.filter((x) => x.file_name !== f.file_name))
    selectedFiles.value.delete(f.file_name)
    if (pinnedFiles.value.includes(f.file_name)) void unpinDeleted(f.file_name)
    showToast(`Deleted ${f.file_name}`)
  } catch (e: any) {
    showToast(e.message ?? 'Delete failed', 'error')
  } finally {
    deleting.value.delete(f.file_name)
  }
}

function isPinned(fileName: string): boolean {
  return pinnedFiles.value.includes(fileName)
}

async function loadPins() {
  try {
    historyStore.setPinnedFiles(await getPins())
  } catch (e: any) {
    // Pins are best-effort; the history still renders without them.
    console.error('Could not load pinned files', e)
  }
}

/** Persist the current (ordered) pin list; reverts on failure. */
async function savePins(next: string[]) {
  try {
    historyStore.setPinnedFiles(await updatePins(next))
    return true
  } catch (e: any) {
    await loadPins()
    showToast(e.message ?? 'Could not update pin', 'error')
    return false
  }
}

async function togglePin(f: PasteFile) {
  const next = [...pinnedFiles.value]
  const index = next.indexOf(f.file_name)
  if (index >= 0) next.splice(index, 1)
  else next.push(f.file_name)
  if (rowMoreOpen.value === f.file_name) closeRowMoreMenu(true)
  if (await savePins(next)) showToast(isPinned(f.file_name) ? 'Pinned to top' : 'Unpinned')
}

/** Move a pinned file up or down in the pinned order (manual reordering). */
async function movePin(fileName: string, delta: -1 | 1) {
  const next = [...pinnedFiles.value]
  const index = next.indexOf(fileName)
  const target = index + delta
  if (index < 0 || target < 0 || target >= next.length) return
  next.splice(index, 1)
  next.splice(target, 0, fileName)
  if (await savePins(next) && rowMoreOpen.value === fileName) {
    await nextTick()
    positionRowMoreMenu()
    const focusedDisabled = document.activeElement instanceof HTMLButtonElement && document.activeElement.disabled
    if (focusedDisabled) {
      rowMoreMenuRef.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
    }
  }
}

/** Toggle all selected files between the fully pinned and unpinned states. */
async function toggleSelectedPins() {
  const names = selectedFilesList.value.map((file) => file.file_name)
  if (!names.length) return
  const shouldUnpin = selectedFilesAreAllPinned.value
  const next = shouldUnpin
    ? pinnedFiles.value.filter((name) => !names.includes(name))
    : [...pinnedFiles.value, ...names.filter((name) => !pinnedFiles.value.includes(name))]
  if (await savePins(next)) {
    const verb = shouldUnpin ? 'Unpinned' : 'Pinned'
    showToast(`${verb} ${names.length} file${names.length === 1 ? '' : 's'}`)
    clearSelection()
  }
}

async function unpinDeleted(fileName: string) {
  historyStore.setPinnedFiles(pinnedFiles.value.filter((name) => name !== fileName))
  try {
    await updatePins(pinnedFiles.value)
  } catch {
    // Best-effort cleanup; a later load re-syncs the pins.
  }
}

function requestDeleteAll() {
  if (!deleteAllTargetFiles.value.length || bulkDeleting.value) return
  deleteConfirmMode.value = 'all'
  deleteAcknowledged.value = false
  deleteConfirmOpen.value = true
  closeRowMoreMenu(false)
}

async function deleteAll() {
  const targets = deleteAllTargetFiles.value.map((file) => file.file_name)
  const result = await deleteNamesConcurrently(targets)
  if (result.deleted) showToast(`Deleted ${result.deleted} file(s)`)
  if (result.failed) showToast(`${result.failed} file(s) could not be deleted`, 'error')
}

function compactPreviewName(name: string, maxBase = 15): string {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot + 1) : ''
  if (stem.length <= maxBase) return name
  return ext ? `${stem.slice(0, maxBase)}...${ext}` : `${stem.slice(0, maxBase)}...`
}

function displayName(f: PasteFile): string {
  const full = previewName(f)
  return compactFileNames.value ? compactPreviewName(full) : full
}

function splitDisplayName(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' }
  return {
    base: name.slice(0, dot),
    ext: name.slice(dot),
  }
}

function displayBaseName(f: PasteFile): string {
  return splitDisplayName(displayName(f)).base
}

function displayExtension(f: PasteFile): string {
  return splitDisplayName(displayName(f)).ext
}

function isImage(name: string) { return /\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?|ico)$/i.test(name) }
function isVideo(name: string) { return /\.(mp4|webm|mov|avi|mkv|ogv|m4v|3gp)$/i.test(name) }
function isText(name: string) { return /\.(txt|md|markdown|csv|log|json|xml|ya?ml|toml|ini|conf|cfg|js|ts|tsx|jsx|py|rs|go|java|c|cc|cpp|h|hpp|css|html?)$/i.test(name) }

function isTextMimeOrName(type: string, name: string): boolean {
  const safe = sanitizeDecryptedMimeType(type, 'preview')
  return safe.startsWith('text/') || isText(name)
}

function isPreviewMimeType(type: string, name: string): boolean {
  const safe = sanitizeDecryptedMimeType(type, 'preview')
  if (safe.startsWith('image/') || safe.startsWith('video/') || safe.startsWith('text/')) return true
  return isImage(name) || isVideo(name) || isText(name)
}

function previewKind(f: PasteFile): 'image' | 'video' | 'text' | 'none' {
  const mime = (fileMetaMap.value[f.file_name]?.mime_type ?? '').toLowerCase()
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('text/')) return 'text'
  const name = previewName(f)
  const rawName = f.file_name
  if (isImage(name) || isImage(rawName)) return 'image'
  if (isVideo(name) || isVideo(rawName)) return 'video'
  if (isText(name) || isText(rawName)) return 'text'
  return 'none'
}

function isTooLargeToDecryptForPreview(f: PasteFile): boolean {
  return isEncryptedFile(f) && f.file_size > LARGE_ENCRYPTED_BYTES
}

function canInlinePreview(f: PasteFile): boolean {
  const stored = getStoredEncryptedFile(f.file_name)
  if (previewKind(f) === 'none' || isTooLargeToDecryptForPreview(f)) return false
  if (isEncryptedFile(f)) return !!stored && !stored.key.startsWith('pw:')
  return true
}

function isFullDecryptedCache(cached: CachedHistoryPreview): boolean {
  return cached.metadata.size > 0 ? cached.blob.size === cached.metadata.size : !cached.textTruncated
}

function cacheDecryptedResult(
  file: PasteFile,
  result: DecryptionResult,
  textInfo?: { text: string; truncated: boolean },
): { blob: Blob; metadata: DecryptionResult['metadata']; textContent?: string; textTruncated: boolean } {
  const safeMime = sanitizeDecryptedMimeType(result.metadata.type, 'preview')
  const safeBlob = result.blob.type === safeMime ? result.blob : new Blob([result.blob], { type: safeMime })
  const safeMeta = { ...result.metadata, type: safeMime }
  const isBlobTruncated = safeMeta.size > 0 && safeBlob.size < safeMeta.size
  const textTruncated = Boolean(textInfo?.truncated || isBlobTruncated)

  historyStore.setCachedPreview(file.file_name, {
    blob: safeBlob,
    metadata: safeMeta,
    textContent: textInfo?.text,
    textTruncated,
  })

  return {
    blob: safeBlob,
    metadata: safeMeta,
    textContent: textInfo?.text,
    textTruncated,
  }
}

function previewStateFromCached(file: PasteFile, cached: CachedHistoryPreview, x = 0, y = 0): PreviewState {
  return {
    file,
    url: URL.createObjectURL(cached.blob),
    ownsUrl: true,
    name: cached.metadata.name || previewName(file),
    type: sanitizeDecryptedMimeType(cached.metadata.type, 'preview'),
    textContent: cached.textContent,
    textTruncated: cached.textTruncated,
    x,
    y,
    loading: false,
  }
}

function openPreviewFromDecrypted(
  file: PasteFile,
  entry: { blob: Blob; metadata: DecryptionResult['metadata']; textContent?: string; textTruncated: boolean },
) {
  previewToken += 1
  clearPreviewObjectUrl(preview.value)
  preview.value = {
    file,
    url: URL.createObjectURL(entry.blob),
    ownsUrl: true,
    name: entry.metadata.name || previewName(file),
    type: entry.metadata.type,
    textContent: entry.textContent,
    textTruncated: entry.textTruncated,
    x: 0,
    y: 0,
    loading: false,
  }
}

function positionRowMoreMenu() {
  const trigger = rowMoreTrigger.value
  const menu = rowMoreMenuRef.value
  if (!trigger || !menu) return
  const gutter = 12
  const gap = 6
  const triggerBox = trigger.getBoundingClientRect()
  const menuBox = menu.getBoundingClientRect()
  const left = Math.max(
    gutter,
    Math.min(triggerBox.right - menuBox.width, window.innerWidth - gutter - menuBox.width),
  )
  const below = triggerBox.bottom + gap
  const above = triggerBox.top - menuBox.height - gap
  const top = below + menuBox.height <= window.innerHeight - gutter
    ? below
    : Math.max(gutter, Math.min(above, window.innerHeight - menuBox.height - gutter))
  rowMoreMenuStyle.value = {
    position: 'fixed',
    left: `${left}px`,
    top: `${top}px`,
  }
}

function closeRowMoreMenu(restoreFocus = false) {
  const trigger = rowMoreTrigger.value
  rowMoreOpen.value = null
  rowMoreMenuStyle.value = {}
  if (restoreFocus && trigger?.isConnected) {
    void nextTick(() => trigger.focus())
  }
}

async function toggleRowMore(name: string, event: MouseEvent) {
  if (rowMoreOpen.value === name) {
    closeRowMoreMenu(true)
    return
  }
  rowMoreTrigger.value = event.currentTarget as HTMLButtonElement
  rowMoreOpen.value = name
  lastMenuOpen = performance.now()
  await nextTick()
  positionRowMoreMenu()
  rowMoreMenuRef.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus()
}

function onRowMenuKeydown(event: KeyboardEvent) {
  const menu = rowMoreMenuRef.value
  if (!menu) return
  const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'))
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeRowMoreMenu(true)
    return
  }
  if (!items.length) return
  const currentIndex = items.indexOf(document.activeElement as HTMLButtonElement)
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
  } else if (event.key === 'Tab') {
    closeRowMoreMenu(false)
  }
}

function openPasswordModal(file: PasteFile) {
  if (!isPasswordEncryptedFile(file)) {
    showToast('Only password-encrypted files can change decryption password', 'error')
    return
  }
  if (!canChangeDecryptionPassword(file)) {
    showToast('Password change limit reached for this file', 'error')
    return
  }
  closeRowMoreMenu(false)
  passwordModalOpen.value = true
  passwordModalFile.value = file
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  showChangePasswords.value = false
  passwordChangeError.value = ''
}

function doClosePasswordModal(force: boolean) {
  if (changingPassword.value && !force) return
  passwordModalOpen.value = false
  passwordModalFile.value = null
  currentPassword.value = ''
  newPassword.value = ''
  confirmPassword.value = ''
  showChangePasswords.value = false
  passwordChangeError.value = ''
  passwordChangeStatus.value = ''
  passwordChangePercent.value = 0
}

function closePasswordModal() {
  doClosePasswordModal(false)
}

function doClosePasswordPreviewModal(force: boolean) {
  if (passwordPreviewBusy.value && !force) return
  passwordPreviewOpen.value = false
  passwordPreviewFile.value = null
  passwordPreviewValue.value = ''
  showPasswordPreviewValue.value = false
  passwordPreviewError.value = ''
  passwordPromptAction.value = 'preview'
}

function closePasswordPreviewModal() {
  doClosePasswordPreviewModal(false)
}

function openPasswordPreviewModal(file: PasteFile, action: 'preview' | 'download' = 'preview') {
  passwordPreviewOpen.value = true
  passwordPreviewFile.value = file
  passwordPreviewValue.value = ''
  showPasswordPreviewValue.value = false
  passwordPreviewError.value = ''
  passwordPromptAction.value = action
}

function doCloseKeyPreviewModal(force: boolean) {
  if (keyPreviewBusy.value && !force) return
  keyPreviewOpen.value = false
  keyPreviewFile.value = null
  keyPreviewValue.value = ''
  showKeyPreviewValue.value = false
  keyPreviewError.value = ''
  keyPromptAction.value = 'preview'
}

function closeKeyPreviewModal() {
  doCloseKeyPreviewModal(false)
}

function openKeyPreviewModal(file: PasteFile, action: 'preview' | 'download' = 'preview') {
  keyPreviewOpen.value = true
  keyPreviewFile.value = file
  keyPreviewValue.value = ''
  showKeyPreviewValue.value = false
  keyPreviewError.value = ''
  keyPromptAction.value = action
}

useDialogFocusTrap({
  open: passwordModalOpen,
  containerRef: passwordModalRef,
  busy: changingPassword,
  initialFocusRef: passwordModalCurrentInputRef,
  onClose: closePasswordModal,
})

useDialogFocusTrap({
  open: passwordPreviewOpen,
  containerRef: passwordPreviewModalRef,
  busy: passwordPreviewBusy,
  initialFocusRef: passwordPreviewInputRef,
  onClose: closePasswordPreviewModal,
})

useDialogFocusTrap({
  open: keyPreviewOpen,
  containerRef: keyPreviewModalRef,
  busy: keyPreviewBusy,
  initialFocusRef: keyPreviewInputRef,
  onClose: closeKeyPreviewModal,
})

function setPasswordChangeProgress(status: string, percent: number) {
  passwordChangeStatus.value = status
  passwordChangePercent.value = Math.max(0, Math.min(100, Math.round(percent)))
}

async function submitPasswordChange() {
  const file = passwordModalFile.value
  if (!file || changingPassword.value) return
  const salt = passwordSaltForFile(file)
  if (!salt) {
    passwordChangeError.value = 'Password key is not available for this file.'
    return
  }
  if (!canChangeDecryptionPassword(file)) {
    passwordChangeError.value = 'Password change limit reached for this file.'
    return
  }
  if (!currentPassword.value.trim()) {
    passwordChangeError.value = 'Current password is required.'
    return
  }
  if (newPassword.value.length < 4) {
    passwordChangeError.value = 'New password must be at least 4 characters.'
    return
  }
  if (newPassword.value !== confirmPassword.value) {
    passwordChangeError.value = 'New passwords do not match.'
    return
  }
  if (newPassword.value === currentPassword.value) {
    passwordChangeError.value = 'New password must be different from the current password.'
    return
  }

  passwordChangeError.value = ''
  changingPassword.value = true
  setPasswordChangeProgress('Downloading encrypted file…', 0)
  try {
    const keyPromise = resolveDecryptionKey({ password: currentPassword.value, salt })
    const decrypted = await fetchAndDecryptEncryptedFile(fileCandidateUrls(file.file_name), keyPromise, {
      probePrefixFirst: true,
      headers: authHeaders(),
      onProgress: (percent) => {
        setPasswordChangeProgress('Downloading encrypted file…', percent * 0.42)
      },
    })
    setPasswordChangeProgress('Decrypting with current password…', 42)
    const baseName = file.file_name.toLowerCase().endsWith('.rpenc')
      ? file.file_name.slice(0, -6)
      : decrypted.metadata.name
    const plainFile = new File([decrypted.blob], baseName, {
      type: decrypted.metadata.type || 'application/octet-stream',
    })
    setPasswordChangeProgress('Uploading new encrypted file…', 45)
    const upload = await uploadFile(plainFile, {
      password: newPassword.value,
      keepFileName: true,
      onProgress: (progress) => {
        if (progress.phase === 'encrypting') {
          setPasswordChangeProgress('Uploading new encrypted file…', 45 + (progress.percent / 100) * 30)
          return
        }
        if (progress.phase === 'uploading') {
          setPasswordChangeProgress('Uploading new encrypted file…', 75 + (progress.percent / 100) * 24)
          return
        }
        setPasswordChangeProgress('Uploading new encrypted file…', 99)
      },
    })
    const nextFileName = upload.fileName
    setPasswordChangeProgress('Finalizing history…', 100)
    historyStore.deleteCachedPreview(file.file_name)
    const nextCount = getPasswordChangeCount(file.file_name) + 1
    setPasswordChangeCount(file.file_name, nextCount)
    if (nextFileName && nextFileName !== file.file_name) setPasswordChangeCount(nextFileName, nextCount)
    showToast('Decryption password updated')
    doClosePasswordModal(true)
    void (async () => {
      try {
        if (nextFileName && nextFileName !== file.file_name) {
          await deleteFile(file.file_name)
          optimisticDeletedFiles.add(file.file_name)
          historyStore.setFiles(files.value.filter((item) => item.file_name !== file.file_name))
          selectedFiles.value.delete(file.file_name)
        }
        await refreshSilently()
      } catch (err) {
        console.error('Password change post-refresh failed', err)
      }
    })()
  } catch (e: any) {
    passwordChangeError.value = e.message ?? 'Could not change decryption password'
  } finally {
    changingPassword.value = false
    passwordChangeStatus.value = ''
    passwordChangePercent.value = 0
  }
}

async function submitPasswordPreview() {
  const file = passwordPreviewFile.value
  if (!file || passwordPreviewBusy.value) return
  const salt = passwordSaltForFile(file)
  if (!salt) {
    passwordPreviewError.value = 'Password key is not available for this file.'
    return
  }
  if (!passwordPreviewValue.value.trim()) {
    passwordPreviewError.value = 'Decryption password is required.'
    return
  }
  const action = passwordPromptAction.value
  const wantTextPrefix = action === 'preview' && previewKind(file) === 'text'
  passwordPreviewError.value = ''
  passwordPreviewBusy.value = true
  try {
    const keyPromise = resolveDecryptionKey({ password: passwordPreviewValue.value, salt })
    const decrypted = await fetchAndDecryptEncryptedFile(fileCandidateUrls(file.file_name), keyPromise, {
      probePrefixFirst: true,
      headers: authHeaders(),
      ...(wantTextPrefix ? { maxPlaintextBytes: TEXT_PREVIEW_BYTES } : {}),
    })
    const textInfo = isTextMimeOrName(decrypted.metadata.type, decrypted.metadata.name)
      ? await readPreviewText(decrypted.blob)
      : undefined
    const cachedEntry = cacheDecryptedResult(file, decrypted, textInfo)

    if (action === 'download') {
      triggerDownload(cachedEntry.blob, cachedEntry.metadata.name)
      doClosePasswordPreviewModal(true)
      return
    }
    if (!isPreviewMimeType(cachedEntry.metadata.type, cachedEntry.metadata.name)) {
      throw new Error('This password-encrypted file type has no inline preview')
    }
    openPreviewFromDecrypted(file, cachedEntry)
    doClosePasswordPreviewModal(true)
  } catch (e: any) {
    passwordPreviewError.value = e.message ?? 'Could not decrypt preview'
  } finally {
    passwordPreviewBusy.value = false
  }
}

async function submitKeyPreview() {
  const file = keyPreviewFile.value
  const key = keyPreviewValue.value.trim()
  if (!file || keyPreviewBusy.value) return
  if (!key) {
    keyPreviewError.value = 'Decryption key is required.'
    return
  }
  const action = keyPromptAction.value
  const wantTextPrefix = action === 'preview' && previewKind(file) === 'text'
  keyPreviewError.value = ''
  keyPreviewBusy.value = true
  try {
    const keyPromise = resolveDecryptionKey({ rawKey: key })
    const decrypted = await fetchAndDecryptEncryptedFile(fileCandidateUrls(file.file_name), keyPromise, {
      probePrefixFirst: true,
      headers: authHeaders(),
      ...(wantTextPrefix ? { maxPlaintextBytes: TEXT_PREVIEW_BYTES } : {}),
    })
    // Only retain keys that successfully decrypt the authenticated payload.
    rememberEncryptedFile(file.file_name, key, decrypted.metadata, window.location.origin)
    const textInfo = isTextMimeOrName(decrypted.metadata.type, decrypted.metadata.name)
      ? await readPreviewText(decrypted.blob)
      : undefined
    const cachedEntry = cacheDecryptedResult(file, decrypted, textInfo)

    if (action === 'download') {
      triggerDownload(cachedEntry.blob, cachedEntry.metadata.name)
      doCloseKeyPreviewModal(true)
      return
    }
    doCloseKeyPreviewModal(true)
    openPreviewFromDecrypted(file, cachedEntry)
  } catch (e: any) {
    keyPreviewError.value = e.message ?? 'Could not decrypt preview'
  } finally {
    keyPreviewBusy.value = false
  }
}

function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  // Revoking straight away can cancel a large download before it starts.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function toggleSelection(name: string, enabled: boolean) {
  const next = new Set(selectedFiles.value)
  if (enabled) next.add(name)
  else next.delete(name)
  selectedFiles.value = next
}

function toggleSelectAll(enabled: boolean) {
  if (!enabled && allFilteredSelected.value) {
    clearSelection()
    return
  }
  const next = new Set(selectedFiles.value)
  if (enabled) {
    for (const file of visibleRows.value) next.add(file.file_name)
  } else {
    for (const file of visibleRows.value) next.delete(file.file_name)
  }
  selectedFiles.value = next
}

function selectAllFiltered() {
  selectedFiles.value = new Set(matchingFiles.value.map((file) => file.file_name))
}

function clearSelection() {
  selectedFiles.value = new Set()
}

function uniqueArchiveName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name)
    return name
  }
  const extIndex = name.lastIndexOf('.')
  const hasExt = extIndex > 0
  const stem = hasExt ? name.slice(0, extIndex) : name
  const ext = hasExt ? name.slice(extIndex) : ''
  let counter = 2
  while (used.has(`${stem}-${counter}${ext}`)) counter += 1
  const finalName = `${stem}-${counter}${ext}`
  used.add(finalName)
  return finalName
}

async function downloadIndividually(selected: PasteFile[], totalSize: number) {
  showToast(`${formatBytes(totalSize)} is too much for one zip. Starting ${selected.length} separate download(s); allow multiple downloads if your browser asks.`)
  let failed = 0
  for (const [index, file] of selected.entries()) {
    if (index > 0) await new Promise((resolve) => window.setTimeout(resolve, DIRECT_DOWNLOAD_SPACING_MS))
    try {
      // Same bytes a zip entry would hold: encrypted files stay encrypted.
      await downloadStoredFile(file)
    } catch (error) {
      console.error('Bulk download entry failed', { fileName: file.file_name, error })
      failed += 1
    }
  }
  if (failed) showToast(`${failed} of ${selected.length} download(s) could not be started`, 'error')
}

function zipAsync(entries: Record<string, Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    zip(entries, { level: 0 }, (err, data) => {
      if (err) reject(err)
      else resolve(data)
    })
  })
}

async function downloadSelectedAsZip() {
  if (!hasSelection.value || bulkDownloading.value) return
  bulkDownloading.value = true
  const headers = authHeaders()
  const selected = [...selectedFilesList.value]
  const totalSize = selected.reduce((sum, file) => sum + file.file_size, 0)
  if (totalSize > ZIP_MAX_TOTAL_BYTES) {
    try {
      await downloadIndividually(selected, totalSize)
    } finally {
      bulkDownloading.value = false
    }
    return
  }

  const entries: Record<string, Uint8Array> = {}
  const names = new Set<string>()
  const failed: string[] = []
  let cursor = 0

  try {
    const worker = async () => {
      while (cursor < selected.length) {
        const file = selected[cursor]
        cursor += 1
        try {
          const response = await fetch(fileUrl(file.file_name), { headers })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const bytes = new Uint8Array(await response.arrayBuffer())
          entries[uniqueArchiveName(file.file_name, names)] = bytes
        } catch (err) {
          console.error('Bulk download entry failed', { fileName: file.file_name, error: err })
          failed.push(file.file_name)
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(ZIP_DOWNLOAD_CONCURRENCY, selected.length) }, () => worker()),
    )

    const archiveEntries = Object.keys(entries)
    if (!archiveEntries.length) throw new Error('Download failed for all selected files')
    const archive = await zipAsync(entries)
    triggerDownload(
      new Blob([archive as BlobPart], { type: 'application/zip' }),
      `yaemipaste-history-${Date.now()}.zip`,
    )
    if (failed.length) showToast(`Downloaded ${archiveEntries.length} file(s), ${failed.length} failed`, 'error')
    else showToast(`Downloaded ${archiveEntries.length} file(s)`)
  } catch (e: any) {
    showToast(e.message ?? 'Bulk download failed', 'error')
  } finally {
    bulkDownloading.value = false
  }
}

function requestDeleteSelected() {
  if (!hasSelection.value || bulkDeleting.value) return
  deleteConfirmMode.value = 'selected'
  deleteAcknowledged.value = false
  deleteConfirmOpen.value = true
  closeRowMoreMenu(false)
}

function closeDeleteConfirm() {
  if (bulkDeleting.value) return
  deleteConfirmOpen.value = false
  deleteAcknowledged.value = false
}

async function confirmDelete() {
  if (!deleteConfirmCount.value || !deleteAcknowledged.value || bulkDeleting.value) return
  if (deleteConfirmMode.value === 'all') {
    bulkDeleting.value = true
    try {
      await deleteAll()
      deleteConfirmOpen.value = false
    } finally {
      bulkDeleting.value = false
    }
    return
  }
  await deleteSelected()
  deleteConfirmOpen.value = false
}

async function deleteSelected() {
  if (!hasSelection.value || bulkDeleting.value) return
  const selected = [...selectedFilesList.value]
  if (!selected.length) return
  bulkDeleting.value = true
  try {
    const result = await deleteNamesConcurrently(selected.map((file) => file.file_name))
    if (result.deleted) showToast(`Deleted ${result.deleted} file(s)`)
    if (result.failed) showToast(`${result.failed} file(s) could not be deleted`, 'error')
  } finally {
    bulkDeleting.value = false
  }
}

async function deleteNamesConcurrently(names: string[]): Promise<{ deleted: number; failed: number }> {
  const deletedNames = new Set<string>()
  let cursor = 0
  let failed = 0
  const worker = async () => {
    while (cursor < names.length) {
      const name = names[cursor]
      cursor += 1
      try {
        await deleteFile(name)
        deletedNames.add(name)
      } catch (err) {
        failed += 1
        console.error('Bulk delete failed', { fileName: name, error: err })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, names.length) }, () => worker()))
  if (deletedNames.size) {
    for (const name of deletedNames) {
      optimisticDeletedFiles.add(name)
      historyStore.deleteCachedPreview(name)
    }
    historyStore.setFiles(files.value.filter((file) => !deletedNames.has(file.file_name)))
    selectedFiles.value = new Set([...selectedFiles.value].filter((name) => !deletedNames.has(name)))
    const removedPinned = pinnedFiles.value.filter((name) => deletedNames.has(name))
    if (removedPinned.length) {
      historyStore.setPinnedFiles(pinnedFiles.value.filter((name) => !deletedNames.has(name)))
      void updatePins(pinnedFiles.value).catch(() => undefined)
    }
  }
  return { deleted: deletedNames.size, failed }
}

/**
 * Saves a stored file as-is. A direct link cannot carry Authorization, and
 * without a token the server searches every account's files, so a same-named
 * file of another user could answer. Only sizes that cannot reasonably sit in a
 * Blob take that path; everything else keeps the token-scoped fetch.
 */
async function downloadStoredFile(f: PasteFile) {
  const url = fileUrl(f.file_name)
  const headers = authHeaders()
  if (f.file_size > BLOB_PREVIEW_MAX_BYTES) {
    // Token-scoped check, so a stale row reports here instead of failing
    // silently in the hidden frame or falling through to someone else's file.
    const probe = await sniffPayload(url, { headers })
    if (!probe.ok) throw new Error('Download failed')
    startDirectDownload(downloadFileUrl(f.file_name))
    return
  }
  const response = await fetch(url, { headers })
  if (!response.ok) throw new Error('Download failed')
  triggerDownload(await response.blob(), f.file_name)
}

async function downloadFile(f: PasteFile) {
  const stored = getStoredEncryptedFile(f.file_name)
  const cached = isEncryptedFile(f) ? historyStore.getCachedPreview(f.file_name) : undefined
  if (cached && isFullDecryptedCache(cached)) {
    triggerDownload(cached.blob, cached.metadata.name || previewName(f))
    return
  }
  if (isPasswordEncryptedFile(f)) {
    openPasswordPreviewModal(f, 'download')
    return
  }
  if (f.file_name.toLowerCase().endsWith('.rpenc') && !stored) {
    openKeyPreviewModal(f, 'download')
    return
  }
  try {
    if (!canDownloadEncrypted(f) || !stored) {
      await downloadStoredFile(f)
      return
    }
    if (f.file_size > BLOB_PREVIEW_MAX_BYTES) showToast(`Downloading and decrypting ${previewName(f)}…`)
    const decrypted = await fetchAndDecryptEncryptedFile(
      fileCandidateUrls(f.file_name),
      resolveDecryptionKey({ rawKey: stored.key }),
      { headers: authHeaders() },
    )
    const cachedEntry = cacheDecryptedResult(f, decrypted)
    triggerDownload(cachedEntry.blob, cachedEntry.metadata.name)
  } catch (e: any) {
    showToast(e.message ?? 'Download failed', 'error')
  }
}

async function buildPreview(f: PasteFile, x = 0, y = 0, signal?: AbortSignal): Promise<PreviewState> {
  const cached = historyStore.getCachedPreview(f.file_name)
  if (cached) {
    if (cached.textContent === undefined && isTextMimeOrName(cached.metadata.type, cached.metadata.name)) {
      const textInfo = await readPreviewText(cached.blob)
      cached.textContent = textInfo.text
      cached.textTruncated = textInfo.truncated || (cached.metadata.size > 0 && cached.blob.size < cached.metadata.size)
    }
    return previewStateFromCached(f, cached, x, y)
  }

  const stored = getStoredEncryptedFile(f.file_name)
  const kind = previewKind(f)
  const apiUrl = fileUrl(f.file_name)
  const fallbackUrl = publicPathRawFileUrl(f.file_name)
  const headers = authHeaders()

  const fetchPreviewPayload = async (): Promise<Response> => {
    try {
      const response = await fetch(apiUrl, { cache: 'no-store', headers, signal })
      if (response.ok) return response
    } catch (err) {
      if (isAbortError(err)) throw err
    }
    if (fallbackUrl === apiUrl) throw new Error('Preview download failed')
    const fallback = await fetch(fallbackUrl, { cache: 'no-store', signal })
    if (!fallback.ok) throw new Error('Preview download failed')
    return fallback
  }

  const fetchTextPrefix = async () => {
    // One byte past the limit shows whether the file continues beyond it.
    const prefixBytes = TEXT_PREVIEW_BYTES + 1
    try {
      const prefix = await fetchPayloadPrefix(apiUrl, prefixBytes, { headers, signal })
      if (prefix.ok) return prefix
    } catch (err) {
      if (isAbortError(err)) throw err
    }
    if (fallbackUrl === apiUrl) throw new Error('Preview download failed')
    const fallback = await fetchPayloadPrefix(fallbackUrl, prefixBytes, { signal })
    if (!fallback.ok) throw new Error('Preview download failed')
    return fallback
  }

  // Let FilePreview stream it: the browser reads images and video by itself
  // from the URL, and text previews fetch a bounded prefix.
  const streamedPreview = (): PreviewState => ({
    file: f,
    url: apiUrl,
    ownsUrl: false,
    name: previewName(f),
    type: kind === 'image' ? 'image/*' : kind === 'video' ? 'video/*' : 'text/plain',
    x,
    y,
    loading: false,
  })

  if (!stored || stored.key.startsWith('pw:')) {
    if (kind === 'text') {
      const prefix = await fetchTextPrefix()
      if (prefix.encrypted) return streamedPreview()
      const textSlice = prefix.bytes.subarray(0, TEXT_PREVIEW_BYTES)
      const safeType = sanitizeDecryptedMimeType(prefix.contentType || 'text/plain', 'preview')
      const payload = new Blob([textSlice], { type: safeType })
      const textInfo = await readPreviewText(payload)
      const textTruncated = prefix.bytes.byteLength > TEXT_PREVIEW_BYTES || textInfo.truncated
      const metadata = {
        name: previewName(f),
        type: safeType,
        size: prefix.totalSize ?? f.file_size,
        createdAt: f.created_at ?? '',
        uploader: '',
      }
      historyStore.setCachedPreview(f.file_name, {
        blob: payload,
        metadata,
        textContent: textInfo.text,
        textTruncated,
      })
      return {
        file: f,
        url: URL.createObjectURL(payload),
        ownsUrl: true,
        name: metadata.name,
        type: metadata.type,
        textContent: textInfo.text,
        textTruncated,
        x,
        y,
        loading: false,
      }
    }
    if (kind === 'video') return streamedPreview()
    if (f.file_size > BLOB_PREVIEW_MAX_BYTES) return streamedPreview()
    const response = await fetchPreviewPayload()
    const rawBlob = await response.blob()
    const rawType = response.headers.get('content-type')
      || (kind === 'image' ? 'image/*' : 'application/octet-stream')
    const safeType = sanitizeDecryptedMimeType(rawType, 'preview')
    const payload = rawBlob.type === safeType ? rawBlob : new Blob([rawBlob], { type: safeType })
    const metadata = {
      name: previewName(f),
      type: safeType,
      size: payload.size,
      createdAt: f.created_at ?? '',
      uploader: '',
    }
    historyStore.setCachedPreview(f.file_name, { blob: payload, metadata })
    return {
      file: f,
      url: URL.createObjectURL(payload),
      ownsUrl: true,
      name: metadata.name,
      type: metadata.type,
      x,
      y,
      loading: false,
    }
  }

  const decrypted = await fetchAndDecryptEncryptedFile(
    fileCandidateUrls(f.file_name),
    resolveDecryptionKey({ rawKey: stored.key }),
    {
      headers,
      signal,
      ...(kind === 'text' ? { maxPlaintextBytes: TEXT_PREVIEW_BYTES } : {}),
    },
  )
  const textInfo = kind === 'text' || isTextMimeOrName(decrypted.metadata.type, decrypted.metadata.name)
    ? await readPreviewText(decrypted.blob)
    : undefined
  const cachedEntry = cacheDecryptedResult(f, decrypted, textInfo)
  return {
    file: f,
    url: URL.createObjectURL(cachedEntry.blob),
    ownsUrl: true,
    name: cachedEntry.metadata.name || previewName(f),
    type: cachedEntry.metadata.type,
    textContent: cachedEntry.textContent,
    textTruncated: cachedEntry.textTruncated,
    x,
    y,
    loading: false,
  }
}

function clampHoverCoords(clientX: number, clientY: number): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: clientX, y: clientY }
  const cardW = 264
  const cardH = 224
  const gutter = 12
  const offset = 18
  const preferredX = clientX + offset
  const x = preferredX + cardW <= window.innerWidth - gutter
    ? preferredX
    : Math.max(gutter, Math.min(clientX - cardW - 12, window.innerWidth - cardW - gutter))
  const preferredY = clientY + offset
  const y = preferredY + cardH <= window.innerHeight - gutter
    ? preferredY
    : Math.max(gutter, Math.min(clientY - cardH - 12, window.innerHeight - cardH - gutter))
  return { x, y }
}

const hoverFrameViewportStyle = computed<Record<string, string>>(() => {
  const hp = hoverPreview.value
  if (!hp || hp.mode !== 'storyboard' || hp.frameWidth <= 0 || hp.frameHeight <= 0) {
    return { width: `${HOVER_STAGE_WIDTH}px`, height: `${HOVER_STAGE_HEIGHT}px` }
  }
  const scale = Math.min(HOVER_STAGE_WIDTH / hp.frameWidth, HOVER_STAGE_HEIGHT / hp.frameHeight)
  const width = Math.max(48, Math.round(hp.frameWidth * scale))
  const height = Math.max(36, Math.round(hp.frameHeight * scale))
  return { width: `${width}px`, height: `${height}px` }
})

const hoverActiveTimeLabel = computed(() => {
  const hp = hoverPreview.value
  if (!hp || hp.frameCount <= 0) return ''
  const currentTs = hp.timestamps[hp.frameIndex]
  const currentLabel = formatMediaTime(currentTs)
  const totalLabel = formatMediaTime(hp.duration)
  if (currentLabel && totalLabel) return `${currentLabel} / ${totalLabel}`
  return totalLabel || currentLabel
})

function stopHoverFrameCycle() {
  if (hoverCycleTimer) {
    clearInterval(hoverCycleTimer)
    hoverCycleTimer = null
  }
}

function startHoverFrameCycle() {
  stopHoverFrameCycle()
  const hp = hoverPreview.value
  if (!hp || hp.frameCount <= 1 || prefersReducedMotion()) return
  hoverCycleTimer = setInterval(() => {
    const current = hoverPreview.value
    if (!current || current.frameCount <= 1) {
      stopHoverFrameCycle()
      return
    }
    const nextIndex = (current.frameIndex + 1) % current.frameCount
    current.frameIndex = nextIndex
    if (current.mode === 'video-fallback' && hoverVideoRef.value) {
      const targetTs = current.timestamps[nextIndex]
      if (typeof targetTs === 'number' && Number.isFinite(targetTs) && hoverVideoRef.value.readyState >= 1) {
        try {
          hoverVideoRef.value.currentTime = targetTs
        } catch {
          // Ignore transient seek errors on partially buffered metadata.
        }
      }
    }
  }, HOVER_FRAME_CYCLE_MS)
}

function onHoverVideoMetadata() {
  const video = hoverVideoRef.value
  const hp = hoverPreview.value
  if (!video || !hp || hp.mode !== 'video-fallback') return
  const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : null
  if (dur === null) return
  const stamps = computeStoryboardTimestamps(dur)
  hp.duration = dur
  hp.timestamps = stamps
  hp.frameCount = stamps.length
  hp.frameIndex = 0
  if (typeof stamps[0] === 'number' && stamps[0] > 0) {
    try {
      video.currentTime = stamps[0]
    } catch {
      // Ignore initial seek failure before frame decode.
    }
  }
  startHoverFrameCycle()
}

function onRowPointerEnter(event: PointerEvent) {
  if (event.pointerType) lastPointerType = event.pointerType
  if (event.pointerType === 'touch') hideHover()
}

function onRowPointerMove(event: PointerEvent) {
  if (event.pointerType) lastPointerType = event.pointerType
  if (event.pointerType === 'touch') {
    hideHover()
    return
  }
  moveHover(event)
}

function moveHover(e: MouseEvent) {
  hoverClientX = e.clientX
  hoverClientY = e.clientY
  if (!hoverPreview.value) return
  const clamped = clampHoverCoords(e.clientX, e.clientY)
  hoverPreview.value.x = clamped.x
  hoverPreview.value.y = clamped.y
}

function applyHoverCoords(state: HoverPreviewState) {
  const latest = clampHoverCoords(hoverClientX, hoverClientY)
  state.x = latest.x
  state.y = latest.y
}

async function loadImageHoverState(
  f: PasteFile,
  token: number,
  coords: { x: number; y: number },
  signal: AbortSignal,
): Promise<HoverPreviewState | null> {
  const name = previewName(f)
  const sizeLabel = formatBytes(f.file_size)

  const cachedDecrypted = historyStore.getCachedPreview(f.file_name)
  if (cachedDecrypted) {
    return {
      file: f,
      mode: 'image',
      url: URL.createObjectURL(cachedDecrypted.blob),
      ownsUrl: true,
      name: cachedDecrypted.metadata.name || name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 1,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  if (isEncryptedFile(f)) {
    const built = await buildPreview(f, coords.x, coords.y, signal)
    return {
      file: f,
      mode: 'image',
      url: built.url,
      ownsUrl: built.ownsUrl,
      name: built.name,
      sizeLabel,
      x: built.x,
      y: built.y,
      duration: null,
      frameCount: 1,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const cachedThumb = historyStore.getCachedHoverThumb(f.file_name)
  if (cachedThumb) {
    return {
      file: f,
      mode: 'image',
      url: cachedThumb.url,
      ownsUrl: false,
      name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 1,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const headers = authHeaders()
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  const preferThumbEndpoint = ext !== '.svg' && ext !== '.ico'

  if (preferThumbEndpoint) {
    try {
      const thumbRes = await fetch(previewThumbUrl(f.file_name), { cache: 'default', headers, signal })
      if (thumbRes.ok) {
        const blob = await thumbRes.blob()
        if (token !== hoverToken || isUnmounted) return null
        if (blob.size > 0) {
          const url = URL.createObjectURL(blob)
          const saved = blob.size <= HOVER_THUMB_CACHE_MAX_BYTES
            ? historyStore.setCachedHoverThumb(f.file_name, {
                url,
                mimeType: blob.type || 'image/jpeg',
                sizeBytes: blob.size,
              })
            : null
          return {
            file: f,
            mode: 'image',
            url: saved ? saved.url : url,
            ownsUrl: !saved,
            name,
            sizeLabel,
            x: coords.x,
            y: coords.y,
            duration: null,
            frameCount: 1,
            frameIndex: 0,
            frameWidth: 0,
            frameHeight: 0,
            timestamps: [],
          }
        }
      }
    } catch (err) {
      if (isAbortError(err)) throw err
    }
  }

  if (f.file_size <= BLOB_PREVIEW_MAX_BYTES) {
    const resp = await fetch(fileUrl(f.file_name), { cache: 'no-store', headers, signal })
    if (!resp.ok) throw new Error('Image hover fallback failed')
    const blob = await resp.blob()
    if (token !== hoverToken || isUnmounted) return null
    const url = URL.createObjectURL(blob)
    const saved = blob.size <= HOVER_THUMB_CACHE_MAX_BYTES
      ? historyStore.setCachedHoverThumb(f.file_name, {
          url,
          mimeType: blob.type || 'image/*',
          sizeBytes: blob.size,
        })
      : null
    return {
      file: f,
      mode: 'image',
      url: saved ? saved.url : url,
      ownsUrl: !saved,
      name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 1,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  return {
    file: f,
    mode: 'image',
    url: fileUrl(f.file_name),
    ownsUrl: false,
    name,
    sizeLabel,
    x: coords.x,
    y: coords.y,
    duration: null,
    frameCount: 1,
    frameIndex: 0,
    frameWidth: 0,
    frameHeight: 0,
    timestamps: [],
  }
}

async function loadVideoHoverState(
  f: PasteFile,
  token: number,
  coords: { x: number; y: number },
  signal: AbortSignal,
  onPosterReady?: (state: HoverPreviewState) => void,
): Promise<HoverPreviewState | null> {
  const name = previewName(f)
  const sizeLabel = formatBytes(f.file_size)

  const cachedDecrypted = historyStore.getCachedPreview(f.file_name)
  if (cachedDecrypted) {
    return {
      file: f,
      mode: 'video-fallback',
      url: URL.createObjectURL(cachedDecrypted.blob),
      ownsUrl: true,
      name: cachedDecrypted.metadata.name || name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 0,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  if (isEncryptedFile(f)) {
    const built = await buildPreview(f, coords.x, coords.y, signal)
    return {
      file: f,
      mode: 'video-fallback',
      url: built.url,
      ownsUrl: built.ownsUrl,
      name: built.name,
      sizeLabel,
      x: built.x,
      y: built.y,
      duration: null,
      frameCount: 0,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const cachedBoard = getFreshCachedStoryboard(f.file_name)
  if (cachedBoard) {
    if (cachedBoard.manifest.supported && cachedBoard.manifest.frame_count > 0 && cachedBoard.spriteUrl) {
      return {
        file: f,
        mode: 'storyboard',
        url: cachedBoard.spriteUrl,
        ownsUrl: false,
        name,
        sizeLabel,
        x: coords.x,
        y: coords.y,
        duration: cachedBoard.manifest.duration,
        frameCount: cachedBoard.manifest.frame_count,
        frameIndex: 0,
        frameWidth: cachedBoard.manifest.frame_width,
        frameHeight: cachedBoard.manifest.frame_height,
        timestamps: cachedBoard.manifest.timestamps,
      }
    }
    return {
      file: f,
      mode: 'video-fallback',
      url: fileUrl(f.file_name),
      ownsUrl: false,
      name,
      sizeLabel,
      x: coords.x,
      y: coords.y,
      duration: null,
      frameCount: 0,
      frameIndex: 0,
      frameWidth: 0,
      frameHeight: 0,
      timestamps: [],
    }
  }

  const headers = authHeaders()
  let storyboardSettled = false
  let posterController: AbortController | null = null
  const cachedPoster = historyStore.getCachedHoverThumb(f.file_name)
  if (!cachedPoster && onPosterReady) {
    const localController = new AbortController()
    posterController = localController
    const onOuterAbort = () => localController.abort()
    signal.addEventListener('abort', onOuterAbort, { once: true })
    void (async () => {
      try {
        const thumbResp = await fetch(previewThumbUrl(f.file_name), {
          cache: 'default',
          headers,
          signal: localController.signal,
        })
        if (!thumbResp.ok || storyboardSettled || token !== hoverToken || isUnmounted) return
        const blob = await thumbResp.blob()
        if (blob.size <= 0 || storyboardSettled || token !== hoverToken || isUnmounted) return
        const objectUrl = URL.createObjectURL(blob)
        const saved = blob.size <= HOVER_THUMB_CACHE_MAX_BYTES
          ? historyStore.setCachedHoverThumb(f.file_name, {
              url: objectUrl,
              mimeType: blob.type || 'image/jpeg',
              sizeBytes: blob.size,
            })
          : null
        if (storyboardSettled || token !== hoverToken || isUnmounted) {
          if (!saved) URL.revokeObjectURL(objectUrl)
          return
        }
        onPosterReady({
          file: f,
          mode: 'image',
          url: saved ? saved.url : objectUrl,
          ownsUrl: !saved,
          name,
          sizeLabel,
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
          loadingStoryboard: true,
        })
      } catch {
        // Best-effort poster preview while storyboard loads.
      } finally {
        signal.removeEventListener('abort', onOuterAbort)
      }
    })()
  }

  try {
    const manifestResp = await fetch(previewStoryboardUrl(f.file_name), { cache: 'no-store', headers, signal })
    if (manifestResp.ok) {
      const manifest = await manifestResp.json() as VideoStoryboardManifest
      if (token !== hoverToken || isUnmounted) return null
      if (manifest.supported && manifest.frame_count > 0 && manifest.sprite_path) {
        posterController?.abort()
        const spriteUrl = resolvePreviewPath(manifest.sprite_path)
        const spriteInit: RequestInit = /[?&]pt=/.test(spriteUrl)
          ? { cache: 'default', signal }
          : { cache: 'default', headers, signal }
        const spriteResp = await fetch(spriteUrl, spriteInit)
        if (spriteResp.ok) {
          const spriteBlob = await spriteResp.blob()
          if (token !== hoverToken || isUnmounted) return null
          if (spriteBlob.size > 0) {
            const spriteUrlObj = URL.createObjectURL(spriteBlob)
            const saved = spriteBlob.size <= STORYBOARD_CACHE_MAX_BYTES
              ? historyStore.setCachedStoryboard(f.file_name, {
                  manifest,
                  spriteUrl: spriteUrlObj,
                  sizeBytes: spriteBlob.size,
                })
              : null
            storyboardSettled = true
            return {
              file: f,
              mode: 'storyboard',
              url: saved?.spriteUrl ?? spriteUrlObj,
              ownsUrl: !saved,
              name,
              sizeLabel,
              x: coords.x,
              y: coords.y,
              duration: manifest.duration,
              frameCount: manifest.frame_count,
              frameIndex: 0,
              frameWidth: manifest.frame_width,
              frameHeight: manifest.frame_height,
              timestamps: manifest.timestamps,
              loadingStoryboard: false,
            }
          }
        }
      } else if (!manifest.supported) {
        historyStore.setCachedStoryboard(f.file_name, {
          manifest,
          spriteUrl: null,
          sizeBytes: 0,
        })
      }
    }
  } catch (err) {
    if (isAbortError(err)) throw err
  } finally {
    storyboardSettled = true
    posterController?.abort()
  }

  return {
    file: f,
    mode: 'video-fallback',
    url: fileUrl(f.file_name),
    ownsUrl: false,
    name,
    sizeLabel,
    x: coords.x,
    y: coords.y,
    duration: null,
    frameCount: 0,
    frameIndex: 0,
    frameWidth: 0,
    frameHeight: 0,
    timestamps: [],
  }
}

function showHover(f: PasteFile, e: MouseEvent) {
  if (!supportsDesktopHover() || lastPointerType === 'touch') return
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  stopHoverFrameCycle()
  hoverAbortController?.abort()
  hoverAbortController = null
  hoverToken += 1
  clearPreviewObjectUrl(hoverPreview.value)
  hoverPreview.value = null

  const kind = previewKind(f)
  if (kind !== 'image' && kind !== 'video') return

  const cachedDecrypted = historyStore.getCachedPreview(f.file_name)
  if (isEncryptedFile(f) && !cachedDecrypted) {
    if (!canInlinePreview(f) || f.file_size > HOVER_PREVIEW_MAX_BYTES) return
  }

  hoverClientX = e.clientX
  hoverClientY = e.clientY
  const token = ++hoverToken

  hoverTimer = setTimeout(async () => {
    hoverTimer = null
    if (token !== hoverToken || isUnmounted) return

    const coords = clampHoverCoords(hoverClientX, hoverClientY)
    if (cachedDecrypted) {
      hoverPreview.value = {
        file: f,
        mode: kind === 'image' ? 'image' : 'video-fallback',
        url: URL.createObjectURL(cachedDecrypted.blob),
        ownsUrl: true,
        name: cachedDecrypted.metadata.name || previewName(f),
        sizeLabel: formatBytes(f.file_size),
        x: coords.x,
        y: coords.y,
        duration: null,
        frameCount: 0,
        frameIndex: 0,
        frameWidth: 0,
        frameHeight: 0,
        timestamps: [],
      }
      return
    }

    if (kind === 'image') {
      const cachedThumb = historyStore.getCachedHoverThumb(f.file_name)
      if (cachedThumb) {
        hoverPreview.value = {
          file: f,
          mode: 'image',
          url: cachedThumb.url,
          ownsUrl: false,
          name: previewName(f),
          sizeLabel: formatBytes(f.file_size),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
        }
        return
      }
    } else {
      const cachedBoard = getFreshCachedStoryboard(f.file_name)
      if (cachedBoard) {
        if (cachedBoard.manifest.supported && cachedBoard.manifest.frame_count > 0 && cachedBoard.spriteUrl) {
          hoverPreview.value = {
            file: f,
            mode: 'storyboard',
            url: cachedBoard.spriteUrl,
            ownsUrl: false,
            name: previewName(f),
            sizeLabel: formatBytes(f.file_size),
            x: coords.x,
            y: coords.y,
            duration: cachedBoard.manifest.duration,
            frameCount: cachedBoard.manifest.frame_count,
            frameIndex: 0,
            frameWidth: cachedBoard.manifest.frame_width,
            frameHeight: cachedBoard.manifest.frame_height,
            timestamps: cachedBoard.manifest.timestamps,
          }
          startHoverFrameCycle()
        } else {
          hoverPreview.value = {
            file: f,
            mode: 'video-fallback',
            url: fileUrl(f.file_name),
            ownsUrl: false,
            name: previewName(f),
            sizeLabel: formatBytes(f.file_size),
            x: coords.x,
            y: coords.y,
            duration: null,
            frameCount: 0,
            frameIndex: 0,
            frameWidth: 0,
            frameHeight: 0,
            timestamps: [],
          }
        }
        return
      }
    }

    const controller = new AbortController()
    hoverAbortController = controller
    const cachedVideoPoster = kind === 'video' && !isEncryptedFile(f) ? historyStore.getCachedHoverThumb(f.file_name) : undefined
    hoverPreview.value = cachedVideoPoster
      ? {
          file: f,
          mode: 'image',
          url: cachedVideoPoster.url,
          ownsUrl: false,
          name: previewName(f),
          sizeLabel: formatBytes(f.file_size),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 1,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
          loadingStoryboard: true,
        }
      : {
          file: f,
          mode: 'loading',
          url: '',
          ownsUrl: false,
          name: previewName(f),
          sizeLabel: formatBytes(f.file_size),
          x: coords.x,
          y: coords.y,
          duration: null,
          frameCount: 0,
          frameIndex: 0,
          frameWidth: 0,
          frameHeight: 0,
          timestamps: [],
        }

    const applyHoverState = (next: HoverPreviewState) => {
      if (token !== hoverToken || isUnmounted) {
        clearPreviewObjectUrl(next)
        return
      }
      applyHoverCoords(next)
      clearPreviewObjectUrl(hoverPreview.value)
      hoverPreview.value = next
      if (next.mode === 'storyboard' && next.frameCount > 1) {
        startHoverFrameCycle()
      }
    }

    try {
      const next = kind === 'image'
        ? await loadImageHoverState(f, token, coords, controller.signal)
        : await loadVideoHoverState(f, token, coords, controller.signal, applyHoverState)
      if (!next) return
      applyHoverState(next)
    } catch (err) {
      if (isAbortError(err)) return
      if (token === hoverToken) {
        clearPreviewObjectUrl(hoverPreview.value)
        hoverPreview.value = null
      }
    } finally {
      if (hoverAbortController === controller) hoverAbortController = null
    }
  }, HOVER_DEBOUNCE_MS)
}

function hideHover() {
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  stopHoverFrameCycle()
  hoverAbortController?.abort()
  hoverAbortController = null
  hoverToken += 1
  clearPreviewObjectUrl(hoverPreview.value)
  hoverPreview.value = null
}

async function openPreview(f: PasteFile) {
  hideHover()
  closeRowMoreMenu(false)
  const stored = getStoredEncryptedFile(f.file_name)
  if (isPasswordEncryptedFile(f)) {
    openPasswordPreviewModal(f, isTooLargeToDecryptForPreview(f) ? 'download' : 'preview')
    return
  }
  if (f.file_name.toLowerCase().endsWith('.rpenc') && !stored) {
    openKeyPreviewModal(f, isTooLargeToDecryptForPreview(f) ? 'download' : 'preview')
    return
  }
  const token = ++previewToken
  clearPreviewObjectUrl(preview.value)
  preview.value = {
    file: f,
    url: '',
    ownsUrl: false,
    name: previewName(f),
    type: isImage(previewName(f)) ? 'image/*' : isVideo(previewName(f)) ? 'video/*' : 'application/octet-stream',
    x: 0,
    y: 0,
    loading: true,
  }
  if (!canInlinePreview(f)) {
    if (token === previewToken && preview.value?.file.file_name === f.file_name) {
      preview.value = isTooLargeToDecryptForPreview(f)
        ? { ...preview.value, type: 'application/octet-stream', tooLarge: true, loading: false }
        : { ...preview.value, loading: false }
    }
    return
  }
  try {
    const next = await buildPreview(f)
    if (token !== previewToken || preview.value?.file.file_name !== f.file_name) {
      clearPreviewObjectUrl(next)
      return
    }
    clearPreviewObjectUrl(preview.value)
    preview.value = next
  } catch (e: any) {
    if (token === previewToken && preview.value?.file.file_name === f.file_name) {
      closePreview()
    }
    showToast(e.message ?? 'Preview failed', 'error')
  }
}

function closePreview() {
  previewToken += 1
  clearPreviewObjectUrl(preview.value)
  preview.value = null
}

function setPageSize(nextSize: PageSize) {
  if (pageSize.value === nextSize) return
  pageSize.value = nextSize
  currentPage.value = 1
}

function goToPage(nextPage: number) {
  currentPage.value = Math.min(totalPages.value, Math.max(1, nextPage))
}

function clearSearch() {
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
  search.value = ''
  debouncedSearch.value = ''
  searching.value = false
  void nextTick(() => searchInputRef.value?.focus())
}

function stepActiveRow(delta: 1 | -1) {
  const rows = visibleRows.value
  if (!rows.length) return
  const currentIndex = activeRowName.value
    ? rows.findIndex((file) => file.file_name === activeRowName.value)
    : -1
  const nextIndex = currentIndex === -1
    ? (delta === 1 ? 0 : rows.length - 1)
    : Math.max(0, Math.min(rows.length - 1, currentIndex + delta))
  activeRowName.value = rows[nextIndex].file_name
  void nextTick(() => {
    document.querySelector<HTMLElement>('[data-active-row="true"]')?.scrollIntoView({ block: 'nearest' })
  })
}

useShortcuts(() => [
  {
    keys: '/',
    description: 'Focus search input',
    when: () => !accountRequired.value && !!searchInputRef.value,
    handler: () => {
      searchInputRef.value?.focus()
      searchInputRef.value?.select()
    },
  },
  {
    keys: 'ArrowLeft',
    description: 'Previous page',
    when: () => !accountRequired.value && !loading.value && currentPage.value > 1,
    handler: () => goToPage(currentPage.value - 1),
  },
  {
    keys: 'ArrowRight',
    description: 'Next page',
    when: () => !accountRequired.value && !loading.value && currentPage.value < totalPages.value,
    handler: () => goToPage(currentPage.value + 1),
  },
  {
    keys: 'j',
    description: 'Next row',
    when: () => !accountRequired.value && !loading.value && visibleRows.value.length > 0,
    handler: () => stepActiveRow(1),
  },
  {
    keys: 'k',
    description: 'Previous row',
    when: () => !accountRequired.value && !loading.value && visibleRows.value.length > 0,
    handler: () => stepActiveRow(-1),
  },
  {
    keys: 'Enter',
    description: 'Open highlighted row preview',
    when: () => {
      if (accountRequired.value || !activeRowFile.value) return false
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      return !(
        activeEl instanceof HTMLButtonElement
        || activeEl instanceof HTMLAnchorElement
        || activeEl instanceof HTMLInputElement
      )
    },
    handler: () => {
      if (activeRowFile.value) void openPreview(activeRowFile.value)
    },
  },
  {
    keys: 'c',
    description: 'Copy highlighted row link',
    when: () => {
      if (accountRequired.value || !activeRowFile.value) return false
      const selectedText = typeof window !== 'undefined' ? (window.getSelection()?.toString() ?? '') : ''
      return selectedText.length === 0
    },
    handler: () => {
      if (activeRowFile.value) void copy(activeRowFile.value)
    },
  },
])

watch(filtered, (nextFiles) => {
  if (!hoverPreview.value) return
  const stillVisible = nextFiles.some((item) => item.file_name === hoverPreview.value?.file.file_name)
    || pinnedFiltered.value.some((item) => item.file_name === hoverPreview.value?.file.file_name)
  if (!stillVisible) hideHover()
})

watch(visibleRows, (rows) => {
  if (activeRowName.value && !rows.some((file) => file.file_name === activeRowName.value)) {
    activeRowName.value = null
  }
  if (rowMoreOpen.value && !rows.some((file) => file.file_name === rowMoreOpen.value)) {
    closeRowMoreMenu(false)
  }
  void ensureVisibleMeta()
}, { immediate: true })

watch([debouncedSearch, sortKey, sortDir], () => {
  currentPage.value = 1
})

watch(search, (nextValue) => {
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
  if (!nextValue) {
    debouncedSearch.value = ''
    searching.value = false
    return
  }
  searching.value = true
  searchDebounceTimer = setTimeout(() => {
    debouncedSearch.value = nextValue
    searching.value = false
    searchDebounceTimer = null
  }, SEARCH_DEBOUNCE_MS)
})

watch(filtered, () => {
  currentPage.value = Math.min(currentPage.value, totalPages.value)
  if (!visibleRows.value.length) {
    closeRowMoreMenu(false)
  }
})

watch(isOnline, (online) => {
  if (online) {
    triggerForegroundRefresh()
    scheduleNextRefresh()
  } else {
    clearRefreshTimer()
  }
})

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (
    rowMoreOpen.value
    && !rowMoreTrigger.value?.contains(target)
    && !rowMoreMenuRef.value?.contains(target)
  ) {
    closeRowMoreMenu(false)
  }
}

function closeMenusOnUserScroll(event: Event) {
  if (performance.now() - lastMenuOpen < 300) return
  const target = event.target as Element | null
  if (target && target.closest('.row-item-menu')) return
  if (rowMoreOpen.value) closeRowMoreMenu(false)
}

function onWindowResize() {
  if (rowMoreOpen.value) positionRowMoreMenu()
}

function clearHistorySocketReconnect() {
  if (!historySocketReconnectTimer) return
  clearTimeout(historySocketReconnectTimer)
  historySocketReconnectTimer = null
}

function closeHistorySocket() {
  wsConnected.value = false
  if (historySocket) {
    historySocket.onopen = null
    historySocket.onmessage = null
    historySocket.onerror = null
    historySocket.onclose = null
    historySocket.close()
    historySocket = null
  }
  clearHistorySocketReconnect()
}

function scheduleHistorySocketReconnect() {
  if (historySocketReconnectTimer || !HISTORY_WS_ENV || isUnmounted) return
  const delay = historySocketReconnectDelay
  historySocketReconnectDelay = Math.min(30_000, Math.round(historySocketReconnectDelay * 1.8))
  historySocketReconnectTimer = setTimeout(() => {
    historySocketReconnectTimer = null
    connectHistorySocket()
  }, delay + Math.floor(Math.random() * 400))
}

function handleHistorySocketMessage(payload: unknown) {
  if (Array.isArray(payload)) {
    applyHistorySnapshot(payload)
    return
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return
  const packet = payload as Record<string, unknown>
  if (Array.isArray(packet.files)) {
    applyHistorySnapshot(packet.files)
    return
  }
  if (packet.type === 'history_refresh') {
    void refreshSilently()
  }
}

function connectHistorySocket() {
  const socketUrl = resolveHistorySocketUrl()
  if (!socketUrl) return
  closeHistorySocket()
  try {
    historySocket = new WebSocket(socketUrl)
  } catch {
    scheduleHistorySocketReconnect()
    return
  }

  historySocket.onopen = () => {
    wsConnected.value = true
    historySocketReconnectDelay = 1_000
    clearRefreshTimer()
    const token = getAuthToken()
    if (token && historySocket) {
      try {
        historySocket.send(JSON.stringify({ type: 'subscribe', channel: 'history', token }))
      } catch {
        // ignore servers that do not accept messages
      }
    }
  }

  historySocket.onmessage = (event) => {
    if (!event.data) return
    let parsed: unknown = null
    try {
      parsed = typeof event.data === 'string' ? JSON.parse(event.data) : null
    } catch {
      return
    }
    handleHistorySocketMessage(parsed)
  }

  historySocket.onerror = () => {
    wsConnected.value = false
  }

  historySocket.onclose = () => {
    wsConnected.value = false
    historySocket = null
    scheduleNextRefresh()
    scheduleHistorySocketReconnect()
  }
}

function onHistoryRefreshEvent() {
  if (accountRequired.value) return
  void refreshSilently()
}

function onWindowFocus() {
  closeRowMoreMenu(false)
  hideHover()
  triggerForegroundRefresh()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    closeRowMoreMenu(false)
    hideHover()
    clearRefreshTimer()
    return
  }
  triggerForegroundRefresh()
  scheduleNextRefresh()
}

function onCompactNamesMediaChange(event: MediaQueryListEvent) {
  compactFileNames.value = event.matches
}

onMounted(async () => {
  isUnmounted = false
  await refreshPublicSettings()
  if (accountRequired.value) {
    loading.value = false
  } else if (historyStore.loaded) {
    loading.value = false
    void loadPins()
    void ensureVisibleMeta()
    void refreshSilently()
  } else {
    void load()
  }

  compactFileNamesMediaQuery = window.matchMedia('(max-width: 820px)')
  compactFileNames.value = compactFileNamesMediaQuery.matches
  compactFileNamesMediaQuery.addEventListener('change', onCompactNamesMediaChange)
  window.addEventListener('blur', hideHover)
  window.addEventListener('scroll', hideHover, true)
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('wheel', closeMenusOnUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', closeMenusOnUserScroll, { passive: true, capture: true })
  window.addEventListener('focus', onWindowFocus)
  window.addEventListener(HISTORY_REFRESH_EVENT, onHistoryRefreshEvent)
  document.addEventListener('visibilitychange', onVisibilityChange)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  if (!accountRequired.value) {
    connectHistorySocket()
    scheduleNextRefresh()
  }
})

onBeforeUnmount(() => {
  isUnmounted = true
  if (hoverTimer) {
    clearTimeout(hoverTimer)
    hoverTimer = null
  }
  stopHoverFrameCycle()
  hoverAbortController?.abort()
  compactFileNamesMediaQuery?.removeEventListener('change', onCompactNamesMediaChange)
  compactFileNamesMediaQuery = null
  window.removeEventListener('blur', hideHover)
  window.removeEventListener('scroll', hideHover, true)
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('wheel', closeMenusOnUserScroll, { capture: true })
  window.removeEventListener('touchmove', closeMenusOnUserScroll, { capture: true })
  window.removeEventListener('focus', onWindowFocus)
  window.removeEventListener(HISTORY_REFRESH_EVENT, onHistoryRefreshEvent)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  closeHistorySocket()
  clearRefreshTimer()
  clearPreviewObjectUrl(preview.value)
  clearPreviewObjectUrl(hoverPreview.value)
  if (copiedFileTimer) clearTimeout(copiedFileTimer)
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
})
</script>

<template>
  <div class="history-tab">
    <header class="history-header" aria-labelledby="history-title">
      <div class="history-header-copy">
        <h1 id="history-title">History</h1>
        <!-- Zeroed totals read as "you have no files" rather than "sign in", so
             the summary is withheld until there is an account behind it. -->
        <p v-if="!accountRequired" class="history-summary" aria-label="History summary">
          <span><strong>{{ matchingFiles.length }}</strong> {{ matchingFiles.length === 1 ? 'file' : 'files' }}</span>
          <span class="summary-sep" aria-hidden="true">·</span>
          <span><strong>{{ formatBytes(totalBytes) }}</strong></span>
          <span class="summary-sep" aria-hidden="true">·</span>
          <span><strong>{{ encryptedCount }}</strong> encrypted</span>
          <span class="summary-sep" aria-hidden="true">·</span>
          <span><strong>{{ expiringCount }}</strong> expiring</span>
        </p>
      </div>
      <button
        v-if="!accountRequired"
        type="button"
        class="btn-danger btn-sm toolbar-delete-all"
        :disabled="!deleteAllTargetFiles.length || bulkDeleting"
        @click="requestDeleteAll"
      >
        {{ hasActiveSearch ? 'Delete matching' : 'Delete all' }}
      </button>
    </header>

    <section class="history-panel" aria-label="History controls and files">
      <div v-if="!accountRequired" class="toolbar">
        <div class="search-wrap toolbar-control">
          <input
            ref="searchInputRef"
            v-model="search"
            type="text"
            placeholder="Search uploads…"
            aria-label="Search uploads"
          />
          <svg
            v-if="searching"
            class="search-icon search-spinner"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="8" stroke-opacity=".28" />
            <path d="M20 12a8 8 0 0 0-8-8" />
          </svg>
          <button
            v-else-if="search"
            class="search-clear"
            type="button"
            aria-label="Clear search"
            title="Clear search"
            @click="clearSearch"
          >
            ×
          </button>
          <svg
            v-else
            class="search-icon"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            aria-hidden="true"
          >
            <circle cx="11" cy="11" r="8" />
            <line x1="21" y1="21" x2="16.65" y2="16.65" />
          </svg>
        </div>

        <span class="history-meta">Latest: {{ latestFileDate }}</span>

        <div class="page-size-wrap">
          <span class="page-size-label">Per page</span>
          <div class="page-size-segment" role="group" aria-label="Uploads per page">
            <button
              v-for="size in PAGE_SIZES"
              :key="size"
              type="button"
              class="page-size-btn"
              :class="{ active: pageSize === size }"
              :aria-pressed="pageSize === size ? 'true' : 'false'"
              @click="setPageSize(size)"
            >
              {{ size }}
            </button>
          </div>
        </div>
      </div>

      <div v-if="!accountRequired && hasSelection" class="selection-bar" role="region" aria-label="Selected files actions">
        <div class="selection-bar-info">
          <span class="selection-count">{{ selectedCount }} selected</span>
          <button
            v-if="matchingFiles.length > selectedCount"
            type="button"
            class="select-all-pages"
            :disabled="bulkDeleting || bulkDownloading"
            @click="selectAllFiltered"
          >
            Select all {{ matchingFiles.length }} files
          </button>
          <span v-else-if="allFilteredSelected && matchingFiles.length > 1" class="all-pages-selected">
            All {{ matchingFiles.length }} files selected
          </span>
        </div>
        <div class="selection-bar-actions">
          <button
            type="button"
            class="btn-secondary btn-sm"
            :disabled="bulkDeleting || bulkDownloading"
            @click="downloadSelectedAsZip"
          >
            {{ bulkDownloading ? 'Zipping…' : 'Download ZIP' }}
          </button>
          <button
            type="button"
            class="btn-secondary btn-sm"
            :disabled="bulkDeleting || bulkDownloading"
            @click="toggleSelectedPins"
          >
            {{ selectedFilesAreAllPinned ? 'Unpin selected' : 'Pin selected' }}
          </button>
          <button
            type="button"
            class="btn-danger btn-sm"
            :disabled="bulkDeleting || bulkDownloading"
            @click="requestDeleteSelected"
          >
            {{ bulkDeleting ? 'Deleting…' : 'Delete selected' }}
          </button>
          <button
            type="button"
            class="btn-ghost btn-sm"
            :disabled="bulkDeleting || bulkDownloading"
            @click="clearSelection"
          >
            Clear
          </button>
        </div>
      </div>

      <div v-if="accountRequired" class="state-card account-state" data-testid="history-account-state">
        <span class="state-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6">
            <rect x="4" y="10.5" width="16" height="10" rx="2.5" />
            <path d="M8 10.5V7.5a4 4 0 0 1 8 0v3" />
          </svg>
        </span>
        <strong>History needs an account</strong>
        <button class="btn-primary account-action" type="button" @click="router.push('/login')">Log in to view history</button>
      </div>

      <div v-else-if="loading" class="skeleton-table" aria-label="Loading history">
        <div class="skeleton-toolbar"></div>
        <div v-for="row in 6" :key="row" class="skeleton-row">
          <span class="skeleton-check"></span>
          <span class="skeleton-name"></span>
          <span class="skeleton-size"></span>
          <span class="skeleton-actions"></span>
        </div>
      </div>

      <div v-else-if="error" class="state-card error-state" role="alert">
        <strong>History unavailable</strong>
        <p>{{ error }}</p>
        <button type="button" class="btn-secondary btn-sm empty-action" @click="load">Retry</button>
      </div>

      <div v-else-if="!filtered.length && !pinnedFiltered.length" class="state-card">
        <template v-if="search || debouncedSearch">
          <strong>No matching files</strong>
          <button type="button" class="btn-secondary btn-sm empty-action" @click="clearSearch">Clear search</button>
        </template>
        <template v-else>
          <strong>No uploads yet</strong>
          <button class="btn-ghost empty-action" type="button" @click.stop.prevent="router.push('/files')">
            Upload
          </button>
        </template>
      </div>

      <div v-else class="table-wrap table-surface" @mouseleave="hideHover">
        <table class="file-table">
          <thead>
            <tr>
              <th scope="col" class="select-col">
                <input
                  type="checkbox"
                  :checked="allVisibleSelected"
                  :indeterminate="someVisibleSelected && !allVisibleSelected"
                  :disabled="!visibleRows.length || bulkDeleting || bulkDownloading"
                  aria-label="Select all files"
                  @change="toggleSelectAll(($event.target as HTMLInputElement).checked)"
                />
              </th>
              <th scope="col" class="sortable" :aria-sort="ariaSortFor('file_name')">
                <button type="button" class="sort-header-btn" @click="setSort('file_name')">
                  <span>Name</span>
                  <SortArrow :active="sortKey === 'file_name'" :dir="sortDir" />
                </button>
              </th>
              <th scope="col" class="sortable col-size" :aria-sort="ariaSortFor('file_size')">
                <button type="button" class="sort-header-btn" @click="setSort('file_size')">
                  <span>Size</span>
                  <SortArrow :active="sortKey === 'file_size'" :dir="sortDir" />
                </button>
              </th>
              <th scope="col" class="sortable col-expiry" :aria-sort="ariaSortFor('expires_at')">
                <button type="button" class="sort-header-btn" @click="setSort('expires_at')">
                  <span>Expires</span>
                  <SortArrow :active="sortKey === 'expires_at'" :dir="sortDir" />
                </button>
              </th>
              <th scope="col" class="col-actions"><span class="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="f in visibleRows" :key="f.file_name">
              <tr
                v-if="f.file_name === pinnedFiltered[0]?.file_name && pinnedFiltered.length"
                class="pinned-section-row"
                data-testid="pinned-section"
              >
                <td colspan="5"><span class="pinned-section-label">Pinned</span></td>
              </tr>
              <tr
                class="file-row"
                :class="{
                  'pinned-row': isPinned(f.file_name),
                  'active-row': activeRowName === f.file_name,
                }"
                :data-active-row="activeRowName === f.file_name ? 'true' : undefined"
                @pointerenter="onRowPointerEnter"
                @pointermove="onRowPointerMove"
                @mouseenter="showHover(f, $event)"
                @mousemove="moveHover"
                @mouseleave="hideHover"
              >
                <td class="select-col">
                  <input
                    type="checkbox"
                    :checked="selectedFiles.has(f.file_name)"
                    :aria-label="`Select ${f.file_name}`"
                    :disabled="bulkDeleting || bulkDownloading"
                    @change="toggleSelection(f.file_name, ($event.target as HTMLInputElement).checked)"
                  />
                </td>
                <td class="name">
                  <div class="name-cell-inner">
                    <button
                      type="button"
                      class="filename"
                      :title="previewName(f)"
                      @click="activeRowName = f.file_name; openPreview(f)"
                    >
                      <span class="file-icon" aria-hidden="true">
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                          <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z" />
                          <polyline points="13 2 13 9 20 9" />
                        </svg>
                      </span>
                      <span v-if="isPinned(f.file_name)" class="pin-indicator" title="Pinned" aria-hidden="true">
                        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
                          <path d="M12 17v5" />
                          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                        </svg>
                      </span>
                      <span
                        v-if="isEncryptedFile(f)"
                        class="enc-badge"
                        :class="{ 'is-password': isPasswordEncryptedFile(f) }"
                        :title="isPasswordEncryptedFile(f) ? 'Password-encrypted (password required)' : 'Link-encrypted'"
                      >
                        <svg
                          width="11"
                          height="11"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          class="lock-icon"
                          aria-hidden="true"
                        >
                          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                          <path v-if="isPasswordEncryptedFile(f)" d="M7 11V7a5 5 0 0 1 10 0v4" />
                          <path v-else d="M7 11V7a5 5 0 0 1 9.9-1" />
                        </svg>
                        <span class="enc-badge-label">{{ isPasswordEncryptedFile(f) ? 'Password' : 'Encrypted' }}</span>
                      </span>
                      <ShareXBadge v-if="hasShareXBadge(f.file_name)" compact />
                      <span class="filename-text">
                        <span class="filename-base">{{ displayBaseName(f) }}</span>
                        <span v-if="displayExtension(f)" class="filename-ext">{{ displayExtension(f) }}</span>
                      </span>
                    </button>
                    <div class="mobile-row-meta">
                      <span>{{ formatBytes(f.file_size) }}</span>
                      <span aria-hidden="true">·</span>
                      <span>{{ f.expires_at ? formatTimestamp(f.expires_at) : 'Never' }}</span>
                      <template v-if="isPinned(f.file_name)">
                        <span aria-hidden="true">·</span>
                        <span class="mobile-meta-accent">Pinned</span>
                      </template>
                      <template v-if="isEncryptedFile(f)">
                        <span aria-hidden="true">·</span>
                        <span :class="isPasswordEncryptedFile(f) ? 'mobile-meta-warn' : ''">{{ isPasswordEncryptedFile(f) ? 'Password' : 'Encrypted' }}</span>
                      </template>
                    </div>
                  </div>
                </td>
                <td class="size">{{ formatBytes(f.file_size) }}</td>
                <td class="expiry">{{ f.expires_at ? formatTimestamp(f.expires_at) : 'Never' }}</td>
                <td class="actions">
                  <div class="action-row">
                    <button
                      type="button"
                      class="btn-ghost btn-sm action-btn"
                      :title="canDownloadEncrypted(f) ? 'Download decrypted file' : 'Download file'"
                      :aria-label="`Download ${displayName(f)}`"
                      @click.stop="downloadFile(f)"
                    >
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                        <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                        <polyline points="7 10 12 15 17 10" />
                        <line x1="12" y1="15" x2="12" y2="3" />
                      </svg>
                      <span class="action-label">Download</span>
                    </button>
                    <button
                      type="button"
                      class="btn-ghost btn-sm action-btn"
                      :title="copiedFileName === f.file_name ? 'Copied' : 'Copy share link'"
                      :aria-label="copiedFileName === f.file_name ? `Copied link for ${displayName(f)}` : `Copy link for ${displayName(f)}`"
                      @click.stop="copy(f)"
                    >
                      <Transition name="copy-feedback" mode="out-in">
                        <svg
                          v-if="copiedFileName === f.file_name"
                          key="copied"
                          class="copy-feedback-icon"
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2.4"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="m5 12 4 4L19 6" />
                        </svg>
                        <svg v-else key="copy" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      </Transition>
                      <span class="action-label">{{ copiedFileName === f.file_name ? 'Copied' : 'Copy' }}</span>
                    </button>
                    <div class="row-more-wrap">
                      <button
                        type="button"
                        class="btn-ghost btn-sm row-more-btn action-btn"
                        :aria-label="`More options for ${displayName(f)}`"
                        aria-haspopup="menu"
                        :aria-controls="rowMoreMenuId(f.file_name)"
                        :aria-expanded="rowMoreOpen === f.file_name ? 'true' : 'false'"
                        @click.stop="toggleRowMore(f.file_name, $event)"
                      >
                        ⋯
                      </button>
                    </div>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
        <div class="pagination">
          <button
            type="button"
            class="btn-ghost btn-sm pagination-btn"
            :disabled="currentPage <= 1"
            @click="goToPage(currentPage - 1)"
          >
            Previous
          </button>
          <span>Page {{ currentPage }} of {{ totalPages }}</span>
          <button
            type="button"
            class="btn-ghost btn-sm pagination-btn"
            :disabled="currentPage >= totalPages"
            @click="goToPage(currentPage + 1)"
          >
            Next
          </button>
        </div>
      </div>
    </section>

    <Teleport to="body">
      <Transition name="dropdown-fade" @after-leave="rowMoreMenuStyle = {}">
        <div
          v-if="activeRowMoreFile"
          :id="rowMoreMenuId(activeRowMoreFile.file_name)"
          ref="rowMoreMenuRef"
          class="row-item-menu"
          :style="rowMoreMenuStyle"
          role="menu"
          :aria-label="`Actions for ${displayName(activeRowMoreFile)}`"
          @keydown="onRowMenuKeydown"
        >
          <button
            v-if="isPasswordEncryptedFile(activeRowMoreFile)"
            type="button"
            role="menuitem"
            class="menu-action"
            :disabled="!canChangeDecryptionPassword(activeRowMoreFile) || changingPassword"
            @click.stop="openPasswordModal(activeRowMoreFile)"
          >
            Change decryption password
          </button>
          <div v-if="isPasswordEncryptedFile(activeRowMoreFile)" class="row-item-note" role="presentation">
            {{ passwordChangesRemaining(activeRowMoreFile.file_name) }} / {{ PASSWORD_CHANGE_LIMIT }} changes remaining
          </div>
          <button
            type="button"
            role="menuitem"
            class="menu-action"
            @click.stop="togglePin(activeRowMoreFile)"
          >
            {{ isPinned(activeRowMoreFile.file_name) ? 'Unpin' : 'Pin' }}
          </button>
          <button
            v-if="isPinned(activeRowMoreFile.file_name)"
            type="button"
            role="menuitem"
            class="menu-action"
            :disabled="pinnedFiltered[0]?.file_name === activeRowMoreFile.file_name"
            @click.stop="movePin(activeRowMoreFile.file_name, -1)"
          >
            Move up
          </button>
          <button
            v-if="isPinned(activeRowMoreFile.file_name)"
            type="button"
            role="menuitem"
            class="menu-action"
            :disabled="pinnedFiltered[pinnedFiltered.length - 1]?.file_name === activeRowMoreFile.file_name"
            @click.stop="movePin(activeRowMoreFile.file_name, 1)"
          >
            Move down
          </button>
          <button
            type="button"
            role="menuitem"
            class="menu-action danger"
            :disabled="deleting.has(activeRowMoreFile.file_name)"
            @click.stop="del(activeRowMoreFile)"
          >
            {{ deleting.has(activeRowMoreFile.file_name) ? 'Deleting…' : 'Delete' }}
          </button>
        </div>
      </Transition>
    </Teleport>

    <div
      v-if="hoverPreview"
      class="hover-preview"
      :data-hover-mode="hoverPreview.mode"
      :data-frame-index="hoverPreview.frameIndex"
      :data-frame-count="hoverPreview.frameCount"
      :data-storyboard-loading="hoverPreview.loadingStoryboard ? 'true' : undefined"
      :style="{ left: `${hoverPreview.x}px`, top: `${hoverPreview.y}px` }"
    >
      <div class="hover-stage">
        <div v-if="hoverPreview.mode === 'loading'" class="hover-loading">
          <span class="loading-spinner" aria-hidden="true"></span>
          <span>{{ isEncryptedFile(hoverPreview.file) ? 'Decrypting…' : 'Loading preview…' }}</span>
        </div>
        <div
          v-else-if="hoverPreview.mode === 'storyboard'"
          class="hover-storyboard-viewport"
          :style="hoverFrameViewportStyle"
        >
          <img
            class="hover-storyboard-sprite"
            :src="hoverPreview.url"
            :alt="hoverPreview.name"
            :style="{
              width: `${hoverPreview.frameCount * 100}%`,
              transform: `translate3d(-${(hoverPreview.frameIndex / hoverPreview.frameCount) * 100}%, 0, 0)`,
            }"
          />
        </div>
        <img
          v-else-if="hoverPreview.mode === 'image'"
          class="hover-single-media"
          :src="hoverPreview.url"
          :alt="hoverPreview.name"
        />
        <video
          v-else
          ref="hoverVideoRef"
          class="hover-single-media"
          :src="hoverPreview.url"
          muted
          playsinline
          preload="metadata"
          @loadedmetadata="onHoverVideoMetadata"
        />
        <span
          v-if="hoverPreview.loadingStoryboard"
          class="hover-storyboard-shimmer"
          aria-hidden="true"
        ></span>
        <div
          v-if="hoverPreview.mode !== 'loading' && hoverPreview.frameCount > 1"
          class="hover-progress-overlay"
          aria-hidden="true"
        >
          <span v-if="hoverActiveTimeLabel" class="hover-time-badge">{{ hoverActiveTimeLabel }}</span>
          <div class="hover-progress-track">
            <span
              v-for="idx in hoverPreview.frameCount"
              :key="idx"
              class="hover-progress-segment"
              :class="{
                active: idx - 1 === hoverPreview.frameIndex,
                passed: idx - 1 < hoverPreview.frameIndex,
              }"
            ></span>
          </div>
        </div>
      </div>
      <div class="hover-footer">
        <div class="hover-name">{{ hoverPreview.name }}</div>
        <div class="hover-meta">
          <span>{{ hoverPreview.sizeLabel }}</span>
          <template v-if="hoverPreview.duration != null">
            <span aria-hidden="true">·</span>
            <span>{{ formatMediaTime(hoverPreview.duration) }}</span>
          </template>
        </div>
      </div>
    </div>

    <FilePreview
      v-if="preview"
      :file="preview.file"
      :source-url="preview.url || undefined"
      :display-name="preview.name"
      :mime-type="preview.type"
      :text-content="preview.textContent"
      :text-truncated="preview.textTruncated"
      :loading="preview.loading"
      :password-salt="passwordSaltForFile(preview.file) || undefined"
      :too-large="preview.tooLarge"
      @download="downloadFile"
      @close="closePreview"
    />

    <ActionConfirmDialog
      v-if="deleteConfirmOpen"
      v-model:acknowledged="deleteAcknowledged"
      :title="deleteConfirmTitle"
      :message="deleteConfirmMessage"
      :detail="`${deleteConfirmCount} item${deleteConfirmCount === 1 ? '' : 's'} · Permanent deletion`"
      confirm-label="Confirm delete"
      acknowledgement="I understand that these files will be permanently deleted."
      :busy="bulkDeleting"
      danger
      @close="closeDeleteConfirm"
      @confirm="confirmDelete"
    />

    <Teleport to="body">
      <div v-if="passwordModalOpen" class="modal-backdrop" @click.self="closePasswordModal">
        <div
          ref="passwordModalRef"
          class="password-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="password-change-title"
          aria-describedby="password-change-desc"
        >
          <div class="password-modal-header">
            <strong id="password-change-title">Change decryption password</strong>
            <button
              type="button"
              class="modal-close btn-ghost icon-close"
              :disabled="changingPassword"
              aria-label="Close password dialog"
              @click="closePasswordModal"
            >
              ✕
            </button>
          </div>
          <div id="password-change-desc" class="password-modal-copy">
            Re-encrypts the file and generates a new link.
            <span v-if="passwordModalFile" class="password-modal-remaining">
              {{ passwordChangesRemaining(passwordModalFile.file_name) }} / {{ PASSWORD_CHANGE_LIMIT }} changes remaining.
            </span>
          </div>
          <form class="password-form" @submit.prevent="submitPasswordChange">
            <div class="password-field">
              <label for="history-pw-current">Current password</label>
              <div class="input-with-toggle">
                <input
                  id="history-pw-current"
                  ref="passwordModalCurrentInputRef"
                  v-model="currentPassword"
                  type="text"
                  :class="{ 'secret-masked': !showChangePasswords }"
                  autocomplete="off"
                  spellcheck="false"
                  autocapitalize="off"
                  autocorrect="off"
                  data-bwignore="true"
                  data-1p-ignore
                  data-lpignore="true"
                  data-protonpass-ignore="true"
                  data-form-type="other"
                  :disabled="changingPassword"
                />
                <button
                  type="button"
                  class="btn-ghost btn-xs password-toggle-btn"
                  :aria-label="showChangePasswords ? 'Hide passwords' : 'Show passwords'"
                  :aria-pressed="showChangePasswords"
                  :disabled="changingPassword"
                  @click="showChangePasswords = !showChangePasswords"
                >
                  {{ showChangePasswords ? 'Hide' : 'Show' }}
                </button>
              </div>
            </div>
            <div class="password-field">
              <label for="history-pw-new">New password</label>
              <input
                id="history-pw-new"
                v-model="newPassword"
                type="text"
                :class="{ 'secret-masked': !showChangePasswords }"
                autocomplete="off"
                spellcheck="false"
                autocapitalize="off"
                autocorrect="off"
                data-bwignore="true"
                data-1p-ignore
                data-lpignore="true"
                data-protonpass-ignore="true"
                data-form-type="other"
                :disabled="changingPassword"
              />
            </div>
            <div class="password-field">
              <label for="history-pw-confirm">Confirm new password</label>
              <input
                id="history-pw-confirm"
                v-model="confirmPassword"
                type="text"
                :class="{ 'secret-masked': !showChangePasswords }"
                autocomplete="off"
                spellcheck="false"
                autocapitalize="off"
                autocorrect="off"
                data-bwignore="true"
                data-1p-ignore
                data-lpignore="true"
                data-protonpass-ignore="true"
                data-form-type="other"
                :disabled="changingPassword"
              />
            </div>
            <div v-if="passwordChangeError" class="password-modal-error" role="alert">{{ passwordChangeError }}</div>
            <div v-if="changingPassword" class="password-modal-status" aria-live="polite">
              <span class="loading-spinner" aria-hidden="true"></span>
              <span>{{ `${passwordChangeStatus || 'Updating…'} (${passwordChangePercent}%)` }}</span>
            </div>
            <div class="password-modal-actions">
              <button type="button" class="btn-ghost" :disabled="changingPassword" @click="closePasswordModal">Cancel</button>
              <button type="submit" class="btn-primary" :disabled="changingPassword">
                <span v-if="changingPassword" class="busy-inline">
                  <span class="loading-spinner" aria-hidden="true"></span>
                  <span>Updating…</span>
                </span>
                <span v-else>Save password</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="passwordPreviewOpen" class="modal-backdrop" @click.self="closePasswordPreviewModal">
        <div
          ref="passwordPreviewModalRef"
          class="password-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="password-preview-title"
        >
          <div class="password-modal-header">
            <strong id="password-preview-title">
              {{ passwordPromptAction === 'download' ? 'Download password-encrypted file' : 'Preview password-encrypted file' }}
            </strong>
            <button
              type="button"
              class="modal-close btn-ghost icon-close"
              :disabled="passwordPreviewBusy"
              aria-label="Close password prompt"
              @click="closePasswordPreviewModal"
            >
              ✕
            </button>
          </div>
          <form class="password-form" @submit.prevent="submitPasswordPreview">
            <div class="password-field">
              <label for="history-preview-pw-input">Decryption password</label>
              <div class="input-with-toggle">
                <input
                  id="history-preview-pw-input"
                  ref="passwordPreviewInputRef"
                  v-model="passwordPreviewValue"
                  type="text"
                  :class="{ 'secret-masked': !showPasswordPreviewValue }"
                  autocomplete="off"
                  spellcheck="false"
                  autocapitalize="off"
                  autocorrect="off"
                  data-bwignore="true"
                  data-1p-ignore
                  data-lpignore="true"
                  data-protonpass-ignore="true"
                  data-form-type="other"
                  :disabled="passwordPreviewBusy"
                />
                <button
                  type="button"
                  class="btn-ghost btn-xs password-toggle-btn"
                  :aria-label="showPasswordPreviewValue ? 'Hide password' : 'Show password'"
                  :aria-pressed="showPasswordPreviewValue"
                  :disabled="passwordPreviewBusy"
                  @click="showPasswordPreviewValue = !showPasswordPreviewValue"
                >
                  {{ showPasswordPreviewValue ? 'Hide' : 'Show' }}
                </button>
              </div>
            </div>
            <div v-if="passwordPreviewError" class="password-modal-error" role="alert">{{ passwordPreviewError }}</div>
            <div class="password-modal-actions">
              <button type="button" class="btn-ghost" :disabled="passwordPreviewBusy" @click="closePasswordPreviewModal">Cancel</button>
              <button type="submit" class="btn-primary" :disabled="passwordPreviewBusy || !passwordPreviewValue.trim()">
                <span v-if="passwordPreviewBusy" class="busy-inline">
                  <span class="loading-spinner" aria-hidden="true"></span>
                  <span>Decrypting…</span>
                </span>
                <span v-else>{{ passwordPromptAction === 'download' ? 'Download file' : 'Preview file' }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="keyPreviewOpen" class="modal-backdrop" @click.self="closeKeyPreviewModal">
        <div
          ref="keyPreviewModalRef"
          class="password-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="key-preview-title"
        >
          <div class="password-modal-header">
            <strong id="key-preview-title">
              {{ keyPromptAction === 'download' ? 'Download encrypted file' : 'Preview encrypted file' }}
            </strong>
            <button
              type="button"
              class="modal-close btn-ghost icon-close"
              :disabled="keyPreviewBusy"
              aria-label="Close key prompt"
              @click="closeKeyPreviewModal"
            >
              ✕
            </button>
          </div>
          <form class="password-form" @submit.prevent="submitKeyPreview">
            <div class="password-field">
              <label for="history-preview-key-input">Decryption key</label>
              <div class="input-with-toggle">
                <input
                  id="history-preview-key-input"
                  ref="keyPreviewInputRef"
                  v-model="keyPreviewValue"
                  :type="showKeyPreviewValue ? 'text' : 'password'"
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck="false"
                  :disabled="keyPreviewBusy"
                />
                <button
                  type="button"
                  class="btn-ghost btn-xs password-toggle-btn"
                  :aria-label="showKeyPreviewValue ? 'Hide key' : 'Show key'"
                  :aria-pressed="showKeyPreviewValue"
                  :disabled="keyPreviewBusy"
                  @click="showKeyPreviewValue = !showKeyPreviewValue"
                >
                  {{ showKeyPreviewValue ? 'Hide' : 'Show' }}
                </button>
              </div>
            </div>
            <div v-if="keyPreviewError" class="password-modal-error" role="alert">{{ keyPreviewError }}</div>
            <div class="password-modal-actions">
              <button type="button" class="btn-ghost" :disabled="keyPreviewBusy" @click="closeKeyPreviewModal">Cancel</button>
              <button type="submit" class="btn-primary" :disabled="keyPreviewBusy || !keyPreviewValue.trim()">
                <span v-if="keyPreviewBusy" class="busy-inline">
                  <span class="loading-spinner" aria-hidden="true"></span>
                  <span>Decrypting…</span>
                </span>
                <span v-else>{{ keyPromptAction === 'download' ? 'Download file' : 'Preview file' }}</span>
              </button>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.history-tab {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding-bottom: 24px;
}

.history-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.history-header-copy {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}

.history-header h1 {
  color: var(--text);
  font-size: var(--fs-display);
  line-height: var(--lh-tight);
  font-weight: 650;
  letter-spacing: -0.025em;
  margin: 0;
}

.history-summary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text2);
  font-size: 13px;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  margin: 0;
}

.history-summary strong {
  color: var(--text);
  font-weight: 600;
}

.summary-sep {
  color: var(--text3);
}

.history-panel {
  border: 0;
  border-radius: 0;
  padding: 0;
  background: transparent;
  overflow: visible;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.toolbar-control {
  min-height: 36px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
}

.search-wrap {
  position: relative;
  flex: 1 1 240px;
  max-width: 480px;
  display: inline-flex;
  align-items: center;
}

.search-wrap input {
  width: 100%;
  height: 100%;
  min-height: inherit;
  padding-right: 34px;
  background: color-mix(in srgb, var(--bg2) 72%, var(--bg));
  border-color: var(--border);
}

.search-icon {
  position: absolute;
  right: 11px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--text3);
  pointer-events: none;
}

.history-meta {
  color: var(--text3);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.page-size-wrap {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}

.page-size-label {
  color: var(--text2);
  font-size: var(--fs-xs);
  white-space: nowrap;
}

.page-size-segment {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
}

.page-size-btn {
  min-width: 34px;
  min-height: 28px;
  padding: 2px 10px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
}

.page-size-btn.active {
  background: var(--bg2);
  color: var(--text);
}

.page-size-btn:hover:not(.active) {
  background: var(--bg1);
  color: var(--text);
}

.selection-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  flex-wrap: wrap;
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border));
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--accent) 6%, var(--bg1));
}

.selection-bar-info {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.selection-count {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.select-all-pages,
.all-pages-selected {
  color: var(--accent-h);
  font-size: var(--fs-xs);
}

.select-all-pages {
  min-height: 26px;
  padding: 2px 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 42%, var(--border));
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}

.select-all-pages:hover:not(:disabled) {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 16%, transparent);
}

.selection-bar-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 360;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 14px;
  background: var(--modal-bg);
}

.row-item-menu {
  position: fixed;
  min-width: 224px;
  max-width: calc(100vw - 24px);
  padding: var(--space-2);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  z-index: 350;
}

.menu-action {
  width: 100%;
  display: inline-flex;
  justify-content: flex-start;
  padding: var(--space-2) var(--space-3);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
}

.menu-action:hover:not(:disabled),
.menu-action:focus-visible:not(:disabled) {
  border-color: var(--border);
  background: var(--bg2);
  color: var(--text);
}

.menu-action.danger {
  color: var(--red-h);
}

.menu-action.danger:hover:not(:disabled),
.menu-action.danger:focus-visible:not(:disabled) {
  border-color: color-mix(in srgb, var(--red) 55%, var(--border));
  background: var(--danger-bg);
  color: var(--red-h);
}

.row-item-note {
  color: var(--text3);
  font-size: var(--fs-xs);
  padding: 2px var(--space-3) var(--space-1);
}

.skeleton-table {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.skeleton-toolbar,
.skeleton-row {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: linear-gradient(90deg, var(--bg) 0%, var(--bg2) 48%, var(--bg) 100%);
  background-size: 220% 100%;
  animation: skeletonPulse 1.4s var(--ease-out) infinite;
}

.skeleton-toolbar {
  height: 42px;
}

.skeleton-row {
  display: grid;
  grid-template-columns: 24px minmax(140px, 1fr) 84px 136px;
  gap: var(--space-3);
  align-items: center;
  min-height: 48px;
  padding: var(--space-3);
}

.skeleton-row span {
  display: block;
  height: 12px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text3) 28%, transparent);
}

.skeleton-check {
  width: 14px;
  height: 14px !important;
}

.skeleton-name { width: min(100%, 320px); }
.skeleton-size { width: 64px; }
.skeleton-actions { width: 118px; justify-self: end; }

.state-card {
  padding: var(--space-6) var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg);
  text-align: center;
}

.state-card strong {
  display: block;
  margin-bottom: var(--space-2);
  color: var(--text);
  font-size: var(--fs-h2);
}

.state-card p {
  max-width: 54ch;
  margin: 0 auto;
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}

.empty-action {
  margin-top: var(--space-4);
  min-height: 36px;
  padding-inline: var(--space-4);
}

.account-state {
  border-color: color-mix(in srgb, var(--accent) 30%, var(--border));
}

.state-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  margin-bottom: var(--space-3);
  border-radius: var(--radius-full);
  border: 1px solid color-mix(in srgb, var(--accent) 26%, var(--border));
  background: color-mix(in srgb, var(--accent) 10%, transparent);
  color: var(--accent);
}

.state-icon svg {
  width: 19px;
  height: 19px;
}

.account-action {
  margin-top: var(--space-4);
  min-height: 40px;
  padding-inline: var(--space-5);
  border-color: transparent;
  background: var(--accent);
  color: var(--on-accent);
}

.account-action:hover:not(:disabled) {
  border-color: transparent;
  background: var(--accent-h);
}

.error-state {
  border-color: var(--error-border);
  background: var(--danger-bg);
}

.table-wrap {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg1);
  overflow: hidden;
}

.file-table {
  width: 100%;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
}

.file-table th {
  background: color-mix(in srgb, var(--bg1) 70%, var(--bg));
}

.sort-header-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: 100%;
  min-height: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
}

.sort-header-btn:hover {
  color: var(--text);
}

.file-table th:first-child,
.file-table td:first-child { padding-left: var(--space-3); }

.file-table th:last-child,
.file-table td:last-child { padding-right: var(--space-3); }

.file-table th.col-size,
.file-table td.size {
  width: 112px;
  font-variant-numeric: tabular-nums;
}

.file-table th.col-expiry,
.file-table td.expiry {
  width: 168px;
  font-variant-numeric: tabular-nums;
}

.file-table th.col-actions,
.file-table td.actions { width: 124px; }

.file-table td {
  height: 48px;
  transition: background var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out);
}

.file-table tr.file-row:hover td {
  background: color-mix(in srgb, var(--bg2) 42%, transparent);
}

.file-table tr.file-row.active-row td {
  background: color-mix(in srgb, var(--accent) 8%, var(--bg1));
}

.pinned-section-row td {
  height: 28px;
  background: var(--bg1);
  color: var(--text2);
  font-size: var(--fs-2xs);
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  padding: 0 var(--space-3);
}

.pinned-section-label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.pinned-row td:first-child {
  box-shadow: inset 3px 0 0 var(--accent);
}

.file-table th.select-col,
.file-table td.select-col {
  width: 42px;
  padding-right: 0;
  padding-left: 0;
  text-align: center;
  vertical-align: middle;
}

.file-table th.select-col input,
.file-table td.select-col input {
  display: block;
  margin: 0 auto;
}

.name-cell-inner {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
}

.mobile-row-meta {
  display: none;
}

.filename {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  min-height: 30px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  transition: color var(--duration-fast) var(--ease-out);
}

.file-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--text2);
}

.pin-indicator {
  display: inline-flex;
  align-items: center;
  color: var(--accent);
  flex-shrink: 0;
}

.enc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg2);
  color: var(--text2);
  font-family: var(--font);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.3;
  flex-shrink: 0;
}

.enc-badge.is-password {
  border-color: var(--amber-border);
  background: var(--amber-bg);
  color: var(--amber);
}

.lock-icon {
  flex-shrink: 0;
}

.filename-text {
  min-width: 0;
  display: inline-flex;
  align-items: baseline;
  max-width: 100%;
}

.filename-base {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.filename-ext {
  white-space: nowrap;
  flex-shrink: 0;
  color: var(--text2);
}

@media (hover: hover) and (pointer: fine) {
  .filename:hover { color: var(--accent); }
}

.file-table td.name {
  max-width: 0;
  width: auto;
  overflow: hidden;
}

.action-row {
  display: flex;
  gap: var(--space-1);
  justify-content: flex-end;
  flex-wrap: nowrap;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  min-width: 32px;
  min-height: 30px;
  padding: 5px !important;
  border-radius: var(--radius-sm);
  white-space: nowrap;
}

.action-btn:hover:not(:disabled),
.action-btn:focus-visible:not(:disabled),
.action-btn:active:not(:disabled),
.row-more-btn[aria-expanded="true"] {
  border-radius: var(--radius-sm);
}

.row-more-btn[aria-expanded="true"] {
  border-color: var(--border);
  background: var(--surface2);
  color: var(--text);
}

.action-btn svg { flex: 0 0 auto; }
.action-label { display: none; }
.row-more-wrap { position: relative; }

.pagination {
  padding: var(--space-3);
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-variant-numeric: tabular-nums;
  border-top: 1px solid var(--border);
}

.password-modal {
  width: min(440px, calc(100vw - 24px));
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
}

.password-modal-remaining {
  display: block;
  margin-top: var(--space-1);
  color: var(--text3);
  font-size: var(--fs-xs);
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

.password-modal-status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-sm);
}

.password-modal-actions {
  margin-top: var(--space-1);
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}

.busy-inline {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}

.hover-preview {
  position: fixed;
  z-index: 300;
  width: 264px;
  max-width: calc(100vw - 24px);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  padding: 7px;
  pointer-events: none;
  box-shadow: var(--shadow-lg);
}

.hover-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 248px;
  height: 148px;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.hover-single-media {
  display: block;
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 148px;
  object-fit: contain;
}

.hover-storyboard-viewport {
  position: relative;
  overflow: hidden;
  border-radius: calc(var(--radius-sm) - 2px);
  background: var(--bg);
}

.hover-storyboard-sprite {
  display: block;
  height: 100%;
  max-width: none;
  object-fit: fill;
  will-change: transform;
}

.hover-progress-overlay {
  position: absolute;
  right: 6px;
  bottom: 6px;
  left: 6px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  pointer-events: none;
}

.hover-time-badge {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: rgba(15, 13, 12, 0.78);
  color: #f5f2ed;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
}

.hover-progress-track {
  display: flex;
  width: 100%;
  gap: 3px;
}

.hover-progress-segment {
  flex: 1 1 0;
  height: 3px;
  border-radius: var(--radius-full);
  background: rgba(255, 255, 255, 0.28);
  transition: background 120ms var(--ease-out);
}

.hover-progress-segment.passed {
  background: rgba(255, 255, 255, 0.65);
}

.hover-progress-segment.active {
  background: var(--accent);
}

.hover-loading {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  width: 100%;
  height: 100%;
  color: var(--text2);
  font-size: var(--fs-xs);
}

.loading-spinner {
  width: 12px;
  height: 12px;
  border-radius: var(--radius-full);
  border: 2px solid var(--border2);
  border-top-color: var(--text2);
  animation: spin 0.8s linear infinite;
}

.hover-storyboard-shimmer {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  background-size: 60% 100%;
  background-repeat: no-repeat;
  animation: hover-shimmer-slide 1.1s var(--ease-out) infinite;
  pointer-events: none;
}

@keyframes hover-shimmer-slide {
  from { background-position: -60% 0; }
  to { background-position: 160% 0; }
}

.hover-footer {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: 7px;
  padding: 0 2px 1px;
}

.hover-name {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-xs);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hover-meta {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

@media (hover: none) and (any-hover: none) {
  .hover-preview {
    display: none;
  }
}

@media (max-width: 820px) {
  .history-meta {
    display: none;
  }

  .enc-badge-label {
    display: none;
  }

  .enc-badge {
    padding: 2px 4px;
  }

  .page-size-wrap {
    margin-left: 0;
  }
}

@media (max-width: 600px) {
  .history-panel {
    border-radius: 0;
    padding: 0;
  }

  .skeleton-row {
    grid-template-columns: 1fr 1fr;
  }

  .state-card {
    padding: var(--space-5) var(--space-3);
  }

  .account-action {
    width: 100%;
  }

  .toolbar {
    align-items: stretch;
  }

  .search-wrap {
    max-width: none;
    width: 100%;
  }

  .selection-bar {
    flex-direction: column;
    align-items: stretch;
  }

  .selection-bar-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }

  .file-icon,
  .pin-indicator,
  .enc-badge {
    display: none;
  }

  .mobile-row-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    color: var(--text3);
    font-family: var(--font);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
  }

  .mobile-meta-accent {
    color: var(--accent);
    font-weight: 500;
  }

  .mobile-meta-warn {
    color: var(--amber);
    font-weight: 500;
  }

  .file-table {
    display: block;
    width: 100%;
  }

  .file-table thead,
  .file-table tbody {
    display: block;
  }

  .file-table thead {
    position: relative;
  }

  .file-table thead tr {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) 116px;
    column-gap: var(--space-2);
    padding: 0 8px;
    background: color-mix(in srgb, var(--bg2) 60%, var(--bg1));
    border-bottom: 0;
    border-top-left-radius: calc(var(--table-radius, var(--radius-md)) - 1px);
    border-top-right-radius: calc(var(--table-radius, var(--radius-md)) - 1px);
  }

  .file-table thead::after {
    position: absolute;
    z-index: 1;
    right: 0;
    bottom: 0;
    left: 0;
    height: 1px;
    background: var(--border);
    content: '';
    pointer-events: none;
  }

  .file-table thead th {
    display: block;
    min-width: 0;
    background: transparent;
    border-bottom: 0 !important;
  }

  .file-table thead th:first-child {
    grid-column: 1;
    padding-left: 0;
    text-align: center;
  }

  .file-table thead th:nth-child(2) {
    grid-column: 2;
  }

  .file-table thead th:last-child {
    display: block;
    grid-column: 3;
    padding-right: 0;
  }

  .file-table th.col-size,
  .file-table td.size,
  .file-table th.col-expiry,
  .file-table td.expiry {
    display: none;
  }

  .file-table tr.file-row {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) 116px;
    column-gap: var(--space-2);
    align-items: center;
    min-height: 60px;
    padding: 10px 8px;
    border-bottom: 1px solid var(--border);
    background: var(--bg1);
    transition: background var(--duration-fast) var(--ease-out);
  }

  .file-table tr.file-row:last-child {
    border-bottom: 0;
  }

  .file-table tr.file-row td {
    display: block;
    height: auto;
    min-width: 0;
    padding: 0 !important;
    border: 0;
    background: transparent;
  }

  .file-table tr.file-row.pinned-row {
    box-shadow: inset 3px 0 0 var(--accent);
  }

  .file-table tr.file-row.pinned-row td:first-child {
    box-shadow: none;
  }

  .file-table tr.file-row:hover {
    background: color-mix(in srgb, var(--bg2) 42%, var(--bg));
  }

  .file-table tr.file-row.active-row {
    background: color-mix(in srgb, var(--accent) 8%, var(--bg1));
  }

  .file-table tr.file-row:hover td,
  .file-table tr.file-row.active-row td {
    background: transparent;
  }

  .file-table tr.file-row td.select-col {
    grid-column: 1;
    grid-row: 1;
    width: 36px;
    align-self: center;
  }

  .file-table tr.file-row td.name {
    grid-column: 2;
    grid-row: 1;
    width: auto;
    max-width: none;
  }

  .filename {
    width: 100%;
    min-width: 0;
    overflow: hidden;
  }

  .filename .filename-base {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .file-table tr.file-row td.actions {
    grid-column: 3;
    grid-row: 1;
    width: auto;
  }

  .action-btn {
    width: 100%;
    min-width: 0;
    min-height: 36px;
    padding: var(--space-1) !important;
  }

  .action-row {
    display: grid;
    grid-template-columns: repeat(3, 36px);
    justify-content: end;
    gap: var(--space-1);
  }

  .row-more-wrap,
  .row-more-btn { width: 36px; }

  .file-table tr.pinned-section-row {
    display: grid;
    grid-template-columns: 36px minmax(0, 1fr) 116px;
    column-gap: var(--space-2);
    align-items: center;
    min-height: 28px;
    padding: 0 8px;
    background: var(--bg2);
  }

  .file-table tr.pinned-section-row td {
    display: block;
    grid-column: 2 / -1;
    height: auto;
    padding: 0 !important;
    border: 0 !important;
    background: transparent;
  }

  .file-table tr.file-row td.size,
  .file-table tr.file-row td.expiry {
    display: none !important;
  }

  .pagination {
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-3);
    font-size: var(--fs-xs);
  }
}

@media (min-width: 601px) and (max-width: 820px) {
  .file-table { width: 100%; }
  .file-table th,
  .file-table td { padding: 8px 8px; }
  .file-table th.select-col,
  .file-table td.select-col { width: 34px; padding-left: 4px; padding-right: 4px; }
  .file-table th.col-size,
  .file-table td.size { width: 72px; }
  .file-table th.col-expiry,
  .file-table td.expiry { width: 98px; }
  .file-table th.col-actions,
  .file-table td.actions { width: 100px; }
  .file-icon { width: 20px; height: 20px; flex: 0 0 20px; }
  .filename { width: 100%; min-width: 0; }
  .action-btn {
    min-width: 30px;
    width: 30px;
    padding: 3px !important;
  }
}

@keyframes skeletonPulse {
  0% { background-position: 120% 0; }
  100% { background-position: -120% 0; }
}

@keyframes spin { to { transform: rotate(360deg); } }
</style>
