// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { openContextMenu, textCopy, ui, uiIconSvg } from '@icode-teams/plugin-sdk/ui'
import { classifyBusinessFailure } from '@icode-teams/plugin-sdk/host'
import { da, ensureListStyles } from './styles.js'
import { composingKey, formatTime, formatTokens } from './format.js'
import { exportRecords } from './export.js'
import { createRecordDetails } from './details.js'
import { createRecordStats, filtersOf, PAGE_SIZE } from './stats.js'
import { listFreshnessText, type DataProduct, type DataRecordBody, type DataRecordSummary, type ProductBlock, type ProductsListResponse, type SessionRecordsOptions } from './types.js'

export { describeRecordsError } from './errors.js'
export { csvEscape } from './export.js'
export { listFreshnessText, type DataRecordBody, type RecordActions, type RecordsCall, type SessionRecordsOptions } from './types.js'

const AVATAR_TONES = [
  'var(--ui-color-avatar-1)',
  'var(--ui-color-avatar-2)',
  'var(--ui-color-avatar-3)',
  'var(--ui-color-avatar-4)',
  'var(--ui-color-avatar-5)',
] as const

const avatarTone = (seed: string): string => {
  let hash = 5381
  for (let i = 0; i < seed.length; i += 1) hash = (((hash << 5) + hash) ^ seed.charCodeAt(i)) >>> 0
  return AVATAR_TONES[hash % AVATAR_TONES.length]!
}

const buttonWithIcon = (btn: HTMLButtonElement, iconName: Parameters<typeof uiIconSvg>[0], label: string): HTMLSpanElement => {
  const ico = document.createElement('span')
  ico.className = 'da-btn-ico'
  ico.setAttribute('aria-hidden', 'true')
  ico.innerHTML = uiIconSvg(iconName, 14)
  const text = document.createElement('span')
  text.textContent = label
  btn.replaceChildren(ico, text)
  return text
}

interface OptionEntry { value: string; label: string }

const mergeEntries = (base: OptionEntry[], seenValues: string[]): OptionEntry[] => [
  ...base,
  ...seenValues.filter(value => !base.some(option => option.value === value)).map(value => ({ value, label: value })),
]

