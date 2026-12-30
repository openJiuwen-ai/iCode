// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { open, readFile, rm, stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pluginStateError } from '@icode-teams/plugin-sdk/host'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'

const LOCK_FILE = 'ownership.lock'
const GUARD_FILE = 'ownership.guard'
const DEFAULT_HEARTBEAT_MS = 1_000
const DEFAULT_LEASE_MS = 8_000
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000
const RETRY_MS = 200
const UUID = /^[0-9a-f-]{36}$/

interface OwnershipRecord {
  token: string
  pid: number
  hostname: string
  componentId: string
  acquiredAt: string
}

export interface StateOwnership {
  attempt(): Promise<void>
  readonly ready: Promise<void>
  held(): boolean
  withOwnership<T>(operation: () => Promise<T>): Promise<T>
  release(): Promise<void>
  problem(): string | undefined
}

export interface StateOwnershipOptions {
  dataDir: string
  componentId: string
  heartbeatMs?: number
  leaseMs?: number
  acquireTimeoutMs?: number
  now?: () => Date
  onProblem?: (message: string, error: unknown) => void
}

function problemOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function checkedRecord(value: unknown): OwnershipRecord {
  const record = value as Partial<OwnershipRecord>
  if (!record || typeof record.token !== 'string' || !UUID.test(record.token)
    || typeof record.pid !== 'number' || !Number.isSafeInteger(record.pid) || record.pid <= 0
    || typeof record.hostname !== 'string' || !record.hostname
    || typeof record.componentId !== 'string' || !record.componentId
    || typeof record.acquiredAt !== 'string' || !Number.isFinite(Date.parse(record.acquiredAt))) {
    throw new Error('invalid workflow designer ownership record')
  }
  return record as OwnershipRecord
}

export function acquireStateOwnership(options: StateOwnershipOptions): StateOwnership {
  const { dataDir, componentId } = options
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS
  const acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS
  const now = options.now ?? (() => new Date())
  if (!(leaseMs > heartbeatMs)) throw new Error('ownership lease must be longer than its heartbeat')
  const lockPath = join(dataDir, LOCK_FILE)
  const guardPath = join(dataDir, GUARD_FILE)
  const token = randomUUID()
  const record: OwnershipRecord = { token, pid: process.pid, hostname: hostname(), componentId, acquiredAt: now().toISOString() }

  let held = false
  let failure: string | undefined
  let released = false
  let heartbeat: NodeJS.Timeout | undefined

  let tail: Promise<unknown> = Promise.resolve()
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = tail.then(operation, operation)
    tail = next.then(() => undefined, () => undefined)
    return next
  }
  const guarded = async <T>(operation: () => Promise<T>): Promise<T> => {
    const release = await acquireFileLock(guardPath)
    try { return await operation() } finally { await release() }
  }
  const leaseFresh = async (): Promise<boolean> => {
    try { return Date.now() - (await stat(lockPath)).mtimeMs < leaseMs } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
  }
  const writeRecord = async (): Promise<boolean> => {
    try {
      const handle = await open(lockPath, 'wx', 0o600)
      try { await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8') } finally { await handle.close() }
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return false
    }
  }
  const readExisting = async (): Promise<OwnershipRecord | undefined> => {
    let raw: string
    try { raw = await readFile(lockPath, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try { return checkedRecord(JSON.parse(raw)) } catch { throw pluginStateError('invalid workflow designer ownership record') }
  }
  const acquireOnce = async (): Promise<boolean> => {
    if (await writeRecord()) return true
    const existing = await readExisting()
    if (!existing) return await writeRecord()
    if (existing.componentId !== componentId) throw new Error(`ownership lock belongs to component ${existing.componentId}`)
    if (existing.hostname !== record.hostname) throw new Error(`ownership lock belongs to host ${existing.hostname}; shared data directories are not supported`)
    if (await leaseFresh()) return false
    return await guarded(async () => {
      const current = await readExisting()
      if (current && current.token !== existing.token) return false
      await rm(lockPath, { force: true })
      options.onProblem?.(`removed stale ownership lock left by pid ${existing.pid}`, new Error('stale ownership lock'))
      return await writeRecord()
    })
  }
  const renew = async (): Promise<void> => {
    let handle
    try { handle = await open(lockPath, 'r+') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('ownership lock is gone; another instance took over')
      throw error
    }
    try {
      const current = checkedRecord(JSON.parse(await handle.readFile('utf8')))
      if (current.token !== token) throw new Error(`ownership lock was taken over by pid ${current.pid}`)
      await handle.utimes(now(), now())
    } finally { await handle.close() }
  }
  const markHeld = (): void => {
    if (held) return
    held = true
    heartbeat = setInterval(() => {
      void serial(renew).catch(error => {
        failure ??= problemOf(error)
        options.onProblem?.('workflow designer ownership heartbeat failed', error)
      })
    }, heartbeatMs)
    heartbeat.unref()
  }

  let resolveReady!: () => void
  const ready = new Promise<void>(resolve => { resolveReady = resolve })

  let acquisition: Promise<void> | undefined
  const startAcquisition = (): void => {
    if (acquisition || held || released) return
    acquisition = (async () => {
      const deadline = Date.now() + acquireTimeoutMs
      try {
        for (;;) {
          if (released) { failure = 'ownership was released before it was acquired'; resolveReady(); return }
          if (await acquireOnce()) { markHeld(); resolveReady(); return }
          if (Date.now() >= deadline) {
            failure = `timed out after ${acquireTimeoutMs}ms acquiring the workflow designer ownership lease`
            options.onProblem?.('workflow designer ownership acquisition failed', new Error(failure))
            resolveReady()
            return
          }
          await delay(RETRY_MS)
        }
      } catch (error) {
        failure = problemOf(error)
        options.onProblem?.('workflow designer ownership acquisition failed', error)
        resolveReady()
      }
    })()
  }

  return {
    async attempt(): Promise<void> {
      if (held || released) return
      try {
        if (await acquireOnce()) { markHeld(); resolveReady() }
      } catch (error) {
        failure = problemOf(error)
        options.onProblem?.('workflow designer ownership acquisition failed', error)
        resolveReady()
        throw error
      }
    },
    get ready(): Promise<void> {
      if (!held && !released) startAcquisition()
      return ready
    },
    held: () => held,
    withOwnership<T>(operation: () => Promise<T>): Promise<T> {
      if (held && !failure) return operation()
      return (async () => {
        await this.ready
        if (failure) throw new Error(`workflow designer ownership unavailable: ${failure}`)
        return operation()
      })()
    },
    async release(): Promise<void> {
      released = true
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      await serial(async () => {
        let current: OwnershipRecord | undefined
        try { current = await readExisting() } catch { current = undefined }
        if (current?.token === token) await rm(lockPath, { force: true })
      })
    },
    problem: () => failure,
  }
}

export function heldStateOwnership(): StateOwnership {
  return {
    attempt: async () => {},
    ready: Promise.resolve(),
    held: () => true,
    withOwnership: operation => operation(),
    release: async () => {},
    problem: () => undefined,
  }
}
