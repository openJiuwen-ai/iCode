// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mcpImporter } from './mcp-import.js'
import { discoveryRequests, localResourceIdentity } from './discovery-requests.js'
import { discoveryScope } from './discovery-settings.js'
import { skillFileOperations, type SkillFileCommand, type SkillFileSelection } from './skill-file-operations.js'
import { mcpRemovalPlans } from './mcp-removal.js'
import { configurationResourceStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { requireMcpLifecycle } from './mcp-lifecycle.js'
import type { McpImportCommand } from '../shared/mcp-import-contract.js'
import { applyLocalResource, maxCascadeSteps, removeLocalResourceCascade } from './application.js'
import { isOwnerCli, executeOwnerCli, createCliOperationCache } from './cli.js'
import { resourceAcquisition, type RestoreInput } from './acquisition.js'
import { supportsMcpUnapply, type ResourceRemovalPlan, type UnapplyPlan, type UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'

const mcpUnapplyUpgradeMessage = '请配套升级「我的资源」和「Agent 管理」后，再取消 MCP 应用。'
import { obtainBuiltinSkill, obtainFrozenBuiltinSkill } from './builtin-skills.js'
import { prepareWorkSkill, syncWorkSkillToShared, verifySharedWorkSkill, WorkSkillConfirmationRequired } from './work-skill.js'
import { userSharedAgentsRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { Context } from '@deepseek-ai/cordis'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import type { CallClientPlugin, ClientPluginRequestContext } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import { accountRequestIdentityChanged, checkedAccountRequestIdentity, type AccountRequestIdentity } from '@icode-teams/plugin-sdk/foundation/identity'
import { accountServiceCall } from '@icode-teams/plugin-sdk/foundation/identity-service-call'
import { type PreparedWorkSkill, type PrepareWorkSkillRequest, type PublishedResource, type ResourceCommand, type ResourcePackage } from '@icode-teams/internal-agent-domain/agent-resources'
import { localResourceLibrary } from './local.js'
import { localPublishing } from './publishing.js'
import type { PublishPrepareInput, PublishRecoveryInput, LocalPublishInput, AccountCleanup, RemoveCascadeInput, McpRemovalChoice, ResourceBrowseState } from '../shared/local-resource-contract.js'
import { checkedPackage, verifyPackageDigest } from '../shared/validation.js'
import { resolveUpdateSource } from './resource-policy.js'
import { checkedCatalogUpdate } from './catalog-update.js'
import { isResourceVersion, type ConflictResolution, type RestoreContentTarget, type UpdateBasis, type UpdateCheck } from '../shared/local-resource-contract.js'
import { confirmSkillWriters, initializeConfigurationLibrary, declareConfigurationWriter, requireConfigurationLibrary, skillWriterCapability } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const longPublishCallTimeoutMs = 600_000
const cloudResourceActions = new Set([
  'catalog.page', 'resource.detail', 'market.list', 'market.login',
  'publication.page', 'publication.detail', 'resource.ownership',
  'resource.withdraw', 'resource.relist', 'version.withdraw', 'version.relist',
])
export default async function agentResources(ctx: Context, config: ClientPluginConfig) {
  if (!config.dataDir) throw new Error('Agent 资源目录不可用')
  const checkSkillWriters = async () => {
    const { components, dependencies } = config
    if (!components || !dependencies) throw new Error('无法核实本机资源组件，请配套升级客户端')
    return confirmSkillWriters(components, () => dependencies.call('agent-management', { action: 'resource.skill.capability' }))
  }
  const local = localResourceLibrary(config.dataDir, checkSkillWriters)
  const skillFiles = skillFileOperations(config.dataDir, local)
  ctx.effect(() => () => skillFiles.restrictTo(''))
  const discovery = discoveryRequests(config, userSharedAgentsRoot())
  const mcp = mcpImporter(config.dataDir)
  const mcpRemoval = mcpRemovalPlans(config.dataDir)
  const supportsMcpCancellation = () => supportsMcpUnapply(config.components, 'agent-management')
  const hasMarketPlugin = (id: 'mcp-market' | 'skill-market'): boolean =>
    config.components === undefined
      ? true
      : config.components.getSnapshot().components.some(component => component.id === id && component.active)
  const cliOperations = createCliOperationCache()
  if (config.lifecycle !== 'installation-validation') {
    await declareConfigurationWriter(config.dataDir, 'agent-resources')
    await local.initialize()
  }
  ctx.provide('agent-resources', {
    version, health: () => true,
    call: async function ownerCall(input: unknown, call?: CallClientPlugin, caller?: ClientPluginCaller, request?: ClientPluginRequestContext, source: 'client' | 'cli' = 'client'): Promise<unknown> {
      const capability = (input as { action?: unknown } | null)?.action
      if (capability === 'local.writer-capability' || capability === 'local.skill-writer-capability' || capability === 'local.skill-confirmation-scope') {
        if (caller?.componentId !== 'agent-management' || Object.keys(input as object).length !== 1) throw new Error('资源库写入能力仅供 Agent 管理核对')
        if (capability === 'local.skill-writer-capability') return skillWriterCapability()
        if (capability === 'local.skill-confirmation-scope') {
          if (!call) throw new Error('无法核实资源账号')
          return discoveryScope(await localResourceIdentity(call))
        }
        return { catalog: 3, lifecycle: 3 }
      }
      const activateManager = call && (() => requireMcpLifecycle(call))
      if (isOwnerCli(input)) {
        return executeOwnerCli(input, async command => {
          let cliRequest = request
          if ((command.action === 'local.remove' || command.action === 'local.remove-cascade')
            && command.accountCleanup && typeof command.accountCleanup === 'object'
            && (command.accountCleanup as { mode?: unknown }).mode === 'current-account'
            && !cliRequest?.expectedIdentity && call) {
            const expectedIdentity = checkedAccountRequestIdentity(await call('account-access', { action: 'request-identity' }))
            cliRequest = { ...cliRequest, expectedIdentity }
          }
          return await ownerCall(command, call, caller, cliRequest, 'cli')
        }, cliOperations)
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('无效资源请求')
      const command = input as McpImportCommand | ResourceCommand | { action: 'local.adapters' } | { action: 'local.names' } | { action: 'local.page'; query: unknown } | { action: 'local.detail'; localId: string } | { action: 'local.publication-versions'; publicationId: string } | { action: 'local.list' | 'local.account' | 'identity' } | { action: 'directory.lookup'; userIds: string[] } | { action: 'local.copy'; localId: string; name: string } | { action: 'local.record-published'; publicationId: string; version: string; localId: string } | { action: 'local.remove'; accountCleanup: AccountCleanup; mcpRemoval?: McpRemovalChoice; localId: string; expectedRevision?: string; expectedResourceRevision?: string; expectedContentKey?: string } | RemoveCascadeInput | { action: 'local.remove-plan'; localId: string; accountCleanup?: {mode:'current-account'|'skip'} } | { action: 'local.content-check'; localId: string } | { action: 'local.unapply-plan'; mcpBindingId?: string; localId: string; target: string; nativeId: string; expectedRevision: string } | { action: 'local.unapply'; mcpBindingId?: string; localId: string; target: string; nativeId: string; expectedRevision: string; owner?: { adapterId: string; instanceId: string; environment: 'local' }; expectedPlanKey?: string; allowUnreachable?: true; confirmModified?: true; confirmHandover?: true } | { action: 'local.apply-targets'; localId: string } | { action: 'local.preview'; localId: string; owner: { adapterId: string; instanceId: string; environment: 'local' }; category: string; applicationTarget?: string } | { action: 'local.applied-record'; mcpBindingId?: string; localId: string; target: string; nativeId: string; version: string; appliedRevision: string } | { action: 'local.apply'; applicationRecord?: unknown; expectedNativeId?: string; expectedBindingId?: string; localId: string; owner: { adapterId: string; instanceId: string; environment: 'local' }; category: string; applicationTarget?: string; confirmedOverwrite?: true; expectedTargetKey?: string; credentials: Record<string, string>; parameters: Record<string, string>; expectedRevision: string } | { action: 'local.unbind'; mcpBindingId?: string; target: string; category: string; nativeId: string; resourceId: string; expectedRevision: string } | { action: 'local.create-model'; model: unknown } | { action: 'local.update-model'; localId: string; expectedResourceRevision?: string; model: unknown } | PublishPrepareInput | PublishRecoveryInput | LocalPublishInput | { action: 'resource.get' | 'resource.inspect' | 'resource.obtain'; id: string; version: string; conflictResolution?: ConflictResolution; updateBasis?: UpdateBasis; restoreTarget?: RestoreContentTarget } | { action: 'market.list'; view?: 'acquisition'; kind?: 'mcp' | 'skill'; keyword?: string; page?: number; pageSize?: number } | { action: 'market.login'; kind?: 'mcp' | 'skill'; account: string; password: string } | { action: 'resource.subscribe'; kind?: 'mcp' | 'skill'; remoteId: string; skillId?: string; publisherId?: string; version?: string; conflictResolution?: ConflictResolution; updateBasis?: UpdateBasis; restoreTarget?: RestoreContentTarget } | { action: 'resource.check-update'; localId: string } | RestoreInput
      if (typeof command.action !== 'string') throw new Error('无效资源操作')
      if (String(command.action) === 'local.legacy-status') {
        if (Object.keys(input).join(',') !== 'action') throw new Error('无效资源库状态请求')
        return initializeConfigurationLibrary(config.dataDir, activateManager)
      }
      let libraryUpgrade: ResourceBrowseState['libraryUpgrade']
      if (String(command.action) === 'skill.work-sync') await requireConfigurationLibrary(config.dataDir, activateManager)
      else if (!['identity', 'local.account', 'local.adapters', 'directory.lookup', 'builtin.obtain', 'skill.prepare'].includes(command.action)) {
        const status = await initializeConfigurationLibrary(config.dataDir, activateManager)
        if (status.state === 'legacy') {
          const preview = command.action === 'resource.inspect' && Object.keys(command).every(key => ['action', 'id', 'version'].includes(key))
          if (source === 'cli' || !(preview || cloudResourceActions.has(command.action))) return status
          libraryUpgrade = status
        }
      }
      let fixedIdentity = request?.expectedIdentity === undefined ? undefined : checkedAccountRequestIdentity(request.expectedIdentity)
      let accountFrozen = false
      const verifyAccount = async () => {
        if (!call) throw new Error('账号服务不可用')
        const active = checkedAccountRequestIdentity(await call('account-access', { action: 'request-identity' }))
        if (fixedIdentity && (active.subject !== fixedIdentity.subject || active.serviceBindingId !== fixedIdentity.serviceBindingId)) {
          throw Object.assign(new Error(accountRequestIdentityChanged), { status: 409 })
        }
        return active
      }
      const freezeAccount = async () => {
        if (accountFrozen) return
        if (!call) throw new Error('账号服务不可用')
        fixedIdentity = await verifyAccount()
        const peer = call, expectedIdentity = fixedIdentity
        call = (id, value, ...rest) => peer(id, id === 'account-access' && value && typeof value === 'object' && (value as { action?: unknown }).action === 'invoke'
          ? { ...value, action: 'invoke-bound', expectedIdentity } : value, ...rest)
        request = { ...request, expectedIdentity }
        accountFrozen = true
      }
      if (fixedIdentity) await freezeAccount()
      const skillScope = async () => {
        if (!call || caller || request?.browserLocation === 'remote') throw new Error('请在本机选择 Skill 文件')
        const scope = discoveryScope(await localResourceIdentity(call))
        skillFiles.restrictTo(scope)
        if (fixedIdentity && discoveryScope(fixedIdentity) !== scope) throw new Error(accountRequestIdentityChanged)
        return scope
      }
      if (command.action.startsWith('local.skill-files.')) {
        const scope = await skillScope()
        const result = await skillFiles.handle(scope, input as SkillFileCommand)
        if (await skillScope() !== scope) throw new Error(accountRequestIdentityChanged)
        return result
      }
      if (command.action.startsWith('local.discovery.')) {
        if (!call || caller || request?.browserLocation === 'remote') throw new Error('请在本机资源页面打开本地发现')
        return discovery(input, call, fixedIdentity)
      }
      if ((input as Record<string, unknown>).action === 'builtin.obtain') {
        if (!caller || !['agent-management', 'agent-execution'].includes(caller.componentId) || !config.resources) throw new Error('Official Skill acquisition requires the managed launch coordinator and installed Core resources')
        const request = input as { action: string; consumerId?: string; expected?: Array<{componentId:string;version:string;name:string;sha256:string;contentSha256:string}> }
        if (Object.keys(request).some(key => !['action', 'consumerId', 'expected'].includes(key)) || request.consumerId !== undefined && (typeof request.consumerId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(request.consumerId))) throw new Error('Invalid official Skill consumer')
        if (request.expected !== undefined) {
          if (caller.componentId !== 'agent-execution' || !request.consumerId || !Array.isArray(request.expected) || request.expected.length > 128 || new Set(request.expected.map(item => item?.componentId)).size !== request.expected.length) throw new Error('Invalid frozen official Skill request')
          return Promise.all(request.expected.map(basis => obtainFrozenBuiltinSkill(config.dataDir, basis)))
        }
        return Promise.all((await config.resources.skills(request.consumerId)).map(skill => obtainBuiltinSkill(config.dataDir, skill)))
      }
      const marketPluginOf = (kind: unknown): 'mcp-market' | 'skill-market' => {
        if (kind === undefined || kind === 'mcp') return 'mcp-market'
        if (kind === 'skill') return 'skill-market'
        throw new Error('无效的市场类别')
      }
      if (command.action === 'market.list' && command.view !== 'acquisition') {
        if (command.view !== undefined) throw new Error('无效市场页面视图')
        const marketId = marketPluginOf(command.kind)
        if (!hasMarketPlugin(marketId)) return { state: 'unavailable', message: `市场插件 ${marketId} 未安装或未启用` }
        if (!call) return { state: 'unavailable', message: '跨插件调用不可用' }
        try { return await call(marketId, command) } catch (error) { return { state: 'unavailable', message: error instanceof Error ? error.message : String(error) } }
      }
      if (command.action === 'market.login') {
        const marketId = marketPluginOf(command.kind)
        if (!hasMarketPlugin(marketId)) throw new Error(`市场插件 ${marketId} 未安装或未启用`)
        if (!call) throw new Error('跨插件调用不可用')
        return call(marketId, command)
      }
      if (command.action === 'resource.check-update') {
        const inventory = await local.readInventory()
        const source = resolveUpdateSource(inventory, command.localId)
        if (source.state !== 'ready') return { state: source.state, message: source.reason } satisfies UpdateCheck
        const channel = source.channel
        if (channel.kind !== 'square' && !hasMarketPlugin(channel.subscription.source)) {
          return { state: 'source-unavailable', message: `市场插件 ${channel.subscription.source} 未安装或未启用` } satisfies UpdateCheck
        }
        await freezeAccount()
        let targetVersion: string, publishedBy: string | undefined, recordedVersionVisible = true
        if (channel.kind !== 'square') {
          if (!call) throw new Error('跨插件调用不可用')
          const subscription = channel.subscription
          const reply = await call(subscription.source, channel.kind === 'skill'
            ? { action: 'market.entry', id: subscription.remoteId, skillId: subscription.skillId }
            : { action: 'package.fetch', id: subscription.remoteId, publisherId: subscription.publisherId }) as { version?: unknown; bundle?: unknown }
          if (!reply || !isResourceVersion(reply.version)) throw new Error('市场返回的版本无效')
          if (channel.kind === 'mcp') {
            const bundle = checkedPackage(reply.bundle, { trustedContent: true })
            if (bundle.definition.category !== 'mcp') throw new Error('市场返回的资源类型无效')
          }
          targetVersion = reply.version
        } else {
          if (!call) throw new Error('账号服务不可用')
          const request = { action: 'catalog.check-update', publicationId: source.publicationId, recordedVersion: source.recordedVersion } as const
          const resource = inventory.catalog.resources.find(item => item.id === command.localId)!
          const reply = checkedCatalogUpdate(await accountServiceCall<ResourceCommand>(call, 'agent-resources-server')(request), request, resource)
          if (reply.state === 'unavailable') return { state: 'source-unavailable', message: '无法确认更新来源：来源资源当前不可见或不存在' } satisfies UpdateCheck
          if (reply.state === 'no-version') return { state: 'no-version', message: '来源当前没有可获取版本' } satisfies UpdateCheck
          publishedBy = reply.candidate.publishedBy
          targetVersion = reply.candidate.version
          recordedVersionVisible = reply.recordedVersionVisible
        }
        if (targetVersion === source.recordedVersion) return { state: 'same', recordedVersion: source.recordedVersion, targetVersion } satisfies UpdateCheck
        const updateBasis: UpdateBasis = { localId: command.localId, sourceKey: source.sourceKey, recordedVersion: source.recordedVersion, targetVersion }
        const next = channel.kind === 'square'
          ? { action: 'resource.obtain' as const, id: source.publicationId, version: targetVersion, updateBasis }
          : { action: 'resource.subscribe' as const, kind: channel.kind, remoteId: channel.subscription.remoteId, ...(channel.kind === 'skill' ? { skillId: channel.subscription.skillId } : { publisherId: channel.subscription.publisherId }), version: targetVersion, updateBasis }
        return { state: 'available', recordedVersion: source.recordedVersion, targetVersion, recordedVersionVisible, ...(publishedBy ? { publishedBy } : {}), next } satisfies UpdateCheck
      }
      if (String(command.action).startsWith('local.mcp.')) {
        const action = input as McpImportCommand | { action: 'local.mcp.discard'; token: string }
        const localMaintenance = ['local.mcp.reconcile', 'local.mcp.cleanup', 'local.mcp.cleanup-plan', 'local.mcp.installation-dates', 'local.mcp.check-runtime', 'local.mcp.reinstall', 'local.mcp.abandon'].includes(action.action)
        if (!localMaintenance) await freezeAccount()
        if (!localMaintenance && !fixedIdentity) throw new Error('导入需要当前账号身份')
        const importIdentity = fixedIdentity
        const readOnlyMcp = ['local.mcp.status', 'local.mcp.installation-dates', 'local.mcp.check-runtime', 'local.mcp.cleanup-plan'].includes(action.action)
        return ctx.observe.run(readOnlyMcp ? 'agent.resources.mcp' : 'agent.resources.mcp.mutate', { action: action.action, componentId: 'agent-resources' }, async operation => {
          const result = await (async () => {
            if (action.action === 'local.mcp.upload') {
              if (request?.hostOperation !== 'bundle-upload' || typeof action.filePath !== 'string' || typeof action.fileName !== 'string') throw new Error('程序文件必须通过文件上传通道传入，不能指定本机路径')
              return mcp.upload(action.filePath, action.fileName, importIdentity!)
            }
            if (action.action === 'local.mcp.preview') return mcp.preview(action.token, action.form, importIdentity!, action.localId, action.expectedResourceRevision)
            if (action.action === 'local.mcp.confirm') {
              return mcp.confirm(action.token, action.form, action.reviewedHash, action.expectedRevision, action.operationId, importIdentity!, action.localId, async needsDistribution => {
                if (needsDistribution) await requireMcpLifecycle(call)
                await verifyAccount()
              })
            }
            if (action.action === 'local.mcp.status') return mcp.status(action.operationId, importIdentity!)
            if (action.action === 'local.mcp.discard') return mcp.discard(action.token, importIdentity!)
            if (action.action === 'local.mcp.reconcile') { await requireMcpLifecycle(call); return call!('agent-management', { action: 'resource.mcp.reconcile', pinId: action.pinId }) }
            if (action.action === 'local.mcp.abandon') {
              if (action.confirmedStopped !== true || action.confirmedKeep !== true) throw new Error('须确认已停止相关 Agent 并保留当前连接')
              await requireMcpLifecycle(call)
              return call!('agent-management', { action: 'resource.mcp.abandon', pinId: action.pinId, expectedKey: action.expectedKey, confirmedStopped: true, confirmedKeep: true })
            }
            if (action.action === 'local.mcp.complete-acquisition') return local.completeMcpAcquisition(action.localId, action.operationId, importIdentity!)
            if (action.action === 'local.mcp.installation-dates') return configurationResourceStore(config.dataDir).mcpInstallationDates()
            if (action.action === 'local.mcp.check-runtime') {
              if (!action.localId || !action.expectedInstallationId) throw new Error('请选择当前安装的 MCP 资源')
              return configurationResourceStore(config.dataDir).checkMcpRuntime(action.localId, action.expectedInstallationId)
            }
            if (action.action === 'local.mcp.reinstall') {
              if (![action.localId, action.expectedRevision, action.expectedInstallationId].every(value => typeof value === 'string' && value)) throw new Error('请选择要重新安装的 MCP 资源')
              await requireMcpLifecycle(call)
              return configurationResourceStore(config.dataDir).reinstallMcpProgram(action.localId, action.expectedRevision, action.expectedInstallationId)
            }
            if (action.action === 'local.mcp.cleanup-plan' || action.action === 'local.mcp.cleanup') {
              if (!action.installationId || typeof action.installationId !== 'string' || 'digest' in action || 'confirmedStopped' in action) throw new Error('旧清理请求已停用，请在“管理 MCP 程序”重新选择运行目录')
              await requireMcpLifecycle(call)
              return action.action === 'local.mcp.cleanup-plan'
                ? mcpRemoval.cleanupPlan(action.installationId, fixedIdentity)
                : mcpRemoval.cleanup(action.installationId, action.expectedKey, fixedIdentity)
            }
            throw new Error('无效 MCP 导入操作')
          })()
          operation.result({ outcome: result && typeof result === 'object' && 'state' in result ? String(result.state) : 'completed' })
          return result
        })
      }
      if (command.action === 'local.adapters') {
        if (Object.keys(input).some(key => key !== 'action')) throw new Error('无效适配器列表请求')
        if (!call) return { adapters: [] }
        const listed = await call('agent-management', { action: 'adapter.list' }) as { adapters?: Array<{ id?: unknown; name?: unknown; toolType?: unknown }> }
        const adapters = Array.isArray(listed?.adapters)
          ? listed.adapters
              .filter((item): item is { id: string; name: string; toolType?: string } => Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'))
              .map(({ id, name, toolType }) => ({ id, name, ...(typeof toolType === 'string' && toolType ? { toolType } : {}) }))
          : []
        return { adapters }
      }
      if (command.action === 'local.list') return local.list()
      if (command.action === 'local.names') {
        if (Object.keys(command).join(',') !== 'action') throw new Error('无效本机名称查询')
        return (await local.readInventory()).catalog.resources.map(resource => resource.name)
      }
      if (command.action === 'local.page') {
        if (Object.keys(command).sort().join(',') !== 'action,query') throw new Error('无效本机分页请求')
        return local.page(command.query, fixedIdentity)
      }
      if (command.action === 'local.detail') {
        if (Object.keys(command).sort().join(',') !== 'action,localId' || typeof command.localId !== 'string') throw new Error('无效本机详情请求')
        return local.detail(command.localId)
      }
      if (command.action === 'local.publication-versions') {
        if (Object.keys(command).sort().join(',') !== 'action,publicationId' || typeof command.publicationId !== 'string') throw new Error('无效本机版本请求')
        return local.publicationVersions(command.publicationId)
      }
      if ((input as { action: string }).action === 'local.skill-discovery') {
        if (Object.keys(input).some(key => key !== 'action')) throw new Error('无效共享 Skill 发现请求')
        if (!call) throw new Error('Agent 管理不可用')
        return call('agent-management', { action: 'skill.discovery' })
      }
      if (command.action === 'local.account') {
        if (!call) throw new Error('账号服务不可用')
        const account = await call('account-access', { action: 'status' }) as { account?: unknown | null }
        return { signedIn: !!account?.account }
      }
      if (command.action === 'local.create-model') return local.createModel(command.model)
      if (command.action === 'local.update-model') { if (typeof command.localId !== 'string') throw new Error('请选择本地资源'); return local.updateModel(command.localId, command.model, command.expectedResourceRevision) }
      if (command.action === 'local.content-check') return local.checkContent(command.localId)
      if (command.action === 'local.copy') {
        const { selection } = command as { selection?: SkillFileSelection }
        if (selection !== undefined) {
          if (Object.keys(command).sort().join() !== 'action,localId,name,selection') throw new Error('无效的 Skill 副本请求')
          const scope = await skillScope()
          return skillFiles.copy(scope, command.localId, command.name, selection, async () => {
            if (await skillScope() !== scope) throw new Error(accountRequestIdentityChanged)
          })
        }
        const resource = (await local.readInventory()).catalog.resources.find(item => item.id === command.localId)
        if (resource?.payload.kind === 'skill') {
          const scope = await skillScope()
          const view = await skillFiles.open(scope, resource.id, resource.revision, { kind: 'copy' })
          try {
            if (view.model.choices.some(file => file.external || file.broken || file.linkedFrom)) throw Object.assign(new Error('请先用 resources local skill-files 核对链接和文件选择，再另存副本'), { status: 400 })
            const { operationId, selected: paths } = view
            const review = await skillFiles.handle(scope, { action: 'local.skill-files.review', operationId, paths })
            if (!review || !('key' in review)) throw new Error('无法核对 Skill 副本')
            return await skillFiles.copy(scope, resource.id, command.name, { operationId, paths, key: review.key }, async () => {
              if (await skillScope() !== scope) throw new Error(accountRequestIdentityChanged)
            })
          } finally { skillFiles.close(view.operationId) }
        }
        if (resource?.payload.kind === 'mcp' && resource.payload.distribution) await requireMcpLifecycle(call)
        return local.copy(command.localId, command.name)
      }
      if ((input as { action: string }).action === 'local.record-published') throw new Error('发布关联仅能由完成发布的后台流程登记')
      if (command.action === 'local.applied-record') {
        if (![command.localId, command.target, command.nativeId, command.version, command.appliedRevision].every(value => typeof value === 'string' && value)) throw new Error('无效应用版本登记')
        await local.recordApplied({ localId: command.localId, target: command.target, nativeId: command.nativeId, ...(command.mcpBindingId ? { mcpBindingId: command.mcpBindingId } : {}), version: command.version, appliedRevision: command.appliedRevision })
        return {}
      }
      if (command.action === 'local.remove-plan') {
        const initial = await local.removalPlan(command.localId)
        if (initial.mcp && initial.applications.length && !supportsMcpCancellation()) throw new Error(mcpUnapplyUpgradeMessage)
        if (initial.mcp && initial.applications.length > maxCascadeSteps) throw new Error(`此 MCP 关联超过 ${maxCascadeSteps} 项，请先分批取消应用后再移除`)
        const mcpRemovalRevision = initial.scopeAfter?.(0)
        if (initial.mcp && command.accountCleanup?.mode === 'current-account' && !fixedIdentity) await freezeAccount()
        const applications: UnapplyPlan[] = []
        if (initial.applications.length && !call) throw new Error('跨插件调用不可用')
        for (let offset = 0; offset < initial.applications.length; offset += 4) {
          applications.push(...await Promise.all(initial.applications.slice(offset, offset + 4).map(link => call!('agent-management', {
            action: 'resource.unapply.plan', resourceId: command.localId, target: link.target, nativeId: link.nativeId, expectedRevision: initial.revision,
            ...(mcpRemovalRevision ? { mcpRemovalRevision } : {}),
            ...(link.mcpBinding ? { mcpBindingId: link.mcpBinding.id } : {}),
          }) as Promise<UnapplyPlan>)))
        }
        const mcpPlan = initial.mcp ? await mcpRemoval.preview(initial, fixedIdentity, fixedIdentity && call ? accountServiceCall<ResourceCommand>(call, 'agent-resources-server') : undefined) : undefined
        return { resourceId: initial.resourceId, resourceName: initial.resourceName, resourceRevision: initial.resourceRevision, revision: initial.revision, operation: initial.operation, hasRecoverableSource: initial.hasRecoverableSource, applications, ...(initial.contentKey ? { contentKey: initial.contentKey, contentModified: initial.contentModified } : {}), ...(mcpPlan ? { mcp: mcpPlan } : {}) } satisfies ResourceRemovalPlan
      }
      const executeLocalRemove = async (localId: string, cleanup: AccountCleanup, expectedRevision?: string, expectedResourceRevision?: string, expectedContentKey?: string, approved?: ReturnType<typeof mcpRemoval.verify>, completed = 0) => {
        if (!cleanup || cleanup.mode !== 'current-account' && cleanup.mode !== 'skip' || cleanup.mode === 'skip' && (typeof cleanup.reason !== 'string' || !cleanup.reason)) throw new Error('请选择明确的账号记录清理方式')
        if (cleanup.mode === 'current-account' && !fixedIdentity) throw new Error('账号记录清理缺少固定身份')
        if (expectedRevision !== undefined && typeof expectedRevision !== 'string' || expectedResourceRevision !== undefined && typeof expectedResourceRevision !== 'string') throw new Error('无效资源修订')
        const initial = await local.removalPlan(localId)
        if (initial.mcp && (!approved || expectedResourceRevision !== initial.resourceRevision)) throw new Error('请先核对并确认 MCP 移除计划')
        const catalog = await local.remove(localId, { revision: expectedRevision, resourceRevision: expectedResourceRevision, contentKey: expectedContentKey,
          ...(approved ? { mcp: { sourceKey: approved.sourceKey, revision: approved.scopeAfter(completed) } } : {}) })
        if (initial.operation === 'unshare') discovery.resetResults()
        const warnings = [...(catalog.warnings ?? []), ...(approved ? await mcpRemoval.cleanupRemoved(approved.targets) : [])]
        if (initial.accountRecord && (!approved || cleanup.mode === 'current-account')) {
          try {
            if (cleanup.mode === 'skip') throw new Error(cleanup.reason)
            if (!call) throw new Error('账号服务不可用')
            const remote = accountServiceCall<ResourceCommand>(call, 'agent-resources-server')
            if (approved) {
              if (!approved.account) throw new Error('没有已核对的账号记录，本次保留')
              await mcpRemoval.cleanAccount(approved.account, remote)
            } else {
              const receipt = await remote({ action: 'acquisition.remove', ...initial.accountRecord })
              if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || Object.keys(receipt).length) throw new Error('账号记录清理结果尚未确认')
            }
          } catch (error) {
            warnings.push('本地资源已移除；但账号获取记录删除失败：' + (error instanceof Error ? error.message : String(error)) + '。「恢复历史获取」可能仍显示该资源。')
          }
        }
        return { ...catalog, ...(warnings.length ? { warnings } : {}) }
      }
      if (command.action === 'local.remove') {
        const approved = mcpRemoval.verify(await local.removalPlan(command.localId), command.expectedRevision, command.mcpRemoval, fixedIdentity)
        return executeLocalRemove(command.localId, command.accountCleanup, approved ? approved.expectedRevision : command.expectedRevision, command.expectedResourceRevision, command.expectedContentKey, approved)
      }
      if (command.action === 'local.remove-cascade') {
        const initial = await local.removalPlan(command.localId)
        if (initial.mcp && initial.applications.length && !supportsMcpCancellation()) throw new Error(mcpUnapplyUpgradeMessage)
        const approved = mcpRemoval.verify(initial, command.expectedRevision, command.mcpRemoval, fixedIdentity)
        const expectedRevision = approved ? approved.expectedRevision : command.expectedRevision
        if (approved && (!Array.isArray(command.applications) || initial.applications.length !== command.applications.length ||
          initial.applications.some((link, index) => {
            const step = command.applications[index]
            return !step?.expectedPlanKey || step.target !== link.target || step.nativeId !== link.nativeId || step.mcpBindingId !== link.mcpBinding?.id
          }))) throw new Error('取消范围与确认的 MCP 应用关系不一致，请重新预览')
        if (initial.revision !== expectedRevision || initial.resourceRevision !== command.expectedResourceRevision) throw new Error('资源目录或内容修订已变化，未取消应用或移除资源，请重新操作')
        if (initial.contentModified && command.expectedContentKey === undefined) throw Object.assign(new Error('Teams 中的文件已被修改，请先确认移除这些改动；本次未取消应用或移除资源'), { code: 'local-modified' })
        if (command.expectedContentKey !== undefined && initial.contentKey !== command.expectedContentKey) throw new Error('确认后的本机文件已变化，未取消应用或移除资源，请重新操作')
        return removeLocalResourceCascade({ ...command, expectedRevision }, {
          hasFixedIdentity: !!fixedIdentity,
          independentTargets: !!approved,
          unapply: async (step, currentRevision, completed) => {
            if (approved) {
              await local.checkRemovalSource(command.localId, approved.sourceKey)
              if (!supportsMcpCancellation()) throw new Error(mcpUnapplyUpgradeMessage)
            }
            if (!call) throw new Error('跨插件调用不可用')
            return await call('agent-management', {
              action: 'resource.unapply',
              resourceId: command.localId,
              target: step.target,
              nativeId: step.nativeId,
              ...(step.mcpBindingId !== undefined ? { mcpBindingId: step.mcpBindingId } : {}),
              expectedRevision: currentRevision,
              ...(approved ? { mcpRemovalRevision: approved.scopeAfter(completed) } : {}),
              ...(step.owner !== undefined ? { owner: step.owner } : {}),
              ...(step.expectedPlanKey !== undefined ? { expectedPlanKey: step.expectedPlanKey } : {}),
              ...(step.allowUnreachable !== undefined ? { allowUnreachable: step.allowUnreachable } : {}),
              ...(step.confirmHandover === true ? { confirmHandover: true } : {}),
              ...(step.confirmModified !== undefined ? { confirmModified: step.confirmModified } : {}),
            }) as UnapplyResult
          },
          remove: (expectedRevision, expectedResourceRevision, accountCleanup) => executeLocalRemove(command.localId, accountCleanup, expectedRevision, expectedResourceRevision, command.expectedContentKey, approved, initial.applications.length),
        })
      }
      if ((command.action === 'local.unapply-plan' || command.action === 'local.unapply') && !supportsMcpCancellation()) {
        const catalog = await configurationResourceStore(config.dataDir).read()
        if (catalog.resources.some(row => row.id === command.localId && row.category === 'mcp')) throw new Error(mcpUnapplyUpgradeMessage)
      }
      if (command.action === 'local.unapply-plan') {
        if (!call || ![command.localId, command.target, command.nativeId, command.expectedRevision].every(value => typeof value === 'string' && value)) throw new Error('请选择有效的应用关系')
        return call('agent-management', { action: 'resource.unapply.plan', resourceId: command.localId, ...(command.mcpBindingId !== undefined ? { mcpBindingId: command.mcpBindingId } : {}), target: command.target, nativeId: command.nativeId, expectedRevision: command.expectedRevision })
      }
      if (command.action === 'local.unapply') {
        if (!call || ![command.localId,command.target,command.nativeId,command.expectedRevision].every(value => typeof value === 'string') || command.allowUnreachable !== undefined && command.allowUnreachable !== true || command.confirmHandover !== undefined && command.confirmHandover !== true || command.confirmModified !== undefined && command.confirmModified !== true || command.expectedPlanKey !== undefined && typeof command.expectedPlanKey !== 'string') throw new Error('请选择有效的应用关系')
        return call('agent-management', { action: 'resource.unapply', resourceId: command.localId, ...(command.mcpBindingId !== undefined ? { mcpBindingId: command.mcpBindingId } : {}), target: command.target, nativeId: command.nativeId, expectedRevision: command.expectedRevision, ...(command.owner !== undefined ? { owner: command.owner } : {}), ...(command.expectedPlanKey !== undefined ? { expectedPlanKey: command.expectedPlanKey } : {}), ...(command.allowUnreachable !== undefined ? { allowUnreachable: command.allowUnreachable } : {}), ...(command.confirmHandover === true ? { confirmHandover: true } : {}), ...(command.confirmModified !== undefined ? { confirmModified: command.confirmModified } : {}) })
      }
      if (command.action === 'local.apply-targets') {
        if (!call || typeof command.localId !== 'string') throw new Error('请选择本地资源')
        return call('agent-management', { action: 'apply.targets', resourceId: command.localId })
      }
      if (command.action === 'local.apply') {
        if (!call || typeof command.localId !== 'string' || typeof command.category !== 'string' || typeof command.expectedRevision !== 'string' || !command.owner || typeof command.owner !== 'object' || !command.credentials || typeof command.credentials !== 'object' || Array.isArray(command.credentials) || !command.parameters || typeof command.parameters !== 'object' || Array.isArray(command.parameters) || command.applicationTarget !== undefined && typeof command.applicationTarget !== 'string' || command.confirmedOverwrite !== undefined && command.confirmedOverwrite !== true || command.expectedBindingId !== undefined && (typeof command.expectedBindingId !== 'string' || !command.expectedBindingId) || command.expectedNativeId !== undefined && (typeof command.expectedNativeId !== 'string' || !command.expectedNativeId) || command.expectedTargetKey !== undefined && (typeof command.expectedTargetKey !== 'string' || !/^[a-f0-9]{64}$/.test(command.expectedTargetKey))) throw new Error('无效资源应用请求')
        return applyLocalResource(command, { action: 'resource.apply', resourceId: command.localId, owner: command.owner, category: command.category, credentials: command.credentials, parameters: command.parameters, expectedRevision: command.expectedRevision, ...(command.applicationTarget !== undefined ? { applicationTarget: command.applicationTarget } : {}), ...(command.confirmedOverwrite !== undefined ? { confirmedOverwrite: command.confirmedOverwrite } : {}), ...(command.expectedTargetKey !== undefined ? { expectedTargetKey: command.expectedTargetKey } : {}), ...(command.expectedBindingId ? { expectedBindingId: command.expectedBindingId } : {}), ...(command.expectedNativeId !== undefined ? { expectedNativeId: command.expectedNativeId } : {}) }, local, call)
      }
      if (command.action === 'local.unbind') {
        if (!call || ![command.target,command.category,command.nativeId,command.resourceId,command.expectedRevision].every(value => typeof value === 'string')) throw new Error('无效应用关系')
        return call('agent-management', { action: 'resource.unbind', ...(command.mcpBindingId !== undefined ? { mcpBindingId: command.mcpBindingId } : {}), target: command.target, category: command.category, nativeId: command.nativeId, resourceId: command.resourceId, expectedRevision: command.expectedRevision })
      }
      if (command.action === 'market.list' && !hasMarketPlugin(marketPluginOf(command.kind))) {
        const marketId = marketPluginOf(command.kind)
        return { contractVersion: 1, guard: 'acquisition-page-v1', state: 'unavailable', message: `市场插件 ${marketId} 未安装或未启用`, libraryUpgrade }
      }
      if (!call && command.action === 'market.list') return { contractVersion: 1, guard: 'acquisition-page-v1', state: 'unavailable', message: '跨插件调用不可用', libraryUpgrade }
      if (!call) throw new Error('账号服务不可用')
      if (command.action === 'identity') {
        await freezeAccount()
        const account = await call('account-access', { action: 'status' }) as { account?: { userId: string; username: string } | null }
        if (!account?.account) throw new Error('请先登录 Teams 账号')
        const roster = await accountServiceCall<{ action: 'visible-groups' }>(call, 'team-groups-server')({ action: 'visible-groups' })
        return { account: account.account, roster }
      }
      if (command.action === 'directory.lookup') {
        if (!Array.isArray(command.userIds) || command.userIds.length > 100 || command.userIds.some(id => typeof id !== 'string' || !id || id.length > 128)) throw new Error('无效用户查询')
        await freezeAccount()
        return call('account-access', { action: 'directory', input: { action: 'lookup-users', userIds: command.userIds } })
      }
      const remote = async (input: ResourceCommand) => { await freezeAccount(); return accountServiceCall<ResourceCommand>(call!, 'agent-resources-server')(input) }
      const requestIdentity = async () => { await freezeAccount(); return fixedIdentity! }
      const downloadBundle = async (id: string, targetVersion: string, expectedSha256: string, expectedSizeBytes: number, purpose: 'get' | 'launch' | 'publish-compare' = 'get', fixedIdentity?: AccountRequestIdentity, timeoutMs = longPublishCallTimeoutMs): Promise<ResourcePackage> => {
        const expectedIdentity = fixedIdentity ?? await requestIdentity()
        const downloaded = await call!('account-access', {
          action: 'content.transfer.download',
          componentId: 'agent-resources-server',
          expectedIdentity,
          reference: { id, version: targetVersion, skillPathVersion: 2, ...(purpose === 'get' ? {} : { purpose }) },
          sha256: expectedSha256,
          sizeBytes: expectedSizeBytes,
          timeoutMs,
        }) as { downloadId?: unknown; path?: unknown }
        if (!downloaded || typeof downloaded.downloadId !== 'string' || typeof downloaded.path !== 'string') throw new Error('资源下载回执无效')
        try {
          const handle = await open(downloaded.path, constants.O_RDONLY | constants.O_NOFOLLOW)
          let raw: Buffer
          try {
            const info = await handle.stat()
            if (!info.isFile() || info.size !== expectedSizeBytes) throw new Error('对象尺寸与发布记录不符')
            raw = await handle.readFile()
          } finally {
            await handle.close()
          }
          verifyPackageDigest(raw, expectedSha256)
          return checkedPackage(JSON.parse(raw.toString('utf8')))
        } finally {
          await call!('account-access', { action: 'content.release', downloadId: downloaded.downloadId, expectedIdentity })
        }
      }
      if (command.action === 'publication.page') {
        const page = await remote(command)
        return page && typeof page === 'object' ? { ...page, libraryUpgrade } : page
      }
      const acquisition = resourceAcquisition({ local, remote, libraryUpgrade, identity:requestIdentity, peer:(...args) => call!(...args), download:(id,version,sha,bytes) => downloadBundle(id,version,sha,bytes), hasMarketPlugin })
      if (command.action === 'catalog.list' && command.view === 'acquisition') return acquisition.squarePage()
      if (command.action === 'catalog.page') {
        if (Object.keys(command).sort().join(',') !== 'action,query') throw new Error('无效资源分页请求')
        return acquisition.squarePaged(command.query)
      }
      if (command.action === 'resource.detail') return acquisition.squareDetail(command.id)
      if (command.action === 'market.list') return acquisition.marketPage(command)
      if (command.action === 'resource.subscribe') {
        return ctx.observe.run('agent.resource.install', { componentId: 'agent-resources', version, kind: command.kind }, async operation => {
          const result = await acquisition.subscribe(command)
          if (result.state === 'ok') operation.event('agent.resource.installed', { componentId: 'agent-resources', version, outcome: 'completed' })
          if (result.state === 'partial' || result.state === 'unconfirmed') {
            ctx.observe.event('agent.resource.incomplete', { componentId: 'agent-resources', version, state: result.state }, new Error('Resource installation incomplete'))
          }
          operation.result({ state: result.state })
          return result
        })
      }
      if (command.action === 'acquisition.restore') return acquisition.restore(command)
      if ((input as Record<string, unknown>).action === 'skill.prepare') {
        if (caller?.componentId !== 'agent-execution') throw new Error('Skill launch preparation requires the execution coordinator')
        const request = input as PrepareWorkSkillRequest
        if (request.contractVersion !== 2) throw new Error('Work Skill preparation contract is incompatible; upgrade the execution coordinator and resource provider')
        if (Object.keys(request).sort().join(',') !== 'action,contractVersion,resourceId,sha256,target,version' || typeof request.resourceId !== 'string' || typeof request.version !== 'string' || !/^[a-f0-9]{64}$/.test(request.sha256)) throw new Error('Invalid work Skill request')
        const targetKeys = request.target && typeof request.target === 'object' ? Object.keys(request.target).sort().join(',') : ''
        if (targetKeys !== 'agentsRoot,configRoot,instanceId' || typeof request.target.instanceId !== 'string' || !request.target.instanceId || typeof request.target.configRoot !== 'string' || !request.target.configRoot || typeof request.target.agentsRoot !== 'string' || !isAbsolute(request.target.agentsRoot)) throw new Error('Invalid work Skill application target: the selected runtime shared root is required')
        const ticketed = await remote({ action: 'resource.launch-get', id: request.resourceId, version: request.version, contractVersion: 2, skillPathVersion: 2 }) as { contractVersion: number; subject: string; resource: PublishedResource }
        if (ticketed.contractVersion !== 2 || typeof ticketed.subject !== 'string' || !ticketed.subject || !ticketed.resource) throw new Error('Authenticated Skill source is incompatible')
        const release = ticketed.resource.versions.find(v => v.version === request.version)
        if (!release) throw new Error('资源版本不存在')
        if (release.sha256 !== request.sha256) throw new Error('对象整包摘要与发布记录不符（对象可能已被覆盖）')
        const entry = { contractVersion: ticketed.contractVersion, subject: ticketed.subject, resource: ticketed.resource, bundle: await downloadBundle(request.resourceId, request.version, request.sha256, release.bytes, 'launch') }
        const prepared = await prepareWorkSkill(config.dataDir, entry.resource, entry.bundle, request.version, request.sha256)
        const agentsRoot = request.target.agentsRoot
        const serviceOrigin = config.businessUrl ? new URL(config.businessUrl).origin : undefined
        const sharedVerification = await verifySharedWorkSkill(agentsRoot, entry.resource.name, entry.bundle, {
          version: request.version,
          serviceOrigin,
        })
        const application = sharedVerification.status === 'matched'
          ? {
            instanceId: request.target.instanceId,
            configRoot: request.target.configRoot,
            sharedRoot: dirname(dirname(sharedVerification.directory)),
            directory: sharedVerification.directory,
            installationDigest: sharedVerification.digest,
          }
          : undefined
        return { contractVersion: 2, subject: entry.subject, ...prepared, ...(application ? { application } : {}), sharedVerification } satisfies PreparedWorkSkill
      }
      if ((input as Record<string, unknown>).action === 'skill.work-sync') {
        const request = input as { action: string; resourceId: string; version: string; sha256: string; confirmed?: boolean; agentsRoot?: string; expectedTargetKey?: string }
        const keys = Object.keys(request).filter(key => key !== 'expectedTargetKey').sort().join(',')
        if (request.expectedTargetKey !== undefined && (typeof request.expectedTargetKey !== 'string' || !/^[a-f0-9]{64}$/.test(request.expectedTargetKey))) throw new Error('作业 Skill 确认依据无效')
        if (!['action,confirmed,resourceId,sha256,version', 'action,agentsRoot,confirmed,resourceId,sha256,version'].includes(keys) || request.confirmed !== true || typeof request.resourceId !== 'string' || typeof request.version !== 'string' || !/^[a-f0-9]{64}$/.test(request.sha256)) {
          throw new Error('同步作业绑定 Skill 需要有效的资源版本、摘要与用户显式确认')
        }
        const management = await call('agent-management', { action: 'resource.list' }) as { applicationContractVersion?: number } | undefined
        if (!management || management.applicationContractVersion !== 2) throw new Error('Agent 管理尚不支持共享 Skill 地址与恢复，请先升级；未安装 Skill')
        const ticketed = await remote({ action: 'resource.launch-get', id: request.resourceId, version: request.version, contractVersion: 2, skillPathVersion: 2 }) as { contractVersion: number; subject: string; resource: PublishedResource }
        if (ticketed.contractVersion !== 2 || !ticketed.resource) throw new Error('Authenticated Skill source is incompatible')
        const release = ticketed.resource.versions.find(v => v.version === request.version)
        if (!release || release.sha256 !== request.sha256) throw new Error('对象整包摘要与发布记录不符（对象可能已被覆盖）')
        const bundle = await downloadBundle(request.resourceId, request.version, request.sha256, release.bytes, 'launch')
        const serviceOrigin = config.businessUrl ? new URL(config.businessUrl).origin : 'local'
        const environmentLabel = process.env.ICODE_PROFILE || (config.businessUrl ? new URL(config.businessUrl).host : 'local')
        try {
          return await syncWorkSkillToShared(config.dataDir, request.agentsRoot ?? userSharedAgentsRoot(), ticketed.resource, bundle, request.version, request.sha256, {
            confirmed: true,
            checkSkillWriters,
            expectedTargetKey: request.expectedTargetKey,
            serviceOrigin,
            environmentLabel,
          })
        } catch (error) {
          if (!(error instanceof WorkSkillConfirmationRequired)) throw error
          return { status: 'confirmation-required', message: error.message, sharedVerification: error.verification,
            request: { ...request, expectedTargetKey: error.verification.targetKey } }
        }
      }
      if (command.action === 'resource.get') {
        await freezeAccount()
        if (typeof command.id !== 'string' || typeof command.version !== 'string') throw new Error('请选择资源及版本')
        const ticketed = await remote({ action: 'resource.get', id: command.id, version: command.version, contractVersion: 2, mcpDistributionVersion: 1, skillPathVersion: 2 }) as { resource: PublishedResource }
        if (!ticketed?.resource) throw new Error('资源获取响应无效')
        const release = ticketed.resource.versions.find(v => v.version === command.version); if (!release) throw new Error('资源版本不存在')
        return { resource: ticketed.resource, bundle: await downloadBundle(command.id, command.version, release.sha256, release.bytes, 'get') }
      }
      if (command.action === 'resource.inspect' || command.action === 'resource.obtain') return acquisition.obtain({...command,action:command.action})
      if (command.action === 'publish.prepare' || command.action === 'version.publish' || command.action === 'publish.reconcile' || command.action === 'publish.end-recovery') {
        const publishing = localPublishing({ dataDir: config.dataDir, local, call, request, skillFiles,
          download: (id, targetVersion, digest, bytes, identity, timeoutMs) => downloadBundle(id, targetVersion, digest, bytes, 'publish-compare', identity, timeoutMs),
          warn: detail => ctx.logger('agent-resources').warn('%s', detail),
        })
        if (command.action === 'publish.reconcile' || command.action === 'publish.end-recovery') {
          if (!fixedIdentity || command.action === 'publish.end-recovery' && command.confirmEnd !== true) throw new Error('请以原账号核对并明确确认操作')
          return publishing.reconcilePublication(command.operationId, command.action === 'publish.end-recovery')
        }
        return command.action === 'publish.prepare' ? publishing.prepare(input as PublishPrepareInput) : publishing.publish(input as LocalPublishInput)
      }
      return remote(command as ResourceCommand)
    },
  })
}
