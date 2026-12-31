// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { lstat, readdir, realpath, readFile, writeFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { launchPathIdentity } from '@icode-teams/plugin-sdk/node/local-terminal'
import { runChrysCommand, chrysEnvironment, hostPyappDataRoot, searchPath, type ChrysIsolationMode } from './runtime.js'
import { isTrustedPosixIcodeLauncherOwner } from './runtime-command.js'

import type { PathConfidence, ChrysPath, ChrysInstallation } from './installation-types.js'
export type { PathConfidence, ChrysPath, ChrysInstallation } from './installation-types.js'
export interface DiscoveryResult { selected?: string; state: 'none' | 'single' | 'multiple' | 'failed'; installations: ChrysInstallation[]; error?: string }

const inspectionTtlMs = 600_000
const inspectionFailureTtlMs = 10_000
const inspections = new Map<string, { at: number; ttlMs: number; identity: string; runtimeIdentity?: string; runtimeRootIdentity?: string; value: ChrysInstallation }>()
const pendingInspections = new Map<string, Promise<ChrysInstallation>>()
const freshInspections = new Set<string>()
const selfInterfaces = new Map<string, { state: 'unsupported' | 'unavailable'; at: number; error: string }>()
const selfUnavailableRetryMs = 120_000

const inspected = `import json,sys,chrys\nfrom chrys.foundation.platform import get_platform\nfrom chrys.foundation.config.settings import resolve_session_root_dir\np=get_platform()\nprint(json.dumps({'version':chrys.__version__,'python':sys.executable,'prefix':sys.prefix,'config':str(p.config_dir),'sessionRoot':str(resolve_session_root_dir(create=False))}))`

export function installationPaths(config?: string, sessionRoot?: string, python?: string, prefix?: string): Record<string, ChrysPath> {
  const c = config ? resolve(config) : undefined
  const path = (value?: string, confidence: PathConfidence = 'unknown'): ChrysPath => ({ ...(value ? { path: value } : {}), confidence })
  return {
    python: path(python, python ? 'verified' : 'unknown'), pyappRuntime: path(prefix, prefix ? 'verified' : 'unknown'),
    config: path(c, c ? 'verified' : 'unknown'), settings: path(c && join(c, 'settings.yaml'), c ? 'convention' : 'unknown'),
    env: path(c && join(c, '.env'), c ? 'convention' : 'unknown'),
    agents: path(c && join(c, 'agents'), c ? 'convention' : 'unknown'), models: path(c && join(c, 'models'), c ? 'convention' : 'unknown'),
    mcp: path(c && join(c, 'mcp'), c ? 'convention' : 'unknown'), skills: path(c && join(c, 'skills'), c ? 'convention' : 'unknown'),
    hooks: path(c && join(c, 'hooks'), c ? 'convention' : 'unknown'),
    sessionRoot: path(sessionRoot && resolve(sessionRoot), sessionRoot ? 'verified' : 'unknown'),
    sessions: path(sessionRoot && join(resolve(sessionRoot), 'sessions'), sessionRoot ? 'convention' : 'unknown'),
  }
}
const paths = installationPaths

