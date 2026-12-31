// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { AgentAdapterRegistry } from '../../../foundation/agent-execution/contracts/adapter-registry.js'
import { createExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import type { AgentAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { checkedWorkReportSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-report'
import { checkedWorkInvocationContext, checkedWorkInvocationRebuild } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { checkedSessionImportBaselineCommand, checkedSessionImportBaselineOpenResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import { SESSION_EXPORT_LIMITS } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { chrysApplicationNativeId } from '@icode-teams/internal-agent-domain/chrys-configuration'
import type { ConfigurationPort } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { AgentInstanceStore } from '../../../foundation/agent-management/src/client/instances.js'
import { fileAgentToolStateStore } from '../../../foundation/agent-management/src/client/provider-state.js'
import { resourceApplication } from '../../../foundation/agent-management/src/client/resource-apply.js'
import { discoverAgentSkillLocations } from '../../../foundation/agent-management/src/client/skill-locations.js'

const SYNTHETIC_ADAPTER_ID = 'synthetic-probe'
const SYNTHETIC_COMPONENT_ID = 'agent-adapter-synthetic-probe'
const SYNTHETIC_OWNER = {
  adapterId: SYNTHETIC_ADAPTER_ID,
  instanceId: SYNTHETIC_ADAPTER_ID,
  environment: 'local' as const,
}
const SAMPLE_UUID = '11111111-2222-4333-8444-555555555555'
const SAMPLE_IDENTITY = {
  contractVersion: 1 as const,
  subject: 'owner-1',
  serviceBindingId: 'sha256:' + 'a'.repeat(64),
}

const WORK_ADAPTER_DESCRIPTOR: AgentAdapterDescription = {
  id: 'synthetic-work',
  name: 'Synthetic Work',
  uiBundleId: 'agent-adapter-synthetic-work',
  actions: ['adapter.probe', 'adapter.launch'],
  workSessions: true,
  workAnalysis: true,
  nativeSessions: true,
  sessionCapabilities: { capture: true, export: false, import: false, sessionIdFormat: 'uuid' },
}
const CODEX_ADAPTER_DESCRIPTOR: AgentAdapterDescription = {
  id: 'codex',
  toolType: 'codex',
  name: 'Codex',
  uiBundleId: 'agent-adapter-codex',
  actions: ['adapter.probe', 'adapter.launch', 'adapter.skill-locations', 'configuration.application', 'codex.discover', 'codex.inspect'],
  recordActions: { inspect: 'codex.inspect', discover: 'codex.discover' },
  workSessions: true,
  workAnalysis: true,
  nativeSessions: true,
  snapshotFormats: ['codex-rollout-jsonl'],
  configurationCapabilities: { minVersion: '0.155.1', requiresConfigRoot: true, versionLabel: 'engine', applyCategories: ['skill', 'mcp'] },
  sessionCapabilities: { capture: true, sessionsDirectory: 'sessions', export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'codex' },
}
const ICODE_ADAPTER_DESCRIPTOR: AgentAdapterDescription = {
  id: 'chrys',
  toolType: 'icode',
  name: 'iCode',
  uiBundleId: 'agent-adapter-icode',
  actions: ['adapter.probe', 'adapter.launch', 'adapter.skill-locations', 'configuration.application'],
  instanceProbeProjection: true,
  workSessions: true,
  workAnalysis: true,
  nativeSessions: true,
  snapshotFormats: ['icode-session-json'],
  configurationCapabilities: { requiresConfigRoot: true, applyCategories: ['agent', 'model', 'skill', 'mcp'], applicationTargetKind: 'role' },
  sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'icode' },
}

caseTest('AgentAdapterRegistry discovers and invokes a synthetic adapter dynamically via adapter.describe', {
  category: 'unit',
  reason: 'Positive baseline: the adapter registry itself must remain capability-driven and work for an unknown adapter ID without hardcoded static descriptors.',
}, async () => {
  const registry = new AgentAdapterRegistry([SYNTHETIC_COMPONENT_ID])
  const call = async (componentId: string, input: unknown): Promise<unknown> => {
    assert.equal(componentId, SYNTHETIC_COMPONENT_ID)
    const message = input as { action?: string; command?: { action?: string } }
    if (message.action === 'adapter.describe') {
      return {
        id: SYNTHETIC_ADAPTER_ID,
        name: 'Synthetic Probe',
        uiBundleId: SYNTHETIC_COMPONENT_ID,
        actions: ['adapter.probe', 'adapter.launch'],
        workSessions: true,
        workAnalysis: true,
        nativeSessions: true,
        sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'uuid' },
      }
    }
    if (message.command?.action === 'work.analysis.run') {
      return 'synthetic-topology-ok'
    }
    throw new Error(`Unexpected call: ${JSON.stringify(input)}`)
  }

  const adapters = await registry.list(call)
  assert.equal(adapters.length, 1)
  assert.equal(adapters[0]?.id, SYNTHETIC_ADAPTER_ID)
  assert.equal(adapters[0]?.workAnalysis, true)
  const output = await registry.invoke(call, SYNTHETIC_ADAPTER_ID, { action: 'work.analysis.run', cwd: '/tmp', model: 'm1', prompt: 'p', review: 'r' })
  assert.equal(output, 'synthetic-topology-ok')
})

caseTest('agent-management work.analysis.models gates solely by descriptor workAnalysis capability', {
  category: 'unit',
  reason: 'Behavioral whitelist probe: verifies exact error for unregistered synthetic adapter and proves toggling workAnalysis on a descriptor toggles admission without publishing internal work.* actions or hardcoding adapterIds.',
}, async () => {
  const carrier = observedTestContext('synthetic-agent-mgmt-analysis')
  const root = await mkdtemp(join(tmpdir(), 'teams-synth-agent-mgmt-'))
  try {
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await mkdir(dataDir, { recursive: true })
    const builtins: AgentAdapterDescription[] = [WORK_ADAPTER_DESCRIPTOR]
    const targetDescriptor = WORK_ADAPTER_DESCRIPTOR

    const prefs = fileAgentToolStateStore(dataDir)
    await prefs.setAttached(SYNTHETIC_ADAPTER_ID, SYNTHETIC_ADAPTER_ID, true)
    await prefs.setAttached(targetDescriptor.id, targetDescriptor.id, true)

    let allowAnalysisOnTarget = true
    let snapshotRevision = 1

    Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    const call = async (componentId: string, payload: unknown): Promise<unknown> => {
      const message = payload as { action?: string; command?: { action?: string } }
      if (message.action === 'adapter.describe') {
        const descriptor = builtins.find(item => item.uiBundleId === componentId)
        if (!descriptor) throw new Error(`Unknown adapter component: ${componentId}`)
        if (componentId === targetDescriptor.uiBundleId) {
          return {
            ...descriptor,
            workAnalysis: allowAnalysisOnTarget,
          }
        }
        return descriptor
      }
      if (componentId === targetDescriptor.uiBundleId && message.command?.action === 'adapter.probe') {
        return { provider: { id: targetDescriptor.id, detected: true, health: 'healthy', version: '2.0.0' }, entry: '/bin/target', target: '/bin/target' }
      }
      if (componentId === targetDescriptor.uiBundleId && message.command?.action === 'adapter.launch') {
        return { invocation: { command: '/bin/target', args: [] } }
      }
      if (componentId === 'agent-execution' && message.action === 'native.call' && message.command?.action === 'native.options') {
        return { options: { models: [{ id: 'model-1', label: 'Model One' }] } }
      }
      throw new Error(`Unexpected downstream call to ${componentId}: ${JSON.stringify(payload)}`)
    }

    await carrier.context.plugin(agentManagement, {
      dataDir,
      extensions: createExtensionRegistry(() => ({
        contractVersion: 1,
        revision: snapshotRevision,
        entries: builtins.map(item => ({
          componentId: item.uiBundleId,
          version: '2.0.0',
          point: 'agent.adapter',
          pointVersion: 1,
          id: item.id,
          active: true,
        })),
      })),
      components: {
        getSnapshot: () => ({
          contractVersion: 1 as const,
          revision: snapshotRevision,
          ready: true,
          components: [],
        }),
        subscribe: () => () => {},
      },
      dependencies: { call },
    } as any)

    const service = carrier.context.get('agent-management') as {
      call(input: unknown, peer: typeof call, caller?: { componentId: string }): Promise<unknown>
    }

    await assert.rejects(
      service.call(
        { action: 'work.analysis.models', owner: SYNTHETIC_OWNER },
        call,
        { componentId: 'project-architecture' },
      ),
      /本机 Agent 已移除或不可用/,
    )

    const targetOwner = { adapterId: targetDescriptor.id, instanceId: targetDescriptor.id, environment: 'local' as const }
    const models = await service.call(
      { action: 'work.analysis.models', owner: targetOwner },
      call,
      { componentId: 'project-architecture' },
    )
    assert.deepEqual(models, [{ id: 'model-1', label: 'Model One' }])

    allowAnalysisOnTarget = false
    snapshotRevision += 1
    await assert.rejects(
      service.call(
        { action: 'work.analysis.models', owner: targetOwner },
        call,
        { componentId: 'project-architecture' },
      ),
      /请选择支持只读分析的本机 Agent/,
    )
  } finally {
    await carrier.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('instanceGate blocks unavailable Codex CLI installations and fails closed when adapter descriptor is missing', {
  category: 'unit',
  reason: 'Regression test for P1-1: Codex CLI with status unavailable must remain gated even when version/configRoot are populated, and missing adapter descriptors must fail closed.',
}, async () => {
  const carrier = observedTestContext('codex-cli-unavailable-gate')
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-gate-'))
  try {
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    const resourceDataDir = join(root, 'plugins', 'agent-resources', 'data')
    await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(resourceDataDir, { recursive: true })])

    const codexInstanceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const records = new AgentInstanceStore(dataDir)
    await records.mutate(() => [{
      adapterId: 'codex',
      installation: {
        id: codexInstanceId,
        kind: 'cli',
        entry: '/usr/local/bin/codex',
        target: '/usr/local/bin/codex',
        version: '0.172.0',
        configRoot: join(root, 'codex-home'),
        checkedAt: new Date().toISOString(),
        status: 'unavailable',
      },
    }])
    const prefs = fileAgentToolStateStore(dataDir)
    await prefs.setAttached('codex', codexInstanceId, true)

    const store = configurationResourceStore(resourceDataDir)
    const saved = await store.save({
      category: 'mcp',
      name: 'demo-mcp',
      toolType: null,
      payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['server.js'], env: {} },
    }, null)
    const resourceId = saved.resources[0]!.id

    const builtins: AgentAdapterDescription[] = [ICODE_ADAPTER_DESCRIPTOR, CODEX_ADAPTER_DESCRIPTOR]
    let configAppCalls = 0
    const call = async (componentId: string, payload: unknown): Promise<unknown> => {
      const message = payload as { action?: string; command?: { action?: string } }
      if (message.action === 'adapter.describe') {
        const descriptor = builtins.find(item => item.uiBundleId === componentId)
        if (!descriptor) throw new Error(`Unknown adapter component: ${componentId}`)
        return descriptor
      }
      if (message.command?.action === 'configuration.application') {
        configAppCalls += 1
        throw new Error('configuration.application must not be invoked for unavailable Codex CLI')
      }
      if (componentId === 'agent-adapter-icode' && message.command?.action === 'adapter.probe') {
        return { status: { discovery: { state: 'ready', selected: null, installations: [] } } }
      }
      throw new Error(`Unexpected call to ${componentId}: ${JSON.stringify(payload)}`)
    }

    Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
    const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
    await carrier.context.plugin(agentManagement, {
      dataDir,
      extensions: createExtensionRegistry(() => ({
        contractVersion: 1,
        revision: 1,
        entries: builtins.map(item => ({
          componentId: item.uiBundleId,
          version: '2.0.0',
          point: 'agent.adapter',
          pointVersion: 1,
          id: item.id,
          active: true,
        })),
      })),
      components: {
        getSnapshot: () => ({
          contractVersion: 1 as const,
          revision: 1,
          ready: true,
          components: builtins.map(item => ({ id: item.uiBundleId, type: 'feature' as const, version: '2.0.0', active: true, runtimeRevision: 1 })),
        }),
        subscribe: () => () => {},
      },
      dependencies: { call },
    } as any)

    const service = carrier.context.get('agent-management') as {
      call(input: unknown, peer: typeof call, caller?: { componentId: string }): Promise<any>
    }

    const targetsView = await service.call({ action: 'apply.targets', resourceId }, call, { componentId: 'agent-resources' })
    const codexTarget = targetsView.targets.find((item: any) => item.owner.adapterId === 'codex' && item.owner.instanceId === codexInstanceId)
    assert.ok(codexTarget, 'expected unavailable Codex CLI target to appear in apply.targets')
    assert.match(codexTarget.disabledReason ?? '', /不支持配置应用/)
    assert.ok(codexTarget.rows.every((row: any) => row.action === 'none'))

    await assert.rejects(
      service.call({
        action: 'resource.preview',
        resourceId,
        category: 'mcp',
        owner: { adapterId: 'codex', instanceId: codexInstanceId, environment: 'local' },
      }, call, { componentId: 'agent-resources' }),
      /不支持配置应用/,
    )
    assert.equal(configAppCalls, 0)

    const app = resourceApplication({
      dataDir: resourceDataDir,
      catalog: store,
      serialize: work => work(),
      skillIdentity: async () => { throw new Error('unused') },
      mcpReferences: {
        target: async () => { throw new Error('unused') },
        invoke: async () => { throw new Error('unused') },
      },
      adapters: async () => [],
      instances: async () => [],
      selected: async () => ({
        name: 'Codex · cli · 0.172.0',
        owner: { adapterId: 'codex', instanceId: codexInstanceId, environment: 'local' },
        installation: { id: codexInstanceId, kind: 'cli', entry: '/bin/codex', target: '/bin/codex', version: '0.172.0', configRoot: root, checkedAt: new Date().toISOString(), status: 'ready' },
      }),
      gate: () => undefined,
      describe: async () => { throw new Error('describe must not run when adapter descriptor is missing') },
      port: async () => { throw new Error('port must not run when adapter descriptor is missing') },
      invalidate: () => {},
    })
    await assert.rejects(
      app.preview({
        action: 'resource.preview',
        resourceId,
        category: 'mcp',
        owner: { adapterId: 'codex', instanceId: codexInstanceId, environment: 'local' },
      }, call),
      /所选 Agent 适配器不可用/,
    )
  } finally {
    await carrier.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('role-targeted adapters retain role projection and draft safety when describe omits applicationTargetKind or instance is disabled', {
  category: 'unit',
  reason: 'Regression test for P1-2 and P2-2: static configurationCapabilities.applicationTargetKind protects role safety guards against older adapter workers and prevents UI projection degradation on disabled instances.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-role-compat-'))
  try {
    const store = configurationResourceStore(root)
    const saved = await store.save({
      category: 'mcp',
      name: 'role-mcp',
      toolType: null,
      payload: { kind: 'mcp', transport: 'stdio', command: 'node', args: ['srv.js'], env: {} },
    }, null)
    const resource = saved.resources[0]!
    const owner = { adapterId: 'chrys', instanceId: '/bin/icode', environment: 'local' as const }
    const targetKey = JSON.stringify([owner.adapterId, owner.instanceId])
    const nativeId = chrysApplicationNativeId('Code', 'mcp', 'role-mcp')
    await store.bind({ resourceId: resource.id, target: targetKey, category: 'mcp', nativeId, appliedRevision: resource.revision, created: true }, saved.revision!)

    const icodeDescriptor = ICODE_ADAPTER_DESCRIPTOR
    assert.equal(icodeDescriptor.configurationCapabilities?.applicationTargetKind, 'role')

    let instanceDisabledReason: string | undefined
    const makeItem = () => ({
      name: 'iCode · 0.37.0',
      owner,
      ...(instanceDisabledReason ? { disabledReason: instanceDisabledReason } : {}),
      installation: { id: owner.instanceId, kind: 'cli', entry: owner.instanceId, target: owner.instanceId, version: '0.37.0', configRoot: root, checkedAt: new Date().toISOString(), status: instanceDisabledReason ? 'error' : 'ready' },
    })

    const stubPort: ConfigurationPort = {
      toolType: 'icode',
      target: owner.instanceId,
      categories: ['mcp'],
      list: async () => [],
      read: async () => { throw new Error('unused') },
      validate: async () => {},
      save: async () => { throw new Error('unused') },
      applyDefinition: async () => { throw new Error('must be blocked by role validation before draft') },
      groups: () => [],
      patch: () => { throw new Error('unused') },
    }
    const call = async () => { throw new Error('unexpected call') }
    const app = resourceApplication({
      dataDir: root,
      catalog: store,
      serialize: work => work(),
      skillIdentity: async () => { throw new Error('unused') },
      mcpReferences: {
        target: async () => { throw new Error('unused') },
        invoke: async () => { throw new Error('unused') },
      },
      adapters: async () => [icodeDescriptor],
      instances: async () => [makeItem()],
      selected: async () => makeItem(),
      gate: () => undefined,
      describe: async () => ({
        toolType: 'icode',
        target: owner.instanceId,
        categories: ['mcp'],
        hasDefinition: true,
        applicationTargets: [['Code', 'Code'], ['QA', 'QA']],
      }),
      port: async () => stubPort,
      invalidate: () => {},
    })

    const view = await app.targets(resource.id, call)
    assert.equal(view.targets.length, 1)
    assert.deepEqual(view.targets[0]!.rows.map(row => row.applicationTarget), ['Code', 'QA'])
    await assert.rejects(
      app.preview({ action: 'resource.preview', resourceId: resource.id, category: 'mcp', owner, applicationTarget: 'UnknownRole' }, call),
      /所选应用角色不存在或无法唯一定位/,
    )

    instanceDisabledReason = 'iCode 实例暂不可用'
    const disabledView = await app.targets(resource.id, call)
    assert.equal(disabledView.targets[0]!.disabledReason, 'iCode 实例暂不可用')
    assert.equal(disabledView.targets[0]!.rows.length, 0)
    assert.equal(disabledView.relations[0]!.syncDisabledReason, 'iCode 实例暂不可用')
    assert.equal(disabledView.relations[0]!.label, '未解析目标')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('shared agent contracts accept a synthetic adapterId without hardcoded adapter whitelists', {
  category: 'unit',
  reason: 'Behavioral whitelist probe: pure shared contracts should validate adapterId syntax generically and delegate capability gating to adapter descriptors.',
}, () => {
  const report = checkedWorkReportSource({
    sessionId: SAMPLE_UUID,
    cwd: '/workspace/synthetic',
    owner: SYNTHETIC_OWNER,
  })
  assert.equal(report.owner.adapterId, SYNTHETIC_ADAPTER_ID)

  const ctx = checkedWorkInvocationContext({
    contractVersion: 1,
    componentId: 'team-collaboration',
    scope: { projectId: 'proj-1' },
    authority: { subject: SAMPLE_IDENTITY.subject, serviceBindingId: SAMPLE_IDENTITY.serviceBindingId },
    source: { sessionId: SAMPLE_UUID, cwd: '/workspace/synthetic', owner: SYNTHETIC_OWNER },
    locator: { requestId: 'req-1', componentId: 'team-collaboration' },
  })
  assert.equal(ctx.source.owner.adapterId, SYNTHETIC_ADAPTER_ID)

  const rebuild = checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: SYNTHETIC_OWNER,
    natives: [{ sessionId: SAMPLE_UUID, cwd: '/workspace/synthetic' }],
  })
  assert.equal(rebuild.owner.adapterId, SYNTHETIC_ADAPTER_ID)

  assert.throws(() => checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: SYNTHETIC_OWNER,
    natives: [{ sessionId: 'opaque_session_123', cwd: '/workspace/synthetic' }],
  }))
  const opaqueRebuild = checkedWorkInvocationRebuild({
    action: 'work.invocation.rebuild',
    owner: SYNTHETIC_OWNER,
    natives: [{ sessionId: 'opaque_session_123', cwd: '/workspace/synthetic' }],
  }, 'opaque')
  assert.equal(opaqueRebuild.natives[0]?.sessionId, 'opaque_session_123')

  const baseline = checkedSessionImportBaselineCommand({
    action: 'session.import.baseline.open',
    nativeSessionId: SAMPLE_UUID,
    owner: SYNTHETIC_OWNER,
    expectedIdentity: SAMPLE_IDENTITY,
  })
  assert.equal(baseline.action, 'session.import.baseline.open')
  assert.equal(baseline.owner.adapterId, SYNTHETIC_ADAPTER_ID)

  const deviceId = 'device-1'
  const digest = 'b'.repeat(64)
  const recipient = { subject: SAMPLE_IDENTITY.subject, serviceBindingId: SAMPLE_IDENTITY.serviceBindingId, deviceId }
  const openBase = {
    contractVersion: 1,
    kind: 'session-import-baseline',
    handle: SAMPLE_UUID,
    owner: SYNTHETIC_OWNER,
    nativeSessionId: SAMPLE_UUID,
    recipient,
    provenance: {
      contractVersion: 1,
      kind: 'synthetic-session-import',
      nativeSessionId: SAMPLE_UUID,
      source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'contrib-1', deviceId: 'source-device-1' },
      snapshot: {
        format: 'icode-session-json',
        schemaVersion: 1,
        sessionId: '22222222-3333-4444-8555-666666666666',
        checkpoint: SAMPLE_UUID,
        sha256: digest,
        bytes: 128,
        turnCounter: 1,
        completeness: 'saved-native-state',
        history: 'current-saved-branch',
      },
      recipient,
      inherited: {
        turnCounter: 1,
        usage: { totalTokens: 10, inputTokens: 6, outputTokens: 4, cacheHitTokens: null },
        trajectory: { turnCount: 1, maxTurnNumber: 1, maxStartedSequence: null, eventsCopied: false },
      },
    },
    provenanceSha256: digest,
    expected: { sha256: digest, bytes: 128 },
    maxChunkBytes: SESSION_EXPORT_LIMITS.maxChunkBytes,
  }
  const baselineOpen = baseline as Extract<typeof baseline, { action: 'session.import.baseline.open' }>
  const opened = checkedSessionImportBaselineOpenResult(openBase, baselineOpen, deviceId)
  assert.equal(opened.owner.adapterId, SYNTHETIC_ADAPTER_ID)
  assert.throws(() => checkedSessionImportBaselineOpenResult(
    { ...openBase, owner: { ...SYNTHETIC_OWNER, adapterId: 'other-adapter' } },
    baselineOpen,
    deviceId,
  ))
})

caseTest('轻量位置能力按声明接入未知工具，合并实际路径且不探测或推荐已移除实例', {
  category: 'unit', reason: '只允许位置请求，验证实际目录去重、实例接入状态与独立错误。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'skill-locations-'))
  try {
    const adapters = ['one', 'two', 'removed', 'unknown', 'missing'].map(id => ({ id, name: id, uiBundleId: id, actions: id === 'unknown' ? [] : ['adapter.skill-locations'] }))
    const calls: string[] = []
    const result = await discoverAgentSkillLocations({
      adapters, records: { async list() { return [] } },
      preferences: { async read(id) { return { attached: id === 'two' ? [id] : [], removed: id === 'removed' ? [id] : [], legacyRemoved: false } } },
      async call(id, command) {
        assert.deepEqual(command, { action: 'adapter.skill-locations' })
        calls.push(id)
        return { directory: id === 'missing' ? join(root, 'missing') : root, depth: 1, projects: [{ relative: '.synthetic/skills', depth: 1 }] }
      },
    })
    assert.deepEqual(calls.sort(), ['missing', 'one', 'two'])
    assert.equal(result.users.length, 1)
    assert.equal(result.users[0].attached, true)
    assert.deepEqual(result.users[0].owners.map(owner => owner.name), ['one', 'two'])
    assert.deepEqual(result.failures.map(row => row.name), ['unknown'])
    assert.deepEqual(result.projects, [{ relative: '.synthetic/skills', depth: 1 }])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('内置适配器快速位置只解析已知根和环境，命令目录为空时也能返回', {
  category: 'unit', reason: '在隔离目录验证实际提供方、不同配置根及声明的项目子目录。',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'quick-skill-locations-'))
  const { context } = observedTestContext('skill-locations')
  const variables = { CODEX_HOME: 'codex', OPENCODE_CONFIG_DIR: 'opencode', CLAUDE_CONFIG_DIR: 'claude-code', PI_CODING_AGENT_DIR: 'pi', DSH_HOME: 'dsh', ICODE_AGY_CONFIG_ROOT: 'agy', PATH: 'empty' }
  const saved = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]))
  try {
    Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
    for (const [key, name] of Object.entries(variables)) process.env[key] = join(root, name)
    const providers = [
      ['codex', (await import('../../../domain/agent-adapter-codex/src/client/index.js')).default],
      ['opencode', (await import('../../../domain/agent-adapter-opencode/src/client/index.js')).default],
      ['claude-code', (await import('../../../domain/agent-adapter-claude-code/src/client/index.js')).default],
      ['pi', (await import('../../../domain/agent-adapter-pi/src/client/index.js')).default],
      ['dsh', (await import('../../../domain/agent-adapter-dsh/src/client/index.js')).default],
      ['agy', (await import('../../../domain/agent-adapter-agy/src/client/index.js')).default],
      ['icode', (await import('../../../domain/agent-adapter-icode/src/client/index.js')).default],
    ] as const
    for (const [name, install] of providers) {
      const dataDir = join(root, name, 'data')
      await mkdir(dataDir, { recursive: true })
      await install(context, { dataDir, lifecycle: 'installation-validation' })
      const service = context.get('agent-adapter-' + name) as { call(request: unknown): Promise<{ actions: string[]; directory: string; depth: number }> }
      assert.ok((await service.call({ action: 'adapter.describe' })).actions.includes('adapter.skill-locations'))
      const command = { action: 'adapter.skill-locations' }
      if (name === 'codex' || name === 'icode') await assert.rejects(service.call({ command, installation: { kind: 'app' } }), /无法确定/)
      const result = await service.call(name === 'icode' ? { command, installation: { configRoot: join(root, name) } } : command)
      assert.equal(result.directory, join(root, name, 'skills'))
      assert.ok([1, 2].includes(result.depth))
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('位置提供方无响应时，其余位置仍可用且报告未完成的工具', {
  category: 'unit', reason: '慢工具不会使位置清单无限等待，也不会误报为未安装。',
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'skill-bounded-'))
  try {
    const reply = await discoverAgentSkillLocations({
      adapters: ['slow', 'fast'].map(id => ({ id, name: id, uiBundleId: id, actions: ['adapter.skill-locations'] })),
      records: { async list() { return [] } },
      preferences: { async read() { return { attached: [], legacyRemoved: false, removed: [] } } },
      async call(id) {
        if (id === 'slow') return new Promise<never>(() => {})
        return { directory, depth: 1, projects: [] }
      },
    })
    assert.equal(reply.users.length, 1)
    assert.equal(reply.users[0].owners[0].name, 'fast')
    assert.deepEqual(reply.failures.map(item => item.name), ['slow'])
    assert.match(reply.failures[0].message, /超时/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
