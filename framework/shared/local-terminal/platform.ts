// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type DesktopTerminal = { id: string; name: string; path: string; shell?: string }
export const otherTerminalIds = ['windows-terminal-pwsh', 'windows-terminal-pwsh-window', 'windows-terminal-powershell', 'windows-terminal-powershell-window', 'pwsh', 'powershell', 'gnome-terminal', 'konsole', 'system']

export interface TerminalFileSystem {
  stat(path: string): Promise<{ isFile(): boolean }>
  access(path: string, mode: number): Promise<void>
}

const unavailable = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'])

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

async function launchable(fileSystem: TerminalFileSystem, path: string): Promise<boolean> {
  try {
    if (!(await fileSystem.stat(path)).isFile()) return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (!unavailable.has(code ?? '')) throw error
  }
  try { await fileSystem.access(path, constants.X_OK); return true }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (unavailable.has(code ?? '')) return false
    throw error
  }
}

export async function discoverDesktopTerminals(platform: NodeJS.Platform, environment = process.env, fileSystem: TerminalFileSystem = { stat, access }): Promise<DesktopTerminal[]> {
  const executable = async (name: string) => {
    const directories = (environmentValue(environment, 'PATH') ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean)
    const known = platform === 'win32'
      ? [join(environmentValue(environment, 'LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local'), 'Microsoft', 'WindowsApps'),
        join(windowsSystemDirectory(environment), 'System32', 'WindowsPowerShell', 'v1.0')]
      : []
    for (const directory of [...new Set([...directories, ...known])]) {
      const path = join(directory, name)
      if (await launchable(fileSystem, path)) return path
    }
    return undefined
  }
  const found: DesktopTerminal[] = []
  if (platform === 'win32') {
    const wt = await executable('wt.exe')
    for (const [id, name, binary] of [['pwsh', 'PowerShell 7', 'pwsh.exe'], ['powershell', 'Windows PowerShell', 'powershell.exe']]) {
      const shell = await executable(binary)
      if (!shell) continue
      if (wt) {
        found.push({ id: `windows-terminal-${id}`, name: `Windows Terminal · ${name}（新标签页）`, path: wt, shell })
        found.push({ id: `windows-terminal-${id}-window`, name: `Windows Terminal · ${name}（新窗口）`, path: wt, shell })
      } else found.push({ id, name: `${name}（系统默认终端）`, path: shell })
    }
  } else if (platform === 'linux' && (environment.DISPLAY || environment.WAYLAND_DISPLAY)) {
    for (const [id, name, binary] of [['system', '系统终端', 'x-terminal-emulator'], ['gnome-terminal', 'GNOME Terminal', 'gnome-terminal'], ['konsole', 'Konsole', 'konsole']]) {
      const path = await executable(binary)
      if (path) found.push({ id, name, path })
    }
  }
  return found
}

export function windowsPowerShellArgs(script: string): string[] {
  const invocation = `& '${script.replaceAll("'", "''")}'`
  return ['-NoExit', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(invocation, 'utf16le').toString('base64')]
}

export function buildWindowsTerminalLauncher(shell: string, script: string): string {
  if (!shell || shell.includes('\0') || /[\r\n"]/.test(shell)) throw new Error('Windows Terminal shell is invalid')
  const shellArgs = windowsPowerShellArgs(script)
  const utf8Prefix = [...shell].some(ch => ch.charCodeAt(0) > 0x7f) ? 'chcp 65001 >nul\r\n' : ''
  return `@echo off\r\n${utf8Prefix}"${shell.replaceAll('%', '%%')}" ${shellArgs.join(' ')}\r\n`
}

export function desktopTerminalLaunch(terminal: DesktopTerminal, script: string, cwd: string, _windowsScript = '', windowsLauncher?: string): { command: string; args: string[]; waitForExit: 'shell-execute' | true | false } {
  if (terminal.id.startsWith('windows-terminal-') || terminal.id === 'pwsh' || terminal.id === 'powershell') {
    const windowsTerminal = terminal.id.startsWith('windows-terminal-')
    const command = (/^([a-zA-Z]:|[\\/])/).test(terminal.path) ? terminal.path : windowsTerminal ? 'wt.exe' : terminal.id === 'powershell' ? 'powershell.exe' : 'pwsh.exe'
    if (windowsTerminal) {
      if (!terminal.shell) throw new Error('Windows Terminal shell is unavailable')
      if (!windowsLauncher) throw new Error('Windows Terminal launcher script is unavailable')
      const window = terminal.id.endsWith('-window') ? 'new' : '0'
      return { command, args: ['-w', window, 'new-tab', windowsLauncher.replaceAll(';', '\\;')], waitForExit: 'shell-execute' }
    }
    return { command, args: windowsPowerShellArgs(script), waitForExit: 'shell-execute' }
  }
  if (terminal.id === 'gnome-terminal') return { command: terminal.path, args: ['--tab', '--working-directory', cwd, '--', script], waitForExit: true }
  if (terminal.id === 'konsole') return { command: terminal.path, args: ['--new-tab', '--workdir', cwd, '-e', script], waitForExit: false }
  if (terminal.id === 'system') return { command: terminal.path, args: ['-e', script], waitForExit: false }
  throw new Error('Unsupported terminal')
}
