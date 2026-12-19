<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { encodeFileToken, publicDownloadFileUrl, resolveFileName } from '../lib/api'
import { getDemoRuntimeHooks } from '../lib/demo/hooks'
import { startDirectDownload } from '../lib/filePayload'
import { usePublicSettings } from '../lib/publicSettings'

const route = useRoute()
const { refreshPublicSettings } = usePublicSettings()
const fileKey = String(route.params.filekey ?? '')
const filePart = fileKey.split('+')[0]

const state = ref<'loading' | 'started' | 'error'>('loading')
const errorMessage = ref('')
const downloadHref = ref('')
const downloadFileName = ref('')
const previewPath = computed(() => (fileKey ? `/file/${encodeURIComponent(fileKey)}/preview` : '/files'))

async function redirect() {
  state.value = 'loading'
  errorMessage.value = ''
  if (!filePart) {
    errorMessage.value = 'Missing file identifier.'
    state.value = 'error'
    return
  }
  try {
    await refreshPublicSettings()
    const fileName = await resolveFileName(filePart)
    if (fileName.endsWith('.rpenc')) {
      window.location.replace(`/file/${encodeURIComponent(fileKey)}/preview${window.location.hash}`)
      return
    }
    const rawUrl = getDemoRuntimeHooks()?.resolveDirectMediaUrl(fileName) || publicDownloadFileUrl(fileName)
    downloadHref.value = rawUrl
    downloadFileName.value = fileName
    startDirectDownload(rawUrl)
    state.value = 'started'
  } catch (e: any) {
    errorMessage.value = e?.message ?? 'Could not prepare this download.'
    state.value = 'error'
  }
}

onMounted(() => {
  void redirect()
})
</script>

<template>
  <main class="redirect-page">
    <section class="card redirect-card">
      <div v-if="state === 'loading'" class="redirect-status" role="status" aria-live="polite">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span>Preparing download…</span>
      </div>

      <div v-else-if="state === 'started'" class="redirect-ready">
        <h1>Download started</h1>
        <p class="redirect-copy">If the download did not start, use the link below.</p>
        <div class="redirect-actions">
          <a class="btn-link btn-primary" :href="downloadHref" :download="downloadFileName">Download again</a>
          <router-link :to="`/file/${encodeFileToken(downloadFileName)}/preview`" class="btn-link btn-secondary">
            Open preview
          </router-link>
        </div>
      </div>

      <div v-else class="redirect-error" role="alert">
        <h1>Download unavailable</h1>
        <p>{{ errorMessage }}</p>
        <div class="redirect-actions">
          <router-link v-if="fileKey" :to="previewPath" class="btn-link btn-secondary">Back to preview</router-link>
          <router-link to="/files" class="btn-link btn-ghost">Go to Files</router-link>
        </div>
      </div>
    </section>
  </main>
</template>

<style scoped>
.redirect-page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.redirect-card {
  width: min(460px, 100%);
  text-align: center;
  display: grid;
  gap: var(--space-3);
}
.redirect-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-sm);
  padding: var(--space-2) 0;
}
.loading-spinner {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 2px solid var(--border2);
  border-top-color: var(--accent);
  animation: redirectSpin 0.8s linear infinite;
}
@keyframes redirectSpin {
  to { transform: rotate(360deg); }
}
.redirect-ready,
.redirect-error {
  display: grid;
  gap: var(--space-3);
}
h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  font-weight: 600;
}
.redirect-copy,
.redirect-error p {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.redirect-error p {
  color: var(--red);
}
.redirect-actions {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: var(--space-2);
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
</style>
