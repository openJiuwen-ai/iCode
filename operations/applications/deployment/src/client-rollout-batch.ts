// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { releaseHost } from '../../../../engineering/release/contracts/release-dependencies.js'
import { releaseMetadataSha256 } from '../../../../engineering/release/src/release-combination.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { HttpError } from '../../../../framework/shared/http/request-contract.js'
import type { AttachedEndpointSummary, ClientRuntimeMode, ClientUpdateOwner } from '../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds } from '../../../devices/src/remote-headless.js'
import type { DeploymentSelection } from '../contracts/deployment-records.js'
import type { MainRolloutBatch, MainRolloutBatchResult } from './main-rollout-batch.js'
import type { ClientUpdateResult } from '../contracts/client-update.js'
import type { createClientUpdateDelivery } from './delivery/client-update-delivery.js'

export interface ClientRolloutInput {
  productReleaseId?: string
  requestKey: string
  requestExpiresAt: string
  selectionId: string
  releases: Array<{ componentId: string; version: string; sha256: string; metadataSha256: string }>
  nodeIds: string[]
}
export interface ClientRollout {
  id: string
  input: ClientRolloutInput
  actor: AdminActor
  catalogRevision: string
  releases?: ReleaseManifest[]
  deliveryProtocol?: 1
  clientUpdateId?: string
  validationNodeIds: string[]
  createdAt: string
  batch: MainRolloutBatch
  targets: Array<{ nodeId: string; targets: DeploymentSelection['targets'] }>
}
export type ClientRolloutResult = ClientUpdateResult & { schemaVersion: 1; deploymentId: string; nodeIds: string[]; validationNodeIds: string[]; selectionId: string; started: boolean; status: MainRolloutBatchResult['status']; devices: Array<ClientUpdateResult['devices'][number] & { delivery: 'prepared' | 'pending' | 'pending-offline' | 'not-required' | 'not-prepared' }> }
export interface ClientRolloutArchive {
  schemaVersion: 1
  rollout: ClientRollout
  result: ClientRolloutResult
  completedAt: string
  devices: Array<{ nodeId: string; requestId?: string; planId?: string; phase?: string; receivedAt?: string; error?: string; receipt?: import('../contracts/deployment-plan.js').HostPlanReceipt }>
}

export function checkedClientRolloutInput(value: unknown): ClientRolloutInput {
  const input = value as ClientRolloutInput
  const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  if (!input || Object.keys(input).filter(key => key !== 'productReleaseId').sort().join() !== 'nodeIds,releases,requestExpiresAt,requestKey,selectionId'
    || input.productReleaseId !== undefined && !hash(input.productReleaseId)
    || !hash(input.requestKey) || !hash(input.selectionId) || typeof input.requestExpiresAt !== 'string' || !Number.isFinite(Date.parse(input.requestExpiresAt))
    || !Array.isArray(input.nodeIds) || !input.nodeIds.length || input.nodeIds.length > 4096 || new Set(input.nodeIds).size !== input.nodeIds.length
    || input.nodeIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    || !Array.isArray(input.releases) || !input.releases.length || input.releases.length > 256 || new Set(input.releases.map(item => item?.componentId)).size !== input.releases.length
    || input.releases.some(item => !item || Object.keys(item).sort().join() !== 'componentId,metadataSha256,sha256,version'
      || typeof item.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(item.componentId) || typeof item.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version)
      || !hash(item.sha256) || !hash(item.metadataSha256))) throw new HttpError(400, 'invalid frozen client rollout selection')
  return input
}

