// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { windowsAnalysis } from './analysis-windows.js'
import { spawn } from 'node:child_process'
import { rename, unlink } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { terminateProcessTree } from '../shutdown/process-tree.js'
import { endChildStdin } from '../shutdown/child-stdin.js'

type Execute = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>

export function analysisProcesses(timeoutMs = 460_000) {
  const lifetime = new AbortController()
  const pending = new Set<Promise<unknown>>()
  return {
    run<T>(cwd: string, analyze: (execute: Execute) => Promise<T>): Promise<T> {
      lifetime.signal.throwIfAborted()
      const task = withWorkspace(cwd, lifetime.signal, timeoutMs, analyze)
      pending.add(task)
      return task.finally(() => pending.delete(task))
    },
    async dispose() {
      lifetime.abort()
      await Promise.allSettled(pending)
    },
  }
}

async function withWorkspace<T>(cwd: string, lifetime: AbortSignal, timeoutMs: number, analyze: (execute: Execute) => Promise<T>) {
  await rename(cwd + '.ready', cwd + '.running')
  const cancelled = new AbortController()
  const signal = AbortSignal.any([lifetime, cancelled.signal, AbortSignal.timeout(timeoutMs)])
  const check = () => {
    try {
      if (statSync(cwd + '.cancel', { throwIfNoEntry: false })) cancelled.abort()
    } catch (error) { cancelled.abort(error) }
  }
  const timer = setInterval(check, 100)
  let cleanupFailed = false
  try {
    return await analyze(async (file, args, env) => {
      check()
      signal.throwIfAborted()
      const invocation = process.platform === 'win32' ? windowsAnalysis(file, args, cwd) : { file, args, input: undefined }
      const child = spawn(invocation.file, invocation.args, {
        cwd, env, detached: process.platform !== 'win32', windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
      const output: Buffer[] = []
      let bytes = 0
      let failure: Error | undefined
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 16 * 1024 * 1024) cancelled.abort(new Error('Agent output too large'))
        else output.push(chunk)
      })
      child.stdout.on('error', error => cancelled.abort(error))
      child.on('error', error => { failure = error })
      const closed = new Promise<number | null>(resolve => child.once('close', resolve))
      let stopping: Promise<void> | undefined
      const stop = () => {
        if (child.pid && !stopping) stopping = terminateProcessTree(child.pid, closed).then(
          () => undefined,
          error => { cleanupFailed = true; failure = error },
        )
      }
      if (process.platform !== 'win32') child.once('exit', stop)
      signal.addEventListener('abort', stop, { once: true })
      endChildStdin(child.stdin, invocation.input, { onError: error => cancelled.abort(error) })
      try {
        const code = await closed
        await stopping
        if (failure) throw failure
        signal.throwIfAborted()
        if (code !== 0) throw new Error('Agent analysis process failed')
        return Buffer.concat(output).toString('utf8')
      } finally { signal.removeEventListener('abort', stop) }
    })
  } finally {
    clearInterval(timer)
    if (!cleanupFailed) await unlink(cwd + '.running')
  }
}
