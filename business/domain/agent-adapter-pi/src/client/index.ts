// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { capturePiText } from './session-snapshot.js'
import { configurationCommand, isConfigurationSaveCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { mkdir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { runtimeContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import { checkedNativeConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-configuration'
import { agentFiles } from '@icode-teams/plugin-sdk/node/configuration-files'
import { checkedDirectory } from '@icode-teams/plugin-sdk/node/configuration-files'
import { piConfigurationRoot, piConfigurationSources, validatePiConfiguration } from './configuration-files.js'
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { checkedCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import { resolvePiCommand } from '../shared/pi-command.js'
import { piInvocation, piVersionProbe, piProbeFailure, requirePiVersion, type PiInvocation } from './probe.js'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readPiConfiguration } from './configuration.js'
import { PiChat } from './chat.js'
import { PiNativeSessions } from './native-sessions.js'
import { checkedSessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedPiVersion } from '../shared/verified-version.js'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { terminalWork } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { createPiProjectSession, isPiUuid, readPiSessionHeader, locatePiSessionFile, listPiCaptureSessions, piSessionsRoot } from './session-locator.js'
import { PiSessionExports } from './session-export.js'
import { extractPiSnapshot, inspectPiSnapshot, readPiSnapshotMessages, verifyPiSnapshot } from './session-snapshot.js'
import { piConfigurationPort } from './ui/configuration-port.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
export default function piAdapter(ctx: Context, _config?: ClientPluginConfig, environment = new AgentEnvironment()) {
  const revisions = new Map<string,{native:string;visible:string;binding:string}>()
  let native:PiNativeSessions|undefined,nativeBinding:string|undefined
  let nativeVersion: string | undefined
  ctx.effect(()=>async()=>{await native?.dispose();native=undefined})
  let session: PiChat | undefined
  let sessionBinding: string | undefined
  const exports = new PiSessionExports()
  ctx.effect(() => async () => { await exports.close() })
  ctx.effect(() => async () => { await session?.dispose(); session = undefined; sessionBinding = undefined })
  const inspectVersion = piVersionProbe(ctx.observe)
  const busy = () => Boolean(native?.hasActiveSessions() || session && !['stopped','error'].includes(session.snapshot().status) && session.snapshot().messages.length)
  const api = {
    version, health: () => true,
    async call(input: unknown, _callPlugin?: CallClientPlugin, caller?: ClientPluginCaller) {
      if (!record(input)) throw new Error('Pi adapter request must be an object')
      const raw = record(input.command) ? input.command : input
      if (typeof raw.action === 'string' && raw.action.startsWith('adapter.')) {
        const allowed = raw.action === 'adapter.launch' ? ['action', 'id'] : raw.action === 'adapter.probe' ? ['action','refreshEnvironment'] : ['action']
        if (Object.keys(raw).some(key => !allowed.includes(key)) || raw.id !== undefined && typeof raw.id !== 'string' || raw.refreshEnvironment !== undefined && typeof raw.refreshEnvironment !== 'boolean') throw new Error('Invalid Pi adapter action')
      }
      if (raw.action === 'adapter.probe' && raw.refreshEnvironment === true && environment.canRefresh) {
        await environment.refresh(async candidate => {
          if (busy()) {
            const command = resolvePiCommand({}, candidate.env)
            throw new AgentEnvironmentBusyError(`已读取新环境（${command.args[0] ?? command.command}）；请结束或重置当前 Pi 会话后重新查找以应用`)
          }
          await native?.dispose(); native = undefined; nativeBinding = undefined; nativeVersion = undefined
          await session?.dispose(); session = undefined; sessionBinding = undefined
          revisions.clear()
        }, busy)
      }
      if (raw.action === 'adapter.describe') return {
        id: 'pi',
        toolType: 'pi',
        uiBundleId: 'agent-adapter-pi',
        name: 'Pi',
        nativeSessions: true,
        workSessions: true,
        snapshotFormats: ['pi-session-jsonl'],
        sessionCapabilities: { capture: true, export: true, import: false, sessionIdFormat: 'uuid', canonicalToolId: 'pi', sessionEnvVars: ['PI_SESSION_ID'] },
        configurationCapabilities: { minVersion: '0.85.1', applyCategories: ['skill', 'mcp'] },
        execution: { status: 'chat.status', send: 'chat.send', stop: 'chat.stop', reset: 'chat.reset' },
        actions: [
          'adapter.skill-discovery', 'adapter.skill-locations', 'config.native.list', 'config.native.read', 'config.native.save',
          'pi.config', 'chat.status', 'chat.send', 'chat.stop', 'chat.reset', 'configuration.application',
          'session.capture.list', 'session.capture.text',
          'session.export.capabilities', 'session.export.open', 'session.export.read', 'session.export.close',
          'session.snapshot.inspect', 'session.snapshot.verify', 'session.snapshot.read-messages', 'session.snapshot.extract',
        ],
        capabilities: ['agent.run', 'project.edit'],
      }
      if (typeof raw.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
        if (caller?.componentId !== 'agent-management') throw new Error('Session snapshot codec requires agent-management')
        const checked = checkedSessionSnapshotCommand(raw)
        return await ctx.observe.run('agent.pi.snapshot', { componentId: 'agent-adapter-pi', action: checked.action }, async operation => {
          let result: unknown
          if (checked.action === 'session.snapshot.inspect') {
            if (checked.owner.adapterId !== 'pi') throw new Error('unsupported-format: Pi adapter only inspects pi snapshots')
            result = await inspectPiSnapshot(checked.filePath)
          } else if (checked.action === 'session.snapshot.verify') {
            if (checked.format !== 'pi-session-jsonl') throw new Error(`unsupported-format: Pi adapter does not own ${checked.format}`)
            result = await verifyPiSnapshot(checked.filePath, checked.expected)
          } else if (checked.action === 'session.snapshot.read-messages') {
            if (checked.format !== 'pi-session-jsonl') throw new Error(`unsupported-format: Pi adapter does not own ${checked.format}`)
            result = await readPiSnapshotMessages(checked.filePath, checked.offset, checked.limit)
          } else {
            if (checked.format !== 'pi-session-jsonl') throw new Error(`unsupported-format: Pi adapter does not own ${checked.format}`)
            result = await extractPiSnapshot(checked.filePath, {
              eventCursor: checked.eventCursor,
              turnCursor: checked.turnCursor,
              maxEvents: checked.maxEvents,
              maxTurns: checked.maxTurns,
              ...(checked.skipEvents !== undefined ? { skipEvents: checked.skipEvents } : {}),
              ...(checked.skipTurns !== undefined ? { skipTurns: checked.skipTurns } : {}),
            })
          }
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      return await configurationCommand(raw, async delegating => environment.use(async snapshot => {
        if (raw.action === 'session.capture.list' || raw.action === 'session.capture.text') {
          if (caller?.componentId !== 'agent-management') throw new Error('Pi session capture requires agent-management')
          const checked = checkedSessionCaptureCommand(raw)
          if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== 'pi') {
            throw new Error('unsupported-capability: Pi adapter only serves pi session capture')
          }
          const installation = record(input.installation) ? input.installation : undefined
          const piDir = typeof installation?.configRoot === 'string' && installation.configRoot
            ? installation.configRoot
            : piConfigurationRoot(snapshot.env)
          if (checked.action === 'session.capture.text') return await capturePiText(await locatePiSessionFile(piSessionsRoot(piDir), checked.sessionId), checked)
          return await ctx.observe.run('agent.pi.capture', { componentId: 'agent-adapter-pi', action: checked.action }, async operation => {
            const result = await listPiCaptureSessions(piSessionsRoot(piDir), checked)
            operation.result({ outcome: 'completed' })
            return result
          })
        }
        if (typeof raw.action === 'string' && raw.action.startsWith('session.export.')) {
          if (caller?.componentId !== 'agent-management') throw new Error('Pi session export requires agent-management')
          const callerKey = caller.componentId
          return await ctx.observe.run('agent.pi.export', { componentId: 'agent-adapter-pi', action: raw.action }, async operation => {
            if (raw.action === 'session.export.read' || raw.action === 'session.export.close') {
              const result = await exports.call(callerKey, '', raw)
              operation.result({ outcome: 'completed' })
              return result
            }
            const installation = record(input.installation) ? input.installation : undefined
            const piDir = typeof installation?.configRoot === 'string' && installation.configRoot
              ? installation.configRoot
              : piConfigurationRoot(snapshot.env)
            const instanceId = typeof installation?.id === 'string' && installation.id ? installation.id : 'pi'
            const nativeOwner: SessionOwner = { adapterId: 'pi', instanceId, environment: 'local' }
            const result = await exports.call(callerKey, piSessionsRoot(piDir), raw, nativeOwner)
            operation.result({ outcome: 'completed' })
            return result
          })
        }
        if (raw.action === 'adapter.skill-locations') return { directory: join(piConfigurationRoot(snapshot.env), 'skills'), depth: 2, projects: [] }
        if (raw.action === 'adapter.skill-discovery') {
          try { await piInvocation(snapshot); return { detected: true } }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { detected: false }; throw error }
        }
        const invocation = () => piInvocation(snapshot)
        const probe = async (current?: PiInvocation) => inspectVersion(current ?? await invocation(), snapshot.env)
        const verifiedVersion = async (current: PiInvocation) => {
          const version = requirePiVersion(await probe(current))
          if ((await invocation()).binding !== current.binding) throw new Error('Pi 程序或运行环境在探测期间发生变化，请重新探测')
          return version
        }
        if (raw.action === 'configuration.application') {
          const item = input.installation
          if (!record(item) || typeof item.id !== 'string') throw new Error('A managed Pi instance is required')
          const request = <T>(command: Record<string, unknown>): Promise<T> => {if(isConfigurationSaveCommand(command))delegating();return api.call({ command, installation: item }) as Promise<T>}
          return await answerConfigurationApplication(piConfigurationPort(request), raw)
        }
        if (raw.action === 'adapter.probe') {
          const environmentState = {canRefresh:environment.canRefresh,generation:snapshot.generation,source:snapshot.source}
          let current: PiInvocation
          try { current = await invocation() }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return { provider: { id:'pi',name:'Pi',icon:'terminal',capabilities:['agent.run','project.edit'],detected:false,health:'unavailable',lastError:error instanceof Error?error.message:String(error) }, environment:environmentState } }
          const provider = await probe(current)
          return { provider: { ...provider, ...(provider.health !== 'healthy' ? { lastError: piProbeFailure(provider) } : {}) }, entry:current.entry, target:current.target, configRoot:current.configRoot, launch:{binding:current.binding}, environment:environmentState }
        }
        if (typeof raw.action === 'string' && raw.action.startsWith('work.')) {
          return terminalWork(raw, caller?.componentId, input.installation, _config?.dataDir, async () => {
            const current = await invocation()
            const version = await verifiedVersion(current)
            const { configRoot } = current
            return {
              ...current, id: 'pi', name: 'Pi', version, supported: isVerifiedPiVersion(version), environment: snapshot.env,
              configFiles: [join(configRoot, 'settings.json'), join(configRoot, 'models.json')],
              create: cwd => createPiProjectSession(configRoot, cwd),
              async locate(sessionId) {
                if (!isPiUuid(sessionId)) throw new Error('Invalid Pi session ID')
                const file = await locatePiSessionFile(piSessionsRoot(configRoot), sessionId)
                if (!file) return undefined
                const header = await readPiSessionHeader(file, { requireHeaderId: true })
                if (header?.sessionId !== sessionId || header.version !== 3 || !header.cwd) throw new Error('Invalid Pi project session')
                return { file, cwd: header.cwd }
              },
              terminal(_sessionId, file) {
                return {
                  kind: 'cli', command: current.command, args: [...current.args, '--session', file],
                  environment: { ...(environment.canRefresh ? snapshot.patch.set : {}), PI_CODING_AGENT_DIR: configRoot },
                  unsetEnvironment: environment.canRefresh ? [...snapshot.patch.unset] : [],
                }
              },
            }
          }, { acquireFileLock, startLocalTerminal, readBoundedFile })
        }
        if(typeof raw.action==='string'&&raw.action.startsWith('native.')){
          const c=checkedSessionCommand(raw),command=await invocation(),installation=input.installation as {id?:string;entry?:string;target?:string;configRoot?:string;version?:string}|undefined
          if(!installation||installation.id!=='pi'||installation.entry!==command.entry||installation.target!==command.target||installation.configRoot!==command.configRoot)throw new Error('Pi native instance binding changed')
          const binding=command.binding
          if(native&&nativeBinding!==binding)throw new Error('Pi invocation changed; unload the adapter before reconnecting')
          const opensProcess = c.action === 'native.create' || c.action === 'native.options' || ['native.read','native.history','native.resume'].includes(c.action) && !native?.hasSession(c.sessionId!, c.action === 'native.resume')
          const version = !native || opensProcess ? await verifiedVersion(command) : nativeVersion!
          if(installation.version!==version)throw new Error('Pi native instance binding changed')
          if(!isVerifiedPiVersion(version))throw new Error('Native Pi sessions require verified version >= 0.85.1')
          if(native&&nativeBinding!==binding)throw new Error('Pi invocation changed; unload the adapter before reconnecting')
          native ??=new PiNativeSessions({command:command.command,args:command.args,environment:snapshot.env},command.configRoot);nativeBinding=binding;nativeVersion=version
          return await ctx.observe.run('agent.pi.native',{componentId:'agent-adapter-pi',action:c.action},async operation=>{const result=await native!.call(c);operation.result({outcome:'completed'});return result})
        }
        if (raw.action === 'adapter.launch') {
          const command = await invocation(); await verifiedVersion(command)
          return { invocation: {command:command.command,args:command.args,...(environment.canRefresh?{environment:{...snapshot.patch.set},unsetEnvironment:[...snapshot.patch.unset]}:{})} }
        }
        if(typeof raw.action==='string'&&raw.action.startsWith('config.native.')) {
          const command=checkedNativeConfiguration(raw)
          if(command.id) throw new Error('Pi has one current user configuration target')
          const current=await invocation(),version=await verifiedVersion(current)
          if(command.action==='config.native.save'&&!isVerifiedPiVersion(version)) throw new Error('Pi native configuration is read-only: this CLI version has not been verified')
          const root=piConfigurationRoot(snapshot.env)
          const binding=runtimeContextDigest({adapterId:'pi',entry:current.entry,target:current.target,launchBinding:current.binding,configRoot:root,version})
          let expectedRevision=command.action==='config.native.save'?command.expectedRevision:undefined
          if(command.action==='config.native.save'){
            if(typeof command.key!=='string')throw new Error('Pi configuration key is required')
            const issued=revisions.get(command.key)
            if(!issued||issued.visible!==expectedRevision||issued.binding!==binding)throw new Error('Pi 程序或运行环境已变化，请重新读取配置；当前草稿保留')
            expectedRevision=issued.native
          }
          await mkdir(root,{recursive:true,mode:0o700})
          await checkedDirectory(root)
          const rootIdentity = async () => {
            await checkedDirectory(root)
            const info = await stat(root, { bigint: true })
            return JSON.stringify([await realpath(root), String(info.dev), String(info.ino)])
          }
          const originalRoot = await rootIdentity()
          const release=command.action==='config.native.save'
            ? await acquireFileLock(join(root,'.teams-configuration.lock'), { waitMs: 8_000 }).catch(error => {
              if ((error as { exitCode?: number }).exitCode === 75) throw new Error('Pi 配置正在被其他操作修改，等待超时；请稍后重试，当前草稿保留', { cause: error })
              throw error
            }) : undefined
          try {
            if(command.action==='config.native.save') {
              release!.assertHeld()
              if(await rootIdentity()!==originalRoot || (await invocation()).binding!==current.binding || await verifiedVersion(current)!==version)throw new Error('Pi 程序、配置目录或运行环境已变化，请重新读取配置；当前草稿保留')
            }
            if(command.action==='config.native.save')delegating()
            const result=await agentFiles({...command,...(command.action==='config.native.save'?{expectedRevision}:{}),action:command.action.replace('config.native.','agent.files.'),target:{tool:'pi'}} as import('@icode-teams/plugin-sdk/foundation/agent-runtime/agent-file-contract').AgentFileCommand,{target:{tool:'pi'},root,version},runtime=>piConfigurationSources(runtime,command.action==='config.native.list'?undefined:command.key),undefined,(_document,content)=>validatePiConfiguration(content))
            if('document' in result&&result.document){
              const native=result.document.revision,visible=createHash('sha256').update(JSON.stringify([binding,native])).digest('hex')
              revisions.set(result.document.key,{native,visible,binding})
              return {...result,document:{...result.document,revision:visible}}
            }
            return result
          }
          finally {await release?.()}
        }
        const command = checkedCommand(raw)
        if (command.action === 'pi.config') {
          const current = await invocation(); await verifiedVersion(current)
          return { configuration: await readPiConfiguration({category:command.category,environment:snapshot.env,invocation:{command:current.command,args:current.args}}) }
        }
        if (command.action === 'chat.reset' && command.providerId === 'pi') {
          await session?.dispose(); session = undefined; sessionBinding = undefined
          return { chat: { status: 'idle', messages: [] } }
        }
        if ((command.action === 'chat.status' || command.action === 'chat.send' || command.action === 'chat.stop') && command.providerId === 'pi') {
          if (!session && command.action !== 'chat.send') return { chat: { status: 'stopped', messages: [] } }
          if (command.action === 'chat.stop') return { chat: await session!.stop() }
          const currentInvocation = await invocation(), currentBinding = currentInvocation.binding
          if (session && sessionBinding !== currentBinding) throw new Error('Pi invocation changed; reset the session before continuing')
          if (command.action === 'chat.status') return { chat: session?.snapshot() ?? { status: 'stopped', messages: [] } }
          if (!session) {
            await verifiedVersion(currentInvocation)
            if(session&&sessionBinding!==currentBinding)throw new Error('Pi invocation changed; reset the session before continuing')
            session ??= new PiChat({command:currentInvocation.command,args:currentInvocation.args,environment:snapshot.env,observe:ctx.observe}); sessionBinding = currentBinding
          }
          if (command.action === 'chat.send') return { chat: session.send(command.message) }
        }
        throw new Error('Pi adapter does not own this operation')
      }))
    },
  }
  ctx.provide('agent-adapter-pi', { ...api, call: observeNativeCalls('agent-adapter-pi', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['PI_CODING_AGENT_DIR'], scriptKey: 'ICODE_PI_SCRIPT',
    dataDir: _config?.dataDir, key: 'ICODE_PI_COMMAND', executable: 'pi', busy, native: () => native,
    release: async () => {
      await native?.dispose(); native = undefined; nativeBinding = undefined; nativeVersion = undefined
      await session?.dispose(); session = undefined; sessionBinding = undefined; revisions.clear()
    },
  })) })
}
piAdapter.inject = ['observe']
