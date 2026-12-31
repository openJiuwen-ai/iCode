// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPublicKey, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readTarGzipFiles } from '../../../framework/shared/archive/safe-tar.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import { compareReleaseVersions } from '../contracts/release-versions.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { checkedNpmRegistry } from './npm-artifact-ref.js'
import { checkedArtifactDownloadUrl } from './artifact-archive.js'
import { checkedPluginFeed, isFeedOwnershipHandedOff, normalizePluginFeeds, pluginLimit, pluginPackageName, pluginPayload, pluginRelease, verifyPluginPublication, verifyPluginPromotion, type PluginFeed, type PluginPublication } from './private-plugins.js'
import { sha256 } from './releases.js'

interface Publication { name: string; version: string; teamsPlugin: PluginPublication; dist: { tarball: string } }
interface PluginFeedAdmission {
  purpose: 'dev' | 'main' | 'prod'
  registry?: string
  productionArchive?: string
}

const BASE_SCOPE_OWNER = '__base__'

function checkedPluginFeedList(feeds: PluginFeed[]): PluginFeed[] {
  if (!feeds.length) throw new Error('invalid private plugin feed configuration')
  const scopes = new Set<string>()
  const ids = new Set<string>()
  const handoffs = new Set<string>()
  const thirdPartyPrefixes: string[] = []
  const normalized: PluginFeed[] = []
  for (const entry of feeds) {
    const feed = checkedPluginFeed(entry)
    if (scopes.has(feed.scope)) throw new Error('invalid private plugin feed: duplicate scope ' + feed.scope)
    scopes.add(feed.scope)
    if (feed.id !== undefined) {
      if (ids.has(feed.id)) throw new Error('invalid private plugin feed: duplicate id ' + feed.id)
      ids.add(feed.id)
    }
    if (feed.sourceKind === 'third-party' && feed.prefix !== undefined) {
      for (const existing of thirdPartyPrefixes) {
        if (feed.prefix.startsWith(existing) || existing.startsWith(feed.prefix)) {
          throw new Error(`invalid private plugin feed: overlapping third-party prefix ${feed.prefix} and ${existing}`)
        }
      }
      thirdPartyPrefixes.push(feed.prefix)
    }
    for (const componentId of feed.ownershipHandoff ?? []) {
      if (handoffs.has(componentId)) throw new Error('invalid private plugin feed: overlapping ownershipHandoff ' + componentId)
      handoffs.add(componentId)
    }
    normalized.push(feed)
  }
  return normalized
}

function seedBaseOwnership(base: ReleaseCatalogSnapshot): { scopeOwners: Map<string, string>; roles: Map<string, string> } {
  const scopeOwners = new Map<string, string>()
  const roles = new Map<string, string>()
  for (const [componentId, versions] of Object.entries(base.releases)) {
    for (const release of Object.values(versions) as ReleaseManifest[]) {
      if (release.businessScope?.id) {
        const scopeId = release.businessScope.id
        scopeOwners.set(scopeId, BASE_SCOPE_OWNER)
        const role = scopeId + '/' + release.businessScope.role
        roles.set(role, componentId)
        roles.set(componentId, role)
      } else if (release.type === 'feature') {
        const inferredScopeId = /^server-v\d+$/.test(release.hostApi) ? componentId.replace(/-server$/, '') : componentId
        if (!scopeOwners.has(inferredScopeId)) scopeOwners.set(inferredScopeId, BASE_SCOPE_OWNER)
      }
    }
  }
  return { scopeOwners, roles }
}

