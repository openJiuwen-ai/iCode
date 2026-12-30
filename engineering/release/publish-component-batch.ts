// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isDeepStrictEqual } from 'node:util'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ComponentReleasePlan } from './component-release-plan.js'
import { checkedComponentReleasePlan } from './component-release-plan.js'
import type { ReleaseManifest } from './contracts/releases.js'
import type { NpmArtifactRegistry } from './src/npm-artifacts.js'
import { commitNpmReleaseCatalog, type NpmCatalogRevision } from './src/npm-release-catalog.js'
import { materializeNpmRelease, uploadPreparedComponent } from './npm-publication.js'
import { forEachReleaseItem } from './src/bounded-work.js'
import { checkedFrozenRelease } from './src/release-format.js'

export interface ComponentBatchOutcome {
  componentId: string; version: string; status: 'published' | 'retained' | 'failed'; release?: ReleaseManifest; stage?: string; error?: string
}

export async function publishPreparedComponentBatch(input: {
  config: NpmArtifactRegistry; plan: ComponentReleasePlan; previous?: NpmCatalogRevision; directory: string; scratch: string
  prepared: string[]; retained?: ComponentBatchOutcome[]; resume?: boolean
}) {
  const { config, previous, plan } = input
  checkedComponentReleasePlan(plan)
  if (config.registry !== plan.registry) throw new Error('publication registry differs from frozen component batch')
  return config.observe.run('release.npm.publish', { sourceCommit: plan.sourceCommit, components: input.prepared.length }, async operation => {
    const outcomes: ComponentBatchOutcome[] = []
    const catalog = structuredClone(previous?.catalog ?? { schemaVersion: 2 as const, revision: '0'.repeat(64), releases: {}, platform: {}, bootstrap: {}, features: {}, combinations: {} })
    for (const retained of input.retained ?? []) {
      const item = plan.new.find(item => item.componentId === retained.componentId)
      const committed = catalog.releases[retained.componentId]?.[retained.version] as ReleaseManifest | undefined
      if (!item || item.version !== retained.version || !retained.release || !isDeepStrictEqual(committed, retained.release)
        || committed?.source?.commit !== plan.sourceCommit || committed.source.ref !== plan.request.ref || committed.source.buildNumber !== plan.buildNumber) throw new Error('retained batch result differs from its committed frozen release')
      checkedFrozenRelease(committed)
      outcomes.push({ ...retained, status: 'retained' })
    }
    await forEachReleaseItem(input.prepared, async componentId => {
      let stage = 'publishing'
      try {
        const item = plan.new.find(item => item.componentId === componentId)
        if (!item || outcomes.some(outcome => outcome.componentId === componentId)) throw new Error('prepared component is not a pending frozen batch target')
        const directory = join(input.directory, componentId, item.version)
        const release = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as ReleaseManifest
        if (release.componentId !== componentId || release.version !== item.version || release.source?.commit !== plan.sourceCommit
          || release.source.ref !== plan.request.ref || release.source.buildNumber !== plan.buildNumber) throw new Error('assembled component source or version differs from frozen batch')
        console.log(`Publication stage: ${componentId}/publishing`)
        const uploaded = await uploadPreparedComponent(config, release, directory, input.scratch, input.resume)
        stage = 'verifying'
        console.log(`Publication stage: ${componentId}/verifying`)
        await materializeNpmRelease(config, uploaded, join(input.scratch, 'verified', componentId, uploaded.artifact))
        ;(catalog.releases[componentId] ??= {})[item.version] = uploaded
        outcomes.push({ componentId, version: item.version, status: 'published', release: uploaded })
      } catch (error) {
        console.error(error)
        outcomes.push({ componentId, version: plan.new.find(item => item.componentId === componentId)?.version ?? '', status: 'failed', stage,
          error: `${stage} failed; see Actions logs` })
      }
    })
    const successful = outcomes.filter(item => item.status === 'published')
    const committed = successful.length ? await commitNpmReleaseCatalog(config, { previous, catalog, mergeUnrelated: true }) : previous
    if (successful.length && !committed) throw new Error('component publication has no committed catalog')
    for (const outcome of outcomes.filter(item => item.status !== 'failed')) {
      if (!isDeepStrictEqual(committed?.catalog.releases[outcome.componentId]?.[outcome.version], outcome.release)) throw new Error('component commit receipt differs from uploaded release')
    }
    operation.event('release.npm.published', { components: successful.length, retained: outcomes.filter(item => item.status === 'retained').length,
      failed: outcomes.filter(item => item.status === 'failed').length, revision: committed?.catalog.revision ?? '' })
    return { outcomes, committed }
  })
}
