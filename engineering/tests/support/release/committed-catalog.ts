// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { batchBytes, batchRevision, type PublicationBatch } from '../../../release/src/publication-batch.js'
import { sha256 } from '../../../release/src/releases.js'
import type { ReleaseCombination } from '../../../release/contracts/release-combination.js'

export async function writeCommittedCatalogFixture(releases: string, version: string, components: string[], combination?: ReleaseCombination) {
  const files = await Promise.all(components.map(async id => {
    const name = id === 'platform' ? 'bom.json' : 'manifest.json'
    const bytes = await readFile(join(releases, id, version, name))
    return { path: `releases/${id}/${version}/${name}`, size: bytes.length, sha256: sha256(bytes) }
  }))
  const batch: PublicationBatch = { schemaVersion: 1, scope: combination?.scope ?? 'migration', version, sourceCommit: 'a'.repeat(40), components, files, ...(combination ? { combination } : {}) }
  const directory = join(releases, '..', 'batches')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, `${batchRevision(batch)}.json`), batchBytes(batch))
  return batchRevision(batch)
}
