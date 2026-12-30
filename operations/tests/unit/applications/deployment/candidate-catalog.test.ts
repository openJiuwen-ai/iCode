// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'
import type { MainCandidate } from '../../../../../engineering/release/contracts/main-candidate.js'
import type { CatalogSelection, NpmCatalogRevision } from '../../../../../engineering/release/src/npm-release-catalog.js'
import { fetchCandidateCatalog } from '../../../../applications/deployment/src/candidate-catalog.js'

caseTest('candidate catalog projection includes the previous combination releases needed by platform upgrades', { category: 'unit', reason: 'Protects MAIN platform upgrades: preflight must see the currently installed old platform releases, not only the new candidate combination.' }, async () => {
  const candidateId = 'c'.repeat(64), combinationId = 'a'.repeat(64), baselineId = 'b'.repeat(64)
  const candidate = {
    id: candidateId,
    combination: { id: combinationId, baselineId, members: [{ componentId: 'client-ui', version: '1.0.17' }] },
  } as unknown as MainCandidate
  const calls: CatalogSelection[] = []
  const baseline = { members: [{ componentId: 'control-host', version: '2.1.28' }, { componentId: 'platform', version: '1.0.47' }] }
  const first = { catalog: { combinations: { [baselineId]: baseline }, releases: {} } } as unknown as NpmCatalogRevision
  const expanded = { catalog: { combinations: { [baselineId]: baseline }, releases: { 'control-host': { '2.1.28': { componentId: 'control-host', version: '2.1.28' } } } } } as unknown as NpmCatalogRevision
  const result = await fetchCandidateCatalog({} as never, candidate, { includeCurrent: false }, async (_registry, _pinned, selection = {}) => {
    calls.push(selection)
    return calls.length === 1 ? first : expanded
  })
  checkpoint.deepEqual(calls[0]!.combinationIds, [combinationId, baselineId])
  checkpoint.deepEqual(calls[1]!.releases, baseline.members)
  checkpoint.equal(result, expanded)
})
