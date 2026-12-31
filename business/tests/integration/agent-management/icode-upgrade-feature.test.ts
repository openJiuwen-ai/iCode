// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { waitFor } from '../../../../engineering/testing/async.js'
import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { ChrysRuntime, chrysPlatform } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import { configureSelectedChrys } from '../../../domain/agent-adapter-icode/src/client/configuration.js'
import { captureDataIdentity } from '../../../domain/agent-adapter-icode/src/client/installation-verification.js'
import { saveOperationHistory, saveUserDataCheckpoint, snapshotUserData } from '../../../domain/agent-adapter-icode/src/client/runtime-storage.js'

const execute = promisify(execFile)
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

async function upgradeFixture(flow: Flow, root: string, observed: ReturnType<typeof observedTestContext>) {
  const name = process.platform === 'win32' ? 'icode.exe' : 'icode'
  const entry = join(root, name), source = join(root, 'package'), archive = join(root, 'package.tar.gz')
  await mkdir(source)
  await writeNativeExecutable(entry, `#!${process.execPath}\nconsole.log('1.0.0')`)
  await writeNativeExecutable(join(source, name), `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.includes('--help')){fs.mkdirSync(process.env.PYAPP_INSTALL_DIR_CHRYS,{recursive:true});console.log('2.0.0')}else console.log('2.0.0')`)
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar'
  await execute(tar, ['-czf', archive, '-C', source, name])
  const bytes = await readFile(archive), platform = chrysPlatform()
  const catalog = { releases: [{ version: '2.0.0', publishedAt: new Date().toISOString(), artifacts: [{ id: `2.0.0:${platform}`, platform, fileName: 'package.tar.gz', size: bytes.length, sha256: digest(bytes), url: 'https://archive.example/package.tar.gz' }] }] }
  const config = join(root, 'engine', 'home', '.chrys')
  await mkdir(join(config, 'sessions'), { recursive: true })
  await writeFile(join(config, 'sessions', 'original.json'), '{"messages":[1]}')
  const runtime = new ChrysRuntime({
    dataDir: join(root, 'data'), binaryPath: entry, runtimeRoot: join(root, 'engine'), idlePollMs: 20, installTimeoutMs: 10_000,
    activeProcesses: async () => false, processBlockers: async () => [], trace: observed.context.observe,
    gateway: { async download(_feature, _url, destination) { await copyFile(archive, destination); return { size: bytes.length } } },
  })
  try {
    runtime.adoptInstallation(entry, 'pyapp', undefined, { config, sessionRoot: config }, '1.0.0')
    let operationId: string | undefined
    const upgrade = flow.operation({
      name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', read: () => observed.records,
      operationId: () => observed.records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade'
        && record.attributes?.['operation.id'] === operationId)?.operationId,
      checkpoints: { completed: { event: 'operation.completed', attributes: { name: 'chrys.runtime.upgrade' } } },
    })
    return await upgrade.checkpoint('completed', async (assert: Assertions) => {
      operationId = (await runtime.start('2.0.0', catalog, { requestId: randomUUID() })).id
      const result = await waitFor(() => runtime.operationSnapshot(), value => value.operation?.result === 'completed' && !value.active, 'upgrade completed')
      assert.equal(result.operation?.actualVersion, '2.0.0')
      assert.equal(result.operation?.installationEffect, 'target-verified')
      assert.equal(result.operation?.cleanupComplete, true)
      const operations = join(root, 'data', 'operations')
      const current = JSON.parse(await readFile(join(operations, 'upgrade.json'), 'utf8'))
      const rollback = JSON.parse(await readFile(join(operations, 'history.json'), 'utf8'))
      assert.equal(current.schemaVersion, 2)
      assert.equal(current.records.at(-1).verificationScope, 'installation')
      await assert.rejects(readFile(join(operations, `${operationId}.data.json`)), { code: 'ENOENT' })
      assert.equal(current.records.at(-1).state, 'finished')
      assert.equal(current.records.at(-1).result, 'completed')
      assert.equal(rollback.at(-1).phase, 'completed')
      assert.equal(rollback.at(-1).actualVersion, '2.0.0')
      assert.equal(rollback.at(-1).requestId, result.operation?.requestId)
      assert.equal(rollback.at(-1).id, operationId)
      return { entry, configRoot: config, operation: result.operation! }
    })
  } finally { await runtime.stop() }
}

