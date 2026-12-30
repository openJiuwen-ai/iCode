// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ProjectSessionTextUpdate } from '@icode-teams/internal-session-ui/session-sharing'
import { nativeCaptureDue } from '../../../domain/data-platform/src/client/session-inventory-sync.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { EnqueueRequest } from '../../../domain/data-platform/src/contract.js'
import { captureInstanceKey, MultiAgentCaptureRunner } from '../../../domain/data-platform/src/client/multi-agent-capture.js'
import { listCodexCaptureSessions, locateCodexRollout } from '../../../domain/agent-adapter-codex/src/client/rollout-locator.js'
import { codexCapturePeer } from '../../support/data-platform/codex-capture.js'
import { DomainSessionBridge, extractIcodeText, domainBridgeWatermarkFile, textStateKey } from '../../../domain/data-platform/src/client/domain-session-bridge.js'
import { captureCodexText, extractCodexSnapshot, inspectCodexSnapshot, readCodexSnapshotMessages, verifyCodexSnapshot } from '../../../domain/agent-adapter-codex/src/client/session-snapshot.js'
import { inspectSnapshotViaAgentManagement } from '../../../domain/data-platform/src/client/shared-session/client.js'
import { CapturePipeline } from '../../../domain/data-platform/src/client/capture.js'
import { buildAuthorshipNote } from '../../../domain/code-attribution/src/client/git-notes.js'
import { checkedSessionPut } from '../../../domain/data-platform/src/service/ingest.js'
import { SCHEMA_MIGRATION_VERSION, SCHEMA_MIGRATIONS } from '../../../domain/data-platform/src/service/schema.js'
import { command as validateProjectCommand } from '../../../foundation/project-management/src/shared/validation.js'

const execFileAsync = promisify(execFile)

function buildRichCodexRollout(sessionId: string, cwd: string): string {
  const turnId = randomUUID()
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/codex-feature.ts',
    '+export const codexIntegrated = true',
    '*** Update File: README.md',
    '@@ -1 +1,2 @@',
    ' # Demo',
    '+Added by Codex',
    '*** End Patch',
  ].join('\n')
  const lines = [
    {
      timestamp: '2026-11-28T01:10:00.000Z',
      type: 'session_meta',
      payload: {
        id: sessionId,
        session_id: sessionId,
        timestamp: '2026-11-28T01:10:00.000Z',
        cwd,
        cli_version: '0.172.0',
        model_provider: 'deepseek',
        source: 'cli',
      },
    },
    {
      timestamp: '2026-11-28T01:10:01.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: turnId },
    },
    {
      timestamp: '2026-11-28T01:10:01.100Z',
      type: 'turn_context',
      payload: { turn_id: turnId, cwd, model: 'deepseek-flash' },
    },
    {
      timestamp: '2026-11-28T01:10:01.200Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-u1',
        role: 'user',
        content: [{ type: 'input_text', text: 'Add src/codex-feature.ts and document it in README.md' }],
      },
    },
    {
      timestamp: '2026-11-28T01:10:02.000Z',
      type: 'response_item',
      payload: {
        type: 'custom_tool_call',
        id: 'call-1',
        call_id: 'call_patch_1',
        name: 'apply_patch',
        input: patch,
      },
    },
    {
      timestamp: '2026-11-28T01:10:02.100Z',
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        id: 'out-1',
        call_id: 'call_patch_1',
        output: 'Success. Updated 2 files.',
      },
    },
    {
      timestamp: '2026-11-28T01:10:02.200Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: turnId,
        started_at_ms: 1795800002000,
        completed_at_ms: 1795800002200,
        item: { type: 'fileChange', changes: [{ path: 'src/extra.ts', kind: 'create' }] },
      },
    },
    {
      timestamp: '2026-11-28T01:10:03.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        id: 'msg-a1',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done! Created src/codex-feature.ts and updated README.md.' }],
      },
    },
    {
      timestamp: '2026-11-28T01:10:03.100Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 420, output_tokens: 180, total_tokens: 600 } },
      },
    },
    {
      timestamp: '2026-11-28T01:10:03.200Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: turnId, duration_ms: 2200 },
    },
  ]
  return lines.map(line => JSON.stringify(line)).join('\n') + '\n'
}

caseTest('data-platform server v15 schema and session.put ingest accept and validate agentTool=codex', {
  category: 'unit',
  reason: 'Static contract check of v15 additive schema migration and ingest validation for Codex sessions.',
}, () => {
  assert.equal(SCHEMA_MIGRATION_VERSION, 17)
  assert.ok(SCHEMA_MIGRATIONS.find(m => m.version === 17)?.statements.some(stmt => stmt.includes('payload_ref')))
  const v15 = SCHEMA_MIGRATIONS.find(m => m.version === 15)
  assert.ok(v15)
  assert.ok(v15!.statements.some(stmt => stmt.includes('agent_tool')))
  assert.ok(v15!.statements.some(stmt => stmt.includes('source_format')))
  const v16 = SCHEMA_MIGRATIONS.find(m => m.version === 16)
  assert.ok(v16)
  assert.ok(v16!.statements.some(stmt => stmt.includes('create table if not exists side_questions')))
  assert.ok(v16!.statements.some(stmt => stmt.includes('entry_key')))

  const valid = checkedSessionPut({
    sessionId: randomUUID(),
    generation: 0,
    sequence: 1,
    contentHash: 'a'.repeat(64),
    agentTool: 'codex',
    sourceFormat: 'codex-rollout-jsonl/v1',
    meta: { title: 'Codex session', modelId: 'deepseek-flash', turnCount: 1, messageCount: 2, totalTokens: 600 },
    turns: [{ turnNumber: 1, turnId: 't1', durationMs: 1200 }],
    snapshot: { sha256: 'a'.repeat(64), size: 1024 },
  }, 'user-1')
  assert.equal(valid.agentTool, 'codex')
  assert.equal(valid.sourceFormat, 'codex-rollout-jsonl/v1')

  assert.throws(() => checkedSessionPut({
    sessionId: randomUUID(),
    contentHash: 'a'.repeat(64),
    agentTool: 'INVALID_TOOL!',
    meta: {},
    snapshot: { sha256: 'a'.repeat(64), size: 10 },
  }, 'user-1'), /agentTool/)
})

caseTest('git-notes authorship note attributes codex and icode sessions with distinct tool identifiers', {
  category: 'unit',
  reason: 'Isolated verification of Git AI Standard v3.0.0 note formatting for Codex and mixed-tool commits.',
}, () => {
  const note = buildAuthorshipNote({
    sha: '1'.repeat(40),
    items: [
      { path: 'src/codex.ts', sessionId: 'cdx-1', turnId: 't1', tool: 'codex', adoptedRanges: [[1, 5]] },
      { path: 'src/icode.ts', sessionId: 'icd-1', turnId: 't1', tool: 'icode', adoptedRanges: [[1, 3]] },
    ],
    addedRanges: new Map([
      ['src/codex.ts', [[1, 10]]],
      ['src/icode.ts', [[1, 10]]],
    ]),
    traceId: () => 'abcdef01234567',
  })
  assert.ok(note)
  const metaJson = JSON.parse(note!.split('\n---\n')[1]!) as { sessions: Record<string, { agent_id: { tool: string; id: string } }> }
  const tools = Object.values(metaJson.sessions).map(s => s.agent_id.tool).sort()
  assert.deepEqual(tools, ['codex', 'icode'])
})

