// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { confirmAction, mountUiOverlay, ui, uiIconSvg, writeClipboardText } from '@icode-teams/plugin-sdk/ui'
import { legacyReinstall, needsInstallationCheck, upgradeRunning, type ChrysOperationDiagnostics, type ChrysProcessPlan, type ChrysUpgradeOperation } from '../../shared/chrys.js'
import type { UpgradeController, PrepareInstall, UpgradeView } from './upgrade-controller.js'
import { upgradePresentation, upgradeSteps } from './upgrade-presentation.js'
import { upgradeLabels } from '../upgrade-messages.js'
import { upgradeDetailTooltip } from './upgrade-feedback.js'

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, props?: Record<string, string>, ...children: (Node | string)[]) => {
  const node = document.createElement(tag)
  if (props) for (const [k, v] of Object.entries(props)) {
    if (k === 'className') node.className = v
    else if (k === 'text') node.textContent = v
    else node.setAttribute(k, v)
  }
  if (children.length) node.append(...children)
  return node
}

const makeBtn = (label: string, run: () => void, kind: 'default' | 'primary' | 'danger' | 'ghost' | 'danger-primary' = 'default') => {
  const node = el('button', {
    type: 'button',
    className: kind === 'primary' ? ui.buttonPrimary : kind === 'danger' ? ui.buttonDanger : ui.button,
    text: label,
    ...(kind === 'ghost' ? { 'data-ghost-btn': '' } : kind === 'danger-primary' ? { 'data-danger-primary-btn': '' } : {}),
  })
  node.onclick = run
  return node
}

const foldNote = (label: string, body: string, attrs?: Record<string, string>) =>
  el('details', { 'data-task-extra': '', ...attrs }, el('summary', { text: label }), el('p', { text: body }))

const STEP_PROGRESS: Record<string, number> = { prepare: 12, download: 28, wait: 42, remove: 68, install: 68, verify: 88, restore: 60 }
const stepProgressPercent = (op: ChrysUpgradeOperation) => op.result === 'completed' ? 100 : (op.step ? (STEP_PROGRESS[op.step] ?? 0) : 0)

const shortId = (id: string) => id.replaceAll('-', '').slice(0, 12)
function sessionList(processes: ChrysProcessPlan['processes']) {
  const list = document.createElement('ul')
  list.dataset.upgradeSessions = ''
  list.dataset.upgradeSessionList = ''
  list.setAttribute('aria-label', '阻塞升级的会话')
  for (const process of processes) {
    const sessions = process.sessions?.length ? process.sessions : [{ id: '', title: process.executable }]
    for (const session of sessions) {
      const row = document.createElement('li')
      const heading = document.createElement('div')
      const name = document.createElement('strong')
      name.textContent = session.title || '未命名会话'
      heading.append(name)
      if (process.manualExitReason) {
        const manual = document.createElement('span')
        manual.dataset.manualExit = ''
        manual.textContent = '需手动退出'
        manual.title = process.manualExitReason
        manual.setAttribute('role', 'note')
        manual.setAttribute('aria-label', '需手动退出，' + process.manualExitReason)
        heading.append(manual)
      }
      const path = document.createElement('bdi')
      path.textContent = session.cwd || (session.metadataError ? '会话信息暂时无法读取' : '未提供工作路径')
      if (session.metadataError) path.title = session.metadataError
      row.append(heading, path)
      if (session.id) {
        const id = document.createElement('span')
        const value = document.createElement('bdi')
        value.textContent = shortId(session.id)
        id.dataset.sessionId = ''
        id.title = session.id
        id.append('ID ', value)
        row.append(id)
      }
      list.append(row)
    }
  }
  return list
}


function taskDialog(label: string, signal: AbortSignal) {
  const modal = el('dialog', { 'data-upgrade-dialog': '', 'aria-label': label }, el('h3', { text: label }))
  const close = mountUiOverlay(modal, signal, () => modal.close())
  modal.addEventListener('cancel', event => { event.preventDefault(); close() })
  return { modal, close }
}

