// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { captureOpenCodeText } from './session-snapshot.js'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { OpenCodeNativeSessions, openCodeSessionCapabilities } from './native-sessions.js'
import { checkedSessionCommand, type SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { configurationCommand, isConfigurationSaveCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { Context } from '@deepseek-ai/cordis'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedAgentFiles } from '@icode-teams/internal-agent-adapter-ui/agent-file-contract'
import { agentFiles } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { openCodeSources } from './configuration.js'
import { openCodeDefaultConfigRoot, inspectOpenCodeFiles, OpenCodeInstanceProbe, probeOpenCode, resolveOpenCodeEntry, openCodeCommand } from './runtime.js'
import { openCodeEnvironmentValue } from './launch.js'
import { configurationBinding, openCodeCategorySources } from './categories.js'
import { validateOpenCodeConfiguration } from './configuration-contract.js'
import { isVerifiedOpenCodeVersion, verifiedOpenCodeMinVersion } from '../shared/verified-version.js'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { openCodeConfigurationPort } from './ui/configuration-port.js'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import { listOpenCodeCaptureSessions } from './session-capture.js'
import { OpenCodeSessionExports } from './session-export.js'
import { OpenCodeSessionImports, type OpenCodeNativeImportJob } from './session-import.js'
import { resolveTeamsAuthEnvironment, type OpenCodeWorkInstallation } from './session-invocation.js'
import {
  extractOpenCodeSnapshot,
  inspectOpenCodeSnapshot,
  readOpenCodeSnapshotMessages,
  verifyOpenCodeSnapshot,
} from './session-snapshot.js'
import {
  adoptOpenCodeOriginalInvocation,
  openCodeSavedSessionConfiguration,
  openCodeSavedSessionDirectory,
  openCodeWorkLaunch,
  previewOpenCodeWork,
  previewOpenCodeWorkBatch,
  type StartTerminalFn,
} from './work-launch.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const actions = [
  'adapter.skill-discovery', 'adapter.skill-locations',
  'adapter.describe',
  'adapter.probe',
  'adapter.launch',
  'agent.files.list',
  'agent.files.read',
  'agent.files.save',
  'configuration.list',
  'configuration.read',
  'configuration.save',
  'configuration.application',
  'session.capture.list', 'session.capture.text',
  'session.snapshot.inspect',
  'session.snapshot.verify',
  'session.snapshot.read-messages',
  'session.snapshot.extract',
]
export async function callOpenCode(input: unknown, _dataDir?: string, environment: NodeJS.ProcessEnv = process.env) {
  if (!input || typeof input !== 'object') throw new Error('Invalid OpenCode adapter command')
  const envelope = input as Record<string, unknown>
  const command = (envelope.command ?? envelope) as Record<string, unknown>
  if (!command || typeof command !== 'object' || typeof command.action !== 'string') throw new Error('Invalid OpenCode adapter command')
  const actionName=command.action
  return configurationCommand(command, async delegating => {
  if (actionName.startsWith('adapter.')) {
    if (command.action === 'adapter.probe') checkProbe(command)
    else {
      const allowed = command.action === 'adapter.launch' ? ['action', 'id'] : ['action']
      if (Object.keys(command).some(key=>!allowed.includes(key)) || command.id!==undefined&&command.id!=='opencode') throw new Error('Invalid OpenCode adapter action')
    }
  }
  if (command.action === 'adapter.describe') {
    return {
      id: 'opencode',
      toolType: 'opencode',
      name: 'OpenCode',
      nativeSessions: true,
      workSessions: true,
      snapshotFormats: ['opencode-session-json'],
      captureMinVersion: verifiedOpenCodeMinVersion,
      sessionCapabilities: {
        capture: true,
        export: true,
        import: true,
        sessionIdFormat: 'opaque' as const,
        canonicalToolId: 'opencode',
        sessionEnvVars: ['OPENCODE_SESSION_ID'],
      },
      configurationCapabilities: { minVersion: verifiedOpenCodeMinVersion, applyCategories: ['skill', 'mcp'], applicationTargetKind: 'file' },
      uiBundleId: 'agent-adapter-opencode',
      actions,
    }
  }
  if (command.action === 'adapter.skill-locations') return { directory: join(openCodeDefaultConfigRoot(environment), 'skills'), depth: 2, projects: [{ relative: '.opencode/skills', depth: 2 }] }
  if (command.action === 'adapter.skill-discovery') {
    try { await resolveOpenCodeEntry(openCodeCommand(environment), environment); return { detected: true } }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { detected: false }; throw error }
  }
  if (command.action === 'adapter.probe') return await probeOpenCode(environment)
  if (command.action === 'adapter.launch') {
    const state = await probeOpenCode(environment)
    if (state.provider.health !== 'healthy' || !state.entry || !state.launch) throw new Error(state.provider.lastError ?? 'OpenCode is unavailable')
    const again = await probeOpenCode(environment)
    if (again.entry !== state.entry || again.target !== state.target || again.launch?.binding !== state.launch.binding || again.provider.version !== state.provider.version || again.provider.health !== 'healthy') throw new Error('OpenCode installation changed before launch')
    return { invocation: { command: state.launch.command, args: state.launch.args } }
  }
  if (actionName.startsWith('configuration.')) {
    const action = command.action
    const keys = action === 'configuration.list' ? ['action'] : action === 'configuration.read' ? ['action', 'binding', 'key'] : action === 'configuration.save' ? ['action', 'binding', 'key', 'content', 'expectedRevision'] : []
    if(command.cwd!==undefined){if(typeof command.cwd!=='string'||!isAbsolute(command.cwd))throw new Error('Invalid OpenCode working directory');keys.push('cwd')}
    if(command.category!==undefined){if(!['model','skill','mcp','hook','plugin'].includes(String(command.category)))throw new Error('Invalid OpenCode configuration category');keys.push('category')}
    if (!keys.length || Object.keys(command).sort().join(',') !== keys.sort().join(',')) throw new Error('Invalid OpenCode configuration command')
    const initial = await inspectOpenCodeFiles(environment, {nativeRoles: false})
    const release = action === 'configuration.save' ? await acquireFileLock(join(initial.root, '.teams-configuration.lock')) : undefined
    try {
      const inspected = action === 'configuration.save' ? await inspectOpenCodeFiles(environment, {nativeRoles: false}) : initial
      if (inspected.root !== initial.root || inspected.launchBinding !== initial.launchBinding || inspected.version !== initial.version) throw new Error('OpenCode installation changed during configuration inspection')
      const runtime = {target: {tool: 'opencode' as const}, ...inspected}, binding = configurationBinding(runtime, inspected.entry, inspected.entryTarget)+(command.cwd?'#'+encodeURIComponent(String(command.cwd)):'')
      if (action === 'configuration.list') {
        const state = await openCodeCategorySources(runtime,command.category as 'model'|'skill'|'mcp'|'hook'|'plugin'|undefined,{cwd:command.cwd as string|undefined,home:(process.platform==='win32'?openCodeEnvironmentValue(environment,'USERPROFILE'):openCodeEnvironmentValue(environment,'HOME'))??homedir()})
        return {configuration: {binding, root: runtime.root, version: runtime.version, files: state.files, resources: state.resources, model: state.model, hooks: state.hooks, diagnostics: state.diagnostics,...(command.category?{category:command.category}:{})}}
      }
      if (command.binding !== binding) throw new Error('OpenCode installation or configuration root changed; current draft retained')
      if (action === 'configuration.save' && !isVerifiedOpenCodeVersion(runtime.version)) throw new Error('OpenCode native configuration is read-only: this CLI version has not been verified')
      const checked = checkedAgentFiles({action: action === 'configuration.read' ? 'agent.files.read' : 'agent.files.save', target: runtime.target, key: command.key, ...(action === 'configuration.save' ? {content: command.content, expectedRevision: command.expectedRevision} : {})})
      if(isConfigurationSaveCommand(command))delegating()
      const sources = (value: Parameters<typeof openCodeCategorySources>[0]) => openCodeCategorySources(value,command.category as 'model'|'skill'|'mcp'|'hook'|'plugin'|undefined,{cwd:command.cwd as string|undefined,home:(process.platform==='win32'?openCodeEnvironmentValue(environment,'USERPROFILE'):openCodeEnvironmentValue(environment,'HOME'))??homedir()})
      const work = () => agentFiles(checked, runtime, sources, async () => {
        const latest = await inspectOpenCodeFiles(environment, {nativeRoles: false})
        if (configurationBinding({...runtime, ...latest}, latest.entry, latest.entryTarget)+(command.cwd?'#'+encodeURIComponent(String(command.cwd)):'') !== binding) throw new Error('OpenCode installation changed before configuration save')
      }, validateOpenCodeConfiguration)
      if (checked.action === 'agent.files.save') {
        const source = (await sources(runtime)).sources.find(item => item.document.key === checked.key)
        if (!source) throw new Error('OpenCode 用户配置来源已变化')
        if (source.document.format === 'json' || source.document.format === 'jsonc') return await withMcpNativeWrite('opencode', source.document.path, acquireFileLock, work, checked.content)
      }
      return await work()
    } finally { await release?.() }
  }
  if (actionName.startsWith('agent.files.')) {
    const checked = checkedAgentFiles(command)
    if (checked.target.tool !== 'opencode') throw new Error('OpenCode adapter does not own this target')
    const initial = await inspectOpenCodeFiles(environment, {nativeRoles: false})
    const release = checked.action === 'agent.files.save' ? await acquireFileLock(join(initial.root, '.teams-configuration.lock')) : undefined
    try {
      const inspected = checked.action === 'agent.files.save' ? await inspectOpenCodeFiles(environment, {nativeRoles: false}) : initial
      if (inspected.root !== initial.root || inspected.launchBinding !== initial.launchBinding) throw new Error('OpenCode installation changed during configuration inspection')
      const runtime = { target: checked.target, ...inspected }
      if (checked.action === 'agent.files.save' && !isVerifiedOpenCodeVersion(runtime.version)) throw new Error('OpenCode native Agent files are read-only: this CLI version has not been verified')
      const declarations=await openCodeSources(runtime)
      let nativeError:string|undefined
      if(checked.action==='agent.files.list'||!declarations.sources.some(source=>source.document.key===checked.key)){
        try{const native=await inspectOpenCodeFiles(environment,{initial:inspected});if(native.root!==runtime.root||native.version!==runtime.version||native.launchBinding!==runtime.launchBinding)throw new Error('OpenCode installation changed during Agent query');Object.assign(runtime,native)}
        catch(error){if(checked.action!=='agent.files.list')throw error;nativeError=error instanceof Error?error.message:String(error)}
      }
      if(isConfigurationSaveCommand(command))delegating()
      const work = () => agentFiles(checked, runtime, async value=>{const state=await openCodeSources(value);return {...state,...(nativeError?{diagnostics:[...state.diagnostics??[],nativeError]}:{})}},async()=>{
        const latest=await inspectOpenCodeFiles(environment,{nativeRoles:false})
        if(latest.root!==runtime.root||latest.version!==runtime.version||latest.launchBinding!==runtime.launchBinding)throw new Error('OpenCode installation changed before Agent save')
      })
      if (checked.action === 'agent.files.save') {
        const source = declarations.sources.find(item => item.document.key === checked.key)
        if (source?.document.format === 'json' || source?.document.format === 'jsonc') return await withMcpNativeWrite('opencode', source.document.path, acquireFileLock, work, checked.content)
      }
      return await work()
    } finally { await release?.() }
  }
  throw new Error('OpenCode adapter does not own this operation')
  })
}
function checkProbe(command: Record<string, unknown>) {
  if (Object.keys(command).some(key => !['action', 'refreshEnvironment', 'projection'].includes(key))
    || command.refreshEnvironment !== undefined && typeof command.refreshEnvironment !== 'boolean'
    || command.projection !== undefined && command.projection !== 'instances') throw new Error('Invalid OpenCode adapter action')
}
function requireCaptureVersion(version: string) {
  if (!isVerifiedOpenCodeVersion(version)) {
    throw new Error(`unsupported-capability: OpenCode CLI ${version} does not support session capture/export (requires >= ${verifiedOpenCodeMinVersion})`)
  }
}

