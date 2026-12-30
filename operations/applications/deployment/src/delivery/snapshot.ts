// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../../framework/shared/plugin-contracts/observation.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { ReleaseCatalogSnapshot } from '../../../../../engineering/release/contracts/catalog.js'
import type { DeliveryRollout } from './index.js'

export function prepareLegacyRolloutSnapshots<T extends { rollouts: DeliveryRollout[]; featureRollouts?: Array<{ componentRolloutIds?: string[]; plannedClientRollouts?: DeliveryRollout[] }> }>(state: T, catalog: ReleaseCatalogSnapshot, observe: ObserveService): T {
  return observe.runSync('publication.rollouts.prepare', {}, operation => {
    if (!Array.isArray(state.rollouts) || !/^[a-f0-9]{64}$/.test(catalog.revision) || !catalog.releases) throw new Error('invalid legacy state or approved catalog')
    const result = structuredClone(state)
    let frozen = 0, preserved = 0
    const retained = new Set((result.featureRollouts ?? []).flatMap(feature => feature.componentRolloutIds ?? []))
    const freeze = (rollout: DeliveryRollout) => {
      if (rollout.releaseSnapshot !== undefined || rollout.catalogRevision !== undefined) {
        if (!rollout.releaseSnapshot || !/^[a-f0-9]{64}$/.test(rollout.catalogRevision ?? '')) throw new Error('partial rollout snapshot requires investigation')
        preserved++
        return
      }
      const release = catalog.releases[rollout.componentId]?.[rollout.version] as ReleaseManifest | undefined
      if (!release || release.componentId !== rollout.componentId || release.version !== rollout.version || !/^[a-f0-9]{64}$/.test(release.sha256)
        || typeof release.hostApi !== 'string' || !release.publisher || typeof release.artifact !== 'string') throw new Error(`approved catalog lacks exact legacy release: ${rollout.componentId}@${rollout.version}`)
      rollout.releaseSnapshot = structuredClone(release)
      rollout.catalogRevision = catalog.revision
      frozen++
    }
    for (const rollout of result.rollouts) if (['active', 'paused'].includes(rollout.status) || retained.has(rollout.id)) freeze(rollout)
    for (const feature of result.featureRollouts ?? []) for (const rollout of feature.plannedClientRollouts ?? []) freeze(rollout)
    operation.event('publication.rollouts.prepared', { catalogRevision: catalog.revision, frozen, preserved })
    return result
  })
}
