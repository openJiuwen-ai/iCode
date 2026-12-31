// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import type { Server } from 'node:http'
import { errorMonitor, type EventEmitter } from 'node:events'
import { runServer } from 'verdaccio'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { fetchNpmReleaseCatalog, type NpmCatalogRevision } from '../../../../../engineering/release/src/npm-release-catalog.js'
import type { NpmArtifactRegistry } from '../../../../../engineering/release/src/npm-artifacts.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { checkedCatalogCommitPointer } from '../../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'

const directories = ['registry-storage']
const artifactFiles = [...clientPlatformIds.map(id => `dist/components/${id}/artifact.json`), 'dist/platform/bom.json']
export interface ClientUpdatePublicationIdentity { registry: string; catalogRevision: string; catalogVersion: string }
const requireFixture: (condition: unknown, message: string) => asserts condition = (condition, message) => {
  if (!condition) throw new Error(message)
}
const requireEqual = (actual: unknown, expected: unknown, message: string) => {
  requireFixture(isDeepStrictEqual(actual, expected), message)
}
const checkedIdentity = (value: ClientUpdatePublicationIdentity) => {
  const address = new URL(value.registry)
  requireFixture(address.protocol === 'http:' && address.hostname === '127.0.0.1' && address.pathname === '/' && Number(address.port) > 1024
    && !address.username && !address.password && !address.search && !address.hash, 'publication fixture requires its explicit isolated loopback registry')
  requireFixture(/^[a-f0-9]{64}$/.test(value.catalogRevision) && value.catalogVersion === `0.0.0-c${value.catalogRevision}`, 'publication fixture requires a frozen batches-v1 catalog identity')
  return { registry: address.href, catalogRevision: value.catalogRevision, catalogVersion: value.catalogVersion }
}
async function inputs() {
  return Object.fromEntries(await Promise.all(artifactFiles.map(async file => [file, sha256(await readFile(file))])))
}
async function files(root: string) {
  const result: Record<string, string> = {}
  let bytes = 0
  for (const directory of directories) {
    requireFixture((await lstat(join(root, directory))).isDirectory(), `missing publication directory: ${directory}`)
    for (const relative of (await readdir(join(root, directory), { recursive: true })).sort()) {
      const path = `${directory}/${relative.replaceAll('\\', '/')}`
      const info = await lstat(join(root, path))
      requireFixture(!info.isSymbolicLink(), 'publication fixture cannot contain links')
      if (info.isDirectory()) continue
      requireFixture(info.isFile(), `invalid publication file: ${path}`)
      bytes += info.size
      requireFixture(bytes <= 512 * 1024 * 1024 && Object.keys(result).length < 2000, 'publication fixture exceeds its budget')
      result[path] = sha256(await readFile(join(root, path)))
    }
  }
  return result
}
export async function verifyStoredPublication(storage: string, identity: ClientUpdatePublicationIdentity) {
  const bytes = await readFile(join(storage, '.teams-publication/head.json'))
  requireFixture(bytes.length <= 16 * 1024, 'publication catalog pointer exceeds its budget')
  const pointer = checkedCatalogCommitPointer(JSON.parse(bytes.toString('utf8')))
  requireEqual(pointer.id, identity.catalogRevision, 'publication storage has a different committed catalog head')
  requireEqual(pointer.reference.version, identity.catalogVersion, 'publication storage has a different committed catalog version')
  requireEqual(pointer.reference.registry, identity.registry, 'publication storage has a different registry origin')
}

export function verifyPublicationCatalog(catalog: NpmCatalogRevision | undefined, identity: ClientUpdatePublicationIdentity): asserts catalog is NpmCatalogRevision {
  requireFixture(catalog?.bounded, 'publication acceptance requires the production batches-v1 catalog reader')
  requireEqual(catalog.catalog.revision, identity.catalogRevision, 'publication catalog revision differs from its receipt')
  requireEqual(catalog.reference, catalog.bounded.pointer.reference, 'publication catalog reference differs from its bounded head')
  requireEqual(catalog.bounded.pointer.id, identity.catalogRevision, 'publication bounded head differs from its receipt')
  requireEqual(catalog.reference.version, identity.catalogVersion, 'publication catalog version differs from its receipt')
  requireEqual(catalog.reference.registry, identity.registry, 'publication catalog registry differs from its receipt')
}

export async function fetchClientUpdateRelease(config: NpmArtifactRegistry, identity: ClientUpdatePublicationIdentity,
  componentId: string, version: string): Promise<ReleaseManifest> {
  const selected = await fetchNpmReleaseCatalog(config, identity.catalogVersion, {
    includeCurrent: false, releases: [{ componentId, version }],
  })
  verifyPublicationCatalog(selected, identity)
  const release = selected.catalog.releases[componentId]?.[version] as ReleaseManifest | undefined
  requireFixture(release?.npmArtifact, `${componentId}@${version} must have a published immutable npm reference`)
  return release
}

export async function exportClientUpdatePublication(storageRoot: string, output: string, sourceCommit: string, identity: ClientUpdatePublicationIdentity) {
  const publication = checkedIdentity(identity)
  await mkdir(output)
  await cp(storageRoot, join(output, 'registry-storage'), { recursive: true, force: false, errorOnExist: true })
  await verifyStoredPublication(join(output, 'registry-storage'), publication)
  await writeFile(join(output, 'fixture.json'), JSON.stringify({ schema: 2, sourceCommit, ...publication, inputs: await inputs(), files: await files(output) }))
}

