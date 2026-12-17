<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import {
  authChangePassword,
  authLogoutAllDevices,
  authLogout,
  authMe,
  getAuthUsername,
  isAuthAdmin,
} from '../lib/api'
import { AVATAR_COLORS, readAvatarImage, useAvatar } from '../lib/avatar'
import { useNotificationStore } from '../stores/notifications'
import { usePublicSettings } from '../lib/publicSettings'
import AvatarTile from '../components/AvatarTile.vue'
import LogoutConfirmDialog from '../components/LogoutConfirmDialog.vue'

const router = useRouter()
const notificationStore = useNotificationStore()
const { appName } = usePublicSettings()
const { avatarPrefs, save: saveAvatar } = useAvatar()

const username = getAuthUsername()
const isAdmin = isAuthAdmin()
const memberSince = ref('')

// Password change
const currentPassword = ref('')
const nextPassword = ref('')
const confirmPassword = ref('')
const showCurrentPassword = ref(false)
const showNewPassword = ref(false)
const showConfirmPassword = ref(false)
const passwordBusy = ref(false)
const passwordError = ref('')
const passwordChanged = ref(false)
const logoutDialogMode = ref<'single' | 'all' | null>(null)
const logoutBusy = ref(false)

// Picture upload
const avatarBusy = ref(false)
const avatarError = ref('')
const avatarInput = ref<HTMLInputElement | null>(null)
const avatarColor = computed(() => avatarPrefs.value.color)

function setColor(color: string) {
  void saveAvatar({ ...avatarPrefs.value, color })
}

async function onAvatarFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  avatarBusy.value = true
  avatarError.value = ''
  try {
    const image = await readAvatarImage(file)
    await saveAvatar({ ...avatarPrefs.value, image })
    notificationStore.push('Profile picture updated')
  } catch (e: any) {
    avatarError.value = e?.message ?? 'Could not read that image'
  } finally {
    avatarBusy.value = false
  }
}

function removePicture() {
  void saveAvatar({ ...avatarPrefs.value, image: null })
}

async function changePassword() {
  passwordError.value = ''
  passwordChanged.value = false
  if (nextPassword.value.length < 6) {
    passwordError.value = 'New password must be at least 6 characters.'
    return
  }
  if (nextPassword.value !== confirmPassword.value) {
    passwordError.value = 'New passwords do not match.'
    return
  }
  if (nextPassword.value === currentPassword.value) {
    passwordError.value = 'New password must be different from the current one.'
    return
  }
  passwordBusy.value = true
  try {
    await authChangePassword(currentPassword.value, nextPassword.value)
    passwordChanged.value = true
    currentPassword.value = ''
    nextPassword.value = ''
    confirmPassword.value = ''
    showCurrentPassword.value = false
    showNewPassword.value = false
    showConfirmPassword.value = false
    notificationStore.push('Password changed')
  } catch (e: any) {
    passwordError.value = e?.message ?? 'Could not change password'
  } finally {
    passwordBusy.value = false
  }
}

function requestLogoutAllDevices() {
  logoutDialogMode.value = 'all'
}

function requestLogout() {
  logoutDialogMode.value = 'single'
}

function cancelLogout() {
  if (logoutBusy.value) return
  logoutDialogMode.value = null
}

async function confirmLogoutAction() {
  if (!logoutDialogMode.value || logoutBusy.value) return
  if (logoutDialogMode.value === 'single') {
    logoutDialogMode.value = null
    authLogout()
    void router.push('/login')
    return
  }
  logoutBusy.value = true
  try {
    await authLogoutAllDevices()
    logoutDialogMode.value = null
    notificationStore.push('Logged out of all devices')
    void router.push('/login')
  } catch (e: any) {
    notificationStore.push(e?.message ?? 'Could not log out all devices', 'error')
  } finally {
    logoutBusy.value = false
  }
}

