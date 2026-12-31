// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { recordCandidate } from '@icode-teams/plugin-sdk/node/local-terminal'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, open, readFile, realpath, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { signalProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { launchPathIdentity as fileIdentity, launchContextDigest, mergeLaunchEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { linuxCliSearchDirectories } from '@icode-teams/plugin-sdk/node/local-terminal'

const execute = promisify(execFile)

export interface OpenCodeLaunch {
  command: string
  args: string[]
  binding: string
}

export class OpenCodeLaunchError extends Error {
  constructor(readonly reason: 'unsupported-shim' | 'invalid-package' | 'missing-node', message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export function openCodeEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return environment[name]
  const values = Object.entries(environment).filter(([key, value]) => key.toUpperCase() === name.toUpperCase() && value !== undefined).map(([, value]) => value!)
  if (new Set(values).size > 1) throw new Error(`OpenCode environment has conflicting ${name} values`)
  return values[0]
}

export async function resolveOpenCodeEntry(command: string, environment: NodeJS.ProcessEnv) {
  if (!command || command.includes('\0')) throw new Error('OpenCode command is invalid')
  const names = process.platform === 'win32' && !/\.[a-z]+$/i.test(command)
    ? (openCodeEnvironmentValue(environment, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => command + ext.toLowerCase()) : [command]
  const direct = isAbsolute(command) || /[\\/]/.test(command)
  const directories = direct
    ? []
    : process.platform === 'linux'
      ? [...new Set([...await linuxCliSearchDirectories(environment), join(environment.HOME || homedir(), '.opencode', 'bin')])]
      : (openCodeEnvironmentValue(environment, 'PATH') ?? '').split(delimiter).filter(Boolean)
  const candidates = direct
    ? names.map(name => resolve(name))
    : directories.flatMap(dir => names.map(name => join(dir, name)))
  for (const entry of candidates) {
    recordCandidate(entry)
    let target: string
    try { target = await realpath(entry) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (!(await stat(target)).isFile()) throw new Error('OpenCode entry is not an executable file')
    await access(target, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return { entry: process.platform === 'win32' && entry.toLowerCase() === target.toLowerCase() ? target : entry, target }
  }
  throw Object.assign(new Error('OpenCode command was not found'), { code: 'ENOENT' })
}

async function smallFile(path: string) {
  const info = await stat(path)
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('OpenCode npm entry metadata must be a file no larger than 64 KiB')
  return await readFile(path, 'utf8')
}

async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('OpenCode launcher target is not a regular file')
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    return buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/, 1)[0] ?? ''
  } finally {
    await handle.close()
  }
}

function npmShim(source: string): { path: string; node: boolean } {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
  if (header.some((line, index) => lines[index] !== line)) throw new OpenCodeLaunchError('unsupported-shim', 'OpenCode Windows entry is not a supported npm cmd-shim')
  const body = lines.slice(header.length)
  const direct = body.length === 1 && body[0].match(/^"%dp0%\\([^"\r\n]+)" +%\*$/)
  if (direct) return { path: direct[1], node: false }
  const nodeHeader = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']
  const node = body.length === 7 && nodeHeader.every((line, index) => body[index] === line)
    && body[6].match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\([^"\r\n]+)" +%\*$/)
  if (node) return { path: node[1], node: true }
  throw new OpenCodeLaunchError('unsupported-shim', 'OpenCode Windows entry is not a supported npm cmd-shim')
}

export async function resolveOpenCodeLaunch(
  entry: string,
  target: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<OpenCodeLaunch> {
  let command = entry, args: string[] = []
  const identities: string[][] = [await fileIdentity(target)]
  if (platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(entry)) {
    if (!/\.cmd$/i.test(entry)) throw new OpenCodeLaunchError('unsupported-shim', 'OpenCode Windows script entry must be a supported npm .cmd shim')
    const source = await smallFile(target), shim = npmShim(source)
    const normalizedShimPath = shim.path.replaceAll('\\', '/')
    const location = normalizedShimPath.match(/^(node_modules\/|\.\.\/)((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)\/(.+)$/i)
    if (!location || /["%^&|<>\0]/.test(shim.path) || normalizedShimPath.split('/').slice(1).includes('..')) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm shim has an invalid package target')
    const root = resolve(dirname(entry), location[1], location[2]), script = resolve(root, location[3])
    const inside = relative(root, script)
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm target is outside its package')
    const metadata = await smallFile(join(root, 'package.json'))
    const manifest: unknown = JSON.parse(metadata)
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm package metadata is invalid')
    const pkg = manifest as { name?: unknown; bin?: unknown }
    const binName = basename(entry).replace(/\.cmd$/i, '').toLowerCase()
    const bins = pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) ? Object.entries(pkg.bin).filter(([name]) => name.toLowerCase() === binName) : []
    const bin = typeof pkg.bin === 'string' ? pkg.bin : bins.length === 1 ? bins[0][1] : undefined
    if (pkg.name !== location[2] || typeof bin !== 'string' || resolve(root, bin) !== script) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm shim does not match its package bin declaration')
    identities.push(await fileIdentity(script))
    if (shim.node) {
      if (!/^#!\s*(?:\/usr\/bin\/env\s+)?node\s*$/.test(await readFirstLine(script))) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm script does not declare the expected Node interpreter')
      const localNode = join(dirname(entry), 'node.exe')
      let hasLocalNode = true
      try { await stat(localNode) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; hasLocalNode = false }
      if (hasLocalNode) command = localNode
      else {
        try { command = (await resolveOpenCodeEntry('node.exe', environment)).target }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          throw new OpenCodeLaunchError('missing-node', 'The npm entry requires node.exe, but it was not found beside the entry or in PATH', { cause: error })
        }
      }
      identities.push(await fileIdentity(command))
      args = [script]
    } else {
      if (!/\.(exe|com)$/i.test(script)) throw new OpenCodeLaunchError('invalid-package', 'OpenCode npm binary target must be an executable file')
      command = script
    }
  }
  const binding = launchContextDigest({ adapterId: 'opencode', entry, target, command, args, files: identities, environment })
  return { command, args, binding }
}

export async function terminateOpenCodeProcess(child: ChildProcess, environment: NodeJS.ProcessEnv) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return }
  const systemRoot = openCodeEnvironmentValue(environment, 'SYSTEMROOT')
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('OpenCode process cleanup requires an absolute SystemRoot')
  try { await signalProcessTree(child.pid, 'SIGKILL', { env: { SystemRoot: systemRoot }, timeoutMs: 10_000 }) }
  catch (error) { if (child.exitCode === null && child.signalCode === null) throw new Error(`OpenCode process tree cleanup failed (${(error as NodeJS.ErrnoException).code ?? 'process error'})`) }
}

export async function openCodeProcessEnvironment(environment: NodeJS.ProcessEnv) {
  if (process.platform !== 'win32') return { env: environment }
  const parent = openCodeEnvironmentValue(environment, 'TMP') || openCodeEnvironmentValue(environment, 'TEMP') || tmpdir()
  if (!isAbsolute(parent)) throw new Error('OpenCode requires an absolute temporary directory')
  const directory = await mkdtemp(join(parent, 'icode-opencode-'))
  return {
    env: mergeLaunchEnvironment(environment, { TMP: directory, TEMP: directory, TMPDIR: directory }),
    dispose: () => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  }
}

export async function executeOpenCode(command: string, args: string[], options: { timeout: number; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; windowsHide: boolean; killSignal?: NodeJS.Signals }): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== 'win32') return execute(command, args, options)
  const execution = await openCodeProcessEnvironment(options.env ?? process.env)
  let child
  try {
    child = spawn(command, args, { env: execution.env, cwd: options.cwd, windowsHide: options.windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    await execution.dispose?.()
    throw error
  }
  return new Promise((resolve, reject) => {
    let termination: Promise<void> | undefined, failure: Error | undefined
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] }, sizes = { stdout: 0, stderr: 0 }
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      termination = terminateOpenCodeProcess(child, options.env ?? process.env)
      void termination.catch(reject)
    }
    for (const stream of ['stdout', 'stderr'] as const) child[stream].on('data', (chunk: Buffer) => {
      if (failure) return
      sizes[stream] += chunk.length
      if (sizes[stream] > (options.maxBuffer ?? 1024 * 1024)) {
        fail(Object.assign(new Error(`OpenCode ${stream} exceeded its output limit`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      } else output[stream].push(chunk)
    })
    child.once('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      void (async () => {
        await execution.dispose?.()
        await termination
        if (failure) throw failure
        const stdout = Buffer.concat(output.stdout).toString('utf8'), stderr = Buffer.concat(output.stderr).toString('utf8')
        if (code !== 0) throw Object.assign(new Error(`OpenCode command exited (${code ?? signal})`), { code, signal, stdout, stderr })
        return { stdout, stderr }
      })().then(resolve, reject)
    })
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`OpenCode command timed out after ${options.timeout} ms`), { killed: true, signal: 'SIGKILL', code: null }))
    }, options.timeout)
  })
}
