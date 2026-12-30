// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { prepareBoundedCatalog, submitBoundedCatalog } from './npm-catalog-commit.js'
import { readCatalogArchive } from './npm-catalog-records.js'
import { catalogArchiveReader } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { catalogFacts } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { captureBoundedCatalog, discoverBoundedCatalog, pageBoundedCatalog, pageBoundedComponent, projectBoundedCatalog, readNpmCatalogCommit, type ComponentHistoryCursor, type BoundedCatalogRevision, type CatalogHistoryCursor } from './npm-catalog-batches.js'
import type { CatalogCommit, CatalogCommitPointer } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { checkedCatalogCommitPointer } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { checkedEnvironmentReleases, retainedEnvironmentReleaseView } from './environment-releases.js'
import { setTimeout as delay } from 'node:timers/promises'
import { checkNpmArtifactRef, checkedFrozenNpmLock, checkedNpmArtifactRef, npmArtifactName, npmRegistryOptions, type NpmArtifactRef, type NpmArtifactRegistry } from './npm-artifacts.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import type { ProductionConfirmation } from '../contracts/production-confirmation.js'
import { checkedReleaseCombination, releaseMetadataSha256 } from './release-combination.js'
import type { ReleaseCombination } from '../contracts/release-combination.js'
import { compareReleaseVersions, isReleaseVersion } from '../contracts/release-versions.js'
import { checkedCatalogDependencyDeclarations, checkedDependencyDeclarations } from '../../../framework/shared/plugin-validation/declarations.js'
import type { ReleaseManifest } from '../contracts/releases.js'
import { checkCatalogReleaseUiMetadata, checkReleaseUiMetadata } from '../contracts/ui-api.js'
import { checkCatalogReleaseClientHostContracts, checkReleaseClientHostContracts } from '../contracts/client-host-contracts.js'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { checkedProductionArchive, readProductionConfirmation } from './production-archive.js'

export type { ReleaseWithdrawal } from '../contracts/artifacts.js'
export class CatalogContentionError extends Error {}
export interface NpmCatalogRevision { reference: NpmArtifactRef; generation: number; catalog: ReleaseCatalogSnapshot; previousRevision?: string; bounded?: BoundedCatalogRevision }
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

export function eligibleCatalogReleases(catalog: ReleaseCatalogSnapshot, channel: 'test' | 'prod'): ReleaseManifest[] {
  if (catalog.productionConfirmation) {
    const confirmed = Object.entries(catalog.productionConfirmation.versions)
      .map(([id, version]) => catalog.releases[id]?.[version] as ReleaseManifest)
      .filter(release => release && !catalog.withdrawn?.some(w => w.componentId === release.componentId && w.version === release.version))
    const confirmedKeys = new Set(confirmed.map(release => `${release.componentId}@${release.version}`))
    const promotedFeeds = Object.values(catalog.releases)
      .flatMap(versions => Object.values(versions))
      .map(raw => raw as ReleaseManifest)
      .filter(release =>
        !confirmedKeys.has(`${release.componentId}@${release.version}`)
        && release.npmArtifact === undefined
        && (release.sourceKind === 'teams' || release.sourceKind === 'third-party')
        && isReleaseVersion(release.version)
        && (channel !== 'prod' || !release.version.includes('-'))
        && !catalog.withdrawn?.some(w => w.componentId === release.componentId && w.version === release.version),
      )
    return [...confirmed, ...promotedFeeds]
  }
  if (channel === 'prod') {
    const candidates = retainedEnvironmentReleaseView(catalog, 'prod')
    return [...new Map(candidates.flatMap(c => c.components.map(m => [m.release.componentId + '@' + m.release.version, m.release] as const))).values()]
  }
  return Object.values(catalog.releases).flatMap(versions => Object.values(versions)).map(raw => raw as ReleaseManifest)
    .filter(release => isReleaseVersion(release.version) && !(catalog.withdrawn ?? []).some(item => item.channel === channel && item.componentId === release.componentId && item.version === release.version))
}

