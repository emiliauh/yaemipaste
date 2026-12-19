<script setup lang="ts">
import { computed, defineAsyncComponent } from 'vue'
import { useRoute } from 'vue-router'
import { isAuthEnabled } from '../lib/features'

const FilesTab = defineAsyncComponent(() => import('../components/FilesTab.vue'))
const HistoryTab = defineAsyncComponent(() => import('../components/HistoryTab.vue'))

const route = useRoute()
const authEnabled = isAuthEnabled()
const tab = computed<'files' | 'history'>(() => (
  authEnabled && route.path === '/history' ? 'history' : 'files'
))
</script>

<template>
  <div class="dashboard-view">
    <FilesTab v-if="tab === 'files' || !authEnabled" />
    <HistoryTab v-else />
  </div>
</template>

<style scoped>
.dashboard-view {
  width: 100%;
  min-width: 0;
}
</style>
