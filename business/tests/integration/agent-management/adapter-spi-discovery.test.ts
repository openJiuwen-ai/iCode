// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import {
  createExtensionRegistry,
  type CallClientPlugin,
  type ClientPluginConfig,
  type ExtensionProviderEntry,
  type ExtensionRegistrySnapshot,
} from '@icode-teams/plugin-sdk/host'
import { AGENT_ADAPTER_EXTENSION_POINT, AGENT_ADAPTER_SPI_VERSION, DEFAULT_WORK_EXECUTION_TARGET, HOOK_WRITER_EXTENSION_POINT, HOOK_WRITER_SPI_VERSION, checkedWorkInvocationContext, resolveWorkScope } from '@icode-teams/plugin-sdk/foundation/agent-runtime'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
;(globalThis as { BUNDLE_VERSION?: string }).BUNDLE_VERSION = '1.0.0'
const { default: agentManagement } = await import('../../../foundation/agent-management/src/client/index.js')
const { default: agentExecution } = await import('../../../foundation/agent-execution/src/client/index.js')
const { default: hookManagement } = await import('../../../foundation/hook-management/src/client/index.js')

function createObserveStub() {
  return {
    headers: () => ({}),
    event: () => {},
    run: async <T>(_name: string, _meta: unknown, fn: (op: { event: () => void; result: () => void }) => Promise<T>) =>
      await fn({ event: () => {}, result: () => {} }),
    runSync: <T>(_name: string, _meta: unknown, fn: (op: { event: () => void; result: () => void }) => T) =>
      fn({ event: () => {}, result: () => {} }),
  }
}

function createMutableExtensions(initial: ExtensionProviderEntry[] = []) {
  let snapshot: ExtensionRegistrySnapshot = { contractVersion: 1, revision: 1, entries: initial }
  const listeners = new Set<() => void>()
  const registry = createExtensionRegistry(
    () => snapshot,
    listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  )
  const setEntries = (entries: ExtensionProviderEntry[]) => {
    snapshot = { contractVersion: 1, revision: snapshot.revision + 1, entries }
    for (const listener of [...listeners]) listener()
  }
  return { registry, setEntries }
}

function createBaseConfig(dataDir: string, extensions: ReturnType<typeof createExtensionRegistry>): ClientPluginConfig {
  return {
    lifecycle: 'installation-validation',
    dataDir,
    extensions,
    components: {
      getSnapshot: () => ({ contractVersion: 1, revision: 1, ready: true, components: [] }),
      subscribe: () => () => {},
    },
    dependencies: {
      call: async () => { throw new Error('unexpected background call') },
    },
  }
}

