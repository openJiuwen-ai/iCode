// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createInterface } from 'node:readline'
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
const kind = process.argv[2],
  root =
    process.env.CODEX_HOME ?? process.env.PI_CODING_AGENT_DIR ?? process.cwd()
const extensions = process.env.TEAMS_NATIVE_FIXTURE_EXTENSIONS === '1'
const bareHistory = process.env.TEAMS_NATIVE_FIXTURE_BARE_HISTORY === '1'
const file = join(root, 'native-fixture.json')
let saved = {}
try {
  saved = JSON.parse(await readFile(file, 'utf8'))
} catch (e) {
  if (e.code !== 'ENOENT') throw e
}
const emit = (v) =>
  process.stdout.write(
    JSON.stringify(kind === 'chrys' ? { jsonrpc: '2.0', ...v } : v) + '\n'
  )
const session = (id) => ({
  id,
  sessionId: id,
  cwd: saved[id]?.cwd ?? process.cwd(),
  name: saved[id]?.name ?? null,
  preview: 'Native fixture',
  title: saved[id]?.name ?? 'Native fixture',
  status: { type: 'idle' },
  updatedAt: 1700000000
})
const persist = async () => {
  await mkdir(root, { recursive: true })
  const temporary = join(root, `native-fixture-${randomUUID()}.tmp`)
  await writeFile(temporary, JSON.stringify(saved), { flag: 'wx', flush: true })
  await rename(temporary, file)
}
let activeId,
  turn = 0,
  assistant = '',
  waiting
