import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { computeStoryboardTimestamps, formatMediaTime, supportsDesktopHover } from '../../src/lib/mediaPreview.ts'
import { resolveAdminPreviewPath, resolvePreviewPath } from '../../src/lib/api/index.ts'

describe('mediaPreview helpers', () => {
  test('computeStoryboardTimestamps handles degenerate and sub-second durations', () => {
    assert.deepEqual(computeStoryboardTimestamps(0), [0])
    assert.deepEqual(computeStoryboardTimestamps(-5), [0])
    assert.deepEqual(computeStoryboardTimestamps(Number.NaN), [0])
    assert.deepEqual(computeStoryboardTimestamps(0.5), [0])
  })

  test('computeStoryboardTimestamps scales frame count cleanly from ~5% to ~95% across durations', () => {
    const shortClip = computeStoryboardTimestamps(2)
    assert.equal(shortClip.length, 4)
    assert.ok(shortClip[0] >= 0.09 && shortClip[0] <= 0.11)
    assert.ok(shortClip[shortClip.length - 1] <= 1.95)

    const mediumShort = computeStoryboardTimestamps(10)
    assert.equal(mediumShort.length, 6)
    assert.deepEqual(mediumShort, [0.5, 2.3, 4.1, 5.9, 7.7, 9.5])

    const mediumLong = computeStoryboardTimestamps(60)
    assert.equal(mediumLong.length, 8)
    assert.equal(mediumLong[0], 3)
    assert.equal(mediumLong[mediumLong.length - 1], 57)

    const longClip = computeStoryboardTimestamps(300)
    assert.equal(longClip.length, 10)
    assert.equal(longClip[0], 15)
    assert.equal(longClip[longClip.length - 1], 285)

    for (const sample of [shortClip, mediumShort, mediumLong, longClip]) {
      for (let i = 1; i < sample.length; i += 1) {
        assert.ok(sample[i] > sample[i - 1], `timestamps must strictly increase: ${JSON.stringify(sample)}`)
      }
    }
  })

  test('formatMediaTime formats seconds and hours cleanly without em dashes', () => {
    assert.equal(formatMediaTime(null), '')
    assert.equal(formatMediaTime(undefined), '')
    assert.equal(formatMediaTime(-1), '')
    assert.equal(formatMediaTime(Number.NaN), '')
    assert.equal(formatMediaTime(0), '0:00')
    assert.equal(formatMediaTime(9.8), '0:09')
    assert.equal(formatMediaTime(65), '1:05')
    assert.equal(formatMediaTime(3723), '1:02:03')
  })

  test('resolvePreviewPath and resolveAdminPreviewPath resolve relative and split-origin preview URLs', () => {
    assert.equal(
      resolvePreviewPath('/preview/storyboard/clip.mp4/sprite?pt=123.abc', '/api'),
      '/api/preview/storyboard/clip.mp4/sprite?pt=123.abc',
    )
    assert.equal(
      resolvePreviewPath('/preview/storyboard/clip.mp4/sprite?pt=123.abc', 'https://papi.yaemi.one/'),
      'https://papi.yaemi.one/preview/storyboard/clip.mp4/sprite?pt=123.abc',
    )
    assert.equal(
      resolvePreviewPath('https://cdn.example.test/sprite.jpg', 'https://papi.yaemi.one'),
      'https://cdn.example.test/sprite.jpg',
    )

    assert.equal(
      resolveAdminPreviewPath('/auth/admin/uploads/storyboard/sprite?path=a.mp4&pt=123.abc', '/auth'),
      '/auth/admin/uploads/storyboard/sprite?path=a.mp4&pt=123.abc',
    )
    assert.equal(
      resolveAdminPreviewPath('/auth/admin/uploads/storyboard/sprite?path=a.mp4&pt=123.abc', 'https://papi.yaemi.one/auth/'),
      'https://papi.yaemi.one/auth/admin/uploads/storyboard/sprite?path=a.mp4&pt=123.abc',
    )
    assert.equal(
      resolveAdminPreviewPath('/admin/uploads/thumb?path=a.png', 'https://papi.yaemi.one/auth'),
      'https://papi.yaemi.one/auth/admin/uploads/thumb?path=a.png',
    )
  })

  test('supportsDesktopHover supports hybrid pointer capabilities cleanly', () => {
    assert.equal(supportsDesktopHover(), false)
    const prevWindow = (globalThis as any).window
    try {
      ;(globalThis as any).window = {
        matchMedia: (query: string) => ({ matches: query === '(any-hover: hover)' }),
      }
      assert.equal(supportsDesktopHover(), true)
      ;(globalThis as any).window = {
        matchMedia: () => ({ matches: false }),
      }
      assert.equal(supportsDesktopHover(), false)
    } finally {
      if (prevWindow === undefined) delete (globalThis as any).window
      else (globalThis as any).window = prevWindow
    }
  })
})
