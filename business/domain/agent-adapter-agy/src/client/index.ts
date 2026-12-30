// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { captureAgyText } from './session-snapshot.js'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { Context } from '@deepseek-ai/cordis'
import { join, isAbsolute, resolve } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedSessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import { AGY_NATIVE_IMPORT_UNSUPPORTED_REASON, AGY_SNAPSHOT_FORMAT } from '../contract.js'
import { agyCategorySources, configurationBinding } from './categories.js'
import { AGY_READ_ONLY_REASON, agyCategories, type AgyCategory } from './configuration-contract.js'
import { AgyNativeSessions } from './native-sessions.js'
import {
  agyCommand,
  inspectAgyRuntime,
  probeAgy,
  resolveAgentsHome,
  resolveAgyConfigArgs,
  resolveAgyConfigEnv,
  resolveAgyConfigRoot,
  resolveAgyEntry,
  type AgyRuntimeInspection,
} from './runtime.js'
import { locateAgyTranscript, listAgyCapturedSessions } from './session-capture.js'
import { AgySessionExports } from './session-export.js'
import { resolveTeamsAuthEnvironment } from './session-invocation.js'
import {
  extractAgySnapshot,
  inspectAgySnapshot,
  readAgySnapshotMessages,
  verifyAgySnapshot,
} from './session-snapshot.js'
import {
  adoptAgyOriginalInvocation,
  agySavedSessionConfiguration,
  agySavedSessionDirectory,
  agyWorkLaunch,
  previewAgyWork,
  previewAgyWorkBatch,
  type StartTerminalFn,
} from './work-launch.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION

export { AGY_NATIVE_IMPORT_UNSUPPORTED_REASON }

const actions = [
  'adapter.skill-discovery', 'adapter.skill-locations',
  'adapter.describe',
  'adapter.probe',
  'adapter.launch',
  'configuration.list',
  'configuration.read',
  'session.capture.list', 'session.capture.text',
  'session.export.capabilities',
  'session.export.open',
  'session.export.read',
  'session.export.close',
  'session.snapshot.inspect',
  'session.snapshot.verify',
  'session.snapshot.read-messages',
  'session.snapshot.extract',
  'session.import.capabilities',
]

