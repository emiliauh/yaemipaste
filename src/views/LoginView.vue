<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import {
  authLogin,
  authPasskeyLoginBegin,
  authPasskeyLoginFinish,
  getRememberPreference,
  getSessionMe,
  setRememberPreference,
} from '../lib/api'
import { loadAvatarFromServer } from '../lib/avatar'
import { getDemoRuntimeHooks, type DemoRole } from '../lib/demo/hooks'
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
const demoMode = import.meta.env.VITE_DEMO_MODE === '1' || import.meta.env.VITE_DEMO_MODE === 'true'
const demoBusy = ref<DemoRole | null>(null)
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

async function loginAsDemo(role: DemoRole) {
  if (demoBusy.value || loading.value) return
  const hooks = getDemoRuntimeHooks()
  if (!hooks) {
    setError('Demo environment is still loading. Try again.')
    return
  }
  setError('')
  demoBusy.value = role
  try {
    await hooks.loginAsDemoRole(role)
    await getSessionMe({ force: true })
    await loadAvatarFromServer()
    void router.push('/files')
  } catch (e: any) {
    setError(e?.message ?? 'Could not start demo session')
  } finally {
    demoBusy.value = null
  }
}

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
        <h1>Log in to {{ appName }}</h1>
      </section>

      <section class="login-surface">
        <div class="card login-card">
          <div v-if="demoMode" class="demo-entry" data-testid="demo-login-panel">
            <div class="demo-entry-header">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M10 2v7.31L4.6 18.4A2 2 0 0 0 6.3 21.4h11.4a2 2 0 0 0 1.7-3L14 9.31V2" />
                <path d="M8.5 2h7" />
                <path d="M7 15h10" />
              </svg>
              <span>Demo mode · Simulated data</span>
            </div>
            <div class="demo-entry-grid">
              <button
                type="button"
                class="demo-role-btn is-admin"
                :disabled="demoBusy !== null || loading"
                data-testid="demo-login-admin"
                @click="loginAsDemo('admin')"
              >
                <strong>{{ demoBusy === 'admin' ? 'Entering…' : 'Demo Admin' }}</strong>
                <span>Full admin &amp; workspace</span>
              </button>
              <button
                type="button"
                class="demo-role-btn"
                :disabled="demoBusy !== null || loading"
                data-testid="demo-login-user"
                @click="loginAsDemo('user')"
              >
                <strong>{{ demoBusy === 'user' ? 'Entering…' : 'Demo User' }}</strong>
                <span>Files, history &amp; account</span>
              </button>
            </div>
            <div class="demo-entry-divider" aria-hidden="true">
              <span>or sign in manually</span>
            </div>
          </div>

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
                {{ loading ? 'Logging in…' : 'Log in' }}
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
.demo-entry {
  display: grid;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.demo-entry-header {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 600;
}
.demo-entry-header svg {
  width: 15px;
  height: 15px;
  flex: none;
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.demo-entry-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-2);
}
.demo-role-btn {
  display: grid;
  gap: 2px;
  padding: var(--space-3);
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  color: var(--text);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--duration-fast) var(--ease-out), background var(--duration-fast) var(--ease-out);
}
.demo-role-btn:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--surface2);
}
.demo-role-btn.is-admin {
  border-color: color-mix(in srgb, var(--accent) 48%, var(--border2));
  background: var(--accent-soft);
}
.demo-role-btn strong {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
}
.demo-role-btn span {
  font-size: var(--fs-xs);
  color: var(--text2);
}
.demo-entry-divider {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  color: var(--text3);
  font-size: var(--fs-xs);
}
.demo-entry-divider::before,
.demo-entry-divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--border);
}

@media (max-width: 900px) {
  .page { align-items: center; }
  .login-layout { grid-template-columns: minmax(0, 420px); justify-content: center; gap: var(--space-5); }
  .login-intro { max-width: 420px; }
  .login-brand { margin-bottom: var(--space-5); }
}

@media (max-width: 600px) {
  .page { padding: var(--space-6) var(--space-3); }
  .login-intro h1 { font-size: 29px; }
  .login-card { padding: var(--space-4); }
  .field input,
  .form-footer button {
    min-height: calc(var(--space-6) + var(--space-2));
  }
  .password-toggle { width: calc(var(--space-6) + var(--space-2)); height: calc(var(--space-6) + var(--space-2)); }
  .password-wrap input { padding-right: var(--space-7); }
  .demo-entry-grid { grid-template-columns: 1fr; }
}
</style>
