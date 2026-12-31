// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { toolProcessEnvironment, withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { analysisProcesses } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { adoptOriginalInvocation } from './invocation-adoption.js'
import { inspectBuiltinSkill, userSharedAgentsRoot } from './builtin-skill-install.js'
import type { PreparedBuiltinSkill } from '@icode-teams/plugin-sdk/host'
import { previewNativeWork, previewNativeWorkBatch } from './work-preview.js'
import { workLaunch } from './work-launch.js'
import { ChrysSessionExports } from './session-export.js'
import { ChrysSessionImports, sessionImportBaselineExportOwner, type NativeImportJob } from './session-import.js'
import { inspectIcodeSnapshot, readIcodeSnapshotMessages, verifyIcodeSnapshot } from './session-json.js'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { sessionImportBaselineActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { configureSelectedChrys } from './configuration.js'
import { disposeReadonlyConfigAcps } from './configuration/acp.js'
import type { Context } from '@deepseek-ai/cordis'
import type { ClientPluginConfig, ClientPluginCaller } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { checkedChrysConfiguration, type ChrysConfigurationRuntimeStatus } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { cacheKey, createCache } from './inventory-cache.js'
import { hookWriterActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/hook-writer-contract'
import { chrysHookBindings, createChrysHookWriter } from './hook-writer.js'
import { createChrysLifecycle } from './lifecycle.js'
import { migrateChrysAdapter } from './migration.js'
import { ChrysNativeSessions } from './native-sessions.js'
import { ChrysNativeConnections } from './native-connections.js'
import { checkedSessionCommand, object } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { chrysConfigurationPort } from './ui/configuration-port.js'
import { alreadyOpenChrysTerminal } from './session-terminal.js'
import { savedSessionConfiguration, savedSessionDirectory, savedSessionSelectors } from './saved-session-configuration.js'
import { RestrictedPreparations } from './restricted-preparation.js'
import { readSessionBinding } from './session-invocation.js'
import { resolveTeamsAuthEnvironment } from './auth-env.js'
import { supportsVerifiedWorkVersion } from './version.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
export default async function chrysAdapter(ctx: Context, config: ClientPluginConfig) {
  if (config.lifecycle !== 'installation-validation') await migrateChrysAdapter(config.dataDir)
  const native = new ChrysNativeConnections()
  const lifecycle = await createChrysLifecycle(ctx, config, entries => native.retireInstallations(entries))
  const exports = new ChrysSessionExports()
  const analyses = analysisProcesses()
  ctx.effect(() => () => analyses.dispose())
  ctx.effect(() => () => exports.close())
  const managementDataDir = join(dirname(dirname(config.dataDir)), 'agent-management', 'data')
  const readAttachedFilter = async (totalDiscovered: number, legacySelected?: string): Promise<((entry: string) => boolean) | undefined> => {
    let raw: string
    try { raw = await readFile(join(managementDataDir, 'provider-state.json'), 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const state = parsed as { removed?: Record<string, string[]>; attached?: Record<string, string[]>; legacyRemoved?: string[] }
    const removed = Array.isArray(state.removed?.chrys) ? state.removed.chrys : []
    const attached = Array.isArray(state.attached?.chrys) ? state.attached.chrys : []
    const legacyRemoved = Array.isArray(state.legacyRemoved) && state.legacyRemoved.includes('chrys')
    return (entry: string) => {
      if (removed.includes(entry)) return false
      if (attached.includes(entry)) return true
      if (legacyRemoved) return false
      if (totalDiscovered <= 1) return true
      return legacySelected !== undefined && entry === legacySelected
    }
  }
  const hookWriter = createChrysHookWriter(async () => {
    const value = await lifecycle.call({ action: 'status' }) as { status: { discovery?: { selected?: string; installations?: unknown[] } } }
    const count = value.status?.discovery?.installations?.length ?? 0
    const filter = await readAttachedFilter(count, value.status?.discovery?.selected)
    return chrysHookBindings(value.status, filter)
  })
  const preparations = new RestrictedPreparations(config.dataDir, managementDataDir)
  const imports = new ChrysSessionImports(config.dataDir, managementDataDir)
  ctx.effect(() => async () => imports.dispose())
  ctx.effect(() => async () => preparations.dispose())
  ctx.effect(() => async () => disposeReadonlyConfigAcps())
  ctx.effect(() => async () => native.dispose())
  let configurationPending: Promise<unknown> = Promise.resolve()
  const configurationInventory = createCache<unknown>()
  const configurationWrites = ['chrys.configuration.save', 'chrys.configuration.delete', 'chrys.configuration.model-default']
  const api = {
    version, health: () => true,
    async call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid iCode adapter request')
      const request = input as Record<string, unknown>
      const command = ('command' in request ? request.command : request) as Record<string, unknown>
      if (!command || typeof command !== 'object' || typeof command.action !== 'string') throw new Error('Invalid iCode adapter command')
      if(command.action==='configuration.invalidate'){
        if(Object.keys(command).join(',')!=='action')throw new Error('Invalid iCode cache invalidation')
        configurationInventory.invalidate()
        return {invalidated:true}
      }
      if (command.action === 'adapter.describe') return { id: 'chrys', toolType: 'icode', name: 'iCode', nativeSessions: true, workSessions: true, workAnalysis: true, workflowEntry: true, instanceProbeProjection: true, uiBundleId: 'agent-adapter-icode', snapshotFormats: ['icode-session-json'], sessionCapabilities: { capture: true, export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'icode', sessionEnvVars: ['ICODE_SESSION_ID', 'CHRYS_SESSION_ID'] }, configurationCapabilities: { requiresConfigRoot: true, applyCategories: ['agent', 'model', 'skill', 'mcp'], applicationTargetKind: 'role' }, actions: ['configuration.invalidate', 'adapter.skill-discovery', 'adapter.skill-locations', 'status', 'bind-runtime', 'inspect', 'select', 'locate', 'chrys.engine.locate', 'catalog', 'repair', 'uninstall', 'configure-environment', 'open-path', 'check-update', 'upgrade', 'operation', 'operation-current', 'operation-lookup', 'operation-retire-request', 'operation-abandon', 'operation-process-plan', 'operation-terminate', 'operation-cancel', 'operation-reconcile', 'operation-diagnostics', 'launch-instructions', 'chrys.configuration.*', 'configuration.application', 'session.snapshot.inspect', 'session.snapshot.verify', 'session.snapshot.read-messages'] }
      if ((sessionSnapshotActions as readonly string[]).includes(command.action)) {
        if (caller?.componentId !== 'agent-management') throw new Error('Session snapshot codec requires agent-management')
        const checked = checkedSessionSnapshotCommand(command)
        return ctx.observe.run('agent.chrys.snapshot', { componentId: 'agent-adapter-icode', action: checked.action }, async operation => {
          let result: unknown
          if (checked.action === 'session.snapshot.inspect') {
            if (checked.owner.adapterId !== 'chrys') throw new Error('unsupported-format: iCode adapter only inspects chrys snapshots')
            result = await inspectIcodeSnapshot(checked.filePath)
          } else if (checked.action === 'session.snapshot.verify') {
            if (checked.format !== 'icode-session-json') throw new Error(`unsupported-format: iCode adapter does not own ${checked.format}`)
            result = await verifyIcodeSnapshot(checked.filePath, checked.expected)
          } else if (checked.action === 'session.snapshot.read-messages') {
            if (checked.format !== 'icode-session-json') throw new Error(`unsupported-format: iCode adapter does not own ${checked.format}`)
            result = await readIcodeSnapshotMessages(checked.filePath, checked.offset, checked.limit)
          } else {
            throw new Error(`unsupported-capability: iCode adapter does not implement ${checked.action}`)
          }
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (command.action === 'adapter.probe') {
        if (command.projection !== undefined && command.projection !== 'instances') throw new Error('Invalid iCode probe projection')
        return lifecycle.probeStatus(command.projection === 'instances')
      }
      if (command.action === 'adapter.skill-locations') {
        if (Object.keys(command).length !== 1) throw new Error('无效的 iCode 位置请求')
        const config = (request.installation as { configRoot?: string } | undefined)?.configRoot
        if (request.installation && !config) throw new Error('无法确定该 iCode 实例的用户配置目录')
        const appData = toolProcessEnvironment().APPDATA
        if (!config && process.platform === 'win32' && !appData) throw new Error('无法确定 iCode 用户配置目录')
        const root = config ?? (process.platform === 'win32' ? join(appData!, 'chrys') : join(homedir(), '.chrys'))
        return { directory: join(root, 'skills'), depth: 1, projects: [] }
      }
      if (command.action === 'adapter.skill-discovery') {
        if (Object.keys(command).some(key => key !== 'action')) throw new Error('Invalid iCode Skill discovery request')
        return lifecycle.skillDiscovery()
      }
      if ((sessionImportBaselineActions as readonly string[]).includes(command.action)) {
        const opening = command.action === 'session.import.baseline.open'
        const fields = ['action', 'authority', 'owner', ...(opening ? ['nativeSessionId'] : ['handle']), ...(command.action === 'session.import.baseline.read' ? ['offset'] : [])]
        if (caller?.componentId !== 'agent-execution' || Object.keys(request).sort().join(',') !== 'command,installation' || Object.keys(command).sort().join(',') !== fields.sort().join(',')) throw new Error('Native baseline requires its execution coordinator')
        const authority = object(command.authority) as unknown as SessionImportReceipt['authority'], owner = object(command.owner) as unknown as SessionOwner
        if (Object.keys(owner).sort().join(',') !== 'adapterId,environment,instanceId') throw new Error('Invalid native baseline owner')
        const exportOwner = sessionImportBaselineExportOwner(authority, owner)
        return ctx.observe.run('agent.chrys.import.baseline', { componentId: 'agent-adapter-icode', action: command.action }, async operation => {
          let result: unknown
          if (opening) {
            const installation = object(request.installation), inspected = await lifecycle.inspectInstallation(installation.entry)
            if (inspected.error || inspected.entry !== owner.instanceId || inspected.entry !== installation.id || inspected.target !== installation.target || inspected.version !== installation.version || inspected.runtimeBindingDigest !== installation.runtimeBindingDigest || inspected.paths.config.path !== installation.configRoot) throw new Error('Native baseline iCode installation binding changed')
            result = await imports.openBaseline(inspected, authority, command.nativeSessionId as string, exports)
          } else result = await exports.call(exportOwner, '', { action: command.action === 'session.import.baseline.read' ? 'session.export.read' : 'session.export.close', handle: command.handle, ...(command.action === 'session.import.baseline.read' ? { offset: command.offset } : {}) })
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (command.action.startsWith('session.import.')) {
        if (caller?.componentId !== 'agent-execution' || Object.keys(request).sort().join(',') !== 'command,installation' || Object.keys(command).sort().join(',') !== (command.action === 'session.import.capabilities' ? 'action' : 'action,job')) throw new Error('Native import requires its execution coordinator')
        const installation = object(request.installation), inspected = await lifecycle.inspectInstallation(installation.entry)
        if (inspected.error || inspected.entry !== installation.id || inspected.target !== installation.target || inspected.version !== installation.version || inspected.runtimeBindingDigest !== installation.runtimeBindingDigest || inspected.paths.config.path !== installation.configRoot) throw new Error('Native import iCode installation binding changed')
        if (command.action !== 'session.import.capabilities' && object(object(command.job).command).action !== command.action) throw new Error('Native import action mismatch')
        return ctx.observe.run('agent.chrys.import', { componentId: 'agent-adapter-icode', action: command.action }, async operation => {
          const result = command.action === 'session.import.capabilities' ? await imports.capabilities(inspected) : await imports.call(inspected, command.job as NativeImportJob)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (command.action.startsWith('session.export.')) {
        const fromAgentManagement = caller?.componentId === 'agent-management'
        const fromSessionPeer = (caller?.componentId === 'data-platform' || caller?.componentId === 'session-management') && !('command' in request)
        if (!fromAgentManagement && !fromSessionPeer) throw new Error('Session export requires agent-management or a declared session peer')
        const callerKey = caller!.componentId
        if (command.action === 'session.export.read' || command.action === 'session.export.close') return ctx.observe.run('agent.chrys.export', { componentId: 'agent-adapter-icode', action: command.action }, async operation => {
          const result = await exports.call(callerKey, '', command)
          operation.result({ outcome: 'completed' })
          return result
        })
        const requestedEntry = request.installation && typeof request.installation === 'object' && !Array.isArray(request.installation)
          && typeof (request.installation as { entry?: unknown }).entry === 'string' && (request.installation as { entry: string }).entry
          ? (request.installation as { entry: string }).entry
          : undefined
        let installation: { entry: string; paths: { sessionRoot?: { path?: string; confidence?: string } }; error?: string } | undefined
        if (requestedEntry) {
          installation = await lifecycle.inspectInstallation(requestedEntry)
        } else {
          const value = await lifecycle.call({ action: 'status' }) as { status: { discovery?: { selected?: string; installations?: Array<{ entry: string; paths: { sessionRoot?: { path?: string; confidence?: string } }; error?: string }> } } }
          const installations = value.status.discovery?.installations ?? []
          installation = value.status.discovery?.selected
            ? installations.find(item => item.entry === value.status.discovery?.selected)
            : installations.length === 1 ? installations[0] : undefined
        }
        const root = installation?.paths.sessionRoot
        if (!installation || installation.error || !root?.path || root.confidence !== 'verified') throw new Error('Session export requires a verified iCode installation session root')
        return ctx.observe.run('agent.chrys.export', { componentId: 'agent-adapter-icode', action: command.action }, async operation => {
          const sessionsRoot = join(root.path!, 'sessions'), nativeOwner = { adapterId: 'chrys', instanceId: installation.entry, environment: 'local' }
          const exported = await exports.call(callerKey, sessionsRoot, command, nativeOwner)
          const result = command.action === 'session.export.capabilities' ? { ...exported, source: { nativeOwner, sessionsRoot } } : exported
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if ((hookWriterActions as readonly string[]).includes(command.action)) return await hookWriter.call(command)
      if (command.action === 'chrys.engine.locate') {
        if ('command' in request || Object.keys(command).some(key => key !== 'action' && key !== 'entry') || command.entry !== undefined && typeof command.entry !== 'string') throw new Error('iCode engine location requires a direct request without a wrapper')
        return await lifecycle.call({ action: 'chrys.engine.locate', ...(typeof command.entry === 'string' ? { entry: command.entry } : {}) }, callPlugin)
      }
      if (command.action.startsWith('work.') || command.action.startsWith('context.')) {
        if (caller?.componentId !== 'agent-execution' && !(['work.analysis.run', 'work.preview', 'work.capabilities', 'work.defaults', 'work.builtin.install', 'work.builtin.inspect', 'work.session.configuration', 'work.session.directory', 'work.session.resume'].includes(command.action) && caller?.componentId === 'agent-management')) throw new Error('Interactive launch requires the execution coordinator')
        if (command.action === 'work.invocation.adopt' && caller?.componentId !== 'agent-execution') throw new Error('Invocation adoption requires the execution source owner')
        if (command.action === 'work.builtin.install' && command.retireSuperseded !== undefined && caller?.componentId !== 'agent-management') throw new Error('Official Skill retirement requires the inventory coordinator')
        const installation = object(request.installation)
        const inspected = await lifecycle.inspectInstallation(installation.entry)
        if (inspected.error || inspected.entry !== installation.id || inspected.target !== installation.target || inspected.version !== installation.version || inspected.runtimeBindingDigest !== installation.runtimeBindingDigest || inspected.paths.config.path !== installation.configRoot) throw new Error('Interactive iCode installation binding changed')
        if (command.action === 'work.analysis.run') {
          if (caller?.componentId !== 'agent-management') throw new Error('Analysis requires Agent management')
          const {cwd,model,prompt,review}=command
          if(typeof cwd!=='string'||typeof model!=='string'||typeof prompt!=='string'||typeof review!=='string') throw new Error('Invalid analysis')
          const env={...toolProcessEnvironment(),...inspected.environment,...await resolveTeamsAuthEnvironment(callPlugin)}
          return analyses.run(cwd, async execute => {
            const ask = async (task: string, extra: string[] = []) => JSON.parse(await execute(
              inspected.entry, ['run','-a','Explore','-m',model,'-C',cwd,'--json',...extra,task], env,
            ))
            const first = await ask(prompt)
            if (typeof first.session_id !== 'string' || !first.session_id) throw new Error('Missing iCode session')
            return (await ask(review, ['-s', first.session_id])).result
          })
        }
        if (command.action === 'work.preview') {
          if (command.natives !== undefined) {
            if (Object.keys(command).sort().join(',') !== 'action,natives' || !Array.isArray(command.natives) || command.natives.length > 20) throw new Error('Invalid batch work preview fields')
            const natives = command.natives as Array<{ sessionId: string; cwd: string }>
            for (const native of natives) {
              if (!native || typeof native !== 'object' || Array.isArray(native) || Object.keys(native).sort().join(',') !== 'cwd,sessionId') throw new Error('Invalid original session preview')
            }
            return previewNativeWorkBatch(inspected, join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), natives)
          }
          if (Object.keys(command).sort().join(',') !== (command.native ? 'action,native' : 'action')) throw new Error('Invalid work preview fields')
          const native = command.native as {sessionId:string;cwd:string} | undefined
          if (native && Object.keys(native).sort().join(',') !== 'cwd,sessionId') throw new Error('Invalid original session preview')
          return previewNativeWork(inspected, join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), undefined, native)
        }
        if (command.action === 'work.session.directory') {
          if (Object.keys(command).sort().join(',') !== 'action,sessionId') throw new Error('Invalid saved session directory command')
          return savedSessionDirectory(inspected, command.sessionId as string)
        }
        if (command.action === 'work.session.configuration') {
          if (Object.keys(command).sort().join(',') !== (command.returnToTerminal === true ? 'action,native,returnToTerminal' : 'action,native')) throw new Error('Invalid saved session configuration command')
          const native = command.native as { sessionId: string; cwd: string }
          const opened = await alreadyOpenChrysTerminal(join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), inspected, native, command.returnToTerminal === true)
          if (opened) return opened
          await savedSessionConfiguration(inspected, native)
          const stored = await readSessionBinding(join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), inspected, native)
          const service = new ChrysNativeSessions({ entry: inspected.entry, version: inspected.version!, processCwd: native.cwd,
            environment: { ...inspected.environment, ...await resolveTeamsAuthEnvironment(callPlugin), ICODE_TEAMS_CLI: '', ICODE_TEAMS_WORK_CONTEXT: '', ICODE_TEAMS_CONTEXT_PACKAGE: '', ICODE_TEAMS_INVOCATION_CONTEXT: '', ...stored?.invocation },
            savedSession: selected => savedSessionSelectors(inspected, selected),
          })
          try { return { configuration: await service.resumeConfiguration(native) } }
          finally { await service.dispose() }
        }
        if (command.action === 'work.invocation.adopt') {
          if (!callPlugin) throw new Error('Invocation adoption requires the current account')
          return adoptOriginalInvocation(join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), inspected, command, caller, () => callPlugin('account-access', { action: 'request-identity' }))
        }
        if (command.action === 'work.builtin.inspect') {
          if (!Array.isArray(command.skills) || command.skills.length > 128) throw new Error('Invalid official Skill inspection')
          const sharedRoot = userSharedAgentsRoot(inspected.environment)
          return Promise.all((command.skills as PreparedBuiltinSkill[]).map(source => inspectBuiltinSkill(sharedRoot, source)))
        }
        if (command.action === 'context.verify-preparation-session') {
          if (Object.keys(command).sort().join(',') !== 'action,native') throw new Error('Invalid preparation session verification')
          return preparations.verifySession(inspected, command.native as { sessionId: string; cwd: string })
        }
        const action = command.action
        if (action.startsWith('work.bootstrap.')) {
          const extra = action === 'work.bootstrap.create' && command.reader ? ['reader'] : action === 'work.bootstrap.send' ? ['prompt'] : ['work.bootstrap.open', 'work.bootstrap.review', 'work.bootstrap.direct-open'].includes(action) ? ['invocation'] : []
          if (Object.keys(command).sort().join(',') !== ['action', 'preparation', ...extra].sort().join(',') || extra.includes('prompt') && typeof command.prompt !== 'string' || extra.includes('invocation') && (!command.invocation || typeof command.invocation !== 'object' || Array.isArray(command.invocation))) throw new Error('Invalid native preparation envelope')
          return await ctx.observe.run('agent.chrys.bootstrap', { componentId: 'agent-adapter-icode', action }, async operation => {
            let acceptingPhases = true
            const onPhase = (measurement: { phase: string; durationMs: number; outcome: 'completed' | 'failed' }) => {
              if (acceptingPhases) operation.event('agent.chrys.bootstrap.phase', { phase: measurement.phase, durationMs: measurement.durationMs, outcome: measurement.outcome })
            }
            try {
              let runtimeEnv: Awaited<ReturnType<typeof resolveTeamsAuthEnvironment>> | undefined
              if (['work.bootstrap.open', 'work.bootstrap.review', 'work.bootstrap.direct-open', 'work.bootstrap.reconcile'].includes(action)) {
                const started = performance.now()
                try { runtimeEnv = await resolveTeamsAuthEnvironment(callPlugin) }
                catch (error) {
                  try { onPhase({ phase: 'runtime.environment.prepare', durationMs: performance.now() - started, outcome: 'failed' }) }
                  catch { throw error }
                  throw error
                }
                onPhase({ phase: 'runtime.environment.prepare', durationMs: performance.now() - started, outcome: 'completed' })
              }
              const result = await preparations.call(inspected, action, command.preparation as Parameters<RestrictedPreparations['call']>[2], { onPhase, ...(typeof command.prompt === 'string' ? { prompt: command.prompt } : {}), ...(command.invocation ? { invocation: command.invocation as Record<string, string> } : {}), ...(command.reader ? { reader: command.reader as { url: string; token: string } } : {}), ...(runtimeEnv && Object.keys(runtimeEnv).length ? { runtimeEnv } : {}) })
              operation.result({ outcome: 'completed' })
              return result
            } finally { acceptingPhases = false }
          })
        }
        return await ctx.observe.run('agent.chrys.work', { componentId: 'agent-adapter-icode', action }, async operation => {
          const runtimeEnv = ['work.start', 'context.start', 'work.session.resume'].includes(action)
            ? await resolveTeamsAuthEnvironment(callPlugin)
            : undefined
          const result = await workLaunch(join(dirname(dirname(config.dataDir)), 'agent-management', 'data'), inspected, command, runtimeEnv && Object.keys(runtimeEnv).length ? runtimeEnv : undefined)
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if(command.action.startsWith('native.')) {
        const c=checkedSessionCommand(command),installation=object(request.installation)
        const generation = native.generation(installation.id)
        const inspected=await lifecycle.inspectInstallation(installation.entry)
        if(inspected.error||inspected.entry!==installation.id||inspected.target!==installation.target||inspected.version!==installation.version||inspected.runtimeBindingDigest!==installation.runtimeBindingDigest||inspected.paths.config?.path!==installation.configRoot)throw new Error('Native iCode installation binding changed')
        const terminalDataDir = join(dirname(dirname(config.dataDir)), 'agent-management', 'data')
        const stored = c.action === 'native.resume' && c.sessionId ? await readSessionBinding(terminalDataDir, inspected, { sessionId: c.sessionId, ...(c.cwd ? {cwd:c.cwd} : {}) }) : undefined
        const invocation=stored?.invocation
        const binding=JSON.stringify([installation.entry,installation.target,installation.version,installation.configRoot,installation.runtimeBindingDigest])
        const selected = stored ? { ...c, cwd: stored.cwd } : c
        return await ctx.observe.run('agent.chrys.native',{componentId:'agent-adapter-icode',action:c.action},async operation=>{
          const result = await native.call(installation.id, binding, selected, async () => new ChrysNativeSessions({
            entry: inspected.entry, version: inspected.version!,
            verifiedRuntime: inspected.paths.pyappRuntime?.confidence === 'verified' ? inspected.paths.pyappRuntime.path : undefined,
            verifyInstallation:async()=>{const current=await lifecycle.inspectInstallation(installation.entry);if(current.error||JSON.stringify([current.entry,current.target,current.version,current.paths.config?.path,current.runtimeBindingDigest])!==JSON.stringify([inspected.entry,inspected.target,inspected.version,inspected.paths.config?.path,inspected.runtimeBindingDigest]))throw new Error('Native iCode installation binding changed')},
            environment: { ...inspected.environment, ...await resolveTeamsAuthEnvironment(callPlugin), ICODE_TEAMS_CLI: '', ICODE_TEAMS_WORK_CONTEXT: '', ICODE_TEAMS_CONTEXT_PACKAGE: '', ICODE_TEAMS_INVOCATION_CONTEXT: '', ...invocation },
            ...(c.action === 'native.resume' ? { processCwd: stored?.cwd ?? c.cwd } : {}),
            ...(supportsVerifiedWorkVersion(inspected.version) ? { savedSession: (session: { sessionId: string; cwd: string }) => savedSessionSelectors(inspected, session) } : {}),
          }), generation)
          operation.result({outcome:'completed'});return result
        })
      }
      if (command.action === 'configuration.application') {
        const item = object(request.installation)
        if (typeof item.entry !== 'string' || typeof item.target !== 'string' || typeof item.configRoot !== 'string' || typeof item.version !== 'string') throw new Error('iCode installation information is incomplete; run discovery again')
        if (item.runtimeBindingDigest !== undefined && (typeof item.runtimeBindingDigest !== 'string' || !/^[a-f0-9]{64}$/.test(item.runtimeBindingDigest))) throw new Error('iCode installation information is incomplete; run discovery again')
        const forward = <T>(sub: Record<string, unknown>): Promise<T> => api.call({ command: sub, installation: item }) as Promise<T>
        return await answerConfigurationApplication(chrysConfigurationPort({ entry: item.entry, target: item.target, configRoot: item.configRoot, version: item.version, ...(typeof item.runtimeBindingDigest === 'string' ? { runtimeBindingDigest: item.runtimeBindingDigest } : {}) }, forward), command)
      }
      if (command.action === 'bind-runtime' && caller) throw new Error('Managed runtime binding requires the local installation owner entry')
      if (!command.action.startsWith('chrys.configuration.')) return await lifecycle.call(command as Parameters<typeof lifecycle.call>[0], callPlugin)
      const checked = checkedChrysConfiguration(command)
      if (!('target' in checked)) throw new Error('iCode configuration target is required')
      const readStatus = async () => await lifecycle.call({ action: 'status' }, callPlugin) as { status: ChrysConfigurationRuntimeStatus }
      const windowRead = checked.action === 'chrys.configuration.list' || checked.action === 'chrys.configuration.mcp' ? checked : undefined
      const run = () => configureSelectedChrys(checked as Parameters<typeof configureSelectedChrys>[0], config.dataDir, readStatus)
      const configured = configurationPending.then(async () => {
        try {
          if (!windowRead) return await run()
          if (windowRead.fresh) configurationInventory.invalidate()
          if (windowRead.action === 'chrys.configuration.list' && windowRead.category === 'skill') return await run()
          const key = `${windowRead.action}|${'category' in windowRead ? windowRead.category ?? 'all' : 'all'}|${cacheKey(windowRead.target, 'cwd' in windowRead ? windowRead.cwd : undefined, windowRead.readMode)}`
          return await configurationInventory.read(key, windowRead.fresh === true, run)
        } finally {
          if (configurationWrites.includes(checked.action)) configurationInventory.invalidate()
        }
      })
      configurationPending = configured.then(() => undefined, () => undefined)
      return await configured
    },
  }
  ctx.provide('agent-adapter-icode', { ...api, call: observeNativeCalls('agent-adapter-icode', version, ctx.observe, withRemoteTools(api.call)) })
}
chrysAdapter.inject = ['observe']