onMounted(async () => {
  try {
    const me = (await authMe()) as { created_at?: number }
    if (me?.created_at) {
      memberSince.value = new Date(me.created_at * 1000).toLocaleDateString(undefined, {
        year: 'numeric',
        month: 'long',
      })
    }
  } catch {
    // Non-fatal: the page simply omits the member-since line.
  }
})
</script>

<template>
  <div class="account-view" data-testid="account-page">
    <header class="page-header">
      <h1>Account</h1>
      <p>Manage your profile picture, password, and active sessions.</p>
    </header>

    <div class="account-flow">
      <section class="account-profile" aria-label="Account profile">
        <AvatarTile :name="username" :prefs="avatarPrefs" size="lg" />
        <div class="profile-meta">
          <div class="profile-identity">
            <span class="profile-name">{{ username }}</span>
          </div>
          <p class="profile-subline">
            <span>{{ isAdmin ? 'Administrator' : 'Member' }}</span>
            <template v-if="memberSince">
              <span aria-hidden="true"> · </span>
              <span>Member since {{ memberSince }}</span>
            </template>
          </p>
        </div>
      </section>

      <div class="divider" aria-hidden="true"></div>

      <section class="account-section" aria-label="Profile picture">
        <div class="section-heading">
          <h2 class="section-title">Profile picture</h2>
        </div>
        <div class="picture-controls">
          <div class="picture-actions">
            <button
              class="btn-secondary btn-sm"
              type="button"
              data-testid="account-avatar-upload"
              :disabled="avatarBusy"
              @click="avatarInput?.click()"
            >
              {{ avatarBusy ? 'Processing…' : avatarPrefs.image ? 'Change picture' : 'Upload picture' }}
            </button>
            <button
              v-if="avatarPrefs.image"
              class="btn-ghost btn-sm"
              type="button"
              :disabled="avatarBusy"
              data-testid="account-avatar-remove"
              @click="removePicture"
            >
              Remove picture
            </button>
          </div>
          <p class="field-hint">Resized to 128×128 and synced to your account.</p>
          <input
            ref="avatarInput"
            type="file"
            accept="image/*"
            hidden
            tabindex="-1"
            aria-hidden="true"
            data-testid="account-avatar-file"
            @change="onAvatarFile"
          />
        </div>
        <p v-if="avatarError" class="account-error" role="alert">{{ avatarError }}</p>
        <div class="avatar-color-block">
          <div class="avatar-color-grid" role="group" aria-label="Choose a background color">
            <button
              v-for="color in AVATAR_COLORS"
              :key="color"
              type="button"
              class="avatar-color"
              :class="{ active: avatarColor === color }"
              :style="{ background: color }"
              :aria-label="'Avatar color ' + color"
              :aria-pressed="avatarColor === color"
              :data-testid="'account-avatar-color-' + color.slice(1)"
              @click="setColor(color)"
            />
          </div>
          <p class="field-hint">Used behind the picture and when no picture is set.</p>
        </div>
      </section>

      <div class="divider" aria-hidden="true"></div>

      <section class="account-section" aria-label="Change password">
        <div class="section-heading">
          <h2 class="section-title">Password</h2>
        </div>
        <div v-if="passwordChanged" class="account-success" role="status" aria-live="polite" data-testid="account-password-success">
          Password updated.
        </div>
        <form class="password-form" @submit.prevent="changePassword">
          <div class="field">
            <label for="account-current-password">Current password</label>
            <div class="password-wrap">
              <input
                id="account-current-password"
                v-model="currentPassword"
                :type="showCurrentPassword ? 'text' : 'password'"
                autocomplete="current-password"
                :aria-invalid="passwordError ? 'true' : undefined"
                :aria-describedby="passwordError ? 'account-password-error' : undefined"
                data-testid="account-current-password"
              />
              <button
                type="button"
                class="password-toggle"
                :aria-label="showCurrentPassword ? 'Hide current password' : 'Show current password'"
                @click="showCurrentPassword = !showCurrentPassword"
              >
                <svg v-if="showCurrentPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <path d="M3 3l18 18"/>
                  <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/>
                  <path d="M9.9 4.2A10.8 10.8 0 0 1 12 4c5.3 0 9.5 4.2 10.5 8-.4 1.6-1.5 3.3-3 4.8"/>
                  <path d="M6.2 6.2C4.3 7.7 2.9 9.8 2 12c1 3.8 5.2 8 10 8 1 0 2-.2 2.9-.5"/>
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                  <path d="M2 12s3.8-8 10-8 10 8 10 8-3.8 8-10 8-10-8-10-8z"/>
                  <circle cx="12" cy="12" r="3"/>
                </svg>
              </button>
            </div>
          </div>
          <div class="field-row">
            <div class="field">
              <label for="account-new-password">New password</label>
              <div class="password-wrap">
                <input
                  id="account-new-password"
                  v-model="nextPassword"
                  :type="showNewPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  :aria-invalid="passwordError ? 'true' : undefined"
                  :aria-describedby="passwordError ? 'account-password-error' : undefined"
                  data-testid="account-new-password"
                />
                <button
                  type="button"
                  class="password-toggle"
                  :aria-label="showNewPassword ? 'Hide new password' : 'Show new password'"
                  @click="showNewPassword = !showNewPassword"
                >
                  <svg v-if="showNewPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M3 3l18 18"/>
                    <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/>
                    <path d="M9.9 4.2A10.8 10.8 0 0 1 12 4c5.3 0 9.5 4.2 10.5 8-.4 1.6-1.5 3.3-3 4.8"/>
                    <path d="M6.2 6.2C4.3 7.7 2.9 9.8 2 12c1 3.8 5.2 8 10 8 1 0 2-.2 2.9-.5"/>
                  </svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M2 12s3.8-8 10-8 10 8 10 8-3.8 8-10 8-10-8-10-8z"/>
                    <circle cx="12" cy="12" r="3"/>
                  </svg>
                </button>
              </div>
            </div>
            <div class="field">
              <label for="account-confirm-password">Confirm new password</label>
              <div class="password-wrap">
                <input
                  id="account-confirm-password"
                  v-model="confirmPassword"
                  :type="showConfirmPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  :aria-invalid="passwordError ? 'true' : undefined"
                  :aria-describedby="passwordError ? 'account-password-error' : undefined"
                  data-testid="account-confirm-password"
                />
                <button
                  type="button"
                  class="password-toggle"
                  :aria-label="showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'"
                  @click="showConfirmPassword = !showConfirmPassword"
                >
                  <svg v-if="showConfirmPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M3 3l18 18"/>
                    <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8"/>
                    <path d="M9.9 4.2A10.8 10.8 0 0 1 12 4c5.3 0 9.5 4.2 10.5 8-.4 1.6-1.5 3.3-3 4.8"/>
                    <path d="M6.2 6.2C4.3 7.7 2.9 9.8 2 12c1 3.8 5.2 8 10 8 1 0 2-.2 2.9-.5"/>
                  </svg>
                  <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
                    <path d="M2 12s3.8-8 10-8 10 8 10 8-3.8 8-10 8-10-8-10-8z"/>
                    <circle cx="12" cy="12" r="3"/>
                  </svg>
                </button>
              </div>
            </div>
          </div>
          <p v-if="passwordError" id="account-password-error" class="account-error" role="alert">{{ passwordError }}</p>
          <div class="password-actions">
            <button
              class="btn-primary"
              type="submit"
              :disabled="passwordBusy || !currentPassword || !nextPassword || !confirmPassword"
              data-testid="account-change-password"
            >
              {{ passwordBusy ? 'Updating…' : 'Update password' }}
            </button>
          </div>
        </form>
      </section>

      <div class="divider" aria-hidden="true"></div>

      <section class="account-section" aria-label="Sessions">
        <div class="section-heading">
          <h2 class="section-title">Sessions</h2>
        </div>
        <p class="field-hint">Sign out of all active browsers and devices, or log out of this device.</p>
        <div class="session-actions">
          <button
            class="btn-secondary"
            type="button"
            :disabled="logoutBusy"
            data-testid="account-logout-all"
            @click="requestLogoutAllDevices"
          >
            Log out of all devices
          </button>
          <button
            class="btn-danger"
            type="button"
            :disabled="logoutBusy"
            data-testid="account-logout"
            @click="requestLogout"
          >
            Log out
          </button>
        </div>
      </section>
    </div>

    <LogoutConfirmDialog
      :open="logoutDialogMode !== null"
      :app-name="appName"
      :title="logoutDialogMode === 'all' ? 'Log out of all devices?' : undefined"
      :message="logoutDialogMode === 'all' ? 'This signs out every active session across all devices, including this browser. You will need to sign in again.' : undefined"
      :confirm-label="logoutDialogMode === 'all' ? 'Log out all devices' : 'Log out'"
      @close="cancelLogout"
      @confirm="confirmLogoutAction"
    />
  </div>
