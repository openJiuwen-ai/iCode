// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { AcpError, isSessionNotFound, startAcpClient, type AcpClient, type AcpClientOptions, type AcpInboundRequest, type AcpModeId, type AcpUpdate } from '../../../domain/workflow-designer/src/client/acp.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE_ACP = join(HERE, '..', '..', 'support', 'workflow-designer', 'fake-acp.mjs')
const FAKE_ENGINE = join(HERE, '..', '..', 'support', 'workflow-designer', 'fake-engine.mjs')

async function capture(work: () => Promise<unknown> | unknown): Promise<Error> {
  try {
    await work()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected the call to reject')
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'wd-acp-test-'))
}

interface FakeOptions extends Partial<AcpClientOptions> {
  scenario?: string
  recordPath?: string
}

function startFake(options: FakeOptions = {}): AcpClient {
  const { scenario = 'full', recordPath, ...rest } = options
  return startAcpClient({
    binary: process.execPath,
    args: [FAKE_ACP],
    env: { ...process.env, FAKE_ACP_SCENARIO: scenario, ...(recordPath ? { FAKE_ACP_RECORD: recordPath } : {}) },
    ...rest,
  })
}

async function waitFor(check: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await delay(20)
  }
  throw new Error('timed out waiting for the fake ACP server')
}

