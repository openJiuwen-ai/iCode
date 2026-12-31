// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../framework/shared/plugin-contracts/observation.js'
import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createTarArchive, extractArchive } from '../../../framework/shared/archive/safe-tar.js'
import { visitTar } from '../../../framework/shared/archive/tar-reader.js'
import { publishNpmPackage } from '../../../framework/shared/http/npm-publish.js'
import { artifactRequest, boundedResponse } from '../../../framework/shared/http/artifact-request.js'
import { installationBody, registryDocument, saveTarball } from './npm-transfer.js'
import { valid } from 'semver'
import type { ComponentDependency } from '../../../framework/shared/plugin-contracts/declarations.js'
import type { ReleaseSource } from '../contracts/releases.js'
import { checkedCatalogDependencyDeclarations, checkedDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import { releaseHost } from '../contracts/release-dependencies.js'
import { checkPluginReleaseDependencies } from '../contracts/plugin-release-validation.js'
import { isDeepStrictEqual } from 'node:util'
import { productionPackageUrl } from './production-archive.js'

export type NpmArtifactMetadata = ({
  kind: 'component'; componentId: string; version: string; hostApi: string; dependencies: ComponentDependency[]
} | {
  kind: 'installation'; componentId: string; version: string; platform: string; filename: string
}) & { publication?: { source: ReleaseSource; metadataSha256: string } }

import type { NpmArtifactRef } from '../contracts/artifacts.js'
import { checkedNpmArtifactIdentity, checkedNpmArtifactRef, checkedNpmRegistry } from './npm-artifact-ref.js'
export { checkedNpmArtifactRef, checkedNpmRegistry } from './npm-artifact-ref.js'
export type { NpmArtifactRef } from '../contracts/artifacts.js'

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

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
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
  return { registry, cache: config.cache, noProxy: config.noProxy, token: config.token }
}

type NpmTransport = Pick<NpmArtifactRegistry, 'registry' | 'cache' | 'token' | 'noProxy' | 'productionArchive'>

function archiveRequest(config: NpmTransport, reference: NpmArtifactRef) {
  const opts = options(config)
  checkedNpmArtifactRef(reference, opts.registry)
  if (config.productionArchive) {
    return { transport: { ...opts, token: undefined }, url: new URL(productionPackageUrl(config.productionArchive, reference)) }
  }
  return { transport: opts, url: new URL(reference.tarball) }
}

export async function readNpmArtifactReference(config: NpmTransport, name: string, version: string): Promise<NpmArtifactRef> {
  const registry = checkedNpmRegistry(config.registry)
  checkedNpmArtifactIdentity(name, version)
  const url = new URL(name.replace('/', '%2f'), registry)
  const document = await registryDocument(options(config), url) as { name?: string; versions?: Record<string, { name?: string; version?: string; dist?: { integrity?: string; tarball?: string } }> }
  if (document?.name !== name || !document.versions || typeof document.versions !== 'object' || Array.isArray(document.versions)) throw new Error('invalid npm package metadata')
  if (!Object.hasOwn(document.versions, version)) throw Object.assign(new Error(`npm version not found: ${name}@${version}`), { code: 'ETARGET' })
  const manifest = document.versions[version]
  if (manifest?.name !== name || manifest.version !== version) throw new Error('downloaded npm artifact identity mismatch')
  const reference = { registry, name, version, integrity: manifest.dist?.integrity ?? '', tarball: manifest.dist?.tarball ?? '' }
  checkedNpmArtifactRef(reference, registry)
  return reference
}

export async function downloadNpmTarball(config: NpmTransport, reference: NpmArtifactRef, file: string): Promise<void> {
  const { transport, url } = archiveRequest(config, reference)
  await saveTarball(transport, url, reference.integrity, file)
}

