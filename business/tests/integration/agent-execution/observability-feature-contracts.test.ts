// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { observeEntryJob } from '../../../domain/team-collaboration/src/client/entry-observation.js'
import type { AgentAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { ICodeEntryCommand } from '../../../domain/team-collaboration/contracts/icode-entry.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'

const codexAdapterDescriptor: AgentAdapterDescription = {
  id: 'codex',
  name: 'Codex',
  uiBundleId: 'agent-adapter-codex',
  actions: ['adapter.probe', 'adapter.launch', 'session.import.prepare', 'work.session.cleanup'],
  workSessions: true,
  nativeSessions: true,
  sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'uuid' },
}

const businessUrl = 'http://127.0.0.1:45832/'
const serviceBindingId = 'sha256:' + createHash('sha256').update(businessUrl).digest('hex')

const entryCommand = (operationId: string): ICodeEntryCommand => ({
  action: 'icode.entry.open',
  operationId,
  mode: 'new',
  scope: { projectId: 'project-demo', taskId: 'task-1', nodeId: 'node-1' },
})

flowTest('collaboration iCode entry job records verified completion and failure paths', {
  category: 'business',
  feature: { id: 'collab-icode-entry', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('team-collaboration')
  try {
    const okOp = flow.operation({
      name: 'collab.icode.job',
      componentId: 'team-collaboration',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'collab.icode.opened', attributes: { outcome: 'completed' } } },
    })
    await okOp.checkpoint('result', async (check: Assertions) => {
      const result = await observeEntryJob(observed.context.observe, '1.0.0', entryCommand(randomUUID()), async () => ({
        status: 'opened',
        requestId: randomUUID(),
        message: 'opened',
      }))
      check.equal(result.status, 'opened')
    })

    const failOp = flow.operation({
      name: 'collab.icode.job',
      componentId: 'team-collaboration',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'collab.icode.job' } } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        observeEntryJob(observed.context.observe, '1.0.0', entryCommand(randomUUID()), async () => {
          throw new Error('native terminal launch refused')
        }),
        /native terminal launch refused/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})