export function openOperationDiagnostics(controller: UpgradeController, id: string, signal: AbortSignal) {
  const { modal, close } = taskDialog('升级诊断', signal)
  const summary = el('dl', { 'data-diagnostic-summary': '' }), log = el('pre')
  const technical = el('details', { 'data-technical-log': '' }, el('summary', { text: '技术日志' }), log)
  const links = el('div'), status = el('p'), actions = el('div', { className: ui.actions })
  let revision = 0, selected = id, nextOffset: number | undefined, report: ChrysOperationDiagnostics | undefined
  const more = makeBtn('下一页日志', () => void read(selected, nextOffset))
  const read = async (operationId: string, offset?: number) => {
    const generation = ++revision; status.textContent = '正在读取…'; more.disabled = true
    try {
      const value = await controller.diagnostics(operationId, offset)
      if (signal.aborted || generation !== revision || !modal.open) return
      selected = operationId; nextOffset = value.nextOffset; report = value
      summary.replaceChildren()
      for (const [name, text] of [['处理阶段', value.summary?.stage ?? upgradeLabels[value.result ?? value.state]], ['原因', value.summary?.cause ?? '原任务未记录具体原因'], ['当前安装', value.summary?.installation ?? '尚未确认'], ['下一步', value.summary?.nextAction ?? '请核对当前任务状态。'], ...(value.summary?.sourcePath ? [['来源文件', value.summary.sourcePath]] : []), ...(value.summary?.destinationPath ? [['目标文件', value.summary.destinationPath]] : []), ...(value.summary?.path ? [['受阻路径', value.summary.path]] : [])]) {
        const term = document.createElement('dt'), description = document.createElement('dd'); term.textContent = name; description.textContent = text; summary.append(term, description)
      }
      log.textContent = JSON.stringify({ operationId: value.operationId, task: value.task, error: value.error, issue: value.issue, recoveryIssue: value.recoveryIssue, cleanupWarning: value.cleanupWarning, connectionWarning: value.connectionWarning, cleanupIssue: value.cleanupIssue, controls: value.controls, confirmation: value.confirmation }, null, 2) + '\n\n' + value.text
      links.replaceChildren()
      for (const related of value.related) links.append(makeBtn(`${related.kind === 'original' ? '上次任务' : '后续任务'} · ${upgradeLabels[related.result ?? related.state]}`, () => void read(related.id)))
      status.textContent = ''; more.hidden = nextOffset === undefined; more.disabled = false
    } catch (error) { if (generation === revision) status.textContent = failureMessage(error, '诊断暂时无法读取，请重试。') }
  }
  actions.append(makeBtn('关闭', close), makeBtn('复制诊断', () => {
    if (report) void writeClipboardText(JSON.stringify(report, null, 2)).then(() => { status.textContent = '已复制' }).catch(() => { status.textContent = '复制失败，请选择日志内容后复制。' })
  }), makeBtn('重新读取', () => void read(selected)), more)
  modal.append(summary, links, technical, status, actions); modal.showModal(); void read(id)
}

