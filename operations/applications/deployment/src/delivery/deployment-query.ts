// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DeploymentTargetCounts } from '../../contracts/deployment-history.js'
import type { StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../contracts/deployment-records.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'


type History = { deploymentArchives?: import('../../contracts/deployment-history.js').DeploymentArchiveEntry[]; deployments?: StoredDeploymentExecution[]; deploymentPreviews?: StoredDeploymentPreview[]; nodes: ReadonlyArray<{ id: string; hostname?: string; health?: string }> }
type Execution = StoredDeploymentExecution
type Preview = StoredDeploymentPreview
const terminal = new Set(['completed', 'rolled-back', 'failed', 'superseded', 'revoked'])
const phases = new Set(['preparing', 'ready', 'switching', 'restoring', ...terminal])
const pageSize = 20
const name = (store: History, nodeId: string) => nodeId === 'server' ? '服务端' : store.nodes.find(node => node.id === nodeId)?.hostname ?? nodeId
const executionTargetCounts = (hosts: Execution['hosts']): DeploymentTargetCounts => {
  const counts: DeploymentTargetCounts = { total: hosts.length, completed: 0, pendingConfirmation: 0, running: 0, failed: 0, rolledBack: 0, cancelled: 0, notStarted: 0 }
  for (const host of hosts) {
    if (host.phase === 'completed') counts.completed++
    else if (host.phase === 'ready') counts.pendingConfirmation++
    else if (host.phase === 'preparing' || host.phase === 'switching' || host.phase === 'restoring') counts.running++
    else if (host.phase === 'failed') counts.failed++
    else if (host.phase === 'rolled-back') counts.rolledBack++
    else if (host.phase === 'revoked' || host.phase === 'superseded') counts.cancelled++
    else counts.notStarted++
  }
  return counts
}
const queuedTargetCounts = (preview: Preview): DeploymentTargetCounts => ({
  total: preview.desiredTargets.length, completed: 0, pendingConfirmation: 0, running: 0, failed: 0, rolledBack: 0, cancelled: 0, notStarted: preview.desiredTargets.length,
})
const previewFor = (store: History, execution: Execution) => store.deploymentPreviews?.find(item => item.id === execution.requestId)
const warnings = (preview?: Preview) => [
  ...(preview?.compatibilityWarnings ?? []),
  ...(preview?.isolated ?? []).filter(item => !item.blockedBy || item.blockedBy.nodeId === item.nodeId && item.blockedBy.componentId === item.componentId)
    .map(item => ({ nodeId: item.nodeId, componentId: item.componentId,
      affectedFeature: item.version, dependencyId: '', requiredRange: '', reason: `安装核验限制：${item.reason}` })),
]


function title(targets: Array<{ componentId: string; version: string }>): string {
  const distinct = [...new Set(targets.map(item => `${item.componentId}@${item.version}`))]
  return distinct.length > 3 ? `${distinct.slice(0, 3).join('、')} 等 ${distinct.length} 种组件` : distinct.join('、') || '版本保持不变'
}

export function deploymentExecutionSummary(store: History, execution: Execution) {
  const server = execution.hosts.find(host => host.nodeId === 'server')
  const clients = execution.hosts.filter(host => host.nodeId !== 'server')
  const counts = Object.fromEntries([...phases].map(phase => [phase, clients.filter(host => host.phase === phase).length]))
  const active = execution.hosts.some(host => !terminal.has(host.phase))
  const failed = execution.hosts.some(host => host.phase === 'failed')
  const recoveryFailed = execution.hosts.some(host => host.phase === 'failed' &&
    (host.error?.includes('; restore failed:') || host.error === 'Service restoration failed'))
  const restored = execution.hosts.some(host => host.phase === 'rolled-back')
  const incomplete = clients.some(host => host.phase !== 'completed')
  const preparing = execution.switchPolicy === 'manual' && !execution.switchAuthorizedAt && !failed && !restored
  const rollback = execution.plan.action === 'rollback'
  const outcome = execution.withdrawnAt ? 'withdrawn' : preparing && active ? 'preparing' : active ? 'running'
    : rollback ? server?.phase === 'rolled-back' && !failed ? 'rolled-back' : 'failed'
      : recoveryFailed ? 'recovery-failed'
        : server?.phase === 'failed' || failed && !execution.hosts.some(host => host.phase === 'completed') ? 'failed'
          : restored && !failed && !clients.some(host => host.phase !== 'completed' && host.phase !== 'rolled-back') ? 'recovered'
            : incomplete || failed || server && server.phase !== 'completed' ? 'partial' : 'succeeded'
  const changed = execution.plan.hosts.flatMap(host => host.components.filter(item => item.change).map(item => item.release))
  return { id: execution.plan.id, requestId: execution.requestId, kind: 'execution' as const, createdAt: execution.plan.createdAt,
    title: title(changed), ...(rollback ? { action: 'rollback' as const } : {}), outcome, active, withdrawnAt: execution.withdrawnAt,
    currentError: execution.error, errorHistory: structuredClone(execution.errorHistory ?? []),
    switchPolicy: execution.switchPolicy, switchAuthorizedAt: execution.switchAuthorizedAt,
    server: server ? { phase: server.phase, changed: execution.plan.hosts.find(host => host.nodeId === 'server')!.components.some(item => item.change), error: server.error } : null,
    clients: { total: clients.length, counts }, targets: executionTargetCounts(execution.hosts), warningCount: previewFor(store, execution) ? warnings(previewFor(store, execution)).length : store.deploymentArchives?.find(item => item.kind === 'preview' && item.id === execution.requestId)?.warningCount ?? 0 }
}

export function deploymentQueuedSummary(preview: Preview) {
  return { id: preview.id, requestId: preview.id, kind: 'queued' as const, createdAt: preview.createdAt,
    title: title(preview.desiredTargets.flatMap(host => host.targets)), ...(preview.selection.action === 'rollback' ? { action: 'rollback' as const } : {}),
    outcome: preview.withdrawnAt ? 'withdrawn' : preview.error ? 'failed' : 'queued',
    active: !preview.withdrawnAt && !preview.error, withdrawnAt: preview.withdrawnAt,
    server: preview.desiredTargets.some(host => host.nodeId === 'server') ? { phase: 'queued', changed: true } : null,
    clients: { total: preview.desiredTargets.filter(host => host.nodeId !== 'server').length, counts: {} as Record<string, number> },
    targets: queuedTargetCounts(preview), warningCount: warnings(preview).length }
}

export function deploymentOverview(store: History, options: { page: number; activePage?: number; query: string; outcome: string }) {
  const items = [
    ...(store.deploymentArchives ?? []).filter(item => item.summary && !store.deployments?.some(execution => execution.plan.id === item.id) && !store.deploymentPreviews?.some(preview => preview.id === item.id)).map(item => item.summary!),
    ...(store.deployments ?? []).map(execution => deploymentExecutionSummary(store, execution)),
    ...(store.deploymentPreviews ?? []).filter(preview => preview.authorizedAt && !preview.childPlanId && !preview.supersededBy).map(deploymentQueuedSummary),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  const active = items.filter(item => item.active)
  const recent = items.find(item => !item.active && item.kind === 'execution') ?? null
  const history = items.filter(item => !item.active && (!options.outcome || item.outcome === options.outcome)
    && (!options.query || `${item.title} ${item.id} ${item.requestId}`.toLowerCase().includes(options.query.toLowerCase())))
  const activePage = Math.min(options.activePage ?? 1, Math.max(1, Math.ceil(active.length / pageSize)))
  const historicalPage = Math.min(options.page, Math.max(1, Math.ceil(history.length / pageSize)))
  return { active: active.slice((activePage - 1) * pageSize, activePage * pageSize), activePage,
    activeCount: active.length, recent, history: { total: history.length, page: historicalPage, pageSize,
    items: history.slice((historicalPage - 1) * pageSize, historicalPage * pageSize) } }
}

export function deploymentDetail(store: History, id: string, options: { page: number; status: string; query: string; warningPage?: number; nodeId?: string }) {
  const execution = store.deployments?.find(item => item.plan.id === id)
  const preview = execution ? previewFor(store, execution) : store.deploymentPreviews?.find(item => item.id === id && item.authorizedAt && !item.childPlanId)
  if (!execution && !preview) throw new HttpError(404, 'deployment not found')
  const warningList = warnings(preview)
  const grouped = new Map<string, { problem: string; nodeIds: string[] }>()
  for (const warning of warningList) {
    const problem = `${warning.componentId} · ${warning.affectedFeature} · ${warning.dependencyId} ${warning.requiredRange} · ${warning.reason}`
    const group = grouped.get(problem) ?? { problem, nodeIds: [] }
    if (!group.nodeIds.includes(warning.nodeId)) group.nodeIds.push(warning.nodeId)
    grouped.set(problem, group)
  }
  const warningPage = options.warningPage ?? 1
  const alerts = [...grouped.values()].slice((warningPage - 1) * pageSize, warningPage * pageSize)
    .map(group => ({ key: sha256(Buffer.from(group.problem)), problem: group.problem, count: group.nodeIds.length }))
  const warningTotal = grouped.size
  if (!execution) {
    const targets = preview!.desiredTargets.filter(host => host.nodeId !== 'server')
    if (options.nodeId) {
      const target = targets.find(host => host.nodeId === options.nodeId)
      if (!target) throw new HttpError(404, 'deployment device not found')
      return { summary: deploymentQueuedSummary(preview!), device: { nodeId: target.nodeId, name: name(store, target.nodeId), phase: 'queued',
        updatedAt: preview!.createdAt, components: target.targets.map(item => ({ componentId: item.componentId, from: '当前版本未确认', to: item.version })),
        receipt: null, warnings: warningList.filter(item => item.nodeId === target.nodeId) } }
    }
    const filtered = targets.filter(host => (options.status === 'attention' || !options.status || options.status === 'queued')
      && (!options.query || `${name(store, host.nodeId)} ${host.nodeId}`.toLowerCase().includes(options.query.toLowerCase())))
    return { summary: deploymentQueuedSummary(preview!), warnings: alerts, warningTotal, devices: { total: filtered.length, page: options.page, pageSize,
      items: filtered.slice((options.page - 1) * pageSize, options.page * pageSize).map(host => ({ nodeId: host.nodeId,
        name: name(store, host.nodeId), phase: 'queued', offline: store.nodes.find(node => node.id === host.nodeId)?.health === 'offline',
        warningCount: warningList.filter(item => item.nodeId === host.nodeId).length })) } }
  }
  const states = execution.hosts.filter(host => host.nodeId !== 'server')
  if (options.nodeId) {
    const state = execution.hosts.find(host => host.nodeId === options.nodeId)
    const frozen = execution.plan.hosts.find(host => host.nodeId === options.nodeId)
    if (!state || !frozen) throw new HttpError(404, 'deployment device not found')
    return { summary: deploymentExecutionSummary(store, execution), device: { nodeId: state.nodeId, name: name(store, state.nodeId), phase: state.phase,
      updatedAt: state.updatedAt, receivedAt: state.receivedAt, error: state.error, requiresConfirmation: frozen.requiresConfirmation,
      components: frozen.components.filter(item => item.change).map(item => ({ componentId: item.release.componentId,
        from: item.baseline?.version ?? null, to: item.release.version,
        fromSource: preview?.changeReasons?.find(reason => reason.nodeId === state.nodeId && reason.componentId === item.release.componentId)?.fromSource,
        toSource: item.release.source,
        reason: preview?.changeReasons?.find(reason => reason.nodeId === state.nodeId && reason.componentId === item.release.componentId)?.description })), receipt: state.receipt ? {
        phase: state.receipt.phase, confirmed: state.receipt.confirmed, error: state.receipt.error,
      } : null, warnings: warningList.filter(item => item.nodeId === state.nodeId) } }
  }
  const filtered = states.filter(host => (options.status === 'attention' ? host.phase !== 'completed' : !options.status || host.phase === options.status)
    && (!options.query || `${name(store, host.nodeId)} ${host.nodeId}`.toLowerCase().includes(options.query.toLowerCase())))
  return { summary: deploymentExecutionSummary(store, execution), warnings: alerts, warningTotal, devices: { total: filtered.length, page: options.page, pageSize,
    items: filtered.slice((options.page - 1) * pageSize, options.page * pageSize).map(host => ({ nodeId: host.nodeId,
      name: name(store, host.nodeId), phase: host.phase, updatedAt: host.updatedAt, receivedAt: host.receivedAt,
      offline: store.nodes.find(node => node.id === host.nodeId)?.health === 'offline', warningCount: warningList.filter(item => item.nodeId === host.nodeId).length })) } }
}

export function deploymentWarningDevices(store: History, id: string, key: string, page: number) {
  const execution = store.deployments?.find(item => item.plan.id === id)
  const preview = execution ? previewFor(store, execution) : store.deploymentPreviews?.find(item => item.id === id && item.authorizedAt)
  if (!preview) throw new HttpError(404, 'deployment not found')
  const ids = [...new Set(warnings(preview).filter(warning => sha256(Buffer.from(`${warning.componentId} · ${warning.affectedFeature} · ${warning.dependencyId} ${warning.requiredRange} · ${warning.reason}`)) === key).map(item => item.nodeId))]
  if (!ids.length) throw new HttpError(404, 'deployment warning not found')
  return { total: ids.length, page, pageSize, items: ids.slice((page - 1) * pageSize, page * pageSize).map(nodeId => ({ nodeId, name: name(store, nodeId) })) }
}
