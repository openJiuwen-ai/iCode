// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { readNpmInstallationArtifact, publishNpmArtifact, npmRegistryOptions, readNpmArtifactReference, checkNpmArtifactRef, type NpmArtifactRef, type NpmArtifactRegistry } from './npm-artifacts.js'

const identity = (id: string) => ({ kind: 'installation' as const, componentId: `catalog-record-${id}`, version: '1.0.0', platform: 'universal', filename: 'records.json' })
export async function readCatalogArchive(config: NpmArtifactRegistry, id: string, reference: NpmArtifactRef): Promise<Buffer> {
  checkNpmArtifactRef(reference, npmRegistryOptions(config).registry)
  if (reference.name !== `@icode-teams/installation-catalog-record-${id}` || reference.version !== '1.0.0') throw new Error('catalog archive npm identity mismatch')
  const artifact = await readNpmInstallationArtifact(config, reference, 8 * 1024 * 1024)
  if (JSON.stringify(artifact.metadata) !== JSON.stringify(identity(id))) throw new Error('catalog archive metadata mismatch')
  return artifact.bytes
}
export async function publishCatalogArchive(config: NpmArtifactRegistry, id: string, bytes: Buffer): Promise<NpmArtifactRef> {
  const name = `@icode-teams/installation-catalog-record-${id}`
  const existing = async (): Promise<NpmArtifactRef | undefined> => {
    let manifest
    try { manifest = await readNpmArtifactReference(config, name, '1.0.0') }
    catch (error) { if (['E404', 'ETARGET'].includes((error as { code?: string }).code ?? '')) return undefined; throw error }
    const reference: NpmArtifactRef = { ...manifest, releaseFormat: 2 }
    if (!(await readCatalogArchive(config, id, reference)).equals(bytes)) throw new Error('immutable catalog archive differs')
    return reference
  }
  const root = await mkdtemp(join(tmpdir(), 'teams-catalog-records-'))
  try {
    const source = join(root, 'records.json')
    await writeFile(source, bytes)
    try { return await publishNpmArtifact(config, { source, metadata: identity(id) }) }
    catch (error) {
      if ((error as { code?: string }).code !== 'E409') throw error
      let winner = await existing()
      for (let attempt = 0; !winner && attempt < 20; attempt++) {
        await delay(100)
        winner = await existing()
      }
      if (!winner) throw error
      return winner
    }
  } finally { await rm(root, { recursive: true, force: true }) }
}
