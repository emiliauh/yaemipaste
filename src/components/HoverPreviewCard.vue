<script setup lang="ts">
import type { HoverPreviewState } from '../composables/useHoverMediaPreview'
import { formatMediaTime } from '../lib/mediaPreview'

defineProps<{
  preview: HoverPreviewState<any> | null
  frameViewportStyle: Record<string, string>
  activeTimeLabel: string
  cardClass?: string
}>()

const emit = defineEmits<{
  'video-metadata': [video: HTMLVideoElement]
}>()

function onLoadedMetadata(event: Event) {
  const target = event.currentTarget
  if (target instanceof HTMLVideoElement) {
    emit('video-metadata', target)
  }
}
</script>

<template>
  <div
    v-if="preview"
    :class="['hover-preview', cardClass]"
    :data-hover-mode="preview.mode"
    :data-frame-index="preview.frameIndex"
    :data-frame-count="preview.frameCount"
    :data-storyboard-loading="preview.loadingStoryboard ? 'true' : undefined"
    :style="{ left: `${preview.x}px`, top: `${preview.y}px` }"
  >
    <div class="hover-stage">
      <div v-if="preview.mode === 'loading'" class="hover-loading">
        <span class="loading-spinner" aria-hidden="true"></span>
        <span>{{ preview.loadingLabel || 'Loading preview…' }}</span>
      </div>
      <div
        v-else-if="preview.mode === 'storyboard'"
        class="hover-storyboard-viewport"
        :style="frameViewportStyle"
      >
        <img
          class="hover-storyboard-sprite"
          :src="preview.url"
          :alt="preview.name"
          :style="{
            width: `${preview.frameCount * 100}%`,
            transform: `translate3d(-${(preview.frameIndex / preview.frameCount) * 100}%, 0, 0)`,
          }"
        />
      </div>
      <img
        v-else-if="preview.mode === 'image'"
        class="hover-single-media"
        :src="preview.url"
        :alt="preview.name"
      />
      <video
        v-else
        class="hover-single-media"
        :src="preview.url"
        muted
        playsinline
        preload="metadata"
        @loadedmetadata="onLoadedMetadata"
      />
      <span
        v-if="preview.loadingStoryboard"
        class="hover-storyboard-shimmer"
        aria-hidden="true"
      ></span>
      <div
        v-if="preview.mode !== 'loading' && preview.frameCount > 1"
        class="hover-progress-overlay"
        aria-hidden="true"
      >
        <span v-if="activeTimeLabel" class="hover-time-badge">{{ activeTimeLabel }}</span>
        <div class="hover-progress-track">
          <span
            v-for="idx in preview.frameCount"
            :key="idx"
            class="hover-progress-segment"
            :class="{
              active: idx - 1 === preview.frameIndex,
              passed: idx - 1 < preview.frameIndex,
            }"
          ></span>
        </div>
      </div>
    </div>
    <div class="hover-footer">
      <div class="hover-name">{{ preview.name }}</div>
      <div class="hover-meta">
        <span>{{ preview.sizeLabel }}</span>
        <template v-if="preview.duration != null">
          <span aria-hidden="true">·</span>
          <span>{{ formatMediaTime(preview.duration) }}</span>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hover-preview {
  position: fixed;
  z-index: 300;
  width: 264px;
  max-width: calc(100vw - 24px);
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  padding: 7px;
  pointer-events: none;
  box-shadow: var(--shadow-lg);
}

.hover-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 248px;
  height: 148px;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.hover-single-media {
  display: block;
  width: 100%;
  height: 100%;
  max-width: 100%;
  max-height: 148px;
  object-fit: contain;
}

.hover-storyboard-viewport {
  position: relative;
  overflow: hidden;
  border-radius: calc(var(--radius-sm) - 2px);
  background: var(--bg);
}

.hover-storyboard-sprite {
  display: block;
  height: 100%;
  max-width: none;
  object-fit: fill;
  will-change: transform;
}

.hover-progress-overlay {
  position: absolute;
  right: 6px;
  bottom: 6px;
  left: 6px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  pointer-events: none;
}

.hover-time-badge {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: rgba(15, 13, 12, 0.78);
  color: #f5f2ed;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
}

.hover-progress-track {
  display: flex;
  width: 100%;
  gap: 3px;
}

.hover-progress-segment {
  flex: 1 1 0;
  height: 3px;
  border-radius: var(--radius-full);
  background: rgba(255, 255, 255, 0.28);
  transition: background 120ms var(--ease-out);
}

.hover-progress-segment.passed {
  background: rgba(255, 255, 255, 0.65);
}

.hover-progress-segment.active {
  background: var(--accent);
}

.hover-loading {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  width: 100%;
  height: 100%;
  color: var(--text2);
  font-size: var(--fs-xs);
}

.loading-spinner {
  width: 12px;
  height: 12px;
  border-radius: var(--radius-full);
  border: 2px solid var(--border2);
  border-top-color: var(--text2);
  animation: spin 0.8s linear infinite;
}

.hover-storyboard-shimmer {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 2px;
  background: linear-gradient(90deg, transparent, var(--accent), transparent);
  background-size: 60% 100%;
  background-repeat: no-repeat;
  animation: hover-shimmer-slide 1.1s var(--ease-out) infinite;
  pointer-events: none;
}

@keyframes hover-shimmer-slide {
  from { background-position: -60% 0; }
  to { background-position: 160% 0; }
}

.hover-footer {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: 7px;
  padding: 0 2px 1px;
}

.hover-name {
  min-width: 0;
  flex: 1 1 auto;
  overflow: hidden;
  color: var(--text);
  font-size: var(--fs-xs);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hover-meta {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text3);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

@media (hover: none) and (any-hover: none) {
  .hover-preview {
    display: none;
  }
}
</style>
