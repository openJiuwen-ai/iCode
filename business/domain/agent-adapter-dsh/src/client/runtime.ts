// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { remoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { isVerifiedDshVersion } from '../shared/verified-version.js'
import { dshEnvironmentValue, DshLaunchError, executeDsh, resolveDshEntry as resolveEntry, resolveDshLaunch, type DshLaunch } from './launch.js'

export const dshCommand = (environment: NodeJS.ProcessEnv = process.env) => dshEnvironmentValue(environment, 'ICODE_DSH_COMMAND') ?? 'dsh'

export function resolveDshEntry(command = dshCommand(), environment: NodeJS.ProcessEnv = process.env) {
  return resolveEntry(command, environment)
}

function expandTilde(path: string, home: string): string {
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2))
  return path
}

function userHome(environment: NodeJS.ProcessEnv): string {
  const override = process.platform === 'win32'
    ? dshEnvironmentValue(environment, 'USERPROFILE') ?? dshEnvironmentValue(environment, 'HOME')
    : dshEnvironmentValue(environment, 'HOME')
  return override?.trim() || homedir()
}

export function resolveDshHome(environment: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = dshEnvironmentValue(environment, 'DSH_HOME')?.trim()
  const home = userHome(environment)
  return resolve(expandTilde(fromEnv && fromEnv.length > 0 ? fromEnv : join(home, '.dsh'), home))
}

export function resolveAgentsHome(environment: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = dshEnvironmentValue(environment, 'DSH_AGENTS_HOME')?.trim()
  const home = userHome(environment)
  return resolve(expandTilde(fromEnv && fromEnv.length > 0 ? fromEnv : join(home, '.agents'), home))
}

export async function inspectRegularDirectory(path: string): Promise<'directory' | 'absent'> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`DeepSeek Harness directory must be a regular directory: ${path}`)
    }
    return 'directory'
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent'
    throw error
  }
}

export function mergeDshEnvironment(environment: NodeJS.ProcessEnv, overrides: Record<string, string>): NodeJS.ProcessEnv {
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

const environmentRetry = () => remoteTools() || process.platform === 'win32' ? '修改后重新查找。' : '修改后重启 Teams，再重新查找。'

function launchFailure(entry: string, error: unknown) {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'EACCES' || code === 'EPERM') return `无法访问 DeepSeek Harness 启动入口：${entry}。请检查文件访问和执行权限。`
  if (error instanceof DshLaunchError) {
    if (process.platform === 'linux') {
      if (error.reason === 'unsupported-shim') return '仅找到 Windows npm 启动脚本，请安装 Linux 版 DSH 或通过 ICODE_DSH_COMMAND 指定 Linux 入口。'
      if (error.reason === 'missing-node' || error.reason === 'missing-runtime') return `DeepSeek Harness 的 Node.js 缺失或版本不匹配：${entry}。请检查安装目录中的 node 和 PATH。`
    }
    if (error.reason === 'missing-node') return `DeepSeek Harness 入口需要 Node.js，但未找到 node.exe：${entry}。未安装请先安装 Node.js；已安装请将 Node 安装目录加入 PATH。${environmentRetry()}`
    if (error.reason === 'missing-runtime') return `DeepSeek Harness Desktop 运行时文件缺失：${entry}。请重新安装或通过 Desktop「Manage dsh Command」修复命令。`
    if (error.reason === 'unsupported-shim') return `DeepSeek Harness 启动脚本格式不受支持：${entry}。请使用标准 npm 安装或 Desktop 注册生成的 .cmd 入口。`
    return `DeepSeek Harness 启动入口与安装包信息不一致：${entry}。请通过原安装渠道修复安装。`
  }
  if (code === 'ENOENT') return `DeepSeek Harness 安装文件缺失：${entry}。请通过原安装渠道修复安装。`
  if (error instanceof SyntaxError) return `DeepSeek Harness 安装包信息格式无效：${entry}。请通过原安装渠道修复安装。`
  return `DeepSeek Harness 启动入口校验失败：${entry}。`
}

export interface DshProbeResult {
  provider: AgentToolState
  entry?: string
  target?: string
  home: string
  launch?: DshLaunch
}

const pendingProbes = new Map<string, Promise<DshProbeResult>>()
export async function probeDsh(environment: NodeJS.ProcessEnv = process.env): Promise<DshProbeResult> {
  const snapshot = { ...environment }
  const key = JSON.stringify(Object.entries(snapshot).sort(([a], [b]) => a.localeCompare(b)))
  let pending = pendingProbes.get(key)
  if (!pending) {
    pending = probeDshOnce(snapshot).finally(() => { if (pendingProbes.get(key) === pending) pendingProbes.delete(key) })
    pendingProbes.set(key, pending)
  }
  return structuredClone(await pending)
}