export async function inspectChrys(entry: string, legacyRoot?: string, managedEntry = false, environmentRoot?: string, venvRoot?: string, isolation: ChrysIsolationMode = 'full', options: { fresh?: boolean; version?: string } = {}): Promise<ChrysInstallation> {
  const absolute = resolve(entry)
  const environmentIdentity = createHash('sha256').update(JSON.stringify(Object.entries(toolProcessEnvironment()).sort(([a], [b]) => a.localeCompare(b)))).digest('hex')
  const receiptIdentity = venvRoot ? await launcherIdentity(join(venvRoot, 'uv-receipt.toml')) : undefined
  const cacheKey = JSON.stringify([absolute, legacyRoot ?? null, managedEntry, environmentRoot ?? null, venvRoot ?? null, isolation, options.version, receiptIdentity, environmentIdentity])
  if (options.fresh && !freshInspections.has(cacheKey)) {
    inspections.delete(cacheKey)
    pendingInspections.delete(cacheKey)
    const identity = await launcherIdentity(absolute)
    if (identity) selfInterfaces.delete(identity)
  }
  const cached = inspections.get(cacheKey)
  const runtimeRootPath = isolation === 'full' && (legacyRoot ?? environmentRoot) ? join((legacyRoot ?? environmentRoot)!, 'runtime') : undefined
  if (cached && Date.now() - cached.at < cached.ttlMs && await launcherIdentity(absolute) === cached.identity
    && (cached.value.paths.python.path === undefined || await launcherIdentity(cached.value.paths.python.path) === cached.runtimeIdentity)
    && (runtimeRootPath === undefined || await launcherIdentity(runtimeRootPath) === cached.runtimeRootIdentity)
    && inspections.get(cacheKey) === cached) return structuredClone(cached.value)
  let pending = pendingInspections.get(cacheKey)
  if (!pending) {
    pending = (async () => {
      for (let attempt = 0; ; attempt++) {
        const identityBefore = await executableIdentity(absolute)
        const metadataBefore = await launcherIdentity(absolute)
        const value = await inspectChrysLauncher(absolute, legacyRoot, managedEntry, environmentRoot, venvRoot, isolation)
        const identityAfter = await executableIdentity(absolute)
        const identity = await launcherIdentity(absolute)
        if (identityAfter !== identityBefore || venvRoot && await launcherIdentity(join(venvRoot, 'uv-receipt.toml')) !== receiptIdentity
          || createHash('sha256').update(JSON.stringify(Object.entries(toolProcessEnvironment()).sort(([a], [b]) => a.localeCompare(b)))).digest('hex') !== environmentIdentity)
          return { ...value, error: 'iCode installation changed during inspection; refresh the selected installation before retrying' }
        if (identity !== metadataBefore) {
          if (pendingInspections.get(cacheKey) === pending) inspections.delete(cacheKey)
          if (attempt === 0) continue
          return { ...value, error: 'iCode installation kept changing during inspection; refresh the selected installation before retrying' }
        }
        const runtimeIdentity = value.paths.python.path ? await launcherIdentity(value.paths.python.path) : undefined
        const runtimeRootIdentity = runtimeRootPath ? await launcherIdentity(runtimeRootPath) : undefined
        if (identity !== undefined && pendingInspections.get(cacheKey) === pending) inspections.set(cacheKey, { at: Date.now(), ttlMs: value.error ? inspectionFailureTtlMs : inspectionTtlMs, identity, ...(runtimeIdentity === undefined ? {} : { runtimeIdentity }), ...(runtimeRootIdentity === undefined ? {} : { runtimeRootIdentity }), value: structuredClone(value) })
        return value
      }
    })().finally(() => { if (pendingInspections.get(cacheKey) === pending) { pendingInspections.delete(cacheKey); freshInspections.delete(cacheKey) } })
    pendingInspections.set(cacheKey, pending)
    if (options.fresh) freshInspections.add(cacheKey)
  }
  return structuredClone(await pending)
}

async function executableIdentity(path: string): Promise<string | undefined> {
  try { return JSON.stringify(await launchPathIdentity(path)) }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

async function launcherIdentity(absolute: string): Promise<string | undefined> {
  try {
    const item = await stat(absolute, { bigint: true })
    return `${item.dev}:${item.ino}:${item.mtimeNs}:${item.ctimeNs}:${item.size}`
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined
    throw error
  }
}

const rejectsManagedCommand = (result: { code: number; output: string }) => result.code !== 0 && /(?:unrecognized arguments|invalid choice)[^\n]*\bself\b/.test(result.output)

const detailOf = (output: string) => {
  const detail = output.trim().split(/\r?\n/).at(-1)?.slice(0, 200)
  return detail ? `: ${detail}` : ''
}

function pyappDataRoot(): string {
  return hostPyappDataRoot(process.platform, process.env, homedir())
}

const stringEnvironment = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))

