import { expect, test, type Page } from '@playwright/test'

test.skip(process.env.PLAYWRIGHT_DEMO !== '1', 'demo suite runs only when PLAYWRIGHT_DEMO=1')

function guardNoExternalOrRealApi(page: Page, baseOrigin: string) {
  const violations: string[] = []
  page.on('request', (req) => {
    const raw = req.url()
    if (/^(?:blob:|data:)/i.test(raw)) return
    const parsed = new URL(raw)
    if (parsed.origin !== baseOrigin) {
      violations.push(`External request: ${raw}`)
      return
    }
    if (parsed.pathname.startsWith('/api/') || parsed.pathname === '/api' || parsed.pathname.startsWith('/auth/')) {
      violations.push(`Unintercepted backend request: ${raw}`)
    }
  })
  return violations
}

test('demo login, Demo User flows, upload, history previews, account, and mobile sheet', async ({ page, baseURL }, testInfo) => {
  const origin = new URL(baseURL || 'http://127.0.0.1:4188').origin
  const isMobile = testInfo.project.name === 'mobile'
  const violations = guardNoExternalOrRealApi(page, origin)

  await page.goto('/login')
  await expect(page.getByTestId('demo-login-panel')).toBeVisible()
  await expect(page.getByTestId('demo-login-admin')).toBeVisible()
  await expect(page.getByTestId('demo-login-user')).toBeVisible()

  await page.getByTestId('demo-login-user').click()
  await expect(page).toHaveURL(/\/files$/)
  await expect(page.getByTestId('demo-banner')).toBeVisible()
  await expect(page.getByTestId('demo-switch-user')).toHaveAttribute('aria-pressed', 'true')

  // Demo User must not see Admin navigation.
  if (isMobile) {
    await expect(page.getByTestId('mobile-nav-admin')).toHaveCount(0)
  } else {
    await expect(page.getByTestId('desktop-nav-admin')).toHaveCount(0)
  }

  // Simulated text paste upload.
  const pasteBox = page.locator('textarea').first()
  await pasteBox.fill('Hello from Playwright demo upload verification!')
  await page.getByRole('button', { name: /upload text/i }).click()
  await expect(page.getByRole('region', { name: 'Share links' })).toBeVisible({ timeout: 5000 })
  await expect(page.getByRole('region', { name: 'Share links' })).toContainText('paste.txt')

  // Navigate to History and verify curated sample items + newly uploaded paste.
  if (isMobile) {
    await page.getByTestId('mobile-nav-history').click()
  } else {
    await page.getByTestId('desktop-nav-history').click()
  }
  await expect(page).toHaveURL(/\/history$/)
  for (const name of ['deploy-checklist.txt', 'client-flow.png', 'onboarding-clip.mp4', 'staging-shot.png', 'private-notes.txt', 'paste.txt']) {
    await expect(page.getByRole('checkbox', { name: `Select ${name}` })).toBeVisible()
  }

  // Desktop hover preview on PNG and 6-frame video storyboard.
  if (!isMobile) {
    const imgBtn = page.locator('tr', { has: page.getByRole('checkbox', { name: 'Select client-flow.png' }) }).locator('button.filename')
    await imgBtn.hover()
    await expect(page.locator('.hover-preview')).toBeVisible({ timeout: 5000 })

    const videoBtn = page.locator('tr', { has: page.getByRole('checkbox', { name: 'Select onboarding-clip.mp4' }) }).locator('button.filename')
    await videoBtn.hover()
    await expect(page.locator('.hover-preview[data-hover-mode="storyboard"]')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.hover-preview')).toHaveAttribute('data-frame-count', '6')
  }

  // Simulated delete on paste.txt.
  const searchInput = page.getByPlaceholder(/search/i).first()
  if (await searchInput.isVisible()) {
    await searchInput.fill('paste.txt')
    await expect(page.getByText('paste.txt').first()).toBeVisible()
  }
  const pasteRow = page.locator('tr, .history-card', { hasText: 'paste.txt' }).first()
  if (await pasteRow.isVisible()) {
    const deleteBtn = pasteRow.getByRole('button', { name: /delete/i }).first()
    if (await deleteBtn.isVisible()) {
      await deleteBtn.click()
    }
  }

  // Account settings simulated updates.
  await page.goto('/account-settings')
  await expect(page.getByTestId('account-page')).toBeVisible()
  await expect(page.getByTestId('account-page').getByText('demo-user')).toBeVisible()
  const avatarBtn = page.getByTestId('account-avatar-color-1d4ed8')
  await avatarBtn.click()
  await expect(avatarBtn).toHaveAttribute('aria-pressed', 'true')
  await page.getByTestId('account-current-password').fill('demo')
  await page.getByTestId('account-new-password').fill('demo-new-pass')
  await page.getByTestId('account-confirm-password').fill('demo-new-pass')
  await page.getByTestId('account-change-password').click()
  await expect(page.getByTestId('account-password-success')).toBeVisible()
  await expect(page.getByText('Password changed')).toBeVisible()

  // Mobile Preferences sheet must attach flush to bottom navbar and support drag-to-dismiss.
  if (isMobile) {
    const tabbar = page.getByTestId('mobile-tabbar')
    const settingsLayer = page.getByTestId('settings-layer')
    await page.getByTestId('mobile-nav-preferences').click()
    const panel = page.locator('.settings-panel')
    const dragZone = page.getByTestId('settings-sheet-drag-zone')
    const handle = page.getByTestId('settings-sheet-handle')
    await expect(panel).toBeVisible()
    await expect.poll(() => panel.evaluate((el) => getComputedStyle(el).transform)).toBe('none')
    await expect(dragZone).toHaveCSS('touch-action', 'none')
    const panelBox = await panel.boundingBox()
    const tabbarBox = await tabbar.boundingBox()
    expect(panelBox && tabbarBox).toBeTruthy()
    expect(Math.abs((panelBox!.y + panelBox!.height) - tabbarBox!.y)).toBeLessThanOrEqual(1)

    // Short slow drag snaps back open and stays flush.
    const handleBox = await handle.boundingBox()
    expect(handleBox).toBeTruthy()
    const startX = handleBox!.x + handleBox!.width / 2
    const startY = handleBox!.y + handleBox!.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX, startY + 40, { steps: 6 })
    const midTy = await panel.evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42)
    expect(midTy).toBeGreaterThanOrEqual(25)
    await page.waitForTimeout(130)
    await page.mouse.up()
    await expect(settingsLayer).toBeVisible()
    await expect.poll(() => panel.evaluate((el) => getComputedStyle(el).transform)).toBe('none')
    const snappedBox = await panel.boundingBox()
    expect(snappedBox && tabbarBox).toBeTruthy()
    expect(Math.abs((snappedBox!.y + snappedBox!.height) - tabbarBox!.y)).toBeLessThanOrEqual(1)

    // Drag past 80px threshold dismisses the sheet.
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(startX, startY + 115, { steps: 6 })
    await page.mouse.up()
    await expect(settingsLayer).toBeHidden()

    // Fast downward flick on the header dismisses the sheet.
    await page.getByTestId('mobile-nav-preferences').click()
    await expect(panel).toBeVisible()
    await expect.poll(() => panel.evaluate((el) => getComputedStyle(el).transform)).toBe('none')
    const headingBox = await panel.getByRole('heading', { name: 'Preferences' }).boundingBox()
    expect(headingBox).toBeTruthy()
    await page.mouse.move(headingBox!.x + headingBox!.width / 2, headingBox!.y + headingBox!.height / 2)
    await page.mouse.down()
    await page.mouse.move(headingBox!.x + headingBox!.width / 2, headingBox!.y + headingBox!.height / 2 + 45, { steps: 2 })
    await page.mouse.up()
    await expect(settingsLayer).toBeHidden()

    // Header buttons remain clickable and Escape still closes.
    await page.getByTestId('mobile-nav-preferences').click()
    await expect(panel).toBeVisible()
    await panel.getByRole('button', { name: 'Cancel' }).click()
    await expect(settingsLayer).toBeHidden()

    await page.getByTestId('mobile-nav-preferences').click()
    await expect(panel).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(settingsLayer).toBeHidden()

    // Drag-to-dismiss also works under reduced motion.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.getByTestId('mobile-nav-preferences').click()
    await expect(panel).toBeVisible()
    const reducedHandle = await handle.boundingBox()
    expect(reducedHandle).toBeTruthy()
    await page.mouse.move(reducedHandle!.x + reducedHandle!.width / 2, reducedHandle!.y + reducedHandle!.height / 2)
    await page.mouse.down()
    await page.mouse.move(reducedHandle!.x + reducedHandle!.width / 2, reducedHandle!.y + reducedHandle!.height / 2 + 110, { steps: 4 })
    await page.mouse.up()
    await expect(settingsLayer).toBeHidden()
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  } else {
    // Desktop popover ignores header drags and stays in place.
    const settingsLayer = page.getByTestId('settings-layer')
    await page.getByRole('button', { name: 'Preferences' }).click()
    const panel = page.locator('.settings-panel')
    await expect(panel).toBeVisible()
    await expect.poll(() => panel.evaluate((el) => getComputedStyle(el).transform)).toBe('none')
    const headingBox = await panel.getByRole('heading', { name: 'Preferences' }).boundingBox()
    expect(headingBox).toBeTruthy()
    await page.mouse.move(headingBox!.x + headingBox!.width / 2, headingBox!.y + headingBox!.height / 2)
    await page.mouse.down()
    await page.mouse.move(headingBox!.x + headingBox!.width / 2, headingBox!.y + headingBox!.height / 2 + 120, { steps: 5 })
    await page.mouse.up()
    await expect(settingsLayer).toBeVisible()
    await expect(panel).toHaveCSS('transform', 'none')
    await page.keyboard.press('Escape')
    await expect(settingsLayer).toBeHidden()
  }

  expect(violations).toEqual([])
})

