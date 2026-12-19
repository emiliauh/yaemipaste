import {
  clearAuthTokens,
  encodeFileToken,
  getJwt,
  getToken,
  notifySessionMeInvalidate,
  rememberResolvedFileName,
  saveAuthSession,
} from '../api/client'
import type {
  AdminAuditEntry,
  AdminRegistrationToken,
  AdminSettings,
  AdminUpload,
  AdminUser,
  AdminWebhook,
  PasskeySummary,
  PublicAdminSettings,
  WebhookDelivery,
  WebhookFailureSummary,
} from '../api'
import { encryptFile, forgetEncryptedFile, rememberEncryptedFile, type EncryptedMetadata } from '../e2ee'
import { usePublicSettings } from '../publicSettings'
import { registerDemoRuntimeHooks, type DemoRole, type DemoUploadProgress } from './hooks'
import {
  DEMO_STORYBOARD_FRAMES,
  createDemoAvatarDataUrl,
  createDemoImageBlob,
  createDemoStoryboardSpriteBlob,
  createDemoVideoBlob,
  createDemoVideoThumbBlob,
} from './sampleMedia'

const MAX_DEMO_UPLOAD_BYTES = 25 * 1024 * 1024

interface DemoUserRecord {
  username: string
  created_at: number
  is_admin: boolean
  suspended_at: number | null
  suspended_reason: string | null
  token: string
  jwt: string
  avatar_color: string
  avatar_image: string | null
  pins: string[]
  passkeys: PasskeySummary[]
}

interface DemoUploadRecord {
  path: string
  owner: string
  file_name: string
  display_name: string
  uploader: string
  source: 'WebUI' | 'ShareX'
  size_bytes: number
  created_at: number
  expires_at: number | null
  expired: boolean
  content_type: string
  password_salt: string | null
  blob: Blob
  blobUrl: string
  thumbBlob: Blob | null
  storyboardSpriteBlob: Blob | null
  storyboardSupported: boolean
  encryptedKey: string | null
  encryptedMeta: EncryptedMetadata | null
}

interface DemoState {
  users: Map<string, DemoUserRecord>
  uploads: DemoUploadRecord[]
  registrationTokens: AdminRegistrationToken[]
  settings: Required<Pick<
    AdminSettings,
    | 'app_name'
    | 'public_title'
    | 'base_api_url'
    | 'registration_enabled'
    | 'file_size_limit_bytes'
    | 'file_size_limit_unlimited'
    | 'upload_access_mode'
    | 'passkeys_enabled'
    | 'turnstile_enabled'
    | 'turnstile_site_key'
    | 'turnstile_secret_configured'
    | 'accent_color'
    | 'logo_type'
    | 'logo_preset'
  >> & { branding_logo_data: string }
  webhooks: Array<AdminWebhook & { secret: string }>
  deliveries: WebhookDelivery[]
  audit: AdminAuditEntry[]
  nextAuditId: number
  nextWebhookId: number
  nextDeliveryId: number
  nextPasskeyId: number
  nextTokenId: number
  streamTokens: Map<string, string>
}

let state: DemoState | null = null
let fetchInstalled = false
let originalFetch: typeof globalThis.fetch | null = null
let cachedVideoBlob: Blob | null = null
let cachedVideoThumbBlob: Blob | null = null
let cachedStoryboardSpriteBlob: Blob | null = null

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

function originUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin) return window.location.origin
  return 'http://127.0.0.1:4173'
}

function revokeAllBlobUrls(current: DemoState | null) {
  if (!current || typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  for (const item of current.uploads) {
    if (item.blobUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(item.blobUrl)
      } catch {
        // ignore
      }
    }
  }
}

function safeObjectUrl(blob: Blob): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    return URL.createObjectURL(blob)
  }
  return ''
}

function randomId(length = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  const out: string[] = []
  const buf = new Uint8Array(length)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(buf)
  } else {
    for (let i = 0; i < length; i += 1) buf[i] = Math.floor(Math.random() * 256)
  }
  for (let i = 0; i < length; i += 1) out.push(alphabet[buf[i] % alphabet.length])
  return out.join('')
}

function makeAvatar(username: string, color: string): string {
  const initials = username
    .replace(/^demo-/, '')
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || username.slice(0, 2).toUpperCase()
  return createDemoAvatarDataUrl(initials, color)
}

function parseExpirySeconds(raw: string | null | undefined): number | null {
  if (!raw) return null
  const value = raw.trim().toLowerCase()
  if (!value || value === 'never' || value === '0' || value === 'forever') return null
  const match = value.match(/^(\d+)\s*([smhdw])$/)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isFinite(amount) || amount <= 0) return null
  const mult = match[2] === 's' ? 1
    : match[2] === 'm' ? 60
      : match[2] === 'h' ? 3600
        : match[2] === 'd' ? 86400
          : 604800
  return nowSec() + amount * mult
}

async function ensureStaticMedia(): Promise<{
  videoBlob: Blob
  videoThumbBlob: Blob
  storyboardSpriteBlob: Blob
}> {
  if (!cachedVideoBlob) cachedVideoBlob = createDemoVideoBlob()
  if (!cachedVideoThumbBlob) cachedVideoThumbBlob = await createDemoVideoThumbBlob()
  if (!cachedStoryboardSpriteBlob) cachedStoryboardSpriteBlob = await createDemoStoryboardSpriteBlob()
  return {
    videoBlob: cachedVideoBlob,
    videoThumbBlob: cachedVideoThumbBlob,
    storyboardSpriteBlob: cachedStoryboardSpriteBlob,
  }
}

