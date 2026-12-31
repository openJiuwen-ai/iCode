// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { MAX_FLUSH_BUDGET_MS } from '../../contract.js'
import type {
  AssociateOutcome, AttributionDetailResult, AttributionFileView, AttributionListItem, AttributionListResult,
  AttributionRefreshResult, AttributionSource, AttributionVerdict, CalibrationResult, ClaimView, CodeAttributionCommand,
  CoverageState, DiffHunkView, DiffLineView, DiffPageResult, LocalJudgementPrecondition, SimilarityPolicyView,
  SupersededReason,
} from '../../contract.js'
import {
  ACTOR_LABEL, ATTR_PAGE_SIZE, AUTH_LABEL, BLOCK_REASON_LABEL, CHANGE_KIND_LABEL, COVERAGE_LABEL,
  DIFF_LINEONLY_ROWS, DIFF_PAGE_BYTES, DIFF_RENDER_ROWS, LINE_COMPLETENESS_LABEL, PRESENTATION_STYLE,
  SOURCE_LABEL, SOURCE_OF_TRUTH_LABEL, VERDICT_CLASS, VERDICT_LABEL, VERDICT_ORDER, CommandFailure,
  button, createPageRoot, disclosure, element, externalLink, field, fillSelect, formatTime, infoIcon, section, selectField,
  type PageServices,
} from './shared.js'

declare const BUNDLE_VERSION: string

type AttributionCard = Omit<AttributionListItem, 'attributedFiles' | 'totalFiles' | 'excludedFiles' | 'hasCommitClaim'> & {
  attributedFiles?: number
  totalFiles?: number
  excludedFiles?: number
  hasCommitClaim?: boolean
  sessionTitles?: string[]
  precondition?: LocalJudgementPrecondition
  state?: string
  supersededReason?: SupersededReason
  pinned?: boolean
}

interface AttributionFileState {
  open: boolean
  hunks: DiffHunkView[]
  claims: ClaimView[]
  cursor?: string
  eof: boolean
  error?: string
  cap: number
}

interface AttributionAssociateState {
  url: string
  outcome?: AssociateOutcome
  failure?: { status: number; message: string }
}

export interface AttributionSegment {
  enter(): void
}

