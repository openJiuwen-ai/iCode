// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export interface TaskTransitionCommand {
  action: string
  scope: { projectId: string; taskId?: string; nodeId?: string }
  input?: unknown
}

export interface TaskTransitionGuardOptions {
  windowMs?: number
  maxEntries?: number
  now?: () => number
}

export interface TaskTransitionCheckOptions {
  confirmTransition?: boolean
  turnId?: string
  scopeKey?: string
}

interface TaskTransitionRecord {
  turnId?: string
  updatedAt: number
  completedNodeIds: Set<string>
  lastCompletedNodeId?: string
  reopenedInScope: boolean
  requirementsUpdatedInScope: boolean
}

const DEFAULT_WINDOW_MS = 10 * 60 * 1000
const DEFAULT_MAX_ENTRIES = 256

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normalizedTurnId(explicit?: string): string | undefined {
  const raw = explicit ?? process.env.ICODE_TURN_ID
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 && trimmed.length <= 256 ? trimmed : undefined
}

export class TaskCliTransitionGuard {
  private readonly windowMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly records = new Map<string, TaskTransitionRecord>()

  constructor(options: TaskTransitionGuardOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.now = options.now ?? (() => Date.now())
  }

  private keyFor(command: TaskTransitionCommand, scopeKey?: string): string | undefined {
    const taskId = command.scope.taskId
    if (!taskId) return undefined
    return `${scopeKey ?? 'default'}|${command.scope.projectId}|${taskId}`
  }

  private activeRecord(key: string, turnId?: string): TaskTransitionRecord | undefined {
    const existing = this.records.get(key)
    if (!existing) return undefined
    if (turnId !== undefined) {
      if (existing.turnId !== turnId) {
        this.records.delete(key)
        return undefined
      }
      return existing
    }
    if (this.now() - existing.updatedAt > this.windowMs) {
      this.records.delete(key)
      return undefined
    }
    return existing
  }

  private ensureRecord(key: string, turnId?: string): TaskTransitionRecord {
    const existing = this.activeRecord(key, turnId)
    if (existing) {
      existing.updatedAt = this.now()
      return existing
    }
    if (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value
      if (oldestKey !== undefined) this.records.delete(oldestKey)
    }
    const created: TaskTransitionRecord = {
      ...(turnId !== undefined ? { turnId } : {}),
      updatedAt: this.now(),
      completedNodeIds: new Set(),
      reopenedInScope: false,
      requirementsUpdatedInScope: false,
    }
    this.records.set(key, created)
    return created
  }

  checkBeforeWrite(command: TaskTransitionCommand, options: TaskTransitionCheckOptions = {}): string | undefined {
    if (options.confirmTransition === true) return undefined
    if (command.action !== 'node.complete' && command.action !== 'node.start') return undefined
    const key = this.keyFor(command, options.scopeKey)
    if (!key) return undefined
    const turnId = normalizedTurnId(options.turnId)
    const record = this.activeRecord(key, turnId)
    if (!record) return undefined

    const targetNodeId = command.scope.nodeId
    if (!targetNodeId) return undefined
    if (record.completedNodeIds.size > 0 && !record.completedNodeIds.has(targetNodeId)) {
      const prior = record.lastCompletedNodeId ?? [...record.completedNodeIds].at(-1)!
      return `confirmation-required: cross-node ${command.action} on "${targetNodeId}" right after completing "${prior}" in the same turn/window. Stop, report the completed node outcome, and ask the user whether to continue to the next node; if the user has already explicitly authorized continuing across nodes, retry with --confirm-transition.`
    }

    if (command.action === 'node.complete' && isRecord(command.input) && command.input.taskGoalAchieved === true && record.reopenedInScope) {
      return `confirmation-required: closing the task (taskGoalAchieved=true) on "${targetNodeId}" in the same turn/window as task.reopen. Confirm the reopened scope and final closure with the user first; if already explicitly authorized, retry with --confirm-transition.`
    }

    return undefined
  }

  recordAndAdvise(command: TaskTransitionCommand, receipt: unknown, options: TaskTransitionCheckOptions = {}): unknown {
    const key = this.keyFor(command, options.scopeKey)
    const turnId = normalizedTurnId(options.turnId)

    let nextStep: string | undefined
    if (command.action === 'node.complete') {
      if (key && command.scope.nodeId) {
        const record = this.ensureRecord(key, turnId)
        record.completedNodeIds.add(command.scope.nodeId)
        record.lastCompletedNodeId = command.scope.nodeId
      }
      const taskStatus = isRecord(receipt) && isRecord(receipt.data) && isRecord(receipt.data.task)
        ? receipt.data.task.status
        : undefined
      if (taskStatus !== 'completed') {
        nextStep = 'Current node is completed. Unless the user explicitly asked to continue to downstream nodes in this turn, summarize the outcome and ask the user before starting or completing another node (pass --confirm-transition only when cross-node execution is explicitly authorized).'
      }
    } else if (command.action === 'task.requirements.apply') {
      if (key) {
        const record = this.ensureRecord(key, turnId)
        record.requirementsUpdatedInScope = true
      }
      nextStep = 'Task requirements updated. Summarize the change and any affected nodes for the user; do not automatically advance or complete downstream nodes without explicit user approval.'
    } else if (command.action === 'task.reopen') {
      if (key) {
        const record = this.ensureRecord(key, turnId)
        record.reopenedInScope = true
      }
      nextStep = 'Task reopened into a new cycle. Confirm the recovery scope with the user before completing reopened nodes or closing the task again.'
    }

    if (!nextStep || !isRecord(receipt)) return receipt
    return { ...receipt, nextStep }
  }
}
