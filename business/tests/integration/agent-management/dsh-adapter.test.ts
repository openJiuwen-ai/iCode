// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment, withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { getActiveRemoteDesktop, setActiveRemoteDesktop, type RemoteDesktopCapabilities, type RemoteToolEnvironment } from '../../../../framework/shared/plugin-contracts/remote-delegation.js'
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { packAgentAdapterDsh } from '../../../domain/agent-adapter-dsh/pack.js'
import { probeDsh } from '../../../domain/agent-adapter-dsh/src/client/runtime.js'
import { dshWorkRuntime } from '../../../domain/agent-adapter-dsh/src/client/work-launch.js'
import { isSingleInstanceCliAbsent } from '../../../foundation/agent-management/src/client/cli-presence.js'
import { decompressZstdMultiFrame, readFirstZstdLine, scanZstdFrames } from '../../../domain/agent-adapter-dsh/src/client/zstd-frames.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { WindowsAgentEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'
import { dshHookCapabilities, dshNativeHooks } from '../../../foundation/hook-management/src/client/native/dsh.js'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

if (process.platform === 'linux') caseTest('WSL discovery selects native npm DSH and its matching Node for probe and web', {
  category: 'unit', reason: 'Use an isolated npm tree, Windows npm prefix, an incompatible PATH node and an actual adjacent interpreter.',
}, async () => {
  const home = await mkdtemp(join(tmpdir(), 'teams dsh linux '))
  try {
    const windows = join(home, 'mnt/c/Users/demo/AppData/Roaming/npm')
    const system = join(home, 'system')
    const bin = join(home, '.local/bin')
    const pkg = join(home, '.local/lib/node_modules/@deepseek-ai/dsh')
    for (const dir of [windows, system, bin, pkg]) await mkdir(dir, { recursive: true })
    await writeFile(join(windows, 'dsh'), '#!/bin/sh\necho 0.1.0\n', { mode: 0o755 })
    await writeFile(join(windows, 'dsh.cmd'), '@echo off')
    await writeFile(join(system, 'node'), '#!/bin/sh\necho v18.19.1\n', { mode: 0o755 })
    const env = { HOME: home, PATH: windows + ':' + system + ':/usr/bin:/bin', ICODE_CLIENT_MODE: 'remote-headless', DSH_HOME: join(home, 'custom'), API_KEY: 'secret' }
    assert.match((await probeDsh(env)).provider.lastError!, /Windows npm/)
    await writeFile(join(pkg, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh', bin: { dsh: './bin.js' }, engines: { node: '>=22' },
    }))
    await writeFile(join(pkg, 'bin.js'), '#!/usr/bin/env node\nconsole.log(process.argv[2] === "--version" ? "0.2.2-rc.5" : process.version)\n', { mode: 0o755 })
    const entry = join(bin, 'dsh')
    await symlink(join(pkg, 'bin.js'), entry)
    const minimal = { HOME: home, PATH: system }
    assert.equal(await isSingleInstanceCliAbsent('dsh', minimal), false)
    assert.match((await probeDsh(minimal)).provider.lastError!, /requires Node.js >=22/)
    const node = join(bin, 'node')
    const counter = join(home, 'version-checks')
    await writeFile(node, '#!/bin/sh\nif [ "$1" = --version ]; then echo checked >> "' + counter + '"; fi\nexec "' + process.execPath + '" "$@"\n', { mode: 0o755 })
    const result = await probeDsh(env)
    assert.equal(result.entry, entry)
    assert.equal(result.provider.health, 'healthy')
    assert.equal(result.provider.version, '0.2.2-rc.5')
    const launch = result.launch!
    assert.equal(launch.env?.DSH_HOME, env.DSH_HOME)
    assert.equal(launch.env?.API_KEY, undefined)
    assert.equal(execFileSync(launch.command, [...launch.args, 'web'], { env: { ...env, ...launch.env }, encoding: 'utf8' }).trim(), process.version)
    assert.equal(execFileSync('node', ['--version'], { env, encoding: 'utf8' }).trim(), 'v18.19.1')
    assert.equal((await probeDsh({ ...env, ICODE_DSH_COMMAND: join(home, 'missing') })).provider.detected, false)
    assert.equal((await probeDsh({ ...env, ICODE_DSH_COMMAND: join(windows, 'dsh') })).entry, join(windows, 'dsh'))
    assert.equal((await probeDsh(env)).provider.health, 'healthy')
    assert.equal(await readFile(counter, 'utf8'), 'checked\n')
    await writeFile(node, '#!/bin/sh\necho v18.19.1\n')
    assert.match((await probeDsh(env)).provider.lastError!, /requires Node.js >=22/)
    await writeFile(join(pkg, 'package.json'), '{}')
    assert.match((await probeDsh(env)).provider.lastError!, /bin declaration/)
  } finally { await rm(home, { recursive: true, force: true }) }
})

if (process.platform === 'linux') caseTest('DSH leaves the user command order intact when PATH already resolves Node', {
  category: 'unit', reason: 'Verify a standalone CLI and its subprocesses keep the preferred executable ahead of the Node directory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dsh-order-'))
  try {
    const preferred = join(root, 'preferred'), tools = join(root, 'tools')
    await mkdir(preferred)
    await mkdir(tools)
    await symlink(process.execPath, join(tools, 'node'))
    for (const dir of [preferred, tools]) {
      await writeFile(join(dir, 'helper'), '#!/bin/sh\necho ' + (dir === preferred ? 'preferred' : 'other') + '\n', { mode: 0o755 })
    }
    const env = { HOME: root, PATH: [preferred, root, tools].join(':') }
    for (const dir of [root, tools]) {
      const entry = join(dir, 'dsh')
      await writeFile(entry, '#!/usr/bin/env node\nconsole.log("0.2.3")\n', { mode: 0o755 })
      const result = await probeDsh({ ...env, ICODE_DSH_COMMAND: entry })
      assert.equal(result.provider.health, 'healthy')
      assert.equal(execFileSync('helper', [], { env: { ...env, ...result.launch!.env }, encoding: 'utf8' }).trim(), 'preferred')
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

async function makeFakeDshExecutable(dir: string, version: string, fail = false): Promise<string> {
  if (process.platform === 'win32') {
    const script = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.js')
    await mkdir(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'bin'), { recursive: true })
    await writeFile(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: './bin/dsh.js' } }))
    await writeFile(script, `#!/usr/bin/env node\n${fail ? 'process.exit(7)' : `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})`}\n`)
    const cmd = join(dir, 'dsh.cmd')
    await writeFile(cmd, `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\bin\\dsh.js" %*\r\n`)
    return cmd
  }
  const bin = join(dir, 'dsh')
  await writeFile(bin, `#!${process.execPath}\n${fail ? 'process.exit(7)' : `if (process.argv.includes('--version')) console.log(${JSON.stringify(version)})`}\n`, { mode: 0o755 })
  await chmod(bin, 0o755)
  return bin
}

