// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedWorkInvocationRebuild } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import { createHash } from 'node:crypto'
import { rebuildInvocations } from './invocation-rebuild.js'
import { WorkLaunchCoordinator } from './work-launch.js'
import { ambiguousExternalError, createAgentPhaseRunner, currentAgentExecution, runInAgentExecution } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { classifyAgentExecutionError } from '@icode-teams/plugin-sdk/host'
import { ContextPackageCoordinator } from './context-coordinator.js'
import { SessionImportCoordinator } from './session-import.js'
import { SessionImportBaselineCoordinator } from './session-import-baseline.js'
import { sessionImportBaselineActions, type SessionImportBaselineCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import { sessionImportActions, type SessionImportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { ContextPackageCommand, ContextPackageEntry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { WorkLaunchCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import type { PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import type { Context } from '@deepseek-ai/cordis'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { staticAdapterComponentId, staticAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/static-descriptors'
import { checkedSessionCommand, object, text } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default function agentExecution(
  ctx: Context,
  config?: ClientPluginConfig
) {
  const sessions = new Map<
    string,
    {
      adapterId: string
      command: Record<string, unknown>
      installation?: unknown
    }
  >()
  const hasActiveHostComponent = (componentId: string) =>
    Boolean(config?.components?.getSnapshot().components.some(item => item.id === componentId && item.active))
  const extensions = config?.extensions ?? (ctx && typeof ctx === 'object' && !('root' in ctx) ? (ctx as { extensions?: PluginExtensionRegistry }).extensions : undefined)
  const registry = new AgentAdapterRegistry(
    extensions ?? (() => []),
    {
      getRevision: () => config?.components?.getSnapshot().revision,
      componentIdForAdapter: staticAdapterComponentId,
      getStaticDescriptor: componentId => hasActiveHostComponent(componentId) ? staticAdapterDescription(componentId) : undefined,
    },
  )
  const resolveAdapterComponentId = async (adapterId: string, call?: CallClientPlugin): Promise<string | undefined> => {
    const entries = extensions?.list('agent.adapter', { version: 1 }) ?? []
    const directMatches = entries.filter(entry => entry.id === adapterId)
    if (directMatches.length > 1) {
      throw new Error(`Multiple active agent adapters claim extension id "${adapterId}": ${directMatches.map(entry => entry.componentId).join(', ')}`)
    }
    if (directMatches.length === 1) return directMatches[0]!.componentId
    if (call && entries.some(entry => !entry.id)) {
      const matched = (await registry.listAll(call)).filter(item => item.id === adapterId)
      if (matched.length > 1) {
        throw new Error(`Multiple active agent adapters claim id "${adapterId}": ${matched.map(item => item.uiBundleId).join(', ')}`)
      }
      if (matched.length === 1) return matched[0]!.uiBundleId
    }
    return undefined
  }
  const phases = createAgentPhaseRunner(ctx.observe, { componentId: 'agent-execution', version })
  const work = config ? new WorkLaunchCoordinator(config, registry, phases, resolveAdapterComponentId) : undefined
  const context = config ? new ContextPackageCoordinator(config, registry, phases) : undefined
  const imports = config ? new SessionImportCoordinator(config, registry) : undefined
  const baselines = config ? new SessionImportBaselineCoordinator(config, registry) : undefined
  ctx.effect(() => async () => { await baselines?.close() })
  ctx.effect(() => async () => {
    const call = config?.dependencies?.call as CallClientPlugin | undefined
    if (!call || !sessions.size) return
    const results = await Promise.allSettled(
      [...sessions.values()].map(async (session) => {
        const adapter = await registry.resolve(call, session.adapterId)
        if (adapter.execution)
          await call(adapter.uiBundleId, {
            command: { ...session.command, action: adapter.execution.reset },
            ...(session.installation ? { installation: session.installation } : {}),
          })
      })
    )
    sessions.clear()
    for (const result of results)
      if (result.status === 'rejected')
        ctx
          .logger('agent-execution')
          .error('Session cleanup failed: %s', String(result.reason))
  })
  ctx.provide('agent-execution', {
    version,
    health: () => true,
    async call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller) {
      if (
        !callPlugin ||
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input)
      )
        throw new Error('Invalid Agent execution request')
      const request = object(input)
      if (request.action === 'session.import.baseline.dispatch') {
        if (!baselines || caller?.componentId !== 'agent-management' || Object.keys(request).sort().join(',') !== 'action,businessComponentId,command,instances' || request.businessComponentId !== 'session-management' || !Array.isArray(request.instances) || !(sessionImportBaselineActions as readonly unknown[]).includes(object(request.command).action)) throw new Error('Native baseline dispatch requires Agent management ownership')
        return ctx.observe.run('agent.session.import.baseline', { componentId: 'agent-execution', action: String(object(request.command).action) }, async operation => {
          const result = await baselines.call(request.businessComponentId as string, request.command as SessionImportBaselineCommand, request.instances as SessionInstance[], callPlugin)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (request.action === 'session.import.dispatch') {
        if (!imports || caller?.componentId !== 'agent-management' || Object.keys(request).sort().join(',') !== 'action,businessComponentId,command,instances' || !Array.isArray(request.instances) || typeof request.businessComponentId !== 'string' || !sessionImportActions.includes(object(request.command).action)) throw new Error('Native import dispatch requires Agent management ownership')
        const importAction = String(object(request.command).action)
        const readOnlyImport = importAction === 'session.import.capabilities' || importAction === 'session.import.get'
        return ctx.observe.run(readOnlyImport ? 'agent.session.import' : 'agent.session.import.execute', { componentId: 'agent-execution', action: importAction }, async operation => {
          const result = await imports.call(request.businessComponentId, request.command as SessionImportCommand, request.instances as SessionInstance[], callPlugin)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (request.action === 'work.invocation.rebuild') {
        if (!work || !context || caller?.componentId !== 'agent-management' || Object.keys(request).sort().join(',') !== 'action,instances,natives,owner' || !Array.isArray(request.instances)) throw new Error('Invocation rebuild requires its management owner')
        const rawOwner = request.owner && typeof request.owner === 'object' && !Array.isArray(request.owner)
          ? request.owner as Record<string, unknown>
          : undefined
        const ownerId = typeof rawOwner?.adapterId === 'string' && rawOwner.adapterId ? rawOwner.adapterId : undefined
        const adapterDesc = ownerId ? await registry.resolve(callPlugin, ownerId) : undefined
        const command = checkedWorkInvocationRebuild({ action: request.action, owner: request.owner, natives: request.natives }, adapterDesc?.sessionCapabilities?.sessionIdFormat)
        const instances = request.instances as SessionInstance[], instance = instances.find(item => item.owner.adapterId === command.owner.adapterId && item.owner.instanceId === command.owner.instanceId && item.owner.environment === command.owner.environment)
        if (!instance || instance.disabledReason) throw new Error('Original invocation installation is unavailable')
        const sources = [...await context.invocationSources(command.natives, callPlugin), ...await work.invocationSources(command.natives)]
        return ctx.observe.run('agent.work.invocation-rebuild', { componentId: 'agent-execution', action: command.action }, async operation => {
          const result = await rebuildInvocations(command.owner, command.natives, sources, (native, invocation) => registry.invoke(callPlugin, command.owner.adapterId, { action: 'work.invocation.adopt', native, invocation }, instance.installation))
          operation.result({ outcome: 'completed', count: result.results.length })
          return result
        })
      }
      if (request.action === 'context.dispatch' || request.action === 'context.reader.dispatch') {
        if (!context || caller?.componentId !== 'agent-management' || !Array.isArray(request.instances) || Object.keys(request).sort().join(',') !== 'action,businessComponentId,command,instances' || typeof request.businessComponentId !== 'string') throw new Error('Context continuation requires Agent management ownership')
        const command = object(request.command)
        const commandAction = typeof command.action === 'string' ? command.action : ''
        const commandRequestId = typeof command.requestId === 'string' ? command.requestId : undefined
        const plan = command.plan && typeof command.plan === 'object' ? command.plan as { projectId?: unknown; owner?: { adapterId?: unknown } } : undefined
        const ownerAdapterId = typeof plan?.owner?.adapterId === 'string' ? plan.owner.adapterId : undefined
        const adapterComponentId = ownerAdapterId ? await resolveAdapterComponentId(ownerAdapterId, callPlugin) : undefined
        const inheritedOperationId = ctx.observe.headers()['x-icode-operation-id']
        const operationKey = commandRequestId && inheritedOperationId && typeof plan?.projectId === 'string'
          ? createHash('sha256').update(JSON.stringify(['operation', plan.projectId, inheritedOperationId])).digest('hex') : undefined
        return ctx.observe.run('agent.context.package', { componentId: 'agent-execution', action: String(command.action ?? command.operation) }, async operation => {
          const invoke = () => request.action === 'context.dispatch'
            ? context.call(request.businessComponentId as string, request.command as ContextPackageCommand, request.instances as SessionInstance[], callPlugin)
            : context.entry(request.command as ContextPackageEntry, request.instances as SessionInstance[], callPlugin)
          const result = request.action === 'context.dispatch' && commandRequestId
            ? await runInAgentExecution({
              executionId: commandRequestId, inheritedOperationId,
              mode: request.businessComponentId === 'team-collaboration' ? 'collaboration' : 'interactive',
              ...(operationKey ? { operationKey } : {}), ...(adapterComponentId ? { adapterComponentId } : {}),
            }, async () => {
              try {
                if (commandAction === 'context.prepare') {
                  return await phases('build_context', invoke, {
                    errorOutcome: ambiguousExternalError,
                    resultOutcome: value => {
                      const receipt = value as { preparation?: string; diagnostic?: string }
                      if (receipt?.preparation === 'failed') return { outcome: 'failed', errorCategory: 'context' }
                      if (receipt?.preparation === 'preparing') return { outcome: 'unknown' }
                      if (receipt?.preparation !== 'prepared' && receipt?.diagnostic) return { outcome: 'failed', errorCategory: 'context' }
                      return undefined
                    },
                  })
                }
                return await invoke()
              } catch (error) {
                if (!currentAgentExecution()?.phaseObserved) {
                  await phases('build_context', async () => error, {
                    resultOutcome: () => ({ outcome: 'failed', errorCategory: classifyAgentExecutionError(error) }),
                  })
                }
                throw error
              }
            })
            : await invoke()
          operation.event('agent.context.receipt', { componentId: 'agent-execution', action: String(command.action ?? command.operation) })
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (request.action === 'work.history') {
        if (!work || caller?.componentId !== 'agent-management' || request.businessComponentId !== 'team-collaboration' || Object.keys(request).sort().join(',') !== 'action,businessComponentId,expectedAuthority,projectId') throw new Error('Work history requires Agent management ownership')
        return work.history(request.businessComponentId, text(request.projectId), request.expectedAuthority as { subject: string; serviceBinding: string })
      }
      if (request.action === 'work.session.dispatch') {
        if (!work || caller?.componentId !== 'agent-management' || !Array.isArray(request.instances)
          || Object.keys(request).some(key => !['action', 'businessComponentId', 'command', 'instances'].includes(key))) throw new Error('Session reporting requires Agent management ownership')
        const sessionAction = String(object(request.command).action)
        const readOnlySession = sessionAction === 'work.session.list'
        return ctx.observe.run(readOnlySession ? 'agent.work.session' : 'agent.work.session.mutate', { componentId: 'agent-execution', action: sessionAction }, async operation => {
          const result = await work.session(typeof request.businessComponentId === 'string' ? request.businessComponentId : undefined, object(request.command), request.instances as SessionInstance[], callPlugin)
          operation.result({ action: String(object(request.command).action), completed: true })
          return result
        })
      }
      if (request.action === 'work.context') {
        const cliError = (error: unknown, defaultCode?: 'invalid-input') => {
          const message = (error instanceof Error ? error.message : String(error)) || 'Work context request failed'
          const status = (error as { status?: unknown } | null)?.status
          if (defaultCode === 'invalid-input' || error instanceof SyntaxError || status === 400 || status === 422 || /Invalid work context/i.test(message)) {
            return { status: 'rejected' as const, error: { code: 'invalid-input' as const, message } }
          }
          if (status === 401 || status === 403 || /authority changed|authorization changed|service binding changed|not authorized|permission/i.test(message)) {
            return { status: 'rejected' as const, error: { code: 'permission-denied' as const, message } }
          }
          if (status === 404 || /not found/i.test(message)) {
            return { status: 'rejected' as const, error: { code: 'not-found' as const, message } }
          }
          if (status === 409 || /conflict/i.test(message)) {
            return { status: 'rejected' as const, error: { code: 'revision-conflict' as const, message } }
          }
          return { status: 'unknown' as const, error: { code: 'result-unknown' as const, message } }
        }
        if (!work) return { status: 'unknown', error: { code: 'result-unknown', message: 'Work launch coordinator is unavailable' } }
        let locator: unknown
        try {
          if (Object.keys(request).sort().join(',') !== 'action,values') throw new Error('Invalid work context CLI envelope')
          const values = object(request.values)
          if (Object.keys(values).join(',') !== 'input' || typeof values.input !== 'string' || values.input.length > 4096) throw new Error('Invalid work context locator')
          locator = JSON.parse(values.input)
        } catch (error) {
          return cliError(error, 'invalid-input')
        }
        try {
          return { status: 'ok', value: await work.entry(locator) }
        } catch (error) {
          return cliError(error)
        }
      }
      if (request.action === 'work.dispatch') {
        if (!work || caller?.componentId !== 'agent-management' || typeof request.businessComponentId !== 'string' || !Array.isArray(request.instances)
          || Object.keys(request).sort().join(',') !== 'action,businessComponentId,command,instances') throw new Error('Work launch requires Agent management ownership')
        const command = object(request.command)
        const action = command.action
        const starting = action === 'work.start'
        const trackedAction = action === 'work.prepare' || action === 'work.start' || action === 'work.reconcile'
        const preparedIntent = action === 'work.prepare' && command.intent && typeof command.intent === 'object' && !Array.isArray(command.intent)
          ? command.intent as { requestId?: unknown } : undefined
        const candidate = action === 'work.prepare' ? preparedIntent?.requestId : command.requestId
        const executionId = typeof candidate === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(candidate) ? candidate : undefined
        const inheritedOperationId = ctx.observe.headers()['x-icode-operation-id']
        return ctx.observe.run(starting ? 'agent.work.start' : 'agent.work.launch', {
          componentId: 'agent-execution', version, action: String(action),
          ...(trackedAction && executionId ? { 'execution.request.id': executionId } : {}),
          ...(trackedAction && inheritedOperationId && inheritedOperationId !== executionId ? { 'execution.operation.id': inheritedOperationId } : {}),
        }, async operation => {
          const invokeWork = async () => {
            try { return await work.call(request.businessComponentId, request.command as WorkLaunchCommand, request.instances as SessionInstance[], callPlugin) }
            catch (error) {
              const context = currentAgentExecution()
              if (trackedAction && !context?.phaseObserved) {
                await phases(context?.currentPhase ?? 'request', async () => error, {
                  resultOutcome: () => ({ outcome: 'failed', errorCategory: classifyAgentExecutionError(error) }),
                })
              }
              throw error
            }
          }
          const executionMode = request.businessComponentId === 'team-collaboration' ? 'collaboration' as const : 'interactive' as const
          const result = await (trackedAction ? runInAgentExecution({ executionId, inheritedOperationId, mode: executionMode }, invokeWork) : invokeWork())
          operation.event('agent.work.receipt', { componentId: 'agent-execution', preparation: result.preparation, launch: result.launch })
          if (starting) {
            const identity = { componentId: 'agent-execution', version,
              ...(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(result.requestId) ? { 'request.id': result.requestId } : {}) }
            if (result.launch === 'confirmed') operation.event('agent.work.confirmed', { ...identity, outcome: 'completed' })
            if (result.launch === 'failed' || result.launch === 'not-started') {
              const reason = result.diagnostics.findLast(item => item.severity !== 'info')
              ctx.observe.event('agent.work.rejected', { ...identity, outcome: 'failed', launch: result.launch,
                'error.code': reason?.code }, new Error(reason ? 'Agent session did not start: ' + reason.code : 'Agent session did not start'))
            }
          }
          operation.result({ preparation: result.preparation, launch: result.launch })
          return result
        })
      }
      if (request.action === 'native.call') {
        if (
          Object.keys(request).some(
            (key) =>
              !['action', 'owner', 'installation', 'command'].includes(key)
          )
        )
          throw new Error('Invalid session envelope')
        const owner = object(request.owner),
          installation = object(request.installation),
          command = checkedSessionCommand(request.command)
        if (
          Object.keys(owner).sort().join(',') !==
            'adapterId,environment,instanceId' ||
          owner.environment !== 'local' ||
          text(owner.instanceId) !== installation.id
        )
          throw new Error(
            'Native ownership mismatch or unsupported environment'
          )
        const adapter = await registry.resolve(
          callPlugin,
          text(owner.adapterId)
        )
        if (!adapter.nativeSessions)
          throw new Error('This adapter has no native session transport')
        return await ctx.observe.run(
          'agent.session.call',
          {
            componentId: 'agent-execution',
            adapterId: owner.adapterId,
            instanceId: owner.instanceId,
            environment: owner.environment,
            action: command.action
          },
          async (operation) => {
            const result = await callPlugin(adapter.uiBundleId, {
              command: command as unknown as Record<string, unknown>,
              installation
            })
            operation.event('agent.session.native-result', {
              componentId: 'agent-execution',
              action: command.action
            })
            operation.result({ outcome: 'completed' })
            return result
          }
        )
      }
      const value = input as {
        adapterId?: unknown
        command?: unknown
        installation?: unknown
      }
      if (
        typeof value.adapterId !== 'string' ||
        !value.command ||
        typeof value.command !== 'object'
      )
        throw new Error('Agent execution ownership is required')
      const command = value.command as Record<string, unknown>
      const adapter = await registry.resolve(callPlugin, value.adapterId)
      if (
        !adapter.execution ||
        typeof command.action !== 'string' ||
        !Object.values(adapter.execution).includes(command.action)
      )
        throw new Error(
          'This adapter does not expose the requested execution capability'
        )
      const key = JSON.stringify([
        value.adapterId,
        command.id ?? command.providerId
      ])
      return await ctx.observe.run(
        'agent.execution.call',
        {
          componentId: 'agent-execution',
          adapterId: value.adapterId,
          action: command.action
        },
        async (operation) => {
          const invoke = () => callPlugin(adapter.uiBundleId, {
            command,
            ...(value.installation ? { installation: value.installation } : {})
          })
          const result = command.action === adapter.execution!.send && currentAgentExecution()
            ? await phases('send_task', invoke) : await invoke()
          if (command.action === adapter.execution!.send)
            sessions.set(key, {
              adapterId: value.adapterId as string,
              command,
              installation: value.installation
            })
          if (command.action === adapter.execution!.reset) sessions.delete(key)
          operation.result({ outcome: 'completed' })
          return result
        }
      )
    }
  })
}
agentExecution.inject = ['observe']
