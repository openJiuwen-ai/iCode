// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type {
  TaskBudgetView, TaskCategory, TaskCheckpointView, TaskDiscardReason, TaskQueueStatus, TaskRejectionCode, TaskState, TaskStatsView, TaskView,
} from '../contract.js'
import { SIDE_QUESTION_STAGE } from './client-runtime.js'


const TASKS_DIR = 'queue/tasks'
const INBOX_DIR = 'queue/inbox'
const DISCARDED_DIR = 'queue/tasks/discarded'
const COUNTERS_FILE = 'state/task-counters.json'
const INDEX_FILE = 'index.json'
export const MAX_TASKS_PER_CATEGORY = 64
const SESSION_HISTORY_LIMIT = 10
const SCHEMA = 2

export const TASK_CATEGORIES: readonly TaskCategory[] = ['session', 'other', 'workspace']
const DIRECTORY_OF: Record<TaskCategory, string> = { session: 'sessions', other: 'other', workspace: 'workspace' }

export interface TaskBudgetPolicy {
  initialMs: number
  stepMs: number
  maxRetries: number
}

export const TASK_BUDGET_POLICY: Record<TaskCategory, TaskBudgetPolicy> = {
  session: { initialMs: 45_000, stepMs: 15_000, maxRetries: 4 },
  workspace: { initialMs: 120_000, stepMs: 0, maxRetries: 0 },
  other: { initialMs: 20_000, stepMs: 10_000, maxRetries: 3 },
}

const STAGE_BUDGET_POLICY: Record<string, TaskBudgetPolicy> = {
  'other:workspace': { initialMs: 120_000, stepMs: 0, maxRetries: 0 },
}

export const budgetPolicyFor = (category: TaskCategory, stage: string): TaskBudgetPolicy =>
  STAGE_BUDGET_POLICY[`${category}:${stage}`] ?? TASK_BUDGET_POLICY[category]

export const budgetMsFor = (policy: TaskBudgetPolicy, retries: number): number => policy.initialMs + policy.stepMs * retries

export interface TaskLogger {
  warn(message: string, detail?: unknown): void
  info?(message: string, detail?: unknown): void
}

export interface TaskCheckpoint {
  stage: string
  cursor: string
  payload: Record<string, unknown>
}

export interface TaskStats {
  executedMs: number
  interruptions: number
  retries: number
}

export type SessionUploadState = { state: TaskState | 'waiting'; reason?: string }

export interface TaskEnvelope {
  retryTimes?: string[]
  source?: string
  schema: 2
  id: string
  category: TaskCategory
  subject: string
  state: TaskState
  checkpoint: TaskCheckpoint
  budget: { currentMs: number; stepMs: number }
  stats: TaskStats
  availableAt?: number
  consumedMs: number
  admittedSeq: number
  createdAt: string
  updatedAt: string
  targetSha?: string
  repositoryRoot?: string
  lastFailure?: string
  blockedBy?: string
  blockedSince?: string
  discardReason?: TaskDiscardReason
}

export interface SubmitTaskRequest {
  scan?: boolean
  source?: string
  waitForCapacity?: boolean
  category: TaskCategory
  subject: string
  stage: string
  checkpoint?: TaskCheckpoint
  targetSha?: string
  repositoryRoot?: string
}

export type SubmitTaskResult =
  | { outcome: 'queued'; task: TaskView; replaced: boolean }
  | { outcome: 'rejected'; code: TaskRejectionCode; reason: string }

export type SliceOutcome =
  | { outcome: 'done'; executedMs: number; checkpoint?: TaskCheckpoint }
  | { outcome: 'yield'; executedMs: number; checkpoint?: TaskCheckpoint; note?: string }
  | { outcome: 'blocked'; gate: 'gate'; blockedBy: string; executedMs: number; checkpoint?: TaskCheckpoint }
  | { outcome: 'failed'; retriable: boolean; reason: string; executedMs: number; checkpoint?: TaskCheckpoint }

export interface TaskDiscardedEvent {
  task: TaskView
  reason: TaskDiscardReason
  detail?: string
  lastSnapshot: TaskCheckpoint
  stats: TaskStats
  discardedAt: string
}

export interface SettleResult {
  accepted: boolean
  task?: TaskEnvelope
  discarded?: { reason: TaskDiscardReason; detail?: string }
}

interface CategoryIndex {
  schema: 2
  head: string[]
  tail: string[]
}

interface AdmissionRecord {
  source?: string
  schema: 2
  seq: number
  epoch: string
  category: TaskCategory
  subject: string
  checkpoint: TaskCheckpoint
  targetSha?: string
  repositoryRoot?: string
  requestedAt: string
}

interface Counters {
  schema: 2
  date: string
  byCode: Record<TaskRejectionCode, number>
  total: number
  discards: Record<TaskDiscardReason, number>
}

const DISCARD_REASONS: readonly TaskDiscardReason[] = ['max_retries_exceeded', 'non_retriable_failure']

const emptyCounters = (date: string): Counters => ({
  schema: 2, date, total: 0,
  byCode: { queue_full: 0, storage_full: 0, queue_unavailable: 0, queue_invalid: 0 },
  discards: { max_retries_exceeded: 0, non_retriable_failure: 0 },
})

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isEnoent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10)
const emptyStats = (): TaskStats => ({ executedMs: 0, interruptions: 0, retries: 0 })

export const taskIdFor = (category: TaskCategory, subject: string): string =>
  `${category}-${createHash('sha256').update(subject).digest('hex').slice(0, 32)}`

export function checkedCategory(value: unknown): TaskCategory {
  if (value !== 'session' && value !== 'other' && value !== 'workspace') throw new Error(`unknown task category: ${String(value)}`)
  return value
}