async function directPyappRuntime(root: string) {
  const directRuntime = process.platform === 'win32'
    ? join(root, 'python', 'chrys-runtime.exe')
    : join(root, 'python', 'bin', 'chrys-runtime')
  try {
    if ((await stat(directRuntime)).isFile()) return { runtime: directRuntime, installDir: root }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
  }
}

async function findSinglePyappRuntime(root: string, version?: string): Promise<{ runtime: string; installDir: string } | undefined> {
  const direct = await directPyappRuntime(root)
  if (direct) return direct
  let apps: string[]
  try { apps = await readdir(root) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const runtimes: Array<{ runtime: string; installDir: string }> = []
  for (const app of apps.sort()) {
    const appRoot = join(root, app)
    let versions: string[]
    if (version !== undefined) versions = [version]
    else {
      try { versions = await readdir(appRoot) } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') continue
        throw error
      }
    }
    for (const candidate of versions.sort()) {
      const installDir = join(appRoot, candidate)
      const runtime = process.platform === 'win32'
        ? join(installDir, 'python', 'chrys-runtime.exe')
        : join(installDir, 'python', 'bin', 'chrys-runtime')
      try { if ((await stat(runtime)).isFile()) runtimes.push({ runtime, installDir }) } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      }
    }
  }
  return runtimes.length === 1 ? runtimes[0] : undefined
}

async function inspectThroughPyappRuntime(base: ChrysInstallation, version: string | undefined, environmentRoot: string | undefined, isolation: ChrysIsolationMode = 'full'): Promise<ChrysInstallation | undefined> {
  const root = environmentRoot && isolation === 'full' ? join(environmentRoot, 'runtime') : pyappDataRoot()
  const found = await findSinglePyappRuntime(root, version)
  if (!found) return undefined
  return inspectPyappRuntime(base, version, environmentRoot, isolation, found)
}

async function inspectPyappRuntime(base: ChrysInstallation, version: string | undefined, environmentRoot: string | undefined, isolation: ChrysIsolationMode, found: { runtime: string; installDir: string }): Promise<ChrysInstallation | undefined> {
  const runtimeInstallDir = isolation === 'home' && process.platform !== 'win32' ? found.installDir : undefined
  const env = environmentRoot ? stringEnvironment(chrysEnvironment(environmentRoot, { isolation, ...(runtimeInstallDir ? { runtimeInstallDir } : {}) })) : undefined
  const result = await runChrysCommand(found.runtime, ['-I', '-c', inspected], { timeoutMs: 30_000, maxOutputBytes: 64 * 1024,
    ...(env ? { env } : {}) })
  if (result.code !== 0) return undefined
  const line = result.output.split(/\r?\n/).find(value => value.startsWith('{'))
  if (!line) return undefined
  const info = JSON.parse(line) as Record<string, unknown>
  if (typeof info.version !== 'string' || version !== undefined && info.version !== version
    || typeof info.config !== 'string' || typeof info.sessionRoot !== 'string' || typeof info.python !== 'string') return undefined
  return { ...base, ...(env ? { environment: env } : {}), version: info.version, paths: paths(info.config, info.sessionRoot, info.python, typeof info.prefix === 'string' ? info.prefix : undefined) }
}

interface EngineReport { version: string; python: string; prefix: string; config: string; sessionRoot: string }

function engineReportFrom(line: string): EngineReport | undefined {
  let value: unknown
  try { value = JSON.parse(line) } catch { /* fallback-reviewed: venv-sibling-report-parse */ return undefined }
  if (typeof value !== 'object' || value === null) return undefined
  const info = value as Record<string, unknown>
  if (typeof info.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(info.version)
    || typeof info.config !== 'string' || typeof info.sessionRoot !== 'string' || typeof info.python !== 'string' || typeof info.prefix !== 'string') return undefined
  return { version: info.version, python: info.python, prefix: info.prefix, config: info.config, sessionRoot: info.sessionRoot }
}

