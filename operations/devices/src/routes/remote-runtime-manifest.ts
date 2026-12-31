// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { json } from '../../../../framework/shared/http/http.js'
import { HttpError, object } from '../../../../framework/shared/http/request-contract.js'
import {
  isSupportedRemoteTargetPlatform,
  type RemoteRuntimeArtifactEntry,
  type RemoteRuntimeManifestResponse,
} from '../../../../framework/shared/remote-tunnel/contracts/tunnel.js'
import type { NpmExportFile } from '../../../../engineering/release/contracts/artifact-delivery.js'
import type { NpmArtifactRef } from '../../../../engineering/release/contracts/artifacts.js'
import { clientInstallSupportsPlatform } from '../../../../engineering/release/contracts/client-install.js'
import type { ReleaseCatalogSnapshot } from '../../../../engineering/release/contracts/catalog.js'
import type { ProductRelease } from '../../../../engineering/release/contracts/product-release.js'
import { isReleaseVersion } from '../../../../engineering/release/contracts/release-versions.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { npmReleaseExportFile } from '../../../../engineering/release/src/npm-artifact-export.js'
import type { CatalogSelection } from '../../../../engineering/release/src/npm-release-catalog.js'
import type { FleetNode } from '../fleet/index.js'

const desktopOnlyPlatformComponentIds = new Set([
  'client-daemon',
  'client-web-gateway',
  'client-ui',
  'client-installer',
])

interface RemoteRuntimeManifestCapabilities {
  readStore: <T>(work: () => Promise<T>) => Promise<T>
  nodeForCredential: (request: IncomingMessage) => FleetNode
  remoteCatalog: (selection?: CatalogSelection, nodeId?: string) => Promise<ReleaseCatalogSnapshot | undefined>
  selectClientProductRelease: (catalog: ReleaseCatalogSnapshot, version: string) => ProductRelease | undefined
  disabledComponentIds?: () => readonly string[]
  signedDownloadsAvailable: boolean
  signArtifactUrl: (digest: string) => string
  npmExport?: (proof: NpmExportFile) => Promise<{ url: string; digest: string }>
  requestTelemetry: { observe: ObserveService }
}

function supportsRemoteTargetPlatform(release: ReleaseManifest, targetPlatform: string): boolean {
  if (release.runtimePlatform && release.runtimePlatform !== targetPlatform) return false
  return release.clientInstall === undefined || clientInstallSupportsPlatform(release.clientInstall, targetPlatform)
}

const allowedParams = new Set(['targetPlatform', 'productVersion'])

