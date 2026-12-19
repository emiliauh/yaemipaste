<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { adminUpdateSettings, resolveAuthAssetUrl, type AdminSettings } from '../../lib/api'
import type { AdminScope } from '../../lib/adminData'
import {
  applyAccent,
  applyLogo,
  DEFAULT_ACCENT,
  effectiveLogo,
  normalizeHex,
  presetInnerSvg,
  type BrandingLogo,
} from '../../lib/branding'
import { usePublicSettings } from '../../lib/publicSettings'
import AccentColorDialog from '../AccentColorDialog.vue'
import InfoTip from '../InfoTip.vue'
import LogoDialog from '../LogoDialog.vue'
import StatusBadge from '../StatusBadge.vue'

function unitForBytes(bytes: number): 'MB' | 'GB' {
  return bytes > 0 && bytes < 1024 ** 3 ? 'MB' : 'GB'
}

function createSettingsFormState(next: AdminSettings | undefined) {
  return {
    app_name: next?.app_name ?? 'yaemipaste',
    public_title: next?.public_title ?? 'yaemipaste',
    base_api_url: next?.base_api_url ?? '',
    registration_enabled: next?.registration_enabled !== 'false',
    file_size_limit_bytes: Number(next?.file_size_limit_bytes ?? 0) || 0,
    file_size_limit_unlimited: next?.file_size_limit_unlimited === 'true',
    upload_access_mode: next?.upload_access_mode === 'public' ? 'public' as const : 'private' as const,
    passkeys_enabled: next?.passkeys_enabled === 'true',
    turnstile_enabled: next?.turnstile_enabled === 'true',
    turnstile_site_key: next?.turnstile_site_key ?? '',
    // Secrets are write-only and never repopulated from the API.
    turnstile_secret_key: '',
    accent_color: next?.accent_color ?? '',
    logo_type: next?.logo_type ?? '',
    logo_preset: next?.logo_preset ?? '',
    branding_logo: next?.branding_logo ?? '',
    branding_logo_url: next?.branding_logo_url ? (resolveAuthAssetUrl(next.branding_logo_url) ?? '') : '',
  }
}

const props = defineProps<{
  settings: AdminSettings
  actionBusy: boolean
}>()

const emit = defineEmits<{
  'run-action': [payload: { work: () => Promise<unknown>; success: string; scopes: AdminScope[] }]
  'settings-updated': [updated: AdminSettings]
  'modal-open-change': [open: boolean]
}>()

const { refreshPublicSettings } = usePublicSettings()

const initialForm = createSettingsFormState(props.settings)
const settingsForm = ref(initialForm)
const settingsBaseline = ref(JSON.stringify(initialForm))
const settingsDirty = computed(() => JSON.stringify(settingsForm.value) !== settingsBaseline.value)
const fileSizeLimitUnit = ref<'MB' | 'GB'>(unitForBytes(initialForm.file_size_limit_bytes))

const accentDialogOpen = ref(false)
const logoDialogOpen = ref(false)
const currentAccent = computed(() => normalizeHex(settingsForm.value.accent_color) ?? DEFAULT_ACCENT)
const currentLogo = computed(() => effectiveLogo(settingsForm.value, null))

const fileSizeIsUnlimited = computed(
  () => settingsForm.value.file_size_limit_unlimited || settingsForm.value.file_size_limit_bytes === 0,
)
const fileSizeLimitMax = computed(() => (fileSizeLimitUnit.value === 'MB' ? 1024 : 100))
const fileSizeLimitValue = computed({
  get: () => {
    if (fileSizeIsUnlimited.value) return 1
    if (fileSizeLimitUnit.value === 'MB') {
      return Math.min(1024, Math.max(1, Math.round(settingsForm.value.file_size_limit_bytes / (1024 ** 2))))
    }
    return Math.min(100, Math.max(1, Number((settingsForm.value.file_size_limit_bytes / (1024 ** 3)).toFixed(2))))
  },
  set: (value: number) => {
    const raw = Number.isFinite(value) ? value : 1
    const clamped = Math.min(fileSizeLimitMax.value, Math.max(1, raw))
    const unitBytes = fileSizeLimitUnit.value === 'MB' ? 1024 ** 2 : 1024 ** 3
    settingsForm.value.file_size_limit_unlimited = false
    settingsForm.value.file_size_limit_bytes = Math.round(clamped * unitBytes)
  },
})

