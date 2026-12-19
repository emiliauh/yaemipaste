<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import {
  decodeFileToken,
  displayUploaderName,
  effectivePublicMimeType,
  formatBytes,
  formatTimestamp,
  getPublicFileMeta,
  preferredPublicFileName,
  publicDownloadFileUrl,
  publicDownloadUrl,
  publicFileUrl,
  publicPathRawFileUrl,
  publicRawFileUrl,
  resolveFileLookup,
  type PublicFileMeta,
} from '../lib/api'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'
import { getDemoRuntimeHooks } from '../lib/demo/hooks'
import { rawFileNameFromPublicPath } from '../lib/e2ee'
import { fetchPayloadPrefix } from '../lib/filePayload'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import { useNotificationStore } from '../stores/notifications'
import ShareXBadge from '../components/ShareXBadge.vue'
import StatusBadge from '../components/StatusBadge.vue'

const route = useRoute()
const notifications = useNotificationStore()
const { appName, publicSettings, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

const loading = ref(true)
const error = ref('')
const textPreview = ref('')
const textPreviewTruncated = ref(false)
const meta = ref<PublicFileMeta | null>(null)
const resolvedFileName = ref('')
const resolvedOwner = ref('')
const linkCopied = ref(false)
const textCopied = ref(false)
let linkCopiedTimer: ReturnType<typeof setTimeout> | null = null
let textCopiedTimer: ReturnType<typeof setTimeout> | null = null
let activeLoadSeq = 0

const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

const requestedFileName = computed(() => {
  const pk = String(route.params.filekey ?? '')
  if (pk) return decodeFileToken(pk.split('+')[0])
  // backward compat: old query params
  const fromPath = rawFileNameFromPublicPath(window.location.pathname)
  if (fromPath) return fromPath
  const publicPath = String(route.query.p ?? '')
  if (publicPath) return rawFileNameFromPublicPath(publicPath)
  return String(route.query.f ?? '').replace(/^\/+/, '')
})

const rawUrl = computed(() => {
  // Re-evaluate raw links when the public runtime API setting arrives.
  void publicSettings.value.base_api_url
  return resolvedFileName.value ? publicRawFileUrl(resolvedFileName.value) : ''
})
const downloadUrl = computed(() => {
  if (!resolvedFileName.value) return ''
  return getDemoRuntimeHooks()?.resolveDirectMediaUrl(resolvedFileName.value) || publicDownloadFileUrl(resolvedFileName.value)
})
const mediaUrl = computed(() => {
  if (!resolvedFileName.value) return ''
  return getDemoRuntimeHooks()?.resolveDirectMediaUrl(resolvedFileName.value) || rawUrl.value
})
const displayFileName = computed(() => preferredPublicFileName(meta.value, resolvedFileName.value || requestedFileName.value))
const effectiveMimeType = computed(() => effectivePublicMimeType(meta.value, resolvedFileName.value || requestedFileName.value))
const isImage = computed(() => effectiveMimeType.value.startsWith('image/'))
const isVideo = computed(() => effectiveMimeType.value.startsWith('video/'))
const isText = computed(() => effectiveMimeType.value.startsWith('text/'))
const isPdf = computed(() => effectiveMimeType.value === 'application/pdf')
const resolvedUploader = computed(() => {
  const apiUploader = displayUploaderName(meta.value?.uploader)
  if (apiUploader !== 'Anonymous') return apiUploader
  const tokenOwner = displayUploaderName(resolvedOwner.value)
  return tokenOwner === 'Anonymous' ? 'Anonymous' : tokenOwner
})
const isShareXUpload = computed(() => (meta.value?.source ?? '').trim().toLowerCase() === 'sharex')
const displayUploader = computed(() => resolvedUploader.value.replace(/\s+\(sharex\)$/i, '').trim() || 'Anonymous')
const formattedUploadDate = computed(() => {
  const raw = meta.value?.upload_date_utc
  if (!raw) return 'Unknown date'
  const formatted = formatTimestamp(raw)
  return formatted === 'N/A' ? raw : formatted
})

const openInAppExtensions = new Set([
  'sxcu',
  'exe',
  'msi',
  'dmg',
  'pkg',
  'appimage',
  'deb',
  'rpm',
  'apk',
  'ipa',
  'jar',
  'ps1',
  'bat',
  'cmd',
  'reg',
])

const shouldPreferAppOpen = computed(() => {
  const name = meta.value?.download_name || resolvedFileName.value || requestedFileName.value
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return openInAppExtensions.has(ext)
})

const openActionHref = computed(() => {
  if (shouldPreferAppOpen.value) return resolvedFileName.value ? publicDownloadUrl(resolvedFileName.value) : ''
  return rawUrl.value
})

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

async function loadTextPreview(seq: number) {
  textPreview.value = ''
  textPreviewTruncated.value = false
  if (!isText.value || !rawUrl.value) return
  const candidates = [rawUrl.value, publicPathRawFileUrl(resolvedFileName.value), publicFileUrl(resolvedFileName.value)]
  for (const url of candidates.filter((candidate, index, all) => all.indexOf(candidate) === index)) {
    try {
      // One byte past the limit shows whether the file continues beyond it.
      const prefix = await fetchPayloadPrefix(url, TEXT_PREVIEW_BYTES + 1)
      if (seq !== activeLoadSeq) return
      if (!prefix.ok) continue
      const truncatedBytes = prefix.bytes.byteLength > TEXT_PREVIEW_BYTES
      const payload = new TextDecoder().decode(prefix.bytes.subarray(0, TEXT_PREVIEW_BYTES))
      // Vite's SPA fallback is not file content. Try the public path before
      // showing it as a text preview when the API proxy is unavailable.
      if (url !== candidates.at(-1) && /^\s*<!doctype html/i.test(payload)) continue
      const truncated = truncatedBytes || payload.length > TEXT_PREVIEW_CHARS
      textPreviewTruncated.value = truncated
      textPreview.value = truncated ? `${payload.slice(0, TEXT_PREVIEW_CHARS)}\n\n…` : payload
      return
    } catch {
      // Try the next compatible public endpoint.
    }
  }
  throw new Error('Could not load text preview')
}

async function load() {
  const seq = ++activeLoadSeq
  error.value = ''
  loading.value = true
  meta.value = null
  textPreview.value = ''
  textPreviewTruncated.value = false
  resolvedFileName.value = ''
  resolvedOwner.value = ''
  if (!requestedFileName.value) {
    error.value = 'Missing file name'
    loading.value = false
    return
  }

  try {
    await refreshPublicSettings()
    if (seq !== activeLoadSeq) return
    const resolved = await resolveFileLookup(requestedFileName.value)
    if (seq !== activeLoadSeq) return
    const fileName = resolved.fileName
    if (fileName.toLowerCase().endsWith('.rpenc')) {
      throw new Error("This file is encrypted but the link doesn't include a decryption key. Ask whoever shared this file for the full link.")
    }
    resolvedFileName.value = fileName
    resolvedOwner.value = resolved.uploader ?? ''
    meta.value = await getPublicFileMeta(fileName)
    if (seq !== activeLoadSeq) return
    await loadTextPreview(seq)
  } catch (e: any) {
    if (seq === activeLoadSeq) error.value = e.message ?? 'Could not load preview'
  } finally {
    if (seq === activeLoadSeq) loading.value = false
  }
}

watch(requestedFileName, () => void load(), { immediate: true })

onBeforeUnmount(() => {
  activeLoadSeq += 1
  if (linkCopiedTimer) clearTimeout(linkCopiedTimer)
  if (textCopiedTimer) clearTimeout(textCopiedTimer)
})
</script>

<template>
  <main class="preview-page">
    <div class="preview-shell">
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

      <section class="preview-card">
        <div v-if="loading" class="preview-loading" role="status" aria-live="polite">
          <span class="visually-hidden">Loading file preview…</span>
          <div class="skeleton-bar skeleton-title"></div>
          <div class="skeleton-bar skeleton-meta"></div>
          <div class="skeleton-bar skeleton-body"></div>
        </div>

        <div v-else-if="error" class="state error" role="alert">
          <p>{{ error }}</p>
          <div class="error-actions">
            <button type="button" class="btn-secondary btn-sm" @click="load">Retry</button>
            <router-link to="/files" class="btn-link btn-ghost btn-sm">Go to Files</router-link>
          </div>
        </div>

        <template v-else-if="meta">
          <div class="preview-header">
            <div class="preview-title-row">
              <h1>{{ displayFileName }}</h1>
              <StatusBadge variant="neutral" label="Public" />
            </div>
            <div class="preview-meta-strip">
              <span>{{ effectiveMimeType }} · {{ formatBytes(meta.file_size) }}</span>
              <span aria-hidden="true">·</span>
              <span class="preview-owner">
                Uploaded by <span class="preview-uploader-name">{{ displayUploader }}</span>
                <ShareXBadge v-if="isShareXUpload" />
              </span>
              <span aria-hidden="true">·</span>
              <time :title="meta.upload_date_utc ?? undefined">{{ formattedUploadDate }}</time>
            </div>
          </div>

          <div v-if="isImage" class="preview-frame">
            <img :src="mediaUrl" :alt="displayFileName" />
          </div>
          <div v-else-if="isVideo" class="preview-frame">
            <video :src="mediaUrl" controls preload="metadata" playsinline :aria-label="displayFileName" />
          </div>
          <div v-else-if="isText" class="code-preview-frame">
            <div class="code-preview-header">
              <span class="code-preview-mime">{{ effectiveMimeType }}</span>
              <button type="button" class="btn-ghost btn-xs" @click="copyTextContent">
                {{ textCopied ? 'Copied' : 'Copy text' }}
              </button>
            </div>
            <pre class="text-preview">{{ textPreview }}</pre>
            <p v-if="textPreviewTruncated" class="preview-note">Preview truncated. Download or open raw for the full file.</p>
          </div>
          <iframe
            v-else-if="isPdf"
            class="preview-pdf"
            :src="rawUrl"
            title="PDF preview"
          />
          <div v-else class="no-preview">
            <p>No preview available for this file type.</p>
          </div>

          <div class="actions">
            <a class="btn-link btn-primary" :href="downloadUrl">Download file</a>
            <button type="button" class="btn-secondary" @click="copyShareLink">
              {{ linkCopied ? 'Copied' : 'Copy link' }}
            </button>
            <a
              class="btn-link btn-secondary"
              :href="openActionHref"
              :target="shouldPreferAppOpen ? undefined : '_blank'"
              rel="noopener"
              :download="shouldPreferAppOpen ? meta.download_name : undefined"
            >
              {{ shouldPreferAppOpen ? 'Open in app' : 'View raw' }}
            </a>
          </div>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.preview-page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.preview-shell {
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
.preview-card {
  position: relative;
  width: 100%;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-sm), var(--card-inset);
  padding: var(--space-5);
  animation: card-in var(--duration-base) var(--ease-out) both;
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
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  color: var(--text);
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
.preview-owner {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.preview-loading {
  display: grid;
  gap: var(--space-3);
}
.skeleton-bar {
  border-radius: var(--radius-sm);
  background: linear-gradient(90deg, var(--bg2), var(--surface2), var(--bg2));
  background-size: 220% 100%;
  animation: skeleton-sweep 1.4s var(--ease-out) infinite;
}
.skeleton-title {
  width: min(320px, 75%);
  height: 24px;
}
.skeleton-meta {
  width: min(440px, 90%);
  height: 16px;
}
.skeleton-body {
  width: 100%;
  height: 220px;
  border-radius: var(--radius-md);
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
.preview-pdf {
  margin-top: var(--space-4);
  width: 100%;
  min-height: 65vh;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
}
.no-preview {
  margin-top: var(--space-4);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  color: var(--text2);
  padding: var(--space-4);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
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
.state.error {
  display: grid;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-md);
  background: var(--danger-bg);
  color: var(--red);
  font-size: var(--fs-sm);
}
.error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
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

@keyframes card-in {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes skeleton-sweep {
  from { background-position: 120% 0; }
  to { background-position: -120% 0; }
}

@media (max-width: 620px) {
  .preview-page {
    align-items: flex-start;
    padding: var(--space-4) var(--space-3) calc(var(--space-4) + env(safe-area-inset-bottom, 0px));
  }
  .preview-card {
    padding: var(--space-4);
  }
  .preview-frame,
  .preview-frame img,
  .preview-frame video {
    max-height: 58dvh;
  }
  .preview-pdf {
    min-height: 58dvh;
  }
  .actions {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
