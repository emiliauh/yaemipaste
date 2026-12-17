<script setup lang="ts">
import { ref } from 'vue'
import { useDialogFocusTrap } from '../lib/dialogFocus'

const props = withDefaults(defineProps<{
  open: boolean
  appName: string
  title?: string
  message?: string
  confirmLabel?: string
}>(), {
  title: undefined,
  message: 'You\'ll need to sign in again to upload files and manage your account.',
  confirmLabel: 'Log out',
})

const emit = defineEmits<{ close: [], confirm: [] }>()

const dialogRef = ref<HTMLElement | null>(null)
const cancelRef = ref<HTMLButtonElement | null>(null)

useDialogFocusTrap({
  open: () => props.open,
  containerRef: dialogRef,
  initialFocusRef: cancelRef,
  onClose: () => emit('close'),
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop confirm-backdrop" data-testid="account-logout-confirm" @click.self="emit('close')">
      <div
        ref="dialogRef"
        class="modal confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-logout-title"
        aria-describedby="account-logout-message"
      >
        <div class="confirm-icon" aria-hidden="true">!</div>
        <div class="confirm-header">
          <h2 id="account-logout-title">{{ title ?? `Log out of ${appName}?` }}</h2>
          <button class="btn-ghost confirm-close icon-close" type="button" aria-label="Close confirmation" @click="emit('close')">✕</button>
        </div>
        <p id="account-logout-message" class="confirm-message">{{ message }}</p>
        <div class="confirm-actions">
          <button ref="cancelRef" class="btn-ghost" type="button" data-testid="account-logout-confirm-cancel" @click="emit('close')">Cancel</button>
          <button class="btn-danger-solid" type="button" data-testid="account-logout-confirm-submit" @click="emit('confirm')">{{ confirmLabel }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 360;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: var(--modal-bg);
}
.confirm-dialog {
  position: relative;
  width: min(440px, calc(100vw - 24px));
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  padding: var(--space-5);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.confirm-icon {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: var(--space-3);
  border: 1px solid var(--error-border);
  border-radius: var(--radius-full);
  color: var(--red);
  background: var(--danger-bg);
  font-weight: 700;
}
.confirm-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding-right: var(--space-6);
}
.confirm-header h2 {
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 600;
  line-height: var(--lh-tight);
}
.confirm-close {
  position: absolute;
  top: 12px;
  right: 12px;
}
.confirm-message {
  margin-top: var(--space-2);
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
</style>
