// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { initializeClientStages } from './delivery/client-upgrade-stages.js'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import { assertStableMainVersions } from '../../../../engineering/release/src/main-candidate.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../contracts/deployment-records.js'
import type { DeploymentStatus } from '../contracts/deployment-history.js'
import { assertDeploymentCandidateRelease } from './candidate-admission.js'
import { deploymentPlanId } from './runtime/deployment-plan.js'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'

export interface MainClientState {
  id: string; health: string; lastSeenAt: string; components: ComponentState[]
}
export interface MainClientControl {
  request<T>(path: string): Promise<T>
  command<T>(args: string[]): Promise<{ exitCode: 0 | 4; value: T }>
}

interface DeferredClientWait {
  outcome: 'deferred-offline'; deploymentId: string; deferredNodeIds: string[]; execution: DeploymentStatus['execution']
}

function clientMatchesCandidate(candidate: MainCandidate, node: MainClientState, targets: Array<{ componentId: string; version: string }>): boolean {
  return targets.every(target => node.components.some(component => component.id === target.componentId && component.installation?.enabled
      && component.version === target.version && component.installation.version === target.version && component.health === 'healthy'
      && component.installation.artifactSha256 === candidate.components.find(item => item.release.componentId === target.componentId)?.release.sha256))
    && node.health === 'healthy' && Number.isFinite(Date.parse(node.lastSeenAt)) && Date.now() - Date.parse(node.lastSeenAt) <= 60_000
    && node.components.every(component => {
      if (!component.installation?.enabled) return true
      const release = candidate.components.find(item => item.release.componentId === component.id)?.release
      return Boolean(release && component.health === 'healthy' && component.version === release.version
        && component.installation.version === release.version && component.installation.artifactSha256 === release.sha256)
    })
}

export function mainClientTargets(candidate: MainCandidate, node: MainClientState, required: Array<{ componentId: string; version: string }> = []) {
  assertStableMainVersions(candidate)
  if (new Set(node.components.map(component => component.id)).size !== node.components.length) throw new Error('duplicate main client component identity')
  if (!node.components.some(component => component.id === 'client-core' && component.installation?.enabled)) throw new Error('dedicated main client Core identity is missing')
  const installed = node.components.flatMap(component => {
    if (!component.installation) throw new Error(`main client installation has no identity: ${component.id}`)
    if (!component.installation.enabled) return []
    const release = candidate.components.find(item => item.release.componentId === component.id)?.release
    if (!release || !['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')) throw new Error(`enabled main client component is outside candidate: ${component.id}`)
    return [{ componentId: release.componentId, version: release.version }]
  })
  for (const target of required) {
    const release = candidate.components.find(item => item.release.componentId === target.componentId)?.release
    if (!release || release.version !== target.version || !['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')) throw new Error(`required main client component is outside candidate: ${target.componentId}`)
    if (!installed.some(item => item.componentId === target.componentId)) installed.push(target)
  }
  return installed
}

export function assertMainClientPreview(candidate: MainCandidate, preview: StoredDeploymentPreview, nodeId: string, targets: ReturnType<typeof mainClientTargets>, confirmation: 'automatic' | 'local' = 'automatic') {
  if (preview.error || preview.blockingReasons?.length || preview.rejectedTargets?.length || preview.compatibilityWarnings?.length
    || preview.operationConflicts?.length || preview.isolated?.length || preview.withdrawnAt || preview.supersededBy || !preview.plan) throw new Error('main client preview is blocked; inspect retained selection')
  const { id, ...body } = preview.plan
  if (deploymentPlanId(body) !== id || preview.id !== id || preview.candidateId !== candidate.id || preview.plan.candidateId !== candidate.id
    || preview.selection.scope !== 'client' || (confirmation === 'automatic' ? preview.selection.autoConfirmCore !== true : Boolean(preview.selection.autoConfirmCore))
    || preview.selection.nodeIds.length !== 1 || preview.selection.nodeIds[0] !== nodeId || preview.selection.allLatest
    || !isDeepStrictEqual([...preview.selection.targets].sort((a, b) => a.componentId.localeCompare(b.componentId)), [...targets].sort((a, b) => a.componentId.localeCompare(b.componentId)))) throw new Error('main client preview authorization differs')
  const clients = preview.plan.hosts.filter(host => host.role === 'client')
  const servers = preview.plan.hosts.filter(host => host.role === 'server')
  if (clients.length !== 1 || clients[0]!.nodeId !== nodeId || clients[0]!.requiresConfirmation !== (confirmation === 'local' && clients[0]!.components.some(item => item.change)) || clients[0]!.isolated?.length
    || servers.length !== 1 || servers[0]!.components.some(item => item.change)) throw new Error('main client preview affects another target or requires confirmation')
  for (const host of preview.plan.hosts) for (const item of host.components) {
    if (item.enabled || item.change) assertDeploymentCandidateRelease(candidate, item.release)
  }
  for (const target of targets) {
    if (!clients[0]!.components.some(item => item.enabled && item.release.componentId === target.componentId && item.release.version === target.version)) throw new Error(`main client preview omits enabled component: ${target.componentId}`)
  }
}