caseTest('Codex adapter supplies metadata, mutations, events, viewer messages and idempotent multi-agent units', {
  category: 'unit',
  reason: 'Checks native Codex export, adapter metadata, Git repository discovery and per-account inventory watermarks for an explicitly configured directory.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dp-codex-'))
  try {
    const repo = join(root, 'repo')
    const codexSessions = join(root, 'codex-sessions')
    const dayDir = join(codexSessions, '2026', '11', '28')
    const dataDir = join(root, 'dp-data')
    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(dayDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    await execFileAsync('git', ['init', '-q'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/example/codex-demo.git'], { cwd: repo })
    await writeFile(join(repo, 'README.md'), '# Demo\nAdded by Codex\n')
    await writeFile(join(repo, 'src', 'codex-feature.ts'), 'export const codexIntegrated = true\n')

    const sessionId = randomUUID()
    const rolloutFile = join(dayDir, `rollout-2026-11-28T01-10-00-${sessionId}.jsonl`)
    await writeFile(rolloutFile, buildRichCodexRollout(sessionId, repo))

    const captured = await extractCodexSnapshot(rolloutFile)
    const conversationTurns = captured.domainTurnsPage.turns
    assert.equal(captured.index.sessionId, sessionId)
    assert.equal(captured.index.modelId, 'deepseek-flash')
    assert.equal(captured.index.modelProvider, 'deepseek')
    assert.equal(captured.index.appVersion, '0.172.0')
    assert.equal(captured.index.turnCount, 1)
    assert.equal(captured.index.messageCount, 2)
    assert.equal(captured.index.totalTokens, 600)
    assert.equal(captured.index.mutations!.length, 3)
    assert.ok(captured.index.mutations!.some(m => m.path.endsWith(join('src', 'codex-feature.ts')) && m.source === 'codex.apply_patch'))
    assert.ok(captured.index.mutations!.some(m => m.path.endsWith(join('src', 'extra.ts')) && m.source === 'codex.fileChange'))
    assert.equal(conversationTurns.length, 2)
    assert.equal(conversationTurns[0]?.turnId, 'msg-u1')
    assert.equal(conversationTurns[0]?.turnNumber, 1)
    assert.equal(conversationTurns[0]?.role, 'user')
    assert.match(conversationTurns[0]?.content ?? '', /Add src\/codex-feature\.ts/)
    assert.equal(conversationTurns[0]?.createdAt, '2026-11-28T01:10:01.200Z')
    assert.equal(conversationTurns[1]?.turnId, 'msg-a1')
    assert.equal(conversationTurns[1]?.turnNumber, 1)
    assert.equal(conversationTurns[1]?.role, 'assistant')
    assert.match(conversationTurns[1]?.content ?? '', /Created src\/codex-feature\.ts/)
    assert.equal(conversationTurns[1]?.createdAt, '2026-11-28T01:10:03.000Z')
    assert.equal(conversationTurns[1]?.touchedFiles?.length, 3)
    assert.ok(conversationTurns[1]?.touchedFiles?.some(p => p.endsWith(join('src', 'codex-feature.ts'))))
    assert.ok(conversationTurns[1]?.touchedFiles?.some(p => p.endsWith('README.md')))
    assert.ok(conversationTurns[1]?.touchedFiles?.some(p => p.endsWith(join('src', 'extra.ts'))))

    const page = await readCodexSnapshotMessages(rolloutFile, 0, 10)
    assert.equal(page.total, 4)
    assert.equal(page.messages[0]?.role, 'user')
    assert.equal(page.messages[1]?.role, 'assistant')
    assert.equal(page.messages[1]?.parts?.[0]?.type, 'function_call')
    assert.equal(page.messages[1]?.parts?.[0]?.name, 'apply_patch')

    const pipeline = new CapturePipeline({
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
      consent: () => true,
    })
    await pipeline.initialize()

    const account = { contractVersion: 1 as const, subject: 'codex-fixture', serviceBindingId: 'sha256:' + 'b'.repeat(64) }
    const peer = codexCapturePeer(codexSessions, true)
    const { call } = peer
    try {
      const runner = new MultiAgentCaptureRunner({
        dataDir, capture: pipeline, consent: () => true, logger: { info() {}, warn() {}, error() {} },
      })
      const units: EnqueueRequest[] = []
      const scan = (identity: typeof account) => runner.runPass({
        call, identity, configuredRoot: codexSessions,
        admitUnits: async batch => { units.push(...batch); return true },
      })
      const first = await scan(account)
      assert.deepEqual(first.failures, [])
      assert.equal(first.captured, 1)
      const sessionUnit = units.find(u => u.kind === 'session')
      assert.ok(sessionUnit)
      const sessionPayload = JSON.parse(sessionUnit!.payload)
      assert.equal(sessionPayload.agentTool, 'codex')
      assert.equal(sessionPayload.sourceFormat, 'codex-rollout-jsonl/v1')
      assert.equal(sessionPayload.sessionId, sessionId)
      assert.equal(sessionPayload.contentHash, captured.index.contentHash)
      assert.equal(sessionPayload.snapshot.sha256, captured.index.contentHash)
      assert.deepEqual(sessionPayload.expectedIdentity, account)
      assert.equal(sessionPayload.meta.repositoryIdentities.length, 1)
      assert.ok(units.some(u => u.kind === 'event_batch'))
      const configuredText = await first.bridgedSessions[0]!.readText!()
      const nativeText = await captureCodexText(rolloutFile, { action: 'session.capture.text', owner: peer.source.owner, sessionId })
      assert.deepEqual(configuredText, nativeText)
      units.length = 0
      const second = await scan(account)
      assert.deepEqual(second.failures, [])
      assert.equal(second.captured, 0)
      assert.equal(second.skipped, 1)
      assert.equal(units.length, 0)

      const { AgentInventory } = await import('../../../domain/data-platform/src/client/agent-inventory.js')
      const inventory = new AgentInventory(dataDir, () => codexSessions)
      const [source] = await inventory.sources(call)
      const currentHash = async (identity: typeof account) => (await inventory.page(call, source!.key, identity, 1)).sessions[0]?.contentHash
      assert.equal(await currentHash(account), captured.index.contentHash)
      const other = { ...account, subject: 'another-owner' }
      assert.equal(await currentHash(other), undefined)
      assert.equal(await currentHash({ ...account, serviceBindingId: 'sha256:' + 'a'.repeat(64) }), undefined)
      const otherPass = await scan(other)
      assert.deepEqual(otherPass.failures, [])
      assert.equal(otherPass.captured, 1)
      assert.deepEqual(units.filter(unit => unit.kind === 'session').map(unit => unit.sessionId), [sessionId])
      assert.equal(await currentHash(other), captured.index.contentHash)
      const detail = await inventory.inspect(call, source!.key, sessionId, { info() {}, warn() {}, error() {} })
      assert.equal(detail.sessions[0]?.workingDirectory, repo)
      assert.equal(detail.sessions[0]?.contentHash, captured.index.contentHash)
      assert.equal(detail.sessions[0]?.sourceFormat, 'codex-rollout-jsonl/v1')
      assert.equal(detail.sessions[0]?.totalTokens, 600)
    } finally {
      await peer.close()
    }

    const { SharedSessionQueue } = await import('../../../domain/data-platform/src/client/shared-session/queue.js')
    const queue = new SharedSessionQueue(dataDir, { subject: 'owner-1', serviceBindingId: 'sha256:' + 'a'.repeat(64), instanceId: 'inst-linux-4' })
    const rolloutBuf = await readFile(rolloutFile)
    const rolloutSha = createHash('sha256').update(rolloutBuf).digest('hex')
    const sourceId = {
      adapterId: 'codex-rollout-jsonl/v1',
      instanceId: 'inst-linux-4',
      nativeSessionId: sessionId,
      workspaceId: rolloutSha,
      localSourceKey: rolloutSha,
      nativeOwner: { adapterId: 'codex' as const, instanceId: 'codex-cli-1', environment: 'local' as const },
    }
    await queue.source(sourceId)
    const stepReceipt = await queue.captureStep({
      scope: { kind: 'personal-session', sessionSpaceId: `report-${rolloutSha}` },
      bindingId: `report-inst-linux-4-${rolloutSha}`,
      scopeRevision: 1,
      reporting: true,
      identity: sourceId,
    }, {
      async open() { return { handle: 'h-codex-1' } },
      async read(_h, offset) {
        assert.equal(offset, 0)
        return {
          bytes: rolloutBuf,
          done: true,
          result: {
            sha256: rolloutSha,
            sizeBytes: rolloutBuf.byteLength,
            descriptor: {
              mode: 'full-stream',
              format: 'codex-rollout-jsonl/v1',
              checkpoint: rolloutSha.slice(0, 32),
              branchId: rolloutSha.slice(0, 32),
              selection: 'entire-session',
              complete: true,
              content: { sha256: rolloutSha, sizeBytes: rolloutBuf.byteLength },
              native: {
                format: 'codex-rollout-jsonl',
                schemaVersion: 1,
                sessionId,
                checkpoint: rolloutSha.slice(0, 32),
                sha256: rolloutSha,
                bytes: rolloutBuf.byteLength,
                turnCounter: 1,
                completeness: 'saved-native-state',
                history: 'current-saved-branch',
              },
            },
          },
        }
      },
      async close() {},
    }, 16, inspectSnapshotViaAgentManagement(async (component, input) => {
      const cmd = input as { action: string; filePath: string }
      if (component === 'agent-management' && cmd.action === 'session.snapshot.inspect') {
        return inspectCodexSnapshot(cmd.filePath)
      }
      throw new Error(`Unexpected peer ${component}:${cmd.action}`)
    }, { tempDir: queue.directory })) as { outcome?: string }
    assert.equal(stepReceipt.outcome, 'captured')
    const snapped = await queue.snapshot(sourceId, `report-inst-linux-4-${rolloutSha}`)
    assert.equal(snapped?.descriptor.source?.cwd, repo)
    assert.equal(snapped?.sha256, rolloutSha)
    const verified = await verifyCodexSnapshot(rolloutFile, {
      sha256: captured.index.contentHash,
      bytes: rolloutBuf.byteLength,
      sessionId,
      schemaVersion: 1,
      checkpoint: captured.index.contentHash.slice(0, 32),
      cwd: repo,
      turnCounter: 1,
    })
    assert.deepEqual(verified, { ok: true })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DomainSessionBridge resumes an interrupted multi-batch session without advancing its watermark', {
  category: 'unit', reason: 'A consent change between batches must stop delivery, preserve stable retry keys and keep the last complete watermark.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'teams-dp-bridge-batches-'))
  try {
    const identity = { contractVersion: 1 as const, subject: 'batch-user', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    let consent = true
    const bridge = new DomainSessionBridge({ dataDir, consent: () => consent, logger: { info() {}, warn() {}, error() {} } })
    const session = {
      sessionId: randomUUID(), watermark: 'first', contentHash: 'b'.repeat(64), cwd: dataDir, tool: 'pi',
      turns: Array.from({ length: 101 }, (_, index) => ({
        turnId: String(index), turnNumber: index + 1, role: 'user' as const, content: 'text', createdAt: new Date().toISOString(),
      })),
    }
    const batches: Array<{ streamId: string; size: number; attributed: boolean }> = []
    const call = async (component: string, raw: unknown) => {
      if (component === 'project-management') {
        const input = raw as { action: string; expectedIdentity: unknown }
        assert.deepEqual(input.expectedIdentity, identity)
        assert.equal(input.action, 'domain.resolve-attribution')
        return { matched: true, projectId: 'p1' }
      }
      assert.equal(component, 'account-access')
      const outer = raw as { action: string; expectedIdentity: unknown; componentId: string; input: Record<string, unknown> }
      assert.equal(outer.action, 'invoke-bound')
      assert.deepEqual(outer.expectedIdentity, identity)
      if (outer.input.action === 'shared-session.source.register') {
        assert.equal(outer.componentId, 'data-platform-server')
        return { streamId: outer.input.streamId, outcome: 'registered' }
      }
      assert.equal(outer.componentId, 'session-management-server')
      assert.equal(outer.input.action, 'shared-session.index.upsert')
      const text = outer.input.text as { probe?: boolean; version?: string; messages: unknown[]; final?: boolean }
      if (text.probe) return { version: null, turnCount: 0 }
      const turns = text.messages
      batches.push({ streamId: String(outer.input.streamId), size: turns.length, attributed: Boolean(outer.input.projectAttribution) })
      if (batches.length === 1) consent = false
      return { meaningful: true, published: text.final, version: text.version }
    }
    const run = () => bridge.bridgeExtractedSessions({ call, identity, sessions: [session] })
    assert.equal((await run()).skippedConsent, true)
    assert.equal(batches.length, 1)
    consent = true
    assert.equal((await run()).bridged, 1)
    assert.equal(batches.length, 3)
    assert.equal(batches[0]!.streamId, batches[1]!.streamId)
    assert.equal(batches[1]!.streamId, batches[2]!.streamId)
    assert.deepEqual(batches.map(b => ({ size: b.size, attributed: b.attributed })), [
      { size: 100, attributed: true },
      { size: 100, attributed: true },
      { size: 1, attributed: true },
    ])
    session.watermark = 'metadata-only'
    assert.equal((await run()).skipped, 1)
    assert.equal(batches.length, 3)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

function createTextPass(dataDir: string, bridge: DomainSessionBridge, call: CallClientPlugin, consent: () => boolean, configuredRoot?: string) {
  const logger = { info() {}, warn() {}, error() {} }
  const capture = new CapturePipeline({ dataDir, logger, consent })
  const runner = new MultiAgentCaptureRunner({ dataDir, capture, logger, consent, probeLocalRoots: true })
  return async () => {
    const result = await runner.runPass({
      call, layer: 'text', configuredRoot, admitUnits: async () => { throw new Error('Unexpected native units in text pass') },
    })
    assert.deepEqual(result.failures, [])
    return bridge.bridgeExtractedSessions({ call, sessions: result.bridgedSessions })
  }
}

caseTest('DomainSessionBridge enforces consent gate, Agent Manager discovery, strict directory boundary, and idempotent watermarks', {
  category: 'unit',
  reason: 'Verifies consent gating, Codex adapter discovery and text capture, project-management attribution/ingest contract validation, unbound isolation, and atomic watermark idempotency.',
  timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dp-domain-bridge-'))
  try {
    const boundSubrepo = join(root, 'workspace', 'auth-service')
    const externalDir = join(root, 'external-notes')
    const codexSessions = join(root, 'adopted-codex', 'sessions')
    const dayDir = join(codexSessions, '2026', '12', '07')
    const dataDir = join(root, 'dp-data')
    await mkdir(join(boundSubrepo, 'src'), { recursive: true })
    await mkdir(externalDir, { recursive: true })
    await mkdir(dayDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    const boundSessionId = randomUUID()
    const externalSessionId = randomUUID()
    const boundRolloutFile = join(dayDir, `rollout-2026-12-07T10-00-00-${boundSessionId}.jsonl`)
    const externalRolloutFile = join(dayDir, `rollout-2026-12-07T10-05-00-${externalSessionId}.jsonl`)
    await writeFile(boundRolloutFile, buildRichCodexRollout(boundSessionId, boundSubrepo))
    await writeFile(externalRolloutFile, buildRichCodexRollout(externalSessionId, externalDir))

    const otherDay = join(codexSessions, '2026', '12', '08')
    await mkdir(otherDay)
    const olderCopy = join(otherDay, `rollout-2026-12-08T10-00-00-${boundSessionId}.jsonl`)
    await writeFile(olderCopy, buildRichCodexRollout(boundSessionId, externalDir))
    await utimes(olderCopy, 1, 1)

    const peer = codexCapturePeer(codexSessions)
    t.after(peer.close)
    const sourceKey = captureInstanceKey(peer.source.owner)
    const listed = await listCodexCaptureSessions(codexSessions, { targetSessionIds: [boundSessionId] })
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0]?.filePath, await realpath(boundRolloutFile))
    assert.equal(await locateCodexRollout(codexSessions, boundSessionId), listed.items[0]?.filePath)
    const boundWatermark = listed.items[0]!.watermark

    const logs: Array<{ level: string; message: string; detail?: unknown }> = []
    const logger = {
      info(message: string, detail?: unknown) { logs.push({ level: 'info', message, detail }) },
      warn(message: string, detail?: unknown) { logs.push({ level: 'warn', message, detail }) },
      error(message: string, detail?: unknown) { logs.push({ level: 'error', message, detail }) },
    }

    let consentEnabled = false
    const activeIdentity = {
      contractVersion: 1 as const,
      subject: 'user-1',
      serviceBindingId: `sha256:${'a'.repeat(64)}`,
    }
    const calls: Array<{ pluginId: string; input: Record<string, unknown> }> = []
    const peerCall = async (pluginId: string, input: unknown): Promise<unknown> => {
      const payload = input as Record<string, unknown>
      calls.push({ pluginId, input: payload })
      if (pluginId === 'account-access' && payload.action === 'request-identity') {
        return activeIdentity
      }
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'data-platform-server') {
        assert.deepEqual(payload.expectedIdentity, activeIdentity)
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'shared-session.source.register') {
          return { streamId: inner.streamId, outcome: 'registered' }
        }
      }
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'session-management-server') {
        assert.deepEqual(payload.expectedIdentity, activeIdentity)
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'shared-session.index.upsert') {
          const update = inner.text as { probe?: boolean; version: string; final: boolean; messages: unknown[] }
          if (update.probe) return { version: null, turnCount: 0 }
          return { streamId: inner.streamId, meaningful: true, turnCount: update.messages.length, published: update.final, version: update.version }
        }
      }
      if (pluginId === 'agent-management') return peer.call(pluginId, payload)
      if (pluginId === 'project-management') {
        assert.deepEqual(payload.expectedIdentity, activeIdentity)
        validateProjectCommand(payload)
        if (payload.action === 'domain.resolve-attribution') {
          if (payload.cwd === boundSubrepo) {
            return {
              contractVersion: 1,
              matched: true,
              projectId: 'proj-alpha',
              domainKey: null,
              attributionSource: 'project-fallback',
              repoIdentity: 'github.com/example/auth-service',
              reason: 'matched auth subrepo',
            }
          }
          return {
            contractVersion: 1,
            matched: false,
            projectId: null,
            domainKey: null,
            attributionSource: 'unbound',
            reason: 'outside bound project directories',
          }
        }
      }
      if (pluginId === 'project-blueprint') {
        assert.deepEqual(payload.expectedIdentity, activeIdentity)
        if (payload.action === 'domain.resolve-attribution') {
          assert.equal(payload.projectId, 'proj-alpha')
          assert.equal(payload.cwd, boundSubrepo)
          assert.equal(payload.repoIdentity, 'github.com/example/auth-service')
          return {
            contractVersion: 1,
            matched: true,
            projectId: 'proj-alpha',
            domainKey: 'auth',
            attributionSource: 'repo-path',
            reason: 'matched auth domain',
          }
        }
      }
      throw new Error(`Unexpected peer call: ${pluginId}:${String(payload.action)}`)
    }

    const bridge = new DomainSessionBridge({
      dataDir,
      logger,
      consent: () => consentEnabled,
      hasProjectBlueprint: () => true,
    })

    const run = createTextPass(dataDir, bridge, peerCall, () => consentEnabled)
    const consentBlocked = await run()
    assert.equal(consentBlocked.bridged, 0)
    assert.equal(consentBlocked.skippedConsent, true)
    assert.equal(calls.length, 0)

    consentEnabled = true
    const firstPass = await run()
    assert.equal(firstPass.skippedConsent, false)
    assert.equal(calls.filter(c => c.input.action === 'session.capture.sources').length, 1)
    assert.equal(calls.filter(c => c.input.action === 'session.capture.list').length, 1)
    assert.equal(calls.filter(c => c.input.action === 'session.capture.text').length, 2)
    assert.equal(firstPass.bridged, 1)
    assert.equal(firstPass.unbound, 1)
    assert.equal(firstPass.failed, 0)

    const capabilitiesCalls = calls.filter(c => c.pluginId === 'agent-management' && c.input.action === 'session.export.capabilities')
    assert.equal(capabilitiesCalls.length, 1)

    const resolveCalls = calls.filter(c => c.pluginId === 'project-management' && c.input.action === 'domain.resolve-attribution')
    assert.equal(resolveCalls.length, 2)
    const boundResolve = resolveCalls.find(c => c.input.cwd === boundSubrepo)
    assert.ok(boundResolve)
    assert.equal((boundResolve!.input.touchedFiles as string[]).length, 3)

    const blueprintResolveCalls = calls.filter(c => c.pluginId === 'project-blueprint' && c.input.action === 'domain.resolve-attribution')
    assert.equal(blueprintResolveCalls.length, 1)
    assert.equal(blueprintResolveCalls[0]!.input.projectId, 'proj-alpha')
    assert.equal((blueprintResolveCalls[0]!.input.touchedFiles as string[]).length, 3)

    const registerCalls = calls.filter(c => c.pluginId === 'account-access' && c.input.action === 'invoke-bound' && (c.input.input as Record<string, unknown>)?.action === 'shared-session.source.register')
    assert.equal(registerCalls.length, 2)
    const registeredIds = registerCalls.map(item => ((item.input.input as Record<string, unknown>).identity as Record<string, unknown>).nativeSessionId)
    assert.deepEqual(new Set(registeredIds), new Set([boundSessionId, externalSessionId]))

    const ingestCalls = calls.filter(c => c.pluginId === 'account-access' && c.input.action === 'invoke-bound' && (c.input.input as Record<string, unknown>)?.action === 'shared-session.index.upsert')
    assert.equal(ingestCalls.length, 4)
    const writes = ingestCalls.map(item => item.input.input as Record<string, unknown>).filter(item => (item.text as { final?: boolean }).final)
    assert.equal(writes.length, 2)
    assert.equal(writes.filter(write => !write.projectAttribution).length, 1)
    const ingested = writes.find(write => write.projectAttribution)!
    const attribution = ingested.projectAttribution as Record<string, unknown>
    assert.equal(attribution.projectId, 'proj-alpha')
    assert.equal(attribution.domainKey, 'auth')
    assert.equal(attribution.attributionSource, 'repo-path')
    assert.equal(ingested.tool, 'codex')
    assert.equal(ingested.cwd, boundSubrepo)
    assert.equal(ingested.repoIdentity, 'github.com/example/auth-service')
    assert.equal(ingested.turns, undefined)
    const ingestedTurns = (ingested.text as { messages: unknown[] }).messages as Array<{ turnId: string; turnNumber: number; role: string; content: string; touchedFiles?: string[]; createdAt: string }>
    assert.equal(ingestedTurns.length, 2)
    assert.equal(ingestedTurns[0]?.role, 'user')
    assert.equal(ingestedTurns[1]?.role, 'assistant')
    assert.equal(ingestedTurns[1]?.touchedFiles?.length, 3)
    assert.equal(ingested.captureKey, createHash('sha256').update(boundWatermark).digest('hex'))

    const watermarks = JSON.parse(
      await readFile(domainBridgeWatermarkFile(dataDir, activeIdentity), 'utf8'),
    ) as Record<string, { watermark: string; outcome: string }>
    assert.equal(watermarks[textStateKey(sourceKey, boundSessionId)]?.outcome, 'bridged')
    assert.equal(watermarks[textStateKey(sourceKey, boundSessionId)]?.watermark, boundWatermark)
    assert.equal(watermarks[textStateKey(sourceKey, externalSessionId)]?.outcome, 'unbound')

    calls.length = 0
    const secondPass = await run()
    assert.equal(secondPass.bridged, 0)
    assert.equal(secondPass.unbound, 0)
    assert.equal(secondPass.skipped, 2)
    assert.equal(calls.filter(c => c.pluginId === 'project-management').length, 0)

    assert.equal(calls.filter(c => c.input.action === 'session.capture.text').length, 0)
    const newer = new Date(Date.now() + 5_000)
    await utimes(olderCopy, newer, newer)
    const switched = await run()
    assert.deepEqual(switched.failures, [])
    assert.equal(switched.unbound, 1)
    assert.equal(switched.skipped, 1)
    const read = calls.find(c => c.input.action === 'session.capture.text')!.input
    assert.equal(read.sessionId, boundSessionId)
    assert.equal(read.cursor, undefined)
    const updates = calls.filter(c => c.input.componentId === 'session-management-server')
      .map(c => c.input.input as { streamId: string; text: { probe?: boolean; baseVersion?: string | null; messages: unknown[] } })
    assert.equal(updates.length, 2)
    assert.equal(updates[0]!.text.probe, true)
    assert.notEqual(updates[1]!.streamId, ingested.streamId)
    assert.equal(updates[1]!.text.baseVersion, null)
    assert.equal(updates[1]!.text.messages.length, 2)

    const consent = () => true
    const capture = new CapturePipeline({ dataDir, logger, consent })
    const runner = new MultiAgentCaptureRunner({ dataDir, logger, consent, capture })
    const unadopted = await runner.runPass({
      call: async (id, input) => {
        assert.equal(id, 'agent-management')
        assert.deepEqual(input, { action: 'session.capture.sources' })
        throw new Error('Codex requires an adopted installation')
      },
      admitUnits: async () => { throw new Error('Unexpected capture from an unavailable source') },
    })
    assert.equal(unadopted.sourcesProbed, false)
    assert.equal(unadopted.captured, 0)
    assert.match(unadopted.failures[0]!.reason, /requires an adopted installation/)
    assert.ok(logs.some(entry => entry.level === 'warn' && entry.message === 'data.client.multi-agent-capture.sources-failed'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('sync-runner flush discovers adopted Codex sessionsRoot via agent-adapter-codex and isolates DomainSessionBridge errors', {
  category: 'unit',
  reason: 'Checks that adapter discovery feeds both native sync and text bridging, with independent retries when project attribution fails.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dp-sync-bridge-'))
  const disposers: Array<() => void | Promise<void>> = []
  const dispose = async () => { for (const cleanup of disposers.splice(0).reverse()) await cleanup() }
  try {
    const repo = join(root, 'repo')
    const codexSessions = join(root, 'codex-sessions')
    const dayDir = join(codexSessions, '2026', '12', '07')
    const coreDataDir = join(root, 'core')
    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(dayDir, { recursive: true })
    await mkdir(coreDataDir, { recursive: true })

    await execFileAsync('git', ['init', '-q'], { cwd: repo })
    await execFileAsync('git', ['remote', 'add', 'origin', 'https://github.com/example/codex-bridge.git'], { cwd: repo })

    const sessionId = randomUUID()
    const rolloutFile = join(dayDir, `rollout-2026-12-07T11-00-00-${sessionId}.jsonl`)
    await writeFile(rolloutFile, buildRichCodexRollout(sessionId, repo))

    const warns: Array<{ message: string; detail?: unknown }> = []
    let service: { call(input: unknown, callPlugin?: CallClientPlugin): Promise<unknown> } | undefined
    const fakeCtx = {
      logger: () => ({
        info: () => {},
        warn: (message: string, detail?: unknown) => { warns.push({ message, detail }) },
        error: () => {},
      }),
      provide: (_name: string, value: unknown) => { service = value as typeof service },
      effect: (fn: () => (() => void | Promise<void>) | void) => {
        const cleanup = fn()
        if (cleanup) disposers.push(cleanup)
      },
      observe: {
        run: async (_name: string, _attrs: unknown, body: (op: { event: () => void; result: () => void }) => Promise<unknown>) =>
          body({ event: () => {}, result: () => {} }),
        event: () => {},
      },
    } as unknown as Context

    const peer = codexCapturePeer(codexSessions)
    disposers.push(peer.close)
    const ingestCalls: Array<Record<string, unknown>> = []
    let failAttribution = false
    const managedCall: CallClientPlugin = async (pluginId, input) => {
      const payload = (input ?? {}) as Record<string, unknown>
      if (pluginId === 'account-access') {
        if (payload.action === 'status') return { account: { signedIn: true } }
        if (payload.action === 'request-identity') {
          return { contractVersion: 1, subject: 'sync-user', serviceBindingId: `sha256:${'b'.repeat(64)}` }
        }
        if (payload.action === 'invoke') {
          return { outcome: 'accepted', accepted: true }
        }
      }
      if (pluginId === 'agent-management') return peer.call(pluginId, payload)
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'data-platform-server') {
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'shared-session.source.register') {
          return { streamId: inner.streamId, outcome: 'registered' }
        }
        if (inner.action === 'shared-session.bind') {
          return { outcome: 'bound' }
        }
        if (inner.action === 'shared-session.snapshot.prepare') {
          return { publicationId: 'pub-sync-bridge' }
        }
        if (inner.action === 'shared-session.snapshot.status') {
          return {
            state: 'ready',
            snapshotRef: { snapshotId: 'snap-sync-bridge', root: { sha256: 'a'.repeat(64), sizeBytes: 1, codec: 'none' } },
          }
        }
        if (inner.action === 'session.put' || inner.action === 'eventBatch.put') {
          return { outcome: 'accepted', accepted: true }
        }
      }
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'session-management-server') {
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'project-session.snapshot.grant') {
          return { granted: true }
        }
        if (inner.action === 'shared-session.index.upsert') {
          const update = inner.text as { probe?: boolean; version: string; final: boolean; messages: unknown[] }
          if (update.probe) return { version: null, turnCount: 0 }
          const attr = inner.projectAttribution as Record<string, unknown> | undefined
          ingestCalls.push({ ...inner, projectId: attr?.projectId, sessionId: inner.streamId })
          return { streamId: inner.streamId, meaningful: true, turnCount: 2, published: update.final, version: update.version }
        }
      }
      if (pluginId === 'project-management') {
        assert.deepEqual(payload.expectedIdentity, {
          contractVersion: 1,
          subject: 'sync-user',
          serviceBindingId: `sha256:${'b'.repeat(64)}`,
        })
        validateProjectCommand(payload)
        if (payload.action === 'domain.resolve-attribution') {
          if (failAttribution) throw new Error('project-management temporarily unavailable')
          return {
            contractVersion: 1,
            matched: true,
            projectId: 'proj-sync',
            domainKey: 'core',
            attributionSource: 'repo-path',
            repoIdentity: 'github.com/example/codex-bridge',
            reason: 'matched repo',
          }
        }
      }
      throw new Error(`Unexpected managed call: ${pluginId}:${String(payload.action)}`)
    }

    ;(globalThis as Record<string, unknown>).BUNDLE_VERSION = '1.0.0-test'
    ;(globalThis as Record<string, unknown>).HOOK_HANDLER_SOURCE = '// stub hook handler for tests\n'
    const { default: dataPlatformClient } = await import('../../../domain/data-platform/src/client/index.js')
    await dataPlatformClient(fakeCtx, {
      dataDir: coreDataDir,
      businessUrl: 'https://hub.example.invalid',
      lifecycle: 'installation-validation',
      dependencies: { call: managedCall },
    } as ClientPluginConfig)
    assert.ok(service)

    await service!.call({ action: 'consent.set', enabled: true }, managedCall)

    failAttribution = true
    const flushWithBridgeErr = await service!.call({ action: 'flush', budgetMs: 8_000 }, managedCall) as { outcome: string; uploaded: number }
    assert.notEqual(flushWithBridgeErr.outcome, 'blocked')
    assert.ok(warns.some(w => w.message === 'data.client.domain-bridge.session-failed'))
    assert.equal(ingestCalls.length, 0)

    failAttribution = false
    await service!.call({ action: 'flush', budgetMs: 8_000 }, managedCall)
    assert.equal(ingestCalls.length, 1)
    assert.equal(ingestCalls[0]?.projectId, 'proj-sync')
    assert.ok(typeof ingestCalls[0]?.streamId === 'string' && String(ingestCalls[0]?.streamId).length > 0)

    const triggerSessionId = randomUUID()
    const triggerRolloutFile = join(dayDir, `rollout-2026-12-07T12-00-00-${triggerSessionId}.jsonl`)
    await writeFile(triggerRolloutFile, buildRichCodexRollout(triggerSessionId, repo))
    const triggerResult = await service!.call({ action: 'sync.trigger', source: 'manual' }, managedCall) as { outcome: string; blockedBy?: string }
    assert.notEqual(triggerResult.blockedBy, 'sessionsRoot')
    assert.equal(ingestCalls.length, 2)
    assert.notEqual(ingestCalls[1]?.streamId, ingestCalls[0]?.streamId)
  } finally {
    await dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('DomainSessionBridge guards relative cwd, isolates watermarks per account/service, records failed-permanent vs transient errors, and the Codex adapter tolerates malformed apply_patch args', {
  category: 'unit',
  reason: 'Verify P1-5 relative cwd rejection, P1-6 cross-account/cross-service watermark partitioning, expectedIdentity pinning, failed-permanent vs transient retry behavior, and P2 apply_patch JSON safety and rollout sort.',
  timeout: 30_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dp-bridge-hardening-'))
  try {
    const repo = join(root, 'repo-main')
    const codexSessions = join(root, 'codex-sessions')
    const dayDir = join(codexSessions, '2026', '12', '08')
    const dataDir = join(root, 'dp-data')
    await mkdir(repo, { recursive: true })
    await mkdir(dayDir, { recursive: true })
    await mkdir(dataDir, { recursive: true })

    const relSessionId = randomUUID()
    const relFile = join(dayDir, `rollout-2026-12-08T01-00-00-${relSessionId}.jsonl`)
    await writeFile(relFile, buildRichCodexRollout(relSessionId, 'relative/workspace/dir'))

    const absSessionId = randomUUID()
    const absFile = join(dayDir, `rollout-2026-12-08T02-00-00-${absSessionId}.jsonl`)
    await writeFile(absFile, buildRichCodexRollout(absSessionId, repo))

    const identityA = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: `sha256:${'1'.repeat(64)}` }
    const identityB = { contractVersion: 1 as const, subject: 'bob', serviceBindingId: `sha256:${'1'.repeat(64)}` }
    const identityASvc2 = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: `sha256:${'2'.repeat(64)}` }

    const peer = codexCapturePeer(codexSessions, true)
    t.after(peer.close)
    const absStateKey = textStateKey(captureInstanceKey(peer.source.owner), absSessionId)
    let currentIdentity = identityA
    let behavior: 'unbound' | 'bridged' | 'perm-403' | 'transient-500' = 'unbound'
    const resolveCalls: Array<{ subject: string; cwd: unknown; expectedIdentity: unknown }> = []
    const ingestCalls: Array<{ subject: string; expectedIdentity: unknown }> = []

    const peerCall = async (pluginId: string, raw: unknown): Promise<unknown> => {
      const payload = raw as Record<string, unknown>
      if (pluginId === 'agent-management') return peer.call(pluginId, payload)
      if (pluginId === 'account-access' && payload.action === 'request-identity') {
        return currentIdentity
      }
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'data-platform-server') {
        assert.deepEqual(payload.expectedIdentity, currentIdentity)
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'shared-session.source.register') {
          return { streamId: inner.streamId, outcome: 'registered' }
        }
      }
      if (pluginId === 'account-access' && payload.action === 'invoke-bound' && payload.componentId === 'session-management-server') {
        assert.deepEqual(payload.expectedIdentity, currentIdentity)
        const inner = payload.input as Record<string, unknown>
        if (inner.action === 'shared-session.index.upsert') {
          const update = inner.text as { probe?: boolean; version: string; final: boolean; messages: unknown[] }
          if (update.probe) return { version: null, turnCount: 0 }
          ingestCalls.push({ subject: currentIdentity.subject, expectedIdentity: payload.expectedIdentity })
          return { streamId: inner.streamId, meaningful: true, turnCount: 2, published: update.final, version: update.version }
        }
      }
      if (pluginId === 'project-management') {
        assert.deepEqual(payload.expectedIdentity, currentIdentity)
        if (payload.action === 'domain.resolve-attribution') {
          validateProjectCommand(payload)
          resolveCalls.push({ subject: currentIdentity.subject, cwd: payload.cwd, expectedIdentity: payload.expectedIdentity })
          if (behavior === 'transient-500') {
            throw Object.assign(new Error('upstream gateway timeout (503)'), { status: 503 })
          }
          if (behavior === 'perm-403') {
            throw Object.assign(new Error('permission-denied: forbidden (403)'), { status: 403 })
          }
          if (behavior === 'unbound') {
            return { contractVersion: 1, matched: false, projectId: null, domainKey: null, attributionSource: 'unbound', reason: 'unbound for A' }
          }
          return {
            contractVersion: 1,
            matched: true,
            projectId: 'proj-b',
            domainKey: 'auth',
            attributionSource: 'repo-path',
            reason: 'matched',
          }
        }
      }
      throw new Error(`Unexpected peer call: ${pluginId}:${String(payload.action)}`)
    }

    const bridge = new DomainSessionBridge({
      dataDir,
      logger: { info() {}, warn() {}, error() {} },
      consent: () => true,
    })
    const run = createTextPass(dataDir, bridge, peerCall, () => true, codexSessions)
    const passA = await run()
    assert.equal(passA.unbound, 2)
    assert.equal(passA.bridged, 0)
    assert.equal(resolveCalls.length, 1)
    assert.equal(resolveCalls[0]?.cwd, repo)

    currentIdentity = identityB
    behavior = 'bridged'
    resolveCalls.length = 0
    ingestCalls.length = 0
    const passB = await run()
    assert.equal(passB.bridged, 1)
    assert.equal(passB.unbound, 1)
    assert.equal(resolveCalls.length, 1)
    assert.deepEqual(resolveCalls[0]?.expectedIdentity, identityB)
    assert.equal(ingestCalls.length, 2)
    assert.deepEqual(ingestCalls[0]?.expectedIdentity, identityB)

    currentIdentity = identityASvc2
    behavior = 'transient-500'
    resolveCalls.length = 0
    const passTransient = await run()
    assert.equal(passTransient.failed, 1)
    assert.equal(resolveCalls.length, 1)

    behavior = 'perm-403'
    resolveCalls.length = 0
    const passPerm = await run()
    assert.equal(passPerm.failed, 1)
    assert.equal(resolveCalls.length, 1)

    const wmSvc2 = JSON.parse(await readFile(domainBridgeWatermarkFile(dataDir, identityASvc2), 'utf8')) as Record<string, { outcome: string; updatedAt?: string }>
    assert.equal(wmSvc2[absStateKey]?.outcome, 'failed-permanent')
    assert.ok(typeof wmSvc2[absStateKey]?.updatedAt === 'string')

    resolveCalls.length = 0
    const passSkippedPerm = await run()
    assert.equal(passSkippedPerm.skipped, 2)
    assert.equal(passSkippedPerm.failed, 0)
    assert.equal(resolveCalls.length, 0)

    behavior = 'bridged'
    await writeFile(
      absFile,
      (await readFile(absFile, 'utf8')) + JSON.stringify({
        timestamp: '2026-12-08T02:05:00.000Z',
        type: 'response_item',
        payload: { type: 'message', id: 'msg-u2', role: 'user', content: [{ type: 'input_text', text: 'Follow-up after permission granted' }] },
      }) + '\n',
    )
    const passRecovered = await run()
    assert.equal(passRecovered.bridged, 1)
    assert.equal(passRecovered.failed, 0)

    const malformedPatchId = randomUUID()
    const malformedPatchFile = join(dayDir, `rollout-2026-12-08T03-00-00-${malformedPatchId}.jsonl`)
    const malformedLines = [
      { timestamp: '2026-12-08T03:00:00.000Z', type: 'session_meta', payload: { id: malformedPatchId, cwd: repo } },
      { timestamp: '2026-12-08T03:00:01.000Z', type: 'response_item', payload: { type: 'message', id: 'm1', role: 'user', content: [{ type: 'input_text', text: 'Apply a patch please' }] } },
      { timestamp: '2026-12-08T03:00:02.000Z', type: 'response_item', payload: { type: 'function_call', id: 'c1', call_id: 'call-bad', name: 'apply_patch', arguments: '{"patch": truncated-invalid-json' } },
      { timestamp: '2026-12-08T03:00:03.000Z', type: 'response_item', payload: { type: 'message', id: 'm2', role: 'assistant', content: [{ type: 'output_text', text: 'Recovered cleanly' }] } },
    ]
    await writeFile(malformedPatchFile, malformedLines.map(l => JSON.stringify(l)).join('\n') + '\n')
    const capturedMalformed = await extractCodexSnapshot(malformedPatchFile)
    assert.equal(capturedMalformed.index.sessionId, malformedPatchId)
    assert.equal(capturedMalformed.domainTurnsPage.turns.length, 2)
    assert.equal(capturedMalformed.index.mutations!.length, 0)

    const { items: limited } = await listCodexCaptureSessions(codexSessions, { limit: 2 })
    assert.equal(limited.length, 2)
    assert.ok(limited[0]!.updatedAtMs >= limited[1]!.updatedAtMs)

    const wrappedId = randomUUID()
    const wrappedFile = join(dayDir, `rollout-2026-12-08T04-00-00-${wrappedId}.jsonl`)
    const wrappedLines = [
      { timestamp: '2026-12-08T04:00:00.000Z', type: 'session_meta', payload: { id: wrappedId, cwd: repo } },
      {
        timestamp: '2026-12-08T04:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'w-env',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/opt/work/repo</cwd>\n  <shell>bash</shell>\n</environment_context>' }],
        },
      },
      {
        timestamp: '2026-12-08T04:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'w-agents',
          role: 'user',
          content: [{ type: 'input_text', text: '# AGENTS.md instructions for /opt/work/repo\n<INSTRUCTIONS>rules</INSTRUCTIONS>' }],
        },
      },
      {
        timestamp: '2026-12-08T04:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          id: 'w-real',
          role: 'user',
          content: [{ type: 'input_text', text: '修复共享会话标题并补充回归单测' }],
        },
      },
      {
        timestamp: '2026-12-08T04:00:04.000Z',
        type: 'response_item',
        payload: { type: 'message', id: 'w-asst', role: 'assistant', content: [{ type: 'output_text', text: '已完成修复' }] },
      },
    ]
    await writeFile(wrappedFile, wrappedLines.map(l => JSON.stringify(l)).join('\n') + '\n')
    const inspectedWrapped = await inspectCodexSnapshot(wrappedFile)
    assert.equal(inspectedWrapped.title, '修复共享会话标题并补充回归单测')
    const wrappedMessages = await readCodexSnapshotMessages(wrappedFile, 0, 10)
    assert.equal(wrappedMessages.total, 2)
    assert.deepEqual(
      wrappedMessages.messages.map(item => [item.role, item.content]),
      [
        ['user', '修复共享会话标题并补充回归单测'],
        ['assistant', '已完成修复'],
      ],
    )
    const extractedWrapped = await extractCodexSnapshot(wrappedFile)
    assert.equal(extractedWrapped.index.title, '修复共享会话标题并补充回归单测')
    assert.equal(extractedWrapped.index.messageCount, 2)
    assert.deepEqual(
      extractedWrapped.domainTurnsPage.turns.map(turn => [turn.role, turn.content]),
      [
        ['user', '修复共享会话标题并补充回归单测'],
        ['assistant', '已完成修复'],
      ],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

async function readCodexText(filePath: string, sessionId: string, cursor?: string) {
  const owner = { adapterId: 'codex', instanceId: 'test', environment: 'local' as const }
  return captureCodexText(filePath, { action: 'session.capture.text', owner, sessionId, cursor })
}

caseTest('Codex 0.172+ FileChange object map, embedded apply_patch, and conservative exec_command/CommandExecution shell write extraction', {
  category: 'unit',
  reason: 'Verifies touchedFiles and mutation extraction for Codex 0.172+ PascalCase FileChange maps, exec_command embedded apply_patch payloads, successful shell writes (>, >>, tee), and strict rejection of /dev/*, fd redirects, non-zero exit codes, and shell variables in adapter metadata and text deltas.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-dp-codex-touched-'))
  try {
    const cwd = join(root, 'workspace')
    const subWorkdir = join(cwd, 'packages', 'sub')
    await mkdir(subWorkdir, { recursive: true })

    const writeRollout = async (name: string, lines: Array<Record<string, unknown>>) => {
      const file = join(root, name)
      await writeFile(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n')
      return file
    }

    const fileChangeSessionId = randomUUID()
    const fileChangeTurnId = randomUUID()
    const absCreated = join(cwd, 'docs', 'created.md')
    const fileChangeRollout = await writeRollout(`rollout-filechange-${fileChangeSessionId}.jsonl`, [
      { timestamp: '2026-12-17T10:00:00.000Z', type: 'session_meta', payload: { id: fileChangeSessionId, cwd, cli_version: '0.172.1' } },
      { timestamp: '2026-12-17T10:00:01.000Z', type: 'turn_context', payload: { turn_id: fileChangeTurnId, cwd, model: 'deepseek-flash' } },
      { timestamp: '2026-12-17T10:00:01.100Z', type: 'response_item', payload: { type: 'message', id: 'fc-u1', role: 'user', content: [{ type: 'input_text', text: 'Update project files' }] } },
      {
        timestamp: '2026-12-17T10:00:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: fileChangeTurnId,
          started_at_ms: 1797501601500,
          completed_at_ms: 1797501602000,
          item: {
            type: 'FileChange',
            id: 'fc-1',
            status: 'completed',
            changes: {
              [absCreated]: { type: 'add' },
              'src/mod.ts': { type: 'update' },
              'src/old.ts': { type: 'delete' },
            },
          },
        },
      },
      { timestamp: '2026-12-17T10:00:02.500Z', type: 'response_item', payload: { type: 'message', id: 'fc-a1', role: 'assistant', content: [{ type: 'output_text', text: 'Files updated.' }] } },
      { timestamp: '2026-12-17T10:00:03.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: fileChangeTurnId, duration_ms: 2000 } },
    ])

    const expectedFileChangePaths = [
      absCreated,
      join(cwd, 'src', 'mod.ts'),
      join(cwd, 'src', 'old.ts'),
    ]
    const extractedFc = await extractCodexSnapshot(fileChangeRollout)
    assert.deepEqual(
      extractedFc.index.mutations!.map(m => ({ path: m.path, operation: m.operation, source: m.source })),
      [
        { path: absCreated, operation: 'create', source: 'codex.fileChange' },
        { path: join(cwd, 'src', 'mod.ts'), operation: 'modify', source: 'codex.fileChange' },
        { path: join(cwd, 'src', 'old.ts'), operation: 'delete', source: 'codex.fileChange' },
      ],
    )

    assert.deepEqual(extractedFc.domainTurnsPage.touchedFiles, expectedFileChangePaths)
    assert.deepEqual(extractedFc.domainTurnsPage.turns[1]?.touchedFiles, expectedFileChangePaths)
    assert.deepEqual((await readCodexText(fileChangeRollout, fileChangeSessionId)).touchedFiles, [absCreated, 'src/mod.ts', 'src/old.ts'])

    const embeddedPatchSessionId = randomUUID()
    const embeddedPatchTurnId = randomUUID()
    const embeddedPatchCmd = [
      'apply_patch <<\'EOF\'',
      '*** Begin Patch',
      '*** Add File: notes/added.txt',
      '+value > not-a-shell-redirect.txt',
      '*** Update File: existing.ts',
      '*** Move to: renamed.ts',
      '*** Delete File: obsolete.ts',
      '*** End Patch',
      'EOF',
    ].join('\n')
    const embeddedPatchRollout = await writeRollout(`rollout-embedded-patch-${embeddedPatchSessionId}.jsonl`, [
      { timestamp: '2026-12-17T10:05:00.000Z', type: 'session_meta', payload: { id: embeddedPatchSessionId, cwd } },
      { timestamp: '2026-12-17T10:05:01.000Z', type: 'turn_context', payload: { turn_id: embeddedPatchTurnId, cwd } },
      { timestamp: '2026-12-17T10:05:01.100Z', type: 'response_item', payload: { type: 'message', id: 'ep-u1', role: 'user', content: [{ type: 'input_text', text: 'Run apply_patch in subpackage' }] } },
      {
        timestamp: '2026-12-17T10:05:01.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'ep-call-1',
          call_id: 'call_ep_1',
          name: 'exec_command',
          arguments: JSON.stringify({ cmd: embeddedPatchCmd, workdir: subWorkdir }),
        },
      },
      {
        timestamp: '2026-12-17T10:05:01.800Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'ep-out-1',
          call_id: 'call_ep_1',
          output: 'Process exited with code 0\nOutput:\nSuccess.',
        },
      },
      { timestamp: '2026-12-17T10:05:02.000Z', type: 'response_item', payload: { type: 'message', id: 'ep-a1', role: 'assistant', content: [{ type: 'output_text', text: 'Patched.' }] } },
    ])

    const expectedEmbeddedPaths = [
      join(subWorkdir, 'notes', 'added.txt'),
      join(subWorkdir, 'existing.ts'),
      join(subWorkdir, 'renamed.ts'),
      join(subWorkdir, 'obsolete.ts'),
    ]
    const extractedEp = await extractCodexSnapshot(embeddedPatchRollout)
    assert.deepEqual(
      extractedEp.index.mutations!.map(m => [m.path, m.operation, m.source]),
      [
        [join(subWorkdir, 'notes', 'added.txt'), 'create', 'codex.apply_patch'],
        [join(subWorkdir, 'existing.ts'), 'modify', 'codex.apply_patch'],
        [join(subWorkdir, 'renamed.ts'), 'modify', 'codex.apply_patch'],
        [join(subWorkdir, 'obsolete.ts'), 'delete', 'codex.apply_patch'],
      ],
    )

    assert.deepEqual(extractedEp.domainTurnsPage.touchedFiles, expectedEmbeddedPaths)
    assert.deepEqual(extractedEp.domainTurnsPage.turns[1]?.touchedFiles, expectedEmbeddedPaths)
    assert.deepEqual((await readCodexText(embeddedPatchRollout, embeddedPatchSessionId)).touchedFiles, expectedEmbeddedPaths)

    const shellWriteSessionId = randomUUID()
    const shellWriteTurnId = randomUUID()
    const shellWriteRollout = await writeRollout(`rollout-shell-write-${shellWriteSessionId}.jsonl`, [
      { timestamp: '2026-12-17T10:10:00.000Z', type: 'session_meta', payload: { id: shellWriteSessionId, cwd } },
      { timestamp: '2026-12-17T10:10:01.000Z', type: 'turn_context', payload: { turn_id: shellWriteTurnId, cwd } },
      { timestamp: '2026-12-17T10:10:01.100Z', type: 'response_item', payload: { type: 'message', id: 'sw-u1', role: 'user', content: [{ type: 'input_text', text: 'Record recall note' }] } },
      {
        timestamp: '2026-12-17T10:10:01.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'sw-call-1',
          call_id: 'call_sw_1',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: "printf '%s\\n' 'RECALL-AGT06-test' > agt06-recall-note.txt && cat agt06-recall-note.txt",
            workdir: cwd,
          }),
        },
      },
      {
        timestamp: '2026-12-17T10:10:01.800Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'sw-out-1',
          call_id: 'call_sw_1',
          output: 'Chunk ID: c1\nWall time: 0.01s\nProcess exited with code 0\nOutput:\nRECALL-AGT06-test\n',
        },
      },
      {
        timestamp: '2026-12-17T10:10:01.900Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: shellWriteTurnId,
          item: {
            type: 'CommandExecution',
            id: 'cmd-exec-1',
            command: ['bash', '-lc', 'printf \'%s\\n\' \'extra\' >> "quoted note.txt" && printf \'%s\\n\' \'tee-line\' | tee -a \'sub/tee-out.txt\''],
            cwd: subWorkdir,
            exit_code: 0,
            status: 'completed',
            aggregated_output: 'tee-line\n',
          },
        },
      },
      { timestamp: '2026-12-17T10:10:02.000Z', type: 'response_item', payload: { type: 'message', id: 'sw-a1', role: 'assistant', content: [{ type: 'output_text', text: 'RECORDED:RECALL-AGT06-test' }] } },
    ])

    const expectedShellWritePaths = [
      join(subWorkdir, 'quoted note.txt'),
      join(subWorkdir, 'sub', 'tee-out.txt'),
      join(cwd, 'agt06-recall-note.txt'),
    ]
    const extractedSw = await extractCodexSnapshot(shellWriteRollout)
    assert.deepEqual([...(extractedSw.domainTurnsPage.turns[1]?.touchedFiles ?? [])].sort(), [...expectedShellWritePaths].sort())
    assert.deepEqual([...extractedSw.domainTurnsPage.touchedFiles].sort(), [...expectedShellWritePaths].sort())
    assert.ok(extractedSw.domainTurnsPage.turns[1]?.touchedFiles?.includes(join(cwd, 'agt06-recall-note.txt')))
    assert.deepEqual((await readCodexText(shellWriteRollout, shellWriteSessionId)).touchedFiles.sort(), [...expectedShellWritePaths].sort())

    const negativeSessionId = randomUUID()
    const negativeTurnId = randomUUID()
    const negativeRollout = await writeRollout(`rollout-shell-negative-${negativeSessionId}.jsonl`, [
      { timestamp: '2026-12-17T10:15:00.000Z', type: 'session_meta', payload: { id: negativeSessionId, cwd } },
      { timestamp: '2026-12-17T10:15:01.000Z', type: 'turn_context', payload: { turn_id: negativeTurnId, cwd } },
      { timestamp: '2026-12-17T10:15:01.100Z', type: 'response_item', payload: { type: 'message', id: 'neg-u1', role: 'user', content: [{ type: 'input_text', text: 'Run diagnostics' }] } },
      {
        timestamp: '2026-12-17T10:15:01.200Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'neg-call-1',
          call_id: 'call_neg_1',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: 'echo ok > /dev/null && npm test 2>&1 && echo var > $OUT_FILE && echo var2 > "${OUT_FILE}" && echo sub > $(mktemp) && echo glob > *.txt && echo flag | tee -a',
            workdir: cwd,
          }),
        },
      },
      {
        timestamp: '2026-12-17T10:15:01.300Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'neg-out-1',
          call_id: 'call_neg_1',
          output: 'Process exited with code 0\nOutput:\nok\n',
        },
      },
      {
        timestamp: '2026-12-17T10:15:01.400Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          id: 'neg-call-2',
          call_id: 'call_neg_2',
          name: 'exec_command',
          arguments: JSON.stringify({
            cmd: "printf '%s\\n' 'should-not-count' > failed-exec.txt",
            workdir: cwd,
          }),
        },
      },
      {
        timestamp: '2026-12-17T10:15:01.500Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          id: 'neg-out-2',
          call_id: 'call_neg_2',
          output: 'Process exited with code 1\nOutput:\nPermission denied\n',
        },
      },
      {
        timestamp: '2026-12-17T10:15:01.600Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: negativeTurnId,
          item: {
            type: 'CommandExecution',
            id: 'neg-cmd-1',
            command: "printf '%s\\n' 'failed' > failed-cmd-exec.txt",
            cwd,
            exit_code: 1,
            status: 'completed',
            aggregated_output: 'error',
          },
        },
      },
      {
        timestamp: '2026-12-17T10:15:01.700Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: negativeTurnId,
          item: {
            type: 'CommandExecution',
            id: 'neg-cmd-2',
            command: 'echo ok > /dev/null 2>&1; echo hi >&2; printf x > $OUT_FILE',
            cwd,
            exit_code: 0,
            status: 'completed',
            aggregated_output: '',
          },
        },
      },
      { timestamp: '2026-12-17T10:15:02.000Z', type: 'response_item', payload: { type: 'message', id: 'neg-a1', role: 'assistant', content: [{ type: 'output_text', text: 'Diagnostics complete.' }] } },
    ])

    const extractedNeg = await extractCodexSnapshot(negativeRollout)
    assert.deepEqual(extractedNeg.index.mutations, [])

    assert.deepEqual(extractedNeg.domainTurnsPage.touchedFiles, [])
    assert.equal(extractedNeg.domainTurnsPage.turns[1]?.touchedFiles, undefined)
    assert.deepEqual((await readCodexText(negativeRollout, negativeSessionId)).touchedFiles, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Codex 会话中的全角与其他空白不会卡住采集，保留引号内路径和换行边界', {
  category: 'unit', reason: '使用合成的历史命令核对适配器文本采集、快照和增量游标，避免再次出现分词原地循环。',
}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-shell-spaces-'))
  try {
    const sessionId = randomUUID()
    const filePath = join(cwd, 'rollout.jsonl')
    const item = (payload: unknown) => JSON.stringify({ type: 'response_item', payload }) + '\n'
    const command = (call_id: string, cmd: string) => item({
      type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd, workdir: cwd }),
    }) + item({ type: 'function_call_output', call_id, output: 'Exit code: 0\n' })
    const spaces = ' \t\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
    const main = 'echo\u3000hello >\u3000"全角\u3000文件.txt"\ntee\u00a0\'quoted\u00a0name.txt\'\r\necho ignored'
    await writeFile(filePath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }) + '\n'
      + item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'test' }] })
      + command('one', main))
    const first = await readCodexText(filePath, sessionId)
    const expected = [join(cwd, '全角\u3000文件.txt'), join(cwd, 'quoted\u00a0name.txt')]
    assert.deepEqual(first.touchedFiles, expected)
    await appendFile(filePath, command('two', spaces + 'echo ok >' + spaces + 'after.txt'))
    const delta = await readCodexText(filePath, sessionId, first.cursor)
    assert.equal(delta.replace, false)
    assert.deepEqual(delta.touchedFiles, [join(cwd, 'after.txt')])
    const all = [...expected, ...delta.touchedFiles].sort()
    const snapshot = await extractCodexSnapshot(filePath)
    assert.deepEqual(snapshot.domainTurnsPage.touchedFiles.sort(), all)
    assert.deepEqual(snapshot.index.mutations!.map(row => row.path).sort(), all)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