flowTest('agent resources MCP operations record verified completion and failure paths', {
  category: 'business',
  feature: { id: 'agent-resource-mcp', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-mcp-feature-'))
  const observed = observedTestContext('agent-resources')
  try {
    let client!: { call(input: unknown, peer?: (id: string, body: unknown) => Promise<unknown>): Promise<unknown> }
    const ctx = {
      provide(_name: string, value: typeof client) { client = value },
      observe: observed.context.observe,
      logger: observed.context.logger,
      effect() {},
    } as unknown as Context
    const { default: agentResourcesPlugin } = await import('../../../domain/agent-resources/src/client/index.js')
    await agentResourcesPlugin(ctx, { dataDir: root })

    const peer = async (componentId: string, body: unknown) => {
      if (componentId === 'agent-management') {
        const action = (body as { action?: string }).action
        if (action === 'resource.mcp.capability') return { mcpDistributionContractVersion: 3 }
        if (action === 'resource.mcp.reconcile') return { reconciled: true }
      }
      return {}
    }

    const okOp = flow.operation({
      name: 'agent.resources.mcp.mutate',
      componentId: 'agent-resources',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.resources.mcp.mutate' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'operation.completed', attributes: { name: 'agent.resources.mcp.mutate' } } },
    })
    await okOp.checkpoint('result', async (check: Assertions) => {
      const reconciled = await client.call({ action: 'local.mcp.reconcile', pinId: 'pin-demo' }, peer)
      check.deepEqual(reconciled, { reconciled: true })
    })

    const failOp = flow.operation({
      name: 'agent.resources.mcp.mutate',
      componentId: 'agent-resources',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.resources.mcp.mutate' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'agent.resources.mcp.mutate' } } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        client.call({ action: 'local.mcp.abandon', pinId: 'pin-demo', expectedKey: 'key-1', confirmedStopped: false, confirmedKeep: false }, peer),
        /须确认已停止相关 Agent/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('agent session import records verified completion and failure paths', {
  category: 'business',
  feature: { id: 'agent-session-import', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'agent-session-import-feature-'))
  const observed = observedTestContext('agent-execution')
  const subject = randomUUID()
  const owner = { adapterId: 'codex', instanceId: 'default', environment: 'local' as const }
  try {
    let plugin!: { call(input: unknown, callPlugin: (id: string, body: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<unknown> }
    const ctx = {
      provide(_name: string, value: typeof plugin) { plugin = value },
      observe: observed.context.observe,
      logger: observed.context.logger,
      effect() {},
    } as unknown as Context
    const { default: agentExecutionPlugin } = await import('../../../foundation/agent-execution/src/client/index.js')
    agentExecutionPlugin(ctx, {
      dataDir: root,
      businessUrl,
      device: { nodeId: 'node-feature-1', pending: false },
      extensions: testAgentExtensions(),
    } as unknown as Parameters<typeof agentExecutionPlugin>[1])

    const snapshotPath = join(root, 'snapshot.jsonl')
    const snapshotBody = '{"type":"event"}\n'
    await writeFile(snapshotPath, snapshotBody, 'utf8')
    const snapshotSha256 = createHash('sha256').update(snapshotBody).digest('hex')

    const callPeer = async (componentId: string, body: unknown) => {
      if (componentId === 'account-access' && (body as { action?: string }).action === 'request-identity') {
        return { contractVersion: 1, subject, serviceBindingId }
      }
      if (componentId === 'agent-adapter-codex') {
        const action = (body as { action?: string; command?: { action?: string } }).action ?? (body as { command?: { action?: string } }).command?.action
        if (action === 'adapter.describe') return codexAdapterDescriptor
        if (action === 'session.import.prepare') return { prepared: true }
      }
      return {}
    }

    const okOp = flow.operation({
      name: 'agent.session.import.execute',
      componentId: 'agent-execution',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.session.import.execute' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'operation.completed', attributes: { name: 'agent.session.import.execute' } } },
    })
    await okOp.checkpoint('result', async (check: Assertions) => {
      const result = await plugin.call(
        {
          action: 'session.import.dispatch',
          businessComponentId: 'team-collaboration',
          command: {
            action: 'session.import.prepare',
            requestId: randomUUID(),
            expectedAuthority: { subject, serviceBinding: businessUrl },
            owner,
            plan: {
              snapshot: {
                path: snapshotPath,
                metadata: {
                  format: 'codex-jsonl-v1',
                  schemaVersion: 1,
                  sessionId: 'sess-1',
                  checkpoint: 'cp-1',
                  sha256: snapshotSha256,
                  bytes: Buffer.byteLength(snapshotBody),
                  turnCounter: 1,
                  completeness: 'saved-native-state',
                  history: 'current-saved-branch',
                },
              },
              source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'user-1', deviceId: 'dev-1', cwd: '/work' },
              mapping: [{ sourceRoot: '/work', targetRoot: root }],
              configuration: { role: 'developer', model: 'default' },
            },
          },
          instances: [{ owner, selected: true, installation: {} }],
        },
        callPeer,
        { componentId: 'agent-management' },
      )
      check.deepEqual(result, { prepared: true })
    })

    const failOp = flow.operation({
      name: 'agent.session.import.execute',
      componentId: 'agent-execution',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.session.import.execute' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'agent.session.import.execute' } } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        plugin.call(
          {
            action: 'session.import.dispatch',
            businessComponentId: 'team-collaboration',
            command: {
              action: 'session.import.load',
              requestId: randomUUID(),
              expectedAuthority: { subject, serviceBinding: businessUrl },
            },
            instances: [],
          },
          callPeer,
          { componentId: 'agent-management' },
        ),
        /has not been prepared/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('agent work session records verified completion and failure paths', {
  category: 'business',
  feature: { id: 'agent-work-session', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'agent-work-session-feature-'))
  const observed = observedTestContext('agent-execution')
  const subject = randomUUID()
  const owner = { adapterId: 'codex', instanceId: 'default', environment: 'local' as const }
  try {
    let plugin!: { call(input: unknown, callPlugin: (id: string, body: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<unknown> }
    const ctx = {
      provide(_name: string, value: typeof plugin) { plugin = value },
      observe: observed.context.observe,
      logger: observed.context.logger,
      effect() {},
    } as unknown as Context
    const { default: agentExecutionPlugin } = await import('../../../foundation/agent-execution/src/client/index.js')
    agentExecutionPlugin(ctx, {
      dataDir: root,
      businessUrl,
      extensions: testAgentExtensions(),
      dispatch: {
        call: async (componentId: string, body: unknown) => {
          if (componentId === 'project-management') {
            const action = (body as { action?: string }).action
            if (action === 'launch.authority') return { subject }
            if (action === 'launch.project') return { subject, project: { projectId: 'project-demo' }, permissions: { read: true } }
          }
          return {}
        },
      },
    } as unknown as Parameters<typeof agentExecutionPlugin>[1])

    const callPeer = async (componentId: string, body: unknown) => {
      if (componentId === 'agent-adapter-codex') {
        const action = (body as { action?: string; command?: { action?: string } }).action ?? (body as { command?: { action?: string } }).command?.action
        if (action === 'adapter.describe') return codexAdapterDescriptor
        return { retired: true }
      }
      return {}
    }

    const okOp = flow.operation({
      name: 'agent.work.session.mutate',
      componentId: 'agent-execution',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.work.session.mutate' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'operation.completed', attributes: { name: 'agent.work.session.mutate' } } },
    })
    await okOp.checkpoint('result', async (check: Assertions) => {
      const result = await plugin.call(
        {
          action: 'work.session.dispatch',
          businessComponentId: 'team-collaboration',
          command: { action: 'work.session.cleanup', projectId: 'project-demo' },
          instances: [{ owner, selected: true, installation: { configRoot: root } }],
        },
        callPeer,
        { componentId: 'agent-management' },
      )
      check.deepEqual(result, { cleaned: true })
    })

    const failOp = flow.operation({
      name: 'agent.work.session.mutate',
      componentId: 'agent-execution',
      terminal: 'error',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'agent.work.session.mutate' && r.status === 'error')?.operationId,
      checkpoints: { result: { event: 'operation.failed', attributes: { name: 'agent.work.session.mutate' } } },
    })
    await failOp.checkpoint('result', async (check: Assertions) => {
      await check.rejects(
        plugin.call(
          {
            action: 'work.session.dispatch',
            businessComponentId: 'team-collaboration',
            command: { action: 'work.session.cleanup', projectId: 'project-demo' },
            instances: [],
          },
          callPeer,
          { componentId: 'agent-management' },
        ),
        /Select one available/,
      )
    })
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('collaboration iCode entry job records an unconfirmed normal return as failure', {
  category: 'business',
  feature: { id: 'collab-icode-entry', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('team-collaboration')
  try {
    const operation = flow.operation({
      name: 'collab.icode.job',
      componentId: 'team-collaboration',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'collab.icode.failed', attributes: { outcome: 'failed' } } },
    })
    await operation.checkpoint('result', async (check: Assertions) => {
      const result = await observeEntryJob(observed.context.observe, '1.0.0', entryCommand(randomUUID()), async () => ({
        status: 'attention',
        disposition: 'failed',
        message: '未能确认会话打开',
      }))
      check.equal(result.status, 'attention')
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})

flowTest('collaboration iCode entry job records waiting outcomes as pending', {
  category: 'business',
  feature: { id: 'collab-icode-entry', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('team-collaboration')
  try {
    const operation = flow.operation({
      name: 'collab.icode.job',
      componentId: 'team-collaboration',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'collab.icode.waiting', attributes: { outcome: 'pending' } } },
    })
    await operation.checkpoint('result', async (check: Assertions) => {
      const result = await observeEntryJob(observed.context.observe, '1.0.0', entryCommand(randomUUID()), async () => ({
        status: 'attention',
        disposition: 'waiting_user',
        message: '等待用户确认',
      }))
      check.equal(result.disposition, 'waiting_user')
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})

flowTest('collaboration iCode entry job records unknown outcomes as pending', {
  category: 'business',
  feature: { id: 'collab-icode-entry', actor: 'user', trigger: 'interactive' },
}, async flow => {
  const observed = observedTestContext('team-collaboration')
  try {
    const operation = flow.operation({
      name: 'collab.icode.job',
      componentId: 'team-collaboration',
      terminal: 'ok',
      read: () => observed.records,
      operationId: () => observed.records.find(r => r.kind === 'span' && r.name === 'collab.icode.job' && r.status === 'ok')?.operationId,
      checkpoints: { result: { event: 'collab.icode.unknown', attributes: { outcome: 'pending' } } },
    })
    await operation.checkpoint('result', async (check: Assertions) => {
      const result = await observeEntryJob(observed.context.observe, '1.0.0', entryCommand(randomUUID()), async () => ({
        status: 'attention',
        disposition: 'unknown',
        message: '会话状态未知',
      }))
      check.equal(result.disposition, 'unknown')
    })
  } finally {
    await observed.context.fiber.dispose()
  }
})
