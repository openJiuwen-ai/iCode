// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { baseUpdatePlanId, checkedBaseUpdatePlan } from '../../../../../framework/client/updates/src/base-update-plan.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkedReinstallComponents } from '../../../../../framework/client/installation/src/install-plan.js'
import type { DeploymentArchiveStore } from '../../contracts/deployment-history.js'
import { deploymentOwnerStates } from '../delivery/deployment-archive.js'
import { releaseComponents } from '../delivery/change-set.js'
import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import type { ControlAssets } from '../../../../../engineering/release/contracts/ui-assets.js'
import type { Dirent } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { InstallPlanUnavailableError, bootstrapInstallPlan } from '../runtime/bootstrap-install-plan.js'
import { clientBootstrapArchiveNames, clientBootstrapPlatforms, clientInstallPlatforms, hasValidClientBootstrapPlatforms, type ClientBootstrapPlatform, type ClientInstallPlatform } from '../../../../../engineering/release/contracts/client-install.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { json, jsonBody } from '../../../../../framework/shared/http/http.js'


import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { releaseAllowed, type DeploymentEnvironment } from '../../contracts/deployment-policy.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import type { ReleaseComponent, FeatureReleaseManifest, PlatformBom, ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { HostDeploymentState } from '../../contracts/host-state.js'
import { reconcileHostDeployment } from '../host-deployment-lifecycle.js'
import type { AdminActor } from '../../../../../console/contracts/identity.js'
import type { FleetNode as StoredNode } from '../../../../devices/src/fleet/index.js'
import type { StoredChangeSet as StoredFeatureRollout } from '../delivery/change-set.js'
import type { LocalReleaseSource } from '../../../../../engineering/release/contracts/local-release-source.js'
import type { NpmRegistryOptions } from '../../../../../engineering/release/contracts/npm-registry-options.js'
import { HttpError, object, string } from '../../../../../framework/shared/http/request-contract.js'
import type { NpmExportFile } from '../../../../../engineering/release/contracts/artifact-delivery.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { npmClientInstallCatalog } from '../../../../../engineering/release/src/npm-client-install-catalog.js'
import type { CatalogSelection } from '../../../../../engineering/release/src/npm-release-catalog.js'

interface CatalogCapabilities {
  environmentPlugins(): import('../../contracts/environment-plugins.js').EnvironmentPlugins
  serverComponents(): Promise<import('../../../../../framework/shared/component-contracts/component-state.js').ComponentState[]>
  withStore: <T>(work: () => Promise<T>) => Promise<T>
  sessionForAdmin: (request: IncomingMessage) => AdminActor
  nodeForCredential?: (request: IncomingMessage) => { id: string }
  listReleases: (componentIds?: ReadonlySet<string>, captured?: ReleaseCatalogSnapshot) => Promise<ReleaseManifest[]>
  listPlatformBoms: (captured?: ReleaseCatalogSnapshot) => Promise<PlatformBom[]>
  listFeatureReleases: () => Promise<FeatureReleaseManifest[]>
  listReleaseComponents: () => Promise<ReleaseComponent[]>
  authorizeHost: (request: IncomingMessage) => void
  batchControl: { lastCoordinatedUpdaterPoll: number; }
  state: { readonly current: DeploymentArchiveStore & { hostDeployments: import('../../contracts/host-state.js').HostDeploymentState[] } }
  save: (operationsChanged?: boolean, changed?: { nodes: StoredNode[]; releases: StoredFeatureRollout[]; }) => Promise<void>
  installerDir: string
  archiveOrigin: string | undefined
  options: { localReleaseSource?: LocalReleaseSource; npmRegistry?: Pick<NpmRegistryOptions, 'registry'> }
  adminHtml: string
  controlAssets?: ControlAssets
  signArtifactUrl(digest: string): string
  npmExport(proof: NpmExportFile): Promise<{ file: string; url: string; digest: string }>
  npmDownload(digest: string, publicOnly: boolean): Promise<{ file: string; url: string; digest: string }>
  canWithdraw: boolean
  deploymentEnvironment: DeploymentEnvironment
  requestTelemetry: { observe: ObserveService }
  publicationCatalog: () => Promise<ReleaseCatalogSnapshot | undefined>
  installationCatalog: (selection?: CatalogSelection) => Promise<ReleaseCatalogSnapshot | undefined>
  releaseEntries: (directory: string) => Promise<never[] | Dirent<string>[]>
  releaseDir: string
  archiveArtifact: (source: string, expectedDigest?: string) => Promise<{ file?: string; url: string; digest: string; }>
  bootstrapPath: RegExp
  releasePath: RegExp
  loadRelease: (componentId: string, version: string, catalog?: ReleaseCatalogSnapshot) => Promise<{ manifest: ReleaseManifest; artifact: () => Promise<Buffer>; }>
}

