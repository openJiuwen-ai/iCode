// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { MainCandidate } from '../../../../engineering/release/contracts/main-candidate.js'
import { assertDeploymentCandidateRelease } from './candidate-admission.js'
import { deploymentPlanId } from './runtime/deployment-plan.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import { isControlPushEligibleNode, type AttachedEndpointSummary, type ClientRuntimeMode, type ClientUpdateOwner } from '../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds } from '../../../devices/src/remote-headless.js'
import type { DeploymentSelection, StoredDeploymentPreview, StoredDeploymentExecution } from '../contracts/deployment-records.js'
import type { ClientUpdateInput, ClientUpdateResult } from '../contracts/client-update.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { releaseMetadataSha256 } from '../../../../engineering/release/src/release-combination.js'

export interface MainRollout { candidateId: string; nodeIds: string[]; validationNodeIds: string[]; previewId?: string; status: 'creating' | 'previewed' | 'no-targets'; error?: string; lastRecoveredError?: { message: string; recoveredAt: string }; batch?: MainRolloutBatch;
  clientUpdate?: { actor: AdminActor; input: ClientUpdateInput; requestId?: string } }

interface RolloutSelection { candidateId: string; origin?: string; nodeIds: string[]; validationNodeIds: string[] }

function assertMainRolloutSelection(candidate: MainCandidate, preview: StoredDeploymentPreview, selected: RolloutSelection) {
  if (selected.candidateId !== candidate.id || !/^[a-f0-9]{64}$/.test(preview.id) || preview.candidateId !== candidate.id || preview.selection.scope !== 'client' || !preview.selection.mainRollout
    || preview.selection.autoConfirmCore || !preview.selection.allLatest || !preview.selection.installedOnly || preview.selection.targets.length
    || !isDeepStrictEqual(preview.selection.mainValidationNodeIds, selected.validationNodeIds)
    || !isDeepStrictEqual([...preview.selection.nodeIds].sort(), [...selected.nodeIds].sort())) throw new Error('MAIN rollout frozen authorization differs')
}
export function assertMainRolloutPreview(candidate: MainCandidate, preview: StoredDeploymentPreview, selected: RolloutSelection) {
  assertMainRolloutSelection(candidate, preview, selected)
  const plan = preview.plan
  if (!plan || preview.error || preview.withdrawnAt || preview.supersededBy || preview.blockingReasons?.length || preview.rejectedTargets?.length
    || preview.selection.clientValidationMode !== 'version' && (preview.compatibilityWarnings?.some(item => selected.nodeIds.includes(item.nodeId)) || preview.isolated?.some(item => selected.nodeIds.includes(item.nodeId))) || preview.operationConflicts?.length || preview.duplicateOperations?.length) throw new Error('MAIN rollout preview is blocked; inspect the original selection')
  const { id, ...body } = plan
  if (deploymentPlanId(body) !== id || plan.candidateId !== candidate.id || plan.createdBy !== preview.createdBy || plan.catalogRevision !== preview.catalogRevision) throw new Error('MAIN rollout frozen authorization differs')
  if (plan.hosts.filter(host => host.role === 'server').length !== 1
    || plan.hosts.some(host => host.role === 'server' ? host.components.some(item => item.change) : !selected.nodeIds.includes(host.nodeId) || selected.validationNodeIds.includes(host.nodeId))) throw new Error('MAIN rollout affects shared services or another client')
  for (const host of plan.hosts) for (const item of host.components) if (preview.selection.clientValidationMode === 'version' ? item.change : item.enabled || item.change) assertDeploymentCandidateRelease(candidate, item.release)
}

export interface MainRolloutBatch {
  schemaVersion: 1
  createdBy: string
  originalRequestId?: string
  devices: Array<{ nodeId: string; componentIds: string[] | null; requestId?: string; rejected?: string }>
}
export interface MainRolloutBatchResult {
  schemaVersion: 1
  candidateId: string
  deploymentId: string
  nodeIds: string[]
  validationNodeIds: string[]
  status: 'no-targets' | 'prepared' | 'completed' | 'pending' | 'partial' | 'blocked' | 'failed' | 'superseded'
  started: boolean
  devices: Array<{ nodeId: string; status: string; requestId?: string; targetId?: string; revision?: number; preparedAt?: string; appliedAt?: string; receivedAt?: string; delivery?: 'received' | 'pending' | 'pending-offline' | 'not-required' | 'not-received'; staleReport?: ClientUpdateResult['devices'][number]['staleReport']; error?: string }>
}

