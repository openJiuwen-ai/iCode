// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { createWriteStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Readable, PassThrough } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'
import { dirname, join } from 'node:path'
import { publish } from 'libnpmpublish'
import fetchArtifact from 'make-fetch-happen'
import { create, extract, Parser } from 'tar'
import { valid } from 'semver'
import type { ComponentDependency } from '../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseSource } from '../contracts/releases.js'
import { checkedCatalogDependencyDeclarations, checkedDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { releaseHost } from '../contracts/release-dependencies.js'
import { forEachReleaseItem } from './bounded-work.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { checkPluginReleaseDependencies } from '../contracts/plugin-release-validation.js'
import { execFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import { productionPackageUrl } from './production-archive.js'

export type NpmArtifactMetadata = ({
  kind: 'component'; componentId: string; version: string; hostApi: string; dependencies: ComponentDependency[]
} | {
  kind: 'installation'; componentId: string; version: string; platform: string; filename: string
}) & { publication?: { source: ReleaseSource; metadataSha256: string } }

import type { NpmArtifactRef, FrozenNpmLock } from '../contracts/artifacts.js'
import { checkedNpmArtifactIdentity, checkedNpmArtifactRef, checkedNpmRegistry } from './npm-artifact-ref.js'
export { checkedNpmArtifactRef, checkedNpmRegistry } from './npm-artifact-ref.js'
export type { NpmArtifactRef, FrozenNpmLock } from '../contracts/artifacts.js'

export interface NpmArtifactRegistry {
  registry: string
  cache: string
  token?: string
  noProxy?: string
  githubOidcToken?: () => Promise<string>
  observe: ObserveService
  productionArchive?: string
}

interface PayloadFile { path: string; sha256: string; mode: number }
interface ArtifactManifest {
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional: true }>
  bin?: Record<string, string>
  name: string
  version: string
  teamsArtifact: { schemaVersion: 1; releaseFormat?: 2; metadata: NpmArtifactMetadata; files: PayloadFile[] }
}

const digest = (bytes: Buffer, algorithm: 'sha256' | 'sha512' = 'sha256') => createHash(algorithm).update(bytes).digest(algorithm === 'sha512' ? 'base64' : 'hex')
const componentPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const artifactBin = (metadata: NpmArtifactMetadata) => metadata.kind === 'component' && metadata.hostApi === 'operator-cli-v1'
  ? { 'icode-teams-control': 'payload/icode-teams-control.js' } : undefined
const safePath = (path: string) => path.length > 0 && !path.includes('\\') && !path.includes('\0') && path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && !part.includes(':'))

export function npmArtifactName(metadata: Pick<NpmArtifactMetadata, 'kind' | 'componentId'>): string {
  if (typeof metadata.componentId !== 'string' || !componentPattern.test(metadata.componentId) || !['component', 'installation'].includes(metadata.kind)) throw new Error('invalid npm artifact identity')
  return `@icode-teams/${metadata.kind}-${metadata.componentId}`
}

export function checkedPluginMarketRegistry(value: string): string {
  const url = new URL(checkedNpmRegistry(value))
  if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('plugin market registry must use HTTPS (plain HTTP is only valid on loopback)')
  return url.href
}

function checkedMetadata(value: NpmArtifactMetadata, options: { allowUnknownDependencyFields?: boolean } = {}): NpmArtifactMetadata {
  if (!value || typeof value !== 'object') throw new Error('invalid npm artifact metadata')
  npmArtifactName(value)
  if (typeof value.version !== 'string' || !value.version || valid(value.version) !== value.version || value.version.includes('+')) throw new Error('npm artifact requires an exact release version')
  const publication = value.publication
  if (publication !== undefined && (!publication || typeof publication !== 'object' || typeof publication.source?.ref !== 'string' || !publication.source.ref
    || !/^[a-f0-9]{40}$/.test(publication.source?.commit) || !/^[a-f0-9]{64}$/.test(publication.metadataSha256))) throw new Error('invalid candidate publication provenance')
  if (publication && (publication.source.buildNumber !== undefined && !/^[1-9]\d*$/.test(publication.source.buildNumber)
    || publication.source.workflowUrl !== undefined && !/^https?:\/\/[^\s]+$/.test(publication.source.workflowUrl))) throw new Error('invalid candidate publication source identity')
  const provenance = publication ? { publication: { source: { ref: publication.source.ref, commit: publication.source.commit,
    ...(publication.source.buildNumber ? { buildNumber: publication.source.buildNumber } : {}),
    ...(publication.source.workflowUrl ? { workflowUrl: publication.source.workflowUrl } : {}) }, metadataSha256: publication.metadataSha256 } } : {}
  if (value.kind === 'component') {
    if (typeof value.hostApi !== 'string' || !value.hostApi.trim()) throw new Error('component host API is required')
    const validateDependencies = options.allowUnknownDependencyFields ? checkedCatalogDependencyDeclarations : checkedDependencyDeclarations
    return { ...provenance, kind: value.kind, componentId: value.componentId, version: value.version, hostApi: value.hostApi,
      dependencies: validateDependencies(value.dependencies, value.componentId) }
  }
  if (typeof value.platform !== 'string' || !componentPattern.test(value.platform) || typeof value.filename !== 'string' || !safePath(value.filename) || value.filename.includes('/')) throw new Error('invalid installation payload metadata')
  return { ...provenance, kind: value.kind, componentId: value.componentId, version: value.version, platform: value.platform, filename: value.filename }
}

