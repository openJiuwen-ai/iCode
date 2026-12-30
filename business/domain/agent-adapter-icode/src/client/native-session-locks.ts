// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { lstat, readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { promisify } from 'node:util'

interface NativeSessionRuntime { environment: Record<string,string>; paths: { python?: { path?: string; confidence: string } } }
const execute = promisify(execFile)

export async function readSessionRecord(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const info = await lstat(file)
    if (!info.isFile() || info.size > 16 * 1024) throw new Error('iCode 启动状态文件无效')
    const value: unknown = JSON.parse(await readFile(file, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('iCode 启动状态文件无效')
    return value as Record<string, unknown>
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

export async function readSessionOwner(file: string, expectedId?: string) {
  const record = await readSessionRecord(file)
  if (!record) return
  const { session_id: id, pid, started_at: started } = record
  const startedAt = typeof started === 'string' ? Date.parse(started) : NaN
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id)
    || id.replaceAll('-', '').slice(0, 12) !== basename(file, '.active.json') || expectedId !== undefined && id !== expectedId
    || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAt))
    throw new Error('iCode 原会话占用记录无效，无法安全恢复')
  return { id, pid, startedAt }
}

export function processAlive(pid: number, signal: (target: number, sig: 0) => void = (target, sig) => { process.kill(target, sig) }): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { signal(pid, 0); return true }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

const probeLocksBatch = `import json,sys,os,stat
from pathlib import Path
from chrys.foundation.util.lock import FileLock
class ExistingLock(FileLock):
    def _open_lock_file(self):
        flags=os.O_RDWR | getattr(os,'O_NOFOLLOW',0) | getattr(os,'O_NONBLOCK',0)
        fd=os.open(self._path,flags)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError('not a regular lock')
            return os.fdopen(fd,'r+b')
        except BaseException:
            os.close(fd)
            raise
existing=sys.argv[1:2]==['--existing']
if existing and not hasattr(FileLock,'_open_lock_file'):
    raise RuntimeError('unsupported lock protocol')
out={}
for arg in sys.argv[2 if existing else 1:]:
    lock=(ExistingLock if existing else FileLock)(Path(arg),timeout=0.0)
    try:
        lock.acquire()
    except TimeoutError:
        out[arg]=True
    else:
        lock.release()
        out[arg]=False
print(json.dumps(out))`

export async function nativeLocksHeld(installation: NativeSessionRuntime, files: string[], existingOnly = false): Promise<Map<string, boolean>> {
  const unique = [...new Set(files)]
  if (!unique.length) return new Map()
  const python = installation.paths.python
  if (!python?.path || python.confidence !== 'verified') throw new Error('无法检查 iCode 会话占用：原实例的 Python 运行时尚未核验')
  try {
    const { stdout } = await execute(python.path, ['-I', '-B', '-c', probeLocksBatch, ...(existingOnly ? ['--existing'] : []), ...unique], { env: { ...process.env, ...installation.environment }, timeout: unique.length === 1 && !existingOnly ? 5000 : 10000, maxBuffer: 64 * 1024, windowsHide: true })
    const result = JSON.parse(stdout) as Record<string, unknown>
    const map = new Map<string, boolean>()
    for (const file of unique) {
      if (typeof result[file] !== 'boolean') throw new Error('Invalid lock result')
      map.set(file, result[file] as boolean)
    }
    return map
  } catch (error) {
    const failure = error as { code?: string | number; killed?: boolean }
    throw new Error(`无法检查 iCode 会话占用：${failure.killed ? '检查超时' : failure.code === 'ENOENT' ? '原实例的 Python 运行时不存在' : '原生会话锁检查失败，请检查 iCode 运行时版本和会话目录权限'}；未继续启动会话。`, { cause: error })
  }
}
