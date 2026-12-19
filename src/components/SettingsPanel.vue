<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  authPasskeyDelete,
  authPasskeyRegisterBegin,
  authPasskeyRegisterFinish,
  authPasskeyRename,
  authPasskeysList,
  authState,
  getDefaultPasteApiBase,
  getPasteApiBase,
  getShareXConfig,
  hasAccountAuth,
  isShareXEnabled,
  setPasteApiBase,
  type PasskeySummary,
} from '../lib/api'
import { credentialToJson, isPasskeySupported, passkeyErrorMessage, toCreationOptions } from '../lib/passkeys'
import { useNotificationStore } from '../stores/notifications'
import { isAuthEnabled } from '../lib/features'
import { usePublicSettings } from '../lib/publicSettings'
import { createSheetDragTracker } from '../lib/sheetDrag'
import { useTheme, type ThemeMode } from '../lib/theme'
import RepositoryLink from './RepositoryLink.vue'
import { useAvatar } from '../lib/avatar'
import AvatarTile from './AvatarTile.vue'
import BaseModal from './BaseModal.vue'
import InfoTip from './InfoTip.vue'

const emit = defineEmits<{ close: [], login: [], register: [], 'open-account': [] }>()
const notificationStore = useNotificationStore()
const { avatarPrefs } = useAvatar()

const username = computed(() => authState.username)
const authEnabled = isAuthEnabled()
const loggedIn = computed(() => authState.loggedIn)
const hasAccount = computed(() => hasAccountAuth())
const sharexEnabled = isShareXEnabled()
const defaultApiBase = getDefaultPasteApiBase()
const { appName, publicSettings, refreshPublicSettings } = usePublicSettings()
const apiBase = ref(getPasteApiBase())
const apiBaseEdited = ref(false)
const { themeMode, appliedTheme, setThemeMode } = useTheme()
const themeOptions: Array<{ mode: ThemeMode; label: string }> = [
  { mode: 'system', label: 'Auto' },
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' },
]
const themeLabel = computed(() => `Theme, currently ${appliedTheme.value}`)
const downloading = ref(false)
const saved = ref(false)
const passkeyModalOpen = ref(false)
const passkeys = ref<PasskeySummary[]>([])
const passkeyBusy = ref(false)
const passkeyLoading = ref(false)
const passkeyError = ref('')
const renameTargetId = ref<number | null>(null)
const renameValue = ref('')
const renameInput = ref<HTMLInputElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const sheetDragging = ref(false)
const sheetSnappingBack = ref(false)
const sheetDismissing = ref(false)
const sheetDragOffset = ref(0)
const sheetDismissOffset = ref(0)
let saveResetTimer: number | undefined
let snapBackTimer: number | undefined
let activePointerId: number | null = null
let dragZoneEl: HTMLElement | null = null
let dragTracker: ReturnType<typeof createSheetDragTracker> | null = null

const sheetStyle = computed(() => {
  if (sheetDismissing.value) {
    return { transform: `translate3d(0, ${sheetDismissOffset.value}px, 0)` }
  }
  if (sheetDragging.value && sheetDragOffset.value > 0) {
    return { transform: `translate3d(0, ${sheetDragOffset.value}px, 0)` }
  }
  return undefined
})

function isMobileSheetViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 600px)').matches
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return Boolean(target instanceof Element && target.closest('button, a, input, select, textarea, label, [role="button"]'))
}

function clearSnapBack() {
  if (snapBackTimer !== undefined) {
    window.clearTimeout(snapBackTimer)
    snapBackTimer = undefined
  }
  sheetSnappingBack.value = false
}

function detachSheetDragListeners() {
  if (typeof window === 'undefined') return
  window.removeEventListener('pointermove', onSheetPointerMove)
  window.removeEventListener('pointerup', onSheetPointerUp)
  window.removeEventListener('pointercancel', onSheetPointerCancel)
}

function releaseActiveDragCapture(pointerId: number | null) {
  if (pointerId === null || !dragZoneEl) return
  try {
    if (dragZoneEl.hasPointerCapture(pointerId)) {
      dragZoneEl.releasePointerCapture(pointerId)
    }
  } catch {
    // Synthetic or already-released pointers can throw NotFoundError.
  }
}

