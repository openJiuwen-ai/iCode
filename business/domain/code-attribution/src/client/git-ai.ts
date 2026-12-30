// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { mkdtemp, readFile, readlink, realpath, rm, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { GitAiInstallerConfig } from '../contract.js'
import { checkedGitAiInstallerResponse, checkedGitAiInstallerUrl, platformOf } from '../git-ai-installer.js'
import { managedInvoke, type ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { SERVER_COMPONENT_ID } from './client-runtime.js'

export interface GitAiExecutable {
  executable: string
  version: string
}

export interface GitAiDetection {
  found?: GitAiExecutable
  detail?: string
}

export interface GitAiInstallExecution {
  ok: boolean
  detail?: string
}

export interface GitAiUninstallExecution {
  removed: boolean
  detail?: string
}

export interface GitAiPlatformLayout {
  executableName: string
  shimName: string
}

export function gitAiPlatformLayout(platform: NodeJS.Platform): GitAiPlatformLayout {
  return platform === 'win32'
    ? { executableName: 'git-ai.exe', shimName: 'git.exe' }
    : { executableName: 'git-ai', shimName: 'git' }
}

const INSTALL_TIMEOUT_MS = 5 * 60_000
const PROBE_TIMEOUT_MS = 5_000
const MAX_INSTALLER_BYTES = 2 * 1024 * 1024

const environment = (name: string): string | undefined => {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

function parseVersion(output: string): string | undefined {
  return /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/.exec(output)?.[0]
}

function executableCandidates(): string[] {
  const names = [gitAiPlatformLayout(process.platform).executableName]
  const explicit = environment('ICODE_GIT_AI_BIN')
  if (explicit !== undefined) return [explicit]
  const candidates: string[] = []
  candidates.push(join(homedir(), '.git-ai', 'bin', names[0]!))
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!directory) continue
    for (const name of names) candidates.push(join(directory, name))
  }
  return [...new Set(candidates)]
}

function executableFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

