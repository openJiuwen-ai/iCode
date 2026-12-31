// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { access, chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import type { ClientPluginLauncher } from '../../../shared/plugin-contracts/client-service.js'
import type { RemoteDelegationBridge, RemoteDesktopCapabilities, RemoteIdentityChangeEvent } from '../../../shared/plugin-contracts/remote-delegation.js'
import { isValidRemoteEndpointId, type FsListOptions, type FsQuickLocation, type RemoteDirectoryEntry, type RemoteDirectoryListing } from '../../../shared/remote-tunnel/contracts/tunnel.js'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_DIRECTORY_ENTRIES = 500

export interface HeadlessRemoteOptions {
  endpointId: string
  socketPath: string
  connectionToken?: string
  componentsDir?: string
  delegation: RemoteDelegationBridge
  sendTraces?: (payload: Uint8Array, timeoutMs: number) => Promise<void>
  desktop?: RemoteDesktopCapabilities
  launcher?: ClientPluginLauncher
  remoteDirectoryRoot?: string
  onRemoteIdentityPush?: (event: RemoteIdentityChangeEvent) => void
}

export interface RemoteRuntimeIntegrityResult {
  ok: boolean
  missing: string[]
}

export class RemoteFsError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'RemoteFsError'
  }
}

export function validateHeadlessRemoteOptions(options: HeadlessRemoteOptions): void {
  if (!isValidRemoteEndpointId(options.endpointId)) {
    throw new Error(`invalid headlessRemote endpointId: ${String(options.endpointId)}`)
  }
  if (typeof options.socketPath !== 'string' || !options.socketPath || !isAbsolute(options.socketPath) || options.socketPath.includes('\0')) {
    throw new Error('headlessRemote socketPath must be an absolute path')
  }
  if (options.connectionToken !== undefined && (typeof options.connectionToken !== 'string' || !options.connectionToken || options.connectionToken.includes('\0'))) {
    throw new Error('headlessRemote connectionToken must be a non-empty string')
  }
  if (options.componentsDir !== undefined && (typeof options.componentsDir !== 'string' || !options.componentsDir || !isAbsolute(options.componentsDir) || options.componentsDir.includes('\0'))) {
    throw new Error('headlessRemote componentsDir must be an absolute path')
  }
  if (!options.delegation || options.delegation.mode !== 'remote-headless' || options.delegation.endpointId !== options.endpointId) {
    throw new Error('headlessRemote delegation bridge must match endpointId and remote-headless mode')
  }
  if (options.desktop !== undefined && options.desktop.endpointId !== options.endpointId) {
    throw new Error('headlessRemote desktop capabilities endpointId mismatch')
  }
  if (options.remoteDirectoryRoot !== undefined && (typeof options.remoteDirectoryRoot !== 'string' || !isAbsolute(options.remoteDirectoryRoot) || options.remoteDirectoryRoot.includes('\0'))) {
    throw new Error('headlessRemote remoteDirectoryRoot must be an absolute path')
  }
  if (options.launcher !== undefined) {
    const launcher = options.launcher
    if (
      !['prod', 'test', 'source'].includes(launcher.profile)
      || typeof launcher.root !== 'string' || !isAbsolute(launcher.root) || launcher.root.includes('\0')
      || typeof launcher.commandPath !== 'string' || !isAbsolute(launcher.commandPath) || launcher.commandPath.includes('\0')
      || typeof launcher.invocation?.command !== 'string' || !launcher.invocation.command || launcher.invocation.command.includes('\0')
      || !Array.isArray(launcher.invocation.args)
      || launcher.invocation.args.some(value => typeof value !== 'string' || value.includes('\0'))
    ) {
      throw new Error('invalid headlessRemote CLI launcher binding')
    }
  }
}