const normalizeConfigPath = (value: string): string => {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

const configRootMismatch = (expected: unknown, actual: string): boolean =>
  expected !== undefined && (typeof expected !== 'string' || !expected || normalizeConfigPath(expected) !== normalizeConfigPath(actual))

const managementAllowedWorkActions = new Set([
  'work.preview',
  'work.capabilities',
  'work.defaults',
  'work.builtin.install',
  'work.builtin.inspect',
  'work.session.configuration',
  'work.session.directory',
  'work.session.resume',
])

export async function callAgy(
  input: unknown,
  _dataDir?: string,
  environment: NodeJS.ProcessEnv = process.env,
) {
  if (!input || typeof input !== 'object') throw new Error('Invalid Antigravity CLI adapter command')
  const envelope = input as Record<string, unknown>
  const command = (envelope.command ?? envelope) as Record<string, unknown>
  if (!command || typeof command !== 'object' || typeof command.action !== 'string') {
    throw new Error('Invalid Antigravity CLI adapter command')
  }
  if (command.action.startsWith('adapter.')) {
    const allowed = command.action === 'adapter.launch'
      ? ['action', 'id']
      : command.action === 'adapter.probe'
        ? ['action', 'refreshEnvironment']
        : ['action']
    if (
      Object.keys(command).some(key => !allowed.includes(key))
      || (command.id !== undefined && command.id !== 'agy')
      || (command.refreshEnvironment !== undefined && typeof command.refreshEnvironment !== 'boolean')
    ) {
      throw new Error('Invalid Antigravity CLI adapter action')
    }
  }
  if (command.action === 'adapter.describe') {
    return {
      id: 'agy',
      toolType: 'agy',
      name: 'Antigravity CLI',
      uiBundleId: 'agent-adapter-agy',
      supportStatus: 'supported' as const,
      nativeSessions: true,
      workSessions: true,
      snapshotFormats: [AGY_SNAPSHOT_FORMAT],
      sessionCapabilities: {
        capture: true,
        export: true,
        import: false,
        sessionIdFormat: 'uuid' as const,
        canonicalToolId: 'agy',
        sessionEnvVars: ['ANTIGRAVITY_CONVERSATION_ID', 'AGY_CONVERSATION_ID'],
      },
      configurationCapabilities: { readOnlyReason: 'Antigravity CLI (agy) 配置仅提供只读预览，不支持写入应用' },
      actions,
    }
  }
  if (command.action === 'adapter.skill-locations') return { directory: join(resolveAgyConfigRoot(environment), 'skills'), depth: 1, projects: [] }
  if (command.action === 'adapter.skill-discovery') {
    try {
      await resolveAgyEntry(agyCommand(environment), environment)
      return { detected: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { detected: false }
      throw error
    }
  }
  if (command.action === 'adapter.probe') {
    return await probeAgy(environment)
  }
  if (command.action === 'adapter.launch') {
    const state = await probeAgy(environment)
    if (state.provider.health !== 'healthy' || !state.entry || !state.launch) {
      throw new Error(state.provider.lastError ?? 'Antigravity CLI is unavailable')
    }
    const again = await probeAgy(environment)
    if (
      again.entry !== state.entry
      || again.target !== state.target
      || again.launch?.binding !== state.launch.binding
      || again.provider.version !== state.provider.version
      || again.provider.health !== 'healthy'
    ) {
      throw new Error('Antigravity CLI installation changed before launch')
    }
    const configArgs = resolveAgyConfigArgs(state.configRoot, environment)
    const configEnv = resolveAgyConfigEnv(state.configRoot, environment)
    const mergedEnv = { ...(state.launch.env ?? {}), ...configEnv }
    return {
      invocation: {
        kind: 'cli' as const,
        command: state.launch.command,
        args: [...state.launch.args, ...configArgs],
        ...(Object.keys(mergedEnv).length > 0 ? { environment: mergedEnv } : {}),
      },
    }
  }
  if (command.action === 'configuration.save' || command.action === 'configuration.delete' || command.action === 'configuration.application') {
    throw new Error(AGY_READ_ONLY_REASON)
  }
  if (command.action === 'configuration.list' || command.action === 'configuration.read') {
    const action = command.action
    const keys = action === 'configuration.list'
      ? ['action']
      : ['action', 'binding', 'key']
    if (command.category !== undefined) {
      if (!agyCategories.includes(command.category as AgyCategory)) {
        throw new Error('Invalid Antigravity CLI configuration category')
      }
      keys.push('category')
    }
    if (command.cwd !== undefined) {
      if (typeof command.cwd !== 'string' || !isAbsolute(command.cwd) || command.cwd.includes('\0')) {
        throw new Error('Invalid Antigravity CLI configuration cwd')
      }
      keys.push('cwd')
    }
    if (Object.keys(command).sort().join(',') !== keys.sort().join(',')) {
      throw new Error('Invalid Antigravity CLI configuration command')
    }
    const runtime = await inspectAgyRuntime(environment)
    const binding = configurationBinding(runtime)
    const category = command.category as AgyCategory | undefined
    const discovery = typeof command.cwd === 'string' ? { cwd: command.cwd } : undefined
    const state = await agyCategorySources(runtime, category, discovery)
    if (action === 'configuration.list') {
      return {
        configuration: {
          binding,
          root: runtime.root,
          agentsHome: runtime.agentsHome,
          version: runtime.version,
          readOnly: state.readOnly,
          readOnlyReason: state.readOnlyReason,
          files: state.files,
          resources: state.resources,
          hooks: state.hooks,
          diagnostics: state.diagnostics,
          ...(category ? { category } : {}),
        },
      }
    }
    if (command.binding !== binding) {
      throw new Error('Antigravity CLI 安装或配置目录已变化，请重新读取')
    }
    if (typeof command.key !== 'string' || !/^[a-f0-9]{32}$/.test(command.key)) {
      throw new Error('Invalid Antigravity CLI configuration key')
    }
    const source = state.sources.find(item => item.document.key === command.key)
    if (!source) throw new Error('所选 Antigravity CLI 配置文件已不存在，请重新读取')
    return { document: source.document }
  }
  throw new Error('Antigravity CLI adapter does not own this operation')
}

export default function agyAdapter(
  ctx: Context,
  config?: ClientPluginConfig,
  environment = new AgentEnvironment(),
  startTerminal?: StartTerminalFn,
) {
  const dataDir = config?.dataDir ?? ''
  const exports = new AgySessionExports()
  let native: AgyNativeSessions | undefined
  let binding: string | undefined
  ctx.effect(() => async () => {
    await native?.dispose()
    native = undefined
    binding = undefined
    await exports.close()
  })
  const busy = () => native?.hasActiveSessions() === true

  const call = async (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => {
    const envelope = input as Record<string, unknown>
    const raw = (envelope?.command ?? envelope) as Record<string, unknown>
    if (
      raw?.action === 'adapter.probe'
      && (Object.keys(raw).some(key => !['action', 'refreshEnvironment'].includes(key))
        || (raw.refreshEnvironment !== undefined && typeof raw.refreshEnvironment !== 'boolean'))
    ) {
      throw new Error('Invalid Antigravity CLI adapter action')
    }
    if (raw?.action === 'adapter.probe' && raw.refreshEnvironment === true && environment.canRefresh) {
      await environment.refresh(async candidate => {
        if (busy()) {
          throw new AgentEnvironmentBusyError(`已读取新环境（${candidate.env.ICODE_AGY_COMMAND ?? 'agy'}）；请结束当前 Antigravity CLI 会话后重新查找以应用`)
        }
        await native?.dispose()
        native = undefined
        binding = undefined
      }, busy)
    }
    if (raw?.action === 'adapter.describe') return await callAgy(input, dataDir)
    return await environment.use(async snapshot => {
      if (raw?.action === 'configuration.save' || raw?.action === 'configuration.delete' || raw?.action === 'configuration.application') {
        throw new Error(AGY_READ_ONLY_REASON)
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.import.')) {
        if (raw.action === 'session.import.capabilities') {
          return {
            contractVersion: 1,
            supported: false,
            nativeImport: false,
            reason: AGY_NATIVE_IMPORT_UNSUPPORTED_REASON,
          }
        }
        throw new Error(`unsupported-capability: ${AGY_NATIVE_IMPORT_UNSUPPORTED_REASON}`)
      }

      if (typeof raw?.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('Session snapshot codec requires agent-management')
        }
        const checked = checkedSessionSnapshotCommand(raw)
        if (checked.action === 'session.snapshot.inspect') {
          if (checked.owner.adapterId !== 'agy') {
            throw new Error('unsupported-format: Antigravity CLI adapter only inspects agy snapshots')
          }
          return await inspectAgySnapshot(checked.filePath)
        }
        if (checked.format !== AGY_SNAPSHOT_FORMAT) {
          throw new Error(`unsupported-format: Antigravity CLI adapter does not own ${checked.format}`)
        }
        if (checked.action === 'session.snapshot.verify') {
          return await verifyAgySnapshot(checked.filePath, checked.expected)
        }
        if (checked.action === 'session.snapshot.read-messages') {
          return await readAgySnapshotMessages(checked.filePath, checked.offset, checked.limit)
        }
        return await extractAgySnapshot(checked.filePath, {
          ...(checked.eventCursor !== undefined ? { eventCursor: checked.eventCursor } : {}),
          ...(checked.turnCursor !== undefined ? { turnCursor: checked.turnCursor } : {}),
          ...(checked.maxEvents !== undefined ? { maxEvents: checked.maxEvents } : {}),
          ...(checked.maxTurns !== undefined ? { maxTurns: checked.maxTurns } : {}),
          ...(checked.skipEvents !== undefined ? { skipEvents: checked.skipEvents } : {}),
          ...(checked.skipTurns !== undefined ? { skipTurns: checked.skipTurns } : {}),
        })
      }

      if (raw?.action === 'session.capture.list' || raw?.action === 'session.capture.text') {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('Session capture requires agent-management')
        }
        const checked = checkedSessionCaptureCommand(raw)
        if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== 'agy') {
          throw new Error('Invalid Antigravity CLI session capture command')
        }
        const installation = envelope?.installation as { configRoot?: unknown } | undefined
        const configRoot = typeof installation?.configRoot === 'string' && installation.configRoot
          ? installation.configRoot
          : resolveAgyConfigRoot(snapshot.env)
        if (checked.action === 'session.capture.text') return await captureAgyText((await locateAgyTranscript(configRoot, checked.sessionId))?.path, checked)
        return await listAgyCapturedSessions(configRoot, checked)
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.export.')) {
        const fromAgentManagement = caller?.componentId === 'agent-management'
        const fromSessionPeer = (caller?.componentId === 'data-platform' || caller?.componentId === 'session-management') && !('command' in envelope)
        if (!fromAgentManagement && !fromSessionPeer) {
          throw new Error('Antigravity CLI session export requires agent-management or a declared session peer')
        }
        const installation = envelope?.installation as { configRoot?: unknown } | undefined
        const configRoot = typeof installation?.configRoot === 'string' && installation.configRoot
          ? installation.configRoot
          : resolveAgyConfigRoot(snapshot.env)
        const nativeOwner = { adapterId: 'agy', instanceId: 'agy', environment: 'local' as const }
        const exportCallerKey = caller!.componentId
        return await exports.call(exportCallerKey, configRoot, raw, nativeOwner)
      }

      if (typeof raw?.action === 'string' && (raw.action.startsWith('work.') || raw.action.startsWith('context.'))) {
        if (caller?.componentId !== 'agent-execution' && !(managementAllowedWorkActions.has(raw.action) && caller?.componentId === 'agent-management')) {
          throw new Error('Interactive Antigravity CLI launch requires the execution coordinator')
        }
        if (raw.action === 'work.capabilities') {
          const probe = await probeAgy(snapshot.env)
          if (probe.provider.health !== 'healthy' || !probe.launch || !probe.entry || !probe.target || !probe.provider.version) {
            return { status: 'unsupported' as const, reason: probe.provider.lastError ?? 'Antigravity CLI 当前未就绪，请检查安装与版本。' }
          }
          const capRuntime: AgyRuntimeInspection = {
            root: probe.configRoot,
            agentsHome: resolveAgentsHome(snapshot.env),
            version: probe.provider.version,
            entry: probe.entry,
            target: probe.target,
            launch: probe.launch,
            launchBinding: probe.launch.binding,
          }
          return await agyWorkLaunch(dataDir, capRuntime, raw, snapshot.env, undefined, startTerminal)
        }
        const runtime = await inspectAgyRuntime(snapshot.env)
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown; configRoot?: unknown } | undefined
        if (
          installation
          && (installation.id !== 'agy'
            || (installation.entry !== undefined && runtime.entry !== installation.entry)
            || (installation.target !== undefined && runtime.target !== installation.target)
            || (installation.runtimeBindingDigest !== undefined && runtime.launchBinding !== installation.runtimeBindingDigest)
            || (installation.version !== undefined && runtime.version !== installation.version)
            || configRootMismatch(installation.configRoot, runtime.root))
        ) {
          throw new Error('Antigravity CLI instance binding changed')
        }
        if (raw.action === 'work.preview') {
          if (raw.natives !== undefined) {
            if (!Array.isArray(raw.natives) || raw.natives.length > 20) throw new Error('Invalid batch work preview fields')
            return previewAgyWorkBatch(runtime, snapshot.env, raw.natives as Array<{ sessionId: string; cwd: string }>)
          }
          return previewAgyWork(runtime, snapshot.env, raw.native as { sessionId: string; cwd: string } | undefined)
        }
        if (raw.action === 'work.session.directory') {
          return agySavedSessionDirectory(dataDir, runtime, snapshot.env, raw.sessionId as string)
        }
        if (raw.action === 'work.session.configuration') {
          return agySavedSessionConfiguration(runtime, snapshot.env, raw.native as { sessionId: string; cwd: string })
        }
        if (raw.action === 'work.invocation.adopt') {
          if (!callPlugin || caller?.componentId !== 'agent-execution') throw new Error('Invocation adoption requires the execution source owner')
          return adoptAgyOriginalInvocation(dataDir, runtime, snapshot.env, raw, () => callPlugin('account-access', { action: 'request-identity' }))
        }
        const authEnv = ['work.start', 'work.launch', 'context.start', 'work.session.resume'].includes(raw.action)
          ? await resolveTeamsAuthEnvironment(callPlugin)
          : {}
        const mergedRuntimeEnv = {
          ...(environment.canRefresh ? snapshot.patch.set : {}),
          ...authEnv,
        }
        const unsetEnvironment = environment.canRefresh && snapshot.patch.unset.length
          ? [...snapshot.patch.unset]
          : undefined
        return await agyWorkLaunch(
          dataDir,
          runtime,
          raw,
          snapshot.env,
          Object.keys(mergedRuntimeEnv).length ? mergedRuntimeEnv : undefined,
          startTerminal,
          unsetEnvironment,
        )
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('native.')) {
        const command = checkedSessionCommand(raw)
        const state = await probeAgy(snapshot.env)
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown; configRoot?: unknown } | undefined
        if (
          !installation
          || installation.id !== 'agy'
          || state.provider.health !== 'healthy'
          || !state.launch
          || state.entry !== installation.entry
          || state.target !== installation.target
          || state.launch.binding !== installation.runtimeBindingDigest
          || state.provider.version !== installation.version
          || configRootMismatch(installation.configRoot, state.configRoot)
        ) {
          throw new Error('Antigravity CLI instance binding changed')
        }
        const current = JSON.stringify([state.entry, state.target, state.launch.binding, state.provider.version, state.configRoot, snapshot.generation])
        if (native && binding !== current) {
          throw new Error('Antigravity CLI installation changed; unload before reconnecting')
        }
        native ??= new AgyNativeSessions(
          state.launch.command,
          state.provider.version!,
          state.configRoot,
          state.launch.args,
          snapshot.env,
          state.launch.env ?? {},
        )
        binding = current
        return await native.call(command)
      }

      if (raw?.action === 'adapter.probe') {
        return {
          ...await probeAgy(snapshot.env),
          environment: { canRefresh: environment.canRefresh, generation: snapshot.generation, source: snapshot.source },
        }
      }

      const result = await callAgy(input, dataDir, snapshot.env)
      if (raw?.action === 'adapter.launch') {
        const authEnv = await resolveTeamsAuthEnvironment(callPlugin)
        const inv = (result as { invocation: { kind?: 'cli'; command: string; args: string[]; environment?: Record<string, string>; unsetEnvironment?: string[] } }).invocation
        const mergedEnvironment = {
          ...(environment.canRefresh ? snapshot.patch.set : {}),
          ...authEnv,
          ...(inv.environment ?? {}),
        }
        if (environment.canRefresh || Object.keys(authEnv).length > 0) {
          return {
            invocation: {
              ...inv,
              environment: mergedEnvironment,
              ...(environment.canRefresh ? { unsetEnvironment: [...snapshot.patch.unset] } : {}),
            },
          }
        }
      }
      return result
    })
  }

  const api = {
    version,
    health: () => true,
    call: (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> =>
      ctx.observe.run('agent.adapter.agy', {
        componentId: 'agent-adapter-agy',
        version,
        'component.role': 'client',
        'release.id': `agent-adapter-agy@${version}`,
        stateScope: 'process',
      }, () => call(input, callPlugin, caller)),
  }
  ctx.provide('agent-adapter-agy', { ...api, call: observeNativeCalls('agent-adapter-agy', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['GEMINI_DIR', 'AGY_APP_DATA_DIR', 'ICODE_AGY_CONFIG_ROOT'],
    dataDir: config?.dataDir, key: 'ICODE_AGY_COMMAND', executable: 'agy', busy, native: () => native,
    release: async () => {
      await native?.dispose(); native = undefined; binding = undefined
    },
  })) })
}
agyAdapter.inject = ['observe']