export async function readPluginFeedConfig(explicit: string | undefined, instanceFile: string): Promise<PluginFeed | PluginFeed[] | undefined> {
  const resolvedExplicit = explicit?.trim() || undefined
  let contents: string
  try {
    contents = await readFile(resolvedExplicit ?? instanceFile, 'utf8')
  } catch (error) {
    if (resolvedExplicit === undefined && (error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const config = JSON.parse(contents)
  if (!config || typeof config !== 'object') throw new Error('invalid private plugin feed configuration')
  if (Array.isArray(config)) return checkedPluginFeedList(config as PluginFeed[])
  if (Object.hasOwn(config, 'feeds')) {
    const record = config as Record<string, unknown>
    if (!Object.keys(record).every(key => key === 'feeds') || !Array.isArray(record.feeds)) {
      throw new Error('invalid private plugin feed configuration')
    }
    return checkedPluginFeedList(record.feeds as PluginFeed[])
  }
  return checkedPluginFeed(config)
}

export function readPluginArchive(packed: Buffer, digest: string) {
  const files = readTarGzipFiles(packed, ['package/package.json', 'package/artifact.json'], pluginLimit + 65536)
  const bytes = files.get('package/artifact.json')
  if (!bytes || bytes.length > pluginLimit || sha256(bytes) !== digest) throw new Error('private plugin artifact digest mismatch')
  return bytes
}

async function cachedTestArtifact(directory: string, digest: string) {
  const file = join(directory, digest)
  let info
  try { info = await lstat(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!info.isFile() || info.size > pluginLimit) throw new Error('invalid private plugin cache entry')
  const bytes = await readFile(file)
  if (sha256(bytes) !== digest) throw new Error('private plugin cache digest mismatch')
  return bytes
}

function applyFeedAdditions(
  base: ReleaseCatalogSnapshot,
  releases: ReleaseCatalogSnapshot['releases'],
  feedConfig: PluginFeed,
  additions: ReleaseManifest[],
  owners: Map<string, string>,
  scopeOwners: Map<string, string>,
  roles: Map<string, string>,
  handedOffCloned: Set<string>,
) {
  for (const release of additions) {
    const { componentId, version, businessScope } = release
    const scopeId = businessScope!.id!
    const role = scopeId + '/' + businessScope!.role
    const handedOff = isFeedOwnershipHandedOff(feedConfig, componentId, scopeId)
    const existingScopeOwner = scopeOwners.get(scopeId)
    const scopeOwnerConflict = existingScopeOwner !== undefined
      && existingScopeOwner !== feedConfig.scope
      && !(existingScopeOwner === BASE_SCOPE_OWNER && handedOff)
    if (owners.has(componentId) && owners.get(componentId) !== feedConfig.scope
      || scopeOwnerConflict
      || roles.has(role) && roles.get(role) !== componentId
      || roles.has(componentId) && roles.get(componentId) !== role) {
      throw new Error('conflicting private plugin ownership: ' + componentId)
    }
    if (Object.hasOwn(base.releases, componentId)) {
      if (!handedOff) {
        throw new Error('conflicting private plugin ownership: ' + componentId)
      }
      const baseVersions = base.releases[componentId]
      if (Object.hasOwn(baseVersions, version) || Object.keys(baseVersions).some(existingVersion => compareReleaseVersions(version, existingVersion) <= 0)) {
        throw new Error('handed-off private plugin version must exceed base catalog versions: ' + componentId + '@' + version)
      }
      if (!handedOffCloned.has(componentId)) {
        releases[componentId] = { ...baseVersions }
        handedOffCloned.add(componentId)
      }
    }
    if (releases[componentId]?.[version]) throw new Error('conflicting private plugin ownership: ' + componentId)
    owners.set(componentId, feedConfig.scope)
    scopeOwners.set(scopeId, feedConfig.scope)
    roles.set(role, componentId)
    roles.set(componentId, role)
    ;(releases[componentId] ??= {})[version] = release
  }
}

function applyFeedInstallArtifacts(
  base: ReleaseCatalogSnapshot,
  additions: readonly ReleaseManifest[],
): ReleaseCatalogSnapshot['install'] {
  if (!base.install) return undefined
  const artifacts = { ...base.install.artifacts }
  let changed = false
  for (const release of additions) {
    if (release.sourceKind !== 'teams' || release.clientInstall === undefined) continue
    if (!Number.isSafeInteger(release.size) || release.size! <= 0) continue
    artifacts[release.sha256] = { size: release.size! }
    changed = true
  }
  return changed ? { ...base.install, artifacts } : base.install
}

async function createSinglePluginFeed(rawConfig: PluginFeed, directory: string, admission: PluginFeedAdmission) {
  const config = checkedPluginFeed(rawConfig)
  const name = pluginPackageName(config)
  const registry = checkedArtifactDownloadUrl(checkedNpmRegistry(config.registry))
  const signedRegistry = config.signedRegistry !== undefined
    ? checkedArtifactDownloadUrl(checkedNpmRegistry(config.signedRegistry))
    : undefined
  const key = await readFile(config.publicKeyFile, 'utf8')
  const mainRegistry = signedRegistry ? signedRegistry.href : (admission.purpose === 'dev' ? undefined : registry.href)
  if (admission.purpose !== 'dev' && !signedRegistry && (config.sourceKind ?? 'teams') !== 'third-party' && registry.href !== admission.registry) throw new Error('private plugin MAIN registry must match the product registry')
  const production = admission.purpose === 'prod'
  if (production && (!admission.productionArchive || !config.promotionPublicKeyFile)) throw new Error('private plugin PROD requires a production archive and promotion key')
  const promotionKey = production ? await readFile(config.promotionPublicKeyFile!, 'utf8') : undefined
  if (production && (!promotionKey || createPublicKey(promotionKey).asymmetricKeyType !== 'ed25519'
    || createPublicKey(promotionKey).equals(createPublicKey(key)))) throw new Error('private plugin promotion requires a separate Ed25519 key')
  const token = (await readFile(config.tokenFile, 'utf8')).trim()
  const scheme = config.authScheme ?? 'Bearer'
  if (!token || !['Basic', 'Bearer'].includes(scheme)) throw new Error('invalid private registry credentials')
  const cache = new Map<string, ReleaseManifest>()
  await mkdir(directory, { recursive: true, mode: 0o700 })
  function checkOrigin(url: URL) {
    if (url.origin !== registry.origin || !url.pathname.startsWith(registry.pathname) || url.search || url.hash || url.username || url.password) throw new Error('invalid private plugin registry origin')
    return url
  }
  async function request(url: URL, limit: number) {
    const response = await fetch(checkOrigin(url), { headers: { authorization: scheme + ' ' + token }, redirect: 'error', signal: AbortSignal.timeout(30000) })
    if (!response.ok || !response.body) throw new Error('private plugin registry request failed: ' + response.status)
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > limit) throw new Error('private plugin registry response too large')
      chunks.push(Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }
  async function versions<T>(packageName: string): Promise<Record<string, T>> {
    const metadata = JSON.parse((await request(new URL(packageName.replace('/', '%2f'), registry), 8 * 1024 * 1024)).toString('utf8'))
    if (metadata.name !== packageName || !metadata.versions || typeof metadata.versions !== 'object' || Array.isArray(metadata.versions)) throw new Error('invalid private plugin registry metadata')
    return metadata.versions
  }
  async function capture() {
    const promotionName = '@' + config.scope + '/promotions'
    const confirmations = promotionKey ? await versions<{ name: string; version: string; teamsPromotion: PluginPublication }>(promotionName) : undefined
    const publications = await versions<Publication>(name)
    const releases: ReleaseManifest[] = []
    for (const version of Object.keys(confirmations ?? publications)) {
      const pkg = publications[version]
      if (!pkg || pkg.name !== name || pkg.version !== version) throw new Error('unexpected private plugin package identity')
      const { commit, digest } = verifyPluginPublication(config, key, version, pkg.teamsPlugin, mainRegistry)
      if (confirmations && promotionKey) {
        const entry = confirmations[version]
        if (entry?.name !== promotionName || entry.version !== version) throw new Error('unexpected private plugin promotion identity')
        verifyPluginPromotion(promotionKey, entry.teamsPromotion, pkg.teamsPlugin.payload)
      }
      let release = cache.get(digest)
      if (!release) {
        const tarball = checkOrigin(new URL(pkg.dist.tarball))
        const cached = admission.purpose === 'dev' ? await cachedTestArtifact(directory, digest) : undefined
        const bytes = cached ?? readPluginArchive(await request(tarball, pluginLimit + 65536), digest)
        release = pluginRelease(config, commit, bytes)
        if (pluginPayload(config, commit, release, mainRegistry) !== pkg.teamsPlugin.payload) throw new Error('plugin publication differs from artifact')
        if (mainRegistry && release.version.includes('-')) throw new Error('private plugin MAIN requires a stable version')
        if (!cached) {
          const temporary = join(directory, randomUUID())
          try {
            await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600, flush: true })
            await rename(temporary, join(directory, digest))
          } finally { await rm(temporary, { force: true }) }
        }
        cache.set(digest, release)
      }
      if (pluginPayload(config, release.source!.commit, release, mainRegistry) !== pkg.teamsPlugin.payload) throw new Error('plugin publication identity changed')
      releases.push(release)
    }
    return releases
  }
  let pending: Promise<ReleaseManifest[]> | undefined
  const current = () => pending ??= capture().finally(() => { pending = undefined })
  async function merge(base: ReleaseCatalogSnapshot) {
    if (production && (!base.productionConfirmation || !admission.productionArchive!.endsWith('/' + base.productionConfirmation.id + '/confirmation.json'))) {
      throw new Error('private plugin PROD requires the configured MAIN confirmation')
    }
    const releases = { ...base.releases }
    const additions = await current()
    const seeded = seedBaseOwnership(base)
    applyFeedAdditions(base, releases, config, additions, new Map(), seeded.scopeOwners, seeded.roles, new Set())
    const revision = sha256(Buffer.from(JSON.stringify([base.revision, additions.map(item => item.sha256).sort()])))
    const install = applyFeedInstallArtifacts(base, additions)
    return { ...base, revision, releases, ...(install ? { install } : {}) }
  }
  async function file(digest: string) {
    if ((production || !cache.has(digest)) && !(await current()).some(item => item.sha256 === digest)) return
    const path = join(directory, digest)
    if (sha256(await readFile(path)) !== digest) throw new Error('private plugin cache digest mismatch')
    return path
  }
  return { config, current, merge, file, contains: (release: ReleaseManifest) => cache.get(release.sha256) === release }
}

export async function createPluginFeed(config: PluginFeed, directory: string, admission: PluginFeedAdmission) {
  const feed = await createSinglePluginFeed(config, directory, admission)
  return { merge: feed.merge, file: feed.file, contains: feed.contains }
}

export type PrivatePluginFeed = Awaited<ReturnType<typeof createPluginFeed>>

export async function createPluginFeeds(configs: PluginFeed | PluginFeed[], directory: string, admission: PluginFeedAdmission): Promise<PrivatePluginFeed> {
  const feeds = checkedPluginFeedList(normalizePluginFeeds(configs))
  if (feeds.length === 1) return createPluginFeed(feeds[0]!, directory, admission)
  const production = admission.purpose === 'prod'
  const instances = await Promise.all(feeds.map(feed => createSinglePluginFeed(feed, join(directory, feed.scope), admission)))
  async function merge(base: ReleaseCatalogSnapshot) {
    if (production && (!base.productionConfirmation || !admission.productionArchive!.endsWith('/' + base.productionConfirmation.id + '/confirmation.json'))) {
      throw new Error('private plugin PROD requires the configured MAIN confirmation')
    }
    const releases = { ...base.releases }
    const owners = new Map<string, string>()
    const { scopeOwners, roles } = seedBaseOwnership(base)
    const handedOffCloned = new Set<string>()
    const digests: string[] = []
    const allAdditions: ReleaseManifest[] = []
    for (const instance of instances) {
      const additions = await instance.current()
      applyFeedAdditions(base, releases, instance.config, additions, owners, scopeOwners, roles, handedOffCloned)
      for (const release of additions) {
        digests.push(release.sha256)
        allAdditions.push(release)
      }
    }
    const revision = sha256(Buffer.from(JSON.stringify([base.revision, digests.sort()])))
    const install = applyFeedInstallArtifacts(base, allAdditions)
    return { ...base, revision, releases, ...(install ? { install } : {}) }
  }
  async function file(digest: string) {
    for (const instance of instances) {
      const path = await instance.file(digest)
      if (path) return path
    }
    return undefined
  }
  return { merge, file, contains: (release: ReleaseManifest) => instances.some(instance => instance.contains(release)) }
}
