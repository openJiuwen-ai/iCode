// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientInstallPlatform } from '../contracts/client-install.js'
import { verifyClientInstallCatalog } from '../src/client-install-catalog.js'
import { buildReleaseCatalog } from '../src/release-catalog.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'

export async function clientInstallCatalog(releaseRoot: string, publicDirectory: string, target: ClientInstallPlatform, evidence: { journalDirectory?: string } = {}, captured?: ReleaseCatalogSnapshot) {
  const journal = operationJournal(evidence.journalDirectory ?? join(releaseRoot, '..', 'logs/catalog-operations'))
  const telemetry = setupTelemetry({ serviceName: 'archive-publication', record: record => journal.record(record) })
  try { return await telemetry.observe.run('publication.install.catalog', { platform: target }, async operation => {
    const snapshot = captured ?? await buildReleaseCatalog(releaseRoot, evidence)
    await mkdir(publicDirectory, { recursive: true })
    const result = { ...snapshot, revision: createHash('sha256').update(JSON.stringify({ teams: snapshot.revision })).digest('hex'),
      install: await verifyClientInstallCatalog(snapshot, publicDirectory, [], evidence) }
    operation.event('publication.install.catalog_ready', { platform: target, runtimes: 0, artifacts: Object.keys(result.install.artifacts).length, catalogRevision: result.revision })
    return result
  }) } finally { await telemetry.shutdown(); await journal.close() }
}
