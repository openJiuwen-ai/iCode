// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { zstdCompressSync } from 'node:zlib'
import { Pool } from 'pg'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sharedSessionFixture } from '../../support/data-platform/shared-session-fixture.js'
import type { ProjectSessionTextPage, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { PluginDatabase, PluginDatabaseTransaction } from '../../../../framework/shared/plugin-contracts/server-service.js'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { checkedSessionCaptureCommand, type SessionCaptureSource, type SessionCaptureTextCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionExportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { checkedSessionSnapshotCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { captureAgyText, inspectAgySnapshot, extractAgySnapshot } from '../../../domain/agent-adapter-agy/src/client/session-snapshot.js'
import { captureClaudeText, inspectClaudeSnapshot, extractClaudeSnapshot } from '../../../domain/agent-adapter-claude-code/src/client/session-snapshot.js'
import { captureCodexText, inspectCodexSnapshot, extractCodexSnapshot, verifyCodexSnapshot } from '../../../domain/agent-adapter-codex/src/client/session-snapshot.js'
import { captureDshText, inspectDshSnapshot, extractDshSnapshot } from '../../../domain/agent-adapter-dsh/src/client/session-snapshot.js'
import { captureOpenCodeText, inspectOpenCodeSnapshot, extractOpenCodeSnapshot } from '../../../domain/agent-adapter-opencode/src/client/session-snapshot.js'
import { capturePiText, inspectPiSnapshot, extractPiSnapshot } from '../../../domain/agent-adapter-pi/src/client/session-snapshot.js'
import { ContextPackageCoordinator } from '../../../foundation/agent-execution/src/client/context-coordinator.js'
import type { EnqueueRequest } from '../../../domain/data-platform/src/contract.js'
import { CapturePipeline } from '../../../domain/data-platform/src/client/capture.js'
import { LocalStore } from '../../../domain/data-platform/src/client/store.js'
import { Transport } from '../../../domain/data-platform/src/client/transport.js'
import { DomainSessionBridge, extractIcodeText } from '../../../domain/data-platform/src/client/domain-session-bridge.js'
import {
  DEFAULT_IDLE_LIST_TTL_MS,
  DEFAULT_SOURCES_CACHE_TTL_MS,
  MultiAgentCaptureRunner,
} from '../../../domain/data-platform/src/client/multi-agent-capture.js'
import { SharedSessionClient } from '../../../domain/data-platform/src/client/shared-session/client.js'
import { SessionMaterializer } from '../../../domain/session-management/src/client/materialize.js'
import { ProjectSessionClient } from '../../../domain/session-management/src/client/project-client.js'
import { resolveForkProgress } from '../../../domain/session-management/src/client/ui/project-session-operation.js'
import { checkedSessionPut } from '../../../domain/data-platform/src/service/ingest.js'

const execFileAsync = promisify(execFile)
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

caseTest('AgentAdapterRegistry hides supportStatus=unsupported adapters from list() and rejects resolve() with unsupportedReason', {
  category: 'unit',
  reason: 'Verifies declarative Agent deprecation/unsupport gating without physical plugin retirement.',
}, async () => {
  const registry = new AgentAdapterRegistry(['agent-adapter-agy', 'agent-adapter-retired'])
  const call: CallClientPlugin = async (componentId) => {
    if (componentId === 'agent-adapter-agy') {
      return {
        id: 'agy',
        name: 'Antigravity CLI',
        toolType: 'agy',
        uiBundleId: 'agent-adapter-agy',
        supportStatus: 'supported',
        actions: ['adapter.probe'],
        sessionCapabilities: { capture: true, export: true, import: false, sessionIdFormat: 'uuid', canonicalToolId: 'agy' },
      }
    }
    if (componentId === 'agent-adapter-retired') {
      return {
        id: 'retired',
        name: 'Retired CLI',
        toolType: 'retired',
        uiBundleId: 'agent-adapter-retired',
        supportStatus: 'unsupported',
        unsupportedReason: 'Retired CLI 已停止支持，请改用 Antigravity CLI (AGY)。',
        actions: ['adapter.probe'],
      }
    }
    throw new Error(`Unexpected component ${componentId}`)
  }

  const active = await registry.list(call)
  assert.deepEqual(active.map(item => item.id), ['agy'])

  const all = await registry.listAll(call)
  assert.deepEqual(all.map(item => item.id), ['agy', 'retired'])

  await assert.rejects(
    () => registry.resolve(call, 'retired'),
    /Retired CLI 已停止支持/,
  )
})

caseTest('data-platform ingest validates generic multi-agent agentTool and sourceFormat values', {
  category: 'unit',
  reason: 'Verifies server-side ingest contract accepts all active Agent tools and versioned snapshot formats while rejecting malformed values.',
}, async () => {
  const validPairs: Array<[string, string]> = [
    ['icode', 'icode-session-json/v1'],
    ['codex', 'codex-rollout-jsonl/v1'],
    ['claude-code', 'claude-session-jsonl/v1'],
    ['opencode', 'opencode-session-json/v1'],
    ['agy', 'agy-transcript-jsonl/v1'],
    ['pi', 'pi-session-jsonl/v3'],
    ['dsh', 'dsh-session-jsonl-zstd/v1'],
    ['fake-agent', 'fake-agent-jsonl/v1'],
  ]
  for (const [agentTool, sourceFormat] of validPairs) {
    const validated = checkedSessionPut({
      schema: 'session/1.0',
      agentTool,
      sourceFormat,
      sessionId: 'sess-001',
      generation: 0,
      sequence: 1,
      contentHash: 'a'.repeat(64),
      meta: { createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:01:00.000Z', schemaVersion: 1, turnCount: 1, messageCount: 2, totalTokens: 10 },
      turns: [],
      snapshot: { sha256: 'a'.repeat(64), size: 128 },
    }, 'user-1')
    assert.equal(validated.agentTool, agentTool)
    assert.equal(validated.sourceFormat, sourceFormat)
  }

  assert.throws(() => checkedSessionPut({
    schema: 'session/1.0',
    agentTool: 'INVALID_TOOL!',
    sourceFormat: 'fake-agent-jsonl/v1',
    sessionId: 'sess-001',
    generation: 0,
    sequence: 1,
    contentHash: 'a'.repeat(64),
    meta: { createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:01:00.000Z', schemaVersion: 1, turnCount: 1, messageCount: 2, totalTokens: 10 },
    turns: [],
    snapshot: { sha256: 'a'.repeat(64), size: 128 },
  }, 'user-1'))

  assert.throws(() => checkedSessionPut({
    schema: 'session/1.0',
    agentTool: 'agy',
    sourceFormat: 'not-versioned',
    sessionId: 'sess-001',
    generation: 0,
    sequence: 1,
    contentHash: 'a'.repeat(64),
    meta: { createdAt: '2026-12-09T10:00:00.000Z', updatedAt: '2026-12-09T10:01:00.000Z', schemaVersion: 1, turnCount: 1, messageCount: 2, totalTokens: 10 },
    turns: [],
    snapshot: { sha256: 'a'.repeat(64), size: 128 },
  }, 'user-1'))
})

caseTest('MultiAgentCaptureRunner and DomainSessionBridge run full capture, extract pagination, watermark idempotency, and domain bridge for fake-agent', {
  category: 'unit',
  reason: 'Verifies new Agent adapters plug into data-platform capture and domain bridge with zero changes to data-platform.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-multi-agent-spine-'))
  try {
    const dataDir = join(root, 'data')
    const repoDir = join(root, 'repo')
    await mkdir(dataDir, { recursive: true })
    await mkdir(repoDir, { recursive: true })
    await execFileAsync('git', ['init', '-q'], { cwd: repoDir })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/example/fake-agent-repo.git'], { cwd: repoDir })

    const logs: Array<{ level: string; message: string; detail?: unknown }> = []
    const logger = {
      info: (message: string, detail?: unknown) => logs.push({ level: 'info', message, detail }),
      warn: (message: string, detail?: unknown) => logs.push({ level: 'warn', message, detail }),
      error: (message: string, detail?: unknown) => logs.push({ level: 'error', message, detail }),
    }
    const capture = new CapturePipeline({ dataDir, logger, consent: () => true })
    await capture.initialize()

    const runner = new MultiAgentCaptureRunner({ dataDir, capture, logger, consent: () => true })
    const bridge = new DomainSessionBridge({ dataDir, logger, consent: () => true })

    let snapshotBytes = Buffer.from(JSON.stringify({ session: 'fake-1', turns: ['hello', 'world'] }) + '\n')
    let watermark = '1000:2'
    const fakeOwner = { adapterId: 'fake-agent', instanceId: 'fake-1', environment: 'local' as const }
    const chrysOwner = { adapterId: 'chrys', instanceId: 'icode-1', environment: 'local' as const }
    let exportOpenCalls = 0
    let extractCalls = 0
    let chrysListCalls = 0
    const bridgedIngests: Array<Record<string, unknown>> = []
    const identity = { contractVersion: 1 as const, subject: 'user-fake', serviceBindingId: `sha256:${'c'.repeat(64)}` }

    const call: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'account-access' && input.action === 'request-identity') {
        return identity
      }
      if (componentId === 'agent-management') {
        if (input.action === 'session.capture.sources') {
          return {
            sources: [
              { owner: chrysOwner, adapterName: 'iCode', canonicalToolId: 'icode', snapshotFormats: ['icode-session-json'], supportsExport: true, supportsImport: true, sessionIdFormat: 'uuid' },
              { owner: fakeOwner, adapterName: 'Fake Agent', canonicalToolId: 'fake-agent', snapshotFormats: ['fake-agent-jsonl'], supportsExport: true, supportsImport: false, sessionIdFormat: 'opaque' },
            ],
          }
        }
        if (input.action === 'session.capture.list') {
          const owner = input.owner as { adapterId: string }
          if (owner.adapterId === 'chrys') {
            chrysListCalls += 1
            return { items: [] }
          }
          return {
            items: [{ sessionId: 'fake-sess-001', watermark, updatedAtMs: 1_765_200_000_000, cwd: repoDir }],
          }
        }
        if (input.action === 'session.export.open') {
          exportOpenCalls += 1
          return { handle: 'hdl-1' }
        }
        if (input.action === 'session.export.read') {
          const offset = Number(input.offset ?? 0)
          const half = Math.ceil(snapshotBytes.length / 2)
          const end = offset === 0 ? half : snapshotBytes.length
          const chunk = snapshotBytes.subarray(offset, end)
          const done = end >= snapshotBytes.length
          return {
            offset,
            nextOffset: end,
            data: chunk.toString('base64'),
            done,
            ...(done ? {
              metadata: {
                format: 'fake-agent-jsonl',
                schemaVersion: 1,
                sessionId: 'fake-sess-001',
                checkpoint: `sha256:${sha256(snapshotBytes)}`,
                sha256: sha256(snapshotBytes),
                bytes: snapshotBytes.length, turnCounter: 1,
                completeness: 'saved-native-state',
                history: 'current-saved-branch',
              },
            } : {}),
          }
        }
        if (input.action === 'session.export.close') {
          return { closed: true }
        }
        if (input.action === 'session.snapshot.extract') {
          extractCalls += 1
          const rawOnDisk = await readFile(String(input.filePath))
          const currentSha = sha256(rawOnDisk)
          assert.equal(currentSha, sha256(snapshotBytes))
          if (input.eventCursor === undefined) {
            return {
              index: {
                sessionId: 'fake-sess-001',
                agentTool: 'fake-agent',
                sourceFormat: 'fake-agent-jsonl/v1',
                contentHash: currentSha,
                title: 'Fake Agent Task',
                createdAt: '2026-12-09T10:00:00.000Z',
                updatedAt: '2026-12-09T10:01:00.000Z',
                schemaVersion: 1,
                turnCount: 1,
                messageCount: 2,
                totalTokens: 165,
              },
              cwd: repoDir,
              turns: [{ turnNumber: 1, turnId: 'turn-1', startedAt: '2026-12-09T10:00:00.000Z', endedAt: '2026-12-09T10:01:00.000Z' }],
              eventsPage: {
                events: [{ eventId: 'ev-1', sequence: 1, eventType: 'user_message', turnId: 'turn-1', occurredAt: '2026-12-09T10:00:00.000Z', inputTokens: 120 }],
                firstSequence: 1,
                lastSequence: 1,
                unparsedCount: 0,
                gapCount: 0,
                completeness: 'complete',
                nextCursor: 1,
              },
              domainTurnsPage: {
                turns: [
                  { turnId: 'turn-1-u', turnNumber: 1, role: 'user', content: 'hello fake agent', createdAt: '2026-12-09T10:00:00.000Z' },
                  { turnId: 'turn-1-a', turnNumber: 1, role: 'assistant', content: 'done', touchedFiles: [join(repoDir, 'src/app.ts')], createdAt: '2026-12-09T10:01:00.000Z' },
                ],
                touchedFiles: [join(repoDir, 'src/app.ts')],
              },
            }
          }
          return {
            index: {
              sessionId: 'fake-sess-001',
              agentTool: 'fake-agent',
              sourceFormat: 'fake-agent-jsonl/v1',
              contentHash: currentSha,
              title: 'Fake Agent Task',
              createdAt: '2026-12-09T10:00:00.000Z',
              updatedAt: '2026-12-09T10:01:00.000Z',
              schemaVersion: 1,
              turnCount: 1,
              messageCount: 2,
              totalTokens: 165,
            },
            cwd: repoDir,
            turns: [],
            eventsPage: {
              events: [{ eventId: 'ev-2', sequence: 2, eventType: 'assistant_message', turnId: 'turn-1', occurredAt: '2026-12-09T10:01:00.000Z', outputTokens: 45 }],
              firstSequence: 2,
              lastSequence: 2,
              unparsedCount: 0,
              gapCount: 0,
              completeness: 'complete',
            },
            domainTurnsPage: {
              turns: [],
              touchedFiles: [],
            },
          }
        }
      }
      if (componentId === 'account-access' && input.action === 'invoke-bound') {
        const inner = input.input as Record<string, unknown>
        if (input.componentId === 'data-platform-server' && inner.action === 'shared-session.source.register') {
          return { streamId: inner.streamId, outcome: 'registered' }
        }
        if (input.componentId === 'session-management-server' && inner.action === 'shared-session.index.upsert') {
          const update = inner.text as { probe?: boolean; version: string; final: boolean }
          if (update?.probe) return { version: null, turnCount: 0 }
          const attr = inner.projectAttribution as Record<string, unknown> | undefined
          bridgedIngests.push({ ...inner, projectId: attr?.projectId })
          return { streamId: inner.streamId, meaningful: true, turnCount: 1, published: update?.final, version: update?.version }
        }
      }
      if (componentId === 'project-management') {
        if (input.action === 'domain.resolve-attribution') {
          return { contractVersion: 1, matched: true, projectId: 'proj-fake', domainKey: 'core', attributionSource: 'repo-path', repoIdentity: 'github.com/example/fake-agent-repo' }
        }
      }
      throw new Error(`Unexpected call: ${componentId}:${String(input.action)}`)
    }

    const admittedUnits: EnqueueRequest[] = []
    const pass1 = await runner.runPass({
      call,
      admitUnits: async (units) => {
        for (const unit of units) {
          if (unit.fileBlobs?.length) {
            const blobBytes = await readFile(unit.fileBlobs[0]!.path)
            assert.equal(sha256(blobBytes), unit.fileBlobs[0]!.sha256)
          }
        }
        admittedUnits.push(...units)
        return true
      },
    })

    assert.equal(chrysListCalls, 0)
    assert.equal(pass1.captured, 1)
    assert.equal(pass1.failures.length, 0)
    assert.deepEqual(pass1.capturedAdapterIds, ['fake-agent'])
    assert.equal(exportOpenCalls, 1)
    assert.equal(extractCalls, 2)

    const sessionUnit = admittedUnits.find(u => u.kind === 'session')
    assert.ok(sessionUnit)
    const sessionPayload = JSON.parse(sessionUnit!.payload) as Record<string, unknown>
    assert.equal(sessionPayload.agentTool, 'fake-agent')
    assert.equal(sessionPayload.storageKey, createHash('sha256').update(JSON.stringify(['local', 'fake-agent', 'fake-1'])).digest('hex'))
    assert.equal(checkedSessionPut(sessionPayload, 'user-fake').storageKey, sessionPayload.storageKey)
    assert.equal(sessionPayload.sourceFormat, 'fake-agent-jsonl/v1')
    assert.equal(checkedSessionPut(sessionPayload, 'user-fake').agentTool, 'fake-agent')

    const eventBatchUnit = admittedUnits.find(u => u.kind === 'event_batch')
    assert.ok(eventBatchUnit)
    const batchPayload = JSON.parse(eventBatchUnit!.payload) as { eventCount: number; events: Array<{ sequence: number }> }
    assert.equal(JSON.parse(eventBatchUnit.payload).storageKey, sessionPayload.storageKey)
    assert.equal(sessionUnit.fileBlobs, undefined)
    assert.equal(eventBatchUnit.fileBlobs, undefined)
    const locator = (sessionPayload.snapshot as { source: { streamId: string } }).source
    assert.ok(locator.streamId)
    assert.deepEqual(JSON.parse(eventBatchUnit.payload).payloadSource, locator)
    assert.equal(batchPayload.eventCount, 2)
    assert.deepEqual(batchPayload.events.map(e => e.sequence), [1, 2])

    const bridgeResult = await bridge.bridgeExtractedSessions({ call, sessions: pass1.bridgedSessions })
    assert.equal(bridgeResult.bridged, 1)
    assert.equal(bridgedIngests.length, 1)
    assert.equal(bridgedIngests[0]!.tool, 'fake-agent')
    assert.equal(bridgedIngests[0]!.projectId, 'proj-fake')

    const pass2 = await runner.runPass({ call, admitUnits: async () => true })
    assert.equal(pass2.captured, 0)
    assert.equal(pass2.skipped, 1)
    assert.equal(exportOpenCalls, 1)

    watermark = '1001:2'
    const pass3 = await runner.runPass({ call, admitUnits: async () => true })
    assert.equal(pass3.captured, 0)
    assert.equal(pass3.skipped, 1)
    assert.equal(exportOpenCalls, 2)
    assert.equal(extractCalls, 2)

    watermark = '1002:3'
    snapshotBytes = Buffer.from(JSON.stringify({ session: 'fake-1', turns: ['hello', 'world', 'turn-2'] }) + '\n')
    const pass4 = await runner.runPass({ call, admitUnits: async () => true })
    assert.equal(pass4.captured, 1)
    assert.equal(exportOpenCalls, 3)

    const { AgentInventory } = await import('../../../domain/data-platform/src/client/agent-inventory.js')
    const inventory = new AgentInventory(dataDir, () => undefined)
    const sources = await inventory.sources(call)
    assert.equal(sources.length, 1)
    const key = sources[0]!.key
    const page = await inventory.page(call, key, identity, 10)
    assert.equal(page.sessions[0]?.contentHash, sha256(snapshotBytes))
    assert.equal((await inventory.page(call, key, identity, 10)).cached, true)
    assert.equal(exportOpenCalls, 3, '浏览清单不应导出快照')
    watermark = '1003:4'
    assert.equal((await inventory.page(call, key, identity, 10, undefined, true)).sessions[0]?.contentHash, undefined)
    const detail = await inventory.inspect(call, key, 'fake-sess-001', logger)
    assert.equal(detail.sessions[0]?.excerpt, 'Fake Agent Task')
    assert.equal(detail.sessions[0]?.totalTokens, 165)
    await inventory.inspect(call, key, 'fake-sess-001', logger)
    assert.equal(exportOpenCalls, 4, '相同水位的详情只读一次')
    const { target } = await inventory.resolve(call, key)
    if (!('adapter' in target)) throw new Error('expected adapter')
    const targeted = (sessionIds: string[]) => runner.runPass({
      call, target: { source: target.adapter, sessionIds }, admitUnits: async () => true,
    })
    assert.equal((await targeted(['other'])).captured, 0, '适配器返回范围外的会话不得上报')
    assert.equal((await targeted(['fake-sess-001'])).captured, 1)
    assert.equal((await targeted(['fake-sess-001'])).captured, 1, '手动补报不受已有采集水位阻挡')
    await assert.rejects(() => inventory.page(call, 'missing', identity, 10), /不可用/)

    const changed = await targeted(['fake-sess-001'])
    const unavailable: CallClientPlugin = async (component, input) => {
      if (component === 'project-management') {
        throw Object.assign(new Error('repository-unreadable: unavailable'), { status: 422, code: 'repository-unreadable' })
      }
      return call(component, input)
    }
    assert.equal((await bridge.bridgeExtractedSessions({ call: unavailable, sessions: changed.bridgedSessions })).failed, 1)
    const restarted = new DomainSessionBridge({ dataDir, logger, consent: () => true })
    assert.equal((await restarted.pendingExtracted({ ...identity, subject: 'someone-else' })).size, 0)
    const pendingBridges = await restarted.pendingExtracted(identity)
    assert.equal(pendingBridges.get('fake-sess-001'), sha256(snapshotBytes))
    const repair = await runner.runPass({ call, pendingBridges, admitUnits: async () => { throw new Error('duplicate upload') } })
    assert.equal(repair.captured, 0)
    assert.deepEqual(repair.failures, [])
    assert.equal((await restarted.bridgeExtractedSessions({ call, sessions: repair.bridgedSessions })).bridged, 1)
    assert.equal((await restarted.pendingExtracted(identity)).size, 0)
    assert.equal((await restarted.bridgeExtractedSessions({ call, sessions: repair.bridgedSessions })).skipped, 1)
    assert.equal(bridgedIngests.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('ProjectSessionClient routes non-native-import targets (e.g. agy) through Context-Package Fork with derivation lineage', {
  category: 'unit',
  reason: 'Verifies dual-track Fork falls back cleanly to Context-Package Fork when target adapter declares nativeImport=false and records shared-session.derivation.record.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dual-track-fork-'))
  try {
    const dataDir = join(root, 'data')
    const workDir = join(root, 'workspace')
    const materializedFile = join(root, 'materialized.jsonl')
    await mkdir(dataDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await writeFile(materializedFile, '{"role":"user","text":"hello"}\n')

    const businessUrl = 'http://127.0.0.1:45840/'
    const serviceBinding = new URL(businessUrl).href
    const serviceBindingId = 'sha256:' + sha256(serviceBinding)
    const identity = { contractVersion: 1 as const, subject: 'user-agy', serviceBindingId }
    const snapshotRef = {
      snapshotId: 'snap-1',
      streamId: 'stream-1',
      sourceRevision: 3,
      descriptor: {
        mode: 'full-stream',
        format: 'agy-transcript-jsonl/v1',
        checkpoint: 'sha256:' + 'b'.repeat(64),
        branchId: 'sha256:' + 'b'.repeat(64),
        selection: 'entire-session',
        complete: true,
        source: { cwd: workDir, deviceId: 'dev-src' },
        native: {
          format: 'agy-transcript-jsonl',
          schemaVersion: 1,
          sessionId: '11111111-1111-4111-8111-111111111111',
          checkpoint: 'sha256:' + 'b'.repeat(64),
          sha256: 'b'.repeat(64),
          bytes: 32,
          turnCounter: 2,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
      },
    }

    const fakeMaterializer = {
      async prepare() {
        return {
          state: 'ready' as const,
          requestId: 'req-agy-fork-1',
          snapshot: { path: materializedFile, metadata: snapshotRef.descriptor.native },
          source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'user-origin', deviceId: 'dev-src', cwd: workDir },
          snapshotRef,
        }
      },
    } as unknown as SessionMaterializer

    const client = new ProjectSessionClient({ dataDir, businessUrl }, fakeMaterializer, () => true)
    let preparedPlan: Record<string, unknown> | undefined
    let recordedDerivation: Record<string, unknown> | undefined
    const agyOwner = { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const }

    const call: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'data-platform') {
        if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
        if (input.action === 'shared-session.queue.status') return { sources: {}, jobs: [], captures: {}, sourceIdentity: { adapterId: 'agent-adapter-chrys', instanceId: '11111111-1111-4111-8111-111111111111' } }
        if (input.action === 'shared-session.capture') return { outcome: 'captured', streamId: 'stream-child-agy' }
        if (input.action === 'shared-session.drain') return { remaining: 0, completed: 0, captures: [] }
      }
      if (componentId === 'account-access') {
        if (input.action === 'request-identity') return identity
        if (input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.binding.get') return { latestReadySnapshotRef: undefined }
          if (inner.action === 'project-session.text.read') {
            assert.equal(inner.view, 'qa')
            assert.equal(inner.version, 'text-1')
            return { version: 'text-1', sourceRevision: 1, turns: [
              { role: 'user', content: 'Summarize the rollout plan' },
              { role: 'assistant', content: 'Here is the rollout plan.' },
            ].map((turn, i) => ({ ...turn, turnNumber: i + 1, phase: 'final' })) }
          }
          if (inner.action === 'project-session.get') {
            return {
              hasTextIndex: true, textVersion: 'text-1',
              sessionId: 'ps-1',
              streamId: 'stream-1',
              title: 'Original AGY Session',
              ownerId: 'user-origin',
              scope: { kind: 'project-session', projectId: 'proj-1' },
              bindingId: 'ps-1',
              scopeRevision: 1,
            }
          }
          if (inner.action === 'shared-session.snapshot.get') {
            return { snapshotRef, contributorId: 'user-origin' }
          }
          if (inner.action === 'project-session.list') {
            return { sessions: [] }
          }
          if (inner.action === 'shared-session.source.register') {
            return { ok: true }
          }
          if (inner.action === 'project-session.claim') {
            return { projectId: inner.projectId, streamId: inner.streamId, sessionId: 'ps-child-1' }
          }
          if (inner.action === 'shared-session.derivation.record') {
            recordedDerivation = inner
            return { derivationId: 'drv-1', recordedAt: '2026-12-09T10:05:00.000Z' }
          }
        }
      }
      if (componentId === 'project-management' && input.action === 'binding.resolve') {
        return { valid: true, root: workDir }
      }
      if (componentId === 'agent-management') {
        if (input.action === 'session.import.capabilities') {
          return { contractVersion: 1, supported: false, nativeImport: false, reason: 'AGY uses context-package continuation' }
        }
        if (input.action === 'session.export.capabilities') {
          return { format: 'agy-transcript-jsonl', modes: ['full-stream'], source: { nativeOwner: agyOwner } }
        }

        if (input.action === 'context.prepare') {
          preparedPlan = input.plan as Record<string, unknown>
          return {
            contractVersion: 1,
            requestId: 'req-agy-fork-1',
            authority: { subject: identity.subject, serviceBinding, deviceId: 'dev-1' },
            manifestSha256: 'c'.repeat(64),
            manifest: (input.plan as { manifest: unknown }).manifest,
            preparation: 'prepared',
            context: 'not-loaded',
            start: 'not-started',
            association: { status: 'not-linked' },
            directory: workDir,
            owner: agyOwner,
            updatedAt: '2026-12-09T10:04:00.000Z',
          }
        }
        if (input.action === 'context.load') {
          return {
            contractVersion: 1,
            requestId: 'req-agy-fork-1',
            authority: { subject: identity.subject, serviceBinding, deviceId: 'dev-1' },
            manifestSha256: 'c'.repeat(64),
            manifest: (preparedPlan as { manifest: unknown }).manifest,
            preparation: 'prepared',
            context: 'loaded',
            start: 'started',
            association: { status: 'not-linked' },
            directory: workDir,
            owner: agyOwner,
            native: { sessionId: '22222222-2222-4222-8222-222222222222', cwd: workDir },
            handoff: { message: '已准备上下文包并启动 AGY 会话。' },
            updatedAt: '2026-12-09T10:04:30.000Z',
          }
        }
      }
      throw new Error(`Unexpected call: ${componentId}:${String(input.action)}`)
    }

    const prepared = await client.call({
      action: 'project-session.fork.prepare',
      projectId: 'proj-1',
      sessionId: 'ps-1',
      mode: 'qa',
      requestId: 'req-agy-fork-1',
      owner: agyOwner,
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'default', model: 'default' },
      expectedIdentity: identity,
    }, call) as Record<string, unknown>

    assert.equal(prepared.forkMode, 'context-package')
    assert.equal(prepared.stage, 'prepared')
    assert.ok(preparedPlan)
    const manifest = (preparedPlan as { manifest: { continuedFrom: Record<string, unknown>; inlineContext: { value: Record<string, unknown> } } }).manifest
    assert.equal(manifest.continuedFrom.streamId, 'stream-1')
    assert.equal(manifest.inlineContext.value.kind, 'project-session-fork')
    assert.equal((manifest.inlineContext.value.recentMessages as unknown[]).length, 2)

    const authResult = await client.call({
      action: 'context.authorize',
      projectId: 'proj-1',
      requestId: 'req-agy-fork-1',
      expectedIdentity: identity,
    }, call) as { subject: string; serviceBinding: string }
    assert.equal(authResult.subject, identity.subject)
    assert.equal(authResult.serviceBinding, serviceBinding)

    const loaded = await client.call({
      action: 'project-session.fork.load',
      projectId: 'proj-1',
      requestId: 'req-agy-fork-1',
      expectedIdentity: identity,
    }, call) as Record<string, unknown>
    assert.equal(loaded.forkMode, 'context-package')
    assert.equal(loaded.stage, 'opened')
    assert.equal(loaded.historyLoaded, true)
    assert.ok(recordedDerivation)
    assert.equal((recordedDerivation as { parentTextVersion: string }).parentTextVersion, 'text-1')
    assert.equal((recordedDerivation as { child: { adapterId: string; nativeSessionId: string } }).child.adapterId, 'agent-adapter-agy')
    assert.equal((recordedDerivation as { child: { nativeSessionId: string } }).child.nativeSessionId, '22222222-2222-4222-8222-222222222222')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P0 #1 + P1 #4/#5: MultiAgentCaptureRunner passes strict checkedSessionExportCommand, paginates asymmetrically with skipEvents/skipTurns, and keeps idle passes free of captures', {
  category: 'unit',
  reason: 'Exercises MultiAgentCaptureRunner against real checkedSessionCaptureCommand, checkedSessionExportCommand, and checkedSessionSnapshotCommand validators without bypassing strict field whitelists.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-p0-export-contract-'))
  try {
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { recursive: true })
    const logger = { info() {}, warn() {}, error() {} }
    const capture = new CapturePipeline({ dataDir, logger })
    const runner = new MultiAgentCaptureRunner({ dataDir, capture, logger, consent: () => true })
    const owner = { adapterId: 'codex', instanceId: 'codex-cli', environment: 'local' as const }
    const payloadBytes = Buffer.from('{"session":"codex-asym"}\n', 'utf8')
    const payloadSha = sha256(payloadBytes)
    const extractRequests: Array<{ eventCursor?: number; turnCursor?: number; skipEvents?: boolean; skipTurns?: boolean }> = []

    const call: CallClientPlugin = async (componentId, rawInput) => {
      if (componentId === 'account-access' && (rawInput as { action: string }).action === 'request-identity') {
        return { contractVersion: 1, subject: 'test-owner', serviceBindingId: 'sha256:' + '1'.repeat(64) }
      }
      assert.equal(componentId, 'agent-management')
      const input = (rawInput ?? {}) as Record<string, unknown>
      const action = String(input.action)
      if (action === 'session.capture.sources') {
        checkedSessionCaptureCommand(input)
        return { sources: [{ owner, adapterName: 'Codex', canonicalToolId: 'codex', sessionIdFormat: 'uuid', snapshotFormats: ['codex-rollout-jsonl'], supportsExport: true, supportsImport: true }] }
      }
      if (action === 'session.capture.list') {
        checkedSessionCaptureCommand(input)
        return { items: [{ sessionId: 'codex-sess-1', watermark: 'wm-1', updatedAt: '2026-12-09T10:00:00.000Z' }] }
      }
      if (action.startsWith('session.export.')) {
        const checked = checkedSessionExportCommand(input)
        if (checked.action === 'session.export.open') return { handle: 'h-strict-1' }
        if (checked.action === 'session.export.read') {
          return {
            offset: 0,
            nextOffset: payloadBytes.length,
            data: payloadBytes.toString('base64'),
            done: true,
            metadata: {
              format: 'codex-rollout-jsonl',
              schemaVersion: 1,
              sessionId: 'codex-sess-1',
              checkpoint: `sha256:${payloadSha}`,
              sha256: payloadSha,
              bytes: payloadBytes.length,
              turnCounter: 1,
              completeness: 'saved-native-state',
              history: 'current-saved-branch',
            },
          }
        }
        if (checked.action === 'session.export.close') return { closed: true }
      }
      if (action === 'session.snapshot.extract') {
        const checked = checkedSessionSnapshotCommand(input)
        assert.equal(checked.action, 'session.snapshot.extract')
        extractRequests.push({
          eventCursor: checked.eventCursor,
          turnCursor: checked.turnCursor,
          skipEvents: checked.skipEvents,
          skipTurns: checked.skipTurns,
        })
        const evOffset = checked.eventCursor ?? 0
        const evPage = checked.skipEvents
          ? { events: [], firstSequence: 0, lastSequence: 0, unparsedCount: 0, gapCount: 0, completeness: 'complete' as const }
          : evOffset === 0
            ? {
                events: [{ eventId: 'e1', sequence: 1, eventType: 'user_message' }],
                firstSequence: 1,
                lastSequence: 1,
                unparsedCount: 2,
                gapCount: 1,
                completeness: 'gapped' as const,
                nextCursor: 1,
              }
            : evOffset === 1
              ? {
                  events: [{ eventId: 'e2', sequence: 2, eventType: 'tool_call' }],
                  firstSequence: 2,
                  lastSequence: 2,
                  unparsedCount: 0,
                  gapCount: 0,
                  completeness: 'complete' as const,
                  nextCursor: 2,
                }
              : {
                  events: [{ eventId: 'e3', sequence: 3, eventType: 'assistant_message' }],
                  firstSequence: 3,
                  lastSequence: 3,
                  unparsedCount: 0,
                  gapCount: 0,
                  completeness: 'complete' as const,
                }
        const turnPage = checked.skipTurns
          ? { turns: [], touchedFiles: [] }
          : {
              turns: [{ turnId: 't1', turnNumber: 1, role: 'user' as const, content: 'only-once', createdAt: '2026-12-09T10:00:00.000Z' }],
              touchedFiles: [],
            }
        return {
          index: {
            sessionId: 'codex-sess-1',
            agentTool: 'codex',
            sourceFormat: 'codex-rollout-jsonl/v1',
            contentHash: payloadSha,
            schemaVersion: 1,
            turnCount: 1,
            messageCount: 1,
            totalTokens: 10,
          },
          turns: [],
          eventsPage: evPage,
          domainTurnsPage: turnPage,
        }
      }
      throw new Error(`Unexpected call: ${action}`)
    }

    const admitted: EnqueueRequest[] = []
    const pass1 = await runner.runPass({
      call,
      admitUnits: async (units) => {
        admitted.push(...units)
        return true
      },
    })
    assert.equal(pass1.captured, 1)
    assert.equal(pass1.failures.length, 0)
    assert.equal(pass1.sourcesProbed, true)
    assert.deepEqual(pass1.capturedAdapterIds, ['codex'])
    assert.equal(extractRequests.length, 3)
    assert.equal(extractRequests[0]!.skipTurns, undefined)
    assert.equal(extractRequests[1]!.skipTurns, true)
    assert.equal(extractRequests[2]!.skipTurns, true)
    assert.equal(pass1.bridgedSessions.length, 1)
    assert.equal(pass1.bridgedSessions[0]!.turns.length, 1, 'domain turns must not duplicate across event pages')
    const batchUnit = admitted.find(u => u.kind === 'event_batch')!
    const batchPayload = JSON.parse(batchUnit.payload) as { eventCount: number; unparsedCount: number; gapCount: number }
    assert.equal(batchPayload.eventCount, 3)
    assert.equal(batchPayload.unparsedCount, 2)
    assert.equal(batchPayload.gapCount, 1)

    const pass2 = await runner.runPass({ call, admitUnits: async () => true })
    assert.equal(pass2.captured, 0)
    assert.equal(pass2.skipped, 1)
    assert.deepEqual(pass2.capturedAdapterIds, [])
    assert.deepEqual(pass2.failures, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P0 #2 unmocked: ProjectSessionClient + real ContextPackageCoordinator avoid UI loop on handoff, record lineage on fork.get, and support confirmed-native fork.open', {
  category: 'unit',
  reason: 'Wires ProjectSessionClient directly to the real agent-execution ContextPackageCoordinator and resolveForkProgress without mocking context.prepare/load/get/review.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-p0-context-fork-real-'))
  try {
    const dataDir = join(root, 'data-platform')
    const execDir = join(root, 'agent-execution')
    const workDir = join(root, 'workspace')
    const materializedFile = join(root, 'materialized.jsonl')
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    await mkdir(execDir, { recursive: true, mode: 0o700 })
    await mkdir(workDir, { recursive: true, mode: 0o700 })
    await writeFile(materializedFile, '{"role":"user","text":"continue"}\n')

    const businessUrl = 'http://127.0.0.1:45840/'
    const serviceBinding = new URL(businessUrl).href
    const serviceBindingId = 'sha256:' + sha256(serviceBinding)
    const identity = { contractVersion: 1 as const, subject: 'user-agy', serviceBindingId }
    const agyOwner = { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const }
    const childSessionId = '33333333-3333-4333-8333-333333333333'
    const snapshotRef = {
      snapshotId: 'snap-real-1',
      streamId: 'stream-real-1',
      sourceRevision: 2,
      descriptor: {
        mode: 'full-stream',
        format: 'agy-transcript-jsonl/v1',
        checkpoint: 'sha256:' + 'd'.repeat(64),
        branchId: 'sha256:' + 'd'.repeat(64),
        selection: 'entire-session',
        complete: true,
        source: { cwd: workDir, deviceId: 'dev-src' },
        native: {
          format: 'agy-transcript-jsonl',
          schemaVersion: 1,
          sessionId: '11111111-1111-4111-8111-111111111111',
          checkpoint: 'sha256:' + 'd'.repeat(64),
          sha256: 'd'.repeat(64),
          bytes: 34,
          turnCounter: 1,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        },
      },
    }

    const fakeMaterializer = {
      async prepare() {
        return {
          state: 'ready' as const,
          requestId: 'req-real-ctx-1',
          snapshot: { path: materializedFile, metadata: snapshotRef.descriptor.native },
          source: { snapshotId: 'snap-real-1', streamId: 'stream-real-1', contributorId: 'user-origin', deviceId: 'dev-src', cwd: workDir },
          snapshotRef,
        }
      },
    } as unknown as SessionMaterializer

    const registry = new AgentAdapterRegistry(['agent-adapter-agy'])
    const instances = [{
      owner: agyOwner,
      name: 'Antigravity CLI',
      selected: true,
      installation: {
        id: 'agy',
        kind: 'cli' as const,
        entry: '/usr/local/bin/agy',
        target: '/usr/local/bin/agy',
        version: '1.5.27',
        checkedAt: '2026-12-09T10:00:00.000Z',
        status: 'ready' as const,
      },
    }]
    let resumeCalls = 0
    let recordedDerivation: Record<string, unknown> | undefined
    let client!: ProjectSessionClient

    const dispatchCall: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'session-management') {
        return client.call(input, pluginCall)
      }
      if (componentId === 'project-management') {
        if (input.action === 'launch.directory-resolve' || input.action === 'launch.directory-verify') {
          return {
            contractVersion: 1,
            subject: identity.subject,
            valid: true,
            root: workDir,
            binding: { bindingId: 'bind-1', revision: 1 },
          }
        }
      }
      if (componentId === 'agent-resources' && input.action === 'builtin.obtain') {
        return []
      }
      throw new Error(`Unexpected dispatch call: ${componentId}:${String(input.action)}`)
    }

    const coordinator = new ContextPackageCoordinator({
      dataDir: execDir,
      businessUrl,
      device: { nodeId: 'dev-1', pending: false },
      launcher: { commandPath: '/usr/local/bin/icode-teams' },
      resources: { list: async () => [] },
      dispatch: { call: dispatchCall },
    } as unknown as import('../../../../framework/shared/plugin-contracts/client-service.js').ClientPluginConfig, registry)

    const pluginCall: CallClientPlugin = async (componentId, rawInput) => {
      const input = (rawInput ?? {}) as Record<string, unknown>
      if (componentId === 'data-platform') {
        if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
        if (input.action === 'shared-session.queue.status') return { sources: {}, jobs: [], captures: {}, sourceIdentity: { adapterId: 'agent-adapter-chrys', instanceId: '11111111-1111-4111-8111-111111111111' } }
        if (input.action === 'shared-session.capture') return { outcome: 'captured', streamId: 'stream-child-real' }
        if (input.action === 'shared-session.drain') return { remaining: 0, completed: 0, captures: [] }
      }
      if (componentId === 'account-access') {
        if (input.action === 'request-identity') return identity
        if (input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.binding.get') return { latestReadySnapshotRef: undefined }
          if (inner.action === 'project-session.text.read') {
            assert.equal(inner.view, 'qa')
            assert.equal(inner.version, 'text-1')
            return { version: 'text-1', sourceRevision: 1, turns: [{ role: 'user', content: 'continue' }].map((turn, i) => ({ ...turn, turnNumber: i + 1, phase: 'final' })) }
          }
          if (inner.action === 'project-session.get') {
            return {
              hasTextIndex: true, textVersion: 'text-1',
              sessionId: 'ps-real-1',
              streamId: 'stream-real-1',
              title: 'Real AGY Session',
              ownerId: 'user-origin',
              scope: { kind: 'project-session', projectId: 'proj-real' },
              bindingId: 'ps-real-1',
              scopeRevision: 1,
            }
          }
          if (inner.action === 'shared-session.snapshot.get') return { snapshotRef, contributorId: 'user-origin' }
          if (inner.action === 'project-session.list') return { sessions: [] }
          if (inner.action === 'shared-session.source.register') return { ok: true }
          if (inner.action === 'project-session.claim') return { projectId: inner.projectId, streamId: inner.streamId, sessionId: 'ps-child-real' }
          if (inner.action === 'shared-session.derivation.record') {
            recordedDerivation = inner
            return { derivationId: 'drv-real-1', recordedAt: '2026-12-09T11:00:00.000Z' }
          }
        }
      }
      if (componentId === 'project-management' && input.action === 'binding.resolve') {
        return { valid: true, root: workDir }
      }
      if (componentId === 'agent-adapter-agy') {
        const cmd = (input.command ?? input) as Record<string, unknown>
        if (cmd.action === 'adapter.describe') {
          return {
            id: 'agy',
            name: 'Antigravity CLI',
            toolType: 'agy',
            uiBundleId: 'agent-adapter-agy',
            supportStatus: 'supported',
            actions: ['context.capabilities', 'context.start', 'context.verify-session', 'work.session.directory', 'work.session.resume'],
          }
        }
        if (cmd.action === 'context.capabilities') {
          return { contextPackage: true, mechanism: 'business-cli', nativePreparation: false }
        }
        if (cmd.action === 'context.start') {
          return {
            status: 'requested',
            handoff: { kind: 'manual-required', message: '请在终端运行 AGY 并读取上下文包。', instructions: 'agy --cwd ' + workDir },
          }
        }
        if (cmd.action === 'context.verify-session') return { verified: true }
        if (cmd.action === 'work.session.directory') return { sessionId: childSessionId, cwd: workDir }
        if (cmd.action === 'work.session.resume') {
          resumeCalls += 1
          return { status: 'resumed', message: 'AGY 已在终端打开。' }
        }
      }
      if (componentId === 'agent-management') {
        if (input.action === 'session.import.capabilities') {
          return { contractVersion: 1, supported: false, nativeImport: false, reason: 'AGY uses context-package' }
        }
        if (input.action === 'session.export.capabilities') {
          return { format: 'agy-transcript-jsonl', modes: ['full-stream'], source: { nativeOwner: agyOwner, sessionsRoot: join(root, 'agy-brain') } }
        }

        if (typeof input.action === 'string' && input.action.startsWith('context.')) {
          return coordinator.call('session-management', input as unknown as import('@icode-teams/plugin-sdk/foundation/agent-runtime/context-package').ContextPackageCommand, instances, pluginCall)
        }
      }
      throw new Error(`Unexpected plugin call: ${componentId}:${String(input.action)}`)
    }

    await mkdir(join(root, 'agy-brain'), { recursive: true })
    client = new ProjectSessionClient({ dataDir, businessUrl }, fakeMaterializer, () => true)

    const prepared = await client.call({
      action: 'project-session.fork.prepare',
      projectId: 'proj-real',
      sessionId: 'ps-real-1',
      mode: 'qa',
      requestId: 'req-real-ctx-1',
      owner: agyOwner,
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'default', model: 'default' },
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(prepared.stage, 'prepared')

    const afterLoad = await client.call({
      action: 'project-session.fork.load',
      projectId: 'proj-real',
      requestId: 'req-real-ctx-1',
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(afterLoad.stage, 'load-unknown')
    assert.ok(afterLoad.handoff)
    const decision = resolveForkProgress({
      hasPending: true,
      stage: String(afterLoad.stage),
      done: false,
      isFailed: false,
      taskBlocked: false,
      error: '',
      activeFlow: true,
      pollExhausted: false,
      hasHandoff: Boolean(afterLoad.handoff),
    })
    assert.equal(decision.mode, 'unknown')
    assert.equal(decision.autoStep, undefined)

    const cliSource = { owner: agyOwner, sessionId: childSessionId, cwd: workDir }
    const bound = await coordinator.entry({
      componentId: 'session-management',
      requestId: 'req-real-ctx-1',
      source: cliSource,
      operation: 'bind',
    }, instances, pluginCall) as { materials: Array<{ id: string; required: boolean }> }
    for (const material of bound.materials.filter(m => m.required)) {
      let page = await coordinator.entry({
        componentId: 'session-management',
        requestId: 'req-real-ctx-1',
        source: cliSource,
        operation: 'read',
        materialId: material.id,
      }, instances, pluginCall) as { complete: boolean; acknowledge?: string }
      while (!page.complete && page.acknowledge) {
        page = await coordinator.entry({
          componentId: 'session-management',
          requestId: 'req-real-ctx-1',
          source: cliSource,
          operation: 'read',
          materialId: material.id,
          acknowledgedToken: page.acknowledge,
        }, instances, pluginCall) as { complete: boolean; acknowledge?: string }
      }
      assert.equal(page.complete, true)
    }
    await coordinator.entry({
      componentId: 'session-management',
      requestId: 'req-real-ctx-1',
      source: cliSource,
      operation: 'confirm',
    }, instances, pluginCall)

    const afterConfirm = await client.call({
      action: 'project-session.fork.get',
      projectId: 'proj-real',
      requestId: 'req-real-ctx-1',
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(afterConfirm.stage, 'opened')
    assert.equal(afterConfirm.historyLoaded, true)
    assert.equal(afterConfirm.projectSessionId, 'ps-child-real')
    assert.ok(recordedDerivation)
    assert.equal((recordedDerivation as { child: { nativeSessionId: string } }).child.nativeSessionId, childSessionId)

    const afterOpen = await client.call({
      action: 'project-session.fork.open',
      projectId: 'proj-real',
      requestId: 'req-real-ctx-1',
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(afterOpen.stage, 'opened')
    assert.equal(resumeCalls, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Cross-tool data-platform context-package fork into chrys runs prepareNative so target iCode session receives real source history', {
  category: 'unit',
  reason: 'Verifies ProjectSessionClient + ContextPackageCoordinator use native preparation (preflight + bootstrap.create/send/open + read_fixed_context bind/confirm) when forking a Codex snapshot into iCode (chrys), injecting source recentMessages and completing with stage=opened and persisted derivation.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-cross-tool-chrys-native-'))
  try {
    const dataDir = join(root, 'data')
    const workDir = join(root, 'work')
    const snapshotPath = join(root, 'codex-source.jsonl')
    await mkdir(dataDir, { recursive: true })
    await mkdir(workDir, { recursive: true })
    await writeFile(snapshotPath, '{"type":"session_meta"}\n', 'utf8')
    const businessUrl = 'http://127.0.0.1:45840/'
    const serviceBinding = new URL(businessUrl).href
    const serviceBindingId = 'sha256:' + sha256(serviceBinding)
    const identity = { contractVersion: 1 as const, subject: 'owner-1', serviceBindingId }
    const chrysOwner = { adapterId: 'chrys', instanceId: 'icode-local', environment: 'local' as const }
    const childSessionId = '33333333-3333-4333-8333-333333333333'
    const recallMarker = 'RECALL-UNIT-TEST-9001'
    let preflightCalls = 0
    let openedCalls = 0
    let receivedPrompt = ''
    let readerBoundContext = ''
    let recordedDerivation: Record<string, unknown> | undefined
    const snapshotRef = {
      provider: 'data-platform-server',
      snapshotId: 'snap-codex-1',
      bindingId: 'ps-codex-1',
      scopeRevision: 1,
      streamId: 'stream-codex-1',
      sourceRevision: 1,
      root: { kind: 'page', sha256: 'a'.repeat(64), sizeBytes: 24 },
      descriptor: {
        selection: 'entire-session',
        complete: true,
        checkpoint: 'b'.repeat(32),
        native: {
          format: 'codex-rollout-jsonl',
          schemaVersion: 1,
          sessionId: '11111111-1111-4111-8111-111111111111',
          checkpoint: 'b'.repeat(32),
          bytes: 24,
        },
        source: { cwd: '/linux/source/repo', turnCounter: 2 },
      },
    }
    const fakeMaterializer = {
      async prepare() {
        return {
          state: 'ready' as const,
          requestId: 'req-cross-chrys-1',
          snapshot: { path: snapshotPath, metadata: { ...snapshotRef.descriptor.native, sha256: 'a'.repeat(64) } },
          source: { snapshotId: 'snap-codex-1', streamId: 'stream-codex-1', contributorId: 'member-linux', deviceId: 'linux-1', cwd: '/linux/source/repo' },
          snapshotRef,
        }
      },
    } as unknown as SessionMaterializer

    const registry = new AgentAdapterRegistry(['agent-adapter-icode'])
    const coordinator = new ContextPackageCoordinator(
      {
        dataDir,
        businessUrl,
        device: { nodeId: 'dev-win-1', pending: false },
        launcher: { commandPath: '/usr/local/bin/icode-teams' },
        dispatch: {
          call: async (componentId: string, input: unknown) => {
            const cmd = input as Record<string, unknown>
            if (componentId === 'session-management' && cmd.action === 'context.authorize') {
              return client.call(cmd, pluginCall)
            }
            if (componentId === 'project-management' && (cmd.action === 'launch.directory-resolve' || cmd.action === 'launch.directory-verify')) {
              return { contractVersion: 1, subject: identity.subject, valid: true, root: workDir, binding: { bindingId: 'bind-1', revision: 1 } }
            }
            throw new Error(`Unexpected dispatch: ${componentId}:${String(cmd.action)}`)
          },
        },
      } as unknown as import('../../../../framework/shared/plugin-contracts/client-service.js').ClientPluginConfig,
      registry,
    )
    const instances = [{ owner: chrysOwner, name: 'iCode', selected: true, installation: { id: 'icode-local', entry: 'icode-local', version: '1.0.0' } }] as unknown as import('@icode-teams/plugin-sdk/foundation/agent-runtime/native-session').SessionInstance[]

    let client!: ProjectSessionClient
    let activeReaderEndpoint: { url: string; token: string } | undefined
    const pluginCall: CallClientPlugin = async (componentId, raw) => {
      const input = raw as Record<string, unknown>
      if (componentId === 'data-platform') {
        if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
        if (input.action === 'shared-session.queue.status') return { sources: {}, jobs: [], captures: {}, sourceIdentity: { adapterId: 'agent-adapter-chrys', instanceId: '11111111-1111-4111-8111-111111111111' } }
        if (input.action === 'shared-session.capture') return { outcome: 'captured', streamId: 'stream-child-icode' }
        if (input.action === 'shared-session.drain') return { remaining: 0, completed: 0, captures: [] }
      }
      if (componentId === 'account-access') {
        if (input.action === 'request-identity') return identity
        if (input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.binding.get') return { latestReadySnapshotRef: undefined }
          if (inner.action === 'project-session.text.read') {
            assert.equal(inner.view, 'qa')
            assert.equal(inner.version, 'text-1')
            return { version: 'text-1', sourceRevision: 1, turns: [
              { role: 'user', content: `请记住核验暗号 ${recallMarker} 并写入 agt06-recall-note.txt` },
              { role: 'assistant', content: `已记录 ${recallMarker}` },
            ].map((turn, i) => ({ ...turn, turnNumber: i + 1, phase: 'final' })) }
          }
          if (inner.action === 'project-session.get') {
            return {
              hasTextIndex: true, textVersion: 'text-1',
              sessionId: 'ps-codex-1',
              scope: { kind: 'project-session', projectId: 'proj-cross' },
              bindingId: 'ps-codex-1',
              scopeRevision: 1,
              streamId: 'stream-codex-1',
              ownerId: 'member-linux',
              title: 'Codex source session',
              identity: { adapterId: 'agent-adapter-codex', instanceId: 'linux-1', nativeSessionId: '11111111-1111-4111-8111-111111111111', workspaceId: 'ws-1' },
              latestReadySnapshotRef: snapshotRef,
            }
          }
          if (inner.action === 'shared-session.snapshot.get') {
            return { snapshotRef, contributorId: 'member-linux' }
          }
          if (inner.action === 'project-session.list') {
            return { sessions: [] }
          }
          if (inner.action === 'shared-session.source.register') {
            return { ok: true }
          }
          if (inner.action === 'project-session.claim') {
            return { projectId: inner.projectId, streamId: inner.streamId, sessionId: 'ps-child-icode' }
          }
          if (inner.action === 'shared-session.derivation.record') {
            recordedDerivation = inner
            return { derivationId: 'drv-cross-1', recordedAt: '2026-12-15T12:00:00.000Z' }
          }
        }
      }
      if (componentId === 'project-management' && input.action === 'binding.resolve') {
        return { valid: true, root: workDir }
      }
      if (componentId === 'agent-adapter-icode') {
        const cmd = (input.command ?? input) as Record<string, unknown>
        if (cmd.action === 'adapter.describe') {
          return {
            id: 'chrys',
            toolType: 'icode',
            name: 'iCode',
            nativeSessions: true,
            uiBundleId: 'agent-adapter-icode',
            supportStatus: 'supported',
            actions: ['context.capabilities', 'context.verify-preparation-session', 'context.verify-session', 'work.preflight', 'work.bootstrap.create', 'work.bootstrap.send', 'work.bootstrap.open', 'work.bootstrap.inspect', 'work.bootstrap.abort'],
          }
        }
        if (cmd.action === 'context.verify-preparation-session' || cmd.action === 'context.verify-session') {
          return { verified: true }
        }
        if (cmd.action === 'context.capabilities') {
          return { contextPackage: true, mechanism: 'business-cli', nativePreparation: true }
        }
        if (cmd.action === 'work.preflight') {
          preflightCalls += 1
          return {
            status: 'ready',
            requestSha256: 'd'.repeat(64),
            configurationProof: { roleFingerprint: 'role-fp', modelFingerprint: 'model-fp' },
          }
        }
        if (cmd.action === 'work.bootstrap.create') {
          activeReaderEndpoint = cmd.reader as { url: string; token: string }
          const sessionDir = join(root, 'icode-sessions', childSessionId)
          await mkdir(sessionDir, { recursive: true })
          await writeFile(join(sessionDir, 'session.json'), JSON.stringify({ meta: { id: childSessionId, primary_cwd: workDir, title: 'Forked iCode Session' }, state: { messages: [] } }), 'utf8')
          return { stage: 'created', sessionId: childSessionId }
        }
        if (cmd.action === 'work.bootstrap.send') {
          receivedPrompt = String(cmd.prompt ?? '')
          assert.ok(activeReaderEndpoint)
          let rpcId = 0
          const postReader = async (args: Record<string, unknown>) => {
            const res = await fetch(activeReaderEndpoint!.url, {
              method: 'POST',
              headers: { 'content-type': 'application/json', authorization: `Bearer ${activeReaderEndpoint!.token}` },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: ++rpcId,
                method: 'tools/call',
                params: { name: 'read_fixed_context', arguments: args },
              }),
            })
            assert.equal(res.status, 200)
            const envelope = await res.json() as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } }
            if (envelope.error) throw new Error(envelope.error.message ?? 'reader RPC failed')
            return JSON.parse(envelope.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
          }
          const bound = await postReader({ operation: 'bind' })
          assert.equal(bound.mode, 'inline')
          const pages = bound.pages as Array<{ materialId: string; text: string; acknowledge: string }>
          assert.equal(pages.length, 1)
          assert.equal(pages[0]!.materialId, 'business-context')
          readerBoundContext = pages[0]!.text
          const confirmed = await postReader({
            operation: 'confirm',
            acknowledgements: { 'business-context': pages[0]!.acknowledge },
          })
          assert.equal(confirmed.context, 'loaded')
          return { stage: 'prepared', sessionId: childSessionId }
        }
        if (cmd.action === 'work.bootstrap.open') {
          openedCalls += 1
          return { stage: 'opened', sessionId: childSessionId }
        }
      }
      if (componentId === 'agent-management') {
        if (input.action === 'session.import.capabilities') {
          return { contractVersion: 1, supported: true, nativeImport: true, format: 'icode-session-json' }
        }
        if (input.action === 'session.export.capabilities') {
          return { format: 'icode-session-json', modes: ['full-stream'], source: { nativeOwner: chrysOwner, sessionsRoot: join(root, 'icode-sessions') } }
        }
        if (input.action === 'session.snapshot.inspect') {
          return { format: 'icode-session-json', schemaVersion: 1, sessionId: childSessionId, checkpoint: 'e'.repeat(32), cwd: workDir, title: 'Forked iCode Session', turnCounter: 1, compatible: true }
        }

        if (typeof input.action === 'string' && input.action.startsWith('context.')) {
          return coordinator.call('session-management', input as unknown as import('@icode-teams/plugin-sdk/foundation/agent-runtime/context-package').ContextPackageCommand, instances, pluginCall)
        }
      }
      throw new Error(`Unexpected plugin call: ${componentId}:${String(input.action)}`)
    }

    await mkdir(join(root, 'icode-sessions'), { recursive: true })
    client = new ProjectSessionClient({ dataDir, businessUrl }, fakeMaterializer, () => true)

    const prepared = await client.call({
      action: 'project-session.fork.prepare',
      projectId: 'proj-cross',
      sessionId: 'ps-codex-1',
      mode: 'qa',
      requestId: 'req-cross-chrys-1',
      owner: chrysOwner,
      directory: { bindingId: 'bind-1', expectedRevision: 1 },
      configuration: { role: 'default', model: 'deepseek-flash' },
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(prepared.forkMode, 'context-package')
    assert.equal(prepared.stage, 'prepared')

    const loaded = await client.call({
      action: 'project-session.fork.load',
      projectId: 'proj-cross',
      requestId: 'req-cross-chrys-1',
      expectedIdentity: identity,
    }, pluginCall) as Record<string, unknown>
    assert.equal(loaded.forkMode, 'context-package')
    assert.equal(loaded.stage, 'opened')
    assert.equal(loaded.historyLoaded, true)
    assert.equal((loaded.native as { sessionId: string }).sessionId, childSessionId)
    assert.equal(loaded.projectSessionId, 'ps-child-icode')
    assert.equal(preflightCalls, 1)
    assert.equal(openedCalls, 1)
    assert.match(receivedPrompt, /跨工具共享的源会话历史/)
    assert.match(readerBoundContext, new RegExp(recallMarker))
    assert.ok(recordedDerivation)
    assert.equal((recordedDerivation as { child: { nativeSessionId: string } }).child.nativeSessionId, childSessionId)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('P0 #3: ProjectSessionClient.assign and assignment.get work for claude-code, agy, pi, and dsh even when sessionsRoot is an absolute path', {
  category: 'unit',
  reason: 'Verifies non-chrys/non-codex adapters with absolute sessionsRoot never trigger iCode <root>/<id>/session.json lookup or stagedFileExport.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-p0-assign-multi-'))
  try {
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { recursive: true })
    const businessUrl = 'http://127.0.0.1:45840/'
    const serviceBinding = new URL(businessUrl).href
    const serviceBindingId = 'sha256:' + sha256(serviceBinding)
    const identity = { contractVersion: 1 as const, subject: 'user-assign', serviceBindingId }
    const sharedCaptureCalls: Array<{ adapterId: string; sessionId: string; workspaceId: string }> = []

    const client = new ProjectSessionClient({ dataDir, businessUrl }, new SessionMaterializer(dataDir), () => true)
    const adapters = [
      { adapterId: 'claude-code', format: 'claude-session-jsonl', sessionId: '44444444-4444-4444-8444-444444444444' },
      { adapterId: 'agy', format: 'agy-transcript-jsonl', sessionId: '55555555-5555-4555-8555-555555555555' },
      { adapterId: 'pi', format: 'pi-session-jsonl', sessionId: '66666666-6666-4666-8666-666666666666' },
      { adapterId: 'dsh', format: 'dsh-session-jsonl-zstd', sessionId: '77777777-7777-4777-8777-777777777777' },
    ] as const

    for (const item of adapters) {
      const sessionsRoot = join(root, `${item.adapterId}-sessions`)
      await mkdir(sessionsRoot, { recursive: true })
      const owner = { adapterId: item.adapterId, instanceId: item.adapterId, environment: 'local' as const }
      const call: CallClientPlugin = async (componentId, rawInput) => {
        const input = (rawInput ?? {}) as Record<string, unknown>
        if (componentId === 'data-platform') {
          if (input.action === 'collection.context.get') return { consentEnabled: true, repositories: [] }
          if (input.action === 'shared-session.queue.status') return { sources: {}, jobs: [], captures: {}, sourceIdentity: { adapterId: 'agent-adapter-chrys', instanceId: '11111111-1111-4111-8111-111111111111' } }
          if (input.action === 'shared-session.capture') {
            const nativeOwner = input.nativeOwner as { adapterId: string }
            sharedCaptureCalls.push({
              adapterId: nativeOwner.adapterId,
              sessionId: String(input.sessionId),
              workspaceId: String(input.workspaceId),
            })
            return { outcome: 'captured', streamId: `stream-${item.adapterId}` }
          }
          if (input.action === 'shared-session.drain') return { remaining: 0, completed: 0, captures: [] }
        }
        if (componentId === 'account-access') {
          if (input.action === 'request-identity') return identity
          if (input.action === 'invoke-bound') {
            const inner = input.input as Record<string, unknown>
            if (inner.action === 'project-session.list') return { sessions: [] }
            if (inner.action === 'shared-session.source.register') return { ok: true }
            if (inner.action === 'shared-session.binding.get') return { latestReadySnapshotRef: undefined }
            if (inner.action === 'project-session.claim') {
              return { projectId: inner.projectId, streamId: inner.streamId, sessionId: `ps-${item.adapterId}` }
            }
          }
        }
        if (componentId === 'agent-management' && input.action === 'session.export.capabilities') {
          return { format: item.format, modes: ['full-stream'], source: { nativeOwner: owner, sessionsRoot } }
        }
        throw new Error(`Unexpected call: ${componentId}:${String(input.action)}`)
      }

      const assigned = await client.call({
        action: 'project-session.assign',
        projectId: 'proj-multi',
        sessionId: item.sessionId,
        nativeOwner: owner,
        expectedIdentity: identity,
      }, call) as { bindingId: string }
      assert.equal(assigned.bindingId, `ps-${item.adapterId}`)

      const lookedUp = await client.call({
        action: 'project-session.assignment.get',
        sessionId: item.sessionId,
        nativeOwner: owner,
        expectedIdentity: identity,
      }, call) as { bindingId: string } | null
      assert.equal(lookedUp?.bindingId, `ps-${item.adapterId}`)
    }

    assert.equal(sharedCaptureCalls.length, 4)
    assert.deepEqual(sharedCaptureCalls.map(c => c.adapterId), ['claude-code', 'agy', 'pi', 'dsh'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function adapterSamples(root: string) {
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  const now = '2026-12-09T12:00:00.000Z'

  const agyFile = join(root, 'agy.jsonl')
  await writeFile(agyFile, [
    JSON.stringify({ type: 'agy_export_header', schemaVersion: 1, sessionId: '11111111-1111-4111-8111-111111111111', cwd, title: 'AGY test' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER', created_at: now, content: 'hello agy' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: now, content: 'hi from agy', model: 'gemini-2.5-pro', input_tokens: 10, output_tokens: 5 }),
  ].join('\n') + '\n', 'utf8')

  const claudeFile = join(root, 'claude.jsonl')
  await writeFile(claudeFile, [
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, sessionId: '22222222-2222-4222-8222-222222222222', cwd, timestamp: now, message: { role: 'user', content: 'hello claude' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: '22222222-2222-4222-8222-222222222222', cwd, timestamp: now, message: { id: 'msg_1', role: 'assistant', model: 'deepseek-flash', content: [{ type: 'text', text: 'hi from claude' }], usage: { input_tokens: 12, output_tokens: 4 } } }),
  ].join('\n') + '\n', 'utf8')

  const opencodeFile = join(root, 'opencode.json')
  await writeFile(opencodeFile, JSON.stringify({
    info: {
      id: 'ses_v245_test',
      directory: cwd,
      title: 'OpenCode v2.4.5',
      version: '2.4.5',
      model: { providerID: 'deepseek', id: 'deepseek-flash', variant: 'default' },
      time: { created: Date.parse(now), updated: Date.parse(now) },
    },
    messages: [
      { info: { id: 'msg_01', role: 'user', time: { created: Date.parse(now) } }, content: [{ type: 'text', text: 'hello opencode' }] },
      {
        info: {
          id: 'msg_02',
          role: 'assistant',
          agent: 'build',
          model: { providerID: 'deepseek', id: 'deepseek-flash' },
          time: { created: Date.parse(now), completed: Date.parse(now) },
          tokens: { input: 20, output: 10 },
        },
        content: [{ type: 'text', text: 'hi from opencode' }],
      },
    ],
  }), 'utf8')

  const codexSessionsRoot = join(root, 'rollouts')
  const dateDir = join(codexSessionsRoot, '2026', '12', '09')
  await mkdir(dateDir, { recursive: true })
  const codexFile = join(dateDir, 'rollout-2026-12-09T12-00-00-33333333-3333-4333-8333-333333333333.jsonl')
  const codexRaw = [
    JSON.stringify({ timestamp: now, type: 'session_meta', payload: { id: '33333333-3333-4333-8333-333333333333', cwd } }),
    JSON.stringify({ timestamp: now, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello codex' }] } }),
    JSON.stringify({ timestamp: now, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hi from codex' }] } }),
  ].join('\n') + '\n'
  await writeFile(codexFile, codexRaw, 'utf8')

  const piFile = join(root, 'pi.jsonl')
  await writeFile(piFile, [
    JSON.stringify({ type: 'session', version: 3, id: '44444444-4444-4444-8444-444444444444', timestamp: now, cwd }),
    JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: now, message: { role: 'user', content: [{ type: 'text', text: 'hello pi' }] } }),
    JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: now, message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', content: [{ type: 'text', text: 'hi from pi' }], usage: { input: 8, output: 3 } } }),
  ].join('\n') + '\n', 'utf8')

  const dshFile = join(root, 'dsh.v4.jsonl.zstd')
  const dshLines = [
    JSON.stringify({ type: 'session', version: 4, id: 'session-55555555-5555-4555-8555-555555555555', createdAt: Date.parse(now), cwd }),
    JSON.stringify({ type: 'user/message', time: Date.parse(now), data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello dsh' }] } }),
    JSON.stringify({ type: 'assistant/message', time: Date.parse(now), data: { message: { source: { provider: 'deepseek-official', model: 'deepseek-flash' }, content: [{ type: 'text', text: 'hi from dsh' }], usage: { inputTokens: 15, outputTokens: 5 } } } }),
  ].join('\n') + '\n'
  await writeFile(dshFile, zstdCompressSync(Buffer.from(dshLines, 'utf8')))
  return { cwd, agyFile, claudeFile, opencodeFile, codexSessionsRoot, codexFile, codexRaw, piFile, dshFile }
}

caseTest('All 6 non-iCode adapter extractors emit versioned sourceFormat accepted by server checkedSessionPut (plus OpenCode v2.4.5 nested model & Codex checkpoint verify)', {
  category: 'unit',
  reason: 'Regression for real-CLI E2E P0 finding where AGY, Claude Code, and OpenCode emitted unversioned sourceFormat rejected by server ingest.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-all-adapters-ingest-'))
  try {
    const { cwd, agyFile, claudeFile, opencodeFile, codexFile, codexRaw, piFile, dshFile } = await adapterSamples(root)
    const extracted = [
      await extractAgySnapshot(agyFile),
      await extractClaudeSnapshot(claudeFile),
      await extractOpenCodeSnapshot(opencodeFile),
      await extractCodexSnapshot(codexFile),
      await extractPiSnapshot(piFile),
      await extractDshSnapshot(dshFile),
    ]

    assert.deepEqual(
      extracted.map(item => [item.index.agentTool, item.index.sourceFormat]),
      [
        ['agy', 'agy-transcript-jsonl/v1'],
        ['claude-code', 'claude-session-jsonl/v1'],
        ['opencode', 'opencode-session-json/v1'],
        ['codex', 'codex-rollout-jsonl/v1'],
        ['pi', 'pi-session-jsonl/v3'],
        ['dsh', 'dsh-session-jsonl-zstd/v1'],
      ],
    )

    const openCodeExtracted = extracted[2]!
    assert.equal(openCodeExtracted.index.modelProvider, 'deepseek')
    assert.equal(openCodeExtracted.index.modelId, 'deepseek-flash')

    for (const item of extracted) {
      const validated = checkedSessionPut({
        schema: 'session/1.0',
        sessionId: item.index.sessionId,
        agentTool: item.index.agentTool,
        sourceFormat: item.index.sourceFormat,
        generation: 0,
        sequence: 1,
        contentHash: item.index.contentHash,
        meta: {
          schemaVersion: item.index.schemaVersion,
          turnCount: item.index.turnCount,
          messageCount: item.index.messageCount,
          totalTokens: item.index.totalTokens,
          ...(item.index.title ? { title: item.index.title } : {}),
          ...(item.index.modelProvider ? { modelProvider: item.index.modelProvider } : {}),
          ...(item.index.modelId ? { modelId: item.index.modelId } : {}),
          ...(item.index.createdAt ? { createdAt: item.index.createdAt } : {}),
          ...(item.index.updatedAt ? { updatedAt: item.index.updatedAt } : {}),
        },
        turns: item.turns,
        snapshot: { sha256: item.index.contentHash, size: 128 },
      }, 'user-e2e')
      assert.equal(validated.agentTool, item.index.agentTool)
      assert.equal(validated.sourceFormat, item.index.sourceFormat)
    }

    const codexBuf = Buffer.from(codexRaw, 'utf8')
    const codexSha = sha256(codexBuf)
    await assert.rejects(
      verifyCodexSnapshot(codexFile, {
        schemaVersion: 1,
        sessionId: '33333333-3333-4333-8333-333333333333',
        cwd,
        bytes: codexBuf.length,
        sha256: codexSha,
        checkpoint: '00000000000000000000000000000000',
      }),
      /digest-mismatch/,
    )
    const okVerify = await verifyCodexSnapshot(codexFile, {
      schemaVersion: 1,
      sessionId: '33333333-3333-4333-8333-333333333333',
      cwd,
      bytes: codexBuf.length,
      sha256: codexSha,
      checkpoint: codexSha.slice(0, 32),
    })
    assert.equal(okVerify.ok, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('MultiAgentCaptureRunner caches sources beyond the 15-min M5 eviction window, gates local-root adapters by stat, throttles idle remote adapters, enforces 4B baseline, and refreshes immediately on explicit invalidation', {
  category: 'unit',
  reason: 'Verifies Task 2 zero steady-state fan-out beyond the 15-min plugin idle eviction window (6h default source cache + local directory stat gate + idle non-local throttle), immediate refresh on invalidateSourcesCache()/manual sync, and 4B historical baseline filtering.',
  timeout: 30_000,
}, async () => {
  assert.equal(DEFAULT_SOURCES_CACHE_TTL_MS, 6 * 60 * 60_000, '默认源缓存 TTL 须远大于宿主 15 分钟插件空闲淘汰窗口')
  assert.equal(DEFAULT_IDLE_LIST_TTL_MS, 6 * 60 * 60_000, '默认无本地目录适配器节流窗口须与源缓存对齐，避免 15 分钟静默唤醒')
  const root = await mkdtemp(join(tmpdir(), 'teams-multi-agent-cache-'))
  try {
    const dataDir = join(root, 'data')
    const codexRoot = join(root, 'codex-sessions')
    const dayDir = join(codexRoot, '2026', '12', '14')
    await mkdir(dataDir, { recursive: true })
    await mkdir(dayDir, { recursive: true })
    const oldFile = join(dayDir, 'rollout-old.jsonl')
    const newFile = join(dayDir, 'rollout-new.jsonl')
    await writeFile(oldFile, '{"session":"old"}\n')
    await writeFile(newFile, '{"session":"new"}\n')

    let nowMs = 1_797_229_200_000
    const baselineMs = nowMs - 10_000
    const logger = { info() {}, warn() {}, error() {} }
    const capture = new CapturePipeline({ dataDir, logger, consent: () => true })
    await capture.initialize()

    const runner = new MultiAgentCaptureRunner({
      dataDir,
      capture,
      logger,
      consent: () => true,
      probeLocalRoots: true,
      now: () => nowMs,
    })

    const codexOwner = { adapterId: 'codex', instanceId: 'codex-1', environment: 'local' as const }
    const opencodeOwner = { adapterId: 'opencode', instanceId: 'opencode-1', environment: 'local' as const }
    const piOwner = { adapterId: 'pi', instanceId: 'pi-1', environment: 'local' as const }
    let includePiSource = false
    let sourcesCalls = 0
    let capabilitiesCalls = 0
    const listCalls: Record<string, number> = { codex: 0, opencode: 0, pi: 0 }
    const receivedModifiedAfter: number[] = []
    let codexItems: Array<{ sessionId: string; watermark: string; updatedAtMs: number }> = [
      { sessionId: 'sess-historical', watermark: 'wm-old-1', updatedAtMs: baselineMs - 60_000 },
      { sessionId: 'sess-fresh', watermark: 'wm-new-1', updatedAtMs: baselineMs + 5_000 },
    ]
    const payloadBySession: Record<string, Buffer> = {
      'sess-historical': Buffer.from('{"session":"historical-continued"}\n'),
      'sess-fresh': Buffer.from('{"session":"fresh"}\n'),
    }

    const call: CallClientPlugin = async (componentId, rawInput) => {
      if (componentId === 'account-access' && (rawInput as { action: string }).action === 'request-identity') {
        return { contractVersion: 1, subject: 'test-owner', serviceBindingId: 'sha256:' + '1'.repeat(64) }
      }
      assert.equal(componentId, 'agent-management')
      const input = (rawInput ?? {}) as Record<string, unknown>
      const action = String(input.action)
      if (action === 'session.capture.sources') {
        sourcesCalls += 1
        return {
          sources: [
            { owner: codexOwner, adapterName: 'Codex', canonicalToolId: 'codex', snapshotFormats: ['codex-rollout-jsonl'], supportsExport: true, supportsImport: true, sessionIdFormat: 'uuid' },
            { owner: opencodeOwner, adapterName: 'OpenCode', canonicalToolId: 'opencode', snapshotFormats: ['opencode-session-json'], supportsExport: true, supportsImport: false, sessionIdFormat: 'opaque' },
            ...(includePiSource
              ? [{ owner: piOwner, adapterName: 'Pi', canonicalToolId: 'pi', snapshotFormats: ['pi-session-jsonl'], supportsExport: true, supportsImport: false, sessionIdFormat: 'opaque' }]
              : []),
          ],
        }
      }
      if (action === 'session.export.capabilities') {
        capabilitiesCalls += 1
        const owner = input.owner as { adapterId: string }
        if (owner.adapterId === 'codex') {
          return { format: 'codex-rollout-jsonl', modes: ['full-stream'], source: { nativeOwner: codexOwner, sessionsRoot: codexRoot } }
        }
        return { format: `${owner.adapterId}-session-json`, modes: ['full-stream'], source: { nativeOwner: owner } }
      }
      if (action === 'session.capture.list') {
        const owner = input.owner as { adapterId: string }
        listCalls[owner.adapterId] = (listCalls[owner.adapterId] ?? 0) + 1
        if (typeof input.modifiedAfterMs === 'number') receivedModifiedAfter.push(input.modifiedAfterMs)
        return { items: owner.adapterId === 'codex' ? codexItems : [] }
      }
      if (action === 'session.export.open') {
        return { handle: `hdl:${String(input.sessionId)}` }
      }
      if (action === 'session.export.read') {
        const sessionId = String(input.handle).slice('hdl:'.length)
        const bytes = payloadBySession[sessionId]!
        return {
          offset: 0,
          nextOffset: bytes.length,
          data: bytes.toString('base64'),
          done: true,
          metadata: {
            format: 'codex-rollout-jsonl',
            schemaVersion: 1,
            sessionId,
            checkpoint: `sha256:${sha256(bytes)}`,
            sha256: sha256(bytes),
            bytes: bytes.length, turnCounter: 1,
            completeness: 'saved-native-state',
            history: 'current-saved-branch',
          },
        }
      }
      if (action === 'session.export.close') return { closed: true }
      if (action === 'session.snapshot.extract') {
        const raw = await readFile(String(input.filePath))
        const text = raw.toString('utf8')
        const sessionId = text.includes('historical') ? 'sess-historical' : 'sess-fresh'
        return {
          index: {
            sessionId,
            agentTool: 'codex',
            sourceFormat: 'codex-rollout-jsonl/v1',
            contentHash: sha256(raw),
            createdAt: '2026-12-14T06:00:00.000Z',
            updatedAt: '2026-12-14T06:05:00.000Z',
            schemaVersion: 1,
            turnCount: 1,
            messageCount: 2,
            totalTokens: 100,
          },
          turns: [],
          eventsPage: { events: [], firstSequence: 0, lastSequence: 0, unparsedCount: 0, gapCount: 0, completeness: 'complete' },
          domainTurnsPage: { turns: [], touchedFiles: [] },
        }
      }
      throw new Error(`Unexpected action: ${action}`)
    }

    const capturedSessionIds: string[] = []
    const admitUnits = async (units: EnqueueRequest[]) => {
      for (const unit of units) {
        if (unit.kind === 'session' && unit.sessionId) capturedSessionIds.push(unit.sessionId)
      }
      return true
    }

    const pass1 = await runner.runPass({ call, admitUnits, passiveAutoScan: true, autoCollectSinceMs: baselineMs })
    assert.equal(sourcesCalls, 1)
    assert.equal(capabilitiesCalls, 2)
    assert.equal(listCalls.codex, 1)
    assert.equal(listCalls.opencode, 1)
    assert.equal(pass1.sourcesFromCache, false)
    assert.equal(pass1.skippedByBaseline, 1, '历史旧会话（updatedAtMs <= baselineMs）默认跳过不补采')
    assert.equal(pass1.captured, 1)
    assert.deepEqual(capturedSessionIds, ['sess-fresh'])
    assert.ok(receivedModifiedAfter.every(value => value === baselineMs), '应向适配器透传 modifiedAfterMs')

    nowMs += 17 * 60_000
    const pass2 = await runner.runPass({ call, admitUnits, passiveAutoScan: true, autoCollectSinceMs: baselineMs })
    assert.equal(sourcesCalls, 1, '15–17 分钟空闲淘汰窗口内不得因源缓存过期而重新唤醒 agent-management')
    assert.equal(capabilitiesCalls, 2, 'capabilities 只探测一次')
    assert.equal(listCalls.codex, 1, '本地目录 stat 未变化时不得跨 Worker 调用 codex')
    assert.equal(listCalls.opencode, 1, '无本地目录的空闲适配器在 17 分钟窗口内不得静默唤醒 agent-management')
    assert.equal(pass2.sourcesFromCache, true)
    assert.equal(pass2.skippedByLocalStat, 1)
    assert.equal(pass2.skippedByIdleThrottle, 1)
    assert.deepEqual(pass2.capturedAdapterIds, [])
    assert.deepEqual(pass2.failures, [])

    nowMs += 60_000
    await writeFile(oldFile, '{"session":"old","turn":2}\n')
    codexItems = [
      { sessionId: 'sess-historical', watermark: 'wm-old-2', updatedAtMs: baselineMs + 120_000 },
      { sessionId: 'sess-fresh', watermark: 'wm-new-1', updatedAtMs: baselineMs + 5_000 },
    ]
    const pass3 = await runner.runPass({ call, admitUnits, passiveAutoScan: true, autoCollectSinceMs: baselineMs })
    assert.equal(sourcesCalls, 1, '仍命中 sources 缓存')
    assert.equal(listCalls.codex, 2, '本地目录文件变化后立即触发 codex 采集')
    assert.equal(listCalls.opencode, 1, '未变化的 opencode 不受影响')
    assert.equal(pass3.captured, 1)
    assert.deepEqual(capturedSessionIds, ['sess-fresh', 'sess-historical'], '老会话续聊后自动纳入采集')

    const pass4 = await runner.runPass({ call, admitUnits, passiveAutoScan: false, forceRefreshSources: true })
    assert.equal(sourcesCalls, 2, '显式 flush/sync.trigger 立即刷新 sources 缓存')
    assert.equal(pass4.sourcesFromCache, false)

    includePiSource = true
    runner.invalidateSourcesCache()
    const pass5 = await runner.runPass({ call, admitUnits, passiveAutoScan: true, autoCollectSinceMs: baselineMs })
    assert.equal(sourcesCalls, 3, 'invalidateSourcesCache() 后立即重新探测 sources')
    assert.equal(pass5.sourcesFromCache, false)
    assert.equal(listCalls.pi, 1, '新安装的适配器源在缓存失效后立即被感知')
    assert.deepEqual(pass5.failures, [])
    assert.equal(pass5.sourcesProbed, true)

    nowMs += DEFAULT_SOURCES_CACHE_TTL_MS + 1
    const pass6 = await runner.runPass({ call, admitUnits, passiveAutoScan: true, autoCollectSinceMs: baselineMs })
    assert.equal(sourcesCalls, 4, '超过 6 小时默认缓存窗口后自动重新探测 sources')
    assert.equal(pass6.sourcesFromCache, false)
    codexItems = [{ sessionId: 'sess-fresh', watermark: 'changed', updatedAtMs: nowMs }]
    let opens = 0
    const deniedCall: CallClientPlugin = async (id, value) => {
      if ((value as { action: string }).action === 'session.export.open') {
        opens++
        throw new Error(opens === 1 ? 'unsafe-path: filesystem ownership or permissions' : 'permission-denied: access refused')
      }
      return call(id, value)
    }
    runner.invalidateSourcesCache()
    const retry = (manual = false) => runner.runPass({ call: deniedCall, admitUnits, passiveAutoScan: !manual, forceRefreshSources: manual })
    assert.equal((await retry()).failures.length, 1)
    assert.equal((await retry()).failures.length, 1, 'deferred failures remain visible')
    assert.equal(opens, 1)
    codexItems[0]!.watermark = 'newer'
    await retry()
    assert.equal(opens, 2)
    assert.equal((await retry()).failures.length, 1)
    assert.equal(opens, 2, 'permission-denied also defers unchanged sources')
    await retry(true)
    assert.equal(opens, 3)
    nowMs += 15 * 60_000
    await retry()
    assert.equal(opens, 4)

    runner.invalidateSourcesCache()
    let starts = 0
    const failingList: CallClientPlugin = async (id, value) => {
      const request = value as { action: string; owner?: { adapterId: string } }
      if (request.action === 'session.capture.list' && request.owner?.adapterId === 'opencode') {
        starts++
        throw new Error('native server failed to start')
      }
      return call(id, value)
    }
    const list = (manual = false) => runner.runPass({ call: failingList, admitUnits, passiveAutoScan: !manual, forceRefreshSources: manual })
    await list()
    await list()
    assert.ok((await list()).failures.some(item => item.adapterId === 'opencode' && item.reason === 'native server failed to start'))
    assert.equal(starts, 2)
    await list(true)
    assert.equal(starts, 3)
    nowMs += 15 * 60_000
    await list()
    assert.equal(starts, 4)
    runner.invalidateSourcesCache()
    await list()
    assert.equal(starts, 5)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('All seven native formats publish project Q&A before snapshot delivery and share one native payload across reporting and project reads', {
  category: 'harness',
  reason: 'Uses generated on-disk samples, a synthetic account and project binding, a private database schema and loopback object storage.',
  timeout: 120_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-seven-adapters-'))
  const fixture = await sharedSessionFixture()
  const smSchema = `session_mgmt_${randomUUID().replaceAll('-', '')}`
  const smAdmin = new Pool({ connectionString: testPgOptions().url, max: 1 })
  await smAdmin.query(`CREATE SCHEMA "${smSchema}"`)
  const smPool = new Pool({ connectionString: testPgOptions().url, max: 4, options: `-c search_path=${smSchema}` })
  const smDatabase: PluginDatabase = {
    dialect: 'postgres',
    schema: smSchema,
    async query<Row>(sql: string, params?: unknown[]) {
      const r = await smPool.query(sql, params)
      return { rows: r.rows as Row[], rowCount: r.rowCount }
    },
    async transaction<T>(body: (tx: PluginDatabaseTransaction) => Promise<T>): Promise<T> {
      const client = await smPool.connect()
      try {
        await client.query('BEGIN')
        const r = await body({
          dialect: 'postgres',
          schema: smSchema,
          async query<Row>(sql: string, params?: unknown[]) {
            const r = await client.query(sql, params)
            return { rows: r.rows as Row[], rowCount: r.rowCount }
          },
        })
        await client.query('COMMIT')
        return r
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  }
  const carrier = observedTestContext('seven-session-formats')
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'BUNDLE_VERSION')
  try {
    Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0-test' })
    const { default: setupDataPlatform } = await import('../../../domain/data-platform/src/service/index.js')
    const { default: setupSessionManagement } = await import('../../../domain/session-management/src/service/index.js')
    await setupDataPlatform(carrier.context, { dataDir: root, database: fixture.database, objectStorage: fixture.storage })
    await setupSessionManagement(carrier.context, { dataDir: join(root, 'sm'), database: smDatabase })
    const dpServer = carrier.context.get('data-platform-server') as {
      call(value: unknown, principal?: { subject: string }, peer?: (component: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<unknown>
    }
    const smServer = carrier.context.get('session-management-server') as {
      call(value: unknown, principal?: { subject: string }, peer?: (component: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<unknown>
    }
    const identity = { contractVersion: 1 as const, subject: 'test-owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const projectId = 'seven-agent-project'
    const smPeer = async (component: string, input: unknown) => {
      if (component === 'data-platform-server') {
        return dpServer.call(input, { subject: identity.subject }, undefined, { componentId: 'session-management-server' })
      }
      if (component === 'project-management-server') {
        return { subject: identity.subject, projectId, access: 'member', permissions: { manage: true, read: true, write: true } }
      }
      throw new Error('Unexpected server peer ' + component)
    }
    const invokeSm = (value: unknown) => smServer.call(value, { subject: identity.subject }, smPeer)
    const invokeDp = (value: unknown) => dpServer.call(value, { subject: identity.subject })
    const dataDir = join(root, 'client')
    const logger = { info() {}, warn() {}, error() {} }
    const capture = new CapturePipeline({ dataDir, logger, consent: () => true })
    const store = new LocalStore({ dataDir, logger, clientVersion: '1.0.0' })
    await store.initialize()
    await capture.initialize()
    const transport = new Transport({ store, logger, serverComponentId: 'data-platform-server' })
    const runner = new MultiAgentCaptureRunner({ dataDir, capture, logger, consent: () => true })
    const bridge = new DomainSessionBridge({ dataDir, logger, consent: () => true })
    const shared = new SharedSessionClient(dataDir, () => true)
    const call: CallClientPlugin = async (plugin, raw) => {
      const request = raw as Record<string, unknown>
      if (plugin === 'account-access' && request.action === 'request-identity') return identity
      if (plugin === 'account-access' && request.action === 'invoke-bound') {
        assert.deepEqual(request.expectedIdentity, identity)
        if (request.componentId === 'session-management-server') return invokeSm(request.input)
        assert.equal(request.componentId, 'data-platform-server')
        return invokeDp(request.input)
      }
      if (plugin === 'project-management' && request.action === 'domain.resolve-attribution') return { matched: true, projectId }
      throw new Error('Unexpected ' + plugin + ' request ' + request.action)
    }
    const verify = async (tool: string, sessionId: string, file: string, units: EnqueueRequest[]) => {
      const list = await invokeSm({ action: 'project-session.query', projectId }) as {
        sessions: Array<{ nativeSessionId: string; sessionId: string; streamId: string; hasTextIndex: boolean; hasNativeSnapshot: boolean; textVersion: string }>
      }
      const matches = list.sessions.filter(row => row.nativeSessionId === sessionId)
      assert.equal(matches.length, 1, tool)
      const item = matches[0]!
      assert.equal(item.hasTextIndex, true, tool)
      assert.equal(item.hasNativeSnapshot, false, tool)
      const text = await invokeSm({ action: 'project-session.text.read', projectId, sessionId: item.sessionId, view: 'qa' }) as ProjectSessionTextPage
      const label = tool === 'claude-code' ? 'claude' : tool
      assert.equal(text.version, item.textVersion, tool)
      assert.deepEqual(text.turns.map(row => [row.role, row.content]), [['user', 'hello ' + label], ['assistant', 'hi from ' + label]], tool)
      const hash = sha256(await readFile(file))
      assert.equal(units.filter(unit => unit.kind === 'session').length, 1, tool)
      const reports = units.filter(unit => unit.kind === 'session' || unit.kind === 'event_batch')
      for (const unit of reports) {
        const payload = JSON.parse(unit.payload)
        const source = unit.kind === 'session' ? payload.snapshot.source : payload.payloadSource
        assert.equal(source.streamId, item.streamId, tool)
        assert.equal((unit.blobs?.length ?? 0) + (unit.fileBlobs?.length ?? 0), 0, tool)
      }
      const queued = await store.enqueue(reports)
      assert.equal(queued.accepted.length, reports.length, JSON.stringify(queued.rejected))
      const drained = await shared.call({ action: 'shared-session.drain' }, call) as { completed: number; remaining: number }
      assert.equal(drained.remaining, 0, tool)
      for (const unit of queued.accepted) await transport.send(call, unit)
      const project = await invokeSm({ action: 'project-session.get', projectId, sessionId: item.sessionId }) as {
        latestReadySnapshotRef: SharedSnapshotRef; textVersion: string
      }
      assert.equal(project.textVersion, item.textVersion, tool)
      assert.equal(project.latestReadySnapshotRef.streamId, item.streamId, tool)
      const sessions = await fixture.database.query<{ snapshot_ref: SharedSnapshotRef; agent_tool: string }>(
        'SELECT snapshot_ref,agent_tool FROM sessions WHERE snapshot_sha256=$1', [hash])
      assert.equal(sessions.rows.length, 1, tool)
      assert.equal(sessions.rows[0]!.agent_tool, tool, tool)
      const ref = sessions.rows[0]!.snapshot_ref
      assert.deepEqual(ref.root, project.latestReadySnapshotRef.root, tool)
      assert.equal(ref.streamId, item.streamId, tool)
      assert.equal(ref.sourceRevision, project.latestReadySnapshotRef.sourceRevision, tool)
      const events = await fixture.database.query<{ payload_ref: SharedSnapshotRef }>('SELECT payload_ref FROM event_batches WHERE payload_sha256=$1', [hash])
      assert.equal(events.rows.length, reports.length - 1, tool)
      for (const event of events.rows) assert.deepEqual(event.payload_ref, ref, tool)
      assert.equal([...fixture.objects.values()].filter(obj => sha256(obj.bytes) === hash).length, 1, tool)
    }

    const { cwd, agyFile, claudeFile, opencodeFile, codexSessionsRoot, codexFile, piFile, dshFile } = await adapterSamples(root)
    const openCode = JSON.parse(await readFile(opencodeFile, 'utf8'))
    const readOpenCode = (_file: string, command: SessionCaptureTextCommand) =>
      captureOpenCodeText({ httpJson: async () => ({ data: [...openCode.messages].reverse() }) }, command)
    for (const [tool, file, inspect, read, extract] of [
      ['agy', agyFile, inspectAgySnapshot, captureAgyText, extractAgySnapshot],
      ['claude-code', claudeFile, inspectClaudeSnapshot, captureClaudeText, extractClaudeSnapshot],
      ['opencode', opencodeFile, inspectOpenCodeSnapshot, readOpenCode, extractOpenCodeSnapshot],
      ['codex', codexFile, inspectCodexSnapshot, captureCodexText, extractCodexSnapshot],
      ['pi', piFile, inspectPiSnapshot, capturePiText, extractPiSnapshot],
      ['dsh', dshFile, inspectDshSnapshot, captureDshText, extractDshSnapshot],
    ] as const) {
      const { sessionId, format, schemaVersion, checkpoint, turnCounter } = await inspect(file)
      const bytes = await readFile(file)
      const source: SessionCaptureSource = {
        owner: { adapterId: tool, instanceId: tool, environment: 'local' }, canonicalToolId: tool, adapterName: tool,
        snapshotFormats: [format], supportsCaptureText: true, supportsExport: true, supportsImport: true, sessionIdFormat: 'opaque',
        ...(tool === 'codex' ? { sessionsRoot: codexSessionsRoot } : {}),
      }
      const location = source.sessionsRoot || file === agyFile ? { filePath: file } : {}
      let currentWatermark = sha256(bytes)
      const managed: CallClientPlugin = async (plugin, raw) => {
        if (plugin !== 'agent-management') return call(plugin, raw)
        const request = raw as Record<string, unknown>
        if (request.action === 'session.capture.list') {
          assert.deepEqual(request.targetSessionIds, [sessionId])
          return { items: [{ sessionId, watermark: currentWatermark, updatedAtMs: Date.now(), ...location }] }
        }
        if (request.action === 'session.capture.text') {
          const command = checkedSessionCaptureCommand(raw)
          if (command.action !== 'session.capture.text') throw new Error('Expected text capture')
          return read(file, command)
        }
        if (request.action === 'session.export.open') return { handle: 'sample' }
        if (request.action === 'session.export.read') return {
          offset: 0, nextOffset: bytes.length, data: bytes.toString('base64'), done: true,
          metadata: { sessionId, format, schemaVersion, checkpoint, turnCounter: turnCounter ?? 1, sha256: sha256(bytes),
            bytes: bytes.length, completeness: 'saved-native-state', history: 'current-saved-branch' },
        }
        if (request.action === 'session.export.close') return { closed: true }
        if (request.action === 'session.snapshot.extract') {
          const command = checkedSessionSnapshotCommand(raw)
          if (command.action !== 'session.snapshot.extract') throw new Error('Expected snapshot extraction')
          return extract(command.filePath, command)
        }
        throw new Error('Unexpected adapter request ' + request.action)
      }
      const units: EnqueueRequest[] = []
      const options = {
        call: managed, identity, target: { source, sessionIds: [sessionId] },
        listed: { items: [{ sessionId, watermark: sha256(bytes), updatedAtMs: Date.now(), cwd, ...location }] },
        admitUnits: async (batch: EnqueueRequest[]) => { units.push(...batch); return true },
      }
      const textPass = await runner.runPass({ ...options, layer: 'text' })
      const result = await bridge.bridgeExtractedSessions({ call: managed, identity, sessions: textPass.bridgedSessions })
      assert.equal(result.bridged, 1, tool + JSON.stringify([textPass.failures, result.failures]))
      assert.equal(units.length, 0, tool)
      currentWatermark = 'changed-during-export'
      const changed = await runner.runPass({ ...options, layer: 'native' })
      assert.match(changed.failures[0]!.reason, /导出期间发生变化/)
      assert.equal(units.length, 0, tool)
      currentWatermark = sha256(bytes)
      const native = await runner.runPass({ ...options, layer: 'native' })
      assert.deepEqual(native.failures, [], tool)
      await verify(tool, sessionId, file, units)
    }

    const sessionId = '66666666-6666-4666-8666-666666666666'
    const sessionsRoot = join(root, 'sessions')
    const file = join(sessionsRoot, sessionId, 'session.json')
    await mkdir(join(sessionsRoot, sessionId), { recursive: true })
    await writeFile(file, JSON.stringify({
      meta: { schema_version: 1, session_id: sessionId, kind: 'chat', primary_cwd: cwd },
      session_checkpoint_id: 'saved-checkpoint',
      state: { turn_counter: 1, messages: [
        { role: 'user', contents: [{ type: 'text', text: 'hello icode' }] },
        { role: 'assistant', contents: [{ type: 'text', text: 'hi from icode' }] },
      ], compressed_msgs: [] },
    }))
    const collected = await capture.captureSessionsByIds(sessionsRoot, [sessionId], undefined, async input => {
      const report = await shared.captureReport(input, call)
      if ('index' in report) {
        const session = await extractIcodeText(report.raw(), sessionId, await realpath(file))
        const result = await bridge.bridgeExtractedSessions({ call, identity, sessions: [session] })
        assert.equal(result.bridged, 1, JSON.stringify(result.failures))
      }
      return report
    })
    await verify('icode', sessionId, file, collected.units)
    const published = await fixture.database.query(`SELECT DISTINCT h.stream_id FROM ss_text_heads h
      JOIN ss_text_blocks b ON h.stream_id=b.stream_id AND h.revision=b.first_revision WHERE h.revision>0`)
    assert.equal(published.rows.length, 7)
  } finally {
    if (prior) Object.defineProperty(globalThis, 'BUNDLE_VERSION', prior)
    else Reflect.deleteProperty(globalThis, 'BUNDLE_VERSION')
    await carrier.context.fiber.dispose()
    await smPool.end()
    await smAdmin.query(`DROP SCHEMA "${smSchema}" CASCADE`)
    await smAdmin.end()
    await fixture.close()
    await rm(root, { recursive: true, force: true })
  }
})