async function createSeededState(): Promise<DemoState> {
  const t = nowSec()
  const { videoBlob, videoThumbBlob, storyboardSpriteBlob } = await ensureStaticMedia()

  const archImg = await createDemoImageBlob('architecture', 'architecture-diagram.png')
  const sharexImg = await createDemoImageBlob('sharex', 'sharex-capture-2026.png')
  const metricsImg = await createDemoImageBlob('metrics', 'release-metrics.png')
  const userArchImg = await createDemoImageBlob('architecture', 'client-flow.png')
  const userSharexImg = await createDemoImageBlob('sharex', 'staging-shot.png')

  const releaseNotesText = `# yaemipaste Release Summary (Demo)

- Unified rounded corners across every table and header bar
- Balanced 4x2 Site logo picker with instant live preview
- Flush mobile Preferences sheet docked directly to the bottom navbar
- SQLite schema v1 with indexed uploads table and binary avatars
- Automated pre-upgrade database backups in install.sh

Note: Every file and account shown here is synthetic in-memory data.
`

  const nginxConfText = `server {
  listen 80;
  server_name _;
  root /usr/share/nginx/html;
  client_max_body_size 0;

  location /assets/ {
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
  }

  location / {
    try_files $uri $uri/ /index.html;
  }
}
`

  const checklistText = `Deploy checklist (simulated)
1. Confirm Branch gates CI is green on main
2. Snapshot SQLite database with VACUUM INTO
3. Preserve host overrides in docker-compose.override.yml
4. Verify /auth/admin/public-settings returns HTTP 200
5. Verify /auth/admin/branding-meta returns HTTP 204
`

  const stagingNotesText = `Staging rollout notes (expires in 3 days)

Target: demo environment
Status: ready for presentation walkthrough
Changes: modal spacing, mobile sheet docking, zero-backend mock runtime
`

  const oldLogText = `[2026-10-01 08:12:04] build started (synthetic archived trace)
[2026-10-01 08:12:09] bundle size ok: 120.4 kB
[2026-10-01 08:12:10] expired sample entry for Purge Expired demo
`

  const runbookPlaintext = `# Incident Runbook (Client-Side E2EE Sample)

This file was encrypted in your browser on boot using AES-256-GCM.
The encryption key lives strictly in the URL fragment (#...) and local demo state.

1. Confirm alerts in Admin -> Webhooks
2. Trigger Test on any failing webhook endpoint
3. Dismiss resolved failure counts once delivery returns HTTP 200
`

  let encryptedAdminBlob: Blob | null = null
  let encryptedAdminKey: string | null = null
  let encryptedAdminMeta: EncryptedMetadata | null = null
  let encryptedUserBlob: Blob | null = null
  let encryptedUserKey: string | null = null
  let encryptedUserMeta: EncryptedMetadata | null = null

  try {
    const encAdmin = await encryptFile(
      new File([runbookPlaintext], 'incident-runbook.md', { type: 'text/markdown' }),
      'demo-admin',
    )
    encryptedAdminBlob = encAdmin.blob
    encryptedAdminKey = encAdmin.key
    encryptedAdminMeta = encAdmin.metadata
  } catch {
    encryptedAdminBlob = new Blob([runbookPlaintext], { type: 'text/markdown' })
  }

  try {
    const encUser = await encryptFile(
      new File(['Private team notes encrypted locally in browser memory.\n'], 'private-notes.txt', { type: 'text/plain' }),
      'demo-user',
    )
    encryptedUserBlob = encUser.blob
    encryptedUserKey = encUser.key
    encryptedUserMeta = encUser.metadata
  } catch {
    encryptedUserBlob = new Blob(['Private team notes'], { type: 'text/plain' })
  }

  const makeUpload = (opts: {
    owner: string
    file_name: string
    display_name: string
    source: 'WebUI' | 'ShareX'
    content_type: string
    ageSec: number
    expiresInSec?: number | null
    expired?: boolean
    blob: Blob
    thumbBlob?: Blob | null
    storyboardSpriteBlob?: Blob | null
    storyboardSupported?: boolean
    encryptedKey?: string | null
    encryptedMeta?: EncryptedMetadata | null
  }): DemoUploadRecord => {
    const createdAt = t - opts.ageSec
    const expiresAt = opts.expiresInSec === undefined ? null : (opts.expiresInSec === null ? null : t + opts.expiresInSec)
    return {
      path: `${opts.owner}/${opts.file_name}`,
      owner: opts.owner,
      file_name: opts.file_name,
      display_name: opts.display_name,
      uploader: opts.owner,
      source: opts.source,
      size_bytes: opts.blob.size,
      created_at: createdAt,
      expires_at: expiresAt,
      expired: Boolean(opts.expired || (expiresAt !== null && expiresAt <= t)),
      content_type: opts.content_type,
      password_salt: null,
      blob: opts.blob,
      blobUrl: safeObjectUrl(opts.blob),
      thumbBlob: opts.thumbBlob ?? null,
      storyboardSpriteBlob: opts.storyboardSpriteBlob ?? null,
      storyboardSupported: Boolean(opts.storyboardSupported),
      encryptedKey: opts.encryptedKey ?? null,
      encryptedMeta: opts.encryptedMeta ?? null,
    }
  }

  const uploads: DemoUploadRecord[] = [
    makeUpload({
      owner: 'demo-admin',
      file_name: 'release-notes.md',
      display_name: 'release-notes.md',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 900,
      blob: new Blob([releaseNotesText], { type: 'text/plain' }),
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'architecture-diagram.png',
      display_name: 'architecture-diagram.png',
      source: 'WebUI',
      content_type: 'image/png',
      ageSec: 3600,
      blob: archImg,
      thumbBlob: archImg,
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'deploy-walkthrough.mp4',
      display_name: 'deploy-walkthrough.mp4',
      source: 'WebUI',
      content_type: 'video/mp4',
      ageSec: 7200,
      blob: videoBlob,
      thumbBlob: videoThumbBlob,
      storyboardSpriteBlob: storyboardSpriteBlob,
      storyboardSupported: true,
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'sharex-capture-2026.png',
      display_name: 'sharex-capture-2026.png',
      source: 'ShareX',
      content_type: 'image/png',
      ageSec: 10800,
      blob: sharexImg,
      thumbBlob: sharexImg,
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'incident-runbook.md.rpenc',
      display_name: 'incident-runbook.md',
      source: 'WebUI',
      content_type: 'application/octet-stream',
      ageSec: 14400,
      blob: encryptedAdminBlob,
      encryptedKey: encryptedAdminKey,
      encryptedMeta: encryptedAdminMeta,
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'staging-rollout-notes.txt',
      display_name: 'staging-rollout-notes.txt',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 18000,
      expiresInSec: 3 * 86400,
      blob: new Blob([stagingNotesText], { type: 'text/plain' }),
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'nginx-edge.conf',
      display_name: 'nginx-edge.conf',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 28800,
      blob: new Blob([nginxConfText], { type: 'text/plain' }),
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'release-metrics.png',
      display_name: 'release-metrics.png',
      source: 'WebUI',
      content_type: 'image/png',
      ageSec: 52000,
      blob: metricsImg,
      thumbBlob: metricsImg,
    }),
    makeUpload({
      owner: 'demo-admin',
      file_name: 'old-build-trace.log',
      display_name: 'old-build-trace.log',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 14 * 86400,
      expiresInSec: -3600,
      expired: true,
      blob: new Blob([oldLogText], { type: 'text/plain' }),
    }),
    // Demo User curated set (covers every showcase item type too)
    makeUpload({
      owner: 'demo-user',
      file_name: 'deploy-checklist.txt',
      display_name: 'deploy-checklist.txt',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 1200,
      blob: new Blob([checklistText], { type: 'text/plain' }),
    }),
    makeUpload({
      owner: 'demo-user',
      file_name: 'client-flow.png',
      display_name: 'client-flow.png',
      source: 'WebUI',
      content_type: 'image/png',
      ageSec: 4200,
      blob: userArchImg,
      thumbBlob: userArchImg,
    }),
    makeUpload({
      owner: 'demo-user',
      file_name: 'onboarding-clip.mp4',
      display_name: 'onboarding-clip.mp4',
      source: 'WebUI',
      content_type: 'video/mp4',
      ageSec: 8400,
      blob: videoBlob,
      thumbBlob: videoThumbBlob,
      storyboardSpriteBlob: storyboardSpriteBlob,
      storyboardSupported: true,
    }),
    makeUpload({
      owner: 'demo-user',
      file_name: 'staging-shot.png',
      display_name: 'staging-shot.png',
      source: 'ShareX',
      content_type: 'image/png',
      ageSec: 16200,
      blob: userSharexImg,
      thumbBlob: userSharexImg,
    }),
    makeUpload({
      owner: 'demo-user',
      file_name: 'private-notes.txt.rpenc',
      display_name: 'private-notes.txt',
      source: 'WebUI',
      content_type: 'application/octet-stream',
      ageSec: 21600,
      expiresInSec: 5 * 86400,
      blob: encryptedUserBlob,
      encryptedKey: encryptedUserKey,
      encryptedMeta: encryptedUserMeta,
    }),
    // Additional owner rows so Admin -> Uploads filters and pagination feel lively
    makeUpload({
      owner: 'alex-ops',
      file_name: 'capacity-snapshot.png',
      display_name: 'capacity-snapshot.png',
      source: 'ShareX',
      content_type: 'image/png',
      ageSec: 60000,
      blob: metricsImg,
      thumbBlob: metricsImg,
    }),
    makeUpload({
      owner: 'alex-ops',
      file_name: 'backup-policy.txt',
      display_name: 'backup-policy.txt',
      source: 'WebUI',
      content_type: 'text/plain',
      ageSec: 82000,
      blob: new Blob(['Nightly VACUUM INTO snapshot retention: 5 copies (synthetic)\n'], { type: 'text/plain' }),
    }),
  ]

  const users = new Map<string, DemoUserRecord>()
  users.set('demo-admin', {
    username: 'demo-admin',
    created_at: t - 90 * 86400,
    is_admin: true,
    suspended_at: null,
    suspended_reason: null,
    token: 'demo-tok-admin-0001',
    jwt: 'demo-jwt-admin',
    avatar_color: '#f5b32e',
    avatar_image: makeAvatar('demo-admin', '#f5b32e'),
    pins: ['release-notes.md', 'architecture-diagram.png'],
    passkeys: [
      { id: 1, credential_id: 'demo-pk-mbp-admin', created_at: t - 40 * 86400, last_used_at: t - 3600, transports: ['internal'], name: 'MacBook Pro Touch ID' },
      { id: 2, credential_id: 'demo-pk-yk-admin', created_at: t - 20 * 86400, last_used_at: t - 86400, transports: ['usb'], name: 'YubiKey 5C' },
    ],
  })
  users.set('demo-user', {
    username: 'demo-user',
    created_at: t - 45 * 86400,
    is_admin: false,
    suspended_at: null,
    suspended_reason: null,
    token: 'demo-tok-user-0002',
    jwt: 'demo-jwt-user',
    avatar_color: '#38bdf8',
    avatar_image: makeAvatar('demo-user', '#38bdf8'),
    pins: ['deploy-checklist.txt'],
    passkeys: [
      { id: 3, credential_id: 'demo-pk-phone-user', created_at: t - 12 * 86400, last_used_at: t - 7200, transports: ['hybrid'], name: 'Phone Passkey' },
    ],
  })
  users.set('alex-ops', {
    username: 'alex-ops',
    created_at: t - 30 * 86400,
    is_admin: false,
    suspended_at: null,
    suspended_reason: null,
    token: 'demo-tok-alex-0003',
    jwt: 'demo-jwt-alex',
    avatar_color: '#a78bfa',
    avatar_image: makeAvatar('alex-ops', '#a78bfa'),
    pins: [],
    passkeys: [],
  })
  users.set('maya-suspended', {
    username: 'maya-suspended',
    created_at: t - 120 * 86400,
    is_admin: false,
    suspended_at: t - 7 * 86400,
    suspended_reason: 'Inactive demo seat',
    token: 'demo-tok-maya-0004',
    jwt: 'demo-jwt-maya',
    avatar_color: '#fb7185',
    avatar_image: makeAvatar('maya-suspended', '#fb7185'),
    pins: [],
    passkeys: [],
  })

  const webhooks: Array<AdminWebhook & { secret: string }> = [
    {
      id: 1,
      url: 'https://hooks.demo.internal/slack-alerts',
      events: ['file.uploaded', 'file.deleted', 'user.created'],
      enabled: true,
      secret_configured: true,
      secret_preview: 'whsec...demo1',
      secret: 'demo-secret-1',
      created_at: t - 60 * 86400,
      updated_at: t - 86400,
      updated_by: 'demo-admin',
    },
    {
      id: 2,
      url: 'https://hooks.demo.internal/siem-collector',
      events: ['file.uploaded', 'file.deleted', 'user.deleted'],
      enabled: true,
      secret_configured: true,
      secret_preview: 'whsec...demo2',
      secret: 'demo-secret-2',
      created_at: t - 18 * 86400,
      updated_at: t - 3600,
      updated_by: 'demo-admin',
    },
  ]

  const deliveries: WebhookDelivery[] = [
    { id: 105, webhook_id: 2, event: 'file.uploaded', status: 'failed', status_code: 503, error: 'Upstream collector unavailable (503)', created_at: t - 900, delivered_at: null, dismissed_at: null },
    { id: 104, webhook_id: 2, event: 'file.deleted', status: 'failed', status_code: 503, error: 'Upstream collector unavailable (503)', created_at: t - 3600, delivered_at: null, dismissed_at: null },
    { id: 103, webhook_id: 1, event: 'file.uploaded', status: 'delivered', status_code: 200, error: null, created_at: t - 1200, delivered_at: t - 1199, dismissed_at: null },
    { id: 102, webhook_id: 1, event: 'user.created', status: 'delivered', status_code: 200, error: null, created_at: t - 86400, delivered_at: t - 86399, dismissed_at: null },
    { id: 101, webhook_id: 1, event: 'file.uploaded', status: 'failed', status_code: 502, error: 'Temporary gateway timeout (resolved)', created_at: t - 3 * 86400, delivered_at: null, dismissed_at: null },
  ]

  const audit: AdminAuditEntry[] = [
    { id: 12, created_at: t - 600, actor: 'demo-admin', action: 'upload.create', target: 'release-notes.md', status: 'success', reason: null },
    { id: 11, created_at: t - 1200, actor: 'demo-user', action: 'upload.create', target: 'deploy-checklist.txt', status: 'success', reason: null },
    { id: 10, created_at: t - 1800, actor: 'demo-admin', action: 'webhook.deliver', target: 'https://hooks.demo.internal/siem-collector', status: 'failed', reason: 'HTTP 503' },
    { id: 9, created_at: t - 3600, actor: 'demo-admin', action: 'admin.settings.update', target: 'branding', status: 'success', reason: null },
    { id: 8, created_at: t - 7200, actor: 'demo-admin', action: 'upload.create', target: 'deploy-walkthrough.mp4', status: 'success', reason: null },
    { id: 7, created_at: t - 10800, actor: 'demo-admin', action: 'upload.create', target: 'sharex-capture-2026.png', status: 'success', reason: null },
    { id: 6, created_at: t - 28800, actor: 'demo-admin', action: 'user.suspend', target: 'maya-suspended', status: 'success', reason: 'Inactive demo seat' },
    { id: 5, created_at: t - 43200, actor: 'demo-admin', action: 'token.create', target: 'Presentation guest', status: 'success', reason: null },
    { id: 4, created_at: t - 60000, actor: 'alex-ops', action: 'upload.create', target: 'capacity-snapshot.png', status: 'success', reason: null },
    { id: 3, created_at: t - 86400, actor: 'demo-admin', action: 'user.create', target: 'alex-ops', status: 'success', reason: null },
    { id: 2, created_at: t - 120000, actor: 'demo-admin', action: 'webhook.create', target: 'https://hooks.demo.internal/slack-alerts', status: 'success', reason: null },
    { id: 1, created_at: t - 180000, actor: 'demo-admin', action: 'auth.login', target: 'demo-admin', status: 'success', reason: null },
  ]

  const registrationTokens: AdminRegistrationToken[] = [
    { token_ref: 'reg_demo_01', label: 'Presentation guest', created_at: t - 43200, expires_at: t + 7 * 86400, revoked_at: null, status: 'available', used_by: null, used_at: null },
    { token_ref: 'reg_demo_02', label: 'Ops onboarding', created_at: t - 30 * 86400, expires_at: t - 20 * 86400, revoked_at: null, status: 'used', used_by: 'alex-ops', used_at: t - 30 * 86400 + 180 },
    { token_ref: 'reg_demo_03', label: 'Old workshop invite', created_at: t - 60 * 86400, expires_at: t - 45 * 86400, revoked_at: null, status: 'expired', used_by: null, used_at: null },
  ]

  return {
    users,
    uploads,
    registrationTokens,
    settings: {
      app_name: 'yaemipaste',
      public_title: 'yaemipaste demo',
      base_api_url: '',
      registration_enabled: 'true',
      file_size_limit_bytes: '2147483648',
      file_size_limit_unlimited: 'false',
      upload_access_mode: 'private',
      passkeys_enabled: 'true',
      turnstile_enabled: 'false',
      turnstile_site_key: '',
      turnstile_secret_configured: 'false',
      accent_color: '',
      logo_type: 'preset',
      logo_preset: 'trash',
      branding_logo_data: '',
    },
    webhooks,
    deliveries,
    audit,
    nextAuditId: 13,
    nextWebhookId: 3,
    nextDeliveryId: 106,
    nextPasskeyId: 4,
    nextTokenId: 4,
    streamTokens: new Map(),
  }
}

