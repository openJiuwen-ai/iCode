// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ProjectRequestError, record } from '@icode-teams/plugin-sdk/ui/workspace'
import type { SessionStepItem } from '@icode-teams/internal-collab-ui/assistant'

const definiteRejectStatuses = new Set([400, 401, 403, 404, 422])

export const FORK_STAGE_POLL_INTERVAL_MS = 200
export const FORK_STAGE_TRANSITION_DELAY_MS = 50
export const FORK_MAX_STAGE_POLLS = 180
export const FORK_LONG_CALL_TIMEOUT_MS = 300_000

export function forkSteps(
  stage: string,
  historyLoaded: boolean,
  done: boolean,
  hasTaskScope: boolean,
  isContextPackage: boolean,
  hasSnapshot: boolean,
): SessionStepItem[] {
  const readLabel = hasSnapshot ? '读取快照' : '读取上下文'
  const loadLabel = isContextPackage ? '加载上下文包' : hasTaskScope ? '写入历史与上下文' : '写入历史'
  if (done) {
    return [
      { label: readLabel, state: 'done' },
      { label: '创建新会话', state: 'done' },
      { label: loadLabel, state: 'done' },
      { label: '打开窗口', state: 'done' },
    ]
  }
  const reading = stage === 'materializing' || !stage
  const creating = stage === 'preparing' || stage === 'importing'
  const opening = stage === 'loaded' || stage === 'open-unknown'
  const loadingHistory = !opening && (stage === 'prepared' || stage === 'imported' || stage === 'verifying' || stage === 'load-unknown' || (historyLoaded && stage !== 'opened'))
  return [
    { label: readLabel, state: reading ? 'active' : 'done' },
    { label: '创建新会话', state: reading ? 'pending' : creating ? 'active' : 'done' },
    { label: loadLabel, state: reading || creating ? 'pending' : loadingHistory ? 'active' : 'done' },
    { label: '打开窗口', state: opening ? 'active' : 'pending' },
  ]
}

export type ForkAutoStep =
  | { kind: 'prepare'; delayMs: number }
  | { kind: 'observe'; step: 'get' | 'load' | 'open'; delayMs: number }

export interface ForkProgressDecision {
  mode: 'idle' | 'creating' | 'unknown' | 'failed' | 'done'
  autoStep?: ForkAutoStep
}

export function resolveForkProgress(input: {
  hasPending: boolean
  stage: string
  done: boolean
  isFailed: boolean
  taskBlocked: boolean
  error: string
  activeFlow: boolean
  pollExhausted: boolean
  terminalStatus?: string
  hasHandoff?: boolean
}): ForkProgressDecision {
  if (!input.hasPending) return { mode: 'idle' }
  if (input.done) return { mode: 'done' }
  if (input.isFailed) return { mode: 'failed' }
  if (input.taskBlocked || Boolean(input.error) || input.pollExhausted) {
    return { mode: 'unknown' }
  }
  if (!input.stage) {
    return input.activeFlow ? { mode: 'creating' } : { mode: 'unknown' }
  }
  if (input.stage === 'materializing') {
    return { mode: 'creating', autoStep: { kind: 'prepare', delayMs: FORK_STAGE_TRANSITION_DELAY_MS } }
  }
  if (input.stage === 'preparing') {
    return { mode: 'creating', autoStep: { kind: 'observe', step: 'get', delayMs: FORK_STAGE_POLL_INTERVAL_MS } }
  }
  if (input.stage === 'prepared') {
    return { mode: 'creating', autoStep: { kind: 'observe', step: 'load', delayMs: FORK_STAGE_TRANSITION_DELAY_MS } }
  }
  if (input.stage === 'loaded') {
    if (input.terminalStatus === 'manual-required') {
      return { mode: 'unknown' }
    }
    return { mode: 'creating', autoStep: { kind: 'observe', step: 'open', delayMs: FORK_STAGE_TRANSITION_DELAY_MS } }
  }
  if (input.stage === 'load-unknown' || input.stage === 'open-unknown') {
    if (input.hasHandoff) {
      return { mode: 'unknown' }
    }
    if (input.activeFlow) {
      return { mode: 'creating', autoStep: { kind: 'observe', step: 'get', delayMs: FORK_STAGE_POLL_INTERVAL_MS } }
    }
    return { mode: 'unknown' }
  }
  return { mode: 'creating' }
}

export function isTaskContextComplete(context: Record<string, unknown> | undefined): boolean {
  if (!context) return false
  const association = context.association && typeof context.association === 'object' && !Array.isArray(context.association)
    ? (context.association as Record<string, unknown>)
    : undefined
  return context.context === 'loaded'
    && context.start === 'started'
    && association?.status === 'linked'
}

export interface ForkOperation {
  launchPending?: boolean
  requestId: string
  command: Record<string, unknown>
  receipt?: Record<string, unknown>
}

interface SessionForkOperationConfig {
  scopeField: 'projectId' | 'sessionId'
  scopeValue: string
  prefix: string
  allowTaskScope: boolean
  corruptMessage: string
}

