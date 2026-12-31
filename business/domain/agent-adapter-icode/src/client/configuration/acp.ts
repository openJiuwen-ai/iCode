// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { dirname, isAbsolute } from 'node:path'
import { killWindowsProcessTreeSync, signalProcessTreeDetached } from '@icode-teams/plugin-sdk/node/process-tree'
import { assertIcodeMayStart, assertIcodeConfigurationLease, registerIcodeProcess, type IcodeConfigurationLease } from '../process-ownership.js'

const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const MAX_STDERR_BUFFER_CHARS = 4096
const MAX_STDERR_SUMMARY_CHARS = 512

function stripAnsiAndControl(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code === 0x1b && raw.charCodeAt(i + 1) === 0x5b) {
      i += 2
      while (i < raw.length && (raw.charCodeAt(i) < 0x40 || raw.charCodeAt(i) > 0x7e)) i++
      continue
    }
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) continue
    out += raw[i]
  }
  return out
}

export function summarizeConfigurationStderr(raw: string): string {
  const cleaned = stripAnsiAndControl(raw)
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/((?:password|passwd|secret|token|api[_-]?key|private[_-]?key|authorization|cookie)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  return cleaned.length > MAX_STDERR_SUMMARY_CHARS ? `…${cleaned.slice(-(MAX_STDERR_SUMMARY_CHARS - 1))}` : cleaned
}

export class ChrysConfigurationAcp {
  private child?: ChildProcessWithoutNullStreams
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>()
  private buffer = ''
  private stderr = ''
  private nextId = 1
  private stopped = false
  private closed?: Promise<void>

  constructor(private readonly entry: string, private readonly directory: string, private readonly environment: Record<string, string>, private readonly lease?: IcodeConfigurationLease) {}

  async start(version: string) {
    await assertIcodeMayStart(this.entry, this.lease)
    if (this.child || this.stopped) throw new Error('iCode configuration connection cannot be restarted')
    const cwd = isAbsolute(this.entry) ? dirname(this.entry) : this.directory
    const child = spawn(this.entry, ['acp'], { cwd, env: { ...toolProcessEnvironment(), ...this.environment }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    const unregister = child.pid ? registerIcodeProcess(child.pid, { entry: this.entry, kind: 'maintenance' }) : undefined
    child.once('close', () => unregister?.())
    child.once('error', () => unregister?.())
    this.closed = new Promise(resolve => child.once('close', () => resolve()))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (!this.stopped) this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_BUFFER_CHARS)
    })
    child.stdout.setEncoding('utf8')
    child.stdin.on('error', () => this.fail(new Error('iCode configuration transport failed')))
    child.once('error', () => this.fail(new Error('iCode configuration process could not start')))
    child.once('close', code => {
      this.child = undefined
      if (!this.stopped) {
        const detail = summarizeConfigurationStderr(this.stderr)
        this.fail(new Error(`iCode configuration process exited (${code})${detail ? `: ${detail}` : ''}`))
      }
    })
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      if (Buffer.byteLength(this.buffer) > 4 * 1024 * 1024) { this.fail(new Error('iCode configuration response exceeds the size limit')); return }
      let index: number
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index)
        this.buffer = this.buffer.slice(index + 1)
        if (!line.trim()) continue
        try { this.receive(JSON.parse(line)) }
        catch { this.fail(new Error('iCode returned an invalid configuration protocol response')); return }
      }
    })
    const response = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'icode-teams', version: '0.2.0' } })
    if (!record(response) || response.protocolVersion !== 1 || !record(response.agentInfo) || response.agentInfo.version !== version) throw new Error('iCode ACP version changed; check the selected installation again')
  }

  private receive(value: unknown) {
    if (!record(value) || value.jsonrpc !== '2.0') throw new Error('Invalid ACP response')
    if (typeof value.method === 'string') {
      if (value.id !== undefined) this.send({ jsonrpc: '2.0', id: value.id, error: { code: -32601, message: 'Configuration management does not execute tools' } })
      return
    }
    if (typeof value.id !== 'number') throw new Error('Invalid ACP response identity')
    const pending = this.pending.get(value.id)
    if (!pending) return
    this.pending.delete(value.id); clearTimeout(pending.timer)
    if (value.error !== undefined) pending.reject(new Error('iCode rejected the configuration operation; check the profile fields and resource identity'))
    else if (record(value.result)) pending.resolve(value.result)
    else pending.reject(new Error('iCode returned an invalid configuration result'))
  }

  private send(value: unknown, beforeSend?: () => void) {
    if (this.stopped || !this.child?.stdin.writable) throw new Error('iCode configuration connection is unavailable')
    if (this.lease) assertIcodeConfigurationLease(this.entry, this.lease)
    const message = `${JSON.stringify(value)}\n`
    beforeSend?.()
    this.child.stdin.write(message)
  }

  request(method: string, params: unknown, beforeSend?: () => void): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('iCode configuration result is unknown; read the resource before submitting again')); this.fail(new Error('iCode configuration request timed out')) }, 30_000)
      this.pending.set(id, { resolve, reject, timer })
      try { this.send({ jsonrpc: '2.0', id, method, params }, beforeSend) }
      catch (error) { this.pending.delete(id); clearTimeout(timer); reject(error) }
    })
  }

  private killTreeWin32(pid: number) {
    signalProcessTreeDetached(pid, 'SIGKILL')
  }

  private killTreeWin32Sync(pid: number) {
    killWindowsProcessTreeSync(pid, { timeoutMs: 2_000 })
  }

  private fail(error: Error, options?: { graceful?: boolean; sync?: boolean }) {
    if (this.stopped) return
    this.stopped = true
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error) }
    this.pending.clear(); this.buffer = ''; this.stderr = ''
    const child = this.child
    if (child) {
      if (process.platform === 'win32' && options?.graceful) {
        child.stdin.end()
        child.stdout.resume()
        child.stderr.resume()
      } else {
        if (process.platform === 'win32' && child.pid) {
          if (options?.sync) {
            if (child.exitCode === null) this.killTreeWin32Sync(child.pid)
          } else {
            this.killTreeWin32(child.pid)
          }
        } else {
          child.kill()
        }
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
      }
    }
  }

  isUsable(): boolean { return !this.stopped && Boolean(this.child?.stdin.writable) }

  setIdle(idle: boolean) {
    const child = this.child
    if (!child) return
    const toggle = (handle: unknown) => {
      const target = handle as { ref?(): void; unref?(): void } | undefined
      if (idle) target?.unref?.()
      else target?.ref?.()
    }
    toggle(child)
    toggle(child.stdin)
    toggle(child.stdout)
    toggle(child.stderr)
  }

  terminateOnExit() {
    this.fail(new Error('iCode configuration process exiting'), { sync: true })
  }

  cancel() { this.fail(new Error('iCode configuration operation exceeded its deadline; read the original resource before submitting again')) }

  async close() {
    this.fail(new Error('iCode configuration connection closed'), { graceful: process.platform === 'win32' })
    const child = this.child
    if (!child || !this.closed) return
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) this.killTreeWin32(child.pid)
      else child.kill('SIGKILL')
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy()
    }, 2_000)
    try { await this.closed } finally { clearTimeout(timer) }
  }
}

