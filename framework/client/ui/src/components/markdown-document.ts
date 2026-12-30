// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Element, Root, RootContent } from 'hast'
import type { ReactNode } from 'react'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import rehypeReact from 'rehype-react'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { embeddedImageValidator } from './document-images.js'

export const maxMarkdownBytes = 2 * 1024 * 1024

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkRehype)
  .use(rehypeReact, { Fragment, jsx, jsxs }).freeze()

export interface MarkdownSection {
  key: string
  href: string
  title: string
  children: MarkdownSection[]
}

function label(node: RootContent): string {
  if (node.type === 'text') return node.value
  if (node.type !== 'element') return ''
  return node.tagName === 'img' ? String(node.properties.alt ?? '') : node.children.map(label).join('')
}

export function markdownDocument(text: string, prefix: string) {
  if (new TextEncoder().encode(text).length > maxMarkdownBytes) throw new Error('文件超过在线阅读大小限制')
  const tree: Root = parser.runSync(parser.parse(text))
  const allowImage = embeddedImageValidator()
  const sections: MarkdownSection[] = []
  const stack: { depth: number; children: MarkdownSection[] }[] = [{ depth: 0, children: sections }]
  let headings = 0, nodes = 0, visible = false, restricted = false

  function visit(parent: Root | Element, depth: number) {
    if (depth > 100) throw new Error('文档嵌套过深')
    for (const node of parent.children) {
      if (++nodes > 50_000) throw new Error('文档节点过多')
      if (node.type === 'text' && node.value.trim()) visible = true
      if (node.type !== 'element') continue
      const { tagName, properties } = node
      node.properties = {}
      if (tagName === 'a') node.tagName = 'span'
      if (tagName === 'ol') node.properties.start = properties.start
      if (tagName === 'input') node.properties = { type: 'checkbox', disabled: true, checked: !!properties.checked }
      if (tagName === 'img') {
        const alt = String(properties.alt ?? '')
        if (typeof properties.src === 'string' && allowImage(properties.src)) {
          node.properties = { src: properties.src, alt }
          visible = true
        } else {
          restricted = true
          node.tagName = 'span'
          node.children = [{ type: 'text', value: alt }]
        }
      }
      visit(node, depth + 1)
      if (!/^h[1-6]$/.test(tagName) || headings >= 100) continue
      const title = label(node).trim().slice(0, 80)
      if (!title) continue
      const level = Number(tagName[1])
      const key = prefix + '-' + headings++
      node.properties.id = key
      while (stack[stack.length - 1].depth >= level) stack.pop()
      const children: MarkdownSection[] = []
      stack[stack.length - 1].children.push({ key, title, href: '#' + key, children })
      stack.push({ depth: level, children })
    }
  }
  visit(tree, 0)
  if (headings > 1) {
    const last = tree.children.findIndex(node => node.type === 'element' && node.properties.id === prefix + '-' + (headings - 1))
    if (last >= 0) {
      const children = tree.children.splice(last).filter(node => node.type !== 'doctype')
      tree.children.push({ type: 'element', tagName: 'div', properties: { className: 'md-last-section' }, children })
    }
  }
  const content: ReactNode = parser.stringify(tree)
  return { content, visible, restricted, sections: headings > 1 ? sections : [] }
}
