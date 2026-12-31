// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import { terminalWork } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import type { AgentInvocation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { fileWorkDefaultStore } from '../../../foundation/agent-management/src/client/work-default-store.js'
import { linuxCliSearchDirectories, resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'
import { headlessLinuxLaunchMessage } from '@icode-teams/internal-agent-domain/linux-guidance'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedClaudeCodeVersion } from '../../../domain/agent-adapter-claude-code/src/shared/verified-version.js'
import { isVerifiedIcodeVersion } from '../../../domain/agent-adapter-icode/src/shared/verified-version.js'
import { StdioSession } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { checkedWorkReportSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import { checkedWorkInvocationRebuild } from '@icode-teams/plugin-sdk/foundation/agent-runtime'

caseTest('work-default store persists Scheme A default collaboration tool atomically and rejects malformed files', {
  category: 'unit',
  reason: 'Scheme A global default collaboration tool must round-trip atomically, support clearing, and fail explicitly on corrupt JSON instead of silently falling back.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-work-default-'))
  try {
    const store = fileWorkDefaultStore(root)
    assert.equal(await store.read(), null)
    const saved = await store.set({ adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' })
    assert.deepEqual(saved, { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' })
    assert.deepEqual(await store.read(), saved)

    const cleared = await store.set(null)
    assert.equal(cleared, null)
    assert.equal(await store.read(), null)

    await writeFile(join(root, 'work-default.json'), '{not-valid-json')
    await assert.rejects(store.read(), /SyntaxError|Unexpected|JSON/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Linux CLI search directories discover version-manager binaries and headless guidance names the target tool', {
  category: 'unit',
  reason: 'Non-login Linux shells omit NVM/Volta/local bins from PATH; discovery must search deterministic user directories and headless guidance must identify the requested CLI.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-linux-cli-discovery-'))
  try {
    const nvmBin = join(root, '.nvm', 'versions', 'node', 'v24.14.1', 'bin')
    const voltaBin = join(root, '.volta', 'bin')
    const localBin = join(root, '.local', 'bin')
    await mkdir(nvmBin, { recursive: true })
    await mkdir(voltaBin, { recursive: true })
    await mkdir(localBin, { recursive: true })

    const fakeCli = join(nvmBin, 'my-agent-cli')
    await writeFile(fakeCli, '#!/bin/sh\necho ok\n')
    await chmod(fakeCli, 0o755)

    const dirs = await linuxCliSearchDirectories({ HOME: root })
    assert.ok(dirs.includes(localBin), 'includes ~/.local/bin')
    assert.ok(dirs.includes(voltaBin), 'includes ~/.volta/bin')
    assert.ok(dirs.includes(nvmBin), 'includes active ~/.nvm version bin')

    if (process.platform === 'linux') {
      const resolved = await resolveCliEntry('my-agent-cli', { HOME: root, PATH: '/nonexistent-empty-path' })
      assert.equal(resolved, fakeCli)
    }

    const msg = headlessLinuxLaunchMessage('dev-host', 'alice', 'Claude Code')
    assert.match(msg, /Claude Code/)
    assert.match(msg, /dev-host/)
    assert.match(msg, /alice/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('semverAtLeast and adapter minimum version guards enforce explicit minimum baselines', {
  category: 'unit',
  reason: 'Claude Code and iCode must accept versions at the supported minimum and reject older or missing versions.',
}, () => {
  assert.equal(semverAtLeast('2.1.337', '1.0.0'), true)
  assert.equal(semverAtLeast('v0.72.1', '0.1.0'), true)
  assert.equal(semverAtLeast('0.0.9', '0.1.0'), false)
  assert.equal(semverAtLeast('not-a-version', '0.1.0'), false)
  assert.equal(isVerifiedClaudeCodeVersion('2.1.337 (Claude Code)'), true)
  assert.equal(isVerifiedClaudeCodeVersion('0.9.9'), false)
  assert.equal(isVerifiedIcodeVersion('0.29.2'), true)
  assert.equal(isVerifiedIcodeVersion('0.29.1'), false)
  assert.equal(isVerifiedIcodeVersion(undefined), false)
})

caseTest('StdioSession terminates spawned child process cleanly on close', {
  category: 'unit',
  reason: 'POSIX detached process groups ensure closing a stdio session terminates child subtrees without leaving orphan processes.',
}, async () => {
  const session = new StdioSession('jsonrpc', () => {}, () => {})
  session.start(process.execPath, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'], process.cwd())
  await session.close()
  await assert.rejects(session.request('ping', {}, 500), /unavailable/i)
})

caseTest('work session reporting, invocation rebuild, and intake work contracts accept valid collaboration adapters (including agy) and reject malformed adapter IDs', {
  category: 'unit',
  reason: 'Pure contracts validate adapterId syntax generically (chrys/codex/opencode/claude-code/agy/etc.) while rejecting malformed adapter IDs; L1/L2 capability gating is enforced dynamically via adapter.describe().workSessions.',
}, () => {
  const uuid = '11111111-2222-4333-8444-555555555555'
  for (const [adapterId, sessionId, sessionIdFormat] of [
    ['chrys', uuid, 'uuid'],
    ['codex', uuid, 'uuid'],
    ['claude-code', uuid, 'uuid'],
    ['opencode', 'ses_01abcdef123456', 'opaque'],
    ['agy', uuid, 'uuid'],
  ] as const) {
    const owner = { adapterId, instanceId: adapterId, environment: 'local' as const }
    const report = checkedWorkReportSource({ sessionId, cwd: '/workspace/demo', owner })
    assert.equal(report.owner.adapterId, adapterId)
    const rebuild = checkedWorkInvocationRebuild({
      action: 'work.invocation.rebuild',
      owner,
      natives: [{ sessionId, cwd: '/workspace/demo' }],
    }, sessionIdFormat)
    assert.equal(rebuild.owner.adapterId, adapterId)
  }

  for (const rejected of ['', 'UPPERCASE', 'bad_id', '../escape', 'has space']) {
    const owner = { adapterId: rejected, instanceId: 'inst-1', environment: 'local' as const }
    assert.throws(() => checkedWorkReportSource({ sessionId: uuid, cwd: '/workspace/demo', owner }))
    assert.throws(() => checkedWorkInvocationRebuild({
      action: 'work.invocation.rebuild',
      owner,
      natives: [{ sessionId: uuid, cwd: '/workspace/demo' }],
    }))
  }

  assert.throws(() => checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' },
    natives: [{ sessionId: 'not-a-uuid', cwd: '/workspace/demo' }],
  }, 'uuid'))
  assert.throws(() => checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: { adapterId: 'claude-code', instanceId: 'claude-code', environment: 'local' },
    natives: [{ sessionId: 'not-a-uuid', cwd: '/workspace/demo' }],
  }))
})

caseTest('agent-management isolates arbitrary per-adapter probe and work.capabilities errors without failing healthy adapters', {
  category: 'unit',
  reason: 'Regression test for P1-7: a broken adapter throwing a plain Error during adapter.probe or work.capabilities must degrade only that adapter entry to unavailable while keeping healthy adapters usable in work.instances and work.default.get.',
  timeout: 30_000,
}, async () => {
  const { pathToFileURL } = await import('node:url')
  const { packAgentManagement } = await import('../../../foundation/agent-management/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { fileAgentToolStateStore } = await import('../../../foundation/agent-management/src/client/provider-state.js')

  const root = await mkdtemp(join(tmpdir(), 'teams-agent-mgmt-isolation-'))
  const observed = observedTestContext('agent-mgmt-isolation')
  try {
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await mkdir(dataDir, { recursive: true })
    const artifact = await packAgentManagement('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'agent-management.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const agentManagement = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const prefs = fileAgentToolStateStore(dataDir)
    await prefs.setAttached('opencode', 'opencode', true)
    await prefs.setAttached('claude-code', 'claude-code', true)
    await prefs.setAttached('agy', 'agy', true)

    const descriptions: Record<string, any> = {
      'agent-adapter-icode': { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', workSessions: true, actions: [] },
      'agent-adapter-codex': { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', workSessions: true, actions: [] },
      'agent-adapter-opencode': { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', workSessions: true, actions: [] },
      'agent-adapter-pi': { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: [] },
      'agent-adapter-dsh': { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: [] },
      'agent-adapter-claude-code': { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', workSessions: true, workAnalysis: true, actions: [] },
      'agent-adapter-agy': { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', workSessions: true, actions: [] },
    }
    const call = async (componentId: string, input: any): Promise<any> => {
      if (input?.action === 'adapter.describe') {
        const desc = descriptions[componentId]
        if (!desc) throw new Error(`Unknown adapter ${componentId}`)
        return desc
      }
      const action = input?.command?.action
      if (componentId === 'agent-adapter-icode' && action === 'adapter.probe') {
        return { status: { discovery: { state: 'ready', installations: [] } } }
      }
      if (componentId === 'agent-adapter-claude-code' && action === 'adapter.probe') {
        throw new Error('claude-code unexpected crash during probe')
      }
      if (componentId === 'agent-adapter-agy') {
        if (action === 'adapter.probe') {
          return { provider: { id: 'agy', name: 'Antigravity CLI', detected: true, health: 'healthy', version: '0.72.1' }, entry: '/bin/agy', target: '/bin/agy', configRoot: join(root, 'agy-cfg') }
        }
        if (action === 'adapter.launch') {
          return { invocation: { command: '/bin/agy', args: [] } }
        }
        if (action === 'work.capabilities') {
          throw new Error('agy capabilities RPC boom')
        }
      }
      if (componentId === 'agent-adapter-opencode') {
        if (action === 'adapter.probe') {
          return { provider: { id: 'opencode', name: 'OpenCode', detected: true, health: 'healthy', version: '2.4.5' }, entry: '/bin/opencode', target: '/bin/opencode', configRoot: join(root, 'opencode-cfg') }
        }
        if (action === 'adapter.launch') {
          return { invocation: { command: '/bin/opencode', args: [] } }
        }
        if (action === 'work.capabilities') {
          return { status: 'supported', nativePreparation: false }
        }
      }
      throw new Error(`Unexpected call: ${componentId}/${String(action ?? input?.action)}`)
    }

    const allAdapterExtensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: Object.entries(descriptions).map(([componentId, item]) => ({
        componentId,
        version: '2.0.0',
        point: 'agent.adapter',
        pointVersion: 1,
        id: item.id,
        active: true,
      })),
    }))
    await observed.context.plugin(agentManagement, {
      dataDir,
      extensions: allAdapterExtensions,
      components: {
        getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components: [] }),
        subscribe: () => () => {},
      },
      dependencies: { call },
    } as any)
    const service = observed.context.get('agent-management') as {
      call(input: unknown, callPlugin: typeof call, caller?: { componentId: string }): Promise<any>
    }

    const inventory = await service.call({ action: 'work.instances' }, call, { componentId: 'team-collaboration' })
    const byId = new Map<string, any>(inventory.instances.map((item: any) => [item.owner.adapterId, item]))

    assert.equal(byId.get('opencode')?.capability?.status, 'supported')
    assert.equal(byId.get('opencode')?.disabledReason, undefined)
    assert.equal(byId.get('claude-code')?.capability?.status, 'unavailable')
    assert.match(byId.get('claude-code')?.disabledReason ?? '', /unexpected crash during probe/)
    assert.equal(byId.get('agy')?.capability?.status, 'unavailable')
    assert.match(byId.get('agy')?.disabledReason ?? '', /agy capabilities RPC boom/)
    assert.equal(byId.get('agy')?.selected, false)

    await service.call({ action: 'work.default.set', owner: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' } }, call)
    const workDefaults = await service.call({ action: 'work.default.get' }, call)
    assert.equal(workDefaults.effectiveOwner?.adapterId, 'opencode')
    assert.equal(workDefaults.instances.length, 3)

    const caller={componentId:'project-architecture'}
    const owner={adapterId:'claude-code',instanceId:'claude-code',environment:'local'}
    let runs=0
    const analysisPeer=async(component:string,input:any)=>{
      if (component==='agent-execution' && input.command?.action==='native.options') {
        assert.deepEqual(input.owner,owner)
        return {options:{models:[{id:'profile-a',label:'Configured',secret:'must-not-leak'}]}}
      }
      if (component==='agent-adapter-claude-code') {
        if (input.command?.action==='adapter.probe') return {provider:{id:'claude-code',detected:true,health:'healthy',version:'1.0.0'},entry:'/bin/claude',target:'/bin/claude'}
        if (input.command?.action==='adapter.launch') return {invocation:{command:'/bin/claude',args:[]}}
        if (input.command?.action==='work.analysis.run') {
          assert.equal(input.installation.entry,'/bin/claude')
          assert.equal(input.command.model,'profile-a')
          runs++
          return 'graph'
        }
      }
      return call(component,input)
    }
    const models={action:'work.analysis.models',owner}
    await assert.rejects(service.call(models,analysisPeer),/declared project owner/)
    assert.deepEqual(await service.call(models,analysisPeer,caller),[{id:'profile-a',label:'Configured'}])
    const run={action:'work.analysis.run',owner,model:'profile-a',cwd:root,prompt:'read',review:'check'}
    await assert.rejects(service.call({...run,model:'removed'},analysisPeer,caller),/模型配置/)
    assert.equal(await service.call(run,analysisPeer,caller),'graph')
    await prefs.setAttached('claude-code','claude-code',false)
    await assert.rejects(service.call(run,analysisPeer,caller),/移除或不可用/)
    assert.equal(runs,1)

  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('StdioSession safely catches POSIX tree kill errors in timeout callbacks without uncaught exceptions', {
  category: 'unit',
  reason: 'Regression test for P1-7: force-kill timer callbacks in StdioSession must call signalPosixTree and handle non-ESRCH kill errors via onFailure + child.kill instead of throwing uncaught timer exceptions.',
  timeout: 15_000,
}, async t => {
  if (process.platform === 'win32') return
  const failures: Error[] = []
  const groupErrors = new Map<string | number | undefined, Error>()
  const originalKill = process.kill.bind(process)
  const session = new StdioSession('jsonrpc', () => {}, error => failures.push(error))
  session.start(process.execPath, ['-e', `
    process.on('SIGTERM', () => {})
    setTimeout(() => {}, 30_000) // Stay alive after EOF so close() must escalate.
    require('node:readline').createInterface({ input: process.stdin }).once('line', line => {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: JSON.parse(line).id, result: true }))
    })
  `], process.cwd())
  try {
    await session.request('ready', {}, 5_000)
    t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (-pid !== session.processId) return originalKill(pid, signal)
      const error = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' })
      groupErrors.set(signal, error)
      throw error
    })
  } finally {
    await session.close()
  }
  assert.ok(groupErrors.has('SIGTERM'), 'SIGTERM must target POSIX process group')
  assert.ok(groupErrors.has('SIGKILL'), 'close() timeout must target POSIX process group with SIGKILL')
  assert.ok(failures.some(error => error === groupErrors.get('SIGKILL')), 'onFailure must report the force-kill timer error')
})

caseTest('StdioSession does not schedule a 2s killTimer when a child process exits due to a signal', {
  category: 'unit',
  reason: 'Regression for P1 StdioSession timer leak: signal-exited children have exitCode === null and signalCode !== null; fail() must check both before scheduling killTimer.',
  timeout: 15_000,
}, async () => {
  if (process.platform === 'win32') return
  const failures: Error[] = []
  const session = new StdioSession('jsonrpc', () => {}, error => failures.push(error))
  session.start(process.execPath, ['-e', 'process.kill(process.pid, "SIGKILL")'], process.cwd())
  await new Promise<void>(resolve => {
    const check = setInterval(() => {
      if (failures.length > 0) { clearInterval(check); resolve() }
    }, 20)
  })
  assert.equal((session as unknown as { killTimer?: NodeJS.Timeout }).killTimer, undefined, 'signal-exited child must not schedule a killTimer')
  await session.close()
})

caseTest('resolveForkProgress stops auto-retry when stage is loaded with terminalStatus manual-required', {
  category: 'unit',
  reason: 'Regression for P0-5: when project-level fork open returns manual-required (stage remains loaded), resolveForkProgress must return mode unknown without autoStep to prevent a 50ms infinite retry loop.',
}, async () => {
  const { resolveForkProgress, FORK_STAGE_TRANSITION_DELAY_MS } = await import('../../../domain/session-management/src/client/ui/project-session-operation.js')
  const base = {
    hasPending: true,
    stage: 'loaded',
    done: false,
    isFailed: false,
    taskBlocked: false,
    error: '',
    activeFlow: true,
    pollExhausted: false,
  }
  assert.deepEqual(
    resolveForkProgress(base),
    { mode: 'creating', autoStep: { kind: 'observe', step: 'open', delayMs: FORK_STAGE_TRANSITION_DELAY_MS } },
  )
  assert.deepEqual(
    resolveForkProgress({ ...base, terminalStatus: 'manual-required' }),
    { mode: 'unknown' },
  )
})

caseTest('session.instances isolates per-adapter probe errors for non-chrys adapters without failing healthy adapters', {
  category: 'unit',
  reason: 'Regression for P1 sessionInstances isolation: a broken non-chrys adapter failing adapter.probe must degrade only its own entry to error without breaking healthy adapters in session.instances.',
  timeout: 30_000,
}, async () => {
  const { pathToFileURL } = await import('node:url')
  const { packAgentManagement } = await import('../../../foundation/agent-management/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { fileAgentToolStateStore } = await import('../../../foundation/agent-management/src/client/provider-state.js')

  const root = await mkdtemp(join(tmpdir(), 'teams-session-instances-isolation-'))
  const observed = observedTestContext('session-instances-isolation')
  try {
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await mkdir(dataDir, { recursive: true })
    const artifact = await packAgentManagement('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'agent-management.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const agentManagement = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const prefs = fileAgentToolStateStore(dataDir)
    await prefs.setAttached('opencode', 'opencode', true)
    await prefs.setAttached('claude-code', 'claude-code', true)

    const descriptions: Record<string, any> = {
      'agent-adapter-icode': { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', workSessions: true, actions: [] },
      'agent-adapter-codex': { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', workSessions: true, actions: [] },
      'agent-adapter-opencode': { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', workSessions: true, actions: [] },
      'agent-adapter-pi': { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: [] },
      'agent-adapter-dsh': { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: [] },
      'agent-adapter-claude-code': { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', workSessions: true, workAnalysis: true, actions: [] },
      'agent-adapter-agy': { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', workSessions: true, actions: [] },
    }
    const call = async (componentId: string, input: any): Promise<any> => {
      if (input?.action === 'adapter.describe') return descriptions[componentId]
      const action = input?.command?.action
      if (componentId === 'agent-adapter-icode' && action === 'adapter.probe') {
        return { status: { discovery: { state: 'ready', installations: [] } } }
      }
      if (componentId === 'agent-adapter-claude-code' && action === 'adapter.probe') {
        throw new Error('claude-code probe exploded')
      }
      if (componentId === 'agent-adapter-agy' && action === 'adapter.probe') {
        return { provider: { id: 'agy', name: 'Antigravity CLI', detected: false, health: 'unavailable' } }
      }
      if (componentId === 'agent-adapter-opencode') {
        if (action === 'adapter.probe') {
          return { provider: { id: 'opencode', name: 'OpenCode', detected: true, health: 'healthy', version: '2.4.5' }, entry: '/bin/opencode', target: '/bin/opencode', configRoot: join(root, 'opencode-cfg') }
        }
        if (action === 'adapter.launch') return { invocation: { command: '/bin/opencode', args: [] } }
      }
      throw new Error(`Unexpected call: ${componentId}/${String(action ?? input?.action)}`)
    }

    const allAdapterExtensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: Object.entries(descriptions).map(([componentId, item]) => ({
        componentId,
        version: '2.0.0',
        point: 'agent.adapter',
        pointVersion: 1,
        id: item.id,
        active: true,
      })),
    }))
    await observed.context.plugin(agentManagement, {
      dataDir,
      extensions: allAdapterExtensions,
      components: {
        getSnapshot: () => ({ contractVersion: 1 as const, revision: 1, ready: true, components: [] }),
        subscribe: () => () => {},
      },
      dependencies: { call },
    } as any)
    const service = observed.context.get('agent-management') as { call(input: unknown, callPlugin: typeof call): Promise<any> }
    const result = await service.call({ action: 'session.instances' }, call)
    const byId = new Map<string, any>(result.instances.map((item: any) => [item.owner.adapterId, item]))
    assert.equal(byId.get('opencode')?.installation?.status, 'ready')
    assert.equal(byId.get('opencode')?.disabledReason, undefined)
    assert.equal(byId.get('claude-code')?.installation?.status, 'error')
    assert.match(byId.get('claude-code')?.disabledReason ?? '', /claude-code probe exploded/)
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('HookWriterRegistry isolates per-writer target discovery errors while preserving healthy tools and structured failures', {
  category: 'unit',
  reason: 'Regression for P1 HookWriterRegistry isolation: one failing HookWriter.targets() must not crash discovery for healthy writers and must be reported in targetsWithDiagnostics().failures.',
}, async () => {
  const { HookWriterRegistry } = await import('../../../foundation/hook-management/src/client/native/hook-writer-registry.js')
  const healthyTarget = { tool: 'codex', kind: 'hooks.json', label: 'Codex', version: '0.160.1', writable: false, binding: { entry: '/codex', target: '/codex', configRoot: '/codex-cfg' } }
  const brokenWriter = {
    describe: async () => ({ tool: 'broken', label: 'Broken', uiBundleId: 'broken', capabilities: { list: true, register: false, update: false, setEnabled: false, remove: false, kinds: ['x'], events: [], payload: '' } }),
    targets: async () => { throw new Error('broken adapter offline') },
    read: async () => ({ path: '/broken', entries: [] }),
    patch: async () => '',
    entries: async () => ({ entries: [] }),
  }
  const healthyWriter = {
    describe: async () => ({ tool: 'codex', label: 'Codex', uiBundleId: 'codex', capabilities: { list: true, register: false, update: false, setEnabled: false, remove: false, kinds: ['hooks.json'], events: [], payload: '' } }),
    targets: async () => [healthyTarget],
    read: async () => ({ path: '/codex', entries: [] }),
    patch: async () => '',
    entries: async () => ({ entries: [] }),
  }
  const registry = new HookWriterRegistry([brokenWriter, healthyWriter])
  assert.deepEqual(await registry.targets(), [healthyTarget])
  const detailed = await registry.targetsWithDiagnostics()
  assert.deepEqual(detailed.targets, [healthyTarget])
  assert.deepEqual(detailed.failures, [{ tool: 'broken', message: 'broken adapter offline' }])
})

caseTest('built-in adapter.describe responses pass checkedAdapterDescription and AgentAdapterRegistry supports targeted single-adapter resolution with revision caching', {
  category: 'unit',
  reason: 'Guarantees every built-in adapter returns a valid descriptor via dynamic adapter.describe and verifies AgentAdapterRegistry caches per revision and targets a single adapter without waking unrelated Workers.',
  timeout: 30_000,
}, async () => {
  ;(globalThis as { BUNDLE_VERSION?: string }).BUNDLE_VERSION = 'test'
  const { AgentAdapterRegistry } = await import('../../../foundation/agent-execution/contracts/adapter-registry.js')
  const { checkedAdapterDescription } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { callOpenCode } = await import('../../../domain/agent-adapter-opencode/src/client/index.js')
  const { callDsh } = await import('../../../domain/agent-adapter-dsh/src/client/index.js')
  const { callClaudeCode } = await import('../../../domain/agent-adapter-claude-code/src/client/index.js')
  const { callAgy } = await import('../../../domain/agent-adapter-agy/src/client/index.js')
  const { Context } = await import('@deepseek-ai/cordis')
  const { setupTelemetry } = await import('../../../../observability/telemetry/src/telemetry.js')
  const piAdapter = (await import('../../../domain/agent-adapter-pi/src/client/index.js')).default
  const codexAdapter = (await import('../../../domain/agent-adapter-codex/src/client/index.js')).default
  const icodeAdapter = (await import('../../../domain/agent-adapter-icode/src/client/index.js')).default

  const root = await mkdtemp(join(tmpdir(), 'teams-dynamic-desc-parity-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'dynamic-desc-parity', nodeId: 'fixture', emit: () => {} })
  telemetry.provide(ctx)
  try {
    await ctx.plugin(piAdapter, { lifecycle: 'installation-validation', dataDir: join(root, 'pi') })
    await ctx.plugin(codexAdapter, { lifecycle: 'installation-validation', dataDir: join(root, 'codex') })
    await ctx.plugin(icodeAdapter, { lifecycle: 'installation-validation', dataDir: join(root, 'icode') })

    const actualByComponent: Record<string, unknown> = {
      'agent-adapter-icode': await (ctx.get('agent-adapter-icode') as { call(input: unknown): Promise<unknown> }).call({ action: 'adapter.describe' }),
      'agent-adapter-codex': await (ctx.get('agent-adapter-codex') as { call(input: unknown): Promise<unknown> }).call({ action: 'adapter.describe' }),
      'agent-adapter-pi': await (ctx.get('agent-adapter-pi') as { call(input: unknown): Promise<unknown> }).call({ action: 'adapter.describe' }),
      'agent-adapter-opencode': await callOpenCode({ action: 'adapter.describe' }),
      'agent-adapter-dsh': await callDsh({ action: 'adapter.describe' }),
      'agent-adapter-claude-code': await callClaudeCode({ action: 'adapter.describe' }),
      'agent-adapter-agy': await callAgy({ action: 'adapter.describe' }),
    }
    const components = Object.keys(actualByComponent)
    const validatedEntries = components.map(componentId => {
      const expected = checkedAdapterDescription(actualByComponent[componentId], componentId)
      return {
        componentId,
        version: '2.0.0',
        point: 'agent.adapter',
        pointVersion: 1,
        id: expected.id,
        active: true,
      }
    })
    const extensions = createExtensionRegistry(() => ({
      contractVersion: 1,
      revision: 1,
      entries: validatedEntries,
    }))

    const ipcCalls: string[] = []
    const recordingCall = async (componentId: string, input: unknown) => {
      ipcCalls.push(`${componentId}:${String((input as { action?: unknown })?.action ?? (input as { command?: { action?: unknown } })?.command?.action)}`)
      return actualByComponent[componentId]
    }
    const targetedRegistry = new AgentAdapterRegistry(extensions)
    const codex = await targetedRegistry.resolve(recordingCall, 'codex')
    assert.equal(codex.id, 'codex')
    assert.deepEqual(ipcCalls, ['agent-adapter-codex:adapter.describe'], 'targeted resolve must wake only the requested adapter')

    const listed = await targetedRegistry.list(recordingCall)
    assert.equal(listed.length, 7)
    assert.equal((await targetedRegistry.resolve(recordingCall, 'codex')).uiBundleId, 'agent-adapter-codex')
    const afterWarmup = ipcCalls.length
    assert.equal((await targetedRegistry.list(recordingCall)).length, 7)
    assert.equal(ipcCalls.length, afterWarmup, 'same-revision cached lookups must perform zero repeat adapter.describe IPCs')
  } finally {
    await ctx.fiber.dispose()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('agent-management avoids probing absent adapter Workers during session.instances and session.capture.sources and caches adapter.list per revision', {
  category: 'unit',
  reason: 'Verifies dynamic adapter discovery caches per revision, bulk discovery skips absent single-instance CLIs (opencode/pi/dsh/claude-code/agy), while explicit overrides/installed CLIs still wake their target adapter.',
  timeout: 30_000,
}, async () => {
  const { pathToFileURL } = await import('node:url')
  const { packAgentManagement } = await import('../../../foundation/agent-management/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { isSingleInstanceCliAbsent } = await import('../../../foundation/agent-management/src/client/cli-presence.js')

  const root = await mkdtemp(join(tmpdir(), 'teams-agent-mgmt-lazy-adapters-'))
  const observed = observedTestContext('agent-mgmt-lazy-adapters')
  const prevEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    ProgramFiles: process.env.ProgramFiles,
    APPDATA: process.env.APPDATA,
    ICODE_OPENCODE_COMMAND: process.env.ICODE_OPENCODE_COMMAND,
    ICODE_CLAUDE_COMMAND: process.env.ICODE_CLAUDE_COMMAND,
    ICODE_DSH_COMMAND: process.env.ICODE_DSH_COMMAND,
    ICODE_AGY_COMMAND: process.env.ICODE_AGY_COMMAND,
    ICODE_PI_COMMAND: process.env.ICODE_PI_COMMAND,
    ICODE_PI_SCRIPT: process.env.ICODE_PI_SCRIPT,
  }
  try {
    const emptyHome = join(root, 'empty-home')
    const emptyBin = join(root, 'empty-bin')
    await mkdir(emptyHome, { recursive: true })
    await mkdir(emptyBin, { recursive: true })
    if (process.platform !== 'win32') {
      const { symlink } = await import('node:fs/promises')
      for (const tool of ['flock', 'sh', 'cat']) {
        try {
          const found = await resolveCliEntry(tool, { ...process.env })
          await symlink(found, join(emptyBin, tool))
        } catch { }
      }
    }
    process.env.PATH = emptyBin
    process.env.HOME = emptyHome
    process.env.USERPROFILE = emptyHome
    process.env.LOCALAPPDATA = join(emptyHome, 'LocalAppData')
    process.env.ProgramFiles = join(emptyHome, 'ProgramFiles')
    process.env.APPDATA = join(emptyHome, 'AppData')
    for (const key of ['ICODE_OPENCODE_COMMAND', 'ICODE_CLAUDE_COMMAND', 'ICODE_DSH_COMMAND', 'ICODE_AGY_COMMAND', 'ICODE_PI_COMMAND', 'ICODE_PI_SCRIPT'] as const) {
      delete process.env[key]
    }

    assert.equal(await isSingleInstanceCliAbsent('opencode', process.env), true)
    assert.equal(await isSingleInstanceCliAbsent('claude-code', process.env), true)
    assert.equal(await isSingleInstanceCliAbsent('opencode', { ...process.env, ICODE_OPENCODE_COMMAND: '/custom/opencode' }), false)
    if (process.platform !== 'win32') {
      const fakeBin = join(root, 'with-opencode')
      await mkdir(fakeBin, { recursive: true })
      const fakeOpencode = join(fakeBin, 'opencode')
      await writeFile(fakeOpencode, '#!/bin/sh\necho 1.0.0\n')
      await chmod(fakeOpencode, 0o755)
      assert.equal(await isSingleInstanceCliAbsent('opencode', { ...process.env, PATH: fakeBin }), false)
    }

    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await mkdir(dataDir, { recursive: true })
    const artifact = await packAgentManagement('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'agent-management.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const agentManagement = (await importFixtureModule(pathToFileURL(modulePath).href)).default

    const allAdapterDescriptions: Record<string, any> = {
      'agent-adapter-icode': { id: 'chrys', toolType: 'icode', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: ['adapter.probe', 'adapter.launch'], instanceProbeProjection: true, workSessions: true, snapshotFormats: ['icode-session-json'], sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'icode' } },
      'agent-adapter-codex': { id: 'codex', toolType: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: ['adapter.probe', 'adapter.launch', 'codex.discover', 'codex.inspect', 'session.capture.list', 'session.capture.text'], recordActions: { inspect: 'codex.inspect', discover: 'codex.discover' }, workSessions: true, snapshotFormats: ['codex-rollout-jsonl'], sessionCapabilities: { capture: true, sessionsDirectory: 'sessions', export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'codex' } },
      'agent-adapter-opencode': { id: 'opencode', toolType: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', actions: ['adapter.probe', 'adapter.launch'], workSessions: true, captureMinVersion: '2.0.0', snapshotFormats: ['opencode-session-json'], sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'opaque', canonicalToolId: 'opencode' } },
      'agent-adapter-pi': { id: 'pi', toolType: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: ['adapter.probe', 'adapter.launch'], sessionCapabilities: { capture: true, export: false, import: false, sessionIdFormat: 'uuid' } },
      'agent-adapter-dsh': { id: 'dsh', toolType: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: ['adapter.probe', 'adapter.launch'], sessionCapabilities: { capture: true, export: false, import: false, sessionIdFormat: 'uuid' } },
      'agent-adapter-claude-code': { id: 'claude-code', toolType: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: ['adapter.probe', 'adapter.launch'], workSessions: true, sessionCapabilities: { capture: true, export: false, import: false, sessionIdFormat: 'uuid' } },
      'agent-adapter-agy': { id: 'agy', toolType: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: ['adapter.probe', 'adapter.launch'], workSessions: true, sessionCapabilities: { capture: true, export: false, import: false, sessionIdFormat: 'uuid' } },
    }
    const allAdapterComponents = Object.keys(allAdapterDescriptions)
    const calledComponents = new Set<string>()
    const call = async (componentId: string, input: any): Promise<any> => {
      calledComponents.add(componentId)
      if (input?.action === 'adapter.describe') {
        const desc = allAdapterDescriptions[componentId]
        if (!desc) throw new Error(`Unknown adapter: ${componentId}`)
        return desc
      }
      if (componentId === 'agent-adapter-icode' && input?.command?.action === 'adapter.probe') {
        return {
          status: {
            discovery: {
              state: 'ready',
              selected: '/usr/local/bin/icode',
              installations: [{
                entry: '/usr/local/bin/icode',
                target: '/usr/local/bin/icode',
                method: 'external',
                version: '2.0.0',
                environment: {},
                paths: { config: { path: join(root, 'icode-cfg'), confidence: 'verified' } },
              }],
            },
          },
        }
      }
      if (componentId === 'agent-adapter-codex' && input?.command?.action === 'codex.discover') {
        return { installations: [] }
      }
      throw new Error(`Unexpected adapter wakeup: ${componentId}/${JSON.stringify(input)}`)
    }

    await observed.context.plugin(agentManagement, {
      dataDir,
      extensions: createExtensionRegistry(() => ({
        contractVersion: 1,
        revision: 1,
        entries: allAdapterComponents.map(id => ({
          componentId: id,
          version: '2.0.0',
          point: 'agent.adapter',
          pointVersion: 1,
          id: id === 'agent-adapter-icode' ? 'chrys' : id.replace('agent-adapter-', ''),
          active: true,
        })),
      })),
      components: {
        getSnapshot: () => ({
          contractVersion: 1 as const,
          revision: 1,
          ready: true,
          components: allAdapterComponents.map(id => ({ id, type: 'feature' as const, version: '2.0.0', active: true, runtimeRevision: 1 })),
        }),
        subscribe: () => () => {},
      },
      dependencies: { call },
    } as any)
    const service = observed.context.get('agent-management') as {
      call(input: unknown, callPlugin: typeof call, caller?: { componentId: string }): Promise<any>
    }

    const listed = await service.call({ action: 'adapter.list' }, call)
    assert.equal(listed.adapters.length, 7)
    assert.equal(calledComponents.size, 7, 'initial adapter.list discovers all registered adapters dynamically via adapter.describe')
    calledComponents.clear()
    const cachedList = await service.call({ action: 'adapter.list' }, call)
    assert.equal(cachedList.adapters.length, 7)
    assert.deepEqual([...calledComponents], [], 'cached adapter.list must not repeat adapter.describe IPCs on the same revision')

    const instances = await service.call({ action: 'session.instances' }, call)
    assert.equal(instances.instances.length, 1)
    assert.equal(instances.instances[0].owner.adapterId, 'chrys')
    assert.deepEqual([...calledComponents], ['agent-adapter-icode'], 'session.instances must only wake installed adapters')

    calledComponents.clear()
    const sources = await service.call({ action: 'session.capture.sources' }, call, { componentId: 'data-platform' })
    assert.equal(sources.sources.length, 1)
    assert.equal(sources.sources[0].owner.adapterId, 'chrys')
    assert.deepEqual([...calledComponents], ['agent-adapter-icode'], 'session.capture.sources must not wake absent/unsupported adapters')

    const discover = (peer: typeof call) => service.call({ action: 'session.capture.sources' }, peer, { componentId: 'data-platform' })
    const expired = Object.assign(new Error('plugin call context has ended'), { code: 'plugin-call-context-ended' })
    await assert.rejects(discover(async () => { throw expired }), (error: unknown) => error === expired)
    assert.deepEqual((await discover(async () => { throw new Error('adapter offline') })).sources, [])
    await writeFile(join(dataDir, 'provider-state.json'), JSON.stringify({ schemaVersion: 2, attached: { opencode: ['opencode'] }, removed: {}, legacyRemoved: [] }))
    const probes: unknown[] = []
    const withVersion = (version: string) => discover(async (target, request) => {
      if (target !== 'agent-adapter-opencode') return call(target, request)
      probes.push(request.command)
      return request.command.action === 'adapter.probe' ? { provider: { detected: true, health: 'healthy', version } } : { invocation: { command: 'opencode' } }
    })
    assert.equal((await withVersion('1.19.0')).sources.length, 1)
    assert.equal((await withVersion('2.0.9')).sources.length, 2)
    assert.deepEqual(probes, Array(2).fill([{ action: 'adapter.probe' }, { action: 'adapter.launch' }]).flat())
    await rm(join(dataDir, 'provider-state.json'))

    const configRoot = join(root, 'shared-codex')
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'agent-instances.json'), JSON.stringify(['cli', 'app'].map((kind, index) => ({
      adapterId: 'codex', installation: {
        id: `00000000-0000-4000-8000-00000000000${index}`, kind, entry: join(root, kind), target: join(root, kind),
        configRoot, checkedAt: new Date().toISOString(), status: 'ready',
      },
    }))))
    const shared = await service.call({ action: 'session.capture.sources' }, call, { componentId: 'data-platform' })
    const codex = shared.sources.filter((source: { owner: { adapterId: string } }) => source.owner.adapterId === 'codex')
    assert.equal(codex.length, 2)
    assert.notEqual(codex[0].owner.instanceId, codex[1].owner.instanceId)
    assert.equal(codex[0].sessionsRoot, join(configRoot, 'sessions'))
    assert.equal(codex[1].sessionsRoot, codex[0].sessionsRoot)
    const configuredRoot = { format: 'codex-rollout-jsonl', sessionsRoot: join(root, 'external') }
    const configured = await service.call({ action: 'session.capture.sources', configuredRoot }, call, { componentId: 'data-platform' })
    assert.equal(configured.sources.length, 2)
    assert.ok(configured.sources.some((source: { owner: { adapterId: string } }) => source.owner.adapterId === 'chrys'))
    const external = configured.sources.find((source: { sessionsRoot?: string }) => source.sessionsRoot === configuredRoot.sessionsRoot)
    assert.equal(external.owner.adapterId, 'codex')
    assert.equal(external.supportsImport, false)

    calledComponents.clear()
    await service.call({ action: 'adapter.call', adapterId: 'codex', command: { action: 'codex.discover' } }, call)
    assert.deepEqual([...calledComponents], ['agent-adapter-codex'], 'explicit adapter.call must wake only the target adapter')
  } finally {
    await observed.context.fiber.dispose()
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Analysis process lifetime covers timeout, disposal and rejection of late launches', {
  category: 'unit', reason: 'Real child processes exercise cancellation and directory ownership independently of installed model CLIs.',
  timeout: 20000,
}, async () => {
  const { analysisProcesses } = await import('@icode-teams/plugin-sdk/node')
  const { stat } = await import('node:fs/promises')
  const { setTimeout: delay } = await import('node:timers/promises')
  const root = await mkdtemp(join(tmpdir(),'analysis-run-'))
  const dir = join(root,'source')
  try {
    await mkdir(dir)
    for (const timeout of [true,false]) {
      const manager = analysisProcesses(timeout ? (process.platform==='win32' ? 5000 : 1500) : 10000)
      await writeFile(dir+'.ready','')
      const started = join(dir,timeout?'timeout':'dispose')
      const task = manager.run(dir, execute => execute(process.execPath,[
        '-e',"require('node:fs').writeFileSync(process.argv[1],'ready');setInterval(()=>{},1000)",started,
      ],process.env))
      const rejected = assert.rejects(task,{name:timeout?'TimeoutError':'AbortError'})
      if (!timeout) {
        const { existsSync } = await import('node:fs')
        const deadline = Date.now()+8000
        while (!existsSync(started) && Date.now()<deadline) await delay(25)
        await manager.dispose()
      }
      await rejected
      assert.ok((await stat(started)).isFile())
      await assert.rejects(stat(dir+'.running'),{code:'ENOENT'})
      await manager.dispose()
      assert.throws(()=>manager.run(dir,async()=>''),{name:'AbortError'})
    }
    await assert.rejects(analysisProcesses().run(dir,async()=>''),{code:'ENOENT'})
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Analysis closes remaining process group members after normal and failed CLI exits', {
  category:'unit', reason:'A grandchild with independent stdio must stop before source directory cleanup.', timeout:30000,
}, async () => {
  const { analysisProcesses } = await import('@icode-teams/plugin-sdk/node')
  const { readFile } = await import('node:fs/promises')
  const { setTimeout: delay } = await import('node:timers/promises')
  const root = await mkdtemp(join(tmpdir(),'analysis-children-'))
  const cwd = join(root,'source')
  const manager = analysisProcesses(10000)
  try {
    await mkdir(cwd)
    for(const code of [0,1]) {
      const marker = join(root,'heartbeat-'+code)
      const descendant = `
        const fs = require('node:fs')
        const beat=()=>fs.appendFileSync(process.argv[1],'x')
        beat()
        setInterval(beat,25)
        setTimeout(()=>process.exit(0),6000)
      `
      const cli = `
        const fs = require('node:fs')
        const child = require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'})
        child.unref()
        const timer=setInterval(()=>{
          if(!fs.existsSync(process.argv[2]))return
          clearInterval(timer)
          process.exitCode=Number(process.argv[3])
        },20)
      `
      await writeFile(cwd+'.ready','')
      const task = manager.run(cwd,execute=>execute(process.execPath,['-e',cli,descendant,marker,String(code)],process.env))
      if (code) await assert.rejects(task,/analysis process failed/)
      else await task
      const stopped = await readFile(marker,'utf8')
      assert.ok(stopped.length>0)
      await delay(200)
      assert.equal(await readFile(marker,'utf8'),stopped)
    }
  } finally { await manager.dispose(); await rm(root,{recursive:true,force:true}) }
})

caseTest('terminal project work binds native identity and preserves the original CLI context on both continuation paths', {
  category: 'unit',
  reason: 'A terminal handoff must refuse stale installations, changed settings and mismatched native sessions before opening another process.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-terminal-work-'))
  try {
    const settings = join(root, 'settings.json')
    const installation = { id: 'fixture', version: '1.0.0', entry: process.execPath, target: process.execPath, configRoot: root, runtimeBindingDigest: 'binding' }
    const invocations: AgentInvocation[] = []
    let created = 0
    const runtime = {
      ...installation, name: 'Fixture', binding: 'binding', environment: { HOME: root }, configFiles: [settings], supported: true,
      create: async () => 'session-' + ++created,
      locate: async (id: string) => id === 'session-1' ? { cwd: root, file: join(root, 'native') } : undefined,
      terminal: (id: string, file?: string) => ({ command: process.execPath, args: [id, ...(file ? [file] : [])] }),
    }
    const run = (command: Record<string, unknown>, caller = 'agent-execution', selected = installation) =>
      terminalWork(command, caller, selected, root, async () => runtime, { acquireFileLock, readBoundedFile, async startLocalTerminal(invocation) {
        invocations.push(invocation)
        return { message: 'started' }
      } })
    const context = JSON.stringify({ componentId: 'team-collaboration', requestId: 'original' })
    const plan = { contractVersion: 1, cwd: root, mode: 'new', configuration: { role: 'default', model: 'default' }, cliCommand: process.execPath, invocationContext: context }
    await assert.rejects(run({ action: 'work.start', plan }, 'agent-management'), /coordinator/)
    await assert.rejects(run({ action: 'work.preflight', plan }, 'agent-execution', { ...installation, target: root }), /installation changed/)
    const prepared = await run({ action: 'work.preflight', plan }) as { configurationProof: unknown }
    const start = { ...plan, configurationProof: prepared.configurationProof }
    await writeFile(settings, '{}')
    await assert.rejects(run({ action: 'work.start', plan: start }), /配置已变化/)
    await rm(settings)
    await assert.rejects(run({ action: 'work.start', plan: { ...start, invocationContext: '{}' } }), /locator/)
    assert.equal(created, 0)
    await run({ action: 'work.start', plan: start })
    const resume = { ...start, mode: 'resume', sessionId: 'session-1', invocationContext: JSON.stringify({ componentId: 'team-collaboration', requestId: 'next' }) }
    await run({ action: 'work.start', plan: resume })
    const native = { adapterId: 'fixture', instanceId: 'fixture', environment: 'local', sessionId: 'session-1', cwd: root }
    const returned = await run({ action: 'work.session.resume', native }, 'agent-management') as { status: string }
    assert.equal(returned.status, 'resumed')
    await assert.rejects(run({ action: 'work.session.resume', native: { ...native, cwd: tmpdir() } }, 'agent-management'), /目录不匹配/)
    await assert.rejects(run({ action: 'work.session.resume', native: { ...native, instanceId: 'other' } }, 'agent-management'), /owner/)
    const missing = await run({ action: 'work.start', plan: { ...resume, sessionId: 'missing' } }) as { status: string }
    assert.equal(missing.status, 'blocked')
    assert.equal(created, 1)
    assert.deepEqual(invocations.map(i => i.args), Array(3).fill(['session-1', join(root, 'native')]))
    for (const invocation of invocations) assert.deepEqual(invocation.environment, { ICODE_TEAMS_CLI: process.execPath, ICODE_TEAMS_WORK_CONTEXT: context })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
