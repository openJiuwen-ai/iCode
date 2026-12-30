// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ComponentInstallation } from '../../../../../framework/shared/component-contracts/component-state.js'
import { isClientPlatformId } from '../../../../../engineering/release/contracts/client-platform.js'
import type { StoredDeploymentExecution } from '../../contracts/deployment-records.js'
import type { FrozenHostPlan, DeploymentInstruction } from '../../contracts/deployment-plan.js'
import { deploymentPlanId, hostTransactionComponents } from '../runtime/deployment-plan.js'
import { startDeployment, deploymentInstruction, receiveDeploymentReceipt, executableServiceRequirementsCompleted } from './deployment-execution.js'

export function clientStageChildren(execution: StoredDeploymentExecution): StoredDeploymentExecution[] {
  return (execution.clientStages ?? []).flatMap(stage => [stage.platform, stage.business])
}

export function initializeClientStages(execution: StoredDeploymentExecution): void {
  const stages: NonNullable<StoredDeploymentExecution['clientStages']> = []
  for (const host of execution.plan.hosts) {
    const changed = host.components.filter(item => item.change)
    const inPlatformStage = (id: string) => isClientPlatformId(id) && (host.validationMode !== 'version' || id !== 'client-cli')
    if (host.role !== 'client' || !changed.some(item => inPlatformStage(item.release.componentId))
      || !changed.some(item => !inPlatformStage(item.release.componentId))) continue
    const stage = (phase: 'platform' | 'business'): StoredDeploymentExecution => {
      const platformOnly = phase === 'platform' && host.validationMode === 'version'
      const components = phase === 'platform' ? platformOnly ? host.components.filter(item => inPlatformStage(item.release.componentId))
        : host.components.map(item => isClientPlatformId(item.release.componentId) ? item : { ...item, change: false })
        : host.components.map(item => inPlatformStage(item.release.componentId) ? { ...item, change: false,
          baseline: item.change ? { version: item.release.version, digest: item.release.sha256, artifactSha256: item.release.sha256, enabled: item.enabled } : item.baseline } : item)
      const scoped: FrozenHostPlan = { ...host, components, requiresConfirmation: phase === 'platform' && host.requiresConfirmation,
        transactionComponentIds: phase === 'platform' ? components.filter(item => isClientPlatformId(item.release.componentId)).map(item => item.release.componentId) : hostTransactionComponents(host).map(item => item.release.componentId),
        stagedUpdate: { parentPlanId: execution.plan.id, phase, ...(phase === 'platform' && !platformOnly ? { downloads: changed.map(item => item.release), deferredComponentIds: changed.filter(item => !isClientPlatformId(item.release.componentId)).map(item => item.release.componentId) } : {}) } }
      delete scoped.retirement
      const server = execution.plan.hosts.find(item => item.role === 'server')!
      const body = { ...execution.plan, hosts: [{ ...server, components: server.components.map(item => ({ ...item, change: false })) }, scoped] }
      const { id: _original, ...content } = body
      const plan = { ...content, id: deploymentPlanId(content) }
      return { ...startDeployment(plan, execution.switchPolicy), requestId: execution.requestId, serverOperations: [], clientPreparationOnly: true }
    }
    stages.push({ nodeId: host.nodeId, platform: stage('platform'), business: stage('business') })
  }
  if (stages.length) execution.clientStages = stages
}

export function activeClientStage(execution: StoredDeploymentExecution, nodeId: string): StoredDeploymentExecution | undefined {
  const stage = execution.clientStages?.find(item => item.nodeId === nodeId)
  return stage && (stage.platform.hosts.find(item => item.nodeId === nodeId)!.phase === 'completed' ? stage.business : stage.platform)
}

