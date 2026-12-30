// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy, ui, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { extractCodexRolloutEntries, isCodexRolloutContent } from '../codex-rollout.js'
import { composingKey, download, formatTime } from './format.js'
import { da } from './styles.js'

const TIMELINE_BATCH = 60
export type MessageKind = 'input' | 'thinking' | 'output' | 'tool_call' | 'tool_result' | 'unknown'

export interface MessageEntry { kind: MessageKind; title: string; text: string; callId?: string; at?: string }

export const MESSAGE_KIND_LABEL: Record<MessageKind, string> = {
  input: '输入', thinking: '思考', output: '输出', tool_call: '工具调用', tool_result: '工具结果', unknown: '其他',
}
export const MESSAGE_KINDS = Object.keys(MESSAGE_KIND_LABEL) as MessageKind[]

const KIND_NODE_CLASS: Record<MessageKind, string> = {
  input: ui.nodeInput, thinking: ui.nodeThinking, output: ui.nodeOutput,
  tool_call: ui.nodeTool, tool_result: ui.nodeTool, unknown: ui.nodeUnknown,
}
export const KIND_TEXT_CLASS: Record<MessageKind, string> = {
  input: ui.kindInput, thinking: ui.kindThinking, output: ui.kindOutput,
  tool_call: ui.kindTool, tool_result: ui.kindTool, unknown: ui.kindUnknown,
}
const KIND_CHIP_CLASS: Record<MessageKind, string> = {
  input: ui.chipOnPrimary, thinking: ui.chipOnWarning, output: ui.chipOnSuccess,
  tool_call: ui.chipOnInfo, tool_result: ui.chipOnInfo, unknown: ui.chipOnNeutral,
}

const AUTO_EXPAND_MAX_LINES = 8
const AUTO_EXPAND_MAX_CHARS = 1200
const HEAD_PREVIEW_CHARS = 48
const LONG_BODY_HEAD_CHARS = 240
export const ENTRY_PREVIEW_CHARS = 24
const EXPORT_ENTRY_CHAR_LIMIT = 65_536
const isShortEntry = (text: string): boolean =>
  text.length <= AUTO_EXPAND_MAX_CHARS && text.split('\n').length <= AUTO_EXPAND_MAX_LINES

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const unquoteJsonString = (text: string): string => {
  if (!text.startsWith('"')) return text
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'string' ? parsed : text
  } catch {
    return text
  }
}

export const extractMessageEntries = (content: unknown): MessageEntry[] | undefined => {
  if (isCodexRolloutContent(content)) {
    const codexEntries = extractCodexRolloutEntries(content)
    if (codexEntries === undefined) return undefined
    return codexEntries.map(entry => ({
      kind: entry.kind === 'other' ? 'unknown' : entry.kind,
      title: entry.title,
      text: entry.text,
      ...(entry.callId !== undefined ? { callId: entry.callId } : {}),
      ...(entry.at !== undefined ? { at: entry.at } : {}),
    }))
  }
  const state = asRecord(asRecord(content)?.state)
  if (!Array.isArray(state?.messages)) return undefined
  const entries: MessageEntry[] = []
  const tryPush = (entry: MessageEntry): void => {
    if (entry.text.trim()) entries.push(entry)
  }
  for (const rawMessage of state.messages) {
    const message = asRecord(rawMessage)
    if (!message) continue
    const parts = Array.isArray(message.contents) ? message.contents : []
    const meta = asRecord(message.additional_properties)
    const at = typeof meta?._chrys_created_at === 'string' && meta._chrys_created_at ? meta._chrys_created_at : undefined
    for (const rawPart of parts) {
      const part = asRecord(rawPart)
      if (!part) continue
      if (part.type === 'text') {
        tryPush({ kind: message.role === 'user' ? 'input' : 'output', title: message.role === 'user' ? '用户' : '助手', text: String(part.text ?? ''), ...(at ? { at } : {}) })
      } else if (part.type === 'text_reasoning') {
        tryPush({ kind: 'thinking', title: '助手', text: unquoteJsonString(String(part.protected_data ?? part.text ?? '')), ...(at ? { at } : {}) })
      } else if (part.type === 'function_call') {
        const args = typeof part.arguments === 'string' ? part.arguments : JSON.stringify(part.arguments ?? null, null, 2)
        tryPush({ kind: 'tool_call', title: String(part.name ?? 'tool'), text: args, callId: typeof part.call_id === 'string' ? part.call_id : undefined, ...(at ? { at } : {}) })
      } else if (part.type === 'function_result') {
        const items = Array.isArray(part.items) ? part.items : []
        const firstText = items.map(item => asRecord(item)).find(item => item?.type === 'text')
        tryPush({ kind: 'tool_result', title: '工具', text: String(firstText?.text ?? part.result ?? ''), callId: typeof part.call_id === 'string' ? part.call_id : undefined, ...(at ? { at } : {}) })
      } else {
        tryPush({ kind: 'unknown', title: String(part.type ?? 'unknown'), text: JSON.stringify(part, null, 2), ...(at ? { at } : {}) })
      }
    }
  }
  return entries
}

