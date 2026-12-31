// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { recordCandidate } from './search-observation.js'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { delimiter, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { homedir } from 'node:os'

import { macTerminals, macTerminalLaunch, desktopTerminalEnvironment } from './mac.js'
import { buildWindowsTerminalLauncher, discoverDesktopTerminals, desktopTerminalLaunch, type DesktopTerminal } from './platform.js'
import { agentEnvironmentKeys, resolveClientEnvironment } from './windows-environment.js'

const shQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`

function buildWindowsReceiptFunction(): string {
  return [
    'function Write-TeamsReceipt([string]$dest, [int]$procId, [string]$state, $exitCode = $null) {',
    '  $prevPref = $ErrorActionPreference',
    "  $ErrorActionPreference = 'Stop'",
    '  try {',
    `    $payload = if ($null -eq $exitCode) { '{"pid":' + $procId + ',"state":"' + $state + '"}' } else { '{"pid":' + $procId + ',"state":"' + $state + '","exitCode":' + ([int]$exitCode) + '}' }`,
    '    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($payload)',
    "    $tmp = $dest + '.' + $procId + '.' + [System.Guid]::NewGuid().ToString('N')",
    '    $stream = [System.IO.FileStream]::new($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)',
    '    try {',
    '      $stream.Write($bytes, 0, $bytes.Length)',
    '      $stream.Flush($true)',
    '    } finally {',
    '      $stream.Dispose()',
    '    }',
    '    try {',
    '      for ($attempt = 0; $attempt -lt 5; $attempt++) {',
    '        try {',
    '          if ([System.IO.File]::Exists($dest)) {',
    '            [System.IO.File]::Replace($tmp, $dest, [NullString]::Value)',
    '          } else {',
    '            [System.IO.File]::Move($tmp, $dest)',
    '          }',
    '          break',
    '        } catch [System.IO.IOException], [System.UnauthorizedAccessException] {',
    '          if ($attempt -ge 4) { throw }',
    '          [System.Threading.Thread]::Sleep(20)',
    '        }',
    '      }',
    '    } catch {',
    '      if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) }',
    '      throw',
    '    }',
    '  } finally {',
    '    $ErrorActionPreference = $prevPref',
    '  }',
    '}',
  ].join('\n')
}

export function checkedUnsetEnvironment(values: string[] = []): string[] {
  if (!Array.isArray(values) || values.some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error('Invalid Agent environment name to remove')
  return values
}

function compareSemverDir(left: string, right: string): number {
  const parse = (value: string) => value.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10))
  const a = parse(left)
  const b = parse(right)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const av = Number.isFinite(a[i]) ? a[i]! : 0
    const bv = Number.isFinite(b[i]) ? b[i]! : 0
    if (av !== bv) return bv - av
  }
  return right.localeCompare(left)
}

export async function linuxCliSearchDirectories(environment: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const home = environment.HOME || homedir()
  const ordered = [
    ...(environment.PATH ?? '').split(delimiter).filter(Boolean),
    join(home, '.local', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'share', 'pnpm'),
    join(home, '.bun', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.asdf', 'shims'),
    join(home, '.local', 'share', 'mise', 'shims'),
    join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    join(home, '.fnm', 'aliases', 'default', 'bin'),
  ]
  const nvmDir = environment.NVM_DIR || join(home, '.nvm')
  const nvmVersions = join(nvmDir, 'versions', 'node')
  try {
    const entries = await readdir(nvmVersions, { withFileTypes: true })
    const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort(compareSemverDir)
    for (const dir of dirs) ordered.push(join(nvmVersions, dir, 'bin'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  ordered.push('/usr/local/bin', '/snap/bin')
  return [...new Set(ordered)]
}

export async function resolveCliEntry(command: string, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!command || command.includes('\0')) throw new Error('Agent command is invalid')
  const environmentValue = (name: string) => process.platform === 'win32'
    ? Object.entries(environment).find(([key]) => key.toUpperCase() === name)?.[1] : environment[name]
  const names = process.platform === 'win32' && !extname(command)
    ? [...(environmentValue('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(extension => command + extension), command] : [command]
  const direct = isAbsolute(command) || command.includes(sep) || process.platform === 'win32' && command.includes('/')
  const directories = direct
    ? []
    : process.platform === 'linux'
      ? await linuxCliSearchDirectories(environment)
      : (environmentValue('PATH') ?? '').split(delimiter).filter(Boolean)
  const candidates = direct ? names.map(name => resolve(name))
    : directories.flatMap(directory => names.map(name => join(directory, name)))
  for (const candidate of candidates) {
    recordCandidate(candidate)
    try {
      const target = await realpath(candidate)
      if (!(await stat(target)).isFile()) throw new Error(`Agent command is not a file: ${candidate}`)
      await access(target, constants.X_OK)
      return target
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
  }
  throw Object.assign(new Error(`Agent command was not found: ${command}`), { code: 'ENOENT' })
}

export async function launchCliTerminal(options: {
  entry: string
  args?: string[]
  terminal?: string
  cwd?: string
  dataDir: string
  environment?: Record<string, string>
  unsetEnvironment?: string[]
  receiptPath?: string
  platform?: NodeJS.Platform
  macApplicationDirectories?: string[]
  spawn?: typeof spawn
  dispatch?: (command: string, args: string[]) => Promise<void>
  macTerminals?: () => Promise<Array<{ id: string; name: string; path: string }>>
  desktopTerminals?: () => Promise<DesktopTerminal[]>
  resolveEnvironment?: typeof resolveClientEnvironment
}): Promise<{ entry: string; cwd: string }> {
  const platform = options.platform ?? process.platform
  const refreshWindows = platform === 'win32' && process.platform === 'win32'
  const launchEnvironment = refreshWindows ? await (options.resolveEnvironment ?? resolveClientEnvironment)() : process.env
  const refreshed: Record<string, string> = {}
  if (refreshWindows) for (const key of agentEnvironmentKeys) {
    if (launchEnvironment[key] !== undefined) refreshed[key] = launchEnvironment[key]!
  }
  const cwd = options.cwd ?? homedir()
  if (!isAbsolute(cwd) || !(await stat(cwd)).isDirectory()) throw new Error('Agent working directory is not a directory')
  if (!isAbsolute(options.entry) || !(await stat(options.entry)).isFile()) throw new Error('Agent executable is unavailable')
  await access(options.entry, constants.X_OK)
  const args = options.args ?? []
  const requestedUnset = checkedUnsetEnvironment(options.unsetEnvironment)
  const unset = [...new Set([...(refreshWindows ? agentEnvironmentKeys : []), ...requestedUnset])]
  if (args.some(arg => arg.includes('\0'))) throw new Error('Agent argument is invalid')
  const scripts = join(options.dataDir, 'launch')
  await mkdir(scripts, { recursive: true, mode: 0o700 })
  const script = join(scripts, `agent-${randomUUID()}${platform === 'win32' ? '.ps1' : '.command'}`)
  const receiptPath = options.receiptPath
  if (receiptPath && !isAbsolute(receiptPath)) throw new Error('Terminal receipt path must be absolute')
  const receiptWriter = `const fs=require('node:fs');const p=process.argv[1];const t=p+'.'+process.pid;const f=fs.openSync(t,'wx',0o600);try{fs.writeFileSync(f,JSON.stringify({pid:Number(process.argv[2]),state:process.argv[3],...(process.argv[4]===undefined?{}:{exitCode:Number(process.argv[4])})}));fs.fsyncSync(f)}finally{fs.closeSync(f)}fs.renameSync(t,p)`
  let command: string
  let launchArgs: string[]
  let waitForExit: 'shell-execute' | true | false = false
  if (platform === 'win32') {
    const environment = Object.entries({ ...refreshed, ...options.environment }).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Agent environment name is invalid')
      return `$env:${key} = ${psQuote(value)}`
    }).join('\n')
    const removals = unset.map(key => `$env:${key} = $null\n`).join('')
    const receiptHelper = receiptPath ? buildWindowsReceiptFunction() + '\n' : ''
    const startReceipt = receiptPath
      ? `try { Write-TeamsReceipt ${psQuote(receiptPath)} $PID 'started' } catch { Write-Error $_; exit 1 }\n`
      : ''
    const exitReceipt = receiptPath
      ? `$agentExitCode = if ($null -eq $LASTEXITCODE) { if ($?) { 0 } else { 1 } } else { [int]$LASTEXITCODE }\nWrite-TeamsReceipt ${psQuote(receiptPath)} $PID 'exited' $agentExitCode\nexit $agentExitCode\n`
      : ''
    const contents = `Set-Location -LiteralPath ${psQuote(cwd)} -ErrorAction Stop\n${removals}${environment}${environment ? '\n' : ''}${receiptHelper}${startReceipt}& ${psQuote(options.entry)} ${args.map(psQuote).join(' ')}\n${exitReceipt}`
    await writeFile(script, `\uFEFF${contents}`, { mode: 0o600, flag: 'wx' })
    const terminals = options.desktopTerminals ? await options.desktopTerminals() : await discoverDesktopTerminals(platform, launchEnvironment)
    const terminal = terminals.find(item => item.id === (options.terminal ?? terminals[0]?.id))
    if (!terminal) throw new Error('Selected terminal is unavailable')
    let windowsLauncher: string | undefined
    if (terminal.id.startsWith('windows-terminal-')) {
      if (!terminal.shell) throw new Error('Windows Terminal shell is unavailable')
      windowsLauncher = script.replace(/\.ps1$/i, '.cmd')
      await writeFile(windowsLauncher, buildWindowsTerminalLauncher(terminal.shell, script), { mode: 0o600, flag: 'wx' })
    }
    const plan = desktopTerminalLaunch(terminal, script, cwd, contents, windowsLauncher)
    command = plan.command; launchArgs = plan.args; waitForExit = plan.waitForExit
  } else {
    const environment = Object.entries(options.environment ?? {}).map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error('Agent environment name is invalid')
      return `export ${key}=${shQuote(value)}`
    }).join('\n')
    const receipt = receiptPath ? [process.execPath, '-e', receiptWriter, receiptPath].map(shQuote).join(' ') + ' "$$"' : undefined
    await writeFile(script, `#!/bin/sh\nunset NO_COLOR FORCE_COLOR CLICOLOR CLICOLOR_FORCE\n${unset.length ? 'unset ' + unset.join(' ') + '\n' : ''}${environment}${environment ? '\n' : ''}cd ${shQuote(cwd)} || exit 1\n${receipt ? receipt + ' started || exit 1\n' : 'exec '}${[options.entry, ...args].map(shQuote).join(' ')}\n${receipt ? `agentExitCode=$?\n${receipt} exited "$agentExitCode"\nexit $agentExitCode\n` : ''}`, { mode: 0o700, flag: 'wx' })
    if (platform === 'darwin') {
      const discovered = options.macTerminals ? await options.macTerminals() : await macTerminals(options.macApplicationDirectories)
      const terminal = discovered.find(item => item.id === (options.terminal ?? 'terminal'))
      if (!terminal) throw new Error('Selected terminal is unavailable')
      command = '/usr/bin/osascript'; waitForExit = true
      launchArgs = macTerminalLaunch(terminal, script, cwd)
    }
    else {
      const terminals = options.desktopTerminals ? await options.desktopTerminals() : await discoverDesktopTerminals(platform)
      const terminal = terminals.find(item => item.id === (options.terminal ?? terminals[0]?.id))
      if (!terminal) throw new Error('Selected terminal is unavailable')
      const plan = desktopTerminalLaunch(terminal, script, cwd, '')
      command = plan.command; launchArgs = plan.args; waitForExit = plan.waitForExit
    }
  }
  if (options.dispatch) await options.dispatch(command, launchArgs)
  else await new Promise<void>((resolveLaunch, reject) => {
    let stderr = ''
    if (waitForExit === 'shell-execute') {
      const quote = (value: string) => /[\s;=%^&|<>()"']/.test(value) ? `"${value.replaceAll('"', '""')}"`.replaceAll('%', '%%') : value
      const commandLine = [quote(command), ...launchArgs.map(quote)].join(' ')
      const child = (options.spawn ?? spawn)(commandLine, [], { detached: true, stdio: 'ignore', shell: true, windowsHide: false, env: desktopTerminalEnvironment(launchEnvironment) })
      let settled = false
      let unconfirmed: unknown
      const fail = (error: Error) => { if (!settled) { settled = true; clearInterval(timer); reject(error) } }
      const succeed = () => { if (!settled) { settled = true; clearInterval(timer); resolveLaunch() } }
      const confirm = () => {
        if (child.pid === undefined) return
        try { process.kill(child.pid, 0); succeed() }
        catch (error) {
          if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ESRCH') { unconfirmed = error }
        }
      }
      const timer = setInterval(confirm, 250)
      child.once('error', fail)
      child.once('close', code => {
        if (settled) return
        settled = true; clearInterval(timer)
        if (unconfirmed !== undefined) { reject(unconfirmed instanceof Error ? unconfirmed : new Error(String(unconfirmed))); return }
        if (code === 0 || code === null) resolveLaunch()
        else reject(new Error(`Terminal launch failed (exit ${code})`))
      })
      if (child.pid) { child.unref(); confirm() }
      return
    }
    const child = (options.spawn ?? spawn)(command, launchArgs, { detached: true, stdio: waitForExit ? ['ignore', 'ignore', 'pipe'] : 'ignore', windowsHide: false, env: desktopTerminalEnvironment(launchEnvironment) })
    child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096) })
    child.once('error', reject)
    if (waitForExit) child.once('close', code => code === 0 ? resolveLaunch() : reject(new Error(`Terminal launch failed (exit ${code})${stderr.trim() ? ': ' + stderr.trim() : ''}`)))
    else child.once('spawn', () => { child.unref(); resolveLaunch() })
  })
  return { entry: options.entry, cwd }
}