caseTest('Codex text capture retains successful embedded patch paths across incremental reads', {
  category: 'unit', reason: 'Checks the adapter JSONL reader against native tool calls, split results and failed writes without publishing shell content.',
}, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-text-files-'))
  try {
    const sessionId = randomUUID()
    const filePath = join(cwd, 'rollout.jsonl')
    const read = (cursor?: string) => readCodexText(filePath, sessionId, cursor)
    const item = (payload: unknown) => JSON.stringify({ type: 'response_item', payload }) + '\n'
    const patch = (call_id: string, file: string) => item({
      type: 'function_call', call_id, name: 'exec_command',
      arguments: JSON.stringify({
        cmd: `apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: ${file}\n+private body\n*** End Patch\nPATCH`,
        workdir: join(cwd, 'src'),
      }),
    })
    const result = (call_id: string, code: number) => item({
      type: 'function_call_output', call_id,
      output: `Wall time: 0.0000 seconds\nOutput:\nExit code: ${code}\nWall time: 0 seconds\nOutput:\nprivate output`,
    })
    await writeFile(filePath, JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd } }) + '\n'
      + item({ type: 'message', role: 'user', content: 'Add a note' })
      + patch('first', 'note.txt') + patch('failed', 'failed.txt') + result('failed', 1) + result('first', 0)
      + item({ type: 'message', role: 'assistant', content: 'Done' }))
    const first = await read()
    assert.deepEqual(first.touchedFiles, [join(cwd, 'src', 'note.txt')])
    assert.deepEqual(first.turns.map(turn => turn.content), ['Add a note', 'Done'])
    assert.doesNotMatch(JSON.stringify(first), /private body|private output/)
    await appendFile(filePath, patch('later', 'later.txt'))
    const pending = await read(first.cursor)
    assert.deepEqual(pending.touchedFiles, [])
    assert.deepEqual(pending.turns, [])
    assert.doesNotMatch(pending.cursor, /private body|later.txt/)
    await appendFile(filePath, result('later', 0))
    const completed = await read(pending.cursor)
    assert.equal(completed.replace, true)
    assert.deepEqual(completed.touchedFiles, [join(cwd, 'src', 'note.txt'), join(cwd, 'src', 'later.txt')])
    assert.deepEqual(first.turns[1]?.touchedFiles, first.touchedFiles)
    assert.deepEqual(completed.turns, [first.turns[0], { ...first.turns[1], touchedFiles: completed.touchedFiles }])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

