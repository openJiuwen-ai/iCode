// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../contracts/deployment-records.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'


export interface StoredDeploymentReleaseSnapshot {
  id: string
  catalogRevision: string
  releases: ReleaseManifest[]
  baselineReleases: ReleaseManifest[]
  createdAt: string
}

export interface StoredDeploymentReleaseSnapshotFile {
  id: string
  catalogRevision: string
  createdAt: string
  sha256: string
}

const snapshotReaders = new WeakMap<DeploymentHistoryStore, (file: StoredDeploymentReleaseSnapshotFile) => Promise<StoredDeploymentReleaseSnapshot>>()
export function bindDeploymentSnapshotReader(store: DeploymentHistoryStore, read: (file: StoredDeploymentReleaseSnapshotFile) => Promise<StoredDeploymentReleaseSnapshot>): void {
  snapshotReaders.set(store, read)
}

export async function readDeploymentReleaseSnapshot(store: DeploymentHistoryStore, preview: Pick<StoredDeploymentPreview, 'id' | 'releaseSnapshotId' | 'catalogRevision'>): Promise<StoredDeploymentReleaseSnapshot> {
  const file = store.deploymentReleaseSnapshotFiles?.find(item => item.id === preview.releaseSnapshotId)
  if (!file) return deploymentReleaseSnapshot(store, preview)
  if (file.catalogRevision !== preview.catalogRevision) throw new Error(`deployment release snapshot is missing or mismatched: ${preview.id}`)
  const read = snapshotReaders.get(store)
  if (!read) throw new Error('deployment snapshot reader is not configured')
  return read(file)
}

export type { StoredDeploymentAuditRecord } from '../../contracts/deployment-history.js'
import type { StoredDeploymentAuditRecord } from '../../contracts/deployment-history.js'

export interface DeploymentHistoryStore {
  clientUpdates?: Array<{ releaseSnapshotId: string }>
  clientRollouts?: Array<{ batch: { devices: Array<{ requestId?: string }> } }>
  deploymentArchives?: import('../../contracts/deployment-history.js').DeploymentArchiveEntry[]
  deploymentPreviews?: StoredDeploymentPreview[]
  deployments?: StoredDeploymentExecution[]
  deploymentReleaseSnapshots?: StoredDeploymentReleaseSnapshot[]
  deploymentReleaseSnapshotFiles?: StoredDeploymentReleaseSnapshotFile[]
  deploymentAuditRecords?: StoredDeploymentAuditRecord[]
  hostDeployments?: Array<{ status?: string; coordinated?: { planId: string } }>
}

export const DEPLOYMENT_PREVIEW_HISTORY_LIMIT = 256
export const DEPLOYMENT_EXECUTION_HISTORY_LIMIT = 256
export const DEPLOYMENT_AUDIT_HISTORY_LIMIT = 4096

const terminal = (phase: string) => ['completed', 'rolled-back', 'failed', 'superseded', 'revoked'].includes(phase)
const snapshotBody = (catalogRevision: string, releases: ReleaseManifest[], baselineReleases: ReleaseManifest[]) => ({ catalogRevision, releases, baselineReleases })

export function deploymentReleaseSnapshotId(catalogRevision: string, releases: ReleaseManifest[], baselineReleases: ReleaseManifest[]): string {
  return sha256(Buffer.from(JSON.stringify(snapshotBody(catalogRevision, releases, baselineReleases))))
}

export function storeDeploymentReleaseSnapshot(store: DeploymentHistoryStore, catalogRevision: string, releases: ReleaseManifest[], baselineReleases: ReleaseManifest[], createdAt: string): StoredDeploymentReleaseSnapshot {
  store.deploymentReleaseSnapshots ??= []
  const id = deploymentReleaseSnapshotId(catalogRevision, releases, baselineReleases)
  const existing = store.deploymentReleaseSnapshots.find(item => item.id === id)
  if (existing) return existing
  const file = store.deploymentReleaseSnapshotFiles?.find(item => item.id === id)
  if (file) return { id, catalogRevision, releases, baselineReleases, createdAt: file.createdAt }
  const snapshot = { id, catalogRevision, releases: structuredClone(releases), baselineReleases: structuredClone(baselineReleases), createdAt }
  store.deploymentReleaseSnapshots.push(snapshot)
  return snapshot
}