</template>

<style scoped>
.account-view {
  width: 100%;
  max-width: 640px;
  padding-bottom: var(--space-6);
}
.page-header {
  display: grid;
  gap: var(--space-1);
  margin-bottom: var(--space-5);
}
.page-header h1 {
  color: var(--text);
  font-size: var(--fs-display);
  font-weight: 650;
  letter-spacing: -0.025em;
  line-height: var(--lh-tight);
  margin: 0;
}
.page-header p {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  margin: 0;
}
.account-flow {
  display: grid;
  gap: var(--space-5);
}
.account-profile {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  min-width: 0;
}
.profile-meta {
  min-width: 0;
  display: grid;
  gap: 3px;
  line-height: 1.3;
}
.profile-identity {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.profile-name {
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-h1);
  font-weight: 600;
  letter-spacing: -0.015em;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.profile-subline {
  margin: 0;
  color: var(--text3);
  font-size: var(--fs-xs);
  line-height: 1.4;
}
.divider {
  height: 1px;
  background: var(--border);
}
.account-section {
  display: grid;
  gap: var(--space-3);
}
.section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
}
.section-title {
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 600;
  line-height: var(--lh-tight);
  margin: 0;
}
.picture-controls {
  display: grid;
  gap: var(--space-2);
}
.picture-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.avatar-color-block {
  display: grid;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
.field-hint {
  margin: 0;
  color: var(--text3);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.avatar-color-grid {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.avatar-color {
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  border: 2px solid var(--bg);
  border-radius: 50%;
  box-shadow: 0 0 0 1px var(--border2);
}
.avatar-color:hover {
  transform: scale(1.08);
}
.avatar-color.active {
  box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--accent);
}
.password-form {
  display: grid;
  gap: var(--space-3);
}
.field-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}
.field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.field label {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.field input {
  width: 100%;
  min-height: 38px;
  font-size: var(--fs-sm);
  background: var(--bg1);
}
.password-wrap {
  position: relative;
}
.password-wrap input {
  padding-right: calc(var(--space-6) + var(--space-2));
}
.password-toggle {
  position: absolute;
  right: var(--space-1);
  top: 50%;
  transform: translateY(-50%);
  width: var(--space-6);
  height: var(--space-6);
  min-height: var(--space-6);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}
.password-toggle:hover {
  color: var(--text);
  background: var(--bg2);
}
.password-actions,
.session-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-1);
}
.account-error {
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red);
  font-size: var(--fs-xs);
  line-height: var(--lh-body);
}
.account-success {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--text);
  font-size: var(--fs-xs);
  font-weight: 500;
}
@media (max-width: 600px) {
  .field-row {
    grid-template-columns: 1fr;
  }
  .password-actions button,
  .session-actions button {
    flex: 1 1 auto;
    min-height: 40px;
  }
}
</style>
