// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeEntryJob } from './entry-observation.js'
import { ambiguousExternalError, createAgentPhaseRunner, runInAgentExecution } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { taskConfigurationAssistant } from './assistant.js'
import { checkedBusinessInvocationContext, isConfigurationInvocation, checkBusinessInvocationAuthority, type BusinessInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/cli-scope'
import { ICodeEntryJobs } from './icode-entry-jobs.js'
import { ICodeEntryCoordinator } from './icode-entry.js'
import type { WorkInvocationContext } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { resolveTaskAssistantScope } from './assistant-scope.js'
import type { ICodeEntryCommand, ICodeEntryPreviewCommand, ICodeRecentSessionsCommand, ICodeAssociatedSessionsCommand } from '../../contracts/icode-entry.js'
import { hasSessionManagementPlugin, isTaskSessionAction, taskSessionAction } from './task-session.js'
import { withProgressSession } from '@icode-teams/plugin-sdk/foundation/agent-runtime/progress-session'
import { progressScope } from './progress-scope.js'
import { taskMaterialCliCall } from './task-materials.js'
import { executeTaskExtensionCli } from './task-extension-cli.js'
import { taskSourceCliCall } from './task-sources.js'
import { checkedTaskSourceCommand, type TaskSourceCommand } from '../../contracts/task-sources.js'
import { checkedTaskMaterialCommand, type TaskMaterialCommand } from '../../contracts/task-materials.js'
import { checkedTaskRelationCommand, type TaskRelationCommand } from '../../contracts/task-relations.js'
import { checkedTaskKernelCommand, isTaskKernelCommand, type TaskKernelCommand } from '../../contracts/task-kernel.js'
import { checkedTaskConfigurationCommand, checkedTaskConfigurationEffective, type TaskConfigurationWriteCommand, type TaskConfigurationEffectiveCommand } from '../../contracts/task-configuration.js'
import { checkedTaskSyncCommand } from '../../contracts/task-sync.js'
import { executeTaskKernelCli, isTaskKernelCli, type TaskKernelCliInput } from './task-kernel-cli.js'
import { TaskCliTransitionGuard } from './task-transition-guard.js'
import { executeConfigurationCli, isTaskConfigurationCli, type TaskConfigurationCliInput } from './task-configuration-cli.js'
import { projectWorkLaunch } from './project-work.js'
import { executeProjectWorkCli, isProjectWorkCli } from './project-work-cli.js'
import { executeSyncWorkCli, isSyncWorkCli, type SyncWorkCliInput } from './sync-work-cli.js'
import { checkedProjectWorkCommand, isProjectWorkCommand, isProjectWorkLaunch, type ProjectWorkCommand, type ProjectWorkLaunchCommand } from '../../contracts/work.js'
import { isMissionLaunch, missionLaunch } from './mission-work.js'
import type { MissionLaunchCommand } from '../../contracts/work.js'
import { executeMissionCli, isMissionCli } from './mission-cli.js'
import { checkedMissionCommand, isMissionCommand, type MissionCommand } from '../../contracts/mission.js'
import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin, ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { AccountCommand } from '@icode-teams/plugin-sdk/foundation/identity'
import { checkedCommand, SYNC_CALL_BOUND_MS } from '../contract.js'
import type { TeamCollabCommand } from '../contract.js'
import { checkedDeliveryCommand, isDeliveryAction, type DeliveryCommand } from '../../contracts/commands.js'
import { collaborationWork, isCollaborationWorkCommand, type CollaborationWorkCommand } from './work-launch.js'
import { attachDeliverySession, type AttachDeliverySession } from './delivery-session.js'
import { executeDeliveryCli, isDeliveryCliCommand, type DeliveryCliInput } from './delivery-cli.js'
import { executeReleaseCli, isReleaseCliCommand } from './releases/cli.js'
import { checkedReleaseCommand, isReleaseCommand } from '../shared/releases/validation.js'
import type { ReleaseCommand } from '../shared/releases/contract.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export type TeamCollabClientCommand = ICodeEntryCommand | ICodeEntryPreviewCommand | ICodeRecentSessionsCommand | ICodeAssociatedSessionsCommand | TaskMaterialCommand | TaskRelationCommand | TaskSourceCommand
  | { action: 'icode.environment.preview'; projectId: string }
  | TaskConfigurationWriteCommand | TaskConfigurationEffectiveCommand
  | TeamCollabCommand
  | TaskKernelCommand
  | TaskKernelCliInput
  | TaskConfigurationCliInput
  | SyncWorkCliInput
  | MissionCommand
  | ProjectWorkCommand
  | ProjectWorkLaunchCommand
  | MissionLaunchCommand
  | DeliveryCommand
  | AttachDeliverySession
  | CollaborationWorkCommand
  | DeliveryCliInput
  | ReleaseCommand
  | { action: `release-cli.${string}`; values: unknown }

export default function teamCollaboration(ctx: Context, config: ClientPluginConfig) {
  const configurationAssistant = taskConfigurationAssistant(config)

  const logger = ctx.logger('team-collaboration')
  const phases = createAgentPhaseRunner(ctx.observe, { componentId: 'team-collaboration', version })
  const entryJobs = new ICodeEntryJobs(config, error => logger.warn('iCode entry job failed: %s', error),
    (command, run, hasPending) => observeEntryJob(ctx.observe, version, command, run, hasPending))
  ctx.effect(() => () => entryJobs.dispose())

  const forward = (callPlugin: CallClientPlugin | undefined, input: TeamCollabCommand | TaskKernelCommand | DeliveryCommand | ReleaseCommand | MissionCommand | ProjectWorkCommand) => {
    if (!callPlugin) throw new Error('client plugin call contract is required')
    const command: AccountCommand = {
      action: 'invoke', componentId: 'team-collaboration-server', input,
      ...(isDeliveryAction(input) ? { timeoutMs: SYNC_CALL_BOUND_MS } : {}),
    }
    return callPlugin('account-access', command)
  }

  const transitionGuard = new TaskCliTransitionGuard()

  ctx.provide('team-collaboration', {
    version,
    health: () => true,
    async call(input: TeamCollabClientCommand, callPlugin?: CallClientPlugin, _caller?: ClientPluginCaller, requestContext?: ClientPluginRequestContext) {
      const localAction = (input as { action?: string }).action
      if (localAction?.startsWith('assistant.session.') || (localAction === 'context.authorize' || localAction === 'context.directory.resolve') && 'businessContextId' in input) {
        if (!callPlugin) throw new Error('Configuration session Owner is unavailable')
        return ctx.observe.run('collab.configuration.session', { componentId: 'team-collaboration', action: localAction }, () => configurationAssistant.sessions.handle(input, callPlugin))
      }
      if ((input as { action?: string }).action === 'assistant.cli.scope') {
        if (!callPlugin || Object.keys(input).sort().join(',') !== 'action,reference') throw new Error('Assistant CLI scope requires its Owner')
        const reference = (input as unknown as { reference: { invocation?: unknown } }).reference
        const invocation = checkedBusinessInvocationContext(reference?.invocation)
        return ctx.observe.run('collab.assistant.scope', { componentId: 'team-collaboration' }, () => isConfigurationInvocation(invocation) ? configurationAssistant.sessions.handle(input, callPlugin) : resolveTaskAssistantScope(reference, callPlugin, config))
      }
      if (input.action === 'icode.environment.preview') {
        if (!callPlugin || Object.keys(input).sort().join(',') !== 'action,projectId') throw new Error('Invalid project execution environment preview')
        return ctx.observe.run('collab.icode.environment.preview', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).environment(input.projectId, callPlugin))
      }
      if (input.action === 'icode.entry.preview') {
        if (!callPlugin) throw new Error('Business peer unavailable')
        if (input.sourceRequestId !== undefined && typeof input.sourceRequestId !== 'string' || Object.keys(input).filter(key => key !== 'sourceRequestId').sort().join(',') !== (input.part === undefined ? 'action,scope' : 'action,part,scope') || input.part !== undefined && !['new', 'recent'].includes(input.part)) throw new Error('Invalid iCode preview command')
        return ctx.observe.run('collab.icode.preview', { componentId: 'team-collaboration' }, async () => { const preview = await new ICodeEntryCoordinator(config).preview(input.scope, callPlugin, input.part, input.sourceRequestId); const pendingOperation = await entryJobs.current(input.scope, callPlugin); return pendingOperation ? { ...preview, pendingOperation } : preview })
      }
      if (input.action === 'icode.entry.sessions') {
        if (!callPlugin || Object.keys(input).some(key => !['action', 'scope', 'offset'].includes(key))) throw new Error('Invalid associated session directory')
        return ctx.observe.run('collab.icode.sessions', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).associatedSessions(input.scope, callPlugin, input.offset))
      }
      if (input.action === 'icode.entry.recent') {
        if (!callPlugin || Object.keys(input).sort().join(',') !== 'action,projectId') throw new Error('Invalid recent iCode session command')
        return ctx.observe.run('collab.icode.recent', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).recentSessions(input.projectId, callPlugin))
      }
      if (input.action === 'icode.entry.open' || input.action === 'icode.entry.check' || input.action === 'icode.entry.status') {
        if (!callPlugin) throw new Error('Client plugin call contract is required')
        return ctx.observe.run('collab.icode.entry', { componentId: 'team-collaboration', action: input.action }, () => entryJobs.call(input, callPlugin))
      }
      let requestIdentity: Promise<ReturnType<typeof checkedClientRequestIdentity>> | undefined
      const extensionForward = async (command: unknown, invocation?: BusinessInvocationContext) => {
        if (!callPlugin) throw new Error('Client plugin call contract is required')
        requestIdentity ??= callPlugin('account-access', { action: 'request-identity' }).then(checkedClientRequestIdentity)
        const current = await requestIdentity
        const identity = invocation ? checkBusinessInvocationAuthority(invocation, current) : current
        if (invocation && (command as { action?: string }).action?.startsWith('task.configuration.')) {
          if (isConfigurationInvocation(invocation)) await configurationAssistant.check(command, invocation, callPlugin)
          else {
            const scope = await resolveTaskAssistantScope({ invocation }, callPlugin, config)
            if (!scope.commands.some(grant => (grant.commandId === 'task-configuration-read' || grant.commandId === 'task-configuration-write') && grant.actions?.includes(String((command as { action: string }).action)))) throw Object.assign(new Error('Task configuration action exceeds the original task capability'), { status: 403 })
          }
        }
        const forwardCommand = () => callPlugin('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId: 'team-collaboration-server', input: command, timeoutMs: 25_000 })
        const action = (command as { action?: unknown } | null)?.action
        const phase = action === 'result.submit' ? 'submit_result' : action === 'node.complete' ? 'confirm_business' : undefined
        if (!invocation || !phase) return forwardCommand()
        const scope = (command as { scope?: { projectId?: unknown; taskId?: unknown; nodeId?: unknown } } | null)?.scope
        const invocationScope = invocation.scope as { projectId?: unknown; taskId?: unknown; nodeId?: unknown }
        const sameTarget = !scope || (
          (scope.projectId === undefined || scope.projectId === invocationScope.projectId)
          && (scope.taskId === undefined || invocationScope.taskId === undefined || scope.taskId === invocationScope.taskId)
          && (scope.nodeId === undefined || invocationScope.nodeId === undefined || scope.nodeId === invocationScope.nodeId))
        if (!sameTarget) return forwardCommand()
        const inheritedOperationId = ctx.observe.headers()['x-icode-operation-id']
        return runInAgentExecution({ executionId: invocation.locator.requestId, inheritedOperationId, mode: 'collaboration' },
          () => phases(phase, forwardCommand, { errorOutcome: ambiguousExternalError }))
      }
      const extensionCall = async (command: Record<string, unknown>): Promise<unknown> => {
        if (isTaskSessionAction(command)) {
          if (!callPlugin) throw new Error('Client plugin call contract is required')
          return taskSessionAction(command, callPlugin, config.businessUrl, undefined, undefined, undefined, config.components)
        }
        return extensionForward(checkedTaskRelationCommand(command))
      }
      if ((input as { action?: string }).action?.startsWith('task-extension.cli.')) return executeTaskExtensionCli(input, extensionCall)
      if (isSyncWorkCli(input)) {
        if (!callPlugin) throw new Error('Client plugin call contract is required')
        return executeSyncWorkCli(input, {
          sync: command => extensionForward(command),
          icode: async command => {
            if (command.action === 'icode.environment.preview') {
              if (Object.keys(command).sort().join(',') !== 'action,projectId') throw Object.assign(new Error('Invalid project execution environment preview'), { status: 400 })
              return ctx.observe.run('collab.icode.environment.preview', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).environment(command.projectId, callPlugin))
            }
            if (command.action === 'icode.entry.preview') {
              if (command.sourceRequestId !== undefined && typeof command.sourceRequestId !== 'string' || Object.keys(command).filter(key => key !== 'sourceRequestId').sort().join(',') !== (command.part === undefined ? 'action,scope' : 'action,part,scope') || command.part !== undefined && !['new', 'recent'].includes(command.part)) throw Object.assign(new Error('Invalid iCode preview command'), { status: 400 })
              return ctx.observe.run('collab.icode.preview', { componentId: 'team-collaboration' }, async () => { const preview = await new ICodeEntryCoordinator(config).preview(command.scope, callPlugin, command.part, command.sourceRequestId); const pendingOperation = await entryJobs.current(command.scope, callPlugin); return pendingOperation ? { ...preview, pendingOperation } : preview })
            }
            if (command.action === 'icode.entry.sessions') {
              if (Object.keys(command).some(key => !['action', 'scope', 'offset'].includes(key))) throw Object.assign(new Error('Invalid associated session directory'), { status: 400 })
              return ctx.observe.run('collab.icode.sessions', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).associatedSessions(command.scope, callPlugin, command.offset))
            }
            if (command.action === 'icode.entry.recent') {
              if (Object.keys(command).sort().join(',') !== 'action,projectId') throw Object.assign(new Error('Invalid recent iCode session command'), { status: 400 })
              return ctx.observe.run('collab.icode.recent', { componentId: 'team-collaboration' }, () => new ICodeEntryCoordinator(config).recentSessions(command.projectId, callPlugin))
            }
            return ctx.observe.run('collab.icode.entry', { componentId: 'team-collaboration', action: command.action }, () => entryJobs.call(command, callPlugin))
          },
          projectLaunch: command => projectWorkLaunch(command, callPlugin, c => forward(callPlugin, c), config),
          releaseLaunch: command => collaborationWork(command, callPlugin, c => forward(callPlugin, c), config.businessUrl),
          taskSession: command => taskSessionAction(command, callPlugin, config.businessUrl, undefined, undefined, undefined, config.components),
        })
      }
      if (isTaskConfigurationCli(input)) return executeConfigurationCli(input, extensionForward)
      if (input.action === 'task.configuration.effective') return extensionForward(checkedTaskConfigurationEffective(input))
      if (typeof input.action === 'string' && input.action.startsWith('task.configuration.')) return extensionForward(checkedTaskConfigurationCommand(input))
      if ((input as { action?: string }).action === 'task.sync-source.get' || (input as { action?: string }).action?.startsWith('task.sync.')) return extensionForward(checkedTaskSyncCommand(input))
      if (typeof input?.action === 'string' && input.action.startsWith('task.source.')) return 'values' in input ? taskSourceCliCall(input, extensionForward) : extensionForward(checkedTaskSourceCommand(input))
      const TASK_WRITE_AUTO_LINK_ACTIONS = new Set(['task.create', 'node.start', 'progress.append', 'result.submit'])
      const attachCurrentSessionAutoLink = async (
        cliResult: { status: string; value?: unknown },
        scope: { projectId: string; taskId: string; nodeId?: string } | undefined,
        trigger: string,
        invocation?: WorkInvocationContext,
      ) => {
        if (cliResult.status !== 'ok' || !scope || !callPlugin || !hasSessionManagementPlugin(config.components) || !cliResult.value || typeof cliResult.value !== 'object' || Array.isArray(cliResult.value)) return cliResult
        const receipt = (summary: Record<string, unknown>) => ({
          ...cliResult, value: { ...cliResult.value as Record<string, unknown>, sessionAutoLink: { trigger, ...summary } },
        })
        const unresolved = () => receipt({ status: 'unresolved', message: '任务已保存，未能确认当前项目的来源会话。可在「Agent 会话」中手动关联。' })
        try {
          let source: { adapterId: string; nativeSessionId: string }
          if (invocation) {
            if (invocation.scope.projectId !== scope.projectId) return unresolved()
            await resolveTaskAssistantScope({ invocation }, callPlugin, config)
            source = { adapterId: invocation.source.owner.adapterId, nativeSessionId: invocation.source.sessionId }
          } else {
            const env = requestContext?.cliSessionContext?.env
            if (!env || Object.keys(env).length === 0) return unresolved()
            const resolved = await callPlugin('agent-management', { action: 'session.current.resolve', env }) as {
              resolved?: boolean
              adapterId?: string
              nativeSessionId?: string
            } | null
            if (!resolved?.resolved || !resolved.adapterId || !resolved.nativeSessionId) return unresolved()
            source = { adapterId: resolved.adapterId, nativeSessionId: resolved.nativeSessionId }
          }
          const linked = await extensionForward({ action: 'task.session.auto-link', scope, ...source, trigger }, invocation) as {
            outcome?: string; sessionId?: string; referenceId?: string
          }
          if (linked?.outcome !== 'linked' && linked?.outcome !== 'pending') throw new Error('未收到有效的会话关联回执')
          return receipt({
            status: linked.outcome,
            ...source,
            ...(linked.sessionId ? { sessionId: linked.sessionId } : {}),
            ...(linked.referenceId ? { referenceId: linked.referenceId } : {}),
          })
        } catch (error) {
          ctx.observe.event('collab.task.session.auto-link-failed', {
            componentId: 'team-collaboration', projectId: scope.projectId, taskId: scope.taskId, trigger,
          }, error)
          return receipt({ status: 'error', message: '任务已保存，会话关联失败。可使用原操作标识重试，或在「Agent 会话」中手动关联。' })
        }
      }
      if (typeof input?.action === 'string' && input.action.startsWith('task.material.')) {
        if ('values' in input) {
          if (!callPlugin) throw new Error('Client plugin call contract is required')
          const isMaterialDeliver = String(input.action) === 'task.material.deliver'
          let deliveryInvocation: WorkInvocationContext | undefined
          let deliveredScope: { projectId: string; taskId: string; nodeId?: string } | undefined
          const trackedForward = (command: unknown, invocation?: WorkInvocationContext) => {
            if (isMaterialDeliver && command && typeof command === 'object') {
              const cmd = command as {
                scope?: { projectId?: unknown; taskId?: unknown; nodeId?: unknown }
                input?: { nodeId?: unknown }
              }
              const scope = cmd.scope
              if (typeof scope?.projectId === 'string' && typeof scope?.taskId === 'string') {
                const nodeId = typeof scope.nodeId === 'string' && scope.nodeId
                  ? scope.nodeId
                  : (typeof cmd.input?.nodeId === 'string' && cmd.input.nodeId ? cmd.input.nodeId : deliveredScope?.nodeId)
                deliveryInvocation = invocation
                deliveredScope = {
                  projectId: scope.projectId,
                  taskId: scope.taskId,
                  ...(nodeId ? { nodeId } : {}),
                }
              }
            }
            return extensionForward(command, invocation)
          }
          const result = await taskMaterialCliCall(ctx, input, trackedForward, callPlugin)
          return isMaterialDeliver
            ? attachCurrentSessionAutoLink(result, deliveredScope, 'material.deliver', deliveryInvocation)
            : result
        }
        return extensionForward(checkedTaskMaterialCommand(input))
      }
      if (typeof input?.action === 'string' && input.action.startsWith('task.relation.')) return extensionForward(checkedTaskRelationCommand(input))
      if (isTaskSessionAction(input)) {
        if (!callPlugin) throw new Error('Client plugin call contract is required')
        return taskSessionAction(input, callPlugin, config.businessUrl, undefined, undefined, undefined, config.components)
      }
      if (isTaskKernelCli(input)) {
        let executedWrite: { action: string; invocation?: WorkInvocationContext; scope: { projectId: string; taskId: string; nodeId?: string } } | undefined
        const result = await executeTaskKernelCli(input, (command, invocation) => {
          if (input.action === 'unified-task.cli.write' && TASK_WRITE_AUTO_LINK_ACTIONS.has(command.action)) {
            const s = command.scope as { projectId?: unknown; taskId?: unknown; nodeId?: unknown }
            if (typeof s.projectId === 'string' && typeof s.taskId === 'string') {
              executedWrite = {
                action: command.action, invocation,
                scope: {
                  projectId: s.projectId,
                  taskId: s.taskId,
                  ...(typeof s.nodeId === 'string' ? { nodeId: s.nodeId } : {}),
                },
              }
            }
          }
          return extensionForward(command, invocation)
        }, { guard: transitionGuard })
        if (input.action === 'unified-task.cli.write' && executedWrite) {
          return attachCurrentSessionAutoLink(result, executedWrite.scope, executedWrite.action, executedWrite.invocation)
        }
        return result
      }
      if (isTaskKernelCommand(input)) {
        const command = checkedTaskKernelCommand(input)
        if (command.action === 'task.changes.list') {
          try { return await extensionForward(command) }
          catch (error) {
            const status = (error as { status?: unknown } | null)?.status
            const code = (error as { code?: unknown } | null)?.code
            if (status === 409 && code === 'snapshot-required') return { contractVersion: 1, snapshotRequired: true }
            throw error
          }
        }
        return extensionForward(command)
      }
      if ((input as { action?: string })?.action === 'work.authorize') {
        const request = input as unknown as { action: string; projectId: string; associationId?: string; business: { componentId: string; purpose: string; objects: Array<{ type: string; id: string }> } }
        if (Object.keys(request).some(key => !['action', 'business', 'projectId', 'associationId'].includes(key)) || request.associationId !== undefined && typeof request.associationId !== 'string' || request.business?.componentId !== 'team-collaboration' || !Array.isArray(request.business.objects)) throw new Error('Invalid work authorization')
        const object = (type: string) => request.business.objects.find(item => item.type === type)?.id ?? ''
        let subject: string
        if (request.business.purpose === 'project-stage') {
          const result = await forward(callPlugin, { action: 'project.work.get', projectId: request.projectId, workId: object('project-work') }) as { subject: string }; subject = result.subject
        } else if (request.business.purpose === 'mission-work') {
          const result = await forward(callPlugin, object('work') ? { action: 'mission.work.get', projectId: request.projectId, missionId: object('mission'), workId: object('work') } : { action: 'mission.overview', projectId: request.projectId, missionId: object('mission') }) as { subject: string }; subject = result.subject
        } else if (request.business.purpose === 'task-node') {
          const taskId = object('task'), nodeId = object('node')
          const result = await forward(callPlugin, checkedTaskKernelCommand({ contractVersion: 1, action: 'node.context.get', scope: { projectId: request.projectId, taskId, nodeId } })) as { subject: string; task: { projectId: string; taskId: string }; node: { nodeId: string } }
          if (typeof result?.subject !== 'string' || !result.subject || result.task?.projectId !== request.projectId || result.task.taskId !== taskId || result.node?.nodeId !== nodeId) throw new Error('Invalid task context authority response')
          subject = result.subject
        } else {
          const result = await forward(callPlugin, checkedReleaseCommand(request.associationId ? { action: 'release.association.get', projectId: request.projectId, versionId: object('version'), associationId: request.associationId } : { action: 'release.context', projectId: request.projectId, versionId: object('version'), ...(object('feature') ? { featureId: object('feature') } : {}), ...(object('release') ? { releaseId: object('release') } : {}) })) as { principal: { subject: string } }; subject = result.principal.subject
        }
        if (!config.businessUrl) throw new Error('Business service binding unavailable')
        return { subject, serviceBinding: new URL(config.businessUrl).href }
      }
      if (isProjectWorkLaunch(input)) { if (!callPlugin) throw new Error('Agent management is unavailable'); return projectWorkLaunch(input, callPlugin, command => forward(callPlugin, command), config) }
      if (isProjectWorkCli(input)) { if (!callPlugin) throw new Error('Client call unavailable'); return withProgressSession(input, config.businessUrl, callPlugin, (value, observe) => executeProjectWorkCli(value, (command, invocation) => { observe(command); return extensionForward(command, invocation) }), progressScope) }
      if (isProjectWorkCommand(input)) return forward(callPlugin, checkedProjectWorkCommand(input))
      if (isMissionLaunch(input)) { if (!callPlugin) throw new Error('Agent management is unavailable'); return missionLaunch(input, callPlugin, command => forward(callPlugin, command), config.businessUrl) }
      if (isMissionCli(input)) { if (!callPlugin) throw new Error('Client call unavailable'); return withProgressSession(input, config.businessUrl, callPlugin, (value, observe) => executeMissionCli(value, command => { observe(command); return forward(callPlugin, command) }), progressScope) }
      if (isCollaborationWorkCommand(input)) {
        if (!callPlugin) throw new Error('client dependency is unavailable')
        return collaborationWork(input, callPlugin, command => forward(callPlugin, command), config.businessUrl)
      }
      if (input?.action === 'delivery.session.attach') {
        if (!callPlugin) throw new Error('client dependency is unavailable')
        return attachDeliverySession(input, callPlugin, command => forward(callPlugin, command), config.businessUrl)
      }
      if (isDeliveryCliCommand(input)) { if (!callPlugin) throw new Error('Client call unavailable'); return withProgressSession(input, config.businessUrl, callPlugin, (value, observe) => executeDeliveryCli(ctx, value, command => { observe(command); return forward(callPlugin, command) }, callPlugin), progressScope) }
      if (isReleaseCliCommand(input)) {
        if (!callPlugin) throw new Error('client dependency is unavailable')
        return withProgressSession(input as { action: string; values: unknown }, config.businessUrl, callPlugin, (value, observe) => executeReleaseCli(value, callPlugin, observe), progressScope)
      }
      if (isMissionCommand(input)) return forward(callPlugin, checkedMissionCommand(input))
      if (isDeliveryAction(input)) return forward(callPlugin, checkedDeliveryCommand(input))
      if (isReleaseCommand(input)) return forward(callPlugin, checkedReleaseCommand(input))
      if (input?.action === 'status' || input?.action === 'team.delivery.summary') {
        let command: TeamCollabCommand
        try {
          command = checkedCommand(input)
        } catch {
          throw Object.assign(new Error('invalid team collaboration command'), { status: 400 })
        }
        return forward(callPlugin, command)
      }
      throw Object.assign(new Error('invalid team collaboration command'), { status: 400 })
    },
  })
}
