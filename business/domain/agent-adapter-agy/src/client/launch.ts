// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, open, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { signalProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'

const execute = promisify(execFile)

export interface AgyLaunch {
  command: string
  args: string[]
  env?: Record<string, string>
  binding: string
}

export class AgyLaunchError extends Error {
  constructor(readonly reason: 'unsupported-shim' | 'invalid-package' | 'missing-node', message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export function agyEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'win32') return environment[name]
  const values = Object.entries(environment)
    .filter(([key, value]) => key.toUpperCase() === name.toUpperCase() && value !== undefined)
    .map(([, value]) => value!)
  if (new Set(values).size > 1) throw new Error(`Antigravity CLI environment has conflicting ${name} values`)
  return values[0]
}

export async function resolveAgyEntry(
  command: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<{ entry: string; target: string }> {
  if (!command || command.includes('\0')) throw new Error('Antigravity CLI command is invalid')
  if (platform !== 'win32') {
    const target = await resolveCliEntry(command, environment)
    const direct = isAbsolute(command) || command.includes('/')
    return { entry: direct ? resolve(command) : target, target }
  }
  const names = !/\.[a-z]+$/i.test(command)
    ? (agyEnvironmentValue(environment, 'PATHEXT', platform) ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => command + ext.toLowerCase())
    : [command]
  const candidates = isAbsolute(command) || /[\\/]/.test(command)
    ? names.map(name => resolve(name))
    : (agyEnvironmentValue(environment, 'PATH', platform) ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean).flatMap(dir => names.map(name => join(dir, name)))
  for (const entry of candidates) {
    let target: string
    try { target = await realpath(entry) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (!(await stat(target)).isFile()) throw new Error('Antigravity CLI entry is not an executable file')
    await access(target, constants.F_OK)
    return { entry: entry.toLowerCase() === target.toLowerCase() ? target : entry, target }
  }
  throw Object.assign(new Error('Antigravity CLI command was not found'), { code: 'ENOENT' })
}

async function smallFile(path: string): Promise<string> {
  const info = await stat(path)
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('Antigravity CLI launcher metadata must be a file no larger than 64 KiB')
  return await readFile(path, 'utf8')
}

async function readFirstLine(path: string): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw new Error('Antigravity CLI launch target is not a regular file')
    const buffer = Buffer.alloc(512)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const chunk = buffer.subarray(0, bytesRead).toString('utf8')
    const lineEnd = chunk.search(/\r?\n/)
    return lineEnd >= 0 ? chunk.slice(0, lineEnd) : chunk
  } finally {
    await handle.close()
  }
}

interface ParsedNpmShim {
  path: string
  node: boolean
}

function parseWindowsNpmShim(source: string): ParsedNpmShim {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
  if (header.every((line, index) => lines[index] === line)) {
    const body = lines.slice(header.length)
    const direct = body.length === 1 && body[0].match(/^"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (direct) return { path: direct[1], node: false }
    const nodeHeader = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']
    const node = body.length === 7 && nodeHeader.every((line, index) => body[index] === line)
      && body[6].match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (node) return { path: node[1], node: true }
  }
  throw new AgyLaunchError('unsupported-shim', 'Antigravity CLI Windows entry is not a supported npm .cmd launcher')
}

async function fileIdentity(path: string): Promise<string[]> {
  const target = await realpath(path)
  const info = await stat(target, { bigint: true })
  if (!info.isFile()) throw new Error('Antigravity CLI launch target is not a regular file')
  return [target, String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]
}

export async function resolveAgyLaunch(
  entry: string,
  target: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<AgyLaunch> {
  let command = entry
  let args: string[] = []
  const identities: unknown[] = [await fileIdentity(target)]
  if (platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(entry)) {
    if (!/\.cmd$/i.test(entry)) throw new AgyLaunchError('unsupported-shim', 'Antigravity CLI Windows script entry must be a supported .cmd launcher')
    const source = await smallFile(target)
    const shim = parseWindowsNpmShim(source)
    identities.push(source)
    const location = shim.path.match(/^(node_modules\\|\.\.\\)((?:@[a-z0-9_.-]+\\)?[a-z0-9_.-]+)\\(.+)$/i)
    if (!location || /["%^&|<>\0]/.test(shim.path) || shim.path.split('\\').slice(1).includes('..')) {
      throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm shim has an invalid package target')
    }
    const root = resolve(dirname(entry), location[1]!.replaceAll('\\', sep), location[2]!.replaceAll('\\', sep))
    const script = resolve(root, location[3]!.replaceAll('\\', sep))
    const inside = relative(root, script)
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
      throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm target is outside its package')
    }
    const metadata = await smallFile(join(root, 'package.json'))
    const manifest: unknown = JSON.parse(metadata)
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm package metadata is invalid')
    }
    const pkg = manifest as { name?: unknown; bin?: unknown }
    const binName = basename(entry).replace(/\.cmd$/i, '').toLowerCase()
    const bins = pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)
      ? Object.entries(pkg.bin).filter(([name]) => name.toLowerCase() === binName)
      : []
    const bin = typeof pkg.bin === 'string' ? pkg.bin : bins.length === 1 ? bins[0][1] : undefined
    if (pkg.name !== location[2]!.replaceAll('\\', '/') || typeof bin !== 'string' || resolve(root, bin) !== script) {
      throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm shim does not match its package bin declaration')
    }
    identities.push(metadata, await fileIdentity(script))
    if (shim.node) {
      if (!/^#!\s*(?:\/usr\/bin\/env\s+)?node\s*(?:\r?\n|$)/.test(await readFirstLine(script))) {
        throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm script does not declare the expected Node interpreter')
      }
      const localNode = join(dirname(entry), 'node.exe')
      let hasLocalNode = true
      try { await stat(localNode) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; hasLocalNode = false }
      if (hasLocalNode) command = localNode
      else {
        try { command = (await resolveAgyEntry('node.exe', environment, platform)).target }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          throw new AgyLaunchError('missing-node', 'The npm entry requires node.exe, but it was not found beside the entry or in PATH', { cause: error })
        }
      }
      identities.push(await fileIdentity(command))
      args = [script]
    } else {
      if (!/\.(exe|com)$/i.test(script)) throw new AgyLaunchError('invalid-package', 'Antigravity CLI npm binary target must be an executable file')
      command = script
    }
  }
  const binding = createHash('sha256').update(JSON.stringify([entry, target, command, args, null, identities])).digest('hex')
  return { command, args, binding }
}

