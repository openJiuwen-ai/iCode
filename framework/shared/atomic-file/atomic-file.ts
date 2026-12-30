// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export const DEFAULT_WINDOWS_TRANSIENT_TIMEOUT_MS = 5000
export const DEFAULT_WINDOWS_TRANSIENT_DELAY_MS = 50
export const DEFAULT_WINDOWS_TRANSIENT_MAX_DELAY_MS = 250

export interface WindowsTransientRetryOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  delayMs?: number
  maxDelayMs?: number
  retryNotEmpty?: boolean
}

export async function retryWindowsTransientAccess<T>(
  work: () => Promise<T>,
  options: WindowsTransientRetryOptions = {},
): Promise<T> {
  const platform = options.platform ?? process.platform
  const timeoutMs = options.timeoutMs ?? DEFAULT_WINDOWS_TRANSIENT_TIMEOUT_MS
  const initialDelayMs = Math.max(0, options.delayMs ?? DEFAULT_WINDOWS_TRANSIENT_DELAY_MS)
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? Math.max(initialDelayMs, DEFAULT_WINDOWS_TRANSIENT_MAX_DELAY_MS))
  const deadline = Date.now() + timeoutMs
  let currentDelayMs = initialDelayMs
  for (;;) {
    try { return await work() }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable = code === 'EPERM' || code === 'EBUSY' || (options.retryNotEmpty === true && code === 'ENOTEMPTY')
      const remainingMs = deadline - Date.now()
      if (platform !== 'win32' || !retryable || remainingMs <= 0) throw error
      await delay(Math.min(currentDelayMs, remainingMs))
      currentDelayMs = Math.min(maxDelayMs, currentDelayMs > 0 ? Math.ceil(currentDelayMs * 1.5) : 0)
    }
  }
}

export async function atomicReadUtf8(path: string, options?: WindowsTransientRetryOptions): Promise<string> {
  return retryWindowsTransientAccess(() => readFile(path, 'utf8'), options)
}

export async function atomicWrite(path: string, contents: string | Buffer, mode: number, options?: WindowsTransientRetryOptions): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.icode-${randomUUID()}`
  const file = await open(temp, 'wx', mode)
  let primaryError: unknown
  try {
    try { await file.writeFile(contents); await file.sync() } finally { await file.close() }
    await retryWindowsTransientAccess(() => rename(temp, path), options)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) {
      await cleanupStagingPath(temp, primaryError, options)
    }
  }
}

export async function atomicRemove(path: string): Promise<void> {
  const info = await retryWindowsTransientAccess(() => lstat(path))
  if (!info.isFile()) throw Object.assign(new Error(`atomicRemove requires a regular file: ${path}`), { code: 'EISDIR', path })
  const staged = `${path}.icode-remove-${randomUUID()}`
  await retryWindowsTransientAccess(() => rename(path, staged))
  await retryWindowsTransientAccess(() => unlink(staged))
}

export async function atomicRemoveIfPresent(path: string): Promise<void> {
  try { await atomicRemove(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

export async function atomicRename(
  source: string,
  destination: string,
  options?: WindowsTransientRetryOptions,
): Promise<void> {
  await retryWindowsTransientAccess(() => rename(source, destination), options)
}

export async function atomicRemoveTree(
  path: string,
  options?: WindowsTransientRetryOptions,
): Promise<void> {
  await retryWindowsTransientAccess(() => rm(path, { recursive: true, force: true }), { ...options, retryNotEmpty: true })
}

export async function cleanupStagingPath(
  path: string,
  primaryError: unknown,
  options?: WindowsTransientRetryOptions,
): Promise<void> {
  if (primaryError === undefined) {
    await atomicRemoveTree(path, options)
    return
  }
  try {
    await rm(path, { recursive: true, force: true })
  } catch (cleanupError) {
    if (primaryError && typeof primaryError === 'object') {
      (primaryError as { cleanupError?: unknown }).cleanupError = cleanupError
    }
  }
}

export async function assertRealDirectoryOrMissing(path: string, label: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${label} must be a real directory`)
    }
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

