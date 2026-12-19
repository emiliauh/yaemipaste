<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { authState, getSessionMe } from '../lib/api'
import { loadAvatarFromServer } from '../lib/avatar'
import { getDemoRuntimeHooks, type DemoRole } from '../lib/demo/hooks'
import { useNotificationStore } from '../stores/notifications'

const router = useRouter()
const route = useRoute()
const notifications = useNotificationStore()
const busy = ref(false)

const currentRole = computed<DemoRole>(() => (authState.isAdmin ? 'admin' : 'user'))

async function switchRole(role: DemoRole) {
  if (busy.value || currentRole.value === role) return
  const hooks = getDemoRuntimeHooks()
  if (!hooks) return
  busy.value = true
  try {
    await hooks.switchDemoRole(role)
    await getSessionMe({ force: true })
    await loadAvatarFromServer()
    if (role === 'user' && route.path.startsWith('/admin')) {
      await router.push('/files')
    }
    notifications.push(role === 'admin' ? 'Switched to Demo Admin' : 'Switched to Demo User')
  } finally {
    busy.value = false
  }
}

async function resetData() {
  if (busy.value) return
  const hooks = getDemoRuntimeHooks()
  if (!hooks) return
  busy.value = true
  try {
    await hooks.resetDemoData()
    await getSessionMe({ force: true })
    await loadAvatarFromServer()
    notifications.push('Demo data reset')
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <aside class="demo-banner" data-testid="demo-banner" aria-label="Demo mode controls">
    <div class="demo-banner-info">
      <svg class="demo-banner-icon" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M10 2v7.31L4.6 18.4A2 2 0 0 0 6.3 21.4h11.4a2 2 0 0 0 1.7-3L14 9.31V2" />
        <path d="M8.5 2h7" />
        <path d="M7 15h10" />
      </svg>
      <span class="demo-banner-label">Demo mode · Mock data</span>
    </div>

    <div class="demo-banner-controls">
      <div class="demo-role-switch" role="group" aria-label="Switch demo role">
        <button
          type="button"
          :class="{ active: currentRole === 'admin' }"
          :aria-pressed="currentRole === 'admin'"
          :disabled="busy"
          data-testid="demo-switch-admin"
          @click="switchRole('admin')"
        >
          Admin
        </button>
        <button
          type="button"
          :class="{ active: currentRole === 'user' }"
          :aria-pressed="currentRole === 'user'"
          :disabled="busy"
          data-testid="demo-switch-user"
          @click="switchRole('user')"
        >
          User
        </button>
      </div>
      <button
        type="button"
        class="btn-ghost btn-xs demo-reset-btn"
        :disabled="busy"
        data-testid="demo-reset-btn"
        @click="resetData"
      >
        Reset
      </button>
    </div>
  </aside>
</template>

<style scoped>
.demo-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  margin-bottom: var(--space-4);
  padding: 8px var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface);
}

.demo-banner-info {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
}

.demo-banner-icon {
  width: 14px;
  height: 14px;
  flex: none;
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.9;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.demo-banner-label {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.demo-banner-controls {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}

.demo-role-switch {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
}

.demo-role-switch button {
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: calc(var(--radius-sm) - 2px);
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
  cursor: pointer;
}

.demo-role-switch button.active {
  background: var(--bg1);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

.demo-role-switch button:hover:not(.active):not(:disabled) {
  color: var(--text);
}

.demo-reset-btn {
  min-height: 30px;
  padding: 0 10px;
  font-size: var(--fs-xs);
}

@media (max-width: 600px) {
  .demo-banner {
    margin-bottom: var(--space-3);
    padding: 8px 10px;
  }
  .demo-banner-label {
    font-size: 11px;
  }
}
</style>
