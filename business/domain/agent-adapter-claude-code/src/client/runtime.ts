// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedClaudeCodeVersion } from '../shared/verified-version.js'
import { claudeCodeAdapterId } from '../contract.js'
import {
  claudeEnvironmentValue,
  ClaudeCodeLaunchError,
  executeClaude,
  resolveClaudeEntry as resolveEntry,
  resolveClaudeLaunch,
  type ClaudeCodeLaunch,
} from './launch.js'

export const claudeCommand = (environment: NodeJS.ProcessEnv = process.env) =>
  claudeEnvironmentValue(environment, 'ICODE_CLAUDE_COMMAND') ?? 'claude'

export function resolveClaudeEntry(command = claudeCommand(), environment: NodeJS.ProcessEnv = process.env) {
  return resolveEntry(command, environment)
}

function expandTilde(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

export function userHome(environment: NodeJS.ProcessEnv = process.env): string {
  const override = process.platform === 'win32'
    ? claudeEnvironmentValue(environment, 'USERPROFILE') ?? claudeEnvironmentValue(environment, 'HOME')
    : claudeEnvironmentValue(environment, 'HOME')
  return override?.trim() || homedir()
}

export function resolveClaudeConfigRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = claudeEnvironmentValue(environment, 'CLAUDE_CONFIG_DIR')?.trim()
  const home = userHome(environment)
  if (fromEnv && fromEnv.length > 0) {
    const expanded = expandTilde(fromEnv, home)
    if (!isAbsolute(expanded)) {
      throw new Error(`CLAUDE_CONFIG_DIR 必须是绝对路径：${fromEnv}`)
    }
    return resolve(expanded)
  }
  return resolve(join(home, '.claude'))
}

export function resolveClaudeMcpFile(environment: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = claudeEnvironmentValue(environment, 'CLAUDE_CONFIG_DIR')?.trim()
  if (fromEnv && fromEnv.length > 0) {
    return join(resolveClaudeConfigRoot(environment), '.claude.json')
  }
  return resolve(join(userHome(environment), '.claude.json'))
}

export async function inspectRegularDirectory(path: string): Promise<'directory' | 'absent'> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`Claude Code 目录必须是普通目录，不支持符号链接：${path}`)
    }
    return 'directory'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
}

export function mergeClaudeEnvironment(environment: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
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
  if (code === 'EACCES' || code === 'EPERM') return `无法访问 Claude Code 启动入口：${entry}。请检查文件访问和执行权限。`
  if (error instanceof ClaudeCodeLaunchError) {
    if (error.reason === 'missing-node') return `Claude Code 入口需要 Node.js，但未找到 node.exe：${entry}。请将 Node 安装目录加入 PATH。${environmentRetry()}`
    if (error.reason === 'unsupported-shim') return `Claude Code 启动脚本格式不受支持：${entry}。请使用标准安装生成的可执行文件或 npm .cmd 入口。`
    return `Claude Code 启动入口与安装包信息不一致：${entry}。请通过原安装渠道修复安装。`
  }
  if (code === 'ENOENT') return `Claude Code 安装文件缺失：${entry}。请通过原安装渠道修复安装。`
  if (error instanceof SyntaxError) return `Claude Code 安装包信息格式无效：${entry}。请通过原安装渠道修复安装。`
  return `Claude Code 启动入口校验失败：${entry}。`
}

export interface ClaudeCodeProbeResult {
  provider: AgentToolState
  entry?: string
  target?: string
  configRoot: string
  mcpFile: string
  launch?: ClaudeCodeLaunch
}

