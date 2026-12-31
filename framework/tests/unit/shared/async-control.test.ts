// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import {
  acquireProcessLock,
  createKeyedMutex,
  createLatestGuard,
  createSingleFlight,
  normalizeLockKey,
  tryAcquireProcessLock,
  tryWithProcessLock,
  withProcessLock,
} from '../../../shared/async-control/async-control.js'

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

caseTest('createSingleFlight coalesces concurrent calls synchronously and allows a fresh run after settlement', {
  category: 'unit',
  reason: 'Deterministic deferred-Promise gate proves single-flight deduplication, synchronous slot claim, and post-completion release without timer races.',
}, async () => {
  const gates: Array<Deferred<string>> = []
  let invocations = 0
  let runningDuringSyncEntry = false

  const flight = createSingleFlight(async (label: string) => {
    invocations += 1
    runningDuringSyncEntry = flight.isRunning()
    const gate = createDeferred<string>()
    gates.push(gate)
    return `${label}:${await gate.promise}`
  })

  assert.equal(flight.isRunning(), false)

  const first = flight.run('round-1')
  assert.equal(runningDuringSyncEntry, true, 'isRunning must already be true synchronously inside fn before its first await')
  assert.equal(flight.isRunning(), true)

  const second = flight.run('ignored-2')
  const third = flight.run('ignored-3')
  assert.equal(invocations, 1, 'concurrent callers must not invoke fn more than once')
  assert.equal(first, second, 'second concurrent caller must receive the exact in-flight Promise')
  assert.equal(second, third, 'third concurrent caller must receive the exact in-flight Promise')

  gates[0]!.resolve('ok-1')
  const [r1, r2, r3] = await Promise.all([first, second, third])
  assert.deepEqual([r1, r2, r3], ['round-1:ok-1', 'round-1:ok-1', 'round-1:ok-1'])
  assert.equal(flight.isRunning(), false, 'slot must be released before callers resume')

  const nextRound = flight.run('round-2')
  assert.equal(invocations, 2, 'a call after settlement must start a fresh invocation')
  assert.equal(flight.isRunning(), true)
  gates[1]!.resolve('ok-2')
  assert.equal(await nextRound, 'round-2:ok-2')
  assert.equal(flight.isRunning(), false)
})

caseTest('createSingleFlight propagates errors to all concurrent waiters and releases the slot on rejection', {
  category: 'unit',
  reason: 'Verifies zero error swallowing, identical rejection delivery across coalesced waiters, and slot recovery after both async and sync failures.',
}, async () => {
  let invocations = 0
  let currentGate = createDeferred<string>()

  const flight = createSingleFlight(async () => {
    invocations += 1
    return currentGate.promise
  })

  const first = flight.run()
  const second = flight.run()
  const third = flight.run()
  assert.equal(invocations, 1)
  assert.equal(flight.isRunning(), true)

  const failure = new Error('upstream probe failed')
  currentGate.reject(failure)

  const outcomes = await Promise.allSettled([first, second, third])
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.reason, failure, 'every concurrent waiter must observe the exact same error instance')
  }
  assert.equal(flight.isRunning(), false, 'rejected flight must release the slot')

  currentGate = createDeferred<string>()
  const recovery = flight.run()
  assert.equal(invocations, 2, 'slot must accept a fresh invocation after rejection')
  currentGate.resolve('recovered')
  assert.equal(await recovery, 'recovered')
  assert.equal(flight.isRunning(), false)

  let syncCalls = 0
  const syncThrowFlight = createSingleFlight<string>(() => {
    syncCalls += 1
    if (syncCalls === 1) throw new Error('sync boom')
    return Promise.resolve('after-sync-boom')
  })
  await assert.rejects(syncThrowFlight.run(), /sync boom/)
  assert.equal(syncThrowFlight.isRunning(), false)
  assert.equal(await syncThrowFlight.run(), 'after-sync-boom')
})

caseTest('createLatestGuard ignores stale out-of-order completions when a newer request finishes first', {
  category: 'unit',
  reason: 'Deterministic out-of-order deferred gates prove request B supersedes request A so late completions cannot overwrite newer state.',
}, async () => {
  const guard = createLatestGuard()
  const gateA = createDeferred<string>()
  const gateB = createDeferred<string>()
  let committed = 'initial'
  const ignored: string[] = []

  const runRequest = async (gate: Deferred<string>, label: string) => {
    const token = guard.next()
    const value = await gate.promise
    if (guard.isCurrent(token)) committed = value
    else ignored.push(label)
    return token
  }

  const reqA = runRequest(gateA, 'A')
  assert.equal(guard.isCurrent(1), true)

  const reqB = runRequest(gateB, 'B')
  assert.equal(guard.isCurrent(1), false, 'token A must become stale immediately once token B is issued')
  assert.equal(guard.isCurrent(2), true)

  gateB.resolve('value-B')
  assert.equal(await reqB, 2)
  assert.equal(committed, 'value-B')

  gateA.resolve('value-A')
  assert.equal(await reqA, 1)
  assert.equal(guard.isCurrent(1), false)
  assert.equal(guard.isCurrent(2), true)
  assert.equal(committed, 'value-B', 'stale completion must not overwrite newer state')
  assert.deepEqual(ignored, ['A'])
})