export function mountSessionRecords(container: HTMLElement, options: SessionRecordsOptions): () => void {
  const { call, describeError } = options
  const personal = options.scope === 'personal' ? options : undefined
  container.classList.add('da-page')
  const abort = new AbortController()
  const mountedSignal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
  container.classList.toggle('da-personal', !!personal)
  const status = document.createElement('p')
  status.setAttribute('role', 'status')
  const summary = document.createElement('p')
  summary.className = ui.note
  const syncButton = document.createElement('button')
  syncButton.type = 'button'
  syncButton.className = personal ? ui.button : ui.buttonSecondary
  const syncButtonLabel = buttonWithIcon(syncButton, 'refresh-cw', '刷新')
  const syncAlertBadge = document.createElement('button')
  syncAlertBadge.type = 'button'
  syncAlertBadge.className = da.syncAlert
  syncAlertBadge.textContent = '⚠ 同步告警'
  syncAlertBadge.setAttribute('aria-label', '同步存在告警，悬停查看详情')
  let syncNotice: string | undefined
  let syncManualError: string | undefined
  const renderSyncAlert = (): void => {
    const message = syncManualError ?? syncNotice
    if (message === undefined) {
      syncAlertBadge.remove()
      return
    }
    syncAlertBadge.title = message
    if (!syncAlertBadge.isConnected) syncButton.after(syncAlertBadge)
  }
  const summaryRow = document.createElement('div')
  summaryRow.className = 'da-summary-row'
  summaryRow.append(summary, syncButton)
  const syncNote = document.createElement('p')
  syncNote.className = ui.note
  syncNote.setAttribute('role', 'status')
  let teamOptions: OptionEntry[] = []
  let groupOptions: OptionEntry[] = []
  let userOptions: OptionEntry[] = []
  const teamNames = new Map<string, string>()
  const groupNames = new Map<string, string>()
  const userNames = new Map<string, string>()
  const optionsStatus = document.createElement('p')
  const deepLinkNote = document.createElement('p')
  const list = document.createElement('div')
  list.className = ui.list
  const listRoot = document.createElement('div')
  listRoot.className = 'da-list-root'
  listRoot.append(status, summaryRow, syncNote, optionsStatus, deepLinkNote, list)
  container.replaceChildren(listRoot)
  if (personal) container.append(personal.continueModalHost)
  container.id = options.id
  ensureListStyles(container)

  const displayTeam = (id: string): string => {
    const resolved = teamNames.get(id) || id
    return resolved === 'default' ? '默认团队' : resolved
  }
  const shortSessionId = (id: string): string => (id.length <= 24 ? id : `${id.slice(0, 12)}…${id.slice(-6)}`)
  const stageLabel = (reason: string): string => (reason === 'upstream_ingest' ? '已同步' : reason)

  const blocks = new Map<string, ProductBlock>()
  const refreshCandidates = new Map<ProductBlock, () => void>()
  const state = { options, mountedSignal, teamNames, userNames, displayTeam }
  const { renderStats, renderStatsPanel, fetchStats, pageInfoText } = createRecordStats(state)
  const { renderFromHash, openRecord, detailHash } = createRecordDetails(state, container, listRoot, deepLinkNote, blocks)
  let busy = false

  const guard = async (work: () => Promise<void>, retry?: () => void) => {
    if (busy) return
    busy = true
    try {
      await work()
    } catch (error) {
      if (!mountedSignal.aborted) {
        const message = describeError(error)
        const raw = error instanceof Error ? error.message : String(error)
        const isOffline = classifyBusinessFailure(error).kind === 'offline'
        status.replaceChildren(document.createTextNode(message))
        status.title = !personal && raw !== message ? raw : ''
        status.className = isOffline ? ui.note : `${ui.note} error`
        if (retry) {
          const retryBtn = document.createElement('button')
          retryBtn.type = 'button'
          retryBtn.className = ui.buttonSecondary
          retryBtn.textContent = '重新读取'
          retryBtn.style.marginLeft = '8px'
          retryBtn.addEventListener('click', () => retry())
          status.append(retryBtn)
        }
      }
    } finally {
      busy = false
    }
  }

  const pageKey = (block: ProductBlock, cursor?: string): string => `${block.groupId.join(',')}|${JSON.stringify(filtersOf(block))}|${cursor ?? ''}`

  const fetchPage = async (block: ProductBlock, cursor?: string) => {
    const key = pageKey(block, cursor)
    const cached = block.pages.get(key)
    if (cached) return cached
    const filters = filtersOf(block)
    const response = await call('items.query', {
      product: block.product.id, limit: PAGE_SIZE,
      ...(block.groupId.length ? { group_ids: block.groupId } : {}),
      ...(filters ? { filters } : {}), ...(cursor ? { page_cursor: cursor } : {}),
    }, mountedSignal)
    if (!('items' in response)) throw new Error('会话记录响应缺少记录列表')
    block.pages.set(key, response)
    return response
  }

  const loadCurrentPage = async (block: ProductBlock, cursor?: string, preserveFilters = false, forcePresence = false) => {
    try {
      const response = await fetchPage(block, cursor)
      block.response = response
      block.loaded = true
      block.loadError = undefined
      block.selected.clear()
      block.freshSpan.textContent = listFreshnessText(response, formatTime)
    } catch (error) {
      block.loadError = describeError(error)
    }
    renderBlockBody(block, preserveFilters, forcePresence)
  }

  const queryPage = (block: ProductBlock, cursor?: string) => guard(() => loadCurrentPage(block, cursor))

  const refreshLoadedBlocks = async (options: { resetPages?: boolean } = {}) => {
    const listed = await call('products.list', {}, mountedSignal)
    const previous = [...blocks.values()].map(block => block.product)
    if (!('products' in listed) || !Array.isArray(listed.products)) throw new Error('会话记录响应缺少产品清单')
    for (const product of listed.products) {
      const block = blocks.get(product.id)
      if (block) {
        block.product = product
        renderStats(block)
      }
    }
    const records = listed.products.reduce((total, product) => total + (product.stats?.records ?? 0), 0)
    summary.textContent = `共 ${listed.products.length} 个产品 · ${records} 条记录`
    for (const block of blocks.values()) {
      if (!block.loaded) continue
      block.pages.clear()
      if (options.resetPages) block.cursors = [undefined]
      await loadCurrentPage(block, options.resetPages ? undefined : block.cursors[block.cursors.length - 1], true, true)
      await fetchStats(block)
    }
    if (listed.products.length !== previous.length || !previous.every(product => product.stats)
      || !listed.products.every(product => product.stats && blocks.has(product.id))) return undefined
    return records - previous.reduce((total, product) => total + product.stats!.records, 0)
  }

  const goToPage = (block: ProductBlock, target: number) => guard(async () => {
    target = Math.max(1, Math.floor(target))
    if (target === block.cursors.length) return
    try {
      if (target > block.cursors.length) {
        while (block.cursors.length < target) {
          const cursor = block.response?.next_page_cursor
          if (!cursor) break
          block.cursors.push(cursor)
          block.response = await fetchPage(block, cursor)
        }
      } else {
        block.cursors = block.cursors.slice(0, target)
        block.response = await fetchPage(block, block.cursors[target - 1])
        block.loaded = true
      }
      block.loadError = undefined
      block.selected.clear()
      if (block.response) {
        block.freshSpan.textContent = listFreshnessText(block.response, formatTime)
      }
    } catch (error) {
      block.loadError = describeError(error)
    }
    renderBlockBody(block)
  })

  const syncNow = () => guard(async () => {
    syncButton.disabled = true
    syncButtonLabel.textContent = '刷新中…'
    syncNote.textContent = ''
    syncNote.className = ui.note
    try {
      const response = await call('sync.run', {}, mountedSignal)
      if (!('ok' in response)) throw new Error('会话记录同步响应缺少结果')
      if (!response.ok) {
        syncNote.textContent = `刷新异常：${response.lastError ?? '原因未知'}`
        syncNote.className = `${ui.note} error`
        syncManualError = response.lastError ?? '原因未知'
        renderSyncAlert()
        return
      }
      syncManualError = undefined
      syncNotice = undefined
      renderSyncAlert()
      const delta = await refreshLoadedBlocks()
      const failed = [...blocks.values()].find(block => block.loadError)
      if (failed) throw new Error(failed.loadError)
      const change = delta === undefined ? '' : delta === 0 ? ' · 记录数未变化' : ` · 可见记录${delta > 0 ? '净增' : '减少'} ${Math.abs(delta)} 条`
      syncNote.textContent = `已刷新 · ${formatTime(new Date().toISOString())}${change}`
    } catch (error) {
      if (!mountedSignal.aborted) {
        const message = describeError(error)
        syncNote.textContent = message
        syncNote.className = `${ui.note} error`
        syncManualError = message
        renderSyncAlert()
      }
    } finally {
      syncButton.disabled = false
      syncButtonLabel.textContent = '刷新'
    }
  })
  syncButton.addEventListener('click', () => { void syncNow() })

  const renderFilterForm = (block: ProductBlock): { form: HTMLElement; queryWrap: HTMLElement } => {
    const form = document.createElement('div')
    form.className = `${ui.form} da-filter-form`
    const dimensions = Object.assign(document.createElement('div'), { className: 'da-filter-dimensions' })
    const filterFooter = Object.assign(document.createElement('div'), { className: 'da-filter-footer' })
    const dateRange = Object.assign(document.createElement('div'), { className: 'da-date-range' })
    dateRange.setAttribute('role', 'group')
    dateRange.setAttribute('aria-label', '会话开始时间范围')
    const inputs: Record<string, HTMLInputElement> = {}
    const pendingCommitters: Array<() => void> = []
    const comboboxInputs: HTMLInputElement[] = []
    const candidateUpdates: Array<() => void> = []
    refreshCandidates.set(block, () => { for (const update of candidateUpdates) update() })
    const seen = (pick: (record: DataRecordBody) => string) => [...new Set((block.response?.items ?? []).map(pick))]
    const dateField = (key: 'startedFrom' | 'startedBefore', label: string) => {
      const input = document.createElement('input')
      input.type = 'date'
      input.className = da.filterInput
      input.setAttribute('aria-label', label)
      input.value = block[key]
      inputs[key] = input
      const wrapper = Object.assign(document.createElement('label'), { textContent: key === 'startedFrom' ? '开始日期' : '结束日期（不含）' })
      wrapper.append(input)
      return wrapper
    }
    const comboboxField = (key: 'teamId' | 'userId' | 'sessionId' | 'groupId', label: string, placeholder: string, entries: () => OptionEntry[], nameOf: (value: string) => string) => {
      const wrap = document.createElement('div')
      wrap.style.position = 'relative'
      wrap.style.display = 'flex'
      wrap.style.flexWrap = 'wrap'
      wrap.style.alignItems = 'center'
      wrap.style.gap = '4px'
      const chips = document.createElement('div')
      chips.style.display = 'flex'
      chips.style.flexWrap = 'wrap'
      chips.style.gap = '4px'
      const input = document.createElement('input')
      input.type = 'text'
      input.autocomplete = 'off'
      input.className = da.filterInput
      input.setAttribute('aria-label', label)
      input.placeholder = placeholder
      const panel = document.createElement('div')
      panel.setAttribute('role', 'listbox')
      panel.setAttribute('aria-label', `${label}候选`)
      panel.style.position = 'absolute'
      panel.style.top = 'calc(100% + 4px)'
      panel.style.left = '0'
      panel.style.zIndex = '20'
      panel.style.minWidth = '220px'
      panel.style.maxWidth = '320px'
      panel.style.maxHeight = '240px'
      panel.style.overflowY = 'auto'
      panel.style.background = 'var(--ui-color-surface)'
      panel.style.border = 'var(--ui-border-block)'
      panel.style.borderRadius = 'var(--ui-radius-card)'
      panel.style.boxShadow = 'var(--ui-shadow-card)'
      panel.style.padding = '4px'
      panel.hidden = true
      const renderChips = () => {
        chips.replaceChildren(...block[key].map(value => {
          const chip = document.createElement('span')
          chip.style.display = 'inline-flex'
          chip.style.alignItems = 'center'
          chip.style.gap = '4px'
          chip.style.padding = '0 4px'
          chip.style.borderRadius = 'var(--ui-radius-block)'
          chip.style.background = 'var(--ui-color-fill)'
          chip.style.fontSize = 'var(--ui-font-size-caption)'
          const name = Object.assign(document.createElement('span'), { textContent: nameOf(value), title: value })
          const remove = document.createElement('button')
          remove.type = 'button'
          remove.className = ui.buttonSecondary
          remove.textContent = '×'
          remove.setAttribute('aria-label', `移除 ${nameOf(value)}`)
          remove.style.padding = '0 2px'
          remove.addEventListener('click', () => {
            block[key] = block[key].filter(item => item !== value)
            renderChips()
            renderPanel(input.value)
          })
          chip.append(name, remove)
          return chip
        }))
      }
      let renderedQuery: string | undefined
      const renderPanel = (query: string) => {
        renderedQuery = query
        const needle = query.trim().toLowerCase()
        const matched = entries().filter(entry => !needle || entry.label.toLowerCase().includes(needle) || entry.value.toLowerCase().includes(needle))
        const rows: HTMLElement[] = []
        for (const entry of matched) {
          const row = document.createElement('label')
          row.style.display = 'flex'
          row.style.alignItems = 'center'
          row.style.gap = '6px'
          row.style.padding = '4px 6px'
          const check = document.createElement('input')
          check.type = 'checkbox'
          check.value = entry.value
          check.checked = block[key].includes(entry.value)
          const text = Object.assign(document.createElement('span'), { textContent: entry.label, title: entry.value })
          text.style.overflow = 'hidden'
          text.style.textOverflow = 'ellipsis'
          text.style.whiteSpace = 'nowrap'
          check.addEventListener('change', () => {
            if (check.checked && !block[key].includes(entry.value)) block[key] = [...block[key], entry.value]
            if (!check.checked) block[key] = block[key].filter(item => item !== entry.value)
            renderChips()
            input.value = ''
            renderPanel('')
            input.focus()
          })
          row.append(check, text)
          rows.push(row)
        }
        if (!rows.length) rows.push(Object.assign(document.createElement('p'), { className: ui.empty, textContent: needle ? '无匹配候选，回车按原值加入' : '暂无可选项' }))
        panel.replaceChildren(...rows)
      }
      const closePanel = () => {
        panel.hidden = true
        document.removeEventListener('click', onDocumentClick, true)
      }
      const onDocumentClick = (event: MouseEvent) => {
        if (!wrap.isConnected || !wrap.contains(event.target as Node)) closePanel()
      }
      const openPanel = () => {
        if (!panel.hidden && renderedQuery === input.value) return
        renderPanel(input.value)
        panel.hidden = false
        document.addEventListener('click', onDocumentClick, { capture: true, signal: mountedSignal })
      }
      input.addEventListener('focus', openPanel)
      input.addEventListener('input', openPanel)
      const commitPending = () => {
        const pending = input.value.trim()
        if (!pending) return
        for (const part of pending.split(/[,，]/).map(item => item.trim()).filter(Boolean)) {
          const exact = entries().filter(entry => entry.label === part || entry.value === part)
          const value = exact.length === 1 ? exact[0].value : part
          if (!block[key].includes(value)) block[key] = [...block[key], value]
        }
        input.value = ''
        renderChips()
        renderPanel('')
      }
      input.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !composingKey(event)) closePanel()
        if (event.key === 'Backspace' && !input.value && block[key].length) {
          block[key] = block[key].slice(0, -1)
          renderChips()
          renderPanel('')
        }
      })
      candidateUpdates.push(() => {
        if (!wrap.isConnected) return
        renderChips()
        if (!panel.hidden) renderPanel(input.value)
      })
      renderChips()
      wrap.append(chips, input, panel)
      pendingCommitters.push(commitPending)
      comboboxInputs.push(input)
      return wrap
    }
    const queryWrap = document.createElement('div')
    queryWrap.className = 'da-query-wrap'
    const searchIco = document.createElement('span')
    searchIco.className = 'da-search-ico'
    searchIco.setAttribute('aria-hidden', 'true')
    searchIco.innerHTML = uiIconSvg('search', 14)
    const queryInput = document.createElement('input')
    queryInput.type = 'search'
    queryInput.className = `${da.filterInput} da-query-input`
    queryInput.setAttribute('aria-label', '搜索会话')
    queryInput.placeholder = '搜索会话 ID 或首次输入…'
    queryInput.value = block.query
    queryWrap.append(searchIco, queryInput)

    if (!personal) {
      const groupField = comboboxField('groupId', '群组', '群组', () => groupOptions, value => groupNames.get(value) ?? value)
      const teamField = comboboxField('teamId', '团队', '团队', () => mergeEntries(teamOptions, seen(record => record.team_id)), value => teamNames.get(value) ?? value)
      const userField = comboboxField('userId', '用户', '用户', () => mergeEntries(userOptions, seen(record => record.user_id)), value => userNames.get(value) ?? value)
      dimensions.append(groupField, teamField, userField)
    }
    const sessionField = comboboxField('sessionId', '会话ID', '精确会话 ID', () => seen(record => record.session_id).map(value => ({ value, label: value })), value => value)
    dimensions.append(sessionField)
    dateRange.append(dateField('startedFrom', '开始时间 ≥'), dateField('startedBefore', '开始时间 <'))
    const applyFilters = (commitPendingText = true) => {
      if (commitPendingText) for (const commit of pendingCommitters) commit()
      block.query = queryInput.value.trim()
      block.startedFrom = inputs.startedFrom?.value.trim() ?? ''
      block.startedBefore = inputs.startedBefore?.value.trim() ?? ''
      if ((block.startedFrom && !/^\d{4}-\d{2}-\d{2}/.test(block.startedFrom)) || (block.startedBefore && !/^\d{4}-\d{2}-\d{2}/.test(block.startedBefore))) {
        block.loadError = '时间筛选格式应为 YYYY-MM-DD（例如 2026-09-11），本次未发起查询。'
        renderBlockBody(block)
        return
      }
      block.cursors = [undefined]
      void queryPage(block)
      void fetchStats(block)
    }
    block.applyStartedFrom = (value: string) => {
      if (inputs.startedFrom) inputs.startedFrom.value = value
      applyFilters()
    }
    const search = Object.assign(document.createElement('button'), { type: 'button', className: ui.button, textContent: '搜索' })
    search.addEventListener('click', () => applyFilters())
    queryWrap.append(search)
    const handleEnter = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLInputElement && event.key === 'Enter' && !composingKey(event)) {
        event.preventDefault()
        applyFilters()
      }
    }
    form.addEventListener('keydown', handleEnter)
    queryWrap.addEventListener('keydown', handleEnter)
    queryInput.addEventListener('search', () => {
      if (!queryInput.value.trim() && block.query) applyFilters()
    })
    const apply = document.createElement('button')
    apply.type = 'button'
    apply.className = ui.buttonPrimary
    apply.textContent = '应用筛选'
    apply.addEventListener('click', () => applyFilters())
    const resetAll = () => {
      queryInput.value = ''
      block.query = ''
      for (const input of Object.values(inputs)) input.value = ''
      for (const input of comboboxInputs) input.value = ''
      block.teamId = []
      block.userId = []
      block.sessionId = []
      block.groupId = []
      applyFilters(false)
    }
    block.resetFilters = resetAll
    const reset = document.createElement('button')
    reset.type = 'button'
    reset.className = ui.button
    reset.textContent = '重置'
    reset.addEventListener('click', resetAll)
    filterFooter.append(dateRange, apply, reset)
    form.append(dimensions, filterFooter)
    form.hidden = !block.filtersOpen
    return { form, queryWrap }
  }

  const activeFilterCount = (block: ProductBlock): number =>
    block.groupId.length + block.teamId.length + block.userId.length + block.sessionId.length + (block.startedFrom ? 1 : 0) + (block.startedBefore ? 1 : 0)

  const renderBlockBody = (block: ProductBlock, preserveFilters = false, forcePresence = false) => {
    if (!block.expanded) return
    const existingForm = preserveFilters ? block.body.querySelector<HTMLElement>('.da-filter-form') : null
    const existingQuery = preserveFilters ? block.body.querySelector<HTMLElement>('.da-query-wrap') : null
    const built = existingForm && existingQuery ? { form: existingForm, queryWrap: existingQuery } : renderFilterForm(block)
    const { form, queryWrap } = built
    const filterCount = activeFilterCount(block)
    form.hidden = !block.filtersOpen && filterCount === 0

    const topBar = document.createElement('div')
    topBar.className = 'da-toolbar-bar'
    const filterToggle = document.createElement('button')
    filterToggle.type = 'button'
    filterToggle.className = `${ui.button} da-filter-toggle`
    buttonWithIcon(filterToggle, 'sliders-horizontal', filterCount > 0 ? `筛选 (${filterCount})` : '筛选')
    filterToggle.setAttribute('aria-expanded', String(!form.hidden))
    if (filterCount > 0) filterToggle.dataset.active = 'true'
    filterToggle.addEventListener('click', () => {
      block.filtersOpen = form.hidden
      form.hidden = !block.filtersOpen
      filterToggle.setAttribute('aria-expanded', String(block.filtersOpen))
    })

    const spacer = document.createElement('span')
    spacer.className = 'da-toolbar-spacer'

    const selectionNote = document.createElement('span')
    selectionNote.className = 'da-selection-badge'
    selectionNote.textContent = `已选 ${block.selected.size} 条`
    selectionNote.hidden = block.selected.size === 0

    const pageItems = block.response?.items ?? []
    const exportButtons: HTMLButtonElement[] = []
    const exportButton = (format: 'json' | 'csv') => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = ui.button
      button.textContent = format === 'json' ? '导出 JSON' : '导出 CSV'
      button.disabled = !block.selected.size
      button.addEventListener('click', () => exportRecords(!!personal, block.product, format, pageItems.filter(item => block.selected.has(item.session_id))))
      exportButtons.push(button)
      return button
    }

    topBar.append(queryWrap, filterToggle)
    if (block.singleHosted) {
      block.statsSpan.className = 'da-toolbar-meta'
      block.statsSpan.title = block.freshSpan.textContent || ''
      topBar.append(block.statsButton, block.statsSpan)
    }
    const formats = document.createElement('details')
    formats.className = 'da-export-formats'
    const exportSummary = Object.assign(document.createElement('summary'), { className: ui.button, textContent: '导出' })
    formats.append(exportSummary, exportButton('json'), exportButton('csv'))
    formats.hidden = !block.selected.size
    topBar.append(spacer, selectionNote, formats)
    if (block.singleHosted) {
      topBar.append(syncButton)
      if (syncManualError !== undefined || syncNotice !== undefined) topBar.append(syncAlertBadge)
    }

    const results = document.createElement('div')
    results.className = ui.list
    if (block.loadError) {
      const errorRow = Object.assign(document.createElement('p'), { className: `${ui.note} error`, textContent: block.loadError })
      errorRow.style.padding = '12px 16px'
      if (!block.response) {
        const retry = document.createElement('button')
        retry.type = 'button'
        retry.className = ui.button
        retry.textContent = '重试'
        retry.addEventListener('click', () => void queryPage(block, block.cursors[block.cursors.length - 1]))
        const wrap = document.createElement('div')
        wrap.className = ui.actions
        wrap.style.padding = '12px 16px'
        wrap.append(errorRow, retry)
        results.append(wrap)
      } else {
        results.append(errorRow)
      }
    } else if (!block.response) {
      const skeleton = document.createElement('div')
      skeleton.className = 'da-loading-skeleton'
      skeleton.style.padding = '12px 16px'
      skeleton.setAttribute('role', 'status')
      skeleton.setAttribute('aria-label', '正在加载记录')
      for (let i = 0; i < 4; i++) {
        const bar = document.createElement('div')
        bar.style.cssText = 'height:28px;border-radius:6px;background:var(--ui-color-fill);margin:6px 0'
        skeleton.append(bar)
      }
      results.append(skeleton)
    } else if (!block.response.items.length) {
      const emptyBox = document.createElement('div')
      emptyBox.className = 'da-empty-state'
      const ico = document.createElement('div')
      ico.className = 'da-empty-ico'
      ico.setAttribute('aria-hidden', 'true')
      ico.innerHTML = uiIconSvg('clock', 22)
      const emptyTitle = Object.assign(document.createElement('p'), { className: 'da-empty-title', textContent: '当前筛选条件下暂无记录。' })
      emptyBox.append(ico, emptyTitle)
      if (filtersOf(block) || block.groupId.length) {
        const clearBtn = document.createElement('button')
        clearBtn.type = 'button'
        clearBtn.className = ui.button
        clearBtn.textContent = '清除筛选'
        clearBtn.addEventListener('click', () => block.resetFilters?.())
        emptyBox.append(clearBtn)
      }
      results.append(emptyBox)
    } else {
      const tableWrap = document.createElement('div')
      tableWrap.className = 'da-table-wrap'
      const table = document.createElement('table')
      table.className = `${ui.table} da-records-table`
      const selectAll = document.createElement('input')
      selectAll.type = 'checkbox'
      selectAll.setAttribute('aria-label', '全选本页')
      const head = table.createTHead().insertRow()
      const headCheck = document.createElement('th')
      headCheck.style.width = '36px'
      headCheck.append(selectAll)
      head.append(headCheck)
      const columns = personal
        ? ['会话', '模型', 'Tokens', '开始时间', '状态', '操作']
        : ['会话', '用户', '团队', 'Tokens', '开始时间', '状态']
      for (const title of columns) {
        const cell = document.createElement('th')
        cell.textContent = title
        if (title === 'Tokens' || title === '操作') cell.className = 'da-col-num'
        head.append(cell)
      }
      const syncSelectAll = () => {
        selectAll.checked = pageItems.length > 0 && pageItems.every(item => block.selected.has(item.session_id))
      }
      const tbody = table.createTBody()
      const pills = new Map<HTMLSpanElement, DataRecordSummary>()
      for (const record of block.response.items) {
        const row = tbody.insertRow()
        const checkCell = row.insertCell()
        checkCell.addEventListener('click', event => event.stopPropagation())
        const check = document.createElement('input')
        check.type = 'checkbox'
        check.setAttribute('aria-label', `选择 ${record.session_id}`)
        check.checked = block.selected.has(record.session_id)
        check.addEventListener('change', () => {
          if (check.checked) block.selected.add(record.session_id)
          else block.selected.delete(record.session_id)
          selectionNote.textContent = `已选 ${block.selected.size} 条`
          selectionNote.hidden = block.selected.size === 0
          formats.hidden = !block.selected.size
          for (const button of exportButtons) button.disabled = !block.selected.size
          syncSelectAll()
        })
        checkCell.append(check)

        const sessionCell = row.insertCell()
        if (personal) sessionCell.className = 'da-col-session'
        const sessionWrap = document.createElement('div')
        sessionWrap.className = 'da-cell-session'
        const previewMissing = !record.preview || record.preview.includes('预览不可用')
        const titleLine = document.createElement('div')
        titleLine.className = `da-cell-title${previewMissing ? ' is-muted' : ''}`
        titleLine.textContent = record.preview || '（无预览）'
        titleLine.title = record.preview || record.session_id
        const subRow = document.createElement('div')
        subRow.className = 'da-cell-sub-row'
        const idLine = document.createElement('span')
        idLine.className = 'da-cell-sub'
        idLine.textContent = shortSessionId(record.session_id)
        idLine.title = record.session_id
        textCopy([{ label: '复制会话 ID', copy: record.session_id }])(idLine)
        subRow.append(idLine)
        if (record.lineage?.parent_session_id) {
          subRow.append(Object.assign(document.createElement('span'), { className: 'da-cell-agent', textContent: '派生会话' }))
        }
        if (record.agent_tool) {
          const agentTag = document.createElement('span')
          agentTag.className = 'da-cell-agent'
          agentTag.textContent = record.agent_tool
          subRow.append(agentTag)
        }
        sessionWrap.append(titleLine, subRow)
        sessionCell.append(sessionWrap)

        if (personal) {
          const modelCell = row.insertCell()
          const modelName = record.index.model
          modelCell.className = modelName ? 'da-cell-model' : 'da-cell-model is-empty'
          modelCell.textContent = modelName || '—'
          if (modelName) modelCell.title = modelName
        } else {
          const userCell = row.insertCell()
          userCell.title = record.user_id
          const userLabel = record.user_name ?? record.user_id
          const userWrap = document.createElement('span')
          userWrap.className = 'da-cell-user'
          const av = document.createElement('span')
          av.className = 'da-cell-av'
          av.setAttribute('aria-hidden', 'true')
          av.dataset.initial = userLabel.trim().slice(0, 1).toUpperCase() || 'U'
          av.style.setProperty('--da-av-bg', avatarTone(record.user_id))
          userWrap.append(av, userLabel)
          userCell.append(userWrap)

          const teamCell = row.insertCell()
          teamCell.title = record.team_id
          const teamPill = document.createElement('span')
          teamPill.className = 'da-cell-pill'
          teamPill.textContent = displayTeam(record.team_id)
          teamCell.append(teamPill)
        }

        const tokensCell = row.insertCell()
        const hasTokens = record.total_tokens !== undefined
        tokensCell.className = hasTokens ? 'da-cell-tokens' : 'da-cell-tokens is-empty'
        tokensCell.textContent = formatTokens(record.total_tokens)
        if (hasTokens) tokensCell.title = `${record.total_tokens!.toLocaleString('en-US')} tokens`

        const timeCell = row.insertCell()
        timeCell.className = 'da-cell-time'
        timeCell.textContent = formatTime(record.started_at)

        const cpCell = row.insertCell()
        const cpPill = document.createElement('span')
        cpPill.className = 'da-cell-stage'
        cpPill.textContent = stageLabel(record.checkpoint_reason)
        cpPill.title = record.checkpoint_reason
        cpCell.append(cpPill)
        if (personal) {
          pills.set(cpPill, record)
          const opsCell = row.insertCell()
          opsCell.className = 'da-cell-ops'
          opsCell.addEventListener('click', event => event.stopPropagation())
          const continueBtn = document.createElement('button')
          continueBtn.type = 'button'
          continueBtn.className = `${ui.buttonPrimary} da-continue-btn`
          continueBtn.textContent = '继续'
          continueBtn.title = '继续会话'
          continueBtn.addEventListener('click', event => {
            event.stopPropagation()
            personal.openContinue(record)
          })
          opsCell.append(continueBtn)
        }

        row.addEventListener('click', () => openRecord(block, record))
        row.addEventListener('contextmenu', event => openContextMenu(event, [
          { key: 'open', iconName: 'open' as const, label: '查看会话详情', onClick: () => openRecord(block, record) },
          ...(personal ? [{ key: 'continue', iconName: 'open' as const, label: '继续会话', onClick: () => personal.openContinue(record) }] : []),
          { key: 'copy-link', label: '复制会话链接', copy: new URL(detailHash(block.product.id, record.session_id), location.href).href },
          { key: 'json', iconName: 'export' as const, label: '导出记录为 JSON', onClick: () => exportRecords(!!personal, block.product, 'json', [record]) },
          { key: 'csv', iconName: 'export' as const, label: '导出记录为 CSV', onClick: () => exportRecords(!!personal, block.product, 'csv', [record]) },
        ]))
      }
      selectAll.addEventListener('change', () => {
        if (selectAll.checked) for (const record of pageItems) block.selected.add(record.session_id)
        else block.selected.clear()
        renderBlockBody(block)
      })
      syncSelectAll()
      tableWrap.append(table)
      results.append(tableWrap)
      personal?.showPresence(pills, forcePresence)
    }

    const pager = document.createElement('div')
    pager.className = da.pager
    const pageInfo = Object.assign(document.createElement('span'), {
      className: ui.note,
      textContent: pageInfoText(block),
    })
    block.pageInfo = pageInfo
    const prev = document.createElement('button')
    prev.type = 'button'
    prev.className = ui.button
    prev.textContent = '上一页'
    prev.disabled = block.cursors.length <= 1
    const next = document.createElement('button')
    next.type = 'button'
    next.className = ui.button
    next.textContent = '下一页'
    next.disabled = !block.response?.next_page_cursor
    prev.addEventListener('click', () => {
      if (block.cursors.length <= 1) return
      block.cursors.pop()
      void queryPage(block, block.cursors[block.cursors.length - 1])
    })
    next.addEventListener('click', () => void goToPage(block, block.cursors.length + 1))
    const jumpInput = document.createElement('input')
    jumpInput.type = 'number'
    jumpInput.min = '1'
    jumpInput.className = da.pageJump
    jumpInput.setAttribute('aria-label', '跳转到指定页')
    const jump = document.createElement('button')
    jump.type = 'button'
    jump.className = ui.button
    jump.textContent = '跳转'
    jump.addEventListener('click', () => {
      const target = Number.parseInt(jumpInput.value, 10)
      if (Number.isFinite(target) && target >= 1) void goToPage(block, target)
    })
    const singlePage = block.cursors.length <= 1 && (personal ? !block.response?.next_page_cursor : !block.response?.items.length)
    prev.hidden = singlePage
    next.hidden = singlePage
    jumpInput.hidden = singlePage
    jump.hidden = singlePage
    pager.hidden = !block.response
    pager.append(pageInfo, prev, next, jumpInput, jump)

    block.body.replaceChildren(topBar, block.panel, form, results, pager)
  }

  const toggleBlock = (block: ProductBlock) => {
    block.expanded = !block.expanded
    block.toggle.textContent = block.expanded ? '▼' : '▶'
    block.toggle.setAttribute('aria-expanded', String(block.expanded))
    if (block.expanded) {
      renderBlockBody(block)
      if (!block.loaded) void queryPage(block)
    } else {
      block.body.replaceChildren()
    }
  }

  const toggleStatsPanel = (block: ProductBlock) => {
    block.panelOpen = !block.panelOpen
    block.statsButton.setAttribute('aria-expanded', String(block.panelOpen))
    if (!block.panelOpen) {
      renderStatsPanel(block)
      return
    }
    if (!block.expanded) toggleBlock(block)
    void fetchStats(block)
  }

  const buildBlock = (product: DataProduct, singleHosted: boolean) => {
    const section = document.createElement('section')
    section.className = ui.section
    const header = document.createElement('div')
    header.className = 'da-card-head'
    const title = document.createElement('strong')
    title.textContent = product.display_name
    const productInfo = document.createElement('span')
    productInfo.setAttribute('role', 'img')
    productInfo.setAttribute('aria-label', `${product.id} 版本 ${product.version}`)
    productInfo.title = `${product.id} · v${product.version}`
    productInfo.textContent = 'ⓘ'
    productInfo.style.cssText = 'font-size:13px;color:var(--ui-color-muted);cursor:help'
    const statsSpan = document.createElement('span')
    statsSpan.className = ui.note
    statsSpan.textContent = product.stats ? `${product.stats.records} 条记录 · ${product.stats.objects} 个资源` : '统计未知'
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = ui.button
    toggle.textContent = '▶'
    toggle.setAttribute('aria-expanded', 'false')
    toggle.setAttribute('aria-label', `展开或收起 ${product.display_name}`)
    toggle.style.marginLeft = 'auto'
    const statsButton = document.createElement('button')
    statsButton.type = 'button'
    statsButton.className = `${ui.button} da-stats-toggle`
    buttonWithIcon(statsButton, 'activity', '统计')
    statsButton.setAttribute('aria-expanded', 'false')
    statsButton.setAttribute('aria-label', `打开或收起 ${product.display_name} 统计面板`)
    header.append(title, productInfo, statsSpan, statsButton, toggle)
    header.hidden = singleHosted
    const freshSpan = document.createElement('span')
    freshSpan.className = `${ui.note} da-card-fresh`
    freshSpan.hidden = singleHosted
    const body = document.createElement('div')
    body.className = `${ui.list} da-card-body`
    const panel = document.createElement('div')
    panel.className = da.statsPanel
    panel.hidden = true
    section.append(header, freshSpan, body)
    list.append(section)

    const block: ProductBlock = {
      product, singleHosted, header, toggle, statsButton, statsSpan, freshSpan, body, panel, panelOpen: false,
      filtersOpen: false,
      expanded: false, loaded: false,
      cursors: [undefined], query: '', startedFrom: '', startedBefore: '', teamId: [], userId: [], sessionId: [], groupId: [],
      selected: new Set(), pages: new Map(), statsSeq: 0,
    }
    blocks.set(product.id, block)
    toggle.addEventListener('click', () => toggleBlock(block))
    statsButton.addEventListener('click', () => toggleStatsPanel(block))
  }

  let optionsLoadError = ''
  const loadCandidates = () => {
    if (options.scope !== 'shared') return
    optionsLoadError = ''
    const optionsReady: Promise<void> = (async () => {
      try {
        const candidates = await options.loadOptions(mountedSignal)
        teamOptions = candidates.teams
          .map(team => ({ value: team.id, label: team.name }))
          .sort((a, b) => a.label.localeCompare(b.label, 'zh'))
        userOptions = candidates.users
          .map(user => ({ value: user.id, label: user.username }))
          .sort((a, b) => a.label.localeCompare(b.label, 'zh'))
        teamNames.clear()
        for (const team of candidates.teams) teamNames.set(team.id, team.name)
        userNames.clear()
        for (const user of candidates.users) userNames.set(user.id, user.username)
        optionsStatus.textContent = ''
        optionsStatus.className = ui.note
      } catch (error) {
        teamOptions = []
        userOptions = []
        teamNames.clear()
        userNames.clear()
        optionsLoadError = classifyBusinessFailure(error).kind === 'offline' ? '' : `候选选项加载失败：${describeError(error)} 仍可手动输入筛选 ID。`
        optionsStatus.textContent = optionsLoadError
        optionsStatus.className = optionsLoadError ? `${ui.note} error` : ui.note
      }
    })()

    void (async () => {
      let groupError = ''
      try {
        const groups = await options.loadGroups(mountedSignal)
        groupOptions = groups
          .map(group => ({ value: group.id, label: group.name }))
          .sort((a, b) => a.label.localeCompare(b.label, 'zh'))
        groupNames.clear()
        for (const group of groups) groupNames.set(group.id, group.name)
      } catch (error) {
        groupOptions = []
        groupNames.clear()
        if (classifyBusinessFailure(error).kind !== 'offline') {
          groupError = `群组候选加载失败：${describeError(error)} 仍可手动输入群组 ID。`
        }
      }
      await optionsReady
      if (mountedSignal.aborted) return
      const candidateFailures = [optionsLoadError, groupError].filter(Boolean)
      optionsStatus.textContent = candidateFailures.join('；')
      optionsStatus.className = candidateFailures.length ? `${ui.note} error` : ui.note
      for (const update of refreshCandidates.values()) update()
    })()
  }
  loadCandidates()

  const load = async () => {
    await guard(async () => {
      status.replaceChildren(document.createTextNode('加载中…'))
      status.title = ''
      status.className = ui.note
      let result: ProductsListResponse
      try {
        result = await call('products.list', {}, mountedSignal)
      } catch (error) {
        if (!mountedSignal.aborted && personal?.isUnavailable(error)) {
          blocks.clear()
          summaryRow.hidden = true
          status.replaceChildren()
          personal.renderUnavailable(list, () => { void load() })
          return
        }
        throw error
      }
      if (!('products' in result) || !Array.isArray(result.products)) throw new Error('会话记录响应缺少产品清单')
      syncNotice = typeof result.sync_notice === 'string' ? result.sync_notice : undefined
      renderSyncAlert()
      const records = result.products.reduce((total, product) => total + (product.stats?.records ?? 0), 0)
      const singleHosted = !!personal && result.products.length === 1
      summaryRow.hidden = singleHosted
      if (!singleHosted && !syncButton.isConnected) summaryRow.append(syncButton)
      summary.textContent = `共 ${result.products.length} 个产品 · ${records} 条记录`
      list.replaceChildren()
      blocks.clear()
      refreshCandidates.clear()
      result.products.forEach(product => buildBlock(product, singleHosted))
      status.replaceChildren()
    }, () => {
      loadCandidates()
      void load()
    })
    const first = blocks.values().next().value as ProductBlock | undefined
    if (first && !mountedSignal.aborted) toggleBlock(first)
  }

  const onHashChange = () => renderFromHash()
  void load().then(() => {
    if (mountedSignal.aborted) return
    window.addEventListener('hashchange', onHashChange)
    renderFromHash()
  })
  return () => {
    abort.abort()
    window.removeEventListener('hashchange', onHashChange)
    container.replaceChildren()
  }
}