export default function openCodeAdapter(
  ctx: Context,
  config?: ClientPluginConfig,
  environment = new AgentEnvironment(),
  startTerminal?: StartTerminalFn,
) {
  const rawDataDir = config?.dataDir ?? ''
  const workDataDir = rawDataDir && basename(rawDataDir) === 'data' && basename(dirname(rawDataDir)) === 'agent-adapter-opencode'
    ? join(dirname(dirname(rawDataDir)), 'agent-management', 'data')
    : rawDataDir
  let native:OpenCodeNativeSessions|undefined,binding:string|undefined,disposed=false
  const instanceProbe = new OpenCodeInstanceProbe()
  const exports = new OpenCodeSessionExports()
  const imports = rawDataDir ? new OpenCodeSessionImports(rawDataDir, workDataDir, startTerminal) : undefined
  ctx.effect(()=>async()=>{
    disposed = true
    instanceProbe.clear()
    await Promise.allSettled([imports?.dispose(), exports.close()])
    await native?.dispose()
    native=undefined
    binding=undefined
  })
  const busy = () => native?.hasActiveSessions() === true || imports?.hasActiveImports() === true
  const ensureNative = (
    state: Awaited<ReturnType<typeof probeOpenCode>>,
    env: NodeJS.ProcessEnv,
    generation: number,
  ): OpenCodeNativeSessions => {
    if (disposed) {
      throw new Error('OpenCode adapter is stopping')
    }
    if (state.provider.health !== 'healthy' || !state.launch || !state.entry || !state.target || !state.provider.version) {
      throw new Error(state.provider.lastError ?? 'OpenCode is unavailable')
    }
    const current = JSON.stringify([state.entry, state.target, state.launch.binding, state.provider.version, state.configRoot, generation])
    if (native && binding !== current) {
      throw new Error('OpenCode installation changed; unload before reconnecting')
    }
    native ??= new OpenCodeNativeSessions(state.launch.command, state.provider.version, state.launch.args, env, undefined, failed => {
      if (native !== failed) return
      instanceProbe.clear()
      native = undefined
      binding = undefined
    })
    binding = current
    return native
  }
  const call=async(input:unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller):Promise<unknown>=>{
    const envelope=input as any,raw=envelope?.command ?? envelope
    if (raw?.action === 'adapter.probe') checkProbe(raw)
    if(raw?.action==='adapter.probe'&&raw.refreshEnvironment===true&&environment.canRefresh){
      await environment.refresh(async candidate=>{
        if(busy())throw new AgentEnvironmentBusyError(`已读取新环境（${openCodeEnvironmentValue(candidate.env,'ICODE_OPENCODE_COMMAND')??'opencode'}）；请结束当前 OpenCode 会话后重新查找以应用`)
        await native?.dispose();native=undefined;binding=undefined
      },busy)
    }
    if(raw?.action==='adapter.describe')return await callOpenCode(input,config?.dataDir)

    if (typeof raw?.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
      if (caller?.componentId !== 'agent-management') {
        throw new Error('Session snapshot codec requires agent-management')
      }
      const checked = checkedSessionSnapshotCommand(raw)
      return ctx.observe.run('agent.opencode.snapshot', { componentId: 'agent-adapter-opencode', action: checked.action }, async operation => {
        let result: unknown
        if (checked.action === 'session.snapshot.inspect') {
          if (checked.owner.adapterId !== 'opencode') {
            throw new Error('unsupported-format: OpenCode adapter only inspects opencode snapshots')
          }
          result = await inspectOpenCodeSnapshot(checked.filePath)
        } else if (checked.action === 'session.snapshot.verify') {
          if (checked.format !== 'opencode-session-json') {
            throw new Error(`unsupported-format: OpenCode adapter does not own ${checked.format}`)
          }
          result = await verifyOpenCodeSnapshot(checked.filePath, checked.expected)
        } else if (checked.action === 'session.snapshot.read-messages') {
          if (checked.format !== 'opencode-session-json') {
            throw new Error(`unsupported-format: OpenCode adapter does not own ${checked.format}`)
          }
          result = await readOpenCodeSnapshotMessages(checked.filePath, checked.offset, checked.limit)
        } else {
          if (checked.format !== 'opencode-session-json') {
            throw new Error(`unsupported-format: OpenCode adapter does not own ${checked.format}`)
          }
          result = await extractOpenCodeSnapshot(checked.filePath, {
            ...(checked.eventCursor !== undefined ? { eventCursor: checked.eventCursor } : {}),
            ...(checked.turnCursor !== undefined ? { turnCursor: checked.turnCursor } : {}),
            ...(checked.maxEvents !== undefined ? { maxEvents: checked.maxEvents } : {}),
            ...(checked.maxTurns !== undefined ? { maxTurns: checked.maxTurns } : {}),
            ...(checked.skipEvents !== undefined ? { skipEvents: checked.skipEvents } : {}),
            ...(checked.skipTurns !== undefined ? { skipTurns: checked.skipTurns } : {}),
          })
        }
        operation.result({ outcome: 'completed' })
        return result
      })
    }

    return await configurationCommand(raw, async delegating => environment.use(async snapshot=>{
      if (raw?.action === 'session.capture.list' || raw?.action === 'session.capture.text') {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('OpenCode session capture requires agent-management')
        }
        const checked = checkedSessionCaptureCommand(raw)
        if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== 'opencode') {
          throw new Error('unsupported-capability: OpenCode adapter only lists opencode sessions')
        }
        const rawInstallation = envelope?.installation as OpenCodeWorkInstallation | undefined
        const state = await probeOpenCode(snapshot.env, instanceProbe)
        if (state.provider.health !== 'healthy' || !state.launch || !state.entry || !state.target || !state.provider.version) {
          throw new Error(state.provider.lastError ?? 'OpenCode is unavailable')
        }
        if (
          rawInstallation
          && (rawInstallation.id !== 'opencode'
            || (rawInstallation.entry && rawInstallation.entry !== state.entry)
            || (rawInstallation.target && rawInstallation.target !== state.target)
            || (rawInstallation.runtimeBindingDigest && rawInstallation.runtimeBindingDigest !== state.launch.binding)
            || (rawInstallation.version && rawInstallation.version !== state.provider.version)
            || (rawInstallation.configRoot && rawInstallation.configRoot !== state.configRoot))
        ) {
          throw new Error('OpenCode instance binding changed')
        }
        requireCaptureVersion(state.provider.version)
        const service = ensureNative(state, snapshot.env, snapshot.generation)
        if (checked.action === 'session.capture.text') return await captureOpenCodeText(service, checked)
        return ctx.observe.run('agent.opencode.capture', { componentId: 'agent-adapter-opencode', action: checked.action }, async operation => {
          const result = await listOpenCodeCaptureSessions(service, rawDataDir, checked)
          operation.result({ outcome: 'completed' })
          return result
        })
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.export.')) {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('OpenCode session export requires agent-management')
        }
        const callerKey = caller.componentId
        return ctx.observe.run('agent.opencode.export', { componentId: 'agent-adapter-opencode', action: raw.action }, async operation => {
          if (raw.action === 'session.export.read' || raw.action === 'session.export.close') {
            const result = await exports.call(callerKey, raw)
            operation.result({ outcome: 'completed' })
            return result
          }
          const rawInstallation = envelope?.installation as OpenCodeWorkInstallation | undefined
          const state = await probeOpenCode(snapshot.env)
          if (state.provider.health !== 'healthy' || !state.launch || !state.entry || !state.target || !state.provider.version) {
            throw new Error(state.provider.lastError ?? 'OpenCode is unavailable')
          }
          if (
            rawInstallation
            && (rawInstallation.id !== 'opencode'
              || (rawInstallation.entry && rawInstallation.entry !== state.entry)
              || (rawInstallation.target && rawInstallation.target !== state.target)
              || (rawInstallation.runtimeBindingDigest && rawInstallation.runtimeBindingDigest !== state.launch.binding)
              || (rawInstallation.version && rawInstallation.version !== state.provider.version)
              || (rawInstallation.configRoot && rawInstallation.configRoot !== state.configRoot))
          ) {
            throw new Error('OpenCode instance binding changed')
          }
          requireCaptureVersion(state.provider.version)
          const instanceId = rawInstallation?.id ?? 'opencode'
          const nativeOwner: SessionOwner = { adapterId: 'opencode', instanceId, environment: 'local' }
          const exported = await exports.call(callerKey, raw, {
            nativeOwner,
            getService: () => ensureNative(state, snapshot.env, snapshot.generation),
          })
          const result = raw.action === 'session.export.capabilities'
            ? { ...exported, source: { nativeOwner } }
            : exported
          operation.result({ outcome: 'completed' })
          return result
        })
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.import.')) {
        if (!imports || caller?.componentId !== 'agent-execution') {
          throw new Error('OpenCode native import requires its execution coordinator')
        }
        const rawInstallation = envelope?.installation as OpenCodeWorkInstallation | undefined
        const state = await probeOpenCode(snapshot.env)
        if (state.provider.health !== 'healthy' || !state.launch || !state.entry || !state.target || !state.provider.version) {
          throw new Error(state.provider.lastError ?? 'OpenCode is unavailable')
        }
        if (
          rawInstallation
          && (rawInstallation.id !== 'opencode'
            || (rawInstallation.entry && rawInstallation.entry !== state.entry)
            || (rawInstallation.target && rawInstallation.target !== state.target)
            || (rawInstallation.runtimeBindingDigest && rawInstallation.runtimeBindingDigest !== state.launch.binding)
            || (rawInstallation.version && rawInstallation.version !== state.provider.version)
            || (rawInstallation.configRoot && rawInstallation.configRoot !== state.configRoot))
        ) {
          throw new Error('OpenCode instance binding changed')
        }
        const checked: OpenCodeWorkInstallation = {
          id: rawInstallation?.id ?? 'opencode',
          kind: rawInstallation?.kind ?? 'cli',
          entry: state.entry,
          target: state.target,
          version: state.provider.version,
          configRoot: state.configRoot,
          runtimeBindingDigest: state.launch.binding,
          status: rawInstallation?.status ?? 'ready',
          launchCommand: state.launch.command,
          launchArgs: state.launch.args,
        }
        const expectedGeneration = snapshot.generation
        const expectedBinding = JSON.stringify([
          state.entry,
          state.target,
          state.launch.binding,
          state.provider.version,
          state.configRoot,
          expectedGeneration,
        ])
        return ctx.observe.run('agent.opencode.import', { componentId: 'agent-adapter-opencode', action: raw.action }, async operation => {
          const authEnv = raw.action === 'session.import.open'
            ? await resolveTeamsAuthEnvironment(callPlugin)
            : {}
          const mergedRuntimeEnv = {
            ...(environment.canRefresh ? snapshot.patch.set : {}),
            ...authEnv,
          }
          const result = raw.action === 'session.import.capabilities'
            ? await imports.capabilities(checked)
            : await imports.call(checked, raw.job as OpenCodeNativeImportJob, {
              withService: async <T>(work: (service: OpenCodeNativeSessions) => Promise<T>): Promise<T> =>
                await environment.use(async liveSnapshot => {
                  if (disposed) {
                    throw new Error('OpenCode adapter is stopping')
                  }
                  if (liveSnapshot.generation !== expectedGeneration) {
                    throw new Error('OpenCode environment changed during import; reload after probing the new environment')
                  }
                  const liveState = await probeOpenCode(liveSnapshot.env)
                  if (
                    liveState.provider.health !== 'healthy'
                    || !liveState.launch
                    || !liveState.entry
                    || !liveState.target
                    || !liveState.provider.version
                  ) {
                    throw new Error(liveState.provider.lastError ?? 'OpenCode is unavailable')
                  }
                  const liveBinding = JSON.stringify([
                    liveState.entry,
                    liveState.target,
                    liveState.launch.binding,
                    liveState.provider.version,
                    liveState.configRoot,
                    liveSnapshot.generation,
                  ])
                  if (liveBinding !== expectedBinding) {
                    throw new Error('OpenCode instance binding changed during import')
                  }
                  const service = ensureNative(liveState, liveSnapshot.env, liveSnapshot.generation)
                  return await work(service)
                }),
              ...(Object.keys(mergedRuntimeEnv).length ? { runtimeEnv: mergedRuntimeEnv } : {}),
              ...(environment.canRefresh && snapshot.patch.unset.length ? { unsetEnvironment: [...snapshot.patch.unset] } : {}),
            })
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if(raw?.action==='configuration.application'){
        const installation=envelope?.installation
        if(!installation||installation.id!=='opencode')throw new Error('A managed OpenCode instance is required')
        const request=<T>(command:Record<string,unknown>):Promise<T>=>{if(isConfigurationSaveCommand(command))delegating();return api.call({command,installation}) as Promise<T>}
        return await answerConfigurationApplication(openCodeConfigurationPort(request),raw)
      }
      if(typeof raw?.action==='string'&&(raw.action.startsWith('work.')||raw.action.startsWith('context.'))){
        const managementAllowed = [
          'work.preview',
          'work.capabilities',
          'work.defaults',
          'work.builtin.install',
          'work.builtin.inspect',
          'work.session.configuration',
          'work.session.directory',
          'work.session.resume',
        ]
        if(caller?.componentId!=='agent-execution'&&!(managementAllowed.includes(raw.action)&&caller?.componentId==='agent-management')){
          throw new Error('Interactive OpenCode launch requires the execution coordinator')
        }
        const rawInstallation=envelope?.installation as OpenCodeWorkInstallation | undefined
        const state=await probeOpenCode(snapshot.env)
        if(raw.action==='work.capabilities'){
          if(state.provider.health!=='healthy'||!state.launch||!state.entry||!state.target){
            return {status:'unsupported' as const,reason:state.provider.lastError??'OpenCode CLI 当前未就绪，请检查安装状态。'}
          }
          if(rawInstallation&&rawInstallation.status&&rawInstallation.status!=='ready'){
            return {status:'unsupported' as const,reason:'OpenCode CLI 当前未就绪，请检查模型配置或安装状态。'}
          }
          const checked:OpenCodeWorkInstallation={
            id:rawInstallation?.id??'opencode',
            kind:rawInstallation?.kind??'cli',
            entry:state.entry,
            target:state.target,
            version:state.provider.version,
            configRoot:rawInstallation?.configRoot??state.configRoot,
            runtimeBindingDigest:state.launch.binding,
            status:rawInstallation?.status??'ready',
            launchCommand:state.launch.command,
            launchArgs:state.launch.args,
          }
          return openCodeWorkLaunch(workDataDir,checked,raw,{environment:snapshot.env})
        }
        if(state.provider.health!=='healthy'||!state.launch||!state.entry||!state.target){
          throw new Error(state.provider.lastError??'OpenCode is unavailable')
        }
        if(rawInstallation&&(rawInstallation.id!=='opencode'
          ||rawInstallation.entry&&rawInstallation.entry!==state.entry
          ||rawInstallation.target&&rawInstallation.target!==state.target
          ||rawInstallation.runtimeBindingDigest&&rawInstallation.runtimeBindingDigest!==state.launch.binding
          ||rawInstallation.version&&rawInstallation.version!==state.provider.version
          ||rawInstallation.configRoot&&rawInstallation.configRoot!==state.configRoot)){
          throw new Error('OpenCode instance binding changed')
        }
        const checked:OpenCodeWorkInstallation={
          id:rawInstallation?.id??'opencode',
          kind:rawInstallation?.kind??'cli',
          entry:state.entry,
          target:state.target,
          version:state.provider.version,
          configRoot:state.configRoot,
          runtimeBindingDigest:state.launch.binding,
          status:rawInstallation?.status??'ready',
          launchCommand:state.launch.command,
          launchArgs:state.launch.args,
        }
        const withEphemeralNative=async<T>(work:(getNative:()=>OpenCodeNativeSessions)=>Promise<T>):Promise<T>=>{
          let ephemeral:OpenCodeNativeSessions|undefined
          const getNative=()=>{
            ephemeral ??=new OpenCodeNativeSessions(state.launch!.command,state.provider.version!,state.launch!.args,snapshot.env)
            return ephemeral
          }
          try{
            return await work(getNative)
          }finally{
            await ephemeral?.dispose()
          }
        }
        if(raw.action==='work.preview'){
          if(raw.natives!==undefined){
            if(!Array.isArray(raw.natives)||raw.natives.length>20)throw new Error('Invalid batch work preview fields')
            return withEphemeralNative(getNative=>previewOpenCodeWorkBatch(checked,raw.natives as Array<{sessionId:string;cwd:string}>,{environment:snapshot.env,getNative}))
          }
          return withEphemeralNative(getNative=>previewOpenCodeWork(checked,raw.native as {sessionId:string;cwd:string}|undefined,{environment:snapshot.env,getNative}))
        }
        if(raw.action==='work.session.directory'){
          return withEphemeralNative(getNative=>openCodeSavedSessionDirectory(checked,raw.sessionId as string,{environment:snapshot.env,getNative}))
        }
        if(raw.action==='work.session.configuration'){
          return withEphemeralNative(getNative=>openCodeSavedSessionConfiguration(checked,raw.native as {sessionId:string;cwd:string},{environment:snapshot.env,getNative}))
        }
        if(raw.action==='work.invocation.adopt'){
          if(!callPlugin||caller?.componentId!=='agent-execution')throw new Error('Invocation adoption requires the execution source owner')
          return withEphemeralNative(getNative=>adoptOpenCodeOriginalInvocation(workDataDir,checked,raw,()=>callPlugin('account-access',{action:'request-identity'}),{environment:snapshot.env,getNative}))
        }
        const action=raw.action
        return ctx.observe.run('agent.opencode.work',{componentId:'agent-adapter-opencode',action},async operation=>{
          const authEnv=['work.start','context.start','work.session.resume'].includes(action)
            ? await resolveTeamsAuthEnvironment(callPlugin)
            : {}
          const mergedRuntimeEnv={
            ...(environment.canRefresh?snapshot.patch.set:{}),
            ...authEnv,
          }
          const result=await withEphemeralNative(getNative=>openCodeWorkLaunch(workDataDir,checked,raw,{
            environment:snapshot.env,
            getNative,
            ...(Object.keys(mergedRuntimeEnv).length?{runtimeEnv:mergedRuntimeEnv}:{}),
            ...(environment.canRefresh&&snapshot.patch.unset.length?{unsetEnvironment:[...snapshot.patch.unset]}:{}),
          }))
          operation.result({outcome:'completed'})
          return result
        })
      }
      if(typeof raw?.action==='string'&&raw.action.startsWith('native.')){
        const command = checkedSessionCommand(raw), installation = envelope.installation
        const readOnly = ['native.capabilities', 'native.list', 'native.read', 'native.history', 'native.options'].includes(command.action)
        const state = await probeOpenCode(snapshot.env, readOnly ? instanceProbe : undefined)
        if(!installation||installation.id!=='opencode'||state.provider.health!=='healthy'||!state.launch||state.entry!==installation.entry||state.target!==installation.target||state.launch.binding!==installation.runtimeBindingDigest||state.provider.version!==installation.version||installation.configRoot!==state.configRoot)throw new Error('OpenCode instance binding changed')
        if (command.action === 'native.capabilities' && !native && !disposed) return { capabilities: openCodeSessionCapabilities }
        return await ensureNative(state, snapshot.env, snapshot.generation).call(command)
      }
      if (raw?.action === 'adapter.probe') {
        if (raw.projection !== 'instances' || raw.refreshEnvironment) instanceProbe.clear()
        return { ...await probeOpenCode(snapshot.env, instanceProbe), environment: { canRefresh: environment.canRefresh, generation: snapshot.generation, source: snapshot.source } }
      }
      if(isConfigurationSaveCommand(raw))delegating()
      const result = await callOpenCode(input,config?.dataDir,snapshot.env)
      if(raw?.action==='adapter.launch'){
        const authEnv=await resolveTeamsAuthEnvironment(callPlugin)
        const base=(result as {invocation:{command:string;args:string[];environment?:Record<string,string>;unsetEnvironment?:string[]}}).invocation
        const mergedEnvironment={
          ...(base.environment??{}),
          ...(environment.canRefresh?snapshot.patch.set:{}),
          ...authEnv,
        }
        const hasEnvironment=environment.canRefresh||Object.keys(mergedEnvironment).length>0
        return {
          invocation:{
            ...base,
            ...(hasEnvironment?{environment:mergedEnvironment}:{}),
            ...(environment.canRefresh?{unsetEnvironment:[...snapshot.patch.unset]}:{}),
          },
        }
      }
      return result
    }))
  }
  const api={ version, health: () => true, call: (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => ctx.observe.run('agent.adapter.opencode', {
    componentId: 'agent-adapter-opencode', version, 'component.role': 'client', 'release.id': `agent-adapter-opencode@${version}`, stateScope: 'process',
  }, () => call(input, callPlugin, caller)) }
  ctx.provide('agent-adapter-opencode', { ...api, call: observeNativeCalls('agent-adapter-opencode', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['OPENCODE_CONFIG_DIR'],
    dataDir: config?.dataDir, key: 'ICODE_OPENCODE_COMMAND', executable: 'opencode', busy, native: () => native,
    release: async () => {
      instanceProbe.clear()
      await native?.dispose(); native = undefined; binding = undefined
    },
  })) })
}
openCodeAdapter.inject = ['observe']
