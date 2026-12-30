// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { resolveRepository, worktreeKey } from '@icode-teams/internal-data-tools/git'
import { buildSessionEntries } from '../../../domain/code-attribution/src/client/mutation-index.js'
import { MutationIndex } from '../../../domain/code-attribution/src/client/adoption.js'
import { discoverWorktreeCommits, gitPostCommitRegistrationId } from '../../../domain/code-attribution/src/client/git-settlement.js'
import type { AttributionStatusProjection } from '../../../domain/code-attribution/src/contract.js'
import { codexCapturePeer } from '../../support/data-platform/codex-capture.js'
import { MultiAgentCaptureRunner } from '../../../domain/data-platform/src/client/multi-agent-capture.js'
import { CapturePipeline } from '../../../../business/domain/data-platform/src/client/capture.js'
import { BACKGROUND_ACTIVE_INTERVAL_MS, BACKGROUND_INTERVAL_MS, BACKGROUND_JITTER_MS } from '../../../../business/domain/data-platform/src/client/client-runtime.js'
import { SESSION_INVENTORY_SYNC_INTERVAL_MS } from '../../../../business/domain/data-platform/src/client/session-inventory-sync.js'
import { shortSessionDirectory } from '@icode-teams/internal-data-tools/icode-session'
import { ProjectSessionRecords } from '../../../../business/domain/session-management/src/client/project-records.js'
import { SharedSessionClient } from '../../../../business/domain/data-platform/src/client/shared-session/client.js'
import { SharedSessionQueue } from '../../../../business/domain/data-platform/src/client/shared-session/queue.js'
import { LocalStore } from '../../../../business/domain/data-platform/src/client/store.js'
import { Transport } from '../../../../business/domain/data-platform/src/client/transport.js'
import { MAX_TASKS_PER_CATEGORY, TASK_BUDGET_POLICY, TaskQueue, budgetMsFor, taskIdFor } from '../../../../business/domain/data-platform/src/client/task-queue.js'
import {
  SYNC_BUDGET_MS,
  type EnqueueRequest, type FlushResult, type QueuePage, type StatusProjection, type SyncTriggerResult, type TasksPage,
} from '../../../../business/domain/data-platform/src/contract.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'


const SESSION_A = 'aaaaaaaa-1111-2222-3333-444444444444'
const SESSION_B = 'bbbbbbbb-1111-2222-3333-444444444444'
const SESSION_C = 'cccccccc-1111-2222-3333-444444444444'
const DIR_A = shortSessionDirectory(SESSION_A)
const DIR_B = shortSessionDirectory(SESSION_B)
const DIR_C = shortSessionDirectory(SESSION_C)

interface ProvidedService {
  version: string
  health(): unknown
  call(input: unknown, callPlugin?: CallClientPlugin): Promise<unknown>
}

function fakeContext(onProvide: (service: ProvidedService) => void, disposers: Array<() => void | Promise<void>>): Context {
  const logger = { info: () => {}, warn: () => {}, error: () => {} }
  return {
    logger: () => logger,
    effect: (setup: () => void | (() => void | Promise<void>)) => {
      const dispose = setup()
      if (dispose) disposers.push(dispose)
    },
    provide: (_id: string, value: ProvidedService) => { onProvide(value) },
    observe: {
      run: async (_name: string, _attributes: unknown, body: (operation: { event: () => void; result: () => void }) => unknown) =>
        body({ event: () => {}, result: () => {} }),
      event: () => {},
    },
  } as unknown as Context
}

const accountAccess: CallClientPlugin = async (pluginId, input) => {
  if (pluginId !== 'account-access') throw new Error(`unexpected plugin call: ${pluginId}`)
  const action = (input as { action?: unknown } | undefined)?.action
  if (action === 'status') return { account: { signedIn: true } }
  if (action === 'request-identity') return { contractVersion: 1, subject: 'sync-trigger-user', serviceBindingId: `sha256:${'a'.repeat(64)}` }
  if (action === 'invoke-bound') {
    const { componentId, input: command } = input as { componentId: string; input: { action: string; streamId?: string; sourceRevision?: number; publicationId?: string } }
    if (componentId === 'data-platform-server') {
      if (command.action === 'shared-session.source.register' || command.action === 'shared-session.bind') return {}
      if (command.action === 'shared-session.snapshot.prepare') return { publicationId: `${command.streamId}:${command.sourceRevision}` }
      if (command.action === 'shared-session.snapshot.status' && command.publicationId) {
        return { state: 'ready', snapshotRef: { snapshotId: command.publicationId } }
      }
    }
    if (componentId === 'session-management-server' && command.action === 'project-session.snapshot.grant') {
      return { granted: true }
    }
    throw new Error(`unexpected bound action: ${componentId}.${command.action}`)
  }
  throw new Error(`unexpected account-access action: ${String(action)}`)
}