async function inspectThroughVenvSibling(target: string, environment: Record<string, string>, venvRoot?: string): Promise<EngineReport | undefined> {
  const directories = venvRoot ? [join(venvRoot, process.platform === 'win32' ? 'Scripts' : 'bin')] : [dirname(target)]
  for (const directory of directories) for (const name of process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python', 'python3']) {
    const sibling = join(directory, name)
    try {
      if (!(await stat(sibling)).isFile()) continue
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      continue
    }
    const result = await runChrysCommand(sibling, ['-I', '-c', inspected], { timeoutMs: 30_000, env: environment, maxOutputBytes: 64 * 1024 })
    if (result.code !== 0) return undefined
    const line = result.output.split(/\r?\n/).find(value => value.startsWith('{'))
    if (!line) return undefined
    return engineReportFrom(line)
  }
  return undefined
}

async function inspectChrysLauncher(absolute: string, legacyRoot: string | undefined, managedEntry: boolean, environmentRoot: string | undefined, venvRoot?: string, isolation: ChrysIsolationMode = 'full'): Promise<ChrysInstallation> {
  const official = process.platform === 'win32' ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'chrys', 'bin', 'icode.exe') : join(homedir(), '.local', 'bin', 'icode')
  const officialEntries = [official]
  const allowSystemRoot = !legacyRoot && !managedEntry && !officialEntries.includes(absolute) && !venvRoot
  const item = await lstat(absolute)
  if (!item.isFile() && !item.isSymbolicLink()) throw new Error(`iCode entry is not a file: ${absolute}`)
  const target = await realpath(absolute)
  const targetInfo = await stat(target)
  const currentUid = process.getuid?.()
  if (process.platform !== 'win32' && currentUid !== undefined && !isTrustedPosixIcodeLauncherOwner({
    currentUid,
    entryUid: targetInfo.uid,
    entryMode: targetInfo.mode,
    ...(item.isSymbolicLink() ? { linkUid: item.uid } : {}),
    allowSystemRoot,
  })) throw new Error(`iCode belongs to another system user: ${absolute}`)
  const owner = process.platform !== 'win32' && currentUid !== undefined && targetInfo.uid === 0 && currentUid !== 0
    ? 'root'
    : userInfo().username
  const probeRoot = legacyRoot ?? environmentRoot
  const ownedRuntimeRoot = isolation === 'home' ? undefined : probeRoot
  const hostRuntimeDir = probeRoot && isolation === 'home' && process.platform !== 'win32'
    ? (await findSinglePyappRuntime(pyappDataRoot()))?.installDir
    : undefined
  const environment = probeRoot
    ? stringEnvironment(chrysEnvironment(probeRoot, { isolation, ...(hostRuntimeDir ? { runtimeInstallDir: hostRuntimeDir } : {}) }))
    : {}
  const base: ChrysInstallation = { entry: absolute, target, method: legacyRoot ? 'teams-legacy' : officialEntries.includes(absolute) || managedEntry ? 'pyapp' : 'external', owner, environment, paths: paths() }
  if (venvRoot) {
    const report = await inspectThroughVenvSibling(target, environment, venvRoot)
    if (!report || ![report.config, report.sessionRoot, report.python, report.prefix].every(isAbsolute)
      || await realpath(report.prefix) !== await realpath(venvRoot))
      return { ...base, method: 'uv', error: 'uv iCode 原生信息探测不完整或环境身份不匹配' }
    return { ...base, method: 'uv', version: report.version, paths: paths(report.config, report.sessionRoot, report.python, report.prefix) }
  }
  const identity = await launcherIdentity(absolute)
  const officialEntry = officialEntries.includes(absolute)
  let officialVersion: string | undefined
  let officialProbeError: string | undefined
  const engineReport = (report: EngineReport): ChrysInstallation => {
    const managedRoot = ownedRuntimeRoot ? join(ownedRuntimeRoot, 'runtime') : pyappDataRoot()
    const resolvedPrefix = resolve(report.prefix)
    const managed = resolvedPrefix === resolve(managedRoot) || resolvedPrefix.startsWith(`${resolve(managedRoot)}${sep}`)
    let resolvedEnv = base.environment
    if (probeRoot && isolation === 'home' && process.platform !== 'win32' && managed) {
      const runtimeInstallDir = dirname(resolvedPrefix)
      if (runtimeInstallDir.startsWith(`${resolve(managedRoot)}${sep}`)) {
        resolvedEnv = stringEnvironment(chrysEnvironment(probeRoot, { isolation: 'home', runtimeInstallDir }))
      }
    }
    return { ...base, environment: resolvedEnv, method: managed ? legacyRoot ? 'teams-legacy' : officialEntries.includes(absolute) || managedEntry ? 'pyapp' : 'external' : 'external', version: report.version,
      paths: paths(report.config, report.sessionRoot, report.python, report.prefix) }
  }
  const direct = legacyRoot && isolation === 'full' && dirname(absolute) === join(legacyRoot, 'bin') && target === absolute
    ? await directPyappRuntime(join(legacyRoot, 'runtime')) : undefined
  if (officialEntry || direct) {
    try {
      if (direct && await realpath(direct.runtime) !== direct.runtime) return { ...base, error: 'iCode 运行时路径已被重定向' }
      const result = await runChrysCommand(absolute, ['--version'], { timeoutMs: 10_000, env: environment, maxOutputBytes: 64 * 1024 })
      officialVersion = result.code === 0 ? result.output.match(/\b(?:v)?(\d+\.\d+\.\d+)\b/)?.[1] : undefined
      if (direct) {
        const verified = officialVersion && await inspectPyappRuntime(base, officialVersion, legacyRoot, isolation, direct)
        return verified || { ...base, error: '无法核对 iCode 启动器与运行时版本' }
      }
      if (officialVersion) {
        const viaRuntime = await inspectThroughPyappRuntime(base, officialVersion, probeRoot, isolation)
        if (viaRuntime) return viaRuntime
      } else officialProbeError = `iCode version probe failed (exit ${result.code})${detailOf(result.output)}`
    } catch (error) {
      if (direct) return { ...base, error: error instanceof Error ? error.message : String(error) }
      let runtimeError: unknown
      try {
        const viaRuntime = await inspectThroughPyappRuntime(base, undefined, probeRoot, isolation)
        if (viaRuntime) return viaRuntime
      } catch (failure) { runtimeError = failure }
      const detail = error instanceof Error ? error.message : String(error)
      const fallback = runtimeError instanceof Error ? `; runtime inspection failed: ${runtimeError.message}` : ''
      officialProbeError = `iCode version probe failed: ${detail}${fallback}`
    }
  }
  let rejectedSelfCommand = false
  let unpreparedIsolatedRoot = false
  try {
    const knownSelf = identity !== undefined ? selfInterfaces.get(identity) : undefined
    if (knownSelf && (knownSelf.state === 'unsupported' || Date.now() - knownSelf.at < selfUnavailableRetryMs)) {
      rejectedSelfCommand = knownSelf.state === 'unsupported'
      throw new Error(knownSelf.error)
    }
    const result = await runChrysCommand(absolute, ['self', 'python', '-c', inspected], { timeoutMs: 30_000, env: environment, maxOutputBytes: 64 * 1024 })
    if (result.code !== 0) {
      rejectedSelfCommand = rejectsManagedCommand(result)
      unpreparedIsolatedRoot = Boolean(ownedRuntimeRoot) && /unable to find platform directories/i.test(result.output)
      const failure = `iCode inspection exited ${result.code}${detailOf(result.output)}`
      if (identity !== undefined && !unpreparedIsolatedRoot) selfInterfaces.set(identity, { state: rejectedSelfCommand ? 'unsupported' : 'unavailable', at: Date.now(), error: failure })
      throw new Error(failure)
    }
    if (identity !== undefined) selfInterfaces.delete(identity)
    const line = result.output.split(/\r?\n/).find(value => value.startsWith('{'))
    if (!line) throw new Error('iCode inspection returned no path data')
    const info = JSON.parse(line) as Record<string, unknown>
    if (typeof info.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(info.version)
      || typeof info.config !== 'string' || typeof info.sessionRoot !== 'string' || typeof info.python !== 'string' || typeof info.prefix !== 'string') throw new Error('iCode inspection returned invalid path data')
    return engineReport({ version: info.version, python: info.python, prefix: info.prefix, config: info.config, sessionRoot: info.sessionRoot })
  } catch (error) {
    const degraded: ChrysInstallation = rejectedSelfCommand && base.method === 'pyapp' && !officialEntries.includes(absolute)
      ? { ...base, method: 'external' } : base
    if (identity !== undefined && !rejectedSelfCommand && !unpreparedIsolatedRoot && !selfInterfaces.has(identity)) selfInterfaces.set(identity, { state: 'unavailable', at: Date.now(), error: error instanceof Error ? error.message : String(error) })
    if (base.method !== 'external') {
      try {
        const viaVenv = await inspectThroughVenvSibling(target, environment, venvRoot)
        if (viaVenv) return engineReport(viaVenv)
      } catch { /* fallback-reviewed: venv-sibling-channel-unavailable */ }
    }
    if (officialEntry) {
      if (officialVersion) return { ...degraded, version: officialVersion }
      return { ...degraded, error: officialProbeError ?? (error instanceof Error ? error.message : String(error)) }
    }
    if (degraded.method === 'external' || (degraded.method === 'teams-legacy' && rejectedSelfCommand)) {
      try {
        const version = await runChrysCommand(absolute, ['--version'], { timeoutMs: 10_000, ...(Object.keys(environment).length ? { env: environment } : {}), maxOutputBytes: 64 * 1024 })
        const match = version.output.match(/\b(?:v)?(\d+\.\d+\.\d+)\b/)
        if (version.code === 0 && match) {
          if (rejectedSelfCommand) {
            const runtimeInspected = await inspectThroughPyappRuntime(degraded, match[1], probeRoot, isolation)
            if (runtimeInspected) return runtimeInspected
          }
          if (degraded.method === 'external') return { ...degraded, version: match[1] }
        }
      } catch (versionError) {
        return { ...degraded, error: `${error instanceof Error ? error.message : String(error)}; version probe: ${versionError instanceof Error ? versionError.message : String(versionError)}` }
      }
    }
    return { ...degraded, error: error instanceof Error ? error.message : String(error) }
  }
}

