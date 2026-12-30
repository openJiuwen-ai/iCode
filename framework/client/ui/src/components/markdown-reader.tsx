// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useId, useMemo, useRef, useState, type MouseEventHandler, type ReactNode, type RefObject } from 'react'
import { Alert, Anchor, Button, Popover } from 'antd'
import { OrderedListOutlined } from '@ant-design/icons'
import { failureMessage } from '../contracts/browser-observation.js'
import { prefersReducedMotion } from '../contracts/ui.js'
import { markdownDocument, type MarkdownSection } from './markdown-document.js'

const headingOffset = 20

function MarkdownOutline({ sections, viewport }: { sections: MarkdownSection[]; viewport: RefObject<HTMLElement | null> }) {
  const [open, setOpen] = useState(false)
  const nav = useRef<HTMLElement>(null)
  const reveal = (href: string) => {
    const list = nav.current
    const item = list?.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)
    if (!item || !list) return
    if (item.offsetTop < list.scrollTop || item.offsetTop + item.offsetHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = item.offsetTop - list.clientHeight / 2
    }
  }
  const jump: MouseEventHandler<HTMLElement> = event => {
    const link = (event.target as Element).closest<HTMLAnchorElement>('a[href^="#"]')
    if (!link) return
    event.preventDefault()
    event.stopPropagation()
    const reader = viewport.current!
    const heading = reader.querySelector<HTMLElement>(link.hash)!
    const top = reader.scrollTop + heading.getBoundingClientRect().top - reader.getBoundingClientRect().top - headingOffset
    reader.scrollTo({ top, behavior: prefersReducedMotion() ? 'instant' : 'smooth' })
    setOpen(false)
  }
  return <span onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
    }
  }}>
    <Popover trigger="click" placement="bottom" open={open} onOpenChange={setOpen} destroyOnHidden
      content={<nav ref={nav} onClickCapture={jump} aria-label="章节导航" className="md-outline">
        <Anchor items={sections} affix={false} showInkInFixed targetOffset={headingOffset}
          styles={{ root: { maxHeight: 'none' }, itemTitle: { whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: 1.55 } }}
          getContainer={() => viewport.current!} getCurrentAnchor={href => href || sections[0].href} onChange={reveal} />
      </nav>}>
      <Button icon={<OrderedListOutlined />} aria-label="文档目录" aria-expanded={open} aria-haspopup="true">目录</Button>
    </Popover>
  </span>
}

export interface MarkdownReaderProps {
  text: string
  name?: string
  zoom?: number
  renderToolbar?(outline: ReactNode, readable: boolean): ReactNode
}

export function MarkdownReader({ text, name, zoom = 1, renderToolbar }: MarkdownReaderProps) {
  const viewport = useRef<HTMLElement>(null)
  const id = useId()
  const doc = useMemo(() => {
    try { return markdownDocument(text, 'md-' + id.replace(/[^a-zA-Z0-9_-]/g, '')) }
    catch (error) { return { error: failureMessage(error) } }
  }, [text, id])
  if ('error' in doc) return <>
    {renderToolbar?.(null, false)}
    <Alert type="error" title={doc.error} />
  </>
  const outline = doc.sections.length ? <MarkdownOutline sections={doc.sections} viewport={viewport} /> : null
  return <>
    {renderToolbar ? renderToolbar(outline, doc.visible) : outline}
    {doc.restricted && <Alert type="info" title="已限制外部资源" />}
    {doc.visible ? <article className="md-reader" aria-label={name} ref={viewport} style={{ fontSize: 16 * zoom }}>
        <div className="md-content">{doc.content}</div>
      </article>
      : <Alert type="info" title="没有可显示的正文" />}
  </>
}
