// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { environmentFixture } from '../../../support/client/environment-fixture.js'
import { ClientEnvironmentSettings, applyPendingClientEnvironment, clientServiceOrigin } from '../../../../client/application/src/environment-settings.js'
import { recoverEnvironmentSwitch } from '../../../../client/application/src/environment-history.js'
import { executeManagement } from '../../../../client/installation/src/management/execute.js'
import type { ServiceAdapter } from '../../../../client/installation/src/management/lifecycle.js'
import { loadInstallation } from '../../../../client/installation/src/management/installation.js'
import { parseClientEnvironment } from '../../../../client/installation/src/management/installation.js'
import { prepareClientStartup } from '../../../../client/application/src/prepare-startup.js'
import { copyInstallState } from '../../../../client/installation/src/client-install.js'
import { prepareClientReinstallCopy } from '../../../../client/application/src/reinstall-state.js'
import { acquireManagementLock } from '../../../../client/installation/src/management/lock.js'

caseTest('installation adapter reads the plugin configuration without exposing installation credentials', {
  category: 'unit', reason: 'Isolated installation files verify the public runtime snapshot and plugin configuration boundary.',
}, async () => {
  for (const input of ['file:///tmp', 'http://remote.example', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com/?token=secret', 'https://example.com/#hash', 'https://example.com\nEVIL=1']) assert.throws(() => clientServiceOrigin(input))
  const f = await environmentFixture()
  try {
    assert.ok(!JSON.stringify(await f.settings.state()).includes('secret'))
    const before = await readFile(f.file, 'utf8')
    await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.equal((await f.settings.state()).saved.serverUrl, 'https://new.example')
    await writeFile(f.configuration, '{"schema":1,"serverUrl":"https://new.example","businessUrl":"https://new.example","credential":"secret"}')
    await assert.rejects(f.settings.state(), /无效/)
    const preview = new ClientEnvironmentSettings({ ...f.active, installRoot: undefined })
    assert.equal((await preview.state()).editable, false)
  } finally { await f.cleanup() }
})

caseTest('environment projection and formal startup reject empty configuration instead of retaining old service addresses', {
  category: 'unit', reason: 'Actual installation files and startup entries reject corrupt projections before returning launcher addresses; only ENOENT is treated as unconfigured.',
}, async () => {
  const f = await environmentFixture()
  let calls = 0
  const configuration = { read: async (input: Parameters<typeof f.configurationReader.read>[0]) => { calls++; return f.configurationReader.read(input) } }
  const settings = new ClientEnvironmentSettings(f.active, configuration)
  try {
    const before = await readFile(f.file, 'utf8')
    assert.deepEqual((await settings.state()).saved, f.active.active)
    assert.equal(await settings.needsApply(), false)
    assert.deepEqual(await prepareClientStartup(f.root, 'test', { configuration }), {})
    await mkdir(join(f.dataDir, 'plugins/client-configuration/data'), { recursive: true })
    for (const text of ['', ' \n\t', 'malformed-private-token']) {
      await writeFile(f.configuration, text)
      await assert.rejects(settings.state(), /客户端配置文件无效/)
      await assert.rejects(settings.needsApply(), /客户端配置文件无效/)
      await assert.rejects(settings.applyPending(), /客户端配置文件无效/)
      await assert.rejects(prepareClientStartup(f.root, 'test', { configuration, stopped: async () => true }), /客户端配置文件无效/)
      await assert.rejects(applyPendingClientEnvironment(f.root, 'test', async () => true, configuration), /客户端配置文件无效/)
      assert.equal(calls, 0, 'corrupt projections must be rejected before plugin validation or environment mutation')
      assert.equal(await readFile(f.configuration, 'utf8'), text)
      assert.equal(await readFile(f.file, 'utf8'), before)
    }
    await rm(f.configuration)
    await mkdir(f.configuration)
    await assert.rejects(settings.state(), { code: 'EISDIR' })
    await assert.rejects(prepareClientStartup(f.root, 'test', { configuration }), { code: 'EISDIR' })
    await rm(f.configuration, { recursive: true })
    assert.deepEqual((await settings.state()).saved, f.active.active)
    assert.deepEqual(await prepareClientStartup(f.root, 'test', { configuration }), {})
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.equal(calls, 0)
  } finally { await f.cleanup() }
})

caseTest('OS startup rejects a live client and reuses an applied projection without waiting for the management lock', {
  category: 'unit', reason: 'Actual startup preparation, a live runner PID and the real management lock verify safe OS startup and prevent the CLI-start health-wait deadlock.',
}, async () => {
  const f = await environmentFixture()
  try {
    await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    const before = await readFile(f.file, 'utf8')
    const directory = join(f.dataDir, 'runners')
    await mkdir(directory)
    const runner = join(directory, 'client-daemon.pid')
    await writeFile(runner, String(process.pid))
    await assert.rejects(prepareClientStartup(f.root, 'test', { configuration: f.configurationReader }), /restart/)
    assert.equal(await readFile(f.file, 'utf8'), before)
    await rm(runner)
    const applied = await prepareClientStartup(f.root, 'test', { configuration: f.configurationReader, stopped: async () => true })
    assert.equal(applied.ICODE_SERVER_URL, 'https://new.example')
    const release = await acquireManagementLock(f.root)
    let timer: NodeJS.Timeout | undefined
    try {
      const result = await Promise.race([prepareClientStartup(f.root, 'test'), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('startup waited for the management lock')), 1_000) })])
      assert.equal(result.ICODE_SERVER_URL, 'https://new.example')
    } finally { clearTimeout(timer); await release() }
  } finally { await f.cleanup() }
})