flowTest('iCode upgrade records a verified completion path through the real runtime', {
  category: 'business', timeout: 60_000, feature: { id: 'chrys-upgrade', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-upgrade-feature-ok-'))
  const observed = observedTestContext('icode-upgrade-feature-ok')
  try {
    await upgradeFixture(flow, root, observed)
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('iCode upgrade records a failed path without hiding the failure', {
  category: 'business', timeout: 45_000, feature: { id: 'chrys-upgrade', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-upgrade-feature-fail-'))
  const observed = observedTestContext('icode-upgrade-feature-fail')
  const runtime = new ChrysRuntime({
    dataDir: root, binaryPath: join(root, 'missing'), trace: observed.context.observe,
    gateway: { async call() { throw new Error('catalog offline') }, async download() { throw new Error('unexpected download') } },
  })
  try {
    let operationId: string | undefined
    const upgrade = flow.operation({
      name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'error', read: () => observed.records,
      operationId: () => observed.records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade'
        && record.attributes?.['operation.id'] === operationId)?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'chrys.runtime.upgrade' } } },
    })
    await upgrade.checkpoint('result', async (assert: Assertions) => {
      operationId = (await runtime.start('1.0.0')).id
      const result = await waitFor(() => runtime.operationSnapshot(), value => !value.active, 'failed upgrade settled')
      assert.equal(result.operation?.result, 'failed')
      assert.match(result.operation?.error ?? '', /catalog offline/)
    })
  } finally {
    await runtime.stop(); await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true })
  }
})

