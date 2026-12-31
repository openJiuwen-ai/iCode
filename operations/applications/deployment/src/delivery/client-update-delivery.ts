// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { releaseMetadataSha256 } from '../../../../../engineering/release/src/release-combination.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import type { FleetNode } from '../../../../devices/src/fleet/index.js'
import { hasClientUpdateCapability, isControlPushEligibleNode } from '../../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds, REMOTE_HEADLESS_ROLLOUT_ERROR } from '../../../../devices/src/remote-headless.js'
import type { AppliedClientUpdates, ClientUpdateWindow, ClientUpdateInput, ClientUpdateReport, ClientUpdateResult, ClientUpdateRetryRecord, ClientUpdateRetryResult, ClientUpdateStaleReport, ClientUpdateTarget, ClientUpdateTargetUnchanged, KnownClientUpdateTarget } from '../../contracts/client-update.js'
import { clientUpdateReleaseError } from '../../../../../framework/client/updates/contracts/client-updates.js'
import { assertDeploymentRelease } from '../candidate-admission.js'
import type { InstallationPermit } from '../../../../../framework/client/updates/contracts/installation.js'
import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { readDeploymentReleaseSnapshot, storeDeploymentReleaseSnapshot, type DeploymentHistoryStore } from './deployment-history.js'
import type { ProductRelease } from '../../../../../engineering/release/contracts/product-release.js'
import { productVersionState, productMember } from '../../../../../engineering/release/contracts/product-release.js'
import { checkedReleaseCombination } from '../../../../../engineering/release/src/release-combination.js'

type ReleaseRef = ClientUpdateResult['releases'][number]
const clientUpdatePhases: readonly string[] = ['preparing', 'prepared', 'applying', 'applied', 'rolled-back', 'failed', 'cancelled']
const terminal = (phase: string | undefined) => ['applied', 'rolled-back', 'failed', 'cancelled'].includes(phase ?? '')
interface CompletedHop {
  targetId: string
  revision: number
  componentIds: string[]
  appliedAt: string
}
interface DeviceTarget {
  nodeId: string
  componentIds: string[]
  desiredComponentIds: string[]
  deferredExternalFeeds?: string[]
  completedHops?: CompletedHop[]
  targetId?: string
  revision?: number
  phase?: ClientUpdateReport['phase']
  preparedAt?: string
  appliedAt?: string
  error?: string
  rejected?: string
  staleReport?: ClientUpdateStaleReport
  retirement?: ClientUpdateTarget['retirement']
  executionAuthorizedAt?: string
  preparationRecoveries?: ClientUpdateRetryRecord[]
}
export interface StoredClientUpdate {
  productRelease?: ProductRelease
  id: string
  input: ClientUpdateInput
  actor: AdminActor
  createdAt: string
  authorizedAt?: string
  releaseSnapshotId: string
  catalogRevision: string
  candidateId?: string
  releases: ReleaseRef[]
  devices: DeviceTarget[]
  eligibilityError?: string
  executor?: ReleaseRef
}
export interface ClientUpdateState {
  clientUpdates?: StoredClientUpdate[]
  clientUpdateLatest?: Array<{ nodeId: string; revision: number; targetId: string; requestId: string }>
}
const targetIdentity = (row: Pick<StoredClientUpdate, 'id' | 'releaseSnapshotId' | 'executor'>, device: DeviceTarget, revision: number) => sha256(Buffer.from(JSON.stringify({
  requestId: row.id, nodeId: device.nodeId, revision, releaseSnapshotId: row.releaseSnapshotId, componentIds: device.componentIds, ...(device.retirement ? { retirement: device.retirement } : {}),
  ...(row.executor ? { executor: row.executor } : {}),
  ...('productRelease' in row ? { productReleaseId: (row as StoredClientUpdate).productRelease?.id } : {}),
})))
function checkedStoredClientUpdateInput(raw: unknown): ClientUpdateInput {
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'installedOnly')) {
    const record = raw as Record<string, unknown>
    if (typeof record.installedOnly !== 'boolean') throw new HttpError(400, 'invalid client update selection')
    const { installedOnly: _legacyInstalledOnly, ...rest } = record
    return checkedClientUpdateInput(rest)
  }
  return checkedClientUpdateInput(raw)
}
function checkedStoredUpdate(row: StoredClientUpdate): StoredClientUpdate {
  const hash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  const input = checkedStoredClientUpdateInput(row?.input)
  if (row?.input && Object.hasOwn(row.input, 'installedOnly')) {
    delete (row.input as unknown as Record<string, unknown>).installedOnly
  }
  if (row.productRelease && (checkedReleaseCombination(row.productRelease).product?.role !== 'client' || row.productRelease.id !== input.productReleaseId)
    || input.productReleaseId && !row.productRelease) throw new Error('stored client product baseline differs from request')
  if (row.id !== sha256(Buffer.from(JSON.stringify({ clientUpdateRequest: input.requestKey }))) || !hash(row.releaseSnapshotId) || !hash(row.catalogRevision)
    || !row.actor || typeof row.actor.userId !== 'string' || !['session', 'automation-token'].includes(row.actor.type)
    || !Array.isArray(row.releases) || new Set(row.releases.map(ref => ref.componentId)).size !== row.releases.length
    || row.releases.some(ref => !hash(ref.sha256) || !hash(ref.metadataSha256) || typeof ref.componentId !== 'string' || typeof ref.version !== 'string')
    || row.executor !== undefined && (row.executor.componentId !== 'client-installer' || typeof row.executor.version !== 'string' || !hash(row.executor.sha256) || !hash(row.executor.metadataSha256))
    || !Array.isArray(row.devices) || !isDeepStrictEqual(row.devices.map(device => device.nodeId), input.nodeIds)
    || row.devices.some(device => !Array.isArray(device.componentIds) || !Array.isArray(device.desiredComponentIds)
      || new Set(device.componentIds).size !== device.componentIds.length || new Set(device.desiredComponentIds).size !== device.desiredComponentIds.length
      || [...device.componentIds, ...device.desiredComponentIds, ...(device.deferredExternalFeeds ?? [])].some(id => !row.releases.some(ref => ref.componentId === id))
      || device.deferredExternalFeeds !== undefined && (!Array.isArray(device.deferredExternalFeeds) || !device.deferredExternalFeeds.length
        || new Set(device.deferredExternalFeeds).size !== device.deferredExternalFeeds.length
        || device.deferredExternalFeeds.some(id => typeof id !== 'string' || device.componentIds.includes(id)))
      || device.completedHops !== undefined && (!Array.isArray(device.completedHops) || device.completedHops.length > 4
        || device.completedHops.some((hop, index, history) => !hop || !hash(hop.targetId) || !Number.isSafeInteger(hop.revision) || hop.revision < 1
          || hop.revision >= (device.revision ?? 0) || index > 0 && hop.revision <= history[index - 1]!.revision
          || !Array.isArray(hop.componentIds) || new Set(hop.componentIds).size !== hop.componentIds.length
          || hop.componentIds.some(id => !row.releases.some(ref => ref.componentId === id))
          || !Number.isFinite(Date.parse(hop.appliedAt))))
      || device.staleReport !== undefined && (device.staleReport === null || !clientUpdatePhases.includes(device.staleReport.phase)
        || typeof device.staleReport.receivedAt !== 'string' || !Number.isFinite(Date.parse(device.staleReport.receivedAt))
        || device.staleReport.error !== undefined && (typeof device.staleReport.error !== 'string' || !device.staleReport.error || device.staleReport.error.length > 4096))
      || device.preparationRecoveries !== undefined && (!Array.isArray(device.preparationRecoveries) || device.preparationRecoveries.length > 16
        || device.preparationRecoveries.some((item, index, history) => !item || !Number.isSafeInteger(item.revision) || item.revision < 1
          || item.revision >= (device.revision ?? 0) || index > 0 && item.revision <= history[index - 1]!.revision
          || item.targetId !== targetIdentity(row, device, item.revision) || typeof item.error !== 'string' || !item.error || item.error.length > 4096
          || item.phase !== undefined && !['failed', 'rolled-back'].includes(item.phase)
          || item.initiator !== undefined && !['admin', 'device'].includes(item.initiator)
          || typeof item.reason !== 'string' || !item.reason.trim() || item.reason.length > 1024 || !Number.isFinite(Date.parse(item.recoveredAt))))
      || (device.targetId === undefined) !== (device.revision === undefined)
      || device.targetId !== undefined && (!row.authorizedAt || !Number.isSafeInteger(device.revision) || device.revision! < 1 || device.targetId !== targetIdentity(row, device, device.revision!)))) throw new Error('invalid stored client update identity')
  return row
}
export function checkedClientUpdateInput(raw: unknown): ClientUpdateInput {
  const input = raw as ClientUpdateInput
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['requestKey', 'requestExpiresAt', 'nodeIds', 'targets', 'validation', 'productReleaseId', 'testRetirements'].includes(key))
    || input.productReleaseId !== undefined && !/^[a-f0-9]{64}$/.test(input.productReleaseId)
    || typeof input.requestKey !== 'string' || !/^[a-f0-9]{64}$/.test(input.requestKey) || typeof input.requestExpiresAt !== 'string' || !Number.isFinite(Date.parse(input.requestExpiresAt))
    || input.validation !== undefined && input.validation !== true || !Array.isArray(input.nodeIds) || !input.nodeIds.length || input.nodeIds.length > 4096
    || new Set(input.nodeIds).size !== input.nodeIds.length || input.nodeIds.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id))
    || !Array.isArray(input.targets) || !input.targets.length || input.targets.length > 256 || new Set(input.targets.map(item => item?.componentId)).size !== input.targets.length
    || input.targets.some(item => !item || Object.keys(item).sort().join() !== 'componentId,version' || typeof item.componentId !== 'string' || !/^[a-z][a-z0-9-]{0,127}$/.test(item.componentId)
      || typeof item.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(item.version))) throw new HttpError(400, 'invalid client update selection')
  if (input.testRetirements !== undefined) {
    let declarations: NonNullable<ClientUpdateInput['testRetirements']>
    try { declarations = checkedPluginRetirements(input.testRetirements, new Set(input.targets.map(target => target.componentId))) }
    catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'invalid TEST client retirements') }
    if (!input.validation || !declarations.length || declarations.some(item => item.host !== 'core')) throw new HttpError(400, 'invalid dedicated TEST client retirements')
  }
  return structuredClone(input)
}

