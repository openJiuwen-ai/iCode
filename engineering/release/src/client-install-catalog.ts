// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { InstallRuntimeRelease, ClientInstallCatalog } from '../contracts/client-install-catalog.js'
import { operationJournal } from '../../../observability/telemetry/src/operation-journal.js'
import { setupTelemetry } from '../../../observability/telemetry/src/telemetry.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClientInstallPlatform } from '../contracts/client-install.js'
import { isClientInstallMaterial } from '../contracts/client-platform.js'
import type { ReleaseCatalogSnapshot } from '../contracts/catalog.js'

export async function verifyClientInstallCatalog(snapshot: ReleaseCatalogSnapshot, publicDirectory: string, runtimes: InstallRuntimeRelease[], evidence: { journalDirectory?: string } = {}): Promise<ClientInstallCatalog> {
  const journal = operationJournal(evidence.journalDirectory ?? join(publicDirectory, '..', 'logs/catalog-operations'))
  const telemetry = setupTelemetry({ serviceName: 'archive-publication', record: record => journal.record(record) })
  try { return await telemetry.observe.run('publication.install.verify', {}, async operation => {
  const artifacts: ClientInstallCatalog['artifacts'] = {}
  const verify = async (raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw new Error('invalid public artifact metadata')
    const { sha256: digest, size } = raw as { sha256?: unknown; size?: unknown }
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || !Number.isSafeInteger(size) || Number(size) <= 0) throw new Error('invalid public artifact size or digest')
    if (artifacts[digest]) {
      if (artifacts[digest].size !== size) throw new Error('inconsistent public artifact size')
      return
    }
    const file = join(publicDirectory, digest)
    const info = await lstat(file)
    if (!info.isFile() || info.size !== size) throw new Error('public artifact size mismatch')
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    if (hash.digest('hex') !== digest) throw new Error('public artifact sha256 mismatch')
    artifacts[digest] = { size: Number(size) }
  }
  for (const versions of Object.values(snapshot.releases)) for (const value of Object.values(versions)) {
    const release = value as { componentId: string; clientInstall?: unknown; type?: unknown; hostApi?: unknown; size?: unknown; publisher?: unknown }
    if (release.publisher === 'icode-teams-official' && release.size !== undefined && isClientInstallMaterial(release)) await verify(release)
  }
  for (const value of Object.values(snapshot.bootstrap)) {
    const bootstrap = value as { bom?: unknown; platforms: Partial<Record<ClientInstallPlatform, { files: Record<string, unknown> }>> }
    if (bootstrap.bom === undefined) continue
    for (const platform of Object.values(bootstrap.platforms)) for (const file of Object.values(platform.files)) await verify(file)
  }
  for (const runtime of runtimes) await verify(runtime)
  operation.event('publication.install.verified', { artifacts: Object.keys(artifacts).length, runtimes: runtimes.length, catalogRevision: snapshot.revision })
  return { runtimes: structuredClone(runtimes), artifacts }
  }) } finally { await telemetry.shutdown(); await journal.close() }
}
