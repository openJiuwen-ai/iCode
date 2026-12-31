// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import type { AdminActor } from '../../../../console/contracts/identity.js'
import type { ArtifactDelivery } from '../../contracts/artifact-delivery.js'
import type { NpmArtifactRegistry } from '../npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog } from '../npm-release-catalog.js'
import { verifyArchiveUrl } from '../artifact-archive.js'
import { json, jsonBody } from '../../../../framework/shared/http/http.js'
import { HttpError, object, string } from '../../../../framework/shared/http/request-contract.js'
import { selectProductRelease } from '../product-release.js'

interface PublicationRoutesCapabilities {
  withStore<T>(work: () => Promise<T>): Promise<T>
  sessionForAdmin(request: IncomingMessage): AdminActor
  privatePluginDownloads?: boolean
  npmRegistry?: NpmArtifactRegistry
  deploymentEnvironment: 'prod' | 'test'
  archiveSigningKey?: string
  artifacts: Pick<ArtifactDelivery, 'npmDownload'>
  catalogCommitted(): void
  activateServerProduct?(release: import('../../contracts/product-release.js').ProductRelease, deploymentId: string): Promise<void>
}

function artifactRange(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value)
  if (!match || !size || !match[1] && !match[2]) return
  const first = match[1] ? Number(match[1]) : undefined, last = match[2] ? Number(match[2]) : undefined
  if (first !== undefined && !Number.isSafeInteger(first) || last !== undefined && !Number.isSafeInteger(last)) return
  if (first === undefined) return last! > 0 ? { start: Math.max(0, size - last!), end: size - 1 } : undefined
  if (first >= size || last !== undefined && last < first) return
  return { start: first, end: Math.min(last ?? size - 1, size - 1) }
}

export function createPublicationRoutes(capabilities: PublicationRoutesCapabilities) {
  const { withStore, sessionForAdmin, deploymentEnvironment } = capabilities
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (url.pathname === '/api/releases/products/activate' && request.method === 'POST') {
      await withStore(async () => sessionForAdmin(request))
      if (!capabilities.npmRegistry || !capabilities.activateServerProduct) throw new HttpError(503, 'server product activation is unavailable')
      const input = object(await jsonBody(request, 1024)), version = string(input.version, 'product version', 128), deploymentId = string(input.deploymentId, 'deployment id', 64)
      if (Object.keys(input).sort().join() !== 'deploymentId,version' || !/^[a-f0-9]{64}$/.test(deploymentId)) throw new HttpError(400, 'invalid server product activation')
      const captured = await fetchNpmReleaseCatalog(capabilities.npmRegistry, undefined, { includeCurrent: false, productVersions: [{ role: 'server', version }] })
      const release = captured && selectProductRelease(captured.catalog, 'server', version)
      if (!release) throw new HttpError(404, 'published server product is unavailable')
      await capabilities.activateServerProduct(release, deploymentId)
      return json(response, 200, { version, releaseId: release.id, deploymentId })
    }
    if (url.pathname === '/api/releases/products' && request.method === 'GET') {
      await withStore(async () => sessionForAdmin(request))
      if (!capabilities.npmRegistry) throw new HttpError(503, 'npm publication catalog is not configured')
      if (request.method === 'GET') {
        const role = url.searchParams.get('role'), version = url.searchParams.get('version') ?? undefined
        if (role && !['client', 'server'].includes(role)) throw new HttpError(400, 'invalid product role')
        const captured = await fetchNpmReleaseCatalog(capabilities.npmRegistry, undefined, version && role ? { includeCurrent: false, productVersions: [{ role: role as 'client' | 'server', version }] } : {})
        return json(response, 200, { products: captured ? (role ? [selectProductRelease(captured.catalog, role as 'client' | 'server', version)].filter(Boolean)
          : Object.values(captured.catalog.combinations).filter(item => item.product)) : [] })
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/releases/withdraw') {
      await withStore(async () => sessionForAdmin(request))
      if (!capabilities.npmRegistry) throw new HttpError(503, 'npm publication catalog is not configured')
      const input = object(await jsonBody<unknown>(request, 65_536))
      const reason = string(input.reason, 'withdrawal reason', 4096), revision = string(input.catalogRevision, 'catalog revision', 64)
      if (!Array.isArray(input.targets) || !input.targets.length || input.targets.length > 128) throw new HttpError(400, 'withdrawal targets are required')
      const targets = input.targets.map(raw => { const value = object(raw); return { componentId: string(value.componentId, 'component id', 128), version: string(value.version, 'component version', 128) } })
      const previous = await fetchNpmReleaseCatalog(capabilities.npmRegistry, undefined, { releases: targets })
      if (!previous || previous.catalog.revision !== revision) throw new HttpError(409, 'publication catalog changed; refresh the withdrawal selection')
      const catalog = structuredClone(previous.catalog)
      catalog.withdrawn ??= []
      for (const target of targets) {
        if (!catalog.releases[target.componentId]?.[target.version]) throw new HttpError(404, 'withdrawal release not found')
        if (!catalog.withdrawn.some(item => item.channel === deploymentEnvironment && item.componentId === target.componentId && item.version === target.version))
          catalog.withdrawn.push({ ...target, channel: deploymentEnvironment, reason, at: new Date().toISOString() })
      }
      let committed
      try { committed = await commitNpmReleaseCatalog(capabilities.npmRegistry, { previous, catalog }) }
      catch (error) { throw new HttpError(409, error instanceof Error ? error.message : String(error)) }
      capabilities.catalogCommitted()
      return json(response, 200, { catalogRevision: committed.catalog.revision, withdrawn: committed.catalog.withdrawn })
    }
    const artifact = url.pathname.match(/^\/(client-artifacts|artifacts)\/sha256\/([a-f0-9]{64})$/)
    if (request.method === 'GET' && artifact && (capabilities.npmRegistry || capabilities.privatePluginDownloads && artifact[1] === 'artifacts')) {
      if (artifact[1] === 'artifacts' && (!capabilities.archiveSigningKey || !verifyArchiveUrl(url, capabilities.archiveSigningKey))) throw new HttpError(403, 'invalid or expired artifact download capability')
      const exported = await capabilities.artifacts.npmDownload(artifact[2], artifact[1] === 'client-artifacts')
      if (exported.digest !== artifact[2]) throw new Error('artifact export identity differs from download request')
      const file = await open(exported.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (!info.isFile() || !Number.isSafeInteger(info.size) || info.size < 0) throw new Error('artifact export is not a regular file with a valid size')
        const etag = `"${artifact[2]}"`
        const headers = { 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes', etag }
        const requested = request.headers.range
        const useRange = requested !== undefined && (request.headers['if-range'] === undefined || request.headers['if-range'] === etag)
        const range = useRange ? artifactRange(requested, info.size) : undefined
        if (useRange && !range) {
          response.writeHead(416, { ...headers, 'content-range': `bytes */${info.size}`, 'content-length': 0 })
          response.end(); return
        }
        response.writeHead(range ? 206 : 200, { ...headers, 'content-length': range ? range.end - range.start + 1 : info.size,
          ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${info.size}` } : {}) })
        await pipeline(file.createReadStream({ autoClose: false, ...(range ?? {}) }), response)
      } finally { await file.close() }
      return
    }
  }
}