export async function probeClaudeCode(environment: NodeJS.ProcessEnv = process.env): Promise<ClaudeCodeProbeResult> {
  const command = claudeCommand(environment)
  const configRoot = resolveClaudeConfigRoot(environment)
  const mcpFile = resolveClaudeMcpFile(environment)
  const base = { id: claudeCodeAdapterId, name: 'Claude Code', icon: 'terminal', capabilities: ['agent.run', 'project.edit'] }
  const failure = (phase: string, error: unknown) =>
    `Claude Code ${phase} failed (${(error as NodeJS.ErrnoException)?.code ?? (error instanceof ClaudeCodeLaunchError ? error.reason : 'invalid entry')}): ${error instanceof Error ? error.message : String(error)}`
  let resolved: Awaited<ReturnType<typeof resolveClaudeEntry>>
  try {
    resolved = await resolveClaudeEntry(command, environment)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const hint = claudeEnvironmentValue(environment, 'ICODE_CLAUDE_COMMAND') !== undefined
        ? `未找到 ICODE_CLAUDE_COMMAND 指定的 Claude Code 入口：${command}。请更正入口完整路径，或移除该变量后通过 PATH 查找。`
        : '未找到 Claude Code（claude）。未安装请先安装 Claude Code CLI；已安装可将目录加入 PATH，或通过 ICODE_CLAUDE_COMMAND 指定入口完整路径。'
      return { configRoot, mcpFile, provider: { ...base, detected: false, health: 'unavailable', lastError: hint + environmentRetry() } }
    }
    return {
      configRoot,
      mcpFile,
      provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(command, error)}详情：${failure('entry resolution', error)}` },
    }
  }
  let launch: ClaudeCodeLaunch
  try {
    launch = await resolveClaudeLaunch(resolved.entry, resolved.target, environment)
  } catch (error) {
    return {
      ...resolved,
      configRoot,
      mcpFile,
      provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(resolved.entry, error)}详情：${failure('launcher resolution', error)}` },
    }
  }
  const probeEnv: NodeJS.ProcessEnv = launch.env ? mergeClaudeEnvironment(environment, launch.env) : environment
  const provider = await new CommandAgentToolProvider({
    ...base,
    command: launch.command,
    args: launch.args,
    timeoutMs: 15_000,
    environment: probeEnv,
    execute: executeClaude,
  }).probe()
  if (provider.health !== 'healthy') {
    return {
      ...resolved,
      configRoot,
      mcpFile,
      launch,
      provider: {
        ...provider,
        detected: true,
        health: 'critical',
        lastError: `Claude Code 启动或版本检测失败：${resolved.entry}。请检查安装状态；若选错了安装，可通过 ICODE_CLAUDE_COMMAND 指定正确入口。`,
      },
    }
  }
  if (!provider.version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(provider.version)) {
    return {
      ...resolved,
      configRoot,
      mcpFile,
      launch,
      provider: {
        ...provider,
        health: 'critical',
        lastError: `Claude Code 未返回有效版本：${resolved.entry}。请确认该入口属于 Claude Code 且安装完整。`,
      },
    }
  }
  if (isVerifiedClaudeCodeVersion(provider.version)) provider.capabilities.push('agent.files')
  if ((await resolveClaudeLaunch(resolved.entry, await realpath(resolved.entry), environment)).binding !== launch.binding) {
    throw new Error('Claude Code installation changed during version probe')
  }
  return { provider, ...resolved, configRoot, mcpFile, launch }
}

export interface ClaudeCodeRuntimeInspection {
  configRoot: string
  mcpFile: string
  version: string
  entry: string
  target: string
  launch: ClaudeCodeLaunch
  launchBinding: string
}

export async function inspectClaudeRuntime(environment: NodeJS.ProcessEnv = process.env): Promise<ClaudeCodeRuntimeInspection> {
  const identity = await probeClaudeCode(environment)
  if (identity.provider.health !== 'healthy' || !identity.entry || !identity.target || !identity.launch || !identity.provider.version) {
    throw new Error(identity.provider.lastError ?? 'Claude Code is unavailable')
  }
  await inspectRegularDirectory(identity.configRoot)
  return {
    configRoot: identity.configRoot,
    mcpFile: identity.mcpFile,
    version: identity.provider.version,
    entry: identity.entry,
    target: identity.target,
    launch: identity.launch,
    launchBinding: identity.launch.binding,
  }
}