async function extractNpmTarball(file: string, cwd: string) {
  await extractArchive({
    file, cwd, label: 'npm artifact payload', stripPackage: true, canonical: true,
    maxEntries: 100_000, maxExtractedBytes: 16 * 1024 ** 3, maxDecodedBytes: 17 * 1024 ** 3,
    onMember({ path, directory }) {
      if (!safePath(path)) throw new Error('invalid npm artifact payload member')
      if (!(directory && (path === 'package' || path === 'package/payload')) && !(path === 'package/package.json' && !directory)
        && !path.startsWith('package/payload/')) throw new Error('unexpected file outside npm artifact payload')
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
const publicationErrors = [
  'trusted GitHub Actions identity required', 'GitHub Actions identity is not trusted for protected publication',
  'shared publication is disabled', 'publication is not authorized', 'invalid GitHub OIDC token', 'GitHub OIDC signature rejected',
  'component batch plan source differs from its signed publication run', 'component batch plan payload differs from its publication source',
  'another publication is writing this package; refresh the publication plan',
]
const verifiedContracts = new WeakMap<NpmArtifactRegistry, Map<string, Promise<PublicationContract>>>()

async function readPublicationContract(config: NpmArtifactRegistry, registry: string): Promise<PublicationContract> {
  let byRegistry = verifiedContracts.get(config)
  if (!byRegistry) { byRegistry = new Map(); verifiedContracts.set(config, byRegistry) }
  let pending = byRegistry.get(registry)
  if (!pending) {
    pending = (async () => {
      const response = await artifactRequest(new URL('-/teams-publication-contract', registry), { timeout: 30_000, noProxy: config.noProxy })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`npm registry lacks the required exclusive publication contract (${response.status})`)
      }
      const contract = JSON.parse((await boundedResponse(response, 64 * 1024)).toString('utf8')) as PublicationContract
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
      const { peerDependencies, peerDependenciesMeta } = artifactPeers(metadata)
      const bin = artifactBin(metadata)
      const manifest: ArtifactManifest = { name, version: metadata.version, ...(Object.keys(peerDependencies).length ? { peerDependencies } : {}), ...(Object.keys(peerDependenciesMeta).length ? { peerDependenciesMeta } : {}), ...(bin ? { bin } : {}), teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata, files } }
      await writeFile(join(packageRoot, 'package.json'), JSON.stringify(manifest))
      const packed = join(scratch, 'package.tgz')
      const alreadyCompressed = metadata.kind === 'installation' && /\.(?:tgz|tar\.gz|gz|zip|xz|zst)$/i.test(metadata.filename)
      await createTarArchive({ cwd: scratch, file: packed, mtime: new Date(0), gzip: alreadyCompressed ? { level: 1 } : true, portable: true }, ['package'])
      const bytes = await readFile(packed)
      if (input.tag !== undefined && !/^[a-z][a-z0-9-]{0,63}$/.test(input.tag)) throw new Error('invalid publication tag')
      const integrity = await publishNpmPackage(manifest, bytes, { ...opts, defaultTag: input.tag ?? 'candidate',
        githubOidcToken: config.githubOidcToken, publicErrors: publicationErrors })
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
    const { peerDependencies: peers, peerDependenciesMeta } = artifactPeers(metadata)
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

function artifactPeers(metadata: NpmArtifactMetadata) {
  const dependencies = metadata.kind === 'component'
    ? metadata.dependencies.filter(item => !item.host || item.host === releaseHost(metadata.hostApi)) : []
  const peerDependencies = Object.fromEntries(dependencies.map(item => [npmArtifactName({ kind: 'component', componentId: item.componentId }), item.range]))
  const peerDependenciesMeta = Object.fromEntries(dependencies.filter(item => item.optional)
    .map(item => [npmArtifactName({ kind: 'component', componentId: item.componentId }), { optional: true as const }]))
  return { peerDependencies, peerDependenciesMeta }
}

function checkedArtifactManifest(manifest: ArtifactManifest, reference: NpmArtifactRef) {
  if (!manifest || manifest.name !== reference.name || manifest.version !== reference.version || manifest.teamsArtifact?.schemaVersion !== 1) throw new Error('downloaded npm artifact identity mismatch')
  const metadata = checkedMetadata(manifest.teamsArtifact.metadata, { allowUnknownDependencyFields: true })
  if (npmArtifactName(metadata) !== reference.name || metadata.version !== reference.version) throw new Error('downloaded component metadata identity mismatch')
  if (metadata.kind === 'component') {
    const peers = artifactPeers(metadata)
    if (!isDeepStrictEqual(manifest.peerDependencies === undefined ? {} : manifest.peerDependencies, peers.peerDependencies)
      || !isDeepStrictEqual(manifest.peerDependenciesMeta === undefined ? {} : manifest.peerDependenciesMeta, peers.peerDependenciesMeta)
      || ['dependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies', 'scripts'].some(key => Object.hasOwn(manifest, key))) {
      throw new Error('npm dependencies do not match frozen release peers')
    }
  }
  const expected = manifest.teamsArtifact.files
  if (!Array.isArray(expected) || !expected.length || expected.some(file => !file || typeof file.path !== 'string' || !safePath(file.path) || !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)
    || new Set(expected.map(file => file.path)).size !== expected.length) throw new Error('invalid npm artifact file inventory')
  if (metadata.kind === 'installation' && (expected.length !== 1 || expected[0].path !== metadata.filename)) throw new Error('installation archive does not match its metadata')
  if (reference.releaseFormat === 2 && manifest.teamsArtifact.releaseFormat !== 2) throw new Error('frozen release format differs from reference')
  return { metadata, expected }
}

export async function readNpmInstallationArtifact(config: NpmArtifactRegistry, reference: NpmArtifactRef, maximumBytes: number): Promise<{ metadata: Extract<NpmArtifactMetadata, { kind: 'installation' }>; bytes: Buffer }> {
  return config.observe.run('artifact.npm.fetch', {}, async operation => {
    const { transport, url } = archiveRequest(config, reference)
    if (!reference.name.startsWith('@icode-teams/installation-')) throw new Error('read-only artifact must be an installation')
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > 8 * 1024 * 1024) throw new Error('installation read requires an explicit byte budget')
    const envelopeBytes = 64 * 1024, maximumPackedBytes = maximumBytes + envelopeBytes
    const abort = new AbortController()
    const source = await installationBody(transport, url, reference.integrity, maximumPackedBytes, abort.signal)
    const files = new Map<string, Buffer>()
    try {
      await visitTar(source, {
        label: 'npm installation', canonical: true, maxEntries: 4, maxDecodedBytes: maximumPackedBytes,
        maxExtractedBytes: maximumPackedBytes, maxMetadataBytes: envelopeBytes,
      }, ({ path, directory, size }) => {
        if (!safePath(path) || (directory ? !['package', 'package/payload'].includes(path)
          : path !== 'package/package.json' && !/^package\/payload\/[^/]+$/.test(path))) {
          throw new Error('invalid npm installation archive member')
        }
        if (directory) return
        if (size > (path === 'package/package.json' ? envelopeBytes : maximumBytes)) throw new Error('npm installation archive exceeds byte budget')
        const bytes = Buffer.alloc(size)
        let offset = 0
        files.set(path, bytes)
        return chunk => { offset += chunk.copy(bytes, offset) }
      })
    } catch (error) {
      abort.abort(error)
      throw error
    }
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
