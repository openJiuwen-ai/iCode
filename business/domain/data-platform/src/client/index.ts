// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedCommand } from '../contract.js'
import type { ManagedCall } from '@icode-teams/internal-data-tools/call-channel'
import { CapturePipeline } from './capture.js'
import { createDataPlatformCliOperationCache, executeDataPlatformCli, isDataPlatformCliInput } from './cli.js'
import { AgentInventory } from './agent-inventory.js'
import { BUSINESS_SCOPE, COMPONENT_ID, SERVER_COMPONENT_ID, SESSION_REGISTER_STAGE } from './client-runtime.js'
import { createCommandDispatcher } from './command-dispatch.js'
import { createHookDeliveryHandlers } from './hook-delivery.js'
import { readIcodeHookEvent } from './hook-event.js'
import { createHookLifecycle, resolveDeclaredIcodeConfigRoot } from './hook-lifecycle.js'
import { hookTargets } from './hook-registration.js'
import { createHookTargetsCache } from '@icode-teams/internal-data-tools/hook-registration'
import { LocalSessionsCache } from './local-cache.js'
import { createLocalOperations } from './local-sessions.js'
import { inventoryScope, SessionInventoryCache } from './session-inventory-cache.js'
import { SharedSessionClient, observeSharedSessionClient } from './shared-session/client.js'
import { ExternalBoundary } from './source.js'
import { LocalStore, type StoreLogger } from './store.js'
import { BACKGROUND_DRAIN_ACTION, createSyncRunner } from './sync-runner.js'
import { TaskQueue } from './task-queue.js'
import { Transport } from './transport.js'
import { UiOperations } from './ui-operations.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION

export interface DataPlatformService {
  version: string
  health(): unknown
  call(input: unknown, callPlugin?: CallClientPlugin): Promise<unknown>
}

