// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { AsyncResource } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import { checkedClientRequestIdentity, type CallClientPlugin, type ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import type { ClientPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { ICodeEntryCommand, ICodeEntryResult, ICodeEntryScope } from '../../contracts/icode-entry.js'
import { ICodeEntryCoordinator } from './icode-entry.js'

type Job = { schema: 1; identity: ClientRequestIdentity; command: ICodeEntryCommand; state: 'queued' | 'running' | 'finished'; progress?: string; replayOpen?: true; result?: ICodeEntryResult }
type ObserveJob = (command: ICodeEntryCommand, run: () => Promise<ICodeEntryResult>, hasPending: () => Promise<boolean>) => Promise<ICodeEntryResult>
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const scopeKey = (scope: ICodeEntryScope) => digest([scope.projectId, scope.taskId ?? null])
const intentKey = (command: ICodeEntryCommand) => digest([command.scope.projectId, command.scope.taskId ?? null, command.scope.nodeId ?? null, command.mode, command.previewProof, command.sourceRequestId])
const INITIAL_NEW_PROGRESS = '正在检查工作目录和 iCode 配置…'
const INITIAL_RESTORE_PROGRESS = '正在核验原会话状态…'
const INITIAL_RECONCILE_PROGRESS = '正在核对原请求，请稍候…'
const CREATING_SESSION_PROGRESS = '正在创建会话并等待模型完成初始回复，首次准备可能需要几分钟，无需重复创建。'
const RESTORING_SESSION_PROGRESS = '正在恢复并打开原会话，请稍候…'
const initialProgress = (command: ICodeEntryCommand): string =>
  command.action === 'icode.entry.check'
    ? INITIAL_RECONCILE_PROGRESS
    : command.mode === 'default'
      ? INITIAL_RESTORE_PROGRESS
      : INITIAL_NEW_PROGRESS
const pendingResult = (message: string): ICodeEntryResult => ({ status: 'pending', message })
const defaultConcurrency = 2
async function readConcurrency(dataDir: string) {
  const file = join(dataDir, 'icode-entry-jobs', 'limits.json')
  let info
  try { info = await lstat(file) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaultConcurrency
    throw error
  }
  if (!info.isFile() || info.size > 1024) throw new Error('会话准备并发配置文件无效')
  const limits: unknown = JSON.parse(await readFile(file, 'utf8'))
  if (!limits || typeof limits !== 'object' || !('maxConcurrent' in limits) || Object.keys(limits).length !== 1
    || typeof limits.maxConcurrent !== 'number' || !Number.isInteger(limits.maxConcurrent)
    || limits.maxConcurrent < 1 || limits.maxConcurrent > 4) throw new Error('会话准备并发配置仅允许 maxConcurrent 为 1 至 4 的整数')
  return limits.maxConcurrent
}