function getState(): DemoState {
  if (!state) throw new Error('Demo runtime not initialized')
  return state
}

function recordAudit(actor: string | null, action: string, target: string | null, status = 'success', reason: string | null = null) {
  const s = getState()
  s.audit.unshift({
    id: s.nextAuditId++,
    created_at: nowSec(),
    actor,
    action,
    target,
    status,
    reason,
  })
}

function publicSettingsPayload(): PublicAdminSettings {
  const s = getState()
  const cfg = s.settings
  const limitBytes = Number(cfg.file_size_limit_bytes) || 0
  return {
    app_name: cfg.app_name || 'yaemipaste',
    public_title: cfg.public_title || 'yaemipaste demo',
    registration_enabled: cfg.registration_enabled === 'true',
    base_api_url: cfg.base_api_url || '',
    file_size_limit_bytes: limitBytes,
    file_size_limit_unlimited: cfg.file_size_limit_unlimited === 'true',
    upload_access_mode: cfg.upload_access_mode === 'public' ? 'public' : 'private',
    passkeys_enabled: cfg.passkeys_enabled === 'true',
    turnstile_site_key: '',
    turnstile_required: false,
    accent_color: cfg.accent_color || undefined,
    logo_type: cfg.logo_type || 'preset',
    logo_preset: cfg.logo_preset || 'trash',
    branding_logo_url: cfg.logo_type === 'upload' && cfg.branding_logo_data ? '/auth/admin/branding-logo' : undefined,
    branding_logo: cfg.logo_type === 'upload' && cfg.branding_logo_data ? cfg.branding_logo_data : undefined,
  }
}

function safeSettingsPayload(): AdminSettings {
  const s = getState()
  const { branding_logo_data, ...rest } = s.settings
  return {
    ...rest,
    branding_logo_url: rest.logo_type === 'upload' && branding_logo_data ? '/auth/admin/branding-logo' : '',
    branding_logo: rest.logo_type === 'upload' && branding_logo_data ? branding_logo_data : '',
  }
}

