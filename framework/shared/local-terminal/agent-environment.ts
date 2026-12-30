// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { remoteTools } from './remote-tools.js'
import { agentEnvironmentKeys, readWindowsAgentEnvironment, type WindowsAgentEnvironment } from './windows-environment.js'

export interface AgentEnvironmentSnapshot {
  generation: number
  source: 'process' | 'windows' | 'remote-shell'
  env: Readonly<Record<string, string>>
  patch: { set: Readonly<Record<string, string>>; unset: readonly string[] }
}
export class AgentEnvironmentBusyError extends Error {}

export class AgentEnvironment {
  private active?: AgentEnvironmentSnapshot
  private failure?: Error
  private refreshing?: Promise<AgentEnvironmentSnapshot>
  private readers = 0
  private generation = 0
  readonly canRefresh: boolean
  constructor(private readonly options: {
    platform?: NodeJS.Platform
    inherited?: () => NodeJS.ProcessEnv
    readWindows?: () => Promise<WindowsAgentEnvironment>
  } = {}) { this.canRefresh = (options.platform ?? process.platform) === 'win32' }

  private snapshot(values?: WindowsAgentEnvironment, generation = this.generation): AgentEnvironmentSnapshot {
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.options.inherited ? this.options.inherited() : process.env)) {
      const refreshed = agentEnvironmentKeys.some(name => name === key.toUpperCase())
      if (value !== undefined && (values === undefined || !refreshed)) env[this.canRefresh && refreshed ? key.toUpperCase() : key] = value
    }
    if (values !== undefined) Object.assign(env, values)
    const set: Record<string, string> = {}, unset: string[] = []
    for (const key of agentEnvironmentKeys) {
      const value = Object.entries(env).find(([name]) => name.toUpperCase() === key)?.[1]
      if (value === undefined) unset.push(key)
      else set[key] = value
    }
    return Object.freeze({ generation, source: values === undefined ? 'process' : 'windows', env: Object.freeze(env), patch: Object.freeze({ set: Object.freeze(set), unset: Object.freeze(unset) }) })
  }

  async use<T>(operation: (snapshot: AgentEnvironmentSnapshot) => Promise<T>): Promise<T> {
    if (this.refreshing) await this.refreshing
    if (this.failure) throw this.failure
    const base = this.active ?? this.snapshot()
    const remote = remoteTools()
    const snapshot: AgentEnvironmentSnapshot = remote ? { ...base, generation: remote.generation, source: 'remote-shell',
      env: Object.freeze({ ...base.env, ...remote.values }) } : base
    this.readers++
    try { return await operation(snapshot) }
    finally { this.readers-- }
  }

  async refresh(beforeApply: (snapshot: AgentEnvironmentSnapshot) => Promise<void>, busy: () => boolean): Promise<void> {
    if (!this.canRefresh) throw new Error('当前平台不支持刷新 Windows 用户和系统环境')
    if (this.refreshing) { await this.refreshing; return }
    if (this.readers) throw new AgentEnvironmentBusyError('Agent 操作正在进行，请稍后重新查找')
    const task = (async () => {
      try {
        const values = await (this.options.readWindows ?? readWindowsAgentEnvironment)()
        const previous = this.active ?? this.snapshot()
        const changed = agentEnvironmentKeys.some(key => previous.env[key] !== values[key])
        const candidate = this.snapshot(values, this.generation + (changed ? 1 : 0))
        if (changed) await beforeApply(candidate)
        this.active = candidate
        this.generation = candidate.generation
        this.failure = undefined
        return candidate
      } catch (error) {
        if (!(error instanceof AgentEnvironmentBusyError) && !busy()) this.failure = new Error(`读取或应用最新 Agent 环境失败：${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    })()
    this.refreshing = task
    try { await task }
    finally { if (this.refreshing === task) this.refreshing = undefined }
  }
}