caseTest('switching control origin archives old deployment receipts and creates a fresh pending identity', { category: 'unit', reason: 'Real isolated installation files verify environment persistence, identity isolation and crash recovery without starting OS services.' }, async () => {
  const f = await environmentFixture()
  try {
    await writeFile(join(f.dataDir, 'host-deployment.json'), JSON.stringify({ phase: 'completed', instruction: { host: { nodeId: 'old-node' } } }))
    await writeFile(join(f.dataDir, 'platform-updates.json'), JSON.stringify({ items: [{ phase: 'completed' }] }))
    await writeFile(join(f.dataDir, 'core-operations.json'), '[["old-operation",{"status":"succeeded"}]]')
    await writeFile(join(f.dataDir, 'platform.json'), '{"currentVersion":"2.0.0"}')
    await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    const saved = await f.settings.state()
    assert.equal(parseClientEnvironment(await readFile(f.file, 'utf8')).ICODE_SERVER_URL, 'https://old.example')
    await f.settings.applyPending()
    const env = parseClientEnvironment(await readFile(f.file, 'utf8'))
    assert.equal(saved.restartRequired, true)
    assert.equal(saved.active.serverUrl, 'https://old.example')
    assert.equal(saved.saved.serverUrl, 'https://new.example')
    assert.equal(env.ICODE_NODE_ID, undefined)
    assert.equal(env.ICODE_NODE_CREDENTIAL, undefined)
    assert.match(env.ICODE_PENDING_NODE_CREDENTIAL, /^[A-Za-z0-9_-]{43}$/)
    assert.notEqual(env.ICODE_PENDING_NODE_ID, 'old-node')
    assert.equal(env.ICODE_LOCAL_CREDENTIAL, 'local-secret')
    assert.equal(env.CUSTOM_SETTING, 'keep-me')
    assert.equal(env.ICODE_UI_PORT, '46833')
    if (process.platform !== 'win32') assert.equal((await stat(f.file)).mode & 0o777, 0o600)
    assert.equal(await readFile(join(f.dataDir, 'platform.json'), 'utf8'), '{"currentVersion":"2.0.0"}')
    const histories = await readdir(join(f.dataDir, 'environment-history'))
    assert.equal(histories.length, 1)
    const archive = join(f.dataDir, 'environment-history', histories[0])
    assert.ok((await readFile(join(archive, 'host-deployment.json'), 'utf8')).includes('old-node'))
    await assert.rejects(readFile(join(f.dataDir, 'host-deployment.json')), { code: 'ENOENT' })
    await assert.rejects(readFile(join(f.dataDir, 'environment-switch.json')), { code: 'ENOENT' })
    const fresh = new ClientEnvironmentSettings({ ...f.active, active: saved.saved, deviceBound: false })
    assert.equal((await fresh.state()).restartRequired, false)
  } finally { await f.cleanup() }
})

