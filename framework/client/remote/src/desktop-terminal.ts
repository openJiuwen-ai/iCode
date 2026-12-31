// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type {
  RemoteDesktopLaunchRequest,
  RemoteDesktopTerminalList,
} from '../../../shared/plugin-contracts/remote-delegation.js'
import type { DelegationDesktopHandlers } from './delegation-router.js'
import type { SshInteractiveCommand, SshInteractiveCommandOptions } from './ssh-transport.js'

const TERMINAL_PREFERENCE_FILENAME = 'terminal-preference.json'
const MAC_TERMINALS = [
  { id: 'terminal', name: 'Terminal', bundle: 'Terminal.app' },
  { id: 'iterm2', name: 'iTerm2', bundle: 'iTerm.app' },
  { id: 'ghostty', name: 'Ghostty', bundle: 'Ghostty.app' },
] as const
const MAC_TERMINAL_IDS: readonly string[] = MAC_TERMINALS.map((item) => item.id)
const OTHER_TERMINAL_IDS: readonly string[] = [
  'windows-terminal-pwsh',
  'windows-terminal-pwsh-window',
  'windows-terminal-powershell',
  'windows-terminal-powershell-window',
  'pwsh',
  'powershell',
  'gnome-terminal',
  'konsole',
  'system',
]
const UNAVAILABLE_EXECUTABLE_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])
const UNICODE_QUOTE_PATTERN = /[\u2018-\u201f]/

export interface DiscoveredDesktopTerminal {
  id: string
  name: string
  path: string
  shell?: string
}

export interface DesktopTerminalFileSystem {
  stat(path: string): Promise<{ isFile(): boolean; isDirectory(): boolean }>
  access(path: string, mode: number): Promise<void>
}

export interface DesktopTerminalDispatchMeta {
  endpointId: string
  terminal: DiscoveredDesktopTerminal
  scriptPath: string
  windowsLauncherPath?: string
  sshCommand: SshInteractiveCommand
}

export interface DesktopTerminalBridgeOptions {
  dataDir: string
  preferenceDir?: string
  buildSshCommand: (
    endpointId: string,
    request: RemoteDesktopLaunchRequest,
    options?: Pick<SshInteractiveCommandOptions, 'platform' | 'sshBinary' | 'homeDir'>,
  ) => Promise<SshInteractiveCommand>
  platform?: NodeJS.Platform
  environment?: NodeJS.ProcessEnv
  homeDir?: string
  macApplicationDirectories?: string[]
  fileSystem?: DesktopTerminalFileSystem
  macTerminals?: () => Promise<DiscoveredDesktopTerminal[]>
  desktopTerminals?: () => Promise<DiscoveredDesktopTerminal[]>
  spawn?: typeof spawn
  dispatch?: (command: string, args: string[], meta: DesktopTerminalDispatchMeta) => Promise<void>
  chooseDirectory?: (initialPath: string | undefined, endpointId: string) => Promise<string | undefined>
}

export function resolveAgentManagementPreferenceDir(dataDir: string): string {
  return join(dataDir, 'plugins', 'agent-management', 'data')
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function psQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function hasControlOrUnicodeQuoteChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return UNICODE_QUOTE_PATTERN.test(value)
}

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  const exact = environment[name]
  if (exact !== undefined) return exact || undefined
  const match = Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())
  return match?.[1] || undefined
}

function windowsSystemDirectory(environment: NodeJS.ProcessEnv): string {
  const root = environmentValue(environment, 'SystemRoot') ?? environmentValue(environment, 'windir')
  if (!root) throw new Error('SystemRoot is required')
  return root
}

function desktopTerminalEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment }
  for (const key of [
    'NO_COLOR',
    'FORCE_COLOR',
    'CLICOLOR',
    'CLICOLOR_FORCE',
    'TERM',
    'COLORTERM',
    'TERM_PROGRAM',
    'TERM_PROGRAM_VERSION',
  ]) {
    delete result[key]
  }
  return result
}

