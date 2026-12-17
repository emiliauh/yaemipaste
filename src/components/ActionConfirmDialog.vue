<script setup lang="ts">
import { ref } from 'vue'
import { useDialogFocusTrap } from '../lib/dialogFocus'

const props = defineProps<{
  title: string
  message: string
  detail?: string
  confirmLabel?: string
  acknowledgement?: string
  busy?: boolean
  danger?: boolean
}>()

const acknowledged = defineModel<boolean>('acknowledged', { default: false })
const emit = defineEmits<{ close: []; confirm: [] }>()

const dialogRef = ref<HTMLElement | null>(null)
const closeButtonRef = ref<HTMLButtonElement | null>(null)

useDialogFocusTrap({
  open: true,
  containerRef: dialogRef,
  busy: () => Boolean(props.busy),
  initialFocusRef: closeButtonRef,
  onClose: () => emit('close'),
})
</script>

<template>
  <Teleport to="body">
    <div class="modal-backdrop action-confirm-backdrop" @click.self="!busy && emit('close')">
      <div
        ref="dialogRef"
        class="modal action-confirm"
        role="dialog"
        aria-modal="true"
        aria-labelledby="action-confirm-title"
        aria-describedby="action-confirm-message"
      >
        <div class="action-confirm-icon" :class="{ danger }" aria-hidden="true">!</div>
        <div class="action-confirm-header">
          <h2 id="action-confirm-title">{{ title }}</h2>
          <button
            ref="closeButtonRef"
            type="button"
            class="btn-ghost action-confirm-close icon-close"
            :disabled="busy"
            aria-label="Close confirmation"
            @click="emit('close')"
          >
            ✕
          </button>
        </div>
        <p id="action-confirm-message" class="action-confirm-message">{{ message }}</p>
        <div v-if="detail" class="action-confirm-detail">{{ detail }}</div>
        <label class="action-confirm-ack">
          <input v-model="acknowledged" type="checkbox" :disabled="busy" />
          <span>{{ acknowledgement ?? 'I understand that this action cannot be undone.' }}</span>
        </label>
        <div class="action-confirm-actions">
          <button type="button" class="btn-ghost" :disabled="busy" @click="emit('close')">Cancel</button>
          <button
            type="button"
            :class="danger ? 'btn-danger-solid' : 'btn-primary'"
            :disabled="busy || !acknowledged"
            @click="emit('confirm')"
          >
            <span v-if="busy" class="action-confirm-busy">Working…</span>
            <span v-else>{{ confirmLabel ?? 'Confirm' }}</span>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.action-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 360;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: var(--modal-bg);
}
.action-confirm {
  position: relative;
  width: min(460px, calc(100vw - 24px));
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  padding: var(--space-5);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.action-confirm-icon {
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-bottom: var(--space-3);
  border: 1px solid var(--border2);
  border-radius: var(--radius-full);
  color: var(--text);
  background: var(--bg2);
  font-weight: 700;
}
.action-confirm-icon.danger {
  border-color: var(--error-border);
  color: var(--red);
  background: var(--danger-bg);
}
.action-confirm-header {
  padding-right: var(--space-6);
}
.action-confirm-header h2 {
  display: block;
  color: var(--text);
  font-size: var(--fs-h2);
  font-weight: 600;
  line-height: var(--lh-tight);
}
.action-confirm-close {
  position: absolute;
  top: 12px;
  right: 12px;
}
.action-confirm-message,
.action-confirm-detail {
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
}
.action-confirm-message {
  margin-top: var(--space-2);
}
.action-confirm-detail {
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.action-confirm-ack {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-4);
  color: var(--text2);
  font-size: var(--fs-sm);
  line-height: var(--lh-body);
  cursor: pointer;
}
.action-confirm-ack input {
  flex: 0 0 auto;
  margin-top: 2px;
}
.action-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-5);
}
.action-confirm-busy {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
@media (max-width: 600px) {
  .action-confirm {
    padding: var(--space-4);
  }
  .action-confirm-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
  }
  .action-confirm-actions button {
    width: 100%;
  }
}
</style>