if (process.platform === 'linux') caseTest('A live remote session keeps its environment until idle, including across concurrent refreshes', {
  category: 'unit', reason: 'Verify old and new requests use a consistent view and that only an idle binding is disposed.',
}, async () => {
  const previous = getActiveRemoteDesktop()
  const originalPath = process.env.PATH
  let generation = 1, releases = 0, busy = false
  let proceed!: () => void, notifyStarted!: () => void
  const advance = new Promise<void>(resolve => { proceed = resolve })
  const started = new Promise<void>(resolve => { notifyStarted = resolve })
  try {
    setActiveRemoteDesktop({
      endpointId: 'test-remote-session',
      toolEnvironment: async () => ({ attempt: generation, generation, state: 'ready', values: { PATH: '/bin-' + generation } }),
    } as unknown as RemoteDesktopCapabilities)
    const request = withRemoteTools(async (input: { action: string }) => {
      const before = toolProcessEnvironment().PATH
      if (input.action === 'native.create') { notifyStarted(); await advance }
      return { before, after: toolProcessEnvironment().PATH }
    }, { key: 'EXAMPLE_COMMAND', executable: 'example', busy: () => busy, release: async () => { releases++ } })
    const running = request({ action: 'native.create' })
    await started
    generation++
    assert.equal((await request({ action: 'adapter.probe' }) as { remote: { pinned: boolean } }).remote.pinned, true)
    busy = true
    proceed()
    assert.deepEqual(await running, { before: '/bin-1', after: '/bin-1' })
    assert.equal((await request({ action: 'adapter.probe' }) as { remote: { pinned: boolean } }).remote.pinned, true)
    assert.equal(releases, 0)
    busy = false
    assert.deepEqual(await request({ action: 'next' }), { before: '/bin-2', after: '/bin-2' })
    assert.equal(releases, 1)
    assert.equal(process.env.PATH, originalPath)
  } finally {
    proceed()
    setActiveRemoteDesktop(previous)
  }
})

if (process.platform === 'linux') caseTest('Remote DSH lookup sees a new PATH during an unrelated read without rebinding that read', {
  category: 'unit', reason: 'A configuration read must not pin the result of an explicit lookup to the previous shell generation.',
}, async () => {
  const previous = getActiveRemoteDesktop()
  const root = await mkdtemp(join(tmpdir(), 'teams-dsh-refresh-'))
  let notify!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { notify = resolve })
  const pending = new Promise<void>(resolve => { finish = resolve })
  let generation = 1
  try {
    const entry = await makeFakeDshExecutable(root, '0.2.3')
    setActiveRemoteDesktop({
      endpointId: 'lookup',
      toolEnvironment: async (refresh?: boolean) => {
        if (refresh) generation++
        return { generation, attempt: generation, state: 'ready', values: { HOME: root, PATH: generation === 1 ? '/bin' : root + ':/bin' } }
      },
    } as unknown as RemoteDesktopCapabilities)
    const request = withRemoteTools(async ({ action }: { action: string; refreshEnvironment?: boolean }) => {
      if (action === 'configuration.list') { notify(); await pending; return toolProcessEnvironment().PATH }
      return probeDsh(toolProcessEnvironment())
    }, { key: 'ICODE_DSH_COMMAND', executable: 'dsh', busy: () => false, release: async () => {} })
    const reading = request({ action: 'configuration.list' })
    await started
    const probe = await request({ action: 'adapter.probe', refreshEnvironment: true }) as { entry?: string; remote: { pinned: boolean } }
    finish()
    assert.equal(await reading, '/bin')
    assert.equal(probe.entry, entry)
    assert.equal(probe.remote.pinned, false)
  } finally {
    finish()
    setActiveRemoteDesktop(previous)
    await rm(root, { recursive: true, force: true })
  }
})

if (process.platform === 'linux') caseTest('A busy remote adapter refuses a redirected manual CLI without probing its replacement', {
  category: 'unit', reason: 'The saved executable target must be enforced even while an existing native session holds the old environment.',
}, async () => {
  const previous = getActiveRemoteDesktop()
  const root = await mkdtemp(join(tmpdir(), 'teams-dsh-manual-'))
  let busy = false, calls = 0, releases = 0
  try {
    setActiveRemoteDesktop({ endpointId: 'manual', toolEnvironment: async () => ({
      generation: 1, attempt: 1, state: 'ready', values: { HOME: root, PATH: '/bin' },
    }) } as unknown as RemoteDesktopCapabilities)
    const entry = join(root, 'dsh')
    for (const version of ['0.2.3', '0.2.4']) {
      await mkdir(join(root, version))
      await makeFakeDshExecutable(join(root, version), version)
    }
    await symlink(join(root, '0.2.3/dsh'), entry)
    const invoke = withRemoteTools(async (_input: unknown, _call: unknown, _caller: unknown) => {
      calls++
      return probeDsh(toolProcessEnvironment())
    }, { dataDir: root, key: 'ICODE_DSH_COMMAND', executable: 'dsh', busy: () => busy, release: async () => { releases++ } })
    const request = (action: string, extra = {}) => invoke({ action, ...extra }, undefined, { componentId: 'agent-management' }) as Promise<any>
    const { proof } = await request('entry.inspect', { entry })
    await request('entry.select', { entry, proof })
    assert.equal((await request('adapter.probe')).provider.version, '0.2.3')
    busy = true
    const before = calls
    await rm(entry)
    await symlink(join(root, '0.2.4/dsh'), entry)
    assert.equal((await request('adapter.probe')).provider.health, 'unavailable')
    await assert.rejects(request('adapter.launch'), /入口失效/)
    assert.equal(calls, before)
    busy = false
    await rm(entry)
    await symlink(join(root, '0.2.3/dsh'), entry)
    await writeFile(entry, '#!/bin/sh\necho 0.2.4\n')
    assert.equal((await request('adapter.probe')).provider.health, 'unavailable')
    await assert.rejects(request('adapter.launch'), /入口失效/)
    assert.equal(calls, before, 'do not run an unconfirmed replacement even for a version check')
    const updated = await request('entry.inspect', { entry })
    await request('entry.select', { entry, proof: updated.proof })
    assert.equal((await request('adapter.probe')).provider.version, '0.2.4')
    assert.equal(releases, 1, 'reconfirmation at the same path must retire the previous idle binding')

    const record = (await readdir(root)).find(name => name.startsWith('cli-') && name.endsWith('.json'))!
    await writeFile(join(root, record), JSON.stringify({ schema: 1, selected: { entry, target: await realpath(entry) } }))
    assert.equal((await request('adapter.probe')).provider.health, 'unavailable')
    await assert.rejects(request('adapter.launch'), /入口失效/)
    const status = await request('entry.status')
    assert.equal(status.selected, entry)
    await request('entry.reset', { revision: status.revision })
    assert.equal((await request('entry.status')).selected, undefined)
  } finally {
    setActiveRemoteDesktop(previous)
    await rm(root, { recursive: true, force: true })
  }
})

