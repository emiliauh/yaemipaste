<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useRoute } from 'vue-router'
import {
  browserFileUrl,
  decodeFileToken,
  displayUploaderName,
  downloadFileUrl,
  fileUrl,
  formatBytes,
  formatTimestamp,
  publicSiteOrigin,
  resolveFileName,
} from '../lib/api'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'
import {
  rememberEncryptedFile,
  resolveDecryptionKey,
  sanitizeDecryptedMimeType,
  type EncryptedMetadata,
} from '../lib/e2ee'
import { fetchAndDecryptEncryptedFile, LARGE_ENCRYPTED_BYTES } from '../lib/filePayload'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import { useNotificationStore } from '../stores/notifications'
import StatusBadge from '../components/StatusBadge.vue'

const route = useRoute()
const notifications = useNotificationStore()
const { appName, publicSettings, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

const filekey = computed(() => String(route.params.filekey ?? ''))
const fileName = computed(() => {
  try {
    return decodeFileToken(filekey.value.split('+')[0])
  } catch {
    return ''
  }
})
const salt = computed(() => {
  const keyPart = filekey.value.split('+').slice(1).join('+')
  return keyPart.startsWith('pw:') ? keyPart.slice(3) : ''
})

const password = ref('')
const showPassword = ref(false)
const decrypting = ref(false)
const decryptStatus = ref('')
const error = ref('')
const previewObjectUrl = ref('')
const downloadObjectUrl = ref('')
const textPreview = ref('')
const metadata = ref<EncryptedMetadata | null>(null)
const decrypted = ref(false)
const resolvedFileName = ref('')
const textPreviewTruncated = ref(false)
const truncatedForPreview = ref(false)
const downloadingFull = ref(false)
const linkCopied = ref(false)
const textCopied = ref(false)
const largeConfirmMeta = shallowRef<EncryptedMetadata | null>(null)
const decryptedKeyRef = shallowRef<CryptoKey | null>(null)
const sourceUrlsRef = ref<string[]>([])

let activeController: AbortController | null = null
let linkCopiedTimer: ReturnType<typeof setTimeout> | null = null
let textCopiedTimer: ReturnType<typeof setTimeout> | null = null

const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000
const TEXT_EXTENSIONS = new Set([
  'txt', 'log', 'md', 'markdown', 'csv', 'json', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg',
  'js', 'ts', 'tsx', 'jsx', 'py', 'rs', 'go', 'java', 'c', 'cc', 'cpp', 'h', 'hpp', 'css', 'htm', 'html', 'sh',
])

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

const safePreviewMime = computed(() =>
  metadata.value ? sanitizeDecryptedMimeType(metadata.value.type, 'preview') : 'application/octet-stream',
)
const isImage = computed(() => safePreviewMime.value.startsWith('image/'))
const isVideo = computed(() => safePreviewMime.value.startsWith('video/'))
const isText = computed(() => safePreviewMime.value.startsWith('text/'))
const formattedTimestamp = computed(() => {
  const raw = metadata.value?.createdAt
  if (!raw) return 'Unknown date'
  const formatted = formatTimestamp(raw)
  return formatted === 'N/A' ? raw : formatted
})

function isKnownTextFileName(name: string): boolean {
  const stripped = name.replace(/\.rpenc$/i, '').replace(/\.\d{6,}$/, '')
  const ext = stripped.split('.').pop()?.toLowerCase() ?? ''
  return TEXT_EXTENSIONS.has(ext)
}

function clearObjectUrls() {
  if (previewObjectUrl.value) URL.revokeObjectURL(previewObjectUrl.value)
  if (downloadObjectUrl.value) URL.revokeObjectURL(downloadObjectUrl.value)
  previewObjectUrl.value = ''
  downloadObjectUrl.value = ''
}

async function writeClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = value
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  const ok = document.execCommand('copy')
  textarea.remove()
  if (!ok) throw new Error('Clipboard unavailable')
}

