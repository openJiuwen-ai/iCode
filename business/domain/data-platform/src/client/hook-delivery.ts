// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import type { TaskCategory } from '../contract.js'
import type { CapturePipeline } from './capture.js'
import { COMPONENT_ID, OTHER_WORKSPACE_STAGE, SESSION_REGISTER_STAGE, workspaceSubject } from './client-runtime.js'
import type { RepositoryIdentity } from '@icode-teams/internal-data-tools/git'
import { recordIcodeHookEvent, type readIcodeHookEvent } from './hook-event.js'
import { discoverSessionRepository } from './hook-registration.js'
import { MAX_DISCOVERED_REPOSITORIES, containingKnownRepositories, RepositoryIdentityError } from '@icode-teams/internal-data-tools/repository-discovery'
import type { SharedSessionClient } from './shared-session/client.js'
import type { LocalStore, StoreLogger } from './store.js'
import type { SubmitTaskRequest } from './task-queue.js'

export type IcodeHookDelivery = NonNullable<ReturnType<typeof readIcodeHookEvent>>

export interface HookDeliveryDeps {
  ctx: Context
  dataDir: string
  version: string
  store: LocalStore
  capture: CapturePipeline
  sharedSessions: SharedSessionClient
  logger: StoreLogger
  repositories(): Promise<RepositoryIdentity[]>
  serializeHookTransaction<T>(run: () => Promise<T>): Promise<T>
  rememberDiscoveredRepositories(identities: RepositoryIdentity[]): Promise<string[]>
  admitTask(request: SubmitTaskRequest): Promise<{ outcome: 'queued'; replaced: boolean } | { outcome: 'rejected'; code: string; reason: string }>
  wakeRunner(category: TaskCategory): Promise<void>
  wakeSharedSessions(): void
}

export interface HookDeliveryHandlers {
  handleIcodeHookEvent(hookEvent: IcodeHookDelivery): Promise<{ recorded: boolean; trigger: boolean; repositories: number; hookReceipt?: { sessionId: string; source?: string } }>
}

export function createHookDeliveryHandlers(deps: HookDeliveryDeps): HookDeliveryHandlers {
  const {
    ctx, dataDir, version, store, capture, sharedSessions, logger,
    repositories, serializeHookTransaction, rememberDiscoveredRepositories,
    admitTask, wakeRunner, wakeSharedSessions,
  } = deps

  const handleIcodeHookEvent = async (hookEvent: IcodeHookDelivery) => {
    return await ctx.observe.run('data.client.hook.event', { componentId: COMPONENT_ID, version, 'hook.event': hookEvent.event }, async operation => {
      const record = await recordIcodeHookEvent({ dataDir, event: hookEvent.event, payload: hookEvent.payload })
      operation.event('hook.recorded', { event: hookEvent.event, trigger: record.trigger })
      if (record.trigger && record.sessionId) { await sharedSessions.changed(record.sessionId); wakeSharedSessions() }
      let registered = 0
      let admittedSource: string | undefined
      const startEvent = hookEvent.event === 'session_start'
      const recoverOrigin = !startEvent && record.sessionId !== undefined && record.cwd !== undefined
        && store.consentState().enabled
        && await capture.sessionOrigin(record.sessionId) === undefined
      if ((startEvent || recoverOrigin) && record.cwd !== undefined) {
        if (recoverOrigin) {
          logger.warn('data.client.hook.origin-recovered', { event: hookEvent.event })
          operation.event('hook.origin.recovered', { event: hookEvent.event })
        }
        let repository: RepositoryIdentity | undefined
        try {
          repository = await discoverSessionRepository(record.cwd)
        } catch (error) {
          if (!(error instanceof Error && error.cause instanceof RepositoryIdentityError)) throw error
          logger.warn('data.client.hook.repository-unresolved', { cwd: record.cwd, reason: error.cause.reason })
          operation.event('hook.repository.unresolved', { reason: error.cause.reason })
        }
        const known = await repositories()
        const inside = await containingKnownRepositories(record.cwd, known, {
          limit: Math.max(0, MAX_DISCOVERED_REPOSITORIES - (repository === undefined ? 0 : 1)),
        })
        if (inside.skipped) logger.warn('data.client.repositories.inside-cwd-skipped', { skipped: inside.skipped, limit: MAX_DISCOVERED_REPOSITORIES })
        if (inside.vanished.length) logger.warn('data.client.repositories.vanished', { repositories: inside.vanished.length, first: inside.vanished[0] })
        const originRepositories = [...(repository === undefined ? [] : [repository]), ...inside.repositories]
          .filter((item, index, all) => all.findIndex(other => other.identity === item.identity) === index)
        if (record.sessionId !== undefined) {
          await capture.recordSessionOrigin({
            sessionId: record.sessionId,
            cwd: record.cwd,
            startedAt: record.at,
            repositories: originRepositories,
          })
          if (store.consentState().enabled) {
            for (const item of originRepositories) {
              const mirrored = await admitTask({
                category: 'workspace', stage: OTHER_WORKSPACE_STAGE,
                subject: workspaceSubject(record.sessionId, item.identity),
              })
              if (mirrored.outcome === 'rejected') operation.event('hook.workspace.rejected', { code: mirrored.code })
            }
          }
        }
        if (originRepositories.length) await wakeRunner('workspace')
        operation.event('workspace.origin', { repositories: originRepositories.length })
        const newRepository = repository !== undefined && !known.some(item => item.identity === repository.identity)
          ? repository
          : undefined
        if (newRepository !== undefined) {
          const session = await serializeHookTransaction(async () => {
            if (!store.consentState().enabled) return 'aborted' as const
            return await rememberDiscoveredRepositories([newRepository])
          })
          if (session === 'aborted') {
            logger.warn('data.client.repositories.aborted', { reason: 'consent-disabled' })
            operation.event('hook.repositories.aborted', { reason: 'consent-disabled' })
          } else {
            registered = session.length
            if (registered) operation.event('hook.repositories', { repositories: registered })
          }
        } else if (!store.consentState().enabled) {
          logger.warn('data.client.repositories.aborted', { reason: 'consent-disabled' })
          operation.event('hook.repositories.aborted', { reason: 'consent-disabled' })
        }
      }
      if (record.trigger && (hookEvent.event === 'after_turn' || hookEvent.event === 'session_end') && record.sessionId !== undefined) {
        if (!store.consentState().enabled) {
          operation.event('hook.tasks.aborted', { reason: 'consent-disabled' })
        } else {
          const admitted = await admitTask({ category: 'session', subject: record.sessionId, source: hookEvent.event, stage: SESSION_REGISTER_STAGE, waitForCapacity: true })
          if (admitted.outcome === 'rejected') {
            operation.event('hook.tasks.rejected', { code: admitted.code })
            throw new Error(admitted.reason)
          } else {
            admittedSource = hookEvent.event
            operation.event('hook.tasks', { replaced: admitted.replaced })
            await wakeRunner('session')
          }
        }
      }
      operation.result({ outcome: 'hook-recorded', trigger: record.trigger, repositories: registered })
      return {
        recorded: true, trigger: record.trigger, repositories: registered,
        ...(record.trigger && record.sessionId ? { hookReceipt: {
          sessionId: record.sessionId,
          ...(admittedSource === undefined ? {} : { source: admittedSource }),
        } } : {}),
      }
    })
  }

  return { handleIcodeHookEvent }
}
