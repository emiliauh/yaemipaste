<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { authRegister, authLogin } from '../lib/api'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'
import { isAuthEnabled } from '../lib/features'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import { useTurnstile } from '../lib/turnstile'

const router = useRouter()
const { publicSettings, appName, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

// See LoginView.vue for why this is gated purely on the backend's
// `turnstile_required` truth rather than falling back to the build-time
// `import.meta.env.VITE_TURNSTILE_SITE_KEY`.
const TURNSTILE_SITE_KEY = computed(() => (
  publicSettings.value.turnstile_required ? (publicSettings.value.turnstile_site_key ?? '') : ''
))

const username = ref('')
const password = ref('')
const confirm = ref('')
const token = ref('')
const showPassword = ref(false)
const showConfirm = ref(false)
const error = ref('')
const loading = ref(false)
const tokenUsed = ref(false)
const turnstileContainer = ref<HTMLElement | null>(null)
const turnstile = useTurnstile()

let turnstileReady: Promise<void> | null = null

function mountTurnstileWhenReady(): Promise<void> {
  turnstileReady = (async () => {
    await refreshPublicSettings()
    if (!publicSettings.value.registration_enabled || !TURNSTILE_SITE_KEY.value) return
    await nextTick()
    if (!turnstileContainer.value) return
    try {
      await turnstile.mount(turnstileContainer.value, TURNSTILE_SITE_KEY.value)
    } catch (e: any) {
      error.value = e?.message ?? 'Security check failed to load'
    }
  })()
  return turnstileReady
}

onMounted(() => {
  if (!isAuthEnabled()) {
    void router.replace('/files')
    return
  }
  void mountTurnstileWhenReady()
})

onBeforeUnmount(() => {
  turnstile.destroy()
})

async function submit() {
  error.value = ''
  tokenUsed.value = false
  if (password.value !== confirm.value) {
    error.value = 'Passwords do not match'
    return
  }
  if (password.value.length < 6) {
    error.value = 'Password must be at least 6 characters'
    return
  }
  // Close the race between this submit and the async settings fetch that
  // decides whether Turnstile is required (see onMounted above): an
  // impatient submit could otherwise read the FALLBACK "not required"
  // default and skip a token the backend actually needs.
  await (turnstileReady ?? mountTurnstileWhenReady())
  if (!publicSettings.value.registration_enabled) {
    error.value = 'Registration is closed.'
    return
  }
  if (publicSettings.value.turnstile_required && !TURNSTILE_SITE_KEY.value) {
    error.value = 'Security check is misconfigured on the server (Turnstile is required but no site key is set). Contact the site administrator.'
    return
  }
  loading.value = true
  try {
    await authRegister(username.value.trim(), password.value, token.value.trim())
    // Auto-login after register - the login endpoint enforces the same
    // Turnstile check, so this needs its own token.
    const captchaToken = await turnstile.ensureToken(TURNSTILE_SITE_KEY.value)
    await authLogin(username.value.trim(), password.value, { turnstileToken: captchaToken })
    void router.push('/files')
  } catch (e: any) {
    const message = e.message ?? 'Registration failed'
    if (message.toLowerCase().includes('token already')) {
      error.value = 'Token already used.'
      tokenUsed.value = true
    } else {
      error.value = message
    }
    turnstile.reset()
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <main class="page">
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

    <div class="center" data-testid="register-center">
      <div class="card register-card">
        <div class="register-brand">
          <span class="register-brand-mark" aria-hidden="true">
            <img v-if="brandLogo.type === 'upload' && brandLogo.dataUrl" :src="brandLogo.dataUrl" alt="" />
            <svg v-else viewBox="0 0 24 24" focusable="false" v-html="presetInnerSvg(brandLogo.preset ?? 'trash')"></svg>
          </span>
          <span>{{ appName }}</span>
        </div>

        <template v-if="!publicSettings.registration_enabled">
          <h1 class="register-title">Registration is closed</h1>
          <p class="closed-copy">New account registration is currently disabled on {{ appName }}.</p>
          <div class="closed-actions">
            <router-link to="/login" class="btn-link btn-primary">Back to login</router-link>
          </div>
        </template>

        <template v-else>
          <h1 class="register-title">Create account</h1>

          <form @submit.prevent="submit">
            <div class="field">
              <label for="register-username">Username</label>
              <input
                id="register-username"
                v-model="username"
                type="text"
                autocomplete="username"
                autofocus
                placeholder="username"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error ? 'register-error' : undefined"
                required
              />
            </div>

            <div class="field">
              <label for="register-password">Password</label>
              <div class="password-wrap">
                <input
                  id="register-password"
                  v-model="password"
                  :type="showPassword ? 'text' : 'password'"
                  autocomplete="new-password"
                  placeholder="••••••••"
                  :aria-invalid="error ? 'true' : undefined"
                  :aria-describedby="error ? 'register-error' : undefined"
                  required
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

            <div class="field">
              <label for="register-confirm">Confirm Password</label>
              <div class="password-wrap">
                <input
                  id="register-confirm"
                  v-model="confirm"
                  :type="showConfirm ? 'text' : 'password'"
                  autocomplete="new-password"
                  placeholder="••••••••"
                  :aria-invalid="error ? 'true' : undefined"
                  :aria-describedby="error ? 'register-error' : undefined"
                  required
                />
                <button
                  type="button"
                  class="password-toggle"
                  :aria-label="showConfirm ? 'Hide confirm password' : 'Show confirm password'"
                  :title="showConfirm ? 'Hide password' : 'Show password'"
                  @click="showConfirm = !showConfirm"
                >
                  <svg v-if="showConfirm" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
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
              <label for="reg-token">Registration token</label>
              <p id="reg-token-hint" class="field-hint">Paste the registration token you were given to create your account.</p>
              <input
                id="reg-token"
                v-model="token"
                type="text"
                autocomplete="off"
                placeholder="your-token"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error ? 'register-error reg-token-hint' : 'reg-token-hint'"
                required
              />
            </div>

            <div v-if="TURNSTILE_SITE_KEY" ref="turnstileContainer" class="turnstile-container"></div>

            <div v-if="error" id="register-error" class="error-msg" role="alert">
              <span>{{ error }}</span>
              <router-link v-if="tokenUsed" to="/login" class="inline-link">Do you have an account?</router-link>
            </div>

            <div class="form-footer">
              <button type="submit" class="btn-primary" :disabled="loading">
                {{ loading ? 'Creating…' : 'Create Account' }}
              </button>
            </div>
          </form>

          <p class="auth-switch">
            Already have an account?
            <router-link to="/login" class="auth-switch-link">Back to login</router-link>
          </p>
        </template>
      </div>
    </div>
  </main>
</template>

<style scoped>
.page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  padding: var(--space-4);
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
.turnstile-container {
  margin-bottom: var(--space-3);
}
.center {
  width: min(420px, 100%);
  display: flex;
  flex-direction: column;
  align-items: stretch;
}
.register-card {
  position: relative;
  width: 100%;
  border-radius: var(--radius-lg);
  padding: var(--space-5);
  border: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  background: var(--bg1);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.register-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  margin-bottom: var(--space-3);
}
.register-brand-mark {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  color: var(--accent);
  background: color-mix(in srgb, var(--accent) 10%, var(--surface));
}
.register-brand-mark svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.register-brand-mark img {
  width: 19px;
  height: 19px;
  display: block;
  object-fit: contain;
}
.register-title {
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
  font-weight: 600;
  color: var(--text);
  margin-bottom: var(--space-4);
}
.closed-copy {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  margin-bottom: var(--space-4);
}
.closed-actions {
  display: flex;
}
.btn-link {
  width: 100%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 38px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-decoration: none;
}
.field { display: flex; flex-direction: column; gap: var(--space-2); margin-bottom: var(--space-3); }
.field label { color: var(--text); font-size: var(--fs-sm); line-height: var(--lh-tight); font-weight: 500; }
.field-hint { color: var(--text2); font-size: var(--fs-xs); line-height: var(--lh-body); }
.field input {
  width: 100%;
  border-radius: var(--radius-sm);
}
.field input::placeholder { color: var(--text3); }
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
.form-footer {
  display: grid;
  grid-template-columns: 1fr;
  gap: var(--space-2);
  margin-top: var(--space-1);
}
.form-footer button {
  width: 100%;
  border-radius: var(--radius-sm);
}
.auth-switch {
  margin-top: var(--space-4);
  color: var(--text2);
  font-size: var(--fs-sm);
  text-align: center;
}
.auth-switch-link {
  color: var(--accent);
  font-weight: 500;
  text-decoration: none;
  margin-left: 4px;
}
.auth-switch-link:hover {
  text-decoration: underline;
}
.error-msg {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  margin-bottom: var(--space-3);
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.inline-link {
  color: var(--text);
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  padding: 2px 8px;
  font-size: var(--fs-xs);
  text-decoration: none;
}
.inline-link:hover {
  background: var(--surface2);
}

@media (max-width: 600px) {
  .page { padding: var(--space-7) var(--space-3) var(--space-5); }
  .register-card { padding: var(--space-4); }
  .field input,
  .form-footer button {
    min-height: calc(var(--space-6) + var(--space-2));
  }
  .password-toggle { width: calc(var(--space-6) + var(--space-2)); height: calc(var(--space-6) + var(--space-2)); }
  .password-wrap input { padding-right: var(--space-7); }
}
</style>
