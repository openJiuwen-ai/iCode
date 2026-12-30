// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import {
  type CollectionResult, type ConsentHooks, type ConsentResult, type DataPlatformCommand,
  type DiagnosticsResult, type FlushResult, type HookDiscardResult, type HookExecutionsResult, type HookInspection,
  type HookRepairResult, type HookStatus, type HooksResult, type LocalInventorySyncResult, type LocalSessionsResult, type LocalSyncResult,
  type OpenFolderResult, type QueueMutationResult, type QueuePage, type RepositoryAddResult, type RepositoryRemoveResult,
  type SyncStatus, type SyncTriggerResult, type TaskMutationResult, type TaskQueueStatus, type TasksPage, type WorkBinding,
} from '../contract.js'
import type { CapturePipeline } from './capture.js'
import {
  COMPONENT_ID, CONSENT_GATE_ERRORS, SERVER_COMPONENT_ID,
  attributesOf, hubOriginDigest, operationOf,
} from './client-runtime.js'
import type { RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { inspectHooks, readExecutions, repairOwnedHook } from './hook-registration.js'
import { discardOwnedBinding, forgetOwnedHook, type IcodeHookTargets as HookTargets } from '@icode-teams/internal-data-tools/hook-registration'
import type { resolveIcodeLayout } from './inventory.js'
import type { ExternalBoundary } from './source.js'
import { projectStatus } from './status.js'
import type { LocalStore } from './store.js'
import type { TaskQueue } from './task-queue.js'
import type { Transport } from './transport.js'

export interface CommandDispatchDeps {
  ctx: Context
  dataDir: string
  businessUrl: string | undefined
  version: string
  backgroundScheduled: boolean
  store: LocalStore
  tasks: TaskQueue
  capture: CapturePipeline
  transport: Transport
  boundary: ExternalBoundary
  repositories(): Promise<RepositoryIdentity[]>
  hookStatus(callPlugin: CallClientPlugin | undefined, knownRepositories?: RepositoryIdentity[], options?: { refresh?: boolean }): Promise<HookStatus>
  invalidateHookStatusCache?(): void
  inventoryVersion(): string | undefined
  invalidateInventory(): Promise<void>
  invalidateSourcesCache?(): void
  onConsentChanged?(enabled: boolean): Promise<void>
  channel(callPlugin: CallClientPlugin | undefined): CallClientPlugin
  hookInspectionInput(callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }): Promise<{ consent: boolean; knownRoots: string[]; loadTargets?: () => Promise<HookTargets> }>
  resolveLayout(root: string | undefined): ReturnType<typeof resolveIcodeLayout>
  installHooks(callPlugin: CallClientPlugin | undefined, confirmedRevision?: string): Promise<HookStatus>
  removeHooks(callPlugin: CallClientPlugin | undefined): Promise<{ removed: number; status: HookStatus }>
  consentHooks(enabled: boolean, callPlugin: CallClientPlugin | undefined): Promise<ConsentHooks>
  addRepository(callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryAddResult; roots: string[] }>
  removeRepository(callPlugin: CallClientPlugin | undefined, path: string): Promise<{ result: RepositoryRemoveResult; roots: string[]; removedCount: number }>
  syncStatus(projection: TaskQueueStatus): Promise<SyncStatus>
  flush(command: Extract<DataPlatformCommand, { action: 'flush' }>, callPlugin: CallClientPlugin | undefined): Promise<FlushResult>
  syncTrigger(command: Extract<DataPlatformCommand, { action: 'sync.trigger' }>, callPlugin: CallClientPlugin | undefined): Promise<SyncTriggerResult>
  lastSyncReplaced(): boolean
  localSources(callPlugin: CallClientPlugin | undefined, cached?: boolean): Promise<import('../contract.js').SessionSource[]>
  localSessions(command: Extract<DataPlatformCommand, { action: 'local.sessions' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalSessionsResult>
  syncInventory(command: Extract<DataPlatformCommand, { action: 'local.inventory.sync' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalInventorySyncResult>
  localSync(command: Extract<DataPlatformCommand, { action: 'local.sync' }>, callPlugin: CallClientPlugin | undefined): Promise<LocalSyncResult>
  openSessionFolder(command: Extract<DataPlatformCommand, { action: 'local.openFolder' }>): Promise<OpenFolderResult>
}

export function createCommandDispatcher(deps: CommandDispatchDeps) {
  const {
    ctx, dataDir, businessUrl, version, backgroundScheduled,
    store, tasks, capture, transport, boundary,
    repositories, hookStatus, invalidateHookStatusCache, invalidateSourcesCache, onConsentChanged, channel, hookInspectionInput, resolveLayout,
    installHooks, removeHooks, consentHooks, addRepository, removeRepository,
    syncStatus, flush, syncTrigger, lastSyncReplaced,
    localSources, localSessions, syncInventory, localSync, openSessionFolder,
  } = deps

  const binding = (): WorkBinding => store.binding(hubOriginDigest(businessUrl), [
    { componentId: COMPONENT_ID, version },
    { componentId: SERVER_COMPONENT_ID, version: 'unpublished' },
  ])

  const status = async (callPlugin: CallClientPlugin | undefined, options?: { refresh?: boolean }) => {
    const sessionsRoot = store.collectionConfig().sessionsRoot
    const repositoriesKnown = await repositories()
    const [auth, hooks, taskProjection] = await Promise.all([
      boundary.auth(callPlugin),
      hookStatus(callPlugin, repositoriesKnown, options),
      tasks.status(),
    ])
    const inventoryVersion = deps.inventoryVersion()
    const projection = projectStatus({
      componentId: COMPONENT_ID, version, store, capture, auth, server: transport.server(), hooks,
      sync: await syncStatus(taskProjection),
      tasks: taskProjection,
      drain: backgroundScheduled ? 'scheduled' : 'trigger-only',
      ...(businessUrl === undefined ? {} : { businessUrl }),
      dependencies: boundary.dependencies({
        auth, server: transport.server(),
        ...(sessionsRoot === undefined ? {} : { sessionsRoot }),
        gitRepositories: repositoriesKnown.length,
        hooksInstalled: hooks.icode.state === 'installed',
        ...(businessUrl === undefined ? {} : { businessUrl }),
        drainScheduled: backgroundScheduled,
        obsEndpoint: transport.bodyReachability(),
      }),
    })
    return inventoryVersion ? { ...projection, inventoryVersion } : projection
  }

  const mutation = async (requested: string[], mutate: () => Promise<number>): Promise<QueueMutationResult> => {
    const missing = requested.filter(id => !store.has(id))
    const changed = await mutate()
    return { changed, counts: store.counts(), missing }
  }

  const executeCommand = async (command: DataPlatformCommand, callPlugin: CallClientPlugin | undefined): Promise<unknown> => {
    return ctx.observe.run(operationOf(command), attributesOf(command, version), async operation => {
      switch (command.action) {
        case 'status':
          return status(callPlugin, { refresh: command.refresh === true })
        case 'diagnostics': {
          const projection = await status(callPlugin)
          const local = store.state()
          const result: DiagnosticsResult = {
            componentId: COMPONENT_ID, version, dataDir,
            dependencies: projection.dependencies, queue: projection.queue, storage: projection.storage, lock: projection.lock,
            journal: projection.journal, hooks: projection.hooks, cursor: projection.cursor,
            workspace: projection.workspace,
            collection: projection.collection,
            ...(local.corruption === undefined ? {} : { corruption: local.corruption }),
            evidence: {
              ...(local.lastSuccessAt === undefined ? {} : { lastSuccessAt: local.lastSuccessAt }),
              ...(local.lastError === undefined ? {} : { lastError: local.lastError }),
              dropped: projection.queue.dropped, failed: projection.queue.failed, conflict: projection.queue.conflict,
            },
          }
          operation.result({ outcome: 'diagnostics-read', dependencies: result.dependencies.length, storage: result.storage })
          return result
        }
        case 'flush': {
          const result = await flush(command, callPlugin)
          operation.result({ outcome: result.outcome, uploaded: result.uploaded, pending: result.pending })
          return result
        }
        case 'queue.list': {
          const page: QueuePage = { items: store.list(command.state, command.limit ?? 50), counts: store.counts(), limit: command.limit ?? 50, lock: 'unsupported' }
          operation.result({ outcome: 'queue-listed', units: page.items.length })
          return page
        }
        case 'queue.retry': {
          const requested = command.unitIds ?? []
          const result = await mutation(requested, () => store.retry(command.unitIds))
          operation.event('queue.retried', { units: result.changed })
          operation.result({ outcome: 'queue-retried', units: result.changed, missing: result.missing.length })
          return result
        }
        case 'queue.discard': {
          const result = await mutation(command.unitIds, () => store.discard(command.unitIds, command.reason))
          operation.event('dropped', { units: result.changed, reason: 'operator-discard' })
          operation.result({ outcome: 'queue-discarded', units: result.changed, missing: result.missing.length })
          return result
        }
        case 'consent.set': {
          const consent = await store.setConsent(command.enabled, new Date().toISOString(), binding())
          if (consent.enabled) store.clearError(CONSENT_GATE_ERRORS)
          invalidateSourcesCache?.()
          invalidateHookStatusCache?.()
          await onConsentChanged?.(consent.enabled)
          operation.event('consent.changed', { enabled: consent.enabled })
          const hooks = await consentHooks(consent.enabled, callPlugin)
          if (consent.enabled) await tasks.resumeBlocked('consent')
          operation.event('consent.hooks', { outcome: hooks.outcome })
          operation.result({ outcome: consent.enabled ? 'consent-enabled' : 'consent-disabled', hooks: hooks.outcome })
          const result: ConsentResult = { consent, hooks }
          return result
        }
        case 'consent.acknowledgeNotice': {
          const consent = await store.acknowledgeConsentNotice(new Date().toISOString(), binding())
          operation.event('consent.notice.acknowledged', { enabled: consent.enabled })
          operation.result({ outcome: 'consent-notice-acknowledged', enabled: consent.enabled })
          return { consent }
        }
        case 'collection.configure': {
          const current = store.collectionConfig()
          const next: { sessionsRoot?: string; icodeConfigRoot?: string; codexSessionsRoot?: string; codexConfigRoot?: string } = {}
          if (command.sessionsRoot !== null && command.sessionsRoot !== undefined) next.sessionsRoot = command.sessionsRoot
          else if (!('sessionsRoot' in command) && current.sessionsRoot !== undefined) next.sessionsRoot = current.sessionsRoot
          if (command.icodeConfigRoot !== null && command.icodeConfigRoot !== undefined) next.icodeConfigRoot = command.icodeConfigRoot
          else if (!('icodeConfigRoot' in command) && current.icodeConfigRoot !== undefined) next.icodeConfigRoot = current.icodeConfigRoot
          if (command.codexSessionsRoot !== null && command.codexSessionsRoot !== undefined) next.codexSessionsRoot = command.codexSessionsRoot
          else if (!('codexSessionsRoot' in command) && current.codexSessionsRoot !== undefined) next.codexSessionsRoot = current.codexSessionsRoot
          if (command.codexConfigRoot !== null && command.codexConfigRoot !== undefined) next.codexConfigRoot = command.codexConfigRoot
          else if (!('codexConfigRoot' in command) && current.codexConfigRoot !== undefined) next.codexConfigRoot = current.codexConfigRoot
          if ('repositoryPath' in command && command.repositoryPath !== null && command.repositoryPath !== undefined) {
            await capture.registerRepository(command.repositoryPath)
          }
          const collection = await store.setCollection(next)
          if ('sessionsRoot' in command || 'codexSessionsRoot' in command) await deps.invalidateInventory()
          invalidateSourcesCache?.()
          invalidateHookStatusCache?.()
          operation.event('collection.configured', {
            configured: collection.sessionsRoot !== undefined || collection.codexSessionsRoot !== undefined,
            declaredRoot: collection.icodeConfigRoot !== undefined,
            codexConfigured: collection.codexSessionsRoot !== undefined,
          })
          if (collection.sessionsRoot !== undefined || collection.codexSessionsRoot !== undefined) await tasks.resumeBlocked('sessionsRoot')
          const hooks = store.consentState().enabled && (collection.sessionsRoot !== current.sessionsRoot || collection.icodeConfigRoot !== current.icodeConfigRoot)
            ? await consentHooks(true, callPlugin) : undefined
          operation.result({
            outcome: 'collection-configured',
            ...(hooks ? { hooks: hooks.outcome } : {}),
            configured: collection.sessionsRoot !== undefined || collection.codexSessionsRoot !== undefined,
          })
          const result: CollectionResult = {
            collection,
            ...(hooks ? { hooks } : {}),
            repositories: (await repositories()).map(item => item.root),
          }
          return result
        }
        case 'hooks.install': {
          const repositoriesKnown = await repositories()
          const installedStatus = await installHooks(callPlugin, command.confirmedRevision)
          invalidateSourcesCache?.()
          operation.event('hooks.verified', { icode: installedStatus.icode.state })
          operation.result({ outcome: 'hooks-installed', icode: installedStatus.icode.state, repositories: repositoriesKnown.length })
          const result: HooksResult = { hooks: installedStatus }
          return result
        }
        case 'hooks.remove': {
          const { removed, status: removedStatus } = await removeHooks(callPlugin)
          invalidateSourcesCache?.()
          operation.result({ outcome: 'hooks-removed', removed })
          const result: HooksResult = { hooks: removedStatus }
          return result
        }
        case 'hooks.inspect': {
          const inspection = await inspectHooks(callPlugin, await hookInspectionInput(callPlugin, { refresh: command.refresh === true }))
          operation.result({ outcome: `hooks-${inspection.state}`, entries: inspection.entries.length })
          const result: HookInspection = inspection
          return result
        }
        case 'hooks.repair': {
          const hooks = channel(callPlugin)
          const repaired = await repairOwnedHook(hooks, command)
          invalidateHookStatusCache?.()
          const inspection = await inspectHooks(hooks, await hookInspectionInput(hooks))
          operation.event('hooks.repaired', { repaired })
          operation.result({ outcome: repaired ? 'hooks-repaired' : 'hooks-unchanged', state: inspection.state })
          const result: HookRepairResult = { repaired, hooks: inspection }
          return result
        }
        case 'hooks.forget': {
          const hooks = channel(callPlugin)
          await forgetOwnedHook(hooks, command)
          invalidateHookStatusCache?.()
          const inspection = await inspectHooks(hooks, await hookInspectionInput(hooks))
          operation.event('hooks.forgotten', { registrationId: command.registrationId })
          operation.result({ outcome: 'hooks-forgotten', state: inspection.state })
          const result: HookInspection = inspection
          return result
        }
        case 'hooks.discard': {
          const hooks = channel(callPlugin)
          const { discarded, retired } = await discardOwnedBinding(hooks, command)
          invalidateHookStatusCache?.()
          const inspection = await inspectHooks(hooks, await hookInspectionInput(hooks, { refresh: true }))
          operation.event('hooks.discarded', { discarded: discarded.length, retired: retired.length })
          operation.result({ outcome: 'hooks-discarded', discarded: discarded.length, retired: retired.length, state: inspection.state })
          const result: HookDiscardResult = { discarded, retired, hooks: inspection }
          return result
        }
        case 'hooks.repository.add': {
          const added = await addRepository(callPlugin, command.path)
          operation.event('hook.repositories', { repositories: added.roots.length })
          operation.result({ outcome: 'repository-added', repositories: added.roots.length })
          return added.result
        }
        case 'hooks.repository.remove': {
          const removed = await removeRepository(callPlugin, command.path)
          operation.event('hook.repositories', { repositories: removed.roots.length })
          operation.result({ outcome: 'repository-removed', repositories: removed.roots.length, removed: removed.removedCount })
          return removed.result
        }
        case 'hooks.executions': {
          const result = await readExecutions(channel(callPlugin))
          operation.result({ outcome: 'hooks-executions', executions: result.executions.length, total: result.total })
          const value: HookExecutionsResult = result
          return value
        }
        case 'report.sessions': {
          const page = await transport.sessions(callPlugin, command.pageCursor, command.limit ?? 50)
          operation.result({ outcome: 'report-read', items: page.items.length, pageCursorPresent: page.nextCursor !== undefined })
          return page
        }
        case 'report.events': {
          const page = await transport.events(callPlugin, command.sessionId, command.pageCursor, command.limit ?? 50, command.eventType)
          operation.result({ outcome: 'report-read', items: page.items.length, pageCursorPresent: page.nextCursor !== undefined })
          return page
        }
        case 'report.bodyStatus': {
          const report = await transport.bodyStatus(callPlugin, command.sessionId)
          operation.result({ outcome: 'report-read', bodyState: report.bodyState, objects: report.objects.length, partial: report.partial === true })
          return report
        }
        case 'report.stats': {
          const page = await transport.stats(callPlugin, command.from, command.to)
          operation.result({ outcome: 'report-read', items: page.items.length })
          return page
        }
        case 'collection.detect': {
          const layout = await resolveLayout(command.root)
          operation.result({ outcome: layout.sessionsRoot && !layout.rootError ? 'detected' : 'unlinked' })
          return layout
        }
        case 'local.sources': {
          const sources = await localSources(callPlugin, command.cached)
          operation.result({ outcome: 'sources-listed', sources: sources.length })
          return sources
        }
        case 'local.inventory.sync': {
          const result = await syncInventory(command, callPlugin)
          operation.event('local.inventory.synced', {
            sources: result.sources, sessions: result.sessions, queued: result.queued, failures: result.failures.length,
          })
          operation.result({
            outcome: result.failures.length ? 'partial' : 'synced',
            sessions: result.sessions, queued: result.queued, failures: result.failures.length,
          })
          return result
        }
        case 'local.sessions': {
          const result = await localSessions(command, callPlugin)
          operation.result({
            outcome: !result.source && result.sessionsRoot === undefined ? 'local-unlinked' : 'local-listed',
            sessions: result.sessions.length, verification: result.verification.state,
            served: result.cached === true ? 'cache' : 'read',
            complete: result.complete, delivered: result.progress.delivered, total: result.progress.total,
          })
          return result
        }
        case 'local.sync': {
          if (!command.sourceKey) invalidateSourcesCache?.()
          const result = await localSync(command, callPlugin)
          operation.event('local.synced', {
            outcome: result.outcome, synced: result.synced.length, failed: result.failed.length, remaining: result.remaining,
          })
          operation.result({ outcome: result.outcome, synced: result.synced.length, failed: result.failed.length })
          return result
        }
        case 'local.openFolder': {
          const result = await openSessionFolder(command)
          operation.result({ outcome: 'folder-opened' })
          return result
        }
        case 'sync.trigger': {
          invalidateSourcesCache?.()
          const result = await syncTrigger(command, callPlugin)
          operation.event('sync.triggered', { source: command.source ?? 'manual', replaced: lastSyncReplaced() })
          operation.result({ outcome: result.outcome, uploaded: result.uploaded, pending: result.pending, running: result.running })
          return result
        }
        case 'tasks.list': {
          const projection = await tasks.status()
          const items = command.sessionView === 'recent' ? await tasks.recentSessions()
            : command.sessionView === 'ongoing' ? await tasks.list('session', Infinity, true, true)
            : await tasks.list(command.category, command.limit ?? 50, command.includeWaiting)
          const page: TasksPage = { items, limit: command.sessionView ? items.length : command.limit ?? 50, status: projection }
          operation.result({ outcome: 'tasks-listed', tasks: items.length })
          return page
        }
        case 'tasks.retry': {
          const result = await tasks.retry({
            ...(command.category === undefined ? {} : { category: command.category }),
            ...(command.subject === undefined ? {} : { subject: command.subject }),
          })
          const value: TaskMutationResult = { changed: result.changed, status: await tasks.status(), missing: result.missing }
          operation.event('tasks.retried', { tasks: result.changed })
          operation.result({ outcome: 'tasks-retried', tasks: result.changed, missing: result.missing.length })
          return value
        }
      }
    })
  }

  let settingsWork: Promise<unknown> = Promise.resolve()
  const dispatch = (command: DataPlatformCommand, callPlugin: CallClientPlugin | undefined): Promise<unknown> => {
    if (command.action !== 'collection.configure' && command.action !== 'consent.set') {
      return executeCommand(command, callPlugin)
    }
    const run = () => executeCommand(command, callPlugin)
    settingsWork = settingsWork.then(run, run)
    return settingsWork
  }
  return { status, executeCommand: dispatch }
}