interface PooledConfigAcp {
  directory: string
  connection?: ChrysConfigurationAcp
  tail: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
}

const READONLY_CONFIG_ACP_IDLE_MS = 300_000
const readonlyConfigPool = new Map<string, PooledConfigAcp>()
let exitHookRegistered = false

function ensureExitHook() {
  if (exitHookRegistered) return
  exitHookRegistered = true
  process.once('exit', () => {
    for (const slot of readonlyConfigPool.values()) {
      if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = undefined }
      slot.connection?.terminateOnExit()
      slot.connection = undefined
    }
    readonlyConfigPool.clear()
  })
}

export async function withReadonlyConfigAcp<T>(
  entry: string,
  directory: string,
  environment: Record<string, string>,
  version: string,
  run: (connection: ChrysConfigurationAcp) => Promise<T>,
  timeoutMs = 60_000,
): Promise<T> {
  ensureExitHook()
  const key = JSON.stringify([entry, directory, version, Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))])
  let slot = readonlyConfigPool.get(key)
  if (!slot) {
    slot = { directory, tail: Promise.resolve() }
    readonlyConfigPool.set(key, slot)
  }
  const previous = slot.tail
  let release!: () => void
  slot.tail = new Promise<void>(resolve => { release = resolve })
  await previous
  if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = undefined }
  let connection = slot.connection
  if (connection && !connection.isUsable()) {
    slot.connection = undefined
    await connection.close()
    connection = undefined
  }
  let created = false
  if (!connection) {
    connection = new ChrysConfigurationAcp(entry, directory, environment)
    created = true
  } else {
    connection.setIdle(false)
  }
  const deadline = setTimeout(() => connection!.cancel(), timeoutMs)
  try {
    if (created) {
      await connection.start(version)
      slot.connection = connection
    }
    const result = await run(connection)
    if (slot.connection === connection && connection.isUsable()) {
      connection.setIdle(true)
      slot.idleTimer = setTimeout(() => {
        if (slot!.connection !== connection) return
        slot!.connection = undefined
        slot!.idleTimer = undefined
        void connection!.close()
      }, READONLY_CONFIG_ACP_IDLE_MS)
      slot.idleTimer.unref?.()
    }
    return result
  } catch (error) {
    if (slot.connection === connection) slot.connection = undefined
    await connection.close()
    throw error
  } finally {
    clearTimeout(deadline)
    release()
  }
}