function checkedCheckpoint(value: unknown, file: string): TaskCheckpoint {
  if (!isRecord(value)) throw new Error(`${file}: task checkpoint must be an object`)
  if (typeof value.stage !== 'string' || !value.stage.length || value.stage.length > 64) throw new Error(`${file}: task checkpoint stage is invalid`)
  if (typeof value.cursor !== 'string' || value.cursor.length > 1024) throw new Error(`${file}: task checkpoint cursor is invalid`)
  if (!isRecord(value.payload)) throw new Error(`${file}: task checkpoint payload must be an object`)
  return { stage: value.stage, cursor: value.cursor, payload: value.payload }
}

const checkedCount = (value: unknown, file: string, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error(`${file}: task has an invalid ${field}`)
  return value
}

function checkedTask(value: unknown, file: string): TaskEnvelope {
  if (!isRecord(value)) throw new Error(`${file}: task must be an object`)
  const category = checkedCategory(value.category)
  if (value.schema !== SCHEMA) throw new Error(`${file}: task schema is unsupported (${String(value.schema)})`)
  for (const field of ['id', 'subject', 'createdAt', 'updatedAt'] as const) {
    if (typeof value[field] !== 'string' || !value[field]) throw new Error(`${file}: task has no ${field}`)
  }
  if (value.state !== 'queued' && value.state !== 'running' && value.state !== 'blocked' && value.state !== 'failed') {
    throw new Error(`${file}: task has an unknown state: ${String(value.state)}`)
  }
  if (!isRecord(value.budget) || !isRecord(value.stats)) throw new Error(`${file}: task has no budget or stats`)
  if (value.discardReason !== undefined && !DISCARD_REASONS.includes(value.discardReason as TaskDiscardReason)) {
    throw new Error(`${file}: task has an unknown discard reason: ${String(value.discardReason)}`)
  }
  if (value.retryTimes !== undefined && (!Array.isArray(value.retryTimes) || !value.retryTimes.every(at => typeof at === 'string' && Number.isFinite(Date.parse(at))))) throw new Error(`${file}: invalid retry times`)
  return {
    ...(typeof value.source === 'string' ? { source: value.source } : {}),
    ...(value.retryTimes === undefined ? {} : { retryTimes: value.retryTimes as string[] }),
    schema: 2, id: value.id as string, category, subject: value.subject as string, state: value.state,
    checkpoint: checkedCheckpoint(value.checkpoint, file),
    budget: {
      currentMs: checkedCount(value.budget.currentMs, file, 'budget.currentMs'),
      stepMs: checkedCount(value.budget.stepMs, file, 'budget.stepMs'),
    },
    stats: {
      executedMs: checkedCount(value.stats.executedMs, file, 'stats.executedMs'),
      interruptions: checkedCount(value.stats.interruptions, file, 'stats.interruptions'),
      retries: checkedCount(value.stats.retries, file, 'stats.retries'),
    },
    ...(value.availableAt === undefined ? {} : { availableAt: checkedCount(value.availableAt, file, 'availableAt') }),
    consumedMs: checkedCount(value.consumedMs, file, 'consumedMs'),
    admittedSeq: checkedCount(value.admittedSeq, file, 'admittedSeq'),
    createdAt: value.createdAt as string, updatedAt: value.updatedAt as string,
    ...(typeof value.targetSha === 'string' ? { targetSha: value.targetSha } : {}),
    ...(typeof value.repositoryRoot === 'string' ? { repositoryRoot: value.repositoryRoot } : {}),
    ...(typeof value.lastFailure === 'string' ? { lastFailure: value.lastFailure } : {}),
    ...(typeof value.blockedBy === 'string' ? { blockedBy: value.blockedBy } : {}),
    ...(typeof value.blockedSince === 'string' ? { blockedSince: value.blockedSince } : {}),
    ...(value.discardReason === undefined ? {} : { discardReason: value.discardReason as TaskDiscardReason }),
  }
}

const checkpointView = (checkpoint: TaskCheckpoint): TaskCheckpointView => ({ stage: checkpoint.stage, cursor: checkpoint.cursor })
const budgetView = (task: TaskEnvelope): TaskBudgetView => ({
  currentMs: task.budget.currentMs, stepMs: task.budget.stepMs,
  retries: task.stats.retries, maxRetries: budgetPolicyFor(task.category, task.checkpoint.stage).maxRetries,
})
const statsView = (task: TaskEnvelope): TaskStatsView => ({
  executedMs: task.stats.executedMs, interruptions: task.stats.interruptions, retries: task.stats.retries,
})

export const viewOf = (task: TaskEnvelope): TaskView => ({
  id: task.id, category: task.category, subject: task.subject, state: task.state,
  ...(task.source === undefined ? {} : { source: task.source }),
  ...(task.retryTimes === undefined ? {} : { retryTimes: task.retryTimes }),
  ...checkpointView(task.checkpoint), budget: budgetView(task), stats: statsView(task),
  createdAt: task.createdAt, updatedAt: task.updatedAt,
  ...(task.lastFailure === undefined ? {} : { lastFailure: task.lastFailure }),
  ...(task.blockedBy === undefined ? {} : { blockedBy: task.blockedBy }),
  ...(task.blockedSince === undefined ? {} : { blockedSince: task.blockedSince }),
  ...(task.targetSha === undefined ? {} : { targetSha: task.targetSha }),
  ...(task.discardReason === undefined ? {} : { discardReason: task.discardReason }),
})

function admittedTask(record: AdmissionRecord, updatedAt: string): TaskEnvelope {
  const policy = budgetPolicyFor(record.category, record.checkpoint.stage)
  return {
    schema: 2, id: taskIdFor(record.category, record.subject), category: record.category,
    subject: record.subject, source: record.source, state: 'queued', checkpoint: record.checkpoint,
    budget: { currentMs: budgetMsFor(policy, 0), stepMs: policy.stepMs },
    stats: emptyStats(), consumedMs: 0, retryTimes: [], admittedSeq: record.seq,
    createdAt: record.requestedAt, updatedAt, targetSha: record.targetSha, repositoryRoot: record.repositoryRoot,
  }
}

