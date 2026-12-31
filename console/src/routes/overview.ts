// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import type { ServerToolInventoryReport } from '../../../framework/shared/component-contracts/tool-inventory.js'
import type { GroupManagementSnapshot } from '../../../business/foundation/team-groups/src/contract.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObservationRecordReader } from '../../../observability/telemetry/contracts/evidence.js'
import type { AccountManagementSnapshot } from '../../../business/foundation/account-access/src/contract.js'
import { json } from '../../../framework/shared/http/http.js'

import type { ReleaseCatalogSnapshot } from '../../../engineering/release/contracts/catalog.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { ServerComponentState } from '../../../operations/applications/deployment/contracts/host-state.js'
import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { ServerComponentSnapshot } from '../../../operations/applications/deployment/contracts/server-component-view.js'
import { serverComponentSnapshot } from '../../../operations/applications/deployment/src/server-component-view.js'
import type { AdminActor } from '../../contracts/identity.js'
import type { Store } from '../types.js'
import type { BusinessRuntimeDiagnostics } from '../service-client.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

interface OverviewCapabilities {
  nodeOtlpIngress: Readonly<Record<string, number>>
  serverProductVersion?(components: ComponentState[]): import('../../../engineering/release/contracts/product-release.js').ProductVersionState
  instance?: { purpose: 'dev' | 'main' | 'prod'; channel: 'test' | 'prod'; clientUpdateTwoHop?: boolean; validationNodeIds?: string[]; productionConfirmationId?: string }
  withStore: <T>(work: () => Promise<T>) => Promise<T>
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  state: { readonly current: Pick<Store, 'featureRollouts' | 'hostDeployments' | 'serverDeployments' | 'serverUpgradeBatches' | 'deployments' | 'deploymentArchives'> }
  serverComponentStates: (snapshot: ServerComponentSnapshot, capturedReleases?: ReleaseManifest[], verifyCatalog?: boolean) => Promise<ServerComponentState[]>
  platformComponentStates(): Promise<ComponentState[]>
  requestTelemetry: { observe: ObserveService }
  remoteCatalog: () => Promise<ReleaseCatalogSnapshot | undefined>
  mainDeploymentCatalog?: () => Promise<ReleaseCatalogSnapshot>
  listReleases: (componentIds?: ReadonlySet<string>, captured?: ReleaseCatalogSnapshot) => Promise<ReleaseManifest[]>
  hasHostUpgrade: (catalog: ReleaseCatalogSnapshot) => boolean
  latestHostReleases: (captured?: ReleaseCatalogSnapshot) => Promise<{ control?: ReleaseManifest; business?: ReleaseManifest; catalog: ReleaseCatalogSnapshot; }>
  updaterReady: () => boolean
  authorizeAgentRead: (request: IncomingMessage) => void
  managementAccounts: () => Promise<AccountManagementSnapshot>
  managementGroups: () => Promise<GroupManagementSnapshot>
  observation: ObservationRecordReader
  observationStorage: { startedAt: string; lastReceivedAt: string | null; lastSavedAt: string | null; restoreFailures: number; saveFailures: number; evidenceGap: boolean; queued: number; dropped: number; duplicates: number; }
  businessDiagnostics?: () => Promise<BusinessRuntimeDiagnostics>
  serverToolInventory: () => Promise<ServerToolInventoryReport>
  now: () => number
}