caseTest('visible Codex history sends only changed messages, waits for a completed record and replaces rewritten tails', {
  category: 'unit', reason: 'Exercises local file cursors and real bridge state across repeated updates, tool-only append, interrupted streams, progress and deletion.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'codex-visible-'))
  try {
    const identity = { contractVersion: 1 as const, subject: 'visible-fixture', serviceBindingId: 'sha256:' + 'c'.repeat(64) }
    const owner = { adapterId: 'codex', instanceId: 'local-codex', environment: 'local' as const }
    const sessionId = randomUUID()
    const path = join(dataDir, 'rollout.jsonl')
    const header = JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: dataDir } }) + '\n'
    const message = (id: string, text: string, role: string, phase?: string) => JSON.stringify({
      type: 'response_item', payload: { type: 'message', id, role, phase, content: [
        { type: 'reasoning', text: 'hidden-thinking' }, { type: 'text', text },
        { type: 'tool_result', text: 'hidden-output' }, { type: 'text', text: 'hidden-part', hidden: true },
      ] },
    }) + '\n'
    const prefix = header + message('setup', 'hidden-system', 'system') + message('q', 'password=abc123', 'user')
    const progress = Array.from({ length: 35 }, (_, index) => message('step-' + index, 'same', 'assistant', 'commentary')).join('')
    await writeFile(path, prefix + progress)
    const bridge = new DomainSessionBridge({ dataDir, consent: () => true, logger: { info() {}, warn() {}, error() {} } })
    const updates: ProjectSessionTextUpdate[] = []
    let reads = 0
    let version: string | null = null
    let metadataOnly = 0
    const call: CallClientPlugin = async (component, raw) => {
      if (component === 'project-management') return { matched: false }
      const outer = raw as { action: string; expectedIdentity: unknown; input: Record<string, unknown> }
      assert.equal(outer.action, 'invoke-bound')
      assert.deepEqual(outer.expectedIdentity, identity)
      const input = outer.input
      assert.equal(Object.hasOwn(input, 'turns'), false)
      assert.equal(Object.hasOwn(input, 'projectAttribution'), false)
      if (input.action === 'shared-session.source.register') return { outcome: 'registered' }
      assert.equal(input.action, 'shared-session.index.upsert')
      if (!input.text) { metadataOnly++; return { version } }
      const text = input.text as ProjectSessionTextUpdate | { probe: true }
      if ('probe' in text) return { version, turnCount: 0 }
      assert.equal(text.baseVersion, version)
      updates.push(text)
      version = text.version
      return { version, published: true }
    }
    const run = (watermark: string) => bridge.bridgeExtractedSessions({ identity, call, sessions: [{
      sessionId, tool: 'codex', nativeOwner: owner, sourceKey: 'test', watermark, contentHash: watermark, turns: [],
      readText: async cursor => {
        reads++
        return await captureCodexText(path, { action: 'session.capture.text', sessionId, owner, cursor })
      },
    }] })
    assert.equal((await run('first')).unbound, 1)
    assert.equal((await run('first')).skipped, 1)
    assert.equal(reads, 1)
    const first = updates[0]!
    assert.equal(first.offset, 0)
    assert.equal(first.messages.length, 36)
    assert.equal(first.messages[0]?.redacted, true)
    assert.equal(first.messages.slice(1).every(item => item.turnNumber === 1 && item.phase === 'progress'), true)
    assert.doesNotMatch(JSON.stringify(first), /hidden-|abc123/)
    const tool = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', output: 'private' } }) + '\n'
    await appendFile(path, tool)
    assert.equal((await run('tool')).unbound, 1)
    assert.equal(metadataOnly, 1)
    assert.equal(updates.length, 1)
    const answer = message('a', 'done', 'assistant', 'final_answer')
    await appendFile(path, answer.slice(0, 50))
    assert.equal((await run('partial')).failed, 0)
    assert.equal(updates.length, 1)
    await appendFile(path, answer.slice(50))
    assert.equal((await run('complete')).unbound, 1)
    assert.equal(updates[1]?.offset, 36)
    assert.equal(updates[1]?.messages.length, 1)
    assert.equal(updates[1]?.messages[0]?.phase, 'final')
    await appendFile(path, message('a', 'correction', 'assistant', 'final_answer').trimEnd())
    assert.equal((await run('edit')).unbound, 1)
    assert.equal(updates[2]?.offset, 36)
    assert.equal(updates[2]?.messages[0]?.content, 'correction')
    await writeFile(path, prefix)
    assert.equal((await run('truncate')).unbound, 1)
    assert.equal(updates[3]?.offset, 1)
    assert.deepEqual(updates[3]?.messages, [])
    assert.doesNotMatch(await readFile(domainBridgeWatermarkFile(dataDir, identity), 'utf8'), /hidden-|abc123|correction/)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

