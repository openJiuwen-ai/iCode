// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Logger } from '@deepseek-ai/cordis'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { createHookRuntime } from '../../../foundation/hook-management/src/client/native/runtime.js'
import type { HookDeliveryRequest } from '../../../foundation/hook-management/src/contract.js'

const observe = {
  headers: () => ({}),
  runSync: (_name: string, _attributes: unknown, callback: (operation: { id: string; event(): void; result(): void }) => unknown) => callback({ id: 'operation', event() {}, result() {} }),
  run: async (_name: string, _attributes: unknown, callback: (operation: { id: string; event(): void; result(): void }) => unknown) => callback({ id: 'operation', event() {}, result() {} }),
  event() {},
} as unknown as ObserveService
const logger = { warn() {}, error() {}, info() {}, debug() {} } as unknown as Logger

interface Gate { resolve: () => void; reject: (error: unknown) => void }
function blockingDispatch() {
  const gates: Gate[] = []
  return {
    gates,
    dispatch: {
      call: (_target: string, _input: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
        gates.push({ resolve: () => resolve({}), reject })
        options?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      }),
    },
  }
}

const hex = (value: string) => value.padEnd(64, '0').slice(0, 64)
type Priority = 'urgent' | 'normal' | 'background'
const entry = (id: string, event: string, priority: Priority) => ({
  owner: 'data-platform', registrationId: id, nativeId: `teams.data-platform.${id}`,
  definition: { event, enabled: true }, fingerprint: hex(id), delivery: { action: 'data-platform.hook-event' }, priority,
})
const delivery = (id: string, event: string, deadlineMs?: number): HookDeliveryRequest =>
  ({ action: 'hooks.deliver', registrationId: `teams.data-platform.${id}`, event, ...(deadlineMs === undefined ? {} : { deadlineMs }) })

async function fixture(entries: ReturnType<typeof entry>[]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'teams-hook-runtime-queue-'))
  await mkdir(join(dataDir, 'hook-ownership'), { recursive: true })
  await writeFile(join(dataDir, 'hook-ownership', 'ledger.json'), JSON.stringify({
    version: 1, target: { tool: 'chrys', configRoot: '/fixture' }, source: '/fixture/hooks.yaml', entries,
  }))
  const { dispatch, gates } = blockingDispatch()
  const runtime = createHookRuntime(dataDir, dispatch, observe, logger)
  return { dataDir, runtime, gates }
}

