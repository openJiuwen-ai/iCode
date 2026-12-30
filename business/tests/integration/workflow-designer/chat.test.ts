// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { readPlatformUiHostCapabilities } from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { packWorkflowDesigner } from '../../../domain/workflow-designer/pack.js'
import { createChat, type Chat } from '../../../domain/workflow-designer/src/client/chat.js'
import { scriptKeyOf } from '../../../domain/workflow-designer/src/client/scripts-store.js'
import { AcpError, startAcpClient, type AcpClient, type AcpClientOptions } from '../../../domain/workflow-designer/src/client/acp.js'
import type { ChatPreparation, ChatRead, ChatSession, ScriptCreateResult, ScriptView } from '../../../domain/workflow-designer/src/contract.js'

const SESSION_ID = '3f1c0d9e-7b2a-4c5d-8e6f-0a1b2c3d4e5f'
const FAKE_ENGINE = join(import.meta.dirname, '../../support/workflow-designer/fake-engine.mjs')
const FAKE_ACP = join(import.meta.dirname, '../../support/workflow-designer/fake-acp.mjs')

function fakeEngine(handshake: { chrys?: { apiVersion: number; methods: string[]; notifications: string[] } } = {}) {
  const calls: string[] = []
  let options: AcpClientOptions | undefined
  let stopped = false
  let settle: ((value: { stopReason: string } & Record<string, unknown>) => void) | undefined
  let fail: ((error: Error) => void) | undefined
  let loadError: Error | undefined
  const client: AcpClient = {
    get running() { return !stopped },
    async initialize() {
      calls.push('initialize')
      return { protocolVersion: 1, agentInfo: { name: 'iCode', version: '0.28.0' }, ...handshake }
    },
    async newSession() {
      calls.push('new')
      return {
        sessionId: SESSION_ID,
        modes: { availableModes: [{ id: 'manual', name: 'Manual' }, { id: 'auto', name: 'Auto' }], currentModeId: 'manual' },
        models: { availableModels: [{ modelId: 'm1', name: 'M1' }], currentModelId: 'm1' },
      }
    },
    async loadSession(input) {
      calls.push(`load:${input.sessionId}`)
      if (loadError) throw loadError
      options?.onUpdate?.({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '之前的提问' }, sessionId: input.sessionId })
      options?.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '之前的回答' }, sessionId: input.sessionId })
      return { sessionId: SESSION_ID, modes: { availableModes: [{ id: 'manual', name: 'Manual' }], currentModeId: 'manual' } }
    },
    prompt(input) {
      calls.push(`prompt:${input.text}`)
      return new Promise((resolve, reject) => { settle = resolve; fail = reject })
    },
    cancel(sessionId) { calls.push(`cancel:${sessionId}`) },
    async setMode(input) { calls.push(`mode:${input.modeId}`) },
    async close() { calls.push('close') },
    async stop() { stopped = true; calls.push('stop') },
  }
  return {
    factory: (incoming: AcpClientOptions) => { options = incoming; return client },
    calls,
    options: () => options,
    update: (update: Record<string, unknown>) => options?.onUpdate?.(update as never),
    request: (method: string, params: unknown, respond: (result: unknown) => void) => options?.onRequest?.({ method, params, respond, fail: () => {} }),
    notification: (method: string, params: unknown) => options?.onNotification?.(method, params),
    exit: (code: number | null) => { stopped = true; options?.onExit?.({ code, signal: null }) },
    settle: (stopReason: string, extra: Record<string, unknown> = {}) => settle?.({ stopReason, ...extra }),
    reject: (error: Error) => fail?.(error),
    failLoad: (error: Error) => { loadError = error },
  }
}

const setup = (overrides: Partial<Parameters<typeof createChat>[0]> = {}, handshake: Parameters<typeof fakeEngine>[0] = {}) => {
  const engine = fakeEngine(handshake)
  const chat = createChat({ binary: '/fake/chrys', cwd: '/tmp/workspace', approval: 'auto', startClient: engine.factory, ...overrides })
  return { chat, engine }
}

async function prepare(chat: Chat, input: { sessionId?: string } = {}): Promise<ChatPreparation> {
  chat.beginPrepare(input)
  await chat.awaitPrepare()
  return chat.preparation()
}

async function prepared(chat: Chat, input: { sessionId?: string } = {}): Promise<ChatSession> {
  const state = await prepare(chat, input)
  assert.equal(state.state, 'ready', `expected a ready session, got ${JSON.stringify(state)}`)
  return (state as { state: 'ready'; session: ChatSession }).session
}

