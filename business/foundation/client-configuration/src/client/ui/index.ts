// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { Context } from '@deepseek-ai/cordis'
import { confirmAction, trackUiDrafts, ui, type ObservedUiMountContext } from '@icode-teams/plugin-sdk/ui'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { clientServiceOrigin, type ClientConfigurationState, type ClientRuntimeEnvironment } from '../../contract.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = '3'
export const contributions: SlotContribution[] = [{ id: 'client-configuration-settings', slot: 'settings', title: '本地客户端环境' }]

export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  container.innerHTML = `<div class="${ui.section}" style="display:grid;gap:14px"><form class="${ui.form}"><p class="${ui.note}" role="status" style="margin:0;font-size:var(--ui-font-size-caption)">正在读取配置…</p><div data-shared><label class="${ui.field}">服务地址<input name="serviceUrl" autocomplete="off" required></label></div><details data-advanced><summary>高级设置</summary><div style="display:grid;gap:10px;padding-top:8px"><label style="display:inline-flex;align-items:center;gap:8px;font-size:var(--ui-font-size-note)"><input name="separate" type="checkbox">分别配置控制服务和业务服务</label><div data-separate hidden><div class="${ui.stack}" style="justify-items:stretch"><label class="${ui.field}">控制服务地址<input name="serverUrl" autocomplete="off" required></label><label class="${ui.field}">业务服务地址<input name="businessUrl" autocomplete="off" required></label></div></div><p class="${ui.note}" style="margin:0">仅在两个服务分开部署时分别配置；关闭后统一使用控制服务地址。</p></div></details><p class="${ui.note}" style="margin:0;font-size:var(--ui-font-size-caption)">填写 HTTPS 源地址（本机开发允许 HTTP），保存后手动重启客户端。</p><div class="${ui.actions}"><button class="${ui.buttonPrimary}" type="submit">保存配置</button><button class="${ui.button}" type="button" data-reload>重新加载</button></div></form><dl data-runtime></dl></div>`
  const form = container.querySelector('form')!
  const status = container.querySelector<HTMLElement>('[role=status]')!
  const service = form.elements.namedItem('serviceUrl') as HTMLInputElement
  const separate = form.elements.namedItem('separate') as HTMLInputElement
  const control = form.elements.namedItem('serverUrl') as HTMLInputElement
  const business = form.elements.namedItem('businessUrl') as HTMLInputElement
  const advanced = form.querySelector<HTMLDetailsElement>('[data-advanced]')!
  const sharedFields = form.querySelector<HTMLElement>('[data-shared]')!
  const separateFields = form.querySelector<HTMLElement>('[data-separate]')!
  const submit = form.querySelector<HTMLButtonElement>('[type=submit]')!
  const reload = form.querySelector<HTMLButtonElement>('[data-reload]')!
  const drafts = trackUiDrafts(container, context, 'input')
  let state: ClientConfigurationState | undefined
  let runtime: ClientRuntimeEnvironment | undefined
  let busy = false
  const show = (text: string, failed = false) => { status.textContent = text; status.setAttribute('role', failed ? 'alert' : 'status') }
  const request = async (path: string, init: RequestInit = {}) => {
    const response = await context.observation.tracedFetch('ui.client-configuration.request', path, { ...init, signal: context.signal })
    const body = await response.json()
    context.signal.throwIfAborted()
    if (!response.ok) throw withDiagnosticId(new Error(body.error ?? `请求失败 (${response.status})`), response)
    return body
  }
  const call = async (input: unknown) => {
    const session = await request('/api/browser-session', { method: 'POST' }) as { csrfToken: string }
    const result = await request('/api/bundles/client-configuration/call', { method: 'POST', headers: { 'content-type': 'application/json', 'x-icode-csrf': session.csrfToken }, body: JSON.stringify(input) })
    return result.result as ClientConfigurationState
  }
  const renderFields = () => {
    const disabled = busy || !runtime?.editable
    sharedFields.hidden = separate.checked; separateFields.hidden = !separate.checked
    submit.disabled = disabled; reload.disabled = busy; separate.disabled = disabled
    service.disabled = disabled || separate.checked
    control.disabled = disabled || !separate.checked; business.disabled = disabled || !separate.checked
  }
  const setBusy = (value: boolean) => { busy = value; renderFields() }
  const renderRuntime = () => {
    const details = container.querySelector('[data-runtime]')!
    details.replaceChildren()
    for (const [name, value] of [['当前控制服务地址', runtime!.active.serverUrl], ['当前业务服务地址', runtime!.active.businessUrl], ['运行环境', runtime!.profile], ['本地端口', `Core ${runtime!.ports.core} · Daemon ${runtime!.ports.daemon} · 页面 ${runtime!.ports.gateway}`], ['安装目录', runtime!.installRoot ?? '开发预览'], ['数据目录', runtime!.dataDir ?? ''], ['设备身份', runtime!.deviceBound ? '已注册' : '待登录绑定']]) {
      const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = name; dd.textContent = value; details.append(dt, dd)
    }
  }
  const load = async () => {
    if (busy) return
    setBusy(true)
    try {
      runtime = await request('/api/client-environment') as ClientRuntimeEnvironment
      state = await call({ action: 'read' })
      const saved = state.saved ?? runtime.active
      service.value = saved.serverUrl; control.value = saved.serverUrl; business.value = saved.businessUrl
      separate.checked = saved.serverUrl !== saved.businessUrl; advanced.open = separate.checked
      drafts.discard(); renderRuntime()
      show(!runtime.editable ? '开发预览由启动器管理配置，本页只读。' : saved.serverUrl !== runtime.active.serverUrl || saved.businessUrl !== runtime.active.businessUrl ? '配置已保存，手动重启客户端后生效。' : '当前配置已生效。')
    } catch (error) { if (!context.signal.aborted) show(failureMessage(error), true) }
    finally { if (!context.signal.aborted) setBusy(false) }
  }
  form.addEventListener('submit', event => {
    event.preventDefault()
    if (busy || !state || !runtime?.editable) return
    void (async () => {
      try {
        const values = separate.checked
          ? { serverUrl: clientServiceOrigin(control.value), businessUrl: clientServiceOrigin(business.value) }
          : { serverUrl: clientServiceOrigin(service.value), businessUrl: clientServiceOrigin(service.value) }
        if (!await confirmAction({ title: '保存客户端环境配置', message: '请先退出当前账号。保存不会改变当前连接，手动重启后生效。切换控制服务时将重新绑定设备，保留组件与业务数据。', confirmText: '保存配置' })) return
        context.signal.throwIfAborted()
        const acknowledge = drafts.capture()
        setBusy(true)
        state = await call({ action: 'save', ...values, revision: state!.revision })
        acknowledge()
        show('配置已保存，手动重启客户端后生效。')
      } catch (error) { if (!context.signal.aborted) show(failureMessage(error), true) }
      finally { if (!context.signal.aborted) setBusy(false) }
    })()
  }, { signal: context.signal })
  separate.addEventListener('change', () => {
    if (separate.checked) { control.value = service.value; business.value = service.value }
    else service.value = control.value
    renderFields()
  }, { signal: context.signal })
  reload.addEventListener('click', () => void load(), { signal: context.signal })
  void load()
  return () => container.replaceChildren()
}
export default function clientConfigurationUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}
