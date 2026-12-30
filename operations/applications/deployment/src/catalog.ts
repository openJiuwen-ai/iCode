// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ArtifactDelivery } from '../../../../engineering/release/contracts/artifact-delivery.js'
import { npmReleaseExportFile } from '../../../../engineering/release/src/npm-artifact-export.js'
import { checkedReleaseTools } from '../../../../engineering/release/contracts/plugin-release-validation.js'
import { checkCatalogReleaseUiMetadata } from '../../../../engineering/release/contracts/ui-api.js'
import { checkCatalogReleaseClientHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { checkedCatalogDependencyDeclarations } from '../../../../framework/shared/plugin-validation/declarations.js'
import type { DeploymentEnvironment } from '../contracts/deployment-policy.js'
import { checkedClientPlatformBom, isClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { checkedClientBootstrapContract, checkedClientInstallPolicy } from '../../../../engineering/release/contracts/client-install.js'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { checkedFeatureRelease } from '../../../../engineering/release/src/features.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { compareReleaseVersions } from '../../../../engineering/release/contracts/release-versions.js'
import { releaseAllowed } from '../contracts/deployment-policy.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ReleaseComponent, FeatureReleaseManifest, PlatformBom, ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ComponentState } from '../../../../framework/shared/component-contracts/component-state.js'
import { releaseComponents } from './delivery/change-set.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'
import { componentTypes } from '../../../../engineering/release/contracts/component-types.js'
import type { LocalReleaseSource } from '../../../../engineering/release/contracts/local-release-source.js'
import { checkedNpmArtifactRef, type NpmArtifactRegistry } from '../../../../engineering/release/src/npm-artifacts.js'
import type { NpmArtifactRef } from '../../../../engineering/release/contracts/artifacts.js'
import { nonDeploymentReleaseComponentIds } from '../../../../engineering/release/src/release-request.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'

export function createControlCatalog(capabilities: {
  options: { localReleaseSource?: LocalReleaseSource };
  releaseDir: string; deploymentEnvironment: DeploymentEnvironment;
  privatePlugins?: Pick<import('../../../../engineering/release/src/plugin-feed.js').PrivatePluginFeed, 'contains'>
  artifacts: ArtifactDelivery;
  npmRegistry?: Pick<NpmArtifactRegistry, 'registry'>;
  remoteCatalog(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>;
  listCatalog?(selection?: CatalogSelection): Promise<ReleaseCatalogSnapshot | undefined>;
  businessIdentity(): Promise<{ componentId: 'business-host'; version: string; sha256: string }>;
}) {
  const { options, releaseDir, deploymentEnvironment, artifacts, remoteCatalog, listCatalog = remoteCatalog, npmRegistry, businessIdentity } = capabilities
  const { npmExport, archiveArtifact } = artifacts
  const downloadArtifact = async (url: string, expectedDigest: string): Promise<Buffer> => {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
    if (!response.ok || !response.body) throw new Error(`Artifact Archive download failed (${response.status})`)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > 24 * 1024 * 1024) throw new Error('Artifact Archive download is too large')
      chunks.push(Buffer.from(chunk))
    }
    const bytes = Buffer.concat(chunks)
    if (sha256(bytes) !== expectedDigest) throw new Error('Artifact Archive download sha256 mismatch')
    return bytes
  }
  const localCatalogRevision = (releases: ReleaseManifest[]) => sha256(Buffer.from(JSON.stringify(releases.map(({ artifact: _, ...manifest }) => manifest).sort((a, b) => a.componentId.localeCompare(b.componentId)))))
  const loadRelease = async (componentId: string, version: string, catalog?: ReleaseCatalogSnapshot, immutableMetadata = false): Promise<{ manifest: ReleaseManifest; artifact: () => Promise<Buffer> }> => {
    if (!releaseAllowed(deploymentEnvironment, version)) throw new HttpError(404, 'release not found')
    const directory = join(releaseDir, componentId, version)
    const snapshot = catalog ?? await remoteCatalog({ includeCurrent: false, releases: [{ componentId, version }] })
    const value = snapshot ? snapshot.releases[componentId]?.[version] : JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8'))
    if (value === undefined) throw new HttpError(404, 'release not found')
    const raw = object(value)
    const manifest: ReleaseManifest = {
      ...raw,
      componentId: string(raw.componentId, 'manifest component id', 128), version: string(raw.version, 'manifest version', 128),
      artifact: string(raw.artifact, 'manifest artifact'), sha256: string(raw.sha256, 'manifest sha256'),
      publisher: string(raw.publisher, 'manifest publisher'),
      hostApi: string(raw.hostApi, 'manifest host api'),
    }
    if (raw.size !== undefined) {
      if (!Number.isSafeInteger(raw.size) || Number(raw.size) <= 0) throw new HttpError(422, 'invalid release size')
      manifest.size = Number(raw.size)
    }
    if (raw.npmArtifact !== undefined) {
      checkedNpmArtifactRef(raw.npmArtifact as NpmArtifactRef, npmRegistry?.registry)
      manifest.npmArtifact = raw.npmArtifact as NpmArtifactRef
    }
    const privateRelease = capabilities.privatePlugins?.contains(value as ReleaseManifest)
    if (npmRegistry && !privateRelease && !manifest.npmArtifact) throw new HttpError(422, 'release is missing its npm artifact identity')
    if (raw.clientInstall !== undefined) {
      try { manifest.clientInstall = checkedClientInstallPolicy(raw.clientInstall) } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)) }
    }
    try {
      checkCatalogReleaseUiMetadata(manifest)
      checkCatalogReleaseClientHostContracts(manifest)
    } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)) }
    if (raw.tools !== undefined) {
      try { manifest.tools = checkedReleaseTools(raw.tools) } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)) }
      if (manifest.tools.length && !/^server-v[1-9]\d*$/.test(manifest.hostApi)) throw new HttpError(422, 'declared tools are supported only by Service feature components (server-v1/server-v2/server-v3 host API)')
    }
    if (raw.sourceKind !== undefined) {
      if (raw.sourceKind !== 'teams' && raw.sourceKind !== 'third-party') throw new HttpError(422, 'invalid plugin source kind')
      if (raw.sourceKind === 'third-party' && !privateRelease) throw new HttpError(410, 'optional third-party plugins publish through the npm market, not Control releases')
      manifest.sourceKind = raw.sourceKind
    }
    if (raw.hostApi === '6' && manifest.sourceKind === undefined) throw new HttpError(422, 'host API 6 requires plugin source kind')
    if (raw.runtimePlatform !== undefined) {
      if (typeof raw.runtimePlatform !== 'string' || !/^(darwin|linux|win32)-(arm64|x64)$/.test(raw.runtimePlatform)) throw new HttpError(422, 'invalid plugin runtime platform')
      manifest.runtimePlatform = raw.runtimePlatform
    }
    if (raw.maturity !== undefined) {
      if (raw.maturity !== 'stable' && raw.maturity !== 'prerelease') throw new HttpError(422, 'invalid release maturity')
      manifest.maturity = raw.maturity
      if ((manifest.maturity === 'prerelease') !== manifest.version.includes('-')) throw new HttpError(422, 'release maturity does not match version')
    }
    if (raw.source !== undefined) {
      const source = object(raw.source)
      const ref = string(source.ref, 'release source ref', 512)
      const commit = string(source.commit, 'release source commit', 64)
      if (!/^[a-f0-9]{40}$/.test(commit)) throw new HttpError(422, 'invalid release source commit')
      if (source.buildNumber !== undefined) string(source.buildNumber, 'release build number', 128)
      if (source.workflowUrl !== undefined) string(source.workflowUrl, 'release workflow URL', 1024)
      manifest.source = { ...source, ref, commit } as NonNullable<ReleaseManifest['source']>
    }
    if (raw.builtAt !== undefined) {
      manifest.builtAt = string(raw.builtAt, 'release build time', 64)
      if (!Number.isFinite(Date.parse(manifest.builtAt))) throw new HttpError(422, 'invalid release build time')
    }
    manifest.type = raw.type === undefined ? isClientPlatformId(componentId) ? 'platform' : 'feature' : string(raw.type, 'manifest component type') as ComponentState['type']
    if (!componentTypes.has(manifest.type)) throw new HttpError(422, 'invalid release component type')
    if (raw.businessScope !== undefined) {
      const scope = object(raw.businessScope)
      const historical = { ...scope } as NonNullable<ReleaseManifest['businessScope']>
      if (scope.id !== undefined) {
        historical.id = string(scope.id, 'business scope id', 128)
        if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(historical.id)) throw new HttpError(422, 'invalid business scope id')
      }
      if (scope.name !== undefined) historical.name = string(scope.name, 'business scope name', 128)
      if (scope.owner !== undefined) historical.owner = string(scope.owner, 'business scope owner', 128)
      if (scope.role !== undefined) {
        const role = string(scope.role, 'business scope role')
        if (!['client', 'server'].includes(role)) throw new HttpError(422, 'invalid business scope role')
        historical.role = role as 'client' | 'server'
      }
      manifest.businessScope = historical
    }
    try {
      const dependencies = checkedCatalogDependencyDeclarations(raw.dependencies, componentId)
      if (raw.dependencies !== undefined) manifest.dependencies = dependencies
    } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)) }
    if (manifest.componentId !== componentId || manifest.version !== version || !/^[a-f0-9]{64}$/.test(manifest.sha256) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(manifest.artifact)) {
      throw new HttpError(422, 'invalid release manifest')
    }
    if (privateRelease) {
      const artifact = artifacts.signArtifactUrl(manifest.sha256)
      return { manifest: immutableMetadata ? manifest : { ...manifest, artifact }, artifact: async () => {
        const file = await artifacts.npmDownload(manifest.sha256, false)
        const bytes = await readFile(file.file)
        if (sha256(bytes) !== manifest.sha256) throw new HttpError(422, 'private plugin artifact sha256 mismatch')
        return bytes
      } }
    }
    if (npmRegistry) {
      if (!artifacts.signedDownloadsAvailable) throw new HttpError(503, 'npm artifact download is not configured')
      const artifact = artifacts.signArtifactUrl(manifest.sha256)
      return { manifest: immutableMetadata ? manifest : { ...manifest, artifact }, artifact: async () => readFile((await npmExport(npmReleaseExportFile(raw as unknown as ReleaseManifest))).file) }
    }
    if (options.localReleaseSource) {
      if (!artifacts.signedDownloadsAvailable) throw new HttpError(503, 'local artifact download is not configured')
      const artifact = artifacts.signArtifactUrl(manifest.sha256)
      return { manifest: immutableMetadata ? manifest : { ...manifest, artifact }, artifact: async () => {
        const bytes = await options.localReleaseSource!.artifact(manifest.sha256)
        if (sha256(bytes) !== manifest.sha256) throw new HttpError(422, 'local release artifact sha256 mismatch')
        return bytes
      } }
    }
    const archived = await archiveArtifact(join(directory, manifest.artifact), manifest.sha256)
    return { manifest: immutableMetadata ? manifest : { ...manifest, artifact: archived.url }, artifact: () => archived.file ? readFile(archived.file) : downloadArtifact(archived.url, manifest.sha256) }
  }
  const listReleases = async (componentIds?: ReadonlySet<string>, captured?: ReleaseCatalogSnapshot,
    references?: ReadonlyArray<Pick<ReleaseManifest, 'componentId' | 'version'>>): Promise<ReleaseManifest[]> => {
    const selected = references && new Set(references.map(item => `${item.componentId}@${item.version}`))
    const selectedComponents = references && new Set(references.map(item => item.componentId))
    const manifests: ReleaseManifest[] = []
    const catalog = captured ?? await listCatalog()
    if (catalog) {
      for (const [componentId, versions] of Object.entries(catalog.releases)) {
        if (nonDeploymentReleaseComponentIds.has(componentId)) continue
        if (componentIds && !componentIds.has(componentId) || selectedComponents && !selectedComponents.has(componentId)) continue
        for (const version of Object.keys(versions)) if ((!selected || selected.has(`${componentId}@${version}`)) && releaseAllowed(deploymentEnvironment, version)
          && !(catalog.withdrawn ?? []).some(item => item.channel === deploymentEnvironment && item.componentId === componentId && item.version === version)) manifests.push((await loadRelease(componentId, version, catalog)).manifest)
      }
      return manifests.sort((a, b) => a.componentId.localeCompare(b.componentId) || compareReleaseVersions(b.version, a.version))
    }
    for (const component of await releaseEntries(releaseDir)) {
      if (!component.isDirectory() || ['platform', 'features', 'bootstrap'].includes(component.name) || nonDeploymentReleaseComponentIds.has(component.name) || componentIds && !componentIds.has(component.name) || selectedComponents && !selectedComponents.has(component.name)) continue
      for (const version of await readdir(join(releaseDir, component.name), { withFileTypes: true })) {
        if (!version.isDirectory() || selected && !selected.has(`${component.name}@${version.name}`) || !releaseAllowed(deploymentEnvironment, version.name)) continue
        manifests.push((await loadRelease(component.name, version.name)).manifest)
      }
    }
    return manifests.sort((a, b) => a.componentId.localeCompare(b.componentId) || compareReleaseVersions(b.version, a.version))
  }
  const releaseEntries = (directory: string) => readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const currentHostReleases = async (catalog?: ReleaseCatalogSnapshot) => {
    const controlVersion = process.env.ICODE_COMPONENT_VERSION
    const controlSha = process.env.ICODE_COMPONENT_SHA256
    if (!controlVersion || !controlSha) throw new HttpError(409, 'installed Control Host identity is unavailable; install the component-layout server package first')
    let businessRuntime: Awaited<ReturnType<typeof businessIdentity>>
    try { businessRuntime = await businessIdentity() }
    catch (error) { throw new HttpError(503, `installed Business Host identity is unavailable: ${error instanceof Error ? error.message : String(error)}`) }
    if (businessRuntime.componentId !== 'business-host' || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(businessRuntime.version)
      || !/^[a-f0-9]{64}$/.test(businessRuntime.sha256)) throw new HttpError(503, 'installed Business Host identity is invalid')
    const captured = catalog ?? await remoteCatalog({ includeCurrent: false, releases: [{ componentId: 'control-host', version: controlVersion }, { componentId: 'business-host', version: businessRuntime.version }] })
    const [control, business] = await Promise.all([loadRelease('control-host', controlVersion, captured), loadRelease('business-host', businessRuntime.version, captured)])
    if (control.manifest.sha256 !== controlSha || business.manifest.sha256 !== businessRuntime.sha256) throw new HttpError(409, 'installed Host identity does not match Archive')
    return { control: control.manifest, business: business.manifest }
  }
  const latestHostReleases = async (captured?: ReleaseCatalogSnapshot) => {
    const catalog = captured ?? await remoteCatalog()
    if (!catalog) throw new HttpError(503, 'verified Host releases require Artifact Archive')
    const releases = await listReleases(new Set(['control-host', 'business-host']), catalog)
    const latest = (componentId: 'control-host' | 'business-host') => releases.filter(item => item.componentId === componentId && item.hostApi === 'server-host-v1')
      .sort((a, b) => compareReleaseVersions(b.version, a.version))[0]
    return { control: latest('control-host'), business: latest('business-host'), catalog }
  }
  const hasHostUpgrade = (catalog: ReleaseCatalogSnapshot) => ['control-host', 'business-host'].some(componentId => Object.keys(catalog.releases[componentId] ?? {})
    .some(version => releaseAllowed(deploymentEnvironment, version) && !(catalog.withdrawn ?? []).some(item => item.channel === deploymentEnvironment && item.componentId === componentId && item.version === version)))
  const listPlatformBoms = async (captured?: ReleaseCatalogSnapshot): Promise<PlatformBom[]> => {
    const result: PlatformBom[] = []
    const catalog = captured ?? await remoteCatalog()
    const entries = catalog ? Object.entries(catalog.platform).map(([name, value]) => ({ name, value }))
      : (await releaseEntries(join(releaseDir, 'platform'))).filter(entry => entry.isDirectory()).map(entry => ({ name: entry.name, value: undefined }))
    for (const entry of entries) {
      if (!releaseAllowed(deploymentEnvironment, entry.name)) continue
      const raw = object(entry.value ?? JSON.parse(await readFile(join(releaseDir, 'platform', entry.name, 'bom.json'), 'utf8')))
      if (raw.product !== 'icode-teams-client' || raw.version !== entry.name || !Array.isArray(raw.components)) throw new HttpError(422, 'invalid platform BOM')
      const bom: PlatformBom = { product: 'icode-teams-client', version: entry.name, components: raw.components.map(value => {
        const component = object(value)
        return { componentId: string(component.componentId, 'BOM component id', 128), version: string(component.version, 'BOM component version', 128) }
      }) }
      try { checkedClientPlatformBom(bom) } catch (error) { throw new HttpError(422, error instanceof Error ? error.message : String(error)) }
      if (raw.bootstrap !== undefined) bom.bootstrap = checkedClientBootstrapContract(raw.bootstrap)
      result.push(bom)
    }
    return result.sort((a, b) => compareReleaseVersions(b.version, a.version))
  }
  const loadFeatureRelease = async (featureId: string, version: string, catalog?: ReleaseCatalogSnapshot): Promise<FeatureReleaseManifest> => {
    if (!releaseAllowed(deploymentEnvironment, version)) throw new HttpError(404, 'feature release not found')
    try {
      const snapshot = catalog ?? await remoteCatalog({ includeCurrent: false, features: [{ featureId, version }] })
      const value = snapshot ? snapshot.features[featureId]?.[version] : JSON.parse(await readFile(join(releaseDir, 'features', featureId, version, 'manifest.json'), 'utf8'))
      if (value === undefined) throw new HttpError(404, 'feature release not found')
      const manifest = checkedFeatureRelease(value)
      if (!snapshot && sha256(await readFile(join(releaseDir, 'features', featureId, version, manifest.contract.artifact))) !== manifest.contract.sha256) throw new Error('feature contract sha256 mismatch')
      return manifest
    } catch (error) {
      if (error instanceof HttpError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, 'feature release not found')
      throw new HttpError(422, error instanceof Error ? error.message : String(error))
    }
  }
  const listFeatureReleases = async (captured?: ReleaseCatalogSnapshot): Promise<FeatureReleaseManifest[]> => {
    const result: FeatureReleaseManifest[] = []
    const catalog = captured ?? await remoteCatalog()
    if (catalog) {
      for (const [featureId, versions] of Object.entries(catalog.features)) for (const version of Object.keys(versions)) result.push(await loadFeatureRelease(featureId, version, catalog))
      return result.sort((a, b) => a.featureId.localeCompare(b.featureId) || compareReleaseVersions(b.version, a.version))
    }
    for (const feature of await releaseEntries(join(releaseDir, 'features'))) {
      if (!feature.isDirectory()) continue
      for (const release of await readdir(join(releaseDir, 'features', feature.name), { withFileTypes: true })) {
        if (!release.isDirectory()) continue
        result.push(await loadFeatureRelease(feature.name, release.name))
      }
    }
    return result.sort((a, b) => a.featureId.localeCompare(b.featureId) || compareReleaseVersions(b.version, a.version))
  }
  const listReleaseComponents = async (captured?: ReleaseCatalogSnapshot): Promise<ReleaseComponent[]> => releaseComponents(await listReleases(undefined, captured))
  const toolArtifact = async (release: Pick<ReleaseManifest, 'componentId' | 'version'>, payload: { tarball: string; sha256: string }): Promise<Buffer> => {
    try {
      if (npmRegistry) {
        if (!artifacts.toolArchiveConfigured) throw new HttpError(503, 'npm artifact download is not configured')
        const { manifest } = await loadRelease(release.componentId, release.version)
        if (!(manifest.tools ?? []).some(tool => Object.values(tool.platforms).some(entry => entry.tarball === payload.tarball && entry.sha256 === payload.sha256))) {
          throw new HttpError(422, `tool payload is not declared by ${release.componentId}@${release.version}: ${payload.tarball}`)
        }
        const bytes = await readFile(await artifacts.exportTool({ npmArtifact: manifest.npmArtifact!, tarball: payload.tarball, sha256: payload.sha256 }))
        if (sha256(bytes) !== payload.sha256) throw new HttpError(422, `tool payload sha256 mismatch: ${payload.tarball}`)
        return bytes
      }
      if (options.localReleaseSource) throw new HttpError(503, 'declared tool payloads are unavailable from this release source')
      const bytes = await readFile(join(releaseDir, release.componentId, release.version, 'tools', payload.tarball))
      if (sha256(bytes) !== payload.sha256) throw new HttpError(422, `tool payload sha256 mismatch: ${payload.tarball}`)
      return bytes
    } catch (error) {
      if (error instanceof HttpError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new HttpError(404, `tool payload not found: ${payload.tarball}`)
      throw error
    }
  }
  return { downloadArtifact, localCatalogRevision, loadRelease, loadReleaseMetadata: async (componentId: string, version: string, captured?: ReleaseCatalogSnapshot) => (await loadRelease(componentId, version, captured, true)).manifest, listReleases, releaseEntries,
    currentHostReleases, latestHostReleases, hasHostUpgrade, listPlatformBoms,
    loadFeatureRelease, listFeatureReleases, listReleaseComponents, toolArtifact }
}
