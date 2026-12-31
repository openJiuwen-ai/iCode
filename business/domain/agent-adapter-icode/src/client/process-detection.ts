// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve, sep } from 'node:path'
import type { ChrysProcessBlocker } from '../shared/chrys.js'
import { observedOnce, runChrysCommand, type TraceRunner } from './runtime-command.js'
import { identifyPosixProcess, windowsIcodeProcesses } from './process-control.js'
import { icodeProcessOwner } from './process-ownership.js'

export async function defaultActiveProcesses(binaryPath: string, platform = process.platform, execute = runChrysCommand, trace?: TraceRunner, managedRoot?: string): Promise<boolean> {
  return (await defaultProcessBlockers(binaryPath, platform, execute, trace, homedir(), managedRoot)).length > 0
}

export async function defaultProcessBlockers(binaryPath: string, platform = process.platform, execute = runChrysCommand, trace?: TraceRunner, userHome = homedir(), managedRoot?: string, scope: 'installation' | 'user' = 'installation'): Promise<ChrysProcessBlocker[]> {
  if (trace) {
    return observedOnce(trace, 'chrys.process.detect', { componentId: 'agent-adapter-icode', platform }, () => detectProcessBlockers(binaryPath, platform, execute, userHome, managedRoot, scope), (operation, blockers) => {
      const active = blockers.length > 0
      operation.event('chrys.process.detected', { componentId: 'agent-adapter-icode', platform, active })
      operation.result({ platform, active, blockers: blockers.length })
    })
  }
  return detectProcessBlockers(binaryPath, platform, execute, userHome, managedRoot, scope)
}

async function detectProcessBlockers(binaryPath: string, platform: NodeJS.Platform | string, execute: typeof runChrysCommand, userHome: string, managedRoot?: string, scope: 'installation' | 'user' = 'installation'): Promise<ChrysProcessBlocker[]> {
  if (platform === 'win32') return windowsIcodeProcesses(binaryPath, managedRoot, execute, scope)
  if (!process.getuid) throw new Error('iCode process detection failed: POSIX user identity is unavailable')
  const result = await execute('ps', ['-U', String(process.getuid()), '-o', 'pid=,ppid=,tty=,comm=,args='], { timeoutMs: 10_000, maxOutputBytes: 4 * 1024 * 1024, rejectTruncated: true })
  if (result.code !== 0) throw new Error('iCode process detection failed; installation stopped')
  const rows = findActiveChrysProcesses(result.output, 0, scope === 'user' ? join(homedir(), '.local/bin/icode') : binaryPath, userHome, managedRoot)
  const all = new Map(result.output.split(/\r?\n/).flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+\S+\s+(\S+)\s+(.*)$/)
    return match ? [[Number(match[1]), { parentPid: Number(match[2]), executable: match[3], command: match[4] }] as const] : []
  }))
  const ancestors = new Set<number>()
  for (let pid: number | undefined = process.pid; pid && !ancestors.has(pid); pid = all.get(pid)?.parentPid) ancestors.add(pid)
  if (scope === 'user') for (const [pid, raw] of all) {
    if (!rows.some(row => row.pid === pid) && executingPaths(raw.command).some(path => isAbsolute(path) && ['icode', 'chrys'].includes(basename(path)))) rows.push({ pid, executable: raw.executable, reason: 'launcher' })
  }
  const candidates = new Set(rows.map(row => row.pid))
  let expanded = true
  while (expanded) {
    expanded = false
    for (const [pid, raw] of all) if (!candidates.has(pid) && candidates.has(raw.parentPid) && !ancestors.has(raw.parentPid)) {
      candidates.add(pid); rows.push({ pid, executable: raw.executable, reason: 'descendant' }); expanded = true
    }
  }
  const installationOf = (pid: number) => {
    const visited = new Set<number>()
    while (candidates.has(pid) && !visited.has(pid)) {
      visited.add(pid)
      const raw = all.get(pid)
      if (!raw) break
      const { paths, executes } = executionEvidence(raw.command, procArgv(pid))
      if (executes(resolve(binaryPath)) || managedRoot && executes(resolve(managedRoot))) return binaryPath
      const launcher = paths.find(path => isAbsolute(path) && ['icode', 'chrys'].includes(basename(path)))
      if (launcher) return launcher
      pid = raw.parentPid
    }
  }
  const enriched = await Promise.all(rows.map(async row => {
    let owner = icodeProcessOwner(row.pid), parent = all.get(row.pid)?.parentPid
    const visited = new Set<number>()
    while (!owner && parent && !visited.has(parent)) { visited.add(parent); owner = icodeProcessOwner(parent); parent = all.get(parent)?.parentPid }
    if (owner?.kind === 'maintenance') return undefined
    const entry = owner?.entry ?? installationOf(row.pid)
    if (scope === 'installation' && entry && resolve(entry) !== resolve(binaryPath)) return undefined
    const identified = await identifyPosixProcess(row)
    return { ...(identified ?? row), parentPid: all.get(row.pid)?.parentPid, installationEntry: entry, sessions: owner?.sessions?.(),
      ...(ancestors.has(row.pid) ? { canTerminate: false, protectedReason: 'Teams 的上级进程，必须手动退出' } : !identified ? { canTerminate: false, protectedReason: '进程快照后未能核对身份，等待复查' } : !entry ? { canTerminate: false, protectedReason: '未能关联到具体安装，请手动退出' } : {}) }
  }))
  return enriched.filter((row): row is NonNullable<typeof row> => Boolean(row))
}

