// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, writeFile, readdir, stat, rm, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { TelemetryRecord } from '../contracts/evidence.js'

interface RetentionTask {
  requested: boolean
  accepting: boolean
  promise: Promise<void>
  successor?: Promise<void>
}

const retentionTasks = new Map<string, RetentionTask>()
const nativeJournalName = /^[a-f0-9]{32}\.ndjson$/
const managementJournalName = /^management-[a-f0-9-]{36}\.ndjson$/

interface JournalEntry { name: string; at: number }

async function readJournalTime(directory: string, name: string, entries: JournalEntry[], index: number) {
  try { entries[index] = { name, at: (await stat(join(directory, name))).mtimeMs } }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

async function pruneExpired(directory: string, expired: readonly { name: string }[], signal: AbortSignal) {
  const batchSize = 8
  for (let offset = 0; offset < expired.length; offset += batchSize) {
    signal.throwIfAborted()
    const batch = expired.slice(offset, offset + batchSize)
    const results = await Promise.allSettled(batch.map(entry => rm(join(directory, entry.name), { force: true })))
    const failed = results.find(result => result.status === 'rejected')
    if (failed) throw failed.reason
  }
}

function retainOperationJournals(directory: string, immutableTimes?: Map<string, JournalEntry>): Promise<void> {
  const active = retentionTasks.get(directory)
  if (active) {
    if (active.accepting) { active.requested = true; return active.promise }
    return active.successor ??= active.promise.then(
      () => retainOperationJournals(directory, immutableTimes),
      error => retainOperationJournals(directory, immutableTimes).then(() => { throw error }),
    )
  }
  const task: RetentionTask = { requested: false, accepting: true, promise: Promise.resolve() }
  const retain = async () => {
    const signal = AbortSignal.timeout(1_000)
    const native: string[] = [], management: string[] = []
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      if (nativeJournalName.test(entry.name)) native.push(entry.name)
      else if (managementJournalName.test(entry.name)) management.push(entry.name)
    }
    for (const group of [native, management]) {
      if (group.length <= 64) continue
      const cache = group === management ? immutableTimes : undefined
      const entries = new Array<JournalEntry>(group.length)
      const reads: Promise<void>[] = []
      for (let i = 0; i < group.length; i++) {
        const name = group[i]!
        const cached = cache?.get(name)
        if (cached) entries[i] = cached
        else reads.push(readJournalTime(directory, name, entries, i))
      }
      await Promise.all(reads)
      const ordered = entries.filter(entry => entry !== undefined)
      ordered.sort((left, right) => right.at - left.at)
      await pruneExpired(directory, ordered.slice(64), signal)
      if (cache) {
        cache.clear()
        for (const entry of ordered.slice(0, 64)) cache.set(entry.name, entry)
      }
    }
  }
  task.promise = (async () => {
    task.requested = false
    await retain()
    if (task.requested) { task.requested = false; task.accepting = false; await retain() }
  })().finally(() => { if (retentionTasks.get(directory) === task) retentionTasks.delete(directory) })
  retentionTasks.set(directory, task)
  return task.promise
}

export function createOperationJournalWriter(directory: string) {
  const immutableTimes = new Map<string, JournalEntry>()
  return () => newJournal(directory, { immutableTimes, maxPendingFiles: 8 })
}

export function operationJournal(directory: string) {
  return newJournal(directory)
}

function newJournal(directory: string, rotation?: { immutableTimes: Map<string, JournalEntry>; maxPendingFiles: number }) {
  const records: string[] = []
  const maxBytes = 256 * 1024
  let bytes = 0
  let pendingFiles = 0
  let pending = Promise.resolve()
  let incomplete = false
  const state = { dropped: 0, writeFailures: 0, persisted: false }
  let failure: { stage: string; code: string; elapsedMs: number } | undefined

  async function persist(content: string) {
    const signal = AbortSignal.timeout(1_000)
    const started = performance.now()
    let stage = 'mkdir'
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const target = join(directory, `management-${randomUUID()}.ndjson`)
      const temporary = `${target}.pending`
      try {
        stage = 'write'
        await writeFile(temporary, content, { flush: content.length > 0, flag: 'wx', mode: 0o600, signal })
        signal.throwIfAborted()
        stage = 'rename'
        await rename(temporary, target)
      } catch (error) {
        await rm(temporary, { force: true })
        throw error
      }
      state.persisted = !incomplete
      stage = 'retention'
      await retainOperationJournals(directory, rotation?.immutableTimes)
    } catch (error) {
      if (stage !== 'retention') { incomplete = true; state.persisted = false }
      state.writeFailures++
      const raw = (error as NodeJS.ErrnoException).code
      const code = signal.aborted ? 'TIMEOUT' : typeof raw === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(raw) ? raw : 'UNKNOWN'
      failure = { stage, code, elapsedMs: Math.round(performance.now() - started) }
      process.stderr.write('[trace] management journal unavailable; operation evidence is incomplete\n')
    }
  }

  function flush() {
    const content = records.join('')
    bytes = 0
    records.length = 0
    pendingFiles++
    pending = pending.then(() => persist(content)).finally(() => { pendingFiles-- })
  }

  return {
    record(record: TelemetryRecord) {
      const line = JSON.stringify(record) + '\n'
      const size = Buffer.byteLength(line)
      if (size > maxBytes) { state.dropped++; return }
      if (records.length >= 256 || bytes + size > maxBytes) {
        if (!rotation || pendingFiles >= rotation.maxPendingFiles) { state.dropped++; return }
        flush()
      }
      bytes += size
      records.push(line)
    },
    async close() {
      flush()
      await pending
      if (state.dropped) process.stderr.write(`[trace] management journal dropped ${state.dropped} records\n`)
      return { ...state, ...(failure ? { failure } : {}) }
    },
  }
}
