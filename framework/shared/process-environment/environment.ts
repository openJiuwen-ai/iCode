// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { agentEnvironmentKeys, readWindowsPersistedEnvironment } from './windows-environment.js'

export const clientEnvironmentKeys = agentEnvironmentKeys

export async function resolveClientEnvironment(options: {
  inherited?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  keys?: readonly string[]
  readWindows?: (keys: readonly string[]) => Promise<Record<string, string>>
} = {}): Promise<Record<string, string>> {
  const inherited = options.inherited ?? process.env
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(inherited)) if (value !== undefined) environment[key] = value
  if ((options.platform ?? process.platform) !== 'win32') return environment
  const keys = [...new Set((options.keys ?? clientEnvironmentKeys).map(key => key.toUpperCase()))]
  const fresh = await (options.readWindows ?? (keys => readWindowsPersistedEnvironment(keys, inherited)))(keys)
  const refreshed = new Set(keys)
  for (const key of Object.keys(environment)) if (refreshed.has(key.toUpperCase())) delete environment[key]
  for (const [key, value] of Object.entries(fresh)) {
    if (!refreshed.has(key) || typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid refreshed client environment entry')
    environment[key] = value
  }
  if (refreshed.has('PATH') && !Object.hasOwn(fresh, 'PATH')) environment.PATH = ''
  return environment
}

export async function refreshClientProcessEnvironment(): Promise<void> {
  const environment = await resolveClientEnvironment()
  if (process.platform !== 'win32') return
  const refreshed = new Set<string>(clientEnvironmentKeys)
  for (const key of Object.keys(process.env)) if (refreshed.has(key.toUpperCase())) delete process.env[key]
  Object.assign(process.env, environment)
}
