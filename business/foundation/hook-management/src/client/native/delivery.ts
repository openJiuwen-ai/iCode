// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Logger } from '@deepseek-ai/cordis'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { ObserveService } from '@icode-teams/plugin-sdk/host'
import type { HookDeliveryOutcome, HookDeliveryRequest, HookDeliveryStatus } from '../../contract.js'
import { executeHookHandler } from './handler-runner.js'
import { clientDataDirectory } from './local-handler.js'
import { findOwnedDeliveryEntry, hookEntryEnabled, type OwnedEntry } from './owned-hooks.js'
import { blockingExecutionTimeoutMs } from './run.js'
import type { NativeHookTarget } from '../../contract.js'

export type ValidateHookExecution = (entry: OwnedEntry & { target: NativeHookTarget; source: string; tool: NativeHookTarget['tool'] }) => Promise<void>

const invocationLogLimit = 1024 * 1024
const invocationLogFile = 'invocations.jsonl'
const invocationRotationFile = 'invocations.1.jsonl'
export const hookDeliveryDeadlineMs = 30_000

export interface HookInvocation {
  id: string; registrationId: string; owner: string; kind?: string; event: string; execution: string
  status: HookDeliveryStatus; startedAt: string; endedAt: string; durationMs: number
  error?: { type: string; message: string; stack?: string }
}

export interface HookReceipt { sessionId: string; source?: string }

function dispatchReceipt(value: unknown, event: string): HookReceipt | undefined {
  if (!value || typeof value !== 'object' || !('hookReceipt' in value)) return undefined
  const item = value.hookReceipt
  if (!item || typeof item !== 'object' || !('sessionId' in item) || typeof item.sessionId !== 'string'
    || !/^[a-zA-Z0-9._-]{1,128}$/.test(item.sessionId)) throw new Error('Invalid Hook receipt session id')
  if ('source' in item && item.source !== event) throw new Error('Invalid Hook receipt source')
  return { sessionId: item.sessionId, ...('source' in item ? { source: event } : {}) }
}

interface Attempt { receipt?: HookReceipt; owner: string; kind?: string; execution: 'unresolved' | 'dispatch' | 'handler'; outcome: HookDeliveryOutcome; error?: { type: string; message: string; stack?: string } }

class ValidationTimeoutError extends Error {
  constructor() {
    super('Hook deadline expired while validating its configuration')
    this.name = 'TimeoutError'
  }
}

async function runValidationWithBudget(
  validate: ValidateHookExecution,
  entry: Parameters<ValidateHookExecution>[0],
  timeoutMs: number | undefined,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new Error('Hook execution cancelled')
  if (timeoutMs === undefined && !signal) {
    await validate(entry)
    return
  }
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    throw new ValidationTimeoutError()
  }
  const validation = Promise.resolve().then(() => validate(entry))
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await new Promise<void>((resolvePromise, rejectPromise) => {
      void validation.then(() => resolvePromise(), error => rejectPromise(error))
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => rejectPromise(new ValidationTimeoutError()), timeoutMs)
        timer.unref?.()
      }
      if (signal) {
        onAbort = () => rejectPromise(new Error('Hook execution cancelled'))
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (signal && onAbort) signal.removeEventListener('abort', onAbort)
  }
}