export async function upgradeMainClientComponents(input: {
  candidate: MainCandidate; node: MainClientState; control: MainClientControl
  save: (name: string, value: unknown) => Promise<void>
  read?: <T>(name: string) => Promise<T | undefined>
  requiredTargets?: Array<{ componentId: string; version: string }>
}) {
  const { candidate, node, control, save } = input
  if (node.health !== 'healthy' || !Number.isFinite(Date.parse(node.lastSeenAt)) || Date.now() - Date.parse(node.lastSeenAt) > 60_000) throw new Error('dedicated main client is offline or unhealthy')
  const currentTargets = mainClientTargets(candidate, node, input.requiredTargets)
  const previous = await input.read?.<{ candidateId: string; nodeId: string; targets: typeof currentTargets; requestExpiresAt: string }>('request')
  if (previous && (previous.candidateId !== candidate.id || previous.nodeId !== node.id
    || currentTargets.some(target => !previous.targets.some(item => isDeepStrictEqual(item, target))))) throw new Error('main client journal identity or target membership differs')
  const targets = previous?.targets ?? currentTargets
  const retained = await input.read?.<StoredDeploymentPreview>('selection')
  if (!previous && !retained && clientMatchesCandidate(candidate, node, targets)) {
    const admission = (await control.command<{ candidateId: string; validationNodeIds: string[] }>(['deployments', 'main-admission'])).value
    if (admission.candidateId !== candidate.id || !admission.validationNodeIds.includes(node.id)) throw new Error('already-target main client differs from current candidate or fixed validation membership')
    await save('verified-client', node)
    return { candidateId: candidate.id, deploymentId: undefined, clientNodeId: node.id, status: 'already-target' }
  }
  const requestExpiresAt = previous?.requestExpiresAt ?? new Date(Date.now() + 3_600_000).toISOString()
  if (input.read && !previous) await save('request', { candidateId: candidate.id, nodeId: node.id, targets, requestExpiresAt })
  const preview = retained ?? (await control.command<StoredDeploymentPreview>(['deployments', 'preview', '--scope', 'client', '--clients', node.id,
    '--targets', targets.map(item => `${item.componentId}@${item.version}`).join(','), '--auto-confirm-core',
    ...(input.read ? ['--request-key', createHash('sha256').update(JSON.stringify({ candidateId: candidate.id, nodeId: node.id, targets })).digest('hex'), '--request-expires-at', requestExpiresAt] : [])])).value
  if (!retained) await save('selection', preview)
  assertMainClientPreview(candidate, preview, node.id, targets)
  if (retained) {
    const record = await control.request<{ preview: StoredDeploymentPreview; execution?: StoredDeploymentExecution }>(`/api/deployments/${preview.id}/record`)
    if (!record.preview || !isDeepStrictEqual(record.preview.plan, preview.plan) || record.preview.error || record.preview.withdrawnAt || record.preview.supersededBy
      || record.execution?.error || record.execution?.withdrawnAt || record.execution?.hosts.some(host => host.error || ['failed', 'rolled-back'].includes(host.phase))) throw new Error(`original main client deployment requires recovery: ${preview.id}`)
  }
  await control.command(['deployments', 'start', '--id', preview.id, '--policy', 'independent'])
  const deadline = Date.now() + 10 * 60_000
  let execution: StoredDeploymentExecution
  for (;;) {
    const waited = await control.command<StoredDeploymentExecution | DeferredClientWait | { timeout: true; deploymentId: string }>(['deployments', 'wait', '--id', preview.id, '--timeout', '30'])
    if (waited.exitCode === 0) {
      if ('outcome' in waited.value) {
        const deferred = waited.value, current = deferred.execution
        if (deferred.outcome !== 'deferred-offline' || deferred.deploymentId !== preview.id
          || !isDeepStrictEqual(deferred.deferredNodeIds, [node.id]) || !current || current.requestId !== preview.id
          || current.plan?.id !== preview.id || current.plan.createdBy !== preview.plan!.createdBy || current.plan.createdAt !== preview.plan!.createdAt
          || !Array.isArray(current.plan.hosts) || current.plan.hosts.length !== preview.plan!.hosts.length
          || preview.plan!.hosts.some(host => !current.plan.hosts.some(actual => actual.nodeId === host.nodeId && actual.role === host.role))
          || current.error || current.withdrawnAt || !Array.isArray(current.hosts) || current.hosts.length !== preview.plan!.hosts.length
          || preview.plan!.hosts.some(host => !current.hosts.some(actual => actual.nodeId === host.nodeId && !actual.error
            && (host.nodeId === node.id ? ['preparing', 'ready', 'switching', 'restoring'].includes(actual.phase) : actual.phase === 'completed')))) throw new Error('invalid main client deferred wait identity or state')
        await save('wait-offline-' + Date.now(), deferred)
        if (Date.now() >= deadline) throw new Error(`main client upgrade timed out; continue deployment ${preview.id}`)
        await new Promise(resolve => setTimeout(resolve, 1000))
        continue
      }
      if (!('plan' in waited.value)) throw new Error(`main client upgrade incomplete; inspect deployment ${preview.id}`)
      execution = waited.value
      break
    }
    if (!('timeout' in waited.value) || waited.value.timeout !== true || waited.value.deploymentId !== preview.id) throw new Error('invalid main client wait timeout identity')
    await save('wait-timeout-' + Date.now(), waited.value)
    await control.command(['deployments', 'status', '--id', preview.id])
    if (Date.now() >= deadline) throw new Error(`main client upgrade timed out; continue deployment ${preview.id}`)
  }
  await save('execution', execution)
  if (!isDeepStrictEqual(execution.plan, preview.plan)
    || execution.error || execution.withdrawnAt || execution.hosts.length !== preview.plan!.hosts.length
    || preview.plan!.hosts.some(host => !execution.hosts.some(actual => actual.nodeId === host.nodeId && actual.phase === 'completed' && !actual.error))) throw new Error(`main client upgrade has not completed; inspect deployment ${preview.id}`)
  const convergenceDeadline = Date.now() + 60_000
  for (;;) {
    const actual = (await control.request<MainClientState[]>('/api/nodes')).find(item => item.id === node.id)
    if (!actual) throw new Error('dedicated main client disappeared after upgrade')
    const actualTargets = mainClientTargets(candidate, actual, targets)
    if (targets.some(target => !actualTargets.some(item => item.componentId === target.componentId && item.version === target.version))) throw new Error('main client upgrade removed an enabled component')
    if (clientMatchesCandidate(candidate, actual, targets)) {
      await save('verified-client', actual)
      return { candidateId: candidate.id, deploymentId: preview.id, clientNodeId: node.id, status: 'completed' }
    }
    if (Date.now() >= convergenceDeadline) throw new Error(`main client versions or digests have not converged; inspect deployment ${preview.id}`)
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
}

export function mainClientConfirmationPlanId(execution: StoredDeploymentExecution, nodeId: string, pendingPlanId: string | undefined): string {
  if (pendingPlanId === execution.plan.id) return pendingPlanId
  const expected: StoredDeploymentExecution = { ...execution, clientStages: undefined }
  initializeClientStages(expected)
  const expectedStage = expected.clientStages?.find(item => item.nodeId === nodeId)?.platform
  const actualStage = execution.clientStages?.find(item => item.nodeId === nodeId)?.platform
  if (!pendingPlanId || !expectedStage || !actualStage || expectedStage.plan.id !== pendingPlanId
    || !isDeepStrictEqual(actualStage.plan, expectedStage.plan)
    || !actualStage.plan.hosts.find(item => item.nodeId === nodeId)?.requiresConfirmation) throw new Error('local confirmation differs from the original frozen platform stage')
  return pendingPlanId
}