async function until(predicate: () => boolean, message: string, ms = 5000) {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${message}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

caseTest('same-owner deliveries run concurrently and the overflow waits instead of being rejected', { category: 'unit', reason: 'A session end and the next session start overlap in one owner; the runtime admits four deliveries per owner, shows the fifth as queued, and starts it as soon as a slot frees.', timeout: 30000 }, async () => {
  const { dataDir, runtime, gates } = await fixture(['a', 'b', 'c', 'd', 'e'].map(id => entry(id, `event_${id}`, 'normal')))
  try {
    const running = ['a', 'b', 'c', 'd'].map(id => runtime.run(delivery(id, `event_${id}`)))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4, 'four concurrent deliveries')
    const fifth = runtime.run(delivery('e', 'event_e'))
    await until(() => runtime.list('data-platform').some(task => task.state === 'queued'), 'the fifth delivery to queue')
    assert.equal(runtime.list('data-platform').filter(task => task.state === 'running').length, 4)
    gates[0].resolve()
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4
      && !runtime.list('data-platform').some(task => task.state === 'queued')
      && gates.length === 5, 'the queued delivery to start')
    assert.equal(runtime.list('data-platform').filter(task => task.state === 'running').length, 4)
    for (const gate of gates.slice(1)) gate.resolve()
    assert.deepEqual((await Promise.all([...running, fifth])).map(outcome => outcome.status), ['delivered', 'delivered', 'delivered', 'delivered', 'delivered'])
  } finally { await runtime.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('queued deliveries are selected by declared priority and cancel keeps a queued one from ever dispatching', { category: 'unit', reason: 'session_start must take the next free slot ahead of a background session_end, and cancelling a queued delivery resolves it as cancelled without touching the dispatch channel.', timeout: 30000 }, async () => {
  const entries = ['a', 'b', 'c', 'd'].map(id => entry(id, `event_${id}`, 'normal'))
  entries.push(entry('bg', 'event_bg', 'background'), entry('urgent', 'event_urgent', 'urgent'), entry('cancelled', 'event_cancelled', 'urgent'))
  const { dataDir, runtime, gates } = await fixture(entries)
  try {
    for (const id of ['a', 'b', 'c', 'd']) void runtime.run(delivery(id, `event_${id}`))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4, 'four running deliveries')
    void runtime.run(delivery('bg', 'event_bg'))
    await until(() => runtime.list('data-platform').some(task => task.state === 'queued'), 'the background delivery to queue')
    void runtime.run(delivery('urgent', 'event_urgent'))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'queued').length === 2, 'the urgent delivery to queue')
    const cancelled = runtime.run(delivery('cancelled', 'event_cancelled'))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'queued').length === 3, 'the cancellable delivery to queue')
    const job = runtime.list('data-platform').find(task => task.registrationId === 'teams.data-platform.cancelled')!
    await runtime.cancel(job.id)
    assert.equal((await cancelled).status, 'rejected')
    assert.equal((await cancelled).error?.type, 'cancelled')
    gates[0].resolve()
    await until(() => runtime.list('data-platform').some(task => task.state === 'running' && task.registrationId === 'teams.data-platform.urgent'), 'the urgent delivery to start first')
    assert.equal(runtime.list('data-platform').some(task => task.state === 'running' && task.registrationId === 'teams.data-platform.bg'), false, 'the background delivery must not take the slot')
    assert.equal(gates.length, 5, 'the cancelled delivery never reached the dispatch channel')
  } finally { await runtime.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('a full queue and an expired wait budget refuse explicitly instead of accepting work that would be lost', { category: 'unit', reason: 'The trigger tool has no retry; the runtime must reject with execution-busy when the per-owner queue is full or the wait budget expires, rather than acknowledging a delivery it cannot run.', timeout: 30000 }, async () => {
  const entries = Array.from({ length: 21 }, (_value, index) => entry(`job${index}`, `event_${index}`, 'normal'))
  const { dataDir, runtime, gates } = await fixture(entries)
  try {
    for (let index = 0; index < 4; index += 1) void runtime.run(delivery(`job${index}`, `event_${index}`))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4, 'four running deliveries')
    for (let index = 4; index < 20; index += 1) void runtime.run(delivery(`job${index}`, `event_${index}`))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'queued').length === 16, 'a full queue')
    const full = await runtime.run(delivery('job20', 'event_20'))
    assert.equal(full.status, 'rejected')
    assert.equal(full.error?.type, 'execution-busy')
    assert.match(full.error?.message ?? '', /queue is full/)
    gates[0].resolve()
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4
      && runtime.list('data-platform').filter(task => task.state === 'queued').length === 15, 'the oldest queued delivery to start')
    const expired = await runtime.run(delivery('job20', 'event_20', 40))
    assert.equal(expired.status, 'rejected')
    assert.match(expired.error?.message ?? '', /waited 40 ms/)
    assert.equal(runtime.list('data-platform').some(task => task.registrationId === 'teams.data-platform.job20' && task.state === 'queued'), false)
    gates.forEach(gate => gate.resolve())
  } finally { await runtime.close(); await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('closing the runtime cancels work that never started and stops admitting new deliveries', { category: 'unit', reason: 'Core shutdown must not leave accepted deliveries in limbo: queued ones become cancelled without dispatching, running ones are aborted through their signal, and later calls are refused explicitly.', timeout: 30000 }, async () => {
  const { dataDir, runtime, gates } = await fixture(['a', 'b', 'c', 'd', 'e'].map(id => entry(id, `event_${id}`, 'normal')))
  try {
    for (const id of ['a', 'b', 'c', 'd']) void runtime.run(delivery(id, `event_${id}`))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4, 'four running deliveries')
    const queued = runtime.run(delivery('e', 'event_e'))
    await until(() => runtime.list('data-platform').some(task => task.state === 'queued'), 'the fifth delivery to queue')
    await runtime.close()
    assert.equal((await queued).error?.type, 'cancelled')
    assert.equal(runtime.list('data-platform').filter(task => task.state === 'running').length, 0)
    assert.equal(gates.length, 4, 'queued work is never dispatched during shutdown')
    assert.equal((await runtime.run(delivery('a', 'event_a'))).error?.type, 'execution-busy')
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

caseTest('a queued delivery starts inside its own request context, not the one that freed the slot', { category: 'unit', reason: 'The trigger tool waits on its own delivery while the host resolves it; a delivery woken by a sibling must not carry the sibling\'s request identity, because the owner validation and the dispatch resolve caller identity from the request scope.', timeout: 30000 }, async () => {
  const entries = ['a', 'b', 'c', 'd', 'e'].map(id => entry(id, `event_${id}`, 'normal'))
  const { dataDir, runtime, gates } = await fixture(entries)
  const scope = new AsyncLocalStorage<string>()
  const validateAs = (id: string) => async () => {
    const seen = scope.getStore()
    if (seen !== id) throw new Error(`plugin host call is unavailable (context ${String(seen)} for ${id})`)
  }
  try {
    for (const id of ['a', 'b', 'c', 'd']) void scope.run(id, () => runtime.run(delivery(id, `event_${id}`), validateAs(id)))
    await until(() => runtime.list('data-platform').filter(task => task.state === 'running').length === 4, 'four running deliveries')
    const queued = scope.run('e', () => runtime.run(delivery('e', 'event_e'), validateAs('e')))
    await until(() => runtime.list('data-platform').some(task => task.state === 'queued'), 'the fifth delivery to queue')
    gates[0].resolve()
    await until(() => runtime.list('data-platform').some(task => task.registrationId === 'teams.data-platform.e' && task.state === 'running')
      && gates.length === 5, 'the queued delivery to start')
    gates.slice(1).forEach(gate => gate.resolve())
    assert.equal((await queued).status, 'delivered', 'a woken delivery must not be rejected for carrying the sibling request context')
  } finally { await runtime.close(); await rm(dataDir, { recursive: true, force: true }) }
})