export class TaskQueue {
  private readonly root: string
  private readonly logger: TaskLogger
  private readonly onDiscard: ((event: TaskDiscardedEvent) => void) | undefined
  readonly epoch: string
  private readonly now: () => number
  private seqFloor = 0
  private counters: Counters | undefined
  private tail: Promise<unknown> = Promise.resolve()
  private repoUnknown = 0
  private rejected = 0
  private discardedThisSession = 0
  private staleAdmissions = 0
  private statusEpoch = 0
  private statusCache: { epoch: number; date: string; inboxMtimeMs?: number; status: TaskQueueStatus } | undefined

  private invalidateStatusCache(): void {
    this.statusEpoch += 1
    this.statusCache = undefined
  }

  constructor(options: { dataDir: string; logger: TaskLogger; now?: () => number; epoch?: string; onDiscard?: (event: TaskDiscardedEvent) => void }) {
    this.now = options.now ?? Date.now
    this.root = options.dataDir
    this.logger = options.logger
    this.epoch = options.epoch ?? randomUUID()
    this.onDiscard = options.onDiscard
  }

  private sessionProjection = new Map<string, TaskEnvelope>()
  private waitingSessions = new Set<string>()

  cachedSessionTask(subject: string, sessionsRoot?: string): SessionUploadState | undefined {
    const id = taskIdFor('session', subject)
    if (this.waitingSessions.has(id)) return { state: 'waiting' }
    const task = this.sessionProjection.get(id)
    if (!task || (sessionsRoot !== undefined && task.checkpoint.payload.sessionsRoot !== sessionsRoot)) return undefined
    const reason = task.lastFailure ?? task.blockedBy
    return { state: task.state, ...(reason ? { reason } : {}) }
  }

  private categoryDir(category: TaskCategory): string {
    return join(this.root, TASKS_DIR, DIRECTORY_OF[category])
  }

  private indexPath(category: TaskCategory): string {
    return join(this.categoryDir(category), INDEX_FILE)
  }

  private taskPath(category: TaskCategory, id: string): string {
    return join(this.categoryDir(category), `${id}.json`)
  }

  private discardedPath(id: string): string {
    return join(this.root, DISCARDED_DIR, `${id}.json`)
  }

  private inboxDir(): string {
    return join(this.root, INBOX_DIR)
  }

  private countersPath(): string {
    return join(this.root, COUNTERS_FILE)
  }

  async initialize(): Promise<void> {
    this.invalidateStatusCache()
    await Promise.all([
      mkdir(this.inboxDir(), { recursive: true }),
      mkdir(join(this.root, DISCARDED_DIR), { recursive: true }),
      ...TASK_CATEGORIES.map(category => mkdir(this.categoryDir(category), { recursive: true })),
    ])
    await this.loadCounters()
    await this.recoverAndReconcileAll()
    await this.adopt()
  }

  private async recoverAndReconcileAll(): Promise<void> {
    await Promise.all(TASK_CATEGORIES.map(async category => {
      const [index, names] = await Promise.all([
        this.readIndex(category),
        readdir(this.categoryDir(category)).catch((error: unknown) => {
          if (isEnoent(error)) return [] as string[]
          throw error
        }),
      ])
      const ids = [...index.head, ...index.tail]
      const loaded = await Promise.all(ids.map(id => this.readTask(category, id)))
      for (const task of loaded) {
        if (task === undefined || task.state !== 'running') continue
        if (task.checkpoint.stage === 'workspace') {
          await this.discard(task, 'non_retriable_failure', '采样期间进程退出，现场已变化')
          continue
        }
        await this.writeTask({
          ...task, state: 'queued', consumedMs: 0, updatedAt: new Date().toISOString(),
          stats: { ...task.stats, interruptions: task.stats.interruptions + 1 },
        })
      }
      const known = new Set(ids)
      const orphans = names
        .filter(name => name.endsWith('.json') && name !== INDEX_FILE)
        .map(name => name.slice(0, -'.json'.length))
        .filter(id => !known.has(id))
        .sort()
      if (orphans.length) {
        this.logger.warn('data.tasks.index-reconciled', { category, tasks: orphans.length })
        await this.writeIndex(category, { schema: 2, head: index.head, tail: [...index.tail, ...orphans] })
      }
    }))
  }

