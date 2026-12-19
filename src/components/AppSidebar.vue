<script setup lang="ts">
import { computed } from 'vue'
import { useTheme, type ThemeMode } from '../lib/theme'
import { usePublicSettings } from '../lib/publicSettings'
import { authState } from '../lib/api'
import { useAvatar } from '../lib/avatar'
import { effectiveLogo, presetInnerSvg, useLogoOverride } from '../lib/branding'
import AvatarTile from './AvatarTile.vue'

const SIDEBAR_COLLAPSED_KEY = 'yp_sidebar_collapsed_v2'

const props = withDefaults(defineProps<{
  activeTab: 'files' | 'history' | 'admin' | null
  showHistory?: boolean
  showAdmin?: boolean
  showSettings?: boolean
  settingsOpen?: boolean
  showGuestAccess?: boolean
  accountActive?: boolean
  collapsed: boolean
}>(), {
  showHistory: false,
  showAdmin: false,
  showSettings: false,
  settingsOpen: false,
  showGuestAccess: false,
  accountActive: false,
})

const emit = defineEmits<{
  'update:collapsed': [value: boolean]
  'select-files': []
  'select-history': []
  'select-admin': []
  'toggle-settings': []
  'open-account': []
  'open-shortcuts': []
  login: []
  register: []
}>()

const { themeMode, appliedTheme, setThemeMode } = useTheme()
const { appName, publicSettings } = usePublicSettings()
const { avatarPrefs } = useAvatar()
const { logoOverride } = useLogoOverride()

const brandLogo = computed(() => effectiveLogo(publicSettings.value, logoOverride.value))

const account = computed(() => {
  if (!authState.loggedIn || !authState.username) return null
  return {
    name: authState.username,
    initials: authState.username.slice(0, 2).toUpperCase(),
    admin: authState.isAdmin,
  }
})

const themeOptions: Array<{ mode: ThemeMode; label: string }> = [
  { mode: 'system', label: 'Auto' },
  { mode: 'light', label: 'Light' },
  { mode: 'dark', label: 'Dark' },
]

const themeLabel = computed(() => {
  if (themeMode.value === 'system') return `System theme, currently ${appliedTheme.value}`
  return `${themeMode.value} theme`
})

function toggleCollapsed() {
  const next = !props.collapsed
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0')
  }
  emit('update:collapsed', next)
}

function toggleCompactTheme() {
  setThemeMode(appliedTheme.value === 'dark' ? 'light' : 'dark')
}
</script>