caseTest('createLatestGuard invalidate immediately expires the active token without reusing old generations', {
  category: 'unit',
  reason: 'Verifies initial inactive state, immediate invalidation on cancel/unmount, and strictly monotonic tokens across invalidation cycles.',
}, () => {
  const guard = createLatestGuard()
  assert.equal(guard.isCurrent(0), false, 'unissued token 0 must never be current')
  assert.equal(guard.isCurrent(1), false)

  const first = guard.next()
  assert.equal(first, 1)
  assert.equal(guard.isCurrent(first), true)

  guard.invalidate()
  assert.equal(guard.isCurrent(first), false, 'invalidate must immediately expire the active token')

  guard.invalidate()
  assert.equal(guard.isCurrent(first), false)

  const second = guard.next()
  assert.equal(second, 2, 'tokens after invalidate must continue monotonically without colliding with prior tokens')
  assert.equal(guard.isCurrent(first), false)
  assert.equal(guard.isCurrent(second), true)
})

caseTest('normalizeLockKey canonicalizes Windows drive casing, separators, and trailing slashes', {
  category: 'unit',
  reason: 'Guarantees identical in-process lock keys across mixed slash styles, drive letter case, and redundant separators without Node path imports.',
}, () => {
  assert.equal(normalizeLockKey('C:\\Users\\Demo\\AppData\\Local\\teams\\queue.lock'), 'c:/Users/Demo/AppData/Local/teams/queue.lock')
  assert.equal(normalizeLockKey('c:/Users/Demo//AppData/Local/teams/queue.lock/'), 'c:/Users/Demo/AppData/Local/teams/queue.lock')
  assert.equal(normalizeLockKey('\\\\server\\share\\dir\\file.lock'), '//server/share/dir/file.lock')
  assert.equal(normalizeLockKey('C:\\'), 'c:/')
  assert.equal(normalizeLockKey('/'), '/')
})

caseTest('createKeyedMutex enforces FIFO acquire, non-blocking tryAcquire rejection, idempotent release, and exception recovery', {
  category: 'unit',
  reason: 'Deterministic deferred gates prove strict mutual exclusion, FIFO waiter ordering, non-blocking contention error format, and error-safe release.',
}, async () => {
  const mutex = createKeyedMutex()
  const order: string[] = []
  const hold1 = createDeferred<void>()
  const hold2 = createDeferred<void>()

  const release1 = await mutex.acquire('C:\\Work\\data\\state.lock')
  assert.equal(mutex.isLocked('c:/Work/data/state.lock'), true)
  assert.equal(mutex.isLocked('c:/Work/data/other.lock'), false)

  assert.throws(
    () => mutex.tryAcquire('c:/Work/data/state.lock'),
    /client operation lock failed/,
    'non-blocking tryAcquire must fail immediately with canonical error message when key is held',
  )

  const waiter2 = mutex.run('c:/Work/data//state.lock', async () => {
    order.push('w2-enter')
    await hold2.promise
    order.push('w2-exit')
    return 'w2'
  })
  const waiter3 = mutex.run('C:\\Work\\data\\state.lock', () => {
    order.push('w3-enter')
    return 'w3'
  })

  const otherResult = await mutex.tryRun('c:/Work/data/other.lock', () => 'other-ok')
  assert.equal(otherResult, 'other-ok')
  assert.equal(mutex.isLocked('c:/Work/data/other.lock'), false)

  hold1.resolve()
  await hold1.promise
  assert.deepEqual(order, [], 'waiters must not enter before release1')

  release1()
  release1()
  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(order, ['w2-enter'])
  assert.equal(mutex.isLocked('c:/Work/data/state.lock'), true)

  hold2.resolve()
  assert.equal(await waiter2, 'w2')
  assert.equal(await waiter3, 'w3')
  assert.deepEqual(order, ['w2-enter', 'w2-exit', 'w3-enter'])
  assert.equal(mutex.isLocked('c:/Work/data/state.lock'), false)

  await assert.rejects(
    mutex.run('c:/Work/data/state.lock', async () => {
      throw new Error('boom-inside-lock')
    }),
    /boom-inside-lock/,
  )
  assert.equal(mutex.isLocked('c:/Work/data/state.lock'), false)
  await assert.rejects(
    mutex.tryRun('c:/Work/data/state.lock', () => {
      throw new Error('sync-boom-inside-try-lock')
    }),
    /sync-boom-inside-try-lock/,
  )
  assert.equal(mutex.isLocked('c:/Work/data/state.lock'), false)
})

caseTest('process lock helpers coordinate across normalized path keys', {
  category: 'unit',
  reason: 'Verifies shared process-level mutex helpers share one normalized lock table across callers.',
}, async () => {
  const keyA = '/tmp/perf-wave2/shared-key-test.lock'
  const keyB = '/tmp/perf-wave2//shared-key-test.lock'
  const release = await acquireProcessLock(keyA)
  try {
    assert.throws(() => tryAcquireProcessLock(keyB), /client operation lock failed/)
    await assert.rejects(() => tryWithProcessLock(keyB, () => 'nope'), /client operation lock failed/)
  } finally {
    release()
  }
  const value = await withProcessLock(keyB, () => 'acquired')
  assert.equal(value, 'acquired')
})
