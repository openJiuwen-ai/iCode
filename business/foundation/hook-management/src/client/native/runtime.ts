// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Logger } from '@deepseek-ai/cordis'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { ObserveService } from '@icode-teams/plugin-sdk/host'
import type { HookDeliveryOutcome, HookDeliveryRequest, HookExecutionPriority } from '../../contract.js'
import { findOwnedDeliveryEntry } from './owned-hooks.js'
import { deliverHook, type HookReceipt, type ValidateHookExecution } from './delivery.js'

type ExecutionState = 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled'
interface Execution {
  id: string; owner: string; featureId?: string; registrationId: string; event: string
  state: ExecutionState; requestedAt: string; queuedAt?: string; startedAt?: string; endedAt?: string
  receipt?: HookReceipt; result?: HookDeliveryOutcome; request: HookDeliveryRequest; validate?: ValidateHookExecution
  controller: AbortController; done: Promise<HookDeliveryOutcome>
  resolve: (outcome: HookDeliveryOutcome) => void; reject: (error: unknown) => void; settled: boolean
  resume: <T>(run: () => T) => T
}
interface Waiting { task: Execution; rank: number; enqueuedAt: number; timer: ReturnType<typeof setTimeout> }

const executionLimit = 8
const ownerLimit = 4
const queueLimit = 16
const queueWaitMs = 6_000
const agingStepMs = 2_000
const historyLimit = 128
const priorityRank: Record<HookExecutionPriority, number> = { urgent: 0, normal: 1, background: 2 }
const terminal = (state: ExecutionState): boolean => state !== 'queued' && state !== 'running'