test('demo role switch to Admin covers all 6 tabs, logo modal, webhook test+dismiss, and reset', async ({ page, baseURL }, testInfo) => {
  const origin = new URL(baseURL || 'http://127.0.0.1:4188').origin
  const isMobile = testInfo.project.name === 'mobile'
  const violations = guardNoExternalOrRealApi(page, origin)

  await page.goto('/login')
  await page.getByTestId('demo-login-user').click()
  await expect(page).toHaveURL(/\/files$/)

  // One-click switch to Admin.
  await page.getByTestId('demo-switch-admin').click()
  await expect(page.getByTestId('demo-switch-admin')).toHaveAttribute('aria-pressed', 'true')

  if (isMobile) {
    await expect(page.getByTestId('mobile-nav-admin')).toBeVisible()
    await page.getByTestId('mobile-nav-admin').click()
  } else {
    await expect(page.getByTestId('desktop-nav-admin')).toBeVisible()
    await page.getByTestId('desktop-nav-admin').click()
  }
  await expect(page).toHaveURL(/\/admin/)

  const adminTabs = page.locator('.admin-tabs')
  // 1. Overview
  await expect(page.getByText('Recent uploads')).toBeVisible()
  await expect(page.getByText(/failed webhook/i).first()).toBeVisible()

  // 2. Users
  await adminTabs.getByRole('button', { name: /Users/i }).click()
  await expect(page.getByText('alex-ops').first()).toBeVisible()
  await expect(page.getByText('maya-suspended').first()).toBeVisible()

  // 3. Uploads
  await adminTabs.getByRole('button', { name: /Uploads/i }).click()
  await expect(page.getByText('deploy-walkthrough.mp4').first()).toBeVisible()
  await expect(page.getByText('architecture-diagram.png').first()).toBeVisible()

  // 4. Settings + balanced 4x2 Site logo modal
  await adminTabs.getByRole('button', { name: /Settings/i }).click()
  await page.getByTestId('logo-open').click()
  const logoDialog = page.getByRole('dialog', { name: 'Choose site logo' })
  await expect(logoDialog).toBeVisible()
  await expect(logoDialog.locator('.logo-preset')).toHaveCount(8)
  await logoDialog.getByRole('button', { name: 'Use terminal icon' }).click()
  await logoDialog.getByTestId('logo-save').click()
  await expect(logoDialog).toBeHidden()
  await page.getByRole('button', { name: 'Save settings' }).click()

  // 5. Webhooks: 2 hooks, test failing hook -> passes -> dismiss failures
  await adminTabs.getByRole('button', { name: /Webhooks/i }).click()
  await expect(page.getByText('https://hooks.demo.internal/slack-alerts')).toBeVisible()
  await expect(page.getByText('https://hooks.demo.internal/siem-collector')).toBeVisible()
  const failingCard = page.locator('.webhook-card, article, .webhook-row, li', { hasText: 'siem-collector' }).first()
  await failingCard.getByRole('button', { name: 'Test', exact: true }).click()
  await expect(page.getByText(/Simulated test delivery succeeded/i)).toBeVisible({ timeout: 5000 })
  const dismissBtn = failingCard.getByRole('button', { name: /Dismiss/i }).first()
  if (await dismissBtn.isVisible()) {
    await dismissBtn.click()
  }

  // 6. Audit log reflects live demo actions
  await adminTabs.getByRole('button', { name: /Audit/i }).click()
  await expect(page.getByText('webhook.test').first()).toBeVisible()

  // Reset restores clean initial state.
  await page.getByTestId('demo-reset-btn').click()
  await expect(page.getByText('Demo data reset')).toBeVisible()

  expect(violations).toEqual([])
})
