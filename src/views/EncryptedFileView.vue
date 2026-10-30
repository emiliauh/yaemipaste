<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  decryptBlobWithCryptoKey,
  rememberEncryptedFile,
  rawFileNameFromPublicPath,
  resolveDecryptionKey,
  type EncryptedMetadata,
} from '../lib/e2ee'
import { browserFileUrl, decodeFileToken, displayUploaderName, downloadFileUrl, fileUrl, formatBytes, publicSiteOrigin, resolveFileName } from '../lib/api'
import { fetchEncryptedPrefix, LARGE_ENCRYPTED_BYTES, readFullPayload, verifyPrefixKey, type PayloadPrefix } from '../lib/filePayload'
import { useNotificationStore } from '../stores/notifications'
import { usePublicSettings } from '../lib/publicSettings'

const route = useRoute()
const router = useRouter()
const notificationStore = useNotificationStore()
const { refreshPublicSettings } = usePublicSettings()
const loading = ref(true)
const error = ref('')
const objectUrl = ref('')
const textPreview = ref('')
const textPreviewTruncated = ref(false)
const metadata = ref<EncryptedMetadata | null>(null)
const status = ref('Preparing encrypted paste…')
const statusStep = ref<'idle' | 'resolving' | 'downloading' | 'decrypting' | 'previewing' | 'ready'>('idle')
const resolvedFileName = ref('')
interface LocatedPayload {
  url: string
  prefix: PayloadPrefix
}
const largePayload = shallowRef<(LocatedPayload & { key: CryptoKey }) | null>(null)
const TEXT_PREVIEW_BYTES = 256 * 1024
const TEXT_PREVIEW_CHARS = 32_000

const fileName = computed(() => {
  const pk = String(route.params.filekey ?? '')
  if (pk) return decodeFileToken(pk.split('+')[0])
  // backward compat: old query params
  const fromQuery = String(route.query.f ?? '')
  if (fromQuery) return fromQuery
  return rawFileNameFromPublicPath(window.location.pathname) || ''
})
const key = computed(() => {
  if (route.hash) return decodeURIComponent(route.hash.slice(1))
  const pk = String(route.params.filekey ?? '')
  if (pk.includes('+')) return pk.split('+')[1]
  return String(route.query.k ?? '')
})
const isImage = computed(() => metadata.value?.type.startsWith('image/') ?? false)
const isVideo = computed(() => metadata.value?.type.startsWith('video/') ?? false)
const isText = computed(() => metadata.value?.type.startsWith('text/') ?? false)

function clearObjectUrl() {
  if (objectUrl.value) URL.revokeObjectURL(objectUrl.value)
  objectUrl.value = ''
}

function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

async function setStage(step: typeof statusStep.value, message: string) {
  statusStep.value = step
  status.value = message
  await yieldToBrowser()
}

async function loadTextPreview(blob: Blob) {
  textPreviewTruncated.value = blob.size > TEXT_PREVIEW_BYTES
  const previewText = await blob.slice(0, TEXT_PREVIEW_BYTES).text()
  textPreview.value = previewText.length > TEXT_PREVIEW_CHARS
    ? `${previewText.slice(0, TEXT_PREVIEW_CHARS)}\n\n…`
    : previewText
  textPreviewTruncated.value ||= previewText.length > TEXT_PREVIEW_CHARS
}

async function findEncryptedPayload(name: string): Promise<LocatedPayload | null> {
  const attempts = [fileUrl(name), downloadFileUrl(name), browserFileUrl(name)]
  let sawHtmlPayload = false
  let sawNotFound = false

  for (const url of attempts) {
    const probe = await fetchEncryptedPrefix(url)
    if (!probe.ok) {
      if (probe.status === 404) sawNotFound = true
      continue
    }
    if (probe.encrypted) return { url, prefix: probe }
    if (probe.contentType.includes('text/html')) {
      sawHtmlPayload = true
      continue
    }
    return null
  }

  if (sawNotFound) throw new Error('File not found or expired')
  if (sawHtmlPayload) throw new Error('Could not load encrypted payload on this device. Try opening the same link in your browser.')
  throw new Error('Download failed')
}

