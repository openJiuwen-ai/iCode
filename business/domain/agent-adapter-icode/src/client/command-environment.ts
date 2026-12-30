// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { ChrysCommandEnvironment } from '../shared/chrys.js'
import { windowsSystemRoot } from '@icode-teams/plugin-sdk/node/file-lock'

async function writeManagedFileAtomic(path: string, contents: string, mode: number): Promise<void> {
  const temporary = `${path}.teams-${randomUUID()}`
  try {
    await writeFile(temporary, contents, { flag: 'wx', mode, flush: true })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true })
  }
}

type CommandRunner = (command: string, args: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; maxOutputBytes?: number; rejectTruncated?: boolean }) => Promise<{ code: number; output: string }>
export interface CommandEnvironmentOptions {
  home?: string
  shell?: string
  platform?: NodeJS.Platform
  userPath?: string
  windowsAppsDir?: string
}
export const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const start = '# >>> Teams Chrys PATH >>>'
const end = '# <<< Teams Chrys PATH <<<'
const windowsMarkerPrefix = 'icode-teams-chrys-command:'

async function profileContents(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.nlink !== 1 || process.getuid && info.uid !== process.getuid()) throw new Error(`Login profile is not a regular file owned by the current user: ${path}`)
    if (info.size > 256 * 1024) throw new Error(`Login profile is too large: ${path}`)
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function loginProfile(home: string, shell: string): Promise<string> {
  if (basename(shell) === 'bash') {
    for (const name of ['.bash_profile', '.bash_login', '.profile']) {
      const path = join(home, name)
      if (await profileContents(path) !== undefined) return path
    }
    return join(home, '.profile')
  }
  if (basename(shell) === 'zsh') {
    if (process.env.ZDOTDIR && resolve(process.env.ZDOTDIR) !== resolve(home)) throw new Error('Custom ZDOTDIR requires explicit shell environment configuration')
    return join(home, '.zprofile')
  }
  if (['sh', 'dash'].includes(basename(shell))) return join(home, '.profile')
  throw new Error(`Login shell is not supported for automatic PATH configuration: ${shell}`)
}

async function posixEnvironment(binary: string, run: CommandRunner, configure: boolean, options: CommandEnvironmentOptions): Promise<ChrysCommandEnvironment> {
  const home = resolve(options.home ?? homedir())
  const shell = options.shell ?? userInfo().shell
  if (!shell || !isAbsolute(shell)) throw new Error('Current system user has no absolute login shell')
  const directory = dirname(resolve(binary))
  const profile = await loginProfile(home, shell)
  const context = { directory, shell, profile }
  const probe = async () => {
    const marker = `teams-chrys-${randomUUID()}:`
    const inheritedPath = (process.env.PATH ?? '').split(':').filter(path => path && resolve(path) !== directory).join(':')
    const result = await run(shell, ['-lic', `printf '\\n%s%s\\n' ${shellQuote(marker)} "$(command -v ${shellQuote(basename(binary))})"`], {
      timeoutMs: 5_000, maxOutputBytes: 64 * 1024, rejectTruncated: true, env: { HOME: home, PATH: inheritedPath },
    })
    if (result.code !== 0) throw new Error(`Login shell verification failed (${result.code})`)
    const line = result.output.split(/\r?\n/).find(line => line.startsWith(marker))
    if (line === undefined) throw new Error('Login shell returned no command verification result')
    const command = line.slice(marker.length)
    if (!command) return false
    if (!isAbsolute(command) || await realpath(command) !== await realpath(binary)) throw new Error('Login command resolves to another instance or a shell alias; review the existing shell configuration')
    return true
  }
  if (await probe()) return { state: 'ready', ...context }
  if (!configure) return { state: 'not-configured', ...context }
  const old = await profileContents(profile)
  const text = old ?? ''
  const block = `${start}\ncase ":\${PATH-}:" in\n  *${shellQuote(`:${directory}:`)}*) ;;\n  *) export PATH=${shellQuote(directory)}:"\${PATH-}" ;;\nesac\n${end}`
  const first = text.indexOf(start)
  const last = text.indexOf(end)
  if ((first < 0) !== (last < 0) || first >= 0 && (last < first || text.indexOf(start, first + start.length) >= 0 || text.indexOf(end, last + end.length) >= 0)) throw new Error(`Invalid Teams PATH block in ${profile}`)
  const updated = first >= 0 ? text.slice(0, first) + block + text.slice(last + end.length) : `${text}${text.endsWith('\n') || !text ? '' : '\n'}\n${block}\n`
  if (updated !== text) {
    const temporary = `${profile}.teams-${randomUUID()}`
    try {
      const mode = old === undefined ? 0o600 : (await lstat(profile)).mode & 0o777
      await writeFile(temporary, updated, { flag: 'wx', mode, flush: true })
      if (await profileContents(profile) !== old) throw new Error('Login profile changed while configuring PATH; refresh before retrying')
      if (old === undefined) {
        await writeFile(profile, updated, { flag: 'wx', mode, flush: true })
      } else await rename(temporary, profile)
    } finally { await rm(temporary, { force: true }) }
  }
  if (!await probe()) throw new Error(`PATH was written but a new login still cannot find ${basename(binary)}; inspect ${profile}`)
  return { state: 'ready', ...context }
}