caseTest('active login and unfinished deployment block environment changes without changing installation files', { category: 'unit', reason: 'Real isolated installation files verify environment persistence, identity isolation and crash recovery without starting OS services.' }, async () => {
  const f = await environmentFixture()
  try {
    await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    const before = await readFile(f.file, 'utf8')
    await writeFile(f.session, JSON.stringify({ businessUrl: 'https://old.example', session: { accessToken: 'private' } }))
    await assert.rejects(f.settings.applyPending(), /退出/)
    await writeFile(f.session, JSON.stringify({ businessUrl: 'https://old.example', session: null }))
    await writeFile(join(f.dataDir, 'host-deployment.json'), JSON.stringify({ phase: 'switching' }))
    await assert.rejects(f.settings.applyPending(), /现有部署计划/)
    assert.equal(await readFile(f.file, 'utf8'), before)
    await rm(join(f.dataDir, 'host-deployment.json'))
    await rm(f.session)
    await assert.rejects(f.settings.applyPending(), /会话文件缺失/)
    await writeFile(f.session, 'invalid-private-session-token')
    await assert.rejects(f.settings.applyPending(), { message: '账号会话配置无效' })
    assert.equal(await readFile(f.file, 'utf8'), before)
  } finally { await f.cleanup() }
})

caseTest('a separate business origin retains the control device identity and deployment history', { category: 'unit', reason: 'Real isolated installation files verify environment persistence, identity isolation and crash recovery without starting OS services.' }, async () => {
  const f = await environmentFixture()
  try {
    await f.save({ serverUrl: 'https://old.example', businessUrl: 'https://business.example' })
    const saved = await f.settings.state()
    await f.settings.applyPending()
    const env = parseClientEnvironment(await readFile(f.file, 'utf8'))
    assert.equal(env.ICODE_NODE_CREDENTIAL, 'old-node-secret')
    assert.equal(env.ICODE_NODE_ID, 'old-node')
    assert.equal(saved.saved.businessUrl, 'https://business.example')
    assert.equal(saved.restartRequired, true)
  } finally { await f.cleanup() }
})

caseTest('interrupted environment switches recover according to the committed environment revision', { category: 'unit', reason: 'Real isolated installation files verify environment persistence, identity isolation and crash recovery without starting OS services.' }, async () => {
  for (const committed of [false, true]) {
    const f = await environmentFixture()
    try {
      const before = await readFile(f.file, 'utf8'), after = before.replaceAll('https://old.example', 'https://new.example')
      const id = '11111111-1111-4111-8111-111111111111', archive = join(f.dataDir, 'environment-history', id)
      await mkdir(archive, { recursive: true })
      const file = join(f.dataDir, 'core-operations.json')
      await writeFile(file, '["preserve"]')
      if (!committed) await rename(file, join(archive, 'core-operations.json'))
      if (committed) await writeFile(f.file, after)
      const hash = (x: string) => createHash('sha256').update(x).digest('hex')
      await writeFile(join(f.dataDir, 'environment-switch.json'), JSON.stringify({ schema: 1, id, before: hash(before), after: hash(after), files: ['core-operations.json'] }))
      await recoverEnvironmentSwitch(f.dataDir)
      assert.equal(await readFile(committed ? join(archive, 'core-operations.json') : file, 'utf8'), '["preserve"]')
      assert.equal(await readFile(f.file, 'utf8'), committed ? after : before)
      await assert.rejects(readFile(join(f.dataDir, 'environment-switch.json')), { code: 'ENOENT' })
    } finally { await f.cleanup() }
  }
})