function readRecords(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

caseTest('acp handshake returns the protocol version, agent info and session modes/models', { category: 'unit', reason: 'The orchestration UI drives session/new for its mode and model pickers, so the handshake must surface sessionId plus both capability lists exactly as the engine reports them.' }, async t => {
  const directory = tempDir()
  const client = startFake()
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  const init = await client.initialize()
  assert.equal(init.protocolVersion, 1)
  assert.equal(init.agentInfo?.name, 'fake-acp')
  assert.equal(init.agentCapabilities?.loadSession, true)

  const state = await client.newSession({ cwd: directory })
  assert.equal(state.sessionId, 'a1b2c3d4e5f6')
  assert.deepEqual(state.modes?.availableModes.map(mode => mode.id), ['manual', 'auto', 'bypass'])
  assert.equal(state.modes?.currentModeId, 'manual')
  assert.deepEqual(state.models?.availableModels.map(model => model.modelId), ['fake-model'])
  assert.equal(state.models?.currentModelId, 'fake-model')

  await client.stop()
})

caseTest('notifications pushed before the session/new response are delivered in order and never dropped', { category: 'unit', reason: 'The engine pushes plan and runtime_update notifications before session/new returns; a newline-framed client must surface them ahead of the response instead of losing them to the reply.' }, async t => {
  const directory = tempDir()
  const events: string[] = []
  const client = startFake({ onUpdate: update => events.push(update.sessionUpdate) })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const state = await client.newSession({ cwd: directory })
  events.push('__resolved__')
  assert.ok(state.sessionId.length > 0)

  const plan = events.indexOf('plan')
  assert.ok(plan >= 0, 'the plan notification must arrive')
  assert.ok(plan < events.indexOf('__resolved__'), 'the plan notification must arrive before session/new resolves')

  await client.stop()
})

caseTest('prompt updates reach onUpdate and responding to session/request_permission with allow completes the turn', { category: 'unit', reason: 'Tool calls and permission prompts are the interactive core of the orchestrator; the client must stream every update and return the engine-selected allow outcome so an approved turn can finish.' }, async t => {
  const directory = tempDir()
  const updates: AcpUpdate[] = []
  let permission: AcpInboundRequest | undefined
  const client = startFake({ onUpdate: update => updates.push(update), onRequest: request => { permission = request } })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const { sessionId } = await client.newSession({ cwd: directory })
  const prompt = client.prompt({ sessionId, text: 'edit the workflow' })
  await waitFor(() => permission !== undefined)

  assert.equal(permission!.method, 'session/request_permission')
  assert.equal(permission!.sessionId, sessionId)
  const params = permission!.params as { options: Array<{ optionId: string; kind: string }> }
  assert.deepEqual(params.options.map(option => option.optionId), ['allow', 'reject'])
  permission!.respond({ outcome: { outcome: 'selected', optionId: 'allow' } })

  const result = await prompt
  assert.equal(result.stopReason, 'end_turn')
  assert.equal(result.userMessageId, 'u1')
  assert.equal(result.usage?.totalTokens, 15)
  assert.ok(updates.some(update => update.sessionUpdate === 'agent_message_chunk'))
  assert.ok(updates.some(update => update.sessionUpdate === 'tool_call'))
  assert.ok(updates.some(update => update.sessionUpdate === 'tool_call_update'))

  await client.stop()
})

caseTest('turn identity, retraction notifications and the declared extension surface cross the transport intact', { category: 'unit', reason: 'From engine 0.30.1 the handshake declares its extension surface, every turn update carries _meta.chrys turn identity, the engine withdraws text through a _chrys notification and the prompt response reports the turn plus the session total: the client must carry all of that through the raw stdio framing.' }, async t => {
  const directory = tempDir()
  const updates: AcpUpdate[] = []
  const notifications: Array<{ method: string; params: unknown }> = []
  const client = startFake({
    scenario: 'turn-frames',
    onUpdate: update => updates.push(update),
    onNotification: (method, params) => notifications.push({ method, params }),
  })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  const init = await client.initialize()
  assert.equal(init.chrys?.apiVersion, 1)
  assert.ok(init.chrys?.methods.includes('session/history'))
  assert.ok(init.chrys?.notifications.includes('chrys/messages_retracted'))

  const { sessionId } = await client.newSession({ cwd: directory })
  const result = await client.prompt({ sessionId, text: '第一回合' })

  assert.equal(result.turnId, 'turn-id-1')
  assert.equal(result.turnNumber, 1)
  assert.equal(result.usage?.totalTokens, 7)
  assert.equal(result.sessionUsage?.totalTokens, 15)

  const chunks = updates.filter(update => update.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(chunks.map(chunk => chunk.messageId), ['prov-1', 'final-1'])
  assert.deepEqual(chunks.map(chunk => chunk._meta?.chrys?.turnId), ['turn-id-1', 'turn-id-1'])
  assert.deepEqual(chunks.map(chunk => chunk._meta?.chrys?.turnNumber), [1, 1])

  const retracted = notifications.find(entry => entry.method === '_chrys/messages_retracted')
  assert.deepEqual(retracted?.params, { sessionId, turnId: 'turn-id-1', messageIds: ['prov-1'] })
  const started = notifications.find(entry => entry.method === '_chrys/turn_started')
  assert.deepEqual(started?.params, { sessionId, turnId: 'turn-id-1', turnNumber: 1, isRetry: false, userMessageId: 'u1' })
  const retry = notifications.find(entry => entry.method === '_chrys/retry_attempt')
  assert.equal((retry?.params as { attempt: number }).attempt, 1)

  await client.stop()
})

caseTest('cancel ends the in-flight prompt with stopReason cancelled', { category: 'unit', reason: 'A long turn is aborted by sending the session/cancel notification; the client must surface the engine cancelling the turn rather than waiting for a normal stopReason.' }, async t => {
  const directory = tempDir()
  const client = startFake({ onRequest: () => { } })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const { sessionId } = await client.newSession({ cwd: directory })
  const prompt = client.prompt({ sessionId, text: 'run a long turn' })
  client.cancel(sessionId)
  const result = await prompt
  assert.equal(result.stopReason, 'cancelled')

  await client.stop()
})

caseTest('setMode switches the mode and surfaces the engine current_mode_update notification', { category: 'unit', reason: 'The orchestrator lets users switch between manual, auto and bypass mid-session; the switch must resolve and the resulting mode change must reach the UI.' }, async t => {
  const directory = tempDir()
  const updates: AcpUpdate[] = []
  const client = startFake({ onUpdate: update => updates.push(update) })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const { sessionId } = await client.newSession({ cwd: directory })
  await client.setMode({ sessionId, modeId: 'bypass' })
  await waitFor(() => updates.some(update => update.sessionUpdate === 'current_mode_update' && update.currentModeId === 'bypass'))

  await client.stop()
})

caseTest('an unknown inbound request is answered with method_not_found instead of being dropped', { category: 'unit', reason: 'Silently ignoring an inbound JSON-RPC request would leave the engine waiting on a response it will never get; the client must reply with -32601 so the protocol fails loudly.' }, async t => {
  const directory = tempDir()
  const recordPath = join(directory, 'records.jsonl')
  const client = startFake({ scenario: 'unknown-request', recordPath })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  await waitFor(() => readRecords(recordPath).some(record => (record.error as { code?: number } | undefined)?.code === -32601))

  const observed = readRecords(recordPath).find(record => (record.error as { code?: number } | undefined)?.code === -32601)!
  assert.match(String((observed.error as { message?: string }).message), /method not found/)
  assert.equal(client.running, true)

  await client.stop()
})

caseTest('a child exit rejects in-flight requests, reports onExit, flips running, and stop stays idempotent', { category: 'unit', reason: 'A crashed engine must fail fast: pending calls reject with the exit code, the client reports not running, and a later stop must not hang or silently swallow calls.' }, async t => {
  const directory = tempDir()
  let exited: { code: number | null; signal: string | null } | undefined
  const client = startFake({ scenario: 'exit-on-new', onExit: info => { exited = info } })
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const failure = await capture(() => client.newSession({ cwd: directory }))
  assert.match(failure.message, /7/)
  assert.equal(client.running, false)
  await waitFor(() => exited !== undefined)
  assert.equal(exited!.code, 7)

  await client.stop()
  await client.stop()
  assert.throws(() => client.cancel('whatever'), /stopped|not running/)
  const rejected = await capture(() => client.initialize())
  assert.match(rejected.message, /stopped|not running/)
})

caseTest('a JSON-RPC error response is surfaced as AcpError with its code and data', { category: 'unit', reason: 'The engine reports operator-visible failures (e.g. an invalid mode) as JSON-RPC errors; the client must preserve the numeric code so callers can branch instead of parsing messages.' }, async t => {
  const directory = tempDir()
  const client = startFake()
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  await client.initialize()
  const { sessionId } = await client.newSession({ cwd: directory })
  const error = await capture(() => client.setMode({ sessionId, modeId: 'nope' as AcpModeId }))
  assert.ok(error instanceof AcpError)
  assert.equal((error as AcpError).code, -32602)
  assert.deepEqual((error as AcpError).data, { modeId: 'nope' })

  await client.stop()
})

caseTest('a non-JSON stdout line fails the client explicitly instead of being skipped as noise', { category: 'unit', reason: 'Newline-framed JSON has no framing to resynchronise on; treating a bad line as dirty noise would silently corrupt every later message, so it must fail the client.' }, async t => {
  const directory = tempDir()
  const client = startFake({ scenario: 'garbage' })
  t.after(() => client.stop())
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  const error = await capture(() => client.initialize())
  assert.match(error.message, /protocol error|not valid JSON/)
  assert.equal(client.running, false)

  const followUp = await capture(() => client.newSession({ cwd: directory }))
  assert.match(followUp.message, /protocol error/)

  await client.stop()
})

caseTest('an ACP client started from a launcher path completes a handshake and mode switch without sending a prompt', { category: 'unit', reason: 'The plugin starts the engine as a subprocess and speaks newline-framed JSON to it (`acp --approval … --workdir …`); that launcher contract must hold end to end. A deterministic engine double keeps it verifiable on every machine instead of only where an engine is installed.' }, async t => {
  const directory = tempDir()
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rmSync(directory, { recursive: true, force: true })]
  t.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'acp launcher cleanup failed')
  })
  const client = startAcpClient({ binary: FAKE_ENGINE, args: ['acp', '--approval', 'manual', '--workdir', directory], cwd: directory })
  cleanups.push(() => client.stop())

  const init = await client.initialize()
  assert.equal(typeof init.protocolVersion, 'number')
  assert.ok(init.protocolVersion >= 1)
  assert.equal(typeof init.agentInfo?.name, 'string')
  assert.ok((init.agentInfo?.name ?? '').length > 0)

  const state = await client.newSession({ cwd: directory })
  assert.equal(typeof state.sessionId, 'string')
  assert.ok(state.sessionId.length > 0)

  await client.setMode({ sessionId: state.sessionId, modeId: 'auto' })
  await client.close(state.sessionId)
  await client.stop()
})

