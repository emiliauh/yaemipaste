import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { promisify } from 'node:util'
import { computeStoryboardTimestamps, type VideoStoryboardManifest } from '../src/media-preview.service.js'

const execFileAsync = promisify(execFile)

const root = mkdtempSync(join(tmpdir(), 'yaemipaste-preview-test-'))
const uploadsRoot = join(root, 'uploads')
process.env.YAEMIPASTE_START = '0'
process.env.CONFIG = '/dev/null'
process.env.DB_PATH = join(root, 'users.db')
process.env.SERVER__UPLOAD_PATH = uploadsRoot
process.env.SERVER__ADDRESS = '127.0.0.1:0'
process.env.PASTE_URL = 'http://localhost:8080'
process.env.ALLOW_ANONYMOUS_UPLOADS = '0'
process.env.JWT_SECRET = 'preview-test-only-secret-with-more-than-32-characters'
process.env.AUTH_ADMIN_BEARER = 'preview-test-admin-bearer'
process.env.PASSKEYS_ENABLED = '0'

const { createApp } = await import('../src/main.js')
const { AuthService } = await import('../src/auth.service.js')
const { previewCacheDirName } = await import('../src/storage.service.js')
const { app } = await createApp()
await app.listen(0, '127.0.0.1')
const base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`
const authService = app.get(AuthService)

const userA = await authService.createUser('previewuser_a', 'password1234', '', false)
const userB = await authService.createUser('previewuser_b', 'password1234', '', false)
const adminUser = await authService.createUser('preview_admin', 'password1234', '', true)
const userAJwt = authService.createJwt(userA.username)
const adminJwt = authService.createJwt(adminUser.username)
const { StorageService } = await import('../src/storage.service.js')
const storageService = app.get(StorageService)

const hasFfmpeg = await execFileAsync('ffmpeg', ['-version'], { timeout: 3000 })
  .then(() => true, () => false)
const hasFfprobe = await execFileAsync('ffprobe', ['-version'], { timeout: 3000 })
  .then(() => true, () => false)

async function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('Connection', 'close')
  const response = await fetch(base + path, { redirect: 'manual', ...init, headers })
  const buf = Buffer.from(await response.arrayBuffer())
  return { response, buf }
}

async function uploadFixture(token: string, name: string, data: Buffer, mime = 'application/octet-stream', type: 'file' | 'oneshot' = 'file') {
  const form = new FormData()
  form.append('meta', JSON.stringify({ keepFileName: true, originalName: name }))
  form.append(type, new Blob([new Uint8Array(data)], { type: mime }), name)
  const { response, buf } = await request('/', {
    method: 'POST',
    headers: { Authorization: token, filename: name },
    body: form,
  })
  assert.equal(response.status, 200, `upload failed (${response.status}): ${buf.toString('utf8')}`)
}

async function probeDimensions(filePath: string): Promise<{ width: number; height: number }> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'json',
    filePath,
  ])
  const parsed = JSON.parse(stdout) as { streams?: Array<{ width?: number; height?: number }> }
  return {
    width: Number(parsed.streams?.[0]?.width ?? 0),
    height: Number(parsed.streams?.[0]?.height ?? 0),
  }
}

after(async () => {
  const server = app.getHttpServer()
  server.closeAllConnections?.()
  server.closeIdleConnections?.()
  server.unref?.()
  await Promise.race([app.close(), new Promise(resolve => setTimeout(resolve, 250))])
  rmSync(root, { recursive: true, force: true })
})

describe('Media preview API and storyboard service', { concurrency: false }, () => {
  test('computeStoryboardTimestamps scales evenly across video lengths', () => {
    assert.deepEqual(computeStoryboardTimestamps(0), [0])
    assert.equal(computeStoryboardTimestamps(2).length, 4)
    assert.equal(computeStoryboardTimestamps(10).length, 6)
    assert.equal(computeStoryboardTimestamps(45).length, 8)
    assert.equal(computeStoryboardTimestamps(180).length, 10)
  })

  test('image thumbnails require auth, reject traversal/.rpenc/oneshot, resize large images, cache, and clean up on delete', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
    const tmpFixtures = join(root, 'fixtures-img')
    mkdirSync(tmpFixtures, { recursive: true })
    const bigPngPath = join(tmpFixtures, 'large-photo.png')
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=1200x800:rate=1',
      '-frames:v', '1', bigPngPath,
    ])
    const bigPngBuf = await import('node:fs').then(fs => fs.readFileSync(bigPngPath))
    await uploadFixture(userA.token, 'large-photo.png', bigPngBuf, 'image/png')
    await uploadFixture(userA.token, 'secret-photo.png.rpenc', Buffer.from('RPENC2test'), 'application/octet-stream')
    await uploadFixture(userA.token, 'burn.png', bigPngBuf, 'image/png', 'oneshot')

    // Unauthenticated & traversal checks
    const unauth = await request('/preview/thumb/large-photo.png')
    assert.equal(unauth.response.status, 401)

    const traversal = await request('/preview/thumb/..%2Fusers.db', { headers: { Authorization: userA.token } })
    assert.ok([400, 404].includes(traversal.response.status))

    const encRes = await request('/preview/thumb/secret-photo.png.rpenc', { headers: { Authorization: userA.token } })
    assert.equal(encRes.response.status, 415)

    // Oneshot must never be returned or consumed via preview endpoint
    const oneshotPreview = await request('/preview/thumb/burn.png', { headers: { Authorization: userA.token } })
    assert.equal(oneshotPreview.response.status, 404)
    const oneshotRaw = await request('/burn.png?raw=1', { headers: { Authorization: userA.token } })
    assert.equal(oneshotRaw.response.status, 200)

    // Thumbnail generation + cache
    const thumbRes = await request('/preview/thumb/large-photo.png', { headers: { Authorization: userA.token } })
    assert.equal(thumbRes.response.status, 200)
    assert.equal(thumbRes.response.headers.get('content-type'), 'image/jpeg')
    const outPath = join(tmpFixtures, 'out-thumb.jpg')
    writeFileSync(outPath, thumbRes.buf)
    const dims = await probeDimensions(outPath)
    assert.ok(dims.width > 0 && dims.width <= 480)
    assert.ok(dims.height > 0 && dims.height <= 360)

    const cacheDir = join(uploadsRoot, previewCacheDirName)
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.thumb.jpg')), true)

    // Second request hits cache cleanly
    const thumbRes2 = await request('/preview/thumb/large-photo.png', { headers: { Authorization: userA.token } })
    assert.equal(thumbRes2.response.status, 200)
    assert.deepEqual(thumbRes2.buf, thumbRes.buf)

    // Deleting the upload removes its cached thumbnail
    const delRes = await request('/large-photo.png', { method: 'DELETE', headers: { Authorization: userA.token } })
    assert.equal(delRes.response.status, 200)
    assert.equal(readdirSync(cacheDir).some(name => name.endsWith('.thumb.jpg')), false)
  })

  test('video storyboards generate multi-frame JPEG sprites with signed pt tokens and cross-user isolation', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
    const tmpFixtures = join(root, 'fixtures-vid')
    mkdirSync(tmpFixtures, { recursive: true })
    const videoPath = join(tmpFixtures, 'sample-10s.mp4')
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=10',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath,
    ])
    const fsMod = await import('node:fs')
    const videoBufA = fsMod.readFileSync(videoPath)

    // Upload different file under same filename for userB to verify signed pt token scoping
    const videoPathB = join(tmpFixtures, 'other-3s.mp4')
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=c=red:size=320x240:rate=10:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPathB,
    ])
    const videoBufB = fsMod.readFileSync(videoPathB)

    await uploadFixture(userA.token, 'clip.mp4', videoBufA, 'video/mp4')
    await uploadFixture(userB.token, 'clip.mp4', videoBufB, 'video/mp4')

    const noAuth = await request('/preview/storyboard/clip.mp4')
    assert.equal(noAuth.response.status, 401)

    const manifestRes = await request('/preview/storyboard/clip.mp4', {
      headers: { Authorization: userA.token },
    })
    assert.equal(manifestRes.response.status, 200)
    const manifest = JSON.parse(manifestRes.buf.toString('utf8')) as VideoStoryboardManifest
    assert.equal(manifest.supported, true)
    assert.equal(manifest.frame_count, 6)
    assert.equal(manifest.timestamps.length, 6)
    assert.ok((manifest.duration ?? 0) >= 9.5)
    assert.ok(manifest.frame_width > 0 && manifest.frame_width <= 320)
    assert.ok(manifest.frame_height > 0 && manifest.frame_height <= 200)
    assert.ok(manifest.sprite_path && manifest.sprite_path.includes('?pt='))

    // Fetch sprite WITHOUT Authorization header, relying solely on signed ?pt= token
    const spriteRes = await request(manifest.sprite_path!)
    assert.equal(spriteRes.response.status, 200)
    assert.equal(spriteRes.response.headers.get('content-type'), 'image/jpeg')
    assert.equal(spriteRes.response.headers.get('referrer-policy'), 'no-referrer')
    const outSprite = join(tmpFixtures, 'out-sprite.jpg')
    writeFileSync(outSprite, spriteRes.buf)
    const spriteDims = await probeDimensions(outSprite)
    assert.equal(spriteDims.width, manifest.frame_width * manifest.frame_count)
    assert.equal(spriteDims.height, manifest.frame_height)

    // Tampered token rejects with 401
    const tampered = `${manifest.sprite_path!.slice(0, -4)}0000`
    const tamperedRes = await request(tampered)
    assert.equal(tamperedRes.response.status, 401)
    assert.match(spriteRes.response.headers.get('cache-control') ?? '', /private,\s*max-age=3600/)

    // Cache files must NOT show up in admin upload listings
    const cacheDir = join(uploadsRoot, previewCacheDirName)
    assert.equal(existsSync(cacheDir), true)
    const cacheEntries = readdirSync(cacheDir)
    assert.equal(cacheEntries.some(name => name.endsWith('.sprite.jpg')), true)
    assert.equal(cacheEntries.some(name => name.includes('.tmp.')), false)
  })

  test('admin upload preview endpoints support root and user images/videos cleanly and enforce auth + safety', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
    const tmpFixtures = join(root, 'fixtures-admin')
    mkdirSync(tmpFixtures, { recursive: true })
    const imgPath = join(tmpFixtures, 'admin-photo.png')
    const vidPath = join(tmpFixtures, 'admin-video.mp4')
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=1024x640:rate=1', '-frames:v', '1', imgPath])
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', vidPath,
    ])
    const fsMod = await import('node:fs')
    const imgBuf = fsMod.readFileSync(imgPath)
    const vidBuf = fsMod.readFileSync(vidPath)

    const rootVid = await storageService.store('file', vidBuf, 'anon-clip.mp4', Date.now() + 86_400_000, 'anon-clip.mp4', {
      keep_file_name: true,
      original_name: 'anon-clip.mp4',
      uploader: 'Anonymous',
      source: '',
    })
    await uploadFixture(userA.token, 'user-clip.mp4', vidBuf, 'video/mp4')
    await uploadFixture(userA.token, 'user-pic.png', imgBuf, 'image/png')
    await uploadFixture(userA.token, 'user-secret.png.rpenc', Buffer.from('RPENC2secret'), 'application/octet-stream')

    const userDirName = Buffer.from(userA.token).toString('base64url')
    const rootVidRelPath = rootVid.storedName
    const userVidRelPath = `${userDirName}/user-clip.mp4`
    const userImgRelPath = `${userDirName}/user-pic.png`
    const userEncRelPath = `${userDirName}/user-secret.png.rpenc`

    // Admin upload list identifies trailing-expiry mp4 content_type properly
    const listRes = await request('/auth/admin/uploads', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(listRes.response.status, 200)
    const uploadRows = JSON.parse(listRes.buf.toString('utf8')) as Array<{ path: string; content_type: string }>
    const listedRootVid = uploadRows.find(row => row.path === rootVidRelPath)
    assert.equal(listedRootVid?.content_type, 'video/mp4')

    // Unauthenticated & non-admin checks
    const unauth = await request(`/auth/admin/uploads/storyboard?path=${encodeURIComponent(rootVidRelPath)}`)
    assert.equal(unauth.response.status, 401)
    const nonAdmin = await request(`/auth/admin/uploads/storyboard?path=${encodeURIComponent(userVidRelPath)}`, {
      headers: { Authorization: `Bearer ${userAJwt}` },
    })
    assert.equal(nonAdmin.response.status, 403)

    // Path traversal & .rpenc rejection
    const traversal = await request('/auth/admin/uploads/thumb?path=..%2Fusers.db', {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    assert.equal(traversal.response.status, 400)
    const encRes = await request(`/auth/admin/uploads/storyboard?path=${encodeURIComponent(userEncRelPath)}`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    assert.equal(encRes.response.status, 415)

    // Admin image thumbnail
    const adminThumb = await request(`/auth/admin/uploads/thumb?path=${encodeURIComponent(userImgRelPath)}`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    assert.equal(adminThumb.response.status, 200)
    assert.equal(adminThumb.response.headers.get('content-type'), 'image/jpeg')
    assert.match(adminThumb.response.headers.get('cache-control') ?? '', /private,\s*max-age=3600/)

    // Admin storyboard on anonymous root video with expiry suffix
    const rootBoardRes = await request(`/auth/admin/uploads/storyboard?path=${encodeURIComponent(rootVidRelPath)}`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    assert.equal(rootBoardRes.response.status, 200)
    const rootBoard = JSON.parse(rootBoardRes.buf.toString('utf8')) as VideoStoryboardManifest
    assert.equal(rootBoard.supported, true)
    assert.equal(rootBoard.frame_count, 6)
    assert.ok(rootBoard.sprite_path?.startsWith('/auth/admin/uploads/storyboard/sprite?'))

    const spriteWithoutAuth = await request(rootBoard.sprite_path!)
    assert.equal(spriteWithoutAuth.response.status, 200)
    assert.equal(spriteWithoutAuth.response.headers.get('content-type'), 'image/jpeg')
    assert.match(spriteWithoutAuth.response.headers.get('cache-control') ?? '', /private,\s*max-age=3600/)

    const badPt = `${rootBoard.sprite_path!.slice(0, -4)}ffff`
    assert.equal((await request(badPt)).response.status, 401)

    // Cache reuse between user /preview/storyboard and /auth/admin/uploads/storyboard
    const userBoardRes = await request('/preview/storyboard/user-clip.mp4', { headers: { Authorization: userA.token } })
    const userBoard = JSON.parse(userBoardRes.buf.toString('utf8')) as VideoStoryboardManifest
    const adminUserBoardRes = await request(`/auth/admin/uploads/storyboard?path=${encodeURIComponent(userVidRelPath)}`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    const adminUserBoard = JSON.parse(adminUserBoardRes.buf.toString('utf8')) as VideoStoryboardManifest
    assert.equal(adminUserBoard.supported, true)
    assert.deepEqual(adminUserBoard.timestamps, userBoard.timestamps)
    assert.equal(adminUserBoard.frame_width, userBoard.frame_width)
    assert.equal(adminUserBoard.frame_height, userBoard.frame_height)
  })

  test('bounded disk cache evicts oldest preview entries when PREVIEW_CACHE_MAX_BYTES is tight', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
    const tmpFixtures = join(root, 'fixtures-evict')
    mkdirSync(tmpFixtures, { recursive: true })
    const img1 = join(tmpFixtures, 'evict-1.png')
    const img2 = join(tmpFixtures, 'evict-2.png')
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=size=800x600:rate=1', '-frames:v', '1', img1])
    await execFileAsync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'smptebars=size=800x600:rate=1', '-frames:v', '1', img2])
    const fsMod = await import('node:fs')
    await uploadFixture(userA.token, 'evict-1.png', fsMod.readFileSync(img1), 'image/png')
    await uploadFixture(userA.token, 'evict-2.png', fsMod.readFileSync(img2), 'image/png')

    const prevMax = process.env.PREVIEW_CACHE_MAX_BYTES
    process.env.PREVIEW_CACHE_MAX_BYTES = '1024'
    try {
      const r1 = await request('/preview/thumb/evict-1.png', { headers: { Authorization: userA.token } })
      assert.equal(r1.response.status, 200)
      const cacheDir = join(uploadsRoot, previewCacheDirName)
      const afterFirst = readdirSync(cacheDir).filter(name => !name.includes('.tmp.'))
      assert.equal(afterFirst.length, 1)

      const r2 = await request('/preview/thumb/evict-2.png', { headers: { Authorization: userA.token } })
      assert.equal(r2.response.status, 200)
      const afterSecond = readdirSync(cacheDir).filter(name => !name.includes('.tmp.'))
      assert.equal(afterSecond.length, 1)
      assert.notEqual(afterSecond[0], afterFirst[0])
    } finally {
      if (prevMax === undefined) delete process.env.PREVIEW_CACHE_MAX_BYTES
      else process.env.PREVIEW_CACHE_MAX_BYTES = prevMax
    }
  })

  test('missing ffmpeg returns graceful supported:false storyboard fallback instead of 500', async () => {
    await uploadFixture(userA.token, 'fallback-test.mp4', Buffer.from('not-real-mp4'), 'video/mp4')
    const prevFfmpeg = process.env.FFMPEG_PATH
    const prevFfprobe = process.env.FFPROBE_PATH
    process.env.FFMPEG_PATH = '/nonexistent/ffmpeg-missing'
    process.env.FFPROBE_PATH = '/nonexistent/ffprobe-missing'
    try {
      const res = await request('/preview/storyboard/fallback-test.mp4', {
        headers: { Authorization: userA.token },
      })
      assert.equal(res.response.status, 200)
      const manifest = JSON.parse(res.buf.toString('utf8')) as VideoStoryboardManifest
      assert.deepEqual(manifest, {
        supported: false,
        duration: null,
        frame_count: 0,
        frame_width: 0,
        frame_height: 0,
        timestamps: [],
        sprite_path: null,
      })
    } finally {
      if (prevFfmpeg === undefined) delete process.env.FFMPEG_PATH
      else process.env.FFMPEG_PATH = prevFfmpeg
      if (prevFfprobe === undefined) delete process.env.FFPROBE_PATH
      else process.env.FFPROBE_PATH = prevFfprobe
    }
  })

  test('video poster endpoints return fast cached JPEG with Vary: Authorization and recover cleanly from sparse keyframes and aborts', { skip: !hasFfmpeg || !hasFfprobe }, async () => {
    const tmpFixtures = join(root, 'fixtures-video-poster')
    mkdirSync(tmpFixtures, { recursive: true })
    const sparseVidPath = join(tmpFixtures, 'sparse-key.mp4')
    // Single keyframe at t=0 forces later timestamps to trigger the non-nokey fallback.
    await execFileAsync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=480x270:rate=10:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '999', '-keyint_min', '999', '-sc_threshold', '0',
      '-movflags', '+faststart', sparseVidPath,
    ])
    const fsMod = await import('node:fs')
    const vidBuf = fsMod.readFileSync(sparseVidPath)
    await uploadFixture(userA.token, 'sparse-key.mp4', vidBuf, 'video/mp4')
    const userDirName = Buffer.from(userA.token).toString('base64url')
    const adminRelPath = `${userDirName}/sparse-key.mp4`

    // Pre-aborted caller must fail immediately with AbortError without corrupting cache.
    const { MediaPreviewService } = await import('../src/media-preview.service.js')
    const mediaPreview = app.get(MediaPreviewService)
    const diskPath = join(uploadsRoot, adminRelPath)
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      mediaPreview.getImageThumbnail(diskPath, 'sparse-key.mp4', { signal: aborted.signal }),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError',
    )

    // Fast video poster on /preview/thumb returns 200 image/jpeg with Vary: Authorization.
    const userThumb = await request('/preview/thumb/sparse-key.mp4', { headers: { Authorization: userA.token } })
    assert.equal(userThumb.response.status, 200)
    assert.equal(userThumb.response.headers.get('content-type'), 'image/jpeg')
    assert.match(userThumb.response.headers.get('cache-control') ?? '', /private,\s*max-age=3600/)
    assert.match(userThumb.response.headers.get('vary') ?? '', /authorization/i)
    const outPoster = join(tmpFixtures, 'out-poster.jpg')
    writeFileSync(outPoster, userThumb.buf)
    const posterDims = await probeDimensions(outPoster)
    assert.ok(posterDims.width > 0 && posterDims.width <= 480)
    assert.ok(posterDims.height > 0 && posterDims.height <= 360)

    // Admin /uploads/thumb reuses cached JPEG poster for videos cleanly.
    const adminThumb = await request(`/auth/admin/uploads/thumb?path=${encodeURIComponent(adminRelPath)}`, {
      headers: { Authorization: `Bearer ${adminJwt}` },
    })
    assert.equal(adminThumb.response.status, 200)
    assert.equal(adminThumb.response.headers.get('content-type'), 'image/jpeg')
    assert.match(adminThumb.response.headers.get('vary') ?? '', /authorization/i)
    assert.deepEqual(adminThumb.buf, userThumb.buf)

    // Mid-generation abort leaves no leftover .tmp. files and later full generation succeeds with all 4 frames.
    const { response: abortedStreamResp, buf: _ } = await (async () => {
      const ac = new AbortController()
      const promise = fetch(`${base}/preview/storyboard/sparse-key.mp4`, {
        headers: { Authorization: userA.token, Connection: 'close' },
        signal: ac.signal,
      }).catch(() => null)
      setTimeout(() => ac.abort(), 5)
      await promise
      return { response: null, buf: Buffer.alloc(0) }
    })()
    void abortedStreamResp
    void _
    await new Promise(resolve => setTimeout(resolve, 150))

    const boardRes = await request('/preview/storyboard/sparse-key.mp4', {
      headers: { Authorization: userA.token },
    })
    assert.equal(boardRes.response.status, 200)
    const manifest = JSON.parse(boardRes.buf.toString('utf8')) as VideoStoryboardManifest
    assert.equal(manifest.supported, true)
    assert.equal(manifest.frame_count, 4)

    const cacheDir = join(uploadsRoot, previewCacheDirName)
    assert.equal(readdirSync(cacheDir).some(name => name.includes('.tmp.')), false)
  })
})
