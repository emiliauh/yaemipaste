<script setup lang="ts">
export type StatusVariant = 'enabled' | 'disabled' | 'warning' | 'error' | 'neutral'

defineProps<{
  variant: StatusVariant
  label: string
  title?: string
}>()
</script>

<template>
  <span class="status-badge" :class="`is-${variant}`" :title="title || undefined">
    <span class="status-glyph" aria-hidden="true">
      <svg v-if="variant === 'enabled'" viewBox="0 0 12 12">
        <circle cx="6" cy="6" r="3.5" fill="currentColor" />
      </svg>
      <svg v-else-if="variant === 'disabled'" viewBox="0 0 12 12">
        <rect x="3" y="2.5" width="2" height="7" rx="0.8" fill="currentColor" />
        <rect x="7" y="2.5" width="2" height="7" rx="0.8" fill="currentColor" />
      </svg>
      <svg v-else-if="variant === 'warning'" viewBox="0 0 12 12">
        <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="1.4" />
        <path d="M6 3.8v2.5l1.6 1" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
      </svg>
      <svg v-else-if="variant === 'error'" viewBox="0 0 12 12">
        <path d="M3.2 3.2 8.8 8.8M8.8 3.2 3.2 8.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
      <svg v-else viewBox="0 0 12 12">
        <path d="M3 6h6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
    </span>
    <span class="status-label">{{ label }}</span>
  </span>
</template>

<style scoped>
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 22px;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border2);
  background: var(--bg2);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
}
.status-glyph {
  width: 11px;
  height: 11px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.status-glyph svg {
  width: 11px;
  height: 11px;
  display: block;
}
.status-badge.is-enabled {
  color: var(--green);
  background: var(--green-bg);
  border-color: var(--green-border);
}
.status-badge.is-disabled {
  color: var(--text2);
  background: var(--surface2);
  border-color: var(--input-border);
}
.status-badge.is-warning {
  color: var(--amber);
  background: var(--amber-bg);
  border-color: var(--amber-border);
}
.status-badge.is-error {
  color: var(--red);
  background: var(--danger-bg);
  border-color: var(--error-border);
}
.status-badge.is-neutral {
  color: var(--text2);
  background: var(--bg2);
  border-color: var(--border2);
}
</style>