export default async function dataPlatformClient(ctx: Context, config: ClientPluginConfig): Promise<void> {
  const logger: StoreLogger = ctx.logger(COMPONENT_ID)
  const hasProjectBlueprint = () =>
    config.components !== undefined
    && config.components.getSnapshot().components.some(component => component.id === 'project-blueprint' && component.active)
  const hasSessionManagement = () =>
    config.components === undefined
    || config.components.getSnapshot().components.some(component => component.id === 'session-management' && component.active)
  const sharedSessions = new SharedSessionClient(config.dataDir, () => store.consentState().enabled, undefined, hasSessionManagement,
    async (identity, sessionId, file, projectId) => {
      const scope = inventoryScope(identity)
      const subject = 'project-text:' + createHash('sha256').update(JSON.stringify([scope, file, projectId])).digest('hex')
      const receipt = await syncRunner.admitTask({
        category: 'session', subject, source: '项目会话问答', stage: SESSION_REGISTER_STAGE,
        checkpoint: {
          stage: SESSION_REGISTER_STAGE, cursor: '',
          payload: { inventoryScope: scope, layer: 'text', sessionId, projectId, sessionsRoot: dirname(dirname(file)), file },
        },
      })
      if (receipt.outcome === 'rejected') throw new Error(receipt.reason)
      await syncRunner.wakeRunner('session')
    })
  ctx.effect(() => () => sharedSessions.dispose())
  let wakeSharedSessions: (() => void) | undefined

  const store = new LocalStore({ dataDir: config.dataDir, logger, clientVersion: version })
  const tasks = new TaskQueue({
    dataDir: config.dataDir, logger,
    onDiscard: event => logger.warn('data.tasks.discarded', {
      task: event.task.id, category: event.task.category, reason: event.reason,
      stage: event.lastSnapshot.stage, retries: event.stats.retries, maxRetries: event.task.budget.maxRetries,
    }),
  })
  const capture = new CapturePipeline({
    dataDir: config.dataDir, logger, consent: () => store.consentState().enabled,
    icodeConfigRoot: async () => await resolveDeclaredIcodeConfigRoot(store),
  })
  await Promise.all([store.initialize(), tasks.initialize(), capture.initialize()])
  const transport = new Transport({ store, logger, serverComponentId: SERVER_COMPONENT_ID })
  const boundary = new ExternalBoundary({ ...(config.businessUrl === undefined ? {} : { businessUrl: config.businessUrl }) })
  const localCache = new LocalSessionsCache()
  const sessionCache = new SessionInventoryCache(config.dataDir)
  await sessionCache.initialize()
  const agentInventory = new AgentInventory(config.dataDir, () => store.collectionConfig().codexSessionsRoot)
  logger.info('data.client.initialized', {
    storage: store.state().storage, units: store.counts().prepared,
  })

  const backgroundCall: ManagedCall | undefined = typeof config.dependencies?.call === 'function'
    ? config.dependencies.call.bind(config.dependencies)
    : undefined
  const backgroundScheduled = backgroundCall !== undefined

  const hookTargetsCache = createHookTargetsCache(hookTargets)
  const hookLifecycle = createHookLifecycle({ store, capture, logger, targets: hookTargetsCache })
  const schedules = config.lifecycle === 'installation-validation' ? undefined : config.schedules

  const syncRunner = createSyncRunner({
    ctx, dataDir: config.dataDir, store, tasks, capture, transport, boundary, sharedSessions, logger, backgroundCall, schedules,
    sessionCache, localCache, agentInventory,
    resolveLayout: hookLifecycle.resolveLayout,
    ensureTurnRepositories: hookLifecycle.ensureTurnRepositories,
    hasProjectBlueprint,
    hasSessionManagement,
    wakeSharedSessions: () => { wakeSharedSessions?.() },
  })
  syncRunner.startBackgroundLoop(ctx)
  if (backgroundCall) hookLifecycle.scheduleStartupEnsure(ctx, backgroundCall, syncRunner.isStopping)
  if (config.lifecycle !== 'installation-validation' && typeof config.dependencies?.call === 'function') {
    const depCall = config.dependencies.call.bind(config.dependencies)
    ctx.effect(() => {
      let stopped = false
      let active = false
      let pending = false
      let delay = 15000
      let timer: ReturnType<typeof setTimeout> | undefined
      let inFlight: Promise<void> | undefined
      const controller = new AbortController()
      const callWithSignal: ManagedCall = (target, input) => depCall(target, input, { signal: controller.signal })
      const tick = async () => {
        if (stopped || active) return
        active = true
        pending = false
        let keepPolling = false
        try {
          if (await sharedSessions.hasAnyPendingWork()) {
            keepPolling = true
            const status = await callWithSignal('account-access', { action: 'status' }) as { account?: unknown }
            if (!stopped && status.account) {
              const result = await ctx.observe.run('data.client.shared-session.drain', { componentId: COMPONENT_ID, version, 'business.scope': BUSINESS_SCOPE }, () => sharedSessions.drainScheduled(callWithSignal)) as { remaining: number; readyRemaining: number; captures: Array<{ outcome: string }> }
              keepPolling = result.remaining > 0 || result.readyRemaining > 0 || result.captures.some(capture => capture.outcome === 'capturing' || capture.outcome === 'captured')
              delay = result.readyRemaining > 0 || result.captures.some(capture => capture.outcome === 'capturing' || capture.outcome === 'captured') ? 1000 : 15000
            } else {
              delay = 15000
            }
          } else {
            delay = 15000
          }
        } catch (error) {
          keepPolling = true
          if (!stopped) logger.warn('data.shared-session.drain-failed', { reason: error instanceof Error ? error.message : String(error) })
        } finally {
          active = false
        }
        if (!stopped && (pending || keepPolling)) {
          timer = setTimeout(runTick, pending ? 0 : delay)
          timer.unref()
        }
      }
      const runTick = () => {
        timer = undefined
        const task = tick().finally(() => { if (inFlight === task) inFlight = undefined })
        inFlight = task
      }
      wakeSharedSessions = () => {
        pending = true
        if (!active && !stopped) {
          if (timer) clearTimeout(timer)
          timer = setTimeout(runTick, 0)
          timer.unref()
        }
      }
      timer = setTimeout(runTick, 1000)
      timer.unref()
      return async () => {
        stopped = true
        wakeSharedSessions = undefined
        if (timer) clearTimeout(timer)
        controller.abort()
        await inFlight
      }
    }, 'shared-session-drain')
  }

  const localOps = createLocalOperations({
    store, tasks, transport, boundary, sharedSessions, localCache, cache: sessionCache, inventory: agentInventory, logger, backgroundCall,
    resolveLayout: hookLifecycle.resolveLayout,
    syncAgent: syncRunner.syncAgent,
    syncInventory: syncRunner.syncInventory,
    admitTask: syncRunner.admitTask,
    wakeRunner: syncRunner.wakeRunner,
    serializedDrain: syncRunner.serializedDrain,
    runReadyTasks: syncRunner.runReadyTasks,
    drainQueue: syncRunner.drainQueue,
  })

  const hookDelivery = createHookDeliveryHandlers({
    ctx, dataDir: config.dataDir, version, store, capture, sharedSessions, logger,
    repositories: hookLifecycle.repositories,
    serializeHookTransaction: hookLifecycle.serializeHookTransaction,
    rememberDiscoveredRepositories: hookLifecycle.rememberDiscoveredRepositories,
    admitTask: syncRunner.admitTask,
    wakeRunner: syncRunner.wakeRunner,
    wakeSharedSessions: () => { wakeSharedSessions?.() },
  })

  const commandDispatch = createCommandDispatcher({
    ctx, dataDir: config.dataDir, businessUrl: config.businessUrl, version, backgroundScheduled,
    store, tasks, capture, transport, boundary,
    repositories: hookLifecycle.repositories,
    hookStatus: hookLifecycle.hookStatus,
    invalidateHookStatusCache: hookLifecycle.invalidateHookStatusCache,
    inventoryVersion: () => sessionCache.syncedAt(),
    invalidateInventory: () => sessionCache.invalidate(),
    invalidateSourcesCache: () => { syncRunner.invalidateSourcesCache(); localOps.clearSources() },
    onConsentChanged: async enabled => {
      localOps.clearSources()
      if (!enabled) localCache.clear()
      await syncRunner.onConsentChanged(enabled)
      if (enabled) wakeSharedSessions?.()
    },
    channel: hookLifecycle.channel,
    hookInspectionInput: hookLifecycle.hookInspectionInput,
    resolveLayout: hookLifecycle.resolveLayout,
    installHooks: hookLifecycle.installHooks,
    removeHooks: hookLifecycle.removeHooks,
    consentHooks: hookLifecycle.consentHooks,
    addRepository: hookLifecycle.addRepository,
    removeRepository: hookLifecycle.removeRepository,
    syncStatus: syncRunner.syncStatus,
    flush: syncRunner.flush,
    syncTrigger: syncRunner.syncTrigger,
    lastSyncReplaced: syncRunner.lastSyncReplaced,
    localSources: localOps.localSources,
    localSessions: localOps.localSessions,
    syncInventory: localOps.syncInventory,
    localSync: localOps.localSync,
    openSessionFolder: localOps.openSessionFolder,
  })

  const uiOperations = new UiOperations()
  const cliOperations = createDataPlatformCliOperationCache()

  const dispatch = async (input: unknown, callPlugin?: CallClientPlugin, _caller?: ClientPluginCaller): Promise<unknown> => {
    if (input && typeof input === 'object' && (input as { action?: unknown }).action === 'collection.context.get') {
      const collection = store.collectionConfig()
      const layout = await hookLifecycle.resolveLayout(collection.sessionsRoot)
      const sessionsRoot = collection.sessionsRoot ?? (layout.rootError === undefined ? layout.sessionsRoot : undefined)
      const icodeConfigRoot = await resolveDeclaredIcodeConfigRoot(store)
      const repositories = await hookLifecycle.repositories()
      const cachedSessionIds = [...sessionCache.cachedSessionIds()]
      return {
        consentEnabled: store.consentState().enabled,
        ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
        ...(icodeConfigRoot === undefined ? {} : { icodeConfigRoot }),
        repositories,
        cachedSessionIds,
        cachedLocalSessionIds: cachedSessionIds,
      }
    }
    if (input && typeof input === 'object' && typeof (input as { action?: unknown }).action === 'string' && ['shared-session.capture', 'shared-session.capture.operation', 'shared-session.capture.abandon', 'shared-session.capture.abort', 'shared-session.drain', 'shared-session.queue.status'].includes((input as { action: string }).action)) {
      if (!callPlugin) throw new Error('shared session commands require managed plugin calls')
      const action = (input as { action: string }).action
      const result = await observeSharedSessionClient(ctx.observe, version, action, () => sharedSessions.call(input, callPlugin))
      if (action === 'shared-session.capture') wakeSharedSessions?.()
      return result
    }
    const hookEvent = readIcodeHookEvent(input)
    if (hookEvent) return await hookDelivery.handleIcodeHookEvent(hookEvent)
    const command = checkedCommand(input)
    return await commandDispatch.executeCommand(command, callPlugin)
  }

  ctx.provide(COMPONENT_ID, {
    version,
    health() {
      return true
    },
    async call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller, context?: ClientPluginRequestContext) {
      if (input && typeof input === 'object' && 'action' in input) {
        if (input.action === BACKGROUND_DRAIN_ACTION && 'scheduleId' in input && typeof input.scheduleId === 'string') {
          if (backgroundCall) await syncRunner.runBackgroundRound()
          return { ok: true }
        }
        if (input.action === 'ui.result' && 'id' in input && typeof input.id === 'string') {
          const receiptIdentity = uiOperations.identityFor(input.id)
          const requestIdentity = JSON.stringify(context?.expectedIdentity)
          if (receiptIdentity === undefined) return uiOperations.read(input.id, requestIdentity)
          if (receiptIdentity !== requestIdentity) throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          if (!callPlugin) throw new Error('无法核对页面请求身份')
          const current = checkedClientRequestIdentity(await callPlugin('account-access', { action: 'request-identity' }))
          return uiOperations.read(input.id, JSON.stringify(current))
        }
        if (input.action === 'ui.submit' && 'command' in input) {
          if (!backgroundCall) throw new Error('页面任务需要宿主后台调用通道')
          const raw = input.command
          if (!raw || typeof raw !== 'object' || !('action' in raw)) throw new Error('无效的页面命令')
          const command = raw.action === 'shared-session.queue.status' ? raw : checkedCommand(raw)
          const identity = JSON.stringify(context?.expectedIdentity)
          if ('expectedIdentity' in raw && JSON.stringify(checkedClientRequestIdentity(raw.expectedIdentity)) !== identity) {
            throw Object.assign(new Error('account-request-identity-changed'), { status: 409 })
          }
          return uiOperations.submit(() => dispatch(command, backgroundCall, caller), identity)
        }
      }
      if (isDataPlatformCliInput(input)) {
        return executeDataPlatformCli(input, {
          call: request => dispatch(request, callPlugin, caller),
          operations: cliOperations,
        })
      }
      return dispatch(input, callPlugin, caller)
    },
  })
}