const TASK_CSS = `
[data-upgrade-task][hidden]{display:none}
[data-upgrade-task]{display:grid;gap:var(--ui-space-2);position:relative}
[data-upgrade-task][data-task-variant=inline],[data-upgrade-task][data-task-variant=inline] [data-task-head]{display:contents}
[data-upgrade-task] h3,[data-upgrade-task] p{margin:0}
[data-upgrade-task] [data-task-head]{display:flex;align-items:center;justify-content:space-between;gap:var(--ui-space-2);flex-wrap:wrap;min-width:0}
[data-upgrade-task] [data-task-main]{display:flex;align-items:center;min-width:0;overflow-wrap:anywhere;flex:1;flex-wrap:wrap;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary)}
[data-upgrade-task][data-task-variant=inline] [data-task-main]{grid-column:2;grid-row:2;font-size:var(--ui-font-size-caption);color:var(--ui-color-muted);margin-top:2px}
[data-upgrade-task][data-task-variant=inline] [data-task-actions]{grid-column:3;grid-row:1 / span 2;align-self:center;justify-content:flex-end;flex-wrap:wrap}
[data-upgrade-task][data-task-variant=inline][data-inline-soft=true] [data-task-actions]{grid-column:2;grid-row:3;justify-self:start;display:inline-flex}
[data-upgrade-task] [data-task-dot]{width:6px;height:6px;border-radius:50%;flex:none;margin-right:6px;background:var(--ui-color-muted)}
[data-upgrade-task][data-tone=success] [data-task-dot]{background:var(--ui-color-success)}
[data-upgrade-task][data-tone=warning] [data-task-dot]{background:var(--ui-color-warning)}
[data-upgrade-task][data-tone=danger] [data-task-dot]{background:var(--ui-color-danger)}
[data-upgrade-task][data-tone=info] [data-task-dot]{background:var(--ui-color-primary)}
[data-upgrade-task] [data-task-title]{font-size:var(--ui-font-size-body);font-weight:600;color:var(--ui-color-text)}
[data-upgrade-task][data-task-variant=inline] [data-task-title]{font-size:var(--ui-font-size-caption);font-weight:400;color:var(--ui-color-muted)}
[data-upgrade-task][data-tone=warning] [data-task-title]{color:var(--ui-color-warning)}
[data-upgrade-task][data-tone=danger]:not([data-inline-soft=true]) [data-task-title],[data-upgrade-task][data-task-variant=inline][data-tone=danger]:not([data-inline-soft=true]) [data-task-reason]{color:var(--ui-color-danger)}
[data-upgrade-task][data-task-variant=inline][data-inline-soft=true] [data-task-dot]{display:none}
[data-upgrade-task] [data-task-reason]{color:var(--ui-color-muted);font-size:var(--ui-font-size-caption)}
[data-upgrade-task] [data-task-icon-btn]{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;min-height:20px;padding:0;margin-left:4px;border:0;border-radius:4px;background:transparent;color:var(--ui-color-muted);cursor:pointer}
[data-upgrade-task] [data-task-icon-btn]:hover{background:var(--ui-color-fill);color:var(--ui-color-text)}
[data-upgrade-task] [data-ghost-btn]{border-color:transparent;background:transparent;color:var(--ui-color-text-secondary);padding:4px 8px}
[data-upgrade-task] [data-ghost-btn]:hover:not(:disabled){border-color:transparent;background:var(--ui-color-fill);color:var(--ui-color-text)}
[data-upgrade-task] [data-danger-primary-btn]{background:var(--ui-color-danger);border-color:var(--ui-color-danger);color:var(--ui-color-surface)}
[data-upgrade-task] [data-danger-primary-btn]:hover:not(:disabled){filter:brightness(.94);background:var(--ui-color-danger);border-color:var(--ui-color-danger);color:var(--ui-color-surface)}
[data-upgrade-task] [data-task-progress-line]{height:2px;width:100%;background:var(--ui-color-divider);overflow:hidden}
[data-upgrade-task][data-task-variant=inline] [data-task-progress-line]{position:absolute;left:0;right:0;bottom:-1px;z-index:1}
[data-upgrade-task][data-task-variant=inline]:has([data-upgrade-session-list]) [data-task-progress-line]{position:static;grid-column:1 / -1;grid-row:3;margin-top:10px}
[data-upgrade-task] [data-task-progress-line]>span{display:block;height:100%;background:var(--ui-color-primary);transition:width .25s ease}
[data-upgrade-task] ol{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:var(--ui-space-2);list-style:none;padding:0;margin:0}
[data-upgrade-task][data-task-variant=inline] ol{grid-column:1 / -1;margin-top:8px}
[data-upgrade-task] ol li{border-top:2px solid var(--ui-color-divider);padding-top:var(--ui-space-1);font-size:var(--ui-font-size-caption);color:var(--ui-color-muted)}
[data-upgrade-task] li[data-step=active]{border-color:var(--ui-color-primary);color:var(--ui-color-text);font-weight:600}
[data-upgrade-task] li[data-step=completed]{border-color:var(--ui-color-primary)}
[data-upgrade-task] li[data-step=failed]{border-color:var(--ui-color-danger);color:var(--ui-color-danger)}
[data-upgrade-task] [data-task-error]{color:var(--ui-color-danger);font-size:var(--ui-font-size-caption);white-space:pre-wrap;overflow-wrap:anywhere}
[data-upgrade-task] [data-task-error]:empty{display:none}
[data-upgrade-task][data-task-variant=inline] [data-task-error],[data-upgrade-task][data-task-variant=inline] [data-task-extra]{grid-column:1 / -1;margin-top:4px}
[data-upgrade-task] [data-technical-detail]{background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);border-radius:8px;padding:10px 12px;display:grid;gap:8px;justify-items:start}
[data-upgrade-task][data-task-variant=inline] [data-technical-detail]{grid-column:1 / -1;margin-top:10px}
[data-upgrade-task] [data-technical-detail] pre{margin:0;width:100%;font-family:var(--ui-font-family-mono);font-size:var(--ui-font-size-caption);color:var(--ui-color-text-secondary);white-space:pre-wrap;overflow-wrap:anywhere}

[data-upgrade-task][data-task-variant=inline] [data-upgrade-session-list]{grid-column:1 / -1;grid-row:4;min-width:0}
[data-upgrade-task] [data-ghost-btn],[data-upgrade-task] [data-danger-primary-btn]{white-space:normal;height:auto}
[data-upgrade-dialog]{width:min(800px,calc(100vw - 32px));max-height:85dvh;overflow:auto;background:var(--ui-color-surface);color:var(--ui-color-text);border:1px solid var(--ui-color-border);border-radius:var(--ui-radius-card);padding:var(--ui-space-3);font-family:inherit;font-size:inherit}[data-upgrade-dialog] pre,[data-upgrade-dialog] dd{font-family:inherit;font-size:inherit;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 var(--ui-space-2)}[data-upgrade-dialog] dt{font-weight:600}[data-upgrade-dialog] .ui-actions{justify-content:flex-end}
[data-upgrade-sessions]{
  container-type:inline-size;min-height:0;max-height:40dvh;overflow:auto;overscroll-behavior:contain;
  margin:0;padding:0 var(--ui-space-2);list-style:none;border:1px solid var(--ui-color-divider);border-radius:var(--ui-radius)
}
[data-upgrade-sessions] li{
  display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-areas:"name id" "path id";
  align-items:center;gap:2px var(--ui-space-2);padding-block:var(--ui-space-1);line-height:1.5;overflow-wrap:anywhere
}
[data-upgrade-sessions] li+li{border-top:1px solid var(--ui-color-divider)}
[data-upgrade-sessions] li>div{grid-area:name;display:flex;align-items:center;gap:var(--ui-space-1)}
[data-upgrade-sessions] strong{font-size:var(--ui-font-size-body);font-weight:600;color:var(--ui-color-text)}
[data-upgrade-sessions] li>bdi{grid-area:path;font-size:var(--ui-font-size-note);color:var(--ui-color-text-secondary)}
[data-upgrade-sessions] [data-session-id]{
  grid-area:id;white-space:nowrap;color:var(--ui-color-muted);font:var(--ui-font-size-caption)/1.5 var(--ui-font-family-mono)
}
[data-upgrade-sessions] [data-manual-exit]{
  flex:none;padding:1px 6px;border-radius:4px;font-size:var(--ui-font-size-caption);
  background:var(--ui-color-warning-soft);color:var(--ui-color-warning)
}
@container (max-width: 440px){
  [data-upgrade-sessions] li{grid-template-areas:"name name" "path id";column-gap:var(--ui-space-1)}
  [data-upgrade-sessions] li>div{justify-content:space-between}
  [data-upgrade-sessions] li>bdi{font-size:var(--ui-font-size-caption)}
}
@media (max-width:480px){
  [data-upgrade-task] .ui-actions{gap:var(--ui-space-1)}
  [data-upgrade-task] .ui-actions button{padding-inline:var(--ui-space-1)}
}
@media(max-width:600px){[data-upgrade-task] ol{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:560px){
  [data-settings-row=version]:has([data-upgrade-task]:not([hidden])){grid-template-columns:minmax(0,1fr)}
  [data-settings-row=version]:has([data-upgrade-task]:not([hidden])) [data-settings-value],
  [data-upgrade-task][data-task-variant=inline] [data-task-main],[data-upgrade-task][data-task-variant=inline] [data-task-actions],
  [data-upgrade-task][data-task-variant=inline]:has([data-upgrade-session-list]) [data-task-progress-line],
  [data-upgrade-task][data-task-variant=inline] [data-upgrade-session-list]{grid-column:1 / -1;grid-row:auto;justify-content:flex-start}
}`

