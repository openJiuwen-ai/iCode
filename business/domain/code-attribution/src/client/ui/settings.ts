// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import type {
  AttributionConfigResult, AttributionHookInspection, AttributionMode, AttributionStatusProjection,
  GitAiHookResult, GitAiInspection, GitAiInstallResult,
} from '../../contract.js'
import {
  AUTH_LABEL, HOOK_ENTRY_LABEL, PRESENTATION_STYLE, SERVER_LABEL, button, createInvoke, element, formatTime, infoIcon, section, selectField,
} from './shared.js'

declare const BUNDLE_VERSION: string

export interface GitAiInstallButtonState {
  label: '一键安装' | '正在安装' | '已安装'
  disabled: boolean
  busy: boolean
  className: string
}

export function gitAiInstallButtonState(input: {
  installing: boolean
  installed: boolean
  available: boolean
  busy: boolean
}): GitAiInstallButtonState {
  const { installing, installed, available, busy } = input
  return {
    label: installing ? '正在安装' : installed ? '已安装' : '一键安装',
    disabled: installing || busy || installed || !available,
    busy: installing,
    className: installing ? `${ui.buttonPrimary} ca-git-ai-installing` : installed || !available ? ui.button : ui.buttonPrimary,
  }
}

function deriveStatusLabel(projection: AttributionStatusProjection | undefined): string {
  if (!projection) return '配置读取失败'
  if (projection.storage === 'corrupt') return '本地存储异常'
  if (!projection.consentEnabled) return '采集授权未开启'
  if (projection.auth !== 'ready') return AUTH_LABEL[projection.auth]
  return projection.attributionMode === 'git-ai' ? '本机 Git AI' : 'Teams 原生归因'
}

