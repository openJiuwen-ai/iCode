// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { packAgentAdapterDsh } from '../../../domain/agent-adapter-dsh/pack.js'
import { DshNativeSessions } from '../../../domain/agent-adapter-dsh/src/client/native-sessions.js'
import { packAgentExecution } from '../../../foundation/agent-execution/pack.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { SessionSnapshot } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { getActiveRemoteDesktop, setActiveRemoteDesktop, type RemoteDesktopCapabilities } from '../../../../framework/shared/plugin-contracts/remote-delegation.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

const fixtureScript = resolve(import.meta.dirname, './fixtures/dsh-acp-server.mjs')

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise(r => setTimeout(r, 15))
  }
  assert.fail('Timed out waiting for DSH ACP session state')
}

caseTest('DSH native sessions drive ACP v1 lifecycle, config options, approvals, cancel and explicit unsupported checks', {
  category: 'unit',
  reason: 'Spawns the real ACP v1 stdio fixture through DshNativeSessions without calling a model, proving initialize handshake, active/stored session listing merge, model/reasoning_effort updates, one-shot permission responses, cancel, resume, explicit unsupported errors and clean session/close disposal.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-acp-')))
  const logFile = join(root, 'acp.jsonl')
  const stored = [{ sessionId: 'stored-1', cwd: root, title: 'Previous DSH Session', updatedAt: '2026-12-01T10:00:00.000Z' }]
  const sessions = new DshNativeSessions(
    process.execPath,
    '0.2.3-alpha.3',
    [fixtureScript],
    {
      ...process.env,
      DSH_HOME: root,
      DSH_FIXTURE_LOG: logFile,
      DSH_FIXTURE_STORED_SESSIONS: JSON.stringify(stored),
    },
  )
  try {
    const caps = await sessions.call({ action: 'native.capabilities' }) as {
      capabilities: {
        listScope: string
        parameters: { create: string[]; send: string[] }
        operations: Record<string, boolean>
        reasons: Record<string, string>
      }
    }
    assert.equal(caps.capabilities.listScope, 'installation')
    assert.deepEqual(caps.capabilities.parameters, { create: ['model', 'reasoning'], send: ['model', 'reasoning'] })
    assert.deepEqual(caps.capabilities.operations, {
      capabilities: true,
      list: true,
      history: false,
      read: true,
      create: true,
      resume: true,
      send: true,
      cancel: true,
      respond: true,
      rename: false,
      delete: false,
      changes: false,
      options: true,
    })
    assert.ok(caps.capabilities.reasons.history)
    assert.ok(caps.capabilities.reasons.rename)
    assert.ok(caps.capabilities.reasons.delete)
    assert.ok(caps.capabilities.reasons.changes)

    await assert.rejects(sessions.call({ action: 'native.history', sessionId: 'stored-1' }), /不提供|不支持/)
    await assert.rejects(sessions.call({ action: 'native.rename', sessionId: 'stored-1', name: 'New' }), /未提供|不支持/)
    await assert.rejects(sessions.call({ action: 'native.delete', sessionId: 'stored-1' }), /未提供|不支持/)
    await assert.rejects(sessions.call({ action: 'native.changes', sessionId: 'stored-1' }), /未提供|不支持/)

    const created = await sessions.call({ action: 'native.create', cwd: root }) as SessionSnapshot
    assert.equal(created.session.cwd, root)
    assert.equal(created.session.status, 'idle')

    const opts = await sessions.call({ action: 'native.options', sessionId: created.session.id }) as {
      options: { models: Array<{ id: string; reasoning?: string[] }> }
    }
    assert.ok(opts.options.models.some(m => m.id === 'deepseek-official/deepseek-reasoner'))
    assert.deepEqual(opts.options.models[0]?.reasoning, ['low', 'medium', 'high'])

    const listed = await sessions.call({ action: 'native.list', cwd: root }) as { sessions: Array<{ id: string }> }
    assert.ok(listed.sessions.some(s => s.id === created.session.id), 'active session must be merged into list')
    assert.ok(listed.sessions.some(s => s.id === 'stored-1'), 'stored session must appear in list')

    await sessions.call({
      action: 'native.send',
      sessionId: created.session.id,
      message: 'hello dsh',
      parameters: { model: 'deepseek-official/deepseek-reasoner', reasoning: 'high' },
    })
    let snapshot: SessionSnapshot | undefined
    await waitUntil(async () => {
      snapshot = await sessions.call({ action: 'native.read', sessionId: created.session.id }) as SessionSnapshot
      return snapshot.session.status === 'idle' && snapshot.items.some(item => item.kind === 'assistant')
    })
    assert.ok(snapshot!.items.some(item => item.kind === 'reasoning' && item.text.includes('thinking...')))
    assert.ok(snapshot!.items.some(item => item.kind === 'tool' && item.status === 'completed'))
    assert.ok(snapshot!.items.some(item => item.kind === 'assistant' && item.text.includes('reply[deepseek-official/deepseek-reasoner|high]: hello dsh')))

    await sessions.call({ action: 'native.send', sessionId: created.session.id, message: 'trigger approval' })
    await waitUntil(async () => {
      snapshot = await sessions.call({ action: 'native.read', sessionId: created.session.id }) as SessionSnapshot
      return snapshot.requests.length === 1
    })
    const req = snapshot!.requests[0]!
    assert.equal(req.kind, 'approval')
    assert.equal(req.toolCall?.name, 'Run fixture shell command')
    await assert.rejects(
      sessions.call({ action: 'native.respond', sessionId: created.session.id, requestId: 'wrong-id', response: { decision: 'allow-once' } }),
      /已过期|不存在/,
    )
    await assert.rejects(
      sessions.call({ action: 'native.respond', sessionId: created.session.id, requestId: req.id, response: { answers: {} } }),
      /不支持/,
    )
    await sessions.call({ action: 'native.respond', sessionId: created.session.id, requestId: req.id, response: { decision: 'allow-once' } })
    await waitUntil(async () => {
      snapshot = await sessions.call({ action: 'native.read', sessionId: created.session.id }) as SessionSnapshot
      return snapshot.session.status === 'idle' && snapshot.items.some(item => item.text.includes('permission:allow-once'))
    })

    await sessions.call({ action: 'native.send', sessionId: created.session.id, message: 'hold until cancel' })
    await sessions.call({ action: 'native.cancel', sessionId: created.session.id })
    await waitUntil(async () => {
      snapshot = await sessions.call({ action: 'native.read', sessionId: created.session.id }) as SessionSnapshot
      return snapshot.session.status === 'idle'
    })

    const resumed = await sessions.call({ action: 'native.resume', sessionId: 'stored-1', cwd: root }) as SessionSnapshot
    assert.equal(resumed.session.id, 'stored-1')
    assert.equal(resumed.session.cwd, root)
    await assert.rejects(sessions.call({ action: 'native.resume', sessionId: 'missing-session', cwd: root }), /拒绝了原生请求|not found/i)

    await sessions.dispose()
    const logLines = (await readFile(logFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(logLines.some(entry => entry.rpc === 'initialize'))
    assert.ok(logLines.some(entry => entry.rpc === 'session/close' && entry.params?.sessionId === created.session.id))
    assert.ok(logLines.some(entry => entry.rpc === 'session/close' && entry.params?.sessionId === 'stored-1'))
  } finally {
    await sessions.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DSH native.call routes through agent-management and agent-execution with launcher binding parity', {
  category: 'unit',
  reason: 'Real packed agent-management, agent-execution and agent-adapter-dsh plugins verify native.call end-to-end, including Windows .cmd shim entry vs resolved executable parity.',
  timeout: 30_000,
}, () => verifyNativeRouting(false))

if (process.platform === 'linux') caseTest('Remote DSH can cancel a live prompt without opening a redirected manual entry', {
  category: 'unit', reason: 'Exercise cancellation through the packed manager, execution plugin and adapter after a CLI upgrade.',
  timeout: 30_000,
}, () => verifyNativeRouting(true))

async function verifyNativeRouting(remote: boolean) {
  const previous = getActiveRemoteDesktop()
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-native-e2e-')))
  const observed = observedTestContext('dsh-native-e2e')
  const ctx = observed.context
  try {
    const binDir = join(root, 'bin')
    const dshHome = join(root, 'dsh-home')
    const workspace = join(root, 'workspace')
    await mkdir(binDir, { recursive: true })
    await mkdir(dshHome, { recursive: true })
    await mkdir(workspace, { recursive: true })

    let entry: string
    if (process.platform === 'win32') {
      const pkgRoot = join(binDir, 'node_modules', '@deepseek-ai', 'dsh')
      const script = join(pkgRoot, 'bin', 'dsh.js')
      await mkdir(dirname(script), { recursive: true })
      await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', bin: { dsh: './bin/dsh.js' } }))
      await writeFile(script, `#!/usr/bin/env node\nconst child=require('node:child_process').spawn(process.execPath,[${JSON.stringify(fixtureScript)},...process.argv.slice(2)],{stdio:'inherit'});child.on('exit',c=>process.exit(c??1));\n`)
      entry = join(binDir, 'dsh.cmd')
      await writeFile(entry, [
        '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
        'IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')',
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\bin\\dsh.js" %*',
      ].join('\r\n') + '\r\n')
    } else {
      entry = join(binDir, 'dsh')
      if (remote) await symlink(join(binDir, 'original.mjs'), entry)
      await writeFile(entry, `#!${process.execPath}\nimport { spawn } from 'node:child_process'\nconst child = spawn(process.execPath, [${JSON.stringify(fixtureScript)}, ...process.argv.slice(2)], { stdio: 'inherit' })\nchild.on('exit', code => process.exit(code ?? 1))\n`, { mode: 0o755 })
      await chmod(entry, 0o755)
    }

    const env = new AgentEnvironment({
      platform: process.platform,
      inherited: () => ({ ...process.env, ICODE_DSH_COMMAND: entry, DSH_HOME: dshHome }),
    })

    const [dshArt, execArt, mgmtArt] = await Promise.all([
      packAgentAdapterDsh(releaseVersions.components['agent-adapter-dsh'] + '-test', join(root, 'dsh.json')),
      packAgentExecution(releaseVersions.components['agent-execution'] + '-test', join(root, 'exec.json')),
      packAgentManagement(releaseVersions.components['agent-management'] + '-test', join(root, 'mgmt.json')),
    ])
    const dshMod = join(root, 'dsh.mjs'), execMod = join(root, 'exec.mjs'), mgmtMod = join(root, 'mgmt.mjs')
    await Promise.all([
      writeFile(dshMod, dshArt.files['business.js']!),
      writeFile(execMod, execArt.files['business.js']!),
      writeFile(mgmtMod, mgmtArt.files['business.js']!),
    ])
    let generation = 1
    const remoteDesktop = remote ? {
      endpointId: 'remote-native',
      toolEnvironment: async () => ({
        generation, attempt: generation, state: 'ready',
        values: { PATH: '/bin', DSH_HOME: dshHome, ICODE_PI_COMMAND: '/tools/pi-' + generation },
      }),
    } as unknown as RemoteDesktopCapabilities : undefined
    if (remoteDesktop) setActiveRemoteDesktop(remoteDesktop)
    const dshFactory = (await importFixtureModule(pathToFileURL(dshMod).href)).default
    const installDsh = (context: Context) => dshFactory(context, { dataDir: join(root, 'dsh-data') }, remote ? undefined : env)
    installDsh.inject = ['observe']
    await ctx.plugin(installDsh)
    await ctx.plugin((await importFixtureModule(pathToFileURL(execMod).href)).default, { dataDir: join(root, 'exec-data'), extensions: testAgentExtensions() })
    await ctx.plugin((await importFixtureModule(pathToFileURL(mgmtMod).href)).default, { dataDir: join(root, 'mgmt-data'), lifecycle: 'installation-validation', remoteDesktop, extensions: testAgentExtensions() })

    const dshService = ctx.get('agent-adapter-dsh') as { call(input: unknown, call?: unknown, caller?: unknown): Promise<any> }
    const execService = ctx.get('agent-execution') as { call(input: unknown, peers?: CallClientPlugin): Promise<any> }
    const mgmtService = ctx.get('agent-management') as { call(input: unknown, peers?: CallClientPlugin): Promise<any> }
    const peers: CallClientPlugin = async (id, input) => {
      if (id === 'agent-adapter-dsh') return await dshService.call(input, undefined, { componentId: 'agent-management' })
      if (id === 'agent-execution') return await execService.call(input, async (target, request) =>
        target === 'agent-adapter-dsh' ? dshService.call(request, undefined, { componentId: 'agent-execution' }) : peers(target, request))
      const cmd = (input as { command?: { action?: string }; action?: string })?.command ?? (input as { action?: string })
      if (cmd?.action === 'adapter.probe') {
        if (id === 'agent-adapter-icode') return { status: { installed: false, discovery: { state: 'empty', installations: [] } } }
        return { provider: { detected: false, health: 'unavailable' } }
      }
      const adapterId = id === 'agent-adapter-icode' ? 'chrys' : id.replace('agent-adapter-', '')
      return { id: adapterId, name: id, uiBundleId: id, actions: ['adapter.probe'] }
    }

    const adapter = (action: string, fields = {}) => mgmtService.call({ action: 'adapter.call', adapterId: 'dsh', command: { action, ...fields } }, peers)
    if (remote) {
      const { proof } = await adapter('entry.inspect', { entry })
      await adapter('entry.select', { entry, proof })
    } else await adapter('attachment.add', { id: 'dsh' })
    const { instances } = await mgmtService.call({ action: 'session.instances' }, peers) as { instances: Array<{ owner: { adapterId: string; instanceId: string; environment: string }; installation: { entry: string; configRoot?: string; runtimeBindingDigest?: string } }> }
    const dshInst = instances.find(item => item.owner.adapterId === 'dsh')
    assert.ok(dshInst, 'dsh instance must be returned by session.instances')
    assert.equal(dshInst!.installation.entry, entry)
    assert.equal(dshInst!.installation.configRoot, dshHome)
    assert.ok(dshInst!.installation.runtimeBindingDigest)

    const created = await mgmtService.call({
      action: 'native.call',
      owner: dshInst!.owner,
      command: { action: 'native.create', cwd: workspace },
    }, peers) as SessionSnapshot
    assert.equal(created.connection, 'connected')
    assert.equal(created.session.cwd, workspace)

    const listed = await mgmtService.call({
      action: 'native.call',
      owner: dshInst!.owner,
      command: { action: 'native.list', cwd: workspace },
    }, peers) as { sessions: Array<{ id: string }> }
    assert.ok(listed.sessions.some(item => item.id === created.session.id))
    if (remote) {
      const native = (action: string, fields = {}) => mgmtService.call({
        action: 'native.call', owner: dshInst!.owner, command: { action, sessionId: created.session.id, ...fields },
      }, peers)
      generation++
      await mgmtService.call({ action: 'environment.refresh', adapterId: 'pi' }, peers)
      const refreshed = await adapter('adapter.probe')
      assert.equal(refreshed.launch.binding, dshInst!.installation.runtimeBindingDigest)
      assert.equal((await native('native.read')).session.status, 'idle')
      assert.equal((await native('native.send', { message: 'hold until cancel' })).accepted, true)
      const replacement = join(binDir, 'replacement')
      await writeFile(replacement, '#!/bin/sh\necho 0.2.4\n', { mode: 0o755 })
      await rm(entry)
      await symlink(replacement, entry)
      assert.equal((await adapter('adapter.probe')).provider.health, 'unavailable')
      await assert.rejects(adapter('adapter.launch'), /入口失效/)
      assert.equal((await native('native.cancel')).accepted, true)
      await rm(entry)
      await symlink(join(binDir, 'original.mjs'), entry)
      await waitUntil(async () => (await native('native.read')).session.status === 'idle')

      assert.equal((await native('native.send', { message: 'hold until cancel' })).accepted, true)
      await writeFile(entry, '#!/bin/sh\necho 0.2.4\n')
      assert.equal((await native('native.cancel')).accepted, true)
      await assert.rejects(adapter('adapter.launch'), /入口失效/)
      const { revision } = await adapter('entry.status')
      await waitUntil(async () => {
        try { return (await adapter('entry.reset', { revision })).reset }
        catch (error) {
          if (error instanceof Error && error.message.includes('正在使用中')) return false
          throw error
        }
      })
    }
  } finally {
    if (remote) setActiveRemoteDesktop(previous)
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

caseTest('DSH native sessions close an in-flight initialize process on dispose and enforce total character limits', {
  category: 'unit',
  reason: 'Deterministic sentinel file proves dispose() terminates a pending initialize subprocess without leaks, and burst updates prove the 2,000,000 character memory cap actually stops further appends.',
  timeout: 30_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-dsh-acp-limits-')))
  try {
    const pidFile = join(root, 'init.pid')
    const slowSessions = new DshNativeSessions(
      process.execPath,
      '0.2.3-alpha.3',
      [fixtureScript],
      { ...process.env, DSH_HOME: root, DSH_FIXTURE_HOLD_INIT_PID: pidFile },
    )
    const pendingList = slowSessions.call({ action: 'native.list', cwd: root })
    let childPid = 0
    await waitUntil(async () => {
      try {
        const raw = (await readFile(pidFile, 'utf8')).trim()
        childPid = Number(raw)
        return Number.isInteger(childPid) && childPid > 0
      } catch {
        return false
      }
    })
    await slowSessions.dispose()
    await assert.rejects(pendingList, /unloaded|closed/i)
    assert.throws(() => process.kill(childPid, 0), /ESRCH|no such process/i)

    const sessions = new DshNativeSessions(
      process.execPath,
      '0.2.3-alpha.3',
      [fixtureScript],
      { ...process.env, DSH_HOME: root },
    )
    try {
      const created = await sessions.call({ action: 'native.create', cwd: root }) as SessionSnapshot
      await sessions.call({ action: 'native.send', sessionId: created.session.id, message: 'trigger overflow' })
      let snapshot: SessionSnapshot | undefined
      await waitUntil(async () => {
        snapshot = await sessions.call({ action: 'native.read', sessionId: created.session.id }) as SessionSnapshot
        return snapshot.session.status === 'idle'
      })
      assert.match(snapshot!.error ?? '', /上限/)
      const totalChars = snapshot!.items.reduce((sum, item) => sum + item.text.length, 0)
      assert.ok(totalChars <= 2_000_000, `expected totalChars <= 2_000_000, got ${totalChars}`)
      assert.ok(totalChars >= 1_800_000, `expected valid items before cap to be retained, got ${totalChars}`)
    } finally {
      await sessions.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})
