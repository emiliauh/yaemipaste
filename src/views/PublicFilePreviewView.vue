<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { decodeFileToken, displayUploaderName, effectivePublicMimeType, formatBytes, getPublicFileMeta, preferredPublicFileName, publicDownloadFileUrl, publicDownloadUrl, publicFileUrl, publicPathRawFileUrl, publicRawFileUrl, resolveFileLookup, type PublicFileMeta } from '../lib/api'
import { rawFileNameFromPublicPath } from '../lib/e2ee'
import { fetchPayloadPrefix } from '../lib/filePayload'
import { usePublicSettings } from '../lib/publicSettings'
import sharexLogoUrl from '../assets/sharex-logo-white-transparent.png'

const route = useRoute()
const { publicSettings, refreshPublicSettings } = usePublicSettings()
const loading = ref(true)
const error = ref('')
const textPreview = ref('')
const meta = ref<PublicFileMeta | null>(null)
const resolvedFileName = ref('')
const resolvedOwner = ref('')
const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000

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
  return resolvedFileName.value ? publicDownloadFileUrl(resolvedFileName.value) : ''
})
const mediaUrl = computed(() => rawUrl.value)
const displayFileName = computed(() => preferredPublicFileName(meta.value, resolvedFileName.value || requestedFileName.value))
const effectiveMimeType = computed(() => effectivePublicMimeType(meta.value, resolvedFileName.value || requestedFileName.value))
const isImage = computed(() => effectiveMimeType.value.startsWith('image/'))
const isVideo = computed(() => effectiveMimeType.value.startsWith('video/'))
const isText = computed(() => effectiveMimeType.value.startsWith('text/'))
const isPdf = computed(() => effectiveMimeType.value === 'application/pdf')
const canPreviewInline = computed(() => isImage.value || isVideo.value || isText.value || isPdf.value)
const resolvedUploader = computed(() => {
  const apiUploader = displayUploaderName(meta.value?.uploader)
  if (apiUploader !== 'Anonymous') return apiUploader
  const tokenOwner = displayUploaderName(resolvedOwner.value)
  return tokenOwner === 'Anonymous' ? 'Anonymous' : tokenOwner
})
const isShareXUpload = computed(() => (meta.value?.source ?? '').trim().toLowerCase() === 'sharex')
const displayUploader = computed(() => resolvedUploader.value.replace(/\s+\(sharex\)$/i, '').trim() || 'Anonymous')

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
const shouldShowSecondaryAction = computed(() => shouldPreferAppOpen.value || canPreviewInline.value)

const openActionHref = computed(() => {
  if (shouldPreferAppOpen.value) return resolvedFileName.value ? publicDownloadUrl(resolvedFileName.value) : ''
  return rawUrl.value
})

async function loadTextPreview() {
  textPreview.value = ''
  if (!isText.value || !rawUrl.value) return
  const candidates = [rawUrl.value, publicPathRawFileUrl(resolvedFileName.value), publicFileUrl(resolvedFileName.value)]
  for (const url of candidates.filter((candidate, index, all) => all.indexOf(candidate) === index)) {
    try {
      // One byte past the limit shows whether the file continues beyond it.
      const prefix = await fetchPayloadPrefix(url, TEXT_PREVIEW_BYTES + 1)
      if (!prefix.ok) continue
      const truncated = prefix.bytes.byteLength > TEXT_PREVIEW_BYTES
      const payload = new TextDecoder().decode(prefix.bytes.subarray(0, TEXT_PREVIEW_BYTES))
      // Vite's SPA fallback is not file content. Try the public path before
      // showing it as a text preview when the API proxy is unavailable.
      if (url !== candidates.at(-1) && /^\s*<!doctype html/i.test(payload)) continue
      textPreview.value = truncated || payload.length > TEXT_PREVIEW_CHARS
        ? `${payload.slice(0, TEXT_PREVIEW_CHARS)}\n\n…`
        : payload
      return
    } catch {
      // Try the next compatible public endpoint.
    }
  }
  throw new Error('Could not load text preview')
}

async function load() {
  error.value = ''
  loading.value = true
  meta.value = null
  textPreview.value = ''
  resolvedFileName.value = ''
  resolvedOwner.value = ''
  if (!requestedFileName.value) {
    error.value = 'Missing file name'
    loading.value = false
    return
  }

  try {
    await refreshPublicSettings()
    const resolved = await resolveFileLookup(requestedFileName.value)
    const fileName = resolved.fileName
    if (fileName.toLowerCase().endsWith('.rpenc')) {
      throw new Error("This file is encrypted but the link doesn't include a decryption key. Ask whoever shared this file for the full link.")
    }
    resolvedFileName.value = fileName
    resolvedOwner.value = resolved.uploader ?? ''
    meta.value = await getPublicFileMeta(fileName)
    await loadTextPreview()
  } catch (e: any) {
    error.value = e.message ?? 'Could not load preview'
  } finally {
    loading.value = false
  }
}