function computeWebhookHealth(webhookId: number) {
  const s = getState()
  const hook = s.webhooks.find((item) => item.id === webhookId)
  const rows = s.deliveries
    .filter((item) => item.webhook_id === webhookId)
    .sort((a, b) => b.id - a.id)
  const latestCompleted = rows.find((item) => item.status === 'delivered' || item.status === 'failed')
  const undismissedCount = rows.filter((item) => item.status === 'failed' && !item.dismissed_at).length
  const currentlyFailing = Boolean(hook?.enabled) && latestCompleted?.status === 'failed'
  return {
    currently_failing: currentlyFailing,
    undismissed_failure_count: undismissedCount,
    failures_dismissible: undismissedCount > 0 && !currentlyFailing,
    last_delivery_status: latestCompleted?.status ?? null,
    last_delivery_at: latestCompleted?.created_at ?? null,
    last_delivery_status_code: latestCompleted?.status_code ?? null,
    last_delivery_error: latestCompleted?.error ?? null,
  }
}

function computeWebhookFailureSummary(): WebhookFailureSummary {
  const s = getState()
  const failingIds: number[] = []
  const dismissibleIds: number[] = []
  let activeFailingCount = 0
  let dismissibleCount = 0
  for (const hook of s.webhooks) {
    const h = computeWebhookHealth(hook.id)
    if (h.undismissed_failure_count <= 0) continue
    if (h.currently_failing) {
      failingIds.push(hook.id)
      activeFailingCount += h.undismissed_failure_count
    } else {
      dismissibleIds.push(hook.id)
      dismissibleCount += h.undismissed_failure_count
    }
  }
  const hasOrphaned = s.deliveries.some(
    (d) => d.status === 'failed' && !d.dismissed_at && (d.webhook_id === null || !s.webhooks.some((w) => w.id === d.webhook_id)),
  )
  return {
    failing_webhook_ids: failingIds,
    dismissible_webhook_ids: dismissibleIds,
    active_failing_count: activeFailingCount,
    dismissible_count: dismissibleCount,
    total_undismissed: activeFailingCount + dismissibleCount,
    has_orphaned_failures: hasOrphaned,
    can_dismiss_all: activeFailingCount === 0 && (dismissibleCount > 0 || hasOrphaned),
    can_dismiss_resolved: dismissibleCount > 0 || hasOrphaned,
  }
}

function serializeAdminUpload(u: DemoUploadRecord): AdminUpload {
  return {
    path: u.path,
    owner: u.owner,
    file_name: u.file_name,
    display_name: u.display_name,
    uploader: u.uploader,
    source: u.source,
    size_bytes: u.size_bytes,
    created_at: u.created_at,
    expires_at: u.expires_at,
    expired: u.expired,
    content_type: u.content_type,
    password_salt: u.password_salt,
  }
}

function serializeAdminUser(u: DemoUserRecord): AdminUser {
  const s = getState()
  const owned = s.uploads.filter((item) => item.owner === u.username)
  const disk = owned.reduce((acc, item) => acc + item.size_bytes, 0)
  return {
    username: u.username,
    created_at: u.created_at,
    is_admin: u.is_admin,
    suspended_at: u.suspended_at,
    suspended_reason: u.suspended_reason,
    upload_token_preview: u.token ? `${u.token.slice(0, 8)}...${u.token.slice(-4)}` : '',
    upload_count: owned.length,
    disk_usage_bytes: disk,
  }
}

function userFromHeaders(headers: Headers): DemoUserRecord | null {
  const s = getState()
  const auth = (headers.get('Authorization') || headers.get('authorization') || '').trim()
  if (auth.toLowerCase().startsWith('bearer ')) {
    const jwt = auth.slice(7).trim()
    for (const user of s.users.values()) {
      if (user.jwt === jwt) return user
    }
  } else if (auth) {
    for (const user of s.users.values()) {
      if (user.token === auth) return user
    }
  }
  const fallbackJwt = getJwt().trim()
  if (fallbackJwt) {
    for (const user of s.users.values()) {
      if (user.jwt === fallbackJwt) return user
    }
  }
  const fallbackToken = getToken().trim()
  if (fallbackToken) {
    for (const user of s.users.values()) {
      if (user.token === fallbackToken) return user
    }
  }
  return null
}

