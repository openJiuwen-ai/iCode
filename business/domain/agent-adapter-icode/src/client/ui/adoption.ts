// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { showRemoteDiagnostics } from '@icode-teams/internal-agent-adapter-ui'
import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { createFeedback } from '@icode-teams/internal-agent-adapter-ui'
import { ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import { confirmAttachment, readAttachments, isAttached, type AttachmentState } from '@icode-teams/internal-agent-adapter-ui'
import type { AgentUiAdapterContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { upgradeBlocked, upgradeRunning, type ChrysRuntimeStatus } from '../../shared/chrys.js'
import { mount as mountLifecycle } from './lifecycle.js'
import { mountExistingInstallations, isIcodeInstanceAttached } from './adoption-existing.js'
import { adoptionStyle } from './adoption-style.js'
import type { UpgradeController, UpgradeRequest } from './upgrade-controller.js'

let adoptionSequence = 0

export function mountIcodeAdoption(container: HTMLElement, context: AgentUiAdapterContext, child: ObservedUiMountContext, updated: () => void, onStatus: (status: ChrysRuntimeStatus | undefined) => void, initial: 'existing' | 'install' = 'existing', upgrade?: UpgradeController) {
  const abort = new AbortController()
  child.signal.addEventListener('abort', () => abort.abort(), { once: true })
  container.dataset.icodeAdoption = ''
  container.innerHTML = '<nav data-adoption-nav role="tablist" aria-label="添加方式"><button type="button" role="tab" data-adoption-mode="existing" aria-selected="true">接入已有</button><button type="button" role="tab" data-adoption-mode="install" aria-selected="false">安装</button></nav><div data-adoption-scroll><p data-adoption-status role="status" aria-live="polite"></p><section data-adoption-existing></section><section data-adoption-install hidden><div data-install-gate></div><div data-install-guide></div></section></div><div data-adoption-footer><button type="button" data-adoption-cancel>取消</button><button type="button" data-adoption-submit>接入 Teams</button><span data-install-actions hidden></span></div>'
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!
  const status = get('[data-adoption-status]'), primary = get<HTMLButtonElement>('[data-adoption-submit]'), actions = get('[data-install-actions]')
  const showStatus = createFeedback(message => { status.textContent = message }, abort.signal)
  const cancel = get<HTMLButtonElement>('[data-adoption-cancel]')
  primary.className = ui.buttonPrimary; cancel.className = ui.button
  let mode = initial, runtime: ChrysRuntimeStatus | undefined, attachments: AttachmentState | undefined
  let loading = false, busy = false, uncertain = false, completed = false, disposed = false, readGeneration = 0
  let disposeInstallation: (() => void) | undefined, installationBusy = false, mountingInstallation = false
  let installationRequest: UpgradeRequest | undefined
  const alive = () => !disposed && !abort.signal.aborted
  const dirty = new Map<string, boolean>()
  const scopedChild = (key: string): ObservedUiMountContext => ({ ...child, setDirty(value) { dirty.set(key, value); child.setDirty([...dirty.values()].some(Boolean)) } })
  const existing = mountExistingInstallations(get('[data-adoption-existing]'), context, scopedChild('existing'), () => { completed = false; draw() })
  const diagnostic = container.ownerDocument.createElement('div')
  if (context.refreshEnvironment) get('[data-adoption-existing]').append(diagnostic)
  const style = document.createElement('style'); style.textContent = adoptionStyle; container.append(style)
  const tabs = [...container.querySelectorAll<HTMLButtonElement>('[data-adoption-mode]')]
  const formId = 'icode-adoption-' + ++adoptionSequence
  for (const tab of tabs) {
    tab.className = ui.button
    tab.id = formId + '-' + tab.dataset.adoptionMode
    const panel = get(tab.dataset.adoptionMode === 'existing' ? '[data-adoption-existing]' : '[data-adoption-install]')
    panel.id = tab.id + '-panel'; panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id); tab.setAttribute('aria-controls', panel.id)
    tab.addEventListener('click', () => { if (!busy && !installationBusy) { if (completed) showStatus(''); completed = false; mode = tab.dataset.adoptionMode as typeof mode; draw() } }, { signal: abort.signal })
  }
  const installationStatus = (value: ChrysRuntimeStatus | undefined) => {
    if (!alive()) return
    runtime = value; onStatus(value)
    queueMicrotask(() => { if (alive()) draw() })
  }
  const finishAttachment = async (current: ChrysRuntimeStatus) => {
    const operation = current.operation, request = installationRequest
    if (!request || !operation || operation.requestId !== request.requestId || operation.retryOf !== request.retryOf
      || operation.toVersion !== request.version || operation.recoveryOf || operation.abandonedAt
      || operation.result !== 'completed' || operation.cleanupComplete === false || !alive()) return
    installationRequest = undefined
    busy = true
    try {
      const entry = operation.resultEntry ?? operation.installationEntry ?? current.discovery?.selected ?? current.discovery?.installations[0]?.entry
      const installed = entry ? current.discovery?.installations.find(item => item.entry === entry) : undefined
      if (!entry || !installed || upgrade?.taskFor(entry)?.operation?.id !== operation.id || current.discovery?.state === 'failed' || installed.version !== request.version) {
        mode = 'existing'
        showStatus('无法确认哪一份 iCode 是本次安装的，请核对版本和位置后再接入。')
        return
      }
      await context.call({ action: 'attachment.add', id: entry })
      const attached = await readAttachments(context)
      if (!alive()) return
      if (!isAttached(attached, entry)) throw new Error('iCode 接入结果回读不一致')
      runtime = current; completed = true; attachments = attached; showStatus('已安装并接入：' + entry); updated()
    } catch (error) {
      if (alive()) {
        mode = 'existing'
        uncertain = true
        showStatus(failureMessage(error, 'iCode 已安装，暂时无法确认接入结果。请重新检查。'))
      }
    } finally { busy = false; if (alive()) draw() }
  }
  const ensureInstallation = () => {
    if (disposeInstallation || mountingInstallation) return
    mountingInstallation = true
    disposeInstallation = mountLifecycle(get('[data-install-guide]'), scopedChild('install'), installationStatus, {
      view: 'install', refreshEnvironment: context.refreshEnvironment, request: context.call, actions, formId, upgrade,
      onBusyChange(value) { installationBusy = value; if (alive()) draw() },
      async prepareInstall(request) {
        let latest: ChrysRuntimeStatus
        try {
          const result = await context.call<{ status: ChrysRuntimeStatus }>({ action: 'status', fresh: true })
          latest = result.status
        } catch (error) {
          uncertain = true
          showStatus(failureMessage(error, '暂时无法检查本机安装，请重新检查。'))
          return false
        }
        if (!alive()) return false
        uncertain = !latest.discovery || latest.discovery.state === 'failed'
        if (uncertain || latest.installed || latest.discovery?.installations.length) {
          installationStatus(latest)
          upgrade?.setRuntime(latest)
          showStatus(uncertain ? '暂时无法检查本机安装，请重新检查。' : '')
          return false
        }
        installationRequest = request
        return true
      },
    })
    mountingInstallation = false
  }
  function draw() {
    if (!alive()) return
    const blocked = loading || busy || uncertain || !runtime || runtime.discovery?.state === 'failed' || upgradeRunning(runtime?.operation)
    for (const tab of tabs) { tab.setAttribute('aria-selected', String(tab.dataset.adoptionMode === mode)); tab.disabled = loading || busy || installationBusy }
    get('[data-adoption-existing]').hidden = mode !== 'existing'; get('[data-adoption-install]').hidden = mode !== 'install'
    cancel.hidden = completed && mode === 'install'
    cancel.disabled = busy
    cancel.textContent = installationBusy ? '关闭窗口' : '取消'
    if (runtime && attachments) existing.update(runtime, attachments, blocked)
    const hasInstallation = Boolean(runtime?.installed || runtime?.discovery?.installations.length)
    const failed = !runtime || runtime.discovery?.state === 'failed' || uncertain
    get('[data-install-gate]').replaceChildren()
    const installAllowed = !failed && (!hasInstallation || Boolean(disposeInstallation && upgradeBlocked(runtime?.operation)))
    get('[data-install-guide]').hidden = !installAllowed || completed
    actions.hidden = mode !== 'install' || !installAllowed || completed
    if (mode === 'install' && installAllowed && !completed) ensureInstallation()
    primary.hidden = mode === 'install' && installAllowed && !completed
    if (busy && mode === 'install') { primary.textContent = '正在接入 Teams…'; primary.disabled = true; return }
    if (completed) { primary.textContent = '完成'; primary.disabled = busy; return }
    if (failed) { primary.textContent = '重新检查'; primary.disabled = loading || busy; return }
    if (mode === 'install' && hasInstallation) {
      const heading = document.createElement('h3'); heading.textContent = '本机已有 iCode'
      const installations = runtime?.discovery?.installations ?? []
      const available = installations.some(item => attachments && !item.error && !isIcodeInstanceAttached(attachments, item.entry, installations.length, runtime?.discovery?.selected, runtime?.discovery?.missingSelected))
      const note = document.createElement('p'); note.textContent = available ? '可直接接入 Teams，无需重新安装。' : '升级请在实例管理中操作'
      get('[data-install-gate]').append(heading, note)
      primary.textContent = available ? '接入已有安装' : '查看已有安装'; primary.disabled = loading || busy
    } else {
      primary.textContent = !existing.target() && !hasInstallation && !upgradeRunning(runtime?.operation) ? '前往安装' : '接入 Teams'
      primary.disabled = blocked || existing.isInspecting() || primary.textContent === '接入 Teams' && !existing.target()
    }
  }
  async function refresh(force = false) {
    if (loading || busy) return
    const generation = ++readGeneration
    loading = true; completed = false; showStatus('正在检查本机安装…'); draw()
    try {
      diagnostic.replaceChildren()
      const environment = force ? await context.refreshEnvironment?.() : context.remoteProbe?.()
      if (!alive() || generation !== readGeneration) return
      const [value, attached] = await Promise.all([context.call<{ status: ChrysRuntimeStatus }>({ action: 'status', ...(force ? { fresh: true } : {}) }), readAttachments(context)])
      if (!alive() || generation !== readGeneration) return
      if (!value.status.discovery) throw new Error('未取得本机安装探测结果')
      runtime = value.status; attachments = attached; uncertain = false; onStatus(runtime)
      if (environment && environment.state !== 'ready' && !runtime.installed && value.status.discovery.state !== 'failed' && !value.status.discovery.installations.length) {
        showStatus('远端环境未完整读取，请重新查找或检查指定路径。')
        showRemoteDiagnostics(diagnostic, environment)
      } else showStatus(runtime.discovery?.state === 'failed' ? '本机探测失败：' + runtime.discovery.error : upgradeRunning(runtime?.operation) ? '正在安装 iCode，请完成后再接入其他实例。' : '')
    } catch (error) {
      if (alive() && generation === readGeneration) { uncertain = true; runtime = undefined; onStatus(undefined); showStatus('本机状态读取失败：' + (failureMessage(error))) }
    } finally { if (alive() && generation === readGeneration) { loading = false; draw() } }
  }
  primary.addEventListener('click', () => void (async () => {
    if (primary.disabled || busy || loading) return
    if (completed) { container.closest('dialog')?.close(); return }
    if (!runtime || uncertain || runtime.discovery?.state === 'failed') {
      await refresh(!disposeInstallation || mode !== 'install')
      if (disposeInstallation && mode === 'install') get<HTMLButtonElement>('[data-install-guide] [data-refresh]').click()
      return
    }
    if (mode === 'install' || primary.textContent === '前往安装') { mode = mode === 'existing' ? 'install' : 'existing'; draw(); return }
    const target = existing.target()
    if (!target) return
    const alreadyDiscovered = Boolean(runtime.discovery?.installations.some(item => item.entry === target.entry))
    busy = true; draw()
    try {
      if (!await confirmAttachment(container, { title: '接入 iCode 到 Teams', message: target.entry, detail: '保留原生安装、配置和正在运行的进程。', confirmText: '确认接入' }, alive) || !alive()) return
      let result: ChrysRuntimeStatus
      if (alreadyDiscovered) {
        await context.call({ action: 'attachment.add', id: target.entry })
        result = (await context.call<{ status: ChrysRuntimeStatus }>({ action: 'status' })).status
      } else {
        const located = await context.call<{ status: ChrysRuntimeStatus }>({ action: 'locate', entry: target.entry })
        await context.call({ action: 'attachment.add', id: target.entry })
        result = located.status
      }
      if (!result.discovery?.installations.some(item => item.entry === target.entry)) throw new Error('接入回读与所选 iCode 不一致')
      const attached = await readAttachments(context)
      if (!isIcodeInstanceAttached(attached, target.entry, result.discovery.installations.length, result.discovery.selected, result.discovery.missingSelected)) throw new Error('未取得已接入的状态，请重新检查')
      if (!alive()) return
      runtime = result; attachments = attached; completed = true; existing.saved(); onStatus(result); updated()
      showStatus('已接入：' + target.entry, 'transient')
    } catch (error) {
      if (alive()) { uncertain = true; showStatus('接入结果需要核对：' + (failureMessage(error)) + '；请重新检查后再操作') }
    } finally { if (alive()) { busy = false; draw() } }
  })(), { signal: abort.signal })
  cancel.addEventListener('click', () => { if (!busy) container.closest('dialog')?.close() }, { signal: abort.signal })
  if (context.refreshEnvironment) {
    const retry = document.createElement('button')
    retry.type = 'button'; retry.textContent = '重新查找'; retry.className = ui.button
    retry.onclick = () => void refresh(true)
    get('[data-adoption-existing]').prepend(retry)
  }
  get('[data-adoption-existing]').addEventListener('attachment-refresh', () => void refresh(), { signal: abort.signal })
  get('[data-adoption-existing]').dataset.attachmentChoices = 'true'
  const unsubscribeUpgrade = upgrade?.subscribe((view, refreshed) => {
    const operation = view.snapshot?.operation
    if (view.runtime) runtime = { ...view.runtime, ...(operation ? { operation } : {}) }
    if (view.requestError?.outcome === 'rejected' && view.requestError.requestId === installationRequest?.requestId) installationRequest = undefined
    if (refreshed && refreshed.operation?.id === operation?.id) void finishAttachment(refreshed)
    queueMicrotask(() => { if (alive()) draw() })
  })
  void refresh()
  return () => { disposed = true; abort.abort(); unsubscribeUpgrade?.(); existing.dispose(); disposeInstallation?.(); child.setDirty(false); container.replaceChildren(); delete container.dataset.icodeAdoption }
}