export function checkedCatalog(value: unknown, options: { strictUiMetadata?: boolean; strictDeclarations?: boolean } = {}): asserts value is ReleaseCatalogSnapshot {
  if (!isRecord(value) || value.schemaVersion !== 2 || typeof value.revision !== 'string' || !/^[a-f0-9]{64}$/.test(value.revision)
    || !['releases', 'platform', 'bootstrap', 'features', 'combinations'].every(key => isRecord(value[key]))) throw new Error('invalid npm release catalog')
  if (value.selectedRelease !== undefined) throw new Error('deployment selection cannot be persisted as publication authority')
  const catalog = value as unknown as ReleaseCatalogSnapshot
  for (const [componentId, versions] of Object.entries(catalog.releases)) {
    if (!isRecord(versions)) throw new Error('invalid npm component versions')
    for (const [version, raw] of Object.entries(versions)) {
      if (!isRecord(raw) || raw.componentId !== componentId || raw.version !== version || typeof raw.hostApi !== 'string'
        || typeof raw.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.sha256)) throw new Error('invalid npm release identity')
      if (raw.sourceKind !== undefined && !['teams', 'third-party'].includes(String(raw.sourceKind))) throw new Error('invalid npm plugin source kind')
      if (raw.hostApi === '6' && raw.sourceKind === undefined) throw new Error('host API 6 requires plugin source kind')
      if (raw.runtimePlatform !== undefined && (typeof raw.runtimePlatform !== 'string' || !/^(darwin|linux|win32)-(arm64|x64)$/.test(raw.runtimePlatform))) throw new Error('invalid npm plugin runtime platform')
      compareReleaseVersions(version, version)
      if (options.strictUiMetadata) {
        checkReleaseUiMetadata({ ...raw, componentId, hostApi: raw.hostApi })
        checkReleaseClientHostContracts({ ...raw, componentId, hostApi: raw.hostApi })
      } else {
        checkCatalogReleaseUiMetadata({ ...raw, componentId, hostApi: raw.hostApi })
        checkCatalogReleaseClientHostContracts({ ...raw, componentId, hostApi: raw.hostApi })
      }
      if (options.strictDeclarations) checkedDependencyDeclarations(raw.dependencies, componentId)
      else checkedCatalogDependencyDeclarations(raw.dependencies, componentId)
      if (!isRecord(raw.npmArtifact)) throw new Error('published release requires an immutable npm reference')
      checkNpmArtifactRef(raw.npmArtifact as unknown as NpmArtifactRef)
      if (raw.npmArtifact.version !== version || raw.npmArtifact.name !== npmArtifactName({ kind: ['server-install', 'server-runtime', 'server-deployment'].includes(componentId) ? 'installation' : 'component', componentId })) throw new Error('release npm identity mismatch')
    }
  }
  for (const [id, combination] of Object.entries(catalog.combinations)) {
    if (checkedReleaseCombination(combination).id !== id) throw new Error('npm combination identity mismatch')
    for (const lock of combination.npmLocks ?? []) checkedFrozenNpmLock(lock)
    for (const member of [...combination.members, ...(combination.product?.materials ?? [])]) {
      if (['platform', 'bootstrap'].includes(member.componentId)) continue
      const release = catalog.releases[member.componentId]?.[member.version] as ReleaseManifest | undefined
      if (!release || releaseMetadataSha256(release) !== member.metadataSha256 || release.sha256 !== member.sha256
        || release.hostApi !== member.hostApi || release.builtAt !== member.builtAt || JSON.stringify(release.source) !== JSON.stringify(member.source)
        || JSON.stringify(release.dependencies ?? []) !== JSON.stringify(member.dependencies) || JSON.stringify(release.npmArtifact) !== JSON.stringify(member.npmArtifact)) throw new Error('combination does not reference its immutable catalog release')
    }
  }
  if (catalog.withdrawn !== undefined && (!Array.isArray(catalog.withdrawn) || catalog.withdrawn.some(item => !item
    || typeof item.componentId !== 'string' || typeof item.version !== 'string' || !['test', 'prod'].includes(item.channel)
    || typeof item.reason !== 'string' || !item.reason.trim() || !Number.isFinite(Date.parse(item.at))
    || !catalog.releases[item.componentId]?.[item.version]))) throw new Error('invalid release withdrawal')
  checkedEnvironmentReleases(catalog)

}

