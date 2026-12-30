// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { frozenClientDownload } from '../../../operations/applications/deployment/src/delivery/client-update-delivery.js'
import { Context } from '@deepseek-ai/cordis'
import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api'
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile } from 'node:fs/promises'
import { type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { AccountManagementSnapshot } from '../../../business/foundation/account-access/src/contract.js'
import { readBusinessAccounts } from '../../../business/foundation/account-access/src/management/management-projection.js'
import { readBusinessGroups } from '../../../business/foundation/team-groups/src/management/management-projection.js'
import type { MainCandidate } from '../../../engineering/release/contracts/main-candidate.js'
import { checkedArchiveOrigin, checkedArchiveSigningKey } from '../../../engineering/release/src/artifact-archive.js'
import { createPluginFeeds } from '../../../engineering/release/src/plugin-feed.js'
import { normalizePluginFeeds } from '../../../engineering/release/src/private-plugins.js'
import { createArtifactDelivery } from '../../../engineering/release/src/artifact-delivery.js'
import { checkedNpmRegistry, type NpmArtifactRegistry } from '../../../engineering/release/src/npm-artifacts.js'
import { canonicalCatalogSelectionKey, createVerifiedNpmCatalogReader, type CatalogSelection } from '../../../engineering/release/src/npm-release-catalog.js'
import { shareInFlightCatalog, shareInFlightCatalogRequests } from '../../../engineering/release/src/release-catalog.js'
import { sha256 } from '../../../engineering/release/src/releases.js'
import type { ServerToolInventoryReport } from '../../../framework/shared/component-contracts/tool-inventory.js'
import { HttpError, string } from '../../../framework/shared/http/request-contract.js'
import { id, passwordHash } from '../../../framework/shared/ids/ids.js'
import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { checkedFeatureCatalog } from '../../../observability/diagnostics/src/feature-analysis.js'
import { generatedFeatureCatalog } from '../../../observability/diagnostics/src/feature-catalog.generated.js'
import { createObservabilityAlertStore, parseAlertRuleConfigEnv } from '../../../observability/diagnostics/src/alert-engine.js'
import { openEntryLedger } from '../../../observability/diagnostics/src/entry-ledger.js'
import { createProblemTriageStore } from '../../../observability/diagnostics/src/problem-triage-store.js'
import { openFeatureHistoryProjection } from '../../../observability/diagnostics/src/history-projection.js'
import { controlBrowserObservationNodeId, type TelemetryRecord } from '../../../observability/telemetry/contracts/evidence.js'
import { installLogger } from '../../../observability/telemetry/src/logger.js'
import { createServerLogStore } from '../../../observability/telemetry/src/server-log-store.js'
import { createObservationStore } from '../../../observability/telemetry/src/observation-store.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { createProcessRuntimeHealth, setupTelemetry, withoutOperationContext } from '../../../observability/telemetry/src/telemetry.js'
import { processMetricPoints } from '../../../observability/telemetry/src/metrics/process.js'
import { observeMetrics } from '../../../observability/telemetry/src/metrics/recorder.js'
import { checkedMetricsSnapshotTtlMs, checkedMetricsToken } from '../../../observability/telemetry/src/metrics/limits.js'
import type { MetricsRegistry } from '../../../observability/telemetry/src/metrics/registry.js'
import { checkedDeploymentPolicy } from '../../../operations/applications/deployment/contracts/deployment-policy.js'
import { createInstallationCatalog } from '../../../operations/applications/deployment/src/candidate-admission.js'
import { createControlCatalog } from '../../../operations/applications/deployment/src/catalog.js'
import { projectChangeSet, type StoredChangeSet } from '../../../operations/applications/deployment/src/delivery/change-set.js'
import { compactDeploymentHistory, migrateDeploymentHistory } from '../../../operations/applications/deployment/src/delivery/deployment-history.js'
import type { DeliveryRollout as StoredRollout } from '../../../operations/applications/deployment/src/delivery/index.js'
import { visibleRollout } from '../../../operations/applications/deployment/src/delivery/index.js'
import { authorizeHostRequest } from '../../../operations/applications/deployment/src/host-authorization.js'
import { reconcilePendingHostDeployments } from '../../../operations/applications/deployment/src/host-deployment-coordinator.js'
import { createServerComponentView, serverComponentSnapshot as makeServerComponentSnapshot } from '../../../operations/applications/deployment/src/server-component-view.js'
import { checkedConfigDesired, checkedConfigReports } from '../../../operations/applications/src/config-desired.js'
import { checkedPluginMarketEntries, checkedPluginSubscriptions } from '../../../operations/applications/src/plugin-market-state.js'
import { checkedPluginUsageScopes } from '../../../operations/applications/src/plugin-usage-policy.js'
import { createServerConfigApplier } from '../../../operations/applications/src/server-config-apply.js'
import { createNodeCredentialAccess } from '../../../operations/devices/src/credential-authorization.js'
import { visibleNodes } from '../../../operations/devices/src/fleet/index.js'
import { authorizeBusinessManagementRequest } from '../identity/business-authorization.js'
import type { AdminActor } from '../../contracts/identity.js'
import { groupDeviceSnapshot } from '../group-device-projection.js'
import { hash } from '../identity/credential-hash.js'
import { checkedAutomationTokens, createManagementSessions } from '../identity/session-authorizer.js'
import { createControlSecurityAuditLog, type ControlRouteMatcher } from '../security/audit-log.js'
import { createClientLogStorage } from '../client-log-storage.js'
import { createArtifactStorage } from '../artifact-storage.js'
import { loadDeploymentState, prepareDeploymentArchives, prepareReleaseSnapshotFiles, verifyDeploymentArchives, verifyReleaseSnapshotFiles, type DeploymentReference } from '../persistence.js'
import { RemoteBusinessHost, type BusinessRuntime } from '../service-client.js'
import { loadHeartbeatSnapshot, prepareHeartbeatLayout, type LoadedHeartbeatSnapshot } from '../heartbeat-snapshot.js'
import { applyClientUpdateProgress, createControlState, createFileCommitter, parseOperationHistory, type ClientUpdateProgressSnapshot, type LoadedOperationSnapshot } from '../state.js'
import type { Store, TeamsServerOptions } from '../types.js'

export async function createControlContext(options: TeamsServerOptions, startup: ObserveService, assertMainAccepted: (candidate: MainCandidate) => Promise<void>, metrics: MetricsRegistry) {
  if (options.businessUrl && !options.businessToken) throw new Error('remote Service management token is required')
  const metricsToken = checkedMetricsToken(options.metricsToken)
  const metricsSnapshotTtlMs = checkedMetricsSnapshotTtlMs(options.metricsSnapshotTtlMs)
  const host = options.host ?? '127.0.0.1'
  const dataFile = options.dataFile ?? join(tmpdir(), 'icode-teams-demo-v2', 'server.json')
  const releaseDir = options.releaseDir ?? join(tmpdir(), 'icode-teams-demo-v2', 'releases')
  const installerDir = options.installerDir ?? process.env.ICODE_INSTALLER_DIR ?? join(process.cwd(), 'dist', 'deploy')
  const archiveValues = [options.artifactArchiveDir, options.artifactArchiveOrigin, options.artifactArchiveSigningKey]
  if (archiveValues.some(Boolean) && !archiveValues.every(Boolean)) throw new Error('artifact archive directory, origin and signing key must be configured together')
  const archiveOrigin = options.artifactArchiveOrigin && checkedArchiveOrigin(options.artifactArchiveOrigin)
  const archiveSigningKey = options.artifactArchiveSigningKey && checkedArchiveSigningKey(options.artifactArchiveSigningKey)
  if (options.npmRegistry && options.localReleaseSource) throw new Error('npm registry and local release source are mutually exclusive')
  const npmRegistry: NpmArtifactRegistry | undefined = options.npmRegistry ? { registry: checkedNpmRegistry(options.npmRegistry.registry), cache: options.npmRegistry.cache, noProxy: options.npmRegistry.noProxy, observe: startup,
    ...(options.deploymentPolicy?.productionArchive ? { productionArchive: options.deploymentPolicy.productionArchive } : {}),
    ...(options.npmRegistry.tokenFile ? { token: (await readFile(options.npmRegistry.tokenFile, 'utf8')).trim() } : {}) } : undefined
  if (options.npmRegistry?.tokenFile && !npmRegistry?.token) throw new Error('npm registry token file is empty')
  const deploymentEnvironment = options.deploymentEnvironment ?? 'test'
  const deploymentPolicy = checkedDeploymentPolicy(deploymentEnvironment, options.deploymentPolicy)
  if (deploymentPolicy.purpose !== 'dev' && options.npmRegistry?.catalogVersion) throw new Error('main/prod admission requires the current catalog for withdrawal checks')
  let store: Store
  const registryReader = npmRegistry ? createVerifiedNpmCatalogReader(npmRegistry, options.npmRegistry?.catalogVersion) : undefined
  const registryCatalogLoader = shareInFlightCatalogRequests(async (selection: CatalogSelection) => {
    const current = await registryReader!(selection)
    if (!current) throw new HttpError(503, 'npm publication catalog is not initialized')
    return current.catalog
  }, canonicalCatalogSelectionKey)
  const readRegistryCatalog = (selection: CatalogSelection = {}) => registryCatalogLoader(selection)
  const catalogLoader = npmRegistry ? Object.assign(readRegistryCatalog, { invalidate() { registryReader?.invalidate(); registryCatalogLoader.invalidate() } }) : options.localReleaseSource
    ? shareInFlightCatalog(() => options.localReleaseSource!.catalog())
    : undefined
  const pluginFeeds = [...normalizePluginFeeds(options.pluginFeed), ...normalizePluginFeeds(options.pluginFeeds)]
  if (pluginFeeds.length && (deploymentPolicy.candidateFile || !catalogLoader
    || !options.artifactArchiveDir || !archiveOrigin || !archiveSigningKey)) throw new Error('private plugin feeds require a component catalog without a pinned candidate and a signed artifact archive')
  const privatePlugins = pluginFeeds.length ? await createPluginFeeds(pluginFeeds, join(options.artifactArchiveDir!, 'private-plugins'),
    { purpose: deploymentPolicy.purpose, registry: npmRegistry?.registry, productionArchive: deploymentPolicy.productionArchive }) : undefined
  const officialCatalog = (selection?: CatalogSelection) => selection && npmRegistry ? readRegistryCatalog(selection) : catalogLoader?.() ?? Promise.resolve(undefined)
  const baseSelectionCatalog = await createInstallationCatalog({ policy: deploymentPolicy, hasNpmRegistry: Boolean(npmRegistry), remoteCatalog: officialCatalog, assertMainAccepted,
    catalogVersion: options.npmRegistry?.catalogVersion, clientProductReleaseId: options.npmRegistry?.clientProductReleaseId })
  const selectionCatalog = async (selection?: CatalogSelection) => {
    const base = await baseSelectionCatalog(selection)
    return base && privatePlugins ? privatePlugins.merge(base) : base
  }
  const remoteCatalog = async (selection?: CatalogSelection) => {
    const base = deploymentPolicy.purpose === 'prod' && privatePlugins ? await baseSelectionCatalog(selection) : await officialCatalog(selection)
    return base && privatePlugins ? privatePlugins.merge(base) : base
  }
  const featureCatalog = checkedFeatureCatalog(options.featureCatalog ?? generatedFeatureCatalog)
  const offlineAfterMs = options.offlineAfterMs ?? 105_000
  const now = () => Date.now()
  let initializeAdmin = false
  let deploymentHistoryMigrated = false
  let operationSnapshot: LoadedOperationSnapshot | undefined
  let deploymentSnapshot: DeploymentReference | undefined
  let heartbeatSnapshot: LoadedHeartbeatSnapshot | undefined
  let legacyTelemetry: unknown
  let hasLegacyTelemetry = false
  try {
    const loaded = JSON.parse(await readFile(dataFile, 'utf8')) as Store & { telemetry?: unknown; operationSnapshot?: { slot: 0 | 1; sha256: string }; deploymentSnapshot?: DeploymentReference }
    deploymentSnapshot = await loadDeploymentState(dataFile, loaded)
    if (loaded.operationSnapshot !== undefined) {
      const reference = loaded.operationSnapshot
      if (!reference || ![0, 1].includes(reference.slot) || !/^[a-f0-9]{64}$/.test(reference.sha256) || loaded.operations !== undefined) throw new Error('invalid operation snapshot reference')
      let history: string
      try { history = await readFile(`${dataFile}.operations.${reference.slot}.json`, 'utf8') }
      catch (error) { startup.event('control.history.rejected', { reason: 'unavailable', slot: reference.slot }); throw new Error('committed operation snapshot is unavailable', { cause: error }) }
      const bytes = Buffer.from(history)
      if (sha256(bytes) !== reference.sha256) { startup.event('control.history.rejected', { reason: 'integrity', slot: reference.slot }); throw new Error('operation snapshot integrity check failed') }
      loaded.operations = parseOperationHistory(history)
      if (!Array.isArray(loaded.operations)) { startup.event('control.history.rejected', { reason: 'content', slot: reference.slot }); throw new Error('invalid operation snapshot content') }
      operationSnapshot = { reference, bytes }
      delete loaded.operationSnapshot
    }
    hasLegacyTelemetry = Object.hasOwn(loaded, 'telemetry')
    legacyTelemetry = loaded.telemetry
    delete loaded.telemetry
    store = loaded
    heartbeatSnapshot = await loadHeartbeatSnapshot(dataFile, store.nodes)
    try {
      const progressSnapshot = JSON.parse(await readFile(`${dataFile}.client-updates.json`, 'utf8')) as ClientUpdateProgressSnapshot
      applyClientUpdateProgress(store, progressSnapshot)
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (store.observationStoreVersion !== undefined && store.observationStoreVersion !== 1 && store.observationStoreVersion !== 2) throw new Error('unsupported observation store version')
    if (!Array.isArray(store.users) || !Array.isArray(store.sessions) || !Array.isArray(store.nodes)) throw new Error('invalid store')
    if (store.mainAcceptances !== undefined && !Array.isArray(store.mainAcceptances) || store.mainRollouts !== undefined && !Array.isArray(store.mainRollouts)
      || store.clientRollouts !== undefined && !Array.isArray(store.clientRollouts)) throw new Error('invalid persisted MAIN admission state')
    store.mainAcceptances ??= []
    store.mainRollouts ??= []
    store.rollouts ??= []
    store.deploymentPreviews ??= []
    store.deployments ??= []
    store.featureRollouts ??= []
    store.serverDeployments ??= []
    store.hostDeployments ??= []
    if (store.serverUpgradeBatches === undefined) store.serverUpgradeBatches = []
    store.operations ??= []
    store.automationTokens = checkedAutomationTokens(store.automationTokens ?? [])
    store.operationBatches ??= []
    store.configDesired ??= []
    store.pluginUsageScopes = checkedPluginUsageScopes(store.pluginUsageScopes ?? [])
    store.pluginMarketEntries = checkedPluginMarketEntries(store.pluginMarketEntries ?? [])
    store.pluginSubscriptions = checkedPluginSubscriptions(store.pluginSubscriptions ?? [])
    store.serverConfigReports ??= []
    if (!Array.isArray(store.deployments) || !Array.isArray(store.deploymentPreviews) || !Array.isArray(store.rollouts) || !Array.isArray(store.featureRollouts) || !Array.isArray(store.serverDeployments) || !Array.isArray(store.hostDeployments) || !Array.isArray(store.serverUpgradeBatches) || !Array.isArray(store.operations) || !Array.isArray(store.automationTokens) || !Array.isArray(store.operationBatches) || !Array.isArray(store.configDesired) || !Array.isArray(store.serverConfigReports)) throw new Error('invalid store')
    store.configDesired = store.configDesired.map(item => ({ ...checkedConfigDesired(item), updatedAt: string(item.updatedAt, 'config update time', 64), updatedBy: string(item.updatedBy, 'config owner', 128) }))
    store.serverConfigReports = checkedConfigReports(store.serverConfigReports)
    for (const change of store.featureRollouts) if (!Array.isArray(change.components) || !Array.isArray(change.targets) || !['upgrade', 'restore'].includes(change.phase)) throw new Error('invalid Change Set inventory; exact frozen targets are required')
    deploymentHistoryMigrated = migrateDeploymentHistory(store)
    await verifyDeploymentArchives(dataFile, store)
    await verifyReleaseSnapshotFiles(dataFile, store)
    const compacted = compactDeploymentHistory(store)
    deploymentHistoryMigrated ||= Boolean(compacted.previews || compacted.executions || compacted.snapshots || compacted.retired)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    store = { pluginUsageScopes: [], pluginMarketEntries: [], pluginSubscriptions: [], deploymentPreviews: [], deployments: [], deploymentReleaseSnapshots: [], deploymentAuditRecords: [], users: [], sessions: [], automationTokens: [], operationBatches: [], nodes: [], rollouts: [], featureRollouts: [], serverDeployments: [], hostDeployments: [], serverUpgradeBatches: [], operations: [], configDesired: [], serverConfigReports: [] }
  }
  startup.event('control.history.restored', { source: operationSnapshot ? 'snapshot' : 'inline', history: store.operations.length, ...(operationSnapshot ? { historySha256: operationSnapshot.reference.sha256 } : {}) })
  if (!store.users.length && options.requireInitialAdmin && (!options.initialAdmin?.username || !options.initialAdmin.password)) {
    throw new Error('empty account store requires ICODE_ADMIN_USERNAME and ICODE_ADMIN_PASSWORD')
  }
  if (options.initialAdmin && !store.users.length) {
    if (!/^[A-Za-z0-9_.-]{3,64}$/.test(options.initialAdmin.username) || options.initialAdmin.password.length < 8 || options.initialAdmin.password.length > 128) throw new Error('invalid initial administrator')
    store.users.push({ id: id(), username: options.initialAdmin.username, passwordHash: passwordHash(options.initialAdmin.password), role: 'admin' })
    initializeAdmin = true
  }
  const context = new Context()
  const serverLogs = await createServerLogStore({ directory: join(dirname(dataFile), 'server-logs') })
  const logs = installLogger(context, join(dirname(dataFile), 'logs'), 'control', {
    secrets: [options.enrollmentToken ?? '', options.agentToken ?? '', options.businessToken ?? '', options.hostToken ?? '', options.initialAdmin?.password ?? ''],
    onRecord: record => { serverLogs.append([{ ...record, process: 'control' }]) },
  })
  let runtimeObserve: ObserveService = startup
  const observation = await createObservationStore({ dataFile, version: store.observationStoreVersion,
    legacy: { present: hasLegacyTelemetry, value: legacyTelemetry }, startup,
    waitForBusiness: () => state.idle, observe: () => runtimeObserve,
  })
  const problemTriage = await createProblemTriageStore({
    filePath: `${dataFile}.problem-triage.json`,
    now: () => now(),
  })
  const entryLedger = await openEntryLedger(dataFile, now)
  const observabilityAlerts = await createObservabilityAlertStore({
    filePath: `${dataFile}.observability-alerts.json`,
    config: { ...parseAlertRuleConfigEnv(), ...options.alertRuleConfig },
    now: () => now(),
  })
  const observationStorage = observation.state
  const appendObservations = (records: TelemetryRecord[]) => observation.append(records)
  const observationMigrated = store.observationStoreVersion !== observation.version
  store.observationStoreVersion = observation.version
  if (hasLegacyTelemetry && observationStorage.restoreFailures) Object.assign(store, { telemetry: legacyTelemetry })
  const files = await prepareReleaseSnapshotFiles(dataFile, store)
  store.deploymentReleaseSnapshotFiles = files
  store.deploymentReleaseSnapshots = []
  const archive = await prepareDeploymentArchives(dataFile, store)
  const archiveMigrated = archive.previews.length !== store.deploymentPreviews!.length || archive.executions.length !== store.deployments!.length
  store.deploymentArchives = archive.archives
  store.deploymentPreviews = archive.previews
  store.deployments = archive.executions
  if (store.mainDeploymentHold !== undefined && (!store.mainDeploymentHold || Object.keys(store.mainDeploymentHold).sort().join() !== 'candidateId,createdAt,createdBy' || !/^[a-f0-9]{64}$/.test(store.mainDeploymentHold.candidateId) || typeof store.mainDeploymentHold.createdBy !== 'string' || !store.mainDeploymentHold.createdBy || !Number.isFinite(Date.parse(store.mainDeploymentHold.createdAt)))) throw new Error('invalid persisted main installation hold')
  const layout = await prepareHeartbeatLayout(dataFile, store.nodes, heartbeatSnapshot, options.oldestHeartbeatReader)
  const committer = createFileCommitter(dataFile, operationSnapshot, store, deploymentSnapshot, { layout, oldestHeartbeatReader: options.oldestHeartbeatReader })
  const state = createControlState(store, committer, (error, restored) => {
    requestTelemetry.observe.event('control.store.restored', { users: restored.users.length, nodes: restored.nodes.length, rollouts: restored.rollouts.length, reason: error instanceof HttpError ? 'rejected' : 'failed' })
  }, {
    queueMetrics: observeMetrics(startup),
    heartbeatFlushMs: options.heartbeatFlushMs,
    clientUpdateFlushMs: options.clientUpdateFlushMs,
    onFlushError: (error, target) => {
      const event = target === 'client-updates' ? 'control.client_updates.flush.failed' : 'control.nodes.flush.failed'
      context.logger('storage').error(event, error)
      requestTelemetry.observe.event(event, { nodes: state.current.nodes.length }, error)
    },
  })
  metrics.provider(() => [
    { name: 'icode_control_store_queue_depth', type: 'gauge', labels: {}, value: state.queueDepth },
    { name: 'icode_control_store_active', type: 'gauge', labels: {}, value: Number(state.active) },
  ])
  const { withStore, readStore, save } = state
  const saveCurrent = () => save(false, undefined, 'current')
  const heartbeatMigration = store.nodes.some(node => node.heartbeatRevision === undefined)
  if (observationMigrated || archiveMigrated || hasLegacyTelemetry || deploymentHistoryMigrated || !deploymentSnapshot || initializeAdmin || heartbeatMigration) await save()
  if (hasLegacyTelemetry && !observationStorage.restoreFailures) startup.event('control.observation.migrated', { records: observation.count, observationStoreVersion: store.observationStoreVersion ?? 0 })
  if (deploymentHistoryMigrated) startup.event('control.deployment.history.migrated', { previews: store.deploymentPreviews!.length, executions: store.deployments!.length, releaseSnapshots: files.length, audit: store.deploymentAuditRecords!.length })
  if (initializeAdmin) {
    startup.event('control.identity.initialized', { users: state.current.users.length, role: 'admin' })
  } else if (options.initialAdmin) startup.event('control.identity.retained', { users: state.current.users.length })
  await reconcilePendingHostDeployments(state, save)
  const requestJournals = new AsyncLocalStorage<ReturnType<typeof operationJournal>>()
  const operationOwner = Symbol('control-host')
  const runtimeHealth = createProcessRuntimeHealth()
  metrics.provider(() => processMetricPoints(runtimeHealth.read(), false))
  const telemetry = setupTelemetry({
    enabled: options.observationEnabled,
    operationOwner,
    serviceName: 'teams-server', nodeId: 'server', version: '2.0.0',
    metrics: { registry: metrics },
    async emit(record) {
      const nodeId = record.attributes?.['node.id']
      await appendObservations([{ ...record, nodeId: typeof nodeId === 'string' ? nodeId : record.nodeId }])
    },
  })
  if (npmRegistry) npmRegistry.observe = telemetry.observe
  const requestTelemetry = setupTelemetry({
    operationOwner,
    serviceName: 'teams-server', nodeId: 'server', version: '2.0.0',
    metrics: { registry: metrics },
    record(record) {
      const journal = requestJournals.getStore()
      journal?.record(record)
      options.recordTelemetry?.(record)
      if (!journal || options.observationEnabled === false || record.kind !== 'span' || record.name !== 'control.http.request' || record.status !== 'error') return
      const status = record.attributes?.['http.response.status_code']
      if (record.attributes?.['result.outcome'] !== 'cancelled' && (typeof status !== 'number' || status < 500)) return
      withoutOperationContext(() => otelContext.with(ROOT_CONTEXT, () => requestJournals.exit(() => {
        void appendObservations([record]).catch(() => {
          context.logger('observation').warn('control.request.evidence.unavailable', { diagnosticTraceId: record.traceId })
        })
      })))
    },
  })
  telemetry.provide(context)
  runtimeObserve = requestTelemetry.observe
  const serverBundles: BusinessRuntime = options.businessRuntime ?? (options.businessUrl
    ? new RemoteBusinessHost(options.businessUrl, options.businessToken!, telemetry.observe)
    : {
        components: () => [],
        revision: async () => { throw new Error('business service is not configured') },
        operation: async () => { throw new Error('business service is not configured') },
        executeOperation: async () => { throw new Error('business service is not configured') },
        apply: async () => { throw new Error('business service is not configured') },
        rollback: async () => { throw new Error('business service is not configured') },
        disable: async () => { throw new Error('business service is not configured') },
        configure: async () => { throw new Error('business service is not configured') },
        close: async () => {},
      })
  const securityAudit = await createControlSecurityAuditLog(join(dirname(dataFile), 'security-audit'), now)
  const clientLogStorage = await createClientLogStorage({
    objectStorage: options.objectStorage,
    transferOrigin: options.objectStorageTransferOrigin,
  })
  const artifactStorage = await createArtifactStorage({
    objectStorage: options.objectStorage,
    obsFactory: options.artifactStorageObsFactory,
    http: options.artifactStorageHttp,
  })
  const { sessionForAdmin, authorizeAdmin, authorizeAgentRead, issueSession } = createManagementSessions({
    state, now, host, agentToken: options.agentToken, deploymentEnvironment,
  })
  const authorizeHost = (request: IncomingMessage) => authorizeHostRequest(request, options.hostToken, hash)
  const authorizeBusiness = (request: IncomingMessage) => authorizeBusinessManagementRequest(request, options.businessToken, hash)
  const { nodeForCredential } = createNodeCredentialAccess({
    nodesByCredential: () => state.nodesByCredential, hashCredential: hash,
  })
  const managementAccounts = (): Promise<AccountManagementSnapshot> => {
    if (!options.businessUrl) throw new HttpError(503, 'business Service is not configured')
    return readBusinessAccounts(serverBundles)
  }
  const managementGroups = async () => {
    if (!options.businessUrl) throw new HttpError(503, 'business Service is not configured')
    return readBusinessGroups(serverBundles, await managementAccounts())
  }
  const readDiagnostic = async <A extends AdminActor | undefined, T>(
    authorize: () => A,
    select: (actor: A, nodeIds: ReadonlySet<string> | undefined) => T,
  ): Promise<T> => {
    const initial = await readStore(async () => {
      const actor = authorize()
      return actor?.scope?.groupIds
        ? { scoped: true as const, credential: actor.credentialId }
        : { scoped: false as const, result: select(actor, undefined) }
    })
    if (!initial.scoped) return initial.result
    if (!options.businessUrl) throw new HttpError(403, 'automation token is restricted to authorized groups')
    const directory = await managementGroups()
    return readStore(async () => {
      const actor = authorize()
      if (!actor?.scope?.groupIds || actor.credentialId !== initial.credential) throw new HttpError(403, 'automation token is restricted to authorized groups')
      const groups = new Set(actor.scope.groupIds)
      const users = new Set(directory.members.filter(member => groups.has(member.groupId)).map(member => member.userId))
      const { devices } = groupDeviceSnapshot(state.current.nodes, now(), offlineAfterMs)
      const nodeIds = new Set(devices.filter(device => users.has(device.userId)).map(device => device.id))
      nodeIds.delete('server')
      nodeIds.delete(controlBrowserObservationNodeId)
      return select(actor, nodeIds)
    })
  }
  const managementGroupTargets = async () => {
    const snapshot = await managementGroups()
    return { revision: snapshot.revision,
      groups: snapshot.groups.map(group => ({ id: group.id, name: group.name, ownerUserId: group.ownerUserId })),
      members: snapshot.members.map(member => ({ groupId: member.groupId, userId: member.userId })),
    }
  }
  if (npmRegistry) npmRegistry.observe = requestTelemetry.observe
  const businessIdentity = async () => {
    if (!serverBundles.identity) throw new Error('Business Host does not expose authenticated runtime identity')
    return serverBundles.identity()
  }
  const serverToolInventory = async (): Promise<ServerToolInventoryReport> => {
    if (!serverBundles.tools) throw new HttpError(503, 'server tool inventory is unavailable')
    return { service: await businessIdentity(), ...await serverBundles.tools() }
  }
  const artifacts = createArtifactDelivery({ npmRegistry, privatePlugins, options, archiveOrigin, archiveSigningKey, remoteCatalog,
    pinnedClientCatalog: options.npmRegistry?.clientProductReleaseId ? selectionCatalog : undefined,
    frozenRelease: digest => state.readStore(async () => frozenClientDownload(state.current, digest)) })
  const { npmExport, npmDownload, archiveArtifact, signArtifactUrl } = artifacts
  const catalog = createControlCatalog({ npmRegistry, privatePlugins, options, releaseDir, deploymentEnvironment, artifacts, remoteCatalog,
    listCatalog: deploymentPolicy.purpose === 'prod' && !privatePlugins ? selectionCatalog : remoteCatalog, businessIdentity })
  const { localCatalogRevision, loadRelease, listReleases, releaseEntries,
    currentHostReleases, latestHostReleases, hasHostUpgrade, listPlatformBoms,
    loadFeatureRelease, listFeatureReleases, listReleaseComponents, toolArtifact } = catalog
  const applyServerConfig = createServerConfigApplier({ business: serverBundles,
    recordReport(report) {
      state.current.serverConfigReports = [...state.current.serverConfigReports.filter(item => item.componentId !== report.componentId), report]
    },
  })
  const publicNodes = () => visibleNodes(state.current.nodes, now(), offlineAfterMs)
  const historyProjection = await openFeatureHistoryProjection({
    file: `${dataFile}.feature-history.json`,
    observation, catalog: featureCatalog, now,
    visibleNodeIds: () => publicNodes().map(node => node.id),
    rawCoverage: () => {
      const archive = observation.archiveState
      return {
        oldestAt: archive.allOldestAt,
        newestAt: archive.newestAt ?? observationStorage.lastReceivedAt,
        available: observationStorage.restoreFailures === 0,
      }
    },
    observe: requestTelemetry.observe,
  })
  const publicRollout = (rollout: StoredRollout) => visibleRollout(rollout, state.current.nodes, now(), offlineAfterMs)
  const publicFeatureRollout = (change: StoredChangeSet, records: readonly TelemetryRecord[]) => projectChangeSet(change, records)
  const { platformComponentStates, serverComponentStates, coordinatedServerComponents } = createServerComponentView({
    listReleases: async () => {
      const actual = await platformComponentStates()
      return listReleases(undefined, await remoteCatalog({ includeCurrent: false, releases: actual.flatMap(item => item.installation ? [{ componentId: item.id, version: item.installation.version }] : []) }))
    }, currentHostReleases: () => currentHostReleases(), businessIdentity,
    businessHealth: () => serverBundles.health?.(), businessComponents: () => serverBundles.components(),
    installedControl: () => ({ version: process.env.ICODE_COMPONENT_VERSION, sha256: process.env.ICODE_COMPONENT_SHA256 }),
  })
  const serverComponentSnapshot = () => makeServerComponentSnapshot(state.current)
  for (const desired of state.current.configDesired.filter(item => item.scope === 'server')) await applyServerConfig(desired)
  if (state.current.configDesired.some(item => item.scope === 'server')) await save()
  const batchControl = { lastCoordinatedUpdaterPoll: 0 }
  const updaterReady = () => Date.now() - batchControl.lastCoordinatedUpdaterPoll < 60_000
  const locked = (match: ControlRouteMatcher) =>
    async (request: IncomingMessage, response: ServerResponse, url: URL) => {
      const run = match(request, response, url)
      if (!run) return
      return request.method === 'GET' ? readStore(run) : withStore(run)
    }
  return {
    options, host, dataFile, releaseDir, installerDir, archiveOrigin, archiveSigningKey, npmRegistry,
    metrics, metricsToken, metricsSnapshotTtlMs,
    deploymentEnvironment, deploymentPolicy, catalogLoader, privatePlugins, remoteCatalog, selectionCatalog, featureCatalog, historyProjection,
    nodeOtlpIngress: { missing: 0, unknown: 0, revoked: 0, limited: 0, accepted: 0 },
    offlineAfterMs, observation, observationStorage, appendObservations, problemTriage, observabilityAlerts, entryLedger, state, withStore, readStore, save,
    saveCurrent, requestJournals, runtimeHealth, telemetry, requestTelemetry, context, logs, serverLogs, serverBundles, now, sessionForAdmin, authorizeAdmin, securityAudit, clientLogStorage, artifactStorage,
    authorizeAgentRead, readDiagnostic, issueSession, authorizeHost, authorizeBusiness, nodeForCredential,
    managementAccounts, managementGroups, managementGroupTargets, businessIdentity, serverToolInventory, artifacts,
    npmExport, npmDownload, archiveArtifact, signArtifactUrl, catalog, localCatalogRevision, loadRelease,
    listReleases, releaseEntries, currentHostReleases, latestHostReleases, hasHostUpgrade, listPlatformBoms,
    loadFeatureRelease, listFeatureReleases, listReleaseComponents, toolArtifact, applyServerConfig, publicNodes,
    publicRollout, publicFeatureRollout, platformComponentStates, serverComponentStates,
    coordinatedServerComponents, serverComponentSnapshot, batchControl, updaterReady, locked, committer
  }
}

export type ControlContext = Awaited<ReturnType<typeof createControlContext>>
