// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

const OVERLAY_POPUP_SELECTOR = [
  '.ant-dropdown',
  '.ant-select-dropdown',
  '.ant-popover',
  '.ant-picker-dropdown',
  '.ant-cascader-dropdown',
  '.ant-tooltip',
].join(', ')

const LEAVING_CLASS_PATTERN = /\bant-[\w-]+-leave(?:-active)?\b/

function isLeavingTransition(element: HTMLElement): boolean {
  if (LEAVING_CLASS_PATTERN.test(element.className)) return true
  const wrapper = element.closest<HTMLElement>('.ant-modal-wrap, .ant-drawer-content-wrapper')
  return Boolean(wrapper && LEAVING_CLASS_PATTERN.test(wrapper.className))
}

function isElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected || element.getClientRects().length === 0) return false
  const style = getComputedStyle(element)
  return style.display !== 'none' && style.visibility !== 'hidden'
}

function findOpenFocusTrappingDialogs(doc: Document): HTMLElement[] {
  const dialogs = [...doc.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')]
  return dialogs.filter(dialog => {
    if (dialog.closest('.ant-drawer.no-mask')) return false
    if (isLeavingTransition(dialog)) return false
    return isElementVisible(dialog)
  })
}

function effectiveZIndex(dialog: HTMLElement, doc: Document): number {
  let node: HTMLElement | null = dialog
  while (node && node !== doc.body && node !== doc.documentElement) {
    const raw = getComputedStyle(node).zIndex
    if (raw && raw !== 'auto') {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) return parsed
    }
    node = node.parentElement
  }
  return 0
}

function pickTopmostDialog(dialogs: HTMLElement[], doc: Document): HTMLElement {
  let top = dialogs[0]!
  let topZ = effectiveZIndex(top, doc)
  for (let index = 1; index < dialogs.length; index++) {
    const candidate = dialogs[index]!
    const candidateZ = effectiveZIndex(candidate, doc)
    if (candidateZ >= topZ) {
      top = candidate
      topZ = candidateZ
    }
  }
  return top
}

function focusFirstInDialog(dialog: HTMLElement): void {
  const candidates = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
  const target = candidates.find(isElementVisible) ?? (dialog.tabIndex >= -1 ? dialog : undefined)
  target?.focus({ preventScroll: true })
}

export function installModalFocusGuard(doc: Document = document): () => void {
  let syncing = false
  const onFocusIn = (event: FocusEvent) => {
    const openDialogs = findOpenFocusTrappingDialogs(doc)
    if (openDialogs.length < 2) return
    event.stopPropagation()
    if (syncing) return
    const topDialog = pickTopmostDialog(openDialogs, doc)
    const target = event.target instanceof HTMLElement ? event.target : null
    if (!target || topDialog.contains(target) || target.closest(OVERLAY_POPUP_SELECTOR)) return
    syncing = true
    try {
      focusFirstInDialog(topDialog)
    } finally {
      syncing = false
    }
  }
  doc.addEventListener('focusin', onFocusIn, false)
  return () => {
    doc.removeEventListener('focusin', onFocusIn, false)
  }
}
