// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { recordCandidate } from '@icode-teams/plugin-sdk/node/local-terminal'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { constants } from 'node:fs'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { satisfies, validRange } from 'semver'
import { signalProcessTree } from '@icode-teams/plugin-sdk/node/process-tree'
import { linuxCliSearchDirectories } from '@icode-teams/plugin-sdk/node/local-terminal'
import { remoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { launchPathIdentity as fileIdentity, launchContextDigest, launchEnvironmentDigest, mergeLaunchEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'

const execute = promisify(execFile)

export interface DshLaunch {
  command: string
  args: string[]
  env?: Record<string, string>
  binding: string
}

export class DshLaunchError extends Error {
  constructor(readonly reason: 'unsupported-shim' | 'invalid-package' | 'missing-node' | 'missing-runtime', message: string, options?: ErrorOptions) {
    super(message, options)
  }
}

export function dshEnvironmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return environment[name]
  const values = Object.entries(environment).filter(([key, value]) => key.toUpperCase() === name.toUpperCase() && value !== undefined).map(([, value]) => value!)
  if (new Set(values).size > 1) throw new Error(`DeepSeek Harness environment has conflicting ${name} values`)
  return values[0]
}

function desktopDefaultCandidates(command: string, environment: NodeJS.ProcessEnv): string[] {
  if (command !== 'dsh') return []
  const paths: string[] = []
  if (process.platform === 'win32') {
    const localAppData = dshEnvironmentValue(environment, 'LOCALAPPDATA')?.trim()
    if (localAppData) paths.push(join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
    const programFiles = dshEnvironmentValue(environment, 'ProgramFiles')?.trim()
    if (programFiles) paths.push(join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'))
  } else if (process.platform === 'darwin') {
    const home = dshEnvironmentValue(environment, 'HOME')?.trim()
    if (home) {
      paths.push('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh')
      paths.push(join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'))
    }
  }
  return paths
}

export async function resolveDshEntry(command: string, environment: NodeJS.ProcessEnv) {
  const names = process.platform === 'win32' && !/\.[a-z]+$/i.test(command)
    ? (dshEnvironmentValue(environment, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => command + ext.toLowerCase())
    : [command]
  const direct = isAbsolute(command) || /[\\/]/.test(command)
  const automaticLinux = process.platform === 'linux' && !direct && command === 'dsh' && environment.ICODE_DSH_COMMAND === undefined
  const candidates = direct ? names.map(name => resolve(name))
    : [
        ...(automaticLinux ? await linuxCliSearchDirectories(environment) : (dshEnvironmentValue(environment, 'PATH') ?? '').split(delimiter).filter(Boolean))
          .flatMap(dir => names.map(name => join(dir, name))),
        ...desktopDefaultCandidates(command, environment),
      ]
  let windowsShim: string | undefined
  for (const entry of candidates) {
    recordCandidate(entry)
    let target: string
    try { target = await realpath(entry) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (!(await stat(target)).isFile()) throw new Error('DeepSeek Harness entry is not an executable file')
    if (automaticLinux && /\/AppData\/Roaming\/npm\/dsh$/i.test(entry) && await installedFile(entry + '.cmd')) {
      windowsShim = entry
      continue
    }
    await access(target, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return { entry: process.platform === 'win32' && entry.toLowerCase() === target.toLowerCase() ? target : entry, target }
  }
  if (windowsShim) throw new DshLaunchError('unsupported-shim', 'Only a Windows npm launcher was found: ' + windowsShim)
  throw Object.assign(new Error('DeepSeek Harness command was not found'), { code: 'ENOENT' })
}

async function installedFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error }
}

async function usesEnvNode(target: string) {
  if ((await stat(target)).size > 64 * 1024) return false
  return /^#!\s*\/usr\/bin\/env[ \t]+node[ \t]*\r?\n/.test(await smallFile(target))
}

const nodeVersions = new Map<string, Promise<string>>()
async function checkedNodeVersion(node: string, entry: string, manifest: string, environment: NodeJS.ProcessEnv, range: string) {
  const files = await Promise.all([node, entry, manifest].map(async path => {
    const info = await stat(path, { bigint: true })
    return [path, await realpath(path), ...[info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].map(String)]
  }))
  const key = JSON.stringify([files, range, launchEnvironmentDigest(environment), remoteTools()?.attempt])
  let result = nodeVersions.get(key)
  if (!result) {
    result = execute(node, ['--version'], { env: environment, timeout: 3000, maxBuffer: 1024, killSignal: 'SIGKILL' })
      .then(({ stdout }) => {
        const version = stdout.trim()
        if (!satisfies(version, range)) {
          const actual = /^v?\d+\.\d+\.\d+$/.test(version) ? version : 'unknown'
          throw new DshLaunchError('missing-runtime', 'DSH requires Node.js ' + range + ' at ' + node + ', current ' + actual)
        }
        return version
      })
    if (nodeVersions.size >= 32) nodeVersions.delete(nodeVersions.keys().next().value!)
    nodeVersions.set(key, result)
    const pending = result
    void result.catch(() => { if (nodeVersions.get(key) === pending) nodeVersions.delete(key) })
  }
  return result
}

async function linuxNodeRuntime(entry: string, target: string, environment: NodeJS.ProcessEnv) {
  const adjacent = join(dirname(entry), 'node')
  let node: string
  if (await installedFile(adjacent)) node = adjacent
  else {
    try { node = (await resolveDshEntry('node', environment)).entry }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      throw new DshLaunchError('missing-node', 'No node binary beside dsh or in PATH', { cause: error })
    }
  }
  await access(node, constants.X_OK)
  let path = environment.PATH
  if (node === adjacent) {
    const dirs = path?.split(':') ?? []
    const index = dirs.indexOf(dirname(node))
    if (index < 0 || (index > 0 && (await resolveDshEntry('node', environment)).entry !== node)) {
      path = [dirname(node), ...dirs.filter(dir => dir && dir !== dirname(node))].join(':')
    }
  }
  const pkg = target.match(/^(.*\/node_modules\/@deepseek-ai\/dsh)\//)
  if (pkg) {
    const manifest = JSON.parse(await smallFile(join(pkg[1], 'package.json')))
    const bin = typeof manifest?.bin === 'string' ? manifest.bin : manifest?.bin?.dsh
    if (manifest?.name !== '@deepseek-ai/dsh' || typeof bin !== 'string' || resolve(pkg[1], bin) !== target) {
      throw new DshLaunchError('invalid-package', 'DSH entry does not match its package bin declaration')
    }
    const range = manifest.engines?.node
    if (range !== undefined) {
      if (typeof range !== 'string' || !validRange(range)) throw new DshLaunchError('invalid-package', 'Invalid DSH engines.node')
      await checkedNodeVersion(node, entry, join(pkg[1], 'package.json'), { ...environment, PATH: path }, range)
    }
  }
  return { node, path }
}

async function smallFile(path: string) {
  const info = await stat(path)
  if (!info.isFile() || info.size > 64 * 1024) throw new Error('DeepSeek Harness launcher metadata must be a file no larger than 64 KiB')
  return await readFile(path, 'utf8')
}

type ParsedWindowsShim =
  | { kind: 'npm'; path: string; node: boolean }
  | { kind: 'desktop'; exe: string; script: string }

function parseWindowsShim(source: string): ParsedWindowsShim {
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (lines.length === 5
    && lines[0].toLowerCase() === '@echo off'
    && lines[1] === 'setlocal DisableDelayedExpansion'
    && lines[2] === 'set "ELECTRON_RUN_AS_NODE=1"'
    && lines[4].toLowerCase() === 'exit /b %errorlevel%') {
    const invoke = lines[3].match(/^"%~dp0([^"\r\n]+)" +--expose-internals +"%~dp0([^"\r\n]+)" +%\*$/)
    if (invoke) return { kind: 'desktop', exe: invoke[1], script: invoke[2] }
  }
  const header = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0']
  if (header.every((line, index) => lines[index] === line)) {
    const body = lines.slice(header.length)
    const direct = body.length === 1 && body[0].match(/^"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (direct) return { kind: 'npm', path: direct[1], node: false }
    const nodeHeader = ['IF EXIST "%dp0%\\node.exe" (', 'SET "_prog=%dp0%\\node.exe"', ') ELSE (', 'SET "_prog=node"', 'SET PATHEXT=%PATHEXT:;.JS;=;%', ')']
    const node = body.length === 7 && nodeHeader.every((line, index) => body[index] === line)
      && body[6].match(/^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" +"%dp0%\\([^"\r\n]+)" +%\*$/)
    if (node) return { kind: 'npm', path: node[1], node: true }
  }
  throw new DshLaunchError('unsupported-shim', 'DeepSeek Harness Windows entry is not a supported npm or Desktop .cmd launcher')
}

export async function resolveDshLaunch(entry: string, target: string, environment: NodeJS.ProcessEnv): Promise<DshLaunch> {
  let command = entry, args: string[] = [], env: Record<string, string> | undefined
  const identities: string[][] = [await fileIdentity(target)]
  if (process.platform === 'linux' && await usesEnvNode(target)) {
    const runtime = await linuxNodeRuntime(entry, target, environment)
    identities.push(await fileIdentity(runtime.node))
    if (runtime.path !== undefined && runtime.path !== environment.PATH) env = { PATH: runtime.path }
  }
  if (process.platform === 'linux' && environment.ICODE_CLIENT_MODE === 'remote-headless') {
    for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME', 'NODE_EXTRA_CA_CERTS']) {
      if (environment[key]) (env ??= {})[key] = environment[key]
    }
  }
  if (process.platform === 'win32' && /\.(cmd|bat|ps1)$/i.test(entry)) {
    if (!/\.cmd$/i.test(entry)) throw new DshLaunchError('unsupported-shim', 'DeepSeek Harness Windows script entry must be a supported .cmd launcher')
    const source = await smallFile(target), shim = parseWindowsShim(source)
    if (shim.kind === 'desktop') {
      if (/["%^&|<>\0]/.test(shim.exe) || /["%^&|<>\0]/.test(shim.script)) {
        throw new DshLaunchError('invalid-package', 'DeepSeek Harness Desktop launcher contains invalid path characters')
      }
      const exePath = resolve(dirname(entry), shim.exe)
      const scriptPath = resolve(dirname(entry), shim.script)
      if (!/\.exe$/i.test(exePath)) throw new DshLaunchError('invalid-package', 'DeepSeek Harness Desktop launcher must target an executable')
      if (!/\.m?js$/i.test(scriptPath)) throw new DshLaunchError('invalid-package', 'DeepSeek Harness Desktop launcher must target a CLI script')
      try { identities.push(await fileIdentity(exePath)) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DshLaunchError('missing-runtime', 'DeepSeek Harness Desktop executable is missing', { cause: error })
        throw error
      }
      const asarMatch = scriptPath.match(/^(.+\.asar)[\\/](.+)$/i)
      if (asarMatch) {
        const [, archivePath, innerPath] = asarMatch
        if (innerPath.split(/[\\/]/).includes('..')) throw new DshLaunchError('invalid-package', 'DeepSeek Harness Desktop archive entry path is invalid')
        try { identities.push(await fileIdentity(archivePath)) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DshLaunchError('missing-runtime', 'DeepSeek Harness Desktop app.asar payload is missing', { cause: error })
          throw error
        }
      } else {
        try { identities.push(await fileIdentity(scriptPath)) }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DshLaunchError('missing-runtime', 'DeepSeek Harness Desktop CLI script is missing', { cause: error })
          throw error
        }
      }
      command = exePath
      args = ['--expose-internals', scriptPath]
      env = { ELECTRON_RUN_AS_NODE: '1' }
    } else {
      const location = shim.path.match(/^(node_modules\\|\.\.\\)((?:@[a-z0-9_.-]+\\)?[a-z0-9_.-]+)\\(.+)$/i)
      if (!location || /["%^&|<>\0]/.test(shim.path) || shim.path.split('\\').slice(1).includes('..')) {
        throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm shim has an invalid package target')
      }
      const root = resolve(dirname(entry), location[1], location[2]), script = resolve(root, location[3])
      const inside = relative(root, script)
      if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
        throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm target is outside its package')
      }
      const metadata = await smallFile(join(root, 'package.json'))
      const manifest: unknown = JSON.parse(metadata)
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm package metadata is invalid')
      }
      const pkg = manifest as { name?: unknown; bin?: unknown }
      const binName = basename(entry).replace(/\.cmd$/i, '').toLowerCase()
      const bins = pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) ? Object.entries(pkg.bin).filter(([name]) => name.toLowerCase() === binName) : []
      const bin = typeof pkg.bin === 'string' ? pkg.bin : bins.length === 1 ? bins[0][1] : undefined
      if (pkg.name !== location[2].replaceAll('\\', '/') || typeof bin !== 'string' || resolve(root, bin) !== script) {
        throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm shim does not match its package bin declaration')
      }
      identities.push(await fileIdentity(script))
      if (shim.node) {
        if (!/^#!\s*(?:\/usr\/bin\/env\s+)?node\s*(?:\r?\n|$)/.test(await smallFile(script))) {
          throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm script does not declare the expected Node interpreter')
        }
        const localNode = join(dirname(entry), 'node.exe')
        let hasLocalNode = true
        try { await stat(localNode) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; hasLocalNode = false }
        if (hasLocalNode) command = localNode
        else {
          try { command = (await resolveDshEntry('node.exe', environment)).target }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            throw new DshLaunchError('missing-node', 'The npm entry requires node.exe, but it was not found beside the entry or in PATH', { cause: error })
          }
        }
        identities.push(await fileIdentity(command))
        args = [script]
      } else {
        if (!/\.(exe|com)$/i.test(script)) throw new DshLaunchError('invalid-package', 'DeepSeek Harness npm binary target must be an executable file')
        command = script
      }
    }
  }
  const binding = launchContextDigest({ adapterId: 'dsh', entry, target, command, args, files: identities, environment: env ? mergeLaunchEnvironment(environment, env) : environment })
  return { command, args, ...(env ? { env } : {}), binding }
}

export async function terminateDshProcess(child: ChildProcess, environment: NodeJS.ProcessEnv) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') { child.kill('SIGKILL'); return }
  const systemRoot = dshEnvironmentValue(environment, 'SYSTEMROOT')
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('DeepSeek Harness process cleanup requires an absolute SystemRoot')
  try { await signalProcessTree(child.pid, 'SIGKILL', { env: { SystemRoot: systemRoot }, timeoutMs: 10_000 }) }
  catch (error) { if (child.exitCode === null && child.signalCode === null) throw new Error(`DeepSeek Harness process tree cleanup failed (${(error as NodeJS.ErrnoException).code ?? 'process error'})`) }
}

export function executeDsh(command: string, args: string[], options: { timeout: number; env?: NodeJS.ProcessEnv; cwd?: string; maxBuffer?: number; windowsHide: boolean; killSignal?: NodeJS.Signals }): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== 'win32') return execute(command, args, options)
  return new Promise((resolvePromise, reject) => {
    let termination: Promise<void> | undefined, failure: Error | undefined
    const child = spawn(command, args, { env: options.env, cwd: options.cwd, windowsHide: options.windowsHide, stdio: ['ignore', 'pipe', 'pipe'] })
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] }, sizes = { stdout: 0, stderr: 0 }
    const fail = (error: Error) => {
      if (failure) return
      failure = error
      termination = terminateDshProcess(child, options.env ?? process.env)
      void termination.catch(reject)
    }
    for (const stream of ['stdout', 'stderr'] as const) child[stream].on('data', (chunk: Buffer) => {
      if (failure) return
      sizes[stream] += chunk.length
      if (sizes[stream] > (options.maxBuffer ?? 1024 * 1024)) {
        fail(Object.assign(new Error(`DeepSeek Harness ${stream} exceeded its output limit`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }))
      } else output[stream].push(chunk)
    })
    child.once('error', error => { failure ??= error })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      void (async () => {
        await termination
        if (failure) throw failure
        const stdout = Buffer.concat(output.stdout).toString('utf8'), stderr = Buffer.concat(output.stderr).toString('utf8')
        if (code !== 0) throw Object.assign(new Error(`DeepSeek Harness command exited (${code ?? signal})`), { code, signal, stdout, stderr })
        return { stdout, stderr }
      })().then(resolvePromise, reject)
    })
    const timer = setTimeout(() => {
      fail(Object.assign(new Error(`DeepSeek Harness command timed out after ${options.timeout} ms`), { killed: true, signal: 'SIGKILL', code: null }))
    }, options.timeout)
  })
}
