<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import {
  adminDismissAllWebhookFailures,
  adminListRegistrationTokens,
  getAuthUsername,
  isOnline,
  type AdminAuditEntry,
  type AdminDashboard,
  type AdminRegistrationToken,
  type AdminSettings,
  type AdminUser,
  type AdminWebhook,
  type WebhookDelivery,
} from '../lib/api'
import { loadAdminScope, peekAdminScope, refreshAdminScopes, type AdminDataSnapshot, type AdminScope } from '../lib/adminData'
import { usePublicSettings } from '../lib/publicSettings'
import { useShortcuts } from '../lib/shortcuts'
import { useNotificationStore } from '../stores/notifications'
import ActionConfirmDialog from '../components/ActionConfirmDialog.vue'
import BaseModal from '../components/BaseModal.vue'
import '../components/admin/admin-shared.css'
import {
  ADMIN_TABS,
  tabToScope,
  ts,
  type AdminTab,
  type ConfirmationRequest,
} from '../components/admin/admin-utils'

const AdminOverviewTab = defineAsyncComponent(() => import('../components/admin/AdminOverviewTab.vue'))
const AdminUsersTab = defineAsyncComponent(() => import('../components/admin/AdminUsersTab.vue'))
const AdminUploadsTab = defineAsyncComponent(() => import('../components/admin/AdminUploadsTab.vue'))
const AdminSettingsTab = defineAsyncComponent(() => import('../components/admin/AdminSettingsTab.vue'))
const AdminWebhooksTab = defineAsyncComponent(() => import('../components/admin/AdminWebhooksTab.vue'))
const AdminAuditTab = defineAsyncComponent(() => import('../components/admin/AdminAuditTab.vue'))

const VISIBILITY_REFRESH_COOLDOWN_MS = 30_000

const router = useRouter()
const route = useRoute()
const notifications = useNotificationStore()
const currentUser = getAuthUsername()
const { refreshPublicSettings } = usePublicSettings()

const initialSnapshot = peekAdminScope()
const initialLoadedScopes = new Set<AdminScope>()
if (initialSnapshot.dashboard) initialLoadedScopes.add('overview')
if (initialSnapshot.users) initialLoadedScopes.add('users')
if (initialSnapshot.settings) initialLoadedScopes.add('settings')
if (initialSnapshot.webhooks || initialSnapshot.deliveries) initialLoadedScopes.add('webhooks')
if (initialSnapshot.audit) initialLoadedScopes.add('audit')

const tab = ref<AdminTab>('Overview')
const adminTabsScroll = ref<HTMLElement | null>(null)
const adminTabsCanScrollLeft = ref(false)
const adminTabsCanScrollRight = ref(false)
const adminTabsHasOverflow = computed(() => adminTabsCanScrollLeft.value || adminTabsCanScrollRight.value)

const loadedScopes = ref<Set<AdminScope>>(initialLoadedScopes)
const loading = ref(false)
const actionBusy = ref(false)
const error = ref('')

const dashboard = ref<AdminDashboard | null>(initialSnapshot.dashboard ?? null)
const users = ref<AdminUser[]>(initialSnapshot.users ?? [])
const uploadsTotal = ref<number | null>(initialSnapshot.uploads ? initialSnapshot.uploads.length : null)
const uploadsRefreshSignal = ref(0)
const settings = ref<AdminSettings>(initialSnapshot.settings ?? {})
const webhooks = ref<AdminWebhook[]>(initialSnapshot.webhooks ?? [])
const deliveries = ref<WebhookDelivery[]>(initialSnapshot.deliveries ?? [])
const audit = ref<AdminAuditEntry[]>(initialSnapshot.audit ?? [])
const registrationTokens = ref<AdminRegistrationToken[]>([])
const registrationTokensLoading = ref(false)

const confirmationRequest = ref<ConfirmationRequest | null>(null)
const confirmationAcknowledged = ref(false)
const confirmationBusy = ref(false)
const tokenDialog = ref<{ username: string; token: string; kind: 'upload' | 'registration'; expiresAt: number | null } | null>(null)
const tokenCopied = ref(false)
const dismissingAll = ref(false)
const tabModalOpen = ref(false)
const settingsTabRef = ref<{ saveIfDirty: () => void } | null>(null)