caseTest('chat prepares a new session with the engine approval mode and reports its modes', { category: 'unit', reason: 'The orchestrator must start ACP with the plugin approval mode and expose the engine modes so the user can switch them.' }, async () => {
  const { chat, engine } = setup()
  const session = await prepared(chat)
  assert.deepEqual(engine.options()?.args, ['acp', '--approval', 'auto', '--workdir', '/tmp/workspace'])
  assert.equal(engine.options()?.cwd, '/tmp/workspace')
  assert.deepEqual(engine.calls, ['initialize', 'new'])
  assert.deepEqual(session, {
    sessionId: SESSION_ID, resumed: false,
    modes: { available: [{ id: 'manual', name: 'Manual' }, { id: 'auto', name: 'Auto' }], current: 'manual' },
    models: { available: [{ modelId: 'm1', name: 'M1' }], current: 'm1' },
  } satisfies ChatSession)
  const read = chat.read(0) as ChatRead
  assert.equal(read.streaming, false)
  assert.equal(read.unknownUpdates, 0)
  assert.deepEqual(read.permissions, [])
  await chat.close()
})

caseTest('restoring a session goes through load and replays history as events', { category: 'unit', reason: 'Re-entering the orchestrator must resume the stored chat session and render its replayed history instead of starting an empty conversation.' }, async () => {
  const { chat, engine } = setup()
  const session = await prepared(chat, { sessionId: SESSION_ID })
  assert.equal(session.resumed, true)
  assert.deepEqual(engine.calls, ['initialize', `load:${SESSION_ID}`])
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events.map(event => event.kind === 'message' ? `${event.role}:${event.text}` : event.kind), ['user:之前的提问', 'agent:之前的回答', 'restored'])
  assert.equal(read.cursor, 3)
  await chat.close()
})

caseTest('session updates become UI events and unknown subtypes are counted instead of dropped', { category: 'unit', reason: 'The panel renders chunks, tools, plans and usage; a future update shape must be visible as an unknown count rather than silently vanishing.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  engine.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' }, messageId: 'm' })
  engine.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想想' } })
  engine.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: '读文件', kind: 'read', status: 'in_progress' })
  engine.update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' })
  engine.update({ sessionUpdate: 'plan', entries: [{ content: '第一步', status: 'pending', priority: 'high' }] })
  engine.update({ sessionUpdate: 'usage_update', used: 12, size: 100 })
  engine.update({ sessionUpdate: 'session_info_update', title: '新的标题' })
  engine.update({ sessionUpdate: 'current_mode_update', currentModeId: 'bypass' })
  engine.update({ sessionUpdate: 'brand_new_update', payload: 1 })
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events.map(event => event.kind), ['message', 'thought', 'tool', 'tool', 'plan', 'usage', 'info', 'mode'])
  assert.deepEqual(read.events[0], { kind: 'message', role: 'agent', text: '你好', messageId: 'm' })
  assert.deepEqual(read.events[2], { kind: 'tool', toolCallId: 't1', title: '读文件', status: 'in_progress', toolKind: 'read' })
  assert.equal(read.unknownUpdates, 1)
  assert.equal(read.modes?.current, 'bypass', 'a mode update keeps the reported modes in sync')
  await chat.close()
})

caseTest('thought chunks carry their segment identity and channel for the UI to group by', { category: 'unit', reason: 'Since 0.31.0 the engine streams each reasoning segment under its own messageId and names its channel (reasoning vs reasoning summary); the panel groups bubbles by that id and labels the summary channel, so the chat layer must pass both through instead of dropping them. Engines before 0.31.0 send neither field: those events must stay bare rather than carry fabricated ids.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  engine.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先想' }, messageId: 'th1', _meta: { chrys: { segmentId: 's1', channel: 'reasoning', turnId: 't1' } } })
  engine.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '再想' }, messageId: 'th1', _meta: { chrys: { segmentId: 's1', channel: 'reasoning', turnId: 't1' } } })
  engine.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '一句话结论' }, messageId: 'th2', _meta: { chrys: { segmentId: 's2', channel: 'reasoning_summary', turnId: 't1' } } })
  engine.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '裸的旧引擎思考' } })
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events, [
    { kind: 'thought', text: '先想', messageId: 'th1', channel: 'reasoning' },
    { kind: 'thought', text: '再想', messageId: 'th1', channel: 'reasoning' },
    { kind: 'thought', text: '一句话结论', messageId: 'th2', channel: 'reasoning_summary' },
    { kind: 'thought', text: '裸的旧引擎思考' },
  ])
  assert.equal(read.unknownUpdates, 0)
  await chat.close()
})

