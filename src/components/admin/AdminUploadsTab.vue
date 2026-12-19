<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  adminBulkDeleteUploads,
  adminDeleteUpload,
  adminPurgeExpired,
  adminUploadContentUrl,
  adminUploadsPage,
  adminUploadStoryboardUrl,
  adminUploadStreamUrl,
  adminUploadThumbUrl,
  formatBytes,
  getAuthJwt,
  isOnline,
  publicDownloadUrl,
  publicPreviewUrl,
  resolveAdminPreviewPath,
  type AdminUpload,
  type PasteFile,
  type VideoStoryboardManifest,
} from '../../lib/api'
import { hasOpenModalDialog } from '../../lib/shortcuts'
import { useNotificationStore } from '../../stores/notifications'
import {
  isAbortError,
  revokeBlobUrl,
  useHoverMediaPreview,
  type HoverLoadContext,
  type HoverPreviewState,
} from '../../composables/useHoverMediaPreview'
import CustomSelect, { type SelectOption } from '../CustomSelect.vue'
import FilePreview from '../FilePreview.vue'
import HoverPreviewCard from '../HoverPreviewCard.vue'
import ShareXBadge from '../ShareXBadge.vue'
import StatusBadge from '../StatusBadge.vue'
import {
  clampPage,
  formatPageLabel,
  isEncryptedUpload,
  isShareXUpload,
  pageCount,
  positionAnchoredMenu,
  splitUploadDisplayName,
  ts,
  UPLOAD_PAGE_SIZES,
  uploadDisplayName,
  uploadFileName,
  uploadOwner,
  type ConfirmationRequest,
  type UploadPageSize,
} from './admin-utils'

const ADMIN_UPLOAD_REFRESH_MS = 20_000
const ADMIN_THUMB_CACHE_MAX = 40
const ADMIN_STORYBOARD_CACHE_MAX = 30
const STORYBOARD_NEGATIVE_TTL_MS = 60_000
const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?|ico)(?:\.\d{6,})?$/i
const VIDEO_EXT_RE = /\.(mp4|webm|mov|avi|mkv|ogv|m4v|3gp)(?:\.\d{6,})?$/i

const props = defineProps<{
  actionBusy: boolean
  refreshSignal: number
  modalOpen: boolean
}>()

const emit = defineEmits<{
  'request-confirmation': [request: ConfirmationRequest]
  'total-change': [total: number]
  'error': [message: string]
}>()

const notifications = useNotificationStore()

const uploads = ref<AdminUpload[]>([])
const allLocalUploads = ref<AdminUpload[]>([])
const serverPaginated = ref(true)
const totalUploads = ref(0)
const knownOwners = ref<string[]>([])
const loading = ref(true)
const selectedUploads = ref<Set<string>>(new Set())

const filterText = ref('')
const debouncedFilterText = ref('')
const searchingUploads = ref(false)
const filterOwner = ref('')
const filterExpired = ref<'all' | 'expired' | 'active'>('all')
const uploadsPageSize = ref<UploadPageSize>(15)
const currentPage = ref(1)
const uploadsActionsOpen = ref(false)

const uploadRowMenuOpen = ref<string | null>(null)
const uploadRowMenuTrigger = ref<HTMLButtonElement | null>(null)
const uploadRowMenuPanel = ref<HTMLElement | null>(null)
const uploadRowMenuStyle = ref<Record<string, string>>({})
const uploadsTableScroll = ref<HTMLElement | null>(null)
const previewUpload = ref<AdminUpload | null>(null)
const copiedUploadPath = ref<string | null>(null)

let copiedUploadTimer: ReturnType<typeof setTimeout> | null = null
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null
let refreshTimer: ReturnType<typeof setInterval> | null = null
let fetchSequence = 0
let lastMenuOpen = 0
let lastVisibilityRefresh = 0

const thumbCache = new Map<string, string>()
const storyboardCache = new Map<string, { manifest: VideoStoryboardManifest; spriteUrl: string | null; cachedAt: number }>()

function adminAuthHeaders(): Record<string, string> {
  const jwt = getAuthJwt().trim()
  return jwt ? { Authorization: `Bearer ${jwt}` } : {}
}

function getCachedThumb(path: string): string | undefined {
  const url = thumbCache.get(path)
  if (!url) return undefined
  thumbCache.delete(path)
  thumbCache.set(path, url)
  return url
}

function setCachedThumb(path: string, url: string) {
  const existing = thumbCache.get(path)
  if (existing) {
    thumbCache.delete(path)
    if (existing !== url) revokeBlobUrl(existing)
  }
  while (thumbCache.size >= ADMIN_THUMB_CACHE_MAX) {
    const oldestKey = thumbCache.keys().next().value
    if (oldestKey === undefined) break
    const oldestUrl = thumbCache.get(oldestKey)
    thumbCache.delete(oldestKey)
    revokeBlobUrl(oldestUrl)
  }
  thumbCache.set(path, url)
}