export function createCatalogRoutes(capabilities: CatalogCapabilities) {
  const { withStore, sessionForAdmin, listReleases, listPlatformBoms, listFeatureReleases, listReleaseComponents, authorizeHost, batchControl, state, save, installerDir, archiveOrigin, options, deploymentEnvironment, requestTelemetry, publicationCatalog, installationCatalog, releaseEntries, releaseDir, archiveArtifact, bootstrapPath, releasePath, loadRelease, adminHtml } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method === 'GET') {
      const asset = capabilities.controlAssets?.get(url.pathname)
      if (asset) {
        response.writeHead(200, {
          'content-type': asset.contentType,
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        })
        return response.end(asset.body)
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/node/base-update') {
      if (!capabilities.nodeForCredential || !archiveOrigin) throw new HttpError(503, 'device base updates are unavailable')
      const nodeId = await withStore(async () => capabilities.nodeForCredential!(request).id)
      if (url.search) throw new HttpError(400, 'base update selection accepts no parameters')
      const captured = await installationCatalog()
      const releaseId = captured?.productionConfirmation ? captured.productionConfirmation.id : captured?.selectedRelease?.candidateId
      if (!captured || !releaseId) throw new HttpError(503, 'a confirmed complete release is required for base recovery')
      const releases = await listReleases(new Set(clientPlatformIds), captured)
      const selected = clientPlatformIds.map(id => {
        const matches = releases.filter(release => release.componentId === id)
        if (matches.length !== 1) throw new HttpError(503, `accepted base combination is incomplete or ambiguous: ${id}`)
        return { ...matches[0]!, artifact: capabilities.signArtifactUrl(matches[0]!.sha256) }
      })
      const body = { schemaVersion: 1 as const, nodeId, candidateId: releaseId, catalogRevision: captured.revision, releases: selected }
      const plan = checkedBaseUpdatePlan({ ...body, id: baseUpdatePlanId(body) }, nodeId, archiveOrigin)
      await withStore(async () => { if (capabilities.nodeForCredential!(request).id !== nodeId) throw new HttpError(403, 'device identity changed') })
      requestTelemetry.observe.event('control.base-update.selected', { 'target.nodeId': nodeId, candidateId: plan.candidateId, planId: plan.id })
      return json(response, 200, plan)
    }
    if (request.method === 'GET' && url.pathname === '/api/releases/catalog') {
      await withStore(async () => sessionForAdmin(request))
      const captured = await publicationCatalog(), releases = await listReleases(undefined, captured)
      return json(response, 200, { revision: captured?.revision ?? sha256(Buffer.from(JSON.stringify(releases))), releases, canWithdraw: capabilities.canWithdraw })
    }
    if (request.method === 'GET' && url.pathname === '/api/releases') {
      await withStore(async () => sessionForAdmin(request))
      return json(response, 200, await listReleases())
    }
    if (request.method === 'GET' && url.pathname === '/api/platform-releases') {
      await withStore(async () => sessionForAdmin(request))
      return json(response, 200, await listPlatformBoms())
    }

    if (request.method === 'GET' && url.pathname === '/api/feature-releases') {
      await withStore(async () => sessionForAdmin(request))
      return json(response, 200, await listFeatureReleases())
    }
    if (request.method === 'GET' && url.pathname === '/api/release-components') {
      await withStore(async () => sessionForAdmin(request))
      if (url.searchParams.get('view') === 'directory') {
        const manifests = await listReleases()
        return json(response, 200, { components: releaseComponents(manifests), manifests })
      }
      return json(response, 200, await listReleaseComponents())
    }
    if (['/', '/favicon.ico', '/api/host/deployment'].includes(url.pathname)) return await withStore(async () => {
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        'x-content-type-options': 'nosniff',
      })
      return response.end(adminHtml.replaceAll('__CONTROL_UI_REVISION__', capabilities.controlAssets?.revision ?? ''))
    }
    if (request.method === 'GET' && url.pathname === '/favicon.ico') return response.writeHead(204).end()
    if (url.pathname === '/api/host/deployment') {
      authorizeHost(request)
      if (request.method === 'GET') {
        if (request.headers['x-icode-host-updater-contract'] !== '4') throw new HttpError(426, 'component-scoped Host updater is required')
        batchControl.lastCoordinatedUpdaterPoll = Date.now()
        const pending = state.current.hostDeployments.findLast(item => item.coordinated && ['pending', 'ready', 'applying'].includes(item.status))
        if (pending && pending.contractVersion !== 3) throw new HttpError(409, 'existing Host task uses an unsupported deployment contract; finish or explicitly cancel it before enabling contract v3')
        if (pending?.coordinated) {
          if (reconcileHostDeployment(pending, deploymentOwnerStates(state.current))) await save()
          for (const component of pending.components) component.to.artifact = capabilities.signArtifactUrl(component.to.sha256)
        }
        return json(response, 200, pending ?? null)
      }
      if (request.method === 'POST') {
        const input = object(await jsonBody<unknown>(request, 65_536))
        const deployment = state.current.hostDeployments.find(item => item.id === string(input.id, 'host deployment id', 128))
        const status = string(input.status, 'host deployment status') as HostDeploymentState['status']
        if (!deployment || !['ready', 'applying', 'completed', 'failed', 'rolled-back', 'cancelled'].includes(status)) throw new HttpError(400, 'invalid host deployment result')
        if (!deployment.coordinated) throw new HttpError(410, 'legacy Host execution is retired; use /api/deployments')
        if (deployment.coordinated) {
          if (input.planId !== deployment.coordinated.planId || input.preparationId !== deployment.coordinated.preparationId) throw new HttpError(409, 'Host receipt belongs to a different frozen preparation')
          if (status === 'applying' && (deployment.coordinated.action !== 'execute' || !['ready', 'applying'].includes(deployment.status))) throw new HttpError(409, 'Host execution has not been authorized')
          if (status === 'ready' && (!['pending', 'ready'].includes(deployment.status) || deployment.coordinated.action === 'cancel')) throw new HttpError(409, 'Host preparation is no longer eligible')
          if (status === 'completed' && !['applying', 'completed'].includes(deployment.status)) throw new HttpError(409, 'Host has not entered execution')
          if (status === 'cancelled' && deployment.coordinated.action !== 'cancel') throw new HttpError(409, 'Host cancellation has not been requested')
        }
        if (deployment.contractVersion !== 3 || !deployment.components.length) throw new HttpError(409, 'Host deployment does not support component-scoped receipts')
        if (['completed', 'failed', 'rolled-back', 'cancelled'].includes(deployment.status)) {
          if (deployment.status !== status) throw new HttpError(409, 'Host deployment already has a different final result')
        }
        if (['ready', 'completed', 'failed', 'rolled-back', 'cancelled'].includes(status)) {
          if (!Array.isArray(input.components) || input.components.length !== deployment.components.length) throw new HttpError(409, 'Host receipt component set does not match locked participation')
          const reportedComponents = input.components.map(value => object(value))
          const reportedIds = reportedComponents.map(value => value.componentId)
          if (reportedIds.some(id => typeof id !== 'string') || new Set(reportedIds).size !== reportedIds.length
            || reportedIds.some(id => !deployment.components.some(component => component.componentId === id))) throw new HttpError(409, 'Host receipt component set does not match locked participation')
          for (const component of deployment.components) {
            const reported = reportedComponents.find(value => value.componentId === component.componentId)!
            const target = status === 'completed' || status === 'ready' ? component.to : component.from
            if (reported.version !== target.version || reported.sha256 !== target.sha256) throw new HttpError(409, `Host ${component.componentId} receipt does not match locked identity`)
          }
        }
        if (['completed', 'failed', 'rolled-back', 'cancelled'].includes(deployment.status)) return json(response, 200, deployment)
        if (deployment.status === 'pending' && !['ready', 'failed', 'cancelled', 'applying'].includes(status)) throw new HttpError(409, 'Host deployment has not begun applying')
        deployment.status = status
        if (['completed', 'failed', 'rolled-back', 'cancelled'].includes(status)) deployment.completedAt = new Date().toISOString()
        if (input.error !== undefined) deployment.error = string(input.error, 'host deployment error', 4_096)
        await save()
        return json(response, 200, deployment)
      }
    }
    })
    if (request.method === 'GET' && ['/install.sh', '/install.ps1', '/uninstall.sh', '/uninstall.ps1'].includes(url.pathname)) {
      const file = join(installerDir, url.pathname.slice(1))
      const bytes = await readFile(file)
      response.writeHead(200, { 'content-type': url.pathname.endsWith('.ps1') ? 'text/plain; charset=utf-8' : 'text/x-shellscript; charset=utf-8', 'cache-control': 'no-store' })
      return response.end(bytes)
    }
    if (['GET', 'POST'].includes(request.method ?? '') && url.pathname === '/api/bootstrap/install-plan.json') {
      const platform = url.searchParams.get('platform') as ClientInstallPlatform
      if (!clientInstallPlatforms.includes(platform) || [...url.searchParams.keys()].some(key => !['platform', 'transport'].includes(key)) || url.searchParams.has('transport') && (request.method !== 'GET' || url.searchParams.getAll('transport').join() !== '1') || url.searchParams.getAll('platform').length !== 1) throw new HttpError(400, 'invalid install plan request')
      if (!archiveOrigin) throw new HttpError(503, 'verified client install catalog is not configured')
      let snapshot: ReleaseCatalogSnapshot
      if (options.npmRegistry) {
        const captured = await installationCatalog()
        if (!captured) throw new HttpError(503, 'npm publication catalog is unavailable')
        snapshot = { ...captured, install: npmClientInstallCatalog(captured) }
      } else {
        if (!options.localReleaseSource) throw new HttpError(503, 'verified client install catalog is not configured')
        snapshot = await options.localReleaseSource.catalog(platform)
      }
      let reinstall: { components: import('../../../../../framework/client/installation/src/install-plan.js').ReinstallComponent[]; inventorySha256: string } | undefined
      if (request.method === 'POST') {
        const body = object(await jsonBody(request))
        if (Object.keys(body).sort().join() !== 'components,inventorySha256' || !Array.isArray(body.components) || body.components.length > 256
          || typeof body.inventorySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(body.inventorySha256)) throw new HttpError(400, 'invalid reinstall baseline')
        try { checkedReinstallComponents(body.components) } catch { throw new HttpError(400, 'invalid reinstall inventory') }
        reinstall = { components: body.components, inventorySha256: body.inventorySha256 }
      }
      const transportOnly = url.searchParams.get('transport') === '1'
      const plan = await bootstrapInstallPlan(snapshot, deploymentEnvironment, platform, archiveOrigin, requestTelemetry.observe, capabilities.environmentPlugins(), reinstall, transportOnly,
        transportOnly ? [] : await capabilities.serverComponents(), options.npmRegistry ? async releases => {
          const captured = await installationCatalog({ includeCurrent: false, releases })
          if (!captured || captured.revision !== snapshot.revision || !isDeepStrictEqual(captured.selectedRelease, snapshot.selectedRelease)
            || captured.productionConfirmation?.id !== snapshot.productionConfirmation?.id) throw new HttpError(409, 'installation catalog changed while reading running service versions; request a new plan')
          return captured
        } : undefined).catch(error => {
        if (error instanceof InstallPlanUnavailableError) throw new HttpError(503, error.message)
        throw error
      })
      requestTelemetry.observe.event('control.bootstrap.plan', { platform, environment: deploymentEnvironment, catalogRevision: snapshot.revision, planId: plan.planId, artifacts: plan.artifacts.length })
      return json(response, 200, plan)
    }
    if (request.method === 'GET' && url.pathname === '/api/bootstrap/release.json') {
      const catalog = await installationCatalog()
      const versions = catalog ? Object.keys(catalog.bootstrap) : (await releaseEntries(join(releaseDir, 'bootstrap'))).filter(entry => entry.isDirectory()).map(entry => entry.name)
      const latest = versions.filter(version => releaseAllowed(deploymentEnvironment, version)).sort((a, b) => compareReleaseVersions(b, a))[0]
      if (!latest) throw new HttpError(404, 'bootstrap release not found')
      const raw = object(catalog ? catalog.bootstrap[latest] : JSON.parse(await readFile(join(releaseDir, 'bootstrap', latest, 'manifest.json'), 'utf8')))
      if (raw.schemaVersion !== 1 || raw.version !== latest || raw.maturity !== (latest.includes('-') ? 'prerelease' : 'stable') || typeof raw.builtAt !== 'string' || !Number.isFinite(Date.parse(raw.builtAt))) throw new HttpError(422, 'invalid bootstrap release manifest')
      const source = object(raw.source)
      if (typeof source.ref !== 'string' || !source.ref || typeof source.commit !== 'string' || !/^[a-f0-9]{40}$/.test(source.commit)) throw new HttpError(422, 'invalid bootstrap release source')
      const rawPlatforms = object(raw.platforms)
      const availablePlatforms = Object.keys(rawPlatforms).sort() as ClientBootstrapPlatform[]
      if (!hasValidClientBootstrapPlatforms(availablePlatforms)) throw new HttpError(422, 'invalid bootstrap platforms')
      const parsedPlatforms: Record<string, { files: Record<string, { sha256: string }> }> = {}
      for (const platformId of availablePlatforms) {
        const files = object(object(rawPlatforms[platformId]).files)
        let expectedFiles: string[]
        try { expectedFiles = clientBootstrapArchiveNames(platformId, files).names }
        catch (error) { throw new HttpError(422, error instanceof Error ? error.message : 'invalid bootstrap platform files') }
        parsedPlatforms[platformId] = { files: Object.fromEntries(expectedFiles.map(name => {
          const digest = object(files[name]).sha256
          if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new HttpError(422, 'invalid bootstrap artifact digest')
          return [name, { sha256: digest }]
        })) }
      }
      const platformId = url.searchParams.get('platform')
      let body: unknown = { schemaVersion: 1, version: latest, maturity: raw.maturity, source, builtAt: raw.builtAt, platforms: parsedPlatforms }
      if (platformId) {
        if (!clientBootstrapPlatforms.includes(platformId as ClientBootstrapPlatform)) throw new HttpError(400, 'invalid bootstrap platform')
        if (!parsedPlatforms[platformId]) throw new HttpError(404, `bootstrap platform not found: ${platformId}`)
        const files: Record<string, { sha256: string; url: string }> = {}
        for (const [name, artifact] of Object.entries(parsedPlatforms[platformId].files)) {
          const archived = options.npmRegistry ? await capabilities.npmDownload(artifact.sha256, true)
            : await archiveArtifact(join(releaseDir, 'bootstrap', latest, platformId, name), artifact.sha256)
          files[name] = { sha256: artifact.sha256, url: archived.url }
        }
        body = { schemaVersion: 1, version: latest, maturity: raw.maturity, source, builtAt: raw.builtAt, platform: { id: platformId, files } }
      }
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      return response.end(JSON.stringify(body))
    }
    const bootstrap = url.pathname.match(bootstrapPath)
    if (request.method === 'GET' && bootstrap) {
      if (!releaseAllowed(deploymentEnvironment, bootstrap[1])) throw new HttpError(404, 'bootstrap release not found')
      const archived = await archiveArtifact(join(releaseDir, 'bootstrap', bootstrap[1], bootstrap[2], bootstrap[3]))
      response.writeHead(307, { location: archived.url, 'cache-control': 'no-store' })
      return response.end()
    }

    const release = url.pathname.match(releasePath)
    if (request.method === 'GET' && release) {
      const loaded = await loadRelease(release[1], release[2])
      return json(response, 200, loaded.manifest)
    }

  }
}
