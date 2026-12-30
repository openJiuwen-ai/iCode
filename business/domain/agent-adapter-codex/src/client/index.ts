// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { captureCodexText } from './session-snapshot.js'
import { analysisProcesses } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { resolveCodexProcessEnvironment } from './process-env.js'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { checkedNativeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-configuration'
import { codexConfigurationSources, codexSkillSources } from './configuration-files.js'
import { validateCodexConfiguration } from './configuration-validation.js'
import type { Context } from '@deepseek-ai/cordis'
import { lstat, mkdir } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import { withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedCommand, type CodexInstallation } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { configRoot, discoverCodex, inspectCodex, inspectCodexConfiguration, relocateCodex, type CodexCandidate } from './installation.js'
import { readManagedCodexInstances, selectExportCodexInstance } from './managed-instances.js'
import { codexEngine, codexCanConfigure } from '../shared/codex-capabilities.js'
import { configurationPath } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { runtimeContextKey } from '@icode-teams/plugin-sdk/node/local-terminal'
import { parse as parseToml } from 'smol-toml'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { savedConfiguration, loadingResult, checkedConfigurationChange, configurationCommand, isConfigurationSaveCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { refreshCodexMcp, type CodexRefreshTarget } from './configuration-refresh.js'
import { CodexConfigurationReader } from './configuration.js'
import { CodexChat } from './chat.js'
import { CodexNativeSessions } from './native-sessions.js'
import { checkedSessionCommand, object, type SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { sessionImportBaselineActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { codexSources, validateCodexSaved } from './agent-files.js'
import { codexAgentLayers } from './agent-discovery.js'
import { agentFiles } from '@icode-teams/plugin-sdk/node/configuration-files'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { semverAtLeast } from '@icode-teams/plugin-sdk/foundation/agent-runtime/verified-versions'
import { isVerifiedCodexVersion } from '../shared/verified-version.js'
import { codexConfigurationPort } from './ui/configuration-port.js'
import { locateCodexRollout, codexSessionsRoot, listCodexCaptureSessions } from './rollout-locator.js'
import { CodexSessionExports } from './session-export.js'
import { CodexSessionImports, codexSessionImportBaselineExportOwner, type CodexNativeImportJob } from './session-import.js'
import { extractCodexSnapshot, inspectCodexSnapshot, readCodexSnapshotMessages, verifyCodexSnapshot } from './session-snapshot.js'
import { checkedSessionCaptureBinding, checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { readCodexSessionBinding, resolveTeamsAuthEnvironment } from './session-invocation.js'
import {
  adoptCodexOriginalInvocation,
  CodexPreparations,
  codexSavedSessionConfiguration,
  codexSavedSessionDirectory,
  codexWorkLaunch,
  previewCodexWork,
  previewCodexWorkBatch,
} from './work-launch.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

const APP_EXPORT_RELOCATION_NEGATIVE_TTL_MS = 5 * 60_000

const MAX_BOUND_NATIVE_SESSIONS = 16

export default function codexAdapter(ctx: Context, config?: ClientPluginConfig) {
  const dataDir = config?.dataDir ?? ''
  const agentManagementDataDir = dataDir ? join(dirname(dirname(dataDir)), 'agent-management', 'data') : ''
  const sessions = new Map<string, CodexChat>()
  const native = new Map<string, { binding: string; service: CodexNativeSessions; callPluginRef: { current?: CallClientPlugin } }>()
  const boundNative = new Map<string, { bindingKey: string; installationBinding: string; service: CodexNativeSessions; callPluginRef: { current?: CallClientPlugin } }>()
  const exports = new CodexSessionExports()
  const imports = dataDir ? new CodexSessionImports(dataDir, agentManagementDataDir) : undefined
  const preparations = agentManagementDataDir ? new CodexPreparations(agentManagementDataDir) : undefined
  const analyses = analysisProcesses()
  ctx.effect(() => () => analyses.dispose())
  ctx.effect(() => async () => { await exports.close() })
  ctx.effect(() => async () => { await imports?.dispose() })
  ctx.effect(() => async () => { await preparations?.dispose() })
  ctx.effect(() => async () => {
    await Promise.all([
      ...[...native.values()].map(item => item.service.dispose()),
      ...[...boundNative.values()].map(item => item.service.dispose()),
    ])
    native.clear()
    boundNative.clear()
  })
  const sessionBindings = new Map<string, string>()
  const binding = (item: CodexInstallation) => runtimeContextKey({adapterId:'codex',kind:item.kind,entry:item.entry,target:item.target,version:item.version,configRoot:item.configRoot,engine:item.engine,installationIdentity:item.installationIdentity})
  const configurationReaders=new Map<string,CodexConfigurationReader>()
  const reader=(item:CodexInstallation)=>{const key=JSON.stringify([item.id,binding(item)]);let value=configurationReaders.get(key);if(!value){if(!item.configRoot||!codexEngine(item))throw new Error('Codex configuration root or engine is unavailable');value=new CodexConfigurationReader(codexEngine(item)!.entry,item.configRoot,codexEngine(item)!.version);configurationReaders.set(key,value)}return value}
  ctx.effect(()=>async()=>{await Promise.all([...configurationReaders.values()].map(value=>value.dispose()));configurationReaders.clear()})
  const verificationPending=new Map<string,Promise<Omit<CodexInstallation,'id'>>>()
  const appExportRelocations = new Map<string, { key: string; promise: Promise<CodexInstallation>; expiresAt?: number }>()
  ctx.effect(() => async () => { appExportRelocations.clear(); await Promise.all([...sessions.values()].map(session => session.dispose())); sessions.clear(); sessionBindings.clear() })

  const api = {
    version,
    health: () => true,
    async call(input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller) {
      if (!record(input)) throw new Error('Codex adapter request must be an object')
      const raw = record(input.command) ? input.command : input
      const captureRoot = input.captureRoot === undefined ? undefined : checkedSessionCaptureBinding(input.captureRoot)
      if (captureRoot && (caller?.componentId !== 'agent-management' || raw === input || input.installation !== undefined
        || captureRoot.format !== 'codex-rollout-jsonl' || captureRoot.owner.adapterId !== 'codex' || !isAbsolute(captureRoot.sessionsRoot))) {
        throw new Error('source-owner-changed: invalid Codex capture binding')
      }
      return configurationCommand(raw, async delegating => {
      if(raw.action==='configuration.invalidate'){
        if(Object.keys(raw).join(',')!=='action')throw new Error('Invalid Codex cache invalidation')
        for(const reader of configurationReaders.values())reader.invalidate()
        return {invalidated:true}
      }
      const readDeadline=Math.min(Date.now()+25_000,typeof input.deadlineMs==='number'?input.deadlineMs:Infinity)
      if (typeof raw.action === 'string' && raw.action.startsWith('adapter.')) {
        const allowed = raw.action === 'adapter.launch' ? ['action', 'id'] : raw.action === 'adapter.skill-discovery' ? ['action', 'entries'] : ['action']
        if (Object.keys(raw).some(key => !allowed.includes(key)) || raw.id !== undefined && typeof raw.id !== 'string') throw new Error('Invalid Codex adapter action')
      }
      let item = input.installation as CodexInstallation | undefined
      if(raw.action==='codex.relocate') { if(!item)throw new Error('Codex installation is required');return {installation:await relocateCodex(item)} }
      if (raw.action === 'adapter.skill-locations') {
        if (item && (!item.configRoot || !isAbsolute(item.configRoot))) throw new Error('无法确定该 Codex 实例的用户配置目录')
        return { directory: join(item ? item.configRoot! : configRoot(), 'skills'), depth: 1, projects: [] }
      }
      if (raw.action === 'adapter.skill-discovery') {
        if (raw.entries !== undefined && (!Array.isArray(raw.entries) || raw.entries.some(entry => !record(entry) || Object.keys(entry).sort().join(',') !== 'entry,kind' || entry.kind !== 'cli' && entry.kind !== 'app' || typeof entry.entry !== 'string' || !isAbsolute(entry.entry)))) throw new Error('Invalid Codex discovery entries')
        return { detected: (await discoverCodex(raw.entries as Array<Pick<CodexCandidate, 'kind' | 'entry'>> | undefined)).length > 0 }
      }
      const mutation=['config.native.save','agent.files.save'].includes(String(raw.action))
      const invalidate=async()=>{if(mutation&&item?.configRoot){const root=await configurationPath(item.configRoot);for(const [key,value] of configurationReaders){const other=JSON.parse(JSON.parse(key)[1]).configRoot;if(other&&await configurationPath(other)===root)value.invalidate()}}}
      await invalidate()
      try {
      const selected = async (id?: string) => {
        if (!item || !item.id || id && item.id !== id) throw new Error('Selected Codex installation is unavailable')
        const key=JSON.stringify([item.id,item.kind,binding(item)])
        const configuration=item.kind==='cli'&&['config.native.','agent.files.','codex.config','codex.skill.','work.','context.','session.import.'].some(prefix=>String(raw.action).startsWith(prefix))
        let verification=verificationPending.get(key)
        if(!configuration&&!verification){const current=inspectCodex(item.kind,item.entry,readDeadline).finally(()=>{if(verificationPending.get(key)===current)verificationPending.delete(key)});verification=current;verificationPending.set(key,current)}
        const checked = configuration?{...item,...await inspectCodexConfiguration(item.entry,readDeadline)}:await verification!
        const sameRoot=checked.configRoot===item.configRoot||!!checked.configRoot&&!!item.configRoot&&await configurationPath(checked.configRoot)===await configurationPath(item.configRoot)
        if (checked.target !== item.target || !sameRoot || checked.version !== item.version || JSON.stringify('engine' in checked?checked.engine:undefined)!==JSON.stringify(item.engine)) throw new Error('Codex target, version or configuration changed; inspect the installation again')
        if(checked.configRoot!==item.configRoot)item={...item,configRoot:checked.configRoot}
        return {...item,...checked} as CodexInstallation
      }
      if(raw.action==='configuration.refresh'){
        if(!item||!record(raw.read)||!['config.native.read','agent.files.read','configuration.application'].includes(String(raw.read.action))||raw.read.action==='configuration.application'&&raw.read.operation!=='read')throw new Error('Invalid Codex refresh target')
        const change=checkedConfigurationChange(raw.change)
        if(change.target.instance!==item.id)throw new Error('Codex refresh belongs to another installation')
        await selected(item.id)
        if(change.target.version&&change.target.version!==codexEngine(item)?.version)return loadingResult(change,'unconfirmed','保存后引擎版本变化；原加载核验停止')
        const read=async()=>{const value=await api.call({command:raw.read,installation:item,deadlineMs:readDeadline}) as {document?:{revision?:string}};return value.document?.revision}
        if(await read()!==change.revision)return loadingResult(change,'unconfirmed','配置已再次变化；原加载核验停止')
        const root=await configurationPath(item.configRoot!),targets:CodexRefreshTarget[]=[]
        for(const [id,session]of sessions){const value=sessionBindings.get(id);if(value&&await configurationPath(JSON.parse(value).configRoot)===root){const target=session.configurationTarget();if(target){const bound=JSON.parse(value);targets.push({...target,engineVersion:bound.engine?.version??bound.version})}}}
        for(const value of native.values())if(await configurationPath(JSON.parse(value.binding).configRoot)===root){const target=value.service.configurationTarget();if(target){const bound=JSON.parse(value.binding);targets.push({...target,engineVersion:bound.engine?.version??bound.version})}}
        for(const value of boundNative.values())if(await configurationPath(JSON.parse(value.installationBinding).configRoot)===root){const target=value.service.configurationTarget();if(target){const bound=JSON.parse(value.installationBinding);targets.push({...target,engineVersion:bound.engine?.version??bound.version})}}
        const scopes=change.affectedCategories??[change.category],results:typeof change[]=[]
        if(scopes.includes('mcp'))results.push(await refreshCodexMcp(change,codexEngine(item)!.version,targets,readDeadline))
        if(scopes.includes('skill')){await reader(item).read('skill',undefined,true,readDeadline);results.push(loadingResult(change,'unconfirmed','Skill 发现清单已刷新；会话注入本次内容尚未确认'))}
        if(scopes.some(scope=>!['mcp','skill'].includes(scope))||!results.length)results.push(loadingResult(change,'pending','新会话或下一次创建 Agent 时读取；已有会话显式参数保留'))
        const state=results.some(result=>result.state==='unconfirmed')?'unconfirmed':results.some(result=>result.state==='pending')?'pending':'verified'
        const loaded=loadingResult(change,state,results.map(result=>result.reason).join('；'),results.flatMap(result=>result.evidence))
        return await read()===change.revision?loaded:loadingResult(change,'unconfirmed','配置已再次变化；原加载核验停止')
      }
        if (raw.action === 'adapter.describe') {
          return {
            id: 'codex',
            toolType: 'codex',
            uiBundleId: 'agent-adapter-codex',
            name: 'Codex',
            nativeSessions: true,
            workSessions: true,
            workAnalysis: true,
            snapshotFormats: ['codex-rollout-jsonl'],
            sessionCapabilities: { capture: true, sessionsDirectory: 'sessions', export: true, import: true, sessionIdFormat: 'uuid', canonicalToolId: 'codex', sessionEnvVars: ['CODEX_THREAD_ID'] },
            configurationCapabilities: { minVersion: '0.155.1', requiresConfigRoot: true, versionLabel: 'engine' as const, applyCategories: ['skill', 'mcp'] },
            execution: { status: 'codex.session.status', send: 'codex.session.send', stop: 'codex.session.stop', reset: 'codex.session.reset' },
            actions: [
              'configuration.refresh', 'configuration.invalidate', 'adapter.skill-discovery', 'adapter.skill-locations',
              'config.native.list', 'config.native.read', 'config.native.save',
              'codex.discover', 'codex.inspect', 'codex.config', 'codex.config.category',
              'agent.files.list', 'agent.files.read', 'agent.files.save',
              'codex.session.status', 'codex.session.send', 'codex.session.stop', 'codex.session.reset',
              'configuration.application',
              'session.capture.list', 'session.capture.text',
              'session.snapshot.inspect', 'session.snapshot.verify', 'session.snapshot.read-messages', 'session.snapshot.extract',
            ],
            recordActions: { inspect: 'codex.inspect', discover: 'codex.discover' },
            capabilities: ['native.configuration', 'agent.run', 'project.edit'],
          }
        }

        if (raw.action === 'session.capture.list' || raw.action === 'session.capture.text') {
          if (caller?.componentId !== 'agent-management') throw new Error('Session capture requires agent-management')
          const checked = checkedSessionCaptureCommand(raw)
          if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== 'codex') {
            throw new Error('unsupported-capability: Codex adapter only lists codex capture sessions')
          }
          const envelopeInstallation = record(input.installation) ? input.installation as unknown as CodexInstallation : undefined
          if ((captureRoot?.owner.instanceId ?? envelopeInstallation?.id) !== checked.owner.instanceId) {
            throw new Error('source-owner-changed: Codex capture installation differs from requested owner')
          }
          const sessionsRoot = captureRoot?.sessionsRoot ?? (envelopeInstallation?.configRoot && codexSessionsRoot(envelopeInstallation.configRoot))
          if (!sessionsRoot) throw new Error('Codex session capture requires a bound sessions directory')
          if (checked.action === 'session.capture.text') return await captureCodexText(await locateCodexRollout(sessionsRoot, checked.sessionId), checked)
          return ctx.observe.run('agent.codex.capture', { componentId: 'agent-adapter-codex', action: checked.action }, async operation => {
            const result = await listCodexCaptureSessions(sessionsRoot, {
              ...(checked.cursor !== undefined ? { cursor: checked.cursor } : {}),
              ...(checked.limit !== undefined ? { limit: checked.limit } : {}),
              ...(checked.modifiedAfterMs !== undefined ? { modifiedAfterMs: checked.modifiedAfterMs } : {}),
              ...(checked.targetSessionIds !== undefined ? { targetSessionIds: checked.targetSessionIds } : {}),
            })
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (typeof raw.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
          if (caller?.componentId !== 'agent-management') throw new Error('Session snapshot codec requires agent-management')
          const checked = checkedSessionSnapshotCommand(raw)
          return ctx.observe.run('agent.codex.snapshot', { componentId: 'agent-adapter-codex', action: checked.action }, async operation => {
            let result: unknown
            if (checked.action === 'session.snapshot.inspect') {
              if (checked.owner.adapterId !== 'codex') throw new Error('unsupported-format: Codex adapter only inspects codex snapshots')
              result = await inspectCodexSnapshot(checked.filePath)
            } else if (checked.action === 'session.snapshot.verify') {
              if (checked.format !== 'codex-rollout-jsonl') throw new Error(`unsupported-format: Codex adapter does not own ${checked.format}`)
              result = await verifyCodexSnapshot(checked.filePath, checked.expected)
            } else if (checked.action === 'session.snapshot.read-messages') {
              if (checked.format !== 'codex-rollout-jsonl') throw new Error(`unsupported-format: Codex adapter does not own ${checked.format}`)
              result = await readCodexSnapshotMessages(checked.filePath, checked.offset, checked.limit)
            } else {
              if (checked.format !== 'codex-rollout-jsonl') throw new Error(`unsupported-format: Codex adapter does not own ${checked.format}`)
              result = await extractCodexSnapshot(checked.filePath, {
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

        if (typeof raw.action === 'string' && raw.action.startsWith('session.export.')) {
          const fromAgentManagement = caller?.componentId === 'agent-management'
          const fromSessionPeer = (caller?.componentId === 'data-platform' || caller?.componentId === 'session-management') && !('command' in input)
          if (!fromAgentManagement && !fromSessionPeer) {
            throw new Error('Codex session export requires agent-management or a declared session peer')
          }
          const instanceId = fromAgentManagement ? input.exportInstanceId : undefined
          if (captureRoot && instanceId !== captureRoot.owner.instanceId) throw new Error('source-owner-changed: Codex capture owner mismatch')
          const callerKey = typeof instanceId === 'string' ? `agent-management:${instanceId}` : caller!.componentId
          return ctx.observe.run('agent.codex.export', { componentId: 'agent-adapter-codex', action: raw.action }, async operation => {
            if (raw.action === 'session.export.read' || raw.action === 'session.export.close') {
              const result = await exports.call(callerKey, '', raw)
              operation.result({ outcome: 'completed' })
              return result
            }
            if (captureRoot) {
              const { owner: nativeOwner, sessionsRoot } = captureRoot
              const exported = await exports.call(callerKey, sessionsRoot, raw, nativeOwner)
              operation.result({ outcome: 'completed' })
              return raw.action === 'session.export.capabilities' ? { ...exported, source: { nativeOwner, sessionsRoot } } : exported
            }
            const envelopeInstallation = record(input.installation) ? input.installation as unknown as CodexInstallation : undefined
            const managed = agentManagementDataDir ? await readManagedCodexInstances(agentManagementDataDir) : []
            const expectedOwner = record(raw.expectedOwner) ? raw.expectedOwner : undefined
            const expectedInstanceId = expectedOwner && typeof expectedOwner.instanceId === 'string'
              ? expectedOwner.instanceId
              : envelopeInstallation && typeof envelopeInstallation.id === 'string'
                ? envelopeInstallation.id
                : undefined
            let targetInstance = selectExportCodexInstance(managed, expectedInstanceId) ?? envelopeInstallation
            if (targetInstance && targetInstance.kind === 'app' && !targetInstance.configRoot) {
              const key = JSON.stringify([targetInstance.entry, targetInstance.target, targetInstance.version ?? '', targetInstance.checkedAt])
              const existing = appExportRelocations.get(targetInstance.id)
              const reusable = existing && existing.key === key && (existing.expiresAt === undefined || Date.now() < existing.expiresAt)
              let entry = reusable ? existing : undefined
              if (!entry) {
                const candidate = targetInstance
                const recordEntry: { key: string; promise: Promise<CodexInstallation>; expiresAt?: number } = {
                  key,
                  promise: relocateCodex(candidate, readDeadline).then(relocated => {
                    if (!relocated.configRoot && appExportRelocations.get(candidate.id) === recordEntry) {
                      recordEntry.expiresAt = Date.now() + APP_EXPORT_RELOCATION_NEGATIVE_TTL_MS
                    }
                    return relocated
                  }, error => {
                    if (appExportRelocations.get(candidate.id) === recordEntry) appExportRelocations.delete(candidate.id)
                    throw error
                  }),
                }
                appExportRelocations.set(candidate.id, recordEntry)
                entry = recordEntry
              }
              targetInstance = await entry.promise
            }
            if (!targetInstance || !targetInstance.configRoot) {
              throw new Error('Codex session export requires an adopted Codex CLI or Codex App installation')
            }
            const sessionsRoot = codexSessionsRoot(targetInstance.configRoot)
            const nativeOwner: SessionOwner = { adapterId: 'codex', instanceId: targetInstance.id, environment: 'local' }
            const exported = await exports.call(callerKey, sessionsRoot, raw, nativeOwner)
            const result = raw.action === 'session.export.capabilities' ? { ...exported, source: { nativeOwner, sessionsRoot } } : exported
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (typeof raw.action === 'string' && (sessionImportBaselineActions as readonly string[]).includes(raw.action)) {
          if (!imports || caller?.componentId !== 'agent-execution') {
            throw new Error('Codex native baseline requires its execution coordinator')
          }
          const opening = raw.action === 'session.import.baseline.open'
          const authority = object(raw.authority) as unknown as SessionImportReceipt['authority']
          const owner = object(raw.owner) as unknown as SessionOwner
          const exportOwner = codexSessionImportBaselineExportOwner(authority, owner)
          return ctx.observe.run('agent.codex.import.baseline', { componentId: 'agent-adapter-codex', action: raw.action }, async operation => {
            let result: unknown
            if (opening) {
              const checked = await selected(owner.instanceId)
              result = await imports.openBaseline(checked, authority, raw.nativeSessionId as string, exports)
            } else {
              result = await exports.call(exportOwner, '', {
                action: raw.action === 'session.import.baseline.read' ? 'session.export.read' : 'session.export.close',
                handle: raw.handle,
                ...(raw.action === 'session.import.baseline.read' ? { offset: raw.offset } : {}),
              })
            }
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (typeof raw.action === 'string' && raw.action.startsWith('session.import.')) {
          if (!imports || caller?.componentId !== 'agent-execution') {
            throw new Error('Codex native import requires its execution coordinator')
          }
          const checked = await selected()
          return ctx.observe.run('agent.codex.import', { componentId: 'agent-adapter-codex', action: raw.action }, async operation => {
            const authEnv = raw.action === 'session.import.open'
              ? await resolveTeamsAuthEnvironment(callPlugin)
              : undefined
            const result = raw.action === 'session.import.capabilities'
              ? await imports.capabilities(checked)
              : await imports.call(checked, raw.job as CodexNativeImportJob, authEnv && Object.keys(authEnv).length ? authEnv : undefined)
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (typeof raw.action === 'string' && (raw.action.startsWith('work.') || raw.action.startsWith('context.'))) {
          const managementAllowed = ['work.analysis.run', 'work.preview', 'work.capabilities', 'work.defaults', 'work.builtin.install', 'work.builtin.inspect', 'work.session.configuration', 'work.session.directory', 'work.session.resume']
          if (caller?.componentId !== 'agent-execution' && !(managementAllowed.includes(raw.action) && caller?.componentId === 'agent-management')) {
            throw new Error('Interactive Codex launch requires the execution coordinator')
          }
          if (raw.action === 'work.capabilities' && item && item.kind === 'cli' && (item.status !== 'ready' || !item.configRoot)) {
            return item.status !== 'ready'
              ? { status: 'unsupported' as const, reason: 'Codex CLI 当前未就绪，请检查模型配置或登录状态。' }
              : { status: 'unsupported' as const, reason: 'Codex CLI 配置目录不可用，请重新检测安装。' }
          }
          const checked = await selected()
        if (raw.action === 'work.analysis.run') {
          if (caller?.componentId !== 'agent-management') throw new Error('Analysis requires Agent management')
          const {cwd,model,prompt,review}=raw
          if(typeof cwd!=='string'||typeof model!=='string'||typeof prompt!=='string'||typeof review!=='string') throw new Error('Invalid analysis')
          if(checked.kind!=='cli'||!checked.configRoot) throw new Error('Codex CLI configuration required')
          const env={...await resolveCodexProcessEnvironment(undefined, { configRoot: checked.configRoot }),CODEX_HOME:checked.configRoot,...await resolveTeamsAuthEnvironment(callPlugin)}
          return analyses.run(cwd, execute => execute(checked.entry,[
            'exec','--skip-git-repo-check','--sandbox','read-only','--ephemeral','--model',model,'-C',cwd,prompt+'\n'+review
          ], env))
        }
          if (raw.action === 'work.preview') {
            if (raw.natives !== undefined) {
              if (!Array.isArray(raw.natives) || raw.natives.length > 20) throw new Error('Invalid batch work preview fields')
              return previewCodexWorkBatch(checked, raw.natives as Array<{ sessionId: string; cwd: string }>, agentManagementDataDir)
            }
            return previewCodexWork(checked, raw.native as { sessionId: string; cwd: string } | undefined, agentManagementDataDir)
          }
          if (raw.action === 'work.session.directory') {
            return codexSavedSessionDirectory(checked, raw.sessionId as string)
          }
          if (raw.action === 'work.session.configuration') {
            return codexSavedSessionConfiguration(checked, raw.native as { sessionId: string; cwd: string }, {
              dataDir: agentManagementDataDir,
              returnToTerminal: raw.returnToTerminal === true,
            })
          }
          if (raw.action === 'work.invocation.adopt') {
            if (!callPlugin || caller?.componentId !== 'agent-execution') throw new Error('Invocation adoption requires the execution source owner')
            return adoptCodexOriginalInvocation(agentManagementDataDir, checked, raw, () => callPlugin('account-access', { action: 'request-identity' }))
          }
          const action = raw.action
          return ctx.observe.run('agent.codex.work', { componentId: 'agent-adapter-codex', action }, async operation => {
            const runtimeEnv = [
              'work.start',
              'context.start',
              'work.session.resume',
              'work.bootstrap.open',
              'work.bootstrap.direct-open',
              'work.bootstrap.review',
            ].includes(action)
              ? await resolveTeamsAuthEnvironment(callPlugin)
              : undefined
            const result = await codexWorkLaunch(
              agentManagementDataDir,
              checked,
              raw,
              runtimeEnv && Object.keys(runtimeEnv).length ? runtimeEnv : undefined,
              callPlugin,
              preparations,
            )
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (raw.action === 'configuration.application') {
          if (!item || typeof item.id !== 'string') throw new Error('Selected Codex installation is unavailable')
          const request = <T>(command: Record<string, unknown>): Promise<T> => {if(isConfigurationSaveCommand(command))delegating();return api.call({ command, installation: item }) as Promise<T>}
          return await answerConfigurationApplication(codexConfigurationPort(item.id, request), raw)
        }

        if (typeof raw.action === 'string' && raw.action.startsWith('native.')) {
          const command = checkedSessionCommand(raw)
          if (!item || !codexCanConfigure(item) || !item.configRoot) throw new Error('A managed Codex engine is required')
          const checked = await selected(item.id)
          const currentBinding = binding(checked)
          const sessionKey = command.sessionId ? `${checked.id}:${command.sessionId}` : undefined
          let service: CodexNativeSessions | undefined
          let newlyBoundKey: string | undefined
          if (command.action === 'native.resume' && command.sessionId && agentManagementDataDir) {
            const stored = await readCodexSessionBinding(agentManagementDataDir, checked, {
              sessionId: command.sessionId,
              ...(command.cwd ? { cwd: command.cwd } : {}),
            })
            if (stored?.invocation && Object.keys(stored.invocation).length > 0) {
              const bindingKey = JSON.stringify([currentBinding, stored.invocation])
              const existingBound = boundNative.get(sessionKey!)
              if (existingBound && existingBound.bindingKey !== bindingKey) {
                await existingBound.service.dispose()
                boundNative.delete(sessionKey!)
              }
              const activeBound = boundNative.get(sessionKey!)
              if (activeBound) {
                if (callPlugin) activeBound.callPluginRef.current = callPlugin
                boundNative.delete(sessionKey!)
                boundNative.set(sessionKey!, activeBound)
                service = activeBound.service
              } else {
                while (boundNative.size >= MAX_BOUND_NATIVE_SESSIONS) {
                  let evictedKey: string | undefined
                  for (const [candidateKey, candidate] of boundNative.entries()) {
                    if (!candidate.service.isActive()) {
                      evictedKey = candidateKey
                      break
                    }
                  }
                  if (!evictedKey) {
                    throw new Error(`Codex bound native session limit reached (max ${MAX_BOUND_NATIVE_SESSIONS} active sessions); finish or delete an active session before resuming another`)
                  }
                  const evicted = boundNative.get(evictedKey)!
                  boundNative.delete(evictedKey)
                  await evicted.service.dispose()
                }
                const callPluginRef: { current?: CallClientPlugin } = { current: callPlugin }
                service = new CodexNativeSessions({
                  entry: codexEngine(checked)!.entry,
                  configRoot: checked.configRoot!,
                  version: codexEngine(checked)!.version,
                  environment: stored.invocation,
                  resolveEnv: () => resolveTeamsAuthEnvironment(callPluginRef.current),
                })
                boundNative.set(sessionKey!, { bindingKey, installationBinding: currentBinding, service, callPluginRef })
                newlyBoundKey = sessionKey!
              }
            } else if (sessionKey && boundNative.has(sessionKey)) {
              const staleBound = boundNative.get(sessionKey)!
              boundNative.delete(sessionKey)
              await staleBound.service.dispose()
            }
          } else if (sessionKey && boundNative.has(sessionKey)) {
            const existingBound = boundNative.get(sessionKey)!
            if (existingBound.installationBinding !== currentBinding) {
              boundNative.delete(sessionKey)
              await existingBound.service.dispose()
              throw new Error('Codex instance binding changed; unload the adapter before reconnecting')
            }
            if (callPlugin) existingBound.callPluginRef.current = callPlugin
            boundNative.delete(sessionKey)
            boundNative.set(sessionKey, existingBound)
            service = existingBound.service
          }
          if (!service) {
            const previous = native.get(checked.id)
            if (previous && previous.binding !== currentBinding) throw new Error('Codex instance binding changed; unload the adapter before reconnecting')
            if (previous) {
              if (callPlugin) previous.callPluginRef.current = callPlugin
              service = previous.service
            } else {
              const callPluginRef: { current?: CallClientPlugin } = { current: callPlugin }
              service = new CodexNativeSessions({
                entry: codexEngine(checked)!.entry,
                configRoot: checked.configRoot!,
                version: codexEngine(checked)!.version,
                resolveEnv: () => resolveTeamsAuthEnvironment(callPluginRef.current),
              })
              native.set(checked.id, { binding: currentBinding, service, callPluginRef })
            }
          }
          return await ctx.observe.run('agent.codex.native', { componentId: 'agent-adapter-codex', action: command.action, instanceId: checked.id }, async operation => {
            let result: unknown
            try {
              result = await service.call(command)
            } catch (error) {
              if (newlyBoundKey && boundNative.get(newlyBoundKey)?.service === service) {
                boundNative.delete(newlyBoundKey)
                await service.dispose()
              }
              throw error
            }
            if (command.action === 'native.delete' && sessionKey && boundNative.has(sessionKey)) {
              const deletedBound = boundNative.get(sessionKey)!
              boundNative.delete(sessionKey)
              await deletedBound.service.dispose()
            }
            operation.result({ outcome: 'completed' })
            return result
          })
        }

        if (raw.action === 'adapter.probe') {
          const candidates = await discoverCodex()
          return { provider: { id: 'codex', name: 'Codex', icon: 'terminal', detected: candidates.length > 0, health: candidates.length ? 'healthy' : 'unavailable', capabilities: ['native.configuration', 'agent.run', 'project.edit'] }, candidates }
        }

        if (raw.action === 'adapter.launch') {
          const checked = await selected(raw.id as string | undefined)
          const env = {
            ...(checked.configRoot ? { CODEX_HOME: checked.configRoot } : {}),
            ...(await resolveTeamsAuthEnvironment(callPlugin)),
          }
          return {
            invocation: {
              kind: checked.kind,
              command: checked.entry,
              args: [],
              ...(Object.keys(env).length ? { environment: env } : {}),
            },
          }
        }

      const withConfigLock = async <T>(configRoot: string, write: boolean, work: () => Promise<T>): Promise<T> => {
        if (write) await mkdir(configRoot, { recursive: true, mode: 0o700 })
        let rootExists = false
        try {
          const info = await lstat(configRoot)
          if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Codex configuration root must be a regular directory')
          rootExists = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (!rootExists || !write) {if(write)delegating();return await work()}
        const release = await acquireFileLock(join(configRoot, '.teams-configuration.lock'))
        let result:T, before:string|undefined
        try { before=await readBoundedFile(join(configRoot,'config.toml'))
          delegating()
          result=raw.action==='config.native.save' && raw.key==='user_config' && typeof raw.content==='string'
            ? await withMcpNativeWrite('codex', join(configRoot,'config.toml'), acquireFileLock, work, raw.content)
            : await work() } finally { await release() }
        const saved=result as {saved?:boolean;document?:{path:string;revision:string;content:string;change?:import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationChange}}
        if(saved.saved&&saved.document){
          const document=saved.document
          let change=savedConfiguration({tool:'codex',instance:item!.id,entry:codexEngine(item!)!.entry,target:codexEngine(item!)!.target,version:codexEngine(item!)!.version,configRoot,scope:'user'},raw.action==='agent.files.save'?'agent':'model',document.revision)
          try {
            const old=parseToml(before??''),next=parseToml(raw.action==='config.native.save'?document.content:before??'')
            const keys=[...new Set([...Object.keys(old),...Object.keys(next)])].filter(key=>JSON.stringify(old[key])!==JSON.stringify(next[key]))
            const category=raw.action==='agent.files.save'?'agent':keys.length&&keys.every(key=>key==='mcp_servers')?'mcp':keys.length&&keys.every(key=>key==='skills')?'skill':'model'
            change.category=category
            change.affectedCategories=[...new Set(keys.map(key=>key==='mcp_servers'?'mcp' as const:key==='skills'?'skill' as const:key==='agents'?'agent' as const:'model' as const))]
            if(raw.action==='agent.files.save')change.affectedCategories=['agent']
            change={...change,phase:'checking',reason:'文件已保存并回读；后台加载核验尚未完成'}
          }catch(error){change=loadingResult(change,'unconfirmed',`保存成功，刷新或核验失败：${error instanceof Error?error.message:String(error)}`)}
          document.change={...change,path:document.path}
        }
        return result
      }
        if (typeof raw.action === 'string' && raw.action.startsWith('config.native.')) {
          const command = checkedNativeConfiguration(raw)
          if (!command.id) throw new Error('Codex native configuration requires an installation ID')
          await selected(command.id)
          if (!codexCanConfigure(item!) || !item!.configRoot || !codexEngine(item!)?.version) throw new Error('Codex CLI configuration is unavailable for this installation')
          if (command.action === 'config.native.save' && !isVerifiedCodexVersion(codexEngine(item!)?.version)) throw new Error('Codex native configuration is read-only: this CLI version has not been verified')
          if (command.key?.startsWith('skill_')) {
            if (command.action !== 'config.native.read') throw new Error('Discovered Codex Skill sources are read-only in this adapter')
            const summary = await reader(item!).read('skill', command.cwd, false, readDeadline)
            if (!summary.skills) throw new Error('Codex native Skill inventory is unavailable')
            const state = await codexSkillSources({ root: item!.configRoot, nativeSkills: summary.skills, cwd: command.cwd, selectedKey: command.key })
            const source = state.sources.find(value => value.document.key === command.key)
            if (!source) throw new Error('Codex Skill source is no longer in the native inventory')
            return { document: source.document }
          }
          const configRoot = item!.configRoot, itemVersion = codexEngine(item!)!.version, commandId = command.id
          return await withConfigLock(configRoot, command.action === 'config.native.save', () =>
            agentFiles({ ...command, action: command.action.replace('config.native.', 'agent.files.'), target: { tool: 'codex', id: commandId } } as import('@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract').AgentFileCommand, { target: { tool: 'codex', id: commandId }, root: configRoot, version: itemVersion }, codexConfigurationSources, undefined, (_document, content) => validateCodexConfiguration(content)),
          )
        }

        const command = checkedCommand(raw)
        if (command.action === 'codex.discover') return { candidates: await discoverCodex() }
        if (command.action === 'codex.inspect') return { inspection: await inspectCodex(command.kind, command.entry, readDeadline) }
        if (command.action === 'codex.config' || command.action === 'codex.config.category') {
          await selected(command.id)
          if (!codexCanConfigure(item!) || !item!.configRoot) throw new Error('Codex CLI configuration is unavailable for this installation')
          return { configuration: command.action === 'codex.config.category' ? await reader(item!).read(command.category, command.cwd, command.fresh === true, readDeadline) : await reader(item!).read(undefined, undefined, false, readDeadline) }
        }
        if (command.action === 'agent.files.list' || command.action === 'agent.files.read' || command.action === 'agent.files.save') {
          if (command.target.tool !== 'codex') throw new Error('Codex adapter owns only Codex native files')
          await selected(command.target.id)
          if (command.target.tool !== 'codex' || !codexCanConfigure(item!) || !item!.configRoot || !codexEngine(item!)?.version) throw new Error('This Codex installation does not expose native Agent files')
          if (command.action === 'agent.files.save' && !isVerifiedCodexVersion(codexEngine(item!)?.version)) throw new Error('Codex native Agent files are read-only: this CLI version has not been verified')
          const nativeAgentLayers = semverAtLeast(codexEngine(item!)?.version, '0.161.0') && command.action !== 'agent.files.save' ? await codexAgentLayers(codexEngine(item!)!.entry, item!.configRoot, command.cwd, readDeadline, () => reader(item!).layers(command.cwd, readDeadline, command.fresh === true)) : undefined
          const configRoot = item!.configRoot, itemVersion = codexEngine(item!)!.version
          return await withConfigLock(configRoot, command.action === 'agent.files.save', () =>
            agentFiles(command, { target: command.target, root: configRoot, version: itemVersion, nativeAgentLayers }, codexSources, validateCodexSaved),
          )
        }
        if (command.action === 'codex.session.status') {
          await selected(command.id)
          if (sessions.has(command.id) && sessionBindings.get(command.id) !== binding(item!)) throw new Error('Codex session installation changed; reset the session before continuing')
          return { chat: sessions.get(command.id)?.snapshot() ?? { status: 'idle', installationId: command.id, messages: [] } }
        }
        if (command.action === 'codex.session.send') {
          const checked = await selected(command.id)
          if (!codexCanConfigure(item!) || !item!.configRoot || checked.status !== 'ready' && item!.kind !== 'app') throw new Error('Selected Codex engine is not ready for a Teams session')
          if (sessions.has(command.id) && sessionBindings.get(command.id) !== binding(item!)) throw new Error('Codex session installation changed; reset the session before continuing')
          let session = sessions.get(command.id)
          if (!session) { session = new CodexChat({ id: command.id, entry: codexEngine(item!)!.entry, configRoot: item!.configRoot }); sessions.set(command.id, session); sessionBindings.set(command.id, binding(item!)) }
          void session.send(command.message).catch(error => ctx.logger('agent-adapter-codex').error('Codex session failed: %s', error instanceof Error ? error.message : String(error)))
          return { chat: session.snapshot() }
        }
        if (command.action === 'codex.session.stop') {
          const session = sessions.get(command.id)
          if (!session) throw new Error('Codex session is not active')
          return { chat: await session.stop() }
        }
        if (command.action === 'codex.session.reset') {
          const session = sessions.get(command.id)
          if (session) { await session.dispose(); sessions.delete(command.id); sessionBindings.delete(command.id) }
          return { chat: { status: 'idle', installationId: command.id, messages: [] } }
        }
        throw new Error('Codex adapter does not own this operation')
      } finally { await invalidate() }
      })
    },
  }
  ctx.provide('agent-adapter-codex', { ...api, call: observeNativeCalls('agent-adapter-codex', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['ICODE_CODEX_COMMAND', 'CODEX_HOME'],
  })) })
}
codexAdapter.inject = ['observe']
