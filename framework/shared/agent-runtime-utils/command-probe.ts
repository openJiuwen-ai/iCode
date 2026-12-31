// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { AgentToolProvider, AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'

const execute = promisify(execFile)

export interface CommandAgentToolOptions {
  id: string
  name: string
  icon: string
  command: string
  args?: string[]
  capabilities: string[]
  timeoutMs?: number
  environment?: NodeJS.ProcessEnv
  execute?: (command: string, args: string[], options: { timeout: number; killSignal: NodeJS.Signals; windowsHide: boolean; env?: NodeJS.ProcessEnv }) => Promise<{ stdout: string; stderr: string }>
}

function errorMessage(error: unknown, timeoutMs: number) {
  if (!(error instanceof Error)) return String(error)
  const detail = error as Error & { stderr?: string; killed?: boolean; signal?: string; code?: string | number | null }
  if (detail.killed && detail.signal === 'SIGKILL' && detail.code === null) return `Version probe exceeded ${timeoutMs} ms; its process was terminated`
  return detail.stderr?.trim() || error.message
}
function isTimeout(error: unknown): boolean {
  const detail = error as { killed?: boolean; signal?: string; code?: unknown } | undefined
  return detail?.killed === true && detail.signal === 'SIGKILL' && detail.code === null
}

export class CommandAgentToolProvider implements AgentToolProvider {
  readonly id: string

  constructor(private readonly options: CommandAgentToolOptions) {
    this.id = options.id
  }

  probe() {
    return this.inspect()
  }

  diagnose() {
    return this.inspect()
  }

  private async inspect(): Promise<AgentToolState> {
    const timeoutMs = this.options.timeoutMs ?? 5_000
    const started = performance.now()
    const probe = (status: NonNullable<AgentToolState['probe']>['status']) => ({ status, durationMs: Math.round(performance.now() - started), timeoutMs })
    const base = {
      id: this.id,
      name: this.options.name,
      icon: this.options.icon,
      capabilities: [...this.options.capabilities],
    }
    try {
      const { stdout, stderr } = await (this.options.execute ?? execute)(this.options.command, [...(this.options.args ?? []), '--version'], {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
        ...(this.options.environment ? { env: this.options.environment } : {}),
      })
      const output = `${stdout}\n${stderr}`.trim()
      const version = output.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/)?.[0] ?? output.split(/\r?\n/, 1)[0]
      return { ...base, detected: true, health: 'healthy', probe: probe('ok'), ...(version ? { version } : {}) }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      return {
        ...base,
        detected: code !== 'ENOENT',
        health: code === 'ENOENT' ? 'unavailable' : 'critical',
        lastError: code === 'ENOENT' ? `${this.options.command} was not found` : errorMessage(error, timeoutMs),
        probe: probe(code === 'ENOENT' ? 'missing' : isTimeout(error) ? 'timeout' : 'failed'),
      }
    }
  }
}
