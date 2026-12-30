// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage, withDiagnosticId } from '@icode-teams/plugin-sdk/ui/observation'
import type { Context } from '@deepseek-ai/cordis'
import type { SlotContribution } from '@icode-teams/plugin-sdk/ui'
import { UI_REGION_API_VERSION, confirmAction, prefersReducedMotion, reactRootIdentifierPrefix, ui, type ObservedUiMountContext, type UiAppearance } from '@icode-teams/plugin-sdk/ui'
import type { NativeHookEditorView, NativeHookTarget, NativeHookTargetView, OrphanHookEntry, OrphanHookRemoveResult } from '../../contract.js'
import { mountHookEntries } from '@icode-teams/plugin-sdk/ui/agent'
import { hookButton } from './dom.js'
import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import { ConfigProvider, Select, theme } from 'antd'
import { createRoot } from 'react-dom/client'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export const uiApi = UI_REGION_API_VERSION
export const contributions: SlotContribution[] = [{ id: 'hook-management-settings', slot: 'settings', title: 'Hook 诊断' }]
export default function hookManagementUi(_ctx: Context, config: { register(value: SlotContribution): () => void }) {
  return contributions.map(config.register)
}

const location = (target: NativeHookTarget) => target.tool === 'git' ? target.repo : target.configRoot
const targetId = (view: NativeHookTargetView) => JSON.stringify([view.target, view.key])
const targetLabel = (view: NativeHookTargetView) => [view.label, view.key, location(view.target)].filter(Boolean).join(' · ')
const samePath = (left: string, right: string) => {
  const norm = (value: string) => value.replace(/[\\/]+$/, '')
  const a = norm(left), b = norm(right)
  return /^[A-Za-z]:/.test(a) || /^[A-Za-z]:/.test(b) ? a.toLowerCase() === b.toLowerCase() : a === b
}
type HookRegistrationRow = { nativeId: string; owner: string; featureId?: string; state: string; conflict?: string; target: NativeHookTarget }
const configuredCountOf = (view: NativeHookTargetView, registrations: readonly HookRegistrationRow[]): number => registrations.filter(entry => {
  if (entry.target.tool !== view.target.tool) return false
  if (entry.target.tool === 'git' && view.target.tool === 'git') {
    const viewKind = view.target.kind ?? view.key
    return samePath(entry.target.repo, view.target.repo) && entry.target.kind === viewKind
  }
  if (entry.target.tool !== 'git' && view.target.tool !== 'git') {
    return samePath(entry.target.configRoot, view.target.configRoot)
  }
  return false
}).length

