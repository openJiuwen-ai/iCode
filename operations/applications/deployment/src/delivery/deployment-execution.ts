// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { ComponentInstallation } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { DeploymentErrorRecord, DeploymentExecution, DeploymentInstruction, FrozenDeploymentPlan, FrozenHostPlan, HostPlanReceipt } from '../../contracts/deployment-plan.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import { deploymentPlanId, hostPreparationId, hostTransactionComponents, hostRequiredComponents } from '../runtime/deployment-plan.js'

export function startDeployment(plan: FrozenDeploymentPlan, switchPolicy?: DeploymentExecution['switchPolicy']): DeploymentExecution {
  const { id, ...content } = plan
  if (deploymentPlanId(content) !== id) throw new Error('deployment plan identity mismatch')
  return { plan: structuredClone(plan), ...(switchPolicy ? { switchPolicy } : {}), hosts: plan.hosts.map(host => ({ nodeId: host.nodeId,
    phase: host.retirement || host.components.some(item => item.change) ? 'preparing' : 'completed', preparationId: hostPreparationId(plan, host.nodeId), updatedAt: plan.createdAt })) }
}

function sameInstallation(actual: ComponentInstallation | null | undefined, expected: ComponentInstallation | null): boolean {
  if (actual === undefined) return false
  if (!actual || !expected) return actual === expected
  return actual.version === expected.version && actual.digest === expected.digest && actual.enabled === expected.enabled && actual.artifactSha256 === expected.artifactSha256
}

function verifiedInstallations(host: FrozenHostPlan, receipt: HostPlanReceipt, destination: 'baseline' | 'target' | 'settled', earlyCompleted: readonly string[] = []) {
  const members = hostTransactionComponents(host)
  if (receipt.earlyCompletedComponentIds !== undefined && (!Array.isArray(receipt.earlyCompletedComponentIds)
    || new Set(receipt.earlyCompletedComponentIds).size !== receipt.earlyCompletedComponentIds.length
    || receipt.earlyCompletedComponentIds.some(id => !members.some(item => item.change && item.release.componentId === id)))) {
    throw new Error('invalid early deployment component receipt scope')
  }
  earlyCompleted = [...new Set([...earlyCompleted, ...(receipt.earlyCompletedComponentIds ?? [])])]
  if (Object.keys(receipt.installations).length !== members.length) throw new Error('deployment receipt installation set differs from frozen transaction')
  let restored = 0
  for (const item of members) {
    const actual = receipt.installations[item.release.componentId]
    const baseline = sameInstallation(actual, item.baseline)
    const target = actual && actual.version === item.release.version && actual.artifactSha256 === item.release.sha256 && actual.enabled === item.enabled && /^[a-f0-9]{64}$/.test(actual.digest)
    const matches = host.validationMode === 'version' && destination !== 'target' ? actual !== undefined : destination === 'baseline' ? (earlyCompleted.includes(item.release.componentId) ? target : baseline)
      : !item.change ? baseline : destination === 'target' ? target : baseline || target
    if (!matches) throw new Error(`deployment receipt baseline or target mismatch: ${item.release.componentId}`)
    if (item.change && baseline) restored++
  }
  if (host.validationMode !== 'version' && destination === 'settled' && !restored) throw new Error('rolled-back deployment receipt has no restored component')
}

export function deploymentServiceRequirements(plan: FrozenDeploymentPlan, host: FrozenHostPlan): FrozenHostPlan['components'] {
  const server = plan.hosts.find(candidate => candidate.role === 'server')
  if (!server || host.role === 'server' || host.validationMode === 'version') return []
  if (host.transactionComponentIds === undefined) return server.components
  const required = new Set<string>()
  const pending: string[] = []
  for (const member of hostRequiredComponents(host).filter(item => item.enabled)) for (const dependency of checkedCatalogDependencyDeclarations(member.release.dependencies, member.release.componentId)) {
    if (dependency.optional && !server.components.some(item => item.enabled && item.release.componentId === dependency.componentId)) continue
    if (dependency.host === 'service' && !required.has(dependency.componentId)) { required.add(dependency.componentId); pending.push(dependency.componentId) }
  }
  while (pending.length) {
    const id = pending.pop()!
    const member = server.components.find(item => item.release.componentId === id)
    if (!member) throw new Error(`frozen Service requirement is missing: ${id}`)
    for (const dependency of checkedCatalogDependencyDeclarations(member.release.dependencies, id)) {
      if (dependency.host === 'core') continue
      if (dependency.optional && !server.components.some(item => item.enabled && item.release.componentId === dependency.componentId)) continue
      if (!required.has(dependency.componentId)) { required.add(dependency.componentId); pending.push(dependency.componentId) }
    }
  }
  return server.components.filter(item => required.has(item.release.componentId))
}