function preservePublishedHistory(previous: ReleaseCatalogSnapshot, next: ReleaseCatalogSnapshot): void {
  for (const key of ['platform', 'bootstrap', 'combinations'] as const) for (const [id, value] of Object.entries(previous[key])) {
    if (JSON.stringify(next[key][id]) !== JSON.stringify(value)) throw new Error(`published ${key} history is immutable: ${id}`)
  }
  for (const key of ['releases', 'features'] as const) for (const [id, versions] of Object.entries(previous[key])) for (const [version, value] of Object.entries(versions)) {
    if (JSON.stringify(next[key][id]?.[version]) !== JSON.stringify(value)) throw new Error(`published ${key} history is immutable: ${id}@${version}`)
  }
  for (const environment of ['main', 'prod'] as const) for (const [id, value] of Object.entries(previous.environmentReleases?.[environment] ?? {})) {
    if (JSON.stringify(next.environmentReleases?.[environment][id]) !== JSON.stringify(value)) throw new Error(`environment admission history is immutable: ${environment}/${id}`)
  }
  if ((previous.withdrawn ?? []).some(item => !(next.withdrawn ?? []).some(candidate => JSON.stringify(candidate) === JSON.stringify(item)))) throw new Error('withdrawal history is immutable')
}

export interface CatalogSelection {
  includeCurrent?: boolean
  currentComponentIds?: string[]
  artifactDigests?: string[]
  features?: Array<{ featureId: string; version: string }>
  releases?: Array<{ componentId: string; version: string }>
  combinationIds?: string[]
  productVersions?: Array<{ role: 'client' | 'server'; version: string }>
  mainCandidateIds?: string[]
  promotionIds?: string[]
  mainCombinationIds?: string[]
  operationKeys?: string[]
  sourceRefs?: Array<{ ref: string; channel: 'prod' | 'test' }>
}

function dedupeCatalogReleases(releases: CatalogSelection['releases']): Array<{ componentId: string; version: string }> {
  if (!releases?.length) return []
  return [...new Map(releases.map(item => [`${item.componentId}@${item.version}`, { componentId: item.componentId, version: item.version }] as const)).values()]
    .sort((left, right) => left.componentId.localeCompare(right.componentId) || left.version.localeCompare(right.version))
}

function extraConfirmedReleases(fixed: ReleaseCatalogSnapshot, releases: CatalogSelection['releases']): Array<{ componentId: string; version: string }> {
  return dedupeCatalogReleases(releases).filter(ref =>
    ref.componentId === 'bootstrap'
      ? !Object.hasOwn(fixed.bootstrap, ref.version)
      : ref.componentId === 'platform'
        ? !Object.hasOwn(fixed.platform, ref.version)
        : !Object.hasOwn(fixed.releases[ref.componentId] ?? {}, ref.version),
  )
}

export function canonicalCatalogSelectionKey(selection: CatalogSelection): string {
  const normalized: Record<string, unknown> = {}
  if (selection.includeCurrent !== undefined) normalized.includeCurrent = selection.includeCurrent
  if (selection.currentComponentIds !== undefined) normalized.currentComponentIds = [...new Set(selection.currentComponentIds)].sort()
  if (selection.artifactDigests !== undefined) normalized.artifactDigests = [...new Set(selection.artifactDigests)].sort()
  if (selection.features !== undefined) {
    normalized.features = [...new Map(selection.features.map(item => [`${item.featureId}@${item.version}`, { featureId: item.featureId, version: item.version }] as const)).values()]
      .sort((left, right) => left.featureId.localeCompare(right.featureId) || left.version.localeCompare(right.version))
  }
  if (selection.releases !== undefined) normalized.releases = dedupeCatalogReleases(selection.releases)
  if (selection.combinationIds !== undefined) normalized.combinationIds = [...new Set(selection.combinationIds)].sort()
  if (selection.productVersions !== undefined) {
    normalized.productVersions = [...new Map(selection.productVersions.map(item => [`${item.role}@${item.version}`, { role: item.role, version: item.version }] as const)).values()]
      .sort((left, right) => left.role.localeCompare(right.role) || left.version.localeCompare(right.version))
  }
  if (selection.mainCandidateIds !== undefined) normalized.mainCandidateIds = [...new Set(selection.mainCandidateIds)].sort()
  if (selection.promotionIds !== undefined) normalized.promotionIds = [...new Set(selection.promotionIds)].sort()
  if (selection.mainCombinationIds !== undefined) normalized.mainCombinationIds = [...new Set(selection.mainCombinationIds)].sort()
  if (selection.operationKeys !== undefined) normalized.operationKeys = [...new Set(selection.operationKeys)].sort()
  if (selection.sourceRefs !== undefined) {
    normalized.sourceRefs = [...new Map(selection.sourceRefs.map(item => [`${item.channel}:${item.ref}`, { ref: item.ref, channel: item.channel }] as const)).values()]
      .sort((left, right) => left.channel.localeCompare(right.channel) || left.ref.localeCompare(right.ref))
  }
  return JSON.stringify(Object.entries(normalized).sort(([left], [right]) => left.localeCompare(right)))
}