export function hasActiveChrysProcess(output: string, current: number, binaryPath: string, userHome: string): boolean {
  return findActiveChrysProcesses(output, current, binaryPath, userHome).length > 0
}

const shellWrappers = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish', 'busybox'])
const pythonExecutable = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/
const inspectingCommands = new Set(['grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'less', 'more', 'awk', 'sed', 'vi', 'vim', 'nvim', 'nano', 'emacs', 'find', 'ls', 'stat', 'du', 'file', 'strings', 'xxd', 'od', 'diff', 'cmp', 'md5sum', 'sha1sum', 'sha256sum', 'shasum', 'realpath', 'readlink', 'wc', 'sort', 'uniq'])
const shellCommandFlag = /^-[^-]*c/
const environmentAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/

function commandTokens(line: string): string[] {
  return (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(token => token.replace(/^(['"])(.*)\1$/s, '$2'))
}

function resolveExecution(tokens: string[]): { argv: string[]; commandStrings: string[] } {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (environmentAssignment.test(token)) { index++; continue }
    const wrapper = basename(token)
    if (wrapper === 'env') { index++; while (index < tokens.length && tokens[index]!.startsWith('-')) index++; continue }
    if (shellWrappers.has(wrapper)) {
      index++
      let inline = false
      while (index < tokens.length && tokens[index]!.startsWith('-')) {
        if (shellCommandFlag.test(tokens[index]!)) inline = true
        index++
      }
      if (index >= tokens.length) return { argv: [], commandStrings: [] }
      const rest = tokens.slice(index)
      if (!inline) return resolveExecution(rest)
      const source = rest.join(' ')
      const inner = resolveExecution(commandTokens(source))
      return { argv: inner.argv, commandStrings: [source, ...inner.commandStrings] }
    }
    break
  }
  return { argv: tokens.slice(index), commandStrings: [] }
}

export function executingPaths(commandLine: string): string[] {
  return executedPaths(resolveExecution(commandTokens(commandLine)).argv)
}

function executedPaths(argv: string[]): string[] {
  const entry = argv[0]
  if (!entry) return []
  const paths = [entry]
  if (pythonExecutable.test(basename(entry))) {
    const script = argv.slice(1).find(token => !token.startsWith('-'))
    if (script) paths.push(script)
  }
  return paths
}

function procArgv(pid: number): string[] | undefined {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')
    if (argv.at(-1) === '') argv.pop()
    return argv[0] ? argv : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ESRCH' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR') return undefined
    throw error
  }
}

function observedArgv(argv: string[] | undefined, commandLine: string): string[] | undefined {
  if (!argv?.length || !commandLine) return undefined
  const joined = argv.join(' ')
  return joined === commandLine || joined.startsWith(commandLine) ? argv : undefined
}

function withinTarget(path: string, target: string): boolean {
  return path === target || path.startsWith(target.endsWith(sep) ? target : `${target}${sep}`)
}

function mentionsTarget(command: string, target: string): boolean {
  for (let at = command.indexOf(target); at >= 0; at = command.indexOf(target, at + 1)) {
    const before = command[at - 1]
    const after = command[at + target.length]
    if ((before === undefined || /[\s"']/.test(before)) && (after === undefined || /[\s"']/.test(after) || after === sep)) return true
  }
  return false
}

function executionEvidence(commandLine: string, actualArgv?: string[]) {
  const argv = observedArgv(actualArgv, commandLine)
  const execution = resolveExecution(argv ?? commandTokens(commandLine))
  const paths = executedPaths(execution.argv)
  const commands = argv ? execution.commandStrings : [commandLine]
  const inspecting = inspectingCommands.has(basename(execution.argv[0] ?? ''))
  return { paths, executes: (target: string) => paths.some(entry => withinTarget(entry, target))
    || (!inspecting && commands.some(command => mentionsTarget(command, target))) }
}

export function findActiveChrysProcesses(output: string, current: number, binaryPath: string, userHome: string, managedRoot?: string, argvOf: (pid: number) => string[] | undefined = procArgv): ChrysProcessBlocker[] {
  const rows = output.split(/\r?\n/).map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/)
    return match && { pid: Number(match[1]), ppid: Number(match[2]), executable: match[4].toLowerCase(), commandLine: match[5] }
  }).filter((value): value is { pid: number; ppid: number; executable: string; commandLine: string } => Boolean(value))
  const parents = new Map(rows.map(row => [row.pid, row.ppid]))
  const ancestors = new Set<number>()
  for (let pid: number | undefined = current; pid && !ancestors.has(pid); pid = parents.get(pid)) ancestors.add(pid)
  const home = resolve(userHome)
  const standardLauncher = resolve(join(home, '.local', 'bin', 'chrys'))
  const broadUserProcessMatch = [standardLauncher, resolve(join(home, '.local', 'bin', 'icode'))].some(entry => resolve(binaryPath) === entry)
  const runtimeRoots = [
    resolve(join(home, 'Library', 'Application Support', 'pyapp', 'chrys')),
    resolve(broadUserProcessMatch && process.env.XDG_DATA_HOME ? process.env.XDG_DATA_HOME : join(home, '.local', 'share'), 'pyapp', 'chrys'),
  ]
  const launcher = resolve(binaryPath)
  const managed = managedRoot ? resolve(managedRoot) : undefined
  return rows.flatMap(({ pid, executable, commandLine }) => {
    if (ancestors.has(pid)) return []
    const { executes } = executionEvidence(commandLine, argvOf(pid))
    const reason: ChrysProcessBlocker['reason'] | undefined = executes(launcher) ? 'launcher'
      : managed && executes(managed) ? 'runtime'
        : runtimeRoots.some(root => executes(root)) ? 'runtime'
          : broadUserProcessMatch && /^(?:icode|chrys|chrys-runtime)$/.test(executable) ? 'process-name'
            : broadUserProcessMatch && /chrys\.(?:cli|app\.cli|app\.tui)/.test(commandLine) ? 'command' : undefined
    return reason ? [{ pid, executable, reason }] : []
  })
}