function normalizeWinPath(value: string): string {
  return value.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
}

function sameWinPath(a: string, b: string): boolean {
  return normalizeWinPath(a) === normalizeWinPath(b)
}

export function defaultWindowsAppsDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = Object.entries(env).find(([key, value]) => key.toLowerCase() === 'localappdata' && value?.trim())?.[1]?.trim()
    ?? join(homedir(), 'AppData', 'Local')
  return join(localAppData, 'Microsoft', 'WindowsApps')
}

function windowsChrysMarker(target: string): string {
  return Buffer.from(JSON.stringify({ target }), 'utf8').toString('base64')
}

export function windowsChrysCmdContents(target: string): string {
  if (/[\r\n\0"]/.test(target)) throw new Error('Invalid iCode executable path')
  const marker = windowsChrysMarker(target)
  if (/^[\x20-\x7e]+$/.test(target)) {
    const escaped = target.replaceAll('%', '%%')
    return `@echo off\r\nrem ${windowsMarkerPrefix}${marker}\r\nsetlocal DisableDelayedExpansion\r\n"${escaped}" %*\r\nexit /b %errorlevel%\r\n`
  }
  const encodedTarget = Buffer.from(target, 'utf8').toString('base64')
  return `@echo off\r\nrem ${windowsMarkerPrefix}${marker}\r\nsetlocal DisableDelayedExpansion\r\n"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop';$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedTarget}'));if(!(Test-Path -LiteralPath $t)){[Console]::Error.WriteLine('Missing iCode executable: '+$t);exit 1};$a=@([Environment]::GetCommandLineArgs()|Select-Object -Skip 8);& $t @a;if(-not $? -and $null -eq $LASTEXITCODE){exit 1};exit $LASTEXITCODE #" -- %*\r\nexit /b %errorlevel%\r\n`
}

export function windowsChrysPosixContents(target: string): string {
  if (/[\r\n\0]/.test(target)) throw new Error('Invalid iCode executable path')
  const marker = windowsChrysMarker(target)
  return `#!/bin/sh\n# ${windowsMarkerPrefix}${marker}\nexec ${shellQuote(target)} "$@"\n`
}

type ManagedWrapperState =
  | { status: 'absent' }
  | { status: 'foreign' }
  | { status: 'managed'; target: string; contents: string }

async function inspectManagedWindowsWrapper(path: string, commentPrefix: 'rem' | '#'): Promise<ManagedWrapperState> {
  let info
  try { info = await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'absent' }
    throw error
  }
  if (!info.isFile() || info.size > 65_536) return { status: 'foreign' }
  const contents = await readFile(path, 'utf8')
  const pattern = commentPrefix === 'rem'
    ? /^rem icode-teams-chrys-command:([A-Za-z0-9+/=]+)$/
    : /^# icode-teams-chrys-command:([A-Za-z0-9+/=]+)$/
  for (const line of contents.split(/\r?\n/).slice(0, 2)) {
    const match = pattern.exec(line)
    if (!match) continue
    try {
      const parsed = JSON.parse(Buffer.from(match[1]!, 'base64').toString('utf8')) as { target?: unknown }
      if (typeof parsed?.target === 'string' && parsed.target) {
        return { status: 'managed', target: parsed.target, contents }
      }
    } catch {
      return { status: 'foreign' }
    }
    return { status: 'foreign' }
  }
  return { status: 'foreign' }
}

async function probeWindowsCommand(commandName: string, run: CommandRunner, userPath?: string): Promise<{ source: string | null; pathEntries: string[] }> {
  const systemRoot = windowsSystemRoot()
  const ps = (value: string) => `'${value.replaceAll("'", "''")}'`
  const userExpr = userPath !== undefined ? ps(userPath) : "[Environment]::GetEnvironmentVariable('Path','User')"
  const machineExpr = "[Environment]::GetEnvironmentVariable('Path','Machine')"
  const script = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); `
    + `$machine=${machineExpr}; $user=${userExpr}; `
    + `$segments=@($machine,$user) | Where-Object { $_ }; $effective=$segments -join ';'; `
    + `$expanded=@($effective -split ';' | ForEach-Object { $t=$_.Trim().Trim('"'); if($t){ [Environment]::ExpandEnvironmentVariables($t) } }); `
    + `$env:Path=($expanded -join ';'); `
    + `$cmd=Get-Command ${ps(commandName)} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; `
    + `@{source=if($cmd){$cmd.Source}else{$null};entries=$expanded} | ConvertTo-Json -Compress`
  const result = await run(join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs: 30_000, maxOutputBytes: 64 * 1024, rejectTruncated: true })
  if (result.code !== 0) {
    const detail = result.output.trim().replace(/\s+/g, ' ').slice(0, 200)
    throw new Error(`Windows user PATH verification failed (${result.code})${detail ? `: ${detail}` : ''}`)
  }
  const line = result.output.split(/\r?\n/).find(value => value.trimStart().startsWith('{'))
  if (line === undefined) throw new Error('Windows user PATH returned an invalid verification result')
  const parsed = JSON.parse(line.replace(/^\uFEFF/, '')) as { source?: unknown; entries?: unknown }
  const source = parsed.source === null ? null : typeof parsed.source === 'string' ? parsed.source : undefined
  const entries = Array.isArray(parsed.entries)
    ? parsed.entries.filter((entry): entry is string => typeof entry === 'string')
    : typeof parsed.entries === 'string' ? [parsed.entries] : undefined
  if (source === undefined || entries === undefined) throw new Error('Windows user PATH returned an invalid verification result')
  return { source, pathEntries: entries }
}

async function isUsableWindowsAppsDirectory(directory: string): Promise<{ ok: boolean; reason?: string }> {
  try {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) return { ok: false, reason: 'path is not a regular directory' }
    return { ok: true }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: 'directory does not exist' }
    throw error
  }
}

async function windowsEnvironment(binary: string, run: CommandRunner, configure: boolean, options: CommandEnvironmentOptions): Promise<ChrysCommandEnvironment> {
  const target = resolve(binary)
  const directory = dirname(target)
  const commandName = basename(target).replace(/\.exe$/i, '')
  const appsDir = resolve(options.windowsAppsDir ?? defaultWindowsAppsDirectory())
  const cmdWrapperPath = join(appsDir, `${commandName}.cmd`)
  const posixWrapperPath = join(appsDir, commandName)

  const probe = await probeWindowsCommand(commandName, run, options.userPath)
  const appsOnPath = probe.pathEntries.some(entry => sameWinPath(entry, appsDir))
  const cmdState = await inspectManagedWindowsWrapper(cmdWrapperPath, 'rem')
  const posixState = await inspectManagedWindowsWrapper(posixWrapperPath, '#')
  const expectedCmd = windowsChrysCmdContents(target)
  const expectedPosix = windowsChrysPosixContents(target)

  if (probe.source) {
    if (sameWinPath(probe.source, target)) {
      return { state: 'ready', directory }
    }
    if (sameWinPath(probe.source, cmdWrapperPath)) {
      if (cmdState.status === 'foreign' || posixState.status === 'foreign') {
        throw new Error('Login command resolves to another instance; review the current user PATH')
      }
      if (cmdState.status === 'managed' && posixState.status === 'managed'
        && sameWinPath(cmdState.target, target) && sameWinPath(posixState.target, target)
        && cmdState.contents === expectedCmd && posixState.contents === expectedPosix) {
        return { state: 'ready', directory: appsDir }
      }
      if (!configure) return { state: 'not-configured', directory }
    } else {
      throw new Error('Login command resolves to another instance; review the current user PATH')
    }
  }

  const appsDirState = await isUsableWindowsAppsDirectory(appsDir)
  if (!appsDirState.ok) {
    throw new Error(`WindowsApps directory is unavailable (${appsDir}: ${appsDirState.reason}); run iCode directly via "${target}" or add "${directory}" to your user PATH manually`)
  }
  if (!appsOnPath) {
    throw new Error(`WindowsApps directory (${appsDir}) is not on the Windows PATH; run iCode directly via "${target}" or add "${appsDir}" to your user PATH manually`)
  }
  if (!configure) return { state: 'not-configured', directory }

  if (cmdState.status === 'foreign' || posixState.status === 'foreign') {
    throw new Error('Login command resolves to another instance; review the current user PATH')
  }

  await writeManagedFileAtomic(cmdWrapperPath, expectedCmd, 0o755)
  await writeManagedFileAtomic(posixWrapperPath, expectedPosix, 0o755)

  const after = await probeWindowsCommand(commandName, run, options.userPath)
  if (!after.source) {
    throw new Error('WindowsApps command wrappers were written but the command is unavailable')
  }
  if (!sameWinPath(after.source, cmdWrapperPath) && !sameWinPath(after.source, target)) {
    throw new Error('Login command resolves to another instance; review the current user PATH')
  }
  return { state: 'ready', directory: appsDir }
}

export async function removeManagedWindowsChrysCommand(
  binary: string,
  options: { platform?: NodeJS.Platform; windowsAppsDir?: string } = {},
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'win32') return false
  const target = resolve(binary)
  const commandName = basename(target).replace(/\.exe$/i, '')
  const appsDir = resolve(options.windowsAppsDir ?? defaultWindowsAppsDirectory())
  const cmdWrapperPath = join(appsDir, `${commandName}.cmd`)
  const posixWrapperPath = join(appsDir, commandName)
  let removed = false
  const cmdState = await inspectManagedWindowsWrapper(cmdWrapperPath, 'rem')
  if (cmdState.status === 'managed' && sameWinPath(cmdState.target, target)) {
    await rm(cmdWrapperPath, { force: true })
    removed = true
  }
  const posixState = await inspectManagedWindowsWrapper(posixWrapperPath, '#')
  if (posixState.status === 'managed' && sameWinPath(posixState.target, target)) {
    await rm(posixWrapperPath, { force: true })
    removed = true
  }
  return removed
}

export async function chrysCommandEnvironment(binary: string, run: CommandRunner, configure = false, options: CommandEnvironmentOptions = {}): Promise<ChrysCommandEnvironment> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return windowsEnvironment(binary, run, configure, options)
  return posixEnvironment(binary, run, configure, options)
}
