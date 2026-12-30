// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { processTrace } from '../../../support/applications/deployment/process-trace-flow.js'

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

flowTest('bootstrap creates an offline pending identity and preserves valid client configuration', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode bootstrap 配置 '))
  const dataDir = join(root, 'state')
  await mkdir(dataDir)
  const output = join(dataDir, 'client.env')
  let requests = 0
  const server = createServer((_request, response) => {
    requests++
    response.statusCode = 500
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const serverUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const execute = (preload?: string, environment: Record<string, string> = {}, traceparent?: string) => promisify(execFile)(process.execPath, [
    '--import', import.meta.resolve('tsx'), ...(preload ? ['--import', pathToFileURL(preload).href] : []), resolve('framework/client/installation/src/bootstrap-client.ts'), '--output', output,
  ], { env: { ...process.env, ICODE_ACCOUNT_OAUTH_CALLBACK_PORT: undefined, ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_SERVER_URL: serverUrl, ...environment, ICODE_INSTALL_TRACEPARENT: traceparent }, timeout: 5_000 })
  const check = async <T>(terminal: 'ok' | 'error', event: string, attributes: Record<string, string | number | boolean>, body: (assert: Assertions, run: (preload?: string, environment?: Record<string, string>) => ReturnType<typeof execute>) => Promise<T>) => {
    const trace = processTrace(flow, root, { name: 'client.bootstrap.configuration', terminal, checkpoints: { result: { event, attributes } } })
    try { return await trace.operation.checkpoint('result', (assert: Assertions) => body(assert, (preload, environment) => execute(preload, environment, trace.env.ICODE_INSTALL_TRACEPARENT))) }
    finally { await trace.collect() }
  }
  try {
    const original = await check('ok', 'client.bootstrap.configuration.committed', { profile: 'prod', registered: false, reused: false }, async (assert: Assertions, run) => {
      await run()
      assert.equal(requests, 0, 'installation must not contact Control before business login')
      return await readFile(output, 'utf8')
    })
    const localCredential = original.split('\n').find(line => line.startsWith('ICODE_LOCAL_CREDENTIAL='))!
    await writeFile(output, original + 'ICODE_CUSTOM_SETTING=keep-me\n')
    await check('ok', 'client.bootstrap.configuration.committed', { profile: 'prod', registered: false, reused: true }, async (assert: Assertions, run) => {
      await run()
      assert.equal(requests, 0)
      assert.ok((await readFile(output, 'utf8')).split('\n').includes(localCredential))
      const configured = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n').map(line => line.split('=', 2)))
      assert.equal(configured.ICODE_PROFILE, 'prod')
      assert.equal(configured.ICODE_CUSTOM_SETTING, 'keep-me')
      assert.equal(configured.ICODE_CHRYS_HOME, undefined)
      assert.equal(configured.ICODE_SERVER_URL, serverUrl)
      assert.equal(configured.ICODE_BUSINESS_URL, serverUrl)
      assert.match(configured.ICODE_PENDING_NODE_ID, /^[a-f0-9-]{36}$/)
      assert.match(configured.ICODE_PENDING_NODE_CREDENTIAL, /^[A-Za-z0-9_-]{43}$/)
      assert.equal(configured.ICODE_NODE_ID, undefined)
      assert.equal(configured.ICODE_ACCOUNT_OAUTH_CALLBACK_PORT, process.platform === 'linux' ? '38443' : undefined)
    })
    const beforeMismatch = requests
    for (const [environment, message] of [[{ ICODE_PROFILE: 'test' }, /another profile/], [{ ICODE_SERVER_URL: 'http://127.0.0.1:1' }, /another server/]] as const) {
      await check('error', 'client.bootstrap.configuration.rejected', {}, async (assert: Assertions, run) => {
        await assert.rejects(run(undefined, environment), message)
        assert.equal(requests, beforeMismatch, 'profile or server mismatch must fail before contacting Control')
      })
    }
    for (const contents of ['', 'ICODE_PENDING_NODE_ID=only-id\n', `${original}ICODE_PENDING_NODE_ID=duplicate\n`, `${original}invalid entry\n`, original.replace(/ICODE_PENDING_NODE_CREDENTIAL=[^\n]+/, 'ICODE_PENDING_NODE_CREDENTIAL=')]) {
      await writeFile(output, contents)
      const beforeDamage: number = requests
      await check('error', 'client.bootstrap.configuration.rejected', {}, async (assert: Assertions, run) => {
        await assert.rejects(run(), /invalid|incomplete/)
        assert.equal(requests, beforeDamage, 'damaged configuration must not contact the server')
        assert.equal(await readFile(output, 'utf8'), contents)
      })
    }
    await rm(output)
    await mkdir(output)
    const beforeDirectory = requests
    await check('error', 'client.bootstrap.configuration.rejected', {}, async (assert: Assertions, run) => {
      await assert.rejects(run(), /EISDIR/)
      assert.equal(requests, beforeDirectory)
    })
    await rm(output, { recursive: true })
    await writeFile(output, original.replaceAll('\n', '\r\n'))
    const committed = await check('ok', 'client.bootstrap.configuration.committed', { profile: 'prod', reused: true }, async (assert: Assertions, run) => {
      await run()
      assert.equal(requests, 0, 'CRLF configuration must reuse device identity without network access')
      return await readFile(output, 'utf8')
    })
    const preload = join(root, 'fail-write.mjs')
    await writeFile(preload, `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      const open = fs.open;
      fs.open = async (...args) => {
        const handle = await open(...args);
        if (String(args[0]).startsWith(${JSON.stringify(output + '.tmp-')})) {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async value => { await write(value.slice(0, 20)); throw new Error('injected partial write failure'); };
        }
        return handle;
      };
      syncBuiltinESMExports();
    `)
    await check('error', 'client.bootstrap.configuration.candidate_removed', { committed: false }, async (assert: Assertions, run) => {
      await assert.rejects(run(preload), /injected partial write failure/)
      assert.equal(await readFile(output, 'utf8'), committed, 'partial candidate writes cannot truncate the previous configuration')
      assert.equal((await readdir(dataDir)).some(name => name.startsWith('client.env.tmp-')), false)
    })
    await check('ok', 'client.bootstrap.configuration.committed', { reused: true }, async (assert: Assertions, run) => {
      await run()
      assert.equal(await readFile(output, 'utf8'), committed)
    })
    await rm(output)
    const testChrys = join(root, 'chrys', 'bin', 'chrys')
    await check('ok', 'client.bootstrap.configuration.committed', { profile: 'test', reused: false, corePort: '46831', daemonPort: '46832', uiPort: '46833' }, async (assert: Assertions, run) => {
      await run(undefined, { ICODE_PROFILE: 'test', ICODE_CORE_PORT: '46831', ICODE_DAEMON_PORT: '46832', ICODE_UI_PORT: '46833', ICODE_CHRYS_BINARY: testChrys })
      const testProfile = Object.fromEntries((await readFile(output, 'utf8')).trim().split('\n').map(line => line.split('=', 2)))
      assert.deepEqual({ profile: testProfile.ICODE_PROFILE, core: testProfile.ICODE_CORE_URL, daemon: testProfile.ICODE_DAEMON_URL,
        ui: testProfile.ICODE_UI_PORT, chrys: testProfile.ICODE_CHRYS_BINARY }, {
        profile: 'test', core: 'http://127.0.0.1:46831', daemon: 'http://127.0.0.1:46832', ui: '46833', chrys: undefined,
      })
      assert.equal(testProfile.ICODE_ACCOUNT_OAUTH_CALLBACK_PORT, undefined)
    })
    const environments = [['linux', 'prod', '38443'], ['linux', 'test', undefined], ['darwin', 'prod', undefined], ['win32', 'prod', undefined]] as const
    for (const [platform, profile, expected] of environments) {
      const preload = join(root, `platform-${platform}.mjs`)
      await writeFile(preload, `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; os.platform=()=>${JSON.stringify(platform)}; syncBuiltinESMExports();`)
      await rm(output)
      const clean = await check('ok', 'client.bootstrap.configuration.committed', { profile, reused: false }, async (assert: Assertions, run) => {
        await run(preload, { ICODE_PROFILE: profile })
        const clean = await readFile(output, 'utf8')
        assert.equal(clean.match(/^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=(.*)$/m)?.[1], expected)
        return clean
      })
      const explicit = clean.replace(/^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=.*\n/m, '') + 'ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=39443\n'
      await writeFile(output, explicit)
      await check('ok', 'client.bootstrap.configuration.committed', { profile, reused: true }, async (assert: Assertions, run) => {
        await run(preload, { ICODE_PROFILE: profile, ICODE_ACCOUNT_OAUTH_CALLBACK_PORT: '40443' })
        assert.match(await readFile(output, 'utf8'), /^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=39443$/m, 'reinstall must retain the saved explicit port')
      })
      await writeFile(output, clean.replace(/^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=.*\n/m, ''))
      await check('ok', 'client.bootstrap.configuration.committed', { profile, reused: true }, async (assert: Assertions, run) => {
        await run(preload, { ICODE_PROFILE: profile })
        assert.equal((await readFile(output, 'utf8')).match(/^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=(.*)$/m)?.[1], expected, 'old installations receive only their platform default')
      })
      await rm(output)
      await check('ok', 'client.bootstrap.configuration.committed', { profile, reused: false }, async (assert: Assertions, run) => {
        await run(preload, { ICODE_PROFILE: profile, ICODE_ACCOUNT_OAUTH_CALLBACK_PORT: '41443' })
        assert.match(await readFile(output, 'utf8'), /^ICODE_ACCOUNT_OAUTH_CALLBACK_PORT=41443$/m, 'fresh installs retain an explicit environment setting on every platform')
      })
    }
    const beforeConflict = await readFile(output, 'utf8')
    for (const name of ['ICODE_CORE_PORT', 'ICODE_DAEMON_PORT', 'ICODE_UI_PORT']) {
      await check('error', 'client.bootstrap.configuration.rejected', {}, async (assert: Assertions, run) => {
        await assert.rejects(run(undefined, { [name]: '41443' }), new RegExp(`conflicts with ${name}`))
        assert.equal(await readFile(output, 'utf8'), beforeConflict)
      })
    }
  } finally {
    await closeTestServer(server)
    await rm(root, { recursive: true, force: true })
  }
})