async function retryWindowsTransient<T>(work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 1_000
  for (;;) {
    try {
      return await work()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || Date.now() >= deadline) {
        throw error
      }
      await delay(50)
    }
  }
}

export async function readDesktopTerminalPreference(
  preferenceDir: string,
  defaultId: string | undefined,
  supportedIds: readonly string[],
): Promise<string | undefined> {
  let raw: string
  try {
    raw = await readFile(join(preferenceDir, TERMINAL_PREFERENCE_FILENAME), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultId
    throw error
  }
  const value = JSON.parse(raw) as unknown
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || typeof (value as { terminal?: unknown }).terminal !== 'string'
    || !supportedIds.includes((value as { terminal: string }).terminal)
  ) {
    throw new Error('Invalid terminal preference; select a supported terminal')
  }
  return (value as { terminal: string }).terminal
}

export async function writeDesktopTerminalPreference(preferenceDir: string, terminal: string): Promise<void> {
  await mkdir(preferenceDir, { recursive: true, mode: 0o700 })
  const targetPath = join(preferenceDir, TERMINAL_PREFERENCE_FILENAME)
  const tempPath = join(preferenceDir, `terminal-preference-${process.pid}-${randomUUID()}.tmp`)
  const payload = JSON.stringify({ terminal })
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(payload, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await retryWindowsTransient(() => rename(tempPath, targetPath))
  } catch (error) {
    try {
      await unlink(tempPath)
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new AggregateError([error, cleanupError], `failed to persist ${targetPath} and clean up temp file`)
      }
    }
    throw error
  }
}