export function createHookRuntime(dataDir: string, dispatch: ClientPluginConfig['dispatch'], observe: ObserveService, logger: Logger) {
  const tasks = new Map<string, Execution>()
  const waiting: Waiting[] = []
  let closing = false
  const list = (owner?: string) => [...tasks.values()].filter(task => !owner || task.owner === owner).map(task => ({
    id: task.id, owner: task.owner, ...(task.featureId === undefined ? {} : { featureId: task.featureId }),
    registrationId: task.registrationId, event: task.event, state: task.state,
    requestedAt: task.requestedAt, ...(task.queuedAt === undefined ? {} : { queuedAt: task.queuedAt }),
    startedAt: task.startedAt ?? task.requestedAt,
    ...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
    ...(owner === undefined || task.receipt === undefined ? {} : task.receipt),
    ...(task.result === undefined ? {} : { result: task.result }),
  }))

  const trim = () => {
    while (tasks.size > historyLimit) {
      const old = [...tasks.values()].find(item => terminal(item.state))
      if (!old) break
      tasks.delete(old.id)
    }
  }

  const create = (owner: string, featureId: string | undefined, request: HookDeliveryRequest): Execution => {
    let resolve!: (outcome: HookDeliveryOutcome) => void
    let reject!: (error: unknown) => void
    const done = new Promise<HookDeliveryOutcome>((accept, refuse) => { resolve = accept; reject = refuse })
    return {
      id: randomUUID(), owner, ...(featureId === undefined ? {} : { featureId }), registrationId: request.registrationId,
      event: request.event, state: 'queued', requestedAt: new Date().toISOString(), request,
      resume: AsyncLocalStorage.snapshot(),
      controller: new AbortController(), done, resolve, reject, settled: false,
    }
  }

  const finish = (task: Execution, outcome: HookDeliveryOutcome) => {
    if (task.settled) return
    task.settled = true
    task.result = outcome
    task.endedAt ??= new Date().toISOString()
    task.resolve(outcome)
    trim()
    pump()
  }

  const fail = (task: Execution, error: unknown) => {
    if (task.settled) return
    task.settled = true
    task.endedAt ??= new Date().toISOString()
    task.reject(error)
    trim()
    pump()
  }

  const start = (task: Execution) => {
    task.state = 'running'
    task.startedAt = new Date().toISOString()
    void task.resume(() => deliverHook(task.request, dataDir, dispatch, observe, logger, task.controller.signal, task.validate, task.id, receipt => { task.receipt = receipt })
      .then(result => {
        task.state = task.controller.signal.aborted ? 'cancelled' : result.status === 'timeout' ? 'timeout'
          : result.status === 'rejected' || (result.exitCode ?? 0) !== 0 ? 'failed' : 'completed'
        finish(task, result)
      })
      .catch(error => { task.state = 'failed'; fail(task, error) }))
  }

  const rank = (item: Waiting, now: number) => Math.max(0, item.rank - Math.floor((now - item.enqueuedAt) / agingStepMs))

  const pump = () => {
    if (closing) return
    for (;;) {
      const active = [...tasks.values()].filter(task => task.state === 'running')
      if (active.length >= executionLimit) return
      const perOwner = new Map<string, number>()
      for (const task of active) perOwner.set(task.owner, (perOwner.get(task.owner) ?? 0) + 1)
      const now = Date.now()
      const eligible = waiting.filter(item => (perOwner.get(item.task.owner) ?? 0) < ownerLimit)
      if (!eligible.length) return
      const next = eligible.reduce((best, item) => rank(item, now) < rank(best, now)
        || rank(item, now) === rank(best, now) && item.enqueuedAt < best.enqueuedAt ? item : best)
      waiting.splice(waiting.indexOf(next), 1)
      clearTimeout(next.timer)
      start(next.task)
    }
  }

  return {
    list,
    async run(request: HookDeliveryRequest, validate?: ValidateHookExecution): Promise<HookDeliveryOutcome> {
      let entry
      try { entry = await findOwnedDeliveryEntry(dataDir, request.registrationId) }
      catch { return deliverHook(request, dataDir, dispatch, observe, logger) }
      if (!entry) return deliverHook(request, dataDir, dispatch, observe, logger)
      const active = [...tasks.values()].filter(task => task.state === 'running')
      if (entry.handler !== undefined) {
        if (closing || active.length >= executionLimit || active.some(task => task.owner === entry.owner)) {
          return { status: 'rejected', error: { type: 'execution-busy', message: 'Hook execution capacity is exhausted' } }
        }
        const task = create(entry.owner, entry.featureId, request)
        task.validate = validate
        tasks.set(task.id, task)
        start(task)
        return task.done
      }
      if (closing) return { status: 'rejected', error: { type: 'execution-busy', message: 'Hook runtime is shutting down' } }
      const ownerActive = active.filter(task => task.owner === entry.owner).length
      if (active.length < executionLimit && ownerActive < ownerLimit) {
        const task = create(entry.owner, entry.featureId, request)
        task.validate = validate
        tasks.set(task.id, task)
        start(task)
        return task.done
      }
      if (waiting.filter(item => item.task.owner === entry.owner).length >= queueLimit) {
        logger.warn('hook-management.delivery.queue-full', { owner: entry.owner, registrationId: request.registrationId, event: request.event })
        return { status: 'rejected', error: { type: 'execution-busy', message: 'Hook delivery queue is full' } }
      }
      const task = create(entry.owner, entry.featureId, request)
      task.validate = validate
      task.queuedAt = new Date().toISOString()
      tasks.set(task.id, task)
      const budget = Math.min(request.deadlineMs ?? queueWaitMs, queueWaitMs)
      const timer = setTimeout(() => {
        const index = waiting.findIndex(item => item.task.id === task.id)
        if (index < 0) return
        waiting.splice(index, 1)
        logger.warn('hook-management.delivery.queue-timeout', { owner: task.owner, registrationId: task.registrationId, event: task.event, waitedMs: budget })
        task.state = 'failed'
        finish(task, { status: 'rejected', error: { type: 'execution-busy', message: `Hook delivery waited ${budget} ms without a free execution slot` } })
      }, budget)
      timer.unref()
      waiting.push({ task, rank: priorityRank[entry.priority ?? 'normal'], enqueuedAt: Date.now(), timer })
      pump()
      return task.done
    },
    async cancel(id: string, owner?: string) {
      const task = tasks.get(id)
      if (!task) throw Object.assign(new Error('Hook execution does not belong to the calling business'), { status: 404 })
      if (owner && task.owner !== owner) throw Object.assign(new Error('Hook execution does not belong to the calling business'), { status: 403 })
      if (task.state === 'queued') {
        const index = waiting.findIndex(item => item.task.id === id)
        if (index >= 0) { clearTimeout(waiting[index].timer); waiting.splice(index, 1) }
        task.state = 'cancelled'
        finish(task, { status: 'rejected', error: { type: 'cancelled', message: 'Hook execution cancelled' } })
      } else if (task.state === 'running') { task.controller.abort(); await task.done }
      return { execution: list(owner).find(item => item.id === id) }
    },
    async close() {
      closing = true
      for (const item of waiting.splice(0, waiting.length)) {
        clearTimeout(item.timer)
        item.task.state = 'cancelled'
        finish(item.task, { status: 'rejected', error: { type: 'cancelled', message: 'Hook execution cancelled' } })
      }
      const active = [...tasks.values()].filter(task => task.state === 'running')
      active.forEach(task => task.controller.abort())
      await Promise.all(active.map(task => task.done))
    },
  }
}