interface TimelineUnit { primary: MessageEntry; primaryAt: number; pair?: MessageEntry; pairAt?: number }

const buildTimelineUnits = (entries: MessageEntry[]): TimelineUnit[] => {
  const units: TimelineUnit[] = []
  const pendingCall = new Map<string, number>()
  entries.forEach((entry, index) => {
    if (entry.kind === 'tool_call' && entry.callId) {
      pendingCall.set(entry.callId, units.length)
      units.push({ primary: entry, primaryAt: index })
      return
    }
    if (entry.kind === 'tool_result' && entry.callId) {
      const at = pendingCall.get(entry.callId)
      if (at !== undefined) {
        units[at] = { primary: units[at].primary, primaryAt: units[at].primaryAt, pair: entry, pairAt: index }
        pendingCall.delete(entry.callId)
        return
      }
    }
    units.push({ primary: entry, primaryAt: index })
  })
  return units
}

const fenceFor = (text: string): string => {
  let longest = 0
  let run = 0
  for (const character of text) {
    if (character === '`') {
      run++
      if (run > longest) longest = run
    } else run = 0
  }
  return '`'.repeat(Math.max(3, longest + 1))
}

const buildSessionMarkdown = (entries: MessageEntry[]): string => {
  const lines: string[] = ['# 会话消息导出', '', `共 ${entries.length} 条 · ${entries.filter(entry => entry.kind === 'input').length} 轮`, '']
  let turn = 0
  let opened = false
  for (const entry of entries) {
    if (entry.kind === 'input') {
      turn++
      lines.push(`## 第 ${turn} 轮`, '')
      opened = true
    } else if (!opened) {
      lines.push('## 开场', '')
      opened = true
    }
    lines.push(`### ${MESSAGE_KIND_LABEL[entry.kind]} · ${entry.title}${entry.at ? ` · ${formatTime(entry.at)}` : ''}`, '')
    const text = entry.text.length > EXPORT_ENTRY_CHAR_LIMIT
      ? `${entry.text.slice(0, EXPORT_ENTRY_CHAR_LIMIT)}\n…（超长截断：原文共 ${entry.text.length} 字符）`
      : entry.text
    const fence = fenceFor(text)
    lines.push(fence, text, fence, '')
  }
  return lines.join('\n')
}


export interface MessageView {
  expandAll: HTMLButtonElement
  collapseAll: HTMLButtonElement
  exportButton: HTMLButtonElement
  filterBar: HTMLDivElement
  flow: HTMLDivElement
  scrubber: HTMLDivElement
  focusEntry: (at: number) => void
  entryState: (at: number) => { off: boolean; focused: boolean }
}

