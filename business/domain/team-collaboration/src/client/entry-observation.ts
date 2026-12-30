// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomBytes } from 'node:crypto'
import { agentRuntimeEvent, type AgentRun, type AgentEntry } from '@icode-teams/plugin-sdk/host'
import { agentExecutionPhaseTrace, classifyAgentExecutionError } from '@icode-teams/plugin-sdk/host'
import { ambiguousExternalError } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import type { ObserveService } from '@icode-teams/plugin-sdk/host'
import type { ICodeEntryCommand, ICodeEntryResult } from '../../contracts/icode-entry.js'
import { entryReceipt } from './entry-measurement.js'

const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

function entryOutcome(value: ICodeEntryResult) {
  const receipt = entryReceipt(value)
  if (receipt === 'opened') return 'completed'
  if (receipt === 'failed' || receipt === 'unknown') return receipt
  return 'waiting'
}

const entryErrorOutcome = (error: unknown, category = classifyAgentExecutionError(error)) =>
  category === 'timeout' || ambiguousExternalError(error)?.outcome === 'unknown' ? 'unknown' : 'failed'

const entryBusinessResult = (outcome: ReturnType<typeof entryOutcome>) => outcome === 'completed'
  ? { event: 'collab.icode.opened', outcome: 'completed' }
  : outcome === 'waiting' ? { event: 'collab.icode.waiting', outcome: 'pending' }
    : outcome === 'unknown' ? { event: 'collab.icode.unknown', outcome: 'pending' }
      : { event: 'collab.icode.failed', outcome: 'failed' }

export async function observeEntryJob(observe: ObserveService, version: string, command: ICodeEntryCommand, run: () => Promise<ICodeEntryResult>, hasPending?: () => Promise<boolean>) {
  const identity = { componentId: 'team-collaboration', version, 'operation.id': command.operationId, action: command.action,
    'entry.scope': command.scope.taskId ? 'task' : 'project' }
  const job = await observe.run('collab.icode.job', identity, async operation => {
    let unconfirmed: { error: unknown } | undefined
    const attempt = await observe.run(agentExecutionPhaseTrace, {
      componentId: identity.componentId, version, 'operation.id': command.operationId, action: command.action,
      'execution.phase': 'request',
      'execution.mode': 'collaboration',
      'execution.operationKey': digest('operation', command.scope.projectId, command.operationId),
      ...(command.scope.taskId ? { 'execution.taskKey': digest('task', command.scope.projectId, command.scope.taskId) } : {}),
      ...(command.scope.taskId && command.scope.nodeId ? { 'execution.stepKey': digest('step', command.scope.projectId, command.scope.taskId, command.scope.nodeId) } : {}),
    }, async phase => {
      const value = await observeEntry(command, run, snapshot => observe.event(agentRuntimeEvent, {
        componentId: identity.componentId, version, 'runtime.schema': 1, snapshot: JSON.stringify(snapshot),
      }), async error => {
        const category = classifyAgentExecutionError(error)
        const pending = hasPending ? await hasPending() : entryErrorOutcome(error, category) === 'unknown'
        const outcome = pending ? 'unknown' : 'failed'
        phase.result({ outcome, errorCategory: category })
        if (outcome === 'failed') phase.event('agent.execution.phase.failed', { 'execution.phase': 'request', 'error.category': category })
        else unconfirmed = { error }
        return outcome
      })
      const outcome = entryOutcome(value)
      const category = outcome === 'failed' ? 'session' : undefined
      phase.result({ outcome, ...(category ? { errorCategory: category } : {}) })
      if (outcome === 'failed') phase.event('agent.execution.phase.failed', { 'execution.phase': 'request', 'error.category': category })
      return { value, outcome } as const
    }).catch((error: unknown) => {
      if (!unconfirmed || !Object.is(unconfirmed.error, error)) throw error
      return unconfirmed
    })
    const business = entryBusinessResult('error' in attempt ? 'unknown' : attempt.outcome)
    operation.event(business.event, { ...identity, outcome: business.outcome })
    if ('error' in attempt) {
      operation.result({ outcome: 'unknown' })
      return attempt
    }
    const result = attempt.value
    operation.result({ outcome: result.status })
    if (result.status === 'attention' && attempt.outcome !== 'waiting') {
      observe.event('collab.icode.attention', {
        ...identity, 'request.id': result.requestId, recovery: result.recovery, reason: result.reason,
      }, new Error(command.mode === 'new' ? '未能确认 iCode 会话创建成功' : '未能确认 iCode 会话打开成功'))
    }
    return attempt
  })
  if ('error' in job) throw job.error
  return job.value
}

export async function observeEntry(command: ICodeEntryCommand, run: () => Promise<ICodeEntryResult>, emit: (run: AgentRun) => void,
  onError: (error: unknown) => 'unknown' | 'failed' | Promise<'unknown' | 'failed'> = entryErrorOutcome) {
  const started = performance.now()
  const runId = randomBytes(16).toString('hex')
  const { projectId, taskId, nodeId } = command.scope
  const identity = {
    operationKey: digest('operation', projectId, command.operationId),
    ...(taskId && { taskKey: digest('task', projectId, taskId) }),
    ...(taskId && nodeId && { stepKey: digest('step', projectId, taskId, nodeId) }),
  }
  let sequence = 0
  const publish = (status: AgentEntry['status']) => emit({
    runId, sequence: ++sequence, elapsedMs: Math.floor(performance.now() - started),
    process: 'unobserved', turn: 'unobserved', entry: { ...identity, status },
  })
  publish('running')
  let result: ICodeEntryResult
  try {
    result = await run()
  } catch (error) {
    publish(await onError(error) === 'unknown' ? 'attention' : 'failed')
    throw error
  }
  publish(result.status)
  return result
}
