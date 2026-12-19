<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  adminClearRegistrationTokenHistory,
  adminCreateRegistrationToken,
  adminCreateUser,
  adminDeleteUser,
  adminPurgeUserUploads,
  adminRevokeRegistrationToken,
  adminRotateUserToken,
  adminUpdateUser,
  formatBytes,
  type AdminRegistrationToken,
  type AdminUser,
} from '../../lib/api'
import type { AdminScope } from '../../lib/adminData'
import { useNotificationStore } from '../../stores/notifications'
import CustomSelect, { type SelectOption } from '../CustomSelect.vue'
import StatusBadge, { type StatusVariant } from '../StatusBadge.vue'
import {
  ADMIN_PAGE_SIZE,
  clampPage,
  formatPageLabel,
  pageCount,
  positionAnchoredMenu,
  ts,
  type ConfirmationRequest,
} from './admin-utils'

const props = defineProps<{
  users: AdminUser[]
  loading: boolean
  actionBusy: boolean
  currentUser: string
  registrationTokens: AdminRegistrationToken[]
  registrationTokensLoading: boolean
}>()

const emit = defineEmits<{
  'run-action': [payload: { work: () => Promise<unknown>; success: string; scopes: AdminScope[] }]
  'request-confirmation': [request: ConfirmationRequest]
  'show-token': [payload: { username: string; token: string; kind: 'upload' | 'registration'; expiresAt: number | null }]
  'refresh-tokens': []
  'users-mutated': [payload: { purgedOrDeletedUsername?: string }]
}>()

const notifications = useNotificationStore()

const createMode = ref<'user' | 'token'>('user')
const newUser = ref({ username: '', password: '', upload_token: '', is_admin: false })
const newRegistrationToken = ref({ label: '', ttl_seconds: '86400' })
const registrationTokenExpiryOptions: SelectOption[] = [
  { value: '3600', label: '1 hour' },
  { value: '86400', label: '24 hours' },
  { value: '604800', label: '7 days' },
  { value: '2592000', label: '30 days' },
  { value: '0', label: 'Never', hint: 'Until used or revoked' },
]

const activeRegistrationTokenCount = computed(() => props.registrationTokens.filter((token) => token.status === 'available').length)
const hasRegistrationTokenHistory = computed(() => props.registrationTokens.some((token) => token.status !== 'available'))

const currentPage = ref(1)
const totalPages = computed(() => pageCount(props.users.length, ADMIN_PAGE_SIZE))
const safePage = computed(() => clampPage(currentPage.value, props.users.length, ADMIN_PAGE_SIZE))
const pagedUsers = computed(() => props.users.slice((safePage.value - 1) * ADMIN_PAGE_SIZE, safePage.value * ADMIN_PAGE_SIZE))

const usersTableScroll = ref<HTMLElement | null>(null)
const userRowMenuOpen = ref<string | null>(null)
const userRowMenuTrigger = ref<HTMLButtonElement | null>(null)
const userRowMenuPanel = ref<HTMLElement | null>(null)
const userRowMenuStyle = ref<Record<string, string>>({})
let lastMenuOpen = 0

const activeUserMenuUser = computed(() => props.users.find((user) => user.username === userRowMenuOpen.value) ?? null)

function setPage(next: number) {
  currentPage.value = clampPage(next, props.users.length, ADMIN_PAGE_SIZE)
}

function isCurrentUser(username: string): boolean {
  return Boolean(props.currentUser) && username.trim().toLowerCase() === props.currentUser.trim().toLowerCase()
}

function rejectSelfAction(username: string): boolean {
  if (!isCurrentUser(username)) return false
  notifications.push('You cannot modify your own account.', 'error')
  return true
}

function registrationTokenStatusVariant(token: AdminRegistrationToken): StatusVariant {
  if (token.status === 'available') return 'enabled'
  if (token.status === 'expired') return 'warning'
  if (token.status === 'revoked') return 'error'
  return 'neutral'
}

function registrationTokenStatusLabel(token: AdminRegistrationToken): string {
  return token.status === 'available' ? 'Active' : token.status.charAt(0).toUpperCase() + token.status.slice(1)
}

