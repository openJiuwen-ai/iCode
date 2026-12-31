// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertEnvironmentCandidate } from '../../../engineering/release/src/environment-releases.js'
import { dynamicPluginCatalogFromReleases, resolveEnvironmentPlugins } from '../../../operations/applications/deployment/src/environment-plugins.js'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { context as otelContext, ROOT_CONTEXT } from '@opentelemetry/api'
import type { MainCandidate } from '../../../engineering/release/contracts/main-candidate.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import { signedArchiveUrl } from '../../../engineering/release/src/artifact-archive.js'
import { retainedEnvironmentReleaseView } from '../../../engineering/release/src/environment-releases.js'
import { createPublicationRoutes } from '../../../engineering/release/src/routes/publication.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { createOperationJournalWriter } from '../../../observability/telemetry/src/operation-journal.js'
import { createAdminDeploymentService } from '../../../operations/applications/deployment/src/admin/deployments.js'
import { loadDeploymentCandidate, assertDeploymentRelease } from '../../../operations/applications/deployment/src/candidate-admission.js'
import { readDeploymentRecord } from '../../../operations/applications/deployment/src/delivery/deployment-archive.js'
import { createDeploymentController } from '../../../operations/applications/deployment/src/delivery/deployment-controller.js'
import { deploymentCatalog } from '../../../operations/applications/deployment/src/deployment-catalog.js'
import { createHostDeploymentCoordinator } from '../../../operations/applications/deployment/src/host-deployment-coordinator.js'
import { createMainAdmission } from '../../../operations/applications/deployment/src/main-admission.js'
import { createClientRolloutBatch } from '../../../operations/applications/deployment/src/client-rollout-batch.js'
import { createClientUpdateDelivery } from '../../../operations/applications/deployment/src/delivery/client-update-delivery.js'
import { createCatalogRoutes } from '../../../operations/applications/deployment/src/routes/catalog.js'
import { createDeliveryRoutes } from '../../../operations/applications/deployment/src/routes/delivery.js'
import { createDeploymentRoutes } from '../../../operations/applications/deployment/src/routes/deployments.js'
import { checkDeploymentPluginUsage } from '../../../operations/applications/src/plugin-usage-policy.js'
import { createHeartbeatRoutes } from '../../../operations/devices/src/routes/heartbeat.js'
import { createRemoteRuntimeManifestRoutes } from '../../../operations/devices/src/routes/remote-runtime-manifest.js'
import { pruneDeploymentArchiveFiles, readClientRolloutArchive, writeClientRolloutArchive, readClientUpdateArchive, readClientUpdateTargetArchive, writeClientUpdateArchive } from '../persistence.js'
import { adminHtml } from '../ui/admin.js'
import { createAuditedRoute } from '../security/audit-log.js'
import type { ControlContext } from './context.js'
import { selectProductRelease } from '../../../engineering/release/src/product-release.js'
import { productVersionState, type ProductRelease } from '../../../engineering/release/contracts/product-release.js'

export function serverProductBaseline(components: Parameters<typeof productVersionState>[1], changes: readonly {
  release: { componentId: string }; baseline?: NonNullable<Parameters<typeof productVersionState>[1][number]['installation']> | null
}[]) {
  const before = new Map(components.map(item => [item.id, item]))
  for (const item of changes) {
    if (item.baseline) before.set(item.release.componentId, { id: item.release.componentId, version: item.baseline.version, installation: item.baseline })
    else before.delete(item.release.componentId)
  }
  return [...before.values()]
}

export interface RemoteRuntimeCatalogAdmissionOptions {
  deploymentPolicy: ControlContext['deploymentPolicy']
  remoteCatalog: ControlContext['remoteCatalog']
  hasAcceptedMainReceipt(candidate: MainCandidate): boolean
}