async function resolve(request: HookDeliveryRequest, dataDir: string, dispatch: ClientPluginConfig['dispatch'], signal?: AbortSignal, validate?: ValidateHookExecution): Promise<Attempt> {
  const receivedAt = Date.now()
  const claimed = request.registrationId.split('.')[1] ?? ''
  let entry
  try { entry = await findOwnedDeliveryEntry(dataDir, request.registrationId) }
  catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error))
    return { owner: claimed, execution: 'unresolved', outcome: { status: 'rejected', error: { type: 'ledger-unreadable', message: failure.message } }, error: { type: failure.name || 'error', message: failure.message, stack: failure.stack } }
  }
  if (!entry) return { owner: claimed, execution: 'unresolved', outcome: { status: 'rejected', error: { type: 'unknown-registration', message: `Hook registration ${request.registrationId} is not registered` } } }
  const owner = entry.owner, kind = entry.tool
  if (!hookEntryEnabled(entry)) return {owner,kind,execution:'unresolved',outcome:{status:'rejected',error:{type:'disabled',message:'Hook registration is disabled'}}}
  const event = entry.target.tool === 'git' ? entry.target.kind : entry.definition.event
  if (request.event !== event) return {owner,kind,execution:'unresolved',outcome:{status:'rejected',error:{type:'event-mismatch',message:'Hook event does not match its registration'}}}
  const blockingTimeoutMs = blockingExecutionTimeoutMs(entry.definition)
  const remainingBudgetMs = (): number | undefined => {
    const elapsedMs = Date.now() - receivedAt
    return [
      request.deadlineMs === undefined ? undefined : request.deadlineMs - elapsedMs,
      entry.handler?.maxWaitMs === undefined ? undefined : entry.handler.maxWaitMs - elapsedMs,
      blockingTimeoutMs === undefined ? undefined : blockingTimeoutMs - elapsedMs,
    ].reduce<number | undefined>((minimum, value) => value === undefined ? minimum : minimum === undefined ? value : Math.min(minimum, value), undefined)
  }
  const validateBudgetMs = remainingBudgetMs()
  if (validateBudgetMs !== undefined && validateBudgetMs <= 0) {
    return { owner, kind, execution: 'unresolved', outcome: { status: 'timeout', error: { type: 'execution-timeout', message: 'Hook deadline expired while validating its configuration' } } }
  }
  try {
    if (signal?.aborted) throw new Error('Hook execution cancelled')
    if (validate) {
      await runValidationWithBudget(validate, entry, validateBudgetMs, signal)
    }
  } catch (error) {
    if (error instanceof ValidationTimeoutError) {
      return { owner, kind, execution: 'unresolved', outcome: { status: 'timeout', error: { type: 'execution-timeout', message: error.message } } }
    }
    return { owner, kind, execution: 'unresolved', outcome: { status: 'rejected', error: { type: 'configuration-invalid', message: error instanceof Error ? error.message : String(error) } } }
  }
  const remainingMs = remainingBudgetMs()
  if (remainingMs !== undefined && remainingMs <= 0) return {owner,kind,execution:'unresolved',outcome:{status:'timeout',error:{type:'execution-timeout',message:'Hook deadline expired while validating its configuration'}}}
  if (entry.handler) {
    const result = await executeHookHandler(request.registrationId,clientDataDirectory(dataDir),signal,request.payload,remainingMs,request.context)
    const status = result.exitCode === 124 ? 'timeout' as const : result.exitCode === 130 && signal?.aborted ? 'rejected' as const : 'delivered' as const
    return {owner,kind,execution:'handler',outcome:{status,...result,...(status==='timeout'?{error:{type:'handler-timeout',message:'Hook handler exceeded its timeout'}}:status==='rejected'?{error:{type:'cancelled',message:'Hook execution cancelled'}}:{})}}
  }
  if (entry.delivery === undefined) return {owner,kind,execution:'unresolved',outcome:{status:'rejected',error:{type:'not-deliverable',message:`Hook registration ${request.registrationId} does not declare a delivery action`}}}
  if (!dispatch) return { owner, kind, execution: 'unresolved', outcome: { status: 'rejected', error: { type: 'no-dispatch-channel', message: 'The host dispatch channel is unavailable' } } }
  const deadlineMs = remainingMs ?? hookDeliveryDeadlineMs
  try {
    const response = await dispatch.call(owner, {
      action: entry.delivery.action, event: request.event, payload: request.payload,
      ...(entry.target.tool === 'git' ? { registrationId: entry.registrationId, target: entry.target.repo } : {}),
      ...(request.auth === undefined ? {} : { auth: request.auth }),
    }, { timeoutMs: deadlineMs, signal })
    return { owner, kind, execution: 'dispatch', receipt: dispatchReceipt(response, request.event), outcome: { status: 'delivered' } }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') return { owner, kind, execution: 'dispatch', outcome: { status: 'timeout', error: { type: 'dispatch-timeout', message: error.message } }, error: { type: 'dispatch-timeout', message: error.message } }
    const failure = error instanceof Error ? error : new Error(String(error))
    const type = failure.name || 'error'
    return { owner, kind, execution: 'dispatch', outcome: { status: 'rejected', error: { type, message: failure.message } }, error: { type, message: failure.message, stack: failure.stack } }
  }
}

async function fileSize(path: string): Promise<number> {
  try { return (await stat(path)).size }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0; throw error }
}

let logTail: Promise<void> = Promise.resolve()
async function writeInvocation(dataDir: string, invocation: HookInvocation, logger: Logger): Promise<void> {
  try {
    const directory = join(dataDir, 'hook-management')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, invocationLogFile), line = JSON.stringify(invocation) + '\n'
    if (await fileSize(path) + Buffer.byteLength(line) > invocationLogLimit) {
      await rm(join(directory, invocationRotationFile), { force: true })
      await rename(path, join(directory, invocationRotationFile))
    }
    await appendFile(path, line)
  } catch (error) {
    logger.error('hook-management.invocation.log.failed', error)
  }
}

async function recordInvocation(dataDir:string,invocation:HookInvocation,logger:Logger) {
  const next = logTail.then(()=>writeInvocation(dataDir,invocation,logger))
  logTail=next.then(()=>undefined,()=>undefined)
  return next
}

export async function deliverHook(request: HookDeliveryRequest, dataDir: string, dispatch: ClientPluginConfig['dispatch'], observe: ObserveService, logger: Logger, signal?: AbortSignal, validate?: ValidateHookExecution, executionId?: string, onReceipt?: (receipt: HookReceipt) => void): Promise<HookDeliveryOutcome> {
  const startedAt = new Date()
  return await observe.run('hook.deliver', { componentId: 'hook-management', 'hook.registration': request.registrationId, 'hook.event': request.event }, async operation => {
    operation.event('hook.deliver.received', { 'hook.action': request.action })
    const attempt = await resolve(request, dataDir, dispatch, signal,validate)
    operation.result({ outcome: attempt.outcome.status })
    const endedAt = new Date()
    await recordInvocation(dataDir, {
      id: executionId ?? operation.id, registrationId: request.registrationId, owner: attempt.owner, event: request.event,
      ...(attempt.kind === undefined ? {} : { kind: attempt.kind }), execution: attempt.execution, status: attempt.outcome.status,
      startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), durationMs: endedAt.getTime() - startedAt.getTime(),
      ...(attempt.error === undefined ? {} : { error: attempt.error }),
    }, logger)
    if (attempt.receipt) onReceipt?.(attempt.receipt)
    return attempt.outcome
  })
}
