#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFileSync } from 'node:fs'

const scenario = process.env.FAKE_ACP_SCENARIO ?? process.argv[2] ?? 'full'
const recordPath = process.env.FAKE_ACP_RECORD
const SESSION_ID = process.env.FAKE_ACP_SESSION_ID ?? 'a1b2c3d4e5f6'
const MODES = {
  availableModes: [
    { id: 'manual', name: 'Manual', description: 'Ask before acting' },
    { id: 'auto', name: 'Auto' },
    { id: 'bypass', name: 'Bypass' },
  ],
  currentModeId: 'manual',
}
const MODELS = { availableModels: [{ modelId: 'fake-model', name: 'Fake Model' }], currentModelId: 'fake-model' }
const CHRYS_SURFACE = {
  apiVersion: 1,
  methods: ['session/history', 'session/delete'],
  notifications: ['chrys/runtime_update', 'chrys/turn_started', 'chrys/retry_attempt', 'chrys/messages_retracted'],
}

let nextRequestId = 1
let pendingPromptId = null
let promptSessionId = undefined
let permissionRequestId = undefined
let buffer = ''

const write = message => process.stdout.write(`${JSON.stringify(message)}\n`)
const record = message => { if (recordPath) appendFileSync(recordPath, `${JSON.stringify(message)}\n`) }
const succeed = (id, result) => write({ jsonrpc: '2.0', id, result })
const failWith = (id, code, message, data) => write({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } })
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

function handleResponse(message) {
  if (message.id === permissionRequestId) {
    const outcome = message.result?.outcome
    const valid = outcome?.outcome === 'selected' && outcome?.optionId === 'allow'
    const id = pendingPromptId
    pendingPromptId = null
    permissionRequestId = undefined
    if (!valid) {
      if (id !== null) failWith(id, -32603, `fake-acp: unexpected permission response ${JSON.stringify(message.result)}`)
      return
    }
    notify(promptSessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } })
    if (id !== null) succeed(id, { stopReason: 'end_turn', userMessageId: 'u1', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } })
    return
  }
}

function handleNotification(method, params) {
  if (method === 'session/cancel' && pendingPromptId !== null) {
    const id = pendingPromptId
    pendingPromptId = null
    permissionRequestId = undefined
    succeed(id, { stopReason: 'cancelled' })
  }
}

function handleRequest(message) {
  const { id, method, params } = message
  switch (method) {
    case 'initialize':
      if (scenario === 'silent-initialize') return
      succeed(id, {
        protocolVersion: 1,
        agentInfo: { name: 'fake-acp', version: '0.0.0' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: false },
          ...(scenario === 'turn-frames' ? { _meta: { chrys: CHRYS_SURFACE } } : {}),
        },
      })
      if (scenario === 'unknown-request') {
        write({ jsonrpc: '2.0', id: nextRequestId++, method: 'session/fork', params: {} })
      }
      return
    case 'session/new':
      if (scenario === 'exit-on-new') { process.exit(7) }
      notify(SESSION_ID, { sessionUpdate: 'plan', entries: [{ content: 'prepare workspace', status: 'pending' }] })
      write({ jsonrpc: '2.0', method: '_chrys/runtime_update', params: { sessionId: SESSION_ID, state: 'starting' } })
      succeed(id, { sessionId: SESSION_ID, modes: MODES, models: MODELS })
      return
    case 'session/load':
      if (scenario === 'load-missing') { failWith(id, -32602, 'Invalid params', { details: `Session not found: ${params.sessionId}` }); return }
      notify(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } })
      notify(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
      notify(params.sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read_file', kind: 'read', status: 'completed', rawInput: {} })
      succeed(id, { modes: MODES, models: MODELS })
      return
    case 'session/prompt': {
      pendingPromptId = id
      promptSessionId = params.sessionId
      if (scenario === 'turn-frames') {
        const turnId = 'turn-id-1'
        write({ jsonrpc: '2.0', method: '_chrys/turn_started', params: { sessionId: promptSessionId, turnId, turnNumber: 1, isRetry: false, userMessageId: 'u1' } })
        write({ jsonrpc: '2.0', method: '_chrys/retry_attempt', params: { sessionId: promptSessionId, turnId, attempt: 1, maxAttempts: 2, scope: 'connection', delaySeconds: 0, message: '连接中断' } })
        notify(promptSessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'prov-1', content: { type: 'text', text: '不保留的半截' }, _meta: { chrys: { turnId, turnNumber: 1 } } })
        write({ jsonrpc: '2.0', method: '_chrys/messages_retracted', params: { sessionId: promptSessionId, turnId, messageIds: ['prov-1'] } })
        notify(promptSessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'final-1', content: { type: 'text', text: '保留的正文' }, _meta: { chrys: { turnId, turnNumber: 1 } } })
        succeed(id, {
          stopReason: 'end_turn',
          userMessageId: 'u1',
          usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
          _meta: { chrys: { turnId, turnNumber: 1, sessionUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } },
        })
        return
      }
      notify(promptSessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
      notify(promptSessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working on it' } })
      notify(promptSessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'write_file', kind: 'edit', status: 'pending', rawInput: { path: 'a.py' } })
      notify(promptSessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { ok: true } })
      permissionRequestId = nextRequestId++
      write({
        jsonrpc: '2.0', id: permissionRequestId, method: 'session/request_permission',
        params: {
          sessionId: promptSessionId,
          toolCall: { toolCallId: 't1', title: 'write_file', kind: 'edit', status: 'pending', rawInput: { path: 'a.py' }, _meta: {} },
          options: [
            { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
          ],
        },
      })
      return
    }
    case 'session/set_mode': {
      if (!['manual', 'auto', 'bypass'].includes(params.modeId)) {
        failWith(id, -32602, `invalid modeId: ${String(params.modeId)}`, { modeId: params.modeId })
        return
      }
      succeed(id, {})
      notify(params.sessionId, { sessionUpdate: 'current_mode_update', currentModeId: params.modeId })
      return
    }
    case 'session/close':
      succeed(id, {})
      return
    default:
      failWith(id, -32601, `method not found: ${method}`)
  }
}

function handle(message) {
  record(message)
  const method = message.method
  if (typeof method !== 'string') { handleResponse(message); return }
  if (message.id === undefined || message.id === null) { handleNotification(method, message.params); return }
  handleRequest(message)
}

if (scenario === 'garbage') process.stdout.write('this is not json {[}\n')

process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    handle(message)
  }
})
process.stdin.on('end', () => process.exit(0))
