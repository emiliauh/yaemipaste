<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import AppSidebar from './AppSidebar.vue'
import SettingsPanel from './SettingsPanel.vue'
import ShortcutsDialog from './ShortcutsDialog.vue'
import { authState, getSessionMe } from '../lib/api'
import { useDialogFocusTrap } from '../lib/dialogFocus'
import { isAuthEnabled } from '../lib/features'
import { usePublicSettings } from '../lib/publicSettings'
import { useShortcuts } from '../lib/shortcuts'

const SIDEBAR_COLLAPSED_KEY = 'yp_sidebar_collapsed_v2'

const router = useRouter()
const route = useRoute()
const authEnabled = isAuthEnabled()
const demoMode = import.meta.env.VITE_DEMO_MODE === '1' || import.meta.env.VITE_DEMO_MODE === 'true'
const DemoBanner = demoMode ? defineAsyncComponent(() => import('./DemoBanner.vue')) : null
const showSettings = ref(false)
const showShortcuts = ref(false)
const settingsLayer = ref<HTMLElement | null>(null)
const workspaceRef = ref<HTMLElement | null>(null)
const mobileScrollbarWidth = ref(0)
const sidebarCollapsed = ref(
  typeof window !== 'undefined' && window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === '1',
)
const { refreshPublicSettings } = usePublicSettings()

const adminEnabled = computed(() => authState.isAdmin)
const activeTab = computed<'files' | 'history' | 'admin' | null>(() => {
  if (route.path.startsWith('/admin')) return 'admin'
  if (route.path === '/account-settings') return null
  return authEnabled && route.path === '/history' ? 'history' : 'files'
})
const workspacePageKey = computed(() => {
  const baseKey = route.path.startsWith('/admin') ? 'admin' : route.path
  return demoMode ? `${baseKey}:${authState.username}` : baseKey
})
const showGuestAccess = computed(() => authEnabled && !authState.loggedIn)
const mobileNavStyle = computed(() => ({
  '--mobile-scrollbar-compensation': `${mobileScrollbarWidth.value}px`,
}))

let mobileWorkspaceResizeObserver: ResizeObserver | undefined

function syncMobileScrollbarWidth() {
  const workspace = workspaceRef.value
  if (!workspace) return
  mobileScrollbarWidth.value = Math.max(0, workspace.offsetWidth - workspace.clientWidth)
}

function setSidebarCollapsed(next: boolean) {
  sidebarCollapsed.value = next
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0')
  }
}

function openSettings() {
  showShortcuts.value = false
  showSettings.value = true
}

function openAccount() {
  showSettings.value = false
  void router.push('/account-settings')
}

function closeSettings() {
  showSettings.value = false
}

function toggleSettings() {
  if (showSettings.value) closeSettings()
  else openSettings()
}

useDialogFocusTrap({
  open: showSettings,
  containerRef: settingsLayer,
  onClose: closeSettings,
})

useShortcuts(() => [
  {
    keys: '?',
    description: 'Open keyboard shortcuts',
    handler: () => {
      showSettings.value = false
      showShortcuts.value = !showShortcuts.value
    },
  },
  {
    keys: '[',
    description: 'Toggle sidebar',
    handler: () => setSidebarCollapsed(!sidebarCollapsed.value),
  },
  {
    keys: ',',
    description: 'Toggle preferences',
    when: () => authEnabled,
    handler: () => toggleSettings(),
  },
  {
    keys: 'g f',
    description: 'Go to Files',
    handler: () => navigate('/files'),
  },
  {
    keys: 'g h',
    description: 'Go to History',
    when: () => authEnabled,
    handler: () => navigate('/history'),
  },
  {
    keys: 'g a',
    description: 'Go to Admin',
    when: () => adminEnabled.value,
    handler: () => navigate('/admin'),
  },
  {
    keys: 'g p',
    description: 'Go to Account settings',
    when: () => authEnabled && authState.loggedIn,
    handler: () => navigate('/account-settings'),
  },
])

function navigate(path: string) {
  showSettings.value = false
  showShortcuts.value = false
  if (route.path !== path) void router.push(path)
}

watch(() => route.path, () => {
  showSettings.value = false
  showShortcuts.value = false
})

