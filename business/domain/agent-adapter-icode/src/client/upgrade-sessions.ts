// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { containsPath as inside, sameHostPath } from './installation-path.js'
import { setTimeout as delay } from 'node:timers/promises'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { ChrysProcessBlocker } from '../shared/chrys.js'
import type { ChrysInstallation } from './installation-types.js'
import { InstallationCheckError } from './installation-verification.js'
import { nativeLocksHeld, processAlive, readSessionOwner } from './native-session-locks.js'
import { identifySessionProcesses } from './process-control.js'
import { icodeProcessOwner, sessionIds } from './process-ownership.js'
import { SessionJson } from './session-json.js'

type Session = NonNullable<ChrysProcessBlocker['sessions']>[number]
export type SessionLockCache = Map<string, { at: number; held: boolean; hasOwner: boolean; session?: Session }>

export interface UpgradeSessionScanPorts {
  identify?: typeof identifySessionProcesses
  locks?: typeof nativeLocksHeld
  cache?: SessionLockCache
  authorize?: boolean
  alive?: typeof processAlive
}
const shortId = (id: string) => id.replaceAll('-', '').slice(0, 12)

async function metadata(path: string, id: string): Promise<{ title?: string; cwd?: string }> {
  const info = await lstat(path)
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('会话信息不是普通文件')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const parser = new SessionJson(false), decoder = new TextDecoder('utf-8', { fatal: true }), buffer = Buffer.alloc(32768)
    let offset = 0
    while (!parser.ranges.has('meta')) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset)
      if (!bytesRead) throw new Error('会话元信息不完整')
      offset += bytesRead
      const chunk = decoder.decode(buffer.subarray(0, bytesRead), { stream: true })
      for (const character of chunk) { parser.write(character); if (parser.ranges.has('meta')) break }
    }
    if (parser.values.get('meta.session_id') !== id) throw new Error('会话标识与活跃锁不一致')
    const custom = parser.values.get('meta.custom_title'), title = parser.values.get('meta.title'), cwd = parser.values.get('meta.primary_cwd')
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) throw new Error('会话工作路径无效')
    return { title: typeof custom === 'string' && custom.trim() ? custom : typeof title === 'string' ? title : undefined, cwd: cwd as string | undefined }
  } finally { await file.close() }
}

function usesInstallation(installation: ChrysInstallation, path?: string) {
  const runtime = installation.paths.pyappRuntime?.path
  return Boolean(path && ([installation.entry, installation.target, installation.paths.python?.path].some(entry => entry && sameHostPath(entry, path))
    || runtime && inside(runtime, path)))
}

async function independentSession(installation: ChrysInstallation, row: ChrysProcessBlocker) {
  const owner = icodeProcessOwner(row.pid), runtime = installation.paths.pyappRuntime
  if (owner?.kind !== 'session' || !owner.verifiedRuntime || runtime?.confidence !== 'verified' || !runtime.path
    || usesInstallation(installation, owner.entry) || usesInstallation(installation, row.executablePath)) return false
  const [entry, other, root, otherRoot] = await Promise.all([installation.entry, owner.entry, runtime.path, owner.verifiedRuntime].map(path => realpath(path)))
  if (inside(root, otherRoot) || inside(otherRoot, root) || inside(root, other) || inside(otherRoot, entry)) return false
  const [current, foreign] = await Promise.all([entry, other].map(path => stat(path, { bigint: true })))
  if (current.dev === foreign.dev && current.ino === foreign.ino || owner !== icodeProcessOwner(row.pid)) return false
  const connected = owner.sessions?.()
  return Boolean(connected?.length && sessionIds(connected) === sessionIds(row.sessions))
}

class SessionChanging extends Error {}

export async function scanUpgradeSessions(installation: ChrysInstallation, ports: UpgradeSessionScanPorts = {}): Promise<ChrysProcessBlocker[]> {
  try { return await readSessions(installation, ports) }
  catch (error) {
    if (!(error instanceof SessionChanging)) throw error
    await delay(100)
    try { return await readSessions(installation, { ...ports, cache: undefined }) }
    catch (retry) {
      if (!(retry instanceof SessionChanging)) throw retry
      throw new InstallationCheckError('session-changing', '暂时无法确认会话状态', '请稍后重新检查会话。', undefined, installation.paths.sessionRoot?.path, retry)
    }
  }
}