function jsonResponse(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

async function blobRangeResponse(blob: Blob, contentType: string, rangeHeader: string | null, fileName?: string, download = false): Promise<Response> {
  const total = blob.size
  const headers: Record<string, string> = {
    'Content-Type': contentType || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  }
  if (download && fileName) {
    headers['Content-Disposition'] = `attachment; filename="${fileName.replace(/"/g, '')}"`
  }
  if (rangeHeader) {
    const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim())
    if (match) {
      const start = Number(match[1])
      const end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1
      if (start >= 0 && start <= end && start < total) {
        const sliced = blob.slice(start, end + 1, contentType)
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`
        headers['Content-Length'] = String(sliced.size)
        return new Response(sliced, { status: 206, headers })
      }
    }
  }
  headers['Content-Length'] = String(total)
  return new Response(blob, { status: 200, headers })
}

function findUploadByNameOrPath(nameOrPath: string): DemoUploadRecord | null {
  const s = getState()
  const clean = decodeURIComponent(nameOrPath).replace(/^\/+/, '').trim()
  if (!clean) return null
  return s.uploads.find((item) => item.path === clean || item.file_name === clean)
    ?? s.uploads.find((item) => encodeFileToken(item.file_name) === clean)
    ?? null
}

function seedEncryptedKeysForUser(username: string) {
  const s = getState()
  const origin = originUrl()
  for (const item of s.uploads) {
    if (item.owner === username && item.encryptedKey && item.encryptedMeta) {
      rememberEncryptedFile(item.file_name, item.encryptedKey, item.encryptedMeta, origin)
    }
  }
}

async function parseBodyJson(init?: RequestInit): Promise<Record<string, any>> {
  if (!init?.body) return {}
  if (typeof init.body === 'string') {
    try {
      return JSON.parse(init.body) as Record<string, any>
    } catch {
      return {}
    }
  }
  return {}
}

function storyboardManifest(fileName: string, adminPath?: string) {
  const spritePath = adminPath
    ? `/auth/admin/uploads/storyboard/sprite?path=${encodeURIComponent(adminPath)}&pt=demo`
    : `/preview/storyboard/${encodeURIComponent(fileName)}/sprite?pt=demo`
  return {
    supported: true,
    duration: 2.4,
    frame_count: DEMO_STORYBOARD_FRAMES.length,
    frame_width: 320,
    frame_height: 180,
    timestamps: DEMO_STORYBOARD_FRAMES.map((frame) => frame.timestamp),
    sprite_path: spritePath,
  }
}

async function handleApiRequest(url: URL, method: string, headers: Headers, init?: RequestInit): Promise<Response> {
  const s = getState()
  const path = url.pathname
  const norm = path.replace(/^\/api(?=\/|$)/, '') || '/'
  const user = userFromHeaders(headers)

  if (norm === '/' && method === 'GET') {
    return jsonResponse({ status: 'ok', message: 'yaemipaste demo api' })
  }

  if (norm === '/version' && method === 'GET') {
    return jsonResponse({ version: 'demo-main' })
  }

  if (norm === '/list' && method === 'GET') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    const files = s.uploads
      .filter((item) => item.owner === user.username)
      .sort((a, b) => b.created_at - a.created_at)
      .map((item) => {
        rememberResolvedFileName(item.file_name)
        return {
          file_name: item.file_name,
          file_size: item.size_bytes,
          expires_at_utc: item.expires_at ? new Date(item.expires_at * 1000).toISOString() : null,
          creation_date_utc: new Date(item.created_at * 1000).toISOString(),
          display_name: item.display_name,
          source: item.source,
          mime_type: item.content_type,
          password_salt: item.password_salt,
        }
      })
    return jsonResponse(files)
  }

  if (norm === '/pins') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    if (method === 'GET') return jsonResponse({ pins: user.pins })
    if (method === 'PUT') {
      const body = await parseBodyJson(init)
      user.pins = Array.isArray(body.pins) ? body.pins.map(String) : []
      return jsonResponse({ pins: user.pins })
    }
  }

  if (norm === '/token-owner' && method === 'GET') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    return jsonResponse({ username: user.username })
  }

  if (norm.startsWith('/resolve/') && method === 'GET') {
    const raw = norm.slice('/resolve/'.length)
    const found = findUploadByNameOrPath(raw)
    if (!found) return jsonResponse({ detail: 'File not found or expired' }, 404)
    return jsonResponse({ file_name: found.file_name, uploader: found.uploader, owner: found.owner })
  }

  if (norm.startsWith('/meta/') && method === 'GET') {
    const raw = norm.slice('/meta/'.length)
    const found = findUploadByNameOrPath(raw)
    if (!found) return jsonResponse({ detail: 'File not found or expired' }, 404)
    return jsonResponse({
      file_name: found.file_name,
      display_name: found.display_name,
      uploader: found.uploader,
      source: found.source,
      upload_date_utc: new Date(found.created_at * 1000).toISOString(),
      download_name: found.display_name,
      file_size: found.size_bytes,
      mime_type: found.content_type,
    })
  }

  if (norm.startsWith('/preview/thumb/') && method === 'GET') {
    const found = findUploadByNameOrPath(norm.slice('/preview/thumb/'.length))
    if (!found || !found.thumbBlob) return jsonResponse({ detail: 'Thumbnail unavailable' }, 404)
    return new Response(found.thumbBlob, { status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } })
  }

  if (norm.startsWith('/preview/storyboard/') && method === 'GET') {
    const rest = norm.slice('/preview/storyboard/'.length)
    if (rest.endsWith('/sprite')) {
      const target = rest.slice(0, -'/sprite'.length)
      const found = findUploadByNameOrPath(target)
      if (!found || !found.storyboardSpriteBlob) return jsonResponse({ detail: 'Storyboard unavailable' }, 404)
      return new Response(found.storyboardSpriteBlob, { status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } })
    }
    const found = findUploadByNameOrPath(rest)
    if (!found || !found.storyboardSupported) {
      return jsonResponse({ supported: false, duration: null, frame_count: 0, frame_width: 0, frame_height: 0, timestamps: [], sprite_path: null })
    }
    return jsonResponse(storyboardManifest(found.file_name))
  }

  if (norm.startsWith('/file/') && method === 'GET') {
    const parts = norm.slice('/file/'.length).split('/')
    const tokenPart = parts[0] ?? ''
    const found = findUploadByNameOrPath(tokenPart.split('+')[0] ?? '')
    if (!found) return jsonResponse({ detail: 'File not found' }, 404)
    const range = headers.get('Range') || headers.get('range')
    const download = parts[1] === 'download' || url.searchParams.get('download') === 'true'
    return blobRangeResponse(found.blob, found.content_type, range, found.display_name, download)
  }

  if (method === 'DELETE' && norm.length > 1) {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    const target = norm.slice(1)
    const found = findUploadByNameOrPath(target)
    if (!found) return jsonResponse({ detail: 'File not found' }, 404)
    if (found.owner !== user.username && !user.is_admin) return jsonResponse({ detail: 'Forbidden' }, 403)
    s.uploads = s.uploads.filter((item) => item.path !== found.path)
    user.pins = user.pins.filter((p) => p !== found.file_name)
    forgetEncryptedFile(found.file_name)
    recordAudit(user.username, 'upload.delete', found.file_name)
    return jsonResponse({ detail: 'Deleted' })
  }

  if (method === 'GET' && norm.length > 1) {
    const found = findUploadByNameOrPath(norm.slice(1))
    if (!found) return jsonResponse({ detail: 'File not found' }, 404)
    const range = headers.get('Range') || headers.get('range')
    const download = url.searchParams.get('download') === 'true'
    return blobRangeResponse(found.blob, found.content_type, range, found.display_name, download)
  }

  return jsonResponse({ detail: `Unhandled demo API route: ${method} ${path}` }, 404)
}

async function handleAuthRequest(url: URL, method: string, headers: Headers, init?: RequestInit): Promise<Response> {
  const s = getState()
  const path = url.pathname
  const sub = path.slice('/auth'.length) || '/'
  const user = userFromHeaders(headers)

  // Public branding & settings endpoints
  if (sub === '/admin/branding-meta' && method === 'GET') {
    return new Response(null, {
      status: 204,
      headers: {
        'X-Branding-Title': s.settings.public_title || 'yaemipaste demo',
        'X-Branding-Accent': s.settings.accent_color || '',
      },
    })
  }

  if (sub === '/admin/branding-logo' && method === 'GET') {
    if (!s.settings.branding_logo_data) return jsonResponse({ detail: 'Logo not set' }, 404)
    const res = await (originalFetch ?? globalThis.fetch)(s.settings.branding_logo_data)
    return new Response(await res.blob(), {
      status: 200,
      headers: { 'Content-Type': res.headers.get('Content-Type') || 'image/png', 'Cache-Control': 'no-store' },
    })
  }

  if (sub === '/admin/public-settings' && method === 'GET') {
    return jsonResponse(publicSettingsPayload())
  }

  if (sub === '/admin/claim/status' && method === 'GET') {
    return jsonResponse({ admin_exists: true, pending_claim: false, claim_available: false })
  }

  if (sub.startsWith('/avatar/') && method === 'GET') {
    const name = decodeURIComponent(sub.slice('/avatar/'.length))
    const found = Array.from(s.users.values()).find((u) => u.username === name || name.startsWith(u.username))
    const dataUrl = found?.avatar_image || makeAvatar(name, '#f5b32e')
    const svgText = dataUrl.includes(',') ? decodeURIComponent(dataUrl.split(',')[1]) : ''
    return new Response(svgText, { status: 200, headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' } })
  }

  // Auth login / register
  if (sub === '/login' && method === 'POST') {
    const body = await parseBodyJson(init)
    const uname = String(body.username ?? '').trim()
    const target = s.users.get(uname)
    if (!target) {
      return jsonResponse({ detail: 'Use Demo Admin or Demo User buttons to sign in.' }, 401)
    }
    if (target.suspended_at) {
      return jsonResponse({ detail: 'This demo account is suspended.' }, 403)
    }
    recordAudit(target.username, 'auth.login', target.username)
    return jsonResponse({
      access_token: target.jwt,
      paste_token: target.token,
      username: target.username,
      is_admin: target.is_admin,
    })
  }

  if (sub === '/register' && method === 'POST') {
    const body = await parseBodyJson(init)
    const uname = String(body.username ?? '').trim()
    if (!uname) return jsonResponse({ detail: 'Username is required' }, 400)
    if (s.users.has(uname)) return jsonResponse({ detail: 'Username already exists' }, 409)
    const newUser: DemoUserRecord = {
      username: uname,
      created_at: nowSec(),
      is_admin: false,
      suspended_at: null,
      suspended_reason: null,
      token: `demo-tok-${randomId(10)}`,
      jwt: `demo-jwt-${uname}-${randomId(8)}`,
      avatar_color: '#f5b32e',
      avatar_image: makeAvatar(uname, '#f5b32e'),
      pins: [],
      passkeys: [],
    }
    s.users.set(uname, newUser)
    recordAudit(uname, 'user.register', uname)
    return jsonResponse({
      detail: 'Demo account created (in-memory only)',
      access_token: newUser.jwt,
      paste_token: newUser.token,
      username: newUser.username,
      is_admin: false,
    })
  }

  if (sub === '/token/status' && method === 'POST') {
    return jsonResponse({ valid: Boolean(user) })
  }

  // Authenticated session endpoints
  if (sub === '/me' && method === 'GET') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    return jsonResponse({
      username: user.username,
      is_admin: user.is_admin,
      created_at: user.created_at,
      avatar_color: user.avatar_color,
      avatar_image: user.avatar_image,
      paste_token: user.token,
    })
  }

  if (sub === '/me/avatar' && method === 'PUT') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    const body = await parseBodyJson(init)
    if (typeof body.color === 'string' && body.color.trim()) {
      user.avatar_color = body.color.trim()
    }
    if (body.image === null) {
      user.avatar_image = makeAvatar(user.username, user.avatar_color)
    } else if (typeof body.image === 'string' && body.image.startsWith('data:image/')) {
      user.avatar_image = body.image
    }
    recordAudit(user.username, 'account.avatar.update', user.username)
    return jsonResponse({
      username: user.username,
      is_admin: user.is_admin,
      created_at: user.created_at,
      avatar_color: user.avatar_color,
      avatar_image: user.avatar_image,
      paste_token: user.token,
    })
  }

  if (sub === '/password/change' && method === 'POST') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    recordAudit(user.username, 'account.password.change', user.username)
    return jsonResponse({ detail: 'Password updated (simulated in demo mode)' })
  }

  if (sub === '/logout-all-devices' && method === 'POST') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    recordAudit(user.username, 'auth.logout_all', user.username)
    return jsonResponse({ detail: 'Sessions revoked (simulated in demo mode)' })
  }

  if (sub === '/sharex' && method === 'GET') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    return jsonResponse({
      Version: '16.1.0',
      Name: 'yaemipaste demo',
      DestinationType: 'ImageUploader, TextUploader, FileUploader',
      RequestMethod: 'POST',
      RequestURL: `${originUrl()}/api/`,
      Headers: { Authorization: user.token },
      Body: 'MultipartFormData',
      FileFormName: 'file',
      URL: '{json:url}',
    })
  }

  // Passkeys (mocked)
  if (sub === '/passkeys' && method === 'GET') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    return jsonResponse(user.passkeys)
  }

  if (sub.startsWith('/passkeys/') && method === 'PATCH') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    const id = Number(sub.slice('/passkeys/'.length))
    const body = await parseBodyJson(init)
    const pk = user.passkeys.find((item) => item.id === id)
    if (!pk) return jsonResponse({ detail: 'Passkey not found' }, 404)
    pk.name = String(body.name ?? '').trim() || 'Passkey'
    return jsonResponse(pk)
  }

  if (sub.startsWith('/passkeys/') && method === 'DELETE') {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    const id = Number(sub.slice('/passkeys/'.length))
    user.passkeys = user.passkeys.filter((item) => item.id !== id)
    return jsonResponse({ detail: 'Deleted' })
  }

  if (sub === '/passkeys/register/begin' || sub === '/passkeys/auth/begin') {
    return jsonResponse({ detail: 'Passkey ceremonies are simulated and disabled in demo mode.' }, 400)
  }

  // Admin endpoints
  if (sub.startsWith('/admin/')) {
    if (!user) return jsonResponse({ detail: 'Unauthorized' }, 401)
    if (!user.is_admin) return jsonResponse({ detail: 'Admin access required' }, 403)
    const adminPath = sub.slice('/admin'.length)

    if (adminPath === '/dashboard' && method === 'GET') {
      const usersList = Array.from(s.users.values()).map(serializeAdminUser)
      const totalDisk = s.uploads.reduce((acc, item) => acc + item.size_bytes, 0)
      const failedDeliveries = s.deliveries.filter((item) => item.status === 'failed' && !item.dismissed_at)
      const summary = computeWebhookFailureSummary()
      return jsonResponse({
        total_disk_usage_bytes: totalDisk,
        upload_count: s.uploads.length,
        user_count: s.users.size,
        suspended_user_count: Array.from(s.users.values()).filter((u) => Boolean(u.suspended_at)).length,
        admin_count: Array.from(s.users.values()).filter((u) => u.is_admin).length,
        users: usersList,
        recent_uploads: [...s.uploads].sort((a, b) => b.created_at - a.created_at).slice(0, 6).map(serializeAdminUpload),
        recent_audit: s.audit.slice(0, 8),
        failed_webhook_deliveries: failedDeliveries,
        webhook_failure_summary: summary,
        config_status: {
          mode: 'demo',
          storage: 'in-memory',
          persistence: 'disabled',
          passkeys_enabled: s.settings.passkeys_enabled === 'true',
          registration_enabled: s.settings.registration_enabled === 'true',
        },
        warnings: ['Running in demo mode with synthetic in-memory data. Changes reset on reload or Reset.'],
      })
    }

    if (adminPath === '/users' && method === 'GET') {
      return jsonResponse(Array.from(s.users.values()).map(serializeAdminUser))
    }

    if (adminPath === '/users' && method === 'POST') {
      const body = await parseBodyJson(init)
      const uname = String(body.username ?? '').trim()
      if (!uname) return jsonResponse({ detail: 'Username is required' }, 400)
      if (s.users.has(uname)) return jsonResponse({ detail: 'User already exists' }, 409)
      const tok = String(body.upload_token || `demo-tok-${randomId(10)}`)
      const created: DemoUserRecord = {
        username: uname,
        created_at: nowSec(),
        is_admin: Boolean(body.is_admin),
        suspended_at: null,
        suspended_reason: null,
        token: tok,
        jwt: `demo-jwt-${uname}-${randomId(8)}`,
        avatar_color: '#fb923c',
        avatar_image: makeAvatar(uname, '#fb923c'),
        pins: [],
        passkeys: [],
      }
      s.users.set(uname, created)
      recordAudit(user.username, 'user.create', uname)
      return jsonResponse({ detail: 'User created (demo)', username: uname, upload_token: tok })
    }

    if (adminPath.startsWith('/users/')) {
      const rest = adminPath.slice('/users/'.length).split('/')
      const targetName = decodeURIComponent(rest[0] ?? '')
      const target = s.users.get(targetName)
      if (!target) return jsonResponse({ detail: 'User not found' }, 404)

      if (rest.length === 1 && method === 'PATCH') {
        const body = await parseBodyJson(init)
        if (typeof body.is_admin === 'boolean') target.is_admin = body.is_admin
        if (typeof body.suspended === 'boolean') {
          target.suspended_at = body.suspended ? nowSec() : null
          target.suspended_reason = body.suspended ? (String(body.suspension_reason ?? '').trim() || 'Suspended in demo') : null
        }
        recordAudit(user.username, 'user.update', target.username)
        return jsonResponse({ detail: 'User updated' })
      }
      if (rest[1] === 'token' && method === 'POST') {
        const body = await parseBodyJson(init)
        target.token = String(body.token || `demo-tok-${randomId(10)}`)
        recordAudit(user.username, 'user.token.rotate', target.username)
        return jsonResponse({ detail: 'Token rotated', upload_token: target.token })
      }
      if (rest[1] === 'purge' && method === 'POST') {
        const removed = s.uploads.filter((item) => item.owner === target.username)
        const bytes = removed.reduce((acc, item) => acc + item.size_bytes, 0)
        s.uploads = s.uploads.filter((item) => item.owner !== target.username)
        recordAudit(user.username, 'user.uploads.purge', target.username)
        return jsonResponse({ detail: 'Uploads purged', bytes_removed: bytes })
      }
      if (rest[1] === 'uploads' && method === 'GET') {
        return jsonResponse(s.uploads.filter((item) => item.owner === target.username).map(serializeAdminUpload))
      }
      if (rest.length === 1 && method === 'DELETE') {
        if (target.username === 'demo-admin' || target.username === 'demo-user') {
          return jsonResponse({ detail: 'Built-in demo accounts cannot be deleted.' }, 400)
        }
        s.users.delete(target.username)
        s.uploads = s.uploads.filter((item) => item.owner !== target.username)
        recordAudit(user.username, 'user.delete', target.username)
        return jsonResponse({ detail: 'User deleted' })
      }
    }

    if (adminPath === '/registration-tokens' && method === 'GET') {
      return jsonResponse(s.registrationTokens)
    }
    if (adminPath === '/registration-tokens' && method === 'POST') {
      const body = await parseBodyJson(init)
      const label = String(body.label ?? 'Demo invite').trim() || 'Demo invite'
      const ttl = Number(body.ttl_seconds) || 0
      const tokenRef = `reg_demo_${String(s.nextTokenId++).padStart(2, '0')}`
      const plain = `demo-reg-${randomId(18)}`
      const expiresAt = ttl > 0 ? nowSec() + ttl : null
      s.registrationTokens.unshift({
        token_ref: tokenRef,
        label,
        created_at: nowSec(),
        expires_at: expiresAt,
        revoked_at: null,
        status: 'available',
        used_by: null,
        used_at: null,
      })
      recordAudit(user.username, 'token.create', label)
      return jsonResponse({ detail: 'Registration token created', token: plain, label, expires_at: expiresAt })
    }
    if (adminPath === '/registration-tokens/history' && method === 'DELETE') {
      const before = s.registrationTokens.length
      s.registrationTokens = s.registrationTokens.filter((item) => item.status === 'available')
      const removed = before - s.registrationTokens.length
      return jsonResponse({ detail: 'Token history cleared', removed })
    }
    if (adminPath.startsWith('/registration-tokens/') && method === 'DELETE') {
      const ref = decodeURIComponent(adminPath.slice('/registration-tokens/'.length))
      const found = s.registrationTokens.find((item) => item.token_ref === ref)
      if (!found) return jsonResponse({ detail: 'Token not found' }, 404)
      found.status = 'revoked'
      found.revoked_at = nowSec()
      recordAudit(user.username, 'token.revoke', found.label)
      return jsonResponse({ detail: 'Token revoked' })
    }

    if (adminPath === '/uploads' && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase()
      const owner = (url.searchParams.get('owner') ?? '').trim()
      const kind = (url.searchParams.get('kind') ?? '').trim().toLowerCase()
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1)
      const pageSize = Math.max(1, Math.min(100, Number(url.searchParams.get('page_size') ?? 15) || 15))
      const owners = Array.from(new Set(s.uploads.map((item) => item.owner))).sort()
      const filtered = s.uploads
        .filter((item) => {
          if (owner && owner !== 'all' && item.owner !== owner) return false
          if (q && !`${item.file_name} ${item.display_name} ${item.owner} ${item.source}`.toLowerCase().includes(q)) return false
          if (kind === 'image' && !item.content_type.startsWith('image/')) return false
          if (kind === 'video' && !item.content_type.startsWith('video/')) return false
          if (kind === 'text' && !item.content_type.startsWith('text/')) return false
          if (kind === 'encrypted' && !item.file_name.endsWith('.rpenc')) return false
          if (kind === 'expired' && !item.expired) return false
          return true
        })
        .sort((a, b) => b.created_at - a.created_at)
      const start = (page - 1) * pageSize
      return jsonResponse({
        items: filtered.slice(start, start + pageSize).map(serializeAdminUpload),
        total: filtered.length,
        owners,
        page,
        page_size: pageSize,
      })
    }

    if (adminPath === '/uploads/stream-token' && method === 'POST') {
      const body = await parseBodyJson(init)
      const target = String(body.path ?? '')
      const tok = `demo-stream-${randomId(10)}`
      s.streamTokens.set(tok, target)
      return jsonResponse({ stream_token: tok })
    }

    if (adminPath === '/uploads/thumb' && method === 'GET') {
      const found = findUploadByNameOrPath(url.searchParams.get('path') ?? '')
      if (!found || !found.thumbBlob) return jsonResponse({ detail: 'Thumbnail unavailable' }, 404)
      return new Response(found.thumbBlob, { status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } })
    }

    if (adminPath === '/uploads/storyboard/sprite' && method === 'GET') {
      const found = findUploadByNameOrPath(url.searchParams.get('path') ?? '')
      if (!found || !found.storyboardSpriteBlob) return jsonResponse({ detail: 'Storyboard unavailable' }, 404)
      return new Response(found.storyboardSpriteBlob, { status: 200, headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } })
    }

    if (adminPath === '/uploads/storyboard' && method === 'GET') {
      const found = findUploadByNameOrPath(url.searchParams.get('path') ?? '')
      if (!found || !found.storyboardSupported) {
        return jsonResponse({ supported: false, duration: null, frame_count: 0, frame_width: 0, frame_height: 0, timestamps: [], sprite_path: null })
      }
      return jsonResponse(storyboardManifest(found.file_name, found.path))
    }

    if (adminPath === '/uploads/content' && method === 'GET') {
      const found = findUploadByNameOrPath(url.searchParams.get('path') ?? '')
      if (!found) return jsonResponse({ detail: 'File not found' }, 404)
      const range = headers.get('Range') || headers.get('range')
      return blobRangeResponse(found.blob, found.content_type, range, found.display_name, false)
    }

    if (adminPath === '/uploads' && method === 'DELETE') {
      const found = findUploadByNameOrPath(url.searchParams.get('path') ?? '')
      if (!found) return jsonResponse({ detail: 'Upload not found' }, 404)
      s.uploads = s.uploads.filter((item) => item.path !== found.path)
      recordAudit(user.username, 'admin.upload.delete', found.file_name)
      return jsonResponse({ detail: 'Deleted', bytes_removed: found.size_bytes })
    }

    if (adminPath === '/uploads/bulk-delete' && method === 'POST') {
      const body = await parseBodyJson(init)
      const paths = Array.isArray(body.paths) ? body.paths.map(String) : []
      let deleted = 0
      let bytes = 0
      for (const p of paths) {
        const found = findUploadByNameOrPath(p)
        if (!found) continue
        s.uploads = s.uploads.filter((item) => item.path !== found.path)
        deleted += 1
        bytes += found.size_bytes
      }
      recordAudit(user.username, 'admin.upload.bulk_delete', `${deleted} item(s)`)
      return jsonResponse({ deleted, bytes_removed: bytes, errors: [] })
    }

    if (adminPath === '/uploads/purge-expired' && method === 'POST') {
      const expiredItems = s.uploads.filter((item) => item.expired)
      const bytes = expiredItems.reduce((acc, item) => acc + item.size_bytes, 0)
      s.uploads = s.uploads.filter((item) => !item.expired)
      recordAudit(user.username, 'admin.uploads.purge_expired', `${expiredItems.length} item(s)`)
      return jsonResponse({ deleted: expiredItems.length, bytes_removed: bytes })
    }

    if (adminPath === '/settings' && method === 'GET') {
      return jsonResponse(safeSettingsPayload())
    }

    if (adminPath === '/settings' && method === 'PUT') {
      const body = await parseBodyJson(init)
      if (typeof body.app_name === 'string') s.settings.app_name = body.app_name.trim() || 'yaemipaste'
      if (typeof body.public_title === 'string') s.settings.public_title = body.public_title.trim() || 'yaemipaste demo'
      if (typeof body.base_api_url === 'string') s.settings.base_api_url = body.base_api_url.trim()
      if (typeof body.registration_enabled === 'boolean') s.settings.registration_enabled = body.registration_enabled ? 'true' : 'false'
      if (typeof body.file_size_limit_bytes === 'number') s.settings.file_size_limit_bytes = String(Math.max(0, body.file_size_limit_bytes))
      if (typeof body.file_size_limit_unlimited === 'boolean') s.settings.file_size_limit_unlimited = body.file_size_limit_unlimited ? 'true' : 'false'
      if (body.upload_access_mode === 'public' || body.upload_access_mode === 'private') s.settings.upload_access_mode = body.upload_access_mode
      if (typeof body.passkeys_enabled === 'boolean') s.settings.passkeys_enabled = body.passkeys_enabled ? 'true' : 'false'
      if (typeof body.accent_color === 'string') s.settings.accent_color = body.accent_color.trim()
      if (typeof body.logo_type === 'string') s.settings.logo_type = body.logo_type.trim() || 'preset'
      if (typeof body.logo_preset === 'string') s.settings.logo_preset = body.logo_preset.trim() || 'trash'
      if (typeof body.branding_logo === 'string') s.settings.branding_logo_data = body.branding_logo.trim()
      recordAudit(user.username, 'admin.settings.update', 'settings')
      void usePublicSettings().refreshPublicSettings(true)
      return jsonResponse(safeSettingsPayload())
    }

    if (adminPath === '/webhooks' && method === 'GET') {
      return jsonResponse(s.webhooks.map(({ secret: _secret, ...hook }) => ({
        ...hook,
        ...computeWebhookHealth(hook.id),
      })))
    }

    if (adminPath === '/webhooks' && method === 'POST') {
      const body = await parseBodyJson(init)
      const id = s.nextWebhookId++
      const secret = typeof body.secret === 'string' ? body.secret.trim() : ''
      s.webhooks.push({
        id,
        url: String(body.url ?? '').trim() || `https://hooks.demo.internal/endpoint-${id}`,
        events: Array.isArray(body.events) && body.events.length ? body.events.map(String) : ['file.uploaded'],
        enabled: body.enabled !== false,
        secret_configured: Boolean(secret),
        secret_preview: secret ? `whsec...${secret.slice(-4)}` : null,
        secret,
        created_at: nowSec(),
        updated_at: nowSec(),
        updated_by: user.username,
      })
      recordAudit(user.username, 'webhook.create', String(body.url ?? id))
      return jsonResponse({ detail: 'Webhook created', id })
    }

    if (adminPath === '/webhooks/failures/dismiss' && method === 'POST') {
      let dismissed = 0
      const ts = nowSec()
      const blocked: number[] = []
      for (const hook of s.webhooks) {
        const h = computeWebhookHealth(hook.id)
        if (h.currently_failing) {
          blocked.push(hook.id)
          continue
        }
        for (const d of s.deliveries) {
          if (d.webhook_id === hook.id && d.status === 'failed' && !d.dismissed_at) {
            d.dismissed_at = ts
            dismissed += 1
          }
        }
      }
      recordAudit(user.username, 'webhook.failures.dismiss', `${dismissed} resolved`)
      return jsonResponse({
        detail: `Dismissed ${dismissed} resolved failure(s)`,
        dismissed,
        remaining_active_failures: computeWebhookFailureSummary().active_failing_count,
        blocked_webhook_ids: blocked,
      })
    }

    if (adminPath === '/webhooks/deliveries' && method === 'GET') {
      return jsonResponse([...s.deliveries].sort((a, b) => b.id - a.id))
    }

    if (adminPath.startsWith('/webhooks/')) {
      const rest = adminPath.slice('/webhooks/'.length).split('/')
      const id = Number(rest[0])
      const hook = s.webhooks.find((item) => item.id === id)
      if (!hook) return jsonResponse({ detail: 'Webhook not found' }, 404)

      if (rest.length === 1 && method === 'PATCH') {
        const body = await parseBodyJson(init)
        if (typeof body.url === 'string' && body.url.trim()) hook.url = body.url.trim()
        if (Array.isArray(body.events)) hook.events = body.events.map(String)
        if (typeof body.enabled === 'boolean') hook.enabled = body.enabled
        if (typeof body.secret === 'string' && body.secret.trim()) {
          hook.secret = body.secret.trim()
          hook.secret_configured = true
          hook.secret_preview = `whsec...${hook.secret.slice(-4)}`
        }
        hook.updated_at = nowSec()
        hook.updated_by = user.username
        recordAudit(user.username, 'webhook.update', hook.url)
        return jsonResponse({ detail: 'Webhook updated' })
      }

      if (rest.length === 1 && method === 'DELETE') {
        s.webhooks = s.webhooks.filter((item) => item.id !== id)
        recordAudit(user.username, 'webhook.delete', hook.url)
        return jsonResponse({ detail: 'Webhook deleted' })
      }

      if (rest[1] === 'test' && method === 'POST') {
        const deliveryId = s.nextDeliveryId++
        const ts = nowSec()
        s.deliveries.unshift({
          id: deliveryId,
          webhook_id: hook.id,
          event: 'webhook.test',
          status: 'delivered',
          status_code: 200,
          error: null,
          created_at: ts,
          delivered_at: ts,
          dismissed_at: null,
        })
        recordAudit(user.username, 'webhook.test', hook.url)
        return jsonResponse({
          detail: 'Simulated test delivery succeeded (HTTP 200)',
          delivered: true,
          status: 'delivered',
          status_code: 200,
          error: null,
          delivery_id: deliveryId,
        })
      }

      if (rest[1] === 'dismiss-failures' && method === 'POST') {
        const h = computeWebhookHealth(hook.id)
        if (h.currently_failing) {
          return jsonResponse({ detail: 'Run a passing test before dismissing an actively failing webhook.' }, 409)
        }
        let dismissed = 0
        const ts = nowSec()
        for (const d of s.deliveries) {
          if (d.webhook_id === hook.id && d.status === 'failed' && !d.dismissed_at) {
            d.dismissed_at = ts
            dismissed += 1
          }
        }
        recordAudit(user.username, 'webhook.failures.dismiss', hook.url)
        return jsonResponse({ detail: 'Resolved failures dismissed', dismissed, webhook_id: hook.id })
      }
    }

    if (adminPath === '/audit' && method === 'GET') {
      return jsonResponse(s.audit)
    }
  }

  return jsonResponse({ detail: `Unhandled demo auth route: ${method} ${path}` }, 404)
}