<template>
  <aside
    id="workspace-sidebar"
    class="sidebar"
    :class="{ 'sidebar-collapsed': collapsed }"
    aria-label="Workspace navigation"
  >
    <div class="sidebar-top">
      <div class="brand-row">
        <button
          type="button"
          class="brand-block"
          :title="`${appName} · Go to Files (G F)`"
          :aria-label="`${appName} home`"
          data-testid="sidebar-brand-home"
          @click="emit('select-files')"
        >
          <span class="brand-mark" aria-hidden="true">
            <img v-if="brandLogo.type === 'upload' && brandLogo.dataUrl" :src="brandLogo.dataUrl" alt="" />
            <svg v-else viewBox="0 0 24 24" focusable="false" v-html="presetInnerSvg(brandLogo.preset ?? 'trash')"></svg>
          </span>
          <span class="brand-title">{{ appName }}</span>
        </button>

        <button
          type="button"
          class="sidebar-collapse-btn"
          :aria-label="collapsed ? 'Expand sidebar' : 'Collapse sidebar'"
          :aria-expanded="!collapsed"
          aria-controls="workspace-sidebar"
          :title="collapsed ? 'Expand sidebar ([)' : 'Collapse sidebar ([)'"
          data-testid="sidebar-collapse-toggle"
          @click="toggleCollapsed"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M9 4v16" />
          </svg>
        </button>
      </div>
    </div>

    <nav class="nav-stack" aria-label="Primary">
      <div class="nav-section-label">Workspace</div>
      <button
        type="button"
        :class="{ active: activeTab === 'files' }"
        aria-label="Files"
        title="Files (G F)"
        :aria-current="activeTab === 'files' ? 'page' : undefined"
        data-testid="desktop-nav-files"
        @click="emit('select-files')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M12 16V4" />
            <path d="m7 9 5-5 5 5" />
            <path d="M5 20h14" />
          </svg>
        </span>
        <span class="nav-copy">Files</span>
      </button>

      <button
        v-if="showHistory"
        type="button"
        :class="{ active: activeTab === 'history' }"
        aria-label="History"
        title="History (G H)"
        :aria-current="activeTab === 'history' ? 'page' : undefined"
        data-testid="desktop-nav-history"
        @click="emit('select-history')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <path d="M3 4v5h5" />
            <path d="M12 7v5l3 2" />
          </svg>
        </span>
        <span class="nav-copy">History</span>
      </button>

      <button
        v-if="showAdmin"
        type="button"
        :class="{ active: activeTab === 'admin' }"
        aria-label="Admin"
        title="Admin (G A)"
        :aria-current="activeTab === 'admin' ? 'page' : undefined"
        data-testid="desktop-nav-admin"
        @click="emit('select-admin')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </span>
        <span class="nav-copy">Admin</span>
      </button>
    </nav>

    <div class="sidebar-footer">
      <div class="expanded-utilities">
        <div v-if="showGuestAccess" class="guest-access">
          <button class="btn-primary guest-login" type="button" @click="emit('login')">Log in</button>
          <button v-if="publicSettings.registration_enabled" class="btn-secondary guest-register" type="button" @click="emit('register')">Create account</button>
        </div>

        <div class="sidebar-divider" aria-hidden="true"></div>

        <div class="theme-switch" role="group" :aria-label="themeLabel" data-testid="theme-switch">
          <button
            v-for="option in themeOptions"
            :key="option.mode"
            type="button"
            :class="{ active: themeMode === option.mode }"
            :aria-pressed="themeMode === option.mode"
            :data-testid="`theme-${option.mode}`"
            @click="setThemeMode(option.mode)"
          >
            {{ option.label }}
          </button>
        </div>

        <button
          v-if="showSettings"
          type="button"
          class="preferences-btn"
          :class="{ active: settingsOpen }"
          aria-label="Preferences"
          title="Preferences (,)"
          aria-controls="settings-panel"
          :aria-expanded="settingsOpen"
          data-testid="desktop-preferences"
          @click="emit('toggle-settings')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
          </svg>
          <span>Preferences</span>
        </button>

        <button
          type="button"
          class="preferences-btn shortcuts-btn"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          data-testid="desktop-shortcuts"
          @click="emit('open-shortcuts')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.6 9.3a2.4 2.4 0 0 1 4.6.8c0 1.6-2.2 2.1-2.2 3.4" />
            <path d="M12 16.8v.2" />
          </svg>
          <span>Shortcuts</span>
          <kbd class="shortcut-hint" aria-hidden="true">?</kbd>
        </button>

        <template v-if="account">
          <div class="sidebar-divider" aria-hidden="true"></div>
          <button
            type="button"
            class="account-chip"
            data-testid="sidebar-account"
            :class="{ active: accountActive }"
            :title="`Account settings · ${account.name} (G P)`"
            :aria-label="'Open account settings for ' + account.name"
            :aria-current="accountActive ? 'page' : undefined"
            @click="emit('open-account')"
          >
            <AvatarTile :name="account.name" :prefs="avatarPrefs" size="sm" />
            <span class="account-meta">
              <span class="account-name">{{ account.name }}</span>
              <span class="account-role">{{ account.admin ? 'Admin' : 'Member' }}</span>
            </span>
            <svg class="account-chevron" viewBox="0 0 16 16" aria-hidden="true">
              <path d="m6 4 4 4-4 4" />
            </svg>
          </button>
        </template>
      </div>

      <div class="collapsed-utilities" role="group" aria-label="Compact utilities">
        <button
          v-if="showGuestAccess"
          class="compact-icon-btn"
          type="button"
          aria-label="Log in"
          title="Log in"
          @click="emit('login')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><path d="m10 17 5-5-5-5" /><path d="M15 12H3" /></svg>
        </button>

        <button
          type="button"
          class="compact-icon-btn"
          :aria-label="`Switch to ${appliedTheme === 'dark' ? 'light' : 'dark'} theme`"
          :title="`Switch to ${appliedTheme === 'dark' ? 'light' : 'dark'} theme`"
          data-testid="collapsed-theme-toggle"
          @click="toggleCompactTheme"
        >
          <svg v-if="appliedTheme === 'dark'" viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2m-7.1-15.1 1.4 1.4m11.4 11.4 1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4m11.4-11.4 1.4-1.4" />
          </svg>
          <svg v-else viewBox="0 0 24 24" aria-hidden="true">
            <path d="M20.5 14.5A7.5 7.5 0 0 1 9.5 3.5 9 9 0 1 0 20.5 14.5Z" />
          </svg>
        </button>

        <button
          v-if="showSettings"
          type="button"
          class="compact-icon-btn"
          :class="{ active: settingsOpen }"
          aria-label="Preferences"
          title="Preferences (,)"
          aria-controls="settings-panel"
          :aria-expanded="settingsOpen"
          data-testid="collapsed-preferences"
          @click="emit('toggle-settings')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
          </svg>
        </button>

        <button
          type="button"
          class="compact-icon-btn"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          data-testid="collapsed-shortcuts"
          @click="emit('open-shortcuts')"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M9.6 9.3a2.4 2.4 0 0 1 4.6.8c0 1.6-2.2 2.1-2.2 3.4" />
            <path d="M12 16.8v.2" />
          </svg>
        </button>

        <button
          v-if="account"
          type="button"
          class="compact-account-btn"
          :class="{ active: accountActive }"
          data-testid="collapsed-account"
          :title="`Account settings · ${account.name} (G P)`"
          :aria-label="'Open account settings for ' + account.name"
          :aria-current="accountActive ? 'page' : undefined"
          @click="emit('open-account')"
        >
          <AvatarTile :name="account.name" :prefs="avatarPrefs" size="sm" />
        </button>
      </div>
    </div>
  </aside>

  <nav class="mobile-tabbar" :class="{ 'settings-open': settingsOpen }" aria-label="Primary mobile" data-testid="mobile-tabbar">
    <div class="mobile-tabbar-grid">
      <button
        type="button"
        :class="{ active: activeTab === 'files' }"
        :aria-current="activeTab === 'files' ? 'page' : undefined"
        data-testid="mobile-nav-files"
        @click="emit('select-files')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M12 16V4" />
            <path d="m7 9 5-5 5 5" />
            <path d="M5 20h14" />
          </svg>
        </span>
        <span class="mobile-tab-label">Files</span>
      </button>

      <button
        v-if="showHistory"
        type="button"
        :class="{ active: activeTab === 'history' }"
        :aria-current="activeTab === 'history' ? 'page' : undefined"
        data-testid="mobile-nav-history"
        @click="emit('select-history')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M3 12a9 9 0 1 0 3-6.7" />
            <path d="M3 4v5h5" />
            <path d="M12 7v5l3 2" />
          </svg>
        </span>
        <span class="mobile-tab-label">History</span>
      </button>

      <button
        v-if="showAdmin"
        type="button"
        :class="{ active: activeTab === 'admin' }"
        :aria-current="activeTab === 'admin' ? 'page' : undefined"
        data-testid="mobile-nav-admin"
        @click="emit('select-admin')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
        </span>
        <span class="mobile-tab-label">Admin</span>
      </button>

      <button
        v-if="account"
        type="button"
        :class="{ active: accountActive }"
        :aria-current="accountActive ? 'page' : undefined"
        data-testid="mobile-nav-account"
        @click="emit('open-account')"
      >
        <span class="nav-icon nav-icon-avatar" aria-hidden="true">
          <AvatarTile :name="account.name" :prefs="avatarPrefs" size="sm" />
        </span>
        <span class="mobile-tab-label">Account</span>
      </button>

      <button
        v-else-if="showGuestAccess"
        type="button"
        data-testid="mobile-nav-login"
        @click="emit('login')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
            <path d="m10 17 5-5-5-5" />
            <path d="M15 12H3" />
          </svg>
        </span>
        <span class="mobile-tab-label">Log in</span>
      </button>

      <button
        v-if="showSettings"
        type="button"
        :class="{ active: settingsOpen }"
        aria-controls="settings-panel"
        :aria-expanded="settingsOpen"
        data-testid="mobile-nav-preferences"
        @click="emit('toggle-settings')"
      >
        <span class="nav-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 0 1-4 0v-.1a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 0 1 0-4h.1a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 0 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 0 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
          </svg>
        </span>
        <span class="mobile-tab-label">Preferences</span>
      </button>
    </div>
  </nav>
