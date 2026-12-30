// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import { getActiveRemoteDesktop, sharedRemoteToolKeys, type RemoteToolEnvironment } from '../plugin-contracts/remote-delegation.js'
import { RemoteCliSelection, type RemoteCliOptions } from './remote-cli-selection.js'
import { failureSummary, searchedDirectories } from './search-observation.js'
import { checkedSessionCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'

const scope = new AsyncLocalStorage<RemoteToolEnvironment>()
export const remoteTools = () => scope.getStore()

export function remoteLaunchEnvironment(environment?: Record<string, string>, unset?: readonly string[], snapshot = remoteTools()) {
  const inherited = { ...snapshot?.values }
  for (const key of unset ?? []) delete inherited[key]
  return { ...inherited, ...environment }
}

export function toolProcessEnvironment(): NodeJS.ProcessEnv {
  const snapshot = remoteTools()
  return snapshot ? { ...process.env, ...snapshot.values } : process.env
}

export function withRemoteTools<A extends unknown[]>(call: (...args: A) => Promise<unknown>, settings?: RemoteCliOptions | { environmentKeys: readonly string[] }) {
  const desktop = getActiveRemoteDesktop()
  const read = desktop?.toolEnvironment
  if (!read || process.platform !== 'linux') return call
  const options = settings && 'key' in settings ? settings : undefined
  const keys = new Set<string>([...sharedRemoteToolKeys, ...(settings?.environmentKeys ?? [])])
  if (options) keys.add(options.key)
  if (options?.scriptKey) keys.add(options.scriptKey)
  const selection = options?.dataDir ? new RemoteCliSelection(options, desktop.endpointId) : undefined
  let active: RemoteToolEnvironment | undefined
  let activeIdentity: string | undefined
  let readers = 0
  let bindingUsers = 0
  let switching: Promise<void> | undefined
  return async (...args: A) => {
    const input = args[0] as { command?: Record<string, unknown>; installation?: { entry?: string; target?: string } }
    const command = input?.command ?? (input as Record<string, unknown>)
    const action = command?.action
    if (action === 'adapter.describe') {
      const description = await call(...args) as { actions: string[] }
      return selection ? { ...description, actions: [...description.actions, ...selection.actions] } : description
    }
    const shell = await read(action === 'adapter.probe' && command.refreshEnvironment === true)
    const values = Object.fromEntries(Object.entries(shell.values).filter(([key]) => keys.has(key)))
    const current = { ...shell, values }
    const invoke = (view: RemoteToolEnvironment, request: unknown) => {
      const forwarded = [...args] as A
      forwarded[0] = request
      return scope.run(view, call, ...forwarded)
    }
    if (selection && typeof action === 'string' && selection.actions.includes(action)) {
      if ((args[2] as { componentId?: string } | undefined)?.componentId !== 'agent-management') throw new Error('Manual CLI selection requires Agent management')
      return selection.handle(command, current, view => invoke(view, { action: 'adapter.probe' }), () => readers > 0 || !!switching)
    }
    const applied = await selection?.apply(current)
    const selected = applied?.selected
    const view = applied?.view ?? current
    const stoppingChat = action === 'chat.stop' || action === 'chat.reset'
    if (applied?.invalid && !stoppingChat) {
      if (action === 'native.cancel' && (args[2] as { componentId?: string })?.componentId === 'agent-execution'
        && applied.invalid.resolvedEntry && input.installation?.entry === applied.invalid.resolvedEntry
        && input.installation.target === applied.invalid.target) {
        const native = options?.native?.()
        if (native?.hasActiveSessions()) return native.call(checkedSessionCommand(command))
      }
      const issue = '已指定的安装入口失效，请重新检查路径或恢复自动查找。'
      if (action === 'adapter.probe') return {
        provider: { detected: false, health: 'unavailable', lastError: issue },
        environment: { canRefresh: false, generation: current.generation, source: 'remote-shell' },
        remote: { issue, selected, manual: true, state: current.state, shell: current.shell },
      }
      throw new Error(issue)
    }
    if (switching) await switching
    let snapshot = view
    let pinned = false
    if (active && activeIdentity === applied?.identity && isDeepStrictEqual(active.values, view.values)) {
      snapshot = { ...view, generation: active.generation }
    } else if (active && options) {
      pinned = options.busy() || bindingUsers > 0 || view.attempt < active.attempt
      if (pinned) snapshot = active
      else {
        switching = options.release().finally(() => { switching = undefined })
        await switching
      }
    }
    if (!pinned && (!active || snapshot.attempt >= active.attempt)) {
      active = snapshot
      activeIdentity = applied?.identity
    }
    readers++
    const usesBinding = typeof action === 'string' && /^(native|chat|session)\./.test(action)
    if (usesBinding) bindingUsers++
    try {
      const paths = new Set<string>()
      const result = action === 'adapter.probe' ? await searchedDirectories.run(paths, () => invoke(snapshot, input)) : await invoke(snapshot, input)
      if (action === 'adapter.probe' && result && typeof result === 'object') {
        const issue = failureSummary((result as { provider?: Parameters<typeof failureSummary>[0] }).provider)
        return { ...result, remote: { selected, pinned, manual: !!selection, generation: snapshot.generation,
          state: current.state, failure: current.failure, shell: current.shell, ...(issue ? { issue, directories: [...paths] } : {}) } }
      }
      if (action === 'adapter.launch' && result && typeof result === 'object' && 'invocation' in result) {
        const invocation = result.invocation as { environment?: Record<string, string>; unsetEnvironment?: string[] }
        return { ...result, invocation: { ...invocation, environment: remoteLaunchEnvironment(invocation.environment, invocation.unsetEnvironment, snapshot) } }
      }
      return result
    } finally {
      if (usesBinding) bindingUsers--
      readers--
    }
  }
}