async function simulateUpload(
  form: FormData,
  headers: Record<string, string>,
  onProgress?: (progress: DemoUploadProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  const s = getState()
  const hdrs = new Headers(headers)
  const user = userFromHeaders(hdrs)
  if (!user && s.settings.upload_access_mode !== 'public') {
    throw new Error('Sign in with Demo Admin or Demo User to upload.')
  }
  const fileEntry = form.get('file')
  if (!(fileEntry instanceof File)) throw new Error('No file selected')
  if (fileEntry.size > MAX_DEMO_UPLOAD_BYTES) {
    throw new Error('Demo uploads are limited to 25 MiB in browser memory.')
  }

  let keepFileName = true
  let originalName = fileEntry.name || 'paste.txt'
  let passwordSalt: string | null = null
  const metaRaw = form.get('meta')
  if (typeof metaRaw === 'string') {
    try {
      const meta = JSON.parse(metaRaw) as Record<string, unknown>
      if (typeof meta.keepFileName === 'boolean') keepFileName = meta.keepFileName
      if (typeof meta.originalName === 'string' && meta.originalName.trim()) originalName = meta.originalName.trim()
      if (typeof meta.passwordSalt === 'string' && meta.passwordSalt.trim()) passwordSalt = meta.passwordSalt.trim()
    } catch {
      // ignore invalid meta
    }
  }

  const sleepStep = (ms: number) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload cancelled', 'AbortError'))
      return
    }
    const timer = globalThis.setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      globalThis.clearTimeout(timer)
      reject(new DOMException('Upload cancelled', 'AbortError'))
    }, { once: true })
  })

  onProgress?.({ phase: 'uploading', percent: 22 })
  await sleepStep(90)
  onProgress?.({ phase: 'uploading', percent: 61 })
  await sleepStep(100)
  onProgress?.({ phase: 'uploading', percent: 94 })
  await sleepStep(80)
  onProgress?.({ phase: 'processing', percent: 100 })

  const safeBase = originalName.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/-+/g, '-')
  const extMatch = safeBase.match(/(\.[a-zA-Z0-9]{1,8}(?:\.rpenc)?)$/)
  const ext = extMatch ? extMatch[1] : ''
  const fileName = keepFileName && !s.uploads.some((item) => item.file_name === safeBase)
    ? safeBase
    : `${randomId(8)}${ext}`

  const mimeType = fileEntry.type || (fileName.endsWith('.rpenc') ? 'application/octet-stream' : 'text/plain')
  const owner = user?.username ?? 'demo-user'
  const expiresAt = parseExpirySeconds(hdrs.get('expire'))
  const record: DemoUploadRecord = {
    path: `${owner}/${fileName}`,
    owner,
    file_name: fileName,
    display_name: originalName,
    uploader: owner,
    source: 'WebUI',
    size_bytes: fileEntry.size,
    created_at: nowSec(),
    expires_at: expiresAt,
    expired: false,
    content_type: mimeType,
    password_salt: passwordSalt,
    blob: fileEntry,
    blobUrl: safeObjectUrl(fileEntry),
    thumbBlob: mimeType.startsWith('image/') ? fileEntry : (mimeType.startsWith('video/') ? cachedVideoThumbBlob : null),
    storyboardSpriteBlob: mimeType.startsWith('video/') ? cachedStoryboardSpriteBlob : null,
    storyboardSupported: mimeType.startsWith('video/'),
    encryptedKey: null,
    encryptedMeta: null,
  }
  s.uploads.unshift(record)
  rememberResolvedFileName(fileName)
  recordAudit(owner, 'upload.create', fileName)
  return `${originUrl()}/${encodeURIComponent(fileName)}`
}