export function mountAttribution(root: HTMLElement, services: PageServices): AttributionSegment {
  const signal = services.signal
  const { invoke, guarded } = services

  let attrAttempted = false
  let attrError: string | undefined
  let attrItems: AttributionCard[] = []
  let attrCursor: string | undefined
  let attrAuthority: string[] = []
  let attrReadAt: string | undefined
  let attrPinned: AttributionCard | undefined
  let attrDetail: AttributionDetailResult | undefined
  let attrDetailOpen = false
  let attrFiles = new Map<string, AttributionFileState>()
  let attrAssociate: AttributionAssociateState | undefined
  let attrPolicy: SimilarityPolicyView | undefined
  let attrCalibration: CalibrationResult | undefined
  const attrRepositoryKeys = new Set<string>()
  let attrSweep: AttributionRefreshResult['sweep'] | undefined
  let attrDisabledReason: string | undefined
  let enterScheduled: Promise<void> | undefined
  const attrFilters = { repositoryKey: '', verdict: '', source: '', windowDays: '90', range: '' }

  const attrMain = element('div', ui.splitMain)
  const attrSide = element('div', ui.splitSide)

  const attrGate = element('p', ui.note, '正在读取登录状态…')
  attrGate.setAttribute('role', 'status')
  attrGate.setAttribute('aria-live', 'polite')

  const attrRepository = selectField('仓库', [{ value: '', label: '全部仓库' }])
  const attrVerdict = selectField('判决', [{ value: '', label: '全部判决' }, ...VERDICT_ORDER.map(value => ({ value, label: VERDICT_LABEL[value] }))])
  const attrSource = selectField('来源', [
    { value: '', label: '全部来源' },
    { value: 'commit', label: SOURCE_LABEL.commit },
    { value: 'local_session', label: SOURCE_LABEL.local_session },
  ])
  const attrRange = selectField('时间窗', [
    { value: '', label: '全部时间' },
    { value: '7', label: '近 7 天' },
    { value: '30', label: '近 30 天' },
    { value: '90', label: '近 90 天' },
  ])
  const attrRefresh = button('刷新列表', 'secondary')
  const attrWindow = selectField('刷新窗口（天）', [
    { value: '7', label: '近 7 天' },
    { value: '30', label: '近 30 天' },
    { value: '90', label: '近 90 天' },
    { value: '180', label: '近 180 天' },
    { value: '365', label: '近 365 天' },
  ])
  const attrFilterBar = element('div', ui.actions)
  attrFilterBar.append(attrRepository.wrapper, attrVerdict.wrapper, attrSource.wrapper, attrRange.wrapper, attrWindow.wrapper, attrRefresh)

  const attrUrl = field('MR/PR 链接', '例如 https://code.example.com/group/repo/pull/12')
  const attrLocate = button('定位', 'primary')
  const attrAssociateFromUrl = button('补统计', 'secondary')
  const attrLocateHelp = infoIcon(
    '「定位」打开该 MR 的详情并在列表置顶；「补统计」在本地产出与 sha 判据同口径的声明，已有 sha 判据时服务端会拒绝覆盖。',
    '定位与补统计说明',
  )
  const attrLocateBar = element('div', ui.actions)
  attrFilterBar.className += ' ca-filters'
  attrLocateBar.className += ' ca-locate'
  attrLocateBar.append(attrUrl.wrapper, attrLocate, attrAssociateFromUrl, attrLocateHelp)

  const attrListSection = section('归因列表', 'h4')
  const attrListFacts = element('p', ui.note, '尚未读取。')
  const attrList = element('div', ui.list)
  const attrPagerBar = element('div', ui.actions)
  const clearFilters = button('清空筛选', 'secondary')
  const attrMore = button('加载更多', 'secondary')
  attrPagerBar.append(attrMore)
  attrListSection.body.append(attrListFacts, attrList, attrPagerBar)

  const attrDetailRoot = element('section', ui.section)
  attrDetailRoot.hidden = true
  const attrDetailBar = element('div', ui.actions)
  const attrBack = button('返回列表', 'secondary')
  const attrRepoLink = externalLink('在代码仓打开', '#')
  attrRepoLink.hidden = true
  attrDetailBar.append(attrBack, attrRepoLink)
  const attrDetailHead = element('div', ui.sessionHead)
  const attrDetailTitle = element('p')
  const attrDetailBadge = element('span', ui.verdict, VERDICT_LABEL.undetermined)
  attrDetailHead.append(attrDetailTitle, attrDetailBadge)
  const attrDetailFacts = element('p', ui.note)
  const attrDetailIdentity = element('p', ui.note)
  const attrDetailReason = element('p', ui.note)
  attrDetailReason.hidden = true
  const attrDetailSuperseded = element('p', ui.note)
  attrDetailSuperseded.hidden = true
  const attrSupersededMore = disclosure('查看来源更替')
  const attrSupersededFacts = element('div', ui.list)
  attrSupersededMore.body.append(attrSupersededFacts)
  const attrSessionHead = element('div', 'ca-heading-row')
  attrSessionHead.append(
    element('strong', undefined, '关联会话'),
    infoIcon('按归因行数倒序展示本人会话，他人会话仅聚合计数。', '关联会话说明'),
  )
  const attrSessionList = element('div', ui.list)
  const attrAssociateFacts = element('p', ui.note)
  attrAssociateFacts.hidden = true
  const attrAssociateDetail = element('p', ui.note)
  attrAssociateDetail.hidden = true
  const attrAssociateBar = element('div', ui.actions)
  const attrFilesHead = element('div', 'ca-heading-row')
  attrFilesHead.append(
    element('strong', undefined, '变更文件'),
    infoIcon('展开时按文件拉取正文，收起后释放内存。', '变更文件说明'),
  )
  const attrFilesList = element('div', ui.list)
  attrDetailRoot.append(
    attrDetailBar, attrDetailHead, attrDetailFacts, attrDetailIdentity, attrDetailReason,
    attrDetailSuperseded, attrSupersededMore.root, attrSessionHead, attrSessionList,
    attrAssociateFacts, attrAssociateDetail, attrAssociateBar, attrFilesHead, attrFilesList,
  )

  attrMain.append(attrGate, attrFilterBar, attrLocateBar, attrListSection.root, attrDetailRoot)

  const attrOverview = section('归因概览', 'h4')
  const attrRangeFacts = element('div', ui.list)
  const attrVerdictFacts = element('div', ui.list)
  const attrCoverageFacts = element('div', ui.list)
  const attrReasonFacts = element('div', ui.list)
  attrOverview.body.className += ' ca-overview'
  attrOverview.body.append(attrRangeFacts, attrVerdictFacts, attrCoverageFacts, attrReasonFacts)
  const attrRefreshMore = button('继续刷新', 'secondary')
  attrRefreshMore.hidden = true
  attrOverview.actions.append(attrRefreshMore)

  const attrSources = disclosure('数据来源与标定')
  const attrSourceFacts = element('div', ui.list)
  const attrCalibrationFacts = element('p', ui.note, '尚未运行本机标定。')
  attrSources.body.append(attrSourceFacts, attrCalibrationFacts)
  const attrCalibrate = button('运行本机标定', 'secondary')
  attrSources.actions.append(attrCalibrate)

  attrSide.append(attrOverview.root, attrSources.root)
  root.append(attrMain, attrSide)

  const attrSignedIn = (): boolean => services.statusProjection()?.auth === 'ready'

  function attrGateText(): string {
    const current = services.statusProjection()
    if (current === undefined) return '正在读取登录状态…'
    if (current.auth === 'ready') return ''
    return `需要登录：${AUTH_LABEL[current.auth]}。`
  }

  function renderGate(): void {
    const gate = attrGateText()
    attrGate.hidden = gate === ''
    attrGate.textContent = gate
  }

  const attrRangeFilter = (): string | undefined => {
    const days = Number(attrFilters.range)
    if (!attrFilters.range || !Number.isFinite(days) || days <= 0) return undefined
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  }

  const attrListCommand = (cursor?: string): CodeAttributionCommand => ({
    action: 'attribution.list',
    limit: ATTR_PAGE_SIZE,
    ...(attrFilters.repositoryKey ? { repositoryKey: attrFilters.repositoryKey } : {}),
    ...(attrFilters.verdict ? { verdict: attrFilters.verdict as AttributionVerdict } : {}),
    ...(attrFilters.source ? { source: attrFilters.source as AttributionSource } : {}),
    ...(attrRangeFilter() === undefined ? {} : { from: attrRangeFilter()! }),
    ...(cursor === undefined ? {} : { pageCursor: cursor }),
  })

  const attrRefreshCommand = (): CodeAttributionCommand => ({
    action: 'attribution.refresh',
    limit: ATTR_PAGE_SIZE,
    budgetMs: MAX_FLUSH_BUDGET_MS,
    windowDays: Number(attrFilters.windowDays),
    ...(attrFilters.repositoryKey ? { repositoryKey: attrFilters.repositoryKey } : {}),
    ...(attrFilters.verdict ? { verdict: attrFilters.verdict as AttributionVerdict } : {}),
    ...(attrFilters.source ? { source: attrFilters.source as AttributionSource } : {}),
    ...(attrRangeFilter() === undefined ? {} : { from: attrRangeFilter()! }),
  })

  const attributionCards = (): AttributionCard[] => {
    const cards: AttributionCard[] = []
    if (attrPinned !== undefined) cards.push(attrPinned)
    for (const item of attrItems) {
      if (attrPinned !== undefined && attrPinned.repositoryKey === item.repositoryKey && attrPinned.number === item.number) continue
      cards.push(item)
    }
    return cards
  }

  const attribCardFromDetail = (detail: AttributionDetailResult): AttributionCard => {
    const pr = detail.pullRequest
    const run = detail.run
    return {
      repositoryKey: pr.repositoryKey,
      number: pr.number,
      verdict: run.verdict,
      attributedAddedLines: run.attributedAddedLines,
      totalAddedLines: run.totalAddedLines,
      bySource: run.bySource,
      sourceOfTruth: run.sourceOfTruth,
      lineCompleteness: run.lineCompleteness,
      coverageState: run.coverageState,
      reasons: run.reasons,
      ...(pr.title === undefined ? {} : { title: pr.title }),
      ...(pr.state === undefined ? {} : { state: pr.state }),
      ...(pr.webUrl === undefined ? {} : { webUrl: pr.webUrl }),
      ...(pr.headRef === undefined ? {} : { headRef: pr.headRef }),
      ...(pr.baseRef === undefined ? {} : { baseRef: pr.baseRef }),
      ...(pr.headSha === undefined ? {} : { headSha: pr.headSha }),
      ...(pr.updatedAt === undefined ? {} : { updatedAt: pr.updatedAt }),
      sessionCount: detail.sessions.mine.length,
      sessionTitles: detail.sessions.mine.map(row => row.title ?? `会话 ${row.sessionId.slice(0, 8)}`),
      attributedFiles: detail.files.filter(file => file.attributedLines > 0).length,
      totalFiles: detail.files.length,
      hasCommitClaim: detail.precondition.hasCommitClaim,
      precondition: detail.precondition,
      ...(run.supersededReason === undefined ? {} : { supersededReason: run.supersededReason }),
      pinned: true,
    }
  }

  const attrBranchFact = (card: AttributionCard): string => card.headRef !== undefined && card.baseRef !== undefined
    ? `分支 ${card.headRef} → ${card.baseRef}`
    : ''

  const attrSessionFact = (card: AttributionCard): string => {
    const titles = card.sessionTitles ?? []
    if (titles.length) return `会话：${titles.slice(0, 3).join('、')}${titles.length > 3 ? ` +${titles.length - 3}` : ''}`
    if (card.sessionCount > 0) return `会话 ${card.sessionCount} 个`
    return '未关联到会话'
  }

  const renderAttributionCard = (card: AttributionCard): HTMLElement => {
    const cardRoot = element('div', ui.section)
    const head = element('div', ui.sessionHead)
    const heading = card.title ? `${card.repositoryKey} !${card.number} ${card.title}` : `MR !${card.number}`
    head.append(element('p', undefined, card.pinned === true ? `${heading}（URL 定位）` : heading), element('span', VERDICT_CLASS[card.verdict], VERDICT_LABEL[card.verdict]))
    cardRoot.append(head)

    const fact1 = [
      card.state === undefined ? '' : `状态 ${card.state}`,
      attrBranchFact(card),
      card.headSha === undefined ? '' : `提交 ${card.headSha.slice(0, 8)}`,
      card.updatedAt === undefined ? '' : `更新 ${formatTime(card.updatedAt)}`,
    ].filter(Boolean).join(' · ')
    if (fact1) cardRoot.append(element('p', ui.note, fact1))
    const fileFact = card.attributedFiles === undefined || card.totalFiles === undefined
      ? ''
      : ` · 文件 ${card.attributedFiles}/${card.totalFiles}`
    const origin = `归因 ${card.attributedAddedLines}/${card.totalAddedLines} 行${fileFact} · 来源 提交 ${card.bySource.commit ?? 0} 行 / 本地 ${card.bySource.local_session ?? 0} 行`
    cardRoot.append(element('p', ui.note, card.supersededReason === undefined ? origin : `${origin} · 已由 sha 判据取代本地补录`))
    cardRoot.append(element('p', ui.note, attrSessionFact(card)))
    if (card.reasons.length) cardRoot.append(element('p', ui.note, card.verdict === 'undetermined' ? `未判定原因：${card.reasons.join('、')}` : `原因：${card.reasons.join('、')}`))
    if (card.lineCompleteness === 'partial' || card.coverageState !== 'complete') {
      cardRoot.append(element('p', ui.note, `分母不完整：line_completeness=${card.lineCompleteness} · coverage=${card.coverageState}`))
    }
    if ((card.excludedFiles ?? 0) > 0) cardRoot.append(element('p', ui.note, `已排除生成物 ${card.excludedFiles} 个文件`))

    const actions = element('div', ui.actions)
    const open = button('查看详情', 'secondary')
    open.disabled = services.isBusy() || !attrSignedIn()
    open.addEventListener('click', () => { void openAttributionDetail({ repositoryKey: card.repositoryKey, number: card.number }, card.pinned === true) }, { signal })
    actions.append(open)
    const webUrl = card.webUrl
    if (webUrl !== undefined) actions.append(externalLink('在代码仓打开', webUrl))
    const canAssociate = card.precondition === undefined
      ? card.hasCommitClaim === false && card.verdict === 'undetermined'
      : card.precondition.eligible
    if (canAssociate && webUrl !== undefined) {
      const associate = button('补统计', 'secondary')
      associate.disabled = services.isBusy() || !attrSignedIn()
      associate.addEventListener('click', () => { void runAttributionAssociate(webUrl) }, { signal })
      actions.append(associate)
    }
    cardRoot.append(actions)
    return cardRoot
  }

  const renderClaimTag = (claim: ClaimView): HTMLElement => {
    const label = claim.source === 'commit' ? '[提交]' : '[本地]'
    const session = claim.sessionTitle ?? `会话 ${claim.sessionId.slice(0, 8)}`
    const similarity = claim.localSimilarity === undefined ? '' : `（coverage ${claim.localSimilarity.coverage.toFixed(2)}）`
    return element('span', claim.source === 'commit' ? `${ui.tag} ${ui.tagEvidence}` : `${ui.tag} ${ui.tagLocal}`, `${label} ${session}${similarity}`)
  }

  const renderDiffLine = (line: DiffLineView, claims: Map<number, ClaimView[]>): HTMLElement => {
    const row = element('div', ui.lineRow)
    const number = line.newLine === undefined ? line.oldLine : line.newLine
    row.append(element('span', ui.lineGutter, number === undefined ? '' : String(number)))
    row.append(element('span', ui.lineBody, `${line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '}${line.text}`))
    if (line.kind === 'add') {
      const onLine = line.newLine === undefined ? undefined : claims.get(line.newLine)
      if (onLine === undefined || !onLine.length) row.append(element('span', `${ui.tag} ${ui.tagMuted}`, '（未归因）'))
      else for (const claim of onLine) row.append(renderClaimTag(claim))
    }
    return row
  }

  const renderDiffBody = (state: AttributionFileState): HTMLElement => {
    const claims = new Map<number, ClaimView[]>()
    for (const claim of state.claims) {
      const bucket = claims.get(claim.newLine)
      if (bucket === undefined) claims.set(claim.newLine, [claim])
      else bucket.push(claim)
    }
    const rows: HTMLElement[] = []
    let rendered = 0
    for (const hunk of state.hunks) {
      if (rendered >= state.cap) continue
      rows.push(element('div', ui.lineRow, hunk.header))
      rendered += 1
      for (const line of hunk.lines) {
        if (rendered >= state.cap) continue
        rows.push(renderDiffLine(line, claims))
        rendered += 1
      }
    }
    const list = element('div', ui.lineList)
    list.replaceChildren(...rows)
    return list
  }

  const renderLineOnlyBody = (file: AttributionFileView): HTMLElement => {
    const list = element('div', ui.lineList)
    const numbers: number[] = []
    for (const [start, end] of file.addedRanges) for (let line = start; line <= end && numbers.length < DIFF_LINEONLY_ROWS; line += 1) numbers.push(line)
    list.replaceChildren(...numbers.map(number => {
      const row = element('div', ui.lineRow)
      row.append(element('span', ui.lineGutter, String(number)))
      row.append(element('span', ui.lineBody, '（正文不可用）'))
      return row
    }))
    return list
  }

  function toggleAttributionFile(file: AttributionFileView): void {
    if (services.isBusy() || signal.aborted) return
    const state = attrFiles.get(file.path)
    if (state?.open === true) {
      attrFiles.delete(file.path)
      renderAttribution()
      return
    }
    attrFiles.set(file.path, { open: true, hunks: [], claims: [], eof: false, cap: DIFF_RENDER_ROWS })
    renderAttribution()
    void guarded(async () => { await loadAttributionDiff(file, undefined) })
  }

  function continueAttributionFile(file: AttributionFileView): void {
    const state = attrFiles.get(file.path)
    if (state === undefined) return
    const total = state.hunks.reduce((sum, hunk) => sum + 1 + hunk.lines.length, 0)
    if (total > state.cap) {
      state.cap += DIFF_RENDER_ROWS
      renderAttribution()
      return
    }
    if (state.cursor === undefined) return
    void guarded(async () => { await loadAttributionDiff(file, state.cursor) })
  }

  const loadAttributionDiff = async (file: AttributionFileView, cursor: string | undefined): Promise<void> => {
    const detail = attrDetail
    const state = attrFiles.get(file.path)
    if (detail === undefined || state === undefined) return
    try {
      const page = await invoke<DiffPageResult>({
        action: 'attribution.diff',
        repositoryKey: detail.pullRequest.repositoryKey,
        number: detail.pullRequest.number,
        path: file.path,
        mode: 'full',
        maxBytes: DIFF_PAGE_BYTES,
        ...(cursor === undefined ? {} : { cursor }),
      })
      state.hunks = cursor === undefined ? page.hunks : [...state.hunks, ...page.hunks]
      state.claims = cursor === undefined ? page.claims : [...state.claims, ...page.claims]
      state.cursor = page.cursor
      state.eof = page.eof
      state.error = undefined
    } catch (error) {
      state.hunks = []
      state.claims = []
      state.cursor = undefined
      state.eof = false
      state.error = failureMessage(error)
      renderAttribution()
      throw error
    }
    renderAttribution()
  }

  const renderAttributionFileCard = (file: AttributionFileView): HTMLElement => {
    const state = attrFiles.get(file.path)
    const open = state?.open === true
    const card = element('div', ui.section)
    const head = element('div', ui.sessionHead)
    head.append(element('p', undefined, `${file.path} · ${CHANGE_KIND_LABEL[file.changeKind] ?? file.changeKind} · +${file.additions} −${file.deletions} · 归因 ${file.attributedLines} 行`))
    const toggle = button(open ? '折叠正文' : '展开正文', 'secondary')
    toggle.disabled = services.isBusy() || !attrSignedIn()
    toggle.addEventListener('click', () => { toggleAttributionFile(file) }, { signal })
    head.append(toggle)
    card.append(head)
    if (file.binary) card.append(element('p', ui.note, '二进制文件：仅展示文件级结论。'))
    if (state?.claims.some(claim => claim.evidenceLevel === 'file_only') === true) {
      card.append(element('p', ui.note, '该文件仅具备文件级归因证据（file_only）。'))
    }
    if (state?.error !== undefined) {
      card.append(element('p', `${ui.note} error`, `正文不可用：${state.error}`))
      card.append(renderLineOnlyBody(file))
      const webUrl = attrDetail?.pullRequest.webUrl
      if (webUrl !== undefined) card.append(externalLink('在代码仓打开', webUrl))
    } else if (open && state !== undefined) {
      card.append(renderDiffBody(state))
      const total = state.hunks.reduce((sum, hunk) => sum + 1 + hunk.lines.length, 0)
      const facts = [
        `行级声明 ${state.claims.filter(claim => claim.evidenceLevel !== 'file_only').length} 条 · ${total} 行`,
        state.eof ? '已完整加载' : '还有后续分页',
      ]
      if (total > state.cap) facts.push(`当前渲染前 ${state.cap} 行`)
      card.append(element('p', ui.note, facts.join(' · ')))
      if (!state.eof || total > state.cap) {
        const more = button('继续加载', 'secondary')
        more.disabled = services.isBusy() || !attrSignedIn()
        more.addEventListener('click', () => { continueAttributionFile(file) }, { signal })
        card.append(more)
      }
    }
    return card
  }

  function renderAttributionAssociate(detail: AttributionDetailResult): void {
    const pr = detail.pullRequest
    attrAssociateBar.replaceChildren()
    attrAssociateDetail.hidden = true
    attrAssociateDetail.textContent = ''
    const state = attrAssociate
    if (state === undefined) {
      attrAssociateFacts.hidden = false
      if (!detail.precondition.eligible) {
        attrAssociateFacts.textContent = `已有 sha 判据（${VERDICT_LABEL[detail.precondition.verdict]} · 覆盖 ${COVERAGE_LABEL[detail.precondition.coverageState]}）。`
        return
      }
      const webUrl = pr.webUrl
      if (webUrl === undefined) {
        attrAssociateFacts.textContent = '缺少 MR/PR 链接，请在上方输入框粘贴链接后点「补统计」。'
        return
      }
      attrAssociateFacts.textContent = `尚无 sha 判据（${VERDICT_LABEL[detail.precondition.verdict]} · 覆盖 ${COVERAGE_LABEL[detail.precondition.coverageState]}）。`
      const run = button('补统计', 'secondary')
      run.disabled = services.isBusy() || !attrSignedIn()
      run.addEventListener('click', () => { void runAttributionAssociate(webUrl) }, { signal })
      attrAssociateBar.append(run)
      return
    }
    attrAssociateFacts.hidden = false
    const failure = state.failure
    if (failure !== undefined) {
      attrAssociateFacts.textContent = failure.status === 409
        ? `数据已同步，请刷新：${failure.message}`
        : `补统计失败（HTTP ${failure.status === 0 ? '无状态码' : failure.status}）：${failure.message}`
      return
    }
    const outcome = state.outcome
    if (outcome === undefined) {
      attrAssociateFacts.textContent = '补统计进行中…'
      return
    }
    if (outcome.outcome === 'associated') {
      attrAssociateFacts.textContent = `补统计完成：${outcome.sessions} 个会话 · ${outcome.lines} 行 · 判决 ${VERDICT_LABEL[outcome.verdict]}${outcome.superseded ? ` · 已取代此前本地补录 ${outcome.superseded} 行` : ''}`
      return
    }
    if (outcome.outcome === 'cancelled') {
      attrAssociateFacts.textContent = '本地没有与该 MR 修改内容强相关的会话，未产生归因结论'
      attrAssociateDetail.hidden = false
      attrAssociateDetail.textContent = `候选会话 ${outcome.candidates} 个 · 已比对新增块 ${outcome.screened} 个`
      const retry = button('再试一次', 'secondary')
      retry.disabled = services.isBusy() || !attrSignedIn()
      retry.addEventListener('click', () => { void runAttributionAssociate(state.url) }, { signal })
      attrAssociateBar.append(retry)
      return
    }
    if (outcome.outcome === 'blocked') {
      const label = BLOCK_REASON_LABEL[outcome.reason]
      attrAssociateFacts.textContent = `补统计被阻塞：${outcome.reason}${label === undefined ? '' : `（${label}）`}`
      attrAssociateDetail.hidden = false
      attrAssociateDetail.textContent = outcome.detail
      if (outcome.reason === 'budget_exceeded') {
        const again = button('继续', 'secondary')
        again.disabled = services.isBusy() || !attrSignedIn()
        again.addEventListener('click', () => { void runAttributionAssociate(state.url) }, { signal })
        attrAssociateBar.append(again)
      }
      return
    }
    attrAssociateFacts.textContent = `本次补统计未完成：剩余 ${outcome.remaining.files} 个文件 · ${outcome.remaining.bytes} 字节`
    const again = button('继续', 'secondary')
    again.disabled = services.isBusy() || !attrSignedIn()
    again.addEventListener('click', () => { void runAttributionAssociate(state.url, outcome.cursor) }, { signal })
    attrAssociateBar.append(again)
  }

  function renderAttributionDetail(): void {
    const detail = attrDetail
    if (detail === undefined) return
    const pr = detail.pullRequest
    const run = detail.run
    attrDetailTitle.textContent = pr.title ? `${pr.repositoryKey} !${pr.number} ${pr.title}` : `MR !${pr.number}`
    attrDetailBadge.className = VERDICT_CLASS[run.verdict]
    attrDetailBadge.textContent = VERDICT_LABEL[run.verdict]
    const attributedFiles = detail.files.filter(file => file.attributedLines > 0).length
    attrDetailFacts.textContent = `归因 ${run.attributedAddedLines}/${run.totalAddedLines} 行 · 分母 ${LINE_COMPLETENESS_LABEL[run.lineCompleteness]} · 覆盖 ${COVERAGE_LABEL[run.coverageState]} · 文件 ${attributedFiles}/${detail.files.length}`
    attrDetailIdentity.textContent = [
      `身份 ${ACTOR_LABEL[run.actorState]}`,
      `来源 提交 ${run.bySource.commit ?? 0} 行 / 本地 ${run.bySource.local_session ?? 0} 行`,
      `结论来源 ${SOURCE_OF_TRUTH_LABEL[run.sourceOfTruth]}`,
      pr.headSha === undefined ? '' : `提交 ${pr.headSha.slice(0, 8)}`,
      pr.updatedAt === undefined ? '' : `更新 ${formatTime(pr.updatedAt)}`,
    ].filter(Boolean).join(' · ')
    attrDetailReason.hidden = run.reasons.length === 0
    attrDetailReason.textContent = run.reasons.length ? `原因：${run.reasons.join('、')}` : ''
    attrDetailSuperseded.hidden = run.supersededReason === undefined
    attrDetailSuperseded.textContent = run.supersededReason === undefined
      ? ''
      : `此前的本地补录已由 sha 判据取代（${run.supersededReason}）。`
    attrSupersededMore.root.hidden = run.supersededReason === undefined
    attrSupersededFacts.replaceChildren(
      element('p', ui.note, `取代原因：${run.supersededReason ?? '（无）'} · 当前结论来源：${SOURCE_OF_TRUTH_LABEL[run.sourceOfTruth]}`),
      element('p', ui.note, `来源拆分：提交 ${run.bySource.commit ?? 0} 行 / 本地 ${run.bySource.local_session ?? 0} 行`),
    )
    const webUrl = pr.webUrl
    attrRepoLink.hidden = webUrl === undefined
    if (webUrl !== undefined) attrRepoLink.href = webUrl
    attrDetailBar.replaceChildren(attrBack, attrRepoLink)

    const mine = [...detail.sessions.mine].sort((left, right) => right.lines - left.lines)
    const sessionRows = mine.map(row => element('p', ui.note,
      `会话 ${row.title ?? '（无标题）'} ${row.sessionId.slice(0, 12)} · 本人 · ${SOURCE_LABEL[row.source]} · ${row.lines} 行 · ${row.files} 文件`))
    if (!mine.length) sessionRows.push(element('p', ui.note, '未关联到已上报会话。'))
    if (detail.sessions.others.declarations > 0) {
      sessionRows.push(element('p', ui.note, `他人（已聚合）· 声明 ${detail.sessions.others.declarations} 条 · ${detail.sessions.others.lines} 行`))
    }
    attrSessionList.replaceChildren(...sessionRows)

    renderAttributionAssociate(detail)
    attrFilesList.replaceChildren(...(detail.files.length
      ? detail.files.map(renderAttributionFileCard)
      : [element('p', ui.empty, '该 MR 没有可读的变更文件。')]))
  }

  function renderAttributionList(): void {
    const cards = attributionCards()
    const failed = attrAttempted && attrError !== undefined
    attrListFacts.className = failed ? `${ui.note} error` : ui.note
    if (!attrAttempted) attrListFacts.textContent = '正在加载归因列表…'
    else if (attrError !== undefined) attrListFacts.textContent = `读取归因列表失败：${attrError}`
    else if (!cards.length) attrListFacts.textContent = ''
    else attrListFacts.textContent = `已加载 ${cards.length} 条${attrCursor === undefined ? '（已到末页）' : '（还有下一页）'}${attrPinned === undefined ? '' : ' · 含 1 条 URL 定位'}`
    const filtered = attrFilters.repositoryKey || attrFilters.range || attrFilters.source || attrFilters.verdict
    if (cards.length) attrList.replaceChildren(...cards.map(renderAttributionCard))
    else if (!attrAttempted || failed) attrList.replaceChildren()
    else attrList.replaceChildren(element('p', ui.empty, filtered ? '没有符合条件的归因结论。' : '暂无归因记录。'))
    if (filtered && !cards.length && attrAttempted && !failed) attrList.append(clearFilters)
    attrMore.hidden = attrCursor === undefined
  }

  function countRow(label: string, count: number): HTMLElement {
    const row = element('p', 'ca-count-row')
    row.append(element('span', ui.note, label), element('b', undefined, `${count} 条`))
    return row
  }

  function renderAttributionSide(): void {
    const cards = attributionCards()
    const sweep = attrSweep
    attrRangeFacts.replaceChildren(
      element('p', ui.note, `已加载 ${attrItems.length} 条${attrCursor === undefined ? '' : '（有下一页）'}${attrPinned === undefined ? '' : ' · 置顶 1 条'}${attrAuthority.length ? ` · 连接 ${attrAuthority.length} 个` : ''}`),
      ...(sweep === undefined
        ? []
        : [element('p', ui.note, `扫描 ${sweep.examined} 个 · 重算 ${sweep.computed} 个 · 剩余 ${sweep.remaining} 个 · 窗口 ${attrFilters.windowDays} 天`)]),
      ...(sweep !== undefined && sweep.skipped.length
        ? [element('p', ui.note, `跳过 ${sweep.skipped.length} 个：${sweep.skipped.slice(0, 5).map(entry => `!${entry.number} ${entry.reason}`).join('、')}${sweep.skipped.length > 5 ? ` +${sweep.skipped.length - 5}` : ''}`)]
        : []),
      element('p', ui.note, `${attrFilters.repositoryKey || '全部仓库'} · ${attrFilters.verdict ? VERDICT_LABEL[attrFilters.verdict as AttributionVerdict] : '全部判决'} · ${attrFilters.source ? SOURCE_LABEL[attrFilters.source as AttributionSource] : '全部来源'}`),
      element('p', ui.note, attrReadAt === undefined ? '尚未读取' : `读取于 ${formatTime(attrReadAt)}`),
    )
    const verdicts = new Map<AttributionVerdict, number>()
    const coverage: Record<CoverageState, number> = { complete: 0, partial: 0, none: 0 }
    let incomplete = 0
    const reasons = new Map<string, number>()
    for (const card of cards) {
      verdicts.set(card.verdict, (verdicts.get(card.verdict) ?? 0) + 1)
      coverage[card.coverageState] += 1
      if (card.lineCompleteness === 'partial') incomplete += 1
      if (card.verdict === 'undetermined') for (const reason of card.reasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
    }
    attrVerdictFacts.hidden = attrCoverageFacts.hidden = cards.length === 0
    attrReasonFacts.hidden = reasons.size === 0
    attrVerdictFacts.replaceChildren(
      element('strong', undefined, `判决分布（${cards.length} 条）`),
      ...VERDICT_ORDER.map(verdict => countRow(VERDICT_LABEL[verdict], verdicts.get(verdict) ?? 0)),
    )
    attrCoverageFacts.replaceChildren(
      element('strong', undefined, '覆盖状态'),
      ...(['complete', 'partial', 'none'] as CoverageState[]).map(state => countRow(COVERAGE_LABEL[state], coverage[state])),
      countRow('分母不完整', incomplete),
    )
    attrReasonFacts.replaceChildren(
      element('strong', undefined, '未判定原因'),
      ...[...reasons].sort((left, right) => right[1] - left[1]).map(([code, count]) => countRow(code, count)),
    )
    attrSourceFacts.replaceChildren(
      element('p', ui.note, `代码仓连接：${attrAuthority.length ? attrAuthority.join('、') : '未配置'}`),
      element('p', ui.note, attrPolicy === undefined
        ? '相似度标定：未获取'
        : `相似度标定：${attrPolicy.state === 'calibrated' ? '已标定' : '未标定'} · v${attrPolicy.algorithmVersion}${attrPolicy.thresholdSetId === undefined ? '' : ` · ${attrPolicy.thresholdSetId}`}`),
    )
    attrCalibrationFacts.textContent = attrCalibration === undefined
      ? '尚未运行本机标定。'
      : attrCalibration.outcome === 'nothing-to-do'
        ? `本机标定：没有可用样本（${attrCalibration.state}）`
        : `本机标定：上报 ${attrCalibration.samples} 个 MR · 贡献者 ${attrCalibration.contributors} · ${attrCalibration.state}${attrCalibration.thresholdSetId === undefined ? '' : ` · ${attrCalibration.thresholdSetId}`}`
  }

  function renderAttribution(): void {
    renderGate()
    if (attrDisabledReason !== undefined) {
      attrListSection.root.hidden = false
      attrDetailRoot.hidden = true
      attrListFacts.className = ui.note
      attrListFacts.textContent = attrDisabledReason
      attrList.replaceChildren(element('p', ui.empty, attrDisabledReason))
      attrMore.hidden = true
      applyAttrControlState()
      return
    }
    const keys = [...attrRepositoryKeys].sort()
    const options = [{ value: '', label: '全部仓库' }, ...keys.map(key => ({ value: key, label: key }))]
    if (attrFilters.repositoryKey && !keys.includes(attrFilters.repositoryKey)) options.push({ value: attrFilters.repositoryKey, label: attrFilters.repositoryKey })
    fillSelect(attrRepository.select, options, attrFilters.repositoryKey)
    attrVerdict.select.value = attrFilters.verdict
    attrSource.select.value = attrFilters.source
    attrWindow.select.value = attrFilters.windowDays
    attrRange.select.value = attrFilters.range
    const showDetail = attrDetailOpen && attrDetail !== undefined
    attrListSection.root.hidden = showDetail
    attrDetailRoot.hidden = !showDetail
    renderAttributionList()
    if (showDetail) renderAttributionDetail()
    renderAttributionSide()
    applyAttrControlState()
  }

  function applyAttrControlState(): void {
    if (attrDisabledReason !== undefined) {
      for (const control of [attrRepository.select, attrVerdict.select, attrSource.select, attrRange.select, attrWindow.select, attrRefresh, attrRefreshMore, attrLocate, attrAssociateFromUrl, attrUrl.input, attrCalibrate]) {
        control.disabled = true
      }
      attrMore.disabled = true
      attrRefreshMore.hidden = true
      return
    }
    if (services.isBusy()) return
    const signedIn = attrSignedIn()
    for (const control of [attrRepository.select, attrVerdict.select, attrSource.select, attrRange.select, attrWindow.select, attrRefresh, attrRefreshMore, attrLocate, attrAssociateFromUrl, attrUrl.input, attrCalibrate]) {
      control.disabled = !signedIn
    }
    attrMore.disabled = !signedIn || attrCursor === undefined
    attrRefreshMore.hidden = !((attrSweep?.remaining ?? 0) > 0)
  }

  const loadAttributionList = async (cursor?: string): Promise<void> => {
    const result = await invoke<AttributionListResult>(attrListCommand(cursor))
    attrError = undefined
    attrAuthority = result.repositoryAuthority
    attrReadAt = new Date().toISOString()
    attrCursor = result.nextCursor
    for (const item of result.items) attrRepositoryKeys.add(item.repositoryKey)
    attrItems = cursor === undefined ? result.items : [...attrItems, ...result.items]
  }

  const loadAttributionRefresh = async (): Promise<void> => {
    attrSweep = undefined
    attrPinned = undefined
    const result = await invoke<AttributionRefreshResult>(attrRefreshCommand())
    attrError = undefined
    attrAuthority = result.repositoryAuthority
    attrReadAt = new Date().toISOString()
    attrSweep = result.sweep
    attrItems = result.items
    for (const item of result.items) attrRepositoryKeys.add(item.repositoryKey)
    attrCursor = result.nextCursor
  }

  const runAttributionLoad = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work()
    } catch (error) {
      attrError = failureMessage(error)
      renderAttribution()
      throw error
    }
    renderAttribution()
  }

  const refreshAttributionList = async (cursor?: string): Promise<void> => runAttributionLoad(async () => { await loadAttributionList(cursor) })
  const refreshAttributionSweep = async (): Promise<void> => runAttributionLoad(async () => { await loadAttributionRefresh() })

  const applyAttributionDetail = (detail: AttributionDetailResult, options: { pin?: boolean } = {}): void => {
    const previous = attrDetail?.pullRequest
    const next = detail.pullRequest
    if (previous === undefined || previous.repositoryKey !== next.repositoryKey || previous.number !== next.number) attrAssociate = undefined
    attrRepositoryKeys.add(next.repositoryKey)
    attrDetail = detail
    attrDetailOpen = true
    attrPolicy = detail.similarityPolicy
    attrFiles = new Map()
    if (options.pin === true) attrPinned = attribCardFromDetail(detail)
    else if (attrPinned !== undefined && attrPinned.repositoryKey === next.repositoryKey && attrPinned.number === next.number) attrPinned = attribCardFromDetail(detail)
    renderAttribution()
  }

  const openAttributionDetail = async (ref: { repositoryKey: string; number: number }, pin: boolean): Promise<void> => {
    await guarded(async () => {
      const detail = await invoke<AttributionDetailResult>({ action: 'attribution.get', repositoryKey: ref.repositoryKey, number: ref.number })
      applyAttributionDetail(detail, { pin })
      return `已读取 ${ref.repositoryKey} !${ref.number} 的归因详情`
    })
  }

  const locateAttribution = async (): Promise<void> => {
    const url = attrUrl.input.value.trim()
    if (!url) { services.setFailure('请先填写 MR/PR 链接，再点「定位」。'); return }
    await guarded(async () => {
      const detail = await invoke<AttributionDetailResult & { repositoryKey: string; number: number }>({ action: 'attribution.locate', url })
      applyAttributionDetail(detail, { pin: true })
      return `已定位 ${detail.pullRequest.repositoryKey} !${detail.pullRequest.number}`
    })
  }

  const runAttributionAssociate = async (url: string, cursor?: string): Promise<void> => {
    const trimmed = url.trim()
    if (!trimmed) { services.setFailure('请先填写 MR/PR 链接，再点「补统计」。'); return }
    if (services.isBusy() || signal.aborted) return
    await guarded(async () => {
      attrAssociate = { url: trimmed }
      renderAttribution()
      let outcome: AssociateOutcome
      try {
        outcome = await invoke<AssociateOutcome>({
          action: 'attribution.associate',
          url: trimmed,
          budgetMs: MAX_FLUSH_BUDGET_MS,
          ...(cursor === undefined ? {} : { cursor }),
        })
      } catch (error) {
        const status = error instanceof CommandFailure ? error.status : 0
        attrAssociate = { url: trimmed, failure: { status, message: failureMessage(error) } }
        renderAttribution()
        return status === 409 ? '补统计被拒绝：数据已同步，请刷新' : '补统计失败：原因见补统计区'
      }
      attrAssociate = { url: trimmed, outcome }
      attrUrl.input.value = trimmed
      if (outcome.outcome === 'associated') {
        const detail = await invoke<AttributionDetailResult>({ action: 'attribution.get', repositoryKey: outcome.repositoryKey, number: outcome.number })
        applyAttributionDetail(detail)
        return `补统计完成：${outcome.sessions} 个会话 · ${outcome.lines} 行`
      }
      renderAttribution()
      if (outcome.outcome === 'cancelled') return '补统计取消：本地没有强相关会话'
      if (outcome.outcome === 'blocked') return `补统计被阻塞：${outcome.reason}${BLOCK_REASON_LABEL[outcome.reason] === undefined ? '' : `（${BLOCK_REASON_LABEL[outcome.reason]}）`}`
      return `补统计未完成：还剩 ${outcome.remaining.files} 个文件`
    })
  }

  const calibrate = async (): Promise<void> => {
    await guarded(async () => {
      const result = await invoke<CalibrationResult>({ action: 'attribution.calibrate', limit: 20, budgetMs: MAX_FLUSH_BUDGET_MS })
      attrCalibration = result
      renderAttribution()
      return result.outcome === 'nothing-to-do' ? '本机标定：没有可用样本' : `本机标定：已上报样本 ${result.samples} 个 MR · 服务端状态 ${result.state}`
    })
  }

  attrRefresh.addEventListener('click', () => {
    void guarded(async () => {
      attrAttempted = true
      attrDetailOpen = false
      await refreshAttributionSweep()
      return attrSweep === undefined ? '归因列表已刷新' : `归因已刷新：扫描 ${attrSweep.examined} 个 · 重算 ${attrSweep.computed} 个 · 剩余 ${attrSweep.remaining} 个`
    })
  }, { signal })

  attrRefreshMore.addEventListener('click', () => {
    void guarded(async () => {
      await refreshAttributionSweep()
      return attrSweep === undefined ? '归因已刷新' : `继续刷新完成：扫描 ${attrSweep.examined} 个 · 重算 ${attrSweep.computed} 个 · 剩余 ${attrSweep.remaining} 个`
    })
  }, { signal })

  attrWindow.select.addEventListener('change', () => { attrFilters.windowDays = attrWindow.select.value }, { signal })

  const applyListFilters = () => guarded(async () => {
    attrAttempted = true
    attrItems = []
    attrCursor = undefined
    attrDetailOpen = false
    await refreshAttributionList()
  })
  clearFilters.addEventListener('click', () => {
    Object.assign(attrFilters, { repositoryKey: '', verdict: '', source: '', range: '' })
    void applyListFilters()
  }, { signal })

  for (const filter of [
    { select: attrRepository.select, key: 'repositoryKey' as const },
    { select: attrVerdict.select, key: 'verdict' as const },
    { select: attrSource.select, key: 'source' as const },
    { select: attrRange.select, key: 'range' as const },
  ]) {
    filter.select.addEventListener('change', () => {
      attrFilters[filter.key] = filter.select.value
      void applyListFilters()
    }, { signal })
  }

  attrMore.addEventListener('click', () => {
    void guarded(async () => { await refreshAttributionList(attrCursor) })
  }, { signal })
  attrBack.addEventListener('click', () => { attrDetailOpen = false; renderAttribution() }, { signal })
  attrLocate.addEventListener('click', () => { void locateAttribution() }, { signal })
  attrAssociateFromUrl.addEventListener('click', () => { void runAttributionAssociate(attrUrl.input.value) }, { signal })
  attrCalibrate.addEventListener('click', () => { void calibrate() }, { signal })

  services.onStatus(() => {
    renderGate()
    applyAttrControlState()
  })
  services.onBusy(busy => {
    for (const control of [clearFilters, attrRefresh, attrRefreshMore, attrLocate, attrAssociateFromUrl, attrUrl.input, attrCalibrate, attrRepository.select, attrVerdict.select, attrSource.select, attrRange.select, attrWindow.select]) {
      control.disabled = busy
    }
    renderAttribution()
  })

  const runInitialLoad = async (): Promise<void> => {
    if (signal.aborted) return
    if (services.isBusy()) await services.whenIdle()
    if (signal.aborted) return
    if (attrAttempted && attrSignedIn() && attrDisabledReason === undefined) return
    await guarded(async () => {
      attrAttempted = true
      const projection = await services.loadStatus()
      if (projection.attributionMode === 'git-ai') {
        attrDisabledReason = '已选择本机 Git AI：iCode Teams 的代码归因功能已停用，归因请在本机 Git AI 中查看。'
        renderAttribution()
        return '已选择本机 Git AI：Teams 代码归因已停用'
      }
      attrDisabledReason = undefined
      if (!attrSignedIn()) {
        renderAttribution()
        return '需要登录：归因列表与刷新不可用'
      }
      await refreshAttributionList()
    })
  }

  return {
    enter: () => {
      if (signal.aborted) return
      if (enterScheduled !== undefined) return
      const task = runInitialLoad().finally(() => {
        if (enterScheduled === task) enterScheduled = undefined
      })
      enterScheduled = task
    },
  }
}

export function mountAttributionPage(container: HTMLElement, context: ObservedUiMountContext): () => void {
  const root = createPageRoot(container, context, BUNDLE_VERSION)
  const { services, status, failure } = root
  status.dataset.pageStatus = ''

  const head = element('div', ui.panelHead)
  const nav = element('div', ui.actions)
  const sessionsLink = element('a', ui.button, '返回会话')
  sessionsLink.href = '#agent-sessions'
  const settingsLink = element('a', ui.button, '代码归因设置')
  settingsLink.href = '#extension/code-attribution/code-attribution-settings'
  nav.append(sessionsLink, settingsLink)
  head.append(nav, status)

  const pane = element('div', ui.split)
  pane.id = 'code-attribution-workspace'

  const style = element('style')
  style.textContent = PRESENTATION_STYLE

  container.id = 'code-attribution'
  container.className = ui.stack
  container.replaceChildren(failure, head, pane, style)

  const attribution = mountAttribution(pane, services)
  attribution.enter()

  return () => {
    root.dispose()
    container.replaceChildren()
  }
}