if (process.platform === 'linux') caseTest('A remote Worker reuses its environment, refreshes without restarting and validates explicit CLI selection', {
  category: 'unit',
  reason: 'Exercise packed management and DSH over a changing remote desktop capability, including failed refresh and stale manual confirmation.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-remote-cli-')))
  const ctx = observedTestContext('remote-cli-test').context
  const previous = getActiveRemoteDesktop()
  const base = { PATH: '/usr/bin:/bin', DSH_HOME: join(root, 'home') }
  let snapshot: RemoteToolEnvironment = { attempt: 1, generation: 1, state: 'ready', shell: 'bash', values: base }
  let next = snapshot
  let refreshes = 0
  const remoteDesktop = {
    endpointId: 'remote-cli-test',
    toolEnvironment: async (refresh?: boolean) => {
      if (refresh) { refreshes++; snapshot = next }
      return snapshot
    },
  } as RemoteDesktopCapabilities
  try {
    setActiveRemoteDesktop(remoteDesktop)
    const entry = await makeFakeDshExecutable(root, '0.2.3-alpha.3')
    const bundle = await packAgentAdapterDsh(releaseVersions.components['agent-adapter-dsh'], join(root, 'adapter.json'))
    const management = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'mgmt.json'))
    for (const [name, artifact] of [['dsh', bundle], ['mgmt', management]] as const) {
      const modulePath = join(root, name + '.mjs')
      await writeFile(modulePath, artifact.files['business.js']!)
      await ctx.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default,
        { dataDir: join(root, name + '-data'), lifecycle: 'installation-validation', remoteDesktop, ...(name === 'mgmt' ? { extensions: testAgentExtensions() } : {}) })
    }
    const service = ctx.get('agent-adapter-dsh') as { call(input: unknown, call?: unknown, caller?: unknown): Promise<any> }
    const managementApi = ctx.get('agent-management') as { call(input: unknown, peers: CallClientPlugin): Promise<any> }
    const probes: string[] = []
    const peers: CallClientPlugin = async (id, input) => {
      if (id === 'agent-adapter-dsh') return service.call(input, undefined, { componentId: 'agent-management' })
      const action = (input as { command?: { action?: string } }).command?.action
      const adapterId = id === 'agent-adapter-icode' ? 'chrys' : id.replace('agent-adapter-', '')
      if (action === 'adapter.probe') {
        probes.push(adapterId)
        if (adapterId === 'chrys') return { status: { discovery: { state: 'empty', installations: [] } } }
        return { provider: { detected: true, health: 'healthy', version: '1.0.0' }, entry: '/bin/' + adapterId }
      }
      if (action === 'adapter.launch') return { invocation: { command: '/bin/' + adapterId, args: [] } }
      if (action === 'work.capabilities') return { status: 'supported' }
      return { id: adapterId, name: id, uiBundleId: id, actions: ['adapter.probe'], workSessions: true }
    }
    const command = (action: string, values = {}) => managementApi.call({ action: 'adapter.call', adapterId: 'dsh', command: { action, ...values } }, peers)
    const refresh = () => managementApi.call({ action: 'environment.refresh', adapterId: 'dsh' }, peers)
    assert.equal((await command('adapter.probe')).provider.detected, false)
    next = { ...snapshot, attempt: 2, generation: 2, values: { ...base, PATH: root + ':' + base.PATH } }
    assert.equal((await refresh()).values, undefined)
    const detected = await command('adapter.probe')
    assert.equal(detected.entry, entry)
    assert.equal(detected.remote.manual, true)
    assert.equal(refreshes, 1)
    next = { ...snapshot, state: 'failed', failure: 'timeout', attempt: 3 }
    await refresh()
    const retained = await command('adapter.probe')
    assert.equal(retained.provider.health, 'healthy')
    assert.equal(retained.remote.failure, 'timeout')
    next = { ...snapshot, state: 'ready', failure: undefined, attempt: 4, generation: 3, values: base }
    await refresh()
    assert.equal((await command('adapter.probe')).provider.detected, false)
    await assert.rejects(service.call({ action: 'entry.status' }), /management/)
    await assert.rejects(command('entry.inspect', { entry: 'relative/dsh' }), /绝对路径/)
    const invalid = join(root, 'invalid', 'dsh')
    await assert.rejects(command('entry.inspect', { entry: invalid }), /^Error: 未找到该程序，请检查文件路径。$/)
    await mkdir(invalid, { recursive: true })
    await assert.rejects(command('entry.inspect', { entry: invalid }), /请选择可执行文件/)
    await rm(invalid, { recursive: true })
    await writeFile(invalid, '#!/bin/sh\necho invalid\n', { mode: 0o600 })
    await assert.rejects(command('entry.inspect', { entry: invalid }), /执行权限/)
    await chmod(invalid, 0o755)
    await assert.rejects(command('entry.inspect', { entry: invalid }), /^Error: 无法确认程序版本，请检查安装是否完整。$/)
    const first = await command('entry.inspect', { entry })
    await makeFakeDshExecutable(root, '0.2.3-alpha.4')
    await assert.rejects(command('entry.select', { entry, proof: first.proof }), /已变化/)
    const checked = await command('entry.inspect', { entry })
    await command('entry.select', { entry, proof: checked.proof })
    assert.equal((await command('adapter.probe')).remote.selected, entry)
    assert.ok((await command('attachment.list')).attached.includes('dsh'))
    const status = await command('entry.status')
    await rm(entry)
    assert.match((await command('adapter.probe')).remote.issue, /失效/)
    await command('entry.reset', { revision: status.revision })
    assert.equal((await command('adapter.probe')).remote.selected, undefined)
    assert.equal(refreshes, 3)
    const defaults = (changedAdapterId?: string) => managementApi.call({
      action: 'work.default.get', ...(changedAdapterId ? { changedAdapterId } : {}),
    }, peers)
    const original = await defaults()
    assert.ok(probes.includes('pi') && probes.includes('opencode'))
    probes.length = 0
    const updated = await defaults('opencode')
    assert.deepEqual(probes, ['opencode'])
    assert.deepEqual(updated.instances, original.instances)
    probes.length = 0
    await managementApi.call({ action: 'environment.refresh', adapterId: 'pi' }, peers)
    await defaults('opencode')
    assert.deepEqual(probes.sort(), ['opencode', 'pi'])
    probes.length = 0
    await defaults()
    assert.ok(probes.includes('pi') && probes.includes('opencode'))
    await assert.rejects(defaults('unknown-adapter'))
  } finally {
    setActiveRemoteDesktop(previous)
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Packaged DSH adapter handles probe, launch (dsh web), attachment gating, skill discovery and environment refresh', {
  category: 'unit',
  reason: 'Real packed agent-adapter-dsh and agent-management bundles validate adapter metadata, dsh web terminal launch args, unhealthy attachment rejection, lightweight presence without execution and environment refresh binding.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-adapter-')))
  const observed = observedTestContext('dsh-adapter-test')
  const ctx = observed.context
  try {
    const firstDir = join(root, 'first'), secondDir = join(root, 'second'), dshHome = join(root, 'dsh-home')
    await mkdir(firstDir); await mkdir(secondDir); await mkdir(dshHome)
    const firstEntry = await makeFakeDshExecutable(firstDir, '0.2.3-alpha.3')
    const secondEntry = await makeFakeDshExecutable(secondDir, '0.2.3-alpha.3')
    const brokenDir = join(root, 'broken'); await mkdir(brokenDir)
    const brokenEntry = await makeFakeDshExecutable(brokenDir, '0.2.3-alpha.3', true)

    const inherited: NodeJS.ProcessEnv = { ...process.env, ICODE_DSH_COMMAND: firstEntry, DSH_HOME: dshHome }
    let latest: WindowsAgentEnvironment = { PATH: process.env.PATH ?? '', ICODE_DSH_COMMAND: secondEntry, DSH_HOME: dshHome }
    const environment = new AgentEnvironment({
      platform: 'win32',
      inherited: () => inherited,
      readWindows: async () => latest,
    })

    const artifact = await packAgentAdapterDsh(releaseVersions.components['agent-adapter-dsh'] + '-test', join(root, 'adapter.json'))
    const modulePath = join(root, 'adapter.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: Context) => factory(context, { dataDir: join(root, 'state') }, environment)
    install.inject = ['observe']
    await ctx.plugin(install)
    const service = ctx.get('agent-adapter-dsh') as { call(input: unknown): Promise<any> }

    const description = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-dsh')
    assert.equal(description.id, 'dsh')
    assert.equal(description.toolType, 'dsh')
    assert.equal(description.name, 'DeepSeek Harness')
    assert.equal(description.nativeSessions, true)
    assert.ok(description.actions.includes('adapter.skill-discovery'))
    assert.ok(description.actions.includes('configuration.inspect'))
    assert.ok(description.actions.includes('configuration.application'))

    assert.deepEqual(await service.call({ action: 'adapter.skill-discovery' }), { detected: true })

    const probe = await service.call({ action: 'adapter.probe' })
    assert.equal(probe.provider.detected, true)
    assert.equal(probe.provider.health, 'healthy')
    assert.equal(probe.provider.version, '0.2.3-alpha.3')

    const launch = (await service.call({ action: 'adapter.launch' })).invocation
    assert.equal(typeof launch.command, 'string')
    assert.equal(launch.args.at(-1), 'web', 'clicking launch must start `dsh web`')

    const mgmtArtifact = await packAgentManagement(releaseVersions.components['agent-management'] + '-test', join(root, 'mgmt.json'))
    const mgmtModule = join(root, 'mgmt.mjs')
    await writeFile(mgmtModule, mgmtArtifact.files['business.js']!)
    await ctx.plugin((await importFixtureModule(pathToFileURL(mgmtModule).href)).default, { dataDir: join(root, 'mgmt-data'), lifecycle: 'installation-validation', extensions: testAgentExtensions() })
    const mgmt = ctx.get('agent-management') as { call(input: unknown, peers: CallClientPlugin): Promise<any> }
    const peers: CallClientPlugin = async (id, input) => id === 'agent-adapter-dsh'
      ? service.call(input)
      : { id: id.replace('agent-adapter-', ''), name: id, uiBundleId: id, actions: ['adapter.probe'] }

    const previousMode = process.env.ICODE_CLIENT_MODE, previousError = process.env.ICODE_REMOTE_AGENT_ENVIRONMENT_ERROR
    try {
      process.env.ICODE_CLIENT_MODE = 'remote-headless'
      process.env.ICODE_REMOTE_AGENT_ENVIRONMENT_ERROR = 'remote shell probe rejected'
      const detected = await mgmt.call({ action: 'adapter.call', adapterId: 'dsh', command: { action: 'adapter.probe' } }, peers)
      assert.equal(detected.provider.health, 'healthy')
      assert.equal(detected.entry, firstEntry)
      const skills = await mgmt.call({ action: 'skill.discovery' }, peers)
      assert.ok(skills.agents.some((agent: { id: string }) => agent.id === 'dsh'))
      const inventory = await mgmt.call({ action: 'session.instances' }, peers)
      assert.ok(inventory.instances.some((item: { owner: { adapterId: string }; installation: { status: string } }) =>
        item.owner.adapterId === 'dsh' && item.installation.status === 'ready'))
      await mgmt.call({ action: 'adapter.call', adapterId: 'dsh', command: { action: 'attachment.remove', id: 'dsh' } }, peers)
      await assert.rejects(mgmt.call({ action: 'terminal.launch', adapterId: 'dsh', cwd: root }, peers), /已从 Teams 移除/)
      await mgmt.call({ action: 'adapter.call', adapterId: 'dsh', command: { action: 'attachment.add', id: 'dsh' } }, peers)
    } finally {
      if (previousMode === undefined) delete process.env.ICODE_CLIENT_MODE
      else process.env.ICODE_CLIENT_MODE = previousMode
      if (previousError === undefined) delete process.env.ICODE_REMOTE_AGENT_ENVIRONMENT_ERROR
      else process.env.ICODE_REMOTE_AGENT_ENVIRONMENT_ERROR = previousError
    }

    const listed = (await service.call({ action: 'configuration.list', category: 'mcp' })).configuration
    const homeFile = listed.files.find((f: { layer: string }) => f.layer === 'home')
    const read = (await service.call({ action: 'configuration.read', category: 'mcp', binding: listed.binding, key: homeFile.key })).document
    const refreshed = await service.call({ action: 'adapter.probe', refreshEnvironment: true })
    assert.equal(refreshed.entry, secondEntry)
    await assert.rejects(
      service.call({ action: 'configuration.save', category: 'mcp', binding: listed.binding, key: homeFile.key, content: read.content, expectedRevision: read.revision }),
      /已变化|changed/,
    )

    latest = { PATH: process.env.PATH ?? '', ICODE_DSH_COMMAND: brokenEntry, DSH_HOME: dshHome }
    await service.call({ action: 'adapter.probe', refreshEnvironment: true })
    await mgmt.call({ action: 'adapter.call', adapterId: 'dsh', command: { action: 'attachment.remove', id: 'dsh' } }, peers)
    await assert.rejects(
      mgmt.call({ action: 'adapter.call', adapterId: 'dsh', command: { action: 'attachment.add', id: 'dsh' } }, peers),
      /version probe failed|启动|检测/,
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH native hook reader scans bridge plugins and hooks.json read-only across Home and initialized profiles', {
  category: 'unit',
  reason: 'Direct read-only hook-management provider test validates capabilities, static bridge + hooks.json listing and explicit write rejection without executing user scripts.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-hooks-')))
  try {
    await mkdir(join(root, 'profiles', 'web'), { recursive: true })
    await writeFile(join(root, 'hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', command: 'echo ok' }] } }))
    await writeFile(join(root, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: claude-bridge',
      '      name: "@deepseek-ai/dsh-hooks-claude-code"',
      '      config:',
      '        configPath: hooks.json',
    ].join('\n') + '\n')
    await writeFile(join(root, 'profiles', 'web', 'cordis.patch.yml'), [
      '- insert:',
      '    - id: codex-bridge',
      '      name: "@deepseek-ai/dsh-hooks-codex"',
      '      disabled: true',
    ].join('\n') + '\n')

    const target = { tool: 'dsh' as const, entry: '/fixture/dsh', target: '/fixture/dsh', configRoot: root, version: '0.2.3-alpha.3' }
    assert.equal(dshHookCapabilities.operations.list, true)
    assert.equal(dshHookCapabilities.operations.register, false)

    const listed = await dshNativeHooks({ action: 'hooks.list', target }) as { native: Array<{ event: string; state: string }>; diagnostics: string[] }
    assert.deepEqual(listed.diagnostics, [])
    assert.ok(listed.native.some(item => item.event === 'claude-code.bridge' && item.state === '配置启用'))
    assert.ok(listed.native.some(item => item.event === 'PreToolUse'))
    assert.ok(listed.native.some(item => item.event === 'codex.bridge' && item.state === '配置停用'))

    await assert.rejects(
      dshNativeHooks({ action: 'hooks.register', target, registrationId: 'r1', definition: { event: 'PreToolUse' }, delivery: { action: 'a.b' } }),
      /只读/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH pure-TS RFC 8878 Zstd frame scanner decodes multi-frame archives on Node 24 and rejects corrupt frames explicitly', {
  category: 'unit',
  reason: 'Verifies concatenated independent Zstd frames (including skippable frames) decode completely past Frame 0 on Node 24 while truncated, bad-magic, and reserved-block frames fail explicitly.',
}, () => {
  const frame0Text = `${JSON.stringify({ type: 'session/create', timestamp: '2026-12-09T10:00:00Z', data: { sessionId: 'dsh-mf-1', cwd: '/tmp/repo' } })}\n`
  const frame1Text = `${JSON.stringify({ type: 'session/title', timestamp: '2026-12-09T10:00:01Z', data: { title: 'Multi-frame DSH' } })}\n`
  const frame2Text = `${JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T10:00:02Z', data: { source: { kind: 'user' }, content: 'Fix frame boundary parsing' } })}\n`
  const frame3Text = `${JSON.stringify({ type: 'assistant/message', timestamp: '2026-12-09T10:00:03Z', data: { content: 'All frames decoded!' } })}\n`

  const f0 = zstdCompressSync(Buffer.from(frame0Text, 'utf8'))
  const f1 = zstdCompressSync(Buffer.from(frame1Text, 'utf8'))
  const skippablePayload = Buffer.from('dsh-meta', 'utf8')
  const skippable = Buffer.alloc(8 + skippablePayload.length)
  skippable.writeUInt32LE(0x184D2A55, 0)
  skippable.writeUInt32LE(skippablePayload.length, 4)
  skippablePayload.copy(skippable, 8)
  const f2 = zstdCompressSync(Buffer.from(frame2Text, 'utf8'))
  const f3 = zstdCompressSync(Buffer.from(frame3Text, 'utf8'))

  const concatenated = Buffer.concat([f0, f1, skippable, f2, f3])

  const rawSingleFrame = zstdDecompressSync(concatenated).toString('utf8')
  assert.equal(rawSingleFrame, frame0Text)

  const boundaries = scanZstdFrames(concatenated)
  assert.equal(boundaries.length, 5)
  assert.equal(boundaries[0]!.start, 0)
  assert.equal(boundaries[0]!.end, f0.length)
  assert.equal(boundaries[2]!.skippable, true)
  assert.equal(boundaries[4]!.end, concatenated.length)

  const decoded = decompressZstdMultiFrame(concatenated).toString('utf8')
  assert.equal(decoded, frame0Text + frame1Text + frame2Text + frame3Text)

  assert.throws(() => scanZstdFrames(Buffer.alloc(0)), /empty Zstd buffer/)
  assert.throws(() => scanZstdFrames(Buffer.from('not-zstd-bytes')), /invalid Zstd frame magic/)
  assert.throws(() => scanZstdFrames(concatenated.subarray(0, concatenated.length - 2)), /truncated Zstd/)

  const reservedBlockFrame = Buffer.from([
    0x28, 0xB5, 0x2F, 0xFD,
    0x20,
    0x01,
    0x07, 0x00, 0x00,
  ])
  assert.throws(() => scanZstdFrames(reservedBlockFrame), /reserved Block_Type=3/)

  const reservedFhdFrame = Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x08, 0x00, 0x01, 0x00, 0x00])
  assert.throws(() => scanZstdFrames(reservedFhdFrame), /reserved bit/)
})

