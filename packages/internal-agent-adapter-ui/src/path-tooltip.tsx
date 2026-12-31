// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useLayoutEffect, useRef } from 'react'
import { flushSync } from 'react-dom'
import { createRoot, type Root } from 'react-dom/client'
import { reactRootIdentifierPrefix, ui } from '@icode-teams/plugin-sdk/ui'

function PathTooltipOverlay({
  id,
  text,
  noCopy,
  anchor,
  doc,
  onPointerEnter,
  onPointerLeave,
}: {
  id: string
  text: string
  noCopy: boolean
  anchor: HTMLElement
  doc: Document
  onPointerEnter(): void
  onPointerLeave(): void
}) {
  const popupRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const popup = popupRef.current
    if (!popup) return
    const rect = anchor.getBoundingClientRect()
    const height = popup.offsetHeight
    const viewport = doc.documentElement.clientHeight
    const top = rect.bottom + 6 + height <= viewport - 16 ? rect.bottom + 6 : rect.top - height - 6
    popup.style.left = `${Math.max(16, Math.min(rect.left, doc.documentElement.clientWidth - popup.offsetWidth - 16))}px`
    popup.style.top = `${Math.max(16, Math.min(top, viewport - height - 16))}px`
  })
  return (
    <div
      ref={popupRef}
      id={id}
      role="tooltip"
      className={ui.note}
      data-no-copy={noCopy ? '' : undefined}
      onMouseEnter={onPointerEnter}
      onMouseLeave={onPointerLeave}
      style={{
        position: 'fixed',
        zIndex: 10000,
        maxWidth: 'min(640px, calc(100vw - 32px))',
        maxHeight: '50vh',
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        userSelect: 'text',
        padding: 'var(--ui-space-2)',
        border: '1px solid var(--ui-color-border)',
        borderRadius: 'var(--ui-radius)',
        background: 'var(--ui-color-surface)',
        color: 'var(--ui-color-text)',
        boxShadow: 'var(--ui-shadow-card)',
      }}
    >
      {text}
    </div>
  )
}

export function pathTooltip(element: HTMLElement, content: () => string, signal: AbortSignal, placementAnchor: HTMLElement = element) {
  if (signal.aborted) return () => {}
  const doc = element.ownerDocument
  const events = new AbortController()
  const eventSignal = events.signal
  const tooltipId = 'agent-path-' + Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16)).join('-')
  let host: HTMLDivElement | undefined
  let root: Root | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let popupHovered = false
  let visible = false
  let text = ''
  let disposed = false

  const render = (sync = true) => {
    if (disposed || signal.aborted) return
    if (!visible || !text) {
      element.removeAttribute('aria-describedby')
      if (root) {
        if (sync) flushSync(() => root?.render(null))
        else root.render(null)
      }
      return
    }
    const parent = element.closest('dialog') ?? doc.body
    if (!host || !host.isConnected || host.parentElement !== parent) {
      if (root) {
        root.unmount()
        root = undefined
      }
      host?.remove()
      host = doc.createElement('div')
      host.style.display = 'contents'
      parent.append(host)
      root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix() })
    }
    element.setAttribute('aria-describedby', tooltipId)
    const overlay = (
      <PathTooltipOverlay
        id={tooltipId}
        text={text}
        noCopy={Boolean(element.closest('[data-no-copy]'))}
        anchor={placementAnchor}
        doc={doc}
        onPointerEnter={() => {
          popupHovered = true
          if (timer) clearTimeout(timer)
        }}
        onPointerLeave={() => {
          popupHovered = false
          later()
        }}
      />
    )
    if (sync) flushSync(() => root?.render(overlay))
    else root?.render(overlay)
  }

  const hide = (sync = true) => {
    if (timer) clearTimeout(timer)
    timer = undefined
    visible = false
    popupHovered = false
    render(sync)
  }

  const later = () => {
    if (timer) clearTimeout(timer)
    if (!popupHovered && doc.activeElement !== element) {
      timer = setTimeout(() => hide(true), 250)
    }
  }

  const show = () => {
    if (signal.aborted || disposed) return
    if (timer) clearTimeout(timer)
    timer = undefined
    const value = content()
    if (!value) {
      hide(true)
      return
    }
    text = value
    visible = true
    render(true)
  }

  if (element.tabIndex < 0) element.tabIndex = 0
  const updates = new MutationObserver(() => {
    if (visible) show()
  })
  updates.observe(element, { attributes: true, attributeFilter: ['data-details'] })
  element.addEventListener('mouseenter', show, { signal: eventSignal })
  element.addEventListener('focus', show, { signal: eventSignal })
  element.addEventListener('input', () => {
    if (visible) show()
  }, { signal: eventSignal })
  element.addEventListener('mouseleave', later, { signal: eventSignal })
  element.addEventListener('blur', later, { signal: eventSignal })
  element.addEventListener('keydown', event => {
    if (event.key === 'Escape') hide(true)
  }, { signal: eventSignal })

  const dispose = () => {
    if (disposed) return
    disposed = true
    if (timer) clearTimeout(timer)
    timer = undefined
    visible = false
    popupHovered = false
    element.removeAttribute('aria-describedby')
    updates.disconnect()
    events.abort()
    signal.removeEventListener('abort', dispose)
    const currentRoot = root
    root = undefined
    currentRoot?.unmount()
    host?.remove()
    host = undefined
  }
  signal.addEventListener('abort', dispose, { once: true })
  return dispose
}
