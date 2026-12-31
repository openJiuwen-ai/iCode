// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { StdioSession, nativeRequestTimeout } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { remoteLaunchEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { assertIcodeMayStart, registerIcodeProcess } from './process-ownership.js'
import { supportsVerifiedWorkVersion } from './version.js'
import { assertPreparationApproval } from './preparation-policy.js'
import { assertRestoredSessionRuntime, planSessionRestore, type SavedSessionConfiguration } from './session-restore.js'
import { capabilities, object, text, type SessionCommand, type SessionSnapshot, type NativeSession, type SessionRequest, type SessionOptions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

export const chrysSessionCapabilities = capabilities(
  [
    'capabilities',
    'list',
    'history',
    'read',
    'create',
    'resume',
    'send',
    'cancel',
    'respond',
    'delete',
    'changes',
    'options'
  ],
  {
    listScope: 'directory',
    parameters: {
      create: ['model', 'role', 'approval'],
      send: ['model', 'role', 'approval']
    }
  },
  {
    rename: 'iCode ACP 没有已核实的会话重命名接口。',
    list: 'iCode 原生列表按工作目录查询；请先选择会话目录。'
  },
  '删除该 iCode 原生会话及其记录；不删除项目文件或配置。'
)
const summary = (raw: unknown): NativeSession => {
  const v = object(raw)
  return {
    id: text(v.sessionId),
    cwd: text(v.cwd),
    ...(v.title ? { title: text(v.title) } : {}),
    ...(v.updatedAt ? { updatedAt: text(v.updatedAt) } : {})
  }
}
const optionalObject = (value: unknown): Record<string, any> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined
const chrysErrorCodes: Record<number, string> = { [-32601]: '版本不支持该接口', [-32602]: '请求参数无效', [-32603]: '内部错误' }
export function chrysRequestError(raw: unknown): string {
  const error = optionalObject(raw)
  const data = optionalObject(error?.data)
  const details = data?.details
  const message = typeof details === 'string' ? details : error?.message
  const method = typeof data?.method === 'string' ? /^[A-Za-z_][A-Za-z0-9_/]{0,63}$/.exec(data.method)?.[0] : undefined
  if (error?.code === -32601 && method) return `所选 iCode 版本不支持接口 ${method}，请在 Agent 管理中检查 iCode 实例版本。`
  if (typeof message === 'string' && message.length <= 16_384) {
    if (/already open in another iCode instance/.test(message)) {
      const pid = /\(pid=(\d{1,10})\)/.exec(message)?.[1]
      return `原 iCode 会话已${pid ? `在进程 ${pid} 中` : ''}打开，请回到原会话。`
    }
    if (/Session (?:'[^'\n]*' )?not found/i.test(message)) return '原 iCode 会话不存在或已删除，请核对会话记录。'
    if (/Agent profile not found|AgentProfileLoadError/.test(message)) return '原会话的 Agent 角色配置无法加载，请检查 Agent 管理中的角色配置。'
    if (/ModelProfileLoadError|Model profile.*not found/.test(message)) return '原会话的模型配置无法加载，请检查 Agent 管理中的模型配置。'
    if (/PermissionError|Permission denied/.test(message)) return '无权读取原 iCode 会话或配置，请检查文件权限。'
  }
  const code = error?.code
  const cause = code === -32603 && typeof message === 'string' ? /^([A-Za-z_][A-Za-z0-9_]{0,63}):/.exec(message)?.[1] : undefined
  const facts = typeof code !== 'number' || !Number.isSafeInteger(code) ? '' : `（${chrysErrorCodes[code] ?? `错误码 ${code}`}${cause ? `：${cause}` : ''}）`
  return `iCode 拒绝请求${facts}，请检查原终端中的错误以及 Agent 管理中的配置。`
}
const chrysName = (method: string): string =>
  method.startsWith('_') ? method.slice(1) : method
export function assertRestrictedPreparationRuntime(raw: unknown, role: string, model: string, reader = false): void {
  const runtime = object(raw), details = object(runtime.runtimeDetails)
  if (runtime.agentProfile !== role || runtime.modelProfileId !== model) throw new Error('iCode preparation runtime identity is unverified')
  const builtins = object(details.builtin_tools)
  if (Object.values(builtins).some(value => !Array.isArray(value) || value.some(tool => typeof tool !== 'string'))
    || details.context_tools !== undefined && (!Array.isArray(details.context_tools) || details.context_tools.some(tool => typeof tool !== 'string'))) throw new Error('iCode preparation tool inventory is invalid')
  const mcp = object(details.mcp_tools)
  if (reader ? Object.keys(mcp).length !== 1 || !Array.isArray(mcp.teams_fixed_context) || mcp.teams_fixed_context.length !== 1 || mcp.teams_fixed_context[0] !== 'read_fixed_context' : Object.keys(mcp).length !== 0) throw new Error('iCode preparation fixed reader capability changed')
  for (const key of ['hook_sources', 'mcp_failures', 'memory_sources', 'skill_details', 'skill_sources', 'sub_agent_tools', 'web_search_providers', 'extensions', 'extension_failures']) {
    const value = details[key]
    if (value === undefined && (key === 'extensions' || key === 'extension_failures')) continue
    if (!value || typeof value !== 'object' || Object.keys(value).length !== 0) throw new Error(`iCode preparation runtime has an active ${key} capability`)
  }
  if (object(details.model).profile_id !== model) throw new Error('iCode preparation model identity changed')
}
const retryScopeLabel: Record<string, string> = {
  wire: '模型请求线路',
  turn: '模型请求线路',
  run: '整轮模型运行',
  compaction: '上下文压缩',
  connection: '连接'
}
const framedMessage = (entry: unknown): Record<string, any> => {
  const message = optionalObject(optionalObject(entry)?.message)
  if (!message) throw new Error('Invalid iCode native history entry')
  return message
}
export const nativeSessionTimeoutMs = 120_000
export const nativeInitializeTimeoutMs = 60_000
export type NativeStartupPhase = 'acp.initialize' | 'acp.session.new' | 'acp.session.load'

export class ChrysNativeSessions {
  private rpc?: StdioSession
  private starting?: Promise<void>
  private readonly initializeTimeoutMs: number
  private readonly sessionTimeoutMs: number
  private states = new Map<string, SessionSnapshot>()
  private modes = new Map<string, SessionOptions['approvals']>()
  private summaries = new Map<string, NativeSession>()
  private callbacks = new Map<
    string,
    { id: string | number; method: string; sessionId: string }
  >()
  private tasks = new Set<Promise<unknown>>()
  private sequence = 0
  private textMessageIds = new Map<string, SessionSnapshot['items']>()
  private historyFramed = false
  private restoring = new Set<string>()
  constructor(
    private readonly installation: {
      entry: string
      verifiedRuntime?: string
      version: string
      environment: Record<string, string>
      args?: string[]
      acpArgs?: string[]
      environmentMode?: 'inherit' | 'replace'
      inheritRemoteTools?: boolean
      unsetEnvironment?: readonly string[]
      preparationReader?: { url: string; token: string }
      processCwd?: string
      historyView?: 'not-read' | 'current-preparation'
      preparationHistory?: (sessionId: string, cwd: string, prompt: string) => Promise<SessionSnapshot['items']>
      savedSession?: (native: { sessionId: string; cwd: string }) => Promise<{ configuration: SavedSessionConfiguration }>
      verifyInstallation?: () => Promise<void>
      measureStartup?: <T>(phase: NativeStartupPhase, work: () => Promise<T>) => Promise<T>
      requestTimeouts?: { initializeMs?: number; sessionMs?: number }
    }
  ) {
    this.initializeTimeoutMs = installation.requestTimeouts?.initializeMs ?? nativeInitializeTimeoutMs
    this.sessionTimeoutMs = installation.requestTimeouts?.sessionMs ?? nativeSessionTimeoutMs
    for (const budget of [this.initializeTimeoutMs, this.sessionTimeoutMs]) {
      if (!Number.isSafeInteger(budget) || budget <= 0) throw new Error('Invalid native request budget')
    }
  }
  hasConnectedSession(sessionId?: string) {
    if (sessionId !== undefined) return this.states.get(sessionId)?.connection === 'connected'
    return this.tasks.size > 0 || [...this.states.values()].some(state => state.connection === 'connected')
  }
  private readonly preparationWaiters = new Map<string, () => void>()
  async waitForPreparationChange(sessionId: string, deadline: number) {
    const state = this.states.get(sessionId)
    if (this.disposed) throw new Error('Native preparation session is disposed')
    if (state?.connection !== 'connected' || state.session.status !== 'active' || state.requests.length) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) return
    if (this.preparationWaiters.has(sessionId)) throw new Error('Preparation already has a waiter')
    await new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer)
        this.preparationWaiters.delete(sessionId)
        resolve()
      }
      const timer = setTimeout(wake, remaining)
      this.preparationWaiters.set(sessionId, wake)
    })
  }
  private disposed=false
  async resumeConfiguration(native: { sessionId: string; cwd: string }, parameters?: SessionCommand['parameters']) {
    if (!this.installation.savedSession) throw new Error('Saved iCode session configuration reader is unavailable')
    const saved = await this.installation.savedSession(native)
    await this.connect()
    return planSessionRestore((method, params) => this.rpc!.request(method, params), saved.configuration, parameters)
  }
  async verifyRestrictedPreparation(sessionId: string, role: string, model: string, options?: { ensureParameters?: boolean }) {
    if (!supportsVerifiedWorkVersion(this.installation.version)) throw new Error('This iCode version has no verified restricted preparation capability')
    if (!this.states.has(sessionId)) throw new Error('Native preparation session is not connected')
    if (options?.ensureParameters) {
      const [profile, initialRuntime] = await Promise.all([
        this.rpc!.request('_profiles/agents/read', { name: role }),
        this.rpc!.request('_chrys/session_runtime', { sessionId }),
      ])
      assertPreparationApproval(object(profile).profile, role)
      const runtimeObj = object(initialRuntime)
      let mutated = false
      if (runtimeObj.agentProfile !== role) {
        await this.parameters(sessionId, { role })
        mutated = true
      }
      if (runtimeObj.modelProfileId !== model) {
        await this.parameters(sessionId, { model })
        mutated = true
      }
      await this.rpc!.request('session/set_mode', { sessionId, modeId: 'manual' })
      const finalRuntime = mutated ? await this.rpc!.request('_chrys/session_runtime', { sessionId }) : initialRuntime
      assertRestrictedPreparationRuntime(finalRuntime, role, model, !!this.installation.preparationReader)
      return
    }
    await this.rpc!.request('session/set_mode', { sessionId, modeId: 'manual' })
    const [profile, runtime] = await Promise.all([
      this.rpc!.request('_profiles/agents/read', { name: role }),
      this.rpc!.request('_chrys/session_runtime', { sessionId }),
    ])
    assertPreparationApproval(object(profile).profile, role)
    assertRestrictedPreparationRuntime(runtime, role, model, !!this.installation.preparationReader)
  }
  async restorePreparationRole(sessionId: string, preparationRole: string, selectedRole: string, model: string) {
    const state = this.states.get(sessionId)
    if (!state || state.connection !== 'connected') throw new Error('准备连接已断开，无法确认原角色已恢复')
    if (this.tasks.size) {
      await this.call({ action: 'native.cancel', sessionId })
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([Promise.allSettled(this.tasks), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('准备轮取消超时，无法恢复原角色')), 10_000) })])
      } finally { if (timer) clearTimeout(timer) }
    }
    await this.verifyRestrictedPreparation(sessionId, preparationRole, model)
    await this.parameters(sessionId, { role: selectedRole, model, approval: 'manual' })
    await this.verifyRestrictedPreparation(sessionId, selectedRole, model)
  }
  private startupRequest<T>(phase: NativeStartupPhase, work: () => Promise<T>) {
    return this.installation.measureStartup ? this.installation.measureStartup(phase, work) : work()
  }
  private async connect() {
    if(this.disposed)throw new Error('iCode native connection is disposed')
    await this.installation.verifyInstallation?.()
    if(this.disposed)throw new Error('iCode native connection is disposed')
    if (this.starting) return await this.starting
    if (this.rpc) return
    await assertIcodeMayStart(this.installation.entry)
    const rpc = new StdioSession(
      'jsonrpc',
      (method, params, id) => this.event(method, params, id),
      (error) => {
        for (const s of this.states.values()) {
          s.connection = 'disconnected'
          s.error = error.message
          s.requests = []
        }
        this.rpc = undefined
        this.callbacks.clear()
        for (const wake of this.preparationWaiters.values()) wake()
      },
      chrysRequestError
    )
    this.rpc = rpc
    this.starting = (async () => {
      const processCwd = this.installation.processCwd ?? (this.installation.environmentMode === 'replace' ? this.installation.environment.HOME : homedir())
      if (typeof processCwd !== 'string' || !isAbsolute(processCwd) || !(await stat(processCwd)).isDirectory()) throw new Error('Native process directory is unavailable')
      const environment = this.installation.environmentMode === 'replace' || this.installation.inheritRemoteTools === false
        ? this.installation.environment
        : remoteLaunchEnvironment(this.installation.environment, this.installation.unsetEnvironment)
      rpc.start(
        this.installation.entry,
        [...(this.installation.args ?? []), 'acp', ...(this.installation.acpArgs ?? [])],
        processCwd,
        environment,
        this.installation.environmentMode,
        this.installation.unsetEnvironment
      )
      if (rpc.processId) {
        const unregister = registerIcodeProcess(rpc.processId, {
          entry: this.installation.entry, kind: 'session', verifiedRuntime: this.installation.verifiedRuntime,
          sessions: () => [...this.states.keys()].filter(id => this.hasConnectedSession(id)).map(id => ({ id, title: this.summaries.get(id)?.title })),
          stop: async () => {
            for (const [id, state] of this.states) if (state.connection === 'connected') rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: id } })
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              await Promise.race([Promise.allSettled(this.tasks), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('会话任务尚未结束，未确认保存退出')), 10_000) })])
              await rpc.closeAndSave(15_000, false)
            } finally { if (timer) clearTimeout(timer) }
          },
        })
        void rpc.exited?.then(unregister)
      }
      const r = object(
        await this.startupRequest('acp.initialize', () => rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'icode-teams', version: '0.2.0' }
        }, this.initializeTimeoutMs))
      )
      if (r.protocolVersion !== 1)
        throw new Error(
          `iCode ACP protocol version mismatch (engine reports ${String(r.protocolVersion)}; this client requires 1)`
        )
      if (r.agentInfo?.version !== this.installation.version)
        throw new Error('iCode ACP identity changed')
      const surface = optionalObject(
        optionalObject(r.agentCapabilities)?._meta?.chrys
      )
      const declaredMethods = Array.isArray(surface?.methods)
        ? surface.methods.filter((value: unknown) => typeof value === 'string')
        : []
      this.historyFramed =
        typeof surface?.apiVersion === 'number' &&
        surface.apiVersion >= 1 &&
        declaredMethods.includes('session/history')
    })()
    try {
      await this.starting
    } catch (error) {
      await rpc.close()
      const timeout = nativeRequestTimeout(error)
      if (timeout?.method === 'initialize') {
        throw new Error(`iCode 初始化（initialize）超过 ${timeout.timeoutMs / 1000} 秒未响应，已关闭引擎，尚未发送会话请求。`, { cause: error })
      }
      throw error
    } finally {
      this.starting = undefined
    }
  }
  private event(method: string, raw: unknown, id?: string | number) {
    const p = object(raw),
      state = this.states.get(p.sessionId)
    if (id !== undefined) {
      if (
        !state ||
        this.callbacks.size >= 32 ||
        !['session/request_permission', '_chrys/request_input'].includes(method)
      ) {
        this.rpc!.reject(id)
        return
      }
      let toolCall: SessionRequest['toolCall']
      if (method === 'session/request_permission' && p.toolCall?.rawInput !== undefined) {
        const original = object(p.toolCall), rawInput = object(original.rawInput)
        const name = optionalObject(optionalObject(original._meta)?.chrys)?.tool_name
        if (Buffer.byteLength(JSON.stringify(rawInput)) > 65_536) throw new Error('iCode approval input exceeds its bounded contract')
        toolCall = { id: text(original.toolCallId), kind: text(original.kind), ...(name !== undefined ? { name: text(name) } : {}), rawInput: structuredClone(rawInput) }
      }
      const key = JSON.stringify(id),
        request: SessionRequest =
          method === 'session/request_permission'
            ? {
                id: key,
                kind: 'approval',
                title: p.toolCall?.title ?? 'iCode 请求审批',
                ...(toolCall ? { toolCall } : {}),
                decisions: p.options.map((o: any) => ({
                  id: text(o.optionId),
                  label: text(o.name),
                  ...(typeof o.kind === 'string' && o.kind ? { kind: o.kind } : {})
                }))
              }
            : {
                id: key,
                kind: 'input',
                title: 'iCode 请求输入',
                questions: p.questions.map((q: any, index: number) => ({
                  id: String(index),
                  title: text(q.question),
                  options: q.options.map((o: any) => text(o.label)),
                  multiple: q.multiSelect
                }))
              }
      this.callbacks.set(key, { id, method, sessionId: p.sessionId })
      state.requests.push(request)
      this.preparationWaiters.get(p.sessionId)?.()
      return
    }
    if (!state) return
    if (this.restoring.has(p.sessionId) && method === 'session/update') return
    if (method === 'session/update') {
      const u = object(p.update)
      if (
        [
          'agent_message_chunk',
          'user_message_chunk',
          'agent_thought_chunk'
        ].includes(u.sessionUpdate)
      ) {
        if (u.content?.type !== 'text') return
        const kind: SessionSnapshot['items'][number]['kind'] =
          u.sessionUpdate === 'user_message_chunk'
            ? 'user'
            : u.sessionUpdate === 'agent_thought_chunk'
              ? 'reasoning'
              : 'assistant'
        const messageId =
          typeof u.messageId === 'string' ? u.messageId : undefined
        const tail = state.items.at(-1)
        const continues =
          messageId === undefined
            ? tail?.kind === kind
            : this.textMessageIds.get(messageId)?.at(-1) === tail
        if (continues && tail) {
          tail.text += String(u.content.text)
        } else {
          const item = {
            id: `chunk-${++this.sequence}`,
            kind,
            text: String(u.content.text)
          }
          state.items.push(item)
          if (messageId) {
            const recorded = this.textMessageIds.get(messageId) ?? []
            recorded.push(item)
            this.textMessageIds.set(messageId, recorded)
          }
        }
      }
      if (['tool_call', 'tool_call_update'].includes(u.sessionUpdate)) {
        let item = state.items.find((v) => v.id === u.toolCallId)
        if (!item) {
          item = { id: text(u.toolCallId), kind: 'tool', text: '' }
          state.items.push(item)
        }
        if (u.title) item.title = String(u.title)
        if (u.status) item.status = String(u.status)
        if (u.content)
          item.text = u.content
            .filter(
              (v: any) => v.type === 'content' && v.content?.type === 'text'
            )
            .map((v: any) => v.content.text)
            .join('\n')
      }
      if (u.sessionUpdate === 'session_info_update' && u.title)
        state.session.title = text(u.title)
    }
    const name = chrysName(method)
    if (name === 'chrys/messages_retracted') {
      const ids = Array.isArray(p.messageIds)
        ? p.messageIds.filter((value: unknown) => typeof value === 'string')
        : []
      const dropped = new Set<SessionSnapshot['items'][number]>()
      for (const value of ids) {
        for (const item of this.textMessageIds.get(value) ?? [])
          dropped.add(item)
        this.textMessageIds.delete(value)
      }
      if (dropped.size)
        state.items = state.items.filter((item) => !dropped.has(item))
      return
    }
    if (name === 'chrys/retry_attempt') {
      const attempt = typeof p.attempt === 'number' ? p.attempt : undefined
      const max = typeof p.maxAttempts === 'number' ? p.maxAttempts : undefined
      const scope = typeof p.scope === 'string' && p.scope ? ` · ${retryScopeLabel[p.scope] ?? p.scope}` : ''
      const reason = typeof p.message === 'string' && p.message ? `：${p.message}` : ''
      const count =
        attempt === undefined
          ? ''
          : `（第 ${attempt}${max === undefined ? '' : `/${max}`} 次）`
      state.items.push({
        id: `retry-${++this.sequence}`,
        kind: 'notice',
        text: `引擎重试中${count}${scope}${reason}`
      })
      return
    }
    if (
      state.items.length > 2000 ||
      state.items.reduce((n, v) => n + v.text.length, 0) > 2_000_000
    )
      throw new Error('iCode view limit exceeded')
  }
  private async locate(id: string, cwd?: string) {
    const existing = this.summaries.get(id)
    if (existing) return existing
    if (!cwd)
      throw new Error(
        'Select the original iCode workspace before locating a session'
      )
    let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const r = object(await this.rpc!.request('session/list', { cursor, cwd }))
      if (!Array.isArray(r.sessions))
        throw new Error('Invalid iCode native list')
      for (const raw of r.sessions) {
        const s = summary(raw)
        this.summaries.set(s.id, s)
      }
      if (this.summaries.has(id)) return this.summaries.get(id)!
      if (!r.nextCursor)
        throw new Error('Original iCode session is unavailable')
      cursor = text(r.nextCursor)
    }
    throw new Error(
      'iCode inventory limit reached; select the original workspace'
    )
  }
  private async history(rpc: StdioSession, id: string, cwd: string) {
    const r = object(
      await rpc.request('_session/history', { sessionId: id, cwd })
    )
    if (!Array.isArray(r.messages)) throw new Error('iCode history unavailable')
    const messages: Array<Record<string, any>> = this.historyFramed
      ? r.messages.map((entry: unknown) => framedMessage(entry))
      : r.messages
    const items: SessionSnapshot['items'] = messages
      .filter(
        (m: any) =>
          !m.additional_properties?._group?._summary_of_group_ids &&
          !m.additional_properties?._chrys_kind
      )
      .flatMap((m: any, index: number) => {
        if (!Array.isArray(m.contents))
          throw new Error('Invalid iCode native history contents')
        return m.contents.map((part: any, contentIndex: number) => ({
          id: `history-${index}-${contentIndex}`,
          kind:
            part.type === 'reasoning'
              ? 'reasoning'
              : part.type !== 'text' || m.role === 'tool'
                ? 'tool'
                : m.role === 'user'
                  ? 'user'
                  : m.role === 'assistant'
                    ? 'assistant'
                    : 'notice',
          text:
            part.type === 'text' || part.type === 'reasoning'
              ? typeof part.text === 'string'
                ? part.text
                : text(part.text)
              : JSON.stringify(part),
          ...(typeof part.name === 'string' ? { title: part.name } : {})
        }))
      })
    if (
      items.length > 2000 ||
      items.reduce((n, v) => n + v.text.length, 0) > 2_000_000
    )
      throw new Error('iCode history view limit exceeded')
    return items
  }
  private setItems(state: SessionSnapshot, items: SessionSnapshot['items']) {
    state.items = items
    this.textMessageIds.clear()
  }
  async call(c: SessionCommand): Promise<any> {
    if (['native.create', 'native.resume', 'native.send'].includes(c.action)) await assertIcodeMayStart(this.installation.entry)
    if (c.action === 'native.history') c = { ...c, action: 'native.read' }
    if (c.action === 'native.capabilities')
      return { capabilities: chrysSessionCapabilities }
    if (c.action === 'native.read' && this.states.has(c.sessionId!))
      return structuredClone(this.states.get(c.sessionId!))
    await this.connect()
    let rpc = this.rpc!
    const id = c.sessionId!
    if (c.action === 'native.list') {
      const r = object(
        await rpc.request('session/list', {
          cursor: c.cursor,
          cwd: text(c.cwd)
        })
      )
      if (!Array.isArray(r.sessions)) throw new Error('Invalid iCode list')
      const sessions = r.sessions.map(summary)
      for (const s of sessions) this.summaries.set(s.id, s)
      return {
        sessions: sessions.filter(
          (s) =>
            !c.query || s.title?.includes(c.query) || s.id.includes(c.query)
        ),
        ...(r.nextCursor ? { cursor: text(r.nextCursor) } : {})
      }
    }
    if (c.action === 'native.options') {
      const [agents, models] = await Promise.all([
        rpc.request('_profiles/agents/list', {}),
        rpc.request('_profiles/models/list', {})
      ])
      const options: SessionOptions = {
        models: object(models).models.map((v: any) => ({
          id: text(v.id),
          label: text(v.name ?? v.id)
        })),
        roles: object(agents).agents.map((v: any) => ({
          id: text(v.name),
          label: text(v.name)
        })),
        approvals: c.sessionId ? (this.modes.get(c.sessionId) ?? []) : []
      }
      return { options }
    }
    if (c.action === 'native.create' || c.action === 'native.resume') {
      if (c.parameters?.reasoning)
        throw new Error('iCode has no verified per-turn reasoning parameter')
      if (this.states.size >= 100 && !this.states.has(id))
        throw new Error('iCode native view limit reached')
      const original =
          c.action === 'native.resume'
            ? await this.locate(id, c.cwd)
            : undefined,
        cwd = original?.cwd ?? c.cwd!
      if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory())
        throw new Error('Original iCode workspace must exist')
      if (this.states.get(id)?.connection === 'connected')
        return structuredClone(this.states.get(id))
      const savedBefore=original&&this.installation.savedSession?await this.installation.savedSession({sessionId:id,cwd}):undefined
      const restore=savedBefore?await planSessionRestore((method,params)=>rpc.request(method,params),savedBefore.configuration,c.parameters):undefined
      if (original)
        this.states.set(id, {
          session: original,
          connection: 'disconnected',
          items: [],
          requests: []
        })
      let response: unknown
      const mcpServers=this.installation.preparationReader?[{type:'http',name:'teams_fixed_context',url:this.installation.preparationReader.url,headers:[{name:'Authorization',value:`Bearer ${this.installation.preparationReader.token}`}]}]:[]
      try {
        if (original && this.installation.historyView) this.restoring.add(id)
        response = await this.startupRequest(original ? 'acp.session.load' : 'acp.session.new', () =>
          rpc.request(original ? 'session/load' : 'session/new', {
            cwd,
            ...(original ? { sessionId: id } : {}),
            mcpServers
          }, this.sessionTimeoutMs))
        if (restore) {
          if (object(response).sessionId !== undefined && object(response).sessionId !== id) throw new Error('iCode restored a different native session')
          let runtime = object(await rpc.request('_chrys/session_runtime', { sessionId: id }))
          if (runtime.agentProfile !== restore.role) {
            await this.parameters(id, { role: restore.role })
            runtime = object(await rpc.request('_chrys/session_runtime', { sessionId: id }))
          }
          if (runtime.modelProfileId !== restore.model) await this.parameters(id, { model: restore.model })
          if (c.parameters?.approval) await this.parameters(id, { approval: c.parameters.approval })
          assertRestoredSessionRuntime(await rpc.request('_chrys/session_runtime', { sessionId: id }), id, restore)
          if(savedBefore!.configuration.role!==restore.role||savedBefore!.configuration.model!==restore.model){
            if([...this.states].some(([other,state])=>other!==id&&state.connection==='connected'))throw new Error('不能关闭其他会话所属的引擎来准备恢复')
            await rpc.closeAndSave()
            const committed=await this.installation.savedSession!({sessionId:id,cwd})
            if(committed.configuration.role!==restore.role||committed.configuration.model!==restore.model)throw new Error('原生预备引擎未保存恢复计划；尚未允许续聊。')
            await this.connect();rpc=this.rpc!
            response=await rpc.request('session/load',{sessionId:id,cwd,mcpServers},this.sessionTimeoutMs)
            if(object(response).sessionId!==undefined&&object(response).sessionId!==id)throw new Error('iCode restored a different native session')
            const loaded=object(await rpc.request('_chrys/session_runtime',{sessionId:id}))
            if(loaded.agentProfile!==restore.role)await this.parameters(id,{role:restore.role})
            if(object(await rpc.request('_chrys/session_runtime',{sessionId:id})).modelProfileId!==restore.model)await this.parameters(id,{model:restore.model})
            if(c.parameters?.approval)await this.parameters(id,{approval:c.parameters.approval})
            assertRestoredSessionRuntime(await rpc.request('_chrys/session_runtime',{sessionId:id}),id,restore)
          }
          const persisted = await this.installation.savedSession!({ sessionId: id, cwd })
          if (persisted.configuration.role !== restore.role || persisted.configuration.model !== restore.model) throw new Error('iCode 恢复后的持久化角色或模型与运行时不一致，尚未允许续聊。')
        }
      } catch (error) {
        if (original) { this.states.delete(id); this.modes.delete(id) }
        const timeout = nativeRequestTimeout(error)
        if (timeout) {
          rpc.terminate(new Error('iCode native connection was terminated after an unanswered session request'))
          const seconds = timeout.timeoutMs % 1000 === 0 ? String(timeout.timeoutMs / 1000) : (timeout.timeoutMs / 1000).toFixed(1)
          throw new Error(`iCode 会话请求 ${timeout.method} 超过 ${seconds} 秒未得到应答；已终止该引擎，无法确认会话是否已创建，请先核对原请求。`, { cause: error })
        }
        throw error
      } finally { this.restoring.delete(id) }
      const r = object(response),
        nativeId = original?.id ?? text(r.sessionId)
      const state = this.states.get(nativeId) ?? {
        session: { id: nativeId, cwd },
        connection: 'connected' as const,
        items: [],
        requests: []
      }
      state.connection = 'connected'
      if (this.installation.historyView) state.itemsScope = this.installation.historyView
      state.session.status = 'idle'
      if (r.modes)
        this.modes.set(
          nativeId,
          object(r.modes).availableModes.map((v: any) => ({
            id: text(v.id),
            label: text(v.name)
          }))
        )
      this.states.set(nativeId, state)
      this.summaries.set(nativeId, state.session)
      if (original && !this.installation.historyView) this.setItems(state, await this.history(rpc, nativeId, cwd))
      if (c.parameters && !restore) await this.parameters(nativeId, c.parameters)
      return structuredClone(state)
    }
    const original = await this.locate(id, c.cwd)
    if (c.action === 'native.read') {
      return {
        session: original,
        connection: 'connected',
        requests: [],
        items: await this.history(rpc, id, original.cwd)
      }
    }
    if (c.action === 'native.delete') {
      await rpc.request('_session/delete', { sessionId: id, cwd: original.cwd })
      this.states.delete(id)
      this.preparationWaiters.get(id)?.()
      this.summaries.delete(id)
      return { deleted: true }
    }
    const state = this.states.get(id)
    if (!state || state.connection !== 'connected')
      throw new Error('Resume the native iCode session first')
    if (c.action === 'native.cancel') {
      rpc.write({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: id }
      })
      return { accepted: true }
    }
    if (c.action === 'native.changes') {
      const r = object(await rpc.request('_session/diff', { sessionId: id }))
      if (!Array.isArray(r.entries))
        throw new Error('Invalid native diff result')
      return {
        changes: r.entries.map((v: any) => ({
          path: text(v.path),
          diff: `--- ${v.path}\n${text(v.beforeText || '(空)')}\n+++ ${v.path}\n${text(v.afterText || '(空)')}`,
          provenance: 'native',
          ...(v.contested || v.inferred
            ? { warning: '原生差异标记归属争议或推断，请核实。' }
            : {})
        }))
      }
    }
    if (c.action === 'native.respond') {
      const callback = this.callbacks.get(c.requestId!),
        request = state.requests.find((r) => r.id === c.requestId)
      if (!callback || callback.sessionId !== id || !request)
        throw new Error('Native request expired')
      if (callback.method === 'session/request_permission') {
        if (!request.decisions?.some((d) => d.id === c.response?.decision))
          throw new Error('Invalid permission option')
        rpc.reply(callback.id, {
          outcome: { outcome: 'selected', optionId: c.response!.decision }
        })
      } else
        rpc.reply(callback.id, {
          answers: request.questions!.map((q) => ({
            values: c.response?.answers?.[q.id] ?? [],
            note: ''
          })),
          cancelled: c.response?.cancelled ?? false
        })
      this.callbacks.delete(c.requestId!)
      state.requests = state.requests.filter((r) => r.id !== c.requestId)
      return { answered: true }
    }
    if (c.action === 'native.send') {
      if (this.installation.historyView === 'not-read' || this.installation.historyView === 'current-preparation' && !this.installation.preparationHistory) throw new Error('This background connection cannot verify a preparation turn')
      if (state.session.status === 'active')
        throw new Error('iCode is already executing')
      if (c.parameters) await this.parameters(id, c.parameters)
      state.session.status = 'active'
      state.error = undefined
      if (this.installation.historyView === 'current-preparation') this.setItems(state, [])
      state.items.push({
        id: `turn-${++this.sequence}`,
        kind: 'notice',
        text: '原生执行进行中'
      })
      const task = rpc
        .request(
          'session/prompt',
          { sessionId: id, prompt: [{ type: 'text', text: c.message }] },
          3600000
        )
        .then(async () => {
          this.setItems(state, this.installation.historyView === 'current-preparation'
            ? await this.installation.preparationHistory!(id, original.cwd, c.message!)
            : await this.history(rpc, id, original.cwd))
          state.session.status = 'idle'
          state.requests = []
        })
        .catch((error: unknown) => {
          state.session.status = 'error'
          const rejected =
            error instanceof Error &&
            error.message.startsWith('Native request rejected')
          state.error = rejected
            ? 'iCode 拒绝了这次执行（会话可能正在执行一个回合或状态不一致）；请核对原生状态后重试。'
            : '原生执行失败或结果未知；请重新连接核对。'
        })
        .finally(() => {
          this.tasks.delete(task)
          state.requests = []
          this.preparationWaiters.get(id)?.()
          for (const [key, value] of this.callbacks)
            if (value.sessionId === id) this.callbacks.delete(key)
        })
      this.tasks.add(task)
      return { accepted: true }
    }
    throw new Error('Unsupported native iCode operation')
  }
  private async parameters(
    id: string,
    p: NonNullable<SessionCommand['parameters']>
  ) {
    if (p.reasoning)
      throw new Error('iCode has no verified per-turn reasoning parameter')
    if (p.role)
      await this.rpc!.request('_session/switch_agent', {
        sessionId: id,
        agentProfile: p.role
      })
    if (p.model)
      await this.rpc!.request('session/set_model', {
        sessionId: id,
        modelId: p.model
      })
    if (p.approval)
      await this.rpc!.request('session/set_mode', {
        sessionId: id,
        modeId: p.approval
      })
  }
  async dispose() {
    this.disposed=true
    for (const wake of this.preparationWaiters.values()) wake()
    await this.rpc?.close()
    await Promise.allSettled(this.tasks)
    this.states.clear()
    this.modes.clear()
    this.callbacks.clear()
    this.restoring.clear()
    this.summaries.clear()
    this.textMessageIds.clear()
  }
}
