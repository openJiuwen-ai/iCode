// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createTarArchive as create } from '../../../../framework/shared/archive/safe-tar.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import type { NpmArtifactRef, NpmArtifactRegistry } from '../../../release/src/npm-artifacts.js'
import type { CatalogRecordIndex } from '../../../release/registry/plugins/verdaccio-teams-publish-guard/catalog-records.cjs'
import { publishCatalogArchive } from '../../../release/src/npm-catalog-records.js'
import { sha256 } from '../../../release/src/releases.js'

export interface LegacyCatalogRevision {
  reference: NpmArtifactRef
  generation: number
  catalog: ReleaseCatalogSnapshot
  previousRevision?: string
  recordIndex?: CatalogRecordIndex
}

export async function seedLegacyCatalog(fixture: { root: string; config: NpmArtifactRegistry }, catalog: ReleaseCatalogSnapshot,
  options: { previous?: LegacyCatalogRevision; storage?: 'inline' | 'records'; committed?: boolean; generation?: number } = {}): Promise<LegacyCatalogRevision> {
  const name = '@icode-teams/installation-publication-catalog-v2', generation = options.generation ?? (options.previous?.generation ?? 0) + 1, version = `0.0.${generation}`
  const payload = { schemaVersion: options.storage === 'records' ? 3 : 2, generation,
    ...(options.previous ? { previousRevision: options.previous.catalog.revision } : {}),
    ...(options.storage === 'records' ? await writeCatalogRecords(fixture.config, catalog) : { catalog: structuredClone(catalog) }) }
  payload.catalog.revision = sha256(Buffer.from(JSON.stringify({ ...payload, catalog: { ...payload.catalog, revision: '' } })))
  const bytes = Buffer.from(JSON.stringify(payload)), scratch = join(fixture.root, `legacy-fixture-${generation}`), directory = join(fixture.root, 'storage', name)
  await mkdir(join(scratch, 'package', 'payload'), { recursive: true }); await mkdir(directory, { recursive: true })
  const metadata = { kind: 'installation', componentId: 'publication-catalog-v2', version, platform: 'universal', filename: 'catalog.json' }
  const manifest = { name, version, teamsArtifact: { schemaVersion: 1, releaseFormat: 2, metadata, files: [{ path: 'catalog.json', sha256: sha256(bytes), mode: 420 }] } }
  await writeFile(join(scratch, 'package', 'package.json'), JSON.stringify(manifest)); await writeFile(join(scratch, 'package', 'payload', 'catalog.json'), bytes)
  const filename = `installation-publication-catalog-v2-${version}.tgz`, file = join(directory, filename)
  await create({ cwd: scratch, file, gzip: true, portable: true }, ['package'])
  const packed = await readFile(file), integrity = `sha512-${createHash('sha512').update(packed).digest('base64')}`
  const reference = { registry: fixture.config.registry, name, version, integrity, tarball: `${fixture.config.registry}${name}/-/${filename}` }
  let packument: any = { name, versions: {}, 'dist-tags': {}, _attachments: {}, _distfiles: {} }
  try { packument = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  packument.versions[version] = { ...manifest, dist: { integrity, shasum: createHash('sha1').update(packed).digest('hex'), tarball: reference.tarball } }
  if (options.committed !== false) packument['dist-tags']['teams-current'] = version
  await writeFile(join(directory, 'package.json'), JSON.stringify(packument)); await rm(scratch, { recursive: true })
  return { reference, generation, catalog: { ...catalog, revision: payload.catalog.revision }, ...(options.previous ? { previousRevision: options.previous.catalog.revision } : {}),
    ...(payload.schemaVersion === 3 ? { recordIndex: payload as LegacyCatalogRevision['recordIndex'] } : {}) }
}

async function writeCatalogRecords(config: NpmArtifactRegistry, catalog: ReleaseCatalogSnapshot) {
  const result = legacyRecordFixture(catalog)
  let cursor = 0
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(4, result.batches.length) }, async () => {
    while (cursor < result.batches.length) {
      const batch = result.batches[cursor++]!
      result.archives[batch.id] = await publishCatalogArchive(config, batch.id, batch.bytes)
    }
  }))
  const failed = outcomes.find(item => item.status === 'rejected')
  if (failed?.status === 'rejected') throw failed.reason
  return { catalog: result.catalog, archives: Object.fromEntries(Object.entries(result.archives).sort(([a], [b]) => a.localeCompare(b))) }
}

export function legacyRecordFixture(catalog: ReleaseCatalogSnapshot) {
  const index = structuredClone(catalog), batches: Array<{ id: string; bytes: Buffer }> = []
  const archives: Record<string, any> = {}
  let records: Record<string, unknown> = {}, paths: Array<{ parent: any; key: string | number; id: string }> = [], size = 0
  const flush = () => {
    if (!paths.length) return
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, records })), archive = sha256(bytes)
    batches.push({ id: archive, bytes })
    for (const { parent, key, id } of paths) parent[key] = { archive, id }
    records = {}; paths = []; size = 0
  }
  const add = (parent: any, key: string | number, path: Array<string | number>) => {
    const body = { path, value: parent[key] }, encoded = JSON.stringify(body), id = sha256(Buffer.from(encoded))
    if (size + Buffer.byteLength(encoded) > 4 * 1024 * 1024) flush()
    records[id] = body; paths.push({ parent, key, id }); size += Buffer.byteLength(encoded)
  }
  for (const section of ['releases', 'platform', 'bootstrap', 'features', 'combinations', 'environmentReleases', 'withdrawn', 'install'] as const) {
    if (section === 'install') { if (index.install !== undefined) add(index, section, [section]); continue }
    for (const [key, value] of Object.entries(index[section] ?? {})) {
      if (['releases', 'features', 'environmentReleases'].includes(section)) {
        for (const version of Object.keys(value)) add(value, version, [section, key, version])
      } else add(index[section], key, [section, section === 'withdrawn' ? Number(key) : key])
    }
  }
  flush()
  return { catalog: index, archives, batches }
}
