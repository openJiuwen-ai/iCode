// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { AcpModeId } from '../contract.js'
import { ACP_REQUEST_TIMEOUT_MS } from './limits.js'

export type { AcpModeId } from '../contract.js'

export interface AcpMode { id: string; name: string; description?: string }
export interface AcpModel { modelId: string; name: string; description?: string }
export interface AcpSessionState {
  sessionId: string
  modes?: { availableModes: AcpMode[]; currentModeId: string }
  models?: { availableModels: AcpModel[]; currentModelId: string }
}
export interface AcpTokenUsage { inputTokens?: number; outputTokens?: number; totalTokens?: number }
export interface AcpChrysMeta extends AcpTokenUsage { turnId?: string; turnNumber?: number; sessionUsage?: AcpTokenUsage; segmentId?: string; channel?: string }
export interface AcpExtensionSurface { apiVersion: number; methods: string[]; notifications: string[] }
export interface AcpPromptResult {
  stopReason: string
  userMessageId?: string
  usage?: AcpTokenUsage
  turnId?: string
  turnNumber?: number
  sessionUsage?: AcpTokenUsage
}
export interface AcpUpdate { sessionId?: string; sessionUpdate: string; messageId?: string; _meta?: { chrys?: AcpChrysMeta }; [key: string]: unknown }
export interface AcpInboundRequest {
  method: string
  sessionId?: string
  params: unknown
  respond(result: unknown): void
  fail(code: number, message: string): void
}
export interface AcpClientOptions {
  binary: string
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  onUpdate?(update: AcpUpdate): void
  onRequest?(request: AcpInboundRequest): void
  onNotification?(method: string, params: unknown): void
  onStderr?(line: string): void
  onExit?(info: { code: number | null; signal: string | null }): void
  requestTimeoutMs?: number
}
export interface AcpClient {
  readonly running: boolean
  initialize(): Promise<{ protocolVersion: number; agentInfo?: { name?: string; version?: string }; agentCapabilities?: Record<string, unknown>; chrys?: AcpExtensionSurface }>
  newSession(input: { cwd: string }): Promise<AcpSessionState>
  loadSession(input: { sessionId: string; cwd: string }): Promise<AcpSessionState>
  prompt(input: { sessionId: string; text: string; messageId?: string }): Promise<AcpPromptResult>
  cancel(sessionId: string): void
  setMode(input: { sessionId: string; modeId: AcpModeId }): Promise<void>
  close(sessionId: string): Promise<void>
  stop(graceMs?: number): Promise<void>
}

export class AcpError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message)
    this.name = 'AcpError'
  }
}

export function isSessionNotFound(error: unknown): boolean {
  if (!(error instanceof AcpError)) return false
  const details = asRecord(error.data)?.details
  return typeof details === 'string' && details.startsWith('Session not found')
}

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function chrysWireName(method: string): string {
  return method.startsWith('_') ? method.slice(1) : method
}

const DEFAULT_REQUEST_TIMEOUT_MS = ACP_REQUEST_TIMEOUT_MS
const DEFAULT_STOP_GRACE_MS = 5_000
const CLIENT_INFO = { name: 'workflow-designer', version: '1.0.0' }

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const C1_CSI = String.fromCharCode(0x9B)
const ANSI_PATTERN = new RegExp(`[${ESC}${C1_CSI}][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?${BEL})|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))`, 'g')

const cleanLine = (line: string): string => line.replace(ANSI_PATTERN, '').replace(/\r$/, '')
const snippet = (line: string): string => (line.length > 200 ? `${line.slice(0, 200)}…` : line)

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

