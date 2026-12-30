// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { waitFor } from '../../../../../engineering/testing/async.js'
import { processTrace } from '../../../../../operations/tests/support/applications/deployment/process-trace-flow.js'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { clientPlatformFiles, clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory } from '../../../../client/installation/src/platform-component-store.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

async function installRunnerProbe(root: string, entry: string) {
  const references = []
  for (const componentId of clientPlatformIds) {
    const files: Record<string, string> = {}
    for (const name of clientPlatformFiles[componentId]) files[name] = (['daemon/index.js', 'ui/server.js'].includes(name) ? await readFile(entry) : Buffer.from('export {};')).toString('base64')
    const bytes = Buffer.from(JSON.stringify({ componentId, version: '1.0.0', files }))
    const reference = { componentId, version: '1.0.0', sha256: sha256(bytes) }
    await stagePlatformComponent(join(root, 'state'), reference, bytes)
    references.push(reference)
  }
  await writePlatformInventory(join(root, 'state'), references)
  await writeFile(join(root, 'state', 'client.env'), `ICODE_INSTALL_ROOT=${root}\n`)
}

for (const componentId of ['client-daemon', 'client-web-gateway']) flowTest(`Runner reloads committed enrollment before restarting ${componentId}`, { category: 'business', timeout: 15_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-enrollment-'))
  const traced = processTrace(flow, root, { name: 'client.runner.stop', terminal: 'ok', checkpoints: {
    restarted: { event: 'client.runner.stopped', attributes: { component: componentId, childExited: true } },
  } })
  await traced.operation.checkpoint('restarted', async (assert: Assertions) => {
    const entry = join(root, 'identity.mjs'), launches = join(root, 'launches.ndjson')
    await writeFile(entry, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(launches)}, JSON.stringify({pid:process.pid,parentPid:process.ppid,nodeId:process.env.ICODE_NODE_ID,nodeCredential:process.env.ICODE_NODE_CREDENTIAL,pendingId:process.env.ICODE_PENDING_NODE_ID,pendingCredential:process.env.ICODE_PENDING_NODE_CREDENTIAL,localCredential:process.env.ICODE_LOCAL_CREDENTIAL,version:process.env.ICODE_COMPONENT_VERSION})+'\\n');
setInterval(()=>{},1000)`)
    await installRunnerProbe(root, entry)
    const pending = { ICODE_INSTALL_ROOT: root, ICODE_PENDING_NODE_ID: 'registered-node', ICODE_PENDING_NODE_CREDENTIAL: 'node-secret', ICODE_LOCAL_CREDENTIAL: 'local-secret' }
    const save = async (values: Record<string, string>) => {
      const temporary = join(root, 'state', 'client.env.tmp')
      await writeFile(temporary, Object.entries(values).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 })
      await rename(temporary, join(root, 'state', 'client.env'))
    }
    await save(pending)
    const runner = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('framework/client/installation/src/component-runner.ts'), componentId, entry], {
      env: { ...traced.env, ...pending }, stdio: 'ignore',
    })
    const exited = once(runner, 'exit')
    const readLaunches = (count: number) => waitFor(async () => {
      let text = ''
      try { text = await readFile(launches, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
      if (runner.exitCode !== null) throw new Error('Runner exited before child identity was recorded')
      return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    }, records => records.length >= count, 'Runner child identity', 5_000)
    try {
      const [first] = await readLaunches(1)
      assert.equal(first.pendingId, pending.ICODE_PENDING_NODE_ID)
      assert.equal(first.nodeId, undefined)
      await save({ ICODE_INSTALL_ROOT: root, ICODE_NODE_ID: pending.ICODE_PENDING_NODE_ID, ICODE_NODE_CREDENTIAL: pending.ICODE_PENDING_NODE_CREDENTIAL, ICODE_LOCAL_CREDENTIAL: pending.ICODE_LOCAL_CREDENTIAL })
      process.kill(first.pid, 'SIGTERM')
      const [, second] = await readLaunches(2)
      assert.notEqual(second.pid, first.pid)
      assert.equal(second.parentPid, first.parentPid)
      assert.equal(second.parentPid, runner.pid, 'the original service Runner must remain alive')
      assert.equal(second.nodeId, pending.ICODE_PENDING_NODE_ID)
      assert.equal(second.nodeCredential, pending.ICODE_PENDING_NODE_CREDENTIAL)
      assert.equal(second.pendingId, undefined)
      assert.equal(second.pendingCredential, undefined)
      assert.equal(second.localCredential, pending.ICODE_LOCAL_CREDENTIAL)
      assert.equal(second.version, '1.0.0')
    } finally {
      if (runner.exitCode === null) await writeFile(join(root, 'state/runners', `${componentId}.stop`), '')
      await exited
      await traced.collect()
      await rm(root, { recursive: true, force: true })
    }
  })
})

for (const state of ['missing', 'corrupt']) flowTest(`Runner rejects ${state} saved environment instead of inherited pending identity`, { category: 'business', timeout: 10_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-runner-enrollment-error-'))
  const traced = processTrace(flow, root, { name: 'client.runner.start', terminal: 'error', checkpoints: {
    rejected: { event: 'operation.failed', attributes: { name: 'client.runner.start' } },
  } })
  await traced.operation.checkpoint('rejected', async (assert: Assertions) => {
    const entry = join(root, 'must-not-start.mjs'), marker = join(root, 'started')
    await writeFile(entry, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'started')`)
    await installRunnerProbe(root, entry)
    const environment = join(root, 'state/client.env')
    if (state === 'missing') await rm(environment)
    else await writeFile(environment, 'PRIVATE-CORRUPT-ENVIRONMENT')
    const runner = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), resolve('framework/client/installation/src/component-runner.ts'), 'client-daemon', entry], {
      env: { ...traced.env, ICODE_INSTALL_ROOT: root, ICODE_PENDING_NODE_ID: 'old-node', ICODE_PENDING_NODE_CREDENTIAL: 'old-secret' }, stdio: ['ignore', 'ignore', 'pipe'],
    })
    let errors = ''
    runner.stderr.on('data', chunk => { errors += chunk })
    const exited = once(runner, 'exit')
    try {
      await waitFor(async () => {
        if (runner.exitCode !== null) return true
        try { await readFile(marker); return true } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return false }
      }, Boolean, 'Runner rejection of invalid saved environment', 5_000)
      assert.notEqual(runner.exitCode, null, 'invalid saved environment must terminate the Runner')
      assert.notEqual(runner.exitCode, 0)
      await assert.rejects(readFile(marker), { code: 'ENOENT' })
      assert.doesNotMatch(errors, /PRIVATE-CORRUPT-ENVIRONMENT|old-secret/)
      if (state === 'corrupt') assert.equal(await readFile(environment, 'utf8'), 'PRIVATE-CORRUPT-ENVIRONMENT')
      else await assert.rejects(readFile(environment), { code: 'ENOENT' })
    } finally {
      if (runner.exitCode === null) await writeFile(join(root, 'state/runners', 'client-daemon.stop'), '')
      await exited
      await traced.collect()
      await rm(root, { recursive: true, force: true })
    }
  })
})
