// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { clientPlatformIds } from '../contracts/client-platform.js'
import { discoverCatalogHead } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-discovery.cjs'
import { checkedReleaseCombination } from './release-combination.js'
import { checkedNpmArtifactRef, readNpmInstallationArtifact, npmRegistryOptions, type NpmArtifactRegistry, type NpmArtifactRef } from './npm-artifacts.js'
import { readCatalogArchive } from './npm-catalog-records.js'
import { catalogTree, catalogTreeKey, catalogArchiveReader } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import { checkedCatalogCommit, checkedCatalogCommitPointer, readCatalogProjection, readComponentHistoryPage,
  type CatalogCommit, type CatalogCommitPointer } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'

export interface BoundedCatalogRevision { pointer: CatalogCommitPointer; commit: CatalogCommit }
export interface CatalogHistoryCursor { kind: 'combinations'; snapshot: string; before: number }
interface CatalogCommitHistoryCursor { kind: 'commits'; snapshot: string; before: number }

export async function discoverBoundedCatalog(config: NpmArtifactRegistry, options?: { contractVerified?: boolean }): Promise<CatalogCommitPointer | undefined> {
  const registry = npmRegistryOptions(config).registry
  const pointer = await discoverCatalogHead(registry, config.token, options)
  if (pointer) checkedNpmArtifactRef(pointer.reference, registry)
  return pointer
}

export async function readNpmCatalogCommit(config: NpmArtifactRegistry, pointer: CatalogCommitPointer): Promise<CatalogCommit> {
  checkedCatalogCommitPointer(pointer)
  checkedNpmArtifactRef(pointer.reference, npmRegistryOptions(config).registry)
  const artifact = await readNpmInstallationArtifact(config, pointer.reference, 8 * 1024 * 1024)
  const expected = { kind: 'installation', componentId: `catalog-commit-${pointer.id}`, version: pointer.reference.version, platform: 'universal', filename: 'catalog.json' }
  if (JSON.stringify(artifact.metadata) !== JSON.stringify(expected)) throw new Error('catalog commit package metadata differs')
  return checkedCatalogCommit(pointer, artifact.bytes)
}

export async function captureBoundedCatalog(
  config: NpmArtifactRegistry,
  head: CatalogCommitPointer,
  pinnedVersion?: string,
  readCommit: (pointer: CatalogCommitPointer) => Promise<CatalogCommit> = pointer => readNpmCatalogCommit(config, pointer),
  readArchive: (id: string, reference: NpmArtifactRef) => Promise<Buffer> = (id, reference) => readCatalogArchive(config, id, reference),
): Promise<BoundedCatalogRevision> {
  const current = await readCommit(head)
  if (pinnedVersion === undefined || pinnedVersion === head.reference.version) return { pointer: head, commit: current }
  const match = /^0\.0\.0-c([a-f0-9]{64})$/.exec(pinnedVersion)
  if (!match) throw new Error('invalid bounded catalog version')
  const tree = catalogTree(readArchive)
  const retained = await tree.get(current.root, catalogTreeKey(['$commits', match[1]!])) as { pointer?: unknown } | undefined
  if (!retained) throw new Error('pinned catalog is not part of committed publication history')
  const pointer = checkedCatalogCommitPointer(retained.pointer)
  if (pointer.reference.version !== pinnedVersion || pointer.generation >= head.generation) throw new Error('historical catalog identity differs')
  return { pointer, commit: await readCommit(pointer) }
}

export async function projectBoundedCatalog(config: NpmArtifactRegistry, captured: BoundedCatalogRevision, requested: string[][] = [],
  indexes: { includeCurrent?: boolean; currentComponentIds?: string[]; artifactDigests?: string[]; mainCombinationIds?: string[]; operationKeys?: string[]; productVersions?: Array<{ role: 'client' | 'server'; version: string }>; sourceRefs?: Array<{ ref: string; channel: 'prod' | 'test' }> } = {},
  readArchive = (id: string, reference: NpmArtifactRef) => readCatalogArchive(config, id, reference)) {
  const load = catalogArchiveReader(readArchive)
  const tree = catalogTree(load, undefined, { maxActiveLoads: 24 })
  const paths = [...requested]
  for (const product of indexes.productVersions ?? []) {
    const item = await tree.get(captured.commit.root, catalogTreeKey(['$productVersions', product.role, product.version])) as { path?: string[] } | undefined
    if (item !== undefined) {
      if (!Array.isArray(item.path)) throw new Error('invalid product version index')
      paths.push(item.path)
    }
  }
  for (const [namespace, identities] of [['$mainCombinations', indexes.mainCombinationIds], ['$operations', indexes.operationKeys]] as const) {
    for (const identity of identities ?? []) {
      const item = await tree.get(captured.commit.root, catalogTreeKey([namespace, identity])) as { path?: string[] } | undefined
      if (item !== undefined) {
        if (!Array.isArray(item.path)) throw new Error('invalid catalog semantic index')
        paths.push(item.path)
      }
    }
  }
  for (const digest of indexes.artifactDigests ?? []) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid selected artifact digest')
    for (const kind of ['release', 'official-install', 'bootstrap', ...clientPlatformIds.map(id => `official-${id}`)]) {
      const item = await tree.get(captured.commit.root, catalogTreeKey(['$artifactDigests', digest, kind])) as { path?: string[] } | undefined
      if (item !== undefined) {
        if (!Array.isArray(item.path)) throw new Error('invalid catalog artifact index')
        paths.push(item.path)
      }
    }
  }
  for (const source of indexes.sourceRefs ?? []) for (const channel of [source.channel, 'unscoped']) {
    const item = await tree.get(captured.commit.root, catalogTreeKey(['$sourceCombination', channel, source.ref])) as { path?: string[] } | undefined
    if (item !== undefined) {
      if (!Array.isArray(item.path)) throw new Error('invalid catalog source index')
      paths.push(item.path)
    }
  }
  const selected = indexes.currentComponentIds === undefined ? undefined : new Set(indexes.currentComponentIds)
  const current = indexes.includeCurrent === false ? {} : selected ? Object.fromEntries(Object.entries(captured.commit.current).filter(([, path]) =>
    path[0] === 'combinations' || path[0] === 'releases' && selected.has(path[1]!)
      || ['platform', 'bootstrap'].includes(path[0]!) && selected.has(path[0]!))) : captured.commit.current
  return readCatalogProjection({ ...captured.commit, current }, captured.pointer.id, load, paths, { maxActiveLoads: 24 })
}

