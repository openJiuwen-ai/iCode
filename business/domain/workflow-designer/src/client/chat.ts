// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { startAcpClient, chrysWireName, isSessionNotFound, type AcpClient, type AcpClientOptions, type AcpInboundRequest, type AcpSessionState, type AcpUpdate } from './acp.js'
import type { AcpModeId, ChatAnswer, ChatEvent, ChatInputRequest, ChatModes, ChatModels, ChatPermission, ChatPreparation, ChatQuestion, ChatRead, ChatSession } from '../contract.js'

const DEFAULT_MAX_EVENTS = 4000

export interface ChatOptions {
  binary: string
  cwd: string
  approval: AcpModeId
  agent?: string
  env?: NodeJS.ProcessEnv
  maxEvents?: number
  startClient?: (options: AcpClientOptions) => AcpClient
  onFirstPrompt?: (sessionId: string) => Promise<void> | void
  onMissingSession?: (sessionId: string) => Promise<void> | void
  stopGraceMs?: number
}

export interface Chat {
  current(): ChatSession | undefined
  usable(): boolean
  streaming(): boolean
  beginPrepare(input: { sessionId?: string; signal?: AbortSignal }): void
  awaitPrepare(): Promise<void>
  preparation(): ChatPreparation
  abortPrepare(): void
  send(text: string): Promise<{ accepted: true }>
  read(cursor: number): ChatRead
  stop(): Promise<{ stopped: boolean }>
  answer(requestKey: string, decision: 'allow' | 'reject' | 'cancel'): Promise<{ answered: boolean }>
  answerInput(requestKey: string, answers: ChatAnswer[] | null): Promise<{ answered: boolean }>
  setMode(modeId: AcpModeId): Promise<{ modes?: ChatModes }>
  close(graceMs?: number): Promise<void>
}

function textOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined
  const content = value as { type?: unknown; text?: unknown }
  return content.type === 'text' && typeof content.text === 'string' ? content.text : undefined
}

function parseQuestions(value: unknown): ChatQuestion[] {
  if (!Array.isArray(value)) return []
  const questions: ChatQuestion[] = []
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') continue
    const record = entry as Record<string, unknown>
    if (typeof record.question !== 'string') continue
    const options = Array.isArray(record.options)
      ? record.options.flatMap(option => {
        if (!option || typeof option !== 'object') return []
        const item = option as Record<string, unknown>
        if (typeof item.label !== 'string') return []
        return [{ label: item.label, ...(typeof item.description === 'string' ? { description: item.description } : {}) }]
      })
      : []
    questions.push({
      question: record.question,
      ...(typeof record.header === 'string' ? { header: record.header } : {}),
      multiSelect: record.multiSelect === true,
      options,
    })
  }
  return questions
}

function toWireAnswers(questions: ChatQuestion[], answers: ChatAnswer[]): Array<{ values: string[]; note: string }> {
  if (answers.length !== questions.length) throw new Error(`回答数量与提问数量不一致（${answers.length} ≠ ${questions.length}）`)
  return answers.map((answer, index) => {
    const question = questions[index]!
    const values = answer.values.map(value => value.trim()).filter(value => value.length > 0)
    if (new Set(values).size !== values.length) throw new Error(`第 ${index + 1} 题的答案有重复项`)
    if (!question.multiSelect && values.length > 1) throw new Error(`第 ${index + 1} 题是单选，只能选一个`)
    const labels = new Set(question.options.map(option => option.label))
    const allLabels = values.length > 0 && values.every(value => labels.has(value))
    if (values.length > 1 && !allLabels) throw new Error(`第 ${index + 1} 题的多选值必须都是给出的选项`)
    const note = answer.note?.trim() ?? ''
    if (note && !allLabels) throw new Error(`第 ${index + 1} 题的备注只能伴随已选中的选项`)
    return { values, note }
  })
}

