// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedAgyVersion } from '../shared/verified-version.js'
import {
  agyEnvironmentValue,
  AgyLaunchError,
  executeAgy,
  resolveAgyEntry as resolveEntry,
  resolveAgyLaunch,
  type AgyLaunch,
} from './launch.js'

export const agyCommand = (environment: NodeJS.ProcessEnv = process.env): string =>
  agyEnvironmentValue(environment, 'ICODE_AGY_COMMAND') ?? 'agy'

export function resolveAgyEntry(command = agyCommand(), environment: NodeJS.ProcessEnv = process.env) {
  return resolveEntry(command, environment)
}

function expandTilde(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2))
  return path
}

export function userHome(environment: NodeJS.ProcessEnv = process.env): string {
  const override = process.platform === 'win32'
    ? agyEnvironmentValue(environment, 'USERPROFILE') ?? agyEnvironmentValue(environment, 'HOME')
    : agyEnvironmentValue(environment, 'HOME')
  return override?.trim() || homedir()
}

export function defaultAgyConfigRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return resolve(join(userHome(environment), '.gemini', 'antigravity-cli'))
}

export function resolveAgyConfigRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const home = userHome(environment)
  const explicitRoot = agyEnvironmentValue(environment, 'ICODE_AGY_CONFIG_ROOT')?.trim()
  if (explicitRoot) return resolve(expandTilde(explicitRoot, home))

  const geminiDirRaw = agyEnvironmentValue(environment, 'GEMINI_DIR')?.trim()
  const geminiBase = geminiDirRaw ? resolve(expandTilde(geminiDirRaw, home)) : resolve(join(home, '.gemini'))

  const appDataDirRaw = agyEnvironmentValue(environment, 'AGY_APP_DATA_DIR')?.trim()
  if (appDataDirRaw) {
    const expanded = expandTilde(appDataDirRaw, home)
    return isAbsolute(expanded) ? resolve(expanded) : resolve(join(geminiBase, expanded))
  }
  return resolve(join(geminiBase, 'antigravity-cli'))
}

export interface AgyConfigSplit {
  geminiDir: string
  appDataDir: string
}

export function splitAgyConfigRoot(configRoot: string): AgyConfigSplit {
  const resolvedRoot = resolve(configRoot)
  const parentDir = dirname(resolvedRoot)
  const relAppDataDir = basename(resolvedRoot)
  if (
    !relAppDataDir
    || relAppDataDir === '.'
    || relAppDataDir === '..'
    || isAbsolute(relAppDataDir)
    || parentDir === resolvedRoot
  ) {
    throw new Error(`Antigravity CLI config root must have a valid relative directory name: ${configRoot}`)
  }
  return { geminiDir: parentDir, appDataDir: relAppDataDir }
}

export function isDefaultAgyConfigRoot(configRoot: string, environment: NodeJS.ProcessEnv = process.env): boolean {
  const resolvedRoot = resolve(configRoot)
  const defaultRoot = defaultAgyConfigRoot(environment)
  return process.platform === 'win32'
    ? resolvedRoot.toLowerCase() === defaultRoot.toLowerCase()
    : resolvedRoot === defaultRoot
}

function hasUnsafeAgyAppDataDirEnv(environment: NodeJS.ProcessEnv): boolean {
  const raw = agyEnvironmentValue(environment, 'AGY_APP_DATA_DIR')?.trim()
  if (!raw) return false
  const expanded = expandTilde(raw, userHome(environment))
  return isAbsolute(expanded)
    || raw.startsWith('~')
    || raw.includes('/')
    || raw.includes('\\')
    || raw === '.'
    || raw === '..'
}

export function resolveAgyConfigArgs(configRoot: string, environment: NodeJS.ProcessEnv = process.env): string[] {
  if (isDefaultAgyConfigRoot(configRoot, environment) && !hasUnsafeAgyAppDataDirEnv(environment)) {
    return []
  }
  const { geminiDir, appDataDir } = splitAgyConfigRoot(configRoot)
  return ['--gemini-dir', geminiDir, '--app-data-dir', appDataDir]
}

export function resolveAgyConfigEnv(configRoot: string, environment: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (isDefaultAgyConfigRoot(configRoot, environment) && !hasUnsafeAgyAppDataDirEnv(environment)) {
    return {}
  }
  const { geminiDir, appDataDir } = splitAgyConfigRoot(configRoot)
  return {
    GEMINI_DIR: geminiDir,
    AGY_APP_DATA_DIR: appDataDir,
  }
}

export function resolveAgyAcpArgs(configRoot: string, environment: NodeJS.ProcessEnv = process.env): string[] {
  return ['acp', '--stdio', '--disable-telemetry', ...resolveAgyConfigArgs(configRoot, environment)]
}

export function resolveAgentsHome(environment: NodeJS.ProcessEnv = process.env): string {
  return resolve(join(userHome(environment), '.agents'))
}

