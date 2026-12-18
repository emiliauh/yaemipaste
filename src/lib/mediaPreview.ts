/**
 * Computes evenly-spaced preview capture timestamps from ~5% to ~95% of `durationSec`,
 * scaling the frame count with video length.
 */
export function computeStoryboardTimestamps(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || durationSec < 1) {
    return [0]
  }
  const targetCount = durationSec < 3
    ? 4
    : durationSec < 15
      ? 6
      : durationSec < 120
        ? 8
        : 10
  const maxSeek = Math.max(0, durationSec - 0.05)
  const out: number[] = []
  const seen = new Set<number>()
  for (let i = 0; i < targetCount; i += 1) {
    const fraction = 0.05 + (0.9 * i) / (targetCount - 1)
    const clamped = Math.min(maxSeek, Math.max(0, durationSec * fraction))
    const rounded = Math.round(clamped * 1000) / 1000
    if (!seen.has(rounded)) {
      seen.add(rounded)
      out.push(rounded)
    }
  }
  return out.length ? out : [0]
}

/** Formats non-negative seconds as `m:ss` or `h:mm:ss` for media badges. */
export function formatMediaTime(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return ''
  const total = Math.floor(seconds)
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad2 = (n: number) => String(n).padStart(2, '0')
  if (hrs > 0) return `${hrs}:${pad2(mins)}:${pad2(secs)}`
  return `${mins}:${pad2(secs)}`
}

/** Returns true when a fine/hover pointer is available, including hybrid touch laptops. */
export function supportsDesktopHover(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(any-hover: hover)').matches || window.matchMedia('(hover: hover)').matches
}

/** Returns true when the user has requested reduced motion. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}