function options(config: NpmTransport) {
  const registry = checkedNpmRegistry(config.registry)
  if (!config.cache) throw new Error('npm artifact cache directory is required')
  const url = new URL(registry)
  return { registry, cache: config.cache, ...(config.noProxy ? { noProxy: config.noProxy } : {}), ...(config.token ? { [`//${url.host}${url.pathname}:_authToken`]: config.token } : {}),
    fetchRetries: 0, fetchTimeout: 60_000, ignoreScripts: true, replaceRegistryHost: 'never', preferOnline: true,
    redirect: 'error' as const }
}

type NpmTransport = Pick<NpmArtifactRegistry, 'registry' | 'cache' | 'token' | 'noProxy' | 'productionArchive'>

async function requestNpmArtifact(config: NpmTransport, url: string, integrity?: string) {
  const opts = options(config)
  const abort = new AbortController()
  const request: fetchArtifact.FetchOptions & { algorithms?: string[]; signal: AbortSignal } = {
    cachePath: opts.cache, cache: 'no-cache', retry: { retries: 0 }, redirect: opts.redirect, timeout: opts.fetchTimeout,
    noProxy: config.noProxy, strictSSL: true, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(opts.fetchTimeout)]),
    ...(integrity ? { integrity, algorithms: ['sha512'], compress: false } : {}),
    headers: {
      ...(integrity ? { 'accept-encoding': 'identity' } : { accept: 'application/json' }),
      ...(config.token && !(integrity && config.productionArchive) ? { authorization: `Bearer ${config.token}` } : {}),
    },
  }
  let response
  try {
    response = await fetchArtifact(url, request)
    if (response.status !== 200) throw Object.assign(new Error(`npm registry request failed (${response.status})`), { code: `E${response.status}`, statusCode: response.status })
    if (response.headers.get('x-local-cache-status') === 'stale') throw new Error('npm registry returned a stale cache entry')
  } catch (error) {
    abort.abort(error)
    const body = response?.body as Readable | undefined
    body?.destroy()
    throw error
  }
  return response
}

export async function readNpmArtifactReference(config: NpmTransport, name: string, version: string): Promise<NpmArtifactRef> {
  const registry = checkedNpmRegistry(config.registry)
  checkedNpmArtifactIdentity(name, version)
  const url = new URL(name.replace('/', '%2f'), registry)
  const response = await requestNpmArtifact(config, url.href)
  const document = await response.json() as { name?: string; versions?: Record<string, { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } }> }
  if (document?.name !== name || !document.versions || typeof document.versions !== 'object' || Array.isArray(document.versions)) throw new Error('invalid npm package metadata')
  if (!Object.hasOwn(document.versions, version)) throw Object.assign(new Error(`npm version not found: ${name}@${version}`), { code: 'ETARGET' })
  const manifest = document.versions[version]
  if (manifest?.name !== name || manifest.version !== version) throw new Error('downloaded npm artifact identity mismatch')
  const reference = { registry, name, version, integrity: manifest.dist?.integrity ?? '', tarball: manifest.dist?.tarball ?? '' }
  checkedNpmArtifactRef(reference, registry)
  return reference
}

export async function downloadNpmTarball(config: NpmTransport, reference: NpmArtifactRef, file: string): Promise<void> {
  checkedNpmArtifactRef(reference, checkedNpmRegistry(config.registry))
  const url = config.productionArchive ? productionPackageUrl(config.productionArchive, reference) : reference.tarball
  const response = await requestNpmArtifact(config, url, reference.integrity)
  await pipeline(response.body, createWriteStream(file, { flags: 'wx', mode: 0o600 }))
}

async function extractNpmTarball(file: string, cwd: string) {
  const seen = new Set<string>()
  await extract({
    file, cwd, strip: 1, strict: true, preserveOwner: false, preservePaths: false, noMtime: true, codecs: [],
    filter(raw, entry) {
      const directory = entry.type === 'Directory'
      const path = directory && raw.endsWith('/') ? raw.slice(0, -1) : raw
      if (!safePath(path) || entry.header.path?.includes('\\') || seen.has(path)
        || (directory ? entry.size !== 0 : entry.type !== 'File')) throw new Error('invalid npm artifact payload member')
      if (!(directory && (path === 'package' || path === 'package/payload')) && !(path === 'package/package.json' && !directory)
        && !path.startsWith('package/payload/')) throw new Error('unexpected file outside npm artifact payload')
      seen.add(path)
      return path !== 'package'
    },
  })
}

type InventoryEntry = { sha256: string; size: number; bytes?: Buffer }
async function inventory(root: string, prefix = '', snapshot?: Map<string, InventoryEntry>, artifactBoundary = false): Promise<PayloadFile[]> {
  const records: PayloadFile[] = []
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (!safePath(path)) throw new Error('invalid artifact payload path')
    if (artifactBoundary && path !== 'package.json' && path !== 'payload' && !path.startsWith('payload/')) throw new Error('unexpected file outside npm artifact payload')
    if (entry.isDirectory()) records.push(...await inventory(root, path, snapshot, artifactBoundary))
    else if (entry.isFile()) {
      const file = join(root, path), stat = await lstat(file)
      if (!stat.isFile()) throw new Error('artifact payload must contain regular files')
      const bytes = await readFile(file), sha256 = digest(bytes)
      snapshot?.set(path, { sha256, size: bytes.length, ...(['package.json', 'payload/release.json'].includes(path) ? { bytes } : {}) })
      records.push({ path, sha256, mode: stat.mode & 0o777 })
    } else throw new Error('artifact payload must contain only directories and regular files')
  }
  return records.sort((a, b) => a.path.localeCompare(b.path))
}

