// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientStageChildren } from './client-upgrade-stages.js'
import { previewAudit, executionAudit } from './deployment-history.js'
import { deploymentExecutionSummary, deploymentQueuedSummary } from './deployment-query.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'

import type { DeploymentStatus, DeploymentArchiveEntry, DeploymentArchiveStore, DeploymentList } from '../../contracts/deployment-history.js'
export type { DeploymentStatus, DeploymentArchiveEntry, DeploymentArchiveStore } from '../../contracts/deployment-history.js'
export const deploymentTerminal = (phase: string) => ['completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(phase)
export function executionStatus(execution: StoredDeploymentExecution): NonNullable<DeploymentStatus['execution']> {
  return { requestId: execution.requestId, withdrawnAt: execution.withdrawnAt, error: execution.error, plan: { id: execution.plan.id, createdBy: execution.plan.createdBy, createdAt: execution.plan.createdAt,
    hosts: execution.plan.hosts.map(host => ({ nodeId: host.nodeId, role: host.role, deliveryRequired: !!host.retirement || host.components.some(item => item.change) })) },
    hosts: execution.hosts.map(host => ({ nodeId: host.nodeId, phase: host.phase, preparationId: host.preparationId, ...(host.receivedAt ? { receivedAt: host.receivedAt } : {}), error: host.error })) }
}
export function previewStatus(preview: NonNullable<DeploymentStatus['preview']>): NonNullable<DeploymentStatus['preview']> {
  const { id, createdBy, createdAt, childPlanId, error, authorizedAt, withdrawnAt, supersededBy } = preview
  return { id, createdBy, createdAt, childPlanId, error, authorizedAt, withdrawnAt, supersededBy }
}
const readers = new WeakMap<DeploymentArchiveStore, (entry: DeploymentArchiveEntry) => Promise<StoredDeploymentExecution | StoredDeploymentPreview>>()
export function bindDeploymentArchiveReader(store: DeploymentArchiveStore, reader: (entry: DeploymentArchiveEntry) => Promise<StoredDeploymentExecution | StoredDeploymentPreview>): void { readers.set(store, reader) }
export async function readDeploymentRecord(store: DeploymentArchiveStore, kind: 'execution', id: string): Promise<StoredDeploymentExecution | undefined>
export async function readDeploymentRecord(store: DeploymentArchiveStore, kind: 'preview', id: string): Promise<StoredDeploymentPreview | undefined>
export async function readDeploymentRecord(store: DeploymentArchiveStore, kind: 'execution' | 'preview', id: string): Promise<StoredDeploymentExecution | StoredDeploymentPreview | undefined> {
  const working = kind === 'execution' ? store.deployments?.find(item => item.plan.id === id) : store.deploymentPreviews?.find(item => item.id === id)
  if (working) return working
  const entry = store.deploymentArchives?.find(item => item.kind === kind && item.id === id)
  if (!entry) return undefined
  const reader = readers.get(store)
  if (!reader) throw new Error('deployment archive reader is not configured')
  return reader(entry)
}
export function deploymentStatus(store: DeploymentArchiveStore, id: string): DeploymentStatus {
  let preview = store.deploymentPreviews?.find(item => item.id === id)
    ?? store.deploymentArchives?.find(item => item.kind === 'preview' && item.id === id)?.status.preview
  const target = preview?.childPlanId ?? id
  const execution = store.deployments?.find(item => item.plan.id === target || item.requestId === id)
  const archived = store.deploymentArchives?.find(item => item.kind === 'execution' && (item.id === target || item.status.execution?.requestId === id))
  const requestId = execution?.requestId ?? archived?.status.execution?.requestId
  if (!preview && requestId) preview = store.deploymentPreviews?.find(item => item.id === requestId) ?? store.deploymentArchives?.find(item => item.kind === 'preview' && item.id === requestId)?.status.preview
  return { preview: preview ? previewStatus(preview) : null, execution: execution ? executionStatus(execution) : archived?.status.execution ?? null }
}
export function deploymentList(store: DeploymentArchiveStore, page: number): DeploymentList {
  const size = 20
  const previews = new Map((store.deploymentArchives ?? []).filter(item => item.kind === 'preview').map(item => [item.id, item.status.preview!]))
  const executions = new Map((store.deploymentArchives ?? []).filter(item => item.kind === 'execution').map(item => [item.id, item.status.execution!]))
  for (const item of store.deploymentPreviews ?? []) previews.set(item.id, previewStatus(item))
  for (const item of store.deployments ?? []) executions.set(item.plan.id, executionStatus(item))
  const sortedPreviews = [...previews.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  const sortedExecutions = [...executions.values()].sort((a, b) => b.plan.createdAt.localeCompare(a.plan.createdAt) || b.plan.id.localeCompare(a.plan.id))
  return { page, pageSize: size, previewsTotal: previews.size, executionsTotal: executions.size,
    previews: sortedPreviews.slice((page - 1) * size, page * size), executions: sortedExecutions.slice((page - 1) * size, page * size) }
}

export function deploymentOwnerStates(store: DeploymentArchiveStore): NonNullable<DeploymentStatus['execution']>[] {
  const owners = new Map((store.deploymentArchives ?? []).filter(item => item.kind === 'execution').map(item => [item.id, item.status.execution!]))
  for (const execution of store.deployments ?? []) owners.set(execution.plan.id, executionStatus(execution))
  return [...owners.values()]
}

export function coldDeploymentRecords(store: DeploymentArchiveStore) {
  const executions = (store.deployments ?? []).filter(item => item.hosts.every(host => deploymentTerminal(host.phase)))
  const completed = new Set([...executions.map(item => item.plan.id), ...(store.deploymentArchives ?? []).filter(item => item.kind === 'execution').map(item => item.id)])
  const previews = (store.deploymentPreviews ?? []).filter(item => !item.authorizedAt || item.withdrawnAt || item.error || item.supersededBy || item.childPlanId && completed.has(item.childPlanId))
  return { previews, executions }
}

export function deploymentArchiveMetadata(store: DeploymentArchiveStore & { nodes: ReadonlyArray<{ id: string; hostname?: string; health?: string }> },
  kind: 'preview' | 'execution', value: StoredDeploymentPreview | StoredDeploymentExecution, files: { sha256: string; planSha256?: string }): DeploymentArchiveEntry {
  if (kind === 'preview') {
    const preview = value as StoredDeploymentPreview
    return { ...(preview.selection.requestKey ? { requestKey: preview.selection.requestKey, requestExpiresAt: preview.selection.requestExpiresAt } : {}), kind, id: preview.id, ...files, createdAt: preview.createdAt, createdBy: preview.createdBy,
      audit: previewAudit(preview), status: { preview: previewStatus(preview), execution: null },
      ...(preview.authorizedAt && !preview.childPlanId && !preview.supersededBy ? { summary: deploymentQueuedSummary(preview) } : {}),
      predecessorIds: preview.predecessorIds, executable: !preview.withdrawnAt && !preview.error && !preview.supersededBy && !preview.childPlanId,
      warningCount: deploymentQueuedSummary(preview).warningCount, releaseSnapshotId: preview.releaseSnapshotId, releaseSnapshotRetiredAt: preview.releaseSnapshotRetiredAt }
  }
  const execution = value as StoredDeploymentExecution
  return { kind, id: execution.plan.id, ...files, createdAt: execution.plan.createdAt, createdBy: execution.plan.createdBy,
    audit: executionAudit(execution), status: { preview: null, execution: executionStatus(execution) }, summary: deploymentExecutionSummary(store, execution),
    ...(execution.clientStages ? { clientStagePlanIds: clientStageChildren(execution).map(item => item.plan.id) } : {}),
    ownership: execution.plan.hosts.map(host => ({ nodeId: host.nodeId, componentIds: host.components.map(item => item.release.componentId), digests: host.components.map(item => item.release.sha256) })) }
}

export function evictDeploymentArchives(store: DeploymentArchiveStore): void {
  if (!store.deploymentArchives?.length && store.deploymentPreviews && store.deployments) return
  const archived = new Set((store.deploymentArchives ?? []).map(item => `${item.kind}:${item.id}`))
  const cold = coldDeploymentRecords(store)
  store.deploymentPreviews = (store.deploymentPreviews ?? []).filter(item => !archived.has(`preview:${item.id}`) || !cold.previews.includes(item))
  store.deployments = (store.deployments ?? []).filter(item => !archived.has(`execution:${item.plan.id}`) || !cold.executions.includes(item))
}
