// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readdir, lstat, readFile, stat } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { StdioSession, nativeRequestTimeout } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { capabilities, object, text, type SessionCommand, type SessionSnapshot, type SessionItem, type SessionOptions, type NativeSession } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

export const piSessionCapabilities = capabilities(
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
    'rename',
    'options'
  ],
  {
    listScope: 'installation',
    parameters: {
      create: ['model', 'reasoning'],
      send: ['model', 'reasoning']
    }
  },
  {
    delete: 'Pi RPC 没有原生删除操作。请使用工具管理会话文件。',
    changes: 'Pi RPC 没有可信文件差异查询；工具输出不用于推断文件归属。'
  }
)
const content = (v: any): string =>
  typeof v === 'string'
    ? v
    : Array.isArray(v)
      ? v
          .filter((p) => p.type === 'text')
          .map((p) => String(p.text))
          .join('\n')
      : ''
const message = (v: any, index: number): SessionItem => ({
  id: String(index),
  kind:
    v.role === 'user'
      ? 'user'
      : v.role === 'assistant'
        ? 'assistant'
        : v.role === 'toolResult'
          ? 'tool'
          : 'notice',
  text: content(v.content),
  ...(v.toolName ? { title: String(v.toolName) } : {}),
  ...(v.isError ? { status: 'error' } : {})
})
export class PiNativeSessions {
  private entries = new Map<string, { session: NativeSession; file: string }>()
  private connections = new Map<
    string,
    {
      rpc: StdioSession
      state: SessionSnapshot
      requestMethods: Map<string, string>
    }
  >()
  private creating?: Promise<{
    rpc: StdioSession
    state: SessionSnapshot
    requestMethods: Map<string, string>
  }>
  private resuming = new Map<
    string,
    Promise<{
      rpc: StdioSession
      state: SessionSnapshot
      requestMethods: Map<string, string>
    }>
  >()
  private sending = new Set<string>()
  private stopped = false
  constructor(
    private readonly invocation: { command: string; args: string[]; environment?: NodeJS.ProcessEnv },
    private readonly root: string,
    private readonly promptTimeoutMs = 30_000
  ) {}
  private async inventory() {
    const directory = join(this.root, 'sessions')
    let folders: string[]
    try {
      folders = await readdir(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    if (folders.length > 2000)
      throw new Error('Pi session inventory exceeds directory limit')
    const results: Array<{ session: NativeSession; file: string }> = []
    for (const folder of folders) {
      const dir = join(directory, folder),
        info = await lstat(dir)
      if (info.isSymbolicLink())
        throw new Error(
          'Pi session directory links require explicit resolution'
        )
      if (!info.isDirectory()) continue
      const files = await readdir(dir)
      for (const name of files.filter((v) => v.endsWith('.jsonl'))) {
        if (results.length >= 2000)
          throw new Error('Pi native inventory exceeds session limit')
        const file = join(dir, name),
          details = await lstat(file)
        if (
          details.isSymbolicLink() ||
          !details.isFile() ||
          details.size > 4_000_000
        )
          throw new Error(
            'Pi native session is linked, invalid or exceeds size limit'
          )
        const records = (await readFile(file, 'utf8'))
          .split(/\r?\n/)
          .filter(Boolean)
          .map((v) => object(JSON.parse(v)))
        const header = records[0]
        if (header?.type !== 'session' || header.version !== 3)
          throw new Error('Pi session format is not verified')
        const latest = records.filter((v) => v.type === 'session_info').at(-1)
        const session: NativeSession = {
          id: text(header.id),
          cwd: text(header.cwd),
          updatedAt: details.mtime.toISOString(),
          ...(latest?.name ? { title: text(latest.name) } : {})
        }
        if (results.some((v) => v.session.id === session.id))
          throw new Error('Duplicate native Pi session identity')
        results.push({ session, file })
      }
    }
    this.entries = new Map(results.map((v) => [v.session.id, v]))
    return results.sort((a, b) =>
      b.session.updatedAt!.localeCompare(a.session.updatedAt!)
    )
  }
  private async open(cwd: string, file?: string, replacingSessionId?: string) {
    if (this.stopped) throw new Error('Pi adapter is unloaded')
    if (
      this.connections.size >= 16 &&
      (!replacingSessionId || !this.connections.has(replacingSessionId))
    )
      throw new Error(
        'Pi connection limit reached; unload adapter to release owned processes'
      )
    if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory())
      throw new Error('Original Pi directory must exist')
    const state: SessionSnapshot = {
        session: { id: '', cwd, status: 'idle' },
        connection: 'connected',
        items: [],
        requests: []
      },
      requestMethods = new Map<string, string>()
    const rpc = new StdioSession(
      'pi',
      (method, v) => {
        if (
          method === 'message_update' &&
          v.assistantMessageEvent?.type === 'text_delta'
        ) {
          let last = state.items.at(-1)
          if (last?.kind !== 'assistant') {
            last = {
              id: `live-${state.items.length}`,
              kind: 'assistant',
              text: ''
            }
            state.items.push(last)
          }
          last.text += text(v.assistantMessageEvent.delta)
        }
        if (method === 'message_start' && v.message?.role === 'user')
          state.items.push(message(v.message, state.items.length))
        if (method === 'message_end' && v.message?.role === 'assistant') {
          const last = state.items.at(-1),
            item = message(v.message, state.items.length)
          if (last?.kind === 'assistant') last.text = item.text
          else state.items.push(item)
          if (v.message.stopReason === 'error') {
            state.error = 'Pi 原生执行失败，请检查模型和认证。'
            state.session.status = 'error'
          }
        }
        if (method === 'tool_execution_start')
          state.items.push({
            id: text(v.toolCallId),
            kind: 'tool',
            title: text(v.toolName),
            text: '',
            status: 'running'
          })
        if (
          method === 'tool_execution_update' ||
          method === 'tool_execution_end'
        ) {
          const item = state.items.find((p) => p.id === v.toolCallId)
          if (!item) throw new Error('Unknown Pi tool event')
          item.text = content((v.result ?? v.partialResult)?.content)
          if (method === 'tool_execution_end')
            item.status = v.isError ? 'error' : 'completed'
        }
        if (method === 'agent_settled') {
          if (state.session.status !== 'error') state.session.status = 'idle'
          state.requests = []
          requestMethods.clear()
        }
        if (method === 'extension_ui_request') {
          if (['select', 'confirm', 'input', 'editor'].includes(v.method)) {
            if (state.requests.length >= 32)
              throw new Error('Pi input request limit reached')
            requestMethods.set(text(v.id), text(v.method))
            state.requests.push({
              id: text(v.id),
              kind: 'input',
              title: v.title ?? v.message ?? 'Pi 请求输入',
              questions: [
                {
                  id: 'value',
                  title: v.message ?? v.title ?? '输入',
                  ...(v.method === 'confirm'
                    ? { options: ['true', 'false'] }
                    : v.options
                      ? { options: v.options }
                      : {})
                }
              ]
            })
          } else if (v.method === 'notify')
            state.items.push({
              id: `notice-${state.items.length}`,
              kind: 'notice',
              text: text(v.message)
            })
        }
        if (
          state.items.length > 2000 ||
          state.items.reduce((n, v) => n + v.text.length, 0) > 2_000_000
        )
          throw new Error('Pi live view exceeds limit')
      },
      (error) => {
        state.connection = 'disconnected'
        state.error = error.message
        state.requests = []
        requestMethods.clear()
      }
    )
    rpc.start(
      this.invocation.command,
      [
        ...this.invocation.args,
        '--mode',
        'rpc',
        ...(file ? ['--session', file] : [])
      ],
      cwd,
      { ...this.invocation.environment, PI_CODING_AGENT_DIR: this.root },
      this.invocation.environment ? 'replace' : 'inherit'
    )
    try {
      const native = object(await rpc.request('get_state', {}))
      state.session.id = text(native.sessionId)
      if (file && this.entries.get(state.session.id)?.file !== file)
        throw new Error('Pi resumed a different session')
      if (native.sessionName) state.session.title = text(native.sessionName)
      state.session.status = native.isStreaming ? 'active' : 'idle'
      const messages = object(await rpc.request('get_messages', {}))
      if (!Array.isArray(messages.messages))
        throw new Error('Invalid Pi history')
      state.items = messages.messages.map(message)
      if (this.stopped) throw new Error('Pi adapter is unloaded')
      const connection = { rpc, state, requestMethods }
      const previous = this.connections.get(state.session.id)
      this.connections.set(state.session.id, connection)
      if (previous && previous.rpc !== rpc) {
        await previous.rpc.close()
      }
      return connection
    } catch (error) {
      await rpc.close()
      throw error
    }
  }
  async call(c: SessionCommand): Promise<any> {
    if (c.action === 'native.history') c = { ...c, action: 'native.read' }
    if (this.connections.size >= 16 && c.action === 'native.create')
      throw new Error(
        'Pi connection limit reached; unload adapter to release owned processes'
      )
    if (c.action === 'native.capabilities')
      return { capabilities: piSessionCapabilities }
    if (c.action === 'native.list') {
      const all = (await this.inventory())
          .map((v) => v.session)
          .filter(
            (v) =>
              !c.query || v.title?.includes(c.query) || v.id.includes(c.query)
          ),
        offset = c.cursor ? Number(c.cursor) : 0
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new Error('Invalid Pi native cursor')
      return {
        sessions: all.slice(offset, offset + 40),
        ...(all.length > offset + 40 ? { cursor: String(offset + 40) } : {})
      }
    }
    if (c.action === 'native.options') {
      const state: SessionSnapshot = {
        session: { id: '', cwd: homedir() },
        connection: 'connected',
        items: [],
        requests: []
      }
      const rpc = new StdioSession(
        'pi',
        () => {},
        (error) => {
          state.error = error.message
        }
      )
      rpc.start(
        this.invocation.command,
        [...this.invocation.args, '--mode', 'rpc', '--no-session'],
        homedir(),
        { ...this.invocation.environment, PI_CODING_AGENT_DIR: this.root },
        this.invocation.environment ? 'replace' : 'inherit'
      )
      try {
        const models = object(await rpc.request('get_available_models', {}))
        const options: SessionOptions = {
          models: models.models.map((v: any) => ({
            id: `${text(v.provider)}/${text(v.id)}`,
            label: `${v.provider} / ${v.name ?? v.id}`,
            reasoning: v.reasoning
              ? [
                  'off',
                  'minimal',
                  'low',
                  'medium',
                  'high',
                  'xhigh',
                  'max'
                ].filter(
                  (level) =>
                    v.thinkingLevelMap?.[level] !== null &&
                    (!['xhigh', 'max'].includes(level) ||
                      v.thinkingLevelMap?.[level] !== undefined)
                )
              : ['off']
          })),
          roles: [],
          approvals: []
        }
        return { options }
      } finally {
        await rpc.close()
      }
    }
    if (c.action === 'native.create') {
      if (c.parameters?.role || c.parameters?.approval)
        throw new Error('Pi RPC has no equivalent role or approval selector')
      if (this.creating)
        throw new Error('Pi session creation is already pending')
      this.creating = this.open(c.cwd!)
      let value: Awaited<ReturnType<PiNativeSessions['open']>> | undefined
      try {
        value = await this.creating
        if (c.parameters) await this.parameters(value.rpc, c.parameters)
        return structuredClone(value.state)
      } catch (error) {
        if (value) {
          await value.rpc.close()
          this.connections.delete(value.state.session.id)
        }
        throw error
      } finally {
        this.creating = undefined
      }
    }
    const sessionId = c.sessionId!
    let connection = this.connections.get(sessionId)
    if (c.action === 'native.read' && connection)
      return structuredClone(connection.state)
    if (c.action === 'native.resume' || c.action === 'native.read') {
      if (connection?.state.connection === 'connected')
        return structuredClone(connection.state)
      let pending = this.resuming.get(sessionId)
      if (!pending) {
        pending = (async () => {
          await this.inventory()
          const entry = this.entries.get(sessionId)
          if (!entry) throw new Error('Original Pi session is unavailable')
          return await this.open(entry.session.cwd, entry.file, sessionId)
        })()
        this.resuming.set(sessionId, pending)
        try {
          connection = await pending
        } finally {
          if (this.resuming.get(sessionId) === pending) {
            this.resuming.delete(sessionId)
          }
        }
      } else {
        connection = await pending
      }
      return structuredClone(connection.state)
    }
    if (!connection || connection.state.connection !== 'connected')
      throw new Error('Resume the Pi native session before continuing')
    const { rpc, state } = connection
    if (c.action === 'native.cancel') {
      await rpc.request('abort', {})
      return { accepted: true }
    }
    if (c.action === 'native.rename') {
      await rpc.request('set_session_name', { name: c.name })
      state.session.title = c.name
      return { renamed: true }
    }
    if (c.action === 'native.respond') {
      const request = state.requests.find((v) => v.id === c.requestId)
      if (!request) throw new Error('Pi input request expired')
      const value = c.response?.answers?.value?.[0]
      rpc.write({
        type: 'extension_ui_response',
        id: c.requestId,
        ...(c.response?.cancelled
          ? { cancelled: true }
          : connection.requestMethods.get(c.requestId!) === 'confirm'
            ? { confirmed: value === 'true' }
            : { value })
      })
      connection.requestMethods.delete(c.requestId!)
      state.requests = state.requests.filter((v) => v.id !== c.requestId)
      return { answered: true }
    }
    if (c.action === 'native.send') {
      if (state.session.status === 'active' || this.sending.has(sessionId))
        throw new Error('Wait for Pi to settle before sending')
      this.sending.add(sessionId)
      state.session.status = 'active'
      let promptDispatched = false
      try {
        if (c.parameters) await this.parameters(rpc, c.parameters)
        promptDispatched = true
        await rpc.request('prompt', { message: c.message }, this.promptTimeoutMs)
        return { accepted: true }
      } catch (error) {
        if (!promptDispatched) {
          state.session.status = 'idle'
        } else {
          state.session.status = 'error'
          state.error = 'Pi 发送结果未知或被拒绝，请重新连接核对。'
          if (nativeRequestTimeout(error)) {
            const timeoutError =
              error instanceof Error ? error : new Error(String(error))
            try {
              await rpc.request(
                'abort',
                {},
                Math.min(Math.max(this.promptTimeoutMs, 100), 1_000)
              )
            } catch (abortError) {
              state.error = `Pi 发送超时且中断失败（${abortError instanceof Error ? abortError.message : String(abortError)}）；请重新连接核对。`
            }
            rpc.terminate(timeoutError)
          }
        }
        throw error
      } finally {
        this.sending.delete(sessionId)
      }
    }
    throw new Error('Pi has no requested native capability')
  }
  private async parameters(
    rpc: StdioSession,
    p: NonNullable<SessionCommand['parameters']>
  ) {
    if (p.role || p.approval)
      throw new Error('Pi RPC has no equivalent role or approval selector')
    if (p.model) {
      const index = p.model.indexOf('/')
      if (index < 1) throw new Error('Pi model must include provider')
      await rpc.request('set_model', {
        provider: p.model.slice(0, index),
        modelId: p.model.slice(index + 1)
      })
    }
    if (p.reasoning) {
      const r = object(await rpc.request('get_available_thinking_levels', {}))
      if (!r.levels.includes(p.reasoning))
        throw new Error('Pi model does not support requested reasoning')
      await rpc.request('set_thinking_level', { level: p.reasoning })
    }
  }
  hasSession(id: string, connected = false) {
    const value = this.connections.get(id)
    return !!value && (!connected || value.state.connection === 'connected')
  }
  hasActiveSessions() {
    return Boolean(this.creating) || this.resuming.size > 0 || this.sending.size > 0 || [...this.connections.values()].some(({ state }) => state.session.status === 'active' || state.requests.length > 0)
  }
  async dispose() {
    this.stopped = true
    await Promise.allSettled([
      ...(this.creating ? [this.creating] : []),
      ...this.resuming.values()
    ])
    await Promise.all([...this.connections.values()].map((v) => v.rpc.close()))
    this.connections.clear()
    this.entries.clear()
    this.resuming.clear()
    this.sending.clear()
  }
}
