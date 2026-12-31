// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { runSql, tableName } from './portable.js'
import { createHash } from 'node:crypto'
import { registerProjectWorkModule } from './project-work.js'
import { isProjectWorkCommand } from '../../contracts/work.js'
import { isMissionCommand } from '../../contracts/mission.js'
import { isDeliveryAction } from '../../contracts/commands.js'
import { checkedTaskKernelCommand, isTaskKernelCommand } from '../../contracts/task-kernel.js'
import { BLUEPRINT_OTHER_DOMAIN_KEY } from '@icode-teams/plugin-sdk/foundation/workspace'
import { TaskKernelService } from './task-kernel.js'
import { TaskConfigurationService } from './task-configuration.js'
import { TaskSessions } from './task-session.js'
import { TrialBasisContent } from './trial-basis-content.js'
import { TaskMaterialsService } from './task-materials.js'
import { TaskRelationsService } from './task-relations.js'
import { TaskSourcesService } from './task-sources.js'
import { readSynchronizedIssue } from './task-sync-item.js'
import { TaskSyncService } from './task-sync.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, PluginDatabase, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedCommand, type TeamCollabCommand, type TeamDeliverySummaryCommand } from '../contract.js'
import { teamDeliverySummary } from './team-delivery-summary.js'
import { fail } from './store.js'
import { migrate } from './migrate.js'

import { packedReleaseGuidance } from './releases/guidance.js'
import { registerReleaseModule } from './releases/index.js'
import { isReleaseCommand } from '../shared/releases/validation.js'
import { registerDeliveryModule } from './delivery/module.js'
import { projectDeliveryAccess } from './delivery/project.js'
import { deliveryInputProvider } from './delivery/inputs.js'

declare const BUNDLE_VERSION: string
declare const TASK_DELIVERY_GUIDANCE: { id: string; componentId: string; version: string; sha256: string }
export const version = BUNDLE_VERSION

const COMPONENT = 'team-collaboration-server'
const DOMAIN_SYNC_ACTIONS = new Set(['progress.append', 'node.complete', 'node.action.decide'])
const SESSION_TASK_META_SYNC_ACTIONS = new Set([
  'task.attributes.update',
  'task.cancel',
  'task.reopen',
  'task.action.decide',
  'node.start',
  'node.complete',
  'node.reopen',
  'node.action.decide',
  'node.applicability.decide',
  'task.flow.apply',
  'task.change.decide',
  'task.type.change',
])

