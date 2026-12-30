// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ui } from '../../../../../framework/client/ui/src/contracts/ui.js'
import { writeClipboardText } from '../../../../../framework/client/ui/src/contracts/context-menu.js'
import { uiIconSvg } from '../../../../../framework/client/ui/src/contracts/ui-icons.js'
import { failureMessage } from '../../../../../framework/client/ui/src/contracts/browser-observation.js'
import type { AgentUiAdapterContext, RemoteProbeInfo } from './contract.js'

export function probeMessage(info: RemoteProbeInfo) {
  if (info.pinned) return 'Agent 正在使用中，请结束当前任务后重新查找。'
  const retry = info.manual ? '请重新查找，或手动指定安装路径。' : '请检查安装路径后重新查找。'
  if (info.issue && info.issue !== '未找到可执行文件。') return info.issue
  if (info.state === 'unsupported') return '无法自动读取当前 Shell 的环境。' + retry
  if (info.state === 'failed') return '未能读取完整的远端环境。' + retry
  return '未找到该程序。' + retry
}

export function showRemoteDiagnostics(host: HTMLElement, info: RemoteProbeInfo) {
  const doc = host.ownerDocument
  const details = doc.createElement('details')
  const summary = doc.createElement('summary')
  summary.textContent = '查看诊断'
  const reason = info.failure === 'timeout' ? 'Shell 初始化超时'
    : info.failure === 'invalid' ? 'Shell 返回的环境无效'
    : info.state === 'failed' ? 'Shell 初始化失败'
    : info.state === 'unsupported' ? '当前 Shell 不支持自动读取' : '已读取'
  const report = ['Linux SSH', info.shell, reason, info.issue, info.pinned ? '会话使用原环境' : undefined].filter(Boolean).join(' · ')
  const description = doc.createElement('p')
  description.textContent = report
  details.append(summary, description)
  if (info.directories?.length) {
    const paths = doc.createElement('details')
    const label = doc.createElement('summary')
    label.textContent = '已搜索目录'
    const value = doc.createElement('pre')
    value.textContent = info.directories.join('\n')
    paths.append(label, value)
    details.append(paths)
  }
  const tip = doc.createElement('p')
  tip.textContent = info.state === 'failed' ? '检查 Shell 启动配置后重新查找。' : '核对安装位置和运行依赖后重新查找。'
  const copy = doc.createElement('button')
  copy.type = 'button'; copy.className = ui.button; copy.textContent = '复制诊断信息'
  copy.onclick = async () => {
    try { await writeClipboardText(report); copy.textContent = '已复制' }
    catch { copy.textContent = '复制失败，请手动选择诊断信息' }
  }
  details.append(tip, copy)
  host.replaceChildren(details)
  return details
}

export function manualEntry(host: HTMLElement, context: AgentUiAdapterContext, confirm: (entry: string) => Promise<boolean>,
  reload: () => void, alive: () => boolean, selected?: string) {
  const doc = host.ownerDocument
  const panel = doc.createElement('details')
  const summary = doc.createElement('summary')
  summary.textContent = selected ? '管理指定路径' : '手动指定路径'
  const path = doc.createElement('input')
  path.setAttribute('aria-label', 'Linux 程序路径')
  path.placeholder = '输入远端程序的绝对路径'
  path.value = selected ?? ''
  const row = doc.createElement('div')
  row.className = ui.actions
  const feedback = doc.createElement('p')
  feedback.setAttribute('role', 'status')
  const live = () => alive() && panel.isConnected
  let busy = false
  let checked: { entry: string; proof: string; version: string } | undefined
  function action(label: string, task: () => Promise<void>) {
    const button = doc.createElement('button')
    button.className = ui.button
    button.type = 'button'
    button.textContent = label
    button.onclick = async () => {
      if (!live() || busy) return
      busy = true; button.disabled = true; path.disabled = true
      try { await task() }
      catch (error) { if (live()) feedback.textContent = failureMessage(error) }
      finally { busy = false; button.disabled = false; path.disabled = false }
    }
    return button
  }
  const select = action('接入 Teams', async () => {
    if (!checked || checked.entry !== path.value.trim() || !await confirm(checked.entry) || !live()) return
    await context.call({ action: 'entry.select', entry: checked.entry, proof: checked.proof })
    if (live()) reload()
  })
  select.className = ui.buttonPrimary
  const clear = () => { checked = undefined; select.hidden = true; feedback.textContent = '' }
  clear()
  path.oninput = clear
  const check = action('检查路径', async () => {
    clear()
    const entry = path.value.trim()
    if (!entry.startsWith('/')) throw new Error('请输入 Linux 绝对路径')
    await context.refreshEnvironment!()
    if (!live()) return
    const result = await context.call<NonNullable<typeof checked>>({ action: 'entry.inspect', entry })
    if (!live()) return
    checked = result
    feedback.textContent = '检查通过 · ' + result.version
    select.hidden = false
  })
  const browse = context.pathPicker ? action('', async () => {
    const picked = await context.pathPicker!.pick({
      mode: 'file',
      title: '选择远端程序',
      initialPath: path.value.trim() || undefined,
    })
    if (!live() || picked.cancelled || !picked.path) return
    path.value = picked.path
    clear()
    path.disabled = false
    path.focus()
  }) : undefined
  if (browse) {
    browse.className = `${ui.button} ui-path-browse-btn`
    browse.innerHTML = uiIconSvg('folder-open', 15)
    browse.setAttribute('aria-label', '选择远端程序')
    browse.title = '选择远端程序'
    const group = doc.createElement('span')
    group.className = 'ui-path-input-group'
    group.style.flex = '1 1 240px'
    group.append(path, browse)
    row.append(group, check, select)
  } else {
    row.append(path, check, select)
  }
  if (selected) row.append(action('恢复自动查找', async () => {
    const status = await context.call<{ selected?: string; revision: string }>({ action: 'entry.status' })
    if (status.selected !== selected) throw new Error('已选路径发生变化，请重新查找')
    if (!live() || !await confirm('恢复自动查找') || !live()) return
    await context.call({ action: 'entry.reset', revision: status.revision })
    if (live()) reload()
  }))
  panel.append(summary, row, feedback)
  host.prepend(panel)
}
