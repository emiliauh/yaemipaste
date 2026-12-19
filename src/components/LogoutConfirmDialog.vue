<script setup lang="ts">
import { ref } from 'vue'
import BaseModal from './BaseModal.vue'

const props = withDefaults(defineProps<{
  open: boolean
  appName: string
  title?: string
  message?: string
  confirmLabel?: string
}>(), {
  title: undefined,
  message: 'End your session on this device?',
  confirmLabel: 'Log out',
})

const emit = defineEmits<{ close: [], confirm: [] }>()

const cancelRef = ref<HTMLButtonElement | null>(null)
</script>

<template>
  <BaseModal
    :open="open"
    max-width="440px"
    :z-index="460"
    backdrop-class="confirm-backdrop"
    dialog-class="confirm-dialog"
    backdrop-test-id="account-logout-confirm"
    aria-labelledby="account-logout-title"
    aria-describedby="account-logout-message"
    :initial-focus-ref="cancelRef"
    @close="emit('close')"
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
  </BaseModal>
</template>

<style scoped>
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
  top: var(--space-4);
  right: var(--space-4);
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
