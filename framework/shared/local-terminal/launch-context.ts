// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

export async function launchPathIdentity(path: string): Promise<string[]> {
  const entry = resolve(path), target = await realpath(entry)
  if (!(await stat(target)).isFile()) throw new Error('Agent launch target is not a regular file')
  return [entry, target]
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stable(item)]))
  return value
}
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function mergeLaunchEnvironment(environment: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
  const result = { ...environment }
  for (const [name, value] of Object.entries(overrides)) {
    if (process.platform === 'win32') for (const key of Object.keys(result)) if (key.toUpperCase() === name.toUpperCase()) delete result[key]
    result[name] = value
  }
  return result
}

export function launchEnvironmentDigest(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const normalized: Record<string, string> = Object.create(null)
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) continue
    const key = platform === 'win32' ? name.toUpperCase() : name
    if (Object.hasOwn(normalized, key) && normalized[key] !== value) throw new Error('Agent environment has conflicting variable names')
    normalized[key] = value
  }
  return digest(JSON.stringify(stable(normalized)))
}

export interface AgentLaunchContext {
  adapterId: string
  entry: string
  target: string
  command: string
  args: readonly string[]
  files: readonly (readonly string[])[]
  environment: NodeJS.ProcessEnv
  generation?: number
  configRoot?: string
}
export function launchContextDigest(context: AgentLaunchContext): string {
  return digest(JSON.stringify(stable({ schema: 'agent-launch-context-v1', ...context,
    environment: launchEnvironmentDigest(context.environment) })))
}

export interface AgentRuntimeContext {
  adapterId: string
  entry: string
  target: string
  version?: string
  configRoot?: string
  launchBinding?: string
  kind?: string
  configFiles?: readonly string[]
  sessionRoot?: string
  runtimeRoot?: string
  interpreter?: string
  installationIdentity?: string
  revision?: number
  environment?: NodeJS.ProcessEnv
  engine?: { entry: string; target: string; version: string }
}
export function runtimeContextKey(context: AgentRuntimeContext): string {
  return JSON.stringify(stable({ schema: 'agent-runtime-context-v1', ...context,
    environment: context.environment === undefined ? undefined : launchEnvironmentDigest(context.environment) }))
}
export const runtimeContextDigest = (context: AgentRuntimeContext): string => digest(runtimeContextKey(context))