function registrationTokenSummary(token: AdminRegistrationToken): string {
  const created = `Created ${ts(token.created_at)}`
  if (token.used_by) return `Used by ${token.used_by} · ${created}`
  if (token.status === 'expired') return `Expired ${ts(token.expires_at)} · ${created}`
  if (token.expires_at) return `Expires ${ts(token.expires_at)} · ${created}`
  return `No expiration · ${created}`
}

function submitCreateMode() {
  if (props.actionBusy) return
  if (createMode.value === 'token') {
    emit('run-action', {
      work: async () => {
        const result = await adminCreateRegistrationToken({
          label: newRegistrationToken.value.label.trim() || undefined,
          ttl_seconds: Number(newRegistrationToken.value.ttl_seconds),
        })
        emit('show-token', { username: 'single-use registration', token: result.token, kind: 'registration', expiresAt: result.expires_at })
        newRegistrationToken.value = { label: '', ttl_seconds: '86400' }
      },
      success: 'Registration token created',
      scopes: ['users', 'audit'],
    })
    return
  }
  const username = newUser.value.username.trim()
  const password = newUser.value.password
  const uploadToken = newUser.value.upload_token.trim() || undefined
  const isAdmin = newUser.value.is_admin
  emit('run-action', {
    work: async () => {
      const result = await adminCreateUser({ username, password, upload_token: uploadToken, is_admin: isAdmin })
      emit('show-token', { username, token: result.upload_token, kind: 'upload', expiresAt: null })
      newUser.value = { username: '', password: '', upload_token: '', is_admin: false }
    },
    success: 'User created',
    scopes: ['users', 'overview', 'audit'],
  })
}

function rotateToken(username: string) {
  emit('run-action', {
    work: async () => {
      const result = await adminRotateUserToken(username)
      emit('show-token', { username, token: result.upload_token, kind: 'upload', expiresAt: null })
    },
    success: 'Token rotated',
    scopes: ['users', 'audit'],
  })
}

function updateUserFromMenu(user: AdminUser, payload: { suspended?: boolean; is_admin?: boolean }, success: string) {
  if (rejectSelfAction(user.username)) {
    closeUserRowMenu(true)
    return
  }
  emit('run-action', {
    work: () => adminUpdateUser(user.username, payload),
    success,
    scopes: ['users', 'overview', 'audit'],
  })
  closeUserRowMenu(true)
}

function requestRegistrationTokenRevoke(token: AdminRegistrationToken) {
  if (token.status !== 'available') return
  emit('request-confirmation', {
    title: 'Revoke registration token?',
    message: 'This invitation will stop working immediately.',
    detail: token.label,
    confirmLabel: 'Revoke token',
    success: 'Registration token revoked',
    scopes: ['users', 'audit'],
    work: () => adminRevokeRegistrationToken(token.token_ref),
  })
}

function requestRegistrationTokenHistoryClear() {
  if (!hasRegistrationTokenHistory.value) return
  emit('request-confirmation', {
    title: 'Clear token history?',
    message: 'Used, expired, and revoked registration tokens will be removed from this list. Active tokens will stay available.',
    confirmLabel: 'Clear history',
    success: 'Registration token history cleared',
    scopes: ['users', 'audit'],
    work: async () => {
      await adminClearRegistrationTokenHistory()
      emit('refresh-tokens')
    },
  })
}

function requestUserPurge(username: string) {
  emit('request-confirmation', {
    title: 'Purge user uploads?',
    message: `All uploads owned by ${username} will be permanently removed.`,
    detail: username,
    confirmLabel: 'Purge uploads',
    success: 'Uploads purged',
    scopes: ['users', 'uploads', 'overview', 'audit'],
    work: async () => {
      await adminPurgeUserUploads(username, 'PURGE UPLOADS')
      emit('users-mutated', { purgedOrDeletedUsername: username })
    },
  })
}

function requestUserPurgeFromMenu(username: string) {
  if (!username) return
  requestUserPurge(username)
  void nextTick(() => closeUserRowMenu())
}

