// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'

caseTest('npm market helpers defer publication dependencies until a validated publication', { category: 'unit', reason: 'Uses a fresh process to check module loading and propagation of the first publication error.' }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createRequire, registerHooks } from 'node:module'
    const require = createRequire(import.meta.url)
    const imports = new Set()
    registerHooks({ resolve(name, context, nextResolve) { imports.add(name); return nextResolve(name, context) } })
    const loaded = name => Object.keys(require.cache).some(file => file.includes('/node_modules/' + name + '/'))
    const market = await import('./framework/client/plugins/src/npm-plugin-package.ts')
    assert.equal(imports.has('tar'), false)
    assert.equal(loaded('libnpmpublish'), false)
    assert.throws(() => market.checkedNpmPluginPackage({}, 'invalid', '1.0.0'), /identity mismatch/)
    await assert.rejects(market.npmPluginVersions('invalid', 'http://127.0.0.1/', 'token'), /invalid npm plugin metadata request/)
    await assert.rejects(market.publishNpmPlugin(Buffer.from('bad'), 'file:///invalid', 'a'.repeat(43)), /invalid npm plugin registry/)
    assert.equal(imports.has('tar'), false)
    assert.equal(loaded('libnpmpublish'), false)
    await assert.rejects(market.publishNpmPlugin(Buffer.from('invalid tarball'), 'http://127.0.0.1/', 'a'.repeat(43)))
    assert.equal(imports.has('tar'), true)
    assert.equal(loaded('libnpmpublish'), true)
    console.log('publication dependencies loaded on first use; error propagated')
  `], { timeout: 30_000 })
  checkpoint.match(stdout, /error propagated/)
})