export async function terminateAgyProcess(child: ChildProcess, environment: NodeJS.ProcessEnv): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return }
  const systemRoot = agyEnvironmentValue(environment, 'SYSTEMROOT')
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Antigravity CLI process cleanup requires an absolute SystemRoot')
  try { await signalProcessTree(child.pid, 'SIGKILL', { env: { SystemRoot: systemRoot }, timeoutMs: 10_000 }) }
  catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      throw new Error(`Antigravity CLI process tree cleanup failed (${(error as NodeJS.ErrnoException).code ?? 'process error'})`)
    }
  }
}

export function executeAgy(
  command: string,
  args: string[],
  options: { timeout: number; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; windowsHide: boolean; killSignal?: NodeJS.Signals },
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== 'win32') {
    return execute(command, args, options).then(
      result => ({ stdout: result.stdout, stderr: '' }),
      (error: unknown) => {
        const detail = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: string | number | null }
        if (detail?.killed && detail.signal === 'SIGKILL' && detail.code === null) {
          throw Object.assign(new Error(`Antigravity CLI command timed out after ${options.timeout} ms`), { killed: true, signal: 'SIGKILL', code: null })
        }
        throw Object.assign(new Error(`Antigravity CLI command exited (${detail?.code ?? detail?.signal ?? 'error'})`), { code: detail?.code, signal: detail?.signal })
      },
    )
  }
  return new Promise((resolvePromise, reject) => {
    let termination: Promise<void> | undefined
    let failure: Error | undefined
    const child = spawn(command, args, { env: options.env, cwd: options.cwd, windowsHide: options.windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = { stdout: [] as Buffer[] }
    const sizes = { stdout: 0, stderr: 0 }
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      termination = terminateAgyProcess(child, options.env ?? process.env)
      void termination.catch(reject)
    }
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return
      sizes.stdout += chunk.length
      if (sizes.stdout > (options.maxBuffer ?? 1024 * 1024)) {
        fail(Object.assign(new Error('Antigravity CLI stdout exceeded its output limit'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      } else output.stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (failure) return
      sizes.stderr += chunk.length
      if (sizes.stderr > (options.maxBuffer ?? 1024 * 1024)) {
        fail(Object.assign(new Error('Antigravity CLI stderr exceeded its output limit'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      }
    })
    child.once('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      void (async () => {
        await termination
        if (failure) throw failure
        const stdout = Buffer.concat(output.stdout).toString('utf8')
        if (code !== 0) throw Object.assign(new Error(`Antigravity CLI command exited (${code ?? signal})`), { code, signal })
        return { stdout, stderr: '' }
      })().then(resolvePromise, reject)
    })
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`Antigravity CLI command timed out after ${options.timeout} ms`), { killed: true, signal: 'SIGKILL', code: null }))
    }, options.timeout)
  })
}
