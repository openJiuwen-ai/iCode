// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { hasActiveServerInstallWork } from './deployment-checkpoint.js'
import { deploymentPlugins, pluginInstallSelection } from '../runtime/plugin-selection.js'
import { assertClientVersionCompatibility } from './client-version-compatibility.js'
import { isolateInstallations } from './installation-isolation.js'
import { checkedPluginRetirements } from '../../../../../engineering/release/src/plugin-retirement.js'
import { assertEnvironmentComponentsAllowed, assertEnvironmentDeploymentAllowed } from '../environment-plugins.js'
import { initializeClientStages, clientStageChildren, activeClientStage, clientStageInstruction, synchronizeClientStages } from './client-upgrade-stages.js'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import type { MainRollout } from '../main-admission.js'
import type { ClientRollout } from '../client-rollout-batch.js'
import { assertDeploymentCandidateRelease, assertDeploymentRelease } from '../candidate-admission.js'
import type { DeploymentArchiveEntry } from '../../contracts/deployment-history.js'
import { deploymentList, readDeploymentRecord } from './deployment-archive.js'
import { isMainInstallationHold, type LegacyClientReconciliationResult, type MainInstallationHold, type MainInstallationHoldAction, type ServerUpgradeOption } from '../../contracts/admin-deployment.js'
import type { HostAdvanceOutcome, HostPreparationOutcome } from '../../contracts/host-state.js'
import type { DeploymentCompatibilityWarning } from '../../contracts/deployment-compatibility.js'
import type { DeploymentSelection, StoredDeploymentExecution, StoredDeploymentPreview } from '../../contracts/deployment-records.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { DeploymentBaseline, DeploymentInstruction, DeploymentSwitchPolicy, FrozenDeploymentPlan, HeldDeployment, HostPlanReceipt } from '../../contracts/deployment-plan.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { checkInstallation } from '../../../../../framework/shared/installation/component-operation.js'
import { releaseHost } from '../../../../../engineering/release/contracts/release-dependencies.js'
import type { ServiceDeploymentClient } from '../../contracts/service-runtime.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import { isControlPushEligibleNode } from '../../../../devices/contracts/device.js'
import { assertControlPushEligibleNodeIds, REMOTE_HEADLESS_ROLLOUT_ERROR } from '../../../../devices/src/remote-headless.js'
import { HttpError } from '../../../../../framework/shared/http/request-contract.js'
import { cancelUnstartedClientsAfterServerFailure, canSwitchDuringClientPreparation, deploymentInstruction, deploymentServiceRequirements, receiveDeploymentReceipt, recordDeploymentError, resolveDeploymentErrors, startDeployment, withdrawDeployment } from './deployment-execution.js'
import { compactDeploymentHistory, readDeploymentReleaseSnapshot, deploymentReleaseSnapshotId, pruneDeploymentArtifacts, storeDeploymentReleaseSnapshot } from './deployment-history.js'
import type { PluginRetirementInstruction, PluginRetirementReport } from '../../contracts/plugin-retirement.js'
import type { ServerComponentQuery } from '../../contracts/server-component-view.js'
import {
  activeHostOverlap,
  admissionSelection,
  asConflictError,
  assertServerRollbackIdentity,
  buildServerComponentQuery,
  candidateReleaseIds,
  computePreviewImpact,
  computeUsageHosts,
  dependencyOnlyNodes,
  deploymentBaselineNodes,
  errorMessage,
  installationEqual,
  isActiveServerDeployment,
  isChangingHost,
  isTerminalPhase,
  overlappingHostTransactions,
  planReleaseReferences,
  previewChangeReasons,
  previewIsolation,
  reconcileStoredDeploymentError,
  requestedHostOverlap,
  requiredHealthyMembers,
  retainedMainServiceError,
  snapshotActiveServerDeployments,
  snapshotNodesIdentity,
  validateFrozenBaselines,
  validateFrozenTransactionTerms,
  verifyDeploymentReconciliationState,
  type CatalogReleaseReference,
} from './deployment-analysis.js'
import {
  buildFrozenDeploymentPlan,
  computeServerUpgradeOptions,
  readDeploymentIsolation,
  resolveDeploymentBaselines,
} from './deployment-baselines.js'
import { admitProtocolOneClientUpdate, selectClientUpdateTargets } from './deployment-client-admission.js'
import {
  applyNodeRetirementReports,
  collectNodeRetirementInstructions,
  computeCandidateClientRetirementTargets,
  computeExplicitDisableRetirementTargets,
  isRetirementComplete,
  retirementReplayState,
} from './deployment-retirement.js'
import { createDeploymentAdvanceScheduler } from './deployment-scheduler.js'
import { createServerDeploymentRunner } from './deployment-server-runner.js'

export {
  deploymentBaselineNodes,
  previewChangeReasons,
  reconcileStoredDeploymentError,
  snapshotActiveServerDeployments,
  verifyDeploymentReconciliationState,
}

export interface DeploymentControllerCapabilities {
  environmentPlugins(): import('../../contracts/environment-plugins.js').EnvironmentPlugins
  state: {
    readonly current: {
      nodes: StoredNode[]
      mainRollouts?: MainRollout[]
      clientRollouts?: ClientRollout[]
      mainDeploymentHold?: { candidateId: string; createdBy: string; createdAt: string }
      deploymentArchives?: DeploymentArchiveEntry[]
      deploymentPreviews?: StoredDeploymentPreview[]
      deployments?: StoredDeploymentExecution[]
    }
    withStore<T>(work: () => Promise<T>): Promise<T>
    save(): Promise<void>
  }
  dataDir: string
  prepareTimeoutMs: number
  offlineAfterMs: number
  now(): number
  observe: ObserveService
  runAdvance(work: () => Promise<void>): Promise<void>
  allowAutoConfirmCore: boolean
  mainInstance?: boolean
  mainValidationNodeIds?: readonly string[]
  mainClientAdmission?(): Promise<{ candidate: MainCandidate; accepted: boolean; validationNodeIds: readonly string[] }>
  assertClientAdmission?(candidate: MainCandidate, selection: DeploymentSelection): Promise<void>
  assertClientAdmissionCurrent?(candidate: MainCandidate, selection: DeploymentSelection): void
  executionCandidates?(candidateIds?: string[]): Promise<MainCandidate[]>
  executionReleases?(references?: CatalogReleaseReference[]): Promise<ReleaseManifest[]>
  catalog(references?: CatalogReleaseReference[], selection?: 'current' | 'immutable'): Promise<{ candidate?: MainCandidate; revision: string; releases: ReleaseManifest[]; baselineReleases: ReleaseManifest[] }>
  serverComponents(query?: ServerComponentQuery): Promise<Array<ComponentState & { previousVersion?: string; previousSha256?: string }>>
  artifact(release: ReleaseManifest): Promise<Buffer>
  toolArtifact(release: ReleaseManifest, payload: { tarball: string; sha256: string }): Promise<Buffer>
  artifactUrl(release: ReleaseManifest): string
  pruneHistory?(): Promise<number>
  checkPluginUsage?(hosts: Array<{ nodeId: string; releases: ReleaseManifest[] }>): Promise<void>
  business: ServiceDeploymentClient
  prepareHosts(execution: StoredDeploymentExecution): Promise<HostPreparationOutcome>
  advanceHosts(execution: StoredDeploymentExecution): Promise<HostAdvanceOutcome>
}

export const serviceConsumers = (nodes: readonly StoredNode[]) =>
  nodes.filter(node => node.lifecycle !== 'revoked' && node.lifecycle !== 'uninstalled')

