// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { StdioSession, nativeRequestTimeout } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { capabilities, object, text, type NativeSession, type SessionCommand, type SessionItem, type SessionOptions, type SessionParameters, type SessionRequest, type SessionSnapshot } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { resolveAgyAcpArgs, resolveAgyConfigEnv, userHome } from './runtime.js'

export const agySessionCapabilities = capabilities(
  [
    'capabilities',
    'list',
    'read',
    'create',
    'resume',
    'send',
    'cancel',
    'respond',
    'options',
  ],
  {
    listScope: 'installation',
    parameters: {
      create: ['model'],
      send: ['model'],
    },
  },
  {
    history: 'Antigravity CLI ACP 协议未提供独立的历史消息分页接口；通过 session/load 恢复会话时会回放历史消息。',
    rename: 'Antigravity CLI ACP 协议未提供会话重命名接口。',
    changes: 'Antigravity CLI ACP 协议未提供会话文件差异查询。',
    delete: 'Antigravity CLI 原生会话请在 agy CLI 中使用 conversations clean 管理。',
  },
)

export const agyInitializeTimeoutMs = 60_000
export const agySessionOpenTimeoutMs = 120_000
export const agyPromptTimeoutMs = 600_000

const safeSessionIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidAgySessionId(value: unknown): value is string {
  return typeof value === 'string' && safeSessionIdPattern.test(value)
}

export function isAgyUuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value)
}

const optionalObject = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined

function flattenConfigChoices(raw: unknown): Array<{ value: string; name: string }> {
  if (!Array.isArray(raw)) return []
  const result: Array<{ value: string; name: string }> = []
  for (const item of raw) {
    const entry = optionalObject(item)
    if (!entry) continue
    if (Array.isArray(entry.options)) {
      const groupPrefix = typeof entry.name === 'string' && entry.name ? `${entry.name} · ` : ''
      for (const child of entry.options) {
        const option = optionalObject(child)
        if (option && typeof option.value === 'string') {
          result.push({
            value: option.value,
            name: `${groupPrefix}${typeof option.name === 'string' && option.name ? option.name : option.value}`,
          })
        }
      }
    } else if (typeof entry.value === 'string') {
      result.push({
        value: entry.value,
        name: typeof entry.name === 'string' && entry.name ? entry.name : entry.value,
      })
    }
  }
  return result
}

function parseAcpSessionOptions(reply: Record<string, any>): { options: SessionOptions; modelMode?: 'config-option' | 'set-model' } {
  if (Array.isArray(reply.configOptions)) {
    let modelChoices: Array<{ value: string; name: string }> = []
    for (const item of reply.configOptions) {
      const option = optionalObject(item)
      if (!option || typeof option.id !== 'string') continue
      if (option.id === 'model') {
        modelChoices = flattenConfigChoices(option.options)
      }
    }
    return {
      options: {
        models: modelChoices.map(choice => ({ id: choice.value, label: choice.name })),
        roles: [],
        approvals: [],
      },
      ...(modelChoices.length ? { modelMode: 'config-option' as const } : {}),
    }
  }
  const modelsState = optionalObject(reply.models)
  if (modelsState && Array.isArray(modelsState.availableModels)) {
    const models = modelsState.availableModels
      .map(item => optionalObject(item))
      .filter((item): item is Record<string, any> => !!item && typeof item.modelId === 'string' && item.modelId.length > 0)
      .map(item => ({
        id: item.modelId as string,
        label: typeof item.name === 'string' && item.name ? item.name : (item.modelId as string),
      }))
    return {
      options: { models, roles: [], approvals: [] },
      ...(models.length ? { modelMode: 'set-model' as const } : {}),
    }
  }
  return { options: { models: [], roles: [], approvals: [] } }
}

function agyRequestError(raw: unknown): string {
  const err = optionalObject(raw)
  const message = typeof err?.message === 'string' ? err.message : undefined
  if (message && message.length <= 2048) {
    if (/unknown session|session not found|session is not resumable/i.test(message)) {
      return '原 Antigravity CLI 会话不存在或不可恢复，请核对会话列表。'
    }
    if (/session is already active/i.test(message)) {
      return '该 Antigravity CLI 会话已在当前连接中处于打开状态。'
    }
    if (/cwd does not match|cwd must be/i.test(message)) {
      return '会话工作目录不匹配或无效，请核对原会话目录。'
    }
    if (/unknown model|invalid model/i.test(message)) {
      return '所选模型不在当前 Antigravity CLI 可用选项中。'
    }
  }
  return 'Antigravity CLI 拒绝了原生请求，请检查模型配置与会话状态。'
}

