<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { defaultExpiryValue, expiryOptions, type ExpiryOption, type ExpiryValue } from '../lib/expiry'

const model = defineModel<ExpiryValue>({ required: true })

const uid = useId()
const listboxId = `expiry-listbox-${uid}`
const triggerId = `expiry-trigger-${uid}`

const menuRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const listboxRef = ref<HTMLElement | null>(null)

const open = ref(false)
const activeIndex = ref(0)
const alignRight = ref(false)
let openedAt = 0

const boundedOptions = computed<ExpiryOption[]>(() =>
  expiryOptions.filter((option) => !option.danger),
)
const foreverOption = computed<ExpiryOption | undefined>(() =>
  expiryOptions.find((option) => option.danger || option.value === 'never'),
)
const allOptions = computed<ExpiryOption[]>(() =>
  foreverOption.value ? [...boundedOptions.value, foreverOption.value] : boundedOptions.value,
)
const selected = computed<ExpiryOption>(
  () =>
    allOptions.value.find((option) => option.value === model.value)
    ?? allOptions.value.find((option) => option.value === defaultExpiryValue)
    ?? allOptions.value[0],
)
const isNeverSelected = computed(() => model.value === 'never')
const activeDescendantId = computed(() => (open.value ? optionId(activeIndex.value) : undefined))

function optionId(index: number): string {
  return `${listboxId}-opt-${index}`
}

function syncActiveToSelected() {
  const index = allOptions.value.findIndex((option) => option.value === model.value)
  activeIndex.value = index >= 0 ? index : 0
}

function scrollActiveIntoView() {
  void nextTick(() => {
    const el = document.getElementById(optionId(activeIndex.value))
    el?.scrollIntoView?.({ block: 'nearest' })
  })
}

function updateMenuAlignment() {
  const menu = menuRef.value
  const list = listboxRef.value
  if (!menu || !list) return
  const triggerRect = menu.getBoundingClientRect()
  const listWidth = list.offsetWidth || 216
  const viewportWidth = window.innerWidth
  const wouldOverflowRight = triggerRect.left + listWidth > viewportWidth - 8
  const wouldOverflowLeft = triggerRect.right - listWidth < 8
  if (wouldOverflowRight && !wouldOverflowLeft) {
    alignRight.value = true
  } else if (wouldOverflowLeft) {
    alignRight.value = false
  } else {
    alignRight.value = triggerRect.left > viewportWidth / 2
  }
}

async function openMenu(initialIndex?: number) {
  if (!allOptions.value.length) return
  if (typeof initialIndex === 'number') {
    activeIndex.value = Math.max(0, Math.min(allOptions.value.length - 1, initialIndex))
  } else {
    syncActiveToSelected()
  }
  open.value = true
  openedAt = performance.now()
  await nextTick()
  updateMenuAlignment()
  scrollActiveIntoView()
}

function close(restoreFocus = false) {
  if (!open.value) return
  open.value = false
  if (restoreFocus) {
    void nextTick(() => {
      triggerRef.value?.focus()
    })
  }
}

function toggleMenu() {
  if (open.value) {
    close(false)
  } else {
    void openMenu()
  }
}

function choose(value: ExpiryValue, restoreFocus = false) {
  model.value = value
  close(restoreFocus)
}

function onKeydown(event: KeyboardEvent) {
  const total = allOptions.value.length
  if (!total) return

  if (!open.value) {
    if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      void openMenu()
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      void openMenu(total - 1)
    }
    return
  }

  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close(true)
    return
  }
  if (event.key === 'Tab') {
    close(false)
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value + 1) % total
    scrollActiveIntoView()
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = (activeIndex.value - 1 + total) % total
    scrollActiveIntoView()
    return
  }
  if (event.key === 'Home') {
    event.preventDefault()
    activeIndex.value = 0
    scrollActiveIntoView()
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    activeIndex.value = total - 1
    scrollActiveIntoView()
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const option = allOptions.value[activeIndex.value]
    if (option) choose(option.value, true)
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  if (!open.value) return
  const target = event.target as Node | null
  if (menuRef.value && target && !menuRef.value.contains(target)) {
    close(false)
  }
}

function onUserScroll(event: Event) {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && menuRef.value?.contains(target)) return
  if (performance.now() - openedAt < 300) return
  close(false)
}

function onViewportResize() {
  if (open.value) updateMenuAlignment()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') {
    close(false)
  }
}

defineExpose({
  collapse: () => close(false),
})

watch(model, syncActiveToSelected, { immediate: true })

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', onViewportResize)
  window.addEventListener('wheel', onUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', onUserScroll, { passive: true, capture: true })
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('resize', onViewportResize)
  window.removeEventListener('wheel', onUserScroll, { capture: true })
  window.removeEventListener('touchmove', onUserScroll, { capture: true })
})
</script>

