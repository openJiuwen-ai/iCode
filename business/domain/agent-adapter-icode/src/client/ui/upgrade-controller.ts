// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { isVersion, needsInstallationCheck, upgradeRunning, upgradeBlocked } from '../../shared/chrys.js'
import type { ChrysOperationDiagnostics, ChrysOperationSnapshot, ChrysProcessPlan, ChrysRuntimeStatus, ChrysUpgradeOperation } from '../../shared/chrys.js'

export function isSupersededOperation(operation: ChrysUpgradeOperation | undefined, currentVersion?: string): boolean {
  if (!operation || !currentVersion || operation.state !== 'finished' || operation.result === 'completed') return false
  if (needsInstallationCheck(operation) || operation.installationEffect === 'unverified' || operation.installationEffect === 'target-verified') return false
  if (!['unchanged', 'previous-restored'].includes(operation.installationEffect ?? '') && operation.result !== 'cancelled') return false
  const compared = currentVersion.localeCompare(operation.toVersion, undefined, { numeric: true })
  return compared > 0 || compared === 0 && !operation.repair
}

export type UpgradeRequest = { action: 'upgrade'; version: string; expectedEntry: string | null; requestId: string; retryOf?: string; recoveryOf?: string; acknowledged?: boolean }
type RequestResult = { operation?: ChrysUpgradeOperation; retired?: boolean; rejected?: { requestId: string; error: string } }
export type PrepareInstall = (request: UpgradeRequest) => Promise<boolean>
export interface UpgradeRequestError { requestId: string; installationEntry?: string; version: string; outcome: 'rejected' | 'unknown'; message: string; recordedAt: string; previousOperationId?: string; supersededBy?: string }
export interface UpgradeView { snapshot?: ChrysOperationSnapshot; runtime?: ChrysRuntimeStatus; error?: string; requestError?: UpgradeRequestError; requestHistory: UpgradeRequestError[]; pending?: UpgradeRequest; submitting: boolean }
const validRequestId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
const requestKey = 'icode.pending-upgrade-request'
const invalidRecord = '本页的升级请求记录已损坏。请清除记录并重新读取任务。'

function parseRequest(saved: string): UpgradeRequest {
  const input = JSON.parse(saved) as UpgradeRequest
  if (input?.action !== 'upgrade' || !validRequestId(input.requestId) || typeof input.version !== 'string' || !isVersion(input.version)
    || input.expectedEntry !== null && typeof input.expectedEntry !== 'string'
    || input.retryOf !== undefined && !validRequestId(input.retryOf) || input.recoveryOf !== undefined && !validRequestId(input.recoveryOf))
    throw new SyntaxError(invalidRecord)
  return input
}

