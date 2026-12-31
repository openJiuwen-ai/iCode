// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'
import { acquireFileLock, fileLockHeld } from '../../../shared/file-lock/file-lock.js'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

export interface CoreInstance {
  schema: 1
  instanceId: string
  pid: number
  port: number
  dataDir: string
  version: string
}

export function checkedCoreInstance(value: unknown, dataDir: string): CoreInstance {
  const item = value as Partial<CoreInstance> | null
  if (!item || item.schema !== 1 || typeof item.instanceId !== 'string'
    || !/^[0-9a-f-]{36}$/.test(item.instanceId)
    || !Number.isSafeInteger(item.pid) || item.pid! < 1
    || !Number.isSafeInteger(item.port) || item.port! < 1 || item.port! > 65535
    || item.dataDir !== resolve(dataDir) || typeof item.version !== 'string' || !item.version) {
    throw new Error('invalid Core instance identity')
  }
  return item as CoreInstance
}

export function coreProcessExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return false
  }
  if (process.platform !== 'linux') return true
  let contents: string
  try { contents = readFileSync(`/proc/${pid}/stat`, 'utf8') }
  catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
  const boundary = contents.lastIndexOf(') ')
  const state = contents.slice(boundary + 2, boundary + 3)
  if (boundary < 0 || !/^[A-Za-z]$/.test(state) || contents[boundary + 3] !== ' ') throw new Error('invalid Linux process state')
  return state !== 'Z' && state !== 'X'
}

export async function coreInstanceAlive(dataDir: string, identity: Pick<CoreInstance, 'pid'>): Promise<boolean> {
  if (!coreProcessExists(identity.pid)) return false
  const lockFile = join(resolve(dataDir), 'core-instance.lock')
  try {
    const info = await lstat(lockFile)
    if (!info.isFile()) throw new Error('invalid Core instance lock')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
  return fileLockHeld(lockFile)
}

export async function readCoreInstance(dataDir: string, observe?: ObserveService): Promise<CoreInstance | undefined> {
  if (observe) return observe.run('core.identity.read', { componentId: 'client-core' }, async operation => {
    const identity = await readCoreInstance(dataDir)
    operation.event('core.identity.read.result', { componentId: 'client-core', found: identity !== undefined, version: identity?.version })
    return identity
  })
  let contents: string
  try {
    contents = await readFile(join(dataDir, 'core-instance.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
  return checkedCoreInstance(JSON.parse(contents), dataDir)
}

export async function registerCoreInstance(dataDir: string, port: number, version: string, observe?: ObserveService): Promise<{ identity: CoreInstance; release(): Promise<void> }> {
  if (observe) return observe.run('core.identity.publish', { componentId: 'client-core', version }, async operation => {
    const instance = await registerCoreInstance(dataDir, port, version)
    operation.event('core.identity.published', { componentId: 'client-core', version, pid: instance.identity.pid, port: instance.identity.port })
    return instance
  })
  const directory = resolve(dataDir)
  const file = join(directory, 'core-instance.json')
  const lockFile = join(directory, 'core-instance.lock')
  await mkdir(directory, { recursive: true })
  let hadLock = true
  try {
    const info = await lstat(lockFile)
    if (!info.isFile()) throw new Error('invalid Core instance lock')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') hadLock = false
    else throw error
  }
  const unlock = await acquireFileLock(lockFile)
  try {
    const previous = await readCoreInstance(directory)
    if (previous) {
      if (!hadLock && coreProcessExists(previous.pid)) throw new Error('a Core instance already owns this data directory')
      await unlink(file)
    }
    const identity = checkedCoreInstance({ schema: 1, instanceId: randomUUID(), pid: process.pid, port, dataDir: directory, version }, directory)
    const temporary = `${file}.${identity.instanceId}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(identity), { flag: 'wx', mode: 0o600 })
      await rename(temporary, file)
    } finally { await rm(temporary, { force: true }) }
    return {
      identity,
      async release() {
        try {
          const current = await readCoreInstance(directory)
          if (current?.instanceId !== identity.instanceId) throw new Error('Core instance ownership changed before shutdown')
          await unlink(file)
        } finally { await unlock() }
      },
    }
  } catch (error) {
    await unlock()
    throw error
  }
}

export async function verifyCoreInstance(identity: CoreInstance, credential: string, injectTraceHeaders: (headers: Record<string, string>) => void): Promise<void> {
  const headers: Record<string, string> = { authorization: `Bearer ${credential}` }
  injectTraceHeaders(headers)
  const response = await fetch(`http://127.0.0.1:${identity.port}/api/supervision`, {
    headers, signal: AbortSignal.timeout(2000), redirect: 'error',
  })
  if (!response.ok) throw new Error(`Core supervision request failed (${response.status})`)
  const actual = checkedCoreInstance(await response.json(), identity.dataDir)
  if (actual.instanceId !== identity.instanceId || actual.pid !== identity.pid || actual.port !== identity.port || actual.version !== identity.version) {
    throw new Error('running Core does not match its recorded identity')
  }
}
