// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { TextCopyHost } from './text-copy.js'
import { message, Menu } from 'antd'
import { CopyOutlined, LinkOutlined, EyeOutlined, EditOutlined, SettingOutlined, DownloadOutlined, PlayCircleOutlined, TagsOutlined } from '@ant-design/icons'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { writeClipboardText, contextMenuEvent, type ContextMenuRequest } from '../contracts/context-menu.js'

const icons = {
  open: <EyeOutlined />, link: <LinkOutlined />, edit: <EditOutlined />, settings: <SettingOutlined />,
  export: <DownloadOutlined />, continue: <PlayCircleOutlined />, tags: <TagsOutlined />,
}

export function useCopyFeedback(container: () => HTMLElement) {
  const [feedback, holder] = message.useMessage({ getContainer: container })
  const copy = async (value: string | (() => string)) => {
    try {
      await writeClipboardText(typeof value === 'function' ? value() : value)
      void feedback.success('已复制')
    } catch {
      void feedback.error(typeof navigator.clipboard?.writeText === 'function' ? '复制失败，请检查剪贴板权限' : '当前环境不支持复制')
    }
  }
  return { copy, holder }
}

export function ContextMenuHost() {
  const { copy, holder } = useCopyFeedback(() => Array.from(document.querySelectorAll<HTMLDialogElement>('dialog:modal')).at(-1) ?? document.body)
  const [menu, setMenu] = useState<ContextMenuRequest>()
  const popup = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const open = (event: Event) => {
      event.preventDefault()
      setMenu((event as CustomEvent<ContextMenuRequest>).detail)
    }
    document.addEventListener(contextMenuEvent, open)
    return () => {
      document.removeEventListener(contextMenuEvent, open)
    }
  }, [])

  useLayoutEffect(() => {
    const box = popup.current
    if (!menu || !box) return
    const { source, x, y } = menu
    const position = () => {
      box.style.left = Math.max(4, Math.min(x, window.innerWidth - box.offsetWidth - 4)) + 'px'
      box.style.top = Math.max(4, Math.min(y, window.innerHeight - box.offsetHeight - 4)) + 'px'
    }
    position()
    const size = new ResizeObserver(position)
    size.observe(box)
    const close = () => setMenu(undefined)
    const outside = (event: Event) => {
      if (!box.contains(event.target as Node)) close()
    }
    const previous = document.activeElement
    box.querySelector<HTMLElement>('[role="menu"]')?.focus({ preventScroll: true })
    const abort = new AbortController()
    const options = { capture: true, signal: abort.signal }
    document.addEventListener('pointerdown', outside, options)
    document.addEventListener('focusin', outside, options)
    document.addEventListener('scroll', outside, options)
    window.addEventListener('blur', close, { signal: abort.signal })
    window.addEventListener('resize', close, options)
    window.addEventListener('hashchange', close, options)
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    }, options)
    const observer = new MutationObserver(() => {
      if (!source.isConnected) close()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    return () => { abort.abort(); observer.disconnect(); size.disconnect() }
  }, [menu])

  if (!menu) return <>{holder}<TextCopyHost /></>
  const layer = menu.source.closest('dialog[open]') ?? document.body
  return <>{holder}{createPortal(
    <div data-teams-context-menu ref={popup} style={{ position: 'fixed', zIndex: 1100, maxHeight: 'calc(100vh - 8px)', maxWidth: 'calc(100vw - 8px)', overflow: 'auto', borderRadius: 'var(--ui-radius)', boxShadow: 'var(--ui-shadow-elevated)' }}>
      <Menu selectable={false} aria-label="快捷操作" style={{ width: 'max-content', minWidth: 168, borderInlineEnd: 0 }}
        items={menu.actions.map(action => ({
          key: action.key, label: action.label, disabled: action.disabled, danger: action.danger, title: action.title,
          icon: action.iconName ? icons[action.iconName] : 'copy' in action ? <CopyOutlined aria-hidden /> : undefined,
        }))}
        onClick={({ key }) => {
          const action = menu.actions.find(item => item.key === key)
          setMenu(undefined)
          if (!action || action.disabled || !menu.source.isConnected) return
          if ('onClick' in action) return action.onClick()
          void copy(action.copy)
        }}
      />
    </div>, layer,
  )}</>
}
