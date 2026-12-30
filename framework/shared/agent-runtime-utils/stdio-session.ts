// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeChild } from './process-observation.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { signalProcessTreeDetached } from '../shutdown/process-tree.js'
const object = (v: unknown): Record<string, any> => {
  if (!v || typeof v !== 'object' || Array.isArray(v))
    throw new Error('Invalid native record')
  return v as Record<string, any>
}

export interface NativeTimeoutDetail { method: string; timeoutMs: number }
const timeoutDetails = new WeakMap<Error, NativeTimeoutDetail>()
export function nativeRequestTimeout(error: unknown): NativeTimeoutDetail | undefined {
  return error instanceof Error ? timeoutDetails.get(error) : undefined
}

export class StdioSession {
  private closing = false
  get processId() { return this.child?.pid }
  get exited() { return this.closed }
  private child?: ChildProcessWithoutNullStreams
  private closed?: Promise<void>
  private stopped = false
  private buffer = ''
  private killTimer?: NodeJS.Timeout
  private sequence = 0
  private pending = new Map<
    string | number,
    {
      resolve(value: any): void
      reject(error: Error): void
      timer: NodeJS.Timeout
    }
  >()
  constructor(
    private readonly mode: 'jsonrpc' | 'codex' | 'pi',
    private readonly onEvent: (
      method: string,
      value: any,
      id?: string | number
    ) => void,
    private readonly onFailure: (error: Error) => void,
    private readonly describeError?: (error: unknown) => string
  ) {}
  start(
    command: string,
    args: string[],
    cwd: string,
    environment: Record<string, string> = {},
    environmentMode: 'inherit' | 'replace' = 'inherit',
    unsetEnvironment: readonly string[] = []
  ) {
    if (this.child || this.stopped)
      throw new Error(
        'Native transport cannot restart; explicitly reconnect the original session'
      )
    let env: NodeJS.ProcessEnv
    if (environmentMode === 'replace') {
      env = environment
    } else if (process.platform === 'win32') {
      const merged: Record<string, string> = {}
      const overrideLower = new Set(Object.keys(environment).map(key => key.toLowerCase()))
      const unsetLower = new Set(unsetEnvironment.map(key => key.toLowerCase()))
      for (const [key, value] of Object.entries(process.env)) {
        if (typeof value !== 'string') continue
        const lower = key.toLowerCase()
        if (overrideLower.has(lower) || unsetLower.has(lower)) continue
        merged[key] = value
      }
      for (const [key, value] of Object.entries(environment)) {
        if (typeof value !== 'string') continue
        const lower = key.toLowerCase()
        for (const existing of Object.keys(merged)) {
          if (existing.toLowerCase() === lower) delete merged[existing]
        }
        merged[key] = value
      }
      env = merged
    } else {
      const merged: NodeJS.ProcessEnv = { ...process.env }
      for (const key of unsetEnvironment) delete merged[key]
      env = { ...merged, ...environment }
    }
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    observeChild(child, () => this.closing)
    this.closed = new Promise((resolve) =>
      child.once('close', () => {
        if (this.killTimer) clearTimeout(this.killTimer)
        resolve()
      })
    )
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdin.on('error', () =>
      this.fail(new Error('Native transport input failed'))
    )
    child.once('error', () =>
      this.fail(new Error('Native process failed to start'))
    )
    child.once('close', (code) => {
      if (!this.stopped)
        this.fail(
          new Error(
            `Native connection closed (${code}); execution outcome requires reconciliation`
          )
        )
    })
    child.stdout.on('data', (chunk: string) => {
      if (this.stopped) return
      this.buffer += chunk
      if (Buffer.byteLength(this.buffer) > 4_000_000) {
        this.fail(new Error('Native protocol record exceeded limit'))
        return
      }
      let index: number
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (!line.trim()) continue
        try {
          this.receive(object(JSON.parse(line)))
        } catch {
          this.fail(new Error('Invalid native protocol record'))
          return
        }
      }
    })
  }
  private receive(v: Record<string, any>) {
    if (this.mode === 'jsonrpc' && v.jsonrpc !== '2.0')
      throw new Error('Invalid JSON RPC')
    const response =
      this.mode === 'pi'
        ? v.type === 'response'
        : v.id !== undefined && v.method === undefined
    if (response) {
      const p = this.pending.get(v.id)
      if (!p) return
      clearTimeout(p.timer)
      this.pending.delete(v.id)
      if (v.error !== undefined || (this.mode === 'pi' && v.success !== true))
        p.reject(
          new Error(
            this.describeError?.(v.error) ??
              'Native request rejected; inspect tool configuration and session state'
          )
        )
      else p.resolve(this.mode === 'pi' ? v.data : v.result)
    } else
      this.onEvent(
        this.mode === 'pi' ? v.type : v.method,
        this.mode === 'pi' ? v : v.params,
        v.id
      )
  }
  write(value: unknown) {
    if (this.stopped || !this.child?.stdin.writable)
      throw new Error('Native connection is unavailable')
    this.child.stdin.write(JSON.stringify(value) + '\n')
  }
  request(
    method: string,
    params: Record<string, unknown> | null,
    timeout = 30_000
  ): Promise<any> {
    if(this.mode==='pi'&&params===null)throw new Error('Pi commands require object parameters')
    if (this.pending.size >= 32) throw new Error('Native request limit reached')
    const id = this.mode === 'pi' ? `teams-${++this.sequence}` : ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        const error = new Error(
          'Native result is unknown; reconnect and reconcile before retrying'
        )
        timeoutDetails.set(error, { method, timeoutMs: timeout })
        reject(error)
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.write(
          this.mode === 'pi'
            ? { ...params, id, type: method }
            : {
                ...(this.mode === 'jsonrpc' ? { jsonrpc: '2.0' } : {}),
                id,
                method,
                params
              }
        )
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
  }
  terminate(error = new Error('Native connection was terminated')) {
    this.fail(error)
  }
  reply(id: string | number, result: unknown) {
    this.write({
      ...(this.mode === 'jsonrpc' ? { jsonrpc: '2.0' } : {}),
      id,
      result
    })
  }
  reject(id: string | number) {
    this.write({
      ...(this.mode === 'jsonrpc' ? { jsonrpc: '2.0' } : {}),
      id,
      error: { code: -32601, message: 'Unsupported native callback' }
    })
  }
  private signalPosixTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
    if (!child.pid) {
      child.kill(signal)
      return
    }
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
  }
  private forceSignalPosixTree(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
    try {
      this.signalPosixTree(child, signal)
    } catch (error) {
      this.onFailure(error instanceof Error ? error : new Error(String(error)))
      child.kill(signal)
    }
  }
  private killTreeWin32(pid: number) {
    signalProcessTreeDetached(pid, 'SIGKILL')
  }
  private fail(error: Error, options?: { graceful?: boolean }) {
    if (this.stopped) return
    this.stopped = true
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(error)
    }
    this.pending.clear()
    this.buffer = ''
    const child = this.child
    if (child) {
      if (process.platform === 'win32' && options?.graceful) {
        child.stdin.end()
        child.stdout.resume()
        child.stderr.resume()
      } else {
        if (process.platform === 'win32' && child.pid) this.killTreeWin32(child.pid)
        else {
          try {
            this.signalPosixTree(child, 'SIGTERM')
          } catch (signalError) {
            child.kill('SIGTERM')
            error = new AggregateError([error, signalError], error.message)
          }
        }
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
        if (child.exitCode === null && child.signalCode === null)
          this.killTimer = setTimeout(() => {
            if (process.platform === 'win32' && child.pid) this.killTreeWin32(child.pid)
            else this.forceSignalPosixTree(child, 'SIGKILL')
          }, 2000)
      }
    }
    this.onFailure(error)
  }
  async close() {
    if (!this.stopped) this.closing = true
    this.fail(
      new Error('Adapter unloaded; native execution may have been interrupted'),
      { graceful: process.platform === 'win32' }
    )
    const child = this.child
    if (!child || !this.closed) return
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) this.killTreeWin32(child.pid)
      else this.forceSignalPosixTree(child, 'SIGKILL')
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }, 2000)
    try {
      await this.closed
    } finally {
      clearTimeout(timer)
    }
  }
  async closeAndSave(timeoutMs = 15_000, forceOnTimeout = true) {
    const child=this.child
    if(!child||!this.closed||this.stopped||this.pending.size)throw new Error('Native engine cannot finish a graceful save')
    this.closing = true
    this.stopped=true
    child.stdin.end();child.stdout.resume();child.stderr.resume()
    let expired=false
    let rejectTimeout!: (error: Error) => void
    const timeout = new Promise<never>((_, reject) => { rejectTimeout = reject })
    const timer=setTimeout(()=>{expired=true;if(forceOnTimeout){if(process.platform==='win32'&&child.pid)this.killTreeWin32(child.pid);else this.forceSignalPosixTree(child,'SIGKILL')}else rejectTimeout(new Error('原生引擎保存退出失败：等待退出超时'))},timeoutMs)
    try{await (forceOnTimeout ? this.closed : Promise.race([this.closed,timeout]));if(expired||child.exitCode!==0)throw new Error('原生引擎保存退出失败；尚未允许续聊。')}
    finally{clearTimeout(timer);this.onFailure(new Error('Native preparation engine closed'))}
  }
}