for (const scenario of ['clean-restart', 'unfinished-cleanup', 'session-lock', 'new-session', 'new-config', 'legacy-session', 'process-exited', 'file-busy', 'data-changed', 'evidence-missing', 'evidence-unreadable'] as const) {
  flowTest(`iCode configuration access after upgrade and restart: ${scenario}`, {
    category: 'business', timeout: 60_000,
  }, async flow => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-inspection-config-')))
    const dataDir = join(root, 'data'), engine = join(root, 'engine')
    const observed = observedTestContext('icode-inspection-config')
    let busy = scenario === 'file-busy'
    let scans = 0
    let runtime: ChrysRuntime | undefined
    try {
      const { entry, configRoot, operation } = await upgradeFixture(flow, root, observed)
      const { id, toVersion: version } = operation
      const session = join(configRoot, 'sessions', 'new-session.json')
      const settings = join(configRoot, 'settings.yaml')
      if (['legacy-session', 'data-changed', 'evidence-missing', 'evidence-unreadable'].includes(scenario)) {
        const paths = operation.proof!.dataPaths!
        delete operation.verificationScope
        operation.proof!.dataIdentity = await captureDataIdentity(paths)
        await saveUserDataCheckpoint(dataDir, id, await snapshotUserData(paths))
      }
      const addedSession = scenario === 'new-session' || scenario === 'legacy-session' || scenario === 'clean-restart'
      if (addedSession) await writeFile(session, '{"messages":[]}')
      if (scenario === 'data-changed' || scenario === 'new-config') await writeFile(settings, 'mode: custom')
      const at = new Date().toISOString()
      if (scenario !== 'clean-restart') await saveOperationHistory(join(dataDir, 'operations', 'upgrade.json'), new Map(), scenario === 'legacy-session' ? {
        ...operation, state: 'installing', result: undefined, completedAt: undefined, installationEffect: 'unverified', cleanupComplete: false,
        issue: { code: 'data-changed', step: 'verify', message: 'changed', guidance: 'inspect', changedFiles: [session] },
        control: { id: randomUUID(), kind: 'reconcile', state: 'failed', startedAt: at, completedAt: at },
      } : { ...operation, state: 'installing', result: undefined, completedAt: undefined, cleanupComplete: false })
      if (scenario === 'session-lock') {
        const locks = join(configRoot, 'sessions', '.locks')
        await mkdir(locks, { recursive: true })
        await writeFile(join(locks, 'new-session.active.lock'), 'locked')
      }
      const checkpoint = join(dataDir, 'operations', `${id}.data.json`)
      if (scenario === 'evidence-missing') await rm(checkpoint)
      if (scenario === 'evidence-unreadable') await writeFile(checkpoint, '{')
      const client = new ChrysRuntime({
        dataDir, binaryPath: entry, runtimeRoot: engine, trace: observed.context.observe,
        idlePollMs: 1,
        processBlockers: async () => {
          scans++
          return busy || (scenario === 'process-exited' && scans === 1) ? [{ pid: 1, executable: entry, reason: 'injected' }] : []
        },
        gateway: { async download() { throw new Error('inspection cannot install') } },
      })
      runtime = client
      const settled = () => waitFor(() => client.operationSnapshot(), value => !value.active, 'installation inspection finished')
      await client.initialize()
      await settled()
      const target = { entry, target: entry, version, configRoot }
      const inspect = (blocked: boolean) => observedOperation(flow, () => observed.records, {
        name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read',
        attributes: { installed: true, versionKnown: true },
      }, async (assert: Assertions) => {
        const status = await client.status()
        if (scenario === 'process-exited') assert.equal(scans, 2)
        assert.equal(status.version, version)
        const read = async () => ({ status: { ...status, discovery: {
          state: 'single' as const, selected: entry, installations: [{ ...target, method: 'pyapp' as const, environment: {},
            paths: { config: { path: configRoot, confidence: 'verified' as const } } }],
        } } })
        const list = (category: 'agent' | 'model' | 'skill' | 'hook') => configureSelectedChrys({ action: 'chrys.configuration.list', target, category, readMode: 'file' }, dataDir, read)
        const categories = ['agent', 'model', 'skill', 'hook'] as const
        const mcp = () => configureSelectedChrys({ action: 'chrys.configuration.mcp', target }, dataDir, read)
        if (blocked) {
          assert.equal(status.operation?.issue?.code, scenario === 'legacy-session' ? 'data-changed' : scenario)
          for (const category of categories) await assert.rejects(list(category), /此 iCode 正在维护或需要检查/)
          await assert.rejects(mcp(), /此 iCode 正在维护或需要检查/)
        } else {
          assert.equal(status.operation?.cleanupComplete, true)
          assert.equal(status.operation?.result, 'completed')
          for (const category of categories) {
            const result = await list(category)
            assert.ok('inventory' in result && result.inventory)
          }
          const roles = await mcp()
          assert.ok('agents' in roles && Array.isArray(roles.agents))
          assert.equal(status.operation?.id, id)
          assert.equal(status.operation?.error, undefined)
          assert.equal(status.operation?.issue, undefined)
          assert.equal(await readFile(join(configRoot, 'sessions', 'original.json'), 'utf8'), '{"messages":[1]}')
          if (scenario === 'new-config') assert.equal(await readFile(settings, 'utf8'), 'mode: custom')
          if (addedSession) assert.equal(await readFile(session, 'utf8'), '{"messages":[]}')
        }
      })
      if (scenario === 'clean-restart' || scenario === 'unfinished-cleanup' || scenario === 'session-lock' || scenario === 'new-session' || scenario === 'new-config' || scenario === 'process-exited') {
        await inspect(false)
        return
      }
      await inspect(true)
      const reconcile = async (expected: 'failed' | 'completed') => observedOperation(flow, () => observed.records, {
        name: 'chrys.runtime.status', componentId: 'agent-adapter-icode', terminal: 'ok', event: 'chrys.status.read',
      }, async (assert: Assertions) => {
        const requestId = randomUUID()
        const receipt = await client.controlOperation({ action: 'operation-reconcile', operationId: id, requestId })
        assert.equal(receipt.operation?.control?.id, requestId)
        const result = await settled()
        assert.equal(result.operation?.control?.id, requestId)
        assert.equal(result.operation?.control?.state, expected)
        const status = await client.status()
        assert.equal(status.operation?.id, id)
        if (expected === 'failed') {
          await assert.rejects(readFile(join(dataDir, 'operations', 'history.json')), { code: 'ENOENT' })
          assert.equal(status.operation?.state, 'installing')
          assert.equal(status.operation?.installationEffect, 'unverified')
          assert.equal(result.operation?.control?.issue?.code, scenario)
          if (scenario !== 'file-busy') assert.equal(result.actions.recover, false)
          if (scenario === 'data-changed') {
            assert.deepEqual(status.operation?.issue?.changedFiles, [settings])
            assert.equal(await readFile(settings, 'utf8'), 'mode: custom')
          }
        }
      })
      if (scenario === 'legacy-session') {
        await reconcile('completed')
        await inspect(false)
        return
      }
      await reconcile('failed')
      await inspect(true)
      if (busy || scenario === 'data-changed') {
        if (scenario === 'data-changed') await rm(settings)
        busy = false
        await reconcile('completed')
        await inspect(false)
      }
    } finally {
      await runtime?.stop()
      await observed.context.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
}