function checkedKnownTarget(raw: unknown): KnownClientUpdateTarget | undefined {
  if (raw === undefined) return undefined
  const input = raw as KnownClientUpdateTarget
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !['id', 'revision', 'refreshUrls'].includes(key))
    || typeof input.id !== 'string' || !/^[a-f0-9]{64}$/.test(input.id)
    || !Number.isSafeInteger(input.revision) || input.revision < 1
    || input.refreshUrls !== undefined && input.refreshUrls !== true) {
    throw new HttpError(400, 'invalid known client update target')
  }
  return input
}

export async function frozenClientDownload(store: ClientUpdateState & DeploymentHistoryStore, digest: string): Promise<ReleaseManifest | undefined> {
  const latestList = store.clientUpdateLatest ?? []
  if (!latestList.length) return undefined
  const rowsById = new Map((store.clientUpdates ?? []).map(item => [item.id, item]))
  const checkedRows = new Set<string>()
  const devicesByRow = new Map<string, Map<string, DeviceTarget>>()
  const refsByRow = new Map<string, Map<string, ReleaseRef>>()
  for (const latest of latestList) {
    const row = rowsById.get(latest.requestId)
    if (!row?.authorizedAt || row.eligibilityError) continue
    let refByDigest = refsByRow.get(row.id)
    if (!refByDigest) {
      refByDigest = new Map<string, ReleaseRef>()
      for (const item of row.releases) refByDigest.set(item.sha256, item)
      if (row.executor) refByDigest.set(row.executor.sha256, row.executor)
      refsByRow.set(row.id, refByDigest)
    }
    const ref = refByDigest.get(digest)
    if (!ref) continue
    if (!checkedRows.has(row.id)) {
      devicesByRow.set(row.id, new Map(row.devices.map(item => [item.nodeId, item])))
      checkedRows.add(row.id)
    }
    const device = devicesByRow.get(row.id)?.get(latest.nodeId)
    if (!device || device.targetId !== latest.targetId || terminal(device.phase)) continue
    if (ref !== row.executor && !device.componentIds.includes(ref.componentId)) continue
    const snapshot = await readDeploymentReleaseSnapshot(store, row)
    const release = snapshot.releases.find(item => item.componentId === ref.componentId && item.version === ref.version)
    if (!release || release.sha256 !== digest || releaseMetadataSha256(release) !== ref.metadataSha256) throw new Error('frozen client download snapshot differs')
    return structuredClone(release)
  }
}