function getCachedStoryboard(path: string) {
  const entry = storyboardCache.get(path)
  if (!entry) return undefined
  if (!entry.manifest.supported && Date.now() - entry.cachedAt >= STORYBOARD_NEGATIVE_TTL_MS) {
    storyboardCache.delete(path)
    revokeBlobUrl(entry.spriteUrl)
    return undefined
  }
  storyboardCache.delete(path)
  storyboardCache.set(path, entry)
  return entry
}

function setCachedStoryboard(path: string, manifest: VideoStoryboardManifest, spriteUrl: string | null) {
  const existing = storyboardCache.get(path)
  if (existing) {
    storyboardCache.delete(path)
    if (existing.spriteUrl !== spriteUrl) revokeBlobUrl(existing.spriteUrl)
  }
  while (storyboardCache.size >= ADMIN_STORYBOARD_CACHE_MAX) {
    const oldestKey = storyboardCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = storyboardCache.get(oldestKey)
    storyboardCache.delete(oldestKey)
    revokeBlobUrl(oldest?.spriteUrl)
  }
  storyboardCache.set(path, { manifest, spriteUrl, cachedAt: Date.now() })
}

function clearHoverCacheEntry(path: string) {
  const thumb = thumbCache.get(path)
  if (thumb) {
    thumbCache.delete(path)
    revokeBlobUrl(thumb)
  }
  const board = storyboardCache.get(path)
  if (board) {
    storyboardCache.delete(path)
    revokeBlobUrl(board.spriteUrl)
  }
}

function clearAllHoverCaches() {
  for (const url of thumbCache.values()) revokeBlobUrl(url)
  thumbCache.clear()
  for (const entry of storyboardCache.values()) revokeBlobUrl(entry.spriteUrl)
  storyboardCache.clear()
}

function isImageUpload(upload: AdminUpload): boolean {
  return (upload.content_type ?? '').toLowerCase().startsWith('image/')
    || IMAGE_EXT_RE.test(uploadDisplayName(upload))
    || IMAGE_EXT_RE.test(uploadFileName(upload))
}

function isVideoUpload(upload: AdminUpload): boolean {
  return (upload.content_type ?? '').toLowerCase().startsWith('video/')
    || VIDEO_EXT_RE.test(uploadDisplayName(upload))
    || VIDEO_EXT_RE.test(uploadFileName(upload))
}

function hoverKind(upload: AdminUpload): 'image' | 'video' | 'none' {
  if (isImageUpload(upload)) return 'image'
  if (isVideoUpload(upload)) return 'video'
  return 'none'
}

