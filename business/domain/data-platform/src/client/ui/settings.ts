// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { confirmAction, ui, uiIconSvg, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import type {
  CollectionResult, ConsentResult,
  HookDiscardResult, HookEntryReport, HookExecutionsResult,
  HookInspection, HookRepairResult, HookRepositoryReport, HooksResult,
  RepositoryAddResult, RepositoryRemoveResult, SessionSource, StatusProjection,
} from '../../contract.js'
import type { ResolvedIcodeLayout } from '../inventory.js'
import { storageWarning } from '../session-filter.js'
import {
  AUTH_LABEL, BINDING_LABEL, EXECUTION_LABEL, HOOK_ENTRY_LABEL, HOOK_LABEL, SERVER_LABEL,
  button, createInvoke, element, field, formatTime, section, PRESENTATION_STYLE,
} from './shared.js'

declare const BUNDLE_VERSION: string

export function detectSyncAuthBlocked(projection: StatusProjection | undefined): string | undefined {
  if (!projection || !projection.consent.enabled) return undefined
  const err = projection.lastError
  if (!err || !/(?:403|未授权|unauthorized|forbidden|account-access|身份未就绪|登录已失效)/i.test(err)) return undefined
  const queuePending = projection.queue.prepared + projection.queue.sending + projection.queue.failed
  const pendingCount = queuePending + projection.sync.pendingSessions + (projection.tasks?.categories.session.blocked ?? 0)
  return pendingCount > 0 ? err : undefined
}