caseTest('manual restart applies pending environment only after the installation stops', {
  category: 'unit', reason: 'Actual management executor with isolated installation files and controlled OS effects verifies deferred application without automatic restart.',
}, async () => {
  const f = await environmentFixture()
  try {
    const before = await readFile(f.file, 'utf8')
    await f.save({ serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    assert.equal(await readFile(f.file, 'utf8'), before)
    let stopped = false
    const events: string[] = []
    const installation = await loadInstallation(f.root, 'test')
    const services: ServiceAdapter = {
      inspect: async () => ['daemon', 'gateway'].map(name => ({ name: name as 'daemon' | 'gateway', state: stopped ? 'stopped' as const : 'running' as const, detail: 'fixture' })),
      stopped: async () => stopped, owns: async () => true,
      stop: async name => { events.push('stop:' + name); stopped = true },
      start: async name => { stopped = false; events.push('start:' + name); assert.equal(parseClientEnvironment(await readFile(f.file, 'utf8')).ICODE_SERVER_URL, 'https://new.example') },
    }
    const probe = { health: async () => ({ healthy: true, detail: 'fixture', pid: 123 }), listening: async () => !stopped }
    await assert.rejects(executeManagement(installation, 'start', { services, probe, startupConfiguration: f.configurationReader }), /restart/)
    assert.equal(events.length, 0)
    await executeManagement(installation, 'restart', { services, probe, startupConfiguration: f.configurationReader })
    assert.deepEqual(events, ['stop:gateway', 'stop:daemon', 'start:daemon', 'start:gateway'])
    assert.equal((await f.settings.state()).saved.serverUrl, 'https://new.example')
    assert.equal(await f.settings.needsApply(), false)
    await executeManagement(installation, 'start', { services, probe, startupConfiguration: f.configurationReader })
  } finally { await f.cleanup() }
})

caseTest('explicit full repair excludes old work pointers while preserving every source record and device binding', {
  category: 'unit', reason: 'Exercises the replacement policy under the full installer ownership contract; active, terminal and damaged journals remain in the original state and cannot execute from the candidate.',
}, async () => {
  const f = await environmentFixture()
  const planId = 'a'.repeat(64), directory = join(f.dataDir, 'deployment-plans', planId), candidate = join(f.root, 'candidate')
  const file = join(directory, 'host-deployment.json')
  const snapshot = (phase: string) => JSON.stringify({ schema: 1, phase, instruction: { planId } })
  try {
    await mkdir(directory, { recursive: true })
    await mkdir(candidate)
    const identity = await readFile(f.file, 'utf8')
    for (const bytes of [...['preparing', 'ready', 'switching', 'restoring', 'rolled-back', 'unknown'].map(snapshot), '{', JSON.stringify({ schema: 1, phase: 'completed', instruction: { planId: 'b'.repeat(64) } })]) {
      await rm(join(candidate, 'state'), { recursive: true, force: true })
      await writeFile(file, bytes)
      await copyInstallState(f.root, candidate, prepareClientReinstallCopy)
      assert.equal(await readFile(file, 'utf8'), bytes)
      assert.equal(await readFile(join(candidate, 'state/client.env'), 'utf8'), identity)
      await assert.rejects(stat(join(candidate, 'state/deployment-plans')), { code: 'ENOENT' })
    }
    await rm(file)
    assert.ok((await prepareClientReinstallCopy(f.dataDir)).includes('deployment-plans'))
    await rm(directory, { recursive: true })
    await symlink(candidate, directory, 'dir')
    await rm(join(candidate, 'state'), { recursive: true })
    await copyInstallState(f.root, candidate, prepareClientReinstallCopy)
    await assert.rejects(stat(join(candidate, 'state/deployment-plans')), { code: 'ENOENT' })
  } finally { await f.cleanup() }
})
