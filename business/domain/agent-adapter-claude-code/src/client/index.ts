// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { withRemoteTools } from '@icode-teams/plugin-sdk/node/local-terminal'
import { captureClaudeText } from './session-snapshot.js'
import { analysisProcesses } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { observeNativeCalls } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { Context } from '@deepseek-ai/cordis'
import { join, resolve } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginCaller, ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import { checkedSessionCommand, type SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { checkedSessionCaptureCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionSnapshotCommand, sessionSnapshotActions } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-snapshot'
import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { AgentEnvironment, AgentEnvironmentBusyError } from '@icode-teams/plugin-sdk/node/local-terminal'
import { claudeCodeAdapterId, claudeCodeToolType } from '../contract.js'
import { handleClaudeConfiguration } from './configuration.js'
import { locateClaudeSessionFile, ClaudeCodeNativeSessions } from './native-sessions.js'
import {
  claudeCommand,
  probeClaudeCode,
  resolveClaudeConfigRoot,
  resolveClaudeEntry,
  type ClaudeCodeRuntimeInspection,
} from './runtime.js'
import { listClaudeCaptureSessions } from './session-capture.js'
import { ClaudeSessionExports } from './session-export.js'
import { ClaudeSessionImports, type ClaudeNativeImportJob } from './session-import.js'
import { resolveTeamsAuthEnvironment } from './session-invocation.js'
import {
  extractClaudeSnapshot,
  inspectClaudeSnapshot,
  readClaudeSnapshotMessages,
  verifyClaudeSnapshot,
} from './session-snapshot.js'
import { claudeCodeConfigurationPort } from './ui/configuration-port.js'
import {
  ClaudeCodePreparations,
  claudeWorkLaunch,
  resolveAgentManagementDataDir,
  type StartTerminalFn,
} from './work-launch.js'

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
  'configuration.create-agent',
  'configuration.delete-agent',
  'configuration.application',
  'session.capture.list', 'session.capture.text',
  'session.snapshot.inspect',
  'session.snapshot.verify',
  'session.snapshot.read-messages',
  'session.snapshot.extract',
]

const managementAllowedWorkActions = new Set([
  'work.analysis.run', 'work.preview',
  'work.capabilities',
  'work.defaults',
  'work.builtin.install',
  'work.builtin.inspect',
  'work.session.configuration',
  'work.session.directory',
  'work.session.resume',
])

const terminalLaunchAuthActions = new Set([
  'work.start',
  'context.start',
  'work.session.resume',
  'work.bootstrap.open',
  'work.bootstrap.direct-open',
  'work.bootstrap.review',
])