export function createDeploymentController(capabilities: DeploymentControllerCapabilities) {
  if (capabilities.mainInstance && !capabilities.executionReleases) {
    throw new Error('main requires independent registry eligibility for frozen executions')
  }
  const { state, now, observe } = capabilities
  const clock = { now, offlineAfterMs: capabilities.offlineAfterMs }
  const assertNotHeld = () => {
    if (state.current.mainDeploymentHold) throw new HttpError(409, 'main candidate installation is held; finish or explicitly cancel maintenance')
  }
  const timestamp = () => new Date(now()).toISOString()
  const executions = () => state.current.deployments!
  const previews = () => state.current.deploymentPreviews!

  const mainClientRuntime = capabilities.mainValidationNodeIds !== undefined || !!capabilities.mainClientAdmission
  const mainClientPlan = (plan: FrozenDeploymentPlan) => mainClientRuntime
    && plan.hosts.some(host => host.role === 'client' && isChangingHost(host))
    && plan.hosts.filter(isChangingHost).every(host => host.role === 'client')
  const mainClientExecution = (execution: StoredDeploymentExecution) => mainClientPlan(execution.plan)
  const validationSelection = (candidateId: string | undefined, nodeIds: string[], admission: { candidate: MainCandidate; validationNodeIds: readonly string[] }) =>
    candidateId === admission.candidate.id && nodeIds.length > 0 && nodeIds.every(id => admission.validationNodeIds.includes(id))
  const validationExecution = (execution: StoredDeploymentExecution, admission: { candidate: MainCandidate; validationNodeIds: readonly string[] }) =>
    validationSelection(execution.plan.candidateId, execution.plan.hosts.filter(host => host.role === 'client' && isChangingHost(host)).map(host => host.nodeId), admission)
  const ordinaryMainRollout = (execution: StoredDeploymentExecution) => !!capabilities.mainClientAdmission
    && state.current.mainRollouts?.some(rollout => rollout.status === 'previewed'
      && (rollout.previewId === execution.requestId || rollout.batch?.devices.some(device => device.requestId === execution.requestId))
      && rollout.candidateId === execution.plan.candidateId
      && execution.plan.hosts.filter(isChangingHost).every(host => host.role === 'client' && rollout.nodeIds.includes(host.nodeId))) === true
    && execution.plan.hosts.some(host => host.role === 'client' && isChangingHost(host))

  function assertBatchSelection(selection: DeploymentSelection, candidateId: string | undefined, createdBy: string, requestId?: string) {
    if (selection.clientRolloutParentId) {
      const batch = state.current.clientRollouts?.find(item => item.id === selection.clientRolloutParentId)
      const device = batch?.batch.devices.find(item => item.nodeId === selection.nodeIds[0])
      const targets = batch?.targets.find(item => item.nodeId === device?.nodeId)?.targets
      if (!batch || candidateId || batch.actor.userId !== createdBy || !device || requestId && device.requestId !== requestId
        || selection.nodeIds.length !== 1 || selection.scope !== 'client' || !isDeepStrictEqual(selection.targets, targets)
        || selection.autoConfirmCore || selection.allLatest || selection.mainRollout || selection.mainRolloutParentId
        || selection.enableTargets || selection.latestTargets || selection.disableTargets || selection.pluginIds) {
        throw new HttpError(409, 'client request differs from its frozen batch')
      }
      return false
    }
    if (!selection.mainRolloutParentId) {
      if (selection.mainRolloutComponentIds) throw new HttpError(409, 'MAIN installed roots require a frozen parent batch')
      return false
    }
    const batch = state.current.mainRollouts?.find(row => row.previewId === selection.mainRolloutParentId && row.candidateId === candidateId)
    const device = batch?.batch?.devices.find(row => row.nodeId === selection.nodeIds[0])
    if (!batch?.batch || batch.batch.createdBy !== createdBy || !device?.componentIds || selection.nodeIds.length !== 1
      || requestId && device.requestId !== requestId || !selection.mainRollout || !selection.allLatest
      || selection.scope !== 'client' || selection.autoConfirmCore || selection.targets.length || selection.enableTargets?.length || selection.latestTargets !== undefined
      || !isDeepStrictEqual(selection.mainValidationNodeIds, batch.validationNodeIds)
      || !isDeepStrictEqual(selection.mainRolloutComponentIds, device.componentIds)
      || batch.validationNodeIds.includes(device.nodeId)) {
      throw new HttpError(409, 'MAIN device request differs from its frozen batch')
    }
    return true
  }

  async function assertClientBatchPublications(selection: DeploymentSelection, releases: ReleaseManifest[]) {
    if (!selection.clientRolloutParentId) return
    const frozen = await state.withStore(async () => structuredClone(state.current.clientRollouts?.find(item => item.id === selection.clientRolloutParentId)?.releases))
    if (!frozen) throw new HttpError(409, 'original client batch is no longer active')
    for (const target of selection.targets) {
      const selected = frozen.find(item => item.componentId === target.componentId && item.version === target.version)
      const current = releases.find(item => item.componentId === target.componentId && item.version === target.version)
      if (!selected || !current) throw new HttpError(409, 'client batch target was withdrawn or changed')
      try { assertDeploymentRelease(selected, current) } catch { throw new HttpError(409, 'client batch target was withdrawn or changed') }
    }
  }

  function planTargetIds(selection: DeploymentSelection): ReadonlySet<string> | undefined {
    if (selection.allLatest && !selection.clientRolloutParentId) return undefined
    if (!selection.clientRolloutParentId) return new Set(selection.targets.map(target => target.componentId))
    const batch = state.current.clientRollouts?.find(item => item.id === selection.clientRolloutParentId)
    const device = batch?.batch.devices.find(item => item.nodeId === selection.nodeIds[0])
    return new Set((batch?.targets.find(item => item.nodeId === device?.nodeId)?.targets ?? []).map(target => target.componentId))
  }

  function clientRolloutReferences(selection: DeploymentSelection): CatalogReleaseReference[] {
    if (!selection.clientRolloutParentId) return selection.targets
    const frozen = state.current.clientRollouts?.find(item => item.id === selection.clientRolloutParentId)?.releases
    if (!frozen) return selection.targets
    const seen = new Set(selection.targets.map(target => `${target.componentId}@${target.version}`))
    return [
      ...selection.targets,
      ...frozen.filter(release => !seen.has(`${release.componentId}@${release.version}`))
        .map(release => ({ componentId: release.componentId, version: release.version })),
    ]
  }

  const passiveMainClient = (execution: StoredDeploymentExecution) => mainClientExecution(execution)
    && execution.hosts.every(host => isTerminalPhase(host.phase) || host.phase === 'ready'
      || host.phase === 'preparing' && (execution.clientPreparationOnly || ordinaryMainRollout(execution)
        || !canSwitchDuringClientPreparation(execution, execution.plan.hosts.find(item => item.nodeId === host.nodeId)!)))
  const blockingMainExecution = (execution: StoredDeploymentExecution) => execution.hosts.some(host => !isTerminalPhase(host.phase)) && !passiveMainClient(execution)

  function assertMainPlanAvailable(plan: FrozenDeploymentPlan | undefined) {
    if (!plan) return
    const serverOnly = plan.hosts.filter(isChangingHost).every(host => host.role === 'server')
    for (const execution of executions().filter(blockingMainExecution)) {
      const pendingClientsOnly = execution.hosts.filter(host => !isTerminalPhase(host.phase))
        .every(status => execution.plan.hosts.find(host => host.nodeId === status.nodeId)?.role === 'client')
      if (pendingClientsOnly && (serverOnly || mainClientPlan(plan))) continue
      throw new HttpError(409, 'main environment already has an active deployment: Service transaction is still active')
    }
  }

  const mainClientPreview = (preview: StoredDeploymentPreview) => mainClientRuntime
    && (preview.desiredTargets.length > 0 || !!preview.retirementTargets?.length)
    && preview.desiredTargets.every(host => host.nodeId !== 'server' || !host.targets.length)

  const beginExecution = (plan: FrozenDeploymentPlan, switchPolicy: DeploymentSwitchPolicy | undefined, requestId: string): StoredDeploymentExecution => {
    const execution: StoredDeploymentExecution = {
      ...startDeployment(plan, switchPolicy),
      requestId,
      serverOperations: [],
      ...(mainClientPlan(plan) ? { clientPreparationOnly: true as const } : {}),
    }
    initializeClientStages(execution)
    return execution
  }

  const previewCount = () => new Set([
    ...previews().map(item => item.id),
    ...(state.current.deploymentArchives ?? []).filter(item => item.kind === 'preview').map(item => item.id),
  ]).size

  const findExecution = async (id: string, createdBy?: string) => {
    let root = executions().find(item => item.plan.id === id || clientStageChildren(item).some(child => child.plan.id === id))
    if (!root) {
      const entry = state.current.deploymentArchives?.find(item => item.kind === 'execution' && (item.id === id || item.clientStagePlanIds?.includes(id)))
      root = await readDeploymentRecord(state.current, 'execution', entry?.id ?? id)
      if (root && !executions().includes(root)) executions().push(root)
    }
    if (!root || createdBy && root.plan.createdBy !== createdBy) return undefined
    return root.plan.id === id ? root : clientStageChildren(root).find(item => item.plan.id === id)
  }

  const findPreview = async (id: string, createdBy?: string) => {
    const item = await readDeploymentRecord(state.current, 'preview', id)
    if (!item || createdBy && item.createdBy !== createdBy) return undefined
    if (!previews().includes(item)) previews().push(item)
    return item
  }

  const findExecutionForRequest = async (id: string) => {
    const item = executions().find(execution => execution.requestId === id)
    const entry = state.current.deploymentArchives?.find(archive => archive.kind === 'execution' && archive.status.execution?.requestId === id)
    return item ?? (entry ? findExecution(entry.id) : undefined)
  }

  let artifactCleanupNeeded = true
  let historyCleanupNeeded = true
  const releaseSnapshot = (preview: StoredDeploymentPreview) => readDeploymentReleaseSnapshot(state.current, preview)

  const save = async () => {
    const removed = compactDeploymentHistory(state.current)
    artifactCleanupNeeded ||= removed.executions > 0
    if (removed.previews || removed.executions || removed.snapshots || removed.retired) observe.event('control.deployment.history.compacted', removed)
    historyCleanupNeeded = true
    await state.save()
  }

  const snapshotNodes = () => structuredClone(serviceConsumers(state.current.nodes).filter(isControlPushEligibleNode))
  const concurrentClient = (nodeId: string) => state.current.nodes.find(node => node.id === nodeId)?.concurrentDeploymentPlans === true

  const baselines = (
    nodes: StoredNode[],
    releases: ReleaseManifest[],
    candidates: ReleaseManifest[] = releases,
    dependencyOnly: ReadonlySet<string> = new Set(),
    selectedCandidates: ReadonlySet<string> = new Set(),
    selection?: DeploymentSelection,
    capturedServer?: ComponentState[],
  ) => resolveDeploymentBaselines(capabilities, nodes, releases, candidates, dependencyOnly, selectedCandidates, selection, capturedServer)

  const build = (
    preview: Pick<StoredDeploymentPreview, 'createdBy' | 'catalogRevision' | 'releaseSnapshotId' | 'selection' | 'hostTargets' | 'candidateId' | 'retirementTargets'>,
    actual: DeploymentBaseline[],
    releases: ReleaseManifest[],
    candidate?: MainCandidate,
  ) => buildFrozenDeploymentPlan(preview, actual, releases, {
    candidate,
    createdAt: timestamp(),
    prepareTimeoutMs: capabilities.prepareTimeoutMs,
    environmentPlugins: capabilities.environmentPlugins(),
  })

  const assertClientPlanCompatibility = async (
    selection: DeploymentSelection,
    plan: FrozenDeploymentPlan,
    nodes: StoredNode[],
    baselineReleases: ReleaseManifest[],
    releases: ReleaseManifest[],
    admission: { expectedRevision?: string; expectedCandidateId?: string },
  ) => {
    if (selection.clientValidationMode !== 'version') return
    const hostTargets = plan.hosts.filter(host => host.role === 'client').map(host => ({
      nodeId: host.nodeId,
      targets: host.components.filter(item => item.change).map(item => ({ componentId: item.release.componentId, version: item.release.version })),
    })).filter(host => host.targets.length)
    if (!hostTargets.length && !plan.hosts.some(host => host.retirement)) return
    for (const host of plan.hosts.filter(host => host.role === 'client')) {
      const node = nodes.find(node => node.id === host.nodeId)
      for (const [id, expected] of Object.entries(host.retirement?.installations ?? {})) {
        if (!installationEqual(node?.components.find(item => item.id === id)?.installation, expected)) throw new HttpError(409, `retirement installation changed: ${host.nodeId}/${id}`)
      }
    }
    const selected = new Set(hostTargets.flatMap(host => host.targets.map(target => `${target.componentId}@${target.version}`)))
    const query = buildServerComponentQuery(nodes, [...baselineReleases, ...releases], selected)
    const observed = query.componentIds.length ? await capabilities.serverComponents({ componentIds: query.componentIds }) : []
    const current = await capabilities.catalog([
      ...hostTargets.flatMap(host => host.targets),
      ...observed.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version })),
      ...nodes.flatMap(node => node.components.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version }))),
    ], 'immutable')
    if (admission.expectedRevision !== undefined && current.revision !== admission.expectedRevision) {
      throw new HttpError(409, 'publication catalog changed during client compatibility admission')
    }
    const checkCandidateBinding = admission.expectedRevision !== undefined || capabilities.mainClientAdmission !== undefined || current.candidate !== undefined
    if (checkCandidateBinding && current.candidate?.id !== admission.expectedCandidateId) {
      throw new HttpError(409, 'deployment candidate changed during client compatibility admission')
    }
    const captured = buildServerComponentQuery(nodes, [...current.baselineReleases, ...current.releases], selected)
    const server = captured.componentIds.length ? await capabilities.serverComponents(captured) : []
    const previous = new Map(observed.map(item => [item.id, item]))
    if (previous.size !== observed.length || server.length !== observed.length || new Set(server.map(item => item.id)).size !== server.length
      || server.some(item => previous.get(item.id)?.version !== item.version || !installationEqual(previous.get(item.id)?.installation, item.installation))) {
      throw new HttpError(409, 'server installation changed during client compatibility admission')
    }
    const [service] = isolateInstallations([{ nodeId: 'server', role: 'server', components: server }],
      current.baselineReleases, releases, new Set(), selected, new Set())
    try { assertClientVersionCompatibility(plan, nodes, current.baselineReleases, service!, server) }
    catch (error) { asConflictError(error) }
  }

  const isolation = () => readDeploymentIsolation({
    serverComponents: query => capabilities.serverComponents(query),
    catalog: references => capabilities.catalog(references),
    snapshotNodes: () => state.withStore(async () => snapshotNodes()),
    observe,
  })

  const serverOptions = (): Promise<ServerUpgradeOption[]> => computeServerUpgradeOptions({
    serverComponents: query => capabilities.serverComponents(query),
    catalog: references => capabilities.catalog(references),
    snapshotNodes: () => state.withStore(async () => snapshotNodes()),
    environmentPlugins: () => capabilities.environmentPlugins(),
    prepareTimeoutMs: capabilities.prepareTimeoutMs,
    offlineAfterMs: capabilities.offlineAfterMs,
    now,
    timestamp,
    observe,
  })

  const clientUpdateSelection = (nodeIds: string[], targets: import('../../contracts/client-update.js').ClientUpdateInput['targets'], allLatest: boolean) =>
    selectClientUpdateTargets(capabilities, nodeIds, targets, allLatest)

  const admitClientUpdate = (input: import('../../contracts/client-update.js').ClientUpdateInput, actor: AdminActor) =>
    admitProtocolOneClientUpdate({
      serverComponents: query => capabilities.serverComponents(query),
      withStore: work => state.withStore(work),
      assertNotHeld,
      snapshotNodes,
      currentNodes: () => state.current.nodes,
      executions,
      previews,
      environmentPlugins: () => capabilities.environmentPlugins(),
      prepareTimeoutMs: capabilities.prepareTimeoutMs,
      timestamp,
      catalog: (references, selection) => capabilities.catalog(references, selection),
      assertClientAdmission: capabilities.assertClientAdmission
        ? (candidate, selection) => capabilities.assertClientAdmission!(candidate, selection)
        : undefined,
      assertClientAdmissionCurrent: capabilities.assertClientAdmissionCurrent
        ? (candidate, selection) => capabilities.assertClientAdmissionCurrent!(candidate, selection)
        : undefined,
      checkPluginUsage: capabilities.checkPluginUsage
        ? hosts => capabilities.checkPluginUsage!(hosts)
        : undefined,
      observe,
    }, input, actor)

  async function preview(
    selection: DeploymentSelection,
    createdBy: string,
    createdActor?: AdminActor,
    resolution?: Pick<StoredDeploymentPreview, 'requestedSelection' | 'rejectedTargets'>,
  ): Promise<StoredDeploymentPreview> {
    if (selection.autoConfirmCore && capabilities.mainValidationNodeIds !== undefined && selection.nodeIds.some(id => !capabilities.mainValidationNodeIds!.includes(id))) {
      throw new HttpError(409, 'unattended MAIN Core authorization is limited to fixed validation clients')
    }
    const requested = structuredClone(selection)
    if (Boolean(requested.requestKey) !== Boolean(requested.requestExpiresAt)
      || requested.requestKey !== undefined && (!/^[a-f0-9]{64}$/.test(requested.requestKey) || !Number.isFinite(Date.parse(requested.requestExpiresAt!)))) {
      throw new HttpError(400, 'invalid deployment request identity or expiry')
    }
    const existingRequest = async () => {
      if (!requested.requestKey) return undefined
      const current = previews().find(item => item.selection.requestKey === requested.requestKey)
      const archive = state.current.deploymentArchives?.find(item => item.kind === 'preview' && item.requestKey === requested.requestKey)
      const previous = current ?? (archive ? await findPreview(archive.id) : undefined)
      if (previous && (previous.createdBy !== createdBy || !isDeepStrictEqual(previous.createdActor, createdActor) || !isDeepStrictEqual(previous.requestSelection, requested))) {
        throw new HttpError(409, 'deployment request identity already belongs to another actor or selection')
      }
      return previous ? structuredClone(previous) : undefined
    }
    const previous = await state.withStore(existingRequest)
    if (previous) return previous
    const assertRequestCreation = () => {
      if (requested.requestKey && (Date.parse(requested.requestExpiresAt!) <= capabilities.now() || Date.parse(requested.requestExpiresAt!) > capabilities.now() + 86_400_000)) {
        throw new HttpError(409, 'deployment request creation expired or exceeds one day; query the original request, never replace its identity')
      }
    }
    assertRequestCreation()
    await state.withStore(async () => assertNotHeld())
    if (selection.autoConfirmCore && !capabilities.allowAutoConfirmCore) throw new HttpError(400, 'automatic Core confirmation is available only in the test environment')
    await refreshEligibility(selection.scope === 'server' ? 'server' : undefined)
    const nodes = await state.withStore(async () => {
      assertControlPushEligibleNodeIds(selection.nodeIds, state.current.nodes)
      return snapshotNodes()
    })
    if (selection.nodeIds.some(id => !nodes.some(node => node.id === id))) throw new HttpError(404, 'deployment device not found')
    let catalog = await capabilities.catalog(clientRolloutReferences(selection), 'current')
    if (selection.pluginIds && selection.pluginAction === 'install') {
      selection = {
        ...selection,
        ...await pluginInstallSelection(
          selection.pluginIds,
          catalog.releases,
          capabilities.environmentPlugins(),
          selection.scope === 'client' ? { clientOnly: true, services: await capabilities.serverComponents() }
            : selection.scope === 'server' ? { clientOnly: false, services: [], serverOnly: true }
              : undefined,
        ).catch(asConflictError),
      }
    }
    if (selection.pluginIds && selection.pluginAction === 'disable') {
      const plugins = deploymentPlugins(catalog.releases)
      const declarations = checkedPluginRetirements(selection.pluginIds.flatMap(id => {
        const plugin = plugins.get(id)
        if (!plugin) throw new HttpError(400, `unknown plugin: ${id}`)
        return [
          ...(plugin.client && selection.scope !== 'server' ? [{ componentId: plugin.client, host: 'core', action: 'disable', reason: 'explicit plugin disable' }] : []),
          ...(plugin.service && selection.scope !== 'client' ? [{ componentId: plugin.service, host: 'service', action: 'disable', reason: 'explicit plugin disable' }] : []),
        ]
      }), new Set())
      if (!declarations.length) throw new HttpError(400, 'selected plugins have no runtime in this deployment scope')
      selection = { ...selection, disableTargets: declarations.map(item => item.componentId) }
    }
    assertEnvironmentComponentsAllowed([...selection.targets.map(item => item.componentId), ...(selection.latestTargets ?? []), ...(selection.enableTargets ?? [])], capabilities.environmentPlugins())
    if (selection.scope === 'client' && !selection.pluginIds) {
      const admission = await capabilities.mainClientAdmission?.()
      const validationNodeIds = capabilities.mainValidationNodeIds ?? admission?.validationNodeIds ?? []
      if (selection.nodeIds.some(id => !validationNodeIds.includes(id))) selection = { ...selection, clientValidationMode: 'version' }
    }
    if (selection.clientValidationMode === 'version' && catalog.candidate?.retirements?.length) {
      const retired = new Set(catalog.candidate.retirements.filter(item => item.host === 'core').map(item => item.componentId))
      const historical = nodes.filter(node => selection.nodeIds.includes(node.id)).flatMap(node => node.components
        .filter(component => retired.has(component.id) && component.installation?.enabled)
        .map(component => ({ componentId: component.id, version: component.installation!.version })))
      if (historical.length) {
        const captured = await capabilities.catalog([...clientRolloutReferences(selection), ...historical], 'current')
        if (captured.revision !== catalog.revision || captured.candidate?.id !== catalog.candidate.id) {
          throw new HttpError(409, 'publication catalog changed during retirement baseline capture')
        }
        catalog = captured
      }
    }
    await state.withStore(async () => assertBatchSelection(selection, catalog.candidate?.id, createdBy))
    await assertClientBatchPublications(selection, catalog.releases)
    if (catalog.candidate) await capabilities.assertClientAdmission?.(catalog.candidate, selection)
    if (catalog.candidate) {
      for (const target of selection.targets) {
        if (!catalog.candidate.components.some(member => member.release.componentId === target.componentId && member.release.version === target.version)) {
          throw new HttpError(409, `release is outside admitted candidate: ${target.componentId}@${target.version}`)
        }
      }
    }
    const relevantNodes = deploymentBaselineNodes(selection, catalog.baselineReleases, nodes)
    let capturedServer: ComponentState[] = []
    if (selection.clientValidationMode !== 'version') {
      const query = selection.disableTargets?.length ? undefined : buildServerComponentQuery(relevantNodes, [...catalog.baselineReleases, ...catalog.releases], candidateReleaseIds(selection, catalog.releases))
      if (query && selection.action === 'rollback') {
        const target = selection.targets[0]!.componentId
        if (!query.componentIds.includes(target)) query.componentIds.push(target)
      }
      const observed = await capabilities.serverComponents(query ? { componentIds: query.componentIds } : undefined).catch(asConflictError)
      const current = await capabilities.catalog([
        ...selection.targets,
        ...observed.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version })),
        ...relevantNodes.flatMap(node => node.components.filter(item => item.installation).map(item => ({ componentId: item.id, version: item.installation!.version }))),
      ])
      if (current.revision !== catalog.revision || current.candidate?.id !== catalog.candidate?.id) {
        throw new HttpError(409, 'publication catalog changed during target preflight; retain the original request identity')
      }
      catalog = current
      const capturedQuery = selection.disableTargets?.length ? undefined : buildServerComponentQuery(relevantNodes, [...catalog.baselineReleases, ...catalog.releases], candidateReleaseIds(selection, catalog.releases))
      if (capturedQuery && selection.action === 'rollback') {
        const target = selection.targets[0]!.componentId
        if (!capturedQuery.componentIds.includes(target)) capturedQuery.componentIds.push(target)
      }
      capturedServer = await capabilities.serverComponents(capturedQuery).catch(asConflictError)
    }
    assertServerRollbackIdentity(selection, capturedServer, catalog.releases)
    const releaseSnapshotId = deploymentReleaseSnapshotId(catalog.revision, catalog.releases, catalog.baselineReleases)
    const value: Omit<StoredDeploymentPreview, 'id' | 'predecessorIds' | 'predecessorHosts' | 'desiredTargets'> = {
      ...(requested.requestKey ? { requestSelection: requested } : {}),
      createdBy,
      ...(createdActor ? { createdActor: structuredClone(createdActor) } : {}),
      ...(resolution?.requestedSelection ? { requestedSelection: structuredClone(resolution.requestedSelection) } : {}),
      ...(resolution?.rejectedTargets ? { rejectedTargets: structuredClone(resolution.rejectedTargets) } : {}),
      createdAt: timestamp(),
      catalogRevision: catalog.revision,
      releaseSnapshotId,
      ...(catalog.candidate ? { candidateId: catalog.candidate.id } : {}),
      selection: structuredClone(selection),
      hostTargets: [] as StoredDeploymentPreview['hostTargets'],
    }
    const candidateRetirements = capabilities.mainClientAdmission && catalog.candidate && selection.scope === 'client'
      ? computeCandidateClientRetirementTargets({ candidate: catalog.candidate, selection, nodes, targetIds: planTargetIds(selection) })
      : []
    if (candidateRetirements.length) Object.assign(value, { retirementTargets: candidateRetirements })
    if (selection.disableTargets?.length) {
      Object.assign(value, { retirementTargets: computeExplicitDisableRetirementTargets({ selection, nodes, capturedServer }) })
    }
    const actual = await baselines(relevantNodes, catalog.baselineReleases, catalog.releases, dependencyOnlyNodes(selection, relevantNodes), candidateReleaseIds(selection, catalog.releases), selection, capturedServer)
    let initial: FrozenDeploymentPlan, initialWarnings: DeploymentCompatibilityWarning[]
    try {
      ({ plan: initial, compatibilityWarnings: initialWarnings } = build(value, actual, catalog.releases, catalog.candidate))
      await assertClientPlanCompatibility(value.selection, initial, relevantNodes, catalog.baselineReleases, catalog.releases,
        { expectedRevision: catalog.revision, expectedCandidateId: catalog.candidate?.id })
    }
    catch (error) {
      if (selection.allLatest || selection.targets.some(target => !catalog.releases.some(release => release.componentId === target.componentId && release.version === target.version))) throw error
      const blockingReasons = [errorMessage(error)]
      const impact = computePreviewImpact(selection, catalog.releases, capturedServer, relevantNodes, actual, undefined, [], clock, blockingReasons)
      return state.withStore(async () => {
        const prev = await existingRequest()
        if (prev) return prev
        assertRequestCreation()
        storeDeploymentReleaseSnapshot(state.current, catalog.revision, catalog.releases, catalog.baselineReleases, value.createdAt)
        if (!isDeepStrictEqual(snapshotNodesIdentity(relevantNodes), snapshotNodesIdentity(deploymentBaselineNodes(selection, catalog.baselineReleases, snapshotNodes())))) {
          throw new HttpError(409, 'device installations changed during preview')
        }
        const desired = new Map<string, DeploymentSelection['targets']>()
        for (const target of selection.targets) {
          const candidate = catalog.releases.find(release => release.componentId === target.componentId && release.version === target.version)
          if (!candidate) continue
          const nodeIds = ['control-host', 'business-host'].includes(candidate.componentId) || releaseHost(candidate.hostApi) === 'service' ? ['server'] : selection.nodeIds
          for (const nodeId of nodeIds) desired.set(nodeId, [...(desired.get(nodeId) ?? []), structuredClone(target)])
        }
        const desiredTargets = [...desired].map(([nodeId, targets]) => ({ nodeId, targets }))
        const isolated = actual.flatMap(host => (host.isolated ?? []).map(item => ({ nodeId: host.nodeId, ...item })))
        const id = sha256(Buffer.from(JSON.stringify({ ...value, desiredTargets, impact, blockingReasons })))
        const result: StoredDeploymentPreview = { ...value, id, predecessorIds: [], predecessorHosts: [], desiredTargets, isolated, impact, blockingReasons }
        const existing = await findPreview(id)
        if (existing) return structuredClone(existing)
        if (previewCount() >= 1024) compactDeploymentHistory(state.current)
        if (previewCount() >= 1024) throw new HttpError(409, 'deployment preview inventory is full')
        previews().push(result)
        await save()
        observe.event('control.deployment.previewed', { planId: id, hosts: 0, queued: false, blocked: blockingReasons.length })
        return structuredClone(result)
      })
    }
    if (catalog.candidate) await capabilities.assertClientAdmission?.(catalog.candidate, admissionSelection(selection, initial))
    const incompatibleNodeIds = new Set(initialWarnings.map(warning => warning.nodeId))
    return state.withStore(async () => {
      const prev = await existingRequest()
      if (prev) return prev
      assertRequestCreation()
      storeDeploymentReleaseSnapshot(state.current, catalog.revision, catalog.releases, catalog.baselineReleases, value.createdAt)
      if (!isDeepStrictEqual(snapshotNodesIdentity(relevantNodes, initial), snapshotNodesIdentity(deploymentBaselineNodes(selection, catalog.baselineReleases, snapshotNodes()), initial))) {
        throw new HttpError(409, 'deployment transaction installations changed during preview')
      }
      assertNotHeld()
      if (catalog.candidate) assertMainPlanAvailable(initial)
      const affected = new Set([...selection.nodeIds.filter(nodeId => !incompatibleNodeIds.has(nodeId)), 'server', ...initial.hosts.filter(isChangingHost).map(host => host.nodeId)])
      const predecessorIds = new Set<string>()
      const predecessorHosts: StoredDeploymentPreview['predecessorHosts'] = []
      const explicitTargets = selection.targets.flatMap(target => {
        const candidate = catalog.releases.find(release => release.componentId === target.componentId && release.version === target.version)
        if (!candidate) return []
        const serverTarget = candidate.hostApi === 'server-host-v1' || releaseHost(candidate.hostApi) === 'service'
        return (serverTarget ? ['server'] : selection.nodeIds).map(nodeId => ({ nodeId, ...target }))
      })
      const operationConflicts: NonNullable<StoredDeploymentPreview['operationConflicts']> = []
      const duplicateOperations: NonNullable<StoredDeploymentPreview['duplicateOperations']> = []
      const recordConflict = (nodeId: string, componentId: string, activeTargetVersion: string, requestedTargetVersion: string, operationId: string, phase: string) => {
        if (selection.clientRolloutParentId) return
        if (activeTargetVersion === requestedTargetVersion) {
          if (!duplicateOperations.some(item => item.nodeId === nodeId && item.componentId === componentId && item.operationId === operationId)) {
            duplicateOperations.push({ nodeId, componentId, targetVersion: requestedTargetVersion, operationId, phase })
          }
          return
        }
        if (operationConflicts.some(item => item.nodeId === nodeId && item.componentId === componentId && item.operationId === operationId)) return
        operationConflicts.push({ nodeId, componentId, activeTargetVersion, requestedTargetVersion, operationId, phase })
      }
      for (const execution of executions()) {
        for (const host of execution.plan.hosts) {
          const status = execution.hosts.find(item => item.nodeId === host.nodeId)!
          if (!affected.has(host.nodeId) || isTerminalPhase(status.phase)) continue
          for (const requestedTarget of explicitTargets.filter(item => item.nodeId === host.nodeId)) {
            const active = host.components.find(item => item.change && item.release.componentId === requestedTarget.componentId)
            if (active) recordConflict(host.nodeId, requestedTarget.componentId, active.release.version, requestedTarget.version, execution.requestId, status.phase)
          }
          const requestedHost = initial.hosts.find(item => item.nodeId === host.nodeId)
          if (requestedHost && overlappingHostTransactions(requestedHost, host, concurrentClient(host.nodeId))) {
            predecessorIds.add(execution.plan.id)
            predecessorHosts.push({ planId: execution.plan.id, nodeId: host.nodeId })
          }
        }
      }
      for (const queued of previews().filter(item => item.authorizedAt && !item.withdrawnAt && !item.childPlanId && !item.supersededBy)) {
        for (const host of queued.desiredTargets) {
          if (!affected.has(host.nodeId)) continue
          for (const requestedTarget of explicitTargets.filter(item => item.nodeId === host.nodeId)) {
            const active = host.targets.find(item => item.componentId === requestedTarget.componentId)
            if (active) recordConflict(host.nodeId, requestedTarget.componentId, active.version, requestedTarget.version, queued.id, 'queued')
          }
          for (const previousHost of queued.predecessorHosts) {
            if (!predecessorHosts.some(item => item.planId === previousHost.planId && item.nodeId === previousHost.nodeId)) {
              predecessorHosts.push(previousHost)
              predecessorIds.add(previousHost.planId)
            }
          }
        }
      }
      const { plan: intentPlan, compatibilityWarnings } = build(value, actual, catalog.releases, catalog.candidate)
      await capabilities.checkPluginUsage?.(computeUsageHosts(intentPlan))
      const desiredTargets = intentPlan.hosts.map(host => ({
        nodeId: host.nodeId,
        targets: [
          ...host.components.filter(item => item.change).map(item => ({ componentId: item.release.componentId, version: item.release.version })),
          ...Object.entries(selection.disableTargets?.length ? host.retirement?.installations ?? {} : {}).map(([componentId, installation]) => ({ componentId, version: installation.version })),
        ],
      })).filter(host => host.targets.length)
      const plan = predecessorIds.size ? undefined : intentPlan
      const impact = computePreviewImpact(selection, catalog.releases, capturedServer, selection.scope === 'server' ? serviceConsumers(state.current.nodes) : relevantNodes, actual, plan ?? intentPlan, compatibilityWarnings, clock)
      const describedBlockers = impact.server.blocked.flatMap(target => target.reasons.map(reason => `${target.componentId}@${target.targetVersion} 被 ${reason.nodeId}/${reason.componentId} 阻塞：${reason.reason}`))
      const operationBlockers = operationConflicts.map(item => `${item.nodeId}/${item.componentId} 已有操作目标 ${item.activeTargetVersion}（${item.phase}），新请求目标 ${item.requestedTargetVersion}`)
      const blockingReasons = [...(!selection.allLatest ? describedBlockers : []), ...operationBlockers]
      const id = plan
        ? compatibilityWarnings.length || operationConflicts.length || duplicateOperations.length
          ? sha256(Buffer.from(JSON.stringify({ planId: plan.id, compatibilityWarnings, operationConflicts, duplicateOperations })))
          : plan.id
        : sha256(Buffer.from(JSON.stringify({ ...value, predecessorIds: [...predecessorIds] })))
      const result: StoredDeploymentPreview = {
        ...value,
        isolated: previewIsolation(actual, intentPlan),
        id,
        predecessorIds: [...predecessorIds],
        predecessorHosts,
        desiredTargets,
        compatibilityWarnings,
        impact,
        ...(operationConflicts.length ? { operationConflicts } : {}),
        ...(duplicateOperations.length ? { duplicateOperations } : {}),
        ...(blockingReasons.length ? { blockingReasons } : {}),
        ...(plan ? { plan, changeReasons: previewChangeReasons(plan, actual) } : {}),
      }
      const existing = await findPreview(id)
      if (existing) return structuredClone(existing)
      if (previewCount() >= 1024) compactDeploymentHistory(state.current)
      if (previewCount() >= 1024) throw new HttpError(409, 'deployment preview inventory is full')
      previews().push(result)
      await save()
      observe.event('control.deployment.previewed', { planId: id, hosts: plan?.hosts.length ?? affected.size, queued: !plan })
      return structuredClone(result)
    })
  }

  async function refreshMainRolloutPreview(id: string, createdBy: string): Promise<StoredDeploymentPreview> {
    if (!capabilities.mainInstance || !capabilities.mainClientAdmission) throw new HttpError(409, 'MAIN rollout preview recovery is unavailable')
    const existing = await state.withStore(async () => {
      const value = await findPreview(id, createdBy)
      if (!value || !value.selection.mainRollout || value.selection.scope !== 'client' || !value.selection.allLatest || value.selection.targets.length || value.selection.autoConfirmCore) {
        throw new HttpError(409, 'not an original MAIN rollout request')
      }
      if (value.withdrawnAt || value.supersededBy || value.error || value.rejectedTargets?.length) throw new HttpError(409, 'original MAIN rollout request is not recoverable')
      return structuredClone(value)
    })
    if (existing.plan || existing.authorizedAt) return existing
    const waiting = await state.withStore(async () => {
      for (const predecessor of existing.predecessorHosts) {
        const host = (await findExecution(predecessor.planId))?.hosts.find(item => item.nodeId === predecessor.nodeId)
        if (!host) throw new HttpError(409, 'original MAIN rollout predecessor evidence is unavailable')
        if (!isTerminalPhase(host.phase)) return true
      }
      return false
    })
    if (waiting) return existing
    const eligible = await capabilities.catalog()
    if (!eligible.candidate || eligible.candidate.id !== existing.candidateId) throw new HttpError(409, 'MAIN candidate changed before original preview could freeze')
    await capabilities.assertClientAdmission?.(eligible.candidate, existing.selection)
    const frozen = await releaseSnapshot(existing)
    for (const release of frozen.releases) {
      if (!eligible.releases.some(current => current.componentId === release.componentId && current.version === release.version && current.sha256 === release.sha256)) {
        throw new HttpError(409, 'original MAIN rollout catalog was withdrawn or changed')
      }
    }
    const nodes = await state.withStore(async () => {
      assertControlPushEligibleNodeIds(existing.selection.nodeIds, state.current.nodes)
      return snapshotNodes()
    })
    if (existing.selection.nodeIds.some(nodeId => !nodes.some(node => node.id === nodeId && !['revoked', 'uninstalled'].includes(node.lifecycle ?? '')))) {
      throw new HttpError(409, 'frozen MAIN rollout device is no longer eligible')
    }
    const projected = {
      ...existing,
      hostTargets: existing.predecessorIds.length
        ? ['server', ...existing.selection.nodeIds].map(nodeId => ({
          nodeId,
          targets: structuredClone(existing.desiredTargets.find(host => host.nodeId === nodeId)?.targets ?? []),
        }))
        : existing.hostTargets,
    }
    const relevant = deploymentBaselineNodes(existing.selection, frozen.baselineReleases, nodes, projected.hostTargets)
    const capturedServer = await capabilities.serverComponents(buildServerComponentQuery(relevant, [...frozen.baselineReleases, ...frozen.releases], candidateReleaseIds(existing.selection, frozen.releases, projected.hostTargets)))
    const actual = await baselines(relevant, frozen.baselineReleases, frozen.releases, dependencyOnlyNodes(existing.selection, relevant, projected.hostTargets), candidateReleaseIds(existing.selection, frozen.releases, projected.hostTargets), existing.selection, capturedServer)
    const { plan, compatibilityWarnings } = build(projected, actual, frozen.releases, eligible.candidate)
    await assertClientPlanCompatibility(projected.selection, plan, relevant, frozen.baselineReleases, frozen.releases,
      { expectedRevision: eligible.revision, expectedCandidateId: eligible.candidate?.id })
    for (const host of plan.hosts) {
      for (const item of host.components) {
        if (host.validationMode === 'version' ? item.change : item.enabled || item.change) assertDeploymentCandidateRelease(eligible.candidate, item.release)
      }
    }
    await capabilities.assertClientAdmission?.(eligible.candidate, admissionSelection(existing.selection, plan))
    await capabilities.checkPluginUsage?.(computeUsageHosts(plan))
    return state.withStore(async () => {
      const value = (await findPreview(id, createdBy))!
      if (value.plan || value.authorizedAt) return structuredClone(value)
      assertNotHeld()
      if (value.withdrawnAt || value.supersededBy || value.error) throw new HttpError(409, 'original MAIN rollout request changed during recovery')
      if (executions().some(execution => activeHostOverlap(plan, execution, concurrentClient))) throw new HttpError(409, 'original MAIN rollout still overlaps active deployment work')
      if (!isDeepStrictEqual(snapshotNodesIdentity(relevant, plan), snapshotNodesIdentity(deploymentBaselineNodes(existing.selection, frozen.baselineReleases, snapshotNodes(), projected.hostTargets), plan))) {
        throw new HttpError(409, 'MAIN rollout installations changed while freezing original request')
      }
      value.plan = plan
      value.hostTargets = projected.hostTargets
      value.predecessorIds = []
      value.predecessorHosts = []
      value.compatibilityWarnings = compatibilityWarnings
      value.isolated = previewIsolation(actual, plan)
      value.impact = computePreviewImpact(existing.selection, frozen.releases, capturedServer, existing.selection.scope === 'server' ? serviceConsumers(state.current.nodes) : relevant, actual, plan, compatibilityWarnings, clock)
      value.changeReasons = previewChangeReasons(plan, actual)
      delete value.operationConflicts
      delete value.duplicateOperations
      delete value.blockingReasons
      await save()
      observe.event('control.deployment.previewed', { planId: id, frozenPlanId: plan.id, hosts: plan.hosts.length, queued: false, recovered: true })
      return structuredClone(value)
    })
  }

  const retirementInstructions = (nodeId: string): Promise<PluginRetirementInstruction[]> => {
    if (!executions().length && !capabilities.mainClientAdmission) return Promise.resolve([])
    const node = state.current.nodes.find(item => item.id === nodeId)
    if (node && !isControlPushEligibleNode(node)) return Promise.resolve([])
    return collectNodeRetirementInstructions({
      nodeId,
      held: Boolean(state.current.mainDeploymentHold),
      nodes: state.current.nodes,
      executions: executions(),
      mainClientAdmission: capabilities.mainClientAdmission ? () => capabilities.mainClientAdmission!() : undefined,
      isValidationExecution: validationExecution,
    })
  }

  const recordRetirementReports = (nodeId: string, reports: PluginRetirementReport[]): Promise<void> => applyNodeRetirementReports({
    nodes: state.current.nodes,
    nodeId,
    reports,
    findPreview: id => findPreview(id),
    timestamp,
  })

  const previewTerminationReason = (value: StoredDeploymentPreview) => {
    if (value.error) return `deployment request failed: ${value.error}`
    if (value.supersededBy) return 'deployment request was superseded'
    if (value.withdrawnAt) return 'deployment request was withdrawn'
    if (value.blockingReasons?.length) return `所选目标无法形成可执行计划：${value.blockingReasons.join('；')}`
    return undefined
  }
  const assertPreviewStartable = (value: StoredDeploymentPreview) => {
    const reason = previewTerminationReason(value)
    if (reason) throw new HttpError(409, reason)
  }

  async function start(
    id: string,
    createdBy: string,
    actor?: AdminActor,
    requestedPolicy?: Extract<DeploymentSwitchPolicy, 'independent' | 'manual'>,
  ): Promise<StoredDeploymentPreview> {
    const existing = await state.withStore(async () => {
      const value = await findPreview(id, createdBy)
      if (!value) throw new HttpError(404, 'deployment preview not found')
      return structuredClone(value)
    })
    await refreshEligibility(existing.selection.scope === 'server' ? 'server' : undefined)
    const switchPolicy = requestedPolicy ?? 'independent'

    if (existing.authorizedAt) {
      return state.withStore(async () => {
        const current = await findPreview(id, createdBy)
        if (!current) throw new HttpError(404, 'deployment preview not found')
        assertPreviewStartable(current)
        if (requestedPolicy !== undefined && current.switchPolicy && current.switchPolicy !== requestedPolicy) {
          throw new HttpError(409, 'deployment switch policy differs from the authorized request')
        }
        return structuredClone(current)
      })
    }
    assertPreviewStartable(existing)
    const selection = existing.selection
    const explicitServerTargets = selection.scope === 'server' && !existing.candidateId && !selection.allLatest && !selection.latestTargets?.length
      && !selection.pluginIds?.length && !selection.disableTargets?.length && !selection.action
      && (selection.enableTargets ?? []).every(targetId => selection.targets.some(target => target.componentId === targetId)) ? selection.targets : []
    const verifiesServerTargets = (plan?: FrozenDeploymentPlan) => {
      const server = plan?.hosts.find(host => host.role === 'server')
      return explicitServerTargets.length > 0 && !server?.isolated?.some(item => item.independenceUnverified)
        && explicitServerTargets.every(target => server?.components.some(item => item.release.componentId === target.componentId
          && item.release.version === target.version && item.enabled && !item.change
          && item.baseline?.enabled && item.baseline.version === target.version && item.baseline.artifactSha256 === item.release.sha256))
    }
    const verifiedServerTargets = existing.isolated?.some(item => item.nodeId === 'server') && verifiesServerTargets(existing.plan)
    const isolatedTarget = existing.isolated?.some(item => (!verifiedServerTargets || item.independenceUnverified
      || explicitServerTargets.some(target => target.componentId === item.componentId))
      && (selection.nodeIds.includes(item.nodeId) || existing.plan?.hosts.some(host => host.nodeId === item.nodeId)))
    if (existing.selection.clientValidationMode !== 'version' && isolatedTarget && existing.plan && !existing.plan.hosts.some(isChangingHost)) {
      throw new HttpError(409, '没有可执行的升级项；请处理预览中的隔离组件')
    }
    const eligible = await capabilities.catalog([...existing.desiredTargets.flatMap(host => host.targets), ...clientRolloutReferences(existing.selection)], 'current')
    await assertClientBatchPublications(existing.selection, eligible.releases)
    if (eligible.candidate) await capabilities.assertClientAdmission?.(eligible.candidate, existing.plan ? admissionSelection(existing.selection, existing.plan) : existing.selection)
    if (eligible.candidate?.id !== existing.candidateId) throw new HttpError(409, 'main candidate changed; create a new preview')
    const queuedBatch = await state.withStore(async () => {
      const targetIds = [
        ...existing.selection.nodeIds,
        ...(existing.plan?.hosts.filter(host => host.role === 'client').map(host => host.nodeId) ?? []),
      ]
      if (targetIds.length) assertControlPushEligibleNodeIds(targetIds, state.current.nodes)
      return assertBatchSelection(existing.selection, existing.candidateId, createdBy, existing.id)
    })
    if (eligible.candidate && !existing.plan && (!queuedBatch || !existing.predecessorIds.length
      || existing.desiredTargets.some(host => host.nodeId !== existing.selection.nodeIds[0]))) {
      throw new HttpError(409, 'main requires a complete frozen plan or an original per-device queued intent')
    }
    if (eligible.candidate && existing.plan) {
      for (const host of existing.plan.hosts) {
        for (const item of host.components) {
          if (host.validationMode === 'version' ? item.change : item.enabled || item.change) assertDeploymentCandidateRelease(eligible.candidate, item.release)
        }
      }
    }
    const frozen = await releaseSnapshot(existing)
    if (existing.selection.pluginAction !== 'disable') {
      assertEnvironmentComponentsAllowed([
        ...existing.selection.targets.map(item => item.componentId),
        ...(existing.selection.enableTargets ?? []),
        ...(existing.selection.latestTargets ?? []),
        ...existing.desiredTargets.flatMap(host => host.targets.map(item => item.componentId)),
      ], capabilities.environmentPlugins())
    }
    if (existing.plan) {
      assertEnvironmentDeploymentAllowed(existing.plan, capabilities.environmentPlugins())
      await capabilities.checkPluginUsage?.(computeUsageHosts(existing.plan))
    } else {
      await capabilities.checkPluginUsage?.(existing.desiredTargets.filter(host => host.nodeId !== 'server').map(host => ({
        nodeId: host.nodeId,
        releases: host.targets.map(target => frozen.releases.find(release => release.componentId === target.componentId && release.version === target.version)!).filter(Boolean),
      })))
    }
    for (const host of existing.desiredTargets) {
      for (const target of host.targets) {
        if (existing.selection.disableTargets?.includes(target.componentId)) continue
        if (!eligible.releases.some(release => release.componentId === target.componentId && release.version === target.version
          && frozen.releases.some(candidate => candidate.componentId === release.componentId && candidate.version === release.version && candidate.sha256 === release.sha256))) {
          throw new HttpError(409, 'deployment target was withdrawn or changed')
        }
      }
    }
    const nodes = await state.withStore(async () => snapshotNodes())
    const relevantNodes = existing.plan ? deploymentBaselineNodes(existing.selection, frozen.baselineReleases, nodes, existing.hostTargets) : []
    const capturedServer = existing.selection.action === 'rollback'
      ? await capabilities.serverComponents({ componentIds: [existing.selection.targets[0]!.componentId] })
      : undefined
    if (capturedServer) assertServerRollbackIdentity(existing.selection, capturedServer, frozen.releases)
    if (existing.plan) await assertClientPlanCompatibility(existing.selection, existing.plan, relevantNodes, frozen.baselineReleases, frozen.releases,
      { expectedRevision: eligible.revision, expectedCandidateId: eligible.candidate?.id })
    const actual = existing.plan
      ? await baselines(relevantNodes, frozen.baselineReleases, frozen.releases, dependencyOnlyNodes(existing.selection, relevantNodes, existing.hostTargets), candidateReleaseIds(existing.selection, frozen.releases, existing.hostTargets), existing.selection, capturedServer)
      : undefined
    const refreshed = existing.plan && existing.selection.clientValidationMode !== 'version' ? build(existing, actual!, frozen.releases, eligible.candidate) : undefined
    if (verifiedServerTargets && !verifiesServerTargets(refreshed?.plan)) throw new HttpError(409, 'exact server verification changed after preview')
    return state.withStore(async () => {
      const value = (await findPreview(id, createdBy))!
      assertPreviewStartable(value)
      if (value.authorizedAt) {
        if (requestedPolicy !== undefined && value.switchPolicy && value.switchPolicy !== requestedPolicy) {
          throw new HttpError(409, 'deployment switch policy differs from the authorized request')
        }
        return structuredClone(value)
      }
      assertNotHeld()
      assertBatchSelection(value.selection, value.candidateId, createdBy, value.id)
      if (eligible.candidate) assertMainPlanAvailable(value.plan)
      if (value.plan) {
        if (value.selection.clientValidationMode !== 'version' && !isDeepStrictEqual(snapshotNodesIdentity(relevantNodes, value.plan), snapshotNodesIdentity(deploymentBaselineNodes(value.selection, frozen.baselineReleases, snapshotNodes(), value.hostTargets), value.plan))) {
          throw new HttpError(409, 'deployment transaction installations changed during authorization')
        }
        validateFrozenBaselines(value.plan, actual!, value.selection.disableTargets)
        if (refreshed) validateFrozenTransactionTerms(value.plan, refreshed.plan)
        const predecessors: Array<{ planId: string; nodeId: string }> = []
        for (const host of value.plan.hosts.filter(isChangingHost)) {
          const active = executions().find(execution => execution.hosts.some(status => status.nodeId === host.nodeId && !isTerminalPhase(status.phase))
            && overlappingHostTransactions(host, execution.plan.hosts.find(item => item.nodeId === host.nodeId)!, concurrentClient(host.nodeId)))
          if (!active) continue
          const requestedIds = new Set(host.components.filter(item => item.change).map(item => item.release.componentId))
          const activeHost = active.plan.hosts.find(item => item.nodeId === host.nodeId)!
          if (activeHost.components.some(item => item.change && requestedIds.has(item.release.componentId))) {
            throw new HttpError(409, 'another deployment started after preview for the same component; create a new preview')
          }
          predecessors.push({ planId: active.plan.id, nodeId: host.nodeId })
        }
        if (predecessors.length) {
          value.predecessorHosts = predecessors
          value.predecessorIds = [...new Set(predecessors.map(item => item.planId))]
          value.plan = undefined
        } else {
          executions().push(beginExecution(value.plan, switchPolicy, value.id))
          value.childPlanId = value.plan.id
        }
      }
      value.authorizedAt = timestamp()
      value.switchPolicy = switchPolicy
      if (actor) value.authorizedActor = structuredClone(actor)
      await save()
      observe.event('control.deployment.started', { planId: value.id, queued: !value.plan, hosts: value.plan?.hosts.length ?? 0 })
      return structuredClone(value)
    })
  }

  function mainHoldStatus(): import('../../contracts/admin-deployment.js').MainInstallationHoldStatus {
    return structuredClone({
      hold: state.current.mainDeploymentHold ?? null,
      deployments: executions().filter(blockingMainExecution).map(execution => ({
        requestId: execution.requestId,
        planId: execution.plan.id,
        candidateId: execution.plan.candidateId,
        hosts: execution.hosts.map(host => ({ nodeId: host.nodeId, phase: host.phase, ...(host.error ? { error: host.error } : {}) })),
      })),
    })
  }

  async function mainHold(action: MainInstallationHoldAction, candidateId: string, createdBy: string, previousHold?: MainInstallationHold) {
    if (!['acquire', 'release', 'cancel', 'reconcile'].includes(action) || !/^[a-f0-9]{64}$/.test(candidateId)
      || (action === 'reconcile' ? !isMainInstallationHold(previousHold) || !createdBy : previousHold !== undefined)) {
      throw new HttpError(409, 'main installation hold is unavailable or invalid')
    }
    const selected = action === 'release' && capabilities.mainInstance ? (await capabilities.catalog()).candidate : undefined
    if (action === 'release' && selected && selected.id !== candidateId) throw new HttpError(409, 'installed Control does not select the held candidate')
    return state.withStore(async () => {
      if (action === 'acquire' || action === 'reconcile') {
        if (hasActiveServerInstallWork(state.current)) throw new HttpError(409, 'main has active deployment work: Service transaction is still active or queued')
      }
      const held = state.current.mainDeploymentHold
      if (action === 'reconcile') {
        if (!isDeepStrictEqual(held, previousHold)) throw new HttpError(409, 'main installation hold changed before reconciliation')
        state.current.mainDeploymentHold = { candidateId, createdBy, createdAt: timestamp() }
      } else if (held && held.candidateId !== candidateId) throw new HttpError(409, 'another main candidate owns the installation hold')
      else if (action === 'acquire') state.current.mainDeploymentHold = held ?? { candidateId, createdBy, createdAt: timestamp() }
      else delete state.current.mainDeploymentHold
      await save()
      observe.event('control.deployment.main-hold', {
        candidateId,
        action,
        createdBy,
        ...(action === 'reconcile' ? {
          previousCandidateId: previousHold!.candidateId,
          previousCreatedBy: previousHold!.createdBy,
          previousCreatedAt: previousHold!.createdAt,
          createdAt: state.current.mainDeploymentHold!.createdAt,
        } : {}),
      })
      return { candidateId, held: action === 'acquire' || action === 'reconcile' }
    })
  }

  async function authorizeSwitch(id: string, createdBy: string, actor?: AdminActor): Promise<StoredDeploymentPreview> {
    return state.withStore(async () => {
      const value = await findPreview(id, createdBy)
      if (!value) throw new HttpError(404, 'deployment preview not found')
      if (!value.authorizedAt || value.switchPolicy !== 'manual' || value.withdrawnAt || value.error) throw new HttpError(409, 'manual preparation is not available for switching')
      const execution = await findExecutionForRequest(id)
      if (!execution) throw new HttpError(409, 'deployment has not frozen an executable plan')
      const server = execution.hosts.find(item => execution.plan.hosts.find(host => host.nodeId === item.nodeId)?.role === 'server')!
      if (['failed', 'rolled-back', 'revoked', 'superseded'].includes(server.phase) || execution.withdrawnAt) throw new HttpError(409, 'Service deployment cannot be switched')
      if (!['ready', 'switching', 'restoring', 'completed'].includes(server.phase)) throw new HttpError(409, 'Service preparation has not completed')
      if (!execution.switchAuthorizedAt) {
        execution.switchAuthorizedAt = timestamp()
        await save()
        observe.event('control.deployment.switch-authorized', { planId: execution.plan.id, actorId: actor?.userId ?? createdBy })
      }
      return structuredClone(value)
    })
  }

  function acknowledgeClientDelivery(execution: StoredDeploymentExecution, nodeId: string): boolean {
    if (execution.plan.hosts.find(host => host.nodeId === nodeId)?.role !== 'client') return false
    const parent = executions().find(item => clientStageChildren(item).includes(execution))
    let changed = false
    const at = timestamp()
    for (const owner of parent ? [execution, parent] : [execution]) {
      const host = owner.hosts.find(item => item.nodeId === nodeId)!
      if (!host.receivedAt) {
        host.receivedAt = at
        changed = true
        observe.event('control.deployment.received', { planId: owner.plan.id, preparationId: host.preparationId, 'target.nodeId': nodeId })
      }
    }
    return changed
  }

  async function receive(nodeId: string, receipts: unknown): Promise<{ changed: boolean; errors: Array<{ planId: string; error: string }>; acknowledged: string[] }> {
    const errors: Array<{ planId: string; error: string }> = []
    const acknowledged: string[] = []
    if (receipts === undefined) return { changed: false, errors, acknowledged }
    if (!Array.isArray(receipts) || receipts.length > 32) throw new HttpError(400, 'invalid deployment receipts')
    if (!receipts.length) return { changed: false, errors, acknowledged }
    let changed = false
    for (const raw of receipts) {
      const receipt = raw as HostPlanReceipt
      if (!receipt || receipt.nodeId !== nodeId || typeof receipt.planId !== 'string' || typeof receipt.confirmed !== 'boolean'
        || !receipt.installations || typeof receipt.installations !== 'object' || Array.isArray(receipt.installations)
        || receipt.error !== undefined && (typeof receipt.error !== 'string' || receipt.error.length > 4096)) {
        throw new HttpError(400, 'invalid deployment receipt identity')
      }
      for (const installation of Object.values(receipt.installations)) {
        try { checkInstallation(installation) } catch { throw new HttpError(400, 'invalid deployment receipt installation') }
      }
      try {
        const execution = await findExecution(receipt.planId)
        if (!execution) throw new Error('deployment receipt refers to an unknown plan')
        const status = execution.hosts.find(host => host.nodeId === nodeId)
        if (execution.plan.hosts.find(host => host.nodeId === nodeId)?.retirement && !status?.retirementVerifiedAt && !['failed', 'cancelled'].includes(receipt.phase)) {
          throw new Error('deployment retirement prerequisite has not been verified')
        }
        if (status && ['superseded', 'revoked'].includes(status.phase) && receipt.phase !== 'cancelled') {
          observe.event('control.deployment.receipt.rejected', { planId: receipt.planId, 'target.nodeId': nodeId, reason: status.phase })
          continue
        }
        if (status?.receipt && isDeepStrictEqual(status.receipt, receipt)
          && ['completed', 'rolled-back', 'failed', 'cancelled'].includes(receipt.phase)) {
          changed = acknowledgeClientDelivery(execution, nodeId) || changed
          acknowledged.push(receipt.planId)
          continue
        }
        if (['ready', 'completed', 'rolled-back', 'cancelled'].includes(receipt.phase)) {
          const node = state.current.nodes.find(item => item.id === nodeId)!
          const required = requiredHealthyMembers(execution.plan.hosts.find(host => host.nodeId === nodeId)!)
          for (const [id, installation] of Object.entries(receipt.installations)) {
            const actual = node.components.find(component => component.id === id)
            if (!installationEqual(actual?.installation ?? null, installation)
              || receipt.phase === 'completed' && installation?.enabled && required.has(id) && actual?.health !== 'healthy') {
              throw new Error('deployment receipt differs from current heartbeat installation')
            }
          }
        }
        const received = receiveDeploymentReceipt(execution, receipt, timestamp())
        changed = received || changed
        if (received) changed = acknowledgeClientDelivery(execution, nodeId) || changed
        const parent = executions().find(item => clientStageChildren(item).includes(execution))
        if (parent) {
          const node = state.current.nodes.find(item => item.id === nodeId)!
          changed = synchronizeClientStages(parent, nodeId, Object.fromEntries(node.components.map(item => [item.id, item.installation ?? null])), timestamp()) || changed
          observe.event('control.deployment.stage.receipt', { planId: parent.plan.id, stagePlanId: execution.plan.id, nodeId, phase: receipt.phase })
        }
        observe.event('control.deployment.receipt', { planId: receipt.planId, 'target.nodeId': nodeId, phase: receipt.phase })
        if (['completed', 'rolled-back', 'failed', 'cancelled'].includes(receipt.phase)) acknowledged.push(receipt.planId)
      } catch (error) {
        const reason = errorMessage(error)
        errors.push({ planId: receipt.planId, error: reason })
        observe.event('control.deployment.receipt.rejected', { planId: receipt.planId, 'target.nodeId': nodeId, reason })
      }
    }
    return { changed, errors, acknowledged }
  }

  function serviceDependencyIds(nodeId: string): string[] {
    return [...new Set(executions().flatMap(execution => {
      if (!execution.hosts.some(host => host.nodeId === nodeId && !isTerminalPhase(host.phase))) return []
      const host = execution.plan.hosts.find(item => item.nodeId === nodeId)!
      return deploymentServiceRequirements(execution.plan, host).map(item => item.release.componentId)
    }))]
  }

  let clientEligibilityFailure: string | undefined
  const reportedHeldPlans = new Map<string, Set<string>>()

  async function instructions(nodeId: string, serviceComponents: ComponentState[], heldValue?: unknown): Promise<{ instructions: DeploymentInstruction[]; changed: boolean }> {
    if (heldValue === undefined) reportedHeldPlans.set(nodeId, new Set())
    if (heldValue === undefined && !executions().length && !capabilities.mainClientAdmission) return { instructions: [], changed: false }
    const targetNode = state.current.nodes.find(item => item.id === nodeId)
    if (targetNode && !isControlPushEligibleNode(targetNode)) return { instructions: [], changed: false }
    const plural = Array.isArray(heldValue)
    const held = (plural ? heldValue : heldValue === undefined || heldValue === null ? [] : [heldValue]) as HeldDeployment[]
    if (held.length > 1024 || new Set(held.map(item => item?.planId)).size !== held.length
      || held.some(item => !item || typeof item !== 'object' || !/^[a-f0-9]{64}$/.test(item.planId) || !/^[a-f0-9]{64}$/.test(item.preparationId))) {
      throw new HttpError(400, 'invalid held deployment identity')
    }
    const heldExecutions = await Promise.all(held.map(async item => {
      const execution = await findExecution(item.planId)
      if (!execution || execution.hosts.find(host => host.nodeId === nodeId)?.preparationId !== item.preparationId) {
        throw new HttpError(409, 'held deployment refers to an unknown preparation')
      }
      return execution
    }))
    reportedHeldPlans.set(nodeId, new Set(held.map(item => item.planId)))
    const result: DeploymentInstruction[] = []
    let changed = false
    const active = executions().filter(execution => execution.hosts.some(host => host.nodeId === nodeId && !isTerminalPhase(host.phase)))
    const admission = await capabilities.mainClientAdmission?.()
    const installationHeld = Boolean(state.current.mainDeploymentHold || clientEligibilityFailure)
    if (active.length > 1 && !plural) throw new HttpError(409, 'device has multiple executable deployment plans')
    for (const execution of heldExecutions) changed = acknowledgeClientDelivery(execution, nodeId) || changed
    const serviceInstallationsSnapshot = () => Object.fromEntries(serviceComponents.map(component => [component.id, component.health === 'healthy' ? component.installation ?? null : null]))
    for (const execution of executions()) {
      const hostStatus = execution.hosts.find(host => host.nodeId === nodeId)
      if (!hostStatus || hostStatus.phase === 'superseded' || hostStatus.phase === 'revoked') continue
      if (!active.includes(execution)) continue
      if (admission && mainClientExecution(execution) && ['preparing', 'ready'].includes(hostStatus.phase)
        && (installationHeld || !admission.accepted && !validationExecution(execution, admission))) continue
      const frozenHost = execution.plan.hosts.find(host => host.nodeId === nodeId)!
      const child = activeClientStage(execution, nodeId)
      const target = child ?? execution
      const targetHost = target.plan.hosts.find(item => item.nodeId === nodeId)!
      const targetState = target.hosts.find(item => item.nodeId === nodeId)!
      if (installationHeld) {
        if (['switching', 'restoring'].includes(targetState.phase)) {
          result.push({
            planId: target.plan.id,
            preparationId: targetState.preparationId,
            host: structuredClone(targetHost),
            action: 'query',
            ...(child && targetHost.stagedUpdate ? { updateGroup: { parentPlanId: execution.plan.id, phase: targetHost.stagedUpdate.phase, outcome: 'running' as const } } : {}),
            serviceRequirements: structuredClone(deploymentServiceRequirements(target.plan, targetHost)),
            serviceInstallations: serviceInstallationsSnapshot(),
          })
        }
        continue
      }
      if (frozenHost.retirement && !hostStatus.retirementVerifiedAt && retirementReplayState(state.current.nodes, execution, nodeId) !== 'deferred') {
        try {
          if (!isRetirementComplete(state.current.nodes, nodeId, frozenHost.retirement, execution.requestId, execution.plan)) continue
          hostStatus.retirementVerifiedAt = timestamp()
          hostStatus.updatedAt = timestamp()
          changed = true
          observe.event('control.deployment.retirement.verified', { requestId: execution.requestId, planId: execution.plan.id, nodeId, candidateId: execution.plan.candidateId })
          if (!frozenHost.components.some(item => item.change)) { hostStatus.phase = 'completed'; continue }
        } catch (error) {
          hostStatus.phase = 'failed'
          hostStatus.updatedAt = timestamp()
          recordDeploymentError(execution, nodeId, errorMessage(error), timestamp())
          changed = true
          continue
        }
      }
      const required = deploymentServiceRequirements(target.plan, targetHost)
      if (targetState.phase === 'ready' && !hostStatus.skippedComponentIds?.length) {
        const exactServices = required.every(item => !item.enabled || serviceComponents.some(component => component.id === item.release.componentId
          && component.health === 'healthy' && component.installation?.artifactSha256 === item.release.sha256 && component.installation.version === item.release.version))
        const error = mainClientExecution(execution) && admission && admission.candidate.id !== execution.plan.candidateId && execution.plan.schemaVersion === 2
          ? retainedMainServiceError(frozenHost, serviceComponents, admission.candidate)
          : !exactServices ? 'retained deployment Service dependencies do not match the healthy frozen identities; original deployment is retained' : undefined
        if (error) {
          if (mainClientExecution(execution)) changed = recordDeploymentError(execution, nodeId, error, timestamp()) || changed
          continue
        }
      }
      const stageBefore = child ? JSON.stringify(child) : undefined
      if (child) {
        const node = capabilities.state.current.nodes.find(item => item.id === nodeId)!
        changed = synchronizeClientStages(execution, nodeId, Object.fromEntries(node.components.map(item => [item.id, item.installation ?? null])), timestamp()) || changed
      }
      const previousPhase = hostStatus.phase
      const instruction = child ? clientStageInstruction(execution, child, nodeId, timestamp()) : deploymentInstruction(execution, nodeId, timestamp())
      if (instruction && mainClientExecution(execution)) delete instruction.allowIndependentPreparationSwitch
      if (child) {
        const node = capabilities.state.current.nodes.find(item => item.id === nodeId)!
        changed = synchronizeClientStages(execution, nodeId, Object.fromEntries(node.components.map(item => [item.id, item.installation ?? null])), timestamp()) || changed
      }
      changed ||= hostStatus.phase !== previousPhase || !!child && JSON.stringify(child) !== stageBefore
      if (instruction) {
        instruction.serviceInstallations = serviceInstallationsSnapshot()
        instruction.artifactUrls = Object.fromEntries([...instruction.host.components.filter(item => item.change).map(item => item.release), ...(instruction.host.stagedUpdate?.downloads ?? [])].map(release => [release.sha256, capabilities.artifactUrl(release)]))
        result.push(instruction)
      }
    }
    for (const latest of heldExecutions.filter(execution => execution.hosts.some(host => host.nodeId === nodeId && ['completed', 'rolled-back', 'failed'].includes(host.phase))
      && execution.plan.hosts.find(host => host.nodeId === nodeId)?.components.some(item => item.change))
      .filter(execution => !active.includes(execution))) {
      const status = latest.hosts.find(host => host.nodeId === nodeId)!
      const host = latest.plan.hosts.find(item => item.nodeId === nodeId)!
      const parent = executions().find(item => clientStageChildren(item).includes(latest))
      const parentState = parent?.hosts.find(item => item.nodeId === nodeId)
      result.push({
        planId: latest.plan.id,
        preparationId: status.preparationId,
        host: structuredClone(host),
        action: 'query',
        ...(parent && host.stagedUpdate ? {
          updateGroup: {
            parentPlanId: parent.plan.id,
            phase: host.stagedUpdate.phase,
            outcome: parentState?.phase === 'completed' ? 'completed' as const : parentState && isTerminalPhase(parentState.phase) ? 'failed' as const : 'running' as const,
            ...(parentState?.error ? { error: parentState.error } : {}),
          },
        } : {}),
        serviceRequirements: structuredClone(deploymentServiceRequirements(latest.plan, host)),
        serviceInstallations: serviceInstallationsSnapshot(),
      })
    }
    for (const cancelled of heldExecutions.filter(execution => ['superseded', 'revoked'].includes(execution.hosts.find(host => host.nodeId === nodeId)!.phase)
      || executions().some(parent => clientStageChildren(parent).includes(execution) && parent.hosts.some(host => host.nodeId === nodeId && ['superseded', 'revoked'].includes(host.phase))))) {
      const parent = executions().find(item => clientStageChildren(item).includes(cancelled))
      const instruction = parent ? clientStageInstruction(parent, cancelled, nodeId, timestamp()) : deploymentInstruction(cancelled, nodeId, timestamp())
      if (parent) changed = true
      if (instruction) {
        instruction.serviceInstallations = serviceInstallationsSnapshot()
        result.unshift(instruction)
      }
    }
    return { instructions: result, changed }
  }

  function owns(nodeId: string, componentId: string): boolean {
    return Boolean(state.current.deploymentArchives?.some(item => item.kind === 'execution'
      && item.status.execution?.hosts.some(host => host.nodeId === nodeId && !['superseded', 'revoked'].includes(host.phase))
      && item.ownership?.some(host => host.nodeId === nodeId && host.componentIds.includes(componentId))))
      || executions().some(execution => execution.hosts.some(host => host.nodeId === nodeId && !['superseded', 'revoked'].includes(host.phase))
        && execution.plan.hosts.find(host => host.nodeId === nodeId)?.components.some(item => item.release.componentId === componentId))
  }

  async function withdraw(id: string, createdBy: string, actor?: AdminActor, options?: { unconfirmedOnly: true }) {
    return state.withStore(async () => {
      const request = await findPreview(id, createdBy)
      const execution = await findExecution(request?.childPlanId ?? id, createdBy)
      if (!execution && !request) throw new HttpError(404, 'deployment not found')
      if (!options?.unconfirmedOnly && execution && execution.hosts.every(host => isTerminalPhase(host.phase))) {
        throw new HttpError(409, '部署任务已结束，终态任务不可撤回')
      }
      if (options?.unconfirmedOnly) {
        if (!request?.selection.mainRolloutParentId || request.selection.scope !== 'client' || request.selection.nodeIds.length !== 1) {
          throw new HttpError(409, 'only an original MAIN device preparation may be superseded')
        }
        const targets = execution ? [execution, ...clientStageChildren(execution)] : []
        if (targets.some(item => item.hosts.some(host => host.nodeId !== 'server' && (host.receipt?.confirmed || !['preparing', 'ready'].includes(host.phase))))) {
          return structuredClone(execution ?? request)
        }
      }
      const at = timestamp()
      if (request && !request.withdrawnAt) {
        request.withdrawnAt = at
        if (actor) request.withdrawnActor = structuredClone(actor)
      }
      if (execution) {
        withdrawDeployment(execution, at)
        for (const child of clientStageChildren(execution)) withdrawDeployment(child, at)
      }
      await save()
      observe.event('control.deployment.withdrawn', { planId: execution?.plan.id ?? id, requestId: request?.id ?? execution!.requestId, hosts: execution?.hosts.length ?? 0, queued: !execution })
      return structuredClone(execution ?? request!)
    })
  }

  async function reconcileError(planId: string, targetNodeId: string, preparationId: string, reason: string, actor: AdminActor) {
    const evidence = await state.withStore(async () => {
      const execution = await findExecution(planId)
      if (!execution) throw new HttpError(404, 'deployment not found')
      const target = execution.hosts.find(item => item.nodeId === targetNodeId)
      const host = execution.plan.hosts.find(item => item.nodeId === targetNodeId)
      if (!target || !host) throw new HttpError(409, 'deployment target is missing')
      const components = host.role === 'client' ? snapshotNodes().find(item => item.id === targetNodeId)?.components : undefined
      if (host.role === 'client' && !components) throw new HttpError(409, 'deployment target has no current component state')
      return { execution: structuredClone(execution), host: structuredClone(host), components: structuredClone(components) }
    })
    const components = evidence.components ?? await capabilities.serverComponents({ componentIds: evidence.host.components.map(item => item.release.componentId) })
    const receipt = evidence.execution.hosts.find(item => item.nodeId === targetNodeId)?.receipt
    if (!receipt) throw new HttpError(409, 'deployment target has no completion evidence')
    verifyDeploymentReconciliationState(evidence.host, receipt, components)
    return state.withStore(async () => {
      const execution = await findExecution(planId)
      if (!execution) throw new HttpError(404, 'deployment not found')
      reconcileStoredDeploymentError(execution, targetNodeId, preparationId, reason, actor, timestamp())
      await save()
      observe.event('control.deployment.error.reconciled', { planId, 'target.nodeId': targetNodeId, preparationId, actorId: actor.userId })
      return structuredClone(execution)
    })
  }

  async function reconcileLegacyClient(nodeId: string, reason: string, actor: AdminActor): Promise<LegacyClientReconciliationResult> {
    const trimmedReason = reason.trim()
    if (!trimmedReason || trimmedReason.length > 512) throw new HttpError(400, 'invalid legacy client reconciliation reason')
    return state.withStore(async () => {
      const node = state.current.nodes.find(item => item.id === nodeId)
      if (!node) throw new HttpError(404, 'deployment device not found')
      if (['revoked', 'uninstalled'].includes(node.lifecycle ?? '')) {
        throw new HttpError(409, 'client is no longer eligible for legacy deployment reconciliation')
      }
      if (!isControlPushEligibleNode(node)) throw new HttpError(409, REMOTE_HEADLESS_ROLLOUT_ERROR)
      if (node.clientUpdateProtocol !== 1) throw new HttpError(409, 'legacy deployment reconciliation requires a protocol 1 client')
      if (node.health === 'offline' || !Number.isFinite(Date.parse(node.lastSeenAt)) || capabilities.now() - Date.parse(node.lastSeenAt) > capabilities.offlineAfterMs) {
        throw new HttpError(409, 'legacy deployment reconciliation requires an online protocol 1 client')
      }
      const pendingExecutions = executions().filter(execution =>
        execution.hosts.some(host => host.nodeId === nodeId && !isTerminalPhase(host.phase)))
      const pendingPreviews = previews().filter(item =>
        item.authorizedAt && !item.childPlanId && !item.withdrawnAt && !item.supersededBy
        && !item.error && item.selection.nodeIds.includes(nodeId) && !item.repairedNodeIds?.includes(nodeId))
      if (!pendingExecutions.length && !pendingPreviews.length) {
        throw new HttpError(409, 'client has no unresolved legacy deployment work')
      }
      const held = reportedHeldPlans.get(nodeId)
      if (pendingExecutions.length && held === undefined) {
        throw new HttpError(409, 'legacy deployment reconciliation requires a fresh client heartbeat confirming no held legacy deployment')
      }
      if (held?.size) {
        const activePlanIds = new Set<string>()
        for (const execution of pendingExecutions) {
          activePlanIds.add(execution.plan.id)
          for (const child of clientStageChildren(execution)) activePlanIds.add(child.plan.id)
        }
        if ([...held].some(planId => activePlanIds.has(planId))) {
          throw new HttpError(409, 'client still reports an active held legacy deployment')
        }
      }
      const at = timestamp()
      const executionIds = pendingExecutions.map(execution => execution.plan.id)
      const previewIds = pendingPreviews.map(item => item.id)
      const reconciliationId = sha256(Buffer.from(JSON.stringify({
        kind: 'reconcile-legacy-client',
        nodeId,
        at,
        actorId: actor.userId,
        reason: trimmedReason,
        executionIds,
        previewIds,
      })))
      const hostError = `Legacy deployment reconciled for protocol 1 client by ${actor.userId}: ${trimmedReason}`.slice(0, 4096)
      for (const execution of pendingExecutions) {
        for (const target of [execution, ...clientStageChildren(execution)]) {
          const host = target.hosts.find(item => item.nodeId === nodeId)
          if (!host || isTerminalPhase(host.phase)) continue
          host.phase = 'superseded'
          host.error = hostError
          host.updatedAt = at
          resolveDeploymentErrors(target, nodeId, host.preparationId, at, {
            kind: 'admin-reconciliation',
            preparationId: host.preparationId,
            reason: trimmedReason,
            actor: structuredClone(actor),
          })
        }
      }
      for (const item of pendingPreviews) {
        item.repairedNodeIds = [...new Set([...(item.repairedNodeIds ?? []), nodeId])]
        if (item.selection.scope === 'client' && item.selection.nodeIds.every(id => item.repairedNodeIds!.includes(id))) {
          item.supersededBy = reconciliationId
        }
      }
      await save()
      observe.event('control.deployment.legacy-client.reconciled', {
        reconciliationId,
        'target.nodeId': nodeId,
        actorId: actor.userId,
        executions: executionIds.length,
        previews: previewIds.length,
      })
      return {
        reconciliationId,
        nodeId,
        reconciledAt: at,
        reason: trimmedReason,
        executionIds,
        previewIds,
      }
    })
  }

  async function refreshEligibility(scope?: 'server' | 'client') {
    const captured = await state.withStore(async () => {
      const active = executions().filter(execution => execution.hosts.some(host => !isTerminalPhase(host.phase) && (!scope || execution.plan.hosts.find(item => item.nodeId === host.nodeId)?.role === scope)))
      const pending = previews().filter(item => item.authorizedAt && !item.withdrawnAt && !item.childPlanId && !item.error && !item.supersededBy
        && (!scope || item.desiredTargets.some(host => (scope === 'server' ? host.nodeId === 'server' : host.nodeId !== 'server') && host.targets.length)))
      if (active.length || pending.length) return structuredClone({ executions: active, previews: pending })
    })
    if (!captured) return
    const references = [
      ...captured.executions.flatMap(execution => planReleaseReferences(execution.plan)),
      ...captured.previews.flatMap(item => item.desiredTargets.flatMap(host => host.targets)),
    ]
    const releases = capabilities.executionReleases ? await capabilities.executionReleases(references) : (await capabilities.catalog(references)).releases
    const candidates = [...new Set([...captured.executions.map(execution => execution.plan.candidateId), ...captured.previews.map(item => item.candidateId)].filter((id): id is string => Boolean(id)))]
    const admitted = capabilities.executionCandidates ? new Set((await capabilities.executionCandidates(candidates)).map(c => c.id)) : undefined
    const usageRejected = new Set<string>()
    for (const execution of captured.executions.filter(item => !item.withdrawnAt && item.hosts.some(host => !isTerminalPhase(host.phase)))) {
      try {
        assertEnvironmentDeploymentAllowed(execution.plan, capabilities.environmentPlugins())
        await capabilities.checkPluginUsage?.(computeUsageHosts(execution.plan))
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) usageRejected.add(execution.plan.id)
        else throw error
      }
    }
    const eligible = (release: ReleaseManifest) => releases.some(current => current.componentId === release.componentId && current.version === release.version && current.sha256 === release.sha256)
    const executionIds = new Set(captured.executions.map(execution => execution.plan.id))
    const previewIdentities = new Map(captured.previews.map(item => [item.id, item]))
    await state.withStore(async () => {
      let changed = false
      for (const execution of executions()) {
        if (executionIds.has(execution.plan.id) && execution.hosts.some(host => !isTerminalPhase(host.phase)) && !execution.withdrawnAt
          && (admitted && execution.plan.candidateId && !admitted.has(execution.plan.candidateId)
            || usageRejected.has(execution.plan.id)
            || execution.plan.hosts.some(host => host.components.some(item => item.change && !eligible(item.release))))) {
          withdrawDeployment(execution, timestamp())
          for (const child of clientStageChildren(execution)) withdrawDeployment(child, timestamp())
          changed = true
          observe.event('control.deployment.withdrawn', {
            planId: execution.plan.id,
            reason: usageRejected.has(execution.plan.id) ? 'plugin-usage-ineligible' : 'release-ineligible',
            hosts: execution.hosts.length,
          })
        }
      }
      for (const item of previews()) {
        const original = previewIdentities.get(item.id)
        if (!original || item.releaseSnapshotId !== original.releaseSnapshotId || item.candidateId !== original.candidateId
          || item.authorizedAt !== original.authorizedAt || item.withdrawnAt || item.childPlanId || item.error || item.supersededBy) continue
        const frozen = await releaseSnapshot(item)
        if (admitted && item.candidateId && !admitted.has(item.candidateId)
          || item.desiredTargets.some(host => host.targets.some(target => !item.selection.disableTargets?.includes(target.componentId)
            && !frozen.releases.some(release => release.componentId === target.componentId && release.version === target.version && eligible(release))))) {
          item.error = 'queued deployment target was withdrawn'
          changed = true
        }
      }
      if (changed) await save()
    })
  }

  function snapshot(page = 1) {
    const result = deploymentList(state.current, page)
    observe.event('control.deployment.snapshot', {
      executions: result.executionsTotal,
      previews: result.previewsTotal,
      page,
      statesSha256: sha256(Buffer.from(JSON.stringify(result.executions.map(execution => ({ id: execution.plan.id, hosts: execution.hosts }))))),
    })
    return structuredClone(result)
  }

  const serverRunner = createServerDeploymentRunner({
    dataDir: capabilities.dataDir,
    business: capabilities.business,
    observe,
    timestamp,
    withStore: work => state.withStore(work),
    save,
    snapshotNodes,
    findExecution: id => findExecution(id),
    findPreview: id => findPreview(id),
    releaseSnapshot,
    serverComponents: query => capabilities.serverComponents(query),
    artifact: release => capabilities.artifact(release),
    toolArtifact: (release, payload) => capabilities.toolArtifact(release, payload),
    prepareHosts: execution => capabilities.prepareHosts(execution),
    advanceHosts: execution => capabilities.advanceHosts(execution),
  })

  const clientRepairFence = (nodeId: string) => ({
    executionIds: executions().filter(execution => execution.hosts.some(host => host.nodeId === nodeId && !isTerminalPhase(host.phase))).map(execution => execution.plan.id),
    previewIds: previews().filter(item => item.authorizedAt && !item.childPlanId && !item.withdrawnAt && !item.supersededBy && item.selection.nodeIds.includes(nodeId)).map(item => item.id),
  })

  async function recordClientRepair(nodeId: string, repairId: string, fence: { executionIds: string[]; previewIds: string[] }) {
    if (!/^[a-f0-9]{64}$/.test(repairId) || !state.current.nodes.some(node => node.id === nodeId)) throw new HttpError(400, 'invalid client repair receipt')
    const executionIds = new Set(fence.executionIds)
    for (const item of previews().filter(row => fence.previewIds.includes(row.id))) {
      if (item.childPlanId) {
        executionIds.add(item.childPlanId)
        const execution = executions().find(row => row.plan.id === item.childPlanId)
        if (execution) for (const child of clientStageChildren(execution)) executionIds.add(child.plan.id)
      }
    }
    for (const execution of executions().filter(item => executionIds.has(item.plan.id))) {
      const host = execution.hosts.find(item => item.nodeId === nodeId)
      if (host && !isTerminalPhase(host.phase)) {
        host.phase = 'superseded'
        host.updatedAt = timestamp()
        observe.event('control.deployment.client-repaired', { planId: execution.plan.id, nodeId, repairId })
      }
    }
    for (const item of previews().filter(row => fence.previewIds.includes(row.id) && row.authorizedAt && !row.childPlanId && !row.withdrawnAt && !row.supersededBy && row.selection.nodeIds.includes(nodeId))) {
      item.repairedNodeIds = [...new Set([...(item.repairedNodeIds ?? []), nodeId])]
      if (item.selection.scope === 'client' && item.selection.nodeIds.every(id => item.repairedNodeIds!.includes(id))) item.supersededBy = repairId
    }
  }

  async function advance() {
    await refreshEligibility('server')
    try {
      await refreshEligibility('client')
      clientEligibilityFailure = undefined
    } catch (error) {
      clientEligibilityFailure = `client release eligibility could not be verified: ${errorMessage(error)}`
      await state.withStore(async () => {
        for (const execution of executions()) {
          for (const host of execution.hosts.filter(item => !isTerminalPhase(item.phase) && execution.plan.hosts.find(planHost => planHost.nodeId === item.nodeId)?.role === 'client')) {
            recordDeploymentError(execution, host.nodeId, clientEligibilityFailure!, timestamp())
          }
        }
        await save()
      })
      observe.event('control.deployment.client-eligibility.failed', { error: clientEligibilityFailure }, error)
    }
    for (const original of await state.withStore(async () => structuredClone(previews().filter(item => item.authorizedAt && !item.withdrawnAt && !item.childPlanId && !item.error && !item.supersededBy)))) {
      const pending = structuredClone(original)
      if (pending.repairedNodeIds?.length) {
        const repaired = new Set(pending.repairedNodeIds)
        pending.selection.nodeIds = pending.selection.nodeIds.filter(id => !repaired.has(id))
        pending.hostTargets = pending.hostTargets.filter(host => !repaired.has(host.nodeId))
        pending.desiredTargets = pending.desiredTargets.filter(host => !repaired.has(host.nodeId))
        pending.predecessorHosts = pending.predecessorHosts.filter(host => !repaired.has(host.nodeId))
        if (pending.isolated) pending.isolated = pending.isolated.filter(host => !repaired.has(host.nodeId))
      }
      if (clientEligibilityFailure && pending.desiredTargets.every(host => host.nodeId !== 'server' || !host.targets.length)) continue
      if (mainClientPreview(pending) && await state.withStore(async () => {
        const admission = await capabilities.mainClientAdmission?.()
        return Boolean(state.current.mainDeploymentHold || admission && !admission.accepted && !validationSelection(pending.candidateId, pending.selection.nodeIds, admission))
      })) continue
      const ownedHosts = new Set(pending.desiredTargets.filter(host => host.targets.length).map(host => host.nodeId))
      const occupied = await state.withStore(async () => executions().some(execution => execution.hosts.some(host =>
        ownedHosts.has(host.nodeId) && !isTerminalPhase(host.phase) && requestedHostOverlap(
          pending.desiredTargets.find(desired => desired.nodeId === host.nodeId)?.targets ?? [],
          execution.plan.hosts.find(candidate => candidate.nodeId === host.nodeId)!,
          concurrentClient(host.nodeId),
        ))))
      if (occupied) continue
      const settled = await state.withStore(async () => pending.predecessorHosts.every(previous => {
        const host = (executions().find(item => item.plan.id === previous.planId)?.hosts
          ?? state.current.deploymentArchives?.find(item => item.kind === 'execution' && item.id === previous.planId)?.status.execution?.hosts)
          ?.find(item => item.nodeId === previous.nodeId)
        return host && isTerminalPhase(host.phase)
      }))
      if (!settled) continue
      try {
        await state.withStore(async () => {
          if (pending.selection.nodeIds.length) assertControlPushEligibleNodeIds(pending.selection.nodeIds, state.current.nodes)
          return assertBatchSelection(pending.selection, pending.candidateId, pending.createdBy, pending.id)
        })
        const admission = capabilities.mainClientAdmission ? await capabilities.mainClientAdmission() : undefined
        if (capabilities.mainClientAdmission && pending.candidateId && admission?.candidate.id !== pending.candidateId) {
          throw new Error('MAIN candidate changed before queued deployment could freeze')
        }
        const retainedCandidate = admission?.candidate ?? (pending.candidateId
          ? (await capabilities.executionCandidates?.([pending.candidateId]))?.find(candidate => candidate.id === pending.candidateId)
          : undefined)
        if (pending.candidateId && !retainedCandidate) throw new Error('original queued candidate is no longer eligible')
        const nodes = await state.withStore(async () => snapshotNodes())
        const frozen = await releaseSnapshot(pending)
        const relevantNodes = deploymentBaselineNodes(pending.selection, frozen.baselineReleases, nodes, pending.hostTargets)
        const capturedServer = pending.selection.action === 'rollback'
          ? await capabilities.serverComponents({ componentIds: [pending.selection.targets[0]!.componentId] })
          : undefined
        if (capturedServer) assertServerRollbackIdentity(pending.selection, capturedServer, frozen.releases)
        const actual = await baselines(relevantNodes, frozen.baselineReleases, frozen.releases, dependencyOnlyNodes(pending.selection, relevantNodes, pending.hostTargets), candidateReleaseIds(pending.selection, frozen.releases, pending.hostTargets), pending.selection, capturedServer)
        const isolated = actual.flatMap(host => (host.isolated ?? []).map(item => ({ nodeId: host.nodeId, ...item })))
        if (pending.selection.clientValidationMode !== 'version' && !isDeepStrictEqual(pending.isolated ?? [], isolated)) {
          throw new Error('queued deployment isolation changed; create a new preview')
        }
        const { plan, compatibilityWarnings } = build(pending, actual, frozen.releases, retainedCandidate)
        await assertClientPlanCompatibility(pending.selection, plan, relevantNodes, frozen.baselineReleases, frozen.releases,
          { expectedCandidateId: retainedCandidate?.id })
        await capabilities.checkPluginUsage?.(computeUsageHosts(plan))
        await state.withStore(async () => {
          const current = (await findPreview(pending.id))!
          if (current.childPlanId || previewTerminationReason(current)) return
          if (!isDeepStrictEqual(current.repairedNodeIds, original.repairedNodeIds)) return
          if (mainClientPreview(current)) {
            const currentAdmission = await capabilities.mainClientAdmission?.()
            if (state.current.mainDeploymentHold || currentAdmission && !currentAdmission.accepted && !validationSelection(current.candidateId, current.selection.nodeIds, currentAdmission)) return
            if (currentAdmission && current.candidateId && currentAdmission.candidate.id !== current.candidateId) {
              throw new Error('MAIN candidate changed while freezing the original queued request')
            }
          }
          if (pending.selection.clientValidationMode !== 'version' && !isDeepStrictEqual(snapshotNodesIdentity(relevantNodes, plan), snapshotNodesIdentity(deploymentBaselineNodes(pending.selection, frozen.baselineReleases, snapshotNodes(), pending.hostTargets), plan))) {
            throw new Error('deployment transaction installations changed while freezing queued deployment')
          }
          if (['coordinated', 'online-ready'].includes(current.switchPolicy ?? '') && compatibilityWarnings.some(warning => pending.selection.nodeIds.includes(warning.nodeId))) {
            throw new Error('selected clients have compatibility warnings; coordinated upgrade stopped')
          }
          if (executions().some(execution => activeHostOverlap(plan, execution, concurrentClient))) return
          executions().push(beginExecution(plan, current.switchPolicy, current.id))
          current.plan = plan
          current.childPlanId = plan.id
          current.compatibilityWarnings = compatibilityWarnings
          current.isolated = previewIsolation(actual, plan)
          await save()
        })
      } catch (error) {
        await state.withStore(async () => { (await findPreview(pending.id))!.error = errorMessage(error); await save() })
      }
    }
    const activeExecutions = await state.withStore(async () => snapshotActiveServerDeployments(executions()))
    for (const activeSnapshot of activeExecutions) {
      const host = activeSnapshot.plan.hosts.find(item => item.role === 'server')!
      const phase = activeSnapshot.hosts.find(item => item.nodeId === host.nodeId)!.phase
      if (isTerminalPhase(phase)) continue
      try {
        if (phase === 'restoring') { await serverRunner.execute(activeSnapshot, host); continue }
        if (phase === 'preparing' && host.retirement) {
          const clientsDisabled = await state.withStore(async () => activeSnapshot.plan.hosts.filter(item => item.role === 'client' && item.retirement)
            .every(item => isRetirementComplete(state.current.nodes, item.nodeId, item.retirement!, activeSnapshot.requestId, activeSnapshot.plan)))
          if (!clientsDisabled) continue
        }
        if (phase === 'preparing') await serverRunner.prepare(activeSnapshot, host)
        const instruction = await state.withStore(async () => {
          const current = (await findExecution(activeSnapshot.plan.id))!
          const before = JSON.stringify(current.hosts)
          const offline = new Set(snapshotNodes().filter(node => capabilities.now() - Date.parse(node.lastSeenAt) > capabilities.offlineAfterMs).map(node => node.id))
          const nextInstruction = deploymentInstruction(current, host.nodeId, timestamp(), offline)
          if (JSON.stringify(current.hosts) !== before) await save()
          return nextInstruction
        })
        if (instruction && ['execute', 'query'].includes(instruction.action)) await serverRunner.execute(activeSnapshot, host)
      } catch (error) {
        await state.withStore(async () => {
          const current = (await findExecution(activeSnapshot.plan.id))!
          recordDeploymentError(current, host.nodeId, errorMessage(error), timestamp())
          const failed = current.hosts.find(item => item.nodeId === host.nodeId)!
          if (failed.phase === 'preparing') {
            failed.phase = 'failed'
            failed.error = errorMessage(error)
            failed.updatedAt = timestamp()
            cancelUnstartedClientsAfterServerFailure(current, timestamp())
          }
          await save()
        })
      }
    }
    if (historyCleanupNeeded && capabilities.pruneHistory) {
      const removed = await capabilities.pruneHistory()
      historyCleanupNeeded = false
      if (removed) observe.event('control.deployment.archive.compacted', { removed })
    }
    if (artifactCleanupNeeded) {
      artifactCleanupNeeded = false
      const retained = await state.withStore(async () => new Set([
        ...executions().flatMap(execution => execution.plan.hosts.flatMap(host => host.components.map(item => item.release.sha256))),
        ...(state.current.deploymentArchives ?? []).flatMap(item => item.ownership?.flatMap(host => host.digests) ?? []),
      ]))
      const removed = await pruneDeploymentArtifacts(join(capabilities.dataDir, 'deployment-artifacts'), retained)
      if (removed) observe.event('control.deployment.artifacts.compacted', { removed, retained: retained.size })
    }
  }

  const scheduler = createDeploymentAdvanceScheduler({
    runAdvance: work => capabilities.runAdvance(work),
    withStore: work => state.withStore(work),
    hasAdvanceWork: () => artifactCleanupNeeded || Boolean(historyCleanupNeeded && capabilities.pruneHistory)
      || previews().some(item => item.authorizedAt && !item.withdrawnAt && !item.childPlanId && !item.error && !item.supersededBy)
      || executions().some(isActiveServerDeployment),
    advance,
    onAdvanceFailed: error => observe.event('control.deployment.advance.failed', { error: errorMessage(error) }, error),
  })

  return {
    clientUpdateSelection,
    admitClientUpdate,
    clientRepairFence,
    recordClientRepair,
    isolation,
    serverOptions,
    preview,
    refreshMainRolloutPreview,
    start,
    mainHold,
    mainHoldStatus,
    authorizeSwitch,
    receive,
    serviceDependencyIds,
    instructions,
    retirementInstructions,
    recordRetirementReports,
    owns,
    withdraw,
    reconcileError,
    reconcileLegacyClient,
    wake: scheduler.wake,
    schedule: scheduler.schedule,
    scheduleAfterHeartbeat: scheduler.scheduleAfterHeartbeat,
    refreshEligibility,
    snapshot,
    close: scheduler.close,
  }
}
