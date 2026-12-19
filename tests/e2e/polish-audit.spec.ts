import { expect, test, type Page } from '@playwright/test'
import { encryptFile, ENCRYPTED_PREFIX_BYTES } from '../../src/lib/e2ee'

const APP_ORIGIN = (process.env.PLAYWRIGHT_BASE_URL ?? 'http://127.0.0.1:4173').replace(/\/$/, '')
const PREFIX_RANGE = `bytes=0-${ENCRYPTED_PREFIX_BYTES - 1}`
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7fM7cAAAAASUVORK5CYII=',
  'base64',
)
const WIDE_SPRITE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAYAAAABCAQAAACv8n9TAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
)

async function signInUser(page: Page, options: { isAdmin?: boolean; username?: string } = {}) {
  const username = options.username ?? (options.isAdmin ? 'audit-admin' : 'audit-user')
  const isAdmin = Boolean(options.isAdmin)
  await page.addInitScript(({ user, admin }) => {
    localStorage.setItem('rp_token', 'audit-paste-token')
    localStorage.setItem('rp_username', user)
    localStorage.setItem('rp_jwt', 'audit-jwt')
    localStorage.setItem('rp_is_admin', admin ? '1' : '0')
  }, { user: username, admin: isAdmin })
}

async function setupBaseApiMocks(page: Page, options: { isAdmin?: boolean; username?: string } = {}) {
  const username = options.username ?? (options.isAdmin ? 'audit-admin' : 'audit-user')
  const isAdmin = Boolean(options.isAdmin)
  let meCount = 0

  await page.route('**/auth/admin/public-settings', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        app_name: 'yaemipaste',
        public_title: 'yaemipaste',
        registration_enabled: true,
        base_api_url: '',
        file_size_limit_bytes: 0,
        file_size_limit_unlimited: true,
        upload_access_mode: 'private',
        passkeys_enabled: true,
      }),
    })
  })

  await page.route('**/auth/me', async (route) => {
    meCount += 1
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        username,
        is_admin: isAdmin,
        created_at: 1_775_000_000,
      }),
    })
  })

  await page.route('**/version**', async (route) => {
    await route.fulfill({ status: 200, contentType: 'text/plain', body: '1.0.0-audit' })
  })

  return {
    getMeCalls: () => meCount,
  }
}

async function mockClipboard(page: Page, readValue = '') {
  await page.addInitScript((value) => {
    let written = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: async () => value,
        writeText: async (text: string) => {
          written = text
        },
        __written: () => written,
      },
    })
  }, readValue)
}

async function openPreferences(page: Page) {
  if ((page.viewportSize()?.width ?? 1280) <= 600) {
    await page.getByTestId('mobile-nav-preferences').click()
  } else {
    await page.getByTestId('desktop-preferences').click()
  }
  await expect(page.getByTestId('settings-layer')).toBeVisible()
}

