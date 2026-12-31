// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchPathIdentity as fileIdentity, launchContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, open, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { signalProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'

const execute = promisify(execFile)

export interface ClaudeCodeLaunch {
  command: string
  args: string[]
  env?: Record<string, string>
  binding: string
}

export class ClaudeCodeLaunchError extends Error {
  constructor(
    readonly reason: 'unsupported-shim' | 'invalid-package' | 'missing-node',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
  }
}

export function claudeEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return environment[name]
  const values = Object.entries(environment)
    .filter(([key, value]) => key.toUpperCase() === name.toUpperCase() && value !== undefined)
    .map(([, value]) => value!)
  if (new Set(values).size > 1) throw new Error(`Claude Code environment has conflicting ${name} values`)
  return values[0]
}

function windowsDefaultCandidates(command: string, environment: NodeJS.ProcessEnv): string[] {
  if (process.platform !== 'win32' || command.toLowerCase() !== 'claude') return []
  const paths: string[] = []
  const userProfile = claudeEnvironmentValue(environment, 'USERPROFILE')?.trim()
  if (userProfile) {
    paths.push(join(userProfile, '.local', 'bin', 'claude.exe'))
    paths.push(join(userProfile, '.local', 'bin', 'claude.cmd'))
  }
  const appData = claudeEnvironmentValue(environment, 'APPDATA')?.trim()
  if (appData) {
    paths.push(join(appData, 'npm', 'claude.cmd'))
  }
  return paths
}

export async function resolveClaudeEntry(command: string, environment: NodeJS.ProcessEnv): Promise<{ entry: string; target: string }> {
  if (!command || command.includes('\0')) throw new Error('Claude Code command is invalid')
  if (process.platform !== 'win32') {
    const target = await resolveCliEntry(command, environment)
    const direct = isAbsolute(command) || command.includes(sep)
    return { entry: direct ? resolve(command) : target, target }
  }
  const names = !/\.[a-z]+$/i.test(command)
    ? (claudeEnvironmentValue(environment, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => command + ext.toLowerCase())
    : [command]
  const candidates = isAbsolute(command) || /[\\/]/.test(command)
    ? names.map(name => resolve(name))
    : [
        ...(claudeEnvironmentValue(environment, 'PATH') ?? '').split(delimiter).filter(Boolean).flatMap(dir => names.map(name => join(dir, name))),
        ...windowsDefaultCandidates(command, environment),
      ]
  for (const entry of candidates) {
    let target: string
    try { target = await realpath(entry) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (!(await stat(target)).isFile()) throw new Error('Claude Code entry is not an executable file')
    await access(target, constants.F_OK)
    return { entry: entry.toLowerCase() === target.toLowerCase() ? target : entry, target }
  }
  throw Object.assign(new Error('Claude Code command was not found'), { code: 'ENOENT' })
}

async function smallFile(path: string): Promise<string> {
  const info = await stat(path)
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('Claude Code launcher metadata must be a file no larger than 64 KiB')
  return await readFile(path, 'utf8')
}

async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Claude Code launcher target is not a regular file')
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? ''
  } finally {
    await handle.close()
  }
}

