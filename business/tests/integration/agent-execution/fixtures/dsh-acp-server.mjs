#!/usr/bin/env node
// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const logFile = process.env.DSH_FIXTURE_LOG
const version = process.env.DSH_FIXTURE_VERSION || '0.2.3-alpha.3'
const dshHome = process.env.DSH_HOME || ''

if (logFile) appendFileSync(logFile, JSON.stringify({ argv: args, dshHome, electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }) + '\n')

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${version}\n`)
  process.exit(0)
}

if (args.includes('--dump-config')) {
  if (dshHome && existsSync(dshHome)) {
    writeFileSync(join(dshHome, '.dump-side-effect-marker'), 'prepared\n')
  }
  const patchPath = dshHome ? join(dshHome, 'cordis.patch.yml') : ''
  const raw = patchPath && existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const trimmed = raw.trim()
  if (trimmed) {
    process.stdout.write(`${trimmed}\n`)
  } else {
    process.stdout.write(`- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n`)
  }
  process.exit(0)
}

const profileIndex = args.indexOf('--profile')
const profile = profileIndex >= 0 ? args[profileIndex + 1] : undefined

if (profile !== 'acp') {
  process.stderr.write(`Unexpected DSH fixture arguments: ${args.join(' ')}\n`)
  process.exit(2)
}

const send = (payload) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const storedSessions = new Map()
const activeSessions = new Map()
const pendingPermissions = new Map()
const pendingPrompts = new Map()
let sessionCounter = 0
let permissionCounter = 0

if (process.env.DSH_FIXTURE_STORED_SESSIONS) {
  for (const item of JSON.parse(process.env.DSH_FIXTURE_STORED_SESSIONS)) {
    storedSessions.set(item.sessionId, item)
  }
}

function configOptionsFor(session) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: [
        { value: 'deepseek-official/deepseek-flash', name: 'DeepSeek Flash' },
        { value: 'deepseek-official/deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: session.reasoningEffort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)

  if (!msg.method && msg.id !== undefined) {
    const pending = pendingPermissions.get(String(msg.id))
    if (pending) {
      pendingPermissions.delete(String(msg.id))
      pending(msg.result)
    }
    return
  }

  const { id, method, params = {} } = msg
  if (logFile) appendFileSync(logFile, JSON.stringify({ rpc: method, params }) + '\n')

  if (method === 'initialize') {
    if (process.env.DSH_FIXTURE_HOLD_INIT_PID) {
      writeFileSync(process.env.DSH_FIXTURE_HOLD_INIT_PID, String(process.pid))
      return
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'deepseek-harness-acp', title: 'DeepSeek Harness', version },
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
      },
    })
    return
  }

  if (method === 'session/list') {
    const cwdFilter = typeof params.cwd === 'string' ? params.cwd : undefined
    const list = [...storedSessions.values()].filter(s => !activeSessions.has(s.sessionId) && (!cwdFilter || s.cwd === cwdFilter))
    send({
      jsonrpc: '2.0',
      id,
      result: { sessions: list },
    })
    return
  }

  if (method === 'session/new') {
    const sessionId = `dsh-session-${++sessionCounter}`
    const session = {
      sessionId,
      cwd: params.cwd,
      title: `Session ${sessionCounter}`,
      updatedAt: new Date().toISOString(),
      model: 'deepseek-official/deepseek-flash',
      reasoningEffort: 'medium',
    }
    activeSessions.set(sessionId, session)
    storedSessions.set(sessionId, { sessionId, cwd: session.cwd, title: session.title, updatedAt: session.updatedAt })
    send({
      jsonrpc: '2.0',
      id,
      result: { sessionId, configOptions: configOptionsFor(session) },
    })
    return
  }

  if (method === 'session/resume') {
    const stored = storedSessions.get(params.sessionId)
    if (!stored) {
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: `Session not found: ${params.sessionId}` } })
      return
    }
    const session = activeSessions.get(params.sessionId) ?? {
      ...stored,
      model: 'deepseek-official/deepseek-flash',
      reasoningEffort: 'medium',
    }
    activeSessions.set(params.sessionId, session)
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: configOptionsFor(session) },
    })
    return
  }

  if (method === 'session/set_config_option') {
    const session = activeSessions.get(params.sessionId)
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: `Session not active: ${params.sessionId}` } })
      return
    }
    if (params.configId === 'model') session.model = String(params.value)
    if (params.configId === 'reasoning_effort') session.reasoningEffort = String(params.value)
    send({ jsonrpc: '2.0', id, result: { configOptions: configOptionsFor(session) } })
    return
  }

  if (method === 'session/close') {
    activeSessions.delete(params.sessionId)
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'session/cancel') {
    const cancel = pendingPrompts.get(params.sessionId)
    if (cancel) {
      pendingPrompts.delete(params.sessionId)
      cancel()
    }
    return
  }

  if (method === 'session/prompt') {
    const session = activeSessions.get(params.sessionId)
    if (!session) {
      send({ jsonrpc: '2.0', id, error: { code: -32004, message: `Session not active: ${params.sessionId}` } })
      return
    }
    const text = Array.isArray(params.prompt) ? params.prompt.map(item => item.text || '').join('') : ''

    if (text.includes('hold')) {
      pendingPrompts.set(params.sessionId, () => {
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } })
      })
      return
    }

    if (text.includes('overflow')) {
      const big = 'x'.repeat(900_000)
      for (let i = 1; i <= 3; i++) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', messageId: `big-${i}`, content: { type: 'text', text: big } },
          },
        })
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'big-tool', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'y'.repeat(500_000) } }] },
        },
      })
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      return
    }

    if (text.includes('approval')) {
      const permId = `perm-${++permissionCounter}`
      pendingPermissions.set(permId, (result) => {
        const outcome = result?.outcome?.outcome === 'selected' ? result.outcome.optionId : 'cancelled'
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission:${outcome}` } },
          },
        })
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      })
      send({
        jsonrpc: '2.0',
        id: permId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: `tc-${permissionCounter}`,
            title: 'Run fixture shell command',
            kind: 'execute',
            rawInput: { command: 'echo hello' },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
          ],
        },
      })
      return
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'read_file', kind: 'read', status: 'in_progress' },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] },
      },
    })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply[${session.model}|${session.reasoningEffort}]: ${text}` } },
      },
    })
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
    return
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
})