let refreshSequence = 0
let registrationTokensSequence = 0
let lastVisibilityRefresh = 0

function tabFromRoute(): AdminTab {
  const section = String(route.params.section ?? '').toLowerCase()
  return ADMIN_TABS.find((item) => item.toLowerCase() === section) ?? 'Overview'
}

function selectTab(nextTab: AdminTab) {
  const path = nextTab === 'Overview' ? '/admin' : `/admin/${nextTab.toLowerCase()}`
  if (route.path !== path) void router.push(path)
}

function updateAdminTabsScrollState() {
  const element = adminTabsScroll.value
  if (!element) return
  const maxScrollLeft = Math.max(0, element.scrollWidth - element.clientWidth)
  const scrollLeft = Math.max(0, element.scrollLeft)
  adminTabsCanScrollLeft.value = scrollLeft > 2
  adminTabsCanScrollRight.value = scrollLeft < maxScrollLeft - 2
}

function centerActiveAdminTab() {
  const container = adminTabsScroll.value
  if (!container) return
  const activeBtn = container.querySelector<HTMLElement>('button.active')
  if (activeBtn) activeBtn.scrollIntoView({ inline: 'center', block: 'nearest' })
  updateAdminTabsScrollState()
}

function scrollAdminTabs(direction: -1 | 1) {
  const element = adminTabsScroll.value
  if (!element) return
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  element.scrollBy({
    left: direction * Math.max(140, element.clientWidth * 0.7),
    behavior: reduceMotion ? 'auto' : 'smooth',
  })
}

function tabCount(item: AdminTab): number | null {
  if (item === 'Users') {
    if (loadedScopes.value.has('users')) return users.value.length
    return dashboard.value ? dashboard.value.user_count : null
  }
  if (item === 'Uploads') {
    if (uploadsTotal.value !== null) return uploadsTotal.value
    return dashboard.value ? dashboard.value.upload_count : null
  }
  if (item === 'Webhooks') return loadedScopes.value.has('webhooks') ? webhooks.value.length : null
  if (item === 'Audit') return loadedScopes.value.has('audit') ? audit.value.length : null
  return null
}

function affectedScopes(candidates: AdminScope[]): AdminScope[] {
  const activeScope = tabToScope(tab.value)
  return candidates.filter((scope) => scope !== 'uploads' && (scope === activeScope || loadedScopes.value.has(scope)))
}

function applySnapshot(snapshot: Partial<AdminDataSnapshot>) {
  if (snapshot.dashboard !== undefined) {
    dashboard.value = snapshot.dashboard
    loadedScopes.value.add('overview')
  }
  if (Array.isArray(snapshot.users)) {
    users.value = snapshot.users
    loadedScopes.value.add('users')
  }
  if (snapshot.settings !== undefined) {
    settings.value = snapshot.settings
    loadedScopes.value.add('settings')
  }
  if (Array.isArray(snapshot.webhooks)) {
    webhooks.value = snapshot.webhooks
    loadedScopes.value.add('webhooks')
  }
  if (Array.isArray(snapshot.deliveries)) {
    deliveries.value = snapshot.deliveries
    loadedScopes.value.add('webhooks')
  }
  if (Array.isArray(snapshot.audit)) {
    audit.value = snapshot.audit
    loadedScopes.value.add('audit')
  }
  void nextTick(updateAdminTabsScrollState)
}

async function loadRegistrationTokens() {
  const sequence = ++registrationTokensSequence
  registrationTokensLoading.value = true
  try {
    const next = await adminListRegistrationTokens()
    if (sequence !== registrationTokensSequence) return
    registrationTokens.value = next
  } catch (e: any) {
    if (sequence !== registrationTokensSequence) return
    if (tab.value === 'Users') error.value = e.message ?? 'Could not load registration tokens'
  } finally {
    if (sequence === registrationTokensSequence) registrationTokensLoading.value = false
  }
}