async function copyShareLink() {
  try {
    await writeClipboard(window.location.href)
    linkCopied.value = true
    if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
    linkCopiedTimer = setTimeout(() => { linkCopied.value = false }, 1400)
    notifications.push('Link copied')
  } catch {
    notifications.push('Could not copy link', 'error')
  }
}

async function copyTextContent() {
  try {
    await writeClipboard(textPreview.value)
    textCopied.value = true
    if (textCopiedTimer) clearTimeout(textCopiedTimer)
    textCopiedTimer = setTimeout(() => { textCopied.value = false }, 1400)
    notifications.push('Text copied')
  } catch {
    notifications.push('Could not copy text', 'error')
  }
}

async function decryptFullOnDemand(mode: 'download' | 'raw') {
  const cryptoKey = decryptedKeyRef.value
  const urls = sourceUrlsRef.value
  if (!cryptoKey || !urls.length || downloadingFull.value) return
  downloadingFull.value = true
  try {
    const result = await fetchAndDecryptEncryptedFile(urls, Promise.resolve(cryptoKey))
    const mime = sanitizeDecryptedMimeType(result.metadata.type, mode === 'download' ? 'download' : 'preview')
    const fullBlob = new Blob([result.blob], { type: mime })
    const url = URL.createObjectURL(fullBlob)
    if (mode === 'download') {
      const a = document.createElement('a')
      a.href = url
      a.download = result.metadata.name
      document.body.appendChild(a)
      a.click()
      a.remove()
    } else {
      window.open(url, '_blank', 'noopener')
    }
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  } catch (e: any) {
    notifications.push(e?.message ?? 'Could not decrypt full file', 'error')
  } finally {
    downloadingFull.value = false
  }
}

async function decrypt(allowLarge = false) {
  if (!password.value.trim()) {
    error.value = 'Password is required'
    return
  }
  if (!salt.value) {
    error.value = 'Invalid link: missing password salt'
    return
  }

  activeController?.abort()
  const controller = new AbortController()
  activeController = controller

  error.value = ''
  largeConfirmMeta.value = null
  decrypting.value = true
  decryptStatus.value = 'Deriving decryption key…'
  try {
    await refreshPublicSettings()
    resolvedFileName.value = await resolveFileName(fileName.value)
    const urls = [
      fileUrl(resolvedFileName.value),
      downloadFileUrl(resolvedFileName.value),
      browserFileUrl(resolvedFileName.value),
    ]
    sourceUrlsRef.value = urls

    const keyPromise = resolveDecryptionKey({ password: password.value, salt: salt.value })
    decryptStatus.value = 'Checking password and downloading…'

    let pendingLargeMeta: EncryptedMetadata | null = null
    const textPreviewHint = isKnownTextFileName(resolvedFileName.value)

    const result = await fetchAndDecryptEncryptedFile(urls, keyPromise, {
      probePrefixFirst: !allowLarge,
      signal: controller.signal,
      maxPlaintextBytes: textPreviewHint ? TEXT_PREVIEW_BYTES + 1 : undefined,
      onPrefix: ({ totalSize }) => {
        if (!allowLarge && (totalSize ?? 0) > LARGE_ENCRYPTED_BYTES) {
          pendingLargeMeta = {
            name: resolvedFileName.value.replace(/\.rpenc$/i, ''),
            type: 'application/octet-stream',
            size: totalSize!,
            createdAt: '',
            uploader: '',
          }
          return 'abort'
        }
      },
      onHeader: (headerMeta) => {
        if (!allowLarge && headerMeta.size > LARGE_ENCRYPTED_BYTES) {
          pendingLargeMeta = headerMeta
          return 'abort'
        }
        decryptStatus.value = `Decrypting ${headerMeta.name}…`
      },
      onProgress: (percent) => {
        decryptStatus.value = `Decrypting file… ${percent}%`
      },
    }).catch((err) => {
      if (pendingLargeMeta) return null
      throw err
    })

    if (pendingLargeMeta) {
      largeConfirmMeta.value = pendingLargeMeta
      return
    }
    if (!result) return

    decryptedKeyRef.value = await keyPromise
    clearObjectUrls()
    metadata.value = result.metadata
    rememberEncryptedFile(resolvedFileName.value, `pw:${salt.value}`, result.metadata, publicSiteOrigin())

    const previewMime = sanitizeDecryptedMimeType(result.metadata.type, 'preview')
    const downloadMime = sanitizeDecryptedMimeType(result.metadata.type, 'download')
    const previewBlob = new Blob([result.blob], { type: previewMime })
    const downloadBlob = new Blob([result.blob], { type: downloadMime })

    previewObjectUrl.value = URL.createObjectURL(previewBlob)
    downloadObjectUrl.value = URL.createObjectURL(downloadBlob)
    truncatedForPreview.value = result.blob.size < result.metadata.size

    if (previewMime.startsWith('text/')) {
      const previewText = await previewBlob.slice(0, TEXT_PREVIEW_BYTES).text()
      const truncated = previewBlob.size > TEXT_PREVIEW_BYTES
        || result.metadata.size > TEXT_PREVIEW_BYTES
        || previewText.length > TEXT_PREVIEW_CHARS
      textPreviewTruncated.value = truncated
      textPreview.value = truncated ? `${previewText.slice(0, TEXT_PREVIEW_CHARS)}\n\n…` : previewText
    }
    decrypted.value = true
  } catch (e: any) {
    if (e instanceof DOMException && e.name === 'AbortError') return
    error.value = e?.message ?? 'Decryption failed'
  } finally {
    decrypting.value = false
    decryptStatus.value = ''
  }
}

