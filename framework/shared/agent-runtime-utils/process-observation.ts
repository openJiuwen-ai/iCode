// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { instanceKey } from './execution-identity.js'
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { agentRuntimeEvent, type AgentRun, type ProcessResources } from '../plugin-contracts/agent-runtime.js'
import type { ObserveService } from '../plugin-contracts/observation.js'

type ProcessObservation =
  | { process: 'starting' | 'spawn-failed' }
  | { process: 'spawned'; resources?: ProcessResources }
  | { process: 'exited'; exitCode?: number; signal?: NodeJS.Signals; requested: boolean }

type Sink = (run: AgentRun) => void
const owner = new AsyncLocalStorage<{ sink: Sink; watch: ObserveService['watchChild'] }>()

export function observeNativeCalls<Args extends unknown[], Result>(
  componentId: string, version: string,
  observe: Pick<ObserveService, 'event' | 'watchChild'> & Partial<Pick<ObserveService, 'headers'>>,
  call: (...args: Args) => Result,
) {
  const emit = AsyncResource.bind((run: AgentRun, operationId?: string) => observe.event(agentRuntimeEvent, {
    componentId, version, 'runtime.schema': 1, snapshot: JSON.stringify(run),
    ...(operationId ? { 'operation.id': operationId } : {}),
  }))
  const adapterId = componentId === 'agent-adapter-icode' ? 'chrys' : componentId.slice('agent-adapter-'.length)
  return (...args: Args) => {
    const envelope = args[0] as { installation?: { id?: unknown } } | undefined
    const id = envelope?.installation?.id
    const key = typeof id === 'string' && id ? instanceKey({ adapterId, instanceId: id, environment: 'local' }) : undefined
    const operationId = observe.headers?.()['x-icode-operation-id']
    const sink: Sink = key ? run => emit({ ...run, instanceKey: key }, operationId) : run => emit(run, operationId)
    return owner.run({ sink, watch: observe.watchChild }, call, ...args)
  }
}

function processSink(emit: Sink) {
  const started = performance.now()
  const runId = randomBytes(16).toString('hex')
  let sequence = 0
  return (state: ProcessObservation) => emit({
    ...state, runId, sequence: ++sequence, turn: 'unobserved', elapsedMs: Math.floor(performance.now() - started),
  })
}

export function observeChild(child: ChildProcess, requested: () => boolean) {
  const scope = owner.getStore()
  if (!scope) return
  const publish = processSink(scope.sink)
  child.once('spawn', () => {
    publish({ process: 'spawned' })
    scope.watch?.(child, resources => {
      if (child.exitCode === null && child.signalCode === null) publish({ process: 'spawned', resources })
    })
  })
  child.once('close', (code, signal) => {
    publish(child.pid === undefined ? { process: 'spawn-failed' }
      : { process: 'exited', exitCode: code ?? undefined, signal: signal ?? undefined, requested: requested() })
  })
}