export function createMainClientUpdateBatch(c: {
  candidate(): Promise<MainCandidate>
  candidateBinding(): Promise<MainCandidate>
  assertAccepted(candidate: MainCandidate): Promise<void>
  nodes(): Promise<Array<{ id: string; lifecycle?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; attachedEndpoints?: AttachedEndpointSummary[]; components?: Array<{ id: string; installation?: { enabled: boolean } }> }>>
  original(candidateId: string): Promise<StoredDeploymentPreview | undefined>
  validationNodeIds: string[]
  sideValidationNodeIds: string[]
  clientUpdates: { preview(input: ClientUpdateInput, actor: AdminActor): Promise<ClientUpdateResult>; run(id: string, start: boolean, actor: AdminActor): Promise<ClientUpdateResult> }
  state: { readonly current: { mainRollouts?: MainRollout[] }; readStore<T>(work: () => Promise<T>): Promise<T>; withStore<T>(work: () => Promise<T>): Promise<T>; save(): Promise<void> }
}) {
  return async (candidateId: string, start: boolean, actor: AdminActor): Promise<MainRolloutBatchResult> => {
    const candidate = await c.candidate()
    if (candidate.id !== candidateId) throw new HttpError(409, 'MAIN candidate changed')
    await c.assertAccepted(candidate)
    if (!c.validationNodeIds.length) throw new HttpError(409, 'fixed MAIN validation membership is missing')
    let row = await c.state.readStore(async () => structuredClone(c.state.current.mainRollouts?.find(item => item.candidateId === candidateId)))
    if (row && !row.clientUpdate || !row && await c.original(candidateId)) throw new HttpError(409, 'legacy MAIN rollout requires explicit recovery of its original request')
    if (!row) {
      const nodes = await c.nodes()
      const nodeIds = nodes.filter(node => isControlPushEligibleNode(node) && !c.validationNodeIds.includes(node.id) && !c.sideValidationNodeIds.includes(node.id)
        && !['revoked', 'uninstalled'].includes(node.lifecycle ?? '') && (!Array.isArray(node.components)
          || node.components.find(item => item.id === 'client-core')?.installation?.enabled !== false
            && node.components.some(item => item.installation?.enabled !== false))).map(node => node.id).sort()
      const requestKey = sha256(Buffer.from(JSON.stringify({ mainClientUpdate: candidateId, nodeIds, validationNodeIds: c.validationNodeIds, actor })))
      const next: MainRollout = { candidateId, nodeIds, validationNodeIds: [...c.validationNodeIds], previewId: requestKey,
        status: nodeIds.length ? 'previewed' : 'no-targets', clientUpdate: { actor: structuredClone(actor), input: { requestKey,
          requestExpiresAt: new Date(Date.now() + 86_400_000).toISOString(), nodeIds,
          targets: candidate.components.map(item => item.release).filter(release => ['core', 'resource'].includes(releaseHost(release.hostApi) ?? '')).map(({ componentId, version }) => ({ componentId, version })), installedOnly: true } } }
      row = await c.state.withStore(async () => {
        if ((await c.candidateBinding()).id !== candidateId) throw new HttpError(409, 'MAIN candidate changed during client selection')
        const saved = c.state.current.mainRollouts?.find(item => item.candidateId === candidateId)
        if (saved) return structuredClone(saved)
        ;(c.state.current.mainRollouts ??= []).push(next)
        await c.state.save()
        return structuredClone(next)
      })
    }
    if (!row.clientUpdate || !isDeepStrictEqual(row.clientUpdate.actor, actor) || !isDeepStrictEqual(row.validationNodeIds, c.validationNodeIds)
      || !isDeepStrictEqual(row.nodeIds, row.clientUpdate.input.nodeIds) || row.nodeIds.some(id => c.validationNodeIds.includes(id) || c.sideValidationNodeIds.includes(id))) throw new HttpError(409, 'MAIN frozen client update authorization differs')
    if (!row.nodeIds.length) return { schemaVersion: 1, candidateId, deploymentId: row.previewId!, nodeIds: [], validationNodeIds: row.validationNodeIds, status: 'no-targets', started: false, devices: [] }
    const retained = row
    const preview = await c.clientUpdates.preview(row.clientUpdate.input, actor)
    if (!isDeepStrictEqual(preview.selection, row.clientUpdate.input)) throw new HttpError(409, 'MAIN client update selection differs')
    for (const ref of preview.releases) {
      const release = candidate.components.find(item => item.release.componentId === ref.componentId)?.release
      if (!release || release.version !== ref.version || release.sha256 !== ref.sha256 || releaseMetadataSha256(release) !== ref.metadataSha256) throw new HttpError(409, `MAIN client update is outside the accepted candidate: ${ref.componentId}@${ref.version}`)
    }
    await c.state.withStore(async () => {
      const saved = c.state.current.mainRollouts!.find(item => item.candidateId === candidateId)!
      if (!isDeepStrictEqual(saved.clientUpdate?.input, retained.clientUpdate!.input)
        || saved.clientUpdate!.requestId && saved.clientUpdate!.requestId !== preview.id) throw new HttpError(409, 'MAIN client update request identity differs')
      if (!saved.clientUpdate!.requestId) { saved.clientUpdate!.requestId = preview.id; await c.state.save() }
    })
    const result = await c.clientUpdates.run(preview.id, start, actor)
    if (result.id !== preview.id || !isDeepStrictEqual(result.selection, preview.selection) || !isDeepStrictEqual(result.releases, preview.releases)) throw new HttpError(409, 'MAIN client update result identity differs')
    return { schemaVersion: 1, candidateId, deploymentId: row.previewId!, nodeIds: [...row.nodeIds], validationNodeIds: [...row.validationNodeIds], started: !!result.authorizedAt,
      status: result.outcome === 'preview' ? 'pending' : result.outcome,
      devices: result.devices.map(device => ({ ...device, requestId: result.id,
        delivery: device.status === 'already-target' ? 'not-required' : ['failed', 'rolled-back', 'cancelled', 'superseded', 'rejected'].includes(device.status) ? 'not-received' : device.preparedAt ? 'received' : 'pending' })) }
  }
}

