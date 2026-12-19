import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  computeSheetDragOffset,
  createSheetDragTracker,
  getEffectiveDismissThreshold,
  SHEET_DISMISS_DISTANCE_PX,
} from '../../src/lib/sheetDrag'

describe('sheetDrag helpers', () => {
  it('clamps upward drags to zero', () => {
    assert.equal(computeSheetDragOffset(-30), 0)
    assert.equal(computeSheetDragOffset(0), 0)
    assert.equal(computeSheetDragOffset(42), 42)
  })

  it('keeps sheet open on a short slow drag after pausing', () => {
    const tracker = createSheetDragTracker(500, 0)
    const moved = tracker.move(540, 80)
    assert.equal(moved.activated, true)
    assert.equal(moved.offset, 40)

    const ended = tracker.end(540, 220, 420)
    assert.equal(ended.offset, 40)
    assert.equal(ended.velocityPxPerMs, 0)
    assert.equal(ended.shouldDismiss, false)
  })

  it('dismisses after dragging past the 80px threshold even when paused', () => {
    const tracker = createSheetDragTracker(500, 0)
    tracker.move(585, 160)
    const ended = tracker.end(585, 320, 420)
    assert.equal(ended.offset, 85)
    assert.equal(ended.velocityPxPerMs, 0)
    assert.equal(ended.shouldDismiss, true)
  })

  it('dismisses on a fast downward flick above minimum distance', () => {
    const tracker = createSheetDragTracker(500, 100)
    tracker.move(520, 120)
    const ended = tracker.end(540, 140, 420)
    assert.equal(ended.offset, 40)
    assert.ok(ended.velocityPxPerMs >= 0.55)
    assert.equal(ended.shouldDismiss, true)
  })

  it('ignores tiny jitter flicks below minimum distance', () => {
    const tracker = createSheetDragTracker(500, 100)
    const ended = tracker.end(512, 110, 420)
    assert.equal(ended.offset, 12)
    assert.ok(ended.velocityPxPerMs >= 0.55)
    assert.equal(ended.shouldDismiss, false)
  })

  it('cancels dismissal if dragged past threshold and pulled back below it', () => {
    const tracker = createSheetDragTracker(500, 0)
    tracker.move(610, 60)
    tracker.move(545, 120)
    const ended = tracker.end(545, 250, 420)
    assert.equal(ended.offset, 45)
    assert.equal(ended.shouldDismiss, false)
  })

  it('cancels dismissal if flicked strongly upward just past threshold', () => {
    const tracker = createSheetDragTracker(500, 0)
    tracker.move(640, 100)
    tracker.move(610, 120)
    const ended = tracker.end(590, 140, 420)
    assert.equal(ended.offset, 90)
    assert.ok(ended.velocityPxPerMs <= -0.25)
    assert.equal(ended.shouldDismiss, false)
  })

  it('scales threshold down cleanly for short viewports', () => {
    assert.equal(getEffectiveDismissThreshold(420), SHEET_DISMISS_DISTANCE_PX)
    assert.equal(getEffectiveDismissThreshold(160), 56)
    assert.equal(getEffectiveDismissThreshold(80), 48)

    const tracker = createSheetDragTracker(500, 0)
    tracker.move(560, 150)
    const ended = tracker.end(560, 300, 160)
    assert.equal(ended.offset, 60)
    assert.equal(ended.shouldDismiss, true)
  })
})