export async function loadOrCreateRemoteInstanceId(dataDir: string): Promise<string> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const file = join(dataDir, 'remote-instance-id.json')
  try {
    const raw = await readFile(file, 'utf8')
    const parsed = JSON.parse(raw) as { remoteInstanceId?: unknown }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.remoteInstanceId !== 'string' || !UUID_PATTERN.test(parsed.remoteInstanceId)) {
      throw new Error('corrupted remote-instance-id.json: expected a valid UUID')
    }
    return parsed.remoteInstanceId
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
  const remoteInstanceId = randomUUID()
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const payload = JSON.stringify({ remoteInstanceId, createdAt: new Date().toISOString() }) + '\n'
    await writeFile(temporary, payload, { mode: 0o600, flag: 'wx', flush: true })
    await rename(temporary, file)
    return remoteInstanceId
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function checkRemoteRuntimeIntegrity(options: {
  dataDir: string
  socketPath: string
  socketBound: boolean
  componentsDir?: string
}): Promise<RemoteRuntimeIntegrityResult> {
  const missing: string[] = []
  const verify = async (targetPath: string, kind: 'dir' | 'file' | 'socket', label: string): Promise<void> => {
    try {
      const info = kind === 'socket' ? await lstat(targetPath) : await stat(targetPath)
      const matched = kind === 'dir'
        ? info.isDirectory()
        : kind === 'file'
          ? info.isFile()
          : info.isSocket()
      if (!matched) missing.push(`${label}:invalid-type`)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code
      missing.push(code ? `${label}:${code}` : label)
    }
  }
  await verify(options.dataDir, 'dir', 'dataDir')
  await verify(join(options.dataDir, 'remote-instance-id.json'), 'file', 'remoteInstanceId')
  if (options.socketBound) {
    await verify(options.socketPath, 'socket', 'socketPath')
  }
  if (options.componentsDir) {
    await verify(options.componentsDir, 'dir', 'componentsDir')
  }
  return { ok: missing.length === 0, missing }
}

function probeLiveUnixSocket(socketPath: string): Promise<'live' | 'stale'> {
  return new Promise((resolveProbe, rejectProbe) => {
    const probe = createConnection(socketPath)
    let settled = false
    const done = (action: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      probe.removeAllListeners()
      probe.destroy()
      action()
    }
    const timer = setTimeout(() => {
      done(() => rejectProbe(new Error(`timed out probing existing Unix socket: ${socketPath}`)))
    }, 1_000)
    probe.once('connect', () => done(() => resolveProbe('live')))
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') {
        done(() => resolveProbe('stale'))
      } else {
        done(() => rejectProbe(error))
      }
    })
  })
}

export async function listenUnixSocket(server: Server, socketPath: string): Promise<void> {
  const parent = dirname(socketPath)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  try {
    const existing = await lstat(socketPath)
    if (!existing.isSocket()) {
      throw new Error(`remote Core socket path exists and is not a Unix domain socket: ${socketPath}`)
    }
    const state = await probeLiveUnixSocket(socketPath)
    if (state === 'live') {
      throw new Error(`remote Core Unix socket is already in use: ${socketPath}`)
    }
    await unlink(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
  }
  const previousUmask = process.umask(0o077)
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen)
      server.listen(socketPath, () => {
        server.off('error', rejectListen)
        resolveListen()
      })
    })
  } finally {
    process.umask(previousUmask)
  }
  await chmod(socketPath, 0o600)
}

export function prepareInjectedSocket(socket: Duplex): Duplex {
  const target = socket as Duplex & {
    setTimeout?: (msecs: number, callback?: () => void) => Duplex
    setNoDelay?: (noDelay?: boolean) => Duplex
    setKeepAlive?: (enable?: boolean, initialDelay?: number) => Duplex
    ref?: () => Duplex
    unref?: () => Duplex
    address?: () => Record<string, unknown>
    remoteAddress?: string
    remoteFamily?: string
    remotePort?: number
  }
  if (typeof target.setTimeout !== 'function') {
    target.setTimeout = (_msecs: number, _callback?: () => void) => socket
  }
  if (typeof target.setNoDelay !== 'function') {
    target.setNoDelay = () => socket
  }
  if (typeof target.setKeepAlive !== 'function') {
    target.setKeepAlive = () => socket
  }
  if (typeof target.ref !== 'function') {
    target.ref = () => socket
  }
  if (typeof target.unref !== 'function') {
    target.unref = () => socket
  }
  if (typeof target.address !== 'function') {
    target.address = () => ({})
  }
  if (target.remoteAddress === undefined) {
    target.remoteAddress = '127.0.0.1'
  }
  return socket
}

