// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabaseIdentity } from '../plugin-contracts/server-service.js'
import { checkedClientRequestIdentity, type ClientPluginRequestContext } from '../plugin-contracts/calls.js'
import { childSampling } from './child-sampling.js'
import { Worker } from 'node:worker_threads'
import type { Context } from '@deepseek-ai/cordis'
import { within } from '../deadline/deadline.js'
import { currentPluginExecution, withinPluginExecution } from './execution.js'
import type { PluginExecution } from '../plugin-contracts/host-execution.js'
import type { PluginIsolationObservation } from '../plugin-contracts/isolation-observation.js'
import type { ObjectStorageLimits, PluginObjectStorageTarget } from '../plugin-contracts/object-storage.js'
import type { ServerPluginGitHub, ServerPluginScm } from '../plugin-contracts/server-service.js'
import { checkedApiTokenRegistrySnapshot, type ApiTokenRegistrySnapshot } from '../plugin-contracts/api-tokens.js'
import { checkedClientComponentsSnapshot, type ClientComponentsSnapshot } from '../plugin-contracts/client-components.js'
import { checkedExtensionRegistrySnapshot, type ExtensionRegistrySnapshot } from '../plugin-contracts/extensions.js'
import type { DependencyInitializationConfig } from '../plugin-contracts/dependency-initialization.js'
import type { RemoteDelegationChannel } from '../plugin-contracts/declarations.js'
import type { RemoteDelegationBridge, RemoteDesktopCapabilities, RemoteDesktopLaunchRequest } from '../plugin-contracts/remote-delegation.js'

declare const __ICODE_PLUGIN_WORKER_SOURCE__: string | undefined

interface SerializedError { name: string; message: string; stack?: string; status?: number; code?: string }
export interface PluginQueryMeter {
  query(rows: readonly Record<string, unknown>[]): void
  queryError(): void
  wait(ms: number): void
}
interface HostHandlers {
  resources?: PluginQueryMeter & { heap(bytes: number): void }
  callPlugin?: (target: string, input: unknown, headers: Record<string, string>, signal?: AbortSignal) => Promise<unknown>
  bindDevice?: (token: string) => Promise<unknown>
}
export interface PluginDatabaseTarget extends PluginDatabaseIdentity {
  handle(id: number, method: string, args: unknown[], execution?: PluginExecution, meter?: PluginQueryMeter): Promise<unknown>
  drain(timeoutMs: number): Promise<void>
  close(): void
}
export interface PluginScheduleTarget {
  register(schedule: unknown): Promise<void> | void
  unregister(id: unknown): Promise<boolean> | boolean
  list(): Promise<unknown[]> | unknown[]
}
interface StartOptions {
  observation: PluginIsolationObservation
  journalDirectory: string
  componentId: string
  version: string
  moduleUrl: string
  uiUrl?: string
  uiApi?: string
  hostApi?: string
  database?: PluginDatabaseTarget
  objectStorage?: PluginObjectStorageTarget
  schedules?: PluginScheduleTarget
  remoteDelegation?: RemoteDelegationBridge
  remoteDelegationChannel?: RemoteDelegationChannel
  remoteDesktop?: RemoteDesktopCapabilities
  config?: { components?: ClientComponentsSnapshot; extensions?: ExtensionRegistrySnapshot; resources?: boolean; lifecycle?: 'installation-validation'; dataDir?: string; businessUrl?: string; launcher?: { root: string; profile: string; commandPath: string }; device?: { nodeId: string; pending?: true }; dependencies?: boolean; hostDispatch?: boolean; schedules?: boolean; database?: { schema: string }; objectStorage?: ObjectStorageLimits; github?: ServerPluginGitHub; scm?: ServerPluginScm; secrets?: Record<string, string>; initialization?: DependencyInitializationConfig; peerDiscovery?: { declared: readonly string[]; active: readonly string[] }; apiTokenRegistry?: ApiTokenRegistrySnapshot; remoteDelegation?: { endpointId: string; mode: 'remote-headless' }; remoteDesktop?: { endpointId: string; toolEnvironment?: boolean } }
}

const componentIdPattern = /^[a-z0-9][a-z0-9-]{0,127}$/
const checkedServerPeers = (raw: unknown): string[] => {
  if (!Array.isArray(raw) || raw.length > 256) throw new Error('Invalid server peer list')
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || !componentIdPattern.test(item) || seen.has(item)) {
      throw new Error('Invalid server peer list')
    }
    seen.add(item)
    result.push(item)
  }
  return result
}