type Node = { id: string; lifecycle?: string; health?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; attachedEndpoints?: AttachedEndpointSummary[]; pluginRetirement?: boolean; pluginRetirementReports?: Array<{ requestId: string; candidateId?: string; error?: string }>; components?: Array<{ id: string; installation?: { enabled: boolean } }> }
type Record = { preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }
export interface MainRolloutBatchCapabilities {
  candidate(): Promise<MainCandidate>
  assertAccepted(candidate: MainCandidate): Promise<void>
  validationNodeIds: string[]
  sideValidationNodeIds: string[]
  nodes(): Promise<Node[]>
  original(candidateId: string): Promise<StoredDeploymentPreview | undefined>
  findDevice(batchId: string, nodeId: string): Promise<StoredDeploymentPreview | undefined>
  preview(selection: DeploymentSelection, actor: AdminActor): Promise<StoredDeploymentPreview>
  start(id: string, actor: AdminActor): Promise<StoredDeploymentPreview>
  record(id: string): Promise<Record>
  retireUnconfirmed?(candidateId: string, nodeIds: readonly string[], actor: AdminActor): Promise<void>
  state: { readonly current: { mainRollouts?: MainRollout[] }; withStore<T>(work: () => Promise<T>): Promise<T>; readStore<T>(work: () => Promise<T>): Promise<T>; save(): Promise<void> }
}