function completedServiceRequirements(execution: DeploymentExecution, host: FrozenHostPlan): boolean {
  const changed = deploymentServiceRequirements(execution.plan, host).filter(item => item.change)
  if (!changed.length) return true
  const server = execution.hosts.find(item => execution.plan.hosts.find(candidate => candidate.nodeId === item.nodeId)?.role === 'server')
  if (!server?.receipt || !['completed', 'rolled-back'].includes(server.phase)) return false
  return changed.every(item => {
    const actual = server.receipt!.installations[item.release.componentId]
    return actual?.enabled === item.enabled && actual.version === item.release.version && actual.artifactSha256 === item.release.sha256
  })
}
function oneChangedMember(host: FrozenHostPlan, componentId: string): FrozenHostPlan {
  return { ...host, transactionComponentIds: [componentId], components: host.components.map(item =>
    item.release.componentId === componentId ? item : { ...item, change: false }) }
}
export function executableServiceRequirementsCompleted(execution: DeploymentExecution, host: FrozenHostPlan, skipped: readonly string[]): boolean {
  if (!skipped.length) return completedServiceRequirements(execution, host)
  const omitted = new Set(skipped)
  return host.components.filter(item => item.change && !omitted.has(item.release.componentId)).every(item =>
    completedServiceRequirements(execution, oneChangedMember(host, item.release.componentId)))
}

type ExecutionWithCurrentError = DeploymentExecution & { error?: string }

function refreshCurrentError(execution: ExecutionWithCurrentError): void {
  execution.error = execution.errorHistory?.filter(item => !item.resolvedAt).at(-1)?.message
}

export function recordDeploymentError(execution: ExecutionWithCurrentError, targetNodeId: string, error: string, at: string): boolean {
  if (!Number.isFinite(Date.parse(at)) || !execution.hosts.some(host => host.nodeId === targetNodeId)) throw new Error('invalid deployment error evidence')
  execution.errorHistory ??= []
  const existing = execution.errorHistory.find(item => item.targetNodeId === targetNodeId && item.message === error && !item.resolvedAt)
  if (existing) { execution.error = error; return false }
  execution.errorHistory.push({ targetNodeId, message: error, observedAt: at })
  execution.error = error
  return true
}

export function resolveDeploymentErrors(execution: ExecutionWithCurrentError, targetNodeId: string, preparationId: string, at: string,
  resolution: NonNullable<DeploymentErrorRecord['resolution']>): boolean {
  if (!Number.isFinite(Date.parse(at))) throw new Error('invalid deployment error resolution clock')
  const state = execution.hosts.find(host => host.nodeId === targetNodeId)
  if (!state || state.preparationId !== preparationId) throw new Error('stale or unknown deployment preparation')
  const errors = execution.errorHistory?.filter(item => item.targetNodeId === targetNodeId && !item.resolvedAt) ?? []
  if (!errors.length) return false
  for (const error of errors) { error.resolvedAt = at; error.resolution = structuredClone(resolution) }
  refreshCurrentError(execution)
  return true
}

