// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { localOperation } from '../../../../../operations/tests/support/applications/deployment/local-operation-flow.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { execFile } from 'node:child_process'
import { symlink, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { activateAssets, prepareAssets, restoreAssets } from '../../../../client/installation/src/management/assets.js'
import type { InstallationBinding } from '../../../../client/installation/src/management/installation.js'

const exec = promisify(execFile)
async function fixture(t: { after(fn: () => Promise<unknown>): unknown }) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'icode posix command home-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const binding = (profile: 'prod' | 'test'): InstallationBinding => ({
    schemaVersion: 1, root: join(home, `${profile} root 测试`), profile,
    platform: process.platform as InstallationBinding['platform'], scope: 'user', owner: String(process.getuid!()),
    serviceDirectory: join(home, 'services'), commandPath: join(home, 'bin', `icode-teams${profile === 'test' ? '-test' : ''}`),
  })
  return { home, prod: binding('prod'), test: binding('test') }
}

flowTest('POSIX command forwards literal root and arguments and preserves child exit code', { category: 'business', skip: process.platform === 'win32' }, async (flow, t) => {
  const { home, prod } = await fixture(t)
  await mkdir(join(prod.root, 'runtime/bin'), { recursive: true })
  await symlink(process.execPath, join(prod.root, 'runtime/bin/node'))
  const dispatcher = join(prod.root, 'app/dist/deploy/platform-command.js')
  await build({ entryPoints: ['framework/client/installation/src/platform-command.ts'], outfile: dispatcher, bundle: true, platform: 'node', format: 'esm',
    banner: { js: "import {createRequire} from 'node:module'; const require = createRequire(import.meta.url);" } })
  const source = await readFile(dispatcher, 'utf8')
  const references = []
  for (const componentId of clientPlatformIds) {
    const files = Object.fromEntries(clientPlatformFiles[componentId].map(file => [file, Buffer.from(file === 'deploy/platform-command.js' ? source
      : componentId === 'client-cli' && file === 'cli/index.js' ? "console.log(JSON.stringify({argv:process.argv.slice(2),root:process.env.ICODE_INSTALL_ROOT}));process.exitCode=7;" : 'export {};').toString('base64')]))
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(join(prod.root, 'state'), reference, bytes)
    references.push(reference)
  }
  await writePlatformInventory(join(prod.root, 'state'), references)
  await localOperation(flow, prod.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(prod, home)) })
  await localOperation(flow, prod.root, 'client.assets.activate', 'ok', async (assert: Assertions) => { await assert.doesNotReject(activateAssets(prod.root)) })
  await localOperation(flow, prod.root, 'client.platform.invoke', 'error', async (assert: Assertions) => {
    await assert.rejects(exec(prod.commandPath, ['status', 'a b', '$(not-executed)'], { env: { ...process.env, ICODE_INSTALL_ROOT: '/wrong' } }), error => {
      const value = error as Error & { code: number; stdout: string }
      assert.equal(value.code, 7)
      assert.deepEqual(JSON.parse(value.stdout), { argv: ['--installation', prod.root, 'prod', 'status', 'a b', '$(not-executed)'], root: prod.root })
      return true
    })
  }, { component: 'client-cli', entry: 'cli/index.js', exitCode: 7, version: '1.0.0' }, 'client.platform.result')
})

flowTest('PATH installation preserves Bash login precedence, original variables and rollback', { category: 'business',  skip: process.platform === 'win32' }, async (flow, t) => {
  for (const names of [['.profile'], ['.bash_login'], ['.bash_login', '.profile'], ['.bash_profile', '.bash_login', '.profile'], []]) {
    const { home, prod, test: testing } = await fixture(t)
    const originals = new Map(names.map(name => [name, `export ICODE_LOGIN_FIXTURE='${name}'\n`]))
    for (const [name, source] of originals) await writeFile(join(home, name), source)
    const login = async () => JSON.parse((await exec('/bin/bash', ['--login', '-c',
      'printf \'{"value":"%s","path":"%s"}\\n\' "${ICODE_LOGIN_FIXTURE-unset}" "$PATH"'],
    { env: { ...process.env, HOME: home, ICODE_LOGIN_FIXTURE: undefined } })).stdout) as { value: string; path: string }
    const before = await login()
    await flow.precondition('real Bash fixture selects the expected existing login file', (assert: Assertions) => { assert.equal(before.value, names[0] ?? 'unset', 'fixture must exercise real login-file selection') })
    await localOperation(flow, prod.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(prod, home)) })
    await localOperation(flow, prod.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
      await activateAssets(prod.root)
      for (const name of ['.bash_profile', '.bash_login']) {
        if (!names.includes(name)) await assert.rejects(readFile(join(home, name)), { code: 'ENOENT' })
      }
      const after = await login()
      assert.equal(after.value, before.value)
      assert.ok(after.path.split(':').includes(join(home, 'bin')))
    })
    await localOperation(flow, prod.root, 'client.assets.restore', 'ok', async (assert: Assertions) => {
      await restoreAssets(prod.root)
      assert.deepEqual(await login(), before)
      for (const [name, source] of originals) assert.equal(await readFile(join(home, name), 'utf8'), source)
      if (!names.includes('.profile')) await assert.rejects(readFile(join(home, '.profile')), { code: 'ENOENT' })
    })
    for (const binding of [prod, testing, prod]) {
      await localOperation(flow, binding.root, 'client.assets.prepare', 'ok', async (assert: Assertions) => { await assert.doesNotReject(prepareAssets(binding, home)) })
      await localOperation(flow, binding.root, 'client.assets.activate', 'ok', async (assert: Assertions) => {
        await activateAssets(binding.root)
        assert.equal((await login()).value, before.value)
        const selected = names.find(name => ['.bash_profile', '.bash_login'].includes(name)) ?? '.profile'
        assert.equal((await readFile(join(home, selected), 'utf8')).split('# iCode Teams command PATH').length, 2)
      })
    }
  }
})
