import { onBeforeUnmount, onMounted } from 'vue'

export interface ShortcutDefinition {
  /** Shortcut sequence, e.g. '?', '[', ',', '/', 'u', 't', 'g f', 'Mod+S', 'Mod+Enter'. */
  keys: string
  /** Human-readable description for shortcut help UI. */
  description?: string
  /** Allow firing when focus is inside an editable element. Default false. */
  allowInInput?: boolean
  /** Allow firing when an `[aria-modal="true"]` dialog is open. Default false. */
  allowInModal?: boolean
  /** Optional dynamic predicate evaluated at keypress time. */
  when?: () => boolean
  /** Invoked when the shortcut matches. */
  handler: (event: KeyboardEvent) => void
}

interface ParsedStep {
  key: string
  ctrl: boolean
  meta: boolean
  mod: boolean
  alt: boolean
  shift: boolean
  hasExplicitModifier: boolean
  isSymbolChar: boolean
}

interface RegisteredShortcut {
  def: ShortcutDefinition
  steps: ParsedStep[]
}

const CHORD_TIMEOUT_MS = 900
const SYMBOL_SHIFT_CHARS = new Set(['?', '!', '@', '#', '$', '%', '^', '&', '*', '(', ')', '_', '+', '{', '}', '|', ':', '"', '<', '>', '~'])

function normalizeKeyName(raw: string): string {
  const lower = raw.trim().toLowerCase()
  if (lower === 'esc') return 'escape'
  if (lower === 'return') return 'enter'
  if (lower === 'space' || lower === 'spacebar') return ' '
  return lower
}

function parseStep(rawStep: string): ParsedStep {
  const tokens = rawStep.split('+').map((part) => part.trim()).filter(Boolean)
  let ctrl = false
  let meta = false
  let mod = false
  let alt = false
  let shift = false
  let keyToken = ''

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') ctrl = true
    else if (lower === 'cmd' || lower === 'meta' || lower === 'super') meta = true
    else if (lower === 'mod' || lower === 'ctrl/cmd' || lower === 'cmd/ctrl') mod = true
    else if (lower === 'alt' || lower === 'option') alt = true
    else if (lower === 'shift') shift = true
    else keyToken = token
  }

  const key = normalizeKeyName(keyToken)
  const hasExplicitModifier = ctrl || meta || mod || alt
  const isSymbolChar = key.length === 1 && SYMBOL_SHIFT_CHARS.has(key)
  return { key, ctrl, meta, mod, alt, shift, hasExplicitModifier, isSymbolChar }
}

function parseShortcut(keys: string): ParsedStep[] {
  return keys
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(parseStep)
}

function matchesStep(event: KeyboardEvent, step: ParsedStep): boolean {
  const eventKey = normalizeKeyName(event.key ?? '')
  if (!eventKey || eventKey !== step.key) return false

  if (step.mod) {
    if (!(event.ctrlKey || event.metaKey)) return false
  } else {
    if (step.ctrl !== event.ctrlKey) return false
    if (step.meta !== event.metaKey) return false
  }

  if (step.alt !== event.altKey) return false

  if (step.shift) {
    if (!event.shiftKey) return false
  } else if (!step.isSymbolChar && event.shiftKey) {
    return false
  }

  return true
}

export function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as HTMLElement
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (el.isContentEditable) return true
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"], [contenteditable=""]')) {
    return true
  }
  return false
}

export function hasOpenModalDialog(): boolean {
  if (typeof document === 'undefined') return false
  return document.querySelector('[aria-modal="true"]') !== null
}

function isMacPlatform(platform?: string): boolean {
  const value = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '')
  return /mac|iphone|ipad|ipod/i.test(value)
}

/** Formats a shortcut specification for display (e.g. `'Mod+S'` -> `'⌘S'` or `'Ctrl+S'`). */
export function formatShortcut(keys: string, options: { mac?: boolean; platform?: string } = {}): string {
  const mac = options.mac ?? isMacPlatform(options.platform)
  const parts = keys.trim().split(/\s+/).filter(Boolean)
  return parts.map((step) => {
    const tokens = step.split('+').map((part) => part.trim()).filter(Boolean)
    const formatted = tokens.map((token) => {
      const lower = token.toLowerCase()
      if (lower === 'mod' || lower === 'ctrl/cmd' || lower === 'cmd/ctrl') return mac ? '⌘' : 'Ctrl'
      if (lower === 'ctrl' || lower === 'control') return mac ? '⌃' : 'Ctrl'
      if (lower === 'cmd' || lower === 'meta' || lower === 'super') return mac ? '⌘' : 'Meta'
      if (lower === 'alt' || lower === 'option') return mac ? '⌥' : 'Alt'
      if (lower === 'shift') return mac ? '⇧' : 'Shift'
      if (lower === 'enter' || lower === 'return') return mac ? '↵' : 'Enter'
      if (lower === 'escape' || lower === 'esc') return 'Esc'
      if (token.length === 1 && /[a-z]/.test(token)) return token.toUpperCase()
      return token
    })
    return mac && formatted.length > 1 ? formatted.join('') : formatted.join('+')
  }).join(' ')
}

