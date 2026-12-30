// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { ensureLoaderFile, previewScript } from '../../../domain/workflow-designer/src/client/preview.js'


const scratch = async (label: string): Promise<string> => await mkdtemp(join(tmpdir(), `wd-preview-engine-${label}-`))

caseTest('a preview run against a missing interpreter path is a classified failure, not a crash', { category: 'unit', reason: 'A machine whose engine runtime was deleted is a real state (the recorded interpreter is gone); the preview must report it as unavailability with the reason rather than throwing out of the canvas request.' }, async () => {
  const root = await scratch('nointerp')
  try {
    const path = join(root, 'sample.py')
    await writeFile(path, 'workflow = None\n', 'utf8')
    const configDir = join(root, 'config')
    const payload = join(configDir, 'workflows', 'sdk', 'digest-x', 'chrys', 'workflows')
    await mkdir(payload, { recursive: true })
    await writeFile(join(payload, '__init__.py'), '', 'utf8')
    const result = await previewScript({
      scriptPath: path,
      loaderPath: await ensureLoaderFile(root),
      bytecodeCache: join(root, 'cache'),
      configDir,
      env: { ICODE_CHRYS_PYTHON: join(root, 'gone', 'python3') },
    })
    assert.equal(result.manifest, undefined)
    assert.equal(result.failure?.code, 'interpreter-override')
    assert.equal(result.sdkDigest, 'digest-x')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
