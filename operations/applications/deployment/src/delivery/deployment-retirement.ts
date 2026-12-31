// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { checkedCatalogDependencyDeclarations } from '../../../../../framework/shared/plugin-validation/declarations.js'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import type { FrozenHostPlan } from '../../contracts/deployment-plan.js'
import type { DeploymentSelection, StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { PluginRetirementInstruction, PluginRetirementReport, StoredPluginRetirementReport } from '../../contracts/plugin-retirement.js'
import { pluginRetirementReplacements, pluginRetirementTargets } from '../plugin-retirement.js'
import { asConflictError, isTerminalPhase } from './deployment-analysis.js'

export function isRetirementComplete(
  nodes: readonly StoredNode[],
  nodeId: string,
  retirement: NonNullable<FrozenHostPlan['retirement']>,
  requestId: string,
  binding: { candidateId?: string; catalogRevision: string },
): boolean {
  const node = nodes.find(item => item.id === nodeId)
  if (!node || ['revoked', 'uninstalled'].includes(node.lifecycle ?? '')) throw new HttpError(409, 'retirement device is no longer eligible')
  let complete = !node.pluginRetirementReports?.some(report => report.requestId === requestId
    && report.candidateId === binding.candidateId
    && (binding.candidateId !== undefined || report.catalogRevision === binding.catalogRevision)
    && report.error)
  for (const [id, expected] of Object.entries(retirement.installations)) {
    const component = node.components.find(item => item.id === id)
    const actual = component?.installation
    if (!actual || component!.version !== expected.version || actual.version !== expected.version
      || actual.digest !== expected.digest || actual.artifactSha256 !== expected.artifactSha256) {
      throw new HttpError(409, `retirement installation changed: ${nodeId}/${id}`)
    }
    if (actual.enabled) complete = false
  }
  return complete
}

export function retirementReplayState(
  nodes: readonly StoredNode[],
  execution: StoredDeploymentExecution,
  nodeId: string,
): 'absent' | 'deferred' | 'awaiting-core' | 'ready' {
  const host = execution.plan.hosts.find(item => item.nodeId === nodeId)
  const stage = execution.clientStages?.find(item => item.nodeId === nodeId)
  if (!stage || !host?.retirement?.replacements || !Object.keys(host.retirement.replacements).length
    || !host.components.some(item => item.change && item.release.componentId === 'client-core')) return 'absent'
  if (stage.platform.hosts.find(item => item.nodeId === nodeId)!.phase !== 'completed') return 'deferred'
  return nodes.find(item => item.id === nodeId)?.pluginRetirementProtocol === 2 ? 'ready' : 'awaiting-core'
}

export function computeCandidateClientRetirementTargets(options: {
  candidate: MainCandidate
  selection: DeploymentSelection
  nodes: readonly StoredNode[]
  targetIds: ReadonlySet<string> | undefined
}): NonNullable<StoredDeploymentPreview['retirementTargets']> {
  const { candidate, selection, nodes, targetIds } = options
  return nodes.filter(node => selection.nodeIds.includes(node.id)).flatMap(node => {
    let components: ComponentState[]
    try { components = pluginRetirementTargets(candidate, node.components, 'core', targetIds) }
    catch (error) { return asConflictError(error) }
    if (!components.length) return []
    const replacements = pluginRetirementReplacements(candidate, node.components, targetIds)
    if (node.pluginRetirementProtocol !== 2 && Object.keys(replacements).length) {
      const coreUpgrade = selection.targets.some(target => target.componentId === 'client-core') || targetIds === undefined || targetIds.has('client-core')
      const candidateCore = candidate.components.find(item => item.release.componentId === 'client-core')?.release.version
      const installedCore = node.components.find(item => item.id === 'client-core')?.installation?.version
      const upgradesCore = coreUpgrade && candidateCore !== undefined && installedCore !== undefined && compareReleaseVersions(candidateCore, installedCore) > 0
      if (!upgradesCore) throw new HttpError(409, `client is on a pre-rename core and cannot replay a rename retirement; upgrade the core first: ${node.id}`)
    }
    return [{
      nodeId: node.id,
      retirements: structuredClone(candidate.retirements!.filter(item => components.some(component => component.id === item.componentId))),
      installations: Object.fromEntries(components.map(item => [item.id, structuredClone(item.installation!)])),
      ...(Object.keys(replacements).length ? { replacements } : {}),
    }]
  })
}

export function computeExplicitDisableRetirementTargets(options: {
  selection: DeploymentSelection
  nodes: readonly StoredNode[]
  capturedServer: ComponentState[]
}): NonNullable<StoredDeploymentPreview['retirementTargets']> {
  const { selection, nodes, capturedServer } = options
  const declarations = checkedPluginRetirements(selection.disableTargets!.map(componentId => ({
    componentId,
    host: capturedServer.some(item => item.id === componentId) || componentId.endsWith('-server') ? 'service' : 'core',
    action: 'disable',
    reason: 'explicit plugin disable',
  })), new Set())
  const disable = new Set(selection.disableTargets)
  for (const node of selection.scope === 'server' ? [] : nodes) {
    for (const item of node.components.filter(component => component.installation?.enabled)) {
      for (const dependency of checkedCatalogDependencyDeclarations(item.dependencies, item.id)) {
        if (dependency.optional) continue
        if (!disable.has(dependency.componentId)) continue
        const service = dependency.host === 'service'
        if ((!service && !selection.nodeIds.includes(node.id)) || service && selection.scope === 'client') continue
        if (!selection.nodeIds.includes(node.id) || !disable.has(item.id)) {
          throw new HttpError(409, `enabled consumer prevents plugin disable: ${node.id}/${item.id} requires ${dependency.componentId}`)
        }
      }
    }
  }
  const measured = [
    { nodeId: 'server', host: 'service' as const, components: capturedServer },
    ...nodes.filter(node => selection.nodeIds.includes(node.id)).map(node => ({ nodeId: node.id, host: 'core' as const, components: node.components })),
  ]
  return measured.flatMap(owner => {
    const retirements = declarations.filter(item => item.host === owner.host)
    const components = pluginRetirementTargets({ retirements, components: [] }, owner.components, owner.host)
    if (!components.length) return []
    if (owner.host === 'core' && !nodes.find(node => node.id === owner.nodeId)?.environmentPluginPolicy) {
      throw new HttpError(409, `client requires environment plugin lifecycle support: ${owner.nodeId}`)
    }
    return [{
      nodeId: owner.nodeId,
      retirements: retirements.filter(item => components.some(component => component.id === item.componentId)),
      installations: Object.fromEntries(components.map(item => [item.id, structuredClone(item.installation!)])),
    }]
  })
}

export async function collectNodeRetirementInstructions(options: {
  nodeId: string
  held: boolean
  nodes: readonly StoredNode[]
  executions: readonly StoredDeploymentExecution[]
  mainClientAdmission?: () => Promise<{ candidate: MainCandidate; accepted: boolean; validationNodeIds: readonly string[] }>
  isValidationExecution: (execution: StoredDeploymentExecution, admission: { candidate: MainCandidate; validationNodeIds: readonly string[] }) => boolean
}): Promise<PluginRetirementInstruction[]> {
  if (options.held) return []
  const admission = await options.mainClientAdmission?.()
  const node = options.nodes.find(item => item.id === options.nodeId)
  if (!node?.pluginRetirement) return []
  const active = options.executions.filter(execution => execution.hosts.some(host => host.nodeId === options.nodeId && !isTerminalPhase(host.phase)))
  const result: PluginRetirementInstruction[] = []
  for (const execution of active) {
    if (admission && !admission.accepted && !options.isValidationExecution(execution, admission)) continue
    const status = execution.hosts.find(host => host.nodeId === options.nodeId)!
    const host = execution.plan.hosts.find(host => host.nodeId === options.nodeId)!
    if (!execution.plan.candidateId && !node.environmentPluginPolicy) continue
    if (execution.withdrawnAt || status.retirementVerifiedAt || !host.retirement) continue
    if (active.some(other => other !== execution)) continue
    const replay = retirementReplayState(options.nodes, execution, options.nodeId)
    if (replay === 'deferred' || replay === 'awaiting-core') continue
    if (status.phase !== 'preparing' && replay !== 'ready') continue
    if (isRetirementComplete(options.nodes, options.nodeId, host.retirement, execution.requestId, execution.plan)) continue
    const retirement = structuredClone(host.retirement)
    if (node.pluginRetirementProtocol !== 2) delete retirement.replacements
    result.push({
      requestId: execution.requestId,
      ...(execution.plan.candidateId ? { candidateId: execution.plan.candidateId } : { catalogRevision: execution.plan.catalogRevision }),
      ...retirement,
    })
  }
  return result
}

export async function applyNodeRetirementReports(options: {
  nodes: StoredNode[]
  nodeId: string
  reports: PluginRetirementReport[]
  findPreview: (id: string) => Promise<StoredDeploymentPreview | undefined>
  timestamp: () => string
}): Promise<void> {
  const node = options.nodes.find(item => item.id === options.nodeId)
  if (!node) throw new HttpError(404, 'retirement report device not found')
  const retained = new Map((node.pluginRetirementReports ?? []).map(report => [report.requestId, report]))
  for (const report of options.reports) {
    const preview = await options.findPreview(report.requestId)
    if (!preview?.authorizedAt || preview.candidateId !== report.candidateId
      || !preview.candidateId && preview.catalogRevision !== report.catalogRevision
      || !preview.retirementTargets?.some(target => target.nodeId === options.nodeId)) {
      throw new HttpError(400, 'retirement report has no original authorized request')
    }
    const previous = retained.get(report.requestId)
    const next: StoredPluginRetirementReport = {
      ...report,
      ...(previous?.lastRecoveredError ? { lastRecoveredError: previous.lastRecoveredError } : {}),
    }
    if (previous?.error && !report.error) next.lastRecoveredError = { message: previous.error, recoveredAt: options.timestamp() }
    retained.delete(report.requestId)
    retained.set(report.requestId, next)
  }
  node.pluginRetirementReports = structuredClone([...retained.values()].slice(-32))
}