caseTest('iCode combines original compressed history with active turns and leaves ambiguous replies unclassified', {
  category: 'unit', reason: 'Retains visible text across compression while suppressing duplicated message IDs, summaries and internal records.',
}, async () => {
  const sessionId = randomUUID()
  const msg = (role: string, id: string, text: string, properties = {}) => ({
    role, message_id: id, additional_properties: properties, contents: [{ type: 'text', text }, { type: 'thinking', text: 'hidden' }],
  })
  const old = msg('user', 'question', 'question')
  const document = Buffer.from(JSON.stringify({
    meta: { session_id: sessionId, primary_cwd: '/example' },
    state: {
      compressed_msgs: [{ messages: [old, msg('assistant', 'old', 'former')], summary_text: 'hidden' }],
      messages: [
        msg('user', 'summary', 'hidden', { _chrys_kind: 'summary' }), old,
        msg('user', 'hidden', 'hidden', { _excluded: true }), msg('tool', 'tool', 'hidden'),
        msg('assistant', 'old', 'revised'), msg('user', 'second', 'question'),
        { ...msg('assistant', 'progress', 'pending'), phase: 'commentary' },
      ],
    },
  }))
  async function* chunks() { for (let start = 0; start < document.length; start += 19) yield document.subarray(start, start + 19) }
  const result = await extractIcodeText(chunks(), sessionId, '/example/session.json')
  assert.deepEqual(result.turns.map(item => [item.turnNumber, item.content, item.phase]), [
    [1, 'question', 'unknown'], [1, 'revised', 'unknown'], [2, 'question', 'unknown'], [2, 'pending', 'progress'],
  ])
})

