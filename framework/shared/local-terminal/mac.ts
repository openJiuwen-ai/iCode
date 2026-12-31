// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { readTerminalPreference, writeTerminalPreference } from './preferences.js'

const supported = [{ id: 'terminal', name: 'Terminal', bundle: 'Terminal.app' }, { id: 'iterm2', name: 'iTerm2', bundle: 'iTerm.app' }, { id: 'ghostty', name: 'Ghostty', bundle: 'Ghostty.app' }]
export async function macTerminals(directories = ['/System/Applications/Utilities', '/Applications', join(homedir(), 'Applications')]) {
  const found: Array<{ id: string; name: string; path: string }> = []
  for (const terminal of supported) {
    for (const directory of directories) {
      const path = join(directory, terminal.bundle)
      try { if ((await stat(path)).isDirectory()) { found.push({ id: terminal.id, name: terminal.name, path }); break } }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
  return found
}
export async function terminalPreference(dataDir: string): Promise<string> {
  return (await readTerminalPreference(dataDir, 'terminal', supported.map(item => item.id)))!
}
export async function saveTerminalPreference(dataDir: string, terminal: string) {
  if (!(await macTerminals()).some(item => item.id === terminal)) throw new Error('Selected terminal is unavailable')
  await writeTerminalPreference(dataDir, terminal)
}
export function macTerminalLaunch(terminal: { id: string; path: string }, script: string, cwd = homedir()): string[] {
  const appleString = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
  const shellCommand = `'${script.replaceAll("'", "'\\''")}'`
  if (terminal.id === 'ghostty') {
    return ['-e', `tell application ${appleString(terminal.path)}
activate
set cfg to new surface configuration
set initial working directory of cfg to ${appleString(cwd)}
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
  if (terminal.id === 'iterm2') return ['-e', `tell application ${appleString(terminal.path)}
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
  if (terminal.id === 'terminal') return ['-e', `tell application ${appleString(terminal.path)}
do script ${appleString(shellCommand)}
activate
end tell`]
  throw new Error('Unsupported terminal')
}

export async function focusMacTerminalProcess(
  pid: number,
  execute: (command: string, args: string[]) => Promise<{ stdout: string }> = (command, args) =>
    promisify(execFile)(command, args, { timeout: command === '/bin/ps' ? 3000 : 5000 }),
): Promise<'focused' | 'manual'> {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid terminal process')
  let tty: string | undefined
  for (let depth = 0; depth < 32 && pid > 1; depth++) {
    const { stdout } = await execute('/bin/ps', ['-ww', '-o', 'ppid=,tty=,comm=', '-p', String(pid)])
    const row = /^(\d+)\s+(\S+)\s+(.+)$/.exec(stdout.trim())
    if (!row) throw new Error('原终端进程身份发生变化，请重新选择会话。')
    if (depth === 0) {
      if (!/^ttys[0-9]+$/.test(row[2]!)) return 'manual'
      tty = '/dev/' + row[2]
    }
    const isTerminal = row[3] === '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
    const isITerm = row[3]!.endsWith('/iTerm.app/Contents/MacOS/iTerm2')
    const isGhostty = row[3]!.endsWith('/Ghostty.app/Contents/MacOS/ghostty')
    if (isTerminal || isITerm || isGhostty) {
      const app = isTerminal ? 'com.apple.Terminal' : isITerm ? 'com.googlecode.iterm2' : 'com.mitchellh.ghostty'
      const select = isTerminal
        ? 'if tty of t is targetTTY then\nset selected of t to true\nset frontmost of w to true\nactivate\nreturn "focused"\nend if'
        : isITerm ? 'repeat with s in sessions of t\nif tty of s is targetTTY then\nselect s\nselect t\nset index of w to 1\nactivate\nreturn "focused"\nend if\nend repeat'
        : 'repeat with s in terminals of t\nif tty of s is targetTTY then\nselect tab t\nfocus s\nactivate window w\nrepeat 20 times\nif frontmost and (id of front window is id of w) and (id of selected tab of w is id of t) and (id of focused terminal of t is id of s) then return "focused"\ndelay 0.05\nend repeat\nreturn "manual"\nend if\nend repeat'
      const script = `if application id "${app}" is not running then return "manual"
set targetTTY to "${tty}"
tell application id "${app}"
repeat with w in windows
repeat with t in tabs of w
${select}
end repeat
end repeat
end tell
return "manual"`
      const { stdout: result } = await execute('/usr/bin/osascript', ['-e', script])
      if (result.trim() === 'focused') return 'focused'
      if (result.trim() === 'manual') return 'manual'
      throw new Error('原终端未返回切换结果。')
    }
    pid = Number(row[1])
  }
  return 'manual'
}

export function desktopTerminalEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment }
  for (const key of ['NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE', 'TERM', 'COLORTERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION']) delete result[key]
  return result
}

const executeDirectoryPicker = promisify(execFile)
export async function chooseMacDirectory(cwd: string, execute: (script: string) => Promise<string> = async script => {
  const result = await executeDirectoryPicker('/usr/bin/osascript', ['-e', script], { timeout: 120_000, maxBuffer: 64 * 1024 })
  return result.stdout
}): Promise<{ cancelled: boolean; cwd?: string }> {
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('请选择有效的绝对工作目录')
  const appleString = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
  let output: string
  try { output = await execute(`POSIX path of (choose folder with prompt "选择 Agent 工作目录" default location (POSIX file ${appleString(cwd)}))`) }
  catch (error) {
    if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' && /\(-128\)\s*$/.test(error.stderr)) return { cancelled: true }
    throw error
  }
  const selected = output.replace(/\r?\n$/, '')
  if (!isAbsolute(selected) || !(await stat(selected)).isDirectory()) throw new Error('系统目录选择器未返回有效目录')
  return { cancelled: false, cwd: selected }
}
