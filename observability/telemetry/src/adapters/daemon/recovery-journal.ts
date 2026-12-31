// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { TelemetryRecord } from '../../../contracts/evidence.js'
import { checkedTelemetryRecord, safeText } from '../../telemetry-record.js'
import { rescueOtlpLogs } from './rescue-otlp.js'

export function createDaemonRecoveryJournal(capabilities: {
  options: { dataDir?: string; nodeId?: string; nodeCredential?: string; serverUrl?: string }
  closing(): boolean
  remote(): boolean
  retryPolicy?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number }
}) {
  const { options } = capabilities
  const maxAttempts = capabilities.retryPolicy?.maxAttempts ?? 4
  const baseDelayMs = capabilities.retryPolicy?.baseDelayMs ?? 500
  const maxDelayMs = capabilities.retryPolicy?.maxDelayMs ?? 4_000
  const isClosing = capabilities.closing, isRemote = capabilities.remote
  const recoveryFile = options.dataDir && join(options.dataDir, 'recovery-events.ndjson')
  let recoveryEvents: TelemetryRecord[] = []
  let recoveryWrites = Promise.resolve()
  let queuedSnapshot: Promise<void> | undefined
  let recoveryTimer: NodeJS.Timeout | undefined
  let recoveryAbort: AbortController | undefined
  let activeRecoveryFlush: Promise<void> | undefined
  let recoveryDeliveryError: string | undefined
  let recoveryDropped = 0
  const recoveryAttempts = new WeakMap<TelemetryRecord, number>()
  let recoveryExhausted = 0
  const recoveryStorage = { restoreFailures: 0, saveFailures: 0, pendingWrites: 0, shutdownIncomplete: false, persistenceError: undefined as string | undefined }
  const recoveryWriteAbort = new AbortController()
  const restore = async () => {
  if (recoveryFile) {
    try {
      if ((await stat(recoveryFile)).size > 2 * 1024 * 1024) throw new Error('optional rescue evidence exceeds 2 MiB')
      recoveryEvents = (await readFile(recoveryFile, { encoding: 'utf8', signal: AbortSignal.timeout(1000) })).split('\n').filter(Boolean).map(line => {
        const record = checkedTelemetryRecord(JSON.parse(line), options.nodeId)
        if (!/^(?:process|diagnostic)\./.test(record.name)) throw new Error('invalid Daemon recovery event')
        return record
      })
      if (recoveryEvents.length > 100) {
        recoveryDropped += recoveryEvents.length - 100
        recoveryEvents = recoveryEvents.slice(-100)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        recoveryEvents = []
        recoveryStorage.restoreFailures++
        recoveryStorage.persistenceError = 'optional rescue evidence could not be restored'
      }
    }
  }

  }

  const persistRecoveryEvents = () => {
    if (!recoveryFile) return Promise.resolve()
    if (queuedSnapshot) return queuedSnapshot
    recoveryStorage.pendingWrites++
    const previous = recoveryWrites
    let release!: () => void
    recoveryWrites = new Promise<void>(resolve => { release = resolve })
    queuedSnapshot = (async () => {
      await previous
      queuedSnapshot = undefined
      try {
        const snapshot = recoveryEvents.map(record => JSON.stringify(record)).join('\n') + (recoveryEvents.length ? '\n' : '')
        if (Buffer.byteLength(snapshot) > 2 * 1024 * 1024) throw new Error('optional rescue evidence exceeds 2 MiB')
        await mkdir(dirname(recoveryFile), { recursive: true })
        const temporary = `${recoveryFile}.tmp-${process.pid}`
        await writeFile(temporary, snapshot, { mode: 0o600, flush: true, signal: AbortSignal.any([recoveryWriteAbort.signal, AbortSignal.timeout(1000)]) })
        await rename(temporary, recoveryFile)
        recoveryStorage.persistenceError = undefined
      } catch (error) {
        recoveryStorage.saveFailures++
        recoveryStorage.persistenceError = 'optional rescue evidence could not be saved'
        throw error
      } finally { recoveryStorage.pendingWrites--; release() }
    })()
    return queuedSnapshot
  }

  const postRecoveryTelemetry = async (records: TelemetryRecord[], signal?: AbortSignal) => {
    if (!options.serverUrl || !options.nodeId || !options.nodeCredential) throw new Error('recovery telemetry destination is unavailable')
    const response = await fetch(`${options.serverUrl.replace(/\/$/, '')}/api/node/otlp/v1/logs`, {
      method: 'POST', headers: { authorization: `Bearer ${options.nodeCredential}`, 'content-type': 'application/json' },
      body: rescueOtlpLogs(records), redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1000)]) : AbortSignal.timeout(1000),
    })
    if (!response.ok) throw new Error(`recovery telemetry delivery failed (${response.status})`)
  }
  const scheduleRecoveryFlush = (delay: number) => {
    if (isClosing() || !isRemote() || !recoveryEvents.length) return
    if (recoveryTimer) clearTimeout(recoveryTimer)
    recoveryTimer = setTimeout(() => void flushRecoveryEvents(), delay)
  }
  const queueRecoveryEvent = async (record: TelemetryRecord) => {
    recoveryEvents.push(checkedTelemetryRecord(record, options.nodeId))
    if (recoveryEvents.length > 100) {
      recoveryEvents.shift()
      recoveryDropped++
    }
    await persistRecoveryEvents()
    scheduleRecoveryFlush(0)
  }
  const flushRecoveryEvents = async () => {
    if (activeRecoveryFlush || isClosing() || !isRemote() || !recoveryEvents.length) return activeRecoveryFlush
    recoveryAbort = new AbortController()
    const batch = recoveryEvents.slice(0, 100)
    for (const record of batch) recoveryAttempts.set(record, (recoveryAttempts.get(record) ?? 0) + 1)
    activeRecoveryFlush = (async () => {
      try {
        await postRecoveryTelemetry(batch, recoveryAbort!.signal)
        const delivered = new Set(batch)
        recoveryEvents = recoveryEvents.filter(record => !delivered.has(record))
        await persistRecoveryEvents()
        recoveryDeliveryError = undefined
      } catch (error) {
        if (!isClosing()) {
          recoveryDeliveryError = safeText(error instanceof Error ? error.message : String(error), 512)
          const exhausted = new Set(batch.filter(record => (recoveryAttempts.get(record) ?? 0) >= maxAttempts))
          const next = recoveryEvents.filter(record => !exhausted.has(record))
          const removed = recoveryEvents.length - next.length
          if (removed) {
            recoveryEvents = next
            recoveryDropped += removed
            recoveryExhausted += removed
            try { await persistRecoveryEvents() } catch {
              recoveryDeliveryError = 'rescue evidence retry limit reached; queue cleanup could not be persisted'
            }
          }
        }
      } finally {
        recoveryAbort = undefined
        activeRecoveryFlush = undefined
        const nextAttempt = recoveryEvents.length ? Math.max(...recoveryEvents.slice(0, 100).map(record => recoveryAttempts.get(record) ?? 1)) : 1
        const backoffMs = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, nextAttempt - 1))
        scheduleRecoveryFlush(recoveryDeliveryError ? backoffMs : 0)
      }
    })()
    return activeRecoveryFlush
  }

  const stopDelivery = () => {
    if (recoveryTimer) clearTimeout(recoveryTimer)
    recoveryAbort?.abort()
  }
  return {
    restore, queue: queueRecoveryEvent, flush: flushRecoveryEvents, stopDelivery,
    state: () => ({ ...recoveryStorage, pendingEvents: recoveryEvents.length, exhaustedEvents: recoveryExhausted, droppedEvents: recoveryDropped, ...(recoveryDeliveryError ? { deliveryError: recoveryDeliveryError } : {}) }),
    async close() {
      recoveryWriteAbort.abort()
      let recoveryCloseTimer: NodeJS.Timeout | undefined
      try {
        await Promise.race([Promise.all([recoveryWrites, activeRecoveryFlush]), new Promise<void>(resolve => {
          recoveryCloseTimer = setTimeout(() => { recoveryStorage.shutdownIncomplete = true; resolve() }, 1000)
        })])
      } finally { if (recoveryCloseTimer) clearTimeout(recoveryCloseTimer) }
    },
  }
}
