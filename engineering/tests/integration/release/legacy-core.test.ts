// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../testing/flow-test.js'
import { legacyCoreArtifact, legacyCoreSource, legacyCoreVersion } from '../../support/release/legacy-core.js'

caseTest('historical Core builds its real UI API boundary with its own locked dependencies', {
  category: 'harness', reason: 'Builds the retained production source with its archived lock, independently of current publication dependencies.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-legacy-core-'))
  try {
    const artifact = JSON.parse((await legacyCoreArtifact(root)).toString())
    assert.equal(artifact.componentId, 'client-core')
    assert.equal(artifact.version, legacyCoreVersion)
    assert.ok(artifact.supportedUiApis.includes('5'))
    assert.ok(!artifact.supportedUiApis.includes('6'))
    assert.ok(Buffer.from(artifact.files['core/index.js'], 'base64').length > 0)
    const source = join(root, 'legacy-core-source')
    const historicalLock = execFileSync('git', ['show', `${legacyCoreSource}:package-lock.json`])
    assert.deepEqual(await readFile(join(source, 'package-lock.json')), historicalLock, 'npm ci must not rewrite the historical dependency lock')
    assert.ok(!(await readFile('package-lock.json')).equals(historicalLock), 'this regression must exercise different historical and current dependencies')
    assert.ok((await lstat(join(source, 'node_modules'))).isDirectory(), 'historical dependencies must be installed locally, not linked to current dependencies')
    const expected = JSON.parse(historicalLock.toString()).packages['node_modules/tsx'].version
    assert.equal(JSON.parse(await readFile(join(source, 'node_modules/tsx/package.json'), 'utf8')).version, expected)
  } finally { await rm(root, { recursive: true, force: true }) }
})