export function createOverviewRoutes(capabilities: OverviewCapabilities) {
  const { withStore, sessionForAdmin, state, serverComponentStates, requestTelemetry, remoteCatalog, listReleases, hasHostUpgrade, latestHostReleases, updaterReady, authorizeAgentRead, managementAccounts, managementGroups, observation, observationStorage, serverToolInventory, now } = capabilities
  const snapshotComponents = () => serverComponentSnapshot(state.current)
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET' && url.pathname === '/api/instance') {
      await withStore(async () => sessionForAdmin(request))
      return json(response, 200, capabilities.instance)
    }
    if (request.method === 'GET' && url.pathname === '/api/server-components') {
      const snapshot = await withStore(async () => { sessionForAdmin(request); return snapshotComponents() })
      const components = await serverComponentStates(snapshot)
      await withStore(async () => sessionForAdmin(request))
      requestTelemetry.observe.event('control.components.read', { components: components.length, deployments: snapshot.serverDeployments.length })
      return json(response, 200, components)
    }
    if (request.method === 'GET' && url.pathname === '/api/server-tools') {
      await withStore(async () => sessionForAdmin(request))
      const report = await serverToolInventory()
      requestTelemetry.observe.event('control.server-tools.read', { installed: report.installed.length, cached: report.cached.length, issues: report.issues.length })
      return json(response, 200, report)
    }
    if (request.method === 'GET' && url.pathname === '/api/server-diagnostics') {
      await withStore(async () => {
        if (sessionForAdmin(request).scope?.groupIds) throw new HttpError(403, 'automation token is restricted to authorized groups')
      })
      const { nodeOtlpIngress } = capabilities
      if (!capabilities.businessDiagnostics) {
        return json(response, 200, { configured: false, nodeOtlpIngress, observedAt: new Date(now()).toISOString() })
      }
      try {
        const diagnostics = await capabilities.businessDiagnostics()
        return json(response, 200, { configured: true, nodeOtlpIngress, observedAt: new Date(now()).toISOString(), diagnostics })
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : 'business diagnostics unavailable')
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/server-overview') {
      if ([...url.searchParams.keys()].some(key => key !== 'view') || url.searchParams.getAll('view').length > 1 || url.searchParams.has('view') && !['current', 'platform', 'deployment'].includes(url.searchParams.get('view')!)) throw new HttpError(400, 'invalid server overview request')
      const deploymentOnly = url.searchParams.get('view') === 'deployment'
      if (deploymentOnly && (capabilities.instance?.purpose !== 'main' || !capabilities.mainDeploymentCatalog)) throw new HttpError(409, 'MAIN deployment inspection is unavailable')
      if (url.searchParams.get('view') === 'platform') {
        await withStore(async () => sessionForAdmin(request))
        const components = await capabilities.platformComponentStates()
        await withStore(async () => sessionForAdmin(request))
        requestTelemetry.observe.event('control.components.read', { components: components.length, view: 'platform' })
        return json(response, 200, { components, observedAt: new Date(now()).toISOString(), releaseDataReady: false })
      }
      const snapshot = await withStore(async () => {
        sessionForAdmin(request)
        return { ...snapshotComponents(), serverBatches: structuredClone(state.current.serverUpgradeBatches) }
      })
      const currentOnly = url.searchParams.get('view') === 'current'
      const catalog = currentOnly ? undefined : deploymentOnly ? await capabilities.mainDeploymentCatalog!() : await remoteCatalog()
      const releases = currentOnly ? [] : await listReleases(undefined, catalog)
      const components = await serverComponentStates(snapshot, releases, !currentOnly)
      const target = catalog && hasHostUpgrade(catalog) ? await latestHostReleases(catalog) : undefined
      await withStore(async () => sessionForAdmin(request))
      requestTelemetry.observe.event('control.components.read', { components: components.length, deployments: snapshot.serverDeployments.length })
      return json(response, 200, { components, productVersion: capabilities.serverProductVersion?.(components), batches: snapshot.serverBatches, releases,
        ...(deploymentOnly ? { selection: 'deployment-only', ...(catalog!.selectedRelease ? { candidateId: catalog!.selectedRelease.candidateId } : {}) } : {}),
        hostTargets: target ? [target.control, target.business].filter((item): item is ReleaseManifest => Boolean(item)).map(release => ({ componentId: release.componentId, release })) : [],
        deploymentCapabilities: { serverInstallationHold: true, catalogDeployment: true, requestIdentity: true, latestTargets: true, runtimeConfiguration: true, domainDisable: true, environmentPlugins: true },
        updaterReady: updaterReady(),
        catalogRevision: catalog?.revision, releaseDataReady: !currentOnly })
    }
    if (request.method === 'GET' && url.pathname === '/api/server-host-target') {
      await withStore(async () => sessionForAdmin(request))
      const catalog = await remoteCatalog()
      if (!catalog || !hasHostUpgrade(catalog)) return json(response, 200, null)
      const target = await latestHostReleases(catalog)
      return json(response, 200, { components: [target.control, target.business].filter((item): item is ReleaseManifest => Boolean(item)), updaterReady: updaterReady() })
    }
    if (request.method === 'GET' && url.pathname === '/api/agent/operations' && url.searchParams.has('source')) {
      await withStore(async () => authorizeAgentRead(request))
      const componentId = url.searchParams.get('componentId')
      if (url.searchParams.get('source') !== 'committed' || !['team-groups-server', 'account-access-server'].includes(componentId ?? '')) throw new HttpError(400, 'unsupported committed operation source')
      const snapshot = componentId === 'account-access-server' ? await managementAccounts() : await managementGroups()
      const ids = new Set(snapshot.commits?.records.map(commit => commit.operationId))
      const evidence = await observation.readEvidence(record => !!record.operationId && ids.has(record.operationId))
      return await withStore(async () => {
        authorizeAgentRead(request)
        return json(response, 200, { componentId, commits: snapshot.commits ?? null,
          evidence: evidence.available ? { available: true, records: evidence.records.slice(-100), total: evidence.records.length, missing: evidence.records.length === 0, truncated: evidence.records.length > 100 } : evidence,
          observationStorage: { ...observationStorage, stored: observation.count }, observedAt: new Date(now()).toISOString() })
      })
    }
    const expandFeature = url.pathname.match(/^\/api\/release-change-sets\/([0-9a-f-]+)\/expand$/)
    if (request.method === 'POST' && expandFeature) {
      await withStore(async () => sessionForAdmin(request))
      throw new HttpError(410, 'Upgrade scheduling moved to /api/deployments; preview the frozen plan before starting it')
    }
  }
}