export async function discoverMacDesktopTerminals(
  directories?: string[],
  homeDir = homedir(),
  fileSystem: Pick<DesktopTerminalFileSystem, 'stat'> = { stat },
): Promise<DiscoveredDesktopTerminal[]> {
  const searchDirs = directories ?? ['/System/Applications/Utilities', '/Applications', join(homeDir, 'Applications')]
  const found: DiscoveredDesktopTerminal[] = []
  for (const terminal of MAC_TERMINALS) {
    for (const directory of searchDirs) {
      const candidatePath = join(directory, terminal.bundle)
      try {
        if ((await fileSystem.stat(candidatePath)).isDirectory()) {
          found.push({ id: terminal.id, name: terminal.name, path: candidatePath })
          break
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
  return found
}

async function isLaunchableExecutable(fileSystem: DesktopTerminalFileSystem, candidatePath: string): Promise<boolean> {
  try {
    if (!(await fileSystem.stat(candidatePath)).isFile()) return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!UNAVAILABLE_EXECUTABLE_CODES.has(code ?? '')) throw error
  }
  try {
    await fileSystem.access(candidatePath, constants.X_OK)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (UNAVAILABLE_EXECUTABLE_CODES.has(code ?? '')) return false
    throw error
  }
}

export async function discoverNonMacDesktopTerminals(
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  fileSystem: DesktopTerminalFileSystem = { stat, access },
): Promise<DiscoveredDesktopTerminal[]> {
  const findExecutable = async (name: string): Promise<string | undefined> => {
    const directories = (environmentValue(environment, 'PATH') ?? '')
      .split(platform === 'win32' ? ';' : ':')
      .filter(Boolean)
    const known = platform === 'win32'
      ? [
          join(environmentValue(environment, 'LOCALAPPDATA') ?? join(homeDir, 'AppData', 'Local'), 'Microsoft', 'WindowsApps'),
          join(windowsSystemDirectory(environment), 'System32', 'WindowsPowerShell', 'v1.0'),
        ]
      : []
    for (const directory of [...new Set([...directories, ...known])]) {
      const candidatePath = join(directory, name)
      if (await isLaunchableExecutable(fileSystem, candidatePath)) return candidatePath
    }
    return undefined
  }

  const found: DiscoveredDesktopTerminal[] = []
  if (platform === 'win32') {
    const wt = await findExecutable('wt.exe')
    for (const [id, name, binary] of [
      ['pwsh', 'PowerShell 7', 'pwsh.exe'],
      ['powershell', 'Windows PowerShell', 'powershell.exe'],
    ] as const) {
      const shell = await findExecutable(binary)
      if (!shell) continue
      if (wt) {
        found.push({ id: `windows-terminal-${id}`, name: `Windows Terminal · ${name}（新标签页）`, path: wt, shell })
        found.push({ id: `windows-terminal-${id}-window`, name: `Windows Terminal · ${name}（新窗口）`, path: wt, shell })
      } else {
        found.push({ id, name: `${name}（系统默认终端）`, path: shell })
      }
    }
  } else if (platform === 'linux' && (environment.DISPLAY || environment.WAYLAND_DISPLAY)) {
    for (const [id, name, binary] of [
      ['system', '系统终端', 'x-terminal-emulator'],
      ['gnome-terminal', 'GNOME Terminal', 'gnome-terminal'],
      ['konsole', 'Konsole', 'konsole'],
    ] as const) {
      const candidatePath = await findExecutable(binary)
      if (candidatePath) found.push({ id, name, path: candidatePath })
    }
  }
  return found
}

export function terminalSupportsTrueColor(terminalId: string): boolean {
  return terminalId !== 'terminal'
}

export function buildMacTerminalAppleScriptArgs(
  terminal: { id: string; path: string },
  scriptPath: string,
  localCwd: string,
): string[] {
  const appleString = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
  const shellCommand = shQuote(scriptPath)
  if (terminal.id === 'ghostty') {
    return ['-e', `tell application ${appleString(terminal.path)}
activate
set cfg to new surface configuration
set initial working directory of cfg to ${appleString(localCwd)}
set command of cfg to ${appleString(shellCommand)}
if (count of windows) > 0 then
  set agentTab to new tab in front window with configuration cfg
  select tab agentTab
  focus (focused terminal of agentTab)
  activate window (front window)
else
  set agentWindow to new window with configuration cfg
  activate window agentWindow
end if
end tell`]
  }
  if (terminal.id === 'iterm2') {
    return ['-e', `tell application ${appleString(terminal.path)}
activate
if (count of windows) > 0 then
  tell current window
    set agentTab to create tab with default profile command ${appleString(shellCommand)}
    select agentTab
  end tell
else
  create window with default profile command ${appleString(shellCommand)}
end if
end tell`]
  }
  if (terminal.id === 'terminal') {
    return ['-e', `tell application ${appleString(terminal.path)}
do script ${appleString(shellCommand)}
activate
end tell`]
  }
  throw new Error(`Unsupported macOS terminal: ${terminal.id}`)
}

export function buildWindowsPowerShellArgs(scriptPath: string): string[] {
  const invocation = `& ${psQuote(scriptPath)}`
  return ['-NoExit', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(invocation, 'utf16le').toString('base64')]
}

export function buildWindowsTerminalCmdLauncher(shell: string, scriptPath: string): string {
  if (!shell || shell.includes('\0') || /[\r\n"]/.test(shell)) {
    throw new Error('Windows Terminal shell is invalid')
  }
  const shellArgs = buildWindowsPowerShellArgs(scriptPath)
  const utf8Prefix = [...shell].some((ch) => ch.charCodeAt(0) > 0x7f) ? 'chcp 65001 >nul\r\n' : ''
  return `@echo off\r\n${utf8Prefix}"${shell.replaceAll('%', '%%')}" ${shellArgs.join(' ')}\r\n`
}

export function buildNonMacTerminalLaunchPlan(
  terminal: DiscoveredDesktopTerminal,
  scriptPath: string,
  localCwd: string,
  windowsLauncherPath?: string,
): { command: string; args: string[]; waitForExit: 'shell-execute' | true | false } {
  if (terminal.id.startsWith('windows-terminal-') || terminal.id === 'pwsh' || terminal.id === 'powershell') {
    const isWindowsTerminal = terminal.id.startsWith('windows-terminal-')
    const command = /^([a-zA-Z]:|[\\/])/.test(terminal.path)
      ? terminal.path
      : isWindowsTerminal
        ? 'wt.exe'
        : terminal.id === 'powershell'
          ? 'powershell.exe'
          : 'pwsh.exe'
    if (isWindowsTerminal) {
      if (!terminal.shell) throw new Error('Windows Terminal shell is unavailable')
      if (!windowsLauncherPath) throw new Error('Windows Terminal launcher script is unavailable')
      const targetWindow = terminal.id.endsWith('-window') ? 'new' : '0'
      return {
        command,
        args: ['-w', targetWindow, 'new-tab', windowsLauncherPath.replaceAll(';', '\\;')],
        waitForExit: 'shell-execute',
      }
    }
    return { command, args: buildWindowsPowerShellArgs(scriptPath), waitForExit: 'shell-execute' }
  }
  if (terminal.id === 'gnome-terminal') {
    return { command: terminal.path, args: ['--tab', '--working-directory', localCwd, '--', scriptPath], waitForExit: true }
  }
  if (terminal.id === 'konsole') {
    return { command: terminal.path, args: ['--new-tab', '--workdir', localCwd, '-e', scriptPath], waitForExit: false }
  }
  if (terminal.id === 'system') {
    return { command: terminal.path, args: ['-e', scriptPath], waitForExit: false }
  }
  throw new Error(`Unsupported desktop terminal: ${terminal.id}`)
}

export function buildPosixSshLaunchScript(sshCommand: SshInteractiveCommand): string {
  const argv = [sshCommand.command, ...sshCommand.args]
  for (const token of argv) {
    if (hasControlOrUnicodeQuoteChars(token)) {
      throw new Error('SSH launch command contains unsafe control or Unicode quote characters')
    }
  }
  return [
    '#!/bin/sh',
    'unset NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE',
    'case "${TERM:-}" in',
    "  ''|dumb|xterm-ghostty|ghostty|xterm-kitty|kitty|wezterm|alacritty|foot|foot-extra|rio)",
    '    export TERM=xterm-256color',
    '    ;;',
    'esac',
    `exec ${argv.map(shQuote).join(' ')}`,
    '',
  ].join('\n')
}

export function buildWindowsSshLaunchScript(sshCommand: SshInteractiveCommand): string {
  const argv = [sshCommand.command, ...sshCommand.args]
  for (const token of argv) {
    if (hasControlOrUnicodeQuoteChars(token)) {
      throw new Error('SSH launch command contains unsafe control or Unicode quote characters')
    }
  }
  return `& ${argv.map(psQuote).join(' ')}\n`
}

async function spawnDesktopTerminal(
  command: string,
  args: string[],
  waitForExit: 'shell-execute' | true | false,
  launchEnvironment: NodeJS.ProcessEnv,
  spawnImpl: typeof spawn,
): Promise<void> {
  await new Promise<void>((resolveLaunch, reject) => {
    let stderr = ''
    if (waitForExit === 'shell-execute') {
      const quote = (value: string) => /[\s;=%^&|<>()"']/.test(value)
        ? `"${value.replaceAll('"', '""')}"`.replaceAll('%', '%%')
        : value
      const commandLine = [quote(command), ...args.map(quote)].join(' ')
      const child = spawnImpl(commandLine, [], {
        detached: true,
        stdio: 'ignore',
        shell: true,
        windowsHide: false,
        env: desktopTerminalEnvironment(launchEnvironment),
      })
      let settled = false
      let unconfirmed: unknown
      const fail = (error: Error) => {
        if (!settled) {
          settled = true
          clearInterval(timer)
          reject(error)
        }
      }
      const succeed = () => {
        if (!settled) {
          settled = true
          clearInterval(timer)
          resolveLaunch()
        }
      }
      const confirm = () => {
        if (child.pid === undefined) return
        try {
          process.kill(child.pid, 0)
          succeed()
        } catch (error) {
          if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ESRCH') {
            unconfirmed = error
          }
        }
      }
      const timer = setInterval(confirm, 250)
      child.once('error', fail)
      child.once('close', (code) => {
        if (settled) return
        settled = true
        clearInterval(timer)
        if (unconfirmed !== undefined) {
          reject(unconfirmed instanceof Error ? unconfirmed : new Error(String(unconfirmed)))
          return
        }
        if (code === 0 || code === null) resolveLaunch()
        else reject(new Error(`Terminal launch failed (exit ${code})`))
      })
      if (child.pid) {
        child.unref()
        confirm()
      }
      return
    }
    const child = spawnImpl(command, args, {
      detached: true,
      stdio: waitForExit ? ['ignore', 'ignore', 'pipe'] : 'ignore',
      windowsHide: false,
      env: desktopTerminalEnvironment(launchEnvironment),
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-4096)
    })
    child.once('error', reject)
    if (waitForExit) {
      child.once('close', (code) => {
        if (code === 0) resolveLaunch()
        else reject(new Error(`Terminal launch failed (exit ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`))
      })
    } else {
      child.once('spawn', () => {
        child.unref()
        resolveLaunch()
      })
    }
  })
}

export function createDesktopTerminalBridge(options: DesktopTerminalBridgeOptions): DelegationDesktopHandlers {
  const platform = options.platform ?? process.platform
  const environment = options.environment ?? process.env
  const homeDir = options.homeDir ?? homedir()
  const preferenceDir = options.preferenceDir ?? resolveAgentManagementPreferenceDir(options.dataDir)
  const fileSystem = options.fileSystem ?? { stat, access }
  const spawnImpl = options.spawn ?? spawn

  const discoverTerminals = async (): Promise<DiscoveredDesktopTerminal[]> => {
    if (platform === 'darwin') {
      return options.macTerminals
        ? await options.macTerminals()
        : await discoverMacDesktopTerminals(options.macApplicationDirectories, homeDir, fileSystem)
    }
    return options.desktopTerminals
      ? await options.desktopTerminals()
      : await discoverNonMacDesktopTerminals(platform, environment, homeDir, fileSystem)
  }

  return {
    async listTerminals(): Promise<RemoteDesktopTerminalList> {
      let terminals: Array<{ id: string; name: string }>
      let selectedTerminal: string | undefined
      let terminalError: string | undefined
      if (platform === 'darwin') {
        terminals = (await discoverTerminals()).map(({ id, name }) => ({ id, name }))
        try {
          selectedTerminal = await readDesktopTerminalPreference(preferenceDir, 'terminal', MAC_TERMINAL_IDS)
        } catch (error) {
          terminalError = `终端偏好读取失败，请重新选择：${error instanceof Error ? error.message : String(error)}`
        }
        if (!terminalError && selectedTerminal && !terminals.some((item) => item.id === selectedTerminal)) {
          terminalError = '所选终端不可用，请重新选择终端。'
        }
      } else {
        try {
          terminals = (await discoverTerminals()).map(({ id, name }) => ({ id, name }))
        } catch (error) {
          terminals = []
          terminalError = `终端发现失败，请按启动指引手动运行：${error instanceof Error ? error.message : String(error)}`
        }
        try {
          selectedTerminal = await readDesktopTerminalPreference(preferenceDir, terminals[0]?.id, OTHER_TERMINAL_IDS)
        } catch (error) {
          terminalError ??= `终端偏好读取失败，请重新选择：${error instanceof Error ? error.message : String(error)}`
        }
        if (!terminalError && selectedTerminal && !terminals.some((item) => item.id === selectedTerminal)) {
          terminalError = '所选终端不可用，请重新选择终端。'
        }
      }
      return {
        platform,
        terminals,
        ...(selectedTerminal ? { selectedTerminal } : {}),
        ...(terminalError ? { terminalError } : {}),
      }
    },

    async selectTerminal(terminalId: string): Promise<void> {
      const terminals = await discoverTerminals()
      if (!terminals.some((item) => item.id === terminalId)) {
        throw Object.assign(new Error('Selected terminal is unavailable'), { status: 400, code: 'TERMINAL_UNAVAILABLE' })
      }
      await writeDesktopTerminalPreference(preferenceDir, terminalId)
    },

    async launchTerminal(request, context) {
      const discovered = await discoverTerminals()
      if (discovered.length === 0) {
        throw Object.assign(
          new Error('本地桌面端未检测到可用图形终端，无法启动远端 SSH 会话'),
          { status: 400, code: 'TERMINAL_UNAVAILABLE' },
        )
      }
      const supportedIds = platform === 'darwin' ? MAC_TERMINAL_IDS : OTHER_TERMINAL_IDS
      const defaultId = platform === 'darwin' ? 'terminal' : discovered[0]?.id
      const targetTerminalId = request.terminal
        ?? await readDesktopTerminalPreference(preferenceDir, defaultId, supportedIds)
      const terminal = discovered.find((item) => item.id === targetTerminalId)
      if (!terminal) {
        throw Object.assign(
          new Error('所选本地终端不可用，请重新选择终端'),
          { status: 400, code: 'TERMINAL_UNAVAILABLE' },
        )
      }

      const effectiveEnv = terminalSupportsTrueColor(terminal.id) && request.env?.COLORTERM === undefined
        ? { ...(request.env ?? {}), COLORTERM: 'truecolor' }
        : request.env
      const effectiveRequest: RemoteDesktopLaunchRequest = effectiveEnv
        ? { ...request, env: effectiveEnv }
        : request
      const sshCommand = await options.buildSshCommand(context.endpointId, effectiveRequest, { platform, homeDir })
      const launchDir = join(options.dataDir, 'remote-launch')
      await mkdir(launchDir, { recursive: true, mode: 0o700 })
      const scriptPath = join(launchDir, `remote-ssh-${randomUUID()}${platform === 'win32' ? '.ps1' : '.command'}`)

      let launchCommand: string
      let launchArgs: string[]
      let waitForExit: 'shell-execute' | true | false
      let windowsLauncherPath: string | undefined

      if (platform === 'win32') {
        const psScript = buildWindowsSshLaunchScript(sshCommand)
        await writeFile(scriptPath, `\uFEFF${psScript}`, { mode: 0o600, flag: 'wx' })
        if (terminal.id.startsWith('windows-terminal-')) {
          if (!terminal.shell) throw new Error('Windows Terminal shell is unavailable')
          windowsLauncherPath = scriptPath.replace(/\.ps1$/i, '.cmd')
          await writeFile(
            windowsLauncherPath,
            buildWindowsTerminalCmdLauncher(terminal.shell, scriptPath),
            { mode: 0o600, flag: 'wx' },
          )
        }
        const plan = buildNonMacTerminalLaunchPlan(terminal, scriptPath, homeDir, windowsLauncherPath)
        launchCommand = plan.command
        launchArgs = plan.args
        waitForExit = plan.waitForExit
      } else {
        const posixScript = buildPosixSshLaunchScript(sshCommand)
        await writeFile(scriptPath, posixScript, { mode: 0o700, flag: 'wx' })
        if (platform === 'darwin') {
          launchCommand = '/usr/bin/osascript'
          launchArgs = buildMacTerminalAppleScriptArgs(terminal, scriptPath, homeDir)
          waitForExit = true
        } else {
          const plan = buildNonMacTerminalLaunchPlan(terminal, scriptPath, homeDir)
          launchCommand = plan.command
          launchArgs = plan.args
          waitForExit = plan.waitForExit
        }
      }

      if (options.dispatch) {
        await options.dispatch(launchCommand, launchArgs, {
          endpointId: context.endpointId,
          terminal,
          scriptPath,
          ...(windowsLauncherPath ? { windowsLauncherPath } : {}),
          sshCommand,
        })
      } else {
        await spawnDesktopTerminal(launchCommand, launchArgs, waitForExit, environment, spawnImpl)
      }

      return {
        launched: true,
        message: `已在本地终端（${terminal.name}）启动远端 SSH 会话。`,
      }
    },

    async chooseDirectory(initialPath, context) {
      if (options.chooseDirectory) {
        return await options.chooseDirectory(initialPath, context.endpointId)
      }
      return undefined
    },
  }
}