async function frozenReleaseProof(metadata: NpmArtifactMetadata, payload: string, snapshot?: Map<string, InventoryEntry>, options: { allowUnknownDependencyFields?: boolean } = {}): Promise<Pick<NpmArtifactRef, 'releaseFormat' | 'description'>> {
  const identity = `${metadata.componentId}@${metadata.version}`
  if (metadata.kind === 'installation') return { releaseFormat: 2 }
  if (!metadata.publication) throw new Error(`release format 2 requires publication provenance: ${identity}`)
  const path = join(payload, 'release.json')
  let description: Buffer
  try {
    if (snapshot) {
      const entry = snapshot.get('payload/release.json')
      if (!entry?.bytes) throw new Error(`release format 2 requires frozen release.json: ${identity}`)
      description = entry.bytes
    } else description = await readFile(path)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`release format 2 requires frozen release.json: ${identity}`, { cause: error })
    throw error
  }
  const descriptionSha256 = snapshot ? snapshot.get('payload/release.json')!.sha256 : digest(description)
  const release = JSON.parse(description.toString('utf8'))
  if (release.componentId !== metadata.componentId || release.version !== metadata.version
    || release.hostApi !== metadata.hostApi
    || descriptionSha256 !== metadata.publication.metadataSha256
    || JSON.stringify(release.source) !== JSON.stringify(metadata.publication.source)
    || typeof release.artifact !== 'string' || !safePath(release.artifact) || release.artifact.includes('/') || release.artifact === 'release.json') {
    throw new Error(`invalid frozen release description: ${identity}`)
  }
  checkPluginReleaseDependencies(metadata.dependencies, release, { allowUnknownFields: options.allowUnknownDependencyFields })
  const content = snapshot ? snapshot.get(`payload/${release.artifact}`) : undefined
  const bytes = snapshot ? undefined : await readFile(join(payload, release.artifact))
  if ((snapshot ? content?.size : bytes!.length) !== release.size || (snapshot ? content?.sha256 : digest(bytes!)) !== release.sha256) throw new Error(`frozen release content digest mismatch: ${identity}`)
  return { releaseFormat: 2, description: { sha256: descriptionSha256, size: description.length } }
}

type PublicationContract = { schemaVersion?: unknown; samePackageWrite?: unknown; storageOwners?: unknown; catalogCommit?: unknown; releaseFormat?: unknown; environmentAdmission?: unknown; catalogStorage?: unknown; deploymentMaterials?: unknown; installationPlans?: unknown; catalogDiscovery?: unknown }
const verifiedContracts = new WeakMap<NpmArtifactRegistry, Map<string, Promise<PublicationContract>>>()

async function readPublicationContract(config: NpmArtifactRegistry, registry: string): Promise<PublicationContract> {
  let byRegistry = verifiedContracts.get(config)
  if (!byRegistry) { byRegistry = new Map(); verifiedContracts.set(config, byRegistry) }
  let pending = byRegistry.get(registry)
  if (!pending) {
    pending = (async () => {
      const response = await fetch(new URL('-/teams-publication-contract', registry), { redirect: 'error', signal: AbortSignal.timeout(30_000) })
      if (!response.ok) throw new Error(`npm registry lacks the required exclusive publication contract (${response.status})`)
      const contract = await response.json() as PublicationContract
      if (contract?.schemaVersion !== 1 || contract.samePackageWrite !== 'exclusive' || contract.storageOwners !== 1 || contract.catalogCommit !== 'compare-and-set' || contract.releaseFormat !== 2) throw new Error('npm registry lacks the required exclusive publication contract')
      return contract
    })()
    byRegistry.set(registry, pending)
    pending.catch(() => { if (byRegistry?.get(registry) === pending) byRegistry.delete(registry) })
  }
  return pending
}