export function createClientRolloutBatch(c: {
  allowed: boolean
  validationNodeIds: string[]
  excludedNodeIds: string[]
  now(): number
  catalog(references: ClientRolloutInput['releases']): Promise<{ revision: string; releases: ReleaseManifest[] }>
  nodes(): Promise<Array<{ id: string; health?: string; lifecycle?: string; runtimeMode?: ClientRuntimeMode; clientUpdateOwner?: ClientUpdateOwner; attachedEndpoints?: AttachedEndpointSummary[]; components?: Array<{ id: string; installation?: { enabled: boolean } }> }>>
  updates: Pick<ReturnType<typeof createClientUpdateDelivery>, 'preview' | 'run'>
  archive: { read(id: string): Promise<ClientRolloutArchive | undefined>; write(value: ClientRolloutArchive): Promise<void> }
  state: { readonly current: { clientRollouts?: ClientRollout[] }; withStore<T>(work: () => Promise<T>): Promise<T>; readStore<T>(work: () => Promise<T>): Promise<T>; save(): Promise<void> }
}) {
  const assertAllowed = () => { if (!c.allowed) throw new HttpError(409, 'archived client rollout is unavailable for this instance admission policy') }
  function assertOriginal(row: ClientRollout, actor: AdminActor, input?: ClientRolloutInput) {
    if (row.deliveryProtocol !== 1) throw new HttpError(409, 'legacy client rollout requires explicit reconciliation; no target is created')
    if (!isDeepStrictEqual(row.actor, actor) || input && !isDeepStrictEqual(row.input, input)) throw new HttpError(409, 'client rollout belongs to another actor or selection')
  }
  async function preview(raw: unknown, actor: AdminActor) {
    assertAllowed()
    const input = checkedClientRolloutInput(raw), id = sha256(Buffer.from(JSON.stringify({ requestKey: input.requestKey })))
    const previous = await c.state.readStore(async () => {
      const row = c.state.current.clientRollouts?.find(item => item.id === id)
      if (row) { assertOriginal(row, actor, input); return structuredClone(row) }
    })
    if (previous) return run(id, false, actor)
    const archived = await c.archive.read(id)
    if (archived) { assertOriginal(archived.rollout, actor, input); return run(id, false, actor) }
    if (Date.parse(input.requestExpiresAt) <= c.now() || Date.parse(input.requestExpiresAt) > c.now() + 86_400_000) throw new HttpError(409, 'client rollout creation expired or exceeds one day')
    if (input.nodeIds.some(id => c.excludedNodeIds.includes(id))) throw new HttpError(409, 'ordinary rollout cannot select fixed validation clients')
    assertControlPushEligibleNodeIds(input.nodeIds, await c.nodes())
    const catalog = await c.catalog(input.releases)
    const releases = input.releases.map(ref => {
      const release = catalog.releases.find(item => item.componentId === ref.componentId && item.version === ref.version)
      if (!release || release.sha256 !== ref.sha256 || releaseMetadataSha256(release) !== ref.metadataSha256) throw new HttpError(409, `frozen publication is missing, withdrawn or changed: ${ref.componentId}@${ref.version}`)
      return release
    })
    if (sha256(Buffer.from(JSON.stringify(releases))) !== input.selectionId) throw new HttpError(409, 'frozen environment selection identity differs')
    const clientReleases = releases.filter(item => ['core', 'resource'].includes(releaseHost(item.hostApi) ?? ''))
    if (!clientReleases.some(item => item.componentId === 'client-core')) throw new HttpError(409, 'frozen client Core is missing')
    const update = await c.updates.preview({ requestKey: sha256(Buffer.from(`client-rollout:${input.requestKey}`)), requestExpiresAt: input.requestExpiresAt,
      nodeIds: input.nodeIds, ...(input.productReleaseId ? { productReleaseId: input.productReleaseId } : {}), installedOnly: true, targets: clientReleases.map(({ componentId, version }) => ({ componentId, version })) }, actor)
    for (const ref of update.releases) {
      const frozen = input.releases.find(item => item.componentId === ref.componentId && item.version === ref.version)
      if (!frozen || !isDeepStrictEqual(frozen, ref)) throw new HttpError(409, 'client update escaped its frozen rollout publication set')
    }
    await c.state.withStore(async () => {
      const saved = c.state.current.clientRollouts?.find(item => item.id === id)
      if (saved) { assertOriginal(saved, actor, input); if (saved.clientUpdateId !== update.id) throw new Error('client rollout target identity differs'); return }
      if (Date.parse(input.requestExpiresAt) <= c.now()) throw new HttpError(409, 'client rollout creation expired')
      ;(c.state.current.clientRollouts ??= []).push({ id, input: structuredClone(input), actor: structuredClone(actor), deliveryProtocol: 1, clientUpdateId: update.id,
        catalogRevision: catalog.revision, validationNodeIds: [...c.validationNodeIds], createdAt: new Date(c.now()).toISOString(), targets: [],
        batch: { schemaVersion: 1, createdBy: actor.userId, devices: input.nodeIds.map(nodeId => ({ nodeId, componentIds: [] })) } })
      await c.state.save()
    })
    return run(id, false, actor)
  }
  async function run(id: string, start: boolean, actor: AdminActor): Promise<ClientRolloutResult> {
    assertAllowed()
    const archived = await c.archive.read(id)
    const row = await c.state.readStore(async () => structuredClone(c.state.current.clientRollouts?.find(item => item.id === id))) ?? archived?.rollout
    if (!row) throw new HttpError(404, 'client rollout not found')
    assertOriginal(row, actor)
    if (!row.clientUpdateId) throw new HttpError(409, 'original client target is unavailable')
    const update = await c.updates.run(row.clientUpdateId, start, actor), nodes = await c.nodes()
    const devices = update.devices.map(device => ({ ...device, delivery: device.status === 'already-target' ? 'not-required' as const
      : device.preparedAt ? 'prepared' as const : ['failed', 'rolled-back', 'cancelled', 'rejected', 'superseded'].includes(device.status) ? 'not-prepared' as const
        : nodes.find(node => node.id === device.nodeId)?.health === 'offline' ? 'pending-offline' as const : 'pending' as const }))
    const result: ClientRolloutResult = { ...update, devices, schemaVersion: 1, deploymentId: row.id, nodeIds: row.input.nodeIds, validationNodeIds: row.validationNodeIds, selectionId: row.input.selectionId,
      started: Boolean(update.authorizedAt), status: update.outcome === 'prepared' ? 'prepared' : update.outcome === 'failed' ? 'failed' : update.outcome === 'superseded' ? 'superseded' : update.outcome === 'partial' ? 'partial' : 'pending' }
    if (update.authorizedAt && devices.every(device => device.preparedAt || ['already-target', 'failed', 'rolled-back', 'cancelled', 'rejected', 'superseded'].includes(device.status))) {
      if (!archived) await c.archive.write({ schemaVersion: 1, rollout: row, result, completedAt: new Date(c.now()).toISOString(), devices: devices.map(device => ({ nodeId: device.nodeId, phase: device.status, error: device.error })) })
      await c.state.withStore(async () => { c.state.current.clientRollouts = c.state.current.clientRollouts?.filter(item => item.id !== id); await c.state.save() })
    }
    return result
  }
  return { preview, run }
}