export function createMainRolloutBatch(c: MainRolloutBatchCapabilities) {
  let busy: Promise<MainRolloutBatchResult> | undefined
  async function run(candidateId: string, start: boolean, actor: AdminActor): Promise<MainRolloutBatchResult> {
    const candidate = await c.candidate()
    if (candidate.id !== candidateId) throw new HttpError(409, 'MAIN batch candidate changed')
    await c.assertAccepted(candidate)
    if (!c.validationNodeIds.length) throw new HttpError(409, 'fixed MAIN validation membership is missing')
    const nodes = await c.nodes()
    let rollout = await c.state.readStore(async () => structuredClone(c.state.current.mainRollouts?.find(x => x.candidateId === candidate.id)))
    const original = rollout?.batch ? undefined : await c.original(candidate.id)
    if (original && (original.candidateId !== candidate.id || original.createdBy !== actor.userId
      || !original.selection.mainRollout || !original.selection.allLatest || !original.selection.installedOnly || original.selection.targets.length || original.selection.enableTargets?.length || original.selection.scope !== 'client' || original.selection.autoConfirmCore
      || original.withdrawnAt || original.supersededBy || original.error)) throw new HttpError(409, 'original MAIN rollout authorization cannot be repartitioned')
    if (original && (!isDeepStrictEqual(original.selection.mainValidationNodeIds, c.validationNodeIds)
      || !isDeepStrictEqual([...original.selection.nodeIds].sort(), [...(rollout?.nodeIds ?? original.selection.nodeIds)].sort())
      || original.selection.nodeIds.some(id => c.validationNodeIds.includes(id) || c.sideValidationNodeIds.includes(id)))) throw new HttpError(409, 'original MAIN rollout membership differs')
    if (original?.plan) { const { id, ...body } = original.plan; if (deploymentPlanId(body) !== id || original.plan.candidateId !== candidate.id) throw new Error('original MAIN frozen plan differs') }
    if (rollout && !rollout.batch && rollout.status !== 'no-targets' && (!original || rollout.previewId && original.id !== rollout.previewId)) throw new HttpError(409, 'original MAIN rollout preview is missing; no replacement is created')
    if (!rollout?.batch) {
      const nodeIds = rollout?.nodeIds ?? original?.selection.nodeIds ?? nodes.filter(n =>
        isControlPushEligibleNode(n)
        && !c.validationNodeIds.includes(n.id) && !c.sideValidationNodeIds.includes(n.id) && !['revoked', 'uninstalled'].includes(n.lifecycle ?? '')
        && (!Array.isArray(n.components) || n.components.find(x => x.id === 'client-core')?.installation?.enabled !== false && n.components.some(x => x.installation?.enabled !== false))).map(n => n.id).sort()
      assertControlPushEligibleNodeIds(nodeIds, nodes)
      const validationNodeIds = rollout?.validationNodeIds ?? original?.selection.mainValidationNodeIds ?? c.validationNodeIds
      const batch: MainRolloutBatch = { schemaVersion: 1, createdBy: actor.userId, ...(original?.authorizedAt ? { originalRequestId: original.id } : {}), devices: nodeIds.map(nodeId => {
        const n = nodes.find(n => n.id === nodeId)
        const components = original ? original.plan?.hosts.find(h => h.nodeId === nodeId)?.components.filter(x => x.enabled && x.baseline).map(x => x.release.componentId)
          ?? original.desiredTargets.find(h => h.nodeId === nodeId)?.targets.map(x => x.componentId).filter(id => n?.components?.some(x => x.id === id && x.installation?.enabled !== false))
          : Array.isArray(n?.components) ? n.components.filter(x => x.installation?.enabled !== false).map(x => x.id) : undefined
        return { nodeId, componentIds: components ? [...new Set(components)].sort() : null,
          ...(original?.authorizedAt ? { requestId: original.id } : {}) }
      }) }
      const next: MainRollout = { ...(rollout ?? { candidateId: candidate.id, nodeIds, validationNodeIds, status: nodeIds.length ? 'previewed' : 'no-targets' }),
        status: nodeIds.length ? 'previewed' : 'no-targets',
        previewId: rollout?.previewId ?? original?.id ?? sha256(Buffer.from(JSON.stringify({ candidateId, nodeIds, validationNodeIds, createdBy: actor.userId }))), batch }
      rollout = await c.state.withStore(async () => {
        const existing = c.state.current.mainRollouts?.find(x => x.candidateId === candidate.id)
        if (existing?.batch) return structuredClone(existing)
        if (existing && (!isDeepStrictEqual(existing.nodeIds, next.nodeIds) || !isDeepStrictEqual(existing.validationNodeIds, next.validationNodeIds) || existing.previewId && existing.previewId !== next.previewId)) throw new HttpError(409, 'MAIN batch was concurrently selected with another identity')
        if (existing) Object.assign(existing, next)
        else (c.state.current.mainRollouts ??= []).push(next)
        await c.state.save()
        return structuredClone(existing ?? next)
      })
    }
    if (rollout.batch!.schemaVersion !== 1 || rollout.batch!.createdBy !== actor.userId || !rollout.previewId || !isDeepStrictEqual(rollout.validationNodeIds, c.validationNodeIds)
      || !isDeepStrictEqual(rollout.batch!.devices.map(d => d.nodeId).sort(), [...rollout.nodeIds].sort())
      || rollout.nodeIds.some(id => rollout.validationNodeIds.includes(id) || c.sideValidationNodeIds.includes(id))) throw new HttpError(409, 'MAIN frozen batch authorization differs')
    const selected = rollout
    const result = await advanceClientRollout({ preview: c.preview, start: c.start, record: c.record, findDevice: c.findDevice,
      beforeStart: () => c.retireUnconfirmed?.(candidateId, selected.nodeIds, actor) ?? Promise.resolve(),
      selection: device => ({ scope: 'client', nodeIds: [device.nodeId], targets: [], allLatest: true,
        installedOnly: true, mainRollout: true, mainRolloutParentId: selected.previewId,
        mainValidationNodeIds: selected.validationNodeIds, mainRolloutComponentIds: device.componentIds! }),
      saveRequest: (nodeId, requestId) => c.state.withStore(async () => {
        const saved = c.state.current.mainRollouts!.find(x => x.candidateId === candidate.id)!.batch!.devices.find(x => x.nodeId === nodeId)!
        if (saved.requestId && saved.requestId !== requestId) throw new HttpError(409, 'MAIN client request identity changed')
        saved.requestId = requestId; await c.state.save()
      }),
      assertPreview: (device, preview) => {
        const legacy = selected.batch!.originalRequestId === preview.id
        if (!legacy && (preview.selection.mainRolloutParentId !== selected.previewId
          || !isDeepStrictEqual(preview.selection.nodeIds, [device.nodeId]) || !isDeepStrictEqual(preview.selection.mainRolloutComponentIds, device.componentIds))) throw new Error('MAIN device request differs from frozen batch membership')
        if (preview.candidateId !== candidate.id || preview.createdBy !== actor.userId
          || preview.selection.autoConfirmCore || preview.selection.scope !== 'client' || !preview.selection.installedOnly || !preview.selection.mainRollout || !preview.selection.allLatest || preview.selection.targets.length || preview.selection.enableTargets?.length || preview.selection.latestTargets !== undefined
          || !isDeepStrictEqual(preview.selection.mainValidationNodeIds, selected.validationNodeIds)
          || preview.selection.nodeIds.some(id => !selected.nodeIds.includes(id))) throw new Error('MAIN device request authorization differs')
      },
      assertPlan: (device, preview) => assertMainRolloutPreview(candidate, preview, { candidateId,
        nodeIds: selected.batch!.originalRequestId === preview.id ? selected.nodeIds : [device.nodeId], validationNodeIds: selected.validationNodeIds }),
      retirementError: (node, requestId) => node.pluginRetirementReports?.find(report => report.requestId === requestId && report.candidateId === candidate.id)?.error,
    }, { previewId: selected.previewId!, nodeIds: selected.nodeIds, validationNodeIds: selected.validationNodeIds, batch: selected.batch! }, nodes, start, actor)
    return { ...result, candidateId }
  }
  return (candidateId: string, start: boolean, actor: AdminActor) => {
    if (busy) throw new HttpError(409, 'MAIN batch query or authorization is already in progress')
    return busy = run(candidateId, start, actor).finally(() => { busy = undefined })
  }
}

