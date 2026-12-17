<script setup lang="ts">
import sharexLogoUrl from '../assets/sharex-logo-white-transparent.png'

withDefaults(defineProps<{
  compact?: boolean
  label?: string
}>(), {
  compact: false,
  label: 'Uploaded with ShareX',
})
</script>

<template>
  <span
    class="upload-sharex-badge"
    :class="{ compact }"
    :title="label"
    :aria-label="label"
  >
    <img :src="sharexLogoUrl" class="sharex-icon" alt="" aria-hidden="true" />
    <span v-if="!compact" class="sharex-badge-text">ShareX</span>
  </span>
</template>

<style scoped>
.upload-sharex-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 22px;
  padding: 2px 7px;
  border: 1px solid var(--border);
  border-radius: var(--radius-full);
  background: var(--bg2);
  color: var(--text2);
  font-size: var(--fs-xs);
  font-weight: 500;
  line-height: 1.2;
  text-transform: none;
  white-space: nowrap;
}
.upload-sharex-badge.compact {
  padding: 0;
  border: 0;
  background: transparent;
  min-height: 0;
}
.upload-sharex-badge img {
  width: 14px;
  height: 14px;
  display: block;
  object-fit: contain;
}
.sharex-badge-text {
  text-transform: none;
}
</style>