export function mountCodeAttributionSettings(container: HTMLElement, context: ObservedUiMountContext): () => void {
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  const signal = abort.signal

  let disposed = false
  let busy = false
  let current: AttributionStatusProjection | undefined
  let gitHooksInspection: AttributionHookInspection | undefined
  let gitHooksBusy = false
  let gitAiInspection: GitAiInspection | undefined
  let gitAiBusy = false
  let gitAiInstalling = false

  const status = element('p', ui.note, '正在读取代码归因设置…')
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  status.dataset.settingsStatus = ''

  const failure = element('p', `${ui.note} error`)
  failure.setAttribute('role', 'alert')
  failure.hidden = true
  failure.dataset.layer = 'settings'

  const setStatus = (message: string): void => { status.textContent = message }
  const setFailure = (message?: string): void => {
    failure.hidden = message === undefined
    failure.textContent = message ?? ''
  }

  const invoke = createInvoke(context.observation, signal, () => {
    if (busy && !disposed) setStatus('插件已受理，正在处理…')
  })

  const head = element('div', ui.panelHead)
  const navGroup = element('div', ui.actions)
  const backAttribution = element('a', ui.button, '返回代码归因')
  backAttribution.href = '#extension/code-attribution/code-attribution-page'
  navGroup.append(backAttribution)
  const retryStatus = button('重新读取配置', 'secondary')
  retryStatus.hidden = true
  const probeServer = button('检测服务', 'secondary')
  probeServer.hidden = true
  head.append(navGroup, status, probeServer, retryStatus)

  const modeSection = section('代码归因来源')
  modeSection.heading.append(infoIcon('二选一：选择 iCode Teams 原生归因或本机 Git AI，避免两套归因互相干扰。', '代码归因来源说明'))
  const modeName = 'ca-attribution-mode'
  const modeOption = (text: string, value: AttributionMode): { wrapper: HTMLLabelElement; input: HTMLInputElement } => {
    const wrapper = element('label', 'ca-mode-option')
    const input = element('input')
    input.type = 'radio'
    input.name = modeName
    input.value = value
    wrapper.append(input, element('span', undefined, text))
    return { wrapper, input }
  }
  const modeTeams = modeOption('iCode Teams 原生归因', 'teams')
  const modeGitAi = modeOption('本机 Git AI', 'git-ai')
  const modeGroup = element('div', 'ca-mode-group')
  modeGroup.setAttribute('role', 'radiogroup')
  modeGroup.setAttribute('aria-label', '代码归因来源')
  modeGroup.append(modeTeams.wrapper, modeGitAi.wrapper)
  const modeSettings = element('div')
  modeSection.body.append(modeGroup, modeSettings)

  const gitHookSection = section('Git post-commit Hook', 'h4')
  gitHookSection.heading.append(infoIcon('为已接入的代码仓库登记 Git post-commit Hook，提交后自动结算代码归因。', 'Git post-commit Hook 说明'))
  const gitHookFacts = element('p', ui.note, '正在检测 Git post-commit Hook…')
  const gitHookList = element('div', ui.list)
  const gitHooksInstall = button('安装 / 修复 Hook', 'secondary')
  const gitHooksRedetect = button('重新检测', 'secondary')
  const gitHooksRemove = button('移除 Hook', 'secondary')
  gitHookSection.body.append(gitHookFacts, gitHookList)
  gitHookSection.actions.append(gitHooksInstall, gitHooksRedetect, gitHooksRemove)

  const noteSection = section('Git Note 回写', 'h4')
  noteSection.heading.append(infoIcon('提交结算完成后向本地仓库 refs/notes/ai 写入归因注释。', 'Git Note 回写说明'))
  const noteToggle = button('开启 Git notes 回写', 'secondary')
  noteToggle.setAttribute('role', 'switch')
  noteToggle.setAttribute('aria-label', 'Git notes 回写')
  const authorNote = selectField('Git notes 格式', [
    { value: '', label: '请选择托管平台' },
    { value: 'github', label: 'git-note（GitHub 格式）' },
    { value: 'codehub', label: 'git-note（CodeHub 格式）' },
  ])
  noteSection.body.append(authorNote.wrapper)
  noteSection.actions.append(noteToggle)

  const gitAiSection = section('本机 Git AI', 'h4')
  const installHelp = '「一键安装」执行服务端配置的安装脚本，默认装到 ~/.git-ai/bin 并配置其 Agent Hook 与 PATH。'
  const gitAiHelp = infoIcon(installHelp, '本机 Git AI 说明')
  gitAiSection.heading.append(gitAiHelp)
  const gitAiFacts = element('p', ui.note, '正在检测本机 Git AI…')
  const gitAiHookFacts = element('p', ui.note)
  const gitAiHookList = element('div', ui.list)
  const gitAiRedetect = button('重新检测 Git AI', 'secondary')
  const gitAiInstall = button('一键安装', 'primary')
  const gitAiHooksInstall = button('安装 / 修复 Hook', 'secondary')
  const gitAiHooksRemove = button('移除 Hook', 'secondary')
  gitAiSection.body.append(gitAiFacts, gitAiHookFacts, gitAiHookList)
  gitAiSection.actions.append(gitAiRedetect, gitAiInstall, gitAiHooksInstall, gitAiHooksRemove)

  const dialogSlot = element('div')
  modeSection.root.append(dialogSlot)

  const loadingSkeleton = element('div', 'ca-settings-skeleton')
  loadingSkeleton.setAttribute('role', 'status')
  loadingSkeleton.setAttribute('aria-label', '正在读取代码归因设置')
  for (let i = 0; i < 2; i += 1) {
    const card = element('div', 'ca-skeleton-card')
    card.append(element('div', 'ca-skeleton-line ca-skeleton-title'), element('div', 'ca-skeleton-line'), element('div', 'ca-skeleton-line ca-skeleton-short'))
    loadingSkeleton.append(card)
  }

  modeSection.root.hidden = true
  const body = element('div', ui.list)
  body.append(failure, loadingSkeleton, modeSection.root)

  const style = element('style')
  style.textContent = PRESENTATION_STYLE + `
#code-attribution-settings [data-settings-status]{font-size:var(--ui-font-size-caption);color:var(--ui-color-faint);margin:0}
#code-attribution-settings .ca-settings-skeleton{display:flex;flex-direction:column;gap:var(--ui-space-3)}
#code-attribution-settings .ca-skeleton-card{display:flex;flex-direction:column;gap:10px;padding:18px 20px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface)}
#code-attribution-settings .ca-skeleton-line{height:14px;border-radius:6px;background:var(--ui-color-fill);width:72%}
#code-attribution-settings .ca-skeleton-title{height:18px;width:28%}
#code-attribution-settings .ca-skeleton-short{width:44%}
#code-attribution-settings .ca-switch-dialog{width:min(26rem,calc(100vw - 32px));box-sizing:border-box;padding:24px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);color:var(--ui-color-text)}
#code-attribution-settings .ca-switch-dialog::backdrop{background:var(--ui-color-workspace-overlay)}
#code-attribution-settings .ca-switch-dialog h3{margin:0 0 8px}
#code-attribution-settings .ca-switch-dialog small{display:block;margin-top:8px;color:var(--ui-color-muted)}
#code-attribution-settings .ca-uninstall-choice{display:flex;align-items:flex-start;gap:var(--ui-space-inner);margin:20px 0;padding:12px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-fill);cursor:pointer}
#code-attribution-settings .ca-uninstall-choice input{accent-color:var(--ui-color-primary)}
#code-attribution-settings .ca-switch-dialog .ui-actions{justify-content:flex-end}
#code-attribution-settings .ca-mode-group{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr));max-width:28rem;gap:var(--ui-space-1)}
#code-attribution-settings .ca-mode-option{display:flex;align-items:center;gap:var(--ui-space-inner);padding:8px 12px;border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);cursor:pointer}
#code-attribution-settings .ca-mode-option input{width:1em;height:1em;margin:0;flex:none;accent-color:var(--ui-color-primary)}
#code-attribution-settings .ca-mode-option:has(:checked){color:var(--ui-color-primary-deep);border-color:var(--ui-color-primary);background:var(--ui-color-primary-soft)}
#code-attribution-settings .ca-mode-option:focus-within{outline:2px solid var(--ui-color-ring);outline-offset:2px}
#code-attribution-settings .ca-git-ai-installing::before{content:'';inline-size:0.9em;block-size:0.9em;flex:none;border:2px solid var(--ui-color-primary-soft);border-top-color:var(--ui-color-primary);border-radius:50%;animation:ca-git-ai-spin .8s linear infinite}
#code-attribution-settings .ca-git-ai-installing:disabled{color:var(--ui-color-primary-deep);border-color:var(--ui-color-primary);background:var(--ui-color-primary-soft)}
@keyframes ca-git-ai-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){#code-attribution-settings .ca-git-ai-installing::before{animation:none}}
`

  container.id = 'code-attribution-settings'
  container.className = ui.stack
  container.replaceChildren(head, body, style)

  const defaultStatusText = (): string =>
    `${deriveStatusLabel(current)} · v${BUNDLE_VERSION} · 最近刷新 ${formatTime(new Date().toISOString())}`

  const setControlsDisabled = (disabled: boolean): void => {
    probeServer.disabled = disabled
    const locked = disabled || !current?.consentEnabled
    gitHookSection.root.inert = locked
    noteSection.root.inert = locked
    noteToggle.disabled = locked
    authorNote.select.disabled = locked
    for (const control of [gitHooksInstall, gitHooksRedetect, gitHooksRemove]) control.disabled = locked
    modeTeams.input.disabled = disabled
    modeGitAi.input.disabled = disabled
    for (const control of [gitAiRedetect, gitAiInstall, gitAiHooksInstall, gitAiHooksRemove]) control.disabled = disabled
  }

  const applyGitAiInstallState = (): void => {
    const state = gitAiInstallButtonState({
      installing: gitAiInstalling,
      installed: gitAiInspection?.state === 'installed',
      available: gitAiInspection === undefined || gitAiInspection.install.available,
      busy: gitAiBusy || busy,
    })
    gitAiInstall.textContent = state.label
    gitAiInstall.disabled = state.disabled
    gitAiInstall.className = state.className
    gitAiInstall.setAttribute('aria-busy', String(state.busy))
  }

  const hasManagedHooks = () => gitAiInspection?.hooks.entries.some(entry => entry.state !== 'unregistered' && entry.state !== 'conflict') === true

  const applyControlState = (): void => {
    const initialLoading = current === undefined && busy
    loadingSkeleton.hidden = !initialLoading
    modeSection.root.hidden = current === undefined
    retryStatus.hidden = current !== undefined || busy
    probeServer.hidden = current?.auth !== 'ready'
    probeServer.title = current?.serverCheckedAt ? `最近检测 ${formatTime(current.serverCheckedAt)}` : '检测归因服务连接'
    applyGitAiInstallState()
    if (!current) {
      setControlsDisabled(true)
      return
    }
    const mode = current.attributionMode
    modeTeams.input.checked = mode === 'teams'
    modeGitAi.input.checked = mode === 'git-ai'
    const noteEnabled = current.authorNote !== undefined
    noteToggle.textContent = noteEnabled ? '关闭 Git notes 回写' : '开启 Git notes 回写'
    noteToggle.setAttribute('aria-checked', String(noteEnabled))
    if (busy) return
    modeTeams.input.disabled = gitAiBusy
    modeGitAi.input.disabled = gitAiBusy
    const locked = !current.consentEnabled
    const gitAiMode = mode === 'git-ai'
    gitHookSection.root.inert = locked
    noteSection.root.inert = locked
    authorNote.select.disabled = locked || gitAiMode
    noteToggle.disabled = locked || gitAiMode || (!noteEnabled && !authorNote.select.value)
    const needsGitHookFix = gitHooksInspection?.state === 'attention'
    gitHooksInstall.className = needsGitHookFix ? ui.buttonPrimary : ui.button
    gitHooksInstall.disabled = locked || gitAiMode || gitHooksBusy
    gitHooksRedetect.disabled = locked || gitAiMode || gitHooksBusy
    gitHooksRemove.disabled = locked || gitAiMode || gitHooksBusy
    const installed = gitAiInspection?.state === 'installed'
    gitAiRedetect.disabled = gitAiBusy
    gitAiHooksInstall.disabled = gitAiBusy || !installed
    gitAiHooksRemove.disabled = gitAiBusy || !hasManagedHooks()
  }

  const guarded = async (work: () => Promise<string | void>): Promise<void> => {
    if (busy || disposed) return
    busy = true
    setControlsDisabled(true)
    setFailure()
    setStatus('处理中…')
    try {
      const summary = await work()
      setStatus(summary ?? defaultStatusText())
    } catch (error) {
      if (!signal.aborted) {
        setStatus(defaultStatusText())
        setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
      }
    } finally {
      busy = false
      if (!disposed) {
        setControlsDisabled(false)
        applyControlState()
      }
    }
  }

  const renderStatus = (projection: AttributionStatusProjection): void => {
    modeSettings.replaceChildren(...(projection.attributionMode === 'git-ai'
      ? [gitAiSection.root]
      : [gitHookSection.root, noteSection.root]))
    authorNote.select.value = projection.authorNote ?? ''
  }

  const renderGitHooks = (inspection: AttributionHookInspection): void => {
    gitHooksInspection = inspection
    if (inspection.state === 'disabled') {
      gitHookFacts.textContent = inspection.detail ?? '未启用'
    } else if (inspection.state === 'unavailable') {
      gitHookFacts.textContent = `无法检测：${inspection.detail ?? 'hook-management 不可用'}`
    } else if (!inspection.repositories.length && !inspection.entries.length) {
      gitHookFacts.textContent = '尚未接入代码仓库'
    } else if (inspection.state === 'healthy') {
      const installed = inspection.entries.filter(entry => entry.state === 'installed').length
      gitHookFacts.textContent = `已就绪（${installed}/${inspection.entries.length}）`
    } else {
      gitHookFacts.textContent = `需要处理：${inspection.detail ?? '存在未登记或异常条目'}`
    }
    gitHookList.replaceChildren(...(inspection.entries.length
      ? inspection.entries.map(entry => {
        const location = entry.repository ?? entry.registrationId
        const targetText = entry.target === undefined ? '' : ` · ${entry.target}`
        const detailText = entry.detail === undefined ? '' : `：${entry.detail}`
        return element(
          'p',
          entry.state === 'installed' ? ui.note : `${ui.note} error`,
          `${location} · ${HOOK_ENTRY_LABEL[entry.state]}${targetText}${detailText}`,
        )
      })
      : []))
    applyControlState()
  }

  const loadGitHooks = async (refresh = false): Promise<void> => {
    try {
      const inspection = await invoke<AttributionHookInspection>({ action: 'hooks.inspect', ...(refresh ? { refresh: true } : {}) })
      if (!disposed) renderGitHooks(inspection)
    } catch (error) {
      if (!disposed) gitHookFacts.textContent = `检测 Git Hook 失败：${failureMessage(error)}`
    }
  }

  const runGitHooksInspect = async (refresh = false): Promise<void> => {
    if (gitHooksBusy || disposed) return
    gitHooksBusy = true
    applyControlState()
    setFailure()
    try {
      await loadGitHooks(refresh)
    } catch (error) {
      if (!signal.aborted && !disposed) setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
    } finally {
      gitHooksBusy = false
      if (!disposed) applyControlState()
    }
  }

  const renderGitAi = (inspection: GitAiInspection): void => {
    gitAiInspection = inspection
    const install = inspection.install
    const installText = install.available
      ? `安装方式：${install.profile === 'external' ? '外网' : '内网'}安装脚本${install.scriptUrl === undefined ? '' : `（${install.scriptUrl}）`}`
      : `一键安装不可用：${install.detail ?? '服务端未配置安装脚本'}`
    gitAiHelp.title = [inspection.detail, inspection.executable, installText, installHelp].filter(Boolean).join('\n')
    gitAiHelp.setAttribute('aria-description', gitAiHelp.title)
    gitAiFacts.textContent = inspection.state === 'installed'
      ? `已检测到本机 Git AI ${inspection.version ?? ''}`.trim()
      : `未检测到本机 Git AI${install.available ? '' : ` · ${installText}`}`
    const hooks = inspection.hooks
    gitAiHookFacts.textContent = hooks.state === 'installed'
      ? `iCode Hook 已就绪（${hooks.entries.length}/${hooks.entries.length}）${hooks.target === undefined ? '' : ` · ${hooks.target}`}`
      : hooks.state === 'unconfigured'
        ? `iCode Hook 未登记：${hooks.detail ?? '未探测到 iCode 配置目录'}`
        : hooks.state === 'unavailable'
          ? `iCode Hook 检测不可用：${hooks.detail ?? 'hook-management 不可用'}`
          : `iCode Hook 需要处理：${hooks.detail ?? '有未登记或内容被改动的条目'}`
    gitAiHookList.replaceChildren(...(hooks.entries.length
      ? hooks.entries.map(entry => {
        const normal = entry.state === 'installed' || entry.state === 'unregistered'
        const line = element('p', normal ? ui.note : `${ui.note} error`,
          `${entry.label.replace(/^Git AI：/, '')} · ${HOOK_ENTRY_LABEL[entry.state]}${entry.detail === undefined ? '' : `：${entry.detail}`}`)
        line.title = entry.registrationId
        return line
      })
      : [element('p', ui.note, '尚未读取 Git AI Hook 明细。')]))
    applyControlState()
  }

  const loadGitAi = async (refresh = false): Promise<void> => {
    try {
      const inspection = await invoke<GitAiInspection>({ action: 'gitAi.inspect', ...(refresh ? { refresh: true } : {}) })
      if (!disposed) renderGitAi(inspection)
    } catch (error) {
      gitAiInspection = undefined
      if (!disposed) {
        gitAiHelp.title = installHelp
        gitAiHelp.setAttribute('aria-description', installHelp)
        gitAiFacts.textContent = `检测 Git AI 失败：${failureMessage(error)}`
      }
    }
  }

  const runGitAiInspect = async (refresh = false): Promise<void> => {
    if (gitAiBusy || disposed) return
    gitAiBusy = true
    applyControlState()
    setFailure()
    try {
      await loadGitAi(refresh)
    } catch (error) {
      if (!signal.aborted && !disposed) setFailure(`操作失败：${failureMessage(error)}；请核对后重试。`)
    } finally {
      gitAiBusy = false
      if (!disposed) applyControlState()
    }
  }

  const loadStatus = async (refresh = false): Promise<void> => {
    current = await invoke<AttributionStatusProjection>({ action: 'status', ...(refresh ? { refresh: true } : {}) })
    renderStatus(current)
    applyControlState()
  }

  const loadInitial = async (refresh = false): Promise<void> => {
    await guarded(async () => {
      await loadStatus(refresh)
      if (!disposed && !signal.aborted && current?.attributionMode === 'git-ai') await loadGitAi(refresh)
    })
    if (disposed || signal.aborted || !current) return
    if (current.attributionMode !== 'git-ai') void runGitHooksInspect(refresh)
  }

  const showGitAiFailure = (titleText: string, message: string, detail?: string): Promise<void> => new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const dialog = element('dialog', 'ca-switch-dialog')
    dialog.setAttribute('aria-labelledby', 'ca-git-ai-failure-title')
    const heading = element('h3', undefined, titleText)
    heading.id = 'ca-git-ai-failure-title'
    const text = element('p', ui.note, message)
    if (detail !== undefined && detail.trim()) text.append(element('br'), element('small', undefined, detail))
    const footer = element('div', ui.actions)
    const acknowledge = button('知道了', 'primary')
    const done = (): void => {
      signal.removeEventListener('abort', abortDialog)
      dialog.close()
      dialogSlot.replaceChildren()
      resolve()
    }
    const abortDialog = (): void => done()
    acknowledge.addEventListener('click', done)
    dialog.addEventListener('cancel', event => { event.preventDefault(); abortDialog() })
    signal.addEventListener('abort', abortDialog, { once: true })
    footer.append(acknowledge)
    dialog.append(heading, text, footer)
    dialogSlot.replaceChildren(dialog)
    dialog.showModal()
  })

  const chooseGitAiDisposition = (): Promise<'keep' | 'uninstall' | 'cancel'> => new Promise(resolve => {
    const dialog = element('dialog', 'ca-switch-dialog')
    dialog.setAttribute('aria-labelledby', 'ca-switch-title')
    dialog.setAttribute('aria-describedby', 'ca-switch-detail')
    const heading = element('h3', undefined, '切回 Teams 原生归因？')
    heading.id = 'ca-switch-title'
    const detail = element('p', ui.note, hasManagedHooks() ? '切换后将清理本机 Git AI 已登记的 iCode Hook。' : '切换后改用 iCode Teams 原生归因。')
    detail.id = 'ca-switch-detail'
    const choice = element('label', 'ca-uninstall-choice')
    const uninstall = element('input')
    uninstall.type = 'checkbox'
    const description = element('div')
    description.append(
      element('strong', undefined, '同时卸载本机 Git AI'),
      element('p', ui.note, '移除 Git AI 程序及其 Agent Hook，保留本地数据。'),
    )
    choice.append(uninstall, description)
    const footer = element('div', ui.actions)
    const cancel = button('取消', 'secondary')
    const confirm = button('切回 Teams', 'primary')
    const done = (value: 'keep' | 'uninstall' | 'cancel') => {
      signal.removeEventListener('abort', abortDialog)
      dialog.close()
      dialogSlot.replaceChildren()
      resolve(value)
    }
    const abortDialog = () => done('cancel')
    cancel.addEventListener('click', abortDialog)
    dialog.addEventListener('cancel', event => { event.preventDefault(); abortDialog() })
    confirm.addEventListener('click', () => done(uninstall.checked ? 'uninstall' : 'keep'))
    uninstall.addEventListener('change', () => {
      confirm.textContent = uninstall.checked ? '卸载并切回' : '切回 Teams'
      confirm.className = uninstall.checked ? ui.buttonDanger : ui.buttonPrimary
    })
    footer.append(cancel, confirm)
    dialog.append(heading, detail)
    if (gitAiInspection?.state === 'installed') dialog.append(choice)
    dialog.append(footer)
    dialogSlot.replaceChildren(dialog)
    signal.addEventListener('abort', abortDialog, { once: true })
    dialog.showModal()
  })

  const chooseMode = (mode: AttributionMode): void => {
    if ((current?.attributionMode ?? 'teams') === mode) return
    void guarded(async () => {
      const needsConfirmation = !gitAiInspection || gitAiInspection.state === 'installed' || hasManagedHooks() || gitAiInspection.hooks.state === 'unavailable'
      const disposition = mode === 'teams' && needsConfirmation ? await chooseGitAiDisposition() : 'keep'
      if (disposition === 'cancel' || signal.aborted) return
      let result: AttributionConfigResult
      try {
        result = await invoke<AttributionConfigResult>({
          action: 'config.set',
          attributionMode: mode,
          ...(disposition === 'uninstall' ? { uninstallGitAi: true } : {}),
        })
      } catch (error) {
        await loadStatus()
        if (current?.attributionMode === 'git-ai') await loadGitAi()
        throw error
      }
      await loadStatus()
      if (mode === 'git-ai') {
        await loadGitAi()
      } else {
        gitAiInspection = undefined
        gitAiFacts.textContent = '正在检测本机 Git AI…'
        gitAiHookFacts.textContent = ''
        gitAiHookList.replaceChildren()
        await loadGitHooks(true)
      }
      if (mode === 'teams') {
        if (disposition === 'keep') return '已切回 iCode Teams 原生归因'
        const uninstall = result.gitAiUninstall
        if (uninstall === undefined || !uninstall.removed) {
          const detail = uninstall?.detail ?? '自动卸载未完成'
          if (!signal.aborted) await showGitAiFailure('自动卸载 Git AI 失败', '自动卸载 Git AI 失败，请手动卸载本机 Git AI。', detail)
          return `已切回 Teams 原生归因，但 Git AI 未能自动卸载：${detail}`
        }
        return '已切回 Teams 原生归因，Git AI 已卸载'
      }
      if (gitAiInspection?.state !== 'installed') return '已切换到本机 Git AI'
      return gitAiInspection.hooks.state === 'installed'
        ? '已切换到本机 Git AI：iCode Hook 已登记'
        : `已切换到本机 Git AI：iCode Hook 尚未就绪${gitAiInspection.hooks.detail === undefined ? '' : `（${gitAiInspection.hooks.detail}）`}`
    })
  }

  probeServer.addEventListener('click', () => {
    void guarded(async () => {
      setStatus('正在检测归因服务…')
      await loadStatus(true)
      if (!current || current.auth !== 'ready') return defaultStatusText()
      return `归因服务${SERVER_LABEL[current.server]} · ${formatTime(current.serverCheckedAt)}`
    })
  }, { signal })
  retryStatus.addEventListener('click', () => { void loadInitial(true) }, { signal })
  modeTeams.input.addEventListener('change', () => { if (modeTeams.input.checked) chooseMode('teams') }, { signal })
  modeGitAi.input.addEventListener('change', () => { if (modeGitAi.input.checked) chooseMode('git-ai') }, { signal })

  gitHooksRedetect.addEventListener('click', () => { void runGitHooksInspect(true) }, { signal })

  gitHooksInstall.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<{ repositories: number; installed: number; mode: AttributionMode }>({ action: 'hooks.install' })
      await loadStatus()
      await loadGitHooks(true)
      return result.repositories === 0
        ? '当前暂无已接入仓库'
        : `Git post-commit Hook 已就绪（${result.installed}/${result.repositories} 个仓库）`
    })
  }, { signal })

  gitHooksRemove.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<{ removed: number }>({ action: 'hooks.remove' })
      await loadStatus()
      await loadGitHooks(true)
      return result.removed === 0 ? '没有可移除的 Git post-commit Hook' : `已移除 ${result.removed} 条 Git post-commit Hook`
    })
  }, { signal })

  gitAiRedetect.addEventListener('click', () => { void runGitAiInspect(true) }, { signal })
  gitAiInstall.addEventListener('click', () => {
    if (gitAiInstalling || busy || disposed || gitAiBusy || gitAiInspection?.state === 'installed') return
    gitAiInstalling = true
    applyGitAiInstallState()
    void guarded(async () => {
      try {
        let result: GitAiInstallResult
        try {
          result = await invoke<GitAiInstallResult>({ action: 'gitAi.install' })
        } catch (error) {
          const detail = failureMessage(error)
          if (!signal.aborted) await showGitAiFailure('自动安装 Git AI 失败', '自动下载或安装 Git AI 失败，请手动安装后再点「重新检测 Git AI」。', detail)
          throw error
        }
        renderGitAi(result.inspection)
        if (!result.installed) {
          const detail = result.detail ?? '安装脚本执行失败'
          if (!signal.aborted) await showGitAiFailure('自动安装 Git AI 失败', '自动下载或安装 Git AI 失败，请手动安装后再点「重新检测 Git AI」。', detail)
          return `Git AI 未安装：${detail}`
        }
        return `Git AI 已安装：${result.version ?? '版本未知'}${result.inspection.hooks.state === 'installed' ? ' · iCode Hook 已登记' : ' · iCode Hook 尚未就绪'}`
      } finally {
        gitAiInstalling = false
        if (!disposed) applyGitAiInstallState()
      }
    })
  }, { signal })

  gitAiHooksInstall.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<GitAiHookResult>({ action: 'gitAi.hooks.install' })
      renderGitAi(result.inspection)
      return result.inspection.hooks.state === 'installed'
        ? `Git AI Hook 已就绪（${result.changed} 条登记/修复）`
        : `Git AI Hook 仍未就绪：${result.inspection.hooks.detail ?? '原因未知'}`
    })
  }, { signal })

  gitAiHooksRemove.addEventListener('click', () => {
    void guarded(async () => {
      const result = await invoke<GitAiHookResult>({ action: 'gitAi.hooks.remove' })
      renderGitAi(result.inspection)
      return result.changed === 0 ? '没有可移除的 Git AI Hook' : `已移除 ${result.changed} 条 Git AI Hook`
    })
  }, { signal })

  const setNote = async (enabled: boolean): Promise<void> => {
    if ((current?.attributionMode ?? 'teams') === 'git-ai') throw new Error('已选择本机 Git AI：Teams 不再写入 git-note')
    const authorNoteSetting = enabled ? authorNote.select.value : 'off'
    if (authorNoteSetting !== 'github' && authorNoteSetting !== 'codehub' && authorNoteSetting !== 'off') throw new Error('请选择 Git notes 格式')
    const result = await invoke<AttributionConfigResult>({
      action: 'config.set',
      authorNote: authorNoteSetting,
    })
    if (current) {
      if (result.config.authorNote) current.authorNote = result.config.authorNote
      else {
        delete current.authorNote
        authorNote.select.value = ''
      }
    }
  }

  noteToggle.addEventListener('click', () => {
    void guarded(() => setNote(current?.authorNote === undefined))
  }, { signal })

  authorNote.select.addEventListener('change', () => {
    if (current?.authorNote) {
      void guarded(async () => {
        try { await setNote(true) } finally { authorNote.select.value = current!.authorNote ?? '' }
      })
    } else {
      applyControlState()
    }
  }, { signal })

  void loadInitial()

  return () => {
    disposed = true
    busy = false
    gitHooksBusy = false
    gitAiBusy = false
    gitAiInstalling = false
    abort.abort()
    container.replaceChildren()
  }
}
