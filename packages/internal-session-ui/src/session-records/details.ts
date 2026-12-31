// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { prefersReducedMotion, textCopy, ui, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { da, ensureDetailStyles } from './styles.js'
import { download, formatDate, formatTime, formatTokens } from './format.js'
import {
  ENTRY_PREVIEW_CHARS, KIND_TEXT_CLASS, MESSAGE_KIND_LABEL, MESSAGE_KINDS,
  extractMessageEntries, renderMessageView, type MessageEntry, type MessageKind, type MessageView,
} from './timeline.js'
import type {
  DataFreshness, DataRecordBody, DataRecordSummary, ProductBlock, RecordViewState,
  SessionTreeChild, SessionTreeNode,
} from './types.js'

const OBJECT_CACHE_MAX_ENTRIES = 64
const OBJECT_CACHE_MAX_BYTES = 32 * 1024 * 1024

type ContentChild = Extract<SessionTreeChild, { kind: 'content' }>

const humanizeBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} 字节`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

const humanizeDuration = (from: string, to: string): string => {
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds < 60) return `${seconds}秒`
  return `${Math.floor(seconds / 60)}分${seconds % 60}秒`
}

const safeFilePart = (value: string): string => value.replace(/[^\w.-]+/g, '-')

export function createRecordDetails(
  { options, mountedSignal, userNames, displayTeam }: RecordViewState,
  container: HTMLElement, listRoot: HTMLElement, deepLinkNote: HTMLElement, blocks: Map<string, ProductBlock>,
) {
  const { call, describeError, hashPrefix: HASH_PREFIX } = options
  const personal = options.scope === 'personal' ? options : undefined
  const routeParts = () => personal ? personal.routeParts() : []
  const listHash = () => personal ? `${HASH_PREFIX}?${routeParts().join('&')}` : HASH_PREFIX
  const detailSParam = (product: string, key: string) => `${encodeURIComponent(product)}/${encodeURIComponent(key)}`
  const detailHash = (product: string, key: string) => `${HASH_PREFIX}?${[...routeParts(), `s=${detailSParam(product, key)}`].join('&')}`

  const objectCache = new Map<string, { content: unknown; truncated?: boolean; bytes: number }>()
  const loadObject = async (objectRef: string, signal: AbortSignal): Promise<{ content: unknown; truncated?: boolean }> => {
    const cached = objectCache.get(objectRef)
    if (cached !== undefined) return cached
    const object = await call('objects.get', { object_id: objectRef }, signal)
    if (!('content' in object)) throw new Error('会话记录响应缺少对象内容')
    const { content, truncated, bytes } = object
    const loaded = { content, truncated, bytes }
    let totalBytes = 0
    for (const entry of objectCache.values()) totalBytes += entry.bytes
    while (objectCache.size >= OBJECT_CACHE_MAX_ENTRIES
      || (totalBytes + loaded.bytes > OBJECT_CACHE_MAX_BYTES && objectCache.size > 0)) {
      const oldest = objectCache.keys().next().value as string
      totalBytes -= objectCache.get(oldest)?.bytes ?? 0
      objectCache.delete(oldest)
    }
    objectCache.set(objectRef, loaded)
    return loaded
  }

  type DetailRecord = DataRecordBody & Partial<DataFreshness> & { user_name?: string; preview?: string }
  const LIST_VIEW = ''
  const MAX_DETAIL_VIEWS = 6
  const detailViews = new Map<string, { root: HTMLDivElement; controller: AbortController }>()
  const knownBodies = new Map<string, DetailRecord>()
  const viewStack: string[] = []

  const showView = (viewKey: string) => {
    listRoot.style.display = viewKey === LIST_VIEW ? '' : 'none'
    for (const [key, view] of detailViews) view.root.style.display = key === viewKey ? '' : 'none'
  }
  const landOn = (viewKey: string) => {
    const pos = viewStack.lastIndexOf(viewKey)
    if (pos < 0) viewStack.push(viewKey)
    else if (pos < viewStack.length - 1) viewStack.splice(pos + 1)
    showView(viewKey)
  }

  const forgetDeepLinkNote = () => {
    deepLinkNote.textContent = ''
    deepLinkNote.className = ui.note
  }
  const parseHash = (): { viewKey: string; product: string; key: string; kinds?: string[]; query?: string } | 'list' | null => {
    const raw = location.hash
    if (!raw || raw === HASH_PREFIX || (personal && raw.startsWith(`${HASH_PREFIX}?`) && !new URLSearchParams(raw.split('?')[1]).has('s'))) {
      forgetDeepLinkNote()
      return 'list'
    }
    if (!raw.startsWith(`${HASH_PREFIX}?`)) return null
    const search = raw.slice(HASH_PREFIX.length + 1)
    const s = /(?:^|&)s=([^&]*)/.exec(search)?.[1] ?? ''
    const slash = s.indexOf('/')
    const decodePart = (value: string): string | undefined => {
      try {
        return decodeURIComponent(value)
      } catch (error) {
        deepLinkNote.textContent = `详情链接无法解码（${failureMessage(error)}），已按列表视图打开。`
        deepLinkNote.className = `${ui.note} error`
        return undefined
      }
    }
    const product = slash > 0 ? decodePart(s.slice(0, slash)) : ''
    const key = product ? decodePart(s.slice(slash + 1)) : ''
    if (!product || !key) {
      if (product !== undefined && key !== undefined) {
        deepLinkNote.textContent = '详情链接缺少有效的 s 参数，已按列表视图打开。'
        deepLinkNote.className = `${ui.note} error`
      }
      return 'list'
    }
    forgetDeepLinkNote()
    const params = new URLSearchParams(search)
    const kinds = params.get('k')
    const query = params.get('q')
    return {
      viewKey: s, product, key,
      ...(kinds ? { kinds: kinds.split(',') } : {}), ...(query ? { query } : {}),
    }
  }

  const renderFromHash = () => {
    const target = parseHash()
    if (target === null) return
    landOn(target === 'list' ? LIST_VIEW : target.viewKey)
    if (target === 'list') return
    const existing = detailViews.get(target.viewKey)
    if (existing) {
      knownBodies.delete(target.viewKey)
      detailViews.delete(target.viewKey)
      detailViews.set(target.viewKey, existing)
      return
    }
    buildDetailView(target)
  }

  const openRecord = (block: ProductBlock, record: DataRecordSummary) => {
    knownBodies.set(detailSParam(block.product.id, record.session_id), record)
    location.hash = detailHash(block.product.id, record.session_id)
  }

  const itemFor = async (product: string, key: string, signal: AbortSignal): Promise<DetailRecord> => {
    const record = await call('items.get', { product, key }, signal)
    if (typeof record.session_id !== 'string' || !record.object || !record.index) throw new Error('会话记录响应缺少记录体')
    return record
  }

  const buildDetailView = (target: { viewKey: string; product: string; key: string; kinds?: string[]; query?: string }) => {
    ensureDetailStyles(container)
    const root = document.createElement('div')
    root.className = `${ui.list} da-detail`
    const back = document.createElement('button')
    back.type = 'button'
    back.className = `${ui.buttonSecondary} ${da.back}`
    back.textContent = '←'
    back.title = '返回列表'
    back.setAttribute('aria-label', '返回列表')
    back.addEventListener('click', () => {
      if (viewStack.length > 1) history.back()
      else location.hash = listHash()
    })
    const heading = Object.assign(document.createElement('strong'), { textContent: '会话详情' })
    const freshNote = Object.assign(document.createElement('span'), { className: ui.note })
    const bodyBox = document.createElement('div')
    bodyBox.className = `${ui.list} ${da.detailBody}`
    const toTop = document.createElement('button')
    toTop.type = 'button'
    toTop.className = da.toTop
    toTop.textContent = '回到顶部'
    toTop.setAttribute('aria-label', '回到详情顶部')
    toTop.addEventListener('click', () => {
      const behavior = prefersReducedMotion() ? 'auto' : 'smooth'
      bodyBox.scrollTo({ top: 0, behavior })
    })
    const topHeader = document.createElement('div')
    topHeader.className = 'da-detail-top'
    topHeader.append(back, heading, freshNote)
    root.append(topHeader, bodyBox, toTop)
    const controller = new AbortController()
    const detailSignal = AbortSignal.any([mountedSignal, controller.signal])
    const fitDetailBody = (): void => {
      if (!bodyBox.isConnected) return
      bodyBox.style.maxHeight = `${Math.max(window.innerHeight - bodyBox.getBoundingClientRect().top, 240)}px`
      const overflow = container.ownerDocument.documentElement.scrollHeight - window.innerHeight
      if (overflow > 0) bodyBox.style.maxHeight = `${Math.max(parseFloat(bodyBox.style.maxHeight) - overflow - 1, 240)}px`
    }
    const onViewportResize = (): void => fitDetailBody()
    window.addEventListener('resize', onViewportResize)
    detailSignal.addEventListener('abort', () => window.removeEventListener('resize', onViewportResize), { once: true })
    detailViews.set(target.viewKey, { root, controller })
    while (detailViews.size > MAX_DETAIL_VIEWS) {
      const oldest = detailViews.keys().next().value as string
      if (oldest === target.viewKey) break
      const evicted = detailViews.get(oldest)!
      evicted.controller.abort()
      evicted.root.remove()
      detailViews.delete(oldest)
    }
    container.append(root)
    fitDetailBody()
    landOn(target.viewKey)
    const fill = async () => {
      bodyBox.replaceChildren(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '详情加载中…' }))
      try {
        const block = blocks.get(target.product)
        if (!block) throw new Error(`产品 ${target.product} 不在当前产品清单中，请返回列表刷新后重试。`)
        const known = knownBodies.get(target.viewKey)
        const record = known ?? await itemFor(target.product, target.key, detailSignal)
        knownBodies.delete(target.viewKey)
        if (detailSignal.aborted) return
        if (personal) {
          const resume = document.createElement('button')
          resume.type = 'button'
          resume.className = `${ui.buttonPrimary} da-detail-continue`
          resume.textContent = '继续会话'
          resume.addEventListener('click', () => personal.openContinue(record))
          topHeader.append(resume)
        }
        heading.textContent = `会话详情：${record.preview?.slice(0, 48) || formatTime(record.started_at)}`
        heading.title = record.session_id
        if (record.data_fresh_through) {
          freshNote.textContent = `数据同步至 ${formatTime(record.data_fresh_through)}${record.stale ? '（滞后）' : ''}`
        }
        fitDetailBody()
        back.textContent = record.lineage ? '↩' : '←'
        const backLabel = record.lineage ? '返回上级会话' : '返回列表'
        back.title = backLabel
        back.setAttribute('aria-label', backLabel)
        const strip = document.createElement('div')
        strip.className = da.metaStrip
        const metaChip = (label: string, value: string, tone?: 'primary' | 'info'): void => {
          const chip = document.createElement('div')
          chip.className = tone ? `${da.metaChip} ${tone === 'primary' ? da.chipTonePrimary : da.chipToneInfo}` : da.metaChip
          chip.append(
            Object.assign(document.createElement('span'), { textContent: label }),
            Object.assign(document.createElement('span'), { textContent: value }),
          )
          strip.append(chip)
        }
        metaChip('日期', formatDate(record.started_at), 'primary')
        if (record.ended_at) metaChip('时长', humanizeDuration(record.started_at, record.ended_at))
        if (record.index.model) metaChip('模型', record.index.model, 'info')
        if (record.total_tokens !== undefined) metaChip('Tokens', formatTokens(record.total_tokens))
        if (record.index.tools.length) metaChip('工具种类', String(new Set(record.index.tools).size))
        metaChip('对象', humanizeBytes(record.object.bytes))
        const overview = document.createElement('div')
        overview.className = da.block
        const overviewHead = document.createElement('div')
        overviewHead.className = da.overviewHead
        overviewHead.append(Object.assign(document.createElement('span'), { className: da.overviewTitle, textContent: '概要' }))
        const statsRow = document.createElement('div')
        statsRow.className = da.statGrid
        const collapse = document.createElement('button')
        collapse.type = 'button'
        collapse.className = da.collapse
        collapse.textContent = '收起统计'
        collapse.setAttribute('aria-expanded', 'true')
        collapse.addEventListener('click', () => {
          const shown = statsRow.hidden
          statsRow.hidden = !shown
          collapse.textContent = shown ? '收起统计' : '展开统计'
          collapse.setAttribute('aria-expanded', String(shown))
        })
        overviewHead.append(collapse)
        overview.append(overviewHead, strip, statsRow)
        if (record.message_stats) {
          const stats = record.message_stats
          const cards: Array<[string, number, string?]> = [
            ['消息总数', stats.total],
            ['输入', stats.input, ui.nodeInput],
            ['思考', stats.thinking, ui.nodeThinking],
            ['输出', stats.output, ui.nodeOutput],
            ['工具调用', stats.tool_call, ui.nodeTool],
            ['工具结果', stats.tool_result, ui.nodeTool],
            ['其他', stats.other, ui.nodeUnknown],
            ['轮次', stats.turns],
          ]
          for (const [label, value, tone] of cards) {
            const card = document.createElement('div')
            card.className = da.statCard
            const caption = Object.assign(document.createElement('span'), { className: da.statLabel, textContent: label })
            if (tone) {
              const dot = document.createElement('i')
              dot.className = `${da.statDot} ${tone}`
              dot.setAttribute('aria-hidden', 'true')
              caption.append(dot)
            }
            card.append(Object.assign(document.createElement('span'), { className: da.statValue, textContent: String(value) }), caption)
            statsRow.append(card)
          }
        } else {
          statsRow.append(Object.assign(document.createElement('p'), {
            className: record.message_stats_error ? `${ui.note} error` : ui.note,
            textContent: record.message_stats_error ? `消息统计富化失败：${record.message_stats_error}` : '消息统计富化中…',
          }))
        }
        const meta = metaBlock(record)
        const detail = document.createElement('div')
        detail.className = da.block
        const detailHead = document.createElement('div')
        detailHead.className = da.detailHead
        const detailTitle = document.createElement('strong')
        detailTitle.className = da.detailTitle
        const detailOps = document.createElement('div')
        detailOps.className = da.detailOps
        detailHead.append(detailTitle, detailOps)
        const detailFilters = document.createElement('div')
        detailFilters.className = da.detailFilters
        detailFilters.hidden = true
        const split = document.createElement('div')
        split.className = da.detailSplit
        detail.append(detailHead, detailFilters, split)
        bodyBox.replaceChildren(overview, meta, detail)
        renderTree(block, record, split, {
          signal: detailSignal,
          kinds: target.kinds,
          query: target.query,
          onContentPaint: fitDetailBody,
          chrome: { title: detailTitle, ops: detailOps, filters: detailFilters },
          onMessageState: state => {
            if (viewStack[viewStack.length - 1] !== target.viewKey) return
            const parts = [...routeParts(), `s=${target.viewKey}`]
            if (!MESSAGE_KINDS.every(kind => state.kinds.includes(kind))) parts.push(`k=${state.kinds.join(',')}`)
            if (state.query) parts.push(`q=${encodeURIComponent(state.query)}`)
            history.replaceState(null, '', `${HASH_PREFIX}?${parts.join('&')}`)
          },
        })
      } catch (error) {
        if (detailSignal.aborted) return
        const retry = document.createElement('button')
        retry.type = 'button'
        retry.className = ui.button
        retry.textContent = '重试'
        retry.addEventListener('click', () => void fill())
        bodyBox.replaceChildren(
          Object.assign(document.createElement('span'), { className: `${ui.note} error`, textContent: describeError(error) }),
          retry,
        )
      }
    }
    void fill()
  }

  const metaBlock = (record: DetailRecord): HTMLElement => {
    const identity: Array<[string, string, string?]> = personal ? [] : [
      ['用户', (record.user_name ?? userNames.get(record.user_id))
        ? `${record.user_name ?? userNames.get(record.user_id)}（${record.user_id.slice(0, 8)}…）` : record.user_id, record.user_id],
      ['团队', displayTeam(record.team_id)],
    ]
    const groups: Array<{ title: string; rows: Array<[string, string, string?]> }> = [
      {
        title: '会话', rows: [
          ['会话ID', record.session_id], ...identity,
          ['开始时间', formatTime(record.started_at)], ...(record.ended_at ? [['结束时间', formatTime(record.ended_at)] as [string, string]] : []),
          ['检查点', record.checkpoint_reason], ['快照', record.snapshot_id],
          ...(record.lineage ? [['来源会话', record.lineage.parent_session_id] as [string, string]] : []),
        ],
      },
      {
        title: '索引', rows: [
          ['模型', record.index.model ?? '—'], ['工具种类', record.index.tools.join('、') || '未提取'],
          ['提交', record.index.commits.join('、') || '—'], ['PR', record.index.pull_requests.join('、') || '—'],
        ],
      },
      {
        title: '对象', rows: [
          ['对象引用', record.object.ref], ['内容摘要', `${record.object.sha256.slice(0, 16)}…`, record.object.sha256],
          ['内容大小', `${record.object.bytes} 字节`], ['格式版本', `v${record.object.format_version}`],
        ],
      },
    ]
    const block = document.createElement('div')
    block.className = da.block
    const head = document.createElement('div')
    head.className = da.overviewHead
    head.append(Object.assign(document.createElement('span'), { className: da.overviewTitle, textContent: '元数据' }))
    const collapse = document.createElement('button')
    collapse.type = 'button'
    collapse.className = da.collapse
    collapse.textContent = '展开明细'
    collapse.setAttribute('aria-expanded', 'false')
    collapse.addEventListener('click', () => {
      const shown = grid.hidden
      grid.hidden = !shown
      collapse.textContent = shown ? '收起明细' : '展开明细'
      collapse.setAttribute('aria-expanded', String(shown))
    })
    head.append(collapse)
    block.append(head)
    const grid = document.createElement('div')
    grid.className = da.metaGrid
    grid.hidden = true
    for (const group of groups) {
      grid.append(Object.assign(document.createElement('div'), { className: da.metaCaption, textContent: group.title }))
      for (const [name, value, copyValue] of group.rows) {
        const row = document.createElement('div')
        row.className = da.metaRow
        const valueSpan = Object.assign(document.createElement('span'), { className: da.metaValue, textContent: value, title: value })
        textCopy([{ label: '复制' + name, copy: copyValue ?? value }], { preview: copyValue !== undefined || undefined })(valueSpan)
        row.append(Object.assign(document.createElement('span'), { className: da.metaName, textContent: name }), valueSpan)
        if (value.length > 32 || copyValue !== undefined) {
          const copy = document.createElement('button')
          copy.type = 'button'
          copy.className = da.copy
          copy.textContent = '复制'
          copy.setAttribute('aria-label', `复制 ${name}`)
          copy.addEventListener('click', () => {
            void writeClipboardText(copyValue ?? value).then(() => { copy.textContent = '已复制' }, () => { copy.textContent = '复制失败' })
            setTimeout(() => { if (copy.isConnected) copy.textContent = '复制' }, 1200)
          })
          row.append(copy)
        }
        grid.append(row)
      }
    }
    block.append(grid)
    return block
  }

  const renderTree = (block: ProductBlock, record: DataRecordBody, split: HTMLDivElement,
    nav: { signal: AbortSignal; kinds?: string[]; query?: string;
      onContentPaint: () => void;
      chrome: { title: HTMLElement; ops: HTMLElement; filters: HTMLElement };
      onMessageState: (state: { kinds: MessageKind[]; query: string }) => void }) => {
    const { chrome } = nav
    const aside = document.createElement('aside')
    aside.className = da.detailAside
    const viewer = document.createElement('div')
    viewer.className = da.detailViewer
    split.append(aside, viewer)
    aside.textContent = '树加载中…'

    const entryList = document.createElement('div')
    entryList.className = da.entryList
    let messageView: MessageView | undefined
    let currentEntries: MessageEntry[] | undefined

    const paintEntryList = (): void => {
      const view = messageView
      const source = currentEntries
      if (!view || !source?.length) {
        entryList.replaceChildren(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '无消息条目' }))
        return
      }
      entryList.replaceChildren(...source.map((entry, index) => {
        const item = document.createElement('button')
        item.type = 'button'
        const state = view.entryState(index)
        item.className = state.off ? `${da.entryItem} ${da.entryItemOff}` : da.entryItem
        item.dataset.at = String(index)
        item.setAttribute('aria-label', `第${index + 1}条 ${MESSAGE_KIND_LABEL[entry.kind]}`)
        if (state.focused) item.setAttribute('aria-current', 'true')
        const firstLine = entry.text.split('\n').find(line => line.trim()) ?? ''
        item.append(
          Object.assign(document.createElement('span'), { className: da.entryNo, textContent: String(index + 1) }),
          Object.assign(document.createElement('span'), { className: `${da.entryKind} ${KIND_TEXT_CLASS[entry.kind]}`, textContent: MESSAGE_KIND_LABEL[entry.kind] }),
          Object.assign(document.createElement('span'), {
            className: da.entryPreview,
            textContent: `${firstLine.slice(0, ENTRY_PREVIEW_CHARS)}${firstLine.length > ENTRY_PREVIEW_CHARS ? '…' : ''}`,
          }))
        item.addEventListener('click', () => view.focusEntry(index))
        return item
      }))
    }

    let loadSeq = 0
    let activeController: AbortController | undefined

    const preview = async (owner: SessionTreeNode, child: ContentChild, initial: boolean): Promise<void> => {
      const seq = ++loadSeq
      activeController?.abort()
      const controller = new AbortController()
      activeController = controller
      const forwardAbort = () => controller.abort()
      nav.signal.addEventListener('abort', forwardAbort, { once: true })
      const isMain = child.sha256 === owner.summary.object.sha256
      const objectId = isMain ? owner.summary.object.ref : child.sha256
      chrome.title.textContent = `${child.channel} · ${child.sha256.slice(0, 16)}…`
      chrome.ops.replaceChildren()
      chrome.filters.replaceChildren()
      chrome.filters.hidden = true
      const cancel = document.createElement('button')
      cancel.type = 'button'
      cancel.className = ui.buttonSecondary
      cancel.textContent = '取消'
      cancel.addEventListener('click', () => controller.abort())
      const progress = document.createElement('div')
      progress.style.display = 'flex'
      progress.style.gap = '8px'
      progress.style.alignItems = 'center'
      progress.append(
        Object.assign(document.createElement('span'), { className: ui.note, textContent: `内容加载中…（全量正文 ${child.bytes} 字节）` }),
        cancel)
      viewer.replaceChildren(progress)
      entryList.replaceChildren(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '条目加载中…' }))
      try {
        const { content, truncated } = await loadObject(objectId, controller.signal)
        if (seq !== loadSeq || !viewer.isConnected) return
        const text = truncated ? String(content) : JSON.stringify(content, null, 2)
        const save = document.createElement('button')
        save.type = 'button'
        save.className = ui.button
        if (!truncated) {
          save.textContent = '下载全文'
          save.addEventListener('click', () => download(
            isMain ? `${owner.summary.session_id}.json` : `${owner.summary.session_id}.${safeFilePart(child.channel)}.json`,
            'application/json', text))
        }
        const rawView = () => {
          const view = document.createElement('div')
          view.className = ui.section
          view.style.maxHeight = '60vh'
          view.style.overflowY = 'auto'
          view.style.whiteSpace = 'pre-wrap'
          view.style.overflowWrap = 'anywhere'
          view.style.fontFamily = 'var(--ui-font-family-mono)'
          view.style.fontSize = 'var(--ui-font-size-caption)'
          view.textContent = truncated ? text : JSON.stringify(content, null, 1)
          return view
        }
        const entries = extractMessageEntries(content)
        if (entries?.length) {
          currentEntries = entries
          const view = renderMessageView(entries, {
            exportBase: `${owner.summary.session_id}.md`,
            ...(initial ? { kinds: nav.kinds, query: nav.query } : {}),
            onStateChange: state => {
              nav.onMessageState(state)
              paintEntryList()
            },
          })
          messageView = view
          const toggle = document.createElement('button')
          toggle.type = 'button'
          toggle.className = ui.buttonSecondary
          let showingRaw = false
          const paintViewer = (): void => {
            toggle.textContent = showingRaw ? '格式化视图' : '查看原文'
            chrome.filters.replaceChildren(view.filterBar)
            chrome.filters.hidden = false
            viewer.replaceChildren(...(showingRaw ? [rawView()] : [view.flow, view.scrubber]))
          }
          toggle.addEventListener('click', () => {
            showingRaw = !showingRaw
            paintViewer()
          })
          const downloads = document.createElement('details')
          downloads.className = 'da-detail-exports'
          downloads.append(Object.assign(document.createElement('summary'), { textContent: '导出', className: ui.button }), view.exportButton, save)
          chrome.ops.append(view.expandAll, view.collapseAll, toggle, downloads)
          paintEntryList()
          paintViewer()
          nav.onContentPaint()
          return
        }
        messageView = undefined
        currentEntries = undefined
        chrome.ops.append(save)
        paintEntryList()
        viewer.replaceChildren(rawView())
        nav.onContentPaint()
      } catch (error) {
        if (seq !== loadSeq || !viewer.isConnected) return
        const retry = document.createElement('button')
        retry.type = 'button'
        retry.className = ui.button
        retry.textContent = '重试'
        retry.addEventListener('click', () => void preview(owner, child, initial))
        if (controller.signal.aborted) {
          entryList.replaceChildren(Object.assign(document.createElement('p'), { className: ui.note, textContent: '条目加载已取消。' }))
          viewer.replaceChildren(
            Object.assign(document.createElement('span'), { className: ui.note, textContent: '已取消加载。' }), retry)
          return
        }
        entryList.replaceChildren(Object.assign(document.createElement('p'), { className: `${ui.note} error`, textContent: '条目读取失败。' }))
        const errorRow = document.createElement('div')
        errorRow.style.display = 'flex'
        errorRow.style.gap = '8px'
        errorRow.style.alignItems = 'center'
        errorRow.style.flexWrap = 'wrap'
        errorRow.append(
          Object.assign(document.createElement('span'), { className: `${ui.note} error`, textContent: describeError(error) }),
          retry,
        )
        viewer.replaceChildren(errorRow)
      } finally {
        nav.signal.removeEventListener('abort', forwardAbort)
      }
    }

    const fill = async (): Promise<void> => {
      aside.textContent = '树加载中…'
      viewer.replaceChildren()
      try {
        const response = await call('session.tree', { product: block.product.id, key: record.session_id }, nav.signal)
        if (!('recordKey' in response)) throw new Error('会话记录响应缺少会话树')
        if (!split.isConnected) return
        const subsessions: SessionTreeNode[] = []
        const walkSessions = (node: SessionTreeNode): void => {
          for (const child of node.children) {
            if (child.kind === 'session') {
              subsessions.push(child.node)
              walkSessions(child.node)
            }
          }
        }
        walkSessions(response)
        const contentChildren = response.children.filter((child): child is ContentChild => child.kind === 'content')
        let selected = contentChildren.findIndex(child => child.sha256 === response.summary.object.sha256)
        if (selected < 0) selected = 0
        aside.replaceChildren()
        if (contentChildren.length > 1) {
          const switchBox = document.createElement('div')
          switchBox.className = da.objSwitch
          const switchButtons = contentChildren.map((child, index) => {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = ui.chip
            button.textContent = `${child.sha256 === response.summary.object.sha256 ? '主·' : ''}${child.channel}`
            button.addEventListener('click', () => {
              if (selected === index) return
              selected = index
              paintSwitch()
              void preview(response, child, false)
            })
            return button
          })
          const paintSwitch = (): void => {
            switchButtons.forEach((button, index) => button.setAttribute('aria-pressed', String(index === selected)))
          }
          paintSwitch()
          switchBox.append(...switchButtons)
          aside.append(switchBox)
        }
        aside.append(entryList)
        if (subsessions.length) {
          aside.append(Object.assign(document.createElement('div'), { className: da.subHead, textContent: '子会话' }))
          for (const sub of subsessions) {
            const item = document.createElement('button')
            item.type = 'button'
            item.className = da.subItem
            item.textContent = `↗ ${sub.recordKey.slice(-8)} · ${sub.summary.index.model || '—'} · ${formatTime(sub.summary.started_at)}`
            item.setAttribute('aria-label', `打开子会话 ${sub.recordKey}`)
            item.addEventListener('click', () => { location.hash = detailHash(block.product.id, sub.recordKey) })
            aside.append(item)
          }
        }
        if (response.truncated) aside.append(Object.assign(document.createElement('p'), { className: ui.note, textContent: '树已截断' }))
        if (!contentChildren.length) {
          viewer.replaceChildren(Object.assign(document.createElement('p'), { className: ui.empty, textContent: '无内容对象' }))
          paintEntryList()
          return
        }
        void preview(response, contentChildren[selected], true)
      } catch (error) {
        if (!split.isConnected) return
        aside.replaceChildren()
        const retry = document.createElement('button')
        retry.type = 'button'
        retry.className = ui.button
        retry.textContent = '重试'
        retry.addEventListener('click', () => void fill())
        viewer.replaceChildren(
          Object.assign(document.createElement('span'), { className: `${ui.note} error`, textContent: describeError(error) }),
          retry)
      }
    }
    void fill()
  }

  mountedSignal.addEventListener('abort', () => {
    for (const view of detailViews.values()) view.controller.abort()
  }, { once: true })
  return { renderFromHash, openRecord, detailHash }
}
