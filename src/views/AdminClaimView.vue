<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { adminClaim, adminClaimStatus, type AdminClaimStatus } from '../lib/api'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import { useNotificationStore } from '../stores/notifications'

const router = useRouter()
const notifications = useNotificationStore()
const status = ref<AdminClaimStatus | null>(null)
const loading = ref(true)
const statusLoadError = ref('')
const busy = ref(false)
const claimToken = ref('')
const username = ref('')
const password = ref('')
const showPassword = ref(false)
const uploadToken = ref('')
const error = ref('')
const { appName, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

async function loadStatus() {
  loading.value = true
  statusLoadError.value = ''
  error.value = ''
  try {
    status.value = await adminClaimStatus()
  } catch (e: any) {
    statusLoadError.value = e.message ?? 'Could not load claim status'
  } finally {
    loading.value = false
  }
}

async function submitClaim() {
  if (!claimToken.value.trim() || !username.value.trim() || !password.value) {
    error.value = 'Claim token, username, and password are required'
    return
  }
  busy.value = true
  error.value = ''
  try {
    await adminClaim(claimToken.value.trim(), username.value.trim(), password.value, uploadToken.value.trim())
    notifications.push('Admin access claimed', 'success')
    void router.push('/admin')
  } catch (e: any) {
    error.value = e.message ?? 'Admin claim failed'
  } finally {
    busy.value = false
  }
}

onMounted(() => {
  void refreshPublicSettings()
  void loadStatus()
})
</script>

<template>
  <main class="claim-wrap">
    <button
      type="button"
      class="btn-secondary btn-sm auth-theme-toggle"
      :aria-label="nextThemeLabel"
      :title="nextThemeLabel"
      @click="toggleTheme"
    >
      <svg v-if="appliedTheme === 'dark'" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2m-7.1-15.1 1.4 1.4m11.4 11.4 1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4" />
      </svg>
      <svg v-else viewBox="0 0 24 24" aria-hidden="true">
        <path d="M20.5 14.5A7.5 7.5 0 0 1 9.5 3.5 9 9 0 1 0 20.5 14.5Z" />
      </svg>
      <span>{{ appliedTheme === 'dark' ? 'Light' : 'Dark' }}</span>
    </button>

    <section class="card claim-card">
      <div class="claim-header">
        <div>
          <p class="eyebrow">{{ appName }} admin</p>
          <h1>Claim administrator access</h1>
        </div>
        <button class="btn-ghost btn-sm" type="button" @click="router.push('/login')">Login</button>
      </div>

      <p class="copy">
        Use the one-time claim token printed by <code>install.sh</code>. The token is validated server-side,
        consumed after a successful claim, and never stored in plaintext.
      </p>

      <div v-if="loading" class="info-box" role="status" aria-live="polite">Loading claim status…</div>
      <div v-else-if="statusLoadError && !status" class="error-box error-box-row" role="alert">
        <span>{{ statusLoadError }}</span>
        <button type="button" class="btn-secondary btn-sm" @click="loadStatus">Retry</button>
      </div>
      <div v-else-if="status?.admin_exists" class="info-box">
        Admin access has already been claimed. Sign in with an administrator account.
      </div>
      <div v-else-if="status && !status.claim_available" class="info-box">
        No active claim token exists. Run <code>./install.sh --action admin-claim</code> on the server.
      </div>

      <form v-if="status?.claim_available" class="claim-form" @submit.prevent="submitClaim">
        <label for="claim-token">
          Claim token
          <input
            id="claim-token"
            v-model="claimToken"
            autocomplete="one-time-code"
            placeholder="Paste the one-time claim token"
            :aria-invalid="error ? 'true' : undefined"
            :aria-describedby="error ? 'claim-form-error' : undefined"
          />
        </label>
        <label for="claim-username">
          Admin username
          <input
            id="claim-username"
            v-model="username"
            autocomplete="username"
            placeholder="admin"
            :aria-invalid="error ? 'true' : undefined"
            :aria-describedby="error ? 'claim-form-error' : undefined"
          />
        </label>
        <div class="claim-field">
          <label for="claim-password">Admin password</label>
          <div class="password-wrap">
            <input
              id="claim-password"
              v-model="password"
              autocomplete="new-password"
              :type="showPassword ? 'text' : 'password'"
              placeholder="At least 6 characters"
              :aria-invalid="error ? 'true' : undefined"
              :aria-describedby="error ? 'claim-form-error' : undefined"
            />
            <button
              type="button"
              class="password-toggle"
              :aria-label="showPassword ? 'Hide password' : 'Show password'"
              :title="showPassword ? 'Hide password' : 'Show password'"
              @click="showPassword = !showPassword"
            >
              <svg v-if="showPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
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
        <label for="claim-upload-token">
          <span>Custom upload token <span class="label-optional">(optional)</span></span>
          <input id="claim-upload-token" v-model="uploadToken" autocomplete="off" placeholder="Leave blank to generate" />
        </label>
        <div v-if="error" id="claim-form-error" class="error-box" role="alert">{{ error }}</div>
        <button class="btn-primary" type="submit" :disabled="busy">{{ busy ? 'Claiming…' : 'Claim admin' }}</button>
      </form>
      <div v-else-if="error" class="error-box" role="alert">{{ error }}</div>
    </section>
  </main>
</template>

<style scoped>
.claim-wrap {
  position: relative;
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-5);
  overflow-y: auto;
}
.auth-theme-toggle {
  position: absolute;
  top: var(--space-4);
  right: var(--space-4);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.auth-theme-toggle svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.claim-card {
  position: relative;
  width: min(560px, 100%);
  border-radius: var(--radius-lg);
  padding: var(--space-5);
  border: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  background: var(--bg1);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.claim-header {
  display: flex;
  justify-content: space-between;
  gap: var(--space-4);
  align-items: flex-start;
  margin-bottom: var(--space-4);
}
.eyebrow {
  color: var(--accent);
  font-size: var(--fs-xs);
  font-weight: 600;
  text-transform: none;
  letter-spacing: 0.01em;
  margin-bottom: var(--space-1);
}
h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  font-weight: 600;
}
.copy {
  color: var(--text2);
  font-size: var(--fs-body);
  line-height: var(--lh-body);
  margin-bottom: var(--space-4);
}
.claim-wrap .info-box {
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.claim-form {
  display: grid;
  gap: var(--space-3);
}
.claim-form label,
.claim-field {
  display: grid;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.label-optional {
  color: var(--text3);
  font-weight: 400;
}
.claim-form input {
  width: 100%;
  border-radius: var(--radius-sm);
}
.claim-form input::placeholder {
  color: var(--text3);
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
.error-box {
  border: 1px solid var(--error-border);
  background: var(--danger-bg);
  color: var(--red);
  border-radius: var(--radius-sm);
  padding: var(--space-2) var(--space-3);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.error-box-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  flex-wrap: wrap;
}
.claim-form .btn-primary {
  width: 100%;
  border-radius: var(--radius-sm);
}
code {
  color: var(--text);
}

@media (max-width: 600px) {
  .claim-wrap { padding: var(--space-7) var(--space-3) var(--space-4); }
  .claim-card { padding: var(--space-4); }
  .claim-header { flex-direction: column; align-items: stretch; gap: var(--space-3); }
  .claim-header .btn-ghost { width: 100%; min-height: calc(var(--space-6) + var(--space-2)); }
  .claim-form input,
  .claim-form .btn-primary {
    min-height: calc(var(--space-6) + var(--space-2));
  }
  .password-toggle { width: calc(var(--space-6) + var(--space-2)); height: calc(var(--space-6) + var(--space-2)); }
  .password-wrap input { padding-right: var(--space-7); }
}
</style>