function selectedCatalogPaths(selection: CatalogSelection): string[][] {
  return [
    ...dedupeCatalogReleases(selection.releases).map(item => ['platform', 'bootstrap'].includes(item.componentId) ? [item.componentId, item.version] : ['releases', item.componentId, item.version]),
    ...selection.features?.map(item => ['features', item.featureId, item.version]) ?? [],
    ...selection.combinationIds?.map(id => ['combinations', id]) ?? [],
    ...selection.mainCandidateIds?.map(id => ['environmentReleases', 'main', id]) ?? [],
    ...selection.promotionIds?.map(id => ['environmentReleases', 'prod', id]) ?? [],
  ]
}

function assertCatalogSelection(selection: CatalogSelection) {
  if (selection.includeCurrent === false && [selection.mainCombinationIds, selection.operationKeys, selection.sourceRefs].some(items => items?.length)) {
    throw new Error('exact catalog selection requires fixed fact identities; semantic queries require discovery')
  }
}

async function readConfirmedCatalog(
  config: NpmArtifactRegistry,
  pinnedVersion: string | undefined,
  selection: CatalogSelection,
  readSource: (source: NpmArtifactRegistry, selection: CatalogSelection) => Promise<NpmCatalogRevision | undefined>,
  loadConfirmation: (urlValue: string) => Promise<ProductionConfirmation> = readProductionConfirmation,
): Promise<NpmCatalogRevision> {
  if (pinnedVersion || selection.mainCandidateIds?.length || selection.promotionIds?.length) throw new Error('confirmed production archives do not consume candidate admission or pinned source catalogs')
  const confirmation = await loadConfirmation(config.productionArchive!)
  const { productionArchive: _, ...source } = config
  const fixed = confirmation.catalog
  const refs = Object.entries(fixed.releases).flatMap(([componentId, versions]) => Object.keys(versions).map(version => ({ componentId, version })))
  refs.push(...Object.keys(fixed.bootstrap).map(version => ({ componentId: 'bootstrap', version })), ...Object.keys(fixed.platform).map(version => ({ componentId: 'platform', version })))
  const current = await readSource(source, { includeCurrent: false, releases: dedupeCatalogReleases([...refs, ...selection.releases ?? []]), combinationIds: Object.keys(fixed.combinations) })
  if (!current) throw new Error('production source publication metadata is unavailable')
  for (const section of ['releases', 'bootstrap', 'platform'] as const) for (const [id, value] of Object.entries(fixed[section])) {
    if (section === 'releases') {
      for (const [version, release] of Object.entries(value as Record<string, unknown>)) if (!isDeepStrictEqual(release, current.catalog.releases[id]?.[version])) throw new Error('confirmed production release differs from its immutable source')
    } else if (!isDeepStrictEqual(value, current.catalog[section][id])) throw new Error('confirmed production installation differs from its immutable source')
  }
  const { catalog: _catalog, schemaVersion: _schema, ...identity } = confirmation
  for (const [id, product] of Object.entries(fixed.combinations)) if (!isDeepStrictEqual(product, current.catalog.combinations[id])) throw new Error('confirmed product baseline differs from its immutable source')
  const catalog: ReleaseCatalogSnapshot = { ...current.catalog, combinations: fixed.combinations, platform: fixed.platform, bootstrap: fixed.bootstrap,
    revision: createHash('sha256').update(confirmation.id + current.catalog.revision).digest('hex'),
    productionConfirmation: { ...identity, versions: Object.fromEntries(refs.filter(ref => !['platform', 'bootstrap'].includes(ref.componentId)).map(ref => [ref.componentId, ref.version])) } }
  checkedCatalog(catalog)
  return { ...current, catalog }
}

export async function fetchNpmReleaseCatalog(config: NpmArtifactRegistry, pinnedVersion?: string, selection: CatalogSelection = {}): Promise<NpmCatalogRevision | undefined> {
  assertCatalogSelection(selection)
  if (config.productionArchive) return readConfirmedCatalog(config, pinnedVersion, selection,
    async (source, selected) => {
      const head = await discoverBoundedCatalog(source)
      if (!head) return undefined
      return readCatalogAtHead(source, head, undefined, selected, undefined, undefined, { skipCheck: true })
    })
  const head = await discoverBoundedCatalog(config)
  if (!head) {
    if (pinnedVersion) throw new Error('pinned catalog is not part of committed publication history')
    return undefined
  }
  return readCatalogAtHead(config, head, pinnedVersion, selection)
}