function toggleFileSizeUnlimited() {
  if (fileSizeIsUnlimited.value) {
    settingsForm.value.file_size_limit_unlimited = false
    if (settingsForm.value.file_size_limit_bytes <= 0) {
      settingsForm.value.file_size_limit_bytes = fileSizeLimitUnit.value === 'MB' ? 512 * 1024 ** 2 : 1024 ** 3
    }
  } else {
    settingsForm.value.file_size_limit_unlimited = true
    settingsForm.value.file_size_limit_bytes = 0
  }
}

function setFileSizeUnit(unit: 'MB' | 'GB') {
  fileSizeLimitUnit.value = unit
  if (!fileSizeIsUnlimited.value) {
    const unitBytes = unit === 'MB' ? 1024 ** 2 : 1024 ** 3
    if (unit === 'GB' && settingsForm.value.file_size_limit_bytes < unitBytes) {
      settingsForm.value.file_size_limit_bytes = unitBytes
    } else if (unit === 'MB' && settingsForm.value.file_size_limit_bytes > 1024 * unitBytes) {
      settingsForm.value.file_size_limit_bytes = 1024 * unitBytes
    }
  }
}

function openAccentDialog() { accentDialogOpen.value = true }
function onAccentSave(hex: string) { settingsForm.value.accent_color = hex; accentDialogOpen.value = false }
function onAccentCancel() { applyAccent(normalizeHex(settingsForm.value.accent_color) ?? null); accentDialogOpen.value = false }
function openLogoDialog() { logoDialogOpen.value = true }
function onLogoSave(logo: BrandingLogo) {
  settingsForm.value.logo_type = logo.type
  settingsForm.value.logo_preset = logo.preset ?? ''
  if (logo.type === 'upload') {
    if (logo.dataUrl?.startsWith('data:image/')) {
      settingsForm.value.branding_logo = logo.dataUrl
      settingsForm.value.branding_logo_url = logo.dataUrl
    } else {
      settingsForm.value.branding_logo = ''
    }
  } else {
    settingsForm.value.branding_logo = ''
    settingsForm.value.branding_logo_url = ''
  }
  logoDialogOpen.value = false
}
function onLogoCancel() { applyLogo(effectiveLogo(settingsForm.value, null)); logoDialogOpen.value = false }

function discardSettings() {
  const restored = JSON.parse(settingsBaseline.value) as typeof settingsForm.value
  settingsForm.value = restored
  fileSizeLimitUnit.value = unitForBytes(restored.file_size_limit_bytes)
  applyAccent(normalizeHex(restored.accent_color) ?? null)
  applyLogo(effectiveLogo(restored, null))
}

function saveSettings() {
  if (props.actionBusy) return
  const form = settingsForm.value
  const brandingLogoPayload = form.logo_type === 'upload'
    ? (form.branding_logo.startsWith('data:image/') ? form.branding_logo : undefined)
    : ''
  emit('run-action', {
    work: async () => {
      const updated = await adminUpdateSettings({
        app_name: form.app_name,
        public_title: form.public_title,
        base_api_url: form.base_api_url,
        registration_enabled: form.registration_enabled,
        file_size_limit_bytes: form.file_size_limit_bytes,
        file_size_limit_unlimited: form.file_size_limit_unlimited,
        upload_access_mode: form.upload_access_mode,
        passkeys_enabled: form.passkeys_enabled,
        turnstile_enabled: form.turnstile_enabled,
        turnstile_site_key: form.turnstile_site_key,
        turnstile_secret_key: form.turnstile_secret_key.trim() || undefined,
        accent_color: form.accent_color,
        logo_type: form.logo_type,
        logo_preset: form.logo_preset,
        branding_logo: brandingLogoPayload,
      })
      emit('settings-updated', updated)
      if (form.turnstile_enabled && !updated.turnstile_secret_configured) {
        throw new Error('Turnstile is enabled but no secret key was saved')
      }
      const nextForm = createSettingsFormState(updated)
      settingsForm.value = nextForm
      settingsBaseline.value = JSON.stringify(nextForm)
      fileSizeLimitUnit.value = unitForBytes(nextForm.file_size_limit_bytes)
      await refreshPublicSettings(true)
    },
    success: 'Settings updated',
    scopes: ['settings', 'overview', 'audit'],
  })
}