interface PendingRequest {
  method: string
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

function parseModes(value: unknown): AcpSessionState['modes'] {
  const record = asRecord(value)
  if (!record || !Array.isArray(record.availableModes)) return undefined
  const availableModes: AcpMode[] = []
  for (const entry of record.availableModes) {
    const mode = asRecord(entry)
    if (typeof mode?.id !== 'string' || typeof mode.name !== 'string') continue
    availableModes.push({ id: mode.id, name: mode.name, ...(typeof mode.description === 'string' ? { description: mode.description } : {}) })
  }
  if (!availableModes.length || typeof record.currentModeId !== 'string') return undefined
  return { availableModes, currentModeId: record.currentModeId }
}

function parseModels(value: unknown): AcpSessionState['models'] {
  const record = asRecord(value)
  if (!record || !Array.isArray(record.availableModels)) return undefined
  const availableModels: AcpModel[] = []
  for (const entry of record.availableModels) {
    const model = asRecord(entry)
    if (typeof model?.modelId !== 'string' || typeof model.name !== 'string') continue
    availableModels.push({ modelId: model.modelId, name: model.name, ...(typeof model.description === 'string' ? { description: model.description } : {}) })
  }
  if (!availableModels.length || typeof record.currentModelId !== 'string') return undefined
  return { availableModels, currentModelId: record.currentModelId }
}

class AcpClientImpl implements AcpClient {
  private readonly child: ChildProcess
  private readonly pending = new Map<string, PendingRequest>()
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''
  private stderrBuffer = ''
  private counter = 0
  private alive = true
  private stopped = false
  private exited = false
  private failure: Error | undefined

  constructor(private readonly options: AcpClientOptions) {
    try {
      this.child = spawn(options.binary, options.args ?? ['acp'], {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      throw new Error(`failed to start acp process ${options.binary}: ${error instanceof Error ? error.message : String(error)}`)
    }

    this.child.stdout?.on('data', (chunk: Buffer) => this.consumeStdout(chunk))
    this.child.stderr?.on('data', (chunk: Buffer) => this.consumeStderr(chunk))
    this.child.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      this.complete(new Error(`failed to start acp process ${this.options.binary}: ${code ?? error.message}`), { code: null, signal: null })
    })
    this.child.once('exit', (code, signal) => {
      this.complete(new Error(`acp process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`), { code, signal })
    })
  }

  get running(): boolean {
    return this.alive
  }