onBeforeUnmount(() => {
  activeController?.abort()
  clearObjectUrls()
  if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
  if (textCopiedTimer) clearTimeout(textCopiedTimer)
})
</script>

<template>
  <main class="pw-page">
    <div class="pw-shell">
      <header class="standalone-topbar">
        <router-link to="/files" class="standalone-brand">
          <span class="standalone-brand-mark" aria-hidden="true">
            <img v-if="brandLogo.type === 'upload' && brandLogo.dataUrl" :src="brandLogo.dataUrl" alt="" />
            <svg v-else viewBox="0 0 24 24" focusable="false" v-html="presetInnerSvg(brandLogo.preset ?? 'trash')"></svg>
          </span>
          <span>{{ appName }}</span>
        </router-link>
        <button
          type="button"
          class="btn-secondary btn-sm theme-toggle-btn"
          :aria-label="nextThemeLabel"
          :title="nextThemeLabel"
          @click="toggleTheme"
        >
          <svg v-if="appliedTheme === 'dark'" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2m-7.1-15.1 1.4 1.4m11.4 11.4 1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4" />
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20.5 14.5A7.5 7.5 0 0 1 9.5 3.5 9 9 0 1 0 20.5 14.5Z" />
          </svg>
          <span>{{ appliedTheme === 'dark' ? 'Light' : 'Dark' }}</span>
        </button>
      </header>

      <section class="pw-panel">
        <template v-if="!decrypted">
          <div class="pw-topline">
            <div class="seal-mark" aria-hidden="true">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
                <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
              </svg>
            </div>
            <div>
              <h1>Unlock protected file</h1>
              <p class="subline">Enter the password to decrypt and view this file.</p>
            </div>
          </div>

          <div v-if="largeConfirmMeta" class="large-confirm" data-testid="large-encrypted-confirm">
            <p class="state">
              This encrypted file ({{ largeConfirmMeta.name }}) is {{ formatBytes(largeConfirmMeta.size) }}. Decrypting it in this browser needs about twice that much free disk space.
            </p>
            <div class="actions">
              <button class="btn-primary" type="button" :disabled="decrypting" @click="decrypt(true)">Download and decrypt</button>
            </div>
          </div>

          <form v-else class="pw-form" @submit.prevent="decrypt(false)">
            <div class="field">
              <label for="pw-password-input">Password</label>
              <div class="password-wrap">
                <input
                  id="pw-password-input"
                  v-model="password"
                  :type="showPassword ? 'text' : 'password'"
                  autocomplete="off"
                  placeholder="Enter password…"
                  autofocus
                  :disabled="decrypting"
                  :aria-invalid="error ? 'true' : undefined"
                  :aria-describedby="error ? 'pw-decrypt-error' : undefined"
                />
                <button
                  type="button"
                  class="password-toggle"
                  :aria-label="showPassword ? 'Hide password' : 'Show password'"
                  :title="showPassword ? 'Hide password' : 'Show password'"
                  :disabled="decrypting"
                  @click="showPassword = !showPassword"
                >
                  <svg v-if="showPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M3 3l18 18"/>
                    <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/>
                    <path d="M9.9 4.2A10.8 10.8 0 0 1 12 4c5.3 0 9.5 4.2 10.5 8-.4 1.6-1.5 3.3-3 4.8"/>
                    <path d="M6.2 6.2C4.3 7.7 2.9 9.8 2 12c1 3.8 5.2 8 10 8 1 0 2-.2 2.9-.5"/>
                  </svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M2 12s3.8-8 10-8 10 8 10 8-3.8 8-10 8-10-8-10-8z"/>
                    <circle cx="12" cy="12" r="3"/>
                  </svg>
                </button>
              </div>
            </div>
            <div v-if="error" id="pw-decrypt-error" class="error-msg" role="alert">{{ error }}</div>
            <div v-else-if="decrypting && decryptStatus" class="status-msg" role="status" aria-live="polite">{{ decryptStatus }}</div>
            <button type="submit" class="btn-primary" :disabled="decrypting || !password.trim()">
              {{ decrypting ? 'Decrypting…' : 'Decrypt' }}
            </button>
          </form>
        </template>

        <template v-else-if="metadata && previewObjectUrl">
          <div class="preview-header">
            <div class="preview-title-row">
              <h1>{{ metadata.name }}</h1>
              <StatusBadge variant="warning" label="Password-protected" />
            </div>
            <p class="unlocked-subtitle">Decrypted locally in your browser.</p>
            <div class="preview-meta-strip">
              <span>{{ safePreviewMime }}</span>
              <span aria-hidden="true">·</span>
              <span>{{ formatBytes(metadata.size) }}</span>
              <span aria-hidden="true">·</span>
              <span>Uploaded by {{ displayUploaderName(metadata.uploader) }}</span>
              <span aria-hidden="true">·</span>
              <time :title="metadata.createdAt || undefined">{{ formattedTimestamp }}</time>
            </div>
          </div>

          <div v-if="isImage" class="preview-frame">
            <img :src="previewObjectUrl" :alt="metadata.name" />
          </div>
          <div v-else-if="isVideo" class="preview-frame">
            <video :src="previewObjectUrl" controls preload="metadata" playsinline :aria-label="metadata.name" />
          </div>
          <div v-else-if="isText" class="code-preview-frame">
            <div class="code-preview-header">
              <span class="code-preview-mime">{{ safePreviewMime }}</span>
              <button type="button" class="btn-ghost btn-xs" @click="copyTextContent">
                {{ textCopied ? 'Copied' : 'Copy text' }}
              </button>
            </div>
            <pre class="text-preview">{{ textPreview }}</pre>
            <p v-if="textPreviewTruncated" class="preview-note">Preview truncated for performance. Download the file to view everything.</p>
          </div>
          <p v-else class="state">No inline preview available. Use <strong>Download file</strong> below.</p>

          <div class="actions">
            <button
              v-if="truncatedForPreview"
              type="button"
              class="btn-primary"
              :disabled="downloadingFull"
              @click="decryptFullOnDemand('download')"
            >
              {{ downloadingFull ? 'Decrypting…' : 'Download file' }}
            </button>
            <a v-else class="btn-link btn-primary" :href="downloadObjectUrl" :download="metadata.name">
              Download file
            </a>

            <button type="button" class="btn-secondary" @click="copyShareLink">
              {{ linkCopied ? 'Copied' : 'Copy link' }}
            </button>

            <button
              v-if="truncatedForPreview"
              type="button"
              class="btn-secondary"
              :disabled="downloadingFull"
              @click="decryptFullOnDemand('raw')"
            >
              View raw
            </button>
            <a
              v-else
              class="btn-link btn-secondary"
              :href="previewObjectUrl"
              target="_blank"
              rel="noopener"
            >
              View raw
            </a>
          </div>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.pw-page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.pw-shell {
  width: min(820px, 100%);
  display: grid;
  gap: var(--space-3);
}
.standalone-topbar {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.standalone-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  text-decoration: none;
}
.standalone-brand:hover {
  color: var(--accent);
}
.standalone-brand-mark {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--accent);
}
.standalone-brand-mark svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.standalone-brand-mark img {
  width: 18px;
  height: 18px;
  object-fit: contain;
}
.theme-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.theme-toggle-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.pw-panel {
  position: relative;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-sm), var(--card-inset);
  padding: var(--space-5);
  animation: panel-in var(--duration-base) var(--ease-out) both;
}
.pw-topline {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-5);
}
.seal-mark {
  width: 34px;
  height: 34px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.pw-topline h1,
.preview-title-row h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  overflow-wrap: anywhere;
  margin: 0;
}
.subline {
  color: var(--text2);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
  margin-top: 2px;
}
.pw-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.field label {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 500;
}
.field input {
  width: 100%;
  min-height: 40px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
}
.password-wrap {
  position: relative;
}
.password-wrap input {
  padding-right: calc(var(--space-6) + var(--space-2));
}
.password-toggle {
  position: absolute;
  right: var(--space-1);
  top: 50%;
  transform: translateY(-50%);
  width: var(--space-6);
  height: var(--space-6);
  min-height: var(--space-6);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.password-toggle:hover {
  color: var(--text);
  background: var(--bg2);
}
.error-msg {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red);
  font-size: var(--fs-sm);
}
.status-msg {
  color: var(--text2);
  font-size: var(--fs-sm);
}
.pw-form .btn-primary {
  width: 100%;
  border-radius: var(--radius-sm);
  min-height: 40px;
}
.preview-header {
  display: grid;
  gap: var(--space-2);
}
.preview-title-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.unlocked-subtitle {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.preview-meta-strip {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  color: var(--text2);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.state {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  padding: var(--space-4) 0;
  text-align: center;
}
.preview-frame {
  margin-top: var(--space-4);
  display: flex;
  justify-content: center;
  max-height: 65vh;
  padding: var(--space-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
}
.preview-frame img,
.preview-frame video {
  max-width: 100%;
  max-height: 62vh;
  object-fit: contain;
  border-radius: var(--radius-sm);
}
.code-preview-frame {
  margin-top: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  overflow: hidden;
}
.code-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--border);
  background: var(--bg2);
}
.code-preview-mime {
  color: var(--text2);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
}
.text-preview {
  max-height: 48vh;
  overflow: auto;
  background: var(--bg);
  color: var(--text);
  padding: var(--space-3);
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.preview-note {
  padding: var(--space-2) var(--space-3);
  border-top: 1px solid var(--border);
  background: var(--bg2);
  color: var(--text2);
  font-size: var(--fs-xs);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
.btn-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-decoration: none;
}

@keyframes panel-in {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (max-width: 560px) {
  .pw-page {
    align-items: flex-start;
    padding: var(--space-4) var(--space-3) calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
  }
  .pw-panel {
    padding: var(--space-4);
  }
  .pw-page .preview-frame,
  .pw-page .preview-frame img,
  .pw-page .preview-frame video {
    max-height: 58dvh;
  }
  .actions {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