caseTest('turn identity, retries and retractions become events, and only undeclared notifications count as drift', { category: 'unit', reason: 'The engine now reports the turn it runs, retries inside it and the text it withdrew; the panel must carry those facts instead of silently dropping them. It also declares the extension surface in initialize, so an extension notification the engine never declared is the only honest drift signal.' }, async () => {
  const { chat, engine } = setup({}, {
    chrys: {
      apiVersion: 1,
      methods: ['session/history'],
      notifications: ['chrys/runtime_update', 'chrys/usage_update', 'chrys/turn_started', 'chrys/retry_attempt', 'chrys/messages_retracted'],
    },
  })
  await prepared(chat)
  engine.notification('_chrys/turn_started', { sessionId: SESSION_ID, turnId: 't1', turnNumber: 1, isRetry: false, userMessageId: 'u1' })
  engine.notification('_chrys/retry_attempt', { sessionId: SESSION_ID, turnId: 't1', attempt: 1, maxAttempts: 2, scope: 'connection', delaySeconds: 1, message: '连接中断' })
  engine.notification('_chrys/messages_retracted', { sessionId: SESSION_ID, turnId: 't1', messageIds: ['m2', 'm3'] })
  engine.notification('_chrys/usage_update', { sessionId: SESSION_ID, used: 10, size: 100 })
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events, [
    { kind: 'turnStarted', turnId: 't1', turnNumber: 1, isRetry: false, userMessageId: 'u1' },
    { kind: 'retry', scope: 'connection', attempt: 1, maxAttempts: 2, delaySeconds: 1, message: '连接中断' },
    { kind: 'retracted', messageIds: ['m2', 'm3'] },
  ])
  assert.equal(read.unknownUpdates, 0, 'declared notifications are known, handled or not')

  engine.notification('_chrys/brand_new_notification', { sessionId: SESSION_ID })
  engine.notification('_chrys/messages_retracted', { sessionId: SESSION_ID, messageIds: [] })
  const drifted = chat.read(0) as ChatRead
  assert.equal(drifted.events.length, 3, 'an unrecognizable payload must not become an event')
  assert.equal(drifted.unknownUpdates, 2)

  await chat.send('继续')
  engine.settle('end_turn', { turnId: 't1', turnNumber: 1 })
  await new Promise(resolve => setTimeout(resolve, 0))
  const settled = chat.read(0) as ChatRead
  assert.deepEqual(settled.events.at(-1), { kind: 'turn', stopReason: 'end_turn', turnId: 't1', turnNumber: 1 })
  await chat.close()
})

caseTest('only the runtime notification that carries memory files becomes an event', { category: 'unit', reason: 'The engine sends two runtime updates: the one right after session/new (interpreter and token details, no memory list — normal, must stay silent) and the agent-build one that names the memory files it loaded (the only evidence our AGENTS.md reached the system prompt).' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  engine.notification('_chrys/runtime_update', {
    sessionId: SESSION_ID,
    runtime: { sessionId: SESSION_ID, agentProfile: 'Code', modelProfileId: 'm1', maxContextTokens: 200000, inputTokens: 0 },
  })
  engine.notification('chrys/runtime_update', {
    sessionId: SESSION_ID,
    runtime: { agentProfile: 'Code', memoryFiles: ['/data/scripts/0123456789abcdef/AGENTS.md'] },
  })
  engine.notification('chrys/runtime_update', { sessionId: SESSION_ID, runtime: { agentProfile: 'Code' } })
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events, [{ kind: 'runtime', memoryFiles: ['/data/scripts/0123456789abcdef/AGENTS.md'] }])
  assert.equal(read.unknownUpdates, 1)
  await chat.close()
})

caseTest('a permission request is parked for the user and answered with the engine option shape', { category: 'unit', reason: 'Approval is the only inbound request the engine waits on: the panel must see the real options and answer with the exact outcome shape the engine accepts.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  const answers: unknown[] = []
  engine.request('session/request_permission', {
    sessionId: SESSION_ID,
    toolCall: { toolCallId: 't9', title: 'rm -rf build', kind: 'execute', rawInput: { command: 'rm -rf build' } },
    options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }],
  }, result => answers.push(result))

  const parked = (chat.read(0) as ChatRead).permissions
  assert.equal(parked.length, 1)
  assert.deepEqual(parked[0]?.toolCall, { toolCallId: 't9', title: 'rm -rf build', toolKind: 'execute', rawInput: { command: 'rm -rf build' } })
  assert.deepEqual(parked[0]?.options, [{ optionId: 'allow', name: 'Allow once' }, { optionId: 'reject', name: 'Reject once' }])
  const key = parked[0]!.requestKey
  assert.deepEqual(await chat.answer(key, 'allow'), { answered: true })
  assert.deepEqual([...answers], [{ outcome: { outcome: 'selected', optionId: 'allow' } }])
  assert.deepEqual((chat.read(0) as ChatRead).permissions, [], 'an answered request leaves the queue')
  assert.deepEqual(await chat.answer(key, 'reject'), { answered: false }, 'answering twice must not re-answer')

  engine.request('session/request_permission', { sessionId: SESSION_ID, toolCall: { toolCallId: 't10' }, options: [] }, (result: unknown) => { answers.push(result) })
  const second = (chat.read(0) as ChatRead).permissions[0]!.requestKey
  await chat.answer(second, 'cancel')
  assert.deepEqual(answers[1], { outcome: { outcome: 'cancelled' } })
  await chat.close()
})