export function createChat(options: ChatOptions): Chat {
  const startClient = options.startClient ?? startAcpClient
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS

  let client: AcpClient | undefined
  let streaming = false
  let prompted = false
  let sessionId: string | undefined
  let modes: ChatModes | undefined
  let models: ChatModels | undefined
  let error: string | undefined
  let unknownUpdates = 0
  let declaredNotifications: Set<string> | undefined
  let firstEmitted = 0
  let emitted = 0
  let events: ChatEvent[] = []
  const permissions = new Map<string, { permission: ChatPermission; respond: (result: unknown) => void }>()
  const inputs = new Map<string, { input: ChatInputRequest; respond: (result: unknown) => void }>()
  let preparing = false
  let prepareController: AbortController | undefined
  let prepareTask: Promise<void> | undefined
  let restored = false

  const push = (event: ChatEvent) => {
    events.push(event)
    emitted++
    if (events.length > maxEvents) {
      events = events.slice(events.length - maxEvents)
      firstEmitted = emitted - events.length
    }
  }

  const handleUpdate = (update: AcpUpdate) => {
    const payload = update as Record<string, unknown>
    const turnId = typeof update._meta?.chrys?.turnId === 'string' ? update._meta.chrys.turnId : undefined
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'user_message_chunk': {
        const text = textOf(payload.content)
        if (text === undefined) { unknownUpdates++; return }
        push({
          kind: 'message', role: update.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent', text,
          ...(typeof payload.messageId === 'string' ? { messageId: payload.messageId } : {}),
          ...(turnId ? { turnId } : {}),
        })
        return
      }
      case 'agent_thought_chunk': {
        const text = textOf(payload.content)
        if (text === undefined) { unknownUpdates++; return }
        const channel = update._meta?.chrys?.channel
        push({
          kind: 'thought', text,
          ...(typeof payload.messageId === 'string' ? { messageId: payload.messageId } : {}),
          ...(channel === 'reasoning' || channel === 'reasoning_summary' ? { channel } : {}),
        })
        return
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (typeof payload.toolCallId !== 'string') { unknownUpdates++; return }
        push({
          kind: 'tool', toolCallId: payload.toolCallId,
          ...(typeof payload.title === 'string' ? { title: payload.title } : {}),
          ...(typeof payload.status === 'string' ? { status: payload.status } : {}),
          ...(typeof payload.kind === 'string' ? { toolKind: payload.kind } : {}),
        })
        return
      }
      case 'plan': {
        const entries = Array.isArray(payload.entries) ? payload.entries : []
        push({
          kind: 'plan',
          entries: entries.flatMap(entry => {
            if (!entry || typeof entry !== 'object') return []
            const item = entry as Record<string, unknown>
            if (typeof item.content !== 'string') return []
            return [{
              content: item.content,
              ...(typeof item.status === 'string' ? { status: item.status } : {}),
              ...(typeof item.priority === 'string' ? { priority: item.priority } : {}),
            }]
          }),
        })
        return
      }
      case 'current_mode_update': {
        const modeId = typeof payload.currentModeId === 'string' ? payload.currentModeId : typeof payload.modeId === 'string' ? payload.modeId : undefined
        if (modeId === undefined) { unknownUpdates++; return }
        if (modes) modes = { ...modes, current: modeId }
        push({ kind: 'mode', modeId })
        return
      }
      case 'session_info_update': {
        if (typeof payload.title !== 'string') { unknownUpdates++; return }
        push({ kind: 'info', title: payload.title })
        return
      }
      case 'usage_update': {
        push({
          kind: 'usage',
          ...(typeof payload.used === 'number' ? { used: payload.used } : {}),
          ...(typeof payload.size === 'number' ? { size: payload.size } : {}),
        })
        return
      }
      default:
        unknownUpdates++
    }
  }

  const notice = (level: 'warning' | 'error', message: string) => push({ kind: 'notice', level, message })

  const park = (request: AcpInboundRequest): void => {
    const params = (request.params ?? {}) as Record<string, unknown>
    const toolCall = (params.toolCall ?? {}) as Record<string, unknown>
    const requestKey = randomUUID()
    const permission: ChatPermission = {
      requestKey,
      toolCall: {
        toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '',
        ...(typeof toolCall.title === 'string' ? { title: toolCall.title } : {}),
        ...(typeof toolCall.kind === 'string' ? { toolKind: toolCall.kind } : {}),
        ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
      },
      options: (Array.isArray(params.options) ? params.options : []).flatMap(option => {
        if (!option || typeof option !== 'object') return []
        const item = option as Record<string, unknown>
        return typeof item.optionId === 'string' ? [{ optionId: item.optionId, name: typeof item.name === 'string' ? item.name : item.optionId }] : []
      }),
    }
    permissions.set(requestKey, { permission, respond: request.respond })
  }

  const parkInput = (request: AcpInboundRequest): void => {
    const params = (request.params ?? {}) as Record<string, unknown>
    const questions = parseQuestions(params.questions)
    if (questions.length === 0) {
      request.respond({ cancelled: true })
      notice('warning', '引擎发来一条没有可回答内容的提问，已按「用户未响应」回复。')
      return
    }
    const requestKey = randomUUID()
    const input: ChatInputRequest = {
      requestKey,
      requestId: typeof params.requestId === 'string' ? params.requestId : '',
      ...(typeof params.callerName === 'string' && params.callerName ? { callerName: params.callerName } : {}),
      questions,
    }
    inputs.set(requestKey, { input, respond: request.respond })
  }

  const settlePendingRequests = (): void => {
    permissions.clear()
    inputs.clear()
  }

  const handleRequest = (request: AcpInboundRequest): void => {
    if (request.method === 'session/request_permission') {
      park(request)
      return
    }
    if (request.method === '_chrys/request_input') {
      parkInput(request)
      return
    }
    request.fail(-32601, `unsupported inbound request: ${request.method}`)
  }

  const ensureClient = async (): Promise<AcpClient> => {
    if (client?.running) return client
    const args = ['acp', '--approval', options.approval, '--workdir', options.cwd, ...(options.agent ? ['--agent', options.agent] : [])]
    client = startClient({
      binary: options.binary, args, cwd: options.cwd,
      ...(options.env ? { env: options.env } : {}),
      onUpdate: handleUpdate,
      onRequest: handleRequest,
      onNotification: (method, params) => {
        if (method === '_chrys/runtime_update' || method === 'chrys/runtime_update') {
          const runtime = ((params ?? {}) as Record<string, unknown>).runtime
          const files = runtime && typeof runtime === 'object' ? (runtime as Record<string, unknown>).memoryFiles : undefined
          if (Array.isArray(files)) {
            push({ kind: 'runtime', memoryFiles: files.filter((name): name is string => typeof name === 'string') })
            return
          }
          if (method === 'chrys/runtime_update') unknownUpdates++
          return
        }
        if (method !== '_chrys/error' && method !== '_chrys/warning') {
          const name = chrysWireName(method)
          const payload = (params ?? {}) as Record<string, unknown>
          if (name === 'chrys/turn_started') {
            const turnId = typeof payload.turnId === 'string' ? payload.turnId : undefined
            const turnNumber = typeof payload.turnNumber === 'number' ? payload.turnNumber : undefined
            if (turnId === undefined || turnNumber === undefined) { unknownUpdates++; return }
            push({
              kind: 'turnStarted', turnId, turnNumber, isRetry: payload.isRetry === true,
              ...(typeof payload.userMessageId === 'string' ? { userMessageId: payload.userMessageId } : {}),
            })
            return
          }
          if (name === 'chrys/retry_attempt') {
            push({
              kind: 'retry',
              ...(typeof payload.scope === 'string' ? { scope: payload.scope } : {}),
              ...(typeof payload.attempt === 'number' ? { attempt: payload.attempt } : {}),
              ...(typeof payload.maxAttempts === 'number' ? { maxAttempts: payload.maxAttempts } : {}),
              ...(typeof payload.delaySeconds === 'number' ? { delaySeconds: payload.delaySeconds } : {}),
              ...(typeof payload.message === 'string' ? { message: payload.message } : {}),
            })
            return
          }
          if (name === 'chrys/messages_retracted') {
            const messageIds = Array.isArray(payload.messageIds) ? payload.messageIds.filter((value): value is string => typeof value === 'string') : []
            if (!messageIds.length) { unknownUpdates++; return }
            push({ kind: 'retracted', messageIds })
            return
          }
          if (!name.startsWith('chrys/')) return
          if (declaredNotifications && !declaredNotifications.has(name)) unknownUpdates++
          return
        }
        const payload = (params ?? {}) as Record<string, unknown>
        const message = typeof payload.message === 'string' ? payload.message : typeof payload.detail === 'string' ? payload.detail : method
        notice(method === '_chrys/error' ? 'error' : 'warning', message)
      },
      onExit: info => {
        streaming = false
        push({ kind: 'exit', code: info.code })
        error = `ACP 会话进程已退出（code ${String(info.code)}）`
      },
    })
    await client.initialize().then(handshake => {
      declaredNotifications = handshake.chrys ? new Set(handshake.chrys.notifications) : undefined
    })
    return client
  }

  const applyState = (state: AcpSessionState, fallbackId: string | undefined, resumed: boolean): ChatSession => {
    sessionId = state.sessionId || fallbackId
    if (!sessionId) throw new Error('引擎没有返回会话标识')
    restored = resumed
    modes = state.modes ? { available: state.modes.availableModes.map(mode => ({ id: mode.id, name: mode.name, ...(mode.description ? { description: mode.description } : {}) })), current: state.modes.currentModeId } : modes
    models = state.models
      ? { available: state.models.availableModels.map(model => ({ modelId: model.modelId, name: model.name })), current: state.models.currentModelId }
      : undefined
    return { sessionId, resumed, ...(modes ? { modes } : {}), ...(models ? { models } : {}) }
  }

  const stopClient = async (graceMs: number | undefined): Promise<void> => {
    const active = client
    client = undefined
    await active?.stop(graceMs)
  }

  const sessionSnapshot = (): ChatSession | undefined => {
    if (!client?.running || !sessionId) return undefined
    return { sessionId, resumed: restored, ...(modes ? { modes } : {}), ...(models ? { models } : {}) }
  }

  const preparationState = (): ChatPreparation => {
    if (preparing) return { state: 'preparing' }
    if (error !== undefined) return { state: 'failed', problem: error }
    const session = sessionSnapshot()
    return session ? { state: 'ready', session } : { state: 'preparing' }
  }

  const runPrepare = async (input: { sessionId?: string; signal?: AbortSignal }): Promise<void> => {
    const aborted = () => input.signal?.aborted === true
    try {
      const active = await ensureClient()
      if (aborted()) return
      error = undefined
      prompted = false
      if (input.sessionId) {
        let state: AcpSessionState
        try {
          state = await active.loadSession({ sessionId: input.sessionId, cwd: options.cwd })
        } catch (failure) {
          if (aborted()) return
          if (!isSessionNotFound(failure)) throw failure
          const created = await active.newSession({ cwd: options.cwd })
          if (aborted()) return
          applyState(created, created.sessionId, false)
          push({ kind: 'notice', level: 'warning', message: '原来的对话在引擎里已不存在（引擎没有这条会话记录），已新建会话。' })
          if (options.onMissingSession) await options.onMissingSession(input.sessionId)
          return
        }
        if (aborted()) return
        const session = applyState(state, input.sessionId, true)
        prompted = true
        push({ kind: 'restored', sessionId: session.sessionId })
        return
      }
      const state = await active.newSession({ cwd: options.cwd })
      if (aborted()) return
      applyState(state, state.sessionId, false)
    } catch (failure) {
      let problem = failure instanceof Error ? failure.message : String(failure)
      if (!aborted()) {
        try {
          await stopClient(options.stopGraceMs)
        } catch (stopFailure) {
          problem = `${problem}；收掉 ACP 进程也失败了：${stopFailure instanceof Error ? stopFailure.message : String(stopFailure)}`
        }
      }
      error = problem
    }
  }

  return {
    current() {
      return sessionSnapshot()
    },

    usable() {
      return client?.running === true && sessionId !== undefined && error === undefined
    },

    streaming() {
      return streaming
    },

    preparation() {
      return preparationState()
    },

    beginPrepare(input) {
      if (preparing) return
      preparing = true
      const controller = new AbortController()
      prepareController = controller
      const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal
      const task = runPrepare({ ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }), signal })
      prepareTask = task
      const clear = () => {
        if (prepareTask === task) prepareTask = undefined
        if (prepareController === controller) prepareController = undefined
        preparing = false
      }
      task.then(clear, clear)
    },

    async awaitPrepare() {
      await prepareTask
    },

    abortPrepare() {
      prepareController?.abort()
    },

    async send(text) {
      if (!client) throw new Error('会话还没准备好：请先完成会话准备')
      if (!client.running) throw new Error(error ?? 'ACP 会话进程已退出')
      if (!sessionId) throw new Error('会话还没准备好：请先完成会话准备')
      if (streaming) throw new Error('当前回合还在进行中：先停止它，或等它结束')
      streaming = true
      try {
        if (!prompted) {
          if (options.onFirstPrompt) await options.onFirstPrompt(sessionId)
          prompted = true
        }
      } catch (failure) {
        streaming = false
        throw failure
      }
      push({ kind: 'message', role: 'user', text })
      void client.prompt({ sessionId, text }).then(
        result => {
          streaming = false
          push({
            kind: 'turn', stopReason: result.stopReason,
            ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
            ...(result.turnNumber !== undefined ? { turnNumber: result.turnNumber } : {}),
          })
          settlePendingRequests()
        },
        failure => {
          streaming = false
          const message = failure instanceof Error ? failure.message : String(failure)
          push({ kind: 'turn', stopReason: 'error', error: message })
          error = message
          settlePendingRequests()
        },
      )
      return { accepted: true }
    },

    read(cursor) {
      const from = Math.max(cursor, firstEmitted)
      return {
        events: events.slice(Math.min(from - firstEmitted, events.length)),
        cursor: emitted,
        truncated: firstEmitted > 0,
        streaming,
        unknownUpdates,
        ...(sessionId ? { sessionId } : {}),
        ...(modes ? { modes } : {}),
        ...(error ? { error } : {}),
        permissions: [...permissions.values()].map(entry => entry.permission),
        inputs: [...inputs.values()].map(entry => entry.input),
        preparation: preparationState(),
      }
    },

    async stop() {
      if (!client?.running || !sessionId) return { stopped: false }
      client.cancel(sessionId)
      settlePendingRequests()
      return { stopped: true }
    },

    async answer(requestKey, decision) {
      const parked = permissions.get(requestKey)
      if (!parked) return { answered: false }
      permissions.delete(requestKey)
      parked.respond(decision === 'cancel' ? { outcome: { outcome: 'cancelled' } } : { outcome: { outcome: 'selected', optionId: decision } })
      return { answered: true }
    },

    async answerInput(requestKey, answers) {
      const parked = inputs.get(requestKey)
      if (!parked) return { answered: false }
      if (answers === null) {
        inputs.delete(requestKey)
        parked.respond({ cancelled: true })
        return { answered: true }
      }
      const payload = toWireAnswers(parked.input.questions, answers)
      inputs.delete(requestKey)
      parked.respond({ cancelled: false, answers: payload })
      return { answered: true }
    },

    async setMode(modeId) {
      if (!client?.running || !sessionId) throw new Error('会话还没准备好：请先完成会话准备')
      await client.setMode({ sessionId, modeId })
      if (modes) modes = { ...modes, current: modeId }
      return { ...(modes ? { modes } : {}) }
    },

    async close(graceMs) {
      prepareController?.abort()
      await stopClient(graceMs)
      await prepareTask
      permissions.clear()
      inputs.clear()
      streaming = false
      events = []
      firstEmitted = 0
      emitted = 0
      unknownUpdates = 0
      sessionId = undefined
      modes = undefined
      error = undefined
      restored = false
    },
  }
}