function HookTargetPicker({
  targets, registrations, refreshNonce, signal, selectTarget, appearance, container,
}: {
  targets: NativeHookTargetView[]
  registrations: readonly HookRegistrationRow[]
  refreshNonce: number
  signal: AbortSignal
  selectTarget(view: NativeHookTargetView): Promise<boolean>
  appearance: UiAppearance
  container: HTMLElement
}) {
  const [mode, setMode] = useState(appearance.mode)
  useEffect(() => appearance.subscribe(() => setMode(appearance.mode())), [appearance])
  const css = getComputedStyle(container)
  const token = (name: string) => css.getPropertyValue(`--ui-color-${name}`).trim() || undefined
  const [selected, setSelected] = useState<string>()
  const [pending, setPending] = useState(false)
  const lastRefreshRef = useRef(refreshNonce)
  const choose = useCallback(async (view: NativeHookTargetView) => {
    setPending(true)
    const read = await selectTarget(view)
    if (!signal.aborted) {
      if (read) setSelected(targetId(view))
      setPending(false)
    }
  }, [selectTarget, signal])
  const groups = new Map<string, { label: string; configuredCount: number; items: Array<{ view: NativeHookTargetView; count: number; value: string; label: string; title: string }> }>()
  for (const view of targets) {
    const key = JSON.stringify([view.target.tool, location(view.target)])
    if (!groups.has(key)) groups.set(key, { label: `${view.label} · ${location(view.target)}`, configuredCount: 0, items: [] })
    const count = configuredCountOf(view, registrations)
    const group = groups.get(key)!
    group.configuredCount += count
    group.items.push({
      view,
      count,
      value: targetId(view),
      label: count > 0 ? `${view.label} · ${view.key}（已配置 · ${count} 项）` : `${view.label} · ${view.key}`,
      title: count > 0 ? `${targetLabel(view)}（已配置 · ${count} 项）` : targetLabel(view),
    })
  }
  const orderedGroups = [...groups.values()]
    .map(group => {
      const configured = group.items.filter(item => item.count > 0)
      const unconfigured = group.items.filter(item => item.count === 0)
      return {
        label: group.configuredCount > 0 ? `${group.label}（已配置 ${configured.length} 个事件）` : group.label,
        hasConfigured: configured.length > 0,
        options: [...configured, ...unconfigured].map(({ value, label, title }) => ({ value, label, title })),
        firstView: configured[0]?.view ?? unconfigured[0]?.view,
      }
    })
    .sort((left, right) => Number(right.hasConfigured) - Number(left.hasConfigured))
  const defaultTarget = orderedGroups[0]?.firstView ?? targets[0]
  const currentView = targets.find(item => targetId(item) === selected)
  useEffect(() => {
    if (!currentView && defaultTarget) {
      lastRefreshRef.current = refreshNonce
      void choose(defaultTarget)
      return
    }
    if (currentView && refreshNonce !== lastRefreshRef.current) {
      lastRefreshRef.current = refreshNonce
      void choose(currentView)
    }
  }, [choose, currentView, defaultTarget, refreshNonce])
  return createElement(ConfigProvider, { theme: {
    algorithm: mode === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: token('primary'), colorBgContainer: token('surface'), colorBgElevated: token('elevated'),
      colorText: token('text'), colorTextSecondary: token('text-secondary'), colorBorder: token('border'), colorSplit: token('divider'),
      ...(prefersReducedMotion() ? { motion: false } : {}),
    },
  } }, createElement(Select<string>, {
    'aria-label': 'Hook 目标', style: { width: '100%', minWidth: 0 },
    showSearch: true, optionFilterProp: 'title',
    value: currentView ? selected : undefined, loading: pending, disabled: pending, options: orderedGroups.map(({ label, options }) => ({ label, options })),
    labelRender: () => {
      const view = targets.find(item => targetId(item) === selected)
      if (!view) return '正在读取 Hook 目标…'
      const count = configuredCountOf(view, registrations)
      return count > 0 ? `${targetLabel(view)} · 已配置 ${count} 项` : targetLabel(view)
    },
    onChange: (value: string) => { const view = targets.find(item => targetId(item) === value); if (view) void choose(view) },
  }))
}