  async initialize() {
    const result = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: CLIENT_INFO }, this.timeoutMs)
    const record = asRecord(result)
    if (!record || typeof record.protocolVersion !== 'number') throw new Error('acp initialize result is missing protocolVersion')
    const agentInfo = asRecord(record.agentInfo)
    const agentCapabilities = asRecord(record.agentCapabilities)
    const declared = asRecord(asRecord(agentCapabilities?._meta)?.chrys)
    const chrys: AcpExtensionSurface | undefined = declared && typeof declared.apiVersion === 'number'
      ? {
        apiVersion: declared.apiVersion,
        methods: Array.isArray(declared.methods) ? declared.methods.filter((value): value is string => typeof value === 'string') : [],
        notifications: Array.isArray(declared.notifications) ? declared.notifications.filter((value): value is string => typeof value === 'string') : [],
      }
      : undefined
    return {
      protocolVersion: record.protocolVersion,
      ...(agentInfo ? { agentInfo: { name: typeof agentInfo.name === 'string' ? agentInfo.name : undefined, version: typeof agentInfo.version === 'string' ? agentInfo.version : undefined } } : {}),
      ...(agentCapabilities ? { agentCapabilities } : {}),
      ...(chrys ? { chrys } : {}),
    }
  }

  async newSession(input: { cwd: string }): Promise<AcpSessionState> {
    const result = await this.request('session/new', { cwd: input.cwd, mcpServers: [] }, this.timeoutMs)
    return this.sessionState(result, undefined)
  }

  async loadSession(input: { sessionId: string; cwd: string }): Promise<AcpSessionState> {
    const result = await this.request('session/load', { sessionId: input.sessionId, cwd: input.cwd, mcpServers: [] }, this.timeoutMs)
    return this.sessionState(result, input.sessionId)
  }

  async prompt(input: { sessionId: string; text: string; messageId?: string }): Promise<AcpPromptResult> {
    const params: Record<string, unknown> = { sessionId: input.sessionId, prompt: [{ type: 'text', text: input.text }] }
    if (input.messageId !== undefined) params.messageId = input.messageId
    const result = await this.request('session/prompt', params, undefined)
    const record = asRecord(result)
    if (!record || typeof record.stopReason !== 'string') throw new Error('acp prompt result is missing stopReason')
    const usage = asRecord(record.usage)
    const meta = asRecord(asRecord(record._meta)?.chrys)
    const sessionUsage = asRecord(meta?.sessionUsage)
    return {
      stopReason: record.stopReason,
      ...(typeof record.userMessageId === 'string' ? { userMessageId: record.userMessageId } : {}),
      ...(usage ? { usage } : {}),
      ...(typeof meta?.turnId === 'string' ? { turnId: meta.turnId } : {}),
      ...(typeof meta?.turnNumber === 'number' ? { turnNumber: meta.turnNumber } : {}),
      ...(sessionUsage ? { sessionUsage } : {}),
    }
  }

  cancel(sessionId: string): void {
    this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
  }

  async setMode(input: { sessionId: string; modeId: AcpModeId }): Promise<void> {
    await this.request('session/set_mode', { sessionId: input.sessionId, modeId: input.modeId }, this.timeoutMs)
  }

  async close(sessionId: string): Promise<void> {
    await this.request('session/close', { sessionId }, this.timeoutMs)
  }

  async stop(graceMs = DEFAULT_STOP_GRACE_MS): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.rejectAll(new Error('acp client has been stopped'))
    if (!this.exited) {
      this.child.kill('SIGTERM')
      await this.waitForExit(graceMs)
      if (!this.exited) this.child.kill('SIGKILL')
    }
    this.alive = false
  }


  private get timeoutMs(): number {
    return this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  private ensureActive(): void {
    if (this.stopped) throw new Error('acp client has been stopped')
    if (this.failure) throw this.failure
    if (!this.alive) throw new Error('acp client is not running')
  }

  private write(message: unknown): void {
    if (this.stopped) throw new Error('acp client has been stopped')
    if (this.failure) throw this.failure
    if (!this.alive || !this.child.stdin?.writable) throw new Error('acp client is not running')
    this.child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  private request(method: string, params: unknown, timeoutMs: number | undefined): Promise<unknown> {
    this.ensureActive()
    const id = `c-${++this.counter}`
    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject }
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.delete(id)) reject(new Error(`acp request timed out after ${timeoutMs}ms: ${method}`))
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      try {
        this.write({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        reject(error as Error)
      }
    })
  }

  private sessionState(result: unknown, fallbackSessionId: string | undefined): AcpSessionState {
    const record = asRecord(result)
    const raw = record?.sessionId
    const sessionId = typeof raw === 'string' ? raw : fallbackSessionId
    if (!sessionId) throw new Error('acp session result is missing sessionId')
    const modes = parseModes(record?.modes)
    const models = parseModels(record?.models)
    return { sessionId, ...(modes ? { modes } : {}), ...(models ? { models } : {}) }
  }


  private consumeStdout(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk)
    let index: number
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      this.consumeLine(line)
    }
  }

  private consumeStderr(chunk: Buffer): void {
    if (!this.options.onStderr) return
    this.stderrBuffer += this.decoder.write(chunk)
    let index: number
    while ((index = this.stderrBuffer.indexOf('\n')) >= 0) {
      this.options.onStderr(cleanLine(this.stderrBuffer.slice(0, index)))
      this.stderrBuffer = this.stderrBuffer.slice(index + 1)
    }
  }

  private consumeLine(line: string): void {
    if (!line.trim() || this.failure) return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.failProtocol(`acp protocol error: stdout line is not valid JSON: ${snippet(line)}`)
      return
    }
    const record = asRecord(message)
    if (!record || record.jsonrpc !== '2.0') {
      this.failProtocol(`acp protocol error: stdout line is not a JSON-RPC message: ${snippet(line)}`)
      return
    }
    const hasMethod = typeof record.method === 'string' && record.method.length > 0
    const hasId = Object.hasOwn(record, 'id') && record.id !== null && record.id !== undefined
    if (hasMethod) {
      if (hasId) this.handleInboundRequest(record)
      else this.handleNotification(record)
    } else if (hasId) {
      this.handleResponse(record)
    } else {
      this.failProtocol(`acp protocol error: stdout line has neither method nor id: ${snippet(line)}`)
    }
  }

  private handleResponse(record: Record<string, unknown>): void {
    const key = String(record.id)
    const entry = this.pending.get(key)
    if (!entry) return
    this.pending.delete(key)
    if (entry.timer) clearTimeout(entry.timer)
    if (record.error !== undefined) {
      const error = asRecord(record.error)
      const code = typeof error?.code === 'number' ? error.code : -32603
      const message = typeof error?.message === 'string' ? error.message : 'acp request failed'
      const details = asRecord(error?.data)?.details
      const detail = typeof details === 'string' && details.trim() ? details.trim() : undefined
      entry.reject(new AcpError(detail ? `${message}: ${detail}` : message, code, error?.data))
    } else {
      entry.resolve(record.result)
    }
  }

  private handleNotification(record: Record<string, unknown>): void {
    const method = record.method as string
    const params = asRecord(record.params)
    const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (method === 'session/update') {
      const update = asRecord(params?.update)
      if (update) {
        this.options.onUpdate?.({
          ...update,
          sessionUpdate: typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '',
          ...(sessionId !== undefined ? { sessionId } : {}),
        })
      }
      return
    }
    if (method === 'current_mode_update') {
      this.options.onUpdate?.({ ...(params ?? {}), sessionUpdate: 'current_mode_update', ...(sessionId !== undefined ? { sessionId } : {}) })
      return
    }
    this.options.onNotification?.(method, record.params)
  }

  private handleInboundRequest(record: Record<string, unknown>): void {
    const id = record.id
    const method = record.method as string
    const params = record.params
    const paramsRecord = asRecord(params)
    const sessionId = typeof paramsRecord?.sessionId === 'string' ? paramsRecord.sessionId : undefined
    const request: AcpInboundRequest = {
      method,
      ...(sessionId !== undefined ? { sessionId } : {}),
      params,
      respond: result => this.respond(id, { result }),
      fail: (code, message) => this.respond(id, { error: { code, message } }),
    }
    if (method === 'session/request_permission' || method === '_chrys/request_input') {
      if (!this.options.onRequest) return
      try {
        this.options.onRequest(request)
      } catch (error) {
        this.respond(id, { error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
      }
      return
    }
    this.respond(id, { error: { code: -32601, message: `method not found: ${method}` } })
  }

  private respond(id: unknown, payload: { result: unknown } | { error: { code: number; message: string } }): void {
    if (this.exited || this.stopped || this.failure) return
    try {
      this.write({ jsonrpc: '2.0', id, ...payload })
    } catch (error) {
      this.failProtocol(`无法把应答写回引擎：${problemOf(error)}`)
    }
  }


  private failProtocol(message: string): void {
    if (this.failure) return
    this.failure = new Error(message)
    this.rejectAll(this.failure)
    this.alive = false
    try {
      this.child.kill('SIGTERM')
    } catch (error) {
      this.failure.message = `${message}；另外结束子进程失败：${problemOf(error)}`
    }
  }

  private complete(error: Error, info: { code: number | null; signal: string | null }): void {
    if (this.exited) return
    this.exited = true
    this.alive = false
    this.failure = this.failure ?? error
    this.rejectAll(error)
    this.options.onExit?.(info)
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  private waitForExit(timeoutMs: number): Promise<void> {
    if (this.exited) return Promise.resolve()
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer)
        this.child.removeListener('exit', finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      this.child.once('exit', finish)
    })
  }
}

export function startAcpClient(options: AcpClientOptions): AcpClient {
  return new AcpClientImpl(options)
}