async function probeDshOnce(environment: NodeJS.ProcessEnv): Promise<DshProbeResult> {
  const command = dshCommand(environment)
  const home = resolveDshHome(environment)
  const base = { id: 'dsh', name: 'DeepSeek Harness', icon: 'terminal', capabilities: ['agent.run', 'project.edit'] }
  const failure = (phase: string, error: unknown) => `DeepSeek Harness ${phase} failed (${(error as NodeJS.ErrnoException)?.code ?? (error instanceof DshLaunchError ? error.reason : 'invalid entry')}): ${error instanceof Error ? error.message : String(error)}`
  let resolved: Awaited<ReturnType<typeof resolveDshEntry>>
  try { resolved = await resolveDshEntry(command, environment) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const hint = dshEnvironmentValue(environment, 'ICODE_DSH_COMMAND') !== undefined
        ? `未找到 ICODE_DSH_COMMAND 指定的 DeepSeek Harness 入口：${command}。请更正入口完整路径，或移除该变量后通过 PATH 查找。`
        : '未找到 DeepSeek Harness（dsh）。未安装请先安装 @deepseek-ai/dsh 或通过 Desktop 注册 dsh 命令；已安装可将目录加入 PATH，或通过 ICODE_DSH_COMMAND 指定入口完整路径。'
      return { home, provider: { ...base, detected: false, health: 'unavailable', lastError: hint + environmentRetry() } }
    }
    return { home, provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(command, error)}详情：${failure('entry resolution', error)}` } }
  }
  let launch: DshLaunch
  try { launch = await resolveDshLaunch(resolved.entry, resolved.target, environment) }
  catch (error) {
    return { ...resolved, home, provider: { ...base, detected: true, health: 'critical', lastError: `${launchFailure(resolved.entry, error)}详情：${failure('launcher resolution', error)}` } }
  }
  const probeEnv: NodeJS.ProcessEnv = launch.env ? mergeDshEnvironment(environment, launch.env) : environment
  const provider = await new CommandAgentToolProvider({ ...base, command: launch.command, args: launch.args, environment: probeEnv, execute: executeDsh }).probe()
  if (provider.health !== 'healthy') {
    return {
      ...resolved,
      home,
      launch,
      provider: {
        ...provider,
        detected: true,
        health: 'critical',
        lastError: `DeepSeek Harness 启动或版本检测失败：${resolved.entry}。请检查下方错误；若选错了安装，可通过 ICODE_DSH_COMMAND 指定正确入口。详情：DeepSeek Harness version probe failed: ${provider.lastError}`,
      },
    }
  }
  if (!provider.version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(provider.version)) {
    return {
      ...resolved,
      home,
      launch,
      provider: {
        ...provider,
        health: 'critical',
        lastError: `DeepSeek Harness 未返回有效版本：${resolved.entry}。请确认该入口属于 DeepSeek Harness 且安装完整。详情：CLI did not report a native version`,
      },
    }
  }
  if (isVerifiedDshVersion(provider.version)) provider.capabilities.push('agent.files')
  if ((await resolveDshLaunch(resolved.entry, await realpath(resolved.entry), environment)).binding !== launch.binding) {
    throw new Error('DeepSeek Harness installation changed during version probe')
  }
  return { provider, ...resolved, home, launch }
}

export interface DshRuntimeInspection {
  root: string
  agentsHome: string
  version: string
  entry: string
  target: string
  launch: DshLaunch
  launchBinding: string
}

export async function inspectDshRuntime(environment: NodeJS.ProcessEnv = process.env): Promise<DshRuntimeInspection> {
  const identity = await probeDsh(environment)
  if (identity.provider.health !== 'healthy' || !identity.entry || !identity.target || !identity.launch || !identity.provider.version) {
    throw new Error(identity.provider.lastError ?? 'DeepSeek Harness is unavailable')
  }
  await inspectRegularDirectory(identity.home)
  const agentsHome = resolveAgentsHome(environment)
  return {
    root: identity.home,
    agentsHome,
    version: identity.provider.version,
    entry: identity.entry,
    target: identity.target,
    launch: identity.launch,
    launchBinding: identity.launch.binding,
  }
}

const safeProfileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export async function dumpDshConfigIsolated(
  runtime: DshRuntimeInspection,
  profile: string,
  environment: NodeJS.ProcessEnv = process.env,
  options?: { stagedHomePatch?: string },
): Promise<string> {
  if (!safeProfileName.test(profile)) throw new Error('Invalid DeepSeek Harness profile name')
  if (profile.toLowerCase() === 'desktop') throw new Error('DeepSeek Harness CLI 拒绝导出保留的 desktop Profile 生效配置')
  const tempHome = await mkdtemp(join(tmpdir(), 'icode-dsh-dump-'))
  try {
    const copyIfPresent = async (source: string, destination: string) => {
      try {
        const info = await lstat(source)
        if (info.isSymbolicLink() || !info.isFile() || info.size > 512 * 1024) throw new Error(`Unsupported DeepSeek Harness config file: ${source}`)
        await writeFile(destination, await readFile(source))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (options?.stagedHomePatch !== undefined) {
      await writeFile(join(tempHome, 'cordis.patch.yml'), options.stagedHomePatch, 'utf8')
    } else {
      await copyIfPresent(join(runtime.root, 'cordis.patch.yml'), join(tempHome, 'cordis.patch.yml'))
    }
    const sourceProfileDir = join(runtime.root, 'profiles', profile)
    if (await inspectRegularDirectory(sourceProfileDir) === 'directory') {
      const targetProfileDir = join(tempHome, 'profiles', profile)
      await mkdir(targetProfileDir, { recursive: true })
      await copyIfPresent(join(sourceProfileDir, 'package.json'), join(targetProfileDir, 'package.json'))
      await copyIfPresent(join(sourceProfileDir, 'cordis.patch.yml'), join(targetProfileDir, 'cordis.patch.yml'))
    }
    const latest = await resolveDshLaunch(runtime.entry, await realpath(runtime.entry), environment)
    if (latest.binding !== runtime.launchBinding) throw new Error('DeepSeek Harness installation changed before config observation')
    const dumpEnv = mergeDshEnvironment(environment, { ...(runtime.launch.env ?? {}), DSH_HOME: tempHome })
    const { stdout } = await executeDsh(runtime.launch.command, [...runtime.launch.args, '--profile', profile, '--dump-config'], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: dumpEnv,
    })
    return stdout
  } finally {
    await rm(tempHome, { recursive: true, force: true })
  }
}