function parseWindowsNpmShim(source: string): { path: string; node: boolean } {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
  if (header.every((line, index) => lines[index] === line)) {
    const body = lines.slice(header.length)
    const direct = body.length === 1 && body[0]!.match(/^"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (direct) return { path: direct[1]!, node: false }
    const nodeHeader = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']
    const node = body.length === 7 && nodeHeader.every((line, index) => body[index] === line)
      && body[6]!.match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (node) return { path: node[1]!, node: true }
  }
  throw new ClaudeCodeLaunchError('unsupported-shim', 'Claude Code Windows entry is not a supported npm .cmd launcher')
}

export async function resolveClaudeLaunch(
  entry: string,
  target: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<ClaudeCodeLaunch> {
  let command = entry
  let args: string[] = []
  const identities: string[][] = [await fileIdentity(target)]
  if (platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(entry)) {
    if (!/\.cmd$/i.test(entry)) {
      throw new ClaudeCodeLaunchError('unsupported-shim', 'Claude Code Windows script entry must be a supported .cmd launcher')
    }
    const source = await smallFile(target)
    const shim = parseWindowsNpmShim(source)
    const normalizedShimPath = shim.path.replaceAll('\\', '/')
    const location = normalizedShimPath.match(/^(node_modules\/|\.\.\/)((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)\/(.+)$/i)
    if (!location || /["%^&|<>\0]/.test(shim.path) || normalizedShimPath.split('/').slice(1).includes('..')) {
      throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm shim has an invalid package target')
    }
    const root = resolve(dirname(entry), location[1]!, location[2]!)
    const script = resolve(root, location[3]!)
    const inside = relative(root, script)
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
      throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm target is outside its package')
    }
    const metadata = await smallFile(join(root, 'package.json'))
    const manifest: unknown = JSON.parse(metadata)
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm package metadata is invalid')
    }
    const pkg = manifest as { name?: unknown; bin?: unknown }
    const binName = basename(entry).replace(/\.cmd$/i, '').toLowerCase()
    const bins = pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)
      ? Object.entries(pkg.bin).filter(([name]) => name.toLowerCase() === binName)
      : []
    const bin = typeof pkg.bin === 'string' ? pkg.bin : bins.length === 1 ? bins[0]![1] : undefined
    if (pkg.name !== location[2]! || typeof bin !== 'string' || resolve(root, bin) !== script) {
      throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm shim does not match its package bin declaration')
    }
    identities.push(await fileIdentity(script))
    if (shim.node) {
      if (!/^#!\s*(?:\/usr\/bin\/env\s+)?node\s*$/.test(await readFirstLine(script))) {
        throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm script does not declare the expected Node interpreter')
      }
      const localNode = join(dirname(entry), 'node.exe')
      let hasLocalNode = true
      try { await stat(localNode) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        hasLocalNode = false
      }
      if (hasLocalNode) command = localNode
      else {
        try { command = (await resolveClaudeEntry('node.exe', environment)).target }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          throw new ClaudeCodeLaunchError('missing-node', 'The npm entry requires node.exe, but it was not found beside the entry or in PATH', { cause: error })
        }
      }
      identities.push(await fileIdentity(command))
      args = [script]
    } else {
      if (!/\.(exe|com)$/i.test(script)) {
        throw new ClaudeCodeLaunchError('invalid-package', 'Claude Code npm binary target must be an executable file')
      }
      command = script
    }
  }
  const binding = launchContextDigest({ adapterId: 'claude-code', entry, target, command, args, files: identities, environment })
  return { command, args, binding }
}

export async function terminateClaudeProcess(child: ChildProcess, environment: NodeJS.ProcessEnv, detached = false): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') {
    if (detached) {
      try {
        process.kill(-child.pid, 'SIGKILL')
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
    child.kill('SIGKILL')
    return
  }
  const systemRoot = claudeEnvironmentValue(environment, 'SYSTEMROOT')
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Claude Code process cleanup requires an absolute SystemRoot')
  try {
    await signalProcessTree(child.pid, 'SIGKILL', { env: { SystemRoot: systemRoot }, timeoutMs: 10_000 })
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      throw new Error(`Claude Code process tree cleanup failed (${(error as NodeJS.ErrnoException).code ?? 'process error'})`)
    }
  }
}

export function executeClaude(
  command: string,
  args: string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; windowsHide: boolean; killSignal?: NodeJS.Signals },
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== 'win32') return execute(command, args, options)
  return new Promise((resolvePromise, reject) => {
    let termination: Promise<void> | undefined
    let failure: Error | undefined
    const child = spawn(command, args, { env: options.env, cwd: options.cwd, windowsHide: options.windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
    const sizes = { stdout: 0, stderr: 0 }
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      termination = terminateClaudeProcess(child, options.env ?? process.env)
      void termination.catch(reject)
    }
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream].on('data', (chunk: Buffer) => {
        if (failure) return
        sizes[stream] += chunk.length
        if (sizes[stream] > (options.maxBuffer ?? 1024 * 1024)) {
          fail(Object.assign(new Error(`Claude Code ${stream} exceeded its output limit`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
        } else {
          output[stream].push(chunk)
        }
      })
    }
    child.once('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      void (async () => {
        await termination
        if (failure) throw failure
        const stdout = Buffer.concat(output.stdout).toString('utf8')
        const stderr = Buffer.concat(output.stderr).toString('utf8')
        if (code !== 0) throw Object.assign(new Error(`Claude Code command exited (${code ?? signal})`), { code, signal, stdout, stderr })
        return { stdout, stderr }
      })().then(resolvePromise, reject)
    })
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`Claude Code command timed out after ${options.timeout} ms`), { killed: true, signal: 'SIGKILL', code: null }))
    }, options.timeout)
  })
}
