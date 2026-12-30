// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, message } from 'antd'
import { CheckOutlined, CopyOutlined, SnippetsOutlined } from '@ant-design/icons'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { textCopySource, writeClipboardText, type CopyElement, type TextCopySource } from '../contracts/context-menu.js'

const excluded = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[data-no-copy],.ant-input-password,[role="menu"],[role="menubar"],nav,aside,.ant-tooltip,.ant-notification,.ant-message,[data-text-copy]'
const controls = 'button,a[href],label,[role="button"],[role="tab"],[role="switch"],[role="checkbox"],.ant-tag,.ant-avatar,.ant-typography-copy,.ant-typography-edit'
const paragraphs = 'p,blockquote,dt,dd,h1,h2,h3,h4,h5,h6,.ant-typography'
type Target = TextCopySource & { anchor: HTMLElement; frame?: HTMLIFrameElement }

function resolveTarget(node: Element, frame?: HTMLIFrameElement): Target | undefined {
  if (!node.isConnected || node.closest(excluded) || node.ownerDocument.getSelection()?.toString()) return
  const code = node.closest<HTMLElement>('code,kbd,samp,pre')
  const paragraph = node.closest<HTMLElement>(paragraphs)
  for (let el: CopyElement | null = node as CopyElement; el; el = el.parentElement) {
    const source = el[textCopySource]
    if (!source) continue
    if (el.querySelector('[data-no-copy],input[type=password]')) return
    if (node.closest(controls) && !el.closest(controls)) return
    const fragment = code ?? paragraph
    if (source.includeFragments && fragment && el.contains(fragment)) {
      const label = code ? '复制代码' : '复制段落'
      return { anchor: fragment, frame, actions: [{ label, copy: fragment.innerText }, ...source.actions] }
    }
    return { anchor: el, frame, ...source }
  }
  if (node.closest(controls) || paragraph?.querySelector('.ant-typography-copy')) return
  const cell = node.closest<HTMLElement>('td,[role="cell"],[role="gridcell"]')
  const anchor = code ?? cell ?? paragraph ?? node
  const view = node.ownerDocument.defaultView
  if (!view || !(anchor instanceof view.HTMLElement) || anchor.matches('html,body,main,section,dialog,form,th,header,footer,summary')
    || (!code && !cell && !paragraph && anchor.childElementCount)
    || anchor.querySelector(excluded + ',' + controls) || view.getComputedStyle(anchor).userSelect === 'none') return
  const copy = anchor.innerText
  if (!copy.trim()) return
  const label = code ? '复制代码' : cell ? '复制单元格内容' : paragraph ? '复制段落' : '复制文本'
  return { anchor, frame, actions: [{ label, copy }], block: !!code?.closest('pre') }
}

function placement(target: Target) {
  const { anchor, frame } = target
  const box = anchor.getBoundingClientRect()
  const offset = frame?.getBoundingClientRect()
  const block = target.block || box.height > 56
  const preview = target.preview ?? (!target.block && (anchor.scrollWidth > anchor.clientWidth + 1 || anchor.scrollHeight > anchor.clientHeight + 1))
  const left = (offset?.left ?? 0) + box.left
  const top = (offset?.top ?? 0) + box.top
  let end = box.right
  if (!block && !preview) {
    const range = anchor.ownerDocument.createRange()
    range.selectNodeContents(anchor)
    const text = range.getBoundingClientRect()
    if (text.width) end = Math.min(text.right, box.right)
  }
  const right = (offset?.left ?? 0) + end
  return { left, top, right, bottom: top + box.height, block, preview }
}