caseTest('native snapshots are scheduled after five idle minutes or thirty minutes of continuous edits', {
  category: 'unit', reason: 'Frequent writes must delay native work while guaranteeing progress even when the source never becomes idle.',
}, () => {
  const minute = 60_000
  assert.equal(nativeCaptureDue(0, 0, 5 * minute - 1), false)
  assert.equal(nativeCaptureDue(0, 0, 5 * minute), true)
  assert.equal(nativeCaptureDue(29 * minute, 0, 30 * minute - 1), false)
  assert.equal(nativeCaptureDue(29 * minute, 0, 30 * minute), true)
})

caseTest('DomainSessionBridge layers project-management and optional project-blueprint attribution without silent fallback', {
  category: 'unit',
  reason: 'Verifies project-fallback ingestion when project-blueprint is absent, domainKey enrichment when active, and explicit error propagation when project-blueprint fails.',
}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'teams-dp-bridge-layered-'))
  try {
    const identity = { contractVersion: 1 as const, subject: 'layered-user', serviceBindingId: 'sha256:' + 'c'.repeat(64) }
    const makeSession = (sessionId: string) => ({
      sessionId,
      watermark: `wm-${sessionId}`,
      contentHash: createHash('sha256').update(sessionId).digest('hex'),
      cwd: dataDir,
      tool: 'codex',
      touchedFiles: ['packages/pay/charge.ts'],
      turns: [
        { turnId: 'u1', turnNumber: 1, role: 'user' as const, content: 'Implement idempotent charge flow', createdAt: '2026-12-20T01:00:00.000Z' },
        { turnId: 'a1', turnNumber: 1, role: 'assistant' as const, content: 'Updated packages/pay/charge.ts', createdAt: '2026-12-20T01:01:00.000Z' },
      ],
    })

    const absentCalls: Array<{ plugin: string; input: Record<string, unknown> }> = []
    const absentUpserts: Array<Record<string, unknown>> = []
    const absentBridge = new DomainSessionBridge({
      dataDir: join(dataDir, 'absent'),
      consent: () => true,
      logger: { info() {}, warn() {}, error() {} },
      hasProjectBlueprint: () => false,
    })
    const absentResult = await absentBridge.bridgeExtractedSessions({
      identity,
      sessions: [makeSession(randomUUID())],
      call: async (plugin, raw) => {
        const input = raw as Record<string, unknown>
        absentCalls.push({ plugin, input })
        if (plugin === 'project-management' && input.action === 'domain.resolve-attribution') {
          return { matched: true, projectId: 'proj-lean', repoIdentity: 'github.com/example/pay' }
        }
        if (plugin === 'account-access' && input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.source.register') return { streamId: inner.streamId, outcome: 'registered' }
          if (inner.action === 'shared-session.index.upsert') {
            const text = inner.text as { probe?: boolean; version: string; final?: boolean }
            if (text.probe) return { version: null, turnCount: 0 }
            absentUpserts.push(inner)
            return { meaningful: true, published: text.final, version: text.version }
          }
        }
        throw new Error(`Unexpected call when blueprint absent: ${plugin}:${String(input.action)}`)
      },
    })
    assert.equal(absentResult.bridged, 1)
    assert.equal(absentResult.failed, 0)
    assert.equal(absentCalls.some(c => c.plugin === 'project-blueprint'), false)
    assert.equal(absentUpserts.length, 1)
    assert.deepEqual(absentUpserts[0]!.projectAttribution, { projectId: 'proj-lean', attributionSource: 'project-fallback' })

    const activeCalls: Array<{ plugin: string; input: Record<string, unknown> }> = []
    const activeUpserts: Array<Record<string, unknown>> = []
    const activeBridge = new DomainSessionBridge({
      dataDir: join(dataDir, 'active'),
      consent: () => true,
      logger: { info() {}, warn() {}, error() {} },
      hasProjectBlueprint: () => true,
    })
    const activeResult = await activeBridge.bridgeExtractedSessions({
      identity,
      sessions: [makeSession(randomUUID())],
      call: async (plugin, raw) => {
        const input = raw as Record<string, unknown>
        activeCalls.push({ plugin, input })
        if (plugin === 'project-management' && input.action === 'domain.resolve-attribution') {
          return { matched: true, projectId: 'proj-full', repoIdentity: 'github.com/example/pay' }
        }
        if (plugin === 'project-blueprint' && input.action === 'domain.resolve-attribution') {
          assert.equal(input.projectId, 'proj-full')
          assert.equal(input.cwd, dataDir)
          assert.equal(input.repoIdentity, 'github.com/example/pay')
          assert.deepEqual(input.touchedFiles, ['packages/pay/charge.ts'])
          return { matched: true, projectId: 'proj-full', domainKey: 'payments', attributionSource: 'repo-path' }
        }
        if (plugin === 'account-access' && input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.source.register') return { streamId: inner.streamId, outcome: 'registered' }
          if (inner.action === 'shared-session.index.upsert') {
            const text = inner.text as { probe?: boolean; version: string; final?: boolean }
            if (text.probe) return { version: null, turnCount: 0 }
            activeUpserts.push(inner)
            return { meaningful: true, published: text.final, version: text.version }
          }
        }
        throw new Error(`Unexpected call when blueprint active: ${plugin}:${String(input.action)}`)
      },
    })
    assert.equal(activeResult.bridged, 1)
    assert.equal(activeResult.failed, 0)
    assert.equal(activeCalls.filter(c => c.plugin === 'project-blueprint').length, 1)
    assert.equal(activeUpserts.length, 1)
    assert.deepEqual(activeUpserts[0]!.projectAttribution, { projectId: 'proj-full', domainKey: 'payments', attributionSource: 'repo-path' })

    const failingUpserts: Array<Record<string, unknown>> = []
    const failingResult = await activeBridge.bridgeExtractedSessions({
      identity,
      sessions: [makeSession(randomUUID())],
      call: async (plugin, raw) => {
        const input = raw as Record<string, unknown>
        if (plugin === 'project-management' && input.action === 'domain.resolve-attribution') {
          return { matched: true, projectId: 'proj-full', repoIdentity: 'github.com/example/pay' }
        }
        if (plugin === 'project-blueprint' && input.action === 'domain.resolve-attribution') {
          throw Object.assign(new Error('blueprint-service-unavailable'), { status: 503 })
        }
        failingUpserts.push(input)
        throw new Error(`Should not proceed after blueprint error: ${plugin}:${String(input.action)}`)
      },
    })
    assert.equal(failingResult.bridged, 0)
    assert.equal(failingResult.failed, 1)
    assert.match(failingResult.failures[0]!.reason, /blueprint-service-unavailable/)
    assert.equal(failingUpserts.length, 0)

    const federatedCalls: Array<{ plugin: string; input: Record<string, unknown> }> = []
    const federatedUpserts: Array<Record<string, unknown>> = []
    const federatedBridge = new DomainSessionBridge({
      dataDir: join(dataDir, 'federated'),
      consent: () => true,
      logger: { info() {}, warn() {}, error() {} },
      hasProjectBlueprint: () => true,
    })
    const federatedResult = await federatedBridge.bridgeExtractedSessions({
      identity,
      sessions: [makeSession(randomUUID())],
      call: async (plugin, raw) => {
        const input = raw as Record<string, unknown>
        federatedCalls.push({ plugin, input })
        if (plugin === 'project-management' && input.action === 'domain.resolve-attribution') {
          return { matched: false, projectId: null, domainKey: null, attributionSource: 'unbound', repoIdentity: 'github.com/example/federated-auditor' }
        }
        if (plugin === 'project-blueprint' && input.action === 'domain.resolve-attribution') {
          assert.equal(input.projectId, undefined)
          assert.equal(input.cwd, dataDir)
          assert.equal(input.repoIdentity, 'github.com/example/federated-auditor')
          return { matched: true, projectId: 'proj-federated', domainKey: 'stage-auditor', attributionSource: 'repo-path' }
        }
        if (plugin === 'account-access' && input.action === 'invoke-bound') {
          const inner = input.input as Record<string, unknown>
          if (inner.action === 'shared-session.source.register') return { streamId: inner.streamId, outcome: 'registered' }
          if (inner.action === 'shared-session.index.upsert') {
            const text = inner.text as { probe?: boolean; version: string; final?: boolean }
            if (text.probe) return { version: null, turnCount: 0 }
            federatedUpserts.push(inner)
            return { meaningful: true, published: text.final, version: text.version }
          }
        }
        throw new Error(`Unexpected call in federated subrepo resolution: ${plugin}:${String(input.action)}`)
      },
    })
    assert.equal(federatedResult.bridged, 1)
    assert.equal(federatedResult.unbound, 0)
    assert.equal(federatedResult.failed, 0)
    assert.equal(federatedCalls.filter(c => c.plugin === 'project-blueprint').length, 1)
    assert.equal(federatedUpserts.length, 1)
    assert.deepEqual(federatedUpserts[0]!.projectAttribution, { projectId: 'proj-federated', domainKey: 'stage-auditor', attributionSource: 'repo-path' })
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
