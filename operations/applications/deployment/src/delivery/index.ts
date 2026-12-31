// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { createHash } from 'node:crypto'
import type { ComponentOperationIntent, ComponentOperationRecord } from '../../../../../framework/shared/installation-contracts/installation-state.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { NodeState } from '../../../../devices/contracts/device.js'
import type { RolloutState } from '../../contracts/rollout-state.js'
import type { ServerDeploymentState } from '../../contracts/host-state.js'

export function confirmedDeployment(deployment: ServerDeploymentState, record: ComponentOperationRecord): ServerDeploymentState {
  const intent = deployment.operation
  if (!intent || !['id', 'componentId', 'action', 'version', 'sha256'].every(key => intent[key as keyof typeof intent] === record[key as keyof typeof intent])) throw new Error('Service operation evidence does not match the frozen deployment')
  if (!['completed', 'failed', 'pending-confirmation'].includes(record.status) || !Number.isFinite(Date.parse(record.updatedAt))) throw new Error('invalid Service operation result')
  if (record.status === 'completed' && (record.result?.id !== intent.componentId || record.result.version !== intent.version)) throw new Error('Service operation result does not match the frozen target')
  return { ...deployment, updatedAt: record.updatedAt, status: record.status === 'completed' ? intent.action === 'rollback' ? 'rolled-back' : 'completed' : record.status,
    ...(record.result ? { result: record.result } : {}), error: record.error,
  }
}

export interface DeliveryRollout extends RolloutState { createdBy: string; releaseSnapshot?: ReleaseManifest; catalogRevision?: string }

const selected = (rollout: DeliveryRollout, node: NodeState) => {
  if (rollout.nodeIds) return rollout.nodeIds.includes(node.id)
  if (rollout.userId) return rollout.userId === node.accountUserId
  if (rollout.percentage !== undefined) {
    const digest = createHash('sha256').update(`${rollout.componentId}:${node.id}`).digest('hex')
    return Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000 * 100 < rollout.percentage
  }
  return false
}

export const rolloutTargets = <T extends NodeState>(rollout: DeliveryRollout, nodes: T[]): T[] => nodes
  .filter(node => node.lifecycle !== 'revoked' && selected(rollout, node))

export const selectsNode = (rollout: DeliveryRollout, node: NodeState): boolean => node.lifecycle !== 'revoked' && selected(rollout, node)

export const visibleRollout = (stored: DeliveryRollout, nodes: NodeState[], now: number, offlineAfterMs: number, observe?: ObserveService): RolloutState => {
  if (observe) return observe.runSync('control.delivery.rollout', { rolloutId: stored.id, 'target.componentId': stored.componentId }, operation => {
    const rollout = visibleRollout(stored, nodes, now, offlineAfterMs)
    operation.event('control.delivery.convergence', { rolloutId: stored.id, 'target.componentId': stored.componentId, total: rollout.convergence!.total, applied: rollout.convergence!.applied, offline: rollout.convergence!.offline })
    return rollout
  })
  const targets = rolloutTargets(stored, nodes)
  const { createdBy: _, releaseSnapshot, ...rollout } = stored
  const convergence = { total: targets.length, applied: 0, pending: 0, offline: 0, failed: 0 }
  for (const node of targets) {
    const actual = node.components.find(component => component.id === rollout.componentId)
    if (node.lifecycle === 'uninstalled' || now - Date.parse(node.lastSeenAt) > offlineAfterMs) convergence.offline++
    else if (actual?.health === 'critical' || actual?.lastError) convergence.failed++
    else if (actual?.version === rollout.version && actual.health === 'healthy') convergence.applied++
    else convergence.pending++
  }
  return { ...rollout, ...(releaseSnapshot ? { sha256: releaseSnapshot.sha256 } : {}), convergence }
}

export class DeliveryPlanningError extends Error {
  constructor(readonly reason: 'not-found' | 'conflict' | 'invalid-artifact', message: string) { super(message) }
}

