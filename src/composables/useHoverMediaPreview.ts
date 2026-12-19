import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { computeStoryboardTimestamps, formatMediaTime, prefersReducedMotion, supportsDesktopHover } from '../lib/mediaPreview'

export const HOVER_STAGE_WIDTH = 248
export const HOVER_STAGE_HEIGHT = 148
const DEFAULT_HOVER_DEBOUNCE_MS = 100
const DEFAULT_HOVER_FRAME_CYCLE_MS = 750

export interface HoverPreviewState<TItem = unknown> {
  item: TItem
  mode: 'loading' | 'image' | 'storyboard' | 'video-fallback'
  url: string
  ownsUrl: boolean
  name: string
  sizeLabel: string
  loadingLabel?: string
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

export interface HoverLoadContext<TItem> {
  item: TItem
  kind: 'image' | 'video'
  coords: { x: number; y: number }
  signal: AbortSignal
  isActive: () => boolean
  onPosterReady: (state: HoverPreviewState<TItem>) => void
}

export interface UseHoverMediaPreviewOptions<TItem> {
  getKind: (item: TItem) => 'image' | 'video' | 'none'
  getName: (item: TItem) => string
  getSizeLabel: (item: TItem) => string
  getLoadingLabel?: (item: TItem) => string
  canSchedule?: (item: TItem) => boolean
  getCachedState?: (item: TItem, kind: 'image' | 'video', coords: { x: number; y: number }) => HoverPreviewState<TItem> | null
  getCachedVideoPoster?: (item: TItem, coords: { x: number; y: number }) => HoverPreviewState<TItem> | null
  loadState: (ctx: HoverLoadContext<TItem>) => Promise<HoverPreviewState<TItem> | null>
  isBlocked?: () => boolean
  debounceMs?: number
  cycleMs?: number
}

export function isAbortError(value: unknown): boolean {
  return (value instanceof DOMException && value.name === 'AbortError')
    || (typeof value === 'object' && value !== null && 'name' in value && (value as { name?: unknown }).name === 'AbortError')
}

export function revokeBlobUrl(url: string | null | undefined) {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

export function clearHoverObjectUrl(state: { ownsUrl: boolean; url: string } | null | undefined) {
  if (state?.ownsUrl) revokeBlobUrl(state.url)
}

export function clampHoverCoords(clientX: number, clientY: number): { x: number; y: number } {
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

export function useHoverMediaPreview<TItem>(options: UseHoverMediaPreviewOptions<TItem>) {
  const hoverPreview = ref<HoverPreviewState<TItem> | null>(null) as Ref<HoverPreviewState<TItem> | null>
  const debounceMs = options.debounceMs ?? DEFAULT_HOVER_DEBOUNCE_MS
  const cycleMs = options.cycleMs ?? DEFAULT_HOVER_FRAME_CYCLE_MS

  let videoEl: HTMLVideoElement | null = null
  let hoverTimer: ReturnType<typeof setTimeout> | null = null
  let hoverCycleTimer: ReturnType<typeof setInterval> | null = null
  let hoverAbortController: AbortController | null = null
  let hoverToken = 0
  let hoverClientX = 0
  let hoverClientY = 0
  let lastPointerType = 'mouse'
  let isUnmounted = false

  const blocked = () => Boolean(options.isBlocked?.())

  const frameViewportStyle = computed<Record<string, string>>(() => {
    const hp = hoverPreview.value
    if (!hp || hp.mode !== 'storyboard' || hp.frameWidth <= 0 || hp.frameHeight <= 0) {
      return { width: `${HOVER_STAGE_WIDTH}px`, height: `${HOVER_STAGE_HEIGHT}px` }
    }
    const scale = Math.min(HOVER_STAGE_WIDTH / hp.frameWidth, HOVER_STAGE_HEIGHT / hp.frameHeight)
    const width = Math.max(48, Math.round(hp.frameWidth * scale))
    const height = Math.max(36, Math.round(hp.frameHeight * scale))
    return { width: `${width}px`, height: `${height}px` }
  })

  const activeTimeLabel = computed(() => {
    const hp = hoverPreview.value
    if (!hp || hp.frameCount <= 0) return ''
    const currentTs = hp.timestamps[hp.frameIndex]
    const currentLabel = formatMediaTime(currentTs)
    const totalLabel = formatMediaTime(hp.duration)
    if (currentLabel && totalLabel) return `${currentLabel} / ${totalLabel}`
    return totalLabel || currentLabel
  })

  function stopFrameCycle() {
    if (hoverCycleTimer) {
      clearInterval(hoverCycleTimer)
      hoverCycleTimer = null
    }
  }

  function startFrameCycle() {
    stopFrameCycle()
    const hp = hoverPreview.value
    if (!hp || hp.frameCount <= 1 || prefersReducedMotion()) return
    hoverCycleTimer = setInterval(() => {
      const current = hoverPreview.value
      if (!current || current.frameCount <= 1) {
        stopFrameCycle()
        return
      }
      const nextIndex = (current.frameIndex + 1) % current.frameCount
      current.frameIndex = nextIndex
      if (current.mode === 'video-fallback' && videoEl) {
        const targetTs = current.timestamps[nextIndex]
        if (typeof targetTs === 'number' && Number.isFinite(targetTs) && videoEl.readyState >= 1) {
          try {
            videoEl.currentTime = targetTs
          } catch {
            // Ignore transient seek errors on partially buffered metadata.
          }
        }
      }
    }, cycleMs)
  }

  function onVideoMetadata(video: HTMLVideoElement | null) {
    videoEl = video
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
    startFrameCycle()
  }

  function hideHover() {
    if (hoverTimer) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
    stopFrameCycle()
    hoverAbortController?.abort()
    hoverAbortController = null
    hoverToken += 1
    videoEl = null
    clearHoverObjectUrl(hoverPreview.value)
    hoverPreview.value = null
  }

  function moveHover(event: MouseEvent) {
    hoverClientX = event.clientX
    hoverClientY = event.clientY
    if (!hoverPreview.value) return
    const clamped = clampHoverCoords(event.clientX, event.clientY)
    hoverPreview.value.x = clamped.x
    hoverPreview.value.y = clamped.y
  }

  function onLinkPointerEnter(event: PointerEvent) {
    if (event.pointerType) lastPointerType = event.pointerType
    if (event.pointerType === 'touch') hideHover()
  }

  function onLinkPointerMove(event: PointerEvent) {
    if (event.pointerType) lastPointerType = event.pointerType
    if (event.pointerType === 'touch') {
      hideHover()
      return
    }
    moveHover(event)
  }

  function scheduleHover(item: TItem, clientX: number, clientY: number) {
    if (!supportsDesktopHover() || lastPointerType === 'touch' || blocked()) return
    if (hoverTimer) {
      clearTimeout(hoverTimer)
      hoverTimer = null
    }
    stopFrameCycle()
    hoverAbortController?.abort()
    hoverAbortController = null
    hoverToken += 1
    videoEl = null
    clearHoverObjectUrl(hoverPreview.value)
    hoverPreview.value = null

    const kind = options.getKind(item)
    if (kind === 'none') return
    if (options.canSchedule && !options.canSchedule(item)) return

    hoverClientX = clientX
    hoverClientY = clientY
    const token = ++hoverToken
    const isActive = () => token === hoverToken && !isUnmounted

    hoverTimer = setTimeout(async () => {
      hoverTimer = null
      if (!isActive() || blocked()) return

      const coords = clampHoverCoords(hoverClientX, hoverClientY)
      const cached = options.getCachedState?.(item, kind, coords)
      if (cached) {
        hoverPreview.value = cached
        if (cached.mode === 'storyboard' && cached.frameCount > 1) {
          startFrameCycle()
        }
        return
      }

      const controller = new AbortController()
      hoverAbortController = controller
      const cachedPoster = kind === 'video' ? options.getCachedVideoPoster?.(item, coords) : null
      hoverPreview.value = cachedPoster ?? {
        item,
        mode: 'loading',
        url: '',
        ownsUrl: false,
        name: options.getName(item),
        sizeLabel: options.getSizeLabel(item),
        loadingLabel: options.getLoadingLabel?.(item),
        x: coords.x,
        y: coords.y,
        duration: null,
        frameCount: 0,
        frameIndex: 0,
        frameWidth: 0,
        frameHeight: 0,
        timestamps: [],
      }

      const applyState = (next: HoverPreviewState<TItem>) => {
        if (!isActive() || blocked()) {
          clearHoverObjectUrl(next)
          return
        }
        const latest = clampHoverCoords(hoverClientX, hoverClientY)
        next.x = latest.x
        next.y = latest.y
        clearHoverObjectUrl(hoverPreview.value)
        hoverPreview.value = next
        if (next.mode === 'storyboard' && next.frameCount > 1) {
          startFrameCycle()
        }
      }

      try {
        const next = await options.loadState({
          item,
          kind,
          coords,
          signal: controller.signal,
          isActive,
          onPosterReady: applyState,
        })
        if (!next) return
        applyState(next)
      } catch (err) {
        if (isAbortError(err)) return
        if (token === hoverToken) {
          clearHoverObjectUrl(hoverPreview.value)
          hoverPreview.value = null
        }
      } finally {
        if (hoverAbortController === controller) hoverAbortController = null
      }
    }, debounceMs)
  }

  function showHover(item: TItem, event: MouseEvent) {
    if (!supportsDesktopHover() || lastPointerType === 'touch' || blocked()) return
    scheduleHover(item, event.clientX, event.clientY)
  }

  function showHoverForFocus(item: TItem, event: FocusEvent) {
    if (!supportsDesktopHover() || lastPointerType === 'touch' || blocked()) return
    const target = event.currentTarget
    if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return
    const rect = target.getBoundingClientRect()
    scheduleHover(item, rect.right, rect.top + rect.height / 2)
  }

  function onKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') hideHover()
  }

  onMounted(() => {
    isUnmounted = false
    window.addEventListener('blur', hideHover)
    window.addEventListener('scroll', hideHover, true)
    window.addEventListener('keydown', onKeydown)
  })

  onBeforeUnmount(() => {
    isUnmounted = true
    hideHover()
    window.removeEventListener('blur', hideHover)
    window.removeEventListener('scroll', hideHover, true)
    window.removeEventListener('keydown', onKeydown)
  })

  return {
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
  }
}
