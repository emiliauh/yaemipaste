export const SHEET_DRAG_ACTIVATION_PX = 4
export const SHEET_DISMISS_DISTANCE_PX = 80
export const SHEET_DISMISS_HEIGHT_RATIO = 0.35
export const SHEET_FLICK_VELOCITY_PX_PER_MS = 0.55
export const SHEET_FLICK_MIN_DISTANCE_PX = 24
export const SHEET_VELOCITY_WINDOW_MS = 100
export const SHEET_UPWARD_CANCEL_VELOCITY_PX_PER_MS = -0.25

export interface SheetDragSample {
  y: number
  t: number
}

export interface SheetDragMoveResult {
  offset: number
  activated: boolean
}

export interface SheetDragEndResult {
  offset: number
  velocityPxPerMs: number
  shouldDismiss: boolean
}

export function computeSheetDragOffset(deltaY: number): number {
  return Math.max(0, deltaY)
}

export function getEffectiveDismissThreshold(sheetHeight: number): number {
  if (sheetHeight > 0) {
    return Math.min(SHEET_DISMISS_DISTANCE_PX, Math.max(48, sheetHeight * SHEET_DISMISS_HEIGHT_RATIO))
  }
  return SHEET_DISMISS_DISTANCE_PX
}

export function shouldDismissSheet(input: {
  offset: number
  velocityPxPerMs: number
  sheetHeight: number
}): boolean {
  const { offset, velocityPxPerMs, sheetHeight } = input
  const threshold = getEffectiveDismissThreshold(sheetHeight)
  if (velocityPxPerMs >= SHEET_FLICK_VELOCITY_PX_PER_MS && offset >= SHEET_FLICK_MIN_DISTANCE_PX) {
    return true
  }
  if (velocityPxPerMs <= SHEET_UPWARD_CANCEL_VELOCITY_PX_PER_MS && offset < threshold * 1.5) {
    return false
  }
  return offset >= threshold
}

export function createSheetDragTracker(startY: number, startTime: number) {
  const samples: SheetDragSample[] = [{ y: startY, t: startTime }]

  function prune(timestamp: number) {
    const cutoff = timestamp - SHEET_VELOCITY_WINDOW_MS
    while (samples.length > 2 && samples[1].t <= cutoff) {
      samples.shift()
    }
  }

  return {
    move(y: number, timestamp: number): SheetDragMoveResult {
      samples.push({ y, t: timestamp })
      prune(timestamp)
      const deltaY = y - startY
      return {
        offset: computeSheetDragOffset(deltaY),
        activated: deltaY >= SHEET_DRAG_ACTIVATION_PX,
      }
    },
    end(y: number, timestamp: number, sheetHeight: number): SheetDragEndResult {
      const lastSample = samples[samples.length - 1]
      const offset = computeSheetDragOffset(y - startY)
      let velocityPxPerMs = 0

      if (timestamp - lastSample.t < SHEET_VELOCITY_WINDOW_MS) {
        const cutoff = timestamp - SHEET_VELOCITY_WINDOW_MS
        const refSample = samples.find((sample) => sample.t >= cutoff) ?? lastSample
        const elapsed = timestamp - refSample.t
        if (elapsed > 0) {
          velocityPxPerMs = (y - refSample.y) / elapsed
        }
      }

      return {
        offset,
        velocityPxPerMs,
        shouldDismiss: shouldDismissSheet({ offset, velocityPxPerMs, sheetHeight }),
      }
    },
  }
}
