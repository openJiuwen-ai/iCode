// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { ReleaseManifest } from './contracts/releases.js'
import { fetchNpmArtifact, npmArtifactName, readNpmArtifactReference, resumeNpmCandidate, type NpmArtifactRef, type NpmArtifactRegistry } from './src/npm-artifacts.js'
import { commitNpmReleaseCatalog, fetchNpmReleaseCatalog } from './src/npm-release-catalog.js'
import { releaseSnapshotBytes } from './src/release-combination.js'
import { sha256 } from './src/releases.js'
import { sourceInputs, type IncrementalPlan } from './incremental-plan.js'

export async function recoverComponentCandidates(config: NpmArtifactRegistry, plan: IncrementalPlan): Promise<boolean> {
  if (['all', 'catalog', 'client-full', 'server-full'].includes(plan.request.scope) || !plan.new.length) throw new Error('candidate recovery requires newly planned ordinary components')
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (head !== plan.sourceCommit) throw new Error('candidate recovery source differs from checkout')
  const previous = await fetchNpmReleaseCatalog(config, undefined, { releases: [...plan.new, ...plan.reuse], operationKeys: [plan.operationKey] })
  const catalog = structuredClone(previous?.catalog ?? { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })
  const inputs = await sourceInputs(head, plan.new.map(item => item.componentId))
  if (plan.new.some(item => inputs[item.componentId]?.sha256 !== item.inputSha256)) throw new Error('candidate recovery plan inputs or selected versions changed')
  const prepared: Array<{ directory: string; payload: string; metadata: any; release: ReleaseManifest }> = []
  try {
    for (const item of plan.new) {
      const name = npmArtifactName({ kind: 'component', componentId: item.componentId })
      let reference: NpmArtifactRef
      try { reference = await readNpmArtifactReference(config, name, item.version) }
      catch (error) {
        if (['E404', 'ETARGET'].includes((error as { code?: string }).code ?? '')) return false
        throw error
      }
      const artifact = await fetchNpmArtifact(config, reference, config.cache)
      const entry = { ...artifact, release: undefined as unknown as ReleaseManifest }; prepared.push(entry)
      const release = JSON.parse(await readFile(join(artifact.payload, 'release.json'), 'utf8')) as ReleaseManifest; entry.release = release
      if (artifact.metadata.kind !== 'component' || release.componentId !== item.componentId || release.version !== item.version
        || release.source?.commit !== head || release.source.ref !== plan.request.ref
        || !isDeepStrictEqual(artifact.metadata.publication?.source, release.source)
        || artifact.metadata.publication?.metadataSha256 !== sha256(releaseSnapshotBytes(release))
        || !isDeepStrictEqual(artifact.metadata.dependencies, release.dependencies ?? []) || artifact.metadata.hostApi !== release.hostApi) throw new Error('candidate recovery rejected: publication source or declarations differ')
      if (!(await readFile(join(artifact.payload, 'release.json'))).equals(releaseSnapshotBytes(release))) throw new Error('candidate recovery rejected: frozen description differs')
      const bytes = await readFile(join(artifact.payload, release.artifact))
      if (sha256(bytes) !== release.sha256 || bytes.length !== release.size) throw new Error('candidate recovery rejected: payload digest or size differs')
      release.npmArtifact = await resumeNpmCandidate(config, { metadata: artifact.metadata, source: artifact.payload })
      ;(catalog.releases[item.componentId] ??= {})[item.version] = release
    }
    await commitNpmReleaseCatalog(config, { previous, catalog, mergeUnrelated: true })
    return true
  } finally { for (const artifact of prepared) await rm(artifact.directory, { recursive: true, force: true }) }
}
