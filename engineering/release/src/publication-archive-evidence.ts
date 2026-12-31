// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readPublicationEvidence, assertPublicationDocuments } from '../registry/plugins/verdaccio-teams-publish-guard/publication-evidence.cjs'
import type { MainCandidate } from '../contracts/main-candidate.js'
import type { NpmArtifactRegistry } from './npm-artifacts.js'
import { publishCatalogArchive, readCatalogArchive } from './npm-catalog-records.js'
import { sha256 } from './releases.js'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export async function archivePublicationEvidence(config: NpmArtifactRegistry, candidate: Omit<MainCandidate, 'id' | 'evidence'>,
  files: Record<'checks.json' | 'plan.json' | 'receipt.json' | 'source.tar.gz', Buffer>): Promise<NonNullable<MainCandidate['evidence']>> {
  execFileSync('python3', [fileURLToPath(new URL('../../testing/evidence_inputs.py', import.meta.url)), 'normalize'],
    { input: files['checks.json'], maxBuffer: 32 * 1024 * 1024, timeout: 120_000 })
  assertPublicationDocuments(files, candidate)
  const archive = async (value: unknown) => {
    const bytes = Buffer.from(JSON.stringify(value)), id = sha256(bytes)
    return { sha256: id, reference: await publishCatalogArchive(config, id, bytes) }
  }
  const entries = []
  let total = 0
  for (const name of ['checks.json', 'plan.json', 'receipt.json', 'source.tar.gz'] as const) {
    const bytes = files[name]
    total += bytes.length
    if (!bytes.length || total > 256 * 1024 * 1024 || name !== 'source.tar.gz' && bytes.length > 32 * 1024 * 1024) throw new Error('publication evidence exceeds archive budget')
    const chunks = []
    for (let offset = 0; offset < bytes.length; offset += 2 * 1024 * 1024) {
      chunks.push(await archive({ schemaVersion: 1, base64: bytes.subarray(offset, offset + 2 * 1024 * 1024).toString('base64') }))
    }
    entries.push({ name, size: bytes.length, sha256: sha256(bytes), chunks })
  }
  const reference = await archive({ schemaVersion: 1, sourceCommit: candidate.sourceCommit, checks: candidate.checks,
    publication: candidate.publication, files: entries })
  await readPublicationEvidence({ ...candidate, id: '0'.repeat(64), evidence: reference }, (id, ref) => readCatalogArchive(config, id, ref))
  return reference
}
