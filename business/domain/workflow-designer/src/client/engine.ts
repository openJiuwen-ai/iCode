// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { EngineSource } from '../contract.js'
import type { ExecuteOptions, ExecuteResult } from './process.js'
import { PROBE_TIMEOUT_MS } from './limits.js'

export interface EngineSelection {
  state: 'ready' | 'none' | 'failed'
  entry?: string
  version?: string
  environment?: Record<string, string>
  config?: string
  sessionRoot?: string
  python?: string
  reason?: string
}

export interface EngineLocation {
  path: string
  source: EngineSource
  environment: NodeJS.ProcessEnv
  configDir?: string
  sessionRootDir?: string
  python?: string
  notes: string[]
}

export interface ResolveEngineOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  inspect?: (path: string) => Promise<{ file: boolean; uid?: number } | undefined>
  locate?: () => Promise<unknown>
}

export interface EngineCapability { path: string; version: string; workflowList: boolean }

export type EngineResolveReason = 'missing' | 'not-a-file' | 'owner' | 'config' | 'selected-unusable'
export class EngineResolveError extends Error {
  constructor(message: string, readonly reason: EngineResolveReason) {
    super(message)
    this.name = 'EngineResolveError'
  }
}

export type EngineProbeReason = 'unsupported' | 'probe-failed'
export class EngineProbeError extends Error {
  constructor(message: string, readonly reason: EngineProbeReason) {
    super(message)
    this.name = 'EngineProbeError'
  }
}

export type EngineExecutor = (binary: string, options?: ExecuteOptions) => Promise<ExecuteResult>

async function defaultInspect(path: string): Promise<{ file: boolean; uid?: number } | undefined> {
  try {
    const info = await stat(path)
    return { file: info.isFile(), uid: info.uid }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

export function checkedEngineAnswer(value: unknown): EngineSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('engine' in value)) {
    throw new EngineResolveError('引擎管理返回的定位应答缺少 engine 字段', 'config')
  }
  return checkedEngineSelection((value as { engine: unknown }).engine)
}

export function checkedEngineSelection(value: unknown): EngineSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new EngineResolveError('引擎管理返回的定位结果不是对象', 'config')
  const answer = value as Record<string, unknown>
  if (answer.state !== 'ready' && answer.state !== 'none' && answer.state !== 'failed') throw new EngineResolveError(`引擎管理返回了未知的定位状态：${String(answer.state)}`, 'config')
  if (answer.state === 'none' || answer.state === 'failed') {
    if (typeof answer.reason !== 'string' || !answer.reason.trim()) throw new EngineResolveError(answer.state === 'failed' ? '引擎管理报告选中的实例不可用，却没有给出原因' : '引擎管理报告没有可用实例，却没有给出原因', 'config')
    return { state: answer.state === 'failed' ? 'failed' : 'none', reason: answer.reason }
  }
  if (typeof answer.entry !== 'string' || !answer.entry.trim() || !isAbsolute(answer.entry)) {
    throw new EngineResolveError(`引擎管理返回的实例路径不是绝对路径：${String(answer.entry)}`, 'config')
  }
  if (answer.version !== undefined && (typeof answer.version !== 'string' || !answer.version.trim())) throw new EngineResolveError('引擎管理返回的版本号形状不对', 'config')
  if (answer.environment !== undefined && (!answer.environment || typeof answer.environment !== 'object' || Array.isArray(answer.environment))) {
    throw new EngineResolveError('引擎管理返回的运行环境不是对象', 'config')
  }
  const environment: Record<string, string> = {}
  for (const [name, environmentValue] of Object.entries((answer.environment ?? {}) as Record<string, unknown>)) {
    if (!ENVIRONMENT_NAME.test(name) || typeof environmentValue !== 'string') throw new EngineResolveError(`引擎管理返回的运行环境项不合法：${name}`, 'config')
    environment[name] = environmentValue
  }
  for (const key of ['config', 'sessionRoot', 'python'] as const) {
    const path = answer[key]
    if (path !== undefined && (typeof path !== 'string' || !path.trim() || !isAbsolute(path))) throw new EngineResolveError(`引擎管理返回的 ${key} 路径不合法：${String(path)}`, 'config')
  }
  return {
    state: 'ready',
    entry: answer.entry,
    ...(answer.version !== undefined ? { version: answer.version as string } : {}),
    ...(Object.keys(environment).length ? { environment } : {}),
    ...(answer.config !== undefined ? { config: answer.config as string } : {}),
    ...(answer.sessionRoot !== undefined ? { sessionRoot: answer.sessionRoot as string } : {}),
    ...(answer.python !== undefined ? { python: answer.python as string } : {}),
  }
}

export function officialEnginePaths(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    return [join(local, 'chrys', 'bin', 'icode.exe')]
  }
  return [join(home, '.local', 'bin', 'icode')]
}