function compactDomainSyncText(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/\0/g, '').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`
}

interface CommittedTaskDomainReceipt {
  state?: unknown
  data?: {
    task?: {
      projectId?: unknown
      taskId?: unknown
      displayKey?: unknown
      title?: unknown
      status?: unknown
      purpose?: unknown
      primaryDomain?: unknown
      relatedDomains?: unknown
    }
    node?: {
      nodeId?: unknown
      title?: unknown
      round?: {
        state?: unknown
      }
    }
    reference?: {
      id?: unknown
      decisionId?: unknown
    }
  }
}

export async function syncCommittedTaskProgressToDomain(
  rawCommand: unknown,
  result: unknown,
  peer: CallBusinessPlugin,
  logger: { warn: (...args: unknown[]) => void },
  onSyncFailed?: (details: Record<string, string>) => void,
  _db?: PluginDatabase,
  hasPeerPlugin?: (componentId: string) => boolean,
): Promise<void> {
  if (!rawCommand || typeof rawCommand !== 'object' || Array.isArray(rawCommand)) return
  const command = rawCommand as {
    action?: unknown
    operationId?: unknown
    scope?: { projectId?: unknown; taskId?: unknown; nodeId?: unknown }
    input?: { entryId?: unknown; text?: unknown; reason?: unknown; decision?: unknown }
  }
  if (typeof command.action !== 'string') return
  const actionName = command.action
  const isProgressSync = DOMAIN_SYNC_ACTIONS.has(actionName)
  const isMetaSync = SESSION_TASK_META_SYNC_ACTIONS.has(actionName)
  if (!isProgressSync && !isMetaSync) return

  const receipt = result as CommittedTaskDomainReceipt | undefined
  if (!receipt || receipt.state !== 'committed') return
  const task = receipt.data?.task
  if (task?.purpose !== 'ordinary') return
  const projectId = typeof task?.projectId === 'string' && task.projectId.trim() ? task.projectId.trim() : ''
  const taskId = typeof task?.taskId === 'string' && task.taskId.trim() ? task.taskId.trim() : ''
  if (!projectId || !taskId) return

  if (isMetaSync && (!hasPeerPlugin || hasPeerPlugin('session-management-server'))) {
    const relatedDomains = Array.isArray(task.relatedDomains)
      ? task.relatedDomains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0).map(d => d.trim())
      : []
    const primaryDomain = typeof task.primaryDomain === 'string' && task.primaryDomain.trim() ? task.primaryDomain.trim() : null
    const taskTitle = typeof task.title === 'string' && task.title.trim() ? compactDomainSyncText(task.title, 256) : undefined
    const displayKey = compactDomainSyncText(taskId, 128)
    try {
      await peer('session-management-server', {
        action: 'project-session.reference.update-task-meta',
        projectId,
        taskId,
        taskMeta: {
          ...(displayKey ? { displayKey } : {}),
          ...(taskTitle ? { taskTitle } : {}),
          primaryDomain,
          relatedDomains,
        },
      })
    } catch (error) {
      logger.warn('post-commit unified session task-meta sync failed', {
        action: command.action,
        projectId,
        taskId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (!isProgressSync) return
  const domainKey = typeof task?.primaryDomain === 'string' && task.primaryDomain.trim() ? task.primaryDomain.trim() : ''
  if (!domainKey || domainKey === BLUEPRINT_OTHER_DOMAIN_KEY) return
  if (hasPeerPlugin && !hasPeerPlugin('project-blueprint-server')) return

  let linkedSessionIds: string[] = []
  if (!hasPeerPlugin || hasPeerPlugin('session-management-server')) {
    try {
      const res = await peer('session-management-server', {
        action: 'project-session.references.for-task',
        projectId,
        taskId,
      }) as { references?: Array<{ sessionId?: unknown }> } | undefined
      const ids = new Set<string>()
      for (const ref of Array.isArray(res?.references) ? res.references : []) {
        if (typeof ref.sessionId === 'string' && ref.sessionId) ids.add(ref.sessionId)
      }
      linkedSessionIds = [...ids].sort()
    } catch (error) {
      logger.warn('post-commit task session lookup failed', { projectId, taskId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const taskTitle = typeof task?.title === 'string' && task.title.trim() ? compactDomainSyncText(task.title, 160) : taskId
  const node = receipt.data?.node
  const nodeTitle = typeof node?.title === 'string' && node.title.trim() ? compactDomainSyncText(node.title, 120) : ''

  let eventKey = ''
  let progressSummary = ''
  let activityTitle = ''

  if (command.action === 'progress.append') {
    eventKey = String(receipt.data?.reference?.id ?? command.input?.entryId ?? command.operationId ?? '').trim()
    const rawText = typeof command.input?.text === 'string' ? command.input.text : ''
    progressSummary = compactDomainSyncText(nodeTitle ? `[${nodeTitle}] ${rawText}` : rawText, 1000)
    activityTitle = compactDomainSyncText(nodeTitle ? `${taskTitle} · ${nodeTitle}` : taskTitle, 200)
  } else if (
    command.action === 'node.complete'
    || (command.action === 'node.action.decide' && command.input?.decision === 'accept' && node?.round?.state === 'completed')
  ) {
    eventKey = String(receipt.data?.reference?.decisionId ?? command.operationId ?? '').trim()
    const label = nodeTitle || (typeof command.scope?.nodeId === 'string' ? command.scope.nodeId : '节点')
    const reason = typeof command.input?.reason === 'string' ? compactDomainSyncText(command.input.reason, 800) : ''
    progressSummary = compactDomainSyncText(reason ? `完成节点「${label}」：${reason}` : `完成节点「${label}」`, 1000)
    activityTitle = compactDomainSyncText(`${taskTitle} · 完成节点「${label}」`, 200)
  }

  if (!eventKey || !progressSummary || !activityTitle) return

  const digest = createHash('sha256').update(`${projectId}\n${taskId}\n${command.action}\n${eventKey}`).digest('hex').slice(0, 48)
  const activityOperationId = `task-sync-act:${digest}`
  const progressOperationId = `task-sync-prog:${digest}`
  const activitySummary = compactDomainSyncText(progressSummary, 4000)
  const progressFullSummary = compactDomainSyncText(`[任务进展] ${taskTitle}：${progressSummary}`, 4000)

  try {
    await peer('project-blueprint-server', {
      action: 'project.domain.activity.record',
      operationId: activityOperationId,
      projectId,
      domainKey,
      nodeKind: 'task',
      nodeRef: taskId,
      title: activityTitle,
      summary: activitySummary,
      ...(linkedSessionIds.length > 0 ? { sessionIds: linkedSessionIds.slice(0, 50) } : {}),
    })
    await peer('project-blueprint-server', {
      action: 'project.domain.progress.update',
      operationId: progressOperationId,
      projectId,
      domainKey,
      summary: progressFullSummary,
      highlights: [],
      blockers: [],
      contractChanges: [],
      source: 'task-sync',
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    logger.warn('post-commit domain progress sync failed', {
      action: command.action,
      projectId,
      taskId,
      domainKey,
      error: reason,
    })
    onSyncFailed?.({
      action: actionName,
      projectId,
      taskId,
      domainKey,
      error: reason,
    })
  }
}

export default async function teamCollaboration(ctx: Context, config: ServerPluginConfig) {
  if (!config.database) throw new Error('team-collaboration-server requires ServerPluginConfig.database')
  const logger = ctx.logger('team-collaboration')
  const database = config.database
  await migrate(database)
  const missionGuidance = TASK_DELIVERY_GUIDANCE
  const taskKernel = new TaskKernelService(database, config.hasPeerPlugin)
  const taskConfiguration = new TaskConfigurationService(database, config.hasPeerPlugin)
  if (!config.objectStorage) throw new Error('team-collaboration-server requires host object storage for Task materials')
  const taskMaterials = new TaskMaterialsService(database, config.objectStorage, taskKernel)
  const delivery = registerDeliveryModule(ctx, database, config.objectStorage, version, missionGuidance)
  const taskSessions = new TaskSessions(
    database,
    taskKernel,
    missionGuidance,
    new TrialBasisContent(config.objectStorage),
    taskMaterials,
    (event, attrs) => logger.warn(event, attrs),
    config.hasPeerPlugin,
  )
  const taskRelations = new TaskRelationsService(database, taskKernel)
  const taskSources = new TaskSourcesService(database, taskKernel, config.hasPeerPlugin)
  const taskSync = new TaskSyncService(database, config.hasPeerPlugin)
  const projectWorks = registerProjectWorkModule(ctx, database, missionGuidance, BUNDLE_VERSION, config.hasPeerPlugin)
  const releases = registerReleaseModule(ctx, database, { guidance: packedReleaseGuidance(), taskSummaries: (projectId, taskIds, subject, peer) => taskKernel.taskSummaries(projectId, taskIds, subject, peer) })

  ctx.provide(COMPONENT, {
    version,
    async health() {
      await database.query('SELECT 1')
      return true
    },
    async background(value: unknown, principal?: BusinessPrincipal, peer?: CallBusinessPlugin, signal?: AbortSignal) {
      const subject = principal?.subject ?? fail(401, 'business identity is required')
      if (!peer || !signal) return fail(503, 'background authorization unavailable')
      return taskSync.batch(value, subject, peer, signal)
    },
    managementSnapshot: async () => {
      const tasks = await runSql<{ count: number }>(database, `SELECT count(*)${database.dialect==='postgres' ? '::int' : ''} AS count FROM ${tableName(database,'task_kernel_tasks')}`)
      return { tasks: tasks.rows[0].count }
    },
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin): Promise<unknown> {
      const sessionAction = (value as { action?: unknown } | undefined)?.action
      if (typeof sessionAction === 'string' && ['task.configuration.project.adopt', 'task.configuration.permissions', 'task.configuration.type.get', 'task.configuration.type.list', 'task.configuration.type.publish', 'task.configuration.application.get', 'task.configuration.application.replace'].includes(sessionAction)) {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'configuration authorization is unavailable')
        return ctx.observe.run(`collab.${sessionAction}`, { componentId: COMPONENT, version, 'business.scope': 'team-collaboration' }, async operation => {
          const result = await taskConfiguration.call(value, subject, peer)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (sessionAction === 'task.configuration.effective') {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        return ctx.observe.run('collab.task.configuration.effective', { componentId: COMPONENT, version, 'business.scope': 'team-collaboration' }, async operation => {
          const result = await taskConfiguration.effective(value, subject, peer)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (typeof sessionAction === 'string' && sessionAction.startsWith('task.sync.')) {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        return ctx.observe.run(`collab.${sessionAction}`, { componentId: COMPONENT, version, 'business.scope': 'team-collaboration' }, () => taskSync.call(value, subject, peer))
      }
      if (sessionAction === 'task.sync-source.get') {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        return ctx.observe.run('collab.task.sync-source.get', { componentId: COMPONENT, version, 'business.scope': 'team-collaboration' }, () => readSynchronizedIssue(database, value, subject, peer))
      }
      if (typeof sessionAction === 'string' && (sessionAction.startsWith('task.session.') || sessionAction.startsWith('task.continuation.') || sessionAction.startsWith('task.material.') || sessionAction.startsWith('task.relation.') || sessionAction.startsWith('task.source.') || sessionAction.startsWith('task.content.'))) {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        return ctx.observe.run(`collab.task.${sessionAction}`, { componentId: COMPONENT, version, action: sessionAction, 'business.scope': 'team-collaboration' }, async operation => {
          const reference = (value as { reference?: unknown }).reference
          const referenceKind = (reference as { kind?: unknown } | undefined)?.kind
          const deliveryContentProviders = () => ({ projectAccess: projectDeliveryAccess(peer, subject).projectAccess, validateInputs: deliveryInputProvider(peer, config.hasPeerPlugin) })
          const result = sessionAction === 'task.content.resolve'
            ? referenceKind === 'task-material'
              ? await taskMaterials.resolve(reference, subject, peer)
              : referenceKind === 'delivery-artifact'
                ? await delivery.resolve(reference, subject, deliveryContentProviders())
                : await taskSessions.content(reference, subject, peer)
            : sessionAction === 'task.content.upload.resolve'
              ? referenceKind === 'delivery-artifact'
                ? await delivery.uploadDescriptor(reference, subject, deliveryContentProviders())
                : await taskMaterials.uploadDescriptor(reference, subject, peer)
            : sessionAction.startsWith('task.material.') ? await taskMaterials.call(value, subject, peer)
            : sessionAction.startsWith('task.relation.') ? await taskRelations.call(value, subject, peer)
            : sessionAction.startsWith('task.source.') ? await taskSources.call(value, subject, peer)
            : await taskSessions.call(value, subject, peer)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (isTaskKernelCommand(value)) {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        let command
        try { command = checkedTaskKernelCommand(value) } catch { return fail(400, 'invalid task command', 'invalid-input') }
        return ctx.observe.run(`collab.task.${command.action}`, {
          componentId: COMPONENT, version, action: command.action, 'business.scope': 'team-collaboration',
        }, async operation => {
          const result = await taskKernel.call(command, subject, peer)
          await syncCommittedTaskProgressToDomain(command, result, peer, logger, details => {
            operation.event('task.domain-sync.failed', details)
          }, database, config.hasPeerPlugin)
          operation.result({ outcome: 'completed', projectId: command.scope.projectId, ...('taskId' in command.scope ? { taskId: command.scope.taskId } : {}) })
          return result
        })
      }
      if (isReleaseCommand(value)) return releases.call(value, principal, callPlugin)
      if (isProjectWorkCommand(value)) {
        const subject=principal?.subject??fail(401,'business identity is required')
        const peer=callPlugin??fail(503,'Project work providers are unavailable')
        return projectWorks.call(value,subject,peer,async command=>{
          const result = await taskKernel.call(command,subject,peer)
          await syncCommittedTaskProgressToDomain(command, result, peer, logger, undefined, database, config.hasPeerPlugin)
          return result
        })
      }
      if (isMissionCommand(value)) {
        if (!principal?.subject) return fail(401, 'business identity is required')
        return fail(400, 'Mission operations have been replaced by the unified task contract', 'contract-removed')
      }
      if (isDeliveryAction(value)) {
        if (!principal?.subject) return fail(401, 'business identity is required')
        return fail(400, 'Delivery task operations have been replaced by the unified task contract', 'contract-removed')
      }
      if (sessionAction === 'team.delivery.summary') {
        const subject = principal?.subject ?? fail(401, 'business identity is required')
        const peer = callPlugin ?? fail(503, 'project authorization is unavailable')
        let command: TeamDeliverySummaryCommand
        try {
          const parsed = checkedCommand(value)
          if (parsed.action !== 'team.delivery.summary') return fail(400, 'invalid team collaboration command', 'invalid-input')
          command = parsed
        } catch {
          return fail(400, 'invalid team collaboration command', 'invalid-input')
        }
        return ctx.observe.run('collab.team.delivery.summary', {
          componentId: COMPONENT,
          version,
          action: command.action,
          'business.scope': 'team-collaboration',
        }, async operation => {
          const result = await teamDeliverySummary(database, command, subject, peer, config.hasPeerPlugin)
          operation.result({ outcome: 'completed', teamId: command.teamId ?? '', mine: command.mine === true })
          return result
        })
      }
      let command: TeamCollabCommand
      try {
        command = checkedCommand(value)
      } catch {
        return fail(400, 'invalid team collaboration command')
      }
      if (command.action === 'status') return { available: true, version, ...(principal?.subject ? { userId: principal.subject } : {}) }
      return fail(400, 'unsupported team collaboration command')
    },
  })
}