caseTest('an ask_user request is parked for the user and answered with the engine answer shape', { category: 'unit', reason: 'The panel must let the user answer an agent question (ask_user) instead of silently replying "no response": the parked question is exposed to the UI and the reply is the positional {answers, cancelled:false} the engine accepts.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  const answers: unknown[] = []
  engine.request('_chrys/request_input', {
    sessionId: SESSION_ID, requestId: 'q1', callerName: 'Code',
    questions: [
      { question: '哪个库？', header: 'Library', options: [{ label: 'tenacity', description: '既有依赖' }] },
      { question: '还有什么约束？' },
    ],
  }, result => answers.push(result))

  const parked = (chat.read(0) as ChatRead).inputs
  assert.equal(parked.length, 1)
  assert.equal(parked[0]?.callerName, 'Code')
  assert.deepEqual(parked[0]?.questions, [
    { question: '哪个库？', header: 'Library', multiSelect: false, options: [{ label: 'tenacity', description: '既有依赖' }] },
    { question: '还有什么约束？', multiSelect: false, options: [] },
  ])

  const key = parked[0]!.requestKey
  assert.deepEqual(await chat.answerInput(key, [{ values: ['tenacity'], note: '仅重试层' }, { values: ['保持传输无关'] }]), { answered: true })
  assert.deepEqual([...answers], [{ cancelled: false, answers: [{ values: ['tenacity'], note: '仅重试层' }, { values: ['保持传输无关'], note: '' }] }])
  assert.deepEqual((chat.read(0) as ChatRead).inputs, [], 'an answered question leaves the queue')
  assert.deepEqual(await chat.answerInput(key, null), { answered: false }, 'answering twice must not re-answer')

  engine.request('_chrys/request_input', { sessionId: SESSION_ID, requestId: 'q2', questions: [{ question: '继续？' }] }, (result: unknown) => answers.push(result))
  const second = (chat.read(0) as ChatRead).inputs[0]!.requestKey
  assert.deepEqual(await chat.answerInput(second, null), { answered: true })
  assert.deepEqual(answers[1], { cancelled: true })
  await chat.close()
})

caseTest('a malformed answer is refused and the question stays parked', { category: 'unit', reason: 'The engine reads a structurally invalid answers payload as no response with no way back, so the client must refuse to send it and keep the question open for the user to correct.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  const answers: unknown[] = []
  engine.request('_chrys/request_input', { sessionId: SESSION_ID, requestId: 'q3', questions: [{ question: '选一个', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] }, (result: unknown) => answers.push(result))
  const key = (chat.read(0) as ChatRead).inputs[0]!.requestKey
  await assert.rejects(chat.answerInput(key, [{ values: ['A', 'B'] }]), /单选/)
  assert.deepEqual(answers, [], 'nothing was sent to the engine')
  assert.equal((chat.read(0) as ChatRead).inputs.length, 1, 'the question is still parked')
  await chat.close()
})

caseTest('a request input without usable questions is answered as no response and surfaced', { category: 'unit', reason: 'An empty or unrecognizable batch has nothing to ask, so replying "no response" is the honest reply; hanging the turn open with no question card would strand the user.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  const answers: unknown[] = []
  engine.request('_chrys/request_input', { sessionId: SESSION_ID, requestId: 'q4', questions: [] }, result => answers.push(result))
  assert.deepEqual(answers, [{ cancelled: true }])
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.inputs, [])
  assert.deepEqual(read.events.at(-1), { kind: 'notice', level: 'warning', message: '引擎发来一条没有可回答内容的提问，已按「用户未响应」回复。' })
  await chat.close()
})

caseTest('sending is rejected while a turn is in flight and the turn result becomes an event', { category: 'unit', reason: 'The chat must keep one turn at a time and report the stop reason, including failures, as streamed events rather than as a silent end.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  assert.deepEqual(await chat.send('把 slow 节点超时改成 60'), { accepted: true })
  await assert.rejects(chat.send('再来一句'), /当前回合还在进行中/)
  assert.equal((chat.read(0) as ChatRead).streaming, true)
  engine.settle('end_turn')
  await new Promise(resolve => setTimeout(resolve, 0))
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events.map(event => event.kind), ['message', 'turn'])
  assert.deepEqual(read.events[0], { kind: 'message', role: 'user', text: '把 slow 节点超时改成 60' })
  assert.deepEqual(read.events[1], { kind: 'turn', stopReason: 'end_turn' })
  assert.equal(read.streaming, false)

  await chat.send('第二句')
  engine.reject(new Error('引擎挂了'))
  await new Promise(resolve => setTimeout(resolve, 0))
  const failed = chat.read(read.cursor) as ChatRead
  assert.deepEqual(failed.events, [
    { kind: 'message', role: 'user', text: '第二句' },
    { kind: 'turn', stopReason: 'error', error: '引擎挂了' },
  ])
  assert.equal(failed.error, '引擎挂了')
  await chat.close()
})

caseTest('stopping a turn sends the engine cancel notification', { category: 'unit', reason: 'The stop button must reach the engine as the cancel notification, which is the only way an in-flight turn can be ended.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  await chat.send('长回合')
  assert.deepEqual(await chat.stop(), { stopped: true })
  assert.ok(engine.calls.includes(`cancel:${SESSION_ID}`))
  await chat.close()
})