async function requireUsable(path: string, inspect: NonNullable<ResolveEngineOptions['inspect']>, platform: NodeJS.Platform, source: string): Promise<void> {
  const info = await inspect(path)
  if (!info) throw new EngineResolveError(`引擎可执行文件不存在：${path}（来源：${source}）`, 'missing')
  if (!info.file) throw new EngineResolveError(`引擎路径不是文件：${path}（来源：${source}）`, 'not-a-file')
  const uid = platform !== 'win32' ? process.getuid?.() : undefined
  if (uid !== undefined && info.uid !== undefined && info.uid !== uid) throw new EngineResolveError(`引擎可执行文件属于另一个系统用户：${path}`, 'owner')
}

export async function resolveEngine(options: ResolveEngineOptions = {}): Promise<EngineLocation> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const inspect = options.inspect ?? defaultInspect
  const notes: string[] = []

  const override = env.ICODE_CHRYS_BINARY?.trim()
  if (override) {
    const path = resolve(override)
    await requireUsable(path, inspect, platform, 'override')
    return { path, source: 'override', environment: {}, notes }
  }

  if (options.locate) {
    let answer: EngineSelection | undefined
    try {
      answer = checkedEngineAnswer(await options.locate())
    } catch (error) {
      if (error instanceof EngineResolveError) throw error
      notes.push(`问引擎管理「本机选中的 iCode」失败：${problemOf(error)}`)
    }
    if (answer?.state === 'ready') {
      const path = resolve(answer.entry!)
      await requireUsable(path, inspect, platform, 'selected')
      return {
        path, source: 'selected', environment: answer.environment ?? {}, notes,
        ...(answer.config ? { configDir: answer.config } : {}),
        ...(answer.sessionRoot ? { sessionRootDir: answer.sessionRoot } : {}),
        ...(answer.python ? { python: answer.python } : {}),
      }
    }
    if (answer?.state === 'failed') {
      throw new EngineResolveError(`本机选中的 iCode 不可用：${answer.reason}`, 'selected-unusable')
    }
    if (answer?.state === 'none') notes.push(`引擎管理没有可用的选中实例：${answer.reason}`)
  }

  const candidates = officialEnginePaths(platform, home, env)
  for (const candidate of candidates) {
    const info = await inspect(candidate)
    if (!info) continue
    await requireUsable(candidate, inspect, platform, 'official')
    return { path: candidate, source: 'official', environment: {}, notes }
  }
  throw new EngineResolveError(
    `未找到可用的 iCode 引擎：${candidates.join(' 与 ')} 都不存在，也没有 ICODE_CHRYS_BINARY 覆盖${notes.length ? `；${notes.join('；')}` : ''}`,
    'missing',
  )
}

const UNSUPPORTED_PATTERN = /\b(?:no such command|unknown command|unknown subcommand|invalid choice|unrecognized (?:arguments|command)|invalid (?:sub)?command|not a .*command)\b/i

function probeFailure(binary: string, error: unknown): EngineProbeError {
  const detail = error instanceof Error ? error.message : String(error)
  return new EngineProbeError(`引擎探测失败：无法执行 ${binary}（${detail}）`, 'probe-failed')
}

export async function probeEngine(binary: EngineLocation, execute: EngineExecutor): Promise<EngineCapability> {
  const environment: NodeJS.ProcessEnv = { ...process.env, ...binary.environment }
  let versioned: ExecuteResult
  try {
    versioned = await execute(binary.path, { args: ['--version'], env: environment, timeoutMs: PROBE_TIMEOUT_MS })
  } catch (error) {
    throw probeFailure(binary.path, error)
  }
  const version = versioned.stdout.trim().split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? ''
  if (versioned.timedOut) throw probeFailure(binary.path, new Error(`--version 超时（exit ${String(versioned.code)}）`))
  if (versioned.code !== 0 || !version) throw probeFailure(binary.path, new Error(`无法读取引擎版本（exit ${String(versioned.code)}）`))

  let listed: ExecuteResult
  try {
    listed = await execute(binary.path, { args: ['workflow', 'list', '--json'], env: environment, timeoutMs: PROBE_TIMEOUT_MS })
  } catch (error) {
    throw probeFailure(binary.path, error)
  }
  if (listed.timedOut) throw probeFailure(binary.path, new Error(`workflow list 超时（exit ${String(listed.code)}）`))
  if (listed.code === 0) return { path: binary.path, version, workflowList: true }
  if (UNSUPPORTED_PATTERN.test(`${listed.stderr}\n${listed.stdout}`)) throw new EngineProbeError(`引擎版本不支持 workflow list：${binary.path}（exit ${String(listed.code)}）`, 'unsupported')
  throw probeFailure(binary.path, new Error(`workflow list --json 异常退出（exit ${String(listed.code)}）`))
}
