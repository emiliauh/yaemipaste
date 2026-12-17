import { nextTick, onBeforeUnmount, toValue, watch, type MaybeRefOrGetter, type Ref } from 'vue'

export interface UseDialogFocusTrapOptions {
  open: MaybeRefOrGetter<boolean>
  containerRef: Ref<HTMLElement | null>
  onClose: () => void
  busy?: MaybeRefOrGetter<boolean>
  initialFocusRef?: Ref<HTMLElement | null>
  restoreFocus?: boolean
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  'details > summary',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
  '[contenteditable=""]',
].join(', ')

const trapStack: symbol[] = []

function isElementVisible(element: HTMLElement): boolean {
  if (element.hidden || element.closest('[hidden], [aria-hidden="true"], [inert]')) return false
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  if (typeof document !== 'undefined' && document.body && document.body.getBoundingClientRect().width > 0) {
    return element.getClientRects().length > 0
  }
  return true
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute('disabled') && element.getAttribute('aria-hidden') !== 'true' && isElementVisible(element),
  )
}

/**
 * Traps keyboard focus inside an open modal/dialog container, routes `Escape`
 * only to the innermost active modal, and restores focus to the trigger element
 * when the modal closes or unmounts.
 */
export function useDialogFocusTrap(options: UseDialogFocusTrapOptions) {
  const trapId = Symbol('dialog-focus-trap')
  let active = false
  let listenerAttached = false
  let previousFocus: HTMLElement | null = null

  function isTopmostTrap(): boolean {
    return trapStack.length > 0 && trapStack[trapStack.length - 1] === trapId
  }

  function focusInitialTarget(container: HTMLElement): void {
    const preferred = toValue(options.initialFocusRef)
    if (
      preferred
      && container.contains(preferred)
      && !preferred.hasAttribute('disabled')
      && isElementVisible(preferred)
    ) {
      preferred.focus()
      return
    }
    const focusables = getFocusableElements(container)
    if (focusables.length > 0) {
      focusables[0].focus()
      return
    }
    if (container.getAttribute('tabindex') === null) {
      container.setAttribute('tabindex', '-1')
    }
    container.focus()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (!active || !isTopmostTrap()) return
    const container = options.containerRef.value
    if (!container) return

    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      if (toValue(options.busy)) return
      options.onClose()
      return
    }

    if (event.key !== 'Tab') return

    const focusables = getFocusableElements(container)
    if (!focusables.length) {
      event.preventDefault()
      if (container.getAttribute('tabindex') === null) {
        container.setAttribute('tabindex', '-1')
      }
      container.focus()
      return
    }

    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    const activeElement = typeof document !== 'undefined' ? document.activeElement : null

    if (!activeElement || !container.contains(activeElement)) {
      event.preventDefault()
      ;(event.shiftKey ? last : first).focus()
      return
    }

    if (event.shiftKey && (activeElement === first || activeElement === container)) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function attachListener(): void {
    if (listenerAttached || typeof window === 'undefined') return
    window.addEventListener('keydown', handleKeydown, true)
    listenerAttached = true
  }

  function detachListener(): void {
    if (!listenerAttached || typeof window === 'undefined') return
    window.removeEventListener('keydown', handleKeydown, true)
    listenerAttached = false
  }

  function activate(): void {
    if (active) return
    active = true
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      previousFocus = document.activeElement
    }
    const existingIndex = trapStack.indexOf(trapId)
    if (existingIndex !== -1) trapStack.splice(existingIndex, 1)
    trapStack.push(trapId)
    attachListener()
    void nextTick(() => {
      if (!active) return
      const container = options.containerRef.value
      if (container) focusInitialTarget(container)
    })
  }

  function deactivate(restore = options.restoreFocus !== false): void {
    if (!active) return
    active = false
    const index = trapStack.indexOf(trapId)
    if (index !== -1) trapStack.splice(index, 1)
    detachListener()
    const target = previousFocus
    previousFocus = null
    if (restore && target) {
      const container = options.containerRef.value
      void nextTick(() => {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null
        const focusMovedElsewhere =
          activeEl instanceof HTMLElement
          && activeEl !== document.body
          && activeEl !== document.documentElement
          && (!container || !container.contains(activeEl))
        if (!focusMovedElsewhere && target.isConnected) target.focus()
      })
    }
  }

  watch(
    [() => Boolean(toValue(options.open)), options.containerRef],
    ([isOpen, container]) => {
      if (isOpen && container) {
        activate()
      } else if (!isOpen) {
        deactivate(true)
      }
    },
    { immediate: true, flush: 'post' },
  )

  onBeforeUnmount(() => {
    deactivate(options.restoreFocus !== false)
  })

  return {
    focusInitial: () => {
      const container = options.containerRef.value
      if (container) focusInitialTarget(container)
    },
  }
}
