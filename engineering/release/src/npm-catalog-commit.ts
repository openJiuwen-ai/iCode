// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { catalogResponse } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-discovery.cjs'
import { mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { publishNpmArtifact, npmRegistryOptions, readNpmArtifactReference, type NpmArtifactRef, type NpmArtifactRegistry } from './npm-artifacts.js'
import { publishCatalogArchive, readCatalogArchive } from './npm-catalog-records.js'
import { transitionCatalog } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-transition.cjs'
import { checkedCatalogCommitPointer, type CatalogCommit, type CatalogCommitPointer, type CatalogFact } from '../registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { readNpmCatalogCommit, type BoundedCatalogRevision } from './npm-catalog-batches.js'

export async function prepareBoundedCatalog(config: NpmArtifactRegistry, input: {
  previous?: BoundedCatalogRevision; changes: CatalogFact[]; migration?: { version: string; revision: string }
  readArchive?: (id: string, reference: NpmArtifactRef) => Promise<Buffer>
}): Promise<BoundedCatalogRevision> {
  const load = input.readArchive ?? ((id: string, reference: NpmArtifactRef) => readCatalogArchive(config, id, reference))
  const transition = await transitionCatalog({ previous: input.previous?.commit, pointer: input.previous?.pointer, changes: input.changes,
    load, save: (id, bytes) => publishCatalogArchive(config, id, bytes) })
  if (!transition.changes.length && input.previous) return input.previous
  const generation = (input.previous?.pointer.generation ?? 0) + 1
  if (!Number.isSafeInteger(generation)) throw new Error('publication catalog generation exhausted')
  const commit: CatalogCommit = { schemaVersion: 4, generation, previous: input.previous?.pointer ?? null, ...transition,
    changes: transition.changes.map(fact => ({ path: fact.path, valueSha256: createHash('sha256').update(JSON.stringify(fact.value)).digest('hex') })),
    ...(input.migration ? { migration: input.migration, changes: [] } : {}) }
  const bytes = Buffer.from(JSON.stringify(commit)), id = createHash('sha256').update(bytes).digest('hex')
  if (bytes.length > 8 * 1024 * 1024) throw new Error('npm catalog commit exceeds snapshot budget')
  const metadata = { kind: 'installation' as const, componentId: `catalog-commit-${id}`, version: `0.0.0-c${id}`, platform: 'universal', filename: 'catalog.json' }
  const name = `@icode-teams/installation-${metadata.componentId}`
  const retained = async (): Promise<BoundedCatalogRevision | undefined> => {
    let manifest
    try { manifest = await readNpmArtifactReference(config, name, metadata.version) }
    catch (error) { if (['E404', 'ETARGET'].includes((error as { code?: string }).code ?? '')) return undefined; throw error }
    const pointer: CatalogCommitPointer = { id, generation, reference: { ...manifest, releaseFormat: 2 } }
    const stored = await readNpmCatalogCommit(config, pointer)
    if (JSON.stringify(stored) !== JSON.stringify(commit)) throw new Error('existing catalog commit differs')
    return { pointer, commit: stored }
  }
  const previous = await retained()
  if (previous) return previous
  const root = await mkdtemp(join(tmpdir(), 'teams-bounded-catalog-'))
  try {
    const source = join(root, 'catalog.json'); await writeFile(source, bytes)
    try {
      const reference = await publishNpmArtifact(config, { source, metadata, catalogStorage: 'batches-v1' })
      return { pointer: { id, generation, reference }, commit }
    } catch (error) {
      if ((error as { code?: string }).code !== 'E409') throw error
      const winner = await retained()
      if (!winner) throw error
      return winner
    }
  } finally { await rm(root, { recursive: true, force: true }) }
}

export async function submitBoundedCatalog(config: NpmArtifactRegistry, captured: BoundedCatalogRevision): Promise<void> {
  const token = config.githubOidcToken ? await config.githubOidcToken() : undefined
  const response = await fetch(new URL('-/teams-publication-head', npmRegistryOptions(config).registry), { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json', ...(config.token ? { authorization: `Bearer ${config.token}` } : {}), ...(token ? { 'x-teams-github-oidc': token } : {}) },
    body: JSON.stringify({ expectedHead: captured.commit.previous, commit: captured.pointer }) })
  const body = await catalogResponse(response) as { schemaVersion?: unknown; head?: unknown; error?: unknown }
  if (!response.ok) throw Object.assign(new Error(`catalog commit rejected (${response.status}): ${String(body.error)}`), { code: `E${response.status}` })
  if (body.schemaVersion !== 1 || JSON.stringify(body.head) !== JSON.stringify(captured.pointer)) throw new Error('catalog commit receipt differs')
}


export async function persistCatalogTransaction(config: NpmArtifactRegistry, file: string, captured: BoundedCatalogRevision): Promise<void> {
  try { await readFile(file); throw new Error('catalog transaction file already exists; resume the original transaction') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const value = { schemaVersion: 1, registry: npmRegistryOptions(config).registry, commit: captured.pointer }
  const temporary = `${file}.${randomUUID()}.tmp`, handle = await open(temporary, 'wx', 0o600)
  try {
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await rename(temporary, file)
    const parent = await open(dirname(file), 'r')
    try { await parent.sync() } finally { await parent.close() }
  } finally { await rm(temporary, { force: true }) }
}
export async function resumeCatalogTransaction(config: NpmArtifactRegistry, file: string): Promise<BoundedCatalogRevision> {
  const bytes = await readFile(file)
  if (bytes.length > 16 * 1024) throw new Error('catalog recovery handle exceeds pointer budget')
  const value = JSON.parse(bytes.toString('utf8'))
  if (!value || Object.keys(value).sort().join() !== 'commit,registry,schemaVersion' || value.schemaVersion !== 1
    || value.registry !== npmRegistryOptions(config).registry) throw new Error('catalog recovery handle identity differs')
  const pointer = checkedCatalogCommitPointer(value.commit)
  const commit = await readNpmCatalogCommit(config, pointer)
  if (!commit.migration) throw new Error('migration recovery handle does not identify a migration')
  await submitBoundedCatalog(config, { pointer, commit })
  return { pointer, commit }
}
