// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareControlSmallScale } from './control-small-scale.js'
import { createTeamsServer } from '../../../src/server.js'
import { readControlSnapshot } from '../../support/control-snapshot.js'

caseTest('Control restores accumulated preview history within an isolated small fleet', { category: 'unit', reason: 'The benchmark fixture exercises startup compaction with distinct historical catalogs, active previews, and a full observation window.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'control-small-scale-test-'))
  try {
    const baseline = await prepareControlSmallScale(root, 1)
    checkpoint.equal(baseline.catalogs, 41)
    checkpoint.ok(baseline.stateBytes > 25 * 1024 * 1024)
    const app = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir: join(root, 'releases'), observationEnabled: false })
    await app.close()
    const saved = await readControlSnapshot(join(root, 'server.json'))
    checkpoint.equal(saved.deploymentReleaseSnapshotFiles.length, 11)
    checkpoint.equal(saved.deploymentPreviews.filter((item: { releaseSnapshotRetiredAt?: string }) => item.releaseSnapshotRetiredAt).length, 30)
    checkpoint.equal(saved.deployments.length, 30)
    checkpoint.equal(saved.deploymentPreviews.length, 41)
  } finally { await rm(root, { recursive: true, force: true }) }
})
