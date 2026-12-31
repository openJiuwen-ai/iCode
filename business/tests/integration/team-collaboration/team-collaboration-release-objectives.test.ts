// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { caseTest } from '../../../../engineering/testing/flow-test.js'

caseTest('release work job kinds bind four distinct native purposes and explicit objective summaries', { category: 'unit', reason: 'Validates the F-owned native intent/context mapping with the same version selection; E owns request conflict behavior.' }, async () => {
  const { releaseWorkObjective, releaseWorkPurpose, releaseWorkContext } = await import('../../../domain/team-collaboration/src/client/releases/work-context.js')
  const material = { contractVersion: 1 as const, projectId: 'p', versionId: 'v', revision: 1, summary: 'Version 1.0',
    guidance: { id: 'teams-collaboration' as const, componentId: 'skill-teams-collaboration' },
    contextAction: { action: 'release.context' as const, projectId: 'p', versionId: 'v', expectedVersionRevision: 1, guidance: { id: 'teams-collaboration' as const, componentId: 'skill-teams-collaboration' } },
    returnActions: ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue'] as ['release.plan', 'release.record', 'release.observe', 'release.evidence', 'release.confirm', 'release.issue'] }
  const kinds = ['plan-version', 'prepare-release', 'track-release', 'verify-feature'] as const
  assert.deepEqual(kinds.map(kind => releaseWorkPurpose(kind)), ['release.version-planning', 'release.release-preparation', 'release.release-tracking', 'release.feature-verification'])
  const summaries = kinds.map(kind => releaseWorkContext(material, [], kind).summary)
  assert.equal(new Set(summaries).size, 4)
  for (const [index, kind] of kinds.entries()) {
    assert.ok(summaries[index].startsWith(`[${kind}] `)); assert.ok(summaries[index].includes(releaseWorkObjective(kind).instruction))
  }
})
