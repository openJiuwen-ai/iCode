// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { terminalWork } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { startLocalTerminal } from '@icode-teams/plugin-sdk/node/local-terminal'
import { readBoundedFile } from '@icode-teams/plugin-sdk/node/configuration-files'
import { dshWorkRuntime } from './work-launch.js'
import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { captureDshText } from './session-snapshot.js'
import { configurationCommand, isConfigurationSaveCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { Context } from '@deepseek-ai/cordis'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { withMcpNativeWrite } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { acquireFileLock } from '@icode-teams/plugin-sdk/node/file-lock'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedSessionCommand, type SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { isVerifiedDshVersion } from '../shared/verified-version.js'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import { configurationBinding, dshCategorySources, saveDshPatchDocument } from './categories.js'
import { dshCategories, type DshCategory } from './configuration-contract.js'
import { DshNativeSessions } from './native-sessions.js'
import { dshCommand, dumpDshConfigIsolated, inspectDshRuntime, inspectRegularDirectory, probeDsh, resolveDshEntry, resolveDshHome } from './runtime.js'
import { DshSessionExports } from './session-export.js'
import { locateDshSessionFile, dshSessionsRoot, listDshCaptureSessions } from './session-locator.js'
import { extractDshSnapshot, inspectDshSnapshot, readDshSnapshotMessages, verifyDshSnapshot } from './session-snapshot.js'
import { dshConfigurationPort } from './ui/configuration-port.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

const actions = [
  'adapter.skill-discovery', 'adapter.skill-locations',
  'adapter.describe',
  'adapter.probe',
  'adapter.launch',
  'configuration.list',
  'configuration.read',
  'configuration.save',
  'configuration.inspect',
  'configuration.application',
  'session.capture.list', 'session.capture.text',
  'session.export.capabilities',
  'session.export.open',
  'session.export.read',
  'session.export.close',
  'session.snapshot.inspect',
  'session.snapshot.verify',
  'session.snapshot.read-messages',
  'session.snapshot.extract',
]

export async function callDsh(input: unknown, _dataDir?: string, environment: NodeJS.ProcessEnv = process.env) {
  if (!input || typeof input !== 'object') throw new Error('Invalid DeepSeek Harness adapter command')
  const envelope = input as Record<string, unknown>
  const command = (envelope.command ?? envelope) as Record<string, unknown>
  if (!command || typeof command !== 'object' || typeof command.action !== 'string') {
    throw new Error('Invalid DeepSeek Harness adapter command')
  }
  const actionName=command.action
  if (actionName.startsWith('adapter.')) {
    const allowed = command.action === 'adapter.launch'
      ? ['action', 'id']
      : command.action === 'adapter.probe'
        ? ['action', 'refreshEnvironment']
        : ['action']
    if (
      Object.keys(command).some(key => !allowed.includes(key))
      || (command.id !== undefined && command.id !== 'dsh')
      || (command.refreshEnvironment !== undefined && typeof command.refreshEnvironment !== 'boolean')
    ) {
      throw new Error('Invalid DeepSeek Harness adapter action')
    }
  }
  return configurationCommand(command, async delegating => {
  if (command.action === 'adapter.describe') {
    return {
      id: 'dsh',
      toolType: 'dsh',
      name: 'DeepSeek Harness',
      nativeSessions: true,
      workSessions: true,
      snapshotFormats: ['dsh-session-jsonl-zstd'],
      sessionCapabilities: { capture: true, export: true, import: false, sessionIdFormat: 'opaque', canonicalToolId: 'dsh', sessionEnvVars: ['DSH_SESSION_ID'] },
      configurationCapabilities: { minVersion: '0.2.2', applyCategories: ['skill', 'mcp'] },
      uiBundleId: 'agent-adapter-dsh',
      actions,
    }
  }
  if (command.action === 'adapter.skill-locations') return { directory: join(resolveDshHome(environment), 'skills'), depth: 1, projects: [] }
  if (command.action === 'adapter.skill-discovery') {
    try {
      await resolveDshEntry(dshCommand(environment), environment)
      return { detected: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { detected: false }
      throw error
    }
  }
  if (command.action === 'adapter.probe') {
    return await probeDsh(environment)
  }
  if (command.action === 'adapter.launch') {
    const state = await probeDsh(environment)
    if (state.provider.health !== 'healthy' || !state.entry || !state.launch) {
      throw new Error(state.provider.lastError ?? 'DeepSeek Harness is unavailable')
    }
    const again = await probeDsh(environment)
    if (
      again.entry !== state.entry
      || again.target !== state.target
      || again.launch?.binding !== state.launch.binding
      || again.provider.version !== state.provider.version
      || again.provider.health !== 'healthy'
    ) {
      throw new Error('DeepSeek Harness installation changed before launch')
    }
    return {
      invocation: {
        command: state.launch.command,
        args: [...state.launch.args, 'web'],
        ...(state.launch.env ? { environment: { ...state.launch.env } } : {}),
      },
    }
  }
  if (command.action === 'configuration.inspect') {
    const allowed = ['action', 'profile']
    if (Object.keys(command).some(key => !allowed.includes(key)) || typeof command.profile !== 'string' || !command.profile) {
      throw new Error('Invalid DeepSeek Harness configuration inspection command')
    }
    const runtime = await inspectDshRuntime(environment)
    const yaml = await dumpDshConfigIsolated(runtime, command.profile, environment)
    return { profile: command.profile, yaml, readAt: new Date().toISOString() }
  }
  if (actionName.startsWith('configuration.')) {
    const action = command.action
    const keys = action === 'configuration.list'
      ? ['action']
      : action === 'configuration.read'
        ? ['action', 'binding', 'key']
        : action === 'configuration.save'
          ? ['action', 'binding', 'key', 'content', 'expectedRevision']
          : []
    if (command.category !== undefined) {
      if (!dshCategories.includes(command.category as DshCategory)) {
        throw new Error('Invalid DeepSeek Harness configuration category')
      }
      keys.push('category')
    }
    if (!keys.length || Object.keys(command).sort().join(',') !== keys.sort().join(',')) {
      throw new Error('Invalid DeepSeek Harness configuration command')
    }
    const initial = await inspectDshRuntime(environment)
    if (action === 'configuration.save') {
      if (!isVerifiedDshVersion(initial.version)) {
        throw new Error('DeepSeek Harness 原生配置当前为只读：此 CLI 版本尚未完成验证')
      }
      if (await inspectRegularDirectory(initial.root) === 'absent') {
        await mkdir(initial.root, { recursive: true, mode: 0o700 })
      }
    }
    const release = action === 'configuration.save'
      ? await acquireFileLock(join(initial.root, '.teams-configuration.lock'))
      : undefined
    try {
      const runtime = action === 'configuration.save' ? await inspectDshRuntime(environment) : initial
      if (
        runtime.root !== initial.root
        || runtime.entry !== initial.entry
        || runtime.target !== initial.target
        || runtime.launchBinding !== initial.launchBinding
        || runtime.version !== initial.version
      ) {
        throw new Error('DeepSeek Harness installation changed during configuration inspection')
      }
      const binding = configurationBinding(runtime)
      const category = command.category as DshCategory | undefined
      const state = await dshCategorySources(runtime, category)
      if (action === 'configuration.list') {
        return {
          configuration: {
            binding,
            root: runtime.root,
            agentsHome: runtime.agentsHome,
            version: runtime.version,
            ...(state.readOnly ? { readOnly: true, readOnlyReason: state.readOnlyReason } : {}),
            profiles: state.profiles,
            files: state.files,
            resources: state.resources,
            hooks: state.hooks,
            diagnostics: state.diagnostics,
            ...(category ? { category } : {}),
          },
        }
      }
      if (command.binding !== binding) {
        throw new Error('DeepSeek Harness 安装或配置目录已变化，当前草稿已保留')
      }
      if (typeof command.key !== 'string' || !/^[a-f0-9]{32}$/.test(command.key)) {
        throw new Error('Invalid DeepSeek Harness configuration key')
      }
      const source = state.sources.find(item => item.document.key === command.key)
      if (!source) throw new Error('所选 DeepSeek Harness 配置文件已不存在，请重新读取')
      if (action === 'configuration.read') {
        return { document: source.document }
      }
      if (typeof command.content !== 'string' || typeof command.expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(command.expectedRevision)) {
        throw new Error('Invalid DeepSeek Harness configuration save payload')
      }
      delegating()
      const { content, expectedRevision } = command
      const save = () => saveDshPatchDocument(runtime, source, content, expectedRevision, async () => {
        const latest = await inspectDshRuntime(environment)
        if (configurationBinding(latest) !== binding) {
          throw new Error('DeepSeek Harness installation changed before configuration save')
        }
      })
      return await withMcpNativeWrite('dsh', source.document.path, acquireFileLock, save, content)
    } finally {
      await release?.()
    }
  }
  throw new Error('DeepSeek Harness adapter does not own this operation')
  })
}

export default function dshAdapter(ctx: Context, config?: ClientPluginConfig, environment = new AgentEnvironment()) {
  let native: DshNativeSessions | undefined
  let binding: string | undefined
  const exports = new DshSessionExports()
  ctx.effect(() => async () => {
    await exports.close()
    await native?.dispose()
    native = undefined
    binding = undefined
  })
  const busy = () => native?.hasActiveSessions() === true
  const call = async (input: unknown, _callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
    const envelope = input as Record<string, unknown>
    const raw = (envelope?.command ?? envelope) as Record<string, unknown>
    if (
      raw?.action === 'adapter.probe'
      && (Object.keys(raw).some(key => !['action', 'refreshEnvironment'].includes(key))
        || (raw.refreshEnvironment !== undefined && typeof raw.refreshEnvironment !== 'boolean'))
    ) {
      throw new Error('Invalid DeepSeek Harness adapter action')
    }
    if (raw?.action === 'adapter.probe' && raw.refreshEnvironment === true && environment.canRefresh) {
      await environment.refresh(async candidate => {
        if (busy()) {
          throw new AgentEnvironmentBusyError(`已读取新环境（${candidate.env.ICODE_DSH_COMMAND ?? 'dsh'}）；请结束当前 DeepSeek Harness 会话后重新查找以应用`)
        }
        await native?.dispose()
        native = undefined
        binding = undefined
      }, busy)
    }
    if (raw?.action === 'adapter.describe') return await callDsh(input, config?.dataDir)
    if (typeof raw?.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
      if (caller?.componentId !== 'agent-management') {
        throw new Error('Session snapshot codec requires agent-management')
      }
      const checked = checkedSessionSnapshotCommand(raw)
      if (checked.action === 'session.snapshot.inspect') {
        if (checked.owner.adapterId !== 'dsh') {
          throw new Error('unsupported-format: DeepSeek Harness adapter only inspects dsh snapshots')
        }
        return await inspectDshSnapshot(checked.filePath)
      }
      if (checked.format !== 'dsh-session-jsonl-zstd') {
        throw new Error(`unsupported-format: DeepSeek Harness adapter does not own ${checked.format}`)
      }
      if (checked.action === 'session.snapshot.verify') {
        return await verifyDshSnapshot(checked.filePath, checked.expected)
      }
      if (checked.action === 'session.snapshot.read-messages') {
        return await readDshSnapshotMessages(checked.filePath, checked.offset, checked.limit)
      }
      return await extractDshSnapshot(checked.filePath, {
        eventCursor: checked.eventCursor,
        turnCursor: checked.turnCursor,
        maxEvents: checked.maxEvents,
        maxTurns: checked.maxTurns,
        ...(checked.skipEvents !== undefined ? { skipEvents: checked.skipEvents } : {}),
        ...(checked.skipTurns !== undefined ? { skipTurns: checked.skipTurns } : {}),
      })
    }
    return await configurationCommand(raw, async delegating => environment.use(async snapshot => {
      if (raw?.action === 'session.capture.list' || raw?.action === 'session.capture.text') {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('DeepSeek Harness session capture requires agent-management')
        }
        const checked = checkedSessionCaptureCommand(raw)
        if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== 'dsh') {
          throw new Error('unsupported-capability: DeepSeek Harness adapter only serves dsh session capture')
        }
        const installation = envelope?.installation as { configRoot?: unknown } | undefined
        const dshHome = typeof installation?.configRoot === 'string' && installation.configRoot
          ? installation.configRoot
          : resolveDshHome(snapshot.env)
        if (checked.action === 'session.capture.text') return await captureDshText(await locateDshSessionFile(dshSessionsRoot(dshHome), checked.sessionId), checked)
        return await listDshCaptureSessions(dshSessionsRoot(dshHome), checked)
      }
      if (typeof raw?.action === 'string' && raw.action.startsWith('session.export.')) {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('DeepSeek Harness session export requires agent-management')
        }
        const callerKey = caller.componentId
        if (raw.action === 'session.export.read' || raw.action === 'session.export.close') {
          return await exports.call(callerKey, '', raw)
        }
        const installation = envelope?.installation as { id?: unknown; configRoot?: unknown } | undefined
        const dshHome = typeof installation?.configRoot === 'string' && installation.configRoot
          ? installation.configRoot
          : resolveDshHome(snapshot.env)
        const instanceId = typeof installation?.id === 'string' && installation.id ? installation.id : 'dsh'
        const nativeOwner: SessionOwner = { adapterId: 'dsh', instanceId, environment: 'local' }
        return await exports.call(callerKey, dshSessionsRoot(dshHome), raw, nativeOwner)
      }
      if (raw?.action === 'configuration.application') {
        const installation = envelope?.installation as { id?: unknown; version?: unknown; entry?: unknown } | undefined
        if (!installation || installation.id !== 'dsh') throw new Error('A managed DeepSeek Harness instance is required')
        const request = <T>(command: Record<string, unknown>): Promise<T> => {if(isConfigurationSaveCommand(command))delegating();return api.call({ command, installation }) as Promise<T>}
        return await answerConfigurationApplication(
          dshConfigurationPort(request, {
            tool: 'dsh',
            instance: 'dsh',
            ...(typeof installation.entry === 'string' ? { entry: installation.entry } : {}),
            ...(typeof installation.version === 'string' ? { version: installation.version } : {}),
            scope: 'user',
          }),
          raw,
        )
      }
      if (typeof raw?.action === 'string' && raw.action.startsWith('work.')) {
        return terminalWork(raw, caller?.componentId, envelope.installation, config?.dataDir, () => dshWorkRuntime(snapshot), { acquireFileLock, startLocalTerminal, readBoundedFile })
      }
      if (typeof raw?.action === 'string' && raw.action.startsWith('native.')) {
        const command = checkedSessionCommand(raw)
        const state = await probeDsh(snapshot.env)
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown } | undefined
        if (
          !installation
          || installation.id !== 'dsh'
          || state.provider.health !== 'healthy'
          || !state.launch
          || state.entry !== installation.entry
          || (installation.target !== undefined && state.target !== installation.target)
          || (installation.runtimeBindingDigest !== undefined && state.launch.binding !== installation.runtimeBindingDigest)
          || state.provider.version !== installation.version
        ) {
          throw new Error('DeepSeek Harness instance binding changed')
        }
        const current = JSON.stringify([state.entry, state.target, state.launch.binding, state.provider.version, state.home, snapshot.generation])
        if (native && binding !== current) {
          throw new Error('DeepSeek Harness installation changed; unload before reconnecting')
        }
        native ??= new DshNativeSessions(
          state.launch.command,
          state.provider.version!,
          state.launch.args,
          snapshot.env,
          state.launch.env ?? {},
        )
        binding = current
        return await native.call(command)
      }
      if (raw?.action === 'adapter.probe') {
        return {
          ...await probeDsh(snapshot.env),
          environment: { canRefresh: environment.canRefresh, generation: snapshot.generation, source: snapshot.source },
        }
      }
      if(isConfigurationSaveCommand(raw))delegating()
      const result = await callDsh(input, config?.dataDir, snapshot.env)
      if (raw?.action === 'adapter.launch' && environment.canRefresh) {
        const inv = (result as { invocation: { command: string; args: string[]; environment?: Record<string, string> } }).invocation
        return {
          invocation: {
            ...inv,
            environment: { ...snapshot.patch.set, ...(inv.environment ?? {}) },
            unsetEnvironment: [...snapshot.patch.unset],
          },
        }
      }
      return result
    }))
  }
  const api = {
    version,
    health: () => true,
    call: (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => ctx.observe.run('agent.adapter.dsh', {
      componentId: 'agent-adapter-dsh',
      version,
      'component.role': 'client',
      'release.id': `agent-adapter-dsh@${version}`,
      stateScope: 'process',
    }, () => call(input, callPlugin, caller)),
  }
  ctx.provide('agent-adapter-dsh', { ...api, call: observeNativeCalls('agent-adapter-dsh', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['DSH_HOME', 'DSH_AGENTS_HOME'],
    dataDir: config?.dataDir, key: 'ICODE_DSH_COMMAND', executable: 'dsh', busy, native: () => native,
    release: async () => {
      await native?.dispose(); native = undefined; binding = undefined
    },
  })) })
}
dshAdapter.inject = ['observe']
