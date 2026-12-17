<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  rememberEncryptedFile,
  rawFileNameFromPublicPath,
  resolveDecryptionKey,
  sanitizeDecryptedMimeType,
  type EncryptedMetadata,
} from '../lib/e2ee'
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
import { fetchAndDecryptEncryptedFile, LARGE_ENCRYPTED_BYTES } from '../lib/filePayload'
import { useNotificationStore } from '../stores/notifications'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import StatusBadge from '../components/StatusBadge.vue'

const route = useRoute()
const router = useRouter()
const notificationStore = useNotificationStore()
const { appName, publicSettings, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

const loading = ref(true)
const error = ref('')
const previewObjectUrl = ref('')
const downloadObjectUrl = ref('')
const textPreview = ref('')
const textPreviewTruncated = ref(false)
const truncatedForPreview = ref(false)
const downloadingFull = ref(false)
const linkCopied = ref(false)
const textCopied = ref(false)
const metadata = ref<EncryptedMetadata | null>(null)
const status = ref('Preparing encrypted paste…')
const statusStep = ref<'idle' | 'resolving' | 'downloading' | 'decrypting' | 'previewing' | 'ready'>('idle')
const resolvedFileName = ref('')
const largeConfirmMeta = shallowRef<EncryptedMetadata | null>(null)
const decryptedKeyRef = shallowRef<CryptoKey | null>(null)
const sourceUrlsRef = ref<string[]>([])

let activeController: AbortController | null = null
let activeLoadSeq = 0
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

const fileName = computed(() => {
  const pk = String(route.params.filekey ?? '')
  if (pk) return decodeFileToken(pk.split('+')[0])
  // backward compat: old query params
  const fromQuery = String(route.query.f ?? '')
  if (fromQuery) return fromQuery
  return rawFileNameFromPublicPath(window.location.pathname) || ''
})

const key = computed(() => {
  if (route.hash) {
    try {
      return decodeURIComponent(route.hash.slice(1))
    } catch {
      return route.hash.slice(1)
    }
  }
  const pk = String(route.params.filekey ?? '')
  if (pk.includes('+')) return pk.split('+')[1]
  return String(route.query.k ?? '')
})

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

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function setStage(step: typeof statusStep.value, message: string) {
  statusStep.value = step
  status.value = message
  await yieldToBrowser()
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
    notificationStore.push('Link copied')
  } catch {
    notificationStore.push('Could not copy link', 'error')
  }
}

async function copyTextContent() {
  try {
    await writeClipboard(textPreview.value)
    textCopied.value = true
    if (textCopiedTimer) clearTimeout(textCopiedTimer)
    textCopiedTimer = setTimeout(() => { textCopied.value = false }, 1400)
    notificationStore.push('Text copied')
  } catch {
    notificationStore.push('Could not copy text', 'error')
  }
}

async function populateTextPreview(blob: Blob, totalSize: number) {
  const truncatedBytes = blob.size > TEXT_PREVIEW_BYTES || totalSize > TEXT_PREVIEW_BYTES
  const previewText = await blob.slice(0, TEXT_PREVIEW_BYTES).text()
  const truncated = truncatedBytes || previewText.length > TEXT_PREVIEW_CHARS
  textPreviewTruncated.value = truncated
  textPreview.value = truncated ? `${previewText.slice(0, TEXT_PREVIEW_CHARS)}\n\n…` : previewText
}

async function decryptFullOnDemand(mode: 'download' | 'raw') {
  const cryptoKey = decryptedKeyRef.value
  const urls = sourceUrlsRef.value
  if (!cryptoKey || !urls.length || downloadingFull.value) return
  downloadingFull.value = true
  try {
    const result = await fetchAndDecryptEncryptedFile(urls, Promise.resolve(cryptoKey), {
      onProgress: (percent) => {
        status.value = `Decrypting full file… ${percent}%`
      },
    })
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
    notificationStore.push(e?.message ?? 'Could not decrypt full file', 'error')
  } finally {
    downloadingFull.value = false
  }
}

async function confirmLargeDownload() {
  if (!largeConfirmMeta.value) return
  await load(true)
}