export function deploymentReleaseSnapshot(store: DeploymentHistoryStore, preview: Pick<StoredDeploymentPreview, 'id' | 'releaseSnapshotId' | 'catalogRevision'>): StoredDeploymentReleaseSnapshot {
  const snapshot = store.deploymentReleaseSnapshots?.find(item => item.id === preview.releaseSnapshotId)
  if (!snapshot || snapshot.catalogRevision !== preview.catalogRevision) throw new Error(`deployment release snapshot is missing or mismatched: ${preview.id}`)
  return snapshot
}

export function migrateDeploymentHistory(store: DeploymentHistoryStore): boolean {
  store.deploymentPreviews ??= []
  store.deployments ??= []
  store.deploymentReleaseSnapshots ??= []
  store.deploymentAuditRecords ??= []
  if (!Array.isArray(store.deploymentReleaseSnapshots) || !Array.isArray(store.deploymentAuditRecords) || (store.deploymentReleaseSnapshotFiles !== undefined && !Array.isArray(store.deploymentReleaseSnapshotFiles))) throw new Error('invalid deployment history stores')
  const snapshotIds = new Set<string>()
  for (const snapshot of store.deploymentReleaseSnapshots) {
    if (snapshotIds.has(snapshot.id)) throw new Error(`duplicate deployment release snapshot: ${snapshot.id}`)
    if (deploymentReleaseSnapshotId(snapshot.catalogRevision, snapshot.releases, snapshot.baselineReleases) !== snapshot.id) throw new Error(`deployment release snapshot integrity check failed: ${snapshot.id}`)
    snapshotIds.add(snapshot.id)
  }
  for (const file of store.deploymentReleaseSnapshotFiles ?? []) {
    if (snapshotIds.has(file.id) || !/^[a-f0-9]{64}$/.test(file.id) || !/^[a-f0-9]{64}$/.test(file.sha256)
      || !/^[a-f0-9]{64}$/.test(file.catalogRevision) || !Number.isFinite(Date.parse(file.createdAt))) throw new Error('invalid deployment snapshot file reference')
    snapshotIds.add(file.id)
  }
  let changed = false
  for (const raw of store.deploymentPreviews as Array<StoredDeploymentPreview & { releases?: ReleaseManifest[]; baselineReleases?: ReleaseManifest[] }>) {
    if (raw.releaseSnapshotId) {
      if (raw.releaseSnapshotRetiredAt) {
        if (!snapshotRetirable(raw, store.deployments!) || !Number.isFinite(Date.parse(raw.releaseSnapshotRetiredAt))) throw new Error(`invalid retired deployment release snapshot: ${raw.id}`)
      } else {
        const file = store.deploymentReleaseSnapshotFiles?.find(item => item.id === raw.releaseSnapshotId)
        if (file) { if (file.catalogRevision !== raw.catalogRevision) throw new Error(`deployment release snapshot is missing or mismatched: ${raw.id}`) }
        else deploymentReleaseSnapshot(store, raw)
      }
      if (raw.releases !== undefined || raw.baselineReleases !== undefined) throw new Error('deployment preview mixes embedded and referenced release snapshots')
      continue
    }
    if (!Array.isArray(raw.releases) || !Array.isArray(raw.baselineReleases)) throw new Error('deployment preview has no complete release snapshot')
    raw.releaseSnapshotId = storeDeploymentReleaseSnapshot(store, raw.catalogRevision, raw.releases, raw.baselineReleases, raw.createdAt).id
    delete raw.releases
    delete raw.baselineReleases
    changed = true
  }
  return changed
}

export const previewAudit = (preview: StoredDeploymentPreview): StoredDeploymentAuditRecord => ({
  id: preview.id, kind: 'preview', createdAt: preview.createdAt, createdBy: preview.createdBy,
  ...(preview.createdActor ? { actor: structuredClone(preview.createdActor) } : {}),
  outcome: preview.withdrawnAt ? 'withdrawn' : preview.supersededBy ? 'superseded' : preview.error ? 'failed' : preview.childPlanId ? 'started' : 'expired',
  targets: structuredClone(preview.desiredTargets.map(host => ({ nodeId: host.nodeId, components: host.targets }))),
})