export function createRemoteRuntimeManifestRoutes(capabilities: RemoteRuntimeManifestCapabilities) {
  const { readStore, nodeForCredential, remoteCatalog, selectClientProductRelease, signArtifactUrl, requestTelemetry } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method !== 'GET' || url.pathname !== '/api/node/remote-runtime-manifest') return
    const node = await readStore(async () => {
      const authenticated = nodeForCredential(request)
      return {
        id: authenticated.id,
        productVersion: authenticated.productVersion,
        components: authenticated.components ?? [],
      }
    })
    for (const key of url.searchParams.keys()) {
      if (!allowedParams.has(key)) throw new HttpError(400, `unknown query parameter: ${key}`)
    }
    if (url.searchParams.getAll('targetPlatform').length > 1 || url.searchParams.getAll('productVersion').length > 1) {
      throw new HttpError(400, 'duplicate query parameter')
    }
    const targetPlatform = url.searchParams.get('targetPlatform')
    if (!targetPlatform || targetPlatform.length > 64) {
      throw new HttpError(400, 'targetPlatform is required')
    }
    if (!isSupportedRemoteTargetPlatform(targetPlatform)) {
      throw new HttpError(409, `unsupported remote target platform: ${targetPlatform}`)
    }
    const requestedVersion = url.searchParams.get('productVersion')
    const productVersion = requestedVersion ?? (node.productVersion?.status === 'verified' ? node.productVersion.version : undefined)
    if (!productVersion) {
      throw new HttpError(400, 'productVersion is required')
    }
    if (!isReleaseVersion(productVersion)) {
      throw new HttpError(400, `invalid productVersion: ${productVersion}`)
    }
    if (!capabilities.signedDownloadsAvailable) {
      throw new HttpError(503, 'artifact download endpoint is not configured')
    }
    const catalog = await remoteCatalog({
      includeCurrent: false,
      productVersions: [{ role: 'client', version: productVersion }],
    }, node.id)
    if (!catalog) {
      throw new HttpError(503, 'release catalog is unavailable')
    }
    let product: ProductRelease | undefined
    try {
      product = selectClientProductRelease(catalog, productVersion)
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error))
    }
    if (!product) {
      throw new HttpError(404, `client product release not found: ${productVersion}`)
    }

    let runtime: RemoteRuntimeArtifactEntry | undefined
    const bootstrapMaterial = product.product.materials?.find(item => item.componentId === 'bootstrap')
    const rawBootstrap = bootstrapMaterial ? catalog.bootstrap[bootstrapMaterial.version] : undefined
    if (bootstrapMaterial && rawBootstrap && typeof rawBootstrap === 'object' && !Array.isArray(rawBootstrap)) {
      const bootstrapObj = object(rawBootstrap)
      const platforms = bootstrapObj.platforms && typeof bootstrapObj.platforms === 'object' && !Array.isArray(bootstrapObj.platforms)
        ? object(bootstrapObj.platforms)
        : undefined
      const targetEntry = platforms?.[targetPlatform]
      const files = targetEntry && typeof targetEntry === 'object' && !Array.isArray(targetEntry)
        ? object(object(targetEntry).files)
        : undefined
      const runtimeFile = files?.['runtime.tar.gz']
      if (runtimeFile && typeof runtimeFile === 'object' && !Array.isArray(runtimeFile)) {
        const proof = object(runtimeFile)
        const digest = typeof proof.sha256 === 'string' ? proof.sha256 : ''
        const size = typeof proof.size === 'number' && Number.isSafeInteger(proof.size) && proof.size >= 0 ? proof.size : 0
        if (/^[a-f0-9]{64}$/.test(digest)) {
          let artifactUrl = signArtifactUrl(digest)
          if (capabilities.npmExport && proof.npmArtifact && typeof proof.npmArtifact === 'object') {
            const exported = await capabilities.npmExport({
              npmArtifact: proof.npmArtifact as NpmArtifactRef,
              filename: 'runtime.tar.gz',
              sha256: digest,
              size,
            })
            artifactUrl = exported.url
          }
          runtime = {
            componentId: 'node-runtime',
            version: bootstrapMaterial.version,
            sha256: digest,
            size,
            artifactUrl,
          }
        }
      }
    }
    if (!runtime) {
      throw new HttpError(409, `remote Node.js runtime.tar.gz missing for ${targetPlatform} in product ${productVersion}`)
    }

    const missingMembers = product.members.filter(member => !catalog.releases[member.componentId]?.[member.version])
    const releaseCatalog = missingMembers.length > 0
      ? await remoteCatalog({
          includeCurrent: false,
          releases: product.members.map(({ componentId, version }) => ({ componentId, version })),
        }, node.id) ?? catalog
      : catalog

    const disabledIds = new Set(capabilities.disabledComponentIds?.() ?? [])
    const memberManifests = new Map<string, ReleaseManifest>()
    for (const member of product.members) {
      if (desktopOnlyPlatformComponentIds.has(member.componentId)) continue
      const manifest = releaseCatalog.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
      if (!manifest || manifest.sha256 !== member.sha256) {
        throw new HttpError(409, `client release artifact missing or modified: ${member.componentId}@${member.version}`)
      }
      memberManifests.set(member.componentId, manifest)
    }

    const desktopFeatureComponents = node.components.filter(item => item.type === 'feature')
    let allowedFeatureIds: Set<string> | undefined
    if (desktopFeatureComponents.length > 0) {
      allowedFeatureIds = new Set(
        desktopFeatureComponents
          .filter(item => (item.installation ? item.installation.enabled : item.enabled !== false))
          .map(item => item.id)
          .filter(id => !disabledIds.has(id)),
      )
      const queue = [...allowedFeatureIds]
      while (queue.length > 0) {
        const currentId = queue.shift()!
        const manifest = memberManifests.get(currentId)
        for (const dep of manifest?.dependencies ?? []) {
          if (dep.host === 'service' || disabledIds.has(dep.componentId)) continue
          const depManifest = memberManifests.get(dep.componentId)
          if (depManifest?.type === 'feature' && !allowedFeatureIds.has(dep.componentId)) {
            allowedFeatureIds.add(dep.componentId)
            queue.push(dep.componentId)
          }
        }
      }
    }

    const releases: RemoteRuntimeArtifactEntry[] = []
    for (const member of product.members) {
      if (desktopOnlyPlatformComponentIds.has(member.componentId)) continue
      if (disabledIds.has(member.componentId)) continue
      const manifest = memberManifests.get(member.componentId)!
      if (allowedFeatureIds && manifest.type === 'feature' && !allowedFeatureIds.has(member.componentId)) continue
      if (!supportsRemoteTargetPlatform(manifest, targetPlatform)) continue
      let artifactUrl = signArtifactUrl(manifest.sha256)
      if (capabilities.npmExport && manifest.npmArtifact) {
        const exported = await capabilities.npmExport(npmReleaseExportFile(manifest))
        artifactUrl = exported.url
      }
      releases.push({
        componentId: manifest.componentId,
        version: manifest.version,
        sha256: manifest.sha256,
        size: typeof manifest.size === 'number' && Number.isSafeInteger(manifest.size) && manifest.size >= 0 ? manifest.size : 0,
        artifactUrl,
        metadataSha256: member.metadataSha256,
        ...(manifest.signature ? { signature: manifest.signature } : {}),
      })
    }

    if (!releases.some(item => item.componentId === 'client-core')) {
      throw new HttpError(409, `no compatible ${targetPlatform} client-core artifact found in product ${productVersion}`)
    }

    const body: RemoteRuntimeManifestResponse = {
      productVersion: product.version,
      targetPlatform,
      ...(runtime ? { runtime } : {}),
      releases,
    }
    requestTelemetry.observe.event('control.remote-runtime-manifest.read', {
      'target.nodeId': node.id,
      productVersion: product.version,
      targetPlatform,
      releases: releases.length,
      hasRuntime: Boolean(runtime),
    })
    return json(response, 200, body)
  }
}