async function loadImageHover(
  upload: AdminUpload,
  isActive: () => boolean,
  coords: { x: number; y: number },
  signal: AbortSignal,
): Promise<HoverPreviewState<AdminUpload> | null> {
  const name = uploadDisplayName(upload)
  const sizeLabel = formatBytes(upload.size_bytes)
  const headers = adminAuthHeaders()
  const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
  const targetUrl = ext === '.svg' || ext === '.ico'
    ? adminUploadContentUrl(upload.path)
    : adminUploadThumbUrl(upload.path)

  const response = await fetch(targetUrl, { cache: 'default', headers, signal })
  if (!isActive() || !response.ok) return null
  const blob = await response.blob()
  if (!isActive() || blob.size <= 0) return null
  const objectUrl = URL.createObjectURL(blob)
  setCachedThumb(upload.path, objectUrl)
  return {
    item: upload,
    mode: 'image',
    url: objectUrl,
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

async function loadVideoHover(
  upload: AdminUpload,
  isActive: () => boolean,
  coords: { x: number; y: number },
  signal: AbortSignal,
  onPosterReady: (state: HoverPreviewState<AdminUpload>) => void,
): Promise<HoverPreviewState<AdminUpload> | null> {
  const name = uploadDisplayName(upload)
  const sizeLabel = formatBytes(upload.size_bytes)
  const headers = adminAuthHeaders()
  let storyboardSettled = false
  let posterController: AbortController | null = null
  const cachedPoster = getCachedThumb(upload.path)
  if (!cachedPoster) {
    const localController = new AbortController()
    posterController = localController
    const onOuterAbort = () => localController.abort()
    signal.addEventListener('abort', onOuterAbort, { once: true })
    void (async () => {
      try {
        const thumbResp = await fetch(adminUploadThumbUrl(upload.path), {
          cache: 'default',
          headers,
          signal: localController.signal,
        })
        if (!thumbResp.ok || storyboardSettled || !isActive()) return
        const blob = await thumbResp.blob()
        if (blob.size <= 0 || storyboardSettled || !isActive()) return
        const objectUrl = URL.createObjectURL(blob)
        if (storyboardSettled || !isActive()) {
          URL.revokeObjectURL(objectUrl)
          return
        }
        setCachedThumb(upload.path, objectUrl)
        onPosterReady({
          item: upload,
          mode: 'image',
          url: objectUrl,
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
    const manifestResp = await fetch(adminUploadStoryboardUrl(upload.path), { cache: 'no-store', headers, signal })
    if (manifestResp.ok) {
      const manifest = await manifestResp.json() as VideoStoryboardManifest
      if (!isActive()) return null
      if (manifest.supported && manifest.frame_count > 0 && manifest.sprite_path) {
        posterController?.abort()
        const spriteUrl = resolveAdminPreviewPath(manifest.sprite_path)
        const spriteInit: RequestInit = /[?&]pt=/.test(spriteUrl)
          ? { cache: 'default', signal }
          : { cache: 'default', headers, signal }
        const spriteResp = await fetch(spriteUrl, spriteInit)
        if (spriteResp.ok) {
          const spriteBlob = await spriteResp.blob()
          if (!isActive()) return null
          if (spriteBlob.size > 0) {
            const objectUrl = URL.createObjectURL(spriteBlob)
            setCachedStoryboard(upload.path, manifest, objectUrl)
            storyboardSettled = true
            return {
              item: upload,
              mode: 'storyboard',
              url: objectUrl,
              ownsUrl: false,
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
        setCachedStoryboard(upload.path, manifest, null)
      }
    }
  } catch (err) {
    if (isAbortError(err)) throw err
  } finally {
    storyboardSettled = true
    posterController?.abort()
  }

  const streamUrl = await adminUploadStreamUrl(upload.path)
  if (!isActive()) return null
  return {
    item: upload,
    mode: 'video-fallback',
    url: streamUrl,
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

const {
  hoverPreview,
  frameViewportStyle,
  activeTimeLabel,
  showHover,
  showHoverForFocus,
  moveHover,
  hideHover,
  onLinkPointerEnter,
  onLinkPointerMove,
  onVideoMetadata,
} = useHoverMediaPreview<AdminUpload>({
  getKind: hoverKind,
  getName: uploadDisplayName,
  getSizeLabel: (upload) => formatBytes(upload.size_bytes),
  canSchedule: (upload) => !isEncryptedUpload(upload),
  isBlocked: () => Boolean(
    uploadRowMenuOpen.value
    || uploadsActionsOpen.value
    || previewUpload.value
    || props.modalOpen
    || hasOpenModalDialog(),
  ),
  getCachedState: (upload, kind, coords) => {
    const name = uploadDisplayName(upload)
    const sizeLabel = formatBytes(upload.size_bytes)
    if (kind === 'image') {
      const cached = getCachedThumb(upload.path)
      if (!cached) return null
      return {
        item: upload,
        mode: 'image',
        url: cached,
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
    const cachedBoard = getCachedStoryboard(upload.path)
    if (cachedBoard?.manifest.supported && cachedBoard.manifest.frame_count > 0 && cachedBoard.spriteUrl) {
      return {
        item: upload,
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
    return null
  },
  getCachedVideoPoster: (upload, coords) => {
    const cachedVideoPoster = getCachedThumb(upload.path)
    if (!cachedVideoPoster) return null
    return {
      item: upload,
      mode: 'image',
      url: cachedVideoPoster,
      ownsUrl: false,
      name: uploadDisplayName(upload),
      sizeLabel: formatBytes(upload.size_bytes),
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
  },
  loadState: (ctx: HoverLoadContext<AdminUpload>) => (
    ctx.kind === 'image'
      ? loadImageHover(ctx.item, ctx.isActive, ctx.coords, ctx.signal)
      : loadVideoHover(ctx.item, ctx.isActive, ctx.coords, ctx.signal, ctx.onPosterReady)
  ),
})

const filteredLocalUploads = computed(() => allLocalUploads.value.filter((upload) => {
  const ownerOk = !filterOwner.value || uploadOwner(upload) === filterOwner.value
  const text = filterText.value.trim().toLowerCase()
  const textOk = !text
    || upload.path.toLowerCase().includes(text)
    || uploadFileName(upload).toLowerCase().includes(text)
    || (upload.display_name ?? '').toLowerCase().includes(text)
    || (upload.source ?? '').toLowerCase().includes(text)
    || (upload.content_type ?? '').toLowerCase().includes(text)
  const expiryOk = filterExpired.value === 'all'
    || (filterExpired.value === 'expired' ? upload.expired : !upload.expired)
  return ownerOk && textOk && expiryOk
}))

const effectiveTotal = computed(() => (serverPaginated.value ? totalUploads.value : filteredLocalUploads.value.length))
const totalPages = computed(() => pageCount(effectiveTotal.value, uploadsPageSize.value))
const safePage = computed(() => clampPage(currentPage.value, effectiveTotal.value, uploadsPageSize.value))
const pagedUploads = computed(() => {
  if (serverPaginated.value) return uploads.value
  return filteredLocalUploads.value.slice((safePage.value - 1) * uploadsPageSize.value, safePage.value * uploadsPageSize.value)
})

const hasUploadFilters = computed(() => Boolean(filterText.value.trim() || filterOwner.value || filterExpired.value !== 'all'))
const totalBadgeCount = computed(() => (serverPaginated.value ? totalUploads.value : allLocalUploads.value.length))

const ownerFilterOptions = computed<SelectOption[]>(() => {
  const owners = new Set(serverPaginated.value ? knownOwners.value : allLocalUploads.value.map((upload) => uploadOwner(upload)).filter(Boolean))
  return [
    { value: '', label: 'All owners' },
    ...Array.from(owners).sort((left, right) => left.localeCompare(right)).map((owner) => ({ value: owner, label: owner })),
  ]
})

const expiryFilterOptions: SelectOption[] = [
  { value: 'all', label: 'All expiry states' },
  { value: 'active', label: 'Active' },
  { value: 'expired', label: 'Expired' },
]

const allPagedUploadsSelected = computed(
  () => pagedUploads.value.length > 0 && pagedUploads.value.every((upload) => selectedUploads.value.has(upload.path)),
)
const somePagedUploadsSelected = computed(
  () => pagedUploads.value.some((upload) => selectedUploads.value.has(upload.path)),
)
const allFilteredUploadsSelected = computed(
  () => !serverPaginated.value
    && filteredLocalUploads.value.length > 0
    && filteredLocalUploads.value.every((upload) => selectedUploads.value.has(upload.path)),
)

const latestUploadDate = computed(() => {
  const source = serverPaginated.value ? uploads.value : allLocalUploads.value
  const latest = source.reduce<number | null>((value, upload) => (
    upload.created_at && (!value || upload.created_at > value) ? upload.created_at : value
  ), null)
  return latest ? ts(latest) : 'No uploads'
})

const activeUploadMenuUpload = computed(() => pagedUploads.value.find((upload) => upload.path === uploadRowMenuOpen.value) ?? null)

const previewUploadFile = computed<PasteFile | null>(() => {
  const upload = previewUpload.value
  if (!upload) return null
  return {
    file_name: uploadFileName(upload),
    file_size: upload.size_bytes,
    created_at: upload.created_at ? new Date(upload.created_at * 1000).toISOString() : null,
    expires_at: upload.expires_at ? new Date(upload.expires_at * 1000).toISOString() : null,
  }
})

function sameUploadList(a: AdminUpload[], b: AdminUpload[]): boolean {
  if (a.length !== b.length) return false
  return a.every((upload, index) => {
    const other = b[index]
    return upload.path === other.path
      && upload.display_name === other.display_name
      && upload.owner === other.owner
      && upload.uploader === other.uploader
      && upload.source === other.source
      && upload.size_bytes === other.size_bytes
      && upload.created_at === other.created_at
      && upload.expires_at === other.expires_at
      && upload.expired === other.expired
  })
}

async function fetchUploads(options: { showLoading?: boolean } = {}) {
  const seq = ++fetchSequence
  if (options.showLoading) loading.value = true
  try {
    const res = await adminUploadsPage({
      page: currentPage.value,
      pageSize: uploadsPageSize.value,
      q: debouncedFilterText.value || undefined,
      owner: filterOwner.value || undefined,
      kind: filterExpired.value === 'all' ? undefined : filterExpired.value,
    })
    if (seq !== fetchSequence) return
    serverPaginated.value = res.server_paginated
    if (res.server_paginated) {
      if (!sameUploadList(uploads.value, res.items)) {
        uploads.value = res.items
      }
      totalUploads.value = res.total
      knownOwners.value = res.owners
      const maxPage = pageCount(res.total, uploadsPageSize.value)
      if (currentPage.value > maxPage) {
        currentPage.value = maxPage
        return
      }
      if (!hasUploadFilters.value) emit('total-change', res.total)
    } else {
      if (!sameUploadList(allLocalUploads.value, res.items)) {
        allLocalUploads.value = res.items
      }
      totalUploads.value = res.items.length
      emit('total-change', res.items.length)
    }
    const visibleSet = new Set(res.items.map((item) => item.path))
    selectedUploads.value = new Set([...selectedUploads.value].filter((path) => visibleSet.has(path)))
    emit('error', '')
  } catch (e: any) {
    if (seq === fetchSequence) {
      emit('error', e?.message ?? 'Could not load uploads')
    }
  } finally {
    if (seq === fetchSequence) {
      loading.value = false
      searchingUploads.value = false
    }
  }
}

function clearUploadFilters() {
  filterText.value = ''
  debouncedFilterText.value = ''
  filterOwner.value = ''
  filterExpired.value = 'all'
  currentPage.value = 1
}

function setPage(next: number) {
  currentPage.value = clampPage(next, effectiveTotal.value, uploadsPageSize.value)
}

function setUploadsPageSize(size: UploadPageSize) {
  uploadsPageSize.value = size
  currentPage.value = 1
}

function toggleSelection(path: string, checked: boolean) {
  const next = new Set(selectedUploads.value)
  if (checked) next.add(path)
  else next.delete(path)
  selectedUploads.value = next
}

function toggleUploadPage(checked: boolean) {
  if (!checked && allFilteredUploadsSelected.value) {
    clearUploadSelection()
    return
  }
  const next = new Set(selectedUploads.value)
  if (checked) {
    for (const upload of pagedUploads.value) next.add(upload.path)
  } else {
    for (const upload of pagedUploads.value) next.delete(upload.path)
  }
  selectedUploads.value = next
}

function selectAllFilteredUploads() {
  selectedUploads.value = new Set(filteredLocalUploads.value.map((upload) => upload.path))
}

function clearUploadSelection() {
  selectedUploads.value = new Set()
}

function uploadDownloadUrl(upload: AdminUpload): string {
  return publicDownloadUrl(uploadFileName(upload))
}

async function copyUploadLink(upload: AdminUpload) {
  try {
    const fileName = uploadFileName(upload)
    if (!fileName) throw new Error('Missing upload file name')
    await navigator.clipboard.writeText(publicPreviewUrl(fileName))
    copiedUploadPath.value = upload.path
    if (copiedUploadTimer) clearTimeout(copiedUploadTimer)
    copiedUploadTimer = setTimeout(() => {
      if (copiedUploadPath.value === upload.path) copiedUploadPath.value = null
      copiedUploadTimer = null
    }, 1000)
    notifications.push('Preview link copied', 'success')
  } catch {
    notifications.push('Could not copy preview link', 'error')
  }
}

function openUploadPreview(upload: AdminUpload) {
  closeUploadRowMenu()
  hideHover()
  previewUpload.value = upload
}

function closeUploadPreview() {
  previewUpload.value = null
}

function downloadPreviewUpload() {
  if (!previewUpload.value) return
  window.open(uploadDownloadUrl(previewUpload.value), '_blank', 'noopener')
}

function deleteUploadWithConfirmation(upload: AdminUpload) {
  const path = upload.path
  emit('request-confirmation', {
    title: 'Delete upload?',
    message: 'This upload will be permanently removed from the server.',
    detail: uploadDisplayName(upload),
    confirmLabel: 'Delete upload',
    success: 'Upload deleted',
    scopes: ['uploads', 'overview', 'users', 'audit'],
    work: async () => {
      await adminDeleteUpload(path)
      clearHoverCacheEntry(path)
      uploads.value = uploads.value.filter((item) => item.path !== path)
      allLocalUploads.value = allLocalUploads.value.filter((item) => item.path !== path)
      selectedUploads.value.delete(path)
      void fetchUploads({ showLoading: false })
    },
  })
}

function deleteAdminUploads(paths: string[], success: string) {
  uploadsActionsOpen.value = false
  if (!paths.length) return
  emit('request-confirmation', {
    title: success === 'All matching uploads deleted' ? 'Delete all matching uploads?' : 'Delete selected uploads?',
    message: `This will permanently delete ${paths.length} upload${paths.length === 1 ? '' : 's'}.`,
    confirmLabel: 'Delete uploads',
    success,
    scopes: ['uploads', 'overview', 'users', 'audit'],
    work: async () => {
      await adminBulkDeleteUploads(paths, 'PURGE UPLOADS')
      for (const path of paths) clearHoverCacheEntry(path)
      const pathSet = new Set(paths)
      uploads.value = uploads.value.filter((upload) => !pathSet.has(upload.path))
      allLocalUploads.value = allLocalUploads.value.filter((upload) => !pathSet.has(upload.path))
      clearUploadSelection()
      void fetchUploads({ showLoading: false })
    },
  })
}

function requestPurgeExpired() {
  uploadsActionsOpen.value = false
  emit('request-confirmation', {
    title: 'Purge expired uploads?',
    message: 'Expired uploads will be permanently removed from storage.',
    confirmLabel: 'Purge expired',
    success: 'Expired uploads purged',
    scopes: ['uploads', 'overview', 'users', 'audit'],
    work: async () => {
      await adminPurgeExpired('PURGE EXPIRED')
      for (const upload of pagedUploads.value) {
        if (upload.expired) clearHoverCacheEntry(upload.path)
      }
      allLocalUploads.value = allLocalUploads.value.filter((upload) => !upload.expired)
      void fetchUploads({ showLoading: false })
    },
  })
}

function toggleUploadsActions() {
  hideHover()
  uploadsActionsOpen.value = !uploadsActionsOpen.value
  if (uploadsActionsOpen.value) lastMenuOpen = performance.now()
}

function positionUploadRowMenu() {
  uploadRowMenuStyle.value = positionAnchoredMenu(uploadRowMenuTrigger.value, uploadRowMenuPanel.value, 'right')
}

function closeUploadRowMenu(restoreFocus = false) {
  uploadRowMenuOpen.value = null
  if (restoreFocus) void nextTick(() => uploadRowMenuTrigger.value?.focus())
}

async function toggleUploadRowMenu(path: string, event: MouseEvent) {
  hideHover()
  if (uploadRowMenuOpen.value === path) {
    closeUploadRowMenu(true)
    return
  }
  uploadRowMenuTrigger.value = event.currentTarget as HTMLButtonElement
  uploadRowMenuOpen.value = path
  lastMenuOpen = performance.now()
  await nextTick()
  positionUploadRowMenu()
  uploadRowMenuPanel.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target as Element | null
  if (!target?.closest('.admin-actions-menu')) uploadsActionsOpen.value = false
  if (uploadRowMenuOpen.value && !uploadRowMenuTrigger.value?.contains(target) && !uploadRowMenuPanel.value?.contains(target)) {
    closeUploadRowMenu()
  }
}

function onUserScroll(event: Event) {
  if (performance.now() - lastMenuOpen < 300) return
  const target = event.target as Element | null
  if (target?.closest('.admin-actions-menu-panel, .upload-row-menu-panel')) return
  uploadsActionsOpen.value = false
  closeUploadRowMenu()
}

function onResize() {
  if (uploadRowMenuOpen.value) positionUploadRowMenu()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    uploadsActionsOpen.value = false
    closeUploadRowMenu()
    hideHover()
    return
  }
  if (!isOnline.value) return
  const now = Date.now()
  if (now - lastVisibilityRefresh < 30_000) return
  lastVisibilityRefresh = now
  void fetchUploads({ showLoading: false })
}

watch(filterText, (nextVal) => {
  searchingUploads.value = true
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  searchDebounceTimer = setTimeout(() => {
    searchDebounceTimer = null
    debouncedFilterText.value = nextVal.trim()
    currentPage.value = 1
    if (serverPaginated.value) {
      void fetchUploads({ showLoading: false })
    } else {
      searchingUploads.value = false
    }
  }, 200)
})

watch([filterOwner, filterExpired, currentPage, uploadsPageSize], () => {
  if (serverPaginated.value) {
    void fetchUploads({ showLoading: false })
  }
})

watch(() => props.refreshSignal, () => {
  void fetchUploads({ showLoading: false })
})

watch(pagedUploads, (nextUploads) => {
  if (uploadRowMenuOpen.value && !nextUploads.some((upload) => upload.path === uploadRowMenuOpen.value)) {
    closeUploadRowMenu()
  }
  if (hoverPreview.value && !nextUploads.some((upload) => upload.path === hoverPreview.value?.item.path)) {
    hideHover()
  }
})

defineExpose({
  refresh: () => fetchUploads({ showLoading: true }),
})

onMounted(() => {
  uploadsTableScroll.value?.scrollTo({ left: 0 })
  void fetchUploads({ showLoading: true })
  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && isOnline.value) {
      void fetchUploads({ showLoading: false })
    }
  }, ADMIN_UPLOAD_REFRESH_MS)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', onResize)
  window.addEventListener('wheel', onUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', onUserScroll, { passive: true, capture: true })
})

onBeforeUnmount(() => {
  hideHover()
  clearAllHoverCaches()
  if (refreshTimer) clearInterval(refreshTimer)
  if (copiedUploadTimer) clearTimeout(copiedUploadTimer)
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('resize', onResize)
  window.removeEventListener('wheel', onUserScroll, { capture: true })
  window.removeEventListener('touchmove', onUserScroll, { capture: true })
})
</script>

<template>
  <section class="stack">
    <div class="card">
      <div class="upload-toolbar">
        <div class="upload-toolbar-main">
          <CustomSelect v-model="filterOwner" label="Owner" :options="ownerFilterOptions" />
          <CustomSelect v-model="filterExpired" label="Expiry" :options="expiryFilterOptions" />
          <label class="upload-search">
            <input v-model="filterText" placeholder="" aria-label="Search uploads" />
            <span v-if="!filterText" class="upload-search-placeholder" aria-hidden="true">Search <strong>{{ totalBadgeCount }}</strong> uploads</span>
            <svg v-if="searchingUploads" class="search-spinner" aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8" stroke-opacity=".28"/><path d="M20 12a8 8 0 0 0-8-8"/></svg>
            <button v-else-if="filterText" class="search-clear" type="button" aria-label="Clear search" title="Clear search" @click="filterText = ''">×</button>
            <svg v-else aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          </label>
        </div>
      </div>

      <div class="upload-list-toolbar">
        <div class="upload-selection-bar" aria-label="Upload selection">
          <span class="selection-count">{{ selectedUploads.size }} selected</span>
          <button
            v-if="!serverPaginated && totalPages > 1 && allPagedUploadsSelected && !allFilteredUploadsSelected"
            class="select-all-pages"
            type="button"
            :disabled="loading || actionBusy"
            @click="selectAllFilteredUploads"
          >
            Select all {{ filteredLocalUploads.length }} uploads
          </button>
          <span v-else-if="!serverPaginated && totalPages > 1 && allFilteredUploadsSelected" class="all-pages-selected">
            All {{ filteredLocalUploads.length }} uploads selected
          </span>
          <button
            v-if="selectedUploads.size"
            class="btn-danger btn-sm"
            type="button"
            :disabled="actionBusy"
            @click="deleteAdminUploads(Array.from(selectedUploads), 'Selected uploads deleted')"
          >
            Delete selected
          </button>
          <button v-if="selectedUploads.size" class="clear-selection" type="button" @click="clearUploadSelection">
            Clear
          </button>
        </div>
        <span class="upload-latest">Latest: {{ latestUploadDate }}</span>
        <div class="upload-table-toolbar">
          <div class="page-size-wrap">
            <span class="page-size-label">Per page</span>
            <div class="page-size-segment" role="group" aria-label="Uploads per page">
              <button
                v-for="size in UPLOAD_PAGE_SIZES"
                :key="size"
                class="page-size-btn"
                :class="{ active: uploadsPageSize === size }"
                :aria-pressed="uploadsPageSize === size ? 'true' : 'false'"
                type="button"
                @click="setUploadsPageSize(size)"
              >
                {{ size }}
              </button>
            </div>
          </div>
          <div class="admin-actions-menu">
            <button
              class="btn-ghost upload-actions-trigger"
              type="button"
              :disabled="!effectiveTotal || loading || actionBusy"
              aria-haspopup="menu"
              :aria-expanded="uploadsActionsOpen ? 'true' : 'false'"
              @click="toggleUploadsActions"
            >
              Actions
            </button>
            <Transition name="dropdown-fade">
              <div v-if="uploadsActionsOpen" class="admin-actions-menu-panel" role="menu">
                <button class="menu-action" type="button" role="menuitem" :disabled="!selectedUploads.size" @click="deleteAdminUploads(Array.from(selectedUploads), 'Selected uploads deleted')">
                  Delete selected
                </button>
                <button
                  class="menu-action danger"
                  type="button"
                  role="menuitem"
                  :disabled="!pagedUploads.length"
                  @click="deleteAdminUploads((serverPaginated ? pagedUploads : filteredLocalUploads).map((upload) => upload.path), 'All matching uploads deleted')"
                >
                  {{ serverPaginated ? 'Delete page' : 'Delete all' }}
                </button>
                <button class="menu-action danger" type="button" role="menuitem" @click="requestPurgeExpired">
                  Purge expired
                </button>
                <button class="menu-action" type="button" role="menuitem" :disabled="!selectedUploads.size" @click="clearUploadSelection(); uploadsActionsOpen = false">
                  Clear selection
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </div>

      <div ref="uploadsTableScroll" class="table-scroll table-surface uploads-table-scroll" @mouseleave="hideHover">
        <table class="file-table admin-table uploads-table">
          <thead>
            <tr>
              <th scope="col" class="select-col" :class="{ 'selection-disabled': !pagedUploads.length || loading }">
                <input
                  type="checkbox"
                  :checked="allPagedUploadsSelected"
                  :indeterminate.prop="somePagedUploadsSelected && !allPagedUploadsSelected"
                  :disabled="!pagedUploads.length || loading"
                  aria-label="Select uploads on this page"
                  @change="toggleUploadPage(($event.target as HTMLInputElement).checked)"
                />
              </th>
              <th scope="col">Name</th>
              <th scope="col">Owner</th>
              <th scope="col" class="upload-size">Size</th>
              <th scope="col">Created</th>
              <th scope="col" class="upload-expires">Expires</th>
              <th scope="col"><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="upload in pagedUploads" :key="upload.path">
              <td class="select-col"><input type="checkbox" :checked="selectedUploads.has(upload.path)" :aria-label="`Select ${upload.path}`" @change="toggleSelection(upload.path, ($event.target as HTMLInputElement).checked)" /></td>
              <td class="upload-name-cell">
                <span class="upload-file-icon" aria-hidden="true">
                  <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><polyline points="13 2 13 9 20 9"/></svg>
                </span>
                <button
                  class="upload-name-link"
                  type="button"
                  :aria-label="uploadDisplayName(upload)"
                  :title="uploadDisplayName(upload)"
                  @pointerenter="onLinkPointerEnter"
                  @pointermove="onLinkPointerMove"
                  @pointerleave="hideHover"
                  @mouseenter="showHover(upload, $event)"
                  @mousemove="moveHover"
                  @mouseleave="hideHover"
                  @focus="showHoverForFocus(upload, $event)"
                  @blur="hideHover"
                  @click="openUploadPreview(upload)"
                >
                  <span class="upload-filename-base">{{ splitUploadDisplayName(upload).base }}</span>
                  <span v-if="splitUploadDisplayName(upload).ext" class="upload-filename-ext">{{ splitUploadDisplayName(upload).ext }}</span>
                </button>
              </td>
              <td class="upload-owner-cell" data-label="Owner">
                <span>{{ uploadOwner(upload) }}</span>
                <ShareXBadge v-if="isShareXUpload(upload)" compact />
              </td>
              <td class="upload-size" data-label="Size">{{ formatBytes(upload.size_bytes) }}</td>
              <td data-label="Created">{{ ts(upload.created_at) }}</td>
              <td class="upload-expires" data-label="Expires">
                <StatusBadge v-if="upload.expired" variant="warning" label="Expired" />
                <span v-else>{{ upload.expires_at ? ts(upload.expires_at) : 'Never' }}</span>
              </td>
              <td class="upload-row-actions" @pointerenter="hideHover" @mouseenter="hideHover">
                <a class="btn-ghost upload-action" :href="uploadDownloadUrl(upload)" aria-label="Download">
                  <svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                  <span>Download</span>
                </a>
                <button class="btn-ghost upload-action" type="button" :aria-label="copiedUploadPath === upload.path ? 'Copied' : 'Copy preview link'" @click="copyUploadLink(upload)">
                  <Transition name="copy-feedback" mode="out-in">
                    <svg v-if="copiedUploadPath === upload.path" key="copied" class="copy-feedback-icon" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>
                    <svg v-else key="copy" aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                  </Transition>
                  <span>{{ copiedUploadPath === upload.path ? 'Copied' : 'Copy' }}</span>
                </button>
                <div class="upload-row-menu">
                  <button
                    class="btn-ghost upload-more"
                    type="button"
                    aria-label="More"
                    :aria-controls="`upload-actions-${upload.path}`"
                    :aria-expanded="uploadRowMenuOpen === upload.path ? 'true' : 'false'"
                    @pointerenter="hideHover"
                    @mouseenter="hideHover"
                    @click="toggleUploadRowMenu(upload.path, $event)"
                  >⋯</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!pagedUploads.length && !loading" class="upload-empty-state">
        <template v-if="hasUploadFilters">
          <strong>No matching files</strong>
          <button class="btn-secondary btn-sm" type="button" @click="clearUploadFilters">Clear filters</button>
        </template>
        <template v-else>
          <strong>No uploads yet</strong>
        </template>
      </div>

      <div class="pagination-bar" aria-label="Upload pagination">
        <span>{{ formatPageLabel(safePage, effectiveTotal, uploadsPageSize) }}</span>
        <div>
          <button class="btn-ghost" type="button" :disabled="safePage <= 1" @click="setPage(safePage - 1)">Previous</button>
          <button class="btn-ghost" type="button" :disabled="safePage >= totalPages" @click="setPage(safePage + 1)">Next</button>
        </div>
      </div>
    </div>

    <Teleport to="body">
      <Transition name="dropdown-fade" @after-leave="uploadRowMenuStyle = {}">
        <div
          v-if="activeUploadMenuUpload"
          :id="`upload-actions-${activeUploadMenuUpload.path}`"
          ref="uploadRowMenuPanel"
          class="upload-row-menu-panel"
          :style="uploadRowMenuStyle"
          role="menu"
          aria-label="Upload actions"
          @keydown.escape.prevent="closeUploadRowMenu(true)"
        >
          <button class="menu-action" type="button" role="menuitem" @click="openUploadPreview(activeUploadMenuUpload!)">Preview</button>
          <button class="menu-action danger" type="button" role="menuitem" @click="deleteUploadWithConfirmation(activeUploadMenuUpload!); closeUploadRowMenu()">Delete</button>
        </div>
      </Transition>
    </Teleport>

    <FilePreview
      v-if="previewUpload && previewUploadFile"
      :file="previewUploadFile"
      :source-url="adminUploadContentUrl(previewUpload.path)"
      :display-name="uploadDisplayName(previewUpload)"
      :mime-type="previewUpload.content_type ?? undefined"
      :password-salt="previewUpload.password_salt ?? undefined"
      @close="closeUploadPreview"
      @download="downloadPreviewUpload"
    />

    <HoverPreviewCard
      :preview="hoverPreview"
      :frame-viewport-style="frameViewportStyle"
      :active-time-label="activeTimeLabel"
      card-class="upload-hover-preview"
      @video-metadata="onVideoMetadata"
    />
  </section>
</template>
