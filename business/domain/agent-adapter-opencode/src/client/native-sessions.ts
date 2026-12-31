// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeChild } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer } from 'node:net'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { stat } from 'node:fs/promises'
import { openCodeProcessEnvironment, terminateOpenCodeProcess } from './launch.js'
import { OPENCODE_SESSION_MAX_BYTES } from './session-snapshot.js'
import { capabilities, object, text, type SessionCommand, type SessionSnapshot, type NativeSession, type SessionItem, type SessionOptions, type SessionRequest } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
export const openCodeSessionCapabilities = capabilities(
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
    'delete',
    'options'
  ],
  {
    listScope: 'installation',
    parameters: {
      create: ['model', 'role', 'reasoning'],
      send: ['model', 'role', 'reasoning']
    }
  },
  {
    changes:
      'OpenCode v2 没有已核实的通用会话文件差异查询；不通过 Git 状态推测会话归属。'
  },
  '删除 OpenCode 原生会话及消息记录；不删除工作文件或配置。'
)
const summary = (raw: unknown): NativeSession => {
  const v = object(raw)
  if (v.title !== undefined && typeof v.title !== 'string') throw new Error('Invalid native session title')
  return {
    id: text(v.id),
    cwd: text(object(v.location).directory),
    ...(v.title === undefined ? {} : { title: v.title }),
    updatedAt: new Date(Number(object(v.time).updated)).toISOString()
  }
}
export function openCodeItems(raw: unknown): SessionItem[] {
  const v = object(raw),
    id = text(v.id)
  if (v.type === 'assistant') {
    if (!Array.isArray(v.content))
      throw new Error('Invalid native assistant message')
    return v.content.map((p: any, index: number) =>
      p.type === 'text' || p.type === 'reasoning'
        ? {
            id: `${id}:${index}`,
            kind: p.type === 'text' ? 'assistant' : 'reasoning',
            text: String(p.text)
          }
        : p.type === 'tool'
          ? {
              id: `${id}:${index}`,
              kind: 'tool',
              title: text(p.name),
              status: text(object(p.state).status),
              text:
                p.state.status === 'error'
                  ? '原生工具执行失败'
                  : (p.state.content ?? [])
                      .filter((c: any) => c.type === 'text')
                      .map((c: any) => String(c.text))
                      .join('\n')
            }
          : {
              id: `${id}:${index}`,
              kind: 'notice',
              text: '该原生消息类型尚未呈现'
            }
    )
  }
  return [
    {
      id,
      kind: v.type === 'user' ? 'user' : 'notice',
      text: typeof v.text === 'string' ? v.text : '原生 ' + v.type
    }
  ]
}
const isRequestTimeoutError = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')

