<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'

export interface SelectOption {
  value: string
  label: string
  hint?: string
  disabled?: boolean
}

const props = defineProps<{
  modelValue: string
  options: SelectOption[]
  label: string
  disabled?: boolean
  variant?: 'stacked' | 'field'
}>()

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()

const uid = useId()
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const menuRef = ref<HTMLElement | null>(null)
const open = ref(false)
const activeIndex = ref(0)
const menuStyle = ref<Record<string, string>>({})
const typeahead = ref('')
let typeaheadTimer: number | undefined
let openedAt = 0

const selected = computed(() => props.options.find((option) => option.value === props.modelValue) ?? props.options[0])
const enabledIndexes = computed(() => props.options.map((option, index) => option.disabled ? -1 : index).filter((index) => index >= 0))
const listboxId = `custom-select-${uid}`
const labelId = `custom-select-label-${uid}`
const valueId = `custom-select-value-${uid}`
const activeDescendantId = computed(() => (open.value ? `${listboxId}-opt-${activeIndex.value}` : undefined))

function optionId(index: number) {
  return `${listboxId}-opt-${index}`
}

function firstEnabled() {
  return enabledIndexes.value[0] ?? 0
}

function nextEnabled(index: number, direction: 1 | -1) {
  const indexes = enabledIndexes.value
  if (!indexes.length) return index
  const current = indexes.indexOf(index)
  if (current < 0) return indexes[0]
  return indexes[(current + direction + indexes.length) % indexes.length]
}