onMounted(() => {
  void refreshPublicSettings()
  void getSessionMe()
  syncMobileScrollbarWidth()
  window.addEventListener('resize', syncMobileScrollbarWidth)
  if (typeof ResizeObserver !== 'undefined' && workspaceRef.value) {
    mobileWorkspaceResizeObserver = new ResizeObserver(syncMobileScrollbarWidth)
    mobileWorkspaceResizeObserver.observe(workspaceRef.value)
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', syncMobileScrollbarWidth)
  mobileWorkspaceResizeObserver?.disconnect()
})
</script>

<template>
  <div class="layout workspace-shell" :class="{ 'sidebar-collapsed': sidebarCollapsed }" :style="mobileNavStyle">
    <a href="#main-content" class="skip-link">Skip to main content</a>

    <AppSidebar
      :active-tab="activeTab"
      :show-history="authEnabled"
      :show-admin="adminEnabled"
      :show-settings="authEnabled"
      :settings-open="showSettings"
      :show-guest-access="showGuestAccess"
      :collapsed="sidebarCollapsed"
      :account-active="route.path === '/account-settings'"
      @update:collapsed="setSidebarCollapsed"
      @select-files="navigate('/files')"
      @select-history="navigate('/history')"
      @select-admin="navigate('/admin')"
      @toggle-settings="toggleSettings"
      @open-account="openAccount"
      @open-shortcuts="showShortcuts = true"
      @login="navigate('/login')"
      @register="navigate('/register')"
    />

    <main ref="workspaceRef" id="main-content" tabindex="-1" class="workspace">
      <component :is="DemoBanner" v-if="DemoBanner" />
      <section class="content">
        <Transition name="workspace-content" mode="out-in">
          <div :key="workspacePageKey" class="workspace-page">
            <slot />
          </div>
        </Transition>
      </section>
    </main>

    <Transition name="settings-layer">
      <div
        v-if="showSettings"
        ref="settingsLayer"
        class="settings-layer"
        data-testid="settings-layer"
        role="dialog"
        aria-modal="true"
        aria-label="Preferences"
        tabindex="-1"
      >
        <div class="overlay" aria-hidden="true" @click="closeSettings" />
        <SettingsPanel
          @close="closeSettings"
          @login="navigate('/login')"
          @register="navigate('/register')"
          @open-account="openAccount"
        />
      </div>
    </Transition>

    <ShortcutsDialog
      :open="showShortcuts"
      :show-history="authEnabled"
      :show-admin="adminEnabled"
      @close="showShortcuts = false"
    />
  </div>
</template>

<style scoped>
.layout {
  width: 100%;
  height: 100dvh;
  min-height: 100dvh;
  max-height: 100dvh;
  display: grid;
  grid-template-columns: var(--sidebar-w) minmax(0, 1fr);
  position: relative;
  overflow: hidden;
  transition: grid-template-columns 0.18s var(--ease-out);
  background: var(--bg);
}
.layout.sidebar-collapsed {
  grid-template-columns: var(--sidebar-w-collapsed) minmax(0, 1fr);
}
.workspace {
  min-width: 0;
  min-height: 0;
  height: 100dvh;
  display: flex;
  flex-direction: column;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  scrollbar-gutter: stable;
  padding: 28px 32px 48px;
  background: var(--bg);
}
.workspace:focus {
  outline: none;
}
.workspace-page {
  width: 100%;
  min-width: 0;
}
.layout :deep(.sidebar) {
  height: 100dvh;
  min-height: 100dvh;
  max-height: 100dvh;
  position: sticky;
  top: 0;
}
.content {
  position: relative;
  flex: 1;
  width: 100%;
  max-width: 1200px;
  margin: 0 auto;
}
.workspace-content-enter-active,
.workspace-content-leave-active {
  transition: opacity 200ms var(--ease-out), transform 200ms var(--ease-out);
  will-change: opacity, transform;
}
.workspace-content-enter-from {
  opacity: 0;
  transform: translateY(5px);
}
.workspace-content-leave-to {
  opacity: 0;
  transform: translateY(-3px);
}
.settings-layer {
  z-index: 90;
  pointer-events: none;
  position: fixed;
  inset: 0;
  --settings-panel-left: calc(var(--sidebar-w) + 18px);
  --settings-panel-right: auto;
  --settings-panel-top: auto;
  --settings-panel-bottom: 18px;
  --settings-panel-width: min(370px, calc(100vw - var(--sidebar-w) - 40px));
  --settings-panel-max-height: calc(100dvh - 36px);
}
.overlay {
  pointer-events: auto;
  z-index: 0;
  position: absolute;
  inset: 0;
  background: transparent;
}
.settings-layer-enter-active,
.settings-layer-leave-active {
  transition: opacity var(--duration-slow) var(--ease-out);
}
.settings-layer-enter-active :deep(.settings-panel),
.settings-layer-leave-active :deep(.settings-panel) {
  transition: opacity var(--duration-slow) var(--ease-out), transform var(--duration-slow) var(--ease-out);
  will-change: opacity, transform;
}
.settings-layer-enter-from,
.settings-layer-leave-to {
  opacity: 0;
}
.settings-layer-enter-from :deep(.settings-panel),
.settings-layer-leave-to :deep(.settings-panel) {
  opacity: 0;
  transform: translate3d(0, 14px, 0);
}
.settings-layer :deep(.settings-panel) {
  pointer-events: auto;
  z-index: 1;
  height: auto;
  min-height: 0;
  overflow: auto;
}
.sidebar-collapsed .settings-layer {
  --settings-panel-left: calc(var(--sidebar-w-collapsed) + 18px);
  --settings-panel-width: min(370px, calc(100vw - var(--sidebar-w-collapsed) - 40px));
}
@media (max-width: 600px) {
  .layout,
  .layout.sidebar-collapsed {
    grid-template-columns: 1fr;
  }
  .workspace {
    scrollbar-gutter: auto;
    padding: 16px var(--mobile-chrome-left) calc(var(--mobile-bar-space) + 28px) var(--mobile-chrome-left);
  }
  .overlay {
    background: var(--modal-bg);
  }
  .settings-layer {
    --settings-panel-left: 0;
    --settings-panel-right: 0;
    --settings-panel-top: auto;
    --settings-panel-bottom: calc(58px + env(safe-area-inset-bottom, 0px));
    --settings-panel-width: 100%;
    --settings-panel-max-height: calc(100dvh - 70px - env(safe-area-inset-bottom, 0px));
  }
}
@media (min-width: 601px) and (max-width: 960px) {
  .layout {
    grid-template-columns: var(--sidebar-w-tablet) minmax(0, 1fr);
  }
  .layout.sidebar-collapsed {
    grid-template-columns: var(--sidebar-w-collapsed-tablet) minmax(0, 1fr);
  }
  .workspace {
    padding: 20px;
  }
  .settings-layer {
    --settings-panel-left: calc(var(--sidebar-w-tablet) + 16px);
    --settings-panel-width: min(360px, calc(100vw - var(--sidebar-w-tablet) - 32px));
    --settings-panel-top: auto;
    --settings-panel-bottom: 18px;
    --settings-panel-max-height: calc(100dvh - 36px);
  }
}
</style>