async function startHarness(background: boolean | CallClientPlugin = false): Promise<{ root: string; service: ProvidedService; dispose(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'icode-sync-trigger-'))
  let service: ProvidedService | undefined
  const disposers: Array<() => void | Promise<void>> = []
  const dispose = async () => { for (const cleanup of disposers.splice(0).reverse()) await cleanup() }
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
  ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub hook handler for tests\n'
  const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
  try {
    await dataPlatformClient(fakeContext(value => { service = value }, disposers), {
      dataDir: join(root, 'core'), businessUrl: 'https://hub.example.invalid',
      ...(background ? { dependencies: { call: typeof background === 'function' ? background : accountAccess } } : {}),
    } as ClientPluginConfig)
    if (!service) throw new Error('plugin did not provide its service')
    return { root, service, dispose }
  } catch (error) {
    await dispose()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function startCodeAttribution(dataDir: string, call?: CallClientPlugin): Promise<{ service: ProvidedService; dispose(): Promise<void> }> {
  let service: ProvidedService | undefined
  const disposers: Array<() => void | Promise<void>> = []
  const dispose = async () => { for (const cleanup of disposers.splice(0).reverse()) await cleanup() }
  ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
  const { default: codeAttributionClient } = await import('../../../domain/code-attribution/src/client/index.js')
  await codeAttributionClient(fakeContext(value => { service = value }, disposers), {
    dataDir, businessUrl: 'https://hub.example.invalid',
    ...(call ? { dependencies: { call } } : {}),
  } as ClientPluginConfig)
  if (!service) throw new Error('code-attribution did not provide its service')
  return { service, dispose }
}

async function writeSession(sessionsRoot: string, directory: string, sessionId: string, primaryCwd?: string): Promise<void> {
  await mkdir(join(sessionsRoot, directory), { recursive: true })
  await writeFile(join(sessionsRoot, directory, 'session.json'), JSON.stringify({
    meta: {
      session_id: sessionId, schema_version: 1, title: sessionId, message_count: 0,
      created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T10:00:00.000000+08:00',
      ...(primaryCwd === undefined ? {} : { primary_cwd: primaryCwd }),
    },
    state: { turn_counter: 0, total_session_tokens: 0, messages: [] },
  }))
}

async function enableCollection(service: ProvidedService, sessionsRoot: string): Promise<void> {
  await service.call({ action: 'consent.set', enabled: true }, accountAccess)
  await service.call({ action: 'collection.configure', sessionsRoot }, accountAccess)
}

async function restrictSessionSource(sessionsRoot: string, directory: string): Promise<void> {
  await chmod(sessionsRoot, 0o555)
  await chmod(join(sessionsRoot, directory), 0o555)
  await chmod(join(sessionsRoot, directory, 'session.json'), 0o444)
}

async function releaseSessionSource(sessionsRoot: string, directory: string): Promise<void> {
  await chmod(join(sessionsRoot, directory, 'session.json'), 0o644)
  await chmod(join(sessionsRoot, directory), 0o755)
  await chmod(sessionsRoot, 0o755)
}

const waitFor = async (predicate: () => boolean | Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + 5_000
  while (!await predicate() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
}

const syncOf = async (service: ProvidedService): Promise<StatusProjection['sync']> =>
  (await service.call({ action: 'status' }, accountAccess) as StatusProjection).sync

async function writeAgentConfigRoot(configRoot: string): Promise<void> {
  await mkdir(join(configRoot, 'agents'), { recursive: true })
  await writeFile(join(configRoot, 'agents', 'default.yaml'), 'name: default\napiKey: sk-live\n')
}

async function agentConfigCursorOf(dataDir: string): Promise<{ contentHash: string } | undefined> {
  const cursors = join(dataDir, 'state', 'cursors')
  const names = await readdir(cursors).catch(() => [] as string[])
  if (!names.length) return undefined
  const state = JSON.parse(await readFile(join(cursors, names[0]!), 'utf8')) as { agentConfig?: { contentHash: string } }
  return state.agentConfig
}

async function sideQuestionStateOf(dataDir: string): Promise<{ fileSha256?: string } | undefined> {
  const directory = join(dataDir, 'state', 'side-questions')
  const names = await readdir(directory).catch(() => [] as string[])
  if (!names.length) return undefined
  return JSON.parse(await readFile(join(directory, names[0]!), 'utf8')) as { fileSha256?: string }
}

caseTest('a slow managed flush returns running and finishes after the foreground budget', {
  category: 'unit', reason: 'Hold the managed identity call past two foreground budgets and verify both requests share the same live drain.',
}, async () => {
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let probes = 0
  const { root, service, dispose } = await startHarness(async (id, input) => {
    if (id === 'account-access' && (input as { action?: string }).action === 'status') {
      probes++
      await held
    }
    return accountAccess(id, input)
  })
  try {
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    const flush = () => service.call({ action: 'flush', budgetMs: 10 }, accountAccess) as Promise<{ outcome: string; uploaded: number }>
    const first = await flush()
    checkpoint.equal(first.outcome, 'running')
    checkpoint.equal(first.uploaded, 0)
    checkpoint.equal((await flush()).outcome, 'running')
    checkpoint.equal(probes, 1)
    release()
    await dispose()
  } finally {
    release()
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('managed scan reaches Codex even when an earlier source uses the entire scan slice', {
  category: 'unit', reason: 'Advance the clock during a real list call past the former shared 12s cutoff, independently of foreground scheduling.',
}, async t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const listed: string[] = []
  const { root, service, dispose } = await startHarness(async (id, raw) => {
    const input = raw as { action: string; owner: { adapterId: string } }
    if (id === 'agent-management' && input.action === 'session.capture.sources') {
      return { sources: ['agy', 'codex'].map(adapterId => ({
        owner: { environment: 'local', adapterId, instanceId: adapterId }, canonicalToolId: adapterId, supportsExport: true,
      })) }
    }
    if (id === 'agent-management' && input.action === 'session.capture.list') {
      listed.push(input.owner.adapterId)
      if (input.owner.adapterId === 'agy') now += 13_000
      return { items: [] }
    }
    return accountAccess(id, raw)
  })
  try {
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    const result = await service.call({ action: 'flush', budgetMs: 20_000 }, accountAccess) as FlushResult
    checkpoint.equal(result.outcome, 'nothing-pending')
    checkpoint.deepEqual(listed, ['agy', 'codex'])
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('requests arriving after discovery starts share one fresh follow-up scan', {
  category: 'unit', reason: 'Hold the first source snapshot across a foreground timeout. A later source must be discovered without a third click.',
}, async () => {
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const discovered = new Promise<void>(resolve => { entered = resolve })
  let probes = 0
  let lists = 0
  const { root, service, dispose } = await startHarness(async (id, raw) => {
    const input = raw as { action: string }
    if (id === 'agent-management' && input.action === 'session.capture.sources') {
      if (++probes === 1) {
        entered()
        await hold
        return { sources: [] }
      }
      return { sources: [{
        owner: { environment: 'local', adapterId: 'codex', instanceId: 'new' }, canonicalToolId: 'codex', supportsExport: true,
      }] }
    }
    if (id === 'agent-management' && input.action === 'session.capture.list') {
      lists++
      return { items: [] }
    }
    return accountAccess(id, raw)
  })
  try {
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    const flush = (budgetMs: number) => service.call({ action: 'flush', budgetMs }, accountAccess) as Promise<FlushResult>
    const first = flush(10)
    await discovered
    checkpoint.equal((await first).outcome, 'running')
    const later = [flush(5000), flush(5000)]
    checkpoint.equal((await flush(10)).outcome, 'running')
    checkpoint.equal(probes, 1)
    release()
    const results = await Promise.all(later)
    checkpoint.deepEqual(results.map(result => result.outcome), ['nothing-pending', 'nothing-pending'])
    checkpoint.equal(probes, 2)
    checkpoint.equal(lists, 1)
  } finally {
    release()
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('manual sync separates an empty upload queue from verified native content', {
  category: 'unit', reason: 'Verifies the same immutable source and cursor across server verification changes.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await assignSessionToProject(join(root, 'core'), sessionsRoot, DIR_A)
    await enableCollection(service, sessionsRoot)
    let synchronized = false
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) =>
      ({ outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }))
    t.mock.method(Transport.prototype, 'verifySessions', async (_call: unknown, items: Array<{ sessionId: string }>) => ({
      items: items.map(item => ({ sessionId: item.sessionId, exists: true, synchronized })),
    }))
    const run = () => service.call({ action: 'sync.trigger', source: 'manual' }, accountAccess) as Promise<SyncTriggerResult>
    await run()
    const stale = await run()
    checkpoint.equal(stale.uploaded, 0)
    checkpoint.equal(stale.pendingUnits, 0)
    checkpoint.equal(stale.pending, 0)
    checkpoint.equal(stale.outcome, 'partial')
    checkpoint.equal(stale.nativeVerification?.changed, 1)
    synchronized = true
    const verified = await run()
    checkpoint.equal(verified.outcome, 'drained')
    checkpoint.equal(verified.nativeVerification?.synchronized, 1)
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent sync.trigger admits one task per session and runs them in the slice', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await writeSession(sessionsRoot, DIR_B, SESSION_B)
    await writeSession(sessionsRoot, DIR_C, SESSION_C)
    await enableCollection(service, sessionsRoot)

    const captured: string[][] = []
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) => {
      captured.push([...ids])
      return { units: [], failures: [], captured: [...ids] }
    })

    const results = await Promise.all([SESSION_A, SESSION_B, SESSION_C].map(id =>
      service.call({ action: 'sync.trigger', sessionId: id, source: 'hook' }, accountAccess) as Promise<SyncTriggerResult>))

    checkpoint.deepEqual(results.map(result => result.outcome), ['synced', 'synced', 'synced'], '每个触发都入队并推进时间片')
    const drained = [...new Set(captured.flat())].sort()
    checkpoint.deepEqual(drained, [SESSION_A, SESSION_B, SESSION_C].sort(), '每个会话都必须被采集')
    const page = await service.call({ action: 'tasks.list', category: 'session' }, accountAccess) as TasksPage
    checkpoint.equal(page.items.length, 0, '完成的任务即清理')
    checkpoint.equal(page.status.rejections.total, 0, '没有触发被拒绝')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('UI dispatch acknowledges a slow command before its managed dependency finishes', {
  category: 'unit', reason: 'Exercise submit and result on the provided plugin service with a blocked status dependency.',
}, async () => {
  let started = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { root, service, dispose } = await startHarness(async (component, input) => {
    started = true
    await gate
    return accountAccess(component, input)
  })
  try {
    const receipt = await service.call({ action: 'ui.submit', command: { action: 'status' } }) as { state: string; id: string }
    checkpoint.equal(receipt.state, 'accepted')
    await waitFor(() => started)
    checkpoint.equal(started, true)
    const request = { action: 'ui.result', id: receipt.id }
    checkpoint.deepEqual(await service.call(request), { state: 'running' })
    release()
    let reply = await service.call(request) as { state: string; result?: StatusProjection }
    const deadline = Date.now() + 5000
    while (reply.state === 'running' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
      reply = await service.call(request) as typeof reply
    }
    checkpoint.equal(reply.state, 'completed')
    checkpoint.equal(reply.result?.auth, 'ready')
  } finally {
    release()
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('bulk local sync acknowledges the manifest and continues beyond the first ten sessions', {
  category: 'unit', timeout: 150_000, reason: 'Drives local.sync through the managed scheduler using a temporary session root and separate acceptance and completion observations.',
}, async t => {
  const { root, service, dispose } = await startHarness(true)
  try {
    const sessionsRoot = join(root, 'sessions')
    const ids = Array.from({ length: 13 }, (_, index) => index.toString(16).padStart(8, '0') + '-1111-2222-3333-444444444444')
    for (const id of ids) await writeSession(sessionsRoot, id, id)
    await enableCollection(service, sessionsRoot)
    const captured = new Set<string>()
    const sources = new Set<string>()
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (source: string, batch: string[]) => {
      sources.add(source)
      for (const id of batch) captured.add(id)
      return { units: [], failures: [], captured: batch }
    })
    const result = await service.call({ action: 'local.sync', root: sessionsRoot, sessionIds: ids, background: true }, accountAccess) as { queued: string[]; synced: string[] }
    checkpoint.deepEqual(result.queued, ids)
    checkpoint.deepEqual(result.synced, [])
    const deadline = Date.now() + 120_000
    while (captured.size < ids.length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50))
    checkpoint.deepEqual([...captured].sort(), [...ids].sort(), JSON.stringify(await service.call({ action: 'tasks.list' }, accountAccess)))
    checkpoint.deepEqual([...sources], [sessionsRoot])
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a repeated trigger replaces the session task instead of running two in parallel', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await writeSession(sessionsRoot, DIR_B, SESSION_B)
    await enableCollection(service, sessionsRoot)

    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) => {
      calls += 1
      if (calls === 1) await gate
      return { units: [], failures: [], captured: [...ids] }
    })

    const first = service.call({ action: 'sync.trigger', sessionId: SESSION_A, source: 'hook' }, accountAccess) as Promise<SyncTriggerResult>
    await waitFor(() => calls === 1)
    checkpoint.equal(calls, 1, '第一段只处理已登记的会话')

    const second = service.call({ action: 'sync.trigger', sessionId: SESSION_A, source: 'hook' }, accountAccess) as Promise<SyncTriggerResult>
    release()
    const [a, b] = await Promise.all([first, second])
    checkpoint.equal(a.outcome, 'synced')
    checkpoint.equal(b.outcome, 'synced')
    checkpoint.equal(calls, 2, '替换后同一会话被重新采集，而不是复用旧检查点')
    const page = await service.call({ action: 'tasks.list', category: 'session' }, accountAccess) as TasksPage
    checkpoint.equal(page.items.length, 0, '同主体只有一个任务，完成后即清理')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the sync run drains with the small hook budget, not the flush default', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await enableCollection(service, sessionsRoot)

    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) => ({
      units: ids.map(id => ({
        kind: 'session' as const, idempotencyKey: `test:${id}`, sessionId: id,
        payload: JSON.stringify({ sessionId: id, contentHash: 'a'.repeat(64), capturedAt: new Date().toISOString() }),
        createdAt: new Date().toISOString(),
      })),
      failures: [], captured: [...ids],
    }))
    const budgets: number[] = []
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>, budgetMs: number) => {
      budgets.push(budgetMs)
      return { outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }
    })

    const result = await service.call({ action: 'sync.trigger', source: 'hook' }, accountAccess) as SyncTriggerResult
    checkpoint.equal(result.outcome, 'synced')
    checkpoint.ok(budgets.length >= 1, '必须至少调用一次 drain')
    checkpoint.ok(budgets[0] <= SYNC_BUDGET_MS, `drain 预算不得超过 ${SYNC_BUDGET_MS}ms（实际 ${budgets[0]}）`)
    checkpoint.ok(budgets[0] < 15_000, `drain 预算不是 flush 的 15s 默认（实际 ${budgets[0]}）`)
    checkpoint.ok(budgets.every(value => value <= SYNC_BUDGET_MS), '每一轮都用小预算')
    checkpoint.equal(result.uploaded, 1, '被服务端确认的上报单元数如实上报')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('status exposes the sync snapshot and reflects a hook trigger', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const initial = await syncOf(service)
    checkpoint.equal(initial.running, false)
    checkpoint.equal(initial.pendingSessions, 0)
    checkpoint.equal(initial.lastTriggerAt, undefined)
    checkpoint.equal(initial.lastTriggerSource, undefined)
    checkpoint.equal(initial.lastSyncedAt, undefined)

    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await enableCollection(service, sessionsRoot)
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) => ({
      units: ids.map(id => ({
        kind: 'session' as const, idempotencyKey: `test:${id}`, sessionId: id,
        payload: JSON.stringify({ sessionId: id, contentHash: 'a'.repeat(64), capturedAt: new Date().toISOString() }),
        createdAt: new Date().toISOString(),
      })),
      failures: [], captured: [...ids],
    }))
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) =>
      ({ outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }))

    const trigger = await service.call({ action: 'sync.trigger', sessionId: SESSION_A, source: 'hook' }, accountAccess) as SyncTriggerResult
    checkpoint.equal(trigger.outcome, 'synced')

    const projection = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    const after = projection.sync
    checkpoint.equal(after.running, false)
    checkpoint.equal(after.pendingSessions, 0)
    checkpoint.equal(after.pendingTasks, 0)
    checkpoint.ok(projection.tasks !== undefined, 'status.tasks 必须带三队列投影')
    checkpoint.deepEqual(Object.keys(projection.tasks!.categories).sort(), ['other', 'session', 'workspace'], '三队列都在投影里')
    checkpoint.equal(after.lastTriggerSource, 'hook')
    checkpoint.ok(typeof after.lastTriggerAt === 'string' && after.lastTriggerAt.length > 0, '触发时间必须记录')
    checkpoint.ok(typeof after.lastSyncedAt === 'string' && after.lastSyncedAt.length > 0, '完成时间必须记录')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a trigger without consent is blocked and never reports success', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    await service.call({ action: 'consent.set', enabled: false }, accountAccess)
    const result = await service.call({ action: 'sync.trigger' }, accountAccess) as SyncTriggerResult
    checkpoint.equal(result.outcome, 'blocked', '未授权时同步必须显式阻塞，不谎报 synced')
    checkpoint.equal(result.blockedBy, 'consent')
    checkpoint.equal(result.uploaded, 0)
    checkpoint.match(result.lastError ?? '', /授权/)
    const after = await syncOf(service)
    checkpoint.equal(after.lastTriggerSource, 'manual', '缺省 source 记为 manual')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

const ACCOUNT_IDENTITY = { contractVersion: 1 as const, subject: 'sync-trigger-user', serviceBindingId: `sha256:${'a'.repeat(64)}` }

async function assignSessionToProject(dataDir: string, sessionsRoot: string, directory: string): Promise<void> {
  const key = createHash('sha256').update(join(await realpath(sessionsRoot), directory, 'session.json')).digest('hex')
  await new ProjectSessionRecords(dataDir, ACCOUNT_IDENTITY).reserve('assignment', key, {
    scope: { kind: 'project-session', projectId: 'sync-trigger' }, bindingId: 'sync-trigger-session', scopeRevision: 1,
  })
}

caseTest('a refused agent_config unit on the directed sync path does not advance the capture watermark', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    const configRoot = join(root, 'config')
    const repository = join(root, 'repo')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    await writeSession(sessionsRoot, DIR_A, SESSION_A, repository)
    await writeAgentConfigRoot(configRoot)
    await enableCollection(service, sessionsRoot)
    await service.call({ action: 'collection.configure', sessionsRoot, icodeConfigRoot: configRoot }, accountAccess)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)

    const realEnqueue = LocalStore.prototype.enqueue
    const enqueuedKinds: string[][] = []
    let refusals = 1
    t.mock.method(LocalStore.prototype, 'enqueue', async function (this: LocalStore, requests: EnqueueRequest[]) {
      enqueuedKinds.push(requests.map(item => item.kind))
      if (refusals > 0) {
        refusals -= 1
        return { accepted: [], rejected: requests.map(item => ({ idempotencyKey: item.idempotencyKey, reason: 'queue bound reached' })), skipped: [] }
      }
      return await realEnqueue.call(this, requests)
    })

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      checkpoint.ok(enqueuedKinds[0]?.includes('agent_config') === true, '定向同步必须产出 agent_config 单元')
      checkpoint.equal(await agentConfigCursorOf(dataDir), undefined, '定向同步被拒收后不得推进环境水位')

      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      checkpoint.ok(enqueuedKinds[1]?.includes('agent_config') === true, '下一轮必须重新采集这次观察')
      const page = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
      checkpoint.ok(page.items.some(item => item.kind === 'agent_config'), '重新产出的观察必须持久入队')
      checkpoint.ok(await agentConfigCursorOf(dataDir) !== undefined, '队列持久接受后才写回水位')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a terminal agent_config failure keeps the observation retryable instead of re-capturing it', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    const configRoot = join(root, 'config')
    const repository = join(root, 'repo')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    await writeSession(sessionsRoot, DIR_A, SESSION_A, repository)
    await writeAgentConfigRoot(configRoot)
    await enableCollection(service, sessionsRoot)
    await service.call({ action: 'collection.configure', sessionsRoot, icodeConfigRoot: configRoot }, accountAccess)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string; kind: string }>) => {
        const terminal = units.filter(unit => unit.kind === 'agent_config').map(unit => ({ unitId: unit.unitId, state: 'failed' as const, reason: '(400) unknown action' }))
        const acknowledged = units.filter(unit => unit.kind !== 'agent_config').map(unit => unit.unitId)
        return { outcome: 'partial' as const, acknowledged, retry: [], terminal, pending: units.length - acknowledged.length - terminal.length }
      })
      const realEnqueue = LocalStore.prototype.enqueue
      const enqueuedKinds: string[][] = []
      t.mock.method(LocalStore.prototype, 'enqueue', async function (this: LocalStore, requests: EnqueueRequest[]) {
        enqueuedKinds.push(requests.map(item => item.kind))
        return await realEnqueue.call(this, requests)
      })

      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      const failed = (await service.call({ action: 'queue.list', state: 'failed' }, accountAccess) as QueuePage).items
      const unit = failed.find(item => item.kind === 'agent_config')
      checkpoint.ok(unit !== undefined, '确定性拒绝必须留成 failed 单元（载荷与证据不删）')
      checkpoint.ok(await agentConfigCursorOf(dataDir) !== undefined, '水位停在已交给队列的这次观察上')

      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      checkpoint.equal(enqueuedKinds.length, 1, '正文与环境均未变化时采集侧幂等早退，不再重新入队')
      checkpoint.equal(enqueuedKinds[1]?.includes('agent_config') ?? false, false, '终态失败不得靠重新采集来重试')
      checkpoint.equal((await service.call({ action: 'queue.list', state: 'failed' }, accountAccess) as QueuePage).items.filter(item => item.kind === 'agent_config').length, 1, '队列里仍只有这一条观察')

      await service.call({ action: 'queue.retry', unitIds: [unit!.unitId] }, accountAccess)
      const prepared = (await service.call({ action: 'queue.list', state: 'prepared' }, accountAccess) as QueuePage).items
      checkpoint.ok(prepared.some(item => item.unitId === unit!.unitId), '终态失败的观察必须可显式重试')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('a refused side_question unit defers instead of failing the session task', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with stubbed downstream boundaries; no packaged bundle or worker runtime is exercised.',
}, async t => {
  const { root, service } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await writeFile(join(sessionsRoot, DIR_A, 'btw.json'), JSON.stringify({
      session_id: SESSION_A,
      items: [{ created_at: '2026-03-01T10:00:00+08:00', question: '为什么拆开上报?', answer: '因为落盘没有同步规律。' }],
    }))
    await enableCollection(service, sessionsRoot)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)

    const realEnqueue = LocalStore.prototype.enqueue
    const enqueuedKinds: string[][] = []
    let refuseSideQuestions = true
    t.mock.method(LocalStore.prototype, 'enqueue', async function (this: LocalStore, requests: EnqueueRequest[]) {
      enqueuedKinds.push(requests.map(item => item.kind))
      if (!refuseSideQuestions) return await realEnqueue.call(this, requests)
      const sideQuestions = requests.filter(item => item.kind === 'side_question')
      const rest = requests.filter(item => item.kind !== 'side_question')
      const outcome = rest.length ? await realEnqueue.call(this, rest) : { accepted: [], rejected: [], skipped: [] }
      return {
        ...outcome,
        rejected: [...outcome.rejected, ...sideQuestions.map(item => ({ idempotencyKey: item.idempotencyKey, reason: 'side-question queue bound' }))],
      }
    })

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      checkpoint.ok(enqueuedKinds[0]?.includes('side_question') === true, '定向同步必须产出 side-question 单元')
      const page = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
      checkpoint.ok(page.items.some(item => item.kind === 'session'), '会话单元必须照常入队')
      checkpoint.equal(page.items.some(item => item.kind === 'side_question'), false, '被拒收的辅助事实不落载荷')
      checkpoint.equal(await sideQuestionStateOf(dataDir), undefined, '拒收不得推进 side-question 水位')
      const tasks = await service.call({ action: 'tasks.list', category: 'session' }, accountAccess) as TasksPage
      const task = tasks.items.find(item => item.subject === SESSION_A)
      checkpoint.equal(task?.lastFailure, undefined, '辅助事实被拒收不得把会话任务判失败并重采')

      refuseSideQuestions = false
      await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
      checkpoint.ok(enqueuedKinds[1]?.includes('side_question') === true, '下一轮必须重新产出这次 side question')
      checkpoint.ok(await sideQuestionStateOf(dataDir) !== undefined, '队列持久接受之后才推进水位')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('incremental scan submits a btw-only session task that skips full capture', {
  category: 'unit',
  reason: 'Drives the real scan task and session lane in-process: a changed btw.json with an unchanged session.json must become a side-questions-only task, not a full session capture.',
}, async t => {
  const { root, service } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    const btwPath = join(sessionsRoot, DIR_A, 'btw.json')
    await writeFile(btwPath, JSON.stringify({
      session_id: SESSION_A,
      items: [{ created_at: '2026-03-01T10:00:00+08:00', question: '第一问', answer: '第一答' }],
    }))
    await enableCollection(service, sessionsRoot)
    const dataDir = join(root, 'core')

    await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
    const before = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
    const beforeSessions = before.items.filter(item => item.kind === 'session').length
    const beforeSideQuestions = before.items.filter(item => item.kind === 'side_question').length
    checkpoint.equal(beforeSideQuestions, 1, '首次采集应产出一条 side-question 单元')

    const realFullCapture = CapturePipeline.prototype.captureSessionsByIds
    const realSideCapture = CapturePipeline.prototype.captureSideQuestions
    let fullCaptures = 0
    let revokeDuringCapture = false
    let sideCaptures = 0
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async function (
      this: CapturePipeline, ...args: Parameters<CapturePipeline['captureSessionsByIds']>
    ) {
      fullCaptures += 1
      return await realFullCapture.apply(this, args)
    })
    t.mock.method(CapturePipeline.prototype, 'captureSideQuestions', async function (
      this: CapturePipeline, ...args: Parameters<CapturePipeline['captureSideQuestions']>
    ) {
      sideCaptures += 1
      const result = await realSideCapture.apply(this, args)
      if (revokeDuringCapture) await service.call({ action: 'consent.set', enabled: false }, accountAccess)
      return result
    })

    await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess)
    checkpoint.equal(fullCaptures, 0, '正文与 btw 均未变化且无未确认 agent_config 时主扫描应跳过')
    checkpoint.equal(sideCaptures, 0, 'btw 未变化时不应投递 side-question-only 任务')
    fullCaptures = 0

    await writeFile(btwPath, JSON.stringify({
      session_id: SESSION_A,
      items: [
        { created_at: '2026-03-01T10:00:00+08:00', question: '第一问', answer: '第一答' },
        { created_at: '2026-03-01T10:05:00+08:00', question: '第二问', answer: '第二答' },
      ],
    }))

    await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess)
    checkpoint.equal(fullCaptures, 0, '仅有 btw.json 变化时不得重跑完整会话采集')
    checkpoint.equal(sideCaptures, 1, '次级扫描必须投递 side-question-only 任务并快进到 side-questions 阶段')

    const after = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
    checkpoint.equal(after.items.filter(item => item.kind === 'session').length, beforeSessions, '不得新增会话单元')
    checkpoint.equal(after.items.filter(item => item.kind === 'side_question').length, beforeSideQuestions + 1, '只新增 side-question 单元')
    checkpoint.equal(
      (await sideQuestionStateOf(dataDir))?.fileSha256,
      createHash('sha256').update(await readFile(btwPath)).digest('hex'),
      'side-question 水位应推进到新的 btw.json 摘要',
    )

    const watermark = await sideQuestionStateOf(dataDir)
    await writeFile(btwPath, JSON.stringify({
      session_id: SESSION_A,
      items: [{ created_at: '2026-03-01T10:10:00+08:00', question: '第三问', answer: '第三答' }],
    }))
    revokeDuringCapture = true
    const revoked = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
    checkpoint.equal(sideCaptures, 2)
    checkpoint.equal(revoked.blockedBy, 'consent')
    checkpoint.equal(revoked.uploaded, 0)
    const queue = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
    checkpoint.equal(queue.items.filter(item => item.kind === 'side_question').length, beforeSideQuestions + 1)
    checkpoint.deepEqual(await sideQuestionStateOf(dataDir), watermark)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