export const executionAudit = (execution: StoredDeploymentExecution): StoredDeploymentAuditRecord => ({
  id: execution.plan.id, kind: 'execution', requestId: execution.requestId, createdAt: execution.plan.createdAt, createdBy: execution.plan.createdBy,
  completedAt: execution.hosts.map(host => host.updatedAt).sort().at(-1),
  outcome: execution.withdrawnAt ? 'withdrawn' : execution.hosts.some(host => host.phase === 'failed') ? 'failed'
    : execution.hosts.some(host => host.phase === 'rolled-back') ? 'rolled-back' : execution.hosts.every(host => terminal(host.phase)) ? 'completed' : 'unknown',
  targets: execution.plan.hosts.map(host => ({ nodeId: host.nodeId, components: host.components.filter(item => item.change).map(item => ({ componentId: item.release.componentId, version: item.release.version, sha256: item.release.sha256 })) })),
})

const newestIds = <T>(values: T[], limit: number, id: (value: T) => string, createdAt: (value: T) => string) => new Set(values
  .slice().sort((left, right) => createdAt(right).localeCompare(createdAt(left))).slice(0, limit).map(id))

const snapshotRetirable = (preview: StoredDeploymentPreview, executions: StoredDeploymentExecution[]) => preview.childPlanId
  ? Boolean(executions.find(execution => execution.plan.id === preview.childPlanId && execution.hosts.every(host => terminal(host.phase))))
  : Boolean(preview.withdrawnAt || preview.supersededBy || preview.error)

