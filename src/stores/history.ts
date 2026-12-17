import { defineStore } from 'pinia'
import { ref } from 'vue'
import { registerSessionClearHook, type PasteFile, type PublicFileMeta } from '../lib/api'
import type { DecryptionResult } from '../lib/e2ee'

export const PREVIEW_CACHE_MAX_BYTES = 64 * 1024 * 1024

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

  function getCachedPreview(key: string): CachedHistoryPreview | undefined {
    const entry = previewCache.get(key)
    if (!entry) return undefined
    // Move to most-recently-used tail.
    previewCache.delete(key)
    previewCache.set(key, entry)
    return entry
  }

  function deleteCachedPreview(key: string): boolean {
    const existing = previewCache.get(key)
    if (!existing) return false
    previewCache.delete(key)
    previewCacheBytes.value = Math.max(0, previewCacheBytes.value - existing.sizeBytes)
    revokeObjectUrlSafe(existing.objectUrl)
    return true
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
    clearPreviewCache,
    setFiles,
    setPinnedFiles,
    setFileMeta,
    mergeFileMeta,
    pruneForKnownFiles,
    reset,
  }
})
