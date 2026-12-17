<script setup lang="ts">
import { computed, onBeforeUnmount, onErrorCaptured, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import NotificationStack from './components/NotificationStack.vue'
import WorkspaceShell from './components/WorkspaceShell.vue'
import { isOnline, SESSION_INVALIDATED_EVENT } from './lib/api'
import { usePublicSettings } from './lib/publicSettings'
import { resolveRoutePageTitle } from './router'
import { useNotificationStore } from './stores/notifications'

const route = useRoute()
const router = useRouter()
const notificationStore = useNotificationStore()
const { publicTitle } = usePublicSettings()

const capturedError = ref<string | null>(null)
const workspaceComponentKey = computed(() => route.path.startsWith('/admin') ? 'admin' : route.fullPath)

function handleSessionInvalidated() {
  notificationStore.push('Your session has ended. Please log in again.', 'error')
  if (route.path !== '/login') void router.push('/login')
}

onErrorCaptured((error) => {
  const message = error instanceof Error ? error.message : String(error ?? 'An unexpected error occurred.')
  capturedError.value = message || 'An unexpected error occurred.'
  return false
})

function recoverError() {
  capturedError.value = null
  if (route.path !== '/files') {
    void router.push('/files')
  } else {
    window.location.reload()
  }
}

function reloadPage() {
  window.location.reload()
}

watch(publicTitle, (title) => {
  if (typeof document !== 'undefined') {
    document.title = resolveRoutePageTitle(route, title)
  }
})

onMounted(() => window.addEventListener(SESSION_INVALIDATED_EVENT, handleSessionInvalidated))
onBeforeUnmount(() => window.removeEventListener(SESSION_INVALIDATED_EVENT, handleSessionInvalidated))
</script>

<template>
  <div v-if="!isOnline" class="offline-banner" role="status" aria-live="polite">
    <span class="offline-dot" aria-hidden="true"></span>
    <span>You are currently offline. Uploads and account sync require a connection.</span>
  </div>

  <div v-if="capturedError" class="app-error-boundary" role="alert">
    <div class="app-error-card card">
      <h1>Something went wrong</h1>
      <p>{{ capturedError }}</p>
      <div class="app-error-actions">
        <button type="button" class="btn-secondary" @click="recoverError">Return to Files</button>
        <button type="button" class="btn-primary" @click="reloadPage">Reload page</button>
      </div>
    </div>
  </div>

  <router-view v-else v-slot="{ Component }">
    <WorkspaceShell v-if="route.meta.workspace" key="workspace">
      <component :is="Component" :key="workspaceComponentKey" />
    </WorkspaceShell>
    <Transition v-else name="page-fade" mode="out-in">
      <component :is="Component" :key="workspaceComponentKey" />
    </Transition>
  </router-view>

  <NotificationStack />
</template>

<style>
.offline-banner {
  position: sticky;
  top: 0;
  z-index: 1400;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 6px 14px;
  background: var(--amber-bg);
  border-bottom: 1px solid var(--amber-border);
  color: var(--amber);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.offline-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}
.app-error-boundary {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: var(--space-4);
}
.app-error-card {
  width: min(460px, 100%);
  display: grid;
  gap: var(--space-3);
}
.app-error-card h1 {
  font-size: var(--fs-h1);
  color: var(--text);
}
.app-error-card p {
  color: var(--text2);
  font-size: var(--fs-sm);
  overflow-wrap: anywhere;
}
.app-error-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
}
.page-fade-enter-active,
.page-fade-leave-active {
  transition: opacity 180ms var(--ease-out);
}
.page-fade-enter-from,
.page-fade-leave-to {
  opacity: 0;
}
</style>