export function compactDeploymentHistory(store: DeploymentHistoryStore): { previews: number; executions: number; snapshots: number; retired: number; audits: number } {
  const previews = store.deploymentPreviews ??= []
  const executions = store.deployments ??= []
  const audits = store.deploymentAuditRecords ??= []
  const archives = store.deploymentArchives ?? []
  const previewRows = [
    ...archives.filter(item => item.kind === 'preview' && !previews.some(row => row.id === item.id)).map(item => ({ id: item.id, createdAt: item.createdAt, executable: item.executable,
      predecessorIds: item.predecessorIds ?? [], childPlanId: item.status.preview?.childPlanId, audit: item.audit, requestExpiresAt: item.requestExpiresAt })),
    ...previews.map(item => ({ id: item.id, createdAt: item.createdAt, executable: !item.withdrawnAt && !item.supersededBy && !item.error && !item.childPlanId,
      predecessorIds: item.predecessorIds, childPlanId: item.childPlanId, audit: previewAudit(item), requestExpiresAt: item.selection.requestExpiresAt })),
  ]
  const executionRows = [
    ...archives.filter(item => item.kind === 'execution' && !executions.some(row => row.plan.id === item.id)).map(item => ({ id: item.id, createdAt: item.createdAt,
      requestId: item.status.execution!.requestId, hosts: item.status.execution!.hosts, audit: item.audit })),
    ...executions.map(item => ({ id: item.plan.id, createdAt: item.plan.createdAt, requestId: item.requestId, hosts: item.hosts, audit: executionAudit(item) })),
  ]
  const retainedPreviewIds = newestIds(previewRows, DEPLOYMENT_PREVIEW_HISTORY_LIMIT, item => item.id, item => item.createdAt)
  for (const batch of store.clientRollouts ?? []) for (const device of batch.batch.devices) if (device.requestId) retainedPreviewIds.add(device.requestId)
  for (const preview of previewRows) if (preview.executable || preview.requestExpiresAt && Date.parse(preview.requestExpiresAt) > Date.now()) retainedPreviewIds.add(preview.id)
  const retainedExecutionIds = newestIds(executionRows, DEPLOYMENT_EXECUTION_HISTORY_LIMIT, item => item.id, item => item.createdAt)
  for (const execution of executionRows) if (execution.hosts.some(host => !terminal(host.phase))) retainedExecutionIds.add(execution.id)
  let changed = true
  while (changed) {
    const size = retainedPreviewIds.size + retainedExecutionIds.size
    for (const preview of previewRows) if (retainedPreviewIds.has(preview.id)) {
      for (const predecessor of preview.predecessorIds) retainedExecutionIds.add(predecessor)
      if (preview.childPlanId) retainedExecutionIds.add(preview.childPlanId)
    }
    for (const execution of executionRows) if (retainedExecutionIds.has(execution.id)) retainedPreviewIds.add(execution.requestId)
    changed = size !== retainedPreviewIds.size + retainedExecutionIds.size
  }
  for (const deployment of store.hostDeployments ?? []) if (deployment.coordinated?.planId && !['completed', 'failed', 'rolled-back', 'cancelled'].includes(deployment.status ?? '')) retainedExecutionIds.add(deployment.coordinated.planId)
  for (const nodeId of new Set(executionRows.flatMap(execution => execution.hosts.map(host => host.nodeId)))) {
    const latest = executionRows.filter(execution => execution.hosts.some(host => host.nodeId === nodeId && terminal(host.phase)))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0]
    if (latest) { retainedExecutionIds.add(latest.id); retainedPreviewIds.add(latest.requestId) }
  }
  changed = true
  while (changed) {
    const size = retainedPreviewIds.size + retainedExecutionIds.size
    for (const preview of previewRows) if (retainedPreviewIds.has(preview.id)) {
      for (const predecessor of preview.predecessorIds) retainedExecutionIds.add(predecessor)
      if (preview.childPlanId) retainedExecutionIds.add(preview.childPlanId)
    }
    for (const execution of executionRows) if (retainedExecutionIds.has(execution.id)) retainedPreviewIds.add(execution.requestId)
    changed = size !== retainedPreviewIds.size + retainedExecutionIds.size
  }
  const removedExecutions = executionRows.filter(execution => !retainedExecutionIds.has(execution.id))
  const removedPreviews = previewRows.filter(preview => !retainedPreviewIds.has(preview.id))
  store.deployments = executions.filter(execution => retainedExecutionIds.has(execution.plan.id))
  store.deploymentPreviews = previews.filter(preview => retainedPreviewIds.has(preview.id))
  store.deploymentArchives = archives.filter(item => (item.kind === 'preview' ? retainedPreviewIds : retainedExecutionIds).has(item.id))
  const existingAudit = new Set(audits.map(record => `${record.kind}:${record.id}`))
  for (const { audit } of [...removedPreviews, ...removedExecutions]) {
    if (!existingAudit.has(`${audit.kind}:${audit.id}`)) { audits.push(audit); existingAudit.add(`${audit.kind}:${audit.id}`) }
  }
  if (audits.length > DEPLOYMENT_AUDIT_HISTORY_LIMIT) audits.splice(0, audits.length - DEPLOYMENT_AUDIT_HISTORY_LIMIT)
  let retired = 0
  const settled = new Set(executionRows.filter(item => item.hosts.every(host => terminal(host.phase))).map(item => item.id))
  for (const preview of store.deploymentPreviews) if (!preview.releaseSnapshotRetiredAt && (preview.childPlanId ? settled.has(preview.childPlanId) : !previewRows.find(row => row.id === preview.id)!.executable)) {
    preview.releaseSnapshotRetiredAt = new Date().toISOString(); retired++
  }
  for (const entry of store.deploymentArchives) if (entry.kind === 'preview' && !entry.releaseSnapshotRetiredAt && (entry.status.preview?.childPlanId ? settled.has(entry.status.preview.childPlanId) : !entry.executable)) {
    entry.releaseSnapshotRetiredAt = new Date().toISOString(); retired++
  }
  const snapshotIds = new Set([...(store.clientUpdates ?? []).map(item => item.releaseSnapshotId), ...store.deploymentPreviews.filter(preview => !preview.releaseSnapshotRetiredAt).map(preview => preview.releaseSnapshotId), ...(store.deploymentArchives ?? []).filter(item => item.kind === 'preview' && !item.releaseSnapshotRetiredAt).map(item => item.releaseSnapshotId!)])
  const previousSnapshots = store.deploymentReleaseSnapshots ?? []
  store.deploymentReleaseSnapshots = previousSnapshots.filter(snapshot => snapshotIds.has(snapshot.id))
  const previousFiles = store.deploymentReleaseSnapshotFiles ?? []
  store.deploymentReleaseSnapshotFiles = previousFiles.filter(snapshot => snapshotIds.has(snapshot.id))
  return { previews: removedPreviews.length, executions: removedExecutions.length, snapshots: previousSnapshots.length - store.deploymentReleaseSnapshots.length + previousFiles.length - store.deploymentReleaseSnapshotFiles.length, retired, audits: audits.length }
}

export async function pruneDeploymentArtifacts(directory: string, retainedDigests: ReadonlySet<string>): Promise<number> {
  let entries
  try { entries = await readdir(directory, { withFileTypes: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name) || retainedDigests.has(entry.name)) continue
    await unlink(join(directory, entry.name))
    removed++
  }
  return removed
}
