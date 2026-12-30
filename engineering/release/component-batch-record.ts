// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { publicationRepository } from './registry/plugins/verdaccio-teams-publish-guard/publication-identity.cjs'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { checkedComponentReleasePlan, type ComponentReleasePlan } from './component-release-plan.js'
import { readNpmArtifactReference, publishNpmArtifact, readNpmInstallationArtifact, type NpmArtifactRef, type NpmArtifactRegistry } from './src/npm-artifacts.js'
import { sha256 } from './src/releases.js'

const identity = (buildNumber: string) => {
  if (!/^[1-9]\d*$/.test(buildNumber)) throw new Error('original component batch run ID required')
  return { kind: 'installation' as const, componentId: `publication-batch-${buildNumber}`, version: '1.0.0', platform: 'universal', filename: 'release-plan.json' }
}
const source = (plan: ComponentReleasePlan) => ({ ref: plan.request.ref, commit: plan.sourceCommit, buildNumber: plan.buildNumber,
  workflowUrl: `https://github.com/${publicationRepository}/actions/runs/${plan.buildNumber}` })

export async function publishComponentBatchPlan(config: NpmArtifactRegistry, plan: ComponentReleasePlan): Promise<NpmArtifactRef> {
  checkedComponentReleasePlan(plan)
  if (config.registry !== plan.registry) throw new Error('component batch record registry differs')
  const bytes = Buffer.from(JSON.stringify(plan)), root = await mkdtemp(join(tmpdir(), 'icode-component-plan-'))
  try {
    const file = join(root, 'release-plan.json'); await writeFile(file, bytes)
    return await publishNpmArtifact(config, { source: file, metadata: { ...identity(plan.buildNumber!),
      publication: { source: source(plan), metadataSha256: sha256(bytes) } } })
  } finally { await rm(root, { recursive: true, force: true }) }
}

export async function readComponentBatchPlan(config: NpmArtifactRegistry, buildNumber: string): Promise<{ plan: ComponentReleasePlan; reference: NpmArtifactRef }> {
  const metadata = identity(buildNumber), name = `@icode-teams/installation-${metadata.componentId}`
  const reference: NpmArtifactRef = { ...await readNpmArtifactReference(config, name, metadata.version), releaseFormat: 2 }
  const record = await readNpmInstallationArtifact(config, reference, 8 * 1024 * 1024)
  const plan = checkedComponentReleasePlan(JSON.parse(record.bytes.toString('utf8')))
  if (plan.buildNumber !== buildNumber || plan.registry !== config.registry || !isDeepStrictEqual(record.metadata, { ...metadata,
    publication: { source: source(plan), metadataSha256: sha256(record.bytes) } })) throw new Error('immutable component batch record differs from its fixed source or registry')
  return { plan, reference }
}
