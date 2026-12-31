// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { deploymentPlugins } from '../runtime/plugin-selection.js'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { latestComponentReleases, releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { ComponentInstallation, ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { dependencySatisfied } from '../../../../../framework/shared/dependencies/dependencies.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { isDeepStrictEqual } from 'node:util'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import type { DeploymentCompatibilityWarning } from '../../contracts/deployment-compatibility.js'
import type { DeploymentBaseline, DeploymentExecution, FrozenDeploymentPlan, FrozenHostPlan, HostPlanReceipt } from '../../contracts/deployment-plan.js'
import type { DeploymentPreviewImpact, DeploymentSelection, StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { ServerComponentQuery } from '../../contracts/server-component-view.js'
import { clientUpgradeSkipReason } from '../runtime/deployment-isolation.js'
import { hostRequiredComponents, hostTransactionComponents, hostTransactionOwnsWholeHost } from '../runtime/deployment-plan.js'
import { resolveDeploymentErrors } from './deployment-execution.js'

export type CatalogReleaseReference = Pick<ReleaseManifest, 'componentId' | 'version'>

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 4096)

export const asConflictError = (error: unknown): never => {
  if (error instanceof HttpError) throw error
  throw new HttpError(409, errorMessage(error))
}

export const isTerminalPhase = (phase: string): boolean => ['completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(phase)

export const isChangingHost = (host: FrozenHostPlan): boolean => Boolean(host.retirement) || host.components.some(item => item.change)

export const isChangingServiceHost = (host: FrozenHostPlan): boolean => host.components.some(item => item.change
  && ['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(item.release.hostApi))

export const isServerRelease = (release: ReleaseManifest): boolean => release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service'

export const planReleaseReferences = (plan: FrozenDeploymentPlan): CatalogReleaseReference[] => plan.hosts.flatMap(host => host.components.flatMap(item => [
  { componentId: item.release.componentId, version: item.release.version },
  ...(item.baseline ? [{ componentId: item.release.componentId, version: item.baseline.version }] : []),
]))

export function isActiveServerDeployment(execution: StoredDeploymentExecution): boolean {
  const server = execution.plan.hosts.find(host => host.role === 'server')!
  return !isTerminalPhase(execution.hosts.find(host => host.nodeId === server.nodeId)!.phase)
}

export function snapshotActiveServerDeployments(executions: StoredDeploymentExecution[]): StoredDeploymentExecution[] {
  return structuredClone(executions.filter(isActiveServerDeployment))
}

export function reconcileStoredDeploymentError(
  execution: StoredDeploymentExecution,
  targetNodeId: string,
  preparationId: string,
  reason: string,
  actor: AdminActor,
  at: string,
): void {
  const target = execution.hosts.find(item => item.nodeId === targetNodeId)
  if (!target || target.preparationId !== preparationId) throw new HttpError(409, 'deployment target preparation differs from reconciliation request')
  const receipt = target.receipt
  if (!receipt || receipt.preparationId !== preparationId || !receipt.confirmed || !['completed', 'rolled-back'].includes(receipt.phase)) {
    throw new HttpError(409, 'deployment target has no confirmed completion or recovery receipt')
  }
  if (!execution.error) throw new HttpError(409, 'deployment has no current parent error')
  const unresolved = execution.errorHistory?.filter(item => !item.resolvedAt) ?? []
  if (!unresolved.length) {
    if (!execution.hosts.every(item => ['completed', 'rolled-back'].includes(item.phase))) {
      throw new HttpError(409, 'legacy parent error cannot be scoped while another deployment target is unresolved')
    }
    execution.errorHistory ??= []
    execution.errorHistory.push({
      targetNodeId,
      message: execution.error,
      observedAt: at,
      resolvedAt: at,
      resolution: { kind: 'admin-reconciliation', preparationId, reason, actor: structuredClone(actor) },
    })
    delete execution.error
    return
  }
  if (!unresolved.some(item => item.targetNodeId === targetNodeId)) throw new HttpError(409, 'deployment target has no matching current parent error')
  resolveDeploymentErrors(execution, targetNodeId, preparationId, at, {
    kind: 'admin-reconciliation', preparationId, reason, actor: structuredClone(actor),
  })
}

export function previewIsolation(actual: DeploymentBaseline[], plan?: FrozenDeploymentPlan): NonNullable<StoredDeploymentPreview['isolated']> {
  return actual.flatMap(baseline => {
    const host = plan?.hosts.find(item => item.nodeId === baseline.nodeId)
    return ((host?.validationMode === 'version' ? host.isolated : baseline.isolated) ?? []).map(item => ({ nodeId: baseline.nodeId, ...item }))
  })
}

export function retainedMainServiceError(host: FrozenHostPlan, services: ComponentState[], candidate: MainCandidate): string | undefined {
  if (host.validationMode === 'version') return undefined
  const pending = host.components.filter(item => item.enabled).flatMap(item =>
    checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)
      .filter(dependency => dependency.host === 'service')
      .map(dependency => ({ owner: item.release.componentId, dependency })))
  const visited = new Set<string>()
  while (pending.length) {
    const { owner, dependency } = pending.pop()!
    const release = candidate.components.find(item => item.release.componentId === dependency.componentId)?.release
    const actual = services.find(item => item.id === dependency.componentId)
    if (dependency.optional && (!actual || actual.installation?.enabled === false)) continue
    if (!release || !['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(release.hostApi)
      || !dependencySatisfied(release.version, dependency.range) || actual?.health !== 'healthy'
      || !actual.installation?.enabled || actual.version !== release.version || actual.installation.version !== release.version
      || actual.installation.artifactSha256 !== release.sha256) {
      return `retained MAIN client Service dependencies do not match compatible verified releases: ${owner} requires ${dependency.componentId}@${dependency.range}`
    }
    if (visited.has(release.componentId)) continue
    visited.add(release.componentId)
    pending.push(...checkedCatalogDependencyDeclarations(release.dependencies, release.componentId)
      .filter(dep => dep.host !== 'core')
      .map(dep => ({ owner: release.componentId, dependency: dep })))
  }
  return undefined
}

export function admissionSelection(selection: DeploymentSelection, plan: FrozenDeploymentPlan): DeploymentSelection {
  return {
    ...selection,
    nodeIds: [...new Set([
      ...selection.nodeIds,
      ...plan.hosts.filter(host => host.role === 'client' && isChangingHost(host)).map(host => host.nodeId),
    ])],
  }
}

export function overlappingHostTransactions(left: FrozenHostPlan, right: FrozenHostPlan, concurrentClient: boolean): boolean {
  if (left.nodeId !== right.nodeId || !isChangingHost(left) || !isChangingHost(right)) return false
  if ((left.role === 'client' || right.role === 'client') && !concurrentClient) return true
  if (left.retirement || right.retirement || hostTransactionOwnsWholeHost(left) || hostTransactionOwnsWholeHost(right)) return true
  const owned = new Set(hostTransactionComponents(left).map(item => item.release.componentId))
  return hostTransactionComponents(right).some(item => owned.has(item.release.componentId))
}

export function activeHostOverlap(
  plan: FrozenDeploymentPlan,
  active: DeploymentExecution,
  concurrentClient: (nodeId: string) => boolean,
): boolean {
  return plan.hosts.some(host => active.plan.hosts.some(existing =>
    active.hosts.some(state => state.nodeId === existing.nodeId && !isTerminalPhase(state.phase))
      && overlappingHostTransactions(host, existing, concurrentClient(host.nodeId))))
}

export function requestedHostOverlap(
  targets: DeploymentSelection['targets'],
  active: FrozenHostPlan,
  concurrentClient: boolean,
): boolean {
  if (!isChangingHost(active) || !targets.length) return false
  if (active.role === 'client' && !concurrentClient || hostTransactionOwnsWholeHost(active)) return true
  const owned = new Set(hostTransactionComponents(active).map(item => item.release.componentId))
  return targets.some(target => owned.has(target.componentId))
}

export function previewChangeReasons(plan: FrozenDeploymentPlan, baselines: DeploymentBaseline[]): NonNullable<StoredDeploymentPreview['changeReasons']> {
  const before = new Map(baselines.map(host => [host.nodeId, host]))
  const after = new Map(plan.hosts.map(host => [host.nodeId, host]))
  const results: NonNullable<StoredDeploymentPreview['changeReasons']> = []
  const incoming = new Map<string, string[]>()
  for (const owner of plan.hosts) {
    const original = before.get(owner.nodeId)
    if (!original) continue
    for (const consumer of owner.components.filter(component => component.enabled)) {
      const old = original.components.find(component => component.release.componentId === consumer.release.componentId)
      for (const [release, phase] of [[old?.release, '旧版本'], [consumer.release, '目标版本']] as const) {
        if (!release) continue
        for (const dependency of release.dependencies ?? []) {
          const providerId = dependency.host === 'service' ? 'server' : owner.nodeId
          const previous = before.get(providerId)?.components.find(component => component.release.componentId === dependency.componentId)
          const target = after.get(providerId)?.components.find(component => component.release.componentId === dependency.componentId)
          if (!target?.change) continue
          const oldVersion = previous?.release.version
          if (oldVersion && dependencySatisfied(oldVersion, dependency.range) === dependencySatisfied(target.release.version, dependency.range)) continue
          const key = `${providerId}/${dependency.componentId}`
          const reasons = incoming.get(key) ?? []
          reasons.push(`${release.componentId}@${release.version} ${phase}声明接受 ${dependency.componentId} ${dependency.range}；${oldVersion ?? '未安装'} → ${target.release.version}`)
          incoming.set(key, reasons)
        }
      }
    }
  }
  for (const host of plan.hosts) {
    for (const item of host.components.filter(component => component.change)) {
      const reasons = incoming.get(`${host.nodeId}/${item.release.componentId}`) ?? []
      const unrecorded = before.get(host.nodeId)?.unrecorded?.find(member => member.componentId === item.release.componentId)
      if (unrecorded) reasons.push(`旧版本 ${unrecorded.installation.version} 缺少发布记录；使用设备实际安装身份校验本次替换`)
      const original = before.get(host.nodeId)?.components.find(component => component.release.componentId === item.release.componentId)
      for (const dependency of original?.release.dependencies ?? []) {
        const providerId = dependency.host === 'service' ? 'server' : host.nodeId
        const provider = after.get(providerId)?.components.find(component => component.release.componentId === dependency.componentId)
        if (provider?.change && !dependencySatisfied(provider.release.version, dependency.range)) {
          reasons.push(`${original!.release.componentId}@${original!.release.version} 旧版本声明不接受 ${dependency.componentId}@${provider.release.version}（接受范围 ${dependency.range}）`)
        }
      }
      results.push({
        nodeId: host.nodeId,
        componentId: item.release.componentId,
        ...(reasons.length ? { description: [...new Set(reasons)].join('；') } : {}),
        ...(original?.release.source ? { fromSource: original.release.source } : {}),
        ...(item.release.source ? { toSource: item.release.source } : {}),
      })
    }
  }
  return results
}

export const installationEqual = (left: ComponentInstallation | null | undefined, right: ComponentInstallation | null | undefined): boolean =>
  left === null || left === undefined || right === null || right === undefined
    ? left === right
    : left.version === right.version && left.digest === right.digest && left.artifactSha256 === right.artifactSha256 && left.enabled === right.enabled

export function requiredHealthyMembers(host: FrozenHostPlan): Set<string> {
  return new Set(hostRequiredComponents(host).map(item => item.release.componentId))
}

export function verifyDeploymentReconciliationState(host: FrozenHostPlan, receipt: HostPlanReceipt, components: ComponentState[]): void {
  const required = requiredHealthyMembers(host)
  for (const [componentId, installation] of Object.entries(receipt.installations)) {
    const current = components.find(component => component.id === componentId)
    if (!installationEqual(current?.installation ?? null, installation)
      || installation?.enabled && required.has(componentId) && current?.health !== 'healthy') {
      throw new HttpError(409, `deployment target current state differs from its receipt: ${componentId}`)
    }
  }
}

export function deploymentBaselineNodes(
  selection: DeploymentSelection,
  releases: ReleaseManifest[],
  nodes: StoredNode[],
  hostTargets: StoredDeploymentPreview['hostTargets'] = [],
): StoredNode[] {
  if (selection.scope === 'server') return []
  if (selection.disableTargets?.length) {
    const services = new Set([...deploymentPlugins(releases).values()].map(plugin => plugin.service))
    if (selection.disableTargets.some(id => services.has(id))) return nodes
  }
  const selected = new Set([...selection.nodeIds, ...hostTargets.map(host => host.nodeId).filter(nodeId => nodeId !== 'server')])
  const catalog = new Map(releases.map(release => [`${release.componentId}@${release.version}`, release]))
  const canChangeServicePlugin = selection.allLatest
    ? selection.scope !== 'client'
    : selection.targets.some(target => {
      const release = catalog.get(`${target.componentId}@${target.version}`)
      return release?.hostApi !== 'server-host-v1' && releaseHost(release?.hostApi ?? '') === 'service'
    })
  return canChangeServicePlugin ? nodes : nodes.filter(node => selected.has(node.id))
}

export function dependencyOnlyNodes(
  selection: DeploymentSelection,
  nodes: StoredNode[],
  hostTargets: StoredDeploymentPreview['hostTargets'] = [],
): Set<string> {
  const selected = new Set([...selection.nodeIds, ...hostTargets.map(host => host.nodeId)])
  return new Set(nodes.map(node => node.id).filter(nodeId => !selected.has(nodeId)))
}

export function candidateReleaseIds(
  selection: DeploymentSelection,
  candidates: ReleaseManifest[],
  hostTargets: StoredDeploymentPreview['hostTargets'] = [],
): Set<string> {
  return new Set((selection.allLatest
    ? latestComponentReleases(candidates, compareReleaseVersions).filter(release => (!selection.latestTargets || selection.latestTargets.includes(release.componentId)) && (
      selection.scope !== 'client' && selection.scope !== 'server'
      || selection.scope === 'client' && release.hostApi !== 'server-host-v1' && releaseHost(release.hostApi) !== 'service'
      || selection.scope === 'server' && (release.hostApi === 'server-host-v1' || releaseHost(release.hostApi) === 'service')))
    : [...selection.targets, ...hostTargets.flatMap(host => host.targets)])
    .map(target => `${target.componentId}@${target.version}`))
}

export function buildServerComponentQuery(nodes: StoredNode[], releases: ReleaseManifest[], selected: ReadonlySet<string>): ServerComponentQuery {
  const ids = new Set<string>()
  const add = (owner: string, declarations: ReleaseManifest['dependencies'], serverOwner = false) => {
    for (const dependency of checkedCatalogDependencyDeclarations(declarations, owner)) if (serverOwner || dependency.host === 'service') ids.add(dependency.componentId)
  }
  for (const node of nodes) {
    for (const component of node.components) {
      add(component.id, releases.find(release => release.componentId === component.id && release.version === component.version)?.dependencies ?? component.dependencies)
    }
  }
  for (const release of releases) {
    if (selected.has(`${release.componentId}@${release.version}`)) {
      const serverOwned = isServerRelease(release)
      if (serverOwned) ids.add(release.componentId)
      add(release.componentId, release.dependencies, serverOwned)
    }
  }
  return { componentIds: [...ids], releases }
}

export function buildClientUpdateServerQuery(nodes: StoredNode[], releases: ReleaseManifest[], targets: CatalogReleaseReference[]): ServerComponentQuery {
  const targetVersions = new Map(targets.map(({ componentId, version }) => [componentId, version]))
  const declarations = (id: string, version: string) => releases.find(release => release.componentId === id && release.version === version)?.dependencies
  const affected = nodes.map(node => {
    const installed = new Map(node.components.filter(item => item.installation?.enabled).map(item => [item.id, item]))
    const required = new Set(targetVersions.keys())
    const components: StoredNode['components'] = []
    for (const id of required) {
      const previous = installed.get(id)
      const targetVersion = targetVersions.get(id)
      if (previous) components.push(previous)
      for (const dependencies of [previous && (declarations(id, previous.version) ?? previous.dependencies), targetVersion && declarations(id, targetVersion)]) {
        for (const dependency of checkedCatalogDependencyDeclarations(dependencies, id)) {
          if (dependency.host !== 'service' && installed.has(dependency.componentId)) required.add(dependency.componentId)
        }
      }
    }
    return { ...node, components }
  })
  return buildServerComponentQuery(affected, releases, new Set(targets.map(({ componentId, version }) => `${componentId}@${version}`)))
}

export function selectedServerTargets(selection: DeploymentSelection, releases: ReleaseManifest[], server: ComponentState[]) {
  const latest = new Map(latestComponentReleases(releases.filter(isServerRelease), compareReleaseVersions).map(release => [release.componentId, release]))
  const requested = selection.allLatest && selection.scope !== 'client'
    ? (selection.latestTargets ?? server.map(component => component.id)).map(id => latest.get(id)).filter((release): release is ReleaseManifest => Boolean(release))
    : selection.targets
      .map(target => releases.find(release => release.componentId === target.componentId && release.version === target.version))
      .filter((release): release is ReleaseManifest => Boolean(release && isServerRelease(release)))
  return requested.map(release => {
    const current = server.find(component => component.id === release.componentId)
    return {
      componentId: release.componentId,
      ...(current ? { fromVersion: current.version } : {}),
      targetVersion: release.version,
      changed: !current || current.version !== release.version || current.installation?.artifactSha256 !== release.sha256,
    }
  }).filter(target => target.changed)
}

export function computePreviewImpact(
  selection: DeploymentSelection,
  releases: ReleaseManifest[],
  server: ComponentState[],
  nodes: StoredNode[],
  actual: DeploymentBaseline[],
  plan: FrozenDeploymentPlan | undefined,
  warnings: DeploymentCompatibilityWarning[],
  clock: { now: () => number; offlineAfterMs: number },
  generalReasons: string[] = [],
): DeploymentPreviewImpact {
  const selected = selectedServerTargets(selection, releases, server)
  const selectedKeys = new Set(selected.map(target => `${target.componentId}@${target.targetVersion}`))
  const actualServer = plan?.hosts.find(host => host.role === 'server')?.components.filter(item => item.change).map(item => ({
    componentId: item.release.componentId,
    ...(item.baseline ? { fromVersion: item.baseline.version } : {}),
    targetVersion: item.release.version,
    selected: selectedKeys.has(`${item.release.componentId}@${item.release.version}`),
  })) ?? []
  const isolated = previewIsolation(actual, plan)
  const sourceFor = (item: typeof isolated[number]) => isolated.find(candidate => candidate.nodeId === item.blockedBy?.nodeId
    && candidate.componentId === item.blockedBy.componentId) ?? item
  const blocked = selected.flatMap(target => {
    const direct = actualServer.some(item => item.componentId === target.componentId && item.targetVersion === target.targetVersion)
    const isolation = isolated.find(item => item.nodeId === 'server' && item.componentId === target.componentId)
    if (direct && !generalReasons.length) return []
    const reasons = isolation
      ? [sourceFor(isolation)].map(item => ({
        nodeId: item.nodeId,
        ...(nodes.find(node => node.id === item.nodeId)?.hostname ? { nodeName: nodes.find(node => node.id === item.nodeId)!.hostname } : {}),
        componentId: item.componentId,
        reason: item.reason,
      }))
      : []
    if (!reasons.length) reasons.push(...generalReasons.map(reason => ({ nodeId: 'server', componentId: target.componentId, reason })))
    return [{ componentId: target.componentId, targetVersion: target.targetVersion, reasons }]
  })
  const devices = new Map<string, DeploymentPreviewImpact['clients']['devices'][number]>()
  const add = (
    nodeId: string,
    status: DeploymentPreviewImpact['clients']['devices'][number]['status'],
    changes: DeploymentPreviewImpact['clients']['devices'][number]['changes'],
    reasons: string[],
  ) => {
    const current = devices.get(nodeId)
    if (!current || current.status === 'upgradeable' || current.status === 'confirmation-required' && status !== 'upgradeable') {
      devices.set(nodeId, {
        nodeId,
        ...(nodes.find(node => node.id === nodeId)?.hostname ? { nodeName: nodes.find(node => node.id === nodeId)!.hostname } : {}),
        status,
        changes,
        reasons: [...new Set(reasons)],
      })
    } else {
      current.reasons = [...new Set([...current.reasons, ...reasons])]
    }
  }
  for (const host of plan?.hosts.filter(host => host.role === 'client' && host.components.some(item => item.change)) ?? []) {
    const node = nodes.find(item => item.id === host.nodeId)
    const changes = host.components.filter(item => item.change).map(item => ({
      componentId: item.release.componentId,
      ...(item.baseline ? { fromVersion: item.baseline.version } : {}),
      targetVersion: item.release.version,
    }))
    if (!node || clock.now() - Date.parse(node.lastSeenAt) > clock.offlineAfterMs) {
      add(host.nodeId, 'offline', changes, ['客户端离线，当前无法核验或执行；上线后仍需通过冻结计划校验'])
    } else if (host.requiresConfirmation) {
      add(host.nodeId, 'confirmation-required', changes, ['需要在客户端本地确认 Core 重启'])
    } else {
      add(host.nodeId, 'upgradeable', changes, [])
    }
  }
  for (const host of actual) {
    const reason = selection.clientValidationMode === 'version' ? undefined : clientUpgradeSkipReason(host)
    if (reason && (selection.nodeIds.includes(host.nodeId) || plan?.hosts.some(item => item.nodeId === host.nodeId))) {
      add(host.nodeId, 'blocked', [], [reason])
    }
  }
  for (const warning of warnings) add(warning.nodeId, 'blocked', [], [warning.reason])
  const unknownBlocks = blocked.some(target => target.reasons.some(reason => isolated.some(item => item.nodeId === reason.nodeId && item.componentId === reason.componentId && item.independenceUnverified)))
  for (const item of isolated.filter(entry => entry.nodeId !== 'server' && entry.blockedBy?.nodeId === entry.nodeId
    && (unknownBlocks ? entry.independenceUnverified : blocked.some(target => target.reasons.some(reason => reason.nodeId === entry.nodeId && reason.componentId === entry.componentId))))) {
    add(item.nodeId, 'blocked', [], [item.reason])
  }
  if (selection.scope === 'server' && actualServer.length) {
    const targets = new Map(actualServer.map(item => [item.componentId, item.targetVersion]))
    const now = clock.now()
    for (const node of nodes) {
      const reasons: string[] = []
      for (const component of node.components) {
        if (!component.installation?.enabled) continue
        for (const dep of component.dependencies ?? []) {
          if (dep.host !== 'service') continue
          const target = targets.get(dep.componentId)
          if (target && !dependencySatisfied(target, dep.range)) {
            reasons.push(`${component.id} 依赖 ${dep.componentId}@${dep.range}，目标版本 ${target}`)
          }
        }
      }
      if (reasons.length) add(node.id, now - Date.parse(node.lastSeenAt) <= clock.offlineAfterMs ? 'blocked' : 'offline', [], reasons)
    }
  }
  const affected = new Set(devices.keys())
  return {
    server: { selected: selected.map(({ changed: _, ...target }) => target), actual: actualServer, blocked },
    clients: {
      upgradeable: [...devices.values()].filter(device => device.status === 'upgradeable').length,
      unavailable: [...devices.values()].filter(device => device.status !== 'upgradeable').length,
      unaffected: nodes.filter(node => !affected.has(node.id)).length,
      devices: [...devices.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
    },
  }
}

export function assertServerRollbackIdentity(
  selection: DeploymentSelection,
  components: Array<ComponentState & { previousVersion?: string; previousSha256?: string }>,
  releases: ReleaseManifest[],
): void {
  if (selection.action !== 'rollback') return
  const target = selection.targets[0]!
  const release = releases.find(item => item.componentId === target.componentId && item.version === target.version && item.sha256 === selection.previousSha256)
  if (!release) throw new HttpError(409, `server rollback target is missing from the catalog: ${target.componentId}@${target.version}`)
  const component = components.find(item => item.id === target.componentId)
  if (!component || component.previousVersion !== target.version || component.previousSha256 !== selection.previousSha256) {
    throw new HttpError(409, `server rollback previous identity changed: ${target.componentId}@${target.version}`)
  }
  if (release.hostApi === 'server-host-v1') throw new HttpError(409, `server rollback does not support platform Host components: ${target.componentId}`)
}

export function computeUsageHosts(plan: FrozenDeploymentPlan): Array<{ nodeId: string; releases: ReleaseManifest[] }> {
  return plan.hosts.filter(host => host.role === 'client').map(host => {
    const changes = host.components.filter(item => item.enabled && item.change)
    const required = new Set(changes.flatMap(item => (item.release.dependencies ?? []).filter(dependency => dependency.host !== 'service').map(dependency => dependency.componentId)))
    return {
      nodeId: host.nodeId,
      releases: host.components.filter(item => item.enabled && (item.change || host.validationMode !== 'version' && required.has(item.release.componentId))).map(item => item.release),
    }
  })
}

export function snapshotNodesIdentity(nodes: StoredNode[], plan?: FrozenDeploymentPlan) {
  return nodes.map(node => {
    const host = plan?.hosts.find(item => item.nodeId === node.id)
    const ids = host && (host.validationMode === 'version' || !hostTransactionOwnsWholeHost(host))
      ? new Set(hostTransactionComponents(host).map(item => item.release.componentId))
      : undefined
    return [node.id, node.components.filter(component => !ids || ids.has(component.id)).map(component => [component.id, component.installation, component.dependencies])]
  })
}

export function validateFrozenBaselines(plan: FrozenDeploymentPlan, actual: DeploymentBaseline[], disableTargets?: readonly string[]): void {
  for (const host of plan.hosts) {
    if (host.validationMode === 'version') continue
    const current = structuredClone(actual.find(item => item.nodeId === host.nodeId))
    if (!current) throw new HttpError(409, 'deployment device disappeared after preview')
    for (const [id, expected] of Object.entries(host.retirement?.installations ?? {})) {
      const recorded = current.components.find(item => item.release.componentId === id)
      const explicitDisable = disableTargets?.includes(id)
      const measured = recorded || !explicitDisable ? undefined : current.isolated?.find(item => item.componentId === id)?.installed
      const installation = recorded?.installation ?? measured?.installation
      if (!installation || installation.version !== expected.version || installation.digest !== expected.digest || installation.artifactSha256 !== expected.artifactSha256
        || !recorded && (measured?.id !== id || measured.version !== installation.version)) {
        throw new HttpError(409, `retirement installation changed: ${host.nodeId}/${id}`)
      }
      if (recorded) installation.enabled = false
      else current.isolated = current.isolated!.filter(item => item.componentId !== id)
    }
    const retainedPlatforms = (host.isolated ?? []).filter(item => item.installed?.type === 'platform')
    for (const item of retainedPlatforms) {
      const retained = current.isolated?.find(next => next.componentId === item.componentId)
      if (!isDeepStrictEqual(item, retained)) throw new HttpError(409, `retained platform installation changed after preview: ${host.nodeId}/${item.componentId}`)
    }
    const transaction = hostTransactionComponents(host)
    const ids = new Set(transaction.map(item => item.release.componentId))
    if (!isDeepStrictEqual((host.isolated ?? []).filter(item => ids.has(item.componentId)), (current.isolated ?? []).filter(item => ids.has(item.componentId)))) {
      throw new HttpError(409, `isolated transaction installations changed after preview: ${host.nodeId}`)
    }
    const planned = new Map(transaction.map(item => [item.release.componentId, item.baseline]))
    for (const [id, baseline] of planned) {
      if (!installationEqual(current.components.find(item => item.release.componentId === id)?.installation ?? current.unrecorded?.find(item => item.componentId === id)?.installation ?? null, baseline)) {
        throw new HttpError(409, `installed baseline changed after preview: ${host.nodeId}/${id}`)
      }
    }
    if (hostTransactionOwnsWholeHost(host) && (current.components.some(item => !planned.has(item.release.componentId)) || current.unrecorded?.some(item => !planned.has(item.componentId)))) {
      throw new HttpError(409, `installed component set changed after preview: ${host.nodeId}`)
    }
  }
}

export function validateFrozenTransactionTerms(frozen: FrozenDeploymentPlan, current: FrozenDeploymentPlan): void {
  for (const host of frozen.hosts) {
    if (host.validationMode === 'version') continue
    const next = current.hosts.find(item => item.nodeId === host.nodeId)
    if (!next) throw new HttpError(409, `deployment transaction changed after preview: ${host.nodeId}`)
    const beforeMembers = hostTransactionComponents(host)
    const afterMembers = hostTransactionComponents(next)
    if (!isDeepStrictEqual(host.retirement, next.retirement) || !isDeepStrictEqual(beforeMembers, afterMembers)
      || !isDeepStrictEqual(host.transactionComponentIds ?? host.components.map(item => item.release.componentId), next.transactionComponentIds ?? next.components.map(item => item.release.componentId))) {
      throw new HttpError(409, `deployment transaction changed after preview: ${host.nodeId}`)
    }
  }
  if (current.hosts.some(host => !frozen.hosts.some(item => item.nodeId === host.nodeId) && host.components.some(item => item.change))) {
    throw new HttpError(409, 'deployment compatibility scope changed after preview')
  }
}
