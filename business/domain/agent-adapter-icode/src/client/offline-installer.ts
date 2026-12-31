// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { assertSafeDirectoryMutation, InstallationCheckError } from './installation-verification.js'
import { randomUUID } from 'node:crypto'
import { chmod, chown, copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { windowsSystemRoot } from '@icode-teams/plugin-sdk/node/file-lock'
import { removeContainedPath } from '@icode-teams/plugin-sdk/node/permissions'
import { chrysEnvironment, observedOnce, renameWithTransientLockRetry, runChrysCommand, safeArchiveMember, type TraceRunner } from './runtime-command.js'

export async function initializeChrysEngine(installer: string, root: string | undefined, options: { cwd: string; timeoutMs: number; logFile: string; signal?: AbortSignal; trace?: TraceRunner; runtimeInstallDir?: string }): Promise<{ code: number; output: string }> {
  if (options.trace) {
    return observedOnce(options.trace, 'chrys.engine.initialize', { componentId: 'agent-adapter-icode' }, () => initializeChrysEngine(installer, root, { ...options, trace: undefined }), (operation, result) => {
      operation.event('chrys.engine.initialized', { componentId: 'agent-adapter-icode', code: result.code })
      operation.result({ code: result.code })
    })
  }
  const env = root ? chrysEnvironment(root, { runtimeInstallDir: options.runtimeInstallDir }) : undefined
  if (env) {
    for (const key of ['HOME', 'LOCALAPPDATA', 'APPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']) await mkdir(env[key]!, { recursive: true })
    await mkdir(join(env.LOCALAPPDATA!, 'pyapp', 'cache', 'locks'), { recursive: true })
    await mkdir(join(env.LOCALAPPDATA!, 'pyapp', 'data', 'chrys'), { recursive: true })
  }
  return runChrysCommand(installer, ['--help'], { ...options, ...(env ? { env } : {}) })
}

export async function stageChrysLauncher(source: string, binary: string, platform = process.platform): Promise<string> {
  await mkdir(dirname(binary), { recursive: true })
  const staged = `${binary}.next-${randomUUID()}`
  try {
    await copyFile(source, staged)
    if (platform !== 'win32') {
      await chown(staged, process.getuid!(), process.getgid!())
      await chmod(staged, 0o755)
    }
    return staged
  } catch (error) {
    try { await rm(staged, { force: true }) }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], '安装文件准备失败，临时文件也未能删除', { cause: error })
    }
    throw error
  }
}

export async function publishChrysLauncher(staged: string, binary: string): Promise<void> {
  await renameWithTransientLockRetry(staged, binary)
}

export async function replaceChrysLauncher(source: string, binary: string, platform = process.platform, beforePublish?: () => Promise<void>): Promise<void> {
  const staged = await stageChrysLauncher(source, binary, platform)
  try {
    await beforePublish?.()
    await publishChrysLauncher(staged, binary)
  } finally { await rm(staged, { force: true }) }
}

export async function installRuntimeAndSwap(
  installer: string,
  expectedVersion: string,
  paths: { runtimeRoot?: string; runtime: string; staging: string; backup: string },
  options: { cwd: string; timeoutMs: number; logFile: string; signal?: AbortSignal; trace?: TraceRunner; failureLabel?: string; beforeSwap?: () => Promise<void>; dataPaths?: {config:string; sessionRoot:string} },
): Promise<void> {
  const label = options.failureLabel ?? 'iCode install failed'
  if (!paths.runtimeRoot) {
    const installed = await initializeChrysEngine(installer, undefined, options)
    if (installed.code !== 0) throw new InstallationCheckError('installer-failed', `${label} (${installed.code})`, '请检查安装日志。')
    options.signal?.throwIfAborted()
    await options.beforeSwap?.()
    return
  }
  await assertSafeDirectoryMutation(options.dataPaths, [paths.staging, paths.runtime, paths.backup])
  await removeContainedPath(paths.runtimeRoot, paths.staging, { force: true })
  const installed = await initializeChrysEngine(installer, paths.runtimeRoot, { ...options, runtimeInstallDir: paths.staging })
  if (installed.code !== 0) throw new InstallationCheckError('installer-failed', `${label} (${installed.code})`, '请检查安装日志。')
  options.signal?.throwIfAborted()
  const staged = await runChrysCommand(installer, ['--version'], { cwd: options.cwd, timeoutMs: 30_000, logFile: options.logFile, signal: options.signal, env: chrysEnvironment(paths.runtimeRoot, { runtimeInstallDir: paths.staging }), trace: options.trace })
  const stagedVersion = staged.code === 0 ? staged.output.match(/\b(?:v)?(\d+\.\d+\.\d+)\b/)?.[1] : undefined
  if (stagedVersion !== expectedVersion) {
    await removeContainedPath(paths.runtimeRoot, paths.staging, { force: true })
    throw new InstallationCheckError(stagedVersion ? 'package-version' : 'package-version-unknown', `staged iCode runtime does not report ${expectedVersion}${stagedVersion ? ` (got ${stagedVersion})` : ''}`, '请核对安装包版本。')
  }
  options.signal?.throwIfAborted()
  await assertSafeDirectoryMutation(options.dataPaths, [paths.staging, paths.runtime, paths.backup])
  await options.beforeSwap?.()
  options.signal?.throwIfAborted()
  await removeContainedPath(paths.runtimeRoot, paths.backup, { force: true })
  const retireExisting = await stat(paths.runtime).then(() => true, error => {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw error
  })
  let productionMoved = false
  try {
    if (retireExisting) {
      await renameWithTransientLockRetry(paths.runtime, paths.backup)
      productionMoved = true
    }
    await renameWithTransientLockRetry(paths.staging, paths.runtime)
  } catch (error) {
    if (productionMoved) {
      try { await renameWithTransientLockRetry(paths.backup, paths.runtime) }
      catch (restoreError) {
        throw new Error(`iCode runtime swap failed and the previous runtime could not be restored; ${paths.runtime} requires inspection: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`)
      }
    }
    throw error
  }
}