export async function advanceClientRollout(c: {
  preview: MainRolloutBatchCapabilities['preview']
  start: MainRolloutBatchCapabilities['start']
  record: MainRolloutBatchCapabilities['record']
  findDevice: MainRolloutBatchCapabilities['findDevice']
  beforeStart?(): Promise<void>
  selection(device: MainRolloutBatch['devices'][number]): DeploymentSelection
  saveRequest(nodeId: string, requestId: string): Promise<void>
  assertPreview(device: MainRolloutBatch['devices'][number], preview: StoredDeploymentPreview): void
  assertPlan(device: MainRolloutBatch['devices'][number], preview: StoredDeploymentPreview): void
  retirementError?(node: Node, requestId: string): string | undefined
  rejectInvalidInventory?: boolean
  terminalUnstartedWithdrawal?: boolean
}, rollout: { previewId: string; nodeIds: string[]; validationNodeIds: string[]; batch: MainRolloutBatch }, nodes: Node[], start: boolean, actor: AdminActor): Promise<Omit<MainRolloutBatchResult, 'candidateId'>> {
    const results: MainRolloutBatchResult['devices'] = []
    const failures: unknown[] = []
    if (start) try { await c.beforeStart?.() } catch (error) { failures.push(error) }
    let started = false
    const startedRequests = new Set<string>()
    const project = (device: MainRolloutBatch['devices'][number], requestId: string, record: Record, node: Node | undefined) => {
      const host = record.execution?.hosts.find(host => host.nodeId === device.nodeId)
      const plan = record.execution?.plan.hosts.find(host => host.nodeId === device.nodeId)
      const retirementError = node ? c.retirementError?.(node, requestId) : undefined
      const unresolved = record.execution?.errorHistory?.filter(error => !error.resolvedAt)
      const scopedError = unresolved?.findLast(error => error.targetNodeId === device.nodeId)?.message
      const parentError = !unresolved?.length ? record.execution?.error : undefined
      const error = retirementError ?? host?.error ?? scopedError ?? record.preview?.error ?? parentError
      const status = host && ['failed', 'rolled-back', 'superseded', 'revoked'].includes(host.phase) ? host.phase : retirementError ? 'failed' : error ? 'blocked'
        : host?.phase === 'completed' ? 'completed' : !record.execution ? record.preview?.authorizedAt ? 'queued' : 'ready'
          : node?.health === 'offline' ? 'deferred-offline' : plan?.retirement && !host?.retirementVerifiedAt ? node?.pluginRetirement ? 'retiring' : 'awaiting-client-update'
            : plan?.requiresConfirmation && !host?.receipt?.confirmed ? 'awaiting-confirmation' : host?.phase ?? 'unknown'
      return { nodeId: device.nodeId, requestId, status, ...(host?.receivedAt ? { receivedAt: host.receivedAt } : {}), ...(error ? { error } : {}) }
    }
    for (const device of rollout.batch.devices) {
      const node = nodes.find(n => n.id === device.nodeId)
      const blocked = (error: string) => results.push({ nodeId: device.nodeId, status: 'blocked', ...(device.requestId ? { requestId: device.requestId } : {}), error })
      const invalid = blocked
      if (device.rejected) {
        if (c.rejectInvalidInventory) results.push({ nodeId: device.nodeId, status: 'rejected', error: device.rejected })
        else blocked(device.rejected)
        continue
      }
      if (device.requestId) try {
        const record = await c.record(device.requestId), host = record.execution?.hosts.find(host => host.nodeId === device.nodeId)
        if (c.terminalUnstartedWithdrawal && !record.execution && record.preview && (record.preview.withdrawnAt || record.preview.supersededBy)) {
          c.assertPreview(device, record.preview)
          started ||= !!record.preview.authorizedAt
          results.push({ nodeId: device.nodeId, requestId: device.requestId, status: record.preview.supersededBy ? 'superseded' : 'revoked',
            error: 'original client request was withdrawn or superseded' })
          continue
        }
        if (host && ['completed', 'failed', 'rolled-back', 'superseded', 'revoked'].includes(host.phase)) {
          if (!record.preview) throw new Error('original device preview is missing')
          c.assertPreview(device, record.preview)
          if (record.preview.plan) c.assertPlan(device, record.preview)
          started ||= !!record.preview.authorizedAt
          results.push(project(device, device.requestId, record, node))
          continue
        }
      } catch (error) { failures.push(error); continue }
      if (!node || ['revoked', 'uninstalled'].includes(node.lifecycle ?? '') || !isControlPushEligibleNode(node)) { invalid('frozen client is no longer eligible'); continue }
      if (!device.componentIds || !Array.isArray(node.components)) { invalid('client inventory has no captured member selection'); continue }
      const core = node.components.find(x => x.id === 'client-core')
      if (!core?.installation?.enabled) { invalid('client Core installation identity is missing or disabled'); continue }
      let preview: StoredDeploymentPreview | undefined
      try {
        if (device.requestId) { preview = (await c.record(device.requestId)).preview ?? undefined; if (!preview) throw new Error('original MAIN device preview is missing') }
        else {
          preview = await c.findDevice(rollout.previewId, device.nodeId)
          if (!preview) preview = await c.preview(c.selection(device), actor)
          device.requestId = preview.id
          await c.saveRequest(device.nodeId, preview.id)
        }
        if (!preview) throw new Error('original MAIN device preview is missing')
        if (preview.id !== device.requestId) throw new Error('original MAIN device request identity differs')
        c.assertPreview(device, preview)
        started ||= !!preview.authorizedAt
        if (preview.withdrawnAt || preview.supersededBy) {
          if (c.terminalUnstartedWithdrawal && !(await c.record(preview.id)).execution) results.push({ nodeId: device.nodeId, requestId: preview.id,
            status: preview.supersededBy ? 'superseded' : 'revoked', error: 'original client request was withdrawn or superseded' })
          else blocked('original MAIN device request was withdrawn or superseded')
          continue
        }
        const affected = (id: string) => id === device.nodeId || id === 'server'
        const problems = [...(preview.selection.clientValidationMode === 'version' ? [] : preview.isolated ?? []).filter(x => x.nodeId === device.nodeId).map(x => x.reason),
          ...(preview.compatibilityWarnings ?? []).filter(x => affected(x.nodeId)).map(x => x.reason),
          ...(preview.rejectedTargets ?? []).filter(x => affected(x.nodeId)).map(x => x.reason),
          ...(preview.operationConflicts ?? []).filter(x => affected(x.nodeId)).map(x => `${x.componentId}: conflicting operation`),
          ...(preview.duplicateOperations ?? []).filter(x => affected(x.nodeId)).map(x => `${x.componentId}: existing operation owns this target`)]
        if (preview.error || preview.blockingReasons?.length || problems.length) { blocked([preview.error, ...(preview.blockingReasons ?? []), ...problems].filter(Boolean).join('; ')); continue }
        if (preview.plan) {
          c.assertPlan(device, preview)
        } else if (!preview.predecessorIds.length || preview.desiredTargets.some(h => h.nodeId === 'server' && h.targets.length)) throw new HttpError(409, 'MAIN device has no executable or queued intent')
        const changing = preview.plan?.hosts.some(h => h.nodeId === device.nodeId && (h.retirement || h.components.some(x => x.change)))
        if (preview.plan && !changing) { results.push({ nodeId: device.nodeId, requestId: preview.id, status: 'already-target' }); continue }
        const existing = await c.record(preview.id)
        const settled = existing.execution?.hosts.find(host => host.nodeId === device.nodeId)?.phase === 'completed'
        if (start && !settled && !startedRequests.has(preview.id)) { startedRequests.add(preview.id); await c.start(preview.id, actor); started = true }
        const requestId = preview.id
        const record = await c.record(requestId)
        if (!record.preview) throw new Error('original MAIN device preview is missing')
        results.push(project(device, requestId, record, node))
      } catch (error) {
        if (error instanceof HttpError && [400, 404, 409].includes(error.status)) blocked(error.message)
        else failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'MAIN batch has unresolved request errors; original device tasks are retained')
    for (const device of results) {
      const record = device.requestId ? await c.record(device.requestId) : undefined
      const host = record?.execution?.hosts.find(host => host.nodeId === device.nodeId)
      if (host?.receivedAt) device.receivedAt = host.receivedAt
      device.delivery = device.status === 'already-target' ? 'not-required' : device.receivedAt ? 'received' : ['rejected', 'revoked', 'cancelled', 'superseded', 'failed', 'rolled-back'].includes(device.status) ? 'not-received'
        : host && ['completed', 'failed', 'rolled-back', 'cancelled', 'revoked', 'superseded'].includes(host.phase) ? 'not-received'
          : nodes.find(node => node.id === device.nodeId)?.health === 'offline' ? 'pending-offline' : 'pending'
    }
    const failed = results.some(d => ['failed', 'rolled-back', 'revoked', 'rejected'].includes(d.status))
    const superseded = results.length > 0 && results.every(d => d.status === 'superseded')
    const blocked = results.filter(d => d.status === 'blocked').length
    const complete = results.every(d => ['completed', 'already-target'].includes(d.status))
    return { schemaVersion: 1, deploymentId: rollout.previewId, nodeIds: rollout.nodeIds, validationNodeIds: rollout.validationNodeIds,
      status: !results.length ? 'no-targets' : superseded ? 'superseded' : failed ? 'failed' : complete ? 'completed' : blocked === results.length ? 'blocked' : blocked ? 'partial' : 'pending', started, devices: results }
}