function normalizeForComparison(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isWithinRoot(candidate: string, root: string): boolean {
  const normalizedCandidate = normalizeForComparison(candidate)
  const normalizedRoot = normalizeForComparison(root)
  if (normalizedCandidate === normalizedRoot) return true
  if (normalizedRoot.endsWith(sep)) return normalizedCandidate.startsWith(normalizedRoot)
  return normalizedCandidate.startsWith(normalizedRoot + sep)
}

function mapFsError(error: unknown, targetPath: string): RemoteFsError {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'ENOENT') return new RemoteFsError(404, 'not-found', `directory does not exist: ${targetPath}`)
  if (code === 'EACCES' || code === 'EPERM') return new RemoteFsError(403, 'permission-denied', `directory is not readable: ${targetPath}`)
  if (code === 'ENOTDIR') return new RemoteFsError(400, 'not-a-directory', `path is not a directory: ${targetPath}`)
  return new RemoteFsError(400, 'fs-error', error instanceof Error ? error.message : String(error))
}

const SENSITIVE_HOME_DIRS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])

function isSensitiveDirectory(candidate: string, homeReal: string): boolean {
  for (const name of SENSITIVE_HOME_DIRS) {
    const sensitivePath = join(homeReal, name)
    if (isWithinRoot(candidate, sensitivePath)) return true
  }
  return false
}

async function discoverQuickLocations(homeReal: string | undefined, rootReal: string | undefined): Promise<FsQuickLocation[]> {
  const locations: FsQuickLocation[] = []
  if (homeReal && (!rootReal || isWithinRoot(homeReal, rootReal))) {
    locations.push({ label: '主目录', path: homeReal, kind: 'home' })
  }
  if (rootReal) {
    if (!locations.some(item => item.path === rootReal)) {
      locations.push({ label: rootReal, path: rootReal, kind: 'root' })
    }
    return locations
  }
  if (process.platform === 'win32') {
    const candidates = Array.from({ length: 26 }, (_, idx) => `${String.fromCharCode(65 + idx)}:\\`)
    const available = await Promise.all(candidates.map(async drive => {
      try {
        await access(drive)
        return drive
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN') {
          return undefined
        }
        throw error
      }
    }))
    for (const drive of available) {
      if (drive) locations.push({ label: drive, path: drive, kind: 'drive' })
    }
    return locations
  }
  if (!locations.some(item => item.path === '/')) {
    locations.push({ label: '/', path: '/', kind: 'root' })
  }
  return locations
}

