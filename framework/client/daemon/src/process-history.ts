// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const processHistoryPhases: ReadonlySet<string> = new Set([
  'started', 'exited', 'start-failed', 'restart.exhausted', 'liveness.failed', 'liveness.recovered',
  'liveness.recovery.started', 'liveness.recovery.failed', 'liveness.recovery.exhausted', 'recovery-failed',
])

export const processHistoryLimitBytes = 256 * 1_024
const restoreLimitBytes = 4 * 1_024 * 1_024

export interface ProcessHistoryRecord {
  at: string
  componentId: string
  phase: string
  pid?: number
  exitCode?: number
  signal?: string
  runnerPid?: number
  durationMs?: number
  eventLoopLagMs?: number
  error?: string
}

export interface ProcessHistoryState {
  retained: number
  invalid: number
  persistenceError?: string
}

export interface ProcessHistory {
  restore(): Promise<void>
  append(record: ProcessHistoryRecord): void
  recent(limit: number): ProcessHistoryRecord[]
  state(): ProcessHistoryState
  close(): Promise<void>
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function line(record: ProcessHistoryRecord): string {
  return JSON.stringify(record) + '\n'
}

function checkedRecord(value: unknown): ProcessHistoryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('process history entry is not an object')
  const item = value as Record<string, unknown>
  if (typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at))) throw new Error('process history entry has an invalid timestamp')
  if (typeof item.componentId !== 'string' || !/^[a-z0-9-]+$/.test(item.componentId)) throw new Error('process history entry has an invalid component id')
  if (typeof item.phase !== 'string' || !processHistoryPhases.has(item.phase)) throw new Error('process history entry has an invalid phase')
  if (item.exitCode !== undefined && (typeof item.exitCode !== 'number' || !Number.isFinite(item.exitCode))) throw new Error('process history entry has an invalid exit code')
  if (item.signal !== undefined && (typeof item.signal !== 'string' || !item.signal)) throw new Error('process history entry has an invalid signal')
  if (item.runnerPid !== undefined && (typeof item.runnerPid !== 'number' || !Number.isSafeInteger(item.runnerPid))) throw new Error('process history entry has an invalid runner pid')
  if (item.pid !== undefined && (typeof item.pid !== 'number' || !Number.isSafeInteger(item.pid) || item.pid < 0)) throw new Error('process history entry has an invalid pid')
  if (item.durationMs !== undefined && (typeof item.durationMs !== 'number' || !Number.isFinite(item.durationMs) || item.durationMs < 0)) throw new Error('process history entry has an invalid duration')
  if (item.eventLoopLagMs !== undefined && (typeof item.eventLoopLagMs !== 'number' || !Number.isFinite(item.eventLoopLagMs) || item.eventLoopLagMs < 0)) throw new Error('process history entry has an invalid event loop lag')
  if (item.error !== undefined && (typeof item.error !== 'string' || !item.error)) throw new Error('process history entry has an invalid error')
  return {
    at: item.at, componentId: item.componentId, phase: item.phase,
    ...(item.pid === undefined ? {} : { pid: item.pid }),
    ...(item.exitCode === undefined ? {} : { exitCode: item.exitCode }),
    ...(item.signal === undefined ? {} : { signal: item.signal }),
    ...(item.runnerPid === undefined ? {} : { runnerPid: item.runnerPid }),
    ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
    ...(item.eventLoopLagMs === undefined ? {} : { eventLoopLagMs: item.eventLoopLagMs }),
    ...(item.error === undefined ? {} : { error: item.error }),
  }
}

export function createProcessHistory(capabilities: {
  file?: string
  onPersistError?: (error: Error) => void
} = {}): ProcessHistory {
  const { file } = capabilities
  let records: ProcessHistoryRecord[] = []
  let retainedBytes = 0
  let writing: Promise<void> | undefined
  let dirty = false
  let tempCounter = 0
  let persistenceError: string | undefined
  let invalid = 0
  let reportedFailure = false

  const serialize = () => records.map(line).join('')
  const trim = () => {
    while (records.length && retainedBytes > processHistoryLimitBytes) {
      retainedBytes -= Buffer.byteLength(line(records.shift()!))
    }
  }

  const writeOnce = async () => {
    if (!file) return
    const temporary = `${file}.tmp-${process.pid}-${++tempCounter}`
    try {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(temporary, serialize(), { mode: 0o600 })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  const persist = (): Promise<void> => {
    if (!file) return Promise.resolve()
    dirty = true
    if (writing) return writing
    const loop = (async () => { while (dirty) { dirty = false; await writeOnce() } })()
    const current = loop.then(() => {
      persistenceError = undefined
      reportedFailure = false
    }, error => {
      const failure = error instanceof Error ? error : new Error(String(error))
      persistenceError = `process history could not be saved: ${failure.message}`
      if (!reportedFailure) {
        reportedFailure = true
        capabilities.onPersistError?.(failure)
      }
    })
    writing = current
    void current.finally(() => {
      if (writing !== current) return
      writing = undefined
      if (dirty) void persist()
    })
    return current
  }

  const quarantine = async () => {
    invalid++
    if (!file) return
    try {
      await rename(file, `${file}.corrupt-${Date.now()}`)
    } catch (error) {
      persistenceError = `corrupt process history could not be quarantined: ${message(error)}`
    }
  }

  const restore = async () => {
    if (!file) return
    let text: string
    try {
      if ((await stat(file)).size > restoreLimitBytes) {
        await quarantine()
        return
      }
      text = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      persistenceError = `process history could not be read: ${message(error)}`
      return
    }
    try {
      records = text.split('\n').filter(Boolean).map(item => checkedRecord(JSON.parse(item)))
      retainedBytes = records.reduce((total, record) => total + Buffer.byteLength(line(record)), 0)
    } catch {
      records = []
      retainedBytes = 0
      await quarantine()
      return
    }
    if (retainedBytes > processHistoryLimitBytes) {
      trim()
      await persist()
    }
  }

  return {
    restore,
    append(record) {
      records.push(record)
      retainedBytes += Buffer.byteLength(line(record))
      trim()
      void persist()
    },
    recent(limit) {
      return records.slice(-limit).reverse()
    },
    state() {
      return { retained: records.length, invalid, ...(persistenceError === undefined ? {} : { persistenceError }) }
    },
    async close() {
      while (writing) await writing
    },
  }
}
