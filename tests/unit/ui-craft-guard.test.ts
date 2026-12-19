import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')

function collectFiles(dir: string, exts = new Set(['.ts', '.tsx', '.js', '.jsx', '.vue', '.css', '.html'])): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      out.push(...collectFiles(full, exts))
    } else if (Array.from(exts).some((ext) => full.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

describe('UI craft guardrails', () => {
  test('contains zero em dashes across src, public, and index.html', () => {
    const files = [
      ...collectFiles(join(REPO_ROOT, 'src')),
      ...collectFiles(join(REPO_ROOT, 'public')),
      join(REPO_ROOT, 'index.html'),
    ]
    const offenders: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (text.includes('\u2014') || /&mdash;/i.test(text) || /\\u2014/i.test(text)) {
        offenders.push(file)
      }
    }
    assert.deepEqual(offenders, [], `Found forbidden em dash in: ${offenders.join(', ')}`)
  })

  test('contains zero green palette tokens or pill-dot status classes in src', () => {
    const files = collectFiles(join(REPO_ROOT, 'src'))
    const forbidden = [
      /--green(?:-bg|-border)?\b/i,
      /--success-border\b/i,
      /#4ade80\b/i,
      /#22c55e\b/i,
      /#16a34a\b/i,
      /#10b981\b/i,
      /#146c35\b/i,
      /#e7f6ec\b/i,
      /#9bd4ae\b/i,
      /\bstatus-dot\b/,
      /\bstatus-badge\b/,
    ]
    const offenders: Array<{ file: string; match: string }> = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const re of forbidden) {
        const hit = text.match(re)
        if (hit) offenders.push({ file, match: hit[0] })
      }
    }
    assert.deepEqual(offenders, [], `Found forbidden green/pill tokens: ${JSON.stringify(offenders)}`)
  })

  test('StatusBadge is a plain inline label with no circle dots or full pill border-radius', () => {
    const badgeSrc = readFileSync(join(REPO_ROOT, 'src', 'components', 'StatusBadge.vue'), 'utf8')
    assert.equal(badgeSrc.includes('border-radius: var(--radius-full)'), false)
    assert.equal(badgeSrc.includes('<circle'), false)
    assert.equal(badgeSrc.includes('status-badge'), false)
  })

  test('Admin toggle controls render switches directly without redundant StatusBadge labels', () => {
    const adminFiles = [
      join(REPO_ROOT, 'src', 'views', 'AdminView.vue'),
      ...collectFiles(join(REPO_ROOT, 'src', 'components', 'admin'), new Set(['.vue'])),
    ]
    for (const file of adminFiles) {
      const adminSrc = readFileSync(file, 'utf8')
      const toggleControlMatches = adminSrc.matchAll(/<div class="setting-toggle-control">([\s\S]*?)<\/div>/g)
      for (const match of toggleControlMatches) {
        assert.equal(match[1].includes('<StatusBadge'), false, `${file}: toggle switch must not include redundant StatusBadge`)
      }
    }
  })

  test('FilePreview never blocks unencrypted videos with Too large to preview here or renders fallback Download duplicates', () => {
    const previewSrc = readFileSync(join(REPO_ROOT, 'src', 'components', 'FilePreview.vue'), 'utf8')
    assert.equal(previewSrc.includes('v-else-if="isImage && mediaTooLarge"'), true)
    assert.equal(previewSrc.includes('preload="metadata"'), true)
    assert.equal(previewSrc.includes('fallback-download'), false)
  })

  test('Declares explicit color-scheme metadata, dark/light media queries, and appearance resets', () => {
    const htmlSrc = readFileSync(join(REPO_ROOT, 'index.html'), 'utf8')
    assert.match(htmlSrc, /<meta\s+name="color-scheme"\s+content="dark light"/i)

    const cssSrc = readFileSync(join(REPO_ROOT, 'src', 'style.css'), 'utf8')
    assert.equal(cssSrc.includes('color-scheme: dark;'), true)
    assert.equal(cssSrc.includes('color-scheme: light;'), true)
    assert.equal(cssSrc.includes(':root[data-theme="dark"]'), true)
    assert.equal(cssSrc.includes('@media (prefers-color-scheme: dark)'), true)
    assert.equal(cssSrc.includes('appearance: none;'), true)
  })

  test('contains none of the removed over-explanatory UI filler copy in src', () => {
    const files = collectFiles(join(REPO_ROOT, 'src'))
    const bannedCopy = [
      'Used to encrypt locally; never sent to the server.',
      'Shortcuts are paused automatically while typing in inputs.',
      'Fetching the file details and reserving the preview space.',
      'Write-only; never shown after saving.',
      '<small>Shown in navigation.</small>',
      'Browser tab and share pages.',
      'Sidebar and favicon.',
      'Resized to 128×128.',
      'No auto-delete',
    ]
    const offenders: Array<{ file: string; phrase: string }> = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const phrase of bannedCopy) {
        if (text.includes(phrase)) offenders.push({ file, phrase })
      }
    }
    assert.deepEqual(offenders, [], `Found banned filler copy: ${JSON.stringify(offenders)}`)

    const adminVueFiles = [
      join(REPO_ROOT, 'src', 'views', 'AdminView.vue'),
      ...collectFiles(join(REPO_ROOT, 'src', 'components', 'admin'), new Set(['.vue'])),
    ]
    const strictTargets = [
      ...adminVueFiles,
      join(REPO_ROOT, 'src', 'components', 'SettingsPanel.vue'),
      join(REPO_ROOT, 'src', 'views', 'AccountSettingsView.vue'),
    ]
    for (const file of strictTargets) {
      const src = readFileSync(file, 'utf8')
      assert.equal(/<small[\s>]/i.test(src), false, `${file} must use InfoTip instead of inline <small> descriptions`)
      assert.equal(/class=["'][^"']*field-hint/.test(src), false, `${file} must not render inline .field-hint blocks`)
    }
    const adminCombined = adminVueFiles.map((file) => readFileSync(file, 'utf8')).join('\n')
    assert.equal(adminCombined.includes('<output'), false, 'File size limit must not duplicate Unlimited/limit in an <output> element')
    const rangeMatch = adminCombined.match(/<div class="range-labels">([\s\S]*?)<\/div>/)
    assert.ok(rangeMatch, 'Admin range-labels block missing')
    assert.equal(rangeMatch[1].includes('Unlimited'), false, 'Slider range-labels must not repeat Unlimited')
  })

  test('non-login secret inputs avoid native password/new-password autofill traps and use CSS masking', () => {
    const cssSrc = readFileSync(join(REPO_ROOT, 'src', 'style.css'), 'utf8')
    assert.match(cssSrc, /\.secret-masked\s*\{[^}]*-webkit-text-security:\s*disc;/s)

    const adminVueFiles = [
      join(REPO_ROOT, 'src', 'views', 'AdminView.vue'),
      ...collectFiles(join(REPO_ROOT, 'src', 'components', 'admin'), new Set(['.vue'])),
    ]
    const nonLoginSecretFiles = [
      join(REPO_ROOT, 'src', 'components', 'FilesTab.vue'),
      ...adminVueFiles,
      join(REPO_ROOT, 'src', 'components', 'HistoryTab.vue'),
      join(REPO_ROOT, 'src', 'components', 'FilePreview.vue'),
      join(REPO_ROOT, 'src', 'views', 'PasswordFileView.vue'),
    ]
    for (const file of nonLoginSecretFiles) {
      const src = readFileSync(file, 'utf8')
      assert.equal(/type=["']password["']/.test(src), false, `${file} must not use native type="password"`)
      assert.equal(/:type=["'][^"']*['"]password['"]/.test(src), false, `${file} must not dynamically switch to type="password"`)
      assert.equal(/autocomplete=["']new-password["']/.test(src), false, `${file} must not use autocomplete="new-password"`)
    }

    const requiredIgnored = [
      [join(REPO_ROOT, 'src', 'components', 'FilesTab.vue'), 'id="upload-encrypt-password"'],
      [join(REPO_ROOT, 'src', 'components', 'admin', 'AdminWebhooksTab.vue'), 'id="webhook-secret"'],
      [join(REPO_ROOT, 'src', 'components', 'admin', 'AdminSettingsTab.vue'), 'settingsForm.turnstile_secret_key'],
      [join(REPO_ROOT, 'src', 'components', 'admin', 'AdminUsersTab.vue'), 'id="create-user-password"'],
      [join(REPO_ROOT, 'src', 'views', 'PasswordFileView.vue'), 'id="pw-password-input"'],
    ] as const
    for (const [file, marker] of requiredIgnored) {
      const src = readFileSync(file, 'utf8')
      const idx = src.indexOf(marker)
      assert.notEqual(idx, -1, `${file} missing ${marker}`)
      const snippet = src.slice(Math.max(0, idx - 80), idx + 450)
      assert.equal(snippet.includes('data-bwignore="true"'), true, `${marker} in ${file} must opt out of Bitwarden autofill`)
    }
  })

  test('file-list row action buttons stay rounded and mobile grid cells do not paint square hover/active boxes', () => {
    const cssSrc = readFileSync(join(REPO_ROOT, 'src', 'style.css'), 'utf8')
    assert.match(cssSrc, /\.btn-ghost\s*\{[^}]*border-radius:\s*var\(--radius-sm\);/s)

    const historySrc = readFileSync(join(REPO_ROOT, 'src', 'components', 'HistoryTab.vue'), 'utf8')
    assert.match(historySrc, /\.action-btn\s*\{[^}]*border-radius:\s*var\(--radius-sm\);/s)
    assert.match(
      historySrc,
      /\.file-table tr\.file-row:hover td,\s*\.file-table tr\.file-row\.active-row td\s*\{\s*background:\s*transparent;/s,
    )

    const adminFiles = [
      join(REPO_ROOT, 'src', 'views', 'AdminView.vue'),
      ...collectFiles(join(REPO_ROOT, 'src', 'components', 'admin'), new Set(['.vue', '.css'])),
    ]
    const adminSrc = adminFiles.map((file) => readFileSync(file, 'utf8')).join('\n')
    assert.match(adminSrc, /\.user-more\s*\{[^}]*border-radius:\s*var\(--radius-sm\);/s)
    assert.match(adminSrc, /\.upload-more\[aria-expanded="true"\]\s*\{[^}]*background:\s*var\(--surface2\);/s)
    assert.match(
      adminSrc,
      /\.uploads-table tbody tr:has\(input\[type="checkbox"\]:checked\) td\s*\{\s*background:\s*transparent;/s,
    )
  })

  test('scoped styles never target BaseModal teleported dialog-class or backdrop-class directly', () => {
    const vueFiles = collectFiles(join(REPO_ROOT, 'src'), new Set(['.vue']))
    const offenders: Array<{ file: string; className: string; selector: string }> = []

    for (const file of vueFiles) {
      const src = readFileSync(file, 'utf8')
      const modalClasses = new Set<string>()
      for (const tagMatch of src.matchAll(/<BaseModal\b([\s\S]*?)>/g)) {
        const attrs = tagMatch[1]
        for (const attrMatch of attrs.matchAll(/\b(?:dialog-class|backdrop-class)="([^"]+)"/g)) {
          for (const cls of attrMatch[1].split(/\s+/).filter(Boolean)) {
            modalClasses.add(cls)
          }
        }
      }
      if (!modalClasses.size) continue

      for (const styleMatch of src.matchAll(/<style\b[^>]*\bscoped\b[^>]*>([\s\S]*?)<\/style>/g)) {
        const css = styleMatch[1].replace(/\/\*[\s\S]*?\*\//g, '')
        // Strip declaration blocks carefully by scanning braces so @media blocks are checked too.
        let i = 0
        const selectors: string[] = []
        let buf = ''
        while (i < css.length) {
          const ch = css[i]
          if (ch === '{') {
            const header = buf.trim()
            buf = ''
            if (header.startsWith('@')) {
              i++
              continue
            }
            if (header) selectors.push(header)
            // Skip declaration block body.
            let depth = 1
            i++
            while (i < css.length && depth > 0) {
              if (css[i] === '{') depth++
              else if (css[i] === '}') depth--
              i++
            }
            continue
          }
          if (ch === '}') {
            buf = ''
            i++
            continue
          }
          buf += ch
          i++
        }

        for (const selector of selectors) {
          const cleaned = selector.replace(/:deep\([^)]*\)/g, '')
          for (const className of modalClasses) {
            const re = new RegExp(`\\.${className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zA-Z0-9_-])`)
            if (re.test(cleaned)) {
              offenders.push({ file, className, selector })
            }
          }
        }
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found scoped CSS targeting teleported BaseModal classes (move inside slot wrapper or pass props): ${JSON.stringify(offenders)}`,
    )
  })
})