caseTest('a finished turn voids parked requests but keeps the event history intact', {
  category: 'unit',
  reason: 'The engine never revokes an issued request_permission or ask_user: turn cancel only abandons its own wait, so once the turn ends the parked entries are dead cards that the panel would keep rendering (and clicking them would lie about success). Voiding them must not touch the conversation history — the event buffer is the only record of what was said. A turn that ends on its own (engine timeout handled as no response) must void them too, not just a user stop.',
}, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  await chat.send('长回合')
  engine.request('session/request_permission', { sessionId: SESSION_ID, toolCall: { toolCallId: 't9', title: 'rm -rf build', kind: 'execute' }, options: [] }, () => {})
  engine.request('_chrys/request_input', { sessionId: SESSION_ID, requestId: 'q1', questions: [{ question: '继续？' }] }, () => {})
  const withCards = chat.read(0) as ChatRead
  assert.equal(withCards.permissions.length, 1)
  assert.equal(withCards.inputs.length, 1)

  assert.deepEqual(await chat.stop(), { stopped: true })
  const afterStop = chat.read(0) as ChatRead
  assert.deepEqual(afterStop.permissions, [], 'a cancelled turn voids parked approval cards')
  assert.deepEqual(afterStop.inputs, [], 'a cancelled turn voids parked question cards')
  assert.deepEqual(afterStop.events, withCards.events, 'voiding dead cards must not touch the history')

  engine.settle('cancelled')
  await new Promise(resolve => setTimeout(resolve, 0))
  const afterTurn = chat.read(0) as ChatRead
  assert.deepEqual(afterTurn.events, [...withCards.events, { kind: 'turn', stopReason: 'cancelled' }])
  assert.equal(afterTurn.streaming, false)

  assert.deepEqual(await chat.answer(withCards.permissions[0]!.requestKey, 'allow'), { answered: false })
  assert.deepEqual(await chat.answerInput(withCards.inputs[0]!.requestKey, null), { answered: false })

  await chat.send('第二轮')
  engine.request('session/request_permission', { sessionId: SESSION_ID, toolCall: { toolCallId: 't11' }, options: [] }, () => {})
  assert.equal((chat.read(0) as ChatRead).permissions.length, 1)
  engine.settle('end_turn')
  await new Promise(resolve => setTimeout(resolve, 0))
  const ended = chat.read(0) as ChatRead
  assert.deepEqual(ended.permissions, [], 'a turn that ends on its own voids its parked cards too')
  assert.deepEqual(ended.inputs, [], 'a turn that ends on its own voids its parked questions too')
  await chat.close()
})

caseTest('the event buffer reports truncation instead of pretending to be complete', { category: 'unit', reason: 'A bounded buffer must admit what it dropped: a long session must not look like a complete history.' }, async () => {
  const { chat, engine } = setup({ maxEvents: 2 })
  await prepared(chat)
  for (const text of ['一', '二', '三']) engine.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events.map(event => event.kind === 'message' ? event.text : event.kind), ['二', '三'])
  assert.equal(read.truncated, true)
  assert.equal(read.cursor, 3)
  await chat.close()
})

caseTest('an engine exit is reported and later sends are rejected', { category: 'unit', reason: 'When the ACP process dies the panel must show it happened and stop accepting input instead of silently swallowing prompts.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  engine.exit(1)
  const read = chat.read(0) as ChatRead
  assert.deepEqual(read.events.at(-1), { kind: 'exit', code: 1 })
  assert.match(String(read.error), /ACP 会话进程已退出/)
  await assert.rejects(chat.send('还在吗'), /ACP 会话进程已退出/)
  await chat.close()
})

caseTest('closing the chat stops the client and prepares again from scratch', { category: 'unit', reason: 'Switching work items closes the ACP process; the plugin must not keep a dead client around and must not report a stale session.' }, async () => {
  const { chat, engine } = setup()
  await prepared(chat)
  await chat.close()
  assert.ok(engine.calls.includes('stop'))
  assert.deepEqual(chat.read(0), { events: [], cursor: 0, truncated: false, streaming: false, unknownUpdates: 0, permissions: [], inputs: [], preparation: { state: 'preparing' } }, 'a closed chat reports no stale session')
  await assert.rejects(chat.send('还在吗'), /会话还没准备好/)
  await chat.close()
})