export async function pageBoundedCatalogCommits(config: NpmArtifactRegistry, head: CatalogCommitPointer,
  options: { limit: number; cursor?: CatalogCommitHistoryCursor }) {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new Error('catalog history page limit must be between 1 and 100')
  if (options.cursor && options.cursor.kind !== 'commits') throw new Error('invalid catalog history cursor kind')
  const captured = await captureBoundedCatalog(config, head, options.cursor?.snapshot)
  const before = options.cursor?.before ?? captured.pointer.generation + 1
  if (!Number.isSafeInteger(before) || before < 2 || before > captured.pointer.generation + 1) throw new Error('invalid catalog history cursor')
  const tree = catalogTree((id, reference) => readCatalogArchive(config, id, reference))
  const entries: CatalogCommitPointer[] = []
  let generation = before - 1
  for (; generation > 0 && entries.length < options.limit; generation--) {
    if (generation === captured.pointer.generation) entries.push(captured.pointer)
    else {
      const item = await tree.get(captured.commit.root, catalogTreeKey(['$generations', String(generation)])) as { pointer?: unknown } | undefined
      if (!item) throw new Error('committed catalog history entry is missing')
      const pointer = checkedCatalogCommitPointer(item.pointer)
      if (pointer.generation !== generation) throw new Error('catalog history generation differs')
      checkedNpmArtifactRef(pointer.reference, npmRegistryOptions(config).registry)
      entries.push(pointer)
    }
  }
  return { snapshot: captured.pointer.reference.version, entries,
    ...(generation > 0 ? { next: { kind: 'commits' as const, snapshot: captured.pointer.reference.version, before: generation + 1 } } : {}) }
}


export async function pageBoundedCatalog(config: NpmArtifactRegistry, head: CatalogCommitPointer,
  options: { limit: number; cursor?: CatalogHistoryCursor }) {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new Error('catalog history page limit must be between 1 and 100')
  if (options.cursor && options.cursor.kind !== 'combinations') throw new Error('invalid catalog history cursor kind')
  const captured = await captureBoundedCatalog(config, head, options.cursor?.snapshot)
  const before = options.cursor?.before ?? captured.commit.combinationCount + 1
  if (!Number.isSafeInteger(before) || before < 1 || before > captured.commit.combinationCount + 1) throw new Error('invalid catalog batch history cursor')
  const tree = catalogTree((id, reference) => readCatalogArchive(config, id, reference))
  const entries: import('../contracts/release-combination.js').ReleaseCombination[] = []
  let sequence = before - 1
  for (; sequence > 0 && entries.length < options.limit; sequence--) {
    const entry = await tree.get(captured.commit.root, catalogTreeKey(['$combinations', String(sequence)])) as { path?: string[] } | undefined
    if (!entry || entry.path?.length !== 2 || entry.path[0] !== 'combinations') throw new Error('committed batch history entry is missing or invalid')
    const combination = checkedReleaseCombination(await tree.get(captured.commit.root, catalogTreeKey(entry.path)))
    if (combination.id !== entry.path[1]) throw new Error('catalog batch history identity differs')
    entries.push(combination)
  }
  return { snapshot: captured.pointer.reference.version, entries,
    ...(sequence > 0 ? { next: { kind: 'combinations' as const, snapshot: captured.pointer.reference.version, before: sequence + 1 } } : {}) }
}

export interface ComponentHistoryCursor { kind: 'component'; snapshot: string; componentId: string; before: number }
export async function pageBoundedComponent(config: NpmArtifactRegistry, captured: BoundedCatalogRevision, componentId: string,
  options: { limit: number; cursor?: ComponentHistoryCursor },
  load = (id: string, reference: import('../contracts/artifacts.js').NpmArtifactRef) => readCatalogArchive(config, id, reference)) {
  if (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 100) throw new Error('component history page limit must be between 1 and 100')
  if (options.cursor && (options.cursor.kind !== 'component' || options.cursor.componentId !== componentId
    || options.cursor.snapshot !== captured.pointer.reference.version)) throw new Error('invalid component history cursor identity')
  const page = await readComponentHistoryPage(captured.commit, captured.pointer.id, componentId,
    load, { limit: options.limit, before: options.cursor?.before })
  return { snapshot: captured.pointer.reference.version, catalog: page.catalog,
    ...(page.nextBefore ? { next: { kind: 'component' as const, snapshot: captured.pointer.reference.version, componentId, before: page.nextBefore } } : {}) }
}
