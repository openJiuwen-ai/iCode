// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { setTimeout as delay } from 'node:timers/promises'
import type { TestContext } from 'node:test'

export function testGate<T = void>(t: Pick<TestContext, 'after' | 'signal'>, label: string, timeoutMs = 10_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error('testGate timeout must be a positive integer')
  type Outcome<V> = { value: V } | { error: unknown }
  let observedFailure = false, failure: unknown
  const unwrap = <V>(outcome: Outcome<V>): V => { if ('error' in outcome) { observedFailure = true; throw outcome.error }; return outcome.value }
  let arrive!: (outcome: Outcome<T>) => void, resume!: (outcome: Outcome<void>) => void
  let reached = false, settled = false, failed = false
  const entered = new Promise<Outcome<T>>(resolve => { arrive = resolve })
  const continuation = new Promise<Outcome<void>>(resolve => { resume = resolve })
  const fail = (error: unknown) => { if (!failed) failure = error; failed = true; settled = true; arrive({ error }); resume({ error }); clearTimeout(timer) }
  const abort = () => fail(t.signal.reason)
  const timer = setTimeout(() => fail(new Error(`${label}: ${reached ? 'not released' : 'not entered'} within ${timeoutMs}ms`)), timeoutMs).unref()
  t.signal.addEventListener('abort', abort, { once: true })
  if (t.signal.aborted) abort()
  t.after(() => {
    const incomplete = !failed && !(reached && settled)
    const unobserved = failed && !observedFailure
    const error = unobserved ? failure : new Error(`${label}: test finished before ${reached ? 'release' : 'arrival'}`)
    t.signal.removeEventListener('abort', abort); fail(error)
    if (incomplete || unobserved) throw error
  })
  return {
    get entered() { return entered.then(unwrap) },
    enter(value: T) {
      if (reached) throw new Error(`${label}: boundary entered more than once`)
      reached = true
      arrive({ value })
      if (settled) clearTimeout(timer)
      return continuation.then(unwrap)
    },
    release() { settled = true; resume({ value: undefined }); if (reached) clearTimeout(timer) },
    fail,
  }
}

export function holdTimeout(t: Pick<TestContext, 'after' | 'mock'>, milliseconds: number) {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout
  const pending = new Map<ReturnType<typeof setTimeout>, () => void>()
  let scheduled = 0
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (ms !== milliseconds) return set(callback, ms, ...args)
    const timer = set(() => {}, 2_147_483_647).unref()
    scheduled++
    pending.set(timer, () => { pending.delete(timer); clear(timer); callback(...args) })
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', (timer: ReturnType<typeof setTimeout>) => {
    pending.delete(timer)
    clear(timer)
  })
  t.after(() => { for (const timer of pending.keys()) clear(timer) })
  const fireNext = async () => {
    const fire = await waitFor(() => pending.values().next().value, Boolean, 'timer armed')
    fire!()
  }
  return Object.assign(fireNext, {
    armed: () => waitFor(() => pending.size, count => count > 0, 'timer armed'),
    pending: () => pending.size,
    scheduled: () => scheduled,
    releaseAll: () => { for (const fire of [...pending.values()]) fire() },
  })
}

export async function waitFor<T>(read: () => T | Promise<T>, ready: (value: T) => boolean, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let value: T
  do {
    value = await read()
    if (ready(value)) return value
    await delay(20)
  } while (Date.now() < deadline)
  throw new Error(`${label}: condition not reached; last value=${JSON.stringify(value)}`)
}