caseTest('a handshake that never comes back fails on the client request timeout instead of hanging forever', { category: 'unit', reason: 'Session preparation no longer runs inside a host call (D63), so nothing upstream bounds a stuck handshake except the client’s own per-request timeout: without it a stalled engine would hold the ACP process and that session’s engine lock indefinitely.' }, async () => {
  const directory = tempDir()
  const client = startFake({ scenario: 'silent-initialize', requestTimeoutMs: 300 })
  try {
    const failure = await capture(() => client.initialize())
    assert.match(failure.message, /timed out after 300ms/, 'the per-request timeout is the only thing that ends a silent engine')
    assert.match(failure.message, /initialize/)
    assert.equal(client.running, true)
    await client.stop()
    assert.equal(client.running, false)
    const after = await capture(() => client.newSession({ cwd: directory }))
    assert.match(after.message, /stopped|not running/)
  } finally {
    await client.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})

caseTest("a session the engine does not have keeps the engine's own reason instead of a bare \"Invalid params\"", { category: 'unit', reason: 'The engine maps every session-state failure to -32602 and puts the real reason in error.data.details, so the client must carry that detail (and expose the not-found fact) or every ACP failure becomes an indistinguishable "Invalid params".' }, async () => {
  const directory = tempDir()
  const client = startFake({ scenario: 'load-missing', cwd: directory })
  try {
    const failure = await capture(() => client.loadSession({ sessionId: 'missing-session', cwd: directory }))
    assert.match(failure.message, /Session not found: missing-session/, 'the engine detail must survive into the error message')
    assert.equal(isSessionNotFound(failure), true, 'the not-found fact is what the restore path branches on')
    assert.equal((failure as AcpError).code, -32602)

    assert.equal(isSessionNotFound(new AcpError('Invalid params: Session belongs to a different workspace', -32602, { details: 'Session belongs to a different workspace' })), false)
    assert.equal(isSessionNotFound(new AcpError('Invalid params', -32602)), false)
  } finally {
    await client.stop()
    rmSync(directory, { recursive: true, force: true })
  }
})