export class ICodeEntryJobs {
  private readonly lifetime = new AsyncResource('icode-entry-jobs')
  private readonly queue = new Map<string, Job>()
  private readonly active = new Map<string, Job>()
  private readonly waiting = new Map<string, Set<() => void>>()
  private waitingCount = 0
  private maxConcurrent = defaultConcurrency
  private readonly stop = new AbortController()
  private readonly coordinator: ICodeEntryCoordinator
  constructor(private readonly config: ClientPluginConfig, private readonly report: (error: unknown) => void, private readonly observe: ObserveJob = (_command, run) => run()) {
    this.coordinator = new ICodeEntryCoordinator(config)
  }
  dispose() {
    this.stop.abort()
    this.queue.clear()
    for (const file of this.waiting.keys()) this.notify(file)
    this.lifetime.emitDestroy()
  }
  private notify(file: string) {
    this.waiting.get(file)?.forEach(wake => wake())
  }
  private waitForUpdate(file: string) {
    if (this.waitingCount >= 32) throw new Error('会话状态等待队列已满')
    const listeners = this.waiting.get(file) ?? new Set<() => void>()
    this.waiting.set(file, listeners)
    return new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer)
        listeners.delete(wake)
        this.waitingCount--
        if (!listeners.size) this.waiting.delete(file)
        resolve()
      }
      const timer = setTimeout(wake, 750)
      listeners.add(wake)
      this.waitingCount++
    })
  }
  private async write(file: string, job: Job) {
    const bytes = JSON.stringify(job)
    if (Buffer.byteLength(bytes) > 128 * 1024) throw new Error('会话后台任务记录超过容量上限')
    const temporary = file + '.' + randomUUID()
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
      const release = await acquireProcessLock(file)
      try { await rename(temporary, file) } finally { release() }
    } finally { await rm(temporary, { force: true }) }
  }
  private async read(file: string): Promise<Job | undefined> {
    let raw: string
    const release = await acquireProcessLock(file)
    try {
      const info = await lstat(file)
      if (!info.isFile() || info.isSymbolicLink() || info.size > 128 * 1024) throw new Error('会话后台任务记录无效')
      raw = await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    } finally { release() }
    const value = JSON.parse(raw) as Job
    if (value.schema !== 1 || !['queued', 'running', 'finished'].includes(value.state) || !value.command) throw new Error('会话后台任务记录损坏')
    if (value.state === 'finished' && (!value.result || !['opened','attention','setup','pending'].includes(value.result.status) || typeof value.result.message !== 'string')) throw new Error('会话后台任务结果损坏')
    checkedClientRequestIdentity(value.identity)
    return value
  }
  async current(scope: ICodeEntryScope, call: CallClientPlugin): Promise<ICodeEntryCommand | undefined> {
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const directory = join(this.config.dataDir, 'icode-entry-jobs', digest([identity, this.config.device?.nodeId]))
    const selected = await this.read(join(directory, 'scope-' + scopeKey(scope) + '.json'))
    if (!selected) return undefined
    const file = join(directory, digest(selected.command.operationId) + '.json')
    const trackedBeforeRead = this.active.has(file) || this.queue.has(file)
    let job = await this.read(file)
    if (trackedBeforeRead && job && job.state !== 'finished' && !this.active.has(file) && !this.queue.has(file)) {
      job = await this.read(file)
    }
    if (!job) throw new Error('会话后台任务索引缺少原记录')
    if (digest(job.identity) !== digest(identity)) throw new Error('会话后台任务身份已变化')
    if (job.command.scope.nodeId !== scope.nodeId || job.state === 'finished') return undefined
    if (!this.active.has(file) && !this.queue.has(file) && await this.coordinator.isUnresolved(job.command, identity)) return undefined
    return job.command
  }
  async call(command: ICodeEntryCommand, call: CallClientPlugin): Promise<ICodeEntryResult> {
    if (!command || typeof command !== 'object' || 'waitForUpdate' in command && (command.action !== 'icode.entry.status' || command.waitForUpdate !== true) || command.sourceRequestId !== undefined && (command.mode !== 'default' || typeof command.sourceRequestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(command.sourceRequestId)) || !['icode.entry.open', 'icode.entry.check', 'icode.entry.status'].includes(command.action) || typeof command.operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(command.operationId) || !['new', 'default'].includes(command.mode) || !command.scope || Object.keys(command.scope).some(key => !['projectId', 'taskId', 'nodeId'].includes(key)) || Object.entries(command.scope).some(([, value]) => typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) || !command.scope.projectId || command.scope.nodeId && !command.scope.taskId || Object.keys(command).some(key => !['action', 'operationId', 'scope', 'mode', 'previewProof', 'sourceRequestId', 'waitForUpdate'].includes(key)) || command.previewProof !== undefined && !/^[a-f0-9]{64}$/.test(command.previewProof)) throw new Error('Invalid iCode background command')
    if (this.stop.signal.aborted || !this.config.device?.nodeId || this.config.device.pending || !this.config.businessUrl || !this.config.dependencies || !this.config.dispatch) throw new Error('会话后台执行器不可用')
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    const directory = join(this.config.dataDir, 'icode-entry-jobs', digest([identity, this.config.device?.nodeId]))
    const file = join(directory, digest(command.operationId) + '.json')
    if (command.action === 'icode.entry.status') {
      const current = this.active.get(file) ?? this.queue.get(file)
      if (command.waitForUpdate && current) {
        if (digest(current.identity) !== digest(identity) || intentKey(current.command) !== intentKey(command)) throw new Error('会话请求身份或内容已变化')
        await this.waitForUpdate(file)
        if (this.stop.signal.aborted) throw new Error('会话后台执行器已停止')
        const after = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
        if (digest(after) !== digest(identity)) throw new Error('会话后台任务身份已变化')
      }
      const trackedBeforeRead = this.active.has(file) || this.queue.has(file)
      let job = await this.read(file)
      if (trackedBeforeRead && job && job.state !== 'finished' && !this.active.has(file) && !this.queue.has(file)) {
        job = await this.read(file)
      }
      if (job && (digest(job.identity) !== digest(identity) || intentKey(job.command) !== intentKey(command))) throw new Error('会话请求身份或内容已变化')
      if (job?.state === 'finished') {
        return job.result?.status === 'attention' && job.result.recovery === 'verify'
          ? { ...job.result, recovery: 'retry' }
          : job.result!
      }
      if (this.active.has(file) || this.queue.has(file)) return pendingResult(job?.progress ?? initialProgress(command))
      return job ? { status: 'attention', recovery: 'retry', message: '后台任务已中断，请重试。' } : { status: 'attention', recovery: 'retry', message: '未找到本机会话任务，请重试。' }
    }
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const scopeFile = join(directory, 'scope-' + scopeKey(command.scope) + '.json')
    const release = await acquireProcessLock(join(directory, '.jobs.lock'))
    try {
      const trackedBeforeRead = this.active.has(file) || this.queue.has(file)
      let job = await this.read(file)
      if (trackedBeforeRead && job && job.state !== 'finished' && !this.active.has(file) && !this.queue.has(file)) {
        job = await this.read(file)
      }
      if (job && (digest(job.identity) !== digest(identity) || intentKey(job.command) !== intentKey(command))) throw new Error('会话请求身份或内容已变化')
      if (job?.state === 'finished' && (command.action !== 'icode.entry.check' || job.result?.status === 'opened') && !(command.action === 'icode.entry.open' && job.result?.recovery === 'retry-open')) {
        return job.result!
      }
      if (this.active.has(file) || this.queue.has(file)) return pendingResult(job?.progress ?? initialProgress(command))
      const selected = await this.read(scopeFile)
      if (selected && selected.command.operationId !== command.operationId) {
        const previousFile = join(directory, digest(selected.command.operationId) + '.json')
        const previous = await this.read(previousFile)
        if (!previous) throw new Error('会话后台任务索引缺少原记录')
        if (digest(previous.identity) !== digest(identity)) throw new Error('会话后台任务身份已变化')
        const active = this.active.has(previousFile) || this.queue.has(previousFile)
        const interrupted = previous.state !== 'finished' && !active && !await this.coordinator.isUnresolved(previous.command, identity)
        if (active || interrupted && (command.action !== 'icode.entry.open' || command.mode !== 'new')) return { status: 'attention', message: '当前范围已有会话准备请求，请核对原请求。' }
      }
      if (this.queue.size + this.active.size >= 32) throw new Error('会话准备队列已满，请等待当前请求完成')
      if (!job && (await readdir(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).length >= 2048) throw new Error('会话后台任务记录已满，请维护本机记录')
      const concurrency = await readConcurrency(this.config.dataDir)
      const replayOpen = command.action === 'icode.entry.check' && (job?.command.action === 'icode.entry.open' || job?.replayOpen === true)
      const progress = initialProgress(command)
      job = { schema: 1, identity, command: { ...command }, state: 'queued', progress, ...(replayOpen ? { replayOpen: true } : {}) }
      await this.write(file, job)
      await this.write(scopeFile, job)
      this.maxConcurrent = concurrency
      this.queue.set(file, job)
      this.lifetime.runInAsyncScope(() => { void this.drain().catch(this.report) })
      return pendingResult(progress)
    } finally { release() }
  }
  private async drain() {
    if (this.stop.signal.aborted || this.active.size >= this.maxConcurrent) return
    const item = this.queue.entries().next().value as [string, Job] | undefined
    if (!item) return
    const [file, job] = item
    this.queue.delete(file); this.active.set(file, job)
    const call: CallClientPlugin = async (target, command) => {
      if (this.stop.signal.aborted) throw new Error('会话后台执行器已停止')
      if (target === 'account-access' && (command as { action?: string }).action === 'request-identity') {
        const current = checkedClientRequestIdentity(await this.config.dependencies!.call(target, command))
        if (digest(current) !== digest(job.identity)) throw new Error('Account request identity changed')
        return current
      }
      const action = (command as { action?: string }).action
      if (target === 'agent-management' && ['work.start', 'context.load', 'work.reconcile', 'work.native.return'].includes(String(action))) {
        job.progress = action === 'work.reconcile'
          ? INITIAL_RECONCILE_PROGRESS
          : action === 'work.native.return' || action === 'context.load' && job.command.mode === 'default'
            ? RESTORING_SESSION_PROGRESS
            : CREATING_SESSION_PROGRESS
        await this.write(file, job)
        this.notify(file)
        return this.config.dispatch!.call(target, command, { timeoutMs: 300_000, signal: this.stop.signal })
      }
      return this.config.dependencies!.call(target, command)
    }
    let pendingCheck: Promise<boolean> | undefined
    const hasPending = () => pendingCheck ??= this.coordinator.hasPendingOperation(job.command, job.identity).catch(stateError => {
      this.report(stateError)
      return true
    })
    try {
      job.state = 'running'; job.progress = initialProgress(job.command); await this.write(file, job)
      job.result = await this.observe(job.command, () => job.command.action === 'icode.entry.check'
        ? this.coordinator.resume(job.command, call, job.replayOpen, job.identity)
        : this.coordinator.call(job.command, call, false, job.identity), hasPending)
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 2000) : '会话准备失败，请核对原请求。'
      job.result = await hasPending()
        ? { status: 'attention', message }
        : { status: 'attention', reason: 'request-ended', disposition: 'failed', message }
      this.report(error)
    } finally {
      job.state = 'finished'
      try { await this.write(file, job) } finally { this.active.delete(file); this.notify(file); void this.drain().catch(this.report) }
    }
  }
}
