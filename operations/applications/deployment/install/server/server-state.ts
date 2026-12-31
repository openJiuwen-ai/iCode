// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat } from 'node:fs/promises'
import fs from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'

export type ServerRole = 'control' | 'business'
export interface ServerStateScope { schemaVersion: 1; role: ServerRole; kind: 'control-persistence' | 'business-program' }
export interface ServerStateSnapshot { scope: ServerStateScope; source: string; directory: string; treeSha256: string; entries: string[] }
const businessMetadata = ['server-components/active.json', 'server-components/operations', 'server-components/deployments']
const controlCaches = new Set(['npm-cache', 'deployment-artifacts', 'deployment-tools', 'logs'])
export function serverStateScope(role: ServerRole): ServerStateScope {
  return { schemaVersion: 1, role, kind: role === 'control' ? 'control-persistence' : 'business-program' }
}
function checkedScope(scope: ServerStateScope) {
  if (!scope || Object.keys(scope).sort().join() !== 'kind,role,schemaVersion' || !['control', 'business'].includes(scope.role)
    || scope.schemaVersion !== 1 || scope.kind !== serverStateScope(scope.role).kind) throw new Error('invalid server state snapshot scope')
}
async function exists(path: string) {
  try { return await lstat(path) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}
async function syncDirectory(path: string) {
  const directory = await fs.open(path, 'r')
  try { await directory.sync() } finally { await directory.close() }
}
async function scopedEntries(directory: string, scope: ServerStateScope): Promise<string[]> {
  checkedScope(scope)
  if (!(await lstat(directory)).isDirectory()) throw new Error('server state source must be a real directory')
  if (scope.role === 'control') return (await fs.readdir(directory)).filter(name => !controlCaches.has(name) && !/\.bak(?:$|[-.])/.test(name)).sort()
  const parent = await exists(join(directory, 'server-components'))
  if (parent && !parent.isDirectory()) throw new Error('server component metadata must be a real directory')
  const entries: string[] = []
  for (const name of businessMetadata) {
    const info = await exists(join(directory, name))
    if (info && !(name.endsWith('/active.json') ? info.isFile() : info.isDirectory())) throw new Error('server component metadata has an invalid filesystem type')
    if (info) entries.push(name)
  }
  return entries
}

async function stateTreeSha256(directory: string): Promise<string> {
  const hash = createHash('sha256')
  const visit = async (path: string, relative: string): Promise<void> => {
    const info = await lstat(path)
    if (info.isSocket()) throw new Error('snapshot contains a non-restorable socket')
    hash.update(JSON.stringify([relative, info.mode & 0o7777, info.uid, info.gid, info.isDirectory() ? 'directory' : info.isSymbolicLink() ? 'link' : 'file']) + '\n')
    if (info.isSymbolicLink()) hash.update(JSON.stringify(await fs.readlink(path)) + '\n')
    else if (info.isDirectory()) for (const name of (await fs.readdir(path)).sort()) await visit(join(path, name), relative ? `${relative}/${name}` : name)
    else if (info.isFile()) { hash.update(`${info.size}\n`); for await (const bytes of createReadStream(path)) hash.update(bytes) }
    else throw Object.assign(new Error(`unsupported server state entry: ${path}`), { code: info.isFIFO() ? 'ERR_FS_CP_FIFO_PIPE' : 'ERR_FS_CP_UNKNOWN' })
  }
  for (const name of (await fs.readdir(directory)).sort()) await visit(join(directory, name), name)
  return hash.digest('hex')
}
async function copySnapshotEntry(source: string, destination: string): Promise<void> {
  const info = await lstat(source)
  if (info.isSocket()) return
  if (!info.isFile() && !info.isDirectory() && !info.isSymbolicLink()) throw Object.assign(new Error(`unsupported server state entry: ${source}`), { code: info.isFIFO() ? 'ERR_FS_CP_FIFO_PIPE' : 'ERR_FS_CP_UNKNOWN' })
  const parent = join(destination, '..'), created = await fs.mkdir(parent, { recursive: true, mode: 0o700 })
  if (created) for (let path = resolve(parent);; path = resolve(path, '..')) {
    await fs.chmod(path, 0o700)
    if (path === resolve(created)) break
  }
  if (info.isDirectory()) {
    await fs.mkdir(destination, { mode: info.mode & 0o7777 })
    for (const name of (await fs.readdir(source)).sort()) await copySnapshotEntry(join(source, name), join(destination, name))
  } else if (info.isSymbolicLink()) await fs.symlink(await fs.readlink(source), destination)
  else await fs.copyFile(source, destination)
  const copied = await lstat(destination)
  if (copied.uid !== info.uid || copied.gid !== info.gid) await fs.lchown(destination, info.uid, info.gid)
  if (!info.isSymbolicLink()) { await fs.chmod(destination, info.mode & 0o7777); await fs.utimes(destination, info.atime, info.mtime) }
  if (info.isFile()) { const file = await fs.open(destination, 'r'); try { await file.sync() } finally { await file.close() } }
  if (info.isDirectory()) await syncDirectory(destination)
}

export async function captureServerState(source: string, destination: string, scope: ServerStateScope): Promise<ServerStateSnapshot> {
  source = resolve(source); destination = resolve(destination)
  if (destination === source || destination.startsWith(source + '/') || source.startsWith(destination + '/')) throw new Error('server snapshot must be separate from live state')
  const entries = await scopedEntries(source, scope)
  await fs.mkdir(destination, { mode: 0o700 })
  for (const name of entries) await copySnapshotEntry(join(source, name), join(destination, name))
  if (scope.role === 'business' && entries.length) await syncDirectory(join(destination, 'server-components'))
  await syncDirectory(destination)
  return { scope, source, directory: destination, entries: await scopedEntries(destination, scope), treeSha256: await stateTreeSha256(destination) }
}
async function verifySnapshotTree(directory: string, snapshot: ServerStateSnapshot): Promise<void> {
  checkedScope(snapshot?.scope)
  if (Object.keys(snapshot).sort().join() !== 'directory,entries,scope,source,treeSha256'
    || typeof snapshot.source !== 'string' || resolve(snapshot.source) !== snapshot.source || typeof snapshot.directory !== 'string' || resolve(snapshot.directory) !== snapshot.directory
    || !/^[a-f0-9]{64}$/.test(snapshot.treeSha256) || !Array.isArray(snapshot.entries)
    || JSON.stringify(await scopedEntries(directory, snapshot.scope)) !== JSON.stringify(snapshot.entries)
    || await stateTreeSha256(directory) !== snapshot.treeSha256) throw new Error('server state snapshot integrity mismatch')
}
export async function verifyServerStateSnapshot(directory: string, snapshot: ServerStateSnapshot): Promise<void> {
  if (snapshot?.directory !== resolve(directory)) throw new Error('server state snapshot directory identity differs')
  await verifySnapshotTree(directory, snapshot)
}
export async function restoreServerState(directory: string, live: string, snapshot: ServerStateSnapshot, staging: string): Promise<void> {
  if (snapshot?.source !== resolve(live) || [resolve(live), resolve(directory)].some(path => resolve(staging) === path || resolve(staging).startsWith(path + '/') || path.startsWith(resolve(staging) + '/'))) throw new Error('server state snapshot restoration identity differs')
  await verifyServerStateSnapshot(directory, snapshot)
  await scopedEntries(live, snapshot.scope)
  await fs.rm(staging, { recursive: true, force: true })
  await fs.mkdir(staging, { mode: 0o700 })
  for (const name of snapshot.entries) await copySnapshotEntry(join(directory, name), join(staging, name))
  await verifySnapshotTree(staging, snapshot)
  const names = [...new Set([...await scopedEntries(live, snapshot.scope), ...snapshot.entries])].sort()
  for (const name of names) {
    if (snapshot.entries.includes(name)) {
      const frozen = await lstat(join(staging, name)), current = await exists(join(live, name))
      if (frozen.isDirectory() || current?.isDirectory()) await fs.rm(join(live, name), { recursive: true, force: true })
      await fs.mkdir(join(live, name, '..'), { recursive: true })
      await fs.rename(join(staging, name), join(live, name))
    } else await fs.rm(join(live, name), { recursive: true, force: true })
    await syncDirectory(join(live, name, '..'))
  }
  await fs.rm(staging, { recursive: true })
}

async function lstatBudgetEntry(path: string, allowTransientMissing: boolean) {
  try { return await fs.lstat(path, { bigint: true }) }
  catch (error) {
    if (allowTransientMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function readdirBudgetEntry(path: string, allowTransientMissing: boolean) {
  try { return await fs.readdir(path) }
  catch (error) {
    if (allowTransientMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function copyBudget(path: string, blockSize: bigint, allowTransientMissing = false): Promise<{ bytes: bigint; inodes: bigint }> {
  const info = await lstatBudgetEntry(path, allowTransientMissing)
  if (!info) return { bytes: 0n, inodes: 0n }
  const allocated = (size: bigint) => ((size + blockSize - 1n) / blockSize || 1n) * blockSize
  if (info.isSocket()) return { bytes: 0n, inodes: 0n }
  if (info.isFile() || info.isSymbolicLink()) return { bytes: allocated(info.size), inodes: 1n }
  if (!info.isDirectory()) throw Object.assign(new Error(`unsupported server state entry: ${path}`), { code: info.isFIFO() ? 'ERR_FS_CP_FIFO_PIPE' : 'ERR_FS_CP_UNKNOWN' })
  const names = await readdirBudgetEntry(path, allowTransientMissing)
  if (!names) return { bytes: 0n, inodes: 0n }
  const result = { bytes: allocated(4096n + names.reduce((bytes, name) => bytes + BigInt(Buffer.byteLength(name) + 256), 0n)), inodes: 1n }
  for (const name of names) {
    const child = await copyBudget(join(path, name), blockSize, true)
    result.bytes += child.bytes; result.inodes += child.inodes
  }
  return result
}

export async function assertServerStateCapacity(state: string, scopes?: ServerStateScope[]) {
  const actualState = await fs.realpath(state), parent = await lstat(actualState, { bigint: true })
  if (!parent.isDirectory()) throw new Error('server state root must be a directory')
  const space = await fs.statfs(actualState, { bigint: true })
  if (space.bsize <= 0n || space.bavail < 0n || space.files <= 0n || space.ffree < 0n) throw new Error('server state filesystem capacity is unavailable')
  let copyBytes = 0n, copyInodes = 0n
  if (scopes && new Set(scopes.map(scope => scope.role)).size !== scopes.length) throw new Error('duplicate server state snapshot scope')
  for (const role of scopes ? scopes.map(scope => scope.role) : ['control', 'business']) {
    const path = join(actualState, role), info = await lstat(path, { bigint: true })
    if (!info.isDirectory() || info.dev !== parent.dev) throw new Error('server state roles must be real directories on the transaction filesystem')
    const scope = scopes?.find(item => item.role === role)
    if (scope) {
      for (const name of await scopedEntries(path, scope)) {
        const measured = await copyBudget(join(path, name), space.bsize, true)
        copyBytes += measured.bytes; copyInodes += measured.inodes
      }
    } else {
      const measured = await copyBudget(path, space.bsize, false)
      copyBytes += measured.bytes; copyInodes += measured.inodes
    }
  }
  const copiesBytes = copyBytes * 2n, copiesInodes = copyInodes * 2n
  const byteMargin = (copiesBytes + 9n) / 10n > 256n * 1024n * 1024n ? (copiesBytes + 9n) / 10n : 256n * 1024n * 1024n
  const inodeMargin = (copiesInodes + 9n) / 10n > 1024n ? (copiesInodes + 9n) / 10n : 1024n
  const requiredBytes = copiesBytes + byteMargin, requiredInodes = copiesInodes + inodeMargin
  const availableBytes = space.bavail * space.bsize
  if (availableBytes < requiredBytes || space.ffree < requiredInodes) throw new Error(`insufficient server state capacity before stopping writers: bytes ${availableBytes}/${requiredBytes}, inodes ${space.ffree}/${requiredInodes}`)
  return { actualState, copyBytes: String(copyBytes), copyInodes: String(copyInodes), requiredBytes: String(requiredBytes), requiredInodes: String(requiredInodes), availableBytes: String(availableBytes), availableInodes: String(space.ffree) }
}

export async function copyServerState(source: string, destination: string): Promise<void> {
  if (!(await lstat(source)).isDirectory()) throw new Error('server state source must be a directory')
  await fs.cp(source, destination, {
    recursive: true,
    preserveTimestamps: true,
    filter: async entry => !(await lstat(entry)).isSocket(),
  })
}