watch(requestedFileName, () => void load(), { immediate: true })
</script>

<template>
  <main class="preview-page">
    <section class="preview-card">
      <h1>File preview</h1>

      <div v-if="loading" class="state">Loading…</div>
      <div v-else-if="error" class="state error">{{ error }}</div>

      <template v-else-if="meta">
        <div class="meta-grid">
          <div>
            <span>File name</span>
            <strong>{{ displayFileName }}</strong>
          </div>
          <div>
            <span>Upload date</span>
            <strong>{{ meta.upload_date_utc ?? 'Unknown' }}</strong>
          </div>
          <div>
            <span>Owner</span>
            <strong class="preview-owner">
              {{ displayUploader }}
              <span v-if="isShareXUpload" class="upload-sharex-badge" aria-label="Uploaded with ShareX" title="Captured and uploaded with ShareX">
                <img :src="sharexLogoUrl" alt="" aria-hidden="true" />
                ShareX
              </span>
            </strong>
          </div>
          <div>
            <span>Type</span>
            <strong>{{ effectiveMimeType }} · {{ formatBytes(meta.file_size) }}</strong>
          </div>
        </div>

        <div v-if="isImage" class="preview-frame">
          <img :src="mediaUrl" :alt="displayFileName" />
        </div>
        <div v-else-if="isVideo" class="preview-frame">
          <video :src="mediaUrl" controls />
        </div>
        <pre v-else-if="isText" class="text-preview">{{ textPreview }}</pre>
        <iframe
          v-else-if="isPdf"
          class="preview-pdf"
          :src="rawUrl"
          title="PDF preview"
        />
        <div v-else class="no-preview">
          <p>No preview available for this file type.</p>
          <p>Use <strong>Download file</strong> to open it locally.</p>
        </div>

        <div class="actions">
          <a class="btn-link btn-primary" :href="downloadUrl">Download file</a>
          <a
            v-if="shouldShowSecondaryAction"
            class="btn-link btn-ghost"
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

.preview-card {
  position: relative;
  width: min(820px, 100%);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  padding: var(--space-5);
  animation: card-in var(--duration-base) var(--ease-out) both;
}


h1 {
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  color: var(--text);
  margin-bottom: var(--space-3);
}

.meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}

.meta-grid > div {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  padding: var(--space-2) var(--space-3);
}

.meta-grid span {
  display: block;
  color: var(--text2);
  font-size: var(--fs-xs);
  text-transform: uppercase;
  margin-bottom: var(--space-1);
}

.meta-grid strong {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 400;
  line-height: var(--lh-body);
  overflow-wrap: anywhere;
}

.preview-owner {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.meta-grid .upload-sharex-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: var(--bg1);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 400;
  line-height: 1;
  text-transform: none;
}

.upload-sharex-badge img {
  width: 14px;
  height: 14px;
  object-fit: contain;
}

.preview-frame {
  margin-top: var(--space-3);
  display: flex;
  justify-content: center;
  max-height: 65vh;
}

.preview-frame img,
.preview-frame video {
  max-width: 100%;
  max-height: 65vh;
  object-fit: contain;
  border-radius: var(--radius-md);
}

.preview-pdf {
  margin-top: var(--space-3);
  width: 100%;
  min-height: 65vh;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
}

.no-preview {
  margin-top: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  color: var(--text2);
  padding: var(--space-3);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.text-preview {
  margin-top: var(--space-3);
  max-height: 45vh;
  overflow: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  color: var(--text2);
  padding: var(--space-3);
  font-family: var(--font);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  white-space: pre-wrap;
}

.state {
  color: var(--text2);
  font-size: var(--fs-sm);
  padding: var(--space-3) 0;
}

.state.error {
  color: var(--red-h);
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.btn-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: var(--space-2) var(--space-4);
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-decoration: none;
  transition: transform var(--duration-fast) var(--ease-out),
    background var(--duration-fast) var(--ease-out),
    border-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.btn-link:hover { transform: translateY(-1px); }
.btn-link:active { transform: translateY(0) scale(0.97); }

@keyframes card-in {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

@media (max-width: 620px) {
  .preview-page {
    align-items: flex-start;
    padding: 28px 12px calc(16px + env(safe-area-inset-bottom, 0px));
  }

  .preview-card {
    padding: 16px;
  }

  .meta-grid {
    grid-template-columns: 1fr;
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