export async function publishNpmArtifact(config: NpmArtifactRegistry, input: { metadata: NpmArtifactMetadata; source: string; tag?: string; catalogStorage?: 'batches-v1' }): Promise<NpmArtifactRef> {
  return config.observe.run('artifact.npm.publish', {}, async operation => {
    const metadata = checkedMetadata(input.metadata), name = npmArtifactName(metadata), opts = options(config)
    const contract = await readPublicationContract(config, opts.registry)
    if (name === '@icode-teams/installation-publication-catalog-v2') throw new Error('legacy catalog is read-only; use the batches-v1 writer')
    if (name.startsWith('@icode-teams/installation-publication-installation-') && contract.installationPlans !== 'trusted-publication-v1') throw new Error('registry requires the installation plan authorization guard upgrade')
    if (name === '@icode-teams/installation-server-deployment' && contract.deploymentMaterials !== 'trusted-publication-v1') throw new Error('registry requires the deployment materials authorization guard upgrade')
    if (input.catalogStorage === 'batches-v1' && contract.catalogDiscovery !== 'batches-v1') throw new Error('registry requires the bounded catalog guard upgrade')
    const scratch = await mkdtemp(join(tmpdir(), 'teams-npm-publish-'))
    try {
      const packageRoot = join(scratch, 'package'), payload = join(packageRoot, 'payload')
      await mkdir(payload, { recursive: true })
      if (metadata.kind === 'installation') {
        if (!(await lstat(input.source)).isFile()) throw new Error('installation payload must be a regular archive file')
        await copyFile(input.source, join(payload, metadata.filename))
        await chmod(join(payload, metadata.filename), (await lstat(input.source)).mode & 0o777)
      } else {
        if (!(await lstat(input.source)).isDirectory()) throw new Error('component payload must be a directory')
        for (const file of await inventory(input.source)) {
          const destination = join(payload, file.path)
          await mkdir(dirname(destination), { recursive: true })
          await copyFile(join(input.source, file.path), destination)
          await chmod(destination, file.mode)
        }
      }
      const files = await inventory(payload)
      const releaseProof = await frozenReleaseProof(metadata, payload)
      if (!files.length) throw new Error('artifact payload cannot be empty')
      const peerDependencies = metadata.kind === 'component' ? Object.fromEntries(metadata.dependencies
        .filter(dependency => !dependency.host || dependency.host === releaseHost(metadata.hostApi))
        .map(dependency => [npmArtifactName({ kind: 'component', componentId: dependency.componentId }), dependency.range])) : {}
      const peerDependenciesMeta = metadata.kind === 'component' ? Object.fromEntries(metadata.dependencies
        .filter(dependency => dependency.optional && (!dependency.host || dependency.host === releaseHost(metadata.hostApi)))
        .map(dependency => [npmArtifactName({ kind: 'component', componentId: dependency.componentId }), { optional: true as const }])) : {}
      const bin = artifactBin(metadata)
      const manifest: ArtifactManifest = { name, version: metadata.version, ...(Object.keys(peerDependencies).length ? { peerDependencies } : {}), ...(Object.keys(peerDependenciesMeta).length ? { peerDependenciesMeta } : {}), ...(bin ? { bin } : {}), teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata, files } }
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify(manifest))
      const packed = join(scratch, 'package.tgz')
      const alreadyCompressed = metadata.kind === 'installation' && /\.(?:tgz|tar\.gz|gz|zip|xz|zst)$/i.test(metadata.filename)
      await create({ cwd: scratch, file: packed, gzip: alreadyCompressed ? { level: 1 } : true, portable: true }, ['package'])
      const bytes = await readFile(packed), integrity = `sha512-${digest(bytes, 'sha512')}`
      if (input.tag !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(input.tag)) throw new Error('invalid publication tag')
      const githubOidcToken = config.githubOidcToken ? await config.githubOidcToken() : undefined
      await publish(manifest, bytes, { ...opts, access: 'public', defaultTag: input.tag ?? 'candidate', headers: {
        ...(githubOidcToken ? { 'x-teams-github-oidc': githubOidcToken } : {}),
      } })
      const published = await readNpmArtifactReference(config, name, metadata.version)
      const reference: NpmArtifactRef = { ...published, ...releaseProof }
      checkedNpmArtifactRef(reference, opts.registry)
      if (published.integrity !== integrity) throw new Error('registry returned different published artifact identity or integrity')
      operation.event('artifact.npm.published', { package: name, version: metadata.version, integrity, files: files.length })
      return reference
    } finally { await rm(scratch, { recursive: true, force: true }) }
  })
}

export async function resumeNpmCandidate(config: NpmArtifactRegistry, input: { metadata: NpmArtifactMetadata; source: string }): Promise<NpmArtifactRef> {
  const metadata = checkedMetadata(input.metadata)
  if (!metadata.publication) throw new Error('candidate recovery requires source and publication metadata provenance')
  const name = npmArtifactName(metadata)
  let reference: NpmArtifactRef
  try { reference = await readNpmArtifactReference(config, name, metadata.version) }
  catch (error) {
    if (!['E404', 'ETARGET'].includes((error as { code?: string }).code ?? '')) throw error
    return publishNpmArtifact(config, input)
  }
  const existing = await fetchNpmArtifact(config, reference, config.cache)
  try {
    if (JSON.stringify(existing.metadata) !== JSON.stringify(metadata)) throw new Error('candidate recovery rejected: publication source or declarations differ')
    const expected = metadata.kind === 'component' ? await inventory(input.source) : [{ path: metadata.filename, sha256: digest(await readFile(input.source)), mode: (await lstat(input.source)).mode & 0o777 }]
    const actual = await inventory(existing.payload)
    const peers = metadata.kind === 'component' ? Object.fromEntries(metadata.dependencies
      .filter(dependency => !dependency.host || dependency.host === releaseHost(metadata.hostApi))
      .map(dependency => [npmArtifactName({ kind: 'component', componentId: dependency.componentId }), dependency.range])) : {}
    const peerDependenciesMeta = metadata.kind === 'component' ? Object.fromEntries(metadata.dependencies
      .filter(dependency => dependency.optional && (!dependency.host || dependency.host === releaseHost(metadata.hostApi)))
      .map(dependency => [npmArtifactName({ kind: 'component', componentId: dependency.componentId }), { optional: true as const }])) : {}
    const bin = artifactBin(metadata)
    const expectedManifest: ArtifactManifest = { name, version: metadata.version, ...(Object.keys(peers).length ? { peerDependencies: peers } : {}), ...(Object.keys(peerDependenciesMeta).length ? { peerDependenciesMeta } : {}), ...(bin ? { bin } : {}),
      teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata, files: expected } }
    const actualManifest = JSON.parse(await readFile(join(existing.directory, 'package.json'), 'utf8'))
    if (!isDeepStrictEqual(actualManifest, expectedManifest)) throw new Error('candidate recovery rejected: package metadata differs')
    Object.assign(reference, await frozenReleaseProof(metadata, existing.payload))
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('candidate recovery rejected: payload bytes, inventory or modes differ')
    for (const file of expected) {
      const source = metadata.kind === 'component' ? join(input.source, file.path) : input.source
      if ((await lstat(source)).size !== (await lstat(join(existing.payload, file.path))).size) throw new Error('candidate recovery rejected: payload size differs')
    }
    return reference
  } finally { await rm(existing.directory, { recursive: true, force: true }) }
}

