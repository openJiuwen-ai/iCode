// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ObserveService } from './observation.js'
import type { PluginExtensionRegistry } from './extensions.js'

export interface PluginLogger {
  debug?(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export interface PluginLoggerService extends PluginLogger {
  (name?: string): PluginLogger
}

export type PluginDisposer = () => void | Promise<void>

type PluginDisposableEntry = PluginDisposer | void | null | undefined

export type PluginEffectResult =
  | PluginDisposableEntry
  | Iterable<PluginDisposableEntry>
  | Promise<PluginDisposableEntry | Iterable<PluginDisposableEntry>>
  | AsyncIterable<PluginDisposableEntry>

export type PluginEffectBody = () => PluginEffectResult

export type PluginEffectHandle = (() => Promise<void>) & PromiseLike<() => Promise<void>>

export interface EffectDisposalRecord {
  readonly label: string
  readonly durationMs: number
  readonly error?: unknown
}

export interface ActiveEffectDisposal {
  readonly label: string
  readonly startedAt: number
}

export interface DisposalReport {
  readonly disposed: boolean
  readonly totalDurationMs: number
  readonly completed: readonly EffectDisposalRecord[]
  readonly active?: ActiveEffectDisposal
}

const isObjectLike = (value: unknown): value is object =>
  value !== null && (typeof value === 'object' || typeof value === 'function')

const isPromiseLike = (value: unknown): value is PromiseLike<unknown> =>
  isObjectLike(value) && typeof (value as { then?: unknown }).then === 'function'

const isSyncIterable = (value: unknown): value is Iterable<unknown> =>
  isObjectLike(value) && typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function'

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  isObjectLike(value) && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'

const toError = (reason: unknown): Error =>
  reason instanceof Error ? reason : new Error(typeof reason === 'string' ? reason : String(reason))

interface ScopeEntry {
  readonly id: number
  readonly label: string
  dispose: () => Promise<void>
}

export function combineErrors(errors: readonly unknown[], message: string): Error {
  const normalized = errors.map(toError)
  if (normalized.length === 1) return normalized[0]!
  const firstCode = (normalized[0] as { code?: unknown } | undefined)?.code
  const aggregate: Error & { code?: unknown } = new AggregateError(
    normalized,
    `${message}: ${normalized.map(error => error.message).join('; ')}`,
  )
  if (firstCode !== undefined) aggregate.code = firstCode
  return aggregate
}

export async function runCleanupSteps(
  steps: readonly (() => unknown)[],
  message = 'cleanup failed',
): Promise<void> {
  const errors: Error[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (reason) {
      errors.push(toError(reason))
    }
  }
  if (errors.length > 0) throw combineErrors(errors, message)
}

export async function rollbackWithCleanup(
  primaryError: unknown,
  steps: readonly (() => unknown)[],
  message = 'operation and cleanup failed',
): Promise<never> {
  const errors: Error[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (reason) {
      errors.push(toError(reason))
    }
  }
  if (errors.length > 0) throw combineErrors([primaryError, ...errors], message)
  throw primaryError
}

async function runDisposersLifo(disposers: PluginDisposer[]): Promise<void> {
  await runCleanupSteps(disposers.splice(0).reverse(), 'plugin cleanup failed')
}

export interface DisposableScopeOptions {
  onDisposeEffectStart?: (label: string) => void
  onAsyncError?: (error: unknown, label: string) => void
}

export class DisposableScope {
  private state: 'active' | 'disposing' | 'disposed' = 'active'
  private sequence = 0
  private entries: ScopeEntry[] = []
  private disposalPromise: Promise<void> | undefined
  private completedRecords: EffectDisposalRecord[] = []
  private activeRecord: ActiveEffectDisposal | undefined
  private totalDurationMs = 0
  private readonly onDisposeEffectStart: ((label: string) => void) | undefined
  private readonly onAsyncError: ((error: unknown, label: string) => void) | undefined

  constructor(options: DisposableScopeOptions = {}) {
    this.onDisposeEffectStart = options.onDisposeEffectStart
    this.onAsyncError = options.onAsyncError
  }

  get disposed(): boolean {
    return this.state === 'disposed'
  }

  effect(execute: PluginEffectBody, label?: string): PluginEffectHandle {
    if (this.state !== 'active') {
      throw new Error('cannot register effect on inactive plugin scope')
    }
    const id = ++this.sequence
    const entryLabel = label || execute.name || `effect#${id}`
    const disposers: PluginDisposer[] = []
    let disposed = false
    let awaited = false
    let setupTask: Promise<void> | undefined
    let setupBarrier: Promise<void> | undefined
    let entryDisposal: Promise<void> | undefined

    const collectOne = (item: unknown) => {
      if (item === undefined || item === null) return
      if (typeof item === 'function') {
        disposers.push(item as PluginDisposer)
        return
      }
      throw new TypeError('Invalid effect')
    }

    const collectIterable = (iterable: Iterable<unknown>) => {
      for (const item of iterable) {
        collectOne(item)
      }
    }

    const collectResolved = (value: unknown) => {
      if (value === undefined || value === null) return
      if (typeof value === 'function') {
        disposers.push(value as PluginDisposer)
        return
      }
      if (isSyncIterable(value)) {
        collectIterable(value)
        return
      }
      throw new TypeError('Invalid effect')
    }

    const removeEntry = () => {
      const index = this.entries.findIndex(entry => entry.id === id)
      if (index >= 0) this.entries.splice(index, 1)
    }

    const runEntryDispose = async (): Promise<void> => {
      if (disposed) return entryDisposal
      disposed = true
      removeEntry()
      if (setupBarrier) await setupBarrier
      return await runDisposersLifo(disposers)
    }

    const entry: ScopeEntry = {
      id,
      label: entryLabel,
      dispose: () => (entryDisposal ??= runEntryDispose()),
    }
    this.entries.push(entry)

    try {
      const raw = execute()
      if (raw === undefined || raw === null) {
      } else if (typeof raw === 'function') {
        disposers.push(raw)
      } else if (isPromiseLike(raw)) {
        let releaseBarrier!: () => void
        setupBarrier = new Promise<void>(resolve => { releaseBarrier = resolve })
        setupTask = Promise.resolve(raw).then(
          resolved => {
            collectResolved(resolved)
          },
          async reason => {
            removeEntry()
            if (disposed) throw reason
            disposed = true
            await rollbackWithCleanup(reason, [() => runDisposersLifo(disposers)], 'effect setup and rollback failed')
          },
        ).finally(releaseBarrier)
        if (this.onAsyncError) {
          const onAsyncError = this.onAsyncError
          setupTask.then(undefined, reason => {
            if (!awaited) onAsyncError(reason, entryLabel)
          })
        }
      } else if (isSyncIterable(raw)) {
        collectIterable(raw)
      } else if (isAsyncIterable(raw)) {
        let releaseBarrier!: () => void
        setupBarrier = new Promise<void>(resolve => { releaseBarrier = resolve })
        setupTask = (async () => {
          try {
            for await (const item of raw) {
              collectOne(item)
              if (disposed) break
            }
          } catch (reason) {
            removeEntry()
            if (disposed) throw reason
            disposed = true
            await rollbackWithCleanup(reason, [() => runDisposersLifo(disposers)], 'effect setup and rollback failed')
          } finally {
            releaseBarrier()
          }
        })()
        if (this.onAsyncError) {
          const onAsyncError = this.onAsyncError
          setupTask.then(undefined, reason => {
            if (!awaited) onAsyncError(reason, entryLabel)
          })
        }
      } else {
        throw new TypeError('Invalid effect')
      }
    } catch (reason) {
      removeEntry()
      disposed = true
      const rollbackErrors: Error[] = []
      for (const fn of disposers.splice(0).reverse()) {
        try {
          void fn()
        } catch (rollbackError) {
          rollbackErrors.push(toError(rollbackError))
        }
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError([toError(reason), ...rollbackErrors], 'effect setup and rollback failed')
      }
      throw reason
    }

    const disposeEntry = (): Promise<void> => (entryDisposal ??= runEntryDispose())
    const handle = (() => disposeEntry()) as PluginEffectHandle

    handle.then = (onFulfilled, onRejected) => {
      awaited = true
      const ready = setupTask ? setupTask.then(() => disposeEntry) : Promise.resolve(disposeEntry)
      return ready.then(onFulfilled, onRejected)
    }

    return handle
  }

  async collectResult(result: PluginEffectResult, label = 'plugin'): Promise<void> {
    if (result === undefined || result === null) return
    const handle = this.effect(() => result, label)
    await handle
  }

  activeDisposal(): ActiveEffectDisposal | undefined {
    return this.activeRecord ? { ...this.activeRecord } : undefined
  }

  report(): DisposalReport {
    return {
      disposed: this.state === 'disposed',
      totalDurationMs: this.totalDurationMs,
      completed: [...this.completedRecords],
      ...(this.activeRecord ? { active: { ...this.activeRecord } } : {}),
    }
  }

  dispose(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise
    this.state = 'disposing'
    this.disposalPromise = (async () => {
      const started = Date.now()
      const errors: Error[] = []
      while (this.entries.length > 0) {
        const entry = this.entries.pop()!
        const entryStart = Date.now()
        this.activeRecord = { label: entry.label, startedAt: entryStart }
        this.onDisposeEffectStart?.(entry.label)
        let entryError: unknown
        try {
          await entry.dispose()
        } catch (reason) {
          const err = toError(reason)
          entryError = err
          errors.push(err)
        } finally {
          const durationMs = Math.max(0, Date.now() - entryStart)
          this.completedRecords.push({
            label: entry.label,
            durationMs,
            ...(entryError !== undefined ? { error: entryError } : {}),
          })
          this.activeRecord = undefined
        }
      }
      this.totalDurationMs = Math.max(0, Date.now() - started)
      this.state = 'disposed'
      if (errors.length > 0) throw combineErrors(errors, 'plugin cleanup failed')
    })()
    return this.disposalPromise
  }
}

export interface ClientPluginContext<Service = unknown> {
  readonly observe: ObserveService
  readonly logger: PluginLoggerService
  readonly extensions?: PluginExtensionRegistry
  provide(serviceId: string, service: Service): () => void
  effect(execute: PluginEffectBody, label?: string): PluginEffectHandle
}

export interface ServerPluginContext<Service = unknown> {
  readonly observe: ObserveService
  readonly logger: PluginLoggerService
  readonly extensions?: PluginExtensionRegistry
  provide(serviceId: string, service: Service): () => void
  effect(execute: PluginEffectBody, label?: string): PluginEffectHandle
  hasPeerPlugin?(componentId: string): boolean
}

export interface UiPluginContext {
  readonly logger: PluginLoggerService
  effect(execute: PluginEffectBody, label?: string): PluginEffectHandle
}

const noopLogger: PluginLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

const createNoopLoggerService = (): PluginLoggerService => {
  const fn = (() => noopLogger) as PluginLoggerService
  fn.debug = noopLogger.debug
  fn.info = noopLogger.info
  fn.warn = noopLogger.warn
  fn.error = noopLogger.error
  return fn
}

export interface PluginContextOptions extends DisposableScopeOptions {
  observe?: ObserveService
  logger?: PluginLoggerService
  onDeprecatedDispose?: () => void
  hasPeerPlugin?: (componentId: string) => boolean
  extensions?: PluginExtensionRegistry
}

export class PluginContext {
  readonly logger: PluginLoggerService
  private readonly _scope: DisposableScope
  private readonly _observe: ObserveService | undefined
  private readonly _services = new Map<string, unknown>()
  private readonly _onDeprecatedDispose: (() => void) | undefined
  private readonly _hasPeerPlugin: ((componentId: string) => boolean) | undefined
  private readonly _extensions: PluginExtensionRegistry | undefined
  private _reportedDeprecatedDispose = false

  constructor(scope: DisposableScope, options: PluginContextOptions = {}) {
    this._scope = scope
    this._observe = options.observe
    this.logger = options.logger ?? createNoopLoggerService()
    this._onDeprecatedDispose = options.onDeprecatedDispose
    this._hasPeerPlugin = options.hasPeerPlugin
    this._extensions = options.extensions
  }

  get extensions(): PluginExtensionRegistry {
    if (!this._extensions) {
      throw new Error('extension discovery is not available in this plugin context')
    }
    return this._extensions
  }

  hasPeerPlugin(componentId: string): boolean {
    if (!this._hasPeerPlugin) {
      throw new Error('peer plugin probing is not available in this plugin context')
    }
    return this._hasPeerPlugin(componentId)
  }

  get observe(): ObserveService {
    if (!this._observe) {
      throw new Error('observe service is not available in this plugin context')
    }
    return this._observe
  }

  effect(execute: PluginEffectBody, label?: string): PluginEffectHandle {
    return this._scope.effect(execute, label)
  }

  provide(name: string, value: unknown): () => void {
    if (this._services.has(name)) {
      throw new Error(`service "${name}" has already been registered`)
    }
    const disposer = this._scope.effect(() => {
      this._services.set(name, value)
      return () => {
        this._services.delete(name)
      }
    }, `ctx.provide(${JSON.stringify(name)})`)
    return () => {
      void disposer()
    }
  }

  get(name: string): unknown {
    return this._services.get(name)
  }

  on(event: string, listener: PluginDisposer): () => void {
    if (event !== 'dispose') {
      throw new Error(`Unsupported plugin context event "${event}"; use ctx.effect() for cleanup`)
    }
    if (typeof listener !== 'function') {
      throw new TypeError('dispose listener must be a function')
    }
    if (!this._reportedDeprecatedDispose) {
      this._reportedDeprecatedDispose = true
      this._onDeprecatedDispose?.()
    }
    const handle = this._scope.effect(() => listener, 'ctx.on("dispose")')
    return () => {
      void handle()
    }
  }
}

export interface PluginContextHandle {
  readonly ctx: PluginContext
  readonly scope: DisposableScope
  getService(name: string): unknown
  dispose(): Promise<void>
  activeDisposal(): ActiveEffectDisposal | undefined
  report(): DisposalReport
}

export function createPluginContext(options: PluginContextOptions = {}): PluginContextHandle {
  const scope = new DisposableScope(options)
  const ctx = new PluginContext(scope, options)
  return {
    ctx,
    scope,
    getService: name => ctx.get(name),
    dispose: () => scope.dispose(),
    activeDisposal: () => scope.activeDisposal(),
    report: () => scope.report(),
  }
}
