// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectMcpOwnership, planMcpOwnership, issueMcpPermit, revokeMcpWrite, withMcpOperation } from './mcp-ownership.js'
import { checkMcpProgramInputs } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { verifyRuntime } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { materializeMcp } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { AgentAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import type { SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { applicationFreshness, configurationApplicationKey, isNotCommitted, type ConfigurationCatalog, type ConfigurationCatalogClient, type ConfigurationPort, type ManagedCategory, type ResourceApplyRelation, type ResourceApplyResult, type ResourceApplyRow, type ResourceApplyTarget, type ResourceApplyView, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { isRoleApplicationTarget, parseRoleApplicationNativeId } from './role-target.js'
import { inspectManagedSkillOwnership, inspectManagedSkillTarget, installManagedSkill, planManagedSkillInstall, resourceApplyEligibility, userSharedAgentsRoot, type ManagedSkillIdentity } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_OWNER, USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { physicalSharedSkillRoot, parseSharedSkillAddress, recordedSharedSkillRoot, sharedSkillAddress, withSharedSkillOperation } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { forgetApplicationVersions } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { ConfigurationCommitError, configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationLibrary } from './configuration-library.js'
import { mcpTargetIdentity } from './mcp-target.js'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { McpReferenceTarget } from './mcp-application-recovery.js'

export interface ApplicationDescription { toolType?: string; target: string; categories: ManagedCategory[]; hasDefinition: boolean; applicationTargetKind?: 'role' | 'file'; applicationTargets?: Array<[string, string]> }
interface Dependencies {
  dataDir: string
  skillIdentity(resource: SharedConfigurationResource): Promise<ManagedSkillIdentity>
  catalog: ConfigurationCatalogClient
  serialize<T>(work: () => Promise<T>): Promise<T>
  adapters(call: CallClientPlugin): Promise<AgentAdapterDescription[]>
  instances(call: CallClientPlugin, adapter: AgentAdapterDescription): Promise<SessionInstance[]>
  selected(call: CallClientPlugin, owner: ResourceApplyTarget['owner']): Promise<SessionInstance | undefined>
  gate(item: SessionInstance, adapter?: AgentAdapterDescription): string | undefined
  describe(call: CallClientPlugin, item: SessionInstance, category: ManagedCategory): Promise<ApplicationDescription>
  port(call: CallClientPlugin, item: SessionInstance, description: ApplicationDescription, destinationNativeId?: string): Promise<ConfigurationPort>
  invalidate(item: SessionInstance): void
  mcpReferences: McpReferenceTarget
}
const targetKey = (item: SessionInstance) => JSON.stringify([item.owner.adapterId, item.owner.instanceId])
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const dictionary = (value: unknown): value is Record<string, string> => record(value) && Object.values(value).every(item => typeof item === 'string')
const supportGate = (port: ConfigurationPort, resource: SharedConfigurationResource, adapter?: AgentAdapterDescription) => {
  if (!adapter) return `${port.toolType ?? '当前 Agent'} 适配器不可用，请重新读取`
  const name = adapter.name
  if (!port.categories.includes(resource.category as ManagedCategory)) return `${name} 不支持 ${resource.category === 'mcp' ? 'MCP' : resource.category[0].toUpperCase() + resource.category.slice(1)}`
  const applyCategories = adapter.configurationCapabilities?.applyCategories
  if (applyCategories && !applyCategories.includes(resource.category)) {
    if (resource.category === 'model') return 'Model 应用仅 iCode 支持'
    if (resource.category === 'agent') return 'Agent 投影仅 iCode 支持'
    return `${name} 暂不支持应用此类型资源`
  }
  if (resource.toolType !== null && resource.toolType !== port.toolType) return '此资源不适用于当前 Agent 工具'
  return undefined
}
const placeholderRefs = (resource: SharedConfigurationResource) => {
  const payload = resource.payload
  const values = payload.kind === 'mcp' ? [payload.command, payload.url, ...(payload.args ?? []), ...Object.values(payload.env ?? {}), ...Object.values(payload.headers ?? {})].filter(text) : payload.kind === 'native' ? [payload.content] : []
  return { credentials: [...new Set(values.flatMap(value => [...value.matchAll(/\$\{credential:([A-Za-z][A-Za-z0-9_]*)\}/g)].map(match => match[1]!)))], parameters: [...new Set(values.flatMap(value => [...value.matchAll(/\$\{parameter:([A-Za-z][A-Za-z0-9_]*)\}/g)].map(match => match[1]!)))] }
}
const roleAddress = (resource: SharedConfigurationResource, nativeId: string) => {
  const address = parseRoleApplicationNativeId(nativeId)
  return address?.category === resource.category ? address : undefined
}

export function projectResourceApplyTarget(resource: SharedConfigurationResource, target: ResourceApplyTarget, relations: ResourceApplyRelation[], roles?: Array<[string, string]>, applicationTargetKind?: 'role' | 'file'): void {
  if (!target.target) return
  const related = relations.filter(relation => relation.target === target.target)
  const roleBased = applicationTargetKind === 'role' && (resource.category === 'mcp' || resource.category === 'skill')
  const roleLabels = new Map(roles ?? [])
  const roleCounts = new Map<string, number>()
  for (const [role] of roles ?? []) roleCounts.set(role, (roleCounts.get(role) ?? 0) + 1)
  const keys = new Map<string, number>()
  for (const relation of related) keys.set(relation.key, (keys.get(relation.key) ?? 0) + 1)
  const roleRelations = new Map<string, number>()
  if (roleBased) for (const relation of related) {
    const address = roleAddress(resource, relation.nativeId)
    if (address) roleRelations.set(address.role, (roleRelations.get(address.role) ?? 0) + 1)
  }
  const usedRoles = new Set<string>()
  const labelCounts = new Map<string, number>()
  const add = (label: string, role?: string, relation?: ResourceApplyRelation, refusal?: string) => {
    const disabledReason = target.disabledReason ?? refusal
    const row: ResourceApplyRow = {
      rowId: JSON.stringify([resource.id, target.target, resource.category, relation ? ['application', relation.mcpBinding?.id ?? relation.nativeId] : ['candidate', role ?? null]]), label,
      ...(role === undefined ? {} : { applicationTarget: role }), ...(relation ? { expectedNativeId: relation.nativeId, ...(relation.mcpBinding ? { expectedBindingId: relation.mcpBinding.id } : {}) } : {}),
      relationState: refusal ? 'ambiguous' : relation?.state ?? 'unapplied',
      action: disabledReason ? 'none' : relation ? relation.state === 'outdated' ? 'sync' : 'none' : 'apply',
      ...(disabledReason ? { disabledReason } : {}), applicationKeys: relation ? [relation.key] : [],
      requiresCredentials: target.requiresCredentials, requiresParameters: target.requiresParameters,
    }
    target.rows.push(row)
    if (relation) {
      relation.rowId = row.rowId; relation.label = role === undefined && related.length === 1 ? target.name : label
      if (disabledReason) relation.syncDisabledReason = disabledReason
      else delete relation.syncDisabledReason
    }
  }
  for (const relation of related) {
    const address = roleBased ? roleAddress(resource, relation.nativeId) : undefined
    if (roleBased && (!address || !roleLabels.has(address.role))) { relation.syncDisabledReason = target.disabledReason ?? '目标不再提供此应用角色，或原生标识不属于当前应用通道'; continue }
    const role = address?.role
    if (role) usedRoles.add(role)
    const index = (labelCounts.get(role ?? '') ?? 0) + 1
    labelCounts.set(role ?? '', index)
    const duplicate = keys.get(relation.key)! > 1 || role !== undefined && roleCounts.get(role)! > 1
    add(role ? `${roleLabels.get(role)}${roleRelations.get(role)! > 1 ? ` · 应用 ${index}` : ''}` : related.length > 1 ? `应用 ${index}` : '应用此目标', role, relation, duplicate ? '应用关系无法唯一定位，请逐条核对' : undefined)
  }
  if (roleBased) {
    for (const [role, label] of roleLabels) if (!usedRoles.has(role)) add(label, role, undefined, !isRoleApplicationTarget(role) || roleCounts.get(role)! > 1 ? '应用角色标识无法唯一定位' : undefined)
    if (!roleLabels.size) target.disabledReason ??= '目标未提供可应用角色'
  } else if (!related.length && target.owner.adapterId === 'opencode' && resource.category === 'mcp' && roles?.length) {
    for (const [key, path] of roles) add(path, key)
  } else if (!related.length) add('应用此目标')
  if (related.length) target.applied = true
  if (roles?.length) target.applicationTargets = roles
  const appliedRoles = [...usedRoles]
  if (appliedRoles.length) target.appliedApplicationTargets = appliedRoles
}

export function resourceApplication(deps: Dependencies) {
  const eligible = (resource: SharedConfigurationResource) => {
    const value = resourceApplyEligibility(deps.dataDir, resource)
    if (!value.allowed) throw new Error(value.reason)
  }
  const requestOwner = (request: Record<string, unknown>): ResourceApplyTarget['owner'] => {
    const owner = request.owner
    if (!record(owner) || owner.environment !== 'local' || !text(owner.adapterId) || !text(owner.instanceId) || Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId') throw new Error('Invalid native session ownership')
    return owner as ResourceApplyTarget['owner']
  }
  const resolve = async (request: Record<string, unknown>, call: CallClientPlugin, destinationNativeId?: string) => {
    const owner = requestOwner(request)
    const [item, adapters] = await Promise.all([deps.selected(call, owner), deps.adapters(call)])
    const adapter = adapters.find(candidate => candidate.id === owner.adapterId)
    if (!item) throw new Error('所选 Agent 实例已不再受管理或未发现')
    if (!adapter) throw new Error('所选 Agent 适配器不可用，请重新读取')
    if (request.expectedTarget !== undefined && request.expectedTarget !== targetKey(item)) throw new Error('应用目标已变化，请重新读取后应用')
    const gate = item.disabledReason ?? deps.gate(item, adapter)
    if (gate) throw new Error(gate)
    const catalog = await deps.catalog.read()
    if (request.expectedRevision !== undefined && catalog.revision !== request.expectedRevision) throw new Error('资源目录已变化，请重新读取')
    const resource = catalog.resources.find(candidate => candidate.id === request.resourceId)
    if (!resource) throw new Error('资源不存在')
    if (resource.category !== request.category) throw new Error('请求类别与资源类别不一致')
    eligible(resource)
    const description = await deps.describe(call, item, resource.category as ManagedCategory)
    const port = await deps.port(call, item, description, resource.category === 'skill' ? undefined : destinationNativeId)
    const unsupported = supportGate(port, resource, adapter)
    if (unsupported) throw new Error(unsupported)
    return { item, adapter, catalog, resource, description, port }
  }
  const draftFor = async (request: Record<string, unknown>, context: Awaited<ReturnType<typeof resolve>>, library: ReturnType<typeof configurationLibrary>) => {
    let role = request.applicationTarget as string | undefined
    const targetKind = context.description.applicationTargetKind ?? context.adapter.configurationCapabilities?.applicationTargetKind
    const roleTargeted = targetKind === 'role' && (context.resource.category === 'mcp' || context.resource.category === 'skill')
    if (roleTargeted) {
      const address = typeof request.expectedNativeId === 'string' ? roleAddress(context.resource, request.expectedNativeId) : undefined
      if (request.expectedNativeId !== undefined && !address) throw new Error('此应用标识不属于当前角色通道，请从原生配置核对')
      if (address) { if (role !== undefined && role !== address.role) throw new Error('同步角色与原应用不一致'); role = address.role }
      const roles = context.description.applicationTargets ?? []
      if (role !== undefined && (!isRoleApplicationTarget(role) || roles.filter(([key]) => key === role).length !== 1)) throw new Error('所选应用角色不存在或无法唯一定位')
    }
    const installed = context.catalog.mcpInstallations?.find(row => row.id === context.resource.mcpProgram?.installationId)
    const installedFiles = installed && await verifyRuntime(deps.dataDir, context.resource, installed)
    let materialized = await materializeMcp(context.resource, mcpContentStore(deps.dataDir, acquireFileLock), true, installedFiles)
    if (context.resource.category === 'mcp' && request.credentials && request.parameters) {
      const substitute = (value: string) => value.replace(/\$\{(credential|parameter):([A-Za-z][A-Za-z0-9_]*)\}/g, (_, kind: string, name: string) => {
        const values = request[kind === 'credential' ? 'credentials' : 'parameters'] as Record<string, string>
        if (!Object.hasOwn(values, name)) throw new Error('缺少凭据或本机参数：' + name)
        return values[name]!
      })
      const payload = materialized.payload
      const fields = (values: Record<string,string>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, substitute(value)]))
      if (payload.kind === 'mcp') {
        if ([payload.url, payload.command].some(value => value && substitute(value) !== value)) throw new Error('连接地址或启动器变化，请重新确认目标')
        const args = payload.args?.map(substitute), env = payload.env && fields(payload.env)
        if (payload.transport === 'stdio') {
          const allowed = context.resource.mcpProgram ? mcpContentStore(deps.dataDir, acquireFileLock).runtimeDirectory(context.resource) : undefined
          await checkMcpProgramInputs([payload.command!, ...args ?? [], ...Object.values(env ?? {})], allowed)
        }
        materialized = { ...materialized, payload: { ...payload, ...(args ? { args } : {}), ...(env ? { env } : {}), ...(payload.headers ? { headers: fields(payload.headers) } : {}) } }
      } else if (payload.kind === 'native') {
        const values: string[] = []
        const connection: unknown = JSON.parse(payload.content, (_key, value: unknown) => {
          if (typeof value !== 'string') return value
          const expanded = substitute(value)
          values.push(expanded)
          return expanded
        })
        await checkMcpProgramInputs(values)
        materialized = { ...materialized, payload: { ...payload, content: JSON.stringify(connection) } }
      }
    }
    const draft = await library.draft(context.resource.category as ManagedCategory, materialized, undefined, role)
    if (roleTargeted) {
      const address = roleAddress(context.resource, draft.resource.id)
      if (!address || context.description.applicationTargets?.filter(([key]) => key === address.role).length !== 1) throw new Error('草稿应用角色无法唯一定位，未写入目标')
    }
    if (request.expectedNativeId !== undefined && draft.resource.id !== request.expectedNativeId) throw new Error('同步草稿指向其他原生条目，未写入目标')
    return draft
  }
  return {
    async targets(resourceId: unknown, call: CallClientPlugin): Promise<ResourceApplyView> {
      if (!text(resourceId)) throw new Error('无效资源标识')
      const catalog = await deps.catalog.read(), resource = catalog.resources.find(item => item.id === resourceId)
      if (!resource || !catalog.revision) throw new Error('资源不存在')
      const eligibility = resourceApplyEligibility(deps.dataDir, resource), refs = placeholderRefs(resource)
      const relations: ResourceApplyRelation[] = catalog.applications.filter(link => link.resourceId === resource.id && link.category === resource.category).map(link => ({ ...link, key: configurationApplicationKey(link), state: applicationFreshness(resource, link), label: '未解析目标', syncDisabledReason: eligibility.allowed ? '目标实例尚未接入或不可解析' : eligibility.reason }))
      const view: ResourceApplyView = { contractVersion: 2, catalogRevision: catalog.revision, resourceRevision: resource.revision, eligibility, targets: [], relations }
      if (!eligibility.allowed) return view
      const explainUnavailableTarget = (id: string, reason: string) => {
        const prefix = '[' + JSON.stringify(id) + ','
        for (const relation of relations) if (relation.target.startsWith(prefix)) relation.syncDisabledReason = reason
      }
      if (resource.payload.kind === 'skill') {
        const target: ResourceApplyTarget = { owner: { ...USER_SHARED_SKILLS_OWNER }, name: '跨 Agent 用户共享目录（~/.agents/skills）', target: USER_SHARED_SKILLS_TARGET, rows: [], requiresCredentials: [], requiresParameters: [], skillSource: 'managed' }
        let installed = false
        const identity = await deps.skillIdentity(resource)
        const root = await physicalSharedSkillRoot(userSharedAgentsRoot())
        try {
          const inspection = await inspectManagedSkillTarget(root, resource.name, identity)
          target.sharedInstallation = { directory: inspection.target, state: inspection.status }
          installed = ['owned', 'local-modified'].includes(inspection.status)
        } catch (error) {
          target.disabledReason = error instanceof Error ? error.message : String(error)
          target.sharedInstallation = { directory: join(root, 'skills', resource.name), state: 'unverified', message: target.disabledReason }
        }
        const nativeId = sharedSkillAddress(root, resource.name)
        projectResourceApplyTarget(resource, target, relations.filter(relation => relation.nativeId === nativeId))
        for (const relation of relations) {
          if (relation.nativeId !== nativeId) relation.syncDisabledReason = '该记录属于其他共享目录或缺少目录地址，请从原同步入口操作，或仅清理旧记录'
          if (relation.target === USER_SHARED_SKILLS_TARGET) {
            const address = parseSharedSkillAddress(relation.nativeId)
            relation.label = address ? `共享目录：${address.agentsRoot}` : '旧应用记录（未保存目录地址）'
            if (relation.nativeId === nativeId) relation.sharedInstallation = target.sharedInstallation
            else if (!address) relation.sharedInstallation = { directory: join(root, 'skills'), state: 'legacy-address', message: '旧应用记录未保存安装地址；此处展示当前用户共享目录，不作为旧安装的删除依据。' }
            else {
              try {
                const inspection = await inspectManagedSkillTarget(await recordedSharedSkillRoot(address.agentsRoot), resource.name, identity)
                relation.sharedInstallation = { directory: inspection.target, state: inspection.status }
              } catch (error) {
                relation.sharedInstallation = { directory: join(address.agentsRoot, 'skills', resource.name), state: 'unverified', message: error instanceof Error ? error.message : String(error) }
              }
            }
          }
        }
        if (target.sharedInstallation?.state === 'local-modified') for (const row of target.rows) {
          if (row.expectedNativeId) row.action = 'sync'
        }
        if (!installed) {
          delete target.applied
          if (!target.disabledReason) for (const row of target.rows) { row.relationState = 'unapplied'; row.action = 'apply' }
        }
        view.targets.push(target)
        return view
      }
      const allAdapters = await deps.adapters(call)
      const knownPrefixes = allAdapters.map(adapter => '[' + JSON.stringify(adapter.id) + ',')
      for (const relation of relations) {
        if (relation.target !== USER_SHARED_SKILLS_TARGET && !knownPrefixes.some(prefix => relation.target.startsWith(prefix))) {
          relation.syncDisabledReason = '所选 Agent 适配器未安装或已不再支持'
        }
      }
      const adapters = allAdapters.filter(adapter => resource.toolType === null || adapter.toolType === undefined || adapter.toolType === resource.toolType)
      await Promise.all(adapters.map(async adapter => {
        const explainUnavailable = (reason: string) => explainUnavailableTarget(adapter.id, reason)
        if (adapter.supportStatus === 'unsupported') {
          explainUnavailable(adapter.unsupportedReason ?? `Teams 已暂停支持 ${adapter.name}`)
          return
        }
        let instances: SessionInstance[]
        try { instances = await deps.instances(call, adapter) }
        catch (error) {
          explainUnavailable(`无法读取 ${adapter.name} 的实例，请检查 Agent 配置后重试`)
          view.targets.push({ owner: { adapterId: adapter.id, instanceId: adapter.id, environment: 'local' }, name: adapter.name, rows: [], requiresCredentials: [], requiresParameters: [], disabledReason: error instanceof Error ? error.message : String(error) }); return
        }
        await Promise.all(instances.map(async item => {
          const target: ResourceApplyTarget = { owner: item.owner, name: item.name, target: targetKey(item), rows: [], requiresCredentials: refs.credentials, requiresParameters: refs.parameters }
          let roles: Array<[string, string]> | undefined
          let applicationTargetKind = adapter.configurationCapabilities?.applicationTargetKind
          target.disabledReason = item.disabledReason ?? deps.gate(item, adapter)
          if (!target.disabledReason) {
            try {
              const description = await deps.describe(call, item, resource.category as ManagedCategory)
              target.disabledReason = supportGate(await deps.port(call, item, description), resource, adapter)
              roles = description.applicationTargets
              applicationTargetKind = description.applicationTargetKind ?? applicationTargetKind
            } catch (error) { target.disabledReason = error instanceof Error ? error.message : String(error) }
          }
          if (resource.category === 'skill') target.skillSource = 'managed'
          projectResourceApplyTarget(resource, target, relations, roles, applicationTargetKind)
          view.targets.push(target)
        }))
      }))
      view.targets.sort((a, b) => Number(!!b.applied) - Number(!!a.applied) || a.owner.adapterId.localeCompare(b.owner.adapterId))
      return view
    },
    async preview(request: Record<string, unknown>, call: CallClientPlugin) {
      const keys = ['action', 'resourceId', 'owner', 'category', ...(request.applicationTarget === undefined ? [] : ['applicationTarget'])].sort().join(',')
      if (Object.keys(request).sort().join(',') !== keys || !text(request.resourceId) || !text(request.category) || request.applicationTarget !== undefined && !text(request.applicationTarget)) throw new Error('无效资源预览请求')
      const context = await resolve(request, call), library = configurationLibrary(context.port, deps.catalog, targetKey(context.item))
      await library.read()
      const draft = await draftFor(request, context, library)
      return { nativeId: draft.resource.id, content: draft.content }
    },
    async apply(request: Record<string, unknown>, call: CallClientPlugin): Promise<ResourceApplyResult> {
      const keys = ['action', 'resourceId', 'owner', 'category', 'credentials', 'parameters', 'expectedRevision', ...(request.applicationTarget === undefined ? [] : ['applicationTarget']), ...(request.confirmedOverwrite === undefined ? [] : ['confirmedOverwrite']), ...(request.expectedBindingId === undefined ? [] : ['expectedBindingId']), ...(request.expectedNativeId === undefined ? [] : ['expectedNativeId']), ...(request.expectedTarget === undefined ? [] : ['expectedTarget']), ...(request.expectedTargetKey === undefined ? [] : ['expectedTargetKey'])].sort().join(',')
      if (Object.keys(request).sort().join(',') !== keys || !text(request.resourceId) || !text(request.category) || !text(request.expectedRevision) || !dictionary(request.credentials) || !dictionary(request.parameters)
        || request.expectedTarget !== undefined && !text(request.expectedTarget) || request.applicationTarget !== undefined && !text(request.applicationTarget) || request.expectedNativeId !== undefined && !text(request.expectedNativeId) || request.confirmedOverwrite !== undefined && request.confirmedOverwrite !== true
        || request.expectedBindingId !== undefined && (!text(request.expectedBindingId) || !text(request.expectedNativeId) || request.category !== 'mcp')
        || request.expectedTargetKey !== undefined && (typeof request.expectedTargetKey !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedTargetKey))) throw new Error('无效资源应用请求')
      const { expectedNativeId } = request
      const apply = async (root?: string, verifyRoot?: () => Promise<void>): Promise<ResourceApplyResult> => {
        const owner = requestOwner(request)
        const sharedCatalog = await deps.catalog.read()
        const sharedResource = sharedCatalog.resources.find(resource => resource.id === request.resourceId)
        if (sharedResource?.payload.kind === 'skill') {
          if (sharedCatalog.revision !== request.expectedRevision) throw new Error('资源目录已变化，请重新读取')
          if (request.category !== 'skill') throw new Error('请求类别与资源类别不一致')
          eligible(sharedResource)
          if (owner.adapterId !== USER_SHARED_SKILLS_OWNER.adapterId || owner.instanceId !== USER_SHARED_SKILLS_OWNER.instanceId) throw new Error('受管 Skill 已统一应用至跨 Agent 用户共享目录（~/.agents/skills/），不再按单个 Agent 实例应用')
          if (request.expectedTarget !== undefined && request.expectedTarget !== USER_SHARED_SKILLS_TARGET) throw new Error('应用目标已变化，请重新读取后应用')
          if (!root || !verifyRoot) throw new Error('未锁定共享 Skill 目录')
          const nativeId = sharedSkillAddress(root, sharedResource.name)
          if (request.applicationTarget !== undefined || request.expectedNativeId !== undefined && (request.expectedNativeId !== nativeId || sharedCatalog.applications.filter(link => link.resourceId === sharedResource.id && link.target === USER_SHARED_SKILLS_TARGET && link.category === 'skill' && link.nativeId === nativeId).length !== 1)) throw new Error('原应用关系已不存在或无法唯一定位，请重新读取')
          const identity = await deps.skillIdentity(sharedResource)
          if (request.confirmedOverwrite === true && request.expectedTargetKey === undefined) throw new Error('Skill 覆盖确认依据缺失，请重新应用并确认当前安装')
          const plan = await planManagedSkillInstall(deps.dataDir, sharedResource.payload.directory, root, sharedResource.name, identity, { expectedSourceDigest: sharedResource.payload.kind === 'skill' ? sharedResource.payload.contentDigest : undefined, confirmedOverwrite: request.confirmedOverwrite === true, allowConflictPlan: true, allowUnmanagedOverwrite: true, expectedTargetKey: request.expectedTargetKey as string | undefined })
          if (plan.conflict && request.confirmedOverwrite !== true) return { overwrite: true, nativeId, conflict: plan.conflict, targetKey: plan.targetKey }
          if (plan.digest !== sharedResource.payload.contentDigest) throw new Error('Skill 来源内容已变化；请重新获取')
          if (!deps.catalog.bindSharedSkill) throw new Error('资源目录不支持共享地址替换，请升级组件')
          const installed = await installManagedSkill(deps.dataDir, sharedResource.payload.directory, root, sharedResource.name, identity, { expectedSourceDigest: sharedResource.payload.kind === 'skill' ? sharedResource.payload.contentDigest : undefined, confirmedOverwrite: request.confirmedOverwrite === true, allowUnmanagedOverwrite: true, expectedTargetKey: plan.targetKey, verifyRoot, acquireLock: acquireFileLock })
          const ownership = await inspectManagedSkillOwnership(root, sharedResource.name, identity)
          if (!('marker' in ownership) || ownership.status !== 'owned' || ownership.marker.digest !== installed.digest) throw new Error('Skill 已安装，但目录归属在登记前变化，请重新核对；旧关系未自动清理')
          let updated: ConfigurationCatalog
          const warnings: string[] = []
          try { updated = await deps.catalog.bindSharedSkill({ resourceId: sharedResource.id, target: USER_SHARED_SKILLS_TARGET, category: 'skill', nativeId, appliedRevision: sharedResource.revision, created: true }, sharedCatalog.revision!) }
          catch (error) {
            if (!(error instanceof ConfigurationCommitError)) throw new Error('Skill 安装已完成，但应用关系登记未确认，请重新读取核对：' + (error instanceof Error ? error.message : String(error)), { cause: error })
            updated = error.catalog; warnings.push('安装与应用关系已保存，但登记回执或收尾未完成，请刷新核对')
          }
          const old = sharedCatalog.applications.filter(link => link.target === USER_SHARED_SKILLS_TARGET && link.nativeId === nativeId && link.resourceId !== sharedResource.id)
          if (old.length) try { await forgetApplicationVersions(deps.dataDir, old.map(link => ({ localId: link.resourceId, target: link.target, nativeId: link.nativeId })), acquireFileLock) }
          catch (error) { warnings.push('安装与应用关系已更新，旧应用版本补记未清理：' + (error instanceof Error ? error.message : String(error))) }
          return { appliedRevision: updated.revision!, nativeId, target: USER_SHARED_SKILLS_TARGET, ...(warnings.length ? { warnings } : {}) }
        }
        const context = await resolve(request, call, expectedNativeId)
        const { item, resource, port } = context, key = targetKey(item)
        const library = configurationLibrary(port, deps.catalog, key), catalog = await library.read()
        if (catalog.revision !== request.expectedRevision) throw new Error('资源目录已变化，请重新读取')
        let syncLink: ConfigurationCatalog['applications'][number] | undefined
        if (typeof expectedNativeId === 'string') {
          const matches = catalog.applications.filter(link => link.resourceId === resource.id && link.category === resource.category
            && link.target === key && link.nativeId === expectedNativeId && (request.expectedBindingId === undefined || link.mcpBinding?.id === request.expectedBindingId))
          if (matches.length !== 1) throw new Error('原应用关系已不存在或无法唯一定位，请重新读取')
          syncLink = matches[0]
        }
        const draft = await draftFor(request, context, library)
        const nativeExisting = (await port.list(resource.category as ManagedCategory)).some(entry => entry.id === draft.resource.id)
        const observed = resource.category === 'mcp' ? await inspectMcpOwnership(deps.dataDir, port.toolType ?? '', draft) : undefined
        const previous = catalog.applications.find(link => observed ? link.mcpBinding?.entry === observed.entry
          : link.resourceId === resource.id && link.target === key && link.category === resource.category && link.nativeId === draft.resource.id)
        const legacySync = !!observed && !!syncLink && !syncLink.mcpBinding
        if (legacySync && !nativeExisting) throw new Error('旧 MCP 连接已不存在，请取消原应用记录后重新应用')
        const bound = !legacySync && previous?.resourceId === resource.id && (!observed || observed.owned && observed.generation === previous.mcpBinding?.generation)
        if (observed && syncLink?.mcpBinding && (!bound || syncLink.mcpBinding.id !== previous?.mcpBinding?.id)) throw new Error('原应用目标或接管权限已变化，请重新确认应用')
        const nativeTargetKey = createHash('sha256').update(JSON.stringify([key, resource.category, draft.resource.id, draft.path, draft.revision, observed ? observed.proposal : draft.originalContent, resource.id, resource.revision, nativeExisting, observed?.entry, observed?.generation, resource.mcpProgram?.installationId])).digest('hex')
        if (request.confirmedOverwrite === true && request.expectedTargetKey !== nativeTargetKey) throw new Error('确认后的目标配置或位置已变化，请重新应用；本次未覆盖')
        const externallyEdited = observed && observed.fingerprint !== previous?.mcpBinding?.fingerprint
        if (resource.category !== 'skill' && nativeExisting && (!bound || externallyEdited) && request.confirmedOverwrite !== true) {
          const name = !bound && observed?.owned && observed.generation === previous?.mcpBinding?.generation ? catalog.resources.find(row => row.id === previous?.resourceId)?.name : undefined
          const mcpTakeover = name ? { name } : observed?.state === 'managed' && !observed.owned ? { foreign: true as const } : undefined
          return { overwrite: true, nativeId: draft.resource.id, targetKey: nativeTargetKey, ...(mcpTakeover ? { mcpTakeover } : {}) }
        }
        const credentials = request.credentials as Record<string, string>, parameters = request.parameters as Record<string, string>
        const typedMcp = resource.category === 'mcp'
        let content = typedMcp ? draft.content : draft.content.replace(/\$\{credential:([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name) => { if (!Object.hasOwn(credentials, name)) throw new Error('缺少凭据：' + name); return credentials[name]! })
        if (!typedMcp) content = content.replace(/\$\{parameter:([A-Za-z][A-Za-z0-9_]*)\}/g, (_, name) => { if (!Object.hasOwn(parameters, name)) throw new Error('缺少本机参数：' + name); return parameters[name]! })
        try { await port.validate(resource.category as ManagedCategory, draft, content) } catch (error) { throw new Error('凭据或本机参数替换后的内容未通过校验：' + (error instanceof Error ? error.message : String(error))) }
        const distribution = resource.payload.kind === 'mcp' ? resource.payload.distribution : undefined
        let pin: Awaited<ReturnType<typeof storage.reserveMcpApplication>> | undefined
        let writeIdentity: Awaited<ReturnType<typeof mcpTargetIdentity>> | undefined
        const operationId = randomUUID().replaceAll('-', '')
        const storage = configurationResourceStore(deps.dataDir)
        const commit = async () => {
          const mcpWrite = observed ? await planMcpOwnership(deps.dataDir, port.toolType ?? '', draft, operationId, bound ? previous : undefined, observed) : undefined
          let readyToWrite = false
          let saved: import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationDocument
          try {
            saved = await library.save(resource.category as ManagedCategory, draft, content, resource, { created: !nativeExisting,
              expectedNativeId,
              ...(typedMcp ? { resolvedInputs: true, mcpWrite } : {}), operationId,
              beforeSave: async () => {
                if (mcpWrite) {
                  writeIdentity = await mcpTargetIdentity(item, command => deps.mcpReferences.invoke(call,item.owner.adapterId,command,item.installation))
                  if (writeIdentity.source === 'mcpFile' && (!draft.path || await configurationPath(draft.path) !== writeIdentity.root)) throw new Error('MCP 草稿与实际配置文件不一致，本次未写入')
                  if (distribution?.type === 'bundle') await storage.prepareMcpInstallation(resource)
                  pin = await storage.reserveMcpApplication(resource, key, draft.resource.id, {
                    operationId, resourceId: resource.id, resourceRevision: resource.revision, created: !nativeExisting,
                    binding: mcpWrite.binding, previousBinding: previous?.mcpBinding, installationId: resource.mcpProgram?.installationId,
                  }, writeIdentity)
                  await issueMcpPermit(deps.dataDir, mcpWrite)
                  await pin.markIssued()
                }
                readyToWrite = true
              },
            }).finally(() => deps.invalidate(item))
          } catch (error) {
            if (!readyToWrite || isNotCommitted(error)) {
              if (mcpWrite && pin) {
                try { await revokeMcpWrite(deps.dataDir, mcpWrite, pin.release, !readyToWrite) }
                catch (cleanup) { throw new AggregateError([error, cleanup], error instanceof Error ? error.message : String(error)) }
              }
            }
            throw error
          }
          const warnings: string[] = []
          if (writeIdentity) try {
            const verifyIdentity = async () => {
              const fresh = await deps.selected(call, item.owner)
              return !!fresh && JSON.stringify(await mcpTargetIdentity(fresh, command => deps.mcpReferences.invoke(call,fresh.owner.adapterId,command,fresh.installation))) === JSON.stringify(writeIdentity)
            }
            if (!await verifyIdentity()) warnings.push('保存后目标位置已变化，请核对原生连接')
          } catch (error) { warnings.push('配置已保存，但目标位置核对未完成：' + (error instanceof Error ? error.message : String(error))) }
          try { await pin?.release() } catch (error) { warnings.push('原生配置与应用关系已保存，但预留收尾未完成：' + (error instanceof Error ? error.message : String(error))) }
          const updated = await deps.catalog.read()
          if (!updated.revision) throw new Error('目标已保存，但资源目录修订不可用，请核对实际状态')
          return { appliedRevision: updated.revision, ...(mcpWrite ? { mcpBindingId: mcpWrite.binding.id } : {}), nativeId: saved.resource.id, target: key, change: saved.change, ...(warnings.length ? { warnings } : {}) }
        }
        return observed ? withMcpOperation(deps.dataDir, operationId, commit) : commit()
      }
      return deps.serialize(async () => {
        if (request.category !== 'skill') return apply()
        const resource = (await deps.catalog.read()).resources.find(item => item.id === request.resourceId)
        if (!resource || resource.category !== 'skill') throw new Error('所选 Skill 资源已不存在或类别已变化')
        eligible(resource)
        return withSharedSkillOperation(userSharedAgentsRoot(), acquireFileLock, apply)
      })
    },
  }
}