export function TextCopyHost() {
  const [target, setTarget] = useState<Target>()
  const [done, setDone] = useState<{ target: Target; index: number }>()
  const panel = useRef<HTMLDivElement>(null)
  const [feedback, holder] = message.useMessage({ getContainer: () => panel.current?.closest('dialog') ?? document.body })

  useEffect(() => {
    let show: number, hide: number
    let active: Target | undefined
    const cancel = () => { clearTimeout(show); clearTimeout(hide) }
    const clear = () => { active = undefined; setTarget(undefined) }
    const close = () => { cancel(); clear() }
    const leave = () => { cancel(); if (active) hide = window.setTimeout(clear, 210) }
    const abort = new AbortController()
    const options = { capture: true, signal: abort.signal }
    const listen = (doc: Document, frame?: HTMLIFrameElement) => {
      doc.addEventListener('pointerover', event => {
        if (event.pointerType === 'touch' || event.buttons || !doc.defaultView || !(event.target instanceof doc.defaultView.Element)) return
        const node = event.target
        if (panel.current?.contains(node) || (panel.current && active?.anchor === node)) { cancel(); return }
        leave()
        show = window.setTimeout(() => {
          const next = resolveTarget(node, frame)
          if (!next || !next.actions.length || !next.anchor.getClientRects().length) return
          active = next
          setDone(undefined)
          setTarget(next)
        }, 350)
      }, options)
      doc.addEventListener('pointerout', leave, options)
      for (const name of ['scroll', 'pointerdown', 'contextmenu', 'selectionchange']) {
        doc.addEventListener(name, event => {
          if (panel.current?.contains(event.target as Node)) return
          if (name !== 'selectionchange' || doc.getSelection()?.toString()) close()
        }, options)
      }
    }
    listen(document)
    const viewers = new WeakSet<Document>()
    const attach = (frame: EventTarget | null) => {
      if (!(frame instanceof HTMLIFrameElement) || !frame.hasAttribute('data-teams-copy-viewer')) return
      const doc = frame.contentDocument
      if (doc?.URL !== 'about:srcdoc' || viewers.has(doc)) return
      viewers.add(doc)
      listen(doc, frame)
    }
    document.querySelectorAll('iframe[data-teams-copy-viewer]').forEach(attach)
    document.addEventListener('load', event => attach(event.target), options)
    window.addEventListener('blur', close, { signal: abort.signal })
    window.addEventListener('resize', close, options)
    window.addEventListener('hashchange', close, options)
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && panel.current) { event.preventDefault(); event.stopPropagation() }
      close()
    }, options)
    return () => { cancel(); abort.abort() }
  }, [])

  useEffect(() => {
    if (done === undefined) return
    const reset = window.setTimeout(() => setDone(undefined), 1200)
    return () => clearTimeout(reset)
  }, [done])

  useLayoutEffect(() => {
    const el = panel.current
    if (!el || !target) return
    const { anchor, frame } = target
    const { left, right, top, bottom, block, preview } = placement(target)
    const w = el.offsetWidth, h = el.offsetHeight
    const below = preview || (!block && right + w + 6 > innerWidth)
    const x = below ? left : block ? right - w - 6 : right + 3
    const y = below ? (bottom + h + 6 < innerHeight ? bottom + 3 : top - h - 3) : block ? top + 4 : (top + bottom - h) / 2
    el.style.left = Math.max(4, Math.min(x, innerWidth - w - 4)) + 'px'
    el.style.top = Math.max(4, Math.min(y, innerHeight - h - 4)) + 'px'
    const observer = new MutationObserver(changes => {
      if (!anchor.isConnected || (frame && !frame.isConnected) || !anchor.getClientRects().length ||
        changes.some(change => anchor.contains(change.target))) setTarget(undefined)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    observer.observe(anchor, { childList: true, characterData: true, subtree: true })
    return () => observer.disconnect()
  }, [target])

  if (!target) return holder
  const { anchor, frame, actions } = target
  const layer = (frame ?? anchor).closest('dialog[open]') ?? document.body
  const value = actions[0].copy
  const preview = placement(target).preview && typeof value === 'string' && value
  return <>{holder}{createPortal(
    <div data-text-copy ref={panel} style={{
      position: 'fixed', zIndex: 1090, display: 'flex', alignItems: 'flex-start', padding: 2,
      background: 'var(--ui-color-surface)', color: 'var(--ui-color-text)', border: '1px solid var(--ui-color-border)',
      borderRadius: 'var(--ui-radius)', boxShadow: 'var(--ui-shadow-elevated)', maxWidth: 'min(480px, calc(100vw - 8px))',
    }}>
      {preview && <div style={{ padding: '4px 8px', maxHeight: '30vh', overflow: 'auto', fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{preview}</div>}
      {actions.map(({ label, copy }, i) => <Button key={label} aria-label={label} title={done?.target === target && done.index === i ? '已复制' : label} size="small" type="text"
        icon={done?.target === target && done.index === i ? <CheckOutlined style={{ color: 'var(--ui-color-success)' }} /> : i ? <SnippetsOutlined /> : <CopyOutlined />}
        onMouseDown={event => event.preventDefault()}
        onClick={async () => {
          if (!anchor.isConnected || (frame && frame.contentDocument !== anchor.ownerDocument)) return
          try {
            await writeClipboardText(typeof copy === 'function' ? copy() : copy)
            setDone({ target, index: i })
          } catch {
            void feedback.error(navigator.clipboard ? '复制失败，请检查剪贴板权限' : '当前环境不支持复制')
          }
        }} />)}
    </div>, layer,
  )}</>
}
