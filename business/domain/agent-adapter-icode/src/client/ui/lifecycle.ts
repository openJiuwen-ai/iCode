// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { bindMarkdownCopy, textCopy, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import { createFeedback } from '@icode-teams/plugin-sdk/ui/agent'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import type { Context } from '@deepseek-ai/cordis'

import { UI_OBSERVATION_API_VERSION, trackUiDrafts, type ObservedUiMountContext, ui, uiIconSvg, confirmAction } from '@icode-teams/plugin-sdk/ui'
import type { BrowserObservation } from '@icode-teams/plugin-sdk/ui/observation'
import type { ChrysLaunchInstructions, ChrysRelease, ChrysRuntimeStatus, ChrysUpgradeOperation, ChrysRuntimeRequest } from '../../shared/chrys.js'
import { checkedChrysCatalog, upgradeBlocked, upgradeRunning, needsInstallationCheck } from '../../shared/chrys.js'
import { headlessLinuxLaunchMessage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/linux-guidance'
import { UpgradeController, type PrepareInstall } from './upgrade-controller.js'
import { UpdateCheck } from './update-check.js'
import { mountUpgradeTask, openOperationDiagnostics } from './upgrade-task.js'
import { upgradePresentation } from './upgrade-presentation.js'
import { formatActionError } from './upgrade-feedback.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_OBSERVATION_API_VERSION
export const contributions: SlotContribution[] = [
  { id: 'chrys-runtime-settings', slot: 'settings', title: 'iCode 设置' },
]
export default function chrysRuntimeUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}

function catalogFailure(error: unknown, action: string): string {
  return failureMessage(error, catalogFailureText(error, action))
}
function catalogFailureText(error: unknown, action: string): string {
  const reason = error instanceof Error ? error.message : String(error)
  if (reason.includes('business service origin is not configured')) return `尚未配置服务器地址，无法${action}。`
  if (reason.includes('business login is required')) return `请先在“个人账号”登录，再${action}。`
  if (reason.includes('server bundle chrys-release-catalog-server is not loaded')) return '服务器未启用 iCode 版本目录，请联系管理员。'
  if (reason.includes('Archive is not configured')) return '服务器未配置 iCode 归档源，请联系管理员。'
  return `${action}失败：${reason}`
}

async function callWithObservation<T>(observation: BrowserObservation, input: unknown, signal?: AbortSignal): Promise<T> {
  const action = typeof input === 'object' && input && 'action' in input ? String(input.action) : 'unknown'
  return observation.observeBrowserOperation('chrys.ui.request', { action }, async operation => {
    const { response, value } = await observation.tracedJson<{ result: T; error?: string }>('chrys.ui.http', '/api/bundles/agent-adapter-icode/call', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    })
    operation.event('chrys.ui.response', { action, status: response.status }, response.ok ? undefined : value.error ?? `iCode 请求失败 (${response.status})`)
    if (!response.ok) throw withDiagnosticId(new Error(value.error ?? `iCode 请求失败 (${response.status})`), response)
    return value.result
  })
}

export function renderReleaseMarkdown(target: HTMLElement, markdown: string) {
  bindMarkdownCopy(target, markdown)
  target.replaceChildren()
  let code: HTMLElement | undefined
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith('```')) {
      if (code) code = undefined
      else { const pre = document.createElement('pre'); code = document.createElement('code'); pre.append(code); target.append(pre) }
      continue
    }
    if (code) { code.append(document.createTextNode(`${line}\n`)); continue }
    if (!line.trim()) continue
    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    const bullet = line.match(/^\s*[-*]\s+(.+)$/)
    const element = document.createElement(heading ? `h${heading[1].length}` : bullet ? 'li' : 'p')
    const content = heading ? heading[2] : bullet ? bullet[1] : line
    const links = /\[([^\]]{1,256})\]\((https:\/\/[^\s)]+)\)/g
    let cursor = 0
    for (const match of content.matchAll(links)) {
      element.append(document.createTextNode(content.slice(cursor, match.index)))
      try {
        const url = new URL(match[2])
        if (url.username || url.password) throw new Error('credentialed link')
        const anchor = document.createElement('a')
        anchor.href = url.href
        anchor.target = '_blank'
        anchor.rel = 'noopener noreferrer'
        anchor.textContent = match[1]
        element.append(anchor)
      } catch { element.append(document.createTextNode(match[0])) }
      cursor = match.index + match[0].length
    }
    element.append(document.createTextNode(content.slice(cursor)))
    target.append(element)
  }
}