const officialEntryPath = (platform = process.platform): string => platform === 'win32'
  ? join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'chrys', 'bin', 'icode.exe')
  : join(homedir(), '.local', 'bin', 'icode')

export function isolatedDiscoveryEntries(isolatedRoot: string, platform: NodeJS.Platform, override?: string): string[] {
  const explicit = override?.trim()
  if (explicit) return [resolve(explicit)]
  const name = platform === 'win32' ? 'icode.exe' : 'icode'
  const official = officialEntryPath(platform)
  return [...new Set([
    join(isolatedRoot, 'bin', name),
    official,
  ])]
}

interface DiscoveryOptions {
  legacyRoot?: string
  extraEntries?: string[]
  entries?: string[]
  preferredEntry?: string
}

export async function discoverChrysCandidates(options: DiscoveryOptions = {}) {
  const defaultEntry = officialEntryPath()
  const names = process.platform === 'win32' ? ['icode.exe'] : ['icode']
  const candidates = options.entries ?? [defaultEntry, ...searchPath().split(delimiter).filter(Boolean).flatMap(dir => names.map(name => join(dir, name))),
    ...(options.legacyRoot ? names.map(name => join(options.legacyRoot!, 'bin', name)) : []), ...(options.extraEntries ?? [])]
  const seen = new Set<string>()
  const unique: Array<{ candidate: string; target: string }> = []
    for (const candidate of new Set(options.preferredEntry ? [options.preferredEntry, ...candidates] : candidates)) {
      let target: string
      let identity: string
      try {
        target = await realpath(candidate)
        const item = await stat(target, { bigint: true })
        if (!item.isFile()) throw new Error('iCode entry is not a file: ' + candidate)
        identity = `${item.dev}:${item.ino}`
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') continue
        throw error
      }
      if (seen.has(identity)) continue
      seen.add(identity)
      unique.push({ candidate, target })
    }
  return unique
}

