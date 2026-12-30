// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { sharedRemoteToolKeys, type RemoteToolEnvironment } from '../../../../shared/plugin-contracts/remote-delegation.js'
import { spawn } from 'node:child_process'
import { basename, isAbsolute } from 'node:path'
import { clientEnvironmentKeys } from '../../../../shared/process-environment/environment.js'

const keys = [
  ...sharedRemoteToolKeys,
  ...clientEnvironmentKeys.filter(key => key !== 'PATHEXT' && key !== 'PATH'),
  'DSH_AGENTS_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR', 'PI_CODING_AGENT_DIR',
]
const maxBytes = 128 * 1024

function decode(data: Buffer, inherited: NodeJS.ProcessEnv): Record<string, string> {
  const values = data.toString('utf8').split('\0')
  if (values.length !== keys.length + 1 || values.pop() !== '') throw new Error('Invalid remote shell environment response')
  const result: Record<string, string> = {}
  for (const [index, name] of keys.entries()) {
    const value = values[index]
    if (name === 'PATH') {
      const dirs = value.split(':').filter(dir => isAbsolute(dir) && !/[\r\n]/.test(dir))
      if (!dirs.length) throw new Error('Remote shell did not provide an absolute search path')
      result.PATH = [...new Set(dirs)].join(':')
    } else if (value && inherited[name] === undefined) {
      if (/^(http|https|all)_proxy$/i.test(name) && /[@?#]/.test(value)) continue
      result[name] = value
    }
  }
  return result
}

export async function readRemoteAgentEnvironment(inherited: NodeJS.ProcessEnv, timeoutMs = 3000, signal?: AbortSignal): Promise<Record<string, string>> {
  const shell = inherited.SHELL
  if (!shell || !isAbsolute(shell) || !['bash', 'zsh'].includes(basename(shell))) return {}
  const env: NodeJS.ProcessEnv = { HISTFILE: '/dev/null' }
  for (const key of ['HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'LANG', 'TERM', 'ZDOTDIR', 'SSH_CLIENT', 'SSH_CONNECTION']) {
    if (inherited[key] !== undefined) env[key] = inherited[key]
  }
  const command = `builtin printf '%s\\0' ${keys.map(key => '"${' + key + '-}"').join(' ')} >&3`
  signal?.throwIfAborted()
  const child = spawn(shell, ['-ic', command], {
    env, cwd: env.HOME, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
  })
  const pipe = child.stdio[3]!
  const data: Buffer[] = []
  let size = 0
  await new Promise<void>((resolve, reject) => {
    let stopped = false
    const stop = (error: Error) => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      pipe.destroy()
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') return reject(cause) }
      }
      reject(error)
    }
    const abort = () => stop(new Error('Remote environment manager closed'))
    signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(() => stop(new Error('Remote interactive shell environment probe timed out')), timeoutMs)
    pipe.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) return stop(new Error('Remote shell environment exceeds size limit'))
      data.push(chunk)
    })
    pipe.once('error', stop)
    child.once('error', stop)
    child.once('close', code => {
      if (stopped) return
      stopped = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (code !== 0) reject(new Error(`Remote interactive shell exited with status ${code}`))
      else resolve()
    })
  })
  return decode(Buffer.concat(data), inherited)
}

export class RemoteEnvironmentManager {
  private readonly base: NodeJS.ProcessEnv
  private readonly controller = new AbortController()
  private pending?: Promise<RemoteToolEnvironment>
  private current?: RemoteToolEnvironment
  private readonly shell?: 'bash' | 'zsh'

  constructor(env: NodeJS.ProcessEnv, private readonly timeoutMs = 3000) {
    this.base = { ...env }
    const shell = env.SHELL && isAbsolute(env.SHELL) && basename(env.SHELL)
    if (shell === 'bash' || shell === 'zsh') {
      this.shell = shell
      void this.read()
    } else {
      this.current = { state: 'unsupported', generation: 0, attempt: 0, values: {} }
    }
  }

  read(refresh = false): Promise<RemoteToolEnvironment> {
    if (this.controller.signal.aborted) return Promise.reject(new Error('Remote environment manager closed'))
    if (!refresh && this.current && this.current.generation > 0) return Promise.resolve(this.current)
    if (this.pending) return this.pending
    if (this.current && (!refresh || !this.shell)) return Promise.resolve(this.current)
    this.pending = this.probe().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async probe(): Promise<RemoteToolEnvironment> {
    const last = this.current
    const attempt = (last?.attempt ?? 0) + 1
    let next: RemoteToolEnvironment
    try {
      const values = await readRemoteAgentEnvironment(this.base, this.timeoutMs, this.controller.signal)
      const changed = JSON.stringify(values) !== JSON.stringify(last?.values)
      next = { state: 'ready', shell: this.shell, values: Object.freeze(values), attempt,
        generation: (last?.generation ?? 0) + Number(changed) }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      const failure = message.includes('timed out') ? 'timeout'
        : /Invalid remote shell|size limit|absolute search path/.test(message) ? 'invalid' : 'startup'
      if (!this.controller.signal.aborted) process.stderr.write(`远端 Shell 环境读取失败（${failure}），未应用本次配置。\n`)
      next = { state: 'failed', shell: this.shell, failure, attempt,
        generation: last?.generation ?? 0, values: last?.values ?? {} }
    }
    this.current = Object.freeze(next)
    return this.current
  }

  dispose() { this.controller.abort() }
}