async function readSessions(installation: ChrysInstallation, ports: UpgradeSessionScanPorts): Promise<ChrysProcessBlocker[]> {
  const root = installation.paths.sessionRoot
  if (!root?.path || root.confidence !== 'verified') throw new InstallationCheckError('session-access', '无法检查会话目录', '刷新当前实例后重新检查。')
  const directory = join(root.path, 'sessions'), locks = join(directory, '.locks')
  try {
    const directoryInfo = await lstat(locks)
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('会话锁目录无效')
    const names = await readdir(locks)
    const present = new Set(names)
    const hasOwner = (file: string) => present.has(basename(file, '.lock') + '.json')
    const lockPaths = names.filter(name => /^[a-f0-9]{12}\.active\.lock$/i.test(name)).map(name => join(locks, name))
    const knownLocks = new Set(lockPaths)
    const verify = ports.locks ?? (installation.paths.python?.confidence === 'verified' ? nativeLocksHeld : undefined)
    const held = new Set<string>()
    if (verify && lockPaths.length) {
      const now = Date.now()
      const pending: string[] = []
      for (const file of lockPaths) {
        const cached = ports.cache?.get(file)
        if (!ports.authorize && cached && now - cached.at < 5000 && cached.hasOwner === hasOwner(file)) {
          if (cached.held) held.add(file)
          continue
        }
        const info = await lstat(file)
        if (!info.isFile() || info.isSymbolicLink()) throw new Error('会话锁文件无效')
        pending.push(file)
      }
      for (let start = 0; start < pending.length; start += 96) {
        const batch = pending.slice(start, start + 96)
        const result = await verify(installation, batch, true)
        for (const file of batch) {
          if (!result.has(file)) throw new Error('会话锁结果不完整')
          if (result.get(file)) held.add(file)
          ports.cache?.set(file, { at: Date.now(), held: held.has(file), hasOwner: hasOwner(file) })
        }
      }
    }
    const files = names.filter(name => /^[a-f0-9]{12}\.active\.json$/i.test(name)).map(name => join(locks, name))
    const active = new Map<number, { sessions: Session[]; startedAt: number; locked: boolean }>()
    for (const ownerPath of files) {
      const lock = ownerPath.slice(0, -5) + '.lock'
      if (verify && knownLocks.has(lock) && !held.has(lock)) continue
      const owner = await readSessionOwner(ownerPath)
      if (!owner) continue
      const { id, pid, startedAt } = owner
      const locked = held.delete(lock)
      if (!(ports.alive ?? processAlive)(pid)) {
        if (locked) throw new SessionChanging('会话正在切换，请重新检查')
        continue
      }
      const group = active.get(pid) ?? { sessions: [] as Session[], startedAt, locked }
      const cached = locked && !ports.authorize ? ports.cache?.get(lock) : undefined
      let session = cached?.session
      if (session?.id !== id) {
        session = { id }
        try {
          Object.assign(session, await metadata(join(directory, shortId(id), 'session.json'), id))
          if (cached) cached.session = session
        } catch (error) { session.metadataError = error instanceof Error ? error.message : String(error) }
      }
      group.sessions.push({ ...session })
      group.startedAt = Math.min(group.startedAt, startedAt)
      group.locked &&= locked
      active.set(pid, group)
    }
    if (held.size) throw new SessionChanging('会话锁仍在使用，暂时无法确认所属会话')
    const identities = new Map<number, ChrysProcessBlocker>()
    if (ports.authorize && active.size) {
      try {
        for (const row of await (ports.identify ?? identifySessionProcesses)([...active.keys()])) identities.set(row.pid, row)
      } catch (error) {
        throw new InstallationCheckError('session-access', '无法核对进程身份', '请在原终端退出会话或重新检查。', undefined, locks, error)
      }
    }
    const rows: ChrysProcessBlocker[] = []
    for (const [pid, { sessions, startedAt, locked }] of active) {
      const identity = identities.get(pid)
      const row: ChrysProcessBlocker = { pid, executable: 'iCode', reason: 'injected', ...identity, installationEntry: installation.entry, sessions, canTerminate: false }
      if (await independentSession(installation, row)) continue
      if (identity) {
        const created = process.platform === 'win32' && /^\d{17,}$/.test(identity.createdAt ?? '')
          ? Number((BigInt(identity.createdAt!) - 116444736000000000n) / 10000n) : undefined
        if (pid === process.pid || pid === process.ppid) row.protectedReason = '不能结束 Teams 或其父进程，请在原终端退出会话'
        else if (created !== undefined && created > startedAt + 1000) row.protectedReason = '会话对应的进程已变化，请重新检查'
        else if (!locked) row.protectedReason ??= '无法确认会话锁，请在原终端退出'
        else if (!identity.canTerminate || !usesInstallation(installation, identity.executablePath)) row.protectedReason ??= '无法确认当前用户和安装，请在原终端退出'
        else row.canTerminate = true
      } else if (ports.authorize) row.protectedReason = '无法核对进程身份，请在原终端退出'
      rows.push(row)
    }
    return rows
  } catch (error) {
    if (error instanceof SessionChanging) throw error
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try { await lstat(locks) } catch (rootError) { if ((rootError as NodeJS.ErrnoException).code === 'ENOENT') return []; throw rootError }
      throw new SessionChanging('会话锁正在变化')
    }
    throw new InstallationCheckError('session-access', '无法检查正在使用的会话', '查看受阻路径，检查权限或重新检查。', undefined, (error as NodeJS.ErrnoException).path ?? locks, error)
  }
}