function onSheetPointerDown(event: PointerEvent) {
  if (!isMobileSheetViewport() || passkeyModalOpen.value || sheetDismissing.value || activePointerId !== null) return
  if (event.isPrimary === false || (event.pointerType === 'mouse' && event.button !== 0)) return
  if (isInteractiveDragTarget(event.target)) return

  clearSnapBack()
  activePointerId = event.pointerId
  dragZoneEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  dragTracker = createSheetDragTracker(event.clientY, event.timeStamp || performance.now())
  try {
    dragZoneEl?.setPointerCapture(event.pointerId)
  } catch {
    // Window listeners below remain active when pointer capture is unavailable.
  }
  window.addEventListener('pointermove', onSheetPointerMove, { passive: false })
  window.addEventListener('pointerup', onSheetPointerUp)
  window.addEventListener('pointercancel', onSheetPointerCancel)
}

function onSheetPointerMove(event: PointerEvent) {
  if (event.pointerId !== activePointerId || !dragTracker) return
  const result = dragTracker.move(event.clientY, event.timeStamp || performance.now())
  if (!sheetDragging.value && !result.activated) return
  sheetDragging.value = true
  sheetDragOffset.value = result.offset
  if (event.cancelable) event.preventDefault()
}

function finishSheetDrag(event: PointerEvent, cancelled: boolean) {
  if (event.pointerId !== activePointerId) return
  const tracker = dragTracker
  const wasDragging = sheetDragging.value
  const offsetBefore = sheetDragOffset.value
  const pointerId = activePointerId

  detachSheetDragListeners()
  releaseActiveDragCapture(pointerId)
  activePointerId = null
  dragZoneEl = null
  dragTracker = null

  if (!wasDragging || !tracker) {
    sheetDragging.value = false
    sheetDragOffset.value = 0
    return
  }

  const endResult = cancelled
    ? { offset: offsetBefore, velocityPxPerMs: 0, shouldDismiss: false }
    : tracker.end(event.clientY, event.timeStamp || performance.now(), panelRef.value?.offsetHeight ?? 0)

  if (endResult.shouldDismiss) {
    sheetDismissOffset.value = Math.max(panelRef.value?.offsetHeight ?? 420, endResult.offset + 40)
    sheetDragging.value = false
    sheetDismissing.value = true
    emit('close')
    return
  }

  sheetDragging.value = false
  sheetDragOffset.value = 0
  if (offsetBefore > 0 && !prefersReducedMotion()) {
    sheetSnappingBack.value = true
    snapBackTimer = window.setTimeout(() => {
      sheetSnappingBack.value = false
      snapBackTimer = undefined
    }, 260)
  }
}

function onSheetPointerUp(event: PointerEvent) {
  finishSheetDrag(event, false)
}

function onSheetPointerCancel(event: PointerEvent) {
  finishSheetDrag(event, true)
}

function onSheetTransitionEnd(event: TransitionEvent) {
  if (event.target === panelRef.value && event.propertyName === 'transform' && sheetSnappingBack.value) {
    clearSnapBack()
  }
}

function handlePasskeyModalClose() {
  if (renameTargetId.value !== null) {
    cancelRename()
    return
  }
  closePasskeyModal()
}

watch(() => publicSettings.value.base_api_url, () => {
  if (!apiBaseEdited.value) apiBase.value = getPasteApiBase()
})

onBeforeUnmount(() => {
  if (saveResetTimer !== undefined) {
    window.clearTimeout(saveResetTimer)
    saveResetTimer = undefined
  }
  clearSnapBack()
  detachSheetDragListeners()
  releaseActiveDragCapture(activePointerId)
  activePointerId = null
  dragZoneEl = null
  dragTracker = null
})

async function save() {
  try {
    setPasteApiBase(apiBase.value)
    await refreshPublicSettings()
    saved.value = true
    if (saveResetTimer !== undefined) window.clearTimeout(saveResetTimer)
    saveResetTimer = window.setTimeout(() => {
      saved.value = false
      emit('close')
    }, 800)
  } catch (e: any) {
    notificationStore.push(e.message ?? 'Could not save API base URL', 'error')
  }
}