async function readCatalogAtHead(
  config: NpmArtifactRegistry,
  head: CatalogCommitPointer,
  pinnedVersion: string | undefined,
  selection: CatalogSelection,
  readArchive?: (id: string, reference: NpmArtifactRef) => Promise<Buffer>,
  readCommit?: (pointer: CatalogCommitPointer) => Promise<CatalogCommit>,
  options: { skipCheck?: boolean } = {},
): Promise<NpmCatalogRevision> {
  const bounded = await captureBoundedCatalog(config, head, pinnedVersion, readCommit, readArchive)
  const catalog = await projectBoundedCatalog(config, bounded, selectedCatalogPaths(selection), {
    artifactDigests: selection.artifactDigests, mainCombinationIds: selection.mainCombinationIds, productVersions: selection.productVersions,
    operationKeys: selection.operationKeys, sourceRefs: selection.sourceRefs, includeCurrent: selection.includeCurrent, currentComponentIds: selection.currentComponentIds,
  }, readArchive)
  if (!options.skipCheck) checkedCatalog(catalog)
  return { reference: bounded.pointer.reference, generation: bounded.pointer.generation, catalog, bounded,
    ...(bounded.commit.previous ? { previousRevision: bounded.commit.previous.id } : {}) }
}

function verifiedCatalogCommits() {
  const cached = new Map<string, CatalogCommit>(), pending = new Map<string, Promise<CatalogCommit>>()
  let generation = 0
  const read = async (config: NpmArtifactRegistry, pointer: CatalogCommitPointer): Promise<CatalogCommit> => {
    checkedCatalogCommitPointer(pointer)
    const registry = npmRegistryOptions(config).registry
    checkedNpmArtifactRef(pointer.reference, registry)
    const key = JSON.stringify([registry, createHash('sha256').update(config.token ?? '').digest('hex'), pointer.id, pointer.generation, pointer.reference])
    const previous = cached.get(key)
    if (previous) { cached.delete(key); cached.set(key, previous); return previous }
    const inFlight = pending.get(key)
    if (inFlight) return inFlight
    const observedGeneration = generation
    const reading = (async () => {
      const commit = await readNpmCatalogCommit(config, pointer)
      if (generation === observedGeneration) {
        cached.set(key, commit)
        while (cached.size > 64) cached.delete(cached.keys().next().value!)
      }
      return commit
    })()
    pending.set(key, reading)
    try { return await reading } finally { if (pending.get(key) === reading) pending.delete(key) }
  }
  return { read, invalidate() { generation++; cached.clear(); pending.clear() } }
}