function summarizeRepoBindingReason(root: string, reason: string | undefined): string | undefined {
  if (!reason) return undefined
  const withoutRoot = reason.split(root).join('').replace(/\s*['"`]\s*['"`]\s*/g, ' ').trim()
  if (/ENOENT|no such file or directory/i.test(reason)) return '路径不存在'
  if (/EACCES|EPERM|permission denied/i.test(reason)) return '无访问权限'
  if (/ENOTDIR|not a directory/i.test(reason)) return '目标不是目录'
  return withoutRoot || reason
}

export function deriveSettingsStatusLabel(
  projection: StatusProjection | undefined,
  hooks: HookInspection | undefined,
): string {
  if (!projection) return '配置读取失败'
  if (projection.storage === 'corrupt') return '本地存储异常'
  if (!projection.consent.enabled) return '采集未开启'
  if (projection.auth !== 'ready') return AUTH_LABEL[projection.auth]
  if (detectSyncAuthBlocked(projection) !== undefined) return '会话同步未授权（403）'
  if (projection.server !== 'ready') return '服务端未连通'
  if (projection.capture === 'unconfigured') return '未配置采集目录'
  if (hooks?.state === 'unavailable') return '采集入口检测不可用'
  if (hooks?.state === 'attention') return '采集入口待处理'
  if (hooks === undefined && projection.hooks?.icode?.state !== undefined && projection.hooks.icode.state !== 'installed') {
    return '采集入口待处理'
  }
  return '就绪'
}

export function mountDataPlatformSettings(container: HTMLElement, context: ObservedUiMountContext, includeSessionManagementLink = false): () => void {
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  const signal = abort.signal

  let disposed = false
  let busy = false
  let hooksInspecting = false
  let executionsLoading = false
  let localDetecting = false
  let statusHasCustomSummary = false
  let current: StatusProjection | undefined
  let latestHooks: HookInspection | undefined
  const status = element('p', ui.note, '正在读取采集配置…')
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  const failure = element('p', `${ui.note} error`)
  failure.setAttribute('role', 'alert')
  failure.hidden = true
  failure.dataset.layer = 'settings'

  const setStatus = (message: string): void => { status.textContent = message }
  const invoke = createInvoke(context.observation, signal, () => {
    if (busy && !disposed) setStatus('插件已受理，正在处理…')
  })
  const setFailure = (message?: string): void => {
    failure.hidden = message === undefined
    failure.textContent = message ?? ''
  }

  const head = element('div', ui.panelHead)
  const navGroup = element('div', ui.actions)
  if (includeSessionManagementLink) {
    const backManage = element('a', ui.button, '返回同步管理')
    backManage.href = '#agent-sessions?tab=sync'
    navGroup.append(backManage)
  }
  status.dataset.settingsStatus = ''
  const retryStatus = button('重新读取配置', 'secondary')
  retryStatus.hidden = true
  head.append(navGroup, status, retryStatus)

  const infoIcon = (tooltip: string, ariaLabel: string): HTMLElement => {
    const badge = element('span', 'dp-info-icon', 'ⓘ')
    badge.setAttribute('role', 'img')
    badge.setAttribute('aria-label', ariaLabel)
    badge.title = tooltip
    return badge
  }

  const consentSection = section('采集授权')
  consentSection.heading.append(infoIcon('开启后才会采集并上传本机的会话记录；关闭后停止上传，本地已保存的数据不会被删除。', '采集授权说明'))
  const consentToggle = button('开启授权', 'primary')
  consentToggle.setAttribute('role', 'switch')
  consentToggle.setAttribute('aria-label', '采集授权')
  const consentBadgeRow = element('div', 'dp-badge-row')
  const consentFacts = element('span', 'dp-status-pill')
  const endpointFacts = element('span', 'dp-status-pill')
  const endpointInfo = infoIcon('正在读取上传地址…', '上传与连接详情')
  consentBadgeRow.append(consentToggle, consentFacts, endpointFacts, endpointInfo)
  const syncAuthAlert = element('div', 'dp-sync-auth-alert')
  syncAuthAlert.setAttribute('role', 'alert')
  syncAuthAlert.hidden = true
  consentSection.body.append(consentBadgeRow, syncAuthAlert,
    element('p', ui.note, '统一上报本机已接入 Agent 的会话记录。关闭后停止采集和上传，保留本地记录。'),
    element('p', ui.note, '会话自动归属或手动共享到项目后，项目成员可按权限查看历史对话和原生记录。原生记录可能包含工具输入和输出。'),
    element('p', ui.note, '已共享的会话需在项目中单独移出。群组共享由「数据开放设置」管理。'))
  const sources = section('本机会话来源')
  const sourceTable = element('table', 'dp-source-table')
  const sourceError = element('p', ui.note)
  sourceError.hidden = true
  sources.body.append(sourceTable, sourceError)
  let availableSources: SessionSource[] = []
  let icodeDetected = false
  const renderSources = () => {
    const row = (tag: 'th' | 'td', ...values: string[]) => {
      const line = element('tr')
      line.append(...values.map(value => element(tag, undefined, value)))
      return line
    }
    sourceTable.replaceChildren(row('th', 'Agent', '历史对话', '原生记录'))
    if (icodeDetected || latestHooks?.icodeBound) sourceTable.append(row('td', 'iCode', '每轮结束后后台同步', '每轮结束后后台同步'))
    for (const source of availableSources) {
      if (source.canSync) sourceTable.append(row('td', source.name, '每分钟检查变化', '空闲时或持续使用期间定期异步上传'))
      else sourceTable.append(row('td', source.name, '仅支持查看', '仅支持查看'))
    }
  }
  const discoverSources = async () => {
    try {
      const result = await invoke<SessionSource[]>({ action: 'local.sources' })
      if (!Array.isArray(result)) throw new Error('会话来源响应无效')
      if (disposed) return
      availableSources = result
      sourceError.hidden = true
      renderSources()
    } catch (error) {
      if (disposed || signal.aborted) return
      sourceError.hidden = false
      sourceError.textContent = `读取会话来源失败：${failureMessage(error)}`
    }
  }

  const browseButtons: HTMLButtonElement[] = []
  const withDirectoryBrowse = (
    target: { wrapper: HTMLLabelElement; input: HTMLInputElement },
    options: { title: string; showHidden: boolean },
  ): HTMLElement => {
    const picker = context.pathPicker
    if (!picker) return target.wrapper
    const group = element('span', 'ui-path-input-group')
    const browse = button('')
    browse.className = `${ui.button} ui-path-browse-btn dp-browse-btn`
    browse.innerHTML = uiIconSvg('folder-open', 15)
    browse.setAttribute('aria-label', options.title)
    browse.title = options.title
    let picking = false
    browse.addEventListener('click', () => {
      if (picking || busy || disposed || !current?.consent.enabled) return
      picking = true
      void picker.pick({
        mode: 'directory',
        title: options.title,
        initialPath: target.input.value.trim() || undefined,
        showHidden: options.showHidden,
      }).then(picked => {
        if (disposed || signal.aborted || picked.cancelled || !picked.path) return
        target.input.value = picked.path
        target.input.dispatchEvent(new Event('input', { bubbles: true }))
        target.input.dispatchEvent(new Event('change', { bubbles: true }))
      }).catch(error => {
        if (!disposed && !signal.aborted) setFailure(`选择目录失败：${failureMessage(error)}`)
      }).finally(() => {
        picking = false
      })
    }, { signal })
    browseButtons.push(browse)
    target.input.replaceWith(group)
    group.append(target.input, browse)
    return target.wrapper
  }

  const hookSection = section('Hook 检测与修复')
  hookSection.heading.append(infoIcon('检测并修复本机 iCode 会话采集入口，并管理关联的代码仓库。', 'Hook 检测与修复说明'))
  const hookFacts = element('p', ui.note)
  hookFacts.hidden = true
  const hookList = element('div', ui.list)
  const hookRepositoryList = element('div', ui.list, '正在读取已接入的代码仓库…')
  const hookStaleList = element('div', ui.list)
  const hookStaleHistory = element('details', ui.section)
  const hookStaleHeading = element('summary')
  hookStaleHistory.hidden = true
  hookStaleHistory.append(hookStaleHeading, hookStaleList)
  const hookExecutionList = element('div', ui.list, '尚未读取执行记录')
  const hookInspect = button('重新检测', 'secondary')
  const hookReinstall = button('一键重装', 'secondary')
  const hookExecutionRefresh = button('刷新执行记录', 'secondary')
  const hookRepositoryPath = field('仓库路径', '仓库或其子目录的绝对路径，例如 D:\\work\\repo')
  const hookRepositoryAdd = button('添加仓库', 'secondary')
  const hookRepositoryRow = element('div', ui.actions)
  hookRepositoryRow.append(hookRepositoryAdd)
  hookSection.body.append(
    hookFacts, hookList,
    element('h4', undefined, '已接入的代码仓库'),
    withDirectoryBrowse(hookRepositoryPath, { title: '选择代码仓库目录', showHidden: false }), hookRepositoryRow, hookRepositoryList,
    hookStaleHistory,
    element('h4', undefined, '最近执行'),
    hookExecutionList,
  )
  hookSection.actions.append(hookInspect, hookReinstall, hookExecutionRefresh)

  const storageSection = section('本地会话存储（采集范围）')
  storageSection.heading.append(infoIcon('指定本机 iCode 会话根目录与可选配置目录；留空配置目录时按会话目录自动推导。', '本地会话存储说明'))
  const sessionsRoot = field('iCode 会话根目录', '自动检测或输入 sessions 目录')
  const detectLocalDir = button('检测目录', 'secondary')
  const icodeConfigRoot = field('iCode 配置目录', '可选，留空按会话目录推导')
  const saveCollection = button('保存采集范围', 'secondary')
  const storageDetectedHint = element('p', ui.note)
  storageDetectedHint.hidden = true
  const storageMissing = element('p', `${ui.note} error`)
  storageMissing.setAttribute('role', 'alert')
  storageMissing.hidden = true
  storageSection.body.append(
    withDirectoryBrowse(sessionsRoot, { title: '选择 iCode 会话根目录', showHidden: true }),
    storageDetectedHint,
    withDirectoryBrowse(icodeConfigRoot, { title: '选择 iCode 配置目录', showHidden: true }),
    storageMissing,
  )
  storageSection.actions.append(detectLocalDir, saveCollection)

  const loadingSkeleton = element('div', 'dp-settings-skeleton')
  loadingSkeleton.setAttribute('role', 'status')
  loadingSkeleton.setAttribute('aria-label', '正在读取采集配置')
  for (let i = 0; i < 3; i++) {
    const card = element('div', 'dp-skeleton-card')
    card.append(element('div', 'dp-skeleton-line dp-skeleton-title'), element('div', 'dp-skeleton-line'), element('div', 'dp-skeleton-line dp-skeleton-short'))
    loadingSkeleton.append(card)
  }

  const body = element('div', ui.list)
  const fold = (title: string, panel: HTMLElement) => {
    const root = element('details', 'dp-settings-fold')
    const summary = element('summary', undefined, title)
    const warning = element('span', 'dp-fold-warning')
    summary.append(warning)
    root.append(summary, panel)
    return { root, warning }
  }
  const storageFold = fold('iCode 会话目录', storageSection.root)
  const hookFold = fold('iCode Hook 检测与修复', hookSection.root)
  const executionFailure = element('span', 'dp-fold-warning')
  const hookWarning = element('span')
  hookFold.warning.append(hookWarning, executionFailure)
  const panels = [consentSection, sources, storageFold, hookFold]
  for (const panel of panels) panel.root.hidden = true
  body.append(failure, loadingSkeleton, ...panels.map(panel => panel.root))

  container.id = 'data-platform-settings'
  container.className = ui.stack
  const style = element('style')
  style.textContent = PRESENTATION_STYLE + '#data-platform-settings [data-settings-status]{font-size:var(--ui-font-size-caption);color:var(--ui-color-faint);margin:0}'
  container.append(head, body, style)
  style.textContent += `
#data-platform-settings .dp-settings-fold > summary {
  display: list-item; width: 100%; box-sizing: border-box; cursor: pointer; padding: var(--ui-space-3); font-weight: 500; background: var(--ui-color-surface); border-radius: var(--ui-radius);
}
#data-platform-settings .dp-fold-warning {
  margin-left: var(--ui-space-2); color: var(--ui-color-warning); font-size: var(--ui-font-size-note);
}
#data-platform-settings .dp-settings-fold[open] .dp-fold-warning { display: none }
#data-platform-settings .dp-source-table { text-align: left; border-collapse: collapse; width: 100% }
#data-platform-settings .dp-source-table :is(td,th) {
  padding: 8px; border-bottom: 1px solid var(--ui-color-border); font-size: var(--ui-font-size-note);
}
#data-platform-settings .dp-info-icon {
  display: inline-flex; align-items: center; justify-content: center;
  margin-left: 6px; font-size: 13px; font-weight: 400; color: var(--ui-color-muted); cursor: help; vertical-align: middle;
}
#data-platform-settings .dp-badge-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
}
#data-platform-settings .dp-status-pill {
  display: inline-flex; align-items: center; padding: 2px 10px; border-radius: 999px;
  font-size: var(--ui-font-size-caption); background: var(--ui-color-fill); color: var(--ui-color-text-secondary);
  border: 1px solid var(--ui-color-border);
}
#data-platform-settings .dp-status-pill[data-tone="ok"] {
  background: var(--ui-color-success-soft); color: var(--ui-color-success); border-color: transparent;
}
#data-platform-settings .dp-status-pill[data-tone="warn"] {
  background: var(--ui-color-warning-soft); color: var(--ui-color-warning); border-color: transparent;
}
#data-platform-settings .dp-settings-skeleton {
  display: flex; flex-direction: column; gap: var(--ui-space-3);
}
#data-platform-settings .dp-skeleton-card {
  display: flex; flex-direction: column; gap: 10px; padding: 18px 20px;
  border: 1px solid var(--ui-color-border); border-radius: var(--ui-radius); background: var(--ui-color-surface);
}
#data-platform-settings .dp-skeleton-line {
  height: 14px; border-radius: 6px; background: var(--ui-color-fill); width: 72%;
}
#data-platform-settings .dp-skeleton-title { height: 18px; width: 28%; }
#data-platform-settings .dp-skeleton-short { width: 44%; }
`

  const defaultStatusText = (): string =>
    `${deriveSettingsStatusLabel(current, latestHooks)} · v${BUNDLE_VERSION} · 最近刷新 ${formatTime(new Date().toISOString())}`

  const guarded = async (work: () => Promise<string | void>, requiresConsent = true): Promise<void> => {
    if (busy || disposed || (requiresConsent && !current?.consent.enabled)) return
    busy = true
    setControlsDisabled(true)
    setFailure()
    setStatus('处理中…')
    try {
      const summary = await work()
      if (summary !== undefined) {
        statusHasCustomSummary = true
        setStatus(summary)
      } else {
        statusHasCustomSummary = false
        setStatus(defaultStatusText())
      }
    } catch (error) {
      if (!signal.aborted) {
        statusHasCustomSummary = false
        setStatus(defaultStatusText())
        setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
      }
    } finally {
      busy = false
      if (!disposed) { setControlsDisabled(false); applyControlState() }
    }
  }

  const setControlsDisabled = (disabled: boolean): void => {
    consentToggle.disabled = disabled || !current
    const locked = disabled || !current?.consent.enabled
    for (const group of [hookSection, storageSection]) group.root.inert = locked
    for (const control of [detectLocalDir, saveCollection, sessionsRoot.input, icodeConfigRoot.input, hookInspect, hookReinstall, hookExecutionRefresh, hookRepositoryAdd, hookRepositoryPath.input, ...browseButtons]) {
      control.disabled = locked
    }
  }

  function applyControlState(): void {
    const initialLoading = current === undefined && busy
    loadingSkeleton.hidden = !initialLoading
    const showSections = current !== undefined
    for (const panel of panels) panel.root.hidden = !showSections
    retryStatus.hidden = current !== undefined || busy
    if (!current) { setControlsDisabled(true); return }
    consentToggle.setAttribute('aria-checked', String(current.consent.enabled))
    consentToggle.textContent = current.consent.enabled ? '关闭授权' : '开启授权'
    consentToggle.className = current.consent.enabled ? ui.button : ui.buttonPrimary
    if (busy) return
    const locked = !current.consent.enabled
    hookReinstall.disabled = locked || hooksInspecting
    hookInspect.disabled = locked || hooksInspecting
    hookExecutionRefresh.disabled = locked || executionsLoading
    detectLocalDir.disabled = locked || localDetecting
  }

  const loadStatus = async (refresh = false): Promise<void> => {
    current = await invoke<StatusProjection>({ action: 'status', ...(refresh ? { refresh: true } : {}) })
    renderCollection(current)
    applyControlState()
  }

  const loadLocal = async (root?: string): Promise<void> => {
    const localState = await invoke<ResolvedIcodeLayout>({ action: 'collection.detect', ...(root === undefined ? {} : { root }) })
    if (disposed) return
    renderStorage(localState)
    applyControlState()
  }

  const runLocalDetection = async (root?: string, reportFailure = false): Promise<void> => {
    if (localDetecting || disposed) return
    localDetecting = true
    applyControlState()
    if (reportFailure) setFailure()
    try {
      await loadLocal(root)
    } catch (error) {
      if (!signal.aborted && !disposed) {
        const message = failureMessage(error)
        storageMissing.hidden = false
        storageMissing.textContent = `检测本地会话目录失败：${message}`
        storageFold.warning.textContent = storageMissing.textContent
        if (reportFailure) setFailure(`操作失败：${message}；请核对后重试。`)
      }
    } finally {
      localDetecting = false
      if (!disposed) applyControlState()
    }
  }

  const renderCollection = (projection: StatusProjection): void => {
    if (document.activeElement !== sessionsRoot.input && projection.collection.sessionsRoot !== undefined) sessionsRoot.input.value = projection.collection.sessionsRoot
    if (document.activeElement !== icodeConfigRoot.input && projection.collection.icodeConfigRoot !== undefined) icodeConfigRoot.input.value = projection.collection.icodeConfigRoot
    consentFacts.textContent = projection.consent.enabled ? '已开启' : '未开启'
    consentFacts.dataset.tone = projection.consent.enabled ? 'ok' : ''
    consentFacts.title = `${projection.consent.enabled ? '已开启' : '未开启'}${projection.consent.decidedAt === undefined ? '' : ` · ${projection.consent.enabled ? '开启' : '关闭'}于 ${formatTime(projection.consent.decidedAt)}`} · ${projection.consent.bindingState === 'bound' ? '数据只发往当前团队环境' : '尚未绑定团队环境'}`
    if (projection.remoteEndpoint === undefined) {
      endpointFacts.textContent = '尚未配置上传地址'
      endpointFacts.dataset.tone = 'warn'
      endpointInfo.title = '尚未配置上传地址：现在开启授权也无法上传，请联系管理员配置团队数据平台地址。'
    } else {
      const serverLabel = projection.server === 'unavailable' ? '尚未确认连接' : SERVER_LABEL[projection.server]
      endpointFacts.textContent = `数据将上传到：${projection.remoteEndpoint}`
      endpointFacts.dataset.tone = projection.auth === 'ready' && projection.server === 'ready' ? 'ok' : ''
      endpointInfo.title = `登录状态：${AUTH_LABEL[projection.auth]}\n数据平台服务端：${serverLabel}`
    }
    const authBlockedReason = detectSyncAuthBlocked(projection)
    if (authBlockedReason !== undefined) {
      const queuePending = projection.queue.prepared + projection.queue.sending + projection.queue.failed
      const blockedPending = Math.max(queuePending, projection.sync.pendingSessions, projection.tasks?.categories.session.blocked ?? 0)
      syncAuthAlert.hidden = false
      const message = element('span', undefined, `会话同步受阻（${authBlockedReason}），当前有 ${blockedPending} 项待同步内容积压；请重新登录后再同步。`)
      const relogin = element('a', ui.button, '前往账号设置')
      relogin.href = '#settings'
      syncAuthAlert.replaceChildren(message, relogin)
    } else {
      syncAuthAlert.hidden = true
      syncAuthAlert.replaceChildren()
    }
    if (projection.collection.sessionsRoot !== undefined) {
      storageDetectedHint.hidden = true
      storageDetectedHint.textContent = ''
      saveCollection.className = ui.button
    }
  }

  const renderStorage = (result: ResolvedIcodeLayout): void => {
    icodeDetected = Boolean(result.sessionsRoot && !result.rootError)
    renderSources()
    const configuredRoot = current?.collection.sessionsRoot
    if (result.sessionsRoot && !result.rootError && !sessionsRoot.input.value.trim()) sessionsRoot.input.value = result.sessionsRoot
    if (result.sessionsRoot && !result.rootError && configuredRoot === undefined) {
      storageDetectedHint.hidden = false
      storageDetectedHint.textContent = '已自动检测到本机目录（尚未保存），请点击「保存采集范围」启用自动采集。'
      saveCollection.className = ui.buttonPrimary
    } else {
      storageDetectedHint.hidden = true
      storageDetectedHint.textContent = ''
      saveCollection.className = ui.button
    }
    const warning = result.rootError ?? storageWarning({
      storage: { detected: result.sessionsRoot !== undefined, ...(configuredRoot === undefined ? {} : { configuredRoot }) },
      probed: result.probed,
    })
    storageMissing.hidden = warning === undefined
    storageMissing.textContent = warning ?? ''
    storageFold.warning.textContent = warning ?? (storageDetectedHint.hidden ? '' : '目录尚未保存')
  }

  const icodeHookFact = (icode: HooksResult['hooks']['icode']): string => icode.state === 'installed'
    ? `iCode 采集入口已就绪（${icode.entries ?? 0}/${icode.expected ?? 0} 项 · ${icode.file ?? '目标文件未知'}）`
    : `iCode 采集入口未就绪（${icode.detail ?? HOOK_LABEL[icode.state]}）`

  const renderHooks = (inspection: HookInspection): void => {
    latestHooks = inspection
    hookReinstall.textContent = inspection.conflict ? '查看冲突' : '一键重装'
    renderSources()
    hookFacts.hidden = false
    if (inspection.state === 'disabled') hookFacts.textContent = inspection.detail ?? '采集未开启：开启上方「采集授权」后才会登记采集入口。'
    else if (inspection.state === 'unavailable') hookFacts.textContent = `无法检测：${inspection.detail ?? '采集入口管理服务不可用'}`
    else if (inspection.detail === undefined) hookFacts.textContent = `全部正常：${inspection.entries.length} 个采集入口都在正常工作。`
    else hookFacts.textContent = `需要处理：${inspection.detail}`
    hookWarning.textContent = inspection.state === 'unavailable' || inspection.state === 'attention'
      ? hookFacts.textContent : inspection.icodeBound === false ? '未探测到本机 iCode' : ''
    const declares = inspection.state === 'healthy' || inspection.state === 'attention'

    const icode: HTMLElement[] = []
    if (inspection.icodeBound === false) icode.push(element('p', `${ui.note} error`, '未探测到本机 iCode：无法登记会话事件，会话数据不会被自动采集。'))
    icode.push(...inspection.entries.filter(entry => entry.tool !== 'git' && entry.state !== 'stale').map(entry => renderHookEntry(entry)))
    if (!icode.length) icode.push(element('p', ui.empty, '没有可检查的 iCode 事件。'))
    hookList.replaceChildren(...icode)

    const known = new Set(inspection.repositories.map(repository => repository.root))
    const repositories = inspection.repositories.map(repository =>
      renderHookRepository(repository, inspection.entries.filter(entry => entry.repository === repository.root && entry.state !== 'stale'), declares))
    if (!inspection.repositories.length) repositories.push(inspection.state === 'unavailable'
      ? element('p', `${ui.note} error`, `仓库状态不可用：${inspection.detail ?? '采集入口管理服务不可用'}`)
      : element('p', ui.empty, '还没有接入代码仓库：填入仓库路径后点「添加仓库」。'))
    const unlisted = inspection.entries.filter(entry => entry.tool === 'git' && entry.state !== 'stale' && entry.repository !== undefined && !known.has(entry.repository))
    if (unlisted.length) {
      repositories.push(element('p', `${ui.note} error`, '以下仓库尚未接入：先点「添加仓库」完成接入，再处理对应条目。'))
      repositories.push(...unlisted.map(entry => renderHookEntry(entry)))
    }
    hookRepositoryList.replaceChildren(...repositories)

    const stale = inspection.entries.filter(entry => entry.state === 'stale')
    hookStaleHistory.hidden = stale.length === 0
    hookStaleHeading.textContent = `失效登记（${stale.length}）`
    hookStaleList.replaceChildren(...(stale.length
      ? [element('p', `${ui.note} error`, `发现 ${stale.length} 条已失效的登记（插件升级或移除仓库后遗留）：它们不再起作用，可以安全清除。`),
        ...stale.map(entry => renderHookEntry(entry))]
      : []))
  }

  const renderHookRepository = (repository: HookRepositoryReport, entries: HookEntryReport[], declares: boolean): HTMLElement => {
    const row = element('div', ui.section)
    row.append(element('p', undefined, repository.root))
    const binding = repository.binding
    if (declares && !repository.declared) {
      const shortReason = summarizeRepoBindingReason(repository.root, binding?.reason)
      const notice = binding === undefined
        ? element('p', ui.note, '未声明 Git Hook（可在「代码归因设置」中安装）')
        : element('p', `${ui.note} error`, `仓库当前无法访问（${BINDING_LABEL[binding.state]}${shortReason === undefined ? '' : `：${shortReason}`}），请恢复路径或移除仓库。`)
      if (binding?.reason) notice.title = binding.reason
      row.append(notice)
    } else if (declares && binding !== undefined && binding.state !== 'healthy') {
      const shortReason = summarizeRepoBindingReason(repository.root, binding.reason)
      const notice = element('p', `${ui.note} error`, `接入状态：${BINDING_LABEL[binding.state]}${shortReason === undefined ? '' : `（${shortReason}）`}`)
      if (binding.reason) notice.title = binding.reason
      row.append(notice)
    }
    for (const entry of entries) row.append(renderHookEntry(entry))
    const remove = button('移除仓库', 'danger')
    remove.addEventListener('click', () => {
      void (async () => {
        const agreed = await confirmAction({
          title: '移除仓库',
          message: `将从本机已接入仓库列表中移除 ${repository.root}。Git 归因 Hook 请在「代码归因设置」中管理。确定继续吗？`,
          confirmText: '确认移除', danger: true,
        })
        if (!agreed) return
        await guarded(async () => {
          const result = await invoke<RepositoryRemoveResult>({ action: 'hooks.repository.remove', path: repository.root })
          renderHooks(result.hooks)
          await loadStatus()
          return result.removed > 0
            ? `已移除 ${result.repository} · 清除登记 ${result.removed} 条 · 当前共 ${result.repositories.length} 个仓库`
            : `已移除 ${result.repository} · 当前共 ${result.repositories.length} 个仓库`
        })
      })()
    }, { signal })
    const actions = element('div', ui.actions)
    actions.append(remove)
    row.append(actions)
    return row
  }

  const renderExecutions = (result: HookExecutionsResult): void => {
    if (!result.executions.length) {
      hookExecutionList.replaceChildren(element('p', ui.empty, '本次运行期还没有执行记录。'))
      return
    }
    const rows = result.executions.map(task => element('p', ui.note,
      `${task.registrationId} · ${task.event} · ${EXECUTION_LABEL[task.state]} · ${formatTime(task.startedAt)}${task.endedAt === undefined ? '' : ` → ${formatTime(task.endedAt)}`}${task.detail === undefined ? '' : ` · ${task.detail}`}`))
    if (result.total > result.executions.length) rows.unshift(element('p', ui.note, `共 ${result.total} 条，显示最近 ${result.executions.length} 条。`))
    hookExecutionList.replaceChildren(...rows)
  }

  const renderHookEntry = (entry: HookEntryReport): HTMLElement => {
    const row = element('div', ui.section)
    const suffix = entry.state === 'installed' ? '' : ` · ${HOOK_ENTRY_LABEL[entry.state]}`
    row.append(element('p', undefined, `${entry.label}${suffix}${entry.label === entry.registrationId ? '' : `（${entry.registrationId}）`}`))
    if (entry.detail !== undefined) row.append(element('p', `${ui.note} error`, entry.detail))
    if (entry.target !== undefined) row.append(element('p', ui.note, `登记位置：${entry.target}`))
    const actions = element('div', ui.actions)
    const repair = entry.repair
    if (repair !== undefined) {
      const fix = button('修复', 'secondary')
      fix.addEventListener('click', () => {
        void guarded(async () => {
          const result = await invoke<HookRepairResult>({
            action: 'hooks.repair', registrationId: entry.registrationId, target: repair.target, expectedRevision: repair.expectedRevision,
          })
          renderHooks(result.hooks)
          await loadStatus()
          return result.repaired ? `${entry.label}：已修复` : `${entry.label}：本来就是正常的，无需修复`
        })
      }, { signal })
      actions.append(fix)
    }
    const clear = entry.clear
    if (clear?.via === 'remove') {
      const forget = button('清除登记', 'danger')
      forget.addEventListener('click', () => {
        void guarded(async () => {
          const inspection = await invoke<HookInspection>({
            action: 'hooks.forget', registrationId: entry.registrationId, target: clear.target, expectedRevision: clear.expectedRevision,
          })
          renderHooks(inspection)
          await loadStatus()
          return `${entry.label}：已清除登记`
        })
      }, { signal })
      actions.append(forget)
    }
    if (clear?.via === 'discard') {
      const discard = button('清理失效登记', 'danger')
      const binding = 'configRoot' in clear ? `iCode 配置目录 ${clear.configRoot}` : `${clear.repo} · ${clear.kind}`
      discard.addEventListener('click', () => {
        void (async () => {
          const agreed = await confirmAction({
            title: '清理失效登记',
            message: `${binding} 已不可访问，登记已失效。清理只移除本插件自己的记录，目录与其它工具写的内容不受影响。确定继续吗？`,
            confirmText: '确认清理', danger: true,
          })
          if (!agreed) return
          await guarded(async () => {
            const result = await invoke<HookDiscardResult>('configRoot' in clear
              ? { action: 'hooks.discard', configRoot: clear.configRoot }
              : { action: 'hooks.discard', repo: clear.repo, kind: clear.kind })
            renderHooks(result.hooks)
            await loadStatus()
            return result.discarded.length
              ? `已清理 ${result.discarded.length} 条失效登记（${binding}）`
              : `${binding}：已没有失效登记`
          })
        })()
      }, { signal })
      actions.append(discard)
    }
    if (actions.childElementCount) row.append(actions)
    return row
  }

  const loadHooks = async (refresh = false): Promise<void> => {
    hookRepositoryList.textContent = ''
    hookRepositoryList.replaceChildren(element('p', ui.note, '正在读取已接入的代码仓库…'))
    try {
      const inspection = await invoke<HookInspection>({ action: 'hooks.inspect', ...(refresh ? { refresh: true } : {}) })
      if (disposed) return
      renderHooks(inspection)
      if (!busy && !statusHasCustomSummary) setStatus(defaultStatusText())
    } catch (error) {
      if (!signal.aborted && !disposed) {
        hookWarning.textContent = '读取已接入的代码仓库失败，请重新检测。'
        hookRepositoryList.replaceChildren(element('p', `${ui.note} error`, hookWarning.textContent))
      }
      throw error
    }
  }

  const runHookInspection = async (refresh = false): Promise<void> => {
    if (hooksInspecting || disposed) return
    hooksInspecting = true
    applyControlState()
    setFailure()
    try {
      await loadHooks(refresh)
    } catch (error) {
      if (!signal.aborted && !disposed) {
        setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
      }
    } finally {
      hooksInspecting = false
      if (!disposed) applyControlState()
    }
  }

  const loadExecutions = async (): Promise<void> => {
    try {
      const result = await invoke<HookExecutionsResult>({ action: 'hooks.executions' })
      if (!disposed) { executionFailure.textContent = ''; renderExecutions(result) }
    } catch (error) {
      if (!signal.aborted && !disposed) {
        executionFailure.textContent = `无法读取执行记录：${failureMessage(error)}`
        hookExecutionList.replaceChildren(element('p', `${ui.note} error`, executionFailure.textContent))
      }
    }
  }

  const runLoadExecutions = async (): Promise<void> => {
    if (executionsLoading || disposed) return
    executionsLoading = true
    applyControlState()
    try {
      await loadExecutions()
    } finally {
      executionsLoading = false
      if (!disposed) applyControlState()
    }
  }

  const loadInitial = async (refresh = false): Promise<void> => {
    await guarded(async () => { await loadStatus(refresh) }, false)
    if (disposed || signal.aborted || !current) return
    void Promise.all([runHookInspection(), runLocalDetection(), discoverSources()])
  }

  retryStatus.addEventListener('click', () => { void loadInitial(true) }, { signal })

  consentToggle.addEventListener('click', () => {
    const enable = !(current?.consent.enabled ?? false)
    void guarded(async () => {
      const consent = await invoke<ConsentResult>({ action: 'consent.set', enabled: enable })
      await loadStatus()
      if (current?.consent.enabled) await loadHooks()
      else renderHooks({ state: 'disabled', entries: [], repositories: [] })
      if (consent.hooks.outcome === 'failed') {
        throw new Error(`授权已${enable ? '开启' : '关闭'}，但采集入口${enable ? '登记' : '注销'}未完成：${consent.hooks.error ?? '原因未知'}`)
      }
      const hooks = consent.hooks.status
      return enable
        ? `授权已开启 · ${icodeHookFact(hooks!.icode)}`
        : `授权已关闭 · 已移除本插件登记的采集入口（iCode：${HOOK_LABEL[hooks!.icode.state]}）`
    }, false)
  }, { signal })

  hookInspect.addEventListener('click', () => {
    if (!current?.consent.enabled || busy || disposed) return
    void runHookInspection(true)
  }, { signal })

  hookExecutionRefresh.addEventListener('click', () => {
    if (!current?.consent.enabled || busy || disposed) return
    void runLoadExecutions()
  }, { signal })

  hookRepositoryAdd.addEventListener('click', () => {
    const path = hookRepositoryPath.input.value.trim()
    void guarded(async () => {
      if (!path) throw new Error('请先填写仓库路径（仓库根或其子目录）。')
      const result = await invoke<RepositoryAddResult>({ action: 'hooks.repository.add', path })
      hookRepositoryPath.input.value = ''
      renderHooks(result.hooks)
      await loadStatus()
      return `已接入 ${result.repository} · 当前共 ${result.repositories.length} 个仓库`
    })
  }, { signal })

  hookReinstall.addEventListener('click', () => {
    void guarded(async () => {
      if (!current?.consent.enabled) throw new Error('采集未开启：请先开启上方授权，采集入口才会登记。')
      const conflict = latestHooks?.conflict
      if (conflict) {
        const lines = conflict.entries.map(entry => `${entry.nativeId}${entry.fields.length ? ' · ' + entry.fields.join('、') : ''}`)
        const approved = await confirmAction({
          title: conflict.repairRevision ? '备份并恢复受管 Hook' : '原生 Hook 重名',
          message: [
            conflict.source, ...lines,
            conflict.repairRevision
              ? '这组 Hook 仍由本实例管理。将备份整个文件并恢复采集入口，保留其它条目。'
              : '未覆盖任何条目。请备份配置，在原所属实例核实并移除或更名冲突项后重新检测。归属不明时请勿删除。',
          ].join('\n'),
          confirmText: conflict.repairRevision ? '备份并恢复' : '重新检测',
        })
        if (!approved) return
        if (!conflict.repairRevision) {
          await loadHooks(true)
          return
        }
      }
      try {
        const hooks = (await invoke<HooksResult>({
          action: 'hooks.install', ...(conflict?.repairRevision ? { confirmedRevision: conflict.repairRevision } : {}),
        })).hooks
        await loadStatus()
        return `已重新登记：${icodeHookFact(hooks.icode)}${hooks.icode.backup ? ' · 备份 ' + hooks.icode.backup : ''}`
      } finally {
        await loadHooks(true)
      }
    })
  }, { signal })

  saveCollection.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<CollectionResult>({
        action: 'collection.configure',
        sessionsRoot: sessionsRoot.input.value.trim() || null,
        icodeConfigRoot: icodeConfigRoot.input.value.trim() || null,
      })
      await loadStatus()
      await loadLocal()
      if (result.hooks) await loadHooks(true)
      if (result.hooks?.outcome === 'failed') throw new Error(`目录已保存，采集入口未登记：${result.hooks.error}`)
    })
  }, { signal })

  detectLocalDir.addEventListener('click', () => {
    if (!current?.consent.enabled || busy || disposed) return
    const root = sessionsRoot.input.value.trim()
    void runLocalDetection(root || undefined, true)
  }, { signal })

  void loadInitial()
  return () => {
    disposed = true
    busy = false
    hooksInspecting = false
    executionsLoading = false
    localDetecting = false
    abort.abort()
    container.replaceChildren()
  }
}