export async function prepareServerDeployment(input: {
  operationId: string; componentId: string; action: 'upgrade' | 'rollback'; version?: string
}, current: (ComponentState & { previousVersion?: string; previousSha256?: string }) | undefined,
loadRelease: (componentId: string, version: string) => Promise<{ manifest: ReleaseManifest; artifact: () => Promise<Buffer> }>, observe?: ObserveService): Promise<{ deployment: ServerDeploymentState; manifest?: ReleaseManifest; bytes?: Buffer }> {
  if (observe) return observe.run('control.delivery.prepare', { 'target.componentId': input.componentId, action: input.action, 'operation.id': input.operationId }, async operation => {
    const prepared = await prepareServerDeployment(input, current, loadRelease)
    operation.event('control.delivery.prepared', { 'target.componentId': input.componentId, action: input.action, version: prepared.deployment.toVersion })
    return prepared
  })
  const { operationId, componentId, action, version } = input
  const target = action === 'rollback' ? current?.previousVersion : version
  if (!target) throw new DeliveryPlanningError('conflict', action === 'rollback' ? 'server component has no rollback version' : 'upgrade version is required')
  if (version !== undefined && version !== target) throw new DeliveryPlanningError('conflict', 'rollback target no longer matches previous version')
  let manifest: ReleaseManifest | undefined
  let bytes: Buffer | undefined
  let digest: string
  if (action === 'rollback') {
    if (!current?.previousSha256 || !/^[a-f0-9]{64}$/.test(current.previousSha256)) throw new DeliveryPlanningError('invalid-artifact', 'Service rollback archive identity is missing')
    digest = current.previousSha256
  } else {
    const loaded = await loadRelease(componentId, target)
    manifest = loaded.manifest
    if (!['server-v1', 'server-v2', 'server-v3', 'server-v4', 'server-v5'].includes(manifest.hostApi ?? '')) throw new DeliveryPlanningError('invalid-artifact', 'target is not a server bundle')
    bytes = await loaded.artifact()
    if (sha256(bytes) !== manifest.sha256) throw new DeliveryPlanningError('invalid-artifact', 'server artifact sha256 mismatch')
    digest = manifest.sha256
  }
  const at = new Date().toISOString()
  const deployment: ServerDeploymentState = { id: operationId, componentId, fromVersion: current?.version, toVersion: target,
    status: 'pending-confirmation', createdAt: at, updatedAt: at,
    operation: { id: operationId, componentId, action, version: target, sha256: digest },
  }
  return { deployment, manifest, bytes }
}

export async function startServerDeployment(capabilities: {
  commit: () => Promise<{ deployment: ServerDeploymentState; manifest?: ReleaseManifest; bytes?: Buffer }>
  execute: (intent: ComponentOperationIntent, manifest?: ReleaseManifest, bytes?: Buffer) => Promise<ComponentOperationRecord>
  confirm: (deployment: ServerDeploymentState, record?: ComponentOperationRecord, error?: unknown) => Promise<ServerDeploymentState>
}, observe?: ObserveService): Promise<ServerDeploymentState> {
  if (observe) return observe.run('control.delivery.start', {}, async operation => {
    const deployment = await startServerDeployment(capabilities)
    operation.event('control.delivery.started', { 'target.componentId': deployment.componentId, status: deployment.status })
    return deployment
  })
  const { deployment, manifest, bytes } = await capabilities.commit()
  let record: ComponentOperationRecord
  try { record = await capabilities.execute(deployment.operation!, manifest, bytes) }
  catch (error) { return capabilities.confirm(deployment, undefined, error) }
  return capabilities.confirm(deployment, record)
}

export async function recoverServerDeployment(deployment: ServerDeploymentState, capabilities: {
  query: (operationId: string) => Promise<ComponentOperationRecord>
  confirm: (deployment: ServerDeploymentState, record?: ComponentOperationRecord, error?: unknown) => Promise<ServerDeploymentState>
}, observe?: ObserveService): Promise<ServerDeploymentState> {
  if (observe) return observe.run('control.delivery.recover', { 'target.componentId': deployment.componentId, 'operation.id': deployment.id }, async operation => {
    const recovered = await recoverServerDeployment(deployment, capabilities)
    operation.event('control.delivery.recovered', { 'target.componentId': deployment.componentId, status: recovered.status })
    return recovered
  })
  if (deployment.status !== 'pending-confirmation') return deployment
  let record: ComponentOperationRecord
  try { record = await capabilities.query(deployment.id) }
  catch (error) { return capabilities.confirm(deployment, undefined, error) }
  return capabilities.confirm(deployment, record)
}
