import { defineStore } from 'pinia'
import { ref } from 'vue'
import { registerSessionClearHook, type PasteFile, type PublicFileMeta, type VideoStoryboardManifest } from '../lib/api'
import type { DecryptionResult } from '../lib/e2ee'

export const PREVIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024
export const HOVER_THUMB_CACHE_MAX_BYTES = 16 * 1024 * 1024
export const HOVER_THUMB_CACHE_MAX_ENTRIES = 80
export const STORYBOARD_CACHE_MAX_BYTES = 24 * 1024 * 1024
export const STORYBOARD_CACHE_MAX_ENTRIES = 40

export interface CachedHistoryPreview extends DecryptionResult {
  objectUrl?: string
  textContent?: string
  textTruncated?: boolean
  sizeBytes: number
}

export interface CachePreviewInput extends DecryptionResult {
  objectUrl?: string
  textContent?: string
  textTruncated?: boolean
}

export interface CachedHoverThumb {
  url: string
  mimeType: string
  sizeBytes: number
}

export interface CachedStoryboard {
  manifest: VideoStoryboardManifest
  spriteUrl: string | null
  sizeBytes: number
  cachedAt?: number
}

function revokeObjectUrlSafe(url?: string): void {
  if (!url || !url.startsWith('blob:')) return
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export const useHistoryStore = defineStore('history', () => {
  const files = ref<PasteFile[]>([])
  const pinnedFiles = ref<string[]>([])
  const fileMetaMap = ref<Record<string, PublicFileMeta>>({})
  const loaded = ref(false)
  const loading = ref(false)
  const previewCacheBytes = ref(0)
  const previewCache = new Map<string, CachedHistoryPreview>()
  const hoverThumbCacheBytes = ref(0)
  const hoverThumbCache = new Map<string, CachedHoverThumb>()
  const storyboardCacheBytes = ref(0)
  const storyboardCache = new Map<string, CachedStoryboard>()

  function getCachedPreview(key: string): CachedHistoryPreview | undefined {
    const entry = previewCache.get(key)
    if (!entry) return undefined
    // Move to most-recently-used tail.
    previewCache.delete(key)
    previewCache.set(key, entry)
    return entry
  }

  function deleteCachedHoverMedia(key: string): void {
    const thumb = hoverThumbCache.get(key)
    if (thumb) {
      hoverThumbCache.delete(key)
      hoverThumbCacheBytes.value = Math.max(0, hoverThumbCacheBytes.value - thumb.sizeBytes)
      revokeObjectUrlSafe(thumb.url)
    }
    const board = storyboardCache.get(key)
    if (board) {
      storyboardCache.delete(key)
      storyboardCacheBytes.value = Math.max(0, storyboardCacheBytes.value - board.sizeBytes)
      if (board.spriteUrl) revokeObjectUrlSafe(board.spriteUrl)
    }
  }

  function deleteCachedPreview(key: string): boolean {
    deleteCachedHoverMedia(key)
    const existing = previewCache.get(key)
    if (!existing) return false
    previewCache.delete(key)
    previewCacheBytes.value = Math.max(0, previewCacheBytes.value - existing.sizeBytes)
    revokeObjectUrlSafe(existing.objectUrl)
    return true
  }

  function getCachedHoverThumb(key: string): CachedHoverThumb | undefined {
    const entry = hoverThumbCache.get(key)
    if (!entry) return undefined
    hoverThumbCache.delete(key)
    hoverThumbCache.set(key, entry)
    return entry
  }

  function setCachedHoverThumb(key: string, input: CachedHoverThumb): CachedHoverThumb | null {
    const sizeBytes = Math.max(0, input.sizeBytes)
    if (sizeBytes > HOVER_THUMB_CACHE_MAX_BYTES) {
      revokeObjectUrlSafe(input.url)
      return null
    }
    const existing = hoverThumbCache.get(key)
    if (existing) {
      hoverThumbCache.delete(key)
      hoverThumbCacheBytes.value = Math.max(0, hoverThumbCacheBytes.value - existing.sizeBytes)
      if (existing.url !== input.url) revokeObjectUrlSafe(existing.url)
    }
    while (
      (hoverThumbCacheBytes.value + sizeBytes > HOVER_THUMB_CACHE_MAX_BYTES
        || hoverThumbCache.size >= HOVER_THUMB_CACHE_MAX_ENTRIES)
      && hoverThumbCache.size > 0
    ) {
      const oldestKey = hoverThumbCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = hoverThumbCache.get(oldestKey)
      hoverThumbCache.delete(oldestKey)
      if (oldest) {
        hoverThumbCacheBytes.value = Math.max(0, hoverThumbCacheBytes.value - oldest.sizeBytes)
        revokeObjectUrlSafe(oldest.url)
      }
    }
    const entry: CachedHoverThumb = { url: input.url, mimeType: input.mimeType, sizeBytes }
    hoverThumbCache.set(key, entry)
    hoverThumbCacheBytes.value += sizeBytes
    return entry
  }

  function getCachedStoryboard(key: string): CachedStoryboard | undefined {
    const entry = storyboardCache.get(key)
    if (!entry) return undefined
    storyboardCache.delete(key)
    storyboardCache.set(key, entry)
    return entry
  }

  function setCachedStoryboard(key: string, input: CachedStoryboard): CachedStoryboard | null {
    const sizeBytes = Math.max(0, input.sizeBytes)
    if (sizeBytes > STORYBOARD_CACHE_MAX_BYTES) {
      if (input.spriteUrl) revokeObjectUrlSafe(input.spriteUrl)
      return null
    }
    const existing = storyboardCache.get(key)
    if (existing) {
      storyboardCache.delete(key)
      storyboardCacheBytes.value = Math.max(0, storyboardCacheBytes.value - existing.sizeBytes)
      if (existing.spriteUrl && existing.spriteUrl !== input.spriteUrl) {
        revokeObjectUrlSafe(existing.spriteUrl)
      }
    }
    while (
      (storyboardCacheBytes.value + sizeBytes > STORYBOARD_CACHE_MAX_BYTES
        || storyboardCache.size >= STORYBOARD_CACHE_MAX_ENTRIES)
      && storyboardCache.size > 0
    ) {
      const oldestKey = storyboardCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = storyboardCache.get(oldestKey)
      storyboardCache.delete(oldestKey)
      if (oldest) {
        storyboardCacheBytes.value = Math.max(0, storyboardCacheBytes.value - oldest.sizeBytes)
        if (oldest.spriteUrl) revokeObjectUrlSafe(oldest.spriteUrl)
      }
    }
    const entry: CachedStoryboard = {
      manifest: input.manifest,
      spriteUrl: input.spriteUrl,
      sizeBytes,
      cachedAt: input.cachedAt ?? Date.now(),
    }
    storyboardCache.set(key, entry)
    storyboardCacheBytes.value += sizeBytes
    return entry
  }

  function setCachedPreview(key: string, input: CachePreviewInput): CachedHistoryPreview | null {
    const sizeBytes = Math.max(0, input.blob.size)
    if (sizeBytes > PREVIEW_CACHE_MAX_BYTES) {
      return null
    }

    const existing = previewCache.get(key)
    if (existing) {
      previewCache.delete(key)
      previewCacheBytes.value = Math.max(0, previewCacheBytes.value - existing.sizeBytes)
      if (existing.objectUrl && existing.objectUrl !== input.objectUrl) {
        revokeObjectUrlSafe(existing.objectUrl)
      }
    }

    while (previewCacheBytes.value + sizeBytes > PREVIEW_CACHE_MAX_BYTES && previewCache.size > 0) {
      const oldestKey = previewCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = previewCache.get(oldestKey)
      previewCache.delete(oldestKey)
      if (oldest) {
        previewCacheBytes.value = Math.max(0, previewCacheBytes.value - oldest.sizeBytes)
        revokeObjectUrlSafe(oldest.objectUrl)
      }
    }

    const entry: CachedHistoryPreview = {
      blob: input.blob,
      metadata: input.metadata,
      objectUrl: input.objectUrl,
      textContent: input.textContent,
      textTruncated: input.textTruncated,
      sizeBytes,
    }
    previewCache.set(key, entry)
    previewCacheBytes.value += sizeBytes
    return entry
  }

  function clearPreviewCache(): void {
    for (const entry of previewCache.values()) {
      revokeObjectUrlSafe(entry.objectUrl)
    }
    previewCache.clear()
    previewCacheBytes.value = 0
    for (const thumb of hoverThumbCache.values()) {
      revokeObjectUrlSafe(thumb.url)
    }
    hoverThumbCache.clear()
    hoverThumbCacheBytes.value = 0
    for (const board of storyboardCache.values()) {
      if (board.spriteUrl) revokeObjectUrlSafe(board.spriteUrl)
    }
    storyboardCache.clear()
    storyboardCacheBytes.value = 0
  }

  function setFiles(next: PasteFile[]): void {
    files.value = next
    loaded.value = true
  }

  function setPinnedFiles(next: string[]): void {
    pinnedFiles.value = next
  }

  function setFileMeta(fileName: string, meta: PublicFileMeta): void {
    fileMetaMap.value = { ...fileMetaMap.value, [fileName]: meta }
  }

  function mergeFileMeta(entries: Record<string, PublicFileMeta>): void {
    fileMetaMap.value = { ...fileMetaMap.value, ...entries }
  }

  function pruneForKnownFiles(knownNames: Set<string>): void {
    const nextMeta: Record<string, PublicFileMeta> = {}
    for (const [name, meta] of Object.entries(fileMetaMap.value)) {
      if (knownNames.has(name)) nextMeta[name] = meta
    }
    fileMetaMap.value = nextMeta
    for (const key of [...previewCache.keys()]) {
      if (!knownNames.has(key)) deleteCachedPreview(key)
    }
    for (const key of [...hoverThumbCache.keys()]) {
      if (!knownNames.has(key)) deleteCachedHoverMedia(key)
    }
    for (const key of [...storyboardCache.keys()]) {
      if (!knownNames.has(key)) deleteCachedHoverMedia(key)
    }
  }

  function reset(): void {
    files.value = []
    pinnedFiles.value = []
    fileMetaMap.value = {}
    loaded.value = false
    loading.value = false
    clearPreviewCache()
  }

  registerSessionClearHook(reset)

  return {
    files,
    pinnedFiles,
    fileMetaMap,
    loaded,
    loading,
    previewCache,
    previewCacheBytes,
    getCachedPreview,
    setCachedPreview,
    deleteCachedPreview,
    deleteCachedHoverMedia,
    getCachedHoverThumb,
    setCachedHoverThumb,
    getCachedStoryboard,
    setCachedStoryboard,
    clearPreviewCache,
    setFiles,
    setPinnedFiles,
    setFileMeta,
    mergeFileMeta,
    pruneForKnownFiles,
    reset,
  }
})