export function receiveDeploymentReceipt(execution: DeploymentExecution, receipt: HostPlanReceipt, at: string): boolean {
  if (receipt.planId !== execution.plan.id || !Number.isFinite(Date.parse(at))) throw new Error('deployment receipt plan identity mismatch')
  const state = execution.hosts.find(host => host.nodeId === receipt.nodeId)
  const host = execution.plan.hosts.find(host => host.nodeId === receipt.nodeId)
  if (!state || !host || state.preparationId !== receipt.preparationId) throw new Error('stale or unknown deployment preparation')
  if (isDeepStrictEqual(state.receipt, receipt)) return false
  if (state.phase === receipt.phase && ['completed', 'rolled-back', 'failed'].includes(state.phase)) return false
  if (receipt.phase === 'cancelled') {
    if (host.role !== 'client' || !['superseded', 'revoked'].includes(state.phase) && !(state.phase === 'switching' && execution.withdrawnAt)) throw new Error('deployment cancellation was not requested')
    if (state.receipt && ['switching', 'restoring', 'completed', 'rolled-back', 'failed'].includes(state.receipt.phase)) throw new Error('an executed deployment cannot be cancelled as unstarted')
    verifiedInstallations(host, receipt, 'baseline')
    if (!receipt.error) throw new Error('cancelled deployment receipt must explain its outcome')
    if (state.phase !== 'superseded') state.phase = 'revoked'
    state.receipt = structuredClone(receipt); state.error = receipt.error; state.updatedAt = at
    return true
  }
  if (['superseded', 'revoked'].includes(state.phase)) throw new Error('deployment target is no longer executable')
  const allowed: Record<typeof state.phase, HostPlanReceipt['phase'][]> = {
    preparing: ['ready', 'completed', 'rolled-back', 'failed'], ready: ['ready', 'failed'], switching: ['switching', 'restoring', 'completed', 'rolled-back', 'failed'],
    restoring: ['restoring', 'rolled-back', 'failed'], completed: [], 'rolled-back': [], failed: [], superseded: [], revoked: [],
  }
  if (!allowed[state.phase].includes(receipt.phase)) throw new Error(`invalid deployment transition: ${state.phase} -> ${receipt.phase}`)
  if (state.phase === 'preparing' && ['completed', 'rolled-back'].includes(receipt.phase)
    && (!receipt.earlyCompletedComponentIds?.length || host.transactionComponentIds === undefined)
    && !(receipt.phase === 'completed' && host.role === 'server' && host.retirement && state.retirementVerifiedAt && !host.components.some(item => item.change))) {
    throw new Error('early terminal deployment receipt has no scoped component execution evidence')
  }
  if (receipt.phase === 'ready') {
    if (execution.withdrawnAt) throw new Error('deployment was withdrawn')
    if (host.requiresConfirmation && !receipt.confirmed) throw new Error('Core replacement requires local confirmation')
    verifiedInstallations(host, receipt, 'baseline', (execution as DeploymentExecution & { earlyServiceComponentIds?: string[] }).earlyServiceComponentIds ?? [])
  } else if (receipt.phase === 'completed') verifiedInstallations(host, receipt, 'target')
  else if (receipt.phase === 'rolled-back') {
    if (execution.plan.action === 'rollback' && execution.withdrawnAt) {
      try { verifiedInstallations(host, receipt, 'target') }
      catch { verifiedInstallations(host, receipt, 'baseline') }
    } else verifiedInstallations(host, receipt, execution.plan.action === 'rollback' ? 'target' : 'settled')
  }
  if (['failed', 'restoring'].includes(receipt.phase) || receipt.phase === 'rolled-back' && execution.plan.action !== 'rollback') {
    if (!receipt.error) throw new Error('failed deployment receipt must explain its outcome')
  }
  state.phase = receipt.phase; state.receipt = structuredClone(receipt); state.updatedAt = at
  if (receipt.error) state.error = receipt.error
  if (['completed', 'rolled-back'].includes(receipt.phase)) resolveDeploymentErrors(execution, receipt.nodeId, receipt.preparationId, at,
    { kind: 'verified-receipt', preparationId: receipt.preparationId })
  if (host.role === 'server' && ['rolled-back', 'failed'].includes(receipt.phase)) cancelUnstartedClientsAfterServerFailure(execution, at)
  if (host.role === 'client' && receipt.phase === 'failed' && ['coordinated', 'online-ready'].includes(execution.switchPolicy ?? '')
    && !execution.hosts.some(item => ['switching', 'restoring', 'completed', 'rolled-back'].includes(item.phase)
      && execution.plan.hosts.find(candidate => candidate.nodeId === item.nodeId)?.components.some(component => component.change))) withdrawDeployment(execution, at)
  return true
}

export function cancelUnstartedClientsAfterServerFailure(execution: DeploymentExecution, at: string): boolean {
  const server = execution.hosts.find(item => execution.plan.hosts.find(host => host.nodeId === item.nodeId)?.role === 'server')
  if (!server || !['rolled-back', 'failed'].includes(server.phase)) return false
  let changed = false
  for (const state of execution.hosts) {
    if (state.nodeId === server.nodeId || !['preparing', 'ready'].includes(state.phase)) continue
    const host = execution.plan.hosts.find(item => item.nodeId === state.nodeId)!
    if (completedServiceRequirements(execution, host)) continue
    const members = host.components.filter(item => item.change)
    const skipped = members.filter(item => !completedServiceRequirements(execution,
      oneChangedMember(host, item.release.componentId))).map(item => item.release.componentId)
    if (skipped.length < members.length && host.transactionComponentIds !== undefined) {
      state.skippedComponentIds = skipped
      state.updatedAt = at
      changed = true
      continue
    }
    state.phase = 'revoked'; state.error = `Service deployment ${server.phase}; client switch cancelled`; state.updatedAt = at
    changed = true
  }
  return changed
}

