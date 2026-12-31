// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { caseTest, checkpoint } from '../../../../../engineering/testing/flow-test.js'

caseTest('npm market helpers defer publication dependencies until a validated publication', { category: 'unit', reason: 'Uses a fresh process to check module loading and propagation of the first publication error.' }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
    import { tmpdir } from 'node:os'
    import { join } from 'node:path'
    import { createRequire, registerHooks } from 'node:module'
    const require = createRequire(import.meta.url)
    const imports = new Set()
    registerHooks({ resolve(name, context, nextResolve) { imports.add(name); return nextResolve(name, context) } })
    const loaded = name => Object.keys(require.cache).some(file => file.replaceAll('\\\\', '/').includes('/node_modules/' + name + '/'))
    const market = await import(${JSON.stringify(new URL('../../../../client/plugins/src/npm-plugin-package.ts', import.meta.url).href)})
    assert.equal(imports.has('tar-stream'), false)
    assert.equal(imports.has('tar'), false)
    assert.equal(loaded('undici'), false)
    assert.equal(loaded('libnpmpublish'), false)
    assert.throws(() => market.checkedNpmPluginPackage({}, 'invalid', '1.0.0'), /identity mismatch/)
    await assert.rejects(market.npmPluginVersions('invalid', 'http://127.0.0.1/', 'token'), /invalid npm plugin metadata request/)
    await assert.rejects(market.publishNpmPlugin(Buffer.from('bad'), 'file:///invalid', 'a'.repeat(43)), /invalid npm plugin registry/)
    assert.equal(imports.has('tar-stream'), false)
    assert.equal(imports.has('tar'), false)
    assert.equal(loaded('undici'), false)
    assert.equal(loaded('libnpmpublish'), false)
    await assert.rejects(market.publishNpmPlugin(Buffer.from('invalid tarball'), 'http://127.0.0.1/', 'a'.repeat(43)))
    assert.equal(imports.has('tar-stream'), true)
    assert.equal(imports.has('tar'), false)
    assert.equal(loaded('undici'), false)
    const { createTarArchive } = await import(${JSON.stringify(new URL('../../../../shared/archive/safe-tar.ts', import.meta.url).href)})
    const root = await mkdtemp(join(tmpdir(), 'market-loading-'))
    try {
      await mkdir(join(root, 'package'))
      const manifest = { name: '@teams-user-00000000-0000-0000-0000-000000000001/demo', version: '1.0.0', private: true, icodeTeams: { manifest: 'manifest.json' } }
      await writeFile(join(root, 'package/package.json'), JSON.stringify(manifest))
      const file = join(root, 'private.tgz')
      await createTarArchive({ file, cwd: root, gzip: true }, ['package'])
      await assert.rejects(market.publishNpmPlugin(await readFile(file), 'http://127.0.0.1/', 'a'.repeat(43)), { code: 'EPRIVATE' })
      assert.equal(loaded('undici'), true)
      assert.equal(loaded('libnpmpublish'), false)
      assert.equal(loaded('make-fetch-happen'), false)
    } finally { await rm(root, { recursive: true, force: true }) }
    console.log('publication dependencies loaded on first use; error propagated')
  `], { timeout: 30_000 })
  checkpoint.match(stdout, /error propagated/)
})
