// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Server, IncomingMessage, ServerResponse } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import { catalogTree, catalogTreeKey } from '../../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/catalog-tree.cjs'
import type { CatalogCommit, CatalogCommitPointer } from '../../../../../engineering/release/registry/plugins/verdaccio-teams-publish-guard/catalog-batches.cjs'
import { publishNpmArtifact, type NpmArtifactRegistry, type NpmArtifactRef } from '../../../../../engineering/release/src/npm-artifacts.js'
import { publishCatalogArchive } from '../../../../../engineering/release/src/npm-catalog-records.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

export async function boundedCatalogDiscovery(server: Server, config: NpmArtifactRegistry, directory: string) {
  const response = await fetch(new URL('-/teams-publication-contract', config.registry))
  if (!response.ok) throw new Error('fixture publication contract is unavailable')
  const contract = await response.json() as Record<string, unknown>
  const original = server.listeners('request') as Array<(request: IncomingMessage, response: ServerResponse) => void>
  const records = new Map<string, Buffer>(), references = new Map<string, NpmArtifactRef>(), history: CatalogCommitPointer[] = []
  let head: CatalogCommitPointer | undefined
  server.removeAllListeners('request')
  server.on('request', (request, response) => {
    if (head && request.url === '/-/teams-publication-contract') {
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ ...contract, catalogDiscovery: 'batches-v1' })); return
    }
    if (head && request.url === '/-/teams-publication-head') {
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ schemaVersion: 1, storage: 'batches-v1', head })); return
    }
    for (const listener of original) listener.call(server, request, response)
  })
  const save = async (id: string, bytes: Buffer) => {
    if (references.has(id)) return references.get(id)!
    records.set(id, bytes)
    const reference = await publishCatalogArchive(config, id, bytes)
    references.set(id, reference)
    return reference
  }
  const tree = catalogTree(async id => {
    const bytes = records.get(id)
    if (!bytes) throw new Error('fixture catalog archive is missing')
    return bytes
  }, save)
  return async (catalog: ReleaseCatalogSnapshot, currentCandidateId: string) => {
    const entries: Array<{ key: string; value: unknown }> = []
    const add = (path: string[], value: unknown) => entries.push({ key: catalogTreeKey(path), value })
    for (const [id, versions] of Object.entries(catalog.releases)) for (const [version, release] of Object.entries(versions)) add(['releases', id, version], release)
    for (const [id, combination] of Object.entries(catalog.combinations)) add(['combinations', id], combination)
    for (const [id, candidate] of Object.entries(catalog.environmentReleases?.main ?? {})) add(['environmentReleases', 'main', id], candidate)
    for (const item of catalog.withdrawn ?? []) add(['withdrawn', item.channel, item.componentId, item.version], item)
    for (const pointer of history) add(['$commits', pointer.id], { pointer })
    const commit: CatalogCommit = { schemaVersion: 4, generation: history.length + 1, previous: head ?? null,
      root: await tree.putMany(null, entries), combinationCount: Object.keys(catalog.combinations).length, changes: [],
      current: { 'main/default': ['environmentReleases', 'main', currentCandidateId] } }
    const bytes = Buffer.from(JSON.stringify(commit)), id = sha256(bytes), source = join(directory, `bounded-commit-${id}.json`)
    await writeFile(source, bytes)
    const reference = await publishNpmArtifact(config, { source, metadata: { kind: 'installation', componentId: `catalog-commit-${id}`, version: `0.0.0-c${id}`, platform: 'universal', filename: 'catalog.json' } })
    head = { id, reference, generation: commit.generation }; history.push(head)
    return head
  }
}