watch(() => props.settings, (next) => {
  if (!settingsDirty.value) {
    const synced = createSettingsFormState(next)
    settingsForm.value = synced
    settingsBaseline.value = JSON.stringify(synced)
    fileSizeLimitUnit.value = unitForBytes(synced.file_size_limit_bytes)
  }
}, { deep: true })

watch([accentDialogOpen, logoDialogOpen], ([accentOpen, logoOpen]) => {
  emit('modal-open-change', Boolean(accentOpen || logoOpen))
})

defineExpose({
  saveIfDirty: () => {
    if (settingsDirty.value && !accentDialogOpen.value && !logoDialogOpen.value) {
      saveSettings()
    }
  },
})
</script>

<template>
  <form class="settings-page" @submit.prevent="saveSettings">
    <div class="settings-groups">
      <section class="settings-group settings-group-branding">
        <header class="settings-group-heading">
          <h3>Identity</h3>
        </header>
        <div class="settings-fields">
          <div class="setting-field">
            <div class="setting-label-row">
              <span class="setting-label-group">
                <label for="setting-app-name">App name</label>
                <InfoTip text="Shown in navigation." />
              </span>
            </div>
            <input id="setting-app-name" v-model="settingsForm.app_name" />
          </div>
          <div class="setting-field">
            <div class="setting-label-row">
              <span class="setting-label-group">
                <label for="setting-public-title">Public title</label>
                <InfoTip text="Shown in browser tabs and share pages." />
              </span>
            </div>
            <input id="setting-public-title" v-model="settingsForm.public_title" />
          </div>
          <div class="setting-field span-2">
            <div class="setting-label-row">
              <span class="setting-label-group">
                <label for="setting-base-api-url">Base API URL</label>
                <InfoTip text="Leave blank to use the default API origin." />
              </span>
            </div>
            <input id="setting-base-api-url" v-model="settingsForm.base_api_url" placeholder="https://papi.example.com" />
          </div>
          <div class="branding-field span-2">
            <div class="branding-field-copy">
              <span class="setting-label-group">
                <span>Accent color</span>
              </span>
            </div>
            <button class="branding-accent-btn" type="button" data-testid="accent-open" @click="openAccentDialog">
              <span class="accent-swatch" :style="{ background: currentAccent }"></span>
              <code>{{ currentAccent }}</code>
              <span class="branding-change">Change</span>
            </button>
          </div>
          <div class="branding-field span-2">
            <div class="branding-field-copy">
              <span class="setting-label-group">
                <span>Site logo</span>
                <InfoTip text="Shown in the sidebar and favicon." />
              </span>
            </div>
            <button class="branding-logo-btn" type="button" data-testid="logo-open" @click="openLogoDialog">
              <span class="logo-swatch" aria-hidden="true">
                <img v-if="currentLogo.type === 'upload' && currentLogo.dataUrl" :src="currentLogo.dataUrl" alt="" />
                <svg v-else viewBox="0 0 24 24" v-html="presetInnerSvg(currentLogo.preset ?? 'trash')"></svg>
              </span>
              <span class="logo-swatch-label">{{ currentLogo.type === 'upload' ? 'Uploaded image' : (currentLogo.preset ?? 'Default') }}</span>
              <span class="branding-change">Change</span>
            </button>
          </div>
        </div>
      </section>

      <section class="settings-group">
        <header class="settings-group-heading">
          <h3>Uploads &amp; access</h3>
        </header>
        <div class="settings-fields">
          <div class="setting-slider span-2">
            <div class="setting-slider-heading">
              <strong>File size limit</strong>
              <div class="file-limit-unlimited-control">
                <span id="limit-unlimited-label">Unlimited</span>
                <button
                  type="button"
                  class="toggle-switch"
                  role="switch"
                  :aria-checked="fileSizeIsUnlimited ? 'true' : 'false'"
                  aria-labelledby="limit-unlimited-label"
                  @click="toggleFileSizeUnlimited"
                >
                  <span class="toggle-switch-thumb" aria-hidden="true"></span>
                </button>
              </div>
            </div>
            <div v-if="!fileSizeIsUnlimited" class="file-limit-body" data-testid="file-limit-body">
              <div class="file-limit-controls">
                <div class="file-limit-input-row">
                  <input
                    v-model.number="fileSizeLimitValue"
                    type="number"
                    min="1"
                    :max="fileSizeLimitMax"
                    step="1"
                    :aria-label="fileSizeLimitUnit === 'MB' ? 'Maximum file size in megabytes' : 'Maximum file size in gigabytes'"
                  />
                  <div class="unit-segment" role="group" aria-label="File size unit">
                    <button
                      type="button"
                      :class="{ active: fileSizeLimitUnit === 'MB' }"
                      :aria-pressed="fileSizeLimitUnit === 'MB' ? 'true' : 'false'"
                      @click="setFileSizeUnit('MB')"
                    >MB</button>
                    <button
                      type="button"
                      :class="{ active: fileSizeLimitUnit === 'GB' }"
                      :aria-pressed="fileSizeLimitUnit === 'GB' ? 'true' : 'false'"
                      @click="setFileSizeUnit('GB')"
                    >GB</button>
                  </div>
                </div>
              </div>
              <input
                v-model.number="fileSizeLimitValue"
                type="range"
                min="1"
                :max="fileSizeLimitMax"
                step="1"
                :aria-label="fileSizeLimitUnit === 'MB' ? 'Maximum file size slider in megabytes' : 'Maximum file size slider in gigabytes'"
              />
              <div class="range-labels">
                <span>{{ fileSizeLimitUnit === 'MB' ? '1 MB' : '1 GB' }}</span>
                <span>{{ fileSizeLimitUnit === 'MB' ? '512 MB' : '50 GB' }}</span>
                <span>{{ fileSizeLimitUnit === 'MB' ? '1024 MB' : '100 GB' }}</span>
              </div>
            </div>
          </div>

          <div class="upload-access-control span-2">
            <strong>Anonymous uploads</strong>
            <div class="upload-access-toggle" role="group" aria-label="Anonymous upload access">
              <button :aria-pressed="settingsForm.upload_access_mode === 'private'" :class="{ selected: settingsForm.upload_access_mode === 'private' }" aria-label="Private uploads" type="button" @click="settingsForm.upload_access_mode = 'private'">
                <strong>Private</strong>
                <span>Account or token required</span>
              </button>
              <button :aria-pressed="settingsForm.upload_access_mode === 'public'" :class="{ selected: settingsForm.upload_access_mode === 'public' }" aria-label="Public uploads" type="button" @click="settingsForm.upload_access_mode = 'public'">
                <strong>Public</strong>
                <span>Anyone can upload</span>
              </button>
            </div>
          </div>

          <div class="setting-toggle-row span-2">
            <div class="setting-toggle-copy">
              <strong id="setting-registration-label">Allow new registrations</strong>
            </div>
            <div class="setting-toggle-control">
              <button
                type="button"
                class="toggle-switch"
                role="switch"
                :aria-checked="settingsForm.registration_enabled ? 'true' : 'false'"
                aria-labelledby="setting-registration-label"
                @click="settingsForm.registration_enabled = !settingsForm.registration_enabled"
              >
                <span class="toggle-switch-thumb" aria-hidden="true"></span>
              </button>
            </div>
          </div>

          <div class="setting-toggle-row span-2">
            <div class="setting-toggle-copy">
              <strong id="setting-passkeys-label">Enable passkeys</strong>
            </div>
            <div class="setting-toggle-control">
              <button
                type="button"
                class="toggle-switch"
                role="switch"
                :aria-checked="settingsForm.passkeys_enabled ? 'true' : 'false'"
                aria-labelledby="setting-passkeys-label"
                @click="settingsForm.passkeys_enabled = !settingsForm.passkeys_enabled"
              >
                <span class="toggle-switch-thumb" aria-hidden="true"></span>
              </button>
            </div>
          </div>

          <div class="setting-toggle-row span-2">
            <div class="setting-toggle-copy">
              <span class="setting-label-group">
                <strong id="setting-turnstile-label">Enable Turnstile</strong>
                <InfoTip text="Requires Cloudflare Turnstile on login." />
              </span>
            </div>
            <div class="setting-toggle-control">
              <button
                type="button"
                class="toggle-switch"
                role="switch"
                :aria-checked="settingsForm.turnstile_enabled ? 'true' : 'false'"
                aria-labelledby="setting-turnstile-label"
                @click="settingsForm.turnstile_enabled = !settingsForm.turnstile_enabled"
              >
                <span class="toggle-switch-thumb" aria-hidden="true"></span>
              </button>
            </div>
          </div>

          <div v-if="settingsForm.turnstile_enabled" class="settings-fields turnstile-keys-fields span-2">
            <div class="setting-field">
              <div class="setting-label-row">
                <label for="setting-turnstile-site-key">Turnstile site key</label>
              </div>
              <input
                id="setting-turnstile-site-key"
                v-model="settingsForm.turnstile_site_key"
                autocomplete="off"
                data-bwignore="true"
                data-1p-ignore
                data-lpignore="true"
                data-protonpass-ignore="true"
                data-form-type="other"
                placeholder="0x4AAAAAAA..."
              />
            </div>
            <div class="setting-field">
              <div class="setting-label-row">
                <span class="setting-label-group">
                  <label for="setting-turnstile-secret-key">Turnstile secret key</label>
                  <InfoTip test-id="tip-turnstile-secret" text="Write-only and not shown after saving." />
                </span>
                <span v-if="settings.turnstile_secret_configured === 'true'" class="field-meta-note">Configured</span>
              </div>
              <input
                id="setting-turnstile-secret-key"
                v-model="settingsForm.turnstile_secret_key"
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
                :placeholder="settings.turnstile_secret_configured === 'true' ? 'Replace saved secret key' : 'Enter Cloudflare Turnstile secret key'"
              />
            </div>
          </div>
        </div>
      </section>
    </div>

    <div class="settings-footer">
      <div class="settings-footer-status">
        <StatusBadge v-if="settingsDirty" variant="warning" label="Unsaved changes" />
      </div>
      <div class="settings-footer-actions">
        <button v-if="settingsDirty" class="btn-ghost" type="button" :disabled="actionBusy" @click="discardSettings">Discard</button>
        <button class="btn-primary" type="submit" :disabled="actionBusy">
          {{ actionBusy ? 'Saving…' : 'Save settings' }}
        </button>
      </div>
    </div>

    <AccentColorDialog
      :open="accentDialogOpen"
      :initial-hex="currentAccent"
      @save="onAccentSave"
      @cancel="onAccentCancel"
    />
    <LogoDialog
      :open="logoDialogOpen"
      :initial-logo="currentLogo"
      @save="onLogoSave"
      @cancel="onLogoCancel"
    />
  </form>
</template>