createInterface({ input: process.stdin }).on('line', async (line) => {
  const v = JSON.parse(line),
    method = v.method ?? v.type,
    p = v.params ?? v
  if (v.id === 'approval' || v.id === 'input') {
    if (v.result?.decision === 'accept')
      emit({
        method: 'item/agentMessage/delta',
        params: {
          threadId: activeId,
          itemId: 'assistant-' + turn,
          delta: 'approved'
        }
      })
    if (v.id === 'input') {
      emit({
        method: 'turn/completed',
        params: {
          threadId: activeId,
          turn: { id: 'turn-' + turn, status: 'completed' }
        }
      })
      waiting = false
    }
    return
  }
  const reply = (result) =>
    emit(
      kind === 'pi'
        ? {
            id: v.id,
            type: 'response',
            command: method,
            success: true,
            data: result
          }
        : { id: v.id, result }
    )
  if (method === 'initialized' || method === 'session/cancel') {
    if (method === 'session/cancel') waiting?.()
    return
  }
  if (method === 'initialize') {
    reply({
      protocolVersion: Number(process.env.TEAMS_NATIVE_FIXTURE_PROTOCOL ?? 1),
      agentInfo: {
        version: process.env.TEAMS_NATIVE_FIXTURE_VERSION ?? '0.28.0'
      },
      ...(extensions
        ? {
            agentCapabilities: {
              _meta: {
                chrys: {
                  apiVersion: 1,
                  methods: ['session/history'],
                  notifications: [
                    'chrys/runtime_update',
                    'chrys/turn_started',
                    'chrys/retry_attempt',
                    'chrys/messages_retracted'
                  ]
                }
              }
            }
          }
        : {})
    })
    return
  }
  if (method === 'account/read') {
    reply({ requiresOpenaiAuth: false, account: null })
    return
  }
  if (
    method === 'thread/start' ||
    method === 'session/new' ||
    method === 'get_state'
  ) {
    activeId = process.argv.includes('--session')
      ? 'native-existing'
      : 'native-' + (Object.keys(saved).length + 1)
    if (!saved[activeId])
      saved[activeId] = { cwd: p.cwd ?? process.cwd(), messages: [], turns: [] }
    await persist()
    reply(
      kind === 'pi'
        ? { sessionId: activeId, sessionFile: file, isStreaming: false }
        : kind === 'chrys'
          ? { sessionId: activeId }
          : { thread: session(activeId) }
    )
    return
  }
  if (method === 'thread/list' || method === 'session/list') {
    if (kind === 'chrys' && !p.cwd) {
      reply({ sessions: [] })
      return
    }
    reply(
      kind === 'chrys'
        ? {
            sessions: Object.keys(saved)
              .filter((id) => saved[id].cwd === p.cwd)
              .map((id) => ({
                ...session(id),
                sessionId: id,
                updatedAt: '2023-11-14T22:13:20Z'
              }))
          }
        : { data: Object.keys(saved).map(session), nextCursor: null }
    )
    return
  }
  if (method === 'session/load' && process.argv.includes('--load-rejected')) {
    emit({ id: v.id, error: { code: -32603, message: 'Internal error', data: { details: "HeadlessRunError: Session 'original' is already open in another iCode instance (pid=123). secret-marker-must-stay-private" } } })
    return
  }
  if (method === 'thread/resume' || method === 'session/load') {
    activeId = p.threadId ?? p.sessionId
    if (process.argv.includes('--hydrate-race'))
      emit({
        method: 'turn/completed',
        params: {
          threadId: activeId,
          turn: { id: 'racing-turn', status: 'completed' }
        }
      })
    reply(
      kind === 'chrys'
        ? {}
        : {
            thread: {
              ...session(activeId),
              ...(process.argv.includes('--hydrate-race')
                ? { status: { type: 'active' } }
                : {}),
              turns: []
            }
          }
    )
    return
  }
  if (method === 'thread/turns/list') {
    reply({
      data: [
        { id: 'turn-' + turn, status: waiting ? 'inProgress' : 'completed' }
      ],
      nextCursor: null
    })
    return
  }
  if (method === 'thread/read') {
    reply({ thread: session(p.threadId) })
    return
  }
  if (method === 'thread/items/list') {
    reply({
      data: (saved[p.threadId]?.messages ?? []).map((item) => ({
        item,
        turnId: 'turn-1'
      })),
      nextCursor: null
    })
    return
  }
  if (method === 'get_messages') {
    reply({ messages: [] })
    return
  }
  if (method === 'model/list') {
    reply({
      data: [
        {
          model: 'fixture',
          displayName: 'Fixture',
          supportedReasoningEfforts: [{ reasoningEffort: 'high' }]
        }
      ]
    })
    return
  }
  if (method === 'get_available_models') {
    reply({ models: [{ id: 'model', provider: 'fixture', name: 'Fixture' }] })
    return
  }
  if (method === 'get_available_thinking_levels') {
    reply({ levels: ['off', 'high'] })
    return
  }
  if (method === 'thread/name/set' || method === 'set_session_name') {
    saved[p.threadId ?? activeId].name = p.name
    await persist()
    reply({})
    return
  }
  if (method === 'thread/delete') {
    delete saved[p.threadId]
    await persist()
    reply({})
    return
  }
  if (method === 'set_model' || method === 'set_thinking_level') {
    reply({})
    return
  }
  if (method === 'turn/interrupt') {
    emit({
      method: 'turn/completed',
      params: {
        threadId: p.threadId,
        turn: { id: p.turnId, status: 'interrupted' }
      }
    })
    reply({})
    return
  }
  if (method === 'abort') {
    emit({ type: 'agent_settled' })
    reply({})
    return
  }
  if (method === 'turn/start') {
    activeId = p.threadId
    turn++
    const turnId = 'turn-' + turn,
      user = { type: 'userMessage', id: 'user-' + turn, content: p.input },
      item = { type: 'agentMessage', id: 'assistant-' + turn, text: '' }
    saved[activeId].messages.push(user, item)
    await persist()
    emit({
      method: 'turn/started',
      params: { threadId: activeId, turn: { id: turnId } }
    })
    emit({ method: 'item/started', params: { threadId: activeId, item: user } })
    emit({ method: 'item/started', params: { threadId: activeId, item } })
    reply({ turn: { id: turnId } })
    if (p.input[0].text === 'disconnect') {
      process.exit(1)
    }
    if (p.input[0].text === 'invalid') {
      process.stdout.write('{bad\n')
      return
    }
    if (p.input[0].text === 'approval') {
      waiting = true
      emit({
        id: 'approval',
        method: 'item/commandExecution/requestApproval',
        params: { threadId: activeId }
      })
      emit({
        id: 'input',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: activeId,
          questions: [
            { id: 'q', question: 'Which?', options: [{ label: 'one' }] }
          ]
        }
      })
      return
    }
    setTimeout(async () => {
      item.text = 'Native reply'
      await persist()
      emit({
        method: 'item/agentMessage/delta',
        params: { threadId: activeId, itemId: item.id, delta: item.text }
      })
      emit({ method: 'item/completed', params: { threadId: activeId, item } })
      emit({
        method: 'turn/diff/updated',
        params: {
          threadId: activeId,
          diff: '--- native.txt\n+++ native.txt\n+change'
        }
      })
      emit({
        method: 'turn/completed',
        params: {
          threadId: activeId,
          turn: { id: turnId, status: 'completed' }
        }
      })
    }, 40)
    return
  }
  if (method === 'prompt') {
    reply({})
    emit({
      type: 'message_start',
      message: { role: 'user', content: v.message }
    })
    emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Pi reply' }
    })
    emit({ type: 'tool_execution_start', toolCallId: 'tool', toolName: 'read' })
    emit({
      type: 'tool_execution_end',
      toolCallId: 'tool',
      result: { content: [{ type: 'text', text: 'file contents' }] },
      isError: false
    })
    emit({ type: 'agent_settled' })
    return
  }
  if (method === '_profiles/agents/list') {
    reply({ agents: [{ name: 'Code' }] })
    return
  }
  if (method === '_profiles/models/list') {
    reply({ models: [{ id: 'model' }] })
    return
  }
  if (method === '_session/history') {
    const stored = saved[p.sessionId]
    if (extensions && !bareHistory) {
      const turns = stored.turns ?? []
      reply({
        sessionId: p.sessionId,
        turns: turns.map((turn) => ({
          turnId: turn.turnId,
          turnNumber: turn.turnNumber,
          userMessageId: turn.userMessageId
        })),
        messages: stored.messages.map((message, index) => {
          const turn = turns[Math.floor(index / 2)]
          return {
            turnId: turn?.turnId ?? null,
            turnNumber: turn?.turnNumber ?? null,
            message
          }
        })
      })
      return
    }
    reply({ messages: stored.messages })
    return
  }
  if (method === '_session/diff') {
    reply({
      entries: [
        { path: 'native.txt', beforeText: 'before', afterText: 'after' }
      ]
    })
    return
  }
  if (
    method === '_session/delete' ||
    method === 'session/set_model' ||
    method === 'session/set_mode' ||
    method === '_session/switch_agent'
  ) {
    reply({})
    return
  }
  if (method === 'session/prompt') {
    turn++
    const turnId = 'turn-id-' + turn
    saved[p.sessionId].turns = saved[p.sessionId].turns ?? []
    saved[p.sessionId].turns.push({
      turnId,
      turnNumber: turn,
      userMessageId: 'msg-' + turn
    })
    saved[p.sessionId].messages.push(
      { role: 'user', contents: [{ type: 'text', text: p.prompt[0].text }] },
      { role: 'assistant', contents: [{ type: 'text', text: 'iCode reply' }] }
    )
    await persist()
    if (p.prompt[0].text === 'retract') {
      emit({
        method: '_chrys/retry_attempt',
        params: {
          sessionId: p.sessionId,
          turnId,
          attempt: 1,
          maxAttempts: 2,
          scope: 'connection',
          delaySeconds: 0,
          message: '连接中断'
        }
      })
      emit({
        method: 'session/update',
        params: {
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'prov-' + turn,
            content: { type: 'text', text: '半截答案' },
            _meta: { chrys: { turnId, turnNumber: turn } }
          }
        }
      })
      emit({
        method: '_chrys/messages_retracted',
        params: { sessionId: p.sessionId, turnId, messageIds: ['prov-' + turn] }
      })
      emit({
        method: '_chrys/messages_retracted',
        params: { sessionId: p.sessionId, turnId, messageIds: [] }
      })
      setTimeout(() => reply({ stopReason: 'end_turn', _meta: { chrys: { turnId, turnNumber: turn } } }), 300)
      return
    }
    if (p.prompt[0].text === 'retry-scopes') {
      for (const scope of ['wire', 'turn', 'probe']) {
        emit({
          method: '_chrys/retry_attempt',
          params: {
            sessionId: p.sessionId,
            turnId,
            attempt: 1,
            maxAttempts: 3,
            scope,
            delaySeconds: 0,
            message: '请求中断'
          }
        })
      }
      emit({
        method: 'session/update',
        params: {
          sessionId: p.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'iCode reply' },
            messageId: `final-${turn}`,
            _meta: { chrys: { turnId, turnNumber: turn } }
          }
        }
      })
      setTimeout(() => reply({ stopReason: 'end_turn', _meta: { chrys: { turnId, turnNumber: turn } } }), 300)
      return
    }
    const turnMeta = extensions ? { messageId: `final-${turn}`, _meta: { chrys: { turnId, turnNumber: turn } } } : {}
    emit({
      method: 'session/update',
      params: {
        sessionId: p.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'iCode reply' },
          ...turnMeta
        }
      }
    })
    setTimeout(
      () => reply({ stopReason: 'end_turn', ...(extensions ? { _meta: { chrys: { turnId, turnNumber: turn } } } : {}) }),
      40
    )
    return
  }
  emit(
    kind === 'pi'
      ? {
          id: v.id,
          type: 'response',
          success: false,
          error: 'Unknown fixture method'
        }
      : { id: v.id, error: { code: -32601, message: 'Unknown fixture method' } }
  )
})