function resolveDirectMediaUrl(fileNameOrPath: string): string | null {
  if (!state) return null
  const found = findUploadByNameOrPath(fileNameOrPath)
  return found?.blobUrl || null
}

async function loginAsDemoRole(role: DemoRole): Promise<void> {
  const s = getState()
  const target = role === 'admin' ? s.users.get('demo-admin') : s.users.get('demo-user')
  if (!target) throw new Error('Demo account unavailable')
  saveAuthSession({
    access_token: target.jwt,
    paste_token: target.token,
    username: target.username,
    is_admin: target.is_admin,
  }, true)
  seedEncryptedKeysForUser(target.username)
  recordAudit(target.username, 'auth.login', target.username)
  notifySessionMeInvalidate()
}

async function switchDemoRole(role: DemoRole): Promise<void> {
  clearAuthTokens()
  await loginAsDemoRole(role)
}

async function resetDemoData(): Promise<void> {
  const currentJwt = getJwt().trim()
  const currentRole: DemoRole | null = currentJwt === 'demo-jwt-admin'
    ? 'admin'
    : currentJwt === 'demo-jwt-user'
      ? 'user'
      : null
  revokeAllBlobUrls(state)
  state = await createSeededState()
  if (currentRole) {
    await loginAsDemoRole(currentRole)
  }
  await usePublicSettings().refreshPublicSettings(true)
}

