// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { getHeapStatistics } from 'node:v8'
import type { ClientPluginRequestContext } from '../plugin-contracts/calls.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { ChildProcess } from 'node:child_process'
import { MessageChannel, parentPort, workerData } from 'node:worker_threads'
import { createWorkerObservation } from '../../../observability/telemetry/src/adapters/worker-observation.ts'
import { createPluginContext } from '../plugin-contracts/plugin-context.ts'
import type { PluginDatabase, PluginDatabaseIdentity, PluginQueryResult, ServerPluginGitHub, ServerPluginScm } from '../plugin-contracts/server-service.js'
import type { DependencyInitializationConfig } from '../plugin-contracts/dependency-initialization.js'
import { ObjectStorageError, type ObjectStorageLimits, type ObjectStorageResult, type PluginObjectStorage } from '../plugin-contracts/object-storage.ts'
import { checkedApiTokenRegistrySnapshot, type ApiTokenRegistry, type ApiTokenRegistrySnapshot } from '../plugin-contracts/api-tokens.ts'
import { checkedClientComponentsSnapshot, type ClientComponents, type ClientComponentsSnapshot } from '../plugin-contracts/client-components.ts'
import { checkedExtensionRegistrySnapshot, createExtensionRegistry, type ExtensionRegistrySnapshot } from '../plugin-contracts/extensions.ts'
import type { RemoteDelegationBridge, RemoteDesktopCapabilities, RemoteDesktopLaunchRequest, RemoteDesktopTerminalList, RemoteIdentityChangeEvent, RemoteToolEnvironment } from '../plugin-contracts/remote-delegation.js'

interface UiValidationOptions {
  mode: 'validate-ui'
  componentId: string
  version: string
  uiUrl: string
  uiApi?: string
}

