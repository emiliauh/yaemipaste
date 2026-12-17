import { defineStore } from 'pinia'
import { ref } from 'vue'

export type NotificationType = 'success' | 'error'

export interface AppNotification {
  id: number
  msg: string
  type: NotificationType
}

interface NotificationTimer {
  timerId: ReturnType<typeof setTimeout> | null
  remainingMs: number
  startedAt: number
  paused: boolean
}

const MAX_NOTIFICATIONS = 5
const DEFAULT_SUCCESS_TIMEOUT_MS = 4500
const DEFAULT_ERROR_TIMEOUT_MS = 8000

export const useNotificationStore = defineStore('notifications', () => {
  const notifications = ref<AppNotification[]>([])
  const timers = new Map<number, NotificationTimer>()
  let nextId = 0

  function clearTimer(id: number) {
    const entry = timers.get(id)
    if (!entry) return
    if (entry.timerId !== null) {
      globalThis.clearTimeout(entry.timerId)
    }
    timers.delete(id)
  }

  function scheduleTimer(id: number, delayMs: number) {
    const timerId = delayMs > 0 && Number.isFinite(delayMs)
      ? globalThis.setTimeout(() => dismiss(id), delayMs)
      : null
    timers.set(id, {
      timerId,
      remainingMs: delayMs,
      startedAt: Date.now(),
      paused: false,
    })
  }

  function dismiss(id: number) {
    clearTimer(id)
    notifications.value = notifications.value.filter((notification) => notification.id !== id)
  }

  function pause(id: number) {
    const entry = timers.get(id)
    if (!entry || entry.paused) return
    if (entry.timerId !== null) {
      globalThis.clearTimeout(entry.timerId)
      entry.timerId = null
    }
    const elapsed = Math.max(0, Date.now() - entry.startedAt)
    entry.remainingMs = Math.max(0, entry.remainingMs - elapsed)
    entry.paused = true
  }

  function resume(id: number) {
    const entry = timers.get(id)
    if (!entry || !entry.paused) return
    entry.paused = false
    entry.startedAt = Date.now()
    if (entry.remainingMs > 0 && Number.isFinite(entry.remainingMs)) {
      entry.timerId = globalThis.setTimeout(() => dismiss(id), entry.remainingMs)
    } else if (entry.remainingMs === 0) {
      dismiss(id)
    }
  }

  function push(msg: string, type: NotificationType = 'success', timeoutMs?: number) {
    const id = ++nextId
    const effectiveTimeout = timeoutMs ?? (type === 'error' ? DEFAULT_ERROR_TIMEOUT_MS : DEFAULT_SUCCESS_TIMEOUT_MS)
    notifications.value.push({ id, msg, type })
    while (notifications.value.length > MAX_NOTIFICATIONS) {
      const removed = notifications.value.shift()
      if (removed) clearTimer(removed.id)
    }
    scheduleTimer(id, effectiveTimeout)
    return id
  }

  function clear() {
    for (const notification of notifications.value) clearTimer(notification.id)
    notifications.value = []
  }

  return { notifications, push, dismiss, pause, resume, clear }
})