export async function importClientUpdatePublication(input: string, root: string, sourceCommit: string): Promise<ClientUpdatePublicationIdentity> {
  requireFixture((await lstat(join(input, 'fixture.json'))).size <= 1024 * 1024, 'oversized publication fixture manifest')
  const manifest = JSON.parse(await readFile(join(input, 'fixture.json'), 'utf8'))
  requireEqual(manifest.schema, 2, 'unsupported publication fixture schema')
  requireEqual(manifest.sourceCommit, sourceCommit, 'publication fixture belongs to a different source commit')
  requireEqual(manifest.inputs, await inputs(), 'publication fixture belongs to different component artifacts')
  requireEqual(manifest.files, await files(input), 'published fixture bytes differ from their transport proof')
  const identity = checkedIdentity(manifest)
  await verifyStoredPublication(join(input, 'registry-storage'), identity)
  await mkdir(root)
  for (const directory of directories) await cp(join(input, directory), join(root, directory), { recursive: true, force: false, errorOnExist: true })
  return identity
}

export async function startClientUpdateRegistry(storage: string, registry: string, options: { publish: boolean; plugins?: string; githubJwksUrl?: string;
  diagnostic?: (entry: Record<string, string | number | boolean | undefined>) => void }) {
  const url = new URL(registry)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/') throw new Error('isolated registry must use its frozen loopback origin')
  if (process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true'
      && (process.env.RUNNER_ENVIRONMENT === 'self-hosted' || process.env.ICODE_RUNNER_ENVIRONMENT)) {
    if (url.port !== '18749' || !process.env.ICODE_CI_RESOURCE_RECEIPT) throw new Error('Self-hosted Registry requires its explicit host-local resource claim')
    await promisify(execFile)('python3', [resolve('engineering/ci/self-hosted/linux-resource.py'), 'verify',
      '--resource', 'client-update-registry', '--receipt', process.env.ICODE_CI_RESOURCE_RECEIPT])
  }
  const server: Server = await runServer({ self_path: join(storage, '../registry.yaml'), storage, auth: {}, uplinks: {}, web: { enable: false }, teams_trusted_github_ids: ['990000001', '990000002'], teams_promotion_github_ids: ['990000002'],
    server: { keepAliveTimeout: 300 },
    store: { 'teams-local-storage': {} },
    ...(options.githubJwksUrl ? { teams_github_jwks_url: options.githubJwksUrl } : {}),
    packages: { '@icode-teams/*': { access: '$all', publish: options.publish ? '$all' : '$authenticated', unpublish: [] } },
    plugins: options.plugins ?? resolve('engineering/release/registry/plugins'), middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } },
    max_body_size: '512mb', log: { type: 'stdout', format: 'json', level: 'error' } })
  if (options.diagnostic) {
    const record = options.diagnostic
    let connections = 0, requests = 0
    const sockets = new WeakMap<object, number>()
    server.on('connection', socket => {
      const connection = ++connections
      sockets.set(socket, connection)
      ;(socket as EventEmitter).on(errorMonitor, (error: NodeJS.ErrnoException) => record({ event: 'registry.socket.error', connection, code: error.code }))
      socket.once('close', hadError => record({ event: 'registry.socket.closed', connection, hadError, bytesRead: socket.bytesRead, bytesWritten: socket.bytesWritten }))
    })
    ;(server as EventEmitter).on(errorMonitor, (error: NodeJS.ErrnoException) => record({ event: 'registry.error', code: error.code }))
    server.once('close', () => record({ event: 'registry.closed' }))
    server.on('request', (request, response) => {
      const id = ++requests, connection = sockets.get(request.socket)
      const started = performance.now()
      record({ event: 'registry.request', id, connection, method: request.method, path: request.url?.split('?')[0], contentLength: request.headers['content-length'] })
      response.once('finish', () => record({ event: 'registry.response', id, connection, status: response.statusCode,
        complete: request.complete, elapsedMs: Math.round(performance.now() - started) }))
      response.once('close', () => record({ event: 'registry.response.closed', id, connection, status: response.statusCode,
        headersSent: response.headersSent, complete: request.complete, finished: response.writableFinished, elapsedMs: Math.round(performance.now() - started) }))
    })
  }
  await new Promise<void>((ready, reject) => { server.once('error', reject); server.listen(Number(url.port), '127.0.0.1', ready) })
  options.diagnostic?.({ event: 'registry.listening', bodyLimitBytes: 512 * 1024 * 1024,
    requestTimeout: server.requestTimeout, headersTimeout: server.headersTimeout, keepAliveTimeout: server.keepAliveTimeout })
  const close = async () => { options.diagnostic?.({ event: 'registry.stopping' }); server.closeAllConnections(); await new Promise<void>((ready, reject) => server.close(error => error ? reject(error) : ready())) }
  try {
    const response = await fetch(new URL('-/teams-publication-head', registry), { signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new Error(`acceptance registry discovery failed: HTTP ${response.status}`)
    const discovery = await response.json() as { schemaVersion?: number; storage?: string; head?: unknown }
    requireFixture(discovery.schemaVersion === 1 && discovery.storage === 'batches-v1', 'acceptance registry requires the production batches-v1 storage and guard')
    if (discovery.head !== null) checkedCatalogCommitPointer(discovery.head)
  } catch (error) { await close(); throw error }
  let downloads = 0
  server.on('request', request => { if (request.method === 'GET' && request.url?.includes('.tgz')) downloads++ })
  return { requests: () => downloads, close }
}
