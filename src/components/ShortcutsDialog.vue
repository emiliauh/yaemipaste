<script setup lang="ts">
import { ref } from 'vue'
import { useDialogFocusTrap } from '../lib/dialogFocus'
import { formatShortcut } from '../lib/shortcuts'

const props = defineProps<{
  open: boolean
  showHistory?: boolean
  showAdmin?: boolean
}>()

const emit = defineEmits<{ close: [] }>()
const dialogRef = ref<HTMLElement | null>(null)
const closeButtonRef = ref<HTMLButtonElement | null>(null)

useDialogFocusTrap({
  open: () => props.open,
  containerRef: dialogRef,
  initialFocusRef: closeButtonRef,
  onClose: () => emit('close'),
})

interface ShortcutItem {
  keys: string[]
  description: string
}

interface ShortcutGroup {
  title: string
  items: ShortcutItem[]
}

function groups(): ShortcutGroup[] {
  const globalItems: ShortcutItem[] = [
    { keys: ['?'], description: 'Open keyboard shortcuts' },
    { keys: ['['], description: 'Collapse or expand sidebar' },
    { keys: [','], description: 'Open preferences' },
    { keys: ['g', 'f'], description: 'Go to Files' },
  ]
  if (props.showHistory) {
    globalItems.push({ keys: ['g', 'h'], description: 'Go to History' })
  }
  if (props.showAdmin) {
    globalItems.push({ keys: ['g', 'a'], description: 'Go to Admin' })
  }
  globalItems.push({ keys: ['g', 'p'], description: 'Go to Account settings' })
  globalItems.push({ keys: ['Esc'], description: 'Close open dialog or menu' })

  return [
    { title: 'Navigation & Global', items: globalItems },
    {
      title: 'Upload & Paste',
      items: [
        { keys: ['u'], description: 'Choose files to upload' },
        { keys: ['t'], description: 'Focus text paste composer' },
        { keys: ['Mod+V'], description: 'Paste file, image, or text anywhere on Files' },
        { keys: ['Mod+Enter'], description: 'Upload text from composer' },
      ],
    },
    {
      title: 'History & Tables',
      items: [
        { keys: ['/'], description: 'Focus search input' },
        { keys: ['j', 'k'], description: 'Move between rows (or arrow keys)' },
        { keys: ['←', '→'], description: 'Previous / next page' },
      ],
    },
    {
      title: 'Preview & Admin',
      items: [
        { keys: ['Mod+C'], description: 'Copy preview link or text (when nothing selected)' },
        { keys: ['d'], description: 'Download open preview' },
        { keys: ['o'], description: 'Open preview in new tab' },
        { keys: ['Mod+S'], description: 'Save admin settings' },
      ],
    },
  ]
}
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop shortcuts-backdrop" @click.self="emit('close')">
      <div
        ref="dialogRef"
        class="modal shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcuts-dialog-title"
        data-testid="shortcuts-dialog"
      >
        <header class="shortcuts-header">
          <div>
            <h2 id="shortcuts-dialog-title">Keyboard shortcuts</h2>
            <p>Shortcuts are paused automatically while typing in inputs.</p>
          </div>
          <button
            ref="closeButtonRef"
            class="btn-ghost icon-close"
            type="button"
            aria-label="Close keyboard shortcuts"
            @click="emit('close')"
          >
            ✕
          </button>
        </header>

        <div class="shortcuts-grid">
          <section v-for="group in groups()" :key="group.title" class="shortcuts-section">
            <h3>{{ group.title }}</h3>
            <ul>
              <li v-for="item in group.items" :key="item.description">
                <span class="shortcut-desc">{{ item.description }}</span>
                <span class="shortcut-keys">
                  <kbd v-for="key in item.keys" :key="key">{{ formatShortcut(key) }}</kbd>
                </span>
              </li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.shortcuts-backdrop {
  position: fixed;
  inset: 0;
  z-index: 420;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: var(--space-4);
  background: var(--modal-bg);
}
.shortcuts-dialog {
  width: min(640px, calc(100vw - 24px));
  max-height: min(84dvh, 720px);
  overflow: auto;
  padding: var(--space-5);
  border: 1px solid var(--border2);
  border-radius: var(--radius-lg);
  background: var(--bg1);
  box-shadow: var(--shadow-lg), var(--card-inset);
}
.shortcuts-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.shortcuts-header h2 {
  font-size: var(--fs-h1);
  font-weight: 600;
  color: var(--text);
  line-height: var(--lh-tight);
}
.shortcuts-header p {
  margin-top: 4px;
  color: var(--text2);
  font-size: var(--fs-xs);
}
.shortcuts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-4);
}
.shortcuts-section {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg2);
  padding: var(--space-3) var(--space-4);
}
.shortcuts-section h3 {
  font-size: var(--fs-xs);
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text2);
  margin-bottom: var(--space-2);
}
.shortcuts-section ul {
  list-style: none;
  display: grid;
  gap: 8px;
}
.shortcuts-section li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  font-size: var(--fs-sm);
  color: var(--text);
}
.shortcut-desc {
  color: var(--text2);
  font-size: 12.5px;
  line-height: 1.35;
}
.shortcut-keys {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
@media (max-width: 640px) {
  .shortcuts-grid {
    grid-template-columns: 1fr;
  }
}
</style>
