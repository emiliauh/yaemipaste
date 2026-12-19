<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { publicRawFileUrl, resolveFileName } from '../lib/api'
import { getDemoRuntimeHooks } from '../lib/demo/hooks'
import { usePublicSettings } from '../lib/publicSettings'

const route = useRoute()
const { refreshPublicSettings } = usePublicSettings()
const fileKey = String(route.params.filekey ?? '')
const filePart = fileKey.split('+')[0]

const loading = ref(true)
const errorMessage = ref('')
const previewPath = computed(() => (fileKey ? `/file/${encodeURIComponent(fileKey)}/preview` : '/files'))

async function redirect() {
  loading.value = true
  errorMessage.value = ''
  if (!filePart) {
    errorMessage.value = 'Missing file identifier.'
    loading.value = false
    return
  }
  try {
    await refreshPublicSettings()
    const fileName = await resolveFileName(filePart)
    if (fileName.endsWith('.rpenc')) {
      window.location.replace(`/file/${encodeURIComponent(fileKey)}/preview${window.location.hash}`)
      return
    }
    const target = getDemoRuntimeHooks()?.resolveDirectMediaUrl(fileName) || publicRawFileUrl(fileName)
    window.location.replace(target)
  } catch (e: any) {
    errorMessage.value = e?.message ?? 'Could not open raw file.'
    loading.value = false
  }
}

onMounted(() => {
  void redirect()
})
</script>

<template>
  <main class="redirect-page">
    <section class="card redirect-card">
      <div v-if="loading" class="redirect-status" role="status" aria-live="polite">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span>Redirecting…</span>
      </div>

      <div v-else class="redirect-error" role="alert">
        <h1>Raw file unavailable</h1>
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
.redirect-error p {
  color: var(--red);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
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