function requestUserDelete(username: string) {
  if (rejectSelfAction(username)) return
  emit('request-confirmation', {
    title: 'Delete user?',
    message: `The account and all associated uploads for ${username} will be permanently removed.`,
    detail: username,
    confirmLabel: 'Delete user',
    success: 'User deleted',
    scopes: ['users', 'uploads', 'overview', 'audit'],
    work: async () => {
      await adminDeleteUser(username, 'DELETE USER')
      emit('users-mutated', { purgedOrDeletedUsername: username })
    },
  })
}

function positionUserRowMenu() {
  userRowMenuStyle.value = positionAnchoredMenu(userRowMenuTrigger.value, userRowMenuPanel.value, 'left')
}

function closeUserRowMenu(restoreFocus = false) {
  userRowMenuOpen.value = null
  if (restoreFocus) void nextTick(() => userRowMenuTrigger.value?.focus())
}

async function toggleUserRowMenu(username: string, event: MouseEvent) {
  if (userRowMenuOpen.value === username) {
    closeUserRowMenu(true)
    return
  }
  userRowMenuTrigger.value = event.currentTarget as HTMLButtonElement
  userRowMenuOpen.value = username
  lastMenuOpen = performance.now()
  await nextTick()
  positionUserRowMenu()
  userRowMenuPanel.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
}

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target as Element | null
  if (userRowMenuOpen.value && !userRowMenuTrigger.value?.contains(target) && !userRowMenuPanel.value?.contains(target)) {
    closeUserRowMenu()
  }
}

function onUserScroll(event: Event) {
  if (performance.now() - lastMenuOpen < 300) return
  const target = event.target as Element | null
  if (target?.closest('.user-row-menu-panel')) return
  closeUserRowMenu()
}

function onResize() {
  if (userRowMenuOpen.value) positionUserRowMenu()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') closeUserRowMenu()
}

watch(pagedUsers, (nextUsers) => {
  if (userRowMenuOpen.value && !nextUsers.some((user) => user.username === userRowMenuOpen.value)) {
    closeUserRowMenu()
  }
})