caseTest('one upload snapshot separates configured roots and same-ID Agent sessions', {
  category: 'unit', reason: 'Periodic sync deduplicates uploads across sources using a single queue traversal.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-snapshot-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    for (const [subject, payload] of [
      ['same', { sessionsRoot: root }],
      ['other', { sessionsRoot: join(root, 'other') }],
      ['codex:a:same', { sourceKey: 'a', sessionId: 'same' }],
      ['codex:b:same', { sourceKey: 'b', sessionId: 'same' }],
    ] as const) {
      const result = await queue.submit({ category: 'session', subject, stage: 'capture', checkpoint: { stage: 'capture', cursor: '', payload } })
      checkpoint.equal(result.outcome, 'queued')
    }
    await queue.adopt()
    const snapshot = await queue.sessionUploadSnapshot(root, ['a', 'b', 'c'])
    checkpoint.deepEqual([...snapshot.icode.keys()], ['same'])
    checkpoint.equal(snapshot.agents.get('a')?.get('same')?.state, 'queued')
    checkpoint.equal(snapshot.agents.get('b')?.get('same')?.state, 'queued')
    checkpoint.equal(snapshot.agents.get('c')?.size, 0)
    checkpoint.deepEqual(await queue.sessionUploadTasks(root), snapshot.icode)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a queued replacement discards the old checkpoint and takes the head without preempting a running segment', {
  category: 'unit',
  reason: 'Drives TaskQueue directly over a temporary dataDir: submit/adopt/settle are the only writer interfaces, so "discard the old task and re-place it in the head zone, but never interrupt the in-flight segment" is observable without a worker.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-replace-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    const first = await queue.submit({
      category: 'other', subject: 'repo-a', stage: 'target',
      checkpoint: { stage: 'target', cursor: 'a'.repeat(40), payload: { watermark: 'old' } },
    })
    if (first.outcome !== 'queued') throw new Error(`first admission rejected: ${first.code}`)

    const running = await queue.poll('other')
    checkpoint.equal(running?.state, 'running')
    await queue.submit({ category: 'other', subject: 'repo-a', stage: 'target', targetSha: 'b'.repeat(40) })
    checkpoint.equal(await queue.adopt(), 0, '新任务等待段边界，不打断正在执行的一段')
    checkpoint.equal((await queue.readTask('other', first.task.id))?.checkpoint.payload.watermark, 'old', '在途段的检查点不被替换')

    await queue.settle(running!, { outcome: 'yield', executedMs: 5 })
    checkpoint.equal(await queue.adopt(), 1)
    const replaced = await queue.readTask('other', first.task.id)
    checkpoint.equal(replaced?.state, 'queued')
    checkpoint.equal(replaced?.checkpoint.stage, 'target')
    checkpoint.equal(replaced?.checkpoint.payload.watermark, undefined, '旧任务被丢弃：新任务从零开始')
    checkpoint.equal(replaced?.targetSha, 'b'.repeat(40))
    checkpoint.equal(replaced?.stats.executedMs, 0, '替换不继承旧统计')
    checkpoint.equal(replaced?.consumedMs, 0, '替换从零开始计额度')
    const list = await queue.list('other')
    checkpoint.equal(list.length, 1, '同一主体只保留一个任务')
    checkpoint.equal(list[0]?.id, first.task.id)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('after_turn replaces an unfinished session task immediately and takes the head', {
  category: 'unit',
  reason: 'An after_turn hook is the authoritative end-of-turn signal. Its task must invalidate an in-flight task for the same session and be visible at the head before the hook returns.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-after-turn-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    const first = await queue.submit({ category: 'session', subject: 'session-a', stage: 'register', source: '手动上报' })
    if (first.outcome !== 'queued') throw new Error(`first admission rejected: ${first.code}`)
    await queue.adopt()
    const running = await queue.poll('session')
    checkpoint.equal(running?.state, 'running')

    const afterTurn = await queue.submit({
      category: 'session', subject: 'session-a', stage: 'register', source: 'after_turn',
      checkpoint: { stage: 'register', cursor: 'turn-2', payload: { sessionId: 'session-a' } },
    })
    if (afterTurn.outcome !== 'queued') throw new Error(`after_turn admission rejected: ${afterTurn.code}`)
    checkpoint.equal(afterTurn.replaced, true)
    checkpoint.equal(await queue.adopt(), 0, 'after_turn is already installed in the formal queue')

    const current = await queue.readTask('session', first.task.id)
    checkpoint.equal(current?.state, 'queued')
    checkpoint.equal(current?.source, 'after_turn')
    checkpoint.equal(current?.checkpoint.cursor, 'turn-2')
    await queue.submit({ category: 'session', subject: 'session-b', stage: 'register', source: '手动上报' })
    checkpoint.equal((await queue.list('session'))[0]?.id, first.task.id, 'the new turn is at the queue head')
    checkpoint.equal((await queue.settle(running!, { outcome: 'yield', executedMs: 5 })).accepted, false, 'the replaced in-flight task cannot write its old checkpoint')
    checkpoint.equal((await queue.poll('session'))?.source, 'after_turn')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('each retry gets a linearly larger time allotment; exhausting the registered retry count discards with a dead letter', {
  category: 'unit',
  reason: 'Drives TaskQueue settlement over a temporary dataDir: the retry ladder (consumedMs → retry → initial + step × retries → maxRetries → discard) is a task-body property (03 §9.7) observable through budget/stats, the dead-letter file, status.discards and the onDiscard callback.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-budget-'))
  try {
    let now = Date.now()
    const discards: Array<{ reason: string; stage: string }> = []
    const queue = new TaskQueue({
      dataDir: root, logger: { warn() {} },
      now: () => now,
      onDiscard: event => discards.push({ reason: event.reason, stage: event.lastSnapshot.stage }),
    })
    await queue.initialize()
    const admitted = await queue.submit({ category: 'session', subject: 'session-a', stage: 'capture', source: '手动上报' })
    if (admitted.outcome !== 'queued') throw new Error(`admission rejected: ${admitted.code}`)
    const policy = TASK_BUDGET_POLICY.session
    checkpoint.equal(policy.initialMs, 45_000, '首次分配按 50MB 会话实测（25–35s）留宽')
    checkpoint.equal(budgetMsFor(policy, 0), policy.initialMs)
    checkpoint.equal(budgetMsFor(policy, 2), policy.initialMs + 2 * policy.stepMs, '每次重试线性增加')

    const running = await queue.poll('session')
    const partial = await queue.settle(running!, { outcome: 'yield', executedMs: 8_000 })
    checkpoint.equal(partial.task?.consumedMs, 8_000, '本次尝试已消耗时间累计')
    checkpoint.equal(partial.task?.stats.retries, 0, '没耗尽不计重试')
    checkpoint.equal(partial.task?.budget.currentMs, policy.initialMs)

    const spent = await queue.settle((await queue.poll('session'))!, { outcome: 'yield', executedMs: policy.initialMs - 8_000 })
    checkpoint.equal(spent.task?.stats.retries, 1)
    checkpoint.equal(spent.task?.budget.currentMs, budgetMsFor(policy, 1), '下一次重试时间线性增加')
    checkpoint.equal(spent.task?.consumedMs, 0, '新一次尝试从零计时')
    checkpoint.equal(spent.task?.state, 'queued')

    for (let retry = 2; retry <= policy.maxRetries; retry += 1) {
      checkpoint.equal(await queue.poll('session'), undefined, '退避到期前不能领取')
      now += 300_000
      const attempt = await queue.poll('session')
      const [visible] = await queue.list('session')
      checkpoint.equal(visible?.source, '手动上报')
      checkpoint.equal(visible?.retryTimes?.at(-1), new Date(now).toISOString())
      const next = await queue.settle(attempt!, { outcome: 'failed', retriable: true, reason: 'transient', executedMs: budgetMsFor(policy, retry - 1) })
      checkpoint.equal(next.task?.stats.retries, retry)
      checkpoint.equal(next.task?.budget.currentMs, budgetMsFor(policy, retry))
    }
    now += 300_000
    const capped = await queue.settle((await queue.poll('session'))!, { outcome: 'failed', retriable: true, reason: 'transient', executedMs: budgetMsFor(policy, policy.maxRetries) })
    checkpoint.equal(capped.discarded?.reason, 'max_retries_exceeded', '重试次数到上限即终态，不再回插')
    const discarded = (await queue.list('session'))[0]
    checkpoint.equal(discarded?.state, 'failed')
    checkpoint.equal(discarded?.discardReason, 'max_retries_exceeded')
    checkpoint.equal(discarded?.budget.retries, policy.maxRetries + 1)
    const letter = JSON.parse(await readFile(join(root, 'queue', 'tasks', 'discarded', `${discarded!.id}.json`), 'utf8')) as Record<string, unknown>
    checkpoint.equal(letter.reason, 'max_retries_exceeded', '死信留档丢弃原因')
    checkpoint.equal((letter.lastSnapshot as { stage?: string }).stage, 'capture', '死信留档最后断点')
    checkpoint.equal((await queue.status()).discards.byReason.max_retries_exceeded, 1)
    checkpoint.deepEqual(discards.map(item => item.reason), ['max_retries_exceeded'], '丢弃走显式回调，不只是日志')
    checkpoint.equal((await queue.poll('session')), undefined, '丢弃后不再调度')

    checkpoint.equal((await queue.retry({ category: 'session', subject: 'session-a' })).changed, 1)
    const retried = await queue.poll('session')
    checkpoint.equal(retried?.state, 'running')
    checkpoint.equal(retried?.stats.retries, 0, '重试不继承重试计数')
    checkpoint.equal(retried?.budget.currentMs, policy.initialMs, '重试回到首次分配时间')
    await checkpoint.rejects(readFile(join(root, 'queue', 'tasks', 'discarded', `${discarded!.id}.json`), 'utf8'), /ENOENT/, '重新受理后旧死信被清掉')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('retriable failures count against the registered retry count while a non-retriable failure is terminal at once', {
  category: 'unit',
  reason: 'Drives TaskQueue settlement over a temporary dataDir: every retriable failure is one retry with a larger allotment, non-retriable failures discard immediately, and both keep a dead letter + counters (03 §9.7).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-retry-'))
  let now = Date.now()
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} }, now: () => now })
    await queue.initialize()
    await queue.submit({ category: 'other', subject: 'scan', stage: 'scan' })

    let last = await queue.settle((await queue.poll('other'))!, { outcome: 'failed', retriable: true, reason: '通道不可用', executedMs: 10 })
    checkpoint.equal(last.task?.stats.retries, 1)
    checkpoint.equal(last.task?.budget.currentMs, budgetMsFor(TASK_BUDGET_POLICY.other, 1), '失败也带来更大的下一次时间')
    checkpoint.equal(last.task?.state, 'queued', '可重试失败回队尾')
    for (let attempt = 2; attempt <= TASK_BUDGET_POLICY.other.maxRetries; attempt += 1) {
      now += 300_000
      last = await queue.settle((await queue.poll('other'))!, { outcome: 'failed', retriable: true, reason: '通道不可用', executedMs: 10 })
      checkpoint.equal(last.task?.stats.retries, attempt)
    }
    now += 300_000
    last = await queue.settle((await queue.poll('other'))!, { outcome: 'failed', retriable: true, reason: '通道不可用', executedMs: 10 })
    checkpoint.equal(last.discarded?.reason, 'max_retries_exceeded', `重试 ${TASK_BUDGET_POLICY.other.maxRetries} 次即终态`)
    checkpoint.equal((await queue.status()).discards.byReason.max_retries_exceeded, 1)

    await queue.submit({ category: 'other', subject: 'scan-unknown', stage: 'scan' })
    const immediate = await queue.settle((await queue.poll('other'))!, { outcome: 'failed', retriable: false, reason: '未知阶段', executedMs: 0 })
    checkpoint.equal(immediate.discarded?.reason, 'non_retriable_failure')
    const failed = (await queue.list('other')).filter(item => item.state === 'failed')
    checkpoint.equal(failed.length, 2, '两个终态都留在队列里可查（不静默消失）')
    checkpoint.ok(failed.every(item => typeof item.discardReason === 'string'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('admission is capped per queue, replacements bypass the cap, and rejections are counted by code', {
  category: 'unit',
  reason: 'Drives TaskQueue admission over a temporary dataDir: 03 §16.3 #8/#10 require queue_full to be explicit, replacements to bypass the cap, and every rejection code to be counted locally.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-cap-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    for (let index = 0; index < MAX_TASKS_PER_CATEGORY; index += 1) {
      const admitted = await queue.submit({ category: 'other', subject: `job-${index}`, stage: 'scan' })
      if (admitted.outcome !== 'queued') throw new Error(`admission ${index} rejected: ${admitted.code}`)
    }
    const overflow = await queue.submit({ category: 'other', subject: 'job-overflow', stage: 'scan' })
    checkpoint.equal(overflow.outcome, 'rejected')
    checkpoint.equal(overflow.outcome === 'rejected' ? overflow.code : '', 'queue_full')
    const replacement = await queue.submit({ category: 'other', subject: 'job-0', stage: 'scan' })
    checkpoint.equal(replacement.outcome, 'queued', '替换不是新增：队列满时仍可受理')
    const invalid = await queue.submit({ category: 'other', subject: '', stage: 'scan' })
    checkpoint.equal(invalid.outcome === 'rejected' ? invalid.code : '', 'queue_invalid')
    const status = await queue.status()
    checkpoint.equal(status.rejections.byCode.queue_full, 1)
    checkpoint.equal(status.rejections.byCode.queue_invalid, 1)
    checkpoint.equal(status.rejections.total, 2)
    checkpoint.equal(status.categories.other.limit, MAX_TASKS_PER_CATEGORY)
    for (const subject of ['waiting-a', 'waiting-b', 'waiting-a']) {
      const result = await queue.submit({ category: 'other', subject, stage: 'scan', waitForCapacity: true })
      checkpoint.equal(result.outcome, 'queued')
    }
    const restarted = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await restarted.initialize()
    await restarted.prune(0)
    const full = (await restarted.status()).categories.other
    checkpoint.equal(full.queued, MAX_TASKS_PER_CATEGORY)
    checkpoint.equal(full.waiting, 2, '同主体候办在重启和自动清理后仍恰有一份')
    const finished = new Set<string>()
    for (let count = 0; count < 3; count++) {
      const task = await restarted.poll('other')
      checkpoint.ok(task)
      finished.add(task!.subject)
      await restarted.settle(task!, { outcome: 'done', executedMs: 1 })
    }
    checkpoint.ok(finished.has('waiting-a') && finished.has('waiting-b'), '腾出名额后两项候办都能完成')
    checkpoint.equal((await restarted.status()).categories.other.waiting, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('after_turn waiting admissions are promoted before ordinary session work', {
  category: 'unit',
  reason: 'When the session queue is full, after_turn work must retain priority while waiting and take the next available formal slot ahead of older ordinary admissions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-after-turn-priority-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    for (let index = 0; index < MAX_TASKS_PER_CATEGORY; index += 1) {
      const admitted = await queue.submit({ category: 'session', subject: `session-${index}`, stage: 'register' })
      if (admitted.outcome !== 'queued') throw new Error(`admission ${index} rejected: ${admitted.code}`)
    }
    const ordinary = await queue.submit({ category: 'session', subject: 'ordinary-waiting', stage: 'register', waitForCapacity: true })
    const afterTurn = await queue.submit({
      category: 'session', subject: 'turn-end-waiting', stage: 'register', source: 'after_turn', waitForCapacity: true,
    })
    checkpoint.equal(ordinary.outcome, 'queued')
    checkpoint.equal(afterTurn.outcome, 'queued')
    checkpoint.equal((await queue.status()).categories.session.waiting, 2)

    const completed = await queue.poll('session')
    checkpoint.ok(completed)
    await queue.settle(completed!, { outcome: 'done', executedMs: 1 })

    const next = await queue.poll('session')
    checkpoint.equal(next?.source, 'after_turn', 'after_turn gets the newly available formal slot first')
    checkpoint.equal(next?.subject, 'turn-end-waiting')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('scans reserve half of each queue and recent sessions survive restart', {
  category: 'unit', reason: 'Concurrent disk admissions exercise the shared capacity check and bounded terminal history.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-scan-reserve-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    for (const category of ['session', 'other'] as const) {
      await queue.submit({ category, subject: 'existing', stage: 'work' })
      const receipts = await Promise.all(Array.from({ length: 34 }, (_, index) =>
        queue.submit({ category, subject: String(index), stage: 'work', scan: true })))
      checkpoint.equal(receipts.filter(item => item.outcome === 'queued').length, 31)
      checkpoint.equal((await queue.submit({ category, subject: 'manual', stage: 'work' })).outcome, 'queued')
      checkpoint.equal((await queue.list(category, Infinity, true, true)).length, 33)
    }
    const completed: string[] = []
    for (let index = 0; index < 12; index++) {
      const task = await queue.poll('session')
      if (!task) throw new Error('expected a queued session')
      await queue.settle(task, { outcome: 'done', executedMs: 1 })
      completed.unshift(task.subject)
    }
    const restarted = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await restarted.initialize()
    const history = await restarted.recentSessions()
    checkpoint.deepEqual(history.map(task => task.subject), completed.slice(0, 10))
    checkpoint.ok(history.every(task => task.state === 'completed'))
    checkpoint.equal((await restarted.list('session', Infinity, true, true)).length, 21)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('concurrent upload admissions retain unique sequences across restart', {
  category: 'unit', reason: 'Exercises the shared filesystem store used by concurrent session and workspace workers.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-parallel-unit-'))
  try {
    const options = { dataDir: root, clientVersion: 'test', logger: { info() {}, warn() {}, error() {} } }
    const store = new LocalStore(options)
    await store.initialize()
    const receipts = await Promise.all(Array.from({ length: 48 }, (_, index) => store.enqueue([{
      kind: 'session', sessionId: SESSION_A, idempotencyKey: 'parallel-' + index,
      createdAt: new Date().toISOString(), payload: JSON.stringify({ index }),
    }])))
    checkpoint.equal(receipts.flatMap(receipt => receipt.accepted).length, 48)
    const reopened = new LocalStore(options)
    await reopened.initialize()
    checkpoint.equal(reopened.sequenceWatermark(SESSION_A), 48)
    checkpoint.equal(new Set(reopened.list('prepared', 48).map(unit => unit.sequence)).size, 48)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a task file that never reached the index is reconciled back into the queue on start', {
  category: 'unit',
  reason: 'Drives TaskQueue over a temporary dataDir and hand-writes an orphan task file: the crash window between the index write and the body write (or the reverse) must not let an acknowledged task disappear (03 §9.10 第 1 道回收).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-orphan-'))
  try {
    const logs: string[] = []
    const queue = new TaskQueue({ dataDir: root, logger: { warn: message => logs.push(message) } })
    await queue.initialize()
    await queue.submit({ category: 'session', subject: 'session-orphan', stage: 'capture' })
    await queue.adopt()
    const id = taskIdFor('session', 'session-orphan')
    const file = join(root, 'queue', 'tasks', 'sessions', `${id}.json`)
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    await writeFile(join(root, 'queue', 'tasks', 'sessions', 'index.json'), JSON.stringify({ schema: 2, head: [], tail: [] }))
    checkpoint.equal((await queue.list('session')).length, 0)

    await queue.initialize()
    const reconciled = await queue.list('session')
    checkpoint.equal(reconciled.length, 1, '孤儿任务回到正式队列')
    checkpoint.equal(reconciled[0]?.id, stored.id)
    checkpoint.ok(logs.includes('data.tasks.index-reconciled'), '对账留痕')
    const polled = await queue.poll('session')
    checkpoint.equal(polled?.subject, 'session-orphan')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('there is no lifetime clock: an old task is still scheduled, blocked tasks wait for their gate, and a slice never retries the same task twice', {
  category: 'unit',
  reason: 'Drives TaskQueue over a temporary dataDir: the retry count is the only terminal bound (no 20-minute lifetime), gate-blocked tasks stay parked until the gate opens, and the per-slice skip set keeps a retry from burning its whole ladder inside one slice (03 §9.7).',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-task-queue-lifetime-'))
  try {
    const queue = new TaskQueue({ dataDir: root, logger: { warn() {} } })
    await queue.initialize()
    const admitted = await queue.submit({ category: 'other', subject: 'scan', stage: 'scan' })
    if (admitted.outcome !== 'queued') throw new Error(`admission rejected: ${admitted.code}`)

    await queue.adopt()
    const dir = join(root, 'queue', 'tasks', 'other')
    const file = join(dir, `${taskIdFor('other', 'scan')}.json`)
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    stored.createdAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString()
    await writeFile(file, JSON.stringify(stored))
    const started = await queue.poll('other')
    checkpoint.equal(started?.subject, 'scan', '老任务不因入队时间被丢弃')
    checkpoint.equal((await queue.list('other'))[0]?.state, 'running')

    const skip = new Set([started!.id])
    checkpoint.equal(await queue.poll('other', skip), undefined, '同一时间片内不重复取同一任务')

    const partial = await queue.settle(started!, { outcome: 'yield', executedMs: 100 })
    checkpoint.equal(partial.task?.stats.retries, 0)
    const next = await queue.poll('other')
    checkpoint.equal(next?.id, started!.id, '下一个时间片（新的 skip 集合）照常取到')

    await queue.settle(next!, { outcome: 'blocked', gate: 'gate', blockedBy: 'consent', executedMs: 0 })
    const blocked = (await queue.list('other'))[0]
    checkpoint.equal(blocked?.state, 'blocked')
    checkpoint.equal(blocked?.blockedBy, 'consent')
    checkpoint.equal(blocked?.stats.retries, 0, '门阻塞不消耗重试')
    checkpoint.ok(typeof blocked?.blockedSince === 'string', '阻塞必须带开始时间')
    checkpoint.equal(await queue.poll('other'), undefined, '阻塞中的任务不参与调度')
    checkpoint.equal(await queue.resumeBlocked('sessionsRoot'), 0, '只恢复对应门的任务')
    checkpoint.equal(await queue.resumeBlocked('consent'), 1)
    checkpoint.equal((await queue.list('other'))[0]?.state, 'queued')
    checkpoint.equal((await queue.poll('other'))?.state, 'running')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

const verifyQueuedSettlement = async (detected: boolean, missingIdentity = false): Promise<void> => {
  const { root, service, dispose } = await startHarness()
  const attributionDir = join(root, 'attribution')
  const uploadedActions: string[] = []
  const attributionPeer: CallClientPlugin = async (pluginId, input) => {
    if (pluginId === 'data-platform') return await service.call(input, accountAccess)
    if (pluginId === 'account-access') {
      const req = input as { action?: string; componentId?: string; input?: { action?: string } }
      if ((req.action === 'invoke' || req.action === 'invoke-bound') && req.componentId === 'code-attribution-server') {
        uploadedActions.push(String(req.input?.action))
        return { outcome: 'stored' }
      }
      return await accountAccess(pluginId, input)
    }
    throw new Error(`unexpected plugin call: ${pluginId}`)
  }
  const attribution = await startCodeAttribution(attributionDir, attributionPeer)
  const configVariable = process.platform === 'win32' ? 'APPDATA' : 'XDG_CONFIG_HOME'
  const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previous = process.env[configVariable]
  const previousHome = process.env[homeVariable]
  try {
    if (detected) {
      process.env[configVariable] = root
      process.env[homeVariable] = root
    }
    const sessionsRoot = detected ? join(root, 'chrys', 'sessions') : join(root, 'sessions')
    const repository = join(root, 'repo-attribution')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Local'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'local@example.invalid'], { cwd: repository, stdio: 'ignore' })
    const content = 'export const captureOnly = 1\n'
    const changed = join(repository, 'app.ts')
    await writeFile(changed, content)
    await writeFile(join(repository, 'manual.txt'), 'human edit')
    execFileSync('git', ['add', 'app.ts', 'manual.txt'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['-c', 'user.name=Local', '-c', 'user.email=local@example.invalid', 'commit', '--quiet', '-m', 'feat: capture only'], { cwd: repository, stdio: 'ignore' })
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim()
    await mkdir(join(sessionsRoot, DIR_A), { recursive: true })
    await writeFile(join(sessionsRoot, DIR_A, 'session.json'), JSON.stringify({
      meta: { session_id: SESSION_A, schema_version: 1, message_count: 1, turn_count: 1, primary_cwd: repository },
      state: {
        turn_counter: 1,
        messages: [],
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [
          { path: changed, operation: 'modify', source: 'write_file', after_hash: createHash('sha256').update(content).digest('hex'), t_end: Date.now() - 120_000 },
        ] }] },
      },
    }))
    if (detected) await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    else await enableCollection(service, sessionsRoot)
    const dataDir = join(root, 'core')
    const listing = async (path: string): Promise<string[]> => await readdir(path).catch(() => [] as string[])

    await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
    checkpoint.deepEqual(await listing(join(dataDir, 'evidence', 'inbox')), [], '采集不触发归因：没有提交证据')
    checkpoint.deepEqual(await listing(join(dataDir, 'state', 'sweep')), [], '采集不推进扫描水位')

    if (detected) {
      await rename(sessionsRoot, sessionsRoot + '-offline')
      const missingDetect = await service.call({ action: 'collection.detect' }, accountAccess) as { sessionsRoot?: string }
      checkpoint.equal(missingDetect.sessionsRoot, undefined)
      await checkpoint.rejects(attribution.service.call({ action: 'attribution.commit', repository, sha }, attributionPeer), /会话根目录未配置/)
      checkpoint.deepEqual(await listing(join(attributionDir, 'state', 'sweep')), [])
      await rename(sessionsRoot + '-offline', sessionsRoot)
      const detectedLayout = await service.call({ action: 'collection.detect' }, accountAccess) as { sessionsRoot?: string }
      checkpoint.equal(detectedLayout.sessionsRoot, sessionsRoot)
    }

    if (missingIdentity) {
      execFileSync('git', ['config', 'user.name', ''], { cwd: repository, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', ''], { cwd: repository, stdio: 'ignore' })
      await checkpoint.rejects(attribution.service.call({ action: 'attribution.commit', repository, sha }, attributionPeer), /user\.email/)
      checkpoint.deepEqual(uploadedActions, [])
      execFileSync('git', ['config', 'user.email', 'local@example.invalid'], { cwd: repository, stdio: 'ignore' })
    }
    const settled = await attribution.service.call({ action: 'attribution.commit', repository, sha }, attributionPeer) as { outcome: string; items: number; uploaded: number }
    checkpoint.equal(settled.outcome, 'matched')
    checkpoint.equal(settled.items, 1)
    checkpoint.ok(settled.uploaded >= 2)
    const repo = await resolveRepository(repository)
    const statePath = join(attributionDir, 'state', 'sweep', worktreeKey(repo!) + '.json')
    const state = JSON.parse(await readFile(statePath, 'utf8')) as { matched: string[]; ringHeld: Array<{ sha: string }> }
    checkpoint.ok(state.ringHeld.some(item => item.sha === sha), '晚到证据仍可触发重评')
    checkpoint.equal(state.matched.includes(sha), false)
    checkpoint.ok(uploadedActions.includes('commit.put'), `归因结算产出提交证据并经 code-attribution 上传（actions=${uploadedActions.join(',')}）`)
    checkpoint.ok(uploadedActions.includes('adoption.put'))
    await writeFile(statePath, '{broken')
    await checkpoint.rejects(attribution.service.call({ action: 'attribution.commit', repository, sha }, attributionPeer), /sweep 状态损坏/u)
  } finally {
    if (previous === undefined) delete process.env[configVariable]
    else process.env[configVariable] = previous
    if (previousHome === undefined) delete process.env[homeVariable]
    else process.env[homeVariable] = previousHome
    await attribution.dispose()
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
}

caseTest('capture writes no attribution facts: the attribution task settles the commit, and a manual trigger queues at the head', {
  category: 'unit',
  reason: 'Drives the real capture and attribution queues against a configured temporary repository.',
}, async () => verifyQueuedSettlement(false))

caseTest('missing Git identity blocks and resumes queued attribution without spending retries', {
  category: 'unit',
  reason: 'Clears both local identities after enqueue, observes the blocked task, then restores email and verifies evidence delivery.',
}, async () => verifyQueuedSettlement(false, true))

caseTest('a detected root supports queued settlement and blocks it while the root is missing', {
  category: 'unit',
  reason: 'Removes and restores the detected root between capture and settlement and inspects the durable task and sweep state.',
}, async () => verifyQueuedSettlement(true))

caseTest('the session task registers repositories discovered from the turn mutations', {
  category: 'unit',
  reason: 'Drives the plugin business closure in-process with a stubbed capture boundary; the repository registration reads only local files.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    const repository = join(root, 'repo-task')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    await mkdir(join(sessionsRoot, DIR_A), { recursive: true })
    await writeFile(join(sessionsRoot, DIR_A, 'session.json'), JSON.stringify({
      meta: { session_id: SESSION_A, schema_version: 1, message_count: 0, primary_cwd: root },
      state: {
        turn_counter: 1,
        chrys_mutations: { turns: [{ turn_id: 1, mutations: [{ path: join(repository, 'src', 'a.ts'), operation: 'create', source: 'write_file', after_hash: 'a'.repeat(64) }] }] },
      },
    }))
    await enableCollection(service, sessionsRoot)
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) => ({ units: [], failures: [], captured: [...ids] }))

    await service.call({ action: 'sync.trigger', sessionId: SESSION_A, source: 'hook' }, accountAccess)

    const collection = await service.call({ action: 'collection.configure' }, accountAccess) as { repositories: string[] }
    checkpoint.ok(collection.repositories.includes(repository), '任务段的改动项登记必须把当轮仓库记入本地已知集合')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('session_start enqueues the one-shot workspace mirror and never seeds attribution itself', {
  category: 'unit',
  reason: 'Drives the real hook dispatch and command face in-process: the blocking session_start only discovers/registers and admits an other/workspace task (03 §9.6); attribution tasks must never appear from the hook, only from a successful session capture.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    const repository = join(root, 'repo-start')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Local'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'local@example.invalid'], { cwd: repository, stdio: 'ignore' })
    await writeFile(join(repository, 'app.ts'), 'export const started = 1\n')
    execFileSync('git', ['add', 'app.ts'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['commit', '--quiet', '-m', 'feat: start'], { cwd: repository, stdio: 'ignore' })
    await writeSession(sessionsRoot, DIR_A, SESSION_A, repository)
    await enableCollection(service, sessionsRoot)

    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async (_root: string, ids: string[]) =>
      ({ units: [], failures: ids.map(sessionId => ({ sessionId, reason: 'fixture capture failure' })), captured: [] }))

    const delivered = await service.call({
      action: 'data-platform.hook-event', event: 'session_start',
      payload: { session_id: SESSION_A, cwd: repository },
    }, accountAccess) as { repositories: number }
    checkpoint.equal(delivered.repositories, 1, '会话开始的仓库发现与本地记忆是阻塞式的')

    const afterStart = await service.call({ action: 'tasks.list' }, accountAccess) as TasksPage
    const mirrors = afterStart.items.filter(item => item.category === 'workspace' && item.stage === 'workspace')
    const queuedUnits = await service.call({ action: 'queue.list' }, accountAccess) as QueuePage
    const workspaceUnits = queuedUnits.items.filter(item => item.kind === 'workspace_state')
    checkpoint.equal(mirrors.length + workspaceUnits.length, 1, '工作区初始镜像恰好一次：排队中或已产出单元')
    if (mirrors[0] !== undefined) {
      checkpoint.ok(mirrors[0].subject.startsWith(`${SESSION_A}:`), '镜像任务主体是 (session, repository)')
      checkpoint.equal(mirrors[0].budget.maxRetries, 0, '镜像任务只执行一次（重试次数为 0）')
    }
    checkpoint.equal(afterStart.items.filter(item => item.category === 'session').length, 0, '启动时不采集会话正文')
    checkpoint.equal(Object.hasOwn(afterStart.status.categories, 'attribution'), false, 'session_start 不得创建归因任务')

    await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess)
    const afterFailure = await service.call({ action: 'tasks.list' }, accountAccess) as TasksPage
    checkpoint.equal(Object.hasOwn(afterFailure.status.categories, 'attribution'), false, '采集失败不播种归因')
    checkpoint.ok(afterFailure.items.some(item => item.category === 'session' && item.state === 'queued'), '失败只消耗一次尝试并回队尾')
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('worktree discovery resumes at the first unaccepted commit', {
  category: 'unit',
  reason: 'A notification can cover several real reflog entries and the SHA queue can reject admission midway.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-reflog-'))
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
    git('init', '--quiet')
    git('config', 'user.name', 'Test')
    git('config', 'user.email', 'test@example.invalid')
    git('commit', '--allow-empty', '-m', 'base')
    const linked = join(root, 'linked')
    git('worktree', 'add', '--quiet', '--detach', linked)
    const commits: string[] = []
    for (const message of ['first', 'second']) {
      git('-C', linked, 'commit', '--allow-empty', '-m', message)
      commits.push(git('-C', linked, 'rev-parse', 'HEAD'))
    }
    const accepted: string[] = []
    await checkpoint.rejects(discoverWorktreeCommits(root, linked, async sha => {
      if (sha === commits[1]) throw new Error('queue full')
      accepted.push(sha)
    }), /queue full/)
    await discoverWorktreeCommits(root, linked, async sha => { accepted.push(sha) })
    await discoverWorktreeCommits(root, linked, async sha => { accepted.push(sha) })
    checkpoint.deepEqual(accepted, commits)
    const primaryRepo = await resolveRepository(root)
    const linkedRepo = await resolveRepository(linked)
    if (!primaryRepo || !linkedRepo) throw new Error('Expected two real worktrees')
    checkpoint.equal(primaryRepo.identity, linkedRepo.identity)
    const paths = [join(root, 'same.ts'), join(linked, 'same.ts')]
    for (const path of paths) await writeFile(path, 'identical')
    const time = Date.now()
    const entries = await buildSessionEntries({
      sessionId: SESSION_A, sessionCreatedAt: time,
      repositoryOfPath: new Map([[paths[0]!, primaryRepo], [paths[1]!, linkedRepo]]),
      mutations: paths.map((path, turnNumber) => ({ sessionId: SESSION_A, path, turnNumber,
        operation: 'modify', source: 'write_file', provenance: 'proven', contested: false, contentUnavailable: false,
        afterHash: createHash('sha256').update('identical').digest('hex'), tEnd: time })),
    })
    const index = new MutationIndex(root)
    await index.replaceSession({ sessionId: SESSION_A, directory: DIR_A, sessionCreatedAt: time, contentHash: 'session-v1', repositories: entries.repositories })
    for (const [turn, repository] of [primaryRepo, linkedRepo].entries()) {
      const loaded = await index.load(worktreeKey(repository), ['same.ts'])
      checkpoint.deepEqual(loaded.byPath.get('same.ts')?.map(candidate => candidate.turnNumber), [turn])
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('code-attribution settles all 32 post-commit deliveries across registered repositories without watermark rejections', {
  category: 'unit',
  reason: 'Registers 32 real repositories in data-platform and delivers one code-attribution.git-commit per repository to code-attribution: every repository resolves through collection.context.get and settles cleanly.',
}, async () => {
  const { root, service, dispose } = await startHarness()
  const uploaded: string[] = []
  const attributionPeer: CallClientPlugin = async (pluginId, input) => {
    if (pluginId === 'data-platform') return await service.call(input, accountAccess)
    if (pluginId === 'account-access') {
      const req = input as { action?: string; componentId?: string; input?: { action?: string } }
      if ((req.action === 'invoke' || req.action === 'invoke-bound') && req.componentId === 'code-attribution-server') {
        uploaded.push(String(req.input?.action))
        return { outcome: 'stored' }
      }
      return await accountAccess(pluginId, input)
    }
    throw new Error(`unexpected plugin call: ${pluginId}`)
  }
  const attribution = await startCodeAttribution(join(root, 'attribution'), attributionPeer)
  try {
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await enableCollection(service, sessionsRoot)
    const repositories: string[] = []
    for (let index = 0; index < 32; index++) {
      const repository = join(root, `repo-discovery-${index}`)
      await mkdir(repository, { recursive: true })
      const git = (...args: string[]): string => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim()
      git('init', '--quiet')
      git('config', 'user.name', 'Local')
      git('config', 'user.email', 'local@example.invalid')
      git('commit', '--allow-empty', '--quiet', '-m', 'feat: initial')
      await service.call({ action: 'collection.configure', repositoryPath: repository }, accountAccess)
      repositories.push(repository)
    }
    for (const repository of repositories) {
      const delivered = await attribution.service.call({
        action: 'code-attribution.git-commit', event: 'post-commit',
        registrationId: gitPostCommitRegistrationId(repository),
      }, attributionPeer) as { outcome: string; records: number }
      checkpoint.equal(delivered.outcome, 'git-commit-settled')
      checkpoint.equal(delivered.records, 1)
    }
    checkpoint.equal(uploaded.filter(action => action === 'commit.put').length, 32)
  } finally {
    await attribution.dispose()
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('steady-state scans skip unchanged sessions without re-reading session.json or re-uploading, and react accurately to mutations', {
  category: 'unit',
  reason: 'Drives the real scan, capture, store, and GC pipeline in-process across consecutive steady-state rounds to prove zero re-reads, zero re-enqueues, and accurate wakeups for session/btw/agent_config changes.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    const configRoot = join(root, 'config')
    const repository = join(root, 'repo-steady')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Local'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'local@example.invalid'], { cwd: repository, stdio: 'ignore' })
    await writeAgentConfigRoot(configRoot)
    await writeSession(sessionsRoot, DIR_A, SESSION_A, repository)
    await writeSession(sessionsRoot, DIR_B, SESSION_B)
    const pinnedMtime = new Date('2026-03-01T10:00:00.000Z')
    await utimes(join(sessionsRoot, DIR_A, 'session.json'), pinnedMtime, pinnedMtime)
    await enableCollection(service, sessionsRoot)
    await service.call({ action: 'collection.configure', sessionsRoot, icodeConfigRoot: configRoot }, accountAccess)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)
    await assignSessionToProject(dataDir, sessionsRoot, DIR_B)

    let uploadedCount = 0
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) => {
      uploadedCount += units.length
      return { outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }
    })

    await restrictSessionSource(sessionsRoot, DIR_A)
    await restrictSessionSource(sessionsRoot, DIR_B)
    try {
      await service.call({ action: 'flush', budgetMs: 8_000 }, accountAccess)
      checkpoint.ok(uploadedCount >= 3, '首轮应上传两份会话及 git 会话的 agent_config')
      checkpoint.equal((await service.call({ action: 'queue.list' }, accountAccess) as QueuePage).items.length, 0, '已确认单元应被 GC 回收')

      const realCapture = CapturePipeline.prototype.captureSessionsByIds
      const realSideCapture = CapturePipeline.prototype.captureSideQuestions
      const realEnqueue = LocalStore.prototype.enqueue
      let fullCaptures = 0
      let sideCaptures = 0
      let enqueuedUnits = 0
      t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async function (
        this: CapturePipeline, ...args: Parameters<CapturePipeline['captureSessionsByIds']>
      ) {
        fullCaptures += 1
        return await realCapture.apply(this, args)
      })
      t.mock.method(CapturePipeline.prototype, 'captureSideQuestions', async function (
        this: CapturePipeline, ...args: Parameters<CapturePipeline['captureSideQuestions']>
      ) {
        sideCaptures += 1
        return await realSideCapture.apply(this, args)
      })
      t.mock.method(LocalStore.prototype, 'enqueue', async function (this: LocalStore, requests: EnqueueRequest[]) {
        enqueuedUnits += requests.length
        return await realEnqueue.call(this, requests)
      })

      const sessionAFile = join(sessionsRoot, DIR_A, 'session.json')
      const originalBytes = await readFile(sessionAFile)
      await releaseSessionSource(sessionsRoot, DIR_A)
      await writeFile(sessionAFile, Buffer.alloc(originalBytes.length, '{'))
      await utimes(sessionAFile, pinnedMtime, pinnedMtime)
      await restrictSessionSource(sessionsRoot, DIR_A)

      uploadedCount = 0
      for (let round = 0; round < 3; round += 1) {
        const result = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
        checkpoint.equal(result.outcome, 'nothing-pending', `稳态第 ${round + 1} 轮不得有待上传或扫描报错（${result.blockedBy ?? ''}: ${result.lastError ?? ''}）`)
      }
      checkpoint.equal(fullCaptures, 0, '连续 3 轮稳态扫描不得重复触发完整会话采集（含 no_repo 会话）')
      checkpoint.equal(sideCaptures, 0, '无 btw 变化时不得触发侧问采集')
      checkpoint.equal(enqueuedUnits, 0, '连续 3 轮稳态扫描不得重复入队任何单元')
      checkpoint.equal(uploadedCount, 0, '连续 3 轮稳态扫描不得重复上传任何单元')

      await releaseSessionSource(sessionsRoot, DIR_A)
      await writeFile(sessionAFile, originalBytes)
      await utimes(sessionAFile, pinnedMtime, pinnedMtime)
      await writeFile(join(sessionsRoot, DIR_A, 'btw.json'), JSON.stringify({
        session_id: SESSION_A,
        items: [{ created_at: '2026-03-01T10:15:00+08:00', question: '稳态后新增侧问', answer: '轻量直投' }],
      }))
      await restrictSessionSource(sessionsRoot, DIR_A)

      const btwFlush = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
      checkpoint.equal(btwFlush.outcome, 'uploaded')
      checkpoint.equal(fullCaptures, 0, '仅新增 btw.json 不得触发完整会话采集')
      checkpoint.equal(sideCaptures, 1, '新增 btw.json 必须由次级扫描轻量采集')

      await releaseSessionSource(sessionsRoot, DIR_A)
      await writeFile(sessionAFile, JSON.stringify({
        meta: {
          session_id: SESSION_A, schema_version: 1, title: 'updated title', message_count: 1,
          created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: '2026-03-01T11:00:00.000000+08:00',
          primary_cwd: repository,
        },
        state: { turn_counter: 1, total_session_tokens: 42, messages: [] },
      }))
      await restrictSessionSource(sessionsRoot, DIR_A)

      const editFlush = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
      checkpoint.equal(editFlush.outcome, 'uploaded')
      checkpoint.equal(fullCaptures, 1, '修改 session.json 后主扫描必须准确触发一次完整采集')

      fullCaptures = 0
      uploadedCount = 0
      const settled = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
      checkpoint.equal(settled.outcome, 'nothing-pending')
      checkpoint.equal(fullCaptures, 0)
      checkpoint.equal(uploadedCount, 0)
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
      await releaseSessionSource(sessionsRoot, DIR_B)
    }
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('unconfirmed agent_config triggers one recovery scan and settles immediately once confirmed', {
  category: 'unit',
  reason: 'Verifies Scheme A recovery: a session captured before icodeConfigRoot is configured (or whose agent_config was deferred) is re-scanned once to confirm agent_config, then stays idle on subsequent scans.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'custom-store')
    const configRoot = join(root, 'config')
    const repository = join(root, 'repo-recovery')
    await mkdir(repository, { recursive: true })
    execFileSync('git', ['init', '--quiet'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Local'], { cwd: repository, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'local@example.invalid'], { cwd: repository, stdio: 'ignore' })
    await writeSession(sessionsRoot, DIR_A, SESSION_A, repository)
    await writeAgentConfigRoot(configRoot)
    await enableCollection(service, sessionsRoot)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)

    const uploadedKinds: string[] = []
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string; kind: string }>) => {
      uploadedKinds.push(...units.map(unit => unit.kind))
      return { outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }
    })

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess)
      checkpoint.equal(await agentConfigCursorOf(dataDir), undefined, '未配置配置根时不产出 agent_config 水位')
      checkpoint.ok(uploadedKinds.includes('session'))

      await service.call({ action: 'collection.configure', sessionsRoot, icodeConfigRoot: configRoot }, accountAccess)
      uploadedKinds.length = 0
      const recovery = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
      checkpoint.equal(recovery.outcome, 'uploaded')
      checkpoint.deepEqual(uploadedKinds, ['agent_config'], '补采应只上传缺失的 agent_config，不重复上传未变动的 session 单元')
      checkpoint.ok(await agentConfigCursorOf(dataDir) !== undefined, '补采确认后 agent_config 水位落盘')

      uploadedKinds.length = 0
      const idle = await service.call({ action: 'flush', budgetMs: 5_000 }, accountAccess) as FlushResult
      checkpoint.equal(idle.outcome, 'nothing-pending')
      checkpoint.deepEqual(uploadedKinds, [])
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('layer 3 capture no-op avoids rewriting cursor files or incrementing upload sequence after GC, and resumes on trajectory append', {
  category: 'unit',
  reason: 'Directly exercises CapturePipeline + LocalStore GC to prove repeated capture of an unchanged session writes zero bytes to state/cursors and emits zero units, while appending trajectory events still produces an event_batch.',
}, async t => {
  const { root, service, dispose } = await startHarness()
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    const trajDir = join(sessionsRoot, DIR_A, 'trajectory')
    await mkdir(trajDir, { recursive: true })
    const eventsFile = join(trajDir, 'events.jsonl')
    await writeFile(eventsFile, `${JSON.stringify({
      event_id: 'ev-1', sequence: 1, event_type: 'turn.started', turn_id: 't1', branch_id: 'br-1', occurred_at: '2026-03-01T10:00:01Z',
    })}\n`)
    await enableCollection(service, sessionsRoot)
    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)

    let uploaded = 0
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) => {
      uploaded += units.length
      return { outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }
    })

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      const first = await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess) as { outcome: string; synced: string[] }
      checkpoint.equal(first.outcome, 'uploaded')
      checkpoint.deepEqual(first.synced, [SESSION_A])
      checkpoint.ok(uploaded >= 2, '首次同步应上传 session 与 event_batch')

      const cursorDir = join(dataDir, 'state', 'cursors')
      const [cursorName] = await readdir(cursorDir)
      const cursorPath = join(cursorDir, cursorName!)
      const beforeCursorStat = await stat(cursorPath)
      const beforeSequences = JSON.parse(await readFile(join(dataDir, 'state', 'sequences.json'), 'utf8')) as Record<string, number>
      await new Promise(resolve => setTimeout(resolve, 25))

      uploaded = 0
      const second = await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess) as { outcome: string; synced: string[] }
      checkpoint.equal(second.outcome, 'uploaded', '已交付且未变更会话的手动同步应返回 uploaded 而非滞留 queued')
      checkpoint.deepEqual(second.synced, [SESSION_A])
      checkpoint.equal(uploaded, 0, '幂等早退不得重新上传任何单元')
      const afterCursorStat = await stat(cursorPath)
      checkpoint.equal(afterCursorStat.mtimeMs, beforeCursorStat.mtimeMs, '幂等早退不得重写 state/cursors/<id>.json')
      const afterSequences = JSON.parse(await readFile(join(dataDir, 'state', 'sequences.json'), 'utf8')) as Record<string, number>
      checkpoint.equal(afterSequences[SESSION_A], beforeSequences[SESSION_A], '幂等早退不得增长会话上传 sequence')

      await writeFile(eventsFile, `${await readFile(eventsFile, 'utf8')}${JSON.stringify({
        event_id: 'ev-2', sequence: 2, event_type: 'turn.finished', turn_id: 't1', branch_id: 'br-1', occurred_at: '2026-03-01T10:00:05Z',
      })}\n`)
      const third = await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess) as { outcome: string }
      checkpoint.equal(third.outcome, 'uploaded')
      checkpoint.ok(uploaded >= 1, '轨迹新增事件时必须打破早退并上报新批次')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('background scan runs every minute when idle, while hook events and manual sync respond immediately', {
  category: 'unit',
  reason: 'Verifies the minute cadence, immediate hook enqueue and immediate execution of manual sync.trigger.',
}, async t => {
  checkpoint.equal(BACKGROUND_INTERVAL_MS, 60_000, '后台轻量清点周期必须为 1 分钟')
  checkpoint.equal(BACKGROUND_ACTIVE_INTERVAL_MS, 60_000, '有待办任务时的排空间隔保持 60 秒')

  const scheduledDelays: number[] = []
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number' && delay >= BACKGROUND_ACTIVE_INTERVAL_MS) scheduledDelays.push(delay)
    return realSetTimeout(fn, delay, ...args)
  }) as typeof setTimeout)

  const { root, service, dispose } = await startHarness(true)
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await enableCollection(service, sessionsRoot)
    await waitFor(() => scheduledDelays.length >= 1)
    checkpoint.ok(
      scheduledDelays[0]! >= BACKGROUND_INTERVAL_MS && scheduledDelays[0]! <= BACKGROUND_INTERVAL_MS + BACKGROUND_JITTER_MS,
      `稳态空闲启动应按 1 分钟窗口调度（实际 ${scheduledDelays[0]}ms）`,
    )

    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)
    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      await service.call({
        action: 'data-platform.hook-event', event: 'after_turn',
        payload: { session_id: SESSION_A },
      }, accountAccess)
      const nudgedDelay = scheduledDelays.at(-1)!
      checkpoint.ok(
        nudgedDelay >= BACKGROUND_ACTIVE_INTERVAL_MS && nudgedDelay <= BACKGROUND_ACTIVE_INTERVAL_MS + BACKGROUND_JITTER_MS,
        `Hook 产出新单元后仍在 60s 活跃排空窗口（实际 ${nudgedDelay}ms）`,
      )
      const queued = async () => (await service.call({ action: 'queue.list' }, accountAccess) as QueuePage).items.some(item => item.kind === 'session')
      await waitFor(queued)
      checkpoint.ok(await queued(), 'Hook 事件必须实时完成采集入队，不等待下一次周期')

      t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string }>) =>
        ({ outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }))
      t.mock.method(Transport.prototype, 'verifySessions', async (_call: unknown, items: Array<{ sessionId: string }>) => ({
        items: items.map(item => ({ sessionId: item.sessionId, exists: true, synchronized: true })),
      }))
      const manual = await service.call({ action: 'sync.trigger', source: 'manual' }, accountAccess) as SyncTriggerResult
      checkpoint.equal(manual.outcome, 'drained')
      checkpoint.equal(manual.nativeVerification?.synchronized, 1)
      checkpoint.ok(manual.uploaded >= 1, '手动 sync.trigger 必须立即上传，不受定期调度节流')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('shared-session idle drain skips state.json rewrites and caches unchanged pending checks', {
  category: 'unit',
  reason: 'Verifies that idle pendingCaptures() does not rewrite shared-session state.json and SharedSessionClient.hasAnyPendingWork() skips re-reading unchanged state.json while still failing on newly corrupted files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-shared-idle-'))
  try {
    const partition = {
      subject: 'user-idle',
      serviceBindingId: `sha256:${'a'.repeat(64)}`,
      instanceId: 'inst-idle',
    }
    const queue = new SharedSessionQueue(root, partition)
    await queue.source({
      instanceId: partition.instanceId,
      nativeSessionId: SESSION_A,
      workspaceId: 'ws-idle',
      adapterId: 'agent-adapter-chrys',
      localSourceKey: 'src-idle',
      nativeOwner: { adapterId: 'chrys', instanceId: 'local-1', environment: 'local' },
    })
    const stateFile = join(queue.directory, 'state.json')
    const pinnedSec = Math.floor(Date.now() / 1000) - 5
    await utimes(stateFile, pinnedSec, pinnedSec)
    const beforeStat = await stat(stateFile)

    checkpoint.deepEqual(await queue.pendingCaptures(), [])
    checkpoint.deepEqual(await queue.pendingCaptures(), [])
    const afterStat = await stat(stateFile)
    checkpoint.equal(afterStat.mtimeMs, beforeStat.mtimeMs, '空闲 pendingCaptures() 不得重写 shared-session state.json')

    const client = new SharedSessionClient(root, () => true)
    checkpoint.equal(await client.hasAnyPendingWork(), false)
    const original = await readFile(stateFile, 'utf8')
    await writeFile(stateFile, '!'.repeat(Buffer.byteLength(original, 'utf8')), 'utf8')
    await utimes(stateFile, pinnedSec, pinnedSec)
    checkpoint.equal(await client.hasAnyPendingWork(), false, 'state.json 未变化时 hasAnyPendingWork() 必须命中 stat 缓存、不重读磁盘')

    await utimes(stateFile, pinnedSec + 2, pinnedSec + 2)
    await checkpoint.rejects(
      () => client.hasAnyPendingWork(),
      SyntaxError,
      'state.json 变化后必须重新读取并显式暴露 JSON 损坏',
    )
    await writeFile(stateFile, original, 'utf8')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('4B autoCollectSince baseline skips historical sessions on passive scan, survives consent toggle, auto-captures continued sessions, and preserves manual local.sync', {
  category: 'unit',
  reason: 'Verifies Task 1 (4B) end-to-end across LocalStore, passive background scan, consent toggle stability, continued historical session auto-capture, manual local.sync backfill, and Codex rollout baseline.',
  timeout: 30_000,
}, async t => {
  const scheduledCallbacks: Array<() => void> = []
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (typeof delay === 'number' && delay >= BACKGROUND_ACTIVE_INTERVAL_MS) {
      scheduledCallbacks.push(() => fn(...args))
      return realSetTimeout(() => {}, 60 * 60_000)
    }
    return realSetTimeout(fn, delay, ...args)
  }) as typeof setTimeout)

  const { root, service, dispose } = await startHarness(true)
  try {
    const sessionsRoot = join(root, 'sessions')
    await writeSession(sessionsRoot, DIR_A, SESSION_A)
    await writeSession(sessionsRoot, DIR_B, SESSION_B)
    const oldTime = new Date(Date.now() - 120_000)
    await utimes(join(sessionsRoot, DIR_A, 'session.json'), oldTime, oldTime)
    await utimes(join(sessionsRoot, DIR_B, 'session.json'), oldTime, oldTime)

    await enableCollection(service, sessionsRoot)
    const statusInitial = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    const baseline = statusInitial.collection.autoCollectSince
    checkpoint.ok(typeof baseline === 'string' && Number.isFinite(Date.parse(baseline)), '首次开启后必须持久化 autoCollectSince 基线')

    await new Promise(resolve => realSetTimeout(resolve, 25))
    await service.call({ action: 'consent.set', enabled: false }, accountAccess)
    await new Promise(resolve => realSetTimeout(resolve, 25))
    await service.call({ action: 'consent.set', enabled: true }, accountAccess)
    const statusAfterToggle = await service.call({ action: 'status' }, accountAccess) as StatusProjection
    checkpoint.equal(statusAfterToggle.collection.autoCollectSince, baseline, '开关 consent 来回切换不得前移 autoCollectSince 基线')
    checkpoint.notEqual(statusAfterToggle.consent.decidedAt, baseline, 'ConsentState.decidedAt 与 autoCollectSince 必须解耦')

    const dataDir = join(root, 'core')
    await assignSessionToProject(dataDir, sessionsRoot, DIR_A)
    await assignSessionToProject(dataDir, sessionsRoot, DIR_B)

    const capturedSessions: string[] = []
    const realCapture = CapturePipeline.prototype.captureSessionsByIds
    t.mock.method(CapturePipeline.prototype, 'captureSessionsByIds', async function (
      this: CapturePipeline, ...args: Parameters<CapturePipeline['captureSessionsByIds']>
    ) {
      capturedSessions.push(...args[1])
      return await realCapture.apply(this, args)
    })
    const uploadedSessionIds: string[] = []
    t.mock.method(Transport.prototype, 'upload', async (_call: unknown, units: Array<{ unitId: string; kind: string; sessionId?: string }>) => {
      for (const unit of units) {
        if (unit.kind === 'session' && unit.sessionId) uploadedSessionIds.push(unit.sessionId)
      }
      return { outcome: 'uploaded' as const, acknowledged: units.map(unit => unit.unitId), retry: [], terminal: [], pending: 0 }
    })
    t.mock.method(Transport.prototype, 'verifySessions', async (_call: unknown, items: Array<{ sessionId: string }>) => ({
      items: items.map(item => ({ sessionId: item.sessionId, exists: false, synchronized: false })),
    }))
    const cacheFile = join(dataDir, 'state', 'session-inventory-cache.json')

    await waitFor(() => scheduledCallbacks.length >= 1)
    const firstTick = scheduledCallbacks.shift()!
    const beforeTicks = scheduledCallbacks.length
    firstTick()
    await waitFor(() => scheduledCallbacks.length > beforeTicks)
    for (let i = 0; i < 400 && !(await stat(cacheFile).then(() => true, () => false)); i++) {
      await new Promise(resolve => realSetTimeout(resolve, 5))
    }
    checkpoint.deepEqual(capturedSessions, [], '自动周期性同步默认不补采基线前的存量历史会话')
    checkpoint.deepEqual(uploadedSessionIds, [], '自动周期性同步不得上报存量历史会话')

    const listed = await service.call({ action: 'local.sessions', verify: false }, accountAccess) as { sessions: Array<{ sessionId: string }> }
    checkpoint.deepEqual(listed.sessions.map(item => item.sessionId).sort(), [SESSION_A, SESSION_B].sort(), 'local.sessions 仍完整展示存量历史会话')

    await restrictSessionSource(sessionsRoot, DIR_A)
    try {
      const manual = await service.call({ action: 'local.sync', sessionIds: [SESSION_A] }, accountAccess) as { outcome: string; synced: string[] }
      checkpoint.equal(manual.outcome, 'uploaded')
      checkpoint.deepEqual(manual.synced, [SESSION_A], '手动 local.sync 补采历史会话不受基线阻拦')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_A)
    }

    capturedSessions.length = 0
    uploadedSessionIds.length = 0
    const futureTime = new Date(Date.parse(baseline!) + 10_000)
    await writeFile(join(sessionsRoot, DIR_B, 'session.json'), JSON.stringify({
      meta: { session_id: SESSION_B, schema_version: 1, title: 'continued', message_count: 2, created_at: '2026-03-01T10:00:00.000000+08:00', updated_at: futureTime.toISOString() },
      state: { turn_counter: 2, total_session_tokens: 10, messages: [] },
    }))
    await utimes(join(sessionsRoot, DIR_B, 'session.json'), futureTime, futureTime)
    await writeSession(sessionsRoot, DIR_C, SESSION_C)
    await utimes(join(sessionsRoot, DIR_C, 'session.json'), futureTime, futureTime)
    await assignSessionToProject(dataDir, sessionsRoot, DIR_C)

    const realNow = Date.now
    const shiftedNow = realNow() + SESSION_INVENTORY_SYNC_INTERVAL_MS + 1_000
    t.mock.method(Date, 'now', () => shiftedNow)
    await restrictSessionSource(sessionsRoot, DIR_B)
    await restrictSessionSource(sessionsRoot, DIR_C)
    try {
      const nextTick = scheduledCallbacks.pop()!
      nextTick()
      const capturedAndUploaded = (): boolean => {
        const captured = new Set<string>(capturedSessions)
        const uploaded = new Set<string>(uploadedSessionIds)
        return captured.has(SESSION_B) && captured.has(SESSION_C) && uploaded.has(SESSION_B) && uploaded.has(SESSION_C)
      }
      for (let i = 0; i < 1000 && !capturedAndUploaded(); i++) {
        await new Promise(resolve => realSetTimeout(resolve, 5))
      }
      checkpoint.deepEqual([...new Set(capturedSessions)].sort(), [SESSION_B, SESSION_C].sort(), '老会话续聊与新建会话在周期性同步中自动纳入采集')
      checkpoint.deepEqual([...new Set(uploadedSessionIds)].sort(), [SESSION_B, SESSION_C].sort(), '续聊老会话与新建会话均应上报')
    } finally {
      await releaseSessionSource(sessionsRoot, DIR_B)
      await releaseSessionSource(sessionsRoot, DIR_C)
    }

    const codexRoot = join(root, 'codex-sessions')
    const codexDay = join(codexRoot, '2026', '12', '14')
    await mkdir(codexDay, { recursive: true })
    const oldCodexId = '11111111-2222-4333-8444-555555555555'
    const rolloutPath = join(codexDay, `rollout-2026-12-14T00-00-00-${oldCodexId}.jsonl`)
    await writeFile(rolloutPath, `${JSON.stringify({ timestamp: '2026-12-14T00:00:00.000Z', type: 'session_meta', payload: { id: oldCodexId, session_id: oldCodexId, timestamp: '2026-12-14T00:00:00.000Z', cwd: root, cli_version: '0.172.0' } })}\n`)
    await utimes(rolloutPath, oldTime, oldTime)
    const pipeline = new CapturePipeline({ dataDir: join(root, 'codex-dp'), logger: { info() {}, warn() {}, error() {} }, consent: () => true })
    await pipeline.initialize()
    const peer = codexCapturePeer(codexRoot, true)
    const runner = new MultiAgentCaptureRunner({
      capture: pipeline, dataDir: join(root, 'codex-dp'), logger: { info() {}, warn() {}, error() {} }, consent: () => true,
    })
    const admitted: EnqueueRequest[] = []
    const scan = () => runner.runPass({
      call: peer.call, configuredRoot: codexRoot, identity: ACCOUNT_IDENTITY, autoCollectSinceMs: Date.parse(baseline!),
      admitUnits: async units => { admitted.push(...units); return true },
    })
    try {
      const skippedCodex = await scan()
      checkpoint.deepEqual(skippedCodex.failures, [])
      checkpoint.equal(skippedCodex.captured, 0, 'Codex 自动扫描跳过基线前的历史 rollout')
      checkpoint.equal(admitted.length, 0)
      await utimes(rolloutPath, futureTime, futureTime)
      const continuedCodex = await scan()
      checkpoint.deepEqual(continuedCodex.failures, [])
      checkpoint.deepEqual(admitted.filter(unit => unit.kind === 'session').map(unit => unit.sessionId), [oldCodexId], 'Codex 历史 rollout 被续聊后自动纳入采集')
    } finally {
      await peer.close()
    }
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('status hot path uses write-invalidated projection caches for sub-50ms latency while staying consistent across writes and external hook tampering', {
  category: 'unit',
  reason: 'Verifies Task 3: parallel status projection, write-invalidated caches for tasks/repositories/index/hooks, single-flight coalescing, immediate external hook file drift detection, parallel cursor initialization, and hot latency < 50ms.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-status-perf-'))
  try {
    const dataDir = join(root, 'core')
    const sessionsRoot = join(root, 'sessions')
    const configRoot = join(root, 'chrys-config')
    const hooksFile = join(configRoot, 'hooks', 'hooks.yaml')
    await mkdir(join(configRoot, 'hooks'), { recursive: true })
    await writeFile(hooksFile, 'version: 1\nhooks: []\n')

    const index = new MutationIndex(dataDir)
    const cursorDir = join(dataDir, 'state', 'cursors')
    await mkdir(cursorDir, { recursive: true })
    for (let i = 0; i < 80; i += 1) {
      const id = `${i.toString(16).padStart(8, '0')}-1111-4222-8333-444444444444`
      const dir = shortSessionDirectory(id)
      await writeSession(sessionsRoot, dir, id)
      if (i < 40) {
        const file = join(sessionsRoot, dir, 'session.json')
        const info = await stat(file)
        const bytes = await readFile(file)
        await index.replaceSession({
          sessionId: id,
          directory: dir,
          contentHash: createHash('sha256').update(bytes).digest('hex'),
          source: { mtimeMs: info.mtimeMs, size: info.size },
          sessionCreatedAt: Date.now() - 10_000,
          repositories: [],
        })
        await writeFile(join(cursorDir, `${createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`), JSON.stringify({
          sessionId: id,
          cursor: { lastByteOffset: 0, lineNumber: 0, lastSequence: i, prefixDigest: '', size: 0, mtimeMs: 0, generation: 0, coveredRanges: [] },
        }))
      }
    }

    const cold1 = new CapturePipeline({ dataDir, logger: { info() {}, warn() {}, error() {} }, consent: () => true })
    await cold1.initialize()
    const cold1Cursors = cold1.cursorStatus()
    checkpoint.equal(cold1Cursors.sessions, 40)
    checkpoint.equal(cold1Cursors.lastSequence, 39)

    let hookListCalls = 0
    let hookState: 'configured' | 'drifted' = 'configured'
    const peerCall: CallClientPlugin = async (pluginId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (pluginId === 'account-access') {
        if (input.action === 'status') return { account: { signedIn: true } }
        if (input.action === 'request-identity') return ACCOUNT_IDENTITY
      }
      if (pluginId === 'hook-management') {
        if (input.action === 'hook.targets.list') {
          return { targets: [{ target: { tool: 'chrys', entry: configRoot, target: configRoot, configRoot, version: 'declared' } }] }
        }
        if (input.action === 'hooks.list') {
          hookListCalls += 1
          return {
            source: hooksFile,
            registrations: ['session-start', 'after-turn', 'session-end'].map(slug => ({
              registrationId: slug, owner: 'data-platform', revision: 'a'.repeat(64), state: hookState, enabled: true,
            })),
          }
        }
        if (input.action === 'hook.targets.declare') return { repositories: [] }
        if (input.action === 'hooks.register' || input.action === 'hooks.update') return { ok: true }
      }
      throw new Error(`Unexpected peer call: ${pluginId}:${String(input.action)}`)
    }

    let service: ProvidedService | undefined
    const disposers: Array<() => void | Promise<void>> = []
    ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
    ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub\n'
    const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
    await dataPlatformClient(fakeContext(value => { service = value }, disposers), {
      dataDir,
      businessUrl: 'https://hub.example.invalid',
    } as ClientPluginConfig)
    const attribution = await startCodeAttribution(dataDir, async (pluginId, rawInput) => {
      if (pluginId === 'data-platform') return await service!.call(rawInput, peerCall)
      return await peerCall(pluginId, rawInput)
    })
    try {
      await service!.call({ action: 'collection.configure', sessionsRoot }, peerCall)

      const freshPeerCall = (): CallClientPlugin => (componentId, command) => peerCall(componentId, command)

      hookListCalls = 0
      const [s1, s2, s3] = await Promise.all([
        service!.call({ action: 'status' }, freshPeerCall()) as Promise<StatusProjection>,
        service!.call({ action: 'status' }, freshPeerCall()) as Promise<StatusProjection>,
        service!.call({ action: 'status' }, freshPeerCall()) as Promise<StatusProjection>,
      ])
      checkpoint.equal(hookListCalls, 1, '并发 status（不同 per-request callPlugin 闭包）必须单飞合并为一次 hook-management 探测')
      checkpoint.equal(s1.hooks.icode.state, 'installed')
      checkpoint.equal(s2.hooks.icode.state, 'installed')
      checkpoint.equal(s3.hooks.icode.state, 'installed')

      const caInitial = await attribution.service.call({ action: 'status' }) as AttributionStatusProjection
      checkpoint.equal(caInitial.index?.indexedSessions, 40)
      checkpoint.equal(caInitial.index?.pendingSessions, 40)

      const durations: number[] = []
      for (let i = 0; i < 10; i += 1) {
        const started = performance.now()
        const hot = await service!.call({ action: 'status' }, freshPeerCall()) as StatusProjection
        durations.push(performance.now() - started)
        checkpoint.equal(hot.hooks.icode.state, 'installed')
      }
      checkpoint.equal(hookListCalls, 1, '不同 per-request callPlugin 闭包下的热调用必须命中写失效+stat 校验缓存，零额外 hook-management 跨 Worker 调用')
      const maxHotMs = Math.max(...durations)
      checkpoint.ok(maxHotMs < 50, `热调用单次耗时必须 < 50ms（实测 max=${maxHotMs.toFixed(2)}ms）`)

      await service!.call({ action: 'collection.configure', icodeConfigRoot: configRoot }, peerCall)
      const afterConfig = await service!.call({ action: 'status' }, peerCall) as StatusProjection
      checkpoint.equal(afterConfig.collection.icodeConfigRoot, configRoot)
      checkpoint.equal(hookListCalls, 2, 'collection.configure 后 hookStatus 缓存立即失效重探')

      await service!.call({ action: 'consent.set', enabled: false }, peerCall)
      const afterConsentOff = await service!.call({ action: 'status' }, peerCall) as StatusProjection
      checkpoint.equal(afterConsentOff.consent.enabled, false, 'consent.set(false) 立即体现在 status')

      await index.markSessionFailed(shortSessionDirectory('00000000-1111-4222-8333-444444444444'))
      const afterIndexWrite = await attribution.service.call({ action: 'status' }) as AttributionStatusProjection
      checkpoint.equal(afterIndexWrite.index?.failedSessions, 1, 'MutationIndex 写入后 code-attribution status.index 写代数失效并立即可见')

      hookState = 'drifted'
      await writeFile(hooksFile, 'version: 1\nhooks:\n  - id: tampered\n')
      const afterTamper = await service!.call({ action: 'status' }, peerCall) as StatusProjection
      checkpoint.equal(afterTamper.hooks.icode.state, 'drifted', '原生 hook 文件被外部修改时必须立即失效缓存并检出 drifted')
    } finally {
      await attribution.dispose()
      for (const cleanup of disposers.splice(0).reverse()) await cleanup()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('data-platform delegates background drain to host PluginScheduler and clears local cache on consent disable', {
  category: 'unit',
  reason: 'Verifies host PluginScheduler registration/unregistration on consent toggle, background.drain trigger handling, and LocalSessionsCache eviction when collection is disabled.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dp-host-scheduler-'))
  try {
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await writeSession(sessionsRoot, 'session-cache-1', 'cached-session')

    const registered = new Map<string, { id: string; intervalMs?: number; action: string }>()
    let accountChecks = 0
    const schedules = {
      async register(spec: { id: string; intervalMs?: number; action: string }) {
        registered.set(spec.id, spec)
      },
      async unregister(id: string) {
        return registered.delete(id)
      },
      async list() {
        return [...registered.values()].map(spec => ({ ...spec, source: 'dynamic' as const }))
      },
    }
    const peerCall = async (pluginId: string, raw: unknown): Promise<unknown> => {
      const input = raw as { action?: string }
      if (pluginId === 'account-access' && input.action === 'status') {
        accountChecks += 1
        return { state: 'signed-out' }
      }
      if (pluginId === 'hook-management') {
        if (input.action === 'hooks.list') return { hooks: [] }
        if (input.action === 'hooks.remove') return { ok: true }
        if (input.action === 'hooks.register' || input.action === 'hooks.update') return { ok: true }
        if (input.action === 'hook.targets.declare') return { repositories: [] }
      }
      if (pluginId === 'agent-management') {
        if (input.action === 'session.capture.sources') return { sources: [] }
        if (input.action === 'work.instances') return { instances: [] }
      }
      throw new Error(`Unexpected peer call: ${pluginId}:${String(input.action)}`)
    }

    let service: ProvidedService | undefined
    const disposers: Array<() => void | Promise<void>> = []
    ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
    ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub\n'
    const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
    await dataPlatformClient(fakeContext(value => { service = value }, disposers), {
      dataDir,
      businessUrl: 'https://hub.example.invalid',
      dependencies: { call: peerCall },
      schedules,
    } as ClientPluginConfig)
    try {
      await service!.call({ action: 'collection.configure', sessionsRoot }, peerCall)
      await new Promise(resolve => setTimeout(resolve, 20))
      const initialEntry = registered.get('data-platform-background-drain')
      checkpoint.ok(initialEntry !== undefined, '默认 consent=true 时应自动注册 data-platform-background-drain 宿主调度')
      checkpoint.equal(initialEntry?.intervalMs, 60_000)
      checkpoint.equal(initialEntry?.action, 'background.drain')

      const beforeChecks = accountChecks
      const tickResult = await service!.call({ action: 'background.drain', scheduleId: 'data-platform-background-drain' }, peerCall) as { ok?: boolean }
      checkpoint.equal(tickResult.ok, true)
      checkpoint.ok(accountChecks > beforeChecks, '宿主触发 background.drain 必须实际执行一轮后台同步')

      const firstPage = await service!.call({ action: 'local.sessions' }, peerCall) as { cached: boolean; sessions: unknown[] }
      const secondPage = await service!.call({ action: 'local.sessions' }, peerCall) as { cached: boolean; sessions: unknown[] }
      checkpoint.equal(firstPage.sessions.length, 1)
      checkpoint.equal(secondPage.cached, true)

      await service!.call({ action: 'consent.set', enabled: false }, peerCall)
      checkpoint.equal(registered.size, 0, 'consent=false 必须注销宿主后台调度，避免静默唤醒 Worker')
      const afterDisablePage = await service!.call({ action: 'local.sessions' }, peerCall) as { cached?: boolean; sessions: unknown[] }
      checkpoint.equal(Boolean(afterDisablePage.cached), false, 'consent=false 后必须清空本地会话行缓存')

      await service!.call({ action: 'consent.set', enabled: true }, peerCall)
      const reenabledEntry = registered.get('data-platform-background-drain')
      checkpoint.ok(reenabledEntry !== undefined, '重新开启 consent=true 后应重新注册 data-platform-background-drain 宿主调度')
      checkpoint.equal(reenabledEntry?.intervalMs, 60_000)
    } finally {
      for (const cleanup of disposers.splice(0).reverse()) await cleanup()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('background inventory discovers sources once per interval and explicit sync detects new adapters', {
  category: 'unit',
  reason: 'Background drain starts inventory asynchronously. Idle rounds reuse it, while configuration and manual sync must see newly installed sources.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dp-sources-cache-invalidation-'))
  try {
    const dataDir = join(root, 'data')
    const sessionsRoot = join(root, 'sessions')
    await mkdir(sessionsRoot, { recursive: true })
    await writeSession(sessionsRoot, 'session-sync-cache-1', 'sync-cache-session')

    const registered = new Map<string, { id: string; intervalMs?: number; action: string }>()
    const schedules = {
      async register(spec: { id: string; intervalMs?: number; action: string }) { registered.set(spec.id, spec) },
      async unregister(id: string) { return registered.delete(id) },
      async list() { return [...registered.values()].map(spec => ({ ...spec, source: 'dynamic' as const })) },
    }

    const codexOwner = { adapterId: 'codex', instanceId: 'codex-1', environment: 'local' as const }
    const piOwner = { adapterId: 'pi', instanceId: 'pi-1', environment: 'local' as const }
    let includePi = false
    let sourcesCalls = 0
    const listedAdapters: string[] = []
    const peerCall = async (pluginId: string, raw: unknown): Promise<unknown> => {
      const input = (raw ?? {}) as Record<string, unknown>
      if (pluginId === 'account-access') {
        if (input.action === 'status') return { account: { userId: 'u-cache-1', username: 'cache-tester' } }
        if (input.action === 'request-identity') {
          return { contractVersion: 1, subject: 'u-cache-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
        }
      }
      if (pluginId === 'hook-management') {
        if (input.action === 'hooks.list') return { hooks: [] }
        if (input.action === 'hooks.remove') return { ok: true }
        if (input.action === 'hooks.register' || input.action === 'hooks.update') return { ok: true }
        if (input.action === 'hook.targets.declare') return { repositories: [] }
      }
      if (pluginId === 'agent-management') {
        if (input.action === 'session.capture.sources') {
          sourcesCalls += 1
          return {
            sources: [
              { owner: codexOwner, adapterName: 'Codex', canonicalToolId: 'codex', snapshotFormats: ['codex-rollout-jsonl'], supportsExport: true, supportsImport: true, sessionIdFormat: 'uuid' },
              ...(includePi
                ? [{ owner: piOwner, adapterName: 'Pi', canonicalToolId: 'pi', snapshotFormats: ['pi-session-jsonl'], supportsExport: true, supportsImport: false, sessionIdFormat: 'opaque' }]
                : []),
            ],
          }
        }
        if (input.action === 'session.export.capabilities') {
          const owner = input.owner as { adapterId: string }
          return { format: `${owner.adapterId}-jsonl`, modes: ['full-stream'], source: { nativeOwner: owner } }
        }
        if (input.action === 'session.capture.list') {
          const owner = input.owner as { adapterId: string }
          listedAdapters.push(owner.adapterId)
          return { items: [] }
        }
        if (input.action === 'work.instances') return { instances: [] }
      }
      throw new Error(`Unexpected peer call: ${pluginId}:${String(input.action)}`)
    }

    let service: ProvidedService | undefined
    const disposers: Array<() => void | Promise<void>> = []
    ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
    ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub\n'
    const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
    await dataPlatformClient(fakeContext(value => { service = value }, disposers), {
      dataDir,
      businessUrl: 'https://hub.example.invalid',
      dependencies: { call: peerCall },
      schedules,
    } as ClientPluginConfig)
    try {
      await service!.call({ action: 'collection.configure', sessionsRoot }, peerCall)
      await service!.call({ action: 'background.drain', scheduleId: 'data-platform-background-drain' }, peerCall)
      await waitFor(() => listedAdapters.includes('codex'))
      checkpoint.equal(sourcesCalls, 1)
      checkpoint.deepEqual(listedAdapters, ['codex'])

      await service!.call({ action: 'background.drain', scheduleId: 'data-platform-background-drain' }, peerCall)
      checkpoint.equal(sourcesCalls, 1, '稳态后台巡检不得重复调用 session.capture.sources')

      includePi = true
      await service!.call({ action: 'local.sync', sessionIds: ['missing-session-noop'] }, peerCall)
      await service!.call({ action: 'flush' }, peerCall)
      checkpoint.equal(sourcesCalls, 2, 'local.sync + flush 必须刷新 sources 缓存并感知新适配器')
      checkpoint.ok(listedAdapters.includes('pi'), '新安装的 pi 适配器在缓存失效后必须被立即列举')

      await service!.call({ action: 'collection.configure', icodeConfigRoot: join(root, 'icode-config') }, peerCall)
      await service!.call({ action: 'flush' }, peerCall)
      checkpoint.equal(sourcesCalls, 3, 'collection.configure 后应失效缓存并重新探测')

      await service!.call({ action: 'sync.trigger', source: 'manual' }, peerCall)
      checkpoint.equal(sourcesCalls, 4, 'sync.trigger 应立即刷新 sources 缓存')
    } finally {
      for (const cleanup of disposers.splice(0).reverse()) await cleanup()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