const immutableWriteQueues = new Map<string, Promise<unknown>>()

export async function serializeImmutablePath<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = immutableWriteQueues.get(key) ?? Promise.resolve()
  const next = previous.then(work, work)
  const tracked = next.then(() => undefined, () => undefined)
  immutableWriteQueues.set(key, tracked)
  try {
    return await next
  } finally {
    if (immutableWriteQueues.get(key) === tracked) {
      immutableWriteQueues.delete(key)
    }
  }
}

function stripWindowsNamespacePrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8)
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

function directoryChainSteps(trustedRoot: string, targetDir: string, label: string): {
  rootPath: string
  steps: string[]
} {
  const useNamespaced = targetDir.startsWith('\\\\?\\') || trustedRoot.startsWith('\\\\?\\')
  const format = (value: string) => useNamespaced ? toNamespacedPath(value) : value
  const rootPlain = resolve(stripWindowsNamespacePrefix(trustedRoot))
  const targetPlain = resolve(stripWindowsNamespacePrefix(targetDir))
  const rel = relative(rootPlain, targetPlain)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${label} escapes trusted root`)
  }
  const steps: string[] = []
  let current = rootPlain
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment)
    steps.push(format(current))
  }
  return { rootPath: format(rootPlain), steps }
}

export async function assertRealDirectoryChainOrMissing(
  trustedRoot: string,
  targetDir: string,
  label: string,
): Promise<boolean> {
  const { rootPath, steps } = directoryChainSteps(trustedRoot, targetDir, label)
  if (!await assertRealDirectoryOrMissing(rootPath, label)) return false
  for (const step of steps) {
    if (!await assertRealDirectoryOrMissing(step, label)) return false
  }
  return true
}

export async function ensureRealDirectoryChain(
  trustedRoot: string,
  targetDir: string,
  label: string,
  mode = 0o700,
): Promise<void> {
  const { rootPath, steps } = directoryChainSteps(trustedRoot, targetDir, label)
  if (!await assertRealDirectoryOrMissing(rootPath, label)) {
    await mkdir(rootPath, { recursive: true, mode })
    await assertRealDirectoryOrMissing(rootPath, label)
  }
  for (const step of steps) {
    if (!await assertRealDirectoryOrMissing(step, label)) {
      try {
        await mkdir(step, { mode })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await assertRealDirectoryOrMissing(step, label)
      }
    }
  }
}

export interface WriteImmutableFileOptions extends WindowsTransientRetryOptions {
  trustedRoot?: string
  directoryLabel?: string
}

export async function writeImmutableFile(
  path: string,
  contents: Buffer | string,
  mode: number,
  options?: WriteImmutableFileOptions,
): Promise<void> {
  const expected = typeof contents === 'string' ? Buffer.from(contents, 'utf8') : contents
  if (options?.trustedRoot) {
    await ensureRealDirectoryChain(
      options.trustedRoot,
      dirname(path),
      options.directoryLabel ?? 'immutable file directory',
      0o700,
    )
  } else {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  }
  try {
    const handle = await open(path, 'wx', mode)
    try {
      await handle.writeFile(expected)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const existingInfo = await retryWindowsTransientAccess(() => lstat(path), options)
  if (existingInfo.isSymbolicLink() || !existingInfo.isFile()) {
    throw new Error(`immutable target must be a regular file: ${path}`)
  }
  const existing = await retryWindowsTransientAccess(async () => {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const stat = await handle.stat()
      if (!stat.isFile()) throw new Error(`immutable target must be a regular file: ${path}`)
      return await handle.readFile()
    } finally {
      await handle.close()
    }
  }, options)
  if (existing.equals(expected)) return
  const temp = `${path}.icode-${randomUUID()}`
  let primaryError: unknown
  try {
    const handle = await open(temp, 'wx', mode)
    try {
      await handle.writeFile(expected)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await retryWindowsTransientAccess(() => rename(temp, path), options)
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    if (primaryError !== undefined) {
      await cleanupStagingPath(temp, primaryError, options)
    }
  }
}