async function load(allowLarge = false) {
  activeController?.abort()
  const controller = new AbortController()
  activeController = controller
  const seq = ++activeLoadSeq

  clearObjectUrls()
  metadata.value = null
  textPreview.value = ''
  textPreviewTruncated.value = false
  truncatedForPreview.value = false
  error.value = ''
  resolvedFileName.value = ''
  largeConfirmMeta.value = null
  decryptedKeyRef.value = null
  statusStep.value = 'idle'

  if (!fileName.value || !key.value) {
    error.value = 'Missing encrypted file or key'
    loading.value = false
    return
  }

  loading.value = true
  const startedAt = performance.now()
  try {
    await refreshPublicSettings()
    if (seq !== activeLoadSeq) return

    await setStage('resolving', 'Resolving encrypted paste…')
    const resolvedName = await resolveFileName(fileName.value)
    if (seq !== activeLoadSeq) return
    resolvedFileName.value = resolvedName

    const urls = [fileUrl(resolvedName), downloadFileUrl(resolvedName), browserFileUrl(resolvedName)]
    sourceUrlsRef.value = urls

    await setStage('downloading', 'Downloading & decrypting in this browser…')
    const keyPromise = resolveDecryptionKey({ rawKey: key.value })
    let pendingLargeMeta: EncryptedMetadata | null = null
    const textPreviewHint = isKnownTextFileName(resolvedName)

    const result = await fetchAndDecryptEncryptedFile(urls, keyPromise, {
      probePrefixFirst: !allowLarge,
      signal: controller.signal,
      maxPlaintextBytes: textPreviewHint ? TEXT_PREVIEW_BYTES + 1 : undefined,
      onPrefix: ({ totalSize }) => {
        if (!allowLarge && (totalSize ?? 0) > LARGE_ENCRYPTED_BYTES) {
          pendingLargeMeta = {
            name: resolvedName.replace(/\.rpenc$/i, ''),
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
        statusStep.value = 'decrypting'
        status.value = `Decrypting ${headerMeta.name}…`
      },
      onProgress: (percent) => {
        statusStep.value = 'decrypting'
        status.value = `Decrypting in this browser… ${percent}%`
      },
    }).catch((err) => {
      if (pendingLargeMeta) {
        return null
      }
      throw err
    })

    if (seq !== activeLoadSeq) return

    if (pendingLargeMeta) {
      largeConfirmMeta.value = pendingLargeMeta
      await setStage('idle', 'Large encrypted file')
      return
    }

    if (!result) return

    const cryptoKey = await keyPromise
    if (seq !== activeLoadSeq) return
    decryptedKeyRef.value = cryptoKey

    metadata.value = result.metadata
    rememberEncryptedFile(resolvedName, key.value, result.metadata, publicSiteOrigin())

    const previewMime = sanitizeDecryptedMimeType(result.metadata.type, 'preview')
    const downloadMime = sanitizeDecryptedMimeType(result.metadata.type, 'download')
    const previewBlob = new Blob([result.blob], { type: previewMime })
    const downloadBlob = new Blob([result.blob], { type: downloadMime })

    previewObjectUrl.value = URL.createObjectURL(previewBlob)
    downloadObjectUrl.value = URL.createObjectURL(downloadBlob)
    truncatedForPreview.value = result.blob.size < result.metadata.size

    if (previewMime.startsWith('text/')) {
      await setStage('previewing', 'Preparing a safe text preview…')
      await populateTextPreview(previewBlob, result.metadata.size)
    }

    const seconds = Math.max(0.1, (performance.now() - startedAt) / 1000)
    await setStage('ready', `Decrypted in ${seconds.toFixed(1)} seconds`)
    notificationStore.push(status.value)
  } catch (e: any) {
    if (seq !== activeLoadSeq) return
    if (e instanceof DOMException && e.name === 'AbortError') return
    if (e?.message === 'File payload is not encrypted' || e?.message === 'This file is not a supported encrypted file') {
      if (resolvedFileName.value && !resolvedFileName.value.toLowerCase().endsWith('.rpenc')) {
        await router.replace({ path: `/file/${encodeURIComponent(resolvedFileName.value)}/preview` })
        return
      }
    }
    error.value = e?.message ?? 'Could not decrypt file'
  } finally {
    if (seq === activeLoadSeq) loading.value = false
  }
}

watch([fileName, key], () => void load(false), { immediate: true })

onBeforeUnmount(() => {
  activeLoadSeq += 1
  activeController?.abort()
  clearObjectUrls()
  if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
  if (textCopiedTimer) clearTimeout(textCopiedTimer)
})
</script>

<template>
  <main class="decrypt-page">
    <div class="decrypt-shell">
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

      <section class="decrypt-panel">
        <div class="decrypt-topline">
          <div class="seal-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M12 3 4 7v5c0 5 3.4 8 8 9 4.6-1 8-4 8-9V7l-8-4Z"/>
              <path d="M9.5 12.5 11 14l3.5-4"/>
            </svg>
          </div>
          <div class="topline-copy">
            <div class="eyebrow">End-to-end encrypted</div>
            <div class="subline" aria-live="polite">{{ status }}</div>
          </div>
        </div>

        <div v-if="loading" class="decrypt-loading">
          <div class="stage-list" aria-label="Decryption progress">
            <span
              :class="{ active: statusStep === 'resolving', complete: ['downloading', 'decrypting', 'previewing', 'ready'].includes(statusStep) }"
              :aria-current="statusStep === 'resolving' ? 'step' : undefined"
            >Resolve</span>
            <span
              :class="{ active: statusStep === 'downloading', complete: ['decrypting', 'previewing', 'ready'].includes(statusStep) }"
              :aria-current="statusStep === 'downloading' ? 'step' : undefined"
            >Download</span>
            <span
              :class="{ active: statusStep === 'decrypting', complete: ['previewing', 'ready'].includes(statusStep) }"
              :aria-current="statusStep === 'decrypting' ? 'step' : undefined"
            >Decrypt</span>
            <span
              :class="{ active: statusStep === 'previewing', complete: statusStep === 'ready' }"
              :aria-current="statusStep === 'previewing' ? 'step' : undefined"
            >Preview</span>
          </div>
          <div class="skeleton-block skeleton-title"></div>
          <div class="skeleton-grid">
            <span></span>
            <span></span>
          </div>
        </div>

        <div v-else-if="error" class="state error" role="alert">
          <p>{{ error }}</p>
          <div class="error-actions">
            <button type="button" class="btn-secondary btn-sm" @click="load(false)">Retry</button>
            <router-link to="/files" class="btn-link btn-ghost btn-sm">Go to Files</router-link>
          </div>
        </div>

        <div v-else-if="largeConfirmMeta" class="large-confirm" data-testid="large-encrypted-confirm">
          <p class="state">
            This encrypted file ({{ largeConfirmMeta.name }}) is {{ formatBytes(largeConfirmMeta.size) }}. It has to be downloaded and decrypted in this browser, which needs about twice that much free disk space while the encrypted and decrypted copies both exist.
          </p>
          <div class="actions">
            <button class="btn-primary" type="button" @click="confirmLargeDownload">Download and decrypt</button>
          </div>
        </div>

        <template v-else-if="metadata && previewObjectUrl">
          <div class="preview-header">
            <div class="preview-title-row">
              <h1>{{ metadata.name }}</h1>
              <StatusBadge variant="enabled" label="Encrypted" />
            </div>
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
          <p v-else class="state">No inline preview available. Use <strong>Download decrypted file</strong> below.</p>

          <div class="actions">
            <button
              v-if="truncatedForPreview"
              type="button"
              class="btn-primary"
              :disabled="downloadingFull"
              @click="decryptFullOnDemand('download')"
            >
              {{ downloadingFull ? 'Decrypting…' : 'Download decrypted file' }}
            </button>
            <a v-else class="btn-link btn-primary" :href="downloadObjectUrl" :download="metadata.name">
              Download decrypted file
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
.decrypt-page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.decrypt-shell {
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
.decrypt-panel {
  position: relative;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-sm), var(--card-inset);
  padding: var(--space-5);
  animation: panel-in var(--duration-base) var(--ease-out) both;
}
.decrypt-topline {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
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
.eyebrow {
  color: var(--accent);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.subline {
  color: var(--text2);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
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
h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  overflow-wrap: anywhere;
  margin: 0;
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
.state.error {
  display: grid;
  gap: var(--space-3);
  text-align: left;
  color: var(--red);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-md);
  background: var(--danger-bg);
  padding: var(--space-4);
}
.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.decrypt-loading {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-2) 0 var(--space-1);
}
.stage-list {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-2);
}
.stage-list span {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text2);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
  padding: var(--space-2);
  text-align: center;
}
.stage-list span.active {
  border-color: color-mix(in srgb, var(--accent) 50%, var(--border));
  background: var(--accent-soft);
  color: var(--text);
  font-weight: 600;
}
.stage-list span.complete {
  color: var(--accent);
}
.skeleton-block,
.skeleton-grid span {
  display: block;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: linear-gradient(90deg, var(--bg2), var(--surface2), var(--bg2));
  background-size: 220% 100%;
  animation: skeleton-sweep 1.4s var(--ease-out) infinite;
}
.skeleton-title {
  height: 76px;
}
.skeleton-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}
.skeleton-grid span {
  height: 52px;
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

@keyframes skeleton-sweep {
  from { background-position: 120% 0; }
  to { background-position: -120% 0; }
}

@media (max-width: 560px) {
  .decrypt-page {
    align-items: flex-start;
    padding: var(--space-4) var(--space-3) calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
  }
  .decrypt-panel {
    padding: var(--space-4);
  }
  .decrypt-page .preview-frame,
  .decrypt-page .preview-frame img,
  .decrypt-page .preview-frame video {
    max-height: 58dvh;
  }
  .actions {
    align-items: stretch;
    flex-direction: column;
  }
}
</style>
