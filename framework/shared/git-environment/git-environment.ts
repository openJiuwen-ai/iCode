// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readWindowsPersistedEnvironment } from '../process-environment/windows-environment.js'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const windowsGitEnvironmentKeys = ['PATH', 'PATHEXT'] as const
const isolatedGitHomePrefix = 'icode-git-isolated-home-'

export function buildGitEnvironment(
  baseEnv: NodeJS.ProcessEnv = process.env,
  persisted?: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {}
  const existingPaths: string[] = []
  let existingPathext: string | undefined
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    const upper = key.toUpperCase()
    if (upper.startsWith('GIT_')) continue
    if (upper === 'HOME' || upper === 'XDG_CONFIG_HOME') continue
    if (platform === 'win32' && upper === 'PATH') { existingPaths.push(value); continue }
    if (platform === 'win32' && upper === 'PATHEXT') { if (value.trim()) existingPathext ??= value; continue }
    env[key] = value
  }
  if (platform === 'win32') {
    const path = persisted === undefined ? existingPaths.join(';') : persisted.PATH ?? ''
    const pathext = persisted === undefined ? existingPathext : persisted.PATHEXT
    if (path !== undefined) env.PATH = path
    if (pathext !== undefined) env.PATHEXT = pathext
  }
  const isolatedHome = join(tmpdir(), isolatedGitHomePrefix + randomUUID())
  if (existsSync(isolatedHome)) throw new Error(`隔离 Git HOME 目录已存在，拒绝使用可能被预置的路径: ${isolatedHome}`)
  env.HOME = isolatedHome
  env.XDG_CONFIG_HOME = isolatedHome
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: platform === 'win32' ? 'NUL' : '/dev/null', LC_ALL: 'C', LANG: 'C' }
}

export async function resolveGitEnvironment(options?: {
  baseEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  readWindowsPersisted?: () => Promise<Record<string, string>>
}): Promise<Record<string, string>> {
  const baseEnv = options?.baseEnv ?? process.env
  const platform = options?.platform ?? process.platform
  const persisted = platform === 'win32'
    ? await (options?.readWindowsPersisted ?? (() => readWindowsPersistedEnvironment(windowsGitEnvironmentKeys, baseEnv)))()
    : undefined
  return buildGitEnvironment(baseEnv, persisted, platform)
}