export { options as npmRegistryOptions, checkedNpmArtifactRef as checkNpmArtifactRef }

function checkedArtifactManifest(manifest: ArtifactManifest, reference: NpmArtifactRef) {
  if (!manifest || manifest.name !== reference.name || manifest.version !== reference.version || manifest.teamsArtifact?.schemaVersion !== 1) throw new Error('downloaded npm artifact identity mismatch')
  const metadata = checkedMetadata(manifest.teamsArtifact.metadata, { allowUnknownDependencyFields: true })
  if (npmArtifactName(metadata) !== reference.name || metadata.version !== reference.version) throw new Error('downloaded component metadata identity mismatch')
  const expected = manifest.teamsArtifact.files
  if (!Array.isArray(expected) || !expected.length || expected.some(file => !file || typeof file.path !== 'string' || !safePath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)
    || new Set(expected.map(file => file.path)).size !== expected.length) throw new Error('invalid npm artifact file inventory')
  if (metadata.kind === 'installation' && (expected.length !== 1 || expected[0].path !== metadata.filename)) throw new Error('installation archive does not match its metadata')
  if (reference.releaseFormat === 2 && manifest.teamsArtifact.releaseFormat !== 2) throw new Error('frozen release format differs from reference')
  return { metadata, expected }
}

export async function readNpmInstallationArtifact(config: NpmArtifactRegistry, reference: NpmArtifactRef, maximumBytes: number): Promise<{ metadata: Extract<NpmArtifactMetadata, { kind: 'installation' }>; bytes: Buffer }> {
  return config.observe.run('artifact.npm.fetch', {}, async operation => {
    const opts = options(config)
    checkedNpmArtifactRef(reference, opts.registry)
    if (!reference.name.startsWith('@icode-teams/installation-')) throw new Error('read-only artifact must be an installation')
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 8 * 1024 * 1024) throw new Error('installation read requires an explicit byte budget')
    const envelopeBytes = 64 * 1024, maximumPackedBytes = maximumBytes + envelopeBytes
    const abort = new AbortController()
    let response
    try {
      const request: fetchArtifact.FetchOptions & { algorithms: string[]; signal: AbortSignal } = {
        cache: 'no-store', retry: { retries: 0 }, redirect: 'error', timeout: opts.fetchTimeout,
        strictSSL: true, maxSockets: 24,
        noProxy: config.noProxy, integrity: reference.integrity, algorithms: ['sha512'], compress: false,
        headers: { 'accept-encoding': 'identity', ...(config.token && !config.productionArchive ? { authorization: `Bearer ${config.token}` } : {}) },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(opts.fetchTimeout)]),
      }
      response = await fetchArtifact(config.productionArchive ? productionPackageUrl(config.productionArchive, reference) : reference.tarball, request)
    } catch (error) {
      abort.abort(error)
      throw error
    }
    const source = response.body as NodeJS.ReadableStream & AsyncIterable<Buffer> & { destroy(): void }
    if (response.status !== 200) {
      const error = new Error(`npm installation download failed (${response.status})`)
      abort.abort(error)
      source.destroy()
      throw error
    }
    const files = await (async () => {
      const files = new Map<string, Buffer>(), members = new Set<string>()
      let failure: Error | undefined, entryBytes = 0, archiveEnded = false
      let currentPath: string | undefined, currentSize = 0, currentReceived = 0, currentChunks: Buffer[] = []
      const fail = (error: Error) => { failure ??= error }
      const parser = new Parser({
        strict: true,
        maxMetaEntrySize: envelopeBytes,
        onwarn: (_code, message) => fail(new Error(message)),
      })
      const drainParser = () => {
        try {
          for (let event = parser.next(); event && !failure; event = parser.next()) {
            if (event.type === 'entry') {
              const entry = event.entry
              const directory = entry.type === 'Directory'
              const path = directory && entry.path.endsWith('/') ? entry.path.slice(0, -1) : entry.path
              if (!safePath(path) || entry.header.path?.includes('\\') || members.has(path)
                || (directory ? !['package', 'package/payload'].includes(path) || entry.size !== 0
                  : entry.type !== 'File' || (path !== 'package/package.json' && !/^package\/payload\/[^/]+$/.test(path)))) {
                fail(new Error('invalid npm installation archive member'))
                entry.ignore = true
                continue
              }
              entryBytes += entry.size
              if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > (path === 'package/package.json' ? envelopeBytes : maximumBytes)
                || entryBytes > maximumPackedBytes) {
                fail(new Error('npm installation archive exceeds byte budget'))
                entry.ignore = true
                continue
              }
              members.add(path)
              if (directory) {
                entry.ignore = true
              } else {
                currentPath = path
                currentSize = entry.size
                currentReceived = 0
                currentChunks = []
              }
            } else if (event.type === 'body' && currentPath) {
              currentReceived += event.data.length
              if (currentReceived > currentSize) fail(new Error('npm installation entry size mismatch'))
              else currentChunks.push(Buffer.from(event.data))
            } else if (event.type === 'entryEnd' && currentPath) {
              if (currentReceived !== currentSize) fail(new Error('npm installation entry size mismatch'))
              else files.set(currentPath, Buffer.concat(currentChunks))
              currentPath = undefined
              currentChunks = []
            } else if (event.type === 'end') {
              archiveEnded = true
            }
          }
        } catch (error) {
          fail(error instanceof Error ? error : new Error(String(error)))
        }
      }
      let sourceClosed = false, transferError: Error | undefined, budgetError: Error | undefined
      source.on('error', (error: Error) => { transferError ??= error })
      async function* packedChunks() {
        let received = 0
        try { for await (const chunk of source) {
          received += chunk.length
          if (received > maximumPackedBytes) throw budgetError = new Error('npm installation packed archive exceeds byte budget')
          yield chunk as Buffer
        } } finally { sourceClosed = true }
      }
      const iterator = packedChunks()[Symbol.asyncIterator]()
      try {
        let prefix = Buffer.alloc(0)
        while (prefix.length < 2) {
          const next = await iterator.next()
          if (next.done) break
          prefix = Buffer.concat([prefix, next.value])
        }
        const input = Readable.from((async function* () {
          yield prefix
          for (;;) { const next = await iterator.next(); if (next.done) return; yield next.value }
        })())
        const gzip = prefix[0] === 0x1f && prefix[1] === 0x8b
        let unpackedBytes = 0, firstBlock = true, remainder: Buffer = Buffer.alloc(0)
        const consumeBlock = (block: Buffer) => {
          if (failure) return
          if (firstBlock) {
            firstBlock = false
            if (block[0] === 0x1f && block[1] === 0x8b) {
              fail(new Error('nested compression is not a tar installation archive'))
              return
            }
          }
          if (archiveEnded) {
            if (block.some(byte => byte !== 0)) fail(new Error('unexpected member after npm installation archive end'))
          } else {
            parser.push(block)
            drainParser()
          }
        }
        await pipeline(input, gzip ? createGunzip() : new PassThrough(), async decoded => {
          for await (const chunk of decoded) {
            unpackedBytes += chunk.length
            if (unpackedBytes > maximumPackedBytes) throw budgetError = new Error('npm installation unpacked archive exceeds byte budget')
            const bytes: Buffer = remainder.length ? Buffer.concat([remainder, chunk]) : chunk
            let offset = 0
            for (; offset + 512 <= bytes.length; offset += 512) consumeBlock(bytes.subarray(offset, offset + 512))
            remainder = bytes.subarray(offset)
          }
          if (remainder.length) consumeBlock(remainder)
          if (!failure) {
            parser.end()
            drainParser()
          }
        })
        if (failure) throw failure
        return files
      } catch (error) {
        const cause = budgetError ?? transferError ?? error
        if (budgetError || !sourceClosed && !transferError) abort.abort(cause)
        if (!sourceClosed) {
          try { await iterator.return?.() }
          catch (cleanup) { throw new AggregateError([cause, cleanup], (cause as Error).message, { cause }) }
        }
        throw cause
      }
    })()
    const manifestBytes = files.get('package/package.json')
    if (!manifestBytes) throw new Error('npm installation archive is missing package.json')
    const { metadata, expected } = checkedArtifactManifest(JSON.parse(manifestBytes.toString('utf8')), reference)
    if (metadata.kind !== 'installation') throw new Error('read-only artifact must be an installation')
    const bytes = files.get(`package/payload/${metadata.filename}`)
    if (files.size !== 2 || !bytes || digest(bytes) !== expected[0]!.sha256) throw new Error('npm artifact payload digest or inventory mismatch')
    operation.event('artifact.npm.prepared', { package: reference.name, version: reference.version, integrity: reference.integrity, files: 1 })
    return { metadata, bytes }
  })
}