async function downloadAndDecrypt({ url, prefix, key: cryptoKey }: LocatedPayload & { key: CryptoKey }) {
  const startedAt = performance.now()
  await setStage('downloading', 'Downloading encrypted payload…')
  const payload = await readFullPayload(url, prefix, {}, (percent) => {
    status.value = `Downloading encrypted payload… ${percent}%`
  })

  await setStage('decrypting', 'Decrypting in this browser…')
  const decrypted = await decryptBlobWithCryptoKey(payload, cryptoKey, (percent) => {
    status.value = `Decrypting in this browser… ${percent}%`
  })
  metadata.value = decrypted.metadata
  rememberEncryptedFile(resolvedFileName.value, key.value, decrypted.metadata, publicSiteOrigin())
  objectUrl.value = URL.createObjectURL(decrypted.blob)

  if (decrypted.metadata.type.startsWith('text/')) {
    await setStage('previewing', 'Preparing a safe text preview…')
    await loadTextPreview(decrypted.blob)
  }

  const seconds = Math.max(0.1, (performance.now() - startedAt) / 1000)
  await setStage('ready', `Decrypted in ${seconds.toFixed(1)} seconds`)
  notificationStore.push(status.value)
}

async function confirmLargeDownload() {
  const payload = largePayload.value
  if (!payload) return
  largePayload.value = null
  loading.value = true
  try {
    await downloadAndDecrypt(payload)
  } catch (e: any) {
    error.value = e.message ?? 'Could not decrypt file'
  } finally {
    loading.value = false
  }
}

async function load() {
  clearObjectUrl()
  metadata.value = null
  textPreview.value = ''
  textPreviewTruncated.value = false
  error.value = ''
  resolvedFileName.value = ''
  largePayload.value = null
  statusStep.value = 'idle'

  if (!fileName.value || !key.value) {
    error.value = 'Missing encrypted file or key'
    loading.value = false
    return
  }

  loading.value = true
  try {
    await refreshPublicSettings()
    await setStage('resolving', 'Resolving encrypted paste…')
    const resolvedName = await resolveFileName(fileName.value)
    resolvedFileName.value = resolvedName

    await setStage('downloading', 'Checking encrypted payload…')
    const payload = await findEncryptedPayload(resolvedName)
    if (!payload) {
      await router.replace({ path: `/file/${encodeURIComponent(resolvedName)}/preview` })
      return
    }
    // A link with the wrong key fails here, before any confirmation or download.
    const cryptoKey = await resolveDecryptionKey({ rawKey: key.value })
    await verifyPrefixKey(payload.prefix, cryptoKey)
    // Decryption writes the whole file to browser storage, so don't start
    // several gigabytes of that just because a link was opened.
    if ((payload.prefix.totalSize ?? 0) > LARGE_ENCRYPTED_BYTES) {
      largePayload.value = { ...payload, key: cryptoKey }
      await setStage('idle', 'Large encrypted file')
      return
    }
    await downloadAndDecrypt({ ...payload, key: cryptoKey })
  } catch (e: any) {
    error.value = e.message ?? 'Could not decrypt file'
  } finally {
    loading.value = false
  }
}

watch([fileName, key], () => void load(), { immediate: true })

onBeforeUnmount(clearObjectUrl)
</script>