</template>

<style scoped>
.sidebar {
  min-height: max(100vh, 100dvh);
  height: auto;
  align-self: stretch;
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: 14px 12px;
  overflow: hidden;
  border-right: 1px solid var(--border);
  background: var(--surface);
}

.sidebar-top {
  display: grid;
  gap: var(--space-2);
}

.brand-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.brand-block {
  appearance: none;
  flex: 1;
  min-width: 0;
  min-height: 38px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 8px;
  color: var(--text);
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  transition: background var(--duration-fast) var(--ease-out);
}
.brand-block:hover {
  background: var(--surface2);
}

.brand-mark {
  width: 30px;
  height: 30px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--bg2);
}
.brand-mark svg {
  width: 19px;
  height: 19px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.brand-mark img {
  width: 19px;
  height: 19px;
  display: block;
  object-fit: contain;
}

.brand-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
  font-family: var(--font);
  font-size: var(--fs-h2);
  font-weight: 650;
  line-height: var(--lh-tight);
  letter-spacing: -0.015em;
}

.sidebar-collapse-btn {
  width: 30px;
  height: 30px;
  min-width: 30px;
  min-height: 30px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text3);
}
.sidebar-collapse-btn:hover {
  color: var(--text);
  background: var(--surface2);
  border-color: var(--border);
}
.sidebar-collapse-btn svg {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.sidebar-collapsed {
  align-items: center;
  padding-inline: 10px;
}
.sidebar-collapsed .brand-row {
  flex-direction: column;
  gap: 6px;
}
.sidebar-collapsed .brand-block {
  width: 40px;
  height: 40px;
  min-height: 40px;
  flex: none;
  justify-content: center;
  padding: 0;
}
.sidebar-collapsed .brand-title,
.sidebar-collapsed .nav-section-label,
.sidebar-collapsed .nav-copy,
.sidebar-collapsed .expanded-utilities {
  display: none;
}

.nav-stack {
  display: grid;
  gap: 4px;
}
.sidebar-collapsed .nav-stack {
  width: 40px;
  justify-items: center;
}

.nav-section-label {
  color: var(--text3);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  font-size: var(--fs-2xs);
  font-weight: 600;
  line-height: var(--lh-tight);
  padding: 0 10px 4px;
}

.nav-stack button {
  width: 100%;
  min-height: 36px;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  color: var(--text2);
  text-align: left;
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  font-size: var(--fs-body);
  font-weight: 500;
}
.nav-stack button:hover {
  color: var(--text);
  background: var(--surface2);
}
.nav-stack button.active {
  position: relative;
  color: var(--text);
  background: var(--accent-soft);
  font-weight: 600;
}
.nav-stack button.active::before {
  content: "";
  position: absolute;
  left: -12px;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 18px;
  border-radius: var(--radius-full);
  background: var(--accent);
}
.sidebar-collapsed .nav-stack button {
  width: 40px;
  min-height: 40px;
  justify-content: center;
  padding: 0;
}
.sidebar-collapsed .nav-stack button.active::before {
  left: -12px;
}

.nav-icon {
  width: 18px;
  height: 18px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: inherit;
}
.nav-stack button.active .nav-icon {
  color: var(--accent);
}
.nav-icon svg {
  width: 18px;
  height: 18px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.nav-copy {
  min-width: 0;
  line-height: var(--lh-tight);
}

.sidebar-footer {
  display: grid;
  gap: var(--space-2);
  padding-top: var(--space-2);
  margin-top: auto;
}
.sidebar-collapsed .sidebar-footer {
  width: 40px;
}

.expanded-utilities {
  display: grid;
  gap: 8px;
}
.guest-access {
  display: grid;
  gap: 6px;
}
.guest-login,
.guest-register {
  width: 100%;
  min-height: 34px;
}
.sidebar-divider {
  height: 1px;
  background: var(--border);
}

.theme-switch {
  display: flex;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}
.theme-switch button {
  flex: 1;
  min-height: 28px;
  padding: 3px 6px;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
  background: transparent;
  border-radius: calc(var(--radius-sm) - 2px);
}
.theme-switch button.active {
  color: var(--text);
  background: var(--bg1);
  box-shadow: var(--shadow-sm);
}
.theme-switch button:hover:not(.active) {
  color: var(--text);
  background: color-mix(in srgb, var(--bg1) 55%, transparent);
}

.preferences-btn {
  width: 100%;
  min-height: 34px;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 5px 10px;
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  text-align: left;
}
.preferences-btn:hover,
.preferences-btn.active {
  color: var(--text);
  background: var(--surface2);
}
.preferences-btn svg {
  width: 16px;
  height: 16px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.shortcut-hint {
  margin-left: auto;
}

.account-chip {
  min-width: 0;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg1);
  color: inherit;
  text-align: left;
  cursor: pointer;
}
.account-chip:hover {
  border-color: var(--border2);
  background: var(--surface2);
}
.account-chip.active {
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
  background: var(--accent-soft);
}
.account-meta {
  min-width: 0;
  display: grid;
  line-height: 1.25;
}
.account-name {
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.account-role {
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}
.account-chevron {
  width: 14px;
  height: 14px;
  flex: none;
  margin-left: auto;
  fill: none;
  stroke: var(--text3);
  stroke-width: 1.8px;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.collapsed-utilities {
  display: none;
  gap: 6px;
}
.sidebar-collapsed .collapsed-utilities {
  display: grid;
  justify-items: center;
}

.compact-icon-btn,
.compact-account-btn {
  width: 38px;
  height: 38px;
  min-width: 38px;
  min-height: 38px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  color: var(--text2);
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
}
.compact-icon-btn:hover,
.compact-icon-btn.active {
  color: var(--text);
  border-color: var(--border);
  background: var(--surface2);
}
.compact-icon-btn svg {
  width: 17px;
  height: 17px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.9px;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.compact-account-btn {
  margin-top: 2px;
  border-radius: var(--radius-full);
}
.compact-account-btn:hover {
  background: var(--surface2);
  border-color: var(--border2);
}
.compact-account-btn.active {
  border-color: var(--accent);
}

.mobile-tabbar {
  display: none;
}

@media (max-width: 600px) {
  .sidebar {
    display: none;
  }

  .mobile-tabbar {
    position: fixed;
    inset: auto 0 0 0;
    z-index: 110;
    display: block;
    height: calc(58px + env(safe-area-inset-bottom, 0px));
    padding: 4px 4px env(safe-area-inset-bottom, 0px);
    background-color: var(--surface);
    border-top: 1px solid var(--border);
  }

  .mobile-tabbar-grid {
    height: 100%;
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: 1fr;
    align-items: center;
    gap: 2px;
  }

  .mobile-tabbar-grid button {
    appearance: none;
    -webkit-appearance: none;
    position: relative;
    min-width: 0;
    min-height: 48px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 3px;
    padding: 4px 1px;
    color: var(--text2);
    -webkit-text-fill-color: currentColor;
    font-size: 10px;
    font-weight: 500;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background-color: transparent;
    touch-action: manipulation;
  }

  .mobile-tabbar-grid button:hover {
    color: var(--text);
    background: var(--surface2);
  }

  .mobile-tabbar-grid button.active {
    color: var(--text);
    -webkit-text-fill-color: var(--text);
    font-weight: 600;
  }

  .mobile-tabbar-grid button.active .mobile-tab-label {
    color: var(--text);
    -webkit-text-fill-color: var(--text);
  }

  .mobile-tabbar-grid button.active::before {
    content: "";
    position: absolute;
    top: -4px;
    left: 50%;
    transform: translateX(-50%);
    width: 20px;
    height: 2px;
    border-radius: var(--radius-full);
    background: var(--accent);
  }

  .mobile-tabbar.settings-open .mobile-tabbar-grid button.active::before {
    display: none;
  }

  .mobile-tabbar-grid button.active .nav-icon {
    color: var(--accent);
  }

  .mobile-tabbar .nav-icon {
    width: 20px;
    height: 20px;
    flex: none;
  }

  .mobile-tabbar .nav-icon-avatar {
    width: 24px;
    height: 24px;
    min-width: 24px;
    min-height: 24px;
    aspect-ratio: 1 / 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .nav-icon-avatar :deep(.avatar-tile) {
    width: 24px;
    height: 24px;
    min-width: 24px;
    min-height: 24px;
    aspect-ratio: 1 / 1;
    border-radius: 9999px;
    flex-shrink: 0;
    font-size: 10px;
  }

  .nav-icon-avatar :deep(.avatar-tile img) {
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: 9999px;
  }

  .mobile-tab-label {
    display: block;
    color: inherit;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    line-height: 1.1;
  }
}
</style>
