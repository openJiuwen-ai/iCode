// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { dirname, join } from 'node:path'
import { HttpError } from '../../../framework/shared/http/request-contract.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { candidateCatalog, loadDeploymentCandidate } from '../../../operations/applications/deployment/src/candidate-admission.js'
import { catalogRefsFor, createDependencyGraphRoutes, type DependencyCatalogQuery } from '../../../operations/applications/src/dependency-graph.js'
import { createVersionComparisonRoutes } from '../../../operations/applications/src/routes/version-comparison.js'
import { declaredPluginRetirements } from '../../../engineering/release/src/plugin-retirement.js'
import { productVersionState } from '../../../engineering/release/contracts/product-release.js'
import { resolveEnvironmentPlugins } from '../../../operations/applications/deployment/src/environment-plugins.js'
import { createOverviewRoutes } from '../routes/overview.js'
import type { ControlContext } from './context.js'

export function createControlOverview(runtime: ControlContext) {
  const {
    options, dataFile, deploymentEnvironment, deploymentPolicy, remoteCatalog, observation,
    observationStorage, state, readStore, requestJournals, requestTelemetry, context, now, authorizeAdmin,
    authorizeAgentRead, managementAccounts, managementGroups, serverToolInventory, localCatalogRevision,
    listReleases, latestHostReleases, hasHostUpgrade, publicNodes, platformComponentStates, serverComponentStates,
    serverComponentSnapshot, updaterReady
  } = runtime
  const fleetReadAdmin = (request: Parameters<typeof authorizeAdmin>[0]) => authorizeAdmin(request, { permission: 'fleet:read' })
  const versionComparisonRoutes = createVersionComparisonRoutes({
    authenticate: request => readStore(async () => fleetReadAdmin(request)),
    currentEnvironment: deploymentEnvironment, currentPurpose: deploymentPolicy.purpose, options: options.versionComparison,
    catalog: remoteCatalog,
    serverComponents: platformComponentStates,
    publicNodes: () => readStore(async () => structuredClone(publicNodes())),
    observe: requestTelemetry.observe, now,
    logError: (branch, message) => { context.logger('version-source').error('version-source.collect.failed', { branch, message }) },
    async runCollection(work) {
      const journal = operationJournal(join(dirname(dataFile), 'logs/control-version-source'))
      try { await requestJournals.run(journal, work) } finally { await journal.close() }
    },
  })
  const retiredPlugins = Object.freeze(declaredPluginRetirements())
  const loadDependencyCatalog = async (query: DependencyCatalogQuery = {}) => {
    const exactOnly = query.includeCurrent === false
    const refs = query.releases ? [...query.releases] : undefined
    const captured = await remoteCatalog(exactOnly
      ? { includeCurrent: false, ...(refs?.length ? { releases: refs } : {}) }
      : refs?.length ? { releases: refs } : undefined)
    const releases = await listReleases(undefined, captured, exactOnly ? (refs ?? []) : undefined)
    return { releases, revision: captured?.revision ?? localCatalogRevision(releases) }
  }
  const routes = {
    dependencyGraph: createDependencyGraphRoutes({
      authenticate: request => readStore(async () => fleetReadAdmin(request)),
      publicNodes: () => readStore(async () => structuredClone(publicNodes())),
      catalog: async query => ({ ...await loadDependencyCatalog(query), retirements: retiredPlugins }),
      async serverSnapshot() {
        const actual = await platformComponentStates()
        const base = await loadDependencyCatalog({ includeCurrent: false, releases: catalogRefsFor(actual) })
        const components = await serverComponentStates(await readStore(async () => serverComponentSnapshot()), base.releases)
        const extraRefs = catalogRefsFor(components).filter(ref => !base.releases.some(item => item.componentId === ref.componentId && item.version === ref.version))
        if (!extraRefs.length) return { components, releases: base.releases, revision: base.revision }
        const extra = await loadDependencyCatalog({ includeCurrent: false, releases: extraRefs })
        return { components, releases: [...base.releases, ...extra.releases], revision: base.revision }
      },
      now,
    }),
    versionComparison: versionComparisonRoutes,
    overview: createOverviewRoutes({
      nodeOtlpIngress: runtime.nodeOtlpIngress,
      serverProductVersion: components => {
        const disabledComponentIds = options.environmentPlugins ? resolveEnvironmentPlugins(options.environmentPlugins).disabledComponents : []
        const current = productVersionState(state.current.serverProductInstallation, components, { disabledComponentIds })
        const previous = productVersionState(state.current.previousServerProductInstallation, components, { disabledComponentIds })
        return current.status === 'modified' && previous.status === 'verified' ? previous : current
      },
      instance: { purpose: deploymentPolicy.purpose, channel: deploymentEnvironment, clientUpdateTwoHop: true, ...(deploymentPolicy.productionArchive ? { productionConfirmationId: new URL(deploymentPolicy.productionArchive).pathname.split('/').at(-2) } : {}), ...(deploymentPolicy.purpose === 'main' ? { validationNodeIds: deploymentPolicy.mainValidationNodeIds ?? [] } : {}) },
      withStore: readStore, sessionForAdmin: fleetReadAdmin, state, serverComponentStates, platformComponentStates, requestTelemetry, remoteCatalog: async () => {
        const actual = await platformComponentStates()
        return remoteCatalog({ releases: actual.flatMap(item => item.installation ? [{ componentId: item.id, version: item.installation.version }] : []) })
      },
      ...(deploymentPolicy.purpose === 'main' ? { mainDeploymentCatalog: async () => {
        const candidate = await loadDeploymentCandidate(deploymentPolicy)
        const captured = await remoteCatalog(candidate ? { mainCandidateIds: [candidate.id], promotionIds: [candidate.id] } : undefined)
        if (!captured) throw new HttpError(503, 'MAIN deployment catalog is unavailable')
        return candidate ? candidateCatalog(candidate, captured) : captured
      } } : {}),
      listReleases, hasHostUpgrade, latestHostReleases, updaterReady,
      authorizeAgentRead: request => {
        if (authorizeAgentRead(request)?.scope?.groupIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
      },
      managementAccounts, managementGroups, observation, observationStorage, now, serverToolInventory,
      ...(options.businessUrl && runtime.serverBundles.diagnostics ? { businessDiagnostics: () => runtime.serverBundles.diagnostics!() } : {}),
    })
  }
  return { routes, start: () => versionComparisonRoutes.startAutomatic(), close: () => versionComparisonRoutes.close() }
}