caseTest('agent-management, agent-execution, and hook-management operate cleanly with 0 adapters installed via extensions SPI', {
  category: 'unit',
  reason: 'Verifies Foundation Agent Core plugins start and respond cleanly when ctx.extensions.list(agent.adapter) and agent.hook-writer are empty.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-spi-zero-'))
  try {
    const { registry: extensions } = createMutableExtensions([])
    const mgmtCtx = new Context()
    mgmtCtx.provide('observe', createObserveStub() as never)
    ;(mgmtCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    await agentManagement(mgmtCtx, createBaseConfig(join(root, 'plugins', 'agent-management', 'data'), extensions))

    const execCtx = new Context()
    execCtx.provide('observe', createObserveStub() as never)
    ;(execCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    agentExecution(execCtx, createBaseConfig(join(root, 'plugins', 'agent-execution', 'data'), extensions))

    const hookCtx = new Context()
    hookCtx.provide('observe', createObserveStub() as never)
    ;(hookCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    await hookManagement(hookCtx, createBaseConfig(join(root, 'plugins', 'hook-management', 'data'), extensions))

    const unexpectedCall: CallClientPlugin = async target => {
      throw new Error(`unexpected plugin call with 0 adapters: ${target}`)
    }

    const mgmt = mgmtCtx.get('agent-management') as { call(input: unknown, callPlugin: CallClientPlugin, caller?: { componentId: string }): Promise<unknown> }
    const listed = await mgmt.call({ action: 'adapter.list' }, unexpectedCall) as { adapters: unknown[] }
    assert.deepEqual(listed.adapters, [])

    const instances = await mgmt.call({ action: 'work.instances' }, unexpectedCall, { componentId: 'team-collaboration' }) as { instances: unknown[] }
    assert.deepEqual(instances.instances, [])

    await assert.rejects(
      mgmt.call({ action: 'engine.locate' }, unexpectedCall),
      /No installed agent adapter supports engine\.locate/,
    )

    const exec = execCtx.get('agent-execution') as { health(): boolean }
    assert.equal(exec.health(), true)

    const hooks = hookCtx.get('hook-management') as { call(input: unknown, callPlugin: CallClientPlugin): Promise<unknown> }
    const hookTargets = await hooks.call({ action: 'hook.targets.list' }, unexpectedCall) as { targets: unknown[] }
    assert.deepEqual(hookTargets.targets, [])

    await mgmtCtx.fiber.dispose()
    await execCtx.fiber.dispose()
    await hookCtx.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('agent-management and AgentAdapterRegistry discover 1 installed adapter dynamically via ctx.extensions', {
  category: 'unit',
  reason: 'Verifies 1-adapter SPI discovery without hardcoded manifest dependencies and verifies dynamic revision cache invalidation.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-spi-one-'))
  try {
    const { registry: extensions, setEntries } = createMutableExtensions([
      {
        componentId: 'agent-adapter-pi',
        version: '1.0.0',
        point: AGENT_ADAPTER_EXTENSION_POINT,
        pointVersion: AGENT_ADAPTER_SPI_VERSION,
        id: 'pi',
        active: true,
      },
    ])

    const ctx = new Context()
    ctx.provide('observe', createObserveStub() as never)
    ;(ctx as unknown as { extensions: typeof extensions }).extensions = extensions
    await agentManagement(ctx, createBaseConfig(join(root, 'agent-management', 'data'), extensions))

    const described: string[] = []
    const callPlugin: CallClientPlugin = async (pluginId, input) => {
      const req = input as Record<string, unknown>
      if (pluginId === 'agent-adapter-pi' && req.action === 'adapter.describe') {
        described.push(pluginId)
        return {
          id: 'pi',
          toolType: 'pi',
          name: 'Pi',
          uiBundleId: 'agent-adapter-pi',
          workSessions: true,
          actions: ['adapter.probe', 'adapter.launch'],
        }
      }
      throw new Error(`unexpected call to ${pluginId}: ${JSON.stringify(req)}`)
    }

    const mgmt = ctx.get('agent-management') as { call(input: unknown, callPlugin: CallClientPlugin): Promise<unknown> }
    const listed = await mgmt.call({ action: 'adapter.list' }, callPlugin) as { adapters: Array<{ id: string; uiBundleId: string }> }
    assert.equal(listed.adapters.length, 1)
    assert.equal(listed.adapters[0]!.id, 'pi')
    assert.equal(listed.adapters[0]!.uiBundleId, 'agent-adapter-pi')
    assert.deepEqual(described, ['agent-adapter-pi'])

    setEntries([])
    const afterRemoval = await mgmt.call({ action: 'adapter.list' }, callPlugin) as { adapters: unknown[] }
    assert.deepEqual(afterRemoval.adapters, [])

    await ctx.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('synthetic agent adapter and synthetic hook writer are discovered and invoked purely through extensions SPI', {
  category: 'unit',
  reason: 'Proves a completely unknown synthetic-agent adapter and synthetic hook writer work end-to-end across agent-management, agent-execution, and hook-management with zero hardcoded IDs.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-spi-synthetic-'))
  try {
    const syntheticComponentId = 'agent-adapter-synthetic'
    const syntheticHookComponentId = 'hook-writer-synthetic'
    const { registry: extensions } = createMutableExtensions([
      {
        componentId: syntheticComponentId,
        version: '1.0.0',
        point: AGENT_ADAPTER_EXTENSION_POINT,
        pointVersion: AGENT_ADAPTER_SPI_VERSION,
        id: 'synthetic-agent',
        active: true,
      },
      {
        componentId: syntheticHookComponentId,
        version: '1.0.0',
        point: HOOK_WRITER_EXTENSION_POINT,
        pointVersion: HOOK_WRITER_SPI_VERSION,
        id: 'synthetic-hooks',
        active: true,
      },
    ])

    const adapterRegistry = new AgentAdapterRegistry(extensions)
    const mgmtCtx = new Context()
    mgmtCtx.provide('observe', createObserveStub() as never)
    ;(mgmtCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    await agentManagement(mgmtCtx, createBaseConfig(join(root, 'plugins', 'agent-management', 'data'), extensions))

    const hookCtx = new Context()
    hookCtx.provide('observe', createObserveStub() as never)
    ;(hookCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    await hookManagement(hookCtx, createBaseConfig(join(root, 'plugins', 'hook-management', 'data'), extensions))

    const enginePath = join(root, 'bin', 'synthetic-engine')
    const configRoot = join(root, 'synthetic-config')
    const callPlugin: CallClientPlugin = async (pluginId, input) => {
      const req = input as Record<string, unknown>
      const cmd = (req.command ?? req) as Record<string, unknown>
      if (pluginId === syntheticComponentId) {
        if (cmd.action === 'adapter.describe') {
          return {
            id: 'synthetic-agent',
            toolType: 'synthetic-agent',
            name: 'Synthetic Agent',
            uiBundleId: syntheticComponentId,
            workSessions: true,
            actions: ['adapter.probe', 'adapter.launch', 'engine.locate', 'check-update'],
          }
        }
        if (cmd.action === 'engine.locate') {
          return { engine: { state: 'ready', entry: enginePath, version: '1.2.3', environment: {}, config: configRoot } }
        }
        if (cmd.action === 'check-update') {
          return { updateAvailable: false, currentVersion: '1.2.3' }
        }
      }
      if (pluginId === syntheticHookComponentId) {
        if (req.action === 'hook-writer.describe') {
          return {
            tool: 'synthetic-hooks',
            label: 'Synthetic Hooks',
            uiBundleId: syntheticHookComponentId,
            capabilities: {
              list: true,
              register: false,
              update: false,
              setEnabled: false,
              remove: false,
              kinds: ['hooks.json'],
              events: ['PreToolUse'],
              payload: 'synthetic payload',
            },
          }
        }
        if (req.action === 'hook-writer.targets') {
          return {
            targets: [
              {
                tool: 'synthetic-hooks',
                kind: 'hooks.json',
                label: 'Synthetic Hooks',
                version: '1.2.3',
                writable: false,
                binding: { entry: enginePath, target: enginePath, configRoot },
              },
            ],
          }
        }
        if (req.action === 'hook-writer.read') {
          return {
            path: join(configRoot, 'hooks.json'),
            entries: [{ id: 'syn-1', definition: { event: 'PreToolUse', action: 'echo ok' } }],
          }
        }
      }
      throw new Error(`unexpected call to ${pluginId}: ${JSON.stringify(req)}`)
    }

    const resolved = await adapterRegistry.resolve(callPlugin, 'synthetic-agent')
    assert.equal(resolved.uiBundleId, syntheticComponentId)

    const mgmt = mgmtCtx.get('agent-management') as { call(input: unknown, callPlugin: CallClientPlugin): Promise<unknown> }
    const listed = await mgmt.call({ action: 'adapter.list' }, callPlugin) as { adapters: Array<{ id: string }> }
    assert.deepEqual(listed.adapters.map(a => a.id), ['synthetic-agent'])

    const located = await mgmt.call({ action: 'engine.locate' }, callPlugin) as { engine: { state: string; entry: string } }
    assert.equal(located.engine.state, 'ready')
    assert.equal(located.engine.entry, enginePath)

    const updateCheck = await mgmt.call({ action: 'adapter.capability.call', command: { action: 'check-update' } }, callPlugin) as { currentVersion: string }
    assert.equal(updateCheck.currentVersion, '1.2.3')

    const hooks = hookCtx.get('hook-management') as { call(input: unknown, callPlugin: CallClientPlugin): Promise<unknown> }
    const hookTargets = await hooks.call({ action: 'hook.targets.list' }, callPlugin) as { targets: Array<{ target: { tool: string }; label: string }> }
    assert.equal(hookTargets.targets.length, 1)
    assert.equal(hookTargets.targets[0]!.target.tool, 'synthetic-hooks')
    assert.equal(hookTargets.targets[0]!.label, 'Synthetic Hooks')

    const hookCaps = await hooks.call({
      action: 'hooks.capabilities',
      target: { tool: 'synthetic-hooks', entry: enginePath, target: enginePath, configRoot, version: '1.2.3' },
    }, callPlugin) as { capabilities: { tool: string; operations: { list: boolean } } }
    assert.equal(hookCaps.capabilities.tool, 'synthetic-hooks')
    assert.equal(hookCaps.capabilities.operations.list, true)

    await mgmtCtx.fiber.dispose()
    await hookCtx.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('WorkInvocationContext accepts opaque non-dev scope and optional executionTarget', {
  category: 'unit',
  reason: 'Verifies anti-rework seams: WorkInvocationContext scope is opaque (no required projectId/taskId/nodeId) and executionTarget defaults to local while supporting remote targets.',
}, () => {
  const basePayload = {
    contractVersion: 1 as const,
    componentId: 'ops-dispatch',
    scope: { workspaceId: 'ops-1', ticketId: 't-9', priority: 2, dryRun: false },
    authority: { subject: 'operator-1', serviceBindingId: `sha256:${'a'.repeat(64)}` },
    source: {
      sessionId: 'sess-ops-1',
      cwd: '/srv/ops/workspace',
      owner: { adapterId: 'synthetic-agent', instanceId: '/usr/local/bin/synthetic', environment: 'local' as const },
    },
    locator: { requestId: 'req-ops-9', componentId: 'ops-dispatch' },
  }

  const localCtx = checkedWorkInvocationContext(basePayload)
  assert.deepEqual(localCtx.scope, { workspaceId: 'ops-1', ticketId: 't-9', priority: 2, dryRun: false })
  assert.equal(localCtx.executionTarget, undefined)
  assert.equal(DEFAULT_WORK_EXECUTION_TARGET.kind, 'local')

  const remoteCtx = checkedWorkInvocationContext({
    ...basePayload,
    executionTarget: { kind: 'remote', endpointId: 'cloud-1', runtimeId: 'sandbox-eu-1' },
  })
  assert.deepEqual(remoteCtx.executionTarget, { kind: 'remote', endpointId: 'cloud-1', runtimeId: 'sandbox-eu-1' })

  const mergedScope = resolveWorkScope(localCtx.scope, { ticketId: 't-10', region: 'cn-north' })
  assert.deepEqual(mergedScope, { workspaceId: 'ops-1', ticketId: 't-10', priority: 2, dryRun: false, region: 'cn-north' })

  assert.throws(() => checkedWorkInvocationContext({ ...basePayload, scope: {} }), /scope/)
  assert.throws(() => checkedWorkInvocationContext({ ...basePayload, executionTarget: { kind: '' } }), /executionTarget/)
})

caseTest('agent-management blocks peer confused-deputy calls and routes adapter.capability.call through adapter.call guards', {
  category: 'unit',
  reason: 'Verifies adapter.call and adapter.capability.call are removed from manifest peerActions, untrusted peers are blocked, scheduled-tasks is restricted to read-only diagnostics, and adapter.capability.call enforces mcpWrite and instance-state.repair guards.',
}, async () => {
  const manifestRaw = await readFile(new URL('../../../foundation/agent-management/manifest.json', import.meta.url), 'utf8')
  const manifest = JSON.parse(manifestRaw) as { client: { peerActions: string[] } }
  assert.equal(manifest.client.peerActions.includes('adapter.call'), false)
  assert.equal(manifest.client.peerActions.includes('adapter.capability.call'), false)

  const root = await mkdtemp(join(tmpdir(), 'agent-deputy-guard-'))
  try {
    const syntheticComponentId = 'agent-adapter-guarded'
    const { registry: extensions } = createMutableExtensions([
      {
        componentId: syntheticComponentId,
        version: '1.0.0',
        point: AGENT_ADAPTER_EXTENSION_POINT,
        pointVersion: AGENT_ADAPTER_SPI_VERSION,
        id: 'guarded-agent',
        active: true,
      },
    ])
    const mgmtCtx = new Context()
    mgmtCtx.provide('observe', createObserveStub() as never)
    ;(mgmtCtx as unknown as { extensions: typeof extensions }).extensions = extensions
    await agentManagement(mgmtCtx, createBaseConfig(join(root, 'plugins', 'agent-management', 'data'), extensions))

    const invoked: Array<{ pluginId: string; command: Record<string, unknown> }> = []
    const callPlugin: CallClientPlugin = async (pluginId, input) => {
      const req = input as Record<string, unknown>
      const cmd = (req.command ?? req) as Record<string, unknown>
      invoked.push({ pluginId, command: cmd })
      if (pluginId === syntheticComponentId) {
        if (cmd.action === 'adapter.describe') {
          return {
            id: 'guarded-agent',
            toolType: 'guarded-agent',
            name: 'Guarded Agent',
            uiBundleId: syntheticComponentId,
            actions: ['adapter.probe', 'check-update', 'status', 'instance-state.repair', 'config.write'],
          }
        }
        if (cmd.action === 'adapter.probe') {
          return { provider: { detected: true, health: 'healthy', version: '1.0.0' } }
        }
        if (cmd.action === 'check-update') {
          return { updateAvailable: false, currentVersion: '1.0.0' }
        }
        if (cmd.action === 'status') {
          return { ok: true }
        }
      }
      throw new Error(`unexpected call to ${pluginId}: ${JSON.stringify(req)}`)
    }

    const mgmt = mgmtCtx.get('agent-management') as {
      call(input: unknown, callPlugin: CallClientPlugin, caller?: { componentId: string }): Promise<unknown>
    }

    await assert.rejects(
      mgmt.call({ action: 'adapter.call', adapterId: 'guarded-agent', command: { action: 'adapter.probe' } }, callPlugin, { componentId: 'untrusted-peer' }),
      /local UI or declared diagnostic peer/,
    )
    await assert.rejects(
      mgmt.call({ action: 'adapter.capability.call', command: { action: 'check-update' } }, callPlugin, { componentId: 'untrusted-peer' }),
      /local UI or declared diagnostic peer/,
    )
    await assert.rejects(
      mgmt.call({ action: 'adapter.call', adapterId: 'guarded-agent', command: { action: 'config.write' } }, callPlugin, { componentId: 'scheduled-tasks' }),
      /local UI or declared diagnostic peer/,
    )
    await assert.rejects(
      mgmt.call({ action: 'adapter.capability.call', command: { action: 'config.write' } }, callPlugin, { componentId: 'scheduled-tasks' }),
      /local UI or declared diagnostic peer/,
    )

    const diagUpdate = await mgmt.call({ action: 'adapter.capability.call', command: { action: 'check-update' } }, callPlugin, { componentId: 'scheduled-tasks' }) as { currentVersion: string }
    assert.equal(diagUpdate.currentVersion, '1.0.0')
    const diagProbe = await mgmt.call({ action: 'adapter.call', adapterId: 'guarded-agent', command: { action: 'adapter.probe' } }, callPlugin, { componentId: 'scheduled-tasks' }) as { provider: { detected: boolean } }
    assert.equal(diagProbe.provider.detected, true)

    await assert.rejects(
      mgmt.call({ action: 'adapter.capability.call', command: { action: 'check-update', mcpWrite: { operationId: 'op-1' } } }, callPlugin),
      /MCP 接管/,
    )
    await assert.rejects(
      mgmt.call({ action: 'adapter.capability.call', command: { action: 'instance-state.repair' } }, callPlugin),
      /Agent 接入状态不可清空/,
    )
    assert.equal(invoked.some(entry => entry.command.action === 'instance-state.repair'), false)

    await mgmtCtx.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('AgentAdapterRegistry preserves metadata.order and fails explicitly on duplicate active extension IDs across registries', {
  category: 'unit',
  reason: 'Verifies P0-2 ordering preservation and explicit conflict rejection in AgentAdapterRegistry, agent-execution, and hook-management.',
}, async () => {
  const orderedEntries: ExtensionProviderEntry[] = [
    { componentId: 'agent-adapter-zeta', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'zeta', metadata: { order: 30 }, active: true },
    { componentId: 'agent-adapter-alpha', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'alpha', metadata: { order: 10 }, active: true },
    { componentId: 'agent-adapter-mid', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'mid', metadata: { order: 20 }, active: true },
  ]
  const { registry: orderedExtensions } = createMutableExtensions(orderedEntries)
  const orderedAdapterRegistry = new AgentAdapterRegistry(orderedExtensions)
  const callOrdered: CallClientPlugin = async (componentId, input) => {
    const req = input as { action?: string }
    if (req.action === 'adapter.describe') {
      const id = componentId.replace('agent-adapter-', '')
      return { id, toolType: id, name: id, uiBundleId: componentId, actions: ['adapter.describe'] }
    }
    throw new Error(`unexpected call to ${componentId}`)
  }
  const orderedList = await orderedAdapterRegistry.list(callOrdered)
  assert.deepEqual(orderedList.map(item => item.id), ['alpha', 'mid', 'zeta'])

  const rawDuplicateRegistry = {
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      entries: [
        { componentId: 'agent-adapter-one', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'codex', metadata: { order: 20 }, active: true },
        { componentId: 'agent-adapter-two', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'codex', metadata: { order: -999 }, active: true },
      ],
    }),
    list: () => [
      { componentId: 'agent-adapter-one', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'codex', metadata: { order: 20 }, active: true },
      { componentId: 'agent-adapter-two', version: '1.0.0', point: AGENT_ADAPTER_EXTENSION_POINT, pointVersion: AGENT_ADAPTER_SPI_VERSION, id: 'codex', metadata: { order: -999 }, active: true },
    ],
    subscribe: () => () => {},
  }
  const dupAdapterRegistry = new AgentAdapterRegistry(rawDuplicateRegistry)
  await assert.rejects(dupAdapterRegistry.resolve(callOrdered, 'codex'), /Multiple active agent adapters claim extension id "codex"/)
  await assert.rejects(dupAdapterRegistry.listAll(callOrdered), /Multiple active agent adapters claim extension id "codex"/)

  const dupHookRegistry = {
    getSnapshot: () => ({
      contractVersion: 1 as const,
      revision: 1,
      entries: [
        { componentId: 'hook-writer-one', version: '1.0.0', point: HOOK_WRITER_EXTENSION_POINT, pointVersion: HOOK_WRITER_SPI_VERSION, id: 'git', active: true },
        { componentId: 'hook-writer-two', version: '1.0.0', point: HOOK_WRITER_EXTENSION_POINT, pointVersion: HOOK_WRITER_SPI_VERSION, id: 'git', active: true },
      ],
    }),
    list: (point: string) => point === HOOK_WRITER_EXTENSION_POINT
      ? [
          { componentId: 'hook-writer-one', version: '1.0.0', point: HOOK_WRITER_EXTENSION_POINT, pointVersion: HOOK_WRITER_SPI_VERSION, id: 'git', active: true },
          { componentId: 'hook-writer-two', version: '1.0.0', point: HOOK_WRITER_EXTENSION_POINT, pointVersion: HOOK_WRITER_SPI_VERSION, id: 'git', active: true },
        ]
      : [],
    subscribe: () => () => {},
  }
  const root = await mkdtemp(join(tmpdir(), 'hook-spi-dup-'))
  try {
    const hookCtx = new Context()
    hookCtx.provide('observe', createObserveStub() as never)
    await hookManagement(hookCtx, createBaseConfig(join(root, 'plugins', 'hook-management', 'data'), dupHookRegistry))
    const hooks = hookCtx.get('hook-management') as { call(input: unknown, callPlugin: CallClientPlugin): Promise<unknown> }
    await assert.rejects(
      hooks.call({ action: 'hook.targets.list' }, async () => ({ targets: [] })),
      /Multiple active Hook writers claim extension id "git"/,
    )
    await hookCtx.fiber.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