caseTest('a handshake the engine never answers ends the preparation as failed and takes the ACP process with it', { category: 'unit', reason: 'Because preparation runs in the background, a failed handshake has no caller to hand the process to: if the chat did not stop it, a stuck engine would leave an orphan ACP process holding that work item’s session lock, and every retry would add another one. A real ACP child (the fake server) proves the process is really gone.' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wd-chat-silent-'))
  const started: AcpClient[] = []
  const chat = createChat({
    binary: process.execPath, cwd: directory, approval: 'auto',
    startClient: options => {
      const client = startAcpClient({ ...options, binary: process.execPath, args: [FAKE_ACP], env: { ...options.env, FAKE_ACP_SCENARIO: 'silent-initialize' }, requestTimeoutMs: 300 })
      started.push(client)
      return client
    },
  })
  try {
    chat.beginPrepare({})
    await chat.awaitPrepare()
    const state = chat.preparation()
    assert.equal(state.state, 'failed', 'a stuck handshake is a failure, not an eternal "preparing"')
    const problem = state.state === 'failed' ? state.problem : ''
    assert.match(problem, /timed out after 300ms/, `the reason must name the real problem (got: ${problem})`)
    assert.equal(started.length, 1)
    assert.equal(started[0]!.running, false, 'the chat must not leave the ACP process behind after a failed preparation')
    assert.equal(chat.usable(), false)
    assert.equal(chat.read(0).error !== undefined, true, 'the read model carries the failure')
  } finally {
    await chat.close()
    await rm(directory, { recursive: true, force: true })
  }
})