export async function fetchNpmArtifact(config: NpmArtifactRegistry, reference: NpmArtifactRef, stagingParent: string): Promise<{ directory: string; payload: string; metadata: NpmArtifactMetadata }> {
  return config.observe.run('artifact.npm.fetch', {}, async operation => {
    const opts = options(config)
    checkedNpmArtifactRef(reference, opts.registry)
    await mkdir(stagingParent, { recursive: true })
    const directory = await mkdtemp(join(stagingParent, 'npm-artifact-'))
    try {
      const archive = join(directory, 'archive.tgz')
      await downloadNpmTarball(config, reference, archive)
      await extractNpmTarball(archive, directory)
      await rm(archive)
      const snapshot = new Map<string, InventoryEntry>()
      const allFiles = await inventory(directory, '', snapshot, true)
      const manifestBytes = snapshot.get('package.json')?.bytes
      if (!manifestBytes) throw new Error('npm artifact is missing package.json')
      const manifest = JSON.parse(manifestBytes.toString('utf8')) as ArtifactManifest
      const { metadata, expected } = checkedArtifactManifest(manifest, reference)
      const payload = join(directory, 'payload'), actual = allFiles.filter(file => file.path.startsWith('payload/'))
        .map(file => ({ ...file, path: file.path.slice('payload/'.length) }))
      const expectedFiles = new Map(expected.map(file => [file.path, file]))
      if (actual.length !== expected.length || actual.some(file => expectedFiles.get(file.path)?.sha256 !== file.sha256)) throw new Error('npm artifact payload digest or inventory mismatch')
      if (reference.releaseFormat === 2) {
        const proof = await frozenReleaseProof(metadata, payload, snapshot, { allowUnknownDependencyFields: true })
        if (!isDeepStrictEqual(reference.description, proof.description)) throw new Error('frozen release description proof mismatch')
      }
      if (allFiles.length !== actual.length + 1 || allFiles.some(file => file.path !== 'package.json' && !file.path.startsWith('payload/'))) throw new Error('unexpected file outside npm artifact payload')
      for (const file of expected) await chmod(join(payload, file.path), file.mode)
      operation.event('artifact.npm.prepared', { package: reference.name, version: reference.version, integrity: reference.integrity, files: actual.length, contentReads: snapshot.size, contentBytes: [...snapshot.values()].reduce((total, file) => total + file.size, 0) })
      return { directory, payload, metadata }
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  })
}

const pnpmVersion = '11.19.0' as const
const runFile = promisify(execFile)

export function checkedFrozenNpmLock(value: FrozenNpmLock): void {
  if (!value || value.schemaVersion !== 1 || !['core', 'service'].includes(value.host) || value.pnpmVersion !== pnpmVersion
    || !Array.isArray(value.roots) || !value.roots.length || new Set(value.roots.map(ref => ref.name)).size !== value.roots.length
    || typeof value.lockfile !== 'string' || value.lockfile.length > 16 * 1024 * 1024 || digest(Buffer.from(value.lockfile)) !== value.sha256) throw new Error('invalid frozen pnpm lock')
  const registry = checkedNpmRegistry(value.roots[0]!.registry)
  for (const reference of value.roots) checkedNpmArtifactRef(reference, registry)
}

async function withPnpmRoots<T>(config: NpmArtifactRegistry, host: 'core' | 'service', roots: NpmArtifactRef[], stagingParent: string,
  action: (directory: string, expected: Map<string, { manifest: ArtifactManifest; metadata: Extract<NpmArtifactMetadata, { kind: 'component' }> }>) => Promise<T>): Promise<T> {
  const registry = checkedNpmRegistry(config.registry)
  if (!roots.length || new Set(roots.map(ref => ref.name)).size !== roots.length) throw new Error('pnpm roots must select one exact version per component')
  await mkdir(stagingParent, { recursive: true })
  const work = await mkdtemp(join(stagingParent, 'pnpm-prepare-'))
  const expected = new Map<string, { manifest: ArtifactManifest; metadata: Extract<NpmArtifactMetadata, { kind: 'component' }> }>()
  try {
    await forEachReleaseItem(roots, async reference => {
      checkedNpmArtifactRef(reference, registry)
      const prepared = await fetchNpmArtifact(config, reference, join(work, 'verified'))
      const metadata = prepared.metadata
      if (metadata.kind !== 'component' || releaseHost(metadata.hostApi) !== host) throw new Error('pnpm root does not belong to the requested plugin host')
      const manifest = JSON.parse(await readFile(join(prepared.directory, 'package.json'), 'utf8')) as ArtifactManifest
      const peers = Object.fromEntries(metadata.dependencies.filter(dep => !dep.host || dep.host === host)
        .map(dep => [npmArtifactName({ kind: 'component', componentId: dep.componentId }), dep.range]))
      if (JSON.stringify(manifest.peerDependencies ?? {}) !== JSON.stringify(peers)) throw new Error('npm peers differ from authored same-host dependencies')
      const peerMeta = Object.fromEntries(metadata.dependencies.filter(dep => dep.optional && (!dep.host || dep.host === host))
        .map(dep => [npmArtifactName({ kind: 'component', componentId: dep.componentId }), { optional: true }]))
      if (JSON.stringify(manifest.peerDependenciesMeta ?? {}) !== JSON.stringify(peerMeta)) throw new Error('npm peer optionality differs from authored dependencies')
      expected.set(reference.name, { manifest, metadata })
    }, 8)
    const selected = new Map([...expected.values()].map(item => [item.metadata.componentId, item.metadata.version]))
    for (const { metadata } of expected.values()) for (const dependency of metadata.dependencies.filter(dep => !dep.host || dep.host === host)) {
      const version = selected.get(dependency.componentId)
      if (version === undefined && dependency.optional) continue
      if (!dependencySatisfied(version, dependency.range)) throw new Error(`pnpm host conflict: ${metadata.componentId} requires ${dependency.componentId}@${dependency.range}`)
    }
    const project = join(work, 'project')
    await mkdir(project)
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: `teams-${host}-installation`, private: true, packageManager: `pnpm@${pnpmVersion}`,
      dependencies: Object.fromEntries(roots.map(ref => [ref.name, ref.version])) }))
    await writeFile(join(project, 'pnpm-workspace.yaml'), JSON.stringify({
      minimumReleaseAge: 0,
    }))
    const origin = new URL(registry)
    await writeFile(join(project, '.npmrc'), [
      `registry=${registry}`, `@icode-teams:registry=${registry}`, 'strict-peer-dependencies=true', 'auto-install-peers=false',
      'ignore-scripts=true', 'fetch-retries=0', 'manage-package-manager-versions=false', 'package-manager-strict-version=true',
      ...(config.noProxy ? [`noproxy=${config.noProxy}`] : []),
      ...(config.token ? [`//${origin.host}${origin.pathname}:_authToken=${config.token}`] : []),
    ].join('\n') + '\n', { mode: 0o600 })
    return await action(project, expected)
  } finally { await rm(work, { recursive: true, force: true }) }
}