function installFetchInterceptor() {
  if (fetchInstalled || typeof globalThis.fetch !== 'function') return
  fetchInstalled = true
  originalFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url
    if (/^(?:blob:|data:)/i.test(rawUrl)) {
      return originalFetch!(input, init)
    }
    const parsed = new URL(rawUrl, originUrl())
    if (parsed.origin !== originUrl()) {
      return jsonResponse({ detail: 'External network requests are disabled in demo mode.' }, 403)
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value))
    }

    const p = parsed.pathname
    if (p.startsWith('/auth/')) {
      return handleAuthRequest(parsed, method, headers, init)
    }
    if (p.startsWith('/api/') || p === '/api' || p.startsWith('/resolve/') || /^\/file\/[^/]+\/raw$/.test(p)) {
      return handleApiRequest(parsed, method, headers, init)
    }
    return originalFetch!(input, init)
  }
}

export async function installDemoRuntime(): Promise<void> {
  if (!state) {
    state = await createSeededState()
  }
  installFetchInterceptor()
  registerDemoRuntimeHooks({
    uploadForm: simulateUpload,
    resolveDirectMediaUrl,
    loginAsDemoRole,
    switchDemoRole,
    resetDemoData,
  })
  const jwt = getJwt().trim()
  if (jwt === 'demo-jwt-admin') seedEncryptedKeysForUser('demo-admin')
  else if (jwt === 'demo-jwt-user') seedEncryptedKeysForUser('demo-user')
}