async function probeExecutable(executable: string): Promise<GitAiExecutable | { reason: string }> {
  try {
    const stdout = await run(executable, ['--version'], PROBE_TIMEOUT_MS)
    const version = parseVersion(stdout)
    return version === undefined
      ? { reason: `${executable} --version 的输出里没有版本号` }
      : { executable, version }
  } catch (error) {
    return { reason: `${executable} --version 执行失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function detectGitAi(): Promise<GitAiDetection> {
  const explicit = environment('ICODE_GIT_AI_BIN')
  const candidates = executableCandidates()
  const failures: string[] = []
  for (const candidate of candidates) {
    if (!executableFile(candidate)) {
      if (explicit !== undefined && candidate === explicit) failures.push(`${candidate} 不存在或不是文件`)
      continue
    }
    const probed = await probeExecutable(candidate)
    if ('executable' in probed) return { found: probed }
    failures.push(probed.reason)
  }
  return { detail: failures.length ? failures.slice(0, 3).join('；') : '未找到 git-ai 可执行文件（已检查官方安装位置与 PATH）' }
}

async function run(executable: string, args: string[], timeout: number, cwd?: string): Promise<string> {
  return await new Promise<string>((resolveRun, reject) => {
    execFile(executable, args, {
      cwd,
      timeout,
      windowsHide: true,
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1' },
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim() || stdout.trim() || error.message
        reject(new Error(detail.slice(0, 2_000)))
        return
      }
      resolveRun([stdout, stderr].filter(value => value.trim()).join('\n'))
    })
  })
}

async function readInstaller(url: URL): Promise<{ path: string; cleanup: () => Promise<void> }> {
  if (url.protocol === 'file:') {
    const path = fileURLToPath(url)
    if (!executableFile(path)) throw new Error(`安装脚本不存在或不是文件：${path}`)
    return { path, cleanup: async () => {} }
  }
  const directory = await mkdtemp(join(tmpdir(), 'icode-git-ai-install-'))
  const path = join(directory, process.platform === 'win32' ? 'install.ps1' : 'install.sh')
  const cleanup = async () => await rm(directory, { recursive: true, force: true })
  try {
    if (process.platform === 'win32') {
      await run('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-Command', `Invoke-WebRequest -UseBasicParsing -Uri '${url.href.replaceAll("'", "''")}' -OutFile '${path.replaceAll("'", "''")}'`,
      ], 60_000)
    } else {
      const download = async (executable: string, args: string[]) => await run(executable, args, 60_000)
      try {
        await download('curl', ['-fsSL', '--max-filesize', String(MAX_INSTALLER_BYTES), url.href, '-o', path])
      } catch (curlError) {
        try {
          await download('wget', ['-q', '-O', path, url.href])
        } catch (wgetError) {
          throw new Error(`下载安装脚本失败：curl（${errorText(curlError)}）；wget（${errorText(wgetError)}）`)
        }
      }
    }
    const size = statSync(path).size
    if (size <= 0 || size > MAX_INSTALLER_BYTES) throw new Error(`安装脚本大小非法：${size} 字节（上限 ${MAX_INSTALLER_BYTES}）`)
    return { path, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

export async function readGitAiInstallConfig(call: ManagedCall | undefined): Promise<GitAiInstallerConfig> {
  const platform = platformOf(process.platform)
  if (platform === undefined) {
    return { profile: 'external', available: false, detail: `当前操作系统不支持自动安装 Git AI：${process.platform}` }
  }
  if (!call) return { profile: 'external', available: false, detail: '无法读取服务端安装脚本配置：宿主未提供受管调用通道（hostApi 5）' }
  try {
    const response = await managedInvoke(call, SERVER_COMPONENT_ID, {
      action: 'gitAi.installer',
      platform,
    })
    return checkedGitAiInstallerResponse(response)
  } catch (error) {
    return { profile: 'external', available: false, detail: `无法读取服务端安装脚本配置：${errorText(error)}` }
  }
}

export const POSIX_INSTALLER_INTERPRETERS = ['bash', '/bin/sh'] as const

export function posixInstallerCommands(scriptPath: string): Array<{ command: string; args: string[] }> {
  return POSIX_INSTALLER_INTERPRETERS.map(command => ({ command, args: [scriptPath] }))
}

async function runPosixInstaller(scriptPath: string): Promise<string> {
  for (const candidate of posixInstallerCommands(scriptPath)) {
    try {
      await run(candidate.command, ['-c', ':'], PROBE_TIMEOUT_MS)
    } catch {
      continue
    }
    return await run(candidate.command, candidate.args, INSTALL_TIMEOUT_MS)
  }
  throw new Error('找不到可执行 POSIX 安装脚本的解释器（bash 或 /bin/sh）')
}

export async function installGitAi(config: GitAiInstallerConfig): Promise<GitAiInstallExecution> {
  if (!config.available || config.scriptUrl === undefined) return { ok: false, detail: config.detail ?? '安装脚本不可用' }
  const invalid = checkedGitAiInstallerUrl(config.scriptUrl)
  if (invalid !== undefined) return { ok: false, detail: invalid }
  let installer: { path: string; cleanup: () => Promise<void> } | undefined
  try {
    installer = await readInstaller(new URL(config.scriptUrl))
    const output = process.platform === 'win32'
      ? await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installer.path], INSTALL_TIMEOUT_MS)
      : await runPosixInstaller(installer.path)
    return { ok: true, ...(output.trim() ? { detail: output.trim().slice(-2_000) } : {}) }
  } catch (error) {
    return { ok: false, detail: errorText(error) }
  } finally {
    await installer?.cleanup()
  }
}

const EXECUTABLE_UNLINK_TIMEOUT_MS = 5_000
const EXECUTABLE_UNLINK_DELAY_MS = 100

export interface UnlinkRetryOptions {
  remove?: (path: string) => Promise<void>
  platform?: NodeJS.Platform
  timeoutMs?: number
  delayMs?: number
}

export async function unlinkWithTransientLockRetry(path: string, options: UnlinkRetryOptions = {}): Promise<void> {
  const remove = options.remove ?? unlink
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? EXECUTABLE_UNLINK_TIMEOUT_MS
  const delayMs = options.delayMs ?? EXECUTABLE_UNLINK_DELAY_MS
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      await remove(path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= deadline) throw error
      await delay(delayMs)
    }
  }
}

export async function uninstallGitAi(
  executable: string,
  homeDirectory = homedir(),
  execute: typeof run = run,
  platform: NodeJS.Platform = process.platform,
  remove: (path: string, options: UnlinkRetryOptions) => Promise<void> = (path, options) => unlinkWithTransientLockRetry(path, options),
): Promise<GitAiUninstallExecution> {
  const layout = gitAiPlatformLayout(platform)
  const installedPath = join(homeDirectory, '.git-ai', 'bin', layout.executableName)
  try {
    const actualPath = await realpath(executable)
    const expectedPath = join(await realpath(homeDirectory), '.git-ai', 'bin', layout.executableName)
    if (relative(expectedPath, actualPath) !== '' || relative(expectedPath, await realpath(installedPath)) !== '') {
      return { removed: false, detail: '请使用该 Git AI 安装来源的卸载工具卸载：' + executable }
    }

    const integrationOutput = await execute(executable, ['uninstall-hooks', '--dry-run=false'], INSTALL_TIMEOUT_MS)
    if (/\b(?:failed to remove hooks|error checking|error uninstalling extras)\b/i.test(integrationOutput)) {
      return { removed: false, detail: integrationOutput.trim().slice(-2_000) || 'Git AI 的 Agent Hook 清理失败' }
    }

    const status = JSON.parse(await execute(executable, ['daemon', 'status', '--repo', tmpdir()], PROBE_TIMEOUT_MS))
    if (typeof status.daemon_running !== 'boolean') throw new Error('无法确认 Git AI 后台服务状态')
    if (status.daemon_running) await execute(executable, ['daemon', 'shutdown'], 15_000)

    const shim = join(dirname(installedPath), layout.shimName)
    const links = [join(homeDirectory, '.local', 'bin', 'git-ai'), shim]
    for (const link of links) {
      const info = lstatSync(link, { throwIfNoEntry: false })
      if (info?.isSymbolicLink()) {
        const target = resolve(dirname(link), await readlink(link))
        if (relative(target, installedPath) === '') await remove(link, { platform })
      } else if (link === shim && info?.isFile() && platform === 'win32') {
        const [wrapper, binary] = await Promise.all([readFile(shim), readFile(installedPath)])
        if (wrapper.equals(binary)) await remove(shim, { platform })
        else throw new Error('Git 包装程序内容有变化，请核对：' + shim)
      }
    }
    await remove(installedPath, { platform })
    return { removed: true }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    const occupied = platform === 'win32' && (code === 'EPERM' || code === 'EBUSY')
    return {
      removed: false,
      detail: occupied
        ? `${errorText(error)}；Git AI 后台服务或其它进程仍占用该文件，请确认 git-ai bg shutdown 已生效或关闭相关进程后重试`
        : errorText(error),
    }
  }
}
