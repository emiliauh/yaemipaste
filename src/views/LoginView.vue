<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  authLogin,
  authPasskeyLoginBegin,
  authPasskeyLoginFinish,
  getRememberPreference,
  setRememberPreference,
} from '../lib/api'
import { credentialToJson, isPasskeySupported, passkeyErrorMessage, toRequestOptions } from '../lib/passkeys'
import { isAuthEnabled } from '../lib/features'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import { useTurnstile } from '../lib/turnstile'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'

const router = useRouter()
const { publicSettings, appName, refreshPublicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
// The backend is the sole source of truth at runtime (see
// /auth/admin/public-settings): TURNSTILE_SECRET_KEY and
// VITE_TURNSTILE_SITE_KEY can both change via `.env` + `docker compose up
// -d` without rebuilding the UI image, and `mount`/`ensureToken` below
// always await this fetch first, so there is no benefit - and a real
// staleness hazard - in ever falling back to the build-time-baked
// `import.meta.env.VITE_TURNSTILE_SITE_KEY`. If the backend says Turnstile
// isn't required, never mount the widget, even if an old bundle has a
// leftover build-time key baked in.
const TURNSTILE_SITE_KEY = computed(() => (
  publicSettings.value.turnstile_required ? (publicSettings.value.turnstile_site_key ?? '') : ''
))
// True when the backend requires a Turnstile token but no site key is
// available - a deployment misconfiguration, not a visitor error.
const turnstileMisconfigured = computed(() => publicSettings.value.turnstile_required && !TURNSTILE_SITE_KEY.value)

const username = ref('')
const password = ref('')
const error = ref('')
const loading = ref(false)
const passkeyLoading = ref(false)
const rememberMe = ref(getRememberPreference())
const showPassword = ref(false)
const passkeySupported = computed(() => isPasskeySupported())
const passkeysEnabled = computed(() => publicSettings.value.passkeys_enabled)
const turnstileContainer = ref<HTMLElement | null>(null)
const turnstile = useTurnstile()
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

watch(rememberMe, (value) => setRememberPreference(value))
function setError(message: string) {
  error.value = message
}

let turnstileReady: Promise<void> | null = null

function mountTurnstileWhenReady(): Promise<void> {
  turnstileReady = (async () => {
    await refreshPublicSettings()
    if (!TURNSTILE_SITE_KEY.value) return
    await nextTick()
    if (!turnstileContainer.value) return
    try {
      await turnstile.mount(turnstileContainer.value, TURNSTILE_SITE_KEY.value)
    } catch (e: any) {
      setError(e?.message ?? 'Security check failed to load')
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
  setError('')
  // Close the race between this submit and the async settings fetch that
  // decides whether Turnstile is required (see mountTurnstileWhenReady):
  // an autofill-and-immediate-submit could otherwise read the FALLBACK
  // "not required" default and skip a token the backend actually needs.
  await (turnstileReady ?? mountTurnstileWhenReady())
  if (turnstileMisconfigured.value) {
    setError('Security check is misconfigured on the server (Turnstile is required but no site key is set). Contact the site administrator.')
    return
  }
  loading.value = true
  try {
    const captchaToken = await turnstile.ensureToken(TURNSTILE_SITE_KEY.value)
    await authLogin(username.value.trim(), password.value, {
      rememberMe: rememberMe.value,
      turnstileToken: captchaToken,
    })
    turnstile.reset()
    void router.push('/files')
  } catch (e: any) {
    setError(e.message ?? 'Login failed')
    turnstile.reset()
  } finally {
    loading.value = false
  }
}

async function loginWithPasskey() {
  if (!username.value.trim()) {
    setError('Username is required for passkey login')
    return
  }
  if (!isPasskeySupported()) {
    setError('Passkeys are not supported in this browser')
    return
  }
  setError('')
  passkeyLoading.value = true
  try {
    const options = await authPasskeyLoginBegin(username.value.trim())
    const credential = await navigator.credentials.get({ publicKey: toRequestOptions(options) })
    if (!(credential instanceof PublicKeyCredential)) throw new Error('Could not read passkey credential')
    await authPasskeyLoginFinish(username.value.trim(), credentialToJson(credential), rememberMe.value)
    void router.push('/files')
  } catch (e: any) {
    setError(passkeyErrorMessage(e))
  } finally {
    passkeyLoading.value = false
  }
}
</script>

<template>
  <div class="page">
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

    <main class="login-layout" data-testid="login-center">
      <section class="login-intro" aria-label="Welcome">
        <div class="login-brand">
          <span class="login-brand-mark" aria-hidden="true">
            <img v-if="brandLogo.type === 'upload' && brandLogo.dataUrl" :src="brandLogo.dataUrl" alt="" />
            <svg v-else viewBox="0 0 24 24" focusable="false" v-html="presetInnerSvg(brandLogo.preset ?? 'trash')"></svg>
          </span>
          <span>{{ appName }}</span>
        </div>
        <h1>Sign in to {{ appName }}.</h1>
        <p>Upload files or paste text, share the link, and find it again in your history.</p>
      </section>

      <section class="login-surface">
        <div class="card login-card">
          <form @submit.prevent="submit">
            <div class="field">
              <label for="login-username">Username</label>
              <input
                id="login-username"
                v-model="username"
                type="text"
                autocomplete="username"
                autofocus
                placeholder="username"
                :aria-invalid="error ? 'true' : undefined"
                :aria-describedby="error ? 'login-error' : undefined"
                required
              />
            </div>
            <div class="field">
              <label for="login-password">Password</label>
              <div class="password-wrap">
                <input
                  id="login-password"
                  v-model="password"
                  :type="showPassword ? 'text' : 'password'"
                  autocomplete="current-password"
                  placeholder="••••••••"
                  :aria-invalid="error ? 'true' : undefined"
                  :aria-describedby="error ? 'login-error' : undefined"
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

            <div class="login-options">
              <label class="remember-toggle">
                <input v-model="rememberMe" type="checkbox" />
                <span>Remember me</span>
              </label>
              <button
                v-if="passkeysEnabled"
                type="button"
                class="passkey-link"
                data-testid="passkey-login-btn"
                :disabled="loading || passkeyLoading || !username.trim() || !passkeySupported"
                :title="!passkeySupported ? 'Passkeys are not supported in this browser' : !username.trim() ? 'Enter your username to use a passkey' : 'Use a passkey instead'"
                @click="loginWithPasskey"
              >
                {{ passkeyLoading ? 'Waiting…' : 'Use passkey' }}
              </button>
            </div>

            <div v-if="TURNSTILE_SITE_KEY" ref="turnstileContainer" class="turnstile-container"></div>

            <div v-if="error" id="login-error" class="error-msg" role="alert">
              <span>{{ error }}</span>
            </div>

            <div class="form-footer single-action">
              <button type="submit" class="btn-primary" :disabled="loading">
                {{ loading ? 'Logging in…' : 'Login' }}
              </button>
            </div>
          </form>

          <p v-if="publicSettings.registration_enabled" class="auth-switch">
            Don't have an account?
            <router-link to="/register" class="auth-switch-link">Create account</router-link>
          </p>

          <p v-else class="registration-notice">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <circle cx="12" cy="12" r="9"/>
              <path d="M12 10v5M12 7h.01"/>
            </svg>
            Registration is disabled.
          </p>
        </div>
      </section>
    </main>
  </div>
</template>

<style scoped>
.page {
  min-height: max(100vh, 100dvh);
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  padding: clamp(var(--space-4), 5vw, var(--space-8));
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
.login-layout {
  width: min(920px, 100%);
  display: grid;
  grid-template-columns: minmax(260px, .85fr) minmax(360px, 420px);
  align-items: center;
  gap: clamp(var(--space-6), 7vw, 88px);
}
.login-intro { max-width: 360px; }
.login-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 650;
  margin-bottom: var(--space-6);
}
.login-brand-mark {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  color: var(--accent-h);
  background: color-mix(in srgb, var(--accent) 10%, var(--surface));
}
.login-brand-mark svg {
  width: 19px;
  height: 19px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.login-brand-mark img {
  width: 23px;
  height: 23px;
  display: block;
  object-fit: contain;
}
.login-intro h1 {
  color: var(--text);
  font-size: clamp(26px, 3vw, 34px);
  letter-spacing: -.025em;
  line-height: 1.12;
  font-weight: 580;
}
.login-intro > p {
  max-width: 34ch;
  margin-top: var(--space-3);
  color: var(--text2);
  font-size: var(--fs-body);
  line-height: 1.6;
}
.login-surface { width: 100%; }
.registration-notice svg {
  width: 14px;
  height: 14px;
  flex: 0 0 14px;
  color: var(--amber);
}
.login-card {
  position: relative;
  width: 100%;
  border-radius: var(--radius-lg);
  padding: var(--space-6);
  border: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  background: var(--bg1);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.registration-notice {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--amber-border);
  border-radius: var(--radius);
  background: var(--amber-bg);
  color: var(--amber);
  font-size: var(--fs-xs);
  line-height: 1.3;
}
.field { display: flex; flex-direction: column; gap: var(--space-2); margin-bottom: var(--space-3); }
.field label { color: var(--text); font-size: var(--fs-sm); line-height: var(--lh-tight); font-weight: 500; }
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
  transition: color var(--duration-fast) var(--ease-out), background var(--duration-fast) var(--ease-out);
}
.password-toggle:hover {
  color: var(--text);
  background: var(--bg2);
  transform: translateY(-50%);
}
.remember-toggle {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-sm);
  user-select: none;
  cursor: pointer;
}
.remember-toggle input {
  flex-shrink: 0;
}
.login-options {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin: var(--space-1) 0 var(--space-3);
}
.passkey-link {
  padding: 0;
  min-height: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--accent-h);
  font-size: var(--fs-sm);
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
  text-underline-offset: 3px;
}
.passkey-link:hover:not(:disabled) { color: var(--text); }
.passkey-link:disabled { color: var(--text3); opacity: 1; cursor: not-allowed; text-decoration: none; }
.turnstile-container {
  margin-bottom: var(--space-3);
}
.form-footer {
  display: grid;
  grid-template-columns: 1fr;
  align-items: stretch;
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
}

@media (max-width: 900px) {
  .page { align-items: center; }
  .login-layout { grid-template-columns: minmax(0, 420px); justify-content: center; gap: var(--space-5); }
  .login-intro { max-width: 420px; }
  .login-brand { margin-bottom: var(--space-5); }
}

@media (max-width: 600px) {
  .page { padding: var(--space-7) var(--space-3) var(--space-5); }
  .login-intro h1 { font-size: 29px; }
  .login-card { padding: var(--space-4); }
  .field input,
  .form-footer button {
    min-height: calc(var(--space-6) + var(--space-2));
  }
  .password-toggle { width: calc(var(--space-6) + var(--space-2)); height: calc(var(--space-6) + var(--space-2)); }
  .password-wrap input { padding-right: var(--space-7); }
}
</style>
