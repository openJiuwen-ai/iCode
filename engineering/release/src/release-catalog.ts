// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { batchComponentVersion, checkedPublicationBatch, verifyHistoricalMember } from './publication-batch.js'
import { checkedReleaseCombination } from './release-combination.js'
import type { ReleaseCombination } from '../contracts/release-combination.js'
import type { ClientInstallCatalog } from '../contracts/client-install-catalog.js'
import { readFile, readdir, lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedFeatureRelease } from './features.js'
import { sha256 } from './releases.js'
import type { ReleaseWithdrawal } from '../contracts/artifacts.js'

export async function buildReleaseCatalog(root: string, options: { journalDirectory?: string; metadataOnly?: boolean } = {}): Promise<ReleaseCatalogSnapshot> {
  const journal = operationJournal(options.journalDirectory ?? join(root, '..', 'logs/catalog-operations'))
  const telemetry = setupTelemetry({ serviceName: 'archive-publication', record: record => journal.record(record) })
  try { return await telemetry.observe.run('publication.catalog', {}, async operation => {
    const batchRoot = join(root, '..', 'batches')
    let names: string[]
    try { names = await readdir(batchRoot) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; names = [] }
    if (names.some(name => !/^[a-f0-9]{64}\.json(?:\.pending)?$/.test(name))) throw new Error('invalid batch marker name')
    const committed = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).sort()
    const snapshot: ReleaseCatalogSnapshot = { schemaVersion: 2, revision: sha256(Buffer.from(JSON.stringify(committed))), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} }
    const seen = new Map<string, string>()
    const verifiedMembers = new Set<string>()
    for (const name of committed) {
      const info = await lstat(join(batchRoot, name))
      if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error('invalid batch marker file')
      const bytes = await readFile(join(batchRoot, name))
      if (sha256(bytes) !== name.slice(0, -5)) throw new Error('publication batch digest mismatch')
      const batch = checkedPublicationBatch(JSON.parse(bytes.toString('utf8')))
      if (batch.combination) {
        const combination = checkedReleaseCombination(batch.combination)
        if (snapshot.combinations[combination.id]) throw new Error('duplicate release combination identity')
        for (const member of combination.members) if (member.publicationBatch) {
          const key = JSON.stringify(member)
          if (!verifiedMembers.has(key)) {
            await verifyHistoricalMember(join(root, '..'), member, { metadataOnly: options.metadataOnly })
            verifiedMembers.add(key)
          }
        }
        snapshot.combinations[combination.id] = combination
      }
      for (const file of batch.files) {
        const id = batch.components.find(id => file.path === `releases/${id}/${batchComponentVersion(batch, id)}/${id === 'platform' ? 'bom.json' : 'manifest.json'}`)
        if (!id) continue
        const previous = seen.get(file.path)
        if (previous && previous !== file.sha256) throw new Error('conflicting committed release metadata')
        if (previous) continue
        seen.set(file.path, file.sha256)
        const release = batchComponentVersion(batch, id)
        const contents = await readFile(join(root, file.path.slice('releases/'.length)))
        if (contents.length !== file.size || sha256(contents) !== file.sha256) throw new Error('committed release metadata checksum mismatch')
        const raw = JSON.parse(contents.toString('utf8'))
        if (id === 'platform') snapshot.platform[release] = raw
        else if (id === 'bootstrap') snapshot.bootstrap[release] = raw
        else if (id.startsWith('features/')) {
          const manifest = checkedFeatureRelease(raw)
          if (!options.metadataOnly && sha256(await readFile(join(root, id, release, manifest.contract.artifact))) !== manifest.contract.sha256) throw new Error('feature contract sha256 mismatch')
          const versions = snapshot.features[id.slice(9)] ??= {}
          versions[release] = raw
        }
        else (snapshot.releases[id] ??= {})[release] = raw
      }
    }
    operation.event('publication.catalog.read', { revision: snapshot.revision, batches: committed.length, components: Object.keys(snapshot.releases).length, platforms: Object.keys(snapshot.platform).length })
    return snapshot
  }) } finally { await telemetry.shutdown(); await journal.close() }
}

export function shareInFlightCatalog(fetchCatalog: () => Promise<ReleaseCatalogSnapshot>): (() => Promise<ReleaseCatalogSnapshot>) & { invalidate(): void } {
  const load = shareInFlightCatalogRequests(fetchCatalog, () => '')
  return Object.assign(() => load(undefined), { invalidate: load.invalidate })
}

export function shareInFlightCatalogRequests<Request>(fetchCatalog: (request: Request) => Promise<ReleaseCatalogSnapshot>, key: (request: Request) => string) {
  const inFlight = new Map<string, Promise<ReleaseCatalogSnapshot>>()
  const load = (request: Request) => {
    const identity = key(request)
    let pending = inFlight.get(identity)
    if (!pending) {
      pending = fetchCatalog(request).finally(() => { if (inFlight.get(identity) === pending) inFlight.delete(identity) })
      inFlight.set(identity, pending)
    }
    return pending
  }
  return Object.assign(load, { invalidate() { inFlight.clear() } })
}