async function loadScope(targetTab: AdminTab, options: { force?: boolean; showLoading?: boolean } = {}) {
  if (targetTab === 'Uploads') {
    loadedScopes.value.add('uploads')
    error.value = ''
    loading.value = false
    if (options.force) uploadsRefreshSignal.value += 1
    return
  }
  const scope = tabToScope(targetTab)
  const sequence = ++refreshSequence
  if (options.showLoading && !loadedScopes.value.has(scope)) loading.value = true
  error.value = ''
  try {
    const next = await loadAdminScope(scope, Boolean(options.force))
    if (sequence !== refreshSequence) return
    applySnapshot(next)
    if (targetTab === 'Users') await loadRegistrationTokens()
  } catch (e: any) {
    if (sequence === refreshSequence) error.value = e.message ?? 'Could not load admin data'
  } finally {
    if (sequence === refreshSequence) loading.value = false
  }
}

function retryCurrentScope() {
  void loadScope(tab.value, { force: true, showLoading: true })
}

async function runAction(
  work: () => Promise<unknown>,
  success: string,
  scopes: AdminScope[] = [tabToScope(tab.value)],
) {
  actionBusy.value = true
  error.value = ''
  try {
    await work()
    const uniqueScopes = Array.from(new Set(affectedScopes(scopes)))
    if (uniqueScopes.length) {
      const refreshed = await refreshAdminScopes(uniqueScopes, true)
      applySnapshot(refreshed)
    }
    if (scopes.includes('uploads') && tab.value === 'Uploads') {
      uploadsRefreshSignal.value += 1
    }
    if (uniqueScopes.includes('users') && tab.value === 'Users') {
      await loadRegistrationTokens()
    }
    notifications.push(success, 'success')
  } catch (e: any) {
    notifications.push(e.message ?? 'Admin action failed', 'error')
  } finally {
    actionBusy.value = false
  }
}

async function handleRunAction(payload: { work: () => Promise<unknown>; success: string; scopes: AdminScope[] }) {
  await runAction(payload.work, payload.success, payload.scopes)
}

async function handleTestWebhook(payload: { hookId: number; run: () => Promise<{ detail?: string; delivered?: boolean }> }) {
  if (actionBusy.value) return
  actionBusy.value = true
  error.value = ''
  try {
    const result = await payload.run()
    const refreshed = await refreshAdminScopes(affectedScopes(['webhooks', 'overview', 'audit']), true)
    applySnapshot(refreshed)
    notifications.push(
      result.detail || (result.delivered ? 'Webhook test passed' : 'Webhook test failed'),
      result.delivered ? 'success' : 'error',
    )
  } catch (e: any) {
    notifications.push(e?.message ?? 'Could not test webhook', 'error')
  } finally {
    actionBusy.value = false
  }
}

async function dismissResolvedWebhookFailures() {
  if (actionBusy.value) return
  dismissingAll.value = true
  try {
    await runAction(
      () => adminDismissAllWebhookFailures(),
      'Resolved webhook failures dismissed',
      ['webhooks', 'overview', 'audit'],
    )
  } finally {
    dismissingAll.value = false
  }
}

function requestConfirmation(request: ConfirmationRequest) {
  confirmationRequest.value = request
  confirmationAcknowledged.value = false
  confirmationBusy.value = false
}

function closeConfirmation() {
  if (confirmationBusy.value) return
  confirmationRequest.value = null
  confirmationAcknowledged.value = false
}

async function submitConfirmation() {
  const request = confirmationRequest.value
  if (!request || !confirmationAcknowledged.value || confirmationBusy.value) return
  confirmationBusy.value = true
  try {
    await runAction(request.work, request.success, request.scopes)
    confirmationRequest.value = null
    confirmationAcknowledged.value = false
  } finally {
    confirmationBusy.value = false
  }
}

function showTokenDialog(payload: { username: string; token: string; kind: 'upload' | 'registration'; expiresAt: number | null }) {
  tokenDialog.value = payload
  tokenCopied.value = false
}

async function copyToken() {
  if (!tokenDialog.value) return
  try {
    await navigator.clipboard.writeText(tokenDialog.value.token)
    tokenCopied.value = true
  } catch {
    notifications.push('Could not copy token', 'error')
  }
}

function handleUsersMutated(payload: { purgedOrDeletedUsername?: string }) {
  if (payload.purgedOrDeletedUsername) {
    uploadsRefreshSignal.value += 1
  }
}

function refreshAdminWhenVisible() {
  if (document.visibilityState === 'hidden' || !isOnline.value) return
  const now = Date.now()
  if (now - lastVisibilityRefresh < VISIBILITY_REFRESH_COOLDOWN_MS) return
  lastVisibilityRefresh = now
  if (tab.value === 'Uploads' || tab.value === 'Settings') return
  void loadScope(tab.value, { force: true, showLoading: false })
}