export class SessionForkOperation {
  value?: ForkOperation
  constructor(
    private readonly key: string,
    private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    private readonly call: (command: Record<string, unknown>) => Promise<unknown>,
    private readonly cfg: SessionForkOperationConfig,
  ) {
    const saved = storage.getItem(key)
    if (saved !== null) {
      const value = record(JSON.parse(saved)), command = record(value.command)
      if (
        typeof value.requestId !== 'string'
        || command.requestId !== value.requestId
        || command[cfg.scopeField] !== cfg.scopeValue
        || command.action !== `${this.actionPrefix(command)}.prepare`
      ) {
        throw new Error(cfg.corruptMessage)
      }
      this.value = value as unknown as ForkOperation
    }
  }
  private actionPrefix(command: Record<string, unknown>): string {
    return this.cfg.allowTaskScope && command.targetScope ? 'task.session.fork' : this.cfg.prefix
  }
  private save() { this.storage.setItem(this.key, JSON.stringify(this.value)) }
  private releaseRejected() {
    const saved = this.storage.getItem(this.key)
    if (saved !== null && record(JSON.parse(saved)).requestId === this.value?.requestId) this.storage.removeItem(this.key)
    this.value = undefined
  }
  async prepare(command?: Record<string, unknown>) {
    if (command) {
      if (this.value || this.storage.getItem(this.key) !== null) throw new Error('请先完成原接续请求')
      const requestId = crypto.randomUUID()
      this.value = {
        requestId,
        command: { ...command, action: `${this.actionPrefix(command)}.prepare`, [this.cfg.scopeField]: this.cfg.scopeValue, requestId },
      }
      this.save()
    }
    if (!this.value) throw new Error('尚未选择会话版本')
    try {
      return this.accept(await this.call(this.value.command))
    } catch (cause) {
      if (
        !this.value.launchPending
        && !this.value.receipt
        && cause instanceof ProjectRequestError
        && (definiteRejectStatuses.has(cause.status)
          || (cause.status === 413 && cause.code === 'capacity-exceeded')
          || (this.cfg.allowTaskScope && cause.status === 409 && cause.code === 'task-context-stale'))
      ) {
        this.releaseRejected()
      }
      throw cause
    }
  }
  async observe(action: 'get' | 'load' | 'open') {
    if (!this.value) throw new Error('没有接续请求')
    const pending = this.value
    const wasUncertain = pending.launchPending
    if (action !== 'get') { pending.launchPending = true; this.save() }
    try {
      return this.accept(await this.call({
        action: `${this.actionPrefix(pending.command)}.${action}`,
        [this.cfg.scopeField]: this.cfg.scopeValue,
        requestId: pending.requestId,
      }))
    } catch (cause) {
      if (
        this.cfg.allowTaskScope
        && action === 'load'
        && !wasUncertain
        && pending.receipt?.stage === 'prepared'
        && pending.command.action === 'task.session.fork.prepare'
        && cause instanceof ProjectRequestError
        && cause.status === 409
        && cause.code === 'task-context-stale'
      ) {
        this.releaseRejected()
      }
      throw cause
    }
  }
  private accept(raw: unknown) {
    const result = record(raw)
    if (!this.value || result.requestId !== this.value.requestId || typeof result.stage !== 'string') throw new Error('接续回执与原请求不一致')
    const context = this.cfg.allowTaskScope && result.taskContext ? record(result.taskContext) : undefined
    this.value.launchPending = result.stage === 'load-unknown'
      || result.stage === 'open-unknown'
      || context?.start === 'unknown'
      || context?.context === 'unknown'
      || context?.context === 'awaiting-read'
    this.value.receipt = result
    this.save()
    return result
  }
  finish() {
    const receipt = this.value?.receipt
    const context = this.cfg.allowTaskScope && receipt?.taskContext ? record(receipt.taskContext) : undefined
    const complete = this.cfg.allowTaskScope && this.value?.command.action === 'task.session.fork.prepare'
      ? isTaskContextComplete(context)
      : receipt?.stage === 'opened'
    if (!complete) throw new Error('原接续尚未完成')
    this.storage.removeItem(this.key)
    this.value = undefined
  }
  discardFailed() {
    const receipt = this.value?.receipt
    const context = this.cfg.allowTaskScope && receipt?.taskContext ? record(receipt.taskContext) : undefined
    const terminalFailed = receipt?.stage === 'failed'
      || context?.preparation === 'failed'
      || context?.start === 'failed'
    if (!terminalFailed) throw new Error('仅已明确失败的接续请求可放弃重试')
    this.storage.removeItem(this.key)
    this.value = undefined
  }
}

export class ProjectForkOperation extends SessionForkOperation {
  constructor(
    key: string,
    storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    call: (command: Record<string, unknown>) => Promise<unknown>,
    projectId: string,
    prefix = 'project-session.fork',
  ) {
    super(key, storage, call, {
      scopeField: 'projectId',
      scopeValue: projectId,
      prefix,
      allowTaskScope: true,
      corruptMessage: '本机会话接续记录损坏',
    })
  }
}

export class PersonalForkOperation extends SessionForkOperation {
  constructor(
    key: string,
    storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
    call: (command: Record<string, unknown>) => Promise<unknown>,
    sessionId: string,
  ) {
    super(key, storage, call, {
      scopeField: 'sessionId',
      scopeValue: sessionId,
      prefix: 'personal-session.fork',
      allowTaskScope: false,
      corruptMessage: '本机个人会话接续记录损坏',
    })
  }
}
