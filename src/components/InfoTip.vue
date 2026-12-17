<script lang="ts">
let nextInfoTipId = 0
</script>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    text: string
    label?: string
    testId?: string
  }>(),
  {
    label: 'More info',
    testId: undefined,
  },
)

const tipId = `info-tip-${++nextInfoTipId}`
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const hovered = ref(false)
const focused = ref(false)
const pinned = ref(false)
const alignClass = ref<'align-center' | 'align-left' | 'align-right'>('align-center')

let closeTimer: number | null = null

const open = computed(() => hovered.value || focused.value || pinned.value)

function cancelCloseTimer() {
  if (closeTimer !== null) {
    window.clearTimeout(closeTimer)
    closeTimer = null
  }
}

function updateAlignment() {
  const trigger = triggerRef.value
  if (!trigger || typeof window === 'undefined') return
  const rect = trigger.getBoundingClientRect()
  const margin = 136
  if (rect.left < margin) {
    alignClass.value = 'align-left'
  } else if (window.innerWidth - rect.right < margin) {
    alignClass.value = 'align-right'
  } else {
    alignClass.value = 'align-center'
  }
}

function onEnter() {
  cancelCloseTimer()
  hovered.value = true
}

function onLeave() {
  cancelCloseTimer()
  closeTimer = window.setTimeout(() => {
    hovered.value = false
  }, 90)
}

function onFocus() {
  focused.value = true
}

function onBlur() {
  focused.value = false
}

function toggle() {
  if (pinned.value) {
    close()
    return
  }
  pinned.value = true
}

function close() {
  cancelCloseTimer()
  pinned.value = false
  hovered.value = false
  focused.value = false
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!open.value) return
  const target = event.target as Node | null
  if (rootRef.value && target && !rootRef.value.contains(target)) {
    close()
  }
}

watch(open, async (isOpen) => {
  if (isOpen) {
    await nextTick()
    updateAlignment()
  }
})

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
})

onBeforeUnmount(() => {
  cancelCloseTimer()
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})
</script>

<template>
  <span ref="rootRef" class="info-tip">
    <button
      ref="triggerRef"
      type="button"
      class="info-tip-trigger"
      :aria-label="label"
      :aria-expanded="open ? 'true' : 'false'"
      :aria-describedby="open ? tipId : undefined"
      :data-testid="testId"
      @click.stop.prevent="toggle"
      @mouseenter="onEnter"
      @mouseleave="onLeave"
      @focus="onFocus"
      @blur="onBlur"
      @keydown.esc.stop.prevent="close"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 16v-4" />
        <path d="M12 8h.01" />
      </svg>
    </button>
    <span
      v-if="open"
      :id="tipId"
      role="tooltip"
      class="info-tip-popover"
      :class="alignClass"
      @mouseenter="cancelCloseTimer"
      @mouseleave="onLeave"
    >
      {{ text }}
    </span>
  </span>
</template>

<style scoped>
.info-tip {
  position: relative;
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
}
.info-tip-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  min-width: 20px;
  min-height: 20px;
  padding: 0;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: var(--text3);
  cursor: pointer;
  line-height: 1;
}
.info-tip-trigger:hover,
.info-tip-trigger:focus-visible,
.info-tip-trigger[aria-expanded="true"] {
  color: var(--text);
  background: var(--surface2);
}
.info-tip-popover {
  position: absolute;
  bottom: calc(100% + 6px);
  z-index: 260;
  width: max-content;
  max-width: min(240px, calc(100vw - 32px));
  padding: 6px 10px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--text);
  font-size: var(--fs-xs);
  font-weight: 400;
  line-height: 1.45;
  white-space: normal;
  text-align: left;
  box-shadow: var(--shadow-md);
  pointer-events: auto;
}
.info-tip-popover.align-center {
  left: 50%;
  transform: translateX(-50%);
}
.info-tip-popover.align-left {
  left: 0;
}
.info-tip-popover.align-right {
  right: 0;
}
</style>