useShortcuts([
  {
    keys: 'Mod+S',
    description: 'Save admin settings',
    allowInInput: true,
    when: () => tab.value === 'Settings' && !actionBusy.value && !confirmationRequest.value && !tokenDialog.value && !tabModalOpen.value,
    handler: () => {
      settingsTabRef.value?.saveIfDirty()
    },
  },
])

watch(() => route.params.section, () => {
  tab.value = tabFromRoute()
  void nextTick(centerActiveAdminTab)
}, { immediate: true })

watch(tab, async (nextTab) => {
  error.value = ''
  tabModalOpen.value = false
  await nextTick()
  updateAdminTabsScrollState()
  if (nextTab === 'Uploads') {
    loadedScopes.value.add('uploads')
    return
  }
  const scope = tabToScope(nextTab)
  if (!loadedScopes.value.has(scope)) {
    await loadScope(nextTab, { force: false, showLoading: true })
  } else if (nextTab === 'Users') {
    void loadRegistrationTokens()
  }
})

onMounted(() => {
  void nextTick(centerActiveAdminTab)
  void refreshPublicSettings()
  if (tab.value !== 'Uploads') {
    const activeScope = tabToScope(tab.value)
    if (!loadedScopes.value.has(activeScope)) {
      void loadScope(tab.value, { force: false, showLoading: true })
    } else if (tab.value === 'Users') {
      void loadRegistrationTokens()
    }
  } else {
    loadedScopes.value.add('uploads')
  }
  document.addEventListener('visibilitychange', refreshAdminWhenVisible)
  window.addEventListener('resize', updateAdminTabsScrollState)
})

onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', refreshAdminWhenVisible)
  window.removeEventListener('resize', updateAdminTabsScrollState)
})
</script>