export async function discoverChrys(options: DiscoveryOptions & { managedEntry?: string; inspect?: (entry: string, managedEntry: boolean) => Promise<ChrysInstallation> } = {}): Promise<DiscoveryResult> {
  let managedTarget: string | undefined
  if (options.managedEntry) {
    try { managedTarget = await realpath(resolve(options.managedEntry)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error }
  }
  let unique: Awaited<ReturnType<typeof discoverChrysCandidates>>
  try { unique = await discoverChrysCandidates(options) }
  catch (error) { return { state: 'failed', installations: [], error: error instanceof Error ? error.message : String(error) } }
  const inspected = await Promise.allSettled(unique.map(({ candidate, target }) => options.inspect
    ? options.inspect(candidate, managedTarget !== undefined && target === managedTarget)
    : inspectChrys(candidate, options.legacyRoot && candidate.startsWith(options.legacyRoot) ? options.legacyRoot : undefined, managedTarget !== undefined && target === managedTarget)))
  const installations = inspected.filter((result): result is PromiseFulfilledResult<ChrysInstallation> => result.status === 'fulfilled').map(result => result.value)
  const preferred = inspected[unique.findIndex(item => item.candidate === options.preferredEntry)]
  const selection = preferred?.status === 'fulfilled' ? { selected: preferred.value.entry } : {}
  const failure = inspected.find((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failure) return { ...selection, state: 'failed', installations, error: failure.reason instanceof Error ? failure.reason.message : String(failure.reason) }
  return { ...selection, state: installations.length === 0 ? 'none' : installations.length === 1 ? 'single' : 'multiple', installations }
}

export type SelectedChrysRecord =
  | { state: 'absent' }
  | { state: 'selected'; entry: string; runtimeContract?: 'bound-v1' }
  | { state: 'corrupt'; problem: string }

const problemOf = (error: unknown) => error instanceof Error ? error.message : String(error)

export async function readSelectedChrys(dataDir: string): Promise<SelectedChrysRecord> {
  let raw: string
  try { raw = await readFile(join(dataDir, 'selected-chrys.json'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' }
    return { state: 'corrupt', problem: `The selected iCode record could not be read: ${problemOf(error)}` }
  }
  let value: unknown
  try { value = JSON.parse(raw) } catch (error) { return { state: 'corrupt', problem: `The selected iCode record is not valid JSON: ${problemOf(error)}` } }
  const entry = value && typeof value === 'object' && !Array.isArray(value) ? (value as { entry?: unknown }).entry : undefined
  if (typeof entry !== 'string' || !entry) return { state: 'corrupt', problem: 'The selected iCode record does not name an entry path' }
  const contract = (value as { runtimeContract?: unknown }).runtimeContract
  if (contract !== undefined && contract !== 'bound-v1') return { state: 'corrupt', problem: 'The selected iCode runtime contract is incompatible' }
  return { state: 'selected', entry, ...(contract ? { runtimeContract: contract } : {}) }
}

export async function saveSelectedChrys(dataDir: string, entry: string, runtimeContract?: 'bound-v1') {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'selected-chrys.json')
  const staged = `${file}.part-${randomUUID()}`
  try { await writeFile(staged, JSON.stringify({ entry: resolve(entry), ...(runtimeContract ? { runtimeContract } : {}) }), { mode: 0o600, flag: 'wx', flush: true }); await rename(staged, file) }
  finally { await rm(staged, { force: true }) }
}

export async function clearSelectedChrys(dataDir: string) { await rm(join(dataDir, 'selected-chrys.json'), { force: true }) }
