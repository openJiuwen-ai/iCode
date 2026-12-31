// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mcpContentStore } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { abandonMcpApplication, McpReservationEnded, reconcileMcpApplication } from './mcp-application-recovery.js'
import { isOwnerCli, executeOwnerCli, classifyAgentManagementError, createCliOperationCache } from './cli.js'
import { agentInventoryEvent } from '@icode-teams/plugin-sdk/host'
import { inventoryAttributes } from './inventory.js'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'

import { checkedWorkInvocationRebuild } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-invocation'
import type { WorkLaunchInstance, WorkLaunchInstances } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { Context } from '@deepseek-ai/cordis'
import type { PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import type { PluginExtensionRegistry } from '@icode-teams/plugin-sdk/host'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { AgentAdapterRegistry, UnregisteredAgentAdapterError, UnsupportedAgentAdapterError } from '../../../agent-execution/contracts/adapter-registry.js'
import { isSingleInstanceCliAbsent } from './cli-presence.js'
import type { AgentAdapterDescription, AgentInstallation, AgentInvocation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { localTerminalContext, selectLocalTerminal, chooseLocalDirectory, startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { AgentFilePickers } from '@icode-teams/plugin-sdk/node/local-terminal'
import { verifyMcpReceipt } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationPath, sameConfigurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { savedConfiguration, loadingResult, isConfigurationSaveCommand, configurationWrite, configurationCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { AgentInstanceStore } from './instances.js'
import { ConfigurationOperations, configurationSaveRead, configurationSaveScope, type ConfigurationSaveOperation } from './configuration-operations.js'
import { sharedSkillConfiguration } from './configuration-shared-skills.js'
import { configurationLoadPolicy } from './configuration-load-policy.js'
import { acquireBuiltinSkillLock, createBuiltinSkillSync } from './builtin-skill-sync.js'
import { sessionImportActions, checkedSessionImportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { sessionImportBaselineActions, checkedSessionImportBaselineCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import { sessionSnapshotActions, checkedSessionSnapshotCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { sessionCaptureActions, checkedSessionCaptureCommand, type SessionCaptureBinding, type SessionCaptureRoot, type SessionCaptureSource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { sessionExportActions, checkedSessionExportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
import { fileAgentToolStateStore, isAgentAttached, isMultiInstanceAttached, type AgentAttachmentState } from './provider-state.js'
import { fileWorkDefaultStore } from './work-default-store.js'
import { migrateAgentManagement } from './migration.js'
import { configurationResourceStore, checkedApplication, checkedDefinition } from './configuration-resources.js'
import { checkedConfigurationAddress, isAcquiredResource } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { declareConfigurationWriter, initializeConfigurationLibrary, requireConfigurationLibrary, skillWriterCapability } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { discoverAgentSkillLocations } from './skill-locations.js'
import { resolveCollectTarget } from './resource-collect.js'
import { nativeSkillCollection } from './native-skill-collection.js'
import { isSourceSkill as sourceSkill, resourceApplyEligibility } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { resourceApplication } from './resource-apply.js'
import { applicationUnapply } from './application-unapply.js'
import { ApplicationTargetUnavailable, type UnapplyRequest } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileWorkingDirectoryStore } from './working-directories.js'
import { checkedSessionCommand, type SessionInstance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { USER_SHARED_SKILLS_TARGET, type ConfigurationCatalog, type ConfigurationCollectPlan, type ConfigurationDefinition, type StoredConfigurationDefinition, type ConfigurationDocument, type ConfigurationPort, type ConfigurationResource, type ManagedCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { userSharedAgentsRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { physicalSharedSkillRoot } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { archiveSupersededSkills, builtinSkillsNeedRecovery, installBuiltinSkill, retireLegacyChrysBuiltinSkills } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'


declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const execute = promisify(execFile)
const object = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid Agent management request')
  return input as Record<string, unknown>
}
export default async function agentManagement(ctx: Context, config: ClientPluginConfig) {
  if (!config?.dataDir) throw new Error('Agent management storage is unavailable')
  if (config.lifecycle !== 'installation-validation' && (typeof config.components?.getSnapshot !== 'function' || typeof config.components.subscribe !== 'function' || typeof config.dependencies?.call !== 'function')) throw new Error('Agent management requires Core component lifecycle capabilities')
  if (config.lifecycle !== 'installation-validation') {
    await declareConfigurationWriter(config.dataDir, 'agent-management')
    await migrateAgentManagement(config.dataDir)
  }
  const readTools = config.remoteDesktop?.toolEnvironment
  const remoteTurnInstallations = new Map<string, AgentInstallation>()
  const cliAbsent = async (id: string) => isSingleInstanceCliAbsent(id, readTools ? { ...process.env, ...(await readTools()).values } : process.env)
  const records = new AgentInstanceStore(config.dataDir)
  const configurationOperations=new ConfigurationOperations(join(config.dataDir,'configuration-operations'),error=>ctx.observe.event('agent.configuration.background-failed',{componentId:'agent-management'},error))
  ctx.effect(()=>()=>configurationOperations.close())
  const filePickers=new AgentFilePickers()
  ctx.effect(()=>()=>filePickers.dispose())
  const preferences = fileAgentToolStateStore(config.dataDir)
  const workDefault = fileWorkDefaultStore(config.dataDir)
  const workingDirectories = fileWorkingDirectoryStore(config.dataDir)
  const cliOperations = createCliOperationCache()
  const resourceDataDir = join(dirname(dirname(config.dataDir)), 'agent-resources', 'data')
  const incompatibleResourceWriter = () => config.components?.getSnapshot().components.some(
    item => item.id === 'agent-resources' && !item.capabilities?.includes('resource-library-v3'),
  )
  if (config.lifecycle !== 'installation-validation' && !incompatibleResourceWriter()) await initializeConfigurationLibrary(resourceDataDir)
  const resources = configurationResourceStore(resourceDataDir)
  const collectNativeSkill = nativeSkillCollection(resourceDataDir, config)
  const hasActiveHostComponent = (componentId: string) =>
    Boolean(config.components?.getSnapshot().components.some(item => item.id === componentId && item.active))
  const extensions = config.extensions ?? (ctx && typeof ctx === 'object' && !('root' in ctx) ? (ctx as { extensions?: PluginExtensionRegistry }).extensions : undefined)
  const registry = new AgentAdapterRegistry(
    extensions ?? (() => []),
    {
      getRevision: () => config.components?.getSnapshot().revision,
    },
  )
  const supportsConfiguredRoot = (adapter: AgentAdapterDescription, format: string) =>
    adapter.sessionCapabilities?.capture === true && adapter.sessionCapabilities.export === true
    && !!adapter.sessionCapabilities.sessionsDirectory && adapter.snapshotFormats?.includes(format)
    && adapter.actions.includes('session.capture.list') && adapter.actions.includes('session.capture.text')
  let selectedRoot: SessionCaptureRoot | undefined
  let configuredSource: SessionCaptureBinding | undefined
  const captureBinding = (adapter: AgentAdapterDescription, instanceId: string, caller: string) => {
    if (!instanceId.startsWith('capture-root:')) return undefined
    const binding = configuredSource
    if (caller !== 'data-platform' || binding?.owner.adapterId !== adapter.id || binding.owner.instanceId !== instanceId
      || !supportsConfiguredRoot(adapter, binding.format)) {
      throw new Error('source-owner-changed: unbound session capture directory')
    }
    return binding
  }
  const workCapabilitiesCache = new Map<string, WorkLaunchInstance['capability']>()
  const WORK_PREVIEW_INSTANCE_REUSE_MS = 5_000
  const workAdapterFlights = new Map<string, Promise<SessionInstance[]>>()
  const workAdapterRecent = new Map<string, { at: number; revision: unknown; instances: SessionInstance[] }>()
  const workAdapterGenerations = new Map<string, number>()
  let workAdapterGlobalGeneration = 0
  const invalidateWorkAdapterCache = (adapterId?: string) => {
    if (adapterId === undefined) {
      workAdapterGlobalGeneration++
      workAdapterRecent.clear()
      workAdapterFlights.clear()
      return
    }
    workAdapterGenerations.set(adapterId, (workAdapterGenerations.get(adapterId) ?? 0) + 1)
    workAdapterRecent.delete(adapterId)
    workAdapterFlights.delete(adapterId)
  }
  const cloneSessionInstances = (items: SessionInstance[]): SessionInstance[] =>
    items.map(item => ({
      ...item,
      owner: { ...item.owner },
      installation: { ...item.installation },
    }))
  const isSingleInstanceAdapter = (adapter: AgentAdapterDescription) => adapter.id !== 'chrys' && adapter.id !== 'codex' && !adapter.recordActions
  const shouldSkipAbsentCliProbe = async (
    adapter: AgentAdapterDescription,
    attachment: AgentAttachmentState,
    includeRemoved: boolean,
    allowPresenceSkip: boolean,
  ): Promise<boolean> => {
    if (!allowPresenceSkip || includeRemoved || !isSingleInstanceAdapter(adapter)) return false
    if (!hasActiveHostComponent(adapter.uiBundleId)) return false
    if (attachment.attached.includes(adapter.id)) return false
    return await cliAbsent(adapter.id)
  }
  const supportsWorkAdapter = (adapter: AgentAdapterDescription) =>
    adapter.workSessions === true || adapter.id === 'chrys' || adapter.id === 'codex' || adapter.actions.includes('work.capabilities') || adapter.actions.includes('work.*')
  const projectsInstallation = (adapter: AgentAdapterDescription) => extensions?.list('agent.adapter', { version: 1 }).some(entry =>
    entry.componentId === adapter.uiBundleId && entry.capabilities?.includes('instance-probe-installation'))
  type DiscoveryOptions = { allowPresenceSkip?: boolean; allowCachedProbe?: boolean }
  const adapterInstances = async (call: CallClientPlugin, adapter: AgentAdapterDescription, attachment: AgentAttachmentState, includeRemoved: boolean,
    { allowPresenceSkip = false, allowCachedProbe = false }: DiscoveryOptions = {}): Promise<SessionInstance[]> => {
      if (!includeRemoved && isSingleInstanceAdapter(adapter) && !isAgentAttached(attachment, adapter.id)) return []
      if (await shouldSkipAbsentCliProbe(adapter, attachment, includeRemoved, allowPresenceSkip)) return []
      if(adapter.id==='codex') return (await records.list('codex')).map(({installation})=>({installation,name:`Codex · ${installation.kind} · ${installation.version ?? '未知版本'}`,owner:{adapterId:'codex',instanceId:installation.id,environment:'local' as const}}))
      const providesInstallation = projectsInstallation(adapter)
      const projectInstances = adapter.instanceProbeProjection || (providesInstallation && allowCachedProbe)
      const command = { action: 'adapter.probe', ...(projectInstances ? { projection: 'instances' } : {}) }
      const state = await call(adapter.uiBundleId, { command }) as any
      if(adapter.id==='chrys') {
        if(state.status.discovery?.state==='failed') throw new ApplicationTargetUnavailable('discovery-failed', state.status.discovery.error ?? 'iCode discovery failed')
        const discovered = state.status.discovery?.installations ?? []
        const filtered = includeRemoved ? discovered : discovered.filter((v:any) => isMultiInstanceAttached(attachment, v.entry, discovered.length, state.status.discovery?.selected, state.status.discovery?.missingSelected))
        return filtered.map((v:any)=>{
          const workReason = v.availability?.work
            ? (v.availability.work.available ? undefined : v.availability.work.reason)
            : v.error
              ?? (!v.version ? '尚未确认该安装的版本' : undefined)
              ?? (v.paths?.config?.confidence !== 'verified' || !v.paths.config.path ? '尚未确认该安装的配置目录' : undefined)
              ?? (!v.environment ? '尚未确认该安装的运行环境' : undefined)
          const availability = workReason ? { available: false, reason: workReason } : { available: true }
          const legacySelected = typeof state.status.discovery?.selected === 'string' && v.entry === state.status.discovery.selected
          return {name:`iCode · ${v.version ?? '未知版本'}`,owner:{adapterId:'chrys',instanceId:v.entry,environment:'local'},...(legacySelected ? { selected: true } : {}),installation:{id:v.entry,kind:v.method,entry:v.entry,target:v.target,version:v.version,configRoot:v.paths.config?.path,...(v.runtimeBindingDigest?{runtimeBindingDigest:v.runtimeBindingDigest}:{}),checkedAt:new Date().toISOString(),status:availability.available?'ready':'error'},...(!availability.available?{disabledReason:availability.reason}:{})}
        })
      }
      if(!state.provider.detected) return []
      if(state.provider.health!=='healthy') throw new ApplicationTargetUnavailable('discovery-failed', state.provider.lastError ?? `${adapter.name} discovery failed`)
      let { entry, target } = state
      if (providesInstallation) {
        if (![entry, target].every(value => typeof value === 'string' && value.trim())) {
          throw new ApplicationTargetUnavailable('discovery-failed', `${adapter.name} returned an incomplete installation`)
        }
      } else {
        const { invocation } = await call(adapter.uiBundleId, { command: { action: 'adapter.launch' } }) as { invocation: AgentInvocation }
        if (typeof entry !== 'string') entry = invocation.command
        if (typeof target !== 'string') target = invocation.command
      }
      return [{name:`${adapter.name} · ${state.provider.version}`,owner:{adapterId:adapter.id,instanceId:adapter.id,environment:'local' as const},installation:{id:adapter.id,kind:'cli',entry,target,version:state.provider.version,...(typeof state.configRoot==='string'?{configRoot:state.configRoot}:adapter.id==='dsh'&&typeof state.home==='string'?{configRoot:state.home}:{}),...(typeof state.launch?.binding==='string'?{runtimeBindingDigest:state.launch.binding}:{}),checkedAt:new Date().toISOString(),status:'ready'}}]
  }
  const sessionInstances = async (call: CallClientPlugin, only?: string, includeRemoved = false, options: DiscoveryOptions = {}): Promise<SessionInstance[]> => {
    const adapters = only ? [await registry.resolve(call,only)] : await registry.list(call)
    const states = new Map(await Promise.all(adapters.map(async adapter => [adapter.id, await preferences.read(adapter.id)] as const)))
    return (await Promise.all(adapters.map(async adapter => {
      try {
        return await adapterInstances(call, adapter, states.get(adapter.id)!, includeRemoved, { allowPresenceSkip: only === undefined, ...options })
      } catch (error) {
        if (only !== undefined) throw error
        if (adapter.id === 'chrys' && error instanceof ApplicationTargetUnavailable && error.reason === 'discovery-failed') throw error
        const reason = error instanceof Error ? error.message : String(error)
        ctx.observe.event?.('agent.session.instance-probe-failed', { componentId: 'agent-management', adapterId: adapter.id }, error)
        return [{
          name: adapter.name,
          owner: { adapterId: adapter.id, instanceId: adapter.id, environment: 'local' as const },
          disabledReason: reason,
          installation: { id: adapter.id, kind: 'cli', entry: adapter.id, target: adapter.id, checkedAt: new Date().toISOString(), status: 'error' as const },
        }]
      }
    }))).flat()
      .filter(item => includeRemoved || (item.disabledReason && item.installation.status === 'error') || isAgentAttached(states.get(item.owner.adapterId)!, item.owner.instanceId))
  }
  const isWorkAdapterId = async (call: CallClientPlugin, adapterId: string): Promise<boolean> => {
    const adapters = await registry.list(call)
    const adapter = adapters.find(item => item.id === adapterId)
    return Boolean(adapter && supportsWorkAdapter(adapter))
  }
  const probeWorkAdapterInstances = async (
    call: CallClientPlugin,
    adapter: AgentAdapterDescription,
    attachment: AgentAttachmentState,
    reuseRecent: boolean,
    allowPresenceSkip = false,
  ): Promise<SessionInstance[]> => {
    if (isSingleInstanceAdapter(adapter) && !isAgentAttached(attachment, adapter.id)) return []
    if (await shouldSkipAbsentCliProbe(adapter, attachment, false, allowPresenceSkip)) return []
    if (adapter.id === 'codex') {
      try {
        return await adapterInstances(call, adapter, attachment, false)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return [{
          name: adapter.name,
          owner: { adapterId: adapter.id, instanceId: adapter.id, environment: 'local' as const },
          selected: false,
          disabledReason: reason,
          installation: { id: adapter.id, kind: 'cli', entry: adapter.id, target: adapter.id, checkedAt: new Date().toISOString(), status: 'error' as const },
        }]
      }
    }
    const revision = config.components?.getSnapshot().revision
    if (reuseRecent) {
      const cached = workAdapterRecent.get(adapter.id)
      if (cached) {
        if (Date.now() - cached.at < WORK_PREVIEW_INSTANCE_REUSE_MS && cached.revision === revision) {
          return cloneSessionInstances(cached.instances)
        }
        workAdapterRecent.delete(adapter.id)
      }
    }
    const flight = workAdapterFlights.get(adapter.id)
    if (flight) return cloneSessionInstances(await flight)
    const generation = `${workAdapterGlobalGeneration}:${workAdapterGenerations.get(adapter.id) ?? 0}`
    let probeSucceeded = false
    const pending = (async (): Promise<SessionInstance[]> => {
      try {
        const items = await adapterInstances(call, adapter, attachment, false, { allowPresenceSkip })
        probeSucceeded = true
        return items
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        return [{
          name: adapter.name,
          owner: { adapterId: adapter.id, instanceId: adapter.id, environment: 'local' as const },
          selected: false,
          disabledReason: reason,
          installation: { id: adapter.id, kind: 'cli', entry: adapter.id, target: adapter.id, checkedAt: new Date().toISOString(), status: 'error' as const },
        }]
      }
    })().then(instances => {
      const currentGen = `${workAdapterGlobalGeneration}:${workAdapterGenerations.get(adapter.id) ?? 0}`
      if (probeSucceeded && !projectsInstallation(adapter) && currentGen === generation && config.components?.getSnapshot().revision === revision) {
        workAdapterRecent.set(adapter.id, { at: Date.now(), revision, instances: cloneSessionInstances(instances) })
      }
      return instances
    }).finally(() => {
      if (workAdapterFlights.get(adapter.id) === pending) workAdapterFlights.delete(adapter.id)
    })
    workAdapterFlights.set(adapter.id, pending)
    return cloneSessionInstances(await pending)
  }
  const workSessionInstances = async (
    call: CallClientPlugin,
    options: { onlyAdapters?: ReadonlySet<string>; reuseRecent?: boolean; changedAdapterId?: string } = {},
  ): Promise<SessionInstance[]> => {
    const allAdapters = (await registry.list(call)).filter(supportsWorkAdapter)
    const adapters = options.onlyAdapters
      ? allAdapters.filter(adapter => options.onlyAdapters!.has(adapter.id))
      : allAdapters
    const allowPresenceSkip = !options.onlyAdapters
    const states = new Map(await Promise.all(adapters.map(async adapter => [adapter.id, await preferences.read(adapter.id)] as const)))
    const all = (await Promise.all(adapters.map(adapter => {
      const reuse = options.changedAdapterId === undefined ? options.reuseRecent === true : adapter.id !== options.changedAdapterId
      return probeWorkAdapterInstances(call, adapter, states.get(adapter.id)!, reuse, allowPresenceSkip)
    }))).flat()
      .filter(item => (item.disabledReason && item.installation.status === 'error') || (isAgentAttached(states.get(item.owner.adapterId)!, item.owner.instanceId) && (item.owner.adapterId !== 'codex' || item.installation.kind === 'cli')))
    const preferred = await workDefault.read()
    const matchedPreferred = preferred
      ? all.find(item => item.owner.adapterId === preferred.adapterId && item.owner.instanceId === preferred.instanceId && item.owner.environment === preferred.environment && !item.disabledReason && item.installation.status === 'ready')
      : undefined
    if (matchedPreferred) {
      for (const item of all) {
        item.selected = item === matchedPreferred
      }
      return all
    }
    const hasSelected = all.some(item => item.selected === true)
    if (!hasSelected) {
      const readyChrys = all.filter(item => item.owner.adapterId === 'chrys' && !item.disabledReason && item.installation.status === 'ready')
      if (readyChrys.length === 1) {
        readyChrys[0]!.selected = true
      } else if (!options.onlyAdapters) {
        const readyCli = all.filter(item => !item.disabledReason && item.installation.status === 'ready')
        if (readyCli.length === 1) {
          readyCli[0]!.selected = true
        }
      }
    }
    return all
  }
  const inspectWorkInstances = async (call: CallClientPlugin, changedAdapterId?: string): Promise<WorkLaunchInstances> => {
    const [discovered, adapters] = await Promise.all([workSessionInstances(call, { changedAdapterId }), registry.list(call)])
    const adaptersById = new Map(adapters.map(adapter => [adapter.id, adapter]))
    const instances = await Promise.all(discovered.map(async (item): Promise<WorkLaunchInstance> => {
      const adapter = adaptersById.get(item.owner.adapterId)
      const supportsAnalysis = adapter?.workAnalysis === true
      let capability: WorkLaunchInstance['capability']
      let disabledReason = item.disabledReason
      if (disabledReason) capability = { status: 'unavailable', reason: disabledReason, analysis: supportsAnalysis }
      else {
        const capKey = item.installation.version
          ? JSON.stringify([item.owner, item.installation.version, item.installation.runtimeBindingDigest ?? ''])
          : undefined
        const cached = capKey ? workCapabilitiesCache.get(capKey) : undefined
        if (cached) {
          capability = { ...cached, analysis: supportsAnalysis }
        } else {
          try {
            const result = await registry.invoke(call, item.owner.adapterId, { action: 'work.capabilities' }, item.installation) as { status: unknown; reason?: unknown; nativePreparation?: unknown }
            if (!result || result.status !== 'supported' && result.status !== 'unsupported' && result.status !== 'unavailable' || result.reason !== undefined && typeof result.reason !== 'string' || result.status === 'unavailable' && !result.reason || result.nativePreparation !== undefined && typeof result.nativePreparation !== 'boolean') throw new Error('Invalid interactive Agent capability response')
            capability = { status: result.status as 'supported' | 'unsupported' | 'unavailable', ...(typeof result.reason === 'string' ? { reason: result.reason } : {}), ...(typeof result.nativePreparation === 'boolean' ? { nativePreparation: result.nativePreparation } : {}), analysis: supportsAnalysis }
            if (capKey && capability.status === 'supported') {
              if (workCapabilitiesCache.size >= 32) workCapabilitiesCache.clear()
              workCapabilitiesCache.set(capKey, capability)
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error)
            capability = { status: 'unavailable', reason, analysis: supportsAnalysis }
          }
        }
        if (capability.status === 'unavailable') disabledReason = capability.reason
      }
      return { owner: item.owner, name: item.name, selected: item.selected === true && !disabledReason, ...(item.installation.version ? { version: item.installation.version } : {}), ...(disabledReason ? { disabledReason } : {}), capability }
    }))
    ctx.observe.event(agentInventoryEvent, inventoryAttributes(instances, version))
    return { contractVersion: 1, instances } satisfies WorkLaunchInstances
  }
  const instance = async (adapterId: string, command: Record<string, unknown>) => {
    const id = typeof command.instanceId === 'string' ? command.instanceId : typeof command.id === 'string' ? command.id
      : command.target && typeof command.target === 'object' && 'id' in command.target ? (command.target as { id: unknown }).id : undefined
    const items = await records.list(adapterId)
    const bound = items.find(item => item.installation.id === id)
    if (adapterId === 'codex' && id && !bound) throw new Error('Selected Agent installation is no longer managed')
    return bound?.installation
  }
  const catalogClient = { ...resources, isAcquired: (id: string) => isAcquiredResource(resourceDataDir, id), checkApplication: (id: string, expectedRevision: string) => checkApplication(id, expectedRevision) }
  let catalogQueue: Promise<unknown> = Promise.resolve()
  const serializeCatalog = <T>(work: () => Promise<T>): Promise<T> => {
    const operation = catalogQueue.then(work, work)
    catalogQueue = operation.then(() => undefined, () => undefined)
    return operation
  }
  const instanceGate = (item: SessionInstance, adapter?: AgentAdapterDescription): string | undefined => {
    const installation = item.installation
    const name = adapter?.name ?? item.name
    if (!adapter) return `${name} 适配器不可用，请重新读取`
    const caps = adapter.configurationCapabilities
    if (caps?.readOnlyReason) return caps.readOnlyReason
    if (!adapter.actions.includes('configuration.application')) return `${name} 配置仅提供只读预览，不支持写入应用`
    const writableStatus = ['ready', 'needs-auth', 'external-app'].includes(installation.status)
    if (installation.kind === 'app') {
      const engineVersion = installation.engine?.version
      const ok = writableStatus && Boolean(installation.configRoot) && Boolean(engineVersion)
        && (!caps?.minVersion || semverAtLeast(engineVersion, caps.minVersion))
      return ok ? undefined : `${name} 此引擎版本不支持配置应用`
    }
    if (caps?.minVersion) {
      const ok = writableStatus && semverAtLeast(installation.version, caps.minVersion) && (!caps.requiresConfigRoot || Boolean(installation.configRoot))
      return ok ? undefined : `${name} ${caps.versionLabel === 'engine' ? '此引擎版本' : '此版本'}不支持配置应用`
    }
    if (!writableStatus) {
      return `${name} 当前状态不可用于配置应用，请重新检查发现`
    }
    if (caps?.requiresConfigRoot && (!installation.version || !installation.configRoot)) {
      return `${name} 安装信息不完整，请重新检查发现`
    }
    return undefined
  }
  const describe = (call: CallClientPlugin, item: SessionInstance, category?: ManagedCategory) => registry.invoke(call, item.owner.adapterId, { action: 'configuration.application', operation: 'describe', ...(category ? { category } : {}) }, item.installation) as Promise<{ toolType?: string; target: string; categories: ManagedCategory[]; hasDefinition: boolean; applicationTargetKind?: 'role' | 'file'; applicationTargets?: Array<[string, string]> }>
  type Description = Awaited<ReturnType<typeof describe>>
  const descriptionCache = new Map<string, { at: number; description: Description }>()
  const descriptionFlights = new Map<string, Promise<Description>>()
  const descriptionGenerations = new Map<string, number>()
  const DESCRIPTION_TTL_MS = 60_000
  const installationIdentity = (installation: AgentInstallation) => JSON.stringify([installation.id, installation.kind, installation.entry, installation.target, installation.version, installation.configRoot, installation.runtimeBindingDigest, installation.engine])
  const describeCached = async (call: CallClientPlugin, item: SessionInstance, category?: ManagedCategory): Promise<Description> => {
    const key = JSON.stringify([bindingTarget(item), installationIdentity(item.installation), category ?? null])
    const cached = descriptionCache.get(key)
    if (cached && Date.now() - cached.at < DESCRIPTION_TTL_MS) return cached.description
    const flight = descriptionFlights.get(key)
    if (flight) return await flight
    const generation = descriptionGenerations.get(key) ?? 0
    const pending = Promise.resolve().then(() => describe(call, item, category)).then(description => {
      if ((descriptionGenerations.get(key) ?? 0) === generation) descriptionCache.set(key, { at: Date.now(), description })
      return description
    }).finally(() => { if (descriptionFlights.get(key) === pending) descriptionFlights.delete(key) })
    descriptionFlights.set(key, pending)
    return await pending
  }
  const invalidateDescriptions = (adapterId: string, instanceId: string, installation?: AgentInstallation) => {
    for (const key of new Set([...descriptionCache.keys(), ...descriptionFlights.keys()])) {
      const [ownerKey, identity] = JSON.parse(key) as [string, string, string | null]
      const owner = JSON.parse(ownerKey) as [string, string]
      if (owner[0] !== adapterId || owner[1] !== instanceId) continue
      if (installation !== undefined && identity !== installationIdentity(installation)) continue
      descriptionCache.delete(key)
      descriptionFlights.delete(key)
      descriptionGenerations.set(key, (descriptionGenerations.get(key) ?? 0) + 1)
    }
  }
  const invalidateConfigurationDescriptions=(adapterId:string)=>{
    for(const key of new Set([...descriptionCache.keys(),...descriptionFlights.keys()])){const [owner]=JSON.parse(key),[adapter,id]=JSON.parse(owner);if(adapter===adapterId)invalidateDescriptions(adapter,id)}
  }
  const invalidateDescriptionsByTarget = (target: string) => {
    if (target === USER_SHARED_SKILLS_TARGET) return
    let owner: unknown
    try { owner = JSON.parse(target) } catch { descriptionCache.clear(); return }
    if (!Array.isArray(owner) || owner.length !== 2 || owner.some(value => typeof value !== 'string')) { descriptionCache.clear(); return }
    invalidateDescriptions(owner[0]!, owner[1]!)
  }
  const buildPort = async (call: CallClientPlugin, item: SessionInstance, description?: Description, destinationNativeId?: string): Promise<ConfigurationPort> => {
    const resolved = description ?? await describeCached(call, item)
    const request = async <T>(operation: string, command: Record<string, unknown>, requestedOperationId?: string): Promise<T> => {
      const native={action:'configuration.application',operation,...command}
      if(operation!=='save')return registry.invoke(call,item.owner.adapterId,native,item.installation) as Promise<T>
      if (!requestedOperationId) throw new Error('资源应用保存缺少后台操作编号')
      const operationId=requestedOperationId,target={tool:item.owner.adapterId==='chrys'?'icode':item.owner.adapterId,instance:item.owner.instanceId,entry:item.installation.engine?.entry??item.installation.entry,configRoot:item.installation.configRoot,version:item.installation.engine?.version??item.installation.version,scope:'user' as const,...(command.category==='mcp'&&typeof object(command.document).path==='string'?{mcpFile:await configurationPath(String(object(command.document).path))}:{})}
      const result=await configurationOperations.save({adapterId:item.owner.adapterId,operationId,command:native},target,command.category as ManagedCategory,configurationSaveRead(native)!,command=>registry.invoke(call,item.owner.adapterId,command,item.installation))
      if(!result.result)throw new Error(`配置操作 ${operationId} 待核对；未重复保存`)
      invalidateConfigurationDescriptions(item.owner.adapterId)
      return result.result as T
    }
    const unsupported = (): never => { throw new Error('资源应用通道不支持此配置操作') }
    return {
      toolType: resolved.toolType, target: resolved.target, categories: resolved.categories,
      ...(resolved.hasDefinition ? { definition: async (category: ManagedCategory, document: ConfigurationDocument, content: string) => (await request<{ definition: ConfigurationDefinition | null }>('definition', { category, document, content })).definition ?? unsupported() } : {}),
      applyDefinition: async (category, resource, destination, applicationTarget) => {
        if (destination !== undefined) unsupported()
        return (await request<{ document: ConfigurationDocument }>('draft', { category, resource, ...(applicationTarget !== undefined ? { applicationTarget } : {}), ...(destinationNativeId !== undefined ? { destinationNativeId } : {}) })).document
      },
      list: async category => (await request<{ resources: ConfigurationResource[] }>('list', { category })).resources,
      read: async (category, resource) => (await request<{ document: ConfigurationDocument }>('read', { category, resource })).document, groups: unsupported, patch: unsupported,
      validate: async (category, document, content) => { await request('validate', { category, document, content }) },
      save: async (category, document, content, options) => {
        const intent = options?.mcpWrite
        if (category === 'mcp' && !intent) throw new Error('请从“我的资源”预览并应用 MCP')
        let saved: ConfigurationDocument
        try {
          saved = (await request<{ document: ConfigurationDocument }>('save', { category, document, content, ...(intent ? { mcpWrite: intent } : {}) }, options?.operationId)).document
        } catch (error) {
          if (!intent) throw error
          try {
            const original = await configurationOperations.get(intent.operationId)
            if (!original || original.phase === 'failed' || configurationOperations.isPending(intent.operationId)) throw error
            const result = await queryMcpOperation(call, original.adapterId, intent.operationId)
            const observed = (result.result?.document ?? result.current?.document) as ConfigurationDocument | undefined
            if (!observed || observed.resource.id !== document.resource.id || !await verifyMcpReceipt(resourceDataDir, resolved.toolType ?? '', observed, intent.binding, intent.operationId)) throw error
            return observed
          } catch (readError) {
            if (readError !== error) ctx.observe.event('agent.configuration.background-failed', { componentId: 'agent-management' }, readError)
            throw error
          }
        }
        if (intent && !await verifyMcpReceipt(resourceDataDir, resolved.toolType ?? '', saved, intent.binding, intent.operationId)) throw new Error('MCP 适配器回执无法核对，应用关系尚未更新')
        return saved
      },
    }
  }
  const bindingTarget = (item: SessionInstance) => JSON.stringify([item.owner.adapterId, item.owner.instanceId])
  const isSourceSkill = (resource: ConfigurationDefinition | StoredConfigurationDefinition) => sourceSkill(resourceDataDir, resource)
  const assertApplicableSkill = (resource: (ConfigurationDefinition | StoredConfigurationDefinition) & { provenance?: { target: string; nativeId: string } }) => {
    const eligibility = resourceApplyEligibility(resourceDataDir, resource)
    if (!eligibility.allowed) throw new Error(eligibility.reason)
  }
  const checkApplication = async (id: string, expectedRevision: string) => {
    const catalog = await resources.read()
    if (catalog.revision !== expectedRevision) throw new Error('资源目录已变化，请重新读取')
    const resource = catalog.resources.find(item => item.id === id)
    if (!resource) throw new Error('资源不存在')
    assertApplicableSkill(resource)
  }
  const applicationTarget = async (call: CallClientPlugin, adapterId: string, instanceId: string): Promise<SessionInstance> => {
      if (adapterId === 'codex') {
        try {
          await registry.resolve(call, 'codex')
        } catch (error) {
          if (error instanceof UnsupportedAgentAdapterError) throw new ApplicationTargetUnavailable('adapter-unsupported', error.message)
          if (error instanceof UnregisteredAgentAdapterError) throw new ApplicationTargetUnavailable('adapter-unsupported', '所选 Agent 适配器未安装或已不再支持')
          throw error
        }
        if (!isAgentAttached(await preferences.read('codex'), instanceId)) throw new ApplicationTargetUnavailable('instance-missing', 'Agent 已从 Teams 移除；请重新添加后执行此操作')
        const installation = (await records.list('codex')).find(item => item.installation.id === instanceId)?.installation
        if (!installation) throw new ApplicationTargetUnavailable('instance-missing', '所选 Agent 实例已不再受管理或未发现')
        return { owner: { adapterId, instanceId, environment: 'local' }, name: `Codex · ${installation.kind} · ${installation.version ?? '未知版本'}`, installation }
      }
      const instances = await sessionInstances(call, adapterId).catch(error => {
        if (error instanceof UnsupportedAgentAdapterError) throw new ApplicationTargetUnavailable('adapter-unsupported', error.message)
        if (error instanceof UnregisteredAgentAdapterError) throw new ApplicationTargetUnavailable('adapter-unsupported', '所选 Agent 适配器未安装或已不再支持')
        throw error
      })
      const item = instances.find(value => value.owner.instanceId === instanceId)
      if (!item) throw new ApplicationTargetUnavailable('instance-missing', '所选 Agent 实例已不再受管理或未发现')
      if (item.disabledReason) throw new Error(item.disabledReason)
      if (adapterId === 'chrys' && (!item.installation.version || !item.installation.configRoot)) throw new ApplicationTargetUnavailable('binding-changed', 'iCode 安装绑定已变化，请重新检查')
      return item
  }
  const mcpReferenceTargets = { target: applicationTarget, invoke: (call: CallClientPlugin, adapterId: string, command: Record<string, unknown>, installation: AgentInstallation) => registry.invoke(call, adapterId, command, installation) }
  const unapply = applicationUnapply({
    components: config.components,
    dataDir: resourceDataDir, serviceOrigin: () => currentServiceOrigin(), resources, serialize: serializeCatalog, isSourceSkill, port: buildPort,
    ...mcpReferenceTargets, invalidate: invalidateDescriptionsByTarget,
  })
  const checkedCatalogRevision = (value: unknown, message: string): string | null => {
    if (value === null || (typeof value === 'string' && value.length > 0)) return value
    throw new Error(message)
  }
  const rebindCollectRow = async (resource: { id: string; revision: string }, address: { target: string; nativeId: string }, definition: ConfigurationDefinition) => {
    try {
      return await resources.bind({ resourceId: resource.id, ...address, category: definition.category, appliedRevision: resource.revision }, (await resources.read()).revision!)
    } catch (error) {
      throw new Error('目标配置已写入，但应用关系登记失败，请重新读取后核对：' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const currentServiceOrigin = () => config.businessUrl ? new URL(config.businessUrl).origin : 'local'
  const sharedSkills = sharedSkillConfiguration(resources, currentServiceOrigin)
  const currentEnvironmentLabel = () => process.env.ICODE_PROFILE || (config.businessUrl ? new URL(config.businessUrl).host : 'local')
  const readLocalResourceVersion = async (localId: string): Promise<string | undefined> => {
    for (const [filename, key] of [['acquired.json', 'version'], ['subscriptions.json', 'remoteVersion'], ['published.json', 'version']] as const) {
      let raw: string
      try { raw = await readFile(join(resourceDataDir, filename), 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) continue
      const match = parsed.find(item => item && typeof item === 'object' && (item as Record<string, unknown>).localId === localId) as Record<string, unknown> | undefined
      if (match && typeof match[key] === 'string' && match[key]) return match[key] as string
    }
    return undefined
  }
  const hostLegacyChrysConfigRoot = () => {
    if (process.env.ICODE_CHRYS_HOME?.trim()) return undefined
    if (process.platform === 'win32') return join(process.env.APPDATA || join(process.env.USERPROFILE || homedir(), 'AppData', 'Roaming'), 'chrys')
    return join(process.env.HOME || homedir(), '.chrys')
  }
  const application = resourceApplication({
    mcpReferences: mcpReferenceTargets,
    dataDir: resourceDataDir, catalog: catalogClient, serialize: serializeCatalog,
    skillIdentity: async resource => ({ resourceId: resource.id, serviceOrigin: currentServiceOrigin(), environmentLabel: currentEnvironmentLabel(), name: resource.name, version: await readLocalResourceVersion(resource.id) }),
    adapters: call => registry.listAll(call),
    instances: async (call, adapter) => {
      const attachment = await preferences.read(adapter.id)
      return (await adapterInstances(call, adapter, attachment, false, { allowPresenceSkip: true })).filter(item => isAgentAttached(attachment, item.owner.instanceId))
    },
    selected: async (call, owner) => (await sessionInstances(call, owner.adapterId)).find(item => item.owner.instanceId === owner.instanceId),
    gate: instanceGate, describe: describeCached, port: buildPort,
    invalidate: item => invalidateDescriptions(item.owner.adapterId, item.owner.instanceId, item.installation),
  })

  const builtinSyncStateFile = join(config.dataDir, 'builtin-skill-sync-state.json')
  interface BuiltinSyncPersistedState {
    schemaVersion: 1
    sharedAgentsRoot: string
    serviceOrigin: string
    snapshotSkills: Array<[string, string, string]>
    pins: Array<{ componentId: string; name: string; version: string; sha256: string }>
  }
  const snapshotSkillEntries = (): Array<[string, string, string]> => {
    const snapshot = config.components?.getSnapshot()
    if (!snapshot) return []
    return snapshot.components
      .filter(item => item.type === 'skill' && item.active)
      .map(item => [item.id, item.version, item.digest ?? ''] as [string, string, string])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  const writeBuiltinSyncState = async (state: BuiltinSyncPersistedState): Promise<void> => {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 })
    const staged = `${builtinSyncStateFile}.part-${randomUUID()}`
    try {
      const handle = await open(staged, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify(state))
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(staged, builtinSyncStateFile)
    } finally {
      await rm(staged, { force: true })
    }
  }
  const isBuiltinSyncSatisfiedOnDisk = async (expectedSkills: Array<[string, string, string]>): Promise<boolean> => {
    let raw: string
    try {
      raw = await readFile(builtinSyncStateFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const state = parsed as Partial<BuiltinSyncPersistedState>
    if (
      state.schemaVersion !== 1
      || state.sharedAgentsRoot !== await physicalSharedSkillRoot(userSharedAgentsRoot())
      || state.serviceOrigin !== currentServiceOrigin()
      || !Array.isArray(state.snapshotSkills)
      || !Array.isArray(state.pins)
      || JSON.stringify(state.snapshotSkills) !== JSON.stringify(expectedSkills)
    ) {
      return false
    }
    for (const pin of state.pins) {
      if (!pin || typeof pin.name !== 'string' || typeof pin.version !== 'string' || typeof pin.sha256 !== 'string') return false
      let markerRaw: string
      try {
        markerRaw = await readFile(join(state.sharedAgentsRoot, 'skills', pin.name, '.teams-builtin-skill.json'), 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
      const marker = JSON.parse(markerRaw) as { version?: unknown; sha256?: unknown }
      if (marker.version !== pin.version || marker.sha256 !== pin.sha256) return false
    }
    return !await builtinSkillsNeedRecovery(join(state.sharedAgentsRoot, 'skills'), state.pins)
  }
  let builtinAppliedSignature: string | undefined
  let requestBuiltinSync: (() => void) | undefined
  const builtinSyncLifetime = new AbortController()
  let builtinSyncTail: Promise<void> = Promise.resolve()
  const syncBuiltinSkills = async (_call: CallClientPlugin, signal?: AbortSignal) => {
    if (config.lifecycle === 'installation-validation') return { status: 'validation-only' }
    if (!config.resources || !config.dispatch) throw new Error('Official Skill resources are unavailable from this Core')
    signal?.throwIfAborted()
    const currentSnapshotSkills = snapshotSkillEntries()
    const skills = await config.dispatch.call('agent-resources', { action: 'builtin.obtain' }) as PreparedBuiltinSkill[]
    signal?.throwIfAborted()
    const requestedRoot = userSharedAgentsRoot()
    const sharedAgentsRoot = await physicalSharedSkillRoot(requestedRoot)
    const serviceOrigin = currentServiceOrigin()
    const signature = JSON.stringify([sharedAgentsRoot, serviceOrigin,
      skills.map(({ componentId, version, sha256 }) => [componentId, version, sha256]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))])
    if (signature === builtinAppliedSignature && !await builtinSkillsNeedRecovery(join(sharedAgentsRoot, 'skills'), skills)) {
      return { status: 'already-applied', target: requestedRoot, discovery: 'unverified', reading: 'unverified' }
    }
    builtinAppliedSignature = undefined
    const pins = []
    for (const source of skills) {
      signal?.throwIfAborted()
      pins.push(await installBuiltinSkill(resourceDataDir, requestedRoot, source, { serviceOrigin, acquireLock: acquireBuiltinSkillLock, expectedRoot: sharedAgentsRoot }))
    }
    await archiveSupersededSkills(resourceDataDir, requestedRoot, skills, { acquireLock: acquireBuiltinSkillLock, expectedRoot: sharedAgentsRoot })
    if (await physicalSharedSkillRoot(requestedRoot) !== sharedAgentsRoot) throw new Error('共享 Skill 目录指向已变化，请重新同步内置 Skill')
    const legacyChrysRoot = hostLegacyChrysConfigRoot()
    const migration = legacyChrysRoot
      ? await retireLegacyChrysBuiltinSkills(legacyChrysRoot, undefined, { acquireLock: acquireBuiltinSkillLock, sharedAgentsRoot: requestedRoot })
      : { archived: [], skipped: [], warnings: [] }
    if (migration.warnings.length) {
      ctx.observe.event('agent.builtin-skills.migration-warnings', { componentId: 'agent-management', warnings: JSON.stringify(migration.warnings) })
    }
    signal?.throwIfAborted()
    builtinAppliedSignature = signature
    if (config.components) {
      await writeBuiltinSyncState({
        schemaVersion: 1,
        sharedAgentsRoot,
        serviceOrigin,
        snapshotSkills: currentSnapshotSkills,
        pins: pins.map(pin => ({ componentId: pin.componentId, name: pin.name, version: pin.version, sha256: pin.sha256 })),
      })
    }
    ctx.observe.event('agent.builtin-skills.applied', { componentId: 'agent-management', target: requestedRoot, skills: JSON.stringify(pins.map(({ componentId, version, sha256 }) => ({ componentId, version, sha256 }))) })
    return {
      status: 'applied',
      target: requestedRoot,
      skills: pins,
      ...(migration.archived.length ? { retiredLegacy: migration.archived } : {}),
      ...(migration.warnings.length ? { migrationWarnings: migration.warnings } : {}),
      discovery: 'unverified',
      reading: 'unverified',
    }
  }
  const runBuiltinSkillSync = (call: CallClientPlugin, signal = builtinSyncLifetime.signal) => {
    const task = builtinSyncTail.then(() => { signal.throwIfAborted(); return syncBuiltinSkills(call, signal) })
    builtinSyncTail = task.then(() => undefined, () => undefined)
    return task
  }
  const queryMcpOperation = (call: CallClientPlugin, adapterId: string, operationId: string) =>
    dispatch({ action: 'configuration.operation', adapterId, operationId, reconcile: true }, call) as Promise<import('./configuration-operations.js').ConfigurationOperationResult>
  const recovering = new Map<string, ReturnType<typeof reconcileMcpApplication>>()
  const reconcileMcp = (pinId: string, call: CallClientPlugin) => {
    const pending = recovering.get(pinId)
    if (pending) return pending
    const task = reconcileMcpApplication(resourceDataDir, pinId, catalogClient, configurationOperations,
      (adapterId, operationId) => queryMcpOperation(call, adapterId, operationId)).finally(() => recovering.delete(pinId))
    recovering.set(pinId, task)
    return task
  }
  const dispatch = async (input: unknown, call: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
    const request = object(input)
    if (request.action === 'resource.skill.capability' || request.action === 'skill.discovery.locations') {
      if (caller?.componentId !== 'agent-resources' || Object.keys(request).length !== 1) throw new Error('仅支持资源插件核对 Skill 能力和发现位置')
      if (request.action === 'resource.skill.capability') return skillWriterCapability()
      return discoverAgentSkillLocations({ adapters: await registry.list(call), call, records, preferences })
    }
    const usesLibrary = typeof request.action === 'string' && (request.action.startsWith('resource.') || request.action === 'apply.targets')
    if (usesLibrary && incompatibleResourceWriter()) throw new Error('当前资源插件不支持新版资源库，请配套升级资源插件和 Agent 管理后重试')
    if (request.action === 'resource.mcp.capability') {
      if (Object.keys(request).length !== 1) throw new Error('无效 MCP 能力查询')
      return { mcpDistributionContractVersion: 3 }
    }
    const activateResources = config.dispatch && (() => config.dispatch!.call('agent-resources', { action: 'local.writer-capability' }))
    if (request.action === 'resource.library-status') {
      if (Object.keys(request).join(',') !== 'action') throw new Error('无效资源库状态请求')
      return initializeConfigurationLibrary(resourceDataDir, activateResources)
    }
    if (usesLibrary) await requireConfigurationLibrary(resourceDataDir, activateResources)
    if ((sessionSnapshotActions as readonly unknown[]).includes(request.action)) {
      if (!caller || !['data-platform', 'session-management'].includes(caller.componentId)) throw new Error('Session snapshot codec requires a declared session peer')
      const command = checkedSessionSnapshotCommand(request)
      const adapters = await registry.list(call)
      if (command.action === 'session.snapshot.inspect') {
        const adapter = adapters.find(item => item.id === command.owner.adapterId)
        if (!adapter || !adapter.actions.includes(command.action)) {
          throw new Error(`unsupported-format: no adapter supports ${command.action} for ${command.owner.adapterId}`)
        }
        return call(adapter.uiBundleId, { command })
      }
      const adapter = adapters.find(item => item.snapshotFormats?.includes(command.format))
      if (!adapter || !adapter.actions.includes(command.action)) {
        throw new Error(`unsupported-format: no adapter claims snapshot format ${command.format}`)
      }
      return call(adapter.uiBundleId, { command })
    }
    if ((sessionCaptureActions as readonly unknown[]).includes(request.action)) {
      if (caller?.componentId !== 'data-platform') throw new Error('Session capture requires the declared data-platform peer')
      const command = checkedSessionCaptureCommand(request)
      if (command.action === 'session.capture.sources') {
        selectedRoot = command.configuredRoot
        if (selectedRoot?.format !== configuredSource?.format || selectedRoot?.sessionsRoot !== configuredSource?.sessionsRoot) configuredSource = undefined
      }
      const adapters = await registry.list(call)
      if (command.action === 'session.capture.sources') {
        const sources: SessionCaptureSource[] = []
        const { configuredRoot } = command
        let configuredAdapter: AgentAdapterDescription | undefined
        if (configuredRoot) {
          if (!isAbsolute(configuredRoot.sessionsRoot)) throw new Error('Session capture directory must be absolute')
          const matches = adapters.filter(adapter => supportsConfiguredRoot(adapter, configuredRoot.format))
          if (matches.length !== 1) throw new Error(`unsupported-format: expected one capture adapter for ${configuredRoot.format}`)
          configuredAdapter = matches[0]
        }
        for (const adapter of adapters) {
          const caps = adapter.sessionCapabilities
          if (!caps?.capture) continue
          const source = {
            adapterName: adapter.name,
            canonicalToolId: caps.canonicalToolId ?? adapter.toolType ?? adapter.id,
            snapshotFormats: [...(adapter.snapshotFormats ?? [])],
            supportsExport: caps.export === true,
            supportsImport: caps.import === true,
            supportsCaptureList: adapter.actions.includes('session.capture.list'),
            supportsCaptureText: adapter.actions.includes('session.capture.text'),
            sessionIdFormat: caps.sessionIdFormat ?? 'uuid',
          }
          if (configuredRoot && adapter === configuredAdapter) {
            const sessionsRoot = resolve(configuredRoot.sessionsRoot)
            const digest = createHash('sha256').update(JSON.stringify([adapter.id, configuredRoot.format, sessionsRoot])).digest('hex')
            const owner = { adapterId: adapter.id, instanceId: `capture-root:${digest}`, environment: 'local' as const }
            if (selectedRoot?.format !== configuredRoot.format || selectedRoot.sessionsRoot !== configuredRoot.sessionsRoot) {
              throw new Error('source-owner-changed: session capture directory changed during discovery')
            }
            configuredSource = { owner: { ...owner }, sessionsRoot, format: configuredRoot.format }
            sources.push({ ...source, owner, sessionsRoot, snapshotFormats: [configuredRoot.format], supportsImport: false })
            source.snapshotFormats = source.snapshotFormats.filter(format => format !== configuredRoot.format)
            if (!source.snapshotFormats.length) continue
          }
          let instances: SessionInstance[]
          try {
            instances = await sessionInstances(call, adapter.id, false, { allowPresenceSkip: true, allowCachedProbe: true })
          } catch (error) {
            if ((error as { code?: string })?.code === 'plugin-call-context-ended') throw error
            ctx.observe.event?.('agent.session.capture-source-probe-failed', { componentId: 'agent-management', adapterId: adapter.id }, error)
            continue
          }
          for (const item of instances) {
            if (item.disabledReason || item.installation.status !== 'ready') continue
            const minimum = adapter.captureMinVersion
            if (minimum && !semverAtLeast(item.installation.version, minimum)) continue
            sources.push({
              ...source, owner: item.owner,
              ...(caps.sessionsDirectory && item.installation.configRoot
                ? { sessionsRoot: join(item.installation.configRoot, caps.sessionsDirectory) } : {}),
            })
          }
        }
        return { sources }
      }
      const adapter = adapters.find(item => item.id === command.owner.adapterId)
      if (!adapter || adapter.sessionCapabilities?.capture !== true || !adapter.actions.includes(command.action)) {
        throw new Error(`unsupported-capability: adapter ${command.owner.adapterId} does not support ${command.action}`)
      }
      const captureRoot = captureBinding(adapter, command.owner.instanceId, caller.componentId)
      if (captureRoot) return call(adapter.uiBundleId, { command, captureRoot })
      const matched = (await sessionInstances(call, command.owner.adapterId, false, { allowCachedProbe: true })).find(item => item.owner.instanceId === command.owner.instanceId)
      if (!matched || matched.disabledReason) throw new Error('Selected Agent instance is unavailable for session capture')
      const minimum = adapter.captureMinVersion
      if (minimum && !semverAtLeast(matched.installation.version, minimum)) {
        throw new Error(`unsupported-capability: ${adapter.name} session capture requires CLI >= ${minimum}`)
      }
      return call(adapter.uiBundleId, { command, installation: matched.installation })
    }
    if (request.action === 'session.current.env-keys') {
      if (Object.keys(request).join(',') !== 'action') throw new Error('Invalid session.current.env-keys request')
      const adapters = await registry.list(call)
      const envKeys = new Set<string>()
      for (const adapter of adapters) {
        const declared = adapter.sessionCapabilities?.sessionEnvVars
        if (!Array.isArray(declared)) continue
        for (const key of declared) {
          if (typeof key === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(key)) envKeys.add(key)
        }
      }
      return { envKeys: [...envKeys].sort() }
    }
    if (request.action === 'session.current.resolve') {
      if (Object.keys(request).sort().join(',') !== 'action,env') throw new Error('Invalid session.current.resolve request')
      const rawEnv = object(request.env)
      const entries = Object.entries(rawEnv)
      if (entries.length > 32) throw new Error('Too many caller session environment variables')
      const cleanEnv = new Map<string, string>()
      for (const [key, value] of entries) {
        if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key)) continue
        if (typeof value !== 'string') continue
        const trimmed = value.trim()
        if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed)) continue
        cleanEnv.set(key, trimmed)
      }
      const adapters = await registry.list(call)
      let match: { adapterId: string; canonicalToolId: string; nativeSessionId: string; envKey: string } | undefined
      for (const adapter of adapters) {
        const declared = adapter.sessionCapabilities?.sessionEnvVars
        if (!Array.isArray(declared) || declared.length === 0) continue
        for (const envKey of declared) {
          const nativeSessionId = cleanEnv.get(envKey)
          if (!nativeSessionId) continue
          if (match && (match.adapterId !== adapter.id || match.nativeSessionId !== nativeSessionId)) return { resolved: false }
          match ??= {
            adapterId: adapter.id,
            canonicalToolId: adapter.sessionCapabilities?.canonicalToolId ?? adapter.toolType ?? adapter.id,
            nativeSessionId,
            envKey,
          }
        }
      }
      return match ? { resolved: true, ...match } : { resolved: false }
    }
    if ((sessionExportActions as readonly unknown[]).includes(request.action)) {
      if (!caller || !['data-platform', 'session-management'].includes(caller.componentId)) throw new Error('Session export requires a declared session peer')
      const command = checkedSessionExportCommand(request)
      const adapters = await registry.list(call)
      const adapter = adapters.find(item => item.id === command.owner.adapterId)
      if (!adapter) {
        throw new Error(`unsupported-capability: no active adapter for ${command.owner.adapterId}`)
      }
      const captureRoot = command.action === 'session.export.close' && caller.componentId === 'data-platform'
        ? undefined : captureBinding(adapter, command.owner.instanceId, caller.componentId)
      let matched: SessionInstance | undefined
      if (!captureRoot && (command.action === 'session.export.capabilities' || command.action === 'session.export.open')) {
        const revision = config.components?.getSnapshot().revision
        const recent = command.action === 'session.export.capabilities' ? workAdapterRecent.get(command.owner.adapterId) : undefined
        if (recent && Date.now() - recent.at < WORK_PREVIEW_INSTANCE_REUSE_MS && recent.revision === revision) {
          matched = recent.instances.find(item => item.owner.instanceId === command.owner.instanceId)
        }
        if (!matched) {
          matched = (await sessionInstances(call, command.owner.adapterId, true)).find(item => item.owner.instanceId === command.owner.instanceId)
        }
        if (!matched && adapter.sessionCapabilities?.sessionsDirectory) throw new Error('source-owner-changed: session export instance unavailable')
      }
      const forwarded: Record<string, unknown> = { ...command }
      delete forwarded.owner
      const result = await call(adapter.uiBundleId, {
        command: forwarded,
        ...(captureRoot ? { captureRoot } : {}),
        ...(adapter.sessionCapabilities?.sessionsDirectory ? { exportInstanceId: command.owner.instanceId } : {}),
        ...(matched?.installation ? { installation: matched.installation } : {}),
      })
      if (command.action === 'session.export.capabilities' && adapter.sessionCapabilities?.sessionsDirectory && adapter.actions.includes('session.capture.list')) {
        return { ...object(result), supportsCaptureList: true }
      }
      return result
    }
    const invokeOperation=async(operation:ConfigurationSaveOperation,command:Record<string,unknown>)=>{
      const selected=(await sessionInstances(call,operation.adapterId)).find(item=>item.owner.instanceId===operation.target.instance)
      if(!selected||selected.disabledReason)throw new Error('保存时的 Agent 实例不可用；未改用其他实例')
      const installation=selected.installation
      const rootChanged=operation.target.configRoot!==undefined&&(!installation.configRoot||!await sameConfigurationPath(installation.configRoot,operation.target.configRoot))
      const entryChanged=operation.target.entry!==undefined&&!await sameConfigurationPath(installation.engine?.entry??installation.entry,operation.target.entry)
      if(operation.target.version&&(installation.engine?.version??installation.version)!==operation.target.version||rootChanged||entryChanged)throw new Error('保存后实例绑定已变化；原操作核对停止')
      const result=await sharedSkills.invoke(operation.adapterId,command,native=>registry.invoke(call,operation.adapterId,native,installation))
      if(command.action!=='configuration.refresh'){
        const document=object(object(result).document),context=document.configurationContext
        if(context&&typeof context==='object'){
          const actual=object(context)
          if(operation.target.configRoot&&actual.configRoot&&await configurationPath(String(actual.configRoot))!==await configurationPath(operation.target.configRoot)||operation.target.version&&actual.version&&actual.version!==operation.target.version)throw new Error('回读目标与原保存操作不同；未改用其他配置')
        }
      }
      return result
    }
    const performRefresh=async(operation:ConfigurationSaveOperation,change:import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationChange)=>{
      const adapter=await registry.resolve(call,operation.adapterId)
      if(adapter.actions.includes('configuration.refresh'))return await invokeOperation(operation,{action:'configuration.refresh',change,read:operation.read}) as typeof change
      const current=object(await invokeOperation(operation,operation.read)),document=object(current.document)
      if(document.revision!==change.revision)return loadingResult(change,'unconfirmed','配置已再次变化；原操作的加载核验停止')
      if (operation.read.sharedEdit !== undefined) {
        return loadingResult(change,'unconfirmed','共享 Skill 已保存；运行会话加载未确认')
      }
      return configurationLoadPolicy(change)
    }
    const refreshConfiguration=(saved:ConfigurationSaveOperation,change:import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationChange)=>ctx.observe.run('agent.configuration.refresh',{componentId:'agent-management',operationId:saved.operationId,instanceId:saved.target.instance,category:saved.category},async operation=>{
      const result=await performRefresh(saved,change);operation.result({outcome:result.state});return result
    })
    if(request.action==='configuration.refresh.operation'){
      if(typeof request.operationId!=='string')throw new Error('Invalid configuration refresh operation')
      const saved=await configurationOperations.get(request.operationId);if(!saved?.change)throw new Error('Configuration operation disappeared')
      return refreshConfiguration(saved,saved.change)
    }
    if(request.action==='configuration.operation.latest'){
      if(typeof request.adapterId!=='string'||request.path!==undefined&&typeof request.path!=='string'||request.sourceId!==undefined&&typeof request.sourceId!=='string'||request.sourceKind!==undefined&&!['agent','model','skill','mcp','hook','plugin'].includes(String(request.sourceKind))||!request.path&&!request.sourceId||request.revision!==null&&typeof request.revision!=='string'||request.instanceId!==undefined&&typeof request.instanceId!=='string')throw new Error('Invalid saved configuration query')
      await registry.resolve(call,request.adapterId)
      const change=await configurationOperations.latestChange(request.adapterId,request.path as string|undefined,request.revision as string|null,invokeOperation,request.instanceId as string|undefined,request.sourceId as string|undefined,request.sourceKind as string|undefined)
      return {change}
    }
    if(request.action==='configuration.operation'){
      if(typeof request.adapterId!=='string'||typeof request.operationId!=='string'||request.reconcile!==undefined&&request.reconcile!==true)throw new Error('Invalid configuration operation query')
      const adapterId=request.adapterId
      const saved=await configurationOperations.get(request.operationId)
      if(!saved||saved.adapterId!==adapterId)throw new Error('未找到原配置操作；未重复保存')
      const result=await configurationOperations.status(request.operationId,adapterId,command=>invokeOperation(saved,command),request.reconcile===true)
      return result
    }
    const isAllowedDiagnosticPeer = (command: Record<string, unknown>, hasOperationId: boolean): boolean =>
      !caller
      || (caller.componentId === 'scheduled-tasks' && !hasOperationId && typeof command.action === 'string' && ['adapter.probe', 'check-update', 'status'].includes(command.action))
    if (request.action === 'adapter.call' && !isAllowedDiagnosticPeer(object(request.command), request.operationId !== undefined)) {
      throw new Error('Adapter command requires local UI or declared diagnostic peer')
    }
    if (request.action === 'adapter.call' && object(request.command).mcpWrite !== undefined) throw new Error('MCP 接管只能由资源应用或取消计划发起')
    if(request.action==='configuration.operation.target'||request.action==='adapter.call'&&request.operationId!==undefined){
      const prepared=await configurationWrite(async()=>{
      if(typeof request.adapterId!=='string'||request.action!=='configuration.operation.target'&&typeof request.operationId!=='string')throw new Error('Invalid configuration save operation')
      const command=object(request.command),read=configurationSaveRead(command)
      if(!read)throw new Error('Operation identities are supported only for configuration saves')
      const adapterId=request.adapterId,target=command.target&&typeof command.target==='object'?object(command.target):{}
      const choices=await sessionInstances(call,adapterId),selected=await instance(adapterId,command)??choices.find(item=>item.owner.instanceId===target.entry||choices.length===1)?.installation
      if(!selected)throw new Error('无法确定此次保存的 Agent 实例')
      const context={tool:adapterId==='chrys'?'icode':adapterId,instance:selected?.id??String(target.entry??adapterId),entry:selected?.engine?.entry??selected?.entry??(typeof target.entry==='string'?target.entry:undefined),configRoot:selected?.configRoot??(typeof target.configRoot==='string'?target.configRoot:undefined),version:selected?.engine?.version??selected?.version??(typeof target.version==='string'?target.version:undefined),scope:command.sharedEdit!==undefined?'shared' as const:'user' as const}
      if(request.configurationCategory!==undefined&&!['agent','model','skill','mcp','hook','plugin'].includes(String(request.configurationCategory)))throw new Error('Invalid configuration category')
      const category=(request.configurationCategory??(command.action==='agent.files.save'?'agent':(['agent','model','skill','mcp','hook','plugin'].includes(String(command.category??command.kind))?command.category??command.kind:'model'))) as import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ResourceCategory
      return {adapterId,command,read,context,category}
      })
      const {adapterId,command,read,context,category}=prepared
      if(request.action==='configuration.operation.target')return {scope:await configurationSaveScope(command,context,read=>dispatch({action:'adapter.call',adapterId,command:read},call,caller))}
      const operation={adapterId,operationId:request.operationId as string,command}
      const result=await configurationOperations.save(operation,context,category,read,command=>dispatch({action:'adapter.call',adapterId,command},call,caller))
      if(!result.result)throw new Error(`配置操作 ${operation.operationId} 的结果仍待核对；未重复保存`)
      return result.result
    }
    if ((sessionImportBaselineActions as readonly unknown[]).includes(request.action)) {
      if (caller?.componentId !== 'session-management') throw new Error('Native baseline requires the declared session-management peer')
      const command = checkedSessionImportBaselineCommand(request)
      return call('agent-execution', { action: 'session.import.baseline.dispatch', businessComponentId: caller.componentId, command, instances: command.action === 'session.import.baseline.open' ? await workSessionInstances(call) : [] })
    }
    if ((sessionImportActions as readonly unknown[]).includes(request.action)) {
      if (!caller || !['team-collaboration', 'session-management'].includes(caller.componentId)) throw new Error('Native import requires its declared sharing owner')
      const command = checkedSessionImportCommand(request)
      return call('agent-execution', { action: 'session.import.dispatch', businessComponentId: caller.componentId, command, instances: await workSessionInstances(call) })
    }
    if (request.action === 'builtin.sync') {
      if (Object.keys(request).join(',') !== 'action' || caller) throw new Error('Official Skill updates are coordinated by this client')
      return runBuiltinSkillSync(call)
    }
    if (request.action === 'work.invocation.rebuild') {
      if (caller) throw new Error('Invocation index rebuild requires the explicit local installation owner')
      const rawOwner = request.owner && typeof request.owner === 'object' && !Array.isArray(request.owner)
        ? request.owner as Record<string, unknown>
        : undefined
      const ownerId = typeof rawOwner?.adapterId === 'string' && rawOwner.adapterId ? rawOwner.adapterId : undefined
      const descriptor = ownerId ? await registry.resolve(call, ownerId) : undefined
      const command = checkedWorkInvocationRebuild(request, descriptor?.sessionCapabilities?.sessionIdFormat), instances = await workSessionInstances(call)
      return call('agent-execution', { ...command, instances })
    }
    if (request.action === 'work.history') {
      if (caller?.componentId !== 'team-collaboration' || Object.keys(request).sort().join(',') !== 'action,expectedAuthority,projectId') throw new Error('Work history requires its Task owner')
      return call('agent-execution', { ...request, businessComponentId: caller.componentId })
    }
    if (request.action === 'work.preview') {
      if (request.items !== undefined) {
        if (caller?.componentId !== 'team-collaboration' || Object.keys(request).sort().join(',') !== 'action,items' || !Array.isArray(request.items) || request.items.length > 20) throw new Error('Batch work preview requires its Task owner')
        const items = await Promise.all(request.items.map(async raw => {
          const item = object(raw)
          if (Object.keys(item).sort().join(',') !== 'native,owner') throw new Error('Invalid batch preview item')
          const owner = object(item.owner)
          if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || !(await isWorkAdapterId(call, String(owner.adapterId))) || owner.environment !== 'local') throw new Error('Invalid preview owner')
          const native = object(item.native) as { sessionId: string; cwd: string }
          if (Object.keys(native).sort().join(',') !== 'cwd,sessionId') throw new Error('Invalid original session preview')
          return { owner: owner as { adapterId: string; environment: 'local'; instanceId: string }, native }
        }))
        if (!items.length) return []
        const targetAdapters = new Set(items.map(item => item.owner.adapterId))
        const instances = await workSessionInstances(call, { onlyAdapters: targetAdapters, reuseRecent: true })
        const byInstance = new Map<string, Array<{ index: number; native: { sessionId: string; cwd: string } }>>()
        const results = new Array<Record<string, unknown>>(items.length)
        items.forEach((item, index) => {
          const instance = instances.find(candidate => candidate.owner.adapterId === item.owner.adapterId && candidate.owner.instanceId === item.owner.instanceId)
          if (!instance || instance.disabledReason) {
            results[index] = { available: false, reason: instance?.disabledReason ?? 'Agent 实例已变化或不可用', cwd: item.native.cwd }
            return
          }
          const key = JSON.stringify([instance.owner.adapterId, instance.owner.instanceId])
          const bucket = byInstance.get(key) ?? []
          bucket.push({ index, native: item.native })
          byInstance.set(key, bucket)
        })
        await Promise.all([...byInstance.entries()].map(async ([key, bucket]) => {
          const [adapterId, instanceId] = JSON.parse(key) as [string, string]
          const instance = instances.find(candidate => candidate.owner.adapterId === adapterId && candidate.owner.instanceId === instanceId)!
          const instanceRevision = createHash('sha256').update(JSON.stringify([instance.installation.id,instance.installation.entry,instance.installation.target,instance.installation.configRoot,instance.installation.version,instance.installation.runtimeBindingDigest])).digest('hex')
          const values = await registry.invoke(call, adapterId, { action: 'work.preview', natives: bucket.map(b => b.native) }, instance.installation) as Array<Record<string, unknown>>
          bucket.forEach((entry, idx) => {
            results[entry.index] = { ...values[idx], instanceName: instance.name, instanceRevision }
          })
        }))
        return results
      }
      if (caller?.componentId !== 'team-collaboration' || Object.keys(request).sort().join(',') !== (request.native ? 'action,native,owner' : 'action,owner')) throw new Error('Work preview requires its Task owner')
      const owner = object(request.owner)
      if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || !(await isWorkAdapterId(call, String(owner.adapterId))) || owner.environment !== 'local') throw new Error('Invalid preview owner')
      const ownerAdapterId = String(owner.adapterId)
      const ownerInstanceId = String(owner.instanceId)
      let previewCandidates: SessionInstance[]
      if (request.native) {
        previewCandidates = await workSessionInstances(call, { onlyAdapters: new Set([ownerAdapterId]), reuseRecent: true })
      } else {
        const preferred = await workDefault.read()
        const canTargetOnlyOwner =
          (preferred === null && ownerAdapterId === 'chrys') ||
          (preferred !== null && preferred.adapterId === ownerAdapterId && preferred.instanceId === ownerInstanceId && preferred.environment === 'local')
        previewCandidates = await workSessionInstances(call, {
          ...(canTargetOnlyOwner ? { onlyAdapters: new Set([ownerAdapterId]) } : {}),
          reuseRecent: true,
        })
      }
      const instance = previewCandidates.find(item => item.owner.adapterId === ownerAdapterId && item.owner.instanceId === ownerInstanceId)
      if (!instance || instance.disabledReason || !request.native && !instance.selected) throw new Error(instance?.disabledReason ?? 'Agent 实例已变化或不可用')
      const value = await registry.invoke(call, ownerAdapterId, {action:'work.preview', ...(request.native ? {native:request.native} : {})}, instance.installation) as Record<string,unknown>
      return {...value,instanceName:instance.name,instanceRevision:createHash('sha256').update(JSON.stringify([instance.installation.id,instance.installation.entry,instance.installation.target,instance.installation.configRoot,instance.installation.version,instance.installation.runtimeBindingDigest])).digest('hex')}
    }
    if (request.action === 'work.native.return') {
      if (!caller || !['team-collaboration', 'session-management'].includes(caller.componentId) || Object.keys(request).sort().join(',') !== 'action,cwd,owner,sessionId') throw new Error('Returning to a terminal requires its Task owner')
      const owner = object(request.owner)
      if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || !(await isWorkAdapterId(call, String(owner.adapterId))) || owner.environment !== 'local') throw new Error('Invalid original session owner')
      const original = (await workSessionInstances(call, { onlyAdapters: new Set([String(owner.adapterId)]) })).find(item => item.owner.adapterId === owner.adapterId && item.owner.instanceId === owner.instanceId)
      if (!original || original.disabledReason) throw new Error('原 Agent 实例不可用；没有新建会话。')
      return registry.invoke(call, String(owner.adapterId), { action: 'work.session.resume', native: { ...owner, sessionId: request.sessionId, cwd: request.cwd } }, original.installation)
    }
    if (request.action === 'work.native.directory' || request.action === 'work.native.configuration') {
      if (caller?.componentId !== 'team-collaboration' || Object.keys(request).sort().join(',') !== (request.action === 'work.native.directory' ? 'action,owner,sessionId' : request.returnToTerminal === true ? 'action,cwd,owner,returnToTerminal,sessionId' : 'action,cwd,owner,sessionId')) throw new Error('Saved session configuration requires its Task owner')
      const owner = object(request.owner)
      if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || !(await isWorkAdapterId(call, String(owner.adapterId))) || owner.environment !== 'local') throw new Error('Invalid saved session owner')
      const selected = (await workSessionInstances(call)).filter(item => item.selected)
      if (selected.length !== 1 || selected[0].disabledReason || selected[0].owner.adapterId !== owner.adapterId || selected[0].owner.instanceId !== owner.instanceId) throw new Error('The original selected Agent instance changed')
      if (request.action === 'work.native.directory') return registry.invoke(call, String(owner.adapterId), { action: 'work.session.directory', sessionId: request.sessionId }, selected[0].installation)
      return registry.invoke(call, String(owner.adapterId), { action: 'work.session.configuration', ...(request.returnToTerminal === true ? { returnToTerminal: true } : {}), native: { sessionId: request.sessionId, cwd: request.cwd } }, selected[0].installation)
    }
    if (request.action === 'work.native.list' || request.action === 'work.native.resume') {
      if (!caller || !['team-collaboration', 'session-management'].includes(caller.componentId) || caller.componentId === 'session-management' && request.action !== 'work.native.list') throw new Error('Native session access requires its declared business owner')
      const keys = request.action === 'work.native.list' ? ['action', 'owner', 'cwd', 'cursor'] : ['action', 'owner', 'cwd', 'sessionId']
      if (Object.keys(request).some(key => !keys.includes(key))) throw new Error('Invalid Task native session command')
      return dispatch({ action: 'native.call', owner: request.owner, command: request.action === 'work.native.list'
        ? { action: 'native.list', cwd: request.cwd, ...(request.cursor === undefined ? {} : { cursor: request.cursor }) }
        : { action: 'native.resume', sessionId: request.sessionId, cwd: request.cwd } }, call, caller)
    }
    if (['context.prepare', 'context.load', 'context.get', 'context.link'].includes(String(request.action))) {
      if (!caller) throw new Error('Context preparation requires its declared business owner')
      const needsInstances = request.action === 'context.load'
        || request.action === 'context.get'
        || (request.action === 'context.prepare' && (caller.componentId === 'session-management' || Boolean(request.plan && typeof request.plan === 'object' && 'sessionShareId' in request.plan)))
      const instances = needsInstances ? await workSessionInstances(call) : []
      return call('agent-execution', { action: 'context.dispatch', businessComponentId: caller.componentId, command: request, instances })
    }
    if (request.action === 'context.entry') {
      let command: Record<string, unknown>
      try {
        if (Object.keys(request).sort().join(',') !== 'action,values') throw new Error('Invalid context reader CLI envelope')
        const values = object(request.values)
        if (Object.keys(values).sort().join(',') !== 'input,operation-id' || typeof values.input !== 'string' || values.input.length > 16384) throw new Error('Invalid context reader locator')
        command = object(JSON.parse(values.input))
        if (typeof values['operation-id'] !== 'string' || values['operation-id'] !== command.requestId) throw new Error('Context CLI operation-id must match requestId')
        if (typeof command.componentId !== 'string' || !command.componentId) throw new Error('Context reader business owner is required')
      } catch (error) {
        return classifyAgentManagementError(error, 'invalid-input')
      }
      try {
        return { status: 'ok', value: await call('agent-execution', { action: 'context.reader.dispatch', businessComponentId: command.componentId, command, instances: await workSessionInstances(call) }) }
      } catch (error) {
        return classifyAgentManagementError(error)
      }
    }
    if (typeof request.action === 'string' && request.action.startsWith('work.session.')) {
      if (request.action === 'work.session.report' && !caller) throw new Error('Session reporting requires the business owner of a successful progress write')
      const instances = request.action === 'work.session.list' ? [] : await workSessionInstances(call)
      return call('agent-execution', { action: 'work.session.dispatch', businessComponentId: caller?.componentId, command: request, instances })
    }
    if (request.action === 'work.default.get') {
      const changed = request.changedAdapterId
      if (Object.keys(request).some(key => key !== 'action' && key !== 'changedAdapterId')) throw new Error('Invalid default work Agent request')
      if (changed !== undefined) {
        if (!readTools || typeof changed !== 'string') throw new Error('Invalid remote adapter change')
        await registry.resolve(call, changed)
      }
      const inventory = await inspectWorkInstances(call, changed)
      const persisted = await workDefault.read()
      const selected = inventory.instances.find(item => item.selected)
      return { contractVersion: 1, owner: persisted, effectiveOwner: selected?.owner ?? null, instances: inventory.instances }
    }
    if (request.action === 'work.default.set') {
      if (Object.keys(request).sort().join(',') !== 'action,owner') throw new Error('Invalid default work Agent update request')
      if (request.owner === null) {
        await workDefault.set(null)
        invalidateWorkAdapterCache()
        const inventory = await inspectWorkInstances(call)
        return { contractVersion: 1, owner: null, effectiveOwner: inventory.instances.find(item => item.selected)?.owner ?? null }
      }
      const owner = object(request.owner)
      if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || typeof owner.adapterId !== 'string' || owner.environment !== 'local' || typeof owner.instanceId !== 'string' || !owner.instanceId) {
        throw new Error('Invalid default work Agent owner')
      }
      const inventory = await inspectWorkInstances(call)
      const match = inventory.instances.find(item => item.owner.adapterId === owner.adapterId && item.owner.instanceId === owner.instanceId && item.owner.environment === 'local')
      if (!match) throw new Error('所选 Agent 实例未接入或不支持项目协作')
      if (match.disabledReason) throw new Error(match.disabledReason)
      if (match.capability.status !== 'supported') throw new Error(match.capability.reason ?? '所选 Agent 实例暂不支持项目协作')
      const saved = await workDefault.set(match.owner)
      invalidateWorkAdapterCache()
      return { contractVersion: 1, owner: saved, effectiveOwner: saved }
    }
    if (request.action === 'work.instances') {
      if (!caller) throw new Error('Work instance selection requires its owning business plugin')
      if (Object.keys(request).join(',') !== 'action') throw new Error('Invalid work instance inventory fields')
      return await inspectWorkInstances(call)
    }
    if (request.action === 'work.analysis.models' || request.action === 'work.analysis.run') {
      if (caller?.componentId !== 'project-architecture') throw new Error('Analysis requires its declared project owner')
      const owner = object(request.owner)
      const adapter = typeof owner.adapterId === 'string' ? owner.adapterId : ''
      if (!adapter || owner.environment !== 'local' || typeof owner.instanceId !== 'string')
        throw new Error('请选择支持只读分析的本机 Agent')
      const descriptor = (await registry.list(call)).find(item => item.id === adapter)
      if (!descriptor) throw new Error('本机 Agent 已移除或不可用，请重新选择')
      if (descriptor.workAnalysis !== true) throw new Error('请选择支持只读分析的本机 Agent')
      const candidates = await workSessionInstances(call,{onlyAdapters:new Set([adapter])})
      const item = candidates.find(v=>v.owner.adapterId===adapter && v.owner.instanceId===owner.instanceId)
      if (!item || item.disabledReason || item.installation.status!=='ready') throw new Error('本机 Agent 已移除或不可用，请重新选择')
      const response = object(await call('agent-execution',{action:'native.call',owner:item.owner,installation:item.installation,command:{action:'native.options'}}))
      const catalog = object(response.options).models
      if (!Array.isArray(catalog)) throw new Error('Agent 未返回有效的模型列表')
      const models=catalog.map(row=>{
        const {id,label}=object(row)
        if(typeof id!=='string'||!id.trim()||typeof label!=='string'||!label.trim()) throw new Error('本机模型配置无效')
        return {id,label}
      })
      if (request.action === 'work.analysis.models') return models
      if (!models.some(v=>v.id===request.model)) throw new Error('模型配置已变化，请重新选择')
      const {cwd,model,prompt,review}=request
      if (typeof cwd!=='string'||typeof prompt!=='string'||typeof review!=='string'||prompt.length+review.length>32000)
        throw new Error('Invalid analysis input')
      return registry.invoke(call,adapter,{action:'work.analysis.run',cwd,model,prompt,review},item.installation)
    }
    if (request.action === 'work.defaults') {
      if (Object.keys(request).sort().join(',') !== 'action,owner') throw new Error('Invalid default work configuration request')
      const owner = object(request.owner)
      if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId' || !(await isWorkAdapterId(call, String(owner.adapterId))) || owner.environment !== 'local' || typeof owner.instanceId !== 'string') throw new Error('Invalid selected Agent owner')
      const selected = (await workSessionInstances(call)).filter(item => item.selected)
      if (selected.length !== 1 || selected[0].owner.adapterId !== owner.adapterId || selected[0].owner.instanceId !== owner.instanceId) throw new Error('Agent 管理中的当前实例已变化，请重新读取')
      if (selected[0].disabledReason) throw new Error(selected[0].disabledReason)
      const configuration = await registry.invoke(call, selected[0].owner.adapterId, { action: 'work.defaults' }, selected[0].installation)
      return { contractVersion: 1, owner: selected[0].owner, configuration }
    }
    if (typeof request.action === 'string' && ['work.prepare', 'work.start', 'work.get', 'work.reconcile', 'work.association', 'work.abandon'].includes(request.action)) {
      if (!caller) throw new Error('Work launch must be authorized by its owning business plugin')
      const instances = ['work.prepare', 'work.start', 'work.reconcile'].includes(request.action) ? await workSessionInstances(call) : []
      return call('agent-execution', { action: 'work.dispatch', businessComponentId: caller.componentId, command: request, instances })
    }
    if (request.action === 'skill.discovery') {
      if (Object.keys(request).some(key => key !== 'action')) throw new Error('无效共享 Skill 发现请求')
      if (!call) throw new Error('Agent 适配器不可用')
      const directory = join(await physicalSharedSkillRoot(userSharedAgentsRoot()), 'skills')
      const adapters = await registry.list(call)
      const results = await Promise.all(adapters.map(async adapter => {
        try {
          if (!adapter.actions.includes('adapter.skill-discovery')) throw new Error('适配器尚未提供轻量检测，请升级组件')
          if (hasActiveHostComponent(adapter.uiBundleId) && isSingleInstanceAdapter(adapter) && !(readTools && (await preferences.read(adapter.id)).attached.includes(adapter.id)) && await cliAbsent(adapter.id)) {
            return { adapter, detected: false }
          }
          const entries = adapter.id === 'codex' ? (await records.list('codex')).map(({ installation }) => ({ kind: installation.kind, entry: installation.entry })) : undefined
          const reply = await call(adapter.uiBundleId, { action: 'adapter.skill-discovery', ...(entries ? { entries } : {}) }) as { detected?: unknown }
          if (!reply || typeof reply.detected !== 'boolean') throw new Error('适配器轻量检测回复无效')
          return { adapter, detected: reply.detected }
        } catch (error) { return { adapter, error: error instanceof Error ? error.message : String(error) } }
      }))
      return { directory, agents: results.filter(result => result.detected).map(({ adapter }) => ({ id: adapter.id, name: adapter.name })),
        failures: results.filter(result => result.error !== undefined).map(result => ({ name: result.adapter.name, message: result.error! })) }
    }
    if(request.action==='session.instances') {
      if(Object.keys(request).some(key=>key!=='action')) throw new Error('Invalid instance inventory request')
      return { instances: await sessionInstances(call, undefined, false, { allowCachedProbe: true }) }
    }
    if(request.action==='native.call') {
      if(Object.keys(request).sort().join(',')!=='action,command,owner') throw new Error('Invalid native management envelope')
      const owner=object(request.owner), command=checkedSessionCommand(request.command)
      if(owner.environment!=='local'||typeof owner.adapterId!=='string'||typeof owner.instanceId!=='string'||Object.keys(owner).sort().join(',')!=='adapterId,environment,instanceId') throw new Error('Invalid native session ownership')
      const singleRemote = readTools && owner.adapterId === owner.instanceId && (command.action === 'native.cancel' || command.action === 'native.send')
        && isSingleInstanceAdapter(await registry.resolve(call, owner.adapterId))
      let installation = singleRemote && command.action === 'native.cancel' ? remoteTurnInstallations.get(owner.adapterId) : undefined
      if (!installation) {
        if(owner.adapterId==='codex') installation=(await records.list('codex')).find(v=>v.installation.id===owner.instanceId)?.installation
        else {
          const allowCachedProbe = ['native.capabilities', 'native.list', 'native.read', 'native.history', 'native.options'].includes(command.action)
          const item = (await sessionInstances(call, owner.adapterId, true, { allowCachedProbe })).find(v => v.owner.instanceId === owner.instanceId)
          if (item?.disabledReason) throw new Error(item.disabledReason)
          installation = item?.installation
        }
      }
      if (!isAgentAttached(await preferences.read(owner.adapterId), owner.instanceId) && !['native.capabilities','native.list','native.history','native.read','native.cancel','native.changes','native.options'].includes(command.action)) throw new Error('Agent 已从 Teams 移除；请重新添加后执行此操作')
      if(!installation) throw new Error('Selected native instance is no longer managed or discovered')
      const result = await call('agent-execution',{action:'native.call',owner,installation,command})
      if (singleRemote && command.action === 'native.send' && (result as { accepted?: boolean })?.accepted) {
        remoteTurnInstallations.set(owner.adapterId, installation)
      }
      return result
    }
    if(typeof request.action==='string'&&request.action.startsWith('resource.')&&request.action!=='resource.preview'&&request.action!=='resource.apply'){const keys=request.action==='resource.list'?['action']:request.action==='resource.mcp.reconcile'?['action','pinId']:request.action==='resource.mcp.abandon'?['action','pinId','expectedKey','confirmedStopped','confirmedKeep']:request.action==='resource.protected'?['action','id']:request.action==='resource.apply.check'?['action','id','expectedRevision']:request.action==='resource.save'?['action','definition','expectedRevision',...(request.id===undefined?[]:['id']),...(request.provenance===undefined?[]:['provenance'])]:request.action==='resource.bind'?['action','application','expectedRevision']:request.action==='resource.unbind'?['action','target','category','nativeId','resourceId','expectedRevision']:request.action==='resource.collect.plan'?['action','target','category','nativeId','definition']:request.action==='resource.collect'?['action','target','category','nativeId','definition','expectedRevision',...(request.confirmedOverwrite===undefined?[]:['confirmedOverwrite']),...(request.confirmationId===undefined?[]:['confirmationId'])]:request.action==='resource.unapply.plan'?['action',...(request.mcpRemovalRevision===undefined?[]:['mcpRemovalRevision']),'resourceId','target','nativeId','expectedRevision',...(request.mcpBindingId===undefined?[]:['mcpBindingId'])]:request.action==='resource.unapply'?['action',...(request.mcpRemovalRevision===undefined?[]:['mcpRemovalRevision']),'resourceId','target','nativeId','expectedRevision',...(request.mcpBindingId===undefined?[]:['mcpBindingId']),...(request.expectedPlanKey===undefined?[]:['expectedPlanKey']),...(request.owner===undefined?[]:['owner']),...(request.allowUnreachable===undefined?[]:['allowUnreachable']),...(request.confirmModified===undefined?[]:['confirmModified']),...(request.confirmHandover===undefined?[]:['confirmHandover'])]:[];if(Object.keys(request).sort().join(',')!==keys.sort().join(','))throw new Error('无效资源目录请求')}
    if (request.action === 'resource.mcp.reconcile') {
      try { return await reconcileMcp(request.pinId as string, call) }
      catch (error) {
        if (error instanceof McpReservationEnded) return { state: 'expired', message: error.message }
        throw error
      }
    }
    if (request.action === 'resource.mcp.abandon') {
      if (typeof request.pinId !== 'string' || typeof request.expectedKey !== 'string' || request.confirmedStopped !== true || request.confirmedKeep !== true) throw new Error('请确认原写入已停止及连接处理方式')
      return serializeCatalog(() => abandonMcpApplication(resourceDataDir, request.pinId as string, request.expectedKey as string, configurationOperations, request.confirmedKeep === true))
    }
    if (request.action === 'resource.list') return { ...await resources.read(), applicationContractVersion: 2, mcpDistributionContractVersion: 3 }
    if (request.action === 'resource.protected') { if (typeof request.id !== 'string') throw new Error('无效资源标识'); return { acquired: await isAcquiredResource(resourceDataDir, request.id) } }
    if (request.action === 'resource.apply.check') {
      if (typeof request.id !== 'string' || typeof request.expectedRevision !== 'string' || !request.expectedRevision) throw new Error('无效应用请求')
      await checkApplication(request.id, request.expectedRevision)
      return { allowed: true }
    }
    if (request.action === 'resource.save') {
      const expectedRevision = checkedCatalogRevision(request.expectedRevision, '无效资源版本：首次创建请传 null，已有目录请传最近一次读取的修订')
      const id = request.id
      if (id !== undefined && typeof id !== 'string') throw new Error('无效资源标识')
      const provenance = request.provenance !== undefined ? checkedConfigurationAddress(request.provenance, '无效资源来源档案') : undefined
      const definition = checkedDefinition(request.definition)
      return await serializeCatalog(async () => {
        if (id !== undefined && await isAcquiredResource(resourceDataDir, id)) throw new Error('已获取版本不可直接修改；请在“我的资源”中另存本地副本')
        const existing = id === undefined ? undefined : (await resources.read()).resources.find(resource => resource.id === id)
        if (existing?.payload.kind === 'mcp' && existing.payload.distribution) throw new Error('请在“我的资源”中编辑此 MCP；Agent 中的本机连接不能覆盖共享的程序或软件包描述')
        if (definition.payload.kind === 'skill') {
          const current = id === undefined ? undefined : await resources.read()
          if (current?.applications.some(item => item.resourceId === id)) assertApplicableSkill(definition)
          if (isSourceSkill(definition) || existing && isSourceSkill(existing)) throw new Error('外部 Skill 请在原生配置或本地发现中核对后添加')
          if (provenance !== undefined || current?.resources.some(item => item.id === id && item.provenance !== undefined)) throw new Error('受管库内的 Skill 不带来源档案；请另存本地副本')
        }
        return await resources.save(definition, expectedRevision, id, provenance)
      })
    }
    if (request.action === 'resource.collect.plan' || request.action === 'resource.collect') {
      const checked = object(request)
      const definition = checkedDefinition(checked.definition)
      if (definition.category === 'plugin') throw new Error('插件类别不属于资源目录')
      if (checked.category !== definition.category) throw new Error('无效资源收编请求')
      const address = checkedConfigurationAddress({ target: checked.target, nativeId: checked.nativeId }, '无效资源收编请求')
      const resolve = (catalog: ConfigurationCatalog) => resolveCollectTarget(resourceDataDir, {
        ...address, category: definition.category, definition, catalog,
        isAcquired: async id => await isAcquiredResource(resourceDataDir, id),
      })
      if (request.action === 'resource.collect.plan') {
        const state = await resources.read()
        const resolution = await resolve(state)
        if (resolution.refusal !== undefined && resolution.resource === undefined) throw new Error(resolution.refusal)
        return {
          catalogRevision: state.revision,
          requiresOverwrite: resolution.requiresOverwrite === true,
          ...(resolution.resource ? { resource: { id: resolution.resource.id, name: resolution.resource.name, revision: resolution.resource.revision, ...(resolution.resource.provenance ? { provenance: resolution.resource.provenance } : {}) } } : {}),
          ...(resolution.refusal !== undefined && resolution.resource !== undefined ? { refusal: resolution.refusal } : {}),
          ...(resolution.sourceSkill ? { sourceSkill: true } : {}),
          ...(resolution.pending ? { pending: true } : {}),
          ...(resolution.applicationCount !== undefined ? { applicationCount: resolution.applicationCount } : {}),
        } satisfies ConfigurationCollectPlan
      }
      const expectedRevision = checkedCatalogRevision(request.expectedRevision, '资源收编需要目录版本：首次创建请传 null，已有目录请传最近一次读取的修订')
      const { confirmedOverwrite, confirmationId } = request
      if (confirmationId !== undefined && (typeof confirmationId !== 'string' || !confirmationId || definition.category !== 'skill')) throw new Error('无效的 Skill 风险确认')
      if (confirmedOverwrite !== undefined && confirmedOverwrite !== true) throw new Error('无效资源覆盖确认')
      return await serializeCatalog(async () => {
        const state = await resources.read()
        if (state.revision !== expectedRevision) throw new Error('资源目录已变化，请重新读取')
        const fresh = await resolve(state)
        if (fresh.refusal !== undefined) throw new Error(fresh.refusal)
        if (fresh.requiresOverwrite && !confirmedOverwrite) throw new Error('我的资源有未同步的更新，请先确认覆盖')
        if (!fresh.requiresOverwrite && confirmedOverwrite) throw new Error('资源关联已变化，请重新读取')
        if (fresh.sourceSkill) {
          return collectNativeSkill({
            address, definition, catalog: state, previous: fresh.resource, confirmationId,
            connect: async (adapterId, instanceId) => {
              const instance = (await sessionInstances(call, adapterId)).find(item => item.owner.instanceId === instanceId)
              if (!instance || instance.disabledReason) throw new Error('Agent 实例不可用，请重新读取配置')
              return { label: instance.name, port: await buildPort(call, instance) }
            },
          })
        }
        if (confirmationId !== undefined) throw new Error('此资源不适用 Skill 风险确认')
        if (fresh.resource) {
          const updated = await resources.save(definition, state.revision, fresh.resource.id)
          const resource = updated.resources.find(r => r.id === fresh.resource!.id)!
          const catalog = definition.category === 'mcp' ? updated : await rebindCollectRow(resource, address, definition)
          return { resource: { id: resource.id, name: resource.name, revision: resource.revision, ...(resource.provenance ? { provenance: resource.provenance } : {}) }, catalog }
        }
        const created = await resources.save(definition, state.revision, undefined, fresh.provenance)
        const resource = created.resources.find(r => r.id === created.resources.at(-1)!.id)!
        const catalog = definition.category === 'mcp' ? created : await rebindCollectRow(resource, address, definition)
        return { resource: { id: resource.id, name: resource.name, revision: resource.revision, ...(resource.provenance ? { provenance: resource.provenance } : {}) }, catalog }
      })
    }
    if (request.action === 'resource.bind') {
      const expectedRevision = request.expectedRevision
      if (typeof expectedRevision !== 'string') throw new Error('应用关系需要资源目录版本')
      const application = checkedApplication(request.application)
      if (application.category === 'mcp') throw new Error('MCP 不能直接登记应用关系，请从“我的资源”应用')
      if (application.mcpTargetIdentity !== undefined) throw new Error('MCP 目标身份只能由写前预留生成')
      if (application.target === USER_SHARED_SKILLS_TARGET) throw new Error('共享 Skill 关系只能由安装并核对归属后的应用流程登记')
      const bound = await serializeCatalog(async () => {
        const state = await resources.read()
        const card = state.resources.find(r => r.id === application.resourceId)
        if (card) assertApplicableSkill(card)
        return resources.bind(application, expectedRevision)
      })
      invalidateDescriptionsByTarget(application.target)
      return bound
    }
    if (request.action === 'resource.unbind') {
      if (request.category === 'mcp') throw new Error('MCP 不能直接解绑，请从“我的资源”预览取消应用')
      if (![request.target, request.category, request.nativeId, request.resourceId, request.expectedRevision].every(v => typeof v === 'string')) throw new Error('无效应用关系')
      const target = String(request.target)
      const result = await serializeCatalog(() => resources.unbind(request.target as string, request.category as string, request.nativeId as string, request.resourceId as string, request.expectedRevision as string))
      invalidateDescriptionsByTarget(target)
      return result
    }
    if (request.action === 'resource.unapply.plan' || request.action === 'resource.unapply') {
      const command = request as unknown as UnapplyRequest
      if(request.action==='resource.unapply.plan')return unapply.plan(command,call)
      const resource=(await resources.read()).resources.find(resource=>resource.id===command.resourceId)
      const result=await unapply.execute(command,call)
      if(result.status==='completed'&&resource&&resource.category!=='plugin'&&result.effects.some(effect=>['removed','disabled','restored'].includes(effect.state))){
        let change=savedConfiguration({tool:command.target,instance:command.nativeId,scope:resource.category==='skill'?'shared':'user'},resource.category,null)
        if(resource.category==='skill'){
          const invalidatable=(await registry.list(call)).filter(adapter=>adapter.actions.includes('configuration.invalidate')).map(adapter=>adapter.id).sort((a,b)=>(a==='codex'?0:a==='chrys'?1:2)-(b==='codex'?0:b==='chrys'?1:2)||a.localeCompare(b))
          const refreshed=await Promise.allSettled(invalidatable.map(id=>registry.invoke(call,id,{action:'configuration.invalidate'})))
          change=loadingResult(change,'unconfirmed',refreshed.some(result=>result.status==='rejected')?'Skill 取消应用已完成；部分发现缓存刷新失败，已有会话加载未确认':'Skill 取消应用已完成；已有会话是否卸载其内容尚未确认')
        }
        return {...result,change}
      }
      return result
    }
    if (request.action === 'apply.targets') {
      if (Object.keys(request).sort().join(',') !== 'action,resourceId') throw new Error('无效应用目标请求')
      return application.targets(request.resourceId, call)

    }
    if (request.action === 'resource.preview') return application.preview(request, call)
    if (request.action === 'resource.apply') {
      const result=await application.apply(request,call)
      if('overwrite' in result)return result
      const owner=object(request.owner),category=request.category as ManagedCategory
      let change=result.change??savedConfiguration({tool:String(owner.adapterId),instance:String(owner.instanceId),scope:category==='skill'?'shared':'user'},category,null)
      if(category==='skill'){
        const invalidatable=(await registry.list(call)).filter(adapter=>adapter.actions.includes('configuration.invalidate')).map(adapter=>adapter.id).sort((a,b)=>(a==='codex'?0:a==='chrys'?1:2)-(b==='codex'?0:b==='chrys'?1:2)||a.localeCompare(b))
        const refresh=await Promise.allSettled(invalidatable.map(id=>registry.invoke(call,id,{action:'configuration.invalidate'})))
        if(refresh.some(result=>result.status==='rejected'))change=loadingResult(change,'unconfirmed','Skill 已保存；部分 Agent 发现缓存刷新失败，运行会话加载未确认')
        else change=loadingResult(change,'unconfirmed','Skill 已保存；发现缓存已失效，运行会话是否注入本次内容尚未确认')
      }
      return {...result,change}
    }
    if (request.action === 'adapter.list') return { adapters: await registry.list(call), ...(readTools ? { remoteTools: true } : {}) }
    if (request.action === 'engine.locate') {
      if (Object.keys(request).some(key => key !== 'action' && key !== 'instanceId') || request.instanceId !== undefined && typeof request.instanceId !== 'string') throw new Error('Invalid engine location request')
      const adapters = await registry.list(call)
      const provider = adapters.find(adapter => adapter.actions.includes('engine.locate') || adapter.actions.includes('chrys.engine.locate'))
      if (!provider) throw new Error('No installed agent adapter supports engine.locate')
      const targetAction = provider.actions.includes('engine.locate') ? 'engine.locate' : 'chrys.engine.locate'
      if (typeof request.instanceId === 'string' && request.instanceId.trim()) {
        return await call(provider.uiBundleId, { action: targetAction, entry: request.instanceId })
      }
      const preferred = await workDefault.read()
      if (preferred && preferred.adapterId === provider.id && preferred.environment === 'local') {
        const attachment = await preferences.read(provider.id)
        if (!attachment.removed.includes(preferred.instanceId)) {
          return await call(provider.uiBundleId, { action: targetAction, entry: preferred.instanceId })
        }
      }
      if (provider.instanceProbeProjection) {
        let discovered: SessionInstance[]
        try {
          discovered = await sessionInstances(call, provider.id)
        } catch (error) {
          if (error instanceof ApplicationTargetUnavailable) {
            return await call(provider.uiBundleId, { action: targetAction })
          }
          throw error
        }
        const attached = discovered.filter(item => !item.disabledReason && item.installation.status === 'ready')
        if (attached.length === 1) {
          return await call(provider.uiBundleId, { action: targetAction, entry: attached[0]!.owner.instanceId })
        }
        if (attached.length > 1) {
          return { engine: { state: 'none', reason: '本机已接入多个 iCode 实例，请在 Agent 管理中将其中一个设为默认协作工具' } }
        }
      }
      return await call(provider.uiBundleId, { action: targetAction })
    }
    if (request.action === 'adapter.capability.call') {
      if (Object.keys(request).some(key => key !== 'action' && key !== 'command')) throw new Error('Invalid agent adapter capability request')
      const command = object(request.command)
      if (typeof command.action !== 'string' || !command.action) throw new Error('Agent adapter action is required')
      if (!isAllowedDiagnosticPeer(command, false)) throw new Error('Adapter command requires local UI or declared diagnostic peer')
      const adapters = await registry.list(call)
      const matches = adapters.filter(adapter => adapter.actions.includes(command.action as string))
      if (matches.length === 0) throw new Error(`No installed agent adapter supports action: ${command.action}`)
      if (matches.length > 1) throw new Error(`Multiple agent adapters support action: ${command.action}; specify adapterId`)
      return await dispatch({ action: 'adapter.call', adapterId: matches[0]!.id, command }, call, caller)
    }
    if (request.action === 'environment.refresh') {
      if (!readTools || Object.keys(request).some(key => !['action', 'adapterId'].includes(key))) throw new Error('当前环境不支持远端刷新')
      const id = request.adapterId
      if (id !== undefined) {
        if (typeof id !== 'string') throw new Error('Invalid adapter')
        await registry.resolve(call, id)
      }
      const { state, failure, shell, generation, attempt } = await readTools(true)
      invalidateWorkAdapterCache(id)
      return { state, failure, shell, generation, attempt }
    }
    if (request.action === 'working-directory.list') return workingDirectories.snapshot()
    if (request.action === 'working-directory.set') {
      if (typeof request.adapterId !== 'string' || typeof request.instanceId !== 'string' || typeof request.cwd !== 'string') throw new Error('Invalid working directory preference')
      await registry.resolve(call, request.adapterId)
      const directories = await workingDirectories.set(JSON.stringify([request.adapterId, request.instanceId]), request.cwd)
      return { saved: true, ...directories }
    }
    if (request.action === 'terminal.list') return { context: await localTerminalContext(config.dataDir, undefined, config.remoteDesktop) }
    if (request.action === 'terminal.agent-file.start') {
      if(Object.keys(request).sort().join(',')!=='action,kind'||!['app','cli'].includes(String(request.kind)))throw new Error('Invalid Agent file selection')
      return filePickers.start(request.kind as 'app'|'cli')
    }
    if(request.action==='terminal.agent-file.status'||request.action==='terminal.agent-file.cancel'){
      if(Object.keys(request).sort().join(',')!=='action,pickerId'||typeof request.pickerId!=='string')throw new Error('Invalid Agent file selection')
      return request.action.endsWith('.cancel')?await filePickers.cancel(request.pickerId):filePickers.status(request.pickerId)
    }
    if (request.action === 'terminal.select') {
      if (typeof request.terminal !== 'string') throw new Error('Invalid terminal selection')
      await selectLocalTerminal(config.dataDir, request.terminal, undefined, config.remoteDesktop)
      return { context: await localTerminalContext(config.dataDir, undefined, config.remoteDesktop) }
    }
    if (request.action === 'terminal.choose-directory') {
      if (typeof request.cwd !== 'string') throw new Error('Working directory is required')
      return await chooseLocalDirectory(request.cwd, config.remoteDesktop)
    }
    if (request.action !== 'adapter.call' && request.action !== 'terminal.launch') throw new Error('Agent management does not own this operation')
    if (typeof request.adapterId !== 'string') throw new Error('Agent adapter identity is required')
    const adapterId = request.adapterId
    return configurationCommand(request.action==='adapter.call'?object(request.command):{},async delegating=>{
    const adapter = await registry.resolve(call, adapterId)
    if (request.action === 'adapter.call' && object(request.command).action === 'instance-state.repair') {
      throw new Error('Agent 接入状态不可清空；请修复状态记录后显式重新添加实例')
    }
    const attachment = await preferences.read(adapterId)
    if (request.action === 'terminal.launch') {
      if (request.instanceId !== undefined && typeof request.instanceId !== 'string') throw new Error('Invalid Agent instance identity')
      if (isSingleInstanceAdapter(adapter) && request.instanceId !== undefined && request.instanceId !== adapterId) throw new Error('Selected Agent instance identity does not match its adapter')
      const chrysInstances = adapterId === 'chrys' ? await sessionInstances(call, adapterId, true) : undefined
      const preferred = adapterId === 'chrys' && request.instanceId === undefined ? await workDefault.read() : null
      const attachedChrys = chrysInstances?.filter(item => isMultiInstanceAttached(attachment, item.owner.instanceId, chrysInstances.length)) ?? []
      const id = typeof request.instanceId === 'string'
        ? request.instanceId
        : adapterId === 'chrys'
          ? (preferred?.adapterId === 'chrys' && attachedChrys.some(item => item.owner.instanceId === preferred.instanceId)
            ? preferred.instanceId
            : attachedChrys.length === 1 ? attachedChrys[0]!.owner.instanceId : undefined)
          : adapterId
      if (adapterId === 'chrys' && !chrysInstances!.some(item => item.owner.instanceId === id)) throw new Error('Selected Agent instance is no longer discovered')
      if (!id || (adapterId === 'chrys' ? !isMultiInstanceAttached(attachment, id, chrysInstances!.length) && !isAgentAttached(attachment, id) : !isAgentAttached(attachment, id))) throw new Error('Agent 已从 Teams 移除；请重新添加后启动')
      if (typeof request.cwd !== 'string') throw new Error('Working directory is required')
      if (request.terminal !== undefined && typeof request.terminal !== 'string') throw new Error('Invalid terminal selection')
      const binding = await instance(adapterId, request)
      const value = await call(adapter.uiBundleId, { command: { action: 'adapter.launch', ...(typeof id === 'string' ? { id } : {}) }, ...(binding ? { installation: binding } : {}) }) as { invocation: AgentInvocation }
      if (!value?.invocation || typeof value.invocation.command !== 'string' || !Array.isArray(value.invocation.args)) throw new Error('Agent adapter returned invalid launch information')
      if (value.invocation.kind === 'app') {
        if (process.platform === 'darwin') await execute('/usr/bin/open', ['-a', value.invocation.command], { timeout: 10_000, windowsHide: true })
        else if(process.platform==='win32') await new Promise<void>((resolve,reject)=>{const app=spawn(value.invocation.command,[],{detached:true,stdio:'ignore',windowsHide:false});app.once('error',reject);app.once('spawn',()=>{app.unref();resolve()})})
        else throw new Error('当前系统不支持此桌面 App')
        return { message: '已请求打开所选应用。' }
      }
      return await startLocalTerminal(value.invocation, { dataDir: config.dataDir, cwd: request.cwd, terminal: request.terminal as string | undefined, toolName: adapter.name, ...(config.remoteDesktop ? { remoteDesktop: config.remoteDesktop } : {}) })
    }
    const command = object(request.command)
    if (typeof command.action !== 'string') throw new Error('Agent adapter action is required')
    if (command.action.startsWith('entry.')) {
      if (!readTools || !isSingleInstanceAdapter(adapter)) throw new Error('当前环境不支持手动指定入口')
      const description = await call(adapter.uiBundleId, { action: 'adapter.describe' }) as AgentAdapterDescription
      if (description.id !== adapter.id || !description.actions.includes(command.action)) throw new Error('适配器不支持此入口操作')
      const result = await registry.invoke(call, adapterId, command)
      if (command.action === 'entry.select') {
        if ((result as { selected?: boolean }).selected !== true) throw new Error('未确认安装入口')
        await preferences.setAttached(adapterId, adapter.id, true)
      }
      if (command.action === 'entry.reset' || command.action === 'entry.select') invalidateWorkAdapterCache(adapterId)
      return result
    }
    if (command.action === 'attachment.list') {
      if (Object.keys(command).join(',') !== 'action') throw new Error('Invalid Agent attachment request')
      return attachment
    }
    if (command.action === 'attachment.remove' || command.action === 'attachment.add' || command.action === 'instance.remove') {
      if (Object.keys(command).sort().join(',') !== 'action,id' || typeof command.id !== 'string') throw new Error('Invalid Agent attachment request')
      let found: boolean
      if (adapterId === 'codex') found = (await records.list(adapterId)).some(item => item.installation.id === command.id)
      else {
        const discovered = await registry.invoke(call, adapterId, { action: 'adapter.probe' }) as any
        if (isSingleInstanceAdapter(adapter) && adapterId !== 'pi' && command.action === 'attachment.add' && discovered.provider.health !== 'healthy') throw new Error(discovered.provider.lastError ?? `${adapter.name} version probe must succeed before attachment`)
        if (adapterId === 'chrys') {
          if (discovered.status.discovery?.state === 'failed') throw new Error(discovered.status.discovery.error ?? 'iCode discovery failed')
          found = (discovered.status.discovery?.installations ?? []).some((item: { entry: string }) => item.entry === command.id)
        } else found = command.id === adapterId && discovered.provider.detected === true
      }
      if (!found) throw new Error('Selected Agent instance is no longer managed or discovered')
      await preferences.setAttached(adapterId, command.id, command.action === 'attachment.add')
      invalidateWorkAdapterCache(adapterId)
      return { id: command.id, attached: command.action === 'attachment.add' }
    }
    if (command.action === 'enable' || command.action === 'disable') throw new Error('启用/停用已移除；请使用 attachment.add 或 attachment.remove 明确选择实例')
    if (command.action === 'instance.list') {
      if (Object.keys(command).some(key => !['action', 'includeRemoved'].includes(key)) || command.includeRemoved !== undefined && typeof command.includeRemoved !== 'boolean') throw new Error('Invalid Agent instance inventory request')
      const installations=(await records.list(adapterId)).filter(item => command.includeRemoved === true || isAgentAttached(attachment, item.installation.id)).map(item => item.installation)
      if(adapterId==='codex')for(let i=0;i<installations.length;i++)if(installations[i].kind==='app'){
        const previous=installations[i]
        try {
          const {installation:current}=await registry.invoke(call,adapterId,{action:'codex.relocate'},previous) as {installation:AgentInstallation}
          if(current.target!==previous.target||current.version!==previous.version||current.configRoot!==previous.configRoot||JSON.stringify(current.engine)!==JSON.stringify(previous.engine)){await records.refresh(adapterId,current,previous);installations[i]=current}
        }catch(error){installations[i]={...previous,status:'unavailable',capabilityLimit:`安装复核失败：${error instanceof Error?error.message:String(error)}`}}
      }
      const roots=await Promise.all(installations.map(async(item,index)=>{
        if(!item.configRoot)return undefined
        try{return await configurationPath(item.configRoot)}
        catch(error){installations[index]={...item,status:'unavailable',capabilityLimit:`配置目标核对失败：${error instanceof Error?error.message:String(error)}`};return undefined}
      }))
      for(let i=0;i<installations.length;i++)if(roots[i])installations[i]={...installations[i],sharedConfiguration:installations.filter((other,j)=>i!==j&&roots[i]===roots[j]).map(other=>`${other.kind==='app'?'App':'CLI'} · ${other.entry}`)}
      return {installations}
    }
    if (command.action === 'instance.adopt') {
      if (!adapter.recordActions || typeof command.entry !== 'string' || typeof command.kind !== 'string' || typeof command.expectedTarget !== 'string'
        || command.expectedVersion !== undefined && typeof command.expectedVersion !== 'string') throw new Error('Invalid Agent adoption request')
      const result = await registry.invoke(call, adapterId, { action: adapter.recordActions.inspect, entry: command.entry, kind: command.kind }) as { inspection: Omit<AgentInstallation, 'id'> }
      const installation = await records.adopt(adapterId, result.inspection, command.expectedTarget, command.expectedVersion as string | undefined)
      await preferences.setAttached(adapterId, installation.id, true)
      invalidateWorkAdapterCache(adapterId)
      return { installation }
    }
    if (adapterId === 'chrys' && command.action === 'confirm-operation') throw new Error('人工确认安装结果已停用，请升级或刷新客户端，使用“检查安装状态”或“恢复安装”。')
    if (!adapter.actions.some(action => action.endsWith('.*') ? (command.action as string).startsWith(action.slice(0, -1)) : action === command.action)
      && !['adapter.probe', 'adapter.launch'].includes(command.action)) throw new Error('Action is not declared by the selected Agent adapter')
    const installation = await instance(adapterId, command)
    const target = command.target && typeof command.target === 'object' ? command.target as Record<string, unknown> : undefined
    const safeRead = ['adapter.probe','status','catalog','inspect','operation','operation-current', 'operation-diagnostics','operation-lookup','operation-process-plan','check-update','codex.discover','codex.inspect','codex.config','codex.config.category','pi.config','config.native.list','config.native.read','agent.files.list','agent.files.read','configuration.list','configuration.read','chrys.configuration.list','chrys.configuration.read','chrys.configuration.mcp'].includes(command.action)
      || Boolean(adapter.execution && [adapter.execution.status, adapter.execution.stop, adapter.execution.reset].includes(command.action))
    const task = adapterId === 'chrys' && command.action.startsWith('operation-') && typeof command.operationId === 'string'
      ? object(object(await registry.invoke(call, adapterId, { action: 'operation', operationId: command.operationId })).operation) : undefined
    const identity = installation?.id ?? (adapterId === 'chrys'
      ? command.action.startsWith('chrys.configuration.') && typeof target?.entry === 'string' ? target.entry
        : typeof command.entry === 'string' ? command.entry
          : typeof command.expectedEntry === 'string' ? command.expectedEntry
            : task ? task.installationEntry as string | undefined
              : undefined
      : adapterId)
    const installing = task?.previousMethod === 'none' && task.id === command.operationId
      && ['operation-cancel', 'operation-abandon', 'operation-reconcile'].includes(command.action)
    const adopting = adapterId === 'chrys' && command.action === 'locate'
    if (identity && !isAgentAttached(attachment, identity) && !safeRead && command.action !== 'uninstall' && !adopting && !installing) throw new Error('Agent 已从 Teams 移除；请重新添加后执行此操作')
    if (adapter.execution && Object.values(adapter.execution).includes(command.action)) {
      return await call('agent-execution', { adapterId, command, installation })
    }
    delegating()
    const result = await sharedSkills.invoke(adapterId, command, native => registry.invoke(call, adapterId, native, installation))
    if (!safeRead || (command.action === 'adapter.probe' && command.refreshEnvironment === true) || (command.action === 'status' && command.fresh === true) || command.action === 'chrys-runtime.refresh') {
      invalidateWorkAdapterCache(adapterId)
    }
    if(isConfigurationSaveCommand(command))invalidateConfigurationDescriptions(adapterId)
    if (adapterId === 'chrys' && command.action === 'chrys.configuration.save' && command.sharedEdit !== undefined) {
      const document = object(object(result).document)
      try {
        const adapters = await registry.list(call)
        for (const item of adapters) invalidateConfigurationDescriptions(item.id)
        const refreshed = await Promise.allSettled(adapters.filter(item => item.actions.includes('configuration.invalidate')).map(item => registry.invoke(call, item.id, { action: 'configuration.invalidate' })))
        if (refreshed.some(item => item.status === 'rejected')) document.saveNotice = '共享 Skill 已保存；部分发现缓存刷新失败，请手动刷新。运行会话加载未确认。'
      } catch (error) { document.saveNotice = '共享 Skill 已保存；发现缓存刷新失败：' + (error instanceof Error ? error.message : String(error)) }
    }
    if (adopting) {
      const expected = typeof command.entry === 'string' ? resolve(command.entry) : undefined
      const installations = (result as { status?: { discovery?: { installations?: Array<{ entry?: unknown }> } }; installation?: { entry?: unknown } })
      const matched = installations.installation?.entry === expected
        || installations.status?.discovery?.installations?.some(item => item.entry === expected)
      if (!expected || !matched) throw new Error('iCode 接入回读与请求目标不一致')
      await preferences.setAttached(adapterId, expected, true)
    }
    if (command.action === 'adapter.probe') {
      const value = object(result)
      return value
    }
    return result
    })
  }
  ctx.provide('agent-management', { version, health: () => true, call: async function ownerCall(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> {
    if (isOwnerCli(input)) {
      if (!callPlugin) return { status: 'unknown', error: { code: 'result-unknown', message: 'Agent adapters are unavailable' } }
      return executeOwnerCli(input, async command => {
        if (command.action === 'work.instances' && Object.keys(command).join(',') === 'action' && !caller) {
          return await ctx.observe.run('agent.management.call', { componentId: 'agent-management', version, 'business.scope': 'agent-management', 'component.role': 'client', action: 'work.instances' }, async operation => {
            const result = await inspectWorkInstances(callPlugin)
            operation.result({ outcome: 'completed' })
            return result
          })
        }
        return await ownerCall(command, callPlugin, caller)
      }, cliOperations)
    }
    if (!callPlugin) {
      if (input && typeof input === 'object' && !Array.isArray(input) && (input as { action?: unknown }).action === 'context.entry') {
        return { status: 'unknown', error: { code: 'result-unknown', message: 'Agent adapters are unavailable' } }
      }
      throw new Error('Agent adapters are unavailable')
    }
    return await ctx.observe.run('agent.management.call', { componentId: 'agent-management', version, 'business.scope': 'agent-management', 'component.role': 'client', action: String(object(input).action) }, async operation => {
      const result = await dispatch(input, callPlugin, caller)
      const request = object(input), command = request.action === 'adapter.call' ? request.command : request
      if (command && typeof command === 'object' && 'action' in command && ['select', 'locate', 'attachment.add', 'attachment.remove', 'instance.remove', 'instance.adopt'].includes(String(command.action))) requestBuiltinSync?.()
      operation.result({ outcome: request.action === 'resource.unapply' ? String(object(result).status) : 'completed' }); return result
    })
  } })
  if (config.lifecycle !== 'installation-validation') {
    const components = config.components!, dependencies = config.dependencies!
    const required = new Set(['agent-management', 'agent-resources'])
    let observed: string | undefined
    let checkGeneration = 0
    const sync = createBuiltinSkillSync(async signal => {
      const call: CallClientPlugin = async (target, input) => { signal.throwIfAborted(); const value = await dependencies.call(target, input); signal.throwIfAborted(); return value }
      await ctx.observe.run('agent.builtin-skills.sync', { componentId: 'agent-management' }, async operation => {
        try {
          const result = await runBuiltinSkillSync(call, signal)
          operation.result({ outcome: result.status })
        } catch (error) {
          if (!signal.aborted || error !== signal.reason) throw error
          operation.result({ outcome: 'cancelled', reason: builtinSyncLifetime.signal.aborted ? 'disposed' : 'superseded' })
        }
      })
    }, error => ctx.observe.event('agent.builtin-skills.sync.failed', { componentId: 'agent-management', message: error instanceof Error ? error.message : String(error) }, error))
    let startupRecovery: Promise<void> | undefined
    const reportRecovery = (error: unknown) => ctx.observe.event('agent.configuration.background-failed', { componentId: 'agent-management' }, error)
    const recoverPending = async () => {
      const { signal } = builtinSyncLifetime
      const pins = await mcpContentStore(resourceDataDir, acquireFileLock).readPins()
      if (!pins.length || signal.aborted) return
      await requireConfigurationLibrary(resourceDataDir, config.dispatch && (() => config.dispatch!.call('agent-resources', { action: 'local.writer-capability' })))
      for (const pin of pins) {
        if (signal.aborted || incompatibleResourceWriter()) return
        try {
          const result = await reconcileMcp(pin.id, (target, input) => dependencies.call(target, input, { signal }))
          if (result.state === 'completed') invalidateDescriptionsByTarget(pin.target)
        } catch (error) { reportRecovery(error) }
      }
    }
    const changed = (force = false) => {
      const snapshot = components.getSnapshot()
      const relevant = snapshot.components
        .filter(item => item.type === 'skill' || required.has(item.id))
        .map(item => item.type === 'skill'
          ? item
          : { id: item.id, type: item.type, version: item.version, active: item.active, digest: item.digest })
      const key = JSON.stringify([snapshot.ready, relevant])
      if (!force && key === observed) return
      observed = key; builtinAppliedSignature = undefined; invalidateWorkAdapterCache(); sync.cancel()
      const generation = ++checkGeneration
      if (!snapshot.ready || [...required].some(id => !relevant.some(item => item.id === id && item.active))) return
      if (!incompatibleResourceWriter()) startupRecovery ??= recoverPending().catch(reportRecovery)
      if (force) {
        sync.request()
        return
      }
      const expectedSkills = snapshotSkillEntries()
      void isBuiltinSyncSatisfiedOnDisk(expectedSkills).then(
        satisfied => {
          if (generation !== checkGeneration || builtinSyncLifetime.signal.aborted) return
          if (!satisfied) sync.request()
        },
        error => {
          if (generation !== checkGeneration || builtinSyncLifetime.signal.aborted) return
          ctx.observe.event('agent.builtin-skills.sync-state-check.failed', { componentId: 'agent-management', message: error instanceof Error ? error.message : String(error) }, error)
          sync.request()
        },
      )
    }
    requestBuiltinSync = () => changed(true)
    const unsubscribe = components.subscribe(() => changed())
    ctx.effect(() => async () => { unsubscribe(); requestBuiltinSync = undefined; builtinSyncLifetime.abort(); await sync.close(); await builtinSyncTail; await startupRecovery })
    changed()
  }
}
agentManagement.inject = ['observe']