export function createClientUpdateDelivery(c: {
  purpose: 'dev' | 'main' | 'prod'
  validationNodeIds: readonly string[]
  excludedNodeIds: readonly string[]
  now(): number
  state: { readonly current: ClientUpdateState & DeploymentHistoryStore & { nodes: FleetNode[] }; readStore<T>(work: () => Promise<T>): Promise<T>; withStore<T>(work: () => Promise<T>): Promise<T>; save(): Promise<void> }
  admit(input: ClientUpdateInput, actor: AdminActor): Promise<{ catalogRevision: string; candidateId?: string; releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[]; hosts: Array<{ nodeId: string; releases: ReleaseManifest[]; desiredReleases?: ReleaseManifest[]; deferredExternalFeeds?: string[]; deferredReleases?: ReleaseManifest[]; retirement?: ClientUpdateTarget['retirement']; error?: string }>; assertCurrent(): Promise<void> }>
  eligible(references: Array<{ componentId: string; version: string }>, candidateId?: string): Promise<ReleaseManifest[]>
  artifactUrl(release: ReleaseManifest): string
  publishArtifacts?(releases: ReleaseManifest[]): Promise<void>
  resolveArtifactUrls?(releases: ReleaseManifest[]): Promise<Record<string, string>>
  productRelease?(id: string): Promise<ProductRelease>
  disabledComponentIds?(): readonly string[]
  archive: { read(id: string): Promise<StoredClientUpdate | undefined>; readTarget(targetId: string): Promise<StoredClientUpdate | undefined>; write(row: StoredClientUpdate): Promise<void> }
}) {
  if (c.state.current.clientUpdates !== undefined && !Array.isArray(c.state.current.clientUpdates)
    || c.state.current.clientUpdateLatest !== undefined && !Array.isArray(c.state.current.clientUpdateLatest)) throw new Error('invalid stored client update state')
  for (const row of c.state.current.clientUpdates ?? []) checkedStoredUpdate(row)
  const retainedLatest = c.state.current.clientUpdateLatest ?? []
  if (new Set(retainedLatest.map(item => item.nodeId)).size !== retainedLatest.length || retainedLatest.some(item => !Number.isSafeInteger(item.revision) || item.revision < 1
    || !(c.state.current.clientUpdates ?? []).some(row => row.id === item.requestId && row.devices.some(device => device.nodeId === item.nodeId && device.targetId === item.targetId && device.revision === item.revision))
    || (c.state.current.clientUpdates ?? []).some(row => row.devices.some(device => device.nodeId === item.nodeId && (device.revision ?? 0) > item.revision)))
    || (c.state.current.clientUpdates ?? []).some(row => row.devices.some(device => device.revision && !retainedLatest.some(item => item.nodeId === device.nodeId && item.revision >= device.revision!)))) throw new Error('invalid stored client update revision')
  const at = () => new Date(c.now()).toISOString()
  const requests = () => c.state.current.clientUpdates ??= []
  const latest = () => c.state.current.clientUpdateLatest ??= []
  const find = (id: string) => { const row = requests().find(item => item.id === id); if (!row) throw new HttpError(404, 'client update not found'); return row }
  const replacesPending = (nodeId: string) => {
    const previous = latest().find(item => item.nodeId === nodeId)
    const phase = previous && requests().find(row => row.id === previous.requestId)?.devices.find(device => device.nodeId === nodeId)?.phase
    return Boolean(previous && !terminal(phase))
  }
  const deliveredReleases = (host: { nodeId: string; releases: ReleaseManifest[]; desiredReleases?: ReleaseManifest[]; retirement?: ClientUpdateTarget['retirement'] }) =>
    replacesPending(host.nodeId) || host.retirement ? host.desiredReleases ?? host.releases : host.releases
  const assertOwner = (row: StoredClientUpdate, actor: AdminActor) => {
    if (!isDeepStrictEqual(row.actor, actor)) throw new HttpError(403, `client update belongs to another actor: ${row.actor.userId}`)
  }
  async function archiveInactive() {
    const inactive = requests().filter(row => !row.authorizedAt && Date.parse(row.input.requestExpiresAt) <= c.now()
      || !latest().some(item => item.requestId === row.id) && row.authorizedAt && row.devices.every(device => device.phase !== 'applying' || device.staleReport && terminal(device.staleReport.phase)))
    for (const row of inactive) await c.archive.write(structuredClone(row))
    if (inactive.length) c.state.current.clientUpdates = requests().filter(row => !inactive.includes(row))
    return inactive.length > 0
  }
  const assertScope = (input: ClientUpdateInput) => {
    assertControlPushEligibleNodeIds(input.nodeIds, c.state.current.nodes)
    if (input.testRetirements && c.purpose !== 'dev') throw new HttpError(409, 'TEST retirement requires a development instance')
    if (input.validation) {
      if (c.purpose === 'prod' || input.nodeIds.length !== 1 || c.purpose === 'main' && !input.nodeIds.every(id => c.validationNodeIds.includes(id))) throw new HttpError(409, 'validation update requires the dedicated validation client')
    } else if (input.nodeIds.some(id => c.excludedNodeIds.includes(id))) throw new HttpError(409, 'ordinary client update cannot select fixed validation clients')
  }
  const assertExpiry = (input: ClientUpdateInput) => { if (Date.parse(input.requestExpiresAt) <= c.now() || Date.parse(input.requestExpiresAt) > c.now() + 86_400_000) throw new HttpError(409, 'client update authorization expired or exceeds one day; query the original request') }
  function project(row: StoredClientUpdate): ClientUpdateResult {
    const devices: ClientUpdateResult['devices'] = row.devices.map(device => {
      const superseded = device.targetId && latest().find(item => item.nodeId === device.nodeId)?.targetId !== device.targetId
      const current = latest().find(item => item.nodeId === device.nodeId)
      const currentPhase = current && requests().find(item => item.id === current.requestId)?.devices.find(item => item.nodeId === device.nodeId)?.phase
      const replacesPending = !row.authorizedAt && device.desiredComponentIds.length && current && !terminal(currentPhase)
      const stale = device.staleReport !== undefined && terminal(device.staleReport.phase) && !terminal(device.phase)
      const status: ClientUpdateResult['devices'][number]['status'] = device.rejected ? 'rejected' : !device.componentIds.length && !device.retirement && !replacesPending && !row.productRelease ? 'already-target' : !row.authorizedAt ? 'preview'
        : stale ? 'superseded'
          : superseded && !terminal(device.phase) && device.phase !== 'applying' ? 'superseded' : device.phase ?? 'pending'
      return { nodeId: device.nodeId, status, ...(device.targetId ? { targetId: device.targetId, revision: device.revision } : {}),
        ...(device.preparedAt ? { preparedAt: device.preparedAt } : {}), ...(device.appliedAt ? { appliedAt: device.appliedAt } : {}),
        ...(device.staleReport ? { staleReport: { ...device.staleReport } } : {}),
        ...(device.preparationRecoveries?.length ? { retries: structuredClone(device.preparationRecoveries) } : {}),
        ...(device.deferredExternalFeeds?.length ? { deferredExternalFeeds: [...device.deferredExternalFeeds] } : {}),
        ...(device.error || device.rejected || row.eligibilityError ? { error: device.error ?? device.rejected ?? row.eligibilityError } : {}) }
    })
    const failed = devices.filter(item => item.status !== 'superseded' && (['failed', 'rolled-back', 'cancelled', 'rejected'].includes(item.status) || Boolean(item.error)))
    const supersededCount = devices.filter(item => item.status === 'superseded').length
    const prepared = !failed.length && devices.every(item => item.status === 'already-target' || item.preparedAt)
    const outcome: ClientUpdateResult['outcome'] = !row.authorizedAt ? 'preview'
      : failed.length === devices.length ? 'failed'
        : failed.length ? 'partial'
          : supersededCount === devices.length ? 'superseded'
            : supersededCount ? 'partial'
              : prepared ? 'prepared' : 'pending'
    return { id: row.id, ownerUserId: row.actor.userId, createdAt: row.createdAt, ...(row.productRelease ? { productRelease: row.productRelease } : {}), selection: structuredClone(row.input), releases: structuredClone(row.releases), releaseSnapshotId: row.releaseSnapshotId, catalogRevision: row.catalogRevision,
      ...(row.authorizedAt ? { authorizedAt: row.authorizedAt } : {}), devices, outcome }
  }
  async function manifests(row: StoredClientUpdate): Promise<ReleaseManifest[]> {
    const snapshot = await readDeploymentReleaseSnapshot(c.state.current, row)
    return row.releases.map(ref => {
      const release = snapshot.releases.find(item => item.componentId === ref.componentId && item.version === ref.version)
      if (!release || release.sha256 !== ref.sha256 || releaseMetadataSha256(release) !== ref.metadataSha256) throw new Error('client update snapshot reference differs')
      return release
    })
  }
  async function executorManifest(row: StoredClientUpdate) {
    if (!row.executor) return
    const snapshot = await readDeploymentReleaseSnapshot(c.state.current, row)
    const executor = snapshot.releases.find(release => release.componentId === row.executor!.componentId && release.version === row.executor!.version)
    if (!executor || executor.sha256 !== row.executor.sha256 || releaseMetadataSha256(executor) !== row.executor.metadataSha256) throw new Error('client executor differs from frozen release snapshot')
    return executor
  }
  async function preview(raw: unknown, actor: AdminActor): Promise<ClientUpdateResult> {
    const input = checkedClientUpdateInput(raw), id = sha256(Buffer.from(JSON.stringify({ clientUpdateRequest: input.requestKey })))
    const previous = await c.state.readStore(async () => {
      const row = requests().find(item => item.id === id)
      if (!row) return undefined
      assertOwner(row, actor)
      if (!isDeepStrictEqual(row.input, input)) throw new HttpError(409, 'client update request selection differs')
      return project(row)
    })
    if (previous) return previous
    const archivedRaw = await c.archive.read(id), archived = archivedRaw && checkedStoredUpdate(archivedRaw)
    if (archived) {
      assertOwner(archived, actor)
      if (!isDeepStrictEqual(archived.input, input)) throw new HttpError(409, 'client update request selection differs')
      return c.state.readStore(async () => project(archived))
    }
    assertScope(input); assertExpiry(input)
    const productRelease = input.productReleaseId ? await c.productRelease?.(input.productReleaseId) : undefined
    if (input.productReleaseId && (!productRelease || productRelease.product.role !== 'client')) throw new HttpError(409, 'verified client product release is unavailable')
    if (productRelease && productRelease.product.requiredComponentIds.some(id => !input.targets.some(target => target.componentId === id))) {
      throw new HttpError(409, 'client targets differ from product baseline')
    }
    const admitted = await c.admit(input, actor)
    if (productRelease) {
      const expected = productRelease.members.filter(member => productMember('client', member))
      for (const target of input.targets) {
        const resolved = admitted.releases.find(release => release.componentId === target.componentId && release.version === target.version)
        const externalSignedFeed = resolved !== undefined && resolved.npmArtifact === undefined && resolved.sourceKind === 'teams' && typeof resolved.publisher === 'string'
        if (externalSignedFeed) continue
        if (!expected.some(member => member.componentId === target.componentId && member.version === target.version)) {
          throw new HttpError(409, 'client targets differ from product baseline')
        }
      }
    }
    return c.state.withStore(async () => {
      const previous = requests().find(item => item.id === id)
      if (previous) { assertOwner(previous, actor); if (!isDeepStrictEqual(previous.input, input)) throw new HttpError(409, 'client update request selection differs'); return project(previous) }
      assertScope(input); assertExpiry(input); await admitted.assertCurrent()
      const requestedInstaller = input.targets.find(target => target.componentId === 'client-installer')
      const installers = admitted.releases.filter(release => release.componentId === 'client-installer')
      const executor = requestedInstaller
        ? installers.find(release => release.version === requestedInstaller.version)
        : installers.sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
      if (requestedInstaller && !executor) throw new HttpError(409, 'requested client installer is unavailable')
      for (const host of admitted.hosts) {
        const releases = deliveredReleases(host)
        const deferredReleases = host.deferredReleases ?? []
        if (!host.error && (releases.length || host.retirement)) host.error = clientUpdateReleaseError(releases)
        if (!host.error && deferredReleases.length) host.error = clientUpdateReleaseError(deferredReleases)
        if (executor && !host.error) {
          const allDesired = [...(host.desiredReleases ?? releases), ...deferredReleases]
          const incompatible = allDesired.find(item => item.uiApi && Number(item.uiApi) >= 5 && !executor.supportedUiApis?.includes(item.uiApi))
          if (incompatible) host.error = `client-installer@${executor.version} cannot validate ${incompatible.componentId} UI API ${incompatible.uiApi}`
          else if (executor.windowsEnvHelperProtocol !== 1) {
            const envConsumer = allDesired.find(item => item.requiresWindowsEnvHelperProtocol === 1)
            if (envConsumer) host.error = `client-installer@${executor.version} does not support windowsEnvHelperProtocol 1 required by ${envConsumer.componentId}@${envConsumer.version}`
          }
        }
        if (productRelease && !host.error) {
          const actual = c.state.current.nodes.find(node => node.id === host.nodeId)?.components ?? []
          const delivered = new Map([...releases, ...deferredReleases].map(release => [release.componentId, release]))
          const projected: Array<Parameters<typeof productVersionState>[1][number]> = actual.map(component => {
            const release = delivered.get(component.id)
            return release ? { ...component, version: release.version, installation: { version: release.version, artifactSha256: release.sha256, enabled: true } } : component
          })
          for (const release of delivered.values()) if (!projected.some(component => component.id === release.componentId)) projected.push({ id: release.componentId, version: release.version, installation: { version: release.version, artifactSha256: release.sha256, enabled: true } })
          const membership = productVersionState({ release: productRelease, deploymentId: id }, projected, { disabledComponentIds: c.disabledComponentIds?.() })
          if (membership.status !== 'verified') host.error = `product baseline is incomplete: ${membership.differences.join(', ')}`
        }
      }
      const snapshot = storeDeploymentReleaseSnapshot(c.state.current, admitted.catalogRevision, admitted.releases, admitted.baselineReleases, at())
      const selected = new Map([
        ...input.targets.map(target => admitted.releases.find(release => release.componentId === target.componentId && release.version === target.version)!),
        ...admitted.hosts.flatMap(host => [...host.releases, ...(host.deferredReleases ?? [])]),
      ].map(release => [release.componentId, release]))
      const row: StoredClientUpdate = { id, input, ...(productRelease ? { productRelease } : {}), actor: structuredClone(actor), createdAt: at(), releaseSnapshotId: snapshot.id, catalogRevision: admitted.catalogRevision, ...(admitted.candidateId ? { candidateId: admitted.candidateId } : {}),
        releases: [...selected.values()].map(release => ({ componentId: release.componentId, version: release.version, sha256: release.sha256, metadataSha256: releaseMetadataSha256(release) })),
        devices: admitted.hosts.map(host => ({ nodeId: host.nodeId, componentIds: host.releases.map(release => release.componentId), desiredComponentIds: (host.desiredReleases ?? host.releases).map(release => release.componentId), ...(host.deferredExternalFeeds?.length ? { deferredExternalFeeds: [...host.deferredExternalFeeds] } : {}), ...(host.retirement ? { retirement: structuredClone(host.retirement) } : {}), ...(host.error ? { rejected: host.error } : {}) })) }
      if (executor) row.executor = { componentId: executor.componentId, version: executor.version, sha256: executor.sha256, metadataSha256: releaseMetadataSha256(executor) }
      requests().push(row); await archiveInactive(); await c.state.save(); return project(row)
    })
  }
  async function run(id: string, start: boolean, actor: AdminActor): Promise<ClientUpdateResult> {
    const original = await c.state.readStore(async () => { const row = requests().find(item => item.id === id); return row && structuredClone(row) }) ?? await c.archive.read(id)
    if (!original) throw new HttpError(404, 'client update not found')
    checkedStoredUpdate(original)
    if (start) assertOwner(original, actor)
    if (!await c.state.readStore(async () => requests().some(row => row.id === id))) {
      if (start && !original.authorizedAt) throw new HttpError(409, 'client update authorization expired; original request was not authorized')
      return c.state.readStore(async () => project(original))
    }
    if (!start || original.authorizedAt) return c.state.readStore(async () => project(find(id)))
    assertScope(original.input); assertExpiry(original.input)
    const frozen = await c.state.readStore(async () => manifests(original))
    const admitted = await c.admit(original.input, actor)
    if (admitted.candidateId !== original.candidateId) throw new HttpError(409, 'frozen client candidate changed since preview')
    for (const release of frozen) {
      const current = admitted.releases.find(item => item.componentId === release.componentId && item.version === release.version)
      if (!current) throw new HttpError(409, 'frozen client publication was withdrawn')
      assertDeploymentRelease(release, current)
    }
    const executor = await c.state.readStore(async () => executorManifest(original))
    if (executor) {
      const current = admitted.releases.find(release => release.componentId === executor.componentId && release.version === executor.version)
      if (!current) throw new HttpError(409, 'frozen client installer publication was withdrawn')
      assertDeploymentRelease(executor, current)
    }
    if (c.publishArtifacts) {
      const toPublish = new Map<string, ReleaseManifest>()
      for (const release of frozen) toPublish.set(release.sha256, release)
      if (executor) toPublish.set(executor.sha256, executor)
      if (toPublish.size > 0) await c.publishArtifacts([...toPublish.values()])
    }
    return c.state.withStore(async () => {
      const row = find(id); assertOwner(row, actor)
      if (row.authorizedAt) return project(row)
      assertScope(row.input); assertExpiry(row.input); await admitted.assertCurrent()
      for (const host of admitted.hosts) if ((host.desiredReleases ?? host.releases).some(release => !row.devices.find(item => item.nodeId === host.nodeId)?.desiredComponentIds.includes(release.componentId)
        || !row.releases.some(ref => ref.componentId === release.componentId && ref.version === release.version && ref.sha256 === release.sha256 && ref.metadataSha256 === releaseMetadataSha256(release)))) host.error = 'client target changed since preview'
      row.authorizedAt = at()
      for (const device of row.devices) {
        const active = admitted.hosts.find(host => host.nodeId === device.nodeId)!
        const releases = deliveredReleases(active)
        const releaseError = releases.length || active.retirement ? clientUpdateReleaseError(releases) : undefined
        if (device.rejected || active.error || releaseError) { device.rejected ??= active.error ?? releaseError; continue }
        if (!isDeepStrictEqual(device.retirement, active.retirement)) { device.rejected = 'frozen client retirement changed since preview'; continue }
        if (!isDeepStrictEqual(device.deferredExternalFeeds ?? [], active.deferredExternalFeeds ?? [])) {
          device.rejected = 'deferred external feeds changed since preview'
          continue
        }
        device.componentIds = releases.map(release => release.componentId)
        if (!device.componentIds.length && !device.retirement) {
          if (!row.productRelease) continue
          const actual = c.state.current.nodes.find(node => node.id === device.nodeId)?.components ?? []
          const membership = productVersionState({ release: row.productRelease, deploymentId: row.id }, actual, { disabledComponentIds: c.disabledComponentIds?.() })
          if (membership.status !== 'verified') {
            device.rejected = `refusing empty target while device is not at target product baseline: ${membership.differences.join(', ')}`
            continue
          }
        }
        const revision = (latest().find(item => item.nodeId === device.nodeId)?.revision ?? 0) + 1
        if (!Number.isSafeInteger(revision)) throw new Error('client update revision exhausted')
        const targetId = targetIdentity(row, device, revision)
        device.targetId = targetId; device.revision = revision
        c.state.current.clientUpdateLatest = latest().filter(item => item.nodeId !== device.nodeId)
        latest().push({ nodeId: device.nodeId, revision, targetId, requestId: row.id })
      }
      await archiveInactive(); await c.state.save(); return project(row)
    })
  }
  const MAX_UPDATE_RETRIES = 16
  async function verifyRetryEligibility(original: StoredClientUpdate, nodeId: string, actor: AdminActor) {
    const retryInput: ClientUpdateInput = { ...original.input, nodeIds: [nodeId] }
    const frozen = await c.state.readStore(async () => manifests(original))
    const executor = await c.state.readStore(async () => executorManifest(original))
    const allFrozen = [...frozen, ...(executor ? [executor] : [])]
    const liveEligible = await c.eligible(
      allFrozen.map(release => ({ componentId: release.componentId, version: release.version })),
      original.candidateId,
    )
    for (const release of allFrozen) {
      const current = liveEligible.find(item => item.componentId === release.componentId && item.version === release.version)
      if (!current) throw new HttpError(409, `original client publication was withdrawn: ${release.componentId}@${release.version}`)
      assertDeploymentRelease(release, current)
    }
    const admitted = await c.admit(retryInput, actor)
    if (admitted.candidateId !== original.candidateId) throw new HttpError(409, 'original client candidate changed')
    for (const release of allFrozen) {
      const current = admitted.releases.find(item => item.componentId === release.componentId && item.version === release.version)
      if (!current) throw new HttpError(409, `original client publication was withdrawn: ${release.componentId}@${release.version}`)
      assertDeploymentRelease(release, current)
    }
    if (original.productRelease && !isDeepStrictEqual(await c.productRelease?.(original.productRelease.id), original.productRelease)) {
      throw new HttpError(409, 'original product identity changed')
    }
    if (c.publishArtifacts && allFrozen.length > 0) {
      const toPublish = new Map<string, ReleaseManifest>()
      for (const release of allFrozen) toPublish.set(release.sha256, release)
      await c.publishArtifacts([...toPublish.values()])
    }
    return { admitted, retryInput }
  }
  function commitDeviceRetry(
    row: StoredClientUpdate,
    device: DeviceTarget,
    latestTarget: { nodeId: string; revision: number; targetId: string; requestId: string },
    admittedHost: { nodeId: string; releases: ReleaseManifest[]; desiredReleases?: ReleaseManifest[]; retirement?: ClientUpdateTarget['retirement']; error?: string } | undefined,
    reason: string,
    initiator: 'admin' | 'device',
  ) {
    if (device.phase !== 'failed' && device.phase !== 'rolled-back' || device.appliedAt) {
      throw new HttpError(409, 'only a failed or rolled-back client update can be retried')
    }
    if ((device.preparationRecoveries?.length ?? 0) >= MAX_UPDATE_RETRIES) {
      throw new HttpError(409, 'client update retry limit reached')
    }
    if (!admittedHost || admittedHost.error) {
      throw new HttpError(409, admittedHost?.error ?? 'original client installation scope changed')
    }
    if (!isDeepStrictEqual(admittedHost.retirement, device.retirement)
      || !isDeepStrictEqual((admittedHost.desiredReleases ?? admittedHost.releases).map(release => release.componentId).sort(), [...device.desiredComponentIds].sort())
      || !isDeepStrictEqual(admittedHost.releases.map(release => release.componentId).sort(), [...device.componentIds].sort())) {
      throw new HttpError(409, 'original client installation scope changed')
    }
    if (!device.componentIds.length && !device.retirement) {
      if (!row.productRelease) throw new HttpError(409, 'client is already at the target version')
      const actual = c.state.current.nodes.find(node => node.id === device.nodeId)?.components ?? []
      const membership = productVersionState({ release: row.productRelease, deploymentId: row.id }, actual)
      if (membership.status !== 'verified') {
        throw new HttpError(409, `refusing empty target while device is not at target product baseline: ${membership.differences.join(', ')}`)
      }
    }
    const previousTargetId = device.targetId!
    const previousRevision = device.revision!
    const previousError = (device.error ?? (device.phase === 'rolled-back' ? 'client update rolled back' : 'client update failed')).slice(0, 4096)
    const revision = latestTarget.revision + 1
    if (!Number.isSafeInteger(revision)) throw new Error('client update revision exhausted')
    device.preparationRecoveries ??= []
    device.preparationRecoveries.push({
      targetId: previousTargetId,
      revision: previousRevision,
      phase: device.phase,
      error: previousError,
      recoveredAt: at(),
      reason,
      initiator,
    })
    device.revision = revision
    device.targetId = targetIdentity(row, device, revision)
    delete device.phase
    delete device.error
    delete device.staleReport
    delete device.preparedAt
    delete device.executionAuthorizedAt
    delete row.eligibilityError
    latestTarget.revision = revision
    latestTarget.targetId = device.targetId
    return {
      retried: true as const,
      requestId: row.id,
      targetId: device.targetId,
      revision,
      previousTargetId,
      previousRevision,
      retriesUsed: device.preparationRecoveries.length,
      maxRetries: MAX_UPDATE_RETRIES,
    }
  }
  async function recover(id: string, nodeId: string, expectedTargetId: string, reason: string, actor: AdminActor): Promise<ClientUpdateResult> {
    if (!/^[a-f0-9]{64}$/.test(expectedTargetId) || !reason.trim() || reason.length > 1024) throw new HttpError(400, 'exact failed target and recovery reason required')
    const original = await c.state.readStore(async () => {
      const row = find(id); assertOwner(row, actor); checkedStoredUpdate(row)
      return structuredClone(row)
    })
    const { admitted, retryInput } = await verifyRetryEligibility(original, nodeId, actor)
    return c.state.withStore(async () => {
      const row = find(id); assertOwner(row, actor); assertScope(retryInput)
      const device = row.devices.find(item => item.nodeId === nodeId)
      const latestTarget = latest().find(item => item.nodeId === nodeId)
      if (!device || !row.authorizedAt || latestTarget?.requestId !== id || latestTarget.targetId !== device.targetId) throw new HttpError(409, 'original client target was replaced')
      if (device.preparationRecoveries?.some(item => item.targetId === expectedTargetId)) return project(row)
      if (device.targetId !== expectedTargetId) throw new HttpError(409, 'original client target was replaced')
      await admitted.assertCurrent()
      commitDeviceRetry(row, device, latestTarget, admitted.hosts.find(item => item.nodeId === nodeId), reason, 'admin')
      await c.state.save()
      return project(row)
    })
  }
  async function retry(nodeId: string, expectedTargetId?: string): Promise<ClientUpdateRetryResult> {
    if (expectedTargetId !== undefined && !/^[a-f0-9]{64}$/.test(expectedTargetId)) {
      throw new HttpError(400, 'invalid failed targetId')
    }
    const inspected = await c.state.readStore(async () => {
      const node = c.state.current.nodes.find(item => item.id === nodeId)
      if (!node || node.lifecycle === 'revoked') throw new HttpError(401, 'unauthorized')
      if (!isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      const latestTarget = latest().find(item => item.nodeId === nodeId)
      if (!latestTarget) throw new HttpError(409, 'no client update target is available to retry')
      const row = requests().find(item => item.id === latestTarget.requestId)
      if (!row || !row.authorizedAt) throw new HttpError(409, 'client update target is not authorized')
      checkedStoredUpdate(row)
      const device = row.devices.find(item => item.nodeId === nodeId)
      if (!device || device.targetId !== latestTarget.targetId || device.revision !== latestTarget.revision) {
        throw new HttpError(409, 'client update target was superseded')
      }
      if (expectedTargetId) {
        const previous = device.preparationRecoveries?.find(item => item.targetId === expectedTargetId)
        if (previous) {
          return {
            existing: {
              retried: true as const,
              requestId: row.id,
              targetId: device.targetId,
              revision: device.revision,
              previousTargetId: previous.targetId,
              previousRevision: previous.revision,
              retriesUsed: device.preparationRecoveries!.length,
              maxRetries: MAX_UPDATE_RETRIES,
            },
          }
        }
        if (device.targetId !== expectedTargetId) throw new HttpError(409, 'client update target was superseded')
      }
      if (device.phase !== 'failed' && device.phase !== 'rolled-back' || device.appliedAt) {
        throw new HttpError(409, 'only a failed or rolled-back client update can be retried')
      }
      if ((device.preparationRecoveries?.length ?? 0) >= MAX_UPDATE_RETRIES) {
        throw new HttpError(409, 'client update retry limit reached')
      }
      return { original: structuredClone(row), targetId: device.targetId }
    })
    if (inspected.existing) return inspected.existing
    const { original, targetId } = inspected
    const { admitted, retryInput } = await verifyRetryEligibility(original, nodeId, original.actor)
    return c.state.withStore(async () => {
      const node = c.state.current.nodes.find(item => item.id === nodeId)
      if (!node || node.lifecycle === 'revoked') throw new HttpError(401, 'unauthorized')
      if (!isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      const row = requests().find(item => item.id === original.id)
      const latestTarget = latest().find(item => item.nodeId === nodeId)
      const device = row?.devices.find(item => item.nodeId === nodeId)
      if (!row || !row.authorizedAt || !device || latestTarget?.requestId !== row.id || latestTarget.targetId !== device.targetId) {
        throw new HttpError(409, 'client update target was superseded')
      }
      assertScope(retryInput)
      if (expectedTargetId) {
        const previous = device.preparationRecoveries?.find(item => item.targetId === expectedTargetId)
        if (previous) {
          return {
            retried: true as const,
            requestId: row.id,
            targetId: device.targetId!,
            revision: device.revision!,
            previousTargetId: previous.targetId,
            previousRevision: previous.revision,
            retriesUsed: device.preparationRecoveries!.length,
            maxRetries: MAX_UPDATE_RETRIES,
          }
        }
      }
      if (device.targetId !== targetId) throw new HttpError(409, 'client update target was superseded')
      await admitted.assertCurrent()
      const result = commitDeviceRetry(row, device, latestTarget, admitted.hosts.find(item => item.nodeId === nodeId), 'device self-service retry', 'device')
      await c.state.save()
      return result
    })
  }
  async function heartbeat(nodeId: string, protocol: unknown, raw: unknown, rawKnownTarget?: unknown, options?: { deferArtifactUrls?: boolean }): Promise<{ target?: ClientUpdateTarget; targetUnchanged?: ClientUpdateTargetUnchanged; revoked?: { targetId: string; revision: number; reason: string }; error?: string; disposition?: 'accepted' | 'stale'; changed: boolean; archived?: boolean }> {
    if (raw === undefined && rawKnownTarget === undefined && (protocol === undefined || protocol === 1)
      && c.state.current.clientUpdates?.length === 0 && c.state.current.clientUpdateLatest?.length === 0) return { changed: false }
    const reportingNode = c.state.current.nodes.find(item => item.id === nodeId)
    if (reportingNode && !isControlPushEligibleNode(reportingNode)) return { changed: false }
    if (protocol !== undefined && protocol !== 1) throw new HttpError(400, 'unsupported client update protocol')
    if (raw !== undefined && protocol !== 1) throw new HttpError(400, 'client update report requires protocol 1')
    const knownTarget = checkedKnownTarget(rawKnownTarget)
    if (knownTarget !== undefined && protocol !== 1) throw new HttpError(400, 'known client update target requires protocol 1')
    let changed = false, error: string | undefined, disposition: 'accepted' | 'stale' | undefined
    if (raw !== undefined) {
      const report = raw as ClientUpdateReport
      if (!report || typeof report !== 'object' || Array.isArray(report) || Object.keys(report).some(key => !['targetId', 'revision', 'phase', 'error'].includes(key))
        || typeof report.targetId !== 'string' || !/^[a-f0-9]{64}$/.test(report.targetId) || !Number.isSafeInteger(report.revision) || report.revision < 1
        || !clientUpdatePhases.includes(report.phase)
        || report.error !== undefined && (typeof report.error !== 'string' || !report.error || report.error.length > 4096)) throw new HttpError(400, 'invalid client update report')
      const activeRow = requests().find(row => row.devices.some(device => device.nodeId === nodeId
        && (device.targetId === report.targetId && device.revision === report.revision
          || Boolean(device.completedHops?.some(hop => hop.targetId === report.targetId && hop.revision === report.revision)))))
      const row = activeRow ?? await c.archive.readTarget(report.targetId)
      if (row) checkedStoredUpdate(row)
      const device = row?.devices.find(device => device.nodeId === nodeId)!
      const matchedCompletedHop = device?.completedHops?.find(hop => hop.targetId === report.targetId && hop.revision === report.revision)
      if (!row || !device || !row.authorizedAt || (!matchedCompletedHop && (device.targetId !== report.targetId || device.revision !== report.revision))) error = 'client update report does not belong to this device target'
      else if (matchedCompletedHop) {
        if (report.phase === 'applied') disposition = 'accepted'
        else error = 'client update report regresses the original target'
      } else {
        const progress = ['preparing', 'prepared', 'applying', 'applied']
        const settled = terminal(device.phase)
        const isLatest = latest().find(item => item.nodeId === nodeId)?.targetId === report.targetId
        if (settled && device.phase === report.phase) disposition = 'accepted'
        else if (!isLatest) { if (activeRow && (!device.staleReport || !terminal(device.staleReport.phase) || terminal(report.phase))) { device.staleReport = { phase: report.phase, receivedAt: at(), ...(report.error ? { error: report.error } : {}) }; changed = true }; disposition = 'stale' }
        else if (settled && device.phase !== report.phase || progress.includes(device.phase ?? '') && progress.includes(report.phase) && progress.indexOf(report.phase) < progress.indexOf(device.phase!)) error = 'client update report regresses the original target'
        else if (report.phase === 'applied' && (row.productRelease && !device.deferredExternalFeeds?.length && (reportingNode?.productVersion?.releaseId !== row.productRelease.id
          || reportingNode?.productVersion?.status !== 'verified' || reportingNode?.productVersion?.deploymentId !== report.targetId) || !(await manifests(row)).filter(release => device.componentIds.includes(release.componentId)).every(release => {
          const component = reportingNode?.components.find(item => item.id === release.componentId)
          return component !== undefined && (release.type === 'feature' || component.health === 'healthy') && component.installation?.enabled === true && component.installation.version === release.version && component.installation.artifactSha256 === release.sha256
        }) || Object.entries(device.retirement?.installations ?? {}).some(([id, before]) => {
          const after = reportingNode?.components.find(item => item.id === id)?.installation
          return !after || after.enabled || after.version !== before.version || after.digest !== before.digest || after.artifactSha256 !== before.artifactSha256
        }))) error = 'applied client update differs from actual heartbeat installations'
        else if (report.phase === 'applied' && device.deferredExternalFeeds?.length && (!reportingNode || !hasClientUpdateCapability(reportingNode, 'external-feeds'))) {
          error = 'applied hop-1 client update did not report external-feeds capability'
        }
        else {
          if (report.phase === 'applied' && device.deferredExternalFeeds?.length && reportingNode && hasClientUpdateCapability(reportingNode, 'external-feeds')) {
            const hopAppliedAt = at()
            const nextRevision = (latest().find(item => item.nodeId === nodeId)?.revision ?? device.revision ?? 0) + 1
            if (!Number.isSafeInteger(nextRevision)) throw new Error('client update revision exhausted')
            device.completedHops ??= []
            device.completedHops.push({
              targetId: device.targetId!,
              revision: device.revision!,
              componentIds: [...device.componentIds],
              appliedAt: hopAppliedAt,
            })
            device.componentIds = [...device.deferredExternalFeeds]
            device.desiredComponentIds = [...new Set([...device.desiredComponentIds, ...device.deferredExternalFeeds])]
            delete device.deferredExternalFeeds
            delete device.retirement
            device.revision = nextRevision
            device.targetId = targetIdentity(row, device, nextRevision)
            delete device.phase
            delete device.error
            delete device.preparedAt
            delete device.appliedAt
            delete device.executionAuthorizedAt
            c.state.current.clientUpdateLatest = latest().filter(item => item.nodeId !== nodeId)
            latest().push({ nodeId, revision: nextRevision, targetId: device.targetId, requestId: row.id })
            changed = true
            disposition = 'accepted'
          } else {
            changed = !isDeepStrictEqual({ phase: device.phase, error: device.error }, { phase: report.phase, error: report.error })
            device.phase = report.phase; device.error = report.error
            if (['prepared', 'applying', 'applied'].includes(report.phase)) device.preparedAt ??= at()
            if (report.phase === 'applied') device.appliedAt ??= at()
            disposition = 'accepted'
          }
        }
      }
    }
    const archived = await archiveInactive()
    changed = archived || changed
    const current = latest().find(item => item.nodeId === nodeId)
    if (protocol !== 1 || !current) return { changed, ...(archived ? { archived: true } : {}), ...(error ? { error } : {}), ...(disposition ? { disposition } : {}) }
    const row = find(current.requestId), device = row.devices.find(item => item.nodeId === nodeId)!
    if (row.eligibilityError || terminal(device.phase)) return { changed, ...(archived ? { archived: true } : {}),
      ...(row.eligibilityError ? { revoked: { targetId: current.targetId, revision: current.revision, reason: row.eligibilityError } } : {}),
      ...(error ? { error } : {}), ...(disposition ? { disposition } : {}) }
    if (knownTarget && !knownTarget.refreshUrls && knownTarget.id === current.targetId && knownTarget.revision === current.revision) {
      return { changed, ...(archived ? { archived: true } : {}), ...(error ? { error } : {}), ...(disposition ? { disposition } : {}), targetUnchanged: { id: current.targetId, revision: current.revision } }
    }
    const releases = (await manifests(row)).filter(release => device.componentIds.includes(release.componentId))
    const executor = await executorManifest(row)
    const allReleases = [...releases, ...(executor ? [executor] : [])]
    const artifactUrls = options?.deferArtifactUrls
      ? {}
      : c.resolveArtifactUrls
        ? await c.resolveArtifactUrls(allReleases)
        : Object.fromEntries(allReleases.map(release => [release.sha256, c.artifactUrl(release)]))
    return { changed, ...(archived ? { archived: true } : {}), ...(error ? { error } : {}), ...(disposition ? { disposition } : {}), target: { id: current.targetId, revision: current.revision, nodeId, releaseSnapshotId: row.releaseSnapshotId, releases, ...(row.productRelease && !device.deferredExternalFeeds?.length ? { productRelease: row.productRelease } : {}),
      artifactUrls,
      ...(executor ? { executor } : {}), ...(device.retirement ? { retirement: structuredClone(device.retirement) } : {}) } }
  }
  async function signTargetUrls(target: ClientUpdateTarget): Promise<ClientUpdateTarget> {
    const allReleases = [...target.releases, ...(target.executor ? [target.executor] : [])]
    const artifactUrls = c.resolveArtifactUrls
      ? await c.resolveArtifactUrls(allReleases)
      : Object.fromEntries(allReleases.map(release => [release.sha256, c.artifactUrl(release)]))
    return { ...target, artifactUrls }
  }
  async function refreshEligibility(nodeId?: string) {
    const selected = (id: string) => latest().some(item => item.requestId === id && (!nodeId || item.nodeId === nodeId))
    const pendingRows = await c.state.readStore(async () => {
      const matched = requests().filter(row => selected(row.id))
      const entries: Array<{ row: StoredClientUpdate; frozen: { releases: ReleaseManifest[]; executor: ReleaseManifest | undefined } }> = []
      for (const row of matched) {
        entries.push({
          row: structuredClone(row),
          frozen: { releases: await manifests(row), executor: await executorManifest(row) },
        })
      }
      return entries
    })
    for (const { row, frozen } of pendingRows) {
      let error: string | undefined
      try {
        const [productBaseline, eligible] = await Promise.all([
          row.productRelease ? c.productRelease?.(row.productRelease.id) : Promise.resolve(undefined),
          c.eligible([...row.releases, ...(row.executor ? [row.executor] : [])], row.candidateId),
        ])
        if (row.productRelease && !isDeepStrictEqual(productBaseline, row.productRelease)) throw new Error('frozen product baseline is no longer eligible')
        for (const release of frozen.releases) { const current = eligible.find(item => item.componentId === release.componentId && item.version === release.version); if (!current) throw new Error('frozen client publication was withdrawn'); assertDeploymentRelease(release, current) }
        const executor = frozen.executor
        if (executor) {
          const current = eligible.find(release => release.componentId === executor.componentId && release.version === executor.version)
          if (!current) throw new Error('frozen client installer publication was withdrawn')
          assertDeploymentRelease(executor, current)
        }
      }
      catch (cause) { error = (cause instanceof Error ? cause.message : String(cause)).slice(0, 4096) }
      if (row.eligibilityError === error) continue
      await c.state.withStore(async () => {
        const saved = requests().find(current => current.id === row.id)
        if (!saved || !selected(row.id)) return
        if (saved.eligibilityError !== error) { saved.eligibilityError = error; await c.state.save() }
      })
    }
  }
  async function authorize(nodeId: string, targetId: string, revision: number): Promise<InstallationPermit> {
    return c.state.withStore(async () => {
      const node = c.state.current.nodes.find(item => item.id === nodeId)
      if (!node || node.lifecycle === 'revoked') throw new HttpError(401, 'unauthorized')
      if (!isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      const selected = latest().find(item => item.nodeId === nodeId)
      if (!selected || selected.targetId !== targetId || selected.revision !== revision) throw new HttpError(409, 'client update execution target was superseded')
      const row = find(selected.requestId), device = row.devices.find(item => item.nodeId === nodeId)!
      if (row.eligibilityError || terminal(device.phase)) throw new HttpError(409, row.eligibilityError ?? 'client update is no longer executable')
      if (!device.executionAuthorizedAt) {
        device.executionAuthorizedAt = at()
        await c.state.save()
      }
      return { targetId, revision, nodeId, expiresAt: new Date(c.now() + 60_000).toISOString() }
    })
  }
  const list = (_actor: AdminActor) => c.state.readStore(async () => requests().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20).map(project))
  const applied = (scope: ClientUpdateWindow): Promise<AppliedClientUpdates> => c.state.readStore(async () => {
    const since = Date.parse(scope.since), until = Date.parse(scope.until)
    const items: AppliedClientUpdates['items'] = []
    for (const row of c.state.current.clientUpdates ?? []) {
      const device = row.devices.find(item => item.nodeId === scope.nodeId)
      if (!device?.appliedAt) continue
      const appliedAt = Date.parse(device.appliedAt)
      if (appliedAt < since || appliedAt >= until) continue
      const targets = row.releases.filter(release => device.componentIds.includes(release.componentId)
        && (!scope.componentId || release.componentId === scope.componentId))
        .map(({ componentId, version }) => ({ componentId, version }))
      if (targets.length) items.push({ requestId: row.id, appliedAt: device.appliedAt, targets })
    }
    items.sort((left, right) => right.appliedAt.localeCompare(left.appliedAt) || left.requestId.localeCompare(right.requestId))
    return { scope, coverage: 'active-requests', truncated: items.length > 100, items: items.slice(0, 100) }
  })
  const repairFence = (nodeId: string) => {
    const target = latest().find(item => item.nodeId === nodeId)
    return target && { targetId: target.targetId, revision: target.revision }
  }
  const recordRepair = (nodeId: string, target: { targetId: string; revision: number } | undefined) => {
    if (!target) return
    for (const row of requests()) {
      const device = row.devices.find(item => item.nodeId === nodeId && item.targetId === target.targetId && item.revision === target.revision)
      if (device && !terminal(device.phase)) {
        device.phase = 'cancelled'; device.error = 'superseded by verified full installation repair'
      }
    }
  }
  return { preview, run, recover, retry, heartbeat, signTargetUrls, refreshEligibility, authorize, repairFence, recordRepair, list, applied }
}