<template>
  <div class="admin-view-content">
    <section class="admin-layout">
      <header class="admin-header">
        <h1>Admin panel</h1>
      </header>

      <div class="admin-tabs-wrap">
        <div class="admin-tabs-row">
          <button
            v-if="adminTabsHasOverflow"
            class="admin-tabs-scroll-button admin-tabs-scroll-button--left"
            type="button"
            aria-label="Scroll admin sections left"
            aria-controls="admin-tabs-scroll"
            :disabled="!adminTabsCanScrollLeft"
            @click="scrollAdminTabs(-1)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
          </button>
          <nav
            id="admin-tabs-scroll"
            ref="adminTabsScroll"
            class="tabs admin-tabs"
            aria-label="Admin sections"
            @scroll="updateAdminTabsScrollState"
          >
            <button
              v-for="item in ADMIN_TABS"
              :key="item"
              :class="{ active: tab === item }"
              :aria-label="item"
              :aria-current="tab === item ? 'page' : undefined"
              type="button"
              @click="selectTab(item)"
            >
              <span>{{ item }}</span>
              <span v-if="tabCount(item) !== null" class="tab-count" aria-hidden="true">{{ tabCount(item) }}</span>
            </button>
          </nav>
          <button
            v-if="adminTabsHasOverflow"
            class="admin-tabs-scroll-button admin-tabs-scroll-button--right"
            type="button"
            aria-label="Scroll admin sections right"
            aria-controls="admin-tabs-scroll"
            :disabled="!adminTabsCanScrollRight"
            @click="scrollAdminTabs(1)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
          </button>
        </div>
      </div>

      <div class="admin-content-stage">
        <Transition name="admin-content" mode="out-in">
          <div :key="tab" class="admin-content-panel">
            <div v-if="error" class="error-box" role="alert">
              <span>{{ error }}</span>
              <button class="btn-ghost btn-sm" type="button" @click="retryCurrentScope">Retry</button>
            </div>

            <div
              v-if="tab !== 'Overview' && tab !== 'Uploads' && loading && !loadedScopes.has(tabToScope(tab))"
              class="card skeleton-card"
              role="status"
              :aria-label="`Loading ${tab.toLowerCase()}`"
            >
              <div class="skeleton skeleton-heading"></div>
              <div class="skeleton skeleton-row"></div>
              <div class="skeleton skeleton-row"></div>
              <div class="skeleton skeleton-row"></div>
            </div>

            <AdminOverviewTab
              v-else-if="tab === 'Overview'"
              :dashboard="dashboard"
              :loading="loading"
              :action-busy="actionBusy"
              :dismissing-all="dismissingAll"
              @select-tab="selectTab"
              @dismiss-resolved="dismissResolvedWebhookFailures"
            />
            <AdminUsersTab
              v-else-if="tab === 'Users'"
              :users="users"
              :loading="loading"
              :action-busy="actionBusy"
              :current-user="currentUser"
              :registration-tokens="registrationTokens"
              :registration-tokens-loading="registrationTokensLoading"
              @run-action="handleRunAction"
              @request-confirmation="requestConfirmation"
              @show-token="showTokenDialog"
              @refresh-tokens="loadRegistrationTokens"
              @users-mutated="handleUsersMutated"
            />
            <AdminUploadsTab
              v-else-if="tab === 'Uploads'"
              :action-busy="actionBusy"
              :refresh-signal="uploadsRefreshSignal"
              :modal-open="Boolean(confirmationRequest || tokenDialog)"
              @request-confirmation="requestConfirmation"
              @total-change="(total) => { uploadsTotal = total; nextTick(updateAdminTabsScrollState) }"
              @error="(msg) => { error = msg }"
            />
            <AdminSettingsTab
              v-else-if="tab === 'Settings'"
              ref="settingsTabRef"
              :settings="settings"
              :action-busy="actionBusy"
              @run-action="handleRunAction"
              @settings-updated="(updated) => { settings = updated }"
              @modal-open-change="(open) => { tabModalOpen = open }"
            />
            <AdminWebhooksTab
              v-else-if="tab === 'Webhooks'"
              :webhooks="webhooks"
              :deliveries="deliveries"
              :dashboard="dashboard"
              :loading="loading"
              :action-busy="actionBusy"
              :dismissing-all="dismissingAll"
              @run-action="handleRunAction"
              @request-confirmation="requestConfirmation"
              @dismiss-resolved="dismissResolvedWebhookFailures"
              @test-webhook="handleTestWebhook"
              @modal-open-change="(open) => { tabModalOpen = open }"
            />
            <AdminAuditTab
              v-else-if="tab === 'Audit'"
              :audit="audit"
              :loading="loading"
            />
          </div>
        </Transition>
      </div>
    </section>

    <ActionConfirmDialog
      v-if="confirmationRequest"
      v-model:acknowledged="confirmationAcknowledged"
      :title="confirmationRequest.title"
      :message="confirmationRequest.message"
      :detail="confirmationRequest.detail"
      :confirm-label="confirmationRequest.confirmLabel"
      :busy="confirmationBusy"
      danger
      @close="closeConfirmation"
      @confirm="submitConfirmation"
    />

    <BaseModal
      :open="Boolean(tokenDialog)"
      max-width="460px"
      :z-index="450"
      dialog-class="token-dialog"
      aria-labelledby="token-dialog-title"
      @close="tokenDialog = null"
    >
      <template v-if="tokenDialog">
        <div class="token-dialog-header">
          <div>
            <p class="eyebrow">One-time credential</p>
            <h2 id="token-dialog-title">{{ tokenDialog.kind === 'registration' ? 'Registration token ready' : 'Upload token ready' }}</h2>
          </div>
          <button class="btn-ghost icon-close" type="button" aria-label="Close token dialog" @click="tokenDialog = null">✕</button>
        </div>
        <p class="subtle">{{ tokenDialog.kind === 'registration' ? 'Single-use registration token.' : `Token for ${tokenDialog.username}.` }} Save it now; it will not be shown again.</p>
        <p v-if="tokenDialog.expiresAt" class="subtle token-expiry">Expires {{ ts(tokenDialog.expiresAt) }}</p>
        <code class="token-value">{{ tokenDialog.token }}</code>
        <div class="token-dialog-actions">
          <button class="btn-ghost" type="button" @click="copyToken">{{ tokenCopied ? 'Copied' : 'Copy token' }}</button>
          <button class="btn-primary" type="button" @click="tokenDialog = null">Done</button>
        </div>
      </template>
    </BaseModal>
  </div>
</template>
