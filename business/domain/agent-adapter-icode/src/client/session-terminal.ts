// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { nativeLocksHeld, processAlive as alive, readSessionOwner, readSessionRecord as readJson } from './native-session-locks.js'
export { processAlive } from './native-session-locks.js'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { focusMacTerminalProcess } from '@icode-teams/plugin-sdk/node/local-terminal'
import { focusWindowsTerminalProcess } from '@icode-teams/plugin-sdk/node/local-terminal'
import { refreshWindowsNetworkEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import type { ChrysInstallation } from './discovery.js'
import { listReadonlySessions } from './configuration/acp.js'
import { ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { ChrysNativeSessions } from './native-sessions.js'
import { runChrysCommand } from './runtime.js'
import { bindSessionInvocation, checkedSessionInvocation, readSessionInvocation } from './session-invocation.js'
import { verifySavedSessionWorkspace } from './saved-session-file.js'
import { supportsVerifiedWorkVersion, usesWorkdirSettingsApi } from './version.js'
import { savedSessionSelectors } from './saved-session-selectors.js'

const execute = promisify(execFile)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
class TransientSessionLockError extends Error {}
export type ChrysCliCapabilities =
  | { status: 'unsupported'; reason: string }
  | { status: 'supported'; mechanism: 'cli'; strictResume: boolean; restoreMode: 'strict' | 'guarded-session' | 'unverified'; emptySessionRecovery: false; automaticPrompt: false }

interface HelpProbeResult {
  code: number
  strictResume: boolean
  hasWorkFlags: boolean
}

const cliHelpCache = new Map<string, HelpProbeResult>()
const cliHelpInFlight = new Map<string, Promise<HelpProbeResult>>()

async function probeChrysHelp(installation: ChrysInstallation): Promise<HelpProbeResult> {
  let entryStamp: string | undefined
  if (installation.version) {
    const info = await lstat(installation.entry).then(
      value => `${value.ino}:${value.size}:${value.mtimeMs}:${value.ctimeMs}`,
      () => undefined,
    )
    if (info) {
      entryStamp = JSON.stringify([installation.entry, installation.target, installation.version, installation.runtimeBindingDigest ?? '', info])
      const cached = cliHelpCache.get(entryStamp)
      if (cached) return { ...cached }
      const inFlight = cliHelpInFlight.get(entryStamp)
      if (inFlight) return { ...(await inFlight) }
    }
  }
  const probe = (async (): Promise<HelpProbeResult> => {
    const help = await runChrysCommand(installation.entry, ['--help'], { env: installation.environment, timeoutMs: 10_000 })
    const result: HelpProbeResult = {
      code: help.code,
      strictResume: help.code === 0 && /(?:^|\s)--strict-session(?:\s|,|$)/m.test(help.output),
      hasWorkFlags: help.code === 0 && ['--session', '--agent', '--model', '--workdir'].every(flag => help.output.includes(flag)),
    }
    if (entryStamp && help.code === 0) {
      if (cliHelpCache.size >= 32) cliHelpCache.clear()
      cliHelpCache.set(entryStamp, result)
    }
    return result
  })()
  if (entryStamp) {
    cliHelpInFlight.set(entryStamp, probe)
    try { return { ...(await probe) } } finally { cliHelpInFlight.delete(entryStamp) }
  }
  return probe
}

export async function readChrysCliCapabilities(installation: ChrysInstallation): Promise<ChrysCliCapabilities> {
  const probed = await probeChrysHelp(installation)
  if (probed.code !== 0 || !probed.hasWorkFlags) {
    return { status: 'unsupported', reason: 'The selected iCode does not expose the required native terminal parameters' }
  }
  return {
    status: 'supported',
    mechanism: 'cli',
    strictResume: probed.strictResume,
    restoreMode: probed.strictResume ? 'strict' : supportsVerifiedWorkVersion(installation.version) ? 'guarded-session' : 'unverified',
    emptySessionRecovery: false,
    automaticPrompt: false,
  }
}

export async function chrysSessionRestoreMode(installation: ChrysInstallation): Promise<'strict' | 'guarded-session'> {
  const probed = await probeChrysHelp(installation)
  if (probed.code !== 0) throw new Error('无法核实所选 iCode 的会话恢复能力；没有启动会话。')
  if (probed.strictResume) return 'strict'
  if (supportsVerifiedWorkVersion(installation.version) && probed.hasWorkFlags) return 'guarded-session'
  throw new Error('所选 iCode 尚未验证原会话恢复能力；没有启动会话。')
}

async function verifyPersistedSession(installation: ChrysInstallation, native: { sessionId: string; cwd: string }, sharedConnection?: ChrysNativeSessions) {
  const useReadonlyPool = !sharedConnection && Boolean(installation.paths.config?.path && installation.version && installation.environment)
  const connection = sharedConnection ?? (useReadonlyPool ? undefined : new ChrysNativeSessions({ entry: installation.entry, version: installation.version!, environment: installation.environment!, processCwd: native.cwd }))
  try {
    const seen = new Set<string>(); let cursor: string | undefined
    for (let page = 0; page < 100; page++) {
      const result = connection
        ? await connection.call({ action: 'native.list', cwd: native.cwd, ...(cursor ? { cursor } : {}) }) as { sessions: Array<{ id: string; cwd: string }>; cursor?: string }
        : await listReadonlySessions(installation, native.cwd, cursor)
      if (!Array.isArray(result.sessions)) throw new Error('原会话列表无效')
      const original = result.sessions.find(item => item.id === native.sessionId)
      if (original) { if (original.cwd !== native.cwd) throw new Error('原会话工作目录不匹配'); return }
      if (!result.cursor) throw new Error('原 iCode 会话未保存或已删除；没有启动新会话。')
      if (seen.has(result.cursor)) throw new Error('原会话分页无法核实')
      seen.add(result.cursor); cursor = result.cursor
    }
    throw new Error('原会话列表超过核验上限')
  } finally { if (!sharedConnection && connection) await connection.dispose() }
}
async function save(file: string, value: unknown) {
  const temporary = file + '.' + randomUUID()
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
    await protectPrivatePath(temporary)
    await rename(temporary, file)
  } finally { await rm(temporary, { force: true }) }
}

const WINDOWS_PROCESS_SNAPSHOT_HELPER = `import ctypes
from ctypes import wintypes

TH32CS_SNAPPROCESS = 0x00000002
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
EPOCH_DIFF_100NS = 116444736000000000

class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ('dwSize', wintypes.DWORD),
        ('cntUsage', wintypes.DWORD),
        ('th32ProcessID', wintypes.DWORD),
        ('th32DefaultHeapID', ctypes.c_size_t),
        ('th32ModuleID', wintypes.DWORD),
        ('cntThreads', wintypes.DWORD),
        ('th32ParentProcessID', wintypes.DWORD),
        ('pcPriClassBase', wintypes.LONG),
        ('dwFlags', wintypes.DWORD),
        ('szExeFile', wintypes.WCHAR * 260),
    ]

_k32 = ctypes.WinDLL('kernel32', use_last_error=True)
_k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
_k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
_k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
_k32.Process32FirstW.restype = wintypes.BOOL
_k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
_k32.Process32NextW.restype = wintypes.BOOL
_k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_k32.OpenProcess.restype = wintypes.HANDLE
_k32.GetProcessTimes.argtypes = [
    wintypes.HANDLE,
    ctypes.POINTER(wintypes.FILETIME),
    ctypes.POINTER(wintypes.FILETIME),
    ctypes.POINTER(wintypes.FILETIME),
    ctypes.POINTER(wintypes.FILETIME),
]
_k32.GetProcessTimes.restype = wintypes.BOOL
_k32.CloseHandle.argtypes = [wintypes.HANDLE]
_k32.CloseHandle.restype = wintypes.BOOL

def _created_ms(pid):
    if pid <= 0:
        return None
    h = _k32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return None
    try:
        ct = wintypes.FILETIME()
        et = wintypes.FILETIME()
        kt = wintypes.FILETIME()
        ut = wintypes.FILETIME()
        if not _k32.GetProcessTimes(h, ctypes.byref(ct), ctypes.byref(et), ctypes.byref(kt), ctypes.byref(ut)):
            return None
        v = (ct.dwHighDateTime << 32) | ct.dwLowDateTime
        return (v - EPOCH_DIFF_100NS) // 10000 if v >= EPOCH_DIFF_100NS else None
    finally:
        _k32.CloseHandle(h)

def _windows_snapshot():
    snap = _k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap is None or snap == INVALID_HANDLE_VALUE:
        raise OSError(ctypes.get_last_error())
    out = []
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if _k32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                pid = int(entry.th32ProcessID)
                ppid = int(entry.th32ParentProcessID)
                out.append({'pid': pid, 'ppid': ppid, 'createdMs': _created_ms(pid)})
                if not _k32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        _k32.CloseHandle(snap)
    return out`

export const WINDOWS_PROCESS_SNAPSHOT_PYTHON = `import json\n${WINDOWS_PROCESS_SNAPSHOT_HELPER}\nprint(json.dumps(_windows_snapshot()))`

export const PROBE_LOCK_WITH_WINDOWS_SNAPSHOT_PYTHON = `import json,sys
from pathlib import Path
from chrys.foundation.util.lock import FileLock
${WINDOWS_PROCESS_SNAPSHOT_HELPER}
lock=FileLock(Path(sys.argv[1]),timeout=0.0)
try:
    lock.acquire()
except TimeoutError:
    try:
        print(json.dumps({'held':True,'snapshot':_windows_snapshot()}))
    except Exception:
        print(json.dumps({'held':True,'snapshotError':True}))
else:
    lock.release()
    print(json.dumps({'held':False}))`


async function nativeLockHeld(installation: ChrysInstallation, file: string): Promise<boolean> {
  return (await nativeLocksHeld(installation, [file])).get(file)!
}

async function nativeLockHeldWithWindowsSnapshot(installation: ChrysInstallation, file: string): Promise<{ held: boolean; snapshot?: WindowsProcessSnapshotEntry[]; snapshotError?: boolean }> {
  const python = installation.paths.python
  if (!python?.path || python.confidence !== 'verified') throw new Error('无法检查 iCode 会话占用：原实例的 Python 运行时尚未核验')
  try {
    const { stdout } = await execute(python.path, ['-I', '-B', '-c', PROBE_LOCK_WITH_WINDOWS_SNAPSHOT_PYTHON, file], { env: { ...process.env, ...installation.environment }, timeout: 5000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
    const result = JSON.parse(stdout) as { held?: unknown; snapshot?: unknown; snapshotError?: unknown }
    if (typeof result.held !== 'boolean') throw new Error('Invalid lock result')
    if (result.held && Array.isArray(result.snapshot)) {
      return { held: true, snapshot: result.snapshot as WindowsProcessSnapshotEntry[] }
    }
    if (result.held && result.snapshotError === true) {
      return { held: true, snapshotError: true }
    }
    return { held: result.held }
  } catch (error) {
    const failure = error as { code?: string | number; killed?: boolean }
    throw new Error(`无法检查 iCode 会话占用：${failure.killed ? '检查超时' : failure.code === 'ENOENT' ? '原实例的 Python 运行时不存在' : '原生会话锁检查失败，请检查 iCode 运行时版本和会话目录权限'}；未继续启动会话。`)
  }
}

export async function activeChrysSessionsBatch(installation: ChrysInstallation, sessionIds: string[]): Promise<Map<string, { ok: true; owner?: { pid: number } } | { ok: false; error: Error }>> {
  const root = installation.paths.sessionRoot
  const results = new Map<string, { ok: true; owner?: { pid: number } } | { ok: false; error: Error }>()
  if (!root?.path || root.confidence !== 'verified') {
    const err = new Error('无法核验原 iCode 会话的运行目录或标识')
    for (const sid of sessionIds) results.set(sid, { ok: false, error: err })
    return results
  }
  const lockFiles: Array<{ sid: string; prefix: string; lockPath: string }> = []
  for (const sid of new Set(sessionIds)) {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sid)) {
      results.set(sid, { ok: false, error: new Error('无法核验原 iCode 会话的运行目录或标识') })
      continue
    }
    const prefix = join(root.path, 'sessions', '.locks', sid.replaceAll('-', '').slice(0, 12))
    const lockPath = prefix + '.active.lock'
    try {
      if (!(await lstat(lockPath)).isFile()) {
        results.set(sid, { ok: false, error: new Error('iCode 原会话锁文件无效') })
        continue
      }
      lockFiles.push({ sid, prefix, lockPath })
    } catch (error) {
      if (!missing(error)) results.set(sid, { ok: false, error: error instanceof Error ? error : new Error(String(error)) })
      else lockFiles.push({ sid, prefix, lockPath: '' })
    }
  }
  let heldMap = new Map<string, boolean>()
  const existingLocks = lockFiles.filter(item => item.lockPath).map(item => item.lockPath)
  if (existingLocks.length) {
    try {
      heldMap = await nativeLocksHeld(installation, existingLocks)
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      for (const item of lockFiles) if (item.lockPath) results.set(item.sid, { ok: false, error: err })
    }
  }
  for (const item of lockFiles) {
    if (results.has(item.sid)) continue
    try {
      const held = item.lockPath ? heldMap.get(item.lockPath) === true : false
      const owner = await readSessionOwner(item.prefix + '.active.json', item.sid)
      if (!owner) {
        if (held) throw new TransientSessionLockError('iCode 会话锁已被占用，但原会话标识尚未确认；请稍后重试，没有重复启动。')
        results.set(item.sid, { ok: true, owner: undefined })
        continue
      }
      if (!held) { results.set(item.sid, { ok: true, owner: undefined }); continue }
      const { pid } = owner
      if (!alive(pid)) throw new TransientSessionLockError('iCode 原会话占用状态正在变化，请稍后重试；没有重复启动。')
      results.set(item.sid, { ok: true, owner: { pid } })
    } catch (error) {
      results.set(item.sid, { ok: false, error: error instanceof Error ? error : new Error(String(error)) })
    }
  }
  return results
}

export interface ActiveChrysOwner {
  pid: number
  windowsSnapshot?: WindowsProcessSnapshotEntry[]
  windowsSnapshotError?: boolean
}

export interface SessionLockStamp {
  lockStat: string | null
  ownerAbsent: boolean
}

async function statStamp(path: string): Promise<string | null> {
  try {
    const info = await lstat(path)
    return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

export async function captureSessionLockStamp(installation: ChrysInstallation, sessionId: string): Promise<SessionLockStamp> {
  const root = installation.paths.sessionRoot
  if (!root?.path || root.confidence !== 'verified' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) throw new Error('无法核验原 iCode 会话的运行目录或标识')
  const prefix = join(root.path, 'sessions', '.locks', sessionId.replaceAll('-', '').slice(0, 12))
  const [lockStat, ownerStat] = await Promise.all([statStamp(prefix + '.active.lock'), statStamp(prefix + '.active.json')])
  return { lockStat, ownerAbsent: ownerStat === null }
}

export async function activeChrysSession(installation: ChrysInstallation, sessionId: string, probe = nativeLockHeld, options?: { skipLockProbeIfMissingOwner?: boolean; includeWindowsSnapshot?: boolean }): Promise<ActiveChrysOwner | undefined> {
  const root = installation.paths.sessionRoot
  if (!root?.path || root.confidence !== 'verified' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(sessionId)) throw new Error('无法核验原 iCode 会话的运行目录或标识')
  const prefix = join(root.path, 'sessions', '.locks', sessionId.replaceAll('-', '').slice(0, 12))
  if (options?.skipLockProbeIfMissingOwner) {
    const quickOwner = await readJson(prefix + '.active.json')
    if (!quickOwner) return undefined
  }
  let held = false
  let windowsSnapshot: WindowsProcessSnapshotEntry[] | undefined
  let windowsSnapshotError: boolean | undefined
  const combineWindowsSnapshot = Boolean(options?.includeWindowsSnapshot && process.platform === 'win32' && probe === nativeLockHeld)
  try {
    if (!(await lstat(prefix + '.active.lock')).isFile()) throw new Error('iCode 原会话锁文件无效')
    if (combineWindowsSnapshot) {
      const probed = await nativeLockHeldWithWindowsSnapshot(installation, prefix + '.active.lock')
      held = probed.held
      windowsSnapshot = probed.snapshot
      windowsSnapshotError = probed.snapshotError
    } else {
      held = await probe(installation, prefix + '.active.lock')
    }
  } catch (error) { if (!missing(error)) throw error }
  const owner = await readSessionOwner(prefix + '.active.json', sessionId)
  if (!owner) {
    if (held) throw new TransientSessionLockError('iCode 会话锁已被占用，但原会话标识尚未确认；请稍后重试，没有重复启动。')
    return undefined
  }
  if (!held) return undefined
  const { pid } = owner
  if (!alive(pid)) throw new TransientSessionLockError('iCode 原会话占用状态正在变化，请稍后重试；没有重复启动。')
  return {
    pid,
    ...(windowsSnapshot ? { windowsSnapshot } : {}),
    ...(windowsSnapshotError ? { windowsSnapshotError: true } : {}),
  }
}

function openTerminalMessage(focus: 'focused' | 'manual') {
  return focus === 'focused' ? '已回到原 iCode 会话。' : '原会话已打开，请切回原终端继续。'
}

export interface SessionTerminalPorts {
  active(): Promise<ActiveChrysOwner | undefined>
  preStartActive?(): Promise<ActiveChrysOwner | undefined>
  pollActive?(): Promise<ActiveChrysOwner | undefined>
  matchesLaunch?(owner: ActiveChrysOwner, receipt: Record<string, unknown> | undefined): Promise<boolean>
  focus?(owner: { pid: number }): Promise<'focused' | 'manual'>
  validate(): Promise<void>
  start(receiptPath: string): Promise<void>
  timeoutMs?: number
}

export async function sessionTerminalExited(directory: string, key: string): Promise<boolean> {
  const file = join(directory, createHash('sha256').update(key).digest('hex') + '.json')
  const previous = await readJson(file)
  if (!previous) return false
  if (previous.receiptPath !== file + '.process') throw new Error('iCode 启动记录无效')
  const receipt = await readJson(previous.receiptPath as string)
  if (!receipt) return false
  if (!Number.isSafeInteger(receipt.pid) || (receipt.pid as number) <= 0 || !['started', 'exited'].includes(String(receipt.state)) || receipt.state === 'exited' && !Number.isInteger(receipt.exitCode)) throw new Error('iCode 进程回执无效')
  return receipt.state === 'exited' && !alive(receipt.pid as number)
}

export async function retireExitedSessionTerminal(directory: string, key: string): Promise<boolean> {
  const file = join(directory, createHash('sha256').update(key).digest('hex') + '.json')
  if (!await readJson(file)) return false
  await ensurePrivateDirectory(directory)
  const release = await acquireProcessLock(file + '.lock')
  try {
    const previous = await readJson(file)
    if (!previous) return false
    if (previous.receiptPath !== file + '.process') throw new Error('iCode 启动记录无效')
    const receiptPath = previous.receiptPath as string
    const receipt = await readJson(receiptPath)
    if (!receipt) return false
    if (!Number.isSafeInteger(receipt.pid) || (receipt.pid as number) <= 0 || !['started', 'exited'].includes(String(receipt.state)) || receipt.state === 'exited' && !Number.isInteger(receipt.exitCode)) throw new Error('iCode 进程回执无效')
    if (receipt.state !== 'exited' || alive(receipt.pid as number)) return false
    await rm(receiptPath, { force: true })
    await rm(file, { force: true })
    return true
  } finally {
    release()
  }
}

export async function ensureSessionTerminal(directory: string, key: string, ports: SessionTerminalPorts) {
  await ensurePrivateDirectory(directory)
  const file = join(directory, createHash('sha256').update(key).digest('hex') + '.json')
  const alreadyOpen = async (owner: { pid: number }) => {
    const focus = ports.focus ? await ports.focus(owner) : 'manual'
    return { status: 'already-open' as const, focus, message: openTerminalMessage(focus) }
  }
  const release = await acquireProcessLock(file + '.lock')
  try {
    const [current, previous] = await Promise.all([(ports.preStartActive ?? ports.active)(), readJson(file)])
    if (previous && previous.receiptPath !== file + '.process') throw new Error('iCode 启动记录无效')
    if (current) {
      if (ports.matchesLaunch && !(await ports.matchesLaunch(current, previous ? await readJson(file + '.process') : undefined))) throw new Error('原生会话已被占用，无法确认是本次终端；没有重复启动。')
      return await alreadyOpen(current)
    }
    if (previous) {
      if (typeof previous.receiptPath !== 'string' || previous.receiptPath !== file + '.process') throw new Error('iCode 启动记录无效')
      const receipt = await readJson(previous.receiptPath)
      if (!receipt || receipt.state === 'started' && Number.isSafeInteger(receipt.pid) && (receipt.pid as number) > 0 && alive(receipt.pid as number)) throw new Error('上次终端启动已发出，但原 iCode 会话尚未加载。请查看原终端的错误或关闭该窗口后重试；没有重复启动。')
      if (!Number.isSafeInteger(receipt.pid) || (receipt.pid as number) <= 0 || !['started', 'exited'].includes(String(receipt.state)) || receipt.state === 'exited' && !Number.isInteger(receipt.exitCode)) throw new Error('iCode 进程回执无效')
    }
    try { await ports.validate() }
    catch (error) {
      const concurrent = await ports.active()
      if (concurrent) {
        if (ports.matchesLaunch && !(await ports.matchesLaunch(concurrent, previous ? await readJson(file + '.process') : undefined))) throw new Error('原生会话已被占用，无法确认是本次终端；没有重复启动。')
        return await alreadyOpen(concurrent)
      }
      throw new Error(`原 iCode 会话加载失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const receiptPath = file + '.process'
    await rm(receiptPath, { force: true })
    await save(file, { receiptPath })
    try { await ports.start(receiptPath) }
    catch (error) {
      if (!await readJson(receiptPath)) await rm(file, { force: true })
      throw error
    }
    const deadline = Date.now() + (ports.timeoutMs ?? 20_000)
    let lastTransientError: TransientSessionLockError | undefined
    const poll = ports.pollActive ?? ports.active
    do {
      let owner: ActiveChrysOwner | undefined
      try {
        owner = await poll()
        lastTransientError = undefined
      } catch (error) {
        if (error instanceof TransientSessionLockError) lastTransientError = error
        else throw error
      }
      const receipt = await readJson(receiptPath)
      if (owner) {
        if (ports.matchesLaunch && !(await ports.matchesLaunch(owner, receipt))) throw new Error('原生会话被其他进程占用，无法确认本次终端已加载。')
        return { status: 'resumed' as const, message: '原 iCode 会话已加载。' }
      }
      if (receipt?.state === 'exited') throw new Error(`iCode 在加载原会话前已退出（退出码 ${receipt.exitCode}）。请检查原终端中的错误后重试。`)
      if (receipt?.state === 'started' && Number.isSafeInteger(receipt.pid) && (receipt.pid as number) > 0 && !alive(receipt.pid as number)) throw new Error('iCode 启动进程已结束，原会话未加载。请检查原终端中的错误后重试。')
      await new Promise(resolve => setTimeout(resolve, 50))
    } while (Date.now() < deadline)
    if (ports.pollActive) {
      const finalOwner = await ports.active()
      const finalReceipt = await readJson(receiptPath)
      if (finalOwner) {
        if (ports.matchesLaunch && !(await ports.matchesLaunch(finalOwner, finalReceipt))) throw new Error('原生会话被其他进程占用，无法确认本次终端已加载。')
        return { status: 'resumed' as const, message: '原 iCode 会话已加载。' }
      }
    }
    if (lastTransientError) throw lastTransientError
    throw new Error('终端已请求打开，但 20 秒内未确认原 iCode 会话加载。请查看原终端的错误；再次点击不会重复启动仍在运行的进程。')
  } finally {
    release()
  }
}

export interface WindowsProcessSnapshotEntry {
  pid: number
  ppid: number
  createdMs?: number | null
}

export function windowsProcessDescendsFrom(owner: number, parent: number, snapshot: WindowsProcessSnapshotEntry[]): boolean {
  if (!Number.isSafeInteger(owner) || owner <= 0 || !Number.isSafeInteger(parent) || parent <= 0) throw new Error('Invalid terminal process identity')
  const byPid = new Map<number, { pid: number; ppid: number; createdMs: number | null }>()
  for (const raw of snapshot) {
    if (!raw || typeof raw !== 'object' || !Number.isSafeInteger(raw.pid) || raw.pid < 0 || !Number.isSafeInteger(raw.ppid) || raw.ppid < 0 || (raw.createdMs !== undefined && raw.createdMs !== null && !Number.isSafeInteger(raw.createdMs))) {
      throw new Error('原生进程归属响应无效。')
    }
    byPid.set(raw.pid, { pid: raw.pid, ppid: raw.ppid, createdMs: raw.createdMs ?? null })
  }
  if (!byPid.has(owner)) throw new Error('原生进程归属正在变化，无法确认终端身份。')
  let pid = owner
  for (let depth = 0; depth < 32; depth++) {
    if (pid === parent) return true
    const current = byPid.get(pid)
    if (!current || current.ppid <= 0 || current.ppid === pid) return false
    const ancestor = byPid.get(current.ppid)
    if (!ancestor) return false
    if (current.createdMs !== null && ancestor.createdMs !== null && ancestor.createdMs > current.createdMs) return false
    pid = current.ppid
  }
  throw new Error('原生进程归属链超过检查上限。')
}

export async function readWindowsProcessSnapshot(pythonPath?: string, environment?: Record<string, string>): Promise<WindowsProcessSnapshotEntry[]> {
  const executable = pythonPath || 'python'
  let stdout: string
  try {
    ({ stdout } = await execute(
      executable,
      ['-I', '-B', '-c', WINDOWS_PROCESS_SNAPSHOT_PYTHON],
      {
        env: environment ? { ...process.env, ...environment } : process.env,
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
      },
    ))
  } catch {
    throw new Error('原生进程归属正在变化，无法确认终端身份。')
  }
  let parsed: unknown
  try { parsed = JSON.parse(stdout.trim()) } catch { throw new Error('原生进程归属响应无效。') }
  if (Array.isArray(parsed)) return parsed as WindowsProcessSnapshotEntry[]
  if (parsed && typeof parsed === 'object') return [parsed as WindowsProcessSnapshotEntry]
  throw new Error('原生进程归属响应无效。')
}

async function descendsFrom(owner: number, parent: number, sharedSnapshot?: WindowsProcessSnapshotEntry[], installation?: ChrysInstallation): Promise<boolean> {
  if (!Number.isSafeInteger(owner) || owner <= 0 || !Number.isSafeInteger(parent) || parent <= 0) throw new Error('Invalid terminal process identity')
  if (process.platform === 'win32') {
    const python = installation?.paths.python?.confidence === 'verified' ? installation.paths.python.path : undefined
    return windowsProcessDescendsFrom(owner, parent, sharedSnapshot ?? await readWindowsProcessSnapshot(python, installation?.environment))
  }
  if (!['darwin', 'linux'].includes(process.platform)) throw new Error('当前系统尚未验证终端进程与原生会话的归属关系。')
  let pid = owner
  for (let depth = 0; depth < 32; depth++) {
    if (pid === parent) return true
    if (pid <= 1) return false
    let stdout: string
    try { ({ stdout } = await execute('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { timeout: 5000, maxBuffer: 1024 })) }
    catch { throw new Error('原生进程归属正在变化，无法确认终端身份。') }
    const value = stdout.trim()
    if (!/^\d+$/.test(value)) throw new Error('原生进程归属响应无效。')
    pid = Number(value)
  }
  throw new Error('原生进程归属链超过检查上限。')
}
async function matchesTerminalOwner(owner: ActiveChrysOwner, receipt: Record<string, unknown> | undefined, sharedSnapshot?: WindowsProcessSnapshotEntry[], installation?: ChrysInstallation) {
  if (!receipt || receipt.state !== 'started' || !Number.isSafeInteger(receipt.pid) || (receipt.pid as number) <= 0 || !alive(receipt.pid as number)) return false
  if (owner.pid === receipt.pid) return true
  const snapshot = sharedSnapshot ?? owner.windowsSnapshot
  if (process.platform === 'win32' && !snapshot && owner.windowsSnapshotError) {
    throw new Error('原生进程归属正在变化，无法确认终端身份。')
  }
  return descendsFrom(owner.pid, receipt.pid as number, snapshot, installation)
}

export async function confirmedChrysTerminal(dataDir: string, installation: ChrysInstallation, sessionId: string, knownOwner?: ActiveChrysOwner, sharedSnapshot?: WindowsProcessSnapshotEntry[]): Promise<boolean> {
  const root = installation.paths.sessionRoot
  if (!root?.path || root.confidence !== 'verified') throw new Error('无法核验原 iCode 会话的运行目录')
  const owner = knownOwner ?? await activeChrysSession(installation, sessionId, undefined, { includeWindowsSnapshot: process.platform === 'win32' && !sharedSnapshot })
  if (!owner) return false
  const directory = join(dataDir, 'session-terminals'), file = join(directory, createHash('sha256').update(JSON.stringify([root.path, sessionId])).digest('hex') + '.json')
  const previous = await readJson(file)
  if (!previous || previous.receiptPath !== file + '.process') return false
  return matchesTerminalOwner(owner, await readJson(previous.receiptPath as string), sharedSnapshot ?? owner.windowsSnapshot, installation)
}

async function focusTerminalProcess(pid: number, installation: ChrysInstallation): Promise<'focused' | 'manual'> {
  if (process.platform === 'darwin') return focusMacTerminalProcess(pid)
  if (process.platform === 'win32') {
    const python = installation.paths.python
    if (!python?.path || python.confidence !== 'verified') throw new Error('无法核验原终端的 Python 运行环境。')
    return focusWindowsTerminalProcess(pid, python.path, installation.environment)
  }
  return 'manual'
}

export async function alreadyOpenChrysTerminal(dataDir: string, installation: ChrysInstallation, native: { sessionId: string; cwd: string }, returnToTerminal = false) {
  await verifyPersistedSession(installation, native)
  const active = await activeChrysSession(installation, native.sessionId, undefined, { includeWindowsSnapshot: process.platform === 'win32' })
  if (!active) return undefined
  if (!await confirmedChrysTerminal(dataDir, installation, native.sessionId, active, active.windowsSnapshot)) throw new Error('原会话被其他进程占用，无法确认可继续的终端；没有重复启动或发送准备消息。')
  let focus: 'focused' | 'manual' = 'manual'
  if (returnToTerminal && (process.platform === 'darwin' || process.platform === 'win32')) {
    const current = await activeChrysSession(installation, native.sessionId)
    if (current?.pid !== active.pid) throw new Error('原会话占用已变化，请重新选择会话。')
    focus = await focusTerminalProcess(active.pid, installation)
  }
  return { status: 'already-open' as const, sessionId: native.sessionId, cwd: native.cwd, focus, message: openTerminalMessage(focus) }
}

export async function resumeChrysTerminal(dataDir: string, installation: ChrysInstallation, native: { sessionId: string; cwd: string }, invocation?: Record<string, string>, configuration?: { role: string; model: string }, terminal?: { start?: typeof startLocalTerminal; timeoutMs?: number; validate?: () => Promise<void>; runtimeEnv?: Record<string, string>; networkEnvironment?: { set: Record<string, string>; unset: string[] }; recentRelease?: SessionLockStamp; skipPersistedCheck?: boolean }) {
  const root = installation.paths.sessionRoot
  if (!root?.path || root.confidence !== 'verified') throw new Error('无法核验原 iCode 会话的运行目录')
  if (invocation) checkedSessionInvocation(invocation)
  if (configuration && [configuration.role, configuration.model].some(value => typeof value !== 'string' || !value || value.length > 256 || value.includes('\0'))) throw new Error('Invalid exact session configuration')
  const [restoreMode] = await Promise.all([
    chrysSessionRestoreMode(installation),
    terminal?.skipPersistedCheck ? Promise.resolve() : verifyPersistedSession(installation, native),
  ])
  const fullActive = () => activeChrysSession(installation, native.sessionId, undefined, { includeWindowsSnapshot: process.platform === 'win32' })
  const result = await ensureSessionTerminal(join(dataDir, 'session-terminals'), JSON.stringify([root.path, native.sessionId]), {
    active: fullActive,
    ...(terminal?.recentRelease ? {
      preStartActive: async () => {
        const currentStamp = await captureSessionLockStamp(installation, native.sessionId)
        if (currentStamp.ownerAbsent && currentStamp.lockStat === terminal.recentRelease!.lockStat) {
          return undefined
        }
        return fullActive()
      },
    } : {}),
    pollActive: () => activeChrysSession(installation, native.sessionId, undefined, { skipLockProbeIfMissingOwner: true, includeWindowsSnapshot: process.platform === 'win32' }),
    matchesLaunch: (owner, receipt) => matchesTerminalOwner(owner, receipt, owner.windowsSnapshot, installation),
    ...((process.platform === 'darwin' || process.platform === 'win32') && !invocation ? { focus: async (owner: { pid: number }) => {
      const current = await fullActive()
      if (current?.pid !== owner.pid) throw new Error('原会话占用已变化，请重新选择会话。')
      return focusTerminalProcess(owner.pid, installation)
    } } : {}),
    ...(terminal?.timeoutMs === undefined ? {} : { timeoutMs: terminal.timeoutMs }),
    validate: async () => {
      if (terminal?.validate) { await terminal.validate(); return }
      if (restoreMode === 'strict') return
      if (process.platform === 'win32' && usesWorkdirSettingsApi(installation.version)) {
        return verifySavedSessionWorkspace(installation, native)
      }
      const conn = new ChrysNativeSessions({ entry: installation.entry, ...(configuration ? { acpArgs: ['--agent', configuration.role] } : {}), version: installation.version!, environment: installation.environment!, processCwd: native.cwd, historyView: 'not-read', savedSession: session => savedSessionSelectors(installation, session) })
      try { await conn.call({ action: 'native.resume', sessionId: native.sessionId, cwd: native.cwd, ...(configuration ? { parameters: configuration } : {}) }) }
      finally { await conn.dispose() }
    },
    start: async receiptPath => {
      const [fixed, network] = await Promise.all([
        invocation ? bindSessionInvocation(dataDir, installation, native, invocation) : readSessionInvocation(dataDir, installation, native),
        terminal?.networkEnvironment ? Promise.resolve(terminal.networkEnvironment) : refreshWindowsNetworkEnvironment(),
      ])
      const started = await (terminal?.start ?? startLocalTerminal)({
        command: installation.entry,
        args: ['-C', native.cwd, '--session', native.sessionId, ...(restoreMode === 'strict' ? ['--strict-session'] : []), ...(configuration ? ['--agent', configuration.role, '--model', configuration.model] : [])],
        environment: { ...network.set, ...installation.environment, ...terminal?.runtimeEnv, ICODE_TEAMS_CLI: '', ICODE_TEAMS_WORK_CONTEXT: '', ICODE_TEAMS_CONTEXT_PACKAGE: '', ICODE_TEAMS_INVOCATION_CONTEXT: '', ...fixed },
        ...(network.unset.length ? { unsetEnvironment: network.unset } : {}),
      }, { dataDir, cwd: native.cwd, receiptPath })
      if ('instructions' in started) throw new Error(started.message)
    },
  })
  return { ...result, restoreMode }
}
