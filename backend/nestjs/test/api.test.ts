import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import dnsPromises from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import fs, { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readlinkSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import http, { createServer, request as httpRequest } from 'node:http'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { PassThrough } from 'node:stream'
import { brotliDecompressSync } from 'node:zlib'
import { isInstallerSecret } from '../src/auth.service.js'
import { blockedAddress } from '../src/safe-http.js'

const root = mkdtempSync(join(tmpdir(), 'yaemipaste-nest-'))
process.env.YAEMIPASTE_START = '0'
process.env.CONFIG = '/dev/null'
process.env.DB_PATH = join(root, 'users.db')
process.env.SERVER__UPLOAD_PATH = join(root, 'uploads')
process.env.SERVER__ADDRESS = '127.0.0.1:0'
process.env.PASTE_URL = 'http://localhost:8080'
process.env.ALLOW_ANONYMOUS_UPLOADS = '1'
process.env.REMOTE_UPLOADS_ENABLED = '1'
process.env.JWT_SECRET = 'test-only-secret-with-more-than-32-characters'
process.env.AUTH_ADMIN_BEARER = 'installer-test-bearer'
process.env.CORS_ALLOWED_ORIGINS = 'https://allowed.example'
process.env.PASTE_API = 'https://upload.example/api'
process.env.PASSKEYS_ENABLED = '0'

const { createApp } = await import('../src/main.js')
const { ApiController } = await import('../src/api.controller.js')
const { AuthService } = await import('../src/auth.service.js')
const { DatabaseService } = await import('../src/database.service.js')
const { SettingsService } = await import('../src/settings.service.js')
const { StorageService } = await import('../src/storage.service.js')
const { WebhookService } = await import('../src/webhook.service.js')
const { backfillUploadsFromDisk } = await import('../src/uploads-backfill.js')
const { isEncryptedSecret, decryptSecret } = await import('../src/crypto.js')
const { saveRemoteBody } = await import('../src/temp-files.js')
const { app, config } = await createApp()
await app.listen(0, '127.0.0.1')
const base = `http://127.0.0.1:${(app.getHttpServer().address() as any).port}`
let adminJwt = ''
let pasteToken = ''

async function request(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('Connection', 'close')
  const response = await fetch(base + path, { redirect: 'manual', ...init, headers })
  const text = await response.text()
  let json: any = undefined
  try { json = JSON.parse(text) } catch { /* plain-text endpoint */ }
  return { response, text, json }
}

type ChunkedUpload = {
  end: () => void
  response: Promise<{ status: number; body: string }>
  write: (chunk: string) => void
}

function chunkedMultipartUpload(name: string, headers: Record<string, string> = {}): ChunkedUpload {
  const boundary = `----yaemipaste-test-${name}`
  let resolveResponse: (value: { status: number; body: string }) => void
  let rejectResponse: (reason?: unknown) => void
  const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
    resolveResponse = resolve
    rejectResponse = reject
  })
  const upload = httpRequest(base, {
    method: 'POST',
    headers: {
      Connection: 'close',
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      ...headers,
    },
  }, incoming => {
    let body = ''
    incoming.setEncoding('utf8')
    incoming.on('data', (chunk: string) => { body += chunk })
    incoming.on('end', () => resolveResponse!({ status: incoming.statusCode ?? 0, body }))
  })
  upload.once('error', rejectResponse!)
  upload.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}.txt"\r\nContent-Type: text/plain\r\n\r\n`)
  return {
    response,
    write: chunk => { upload.write(chunk) },
    end: () => { upload.end(`\r\n--${boundary}--\r\n`) },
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

describe('NestJS API compatibility', { concurrency: false }, () => {
  test('accepts only installer-format production secrets', () => {
    assert.equal(isInstallerSecret('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'), true)
    assert.equal(isInstallerSecret('a'.repeat(64)), false)
    assert.equal(isInstallerSecret('A'.repeat(64)), false)
    assert.equal(isInstallerSecret('abc123'), false)
  })

  test('uploads, serves, resolves, previews, and reports metadata', async () => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ keepFileName: true, originalName: 'hello.txt', uploader: 'Anonymous', source: 'WebUI' }))
    form.append('file', new Blob(['hello nest']), 'hello.txt')
    const upload = await request('/', { method: 'POST', body: form })
    assert.equal(upload.response.status, 200)
    assert.match(upload.text, /hello\/file\.txt/)

    const raw = await request('/hello.txt?raw=1')
    assert.equal(raw.response.status, 200)
    assert.equal(raw.text, 'hello nest')

    const htmlRedirect = await request('/hello.txt', { headers: { Accept: 'text/html' } })
    assert.equal(htmlRedirect.response.status, 302)
    assert.equal(htmlRedirect.response.headers.get('location'), 'http://localhost:8080/file/hello/preview')

    const meta = await request('/meta/hello.txt')
    assert.equal(meta.response.status, 200)
    assert.equal(meta.response.headers.get('cache-control'), 'no-store')
    assert.equal(meta.json.file_name, 'hello.txt')
    assert.equal(meta.json.display_name, 'hello.txt')

    const resolved = await request('/resolve/hello')
    assert.equal(resolved.response.status, 200)
    assert.equal(resolved.json.file_name, 'hello.txt')

    const preview = await request('/file/hello/preview')
    assert.equal(preview.response.status, 302)
    assert.equal(preview.response.headers.get('location'), '/hello/file.txt')

    const tokenRaw = await request('/file/hello/raw')
    assert.equal(tokenRaw.response.status, 200)
    assert.equal(tokenRaw.text, 'hello nest')
    assert.match(tokenRaw.response.headers.get('content-type') ?? '', /^text\/plain/)

    const embed = await request('/file/hello/preview', { headers: { Accept: '*/*', 'X-Preview-Embed': '1' } })
    assert.equal(embed.response.status, 200)
    assert.match(embed.response.headers.get('content-type') ?? '', /^text\/html/)
    assert.equal(embed.response.headers.get('cache-control'), 'no-store')
    assert.match(embed.text, /property="og:title" content="hello\.txt"/)
    assert.doesNotMatch(embed.text, /property="og:image"/)
  })

  test('admin claim, JWT auth, settings, and admin listing work', async () => {
    const initialClaimStatus = await request('/auth/admin/claim/status')
    assert.equal(initialClaimStatus.response.status, 200)
    assert.equal(initialClaimStatus.json.admin_exists, false)

    const init = await request('/auth/admin/claim/init', { method: 'POST', headers: { Authorization: 'Bearer installer-test-bearer', 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(init.response.status, 200)
    const claim = await request('/auth/admin/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ claim_token: init.json.token, username: 'admin', password: 'secret123' }) })
    assert.equal(claim.response.status, 200)
    const jwt = claim.json.access_token
    adminJwt = jwt
    pasteToken = claim.json.paste_token

    const me = await request('/auth/me', { headers: { Authorization: `Bearer ${jwt}` } })
    assert.equal(me.response.status, 200)
    assert.equal(me.json.is_admin, true)
    assert.equal(me.json.avatar_color, null)
    assert.equal(me.json.avatar_url, null)
    assert.equal('avatar_image' in me.json, false)
    const meEtag = me.response.headers.get('etag') ?? ''
    assert.ok(meEtag)
    assert.equal((await request('/auth/me', { headers: { Authorization: `Bearer ${jwt}`, 'If-None-Match': meEtag } })).response.status, 304)

    // Avatar is stored server-side as a binary BLOB and served via a signed cacheable endpoint.
    const avatarPngBytes = Buffer.from('iVBORw0KGgo=', 'base64')
    const avatarUpdate = await request('/auth/me/avatar', { method: 'PUT', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ color: '#1d4ed8', image: 'data:image/png;base64,iVBORw0KGgo=' }) })
    assert.equal(avatarUpdate.response.status, 200)
    assert.equal(avatarUpdate.json.avatar_color, '#1d4ed8')
    assert.match(avatarUpdate.json.avatar_url ?? '', /^\/auth\/avatar\/\d+\?v=[^&]+&sig=[^&]+$/)
    assert.equal('avatar_image' in avatarUpdate.json, false)
    const avatarBin = await fetch(base + avatarUpdate.json.avatar_url, { headers: { Connection: 'close' } })
    assert.equal(avatarBin.status, 200)
    assert.equal(avatarBin.headers.get('content-type'), 'image/png')
    assert.equal(avatarBin.headers.get('content-security-policy'), "default-src 'none'; sandbox")
    assert.match(avatarBin.headers.get('cache-control') ?? '', /immutable/)
    const avatarEtag = avatarBin.headers.get('etag') ?? ''
    assert.ok(avatarEtag)
    assert.deepEqual(Buffer.from(await avatarBin.arrayBuffer()), avatarPngBytes)
    const avatar304 = await fetch(base + avatarUpdate.json.avatar_url, { headers: { 'If-None-Match': avatarEtag, Connection: 'close' } })
    assert.equal(avatar304.status, 304)
    const avatarBadSig = await fetch(base + avatarUpdate.json.avatar_url.slice(0, -2) + '00', { headers: { Connection: 'close' } })
    assert.equal(avatarBadSig.status, 403)
    const avatarMe = await request('/auth/me', { headers: { Authorization: `Bearer ${jwt}` } })
    assert.equal(avatarMe.json.avatar_color, '#1d4ed8')
    assert.equal(avatarMe.json.avatar_url, avatarUpdate.json.avatar_url)
    const badAvatar = await request('/auth/me/avatar', { method: 'PUT', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ color: '#zzz', image: 'not-a-data-url' }) })
    assert.equal(badAvatar.response.status, 400)
    // Clearing the image is allowed (falls back to initials).
    const clearAvatar = await request('/auth/me/avatar', { method: 'PUT', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ color: '#1d4ed8', image: null }) })
    assert.equal(clearAvatar.response.status, 200)
    assert.equal(clearAvatar.json.avatar_url, null)
    const owner = await request('/token-owner', { headers: { Authorization: `Basic ${pasteToken}` } })
    assert.equal(owner.response.status, 200)
    assert.equal(owner.json.username, 'admin')

    const settings = await request('/auth/admin/settings', { headers: { Authorization: `Bearer ${jwt}` } })
    assert.equal(settings.response.status, 200)
    assert.equal(settings.json.upload_access_mode, 'public')
    assert.equal(settings.json.passkeys_enabled, 'false')

    const dashboard = await request('/auth/admin/dashboard', { headers: { Authorization: `Bearer ${jwt}` } })
    assert.equal(dashboard.response.status, 200)
    assert.equal(dashboard.json.upload_count, 1)

    const imageForm = new FormData()
    imageForm.append('file', new Blob(['preview image']), 'preview.png')
    const imageUpload = await request('/', { method: 'POST', body: imageForm })
    assert.equal(imageUpload.response.status, 200)
    const imageEmbed = await request('/file/preview/preview', { headers: { Accept: '*/*', 'X-Preview-Embed': '1' } })
    assert.equal(imageEmbed.response.status, 200)
    assert.match(imageEmbed.text, /property="og:image" content="http:\/\/localhost:8080\/file\/preview\/raw"/)
    assert.match(imageEmbed.text, /property="og:image:secure_url" content="http:\/\/localhost:8080\/file\/preview\/raw"/)
    assert.match(imageEmbed.text, /property="og:image:type" content="image\/png"/)
    assert.match(imageEmbed.text, /name="twitter:card" content="summary_large_image"/)
    const imageRaw = await request('/preview/file.png?raw=1')
    assert.equal(imageRaw.response.status, 200)
    assert.match(imageRaw.response.headers.get('content-type') ?? '', /^image\/png/)

    const gifForm = new FormData()
    gifForm.append('file', new Blob(['GIF89a']), 'animated.gif')
    const gifUpload = await request('/', { method: 'POST', body: gifForm })
    assert.equal(gifUpload.response.status, 200)
    const gifEmbed = await request('/file/animated/preview', { headers: { Accept: '*/*', 'X-Preview-Embed': '1' } })
    assert.equal(gifEmbed.response.status, 200)
    assert.match(gifEmbed.text, /property="og:image:type" content="image\/gif"/)
    assert.match(gifEmbed.text, /property="og:image" content="http:\/\/localhost:8080\/file\/animated\/raw"/)

    const videoForm = new FormData()
    videoForm.append('file', new Blob(['video payload']), 'clip.mp4')
    const videoUpload = await request('/', { method: 'POST', body: videoForm })
    assert.equal(videoUpload.response.status, 200)
    const videoEmbed = await request('/file/clip/preview', { headers: { Accept: '*/*', 'X-Preview-Embed': '1' } })
    assert.equal(videoEmbed.response.status, 200)
    assert.match(videoEmbed.text, /property="og:type" content="video\.other"/)
    assert.match(videoEmbed.text, /property="og:video" content="http:\/\/localhost:8080\/file\/clip\/raw"/)
    assert.match(videoEmbed.text, /property="og:video:type" content="video\/mp4"/)
    assert.doesNotMatch(videoEmbed.text, /property="og:image"/)
    const videoRaw = await request('/clip/file.mp4?raw=1')
    assert.equal(videoRaw.response.status, 200)
    assert.match(videoRaw.response.headers.get('content-type') ?? '', /^video\/mp4/)
    // Media browsers (iOS Safari, Firefox) need HTTP Range support to play/seek.
    const range = await request('/clip/file.mp4?raw=1', { headers: { Range: 'bytes=0-4' } })
    assert.equal(range.response.status, 206)
    assert.equal(range.response.headers.get('accept-ranges'), 'bytes')
    assert.equal(range.response.headers.get('content-range'), 'bytes 0-4/13')
    assert.equal(range.text, 'video')
    const suffix = await request('/clip/file.mp4?raw=1', { headers: { Range: 'bytes=-3' } })
    assert.equal(suffix.response.status, 206)
    assert.equal(suffix.response.headers.get('content-range'), 'bytes 10-12/13')
    const badRange = await request('/clip/file.mp4?raw=1', { headers: { Range: 'bytes=100-' } })
    assert.equal(badRange.response.status, 416)

    const expiringForm = new FormData()
    expiringForm.append('meta', JSON.stringify({ keepFileName: true, originalName: 'expiring-original.txt', uploader: 'admin', source: 'WebUI' }))
    expiringForm.append('file', new Blob(['expiring metadata']), 'expiring-original.txt')
    const expiringUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken, Expire: '1d' }, body: expiringForm })
    assert.equal(expiringUpload.response.status, 200)
    const expiringMeta = await request('/meta/expiring-original.txt')
    assert.equal(expiringMeta.response.status, 200)
    assert.equal(expiringMeta.json.display_name, 'expiring-original.txt')

    const oneSecondForm = new FormData()
    oneSecondForm.append('file', new Blob(['one second']), 'one-second-expiry.txt')
    const oneSecondUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken, Expire: '1s' }, body: oneSecondForm })
    assert.equal(oneSecondUpload.response.status, 200)
    assert.equal((await request('/one-second-expiry.txt?raw=1')).response.status, 200)
    await new Promise(resolve => setTimeout(resolve, 1_100))
    assert.equal((await request('/one-second-expiry.txt?raw=1')).response.status, 404)

    const passwordOnlyForm = new FormData()
    passwordOnlyForm.append('meta', JSON.stringify({ passwordSalt: '0123456789abcdefghijkl' }))
    passwordOnlyForm.append('file', new Blob(['password-only metadata']), 'password-only.txt')
    const passwordOnlyUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: passwordOnlyForm })
    assert.equal(passwordOnlyUpload.response.status, 200)
    const adminUploads = await request('/auth/admin/uploads', { headers: { Authorization: `Bearer ${adminJwt}` } })
    const passwordOnlyRow = adminUploads.json.find((row: any) => row.password_salt === '0123456789abcdefghijkl')
    assert.ok(passwordOnlyRow, JSON.stringify(adminUploads.json))

    const duplicateClaim = await request('/auth/admin/claim/init', { method: 'POST', headers: { Authorization: 'Bearer installer-test-bearer', 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(duplicateClaim.response.status, 409)
    const resetAfterAdmin = await request('/auth/admin/claim/init', { method: 'POST', headers: { Authorization: 'Bearer installer-test-bearer', 'Content-Type': 'application/json' }, body: JSON.stringify({ reset: true }) })
    assert.equal(resetAfterAdmin.response.status, 409)
    assert.match(resetAfterAdmin.text, /administrator already exists/)
    const claimStatus = await request('/auth/admin/claim/status')
    assert.equal(claimStatus.response.status, 200)
    assert.equal(claimStatus.json.admin_exists, true)
    assert.equal(claimStatus.json.claim_available, false)
  })

  test('covers token lifecycle, account operations, and one-shot semantics', async () => {
    const used = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: pasteToken }) })
    assert.equal(used.json.status, 'used')

    const created = await request('/auth/admin/tokens', { method: 'POST', headers: { Authorization: 'Bearer installer-test-bearer', 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'integration-user' }) })
    assert.equal(created.response.status, 200, created.text)
    const registrationToken = created.json.token
    const available = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: registrationToken }) })
    assert.equal(available.json.status, 'available')
    const registered = await request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123', token: registrationToken }) })
    assert.equal(registered.response.status, 200)
    const revokedRegistration = await request(`/auth/admin/tokens/${encodeURIComponent(registrationToken)}`, { method: 'DELETE', headers: { Authorization: 'Bearer installer-test-bearer' } })
    assert.equal(revokedRegistration.response.status, 200)
    const usedAfterRevoke = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: registrationToken }) })
    assert.equal(usedAfterRevoke.json.status, 'used')
    const expiringRegistration = await request('/auth/admin/registration-tokens', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'one-second-registration', ttl_seconds: 1 }) })
    assert.equal(expiringRegistration.response.status, 200, expiringRegistration.text)
    assert.equal(expiringRegistration.json.label, 'one-second-registration')
    const expiringToken = expiringRegistration.json.token
    assert.equal((await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: expiringToken }) })).json.status, 'available')
    const listedRegistrationTokens = await request('/auth/admin/registration-tokens', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(listedRegistrationTokens.response.status, 200, listedRegistrationTokens.text)
    const listedExpiringToken = listedRegistrationTokens.json.find((row: any) => row.label === 'one-second-registration')
    assert.match(listedExpiringToken.token_ref, /^[a-f0-9]{64}$/)
    assert.equal('token' in listedExpiringToken, false)
    assert.equal(listedExpiringToken.status, 'available')
    const revocableRegistration = await request('/auth/admin/registration-tokens', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'revocable-registration', ttl_seconds: 3600 }) })
    assert.equal(revocableRegistration.response.status, 200, revocableRegistration.text)
    const refreshedRegistrationTokens = await request('/auth/admin/registration-tokens', { headers: { Authorization: `Bearer ${adminJwt}` } })
    const revocableRow = refreshedRegistrationTokens.json.find((row: any) => row.label === 'revocable-registration')
    const revokeRegistration = await request(`/auth/admin/registration-tokens/${revocableRow.token_ref}`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(revokeRegistration.response.status, 200, revokeRegistration.text)
    assert.equal((await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: revocableRegistration.json.token }) })).json.status, 'invalid')
    await new Promise(resolve => setTimeout(resolve, 1_100))
    assert.equal((await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: expiringToken }) })).json.status, 'invalid')
    const clearedHistory = await request('/auth/admin/registration-tokens/history', { method: 'DELETE', headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(clearedHistory.response.status, 200, clearedHistory.text)
    assert.ok(clearedHistory.json.removed >= 3)
    const afterClear = await request('/auth/admin/registration-tokens', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(afterClear.json.some((row: any) => ['integration-user', 'one-second-registration', 'revocable-registration'].includes(row.label)), false)
    const aliceLogin = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123' }) })
    assert.equal(aliceLogin.response.status, 200)
    const aliceJwt = aliceLogin.json.access_token
    const sharex = await request('/auth/sharex', { headers: { Authorization: `Bearer ${aliceJwt}` } })
    assert.equal(sharex.response.status, 200)
    assert.match(sharex.response.headers.get('content-disposition') ?? '', /yaemipaste\.sxcu/)
    assert.equal(sharex.json.RequestURL, 'https://upload.example/api/')

    const passkeys = await request('/auth/passkeys', { headers: { Authorization: `Bearer ${aliceJwt}` } })
    assert.equal(passkeys.response.status, 200)
    assert.deepEqual(passkeys.json, [])
    const beginPasskey = await request('/auth/passkeys/register/begin', { method: 'POST', headers: { Authorization: `Bearer ${aliceJwt}` } })
    assert.equal(beginPasskey.response.status, 400)
    const enabledSettings = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: 'Bearer ' + adminJwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ passkeys_enabled: true }) })
    assert.equal(enabledSettings.response.status, 200)
    assert.equal(enabledSettings.json.passkeys_enabled, 'true')
    const enabledPublicSettings = await request('/auth/admin/public-settings')
    assert.equal(enabledPublicSettings.json.passkeys_enabled, true)
    const enabledBeginPasskey = await request('/auth/passkeys/register/begin', { method: 'POST', headers: { Authorization: 'Bearer ' + aliceJwt } })
    assert.equal(enabledBeginPasskey.response.status, 200)
    assert.equal(typeof enabledBeginPasskey.json.challenge, 'string')
    // The user handle must be a valid 16-byte WebAuthn user ID (required by
    // iOS/Safari and hardware security keys such as YubiKey).
    const userIdDecoded = atob(enabledBeginPasskey.json.user.id.replace(/-/g, '+').replace(/_/g, '/'))
    assert.equal(userIdDecoded.length, 16)
    // Renaming a passkey the user does not own must 404.
    const renameMissing = await request('/auth/passkeys/99999', { method: 'PATCH', headers: { Authorization: 'Bearer ' + aliceJwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'My YubiKey' }) })
    assert.equal(renameMissing.response.status, 404)
    const disabledSettings = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: 'Bearer ' + adminJwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ passkeys_enabled: false }) })
    assert.equal(disabledSettings.response.status, 200)
    const disabledPasskeys = await request('/auth/passkeys', { headers: { Authorization: 'Bearer ' + aliceJwt } })
    assert.equal(disabledPasskeys.response.status, 200)
    assert.deepEqual(disabledPasskeys.json, [])
    const disabledBeginPasskey = await request('/auth/passkeys/register/begin', { method: 'POST', headers: { Authorization: 'Bearer ' + aliceJwt } })
    assert.equal(disabledBeginPasskey.response.status, 400)
    const disabledDeletePasskey = await request('/auth/passkeys/1', { method: 'DELETE', headers: { Authorization: 'Bearer ' + aliceJwt } })
    assert.equal(disabledDeletePasskey.response.status, 404)
    const reenabledSettings = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: 'Bearer ' + adminJwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ passkeys_enabled: true }) })
    assert.equal(reenabledSettings.response.status, 200)
    const staleRegistration = await request('/auth/passkeys/register/finish', { method: 'POST', headers: { Authorization: 'Bearer ' + aliceJwt, 'Content-Type': 'application/json' }, body: JSON.stringify({ credential: { id: 'stale-credential' } }) })
    assert.equal(staleRegistration.response.status, 400)
    assert.equal(staleRegistration.json.detail, 'No passkey registration is pending')

    const aliceForm = new FormData(); aliceForm.append('file', new Blob(['alice file']), 'alice.txt')
    const aliceUpload = await request('/', { method: 'POST', headers: { Authorization: aliceLogin.json.paste_token }, body: aliceForm })
    assert.equal(aliceUpload.response.status, 200)

    const suspended = await request('/auth/admin/users/alice', { method: 'PATCH', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ suspended: true, suspension_reason: 'test' }) })
    assert.equal(suspended.response.status, 200)
    const suspendedLogin = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'secret123' }) })
    assert.equal(suspendedLogin.response.status, 403)
    const unsuspended = await request('/auth/admin/users/alice', { method: 'PATCH', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ suspended: false }) })
    assert.equal(unsuspended.response.status, 200)

    const changed = await request('/auth/password/change', { method: 'POST', headers: { Authorization: `Bearer ${aliceJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ old_password: 'secret123', new_password: 'newsecret123' }) })
    assert.equal(changed.response.status, 200)
    const revokedSession = await request('/auth/me', { headers: { Authorization: `Bearer ${aliceJwt}` } })
    assert.equal(revokedSession.response.status, 401)
    const newLogin = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'newsecret123' }) })
    assert.equal(newLogin.response.status, 200)
    const loggedOut = await request('/auth/logout-all-devices', { method: 'POST', headers: { Authorization: `Bearer ${newLogin.json.access_token}` } })
    assert.equal(loggedOut.response.status, 200)
    const loggedOutSession = await request('/auth/me', { headers: { Authorization: `Bearer ${newLogin.json.access_token}` } })
    assert.equal(loggedOutSession.response.status, 401)

    const urlForm = new FormData(); urlForm.append('url', 'https://example.com/resource')
    const urlUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: urlForm })
    assert.equal(urlUpload.response.status, 200)
    const urlRedirect = await request('/url', { headers: { Authorization: pasteToken } })
    assert.equal(urlRedirect.response.status, 302)
    assert.equal(urlRedirect.response.headers.get('location'), 'https://example.com/resource')

    const oneShotForm = new FormData(); oneShotForm.append('oneshot', new Blob(['one shot']), 'one-shot.txt')
    const oneShotUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: oneShotForm })
    assert.equal(oneShotUpload.response.status, 200)
    const firstRead = await request('/one-shot.txt?raw=1', { headers: { Authorization: pasteToken } })
    assert.equal(firstRead.response.status, 200)
    assert.equal(firstRead.text, 'one shot')
    const secondRead = await request('/one-shot.txt?raw=1', { headers: { Authorization: pasteToken } })
    assert.equal(secondRead.response.status, 404)

    const privateForm = new FormData(); privateForm.append('file', new Blob(['delete me']), 'delete-me.txt')
    const privateUpload = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: privateForm })
    assert.equal(privateUpload.response.status, 200)
    const privatePath = new URL(privateUpload.text.trim(), base).pathname
    assert.match(privatePath, /\/delete-me\/file\.txt$/)
    const deleted = await request(privatePath, { method: 'DELETE', headers: { Authorization: pasteToken } })
    assert.equal(deleted.response.status, 200)
    const missing = await request(`${privatePath}?raw=1`)
    assert.equal(missing.response.status, 404)
  })

  test('protects admin surfaces and keeps secrets out of settings responses', async () => {
    const unauthorized = await request('/auth/admin/dashboard')
    assert.equal(unauthorized.response.status, 401)
    assert.equal((await request('/version')).response.status, 401)
    assert.equal((await request('/list')).response.status, 401)
    const malformed = await request('/auth/me', { headers: { Authorization: 'Bearer malformed.jwt' } })
    assert.equal(malformed.response.status, 401)

    const secret = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ turnstile_secret_key: 'super-secret', turnstile_enabled: false }) })
    assert.equal(secret.response.status, 200)
    assert.equal(secret.json.turnstile_secret_key, undefined)
    assert.equal(secret.json.turnstile_secret_configured, 'true')
    const rawTurnstile = app.get(DatabaseService).get<{ value: string }>("SELECT value FROM admin_settings WHERE key='turnstile_secret_key'")?.value ?? ''
    assert.equal(isEncryptedSecret(rawTurnstile), true, 'turnstile_secret_key must be encrypted at rest in SQLite')
    assert.equal(rawTurnstile.includes('super-secret'), false)
    assert.equal(decryptSecret(app.get(DatabaseService).secretKey, rawTurnstile), 'super-secret')

    const invalidWebhook = await request('/auth/admin/webhooks', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:8080/hook', events: ['file.uploaded'] }) })
    assert.equal(invalidWebhook.response.status, 400)
    const webhook = await request('/auth/admin/webhooks', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/hook', events: ['file.uploaded'], secret: 'hook-secret', enabled: false }) })
    assert.equal(webhook.response.status, 200)
    const webhookId = webhook.json.id
    const webhookList = await request('/auth/admin/webhooks', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(webhookList.response.status, 200)
    assert.equal(webhookList.json.find((item: any) => item.id === webhookId).secret_configured, true)
    const webhookTest = await request(`/auth/admin/webhooks/${webhookId}/test`, { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(webhookTest.response.status, 200)
    const webhookUpdate = await request(`/auth/admin/webhooks/${webhookId}`, { method: 'PATCH', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ events: ['admin.settings.updated'], enabled: false }) })
    assert.equal(webhookUpdate.response.status, 200)
    const deliveries = await request('/auth/admin/webhooks/deliveries', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(deliveries.response.status, 200)
    const webhookDelete = await request(`/auth/admin/webhooks/${webhookId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(webhookDelete.response.status, 200)

    const traversal = await request('/auth/admin/uploads/content?path=../users.db', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.ok([400, 404].includes(traversal.response.status))

    const created = await request('/auth/admin/users', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'bob', password: 'secret123' }) })
    assert.equal(created.response.status, 200)
    const rotated = await request('/auth/admin/users/bob/token', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(rotated.response.status, 200)
    const bobForm = new FormData(); bobForm.append('file', new Blob(['admin flow']), 'admin-flow.txt')
    const bobUpload = await request('/', { method: 'POST', headers: { Authorization: rotated.json.upload_token }, body: bobForm })
    assert.equal(bobUpload.response.status, 200)
    const users = await request('/auth/admin/users', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(users.response.status, 200)
    const bobUploads = await request('/auth/admin/users/bob/uploads', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(bobUploads.response.status, 200)
    assert.equal(bobUploads.json.length, 1)
    const uploadRows = await request('/auth/admin/uploads', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(uploadRows.response.status, 200)
    const bobPath = bobUploads.json[0].path
    const uploadContent = await request(`/auth/admin/uploads/content?path=${encodeURIComponent(bobPath)}`, { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(uploadContent.response.status, 200)
    assert.equal(uploadContent.text, 'admin flow')
    const deletedUpload = await request(`/auth/admin/uploads?path=${encodeURIComponent(bobPath)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(deletedUpload.response.status, 200)
    const bulk = await request('/auth/admin/uploads/bulk-delete', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: 'PURGE UPLOADS', paths: ['does-not-exist.txt'] }) })
    assert.equal(bulk.response.status, 200)
    const purged = await request('/auth/admin/users/bob/purge', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: 'PURGE UPLOADS' }) })
    assert.equal(purged.response.status, 200)
    const expired = await request('/auth/admin/uploads/purge-expired', { method: 'POST', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: 'PURGE EXPIRED' }) })
    assert.equal(expired.response.status, 200)
    const deletedUser = await request('/auth/admin/users/bob', { method: 'DELETE', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ confirmation: 'DELETE USER' }) })
    assert.equal(deletedUser.response.status, 200)
    const audit = await request('/auth/admin/audit', { headers: { Authorization: `Bearer ${adminJwt}` } })
    assert.equal(audit.response.status, 200)
  })
  test('persists and validates branding accent/logo settings', async () => {
    const bearer = 'Bearer ' + adminJwt
    const jwtHeader = { Authorization: bearer, 'Content-Type': 'application/json' }
    const tiny = 'data:image/png;base64,' + Buffer.from('logo-bytes').toString('base64')

    const saved = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ accent_color: '#4ade80', logo_type: 'preset', logo_preset: 'zap', branding_logo: tiny }) })
    assert.equal(saved.response.status, 200)
    assert.equal(saved.json.accent_color, '#4ade80')
    assert.equal(saved.json.logo_type, 'preset')
    assert.equal(saved.json.logo_preset, 'zap')
    assert.equal('branding_logo' in saved.json, false)
    assert.match(saved.json.branding_logo_url ?? '', /^\/auth\/admin\/branding-logo\?v=/)

    const pub = await request('/auth/admin/public-settings')
    assert.equal(pub.response.status, 200)
    assert.equal(pub.json.accent_color, '#4ade80')
    assert.equal(pub.json.logo_type, 'preset')
    assert.equal(pub.json.logo_preset, 'zap')
    assert.equal('branding_logo' in pub.json, false)
    assert.equal(pub.json.branding_logo_url, saved.json.branding_logo_url)

    const logoRes = await fetch(base + pub.json.branding_logo_url, { headers: { Connection: 'close' } })
    assert.equal(logoRes.status, 200)
    assert.equal(logoRes.headers.get('content-type'), 'image/png')
    assert.equal(logoRes.headers.get('content-security-policy'), "default-src 'none'; sandbox")
    assert.match(logoRes.headers.get('cache-control') ?? '', /immutable/)
    const logoEtag = logoRes.headers.get('etag') ?? ''
    assert.ok(logoEtag)
    assert.deepEqual(Buffer.from(await logoRes.arrayBuffer()), Buffer.from('logo-bytes'))
    const logo304 = await fetch(base + pub.json.branding_logo_url, { headers: { 'If-None-Match': logoEtag, Connection: 'close' } })
    assert.equal(logo304.status, 304)
    // The resolved branding must be exposed as headers for server-side SPA injection.
    assert.equal(pub.response.headers.get('x-branding-title'), 'yaemipaste')
    assert.equal(pub.response.headers.get('x-branding-accent'), '#4ade80')

    // The globally-configured accent color should drive the embed's theme-color tag
    // so services like Discord color the embed bar to match the site branding.
    const accentForm = new FormData()
    accentForm.append('file', new Blob(['accent color image']), 'accent.png')
    const accentUpload = await request('/', { method: 'POST', body: accentForm })
    assert.equal(accentUpload.response.status, 200)
    const accentEmbed = await request('/file/accent/preview', { headers: { Accept: '*/*', 'X-Preview-Embed': '1' } })
    assert.equal(accentEmbed.response.status, 200)
    assert.match(accentEmbed.text, /name="theme-color" content="#4ade80"/)

    const badAccent = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ accent_color: 'not-a-color' }) })
    assert.equal(badAccent.response.status, 400)
    const badType = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ logo_type: 'nonsense' }) })
    assert.equal(badType.response.status, 400)
    const badPreset = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ logo_preset: 'UPPER bad!' }) })
    assert.equal(badPreset.response.status, 400)
    const nonImage = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ branding_logo: 'data:text/plain;base64,' + Buffer.from('x').toString('base64') }) })
    assert.equal(nonImage.response.status, 400)
    const tooBig = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ branding_logo: 'data:image/png;base64,' + 'A'.repeat(1_500_001) }) })
    assert.equal(tooBig.response.status, 400)

    const reset = await request('/auth/admin/settings', { method: 'PUT', headers: jwtHeader, body: JSON.stringify({ accent_color: '', logo_type: '', logo_preset: '', branding_logo: '' }) })
    assert.equal(reset.response.status, 200)
  })
  test('pins are stored and read back per user', async () => {
    const auth = { Authorization: pasteToken }
    const initial = await request('/pins', { headers: auth })
    assert.equal(initial.response.status, 200)
    assert.deepEqual(initial.json.pins, [])
    const saved = await request('/pins', { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ pins: ['hello.txt', 'clip.mp4'] }) })
    assert.equal(saved.response.status, 200)
    assert.deepEqual(saved.json.pins, ['hello.txt', 'clip.mp4'])
    const read = await request('/pins', { headers: auth })
    assert.deepEqual(read.json.pins, ['hello.txt', 'clip.mp4'])
    const cleared = await request('/pins', { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ pins: [] }) })
    assert.deepEqual(cleared.json.pins, [])
    const unauth = await request('/pins')
    assert.equal(unauth.response.status, 401)
  })
})

describe('outbound address policy', { concurrency: false }, () => {
  test('permits only globally routable unicast addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(blockedAddress(address), false, address)
    for (const address of [
      '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.0.0.1',
      '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1',
      '::', '::1', '::ffff:192.168.1.1', 'fc00::1', 'fe80::1', 'ff02::1', '2001::1', '2001:db8::1', '2001:2::1', '2002::1', '3fff::1',
    ]) assert.equal(blockedAddress(address), true, address)
  })
})

describe('NestJS API security boundaries', { concurrency: false }, () => {
  test('rejects chunked multipart bodies beyond the configured maximum', async () => {
    const originalMaximum = config.value.maxContentLength
    config.value.maxContentLength = 192
    try {
      const upload = chunkedMultipartUpload('chunked-limit')
      upload.write('x'.repeat(256))
      upload.end()
      const rejected = await upload.response
      assert.equal(rejected.status, 413)
      assert.deepEqual(JSON.parse(rejected.body), { code: 'payload_too_large', detail: 'payload too large' })
    } finally {
      config.value.maxContentLength = originalMaximum
    }
  })

  test('limits concurrent chunked uploads per client and releases their leases', async () => {
    const clientHeaders = { 'X-Forwarded-For': '198.51.100.25' }
    const heldRequestIds = new Set(Array.from({ length: 4 }, (_, index) => `held-${index}`))
    const server = app.getHttpServer()
    let resolveHeldRequests: () => void
    const heldRequestsReceived = new Promise<void>(resolve => { resolveHeldRequests = resolve })
    const observeHeldRequest = (incoming: import('node:http').IncomingMessage) => {
      const requestId = incoming.headers['x-test-held-upload']
      if (typeof requestId !== 'string' || !heldRequestIds.delete(requestId)) return
      if (!heldRequestIds.size) {
        server.off('request', observeHeldRequest)
        resolveHeldRequests!()
      }
    }
    server.prependListener('request', observeHeldRequest)
    const held = Array.from({ length: 4 }, (_, index) => {
      const requestId = `held-${index}`
      return chunkedMultipartUpload(requestId, { ...clientHeaders, 'X-Test-Held-Upload': requestId })
    })
    try {
      // Express processes its request listener synchronously after this observer,
      // so this confirms all four leases have been acquired before probing.
      await heldRequestsReceived
      const form = new FormData()
      form.append('file', new Blob(['probe']), 'probe.txt')
      const rejected = await request('/', { method: 'POST', headers: clientHeaders, body: form })
      assert.equal(rejected.response.status, 429)
      assert.deepEqual(rejected.json, { code: 'rate_limited', detail: 'too many concurrent uploads' })
    } finally {
      server.off('request', observeHeldRequest)
      held.forEach(upload => {
        upload.write('held upload')
        upload.end()
      })
    }

    for (const upload of held) assert.equal((await upload.response).status, 200)
    const form = new FormData()
    form.append('file', new Blob(['released']), 'released.txt')
    const released = await request('/', { method: 'POST', headers: clientHeaders, body: form })
    assert.equal(released.response.status, 200)
  })

  test('rejects unauthorized upload after access is switched to private', async () => {
    const jwt = adminJwt
    const updated = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ upload_access_mode: 'private' }) })
    assert.equal(updated.response.status, 200)
    const form = new FormData(); form.append('file', new Blob(['nope']), 'private.txt')
    const upload = await request('/', { method: 'POST', body: form })
    assert.equal(upload.response.status, 401)
  })

  test('blocks traversal and private remote-upload targets', async () => {
    const traversal = await request('/%2e%2e%2fetc%2fpasswd?raw=1')
    assert.ok([400, 404].includes(traversal.response.status))
    const publicSettings = await request('/auth/admin/settings', { method: 'PUT', headers: { Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ upload_access_mode: 'public' }) })
    assert.equal(publicSettings.response.status, 200)
    const form = new FormData(); form.append('remote', 'http://127.0.0.1:9/private.txt')
    const remote = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: form })
    assert.equal(remote.response.status, 403)
  })

  test('does not reflect an unapproved CORS origin', async () => {
    const response = await request('/auth/admin/public-settings', { headers: { Origin: 'https://evil.example' } })
    assert.equal(response.response.headers.get('access-control-allow-origin'), null)
  })
})

describe('large file handling', { concurrency: false }, () => {
  const uploads = join(root, 'uploads')
  const tempDir = join(uploads, '.rptmp')
  const tempFiles = () => readdirSync(tempDir)
  const authHeader = () => ({ Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' })
  const openFiles = (needle: string) => readdirSync('/proc/self/fd').filter(fd => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).includes(needle) } catch { return false }
  })
  const originalLimits = { maxContentLength: config.value.maxContentLength, maxUploadDirSize: config.value.maxUploadDirSize }

  async function waitFor(check: () => boolean, label: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail(`timed out waiting for ${label}`)
  }

  async function uploadParts(parts: Array<[string, string, string]>, headers: Record<string, string> = {}) {
    const form = new FormData()
    for (const [field, content, name] of parts) form.append(field, new Blob([content]), name)
    return request('/', { method: 'POST', headers, body: form })
  }

  /** POST a multipart body of a known length without buffering it, returning the live request. */
  function streamUpload(name: string, bytes: number, tail: Buffer, onResponse: (response: IncomingMessage) => void, headers: Record<string, string> = {}, stopAfter = Infinity): ClientRequest {
    const boundary = `----yaemipaste-large-${name}`
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`)
    const foot = Buffer.from(`\r\n--${boundary}--\r\n`)
    const upload = httpRequest(base, {
      method: 'POST',
      headers: { Connection: 'close', 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': String(head.length + bytes + foot.length), ...headers },
    }, onResponse)
    upload.on('error', () => undefined)
    // A write that loses the race with an early rejection fails before the client reads
    // the response, so tests of early rejections must have stopped writing by then.
    if (stopAfter === 0) {
      upload.flushHeaders()
      return upload
    }
    const zeros = Buffer.alloc(1024 * 1024)
    let left = bytes - tail.length
    let sent = 0
    const pump = () => {
      while (left > 0 && sent < stopAfter && !upload.destroyed) {
        const chunk = zeros.subarray(0, Math.min(left, stopAfter - sent, zeros.length))
        left -= chunk.length
        sent += chunk.length
        if (!upload.write(chunk)) return void upload.once('drain', pump)
      }
      if (left === 0 && !upload.destroyed) upload.end(Buffer.concat([tail, foot]))
    }
    upload.write(head)
    pump()
    return upload
  }

  async function responseOf(upload: (done: (response: IncomingMessage) => void) => ClientRequest) {
    const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
      upload(resolve).once('close', () => reject(new Error('connection closed without a response')))
    })
    let body = ''
    for await (const chunk of incoming) body += chunk
    return { status: incoming.statusCode, body }
  }

  before(() => {
    config.value.maxContentLength = undefined
    config.value.maxUploadDirSize = undefined
  })

  after(() => Object.assign(config.value, originalLimits))

  test('round-trips a file over 2 GiB and serves its tail by offset', async () => {
    const size = 2 ** 31 + 1024 * 1024
    const tail = Buffer.from('end-of-large-file')
    const expected = createHash('sha256')
    const block = Buffer.alloc(1024 * 1024)
    for (let left = size - tail.length; left > 0; left -= block.length) expected.update(left >= block.length ? block : block.subarray(0, left))
    expected.update(tail)
    const uploaded = await responseOf(done => streamUpload('huge.bin', size, tail, done))
    assert.equal(uploaded.status, 200, uploaded.body)
    assert.deepEqual(tempFiles(), [])

    const hash = createHash('sha256')
    const { received, status } = await new Promise<{ received: number; status?: number }>((resolve, reject) => {
      httpRequest(`${base}/huge.bin?download=1`, { headers: { Connection: 'close' } }, incoming => {
        let total = 0
        incoming.on('data', (chunk: Buffer) => { total += chunk.length; hash.update(chunk) })
        incoming.on('end', () => resolve({ received: total, status: incoming.statusCode }))
        incoming.on('error', reject)
      }).on('error', reject).end()
    })
    assert.equal(status, 200)
    assert.equal(received, size)
    assert.equal(hash.digest('hex'), expected.digest('hex'))

    const end = await request('/huge.bin?download=1', { headers: { Range: `bytes=${size - tail.length}-` } })
    assert.equal(end.response.status, 206)
    assert.equal(end.response.headers.get('content-range'), `bytes ${size - tail.length}-${size - 1}/${size}`)
    assert.equal(end.text, tail.toString())
    rmSync(join(uploads, 'huge.bin'))
  })

  test('honours Range on raw and download responses and ignores malformed ranges', async () => {
    assert.equal((await uploadParts([['file', '0123456789', 'ranges.bin']])).response.status, 200)
    for (const path of ['/ranges.bin?raw=1', '/ranges.bin?download=1']) {
      const partial = await request(path, { headers: { Range: 'bytes=2-5' } })
      assert.equal(partial.response.status, 206)
      assert.equal(partial.response.headers.get('content-range'), 'bytes 2-5/10')
      assert.equal(partial.response.headers.get('content-length'), '4')
      assert.equal(partial.text, '2345')
      const clamped = await request(path, { headers: { Range: 'bytes=8-999999999999999999999' } })
      assert.equal(clamped.response.status, 206)
      assert.equal(clamped.text, '89')
      assert.equal((await request(path, { headers: { Range: 'bytes=-3' } })).text, '789')
      assert.equal((await request(path, { headers: { Range: 'BYTES=9-' } })).text, '9')
      for (const unsatisfiable of ['bytes=-0', 'bytes=10-', 'bytes=999-1000']) {
        const rejected = await request(path, { headers: { Range: unsatisfiable } })
        assert.equal(rejected.response.status, 416, unsatisfiable)
        assert.equal(rejected.response.headers.get('content-range'), 'bytes */10')
      }
      for (const ignored of ['bytes=-', 'bytes=5-3', 'bytes=abc', 'bytes=0-1,3-4', 'items=0-1']) {
        const full = await request(path, { headers: { Range: ignored } })
        assert.equal(full.response.status, 200, ignored)
        assert.equal(full.text, '0123456789')
      }
    }
    const etag = (await request('/ranges.bin?raw=1')).response.headers.get('etag') ?? ''
    assert.match(etag, /^"[0-9a-f]+-[0-9a-f]+"$/)
    assert.equal((await request('/ranges.bin?raw=1', { headers: { Range: 'bytes=0-1', 'If-Range': etag } })).response.status, 206)
    assert.equal((await request('/ranges.bin?raw=1', { headers: { Range: 'bytes=0-1', 'If-Range': '"stale"' } })).response.status, 200)
  })

  test('answers HEAD from metadata and never consumes one-shot entries', async () => {
    assert.equal((await uploadParts([['oneshot', 'head body', 'head-shot.txt']], { Authorization: pasteToken })).response.status, 200)
    for (let attempt = 0; attempt < 2; attempt++) {
      const head = await request('/head-shot.txt?download=1', { method: 'HEAD', headers: { Authorization: pasteToken } })
      assert.equal(head.response.status, 200)
      assert.equal(head.response.headers.get('content-length'), '9')
      assert.equal(head.response.headers.get('accept-ranges'), 'bytes')
      assert.equal(head.text, '')
    }
    assert.equal((await request('/head-shot.txt?raw=1', { headers: { Authorization: pasteToken } })).text, 'head body')
    assert.equal((await request('/head-shot.txt?raw=1', { headers: { Authorization: pasteToken } })).response.status, 404)

    const form = new FormData(); form.append('oneshot_url', 'https://example.com/once')
    assert.equal((await request('/', { method: 'POST', headers: { Authorization: pasteToken, Filename: 'head-link' }, body: form })).response.status, 200)
    assert.equal((await request('/head-link', { method: 'HEAD', headers: { Authorization: pasteToken } })).response.status, 302)
    assert.equal((await request('/head-link', { headers: { Authorization: pasteToken } })).response.status, 302)
    assert.equal((await request('/head-link', { headers: { Authorization: pasteToken } })).response.status, 404)
  })

  test('consumes a one-shot file only once its last byte is delivered', async () => {
    const size = 64 * 1024 * 1024
    const auth = { Authorization: pasteToken }
    const form = new FormData()
    form.append('oneshot', new Blob([Buffer.alloc(size)]), 'partial-shot.bin')
    assert.equal((await request('/', { method: 'POST', headers: auth, body: form })).response.status, 200)

    const sniff = await request('/partial-shot.bin?raw=1', { headers: { ...auth, Range: 'bytes=0-15' } })
    assert.equal(sniff.response.status, 206)
    assert.equal(sniff.text.length, 16)

    await new Promise<void>((resolve, reject) => {
      const download = httpRequest(`${base}/partial-shot.bin?download=1`, { headers: { ...auth, Connection: 'close' } }, incoming => {
        incoming.once('data', () => { download.destroy(); resolve() })
      })
      download.on('error', () => undefined)
      download.on('close', () => resolve())
      download.once('timeout', reject)
      download.end()
    })
    await waitFor(() => openFiles('partial-shot.bin').length === 0, 'the read stream to close')
    assert.equal((await request('/partial-shot.bin?raw=1', { headers: { ...auth, Range: 'bytes=0-0' } })).response.status, 206)

    const complete = await request('/partial-shot.bin?download=1', { headers: auth })
    assert.equal(complete.response.status, 200)
    assert.equal(complete.text.length, size)
    await waitFor(() => !readdirSync(join(uploads, Buffer.from(pasteToken).toString('base64url'), 'oneshot')).includes('partial-shot.bin'), 'the one-shot to be consumed')
    assert.equal((await request('/partial-shot.bin?raw=1', { headers: auth })).response.status, 404)
  })

  test('restores a one-shot file when its last chunk is never delivered', async () => {
    const auth = { Authorization: pasteToken }
    const storage = app.get(StorageService)
    assert.equal((await uploadParts([['oneshot', 'never arrives', 'lost-shot.txt']], auth)).response.status, 200)
    const consume = storage.renameForOneshot
    storage.renameForOneshot = located => {
      consume.call(storage, located)
      app.getHttpServer().closeAllConnections()
    }
    try {
      await assert.rejects(request('/lost-shot.txt?raw=1', { headers: auth }))
    } finally { storage.renameForOneshot = consume }
    await waitFor(() => readdirSync(join(uploads, Buffer.from(pasteToken).toString('base64url'), 'oneshot')).includes('lost-shot.txt'), 'the one-shot to be restored')
    assert.equal((await request('/lost-shot.txt?raw=1', { headers: auth })).text, 'never arrives')
    assert.equal((await request('/lost-shot.txt?raw=1', { headers: auth })).response.status, 404)
  })

  test('removes temp files after success, rejection, and multi-file failures', async () => {
    assert.equal((await uploadParts([['file', 'kept', 'temp-ok.txt']])).response.status, 200)
    assert.deepEqual(tempFiles(), [])
    assert.equal((await uploadParts([['file', '', 'temp-empty.txt']])).response.status, 400)
    assert.deepEqual(tempFiles(), [])
    const failed = await uploadParts([['file', 'first', 'temp-first.txt'], ['file', 'clash', 'temp-ok.txt'], ['file', 'third', 'temp-third.txt'], ['file', 'fourth', 'temp-fourth.txt']])
    assert.equal(failed.response.status, 409)
    assert.deepEqual(tempFiles(), [])
    assert.equal((await uploadParts(Array.from({ length: 5 }, (_, index) => ['file', 'x', `temp-many-${index}.txt`] as [string, string, string]))).response.status, 400)
    assert.deepEqual(tempFiles(), [])
    const blacklist = config.value.mimeBlacklist
    config.value.mimeBlacklist = ['image/png']
    try {
      assert.equal((await uploadParts([['file', 'x', 'temp-blocked.png']])).response.status, 415)
      assert.deepEqual(tempFiles(), [])
    } finally { config.value.mimeBlacklist = blacklist }
  })

  test('removes the temp file and its descriptor when a client aborts mid-upload', async () => {
    const upload = streamUpload('aborted.bin', 256 * 1024 * 1024, Buffer.from('x'), () => assert.fail('aborted upload got a response'), {}, 8 * 1024 * 1024)
    await waitFor(() => tempFiles().length === 1 && openFiles('.rptmp').length === 1, 'the temp file to appear')
    upload.destroy()
    await waitFor(() => tempFiles().length === 0 && openFiles('.rptmp').length === 0, 'the temp file to be removed')
    assert.equal((await request('/aborted.bin?raw=1')).response.status, 404)
  })

  test('rejects an unauthenticated upload before writing anything', async () => {
    assert.equal((await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ upload_access_mode: 'private' }) })).response.status, 200)
    try {
      let spooled = false
      const watcher = setInterval(() => { spooled ||= tempFiles().length > 0 }, 1)
      const rejected = await responseOf(done => streamUpload('anonymous.bin', 1024 * 1024 * 1024, Buffer.from('x'), done, {}, 0))
      clearInterval(watcher)
      assert.equal(rejected.status, 401)
      assert.equal(spooled, false)
      assert.deepEqual(tempFiles(), [])
      assert.equal(readdirSync(uploads).includes('anonymous.bin'), false)
      const accepted = await uploadParts([['file', 'token upload', 'with-token.txt']], { Authorization: pasteToken })
      assert.equal(accepted.response.status, 200)
    } finally {
      await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ upload_access_mode: 'public' }) })
    }
  })

  test('answers an over-limit upload at once, with CORS headers and one response', async () => {
    await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ file_size_limit_bytes: 1024, file_size_limit_unlimited: false }) })
    const finished: number[] = []
    const countFinish = (_incoming: IncomingMessage, outgoing: import('node:http').ServerResponse) => { if (outgoing.req.method === 'POST') outgoing.once('finish', () => finished.push(outgoing.statusCode)) }
    app.getHttpServer().prependListener('request', countFinish)
    try {
      // The client stops after 2 KiB of a declared 16 MiB, so a server that drained the body would never answer.
      let upload!: ClientRequest
      const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
        upload = streamUpload('over-limit.bin', 16 * 1024 * 1024, Buffer.from('x'), resolve, { Connection: 'keep-alive', Origin: 'https://allowed.example' }, 2048)
        upload.once('close', () => reject(new Error('connection closed without a response')))
      })
      assert.equal(incoming.statusCode, 413)
      assert.equal(incoming.headers.connection, 'close')
      assert.equal(incoming.headers['access-control-allow-origin'], 'https://allowed.example')
      let body = ''
      for await (const chunk of incoming) body += chunk
      assert.equal(JSON.parse(body).detail, 'file exceeds the configured file size limit')
      await waitFor(() => upload.destroyed && tempFiles().length === 0 && openFiles('.rptmp').length === 0, 'the connection and temp file to go')
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(finished, [413])
    } finally {
      app.getHttpServer().off('request', countFinish)
      await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ file_size_limit_bytes: 0, file_size_limit_unlimited: true }) })
    }
  })

  test('rejects by Content-Length before reading a body that cannot fit', async () => {
    await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ file_size_limit_bytes: 1024 * 1024, file_size_limit_unlimited: false }) })
    try {
      const declared = String(7 * 1024 * 1024 * 1024)
      const rejected = await responseOf(done => streamUpload('huge-declared.bin', 1024 * 1024, Buffer.from('x'), done, { 'Content-Length': declared }, 0))
      assert.equal(rejected.status, 413, rejected.body)
      assert.deepEqual(tempFiles(), [])
      // Two files of one MiB declare more than the limit but each is allowed.
      const allowed = await uploadParts([['file', 'x'.repeat(1024 * 1024), 'within-a.txt'], ['file', 'y'.repeat(1024 * 1024), 'within-b.txt']])
      assert.equal(allowed.response.status, 200, allowed.text)
    } finally {
      await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ file_size_limit_bytes: 0, file_size_limit_unlimited: true }) })
    }
  })

  test('rejects early against the remaining quota and keeps the exact check in store', async () => {
    const used = (await request('/auth/admin/dashboard', { headers: authHeader() })).json.total_disk_usage_bytes as number
    config.value.maxUploadDirSize = used + 1024 * 1024
    try {
      const rejected = await responseOf(done => streamUpload('over-quota.bin', 1024 * 1024, Buffer.from('x'), done, { 'Content-Length': String(1024 * 1024 * 1024) }, 0))
      assert.equal(rejected.status, 507, rejected.body)
      assert.deepEqual(tempFiles(), [])
      assert.equal((await uploadParts([['file', 'x'.repeat(2 * 1024 * 1024), 'quota-store.txt']])).response.status, 507)
      assert.deepEqual(tempFiles(), [])
    } finally { config.value.maxUploadDirSize = undefined }
  })

  test('maps a full disk while spooling to 507 without waiting for the body', async () => {
    const original = fs.createWriteStream
    fs.createWriteStream = ((path: string, options: any) => original(String(path).startsWith(tempDir) ? '/dev/full' : path, { ...options, flags: 'w' })) as typeof fs.createWriteStream
    syncBuiltinESMExports()
    try {
      const rejected = await responseOf(done => streamUpload('disk-full.bin', 512 * 1024 * 1024, Buffer.from('x'), done, {}, 2048))
      assert.equal(rejected.status, 507, rejected.body)
      assert.equal(JSON.parse(rejected.body).detail, 'insufficient storage')
    } finally {
      fs.createWriteStream = original
      syncBuiltinESMExports()
    }
  })

  test('counts multipart variants that Multer accepts against the per-client limit', async () => {
    const clientHeaders = { 'X-Forwarded-For': '198.51.100.26' }
    const boundary = 'loose'
    const held = Array.from({ length: 4 }, () => {
      const upload = httpRequest(base, { method: 'POST', headers: { ...clientHeaders, Connection: 'close', 'Content-Type': `multipart/form-data ; boundary=${boundary}` } })
      upload.on('error', () => undefined)
      upload.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="held.txt"\r\n\r\nheld`)
      return upload
    })
    try {
      await waitFor(() => tempFiles().length === 4, 'the held uploads to start')
      const form = new FormData(); form.append('file', new Blob(['probe']), 'loose-probe.txt')
      assert.equal((await request('/', { method: 'POST', headers: clientHeaders, body: form })).response.status, 429)
    } finally { held.forEach(upload => upload.destroy()) }
    await waitFor(() => tempFiles().length === 0, 'the held uploads to clear')
  })

  test('closes the connection on a 429 and leaves it readable cross-origin', async () => {
    const clientHeaders = { 'X-Forwarded-For': '198.51.100.28' }
    const held = Array.from({ length: 4 }, (_, index) => streamUpload(`busy-${index}.bin`, 64 * 1024 * 1024, Buffer.from('x'), () => undefined, clientHeaders, 2048))
    try {
      await waitFor(() => tempFiles().length === 4, 'the held uploads to start')
      // The body is declared but never sent, so a server waiting for it would not answer.
      let probe!: ClientRequest
      const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
        probe = streamUpload('busy-probe.bin', 1024 * 1024 * 1024, Buffer.from('x'), resolve, { ...clientHeaders, Connection: 'keep-alive', Origin: 'https://allowed.example' }, 0)
        probe.once('close', () => reject(new Error('connection closed without a response')))
      })
      assert.equal(incoming.statusCode, 429)
      assert.equal(incoming.headers.connection, 'close')
      assert.equal(incoming.headers['access-control-allow-origin'], 'https://allowed.example')
      let body = ''
      for await (const chunk of incoming) body += chunk
      assert.deepEqual(JSON.parse(body), { code: 'rate_limited', detail: 'too many concurrent uploads' })
      await waitFor(() => probe.destroyed, 'the rejected connection to close')
    } finally { held.forEach(upload => upload.destroy()) }
    await waitFor(() => tempFiles().length === 0, 'the held uploads to clear')
  })

  test('drops an idle upload, freeing its temp file and per-client slot', async () => {
    const server = app.getHttpServer()
    const clientHeaders = { 'X-Forwarded-For': '198.51.100.27' }
    server.timeout = 300
    try {
      const stalled = Array.from({ length: 4 }, (_, index) => streamUpload(`stalled-${index}.bin`, 64 * 1024 * 1024, Buffer.from('x'), () => assert.fail('stalled upload got a response'), clientHeaders, 2 * 1024 * 1024))
      await waitFor(() => tempFiles().length === 4, 'the stalled uploads to spool')
      await waitFor(() => tempFiles().length === 0 && openFiles('.rptmp').length === 0, 'the idle timeout to clear them')
      assert.equal(stalled.every(upload => upload.destroyed || upload.socket?.destroyed !== false), true)
      assert.equal((await uploadParts([['file', 'slot released', 'after-stall.txt']], clientHeaders)).response.status, 200)
    } finally { server.timeout = 0 }
  })

  test('keeps an active upload past the idle timeout and a silent handler alive', async () => {
    const server = app.getHttpServer()
    const storage = app.get(StorageService)
    const store = storage.store
    server.timeout = 300
    try {
      // Each gap is well under the timeout; the whole upload is well over it.
      const trickled = await new Promise<number | undefined>((resolve, reject) => {
        const boundary = 'trickle'
        const upload = httpRequest(base, { method: 'POST', headers: { Connection: 'close', 'Content-Type': `multipart/form-data; boundary=${boundary}` } }, incoming => { incoming.resume(); resolve(incoming.statusCode) })
        upload.on('error', reject)
        upload.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="trickled.txt"\r\n\r\n`)
        let sent = 0
        const timer = setInterval(() => {
          if (++sent < 10) return void upload.write('x')
          clearInterval(timer)
          upload.end(`\r\n--${boundary}--\r\n`)
        }, 100)
      })
      assert.equal(trickled, 200)

      storage.store = async function (this: unknown, ...args: Parameters<typeof store>) {
        await new Promise(resolve => setTimeout(resolve, 800))
        return store.apply(storage, args)
      } as typeof store
      assert.equal((await uploadParts([['file', 'slow handler', 'silent-handler.txt']])).response.status, 200)
    } finally {
      storage.store = store
      server.timeout = 0
    }
  })

  test('counts neither temp files nor the upload itself twice against the quota', async () => {
    const used = (await request('/auth/admin/dashboard', { headers: authHeader() })).json.total_disk_usage_bytes as number
    writeFileSync(join(tempDir, 'in-flight'), Buffer.alloc(1024 * 1024))
    config.value.maxUploadDirSize = used + 512 * 1024
    try {
      assert.equal((await uploadParts([['file', 'fits', 'quota-fits.txt']])).response.status, 200)
    } finally {
      config.value.maxUploadDirSize = undefined
      rmSync(join(tempDir, 'in-flight'))
    }
  })

  test('keeps the temp directory out of every listing and admin path', async () => {
    writeFileSync(join(tempDir, 'hidden.txt'), 'secret')
    try {
      assert.equal((await request('/hidden.txt?raw=1')).response.status, 404)
      assert.equal((await request('/resolve/hidden')).response.status, 404)
      const rows = await request('/auth/admin/uploads', { headers: authHeader() })
      assert.equal(rows.json.some((row: any) => row.path.includes('.rptmp')), false)
      assert.equal((await request('/auth/admin/uploads/content?path=.rptmp/hidden.txt', { headers: authHeader() })).response.status, 400)
      assert.equal((await request('/auth/admin/uploads?path=.rptmp/hidden.txt', { method: 'DELETE', headers: authHeader() })).response.status, 400)
    } finally { rmSync(join(tempDir, 'hidden.txt')) }
  })

  test('refuses dot paths on the admin content route and avoids creating legacy sidecar files', async () => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ uploader: 'dot-owner' }))
    form.append('file', new Blob(['sidecar']), 'dot-source.txt')
    assert.equal((await request('/', { method: 'POST', body: form })).response.status, 200)
    assert.equal(existsSync(join(uploads, '.rpmeta')), false)
    assert.equal((await request('/pins', { method: 'PUT', headers: { Authorization: pasteToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ pins: ['x'] }) })).response.status, 200)
    const tokenDirectory = Buffer.from(pasteToken).toString('base64url')
    assert.equal(existsSync(join(uploads, tokenDirectory, '.pins.json')), false)
    fs.mkdirSync(join(uploads, '.rpmeta'), { recursive: true })
    writeFileSync(join(uploads, '.rpmeta', 'dot-source.txt.json'), '{}')
    try {
      for (const path of ['.rpmeta/dot-source.txt.json', `${tokenDirectory}/.pins.json`, `${tokenDirectory}/.rpmeta/none.json`]) {
        assert.equal((await request(`/auth/admin/uploads/content?path=${encodeURIComponent(path)}`, { headers: authHeader() })).response.status, 404, path)
      }
      assert.equal((await request('/auth/admin/uploads/content?path=dot-source.txt', { headers: authHeader() })).response.status, 200)
      assert.equal((await request('/auth/admin/uploads/content?path=../users.db', { headers: authHeader() })).response.status, 400)
    } finally {
      rmSync(join(uploads, '.rpmeta'), { recursive: true, force: true })
    }
  })

  test('clears temp leftovers at startup', () => {
    writeFileSync(join(tempDir, 'leftover'), 'stale')
    new StorageService(config, app.get(AuthService), app.get(SettingsService), app.get(DatabaseService)).onModuleDestroy()
    assert.deepEqual(tempFiles(), [])
  })

  test('serves non-Latin-1 names with an ASCII fallback and RFC 5987 form', async () => {
    const form = new FormData()
    form.append('meta', JSON.stringify({ keepFileName: true, originalName: '報告書 "final" 100%.txt' }))
    form.append('file', new Blob(['unicode name']), 'unicode-name.txt')
    assert.equal((await request('/', { method: 'POST', body: form })).response.status, 200)
    for (const [path, type] of [['/unicode-name.txt?download=1', 'attachment'], ['/unicode-name.txt?raw=1', 'inline']]) {
      const served = await request(path)
      assert.equal(served.response.status, 200)
      assert.equal(served.text, 'unicode name')
      const header = served.response.headers.get('content-disposition') ?? ''
      assert.equal(header, `${type}; filename="___ final 100_.txt"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8%20final%20100%25.txt`)
      assert.match(header, /^[\x20-\x7e]+$/)
    }
  })

  test('skips unequal sizes and hashes large stored files without reading them whole', async () => {
    const storage = app.get(StorageService)
    const dbService = app.get(DatabaseService)
    const metadata = { keep_file_name: false, original_name: '', uploader: '', source: '' }
    const sparse = join(uploads, 'sparse-stored.bin')
    closeSync(openSync(sparse, 'w'))
    truncateSync(sparse, 2 ** 31)
    dbService.run(
      `INSERT INTO uploads (user_id, owner_scope, file_name, storage_key, kind, size_bytes, mime_type, created_at)
       VALUES (NULL, 'anon', 'sparse-stored.bin', 'sparse-stored.bin', 'file', ?, 'application/octet-stream', ?)`,
      [2 ** 31, Date.now()],
    )
    const incoming = join(tempDir, 'sparse-incoming')
    closeSync(openSync(incoming, 'w'))
    truncateSync(incoming, 2 ** 31)
    config.value.duplicateFiles = false
    try {
      const small = await storage.store('remote', Buffer.from('not a duplicate'), 'dedupe-small.txt', undefined, undefined, metadata)
      assert.equal(small.fileName, 'dedupe-small.txt')
      const duplicate = await storage.store('remote', { path: incoming }, 'sparse-copy.bin', undefined, undefined, metadata)
      assert.equal(duplicate.fileName, 'sparse-stored.bin')
      assert.equal(duplicate.size, 2 ** 31)
    } finally {
      config.value.duplicateFiles = true
      dbService.run("DELETE FROM uploads WHERE storage_key = 'sparse-stored.bin'")
      rmSync(sparse)
      rmSync(incoming)
    }
  })

  test('caps link values before they can be read into memory', async () => {
    const oversized = 'https://example.com/'.padEnd(64 * 1024 + 1, 'x')
    for (const field of ['url', 'oneshot_url', 'remote']) {
      const form = new FormData()
      form.append(field, new Blob([oversized]), 'link')
      const rejected = await request('/', { method: 'POST', headers: { Authorization: pasteToken, Filename: `big-${field}` }, body: form })
      assert.equal(rejected.response.status, 413, field)
      assert.deepEqual(tempFiles(), [])
    }
    const form = new FormData(); form.append('url', 'https://example.com/normal-link')
    assert.equal((await request('/', { method: 'POST', headers: { Authorization: pasteToken, Filename: 'normal-link' }, body: form })).response.status, 200)
    assert.equal((await request('/normal-link', { headers: { Authorization: pasteToken } })).response.headers.get('location'), 'https://example.com/normal-link')
  })

  test('streams remote bodies to disk and stops at the limit', async () => {
    const remote = createServer((incoming, outgoing) => {
      if (incoming.url === '/declared') return outgoing.writeHead(200, { 'Content-Length': '2048' }).end(Buffer.alloc(2048))
      if (incoming.url === '/cut') { outgoing.writeHead(200, { 'Content-Length': '2048' }); return outgoing.write(Buffer.alloc(16), () => outgoing.destroy()) }
      outgoing.writeHead(200)
      outgoing.write(Buffer.alloc(1024))
      outgoing.end(Buffer.alloc(1024))
    })
    await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', () => resolve()))
    const fetchTo = (path: string) => new Promise<IncomingMessage>((resolve, reject) => httpRequest(`http://127.0.0.1:${(remote.address() as any).port}${path}`, resolve).on('error', reject).end())
    const target = join(tempDir, 'remote-body')
    try {
      await assert.rejects(saveRemoteBody(await fetchTo('/declared'), target, 1024), { status: 413 })
      await assert.rejects(saveRemoteBody(await fetchTo('/chunked'), target, 1024), { status: 413 })
      await assert.rejects(saveRemoteBody(await fetchTo('/cut'), `${target}-cut`, Infinity))
      await saveRemoteBody(await fetchTo('/chunked'), `${target}-ok`, Infinity)
      assert.equal(readdirSync(tempDir).includes('remote-body-ok'), true)
    } finally {
      remote.close()
      for (const name of readdirSync(tempDir)) rmSync(join(tempDir, name))
    }
  })

  test('hashes for file.uploaded only when subscribed and survives hash failures', async () => {
    const webhooks = app.get(WebhookService)
    const dispatched: Array<Record<string, unknown>> = []
    const hashes = () => dispatched.map(payload => payload.sha256)
    const dispatch = webhooks.dispatchWebhook
    webhooks.dispatchWebhook = (_event, payload) => { dispatched.push(payload) }
    try {
      assert.equal((await uploadParts([['file', 'no hook', 'hook-none.txt']])).response.status, 200)
      await new Promise(resolve => setTimeout(resolve, 50))
      assert.deepEqual(hashes(), [])
      const hook = await request('/auth/admin/webhooks', { method: 'POST', headers: authHeader(), body: JSON.stringify({ url: 'https://example.com/hook', events: ['file.uploaded'] }) })
      assert.equal(hook.response.status, 200)
      assert.equal((await uploadParts([['file', 'hooked', 'hook-some.txt']])).response.status, 200)
      await waitFor(() => dispatched.length === 1, 'the webhook dispatch')
      assert.deepEqual(hashes(), [createHash('sha256').update('hooked').digest('hex')])
      ;(app.get(ApiController) as any).notifyUploaded({ fileName: 'gone.txt', path: join(uploads, 'gone.txt'), size: 1 }, { uploader: '', source: '' }, 'Anonymous')
      await waitFor(() => dispatched.length === 2, 'the failed hash dispatch')
      assert.equal(hashes()[1], null)
      await request(`/auth/admin/webhooks/${hook.json.id}`, { method: 'DELETE', headers: authHeader() })
    } finally { webhooks.dispatchWebhook = dispatch }
  })

  test('streams admin content with Range support', async () => {
    assert.equal((await uploadParts([['file', 'admin range body', 'admin-range.txt']])).response.status, 200)
    const path = '/auth/admin/uploads/content?path=admin-range.txt'
    const partial = await request(path, { headers: { ...authHeader(), Range: 'bytes=6-10' } })
    assert.equal(partial.response.status, 206)
    assert.equal(partial.text, 'range')
    const full = await request(path, { headers: authHeader() })
    assert.equal(full.response.status, 200)
    assert.equal(full.text, 'admin range body')
    assert.match(full.response.headers.get('content-type') ?? '', /^text\/plain/)
    const head = await request(path, { method: 'HEAD', headers: authHeader() })
    assert.equal(head.response.headers.get('content-length'), '16')
    assert.equal((await request(path, { headers: { ...authHeader(), Range: 'bytes=99-' } })).response.status, 416)
  })

  test('mints path-scoped admin stream tokens for native Range video playback', async () => {
    assert.equal((await uploadParts([['file', '0123456789abcdef', 'stream-video.mp4']])).response.status, 200)
    assert.equal((await request('/auth/admin/uploads/stream-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'stream-video.mp4' }),
    })).response.status, 401)

    const minted = await request('/auth/admin/uploads/stream-token', {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify({ path: 'stream-video.mp4' }),
    })
    assert.equal(minted.response.status, 200)
    assert.equal(typeof minted.json.stream_token, 'string')

    const partial = await request(
      `/auth/admin/uploads/content?path=${encodeURIComponent('stream-video.mp4')}&stream_token=${encodeURIComponent(minted.json.stream_token)}`,
      { headers: { Range: 'bytes=4-9' } },
    )
    assert.equal(partial.response.status, 206)
    assert.equal(partial.text, '456789')
    assert.equal(partial.response.headers.get('cache-control'), 'private, no-cache')
    assert.equal(partial.response.headers.get('referrer-policy'), 'no-referrer')

    const wrongPath = await request(
      `/auth/admin/uploads/content?path=${encodeURIComponent('admin-range.txt')}&stream_token=${encodeURIComponent(minted.json.stream_token)}`,
    )
    assert.equal(wrongPath.response.status, 401)

    const tampered = await request(
      `/auth/admin/uploads/content?path=${encodeURIComponent('stream-video.mp4')}&stream_token=${encodeURIComponent(`${minted.json.stream_token.slice(0, -1)}0`)}`,
    )
    assert.equal(tampered.response.status, 401)
  })

  test('allows Range and exposes range headers to the split UI origin', async () => {
    const preflight = await request('/hello.txt', { method: 'OPTIONS', headers: { Origin: 'https://allowed.example', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range' } })
    assert.equal(preflight.response.headers.get('access-control-allow-origin'), 'https://allowed.example')
    assert.match(preflight.response.headers.get('access-control-allow-headers') ?? '', /\bRange\b/)
    const served = await request('/hello.txt?raw=1', { headers: { Origin: 'https://allowed.example', Range: 'bytes=0-1' } })
    assert.equal(served.response.status, 206)
    const exposed = served.response.headers.get('access-control-expose-headers') ?? ''
    for (const header of ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition']) assert.match(exposed, new RegExp(header))
  })
})

describe('security & caching hardening', { concurrency: false }, () => {
  const uploads = join(root, 'uploads')
  const authHeader = () => ({ Authorization: `Bearer ${adminJwt}`, 'Content-Type': 'application/json' })

  test('enforces invite-only registration while preserving static TOKEN alongside DB tokens', async () => {
    const arbitrary = 'arbitrary-unissued-token-999'
    const arbitraryStatus = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: arbitrary }) })
    assert.equal(arbitraryStatus.response.status, 200)
    assert.equal(arbitraryStatus.json.status, 'invalid')

    const arbitraryReg = await request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'intruder', password: 'secret123', token: arbitrary }) })
    assert.equal(arbitraryReg.response.status, 400)

    const prevToken = process.env.TOKEN
    process.env.TOKEN = 'static-configured-token-xyz'
    try {
      const staticStatus = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'static-configured-token-xyz' }) })
      assert.equal(staticStatus.response.status, 200)
      assert.equal(staticStatus.json.status, 'available')

      const dbTokenRes = await request('/auth/admin/registration-tokens', { method: 'POST', headers: authHeader(), body: JSON.stringify({ label: 'db-alongside-static' }) })
      assert.equal(dbTokenRes.response.status, 200)
      const dbToken = dbTokenRes.json.token
      const dbStatus = await request('/auth/token/status', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: dbToken }) })
      assert.equal(dbStatus.response.status, 200)
      assert.equal(dbStatus.json.status, 'available')

      const dbReg = await request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'invitee', password: 'secret123', token: dbToken }) })
      assert.equal(dbReg.response.status, 200)

      const staticReg = await request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'staticuser', password: 'secret123', token: 'static-configured-token-xyz' }) })
      assert.equal(staticReg.response.status, 200)
    } finally {
      if (prevToken === undefined) delete process.env.TOKEN
      else process.env.TOKEN = prevToken
    }
  })

  test('blocks suspended user DELETE, dotfile filenames, and uploader spoofing', async () => {
    const login = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'invitee', password: 'secret123' }) })
    assert.equal(login.response.status, 200)
    const inviteeToken = login.json.paste_token

    for (const badName of ['.pins.json', '../evil.txt', '.hidden', 'sub/file.txt']) {
      const form = new FormData()
      form.append('file', new Blob(['bad']), 'safe.txt')
      const rejected = await request('/', { method: 'POST', headers: { Authorization: inviteeToken, Filename: badName }, body: form })
      assert.equal(rejected.response.status, 400, badName)
    }

    const dotOriginalForm = new FormData()
    dotOriginalForm.append('file', new Blob(['dot']), '.pins.json')
    const dotOriginal = await request('/', { method: 'POST', headers: { Authorization: inviteeToken }, body: dotOriginalForm })
    assert.equal(dotOriginal.response.status, 400)

    const spoofForm = new FormData()
    spoofForm.append('meta', JSON.stringify({ keepFileName: true, originalName: 'spoof-check.txt', uploader: 'admin', source: 'WebUI' }))
    spoofForm.append('file', new Blob(['spoof body']), 'spoof-check.txt')
    const spoofUpload = await request('/', { method: 'POST', headers: { Authorization: inviteeToken }, body: spoofForm })
    assert.equal(spoofUpload.response.status, 200)

    const meta = await request('/meta/spoof-check.txt', { headers: { Authorization: inviteeToken } })
    assert.equal(meta.response.status, 200)
    assert.equal(meta.json.uploader, 'invitee')

    const anonSpoofForm = new FormData()
    anonSpoofForm.append('meta', JSON.stringify({ uploader: 'admin' }))
    anonSpoofForm.append('file', new Blob(['anon spoof']), 'anon-spoof.txt')
    assert.equal((await request('/', { method: 'POST', body: anonSpoofForm })).response.status, 200)
    const anonMeta = await request('/meta/anon-spoof.txt')
    assert.equal(anonMeta.response.status, 200)
    assert.equal(anonMeta.json.uploader, 'Anonymous')

    assert.equal((await request('/auth/admin/users/invitee', { method: 'PATCH', headers: authHeader(), body: JSON.stringify({ suspended: true }) })).response.status, 200)
    const suspendedDel = await request('/spoof-check.txt', { method: 'DELETE', headers: { Authorization: inviteeToken } })
    assert.ok([401, 403].includes(suspendedDel.response.status))

    assert.equal((await request('/auth/admin/users/invitee', { method: 'PATCH', headers: authHeader(), body: JSON.stringify({ suspended: false }) })).response.status, 200)
  })

  test('rotates user upload token without moving blobs on disk and preserves ownership via uploads table', async () => {
    const login = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'invitee', password: 'secret123' }) })
    const oldToken = login.json.paste_token as string
    const oldDir = join(uploads, Buffer.from(oldToken).toString('base64url'))
    assert.equal(existsSync(join(oldDir, 'spoof-check.txt')), true)

    const rotated = await request('/auth/admin/users/invitee/token', { method: 'POST', headers: authHeader(), body: '{}' })
    assert.equal(rotated.response.status, 200)
    const newToken = rotated.json.upload_token as string

    // DB-only rotation keeps the existing blob untouched in its original canonical storage_key.
    assert.equal(existsSync(join(oldDir, 'spoof-check.txt')), true)

    const rawAfterRotate = await request('/spoof-check.txt?raw=1', { headers: { Authorization: newToken } })
    assert.equal(rawAfterRotate.response.status, 200)
    assert.equal(rawAfterRotate.text, 'spoof body')

    const delOldToken = await request('/spoof-check.txt', { method: 'DELETE', headers: { Authorization: oldToken } })
    assert.equal(delOldToken.response.status, 401)
  })

  test('scopes webhook tests, skips disabled hooks, and signs enabled hooks with HMAC-SHA256', async () => {
    const disabled = await request('/auth/admin/webhooks', { method: 'POST', headers: authHeader(), body: JSON.stringify({ url: 'https://hook-disabled.example/hook', events: ['file.uploaded'], secret: 'disabled-secret', enabled: false }) })
    const enabledSigned = await request('/auth/admin/webhooks', { method: 'POST', headers: authHeader(), body: JSON.stringify({ url: 'http://hook-signed.example/hook', events: ['file.uploaded'], secret: 'my-hook-secret', enabled: true }) })
    const otherEnabled = await request('/auth/admin/webhooks', { method: 'POST', headers: authHeader(), body: JSON.stringify({ url: 'http://hook-other.example/hook', events: ['file.uploaded'], enabled: true }) })
    assert.equal(disabled.response.status, 200)
    assert.equal(enabledSigned.response.status, 200)
    assert.equal(otherEnabled.response.status, 200)

    const delivered: Array<{ host: string; headers: Record<string, string>; body: string }> = []
    const origLookup = dnsPromises.lookup
    const origRequest = http.request
    ;(dnsPromises as any).lookup = async (hostname: string, opts?: any) => {
      if (hostname.endsWith('.example')) {
        return opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 }
      }
      return origLookup(hostname, opts)
    }
    ;(http as any).request = (options: any, cb?: any) => {
      const host = String(options?.headers?.Host ?? options?.hostname ?? '')
      if (options?.hostname === '93.184.216.34' || host.endsWith('.example') || options?.headers?.['X-Yaemipaste-Timestamp']) {
        const req = new EventEmitter() as any
        const chunks: Buffer[] = []
        req.setTimeout = () => req
        req.destroy = () => req
        req.write = (chunk: any) => { if (chunk) chunks.push(Buffer.from(chunk)); return true }
        req.end = (chunk?: any) => {
          if (chunk) chunks.push(Buffer.from(chunk))
          delivered.push({ host: String(options.hostname), headers: options.headers ?? {}, body: Buffer.concat(chunks).toString('utf8') })
          const res = new PassThrough() as any
          res.statusCode = 200
          res.headers = {}
          res.destroy = () => res
          queueMicrotask(() => {
            cb?.(res)
            res.end('ok')
          })
          return req
        }
        return req
      }
      return origRequest(options, cb)
    }
    syncBuiltinESMExports()

    try {
      const disabledTest = await request(`/auth/admin/webhooks/${disabled.json.id}/test`, { method: 'POST', headers: authHeader() })
      assert.equal(disabledTest.response.status, 200)
      assert.equal(disabledTest.json.delivered, false)
      await new Promise(resolve => setTimeout(resolve, 60))
      assert.equal(delivered.length, 0)

      const enabledTest = await request(`/auth/admin/webhooks/${enabledSigned.json.id}/test`, { method: 'POST', headers: authHeader() })
      assert.equal(enabledTest.response.status, 200)
      assert.equal(enabledTest.json.delivered, true)
      for (let i = 0; i < 40 && delivered.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0].host, 'hook-signed.example')
      const ts = delivered[0].headers['X-Yaemipaste-Timestamp']
      const sig = delivered[0].headers['X-Yaemipaste-Signature-256']
      assert.ok(ts && /^\d+$/.test(ts), `missing timestamp: ${ts}`)
      const expectedSig = `sha256=${createHmac('sha256', 'my-hook-secret').update(`${ts}.${delivered[0].body}`).digest('hex')}`
      assert.equal(sig, expectedSig)
      const parsed = JSON.parse(delivered[0].body)
      assert.equal(parsed.event, 'admin.webhook.test')
      assert.equal(parsed.payload.webhook_id, enabledSigned.json.id)
    } finally {
      ;(dnsPromises as any).lookup = origLookup
      ;(http as any).request = origRequest
      syncBuiltinESMExports()
      await request(`/auth/admin/webhooks/${disabled.json.id}`, { method: 'DELETE', headers: authHeader() })
      await request(`/auth/admin/webhooks/${enabledSigned.json.id}`, { method: 'DELETE', headers: authHeader() })
      await request(`/auth/admin/webhooks/${otherEnabled.json.id}`, { method: 'DELETE', headers: authHeader() })
    }
  })

  test('tracks webhook failure health and requires a passing test or disable before persisting dismissal', async () => {
    const hook = await request('/auth/admin/webhooks', {
      method: 'POST',
      headers: authHeader(),
      body: JSON.stringify({ url: 'http://hook-health.example/hook', events: ['file.uploaded'], enabled: true }),
    })
    assert.equal(hook.response.status, 200)
    const hookId = hook.json.id

    const origLookup = dnsPromises.lookup
    const origRequest = http.request
    let responderStatus = 500
    ;(dnsPromises as any).lookup = async (hostname: string, opts?: any) => {
      if (hostname.endsWith('.example')) {
        return opts?.all ? [{ address: '93.184.216.34', family: 4 }] : { address: '93.184.216.34', family: 4 }
      }
      return origLookup(hostname, opts)
    }
    ;(http as any).request = (options: any, cb?: any) => {
      const host = String(options?.headers?.Host ?? options?.hostname ?? '')
      if (options?.hostname === '93.184.216.34' || host.endsWith('.example')) {
        const req = new EventEmitter() as any
        req.setTimeout = () => req
        req.destroy = () => req
        req.write = () => true
        req.end = () => {
          const res = new PassThrough() as any
          res.statusCode = responderStatus
          res.headers = {}
          res.destroy = () => res
          queueMicrotask(() => {
            cb?.(res)
            res.end(responderStatus >= 200 && responderStatus < 300 ? 'ok' : 'fail')
          })
          return req
        }
        return req
      }
      return origRequest(options, cb)
    }
    syncBuiltinESMExports()

    try {
      // 1. Live failure blocks dismissal
      const failTest = await request(`/auth/admin/webhooks/${hookId}/test`, { method: 'POST', headers: authHeader() })
      assert.equal(failTest.response.status, 200)
      assert.equal(failTest.json.delivered, false)
      assert.equal(failTest.json.status, 'failed')
      assert.equal(failTest.json.status_code, 500)

      const failingDash = await request('/auth/admin/dashboard', { headers: authHeader() })
      assert.equal(failingDash.response.status, 200)
      assert.equal(failingDash.json.failed_webhook_deliveries.length, 1)
      assert.deepEqual(failingDash.json.webhook_failure_summary, {
        failing_webhook_ids: [hookId],
        dismissible_webhook_ids: [],
        active_failing_count: 1,
        dismissible_count: 0,
        total_undismissed: 1,
        has_orphaned_failures: false,
        can_dismiss_all: false,
        can_dismiss_resolved: false,
      })

      const failingHooks = await request('/auth/admin/webhooks', { headers: authHeader() })
      const failingEntry = failingHooks.json.find((item: any) => item.id === hookId)
      assert.equal(failingEntry.currently_failing, true)
      assert.equal(failingEntry.undismissed_failure_count, 1)
      assert.equal(failingEntry.failures_dismissible, false)

      const blockedSingle = await request(`/auth/admin/webhooks/${hookId}/dismiss-failures`, { method: 'POST', headers: authHeader() })
      assert.equal(blockedSingle.response.status, 409)
      const blockedGlobal = await request('/auth/admin/webhooks/failures/dismiss', { method: 'POST', headers: authHeader() })
      assert.equal(blockedGlobal.response.status, 409)

      // 2. Passing test unlocks dismissal and persists cleared state
      responderStatus = 200
      const passTest = await request(`/auth/admin/webhooks/${hookId}/test`, { method: 'POST', headers: authHeader() })
      assert.equal(passTest.response.status, 200)
      assert.equal(passTest.json.delivered, true)
      assert.equal(passTest.json.status, 'delivered')
      assert.equal(passTest.json.status_code, 200)

      const resolvedHooks = await request('/auth/admin/webhooks', { headers: authHeader() })
      const resolvedEntry = resolvedHooks.json.find((item: any) => item.id === hookId)
      assert.equal(resolvedEntry.currently_failing, false)
      assert.equal(resolvedEntry.undismissed_failure_count, 1)
      assert.equal(resolvedEntry.failures_dismissible, true)

      const resolvedDash = await request('/auth/admin/dashboard', { headers: authHeader() })
      assert.equal(resolvedDash.json.webhook_failure_summary.active_failing_count, 0)
      assert.equal(resolvedDash.json.webhook_failure_summary.dismissible_count, 1)
      assert.equal(resolvedDash.json.webhook_failure_summary.can_dismiss_all, true)

      const dismissOne = await request(`/auth/admin/webhooks/${hookId}/dismiss-failures`, { method: 'POST', headers: authHeader() })
      assert.equal(dismissOne.response.status, 200)
      assert.equal(dismissOne.json.dismissed, 1)

      const cleanDash = await request('/auth/admin/dashboard', { headers: authHeader() })
      assert.equal(cleanDash.json.failed_webhook_deliveries.length, 0)
      assert.equal(cleanDash.json.webhook_failure_summary.total_undismissed, 0)
      const cleanHooks = await request('/auth/admin/webhooks', { headers: authHeader() })
      assert.equal(cleanHooks.json.find((item: any) => item.id === hookId).undismissed_failure_count, 0)

      // 3. New failure re-triggers alert, and disabling allows cleanup dismissal
      responderStatus = 502
      const relapseTest = await request(`/auth/admin/webhooks/${hookId}/test`, { method: 'POST', headers: authHeader() })
      assert.equal(relapseTest.response.status, 200)
      assert.equal(relapseTest.json.delivered, false)
      const relapseDash = await request('/auth/admin/dashboard', { headers: authHeader() })
      assert.equal(relapseDash.json.webhook_failure_summary.total_undismissed, 1)
      assert.equal(relapseDash.json.webhook_failure_summary.active_failing_count, 1)

      const disableRes = await request(`/auth/admin/webhooks/${hookId}`, { method: 'PATCH', headers: authHeader(), body: JSON.stringify({ enabled: false }) })
      assert.equal(disableRes.response.status, 200)
      const dismissDisabled = await request('/auth/admin/webhooks/failures/dismiss', { method: 'POST', headers: authHeader() })
      assert.equal(dismissDisabled.response.status, 200)
      assert.equal(dismissDisabled.json.dismissed, 1)
      const afterDisableDash = await request('/auth/admin/dashboard', { headers: authHeader() })
      assert.equal(afterDisableDash.json.webhook_failure_summary.total_undismissed, 0)
    } finally {
      ;(dnsPromises as any).lookup = origLookup
      ;(http as any).request = origRequest
      syncBuiltinESMExports()
      await request(`/auth/admin/webhooks/${hookId}`, { method: 'DELETE', headers: authHeader() })
    }
  })

  test('sanitizes non-ASCII branding title headers, exposes /branding-meta, and rejects malformed inputs cleanly', async () => {
    const saved = await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ public_title: 'yaemi — paste 🚀 & <ok>', accent_color: '#fbbf24', base_api_url: 'http://localhost:8000/api' }) })
    assert.equal(saved.response.status, 200)

    const pub = await request('/auth/admin/public-settings')
    assert.equal(pub.response.status, 200)
    const brandingTitle = pub.response.headers.get('x-branding-title') ?? ''
    assert.match(brandingTitle, /^[\x20-\x7e]+$/)
    assert.equal(brandingTitle, 'yaemi - paste &amp; &lt;ok&gt;')
    assert.equal(pub.response.headers.get('x-branding-accent'), '#fbbf24')

    const meta = await request('/auth/admin/branding-meta')
    assert.equal(meta.response.status, 204)
    assert.equal(meta.response.headers.get('x-branding-title'), brandingTitle)
    assert.equal(meta.response.headers.get('x-branding-accent'), '#fbbf24')

    const badPct = await request('/%E0%A4%A')
    assert.equal(badPct.response.status, 400)
    const badPctMeta = await request('/meta/%E0%A4%A')
    assert.equal(badPctMeta.response.status, 400)

    const badBulk = await request('/auth/admin/uploads/bulk-delete', { method: 'POST', headers: authHeader(), body: JSON.stringify({ confirmation: 'PURGE UPLOADS', paths: 'not-an-array' }) })
    assert.equal(badBulk.response.status, 400)

    const badRegister = await request('/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 123, password: 'secret123', token: 'abc' }) })
    assert.equal(badRegister.response.status, 400)

    const badAvatarSvg = await request('/auth/me/avatar', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ color: '#1d4ed8', image: 'data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64') }) })
    assert.equal(badAvatarSvg.response.status, 400)

    const badUrlForm = new FormData()
    badUrlForm.append('url', 'javascript:alert(1)')
    const badUrl = await request('/', { method: 'POST', headers: { Authorization: pasteToken }, body: badUrlForm })
    assert.equal(badUrl.response.status, 400)

    assert.equal(blockedAddress('fe80::1%eth0'), true)
    assert.equal(blockedAddress('localhost.'), true)

    await request('/auth/admin/settings', { method: 'PUT', headers: authHeader(), body: JSON.stringify({ public_title: 'yaemipaste', accent_color: '', base_api_url: '' }) })
  })

  test('enriches /list, supports ETag 304 caching and compression, and sandboxes unsafe raw types', async () => {
    const prevExposeList = config.value.exposeList
    config.value.exposeList = true
    try {
      const login = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'invitee', password: 'secret123' }) })
      const token = login.json.paste_token

      const metaForm = new FormData()
      metaForm.append('meta', JSON.stringify({ keepFileName: true, originalName: 'list-meta.txt', source: 'WebUI', passwordSalt: '0123456789abcdefghijkl' }))
      metaForm.append('file', new Blob(['list metadata body']), 'list-meta.txt')
      assert.equal((await request('/', { method: 'POST', headers: { Authorization: token }, body: metaForm })).response.status, 200)

      const listRes = await request('/list', { headers: { Authorization: token } })
      assert.equal(listRes.response.status, 200)
      assert.equal(listRes.response.headers.get('cache-control'), 'private, no-cache')
      const listEtag = listRes.response.headers.get('etag') ?? ''
      assert.ok(listEtag)
      const listItem = listRes.json.find((row: any) => row.file_name === 'list-meta.txt')
      assert.ok(listItem)
      assert.equal(listItem.display_name, 'list-meta.txt')
      assert.equal(listItem.source, 'WebUI')
      assert.equal(listItem.mime_type, 'text/plain')
      assert.equal(listItem.password_salt, '0123456789abcdefghijkl')

      const list304 = await request('/list', { headers: { Authorization: token, 'If-None-Match': listEtag } })
      assert.equal(list304.response.status, 304)

      const pubRes = await request('/auth/admin/public-settings')
      assert.equal(pubRes.response.status, 200)
      assert.equal(pubRes.response.headers.get('cache-control'), 'private, no-cache')
      const pubEtag = pubRes.response.headers.get('etag') ?? ''
      assert.ok(pubEtag)
      assert.equal((await request('/auth/admin/public-settings', { headers: { 'If-None-Match': pubEtag } })).response.status, 304)

      // Verify brotli compression on JSON >= 512 bytes.
      const compressed = await new Promise<{ status?: number; encoding?: string; json: any }>((resolve, reject) => {
        httpRequest(`${base}/auth/admin/uploads`, {
          headers: { ...authHeader(), 'Accept-Encoding': 'br', Connection: 'close' },
        }, incoming => {
          const chunks: Buffer[] = []
          incoming.on('data', (chunk: Buffer) => chunks.push(chunk))
          incoming.on('end', () => {
            const raw = Buffer.concat(chunks)
            const body = incoming.headers['content-encoding'] === 'br' ? brotliDecompressSync(raw).toString('utf8') : raw.toString('utf8')
            resolve({ status: incoming.statusCode, encoding: String(incoming.headers['content-encoding'] ?? ''), json: JSON.parse(body) })
          })
          incoming.on('error', reject)
        }).on('error', reject).end()
      })
      assert.equal(compressed.status, 200)
      assert.equal(compressed.encoding, 'br')
      assert.ok(Array.isArray(compressed.json))

      const rawFile = await request('/hello.txt?raw=1')
      assert.equal(rawFile.response.status, 200)
      assert.equal(rawFile.response.headers.get('cache-control'), 'private, no-cache')
      const fileEtag = rawFile.response.headers.get('etag') ?? ''
      assert.equal((await request('/hello.txt?raw=1', { headers: { 'If-None-Match': fileEtag } })).response.status, 304)

      for (const [name, expectedType] of [['evil.html', /^text\/plain/], ['feed.xml', /^text\/plain/], ['vector.svg', /^application\/octet-stream/]] as const) {
        const form = new FormData()
        form.append('file', new Blob(['<svg onload="alert(1)"/>']), name)
        assert.equal((await request('/', { method: 'POST', body: form })).response.status, 200)
        const served = await request(`/${name}?raw=1`)
        assert.equal(served.response.status, 200)
        assert.match(served.response.headers.get('content-disposition') ?? '', /^attachment;/)
        assert.equal(served.response.headers.get('content-security-policy'), "default-src 'none'; sandbox")
        assert.equal(served.response.headers.get('x-content-type-options'), 'nosniff')
        assert.match(served.response.headers.get('content-type') ?? '', expectedType)
        assert.equal(served.response.headers.get('x-powered-by'), null)

        const adminServed = await request(`/auth/admin/uploads/content?path=${encodeURIComponent(name)}`, { headers: authHeader() })
        assert.equal(adminServed.response.status, 200)
        assert.match(adminServed.response.headers.get('content-disposition') ?? '', /^attachment;/)
        assert.equal(adminServed.response.headers.get('content-security-policy'), "default-src 'none'; sandbox")
      }
    } finally {
      config.value.exposeList = prevExposeList
    }
  })

  test('encrypted .rpenc /file/:token/raw redirects HTML navigation but serves Range cipher bytes directly', async () => {
    const login = await request('/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'invitee', password: 'secret123' }) })
    const encForm = new FormData()
    const payload = Buffer.concat([Buffer.from('RPENC2\n'), Buffer.alloc(64, 0xab)])
    encForm.append('meta', JSON.stringify({ keepFileName: true, originalName: 'secret-check.txt.rpenc' }))
    encForm.append('file', new Blob([payload], { type: 'application/octet-stream' }), 'secret-check.txt.rpenc')
    const uploaded = await request('/', { method: 'POST', headers: { Authorization: login.json.paste_token }, body: encForm })
    assert.equal(uploaded.response.status, 200)
    const token = 'secret-check'

    const htmlNav = await request(`/file/${token}/raw`, { headers: { Accept: 'text/html,application/xhtml+xml' } })
    assert.equal(htmlNav.response.status, 302)
    assert.equal(htmlNav.response.headers.get('location'), `/file/${token}/preview`)

    const rangeFetch = await request(`/file/${token}/raw`, { headers: { Accept: '*/*', Range: 'bytes=0-6' } })
    assert.equal(rangeFetch.response.status, 206)
    assert.equal(rangeFetch.response.headers.get('accept-ranges'), 'bytes')
    assert.equal(rangeFetch.text, 'RPENC2\n')
  })

  test('removes legacy auth aliases, skips dashboard view audits, supports paginated uploads and ETag/304 + 256B compression', async () => {
    assert.equal((await request('/auth/change-password', { method: 'POST', headers: authHeader(), body: '{}' })).response.status, 404)
    assert.equal((await request('/auth/sessions/logout-all', { method: 'POST', headers: authHeader() })).response.status, 404)

    const dbSvc = app.get(DatabaseService)
    const beforeDashViews = Number(dbSvc.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log WHERE action='admin.dashboard.view'")?.c ?? 0)
    const dash = await request('/auth/admin/dashboard', { headers: authHeader() })
    assert.equal(dash.response.status, 200)
    assert.equal('users' in dash.json, false, 'lean dashboard must omit duplicate users array')
    assert.equal('warnings' in dash.json, false, 'lean dashboard must omit empty warnings array')
    const afterDashViews = Number(dbSvc.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log WHERE action='admin.dashboard.view'")?.c ?? 0)
    assert.equal(beforeDashViews, 0)
    assert.equal(afterDashViews, 0)

    for (const ep of ['/auth/admin/dashboard', '/auth/admin/users', '/auth/admin/settings', '/auth/admin/webhooks', '/auth/admin/audit', '/auth/admin/uploads?page=1&page_size=2']) {
      const r1 = await request(ep, { headers: authHeader() })
      assert.equal(r1.response.status, 200, ep)
      const etag = r1.response.headers.get('etag') ?? ''
      assert.ok(etag, `missing ETag for ${ep}`)
      const r2 = await request(ep, { headers: { ...authHeader(), 'If-None-Match': etag } })
      assert.equal(r2.response.status, 304, `expected 304 for ${ep}`)
    }

    const pageRes = await request('/auth/admin/uploads?page=1&page_size=2', { headers: authHeader() })
    assert.equal(pageRes.response.status, 200)
    assert.equal(Array.isArray(pageRes.json.items), true)
    assert.ok(pageRes.json.items.length <= 2)
    assert.ok(pageRes.json.total >= 2)
    assert.equal(Array.isArray(pageRes.json.owners), true)
    assert.equal(pageRes.json.page, 1)
    assert.equal(pageRes.json.page_size, 2)

    const hooksCompressed = await new Promise<{ status?: number; encoding?: string; rawLen: number }>((resolve, reject) => {
      httpRequest(`${base}/auth/admin/webhooks`, {
        headers: { ...authHeader(), 'Accept-Encoding': 'br', Connection: 'close' },
      }, incoming => {
        const chunks: Buffer[] = []
        incoming.on('data', c => chunks.push(c))
        incoming.on('end', () => resolve({ status: incoming.statusCode, encoding: String(incoming.headers['content-encoding'] ?? ''), rawLen: Buffer.concat(chunks).length }))
      }).on('error', reject).end()
    })
    assert.equal(hooksCompressed.status, 200)
    assert.ok(hooksCompressed.rawLen > 0)

    const pinsRes = await request('/pins', { headers: { Authorization: pasteToken } })
    assert.equal(pinsRes.response.status, 200)
    const pinsEtag = pinsRes.response.headers.get('etag') ?? ''
    assert.ok(pinsEtag)
    assert.equal((await request('/pins', { headers: { Authorization: pasteToken, 'If-None-Match': pinsEtag } })).response.status, 304)
  })

  test('migrates synthetic legacy v0 SQLite DB + disk sidecars cleanly and idempotently to v1', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const migDir = mkdtempSync(join(tmpdir(), 'yp-mig-v0-'))
    const migUploads = join(migDir, 'uploads')
    const migDbPath = join(migDir, 'users.db')
    const prevDbPath = process.env.DB_PATH
    try {
      const userTok = 'legacy-user-token-0123456789abcdef'
      const userDirName = Buffer.from(userTok).toString('base64url')
      const userDir = join(migUploads, userDirName)
      const metaDir = join(userDir, '.rpmeta')
      const rootMetaDir = join(migUploads, '.rpmeta')
      fs.mkdirSync(metaDir, { recursive: true })
      fs.mkdirSync(rootMetaDir, { recursive: true })
      const futureMs = Date.now() + 86_400_000
      writeFileSync(join(userDir, `abc123.txt.${futureMs}`), 'legacy file body')
      writeFileSync(join(metaDir, `abc123.txt.${futureMs}.json`), JSON.stringify({ display_name: 'notes.txt', uploader: 'legacyuser', source: 'ShareX', password_salt: '0123456789abcdefghijkl' }))
      writeFileSync(join(metaDir, 'orphan.txt.json'), JSON.stringify({ uploader: 'legacyuser' }))
      writeFileSync(join(userDir, '.pins.json'), JSON.stringify(['abc123.txt']))
      writeFileSync(join(migUploads, 'anon.txt'), 'anon body')
      writeFileSync(join(rootMetaDir, 'anon.txt.json'), JSON.stringify({ uploader: 'Anonymous' }))

      const legacy = new DatabaseSync(migDbPath)
      const now = Math.floor(Date.now() / 1000)
      legacy.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, token TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL, passkey_user_uuid TEXT, passkey_reg_state TEXT, passkey_auth_state TEXT, is_admin INTEGER NOT NULL DEFAULT 0, suspended_at INTEGER, suspended_reason TEXT, session_revoked_at INTEGER, session_version INTEGER NOT NULL DEFAULT 0, avatar_color TEXT, avatar_image TEXT);
        CREATE TABLE passkeys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, credential_id TEXT UNIQUE NOT NULL, public_key BLOB NOT NULL, sign_count INTEGER NOT NULL DEFAULT 0, transports TEXT, created_at INTEGER NOT NULL, last_used_at INTEGER, passkey_data TEXT, name TEXT, FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE);
        CREATE TABLE registration_tokens (token TEXT PRIMARY KEY, label TEXT, created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER);
        CREATE TABLE revoked_tokens (token TEXT PRIMARY KEY, revoked_at INTEGER NOT NULL);
        CREATE TABLE admin_claims (id INTEGER PRIMARY KEY AUTOINCREMENT, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER, used_at INTEGER);
        CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, actor TEXT, action TEXT NOT NULL, target TEXT, status TEXT NOT NULL, reason TEXT);
        CREATE TABLE admin_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT);
        CREATE TABLE webhooks (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, events TEXT NOT NULL, secret_hash TEXT, secret_preview TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT, secret_enc TEXT);
        CREATE TABLE webhook_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, webhook_id INTEGER, event TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, status_code INTEGER, error TEXT, created_at INTEGER NOT NULL, delivered_at INTEGER, dismissed_at INTEGER, FOREIGN KEY(webhook_id) REFERENCES webhooks(id) ON DELETE SET NULL);
      `)
      legacy.prepare('INSERT INTO users (username,password,token,created_at,is_admin,session_revoked_at,session_version,avatar_color,avatar_image) VALUES (?,?,?,?,?,?,?,?,?)')
        .run('legacyuser', '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234', userTok, now, 1, now, 2, '#1d4ed8', 'data:image/png;base64,iVBORw0KGgo=')
      legacy.prepare('INSERT INTO passkeys (user_id,credential_id,public_key,sign_count,transports,created_at,passkey_data,name) VALUES (?,?,?,?,?,?,?,?)')
        .run(1, 'cred-1', Buffer.from('pk-bytes'), 8, 'internal', now, JSON.stringify({ id: 'cred-1', publicKey: Buffer.from('pk-bytes').toString('base64url'), counter: 3 }), 'Phone')
      legacy.prepare('INSERT INTO registration_tokens (token,label,created_at,revoked_at) VALUES (?,?,?,?)').run('reg-revoked', 'old', now, now)
      legacy.prepare('INSERT INTO revoked_tokens (token,revoked_at) VALUES (?,?)').run('tok-revoked-only', now)
      legacy.prepare('INSERT INTO admin_claims (token_hash,created_at,expires_at,used_at) VALUES (?,?,?,?)').run('sha256:abc', now, now + 100, now)
      legacy.prepare('INSERT INTO audit_log (created_at,actor,action,target,status) VALUES (?,?,?,?,?)').run(now, 'legacyuser', 'admin.dashboard.view', null, 'success')
      legacy.prepare('INSERT INTO audit_log (created_at,actor,action,target,status) VALUES (?,?,?,?,?)').run(now, 'legacyuser', 'admin.login', null, 'success')
      legacy.prepare('INSERT INTO admin_settings (key,value,updated_at,updated_by) VALUES (?,?,?,?)').run('storage_warning_bytes', '0', now, 'legacyuser')
      legacy.prepare('INSERT INTO admin_settings (key,value,updated_at,updated_by) VALUES (?,?,?,?)').run('turnstile_secret_key', 'legacy-plain-secret', now, 'legacyuser')
      legacy.prepare('INSERT INTO webhooks (url,events,secret_hash,secret_preview,enabled,created_at,updated_at,updated_by) VALUES (?,?,?,?,?,?,?,?)')
        .run('https://example.com/wh', 'file.uploaded', '$2b$12$hash', 'sec…1234', 1, now, now, 'legacyuser')
      legacy.prepare('INSERT INTO webhook_deliveries (webhook_id,event,payload,status,status_code,created_at,delivered_at) VALUES (?,?,?,?,?,?,?)')
        .run(1, 'file.uploaded', '{"big":"payload"}', 'delivered', 200, now, now)
      legacy.close()

      process.env.DB_PATH = migDbPath
      const migratedDb = new DatabaseService(config)
      try {
        assert.equal(migratedDb.userVersion(), 1)
        const tables = migratedDb.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(r => r.name)
        assert.deepEqual(tables, ['admin_settings', 'audit_log', 'passkeys', 'tokens', 'uploads', 'users', 'webhook_deliveries', 'webhooks'])

        assert.deepEqual(migratedDb.query('PRAGMA foreign_key_check'), [])
        assert.equal(migratedDb.get<{ c: string }>('PRAGMA integrity_check')?.c ?? (migratedDb.get('PRAGMA integrity_check') as any)?.integrity_check, 'ok')

        const u = migratedDb.get<any>('SELECT * FROM users WHERE username=?', ['legacyuser'])
        assert.equal('passkey_user_uuid' in u, false)
        assert.equal('session_revoked_at' in u, false)
        assert.equal('passkey_reg_state' in u, false)
        assert.equal('passkey_auth_state' in u, false)
        assert.equal(u.avatar_mime, 'image/png')
        assert.ok(u.avatar_blob && u.avatar_hash)

        const pk = migratedDb.get<any>('SELECT * FROM passkeys WHERE id=1')
        assert.equal('passkey_data' in pk, false)
        assert.equal(pk.sign_count, 8)

        const wh = migratedDb.get<any>('SELECT * FROM webhooks WHERE id=1')
        assert.equal('secret_hash' in wh, false)
        const wd = migratedDb.get<any>('SELECT * FROM webhook_deliveries WHERE id=1')
        assert.equal('payload' in wd, false)

        assert.equal(migratedDb.get("SELECT 1 FROM admin_settings WHERE key='storage_warning_bytes'"), undefined)
        const encTurnstile = migratedDb.get<{ value: string }>("SELECT value FROM admin_settings WHERE key='turnstile_secret_key'")?.value ?? ''
        assert.equal(isEncryptedSecret(encTurnstile), true)
        assert.equal(decryptSecret(migratedDb.secretKey, encTurnstile), 'legacy-plain-secret')

        assert.equal(migratedDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log WHERE action='admin.dashboard.view'")?.c, 0)
        assert.equal(migratedDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM audit_log WHERE action='admin.login'")?.c, 1)

        assert.equal(migratedDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM tokens WHERE kind='registration'")?.c, 1)
        assert.equal(migratedDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM tokens WHERE kind='revoked'")?.c, 1)
        assert.equal(migratedDb.get<{ c: number }>("SELECT COUNT(*) AS c FROM tokens WHERE kind='admin_claim'")?.c, 1)

        const bf1 = backfillUploadsFromDisk(migratedDb, migUploads, name => name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream')
        assert.equal(bf1.inserted, 2)
        assert.equal(bf1.orphanedSidecars, 1)
        assert.equal(bf1.pinsImported, 1)
        const bf2 = backfillUploadsFromDisk(migratedDb, migUploads, name => name.endsWith('.txt') ? 'text/plain' : 'application/octet-stream')
        assert.equal(bf2.inserted, 0)
        assert.equal(bf2.skippedExisting, 2)
        const up = migratedDb.get<any>("SELECT * FROM uploads WHERE file_name='abc123.txt'")
        assert.equal(up.user_id, 1)
        assert.equal(up.display_name, 'notes.txt')
        assert.equal(up.source, 'ShareX')
        assert.equal(up.password_salt, '0123456789abcdefghijkl')
        assert.equal(Number(up.expires_at), futureMs)
      } finally {
        migratedDb.onModuleDestroy()
      }
    } finally {
      if (prevDbPath === undefined) delete process.env.DB_PATH
      else process.env.DB_PATH = prevDbPath
      rmSync(migDir, { recursive: true, force: true })
    }
  })
})