export async function admitRemoteRuntimeManifestCatalog(
  admission: RemoteRuntimeCatalogAdmissionOptions,
  selection?: Parameters<ControlContext['remoteCatalog']>[0],
  requestingNodeId?: string,
) {
  const { deploymentPolicy, remoteCatalog, hasAcceptedMainReceipt } = admission
  const candidate = deploymentPolicy.purpose === 'dev' ? undefined : await loadDeploymentCandidate(deploymentPolicy)
  const enrichedSelection = candidate
    ? {
        ...selection,
        mainCandidateIds: [...new Set([...(selection?.mainCandidateIds ?? []), candidate.id])],
        promotionIds: [...new Set([...(selection?.promotionIds ?? []), candidate.id])],
      }
    : selection
  const captured = await remoteCatalog(enrichedSelection)
  if (!captured || deploymentPolicy.purpose === 'dev') return captured

  const isStableVersion = (version: string) => !version.includes('-')
  const filterStable = <T>(record: Record<string, T>) =>
    Object.fromEntries(Object.entries(record).filter(([version]) => isStableVersion(version)))

  if (!candidate) {
    if (deploymentPolicy.purpose === 'prod' && (!captured.productionConfirmation || !deploymentPolicy.productionArchive?.endsWith(`/${captured.productionConfirmation.id}/confirmation.json`))) {
      throw new HttpError(409, 'production installation requires the configured MAIN confirmation')
    }
    return {
      ...captured,
      releases: Object.fromEntries(Object.entries(captured.releases).map(([id, versions]) => [id, filterStable(versions)])),
      platform: filterStable(captured.platform),
      bootstrap: filterStable(captured.bootstrap),
      features: Object.fromEntries(Object.entries(captured.features).map(([id, versions]) => [id, filterStable(versions)])),
      combinations: Object.fromEntries(Object.entries(captured.combinations).filter(([, combo]) => !combo.version || isStableVersion(combo.version))),
    }
  }

  assertEnvironmentCandidate(candidate, captured, deploymentPolicy.purpose as 'main' | 'prod')
  const candidateMembers = new Map(candidate.components.map(item => [item.release.componentId, item.release]))
  const mainAcceptedOrValidationNode = deploymentPolicy.purpose !== 'main'
    || hasAcceptedMainReceipt(candidate)
    || Boolean(requestingNodeId && (deploymentPolicy.mainValidationNodeIds ?? []).includes(requestingNodeId))

  const admittedCombinations = Object.fromEntries(
    Object.entries(captured.combinations).filter(([, combo]) => {
      if (!combo.version) return true
      if (!isStableVersion(combo.version)) return false
      const checkedMembers = combo.members.filter(member => member.componentId !== 'bootstrap')
      const matchesActiveCandidate = checkedMembers.length > 0 && checkedMembers.every(member => {
        const expected = candidateMembers.get(member.componentId)
        return expected !== undefined && expected.version === member.version && expected.sha256 === member.sha256
      })
      if (matchesActiveCandidate && !mainAcceptedOrValidationNode) return false
      return true
    }),
  )
  return {
    ...captured,
    combinations: admittedCombinations,
  }
}