async function runPnpm(config: NpmArtifactRegistry, directory: string, frozen: boolean): Promise<void> {
  const executable = process.env.ICODE_PNPM_BINARY ?? 'pnpm'
  const actual = (await runFile(executable, ['--version'], { cwd: directory, timeout: 30_000 })).stdout.trim()
  if (actual !== pnpmVersion) throw new Error(`pnpm ${pnpmVersion} is required, found ${actual}`)
  try {
    await runFile(executable, ['install', '--ignore-scripts', '--store-dir', join(config.cache, 'pnpm-store'), '--cache-dir', join(config.cache, 'pnpm-cache'),
      ...(frozen ? ['--frozen-lockfile'] : ['--no-frozen-lockfile']), '--reporter=ndjson', '--loglevel=error'],
      { cwd: directory, timeout: 120_000, maxBuffer: 1024 * 1024, env: { ...process.env, CI: 'true', ...(config.noProxy ? { NO_PROXY: config.noProxy, no_proxy: config.noProxy } : {}) } })
  } catch (cause) {
    const failure = cause as { code?: unknown; signal?: unknown; killed?: unknown; stdout?: string; stderr?: string }
    const detail = typeof failure.code === 'number' ? `exit ${failure.code}` : failure.killed ? 'timed out' : 'process failed'
    const codes = new Set<string>()
    for (const line of `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`.split('\n')) {
      let record
      try { record = JSON.parse(line) } catch { continue }
      if (record?.level !== 'error') continue
      for (const code of [record.code, record.err?.code]) {
        if (typeof code === 'string' && /^ERR_PNPM_[A-Z0-9_]{1,96}$/.test(code) && codes.size < 3) codes.add(code)
      }
    }
    throw new Error(`pnpm host installation failed (${detail}${codes.size ? `; ${[...codes].join(', ')}` : ''}); staged files were not activated`)
  }
}

