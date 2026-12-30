// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { resolveCodexProcessEnvironment } from './process-env.js'

type RpcRecord = Record<string, unknown>
export const isRecord = (value: unknown): value is RpcRecord => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const SECRET_TOKEN_PATTERN = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|sk-[A-Za-z0-9_-]{8,}|(?:api[_-]?key|token|secret)\s*[:=]\s*[^\s,;]+)/gi

export function formatCodexTurnError(turn: unknown): string | undefined {
  if (!isRecord(turn)) return undefined
  const rawError = turn.error
  let detail: string | undefined
  if (typeof rawError === 'string') {
    detail = rawError
  } else if (isRecord(rawError)) {
    const parts: string[] = []
    if (typeof rawError.message === 'string' && rawError.message.trim()) parts.push(rawError.message.trim())
    if (typeof rawError.codexErrorInfo === 'string' && rawError.codexErrorInfo.trim()) {
      parts.push(rawError.codexErrorInfo.trim())
    } else if (isRecord(rawError.codexErrorInfo)) {
      const infoKey = Object.keys(rawError.codexErrorInfo)[0]
      if (infoKey) parts.push(infoKey)
    }
    if (typeof rawError.additionalDetails === 'string' && rawError.additionalDetails.trim()) {
      parts.push(rawError.additionalDetails.trim())
    }
    if (parts.length > 0) detail = [...new Set(parts)].join(' · ')
  }
  if (!detail) return undefined
  const sanitized = detail
    .replace(SECRET_TOKEN_PATTERN, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!sanitized) return undefined
  return sanitized.length > 240 ? `${sanitized.slice(0, 237)}...` : sanitized
}
export type CodexRpcFailure = 'initialization-timeout' | 'query-timeout' | 'process-exited' | 'protocol-error' | 'rpc-error' | 'transport-error'
export class CodexRpcError extends Error {
  constructor(readonly code: CodexRpcFailure, readonly method: string, readonly elapsedMs: number, readonly detail?: number) {
    super(`Codex ${code.includes('timeout') ? '超时' : '读取失败'} [${code}] · ${method} · ${elapsedMs}ms${detail === undefined ? '' : ` · code=${detail}`}`)
  }
}

export class CodexAppServer {
  private child?: ChildProcessWithoutNullStreams
  private pending = new Map<number, { method: string; started: number; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>()
  private nextId = 1
  private buffer = ''
  private stderr = ''
  private stopped = false
  private failure?: Error
  private closing?: Promise<void>
  private starting = false
  readonly timings: Array<{ method: string; elapsedMs: number }> = []

  constructor(private readonly command: string, private readonly configRoot: string,
    private readonly onNotification?: (method: string, params: unknown) => void,
    private readonly onFailure?: (error: Error) => void,
    private readonly timeouts: { initializeMs?: number; cwd?: string; deadlineMs?: number; environment?: NodeJS.ProcessEnv } = {}) {}

  async start() {
    if (this.child || this.stopped || this.starting) throw new Error('Codex App Server connection cannot be restarted')
    this.starting = true
    const environment = await resolveCodexProcessEnvironment(this.timeouts.environment, { configRoot: this.configRoot })
    if (this.stopped) throw new Error('Codex App Server connection was closed during startup')
    if(this.timeouts.deadlineMs!==undefined&&Date.now()>=this.timeouts.deadlineMs)throw new CodexRpcError('initialization-timeout','initialize',0)
    const child = spawn(this.command, ['app-server', '--listen', 'stdio://'], {
      env: { ...environment, CODEX_HOME: this.configRoot }, ...(this.timeouts.cwd ? {cwd:this.timeouts.cwd} : {}), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4_000) })
    child.stdin.on('error', () => this.fail(new CodexRpcError('transport-error', 'stdin', 0)))
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      if (this.buffer.length > 2_000_000) { this.fail(new CodexRpcError('protocol-error', 'stdout-size', 0)); return }
      let index: number
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).replace(/\r$/, '')
        this.buffer = this.buffer.slice(index + 1)
        if (!line) continue
        try { this.receive(JSON.parse(line)) }
        catch { this.fail(new CodexRpcError('protocol-error', 'stdout', 0)); return }
      }
    })
    child.once('error', () => this.fail(new CodexRpcError('transport-error', 'spawn', 0)))
    child.once('close', code => {
      if (!this.stopped) this.fail(new CodexRpcError('process-exited', 'app-server', 0, code ?? undefined))
    })
    await this.request('initialize', { clientInfo: { name: 'icode-teams', title: 'iCode Teams', version: '0.2.0' } }, this.timeouts.initializeMs ?? 10_000)
    this.send({ method: 'initialized' })
  }

  private receive(value: unknown) {
    if (!isRecord(value)) throw new Error('invalid Codex protocol message')
    if (typeof value.id === 'number' && typeof value.method === 'string') {
      this.send({ id: value.id, error: { code: -32601, message: 'iCode Teams does not support this Codex request' } })
      return
    }
    if (typeof value.id === 'number') {
      const pending = this.pending.get(value.id)
      if (!pending) return
      this.pending.delete(value.id)
      clearTimeout(pending.timer)
      const elapsedMs = Math.round(performance.now() - pending.started)
      this.timings.push({method: pending.method, elapsedMs})
      if (value.error !== undefined) pending.reject(new CodexRpcError('rpc-error', pending.method, elapsedMs, isRecord(value.error) && typeof value.error.code === 'number' ? value.error.code : undefined))
      else if (!Object.hasOwn(value, 'result')) pending.reject(new CodexRpcError('protocol-error', pending.method, elapsedMs))
      else pending.resolve(value.result)
      return
    }
    if (typeof value.method === 'string') this.onNotification?.(value.method, value.params)
  }

  private send(value: unknown) {
    if (!this.child || this.stopped || !this.child.stdin.writable) throw new Error('Codex App Server is not available')
    this.child.stdin.write(`${JSON.stringify(value)}\n`)
  }

  request(method: string, params: unknown, timeoutMs = 30_000, deadlineMs = this.timeouts.deadlineMs): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure)
    if(deadlineMs!==undefined)timeoutMs=Math.max(1,Math.min(timeoutMs,deadlineMs-Date.now()))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const started = performance.now()
      const timer = setTimeout(() => { this.pending.delete(id); reject(new CodexRpcError(method === 'initialize' ? 'initialization-timeout' : 'query-timeout', method, Math.round(performance.now() - started))) }, timeoutMs)
      this.pending.set(id, { method, started, resolve, reject, timer })
      try { this.send({ id, method, params }) }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error) }
    })
  }

  private fail(error: Error) {
    if (this.stopped) return
    this.failure = error
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error instanceof CodexRpcError ? new CodexRpcError(error.code, pending.method, Math.round(performance.now() - pending.started),error.detail) : error) }
    this.pending.clear()
    this.stopped = true
    this.child?.kill()
    this.onFailure?.(error)
  }

  async close() {
    if (this.closing) return this.closing
    this.stopped = true
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('Codex session stopped')) }
    this.pending.clear()
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    this.closing = new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2_000)
      child.once('close', () => { clearTimeout(timer); resolve() })
      if(child.stdin.writable)child.stdin.end()
    })
    return this.closing
  }
}