function scrollActiveOptionIntoView() {
  void nextTick(() => {
    const el = document.getElementById(optionId(activeIndex.value))
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function syncActive() {
  const selectedIndex = props.options.findIndex((option) => option.value === props.modelValue && !option.disabled)
  activeIndex.value = selectedIndex >= 0 ? selectedIndex : firstEnabled()
}

function positionMenu() {
  const trigger = triggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const viewportPadding = 8
  const width = Math.min(Math.max(rect.width, 220), window.innerWidth - viewportPadding * 2)
  const left = Math.min(Math.max(viewportPadding, rect.left), window.innerWidth - width - viewportPadding)
  const estimatedHeight = Math.min(320, Math.max(56, props.options.length * 44 + 16))
  const openUp = rect.bottom + estimatedHeight > window.innerHeight - viewportPadding && rect.top > estimatedHeight
  menuStyle.value = {
    position: 'fixed',
    left: `${left}px`,
    top: `${openUp ? Math.max(viewportPadding, rect.top - estimatedHeight - 6) : rect.bottom + 6}px`,
    width: `${width}px`,
  }
}

async function openMenu() {
  if (props.disabled || !props.options.length) return
  syncActive()
  open.value = true
  openedAt = performance.now()
  await nextTick()
  positionMenu()
  scrollActiveOptionIntoView()
}

function close(returnFocus = false) {
  open.value = false
  if (returnFocus) nextTick(() => triggerRef.value?.focus())
}

function choose(option: SelectOption) {
  if (option.disabled) return
  emit('update:modelValue', option.value)
  close(true)
}

function onKeydown(event: KeyboardEvent) {
  if (props.disabled) return
  if (!open.value) {
    if (['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault()
      void openMenu()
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
    close()
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    activeIndex.value = nextEnabled(activeIndex.value, 1)
    scrollActiveOptionIntoView()
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    activeIndex.value = nextEnabled(activeIndex.value, -1)
    scrollActiveOptionIntoView()
    return
  }
  if (event.key === 'Home') {
    event.preventDefault()
    activeIndex.value = firstEnabled()
    scrollActiveOptionIntoView()
    return
  }
  if (event.key === 'End') {
    event.preventDefault()
    activeIndex.value = enabledIndexes.value.at(-1) ?? activeIndex.value
    scrollActiveOptionIntoView()
    return
  }
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    const option = props.options[activeIndex.value]
    if (option) choose(option)
    return
  }
  if (event.key.length === 1 && /\S/.test(event.key)) {
    typeahead.value += event.key.toLowerCase()
    window.clearTimeout(typeaheadTimer)
    typeaheadTimer = window.setTimeout(() => { typeahead.value = '' }, 500)
    const match = props.options.findIndex((option) => !option.disabled && option.label.toLowerCase().startsWith(typeahead.value))
    if (match >= 0) {
      activeIndex.value = match
      scrollActiveOptionIntoView()
    }
  }
}

function onDocumentPointerDown(event: PointerEvent) {
  const target = event.target as Node | null
  if (open.value && rootRef.value && !rootRef.value.contains(target) && menuRef.value && !menuRef.value.contains(target)) close()
}

function onViewportChange() { if (open.value) positionMenu() }
function onUserScroll(event: Event) {
  if (!open.value) return
  const target = event.target as Node | null
  if (target && menuRef.value?.contains(target)) return
  if (performance.now() - openedAt >= 300) close()
}
function onVisibilityChange() { if (document.visibilityState === 'hidden') close() }

watch(() => props.modelValue, syncActive)
onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('resize', onViewportChange)
  window.addEventListener('wheel', onUserScroll, { passive: true, capture: true })
  window.addEventListener('touchmove', onUserScroll, { passive: true, capture: true })
})
onUnmounted(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('wheel', onUserScroll, { capture: true })
  window.removeEventListener('touchmove', onUserScroll, { capture: true })
  window.clearTimeout(typeaheadTimer)
})
</script>

<template>
  <div ref="rootRef" class="custom-select" :class="{ open, disabled, 'variant-field': variant === 'field' }">
    <button
      ref="triggerRef"
      class="custom-select-trigger"
      type="button"
      :disabled="disabled"
      :aria-labelledby="`${labelId} ${valueId}`"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-controls="listboxId"
      :aria-activedescendant="activeDescendantId"
      @click="open ? close() : void openMenu()"
      @keydown="onKeydown"
    >
      <span class="select-copy">
        <span :id="labelId" :class="variant === 'field' ? 'sr-only' : 'select-label'">{{ label }}</span>
        <span :id="valueId" class="select-value">{{ selected?.label ?? 'Select' }}</span>
      </span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button>
    <Teleport to="body">
      <Transition name="dropdown-fade">
        <div
          v-if="open"
          ref="menuRef"
          :id="listboxId"
          class="custom-select-menu"
          role="listbox"
          tabindex="-1"
          :aria-label="label"
          :aria-activedescendant="activeDescendantId"
          :style="menuStyle"
          @keydown="onKeydown"
        >
          <button
            v-for="(option, index) in options"
            :id="optionId(index)"
            :key="option.value"
            type="button"
            role="option"
            tabindex="-1"
            :disabled="option.disabled"
            :aria-selected="option.value === modelValue"
            :class="{ active: option.value === modelValue, focused: index === activeIndex }"
            @mouseenter="activeIndex = index"
            @click="choose(option)"
          >
            <span><strong>{{ option.label }}</strong><small v-if="option.hint">{{ option.hint }}</small></span>
            <span v-if="option.value === modelValue" class="select-check" aria-hidden="true">✓</span>
          </button>
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<style scoped>
.custom-select { position: relative; min-width: 190px; }
.custom-select.variant-field { min-width: 0; width: 100%; }
.custom-select-trigger {
  width: 100%;
  min-height: 44px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 12px;
  border: 1px solid var(--input-border);
  border-radius: var(--radius-sm);
  background: var(--bg1);
  color: var(--text);
  text-align: left;
}
.custom-select.variant-field .custom-select-trigger {
  height: 40px;
  min-height: 40px;
  padding: 0 12px;
  background: var(--bg);
  box-sizing: border-box;
}
.custom-select-trigger:hover, .custom-select.open .custom-select-trigger {
  border-color: var(--accent);
  background: var(--surface2);
}
.select-copy { min-width: 0; display: grid; gap: 3px; }
.custom-select.variant-field .select-copy { display: block; }
.select-label { color: var(--text2); font-size: 11px; line-height: 1; }
.select-value { overflow: hidden; color: var(--text); font-size: 13px; font-weight: 600; line-height: 1.2; text-overflow: ellipsis; white-space: nowrap; }
.custom-select.variant-field .select-value { display: block; font-size: var(--fs-body); font-weight: 500; line-height: 1.25; }
.custom-select svg { width: 15px; height: 15px; flex: none; fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; stroke-width: 2; color: var(--text2); transition: transform .15s ease; }
.custom-select.open > .custom-select-trigger svg { transform: rotate(180deg); }
.custom-select-menu {
  z-index: 1000;
  display: grid;
  gap: 3px;
  max-height: min(320px, calc(100dvh - 16px));
  overflow-y: auto;
  padding: 5px;
  border: 1px solid var(--border2);
  border-radius: var(--radius-md);
  background: var(--bg1);
  box-shadow: var(--shadow-md);
}
.custom-select-menu button {
  min-height: 40px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text2);
  text-align: left;
}
.custom-select-menu button.focused, .custom-select-menu button:hover {
  background: var(--surface2);
  color: var(--text);
}
.custom-select-menu button.active {
  border-color: color-mix(in srgb, var(--accent) 45%, var(--border));
  background: var(--accent-soft);
  color: var(--text);
}
.custom-select-menu button:disabled { opacity: .45; cursor: not-allowed; }
.custom-select-menu strong, .custom-select-menu small { display: block; }
.custom-select-menu strong { font-size: 13px; font-weight: 600; }
.custom-select-menu small { margin-top: 2px; color: var(--text2); font-size: 11px; }
.select-check { color: var(--accent); font-size: 14px; font-weight: 700; }
@media (max-width: 600px) { .custom-select { width: 100%; } .custom-select-menu { max-height: min(360px, calc(100dvh - 24px)); } }
</style>
