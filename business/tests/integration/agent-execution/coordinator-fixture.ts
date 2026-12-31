// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { packAgentExecution } from '../../../foundation/agent-execution/pack.js'
export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'native-coordinator-')),
    artifact = await packAgentExecution('1.0.0', join(root, 'bundle.json'))
  await writeFile(join(root, 'business.mjs'), artifact.files['business.js'])
  const plugin = (
    await importFixtureModule(pathToFileURL(join(root, 'business.mjs')).href)
  ).default
  return { root, plugin }
}