<template>
  <div ref="menuRef" class="expiry-menu" :class="{ open, 'is-never': isNeverSelected }" data-testid="expiry-menu">
    <button
      :id="triggerId"
      ref="triggerRef"
      class="expiry-trigger"
      type="button"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-controls="listboxId"
      :aria-activedescendant="activeDescendantId"
      :aria-label="`Retention: ${selected.label}`"
      data-testid="expiry-trigger"
      @click="toggleMenu"
      @keydown="onKeydown"
    >
      <svg class="expiry-clock-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <polyline points="12 7 12 12 15.5 14" />
      </svg>
      <span v-if="isNeverSelected" class="expiry-never-dot" aria-hidden="true" />
      <span class="expiry-value">{{ selected.label }}</span>
      <svg class="expiry-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="6 9 12 15 18 9" />
      </svg>
    </button>

    <Transition name="dropdown-fade">
      <div
        v-if="open"
        :id="listboxId"
        ref="listboxRef"
        class="expiry-options"
        :class="{ 'align-right': alignRight }"
        role="listbox"
        aria-label="Retention"
        :aria-activedescendant="activeDescendantId"
        data-testid="expiry-options"
        @keydown="onKeydown"
      >
        <button
          v-for="(option, index) in boundedOptions"
          :id="optionId(index)"
          :key="option.value"
          type="button"
          role="option"
          tabindex="-1"
          class="expiry-option"
          :class="{ active: option.value === model, focused: index === activeIndex }"
          :aria-selected="option.value === model"
          :data-testid="`expiry-option-${option.value}`"
          @mouseenter="activeIndex = index"
          @focus="activeIndex = index"
          @click="choose(option.value, true)"
        >
          <span class="expiry-option-label">{{ option.label }}</span>
          <svg v-if="option.value === model" class="expiry-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </button>

        <div v-if="foreverOption" class="expiry-divider" role="separator" aria-hidden="true" />

        <button
          v-if="foreverOption"
          :id="optionId(boundedOptions.length)"
          type="button"
          role="option"
          tabindex="-1"
          class="expiry-option is-forever"
          :class="{ active: foreverOption.value === model, focused: boundedOptions.length === activeIndex }"
          :aria-selected="foreverOption.value === model"
          data-testid="expiry-option-never"
          @mouseenter="activeIndex = boundedOptions.length"
          @focus="activeIndex = boundedOptions.length"
          @click="choose(foreverOption.value, true)"
        >
          <span class="expiry-option-copy">
            <span class="expiry-option-label">{{ foreverOption.label }}</span>
            <span class="expiry-option-sub">No auto-delete</span>
          </span>
          <svg v-if="foreverOption.value === model" class="expiry-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
        </button>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.expiry-menu {
  position: relative;
  display: inline-flex;
  align-items: center;
  z-index: 40;
}

.expiry-trigger {
  height: 36px;
  min-height: 36px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 0 10px 0 11px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--text);
  font-size: var(--fs-sm);
  font-weight: 500;
  line-height: 1;
  transition:
    border-color var(--duration-fast) var(--ease-out),
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}

.expiry-trigger:hover,
.expiry-menu.open .expiry-trigger {
  border-color: var(--input-border);
  background: var(--surface2);
}

.expiry-menu.is-never .expiry-trigger {
  border-color: color-mix(in srgb, var(--amber) 45%, var(--border2));
}

.expiry-clock-icon {
  flex: none;
  color: var(--text2);
}

.expiry-menu.is-never .expiry-clock-icon {
  color: var(--amber);
}

.expiry-never-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--amber);
}

.expiry-value {
  white-space: nowrap;
}

.expiry-chevron {
  flex: none;
  color: var(--text3);
  margin-left: 2px;
  transition: transform var(--duration-fast) var(--ease-out), color var(--duration-fast) var(--ease-out);
}

.expiry-menu.open .expiry-chevron {
  transform: rotate(180deg);
  color: var(--text2);
}

.expiry-options {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: auto;
  z-index: 80;
  min-width: max(100%, 212px);
  max-width: calc(100vw - 24px);
  max-height: min(320px, calc(100dvh - 24px));
  overflow-y: auto;
  padding: 5px;
  display: grid;
  gap: 2px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-md), var(--card-inset);
}

.expiry-options.align-right {
  left: auto;
  right: 0;
}

.expiry-option {
  width: 100%;
  min-height: 34px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  font-size: var(--fs-sm);
  font-weight: 500;
  text-align: left;
  transition:
    background var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out),
    border-color var(--duration-fast) var(--ease-out);
}

.expiry-option:hover,
.expiry-option.focused {
  background: var(--surface2);
  color: var(--text);
}

.expiry-option.active {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 42%, var(--border));
  color: var(--text);
  font-weight: 600;
}

.expiry-check {
  flex: none;
  color: var(--accent);
}

.expiry-divider {
  height: 1px;
  background: var(--border);
  margin: 4px 2px;
}

.expiry-option.is-forever {
  min-height: 44px;
  color: var(--amber);
  background: color-mix(in srgb, var(--amber-bg) 35%, transparent);
}

.expiry-option.is-forever:hover,
.expiry-option.is-forever.focused {
  background: var(--amber-bg);
  color: var(--amber);
}

.expiry-option.is-forever.active {
  background: var(--amber-bg);
  border-color: var(--amber-border);
  color: var(--amber);
}

.expiry-option.is-forever .expiry-check {
  color: var(--amber);
}

.expiry-option-copy {
  display: grid;
  gap: 1px;
  min-width: 0;
}

.expiry-option-label {
  line-height: 1.25;
}

.expiry-option-sub {
  font-size: var(--fs-xs);
  font-weight: 400;
  color: var(--text2);
  line-height: 1.2;
}

@media (max-width: 640px) {
  .expiry-trigger {
    height: auto;
    min-height: 40px;
    padding: 0 12px;
  }

  .expiry-option {
    min-height: 40px;
  }

  .expiry-option.is-forever {
    min-height: 48px;
  }
}
</style>