function shareXFileName(): string {
  const safeName = appName.value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return `${safeName || 'yaemipaste'}.sxcu`
}

async function downloadShareX() {
  downloading.value = true
  try {
    const blob = await getShareXConfig()
    const a = document.createElement('a')
    const url = URL.createObjectURL(blob)
    a.href = url
    a.download = shareXFileName()
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (e: any) {
    notificationStore.push(e.message ?? 'Could not generate ShareX config', 'error')
  } finally {
    downloading.value = false
  }
}

function formatTimestamp(timestamp: number | null): string {
  if (!timestamp) return 'Never used'
  return new Date(timestamp * 1000).toLocaleString()
}

async function refreshPasskeys() {
  passkeyLoading.value = true
  passkeyError.value = ''
  try {
    passkeys.value = await authPasskeysList()
  } catch (e: any) {
    passkeyError.value = e.message ?? 'Could not load passkeys'
  } finally {
    passkeyLoading.value = false
  }
}

async function openPasskeyModal() {
  passkeyModalOpen.value = true
  await refreshPasskeys()
}

function closePasskeyModal() {
  renameTargetId.value = null
  renameValue.value = ''
  passkeyModalOpen.value = false
  passkeyError.value = ''
}

async function registerPasskey() {
  if (!isPasskeySupported()) {
    passkeyError.value = 'Passkeys are not supported in this browser.'
    return
  }
  passkeyBusy.value = true
  passkeyError.value = ''
  try {
    const options = await authPasskeyRegisterBegin()
    const credential = await navigator.credentials.create({ publicKey: toCreationOptions(options) })
    if (!(credential instanceof PublicKeyCredential)) throw new Error('Could not create a passkey credential')
    await authPasskeyRegisterFinish(credentialToJson(credential))
    notificationStore.push('Passkey added')
    await refreshPasskeys()
  } catch (e: any) {
    passkeyError.value = passkeyErrorMessage(e, 'Could not register passkey')
  } finally {
    passkeyBusy.value = false
  }
}

async function deletePasskey(id: number) {
  passkeyBusy.value = true
  passkeyError.value = ''
  try {
    await authPasskeyDelete(id)
    notificationStore.push('Passkey removed')
    passkeys.value = passkeys.value.filter((item) => item.id !== id)
  } catch (e: any) {
    passkeyError.value = passkeyErrorMessage(e, 'Could not remove passkey')
  } finally {
    passkeyBusy.value = false
  }
}

function beginRename(item: PasskeySummary) {
  renameTargetId.value = item.id
  renameValue.value = item.name?.trim() ?? ''
  requestAnimationFrame(() => {
    if (typeof renameInput.value?.focus === 'function') renameInput.value.focus()
  })
}

function cancelRename() {
  renameTargetId.value = null
  renameValue.value = ''
}

async function submitRename(item: PasskeySummary) {
  const value = renameValue.value.trim()
  if (!value || value === (item.name?.trim() ?? '')) {
    cancelRename()
    return
  }
  passkeyBusy.value = true
  passkeyError.value = ''
  try {
    await authPasskeyRename(item.id, value)
    const target = passkeys.value.find((entry) => entry.id === item.id)
    if (target) target.name = value
    notificationStore.push('Passkey renamed')
    cancelRename()
  } catch (e: any) {
    passkeyError.value = passkeyErrorMessage(e, 'Could not rename passkey')
  } finally {
    passkeyBusy.value = false
  }
}
</script>

<template>
  <!-- id lives here: this component has multiple roots, so an id passed by a
       parent cannot be inherited and the sidebar's aria-controls would dangle. -->
  <div
    id="settings-panel"
    ref="panelRef"
    class="settings-panel"
    :class="{ 'is-dragging': sheetDragging, 'is-snapping-back': sheetSnappingBack }"
    :style="sheetStyle"
    @transitionend="onSheetTransitionEnd"
  >
    <div
      class="settings-sheet-drag-zone"
      :class="{ 'is-dragging': sheetDragging }"
      data-testid="settings-sheet-drag-zone"
      @pointerdown="onSheetPointerDown"
    >
      <div class="settings-sheet-handle" data-testid="settings-sheet-handle" aria-hidden="true"></div>
      <div class="settings-header">
        <h2 class="settings-heading">Preferences</h2>
        <div class="row">
          <button type="button" class="btn-ghost btn-sm" @click="emit('close')">Cancel</button>
          <button type="button" class="btn-primary btn-sm" @click="save">{{ saved ? 'Saved' : 'Save' }}</button>
        </div>
      </div>
    </div>

    <button
      v-if="authEnabled && loggedIn"
      type="button"
      class="settings-account-row"
      data-testid="settings-open-account"
      @click="emit('open-account')"
    >
      <AvatarTile :name="username" :prefs="avatarPrefs" size="sm" />
      <span class="settings-account-meta">
        <span class="settings-account-name">{{ username }}</span>
        <span class="settings-account-role">Manage account</span>
      </span>
      <svg class="settings-account-chevron" viewBox="0 0 16 16" aria-hidden="true">
        <path d="m6 4 4 4-4 4" />
      </svg>
    </button>

    <div class="field">
      <h3 class="field-heading">Theme</h3>
      <div class="theme-switch settings-theme-switch" role="group" :aria-label="themeLabel" data-testid="settings-theme-switch">
        <button
          v-for="option in themeOptions"
          :key="option.mode"
          type="button"
          :class="{ active: themeMode === option.mode }"
          :aria-pressed="themeMode === option.mode"
          :data-testid="`settings-theme-${option.mode}`"
          @click="setThemeMode(option.mode)"
        >
          {{ option.label }}
        </button>
      </div>
    </div>

    <div class="field">
      <div class="field-heading-row">
        <label class="field-heading" for="api-base-url">Upload API base URL</label>
        <InfoTip text="Leave blank to use the default API." />
      </div>
      <input
        id="api-base-url"
        v-model="apiBase"
        type="text"
        autocomplete="off"
        :placeholder="defaultApiBase"
        @input="apiBaseEdited = true"
      />
    </div>

    <div v-if="hasAccount" class="field">
      <div class="field-heading-row">
        <h3 class="field-heading">ShareX config</h3>
        <InfoTip v-if="!sharexEnabled" text="Unavailable on this deployment." />
      </div>
      <button type="button" class="btn-secondary btn-sm settings-full-btn" :disabled="downloading || !sharexEnabled" :title="!sharexEnabled ? 'Unavailable on this deployment.' : undefined" @click="downloadShareX">
        {{ downloading ? 'Generating…' : 'Download .sxcu' }}
      </button>
    </div>

    <div v-if="hasAccount" class="field">
      <div class="field-heading-row">
        <h3 class="field-heading">Passkeys</h3>
        <InfoTip v-if="!publicSettings.passkeys_enabled" text="Passkeys are disabled. Existing keys can still be removed." />
      </div>
      <button class="btn-secondary btn-sm passkey-open-btn" type="button" data-testid="open-passkey-modal" @click="openPasskeyModal">
        <span>Manage passkeys</span>
      </button>
    </div>

    <div v-if="authEnabled && !loggedIn">
      <div class="settings-divider"></div>
      <div class="account-action-row" :class="{ 'single-action': !publicSettings.registration_enabled }">
        <button class="btn-primary login-btn" type="button" @click="emit('login')">Log in</button>
        <button v-if="publicSettings.registration_enabled" class="btn-secondary register-btn" type="button" @click="emit('register')">Create account</button>
      </div>
    </div>

    <div class="settings-footer">
      <RepositoryLink class="settings-github-link" data-testid="settings-github-link" />
      <span>{{ appName }}</span>
    </div>
  </div>

  <BaseModal
    :open="passkeyModalOpen"
    max-width="540px"
    max-height="min(85dvh, 680px)"
    :z-index="1200"
    :busy="passkeyBusy"
    backdrop-class="passkey-backdrop"
    dialog-class="passkey-modal"
    backdrop-test-id="passkey-backdrop"
    dialog-test-id="passkey-modal"
    aria-labelledby="passkey-modal-title"
    @close="handlePasskeyModalClose"
  >
    <div class="passkey-header">
      <h2 id="passkey-modal-title">Passkeys</h2>
      <button class="btn-ghost icon-close" type="button" aria-label="Close passkeys dialog" @click="closePasskeyModal">✕</button>
    </div>

    <button
      v-if="publicSettings.passkeys_enabled"
      class="btn-primary passkey-add-btn"
      type="button"
      data-testid="passkey-add-btn"
      :disabled="passkeyBusy"
      @click="registerPasskey"
    >
      {{ passkeyBusy ? 'Working…' : 'Add passkey' }}
    </button>
    <div v-else class="passkey-state">Passkey sign-in and registration are disabled.</div>

    <div v-if="passkeyLoading" class="passkey-state" role="status" aria-live="polite">Loading passkeys…</div>
    <div v-else-if="!passkeys.length" class="passkey-state">No passkeys yet.</div>
    <div v-else class="passkey-list" data-testid="passkey-list">
      <div v-for="item in passkeys" :key="item.id" class="passkey-row" data-testid="passkey-row">
        <div class="passkey-info">
          <template v-if="renameTargetId === item.id">
            <input
              ref="renameInput"
              v-model="renameValue"
              class="passkey-rename-input"
              type="text"
              maxlength="100"
              placeholder="Passkey name"
              aria-label="Passkey name"
              :disabled="passkeyBusy"
              data-testid="passkey-rename-input"
              @keydown.enter.prevent="submitRename(item)"
              @keydown.esc.prevent.stop="cancelRename"
            />
          </template>
          <template v-else>
            <div class="passkey-name" data-testid="passkey-name">{{ item.name?.trim() || 'Passkey' }}</div>
            <div class="passkey-id">{{ item.credential_id.slice(0, 14) }}…</div>
          </template>
          <div class="passkey-meta">Created {{ formatTimestamp(item.created_at) }}</div>
          <div v-if="item.last_used_at" class="passkey-meta">Last used {{ formatTimestamp(item.last_used_at) }}</div>
        </div>
        <div class="passkey-actions">
          <template v-if="renameTargetId === item.id">
            <button class="btn-primary btn-xs" type="button" :disabled="passkeyBusy" @click="submitRename(item)">Save</button>
            <button class="btn-ghost btn-xs" type="button" :disabled="passkeyBusy" @click="cancelRename">Cancel</button>
          </template>
          <template v-else>
            <button
              class="btn-ghost passkey-rename-btn"
              type="button"
              :disabled="passkeyBusy || renameTargetId !== null"
              :aria-label="`Rename passkey ${item.name?.trim() || 'Passkey'}`"
              title="Rename passkey"
              data-testid="passkey-rename-btn"
              @click="beginRename(item)"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            </button>
            <button
              class="btn-red btn-xs"
              type="button"
              :disabled="passkeyBusy || renameTargetId !== null"
              :aria-label="`Delete passkey ${item.name?.trim() || 'Passkey'}`"
              @click="deletePasskey(item.id)"
            >
              Delete
            </button>
          </template>
        </div>
      </div>
    </div>

    <div v-if="passkeyError" class="passkey-error" role="alert">{{ passkeyError }}</div>
  </BaseModal>
</template>

<style scoped>
.settings-sheet-drag-zone {
  display: contents;
}
.settings-sheet-handle {
  display: none;
}
.settings-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-3);
}
.settings-heading {
  font-size: var(--fs-h2);
  font-weight: 600;
  color: var(--text);
}
.settings-account-row {
  width: 100%;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg2);
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.settings-account-row:hover {
  border-color: var(--border2);
  background: var(--surface2);
}
.settings-account-meta {
  min-width: 0;
  display: grid;
  gap: 1px;
  line-height: 1.25;
}
.settings-account-name {
  min-width: 0;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-body);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.settings-account-role {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.settings-account-chevron {
  width: 16px;
  height: 16px;
  flex: none;
  margin-left: auto;
  fill: none;
  stroke: var(--text3);
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  margin-bottom: var(--space-3);
}
.field-heading-row {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.field-heading {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.field input {
  width: 100%;
  font-size: var(--fs-sm);
}
.settings-full-btn {
  width: 100%;
}
.settings-theme-switch {
  display: flex;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
.settings-theme-switch button {
  flex: 1;
  min-height: 32px;
  padding: 4px var(--space-2);
  color: var(--text2);
  font-size: var(--fs-xs);
  background: transparent;
  border-radius: calc(var(--radius-sm) - 2px);
}
.settings-theme-switch button.active {
  color: var(--text);
  background: var(--bg1);
  box-shadow: var(--shadow-sm);
}
.settings-theme-switch button:hover:not(.active) {
  color: var(--text);
  background: color-mix(in srgb, var(--bg1) 60%, transparent);
}
.row {
  display: flex;
  gap: var(--space-2);
  justify-content: flex-end;
}
.settings-divider {
  height: 1px;
  background: var(--border);
  margin: var(--space-3) 0;
}
.settings-footer {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin-top: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-xs);
  text-align: center;
}
.settings-github-link {
  width: 28px;
  height: 28px;
  min-width: 28px;
  min-height: 28px;
  display: inline-flex;
  flex: 0 0 28px;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-full);
  color: var(--accent);
}
.settings-github-link:hover {
  color: var(--accent-h);
  background: var(--surface2);
}
.settings-github-link :deep(svg) {
  width: 15px;
  height: 15px;
}
.account-action-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
}
.account-action-row.single-action {
  grid-template-columns: 1fr;
}
.login-btn, .register-btn {
  width: 100%;
  min-height: 38px;
  font-size: var(--fs-xs);
}
.passkey-open-btn {
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
}
.passkey-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-4);
}
.passkey-header h2 {
  font-size: var(--fs-h1);
  font-weight: 600;
  line-height: var(--lh-tight);
  color: var(--text);
}
.passkey-add-btn {
  width: 100%;
  margin-bottom: var(--space-3);
}
.passkey-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.passkey-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  background: var(--bg2);
}
.passkey-info {
  min-width: 0;
}
.passkey-name {
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.passkey-id {
  color: var(--text2);
  font-family: var(--font-mono);
  font-size: var(--fs-xs);
}
.passkey-meta {
  color: var(--text3);
  font-size: var(--fs-xs);
}
.passkey-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  flex: 0 0 auto;
}
.passkey-rename-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  min-width: 32px;
  min-height: 32px;
  padding: 0;
}
.passkey-rename-btn svg {
  width: 15px;
  height: 15px;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.6;
}
.passkey-rename-input {
  width: 100%;
  box-sizing: border-box;
  font-size: var(--fs-sm);
  margin-bottom: var(--space-1);
}
.passkey-state {
  color: var(--text2);
  font-size: var(--fs-xs);
}
.passkey-error {
  margin-top: var(--space-3);
  padding: 8px 10px;
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red);
  font-size: var(--fs-xs);
}

@media (max-width: 600px) {
  .settings-panel {
    overscroll-behavior-y: contain;
  }
  .settings-panel.is-dragging {
    transition: none !important;
    will-change: transform;
  }
  .settings-panel.is-snapping-back {
    transition: transform 200ms var(--ease-out);
    will-change: transform;
  }
  .settings-sheet-drag-zone {
    display: block;
    margin: calc(-1 * var(--space-4)) calc(-1 * var(--space-4)) var(--space-3);
    padding: var(--space-4) var(--space-4) 0;
    touch-action: none;
    user-select: none;
    cursor: grab;
  }
  .settings-sheet-drag-zone.is-dragging {
    cursor: grabbing;
  }
  .settings-sheet-drag-zone .settings-header {
    margin-bottom: 0;
  }
  .settings-sheet-handle {
    display: block;
    width: 36px;
    height: 4px;
    margin: 0 auto 12px;
    border-radius: var(--radius-full);
    background: var(--border2);
  }
  .settings-panel.is-dragging .settings-sheet-handle {
    background: var(--text3);
  }
}
</style>