export function mountUpgradeTask(
  container: HTMLElement,
  controller: UpgradeController,
  configure: (() => void) | undefined,
  instanceEntry?: string | null,
  prepareInstall?: PrepareInstall,
  options?: { variant?: 'inline' | 'card' },
) {
  const variant = options?.variant ?? 'card'
  const card = el('section', { className: variant === 'inline' ? '' : ui.section, 'data-upgrade-task': '', 'data-operation-card': '', 'data-task-variant': variant, 'aria-label': 'iCode 升级任务' })
  const style = el('style', { text: TASK_CSS })
  if (variant === 'inline') container.append(card, style)
  else container.prepend(card, style)

  const recoveryBtn = (label: string, run: () => void) => { const n = makeBtn(label, run); n.dataset.taskRecovery = ''; return n }
  let disposed = false
  let expandedDetailOpId: string | undefined
  const overlays = new AbortController()
  const recoverInstallation = () => {
    const task = controller.taskFor(instanceEntry)
    const op = task?.operation
    if (!op || !controller.current.snapshot?.actions.recover) return
    const reinstall = legacyReinstall(op)
    const { modal, close } = taskDialog(reinstall ? '重新安装 iCode' : '恢复 iCode 安装', overlays.signal)
    const expectedEntry = task.target ?? null
    const target = document.createElement('p'), impact = document.createElement('p'), error = document.createElement('p')
    target.textContent = 'iCode ' + op.toVersion + ' · ' + (op.recoveryTarget?.entry ?? op.resultEntry ?? op.installationEntry ?? '')
    impact.textContent = reinstall
      ? '将重新下载安装包，保留当前配置、会话和原任务备份。新安装不再比对旧任务的配置快照。'
      : '恢复程序安装，保留配置、会话和原任务备份。安装位置变化时将停止恢复。'
    const submit = makeBtn(reinstall ? '确认重新安装' : '确认恢复安装', () => {
      submit.disabled = true
      void controller.start({ version: op.toVersion, expectedEntry, recoveryOf: op.id, acknowledged: true }).then(close).catch(reason => { if (!disposed && modal.open) { error.textContent = failureMessage(reason); submit.disabled = false } })
    })
    modal.append(target, impact, error, el('div', { className: ui.actions }, makeBtn('取消', close), submit))
    modal.showModal()
  }
  let plan: ChrysProcessPlan | undefined
  let planKey: string | undefined
  let loading: Promise<ChrysProcessPlan> | undefined
  const render = (view: UpgradeView) => {
    const selected = controller.taskFor(instanceEntry)
    const op = view.pending ? undefined : selected?.operation
    const scrollTop = card.dataset.operationId === op?.id ? card.querySelector('[data-upgrade-session-list]')?.scrollTop : undefined
    card.dataset.operationId = op?.id ?? ''
    card.hidden = !selected?.visible; card.replaceChildren()
    delete card.dataset.inlineSoft
    if (card.hidden) { plan = undefined; loading = undefined; planKey = undefined; return }
    const actions = el('div', { className: ui.actions, 'data-task-actions': '' })
    const error = el('p', { 'data-task-error': '', role: 'status' })
    if (op) {
      const syncing = controller.syncing
      const presentation = upgradePresentation(op, view.snapshot?.active, syncing, view.error, Boolean(prepareInstall))
      const running = upgradeRunning(op)
      const isChecking = needsInstallationCheck(op)
      const isUnverified = isChecking || op.installationEffect === 'unverified'
      const isTargetConfigFailed = op.result === 'failed' && op.installationEffect === 'target-verified'
      const isSafeTerminal = !running && !isUnverified && !isTargetConfigFailed && op.state === 'finished'
      const enabled = view.snapshot!.actions
      card.dataset.tone = syncing ? (view.error ? 'warning' : 'info') : presentation.tone
      if (variant === 'inline' && !syncing && isSafeTerminal && !view.error && !view.pending && op.result !== 'completed') card.dataset.inlineSoft = 'true'

      const reasonText = presentation.ordinary ? '' : presentation.detail
      const main = el('div', { 'data-task-main': '' },
        el('span', { 'data-task-dot': '', 'aria-hidden': 'true' }),
        el(variant === 'card' ? 'h3' : 'span', { 'data-task-title': '', text: presentation.title }),
        ...(reasonText ? [el('span', { 'data-task-reason': '', text: `${variant === 'inline' && isSafeTerminal ? '：' : '，'}${reasonText}` })] : []),
      )
      const hasDetail = Boolean(!syncing && !running && (op.error || op.cleanupWarning || op.connectionWarning || op.recoveryPath || op.issue || op.result === 'failed' || op.result === 'rolled-back' || isUnverified))
      if (hasDetail) {
        const infoBtn = el('button', { type: 'button', 'data-task-icon-btn': '', 'data-task-info': '', 'aria-label': '查看技术详情', 'aria-expanded': String(expandedDetailOpId === op.id), title: upgradeDetailTooltip(op) })
        infoBtn.innerHTML = uiIconSvg('info', 14)
        infoBtn.onclick = () => { expandedDetailOpId = expandedDetailOpId === op.id ? undefined : op.id; render(controller.current) }
        main.append(infoBtn)
      }
      if (controller.dismissible && isSafeTerminal) {
        const dismiss = el('button', { type: 'button', 'data-task-icon-btn': '', 'aria-label': '关闭提示', title: '关闭提示', text: '×' })
        dismiss.onclick = () => controller.dismiss(op.id)
        ;(variant === 'inline' ? main : actions).append(dismiss)
      }

      const abandon = () => makeBtn('放弃任务', async () => {
        if (op.installationEffect === 'unverified' && !await confirmAction({ title: '放弃这次升级？', message: '放弃后会检查当前安装，保留已有文件。需要修复时仍可在实例管理中处理。', confirmText: '放弃任务', signal: overlays.signal })) return
        if (!disposed) await controller.control('abandon', undefined, op.id)
      }, 'ghost')
      const abandonInDetail = variant === 'inline' && enabled.abandon && !isUnverified && hasDetail
      if (enabled.cancel) actions.append(makeBtn('取消升级', () => void controller.control('cancel', undefined, op.id), enabled.terminate ? 'ghost' : 'default'))
      if (enabled.recover) actions.append(makeBtn(legacyReinstall(op) ? '重新安装' : '恢复安装', recoverInstallation, 'primary'))
      if (enabled.reconcile) actions.append(makeBtn(op.abandonedAt ? '检查当前安装' : '检查安装状态', () => void controller.control('reconcile', undefined, op.id)))
      if (enabled.abandon && !abandonInDetail) actions.append(abandon())
      if (configure && isTargetConfigFailed && op.issue?.code === 'command-environment') actions.append(makeBtn('配置命令环境', configure))
      if (enabled.retry) {
        const label = prepareInstall ? '重试安装并接入' : op.repair ? '重试修复' : '重试升级'
        actions.append(makeBtn(label, () => void controller.retry(op, prepareInstall).catch(reason => { error.textContent = failureMessage(reason) }), variant === 'inline' ? 'ghost' : 'primary'))
      }
      card.append(el('div', { 'data-task-head': '' }, main, actions))
      if (!selected?.instance && op.previousMethod !== 'none' && !prepareInstall)
        card.append(el('p', { className: ui.note, 'data-task-extra': '', text: selected?.target ?? '历史记录未提供安装位置' }))
      if (running || variant === 'card') {
        if (variant === 'inline') {
          const progress = String(stepProgressPercent(op))
          const bar = el('span'); bar.style.width = progress + '%'
          card.append(el('div', { 'data-task-progress-line': '', role: 'progressbar', 'aria-label': '升级进度', 'aria-valuenow': progress, 'aria-valuetext': presentation.steps[presentation.step]?.label ?? presentation.title }, bar))
        } else {
          card.append(el('ol', { 'aria-label': '升级阶段' }, ...presentation.steps.map(s => el('li', { 'data-step': s.state, text: s.label, ...(s.state === 'active' ? { 'aria-current': 'step' } : {}) }))))
        }
      }
      if (presentation.waitingForSessions && op.idleWait?.blockers.length) {
        const key = [op.id, op.idleWait.checkedAt, op.control?.id, op.control?.state].join(':')
        if (key !== planKey || plan && Date.parse(plan.expiresAt) <= Date.now()) {
          plan = undefined
          loading = undefined
          planKey = key
        }
        if (!enabled.terminate || view.submitting || view.error) {
          card.append(sessionList(plan?.processes ?? op.idleWait.blockers))
        } else if (plan) {
          const reviewed = plan
          card.append(sessionList(reviewed.processes))
          const warning = el('p', { className: ui.note, 'data-task-extra': '' })
          if (reviewed.processes.some(row => !row.manualExitReason)) {
            warning.textContent = '将先尝试正常退出，失败后仅强制结束已核实的会话。未保存的内容可能丢失。'
            actions.append(makeBtn('退出会话并继续升级', () => {
              if (plan !== reviewed || Date.parse(reviewed.expiresAt) <= Date.now()) { render(controller.current); return }
              void controller.control('terminate', reviewed, op.id)
            }, 'danger-primary'))
          } else if (reviewed.processes.length) warning.textContent = '请在原终端退出剩余会话，退出后将自动继续。'
          else warning.textContent = '正在确认占用已解除。'
          card.append(warning)
        } else {
          const progress = el('p', { 'data-task-extra': '' })
          progress.textContent = '正在核对阻塞会话…'
          card.append(progress)
          if (!loading) {
            const request = controller.plan()
            loading = request
            void request.then(value => {
              if (disposed || loading !== request) return
              loading = undefined
              if (value.operationId !== op.id || value.scope !== 'installation' || value.installationEntry !== op.installationEntry || !(Date.parse(value.expiresAt) > Date.now())) {
                progress.textContent = '会话清单已变化，正在重新检查。'
                return
              }
              plan = value
              render(controller.current)
            }, () => {
              if (disposed || loading !== request) return
              loading = undefined
              progress.textContent = '暂时无法核对进程身份，正在重新检查。'
            })
          }
        }
      } else {
        plan = undefined
        loading = undefined
        planKey = undefined
      }
      if (!actions.childElementCount) actions.remove()
      const issue = op.control?.state === 'failed' ? op.control.issue ?? op.issue : op.issue
      const guidanceText = isUnverified && issue && issue.code !== 'execution-failed' ? issue.guidance : undefined
      if (guidanceText && variant === 'card') card.append(el('p', { className: ui.note, 'data-task-extra': '', text: guidanceText }))
      if (isChecking && issue?.changedFiles?.length) card.append(el('details', { 'data-task-extra': '' }, el('summary', { text: `查看变化（${issue.changedFiles.length}）` }), ...issue.changedFiles.map(f => el('p', { text: f }))))

      if (hasDetail && expandedDetailOpId === op.id) {
        const rawText = [op.error, op.recoveryPath ? `备份路径：${op.recoveryPath}` : undefined].filter(Boolean).join('\n')
        const detailActions = el('div', { className: ui.actions },
          makeBtn('查看诊断', () => openOperationDiagnostics(controller, op.id, overlays.signal)),
          ...(abandonInDetail ? [abandon()] : []),
        )
        card.append(el('div', { 'data-technical-detail': '' },
          el('p', { className: ui.note, text: upgradeDetailTooltip(op) }),
          ...(guidanceText && variant === 'inline' ? [el('p', { className: ui.note, text: guidanceText })] : []),
          ...(rawText ? [el('pre', { text: rawText })] : []),
          detailActions,
        ))
      }
      if (op.control?.results?.some(i => i.state === 'failed')) card.append(foldNote('查看未结束的进程', op.control.results.filter(i => i.state === 'failed').map(i => `PID ${i.pid}：${i.error}`).join('；')))
      if (op.confirmation && op.control?.error) card.append(foldNote('查看历史核对结果', op.control.error, { 'data-control-history': '' }))
    }

    const reason = view.requestError?.message, action = prepareInstall ? '安装' : '升级'
    error.textContent = view.error ?? (view.pending ? (view.submitting ? `正在提交${action}请求。` : `${action}请求结果未确认，正在自动查询。`) : reason && /[a-z]{4}/i.test(reason) ? '升级未开始，请重新检查版本后再试。' : reason ?? '')
    const requestHistory = view.requestHistory.filter(i => !op || [op.installationEntry, op.resultEntry].includes(i.installationEntry))
    if (requestHistory.length) card.append(foldNote('查看此前请求', requestHistory.map(i => `${i.recordedAt} · ${i.installationEntry ?? '首次安装'} · ${i.version} · ${i.requestId} · ${i.message}${i.supersededBy ? ` · 后续任务 ${i.supersededBy}` : ''}`).join('\n'), { 'data-request-history': '' }))

    const recoveryActions = el('div', { className: ui.actions, 'data-task-extra': '' })
    if (view.pending) {
      card.prepend(
        el('h3', { 'data-task-title': '', 'data-task-extra': '', text: prepareInstall ? `安装 iCode ${view.pending.version}` : `升级 iCode 至 ${view.pending.version}` }),
        el('ol', { 'aria-label': '升级阶段' }, ...upgradeSteps(0).map(({ label }) => el('li', { 'data-step': 'pending', text: label }))),
      )
      recoveryActions.append(recoveryBtn('核对原请求', () => void controller.refresh()), recoveryBtn('重新发送原请求', () => void controller.sendPending()), recoveryBtn('结束未受理请求', () => void controller.retirePending()))
    } else if (controller.invalidRequest) recoveryActions.append(recoveryBtn('清除无效记录', () => void controller.discardInvalidRequest()))
    else if (view.error) recoveryActions.append(recoveryBtn(controller.syncing ? '重新读取版本' : '重新读取任务', () => void controller.refresh()))

    card.append(error, ...(recoveryActions.childElementCount ? [recoveryActions] : []))
    for (const node of card.querySelectorAll<HTMLButtonElement>('button'))
      node.disabled = view.submitting || Boolean((controller.syncing || view.error || view.pending) && !node.hasAttribute('data-task-recovery'))
    if (scrollTop) card.querySelector('[data-upgrade-session-list]')?.scrollTo(0, scrollTop)
  }
  const unsubscribe = controller.subscribe(render)
  return () => { disposed = true; unsubscribe(); overlays.abort(); card.remove(); style.remove() }
}