onMounted(() => {
  usersTableScroll.value?.scrollTo({ left: 0 })
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', onResize)
  window.addEventListener('wheel', onUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', onUserScroll, { passive: true, capture: true })
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('resize', onResize)
  window.removeEventListener('wheel', onUserScroll, { capture: true })
  window.removeEventListener('touchmove', onUserScroll, { capture: true })
})
</script>

<template>
  <section class="stack">
    <div class="card create-user-card">
      <div class="card-heading create-user-heading">
        <h2>{{ createMode === 'user' ? 'Create user' : 'Registration token' }}</h2>
        <div class="create-mode-tabs" role="tablist" aria-label="Create user or token">
          <button class="btn-ghost" :class="{ active: createMode === 'user' }" type="button" role="tab" :aria-selected="createMode === 'user'" @click="createMode = 'user'">User</button>
          <button class="btn-ghost" :class="{ active: createMode === 'token' }" type="button" role="tab" :aria-selected="createMode === 'token'" @click="createMode = 'token'">Token</button>
        </div>
      </div>
      <form class="form-grid" @submit.prevent="submitCreateMode">
        <Transition name="panel-fade" mode="out-in">
          <div :key="createMode" class="create-mode-panel">
            <template v-if="createMode === 'user'">
              <div class="create-user-fields">
                <label class="field-group" for="create-user-username">
                  <span>Username</span>
                  <input
                    id="create-user-username"
                    v-model="newUser.username"
                    autocomplete="off"
                    data-bwignore="true"
                    data-1p-ignore
                    data-lpignore="true"
                    data-protonpass-ignore="true"
                    data-form-type="other"
                    placeholder="Enter username"
                    required
                  />
                </label>
                <label class="field-group" for="create-user-password">
                  <span>Password</span>
                  <input
                    id="create-user-password"
                    v-model="newUser.password"
                    type="text"
                    class="secret-masked"
                    autocomplete="off"
                    spellcheck="false"
                    autocapitalize="off"
                    autocorrect="off"
                    data-bwignore="true"
                    data-1p-ignore
                    data-lpignore="true"
                    data-protonpass-ignore="true"
                    data-form-type="other"
                    placeholder="Enter password"
                    required
                  />
                </label>
                <label class="field-group span-2" for="create-user-upload-token">
                  <span>Custom upload token (optional)</span>
                  <input
                    id="create-user-upload-token"
                    v-model="newUser.upload_token"
                    type="text"
                    class="secret-masked"
                    autocomplete="off"
                    spellcheck="false"
                    autocapitalize="off"
                    autocorrect="off"
                    data-bwignore="true"
                    data-1p-ignore
                    data-lpignore="true"
                    data-protonpass-ignore="true"
                    data-form-type="other"
                    placeholder="Leave blank to generate"
                  />
                </label>
              </div>
              <div class="create-user-footer">
                <label class="inline-check">
                  <input v-model="newUser.is_admin" type="checkbox" />
                  <span>Administrator</span>
                </label>
                <button class="btn-primary form-submit-btn" type="submit" :disabled="actionBusy">
                  {{ actionBusy ? 'Creating…' : 'Create user' }}
                </button>
              </div>
            </template>
            <template v-else>
              <div class="create-token-fields">
                <label class="field-group" for="create-token-label">
                  <span>Token label</span>
                  <input
                    id="create-token-label"
                    v-model="newRegistrationToken.label"
                    autocomplete="off"
                    placeholder="e.g. contractor invite"
                  />
                </label>
                <div class="field-group">
                  <span class="field-label" aria-hidden="true">Token expiration</span>
                  <CustomSelect
                    v-model="newRegistrationToken.ttl_seconds"
                    label="Token expiration"
                    variant="field"
                    :options="registrationTokenExpiryOptions"
                  />
                </div>
                <button class="btn-primary create-token-submit" type="submit" :disabled="actionBusy">
                  {{ actionBusy ? 'Generating…' : 'Generate token' }}
                </button>
              </div>
            </template>
          </div>
        </Transition>
      </form>
    </div>

    <div class="card registration-token-list-card">
      <div class="card-heading">
        <h2>Registration tokens</h2>
        <div class="registration-token-heading-actions">
          <span class="registration-token-count"><strong>{{ activeRegistrationTokenCount }}</strong> active</span>
          <button v-if="hasRegistrationTokenHistory" class="btn-ghost btn-sm" type="button" :disabled="actionBusy" @click="requestRegistrationTokenHistoryClear">Clear history</button>
        </div>
      </div>
      <div v-if="registrationTokensLoading" class="empty-state registration-token-empty" role="status">Loading tokens…</div>
      <div v-else-if="registrationTokens.length" class="registration-token-list">
        <article v-for="token in registrationTokens" :key="token.token_ref" class="registration-token-row" :class="`status-${token.status}`">
          <div class="registration-token-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="9" cy="8" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0M17 13v7M13.5 16.5h7"/></svg>
          </div>
          <div class="registration-token-main">
            <strong>{{ token.label }}</strong>
            <span>{{ registrationTokenSummary(token) }}</span>
          </div>
          <StatusBadge
            class="registration-token-badge"
            :variant="registrationTokenStatusVariant(token)"
            :label="registrationTokenStatusLabel(token)"
          />
          <button v-if="token.status === 'available'" class="btn-ghost btn-sm" type="button" :disabled="actionBusy" :aria-label="`Revoke ${token.label} token`" @click="requestRegistrationTokenRevoke(token)">Revoke</button>
        </article>
      </div>
      <div v-else class="empty-state registration-token-empty">
        <strong>No registration tokens yet</strong>
      </div>
    </div>

    <div class="card">
      <h2>Users</h2>
      <div ref="usersTableScroll" class="table-scroll table-surface users-table-scroll">
        <table class="file-table admin-table users-table">
          <thead>
            <tr>
              <th scope="col">User</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Uploads</th>
              <th scope="col">Storage</th>
              <th scope="col" class="actions-col">Actions</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="user in pagedUsers" :key="user.username">
              <td class="user-name-cell" data-label="User">
                <div class="user-name-row">
                  <span>{{ user.username }}</span>
                  <span v-if="isCurrentUser(user.username)" class="user-self-tag">(you)</span>
                </div>
                <div class="subtle">{{ user.upload_token_preview ? 'token configured' : 'no token' }}</div>
              </td>
              <td data-label="Role">
                <span class="user-role-text" :class="{ 'is-admin': user.is_admin }">
                  {{ user.is_admin ? 'Admin' : 'Member' }}
                </span>
              </td>
              <td data-label="Status">
                <span
                  class="user-status-text"
                  :class="user.suspended_at ? 'is-suspended' : 'is-active'"
                  :title="user.suspended_at ? `Suspended ${ts(user.suspended_at)}` : undefined"
                >
                  {{ user.suspended_at ? 'Suspended' : 'Active' }}
                </span>
              </td>
              <td class="user-uploads-cell" data-label="Uploads">{{ user.upload_count }}</td>
              <td data-label="Storage">{{ formatBytes(user.disk_usage_bytes) }}</td>
              <td class="actions user-actions-cell">
                <div class="user-actions">
                  <button
                    class="btn-ghost user-more"
                    type="button"
                    aria-label="More actions"
                    :aria-controls="`user-actions-${user.username}`"
                    :aria-expanded="userRowMenuOpen === user.username ? 'true' : 'false'"
                    @click="toggleUserRowMenu(user.username, $event)"
                  >
                    <span class="user-more-icon" aria-hidden="true">⋯</span>
                    <span class="user-more-label" aria-hidden="true">More</span>
                  </button>
                  <button
                    class="btn-danger btn-sm"
                    type="button"
                    :disabled="isCurrentUser(user.username) || actionBusy"
                    :title="isCurrentUser(user.username) ? 'You cannot modify your own account' : undefined"
                    @click="requestUserDelete(user.username)"
                  >Delete</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!pagedUsers.length && !loading" class="empty-state">No users yet.</p>
      <div class="pagination-bar" aria-label="User pagination">
        <span>{{ formatPageLabel(safePage, users.length, ADMIN_PAGE_SIZE) }}</span>
        <div>
          <button class="btn-ghost" type="button" :disabled="safePage <= 1" @click="setPage(safePage - 1)">Previous</button>
          <button class="btn-ghost" type="button" :disabled="safePage >= totalPages" @click="setPage(safePage + 1)">Next</button>
        </div>
      </div>
    </div>

    <Teleport to="body">
      <Transition name="dropdown-fade" @after-leave="userRowMenuStyle = {}">
        <div
          v-if="activeUserMenuUser"
          :key="activeUserMenuUser.username"
          :id="`user-actions-${activeUserMenuUser.username}`"
          ref="userRowMenuPanel"
          class="user-row-menu-panel"
          :style="userRowMenuStyle"
          role="group"
          aria-label="User actions"
          @keydown.escape.prevent="closeUserRowMenu(true)"
        >
          <button
            class="menu-action"
            type="button"
            :disabled="isCurrentUser(activeUserMenuUser.username) || actionBusy"
            :title="isCurrentUser(activeUserMenuUser.username) ? 'You cannot modify your own account' : undefined"
            @click="updateUserFromMenu(activeUserMenuUser!, { suspended: !activeUserMenuUser!.suspended_at }, activeUserMenuUser!.suspended_at ? 'User unsuspended' : 'User suspended')"
          >{{ activeUserMenuUser.suspended_at ? 'Unsuspend' : 'Suspend' }}</button>
          <button
            class="menu-action"
            type="button"
            :disabled="isCurrentUser(activeUserMenuUser.username) || actionBusy"
            :title="isCurrentUser(activeUserMenuUser.username) ? 'You cannot modify your own account' : undefined"
            @click="updateUserFromMenu(activeUserMenuUser!, { is_admin: !activeUserMenuUser!.is_admin }, 'Role updated')"
          >{{ activeUserMenuUser.is_admin ? 'Demote' : 'Promote' }}</button>
          <button
            class="menu-action"
            type="button"
            :disabled="actionBusy"
            @click="rotateToken(activeUserMenuUser!.username); closeUserRowMenu(true)"
          >Rotate token</button>
          <button
            class="menu-action danger"
            type="button"
            :disabled="actionBusy"
            :data-user-name="activeUserMenuUser?.username"
            @click="requestUserPurgeFromMenu(($event.currentTarget as HTMLButtonElement).dataset.userName ?? '')"
          >Purge uploads</button>
        </div>
      </Transition>
    </Teleport>
  </section>
</template>
