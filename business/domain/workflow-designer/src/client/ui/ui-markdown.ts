// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { bindMarkdownCopy } from '@icode-teams/plugin-sdk/ui'

export type MarkdownBlock =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'code'; language?: string; text: string }
  | { kind: 'rule' }

export type MarkdownInline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: MarkdownInline[] }
  | { kind: 'em'; children: MarkdownInline[] }
  | { kind: 'del'; children: MarkdownInline[] }
  | { kind: 'link'; text: string; href: string }

const INLINE_PATTERN = /`([^`\n]+)`|\*\*([^\n]+?)\*\*|~~([^\n]+?)~~|\*([^*\n]+?)\*|\[([^\]\n]*)\]\(((?:[^()\n]|\([^()\n]*\))*)\)/g

function listMatch(line: string): RegExpExecArray | null {
  return /^([ \t]*)([-*]|\d+\.)\s+(.*)$/.exec(line)
}

function isRule(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.trim())
}

function fenceMatch(line: string): { char: string; length: number; info: string } | null {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line)
  if (!match) return null
  const marker = match[1]!
  return { char: marker[0]!, length: marker.length, info: match[2]!.trim() }
}

function isFenceClose(line: string, char: string, length: number): boolean {
  const trimmed = line.trim()
  return trimmed.length >= length && trimmed === char.repeat(trimmed.length)
}

function startsBlock(line: string): boolean {
  return fenceMatch(line) !== null || isRule(line)
    || /^#{1,6}\s/.test(line) || /^>/.test(line) || listMatch(line) !== null
}

function readCode(lines: string[], start: number, fence: { char: string; length: number; info: string }): { block: MarkdownBlock; next: number } {
  const body: string[] = []
  let index = start + 1
  while (index < lines.length && !isFenceClose(lines[index]!, fence.char, fence.length)) {
    body.push(lines[index]!)
    index += 1
  }
  const next = index < lines.length ? index + 1 : index
  const language = fence.info === '' ? undefined : fence.info.split(/\s+/)[0]
  const block: MarkdownBlock = language === undefined
    ? { kind: 'code', text: body.join('\n') }
    : { kind: 'code', language, text: body.join('\n') }
  return { block, next }
}

function readList(lines: string[], start: number): { block: MarkdownBlock; next: number } {
  const items: string[] = []
  let ordered = false
  let index = start
  while (index < lines.length) {
    const line = lines[index]!
    if (line.trim() === '') break
    const match = listMatch(line)
    if (match) {
      const indent = match[1]!
      const content = match[3]!
      if (items.length === 0) ordered = /^\d+\.$/.test(match[2]!)
      const nested = indent.length >= 2 || indent.includes('\t')
      items.push(nested ? `  ${content}` : content)
      index += 1
      continue
    }
    if (startsBlock(line) || items.length === 0) break
    items[items.length - 1] = `${items[items.length - 1]}\n${line.trim()}`
    index += 1
  }
  return { block: { kind: 'list', ordered, items }, next: index }
}

export function parseMarkdown(text: string): MarkdownBlock[] {
  const lines = text.split(/\r?\n/)
  const blocks: MarkdownBlock[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    if (line.trim() === '') {
      index += 1
      continue
    }
    const fence = fenceMatch(line)
    if (fence) {
      const parsed = readCode(lines, index, fence)
      blocks.push(parsed.block)
      index = parsed.next
      continue
    }
    if (isRule(line)) {
      blocks.push({ kind: 'rule' })
      index += 1
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]!.replace(/\s+$/, '') })
      index += 1
      continue
    }
    if (/^>/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && lines[index]!.trim() !== '' && /^>/.test(lines[index]!)) {
        quoted.push(lines[index]!.replace(/^>\s?/, ''))
        index += 1
      }
      blocks.push({ kind: 'quote', lines: quoted })
      continue
    }
    if (listMatch(line)) {
      const parsed = readList(lines, index)
      blocks.push(parsed.block)
      index = parsed.next
      continue
    }
    const paragraph: string[] = []
    while (index < lines.length) {
      const current = lines[index]!
      if (current.trim() === '' || startsBlock(current)) break
      paragraph.push(current)
      index += 1
    }
    blocks.push({ kind: 'paragraph', lines: paragraph })
  }
  return blocks
}

function isSafeUrl(href: string): boolean {
  return /^https?:\/\//i.test(href)
}

export function parseInline(text: string): MarkdownInline[] {
  const tokens: MarkdownInline[] = []
  let cursor = 0
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const start = match.index ?? cursor
    if (start > cursor) tokens.push({ kind: 'text', text: text.slice(cursor, start) })
    cursor = start + match[0].length
    if (match[1] !== undefined) tokens.push({ kind: 'code', text: match[1] })
    else if (match[2] !== undefined) tokens.push({ kind: 'strong', children: parseInline(match[2]) })
    else if (match[3] !== undefined) tokens.push({ kind: 'del', children: parseInline(match[3]) })
    else if (match[4] !== undefined) tokens.push({ kind: 'em', children: parseInline(match[4]) })
    else if (match[5] !== undefined && isSafeUrl(match[6] ?? '')) tokens.push({ kind: 'link', text: match[5], href: match[6]! })
    else tokens.push({ kind: 'text', text: match[0] })
  }
  if (cursor < text.length) tokens.push({ kind: 'text', text: text.slice(cursor) })
  return tokens
}


function element<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function emphasize(tag: 'strong' | 'em' | 'del', children: MarkdownInline[]): HTMLElement {
  const node = document.createElement(tag)
  node.append(...inlineNodes(children))
  return node
}

function inlineNode(token: MarkdownInline): Node {
  switch (token.kind) {
    case 'text':
      return document.createTextNode(token.text)
    case 'code':
      return element('code', 'wd-md-code', token.text)
    case 'strong':
      return emphasize('strong', token.children)
    case 'em':
      return emphasize('em', token.children)
    case 'del':
      return emphasize('del', token.children)
    case 'link': {
      const link = element('a', 'wd-md-link', token.text)
      link.setAttribute('href', token.href)
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      return link
    }
  }
}

function inlineNodes(tokens: MarkdownInline[]): Node[] {
  return tokens.map(inlineNode)
}

function appendLines(node: HTMLElement, lines: string[]): void {
  lines.forEach((line, index) => {
    if (index > 0) node.append(document.createElement('br'))
    node.append(...inlineNodes(parseInline(line)))
  })
}

function listBlock(block: Extract<MarkdownBlock, { kind: 'list' }>): HTMLElement {
  const list = element(block.ordered ? 'ol' : 'ul', 'wd-md-list')
  let topItem: HTMLElement | null = null
  let nestedList: HTMLElement | null = null
  for (const entry of block.items) {
    const nested = entry.startsWith('  ')
    const item = element('li', 'wd-md-li')
    appendLines(item, (nested ? entry.slice(2) : entry).split('\n'))
    if (!nested || !topItem) {
      list.append(item)
      topItem = item
      nestedList = null
      continue
    }
    if (!nestedList) {
      nestedList = element(block.ordered ? 'ol' : 'ul', 'wd-md-list')
      topItem.append(nestedList)
    }
    nestedList.append(item)
  }
  return list
}

function blockNode(block: MarkdownBlock): HTMLElement {
  switch (block.kind) {
    case 'heading': {
      const heading = element(`h${block.level}` as 'h1', `wd-md-head wd-md-h${block.level}`)
      heading.dataset.level = String(block.level)
      heading.append(...inlineNodes(parseInline(block.text)))
      return heading
    }
    case 'paragraph': {
      const paragraph = element('p', 'wd-md-p')
      appendLines(paragraph, block.lines)
      return paragraph
    }
    case 'list':
      return listBlock(block)
    case 'quote': {
      const quote = element('blockquote', 'wd-md-quote')
      appendLines(quote, block.lines)
      return quote
    }
    case 'code': {
      const pre = element('pre', 'wd-md-pre')
      if (block.language) pre.append(element('span', 'wd-md-lang', block.language))
      pre.append(element('code', undefined, block.text))
      return pre
    }
    case 'rule':
      return element('hr', 'wd-md-rule')
  }
}

export function renderMarkdown(text: string): HTMLElement {
  const container = element('div', 'wd-md')
  bindMarkdownCopy(container, text)
  for (const block of parseMarkdown(text)) container.append(blockNode(block))
  return container
}