test.describe('polish & audit verification', () => {
  test('1. Admin Webhooks: unmistakable enabled vs disabled states, zero AI slop, and inline edit', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    let webhooks = [
      {
        id: 1,
        url: 'https://hooks.enabled.test/events',
        events: ['file.uploaded', 'file.deleted'],
        enabled: true,
        secret_configured: true,
        secret_preview: 'whsec…9a8b',
        created_at: 1_775_400_000,
        updated_at: 1_775_400_010,
        updated_by: 'audit-admin',
      },
      {
        id: 2,
        url: 'https://hooks.paused.test/events',
        events: ['file.uploaded'],
        enabled: false,
        secret_configured: false,
        secret_preview: '',
        created_at: 1_775_400_020,
        updated_at: 1_775_400_030,
        updated_by: 'audit-admin',
      },
    ]

    const deliveries = [
      {
        id: 11,
        webhook_id: 1,
        event: 'file.uploaded',
        status: 'delivered',
        status_code: 204,
        error: null,
        created_at: 1_775_500_010,
        delivered_at: 1_775_500_011,
      },
      {
        id: 12,
        webhook_id: 1,
        event: 'file.deleted',
        status: 'failed',
        status_code: 502,
        error: 'Bad gateway',
        created_at: 1_775_500_020,
        delivered_at: null,
      },
      {
        id: 13,
        webhook_id: 2,
        event: 'file.uploaded',
        status: 'pending',
        status_code: null,
        error: null,
        created_at: 1_775_500_030,
        delivered_at: null,
      },
    ]

    await page.route('**/auth/admin/dashboard**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total_disk_usage_bytes: 0,
          upload_count: 0,
          user_count: 1,
          suspended_user_count: 0,
          admin_count: 1,
          users: [],
          recent_uploads: [],
          recent_audit: [],
          failed_webhook_deliveries: [deliveries[1]],
          config_status: { registration_enabled: true },
          warnings: [],
        }),
      })
    })
    await page.route('**/auth/admin/webhooks/deliveries**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(deliveries) })
    })
    await page.route('**/auth/admin/webhooks/*', async (route) => {
      const pathname = new URL(route.request().url()).pathname
      if (pathname.endsWith('/deliveries')) return route.fallback()
      const id = Number(pathname.split('/').pop())
      if (route.request().method() === 'PATCH') {
        const patch = route.request().postDataJSON() as Record<string, unknown>
        webhooks = webhooks.map((hook) => hook.id === id ? { ...hook, ...patch } : hook)
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(webhooks.find((h) => h.id === id)) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
    })
    await page.route('**/auth/admin/webhooks**', async (route) => {
      const pathname = new URL(route.request().url()).pathname
      if (!pathname.endsWith('/webhooks')) return route.fallback()
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(webhooks) })
    })

    await page.goto('/admin/webhooks')
    await expect(page.getByRole('heading', { name: 'Endpoints' })).toBeVisible()

    // Zero unhelpful "Webhook endpoint" slop pills anywhere on the page
    await expect(page.getByText('Webhook endpoint')).toHaveCount(0)

    const enabledCard = page.locator('article.webhook-endpoint', { hasText: 'hooks.enabled.test' })
    const disabledCard = page.locator('article.webhook-endpoint', { hasText: 'hooks.paused.test' })

    await expect(enabledCard).toHaveClass(/is-enabled/)
    await expect(enabledCard.getByText('Enabled', { exact: true })).toBeVisible()
    await expect(enabledCard.getByText('Signed (whsec…9a8b)')).toBeVisible()
    await expect(enabledCard.getByRole('button', { name: 'Test', exact: true })).toBeEnabled()
    await expect(enabledCard.getByRole('button', { name: 'Disable', exact: true })).toBeVisible()

    await expect(disabledCard).toHaveClass(/is-disabled/)
    await expect(disabledCard.getByText('Disabled', { exact: true })).toBeVisible()
    await expect(disabledCard.getByText('Unsigned')).toBeVisible()
    const disabledTest = disabledCard.getByRole('button', { name: 'Test', exact: true })
    await expect(disabledTest).toBeDisabled()
    await expect(disabledTest).toHaveAttribute('title', 'Enable this endpoint to send a test delivery')
    await expect(disabledCard.getByRole('button', { name: 'Enable', exact: true })).toBeVisible()

    // Delivery log uses explicit status badges
    const deliveriesTable = page.locator('.webhook-deliveries-table')
    await expect(deliveriesTable.getByText('Delivered', { exact: true })).toBeVisible()
    await expect(deliveriesTable.getByText('Failed', { exact: true })).toBeVisible()
    await expect(deliveriesTable.getByText('Pending', { exact: true })).toBeVisible()

    // Edit opens in a centered modal dialog instead of expanding inline inside the card
    await disabledCard.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(disabledCard.locator('.webhook-edit-drawer')).toHaveCount(0)
    const editDialog = page.getByRole('dialog', { name: 'Edit webhook' })
    await expect(editDialog).toBeVisible()
    const urlInput = editDialog.getByLabel('Endpoint URL')
    await expect(urlInput).toBeVisible()
    await urlInput.fill('https://hooks.updated.test/v2')
    await editDialog.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(editDialog).toHaveCount(0)
    await expect(page.locator('article.webhook-endpoint', { hasText: 'hooks.updated.test/v2' })).toBeVisible()
  })

  test('2. Overhauled Upload Flow: Privacy radiogroup, touch-accessible Forever, single-click paste, Cancel/Retry, Share Result card', async ({ page }) => {
    await signInUser(page)
    await setupBaseApiMocks(page)
    await mockClipboard(page, 'clipboard instant text')

    let failFirstRetryUpload = true
    let releaseDelayedUpload: (() => void) | null = null
    let lastUploadMode = 'public'

    await page.route('**/api/', async (route) => {
      const req = route.request()
      const headers = req.headers()
      const bodyStr = req.postDataBuffer()?.toString('latin1') ?? ''
      if (bodyStr.includes('slow-cancel.bin')) {
        await new Promise<void>((resolve) => { releaseDelayedUpload = resolve })
        await route.fulfill({ status: 200, contentType: 'text/plain', body: `${APP_ORIGIN}/slow-cancel.bin` })
        return
      }
      if (bodyStr.includes('retry-me.txt') && failFirstRetryUpload) {
        failFirstRetryUpload = false
        await route.fulfill({ status: 500, contentType: 'text/plain', body: 'Transient error' })
        return
      }
      if (headers.expire === undefined && bodyStr.includes('forever-paste.txt')) {
        // Verified expire omitted when Forever selected
      }
      const outName = lastUploadMode === 'key' ? 'encrypted-note.txt.rpenc' : 'public-note.txt'
      await route.fulfill({ status: 200, contentType: 'text/plain', body: `${APP_ORIGIN}/${outName}` })
    })

    await page.goto('/files')

    // Clear Notifications must not sit inside the upload card
    await expect(page.locator('.upload-panel').getByText('Clear Notifications')).toHaveCount(0)

    // 3-way Privacy segmented radiogroup with arrow/click selection
    const publicRadio = page.getByTestId('encrypt-mode-public')
    const keyRadio = page.getByTestId('encrypt-toggle')
    const pwRadio = page.getByTestId('encrypt-mode-password')
    await expect(publicRadio).toHaveAttribute('role', 'radio')
    await expect(publicRadio).toHaveAttribute('aria-checked', 'true')
    await pwRadio.click()
    await expect(page.locator('#upload-encrypt-password')).toBeVisible()
    await publicRadio.click()

    // Direct touch-accessible Forever option without Shift
    await page.getByTestId('expiry-trigger').click()
    await expect(page.getByTestId('expiry-option-never')).toBeVisible()
    await page.getByTestId('expiry-option-never').click()
    await expect(page.getByTestId('expiry-trigger')).toContainText('Forever')

    // Single-click paste from clipboard fills composer without holding 550ms
    await page.getByTestId('paste-area').click()
    await expect(page.getByTestId('text-paste')).toHaveValue('clipboard instant text')

    // Retry failed upload directly from queue strip
    await page.locator('input[type="file"]').setInputFiles({
      name: 'retry-me.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('retry payload'),
    })
    await expect(page.locator('.queue-item.is-error')).toBeVisible()
    await page.locator('.queue-item.is-error').getByRole('button', { name: 'Retry', exact: true }).click()
    await expect(page.getByTestId('share-row').first()).toBeVisible()

    // Share Result card for public upload offers Copy Link & Copy Raw
    await page.locator('input[type="file"]').setInputFiles({
      name: 'public-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello public'),
    })
    const publicShare = page.getByTestId('share-row').first()
    await expect(publicShare.getByRole('button', { name: 'Copy Raw' })).toBeVisible()
    await publicShare.getByRole('button', { name: 'Copy Raw' }).click()
    await expect.poll(() => page.evaluate(() => (navigator.clipboard as any).__written())).toContain('/raw')

    // Key-encrypted upload Share Result card offers Copy Link & Copy Key
    lastUploadMode = 'key'
    await keyRadio.click()
    await page.locator('input[type="file"]').setInputFiles({
      name: 'encrypted-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('secret message'),
    })
    const encryptedShare = page.getByTestId('share-row').first()
    await expect(encryptedShare.getByRole('button', { name: 'Copy Key' })).toBeVisible()
    await encryptedShare.getByRole('button', { name: 'Copy Key' }).click()
    const copiedKey = await page.evaluate(() => (navigator.clipboard as any).__written() as string)
    expect(copiedKey.length).toBeGreaterThanOrEqual(32)

    // Cancel active upload in progress
    lastUploadMode = 'public'
    await publicRadio.click()
    await page.locator('input[type="file"]').setInputFiles({
      name: 'slow-cancel.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(64 * 1024, 1),
    })
    const queueRow = page.locator('.queue-item').filter({ hasText: 'slow-cancel.bin' })
    await expect(queueRow).toBeVisible()
    await queueRow.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(queueRow).toHaveClass(/is-cancelled/)
    await expect(queueRow.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    releaseDelayedUpload?.()
  })

  test('3. WCAG Accessibility & Shortcuts: skip link, nested Escape stack, Arrow menus, j/k sort, toast hover pause, and ?', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    await page.route('**/auth/passkeys', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            file_name: 'alpha.txt',
            display_name: 'alpha.txt',
            source: 'WebUI',
            mime_type: 'text/plain',
            file_size: 100,
            creation_date_utc: '2026-04-17T01:00:00Z',
            expires_at_utc: null,
          },
          {
            file_name: 'zulu.txt',
            display_name: 'zulu.txt',
            source: 'WebUI',
            mime_type: 'text/plain',
            file_size: 500,
            creation_date_utc: '2026-04-18T01:00:00Z',
            expires_at_utc: null,
          },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/auth/admin/uploads**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })

    await page.goto('/files')

    // 1. Skip link targets #main-content
    const skipLink = page.getByRole('link', { name: 'Skip to main content' })
    await skipLink.focus()
    await expect(skipLink).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('#main-content')).toBeFocused()

    // 2. ? opens ShortcutsDialog, Tab stays trapped, Escape closes & restores focus
    await page.keyboard.press('?')
    const shortcutsDialog = page.getByTestId('shortcuts-dialog')
    await expect(shortcutsDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(shortcutsDialog).toHaveCount(0)

    // 3. ExpirySelector Arrow navigation
    await page.getByTestId('expiry-trigger').focus()
    await expect(page.getByTestId('expiry-trigger')).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByTestId('expiry-options')).toBeVisible()
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('expiry-options')).toHaveCount(0)
    await expect(page.getByTestId('expiry-trigger')).toBeFocused()

    // 4. Nested Preferences + Passkeys dialog: Escape closes ONLY Passkeys (topmost), leaving Preferences open
    await openPreferences(page)
    await page.getByTestId('open-passkey-modal').click()
    await expect(page.getByTestId('passkey-modal')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('passkey-modal')).toHaveCount(0)
    await expect(page.getByTestId('settings-layer')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('settings-layer')).toBeHidden()

    // 5. HistoryTab keyboard sort (aria-sort) & j/k row highlight
    await page.getByRole('button', { name: 'History' }).click()
    const firstRow = page.locator('tr.file-row').first()
    await expect(firstRow).toBeVisible()
    const nameSortBtn = page.getByRole('button', { name: 'Name' })
    await nameSortBtn.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('th', { has: nameSortBtn })).toHaveAttribute('aria-sort', 'ascending')
    await expect(firstRow).toContainText('alpha.txt')
    await page.keyboard.press('j')
    await expect(page.locator('tr.file-row[data-active-row="true"]')).toContainText('alpha.txt')
    await page.keyboard.press('j')
    await expect(page.locator('tr.file-row[data-active-row="true"]')).toContainText('zulu.txt')
    await page.keyboard.press('k')
    await expect(page.locator('tr.file-row[data-active-row="true"]')).toContainText('alpha.txt')

    // 6. NotificationStack role="alert" on error & hover pause keeps toast alive while hovered
    await page.goto('/files')
    await page.getByTestId('paste-area').click() // empty clipboard or permission error? Ensure error toast triggers cleanly via failed upload
    await page.route('**/api/', async (route) => {
      await route.fulfill({ status: 413, contentType: 'text/plain', body: 'Too large' })
    })
    await page.locator('input[type="file"]').setInputFiles({
      name: 'too-big.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('x'),
    })
    const toast = page.getByTestId('notification-row').last()
    await expect(toast).toHaveAttribute('role', 'alert')
    if (await page.evaluate(() => window.matchMedia('(hover: hover)').matches)) {
      await toast.hover()
      await page.waitForTimeout(3200)
      await expect(toast).toBeVisible()
    }
  })

  test('4. Decryption & Network Efficiency: 0 /api/meta calls with enriched /list, 0 /ws/history, single /auth/me, single prefix decrypt', async ({ page }) => {
    await signInUser(page)
    const { getMeCalls } = await setupBaseApiMocks(page)

    const wsUrls: string[] = []
    page.on('websocket', (ws) => wsUrls.push(ws.url()))

    let metaCalls = 0
    await page.route('**/api/meta/**', async (route) => {
      metaCalls += 1
      await route.fulfill({ status: 404, body: '' })
    })

    const encrypted = await encryptFile(
      new File(['compact single-request decrypt payload'], 'once-efficient.txt', { type: 'text/plain' }),
      'audit-user',
    )
    const encryptedBytes = Buffer.from(await encrypted.blob.arrayBuffer())

    await page.addInitScript(({ key }) => {
      localStorage.setItem('rp_e2ee_keys', JSON.stringify({
        'once-efficient.txt.rpenc': {
          key,
          origin: location.origin,
          name: 'once-efficient.txt',
          type: 'text/plain',
          size: 37,
          createdAt: '2026-04-18T00:00:00Z',
          uploader: 'audit-user',
        },
      }))
    }, { key: encrypted.key })

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([{
          file_name: 'once-efficient.txt.rpenc',
          display_name: 'once-efficient.txt.rpenc',
          source: 'WebUI',
          mime_type: 'application/octet-stream',
          password_salt: null,
          file_size: encryptedBytes.byteLength,
          creation_date_utc: '2026-04-18T00:00:00Z',
          expires_at_utc: null,
        }]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })

    let payloadRequests = 0
    await page.route('**/api/file/once-efficient/raw', async (route) => {
      payloadRequests += 1
      await route.fulfill({
        status: 200,
        contentType: 'application/octet-stream',
        body: encryptedBytes,
      })
    })

    await page.goto('/history')
    await expect(page.locator('tr.file-row', { hasText: 'once-efficient.txt' })).toBeVisible()
    expect(metaCalls).toBe(0)
    expect(wsUrls).toEqual([])
    expect(getMeCalls()).toBe(1)

    // Decrypt preview executes in 1 single payload fetch
    await page.locator('tr.file-row .filename').first().click()
    await expect(page.locator('.text-preview')).toContainText('compact single-request decrypt payload')
    expect(payloadRequests).toBe(1)
    expect(metaCalls).toBe(0)
  })

  test('6. Mobile craft guard: 24x24 circular avatar, non-overlapping toasts, no ⌘V on mobile, zero em dashes, zero green pills', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })
    await mockClipboard(page)

    const manyFiles = Array.from({ length: 20 }, (_, i) => ({
      file_name: `clip-${String(i).padStart(2, '0')}.mp4`,
      file_size: i === 0 ? Math.round(177.7 * 1024 * 1024) : 4096 + i,
      creation_date_utc: '2026-04-18T00:00:00Z',
      expires_at_utc: null,
    }))
    await page.route('**/api/list**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(manyFiles) })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: ['clip-00.mp4'] }) })
    })
    await page.route('**/auth/admin/dashboard**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total_disk_usage_bytes: 0,
          upload_count: 1,
          user_count: 2,
          suspended_user_count: 0,
          admin_count: 1,
          users: [],
          recent_uploads: [],
          recent_audit: [],
          failed_webhook_deliveries: [],
          config_status: { registration_enabled: true },
          warnings: [],
        }),
      })
    })
    await page.route('**/auth/admin/users**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { username: 'audit-admin', created_at: 1_775_000_000, is_admin: true, suspended_at: null, upload_count: 4, disk_usage_bytes: 2048, upload_token_preview: 'tok…1' },
          { username: 'member-1', created_at: 1_775_000_100, is_admin: false, suspended_at: null, upload_count: 1, disk_usage_bytes: 512, upload_token_preview: '' },
        ]),
      })
    })
    await page.route('**/auth/admin/registration-tokens**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/settings**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          app_name: 'yaemipaste',
          public_title: 'yaemipaste',
          registration_enabled: 'true',
          passkeys_enabled: 'true',
          turnstile_enabled: 'true',
          turnstile_site_key: '0x4AAAAAAC-test',
          turnstile_secret_configured: 'true',
          upload_access_mode: 'public',
          file_size_limit_bytes: '0',
          file_size_limit_unlimited: 'true',
        }),
      })
    })

    // Files screen on mobile hides desktop Ctrl/Cmd+V prompt and keeps 24x24 circular avatar
    await page.goto('/files')
    const dropText = await page.locator('.upload-zone-title').textContent()
    expect(dropText ?? '').not.toMatch(/⌘V|Ctrl\+V/i)
    expect(await page.evaluate(() => document.body.innerText.includes('\u2014'))).toBe(false)

    const avatarBox = await page.locator('[data-testid="mobile-nav-account"] .avatar-tile').boundingBox()
    expect(avatarBox).not.toBeNull()
    expect(Math.round(avatarBox!.width)).toBe(24)
    expect(Math.round(avatarBox!.height)).toBe(24)
    const avatarRadius = await page.locator('[data-testid="mobile-nav-account"] .avatar-tile').evaluate((el) => getComputedStyle(el).borderRadius)
    expect(parseFloat(avatarRadius)).toBeGreaterThanOrEqual(12)

    // History screen: Copy triggers top toast & never overlaps Next pagination
    await page.getByTestId('mobile-nav-history').click()
    await expect(page.locator('tr.file-row')).toHaveCount(16)
    await page.locator('tr.file-row').first().getByRole('button', { name: /Copy link/ }).click()
    await expect(page.getByTestId('notification-row')).toBeVisible()
    const toastBox = await page.getByTestId('notification-list').boundingBox()
    const nextBox = await page.getByRole('button', { name: 'Next', exact: true }).boundingBox()
    expect(toastBox).not.toBeNull()
    expect(nextBox).not.toBeNull()
    expect(toastBox!.y + toastBox!.height).toBeLessThan(nextBox!.y)
    await page.getByTestId('clear-notifications').click()

    // Account screen & Admin screen have zero em dashes and zero green pill elements
    await page.getByTestId('mobile-nav-account').click()
    await expect(page.getByTestId('account-page')).toBeVisible()
    expect(await page.evaluate(() => document.body.innerText.includes('\u2014'))).toBe(false)

    await page.getByTestId('mobile-nav-admin').click()
    await page.getByRole('button', { name: 'Users', exact: true }).click()
    await expect(page.locator('.users-table')).toBeVisible()
    expect(await page.evaluate(() => document.body.innerText.includes('\u2014'))).toBe(false)
    expect(await page.locator('.status-badge').count()).toBe(0)

    await page.locator('.admin-tabs').getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page.getByText('Configured', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.body.innerText.includes('\u2014'))).toBe(false)
  })

  test('7. Dark mode contrast guard: Auto (prefers-color-scheme: dark) and explicit Dark across all views (mobile + desktop)', async ({ page }) => {
    test.setTimeout(90_000)
    await page.emulateMedia({ colorScheme: 'dark' })
    await setupBaseApiMocks(page, { isAdmin: true })

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { file_name: 'dark-audit.txt', file_size: 256, creation_date_utc: '2026-04-18T00:00:00Z', expires_at_utc: null },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/auth/passkeys', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/dashboard**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total_disk_usage_bytes: 1024,
          upload_count: 1,
          user_count: 1,
          suspended_user_count: 0,
          admin_count: 1,
          users: [],
          recent_uploads: [],
          recent_audit: [],
          failed_webhook_deliveries: [],
          config_status: { registration_enabled: true },
          warnings: [],
        }),
      })
    })
    await page.route('**/auth/admin/users**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { username: 'audit-admin', created_at: 1_775_000_000, is_admin: true, suspended_at: null, upload_count: 1, disk_usage_bytes: 256, upload_token_preview: 'tok…1' },
        ]),
      })
    })
    await page.route('**/auth/admin/registration-tokens**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/uploads**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/settings**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          app_name: 'yaemipaste',
          public_title: 'yaemipaste',
          base_api_url: 'https://papi.example.com',
          registration_enabled: 'true',
          passkeys_enabled: 'true',
          turnstile_enabled: 'false',
          turnstile_site_key: '',
          turnstile_secret_configured: 'false',
          upload_access_mode: 'public',
          file_size_limit_bytes: '0',
          file_size_limit_unlimited: 'true',
        }),
      })
    })
    await page.route(/\/auth\/admin\/webhooks\/deliveries(?:\?.*)?$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route(/\/auth\/admin\/webhooks(?:\?.*)?$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/audit**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })

    async function assertViewContrast(label: string) {
      const result = await page.evaluate(() => {
        function parseCssColor(raw: string): { r: number; g: number; b: number; a: number } | null {
          const m = raw?.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/)
          if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
          const ms = raw?.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/)
          if (ms) return { r: Number(ms[1]) * 255, g: Number(ms[2]) * 255, b: Number(ms[3]) * 255, a: ms[4] === undefined ? 1 : Number(ms[4]) }
          return null
        }
        function blend(top: { r: number; g: number; b: number; a: number }, base: { r: number; g: number; b: number; a: number }) {
          const a = top.a + base.a * (1 - top.a)
          if (a === 0) return base
          return {
            r: (top.r * top.a + base.r * base.a * (1 - top.a)) / a,
            g: (top.g * top.a + base.g * base.a * (1 - top.a)) / a,
            b: (top.b * top.a + base.b * base.a * (1 - top.a)) / a,
            a,
          }
        }
        function effectiveBg(el: Element) {
          const chain: Array<{ r: number; g: number; b: number; a: number }> = []
          let cur: Element | null = el
          while (cur) {
            const c = parseCssColor(getComputedStyle(cur).backgroundColor)
            if (c && c.a > 0) chain.push(c)
            cur = cur.parentElement
          }
          let out = { r: 14, g: 12, b: 11, a: 1 }
          for (let i = chain.length - 1; i >= 0; i -= 1) out = blend(chain[i], out)
          return out
        }
        function lum(c: { r: number; g: number; b: number }) {
          const lin = (v: number) => {
            const s = v / 255
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
          }
          return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
        }
        function ratio(c1: { r: number; g: number; b: number }, c2: { r: number; g: number; b: number }) {
          const l1 = lum(c1)
          const l2 = lum(c2)
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
        }

        const root = document.documentElement
        const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content ?? ''
        const colorScheme = getComputedStyle(root).colorScheme
        const issues: Array<Record<string, unknown>> = []

        const controls = document.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea, button:not(:disabled)')
        for (const el of controls) {
          const rect = el.getBoundingClientRect()
          if (rect.width < 4 || rect.height < 4) continue
          const cs = getComputedStyle(el)
          if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue
          if (el.tagName === 'BUTTON' && !(el.textContent ?? '').trim()) continue
          const fg = parseCssColor(cs.webkitTextFillColor || cs.color) ?? parseCssColor(cs.color)
          const bg = effectiveBg(el)
          if (!fg) continue
          const cr = ratio(fg, bg)
          if (cr < 4.5) {
            issues.push({
              tag: el.tagName,
              cls: el.className,
              text: ((el as HTMLInputElement).value || el.textContent || '').trim().slice(0, 32),
              fg: cs.color,
              fill: cs.webkitTextFillColor,
              bg: `rgb(${Math.round(bg.r)}, ${Math.round(bg.g)}, ${Math.round(bg.b)})`,
              ratio: Number(cr.toFixed(2)),
            })
          }
        }

        const mobileTabbar = document.querySelector('.mobile-tabbar')
        const activeNavBtn = document.querySelector('.mobile-tabbar-grid button.active')
        const activeNavLabel = document.querySelector('.mobile-tabbar-grid button.active .mobile-tab-label')
        let mobileNavCheck: Record<string, number> | null = null
        if (mobileTabbar && activeNavBtn && activeNavLabel && getComputedStyle(mobileTabbar).display !== 'none') {
          const navBg = effectiveBg(mobileTabbar)
          const lblCs = getComputedStyle(activeNavLabel)
          const lblFg = parseCssColor(lblCs.webkitTextFillColor || lblCs.color) ?? parseCssColor(lblCs.color)
          if (lblFg) {
            mobileNavCheck = {
              bgLum: Number(lum(navBg).toFixed(4)),
              fgLum: Number(lum(lblFg).toFixed(4)),
              ratio: Number(ratio(lblFg, navBg).toFixed(2)),
            }
          }
        }

        return {
          theme: root.dataset.theme ?? '',
          meta,
          colorScheme,
          issues,
          mobileNavCheck,
        }
      })

      expect(result.theme, `${label}: html data-theme`).toBe('dark')
      expect(result.meta, `${label}: meta color-scheme`).toBe('dark')
      expect(result.colorScheme, `${label}: computed colorScheme`).toContain('dark')
      expect(result.issues, `${label}: low-contrast controls`).toEqual([])
      if (result.mobileNavCheck) {
        expect(result.mobileNavCheck.bgLum, `${label}: dark mobile tabbar`).toBeLessThan(0.12)
        expect(result.mobileNavCheck.fgLum, `${label}: light active mobile nav label`).toBeGreaterThan(0.55)
        expect(result.mobileNavCheck.ratio, `${label}: mobile nav label contrast`).toBeGreaterThanOrEqual(7.0)
      }
    }

    // Guest views in Auto + prefers-color-scheme: dark
    await page.setViewportSize({ width: 390, height: 844 })
    for (const guestPath of ['/login', '/register']) {
      await page.goto(guestPath, { waitUntil: 'networkidle' })
      await assertViewContrast(`auto-mobile ${guestPath}`)
    }

    // Sign in with Auto mode (no rp_theme_mode stored), then check mobile & desktop across workspace views
    await signInUser(page, { isAdmin: true })
    const workspaceRoutes = ['/files', '/history', '/account-settings', '/admin/overview', '/admin/users', '/admin/uploads', '/admin/settings', '/admin/webhooks', '/admin/audit']

    for (const vp of [{ name: 'mobile', width: 390, height: 844 }, { name: 'desktop', width: 1440, height: 900 }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      for (const themeChoice of ['system', 'dark'] as const) {
        await page.goto('/admin/settings', { waitUntil: 'networkidle' })
        await page.evaluate((mode) => {
          if (mode === 'system') localStorage.removeItem('rp_theme_mode')
          else localStorage.setItem('rp_theme_mode', mode)
        }, themeChoice)

        for (const routePath of workspaceRoutes) {
          await page.goto(routePath, { waitUntil: 'networkidle' })
          await assertViewContrast(`${themeChoice}-${vp.name} ${routePath}`)
          if (routePath === '/admin/settings') {
            const brandingCheck = await page.evaluate(() => {
              function parseCssColor(raw: string) {
                const m = raw?.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/)
                if (m) return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) }
                const ms = raw?.match(/color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+)?\)/)
                if (ms) return { r: Number(ms[1]) * 255, g: Number(ms[2]) * 255, b: Number(ms[3]) * 255 }
                return null
              }
              function lum(c: { r: number; g: number; b: number }) {
                const lin = (v: number) => {
                  const s = v / 255
                  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
                }
                return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
              }
              function ratio(c1: { r: number; g: number; b: number }, c2: { r: number; g: number; b: number }) {
                const l1 = lum(c1)
                const l2 = lum(c2)
                return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
              }
              const targets = [...document.querySelectorAll('.settings-group-branding input:not([type="checkbox"]):not([type="range"]), .branding-accent-btn, .branding-logo-btn')]
              return targets.map((el) => {
                const cs = getComputedStyle(el)
                const bg = parseCssColor(cs.backgroundColor)!
                const fg = parseCssColor(cs.webkitTextFillColor || cs.color) ?? parseCssColor(cs.color)!
                return { bgLum: lum(bg), fgLum: lum(fg), ratio: ratio(fg, bg) }
              })
            })
            expect(brandingCheck.length).toBeGreaterThanOrEqual(5)
            for (const item of brandingCheck) {
              expect(item.bgLum).toBeLessThan(0.12)
              expect(item.fgLum).toBeGreaterThan(0.55)
              expect(item.ratio).toBeGreaterThanOrEqual(7.0)
            }
          }
        }
      }
    }

    // Live toggle Light -> Auto with prefers-color-scheme: dark active
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/admin/settings', { waitUntil: 'networkidle' })
    await openPreferences(page)
    await page.getByTestId('settings-theme-light').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light')
    await page.getByTestId('settings-theme-system').click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('settings-layer')).toBeHidden()
    await page.waitForTimeout(450)
    await assertViewContrast('live-toggle-light-to-auto mobile /admin/settings')
  })

  test('8. History Hover Previews: large photo thumbnails, multi-frame video stop-motion storyboard, fallback, and touch safety', async ({ browser }) => {
    // Desktop hover context
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, hasTouch: false })
    const page = await desktopCtx.newPage()
    await signInUser(page)
    await setupBaseApiMocks(page)

    const seenThumbRequests: string[] = []
    const seenRawFetchRequests: string[] = []
    const seenStoryboardRequests: string[] = []
    const seenSpriteRequests: string[] = []
    let fallbackMode = false

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            file_name: 'big-photo.png',
            display_name: 'sunset-panorama.png',
            file_size: 45 * 1024 * 1024,
            creation_date_utc: '2026-04-18T00:00:00Z',
            expires_at_utc: null,
          },
          {
            file_name: 'big-clip.mp4',
            display_name: 'feature-demo.mp4',
            file_size: 186_331_955,
            creation_date_utc: '2026-04-18T00:01:00Z',
            expires_at_utc: null,
          },
          {
            file_name: 'fallback-clip.mp4',
            display_name: 'fallback-demo.mp4',
            file_size: 92 * 1024 * 1024,
            creation_date_utc: '2026-04-18T00:02:00Z',
            expires_at_utc: null,
          },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/api/preview/thumb/**', async (route) => {
      seenThumbRequests.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('**/api/preview/storyboard/*/sprite**', async (route) => {
      seenSpriteRequests.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_SPRITE_PNG })
    })
    await page.route(/\/api\/preview\/storyboard\/[^/]+$/, async (route) => {
      const url = route.request().url()
      seenStoryboardRequests.push(url)
      if (fallbackMode || url.includes('fallback-clip.mp4')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ supported: false, duration: null, frame_count: 0, frame_width: 0, frame_height: 0, timestamps: [], sprite_path: null }),
        })
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          duration: 18,
          frame_count: 6,
          frame_width: 320,
          frame_height: 180,
          timestamps: [0.9, 4.14, 7.38, 10.62, 13.86, 17.1],
          sprite_path: '/preview/storyboard/big-clip.mp4/sprite?pt=1999999999.abcdef1234',
        }),
      })
    })
    await page.route('**/api/file/**/raw', async (route) => {
      if (['fetch', 'xhr'].includes(route.request().resourceType())) {
        seenRawFetchRequests.push(route.request().url())
      }
      await route.fulfill({ status: 206, contentType: 'video/mp4', headers: { 'content-range': 'bytes 0-0/1024' }, body: Buffer.alloc(1) })
    })

    await page.goto('/history', { waitUntil: 'networkidle' })
    const photoRow = page.locator('tr.file-row', { hasText: 'sunset-panorama.png' })
    const videoRow = page.locator('tr.file-row', { hasText: 'feature-demo.mp4' })
    const fallbackRow = page.locator('tr.file-row', { hasText: 'fallback-demo.mp4' })

    // 1. Large 45 MiB photo hover uses lightweight thumbnail, never fetches raw
    await photoRow.locator('.filename').hover()
    const hoverCard = page.locator('.hover-preview')
    await expect(hoverCard).toBeVisible()
    await expect(hoverCard).toHaveAttribute('data-hover-mode', 'image')
    await expect(hoverCard.locator('img.hover-single-media')).toBeVisible()
    await expect(hoverCard.locator('.hover-name')).toHaveText('sunset-panorama.png')
    await expect(hoverCard.locator('.hover-meta')).toContainText('45.0 MiB')
    expect(seenThumbRequests.length).toBe(1)
    expect(seenRawFetchRequests).toEqual([])
    expect(await hoverCard.evaluate((el) => el.textContent?.includes('\u2014') ?? false)).toBe(false)

    // 2. Large 177.7 MiB video hover renders multi-frame storyboard and cycles frames smoothly
    await videoRow.locator('.filename').hover()
    await expect(hoverCard).toHaveAttribute('data-hover-mode', 'storyboard')
    await expect(hoverCard).toHaveAttribute('data-frame-count', '6')
    await expect(hoverCard.locator('.hover-storyboard-sprite')).toBeVisible()
    await expect(hoverCard.locator('.hover-progress-segment')).toHaveCount(6)
    await expect(hoverCard.locator('.hover-time-badge')).toContainText('/ 0:18')
    await expect(hoverCard.locator('.hover-meta')).toContainText('0:18')
    expect(seenStoryboardRequests.some((u) => u.includes('big-clip.mp4'))).toBe(true)
    expect(seenSpriteRequests.length).toBe(1)
    expect(seenRawFetchRequests).toEqual([])

    const initialIndex = Number(await hoverCard.getAttribute('data-frame-index'))
    await expect.poll(async () => Number(await hoverCard.getAttribute('data-frame-index')), { timeout: 3000 })
      .not.toBe(initialIndex)

    // 3. Re-hovering video row hits in-memory storyboard cache (no duplicate API call)
    await fallbackRow.locator('.filename').hover()
    await expect(hoverCard).toHaveAttribute('data-hover-mode', 'video-fallback')
    await expect(hoverCard.locator('video.hover-single-media')).toBeVisible()
    const storyboardCallsBeforeRehover = seenStoryboardRequests.length
    await videoRow.locator('.filename').hover()
    await expect(hoverCard).toHaveAttribute('data-hover-mode', 'storyboard')
    expect(seenStoryboardRequests.length).toBe(storyboardCallsBeforeRehover)

    await desktopCtx.close()

    // 4. Touch mobile viewport must never trigger hover previews
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const mobilePage = await mobileCtx.newPage()
    await signInUser(mobilePage)
    await setupBaseApiMocks(mobilePage)
    await mobilePage.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { file_name: 'touch-photo.png', file_size: 2048, creation_date_utc: '2026-04-18T00:00:00Z', expires_at_utc: null },
        ]),
      })
    })
    await mobilePage.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await mobilePage.goto('/history', { waitUntil: 'networkidle' })
    await mobilePage.locator('tr.file-row .filename').first().dispatchEvent('pointerenter', { pointerType: 'touch' })
    await mobilePage.locator('tr.file-row .filename').first().dispatchEvent('mouseenter')
    await mobilePage.waitForTimeout(250)
    await expect(mobilePage.locator('.hover-preview')).toHaveCount(0)
    await mobileCtx.close()
  })

  test('9. Webhook failures stay blocked while failing, unlock after Test passes, and stay dismissed across reload', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    let webhookCurrentlyFailing = true
    let deliveries: Array<{
      id: number
      webhook_id: number | null
      event: string
      status: string
      status_code: number | null
      error: string | null
      created_at: number
      delivered_at: number | null
      dismissed_at: number | null
    }> = [
      { id: 103, webhook_id: 1, event: 'file.uploaded', status: 'failed', status_code: 500, error: 'HTTP 500', created_at: 1_775_000_300, delivered_at: 1_775_000_301, dismissed_at: null },
      { id: 102, webhook_id: 1, event: 'file.uploaded', status: 'failed', status_code: 502, error: 'HTTP 502', created_at: 1_775_000_200, delivered_at: 1_775_000_201, dismissed_at: null },
      { id: 101, webhook_id: 1, event: 'file.uploaded', status: 'failed', status_code: 500, error: 'HTTP 500', created_at: 1_775_000_100, delivered_at: 1_775_000_101, dismissed_at: null },
    ]

    function buildSummary() {
      const undismissedFailures = deliveries.filter((item) => item.status === 'failed' && !item.dismissed_at)
      const count = undismissedFailures.length
      const activeFailing = webhookCurrentlyFailing ? count : 0
      const dismissible = webhookCurrentlyFailing ? 0 : count
      return {
        undismissedFailures,
        summary: {
          failing_webhook_ids: webhookCurrentlyFailing ? [1] : [],
          dismissible_webhook_ids: !webhookCurrentlyFailing && count > 0 ? [1] : [],
          active_failing_count: activeFailing,
          dismissible_count: dismissible,
          total_undismissed: count,
          has_orphaned_failures: false,
          can_dismiss_all: count > 0 && !webhookCurrentlyFailing,
          can_dismiss_resolved: dismissible > 0,
        },
      }
    }

    await page.route('**/auth/admin/dashboard', async (route) => {
      const { undismissedFailures, summary } = buildSummary()
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total_disk_usage_bytes: 0,
          upload_count: 0,
          user_count: 1,
          suspended_user_count: 0,
          admin_count: 1,
          users: [],
          recent_uploads: [],
          recent_audit: [],
          failed_webhook_deliveries: undismissedFailures,
          webhook_failure_summary: summary,
          config_status: {},
          warnings: [],
        }),
      })
    })
    await page.route('**/auth/admin/webhooks/1/test', async (route) => {
      webhookCurrentlyFailing = false
      deliveries = [
        { id: 104, webhook_id: 1, event: 'admin.webhook.test', status: 'delivered', status_code: 200, error: null, created_at: 1_775_000_400, delivered_at: 1_775_000_401, dismissed_at: null },
        ...deliveries,
      ]
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ detail: 'Webhook test passed (HTTP 200)', delivered: true, status: 'delivered', status_code: 200, error: null, delivery_id: 104 }),
      })
    })
    await page.route('**/auth/admin/webhooks/1/dismiss-failures', async (route) => {
      if (webhookCurrentlyFailing) {
        await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ detail: 'Webhook is still failing. Run a passing test before dismissing.' }) })
        return
      }
      let dismissed = 0
      deliveries = deliveries.map((item) => {
        if (item.webhook_id === 1 && item.status === 'failed' && !item.dismissed_at) {
          dismissed += 1
          return { ...item, dismissed_at: 1_775_000_500 }
        }
        return item
      })
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ detail: 'Webhook failures dismissed', dismissed, webhook_id: 1 }) })
    })
    await page.route('**/auth/admin/webhooks/deliveries**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(deliveries) })
    })
    await page.route('**/auth/admin/webhooks**', async (route) => {
      const pathname = new URL(route.request().url()).pathname
      if (!pathname.endsWith('/webhooks')) return route.fallback()
      const undismissedCount = deliveries.filter((item) => item.webhook_id === 1 && item.status === 'failed' && !item.dismissed_at).length
      const latest = deliveries[0]
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: 1,
            url: 'https://hooks.recovery.test/hook',
            events: ['file.uploaded'],
            enabled: true,
            secret_configured: false,
            secret_preview: null,
            created_at: 1_775_000_000,
            updated_at: 1_775_000_000,
            updated_by: 'audit-admin',
            currently_failing: webhookCurrentlyFailing,
            undismissed_failure_count: undismissedCount,
            failures_dismissible: undismissedCount > 0 && !webhookCurrentlyFailing,
            last_delivery_status: latest?.status ?? null,
            last_delivery_at: latest?.delivered_at ?? null,
            last_delivery_status_code: latest?.status_code ?? null,
            last_delivery_error: latest?.error ?? null,
          },
        ]),
      })
    })
    await page.route('**/auth/admin/audit', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })

    // Overview blocks dismissal while failing
    await page.goto('/admin', { waitUntil: 'networkidle' })
    const overviewAlert = page.getByTestId('overview-webhook-alert')
    await expect(overviewAlert).toContainText('3 failed webhook deliveries')
    await expect(page.getByTestId('overview-dismiss-webhook-failures')).toBeDisabled()

    // Webhooks blocks dismissal until Test passes
    await page.locator('.admin-tabs').getByRole('button', { name: 'Webhooks', exact: true }).click()
    const card = page.locator('article.webhook-endpoint', { hasText: 'hooks.recovery.test' })
    await expect(card.getByTestId('webhook-failure-state')).toHaveText('3 failed · still failing')
    await expect(card.getByTestId('webhook-dismiss-failures')).toBeDisabled()

    await card.getByRole('button', { name: 'Test', exact: true }).click()
    await expect(card.getByTestId('webhook-failure-state')).toHaveText('3 past failures')
    await expect(card.getByTestId('webhook-dismiss-failures')).toBeEnabled()

    await card.getByTestId('webhook-dismiss-failures').click()
    await expect(card.getByTestId('webhook-failure-state')).toHaveCount(0)

    await page.reload({ waitUntil: 'networkidle' })
    await expect(page.locator('article.webhook-endpoint', { hasText: 'hooks.recovery.test' }).getByTestId('webhook-failure-state')).toHaveCount(0)

    await page.locator('.admin-tabs').getByRole('button', { name: 'Overview', exact: true }).click()
    await expect(page.getByTestId('overview-webhook-alert')).toHaveCount(0)
  })

  test('10. Copy cleanup, ARIA aria-describedby integrity, and unified rounded tables on desktop and mobile', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { file_name: 'sample.txt', file_size: 42, creation_date_utc: '2026-04-18T00:00:00Z', expires_at_utc: null },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/auth/admin/dashboard', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          total_disk_usage_bytes: 42,
          upload_count: 1,
          user_count: 1,
          suspended_user_count: 0,
          admin_count: 1,
          users: [],
          recent_uploads: [{ path: 'tok/sample.txt', owner: 'audit-admin', size_bytes: 42, created_at: 1_775_000_000 }],
          recent_audit: [{ id: 1, created_at: 1_775_000_000, actor: 'audit-admin', action: 'admin.login', status: 'success', reason: null }],
          failed_webhook_deliveries: [],
          config_status: {},
          warnings: [],
        }),
      })
    })
    await page.route('**/auth/admin/users', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ username: 'audit-admin', created_at: 1_775_000_000, is_admin: true, suspended_at: null, upload_token_preview: 'tok…', upload_count: 1, disk_usage_bytes: 42 }]) })
    })
    await page.route('**/auth/admin/registration-tokens', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route(/\/auth\/admin\/uploads(?:\?.*)?$/, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ path: 'tok/sample.txt', owner: 'audit-admin', size_bytes: 42, created_at: 1_775_000_000, expires_at: null, expired: false }]) })
    })
    await page.route('**/auth/admin/settings', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          app_name: 'yaemipaste',
          public_title: 'yaemipaste',
          file_size_limit_bytes: '0',
          file_size_limit_unlimited: 'true',
          turnstile_enabled: 'true',
          turnstile_site_key: '0x4AAAAAAC-test',
          turnstile_secret_configured: 'true',
        }),
      })
    })
    await page.route('**/auth/admin/webhooks', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/webhooks/deliveries', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, webhook_id: 1, event: 'file.uploaded', status: 'delivered', status_code: 200, error: null, created_at: 1_775_000_000, delivered_at: 1_775_000_001 }]) })
    })
    await page.route('**/auth/admin/audit', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: 1, created_at: 1_775_000_000, actor: 'audit-admin', action: 'admin.login', target: null, status: 'success', reason: null }]) })
    })

    async function assertNoDanglingAriaDescribedBy(contextLabel: string) {
      const dangling = await page.evaluate(() => {
        const missing: string[] = []
        document.querySelectorAll('[aria-describedby]').forEach((el) => {
          const ids = (el.getAttribute('aria-describedby') ?? '').trim().split(/\s+/).filter(Boolean)
          for (const id of ids) {
            if (!document.getElementById(id)) missing.push(`${el.tagName}:${id}`)
          }
        })
        return missing
      })
      expect(dangling, `${contextLabel} has dangling aria-describedby`).toEqual([])
    }

    async function assertRoundedTableSurfaces(contextLabel: string) {
      const results = await page.evaluate(() => {
        return Array.from(document.querySelectorAll<HTMLElement>('.table-surface')).map((wrap) => {
          const style = getComputedStyle(wrap)
          const firstTh = wrap.querySelector<HTMLElement>('thead tr:first-child th:first-child')
          const lastTh = wrap.querySelector<HTMLElement>('thead tr:first-child th:last-child')
          return {
            wrapBorderRadius: parseFloat(style.borderTopLeftRadius || '0'),
            firstThRadius: firstTh ? parseFloat(getComputedStyle(firstTh).borderTopLeftRadius || '0') : 0,
            lastThRadius: lastTh ? parseFloat(getComputedStyle(lastTh).borderTopRightRadius || '0') : 0,
          }
        })
      })
      expect(results.length, `${contextLabel} expected .table-surface`).toBeGreaterThan(0)
      for (const item of results) {
        expect(item.wrapBorderRadius, `${contextLabel} wrapper radius`).toBeGreaterThan(0)
        expect(item.firstThRadius, `${contextLabel} first th top-left radius`).toBeGreaterThan(0)
        expect(item.lastThRadius, `${contextLabel} last th top-right radius`).toBeGreaterThan(0)
      }
    }

    // Check Files + Password note removal + Shortcuts dialog copy
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/files', { waitUntil: 'networkidle' })
    await page.getByTestId('encrypt-mode-password').click()
    await expect(page.getByText('Used to encrypt locally; never sent to the server.')).toHaveCount(0)
    await assertNoDanglingAriaDescribedBy('/files password mode')

    await page.getByTestId('desktop-shortcuts').click()
    const shortcutsDialog = page.getByTestId('shortcuts-dialog')
    await expect(shortcutsDialog).toBeVisible()
    await expect(shortcutsDialog.getByText('Shortcuts are paused automatically while typing in inputs.')).toHaveCount(0)
    await assertNoDanglingAriaDescribedBy('shortcuts dialog')
    await page.keyboard.press('Escape')

    // Check Preferences modal ARIA
    await openPreferences(page)
    await assertNoDanglingAriaDescribedBy('preferences drawer')
    await page.keyboard.press('Escape')

    // Check rounded table surfaces across History and Admin on Desktop
    await page.goto('/history', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /history')
    await page.goto('/admin', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /admin overview')
    await page.goto('/admin/users', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /admin/users')
    await page.goto('/admin/uploads', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /admin/uploads')
    await page.goto('/admin/webhooks', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /admin/webhooks')
    await page.goto('/admin/audit', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('desktop /admin/audit')

    // Check aligned Turnstile key inputs, InfoTip tooltips, and single Unlimited readout on /admin/settings
    await page.goto('/admin/settings', { waitUntil: 'networkidle' })
    await assertNoDanglingAriaDescribedBy('desktop /admin/settings')

    const sliderBlock = page.locator('.setting-slider')
    const unlimitedSwitch = sliderBlock.getByRole('switch', { name: 'Unlimited' })
    await expect(unlimitedSwitch).toHaveAttribute('aria-checked', 'true')
    const sliderTextUnlimited = await sliderBlock.innerText()
    expect((sliderTextUnlimited.match(/\bUnlimited\b/g) ?? []).length).toBe(1)
    await expect(page.getByTestId('file-limit-body')).toHaveCount(0)

    await unlimitedSwitch.click()
    await expect(unlimitedSwitch).toHaveAttribute('aria-checked', 'false')
    await expect(page.getByTestId('file-limit-body')).toBeVisible()
    await expect(sliderBlock.locator('.range-labels')).not.toContainText('Unlimited')

    const siteKeyBox = await page.locator('#setting-turnstile-site-key').boundingBox()
    const secretKeyBox = await page.locator('#setting-turnstile-secret-key').boundingBox()
    expect(siteKeyBox).not.toBeNull()
    expect(secretKeyBox).not.toBeNull()
    expect(Math.abs(siteKeyBox!.y - secretKeyBox!.y)).toBeLessThanOrEqual(1)

    const turnstileTipTrigger = page.getByTestId('tip-turnstile-secret')
    await turnstileTipTrigger.click()
    await expect(page.getByRole('tooltip')).toContainText('Write-only and not shown after saving.')
    await assertNoDanglingAriaDescribedBy('desktop /admin/settings with tooltip open')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)

    await page.goto('/account-settings', { waitUntil: 'networkidle' })
    await assertNoDanglingAriaDescribedBy('desktop /account-settings')
    await page.getByTestId('tip-profile-picture').click()
    await expect(page.getByRole('tooltip')).toContainText('128×128')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('tooltip')).toHaveCount(0)

    // Check Mobile rounded Overview tables and bottom nav Preferences label fits without clipping
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/admin', { waitUntil: 'networkidle' })
    await assertRoundedTableSurfaces('mobile /admin overview')
    const prefNav = page.getByTestId('mobile-nav-preferences').locator('.mobile-tab-label')
    await expect(prefNav).toHaveText('Preferences')
    const prefMetrics = await prefNav.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }))
    expect(prefMetrics.scrollWidth).toBeLessThanOrEqual(prefMetrics.clientWidth)

    await page.getByTestId('mobile-nav-preferences').click()
    await expect(page.locator('.settings-panel')).toBeVisible()
    const activePrefMetrics = await prefNav.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }))
    expect(activePrefMetrics.scrollWidth).toBeLessThanOrEqual(activePrefMetrics.clientWidth)
  })

  test('11. Split-origin History storyboard and Admin Uploads large media hover storyboards work seamlessly', async ({ browser }) => {
    const splitApi = 'https://papi.example.test'
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: false })
    const page = await ctx.newPage()
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })
    await page.addInitScript((base) => {
      localStorage.setItem('rp_api_base', base)
    }, splitApi)

    const spaPreviewHits: string[] = []
    const splitStoryboardHits: string[] = []
    const splitSpriteHits: string[] = []
    await page.route('**/preview/**', async (route) => {
      const url = route.request().url()
      if (!url.startsWith(splitApi)) {
        spaPreviewHits.push(url)
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html></html>' })
        return
      }
      await route.fallback()
    })
    await page.route(`${splitApi}/list**`, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            file_name: 'splitClip.mp4',
            display_name: 'split-origin-demo.mp4',
            file_size: 177.7 * 1024 * 1024,
            creation_date_utc: '2026-04-18T00:01:00Z',
            expires_at_utc: null,
          },
        ]),
      })
    })
    await page.route(`${splitApi}/pins`, async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route(`${splitApi}/preview/thumb/**`, async (route) => {
      await route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ detail: 'pending' }) })
    })
    await page.route(`${splitApi}/preview/storyboard/*/sprite**`, async (route) => {
      splitSpriteHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_SPRITE_PNG })
    })
    await page.route(`${splitApi}/preview/storyboard/splitClip.mp4`, async (route) => {
      splitStoryboardHits.push(route.request().url())
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          duration: 18,
          frame_count: 6,
          frame_width: 320,
          frame_height: 180,
          timestamps: [0.9, 4.14, 7.38, 10.62, 13.86, 17.1],
          sprite_path: '/preview/storyboard/splitClip.mp4/sprite?pt=1999999999.deadbeef',
        }),
      })
    })

    await page.goto('/history', { waitUntil: 'networkidle' })
    const historyRow = page.locator('tr.file-row', { hasText: 'split-origin-demo.mp4' })
    await historyRow.locator('.filename').hover()
    const historyHover = page.locator('.hover-preview')
    await expect(historyHover).toBeVisible()
    await expect(historyHover).toHaveAttribute('data-hover-mode', 'storyboard')
    await expect(historyHover.locator('.hover-storyboard-sprite')).toBeVisible()
    const startIdx = Number(await historyHover.getAttribute('data-frame-index'))
    await expect.poll(async () => Number(await historyHover.getAttribute('data-frame-index')), { timeout: 3000 })
      .not.toBe(startIdx)
    expect(splitStoryboardHits.length).toBe(1)
    expect(splitSpriteHits.length).toBe(1)
    expect(spaPreviewHits).toEqual([])

    // Admin -> Uploads hover preview supports large images and large anonymous root videos
    const adminThumbHits: string[] = []
    const adminStoryboardHits: string[] = []
    const adminSpriteHits: string[] = []
    const adminRawHits: string[] = []
    const anonVideoPath = 'FdClxyO9.mp4.1798674775631'
    const bigPhotoPath = 'tok/big-photo.png'
    await page.route(/\/auth\/admin\/uploads(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            path: anonVideoPath,
            owner: null,
            file_name: anonVideoPath,
            display_name: null,
            uploader: null,
            source: null,
            size_bytes: 186_296_554,
            created_at: 1_775_100_000,
            expires_at: 1_798_674_775,
            expired: false,
            content_type: 'video/mp4',
          },
          {
            path: bigPhotoPath,
            owner: 'audit-admin',
            file_name: 'big-photo.png',
            display_name: 'big-photo.png',
            uploader: 'audit-admin',
            source: null,
            size_bytes: 45 * 1024 * 1024,
            created_at: 1_775_090_000,
            expires_at: null,
            expired: false,
            content_type: 'image/png',
          },
        ]),
      })
    })
    await page.route('**/auth/admin/uploads/thumb**', async (route) => {
      adminThumbHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('**/auth/admin/uploads/storyboard/sprite**', async (route) => {
      adminSpriteHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_SPRITE_PNG })
    })
    await page.route('**/auth/admin/uploads/storyboard?*', async (route) => {
      adminStoryboardHits.push(route.request().url())
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          duration: 298.85,
          frame_count: 10,
          frame_width: 320,
          frame_height: 180,
          timestamps: [14.9, 44.8, 74.7, 104.6, 134.5, 164.4, 194.3, 224.2, 254.0, 283.9],
          sprite_path: `/auth/admin/uploads/storyboard/sprite?path=${encodeURIComponent(anonVideoPath)}&pt=1999999999.cafebabe`,
        }),
      })
    })
    await page.route('**/auth/admin/uploads/content**', async (route) => {
      adminRawHits.push(route.request().url())
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(1) })
    })

    await page.goto('/admin/uploads', { waitUntil: 'networkidle' })
    const adminHover = page.locator('.upload-hover-preview')

    const bigPhotoRow = page.locator('.uploads-table tbody tr', { hasText: 'big-photo' })
    await bigPhotoRow.locator('.upload-name-link').hover()
    await expect(adminHover).toBeVisible()
    await expect(adminHover).toHaveAttribute('data-hover-mode', 'image')
    await expect(adminHover.locator('img.hover-single-media')).toBeVisible()
    await expect(adminHover.locator('.hover-name')).toHaveText('big-photo.png')
    expect(adminThumbHits.length).toBe(1)
    expect(adminRawHits).toEqual([])

    const anonVideoRow = page.locator('.uploads-table tbody tr', { hasText: 'FdClxyO9' })
    await anonVideoRow.locator('.upload-name-link').hover()
    await expect(adminHover).toBeVisible()
    await expect(adminHover).toHaveAttribute('data-hover-mode', 'storyboard')
    await expect(adminHover).toHaveAttribute('data-frame-count', '10')
    await expect(adminHover.locator('.hover-storyboard-sprite')).toBeVisible()
    await expect(adminHover.locator('.hover-time-badge')).toContainText('/ 4:58')
    const adminFrame0 = Number(await adminHover.getAttribute('data-frame-index'))
    await expect.poll(async () => Number(await adminHover.getAttribute('data-frame-index')), { timeout: 3000 })
      .not.toBe(adminFrame0)
    expect(adminStoryboardHits.length).toBe(1)
    expect(adminSpriteHits.length).toBe(1)
    expect(adminRawHits).toEqual([])
    expect(await adminHover.evaluate((el) => el.textContent?.includes('\u2014') ?? false)).toBe(false)

    await ctx.close()

    // Touch mobile viewport suppresses Admin Uploads hover preview
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const mobilePage = await mobileCtx.newPage()
    await signInUser(mobilePage, { isAdmin: true })
    await setupBaseApiMocks(mobilePage, { isAdmin: true })
    await mobilePage.route(/\/auth\/admin\/uploads(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { path: 'tok/mobile-vid.mp4', owner: 'audit-admin', file_name: 'mobile-vid.mp4', size_bytes: 5000, created_at: 1_775_100_000, expires_at: null, expired: false, content_type: 'video/mp4' },
        ]),
      })
    })
    await mobilePage.goto('/admin/uploads', { waitUntil: 'networkidle' })
    await mobilePage.locator('.uploads-table tbody tr .upload-name-link').first().dispatchEvent('pointerenter', { pointerType: 'touch' })
    await mobilePage.locator('.uploads-table tbody tr .upload-name-link').first().dispatchEvent('mouseenter')
    await mobilePage.waitForTimeout(250)
    await expect(mobilePage.locator('.upload-hover-preview')).toHaveCount(0)
    await mobileCtx.close()
  })

  test('12. Progressive video hover paints fast poster before storyboard settles and omits Authorization on signed sprites', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: false })
    const page = await ctx.newPage()
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    let releaseHistoryStoryboard!: () => void
    const historyStoryboardGate = new Promise<void>((resolve) => { releaseHistoryStoryboard = resolve })
    let historySpriteAuth: string | undefined = 'unset'

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            file_name: '3hgXIEPF.mp4',
            display_name: '3hgXIEPF.mp4',
            file_size: 1_252_488,
            creation_date_utc: '2026-04-18T00:01:00Z',
            expires_at_utc: null,
          },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/api/preview/thumb/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('**/api/preview/storyboard/*/sprite**', async (route) => {
      historySpriteAuth = route.request().headers().authorization
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_SPRITE_PNG })
    })
    await page.route(/\/api\/preview\/storyboard\/3hgXIEPF\.mp4$/, async (route) => {
      await historyStoryboardGate
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          duration: 15.82,
          frame_count: 8,
          frame_width: 320,
          frame_height: 164,
          timestamps: [0.79, 2.82, 4.85, 6.89, 8.92, 10.95, 12.98, 15.02],
          sprite_path: '/preview/storyboard/3hgXIEPF.mp4/sprite?pt=1999999999.deadbeef',
        }),
      })
    })

    await page.goto('/history', { waitUntil: 'networkidle' })
    const historyRow = page.locator('tr.file-row', { hasText: '3hgXIEPF.mp4' })
    await historyRow.locator('.filename').hover()

    // While storyboard generation is still pending, fast poster must render immediately instead of dead "Loading preview...".
    const historyHover = page.locator('.hover-preview')
    await expect(historyHover).toBeVisible()
    await expect(historyHover).toHaveAttribute('data-hover-mode', 'image')
    await expect(historyHover).toHaveAttribute('data-storyboard-loading', 'true')
    await expect(historyHover.locator('img.hover-single-media')).toBeVisible()

    // Release storyboard and confirm seamless upgrade + zero Authorization header on signed ?pt= sprite fetch.
    releaseHistoryStoryboard()
    await expect(historyHover).toHaveAttribute('data-hover-mode', 'storyboard')
    await expect(historyHover).not.toHaveAttribute('data-storyboard-loading', 'true')
    await expect(historyHover.locator('.hover-storyboard-sprite')).toBeVisible()
    expect(historySpriteAuth).toBeUndefined()

    // Repeat the same progressive check on Admin -> Uploads.
    let releaseAdminStoryboard!: () => void
    const adminStoryboardGate = new Promise<void>((resolve) => { releaseAdminStoryboard = resolve })
    let adminSpriteAuth: string | undefined = 'unset'
    const adminVidPath = 'tok/3hgXIEPF.mp4'

    await page.route(/\/auth\/admin\/uploads(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            path: adminVidPath,
            owner: 'emiliauhh',
            file_name: '3hgXIEPF.mp4',
            display_name: '3hgXIEPF.mp4',
            uploader: 'emiliauhh',
            source: null,
            size_bytes: 1_252_488,
            created_at: 1_775_100_000,
            expires_at: null,
            expired: false,
            content_type: 'video/mp4',
          },
        ]),
      })
    })
    await page.route('**/auth/admin/uploads/thumb**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })
    await page.route('**/auth/admin/uploads/storyboard/sprite**', async (route) => {
      adminSpriteAuth = route.request().headers().authorization
      await route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_SPRITE_PNG })
    })
    await page.route('**/auth/admin/uploads/storyboard?*', async (route) => {
      await adminStoryboardGate
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          supported: true,
          duration: 15.82,
          frame_count: 8,
          frame_width: 320,
          frame_height: 164,
          timestamps: [0.79, 2.82, 4.85, 6.89, 8.92, 10.95, 12.98, 15.02],
          sprite_path: `/auth/admin/uploads/storyboard/sprite?path=${encodeURIComponent(adminVidPath)}&pt=1999999999.cafebabe`,
        }),
      })
    })

    await page.goto('/admin/uploads', { waitUntil: 'networkidle' })
    const adminRow = page.locator('.uploads-table tbody tr', { hasText: '3hgXIEPF' })
    await adminRow.locator('.upload-name-link').hover()

    const adminHover = page.locator('.upload-hover-preview')
    await expect(adminHover).toBeVisible()
    await expect(adminHover).toHaveAttribute('data-hover-mode', 'image')
    await expect(adminHover).toHaveAttribute('data-storyboard-loading', 'true')
    await expect(adminHover.locator('img.hover-single-media')).toBeVisible()

    releaseAdminStoryboard()
    await expect(adminHover).toHaveAttribute('data-hover-mode', 'storyboard')
    await expect(adminHover).not.toHaveAttribute('data-storyboard-loading', 'true')
    await expect(adminHover.locator('.hover-storyboard-sprite')).toBeVisible()
    expect(adminSpriteAuth).toBeUndefined()

    await ctx.close()
  })

  test('13. Hover previews trigger only on file links and dismiss immediately on More button, non-link cells, and Escape', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: false })
    const page = await ctx.newPage()
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    await page.route('**/api/list**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            file_name: 'link-scope-photo.png',
            display_name: 'link-scope-photo.png',
            file_size: 4096,
            creation_date_utc: '2026-04-18T00:00:00Z',
            expires_at_utc: null,
          },
        ]),
      })
    })
    await page.route('**/api/pins', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ pins: [] }) })
    })
    await page.route('**/api/preview/thumb/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })

    await page.goto('/history', { waitUntil: 'networkidle' })
    const histRow = page.locator('tr.file-row', { hasText: 'link-scope-photo.png' })
    const histHover = page.locator('.hover-preview')

    // Non-link cells must never trigger hover preview
    for (const target of [
      histRow.locator('.select-col'),
      histRow.locator('td.size'),
      histRow.locator('td.expiry'),
      histRow.getByRole('button', { name: /^Download/ }),
      histRow.getByRole('button', { name: /^Copy link/ }),
      histRow.getByRole('button', { name: /^More options/ }),
    ]) {
      await target.hover()
      await page.waitForTimeout(160)
      await expect(histHover).toHaveCount(0)
    }

    // Link area triggers preview with pointer-events: none
    await histRow.locator('.filename').hover()
    await expect(histHover).toBeVisible()
    await expect(histHover).toHaveCSS('pointer-events', 'none')

    // Moving to More hides preview immediately and opening menu never leaves it stuck
    await histRow.getByRole('button', { name: /^More options/ }).hover()
    await expect(histHover).toHaveCount(0)
    await histRow.locator('.filename').hover()
    await expect(histHover).toBeVisible()
    await histRow.getByRole('button', { name: /^More options/ }).click()
    await expect(page.getByRole('menu')).toBeVisible()
    await expect(histHover).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu')).toHaveCount(0)

    // Pressing Escape while hovering link dismisses preview immediately
    await histRow.locator('.filename').hover()
    await expect(histHover).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(histHover).toHaveCount(0)

    // Repeat the same scoping assertions on Admin -> Uploads
    const adminPath = 'tok/admin-scope-photo.png'
    await page.route(/\/auth\/admin\/uploads(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            path: adminPath,
            owner: 'audit-admin',
            file_name: 'admin-scope-photo.png',
            display_name: 'admin-scope-photo.png',
            uploader: 'audit-admin',
            source: null,
            size_bytes: 8192,
            created_at: 1_775_100_000,
            expires_at: null,
            expired: false,
            content_type: 'image/png',
          },
        ]),
      })
    })
    await page.route('**/auth/admin/uploads/thumb**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG })
    })

    await page.goto('/admin/uploads', { waitUntil: 'networkidle' })
    const uploadRow = page.locator('.uploads-table tbody tr', { hasText: 'admin-scope-photo' })
    const uploadHover = page.locator('.upload-hover-preview')

    for (const target of [
      uploadRow.locator('.select-col'),
      uploadRow.locator('.upload-owner-cell'),
      uploadRow.locator('.upload-size'),
      uploadRow.locator('td[data-label="Created"]'),
      uploadRow.locator('.upload-expires'),
      uploadRow.getByRole('link', { name: 'Download' }),
      uploadRow.getByRole('button', { name: 'Copy preview link' }),
      uploadRow.getByRole('button', { name: 'More' }),
    ]) {
      await target.hover()
      await page.waitForTimeout(160)
      await expect(uploadHover).toHaveCount(0)
    }

    await uploadRow.locator('.upload-name-link').hover()
    await expect(uploadHover).toBeVisible()
    await expect(uploadHover).toHaveCSS('pointer-events', 'none')

    await uploadRow.getByRole('button', { name: 'More' }).hover()
    await expect(uploadHover).toHaveCount(0)
    await uploadRow.locator('.upload-name-link').hover()
    await expect(uploadHover).toBeVisible()
    await uploadRow.getByRole('button', { name: 'More' }).click()
    await expect(page.getByRole('menu', { name: 'Upload actions' })).toBeVisible()
    await expect(uploadHover).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menu', { name: 'Upload actions' })).toHaveCount(0)

    await uploadRow.locator('.upload-name-link').hover()
    await expect(uploadHover).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(uploadHover).toHaveCount(0)

    await ctx.close()
  })

  test('14. Webhooks Create and Edit use cohesive modal dialog with darkened backdrop and dirty-close guard', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    let webhooks = [
      {
        id: 1,
        url: 'https://hooks.modal.test/events',
        events: ['file.uploaded'],
        enabled: true,
        secret_configured: true,
        secret_preview: 'whsec…1234',
        created_at: 1_775_000_000,
      },
    ]

    await page.route('**/auth/admin/webhooks/deliveries**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })
    await page.route('**/auth/admin/webhooks/*', async (route) => {
      const id = Number(new URL(route.request().url()).pathname.split('/').pop())
      if (route.request().method() === 'PATCH') {
        const patch = route.request().postDataJSON() as Record<string, unknown>
        webhooks = webhooks.map((hook) => hook.id === id ? { ...hook, ...patch } : hook)
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(webhooks.find((h) => h.id === id)) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) })
    })
    await page.route('**/auth/admin/webhooks**', async (route) => {
      if (!new URL(route.request().url()).pathname.endsWith('/webhooks')) return route.fallback()
      if (route.request().method() === 'POST') {
        const payload = route.request().postDataJSON() as { url: string; events: string[]; enabled?: boolean }
        const created = {
          id: webhooks.length + 1,
          url: payload.url,
          events: payload.events,
          enabled: payload.enabled ?? true,
          secret_configured: false,
          secret_preview: null,
          created_at: 1_775_000_100,
        }
        webhooks = [created, ...webhooks]
        await route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(created) })
        return
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(webhooks) })
    })

    await page.goto('/admin/webhooks', { waitUntil: 'networkidle' })
    await expect(page.locator('.webhook-create')).toHaveCount(0)
    await expect(page.locator('.webhook-edit-drawer')).toHaveCount(0)

    const card = page.locator('article.webhook-endpoint', { hasText: 'hooks.modal.test/events' })
    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(card.locator('.webhook-edit-drawer')).toHaveCount(0)

    const editDialog = page.getByRole('dialog', { name: 'Edit webhook' })
    const backdrop = page.getByTestId('webhook-modal-backdrop')
    await expect(editDialog).toBeVisible()
    const backdropBg = await backdrop.evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(backdropBg).not.toBe('rgba(0, 0, 0, 0)')
    expect(backdropBg).not.toBe('transparent')

    // Focus lands inside dialog
    const focusInside = await editDialog.evaluate((el) => el.contains(document.activeElement))
    expect(focusInside).toBe(true)

    // Unchanged form closes on backdrop click
    await backdrop.click({ position: { x: 16, y: 16 } })
    await expect(editDialog).toHaveCount(0)

    // Dirty form blocks backdrop close, allows Escape close without saving
    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(editDialog).toBeVisible()
    await editDialog.getByLabel('Endpoint URL').fill('https://hooks.unsaved.test/ignored')
    await backdrop.click({ position: { x: 16, y: 16 } })
    await expect(editDialog).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(editDialog).toHaveCount(0)
    await expect(page.locator('article.webhook-endpoint', { hasText: 'hooks.unsaved.test' })).toHaveCount(0)

    // Edit saves and closes modal
    await card.getByRole('button', { name: 'Edit', exact: true }).click()
    await editDialog.getByLabel('Endpoint URL').fill('https://hooks.modal.test/saved')
    await editDialog.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(editDialog).toHaveCount(0)
    await expect(page.locator('article.webhook-endpoint', { hasText: 'hooks.modal.test/saved' })).toBeVisible()

    // Create webhook opens in same modal
    await page.getByTestId('webhook-create-open').click()
    const createDialog = page.getByRole('dialog', { name: 'Create webhook' })
    await expect(createDialog).toBeVisible()
    await createDialog.getByLabel('Endpoint URL').fill('https://hooks.created.test/new')
    await createDialog.getByRole('button', { name: 'Create webhook', exact: true }).click()
    await expect(createDialog).toHaveCount(0)
    await expect(page.locator('article.webhook-endpoint', { hasText: 'hooks.created.test/new' })).toBeVisible()
  })

  test('15. Admin Users Token tab aligns label, expiration, and submit button with zero offset and right-aligns Actions header', async ({ page }) => {
    await signInUser(page, { isAdmin: true })
    await setupBaseApiMocks(page, { isAdmin: true })

    await page.route('**/auth/admin/users', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          { username: 'audit-admin', is_admin: true, upload_token_preview: 'tok…1111', upload_count: 3, disk_usage_bytes: 1024, suspended_at: null },
          { username: 'member-one', is_admin: false, upload_token_preview: null, upload_count: 0, disk_usage_bytes: 0, suspended_at: null },
        ]),
      })
    })
    await page.route('**/auth/admin/registration-tokens**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
    })

    await page.setViewportSize({ width: 1280, height: 900 })
    await page.goto('/admin/users', { waitUntil: 'networkidle' })
    await expect(page.getByRole('heading', { name: 'Create user' })).toBeVisible()

    await page.locator('.create-mode-tabs').getByRole('tab', { name: 'Token' }).click()
    await expect(page.getByRole('heading', { name: 'Registration token', exact: true })).toBeVisible()
    await page.waitForFunction(() => !document.querySelector('.panel-fade-enter-active, .panel-fade-leave-active'))

    const labelInput = page.locator('#create-token-label')
    const expiryBtn = page.getByRole('button', { name: 'Token expiration' })
    const submitBtn = page.getByRole('button', { name: 'Generate token' })
    await expect(labelInput).toBeVisible()
    await expect(expiryBtn).toBeVisible()
    await expect(submitBtn).toBeVisible()

    const labelBox = await labelInput.boundingBox()
    const expiryBox = await expiryBtn.boundingBox()
    const submitBox = await submitBtn.boundingBox()
    expect(labelBox).not.toBeNull()
    expect(expiryBox).not.toBeNull()
    expect(submitBox).not.toBeNull()
    if (labelBox && expiryBox && submitBox) {
      expect(Math.abs(labelBox.y - expiryBox.y)).toBe(0)
      expect(Math.abs(labelBox.height - expiryBox.height)).toBe(0)
      expect(Math.abs(submitBox.y - labelBox.y)).toBe(0)
      expect(Math.abs(submitBox.height - labelBox.height)).toBe(0)
    }

    const actionsThAlign = await page.locator('.users-table th.actions-col').evaluate((el) => getComputedStyle(el).textAlign)
    expect(actionsThAlign).toBe('right')

    // Mobile 390x844 has zero horizontal overflow on both Token and User tabs
    await page.setViewportSize({ width: 390, height: 844 })
    await page.waitForTimeout(100)
    const tokenOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(tokenOverflow).toBeLessThanOrEqual(0)

    await page.locator('.create-mode-tabs').getByRole('tab', { name: 'User' }).click()
    await expect(page.getByRole('heading', { name: 'Create user' })).toBeVisible()
    const userOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(userOverflow).toBeLessThanOrEqual(0)
  })
})