const restored = (value: SerializedError) => Object.assign(new Error(value.message), {
  name: value.name, stack: value.stack,
  ...(value.status === undefined ? {} : { status: value.status }),
  ...(value.code === undefined ? {} : { code: value.code }),
})
const serialized = (error: unknown): SerializedError => {
  const value = error instanceof Error ? error : new Error(String(error))
  const { status, code } = value as Error & { status?: unknown; code?: unknown }
  return {
    name: value.name, message: value.message, ...(value.stack ? { stack: value.stack } : {}),
    ...(typeof status === 'number' ? { status } : {}), ...(typeof code === 'string' ? { code } : {}),
  }
}
const terminationFailure = (error: Error, termination: unknown) => {
  let reason: string
  try { reason = termination instanceof Error ? termination.message : String(termination) }
  catch { reason = 'unknown termination failure' }
  return new AggregateError([error, termination], `${error.message}; Worker termination failed: ${reason}`)
}

const livenessTimeoutMs = 1_000
const livenessAttempts = 2
type HostReply = { value: unknown } | { error: unknown }
const post = (worker: Worker, componentId: string, message: unknown): Error | undefined => {
  try { worker.postMessage(message); return undefined } catch (cause) {
    return new Error(`plugin ${componentId} message could not be posted to its Worker: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
}
const reply = (worker: Worker, componentId: string, id: number, outcome: HostReply): Error | undefined => {
  if ('error' in outcome) return post(worker, componentId, { type: 'host-response', id, error: serialized(outcome.error) })
  const failure = post(worker, componentId, { type: 'host-response', id, value: outcome.value })
  if (!failure) return undefined
  return post(worker, componentId, { type: 'host-response', id, error: serialized(failure) })
}
const replyOrFail = (worker: Worker, componentId: string, id: number, outcome: HostReply, fail: (error: Error) => void): void => {
  const failure = reply(worker, componentId, id, outcome)
  if (failure) fail(failure)
}

export class PluginStartupTimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PluginStartupTimeoutError'
  }
}

export class IsolatedPlugin {
  readonly observation = { dropped: 0, invalid: 0, failed: 0, inFlight: 0, queued: 0, replayFailed: 0 }
  private sequence = 0
  private stopped = false
  private disposing = false
  private termination?: Promise<void>
  private terminationReason?: Error
  private recoveryAllowed = false
  private dispatches = new Map<number,AbortController>()
  private liveness?: { id: number; timer: NodeJS.Timeout }
  private failure?: Error
  private observationTail = Promise.resolve()
  private activeDisposeEffect?: { label: string; startedAt: number }
  private executions = new Set<PluginExecution>()
  private requests = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout; handlers: HostHandlers; headers: Record<string, string>; requestContext?: ClientPluginRequestContext; controller: AbortController; execution?: PluginExecution }>()
  private backgroundCall?: (target: string, input: unknown, headers: Record<string, string>, context?: ClientPluginRequestContext, signal?: AbortSignal, timeoutMs?: number) => Promise<unknown>
  private resourceSkills?: (consumerId?: string) => Promise<unknown>
  setResourceSkills(read: (consumerId?: string) => Promise<unknown>) { this.resourceSkills = read }
  publishComponents(snapshot: ClientComponentsSnapshot): void {
    if (this.stopped || this.disposing || this.failure) return
    const failure = post(this.worker, this.componentId, { type: 'client-components', snapshot: checkedClientComponentsSnapshot(snapshot) })
    if (failure) this.fail(failure)
  }
  publishServerPeers(peers: readonly string[]): void {
    if (this.stopped || this.disposing || this.failure) return
    const failure = post(this.worker, this.componentId, { type: 'server-peers', peers: checkedServerPeers(peers) })
    if (failure) this.fail(failure)
  }
  publishApiTokenRegistry(snapshot: ApiTokenRegistrySnapshot): void {
    if (this.stopped || this.disposing || this.failure) return
    const failure = post(this.worker, this.componentId, { type: 'api-token-registry', snapshot: checkedApiTokenRegistrySnapshot(snapshot) })
    if (failure) this.fail(failure)
  }
  publishExtensions(snapshot: ExtensionRegistrySnapshot): void {
    if (this.stopped || this.disposing || this.failure) return
    const failure = post(this.worker, this.componentId, { type: 'extensions-snapshot', snapshot: checkedExtensionRegistrySnapshot(snapshot) })
    if (failure) this.fail(failure)
  }
  private dispatch?: (target: string, input: unknown, headers: Record<string, string>, options?: {timeoutMs?:number;signal?:AbortSignal;requestContext?:ClientPluginRequestContext}) => Promise<unknown>
  private unsubscribeRemoteIdentity?: () => void

  private constructor(private worker: Worker, private context: Context, readonly componentId: string, private lifecycleTimeoutMs: number, private executionTimeoutMs: number, readonly capabilities: { authorize: boolean; background: boolean; managementSnapshot: boolean; artifact: boolean; configure: boolean; handoff: boolean; webhook: boolean; terminal: boolean; busy: boolean; initializeDependencies: boolean; initializeFromDependency: boolean; expectInitializers: boolean }, private database: PluginDatabaseTarget | undefined, private observationAdapter: PluginIsolationObservation, private objectStorage?: PluginObjectStorageTarget, private schedules?: PluginScheduleTarget, private remoteDelegation?: RemoteDelegationBridge, private remoteDelegationChannel?: RemoteDelegationChannel, private remoteDesktop?: RemoteDesktopCapabilities) {
    worker.on('message', message => {
      try { this.message(message) } catch (error) { this.terminateLater(error instanceof Error ? error : new Error(String(error))) }
    })
    worker.on('error', error => this.fail(error))
    worker.on('exit', code => { if (!this.stopped) this.fail(new Error(`plugin ${componentId} worker exited with code ${code}`)) })
    if (this.remoteDelegation?.onIdentityChanged && this.remoteDelegationChannel === 'account') {
      this.unsubscribeRemoteIdentity = this.remoteDelegation.onIdentityChanged(event => {
        if (this.stopped || this.disposing || this.failure) return
        const failure = post(this.worker, this.componentId, { type: 'remote-identity-changed', event })
        if (failure) this.fail(failure)
      })
    }
  }

  static start(context: Context, options: StartOptions, lifecycleTimeoutMs: number, executionTimeoutMs: number, disposeTimeoutMs = lifecycleTimeoutMs): Promise<IsolatedPlugin> {
    return options.observation.startup(options, async observation => {
      const reportStartup = (name: string, attributes: Record<string, string | number | boolean>) => {
        try { observation.event(name, attributes) } catch (eventError) { context.logger('plugin.isolation').error('plugin.startup.observation.failed', eventError) }
      }
      if (options.uiUrl) {
        try {
          await validateUiModule(options, lifecycleTimeoutMs, reportStartup)
        } catch (error) {
          try { options.objectStorage?.close() } catch (closeError) { context.logger('plugin.isolation').error('plugin.worker.close.failed', closeError) }
          throw error
        }
      }
      const worker = spawnPluginWorker({
        observationEnabled: context.observe?.enabled !== false,
        componentId: options.componentId,
        version: options.version,
        moduleUrl: options.moduleUrl,
        ...(options.hostApi ? { hostApi: options.hostApi } : {}),
        ...(options.config ? { config: {
          ...options.config,
          database: options.database ? { dialect: options.database.dialect, schema: options.database.schema } : undefined,
        } } : {}),
      })
      return new Promise<IsolatedPlugin>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined
        let settled = false
        let terminated = false
        const buffered: any[] = []
        const startupError = (error: Error, reason = 'worker-error', cleanup = 'not-reported') => {
          if (settled) return
          settled = true
          terminated = true
          try { options.objectStorage?.close() } catch (closeError) { context.logger('plugin.isolation').error('plugin.worker.close.failed', closeError) }
          if (timer) clearTimeout(timer)
          reportStartup('worker.startup.rejected', { reason, cleanup })
          let termination: Promise<number>
          try { termination = worker.terminate() } catch (failure) {
            reject(terminationFailure(error, failure))
            return
          }
          void termination.then(code => {
            reportStartup('worker.startup.terminated', { reason, cleanup, code })
            reject(error)
          }, failure => reject(terminationFailure(error, failure)))
        }
        worker.once('error', startupError)
        let instance: IsolatedPlugin | undefined
        worker.on('message', message => {
          if (settled) return
          try {
            if (message.type === 'booted') timer = setTimeout(() => startupError(new PluginStartupTimeoutError(`plugin ${options.componentId} initialization timed out after ${lifecycleTimeoutMs}ms`), 'timeout'), lifecycleTimeoutMs)
            if (message.type === 'startup-error') startupError(restored(message.error), 'startup-error', message.cleanupOutcome)
            if (message.type === 'host-request' && (message.method.startsWith('db.') || message.method.startsWith('storage.') || message.method.startsWith('plugin.schedules.'))) {
              void Promise.resolve().then(() => options.observation.withContext(message.headers ?? {}, () => message.method.startsWith('storage.')
                ? storageRequest(options.objectStorage, message.id, message.method, message.args)
                : message.method.startsWith('plugin.schedules.')
                ? scheduleRequest(options.schedules, message.method, message.args)
                : options.database
                ? options.database.handle(message.id, message.method, message.args)
                : Promise.reject(new Error('plugin database is unavailable during startup')))).then(
                value => { if (!terminated) replyOrFail(worker, options.componentId, message.id, { value }, error => startupError(error, 'bridge-error')) },
                error => { if (!terminated) replyOrFail(worker, options.componentId, message.id, { error }, error => startupError(error, 'bridge-error')) },
              ).catch(error => startupError(error instanceof Error ? error : new Error(String(error)), 'bridge-error'))
              return
            }
            if (message.type === 'ready') {
              if (timer) clearTimeout(timer)
              instance = new IsolatedPlugin(worker, context, options.componentId, disposeTimeoutMs, executionTimeoutMs, message.capabilities, options.database, options.observation, options.objectStorage, options.schedules, options.remoteDelegation, options.remoteDelegationChannel, options.remoteDesktop)
              for (const item of buffered) instance.message(item)
              observation.event('worker.startup.ready', { 'target.componentId': options.componentId, 'target.version': options.version })
              settled = true
              worker.off('error', startupError)
              resolve(instance)
            } else if (!['booted', 'startup-error'].includes(message.type)) {
              buffered.push(message)
            }
          } catch (error) {
            const failure = error instanceof Error ? error : new Error(String(error))
            let startupFailure = failure
            try { instance?.fail(failure) } catch (cleanupError) { startupFailure = new AggregateError([failure, cleanupError], failure.message) }
            if (!settled) startupError(startupFailure, 'bridge-error')
          }
        })
      })
    })
  }

  private message(message: any) {
    if (this.failure || this.terminationReason) return
    if (message === null || typeof message !== 'object') throw new Error(`plugin ${this.componentId} sent an invalid Worker message`)
    if (message.type === 'watch-child') {
      childSampling.add(message.pid, message.channel)
      return
    }
    if (message.observation) {
      const changed = ['dropped', 'invalid', 'failed'].some(key => message.observation[key] !== this.observation[key as 'dropped' | 'invalid' | 'failed'])
      Object.assign(this.observation, message.observation)
      if (changed) {
        try { this.context.observe?.event('plugin.observation.health', { componentId: this.componentId, ...this.observation }) }
        catch { this.observation.replayFailed++ }
      }
    }
    if (message.type === 'pong') {
      if (message.id === this.liveness?.id) this.clearLiveness()
      return
    }
    if (message.type === 'dispose-progress') {
      if (typeof message.effect === 'string') {
        this.activeDisposeEffect = { label: message.effect, startedAt: Date.now() }
      }
      return
    }
    if (message.type === 'response') {
      const request = this.requests.get(message.id)
      if (!request) return
      clearTimeout(request.timer)
      this.requests.delete(message.id)
      if (Number.isSafeInteger(message.heapUsed) && message.heapUsed > 0 && message.heapUsed <= 2 ** 40) {
        request.handlers.resources?.heap(message.heapUsed)
      }
      if (message.error) request.reject(restored(message.error)); else request.resolve(message.value)
      return
    }
    if (message.type === 'host-request') {
      const owner = this.requests.get(message.requestId)
      if (message.method === 'plugin.call' && !owner) {
        this.answer(message.id, { error: Object.assign(new Error('plugin call context has ended'), { code: 'plugin-call-context-ended' }) })
        return
      }
      if (message.scoped && !owner) { this.answer(message.id, { error: new Error('plugin execution has ended') }); return }
      if (message.requestId !== 0 && !owner && ['plugin.background-call', 'plugin.host-dispatch'].includes(message.method)) { this.answer(message.id, { error: new Error('plugin host call context has ended') }); return }
      const headers = message.headers ?? owner?.headers ?? {}
      const controller = ['plugin.background-call', 'plugin.host-dispatch', 'remote.delegation.account', 'remote.delegation.auth'].includes(message.method) ? new AbortController() : undefined
      if (controller) this.dispatches.set(message.id, controller)
      const signal = controller
        ? owner ? AbortSignal.any([controller.signal, owner.controller.signal]) : controller.signal
        : owner?.controller.signal
      const work = (() => {
        try {
          const work = () => {
            if (!['db.cancel', 'db.transaction.rollback'].includes(message.method)) owner?.execution?.assertActive()
            return this.observationAdapter.withContext(headers, () => message.method.startsWith('db.') ? this.database?.handle(message.id, message.method, message.args, owner?.execution, owner?.handlers.resources)
            : message.method.startsWith('storage.') ? storageRequest(this.objectStorage, message.id, message.method, message.args)
            : message.method.startsWith('plugin.schedules.') ? scheduleRequest(this.schedules, message.method, message.args)
            : message.method === 'plugin.resources.skills' ? this.resourceSkills?.(message.args[0])
            : message.method === 'plugin.background-call' ? this.backgroundCall?.(message.args[0], message.args[1], headers, owner?.requestContext ?? (message.requestId === 0 && message.expectedIdentity !== undefined ? { expectedIdentity: checkedClientRequestIdentity(message.expectedIdentity) } : undefined), signal, message.args[2]?.timeoutMs)
            : message.method === 'plugin.host-dispatch' ? this.dispatch?.(message.args[0], message.args[1], headers, {timeoutMs:message.args[2]?.timeoutMs,signal:signal!,requestContext:owner?.requestContext})
            : message.method === 'plugin.cancel-dispatch' ? this.cancelDispatch(message.args[0])
            : message.method === 'remote.delegation.account' ? (this.remoteDelegationChannel === 'account' && this.remoteDelegation
              ? this.remoteDelegation.callAccount(message.args[0], { ...(message.args[1]?.timeoutMs !== undefined ? { timeoutMs: message.args[1].timeoutMs } : {}), ...(signal ? { signal } : {}) })
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote account delegation`), { status: 403, code: 'remote-delegation-forbidden' })))
            : message.method === 'remote.delegation.auth' ? (this.remoteDelegationChannel === 'auth' && this.remoteDelegation
              ? this.remoteDelegation.callAuth(message.args[0], { ...(message.args[1]?.timeoutMs !== undefined ? { timeoutMs: message.args[1].timeoutMs } : {}), ...(signal ? { signal } : {}) })
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote auth delegation`), { status: 403, code: 'remote-delegation-forbidden' })))
            : message.method === 'remote.tools.environment' ? (this.remoteDesktop?.toolEnvironment && typeof message.args[0] === 'boolean'
              ? this.remoteDesktop.toolEnvironment(message.args[0])
              : Promise.reject(new Error('Remote tool environment is unavailable')))
            : message.method === 'remote.desktop.listTerminals' ? (this.remoteDesktop
              ? this.remoteDesktop.listTerminals()
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'remote.desktop.selectTerminal' ? (this.remoteDesktop
              ? this.remoteDesktop.selectTerminal(String(message.args[0]))
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'remote.desktop.launchTerminal' ? (this.remoteDesktop
              ? this.remoteDesktop.launchTerminal(message.args[0] as RemoteDesktopLaunchRequest)
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'remote.desktop.chooseDirectory' ? (this.remoteDesktop
              ? this.remoteDesktop.chooseDirectory(message.args[0] as string | undefined)
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'remote.desktop.openUrl' ? (this.remoteDesktop?.openUrl
              ? this.remoteDesktop.openUrl(String(message.args[0]))
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'remote.desktop.notify' ? (this.remoteDesktop?.notify
              ? this.remoteDesktop.notify(String(message.args[0]), message.args[1] as string | undefined)
              : Promise.reject(Object.assign(new Error(`plugin ${this.componentId} is not allowed to access remote desktop capabilities`), { status: 403, code: 'remote-desktop-forbidden' })))
            : message.method === 'plugin.call' ? owner?.handlers.callPlugin?.(message.args[0], message.args[1], headers, owner?.controller.signal)
            : message.method === 'device.bind' ? owner?.handlers.bindDevice?.(message.args[0]) : undefined)
          }
          return owner?.execution ? withinPluginExecution(owner.execution, work) : work()
        } catch (error) { return Promise.reject(error) }
      })()
      Promise.resolve(work ?? Promise.reject(new Error('plugin host call is unavailable'))).then(
        value => { if (!this.failure && !this.stopped) this.answer(message.id, { value }) },
        error => { if (!this.failure && !this.stopped) this.answer(message.id, { error }) },
      ).finally(() => this.dispatches.delete(message.id))
      return
    }
    if (message.type === 'observe-event' || message.type === 'observe-run' || message.type === 'log') {
      this.observationTail = this.observationTail.then(async () => {
        const reportedError = message.error && restored(message.error)
        try {
          await this.observationAdapter.replay(this.componentId, message, reportedError)
        } catch (error) { if (error !== reportedError) this.observation.replayFailed++ }
        finally {
          if (!this.stopped && post(this.worker, this.componentId, { type: 'observe-ack' })) this.observation.replayFailed++
        }
      }).catch(() => { this.observation.replayFailed++ })
      return
    }
  }

  private answer(id: number, outcome: HostReply) { replyOrFail(this.worker, this.componentId, id, outcome, error => this.fail(error)) }

  setBackgroundCall(call: (target: string, input: unknown, headers: Record<string, string>, context?: ClientPluginRequestContext, signal?: AbortSignal, timeoutMs?: number) => Promise<unknown>) { this.backgroundCall = call }

  private cancelDispatch(id: number) { this.dispatches.get(id)?.abort(); return true }

  setDispatch(call: (target: string, input: unknown, headers: Record<string, string>, options?: {timeoutMs?:number;signal?:AbortSignal;requestContext?:ClientPluginRequestContext}) => Promise<unknown>) { this.dispatch = call }

  private fail(error: Error) {
    if (this.failure) return
    this.failure = error
    try { this.unsubscribeRemoteIdentity?.() } catch (detachError) { this.context.logger('plugin.isolation').error('plugin.remote-identity.detach.failed', detachError) }
    this.unsubscribeRemoteIdentity = undefined
    for (const controller of this.dispatches.values()) controller.abort()
    this.dispatches.clear()
    for (const request of this.requests.values()) request.controller.abort(error)
    this.clearLiveness()
    const closeResources = () => {
      for (const close of [() => this.database?.close(), () => this.objectStorage?.close()]) {
        try { close() } catch (closeError) { this.context.logger('plugin.isolation').error('plugin.worker.close.failed', closeError) }
      }
    }
    if (this.executions.size) {
      for (const execution of this.executions) execution.abort(error)
      void Promise.allSettled([...this.executions].map(execution => execution.finish())).then(closeResources)
    } else closeResources()
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(error) }
    this.requests.clear()
  }

  private terminate(error: Error, recoverAfterStop = false): Promise<void> {
    if (!this.termination) {
      this.stopped = true
      this.terminationReason = error
      this.clearLiveness()
      let settlementFailure: Error | undefined
      this.termination = Promise.resolve().then(async () => {
        const results = await Promise.allSettled([...this.executions].map(execution => execution.finish()))
        await this.worker.terminate()
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason)
        if (failures.length) {
          settlementFailure = new AggregateError([error, ...failures], `${error.message}; Worker stopped with background settlement errors`)
          throw settlementFailure
        }
      }).then(
        () => {
          if (recoverAfterStop && !this.disposing) this.recoveryAllowed = true
          this.fail(error)
        },
        termination => {
          const failure = settlementFailure && termination === settlementFailure ? settlementFailure : terminationFailure(error, termination)
          this.recoveryAllowed = false
          this.terminationReason = failure
          this.fail(failure)
          throw failure
        },
      )
    }
    return this.termination
  }

  private terminateLater(error: Error): void {
    void this.terminate(error).catch(termination => {
      this.context.logger('plugin.isolation').error('plugin.worker.terminate.failed', termination)
    })
  }

  private clearLiveness() {
    if (this.liveness) clearTimeout(this.liveness.timer)
    this.liveness = undefined
  }

  private checkLiveness(attempt = 1): void {
    if (this.liveness || this.stopped || this.disposing || this.failure) return
    const id = ++this.sequence
    const timer = setTimeout(() => {
      this.liveness = undefined
      if (attempt < livenessAttempts) { this.checkLiveness(attempt + 1); return }
      this.recoveryAllowed = true
      this.terminateLater(new Error(`plugin ${this.componentId} Worker did not respond to ${livenessAttempts} liveness probes (${livenessTimeoutMs}ms each)`))
    }, livenessTimeoutMs)
    this.liveness = { id, timer }
    const failure = post(this.worker, this.componentId, { type: 'ping', id })
    if (failure) this.fail(failure)
  }

  private timeout(id: number, error: Error, terminateOnCancel: boolean): void {
    const execution = this.requests.get(id)?.execution
    if (execution) { execution.abort(error); return }
    if (terminateOnCancel) { this.cancel(id, error, true); return }
    const request = this.requests.get(id)
    if (!request) return
    clearTimeout(request.timer)
    this.requests.delete(id)
    request.reject(error)
    this.checkLiveness()
  }

  private cancel(id: number, error: Error, terminateOnCancel: boolean): void {
    const request = this.requests.get(id)
    if (!request) return
    clearTimeout(request.timer)
    this.requests.delete(id)
    request.controller.abort(error)
    if (this.stopped || this.failure) { request.reject(error); return }
    const terminate = (reason: string, recoverAfterStop = false) => {
      void this.terminate(new Error(reason), recoverAfterStop).then(
        () => request.reject(error),
        termination => request.reject(termination),
      )
    }
    if (terminateOnCancel) {
      terminate(`${error.message}; Worker terminated`, true)
      return
    }
    if (post(this.worker, this.componentId, { type: 'cancel', id })) {
      terminate(`${error.message}; Worker terminated`)
      return
    }
    request.reject(error)
    this.checkLiveness()
  }

  private request(method: string, args: unknown[], handlers: HostHandlers, headers: Record<string, string>, timeoutMs: number, options: { terminateOnCancel?: boolean; signal?: AbortSignal; requestContext?: ClientPluginRequestContext } = {}): Promise<unknown> {
    const { requestContext, terminateOnCancel = false } = options
    const execution = currentPluginExecution()
    if (execution) {
      try { timeoutMs = Math.min(timeoutMs, execution.remaining()) } catch (error) { return Promise.reject(error) }
      if (!this.executions.has(execution)) {
        this.executions.add(execution)
        void execution.settled().then(() => this.executions.delete(execution), () => this.executions.delete(execution))
      }
    }
    const signal = execution ? options.signal ? AbortSignal.any([execution.signal, options.signal]) : execution.signal : options.signal
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('plugin call cancelled'),{name:'AbortError'}))
    if (this.failure) return Promise.reject(this.failure)
    if (this.stopped) return Promise.reject(new Error(`plugin ${this.componentId} worker is stopped`))
    const id = ++this.sequence
    const controller = new AbortController()
    const abort = () => { this.cancel(id, Object.assign(new Error(`plugin ${this.componentId} call cancelled`),{name:'AbortError'}), terminateOnCancel) }
    signal?.addEventListener('abort',abort,{once:true})
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const detail = method === 'dispose' && this.activeDisposeEffect
          ? ` (stalled at effect "${this.activeDisposeEffect.label}" for ${Math.max(0, Date.now() - this.activeDisposeEffect.startedAt)}ms)`
          : ''
        this.timeout(id, Object.assign(new Error(`plugin ${this.componentId} ${method} timed out after ${timeoutMs}ms${detail}`),{name:'TimeoutError'}), terminateOnCancel)
      }, timeoutMs)
      this.requests.set(id, { resolve, reject, timer, handlers, headers, requestContext, controller, execution })
      const failure = post(this.worker, this.componentId, { type: 'request', id, method, args, headers, requestContext, scoped: !!execution, hostMethods: [handlers.callPlugin && 'plugin.call', handlers.bindDevice && 'device.bind'].filter(Boolean) })
      if (failure) {
        clearTimeout(timer)
        this.requests.delete(id)
        controller.abort(failure)
        reject(failure)
      }
    }).finally(() => signal?.removeEventListener('abort',abort))
  }

  invoke(method: string, args: unknown[] = [], handlers: HostHandlers = {}, headers: Record<string, string> = {}, options?: {timeoutMs?:number;signal?:AbortSignal;requestContext?:ClientPluginRequestContext;terminateOnCancel?:boolean}): Promise<unknown> {
    try {
      const timeoutMs = options?.timeoutMs ?? currentPluginExecution()?.remaining() ?? this.executionTimeoutMs
      return this.request(method, args, handlers, headers, timeoutMs, options)
    } catch (error) { return Promise.reject(error) }
  }

  async dispose(): Promise<void> {
    this.disposing = true
    this.activeDisposeEffect = undefined
    try { this.unsubscribeRemoteIdentity?.() } catch (detachError) { this.context.logger('plugin.isolation').error('plugin.remote-identity.detach.failed', detachError) }
    this.unsubscribeRemoteIdentity = undefined
    this.clearLiveness()
    if (this.stopped) { await this.termination; return }
    if (this.failure) { this.stopped = true; await this.worker.terminate(); return }
    try {
      await within(Promise.all([
        this.database?.drain(this.lifecycleTimeoutMs), this.objectStorage?.drain(this.lifecycleTimeoutMs),
      ]), this.lifecycleTimeoutMs, `plugin ${this.componentId} infrastructure drain`)
      await this.request('dispose', [], {}, {}, this.lifecycleTimeoutMs)
    } finally {
      this.activeDisposeEffect = undefined
      await this.terminate(new Error(`plugin ${this.componentId} worker disposed`))
    }
  }

  async forceTerminate(reason = new Error(`plugin ${this.componentId} worker forcefully terminated`)): Promise<void> {
    this.disposing = true
    this.activeDisposeEffect = undefined
    try { this.unsubscribeRemoteIdentity?.() } catch (detachError) { this.context.logger('plugin.isolation').error('plugin.remote-identity.detach.failed', detachError) }
    this.unsubscribeRemoteIdentity = undefined
    this.clearLiveness()
    try {
      await this.terminate(reason)
    } catch {
      this.stopped = true
      await this.worker.terminate()
    }
  }

  healthy() { return !this.failure && !this.stopped }
  needsRecovery() { return this.recoveryAllowed && !this.disposing }
  async terminated(): Promise<void> { await this.termination }
  error() { return this.failure?.message ?? this.terminationReason?.message }
}

const HOST_PRIVATE_ENV_KEYS = new Set([
  'ICODE_DATA_PLATFORM_DATABASE_URL',
  'ICODE_DATABASE_URL',
  'ICODE_DATABASE_URL_FILE',
  'ICODE_PG_URL',
  'ICODE_PG_URL_FILE',
  'ICODE_TEST_PG_URL',
  'ICODE_BUSINESS_TOKEN',
  'ICODE_BUSINESS_CALL_TOKEN',
  'ICODE_PLUGIN_SECRETS_FILE',
  'ICODE_OBJECT_STORAGE_CONFIG_FILE',
  'ICODE_GITHUB_TOKEN_KEY',
  'ICODE_GITHUB_WEBHOOK_SECRET',
  'ICODE_CODEHUB_TOKEN_KEY',
  'ICODE_CODEHUB_ALLOWED_HOSTS',
  'ICODE_GITCODE_TOKEN_KEY',
  'ICODE_ADMIN_USERNAME',
  'ICODE_ADMIN_PASSWORD',
  'ICODE_TEAMS_CONTROL_TOKEN',
  'ICODE_TEAMS_CONTROL_PASSWORD',
  'ICODE_VERSION_COLLECTOR_TOKEN_FILE',
  'ICODE_VERSION_OTHER_CONTROL_TOKEN_FILE',
  'ICODE_LOCAL_CREDENTIAL',
  'ICODE_NODE_CREDENTIAL',
  'ICODE_PENDING_NODE_CREDENTIAL',
  'ICODE_REMOTE_CONNECTION_TOKEN',
  'ICODE_REMOTE_CONNECTION_TOKEN_FILE',
  'ICODE_REMOTE_SOCKET',
  'ICODE_REMOTE_CORE_SOCKET',
])

const VALIDATE_UI_ALLOWED_ENV_KEYS = new Set([
  'NODE_ENV',
  'TZ',
  'LANG',
  'LC_ALL',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'PATH',
])

const COMPONENT_ENV_EXCEPTIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  'data-access-server': new Set(['ICODE_BUSINESS_CALL_TOKEN']),
}

export function sanitizeWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv,
  mode: 'business' | 'validate-ui' = 'business',
  componentId?: string,
): Record<string, string> {
  const allowedException = mode === 'business' && componentId ? COMPONENT_ENV_EXCEPTIONS[componentId] : undefined
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    const upper = key.toUpperCase()
    if (/^ICODE_TEST_.*MYSQL_URL$/.test(upper)) continue
    if (mode === 'validate-ui') {
      if (VALIDATE_UI_ALLOWED_ENV_KEYS.has(upper)) result[key] = value
    } else if (!HOST_PRIVATE_ENV_KEYS.has(upper) || allowedException?.has(upper)) {
      result[key] = value
    }
  }
  return result
}

const spawnPluginWorker = (workerData: Record<string, unknown>) => {
  const inlineWorkerSource = typeof __ICODE_PLUGIN_WORKER_SOURCE__ === 'string' ? __ICODE_PLUGIN_WORKER_SOURCE__ : undefined
  const mode = workerData.mode === 'validate-ui' ? 'validate-ui' : 'business'
  const componentId = typeof workerData.componentId === 'string' ? workerData.componentId : undefined
  const isolateStdout = process.env.ICODE_STDIO_MUX === '1'
  const worker = new Worker(inlineWorkerSource ?? new URL(import.meta.url.endsWith('.ts') ? './plugin-worker.ts' : './plugin-worker.js', import.meta.url), {
    ...(inlineWorkerSource === undefined ? {} : { eval: true }),
    resourceLimits: { maxYoungGenerationSizeMb: 2 },
    env: sanitizeWorkerEnv(process.env, mode, componentId),
    ...(isolateStdout ? { stdout: true } : {}),
    workerData,
  })
  if (isolateStdout && worker.stdout) {
    worker.stdout.on('error', () => { })
    worker.stdout.pipe(process.stderr, { end: false })
  }
  return worker
}

const validateUiModule = (
  options: Pick<StartOptions, 'componentId' | 'version' | 'uiUrl' | 'uiApi'>,
  timeoutMs: number,
  reportStartup: (name: string, attributes: Record<string, string | number | boolean>) => void,
): Promise<void> => {
  const worker = spawnPluginWorker({
    mode: 'validate-ui',
    componentId: options.componentId,
    version: options.version,
    uiUrl: options.uiUrl,
    ...(options.uiApi ? { uiApi: options.uiApi } : {}),
  })
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    let settled = false
    const fail = (error: Error, reason = 'worker-error', cleanup = 'not-reported') => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reportStartup('worker.startup.rejected', { reason, cleanup })
      let termination: Promise<number>
      try { termination = worker.terminate() } catch (failure) {
        reject(terminationFailure(error, failure))
        return
      }
      void termination.then(code => {
        reportStartup('worker.startup.terminated', { reason, cleanup, code })
        reject(error)
      }, failure => reject(terminationFailure(error, failure)))
    }
    worker.once('error', fail)
    worker.once('exit', code => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      reportStartup('worker.startup.rejected', { reason: 'worker-exit', cleanup: 'not-reported' })
      reject(new Error(`plugin ${options.componentId} UI validation worker exited with code ${code}`))
    })
    worker.on('message', message => {
      if (settled) return
      try {
        if (message.type === 'booted') {
          timer = setTimeout(() => fail(new PluginStartupTimeoutError(`plugin ${options.componentId} UI validation timed out after ${timeoutMs}ms`), 'timeout'), timeoutMs)
        } else if (message.type === 'startup-error') {
          fail(restored(message.error), 'startup-error', message.cleanupOutcome)
        } else if (message.type === 'ui-verified') {
          settled = true
          if (timer) clearTimeout(timer)
          let termination: Promise<number>
          try { termination = worker.terminate() } catch (failure) {
            reject(terminationFailure(new Error(`plugin ${options.componentId} UI validation worker failed to terminate`), failure))
            return
          }
          void termination.then(() => resolve(), failure => reject(terminationFailure(new Error(`plugin ${options.componentId} UI validation worker failed to terminate`), failure)))
        }
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)), 'bridge-error')
      }
    })
  })
}

const storageRequest = (target: PluginObjectStorageTarget | undefined, id: number, method: string, args: unknown[]) => target
  ? target.handle(id, method, args)
  : Promise.resolve({ ok: false, error: { code: 'NOT_GRANTED', message: 'Plugin object storage is not declared' } })

const scheduleRequest = (target: PluginScheduleTarget | undefined, method: string, args: unknown[]) => {
  if (!target) return Promise.reject(new Error('plugin schedules capability is unavailable'))
  if (method === 'plugin.schedules.register') return Promise.resolve(target.register(args[0]))
  if (method === 'plugin.schedules.unregister') return Promise.resolve(target.unregister(args[0]))
  if (method === 'plugin.schedules.list') return Promise.resolve(target.list())
  return Promise.reject(new Error(`unknown plugin schedule method: ${method}`))
}
