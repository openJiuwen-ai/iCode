// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, open, rename, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { assertPinnedPublicationSource } from './publication-environment.js'
import { checkedComponentReleasePlan, type ComponentReleasePlan } from './component-release-plan.js'
import { sourceInputs } from './incremental-plan.js'
import { runPublicationCommand } from './publication-command.js'
import { publishPreparedComponentBatch, type ComponentBatchOutcome } from './publish-component-batch.js'
import type { NpmArtifactRef, NpmArtifactRegistry } from './src/npm-artifacts.js'
import type { NpmCatalogRevision } from './src/npm-release-catalog.js'
import { publicationDiagnostic } from './publication-diagnostic.js'

export async function writePublicationMetadata(file: string, value: unknown) {
  const pending = `${file}.${randomUUID()}.tmp`, handle = await open(pending, 'wx', 0o600)
  try {
    try { await handle.writeFile(JSON.stringify(value, null, 2)); await handle.sync() } finally { await handle.close() }
    await rename(pending, file)
  } catch (error) { await unlink(pending); throw error }
}

export async function executeComponentPlan(input: {
  plan: ComponentReleasePlan; config: NpmArtifactRegistry; outputDirectory: string; previous?: NpmCatalogRevision
  retained?: ComponentBatchOutcome[]; resume?: boolean; planRef?: NpmArtifactRef
}) {
  const { plan, config, outputDirectory } = input
  checkedComponentReleasePlan(plan)
  if (await assertPinnedPublicationSource(plan.request) !== plan.sourceCommit) throw new Error('component plan source differs from pinned checkout')
  if (config.registry !== plan.registry) throw new Error('execution registry differs from frozen component batch')
  const retained = input.retained ?? []
  if (new Set(retained.map(item => item.componentId)).size !== retained.length || retained.some(item => !plan.new.some(target => target.componentId === item.componentId && target.version === item.version))) throw new Error('retained outcomes do not match the frozen batch targets')
  await mkdir(outputDirectory)
  await writePublicationMetadata(join(outputDirectory, 'release-plan.json'), plan)
  const receipt = { schemaVersion: 2, runId: Number(process.env.GITHUB_RUN_ID), attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    requested: { source: { ref: plan.request.ref, commit: plan.sourceCommit }, scope: plan.request.scope, channel: plan.request.channel,
      operationKey: plan.operationKey, targets: plan.new.map(item => ({ componentId: item.componentId, version: item.version })) },
    npmRegistry: config.registry, planRef: input.planRef, components: [] as ComponentBatchOutcome[],
    metrics: { plannedComponents: plan.new.length, builtComponents: 0, uploadedComponents: 0, retainedComponents: 0 },
    catalogVersion: undefined as string | undefined, catalogRevision: undefined as string | undefined, catalogRef: undefined as NpmCatalogRevision['reference'] | undefined }
  const persist = () => writePublicationMetadata(join(outputDirectory, 'release-result.json'), receipt)
  await persist()
  const scratch = await mkdtemp(join(tmpdir(), 'icode-component-batch-'))
  try {
    const inputs = await sourceInputs(plan.sourceCommit, plan.new.map(item => item.componentId), false, { prewarmAll: false })
    if (plan.new.some(item => inputs[item.componentId]?.sha256 !== item.inputSha256)) throw new Error('component batch input SHA differs from pinned build source')
    const retainedIds = new Set((input.retained ?? []).map(item => item.componentId))
    const prepared: string[] = []
    const directory = join(scratch, 'releases')
    let catalogPreparation: Promise<void> | undefined
    for (const item of plan.new.filter(item => !retainedIds.has(item.componentId))) {
      let stage = 'building'
      const file = join(scratch, `${item.componentId}-plan.json`)
      await writePublicationMetadata(file, { ...plan, builtinSkillVersions: Object.fromEntries(plan.new.filter(target => target.componentId.startsWith('skill-')).map(target => [target.componentId, target.version])), new: [item] })
      const invoke = async (entry: string, args: string[]) => {
        console.log(`Publication stage: ${item.componentId}/${stage}`)
        try {
          await runPublicationCommand(process.execPath, ['--import', 'tsx', resolve(entry), ...args], {
            env: { ...process.env, ICODE_GIT_REF: plan.request.ref, ICODE_GIT_COMMIT: plan.sourceCommit, ICODE_RELEASE_BUILD_NUMBER: plan.buildNumber,
              ICODE_RELEASE_PLAN_FILE: file, ICODE_RELEASE_ASSEMBLY_ONLY: '1', ICODE_RELEASE_DIR: directory, ICODE_ARTIFACT_ARCHIVE_DIR: join(scratch, 'sha256') },
            timeout: 20 * 60 * 1000, maxBuffer: 16 * 1024 * 1024,
          })
        } catch (error) {
          const failure = error as Error & { stdout?: string; stderr?: string }
          throw new Error(`${stage} failed for ${item.componentId}: ${publicationDiagnostic(failure.stdout ?? '', failure.stderr ?? '')}; see Actions logs`, { cause: error })
        }
      }
      try {
        if (!catalogPreparation) {
          console.log('Publication stage: batch/preparing')
          catalogPreparation = runPublicationCommand(process.execPath, ['--import', 'tsx', resolve('engineering/release/plugin-catalog.ts')], {
            timeout: 20 * 60 * 1000, maxBuffer: 16 * 1024 * 1024,
          }).then(() => undefined)
        }
        await catalogPreparation
        await invoke('engineering/release/build/package.ts', ['--quiet', '--catalog-prepared'])
        receipt.metrics.builtComponents++
        stage = 'assembling'
        await invoke('engineering/release/assemble-release.ts', ['--plan', file])
        prepared.push(item.componentId)
      } catch (error) {
        console.error(error)
        receipt.components.push({ componentId: item.componentId, version: item.version, status: 'failed', stage,
          error: `${stage} failed; see Actions logs` })
      }
      await persist()
    }
    const result = await publishPreparedComponentBatch({ config, plan, previous: input.previous, prepared, directory, scratch,
      retained: input.retained, resume: input.resume })
    receipt.components.push(...result.outcomes)
    receipt.components.sort((a, b) => plan.new.findIndex(item => item.componentId === a.componentId) - plan.new.findIndex(item => item.componentId === b.componentId))
    receipt.metrics.uploadedComponents = result.outcomes.filter(item => item.status === 'published').length
    receipt.metrics.retainedComponents = result.outcomes.filter(item => item.status === 'retained').length
    receipt.catalogVersion = result.committed?.reference.version; receipt.catalogRef = result.committed?.reference; receipt.catalogRevision = result.committed?.catalog.revision
    await persist()
    return receipt
  } finally { await rm(scratch, { recursive: true, force: true }) }
}
