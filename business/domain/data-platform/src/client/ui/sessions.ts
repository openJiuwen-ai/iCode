// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { isDocumentHidden, ui, uiIconSvg } from '@icode-teams/plugin-sdk/ui'
import { classifyBusinessFailure } from '@icode-teams/plugin-sdk/host'
import { LOCAL_SESSIONS_CACHE_EMPTY_REASON, LOCAL_SESSIONS_VERIFY_PENDING_REASON, MAX_PAGE_LIMIT } from '../../contract.js'
import type {
  ManagedSessionRow, SessionSource, LocalInventorySyncResult, LocalSessionsResult, LocalSyncResult, LocalSyncState, OpenFolderResult, StatusProjection, TasksPage,
} from '../../contract.js'
import { matchSession, paginateSessions } from '../session-filter.js'
import {
  AUTH_LABEL, COMPACT_LIMIT, PAGE_SIZE, SERVER_LABEL,
  START_LABEL, SYNC_CLASS, SYNC_LABEL, UPDATE_LABEL,
  button, element, formatBytes, formatSessionTime, formatTime,
  section, type PageServices,
} from './shared.js'
import { detectSyncAuthBlocked } from './settings.js'


export interface SessionsSegment {
  loadLocal(): Promise<void>
  loadQueue(): Promise<void>
  dispose(): void
}

export interface VerifiedSyncState {
  contentHash: string
  sync: Exclude<LocalSyncState, 'unknown'>
  syncDetail?: string
  remoteObservedAt?: string
}

export function rememberVerifiedSync(page: LocalSessionsResult, verified: Map<string, VerifiedSyncState>): void {
  if (page.verification.state !== 'ready') return
  for (const row of page.sessions) {
    if (row.sync === 'unknown' || !row.contentHash) {
      verified.delete(row.sessionId)
      continue
    }
    verified.set(row.sessionId, {
      contentHash: row.contentHash,
      sync: row.sync,
      ...(row.syncDetail === undefined ? {} : { syncDetail: row.syncDetail }),
      ...(row.remoteObservedAt === undefined ? {} : { remoteObservedAt: row.remoteObservedAt }),
    })
  }
}

export function pruneVerifiedSync(state: { sessions: ManagedSessionRow[] }, verified: Map<string, VerifiedSyncState>): void {
  const alive = new Set(state.sessions.map(row => row.sessionId))
  for (const sessionId of [...verified.keys()]) if (!alive.has(sessionId)) verified.delete(sessionId)
}

export function carryVerifiedSync(page: LocalSessionsResult, verified: Map<string, VerifiedSyncState>): LocalSessionsResult {
  if (page.verification.state !== 'unavailable' || page.verification.reason !== LOCAL_SESSIONS_VERIFY_PENDING_REASON) return page
  let carried = false
  const sessions = page.sessions.map(row => {
    if (row.sync !== 'unknown') return row
    const previous = verified.get(row.sessionId)
    if (previous === undefined || previous.contentHash !== row.contentHash) return row
    carried = true
    return {
      ...row,
      sync: previous.sync,
      ...(previous.syncDetail === undefined ? {} : { syncDetail: previous.syncDetail }),
      ...(previous.remoteObservedAt === undefined ? {} : { remoteObservedAt: previous.remoteObservedAt }),
    }
  })
  return carried ? { ...page, sessions } : page
}

type SyncLayer = 'native' | 'text'

function pendingLayer(row: ManagedSessionRow, manual: boolean): SyncLayer | 'both' | undefined {
  const pending = (state?: LocalSyncState) => state === 'unreported' || state === 'out-of-sync' || (manual && state === 'unknown')
  const native = pending(row.sync)
  const text = pending(row.textSync)
  if (native && text) return 'both'
  if (text) return 'text'
  if (native) return 'native'
  return undefined
}

function sessionState(row: ManagedSessionRow): LocalSyncState {
  const states = [row.sync, row.textSync]
  if (states.includes('unreported')) return 'unreported'
  if (states.includes('out-of-sync')) return 'out-of-sync'
  if (states.includes('unknown') || !row.textSync) return 'unknown'
  return 'in-sync'
}