export class UpgradeController {
  private view: UpgradeView = { submitting: false, requestHistory: [] }
  private readonly listeners = new Set<(view: UpgradeView, refreshed?: ChrysRuntimeStatus) => void>()
  private timer?: ReturnType<typeof setTimeout>
  private reading?: Promise<void>
  private disposed = false
  private activeId?: string
  private dismissedId?: string
  private storageError?: string
  get invalidRequest() { return this.storageError === invalidRecord }
  constructor(private readonly call: <T>(input: Record<string, unknown>) => Promise<T>, private readonly terminal: () => void | Promise<void | ChrysRuntimeStatus>) {
    try {
      const saved = sessionStorage.getItem(requestKey)
      if (saved !== null) this.view.pending = parseRequest(saved)
      this.dismissedId = sessionStorage.getItem('icode.dismissed-upgrade') ?? undefined
    } catch (error) { this.storageError = error instanceof SyntaxError ? invalidRecord : '无法访问本页的升级记录，请重新打开页面。'; this.view.error = this.storageError }
  }
  async discardInvalidRequest() {
    if (!this.invalidRequest) return
    try {
      this.clearPending()
      this.storageError = undefined
      await this.refresh()
    } catch { this.view.error = '无法清除本页记录，请重新打开页面。'; this.emit() }
  }
  get current() { return this.view }
  taskFor(entry?: string | null) {
    const { runtime, snapshot, pending, requestError, error } = this.view
    const op = snapshot?.operation
    const owner = op && runtime?.operation?.id === op.id ? runtime.operationOwner ?? op.installationEntry : op?.installationEntry
    const defaultTarget = runtime?.discovery?.selected ?? (runtime?.discovery?.installations.length === 1 ? runtime.discovery.installations[0]?.entry : undefined)
    const target = pending ? pending.expectedEntry : requestError?.installationEntry ?? (op ? owner : defaultTarget)
    const matched = runtime?.discovery?.installations.find(item => item.entry === target)
    const instance = matched?.entry ?? null
    if (entry !== undefined && entry !== instance) return
    const operation = owner === target ? op : undefined
    const superseded = isSupersededOperation(operation, matched?.version)
    const hidden = this.dismissible && (this.dismissedId === operation?.id || operation?.result === 'completed' && Boolean(runtime && !instance))
    const abandoned = operation?.abandonedAt && !upgradeBlocked(operation)
    const visible = Boolean(pending || requestError || error || operation && !hidden && !abandoned && !superseded)
    return { operation, instance, target, visible, superseded }
  }
  get syncing() {
    const snapshot = this.view.snapshot, op = snapshot?.operation
    return Boolean(op && op.id === this.activeId && (op.state === 'finished' || !snapshot?.active && !upgradeRunning(op)))
  }
  get dismissible() {
    const { snapshot, pending, requestError, error, submitting } = this.view
    const op = snapshot?.operation
    if (this.syncing || pending || requestError || error || submitting || snapshot?.active || !op || op.state !== 'finished') return false
    if (op.result === 'completed') return true
    if (needsInstallationCheck(op) || op.installationEffect === 'unverified' || op.installationEffect === 'target-verified') return false
    return ['unchanged', 'previous-restored'].includes(op.installationEffect ?? '') || op.result === 'cancelled'
  }
  dismiss(id: string) {
    if (!this.dismissible || this.view.snapshot?.operation?.id !== id) return
    this.dismissedId = id
    try { sessionStorage.setItem('icode.dismissed-upgrade', id) }
    catch (error) { this.view.error = failureMessage(error) }
    this.emit()
  }
  setRuntime(runtime: ChrysRuntimeStatus) {
    this.view.runtime = runtime
    const op = runtime.operation
    if (op && upgradeRunning(op)) this.activeId = op.id
    this.emit()
  }
  subscribe(listener: (view: UpgradeView, refreshed?: ChrysRuntimeStatus) => void) { this.listeners.add(listener); listener(this.view); return () => { this.listeners.delete(listener) } }
  private emit(refreshed?: ChrysRuntimeStatus) { if (!this.disposed) for (const listener of this.listeners) listener(this.view, refreshed) }
  private clearPending() { sessionStorage.removeItem(requestKey); this.view.pending = undefined; this.view.requestError = undefined }
  private acceptResult(request: UpgradeRequest, result: RequestResult) {
    if (request !== this.view.pending) return
    const op = result.operation
    if (op) {
      if (op.requestId !== request.requestId) throw new Error('升级请求回读不匹配')
      if (op.toVersion !== request.version || op.retryOf !== request.retryOf || op.recoveryOf !== request.recoveryOf) {
        this.clearPending()
        this.view.requestError = { requestId: request.requestId, installationEntry: request.expectedEntry ?? undefined, version: request.version,
          outcome: 'rejected', message: '请求编号已被其他任务使用，请重新发起升级。', recordedAt: new Date().toISOString(), previousOperationId: op.id }
        return
      }
      this.activeId = op.id
    } else if (result.retired !== true) return
    this.clearPending()
  }
  async retirePending() {
    const request = this.view.pending
    if (!request || this.view.submitting) return
    this.view.submitting = true
    this.emit()
    try {
      const result = await this.call<RequestResult>({ action: 'operation-retire-request', requestId: request.requestId })
      this.acceptResult(request, result)
    } catch {
      this.view.error = '暂时无法结束请求，请重新查询。'
    } finally {
      this.view.submitting = false
      this.emit()
      await this.refresh()
    }
  }
  private archiveRequestError(operationId?: string) {
    const error = this.view.requestError
    if (!error || error.outcome !== 'rejected') return
    this.view.requestHistory = [...this.view.requestHistory.filter(item => item.requestId !== error.requestId), { ...error, supersededBy: operationId }].slice(-20)
    this.view.requestError = undefined
  }
  private schedule() {
    if (this.timer) clearTimeout(this.timer)
    if (!this.disposed && (this.view.error && !this.storageError || this.view.pending || this.view.snapshot?.active || this.syncing || this.view.requestError)) {
      const idle = !this.view.pending && !this.view.snapshot?.active && this.view.requestError?.outcome === 'rejected'
      this.timer = setTimeout(() => void this.refresh(), idle ? document.visibilityState === 'hidden' ? 30_000 : 10_000 : document.visibilityState === 'hidden' ? 10_000 : 1_500)
    }
  }
  refresh(): Promise<void> {
    if (this.reading) return this.reading
    this.reading = (async () => {
      let refreshed: ChrysRuntimeStatus | void = undefined
      try {
        if (this.view.pending) {
          const pending = this.view.pending
          const result = await this.call<RequestResult>({ action: 'operation-lookup', requestId: pending.requestId })
          this.acceptResult(pending, result)
        }
        const snapshot = await this.call<ChrysOperationSnapshot>({ action: 'operation-current' })
        if (!snapshot || !snapshot.actions || typeof snapshot.observedAt !== 'string') throw new Error('升级任务状态格式无效')
        this.view.snapshot = snapshot
        this.view.error = this.storageError
        const op = snapshot.operation
        const requestError = this.view.requestError
        if (op && requestError?.outcome === 'rejected' && requestError.installationEntry
          && [op.installationEntry, op.resultEntry, this.view.runtime?.operation?.id === op.id ? this.view.runtime.operationOwner : undefined].includes(requestError.installationEntry)
          && op.id !== requestError.previousOperationId && op.requestId !== requestError.requestId) this.archiveRequestError(op.id)
        if (op && (snapshot.active || upgradeRunning(op))) this.activeId = op.id
        if (!snapshot.active && this.syncing) {
          this.emit()
          try {
            refreshed = await this.terminal()
            if (refreshed) this.view.runtime = refreshed
            this.activeId = undefined
          } catch {
            this.view.error = '任务已结束，暂时无法刷新版本信息。请重新读取。'
          }
        }
      } catch { this.view.error = '任务状态未取得，正在自动重试。' }
      this.emit(refreshed || undefined)
    })().finally(() => { this.reading = undefined; this.schedule() })
    return this.reading
  }
  async start(input: { version: string; expectedEntry: string | null; retryOf?: string; recoveryOf?: string; acknowledged?: boolean }, prepareInstall?: PrepareInstall) {
    if (this.storageError) throw new Error(this.storageError)
    if (this.view.submitting || this.view.pending) throw new Error('请先核对未完成的升级请求')
    const request: UpgradeRequest = { action: 'upgrade', ...input, requestId: crypto.randomUUID() }
    if (prepareInstall) {
      this.view.submitting = true
      this.emit()
      try { if (!await prepareInstall(request)) return }
      finally { this.view.submitting = false; this.emit() }
    }
    sessionStorage.setItem(requestKey, JSON.stringify(request))
    this.view.pending = request
    return this.sendPending()
  }
  async sendPending() {
    if (!this.view.pending || this.view.submitting) return
    this.archiveRequestError()
    this.view.submitting = true; this.view.requestError = undefined; this.emit()
    const request = this.view.pending
    const previousOperationId = this.view.snapshot?.operation?.id
    const installationEntry = request.expectedEntry ?? this.view.runtime?.installation?.entry
    const failure = (outcome: UpgradeRequestError['outcome'], error: string): UpgradeRequestError => ({ requestId: request.requestId, installationEntry, version: request.version, outcome, message: error, recordedAt: new Date().toISOString(), previousOperationId })
    try {
      const result = await this.call<RequestResult>(request)
      if (this.view.pending !== request) return
      if (result.rejected?.requestId === request.requestId) {
        const error = failure('rejected', `升级未开始：${result.rejected.error}`)
        this.clearPending(); this.view.requestError = error; return
      }
      if (!result.operation || result.operation.requestId !== request.requestId) throw new Error('升级请求回读不匹配，请核对原请求')
      this.acceptResult(request, result)
    } catch (error) { if (this.view.pending?.requestId === request.requestId) this.view.requestError = failure('unknown', `升级请求结果未确认：${failureMessage(error)}`) }
    finally { this.view.submitting = false; this.emit(); await this.refresh() }
  }
  async retry(op: ChrysUpgradeOperation, prepareInstall?: PrepareInstall) {
    const task = this.taskFor()
    if (task?.operation?.id !== op.id || !this.view.snapshot?.actions.retry) throw new Error('升级任务已变化，请刷新后再试。')
    return this.start({ version: op.toVersion, expectedEntry: op.previousMethod === 'none' ? null : task.target ?? null, retryOf: op.id }, prepareInstall)
  }
  async plan() {
    const op = this.view.snapshot?.operation
    if (!op || !this.view.snapshot?.actions.terminate) throw new Error('当前没有等待退出的任务')
    return (await this.call<{ plan: ChrysProcessPlan }>({ action: 'operation-process-plan', operationId: op.id, scope: 'installation' })).plan
  }
  diagnostics(operationId: string, offset?: number) { return this.call<ChrysOperationDiagnostics>({ action: 'operation-diagnostics', operationId, offset }) }
  async control(kind: 'terminate' | 'cancel' | 'reconcile' | 'abandon', plan?: ChrysProcessPlan, operationId?: string) {
    const op = this.view.snapshot?.operation
    if (this.view.submitting) return
    if (!op || operationId && op.id !== operationId) return this.refresh()
    this.view.submitting = true; this.view.error = undefined; this.emit()
    try {
      const snapshot = await this.call<ChrysOperationSnapshot>({ action: `operation-${kind}`, operationId: op.id, requestId: crypto.randomUUID(), ...(plan ? { planId: plan.id, acknowledged: true } : {}) })
      this.view.snapshot = snapshot
      if (snapshot.operation) this.activeId = snapshot.operation.id
    } catch { this.view.error = '暂时无法确认操作结果，正在重新查询。' }
    finally { this.view.submitting = false; this.emit(); this.schedule() }
  }
  dispose() { this.disposed = true; if (this.timer) clearTimeout(this.timer); this.listeners.clear() }
}