<template>
  <main class="decrypt-page">
    <section class="decrypt-panel">
      <div class="decrypt-topline">
        <div class="seal-mark">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <path d="M12 3 4 7v5c0 5 3.4 8 8 9 4.6-1 8-4 8-9V7l-8-4Z"/>
            <path d="M9.5 12.5 11 14l3.5-4"/>
          </svg>
        </div>
        <div>
          <div class="eyebrow">Encrypted paste</div>
          <div class="subline">{{ status }}</div>
        </div>
      </div>

      <div v-if="loading" class="decrypt-loading" aria-live="polite">
        <div class="stage-list" aria-label="Decryption progress">
          <span :class="{ active: statusStep === 'resolving', complete: ['downloading', 'decrypting', 'previewing', 'ready'].includes(statusStep) }">Resolve</span>
          <span :class="{ active: statusStep === 'downloading', complete: ['decrypting', 'previewing', 'ready'].includes(statusStep) }">Download</span>
          <span :class="{ active: statusStep === 'decrypting', complete: ['previewing', 'ready'].includes(statusStep) }">Decrypt</span>
          <span :class="{ active: statusStep === 'previewing', complete: statusStep === 'ready' }">Preview</span>
        </div>
        <div class="skeleton-block skeleton-title"></div>
        <div class="skeleton-grid">
          <span></span>
          <span></span>
        </div>
      </div>
      <div v-else-if="error" class="state error">{{ error }}</div>

      <div v-else-if="largePayload" class="large-confirm" data-testid="large-encrypted-confirm">
        <p class="state">This encrypted file is {{ formatBytes(largePayload.prefix.totalSize ?? 0) }}. It has to be downloaded and decrypted in this browser, which needs about twice that much free disk space while the encrypted and decrypted copies both exist.</p>
        <div class="actions">
          <button class="btn-primary" type="button" @click="confirmLargeDownload">Download and decrypt</button>
        </div>
      </div>

      <template v-else-if="metadata && objectUrl">
        <div class="file-heading">
          <div>
            <h1>Encrypted paste</h1>
            <p class="meta">{{ metadata.name }} · {{ metadata.type }} · {{ formatBytes(metadata.size) }}</p>
          </div>
        </div>

        <div class="details-grid">
          <div>
            <span>File size</span>
            <strong>{{ formatBytes(metadata.size) }}</strong>
          </div>
          <div>
            <span>Uploader</span>
            <strong>{{ displayUploaderName(metadata.uploader) }}</strong>
          </div>
        </div>

        <div v-if="isImage" class="preview-frame">
          <img :src="objectUrl" :alt="metadata.name" />
        </div>
        <div v-else-if="isVideo" class="preview-frame">
          <video :src="objectUrl" controls />
        </div>
        <div v-else-if="isText" class="text-preview-wrap">
          <pre class="text-preview">{{ textPreview }}</pre>
          <p v-if="textPreviewTruncated" class="preview-note">Preview truncated for performance. Download the file to view everything.</p>
        </div>
        <p v-else class="state">Ready to download.</p>

        <div class="actions">
          <a class="btn-link btn-primary" :href="objectUrl" :download="metadata.name">Download decrypted file</a>
        </div>
      </template>
    </section>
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
.decrypt-panel {
  position: relative;
  width: min(720px, 100%);
  border: 1px solid color-mix(in srgb, var(--border2) 78%, transparent);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-lg);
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
  font-size: var(--fs-sm);
}
.subline {
  color: var(--text2);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.file-heading {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--space-4);
}
h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  overflow-wrap: anywhere;
}
.key-pill {
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  color: var(--text2);
  font-size: var(--fs-xs);
  padding: var(--space-1) var(--space-2);
  white-space: nowrap;
}
.details-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.details-grid div {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg);
  padding: var(--space-2) var(--space-3);
}
.details-grid span {
  display: block;
  color: var(--text2);
  font-size: var(--fs-xs);
  text-transform: uppercase;
  margin-bottom: var(--space-1);
}
.details-grid strong {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 400;
  line-height: var(--lh-body);
  overflow-wrap: anywhere;
}
.meta {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  margin-top: var(--space-1);
}
.state {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  padding: var(--space-5) 0;
  text-align: center;
}
.error {
  color: var(--red-h);
  border: 1px solid color-mix(in srgb, var(--red-h) 30%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--red-h) 8%, transparent);
  padding: var(--space-4);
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
  transition: border-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out),
    background var(--duration-fast) var(--ease-out);
}
.stage-list span.active {
  border-color: color-mix(in srgb, var(--accent) 50%, var(--border));
  background: color-mix(in srgb, var(--accent) 10%, var(--bg));
  color: var(--text);
}
.stage-list span.complete {
  color: var(--accent-h);
}
.skeleton-block,
.skeleton-grid span {
  display: block;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: linear-gradient(90deg, var(--bg), var(--bg2), var(--bg));
  background-size: 220% 100%;
  animation: skeleton-sweep 1.4s var(--ease-out) infinite;
}
.skeleton-title {
  height: 84px;
}
.skeleton-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}
.skeleton-grid span {
  height: 58px;
}
.preview-frame {
  margin: var(--space-4) 0;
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
.text-preview-wrap {
  margin-top: var(--space-4);
}
.text-preview {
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
.preview-note {
  margin-top: var(--space-2);
  color: var(--accent-h);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-4);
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

@keyframes panel-in {
  from { opacity: 0; transform: translateY(10px); }
  to { opacity: 1; transform: translateY(0); }
}

@keyframes skeleton-sweep {
  from { background-position: 120% 0; }
  to { background-position: -120% 0; }
}

@media (prefers-reduced-motion: reduce) {
  .decrypt-panel,
  .skeleton-block,
  .skeleton-grid span {
    animation: none;
  }
}

@media (max-width: 560px) {
  .decrypt-page {
    align-items: flex-start;
    padding: 16px 12px calc(16px + env(safe-area-inset-bottom, 0px));
  }

  .decrypt-panel {
    padding: 16px;
  }

  .details-grid {
    grid-template-columns: 1fr;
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