export function canSwitchDuringClientPreparation(execution: DeploymentExecution, host: FrozenHostPlan): boolean {
  const changed = host.components.filter(item => item.change)
  const changedIds = new Set(changed.map(item => item.release.componentId))
  return execution.switchPolicy === 'independent' && host.role === 'client'
    && !host.requiresConfirmation && changed.length > 1
    && !deploymentServiceRequirements(execution.plan, host).some(item => item.change)
    && changed.every(item => checkedCatalogDependencyDeclarations(item.release.dependencies, item.release.componentId)
      .every(dependency => !changedIds.has(dependency.componentId)))
}

export function deploymentInstruction(execution: DeploymentExecution, nodeId: string, at: string, offlineNodeIds: ReadonlySet<string> = new Set()): DeploymentInstruction | undefined {
  if (!Number.isFinite(Date.parse(at))) throw new Error('invalid deployment clock')
  const state = execution.hosts.find(host => host.nodeId === nodeId)
  const host = execution.plan.hosts.find(host => host.nodeId === nodeId)
  if (!state || !host) return undefined
  const independentPreparation = canSwitchDuringClientPreparation(execution, host)
  const envelope = { planId: execution.plan.id, preparationId: state.preparationId, host: structuredClone(host),
    ...(independentPreparation ? { allowIndependentPreparationSwitch: true } : {}),
    ...(state.skippedComponentIds?.length ? { skippedComponentIds: [...state.skippedComponentIds] } : {}),
    serviceRequirements: structuredClone(deploymentServiceRequirements(execution.plan, host)) }
  if (state.phase === 'superseded' || state.phase === 'revoked') return { ...envelope, action: 'cancel' }
  if (state.phase === 'switching' && execution.withdrawnAt && host.role === 'client') return { ...envelope, action: 'cancel-if-not-started' }
  if (state.phase === 'switching' || state.phase === 'restoring') return { ...envelope,
    action: state.phase === 'switching' && state.receipt?.phase === 'ready' && !execution.withdrawnAt ? 'execute' : 'query' }
  if (execution.withdrawnAt) return undefined
  if (state.phase === 'preparing') return { ...envelope, action: 'prepare' }
  if (state.phase !== 'ready') return undefined
  const server = execution.hosts.find(item => execution.plan.hosts.find(host => host.nodeId === item.nodeId)!.role === 'server')!
  const allPrepared = execution.hosts.every(item => ['ready', 'completed', 'failed', 'rolled-back'].includes(item.phase))
  const executionStarted = execution.hosts.some(item => ['switching', 'restoring', 'completed', 'rolled-back'].includes(item.phase)
    && execution.plan.hosts.find(host => host.nodeId === item.nodeId)!.components.some(component => component.change))
  if (execution.switchPolicy === 'manual' && !execution.switchAuthorizedAt) return undefined
  if (['coordinated', 'online-ready'].includes(execution.switchPolicy ?? '') && !executionStarted
    && execution.hosts.some(item => item.nodeId !== server.nodeId && !offlineNodeIds.has(item.nodeId) && !['ready', 'completed'].includes(item.phase))) return undefined
  if (!execution.switchPolicy && !executionStarted && !allPrepared && Date.parse(at) < Date.parse(execution.plan.prepareDeadline)) return undefined
  if (host.role === 'client' && !executableServiceRequirementsCompleted(execution, host, state.skippedComponentIds ?? [])) return undefined
  if (host.role === 'server' && server.phase !== 'ready') return undefined
  state.phase = 'switching'; state.updatedAt = at
  return { ...envelope, action: 'execute' }
}

export function supersedeDeploymentHost(execution: DeploymentExecution, nodeId: string, at: string): boolean {
  const state = execution.hosts.find(item => item.nodeId === nodeId)
  if (!state || !['preparing', 'ready'].includes(state.phase)) return false
  state.phase = 'superseded'; state.updatedAt = at
  return true
}

export function withdrawDeployment(execution: DeploymentExecution, at: string): void {
  execution.withdrawnAt = at
  for (const state of execution.hosts) if (['preparing', 'ready'].includes(state.phase)) { state.phase = 'revoked'; state.updatedAt = at }
}
