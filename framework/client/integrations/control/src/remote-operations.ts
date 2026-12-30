// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from '../../../../shared/plugin-contracts/observation.js'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import type { Operation, OperationResult } from '../../../../../operations/applications/contracts/operations.js'

export interface CoreOperationOptions {
  nodeId: string
  dataDir: string
  observe?: ObserveService
  businessPaused?(): boolean
  executeOperation(operation: Operation): Promise<Record<string, string | number | boolean>>
  reportResult?(operationId: string, outcome: OperationResult, signal: AbortSignal): Promise<void>
}

export interface CoreOperationOutcome {
  id: string
  outcome: OperationResult
}

export async function createCoreOperationRunner(options: CoreOperationOptions) {
  const file = join(options.dataDir, 'core-operations.json')
  const outcomes = new Map<string, OperationResult>()
  let writes = Promise.resolve()
  const businessActivities = new Map<Promise<void>, { id: string; kind: 'remote-operation' | 'component-operation' | 'config'; owner: string; startedAt: string }>()
  const runBusiness = async <T>(activity: { id: string; kind: 'remote-operation' | 'component-operation' | 'config'; owner: string }, action: () => Promise<T>): Promise<T> => {
    let settled!: () => void
    const pending = new Promise<void>(resolve => { settled = resolve })
    businessActivities.set(pending, { ...activity, startedAt: new Date().toISOString() })
    try { return await action() } finally { businessActivities.delete(pending); settled() }
  }

  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as Array<[string, OperationResult]>
    if (!Array.isArray(saved) || saved.length > 1_000) throw new Error('invalid Core operation history')
    for (const entry of saved) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !entry[0] || entry[0].length > 128 || outcomes.has(entry[0])
        || !entry[1] || Array.isArray(entry[1]) || !['succeeded', 'failed', 'indeterminate'].includes(entry[1].status)
        || entry[1].status === 'indeterminate' && entry[1].result !== undefined
        || entry[1].error !== undefined && typeof entry[1].error !== 'string'
        || entry[1].result !== undefined && (!entry[1].result || typeof entry[1].result !== 'object' || Array.isArray(entry[1].result)
          || Object.values(entry[1].result).some(value => !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)))) throw new Error('invalid Core operation history')
      outcomes.set(entry[0], entry[1])
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const persist = () => {
    const previous = writes
    let release!: () => void
    writes = new Promise<void>(resolve => { release = resolve })
    return (async () => {
      await previous
      try {
      const snapshot = [...outcomes].slice(-1_000)
      await mkdir(dirname(file), { recursive: true })
      const temporary = `${file}.tmp-${process.pid}`
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 })
      await rename(temporary, file)
      const retained = new Set(snapshot.map(([id]) => id))
      for (const id of outcomes.keys()) if (!retained.has(id)) outcomes.delete(id)
      } finally { release() }
    })()
  }

  const runOperations = async (operations: Operation[], signal: AbortSignal): Promise<CoreOperationOutcome[]> => {
    const results: CoreOperationOutcome[] = []
    for (const operation of operations) {
      if (options.businessPaused?.()) return results
      const execute = async () => runBusiness({ id: operation.id, kind: 'remote-operation', owner: operation.kind }, async () => {
        if (operation.nodeId !== options.nodeId) throw new Error('operation targets another node')
        let outcome = outcomes.get(operation.id)
        if (!outcome) {
          outcome = { status: 'indeterminate', error: 'operation outcome is unknown after interruption; inspect actual state before issuing a new operation' }
          outcomes.set(operation.id, outcome)
          try { await persist() } catch (error) { outcomes.delete(operation.id); throw error }
          try {
            outcome = { status: 'succeeded', result: await options.executeOperation(operation) }
          } catch (error) {
            outcome = { status: 'failed', error: error instanceof Error ? error.message.slice(0, 4_096) : String(error).slice(0, 4_096) }
          }
          outcomes.set(operation.id, outcome)
        }
        await persist()
        if (options.reportResult) await options.reportResult(operation.id, outcome, signal)
        results.push({ id: operation.id, outcome })
      })
      if (options.observe) await options.observe.run('core.remote-operation', { componentId: 'client-core', 'operation.id': operation.id, kind: operation.kind }, async scope => {
        await execute()
        const outcome = outcomes.get(operation.id)!
        scope.event('core.remote-operation.result', { componentId: 'client-core', kind: operation.kind, status: outcome.status })
      })
      else await execute()
    }
    return results
  }

  const activities = () => [...businessActivities.values()].map(activity => ({ ...activity }))
  const drainBusiness = async (signal?: AbortSignal) => {
    const drain = async () => { while (businessActivities.size) await delay(25, undefined, { signal }) }
    if (options.observe) return options.observe.run('core.management.drain', { componentId: 'client-core' }, async operation => {
      const blockers = [...businessActivities.values()]
      if (blockers.length) operation.event('core.management.drain.waiting', { componentId: 'client-core', blockers: blockers.length,
        'blocker.ids': blockers.map(blocker => `${blocker.kind}:${blocker.id}`).join(','), 'blocker.oldest_started_at': blockers.map(blocker => blocker.startedAt).sort()[0] })
      try { await drain() }
      catch (error) {
        const remaining = [...businessActivities.values()]
        operation.event('core.management.drain.failed', { componentId: 'client-core', blockers: remaining.length,
          'blocker.ids': remaining.map(blocker => `${blocker.kind}:${blocker.id}`).join(',') })
        throw error
      }
      operation.event('core.management.drained', { componentId: 'client-core', blockers: 0 })
    })
    await drain()
  }
  return { runOperations, runBusiness, activities, drainBusiness, close: async () => { await writes } }
}