export async function inspectRegularDirectory(path: string): Promise<'directory' | 'absent'> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Antigravity CLI directory must be a regular directory: ${path}`)
    }
    return 'directory'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
}

export function mergeAgyEnvironment(environment: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
  if (process.platform !== 'win32') return { ...environment, ...overrides }
  const overrideLower = new Set(Object.keys(overrides).map(key => key.toLowerCase()))
  const merged: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue
    if (overrideLower.has(key.toLowerCase())) continue
    merged[key] = value
  }
  return { ...merged, ...overrides }
}

const environmentRetry = () => process.platform === 'win32' ? '修改后重新查找。' : '修改后重启 Teams，再重新查找。'

function launchFailure(entry: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') return `无法访问 Antigravity CLI 启动入口：${entry}。请检查文件访问和执行权限。`
  if (error instanceof AgyLaunchError) {
    if (error.reason === 'missing-node') return `Antigravity CLI 入口需要 Node.js，但未找到 node.exe：${entry}。未安装请先安装 Node.js；已安装请将 Node 安装目录加入 PATH。${environmentRetry()}`
    if (error.reason === 'unsupported-shim') return `Antigravity CLI 启动脚本格式不受支持：${entry}。请使用标准安装入口或原生可执行文件。`
    return `Antigravity CLI 启动入口与安装包信息不一致：${entry}。请通过原安装渠道修复安装。`
  }
  if (code === 'ENOENT') return `Antigravity CLI 安装文件缺失：${entry}。请通过原安装渠道修复安装。`
  if (error instanceof SyntaxError) return `Antigravity CLI 安装包信息格式无效：${entry}。请通过原安装渠道修复安装。`
  return `Antigravity CLI 启动入口校验失败：${entry}。`
}

export interface AgyProbeResult {
  provider: AgentToolState
  entry?: string
  target?: string
  configRoot: string
  launch?: AgyLaunch
}

export async function probeAgy(environment: NodeJS.ProcessEnv = process.env): Promise<AgyProbeResult> {
  const command = agyCommand(environment)
  const configRoot = resolveAgyConfigRoot(environment)
  const base = { id: 'agy', name: 'Antigravity CLI', icon: 'terminal', capabilities: ['agent.run', 'project.edit'] }
  const failure = (phase: string, error: unknown) =>
    `Antigravity CLI ${phase} failed (${(error as NodeJS.ErrnoException)?.code ?? (error instanceof AgyLaunchError ? error.reason : 'invalid entry')}): ${error instanceof Error ? error.message : String(error)}`
  let resolved: Awaited<ReturnType<typeof resolveAgyEntry>>
  try { resolved = await resolveAgyEntry(command, environment) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const hint = agyEnvironmentValue(environment, 'ICODE_AGY_COMMAND') !== undefined
        ? `未找到 ICODE_AGY_COMMAND 指定的 Antigravity CLI 入口：${command}。请更正入口完整路径，或移除该变量后通过 PATH 查找。`
        : '未找到 Antigravity CLI（agy）。未安装请先安装 Antigravity CLI；已安装可将目录加入 PATH，或通过 ICODE_AGY_COMMAND 指定入口完整路径。'
      return { configRoot, provider: { ...base, detected: false, health: 'unavailable', lastError: hint + environmentRetry() } }
    }
    return { configRoot, provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(command, error)}详情：${failure('entry resolution', error)}` } }
  }
  let launch: AgyLaunch
  try { launch = await resolveAgyLaunch(resolved.entry, resolved.target, environment) }
  catch (error) {
    return { ...resolved, configRoot, provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(resolved.entry, error)}详情：${failure('launcher resolution', error)}` } }
  }
  const configEnv = resolveAgyConfigEnv(configRoot, environment)
  const envOverrides = { ...(launch.env ?? {}), ...configEnv }
  const probeEnv: NodeJS.ProcessEnv = Object.keys(envOverrides).length > 0
    ? mergeAgyEnvironment(environment, envOverrides)
    : environment
  const provider = await new CommandAgentToolProvider({
    ...base,
    command: launch.command,
    args: launch.args,
    timeoutMs: 15_000,
    environment: probeEnv,
    execute: executeAgy,
  }).probe()
  if (provider.health !== 'healthy') {
    return {
      ...resolved,
      configRoot,
      launch,
      provider: {
        ...provider,
        detected: true,
        health: 'critical',
        lastError: `Antigravity CLI 启动或版本检测失败：${resolved.entry}。请检查下方错误；若选错了安装，可通过 ICODE_AGY_COMMAND 指定正确入口。详情：Antigravity CLI version probe failed: ${provider.lastError}`,
      },
    }
  }
  if (!provider.version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(provider.version)) {
    return {
      ...resolved,
      configRoot,
      launch,
      provider: {
        ...provider,
        health: 'critical',
        lastError: `Antigravity CLI 未返回有效版本：${resolved.entry}。请确认该入口属于 Antigravity CLI 且安装完整。详情：CLI did not report a native version`,
      },
    }
  }
  if (isVerifiedAgyVersion(provider.version)) provider.capabilities.push('agent.files')
  if ((await resolveAgyLaunch(resolved.entry, await realpath(resolved.entry), environment)).binding !== launch.binding) {
    throw new Error('Antigravity CLI installation changed during version probe')
  }
  return { provider, ...resolved, configRoot, launch }
}

export interface AgyRuntimeInspection {
  root: string
  agentsHome: string
  version: string
  entry: string
  target: string
  launch: AgyLaunch
  launchBinding: string
}

export async function inspectAgyRuntime(environment: NodeJS.ProcessEnv = process.env): Promise<AgyRuntimeInspection> {
  const identity = await probeAgy(environment)
  if (identity.provider.health !== 'healthy' || !identity.entry || !identity.target || !identity.launch || !identity.provider.version) {
    throw new Error(identity.provider.lastError ?? 'Antigravity CLI is unavailable')
  }
  await inspectRegularDirectory(identity.configRoot)
  const agentsHome = resolveAgentsHome(environment)
  return {
    root: identity.configRoot,
    agentsHome,
    version: identity.provider.version,
    entry: identity.entry,
    target: identity.target,
    launch: identity.launch,
    launchBinding: identity.launch.binding,
  }
}