const archiveError = (reason: string) => new InstallationCheckError('package-structure', reason, '请重新下载，若仍失败请联系管理员检查安装包。')

export async function extractInstaller(archive: string, directory: string, platform: NodeJS.Platform, logFile: string, signal?: AbortSignal, trace?: TraceRunner): Promise<string> {
  if (trace) {
    return observedOnce(trace, 'chrys.archive.extract', { componentId: 'agent-adapter-icode', platform }, () => extractInstaller(archive, directory, platform, logFile, signal), (operation) => {
      operation.event('chrys.archive.extracted', { componentId: 'agent-adapter-icode', platform })
      operation.result({ platform })
    })
  }
  const systemRoot = process.platform === 'win32' ? windowsSystemRoot() : undefined
  const tar = systemRoot ? join(systemRoot, 'System32', 'tar.exe') : 'tar'
  const archiveArgument = process.platform === 'win32' ? '-' : archive
  const archiveInput = process.platform === 'win32' ? { inputFile: archive } : {}
  const listed = await runChrysCommand(tar, ['-tf', archiveArgument], { ...archiveInput, timeoutMs: 60_000, logFile, signal, maxOutputBytes: 4 * 1024 * 1024, rejectTruncated: true, trace })
  if (listed.code !== 0) throw archiveError('iCode package is not a supported archive')
  const members = listed.output.split(/\r?\n/).filter(Boolean)
  if (!members.length || members.some(name => !safeArchiveMember(name))) throw archiveError('unsafe path in iCode package')
  const details = await runChrysCommand(tar, ['-tvf', archiveArgument], { ...archiveInput, timeoutMs: 60_000, logFile, signal, maxOutputBytes: 4 * 1024 * 1024, rejectTruncated: true, trace })
  if (details.code !== 0) throw archiveError('cannot inspect iCode archive entry types')
  const entries = details.output.split(/\r?\n/).filter(Boolean)
  if (entries.length !== members.length || entries.some(line => !/^[-d]/.test(line))) throw archiveError('iCode package contains a link or special file')
  await mkdir(directory, { recursive: true })
  const extracted = await runChrysCommand(tar, ['-xf', archiveArgument, ...(platform === 'win32' ? [] : ['--no-same-owner'])], { ...archiveInput, cwd: directory, timeoutMs: 120_000, logFile, signal, trace })
  if (extracted.code !== 0) throw archiveError('failed to extract iCode package')
  const expected = platform === 'win32' ? ['chrys.exe', 'icode.exe'] : ['chrys', 'icode']
  const matches: string[] = []
  const walk = async (root: string): Promise<void> => {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const path = join(root, entry.name)
      if (entry.isSymbolicLink()) throw archiveError('iCode package contains a symbolic link')
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && expected.includes(entry.name.toLowerCase())) matches.push(path)
    }
  }
  await walk(directory)
  if (matches.length !== 1) throw archiveError(`iCode package must contain exactly one launcher (${expected.join(' or ')})`)
  if (platform !== 'win32') await chmod(matches[0], 0o755)
  return matches[0]
}
