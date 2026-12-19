<script setup lang="ts">
import { shallowRef, watch } from 'vue'
import { useDialogFocusTrap } from '../lib/dialogFocus'

const props = withDefaults(defineProps<{
  open: boolean
  maxWidth?: string
  maxHeight?: string
  zIndex?: number
  busy?: boolean
  closeOnBackdrop?: boolean
  initialFocusRef?: HTMLElement | null
  ariaLabel?: string
  ariaLabelledby?: string
  ariaDescribedby?: string
  backdropClass?: string
  dialogClass?: string
  backdropTestId?: string
  dialogTestId?: string
}>(), {
  maxWidth: '480px',
  maxHeight: undefined,
  zIndex: 420,
  busy: false,
  closeOnBackdrop: true,
  initialFocusRef: null,
  ariaLabel: undefined,
  ariaLabelledby: undefined,
  ariaDescribedby: undefined,
  backdropClass: undefined,
  dialogClass: undefined,
  backdropTestId: undefined,
  dialogTestId: undefined,
})

const emit = defineEmits<{ close: [] }>()

const dialogRef = shallowRef<HTMLElement | null>(null)
const initialFocusTarget = shallowRef<HTMLElement | null>(props.initialFocusRef ?? null)

watch(
  () => props.initialFocusRef,
  (el) => {
    initialFocusTarget.value = el ?? null
  },
  { immediate: true, flush: 'sync' },
)

useDialogFocusTrap({
  open: () => props.open,
  containerRef: dialogRef,
  busy: () => Boolean(props.busy),
  initialFocusRef: initialFocusTarget,
  onClose: () => emit('close'),
})

function onBackdropClick() {
  if (props.busy || !props.closeOnBackdrop) return
  emit('close')
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="modal-backdrop base-modal-backdrop"
      :class="backdropClass"
      :style="{ zIndex: String(zIndex) }"
      :data-testid="backdropTestId"
      @click.self="onBackdropClick"
    >
      <div
        ref="dialogRef"
        class="modal base-modal-dialog"
        :class="dialogClass"
        :style="{ '--modal-max-width': maxWidth, '--modal-max-height': maxHeight }"
        role="dialog"
        aria-modal="true"
        :aria-label="ariaLabel"
        :aria-labelledby="ariaLabelledby"
        :aria-describedby="ariaDescribedby"
        :data-testid="dialogTestId"
      >
        <slot />
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.base-modal-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: var(--modal-bg);
  pointer-events: auto;
  animation: modal-backdrop-in var(--duration-fast) var(--ease-out) both;
}

.base-modal-dialog {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(var(--modal-max-width, 480px), calc(100vw - 24px));
  max-height: var(--modal-max-height, calc(100dvh - 24px));
  overflow-y: auto;
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  padding: var(--space-5);
  box-shadow: var(--shadow-lg), var(--card-inset);
  animation: modal-dialog-in var(--duration-base) var(--ease-out) both;
}

@media (max-width: 600px) {
  .base-modal-backdrop {
    padding: var(--space-3);
  }
  .base-modal-dialog {
    padding: var(--space-4);
    max-height: min(var(--modal-max-height, calc(100dvh - 20px)), calc(100dvh - 20px));
  }
}
</style>
