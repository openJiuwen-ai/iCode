// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import type { ExecutionFence, PluginExecution as ExecutionScope } from '../plugin-contracts/host-execution.js'

const cancelled = () => Object.assign(new Error('plugin execution ended'), { name: 'AbortError' })
const scope = new AsyncLocalStorage<ExecutionScope>()
export const currentPluginExecution = () => scope.getStore()
export const withinPluginExecution = <T>(execution: ExecutionScope, work: () => T): T => scope.run(execution, work)

export class PluginExecution implements ExecutionScope {
  private readonly controller = new AbortController()
  readonly signal = this.controller.signal
  private readonly timer: NodeJS.Timeout
  private readonly cleanups = new Map<object, () => Promise<void>>()
  private ended = false
  private finishing?: Promise<void>
  private readonly finished: Promise<void>
  private resolveFinished!: () => void
  private readonly parentAbort: () => void

  constructor(readonly deadline: number, readonly fence: ExecutionFence, private readonly parent: AbortSignal) {
    this.finished = new Promise<void>(resolve => { this.resolveFinished = resolve })
    this.parentAbort = () => this.abort(parent.reason)
    parent.addEventListener('abort', this.parentAbort, { once: true })
    this.timer = setTimeout(() => this.abort(Object.assign(new Error('background batch deadline exceeded'), { name: 'TimeoutError' })), Math.max(0, deadline - Date.now()))
    this.timer.unref()
    if (parent.aborted) this.parentAbort()
  }

  abort(reason: unknown = cancelled()) { if (!this.signal.aborted) this.controller.abort(reason) }
  assertActive(): void {
    if (Date.now() >= this.deadline) this.abort(Object.assign(new Error('background batch deadline exceeded'), { name: 'TimeoutError' }))
    this.signal.throwIfAborted()
    if (this.ended) throw cancelled()
  }
  remaining(): number { this.assertActive(); return Math.max(1, this.deadline - Date.now()) }
  onFinish(owner: object, cleanup: () => Promise<void>): void { this.assertActive(); this.cleanups.set(owner, cleanup) }

  wait<T>(work: Promise<T>): Promise<T> {
    const abort = () => rejectAbort(this.signal.reason)
    let rejectAbort: (reason: unknown) => void
    return new Promise<T>((resolve, reject) => {
      rejectAbort = reject
      work.then(resolve, reject)
      this.signal.addEventListener('abort', abort, { once: true })
      if (this.signal.aborted) abort()
    }).finally(() => this.signal.removeEventListener('abort', abort))
  }

  settled(): Promise<void> { return this.finished }
  finish(): Promise<void> {
    if (!this.finishing) {
      this.finishing = this.finishOnce()
      void this.finishing.then(this.resolveFinished, this.resolveFinished)
    }
    return this.finishing
  }
  private async finishOnce(): Promise<void> {
    this.ended = true
    clearTimeout(this.timer)
    this.parent.removeEventListener('abort', this.parentAbort)
    this.abort()
    const results = await Promise.allSettled([...this.cleanups.values()].map(cleanup => Promise.resolve().then(cleanup)))
    this.cleanups.clear()
    const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
    if (errors.length) throw new AggregateError(errors, 'background execution settlement failed')
  }
}
