<script setup lang="ts">
import { ref } from 'vue'
import { useNotificationStore } from '../stores/notifications'

const notificationStore = useNotificationStore()
const expandedIds = ref(new Set<number>())

function isExpanded(id: number) {
  return expandedIds.value.has(id)
}

function toggleExpanded(id: number) {
  const next = new Set(expandedIds.value)
  if (next.has(id)) {
    next.delete(id)
    notificationStore.resume(id)
  } else {
    next.add(id)
    notificationStore.pause(id)
  }
  expandedIds.value = next
}

function dismiss(id: number) {
  const next = new Set(expandedIds.value)
  next.delete(id)
  expandedIds.value = next
  notificationStore.dismiss(id)
}

function clearAll() {
  expandedIds.value = new Set()
  notificationStore.clear()
}

function onHoverStart(id: number) {
  notificationStore.pause(id)
}

function onHoverEnd(id: number) {
  if (!isExpanded(id)) notificationStore.resume(id)
}

function onBeforeLeave(el: Element) {
  el.querySelectorAll('[data-testid="clear-notifications"]').forEach((node) => {
    node.removeAttribute('data-testid')
  })
}
</script>

<template>
  <aside class="notification-stack" aria-label="Notifications" data-testid="notification-list">
    <div v-if="notificationStore.notifications.length > 1" class="notification-stack-toolbar">
      <button
        type="button"
        class="notification-clear-all"
        data-testid="clear-notifications"
        @click="clearAll"
      >
        Clear all ({{ notificationStore.notifications.length }})
      </button>
    </div>

    <TransitionGroup name="notify-fade" tag="div" class="notification-stack-inner" @before-leave="onBeforeLeave">
      <div
        v-for="notification in notificationStore.notifications"
        :key="notification.id"
        class="notification-stack-row"
        :class="[`is-${notification.type}`, { expanded: isExpanded(notification.id) }]"
        :role="notification.type === 'error' ? 'alert' : 'status'"
        :aria-live="notification.type === 'error' ? 'assertive' : 'polite'"
        aria-atomic="true"
        data-testid="notification-row"
        @mouseenter="onHoverStart(notification.id)"
        @mouseleave="onHoverEnd(notification.id)"
        @focusin="onHoverStart(notification.id)"
        @focusout="onHoverEnd(notification.id)"
      >
        <span class="notification-icon" :class="notification.type" aria-hidden="true">
          <svg v-if="notification.type === 'error'" viewBox="0 0 16 16">
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="M8 4.8v3.7M8 11.1v.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
          </svg>
          <svg v-else viewBox="0 0 16 16">
            <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.5" />
            <path d="m5.3 8.2 1.8 1.8 3.6-3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </span>

        <button
          class="notification-message"
          type="button"
          :aria-expanded="isExpanded(notification.id)"
          data-testid="notification-toggle"
          @click="toggleExpanded(notification.id)"
        >
          {{ notification.msg }}
        </button>

        <button
          class="btn-ghost notification-dismiss"
          type="button"
          aria-label="Dismiss notification"
          :data-testid="notificationStore.notifications.length === 1 ? 'clear-notifications' : undefined"
          @click="dismiss(notification.id)"
        >
          ✕
        </button>
      </div>
    </TransitionGroup>
  </aside>
</template>

<style scoped>
.notification-stack {
  position: fixed;
  left: var(--space-4);
  right: var(--space-4);
  bottom: var(--space-4);
  z-index: 1300;
  box-sizing: border-box;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
}
.notification-stack-toolbar {
  pointer-events: auto;
}
.notification-clear-all {
  min-height: 26px;
  padding: 3px 9px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--text3);
  font-size: var(--fs-xs);
  font-weight: 500;
  box-shadow: var(--shadow-sm);
}
.notification-clear-all:hover {
  color: var(--text);
  border-color: var(--border2);
  background: var(--surface2);
}
.notification-stack-inner {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-2);
  max-width: 100%;
}
.notification-stack-row {
  box-sizing: border-box;
  pointer-events: auto;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-md);
  padding: 8px 10px 8px 12px;
  width: min(380px, 100%);
  max-width: 100%;
}
.notification-stack-row.is-success {
  border-color: var(--border2);
}
.notification-stack-row.is-error {
  border-color: var(--error-border);
  background: color-mix(in srgb, var(--danger-bg) 35%, var(--bg1));
}
.notification-icon {
  width: 16px;
  height: 16px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.notification-icon svg {
  width: 16px;
  height: 16px;
  display: block;
}
.notification-icon.success {
  color: var(--accent);
}
.notification-icon.error {
  color: var(--red);
}
.notification-message {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--text);
  font-size: var(--fs-sm);
  line-height: 1.4;
  min-height: 24px;
  padding: 2px 0;
  text-align: left;
  cursor: pointer;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  white-space: normal;
  transition: color var(--duration-fast) var(--ease-out);
}
.notification-message:hover {
  color: var(--text2);
}
.notification-stack-row.expanded .notification-message {
  display: block;
  -webkit-line-clamp: unset;
}
.notification-dismiss {
  align-self: start;
  width: 26px;
  height: 26px;
  min-width: 26px;
  min-height: 26px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-sm);
  font-size: 13px;
  line-height: 1;
}

.notify-fade-enter-active,
.notify-fade-leave-active,
.notify-fade-move {
  transition:
    opacity var(--duration-base) var(--ease-out),
    transform var(--duration-base) var(--ease-out);
}
.notify-fade-enter-from,
.notify-fade-leave-to {
  opacity: 0;
  transform: translateY(8px);
}

@media (max-width: 600px) {
  .notification-stack {
    top: calc(env(safe-area-inset-top, 0px) + 10px);
    right: var(--space-3);
    bottom: auto;
    left: var(--space-3);
    align-items: stretch;
  }
  .notification-stack-toolbar {
    display: flex;
    justify-content: flex-end;
  }
  .notification-stack-inner {
    align-items: stretch;
  }
  .notification-stack-row {
    width: 100%;
  }
  .notification-message {
    min-height: 36px;
    line-height: 1.35;
  }
  .notification-dismiss {
    min-width: 32px;
    min-height: 32px;
    width: 32px;
    height: 32px;
  }
  .notify-fade-enter-from,
  .notify-fade-leave-to {
    transform: translateY(-8px);
  }
}
</style>
