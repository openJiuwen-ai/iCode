// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { resolvePiCommand } from '../shared/pi-command.js'
import type { AgentToolState } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
import type { AgentEnvironmentSnapshot } from '@icode-teams/plugin-sdk/node/local-terminal'
import { resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'
import { launchPathIdentity, launchContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'
import { piConfigurationRoot } from './configuration-files.js'
import { resolveWindowsPiShim } from './windows-shim.js'

export const piProbeTimeoutMs = 20_000
export async function piInvocation(snapshot: AgentEnvironmentSnapshot) {
  const value = resolvePiCommand({}, snapshot.env), launcher = await resolveCliEntry(value.command, snapshot.env)
  const explicitArgs = await Promise.all(value.args.map(async arg => {
    const path = isAbsolute(arg) ? arg : resolve(arg)
    if (!(await stat(path)).isFile()) throw new Error('Pi launch script is unavailable')
    return path
  }))
  const { command, args } = explicitArgs.length
    ? { command: launcher, args: explicitArgs }
    : await resolveWindowsPiShim(launcher, () => resolveCliEntry('node.exe', snapshot.env))
  const entry = args[0] ?? command, target = await realpath(entry), configRoot = piConfigurationRoot(snapshot.env)
  const files = await Promise.all([...new Set([launcher, command, ...args])].map(launchPathIdentity))
  const binding = launchContextDigest({ adapterId: 'pi', entry, target, command, args, files, configRoot, generation: snapshot.generation, environment: snapshot.env })
  return { command, args, entry, target, configRoot, binding }
}
export type PiInvocation = Awaited<ReturnType<typeof piInvocation>>

export function piVersionProbe(observe: Context['observe']) {
  const pending = new Map<string, Promise<AgentToolState>>()
  return (invocation: PiInvocation, environment: NodeJS.ProcessEnv): Promise<AgentToolState> => {
    const existing = pending.get(invocation.binding)
    if (existing) return existing
    const task = observe.run('agent.pi.probe', { componentId: 'agent-adapter-pi' }, async operation => {
      const result = await new CommandAgentToolProvider({ id: 'pi', name: 'Pi', icon: 'terminal', command: invocation.command, args: invocation.args, environment, timeoutMs: piProbeTimeoutMs, capabilities: ['agent.run', 'project.edit'] }).probe()
      operation.result({ outcome: result.probe!.status, durationMs: result.probe!.durationMs, timeoutMs: piProbeTimeoutMs })
      return result
    }).finally(() => { if (pending.get(invocation.binding) === task) pending.delete(invocation.binding) })
    pending.set(invocation.binding, task)
    return task
  }
}
export function piProbeFailure(provider: AgentToolState): string {
  return provider.probe?.status === 'timeout'
    ? `已找到 Pi，但版本检查超时（${provider.probe.timeoutMs / 1000} 秒）；请重新探测。`
    : provider.lastError ?? 'Pi 未返回有效版本，请重新探测。'
}
export function requirePiVersion(provider: AgentToolState): string {
  if (!provider.detected || provider.health !== 'healthy' || !provider.version) throw new Error(piProbeFailure(provider))
  return provider.version
}