export function mount(container: HTMLElement, context: ObservedUiMountContext, onStatus?: (status: ChrysRuntimeStatus | undefined) => void, options?: { refreshEnvironment?: () => Promise<unknown>; view: 'overview' | 'maintenance' | 'existing' | 'install'; request: <T>(command: Record<string, unknown>) => Promise<T>; upgrade?: UpgradeController; updates?: UpdateCheck; instanceEntry?: string | null; prepareInstall?: PrepareInstall; actions?: HTMLElement; formId?: string; onBusyChange?: (busy: boolean) => void }) {
  const call = <T>(input: Record<string, unknown>, signal?: AbortSignal) => options ? options.request<T>(input) : callWithObservation<T>(context.observation, input, signal)
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  const confirmRuntimeAction = (options: Parameters<typeof confirmAction>[0]) => confirmAction({ ...options, signal: AbortSignal.any([abort.signal, ...(options.signal ? [options.signal] : [])]) })
  const drafts = trackUiDrafts(container, context, '[data-form] input,[data-locate-form] input,[data-launch-form] input')
  container.classList.add('agent-lifecycle')
  const upgrade = options?.upgrade ?? new UpgradeController(input => call(input, abort.signal), async () => (await call<{ status: ChrysRuntimeStatus }>({ action: 'status', fresh: true }, abort.signal)).status)
  const updates = options?.updates ?? new UpdateCheck(input => call(input, abort.signal), () => {})
  container.innerHTML = `<section class="${ui.section}" aria-labelledby="chrys-runtime-title">
    <h3 id="chrys-runtime-title">本机 iCode</h3>
    <p class="${ui.note}" data-status role="status" aria-live="polite">正在读取状态…</p>
    <p class="${ui.note}" data-feedback role="status" aria-live="polite"></p>
    <div class="ui-split">
    <div class="ui-split-main">
    <div data-instance></div>
    <form class="${ui.form}" data-select-form hidden>
      <label class="${ui.field}">选择本机 iCode<select name="entry" aria-label="选择本机 iCode"></select></label>
      <button type="submit">使用此 iCode</button>
    </form>
    <form class="${ui.form}" data-locate-form>
      <label class="${ui.field}">已有 iCode 程序路径<input name="entry" type="text" required aria-label="已有 iCode 程序路径" placeholder="输入 icode 程序的完整路径"></label>
      <button type="submit" class="secondary">检查此路径</button>
    </form>
    <p data-inspection class="${ui.note}" role="status"></p>
    <button type="button" data-adopt hidden>确认接入此 iCode</button>
    <details><summary>查看全部路径</summary><div data-paths></div></details>
    <form class="${ui.form}" data-launch-form hidden>
      <label class="${ui.field}">工作目录<span data-directory-input class="ui-path-input-group"><input name="cwd" type="text" aria-label="工作目录" placeholder="输入工作目录的完整路径"><button type="button" class="${ui.button} ui-path-browse-btn" data-choose-directory aria-label="选择工作目录" title="选择工作目录" hidden>${uiIconSvg('folder-open', 15)}</button></span></label>
      <label class="${ui.field}" data-terminal-field hidden>终端<select name="terminal" aria-label="终端"></select></label>
      <button type="submit" class="${ui.buttonPrimary}">启动 iCode</button>
    </form>
    <p class="${ui.note}" data-command-environment></p>
    <button type="button" class="${ui.buttonSecondary}" data-configure-environment hidden>配置命令环境</button>
    <section data-launch-instructions hidden>
      <p class="${ui.note}" data-launch-location></p>
      <div data-launch-command-row><pre><code data-launch-command></code></pre>
      <button type="button" class="${ui.buttonSecondary}" data-copy-command>复制启动命令</button></div>
      <p class="${ui.note}" data-launch-copy-status role="status"></p>
    </section>
    <form class="${ui.form}" data-form>
      <label class="${ui.field}" data-version-field>目标版本<select name="version" required></select></label>
      <p class="${ui.note}" data-catalog-error role="status"></p>
      <p class="${ui.note}" data-install-data></p><p class="${ui.note}" data-install-target></p>
      <div class="${ui.actions}"><button type="submit">安装 iCode</button><button type="button" class="secondary" data-refresh>重新检测</button></div>
    </form>
    </div><div class="ui-split-side">
    <aside aria-labelledby="chrys-release-title">
      <h4 id="chrys-release-title">Release 动态</h4>
      <label class="${ui.field}">版本<select data-release-version></select></label>
      <p class="${ui.note}" data-release-meta></p>
      <div data-release-body></div>
    </aside>
    <details><summary>高级操作与诊断</summary>
      <p class="${ui.note}" data-maintenance></p><p class="${ui.note}" data-observation></p>
      <div class="${ui.actions}"><button type="button" data-check-update>检查更新</button><button type="button" data-repair>修复到最新版</button></div>
      <p>卸载会删除 iCode 程序和运行环境，默认保留配置与会话。</p>
      <label><input type="checkbox" data-purge-data>同时清理 iCode 配置与会话数据</label>
      <button type="button" data-uninstall>卸载 iCode</button>
      <p class="${ui.note}" data-operation aria-live="polite"></p>
    </details>
    </div></div>
  </section>`
  const root = container.firstElementChild!
  const views = new Map<string, HTMLElement>()
  for (const name of ['overview', 'config', 'maintenance', 'install', 'existing']) {
    const panel = document.createElement('div')
    panel.className = ui.list
    panel.dataset.lifecycleView = name
    panel.hidden = name !== (options?.view ?? 'overview')
    views.set(name, panel)
    root.append(panel)
  }
  const move = (name: string, selector: string) => {
    for (const node of container.querySelectorAll(selector)) views.get(name)!.append(node)
  }
  move('overview', '[data-launch-form], [data-command-environment], [data-configure-environment], [data-launch-instructions]')
  root.insertBefore(container.querySelector('[data-instance]')!, views.get('overview')!)
  move('existing', '[data-select-form], [data-locate-form], [data-inspection], [data-adopt]')
  move('maintenance', '[data-form], .ui-split-side aside, .ui-split-side details')
  move('config', '.ui-split-main details')
  const configNote = document.createElement('p')
  configNote.className = ui.note
  configNote.textContent = '下方目录属于所选 iCode；配置来源及生效范围以该工具实际加载规则为准。'
  views.get('config')!.prepend(configNote)
  const installNote = document.createElement('p')
  installNote.className = ui.note
  installNote.textContent = '1. 确认本机检测结果 → 2. 选择版本并明确安装 → 3. 核对实际版本与启动检查。已有安装请使用“接入已有 Agent”，不会重新安装。'
  views.get('install')!.append(installNote)
  const installLink = document.createElement('button')
  installLink.className = ui.buttonPrimary
  installLink.textContent = '进入安装与验证'
  installLink.onclick = () => { for (const [name, panel] of views) panel.hidden = name !== 'maintenance'; container.dispatchEvent(new CustomEvent('chrys-lifecycle-view', { detail: 'maintenance', bubbles: true })) }
  views.get('install')!.append(installLink)
  const recordHeading = document.createElement('h3')
  recordHeading.textContent = '维护记录与结果'
  views.get('maintenance')!.append(recordHeading, container.querySelector('[data-operation]')!)
  container.querySelector('.ui-split')!.remove()
  const overview = views.get('overview')!
  const startup = document.createElement('section')
  startup.className = ui.section
  startup.dataset.startup = ''
  startup.innerHTML = '<h3>在终端启动</h3><p data-startup-note class="ui-note"></p><div data-launch-options><div data-startup-actions></div></div>'
  const launchOptions = startup.querySelector<HTMLElement>('[data-launch-options]')!
  startup.querySelector('[data-startup-actions]')!.append(container.querySelector('[data-launch-form]')!)
  launchOptions.append(container.querySelector('[data-command-environment]')!, container.querySelector('[data-configure-environment]')!)
  startup.insertBefore(container.querySelector('[data-launch-instructions]')!, launchOptions)
  const onboarding = document.createElement('div')
  onboarding.dataset.onboarding = ''
  onboarding.className = ui.actions
  const installNow = document.createElement('button')
  installNow.className = ui.buttonPrimary
  installNow.dataset.installNow = ''
  installNow.textContent = '安装 iCode'
  const detectExisting = document.createElement('button')
  detectExisting.className = ui.button
  detectExisting.textContent = '检测并接入已有 iCode'
  detectExisting.onclick = () => container.dispatchEvent(new CustomEvent('chrys-lifecycle-view', { detail: 'existing', bubbles: true }))
  onboarding.append(installNow, detectExisting)
  startup.append(onboarding)
  const configSummary = document.createElement('section')
  configSummary.dataset.configSummary = ''
  const installationDetails = document.createElement('section')
  installationDetails.className = ui.section
  installationDetails.dataset.installationDetails = ''
  installationDetails.innerHTML = '<h3>安装详情</h3><div data-overview-instance></div>'
  const installationPaths = container.querySelector('[data-paths]')!.closest('details')!
  installationPaths.prepend(container.querySelector('[data-instance]')!)
  installationDetails.append(installationPaths)
  overview.append(startup, configSummary)
  const maintenanceView = views.get('maintenance')!
  const versionSection = document.createElement('section')
  versionSection.className = ui.section
  versionSection.innerHTML = '<h3>版本信息</h3><p data-current-version class="ui-note"></p><p class="ui-note">检查更新只读取版本信息；安装或升级需单独确认。</p>'
  versionSection.append(container.querySelector('[data-form]')!)
  versionSection.querySelector('.ui-actions')!.prepend(container.querySelector('[data-check-update]')!)
  const upgradeAvailability = document.createElement('p')
  upgradeAvailability.className = ui.note
  upgradeAvailability.dataset.upgradeAvailability = ''
  versionSection.append(upgradeAvailability)
  const releaseSection = document.createElement('section')
  releaseSection.className = ui.section
  releaseSection.append(maintenanceView.querySelector('aside')!)
  const actionsSection = document.createElement('section')
  actionsSection.className = ui.section
  actionsSection.dataset.maintenanceActions = ''
  actionsSection.append(maintenanceView.querySelector('details')!)
  const records = document.createElement('section')
  records.className = ''
  records.dataset.maintenanceRecords = ''
  records.append(recordHeading, container.querySelector('[data-operation]')!)
  maintenanceView.append(installationDetails, versionSection, releaseSection, records, actionsSection)
  let versionSub: HTMLElement | undefined, versionSubText: HTMLElement | undefined, versionTaskSlot: HTMLElement | undefined
  let locationValue: HTMLElement | undefined, releaseSummaryMeta: HTMLElement | undefined, recordSummaryMeta: HTMLElement | undefined
  let recordDiagButton: HTMLButtonElement | undefined, advancedDiagButton: HTMLButtonElement | undefined, advancedDiagRow: HTMLElement | undefined
  if (options?.view === 'maintenance') {
    const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Record<string, string>, ...children: (Node | string)[]) => {
      const node = document.createElement(tag)
      if (attrs) for (const [k, v] of Object.entries(attrs)) { if (k === 'text') node.textContent = v; else if (k === 'className') node.className = v; else node.setAttribute(k, v) }
      if (children.length) node.append(...children)
      return node
    }
    const makeFold = (kind: string, label: string, metaText: string, body: Node[], extra?: Record<string, string>) => {
      const meta = mk('span', { 'data-fold-meta': '', text: metaText })
      const bodyWrap = mk('div', { 'data-fold-body': '' }, ...body)
      const details = mk('details', { 'data-settings-fold': kind, ...extra },
        mk('summary', {}, mk('span', { 'data-settings-key': '', text: label }), meta, mk('span', { 'data-fold-arrow': '', 'aria-hidden': 'true', text: '›' })),
        bodyWrap,
      )
      return { details, meta, bodyWrap }
    }
    container.dataset.maintenanceGuide = ''
    root.className = ''; root.querySelector<HTMLElement>('#chrys-runtime-title')!.hidden = true; root.removeAttribute('aria-labelledby')
    versionSection.className = ''; versionSection.dataset.settingsRow = 'version'
    versionSection.querySelector('h3')!.hidden = true
    versionSection.querySelector('[data-current-version]')!.nextElementSibling!.setAttribute('hidden', '')
    container.querySelector<HTMLElement>('[data-refresh]')!.hidden = true
    installationDetails.hidden = true
    installationPaths.append(container.querySelector('[data-install-data]')!, container.querySelector('[data-install-target]')!)

    versionSubText = mk('span', { 'data-version-sub-text': '' })
    versionSub = mk('div', { 'data-version-sub': '' }, mk('span', { 'data-status-dot': '', 'aria-hidden': 'true' }), versionSubText)
    const formEl = versionSection.querySelector<HTMLFormElement>('[data-form]')!
    formEl.querySelector<HTMLElement>('[data-version-field] select')!.setAttribute('aria-label', '目标版本')
    versionTaskSlot = mk('div', { 'data-version-task-slot': '' })
    versionSection.append(
      mk('div', { 'data-settings-key': '', text: '版本' }),
      mk('div', { 'data-settings-value': '' }, versionSection.querySelector('[data-current-version]')!, versionSub, formEl.querySelector('[data-catalog-error]')!, upgradeAvailability),
      formEl, versionTaskSlot,
    )

    locationValue = mk('div', { 'data-install-location-value': '', text: '尚未安装' })
    versionSection.after(mk('section', { 'data-settings-row': 'location' }, mk('div', { 'data-settings-key': '', text: '安装位置' }), locationValue))

    const releaseFold = makeFold('release', '更新说明', '', [...releaseSection.childNodes])
    releaseSummaryMeta = releaseFold.meta
    releaseSection.className = ''; releaseSection.append(releaseFold.details)
    releaseSection.querySelector('h4')!.hidden = true; releaseSection.querySelector<HTMLElement>('label')!.hidden = true

    recordHeading.hidden = true
    recordDiagButton = mk('button', { type: 'button', className: ui.button, text: '查看诊断' }); recordDiagButton.hidden = true
    const recordFold = makeFold('records', '升级记录', '暂无记录', [...records.childNodes, recordDiagButton], { 'data-maintenance-record-details': '' })
    recordSummaryMeta = recordFold.meta
    records.append(recordFold.details)

    const diagDetails = actionsSection.querySelector('details')!
    actionsSection.className = ''
    advancedDiagButton = mk('button', { type: 'button', className: ui.button, text: '查看' })
    advancedDiagRow = mk('div', { 'data-advanced-row': '' }, mk('span', { text: '诊断日志' }), advancedDiagButton); advancedDiagRow.hidden = true
    const repairBtn = diagDetails.querySelector<HTMLButtonElement>('[data-repair]')!; repairBtn.textContent = '修复'
    const purgeLabel = diagDetails.querySelector('[data-purge-data]')!.closest('label')!
    purgeLabel.previousElementSibling!.setAttribute('hidden', '')
    const uninstallBtn = diagDetails.querySelector<HTMLButtonElement>('[data-uninstall]')!; uninstallBtn.textContent = '卸载'
    const advFold = makeFold('advanced', '高级', '', [
      advancedDiagRow,
      mk('div', { 'data-advanced-row': '' }, mk('span', { text: '修复到最新版' }), repairBtn),
      mk('div', { 'data-advanced-row': '' }, mk('div', { 'data-uninstall-left': '' }, mk('span', { text: '卸载 iCode' }), purgeLabel), uninstallBtn),
      installationPaths,
      mk('div', { 'data-diagnostics-status': '' }, diagDetails.querySelector('[data-maintenance]')!, diagDetails.querySelector('[data-observation]')!),
    ])
    advFold.bodyWrap.dataset.advancedBody = ''
    diagDetails.replaceWith(advFold.details)
  }
  if (options?.view === 'install') {
    container.dataset.installGuide = ''
    root.className = ''
    root.querySelector<HTMLElement>('#chrys-runtime-title')!.hidden = true
    root.removeAttribute('aria-labelledby')
    installNote.hidden = true
    installLink.hidden = true
    versionSection.className = ''
    versionSection.querySelector('h3')!.hidden = true
    versionSection.querySelector<HTMLElement>('[data-current-version]')!.hidden = true
    versionSection.querySelector('[data-current-version]')!.nextElementSibling!.setAttribute('hidden', '')
    recordHeading.hidden = true
    const installationNotes = document.createElement('details')
    installationNotes.dataset.foldCard = ''
    installationNotes.innerHTML = '<summary>安装说明</summary>'
    installationNotes.append(container.querySelector('[data-install-data]')!, container.querySelector('[data-install-target]')!)
    container.querySelector('[data-form] .ui-actions')!.after(installationNotes)
    const operationDetails = document.createElement('details')
    operationDetails.dataset.installOperationDetails = ''
    operationDetails.dataset.foldCard = ''
    operationDetails.innerHTML = '<summary>上次安装详情</summary>'
    operationDetails.append(...records.childNodes)
    records.append(operationDetails)
    container.querySelector<HTMLElement>('[data-check-update]')!.hidden = true
    container.querySelector<HTMLElement>('[data-refresh]')!.textContent = '重新读取版本'
    views.get('install')!.append(versionSection, records)
  }
  for (const name of ['config', 'existing', 'install']) {
    if (name === 'install' && options?.view === 'install') continue
    const panel = views.get(name)!
    const section = document.createElement('section'); section.className = ui.section
    section.append(...panel.childNodes); panel.append(section)
  }
  for (const button of container.querySelectorAll<HTMLButtonElement>('button')) {
    if (![ui.button, ui.buttonPrimary, ui.buttonSecondary, ui.buttonDanger].some(name => button.classList.contains(name))) button.className = button.hasAttribute('data-uninstall') ? ui.buttonDanger : ui.button
  }
  const style = document.createElement('style')
  style.textContent = `
    .agent-lifecycle [hidden]{display:none!important}
    .agent-lifecycle[data-install-guide]{border:0;box-shadow:none;padding:0;background:transparent}
    .agent-lifecycle[data-install-guide]>h3{display:none}
    .agent-lifecycle[data-install-guide] [data-lifecycle-view=install]{gap:var(--ui-space-3)}
    .agent-lifecycle[data-install-guide] [data-form]{margin-top:0}
    .agent-lifecycle[data-install-guide] [data-status]{padding:var(--ui-space-2);border-radius:var(--ui-radius);background:var(--ui-color-surface-sunken)}
    .agent-lifecycle[data-install-guide] [data-form] select{max-width:420px}
    .agent-lifecycle[data-install-guide] [data-form]{gap:var(--ui-space-2)}
    .agent-lifecycle[data-install-guide] details{font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}
    .agent-lifecycle[data-maintenance-guide]{border:0;box-shadow:none;padding:0;background:transparent}
    .agent-lifecycle[data-maintenance-guide] button:not([data-task-icon-btn]){min-height:30px;padding:4px 14px;border-radius:6px}
    .agent-lifecycle[data-maintenance-guide] [data-lifecycle-view=maintenance]{display:flex;flex-direction:column;gap:0}
    .agent-lifecycle[data-maintenance-guide] [data-lifecycle-view=maintenance]>section{margin:0}
    .agent-lifecycle[data-maintenance-guide] [data-settings-row]{position:relative;display:grid;grid-template-columns:88px minmax(0,1fr) auto;align-items:center;gap:0 var(--ui-space-3);min-height:56px;padding:12px 0;border-top:1px solid var(--ui-color-divider)}
    .agent-lifecycle[data-maintenance-guide] [data-settings-key]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);font-weight:400;line-height:1.5}
    .agent-lifecycle[data-maintenance-guide] [data-settings-row=version] [data-settings-key]{grid-column:1;grid-row:1 / span 2;align-self:center}
    .agent-lifecycle[data-maintenance-guide] [data-settings-value]{grid-column:2;grid-row:1;min-width:0;display:grid;gap:2px}
    .agent-lifecycle[data-maintenance-guide] [data-current-version]{margin:0;font-size:var(--ui-font-size-body);font-weight:600;color:var(--ui-color-text);font-variant-numeric:tabular-nums;line-height:1.4}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub]{display:flex;align-items:center;gap:6px;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);font-variant-numeric:tabular-nums}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub]:has([data-version-sub-text]:empty){display:none}
    .agent-lifecycle[data-maintenance-guide] [data-status-dot]{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;display:none}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub][data-tone=ok] [data-status-dot]{display:inline-block;color:var(--ui-color-success)}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub][data-tone=warn]{color:var(--ui-color-warning)}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub][data-tone=warn] [data-status-dot]{display:inline-block}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub][data-tone=danger]{color:var(--ui-color-danger)}
    .agent-lifecycle[data-maintenance-guide] [data-version-sub][data-tone=danger] [data-status-dot]{display:inline-block}
    .agent-lifecycle[data-maintenance-guide] [data-form]{grid-column:3;grid-row:1 / span 2;align-self:center;display:flex;align-items:center;justify-content:flex-end;gap:var(--ui-space-1);margin:0;flex-wrap:wrap}
    .agent-lifecycle[data-maintenance-guide] [data-form] [data-version-field]{display:inline-flex;align-items:center;gap:0;font-size:0;margin:0}
    .agent-lifecycle[data-maintenance-guide] [data-form] [data-version-field] select{min-height:30px;padding:3px 10px;border-radius:6px;font-size:var(--ui-font-size-note);background:var(--ui-color-surface);max-width:120px}
    .agent-lifecycle[data-maintenance-guide] [data-form] .ui-actions{margin:0;gap:var(--ui-space-1)}
    .agent-lifecycle[data-maintenance-guide] [data-check-update][data-icon-only=true]{border-color:transparent;background:transparent;color:var(--ui-color-muted);width:30px;padding:0}
    .agent-lifecycle[data-maintenance-guide] [data-check-update][data-icon-only=true]:hover:not(:disabled){background:var(--ui-color-fill);color:var(--ui-color-text)}
    .agent-lifecycle[data-maintenance-guide] [data-version-task-slot]{display:contents}
    .agent-lifecycle[data-maintenance-guide] [data-settings-row=version]:has([data-upgrade-task]:not([hidden])) [data-version-sub]{display:none}
    .agent-lifecycle[data-maintenance-guide] [data-install-location-value]{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .agent-lifecycle[data-maintenance-guide] [data-catalog-error]{font-size:var(--ui-font-size-caption);color:var(--ui-color-danger);background:transparent;border:0;padding:0;margin:0}
    .agent-lifecycle[data-maintenance-guide] [data-upgrade-availability]{font-size:var(--ui-font-size-caption);margin:0}
    .agent-lifecycle[data-maintenance-guide] [data-settings-fold],.agent-lifecycle[data-maintenance-guide] details[data-instance-details]{border:0;border-top:1px solid var(--ui-color-divider);background:transparent;padding:0;margin:0;border-radius:0}
    .agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary,.agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary{list-style:none;display:grid;grid-template-columns:88px minmax(0,1fr) auto;gap:var(--ui-space-3);align-items:center;min-height:48px;padding:10px 0;cursor:pointer;user-select:none;color:var(--ui-color-text);font-weight:400}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary{display:flex;justify-content:space-between;color:var(--ui-color-muted)}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary::after{content:'›';color:var(--ui-color-muted);font-size:16px;line-height:1;transition:transform .16s ease}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details][open]>summary::after{transform:rotate(90deg)}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details] [data-maintenance-facts]{padding:0 0 14px calc(88px + var(--ui-space-3));display:grid;grid-template-columns:minmax(0,1fr);gap:4px;font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary)}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details] [data-maintenance-facts] p{margin:0}
    .agent-lifecycle[data-maintenance-guide] details[data-instance-details] [data-maintenance-facts] strong{font-weight:500;color:var(--ui-color-muted)}
    .agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary::-webkit-details-marker,.agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary::marker,.agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary::-webkit-details-marker,.agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary::marker{display:none;content:''}
    .agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary::before,.agent-lifecycle[data-maintenance-guide] details[data-instance-details]>summary::before{display:none;content:none}
    .agent-lifecycle[data-maintenance-guide] [data-fold-meta]{font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);font-variant-numeric:tabular-nums;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .agent-lifecycle[data-maintenance-guide] [data-fold-arrow]{color:var(--ui-color-muted);font-size:16px;line-height:1;transition:transform .16s ease}
    .agent-lifecycle[data-maintenance-guide] [data-settings-fold][open]>summary [data-fold-arrow]{transform:rotate(90deg)}
    .agent-lifecycle[data-maintenance-guide] [data-fold-body]{padding:0 0 14px calc(88px + var(--ui-space-3));display:grid;justify-items:start;gap:var(--ui-space-1);font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary)}
    .agent-lifecycle[data-maintenance-guide] [data-fold-body]>[data-advanced-row],.agent-lifecycle[data-maintenance-guide] [data-fold-body]>details{justify-self:stretch}
    .agent-lifecycle[data-maintenance-guide] [data-advanced-row]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);padding:5px 0}
    .agent-lifecycle[data-maintenance-guide] [data-uninstall-left]{display:grid;gap:4px}
    .agent-lifecycle[data-maintenance-guide] [data-uninstall-left] label{display:inline-flex;align-items:center;gap:5px;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
    .agent-lifecycle[data-maintenance-guide] [data-diagnostics-status]{padding:4px 0 0;display:grid;gap:2px}
    .agent-lifecycle[data-maintenance-guide] [data-diagnostics-status] p{margin:0;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);line-height:1.5}
    .agent-lifecycle[data-maintenance-guide] section[data-removal-card]{order:99;display:grid;grid-template-columns:88px minmax(0,1fr) auto;align-items:center;gap:var(--ui-space-3);border:0;border-top:1px solid var(--ui-color-divider);border-radius:0;background:transparent;padding:12px 0 8px}
    .agent-lifecycle[data-maintenance-guide] section[data-removal-card]::before{content:'接入';font-size:var(--ui-font-size-note);color:var(--ui-color-muted)}
    .agent-lifecycle[data-maintenance-guide] section[data-removal-card]>p{font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);line-height:1.45}
    .agent-lifecycle[data-maintenance-guide] details{font-size:var(--ui-font-size-note)}
    @media(max-width:560px){.agent-lifecycle[data-maintenance-guide] [data-settings-row],.agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary,.agent-lifecycle[data-maintenance-guide] section[data-removal-card]{grid-template-columns:minmax(0,1fr) auto;gap:var(--ui-space-1)}.agent-lifecycle[data-maintenance-guide] [data-settings-row] [data-settings-key],.agent-lifecycle[data-maintenance-guide] [data-settings-fold]>summary [data-settings-key],.agent-lifecycle[data-maintenance-guide] section[data-removal-card]::before{grid-column:1 / -1;grid-row:auto}.agent-lifecycle[data-maintenance-guide] [data-settings-value],.agent-lifecycle[data-maintenance-guide] [data-form]{grid-column:auto;grid-row:auto}.agent-lifecycle[data-maintenance-guide] [data-fold-body]{padding-left:0}}
    .agent-lifecycle[data-adoption-guide] .ui-section{border:0;padding:0;background:transparent}
    .agent-lifecycle[data-adoption-guide] [data-lifecycle-view=existing]>.ui-section{display:flex;flex-direction:column;gap:var(--ui-space-3);padding-bottom:var(--ui-space-3)}
    .agent-lifecycle[data-adoption-guide] [data-select-form],.agent-lifecycle[data-adoption-guide] [data-locate-form]{margin:0}
    .agent-lifecycle[data-adoption-guide] [data-inspection]:empty{display:none}
    .agent-lifecycle[data-adoption-guide] section,.agent-lifecycle[data-adoption-guide] form,.agent-lifecycle[data-adoption-guide] .ui-field{min-width:0}
    .agent-lifecycle[data-adoption-guide] .ui-field{grid-template-columns:minmax(0,1fr)}
    .agent-lifecycle[data-adoption-guide] .ui-field select,.agent-lifecycle[data-adoption-guide] .ui-field input{width:100%;min-width:0;max-width:100%;box-sizing:border-box}
    .agent-lifecycle[data-adoption-guide] [data-select-form]>button,.agent-lifecycle[data-adoption-guide] [data-locate-form]>button{justify-self:end}
    .agent-lifecycle[data-adoption-guide] [data-form] .ui-actions{justify-content:flex-end}
    .agent-lifecycle[data-adoption-guide] [data-locate-form]{border-top:1px solid var(--ui-color-divider);padding-top:var(--ui-space-2)}
    .agent-lifecycle [data-fold-card]{border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);background:var(--ui-color-surface);padding:var(--ui-space-1) var(--ui-space-2);margin:0;min-width:0;max-width:100%;box-sizing:border-box}
    .agent-lifecycle [data-fold-card]>*{min-width:0}
    .agent-lifecycle [data-fold-card]>summary{list-style:none;cursor:pointer;font-weight:600;color:var(--ui-color-text);display:flex;align-items:center;gap:var(--ui-space-1);padding:var(--ui-space-1) 0;margin:0;line-height:1.4;font-size:var(--ui-font-size-note)}
    .agent-lifecycle [data-fold-card]>summary::marker{content:''}
    .agent-lifecycle [data-fold-card]>summary::before{content:'▸';color:var(--ui-color-muted)}
    .agent-lifecycle [data-fold-card][open]>summary::before{content:'▾'}
    .agent-lifecycle [data-fold-card][open]{padding-bottom:var(--ui-space-2)}
    .agent-lifecycle [data-fold-card] details{border:0;background:transparent;padding:0;border-radius:0}
    .agent-lifecycle [data-fold-card] details>summary{font-weight:400;color:var(--ui-color-primary);padding:var(--ui-space-1) 0}
    .agent-lifecycle [data-release-meta]{overflow-wrap:anywhere}
    .agent-lifecycle [data-release-body]{overflow-wrap:anywhere;word-break:break-word;max-height:420px;overflow-y:auto;min-width:0}
    .agent-lifecycle [data-release-body] *{max-width:100%;box-sizing:border-box}
    .agent-lifecycle [data-release-body] p,.agent-lifecycle [data-release-body] li{overflow-wrap:anywhere;word-break:break-word;margin:var(--ui-space-1) 0;font-size:var(--ui-font-size-note);line-height:1.6;color:var(--ui-color-text-secondary)}
    .agent-lifecycle [data-release-body] h1,.agent-lifecycle [data-release-body] h2{font-size:var(--ui-font-size-body);font-weight:700}
    .agent-lifecycle [data-release-body] h3,.agent-lifecycle [data-release-body] h4,.agent-lifecycle [data-release-body] h5,.agent-lifecycle [data-release-body] h6{font-size:var(--ui-font-size-note);font-weight:700}
    .agent-lifecycle [data-release-body] pre{max-width:100%;overflow-x:auto;margin:var(--ui-space-1) 0;padding:var(--ui-space-2);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius)}
    .agent-lifecycle [data-release-body] code{font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);white-space:pre}
    .agent-lifecycle [data-release-body] a{color:var(--ui-color-primary);overflow-wrap:anywhere}
    .agent-lifecycle [data-release-body] li{list-style:disc;margin-left:var(--ui-space-3)}
    .agent-lifecycle [data-maintenance-actions] [data-paths]{display:grid;gap:0;margin-top:var(--ui-space-1)}
    .agent-lifecycle [data-maintenance-actions] [data-path-row]{display:flex;align-items:center;gap:var(--ui-space-1);padding:calc(var(--ui-space-1) / 2) 0;border-bottom:1px solid var(--ui-color-divider);min-width:0}
    .agent-lifecycle [data-maintenance-actions] [data-path-row]:last-child{border-bottom:0}
    .agent-lifecycle [data-maintenance-actions] [data-path-label]{flex:none;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary);white-space:nowrap}
    .agent-lifecycle [data-maintenance-actions] [data-path-text]{flex:1;min-width:0;font-family:var(--ui-font-family);font-size:var(--ui-font-size-note);font-weight:400;line-height:1.55;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .agent-lifecycle [data-maintenance-actions] [data-path-tag]{flex:none;font-size:var(--ui-font-size-eyebrow);padding:1px 6px;border-radius:var(--ui-radius);background:var(--ui-color-fill);color:var(--ui-color-text-secondary);white-space:nowrap}
    .agent-lifecycle [data-maintenance-actions] [data-path-actions]{flex:none;display:flex;gap:var(--ui-space-1)}
    .agent-lifecycle [data-maintenance-actions] [data-path-actions] button{padding:2px var(--ui-space-1);font-size:var(--ui-font-size-caption)}
    @media(max-width:640px){.agent-lifecycle [data-maintenance-actions] [data-path-row]{flex-wrap:wrap}.agent-lifecycle [data-maintenance-actions] [data-path-text]{flex:1 1 100%;white-space:normal;overflow-wrap:anywhere}}

    .agent-lifecycle p{overflow-wrap:anywhere}
    .agent-lifecycle p:empty{display:none}

    .agent-lifecycle h3,.agent-lifecycle h4{margin-top:0}
    .agent-lifecycle [data-lifecycle-view=overview]{display:grid;gap:var(--ui-space-2)}
    .agent-lifecycle [data-startup]{padding:var(--ui-space-2) var(--ui-space-3)}
    .agent-lifecycle [data-startup] h3{margin:0}
    .agent-lifecycle [data-launch-location],.agent-lifecycle [data-startup-note]{margin:var(--ui-space-1) 0}
    .agent-lifecycle [data-launch-command-row]{display:flex;align-items:center;gap:var(--ui-space-2)}
    .agent-lifecycle [data-launch-command-row] pre{flex:1;min-width:0;margin:var(--ui-space-1) 0;padding:var(--ui-space-2);background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius);white-space:pre-wrap;overflow-wrap:anywhere}
    .agent-lifecycle [data-launch-command-row] button{flex:0 0 auto}
    .agent-lifecycle [data-launch-options]{margin-top:var(--ui-space-1)}
    .agent-lifecycle summary{cursor:pointer;color:var(--ui-color-muted);font-size:var(--ui-font-size-note)}
    .agent-lifecycle [data-launch-form]{margin:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:var(--ui-space-3)}
    .agent-lifecycle [data-launch-form][hidden]{display:none}
    .agent-lifecycle [data-launch-form]>button{display:none}
    .agent-lifecycle [data-directory-input],.agent-lifecycle [data-entry-input]{display:flex;align-items:center;gap:var(--ui-space-1);min-width:0}
    .agent-lifecycle [data-directory-input] input,.agent-lifecycle [data-entry-input] input{flex:1;min-width:0}
    .agent-lifecycle [data-choose-entry]{flex:none;white-space:nowrap}
    .agent-lifecycle [data-choose-directory]{display:inline-flex;align-items:center;justify-content:center;padding:var(--ui-space-1);flex:0 0 36px;height:36px}
    .agent-lifecycle [data-launch-form] [data-terminal-field]{grid-template-columns:auto 200px;gap:var(--ui-space-2)}
    .agent-lifecycle [data-launch-form] label{display:grid;grid-template-columns:88px minmax(0,1fr);align-items:center;gap:var(--ui-space-2)}
    .agent-lifecycle [data-config-summary]{min-width:0}
    .agent-lifecycle [data-installation-details]{grid-column:1/-1}
    .agent-lifecycle [data-overview-instance]{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--ui-space-2);margin-top:var(--ui-space-2)}
    .agent-lifecycle [data-overview-instance] p{display:grid;gap:3px;margin:0;font-size:var(--ui-font-size-note)}
    .agent-lifecycle [data-overview-instance] p>span:first-child{color:var(--ui-color-muted)}
    .agent-lifecycle [data-instance]{font-size:var(--ui-font-size-note);color:var(--ui-color-muted);margin:var(--ui-space-2) 0}
    .agent-lifecycle [data-lifecycle-view=maintenance]{grid-template-columns:minmax(0,1fr);gap:var(--ui-space-2)}
    .agent-lifecycle [data-form]{margin-top:var(--ui-space-3)}.agent-lifecycle[data-maintenance-guide] [data-form]{margin-top:0}.agent-lifecycle[data-maintenance-guide] [data-current-version]{margin:0 0 var(--ui-space-2)}
    .agent-lifecycle .ui-field input,.agent-lifecycle .ui-field select,.agent-lifecycle textarea{background:var(--ui-color-surface-sunken);color:var(--ui-color-text)}
    @media(max-width:760px){.agent-lifecycle [data-startup-actions]{flex-wrap:wrap}.agent-lifecycle [data-launch-form]{flex-basis:100%}.agent-lifecycle [data-lifecycle-view=maintenance],.agent-lifecycle [data-overview-instance],.agent-lifecycle [data-launch-form],.agent-lifecycle [data-launch-form] label{grid-template-columns:minmax(0,1fr)}.agent-lifecycle [data-launch-command-row]{flex-wrap:wrap}}
  `
  container.append(style)
  const status = container.querySelector<HTMLElement>('[data-status]')!
  const feedback = container.querySelector<HTMLElement>('[data-feedback]')!
  const showFeedback = createFeedback(message => { feedback.textContent = message ? formatActionError(message) : '' }, abort.signal)
  const recoveryCard = document.createElement('section')
  recoveryCard.dataset.runtimeRecovery = ''; recoveryCard.hidden = true; recoveryCard.className = ui.section
  const recoveryNote = document.createElement('p'), recoveryButton = document.createElement('button')
  recoveryNote.textContent = '当前状态需要重新核对后才能继续操作。'
  recoveryButton.type = 'button'; recoveryButton.className = ui.buttonSecondary; recoveryButton.dataset.recoverRefresh = ''; recoveryButton.textContent = '重新检测状态'
  recoveryButton.addEventListener('click', () => void refresh(true), { signal: abort.signal })
  recoveryCard.append(recoveryNote, recoveryButton); feedback.after(recoveryCard)
  const showRecovery = () => { recoveryCard.hidden = options?.view !== 'maintenance'; recoveryButton.disabled = false }
  const showCopyStatus = createFeedback(message => { container.querySelector<HTMLElement>('[data-launch-copy-status]')!.textContent = message }, abort.signal)
  const operation = container.querySelector<HTMLElement>('[data-operation]')!
  const form = container.querySelector<HTMLFormElement>('[data-form]')!
  const select = form.elements.namedItem('version') as HTMLSelectElement
  const catalogError = container.querySelector<HTMLElement>('[data-catalog-error]')!
  const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!
  const instance = container.querySelector<HTMLElement>('[data-instance]')!
  const paths = container.querySelector<HTMLElement>('[data-paths]')!
  const selectForm = container.querySelector<HTMLFormElement>('[data-select-form]')!
  const selectEntry = selectForm.elements.namedItem('entry') as HTMLSelectElement
  const locateForm = container.querySelector<HTMLFormElement>('[data-locate-form]')!
  const locateEntry = locateForm.elements.namedItem('entry') as HTMLInputElement
  const launchForm = container.querySelector<HTMLFormElement>('[data-launch-form]')!
  const terminalSelect = launchForm.elements.namedItem('terminal') as HTMLSelectElement
  const terminalField = container.querySelector<HTMLElement>('[data-terminal-field]')!
  const launchCwd = launchForm.elements.namedItem('cwd') as HTMLInputElement
  let launchCwdInitialized = false
  const chooseDirectory = container.querySelector<HTMLButtonElement>('[data-choose-directory]')!
  const launchSubmit = launchForm.querySelector<HTMLButtonElement>('button[type=submit]')!
  const launchGuide = container.querySelector<HTMLElement>('[data-launch-instructions]')!
  const launchCommand = container.querySelector<HTMLElement>('[data-launch-command]')!
  const configureEnvironment = container.querySelector<HTMLButtonElement>('[data-configure-environment]')!
  let guideEntry: string | undefined
  let guideRevision = 0
  let requestedGuideTarget: string | undefined
  const targetInstallation = (runtime?: ChrysRuntimeStatus) => {
    const list = runtime?.discovery?.installations ?? []
    if (options?.instanceEntry) return list.find(item => item.entry === options.instanceEntry)
    if (options?.instanceEntry === null) return undefined
    if (runtime?.discovery?.selected) return list.find(item => item.entry === runtime.discovery?.selected)
    return list.length === 1 ? list[0] : undefined
  }
  const targetEntryOf = (runtime?: ChrysRuntimeStatus) => options?.instanceEntry !== undefined ? options.instanceEntry : (targetInstallation(runtime)?.entry ?? runtime?.discovery?.selected ?? null)
  const guideTarget = (runtime?: ChrysRuntimeStatus) => {
    const selected = targetInstallation(runtime)
    return selected ? JSON.stringify([selected.entry, selected.target, selected.version, selected.paths.config?.path, runtime?.commandEnvironment?.state, launchCwd.value.trim()]) : undefined
  }
  installNow.addEventListener('click', () => form.requestSubmit(), { signal: abort.signal })
  const releaseVersion = container.querySelector<HTMLSelectElement>('[data-release-version]')!
  const releaseMeta = container.querySelector<HTMLElement>('[data-release-meta]')!
  const releaseBody = container.querySelector<HTMLElement>('[data-release-body]')!
  const maintenance = container.querySelector<HTMLElement>('[data-maintenance]')!
  const purgeData = container.querySelector<HTMLInputElement>('[data-purge-data]')!
  let availableReleases: ChrysRelease[] = []
  let updateRequested = options?.view !== 'maintenance'
  let checkingUpdate = false
  const showUpdateCheck = (runtime: ChrysRuntimeStatus) => {
    const entry = targetEntryOf(runtime) ?? undefined
    const result = updates.view(runtime, entry).maintenance
    const formatCheckedTime = (iso: string) => {
      const ms = Date.parse(iso)
      if (!Number.isFinite(ms)) return iso
      const d = new Date(ms)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }
    maintenance.textContent = result?.state === 'failed' ? catalogFailure(result.error, '检查 iCode 更新') : result?.state === 'checking' ? '正在检查更新' : result?.checkedAt ? `上次检查 ${formatCheckedTime(result.checkedAt)}` : ''
    maintenance.dataset.checkedAt = result?.checkedAt ?? ''
    catalogError.title = result?.checkedAt ? `检查时间：${result.checkedAt}` : ''
    return result
  }
  const showRelease = () => {
    const release = availableReleases.find(item => item.version === releaseVersion.value)
    releaseBody.replaceChildren()
    if (!release) { releaseMeta.textContent = '版本目录暂不可用'; return }
    const notes = release.notes
    if (!notes) { releaseMeta.textContent = `iCode ${release.version} · 归档于 ${release.publishedAt} · 更新说明尚未同步`; return }
    releaseMeta.textContent = `iCode ${release.version} · ${notes.title} · 发布于 ${notes.publishedAt} · 上游更新于 ${notes.updatedAt} · 来源：`
    const link = document.createElement('a')
    link.href = notes.url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = 'GitHub Release'
    releaseMeta.append(link)
    if (!notes.body.trim()) { releaseBody.textContent = '此版本未提供更新说明'; return }
    renderReleaseMarkdown(releaseBody, notes.body)
  }

  let canInstall = false
  let currentRuntime: ChrysRuntimeStatus | undefined
  const targetVersionOf = (runtime: ChrysRuntimeStatus | undefined) => {
    const target = targetInstallation(runtime)
    return options?.instanceEntry === undefined ? runtime?.version ?? target?.version : target?.version
  }
  const selectedVersionAllowed = () => {
    const target = targetInstallation(currentRuntime)
    if (!target) return !currentRuntime?.installed
    const version = targetVersionOf(currentRuntime)
    return Boolean(version && version.localeCompare(select.value, undefined, { numeric: true }) < 0)
  }
  let requesting = false
  let pendingRefresh = false
  let uncertain = false
  let currentOperation: ChrysUpgradeOperation | undefined

  const render = (runtime: ChrysRuntimeStatus, releases: ChrysRelease[]) => {
    const visibleOperation = options?.instanceEntry === undefined ? runtime.operation : upgrade.taskFor(options.instanceEntry)?.operation
    const previousTarget = guideTarget(currentRuntime)
    currentRuntime = runtime
    const selectedInstallation = targetInstallation(runtime)
    const targetInstalled = options?.instanceEntry === undefined ? Boolean(runtime.installed) : Boolean(selectedInstallation && !selectedInstallation.error)
    const targetVersion = targetVersionOf(runtime)
    const checkUpdate = container.querySelector<HTMLButtonElement>('[data-check-update]')!
    checkUpdate.textContent = targetInstalled ? '检查更新' : '读取安装版本'
    checkUpdate.disabled = checkingUpdate || requesting
    if (previousTarget !== guideTarget(runtime) || runtime.discovery?.state === 'failed' || !targetInstalled) { guideRevision++; guideEntry = undefined; launchGuide.hidden = true; launchCommand.textContent = '' }
    uncertain = false
    recoveryCard.hidden = true
    onStatus?.(runtime)
    container.querySelector<HTMLElement>('[data-current-version]')!.textContent = options?.view === 'maintenance'
      ? (targetInstalled ? targetVersion ?? '版本未知' : '尚未安装')
      : `当前版本：${targetInstalled ? targetVersion ?? '版本未知' : '尚未安装'}`
    if (locationValue) {
      const loc = selectedInstallation?.entry ?? runtime.installation?.entry ?? ''
      locationValue.textContent = loc || '尚未安装'
      locationValue.title = loc
    }
    if (options?.view === 'install') {
      container.querySelector<HTMLElement>('[data-current-version]')!.hidden = !targetInstalled
    }
    status.textContent = targetInstalled || options?.view === 'install' ? '' : '尚未安装 iCode'
    if (options?.view === 'install') operation.hidden = !visibleOperation
    container.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = false })
    if (runtime.installation) {
      container.querySelector('[data-install-data]')!.textContent = `配置与会话使用 ${selectedInstallation?.paths.config?.path ?? runtime.installation.configDirectory}。`
      container.querySelector('[data-install-target]')!.textContent = runtime.installation.isolated ? '当前使用隔离安装目录；配置与运行环境都保持隔离。' : ''
    }
    const discovery = runtime.discovery
    instance.replaceChildren()
    paths.replaceChildren()
    if (discovery?.error) status.textContent = `iCode 探测失败：${discovery.error}`
    else if (discovery?.missingSelected && !selectedInstallation) status.textContent = `尚未安装 iCode：上次接入的 ${discovery.selected ?? '实例'} 已不在本机（可能已被卸载）。可重新安装，或接入其他实例；接入记录已保留。`
    const overviewInstance = container.querySelector<HTMLElement>('[data-overview-instance]')!
    overviewInstance.replaceChildren()
    const facts = selectedInstallation ? [['运行设备', runtime.launch?.hostname ?? '设备信息未取得'], ['系统用户', selectedInstallation.owner], ['安装形式', selectedInstallation.method === 'external' ? '外部安装' : selectedInstallation.method === 'managed-runtime' ? '工件绑定安装' : selectedInstallation.method === 'teams-legacy' ? '独立安装' : selectedInstallation.method === 'uv' ? 'uv 工具安装' : 'PyApp 安装'], ['程序位置', selectedInstallation.entry], ['当前版本', targetVersion ?? '未知'], ['配置目录', selectedInstallation.paths.config.path ? `${selectedInstallation.paths.config.path}（${selectedInstallation.paths.config.confidence === 'verified' ? '已验证' : '未验证'}）` : '未取得'], ...(selectedInstallation.uvError ? [['uv 工具清单', `读取失败：${selectedInstallation.uvError}`]] : [])] : [['本机状态', discovery?.state === 'failed' ? discovery.error ?? '探测失败' : discovery?.missingSelected ? `上次接入的 ${discovery.selected ?? '实例'} 已不在本机（可能已被卸载），可重新安装` : discovery?.state === 'multiple' ? '检测到多个实例，请通过“添加 Agent”接入' : '尚未安装']]
    for (const [label, value] of facts) { const row = document.createElement('p'); const labelNode = document.createElement('span'); labelNode.textContent = label; const valueNode = document.createElement('span'); valueNode.textContent = value; row.append(labelNode, valueNode); overviewInstance.append(row) }

    onboarding.hidden = targetInstalled
    if (discovery?.selected && !selectedInstallation && discovery.state === 'failed') instance.textContent = `已选实例路径失效：${discovery.selected}`
    else if (discovery?.missingSelected && !selectedInstallation) instance.textContent = `上次接入的 iCode 已不在本机：${discovery.selected ?? ''}（可能已被卸载）。记录保留；可重新安装或接入其他实例。`
    if (selectedInstallation) {
      instance.textContent = `${selectedInstallation.method === 'external' ? '外部安装' : selectedInstallation.method === 'managed-runtime' ? '工件绑定安装' : selectedInstallation.method === 'uv' ? 'uv 工具安装' : 'PyApp 安装'} · 程序：${selectedInstallation.entry} · 目标：${selectedInstallation.target} · 所属用户：${selectedInstallation.owner}${selectedInstallation.error ? ` · 探测问题：${selectedInstallation.error}` : ''}${selectedInstallation.uvError ? ` · uv 清单：${selectedInstallation.uvError}` : ''}`
      for (const [name, value] of Object.entries(selectedInstallation.paths)) {
        if (!value.path) continue
        const row = document.createElement('div')
        row.dataset.pathRow = ''
        const label = document.createElement('span')
        label.dataset.pathLabel = ''
        label.textContent = `${name}：`
        const target = document.createElement('span')
        target.dataset.pathText = ''
        target.textContent = value.path
        const confidence = document.createElement('span')
        confidence.dataset.pathTag = ''
        confidence.textContent = value.confidence === 'verified' ? '已验证' : value.confidence === 'convention' ? '按约定推导' : '未确认'
        const actions = document.createElement('span')
        actions.dataset.pathActions = ''
        const copy = document.createElement('button')
        copy.type = 'button'
        copy.textContent = '复制'
        copy.addEventListener('click', () => void writeClipboardText(value.path!).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) }), { signal: abort.signal })
        const open = document.createElement('button')
        open.type = 'button'
        open.textContent = '打开目录'
        open.addEventListener('click', () => void call({ action: 'open-path', name, entry: selectedInstallation.entry, expectedEntry: selectedInstallation.entry }, abort.signal).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) }), { signal: abort.signal })
        actions.append(copy, open)
        row.append(label, target, confidence, actions)
        paths.append(row)
      }
    }
    selectForm.hidden = !discovery?.installations.length
    if (!selectForm.hidden) selectEntry.replaceChildren(...discovery!.installations.map(item => Object.assign(document.createElement('option'), { value: item.entry, textContent: `${item.version ?? '版本未知'} · ${item.entry} · ${item.paths.config.path ?? '数据位置未确认'}` })))
    if (selectedInstallation) selectEntry.value = selectedInstallation.entry
    submit.textContent = options?.prepareInstall ? discovery?.missingSelected ? '重新安装并接入' : '安装并接入' : targetInstalled ? '升级 iCode' : '安装 iCode'
    submit.className = ui.buttonPrimary
    launchForm.hidden = !runtime.installed
    chooseDirectory.hidden = runtime.launch?.mode !== 'terminal' || (!context.pathPicker && !runtime.platform.startsWith('macos-'))
    terminalField.hidden = runtime.launch?.mode !== 'terminal' || !runtime.launch.terminals
    terminalSelect.replaceChildren(...(runtime.launch?.terminals ?? []).map(item => { const option = document.createElement('option'); option.value = item.id; option.textContent = item.name; return option }))
    if (runtime.launch?.terminalError) { const option = document.createElement('option'); option.value = runtime.launch.selectedTerminal ?? ''; option.textContent = '所选终端不可用'; option.disabled = true; terminalSelect.append(option) }
    terminalSelect.value = runtime.launch?.selectedTerminal ?? ''
    terminalSelect.disabled = requesting
    if (runtime.launch?.terminalError) showFeedback(runtime.launch.terminalError)
    launchSubmit.textContent = runtime.launch?.mode === 'instructions' ? '查看启动指引' : '启动 iCode'
    if (runtime.launch && !launchCwdInitialized) {
      if (!launchCwd.value) launchCwd.value = runtime.launch.cwd
      launchCwdInitialized = true
    }
    const environment = runtime.commandEnvironment
    container.querySelector<HTMLElement>('[data-command-environment]')!.textContent = environment
      ? environment.state === 'ready' ? runtime.launch?.mode === 'terminal' ? '' : '新开终端后，输入 icode 即可启动。'
        : environment.state === 'isolated' ? '当前为独立测试实例，使用启动指引中的完整命令；用户默认命令未改动。'
          : environment.state === 'unmanaged' ? '当前为外部实例，使用启动指引中的完整程序路径。'
            : environment.state === 'failed' ? `程序已安装，命令环境未就绪：${environment.error}` : '程序已安装，命令环境尚未配置。'
      : ''
    configureEnvironment.hidden = !environment || !['not-configured', 'failed'].includes(environment.state)
    if (runtime.versionError) status.textContent = `版本信息读取失败：${runtime.versionError}`
    const observation = runtime.observation
    container.querySelector<HTMLElement>('[data-observation]')!.textContent = observation ? `升级观测接口${observation.enabled ? '已接入' : '未启用'} · 未结束 ${observation.inFlight + observation.pending} · 失败 ${observation.failed} · 丢弃 ${observation.dropped}` : ''
    showUpdateCheck(runtime)
    const selected = select.value
    const usableReleases = releases.filter(release => release.artifacts.some(artifact => artifact.platform === runtime.platform))
    select.replaceChildren(...usableReleases.map(release => Object.assign(document.createElement('option'), { value: release.version, textContent: release.version })))
    if (usableReleases.some(release => release.version === selected)) select.value = selected
    else if (selected) select.value = ''
    installNow.disabled = !select.value || runtime.discovery?.state === 'failed'
    availableReleases = releases
    if (releases.length) {
      const previousRelease = releaseVersion.value
      releaseVersion.replaceChildren(...releases.map(release => Object.assign(document.createElement('option'), { value: release.version, textContent: release.version })))
      if (releases.some(release => release.version === previousRelease)) releaseVersion.value = previousRelease
      if (options?.view === 'maintenance' && select.value) releaseVersion.value = select.value
      showRelease()
    } else {
      releaseVersion.replaceChildren()
      releaseMeta.textContent = ''
      releaseBody.replaceChildren()
    }
    canInstall = discovery?.state !== 'failed' && (selectedInstallation
      ? targetInstalled && Boolean(targetVersion) && selectedInstallation.method !== 'external' && selectedInstallation.method !== 'managed-runtime'
      : !runtime.installed && discovery?.state !== 'multiple')
    if (options?.prepareInstall && (runtime.installed || discovery?.installations.length)) canInstall = false
    const allowedUpgrade = Boolean(select.value && canInstall && selectedVersionAllowed())
    submit.disabled = !allowedUpgrade
    if (options?.view === 'maintenance') {
      const taskBlocked = upgradeBlocked(visibleOperation)
      const versionField = form.querySelector<HTMLElement>('[data-version-field]')!
      const upgradeableCount = usableReleases.filter(release => !targetVersion || targetVersion.localeCompare(release.version, undefined, { numeric: true }) < 0).length
      versionField.hidden = taskBlocked || !allowedUpgrade || upgradeableCount <= 1
      submit.textContent = allowedUpgrade && targetInstalled ? `升级到 ${select.value}` : targetInstalled ? '升级 iCode' : '安装 iCode'
      submit.hidden = taskBlocked || (!allowedUpgrade && Boolean(targetInstalled))
      checkUpdate.hidden = taskBlocked
      const iconOnlyCheck = !taskBlocked && allowedUpgrade && Boolean(targetInstalled)
      if (iconOnlyCheck) {
        checkUpdate.dataset.iconOnly = 'true'
        checkUpdate.setAttribute('aria-label', '检查更新')
        checkUpdate.title = '检查更新'
        checkUpdate.innerHTML = uiIconSvg('refresh-cw', 14)
      } else {
        delete checkUpdate.dataset.iconOnly
        checkUpdate.removeAttribute('aria-label')
        checkUpdate.removeAttribute('title')
        checkUpdate.textContent = targetInstalled ? '检查更新' : '读取安装版本'
      }
      if (releaseSummaryMeta) releaseSummaryMeta.textContent = releaseVersion.value || select.value || ''
      if (versionSub && versionSubText) {
        versionSub.hidden = taskBlocked
        const check = updates.view(runtime, targetEntryOf(runtime) ?? undefined).maintenance
        if (selectedInstallation?.method === 'external') {
          versionSub.dataset.tone = ''
          versionSubText.textContent = '外部安装，不支持通过 Teams 升级'
        } else if (selectedInstallation?.method === 'managed-runtime') {
          versionSub.dataset.tone = ''
          versionSubText.textContent = '工件绑定安装'
        } else if (allowedUpgrade && targetInstalled) {
          versionSub.dataset.tone = ''
          versionSubText.textContent = `可升级到 ${select.value}`
        } else if (check?.state === 'checking') {
          versionSub.dataset.tone = ''
          versionSubText.textContent = ''
        } else if (targetInstalled && select.value && !selectedVersionAllowed()) {
          versionSub.dataset.tone = 'ok'
          versionSubText.textContent = '已是最新版本'
        } else if (check?.state === 'idle' && !check.availableVersion && targetInstalled) {
          versionSub.dataset.tone = 'ok'
          versionSubText.textContent = '已是最新版本'
        } else {
          versionSub.dataset.tone = ''
          versionSubText.textContent = ''
        }
      }
      upgradeAvailability.textContent = !select.value && releases.length && !usableReleases.length ? '版本目录暂无适用于本机的安装包'
        : !select.value && selected ? `版本 ${selected} 没有适用于本机的安装包` : ''
    } else {
      upgradeAvailability.textContent = selectedInstallation?.method === 'managed-runtime' ? '此实例通过保留工件绑定；更新需由安装所有者验证工件并重新绑定。' : targetInstalled && select.value && !selectedVersionAllowed()
        ? `当前安装版本 ${targetVersion ?? '未知'} 已达到所选版本 ${select.value}，无需重复升级。`
        : !select.value && releases.length && !usableReleases.length ? '版本目录暂无适用于本机的安装包，请稍后重新读取。'
          : !select.value && selected ? `版本 ${selected} 没有适用于本机的安装包，请重新选择目标版本。` : ''
    }
    launchSubmit.disabled = runtime.discovery?.state === 'failed' || !runtime.launch || Boolean(runtime.launch.terminalError) || Boolean(selectedInstallation?.error) || runtime.launch.mode === 'instructions' && (selectedInstallation?.paths.config?.confidence !== 'verified' || !selectedInstallation.paths.config.path)
    for (const selector of ['[data-repair]', '[data-uninstall]']) container.querySelector<HTMLButtonElement>(selector)!.disabled = !targetInstalled || !selectedInstallation || selectedInstallation.method === 'external' || selectedInstallation.method === 'managed-runtime' || runtime.discovery?.state === 'failed'
    const installOperationDetails = container.querySelector<HTMLElement>('[data-install-operation-details]')
    if (installOperationDetails) installOperationDetails.hidden = !visibleOperation
    if (!visibleOperation) {
      currentOperation = undefined
      showFeedback('')
      operation.textContent = '没有已记录的升级操作'
      if (recordSummaryMeta) recordSummaryMeta.textContent = '暂无记录'
      if (recordDiagButton) recordDiagButton.hidden = true
      if (advancedDiagRow) advancedDiagRow.hidden = true
    }
    if (visibleOperation) showOperation(visibleOperation)
    options?.onBusyChange?.(upgradeRunning(visibleOperation))
    const startupNote = container.querySelector<HTMLElement>('[data-startup-note]')!
    if (runtime.installed && runtime.launch?.mode === 'instructions' && !launchSubmit.disabled) {
      if (requestedGuideTarget !== guideTarget(runtime)) void readLaunchGuide(false)
    } else startupNote.textContent = runtime.installed ? `点击“启动 iCode”，将在 ${runtime.launch?.terminals?.find(item => item.id === runtime.launch?.selectedTerminal)?.name ?? '设备终端'} 中运行当前 iCode。${environment?.state === 'ready' ? '也可新开终端，输入 icode 启动。' : ''}` : '安装或接入 iCode 后即可启动并管理本地配置。'
  }
  const showOperation = (value: ChrysUpgradeOperation) => {
    operation.hidden = false
    currentOperation = value
    const presentation = upgradePresentation(value, upgrade.current.snapshot?.active, upgrade.syncing && value.id === upgrade.current.snapshot?.operation?.id, upgrade.current.error, Boolean(options?.prepareInstall))
    const label = value.previousMethod === 'none' ? '安装' : value.repair ? '修复' : '升级'
    operation.textContent = value.abandonedAt ? '已放弃' + label + '至 ' + value.toVersion + ' 的任务'
      : label + ' iCode ' + value.toVersion + ' · ' + presentation.title + (value.installationEntry ? ' · ' + value.installationEntry : '')
    if (recordSummaryMeta) {
      const range = value.fromVersion ? `${value.fromVersion} → ${value.toVersion}` : value.toVersion
      const outcome = value.result === 'completed' ? '成功' : value.result === 'rolled-back' ? '已恢复' : value.result === 'cancelled' ? '已取消' : value.state === 'finished' ? '未完成' : presentation.title
      recordSummaryMeta.textContent = `${range} · ${outcome}`
    }
    if (recordDiagButton) recordDiagButton.hidden = false
    if (advancedDiagRow) advancedDiagRow.hidden = false
    if (options?.view === 'install') {
      const details = container.querySelector<HTMLDetailsElement>('[data-install-operation-details]')!
      details.hidden = false
      const action = currentRuntime?.installed ? '升级' : '安装'
      details.querySelector('summary')!.textContent = value.state === 'finished' ? `上次${action}详情` : `${action}详情`
      if (needsInstallationCheck(value)) details.open = true
    }
    submit.disabled = !select.value || !canInstall || !selectedVersionAllowed() || upgradeBlocked(value)
    const active = upgradeBlocked(value)
    if (options?.view === 'maintenance') {
      const checkBtn = container.querySelector<HTMLButtonElement>('[data-check-update]')!
      const versionField = form.querySelector<HTMLElement>('[data-version-field]')!
      if (versionSub) versionSub.hidden = active
      checkBtn.hidden = active
      if (active) { submit.hidden = true; versionField.hidden = true }
    }
    options?.onBusyChange?.(upgradeRunning(value))
    for (const selector of ['[data-select-form] button', '[data-locate-form] button', '[data-adopt]', '[data-repair]', '[data-uninstall]', '[data-choose-directory]', '[data-launch-form] button[type=submit]']) {
      for (const button of container.querySelectorAll<HTMLButtonElement>(selector)) {
        if (active) button.disabled = true
      }
    }
  }
  const refresh = async (force?: unknown) => {
    if (abort.signal.aborted) return
    if (requesting) { pendingRefresh = true; return }
    try {
      submit.disabled = true
      if (force === true) await options?.refreshEnvironment?.()
      const { status: runtime } = await call<{ status: ChrysRuntimeStatus }>({ action: 'status', fresh: true }, abort.signal)
      if (abort.signal.aborted) return
      if (!options?.upgrade) upgrade.setRuntime(runtime)
      const currentCheck = () => updates.view(runtime, targetEntryOf(runtime) ?? undefined).maintenance
      const check = currentCheck()
      if (check?.state === 'idle' && check.availableVersion) updateRequested = true
      const selectedInstallation = targetInstallation(runtime)
      const unmanagedInstallation = Boolean(
        selectedInstallation && !selectedInstallation.error && (selectedInstallation.method === 'external' || selectedInstallation.method === 'managed-runtime'),
      )
      render(runtime, [])
      if (updateRequested && !(options?.view === 'maintenance' && unmanagedInstallation) && (options?.view !== 'maintenance' && !checkingUpdate || check?.state !== 'failed' && check?.state !== 'checking')) try {
        const { releases } = checkedChrysCatalog(await call<unknown>({ action: 'catalog' }, abort.signal))
        if (abort.signal.aborted || currentCheck() !== check) return
        catalogError.textContent = ''
        render(runtime, releases)
      } catch (error) {
        if (abort.signal.aborted || currentCheck() !== check) return
        const message = catalogFailure(error, options?.view === 'install' || !selectedInstallation ? '读取安装版本' : '检查 iCode 更新')
        if (options?.view !== 'maintenance') status.textContent = options?.view === 'install' ? message : `无法读取版本列表，版本目录不可用：${message}`
        catalogError.textContent = options?.view === 'maintenance' ? message : `目标版本暂无法读取：${options?.view === 'install' ? message : failureMessage(error)}`
        select.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '暂无版本', disabled: true, selected: true }))
      } else {
        catalogError.textContent = check?.state === 'failed' ? catalogFailure(check.error, '检查 iCode 更新') : check?.state === 'checking' ? '正在检查更新' : ''
        select.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '尚未检查更新', disabled: true, selected: true }))
      }
      await upgrade.refresh()
    } catch (error) { guideRevision++; requestedGuideTarget = undefined; guideEntry = undefined; launchGuide.hidden = true; launchCommand.textContent = ''; currentRuntime = undefined; onStatus?.(undefined); uncertain = true; status.textContent = failureMessage(error); operation.textContent = '操作状态读取失败，当前结果未知；请重新检测核对原操作。'; container.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = !button.hasAttribute('data-refresh') }); showRecovery() }
  }
  const mutate = async <T>(input: ChrysRuntimeRequest): Promise<T> => {
    if (requesting || uncertain || !currentRuntime) throw new Error('请先重新检测并核对当前实例与原操作')
    requesting = true
    options?.onBusyChange?.(true)
    const expectedEntry = Object.hasOwn(input, 'expectedEntry') ? input.expectedEntry : targetEntryOf(currentRuntime)
    container.querySelectorAll<HTMLButtonElement>('button').forEach(button => { button.disabled = true })
    try { return await call<T>({ ...input, ...(expectedEntry && !('entry' in input) ? { entry: expectedEntry } : {}), expectedEntry }, abort.signal) }
    catch (error) { uncertain = true; showFeedback(`目标：${expectedEntry ?? '首次安装目录'} · 请求结果未取得：${failureMessage(error)}。请重新检测核对原操作，不要重复提交。`); operation.textContent = feedback.textContent; showRecovery(); throw error }
    finally { requesting = false; options?.onBusyChange?.(uncertain || upgradeRunning(currentOperation)); container.querySelector<HTMLButtonElement>('[data-refresh]')!.disabled = false; if (pendingRefresh) { pendingRefresh = false; void refresh() } }
  }
  form.addEventListener('submit', async event => {
    event.preventDefault()
    const target = targetInstallation(currentRuntime)
    const expectedEntry = target?.entry ?? targetEntryOf(currentRuntime)
    const version = select.value
    const fromUv = target?.method === 'uv'
    if (options?.prepareInstall) {
      if (!currentRuntime || currentRuntime.installed || currentRuntime.discovery?.installations.length) { showFeedback('本机已有 iCode，请接入已有安装；升级在实例管理中操作'); return }
      if (!await confirmRuntimeAction({ title: currentRuntime.discovery?.missingSelected ? '重新安装并接入 iCode' : '安装并接入 iCode', message: '版本：' + version, detail: currentRuntime.discovery?.missingSelected ? '保留原配置与会话，安装完成后接入 Teams。' : '安装完成后接入 Teams，不启动会话或终端。', confirmText: currentRuntime.discovery?.missingSelected ? '重新安装并接入' : '安装并接入' }) || abort.signal.aborted) return
    }
    if (target && !await confirmRuntimeAction({
      title: '确认升级 iCode',
      message: `iCode ${target.version ?? ''} → ${version} · ${expectedEntry ?? '当前安装'}`,
      detail: fromUv ? 'uv → 离线包安装。保留配置和会话记录，恢复旧版可能需要联网访问包源。'
        : '保留配置和会话记录。若需退出会话，将另行确认。',
      confirmText: '升级并验证',
    })) return
    const liveTarget = targetInstallation(currentRuntime)
    if (uncertain || !currentRuntime || expectedEntry !== (liveTarget?.entry ?? targetEntryOf(currentRuntime))
      || target && (!liveTarget || liveTarget.version !== target.version || liveTarget.method !== target.method || liveTarget.target !== target.target)) { showFeedback('当前实例已变化，请重新检测并核对升级目标'); return }
    submit.disabled = true
    void upgrade.start({ version, expectedEntry }, options?.prepareInstall).catch(error => { showFeedback(failureMessage(error)); submit.disabled = true })
  }, { signal: abort.signal })
  selectForm.addEventListener('submit', async event => {
    event.preventDefault()
    const entry = selectEntry.value
    if (options?.view === 'existing' && !await confirmRuntimeAction({ title: '接入 iCode 到 Teams', message: `将 ${entry} 接入 Teams 并选中。保留原生安装、配置和运行中的进程。`, confirmText: '接入 Teams' })) return
    if (abort.signal.aborted) return
    void mutate({ action: 'select', entry }).then(refresh).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) })
  }, { signal: abort.signal })
  let inspectedEntry: string | undefined
  const adopt = container.querySelector<HTMLButtonElement>('[data-adopt]')!
  const inspection = container.querySelector<HTMLElement>('[data-inspection]')!
  const inspectLocate = () => {
    inspectedEntry = undefined; adopt.hidden = true
    const entry = locateEntry.value.trim()
    inspection.textContent = '正在检查程序、版本与路径…'
    void call<{ installation: NonNullable<ChrysRuntimeStatus['discovery']>['installations'][number] }>({ action: 'inspect', entry }, abort.signal).then(({ installation }) => {
      if (locateEntry.value.trim() !== entry) return
      inspectedEntry = installation.entry
      inspection.textContent = `已检查：${installation.entry} · 版本 ${installation.version ?? '未知'} · ${installation.method}。检查未改变所选实例，请确认使用此安装。`
      adopt.hidden = false
    }).catch(error => { inspection.textContent = `检查失败：${failureMessage(error)}；未变更所选实例。` })
  }
  if (context.pathPicker) {
    const picker = context.pathPicker
    const entryInput = container.ownerDocument.createElement('span')
    entryInput.dataset.entryInput = ''
    entryInput.className = 'ui-path-input-group'
    const chooseEntry = container.ownerDocument.createElement('button')
    chooseEntry.type = 'button'
    chooseEntry.className = `${ui.button} ui-path-browse-btn`
    chooseEntry.dataset.chooseEntry = ''
    chooseEntry.innerHTML = uiIconSvg('folder-open', 15)
    chooseEntry.setAttribute('aria-label', '选择 iCode 程序路径')
    chooseEntry.title = '选择 iCode 程序路径'
    locateEntry.replaceWith(entryInput)
    entryInput.append(locateEntry, chooseEntry)
    chooseEntry.addEventListener('click', () => {
      chooseEntry.disabled = true
      void picker.pick({
        mode: 'file',
        title: '选择 iCode 程序',
        initialPath: locateEntry.value.trim() || undefined,
      }).then(picked => {
        if (abort.signal.aborted || picked.cancelled || !picked.path) return
        locateEntry.value = picked.path
        locateEntry.dispatchEvent(new Event('input', { bubbles: true }))
        inspectLocate()
      }).catch(error => {
        if (!abort.signal.aborted) inspection.textContent = `选择路径失败：${failureMessage(error)}`
      }).finally(() => {
        if (!abort.signal.aborted) chooseEntry.disabled = requesting || uncertain || upgradeBlocked(currentOperation)
      })
    }, { signal: abort.signal })
  }
  locateEntry.addEventListener('input', () => { inspectedEntry = undefined; adopt.hidden = true; inspection.textContent = '' }, { signal: abort.signal })
  locateForm.addEventListener('submit', event => {
    event.preventDefault()
    inspectLocate()
  }, { signal: abort.signal })
  adopt.addEventListener('click', async () => {
    if (!inspectedEntry) return
    const entry = inspectedEntry
    if (!await confirmRuntimeAction({ title: '接入 iCode 到 Teams', message: `将 ${entry} 接入 Teams。保留原生安装与配置，不启动会话或终端。`, confirmText: '接入 Teams' }) || abort.signal.aborted) return
    const saved = drafts.capture(locateForm)
    void mutate({ action: 'locate', entry }).then(async () => { saved(); await refresh(); inspection.textContent = `已接入：${currentRuntime?.discovery?.selected}`; adopt.hidden = true }).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) })
  }, { signal: abort.signal })
  async function readLaunchGuide(scroll: boolean) {
    const entry = currentRuntime?.discovery?.selected
    const target = guideTarget(currentRuntime)
    const revision = ++guideRevision
    requestedGuideTarget = target
    launchGuide.hidden = true
    launchCommand.textContent = ''
    const note = container.querySelector<HTMLElement>('[data-startup-note]')!
    note.textContent = '正在读取启动命令…'
    try {
      const { instructions } = await call<{ instructions: ChrysLaunchInstructions }>({ action: 'launch-instructions', expectedEntry: entry ?? null, ...(launchCwd.value.trim() ? { cwd: launchCwd.value.trim() } : {}) }, abort.signal)
      if (revision !== guideRevision || guideTarget(currentRuntime) !== target || instructions.entry !== entry) return
      const selected = currentRuntime?.discovery?.installations.find(item => item.entry === entry)
      if (!selected || instructions.config !== selected.paths.config?.path) throw new Error('当前配置目录已变化，请检查状态后重新读取启动指引')
      guideEntry = entry
      launchGuide.hidden = false
      launchCommand.textContent = instructions.command
      note.textContent = ''
      container.querySelector<HTMLElement>('[data-launch-location]')!.textContent = currentRuntime?.platform.startsWith('linux-')
        ? headlessLinuxLaunchMessage(instructions.hostname, instructions.user)
        : `请以 ${instructions.user} 登录 ${instructions.hostname}，在终端执行。`
      showCopyStatus('')
      if (scroll) launchGuide.scrollIntoView({ block: 'nearest' })
    } catch (error) {
      if (abort.signal.aborted || revision !== guideRevision || guideTarget(currentRuntime) !== target) return
      note.textContent = `启动指引读取失败：${failureMessage(error)}`
    }
  }
  chooseDirectory.addEventListener('click', () => {
    chooseDirectory.disabled = true
    const initialPath = launchCwd.value.trim() || currentRuntime?.launch?.cwd
    const pick = context.pathPicker
      ? context.pathPicker.pick({ mode: 'directory', title: '选择工作目录', initialPath: initialPath || undefined }).then(picked => ({ cancelled: picked.cancelled, cwd: picked.path }))
      : call<{ cancelled: boolean; cwd?: string }>({ action: 'choose-directory', cwd: initialPath, expectedEntry: currentRuntime?.discovery?.selected ?? null }, abort.signal)
    void pick.then(result => {
      if (abort.signal.aborted || result.cancelled) return
      if (!result.cwd) throw new Error('未取得所选目录')
      launchCwd.value = result.cwd
      launchCwd.dispatchEvent(new Event('input', { bubbles: true }))
    }).catch(error => { if (!abort.signal.aborted) showFeedback(`目录选择失败：${failureMessage(error)}`) }).finally(() => { chooseDirectory.disabled = false })
  }, { signal: abort.signal })
  terminalSelect.addEventListener('change', () => {
    const terminal = terminalSelect.value
    terminalSelect.disabled = true
    void mutate<{ status: ChrysRuntimeStatus }>({ action: 'set-terminal', terminal }).then(({ status: runtime }) => { render(runtime, availableReleases); showFeedback('终端偏好已保存。', 'transient') }).catch(error => { showFeedback(`终端设置未保存：${failureMessage(error)}`); terminalSelect.disabled = false })
  }, { signal: abort.signal })
  launchForm.addEventListener('submit', event => {
    event.preventDefault()
    if (currentRuntime?.launch?.mode === 'instructions') { void readLaunchGuide(true); return }
    const saved = drafts.capture(launchForm)
    void mutate({ action: 'launch', ...(launchCwd.value.trim() ? { cwd: launchCwd.value.trim() } : {}) })
      .then(async () => { saved(); await refresh(); showFeedback(`已请求在本机终端启动当前 iCode：${currentRuntime?.discovery?.selected}；请在终端继续使用。`, 'transient') }).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) })
  }, { signal: abort.signal })
  launchCwd.addEventListener('input', () => { guideRevision++; guideEntry = undefined; launchGuide.hidden = true; launchCommand.textContent = ''; if (currentRuntime?.launch?.mode === 'instructions') container.querySelector<HTMLElement>('[data-startup-note]')!.textContent = '工作目录已修改，请点击“启动指引”读取新的命令。' }, { signal: abort.signal })
  textCopy([{ label: '复制启动命令', copy: () => launchCommand.innerText }], { block: true })(launchCommand)
  container.querySelector<HTMLButtonElement>('[data-copy-command]')!.addEventListener('click', () => {
    if (!guideEntry || guideEntry !== currentRuntime?.discovery?.selected || !launchCommand.textContent) return
    void writeClipboardText(launchCommand.textContent).then(() => {
      showCopyStatus('命令已复制，请在设备终端执行；尚未启动会话。', 'transient')
    }).catch(error => { showCopyStatus(`复制失败，请手动选择命令复制：${failureMessage(error)}`) })
  }, { signal: abort.signal })
  configureEnvironment.addEventListener('click', () => {
    void mutate({ action: 'configure-environment' }).then(async () => {
      const isWindows = currentRuntime?.platform.startsWith('windows-')
      await refresh()
      showFeedback(isWindows ? '命令入口已配置并验证，在终端直接输入 icode 即可启动。' : '用户命令环境已配置并验证，请重新 SSH 登录或打开新的登录终端。')
    }).catch(error => { showFeedback(`命令环境配置失败：${failureMessage(error)}`) })
  }, { signal: abort.signal })
  container.querySelector('[data-refresh]')?.addEventListener('click', () => void refresh(true), { signal: abort.signal })
  container.addEventListener('chrys-lifecycle-refresh', () => void refresh(), { signal: abort.signal })
  container.querySelector('[data-check-update]')?.addEventListener('click', () => {
    if (checkingUpdate || requesting || uncertain || !currentRuntime) return
    checkingUpdate = true
    const button = container.querySelector<HTMLButtonElement>('[data-check-update]')!
    button.disabled = true
    updateRequested = true
    const entry = targetEntryOf(currentRuntime) ?? undefined
    void updates.check(currentRuntime, input => call(input, abort.signal), entry).then(refresh)
      .catch(error => {
        if (uncertain) return
        catalogError.textContent = catalogFailure(error, targetInstallation(currentRuntime) ? '检查 iCode 更新' : '读取安装版本')
        availableReleases = []
        releaseVersion.replaceChildren(); releaseMeta.textContent = ''; releaseBody.replaceChildren()
        select.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '暂无版本', disabled: true, selected: true }))
        submit.disabled = true
      })
      .finally(() => { checkingUpdate = false; if (!abort.signal.aborted && !uncertain) button.disabled = requesting })
  }, { signal: abort.signal })
  container.querySelector('[data-repair]')?.addEventListener('click', async () => {
    const expectedEntry = targetEntryOf(currentRuntime)
    if (!await confirmRuntimeAction({ title: '确认修复 iCode', message: `目标：${expectedEntry}。从最新稳定归档重新构建 PyApp，随后验证实际版本。`, confirmText: '修复并验证' })) return
    void mutate<{ operation: ChrysUpgradeOperation }>({ action: 'repair', ...(expectedEntry ? { entry: expectedEntry } : {}), expectedEntry }).then(({ operation: value }) => { showOperation(value); return upgrade.refresh() }).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) })
  }, { signal: abort.signal })
  container.querySelector('[data-uninstall]')?.addEventListener('click', async () => {
    const expectedEntry = targetEntryOf(currentRuntime)
    const purge = purgeData.checked
    if (!await confirmRuntimeAction({ title: '确认卸载 iCode', message: `目标：${expectedEntry}。删除程序和运行环境；${purge ? '同时删除配置与会话数据' : '保留配置与会话数据'}。`, confirmText: '卸载此实例', danger: true })) return
    void mutate<{ removed: boolean; dataRemoved: boolean; skipped?: string[] }>({ action: 'uninstall', purgeData: purge, ...(expectedEntry ? { entry: expectedEntry } : {}), expectedEntry }).then(async result => {
      purgeData.checked = false
      await refresh()
      if (result.skipped?.length) showFeedback(`卸载完成，但以下宿主路径未删除：${result.skipped.join('、')}`)
    }).catch(error => { if (!uncertain) showFeedback(failureMessage(error)) })
  }, { signal: abort.signal })
  select.addEventListener('change', () => {
    const allowed = Boolean(select.value && canInstall && selectedVersionAllowed())
    submit.disabled = requesting || uncertain || !allowed || upgradeBlocked(currentOperation)
    if (options?.view === 'maintenance') {
      submit.textContent = allowed && targetInstallation(currentRuntime) ? `升级到 ${select.value}` : targetInstallation(currentRuntime) ? '升级 iCode' : '安装 iCode'
      if (versionSubText && allowed && targetInstallation(currentRuntime)) versionSubText.textContent = `可升级到 ${select.value}`
      releaseVersion.value = select.value
      if (releaseSummaryMeta) releaseSummaryMeta.textContent = select.value
      showRelease()
    }
  }, { signal: abort.signal })
  releaseVersion.addEventListener('change', showRelease, { signal: abort.signal })
  const openCurrentDiagnostics = () => {
    const id = currentOperation?.id
    if (id) openOperationDiagnostics(upgrade, id, abort.signal)
  }
  recordDiagButton?.addEventListener('click', openCurrentDiagnostics, { signal: abort.signal })
  advancedDiagButton?.addEventListener('click', openCurrentDiagnostics, { signal: abort.signal })
  if (options?.actions) {
    if (!options.formId) throw new Error('External installation actions require a form identity')
    form.id = options.formId; submit.setAttribute('form', form.id); options.actions.append(submit)
  }
  const taskContainer = options?.view === 'install' ? views.get('install')! : versionTaskSlot ?? maintenanceView
  const disposeTask = mountUpgradeTask(taskContainer, upgrade, () => configureEnvironment.click(), options?.instanceEntry, options?.prepareInstall, { variant: options?.view === 'maintenance' ? 'inline' : 'card' })
  const unsubscribe = upgrade.subscribe((view, refreshed) => {
    if (abort.signal.aborted) return
    const task = upgrade.taskFor(options?.instanceEntry)
    const op = task?.operation
    if (refreshed && task && (options?.instanceEntry === undefined || refreshed.discovery?.installations.some(item => item.entry === options.instanceEntry))) render(refreshed, availableReleases)
    if (op) {
      showOperation(op)
      if (refreshed && op.abandonedAt && !upgradeBlocked(op)) showFeedback(op.actualVersion ? '当前 iCode ' + op.actualVersion + ' 可正常使用。' : '已放弃上次任务。', 'transient')
    }
    const submitting = Boolean(task && (view.submitting || upgrade.syncing))
    uncertain = Boolean(task && (view.error || view.pending))
    submit.disabled = uncertain || submitting || !select.value || !canInstall || !selectedVersionAllowed() || upgradeBlocked(view.snapshot?.operation)
    options?.onBusyChange?.(submitting || uncertain || Boolean(view.snapshot?.active || upgradeRunning(op)))
  })
  const unsubscribeUpdates = updates.subscribe(runtime => {
    const entry = targetEntryOf(currentRuntime) ?? undefined
    if (abort.signal.aborted || !currentRuntime || !updates.matches(currentRuntime, runtime, entry)) return
    const check = showUpdateCheck(currentRuntime)
    if (check?.state === 'checking' || check?.state === 'failed') {
      catalogError.textContent = check.state === 'failed' ? catalogFailure(check.error, '检查 iCode 更新') : '正在检查更新'
      availableReleases = []; releaseVersion.replaceChildren(); releaseMeta.textContent = ''; releaseBody.replaceChildren()
      select.replaceChildren(Object.assign(document.createElement('option'), { value: '', textContent: '暂无版本', disabled: true, selected: true }))
      submit.disabled = true
    } else if (!checkingUpdate) void refresh()
  })
  abort.signal.addEventListener('abort', unsubscribeUpdates, { once: true })
  void refresh()
  return () => { abort.abort(); unsubscribe(); disposeTask(); if (!options?.upgrade) upgrade.dispose(); if (!options?.updates) updates.dispose(); if (options?.actions) submit.remove(); container.replaceChildren() }
}
