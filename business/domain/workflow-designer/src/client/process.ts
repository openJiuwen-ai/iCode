// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn, type ChildProcess } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'

export interface ExecuteResult {
  code: number | null
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  terminationProblem?: string
}

export interface ExecuteOptions {
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  onStderrLine?: (line: string) => void
  onSpawn?: (pid: number | undefined) => void
  termination?: { graceMs: number }
}

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
export const DEFAULT_TERMINATION_GRACE_MS = 5_000
const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const C1_CSI = String.fromCharCode(0x9B)
const ANSI_PATTERN = new RegExp(`[${ESC}${C1_CSI}][[\\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?${BEL})|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~]))`, 'g')

const cleanLine = (line: string): string => line.replace(ANSI_PATTERN, '').replace(/\r$/, '')

function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null
}

function spawnError(binary: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const detail = error instanceof Error ? error.message : String(error)
  return new Error(`failed to start engine binary ${binary}: ${code ?? detail}`)
}

export async function terminate(child: ChildProcess, graceMs = DEFAULT_TERMINATION_GRACE_MS): Promise<boolean> {
  const pid = child.pid
  if (!pid || hasExited(child)) return false
  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (hasExited(child)) return false
    await delay(Math.min(50, Math.max(1, deadline - Date.now())))
  }
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    throw error
  }
  return true
}

export async function execute(binary: string, options: ExecuteOptions = {}): Promise<ExecuteResult> {
  const args = options.args ?? []
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), NO_COLOR: '1', TERM: 'dumb' }

  return await new Promise<ExecuteResult>((resolve, reject) => {
    let child: ChildProcess
    try {
      child = spawn(binary, args, { cwd: options.cwd ?? process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      reject(spawnError(binary, error))
      return
    }

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let totalBytes = 0
    let truncated = false
    const capture = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes < maxOutputBytes) target.push(chunk.subarray(0, maxOutputBytes - totalBytes))
      totalBytes += chunk.length
      if (totalBytes > maxOutputBytes) truncated = true
    }

    const onStderrLine = options.onStderrLine
    const stderrDecoder = new StringDecoder('utf8')
    let pending = ''
    const emit = (line: string) => { onStderrLine?.(cleanLine(line)) }
    const feedStderr = (chunk: Buffer) => {
      capture(stderrChunks, chunk)
      if (!onStderrLine) return
      pending += stderrDecoder.write(chunk)
      let index: number
      while ((index = pending.indexOf('\n')) >= 0) {
        emit(pending.slice(0, index))
        pending = pending.slice(index + 1)
      }
    }
    child.stderr?.on('data', feedStderr)
    const feedStdout = (chunk: Buffer) => capture(stdoutChunks, chunk)
    child.stdout?.on('data', feedStdout)

    let finished = false
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let terminationProblem: string | undefined
    const stopChild = (reason: string) => {
      void terminate(child, options.termination?.graceMs ?? DEFAULT_TERMINATION_GRACE_MS).catch((error: unknown) => {
        terminationProblem = `${reason}时无法结束引擎进程（pid ${String(child.pid)}）：${error instanceof Error ? error.message : String(error)}`
        finish(null)
      })
    }
    const abort = () => stopChild('取消')
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', abort)
      child.stderr?.removeListener('data', feedStderr)
      child.stdout?.removeListener('data', feedStdout)
    }
    const finish = (code: number | null) => {
      if (finished) return
      finished = true
      cleanup()
      if (onStderrLine) {
        pending += stderrDecoder.end()
        if (pending.length) emit(pending)
        pending = ''
      }
      resolve({
        code, stdout: Buffer.concat(stdoutChunks).toString('utf8'), stderr: Buffer.concat(stderrChunks).toString('utf8'), truncated, timedOut,
        ...(terminationProblem ? { terminationProblem } : {}),
      })
    }
    const fail = (error: unknown) => {
      if (finished) return
      finished = true
      cleanup()
      reject(spawnError(binary, error))
    }

    child.once('error', fail)
    child.once('close', code => finish(code))

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      timer = setTimeout(() => { timedOut = true; stopChild('超时') }, options.timeoutMs)
    }
    if (options.signal) {
      if (options.signal.aborted) abort()
      else options.signal.addEventListener('abort', abort, { once: true })
    }

    options.onSpawn?.(child.pid)
  })
}