export interface ShortcutManager {
  register: (def: ShortcutDefinition) => () => void
  registerMany: (defs: ShortcutDefinition[]) => () => void
  unregister: (def: ShortcutDefinition) => void
  clear: () => void
  list: () => ShortcutDefinition[]
  handleKeydown: (event: KeyboardEvent) => boolean
  destroy: () => void
}

/** Creates a framework-agnostic keyboard shortcut manager supporting single keys, modifier combos, and 2-key chords. */
export function createShortcutManager(): ShortcutManager {
  const entries: RegisteredShortcut[] = []
  let pendingStepKey: string | null = null
  let pendingTimer: ReturnType<typeof setTimeout> | null = null

  function clearPendingChord() {
    pendingStepKey = null
    if (pendingTimer !== null) {
      globalThis.clearTimeout(pendingTimer)
      pendingTimer = null
    }
  }

  function isEligible(def: ShortcutDefinition, event: KeyboardEvent): boolean {
    if (!def.allowInInput && isEditableEventTarget(event.target)) return false
    if (!def.allowInModal && hasOpenModalDialog()) return false
    if (def.when && !def.when()) return false
    return true
  }

  function register(def: ShortcutDefinition): () => void {
    const steps = parseShortcut(def.keys)
    if (!steps.length || steps.length > 2) {
      throw new Error(`Unsupported shortcut format: ${def.keys}`)
    }
    const entry: RegisteredShortcut = { def, steps }
    entries.push(entry)
    return () => unregister(def)
  }

  function registerMany(defs: ShortcutDefinition[]): () => void {
    const unsubs = defs.map(register)
    return () => {
      for (const unsub of unsubs) unsub()
    }
  }

  function unregister(def: ShortcutDefinition): void {
    const index = entries.findIndex((entry) => entry.def === def)
    if (index !== -1) entries.splice(index, 1)
  }

  function clear(): void {
    entries.length = 0
    clearPendingChord()
  }

  function list(): ShortcutDefinition[] {
    return entries.map((entry) => entry.def)
  }

  function handleKeydown(event: KeyboardEvent): boolean {
    if (event.defaultPrevented || event.isComposing || event.repeat) return false

    const eventKey = normalizeKeyName(event.key ?? '')
    if (!eventKey || ['shift', 'control', 'alt', 'meta'].includes(eventKey)) {
      return false
    }

    // Check active 2-key chord completion first.
    if (pendingStepKey !== null) {
      const prefixKey = pendingStepKey
      clearPendingChord()
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        for (const entry of entries) {
          if (entry.steps.length !== 2) continue
          if (entry.steps[0].key !== prefixKey) continue
          if (!matchesStep(event, entry.steps[1])) continue
          if (!isEligible(entry.def, event)) continue
          event.preventDefault()
          entry.def.handler(event)
          return true
        }
      }
    }

    // Check single-step shortcuts (single keys and modifier combos).
    for (const entry of entries) {
      if (entry.steps.length !== 1) continue
      if (!matchesStep(event, entry.steps[0])) continue
      if (!isEligible(entry.def, event)) continue
      event.preventDefault()
      entry.def.handler(event)
      return true
    }

    // Start a 2-key chord if the key is an eligible plain prefix.
    if (!event.ctrlKey && !event.metaKey && !event.altKey) {
      const hasMatchingChordPrefix = entries.some((entry) =>
        entry.steps.length === 2
        && matchesStep(event, entry.steps[0])
        && isEligible(entry.def, event),
      )
      if (hasMatchingChordPrefix) {
        pendingStepKey = eventKey
        pendingTimer = globalThis.setTimeout(clearPendingChord, CHORD_TIMEOUT_MS)
        return false
      }
    }

    return false
  }

  function destroy(): void {
    clear()
  }

  return {
    register,
    registerMany,
    unregister,
    clear,
    list,
    handleKeydown,
    destroy,
  }
}

/** Binds a set of keyboard shortcuts to `window` for the lifetime of the calling component. */
export function useShortcuts(shortcuts: ShortcutDefinition[] | (() => ShortcutDefinition[])): ShortcutManager {
  const manager = createShortcutManager()
  const onKeydown = (event: KeyboardEvent) => {
    manager.handleKeydown(event)
  }

  onMounted(() => {
    const resolved = typeof shortcuts === 'function' ? shortcuts() : shortcuts
    manager.registerMany(resolved)
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeydown)
    }
  })

  onBeforeUnmount(() => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', onKeydown)
    }
    manager.destroy()
  })

  return manager
}