export const renderMessageView = (entries: MessageEntry[], options: {
  kinds?: string[]; query?: string; exportBase: string;
  onStateChange?: (state: { kinds: MessageKind[]; query: string }) => void;
}): MessageView => {
  const flow = document.createElement('div')
  flow.className = da.msgFlow
  const scrubber = document.createElement('div')
  scrubber.className = da.scrubber
  const visible = new Set<MessageKind>(MESSAGE_KINDS)
  if (options.kinds) {
    const allowed = new Set(options.kinds.filter((kind): kind is MessageKind => (MESSAGE_KINDS as string[]).includes(kind)))
    for (const kind of MESSAGE_KINDS) if (!allowed.has(kind)) visible.delete(kind)
  }
  const units = buildTimelineUnits(entries)
  const unitOfEntry = new Map<number, TimelineUnit>()
  for (const unit of units) {
    unitOfEntry.set(unit.primaryAt, unit)
    if (unit.pairAt !== undefined) unitOfEntry.set(unit.pairAt, unit)
  }
  const expanded = entries.map(entry => isShortEntry(entry.text))
  const counts = new Map<MessageKind, number>()
  for (const entry of entries) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1)
  let renderedCount = TIMELINE_BATCH
  const paintChips: Array<() => void> = []
  let query = options.query ?? ''
  let selectedAt: number | undefined
  const emitState = () => options.onStateChange?.({ kinds: [...visible], query })
  const matches = (entry: MessageEntry): boolean => {
    if (!query) return true
    const needle = query.toLowerCase()
    return entry.text.toLowerCase().includes(needle) || entry.title.toLowerCase().includes(needle)
  }
  const shownMembers = (unit: TimelineUnit): Array<{ entry: MessageEntry; at: number }> => {
    const members: Array<{ entry: MessageEntry; at: number }> = [{ entry: unit.primary, at: unit.primaryAt }]
    if (unit.pair !== undefined && unit.pairAt !== undefined) members.push({ entry: unit.pair, at: unit.pairAt })
    return members.filter(member => visible.has(member.entry.kind) && matches(member.entry))
  }
  const highlightText = (target: HTMLElement, text: string, focus = false): void => {
    if (!query) {
      target.textContent = text
      return
    }
    const lower = text.toLowerCase()
    const needle = query.toLowerCase()
    let cursor = 0
    for (;;) {
      const hit = lower.indexOf(needle, cursor)
      if (hit < 0) {
        target.append(document.createTextNode(text.slice(cursor)))
        return
      }
      if (hit > cursor) target.append(document.createTextNode(text.slice(cursor, hit)))
      const markSpan = document.createElement('span')
      markSpan.className = focus ? `${ui.mark} ${da.markFocus}` : ui.mark
      markSpan.textContent = text.slice(hit, hit + needle.length)
      target.append(markSpan)
      cursor = hit + needle.length
    }
  }
  const entryTurns: number[] = []
  {
    let turnNo = 0
    entries.forEach((entry, index) => {
      if (entry.kind === 'input') turnNo++
      entryTurns[index] = turnNo
    })
  }

  const filterBar = document.createElement('div')
  filterBar.className = da.viewerBar
  const noteSpan = Object.assign(document.createElement('span'), { className: ui.note })
  for (const [kind, count] of counts) {
    const chip = document.createElement('button')
    chip.type = 'button'
    const paint = () => {
      const on = visible.has(kind)
      chip.className = on ? `${ui.chip} ${KIND_CHIP_CLASS[kind]}` : ui.chip
      chip.textContent = `${on ? '✓' : '✗'} ${MESSAGE_KIND_LABEL[kind]} ${count}`
      chip.setAttribute('aria-pressed', String(on))
    }
    paint()
    paintChips.push(paint)
    chip.addEventListener('click', () => {
      if (visible.has(kind)) visible.delete(kind)
      else visible.add(kind)
      paint()
      renderList()
      emitState()
    })
    filterBar.append(chip)
  }
  filterBar.append(noteSpan)
  const searchGroup = document.createElement('div')
  searchGroup.className = da.searchGroup
  const hitNav = document.createElement('div')
  hitNav.className = da.hitNav
  const hitLabel = Object.assign(document.createElement('span'), { className: ui.note })
  const stepHit = (delta: 1 | -1): void => {
    const hits = units.filter(unit => shownMembers(unit).length > 0)
    if (!hits.length) return
    const current = hits.findIndex(unit => unit.primaryAt === selectedAt)
    const next = current < 0 ? (delta === 1 ? 0 : hits.length - 1) : (current + delta + hits.length) % hits.length
    const unit = hits[next]
    selectedAt = unit.primaryAt
    revealUnit(unit)
    emitState()
  }
  const hitPrev = document.createElement('button')
  hitPrev.type = 'button'
  hitPrev.textContent = '‹'
  hitPrev.setAttribute('aria-label', '上一个命中')
  hitPrev.addEventListener('click', () => stepHit(-1))
  const hitNext = document.createElement('button')
  hitNext.type = 'button'
  hitNext.textContent = '›'
  hitNext.setAttribute('aria-label', '下一个命中')
  hitNext.addEventListener('click', () => stepHit(1))
  hitNav.append(hitPrev, hitLabel, hitNext)
  searchGroup.append(hitNav)
  const searchBox = document.createElement('input')
  searchBox.type = 'search'
  searchBox.className = ui.searchInput
  searchBox.placeholder = '搜索消息…'
  searchBox.setAttribute('aria-label', '搜索消息')
  searchBox.addEventListener('input', () => {
    query = searchBox.value
    const hits = query ? units.filter(unit => shownMembers(unit).length > 0) : []
    selectedAt = hits.length ? hits[0].primaryAt : undefined
    renderList()
    emitState()
  })
  searchBox.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || composingKey(event)) return
    event.preventDefault()
    stepHit(event.shiftKey ? -1 : 1)
  })
  searchBox.value = query
  searchGroup.append(searchBox)
  filterBar.append(searchGroup)

  const expandAll = document.createElement('button')
  expandAll.type = 'button'
  expandAll.className = ui.buttonSecondary
  expandAll.textContent = '全部展开'
  expandAll.addEventListener('click', () => {
    expanded.fill(true)
    renderList()
  })
  const collapseAll = document.createElement('button')
  collapseAll.type = 'button'
  collapseAll.className = ui.buttonSecondary
  collapseAll.textContent = '全部收缩'
  collapseAll.addEventListener('click', () => {
    expanded.fill(false)
    renderList()
  })
  const exportButton = document.createElement('button')
  exportButton.type = 'button'
  exportButton.className = ui.buttonSecondary
  exportButton.textContent = '导出 Markdown'
  exportButton.addEventListener('click', () => download(options.exportBase, 'text/markdown', buildSessionMarkdown(entries)))

  const bindMessage = (element: HTMLElement, entry: MessageEntry) => {
    textCopy([
      { label: '复制消息', copy: entry.text },
      { label: '复制完整会话',
        copy: () => entries.map(item => MESSAGE_KIND_LABEL[item.kind] + '\n' + item.text).join('\n\n') },
    ])(element)
  }
  const bodyBlock = (entry: MessageEntry, focus: boolean): HTMLElement => {
    const mono = entry.kind === 'tool_call' || entry.kind === 'tool_result'
    const body = document.createElement('div')
    body.className = mono ? `${ui.msgBody} ${ui.msgBodyMono}` : ui.msgBody
    if (isShortEntry(entry.text)) {
      highlightText(body, entry.text, focus)
      return body
    }
    highlightText(body, entry.text.slice(0, LONG_BODY_HEAD_CHARS), focus)
    const rest = document.createElement('div')
    rest.className = da.msgRest
    const restBody = document.createElement('div')
    restBody.className = mono ? `${ui.msgBodyMono} ${da.msgRestBody}` : da.msgRestBody
    highlightText(restBody, entry.text.slice(LONG_BODY_HEAD_CHARS), focus)
    rest.append(restBody)
    let restOpen = false
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = da.bodyToggle
    const paintToggle = () => {
      rest.classList.toggle('is-open', restOpen)
      toggle.textContent = restOpen ? '收起' : `展开全部（${entry.text.length} 字符）`
    }
    paintToggle()
    toggle.addEventListener('click', () => {
      restOpen = !restOpen
      paintToggle()
    })
    const wrap = document.createElement('div')
    wrap.style.display = 'grid'
    wrap.style.gap = '2px'
    wrap.style.minWidth = '0'
    wrap.append(body, rest, toggle)
    return wrap
  }

  const renderRow = (unit: TimelineUnit, focus: boolean): HTMLElement => {
    const shown = shownMembers(unit)
    const head = shown[0]
    const row = document.createElement('div')
    row.className = focus ? `${da.msgRow} ${da.msgRowFocus}` : da.msgRow
    row.dataset.at = String(unit.primaryAt)
    const dot = document.createElement('span')
    dot.className = `${da.msgDot} ${KIND_NODE_CLASS[head.entry.kind]}`
    dot.setAttribute('aria-hidden', 'true')
    const mainBox = document.createElement('div')
    mainBox.style.minWidth = '0'
    const firstLine = head.entry.text.split('\n').find(line => line.trim()) ?? ''
    const kindRow = document.createElement('div')
    bindMessage(kindRow, head.entry)
    kindRow.className = da.msgKindRow
    kindRow.setAttribute('aria-expanded', String(expanded[head.at]))
    kindRow.setAttribute('aria-label', `${MESSAGE_KIND_LABEL[head.entry.kind]} ${head.entry.title} ${head.at + 1}`)
    const kindSpan = document.createElement('span')
    kindSpan.className = `${ui.msgKind} ${KIND_TEXT_CLASS[head.entry.kind]}`
    kindSpan.textContent = MESSAGE_KIND_LABEL[head.entry.kind]
    const titleSpan = document.createElement('span')
    titleSpan.className = `${ui.msgTitle} ${da.msgTitle}`
    titleSpan.title = head.entry.title
    highlightText(titleSpan, head.entry.title, focus)
    kindRow.append(kindSpan, titleSpan)
    if (!expanded[head.at] && !isShortEntry(head.entry.text)) {
      const previewSpan = document.createElement('span')
      previewSpan.className = ui.msgPreview
      highlightText(previewSpan, `${firstLine.slice(0, HEAD_PREVIEW_CHARS)}${firstLine.length > HEAD_PREVIEW_CHARS ? '…' : ''}`, focus)
      kindRow.append(previewSpan)
    }
    if (head.entry.at) {
      kindRow.append(Object.assign(document.createElement('span'), { className: da.msgTime, textContent: formatTime(head.entry.at) }))
    }
    const copyButton = document.createElement('button')
    copyButton.type = 'button'
    copyButton.className = ui.msgCopy
    copyButton.textContent = '复制'
    copyButton.setAttribute('aria-label', `复制 ${MESSAGE_KIND_LABEL[head.entry.kind]} ${head.entry.title} ${head.at + 1}`)
    copyButton.addEventListener('click', () => {
      void writeClipboardText(head.entry.text).then(() => {
        copyButton.textContent = '已复制'
        setTimeout(() => { if (copyButton.isConnected) copyButton.textContent = '复制' }, 1200)
      }, () => { copyButton.textContent = '复制失败' })
    })
    kindRow.append(copyButton)
    kindRow.addEventListener('click', event => {
      if (event.target instanceof Node && copyButton.contains(event.target)) return
      expanded[head.at] = !expanded[head.at]
      renderList()
    })
    mainBox.append(kindRow)
    if (shown.length === 2) {
      const toolBlock = document.createElement('div')
      toolBlock.className = da.toolBlock
      const section = (title: string, member: { entry: MessageEntry; at: number }): void => {
        const headEl = document.createElement('div')
        headEl.className = da.toolBlockHead
        bindMessage(headEl, member.entry)
        headEl.textContent = title
        headEl.setAttribute('aria-expanded', String(expanded[member.at]))
        headEl.addEventListener('click', () => {
          expanded[member.at] = !expanded[member.at]
          renderList()
        })
        toolBlock.append(headEl)
        if (expanded[member.at]) toolBlock.append(bodyBlock(member.entry, focus))
      }
      section('参数', shown[0])
      section('结果', shown[1])
      mainBox.append(toolBlock)
    } else if (expanded[head.at]) {
      mainBox.append(bodyBlock(head.entry, focus))
    }
    row.append(dot, mainBox)
    return row
  }

  const renderList = (): void => {
    const items: HTMLElement[] = []
    const visibleUnits: TimelineUnit[] = []
    let visibleTotal = 0
    let rowCount = 0
    let lastTurn = 0
    units.forEach(unit => {
      const shown = shownMembers(unit)
      if (!shown.length) return
      visibleTotal++
      visibleUnits.push(unit)
      if (rowCount >= renderedCount) return
      const turn = entryTurns[unit.primaryAt] ?? 0
      if (turn !== lastTurn) {
        const turnHead = document.createElement('div')
        turnHead.className = ui.turnHead
        turnHead.textContent = `第 ${turn} 轮`
        items.push(turnHead)
        lastTurn = turn
      }
      rowCount++
      items.push(renderRow(unit, selectedAt === unit.primaryAt))
    })
    if (!rowCount) items.push(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '当前筛选下没有消息' }))
    if (visibleTotal > rowCount) {
      const more = document.createElement('button')
      more.type = 'button'
      more.className = ui.buttonSecondary
      more.textContent = `显示更多（还有 ${visibleTotal - rowCount} 条）`
      more.addEventListener('click', () => {
        renderedCount += TIMELINE_BATCH
        renderList()
      })
      items.push(more)
    }
    noteSpan.textContent = query ? `共 ${entries.length} 条 · 命中 ${visibleTotal} 条` : `共 ${entries.length} 条`
    flow.replaceChildren(...items)
    const dots: HTMLElement[] = []
    visibleUnits.forEach((unit, index) => {
      const dot = document.createElement('button')
      dot.type = 'button'
      dot.className = selectedAt === unit.primaryAt ? `${da.scrubDot} ${da.scrubDotOn}` : da.scrubDot
      dot.style.top = visibleUnits.length <= 1 ? '50%' : `${(index / (visibleUnits.length - 1)) * 100}%`
      dot.title = `${MESSAGE_KIND_LABEL[shownMembers(unit)[0].entry.kind]} · ${index + 1}/${visibleUnits.length}`
      dot.setAttribute('aria-label', dot.title)
      dot.addEventListener('click', () => {
        selectedAt = unit.primaryAt
        revealUnit(unit)
        emitState()
      })
      dots.push(dot)
    })
    scrubber.replaceChildren(...dots)
    const hitIndex = visibleUnits.findIndex(unit => unit.primaryAt === selectedAt)
    hitLabel.textContent = `${hitIndex < 0 ? 0 : hitIndex + 1}/${visibleUnits.length}`
    hitNav.style.display = query ? '' : 'none'
  }

  const revealUnit = (unit: TimelineUnit): void => {
    let ordinal = 0
    for (const candidate of units) {
      if (!shownMembers(candidate).length) continue
      if (candidate === unit) {
        renderedCount = Math.max(renderedCount, ordinal + 1)
        break
      }
      ordinal++
    }
    renderList()
    flow.querySelector<HTMLElement>(`[data-at="${unit.primaryAt}"]`)?.scrollIntoView({ block: 'start' })
  }

  const focusEntry = (at: number): void => {
    if (query) {
      query = ''
      searchBox.value = ''
    }
    if (!visible.has(entries[at].kind)) {
      visible.add(entries[at].kind)
      for (const paint of paintChips) paint()
    }
    expanded[at] = true
    const unit = unitOfEntry.get(at)
    if (unit) {
      selectedAt = unit.primaryAt
      revealUnit(unit)
    } else {
      renderList()
    }
    emitState()
  }

  const entryState = (at: number): { off: boolean; focused: boolean } => {
    const unit = unitOfEntry.get(at)
    return {
      off: !(visible.has(entries[at].kind) && matches(entries[at])),
      focused: unit !== undefined && selectedAt === unit.primaryAt,
    }
  }

  renderList()
  return { expandAll, collapseAll, exportButton, filterBar, flow, scrubber, focusEntry, entryState }
}