interface BusinessWorkerOptions {
  mode?: 'business'
  observationEnabled?: boolean
  componentId: string
  version: string
  moduleUrl: string
  hostApi?: string
  config?: { components?: ClientComponentsSnapshot; extensions?: ExtensionRegistrySnapshot; resources?: boolean; lifecycle?: 'installation-validation'; dataDir?: string; businessUrl?: string; launcher?: { root: string; profile: string; commandPath: string }; device?: { nodeId: string; pending?: true }; dependencies?: boolean; hostDispatch?: boolean; schedules?: boolean; database?: PluginDatabaseIdentity; objectStorage?: ObjectStorageLimits; github?: ServerPluginGitHub; scm?: ServerPluginScm; secrets?: Record<string, string>; initialization?: DependencyInitializationConfig; peerDiscovery?: { declared: readonly string[]; active: readonly string[] }; apiTokenRegistry?: ApiTokenRegistrySnapshot; remoteDelegation?: { endpointId: string; mode: 'remote-headless' }; remoteDesktop?: { endpointId: string; toolEnvironment?: boolean } }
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

type WorkerOptions = UiValidationOptions | BusinessWorkerOptions

interface RequestMessage { type: 'request'; id: number; method: string; args: unknown[]; headers?: Record<string, string>; hostMethods?: string[]; requestContext?: ClientPluginRequestContext; scoped?: boolean }
interface HostResponse { type: 'host-response'; id: number; value?: unknown; error?: SerializedError }
interface CancelMessage { type: 'cancel'; id: number }
interface SerializedError { name: string; message: string; stack?: string; status?: number; code?: string }

if (!parentPort) throw new Error('plugin worker requires a parent port')
const port = parentPort
const rawOptions = workerData as WorkerOptions

const serialized = (error: unknown): SerializedError => {
  const value = error instanceof Error ? error : new Error(String(error))
  const { status, code } = value as Error & { status?: unknown; code?: unknown }
  return {
    name: value.name, message: value.message, ...(value.stack ? { stack: value.stack } : {}),
    ...(typeof status === 'number' ? { status } : {}), ...(typeof code === 'string' ? { code } : {}),
  }
}

if (rawOptions.mode === 'validate-ui') {
  port.postMessage({ type: 'booted' })
  void (async () => {
    const ui = await import(rawOptions.uiUrl)
    if (ui.version !== rawOptions.version) throw new Error('UI module version must match the manifest')
    if (rawOptions.uiApi && ui.uiApi !== rawOptions.uiApi) throw new Error('UI module API must match the manifest')
    port.postMessage({ type: 'ui-verified' })
  })().catch(error => {
    port.postMessage({ type: 'startup-error', error: serialized(error), cleanupOutcome: 'complete' })
  })
} else {
  runBusinessWorker(rawOptions)
}

function runBusinessWorker(options: BusinessWorkerOptions) {
let disposing = false
const heapUsed = (method: string) => options.observationEnabled !== false && (method === 'server-call' || method === 'server-background')
  ? getHeapStatistics().used_heap_size : undefined
const requestScope = new AsyncLocalStorage<{ id: number; headers: Record<string, string>; continuation?: { completed: boolean; identity: NonNullable<ClientPluginRequestContext['expectedIdentity']> }; bound?: boolean; scoped?: boolean }>()
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
const executions = new Map<number, AbortController>()
let sequence = 0
let componentSnapshot = options.config?.components === undefined ? undefined : checkedClientComponentsSnapshot(options.config.components)
const componentListeners = new Set<() => void>()
let apiTokenRegistrySnapshot = options.config?.apiTokenRegistry === undefined ? undefined : checkedApiTokenRegistrySnapshot(options.config.apiTokenRegistry)
const apiTokenRegistryListeners = new Set<() => void>()
let extensionRegistrySnapshot = options.config?.extensions === undefined
  ? { contractVersion: 1 as const, revision: 0, entries: [] }
  : checkedExtensionRegistrySnapshot(options.config.extensions)
const extensionRegistryListeners = new Set<() => void>()
const extensionRegistry = createExtensionRegistry(
  () => extensionRegistrySnapshot,
  listener => {
    extensionRegistryListeners.add(listener)
    return () => { extensionRegistryListeners.delete(listener) }
  },
)
const declaredPeers = options.config?.peerDiscovery === undefined ? undefined : new Set(checkedServerPeers(options.config.peerDiscovery.declared))
let activePeers = options.config?.peerDiscovery === undefined ? undefined : new Set(checkedServerPeers(options.config.peerDiscovery.active))
if (declaredPeers && activePeers) {
  for (const peerId of activePeers) {
    if (!declaredPeers.has(peerId)) throw new Error('Invalid server peer discovery state')
  }
}
const pluginError = (code: string, message: string) => Object.assign(new Error(message), { name: 'PluginError', code })
const hasPeerPlugin = declaredPeers
  ? (componentId: string): boolean => {
      if (typeof componentId !== 'string' || !componentIdPattern.test(componentId)) {
        throw pluginError('INVALID_DEPENDENCY', 'invalid plugin target id')
      }
      if (!declaredPeers.has(componentId)) {
        throw pluginError('UNDECLARED_DEPENDENCY', `plugin ${options.componentId} did not declare dependency ${componentId}`)
      }
      return activePeers!.has(componentId)
    }
  : undefined
const remoteIdentityListeners = new Set<(event: RemoteIdentityChangeEvent) => void>()
const readableComponents = () => {
  if (disposing || !componentSnapshot) throw new Error('client component subscription is unavailable')
  return componentSnapshot
}
const components: ClientComponents | undefined = componentSnapshot ? {
  getSnapshot: () => structuredClone(readableComponents()),
  subscribe: listener => {
    readableComponents()
    if (typeof listener !== 'function') throw new Error('client component listener must be a function')
    componentListeners.add(listener)
    return () => { componentListeners.delete(listener) }
  },
} : undefined
const readableApiTokenRegistry = () => {
  if (disposing || !apiTokenRegistrySnapshot) throw new Error('api token registry subscription is unavailable')
  return apiTokenRegistrySnapshot
}
const apiTokenRegistry: ApiTokenRegistry | undefined = apiTokenRegistrySnapshot ? {
  getSnapshot: () => structuredClone(readableApiTokenRegistry()),
  subscribe: listener => {
    readableApiTokenRegistry()
    if (typeof listener !== 'function') throw new Error('api token registry listener must be a function')
    apiTokenRegistryListeners.add(listener)
    return () => { apiTokenRegistryListeners.delete(listener) }
  },
} : undefined

const restored = (value: SerializedError) => Object.assign(new Error(value.message), {
  name: value.name, stack: value.stack,
  ...(value.status === undefined ? {} : { status: value.status }),
  ...(value.code === undefined ? {} : { code: value.code }),
})
const cancelledCall = (method: string) => Object.assign(new Error(`plugin host call ${method} was cancelled`), { name: 'AbortError' })
const sendHost = (method: string, args: unknown[], signal?: AbortSignal) => {
  const owner = requestScope.getStore()
  if (!owner) return Promise.reject(new Error('plugin host call context has ended'))
  const id = ++sequence
  const cancellation = signal ?? executions.get(owner.id)?.signal
  if (cancellation?.aborted) return Promise.reject(cancelledCall(method))
  return new Promise<unknown>((resolve, reject) => {
    const cancel = () => { pending.delete(id); reject(cancelledCall(method)) }
    pending.set(id, {
      resolve(value) { cancellation?.removeEventListener('abort', cancel); resolve(value) },
      reject(error) { cancellation?.removeEventListener('abort', cancel); reject(error) },
    })
    cancellation?.addEventListener('abort', cancel, { once: true })
    port.postMessage({ type: 'host-request', id, requestId: owner.id, scoped: owner.scoped, method, args, headers: owner.headers })
  })
}
const sendHostRequest = (method: string, args: unknown[]) => {
  if (disposing) return { id: 0, promise: Promise.reject(new Error('plugin worker is disposing')) }
  const id = ++sequence
  const promise = new Promise<unknown>((resolve, reject) => {
    pending.set(id, { resolve, reject })
    const owner = requestScope.getStore()
    const expectedIdentity = method === 'plugin.background-call' && owner?.continuation?.completed
      ? owner.continuation.identity : undefined
    const requestId = owner && !expectedIdentity && (owner.bound || owner.scoped || method.startsWith('db.')) ? owner.id : 0
    try { port.postMessage({ type: 'host-request', id, requestId, scoped: owner?.scoped, expectedIdentity, method, args, headers: observe.headers() }) }
    catch (error) { pending.delete(id); reject(error) }
  })
  return { id, promise }
}
function dispatchCall(target: string, input: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<unknown> {
  if (options?.signal?.aborted) return Promise.reject(new Error('host dispatch was cancelled'))
  const sent = sendHostRequest('plugin.host-dispatch', [target,input,{timeoutMs:options?.timeoutMs}])
  const abort = () => { void sendBackgroundHost('plugin.cancel-dispatch',[sent.id]).catch(error => observe.event('plugin.dispatch.cancel.failed',{error:String(error)})) }
  options?.signal?.addEventListener('abort',abort,{once:true})
  return sent.promise.finally(() => options?.signal?.removeEventListener('abort',abort))
}
const sendBackgroundHost = (method: string, args: unknown[]) => sendHostRequest(method, args).promise

function databaseClient(identity: PluginDatabaseIdentity): PluginDatabase {
  const checked = (sql: unknown, params: unknown) => {
    if (typeof sql !== 'string' || !sql.trim() || sql.length > 1_000_000) throw new Error('plugin database query requires SQL text within the statement limit')
    if (params !== undefined && !Array.isArray(params)) throw new Error('plugin database parameters must be an array')
    return [sql, params ?? []] as const
  }
  const request = (method: string, args: unknown[], signal?: AbortSignal, cancelInFlight = true): Promise<unknown> => {
    if (signal?.aborted) return Promise.reject(new Error('plugin database query was cancelled'))
    const sent = sendHostRequest(method, args)
    if (!signal || !cancelInFlight) return sent.promise
    const abort = () => {
      void sendHostRequest('db.cancel', [sent.id]).promise.catch(error => observe.event('plugin.database.cancel.unreachable', { error: String((error && error.message) || error) }))
    }
    signal.addEventListener('abort', abort, { once: true })
    return sent.promise.finally(() => signal.removeEventListener('abort', abort))
  }
  const query = <Row = Record<string, unknown>>(sql: string, params?: unknown[], options?: { signal?: AbortSignal }): Promise<PluginQueryResult<Row>> => {
    const [text, values] = checked(sql, params)
    return request('db.query', [text, values], options?.signal) as Promise<PluginQueryResult<Row>>
  }
  return {
    ...identity, query,
    transaction: async (body, options) => {
      const token = String(await request('db.transaction.begin', options?.readOnlySnapshot ? [true] : [], options?.signal))
      const statement = <Row = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<PluginQueryResult<Row>> => {
        const [text, values] = checked(sql, params)
        return request('db.transaction.query', [token, text, values], options?.signal) as Promise<PluginQueryResult<Row>>
      }
      try {
        const value = await body({ ...identity, query: statement })
        await request('db.transaction.commit', [token], options?.signal, false)
        return value
      } catch (error) {
        const rollback = await request('db.transaction.rollback', [token]).then(() => undefined, failure => failure as Error)
        if (rollback) throw new AggregateError([error, rollback], 'plugin database transaction failed and its rollback failed')
        throw error
      }
    },
  }
}

function objectStorageClient(limits: ObjectStorageLimits): PluginObjectStorage {
  const unwrap = (raw: unknown): unknown => {
    const value = raw as ObjectStorageResult | undefined
    if (value?.ok === true && Object.hasOwn(value, 'value')) return value.value
    if (value?.ok === false && value.error && typeof value.error.code === 'string' && typeof value.error.message === 'string') {
      const codes = ['INVALID_ARGUMENT', 'UNSUPPORTED', 'NOT_GRANTED', 'LIMIT_EXCEEDED', 'CREDENTIAL_UNAVAILABLE', 'STORAGE_ACCESS_DENIED', 'STORAGE_UNAVAILABLE', 'STORAGE_THROTTLED', 'TIMEOUT', 'CANCELLED', 'CLOSING', 'INTERNAL']
      if (codes.includes(value.error.code) && (value.error.diagnosticId === undefined || typeof value.error.diagnosticId === 'string')) {
        throw new ObjectStorageError(value.error.code, value.error.message, value.error.diagnosticId)
      }
    }
    throw new ObjectStorageError('INTERNAL', 'Invalid object storage host response')
  }
  const request = async <T>(method: string, input: unknown, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) throw new ObjectStorageError('CANCELLED', 'Object storage request cancelled before dispatch')
    const sent = sendHostRequest(method, [input])
    const cancel = () => {
      void sendHostRequest('storage.cancel', [sent.id]).promise.then(unwrap).catch(() => {
        observe.event('plugin.storage.cancel.unreachable', { code: 'INTERNAL' })
      })
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try { return unwrap(await sent.promise) as T }
    finally { signal?.removeEventListener('abort', cancel) }
  }
  return Object.freeze({
    limits: Object.freeze({ ...limits, ...(limits.capabilities ? { capabilities: Object.freeze({ ...limits.capabilities }) } : {}), permissions: Object.freeze([...limits.permissions]) }),
    createUploadAccess: (input, options) => request('storage.createUploadAccess', input, options?.signal),
    createDownloadAccess: (input, options) => request('storage.createDownloadAccess', input, options?.signal),
    stat: (input, options) => request('storage.stat', input, options?.signal),
    delete: (input, options) => request('storage.delete', input, options?.signal),
  } satisfies PluginObjectStorage)
}

const { observation, observe, logger } = createWorkerObservation(port, requestScope, options.observationEnabled, id => executions.has(id))
const runtime = createPluginContext({
  observe: Object.assign(observe, {
    watchChild(child: object, receive: (value: import('../plugin-contracts/agent-runtime.js').ProcessResources) => void) {
      if (!options.config?.device || options.observationEnabled === false || !(child instanceof ChildProcess)
        || !child.pid || child.exitCode !== null || child.signalCode !== null) return
      const { port1, port2 } = new MessageChannel()
      port1.on('message', receive)
      port1.unref()
      child.once('close', () => port1.close())
      port.postMessage({ type: 'watch-child', pid: child.pid, channel: port2 }, [port2])
    },
  }),
  logger,
  extensions: extensionRegistry,
  ...(hasPeerPlugin ? { hasPeerPlugin } : {}),
  onDeprecatedDispose: () => observe.event('plugin.deprecated.on-dispose', { componentId: options.componentId, version: options.version }),
  onDisposeEffectStart: label => port.postMessage({ type: 'dispose-progress', effect: label }),
  onAsyncError: (error, label) => {
    observe.event('plugin.effect.failed', { componentId: options.componentId, version: options.version, effect: label }, error)
    logger.error('plugin async effect failed', { componentId: options.componentId, effect: label, error: error instanceof Error ? error.message : String(error) })
  },
})

let service: Record<string, unknown>
const leases = new Map<string, { value: any; usable: () => boolean }>()
let leaseSequence = 0

async function start() {
  const module = await import(options.moduleUrl)
  if (module.version !== options.version || typeof module.default !== 'function') throw new Error('plugin module version mismatch')
  const remoteDesktop: RemoteDesktopCapabilities | undefined = options.config?.remoteDesktop
    ? {
        endpointId: options.config.remoteDesktop.endpointId,
        ...(options.config.remoteDesktop.toolEnvironment ? {
          toolEnvironment: (refresh = false) => sendBackgroundHost('remote.tools.environment', [refresh]) as Promise<RemoteToolEnvironment>,
        } : {}),
        listTerminals: () => sendBackgroundHost('remote.desktop.listTerminals', []) as Promise<RemoteDesktopTerminalList>,
        selectTerminal: (terminalId: string) => sendBackgroundHost('remote.desktop.selectTerminal', [terminalId]) as Promise<void>,
        launchTerminal: (request: RemoteDesktopLaunchRequest) => sendBackgroundHost('remote.desktop.launchTerminal', [request]) as Promise<{ launched: boolean; commandLine?: string; message?: string }>,
        chooseDirectory: (initialPath?: string) => sendBackgroundHost('remote.desktop.chooseDirectory', [initialPath]) as Promise<string | undefined>,
        openUrl: (url: string) => sendBackgroundHost('remote.desktop.openUrl', [url]) as Promise<void>,
        notify: (title: string, body?: string) => sendBackgroundHost('remote.desktop.notify', [title, body]) as Promise<void>,
      }
    : undefined
  if (remoteDesktop) {
    const activeDesktopKey = Symbol.for('icode.teams.activeRemoteDesktop')
    ;(globalThis as Record<PropertyKey, unknown>)[activeDesktopKey] = remoteDesktop
    runtime.scope.effect(() => () => { delete (globalThis as Record<PropertyKey, unknown>)[activeDesktopKey] })
  }
  const config = options.config ? (() => {
    const { peerDiscovery: _peerDiscovery, extensions: _extensions, secrets: rawSecrets, ...baseConfig } = options.config
    return {
    ...baseConfig,
    ...(rawSecrets ? { secrets: Object.freeze({ ...rawSecrets }) } : {}),
    ...(components ? { components } : {}),
    extensions: extensionRegistry,
    ...(hasPeerPlugin ? { hasPeerPlugin } : {}),
    ...(apiTokenRegistry ? { apiTokenRegistry } : {}),
    ...(options.config.device ? { device: { nodeId: options.config.device.nodeId, ...(options.config.device.pending ? { pending: true as const } : {}), bind: (token: string) => sendHost('device.bind', [token]) } } : {}),
    ...(options.config.resources ? { resources: { skills: (consumerId?: string) => sendBackgroundHost('plugin.resources.skills', [consumerId]) } } : {}),
    ...(options.config.dependencies ? { dependencies: { call: (target: string, input: unknown, callOptions?: { timeoutMs?: number; signal?: AbortSignal }) => {
      if (callOptions?.signal?.aborted) return Promise.reject(new Error('background call was cancelled'))
      const sent = sendHostRequest('plugin.background-call', [target, input, callOptions ? { timeoutMs: callOptions.timeoutMs } : undefined])
      const cancel = () => { void sendBackgroundHost('plugin.cancel-dispatch', [sent.id]).catch(error => observe.event('plugin.background.cancel.failed', { error: String(error) })) }
      callOptions?.signal?.addEventListener('abort', cancel, { once: true })
      return sent.promise.finally(() => callOptions?.signal?.removeEventListener('abort', cancel))
    } } } : {}),
    ...(options.config.hostDispatch ? { dispatch: { call: dispatchCall } } : {}),
    ...(options.config.schedules ? { schedules: {
      register: (schedule: unknown) => sendBackgroundHost('plugin.schedules.register', [schedule]),
      unregister: (id: string) => sendBackgroundHost('plugin.schedules.unregister', [id]),
      list: () => sendBackgroundHost('plugin.schedules.list', []),
    } } : {}),
    ...(options.config.database ? { database: databaseClient(options.config.database) } : {}),
    ...(options.config.objectStorage ? { objectStorage: objectStorageClient(options.config.objectStorage) } : {}),
    ...(options.config.remoteDelegation ? { remoteDelegation: {
      endpointId: options.config.remoteDelegation.endpointId,
      mode: options.config.remoteDelegation.mode,
      callAccount: (input: unknown, callOptions?: { timeoutMs?: number; signal?: AbortSignal }) => {
        if (callOptions?.signal?.aborted) return Promise.reject(Object.assign(new Error('delegated account call was cancelled'), { name: 'AbortError' }))
        const sent = sendHostRequest('remote.delegation.account', [input, callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : undefined])
        const cancel = () => { void sendBackgroundHost('plugin.cancel-dispatch', [sent.id]).catch(error => observe.event('plugin.remote-delegation.cancel.failed', { error: String(error) })) }
        callOptions?.signal?.addEventListener('abort', cancel, { once: true })
        return sent.promise.finally(() => callOptions?.signal?.removeEventListener('abort', cancel))
      },
      callAuth: (input: unknown, callOptions?: { timeoutMs?: number; signal?: AbortSignal }) => {
        if (callOptions?.signal?.aborted) return Promise.reject(Object.assign(new Error('delegated auth call was cancelled'), { name: 'AbortError' }))
        const sent = sendHostRequest('remote.delegation.auth', [input, callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : undefined])
        const cancel = () => { void sendBackgroundHost('plugin.cancel-dispatch', [sent.id]).catch(error => observe.event('plugin.remote-delegation.cancel.failed', { error: String(error) })) }
        callOptions?.signal?.addEventListener('abort', cancel, { once: true })
        return sent.promise.finally(() => callOptions?.signal?.removeEventListener('abort', cancel))
      },
      onIdentityChanged: (listener: (event: RemoteIdentityChangeEvent) => void) => {
        if (typeof listener !== 'function') throw new Error('remote identity listener must be a function')
        remoteIdentityListeners.add(listener)
        return () => { remoteIdentityListeners.delete(listener) }
      },
    } satisfies RemoteDelegationBridge } : {}),
    ...(remoteDesktop ? { remoteDesktop } : {}),
    }
  })() : undefined
  await runtime.scope.collectResult(module.default(runtime.ctx, config), module.default.name || options.componentId)
  const provided = runtime.getService(options.componentId)
  if (!provided || typeof provided !== 'object') throw new Error(`plugin did not provide ${options.componentId}`)
  service = provided as Record<string, unknown>
  if (service.version !== options.version || typeof service.health !== 'function' || typeof service.call !== 'function') throw new Error(`invalid service provided by ${options.componentId}`)
  await (service.health as () => unknown)()
  port.postMessage({ type: 'ready', capabilities: {
    authorize: typeof service.authorize === 'function',
    background: typeof service.background === 'function',
    initializeDependencies: typeof service.initializeDependencies === 'function',
    initializeFromDependency: typeof service.initializeFromDependency === 'function',
    expectInitializers: typeof service.expectInitializers === 'function',
    managementSnapshot: typeof service.managementSnapshot === 'function',
    artifact: typeof service.artifact === 'function',
    configure: typeof service.configure === 'function',
    handoff: typeof service.handoffExport === 'function' && typeof service.handoffImport === 'function',
    webhook: typeof service.webhook === 'function',
    terminal: !!service.terminal && typeof (service.terminal as any).issue === 'function' && typeof (service.terminal as any).consume === 'function',
    busy: typeof service.isBusy === 'function',
  } })
}

async function execute(message: RequestMessage, signal: AbortSignal) {
  if (signal.aborted) throw cancelledCall(message.method)
  let active = true
  const callPlugin = (target: string, value: unknown) => active && !signal.aborted
    ? sendHost('plugin.call', [target, value], signal)
    : Promise.reject(active ? cancelledCall('plugin.call') : new Error('plugin call context has ended'))
  switch (message.method) {
    case 'health': return (service.health as () => unknown)()
    case 'initialize-dependencies': {
      if (!message.hostMethods?.includes('plugin.call')) throw new Error('dependency initialization channel unavailable')
      try { return await (service.initializeDependencies as (...args: unknown[]) => unknown)(callPlugin, signal) }
      finally { active = false }
    }
    case 'initialize-from-dependency': return (service.initializeFromDependency as (...args: unknown[]) => unknown)(...message.args, signal)
    case 'expect-initializers': return (service.expectInitializers as (...args: unknown[]) => unknown)(message.args[0], signal)
    case 'call':
    case 'server-call':
    case 'server-background': {
      const handler = (message.method === 'server-background' ? service.background : service.call) as (...args: unknown[]) => unknown
      if (typeof handler !== 'function') throw new Error('plugin background handler is unavailable')
      const callPluginArg = message.hostMethods?.includes('plugin.call') ? callPlugin : undefined
      try {
        if (message.method === 'server-background') return await handler(message.args[0], message.args[1], callPluginArg, signal)
        if (message.method === 'call' && options.hostApi === '6') return await handler(message.args[0], message.args[1], callPluginArg, message.args[2], message.requestContext)
        const args = message.method === 'server-call' ? [message.args[0], message.args[1], callPluginArg, message.args[2]] : ['4','5'].includes(options.hostApi ?? '') ? [message.args[0], callPluginArg, message.args[1], message.requestContext] : [...message.args,callPluginArg]
        return await handler(...args)
      }
      finally { active = false }
    }
    case 'terminal-issue': return (service.terminal as any).issue(...message.args)
    case 'terminal-consume': {
      let usable = true
      const value = await (service.terminal as any).consume(...message.args, () => { usable = false })
      const leaseId = `terminal-${++leaseSequence}`
      leases.set(leaseId, { value, usable: () => usable && value.canWrite() === true })
      return { leaseId, target: value.target, headers: value.headers }
    }
    case 'lease-use': return leases.get(String(message.args[0]))?.usable() === true
    case 'lease-close': {
      const lease = leases.get(String(message.args[0]))
      leases.delete(String(message.args[0]))
      await lease?.value.close?.()
      return true
    }
    case 'authorize': return (service.authorize as (...args: unknown[]) => unknown)(...message.args)
    case 'managementSnapshot': return (service.managementSnapshot as (...args: unknown[]) => unknown)(...message.args)
    case 'artifact': return (service.artifact as (...args: unknown[]) => unknown)(...message.args)
    case 'configure': return (service.configure as (...args: unknown[]) => unknown)(...message.args)
    case 'handoff-export': {
      if (typeof service.handoffExport !== 'function') throw new Error('plugin handoff export is unavailable')
      return await (service.handoffExport as () => unknown)()
    }
    case 'handoff-import': {
      if (typeof service.handoffImport !== 'function') throw new Error('plugin handoff import is unavailable')
      return await (service.handoffImport as (state: unknown) => unknown)(message.args[0])
    }
    case 'webhook': return (service.webhook as (...args: unknown[]) => unknown)(...message.args)
    case 'is-busy': return typeof service.isBusy === 'function' ? Boolean(await (service.isBusy as () => unknown)()) : false
    case 'dispose':
      for (const lease of leases.values()) await lease.value.close?.()
      leases.clear()
      await disposePlugin()
      return true
    default: throw new Error('unknown plugin worker method')
  }
}

async function disposePlugin() {
  disposing = true
  componentListeners.clear()
  apiTokenRegistryListeners.clear()
  extensionRegistryListeners.clear()
  remoteIdentityListeners.clear()
  try {
    await runtime.dispose()
  } catch (error) {
    const report = runtime.report()
    const failedEffects = report.completed.filter(record => record.error !== undefined).map(record => record.label).join(',')
    observe.event('plugin.dispose.report', {
      componentId: options.componentId,
      version: options.version,
      totalDurationMs: report.totalDurationMs,
      completedCount: report.completed.length,
      ...(failedEffects ? { failedEffects } : {}),
    }, error)
    throw error
  }
}

port.on('message', (message: RequestMessage | HostResponse | CancelMessage | { type: 'client-components'; snapshot: unknown } | { type: 'server-peers'; peers: unknown } | { type: 'api-token-registry'; snapshot: unknown } | { type: 'extensions-snapshot'; snapshot: unknown } | { type: 'remote-identity-changed'; event: RemoteIdentityChangeEvent } | { type: 'ping'; id: number } | { type: 'observe-ack' }) => {
  if (message.type === 'extensions-snapshot') {
    if (disposing) return
    const next = checkedExtensionRegistrySnapshot(message.snapshot)
    if (next.revision <= extensionRegistrySnapshot.revision) return
    extensionRegistrySnapshot = next
    const report = (error: unknown) => observe.event('plugin.extensions.listener.failed', { error: error instanceof Error ? error.name : 'unknown' })
    for (const listener of [...extensionRegistryListeners]) {
      try { void Promise.resolve(listener()).catch(report) } catch (error) { report(error) }
    }
    return
  }
  if (message.type === 'remote-identity-changed') {
    if (disposing) return
    const report = (error: unknown) => observe.event('plugin.remote-identity.listener.failed', { error: error instanceof Error ? error.name : 'unknown' })
    for (const listener of [...remoteIdentityListeners]) {
      try { void Promise.resolve(listener(message.event)).catch(report) } catch (error) { report(error) }
    }
    return
  }
  if (message.type === 'server-peers') {
    if (disposing || !declaredPeers) return
    const next = checkedServerPeers(message.peers)
    for (const peerId of next) {
      if (!declaredPeers.has(peerId)) throw new Error('Invalid server peer update')
    }
    activePeers = new Set(next)
    return
  }
  if (message.type === 'api-token-registry') {
    if (disposing || !apiTokenRegistrySnapshot) return
    const next = checkedApiTokenRegistrySnapshot(message.snapshot)
    if (next.revision <= apiTokenRegistrySnapshot.revision) return
    apiTokenRegistrySnapshot = next
    const report = (error: unknown) => observe.event('plugin.api-token-registry.listener.failed', { error: error instanceof Error ? error.name : 'unknown' })
    for (const listener of [...apiTokenRegistryListeners]) {
      try { void Promise.resolve(listener()).catch(report) } catch (error) { report(error) }
    }
    return
  }
  if (message.type === 'client-components') {
    if (disposing || !componentSnapshot) return
    const next = checkedClientComponentsSnapshot(message.snapshot)
    if (next.revision <= componentSnapshot.revision) return
    componentSnapshot = next
    const report = (error: unknown) => observe.event('plugin.components.listener.failed', { error: error instanceof Error ? error.name : 'unknown' })
    for (const listener of [...componentListeners]) {
      try { void Promise.resolve(listener()).catch(report) } catch (error) { report(error) }
    }
    return
  }
  if (message.type === 'ping') { port.postMessage({ type: 'pong', id: message.id }); return }
  if (message.type === 'observe-ack') { observation.inFlight = Math.max(0, observation.inFlight - 1); return }
  if (message.type === 'cancel') { executions.get(message.id)?.abort(); return }
  if (message.type === 'host-response') {
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(restored(message.error)); else request.resolve(message.value)
    return
  }
  const controller = new AbortController()
  executions.set(message.id, controller)
  const operation = message.requestContext?.hostOperation
  const continuation = !message.scoped && (operation === undefined || operation === 'bundle-upload') && message.requestContext?.expectedIdentity
    ? { completed: false, identity: { ...message.requestContext.expectedIdentity } } : undefined
  const bound = message.requestContext?.expectedIdentity !== undefined || message.requestContext?.hostOperation !== undefined
  void requestScope.run({ id: message.id, headers: message.headers ?? {}, bound, scoped: message.scoped, continuation }, async () => {
    try {
      const value = await execute(message, controller.signal)
      if (controller.signal.aborted) throw cancelledCall(message.method)
      port.postMessage({ type: 'response', id: message.id, value, heapUsed: heapUsed(message.method), observation: { ...observation } })
      if (continuation) continuation.completed = true
    } catch (error) { port.postMessage({ type: 'response', id: message.id, error: serialized(error), heapUsed: heapUsed(message.method), observation: { ...observation } }) }
    finally { if (executions.get(message.id) === controller) executions.delete(message.id) }
  })
})

port.postMessage({ type: 'booted' })
start().catch(async error => {
  let cleanupOutcome = 'complete'
  try { await disposePlugin() } catch (cleanup) {
    cleanupOutcome = 'error'
    const failure: Error & { code?: unknown } = new AggregateError([error, cleanup], `${serialized(error).message}; startup cleanup failed: ${serialized(cleanup).message}`)
    failure.code = (error as { code?: unknown }).code
    error = failure
  }
  port.postMessage({ type: 'startup-error', error: serialized(error), cleanupOutcome })
})
}
