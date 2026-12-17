<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { decodeFileToken } from '../lib/api'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'
import { usePublicSettings } from '../lib/publicSettings'
import { useTheme } from '../lib/theme'
import EncryptedFileView from './EncryptedFileView.vue'
import PasswordFileView from './PasswordFileView.vue'
import PublicFilePreviewView from './PublicFilePreviewView.vue'

const route = useRoute()
const router = useRouter()
const { appName, publicSettings } = usePublicSettings()
const { appliedTheme, setThemeMode } = useTheme()
const { logoOverride } = useLogoOverride()
const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))
const nextThemeLabel = computed(() => `Switch to ${appliedTheme.value === 'dark' ? 'light' : 'dark'} theme`)

const manualKey = ref('')
const keyError = ref('')

const filekey = computed(() => String(route.params.filekey ?? ''))
const keyPart = computed(() => (filekey.value.includes('+') ? filekey.value.split('+').slice(1).join('+') : ''))
const fragmentKey = computed(() => {
  if (!route.hash) return ''
  try {
    return decodeURIComponent(route.hash.slice(1))
  } catch {
    return route.hash.slice(1)
  }
})
const isPasswordEncrypted = computed(() => keyPart.value.startsWith('pw:'))
const isKeyEncrypted = computed(() => !!fragmentKey.value || (!!keyPart.value && !isPasswordEncrypted.value))

const decodedName = computed(() => {
  try {
    return decodeFileToken(filekey.value.split('+')[0])
  } catch {
    return ''
  }
})
const isEncryptedNoKey = computed(() => !fragmentKey.value && !keyPart.value && decodedName.value.toLowerCase().endsWith('.rpenc'))

function toggleTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}

function applyManualKey() {
  const candidate = manualKey.value.trim()
  if (!candidate) {
    keyError.value = 'Enter a decryption key to unlock this file.'
    return
  }
  keyError.value = ''
  void router.replace({
    path: route.path,
    query: route.query,
    hash: `#${encodeURIComponent(candidate)}`,
  })
}
</script>

<template>
  <main v-if="isEncryptedNoKey" class="error-page">
    <div class="standalone-shell">
      <header class="standalone-topbar">
        <router-link to="/files" class="standalone-brand">
          <span class="standalone-brand-mark" aria-hidden="true">
            <img v-if="brandLogo.type === 'upload' && brandLogo.dataUrl" :src="brandLogo.dataUrl" alt="" />
            <svg v-else viewBox="0 0 24 24" focusable="false" v-html="presetInnerSvg(brandLogo.preset ?? 'trash')"></svg>
          </span>
          <span>{{ appName }}</span>
        </router-link>
        <button
          type="button"
          class="btn-secondary btn-sm theme-toggle-btn"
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
      </header>

      <section class="error-card">
        <div class="lock-mark" aria-hidden="true">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
            <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
          </svg>
        </div>
        <h1>Decryption key missing</h1>
        <p>This file is encrypted but the link doesn't include a decryption key. Ask whoever shared this file for the full link, or paste the key below.</p>

        <form class="manual-key-form" @submit.prevent="applyManualKey">
          <label for="manual-decryption-key">Decryption key (optional)</label>
          <div class="manual-key-row">
            <input
              id="manual-decryption-key"
              v-model="manualKey"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="Paste decryption key"
            />
            <button type="submit" class="btn-primary">Unlock</button>
          </div>
          <p v-if="keyError" class="manual-key-error" role="alert">{{ keyError }}</p>
        </form>

        <div class="error-actions">
          <router-link to="/files" class="btn-link btn-secondary">Go to Files</router-link>
        </div>
      </section>
    </div>
  </main>
  <PasswordFileView v-else-if="isPasswordEncrypted" />
  <EncryptedFileView v-else-if="isKeyEncrypted" />
  <PublicFilePreviewView v-else />
</template>

<style scoped>
.error-page {
  min-height: 100dvh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
}
.standalone-shell {
  width: min(820px, 100%);
  display: grid;
  gap: var(--space-4);
  justify-items: center;
}
.standalone-topbar {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.standalone-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  text-decoration: none;
}
.standalone-brand:hover {
  color: var(--accent);
}
.standalone-brand-mark {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--accent);
}
.standalone-brand-mark svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.standalone-brand-mark img {
  width: 18px;
  height: 18px;
  object-fit: contain;
}
.theme-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.theme-toggle-btn svg {
  width: 14px;
  height: 14px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.error-card {
  position: relative;
  width: min(500px, 100%);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-sm), var(--card-inset);
  padding: var(--space-6) var(--space-5);
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: var(--space-3);
  animation: error-card-in var(--duration-base) var(--ease-out) both;
}
.lock-mark {
  width: 42px;
  height: 42px;
  border: 1px solid var(--error-border);
  border-radius: var(--radius-sm);
  background: var(--danger-bg);
  color: var(--red);
  display: flex;
  align-items: center;
  justify-content: center;
}
h1 {
  color: var(--text);
  font-size: var(--fs-h1);
  line-height: var(--lh-tight);
}
p {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.manual-key-form {
  width: 100%;
  display: grid;
  gap: var(--space-2);
  text-align: left;
  margin-top: var(--space-1);
}
.manual-key-form label {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.manual-key-row {
  display: flex;
  gap: var(--space-2);
}
.manual-key-row input {
  flex: 1 1 auto;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--fs-sm);
}
.manual-key-error {
  color: var(--red);
  font-size: var(--fs-xs);
}
.error-actions {
  display: flex;
  justify-content: center;
  margin-top: var(--space-1);
}
.btn-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: var(--fs-sm);
  text-decoration: none;
}

@media (max-width: 480px) {
  .manual-key-row {
    flex-direction: column;
  }
}

@keyframes error-card-in {
  from { opacity: 0; transform: translateY(8px); }
  to { opacity: 1; transform: translateY(0); }
}
</style>