export class OpenCodeNativeSessions {
  private child?: ChildProcessWithoutNullStreams
  private closed?: Promise<void | Error>
  private starting?: Promise<void>
  private url?: string
  private authorization = ''
  private stopped = false
  private states = new Map<string, SessionSnapshot>()
  private sending = new Set<string>()
  constructor(
    private readonly entry: string,
    private readonly version: string,
    private readonly args: string[] = [],
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly requestTimeoutMs = 30_000,
    private onInitialStartFailure?: (service: OpenCodeNativeSessions) => void
  ) {}
  private async start() {
    if (this.stopped) throw new Error('OpenCode adapter is unloaded')
    if (this.starting) return await this.starting
    if (this.url) return
    this.starting = (async () => {
      if (this.child) await this.closeProcess()
      const reservation = createServer()
      reservation.listen(0, '127.0.0.1')
      await once(reservation, 'listening')
      const port = (reservation.address() as { port: number }).port
      await new Promise<void>((resolve, reject) =>
        reservation.close((error) => (error ? reject(error) : resolve()))
      )
      const password = randomBytes(32).toString('hex')
      this.authorization =
        'Basic ' + Buffer.from('opencode:' + password).toString('base64')
      const execution = await openCodeProcessEnvironment(this.environment)
      let child: ChildProcessWithoutNullStreams
      try {
        if (this.stopped) throw new Error('OpenCode adapter is unloaded')
        child = spawn(this.entry, [...this.args, 'serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(port)], {
          cwd: homedir(),
          env: { ...execution.env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: undefined },
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
      } catch (error) {
        await execution.dispose?.()
        throw error
      }
      this.child = child
      observeChild(child, () => this.stopped)
      this.closed = new Promise<void>(resolve => child.once('close', () => resolve()))
        .then(() => execution.dispose?.())
        .catch((error: Error) => error)
      let announcedUrl: string | undefined, startupOutput = '', invalidAnnouncement = false
      child.stdout.setEncoding('utf8')
      const announce = (chunk: string) => {
        startupOutput += chunk
        if (startupOutput.length > 16_384) { invalidAnnouncement = true; return }
        const lines = startupOutput.split(/\r?\n/)
        startupOutput = lines.pop()!
        for (const line of lines) if (line.startsWith('{')) {
          try {
            const value = object(JSON.parse(line))
            if (typeof value.url !== 'string' || announcedUrl) invalidAnnouncement = true
            else announcedUrl = value.url
          } catch { invalidAnnouncement = true }
        }
      }
      child.stdout.on('data', announce)
      let startupStderr = ''
      const readStartupError = (chunk: string) => {
        if (startupStderr.length < 4096) startupStderr += chunk.slice(0, 4096 - startupStderr.length)
      }
      child.stderr.setEncoding('utf8').on('data', readStartupError)
      let exited = false, startupError: NodeJS.ErrnoException | undefined
      child.once('error', error => {
        startupError = error
        exited = true
      })
      child.once('close', () => {
        exited = true
        this.url = undefined
        for (const state of this.states.values()) {
          state.connection = 'disconnected'
          state.error = 'OpenCode 连接中断；执行结果须重新核对。'
        }
      })
      const url = `http://127.0.0.1:${port}`
      for (let attempt = 0; attempt < 100; attempt++) {
        if (exited) {
          const reason = /EADDRINUSE|address already in use/i.test(startupStderr) ? 'address-in-use'
            : /unknown (?:option|argument)|unrecognized option/i.test(startupStderr) ? 'unsupported-option'
            : /EACCES|EPERM|permission denied/i.test(startupStderr) ? 'permission-denied'
            : /configuration (?:error|invalid)|invalid config/i.test(startupStderr) ? 'invalid-config'
            : 'process-exited'
          const exit = startupError?.code ?? child.exitCode ?? child.signalCode ?? 'process error'
          throw new Error(`OpenCode native server failed to start (${exit}) [CLI ${this.version}, ${reason}]`)
        }
        if (invalidAnnouncement || announcedUrl !== undefined && announcedUrl !== url)
          throw new Error('OpenCode startup endpoint identity is not verified')
        if (!announcedUrl) { await new Promise(resolve => setTimeout(resolve, 100)); continue }
        let response: Response | undefined
        try {
          response = await fetch(url + '/api/info', {
            headers: { authorization: this.authorization },
            signal: AbortSignal.timeout(1000)
          })
        } catch (error) {
          if ((error as any).cause?.code !== 'ECONNREFUSED') throw error
        }
        if (response) {
          if (!response.ok)
            throw new Error(`OpenCode server info rejected (${response.status})`)
          const info = object(await response.json())
          if (exited || info.version !== this.version || !Number.isSafeInteger(info.pid) || info.pid <= 0
            || !Array.isArray(info.urls) || !info.urls.includes(url))
            throw new Error('OpenCode server identity is not verified')
          child.stdout.off('data', announce)
          child.stdout.resume()
          child.stderr.off('data', readStartupError)
          child.stderr.resume()
          this.onInitialStartFailure = undefined
          this.url = url
          return
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error('OpenCode server startup deadline exceeded')
    })().catch(async error => {
      await this.closeProcess()
      if (!this.stopped && this.onInitialStartFailure) {
        this.stopped = true
        this.onInitialStartFailure(this)
      }
      throw error
    }).finally(() => {
      this.starting = undefined
    })
    await this.starting
  }
  private async request(
    path: string,
    method = 'GET',
    body?: unknown,
    timeoutMs = this.requestTimeoutMs,
    maxResponseBytes = 4_000_000
  ): Promise<any> {
    if (!this.url)
      throw new Error(
        'OpenCode native connection is unavailable; reconnect explicitly'
      )
    if (
      !Number.isSafeInteger(maxResponseBytes) ||
      maxResponseBytes < 1 ||
      maxResponseBytes > OPENCODE_SESSION_MAX_BYTES
    ) {
      throw new Error(
        `capacity-exceeded: OpenCode native response limit must be within 1..${OPENCODE_SESSION_MAX_BYTES}`
      )
    }
    let serializedBody: string | undefined
    if (body !== undefined) {
      serializedBody = JSON.stringify(body)
      if (Buffer.byteLength(serializedBody, 'utf8') > OPENCODE_SESSION_MAX_BYTES) {
        throw new Error(
          `capacity-exceeded: OpenCode native request exceeds ${OPENCODE_SESSION_MAX_BYTES} byte limit`
        )
      }
    }
    const response = await fetch(this.url + path, {
      method,
      headers: {
        authorization: this.authorization,
        ...(serializedBody !== undefined ? { 'content-type': 'application/json' } : {})
      },
      ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      signal: AbortSignal.timeout(timeoutMs)
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(new Error(`OpenCode native request rejected (${response.status})`), { status: response.status })
    }
    if (response.status === 204) return undefined
    const contentLengthHeader = response.headers.get('content-length')
    if (contentLengthHeader !== null) {
      const length = Number(contentLengthHeader)
      if (Number.isFinite(length) && length > maxResponseBytes) {
        await response.body?.cancel()
        throw new Error('capacity-exceeded: OpenCode native response exceeds limit')
      }
    }
    if (!response.body) return undefined
    const reader = response.body.getReader()
    let size = 0
    const chunks: Uint8Array[] = []
    try {
      for (;;) {
        const r = await reader.read()
        if (r.done) break
        size += r.value.byteLength
        if (size > maxResponseBytes)
          throw new Error('capacity-exceeded: OpenCode native response exceeds limit')
        chunks.push(r.value)
      }
      if (size === 0 && method === 'DELETE') return undefined
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
    } finally {
      await reader.cancel()
    }
  }
  async httpJson(
    path: string,
    options?: { method?: string; body?: unknown; timeoutMs?: number; maxResponseBytes?: number }
  ): Promise<any> {
    await this.start()
    return await this.request(
      path,
      options?.method ?? 'GET',
      options?.body,
      options?.timeoutMs ?? this.requestTimeoutMs,
      options?.maxResponseBytes ?? 4_000_000
    )
  }
  private model(value: string) {
    const i = value.indexOf('/')
    if (i < 1) throw new Error('OpenCode model must include native provider')
    return { providerID: value.slice(0, i), id: value.slice(i + 1) }
  }
  async call(c: SessionCommand): Promise<any> {
    if (c.action === 'native.history') c = { ...c, action: 'native.read' }
    if (c.action === 'native.capabilities')
      return { capabilities: openCodeSessionCapabilities }
    if (c.action === 'native.cancel' && !this.url) throw new Error('原生会话未连接，无法取消')
    await this.start()
    const id = c.sessionId!,
      path = '/api/session/' + encodeURIComponent(id)
    if (c.action === 'native.list') {
      const q = new URLSearchParams({ limit: '40' })
      if (c.cursor) q.set('cursor', c.cursor)
      else {
        q.set('order', 'desc')
        if (c.query) q.set('search', c.query)
      }
      const r = object(await this.request('/api/session?' + q))
      if (!Array.isArray(r.data))
        throw new Error('Invalid native OpenCode inventory')
      return {
        sessions: r.data.map(summary),
        ...(r.cursor?.next ? { cursor: text(r.cursor.next) } : {})
      }
    }
    if (c.action === 'native.options') {
      const [model, agent] = await Promise.all([
        this.request('/api/model'),
        this.request('/api/agent')
      ])
      const options: SessionOptions = {
        models: object(model)
          .data.filter((v: any) => v.enabled)
          .map((v: any) => ({
            id: `${text(v.providerID)}/${text(v.modelID)}`,
            label: text(v.name),
            reasoning: v.variants?.map((p: any) => text(p.id))
          })),
        roles: object(agent)
          .data.filter((v: any) => !v.hidden && v.mode !== 'subagent')
          .map((v: any) => ({ id: text(v.id), label: text(v.name) })),
        approvals: []
      }
      return { options }
    }
    if (c.action === 'native.create') {
      if (this.states.size >= 100)
        throw new Error('OpenCode native view limit reached')
      if (!isAbsolute(c.cwd!) || !(await stat(c.cwd!)).isDirectory())
        throw new Error('OpenCode workspace must exist')
      if (c.parameters?.approval)
        throw new Error(
          'OpenCode permission rules have no equivalent approval mode selector'
        )
      const r = object(
        await this.request('/api/session', 'POST', {
          location: { directory: c.cwd },
          ...(c.parameters?.model
            ? {
                model: {
                  ...this.model(c.parameters.model),
                  ...(c.parameters.reasoning
                    ? { variant: c.parameters.reasoning }
                    : {})
                }
              }
            : {}),
          ...(c.parameters?.role ? { agent: c.parameters.role } : {})
        })
      )
      return await this.call({
        action: 'native.read',
        sessionId: text(r.data.id)
      })
    }
    if (c.action === 'native.read' || c.action === 'native.resume') {
      if (this.states.size >= 100 && !this.states.has(id))
        throw new Error('OpenCode native view limit reached')
      const [metadata, messages, active, permissions, questions] =
        await Promise.all([
          this.request(path),
          this.request(
            path +
              '/message?' +
              new URLSearchParams({
                limit: '100',
                ...(c.cursor ? { cursor: c.cursor } : { order: 'desc' })
              })
          ),
          this.request('/api/session/active'),
          this.request(path + '/permission'),
          this.request(path + '/form')
        ])
      const session = summary(object(metadata).data)
      session.status =
        Object.hasOwn(object(object(active).data), id) || this.sending.has(id)
          ? 'active'
          : 'idle'
      const history = object(messages)
      if (!Array.isArray(history.data))
        throw new Error('Invalid OpenCode native history')
      const pending: SessionRequest[] = [
        ...object(permissions).data.map((p: any) => ({
          id: text(p.id),
          kind: 'approval',
          title: text(p.permission),
          decisions: [
            { id: 'once', label: '允许本次' },
            { id: 'always', label: '保存允许规则' },
            { id: 'reject', label: '拒绝' }
          ]
        })),
        ...object(questions).data.map((q: any) => ({
          id: text(q.id),
          kind: 'input',
          title: text(q.title),
          questions: q.fields.map((p: any) => {
            if (!['string', 'multiselect'].includes(p.type) || p.when?.length || p.hidden)
              throw new Error('OpenCode form field is not supported by this input view')
            return {
              id: text(p.key), title: p.title ?? p.key, multiple: p.type === 'multiselect',
              ...(p.options ? { options: p.options.map((v: any) => text(v.value)) } : {})
            }
          })
        }))
      ]
      const items = history.data.toReversed().flatMap(openCodeItems),
        previous = this.states.get(id),
        state: SessionSnapshot = {
          session,
          connection: 'connected',
          requests: pending,
          items: previous
            ? [
                ...new Map(
                  (c.cursor
                    ? [...items, ...previous.items]
                    : [...previous.items, ...items]
                  ).map((v) => [v.id, v])
                ).values()
              ]
            : items,
          ...(!c.cursor && previous
            ? previous.cursor
              ? { cursor: previous.cursor }
              : {}
            : history.cursor?.next
              ? { cursor: text(history.cursor.next) }
              : {})
        }
      if (
        state.items.length > 2000 ||
        state.items.reduce((n, v) => n + v.text.length, 0) > 2_000_000
      )
        throw new Error('OpenCode native history view limit exceeded')
      if (this.states.size >= 100 && !this.states.has(id))
        throw new Error('OpenCode native view limit reached')
      this.states.set(id, state)
      return structuredClone(state)
    }
    if (c.action === 'native.rename') {
      await this.request(path, 'PATCH', { title: c.name })
      return { renamed: true }
    }
    if (c.action === 'native.delete') {
      await this.request(path, 'DELETE')
      this.states.delete(id)
      return { deleted: true }
    }
    const state = this.states.get(id)
    if (!state || state.connection !== 'connected')
      throw new Error('Open the original OpenCode session first')
    if (c.action === 'native.cancel') {
      await this.request(path + '/interrupt', 'POST', {})
      return { accepted: true }
    }
    if (c.action === 'native.respond') {
      const request = state.requests.find((v) => v.id === c.requestId)
      if (!request) throw new Error('Native request expired')
      const target =
        path +
        (request.kind === 'approval' ? '/permission/' : '/form/') +
        encodeURIComponent(c.requestId!)
      if (request.kind === 'approval') {
        if (!request.decisions?.some((v) => v.id === c.response?.decision))
          throw new Error('Invalid native permission decision')
        await this.request(target + '/reply', 'POST', {
          reply: c.response!.decision
        })
      } else {
        if (c.response?.cancelled)
          await this.request(target, 'DELETE')
        else
          await this.request(target + '/reply', 'POST', {
            answer: Object.fromEntries(request.questions!.map(q => {
              const values = c.response?.answers?.[q.id]
              return [q.id, q.multiple ? values : values?.[0]]
            }).filter(([, value]) => value !== undefined))
          })
      }
      state.requests = state.requests.filter((v) => v.id !== c.requestId)
      return { answered: true }
    }
    if (c.action === 'native.send') {
      if (state.session.status === 'active' || this.sending.has(id))
        throw new Error('Wait for the native OpenCode execution')
      if (c.parameters?.approval)
        throw new Error('OpenCode uses native permission rules')
      if (!c.parameters?.model && c.parameters?.reasoning)
        throw new Error('Select a native model before a variant')
      const modelPayload = c.parameters?.model
        ? {
            ...this.model(c.parameters.model),
            ...(c.parameters.reasoning
              ? { variant: c.parameters.reasoning }
              : {})
          }
        : undefined
      this.sending.add(id)
      state.session.status = 'active'
      let promptDispatched = false
      try {
        if (c.parameters?.role) {
          await this.request(path + '/agent', 'POST', {
            agent: c.parameters.role
          })
        }
        if (modelPayload) {
          await this.request(path + '/model', 'POST', {
            model: modelPayload
          })
        }
        promptDispatched = true
        await this.request(path + '/prompt', 'POST', {
          text: c.message
        })
        return { accepted: true }
      } catch (error) {
        if (!promptDispatched) {
          state.session.status = 'idle'
        } else if (isRequestTimeoutError(error)) {
          state.session.status = 'error'
          state.error = 'OpenCode 发送超时，结果未知；已尝试中断，请重新核对会话状态。'
          try {
            await this.request(
              path + '/interrupt',
              'POST',
              {},
              Math.min(Math.max(this.requestTimeoutMs, 1000), 5000)
            )
          } catch (interruptError) {
            const detail =
              interruptError instanceof Error
                ? interruptError.message
                : String(interruptError)
            state.error = `OpenCode 发送超时且中断失败（${detail}）；请重新核对会话状态。`
          }
        } else {
          state.session.status = 'error'
          state.error = 'OpenCode 发送失败；请检查模型配置或重新核对会话状态。'
        }
        throw error
      } finally {
        this.sending.delete(id)
      }
    }
    throw new Error('Unsupported native OpenCode operation')
  }
  private async closeProcess() {
    const child = this.child
    if (child && this.closed) {
      if (process.platform === 'win32') await terminateOpenCodeProcess(child, this.environment)
      else child.kill()
      const timer = process.platform === 'win32' ? undefined : setTimeout(() => child.kill('SIGKILL'), 2000)
      try {
        const cleanupError = await this.closed
        if (cleanupError) throw cleanupError
      } finally {
        if (timer) clearTimeout(timer)
        this.child = undefined
        this.url = undefined
        this.authorization = ''
      }
    }
  }
  hasActiveSessions() {
    return this.sending.size > 0 || [...this.states.values()].some(state => state.session.status === 'active' || state.requests.length > 0)
  }
  async dispose() {
    this.stopped = true
    await this.closeProcess()
    this.states.clear()
    this.sending.clear()
  }
}