caseTest('the plugin prepares an ACP session through the business layer with the launcher it resolved', { category: 'unit', reason: 'The business layer must assemble the launcher argv, start the resolved engine and accept session/new; closing the plugin must take that process with it. A deterministic engine double exercises that assembly and lifecycle on every machine, instead of only where an engine is installed.', timeout: 120_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-workflow-designer-chat-'))
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'workflow-designer-chat-test', emit: () => {} })
  telemetry.provide(context)
  await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
  const previousBinary = process.env.ICODE_CHRYS_BINARY
  const previousAcpSession = process.env.FAKE_ACP_SESSION_ID
  process.env.ICODE_CHRYS_BINARY = FAKE_ENGINE
  process.env.FAKE_ACP_SESSION_ID = SESSION_ID
  try {
    const artifact = await packWorkflowDesigner('1.0.0', join(root, 'workflow-designer.json'))
    const directory = join(root, 'bundle')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
    await host.restore()
    await host.apply(artifact.manifest, directory)

    const target = join(root, '.chrys', 'workflows', 'session_probe.py')
    const creation = await host.call('workflow-designer', { action: 'script.create', title: '会话探针', workflowId: 'session_probe', scriptPath: target }) as ScriptCreateResult
    assert.equal(creation.created, true)
    const created = creation.entry
    assert.equal(created.key, scriptKeyOf(target), '新建即定路径（D79）：键就是保存路径的摘要，此后不变')
    const started = await host.call('workflow-designer', { action: 'session.prepare', key: created.key }) as ChatPreparation
    assert.deepEqual(started, { state: 'preparing' }, 'session.prepare must not block the host call until the engine answers')
    const readOf = async (): Promise<ChatRead> => await host.call('workflow-designer', { action: 'session.read', key: created.key, cursor: 0 }) as ChatRead
    const waitForSession = async (): Promise<ChatSession> => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const read = await readOf()
        if (read.preparation.state === 'ready') return read.preparation.session
        assert.equal(read.preparation.state, 'preparing', JSON.stringify(read.preparation))
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error('the session never became ready')
    }
    const session = await waitForSession()
    assert.equal(session.sessionId, SESSION_ID)
    assert.equal(session.resumed, false)
    assert.deepEqual(session.modes?.available.map(mode => mode.id).sort(), ['auto', 'bypass', 'manual'])
    const read = await readOf()
    assert.equal(read.events.some(event => event.kind === 'message'), false, 'a fresh session has no replayed conversation')
    assert.ok(read.events.every(event => event.kind === 'plan' || event.kind === 'notice' || event.kind === 'runtime'), `unexpected fresh-session events: ${JSON.stringify(read.events)}`)
    assert.equal(read.streaming, false)

    const view = await host.call('workflow-designer', { action: 'script.read', key: created.key }) as ScriptView
    const sessionDir = dirname(view.sessionScriptPath)
    assert.ok(sessionDir.endsWith(join('scripts', created.key)), `会话工作目录必须是 <dataDir>/scripts/<key>：${sessionDir}`)
    assert.equal(basename(view.sessionScriptPath), 'session_probe.py', '工作副本是键目录下的 <workflowId>.py')
    assert.ok(existsSync(join(sessionDir, 'AGENTS.md')), `AGENTS.md must be written before session/new：${sessionDir}`)
    const agents = await readFile(join(sessionDir, 'AGENTS.md'), 'utf8')
    assert.match(agents, /workflow validate/)
    assert.match(agents, /标记区/)
    assert.ok(existsSync(join(sessionDir, 'docs', 'README.md')), 'docs/README.md must be written as well')
    const snapshot = join(sessionDir, 'docs', 'chrys-sdk')
    if (existsSync(join(snapshot, 'chrys', 'workflows', '__init__.py'))) {
      assert.ok(existsSync(join(snapshot, 'SOURCE.txt')), 'a copied SDK snapshot must come with SOURCE.txt')
      assert.ok(existsSync(join(snapshot, '.digest')))
    } else {
      assert.match(agents, /这次没有 SDK 快照/)
    }

    const plansOf = async (): Promise<number> => (await readOf()).events.filter(event => event.kind === 'plan').length
    let plans = read.events.filter(event => event.kind === 'plan').length
    for (let attempt = 0; attempt < 20 && plans === 0; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50))
      plans = await plansOf()
    }
    const again = await host.call('workflow-designer', { action: 'session.prepare', key: created.key }) as ChatPreparation
    assert.equal(again.state, 'ready', 're-entering reuses the live session, so preparation answers immediately')
    assert.equal(again.state === 'ready' ? again.session.sessionId : undefined, session.sessionId, 're-entering must reuse the live session')
    const reread = await readOf()
    assert.equal(reread.events.filter(event => event.kind === 'plan').length, plans, 're-entering must not create a second engine session')
    assert.equal(reread.events.filter(event => event.kind === 'notice').length, 0, 're-entering must not repeat the recovery notice')

    assert.deepEqual(await host.call('workflow-designer', { action: 'session.release', key: created.key }), { released: true })
    assert.equal((await host.call('workflow-designer', { action: 'session.prepare', key: created.key }) as ChatPreparation).state, 'preparing')
    const recreated = await waitForSession()
    assert.equal(recreated.resumed, false, 'preparing alone must not record a session id, so the next prepare is a fresh session')

    assert.deepEqual(await host.call('workflow-designer', { action: 'session.send', key: created.key, text: '把标题改一下' }), { accepted: true })
    let requestKey: string | undefined
    for (let attempt = 0; attempt < 200 && requestKey === undefined; attempt += 1) {
      requestKey = (await readOf()).permissions[0]?.requestKey
      if (requestKey === undefined) await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.ok(requestKey !== undefined, 'the engine permission request never arrived')
    assert.deepEqual(await host.call('workflow-designer', { action: 'session.answer', key: created.key, requestKey, decision: 'allow' }), { answered: true })
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (!(await readOf()).streaming) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal((await readOf()).streaming, false, 'the answered turn must finish before the process is folded')
    assert.deepEqual(await host.call('workflow-designer', { action: 'session.release', key: created.key }), { released: true })
    assert.equal((await host.call('workflow-designer', { action: 'session.prepare', key: created.key }) as ChatPreparation).state, 'preparing')
    const resumed = await waitForSession()
    assert.equal(resumed.resumed, true, 'after the first prompt the recorded id must drive the restore')
    assert.equal(resumed.sessionId, SESSION_ID)
    assert.ok((await readOf()).events.some(event => event.kind === 'restored'), 'the restored conversation is replayed as events')

    assert.deepEqual(await host.call('workflow-designer', { action: 'session.mode', key: created.key, modeId: 'manual' }), { modes: { available: resumed.modes?.available, current: 'manual' } })
    assert.deepEqual(await host.call('workflow-designer', { action: 'session.stop', key: created.key }), { stopped: true }, 'the cancel notification is sent for an idle session too')
    assert.deepEqual(await host.call('workflow-designer', { action: 'session.release', key: created.key }), { released: true })
    await assert.rejects(async () => { await host.call('workflow-designer', { action: 'session.read', key: created.key, cursor: 0 }) }, /还没准备好/)
  } finally {
    if (previousBinary === undefined) delete process.env.ICODE_CHRYS_BINARY
    else process.env.ICODE_CHRYS_BINARY = previousBinary
    if (previousAcpSession === undefined) delete process.env.FAKE_ACP_SESSION_ID
    else process.env.FAKE_ACP_SESSION_ID = previousAcpSession
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('a recorded session the engine no longer has is replaced, with a stated reason', { category: 'unit', reason: 'The engine persists metadata only for sessions that were used, so a recorded id can legitimately be gone (created and then torn down by a restart). Treating that as a hard error strands the panel, while starting a fresh session without saying so would hide that the old conversation is gone.' }, async () => {
  const { chat, engine } = setup()
  engine.failLoad(new AcpError(`Invalid params: Session not found: ${SESSION_ID}`, -32602, { details: `Session not found: ${SESSION_ID}` }))
  const session = await prepared(chat, { sessionId: SESSION_ID })
  assert.equal(session.resumed, false, 'a missing session must not be reported as restored')
  assert.deepEqual(engine.calls, ['initialize', `load:${SESSION_ID}`, 'new'], 'the recovery creates a new session')
  const read = chat.read(0) as ChatRead
  assert.deepEqual(
    read.events.map(event => event.kind === 'notice' ? `${event.level}:${event.message}` : event.kind),
    ['warning:原来的对话在引擎里已不存在（引擎没有这条会话记录），已新建会话。'],
  )
  await chat.close()
})

caseTest('other restore failures stay honest errors instead of silently starting a new session', { category: 'unit', reason: 'A cwd mismatch, an ambiguous id or a session in use are real inconsistencies: quietly opening a second session would hide them, so only the engine stating the session is missing may be recovered.' }, async () => {
  const { chat, engine } = setup()
  engine.failLoad(new AcpError('Invalid params: Session belongs to a different workspace', -32602, { details: 'Session belongs to a different workspace' }))
  const failure = await prepare(chat, { sessionId: SESSION_ID })
  assert.equal(failure.state, 'failed', 'a real inconsistency is a failed preparation, not a silent new session')
  assert.match(failure.state === 'failed' ? failure.problem : '', /belongs to a different workspace/)
  assert.deepEqual(engine.calls, ['initialize', `load:${SESSION_ID}`, 'stop'], 'no second session may be created for a real inconsistency')
  await chat.close()
})

caseTest('a live session is handed back as-is so re-entering the panel cannot prepare a second one', { category: 'unit', reason: 'Preparation is per work item, not per page visit: the caller needs to see the session already running for this workspace (id, modes, models) so it reuses it instead of creating another engine session and appending another plan to the same conversation.' }, async () => {
  const { chat, engine } = setup()
  assert.equal(chat.current(), undefined, 'before the first prepare there is nothing to reuse')
  const session = await prepared(chat)
  assert.deepEqual(chat.current(), session, 'the live session comes back exactly as prepared, models included')
  await chat.close()
  assert.equal(chat.current(), undefined, 'a closed chat must not offer a stale session')
  assert.equal(engine.calls.filter(call => call === 'new').length, 1, 'asking for the current session never creates one')
})

caseTest('the missing-session hook fires only when the engine says the session is gone', { category: 'unit', reason: 'A recorded id the engine still has must stay on record (it is resumable); one the engine lost must be cleared, otherwise every later visit repeats the same doomed restore and the same warning.' }, async () => {
  const forgotten: string[] = []
  const live = setup({ onMissingSession: async sessionId => { forgotten.push(sessionId) } })
  await prepared(live.chat, { sessionId: SESSION_ID })
  assert.equal(forgotten.length, 0, 'a session the engine still has stays on record')
  await live.chat.close()

  const gone = setup({ onMissingSession: async sessionId => { forgotten.push(sessionId) } })
  gone.engine.failLoad(new AcpError(`Invalid params: Session not found: ${SESSION_ID}`, -32602, { details: `Session not found: ${SESSION_ID}` }))
  await prepared(gone.chat, { sessionId: SESSION_ID })
  assert.deepEqual(forgotten, [SESSION_ID], 'a session the engine lost is forgotten')
  await gone.chat.close()
})

caseTest('the session id is handed to the caller only at the first prompt, and only once', { category: 'unit', reason: 'The engine persists session metadata only for sessions that were used, so an id recorded right after creation can point at a session that does not exist next time; recording must therefore happen at the first prompt, once per session.' }, async () => {
  const recorded: string[] = []
  const { chat, engine } = setup({ onFirstPrompt: async sessionId => { recorded.push(sessionId) } })
  await prepared(chat)
  assert.deepEqual(recorded, [], 'preparing alone must not record anything')
  await chat.send('第一条')
  assert.deepEqual(recorded, [SESSION_ID])
  engine.settle('end_turn')
  await new Promise(resolve => setTimeout(resolve, 0))
  await chat.send('第二条')
  assert.deepEqual(recorded, [SESSION_ID], 'the callback fires at most once per session')
  await chat.close()
})

caseTest('a failed session recording fails the send without leaving the chat stuck mid-turn', { category: 'unit', reason: 'Recording happens on the first prompt, but a failing store write must neither leave streaming=true (every later send would be rejected until the page reloads) nor lose the id forever: the send fails loudly, the prompt never reaches the engine, and the next attempt records it.' }, async () => {
  const recorded: string[] = []
  let failing = true
  const { chat, engine } = setup({ onFirstPrompt: async sessionId => { if (failing) throw new Error('store write failed'); recorded.push(sessionId) } })
  await prepared(chat)

  await assert.rejects(chat.send('第一条'), /store write failed/)
  assert.equal((chat.read(0) as ChatRead).streaming, false, 'a failed recording must not leave the session mid-turn')
  assert.deepEqual(engine.calls.filter(call => call.startsWith('prompt:')), [], 'the prompt must not be sent when the id could not be recorded')

  failing = false
  await chat.send('第二条')
  assert.deepEqual(recorded, [SESSION_ID], 'the next attempt records the id')
  assert.deepEqual(engine.calls.filter(call => call.startsWith('prompt:')), ['prompt:第二条'])
  await chat.close()
})

caseTest('a restored session is not recorded again: it was already used, so it is already on record', { category: 'unit', reason: 'The engine can only restore a session it persisted, which means that session was used and its id is already recorded; firing the recording hook again would contradict "at most once per session" and rewrite the store for nothing.' }, async () => {
  const recorded: string[] = []
  const { chat } = setup({ onFirstPrompt: async sessionId => { recorded.push(sessionId) } })
  const session = await prepared(chat, { sessionId: SESSION_ID })
  assert.equal(session.resumed, true)
  await chat.send('继续说')
  assert.deepEqual(recorded, [])
  await chat.close()
})
