<script setup lang="ts">
import { computed } from 'vue'
import { avatarGlyph, type AvatarPrefs } from '../lib/avatar'

const props = withDefaults(defineProps<{
  name: string
  prefs: AvatarPrefs
  /** sm = round tile for sidebars, lg = rounded square for profile cards. */
  size?: 'sm' | 'lg'
}>(), {
  size: 'sm',
})

const showImage = computed(() => !!props.prefs.image)

function swatchLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, '')
  const full = /^[0-9a-f]{3}$/i.test(clean)
    ? clean.split('').map((c) => c + c).join('')
    : clean
  if (!/^[0-9a-f]{6}$/i.test(full)) return 0
  const channels = [0, 2, 4].map((offset) => {
    const v = parseInt(full.slice(offset, offset + 2), 16) / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]
}

const glyphColor = computed(() => (swatchLuminance(props.prefs.color) > 0.18 ? '#19130a' : '#ffffff'))
</script>

<template>
  <span class="avatar-tile" :class="size" :style="{ background: prefs.color, color: glyphColor }" aria-hidden="true">
    <img v-if="showImage" :src="prefs.image ?? undefined" alt="" />
    <span v-else class="avatar-glyph">{{ avatarGlyph(name) }}</span>
  </span>
</template>

<style scoped>
.avatar-tile {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 1 / 1;
  overflow: hidden;
  flex: none;
  flex-shrink: 0;
  color: #ffffff;
  user-select: none;
}
.avatar-tile.sm {
  width: 28px;
  height: 28px;
  min-width: 0;
  min-height: 0;
  border-radius: 9999px;
}
.avatar-tile.lg {
  width: 64px;
  height: 64px;
  min-width: 64px;
  min-height: 64px;
  border-radius: var(--radius-md);
}
.avatar-glyph {
  font-weight: 650;
  letter-spacing: 0.02em;
  line-height: 1;
}
.avatar-tile.sm .avatar-glyph {
  font-size: 11px;
}
.avatar-tile.lg .avatar-glyph {
  font-size: 22px;
}
.avatar-tile img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  border-radius: inherit;
  display: block;
}
</style>
