<script setup lang="ts">
export type StatusVariant = 'enabled' | 'disabled' | 'warning' | 'error' | 'neutral'

defineProps<{
  variant: StatusVariant
  label: string
  title?: string
}>()
</script>

<template>
  <span class="status-label-inline" :class="`is-${variant}`" :title="title || undefined">{{ label }}</span>
</template>

<style scoped>
.status-label-inline {
  display: inline-block;
  width: fit-content;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  font-size: var(--fs-xs);
  line-height: 1.3;
  white-space: nowrap;
}
.status-label-inline.is-enabled {
  color: var(--text);
  font-weight: 600;
}
.status-label-inline.is-disabled {
  color: var(--text3);
  font-weight: 500;
}
.status-label-inline.is-warning {
  color: var(--amber);
  font-weight: 600;
}
.status-label-inline.is-error {
  color: var(--red);
  font-weight: 600;
}
.status-label-inline.is-neutral {
  color: var(--text2);
  font-weight: 500;
}
</style>