export async function disposeReadonlyConfigAcps(directory?: string): Promise<void> {
  const entries = [...readonlyConfigPool.entries()].filter(([, slot]) => !directory || slot.directory === directory)
  await Promise.allSettled(entries.map(async ([key, slot]) => {
    const previous = slot.tail
    let release!: () => void
    slot.tail = new Promise<void>(resolve => { release = resolve })
    try {
      await previous
      if (slot.idleTimer) { clearTimeout(slot.idleTimer); slot.idleTimer = undefined }
      const connection = slot.connection
      slot.connection = undefined
      if (readonlyConfigPool.get(key) === slot) readonlyConfigPool.delete(key)
      if (connection) await connection.close()
    } finally {
      release()
    }
  }))
}

export async function listReadonlySessions(
  installation: { entry: string; version?: string; environment?: Record<string, string>; paths: { config?: { path?: string; confidence?: string } } },
  cwd: string,
  cursor?: string,
): Promise<{ sessions: Array<{ id: string; cwd: string }>; cursor?: string }> {
  const configRoot = installation.paths.config?.path
  if (!configRoot || !installation.version || !installation.environment) {
    throw new Error('iCode read-only session listing requires verified config and runtime')
  }
  return withReadonlyConfigAcp(installation.entry, configRoot, installation.environment, installation.version, async connection => {
    const raw = await connection.request('session/list', { cwd, ...(cursor ? { cursor } : {}) })
    if (!record(raw) || !Array.isArray(raw.sessions)) throw new Error('原会话列表无效')
    const sessions = raw.sessions.map(item => {
      if (!record(item) || typeof item.sessionId !== 'string' || typeof item.cwd !== 'string') throw new Error('原会话列表无效')
      return { id: item.sessionId, cwd: item.cwd }
    })
    return {
      sessions,
      ...(typeof raw.nextCursor === 'string' && raw.nextCursor ? { cursor: raw.nextCursor } : {}),
    }
  })
}