caseTest('Packaged DSH adapter supports session.capture.list (v4 selection), session.export.*, and session.snapshot.* with user source filtering and stream skipping', {
  category: 'unit',
  reason: 'Real packed agent-adapter-dsh bundle verifies versioned .jsonl.zstd discovery, multi-frame Zstd export/snapshot decoding, user-only filtering, data.stream skipping, and safe tool-call parsing.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-sessions-')))
  const observed = observedTestContext('dsh-sessions-test')
  const ctx = observed.context
  try {
    const dshHome = join(root, 'dsh-home')
    const repoDir = join(root, 'repo')
    await mkdir(dshHome, { recursive: true })
    await mkdir(repoDir, { recursive: true })

    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: dshHome }
    const environment = new AgentEnvironment({ platform: 'linux', inherited: () => env })
    const artifact = await packAgentAdapterDsh('2.0.0-test', join(root, 'adapter.json'))
    assert.ok(artifact.manifest.peerActions?.includes('session.capture.list'))
    assert.ok(artifact.manifest.peerActions?.includes('session.snapshot.extract'))

    const modulePath = join(root, 'adapter.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: Context) => factory(context, { dataDir: join(root, 'state') }, environment)
    install.inject = ['observe']
    await ctx.plugin(install)
    const service = ctx.get('agent-adapter-dsh') as {
      call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any>
    }
    const mgmtCaller = { componentId: 'agent-management' }
    const dshOwner = { adapterId: 'dsh', instanceId: 'dsh', environment: 'local' as const }
    const installation = { id: 'dsh', configRoot: dshHome }

    const desc = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-dsh')
    assert.equal(desc.workSessions, true)
    assert.deepEqual(desc.snapshotFormats, ['dsh-session-jsonl-zstd'])
    assert.deepEqual(desc.sessionCapabilities, {
      capture: true,
      export: true,
      import: false,
      sessionIdFormat: 'opaque',
      canonicalToolId: 'dsh',
      sessionEnvVars: ['DSH_SESSION_ID'],
    })
    assert.ok(desc.actions.includes('session.capture.list'))
    assert.ok(desc.actions.includes('session.snapshot.extract'))

    await assert.rejects(
      service.call({ command: { action: 'session.capture.list', owner: dshOwner }, installation }, undefined, { componentId: 'other' }),
      /requires agent-management/,
    )

    const emptyList = await service.call(
      { command: { action: 'session.capture.list', owner: dshOwner }, installation },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(emptyList, { items: [] })

    const sessionDir = join(dshHome, 'sessions', '--repo-key--', 'dsh-sess-alpha')
    await mkdir(sessionDir, { recursive: true })
    const oldLines = [
      JSON.stringify({ type: 'session/create', timestamp: '2026-12-09T09:00:00Z', data: { sessionId: 'dsh-sess-alpha', cwd: repoDir } }),
      JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T09:00:01Z', data: { source: { kind: 'user' }, content: 'Old v3 prompt' } }),
    ].join('\n') + '\n'
    await writeFile(join(sessionDir, 'session.jsonl.zstd'), zstdCompressSync(Buffer.from(oldLines, 'utf8')))
    await writeFile(join(sessionDir, 'session.v3.jsonl.zstd'), zstdCompressSync(Buffer.from(oldLines, 'utf8')))

    const v4Frame0 = zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session/create', timestamp: '2026-12-09T10:00:00Z', data: { sessionId: 'dsh-sess-alpha', cwd: repoDir, provider: 'deepseek', model: 'deepseek-reasoner' } })}\n`,
      'utf8',
    ))
    const v4Frame1 = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'session/title', timestamp: '2026-12-09T10:00:01Z', data: { title: 'DSH Zstd V4 Session' } }),
      JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T10:00:02Z', data: { source: { kind: 'runtime-context' }, content: '<system-reminder>Injected runtime context</system-reminder>' } }),
      JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T10:00:03Z', data: { source: { kind: 'user' }, content: 'Update README and patch zstd parser' } }),
    ].join('\n') + '\n', 'utf8'))
    const v4Frame2 = zstdCompressSync(Buffer.from([
      JSON.stringify({
        type: 'assistant/message',
        timestamp: '2026-12-09T10:00:05Z',
        data: {
          stream: Array.from({ length: 200 }, (_, i) => ({ chunk: i, text: 'noise-stream-chunk' })),
          content: 'Patched parser and updated README cleanly.',
          usage: { inputTokens: 120, outputTokens: 40, reasoningTokens: 30, totalTokens: 190 },
        },
      }),
      JSON.stringify({
        type: 'tool-call',
        timestamp: '2026-12-09T10:00:04Z',
        data: { name: 'edit', arguments: JSON.stringify({ path: 'src/zstd-frames.ts', old: 'a', new: 'b' }) },
      }),
      JSON.stringify({
        type: 'tool-call',
        timestamp: '2026-12-09T10:00:04Z',
        data: { name: 'apply_patch', arguments: '*** Update File: README.md\n@@\n-old\n+new\n' },
      }),
      JSON.stringify({
        type: 'tool-call',
        timestamp: '2026-12-09T10:00:04Z',
        data: { name: 'shell', arguments: 'not valid json {{{' },
      }),
      JSON.stringify({
        type: 'tool-result',
        timestamp: '2026-12-09T10:00:04Z',
        data: { name: 'edit', content: 'ok' },
      }),
    ].join('\n') + '\n', 'utf8'))
    const v4Bytes = Buffer.concat([v4Frame0, v4Frame1, v4Frame2])
    const v4Path = join(sessionDir, 'session.v4.jsonl.zstd')
    await writeFile(v4Path, v4Bytes)

    const plainDir = join(dshHome, 'sessions', '--repo-key--', 'dsh-sess-plain')
    await mkdir(plainDir, { recursive: true })
    await writeFile(join(plainDir, 'session.v2.jsonl'), [
      JSON.stringify({ type: 'session/create', timestamp: '2026-12-09T08:00:00Z', data: { sessionId: 'dsh-sess-plain', cwd: repoDir } }),
      JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T08:00:01Z', data: { source: { kind: 'user' }, content: 'Plain jsonl prompt' } }),
    ].join('\n') + '\n')

    const outsideDir = join(root, 'outside')
    await mkdir(outsideDir, { recursive: true })
    await symlink(outsideDir, join(dshHome, 'sessions', '--symlinked--'))

    const listed = await service.call(
      { command: { action: 'session.capture.list', owner: dshOwner }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(listed.items.length, 2)
    const alphaItem = listed.items.find((item: { sessionId: string }) => item.sessionId === 'dsh-sess-alpha')
    assert.ok(alphaItem)
    assert.equal(alphaItem.sizeBytes, v4Bytes.length)
    assert.equal(alphaItem.cwd, repoDir)

    const targeted = await service.call(
      { command: { action: 'session.capture.list', owner: dshOwner, targetSessionIds: ['dsh-sess-alpha'] }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(targeted.items.length, 1)
    assert.equal(targeted.items[0].sessionId, 'dsh-sess-alpha')

    const caps = await service.call(
      { command: { action: 'session.export.capabilities' }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(caps.format, 'dsh-session-jsonl-zstd')
    assert.equal(caps.schemaVersion, 1)
    assert.deepEqual(caps.modes, ['full-stream'])
    assert.equal(caps.nativeImport, false)
    assert.equal(caps.source.sessionsRoot, join(dshHome, 'sessions'))

    const opened = await service.call(
      { command: { action: 'session.export.open', sessionId: 'dsh-sess-alpha', mode: 'full-stream', expectedOwner: dshOwner }, installation },
      undefined,
      mgmtCaller,
    )
    const chunks: Buffer[] = []
    let offset = 0
    let done = false
    let metadata: Record<string, unknown> | undefined
    while (!done) {
      const page = await service.call(
        { command: { action: 'session.export.read', handle: opened.handle, offset } },
        undefined,
        mgmtCaller,
      )
      chunks.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      done = page.done
      if (done) metadata = page.metadata
    }
    await service.call({ command: { action: 'session.export.close', handle: opened.handle } }, undefined, mgmtCaller)

    const exportedBytes = Buffer.concat(chunks)
    const expectedSha = createHash('sha256').update(v4Bytes).digest('hex')
    assert.deepEqual(exportedBytes, v4Bytes)
    assert.equal(metadata?.sha256, expectedSha)
    assert.equal(metadata?.bytes, v4Bytes.length)
    assert.equal(metadata?.turnCounter, 1)

    const stagedFile = join(root, 'staged-dsh.tmp')
    await writeFile(stagedFile, exportedBytes)

    const inspected = await service.call(
      { command: { action: 'session.snapshot.inspect', owner: dshOwner, filePath: stagedFile } },
      undefined,
      mgmtCaller,
    )
    assert.equal(inspected.compatible, true)
    assert.equal(inspected.format, 'dsh-session-jsonl-zstd')
    assert.equal(inspected.schemaVersion, 1)
    assert.equal(inspected.sessionId, 'dsh-sess-alpha')
    assert.equal(inspected.title, 'DSH Zstd V4 Session')
    assert.equal(inspected.cwd, repoDir)
    assert.equal(inspected.turnCounter, 1)

    const verified = await service.call(
      {
        command: {
          action: 'session.snapshot.verify',
          format: 'dsh-session-jsonl-zstd',
          filePath: stagedFile,
          expected: {
            sha256: expectedSha,
            bytes: v4Bytes.length,
            sessionId: 'dsh-sess-alpha',
            schemaVersion: 1,
            checkpoint: inspected.checkpoint,
            cwd: repoDir,
          },
        },
      },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(verified, { ok: true })

    await assert.rejects(
      service.call(
        {
          command: {
            action: 'session.snapshot.verify',
            format: 'dsh-session-jsonl-zstd',
            filePath: stagedFile,
            expected: {
              sha256: '0'.repeat(64),
              bytes: v4Bytes.length,
              sessionId: 'dsh-sess-alpha',
              schemaVersion: 1,
              checkpoint: inspected.checkpoint,
              cwd: repoDir,
            },
          },
        },
        undefined,
        mgmtCaller,
      ),
      /digest-mismatch/,
    )

    const readMessages = await service.call(
      { command: { action: 'session.snapshot.read-messages', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, offset: 0, limit: 20 } },
      undefined,
      mgmtCaller,
    )
    const userMessages = readMessages.messages.filter((m: { role: string }) => m.role === 'user')
    assert.equal(userMessages.length, 1, 'runtime-context user/message must be excluded')
    assert.equal(userMessages[0].content, 'Update README and patch zstd parser')
    assert.ok(!JSON.stringify(readMessages).includes('Injected runtime context'))
    assert.ok(!JSON.stringify(readMessages).includes('noise-stream-chunk'))

    const extracted = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, maxEvents: 3 } },
      undefined,
      mgmtCaller,
    )
    assert.equal(extracted.index.agentTool, 'dsh')
    assert.equal(extracted.index.sourceFormat, 'dsh-session-jsonl-zstd/v1')
    assert.equal(extracted.index.schemaVersion, 1)
    assert.equal(extracted.index.title, 'DSH Zstd V4 Session')
    assert.equal(extracted.index.totalTokens, 190)
    assert.equal(extracted.index.turnCount, 1)
    assert.equal(extracted.index.messageCount, 2)
    assert.equal(extracted.cwd, repoDir)
    assert.equal(extracted.eventsPage.events.length, 3)
    assert.equal(extracted.eventsPage.nextCursor, 3)
    assert.deepEqual(extracted.domainTurnsPage.touchedFiles.sort(), ['README.md', 'src/zstd-frames.ts'])
    const userDomainTurns = extracted.domainTurnsPage.turns.filter((t: { role: string }) => t.role === 'user')
    assert.equal(userDomainTurns.length, 1)
    assert.equal(userDomainTurns[0].content, 'Update README and patch zstd parser')

    const extractedPage2 = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, eventCursor: 3, maxEvents: 10 } },
      undefined,
      mgmtCaller,
    )
    assert.ok(extractedPage2.eventsPage.events.length >= 2)
    assert.equal(extractedPage2.eventsPage.nextCursor, undefined)
    assert.equal(extractedPage2.eventsPage.unparsedCount, 0)
    assert.equal(extractedPage2.eventsPage.gapCount, 0)
    assert.deepEqual(extractedPage2.domainTurnsPage, { turns: [], touchedFiles: [] })

    const turnsOnlyPage1 = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, maxTurns: 1, skipEvents: true } },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(turnsOnlyPage1.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(turnsOnlyPage1.domainTurnsPage.turns.length, 1)
    assert.equal(turnsOnlyPage1.domainTurnsPage.nextCursor, 1)
    assert.deepEqual(turnsOnlyPage1.domainTurnsPage.touchedFiles.sort(), ['README.md', 'src/zstd-frames.ts'])

    const turnsOnlyPage2 = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, turnCursor: 1, maxTurns: 10 } },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(turnsOnlyPage2.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(turnsOnlyPage2.domainTurnsPage.turns.length, 1)
    assert.deepEqual(turnsOnlyPage2.domainTurnsPage.touchedFiles, [])
    assert.equal(turnsOnlyPage2.domainTurnsPage.nextCursor, undefined)

    const eventsOnlyPage1 = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'dsh-session-jsonl-zstd', filePath: stagedFile, maxEvents: 2, skipTurns: true } },
      undefined,
      mgmtCaller,
    )
    assert.equal(eventsOnlyPage1.eventsPage.events.length, 2)
    assert.equal(eventsOnlyPage1.eventsPage.nextCursor, 2)
    assert.deepEqual(eventsOnlyPage1.domainTurnsPage, { turns: [], touchedFiles: [] })
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH snapshot codec parses real DSH v4 type=session header, epoch-ms time, request/context, and nested message.source model', {
  category: 'unit',
  reason: 'Regression test for real DSH 0.2.2-rc.5 session.v4.jsonl.zstd layout where Line 1 uses type=session (top-level id/cwd/createdAt), events carry top-level time ms, and assistant/message nests source/usage.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-v4-real-shape-')))
  try {
    const repoDir = join(root, 'workspace')
    await mkdir(repoDir, { recursive: true })
    const file = join(root, 'session.v4.jsonl.zstd')
    const sessionId = 'session-9e891bc3-ee4b-426d-bec7-187b4bc82da6'
    const frame0 = zstdCompressSync(Buffer.from(
      JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt: 1796819881341, cwd: repoDir, isSeeded: false, delegationDepth: 0 }) + '\n',
      'utf8',
    ))
    const frame1 = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'request/context', time: 1796819881400, data: { provider: 'deepseek', model: 'deepseek-flash' } }),
      JSON.stringify({ type: 'user/message', time: 1796819881500, data: { source: { kind: 'runtime-context' }, content: '<system-reminder>skip me</system-reminder>' } }),
      JSON.stringify({ type: 'user/message', time: 1796819881551, data: { source: { kind: 'user' }, content: 'Confirm E2E_CANARY_DSH_94' } }),
      JSON.stringify({
        type: 'assistant/message',
        time: 1796819882900,
        data: {
          message: {
            source: { provider: 'deepseek', model: 'deepseek-flash' },
            content: [{ type: 'text', text: 'Acknowledged E2E_CANARY_DSH_94' }],
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          },
        },
      }),
    ].join('\n') + '\n', 'utf8'))
    const raw = Buffer.concat([frame0, frame1])
    await writeFile(file, raw)

    const { inspectDshSnapshot, verifyDshSnapshot, extractDshSnapshot } = await import('../../../domain/agent-adapter-dsh/src/client/session-snapshot.js')
    const inspected = await inspectDshSnapshot(file)
    assert.equal(inspected.compatible, true)
    assert.equal(inspected.sessionId, sessionId)
    assert.equal(inspected.cwd, repoDir)
    assert.equal(inspected.turnCounter, 1)

    const verified = await verifyDshSnapshot(file, {
      sha256: createHash('sha256').update(raw).digest('hex'),
      bytes: raw.length,
      sessionId,
      schemaVersion: 1,
      checkpoint: inspected.checkpoint,
      cwd: repoDir,
    })
    assert.equal(verified.ok, true)

    const extracted = await extractDshSnapshot(file)
    assert.equal(extracted.index.sessionId, sessionId)
    assert.equal(extracted.index.agentTool, 'dsh')
    assert.equal(extracted.index.modelProvider, 'deepseek')
    assert.equal(extracted.index.modelId, 'deepseek-flash')
    assert.equal(extracted.index.totalTokens, 150)
    assert.equal(extracted.cwd, repoDir)
    assert.equal(extracted.index.createdAt, new Date(1796819881341).toISOString())
    assert.equal(extracted.index.updatedAt, new Date(1796819882900).toISOString())
    assert.equal(extracted.domainTurnsPage.turns.length, 2)
    assert.ok(extracted.domainTurnsPage.turns[0]!.content.includes('E2E_CANARY_DSH_94'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH Zstd decompressor enforces native maxOutputLength bomb protection and bounded Frame-0 header reads', {
  category: 'unit',
  reason: 'Verifies high-ratio Zstd compression bombs are rejected via Node native maxOutputLength before allocating unbounded memory, cumulative multi-frame budgets are enforced, and >64 KiB Frame-0 headers read boundedly without decompressing subsequent frames.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-zstd-hardening-')))
  try {
    const zeroBomb = zstdCompressSync(Buffer.alloc(2 * 1024 * 1024, 0))
    assert.ok(zeroBomb.length < 512, `expected tiny compressed bomb, got ${zeroBomb.length} bytes`)
    assert.throws(
      () => decompressZstdMultiFrame(zeroBomb, 4096),
      (err: unknown) => {
        assert.ok(err instanceof Error)
        assert.match(err.message, /capacity-exceeded/)
        const cause = err.cause as NodeJS.ErrnoException | undefined
        assert.equal(cause?.code, 'ERR_BUFFER_TOO_LARGE')
        return true
      },
    )

    const partA = zstdCompressSync(Buffer.alloc(3000, 0x61))
    const partB = zstdCompressSync(Buffer.alloc(3000, 0x62))
    assert.throws(() => decompressZstdMultiFrame(Buffer.concat([partA, partB]), 4096), /capacity-exceeded/)
    const exactA = zstdCompressSync(Buffer.alloc(4096, 0x61))
    const tinyB = zstdCompressSync(Buffer.from('extra', 'utf8'))
    assert.throws(() => decompressZstdMultiFrame(Buffer.concat([exactA, tinyB]), 4096), /capacity-exceeded/)
    assert.equal(decompressZstdMultiFrame(exactA, 4096).length, 4096)

    const lineBombPath = join(root, 'line-bomb.jsonl.zstd')
    await writeFile(lineBombPath, zstdCompressSync(Buffer.alloc(2 * 1024 * 1024, 0x61)))
    await assert.rejects(readFirstZstdLine(lineBombPath, 4096), /capacity-exceeded/)

    const skippablePayload = Buffer.from('dsh-header-meta', 'utf8')
    const skippable = Buffer.alloc(8 + skippablePayload.length)
    skippable.writeUInt32LE(0x184D2A52, 0)
    skippable.writeUInt32LE(skippablePayload.length, 4)
    skippablePayload.copy(skippable, 8)

    const headerObj = { type: 'session', version: 4, id: 'dsh-huge-f0', cwd: '/tmp/big-frame0' }
    const headerLine = JSON.stringify(headerObj)
    const hugeFrame0Payload = Buffer.from(`${headerLine}\n${randomBytes(120 * 1024).toString('hex')}\n`, 'utf8')
    const hugeFrame0 = zstdCompressSync(hugeFrame0Payload)
    assert.ok(hugeFrame0.length > 64 * 1024, `expected Frame 0 compressed > 64 KiB, got ${hugeFrame0.length}`)
    const corruptTrailingFrame1 = Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x08, 0xFF, 0xFF])
    const hugeArchivePath = join(root, 'huge-frame0.jsonl.zstd')
    await writeFile(hugeArchivePath, Buffer.concat([skippable, hugeFrame0, corruptTrailingFrame1]))

    const extractedHeaderLine = await readFirstZstdLine(hugeArchivePath, 64 * 1024)
    assert.equal(extractedHeaderLine, headerLine)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH listDshCaptureSessions isolates corrupt/truncated/bomb .zstd files while direct inspect/extract still fail explicitly', {
  category: 'unit',
  reason: 'Verifies one mid-write or corrupt .zstd file never aborts machine-wide DSH session discovery, large >64 KiB Frame-0 sessions are discovered cleanly, root-level errors still throw, and direct snapshot inspect/extract on corrupt files still fail explicitly.',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-discovery-isolation-')))
  try {
    const dshHome = join(root, 'dsh-home')
    const sessionsRoot = join(dshHome, 'sessions')
    const repoDir = join(root, 'repo')
    await mkdir(repoDir, { recursive: true })

    const { listDshCaptureSessions, locateDshSessionFile } = await import('../../../domain/agent-adapter-dsh/src/client/session-locator.js')
    const { inspectDshSnapshot, extractDshSnapshot } = await import('../../../domain/agent-adapter-dsh/src/client/session-snapshot.js')

    const healthyDir = join(sessionsRoot, '--proj--', 'dsh-healthy-1')
    await mkdir(healthyDir, { recursive: true })
    const healthyBytes = zstdCompressSync(Buffer.from([
      JSON.stringify({ type: 'session/create', timestamp: '2026-12-09T10:00:00Z', data: { sessionId: 'dsh-healthy-1', cwd: repoDir } }),
      JSON.stringify({ type: 'user/message', timestamp: '2026-12-09T10:00:01Z', data: { source: { kind: 'user' }, content: 'Hello DSH' } }),
    ].join('\n') + '\n', 'utf8'))
    const healthyFile = join(healthyDir, 'session.v4.jsonl.zstd')
    await writeFile(healthyFile, healthyBytes)

    const bigF0Dir = join(sessionsRoot, '--proj--', 'dsh-big-f0')
    await mkdir(bigF0Dir, { recursive: true })
    const bigF0Bytes = zstdCompressSync(Buffer.from(
      `${JSON.stringify({ type: 'session', version: 4, id: 'dsh-big-f0', cwd: repoDir })}\n${randomBytes(100 * 1024).toString('hex')}\n`,
      'utf8',
    ))
    assert.ok(bigF0Bytes.length > 64 * 1024)
    await writeFile(join(bigF0Dir, 'session.v4.jsonl.zstd'), bigF0Bytes)

    const truncDir = join(sessionsRoot, '--proj--', 'dsh-truncated')
    await mkdir(truncDir, { recursive: true })
    const truncFile = join(truncDir, 'session.v4.jsonl.zstd')
    await writeFile(truncFile, healthyBytes.subarray(0, 12))

    const corruptDir = join(sessionsRoot, '--proj--', 'dsh-corrupt')
    await mkdir(corruptDir, { recursive: true })
    const corruptFile = join(corruptDir, 'session.v4.jsonl.zstd')
    await writeFile(corruptFile, Buffer.from([0x28, 0xB5, 0x2F, 0xFD, 0x08, 0x00, 0x01, 0x00, 0x00]))

    const bombDir = join(sessionsRoot, '--proj--', 'dsh-bomb')
    await mkdir(bombDir, { recursive: true })
    const bombFile = join(bombDir, 'session.v4.jsonl.zstd')
    await writeFile(bombFile, zstdCompressSync(Buffer.alloc(2 * 1024 * 1024, 0x61)))

    const listed = await listDshCaptureSessions(sessionsRoot, {
      action: 'session.capture.list',
      owner: { adapterId: 'dsh', instanceId: 'dsh', environment: 'local' },
    })
    const ids = listed.items.map(item => item.sessionId).sort()
    assert.deepEqual(ids, ['dsh-big-f0', 'dsh-healthy-1'])
    assert.equal(await locateDshSessionFile(sessionsRoot, 'dsh-healthy-1'), healthyFile)

    await assert.rejects(inspectDshSnapshot(truncFile), /unsupported-format|truncated|ZSTD_error/i)
    await assert.rejects(extractDshSnapshot(truncFile), /unsupported-format|truncated|ZSTD_error/i)
    await assert.rejects(inspectDshSnapshot(corruptFile), /unsupported-format|reserved bit|ZSTD_error/i)
    await assert.rejects(extractDshSnapshot(corruptFile), /unsupported-format|reserved bit|ZSTD_error/i)

    const nonDirRoot = join(root, 'not-a-dir')
    await writeFile(nonDirRoot, 'plain-file')
    await assert.rejects(
      listDshCaptureSessions(nonDirRoot, {
        action: 'session.capture.list',
        owner: { adapterId: 'dsh', instanceId: 'dsh', environment: 'local' },
      }),
      /not a directory/,
    )
    const symlinkRoot = join(root, 'symlink-root')
    await symlink(sessionsRoot, symlinkRoot)
    await assert.rejects(
      listDshCaptureSessions(symlinkRoot, {
        action: 'session.capture.list',
        owner: { adapterId: 'dsh', instanceId: 'dsh', environment: 'local' },
      }),
      /symbolic DSH sessions root/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH 0.3 headless conversation reads every Zstd frame, joins split records and requires a matching completion', {
  category: 'unit', reason: 'The native v4 writer puts the header and chat into independent frames. A one-frame decoder drops all questions, and data.message contains reasoning alongside the visible answer.',
}, async () => {
  const { captureDshText } = await import('../../../domain/agent-adapter-dsh/src/client/session-snapshot.js')
  const root = await mkdtemp(join(tmpdir(), 'teams-dsh-v4-frames-'))
  try {
    const id = 'session-931d2ddc-ad04-4571-8ca5-105c1c7afffd'
    const command = { action: 'session.capture.text' as const, owner: { adapterId: 'dsh', instanceId: 'dsh', environment: 'local' as const }, sessionId: id }
    const path = join(root, 'session.v4.jsonl.zstd')
    const line = (type: string, data: unknown) => JSON.stringify({ type, time: 1796819881400, data }) + '\n'
    const header = JSON.stringify({ type: 'session', version: 4, id, cwd: root }) + '\n'
    const user = line('user/message', { id: 'q', source: { kind: 'user' }, content: [{ type: 'text', text: '48 + 37' }] })
    const injected = line('user/message', { id: 'hidden', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'hidden' }] })
    const context = line('request/context', { provider: 'deepseek-official', model: 'deepseek-flash' })
    const noise = line('request/header', { header: randomBytes(200_000).toString('base64') })
    const reply = line('assistant/message', {
      turn: 1, step: 0, message: {
        id: 'a', role: 'assistant', source: { provider: 'deepseek-official', model: 'deepseek-flash' },
        content: [{ type: 'reasoning', text: 'hidden' }, { type: 'text', text: '85' }],
      },
    })
    const end = line('turn/end', { turn: 1, reason: { kind: 'completed' } })
    const pieces = [header, user.slice(0, 27), user.slice(27) + injected, context + noise, reply, end]
    const bytes = Buffer.concat(pieces.map(text => zstdCompressSync(Buffer.from(text))))
    await writeFile(path, bytes)
    const visible = await captureDshText(path, command)
    assert.deepEqual(visible.turns.map(item => [item.turnId, item.role, item.content, item.turnNumber, item.phase]), [
      ['q', 'user', '48 + 37', 1, undefined], ['a', 'assistant', '85', 1, 'final'],
    ])
    await writeFile(path, bytes.subarray(0, bytes.length - 1))
    await assert.rejects(captureDshText(path, command), /truncated DSH Zstd frame/)
    const plainPath = join(root, 'session.v4.jsonl')
    await writeFile(plainPath, header + user + reply)
    const pending = await captureDshText(plainPath, command)
    assert.equal(pending.turns[1]?.phase, 'unknown')
    await writeFile(plainPath, end, { flag: 'a' })
    const completed = await captureDshText(plainPath, { ...command, cursor: pending.cursor })
    assert.equal(completed.replace, true)
    assert.equal(completed.turns[1]?.phase, 'final')
    await writeFile(plainPath, header + user + reply + line('turn/end', { turn: 2, reason: { kind: 'completed' } }))
    assert.equal((await captureDshText(plainPath, command)).turns[1]?.phase, 'unknown')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH project terminal passes each prompt through stdin to the same native session and exits on /exit', {
  category: 'unit',
  reason: 'The terminal must preserve native identity across turns without interpreting user input as shell arguments.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-project-'))
  try {
    const entry = await makeFakeDshExecutable(root, '0.2.3-alpha.3')
    const script = process.platform === 'win32' ? join(root, 'node_modules', '@deepseek-ai', 'dsh', 'bin', 'dsh.js') : entry
    await writeFile(script, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('0.2.3-alpha.3')
else console.log(JSON.stringify([process.argv.slice(2),require('node:fs').readFileSync(0,'utf8')]))
`)
    const environment = new AgentEnvironment({ inherited: () => ({ ...process.env, ICODE_DSH_COMMAND: entry, DSH_HOME: root }) })
    const runtime = await environment.use(dshWorkRuntime)
    const invocation = runtime.terminal('native-1')
    const output = execFileSync(invocation.command, invocation.args, {
      input: 'first\n--session-id other\n/exit\n', encoding: 'utf8', timeout: 10000, env: { ...process.env, ...invocation.environment },
    })
    assert.deepEqual(output.split('DSH > ').filter(Boolean).map(value => JSON.parse(value)), [
      [['headless', '--session-id', 'native-1', '-'], 'first'],
      [['headless', '--session-id', 'native-1', '-'], '--session-id other'],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
