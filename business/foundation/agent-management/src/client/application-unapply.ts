// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'
import { parseRoleApplicationNativeId } from './role-target.js'
import { withMcpOperation } from './mcp-ownership.js'
import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { checkMcpHandover, pendingMcpHandover, mcpAbsentAtSavedAddress, inspectMcpOwnership, planMcpOwnership, issueMcpPermit, releaseMcpOwnership, settleUnusedMcpWrite, verifyMcpRemovalReceipt, type McpObservation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ConfigurationDocument } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { createHmac, randomBytes } from 'node:crypto'
import { USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { inspectManagedSkillOwnership, unapplyManagedSkill, verifyManagedSkillInstall } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { parseSharedSkillAddress, recordedSharedSkillRoot, withSharedSkillOperation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientComponents } from '@icode-teams/plugin-sdk/host'
import type { AgentInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedConfigurationTarget, type ConfigurationApplication, type ConfigurationCatalog, type ConfigurationPort, type ConfigurationResource, type ManagedCategory, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { mcpRemovalRevision, ConfigurationCommitError, ConfigurationRevisionConflict, type configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { forgetApplicationVersions } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ApplicationTargetUnavailable, supportsMcpUnapply, type UnapplyAddress, type UnapplyEffect, type UnapplyPlan, type UnapplyPolicy, type UnapplyRequest, type UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'

const mcpUnapplyUpgradeMessage = '请配套升级「我的资源」和「Agent 管理」后，再取消 MCP 应用。'
import { findMcpCancellationTarget } from './mcp-reference-inventory.js'

interface Dependencies {
  components?: ClientComponents
  dataDir: string
  serviceOrigin(): string
  resources: ReturnType<typeof configurationResourceStore>
  serialize<T>(work: () => Promise<T>): Promise<T>
  isSourceSkill(resource: SharedConfigurationResource): boolean
  target(call: CallClientPlugin, adapterId: string, instanceId: string): Promise<SessionInstance>
  port(call: CallClientPlugin, item: SessionInstance): Promise<ConfigurationPort>
  invoke(call: CallClientPlugin, adapterId: string, command: Record<string, unknown>, installation: AgentInstallation): Promise<unknown>
  invalidate(target: string): void
}
interface Context {
  catalog: ConfigurationCatalog
  resource: SharedConfigurationResource
  link: ConfigurationApplication
  adapterId: string
  instanceId: string
  item?: SessionInstance
  native?: ConfigurationResource
  nativeRevision?: string
  handover?: Awaited<ReturnType<typeof pendingMcpHandover>>
  mcp?: { tool: string; observation: McpObservation; document: ConfigurationDocument }
  sharedRoot?: string
  sharedObservation?: Awaited<ReturnType<typeof inspectManagedSkillOwnership>>
  plan: UnapplyPlan
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const installationIdentity = (item: SessionInstance | undefined) => item ? {
  id: item.installation.id, entry: item.installation.entry, target: item.installation.target,
  configRoot: item.installation.configRoot, version: item.installation.version,
  runtimeBindingDigest: item.installation.runtimeBindingDigest,
} : undefined

const nativeIdentity = (resource: ConfigurationResource | undefined) => {
  if (!resource) return undefined
  const origin = resource.origin ? { ...resource.origin } : undefined
  if (origin) delete origin.readAt
  return { ...resource, origin }
}

export function applicationUnapply(deps: Dependencies) {
  const matches = (catalog: ConfigurationCatalog, request: UnapplyAddress, revision: string) =>
    request.mcpRemovalRevision === undefined ? catalog.revision === revision
      : mcpRemovalRevision(catalog, request.resourceId) === request.mcpRemovalRevision
  const base = async (request: UnapplyRequest) => {
    if (![request.resourceId, request.target, request.nativeId, request.expectedRevision].every(value => typeof value === 'string' && value.length > 0)
      || request.mcpRemovalRevision !== undefined && (typeof request.mcpRemovalRevision !== 'string' || !/^[a-f0-9]{64}$/.test(request.mcpRemovalRevision))
      || request.expectedPlanKey !== undefined && typeof request.expectedPlanKey !== 'string'
      || request.allowUnreachable !== undefined && request.allowUnreachable !== true
      || request.confirmHandover !== undefined && request.confirmHandover !== true
      || request.confirmModified !== undefined && request.confirmModified !== true) throw new Error('无效应用关系')
    const catalog = await deps.resources.read()
    if (!matches(catalog, request, request.expectedRevision)) {
      if (request.mcpRemovalRevision !== undefined) throw new Error('MCP 或关联已变化，请重新预览')
      throw new ConfigurationRevisionConflict()
    }
    const resource = catalog.resources.find(item => item.id === request.resourceId)
    const links = catalog.applications.filter(item => item.resourceId === request.resourceId && item.target === request.target && item.nativeId === request.nativeId && (request.mcpBindingId === undefined || item.mcpBinding?.id === request.mcpBindingId))
    if (links.length > 1) throw new Error('同名条目对应多个 MCP 文件，请选择具体应用关系')
    const link = links[0]
    if (!resource || !link || link.category !== resource.category) throw new Error('应用关系已变化')
    if (link.category === 'mcp' && !supportsMcpUnapply(deps.components, 'agent-resources')) throw new Error(mcpUnapplyUpgradeMessage)
    if (deps.isSourceSkill(resource) && link.target === USER_SHARED_SKILLS_TARGET) throw new Error('来源 Skill 不能移除共享安装；请核对历史应用记录')
    const [adapterId, instanceId] = link.target === USER_SHARED_SKILLS_TARGET && link.category === 'skill' ? [USER_SHARED_SKILLS_TARGET, USER_SHARED_SKILLS_TARGET] : checkedConfigurationTarget(link.target)
    if (request.owner !== undefined && (!request.owner || typeof request.owner !== 'object' || request.owner.environment !== 'local' || request.owner.adapterId !== adapterId || request.owner.instanceId !== instanceId
      || Object.keys(request.owner).sort().join(',') !== 'adapterId,environment,instanceId')) throw new Error('应用关系与所选实例不一致，请重新读取')
    return { catalog, resource, link, adapterId, instanceId }
  }
  const confirmationKey = randomBytes(32)
  const makePlan = (context: Omit<Context, 'plan'>, policy: UnapplyPolicy, unavailable?: ApplicationTargetUnavailable): UnapplyPlan => {
    const { catalog, resource, link, item } = context
    const key = createHmac('sha256', confirmationKey).update(JSON.stringify({ resource: resource.revision, link, policy, unavailable: link.category === 'mcp' ? unavailable?.reason : undefined, handover: context.handover, mcp: context.mcp?.observation,
      sharedRoot: context.sharedRoot, serviceOrigin: context.sharedRoot ? deps.serviceOrigin() : undefined,
      sharedObservation: context.sharedObservation,
      installation: policy.kind === 'record-only' ? undefined : installationIdentity(item), native: nativeIdentity(context.native), nativeRevision: context.nativeRevision,
    })).digest('hex')
    const instanceName = item?.name ?? `${context.adapterId === 'chrys' ? 'iCode' : context.adapterId} · ${context.instanceId}`
    const role = context.adapterId === 'chrys' && link.category === 'mcp' ? parseRoleApplicationNativeId(link.nativeId)?.role : undefined
    const source = context.adapterId === 'opencode' && link.category === 'mcp' ? context.native?.source : undefined
    const targetName = link.target === USER_SHARED_SKILLS_TARGET
      ? context.sharedRoot ? `共享 Skill 目录（${context.sharedRoot}）` : '共享 Skill 旧应用记录'
      : [instanceName, role, source].filter(Boolean).join(' · ')
    return { resourceId: resource.id, resourceName: resource.name, category: resource.category, target: link.target, targetName,
      nativeId: link.nativeId, ...(link.mcpBinding ? { mcpBindingId: link.mcpBinding.id } : {}), revision: catalog.revision!, key, policy,
      ...(context.handover ? { endHandover: true as const } : {}),
      ...(unavailable ? { unreachable: { reason: unavailable.reason, message: unavailable.message } } : {}),
    }
  }
  const resolve = async (request: UnapplyRequest, call: CallClientPlugin): Promise<Context> => {
    const value = await base(request)
    const unreachable = async (failure: ApplicationTargetUnavailable): Promise<Context> => {
      const handover = value.link.mcpBinding ? await pendingMcpHandover(deps.dataDir, value.link.mcpBinding) : undefined
      const context = { ...value, handover }
      return { ...context, plan: makePlan(context, { kind: 'record-only', reason: 'unreachable' }, failure) }
    }
    let policy: UnapplyPolicy
    if (request.allowUnreachable && value.link.category !== 'mcp') {
      policy = { kind: 'record-only', reason: 'unreachable' }
      return { ...value, plan: makePlan(value, policy) }
    }
    const { resource, link } = value
    if (link.category === 'skill') {
      if (resource.payload.kind !== 'skill') throw new Error('Skill 应用关系已变化')
      if (link.target === USER_SHARED_SKILLS_TARGET) {
        const address = parseSharedSkillAddress(link.nativeId)
        if (!address) return { ...value, plan: makePlan(value, { kind: 'record-only', reason: 'legacy-address' }) }
        if (address.name !== resource.name) throw new Error('Skill 应用关系与共享目录标识不一致，请重新读取')
        const sharedRoot = await recordedSharedSkillRoot(address.agentsRoot)
        const observation = await inspectManagedSkillOwnership(sharedRoot, resource.name, { resourceId: resource.id, serviceOrigin: deps.serviceOrigin(), name: resource.name })
        if (observation.status === 'unmanaged') throw new Error('安装目录缺少 Teams 归属标记，请先核对目录，不能自动清理')
        const shared = { ...value, sharedRoot, sharedObservation: observation }
        return { ...shared, plan: makePlan(shared, observation.status === 'absent' ? { kind: 'record-only', reason: 'already-absent' } : observation.status === 'foreign-managed' ? { kind: 'record-only', reason: 'foreign-installation' } : { kind: 'remove-installation' }) }
      }
      return { ...value, plan: makePlan(value, { kind: 'record-only', reason: 'inventory' }) }
    }
    let item: SessionInstance
    try { item = await deps.target(call, value.adapterId, value.instanceId) }
    catch (error) {
      if (!(error instanceof ApplicationTargetUnavailable)) throw error
      return unreachable(error)
    }
    if (link.category === 'mcp') {
      try {
        const port = await deps.port(call, item)
        const native = await findMcpCancellationTarget(command => deps.invoke(call, value.adapterId, command, item.installation), link.nativeId)
        if (!native || !link.mcpBinding) {
          const current = { ...value, item, native }
          const reason = !link.mcpBinding ? 'legacy-address' : await mcpAbsentAtSavedAddress(deps.dataDir, link.mcpBinding, port.toolType ?? '') ? 'already-absent' : 'ownership-lost'
          return { ...current, plan: makePlan(current, { kind: 'record-only', reason }) }
        }
        const document = await port.read('mcp', native)
        if (!document.revision || document.resource.id !== native.id) throw new Error('MCP 连接修订无法核对')
        const tool = port.toolType ?? '', observation = await inspectMcpOwnership(deps.dataDir, tool, document)
        if (observation.state === 'writing') throw new Error('MCP 交接尚未核实，请先结束写入端的交接')
        const current = { ...value, item, native, nativeRevision: document.revision, mcp: { tool, observation, document } }
        const binding = link.mcpBinding
        policy = !observation.owned || observation.entry !== binding.entry || observation.generation !== binding.generation
          ? { kind: 'record-only', reason: 'ownership-lost' }
          : observation.fingerprint !== binding.fingerprint
            ? { kind: 'remove-entry', modified: true }
            : { kind: 'remove-entry' }
        return { ...current, plan: makePlan(current, policy) }
      } catch (error) {
        const failure = new ApplicationTargetUnavailable('configuration-unavailable', messageOf(error))
        return unreachable(failure)
      }
    }
    const port = await deps.port(call, item)
    const native = (await port.list(link.category as ManagedCategory)).find(entry => entry.id === link.nativeId)
    policy = link.created && native ? { kind: 'remove-entry' } : { kind: 'record-only', reason: native ? 'existing-native' : 'already-absent' }
    let nativeRevision: string | undefined
    if (policy.kind === 'remove-entry') {
      const observation = await deps.invoke(call, value.adapterId, { action: 'configuration.application', operation: 'removal-plan', category: link.category, resource: native }, item.installation) as { revision?: unknown } | null
      if (typeof observation?.revision !== 'string' || !observation.revision) throw new Error('取消目标缺少有效配置修订，请升级适配器后重新读取')
      nativeRevision = observation.revision
    }
    return { ...value, item, native, nativeRevision, plan: makePlan({ ...value, item, native, nativeRevision }, policy) }
  }
  const plan = async (request: UnapplyAddress, call: CallClientPlugin) => (await resolve(request, call)).plan
  const execute = async (request: UnapplyRequest, call: CallClientPlugin): Promise<UnapplyResult> => deps.serialize(async () => {
    let initial: Awaited<ReturnType<typeof base>>
    try { initial = await base(request) }
    catch (error) {
      if (!(error instanceof ConfigurationRevisionConflict) || request.expectedPlanKey === undefined) throw error
      return { status: 'plan-changed', plan: await plan({ ...request, expectedRevision: (await deps.resources.read()).revision! }, call), effects: [], binding: 'retained' }
    }
    const address = initial.link.target === USER_SHARED_SKILLS_TARGET && initial.link.category === 'skill' ? parseSharedSkillAddress(initial.link.nativeId) : undefined
    const run = async (lockedRoot?: string, verifyRoot?: () => Promise<void>): Promise<UnapplyResult> => {
      const changedPlan = async (): Promise<UnapplyResult> => ({ status: 'plan-changed', plan: await plan({ ...request, expectedRevision: (await deps.resources.read()).revision! }, call), effects: [], binding: 'retained' })
      let context: Context
      try { context = await resolve(request, call) }
      catch (error) {
        if (error instanceof ConfigurationRevisionConflict && request.expectedPlanKey !== undefined) return changedPlan()
        return { status: 'failed', message: messageOf(error), effects: [], binding: 'retained' }
      }
      const { catalog, resource, link, adapterId, item } = context
      const currentPlan = context.plan
      if (link.category === 'mcp' && !currentPlan.unreachable && (request.expectedPlanKey === undefined || request.allowUnreachable)) return { status: 'plan-changed', plan: currentPlan, effects: [], binding: 'retained' }
      if (link.target === USER_SHARED_SKILLS_TARGET && currentPlan.policy.kind === 'record-only' && request.expectedPlanKey === undefined && !request.allowUnreachable) return { status: 'plan-changed', plan: currentPlan, effects: [], binding: 'retained' }
      if (request.expectedPlanKey !== undefined && request.expectedPlanKey !== currentPlan.key) return { status: 'plan-changed', plan: currentPlan, effects: [], binding: 'retained' }
      if (request.confirmHandover !== currentPlan.endHandover) return { status: 'plan-changed', plan: currentPlan, effects: [], binding: 'retained' }
      if (currentPlan.unreachable && !(link.category === 'mcp' && request.allowUnreachable && request.expectedPlanKey === currentPlan.key)) return { status: 'confirmation-required', reason: 'unreachable', plan: currentPlan, effects: [], binding: 'retained' }
      if (link.category === 'mcp') {
        try {
          const pins = await mcpContentStore(deps.dataDir, acquireFileLock).readReservationSnapshot()
          if (pins.some(pin => pin.application.binding.entry === link.mcpBinding?.entry
            || !link.mcpBinding && pin.target === link.target && pin.nativeId === link.nativeId && pin.application.resourceId === resource.id)) throw new Error('MCP 写入仍在核对，请先完成原操作')
          if (link.mcpBinding && currentPlan.policy.kind === 'record-only') await checkMcpHandover(deps.dataDir, link.mcpBinding, acquireFileLock, context.handover)
        } catch (error) { return { status: 'failed', message: messageOf(error), effects: [], binding: 'retained' } }
      }
      let effects: UnapplyEffect[] = []
      let nativeRemoved = false
      let removal: Awaited<ReturnType<typeof deps.resources.reserveMcpRemoval>> | undefined
      const finish = async (): Promise<UnapplyResult> => {
        const warnings: string[] = []
        let result: ConfigurationCatalog
        try { result = await deps.resources.unbind(link.target, link.category, link.nativeId, resource.id, catalog.revision!, link.mcpBinding?.id, request.mcpRemovalRevision, removal?.pin) }
        catch (error) {
          if (request.mcpRemovalRevision !== undefined && error instanceof ConfigurationCommitError) {
            result = error.catalog
            warnings.push('已解除关联，但写入后的清理未完成。' + messageOf(error.cause))
          } else {
            if (request.mcpRemovalRevision !== undefined || !nativeRemoved || !(error instanceof ConfigurationRevisionConflict)) return { status: 'failed', message: messageOf(error), effects, binding: 'unknown' }
            try {
              const fresh = await deps.resources.read()
              const matches = fresh.applications.filter(row => row.target === link.target && row.category === link.category && row.nativeId === link.nativeId && row.mcpBinding?.id === link.mcpBinding?.id)
              if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(link)) return { status: 'failed', message: messageOf(error), effects, binding: 'unknown' }
              result = await deps.resources.unbind(link.target, link.category, link.nativeId, resource.id, fresh.revision!, link.mcpBinding?.id, undefined, removal?.pin)
            }
            catch (failure) { return { status: 'failed', message: messageOf(failure), effects, binding: 'unknown' } }
          }
        }
        if (removal) {
          try { await removal.release() }
          catch (error) { warnings.push('连接已删除并解绑，保护记录待清理。' + messageOf(error)) }
        }
        deps.invalidate(link.target)
        if (link.mcpBinding && !nativeRemoved) {
          try { await releaseMcpOwnership(deps.dataDir, link.mcpBinding, undefined, acquireFileLock) }
          catch (error) { warnings.push('本库关系已解除，共享接管标记尚未核销：' + messageOf(error)) }
        }
        if (link.target === USER_SHARED_SKILLS_TARGET) try { await forgetApplicationVersions(deps.dataDir, [{ localId: resource.id, target: link.target, nativeId: link.nativeId }], acquireFileLock) }
        catch (error) { warnings.push('应用记录已移除，但版本补记清理未完成：' + messageOf(error)) }
        return { ...result, status: 'completed', effects, binding: 'removed', ...(request.allowUnreachable ? { rescued: true } : {}), ...(warnings.length ? { warnings } : {}) }
      }
      if (currentPlan.policy.kind === 'remove-entry' && currentPlan.policy.modified && request.confirmModified !== true) return changedPlan()
      if (currentPlan.policy.kind === 'record-only') {
        effects = context.sharedRoot ? [{ kind: 'installation', state: currentPlan.policy.reason === 'already-absent' ? 'missing' : 'retained', target: context.sharedObservation?.target }] : [{ kind: 'entry', state: currentPlan.policy.reason === 'already-absent' ? 'missing' : 'untouched' }]
        return finish()
      }
      if (context.sharedRoot) {
        if (resource.payload.kind !== 'skill') throw new Error('Skill 应用关系已变化')
        const identity = { resourceId: resource.id, serviceOrigin: deps.serviceOrigin(), name: resource.name }
        try {
          if (request.confirmModified !== true) {
            const precheck = await verifyManagedSkillInstall(context.sharedRoot, resource.name, identity)
            if (precheck.modified) return { status: 'confirmation-required', reason: 'local-modifications', target: precheck.target, effects: [{ kind: 'installation', state: 'modified', target: precheck.target }], binding: 'retained' }
          }
          if ((await deps.resources.read()).revision !== catalog.revision) return changedPlan()
          if (lockedRoot !== context.sharedRoot || !verifyRoot) throw new Error('原共享 Skill 安装目录已变化，请重新读取')
          const removed = await unapplyManagedSkill(deps.dataDir, resource.payload.directory, lockedRoot, resource.name, identity, request.confirmModified, acquireFileLock, verifyRoot)
          effects = [{ kind: 'installation', state: removed.modified ? 'modified' : 'removed', target: removed.target }]
          if (removed.modified) return { status: 'confirmation-required', reason: 'local-modifications', target: removed.target, effects, binding: 'retained' }
          nativeRemoved = true
        } catch (error) { return { status: 'failed', message: messageOf(error), effects, binding: 'retained' } }
        return finish()
      }
      if (!item) throw new Error('取消目标未解析')
      if (!matches(await deps.resources.read(), request, catalog.revision!)) {
        if (request.expectedPlanKey !== undefined) return changedPlan()
        throw new ConfigurationRevisionConflict()
      }
      if (currentPlan.policy.kind === 'remove-entry') {
        if (!context.native) throw new Error('原生条目已变化')
        const operationId = randomBytes(16).toString('hex')
        const remove = async (): Promise<UnapplyResult> => {
          try {
            const write = context.mcp ? await planMcpOwnership(deps.dataDir, context.mcp.tool, context.mcp.document, operationId, link, context.mcp.observation, true) : undefined
            if (write) {
              removal = await deps.resources.reserveMcpRemoval(link, {
                resourceId: link.resourceId, resourceRevision: link.appliedRevision, operationId,
                created: !!link.created, binding: write.binding, previousBinding: link.mcpBinding, installationId: link.mcpInstallationId,
              })
              try {
                await issueMcpPermit(deps.dataDir, write)
                await removal.markIssued()
              } catch (error) {
                await releaseMcpOwnership(deps.dataDir, write.binding, operationId, acquireFileLock)
                await removal.release()
                throw error
              }
            }
            let result: { removed?: unknown; changed?: unknown } | null
            let failure: { error: unknown } | undefined
            try {
              result = await deps.invoke(call, adapterId, { action: 'configuration.application', operation: 'remove', category: link.category, resource: context.native, expectedRevision: context.nativeRevision, ...(write ? { mcpWrite: write } : {}) }, item.installation) as typeof result
            } catch (error) {
              failure = { error }
              result = null
            }
            const removed = write ? await verifyMcpRemovalReceipt(deps.dataDir, write) : result?.removed === true
            if (!removed) {
              const changed = result?.removed === false && result.changed === true
              if (write && removal) {
                if (await settleUnusedMcpWrite(deps.dataDir, write.binding, operationId, acquireFileLock, false, removal.release)) {
                  if (changed) return changedPlan()
                  return { status: 'failed', message: failure ? messageOf(failure.error) : '适配器未确认原生条目已删除，应用关系已保留', effects: [{ kind: 'entry', state: 'untouched' }], binding: 'retained' }
                } else if (changed) {
                  await releaseMcpOwnership(deps.dataDir, write.binding, operationId, acquireFileLock)
                  await removal.release()
                }
              }
              if (changed) return changedPlan()
              if (failure) throw failure.error
              throw new Error('适配器未确认原生条目已删除，应用关系已保留')
            }
          } catch (error) {
            return { status: 'failed', message: messageOf(error), effects: [{ kind: 'entry', state: 'unknown' }], binding: 'retained' }
          } finally { deps.invalidate(link.target) }
          effects = [{ kind: 'entry', state: 'removed' }]
          nativeRemoved = true
          return finish()
        }
        return context.mcp ? withMcpOperation(deps.dataDir, operationId, remove) : remove()
      }
      throw new Error('取消策略不支持此目标')
    }
    if (!address) return run()
    const root = await recordedSharedSkillRoot(address.agentsRoot)
    if (!await checkedDirectory(root)) return run()
    return withSharedSkillOperation(root, acquireFileLock, run, { expectedRoot: root, requireExisting: true })
  })
  return { plan, execute }
}