export function mountSessions(root: HTMLElement, services: PageServices): SessionsSegment {
  const signal = services.signal
  const { invoke, guarded } = services

  let disposed = false
  let selected: SessionSource | undefined
  let stateFilter: LocalSyncState | undefined
  const agents = element('nav', 'dp-view-switch dp-agents')
  agents.setAttribute('aria-label', '会话来源')
  const sourceError = element('p', ui.note)
  sourceError.hidden = true
  const states = element('div', 'dp-session-states')
  const stateButtons = new Map<LocalSyncState | undefined, HTMLButtonElement>()
  for (const state of [undefined, 'unreported', 'out-of-sync', 'in-sync', 'unknown'] as const) {
    const node = button('', 'secondary')
    node.addEventListener('click', () => {
      stateFilter = state
      listPage = 0
      renderLocalSessions()
    }, { signal })
    states.append(node)
    stateButtons.set(state, node)
  }
  let localState: LocalSessionsResult | undefined
  let localGeneration = 0
  let localLoading = false
  let localRefreshQueued = false
  const localMarks = new Map<string, string>()
  const verifiedSync = new Map<string, VerifiedSyncState>()
  let listOpen = true
  let listPage = 0
  let filterQuery = ''
  const infoTip = (label: string, tip: string): HTMLElement => {
    const icon = element('span', 'dp-info-tip', 'i')
    icon.setAttribute('role', 'img')
    icon.setAttribute('aria-label', label)
    icon.tabIndex = 0
    icon.title = tip
    return icon
  }
  let listFingerprint: string | undefined

  const kpis = element('div', 'dp-sync-kpis')
  const makeKpi = (label: string): { card: HTMLElement; pill: HTMLElement; val: HTMLElement; unit: HTMLElement; sub: HTMLElement } => {
    const card = element('div', 'dp-kpi-card')
    const head = element('div', 'dp-kpi-head')
    const pill = element('span', ui.pill, '读取中')
    pill.setAttribute('data-dot', 'true')
    head.append(element('span', 'dp-kpi-label', label), pill)
    const mainLine = element('div', 'dp-kpi-main')
    const val = element('strong', 'dp-kpi-val', '—')
    const unit = element('span', 'dp-kpi-unit')
    mainLine.append(val, unit)
    const sub = element('div', 'dp-kpi-sub')
    card.append(head, mainLine, sub)
    return { card, pill, val, unit, sub }
  }
  const syncedKpi = makeKpi('已同步会话')
  const queueKpi = makeKpi('采集队列')
  const switchKpi = makeKpi('同步开关')
  kpis.append(syncedKpi.card, queueKpi.card, switchKpi.card)

  const renderKpis = (): void => {
    const projection = services.statusProjection()
    const rows = localState?.sessions ?? []
    const inSyncCount = rows.filter(row => sessionState(row) === 'in-sync').length
    const pendingCount = pendingLocalSessions().length
    if (localState === undefined) {
      syncedKpi.val.textContent = '—'
      syncedKpi.unit.textContent = ''
      syncedKpi.pill.textContent = localLoading ? '清点中' : '读取中'
      syncedKpi.pill.setAttribute('data-tone', 'info')
      syncedKpi.sub.textContent = '正在核对本地与云端会话状态'
    } else {
      syncedKpi.val.textContent = String(inSyncCount)
      syncedKpi.unit.textContent = `/ ${rows.length}`
      if (!localComplete()) {
        syncedKpi.pill.textContent = '清点中'
        syncedKpi.pill.setAttribute('data-tone', 'info')
      } else if (rows.length === 0) {
        syncedKpi.pill.textContent = '暂无会话'
        syncedKpi.pill.setAttribute('data-tone', '')
      } else if (pendingCount > 0) {
        syncedKpi.pill.textContent = `可补报 ${pendingCount}`
        syncedKpi.pill.setAttribute('data-tone', 'warn')
      } else if (inSyncCount !== rows.length || localState.failures.length || localState.verification.state !== 'ready') {
        syncedKpi.pill.textContent = '待核验'
        syncedKpi.pill.setAttribute('data-tone', 'info')
      } else {
        syncedKpi.pill.textContent = '全部就绪'
        syncedKpi.pill.setAttribute('data-tone', 'ok')
      }
      const unreported = rows.filter(row => sessionState(row) === 'unreported').length
      const changed = rows.filter(row => sessionState(row) === 'out-of-sync').length
      syncedKpi.sub.textContent = `未上报 ${unreported} · 版本变化 ${changed} · 清点于 ${formatTime(localState.scannedAt)}`
      syncedKpi.sub.title = syncedKpi.sub.textContent
    }

    if (!projection) {
      queueKpi.val.textContent = '—'
      queueKpi.unit.textContent = ''
      queueKpi.pill.textContent = '读取中'
      queueKpi.pill.setAttribute('data-tone', 'info')
      queueKpi.sub.textContent = ''
      switchKpi.val.textContent = '—'
      switchKpi.unit.textContent = ''
      switchKpi.pill.textContent = '读取中'
      switchKpi.pill.setAttribute('data-tone', 'info')
      switchKpi.sub.textContent = ''
      return
    }

    const activeQueue = projection.queue.prepared + projection.queue.sending
    const failedQueue = projection.queue.failed + projection.queue.conflict
    const blockedTasks = projection.tasks?.categories.session.blocked ?? 0
    queueKpi.val.textContent = String(activeQueue)
    queueKpi.unit.textContent = projection.sync.running ? '上报中' : '待处理'
    if (failedQueue > 0) {
      queueKpi.pill.textContent = `异常 ${failedQueue}`
      queueKpi.pill.setAttribute('data-tone', 'err')
    } else if (blockedTasks > 0) {
      queueKpi.pill.textContent = `受阻 ${blockedTasks}`
      queueKpi.pill.setAttribute('data-tone', 'warn')
    } else if (projection.sync.running || activeQueue > 0) {
      queueKpi.pill.textContent = '运行中'
      queueKpi.pill.setAttribute('data-tone', 'info')
    } else {
      queueKpi.pill.textContent = '队列空闲'
      queueKpi.pill.setAttribute('data-tone', 'ok')
    }
    queueKpi.sub.textContent = projection.sync.lastSyncedAt
      ? `最近同步 ${formatTime(projection.sync.lastSyncedAt)}`
      : `已确认 ${projection.queue.acknowledged} 项`

    const authBlocked = detectSyncAuthBlocked(projection)
    if (authBlocked !== undefined) {
      switchKpi.val.textContent = '受阻'
      switchKpi.unit.textContent = ''
      switchKpi.pill.textContent = '需重新登录'
      switchKpi.pill.setAttribute('data-tone', 'err')
    } else if (!projection.consent.enabled) {
      switchKpi.val.textContent = '已关闭'
      switchKpi.unit.textContent = ''
      switchKpi.pill.textContent = '已暂停'
      switchKpi.pill.setAttribute('data-tone', 'warn')
    } else if (projection.server !== 'ready') {
      switchKpi.val.textContent = '已开启'
      switchKpi.unit.textContent = ''
      switchKpi.pill.textContent = SERVER_LABEL[projection.server]
      switchKpi.pill.setAttribute('data-tone', 'err')
    } else {
      switchKpi.val.textContent = '已开启'
      switchKpi.unit.textContent = ''
      switchKpi.pill.textContent = '运行正常'
      switchKpi.pill.setAttribute('data-tone', 'ok')
    }
    switchKpi.sub.textContent = `${AUTH_LABEL[projection.auth]} · 服务端${SERVER_LABEL[projection.server]}`
  }

  const main = element('div', ui.splitMain)
  const sessions = section('本地会话', 'h4')
  const sessionCount = element('span', ui.countBadge, '0')
  const sessionsTitleWrap = element('div', 'dp-card-title-wrap')
  sessionsTitleWrap.append(sessions.heading, sessionCount)
  const sessionsHead = element('div', 'dp-card-head')
  sessionsHead.append(sessionsTitleWrap, agents)
  sessions.root.prepend(sessionsHead)
  const syncSummary = element('div', 'dp-sync-banners')
  syncSummary.append(element('p', ui.note, '正在读取本地会话…'))
  const localList = element('div', 'dp-sync-scroll')
  const localDiag = element('div', 'dp-sync-banners')

  const filterWrap = element('label', 'dp-search-wrap')
  const filterSrLabel = element('span', 'dp-sr-only', '筛选会话')
  const filterIco = element('span', 'dp-search-ico')
  filterIco.setAttribute('aria-hidden', 'true')
  filterIco.innerHTML = uiIconSvg('search', 14)
  const filterInput = element('input', 'dp-search-input')
  filterInput.type = 'text'
  filterInput.placeholder = '输入关键词或 UUID'
  filterInput.setAttribute('aria-label', '筛选会话')
  filterInput.title = `支持标题、会话 ID、工作目录和模型。每页显示 ${PAGE_SIZE} 个。`
  filterWrap.append(filterSrLabel, filterIco, filterInput)
  const filter = { input: filterInput }
  const filterFacts = element('p', ui.note)
  filterFacts.hidden = true
  const clearFilter = button('清除筛选', 'secondary')
  clearFilter.hidden = true
  const refreshLocal = button('刷新列表', 'secondary')
  const syncAllLocal = button('批量同步', 'primary')
  const toolbarSpacer = element('span', 'dp-toolbar-spacer')
  const toolbar = element('div', `${ui.actions} dp-session-toolbar`)
  toolbar.append(filterWrap, states, clearFilter, toolbarSpacer, refreshLocal, syncAllLocal)

  const pageFacts = element('p', ui.note)
  const pageActions = element('div', ui.actions)
  const previousPage = button('上一页', 'secondary')
  const nextPage = button('下一页', 'secondary')
  const showAll = button('展开更多', 'secondary')
  const collapseAll = button('收起', 'secondary')
  pageActions.append(previousPage, nextPage, showAll, collapseAll)
  const pager = element('div', 'dp-sync-pager')
  pager.append(pageFacts, pageActions)

  sessions.body.append(sourceError, toolbar, syncSummary, filterFacts, localDiag, localList, pager)
  main.append(sessions.root)

  const side = element('div', ui.splitSide)
  const queue = section('会话采集任务', 'h4')
  const queueList = element('div', 'dp-queue-list')
  const queueControls = element('div', 'dp-view-switch')
  const ongoing = element('button', undefined, '正在进行中')
  ongoing.type = 'button'
  const recent = element('button', undefined, '最近完成')
  recent.type = 'button'
  queueControls.append(ongoing, recent)
  const queueHead = element('div', 'dp-card-head')
  queueHead.append(queue.heading, queueControls)
  queue.root.prepend(queueHead)
  queue.body.append(queueList)

  const pathCard = element('section', 'dp-path-card')
  const pathHead = element('div', 'dp-path-head')
  const pathTitle = element('span', 'dp-path-title', '本地采集路径')
  const pathLink = element('a', 'dp-path-link', '配置')
  pathLink.href = '#extension/data-platform/data-platform-settings'
  pathHead.append(pathTitle, pathLink)
  const pathBody = element('div', 'dp-path-value', '正在检测本地采集路径…')
  pathCard.append(pathHead, pathBody)

  side.append(queue.root, pathCard)
  root.append(kpis, main, side)
  renderKpis()

  const applyControlState = (): void => {
    if (services.isBusy()) return
    const current = services.statusProjection()
    if (!current) return
    const count = pendingLocalSessions().length
    syncAllLocal.textContent = localComplete() ? `批量同步（${count}）` : '批量同步（清点中）'
    syncAllLocal.disabled = selected?.canSync === false || !current.consent.enabled || !localComplete() || !count
    clearFilter.disabled = !filterQuery
    clearFilter.hidden = !filterQuery
  }

  function localComplete(): boolean {
    return !localLoading && localState?.complete === true
  }

  function pendingLocalSessions(): ManagedSessionRow[] {
    const targets = new Map<string, ManagedSessionRow>()
    for (const row of localState?.sessions ?? []) {
      if (row.conflict || !pendingLayer(row, false) || localMarks.get(row.sessionId) === '同步中…') continue
      if (row.uploadTask?.state === 'queued' || row.uploadTask?.state === 'waiting' || row.uploadTask?.state === 'running') continue
      targets.set(row.sessionId, row)
    }
    return [...targets.values()]
  }

  function filteredSessions(): ManagedSessionRow[] {
    return (localState?.sessions ?? []).filter(row => (!stateFilter || sessionState(row) === stateFilter) && matchSession(row, filterQuery))
  }

  const syncBadge = (state: LocalSyncState | undefined, at?: string): HTMLElement => {
    const badge = state ? element('span', SYNC_CLASS[state], SYNC_LABEL[state]) : element('span', SYNC_CLASS.unknown, SYNC_LABEL.unknown)
    if (at) badge.title = formatTime(at)
    return badge
  }

  const openFolder = async (row: ManagedSessionRow): Promise<string> => {
    try {
      const result = await invoke<OpenFolderResult>({
        action: 'local.openFolder', sessionId: row.sessionId,
        ...(localState?.sessionsRoot === undefined ? {} : { root: localState.sessionsRoot }),
      })
      localMarks.set(row.sessionId, `已打开 ${result.directory}`)
      return `已打开会话文件夹：${result.directory}`
    } catch (error) {
      localMarks.set(row.sessionId, '打开失败：未找到会话目录')
      throw error
    } finally {
      renderLocalSessions()
    }
  }

  const expandedSessions = new Set<string>()
  const renderLocalSession = (row: ManagedSessionRow): HTMLElement => {
    const group = element('tbody')
    const cells = element('tr')
    const title = element('td', 'dp-session-title', row.excerpt || '未命名会话')
    title.title = row.excerpt
    const updated = formatSessionTime(row.updatedAt)
    const textStatus = element('td')
    textStatus.append(syncBadge(row.textSync, row.textObservedAt))
    const nativeStatus = element('td')
    nativeStatus.append(syncBadge(row.sync, row.remoteObservedAt))
    const controls = element('td')
    cells.append(
      title,
      element('td', 'dp-col-num', row.turns?.toString() ?? '—'),
      element('td', 'dp-col-num', row.messages?.toString() ?? '—'),
      element('td', 'dp-col-num', row.sizeBytes === undefined ? '—' : formatBytes(row.sizeBytes)),
      element('td', 'dp-col-time', updated),
      textStatus,
      nativeStatus,
      controls,
    )
    const detailRow = element('tr')
    const card = element('td', 'dp-session-card')
    card.colSpan = 8
    detailRow.append(card)
    group.append(cells, detailRow)
    detailRow.hidden = !expandedSessions.has(row.sessionId)
    const details = button('同步详情', 'secondary')
    details.setAttribute('aria-expanded', String(!detailRow.hidden))
    details.addEventListener('click', () => {
      detailRow.hidden = !detailRow.hidden
      if (detailRow.hidden) expandedSessions.delete(row.sessionId)
      else expandedSessions.add(row.sessionId)
      details.setAttribute('aria-expanded', String(!detailRow.hidden))
    }, { signal })
    controls.append(details)
    if (row.contentSummary && (row.excerptSource !== 'title' || row.contentSummary !== row.excerpt)) {
      card.append(element('p', ui.note, `内容摘要：${row.contentSummary}`))
    }
    const started = row.startedAt && row.startedAtSource ? ` · 首轮时间 ${formatSessionTime(row.startedAt)}（${START_LABEL[row.startedAtSource]}）` : ''
    const origin = row.updatedAtSource === 'adapter' ? '' : `（${UPDATE_LABEL[row.updatedAtSource]}）`
    card.append(element('p', ui.note, `${selected ? 'ID' : 'UUID'} ${row.sessionId}${started} · 最近更新 ${updated}${origin}`))
    if (row.workingDirectory) card.append(element('p', ui.note, `工作目录 ${row.workingDirectory}`))
    const facts = [
      row.modelId, row.turns === undefined ? undefined : `轮次 ${row.turns}`,
      row.messages === undefined ? undefined : `消息 ${row.messages}`,
      row.totalTokens === undefined ? undefined : `令牌 ${row.totalTokens}`,
      row.sizeBytes === undefined ? undefined : formatBytes(row.sizeBytes),
    ].filter(Boolean)
    if (facts.length) card.append(element('p', ui.note, facts.join(' · ')))
    if (row.sourceFormat || row.parentSessionId) {
      const details = element('details')
      details.append(element('summary', ui.note, '快照信息'))
      if (row.sourceFormat) details.append(element('p', ui.note, row.sourceFormat))
      if (row.parentSessionId) details.append(element('p', ui.note, `父会话 ${row.parentSessionId}`))
      card.append(details)
    }
    if (row.textObservedAt || row.textSyncDetail) card.append(element('p', ui.note,
      ['历史对话', row.textObservedAt && formatTime(row.textObservedAt), row.textSyncDetail].filter(Boolean).join(' · ')))
    const syncDetailText = row.syncDetail !== undefined && classifyBusinessFailure(row.syncDetail).kind === 'offline'
      ? '云端暂不可达，同步状态待恢复后核对'
      : row.syncDetail
    const remote = `${row.remoteObservedAt === undefined ? '' : ` · 远端最近入库 ${formatTime(row.remoteObservedAt)}`}${syncDetailText === undefined ? '' : ` · ${syncDetailText}`}`
    if (remote) {
      const remoteLine = element('p', ui.note, remote.replace(/^ · /, ''))
      if (row.syncDetail && syncDetailText !== row.syncDetail) remoteLine.title = row.syncDetail
      card.append(remoteLine)
    }
    const mark = localMarks.get(row.sessionId)
    if (sessionState(row) !== 'in-sync' && row.uploadTask?.reason) card.append(element('p', ui.note, row.uploadTask.reason))
    if (mark?.startsWith('已打开')) card.append(element('p', ui.note, mark))
    const actions = element('div', ui.actions)
    if (selected?.canSync && !row.sourceFormat) {
      const inspect = button('查看详情', 'secondary')
      inspect.disabled = services.isBusy()
      inspect.addEventListener('click', () => {
        const agent = selected
        if (!agent) return
        void guarded(async () => {
          const detail = await invoke<LocalSessionsResult>({ action: 'local.sessions', sourceKey: agent.key, inspectId: row.sessionId })
          if (disposed || selected !== agent || !localState) return
          const result = detail.sessions[0]
          if (!result || result.sessionId !== row.sessionId || detail.source?.key !== agent.key) throw new Error('会话详情与请求不一致')
          localState.sessions = localState.sessions.map(item => item.sessionId === row.sessionId ? result : item)
          renderLocalSessions()
        })
      }, { signal })
      actions.append(inspect)
    }
    if (!selected) {
      const open = button('打开会话文件夹', 'secondary')
      open.addEventListener('click', () => { void guarded(async () => await openFolder(row)) }, { signal })
      actions.append(open)
    }
    const layer = pendingLayer(row, true)
    if (layer && selected?.canSync !== false && !row.conflict) {
      const uploadState = row.uploadTask?.state
      const backgroundPending = uploadState === 'waiting' || uploadState === 'queued' || uploadState === 'running'
      const submitting = mark === '同步中…'
      const syncLabel = sessionState(row) === 'unknown' && !pendingLayer(row, false) ? '重新上报'
        : layer === 'native' ? '同步原生记录' : layer === 'text' ? '同步历史对话' : '同步会话'
      const sync = button(backgroundPending ? (uploadState === 'running' ? '正在同步' : '等待后台上报') : syncLabel, 'primary')
      sync.disabled = backgroundPending || submitting || services.isBusy() || !services.statusProjection()?.consent.enabled
      sync.addEventListener('click', () => { void submitSession(row) }, { signal })
      controls.append(sync)
    }
    if (mark === '同步中…') controls.append(element('span', ui.status, '正在同步'))
    if (row.uploadTask?.state === 'blocked' || row.uploadTask?.state === 'failed') {
      const status = element('span', ui.note, row.uploadTask.state === 'failed' ? '同步失败' : '同步受阻')
      status.title = row.uploadTask.reason ?? ''
      controls.append(status)
    }
    if (actions.children.length) card.append(actions)
    return group
  }

  const renderSessionSummary = (result: LocalSessionsResult, rows: ManagedSessionRow[]): void => {
    const items: HTMLElement[] = []
    const projection = services.statusProjection()
    const authBlockedReason = detectSyncAuthBlocked(projection)
    if (authBlockedReason !== undefined && projection) {
      const alert = element('div', 'dp-sync-auth-alert')
      alert.setAttribute('role', 'alert')
      const queuePending = projection.queue.prepared + projection.queue.sending + projection.queue.failed
      const blockedPending = Math.max(queuePending, projection.sync.pendingSessions, projection.tasks?.categories.session.blocked ?? 0)
      const relogin = element('a', ui.button, '前往账号设置')
      relogin.href = '#settings'
      alert.append(element('span', undefined, `会话同步受阻（${authBlockedReason}），当前有 ${blockedPending} 项待同步内容积压；请重新登录后重试。`), relogin)
      items.push(alert)
    }
    for (const [state, node] of stateButtons) {
      node.textContent = state ? `${SYNC_LABEL[state]} ${rows.filter(row => sessionState(row) === state).length}` : `全部 ${rows.length}`
      node.setAttribute('aria-pressed', String(state === stateFilter))
    }
    sessionCount.textContent = String(rows.length)
    renderKpis()
    if (result.source) {
      if (!result.complete) items.push(element('p', ui.note, `已加载 ${rows.length} 个会话…`))
      if (!result.source.canSync) items.push(element('p', ui.note, '此 Agent 仅支持查看会话'))
      syncSummary.replaceChildren(...items)
      return
    }
    if (result.verification.state === 'unavailable' && result.verification.reason === LOCAL_SESSIONS_CACHE_EMPTY_REASON) {
      pathBody.textContent = result.sessionsRoot ? `会话根：${result.sessionsRoot}` : '本地会话缓存尚未生成'
      items.push(element('p', ui.note, '本地会话缓存尚未生成，请点击「刷新列表」。'))
      syncSummary.replaceChildren(...items)
      return
    }
    if (result.sessionsRoot === undefined) {
      pathBody.textContent = '未关联本地会话目录，请点击右上角「配置」指定目录。'
      items.push(element('p', ui.note, '本地会话存储未关联，请打开「采集设置」指定目录。'))
      syncSummary.replaceChildren(...items)
      return
    }
    const source = result.rootSource === 'configured' ? '采集范围配置' : result.rootSource === 'detected' ? '自动检测（%APPDATA%\\chrys 等默认位置）' : '本次手动检测'
    const progress = result.complete ? '' : `（已加载 ${result.progress.delivered}/${result.progress.total}，正在加载…）`
    const counts = `本地会话 ${rows.length} 个${progress} · 需要补上报 ${pendingLocalSessions().length} 个${result.failures.length ? ` · 读取失败 ${result.failures.length} 个` : ''}`
    pathBody.replaceChildren(
      element('span', undefined, `会话根：${result.sessionsRoot}`),
      infoTip('目录来源说明', `来源：${source}`),
    )
    if (!result.complete) items.push(element('p', ui.note, counts))
    if (result.failures.length) {
      const failures = element('details')
      failures.append(element('summary', ui.note, `读取失败 ${result.failures.length} 个`))
      for (const item of result.failures) failures.append(element('p', ui.note, `${item.directory} · ${item.reason}`))
      items.push(failures)
    }
    syncSummary.replaceChildren(...items)
  }

  const renderLocalSessions = (): void => {
    const result = localState
    if (result === undefined) return
    states.hidden = false
    const rows = result.sessions
    const matched = filteredSessions()
    const slice = paginateSessions(matched, { open: listOpen, page: listPage, compactLimit: COMPACT_LIMIT, pageSize: PAGE_SIZE })
    listPage = slice.page
    const { items: page, start, pageCount } = slice

    renderSessionSummary(result, rows)

    filterFacts.hidden = !filterQuery
    filterFacts.textContent = filterQuery
      ? `筛选「${filterQuery}」命中 ${matched.length} 个${matched.length === 0 ? '：没有会话匹配该关键字。' : ''}`
      : ''

    if (!page.length) {
      const empty = matched.length
        ? '本页没有会话。'
        : filterQuery || stateFilter ? '没有会话匹配当前筛选。' : selected ? '此 Agent 暂无本地会话。' : result.sessionsRoot === undefined ? '未关联本地 session 存储：没有可展示的会话。' : '该会话根下没有检测到会话（<short_id>/session.json）。'
      if (listFingerprint !== JSON.stringify([empty]) || !localList.firstChild) {
        listFingerprint = JSON.stringify([empty])
        localList.replaceChildren(element('p', ui.empty, empty))
      }
    } else {
      const nextFingerprint = JSON.stringify([page.map(row => ({ ...row, mark: localMarks.get(row.sessionId) ?? '' })), services.isBusy(), services.statusProjection()?.consent.enabled ?? false])
      if (nextFingerprint !== listFingerprint) {
        listFingerprint = nextFingerprint
        const table = element('table', 'dp-sync-table')
        const header = element('thead')
        const labels = element('tr')
        for (const [label, cls] of [['会话'], ['轮次', 'dp-col-num'], ['消息数', 'dp-col-num'], ['大小', 'dp-col-num'], ['最近更新'], ['历史对话'], ['原生记录'], ['操作']] as const) {
          labels.append(element('th', cls, label))
        }
        header.append(labels)
        table.append(header, ...page.map(renderLocalSession))
        localList.replaceChildren(table)
      }
    }

    const showPager = matched.length > COMPACT_LIMIT
    pager.hidden = !showPager
    pageFacts.textContent = showPager ? `显示第 ${start + 1}–${start + page.length} 个，共 ${matched.length} 个${listOpen ? '' : `（已折叠，展开后每页 ${PAGE_SIZE} 个）`}` : ''
    previousPage.disabled = listPage === 0
    nextPage.disabled = listPage >= pageCount - 1
    showAll.hidden = listOpen || matched.length <= COMPACT_LIMIT
    collapseAll.hidden = !listOpen

    localDiag.replaceChildren()
    if (result.verification.state === 'unavailable' && result.verification.reason !== LOCAL_SESSIONS_CACHE_EMPTY_REASON) {
      const reason = result.verification.reason
      if (reason === LOCAL_SESSIONS_VERIFY_PENDING_REASON) {
        if (rows.some(row => row.sync === 'unknown')) localDiag.append(element('p', ui.note, '正在核对云端同步状态…'))
      } else if (classifyBusinessFailure(reason).kind === 'offline') {
        const note = element('p', ui.note, '云端服务暂不可达，已展示本机已采集会话；恢复网络后可刷新。')
        note.title = reason
        localDiag.append(note)
      } else {
        localDiag.append(element('p', ui.note, `服务端比对不可用：${reason}`))
      }
    }
    if (result.rootError !== undefined) localDiag.append(element('p', ui.note, `会话根不可用：${result.rootError}`))
    if (!result.source && result.sessionsRoot === undefined) localDiag.append(element('p', ui.note, `已探测：${result.probed.length ? result.probed.join('、') : '（无）'}。`))
    applyControlState()
  }

  const renderLocalPage = (page: LocalSessionsResult, reset: boolean): void => {
    rememberVerifiedSync(page, verifiedSync)
    const carried = carryVerifiedSync(page, verifiedSync)
    for (const row of carried.sessions) {
      if (localMarks.get(row.sessionId) !== '同步中…' && (row.sync === 'in-sync' || localMarks.get(row.sessionId) === '已同步')) localMarks.delete(row.sessionId)
    }
    if (reset || localState === undefined) {
      localState = carried
    } else {
      const seen = new Set(localState.sessions.map(row => row.sessionId))
      const failed = new Set(localState.failures.map(item => item.directory))
      localState = {
        ...carried,
        sessions: [...localState.sessions, ...carried.sessions.filter(row => !seen.has(row.sessionId))],
        failures: [...localState.failures, ...carried.failures.filter(item => !failed.has(item.directory))],
      }
    }
    if (carried.complete) pruneVerifiedSync(localState, verifiedSync)
    renderLocalSessions()
  }

  const readPages = async (generation: number): Promise<void> => {
    let previous: LocalSessionsResult | undefined
    const cursors = new Set<string>()
    do {
      if (generation !== localGeneration || disposed) return
      const page: LocalSessionsResult = await invoke<LocalSessionsResult>({
        action: 'local.sessions', cached: true,
        ...(selected ? { sourceKey: selected.key } : {}),
        ...(previous?.nextCursor ? { cursor: previous.nextCursor } : {}),
      })
      if (generation !== localGeneration || disposed) return
      if (page.source?.key !== selected?.key) throw new Error('会话来源与当前选择不一致')
      renderLocalPage(page, !previous)
      if (page.complete) break
      const cursor = page.nextCursor
      if (!cursor || cursors.has(cursor)) throw new Error('会话清单游标无效')
      cursors.add(cursor)
      previous = page
      await new Promise(resolve => setTimeout(resolve, 0))
    } while (generation === localGeneration && !disposed)
  }

  const hasPendingUploadRow = (): boolean =>
    (localState?.sessions ?? []).some(row => {
      const state = row.uploadTask?.state
      return state === 'waiting' || state === 'queued' || state === 'running'
    })

  const hasUnsyncedRow = (): boolean =>
    (localState?.sessions ?? []).some(row => sessionState(row) !== 'in-sync')

  const loadLocal = async (): Promise<void> => {
    const generation = ++localGeneration
    localLoading = true
    syncAllLocal.disabled = true
    syncAllLocal.textContent = '批量同步（清点中）'
    try {
      await readPages(generation)
    } finally {
      if (generation === localGeneration) {
        localLoading = false
        renderKpis()
        applyControlState()
        const shouldRefresh = localRefreshQueued
        localRefreshQueued = false
        if (shouldRefresh && !disposed && !services.isBusy() && (hasPendingUploadRow() || hasUnsyncedRow())) {
          void loadLocal().catch(error => {
            if (!disposed) services.setFailure(`读取会话缓存失败：${failureMessage(error)}`)
          })
        }
      }
    }
  }

  const drawAgents = (sources: SessionSource[]): void => {
    agents.replaceChildren()
    for (const source of [undefined, ...sources]) {
      const node = button(source?.name ?? 'iCode')
      node.setAttribute('aria-pressed', String(selected?.key === source?.key))
      node.addEventListener('click', () => {
        if (source?.key === selected?.key || (services.isBusy() && !localLoading)) return
        selected = source
        listPage = 0
        filter.input.value = filterQuery = ''
        stateFilter = undefined
        localState = listFingerprint = undefined
        verifiedSync.clear()
        localMarks.clear()
        expandedSessions.clear()
        localList.replaceChildren()
        localDiag.replaceChildren()
        pager.hidden = filterFacts.hidden = states.hidden = true
        side.hidden = !!source
        root.dataset.agent = source?.agentTool ?? 'icode'
        filter.input.placeholder = source ? '搜索标题、会话 ID 或目录' : '输入关键词或 UUID'
        syncSummary.replaceChildren(element('p', ui.note, '正在读取本地会话…'))
        drawAgents(sources)
        services.setFailure()
        void loadLocal().catch(error => {
          if (!disposed && selected === source) {
            syncSummary.replaceChildren()
            services.setFailure(`会话读取失败：${failureMessage(error)}`)
          }
        })
      }, { signal })
      agents.append(node)
    }
  }

  const discoverAgents = async (): Promise<void> => {
    try {
      const sources = await invoke<SessionSource[]>({ action: 'local.sources', cached: true })
      if (disposed) return
      if (!Array.isArray(sources)) throw new Error('会话来源响应无效')
      sourceError.hidden = true
      if (selected && !sources.some(source => source.key === selected?.key)) {
        selected = undefined
        localGeneration++
        localState = listFingerprint = undefined
        verifiedSync.clear()
        localMarks.clear()
        expandedSessions.clear()
        side.hidden = false
        root.dataset.agent = 'icode'
        localList.replaceChildren()
        localDiag.replaceChildren()
        syncSummary.replaceChildren()
      }
      drawAgents(sources)
    } catch (error) {
      if (disposed || signal.aborted) return
      sourceError.hidden = false
      sourceError.textContent = `Agent 来源读取失败：${failureMessage(error)}`
    }
  }
  drawAgents([])
  void discoverAgents()

  let taskRows: HTMLDetailsElement[] = []
  let queueGeneration = 0
  let sessionView: 'ongoing' | 'recent' = 'ongoing'
  const loadQueue = async (quiet = false): Promise<void> => {
    const generation = ++queueGeneration
    const page = await invoke<TasksPage>(
      { action: 'tasks.list', category: 'session', sessionView },
      quiet ? { quiet: true } : undefined,
    )
    if (disposed || generation !== queueGeneration) return
    const expanded = new Set(taskRows.filter(row => row.open).map(row => row.dataset.task))
    const labels = { queued: '排队中', waiting: '等待入队', running: '执行中', blocked: '受阻', failed: '失败', completed: '已完成' }
    const tones = { queued: 'info', waiting: 'warn', running: 'info', blocked: 'warn', failed: 'err', completed: 'ok' } as const
    const rows = page.items.map(task => {
      const row = element('details', 'dp-task-item')
      row.dataset.task = task.id
      row.open = expanded.has(task.id)
      const stage = task.stage === 'register' ? '登记' : task.stage === 'capture' ? '采集' : task.stage
      const summary = element('summary', 'dp-task-summary', `${labels[task.state]} · ${stage} · ${formatTime(task.updatedAt)}`)
      row.setAttribute('data-tone', tones[task.state])
      const subjectRow = element('span', 'dp-task-subject', task.subject)
      subjectRow.title = task.subject
      summary.append(subjectRow)
      row.append(summary,
        element('p', ui.note, `任务 ID：${task.id}`),
        element('p', undefined, `${labels[task.state]} · ${stage}`),
        element('p', ui.note, `触发来源：${task.source ?? '历史任务未记录'}`),
        element('p', ui.note, `受理于 ${formatTime(task.createdAt)} · 更新于 ${formatTime(task.updatedAt)}`))
      if (task.cursor) row.append(element('p', ui.note, `进度：${task.cursor}`))
      if (task.blockedBy || task.lastFailure) row.append(element('p', ui.note, task.blockedBy ?? task.lastFailure))
      for (const at of task.retryTimes ?? []) row.append(element('p', ui.note, `重试于 ${formatTime(at)}`))
      if (task.stats.retries && task.retryTimes === undefined) row.append(element('p', ui.note, '历史任务未记录重试时间'))
      return row
    })
    taskRows = rows
    queueList.replaceChildren(...(rows.length ? rows : [element('p', ui.empty, '暂无会话采集任务')]))
  }

  const selectQueue = (view: typeof sessionView): void => {
    sessionView = view
    ongoing.setAttribute('aria-pressed', String(view === 'ongoing'))
    recent.setAttribute('aria-pressed', String(view === 'recent'))
    queueList.replaceChildren()
    void loadQueue().catch(error => { if (!disposed) services.setFailure(failureMessage(error)) })
  }
  ongoing.setAttribute('aria-pressed', 'true')
  recent.setAttribute('aria-pressed', 'false')
  ongoing.addEventListener('click', () => selectQueue('ongoing'), { signal })
  recent.addEventListener('click', () => selectQueue('recent'), { signal })

  const submitSession = async (row: ManagedSessionRow): Promise<void> => {
    const id = row.sessionId
    if (!services.statusProjection()?.consent.enabled || services.isBusy() || localMarks.get(id) === '同步中…') return
    const owner = selected
    localMarks.set(id, '同步中…')
    renderLocalSessions()
    try {
      const message = await syncSessions([row], true)
      if (!disposed && selected === owner) services.setStatus(message)
    } catch (error) {
      if (!disposed && selected === owner) services.setFailure(`${id}：${failureMessage(error)}`)
    } finally {
      if (!disposed && selected === owner) {
        localMarks.delete(id)
        renderLocalSessions()
      }
    }
  }

  const syncSessions = async (rows: ManagedSessionRow[], manual: boolean): Promise<string> => {
    let accepted = 0
    const agent = selected
    const root = localState?.sessionsRoot
    const batch = agent ? 1 : MAX_PAGE_LIMIT
    for (const layer of ['text', 'native', 'both'] as const) {
      const ids = rows.filter(row => pendingLayer(row, manual) === layer).map(row => row.sessionId)
      for (let offset = 0; offset < ids.length; offset += batch) {
        if (selected !== agent || disposed || !services.statusProjection()?.consent.enabled) throw new Error('采集来源或授权已变更，后续会话未提交')
        const result = await invoke<LocalSyncResult>({ action: 'local.sync', background: true, source: 'manual',
          ...(layer === 'both' ? {} : { layer }),
          ...(agent ? { sourceKey: agent.key } : {}), sessionIds: ids.slice(offset, offset + batch), ...(root === undefined ? {} : { root }) })
        if (result.lastError) throw new Error(result.lastError)
        if (result.missing.length) throw new Error(`本地未找到会话：${result.missing.join('、')}`)
        if (result.failed.length) throw new Error(`同步失败：${result.failed.map(item => `${item.sessionId}：${item.reason}`).join('、')}`)
        accepted += new Set([...(result.queued ?? []), ...result.synced]).size
      }
    }
    if (selected === agent && !disposed) {
      const verification = await invoke<LocalInventorySyncResult>({ action: 'local.inventory.sync' })
      await services.loadStatus()
      if (selected === agent && !disposed) await Promise.all([agent ? undefined : loadQueue(), loadLocal()])
      if (verification.verification.state === 'unavailable') throw new Error(`任务已受理，清单核验失败：${verification.verification.reason}`)
    }
    return `已受理 ${accepted} 个会话`
  }

  filter.input.addEventListener('input', () => {
    filterQuery = filter.input.value
    listPage = 0
    renderLocalSessions()
  }, { signal })
  clearFilter.addEventListener('click', () => {
    filter.input.value = ''
    filterQuery = ''
    listPage = 0
    renderLocalSessions()
  }, { signal })
  showAll.addEventListener('click', () => { listOpen = true; listPage = 0; renderLocalSessions() }, { signal })
  collapseAll.addEventListener('click', () => { listOpen = false; listPage = 0; renderLocalSessions() }, { signal })
  previousPage.addEventListener('click', () => { if (listPage > 0) listPage -= 1; renderLocalSessions() }, { signal })
  nextPage.addEventListener('click', () => { listPage += 1; renderLocalSessions() }, { signal })

  refreshLocal.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<LocalInventorySyncResult>({ action: 'local.inventory.sync' })
      await Promise.all([discoverAgents(), services.loadStatus()])
      await loadLocal()
      if (result.failures.length || result.verification.state === 'unavailable') {
        throw new Error(`会话缓存刷新不完整：${result.failures[0]?.reason ?? (result.verification.state === 'unavailable' ? result.verification.reason : '')}`)
      }
      return `已刷新本地缓存：${result.sessions} 个会话`
    })
  }, { signal })

  syncAllLocal.addEventListener('click', () => {
    if (!localComplete() || selected?.canSync === false || !services.statusProjection()?.consent.enabled) return
    const targets = pendingLocalSessions()
    if (!targets.length) { services.setFailure('没有需要同步的会话：本地会话都已与服务端一致，或还没有读取到本地会话。'); return }
    void guarded(async () => await syncSessions(targets, false))
  }, { signal })


  const queueFingerprint = (projection: StatusProjection): string => JSON.stringify([
    projection.sync.running,
    projection.sync.pendingSessions,
    projection.sync.lastSyncedAt ?? '',
    projection.queue.prepared,
    projection.queue.sending,
    projection.queue.acknowledged,
    projection.queue.failed,
    projection.queue.dropped,
    projection.queue.conflict,
    projection.tasks?.categories.session.waiting ?? 0,
    projection.tasks?.categories.session.queued ?? 0,
    projection.tasks?.categories.session.running ?? 0,
    projection.tasks?.categories.session.blocked ?? 0,
    projection.tasks?.categories.session.failed ?? 0,
  ])
  let lastQueueFingerprint: string | undefined

  const refreshQueueQuietly = async (): Promise<void> => {
    if (disposed || services.isBusy() || isDocumentHidden(services.ownerDocument)) return
    try {
      await loadQueue(true)
    } catch (error) {
      if (!signal.aborted && !disposed) services.setFailure(`上报队列刷新失败：${failureMessage(error)}；会随下次状态刷新重试。`)
    }
  }

  let inventoryVersion: string | undefined
  let receivedStatus = false
  let lastSyncRunning = false
  services.onStatus(projection => {
    const inventoryChanged = receivedStatus && inventoryVersion !== projection.inventoryVersion
    const syncStopped = receivedStatus && lastSyncRunning && !projection.sync.running
    receivedStatus = true
    inventoryVersion = projection.inventoryVersion
    lastSyncRunning = projection.sync.running
    const nextFingerprint = queueFingerprint(projection)
    const changed = lastQueueFingerprint !== undefined && nextFingerprint !== lastQueueFingerprint
    lastQueueFingerprint = nextFingerprint
    if (inventoryChanged && !disposed && !services.isBusy()) {
      void discoverAgents().then(() => {
        if (!disposed) return loadLocal()
      }).catch(error => {
        if (!disposed) services.setFailure(`读取会话缓存失败：${failureMessage(error)}`)
      })
    } else if (!disposed && !services.isBusy() && ((changed && hasPendingUploadRow()) || (syncStopped && (hasPendingUploadRow() || hasUnsyncedRow())))) {
      if (localLoading) {
        localRefreshQueued = true
      } else {
        void loadLocal().catch(error => {
          if (!disposed) services.setFailure(`读取会话缓存失败：${failureMessage(error)}`)
        })
      }
    }
    renderKpis()
    renderLocalSessions()
    if (!selected && (projection.sync.running || changed)) {
      void refreshQueueQuietly()
    }
  })
  services.onBusy(busy => {
    for (const control of [refreshLocal, syncAllLocal, filter.input, clearFilter]) {
      control.disabled = busy
    }
    renderLocalSessions()
    if (!busy) applyControlState()
  })

  return {
    loadLocal,
    loadQueue,
    dispose: () => {
      disposed = true
    },
  }
}