function verifiedCatalogRecords() {
  const cached = new Map<string, Buffer>(), pending = new Map<string, Promise<Buffer>>()
  let retainedBytes = 0, generation = 0
  const read = async (config: NpmArtifactRegistry, id: string, reference: NpmArtifactRef): Promise<Buffer> => {
    const key = JSON.stringify([config.registry, createHash('sha256').update(config.token ?? '').digest('hex'), id, reference])
    const previous = cached.get(key)
    if (previous) { cached.delete(key); cached.set(key, previous); return previous }
    const inFlight = pending.get(key)
    if (inFlight) return inFlight
    const observedGeneration = generation
    const reading = (async () => {
      const bytes = await readCatalogArchive(config, id, reference)
      if (createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('catalog tree archive integrity mismatch')
      if (generation === observedGeneration) {
        cached.set(key, bytes); retainedBytes += bytes.length
        while (cached.size > 2048 || retainedBytes > 16 * 1024 * 1024) {
          const [oldest, content] = cached.entries().next().value!
          cached.delete(oldest); retainedBytes -= content.length
        }
      }
      return bytes
    })()
    pending.set(key, reading)
    try { return await reading } finally { if (pending.get(key) === reading) pending.delete(key) }
  }
  return { read, invalidate() { generation++; cached.clear(); pending.clear(); retainedBytes = 0 } }
}

export function createVerifiedNpmCatalogReader(config: NpmArtifactRegistry, pinnedVersion?: string) {
  let cachedHead: string | undefined
  const cached = new Map<string, NpmCatalogRevision>()
  const pendingProjections = new Map<string, Promise<NpmCatalogRevision>>()
  const commits = verifiedCatalogCommits()
  const records = verifiedCatalogRecords()
  let cachedConfirmation: { url: string; value: ProductionConfirmation } | undefined
  let pendingConfirmation: { url: string; generation: number; promise: Promise<ProductionConfirmation> } | undefined
  let pendingDiscover: { generation: number; promise: Promise<CatalogCommitPointer | undefined> } | undefined
  let verifiedContractRegistry: string | undefined
  let generation = 0

  const discover = (target: NpmArtifactRegistry): Promise<CatalogCommitPointer | undefined> => {
    if (pendingDiscover && pendingDiscover.generation === generation) return pendingDiscover.promise
    const observedGeneration = generation
    const registry = npmRegistryOptions(target).registry
    const contractVerified = verifiedContractRegistry === registry
    const promise = discoverBoundedCatalog(target, { contractVerified }).then(pointer => {
      if (observedGeneration === generation) verifiedContractRegistry = registry
      return pointer
    })
    const entry = { generation: observedGeneration, promise }
    pendingDiscover = entry
    const clear = () => { if (pendingDiscover === entry) pendingDiscover = undefined }
    promise.then(clear, clear)
    return promise
  }

  const readConfirmation = (urlValue: string): Promise<ProductionConfirmation> => {
    const url = checkedProductionArchive(urlValue)
    if (cachedConfirmation?.url === url) return Promise.resolve(cachedConfirmation.value)
    if (pendingConfirmation?.url === url && pendingConfirmation.generation === generation) return pendingConfirmation.promise
    const observedGeneration = generation
    const promise = readProductionConfirmation(url).then(value => {
      if (observedGeneration === generation) cachedConfirmation = { url, value }
      return value
    })
    const entry = { url, generation: observedGeneration, promise }
    pendingConfirmation = entry
    const clear = () => { if (pendingConfirmation === entry) pendingConfirmation = undefined }
    promise.then(clear, clear)
    return promise
  }

  const read = async (selection: CatalogSelection = {}): Promise<NpmCatalogRevision | undefined> => {
    assertCatalogSelection(selection)
    const selectionKey = canonicalCatalogSelectionKey(selection)
    if (config.productionArchive) {
      if (pinnedVersion || selection.mainCandidateIds?.length || selection.promotionIds?.length) {
        throw new Error('confirmed production archives do not consume candidate admission or pinned source catalogs')
      }
      const { productionArchive: _, ...source } = config
      const observedGeneration = generation
      const [confirmation, head] = await Promise.all([readConfirmation(config.productionArchive), discover(source)])
      if (!head) throw new Error('production source publication metadata is unavailable')
      const headIdentity = JSON.stringify(head)
      if (cachedHead !== headIdentity) { cachedHead = headIdentity; cached.clear() }
      const cacheKey = JSON.stringify([confirmation.id, headIdentity, extraConfirmedReleases(confirmation.catalog, selection.releases)])
      const previous = cached.get(cacheKey)
      if (previous) { cached.delete(cacheKey); cached.set(cacheKey, previous); return previous }
      const projectionKey = `${observedGeneration}:${cacheKey}`
      const inFlight = pendingProjections.get(projectionKey)
      if (inFlight) return inFlight
      const task = readConfirmedCatalog(
        config,
        pinnedVersion,
        selection,
        (src, selected) => readCatalogAtHead(
          src,
          head,
          undefined,
          selected,
          (id, reference) => records.read(src, id, reference),
          pointer => commits.read(src, pointer),
          { skipCheck: true },
        ),
        () => Promise.resolve(confirmation),
      ).then(value => {
        if (observedGeneration === generation && cachedHead === headIdentity) {
          cached.set(cacheKey, value)
          if (cached.size > 8) cached.delete(cached.keys().next().value!)
        }
        return value
      })
      pendingProjections.set(projectionKey, task)
      try { return await task } finally { if (pendingProjections.get(projectionKey) === task) pendingProjections.delete(projectionKey) }
    }
    const observedGeneration = generation
    const head = await discover(config)
    if (!head) {
      if (pinnedVersion) throw new Error('pinned catalog is not part of committed publication history')
      return undefined
    }
    const identity = JSON.stringify(head)
    if (cachedHead !== identity) { cachedHead = identity; cached.clear() }
    const previous = cached.get(selectionKey)
    if (previous) { cached.delete(selectionKey); cached.set(selectionKey, previous); return previous }
    const projectionKey = `${observedGeneration}:${identity}:${selectionKey}`
    const inFlight = pendingProjections.get(projectionKey)
    if (inFlight) return inFlight
    const task = readCatalogAtHead(
      config,
      head,
      pinnedVersion,
      selection,
      (id, reference) => records.read(config, id, reference),
      pointer => commits.read(config, pointer),
    ).then(value => {
      if (observedGeneration === generation && cachedHead === identity) {
        cached.set(selectionKey, value)
        if (cached.size > 8) cached.delete(cached.keys().next().value!)
      }
      return value
    })
    pendingProjections.set(projectionKey, task)
    try { return await task } finally { if (pendingProjections.get(projectionKey) === task) pendingProjections.delete(projectionKey) }
  }
  return Object.assign(read, {
    invalidate() {
      generation++
      cachedHead = undefined
      verifiedContractRegistry = undefined
      cached.clear()
      pendingProjections.clear()
      pendingDiscover = undefined
      cachedConfirmation = undefined
      pendingConfirmation = undefined
      commits.invalidate()
      records.invalidate()
    },
  })
}

export async function fetchNpmCatalogHistory(config: NpmArtifactRegistry, options: { limit: number; cursor?: CatalogHistoryCursor }) {
  const head = await discoverBoundedCatalog(config)
  if (!head) throw new Error('bounded catalog history is not initialized')
  return pageBoundedCatalog(config, head, options)
}

export async function fetchNpmComponentHistory(config: NpmArtifactRegistry, componentId: string,
  options: { limit: number; snapshot?: string; cursor?: ComponentHistoryCursor }) {
  const head = await discoverBoundedCatalog(config)
  if (!head) throw new Error('bounded component history is not initialized')
  const captured = await captureBoundedCatalog(config, head, options.cursor?.snapshot ?? options.snapshot)
  const page = await pageBoundedComponent(config, captured, componentId, options)
  checkedCatalog(page.catalog)
  return page
}

export async function readNpmComponentHistory(config: NpmArtifactRegistry, snapshot: NpmCatalogRevision, componentIds: string[]) {
  if (!snapshot.bounded) throw new Error('component history requires a bounded catalog snapshot')
  const catalog: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: snapshot.catalog.revision, releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
  let bytes = 0, facts = 0
  const load = catalogArchiveReader((id, reference) => readCatalogArchive(config, id, reference))
  for (const componentId of new Set(componentIds)) {
    let cursor: ComponentHistoryCursor | undefined
    do {
      const page = await pageBoundedComponent(config, snapshot.bounded, componentId, { limit: 100, ...(cursor ? { cursor } : {}) }, load)
      checkedCatalog(page.catalog)
      bytes += Buffer.byteLength(JSON.stringify(page.catalog)); facts += Object.keys(page.catalog.releases[componentId] ?? {}).length
      if (bytes > 512 * 1024 * 1024 || facts > 100_000) throw new Error('selected component history exceeds read budget')
      Object.assign(catalog.releases[componentId] ??= {}, page.catalog.releases[componentId])
      if (page.catalog.withdrawn?.length) (catalog.withdrawn ??= []).push(...page.catalog.withdrawn)
      cursor = page.next
    } while (cursor)
  }
  return catalog
}

function mergePublicationCatalog(base: ReleaseCatalogSnapshot, proposed: ReleaseCatalogSnapshot, current: ReleaseCatalogSnapshot): ReleaseCatalogSnapshot {
  preservePublishedHistory(base, proposed)
  if (JSON.stringify(base.environmentReleases) !== JSON.stringify(proposed.environmentReleases)) throw new Error('environment admission requires a fresh catalog transaction')
  const merged = structuredClone(current)
  for (const key of ['releases', 'features'] as const) for (const [id, versions] of Object.entries(proposed[key])) {
    for (const [version, value] of Object.entries(versions)) {
      if (JSON.stringify(base[key][id]?.[version]) === JSON.stringify(value)) continue
      const present = merged[key][id]?.[version]
      if (present && JSON.stringify(present) !== JSON.stringify(value)) throw new Error(`concurrent publication conflicts at ${id}@${version}`)
      ;(merged[key][id] ??= {})[version] = value as never
    }
  }
  for (const key of ['platform', 'bootstrap', 'combinations'] as const) for (const [id, value] of Object.entries(proposed[key])) {
    if (JSON.stringify(base[key][id]) === JSON.stringify(value)) continue
    const present = merged[key][id]
    if (present && JSON.stringify(present) !== JSON.stringify(value)) throw new Error(`concurrent publication conflicts at ${key}/${id}`)
    if (key === 'combinations') {
      const combination = value as ReleaseCombination
      if (combination.members.some(member => (current.withdrawn ?? []).some(item => (combination.schemaVersion === 2 || item.channel === combination.channel)
        && item.componentId === member.componentId && item.version === member.version))) throw new Error('concurrent withdrawal conflicts with publication')
    }
    ;(merged[key] as Record<string, unknown>)[id] = value
  }
  if (JSON.stringify(proposed.withdrawn ?? []) !== JSON.stringify(base.withdrawn ?? [])) throw new Error('concurrent withdrawal requires a fresh selection')
  return merged
}

async function commitBoundedPublication(config: NpmArtifactRegistry, input: { previous?: NpmCatalogRevision; catalog: ReleaseCatalogSnapshot; mergeUnrelated?: boolean }): Promise<NpmCatalogRevision> {
  if (input.previous && !input.previous.bounded) throw new CatalogContentionError('catalog representation changed; use explicit legacy audit and migration')
  const paths = catalogFacts(input.catalog).map(fact => fact.path)
  for (let contention = 0; contention < 3; contention++) {
    const head = await discoverBoundedCatalog(config)
    if (!head && input.previous) throw new Error('bounded catalog discovery disappeared')
    const bounded = head ? await captureBoundedCatalog(config, head) : undefined
    const initial: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
    const readArchive = catalogArchiveReader((id, reference) => readCatalogArchive(config, id, reference))
    const readCurrent = async () => head && bounded ? { reference: head.reference, generation: head.generation,
      catalog: await projectBoundedCatalog(config, bounded, paths, { includeCurrent: false }, readArchive), bounded } : undefined
    const changed = head?.id !== input.previous?.bounded?.pointer.id
    if (changed && !input.mergeUnrelated) throw new CatalogContentionError('publication catalog changed; refresh the frozen publication plan')
    const current = changed ? await readCurrent() : undefined
    const catalog = changed ? mergePublicationCatalog(input.previous?.catalog ?? initial, input.catalog, current!.catalog) : input.catalog
    checkedCatalog(catalog)
    const previousReleases = (input.previous?.catalog ?? initial).releases
    for (const [componentId, versions] of Object.entries(input.catalog.releases)) {
      for (const [version, raw] of Object.entries(versions)) {
        if (isDeepStrictEqual(previousReleases[componentId]?.[version], raw)) continue
        checkReleaseUiMetadata({ ...(raw as ReleaseManifest), componentId, hostApi: (raw as ReleaseManifest).hostApi })
        checkedDependencyDeclarations((raw as ReleaseManifest).dependencies, componentId)
      }
    }
    preservePublishedHistory(input.previous?.catalog ?? initial, input.catalog)
    try {
      const prepared = await prepareBoundedCatalog(config, { previous: bounded, changes: catalogFacts(catalog), readArchive })
      if (prepared.pointer.id === head?.id) return current ?? (await readCurrent())!
      await submitBoundedCatalog(config, prepared)
      return { reference: prepared.pointer.reference, generation: prepared.pointer.generation, bounded: prepared,
        ...(head ? { previousRevision: head.id } : {}), catalog: await projectBoundedCatalog(config, prepared, paths, { includeCurrent: false }, readArchive) }
    } catch (error) {
      if ((error as { code?: string }).code !== 'E409' || contention === 2) throw error
      if (!input.mergeUnrelated) throw new CatalogContentionError('publication catalog changed; retain the frozen publication plan', { cause: error })
      let latest = await discoverBoundedCatalog(config)
      for (let observation = 0; observation < 8 && latest?.id === head?.id; observation++) {
        await delay(250); latest = await discoverBoundedCatalog(config)
      }
      if (latest?.id === head?.id) throw error
    }
  }
  throw new Error('publication catalog contention exhausted')
}

export async function commitNpmReleaseCatalog(config: NpmArtifactRegistry, input: { previous?: NpmCatalogRevision; catalog: ReleaseCatalogSnapshot; mergeUnrelated?: boolean }): Promise<NpmCatalogRevision> {
  return config.observe.run('publication.catalog.commit', {}, async operation => {
    const result = await commitBoundedPublication(config, input)
    operation.event('publication.catalog.committed', { revision: result.catalog.revision, generation: result.generation, components: Object.keys(result.catalog.releases).length })
    return result
  })
}