const normalizeConfigPath = (value: string): string => {
  const normalized = resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

const configRootMismatch = (expected: unknown, actual: string): boolean =>
  expected !== undefined && (typeof expected !== 'string' || !expected || normalizeConfigPath(expected) !== normalizeConfigPath(actual))

export async function callClaudeCode(input: unknown, _dataDir?: string, environment: NodeJS.ProcessEnv = process.env) {
  if (!input || typeof input !== 'object') throw new Error('Invalid Claude Code adapter command')
  const envelope = input as Record<string, unknown>
  const command = (envelope.command ?? envelope) as Record<string, unknown>
  if (!command || typeof command !== 'object' || typeof command.action !== 'string') {
    throw new Error('Invalid Claude Code adapter command')
  }
  if (command.action.startsWith('adapter.')) {
    const allowed = command.action === 'adapter.launch'
      ? ['action', 'id']
      : command.action === 'adapter.probe'
        ? ['action', 'refreshEnvironment']
        : ['action']
    if (
      Object.keys(command).some(key => !allowed.includes(key))
      || (command.id !== undefined && command.id !== claudeCodeAdapterId)
      || (command.refreshEnvironment !== undefined && typeof command.refreshEnvironment !== 'boolean')
    ) {
      throw new Error('Invalid Claude Code adapter action')
    }
  }
  if (command.action === 'adapter.describe') {
    return {
      id: claudeCodeAdapterId,
      toolType: claudeCodeToolType,
      name: 'Claude Code',
      nativeSessions: true,
      workSessions: true,
      workAnalysis: true,
      snapshotFormats: ['claude-session-jsonl'],
      sessionCapabilities: {
        capture: true,
        export: true,
        import: true,
        sessionIdFormat: 'uuid' as const,
        canonicalToolId: 'claude-code',
        sessionEnvVars: ['CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_ID'],
      },
      configurationCapabilities: { minVersion: '1.0.0', applyCategories: ['skill', 'mcp'] },
      uiBundleId: 'agent-adapter-claude-code',
      actions,
    }
  }
  if (command.action === 'adapter.skill-locations') return { directory: join(resolveClaudeConfigRoot(environment), 'skills'), depth: 1, projects: [{ relative: '.claude/skills', depth: 1 }] }
  if (command.action === 'adapter.skill-discovery') {
    try {
      await resolveClaudeEntry(claudeCommand(environment), environment)
      return { detected: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { detected: false }
      throw error
    }
  }
  if (command.action === 'adapter.probe') {
    return await probeClaudeCode(environment)
  }
  if (command.action === 'adapter.launch') {
    const state = await probeClaudeCode(environment)
    if (state.provider.health !== 'healthy' || !state.entry || !state.launch) {
      throw new Error(state.provider.lastError ?? 'Claude Code is unavailable')
    }
    const again = await probeClaudeCode(environment)
    if (
      again.entry !== state.entry
      || again.target !== state.target
      || again.launch?.binding !== state.launch.binding
      || again.provider.version !== state.provider.version
      || again.provider.health !== 'healthy'
    ) {
      throw new Error('Claude Code installation changed before launch')
    }
    return {
      invocation: {
        command: state.launch.command,
        args: [...state.launch.args],
        environment: {
          CLAUDE_CONFIG_DIR: state.configRoot,
          ...(state.launch.env ?? {}),
        },
      },
    }
  }
  if (command.action.startsWith('configuration.')) {
    return await handleClaudeConfiguration(command, environment)
  }
  throw new Error('Claude Code adapter does not own this operation')
}

export default function claudeCodeAdapter(
  ctx: Context,
  config?: ClientPluginConfig,
  environment = new AgentEnvironment(),
  startTerminal?: StartTerminalFn,
) {
  let native: ClaudeCodeNativeSessions | undefined
  let binding: string | undefined
  const dataDir = config?.dataDir ?? ''
  const terminalDataDir = resolveAgentManagementDataDir(dataDir)
  const preparations = new ClaudeCodePreparations(dataDir, startTerminal)
  const exports = new ClaudeSessionExports()
  const imports = dataDir ? new ClaudeSessionImports(dataDir, terminalDataDir, startTerminal) : undefined

  const analyses = analysisProcesses()
  ctx.effect(() => () => analyses.dispose())
  ctx.effect(() => async () => {
    await Promise.allSettled([native?.dispose(), preparations.dispose(), exports.close(), imports?.dispose()])
    native = undefined
    binding = undefined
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
      throw new Error('Invalid Claude Code adapter action')
    }
    if (raw?.action === 'adapter.probe' && raw.refreshEnvironment === true && environment.canRefresh) {
      await environment.refresh(async candidate => {
        if (busy()) {
          throw new AgentEnvironmentBusyError(`已读取新环境（${candidate.env.ICODE_CLAUDE_COMMAND ?? 'claude'}）；请结束当前 Claude Code 会话后重新查找以应用`)
        }
        await native?.dispose()
        native = undefined
        binding = undefined
      }, busy)
    }
    if (raw?.action === 'adapter.describe') return await callClaudeCode(input, dataDir)

    if (typeof raw?.action === 'string' && (sessionSnapshotActions as readonly string[]).includes(raw.action)) {
      if (caller?.componentId !== 'agent-management') {
        throw new Error('Session snapshot codec requires agent-management')
      }
      const checked = checkedSessionSnapshotCommand(raw)
      return ctx.observe.run('agent.claude-code.snapshot', { componentId: 'agent-adapter-claude-code', action: checked.action }, async operation => {
        let result: unknown
        if (checked.action === 'session.snapshot.inspect') {
          if (checked.owner.adapterId !== claudeCodeAdapterId) {
            throw new Error('unsupported-format: Claude Code adapter only inspects claude-code snapshots')
          }
          result = await inspectClaudeSnapshot(checked.filePath)
        } else if (checked.action === 'session.snapshot.verify') {
          if (checked.format !== 'claude-session-jsonl') {
            throw new Error(`unsupported-format: Claude Code adapter does not own ${checked.format}`)
          }
          result = await verifyClaudeSnapshot(checked.filePath, checked.expected)
        } else if (checked.action === 'session.snapshot.read-messages') {
          if (checked.format !== 'claude-session-jsonl') {
            throw new Error(`unsupported-format: Claude Code adapter does not own ${checked.format}`)
          }
          result = await readClaudeSnapshotMessages(checked.filePath, checked.offset, checked.limit)
        } else {
          if (checked.format !== 'claude-session-jsonl') {
            throw new Error(`unsupported-format: Claude Code adapter does not own ${checked.format}`)
          }
          result = await extractClaudeSnapshot(checked.filePath, {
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

    return await environment.use(async snapshot => {
      if (raw?.action === 'session.capture.list' || raw?.action === 'session.capture.text') {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('Claude Code session capture requires agent-management')
        }
        const checked = checkedSessionCaptureCommand(raw)
        if (checked.action === 'session.capture.sources' || checked.owner.adapterId !== claudeCodeAdapterId) {
          throw new Error('unsupported-capability: Claude Code adapter only lists claude-code sessions')
        }
        const installation = envelope?.installation as { id?: unknown; configRoot?: unknown } | undefined
        if (installation && installation.id !== claudeCodeAdapterId) {
          throw new Error('Claude Code instance binding changed')
        }
        const configRoot = typeof installation?.configRoot === 'string' && installation.configRoot
          ? resolve(installation.configRoot)
          : resolveClaudeConfigRoot(snapshot.env)
        if (checked.action === 'session.capture.text') return await captureClaudeText(await locateClaudeSessionFile(configRoot, checked.sessionId), checked)
        return ctx.observe.run('agent.claude-code.capture', { componentId: 'agent-adapter-claude-code', action: checked.action }, async operation => {
          const result = await listClaudeCaptureSessions(configRoot, checked)
          operation.result({ outcome: 'completed' })
          return result
        })
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.export.')) {
        if (caller?.componentId !== 'agent-management') {
          throw new Error('Claude Code session export requires agent-management')
        }
        const callerKey = caller.componentId
        return ctx.observe.run('agent.claude-code.export', { componentId: 'agent-adapter-claude-code', action: raw.action }, async operation => {
          if (raw.action === 'session.export.read' || raw.action === 'session.export.close') {
            const result = await exports.call(callerKey, '', raw)
            operation.result({ outcome: 'completed' })
            return result
          }
          const installation = envelope?.installation as { id?: unknown; configRoot?: unknown } | undefined
          if (installation && installation.id !== claudeCodeAdapterId) {
            throw new Error('Claude Code instance binding changed')
          }
          const configRoot = typeof installation?.configRoot === 'string' && installation.configRoot
            ? resolve(installation.configRoot)
            : resolveClaudeConfigRoot(snapshot.env)
          const sessionsRoot = join(configRoot, 'projects')
          const instanceId = typeof installation?.id === 'string' && installation.id
            ? installation.id
            : claudeCodeAdapterId
          const nativeOwner: SessionOwner = { adapterId: claudeCodeAdapterId, instanceId, environment: 'local' }
          const exported = await exports.call(callerKey, sessionsRoot, raw, nativeOwner)
          const result = raw.action === 'session.export.capabilities'
            ? { ...exported, source: { nativeOwner, sessionsRoot } }
            : exported
          operation.result({ outcome: 'completed' })
          return result
        })
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('session.import.')) {
        if (!imports || caller?.componentId !== 'agent-execution') {
          throw new Error('Claude Code native import requires its execution coordinator')
        }
        const state = await probeClaudeCode(snapshot.env)
        if (state.provider.health !== 'healthy' || !state.entry || !state.target || !state.launch || !state.provider.version) {
          throw new Error(state.provider.lastError ?? 'Claude Code CLI is unavailable')
        }
        const runtime: ClaudeCodeRuntimeInspection = {
          configRoot: state.configRoot,
          mcpFile: state.mcpFile,
          version: state.provider.version,
          entry: state.entry,
          target: state.target,
          launch: state.launch,
          launchBinding: state.launch.binding,
        }
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown; configRoot?: unknown } | undefined
        if (
          installation
          && (installation.id !== claudeCodeAdapterId
            || (installation.entry !== undefined && runtime.entry !== installation.entry)
            || (installation.target !== undefined && runtime.target !== installation.target)
            || (installation.runtimeBindingDigest !== undefined && runtime.launchBinding !== installation.runtimeBindingDigest)
            || (installation.version !== undefined && runtime.version !== installation.version)
            || configRootMismatch(installation.configRoot, runtime.configRoot))
        ) {
          throw new Error('Claude Code instance binding changed')
        }
        return ctx.observe.run('agent.claude-code.import', { componentId: 'agent-adapter-claude-code', action: raw.action }, async operation => {
          const authEnv = raw.action === 'session.import.open'
            ? await resolveTeamsAuthEnvironment(callPlugin)
            : {}
          const mergedRuntimeEnv = {
            ...(environment.canRefresh ? snapshot.patch.set : {}),
            ...authEnv,
          }
          const result = raw.action === 'session.import.capabilities'
            ? await imports.capabilities(runtime)
            : await imports.call(runtime, raw.job as ClaudeNativeImportJob, {
              environment: snapshot.env,
              ...(Object.keys(mergedRuntimeEnv).length ? { runtimeEnv: mergedRuntimeEnv } : {}),
              ...(environment.canRefresh && snapshot.patch.unset.length ? { unsetEnvironment: [...snapshot.patch.unset] } : {}),
            })
          operation.result({ outcome: 'completed' })
          return result
        })
      }
      if (raw?.action === 'configuration.application') {
        const installation = envelope?.installation as { id?: unknown; version?: unknown; entry?: unknown } | undefined
        if (!installation || installation.id !== claudeCodeAdapterId) {
          throw new Error('A managed Claude Code instance is required')
        }
        const request = <T>(command: Record<string, unknown>): Promise<T> => api.call({ command, installation }, callPlugin, caller) as Promise<T>
        return await answerConfigurationApplication(
          claudeCodeConfigurationPort(request, {
            tool: claudeCodeToolType,
            instance: claudeCodeAdapterId,
            ...(typeof installation.entry === 'string' ? { entry: installation.entry } : {}),
            ...(typeof installation.version === 'string' ? { version: installation.version } : {}),
            scope: 'user',
          }),
          raw,
        )
      }

      if (typeof raw?.action === 'string' && raw.action.startsWith('native.')) {
        const command = checkedSessionCommand(raw)
        const state = await probeClaudeCode(snapshot.env)
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown; configRoot?: unknown } | undefined
        if (
          !installation
          || installation.id !== claudeCodeAdapterId
          || state.provider.health !== 'healthy'
          || !state.launch
          || state.entry !== installation.entry
          || state.target !== installation.target
          || state.launch.binding !== installation.runtimeBindingDigest
          || state.provider.version !== installation.version
          || configRootMismatch(installation.configRoot, state.configRoot)
        ) {
          throw new Error('Claude Code instance binding changed')
        }
        const current = JSON.stringify([state.entry, state.target, state.launch.binding, state.provider.version, state.configRoot, snapshot.generation])
        if (native && binding !== current) {
          throw new Error('Claude Code installation changed; unload before reconnecting')
        }
        native ??= new ClaudeCodeNativeSessions(
          state.launch.command,
          state.configRoot,
          state.launch.args,
          snapshot.env,
          state.launch.env ?? {},
        )
        binding = current
        return await native.call(command)
      }

      if (typeof raw?.action === 'string' && (raw.action.startsWith('work.') || raw.action.startsWith('context.'))) {
        if (
          caller?.componentId !== 'agent-execution'
          && !(managementAllowedWorkActions.has(raw.action) && caller?.componentId === 'agent-management')
        ) {
          throw new Error(`Action ${raw.action} is restricted to the execution coordinator`)
        }
        if (raw.action === 'work.invocation.adopt' && (!callPlugin || caller?.componentId !== 'agent-execution')) {
          throw new Error('Invocation adoption requires the execution source owner')
        }
        if (raw.action === 'work.capabilities') {
          return await claudeWorkLaunch(dataDir, raw, {
            environment: snapshot.env,
            preparations,
            ...(startTerminal ? { startTerminal } : {}),
          })
        }
        const state = await probeClaudeCode(snapshot.env)
        if (state.provider.health !== 'healthy' || !state.entry || !state.target || !state.launch || !state.provider.version) {
          throw new Error(state.provider.lastError ?? 'Claude Code CLI is unavailable')
        }
        const runtime: ClaudeCodeRuntimeInspection = {
          configRoot: state.configRoot,
          mcpFile: state.mcpFile,
          version: state.provider.version,
          entry: state.entry,
          target: state.target,
          launch: state.launch,
          launchBinding: state.launch.binding,
        }
        const installation = envelope?.installation as { id?: unknown; entry?: unknown; target?: unknown; version?: unknown; runtimeBindingDigest?: unknown; configRoot?: unknown } | undefined
        if (
          installation
          && (installation.id !== claudeCodeAdapterId
            || (installation.entry !== undefined && runtime.entry !== installation.entry)
            || (installation.target !== undefined && runtime.target !== installation.target)
            || (installation.runtimeBindingDigest !== undefined && runtime.launchBinding !== installation.runtimeBindingDigest)
            || (installation.version !== undefined && runtime.version !== installation.version)
            || configRootMismatch(installation.configRoot, runtime.configRoot))
        ) {
          throw new Error('Claude Code instance binding changed')
        }
        if (raw.action === 'work.analysis.run') {
          if (caller?.componentId !== 'agent-management') throw new Error('Analysis requires Agent management')
          const {cwd,model,prompt,review}=raw
          if(typeof cwd!=='string'||typeof model!=='string'||typeof prompt!=='string'||typeof review!=='string') throw new Error('Invalid analysis')
          if (!installation) throw new Error('Missing Claude Code installation')
          const launch = state.launch
          const env={...snapshot.env,...launch.env,...await resolveTeamsAuthEnvironment(callPlugin)}
          return analyses.run(cwd, execute => execute(launch.command,[
            ...launch.args,'-p','--model',model,'--tools','Read,Grep,Glob','--allowedTools','Read,Grep,Glob',
            '--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--permission-mode','dontAsk','--output-format','text',prompt+'\n'+review
          ], env))
        }
        const authEnv = terminalLaunchAuthActions.has(raw.action)
          ? await resolveTeamsAuthEnvironment(callPlugin)
          : {}
        const mergedRuntimeEnv = {
          ...(environment.canRefresh ? snapshot.patch.set : {}),
          ...authEnv,
        }
        return await claudeWorkLaunch(dataDir, raw, {
          environment: snapshot.env,
          preparations,
          runtime,
          ...(Object.keys(mergedRuntimeEnv).length ? { runtimeEnv: mergedRuntimeEnv } : {}),
          ...(environment.canRefresh && snapshot.patch.unset.length ? { unsetEnvironment: [...snapshot.patch.unset] } : {}),
          ...(callPlugin ? { readIdentity: () => callPlugin('account-access', { action: 'request-identity' }) } : {}),
          ...(startTerminal ? { startTerminal } : {}),
        })
      }

      if (raw?.action === 'adapter.probe') {
        return {
          ...await probeClaudeCode(snapshot.env),
          environment: { canRefresh: environment.canRefresh, generation: snapshot.generation, source: snapshot.source },
        }
      }

      const result = await callClaudeCode(input, dataDir, snapshot.env)
      if (raw?.action === 'adapter.launch') {
        const authEnv = await resolveTeamsAuthEnvironment(callPlugin)
        const inv = (result as { invocation: { command: string; args: string[]; environment?: Record<string, string>; unsetEnvironment?: string[] } }).invocation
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
    call: (input: unknown, callPlugin?: CallClientPlugin, caller?: ClientPluginCaller): Promise<unknown> => ctx.observe.run('agent.adapter.claude-code', {
      componentId: 'agent-adapter-claude-code',
      version,
      'component.role': 'client',
      'release.id': `agent-adapter-claude-code@${version}`,
      stateScope: 'process',
    }, () => call(input, callPlugin, caller)),
  }
  ctx.provide('agent-adapter-claude-code', { ...api, call: observeNativeCalls('agent-adapter-claude-code', version, ctx.observe, withRemoteTools(api.call, {
    environmentKeys: ['CLAUDE_CONFIG_DIR'],
    dataDir: config?.dataDir, key: 'ICODE_CLAUDE_COMMAND', executable: 'claude', busy, native: () => native,
    release: async () => {
      await native?.dispose(); native = undefined; binding = undefined
    },
  })) })
}
claudeCodeAdapter.inject = ['observe']