  private async loadCounters(): Promise<Counters> {
    const today = dayOf(Date.now())
    let text: string
    try {
      text = await readFile(this.countersPath(), 'utf8')
    } catch (error) {
      if (isEnoent(error)) { this.counters = emptyCounters(today); return this.counters }
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch (error) {
      throw new Error(`任务计数损坏（${COUNTERS_FILE}）：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!isRecord(parsed) || parsed.schema !== SCHEMA || typeof parsed.date !== 'string' || !isRecord(parsed.byCode)) {
      throw new Error(`任务计数损坏（${COUNTERS_FILE}）：结构非法`)
    }
    if (parsed.date !== today) { this.counters = emptyCounters(today); return this.counters }
    const counters = emptyCounters(today)
    for (const code of Object.keys(counters.byCode) as TaskRejectionCode[]) {
      const value = parsed.byCode[code]
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counters.byCode[code] = value
    }
    if (typeof parsed.total === 'number' && Number.isSafeInteger(parsed.total) && parsed.total >= 0) counters.total = parsed.total
    if (isRecord(parsed.discards)) {
      for (const reason of DISCARD_REASONS) {
        const value = parsed.discards[reason]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counters.discards[reason] = value
      }
    }
    this.counters = counters
    return counters
  }

  private async today(): Promise<Counters> {
    const counters = this.counters ?? await this.loadCounters()
    if (counters.date === dayOf(Date.now())) return counters
    this.counters = emptyCounters(dayOf(Date.now()))
    return this.counters
  }

  private async persistCounters(): Promise<void> {
    if (this.counters === undefined) return
    await this.atomic(this.countersPath(), JSON.stringify(this.counters))
  }

  private async reject(code: TaskRejectionCode, reason: string): Promise<SubmitTaskResult> {
    this.invalidateStatusCache()
    this.rejected += 1
    const counters = await this.today()
    counters.byCode[code] += 1
    counters.total += 1
    await this.persistCounters()
    return { outcome: 'rejected', code, reason }
  }

  private nextSeq(): number {
    const now = Date.now() * 1000
    this.seqFloor = now > this.seqFloor ? now : this.seqFloor + 1
    return this.seqFloor
  }

  async submit(request: SubmitTaskRequest): Promise<SubmitTaskResult> {
    let category: TaskCategory
    let checkpoint: TaskCheckpoint
    try {
      category = checkedCategory(request.category)
      if (typeof request.subject !== 'string' || !request.subject.length || request.subject.length > 1024) throw new Error('task subject is invalid')
      if (typeof request.stage !== 'string' || !request.stage.length || request.stage.length > 64) throw new Error('task stage is invalid')
      checkpoint = request.checkpoint ?? { stage: request.stage, cursor: '', payload: {} }
      checkedCheckpoint(checkpoint, 'submit')
      if (checkpoint.stage !== request.stage) throw new Error('task checkpoint stage must equal the requested stage')
      if (request.targetSha !== undefined && (typeof request.targetSha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(request.targetSha))) throw new Error('task target sha is invalid')
    } catch (error) {
      return await this.reject('queue_invalid', error instanceof Error ? error.message : String(error))
    }
    return await this.serialized(async () => {
      await this.adoptRecords()
      const id = taskIdFor(category, request.subject)
      const index = await this.readIndex(category)
      const indexed = [...index.head, ...index.tail].includes(id)
      const current = indexed ? await this.readTask(category, id) : undefined
      const waitingFile = join(this.categoryDir(category), 'waiting', id + '.json')
      const alreadyWaiting = await stat(waitingFile).then(() => true, error => {
        if (isEnoent(error)) return false
        throw error
      })
      const limit = request.scan ? MAX_TASKS_PER_CATEGORY / 2 : MAX_TASKS_PER_CATEGORY
      const atCapacity = (!current || current.state === 'failed')
        && index.head.length + index.tail.length >= limit
        && await this.countTasks(category) >= limit
      if (request.scan && (atCapacity || alreadyWaiting)) {
        return { outcome: 'rejected', code: 'queue_full', reason: `扫描已达到队列水位（${category}：${limit}）` }
      }
      if (atCapacity && !alreadyWaiting && !request.waitForCapacity) {
        return await this.reject('queue_full', `任务队列已满（${category}：上限 ${MAX_TASKS_PER_CATEGORY}）`)
      }
      const seq = this.nextSeq()
      const record: AdmissionRecord = {
        schema: 2, seq, epoch: this.epoch, category, subject: request.subject, checkpoint,
        requestedAt: new Date().toISOString(), source: request.source,
        ...(request.targetSha === undefined ? {} : { targetSha: request.targetSha }),
        ...(request.repositoryRoot === undefined ? {} : { repositoryRoot: request.repositoryRoot }),
      }
      const file = atCapacity || alreadyWaiting ? waitingFile : join(this.inboxDir(), `${String(seq).padStart(20, '0')}-${randomUUID()}.json`)
      try {
        await this.atomic(file, JSON.stringify(record))
      } catch (error) {
        const code: TaskRejectionCode = (error as NodeJS.ErrnoException).code === 'ENOSPC' ? 'storage_full' : 'queue_unavailable'
        this.logger.warn('data.tasks.admission-failed', { code, reason: error instanceof Error ? error.message : String(error) })
        return await this.reject(code, error instanceof Error ? error.message : String(error))
      }
      if (category === 'session' && request.source === 'after_turn' && !atCapacity) {
        if (alreadyWaiting) await rename(file, join(this.inboxDir(), randomUUID() + '.json'))
        await this.adoptRecords()
      }
      this.invalidateStatusCache()
      const receipt = admittedTask(record, record.requestedAt)
      return { outcome: 'queued', task: viewOf(receipt), replaced: alreadyWaiting || current !== undefined }
    })
  }

  async adopt(): Promise<number> {
    return await this.serialized(async () => await this.adoptRecords())
  }

  private async adoptRecords(): Promise<number> {
    const names = await this.listInbox()
    let adopted = 0
    for (const name of names) {
      const file = join(this.inboxDir(), name)
      let record: AdmissionRecord
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8')) as unknown
        if (!isRecord(parsed) || parsed.schema !== SCHEMA) throw new Error('admission record schema is unsupported')
        record = parsed as unknown as AdmissionRecord
        checkedCategory(record.category)
        if (typeof record.seq !== 'number' || typeof record.subject !== 'string') throw new Error('admission record is malformed')
        checkedCheckpoint(record.checkpoint, name)
      } catch (error) {
        throw new Error(`入队区记录损坏（${name}）：${error instanceof Error ? error.message : String(error)}`)
      }
      const id = taskIdFor(record.category, record.subject)
      const index = await this.readIndex(record.category)
      const indexed = [...index.head, ...index.tail].includes(id)
      const current = await this.readTask(record.category, id)
      if (current !== undefined && indexed && current.admittedSeq >= record.seq) {
        this.staleAdmissions += 1
        this.invalidateStatusCache()
        this.logger.warn('data.tasks.admission-stale', {
          category: record.category, subject: record.subject, seq: record.seq, currentSeq: current.admittedSeq,
        })
        await rm(file, { force: true })
        continue
      }
      const turnEnd = record.category === 'session' && record.source === 'after_turn'
      if (current?.state === 'running' && !turnEnd) continue
      const now = new Date().toISOString()
      const task = admittedTask(record, now)
      await this.moveToHead(record.category, id, turnEnd)
      await this.writeTask(task)
      await rm(file, { force: true })
      await this.clearDiscarded(id)
      adopted += 1
      this.invalidateStatusCache()
    }
    return adopted
  }

  private async waitingNames(category: TaskCategory): Promise<string[]> {
    try {
      return (await readdir(join(this.categoryDir(category), 'waiting'))).filter(name => name.endsWith('.json')).sort()
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
  }

  private async promoteWaiting(category: TaskCategory): Promise<void> {
    const names = await this.waitingNames(category)
    if (!names.length) return
    const slots = MAX_TASKS_PER_CATEGORY - await this.countTasks(category)
    const waiting = await Promise.all(names.map(async name => {
      const file = join(this.categoryDir(category), 'waiting', name)
      const record = JSON.parse(await readFile(file, 'utf8')) as AdmissionRecord
      return { name, record }
    }))
    waiting.sort((left, right) => {
      const leftPriority = category === 'session' && left.record.source === 'after_turn' ? 0 : 1
      const rightPriority = category === 'session' && right.record.source === 'after_turn' ? 0 : 1
      return leftPriority - rightPriority || left.record.seq - right.record.seq
    })
    for (const { name } of waiting.slice(0, Math.max(0, slots))) {
      await rename(join(this.categoryDir(category), 'waiting', name), join(this.inboxDir(), randomUUID() + '.json'))
      await this.adoptRecords()
    }
  }

  private async listInbox(): Promise<string[]> {
    try {
      const names = await readdir(this.inboxDir())
      return names.filter(name => name.endsWith('.json')).sort()
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
  }

  private async serialized<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work, work)
    this.tail = result.then(() => undefined, () => undefined)
    return await result
  }

  private async readIndex(category: TaskCategory): Promise<CategoryIndex> {
    let text: string
    try {
      text = await readFile(this.indexPath(category), 'utf8')
    } catch (error) {
      if (isEnoent(error)) return { schema: 2, head: [], tail: [] }
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch (error) {
      throw new Error(`任务队列索引损坏（${directoryName(category)}）：${error instanceof Error ? error.message : String(error)}`)
    }
    if (!isRecord(parsed) || parsed.schema !== SCHEMA) {
      throw new Error(`任务队列索引损坏（${directoryName(category)}）：结构非法（schema ${String(isRecord(parsed) ? parsed.schema : undefined)}）`)
    }
    const head = parsed.head
    const tail = parsed.tail
    if (!Array.isArray(head) || head.some(item => typeof item !== 'string')) throw new Error(`任务队列索引损坏（${directoryName(category)}）：结构非法`)
    if (!Array.isArray(tail) || tail.some(item => typeof item !== 'string')) throw new Error(`任务队列索引损坏（${directoryName(category)}）：结构非法`)
    return { schema: 2, head: head as string[], tail: tail as string[] }
  }

  private async writeIndex(category: TaskCategory, index: CategoryIndex): Promise<void> {
    await this.atomic(this.indexPath(category), JSON.stringify(index))
  }

  private async moveToHead(category: TaskCategory, id: string, turnEnd: boolean): Promise<void> {
    const index = await this.readIndex(category)
    const tail = index.tail.filter(item => item !== id)
    const head = index.head.filter(item => item !== id)
    let position = 0
    if (category === 'session' && !turnEnd) {
      for (const ahead of head) {
        if ((await this.readTask(category, ahead))?.source !== 'after_turn') break
        position++
      }
    }
    head.splice(position, 0, id)
    await this.writeIndex(category, { schema: 2, head, tail })
  }

  private async moveToTail(category: TaskCategory, id: string): Promise<void> {
    const index = await this.readIndex(category)
    const head = index.head.filter(item => item !== id)
    const tail = [...index.tail.filter(item => item !== id), id]
    await this.writeIndex(category, { schema: 2, head, tail })
  }

  private async removeFromIndex(category: TaskCategory, id: string): Promise<void> {
    const index = await this.readIndex(category)
    if (!index.head.includes(id) && !index.tail.includes(id)) return
    await this.writeIndex(category, { schema: 2, head: index.head.filter(item => item !== id), tail: index.tail.filter(item => item !== id) })
  }

  async sessionUploadTasks(sessionsRoot: string): Promise<Map<string, SessionUploadState>> {
    return (await this.sessionUploadSnapshot(sessionsRoot, [])).icode
  }

  async sessionUploadSnapshot(sessionsRoot: string | undefined, sourceKeys: readonly string[]) {
    const icode = new Map<string, SessionUploadState>()
    const agents = new Map(sourceKeys.map(key => [key, new Map<string, SessionUploadState>()] as const))
    const record = (task: TaskEnvelope | AdmissionRecord, status: SessionUploadState) => {
      const payload = task.checkpoint.payload
      if (sessionsRoot !== undefined && payload.sessionsRoot === sessionsRoot) icode.set(task.subject, status)
      if (typeof payload.sourceKey !== 'string') return
      const source = agents.get(payload.sourceKey)
      if (!source) return
      if (typeof payload.sessionId !== 'string') throw new Error('Agent 任务缺少会话 ID')
      source.set(payload.sessionId, status)
    }
    const index = await this.readIndex('session')
    for (const id of [...index.head, ...index.tail]) {
      const task = await this.readTask('session', id)
      if (!task) continue
      const reason = task.lastFailure ?? task.blockedBy
      record(task, { state: task.state, ...(reason === undefined ? {} : { reason }) })
    }
    for (const name of await this.waitingNames('session')) {
      const path = join(this.categoryDir('session'), 'waiting', name)
      let text: string
      try { text = await readFile(path, 'utf8') } catch (error) {
        if (isEnoent(error)) continue
        throw error
      }
      record(JSON.parse(text) as AdmissionRecord, { state: 'waiting' })
    }
    return { icode, agents }
  }

  async readTask(category: TaskCategory, id: string): Promise<TaskEnvelope | undefined> {
    let text: string
    try {
      text = await readFile(this.taskPath(category, id), 'utf8')
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch (error) {
      throw new Error(`任务文件损坏（${directoryName(category)}/${id}.json）：${error instanceof Error ? error.message : String(error)}`)
    }
    return checkedTask(parsed, `${directoryName(category)}/${id}.json`)
  }

  private async writeTask(task: TaskEnvelope): Promise<void> {
    await this.atomic(this.taskPath(task.category, task.id), JSON.stringify(task))
  }

  private async countTasks(category: TaskCategory): Promise<number> {
    const index = await this.readIndex(category)
    let count = 0
    for (const id of [...index.head, ...index.tail]) {
      const task = await this.readTask(category, id)
      if (task !== undefined && task.state !== 'failed') count += 1
    }
    return count
  }

  async poll(category: TaskCategory, skip?: ReadonlySet<string>, accepts?: (task: TaskEnvelope) => boolean): Promise<TaskEnvelope | undefined> {
    return await this.serialized(async () => {
      await this.adoptRecords()
      await this.promoteWaiting(category)
      const index = await this.readIndex(category)
      for (const id of [...index.head, ...index.tail]) {
        if (skip?.has(id)) continue
        const task = await this.readTask(category, id)
        if (task === undefined) {
          await this.removeFromIndex(category, id)
          this.invalidateStatusCache()
          continue
        }
        if (task.state === 'running' || task.state === 'failed' || task.state === 'blocked') continue
        if (task.availableAt !== undefined && task.availableAt > this.now()) continue
        if (accepts && !accepts(task)) continue
        const at = new Date(this.now()).toISOString()
        const started: TaskEnvelope = { ...task, state: 'running', updatedAt: at }
        if (task.availableAt !== undefined) {
          started.retryTimes = [...(task.retryTimes ?? []), at]
          delete started.availableAt
        }
        await this.writeTask(started)
        this.invalidateStatusCache()
        return started
      }
      return undefined
    })
  }

  async settle(task: TaskEnvelope, outcome: SliceOutcome): Promise<SettleResult> {
    return await this.serialized(async () => {
      const category = task.category
      const current = await this.readTask(category, task.id)
      if (current === undefined || current.admittedSeq !== task.admittedSeq) return { accepted: false }
      const now = new Date()
      const executedMs = clampMs(outcome.executedMs)
      const progressed: TaskEnvelope = {
        ...current,
        ...(outcome.checkpoint === undefined ? {} : { checkpoint: outcome.checkpoint }),
        state: 'queued',
        consumedMs: current.consumedMs + executedMs,
        stats: { ...current.stats, executedMs: current.stats.executedMs + executedMs },
        blockedBy: undefined,
        blockedSince: undefined,
        updatedAt: now.toISOString(),
      }
      if (outcome.outcome === 'done') {
        if (category === 'session' && progressed.checkpoint.stage !== SIDE_QUESTION_STAGE) await this.recordSessionResult(progressed)
        await rm(this.taskPath(category, task.id), { force: true })
        await this.removeFromIndex(category, task.id)
        await this.clearDiscarded(task.id)
        this.invalidateStatusCache()
        return { accepted: true }
      }
      if (outcome.outcome === 'blocked' && outcome.gate === 'gate') {
        const blocked: TaskEnvelope = {
          ...progressed, state: 'blocked', blockedBy: outcome.blockedBy,
          blockedSince: current.blockedSince ?? now.toISOString(),
          stats: { ...progressed.stats, interruptions: progressed.stats.interruptions + 1 },
        }
        await this.writeTask(blocked)
        await this.moveToTail(category, task.id)
        this.invalidateStatusCache()
        return { accepted: true, task: blocked }
      }
      const advanced = progressed.checkpoint.stage !== current.checkpoint.stage || progressed.checkpoint.cursor !== current.checkpoint.cursor
      if (advanced) progressed.consumedMs = 0
      const attemptSpent = outcome.outcome === 'failed' || progressed.consumedMs >= current.budget.currentMs
      if (!attemptSpent) {
        await this.writeTask(progressed)
        await this.moveToTail(category, task.id)
        this.invalidateStatusCache()
        return { accepted: true, task: progressed }
      }
      const policy = budgetPolicyFor(category, progressed.checkpoint.stage)
      const failure = outcome.outcome === 'failed' ? outcome.reason : '任务在本次预算内未推进断点'
      const retries = current.stats.retries + 1
      const counted: TaskEnvelope = {
        ...progressed,
        lastFailure: failure,
        stats: { ...progressed.stats, retries },
      }
      if (outcome.outcome === 'failed' && !outcome.retriable) {
        await this.discard(counted, 'non_retriable_failure', outcome.reason)
        return { accepted: true, discarded: { reason: 'non_retriable_failure', detail: outcome.reason } }
      }
      if (retries > policy.maxRetries) {
        const detail = `重试 ${policy.maxRetries} 次仍未成功：${failure}`
        await this.discard(counted, 'max_retries_exceeded', detail)
        return { accepted: true, discarded: { reason: 'max_retries_exceeded', detail } }
      }
      const retried: TaskEnvelope = {
        ...counted,
        availableAt: this.now() + Math.round(Math.min(300_000, 1_000 * 2 ** retries) * (0.5 + Math.random() / 2)),
        budget: { currentMs: budgetMsFor(policy, retries), stepMs: policy.stepMs },
        consumedMs: 0,
      }
      await this.writeTask(retried)
      await this.moveToTail(category, task.id)
      this.invalidateStatusCache()
      this.logger.info?.('data.tasks.retried', {
        task: task.id, category, subject: task.subject, stage: retried.checkpoint.stage,
        retries, maxRetries: policy.maxRetries, budgetMs: retried.budget.currentMs, reason: failure,
      })
      return { accepted: true, task: retried }
    })
  }

  async resumeBlocked(blockedBy?: string): Promise<number> {
    return await this.serialized(async () => {
      let resumed = 0
      for (const category of TASK_CATEGORIES) {
        const index = await this.readIndex(category)
        for (const id of [...index.head, ...index.tail]) {
          const task = await this.readTask(category, id)
          if (task === undefined || task.state !== 'blocked') continue
          if (blockedBy !== undefined && task.blockedBy !== blockedBy) continue
          await this.writeTask({ ...task, state: 'queued', blockedBy: undefined, blockedSince: undefined, updatedAt: new Date().toISOString() })
          await this.moveToTail(category, id)
          resumed += 1
        }
      }
      if (resumed) {
        this.invalidateStatusCache()
        this.logger.info?.('data.tasks.resumed', { blockedBy: blockedBy ?? 'any', tasks: resumed })
      }
      return resumed
    })
  }

  private async inboxDirMtimeMs(): Promise<number | undefined> {
    try {
      return (await stat(this.inboxDir())).mtimeMs
    } catch (error) {
      if (isEnoent(error)) return undefined
      throw error
    }
  }

  async status(): Promise<TaskQueueStatus> {
    const today = dayOf(Date.now())
    const cached = this.statusCache
    const inboxMtimeMs = await this.inboxDirMtimeMs()
    if (cached !== undefined && cached.epoch === this.statusEpoch && cached.date === today && cached.inboxMtimeMs === inboxMtimeMs) {
      return cloneTaskQueueStatus(cached.status)
    }
    await this.adopt()
    const epochBefore = this.statusEpoch
    const sessionProjection = new Map<string, TaskEnvelope>()
    const waitingSessions = new Set<string>()
    const [counters, finalInboxMtimeMs, entries] = await Promise.all([
      this.today(),
      this.inboxDirMtimeMs(),
      Promise.all(TASK_CATEGORIES.map(async category => {
        const [index, waiting] = await Promise.all([
          this.readIndex(category),
          this.waitingNames(category),
        ])
        const counts = { queued: 0, running: 0, blocked: 0, failed: 0, limit: MAX_TASKS_PER_CATEGORY }
        const loaded = await Promise.all([...index.head, ...index.tail].map(id => this.readTask(category, id)))
        for (const task of loaded) {
          if (task !== undefined) counts[task.state] += 1
          if (category === 'session' && task) sessionProjection.set(task.id, task)
        }
        if (category === 'session') for (const name of waiting) waitingSessions.add(name.slice(0, -5))
        return [category, { ...counts, waiting: waiting.length }] as const
      })),
    ])
    const categories = Object.fromEntries(entries) as TaskQueueStatus['categories']
    const projection: TaskQueueStatus = {
      categories,
      rejections: { date: counters.date, byCode: { ...counters.byCode }, total: counters.total },
      discards: { byReason: { ...counters.discards }, total: DISCARD_REASONS.reduce((sum, reason) => sum + counters.discards[reason], 0) },
      ...(this.repoUnknown ? { repoUnknown: this.repoUnknown } : {}),
      ...(this.rejected ? { rejectedThisSession: this.rejected } : {}),
      ...(this.discardedThisSession ? { discardedThisSession: this.discardedThisSession } : {}),
      ...(this.staleAdmissions ? { staleAdmissionsThisSession: this.staleAdmissions } : {}),
    }
    if (this.statusEpoch === epochBefore) {
      this.sessionProjection = sessionProjection
      this.waitingSessions = waitingSessions
      this.statusCache = { epoch: epochBefore, date: counters.date, inboxMtimeMs: finalInboxMtimeMs, status: projection }
    }
    return cloneTaskQueueStatus(projection)
  }

  private async readSessionResults(): Promise<TaskEnvelope[]> {
    const file = join(this.root, 'state', 'recent-session-tasks.json')
    let contents: string
    try {
      contents = await readFile(file, 'utf8')
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
    const records: unknown = JSON.parse(contents)
    if (!Array.isArray(records)) throw new Error(`${file}: expected recent session tasks`)
    return records.map(record => checkedTask(record, file))
  }

  private async recordSessionResult(task: TaskEnvelope): Promise<void> {
    const recent = await this.readSessionResults()
    const snapshot = { ...task, checkpoint: { ...task.checkpoint, payload: {} } }
    const records = [snapshot, ...recent.filter(item => item.id !== task.id || item.admittedSeq !== task.admittedSeq)]
    await this.atomic(join(this.root, 'state', 'recent-session-tasks.json'), JSON.stringify(records.slice(0, SESSION_HISTORY_LIMIT)))
  }

  async recentSessions(): Promise<TaskView[]> {
    return this.serialized(async () => (await this.readSessionResults()).map(task => ({
      ...viewOf(task), state: task.state === 'failed' ? 'failed' : 'completed',
    })))
  }

  async list(category?: TaskCategory, limit = 50, includeWaiting = false, activeOnly = false): Promise<TaskView[]> {
    return this.serialized(async () => {
      await this.adoptRecords()
      const categories = category === undefined ? TASK_CATEGORIES : [category]
      const items: TaskView[] = []
      for (const current of categories) {
        const index = await this.readIndex(current)
        for (const id of [...index.head, ...index.tail]) {
          const task = await this.readTask(current, id)
          if (task !== undefined && (!activeOnly || task.state !== 'failed')) items.push(viewOf(task))
          if (items.length >= limit) return items
        }
        if (includeWaiting) {
          for (const name of await this.waitingNames(current)) {
            const path = join(this.categoryDir(current), 'waiting', name)
            const record: AdmissionRecord = JSON.parse(await readFile(path, 'utf8'))
            checkedCheckpoint(record.checkpoint, path)
            if (record.schema !== SCHEMA || record.category !== current || typeof record.subject !== 'string') throw new Error(`Invalid waiting task: ${path}`)
            items.push({ ...viewOf(admittedTask(record, record.requestedAt)), state: 'waiting' })
            if (items.length >= limit) return items
          }
        }
      }
      return items
    })
  }

  async retry(options: { category?: TaskCategory; subject?: string }): Promise<{ changed: number; missing: string[] }> {
    const missing: string[] = []
    let changed = 0
    const categories = options.category === undefined ? TASK_CATEGORIES : [options.category]
    for (const category of categories) {
      const index = await this.readIndex(category)
      for (const id of [...index.head, ...index.tail]) {
        const task = await this.readTask(category, id)
        if (task === undefined) continue
        if (options.subject !== undefined && task.subject !== options.subject) continue
        if (task.state !== 'failed' || task.checkpoint.stage === 'workspace') continue
        const result = await this.submit({
          category, subject: task.subject, source: '手动重试', stage: retryStageOf(task), waitForCapacity: true,
          ...(task.checkpoint.stage === 'session-batch' ? { checkpoint: task.checkpoint } : {}),
          ...(category === 'session' ? { checkpoint: { stage: retryStageOf(task), cursor: '', payload: task.checkpoint.payload } } : {}),
          ...(task.repositoryRoot === undefined ? {} : { repositoryRoot: task.repositoryRoot }),
          ...(task.targetSha === undefined ? {} : { targetSha: task.targetSha }),
        })
        if (result.outcome === 'queued') changed += 1
        else missing.push(task.subject)
      }
    }
    if (options.subject !== undefined && changed === 0 && missing.length === 0) missing.push(options.subject)
    await this.adopt()
    return { changed, missing }
  }

  private async discard(task: TaskEnvelope, reason: TaskDiscardReason, detail: string): Promise<void> {
    const now = new Date().toISOString()
    const discarded: TaskEnvelope = {
      ...task, state: 'failed', discardReason: reason, lastFailure: detail,
      blockedBy: undefined, blockedSince: undefined, updatedAt: now,
    }
    await this.writeTask(discarded)
    if (discarded.category === 'session' && discarded.checkpoint.stage !== SIDE_QUESTION_STAGE) await this.recordSessionResult(discarded)
    const event: TaskDiscardedEvent = {
      task: viewOf(discarded), reason, detail, lastSnapshot: discarded.checkpoint, stats: discarded.stats, discardedAt: now,
    }
    await this.atomic(this.discardedPath(discarded.id), JSON.stringify({ schema: SCHEMA, ...event }))
    const counters = await this.today()
    counters.discards[reason] += 1
    await this.persistCounters()
    this.discardedThisSession += 1
    this.invalidateStatusCache()
    this.logger.warn('data.tasks.discard', {
      task: discarded.id, category: discarded.category, subject: discarded.subject, reason,
      stage: discarded.checkpoint.stage, cursor: discarded.checkpoint.cursor,
      executedMs: discarded.stats.executedMs, interruptions: discarded.stats.interruptions,
      retries: discarded.stats.retries, maxRetries: budgetPolicyFor(discarded.category, discarded.checkpoint.stage).maxRetries,
      budgetMs: discarded.budget.currentMs, admittedAt: discarded.createdAt,
      ...(task.blockedBy === undefined ? {} : { blockedBy: task.blockedBy }),
      elapsedMs: Math.max(0, Date.parse(now) - Date.parse(discarded.createdAt)), detail,
    })
    this.onDiscard?.(event)
  }

  private async clearDiscarded(id: string): Promise<void> {
    await rm(this.discardedPath(id), { force: true })
  }

  noteRepoUnknown(): number {
    this.repoUnknown += 1
    this.invalidateStatusCache()
    return this.repoUnknown
  }

  async prune(ttlMs: number, now = Date.now()): Promise<{ tasks: number; discarded: number; inbox: number; temporaries: number }> {
    return await this.serialized(async () => {
      let tasks = 0
      let discarded = 0
      const inbox = 0
      let temporaries = 0
      for (const category of TASK_CATEGORIES) {
        const index = await this.readIndex(category)
        for (const id of [...index.head, ...index.tail]) {
          const task = await this.readTask(category, id)
          if (task === undefined) { await this.removeFromIndex(category, id); continue }
          if (task.state !== 'failed') continue
          if (now - Date.parse(task.updatedAt) < ttlMs) continue
          await rm(this.taskPath(category, id), { force: true })
          await this.removeFromIndex(category, id)
          tasks += 1
        }
      }
      for (const name of await this.listDiscarded()) {
        const file = join(this.root, DISCARDED_DIR, name)
        if (now - await readStatMs(file) < ttlMs) continue
        await rm(file, { force: true })
        discarded += 1
      }
      const directories = [this.inboxDir(), join(this.root, DISCARDED_DIR), ...TASK_CATEGORIES.flatMap(category => [this.categoryDir(category), join(this.categoryDir(category), 'waiting')]), dirname(this.countersPath())]
      for (const directory of directories) {
        let names: string[]
        try { names = await readdir(directory) } catch (error) { if (isEnoent(error)) continue; throw error }
        for (const name of names) {
          if (!/\.json\.\d+-[0-9a-f-]{36}\.tmp$/i.test(name)) continue
          if (directory === dirname(this.countersPath()) && !name.startsWith('task-counters.json.')) continue
          const file = join(directory, name)
          if (now - await readStatMs(file) < ttlMs) continue
          await rm(file, { force: true })
          temporaries++
        }
      }
      if (tasks > 0 || discarded > 0) this.invalidateStatusCache()
      return { tasks, discarded, inbox, temporaries }
    })
  }

  private async listDiscarded(): Promise<string[]> {
    try {
      return (await readdir(join(this.root, DISCARDED_DIR))).filter(name => name.endsWith('.json'))
    } catch (error) {
      if (isEnoent(error)) return []
      throw error
    }
  }

  private async atomic(file: string, contents: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}-${randomUUID()}.tmp`
    try {
      await writeFile(temporary, contents, { mode: 0o600, flush: true })
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}

const directoryName = (category: TaskCategory) => DIRECTORY_OF[category]
const clampMs = (value: number): number => Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), 24 * 60 * 60_000) : 0

function cloneTaskQueueStatus(status: TaskQueueStatus): TaskQueueStatus {
  const categories = {} as TaskQueueStatus['categories']
  for (const category of TASK_CATEGORIES) {
    categories[category] = { ...status.categories[category] }
  }
  return {
    ...status,
    categories,
    rejections: { ...status.rejections, byCode: { ...status.rejections.byCode } },
    discards: { ...status.discards, byReason: { ...status.discards.byReason } },
  }
}

function retryStageOf(task: TaskEnvelope): string {
  if (task.category === 'session') return task.checkpoint.stage === SIDE_QUESTION_STAGE ? SIDE_QUESTION_STAGE : 'register'
  return task.checkpoint.stage
}

async function readStatMs(file: string): Promise<number> {
  try {
    return (await stat(file)).mtimeMs
  } catch (error) {
    if (isEnoent(error)) return Date.now()
    throw error
  }
}