export function createControlDeployment(runtime: ControlContext) {
  const {
    options, dataFile, releaseDir, installerDir, archiveOrigin, archiveSigningKey, npmRegistry,
    deploymentEnvironment, deploymentPolicy, catalogLoader, privatePlugins, remoteCatalog, selectionCatalog, offlineAfterMs,
    observation, state, withStore, readStore, save, requestJournals, requestTelemetry, serverBundles, now,
    sessionForAdmin, authorizeAdmin, securityAudit, authorizeHost, nodeForCredential, managementGroupTargets, artifacts, artifactStorage, npmExport, npmDownload,
    archiveArtifact, signArtifactUrl, localCatalogRevision, loadRelease, listReleases, releaseEntries, catalog: releaseCatalog,
    currentHostReleases, listPlatformBoms, listFeatureReleases, listReleaseComponents, toolArtifact, publicNodes,
    serverComponentStates, coordinatedServerComponents, serverComponentSnapshot, batchControl
  } = runtime
  const environmentPlugins = () => resolveEnvironmentPlugins(options.environmentPlugins).policy
  const prepareTimeoutMs = options.deploymentPrepareTimeoutMs ?? 30_000
  if (!Number.isSafeInteger(prepareTimeoutMs) || prepareTimeoutMs < 0 || prepareTimeoutMs > 86_400_000) throw new Error('invalid deployment preparation deadline')
  const deploymentJournal = createOperationJournalWriter(join(dirname(dataFile), 'logs/control-deployment-operations'))
  const hostCoordinator = createHostDeploymentCoordinator({ state, withStore, save, remoteCatalog, currentHostReleases,
    lastUpdaterPoll: () => batchControl.lastCoordinatedUpdaterPoll, now })
  const deployments = createDeploymentController({ environmentPlugins, pruneHistory: () => readStore(async () => pruneDeploymentArchiveFiles(dataFile)), state, dataDir: options.serverDataDir ?? dirname(dataFile), prepareTimeoutMs, offlineAfterMs, now, observe: requestTelemetry.observe,
    assertClientAdmission: (candidate, selection) => mainAdmission.assertSelection(candidate, selection),
    assertClientAdmissionCurrent: (candidate, selection) => {
      if (deploymentPolicy.purpose === 'main' && selection.nodeIds.some(id => !(deploymentPolicy.mainValidationNodeIds ?? []).includes(id)) && !mainAdmission.hasAcceptedReceipt(candidate)) throw new HttpError(409, 'MAIN candidate acceptance changed during client admission')
    },
    allowAutoConfirmCore: deploymentEnvironment === 'test', mainInstance: deploymentPolicy.purpose !== 'dev',
    ...(deploymentPolicy.purpose === 'main' ? { mainValidationNodeIds: deploymentPolicy.mainValidationNodeIds ?? [] } : {}),
    ...(deploymentPolicy.purpose === 'main' && deploymentPolicy.candidateFile ? { mainClientAdmission: async () => {
      const candidate = await loadDeploymentCandidate(deploymentPolicy)
      if (!candidate) throw new Error('MAIN deployment candidate is unavailable')
      return { candidate, accepted: mainAdmission.hasAcceptedReceipt(candidate), validationNodeIds: deploymentPolicy.mainValidationNodeIds ?? [] }
    } } : {}),
    checkPluginUsage: hosts => checkDeploymentPluginUsage(hosts, { scopes: state.current.pluginUsageScopes ?? [], nodes: state.current.nodes, managementGroups: managementGroupTargets }),
    executionReleases: async references => listReleases(undefined, await remoteCatalog({ includeCurrent: false, releases: references }), references),
    ...(deploymentPolicy.purpose !== 'dev' ? { executionCandidates: async (candidateIds?: string[]) => {
      const captured = await remoteCatalog({ includeCurrent: false, ...(candidateIds ? { mainCandidateIds: candidateIds, promotionIds: candidateIds } : {}) })
      if (!captured) throw new Error('environment admission catalog is unavailable')
      return retainedEnvironmentReleaseView(captured, deploymentPolicy.purpose as 'main' | 'prod')
    } } : {}),
    catalog: async (references, selection) => {
      const view = await deploymentCatalog({ environment: deploymentEnvironment, policy: deploymentPolicy, remoteCatalog, references, retainedExecution: selection !== 'current',
        listReleases: captured => listReleases(undefined, captured), loadRelease, localCatalogRevision })
      if (selection !== 'immutable') return view
      const projectedByKey = new Map<string, ReleaseManifest>()
      for (const release of [...view.releases, ...view.baselineReleases]) {
        const key = `${release.componentId}@${release.version}`
        if (!projectedByKey.has(key)) projectedByKey.set(key, release)
      }
      const refs = [...projectedByKey.values()].map(release => ({ componentId: release.componentId, version: release.version }))
      const captured = view.captured ?? await remoteCatalog({ includeCurrent: false, releases: refs })
      if (captured && captured.revision !== view.revision) throw new HttpError(409, 'publication catalog changed during immutable client metadata capture')
      const immutable = new Map<string, ReleaseManifest>()
      for (const ref of refs) {
        const key = `${ref.componentId}@${ref.version}`
        const canonical = await releaseCatalog.loadReleaseMetadata(ref.componentId, ref.version, captured)
        assertDeploymentRelease(canonical, projectedByKey.get(key)!)
        immutable.set(key, canonical)
      }
      return { ...view, releases: view.releases.map(release => immutable.get(`${release.componentId}@${release.version}`)!), baselineReleases: view.baselineReleases.map(release => immutable.get(`${release.componentId}@${release.version}`)!) }
    },
    async runAdvance(work) {
      const journal = deploymentJournal()
      await otelContext.with(ROOT_CONTEXT, () => requestJournals.run(journal, async () => {
        const operationId = randomUUID()
        let advanceContext = ROOT_CONTEXT
        try {
          await requestTelemetry.observe.run('control.deployment.advance', { 'operation.id': operationId }, async () => {
            advanceContext = otelContext.active()
            await work()
          })
        } catch (error) {
          otelContext.with(advanceContext, () => requestTelemetry.observe.event('control.deployment.advance.failed', {
            'operation.id': operationId, error: error instanceof Error ? error.message : String(error),
          }, error))
        }
        finally { await journal.close() }
      }))
    },
    serverComponents: coordinatedServerComponents,
    async artifact(release) { const loaded = await loadRelease(release.componentId, release.version); if (loaded.manifest.sha256 !== release.sha256) throw new HttpError(409, 'frozen artifact changed'); return loaded.artifact() },
    toolArtifact,
    artifactUrl(release) { if (!archiveOrigin || !archiveSigningKey) throw new HttpError(503, 'artifact download endpoint is not configured'); return signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${release.sha256}`) },
    business: { disable: serverBundles.disable.bind(serverBundles), prepareDeployment: serverBundles.prepareDeployment?.bind(serverBundles), executeDeployment: serverBundles.executeDeployment?.bind(serverBundles), deployment: serverBundles.deployment?.bind(serverBundles), admitDeployment: serverBundles.admitDeployment?.bind(serverBundles), restoreDeployment: serverBundles.restoreDeployment?.bind(serverBundles), executeOperation: serverBundles.executeOperation.bind(serverBundles), applyTool: serverBundles.applyTool?.bind(serverBundles) },
    ...hostCoordinator,
  })
  const adminDeployments = createAdminDeploymentService({ deployments, state, managementGroups: managementGroupTargets })
  const findProductRelease = async (id: string, admission: boolean): Promise<ProductRelease | undefined> => {
    const captured = await remoteCatalog({ includeCurrent: false, combinationIds: [id] })
    if (!captured) return
    const product = Object.values(captured.combinations).find(item => item.id === id)
    if (!product?.product) return
    return admission ? selectProductRelease(captured, product.product.role, product.version) : product as ProductRelease
  }
  const loadProductRelease = async (id: string): Promise<ProductRelease> => {
    const selected = await findProductRelease(id, true)
    if (!selected) throw new HttpError(409, 'verified product release is unavailable')
    return selected
  }
  const clientUpdates = createClientUpdateDelivery({ purpose: deploymentPolicy.purpose,
    productRelease: loadProductRelease,
    disabledComponentIds: () => resolveEnvironmentPlugins(environmentPlugins()).disabledComponents,
    validationNodeIds: deploymentPolicy.mainValidationNodeIds ?? [], excludedNodeIds: [...(deploymentPolicy.mainValidationNodeIds ?? []), ...(deploymentPolicy.mainSideValidationNodeIds ?? [])],
    now, state, admit: deployments.admitClientUpdate,
    archive: { read: id => readClientUpdateArchive(dataFile, id), readTarget: id => readClientUpdateTargetArchive(dataFile, id), write: row => writeClientUpdateArchive(dataFile, row) },
    eligible: async (references, candidateId) => {
      const captured = await remoteCatalog({ includeCurrent: false, releases: references, ...(candidateId ? { mainCandidateIds: [candidateId], promotionIds: [candidateId] } : {}) })
      if (candidateId && (!captured || deploymentPolicy.purpose !== 'dev' && !retainedEnvironmentReleaseView(captured, deploymentPolicy.purpose).some(candidate => candidate.id === candidateId))) throw new HttpError(409, 'frozen client candidate is no longer admitted')
      return listReleases(undefined, captured)
    },
    artifactUrl(release) { if (!archiveOrigin || !archiveSigningKey) throw new HttpError(503, 'artifact download endpoint is not configured'); return signedArchiveUrl(archiveOrigin, archiveSigningKey, `/artifacts/sha256/${release.sha256}`) },
    ...(artifactStorage.configured ? {
      async publishArtifacts(releases) {
        const unique = [...new Map(releases.map(item => [item.sha256, item])).values()]
        let uploadedCount = 0
        let skippedCount = 0
        const maxConcurrency = Math.min(8, unique.length)
        let cursor = 0
        await Promise.all(Array.from({ length: maxConcurrency }, async () => {
          while (cursor < unique.length) {
            const release = unique[cursor++]!
            let loadedBytes: Promise<Buffer> | undefined
            const loadBytes = () => loadedBytes ??= (async () => {
              const loaded = await loadRelease(release.componentId, release.version)
              if (loaded.manifest.sha256 !== release.sha256) throw new HttpError(409, 'frozen artifact changed')
              return loaded.artifact()
            })()
            const sizeBytes = release.size ?? (await loadBytes()).length
            const outcome = await artifactStorage.ensureUploaded(
              { sha256: release.sha256, sizeBytes, loadBytes },
              AbortSignal.timeout(120_000),
            )
            if (outcome.uploaded) uploadedCount++
            else skippedCount++
          }
        }))
        requestTelemetry.observe.event('control.artifact_distribution.published', {
          mode: artifactStorage.mode,
          totalCount: unique.length,
          uploadedCount,
          skippedCount,
        })
      },
      async resolveArtifactUrls(releases) {
        const unique = [...new Map(releases.map(item => [item.sha256, item])).values()]
        const signed = await Promise.all(unique.map(async release => {
          const access = await artifactStorage.createDownloadUrl({ sha256: release.sha256 }, AbortSignal.timeout(15_000))
          return [release.sha256, access.url] as const
        }))
        return Object.fromEntries(signed)
      },
    } : {}),
  })
  const clientRollouts = createClientRolloutBatch({ allowed: deploymentPolicy.purpose === 'dev' || deploymentPolicy.purpose === 'main' && !deploymentPolicy.candidateFile || deploymentPolicy.purpose === 'prod' && Boolean(deploymentPolicy.productionArchive),
    validationNodeIds: deploymentPolicy.mainValidationNodeIds ?? [], excludedNodeIds: [...(deploymentPolicy.mainValidationNodeIds ?? []), ...(deploymentPolicy.mainSideValidationNodeIds ?? [])], now, state,
    nodes: () => readStore(async () => structuredClone(publicNodes())), updates: clientUpdates,
    archive: { read: id => readClientRolloutArchive(dataFile, id), write: value => writeClientRolloutArchive(dataFile, value) },
    catalog: async references => {
      const captured = await remoteCatalog({ includeCurrent: false, releases: references })
      if (!captured) throw new HttpError(409, 'independent archived release catalog is unavailable')
      const allowedProductionReference = (ref: { componentId: string; version: string }) => {
        if (captured.productionConfirmation!.versions[ref.componentId] === ref.version) return true
        const release = captured.releases[ref.componentId]?.[ref.version] as ReleaseManifest | undefined
        return Boolean(release && privatePlugins?.contains(release) && !release.version.includes('-'))
      }
      if (deploymentPolicy.purpose === 'prod' && (!captured.productionConfirmation || references.some(ref => !allowedProductionReference(ref)))) throw new HttpError(409, 'client rollout contains a version outside the confirmed production release')
      return { revision: captured.revision, releases: references.flatMap(ref => {
        const release = captured.releases[ref.componentId]?.[ref.version] as ReleaseManifest | undefined
        return release && !captured.withdrawn?.some(item => item.channel === deploymentEnvironment && item.componentId === ref.componentId && item.version === ref.version) ? [release] : []
      }) }
    } })
  const mainAdmission = createMainAdmission({ policy: deploymentPolicy, state,
    origin: () => { if (!archiveOrigin) throw new HttpError(503, 'MAIN Control origin is unavailable'); return archiveOrigin },
    candidateBinding: async () => {
      const candidate = await loadDeploymentCandidate(deploymentPolicy)
      if (!candidate) throw new HttpError(409, 'MAIN candidate binding is unavailable')
      return candidate
    },
    nodes: () => readStore(async () => structuredClone(publicNodes())),
    clientUpdates,
    findRollout: candidateId => readStore(async () => {
      const ids = [...(state.current.deploymentPreviews ?? []).map(item => item.id), ...(state.current.deploymentArchives ?? []).filter(item => item.kind === 'preview').map(item => item.id)]
      for (const id of ids) {
        const preview = await readDeploymentRecord(state.current, 'preview', id)
        if (preview?.candidateId === candidateId && preview.selection.mainRollout && !preview.selection.mainRolloutParentId) return preview
      }
      return undefined
    }),
    candidate: async () => {
      const captured = await deploymentCatalog({ environment: deploymentEnvironment, policy: deploymentPolicy, remoteCatalog,
        listReleases: captured => listReleases(undefined, captured), loadRelease, localCatalogRevision })
      if (!captured.candidate) throw new HttpError(409, 'MAIN candidate is unavailable')
      return captured.candidate
    },
    reader: { async request<T>(path: string): Promise<T> {
      if (path === '/api/instance') return { purpose: deploymentPolicy.purpose, channel: deploymentEnvironment, origin: archiveOrigin } as T
      if (path === '/api/deployments/plugin-policy') return structuredClone(environmentPlugins()) as T
      if (path === '/api/nodes') return readStore(async () => structuredClone(publicNodes()) as T)
      if (path === '/api/server-overview?view=current') return { components: await serverComponentStates(await readStore(async () => serverComponentSnapshot()), [], false) } as T
      const deployment = /^\/api\/deployments\/([a-f0-9]{64})\/record$/.exec(path)
      if (deployment) return await adminDeployments.record(deployment[1]!) as T
      if (path.startsWith('/api/telemetry?nodeId=')) {
        const nodeId = new URL(path, 'http://local').searchParams.get('nodeId')!
        const records = await observation.readRecords()
        const traces = new Set(records.filter(item => item.nodeId === nodeId).map(item => item.traceId))
        return records.filter(item => traces.has(item.traceId)) as T
      }
      throw new Error('unsupported MAIN acceptance query')
    } },
  })
  const releasePath = /^\/api\/releases\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\/manifest$/
  const bootstrapPath = /^\/api\/bootstrap\/(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\/(darwin-arm64|darwin-x64|linux-x64|linux-arm64|win32-x64)\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/
  const deploymentAdmin = (request: Parameters<typeof authorizeAdmin>[0]) =>
    authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'deployments:write'] : 'deployments:write', allowGroupScoped: true })
  const fleetDeploymentAdmin = (request: Parameters<typeof authorizeAdmin>[0]) =>
    authorizeAdmin(request, { permission: request.method === 'GET' ? ['fleet:read', 'deployments:write'] : 'deployments:write' })
  const routes = {
    deployment: createAuditedRoute('deployment', securityAudit, deploymentAdmin, scopedAdmin =>
      createDeploymentRoutes({ environmentPlugins, deployments: adminDeployments, mainAdmission, clientRollouts, clientUpdates, withStore: readStore, sessionForAdmin: scopedAdmin })),
    heartbeat: createHeartbeatRoutes({ withStore, readStore, nodeForCredential, state, save, requestTelemetry, deployments, clientUpdates, coordinatedServerComponents, productRelease: id => findProductRelease(id, false), disabledComponentIds: () => resolveEnvironmentPlugins(environmentPlugins()).disabledComponents }),
    remoteRuntimeManifest: (() => {
      let latestCatalogReleases: ReleaseManifest[] | undefined
      return createRemoteRuntimeManifestRoutes({
        readStore,
        nodeForCredential,
        remoteCatalog: async (selection, requestingNodeId) => {
          const captured = await admitRemoteRuntimeManifestCatalog({
            deploymentPolicy,
            remoteCatalog,
            hasAcceptedMainReceipt: candidate => mainAdmission.hasAcceptedReceipt(candidate),
          }, selection, requestingNodeId)
          if (captured) {
            latestCatalogReleases = Object.values(captured.releases).flatMap(versions => Object.values(versions) as ReleaseManifest[])
          }
          return captured
        },
        selectClientProductRelease: (catalog, version) => selectProductRelease(catalog, 'client', version),
        disabledComponentIds: () => {
          const policy = environmentPlugins()
          if (!latestCatalogReleases?.length) return resolveEnvironmentPlugins(policy).disabledComponents
          const dynamic = dynamicPluginCatalogFromReleases(latestCatalogReleases)
          const knownIds = new Set(dynamic.map(entry => entry.id))
          const activeMissing = [...Object.keys(policy.config), ...Object.keys(policy.secrets ?? {})]
            .filter(id => !knownIds.has(id))
            .map(id => ({ id, client: id.endsWith('-server') ? undefined : id, service: id.endsWith('-server') ? id : `${id}-server` }))
          return resolveEnvironmentPlugins(policy, [...dynamic, ...activeMissing]).disabledComponents
        },
        signedDownloadsAvailable: artifacts.signedDownloadsAvailable,
        signArtifactUrl,
        ...(npmRegistry ? { npmExport } : {}),
        requestTelemetry,
      })
    })(),
    delivery: createAuditedRoute('deployment', securityAudit, fleetDeploymentAdmin, scopedAdmin =>
      createDeliveryRoutes({ withStore, sessionForAdmin: scopedAdmin, state })),
    publication: createAuditedRoute('deployment', securityAudit, fleetDeploymentAdmin, scopedAdmin =>
      createPublicationRoutes({ privatePluginDownloads: Boolean(options.pluginFeed || options.pluginFeeds?.length), withStore, sessionForAdmin: scopedAdmin, npmRegistry, deploymentEnvironment, archiveSigningKey, artifacts, catalogCommitted: () => catalogLoader?.invalidate(),
      activateServerProduct: async (release, deploymentId) => {
        const record = await adminDeployments.record(deploymentId)
        const server = record.execution?.hosts.find(host => host.nodeId === 'server')
        if (!server || server.phase !== 'completed') throw new HttpError(409, 'original server deployment has not completed')
        const components = await coordinatedServerComponents()
        const installation = { release, deploymentId }
        const disabledComponentIds = resolveEnvironmentPlugins(environmentPlugins()).disabledComponents
        if (productVersionState(installation, components, { disabledComponentIds }).status !== 'verified') throw new HttpError(409, 'installed server differs from product baseline')
        const before = serverProductBaseline(components, record.execution!.plan.hosts.find(host => host.nodeId === 'server')!.components)
        await withStore(async () => {
          if (state.current.serverProductInstallation?.release.id !== release.id) state.current.previousServerProductInstallation = [state.current.serverProductInstallation, state.current.previousServerProductInstallation]
            .find(candidate => candidate && productVersionState(candidate, before, { disabledComponentIds }).status === 'verified')
          state.current.serverProductInstallation = installation
          await save()
        })
      },
    })),
    catalog: createAuditedRoute('deployment', securityAudit, fleetDeploymentAdmin, scopedAdmin =>
      createCatalogRoutes({
      nodeForCredential, environmentPlugins, serverComponents: coordinatedServerComponents,
      withStore, sessionForAdmin: scopedAdmin, listReleases,
      listPlatformBoms,
      listFeatureReleases,
      listReleaseComponents, authorizeHost, batchControl, state, save, installerDir, archiveOrigin,
      options, deploymentEnvironment, requestTelemetry, publicationCatalog: remoteCatalog, installationCatalog: selectionCatalog, releaseEntries, releaseDir, npmExport, npmDownload, signArtifactUrl, canWithdraw: Boolean(npmRegistry?.token),
      archiveArtifact, bootstrapPath, releasePath, loadRelease: async (id, version, captured) => loadRelease(id, version, captured ?? await selectionCatalog({ releases: [{ componentId: id, version }] })), adminHtml,
      controlAssets: options.controlAssets,
    }))
  }
  return { routes, close: () => deployments.close(), mainAdmission }
}