export function mount(container: HTMLElement, context: ObservedUiMountContext) {
  const abort = new AbortController()
  context.signal.addEventListener('abort', () => abort.abort(), { once: true })
  container.classList.add(ui.section, ui.stack)
  container.style.justifyItems = 'stretch'
  const head = document.createElement('div'); head.className = ui.panelHead
  const note = document.createElement('p'); note.className = ui.note; note.style.margin = '0'; note.textContent = '检查共享 Hook 配置状态、原生投影及运行期执行记录。'
  const status = document.createElement('p'); status.className = ui.note; status.style.margin = '0'; status.setAttribute('role', 'status')
  const targetRow = document.createElement('div'); targetRow.style.minWidth = '0'; targetRow.dataset.hookTargets = ''
  let disposeTargets: (() => void) | undefined
  let renderPicker: (() => void) | undefined
  let latestRegistrations: HookRegistrationRow[] = []
  let latestTargets: NativeHookTargetView[] = []
  let latestOrphans: OrphanHookEntry[] = []
  let refreshNonce = 0
  let refreshing = false
  let cleaningOrphan = false
  const registrations = document.createElement('div'); registrations.dataset.hookRegistrations = ''; registrations.style.padding = '10px 14px'; registrations.style.borderRadius = 'var(--ui-radius)'; registrations.style.background = 'var(--ui-color-surface-sunken)'; registrations.style.fontSize = 'var(--ui-font-size-note)'
  const orphans = document.createElement('div'); orphans.dataset.hookOrphans = ''; orphans.hidden = true; orphans.style.padding = '10px 14px'; orphans.style.borderRadius = 'var(--ui-radius)'; orphans.style.background = 'var(--ui-color-warning-soft)'; orphans.style.border = '1px solid var(--ui-color-warning)'; orphans.style.fontSize = 'var(--ui-font-size-note)'; orphans.style.display = 'flex'; orphans.style.flexDirection = 'column'; orphans.style.gap = 'var(--ui-space-2)'
  const executions = document.createElement('div'); executions.dataset.hookExecutions = ''; executions.style.padding = '10px 14px'; executions.style.borderRadius = 'var(--ui-radius)'; executions.style.background = 'var(--ui-color-surface-sunken)'; executions.style.fontSize = 'var(--ui-font-size-note)'
  const body = document.createElement('div')
  const fail = (error: unknown) => { status.textContent = `检查未完成：${failureMessage(error)}`; status.classList.add('error') }
  const call = async <T>(input: Record<string, unknown>): Promise<T> => context.observation.observeBrowserOperation('hook.manager.request', { action: String(input.action) }, async operation => {
    const { response, value } = await context.observation.tracedJson<{ result: T; error?: string }>('hook.manager.http', '/api/bundles/hook-management/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]) })
    operation.event('hook.manager.response', { action: String(input.action), status: response.status }, response.ok ? undefined : value.error ?? `Hook 请求失败 (${response.status})`)
    if (!response.ok) throw withDiagnosticId(new Error(value.error ?? `Hook 请求失败 (${response.status})`), response)
    return value.result
  })

  const selectTarget = async (view: NativeHookTargetView) => {
    try {
      const file = await call<NativeHookEditorView>({ action: 'hook.native.read', target: view.target, key: view.key })
      if (abort.signal.aborted) return false
      mountHookEntries(body, {
        entries: file.entries.map(entry => ({ ...entry, readOnly: true })),
        signal: abort.signal,
        note: `${[targetLabel(view), file.diagnostics.join(' '), '托管条目由所属业务恢复'].filter(Boolean).join('；')}。`,
      })
      return true
    } catch (error) { if (!abort.signal.aborted) fail(error); return false }
  }

  const removeOrphan = async (item: OrphanHookEntry) => {
    if (cleaningOrphan || refreshing || abort.signal.aborted) return
    const agreed = await confirmAction({
      title: '清理孤儿条目',
      message: `将从 ${item.source} 移除未入账孤儿条目 ${item.nativeId}。`,
      detail: '清理前会自动备份原配置文件；已入账托管条目与非 teams.* 用户自定义 Hook 不会被修改。',
      confirmText: '确认清理',
      cancelText: '取消',
      danger: true,
      signal: abort.signal,
    })
    if (!agreed || abort.signal.aborted) return
    cleaningOrphan = true
    recheckButton.disabled = true
    renderOrphans()
    try {
      const removed = await call<OrphanHookRemoveResult>({
        action: 'hook.orphan.remove',
        target: item.target,
        key: item.key,
        nativeId: item.nativeId,
        expectedRevision: item.revision,
      })
      if (abort.signal.aborted) return
      await refreshAll(true, `已清理孤儿条目 ${removed.removed}（已备份原配置）`)
    } catch (error) {
      if (!abort.signal.aborted) fail(error)
    } finally {
      cleaningOrphan = false
      if (!abort.signal.aborted) {
        recheckButton.disabled = refreshing
        renderOrphans()
      }
    }
  }

  const renderOrphans = () => {
    if (!latestOrphans.length) {
      orphans.hidden = true
      orphans.style.display = 'none'
      orphans.replaceChildren()
      return
    }
    orphans.hidden = false
    orphans.style.display = 'flex'
    const heading = document.createElement('strong')
    heading.textContent = `未入账孤儿条目（${latestOrphans.length}）`
    const rows = latestOrphans.map(item => {
      const row = document.createElement('div')
      row.style.display = 'flex'
      row.style.flexWrap = 'wrap'
      row.style.alignItems = 'center'
      row.style.justifyContent = 'space-between'
      row.style.gap = 'var(--ui-space-2)'
      const info = document.createElement('span')
      info.style.overflowWrap = 'anywhere'
      info.textContent = `${item.nativeId} · ${item.source}${item.event ? ` · ${item.event}` : ''}`
      const action = hookButton(document, abort.signal, '清理孤儿条目', () => { void removeOrphan(item) })
      action.className = ui.buttonDanger
      action.disabled = !item.writable || refreshing || cleaningOrphan
      row.append(info, action)
      return row
    })
    orphans.replaceChildren(heading, ...rows)
  }

  const mountOrUpdateTargets = (targets: NativeHookTargetView[]) => {
    latestTargets = targets
    if (!targets.length) {
      disposeTargets?.()
      body.replaceChildren()
      targetRow.textContent = '没有可用的 Hook 目标'
      return
    }
    if (!context.appearance) throw new Error('宿主未提供 UI 主题能力')
    if (!renderPicker) {
      targetRow.replaceChildren()
      const host = document.createElement('div'); host.style.display = 'contents'; targetRow.append(host)
      const root = createRoot(host, { identifierPrefix: reactRootIdentifierPrefix(), onUncaughtError: error => {
        if (!abort.signal.aborted) { fail(error); context.reportError(error) }
      } })
      let disposed = false
      const dispose = () => {
        if (disposed) return
        disposed = true; renderPicker = undefined; abort.signal.removeEventListener('abort', dispose); root.unmount(); host.remove()
      }
      disposeTargets = dispose
      abort.signal.addEventListener('abort', dispose, { once: true })
      renderPicker = () => {
        if (disposed || abort.signal.aborted) return
        root.render(createElement(HookTargetPicker, {
          targets: latestTargets,
          registrations: latestRegistrations,
          refreshNonce,
          signal: abort.signal,
          selectTarget,
          appearance: context.appearance!,
          container: targetRow,
        }))
      }
    }
    renderPicker()
  }

  const refreshAll = async (bumpTargetRead = false, summaryOverride?: string) => {
    if (refreshing || abort.signal.aborted) return
    refreshing = true
    recheckButton.disabled = true
    status.classList.remove('error')
    status.textContent = '正在检查 Hook 配置并加载目标…'
    if (!renderPicker) {
      targetRow.textContent = '正在加载 Hook 目标…'
    }
    try {
      const result = await call<{
        registrations: HookRegistrationRow[]
        orphans?: OrphanHookEntry[]
        orphanScanErrors?: Array<{ tool?: string; message: string }>
      }>({ action: 'hooks.check' })
      if (abort.signal.aborted) return
      latestRegistrations = result.registrations
      latestOrphans = result.orphans ?? []
      registrations.replaceChildren()
      for (const entry of result.registrations) {
        const row = document.createElement('p')
        row.textContent = `${entry.owner} / ${entry.featureId ?? entry.nativeId} · ${entry.target.tool} · ${entry.state}${entry.conflict ? ` · ${entry.conflict}` : ''}`
        registrations.append(row)
      }
      if (!result.registrations.length) registrations.textContent = '暂无业务托管配置'
      renderOrphans()

      const runtime = await call<{ executions: Array<{ id: string; owner: string; featureId?: string; event: string; state: string }> }>({ action: 'hooks.executions' })
      if (abort.signal.aborted) return
      executions.replaceChildren()
      for (const task of runtime.executions) {
        const row = document.createElement('p')
        row.textContent = `${task.owner} / ${task.featureId ?? task.event} · ${task.state}`
        if (task.state === 'running' || task.state === 'queued') {
          row.append(hookButton(document, abort.signal, '取消执行', () => { void call({ action: 'hooks.cancel', executionId: task.id }).then(() => refreshAll(false)).catch(fail) }))
        }
        executions.append(row)
      }
      if (!runtime.executions.length) executions.textContent = '暂无执行记录（记录保留至服务重启）'

      const targetResult = await call<{ targets: NativeHookTargetView[]; failures?: Array<{ tool?: string; message: string }> }>({ action: 'hook.targets.list' })
      if (abort.signal.aborted) return
      if (bumpTargetRead) refreshNonce += 1
      mountOrUpdateTargets(targetResult.targets)

      if (targetResult.failures?.length) {
        const summary = targetResult.failures.map(item => `${item.tool ?? '未知工具'}：${item.message}`).join('；')
        status.textContent = `部分 Hook 目标探测失败（${summary}）；其余可用目标仍可查看。`
        status.classList.add('error')
      } else if (result.orphanScanErrors?.length) {
        const summary = result.orphanScanErrors.map(item => `${item.tool ?? '未知工具'}：${item.message}`).join('；')
        status.textContent = `部分目标孤儿检测失败（${summary}）。`
        status.classList.add('error')
      } else if (summaryOverride !== undefined) {
        status.classList.remove('error')
        status.textContent = summaryOverride
      } else if (latestOrphans.length > 0) {
        status.classList.add('error')
        status.textContent = `检查完成；发现 ${latestOrphans.length} 条未入账孤儿条目，可在下方确认清理。`
      } else {
        status.classList.remove('error')
        status.textContent = '检查完成；异常配置请在所属业务功能中恢复。'
      }
    } catch (error) {
      if (!abort.signal.aborted) fail(error)
    } finally {
      refreshing = false
      if (!abort.signal.aborted) {
        recheckButton.disabled = cleaningOrphan
        renderOrphans()
      }
    }
  }

  const recheckButton = hookButton(document, abort.signal, '重新检查', () => { void refreshAll(true) })
  head.append(note, recheckButton)
  container.append(head, status, registrations, orphans, executions, targetRow, body)
  void refreshAll(false)
  return () => { abort.abort(); disposeTargets?.() }
}