export function synchronizeClientStages(execution: StoredDeploymentExecution, nodeId: string, installations: Record<string, ComponentInstallation | null>, at: string): boolean {
  let changed = false
  for (const stage of (execution.clientStages ?? []).filter(item => item.nodeId === nodeId)) {
    const parent = execution.hosts.find(item => item.nodeId === stage.nodeId)!
    if (['completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(parent.phase)) continue
    const platform = stage.platform.hosts.find(item => item.nodeId === stage.nodeId)!
    const business = stage.business.hosts.find(item => item.nodeId === stage.nodeId)!
    const failed = (platform.phase === 'completed' ? [business] : [platform]).find(item => ['failed', 'rolled-back', 'revoked', 'superseded'].includes(item.phase))
    const cancelled = execution.withdrawnAt && platform.phase === 'completed' && ['preparing', 'ready'].includes(business.phase)
    if (platform.phase === 'ready' && parent.phase === 'preparing') {
      const host = execution.plan.hosts.find(item => item.nodeId === stage.nodeId)!
      changed = receiveDeploymentReceipt(execution, { planId: execution.plan.id, preparationId: parent.preparationId, nodeId,
        phase: 'ready', confirmed: platform.receipt!.confirmed,
        installations: Object.fromEntries(hostTransactionComponents(host).map(item => [item.release.componentId, installations[item.release.componentId] ?? null])) }, at) || changed
    }
    if (failed || cancelled || business.phase === 'completed') {
      const host = execution.plan.hosts.find(item => item.nodeId === stage.nodeId)!
      const error = failed?.error ?? (cancelled ? 'update withdrawn after platform upgrade; business components retained' : undefined)
      changed = receiveDeploymentReceipt(execution, { planId: execution.plan.id, preparationId: parent.preparationId, nodeId: stage.nodeId,
        phase: failed || cancelled ? 'failed' : 'completed', confirmed: platform.receipt?.confirmed === true,
        installations: Object.fromEntries(hostTransactionComponents(host).map(item => [item.release.componentId, installations[item.release.componentId] ?? null])),
        ...(failed || cancelled ? { error: error ?? 'client upgrade stage failed' } : {}) }, at) || changed
    } else if (['switching', 'restoring', 'completed'].includes(platform.phase) || ['switching', 'restoring'].includes(business.phase)) {
      if (parent.phase !== 'switching') { parent.phase = 'switching'; parent.updatedAt = at; changed = true }
    }
  }
  return changed
}

export function clientStageInstruction(execution: StoredDeploymentExecution, child: StoredDeploymentExecution, nodeId: string, at: string): DeploymentInstruction | undefined {
  child.switchAuthorizedAt = execution.switchAuthorizedAt
  child.withdrawnAt = execution.withdrawnAt
  const host = execution.plan.hosts.find(item => item.nodeId === nodeId)!
  const phase = child.plan.hosts.find(item => item.nodeId === nodeId)!.stagedUpdate!.phase
  const current = child.hosts.find(item => item.nodeId === nodeId)!
  const parent = execution.hosts.find(item => item.nodeId === nodeId)!
  if (['revoked', 'superseded'].includes(parent.phase)) {
    child.withdrawnAt ??= at
    if (['preparing', 'ready'].includes(current.phase)) current.phase = 'revoked'
  }
  if (phase === 'platform' && current.phase === 'ready'
    && deploymentInstruction(execution, nodeId, at)?.action !== 'execute') return undefined
  current.skippedComponentIds = parent.skippedComponentIds?.filter(id => child.plan.hosts.find(item => item.nodeId === nodeId)!.components.some(item => item.change && item.release.componentId === id))
  if (phase === 'business' && current.phase === 'ready' && !executableServiceRequirementsCompleted(execution, host, parent.skippedComponentIds ?? [])) return undefined
  const instruction = deploymentInstruction(child, nodeId, at)
  if (instruction) {
    delete instruction.allowIndependentPreparationSwitch
    instruction.updateGroup = { parentPlanId: execution.plan.id, phase, outcome: 'running' }
  }
  return instruction
}