function extractUpdateText(content: unknown): string {
  const entry = optionalObject(content)
  if (!entry) return ''
  if (entry.type === 'text' && typeof entry.text === 'string') return entry.text
  if (entry.type === 'resource_link' && typeof entry.uri === 'string') {
    return `[${typeof entry.name === 'string' ? entry.name : 'resource'}: ${entry.uri}]`
  }
  if (entry.type === 'image') return '[image]'
  return ''
}

function extractToolContent(raw: unknown): string {
  if (!Array.isArray(raw)) return ''
  const parts: string[] = []
  for (const entry of raw) {
    const item = optionalObject(entry)
    if (!item) continue
    if (item.type === 'content') {
      const textPart = extractUpdateText(item.content)
      if (textPart) parts.push(textPart)
    } else if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

interface PendingCallback {
  rpcId: string | number
  sessionId: string
  method: string
}

interface NegotiatedServerCaps {
  canList: boolean
  canLoad: boolean
  canResume: boolean
  canClose: boolean
}

const MAX_SESSION_ITEMS = 2000
const MAX_SESSION_CHARS = 2_000_000
const MAX_PENDING_REQUESTS = 64
const ITEM_LIMIT_ERROR = 'Antigravity CLI 会话实时视图超过上限，已停止继续追加'

export class AgyNativeSessions {
  private rpc?: StdioSession
  private pendingRpc?: StdioSession
  private connecting?: Promise<void>
  private stopped = false
  private serverCaps: NegotiatedServerCaps = { canList: false, canLoad: false, canResume: false, canClose: false }
  private states = new Map<string, SessionSnapshot>()
  private summaries = new Map<string, NativeSession>()
  private optionsBySession = new Map<string, SessionOptions>()
  private modelModeBySession = new Map<string, 'config-option' | 'set-model'>()
  private latestOptions: SessionOptions = { models: [], roles: [], approvals: [] }
  private callbacks = new Map<string, PendingCallback>()
  private activePrompts = new Map<string, Promise<void>>()
  private resuming = new Map<string, Promise<SessionSnapshot>>()
  private sequence = 0

  constructor(
    private readonly command: string,
    private readonly version: string,
    private readonly configRoot: string,
    private readonly args: string[] = [],
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly launchEnv: Record<string, string> = {},
    private readonly promptTimeoutMs: number = agyPromptTimeoutMs,
  ) {}

  hasActiveSessions(): boolean {
    return (
      this.activePrompts.size > 0
      || this.callbacks.size > 0
      || [...this.states.values()].some(state => state.session.status === 'active' || state.requests.length > 0)
    )
  }

  private envRecord(): Record<string, string> {
    const configEnv = resolveAgyConfigEnv(this.configRoot, this.environment)
    const overrides: Record<string, string> = { ...this.launchEnv, ...configEnv }
    const merged: Record<string, string> = {}
    const overrideLower = process.platform === 'win32'
      ? new Set(Object.keys(overrides).map(key => key.toLowerCase()))
      : undefined
    for (const [key, value] of Object.entries(this.environment)) {
      if (typeof value !== 'string') continue
      if (overrideLower?.has(key.toLowerCase())) continue
      merged[key] = value
    }
    for (const [key, value] of Object.entries(overrides)) {
      merged[key] = value
    }
    return merged
  }

  private async connect(): Promise<void> {
    if (this.stopped) throw new Error('Antigravity CLI adapter is unloaded')
    if (this.connecting) return await this.connecting
    if (this.rpc) return
    this.connecting = (async () => {
      const rpc = new StdioSession(
        'jsonrpc',
        (method, params, id) => this.handleServerEvent(method, params, id),
        error => this.handleTransportFailure(error),
        agyRequestError,
      )
      this.pendingRpc = rpc
      const acpArgs = resolveAgyAcpArgs(this.configRoot, this.environment)
      rpc.start(
        this.command,
        [...this.args, ...acpArgs],
        userHome(this.environment),
        this.envRecord(),
        'replace',
      )
      try {
        const reply = object(await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'icode-teams', version: this.version },
        }, agyInitializeTimeoutMs))
        if (this.stopped) throw new Error('Antigravity CLI adapter is unloaded')
        if (reply.protocolVersion !== 1) {
          throw new Error(`Unsupported Antigravity CLI ACP protocol version: ${String(reply.protocolVersion)}`)
        }
        const caps = optionalObject(reply.agentCapabilities)
        const sessionCaps = optionalObject(caps?.sessionCapabilities)
        this.serverCaps = {
          canList: Boolean(optionalObject(sessionCaps?.list)),
          canLoad: caps?.loadSession === true || Boolean(optionalObject(sessionCaps?.load)),
          canResume: Boolean(optionalObject(sessionCaps?.resume)),
          canClose: Boolean(optionalObject(sessionCaps?.close)),
        }
        this.rpc = rpc
      } catch (error) {
        rpc.terminate(error instanceof Error ? error : new Error(String(error)))
        await rpc.close()
        throw error
      } finally {
        if (this.pendingRpc === rpc) this.pendingRpc = undefined
      }
    })().finally(() => {
      this.connecting = undefined
    })
    await this.connecting
  }

  private handleTransportFailure(error: Error): void {
    this.rpc = undefined
    for (const state of this.states.values()) {
      state.connection = 'disconnected'
      state.session.status = 'idle'
      state.requests = []
      state.error = error.message
    }
    this.callbacks.clear()
    this.activePrompts.clear()
  }

  private handleServerEvent(method: string, rawParams: unknown, id?: string | number): void {
    const params = optionalObject(rawParams)
    if (!params) {
      if (id !== undefined) this.rpc?.reject(id)
      return
    }
    if (method === 'session/request_permission' && id !== undefined) {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const state = this.states.get(sessionId)
      if (!state || this.callbacks.size >= MAX_PENDING_REQUESTS) {
        this.rpc?.reply(id, { outcome: { outcome: 'cancelled' } })
        return
      }
      const toolCall = optionalObject(params.toolCall)
      const options = Array.isArray(params.options) ? params.options : []
      const decisions = options
        .map(item => optionalObject(item))
        .filter((item): item is Record<string, any> => !!item && typeof item.optionId === 'string')
        .map(item => ({
          id: item.optionId as string,
          label: typeof item.name === 'string' && item.name ? item.name : (item.optionId as string),
          ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
        }))
      const requestId = `agy-req-${++this.sequence}`
      const request: SessionRequest = {
        id: requestId,
        kind: 'approval',
        title: typeof toolCall?.title === 'string' && toolCall.title ? toolCall.title : `工具审批 (${String(toolCall?.toolCallId ?? 'tool')})`,
        ...(toolCall && typeof toolCall.toolCallId === 'string'
          ? {
              toolCall: {
                id: toolCall.toolCallId,
                kind: typeof toolCall.kind === 'string' ? toolCall.kind : 'other',
                ...(typeof toolCall.title === 'string' ? { name: toolCall.title } : {}),
                rawInput: optionalObject(toolCall.rawInput) ?? {},
              },
            }
          : {}),
        decisions,
      }
      this.callbacks.set(requestId, { rpcId: id, sessionId, method })
      state.requests.push(request)
      return
    }
    if (method === 'session/update') {
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const update = optionalObject(params.update)
      const state = this.states.get(sessionId)
      if (!state || !update || typeof update.sessionUpdate !== 'string') return
      this.applyUpdate(sessionId, state, update)
      return
    }
    if (id !== undefined) this.rpc?.reject(id)
  }

  private totalChars(state: SessionSnapshot): number {
    let total = 0
    for (const item of state.items) total += item.text.length
    return total
  }

  private canFit(state: SessionSnapshot, deltaChars: number, addsNewItem: boolean): boolean {
    if ((addsNewItem && state.items.length >= MAX_SESSION_ITEMS) || this.totalChars(state) + deltaChars > MAX_SESSION_CHARS) {
      state.error = ITEM_LIMIT_ERROR
      return false
    }
    return true
  }

  private clearSessionRequests(sessionId: string): void {
    const state = this.states.get(sessionId)
    if (state) state.requests = []
    for (const [requestId, callback] of this.callbacks) {
      if (callback.sessionId === sessionId) this.callbacks.delete(requestId)
    }
  }

  private appendTextItem(
    state: SessionSnapshot,
    kind: 'user' | 'assistant' | 'reasoning',
    prefix: 'user' | 'msg' | 'thought',
    messageId: string | undefined,
    chunk: string,
  ): void {
    if (!chunk) return
    if (messageId) {
      const id = `${prefix}:${messageId}`
      const existing = state.items.find(item => item.id === id && item.kind === kind)
      if (existing) {
        if (!this.canFit(state, chunk.length, false)) return
        existing.text += chunk
        return
      }
      if (!this.canFit(state, chunk.length, true)) return
      state.items.push({ id, kind, text: chunk })
      return
    }
    const tail = state.items.at(-1)
    if (tail && tail.kind === kind) {
      if (!this.canFit(state, chunk.length, false)) return
      tail.text += chunk
      return
    }
    if (!this.canFit(state, chunk.length, true)) return
    state.items.push({ id: `${prefix}:${++this.sequence}`, kind, text: chunk })
  }

  private applyUpdate(sessionId: string, state: SessionSnapshot, update: Record<string, any>): void {
    const kind = update.sessionUpdate as string
    const messageId = typeof update.messageId === 'string' && update.messageId ? update.messageId : undefined
    if (kind === 'user_message_chunk') {
      this.appendTextItem(state, 'user', 'user', messageId, extractUpdateText(update.content))
    } else if (kind === 'agent_message_chunk') {
      this.appendTextItem(state, 'assistant', 'msg', messageId, extractUpdateText(update.content))
    } else if (kind === 'agent_thought_chunk') {
      this.appendTextItem(state, 'reasoning', 'thought', messageId, extractUpdateText(update.content))
    } else if (kind === 'tool_call') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : `tool:${++this.sequence}`
      const item: SessionItem = {
        id: `tool:${callId}`,
        kind: 'tool',
        title: typeof update.title === 'string' && update.title ? update.title : callId,
        status: typeof update.status === 'string' ? update.status : 'in_progress',
        text: update.rawInput !== undefined ? JSON.stringify(update.rawInput) : '',
      }
      const index = state.items.findIndex(existing => existing.id === item.id)
      if (index >= 0) {
        const delta = item.text.length - state.items[index]!.text.length
        if (delta <= 0 || this.canFit(state, delta, false)) state.items[index] = item
      } else if (this.canFit(state, item.text.length, true)) {
        state.items.push(item)
      }
    } else if (kind === 'tool_call_update') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      if (!callId) return
      const existing = state.items.find(item => item.id === `tool:${callId}`)
      const contentText = extractToolContent(update.content)
      if (existing) {
        if (typeof update.status === 'string') existing.status = update.status
        if (contentText) {
          const delta = contentText.length - existing.text.length
          if (delta <= 0 || this.canFit(state, delta, false)) existing.text = contentText
        }
      } else if (this.canFit(state, contentText.length, true)) {
        state.items.push({
          id: `tool:${callId}`,
          kind: 'tool',
          title: typeof update.title === 'string' && update.title ? update.title : callId,
          status: typeof update.status === 'string' ? update.status : 'completed',
          text: contentText,
        })
      }
    } else if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const parsed = parseAcpSessionOptions({ configOptions: update.configOptions })
      this.optionsBySession.set(sessionId, parsed.options)
      this.latestOptions = parsed.options
      if (parsed.modelMode) this.modelModeBySession.set(sessionId, parsed.modelMode)
    }
    state.session.updatedAt = new Date().toISOString()
  }

  private async applyParameters(rpc: StdioSession, sessionId: string, parameters: SessionParameters): Promise<void> {
    if (parameters.role) throw new Error('Antigravity CLI ACP 会话不支持切换角色')
    if (parameters.reasoning) throw new Error('Antigravity CLI ACP 会话不支持独立切换推理强度')
    if (parameters.approval) throw new Error('Antigravity CLI ACP 使用逐次权限审批回调，不支持切换审批模式')
    if (parameters.model) {
      const mode = this.modelModeBySession.get(sessionId) ?? 'config-option'
      if (mode === 'set-model') {
        await rpc.request('session/set_model', {
          sessionId,
          modelId: parameters.model,
        })
      } else {
        const reply = object(await rpc.request('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: parameters.model,
        }))
        if (Array.isArray(reply.configOptions)) {
          const parsed = parseAcpSessionOptions(reply)
          this.optionsBySession.set(sessionId, parsed.options)
          this.latestOptions = parsed.options
        }
      }
    }
  }

  async call(command: SessionCommand): Promise<any> {
    if (command.action === 'native.capabilities') {
      return { capabilities: agySessionCapabilities }
    }
    if (command.action === 'native.history') {
      throw new Error(agySessionCapabilities.reasons.history)
    }
    if (command.action === 'native.rename') {
      throw new Error(agySessionCapabilities.reasons.rename)
    }
    if (command.action === 'native.changes') {
      throw new Error(agySessionCapabilities.reasons.changes)
    }
    if (command.action === 'native.delete') {
      throw new Error(agySessionCapabilities.reasons.delete)
    }
    if (command.action === 'native.read' && command.sessionId && this.states.has(command.sessionId)) {
      return structuredClone(this.states.get(command.sessionId)!)
    }

    if (command.action === 'native.cancel' && !this.rpc) throw new Error('原生会话未连接，无法取消')
    await this.connect()
    const rpc = this.rpc!

    if (command.action === 'native.list') {
      if (!this.serverCaps.canList) {
        throw new Error('Antigravity CLI ACP 服务端未声明 session/list 能力')
      }
      if (command.cwd !== undefined && !isAbsolute(command.cwd)) {
        throw new Error('Antigravity CLI session list cwd must be an absolute path')
      }
      const reply = object(await rpc.request('session/list', {
        ...(command.cwd ? { cwd: command.cwd } : {}),
        ...(command.cursor ? { cursor: command.cursor } : {}),
      }))
      if (!Array.isArray(reply.sessions)) throw new Error('Invalid Antigravity CLI ACP session list')
      const listed: NativeSession[] = reply.sessions.map((entry: unknown) => {
        const item = object(entry)
        return {
          id: text(item.sessionId),
          cwd: text(item.cwd),
          ...(typeof item.title === 'string' && item.title ? { title: item.title } : {}),
          ...(typeof item.updatedAt === 'string' && item.updatedAt ? { updatedAt: item.updatedAt } : {}),
          status: 'idle',
        }
      })
      for (const session of listed) this.summaries.set(session.id, session)
      const combined = new Map<string, NativeSession>()
      if (!command.cursor) {
        for (const state of this.states.values()) {
          if (state.connection !== 'connected') continue
          if (command.cwd && state.session.cwd !== command.cwd) continue
          combined.set(state.session.id, { ...state.session })
        }
      }
      for (const session of listed) {
        if (!combined.has(session.id)) combined.set(session.id, session)
      }
      const filtered = [...combined.values()].filter(session =>
        !command.query || session.id.includes(command.query) || (session.title?.includes(command.query) ?? false),
      )
      return {
        sessions: filtered,
        ...(typeof reply.nextCursor === 'string' && reply.nextCursor ? { cursor: reply.nextCursor } : {}),
      }
    }

    if (command.action === 'native.options') {
      const options = (command.sessionId ? this.optionsBySession.get(command.sessionId) : undefined) ?? this.latestOptions
      return { options: structuredClone(options) }
    }

    if (command.action === 'native.create') {
      const cwd = text(command.cwd)
      if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) {
        throw new Error('Antigravity CLI workspace directory must exist and be absolute')
      }
      if (this.states.size >= 100) throw new Error('Antigravity CLI native session limit reached')
      let reply: Record<string, any>
      try {
        reply = object(await rpc.request('session/new', { cwd, mcpServers: [] }, agySessionOpenTimeoutMs))
      } catch (error) {
        if (nativeRequestTimeout(error)) {
          rpc.terminate(error instanceof Error ? error : new Error(String(error)))
        }
        throw error
      }
      const sessionId = text(reply.sessionId)
      if (this.stopped) throw new Error('Antigravity CLI adapter is unloaded')
      const parsedOptions = parseAcpSessionOptions(reply)
      if (parsedOptions.options.models.length > 0) {
        this.optionsBySession.set(sessionId, parsedOptions.options)
        this.latestOptions = parsedOptions.options
      }
      if (parsedOptions.modelMode) this.modelModeBySession.set(sessionId, parsedOptions.modelMode)
      const state: SessionSnapshot = {
        session: { id: sessionId, cwd, status: 'idle', updatedAt: new Date().toISOString() },
        connection: 'connected',
        items: [],
        requests: [],
      }
      this.states.set(sessionId, state)
      this.summaries.set(sessionId, state.session)
      if (command.parameters) await this.applyParameters(rpc, sessionId, command.parameters)
      return structuredClone(state)
    }

    if (command.action === 'native.resume') {
      const sessionId = text(command.sessionId)
      const inFlight = this.resuming.get(sessionId)
      if (inFlight) {
        await inFlight
        const loaded = this.states.get(sessionId)
        if (loaded && loaded.connection === 'connected') {
          if (command.parameters) await this.applyParameters(rpc, sessionId, command.parameters)
          return structuredClone(loaded)
        }
        throw new Error('Antigravity CLI 会话恢复未完成')
      }
      const existing = this.states.get(sessionId)
      if (existing && existing.connection === 'connected') {
        if (command.parameters) await this.applyParameters(rpc, sessionId, command.parameters)
        return structuredClone(existing)
      }
      const resumeTask = (async (): Promise<SessionSnapshot> => {
        const cwd = command.cwd ?? existing?.session.cwd ?? this.summaries.get(sessionId)?.cwd
        if (!cwd || !isAbsolute(cwd)) throw new Error('恢复 Antigravity CLI 会话需要有效的绝对工作目录 cwd')
        if (!(await stat(cwd)).isDirectory()) throw new Error('原 Antigravity CLI 会话目录不存在')
        if (this.stopped) throw new Error('Antigravity CLI adapter is unloaded')
        if (this.states.size >= 100 && !this.states.has(sessionId)) throw new Error('Antigravity CLI native session limit reached')

        const useLoad = this.serverCaps.canLoad
        const useResume = !useLoad && this.serverCaps.canResume
        if (!useLoad && !useResume) {
          throw new Error('Antigravity CLI ACP 服务端未声明 session/load 或 session/resume 恢复能力')
        }

        const previousState = this.states.get(sessionId)
        const state: SessionSnapshot = {
          session: { ...(this.summaries.get(sessionId) ?? previousState?.session ?? { id: sessionId, cwd }), cwd, status: 'idle', updatedAt: new Date().toISOString() },
          connection: 'disconnected',
          items: [],
          ...(useResume ? { itemsScope: 'not-read' as const } : {}),
          requests: [],
        }
        if (useLoad) this.states.set(sessionId, state)

        let reply: Record<string, any>
        try {
          reply = object(await rpc.request(useLoad ? 'session/load' : 'session/resume', { sessionId, cwd, mcpServers: [] }, agySessionOpenTimeoutMs))
        } catch (error) {
          if (useLoad) {
            if (previousState) this.states.set(sessionId, previousState)
            else this.states.delete(sessionId)
          }
          this.clearSessionRequests(sessionId)
          if (nativeRequestTimeout(error)) {
            rpc.terminate(error instanceof Error ? error : new Error(String(error)))
          }
          throw error
        }
        if (this.stopped) {
          if (useLoad) this.states.delete(sessionId)
          throw new Error('Antigravity CLI adapter is unloaded')
        }
        const parsedOptions = parseAcpSessionOptions(reply)
        if (parsedOptions.options.models.length > 0) {
          this.optionsBySession.set(sessionId, parsedOptions.options)
          this.latestOptions = parsedOptions.options
        }
        if (parsedOptions.modelMode) this.modelModeBySession.set(sessionId, parsedOptions.modelMode)
        state.connection = 'connected'
        this.states.set(sessionId, state)
        this.summaries.set(sessionId, state.session)
        return state
      })()
      this.resuming.set(sessionId, resumeTask)
      let state: SessionSnapshot
      try {
        state = await resumeTask
      } finally {
        if (this.resuming.get(sessionId) === resumeTask) this.resuming.delete(sessionId)
      }
      if (command.parameters) await this.applyParameters(rpc, sessionId, command.parameters)
      return structuredClone(state)
    }

    const sessionId = text(command.sessionId)
    const state = this.states.get(sessionId)
    if (!state || state.connection !== 'connected') {
      throw new Error('请先创建或恢复该 Antigravity CLI 原生会话')
    }

    if (command.action === 'native.read') {
      return structuredClone(state)
    }

    if (command.action === 'native.cancel') {
      rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      for (const [requestId, callback] of this.callbacks) {
        if (callback.sessionId !== sessionId) continue
        rpc.reply(callback.rpcId, { outcome: { outcome: 'cancelled' } })
        this.callbacks.delete(requestId)
      }
      state.requests = []
      return { accepted: true }
    }

    if (command.action === 'native.respond') {
      const requestId = text(command.requestId)
      const callback = this.callbacks.get(requestId)
      const request = state.requests.find(item => item.id === requestId)
      if (!callback || callback.sessionId !== sessionId || !request) {
        throw new Error('原生权限请求已过期或不存在')
      }
      if (command.response?.answers !== undefined) {
        throw new Error('Antigravity CLI ACP 不支持结构化提问输入，仅支持审批选项')
      }
      if (command.response?.cancelled === true) {
        rpc.reply(callback.rpcId, { outcome: { outcome: 'cancelled' } })
      } else {
        const decision = command.response?.decision
        if (!decision || !request.decisions?.some(item => item.id === decision)) {
          throw new Error('无效的 Antigravity CLI 审批决定')
        }
        rpc.reply(callback.rpcId, { outcome: { outcome: 'selected', optionId: decision } })
      }
      this.callbacks.delete(requestId)
      state.requests = state.requests.filter(item => item.id !== requestId)
      return { answered: true }
    }

    if (command.action === 'native.send') {
      if (this.activePrompts.has(sessionId) || state.session.status === 'active') {
        throw new Error('请等待当前 Antigravity CLI 回合执行完成')
      }
      const message = text(command.message)
      delete state.error
      state.session.status = 'active'
      state.session.updatedAt = new Date().toISOString()
      let releaseReservation!: () => void
      const reservation = new Promise<void>(resolve => { releaseReservation = resolve })
      this.activePrompts.set(sessionId, reservation)
      let promptPromise: Promise<unknown>
      try {
        if (command.parameters) await this.applyParameters(rpc, sessionId, command.parameters)
        if (this.stopped || this.rpc !== rpc || state.connection !== 'connected') {
          throw new Error('Antigravity CLI 原生会话连接已断开')
        }
        if (this.canFit(state, message.length, true)) {
          state.items.push({ id: `user:${++this.sequence}`, kind: 'user', text: message })
        }
        promptPromise = rpc.request('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: message }],
        }, this.promptTimeoutMs)
      } catch (error) {
        state.session.status = 'idle'
        state.session.updatedAt = new Date().toISOString()
        this.clearSessionRequests(sessionId)
        if (this.activePrompts.get(sessionId) === reservation) this.activePrompts.delete(sessionId)
        releaseReservation()
        throw error
      }
      const task = promptPromise.then(
        () => {
          state.session.status = 'idle'
          state.session.updatedAt = new Date().toISOString()
        },
        (error: unknown) => {
          state.session.status = 'idle'
          state.error = error instanceof Error ? error.message : String(error)
          state.session.updatedAt = new Date().toISOString()
          if (nativeRequestTimeout(error)) {
            const timeoutError = error instanceof Error ? error : new Error(String(error))
            try {
              if (this.rpc === rpc) {
                rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
              }
            } finally {
              rpc.terminate(timeoutError)
            }
          }
        },
      ).finally(() => {
        this.clearSessionRequests(sessionId)
        if (this.activePrompts.get(sessionId) === task) this.activePrompts.delete(sessionId)
      })
      this.activePrompts.set(sessionId, task)
      releaseReservation()
      return { accepted: true }
    }

    throw new Error('Unsupported Antigravity CLI native session command')
  }

  async dispose(): Promise<void> {
    this.stopped = true
    const current = this.rpc ?? this.pendingRpc
    this.rpc = undefined
    this.pendingRpc = undefined
    if (current) {
      if (this.serverCaps.canClose) {
        await Promise.allSettled([...this.states.keys()].map(sessionId => current.request('session/close', { sessionId }, 3_000)))
      }
      current.terminate(new Error('Antigravity CLI adapter disposed'))
      await current.close()
    }
    this.callbacks.clear()
    this.activePrompts.clear()
    this.states.clear()
    this.summaries.clear()
    this.optionsBySession.clear()
    this.modelModeBySession.clear()
  }
}