async function verifyPnpmRoots(directory: string, expected: Map<string, { manifest: ArtifactManifest; metadata: Extract<NpmArtifactMetadata, { kind: 'component' }> }>, host: 'core' | 'service'): Promise<void> {
  const installed = new Map<string, string>()
  await forEachReleaseItem([...expected.entries()], async ([name, trusted]) => {
    const root = join(directory, 'node_modules', name)
    const actual = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as ArtifactManifest
    if (JSON.stringify(actual) !== JSON.stringify(trusted.manifest)) throw new Error('pnpm installed metadata differs from the frozen npm artifact')
    const files = await inventory(join(root, 'payload'))
    if (files.length !== trusted.manifest.teamsArtifact.files.length
      || files.some(file => !trusted.manifest.teamsArtifact.files.some(item => item.path === file.path && item.sha256 === file.sha256))) throw new Error('pnpm installed payload differs from the frozen npm artifact')
    installed.set(trusted.metadata.componentId, actual.version)
  }, 8)
  for (const { metadata } of expected.values()) for (const dependency of metadata.dependencies.filter(dep => !dep.host || dep.host === host)) {
    const version = installed.get(dependency.componentId)
    if (version === undefined && dependency.optional) continue
    if (!dependencySatisfied(version, dependency.range)) throw new Error('pnpm installed host does not satisfy the frozen dependency ranges')
  }
}

export async function createFrozenNpmLock(config: NpmArtifactRegistry, host: 'core' | 'service', roots: NpmArtifactRef[], stagingParent: string): Promise<FrozenNpmLock> {
  return withPnpmRoots(config, host, roots, stagingParent, async (directory, expected) => {
    await runPnpm(config, directory, false)
    await verifyPnpmRoots(directory, expected, host)
    const lockfile = await readFile(join(directory, 'pnpm-lock.yaml'), 'utf8')
    const result: FrozenNpmLock = { schemaVersion: 1, host, pnpmVersion, roots, lockfile, sha256: digest(Buffer.from(lockfile)) }
    checkedFrozenNpmLock(result)
    return result
  })
}

export async function verifyFrozenNpmLock(config: NpmArtifactRegistry, lock: FrozenNpmLock, stagingParent: string): Promise<void> {
  checkedFrozenNpmLock(lock)
  await withPnpmRoots(config, lock.host, lock.roots, stagingParent, async (directory, expected) => {
    await writeFile(join(directory, 'pnpm-lock.yaml'), lock.lockfile)
    await runPnpm(config, directory, true)
    await verifyPnpmRoots(directory, expected, lock.host)
    if (await readFile(join(directory, 'pnpm-lock.yaml'), 'utf8') !== lock.lockfile) throw new Error('pnpm changed a frozen installation lock')
  })
}