async function listFilesystemEntries(
  requestedPath: string | null,
  config: { rootConstraint?: string; enforceSensitiveHomeDirs: boolean } & FsListOptions,
): Promise<RemoteDirectoryListing> {
  if (requestedPath !== null) {
    if (!requestedPath || requestedPath.includes('\0') || !isAbsolute(requestedPath)) {
      throw new RemoteFsError(400, 'invalid-path', 'path query parameter must be an absolute path')
    }
  }
  let homeReal: string | undefined
  try {
    homeReal = await realpath(resolve(homedir()))
  } catch {
    homeReal = undefined
  }
  let rootReal: string | undefined
  if (config.rootConstraint !== undefined) {
    try {
      rootReal = await realpath(resolve(config.rootConstraint))
    } catch (error) {
      throw mapFsError(error, config.rootConstraint)
    }
  }
  const fallbackStart = rootReal ?? homeReal ?? resolve(homedir())
  const rawTarget = requestedPath !== null ? resolve(requestedPath) : fallbackStart
  if (config.enforceSensitiveHomeDirs && homeReal && isSensitiveDirectory(rawTarget, homeReal)) {
    throw new RemoteFsError(403, 'sensitive-directory-denied', 'access to sensitive directory is forbidden')
  }
  let targetReal: string
  try {
    targetReal = await realpath(rawTarget)
  } catch (error) {
    throw mapFsError(error, rawTarget)
  }
  if (rootReal && !isWithinRoot(targetReal, rootReal)) {
    throw new RemoteFsError(403, 'path-outside-root', 'requested path is outside allowed remote directory root')
  }
  if (config.enforceSensitiveHomeDirs && homeReal && isSensitiveDirectory(targetReal, homeReal)) {
    throw new RemoteFsError(403, 'sensitive-directory-denied', 'access to sensitive directory is forbidden')
  }
  let targetStat
  try {
    targetStat = await stat(targetReal)
  } catch (error) {
    throw mapFsError(error, targetReal)
  }
  if (!targetStat.isDirectory()) {
    throw new RemoteFsError(400, 'not-a-directory', `path is not a directory: ${targetReal}`)
  }
  let dirents
  try {
    dirents = await readdir(targetReal, { withFileTypes: true })
  } catch (error) {
    throw mapFsError(error, targetReal)
  }
  const trimmedQuery = config.query?.trim().toLowerCase() ?? ''
  const includeHidden = config.includeHidden !== false || trimmedQuery.startsWith('.')
  const entries: RemoteDirectoryEntry[] = []
  for (const dirent of dirents) {
    const hidden = dirent.name.startsWith('.')
    if (!includeHidden && hidden) continue
    if (trimmedQuery && !dirent.name.toLowerCase().includes(trimmedQuery)) continue
    const entryPath = join(targetReal, dirent.name)
    if (config.enforceSensitiveHomeDirs && homeReal && isSensitiveDirectory(entryPath, homeReal)) continue
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: entryPath, kind: 'directory', ...(hidden ? { hidden: true } : {}) })
    } else if (dirent.isFile()) {
      if (config.mode === 'directory') continue
      entries.push({ name: dirent.name, path: entryPath, kind: 'file', ...(hidden ? { hidden: true } : {}) })
    } else if (dirent.isSymbolicLink()) {
      let linkedReal: string
      let linkedStat
      try {
        linkedReal = await realpath(entryPath)
        linkedStat = await stat(linkedReal)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT' || code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') continue
        throw mapFsError(error, entryPath)
      }
      if (rootReal && !isWithinRoot(linkedReal, rootReal)) continue
      if (config.enforceSensitiveHomeDirs && homeReal && isSensitiveDirectory(linkedReal, homeReal)) continue
      if (linkedStat.isDirectory()) {
        entries.push({ name: dirent.name, path: entryPath, kind: 'directory', symlink: true, ...(hidden ? { hidden: true } : {}) })
      } else if (linkedStat.isFile()) {
        if (config.mode === 'directory') continue
        entries.push({ name: dirent.name, path: entryPath, kind: 'file', symlink: true, ...(hidden ? { hidden: true } : {}) })
      }
    }
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  const totalEntries = entries.length
  const truncated = totalEntries > MAX_DIRECTORY_ENTRIES
  const parentCandidate = dirname(targetReal)
  const parent = parentCandidate !== targetReal && (!rootReal || isWithinRoot(parentCandidate, rootReal))
    ? parentCandidate
    : undefined
  const roots = await discoverQuickLocations(homeReal, rootReal)
  return {
    path: targetReal,
    ...(parent ? { parent } : {}),
    platform: process.platform,
    ...(homeReal ? { home: homeReal } : {}),
    roots,
    entries: truncated ? entries.slice(0, MAX_DIRECTORY_ENTRIES) : entries,
    truncated,
    totalEntries,
  }
}

export async function listRemoteDirectory(
  requestedPath: string | null,
  rootConstraint?: string,
  options?: FsListOptions,
): Promise<RemoteDirectoryListing> {
  return listFilesystemEntries(requestedPath, {
    rootConstraint: rootConstraint ?? resolve(homedir()),
    enforceSensitiveHomeDirs: true,
    ...options,
  })
}

export async function listLocalDirectory(
  requestedPath: string | null,
  options?: FsListOptions,
): Promise<RemoteDirectoryListing> {
  return listFilesystemEntries(requestedPath, {
    enforceSensitiveHomeDirs: true,
    ...options,
  })
}
