// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { installationIssue } from './installation-verification.js'
import { setTimeout as delay } from 'node:timers/promises'
import { legacyReinstall, needsInstallationCheck, type ChrysOperationActions, type ChrysOperationControl, type ChrysOperationSnapshot, type ChrysProcessBlocker, type ChrysProcessPlan, type ChrysUpgradeOperation } from '../shared/chrys.js'
import { sameHostPath } from './installation-path.js'
import { icodeProcessOwner, sessionIds } from './process-ownership.js'
import { processIdentity, terminateIdentifiedIcodeProcess, terminateWindowsSessions } from './process-control.js'
import { markResultSaveFailure, maxOperationControls, maxProcessResults } from './runtime-storage.js'

const recoveryBlocked = (op: ChrysUpgradeOperation) => [op.issue, op.recoveryIssue].some(issue =>
  ['evidence-missing', 'evidence-unreadable', 'data-changed', 'target-changed', 'data-overlap'].includes(issue?.code ?? ''))

export const checkedRequestId = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new Error('操作请求编号无效')
  return value
}
interface ControlHost {
  current(): ChrysUpgradeOperation | undefined
  active(): boolean
  canCancel(): boolean
  reserveCancellation(): () => void
  abort(reason?: Error): void
  patch(operation: ChrysUpgradeOperation, changes: Partial<ChrysUpgradeOperation>): Promise<void>
  scan(): Promise<ChrysProcessBlocker[]>
  reconcile(operation: ChrysUpgradeOperation): Promise<void>
  terminate?: typeof terminateIdentifiedIcodeProcess
}

type ApprovedProcess = ChrysProcessBlocker & { registration?: symbol }
type ConfirmedPlan = Omit<ChrysProcessPlan, 'processes'> & { approved: Map<number, ApprovedProcess> }
const exitKey = (operationId: string, row: ChrysProcessBlocker) =>
  JSON.stringify([operationId, processIdentity(row), row.installationEntry, sessionIds(row.sessions), row.canTerminate])

export class UpgradeControls {
  private readonly plans = new Map<string, ConfirmedPlan>()
  private manualExits = new Map<string, { registration?: symbol; reason: string }>()
  private flight?: Promise<void>
  private acceptance?: Promise<void>
  constructor(private readonly host: ControlHost) {}
  get busy() { return Boolean(this.acceptance || this.flight) }
  async stop() { await this.acceptance; await this.flight }
  clearPlans() { this.plans.clear(); this.manualExits.clear() }
  get actions(): ChrysOperationActions {
    const op = this.host.current()
    const active = this.host.active()
    const idle = !this.busy && !active
    const cancel = Boolean(op && !this.busy && this.host.canCancel())
    const reconcile = idle && needsInstallationCheck(op)
    return {
      cancel, reconcile,
      terminate: Boolean(cancel && active && op?.step === 'wait' && op.idleWait?.blockers.length),
      abandon: Boolean(op && op.installationEffect !== 'target-verified' && !op.abandonedAt && idle && (reconcile || op.result === 'failed' || op.result === 'rolled-back')),
      retry: Boolean(op && !['package-unavailable', 'newer-installed'].includes(op.issue?.code ?? '') && (op.installationEntry || op.resultEntry || op.proof?.entry) && !op.abandonedAt && idle && op.cleanupComplete && op.state === 'finished' && op.result !== 'completed' && ['unchanged', 'previous-restored'].includes(op.installationEffect ?? '')),
      recover: Boolean(reconcile && op && (op.verificationScope
        ? op.recoveryTarget?.identity && op.recoveryTarget.dataOperationId && op.installationEffect === 'unverified' && !recoveryBlocked(op)
        : legacyReinstall(op))),
    }
  }
  snapshot(): ChrysOperationSnapshot {
    const op = this.host.current()
    return { ...(op ? { operation: structuredClone(op) } : {}), active: this.busy || this.host.active(), observedAt: new Date().toISOString(), actions: this.actions }
  }
  private current(id: string) {
    const op = this.host.current()
    if (!op || op.id !== id) throw new Error('升级任务已变化，请重新查看')
    return op
  }
  async plan(operationId: string, scope: 'installation' | 'user'): Promise<ChrysProcessPlan> {
    if (scope !== 'installation') throw new Error('只允许处理本次安装的会话')
    const op = this.current(operationId)
    if (!this.actions.terminate || !op.installationEntry) throw new Error('当前任务没有等待退出的进程')
    const processes: ChrysProcessPlan['processes'] = structuredClone(await this.host.scan())
    if (!this.actions.terminate || this.current(operationId) !== op) throw new Error('升级阶段已变化，请重新查看')
    const plan = { id: randomUUID(), operationId, installationEntry: op.installationEntry, scope, expiresAt: new Date(Date.now() + 60_000).toISOString() } as const
    for (const [id, value] of this.plans) {
      if (Date.parse(value.expiresAt) <= Date.now() || value.operationId !== op.id) this.plans.delete(id)
    }
    if (this.plans.size >= 16) this.plans.delete(this.plans.keys().next().value!)
    const approved = new Map<number, ApprovedProcess>()
    const remaining: typeof this.manualExits = new Map()
    for (const row of processes) {
      const registration = icodeProcessOwner(row.pid)?.registration
      const key = exitKey(operationId, row)
      const failure = this.manualExits.get(key)
      if (failure && failure.registration === registration) {
        row.manualExitReason = failure.reason
        remaining.set(key, failure)
      } else approved.set(row.pid, { ...row, sessions: structuredClone(row.sessions), registration })
    }
    this.manualExits = remaining
    if (approved.size) this.plans.set(plan.id, { ...plan, approved })
    return { ...plan, processes }
  }
  async inspectOnStartup() {
    const op = this.host.current()
    if (!op || op.abandonedAt || !this.actions.reconcile) return
    if (op.control?.kind === 'reconcile' && op.control.state === 'failed' && recoveryBlocked(op)) return
    await this.execute(op.id, 'reconcile', randomUUID(), true)
  }
  async run(operationId: string, kind: ChrysOperationControl['kind'], requestId: string, planId?: string, acknowledged?: boolean) {
    return this.execute(operationId, kind, requestId, false, planId, acknowledged)
  }
  private async execute(operationId: string, kind: ChrysOperationControl['kind'], requestId: string, automatic: boolean, planId?: string, acknowledged?: boolean) {
    checkedRequestId(requestId)
    const op = this.current(operationId)
    const previous = op.control?.id === requestId ? op.control : op.controls?.find(item => item.id === requestId)
    if (previous) {
      if (previous.kind !== kind) throw new Error('请求编号已用于其他操作')
      return
    }
    if (!this.actions[kind]) throw new Error('当前升级阶段不能执行此操作，请刷新任务')
    const recordRequest = !automatic && !(op.abandonedAt && kind === 'reconcile')
    if (recordRequest && (op.controls?.length ?? 0) >= maxOperationControls) throw new Error('此任务操作次数已达上限，请先核对任务结果')
    const plan = kind === 'terminate' ? this.plans.get(planId ?? '') : undefined
    if (kind === 'terminate' && (!plan || acknowledged !== true || plan.operationId !== operationId || !sameHostPath(op.installationEntry, plan.installationEntry) || Date.parse(plan.expiresAt) <= Date.now())) throw new Error('进程确认清单已过期，请重新查看并确认')
    const undoCancellation = kind === 'cancel' ? this.host.reserveCancellation() : undefined
    const control: ChrysOperationControl = { id: requestId, kind, state: 'running', startedAt: new Date().toISOString() }
    const controls = op.controls ?? []
    try { this.acceptance = this.host.patch(op, { control, controls: recordRequest ? [...controls, control] : controls }); await this.acceptance }
    catch (error) { undoCancellation?.(); throw error }
    finally { this.acceptance = undefined }
    if (kind === 'cancel') return this.host.abort()
    if (plan) this.plans.clear()
    this.flight = (async () => {
      try {
        if (plan) control.results = await this.endConfirmedProcesses(plan)
        else if (kind === 'reconcile') await this.host.reconcile(op)
        else throw new Error('不支持的升级操作')
        const failed = control.results?.filter(item => item.state === 'failed')
        if (control.results && control.results.length > maxProcessResults) {
          control.results = [...failed!, ...control.results.filter(item => item.state !== 'failed')].slice(0, maxProcessResults)
        }
        if (failed?.length) throw new Error(`${failed.length} 个进程未能结束，请查看清单并手动处理`)
        control.state = 'completed'
      } catch (error) {
        control.state = 'failed'
        control.error = (error instanceof Error ? error.message : String(error)).slice(0, 2048)
        control.issue = installationIssue(error, op.step ?? 'verify')
      }
      control.completedAt = new Date().toISOString()
      await this.host.patch(op, { control, controls: op.controls!.map(item => item.id === control.id ? control : item) })
    })().finally(() => { this.flight = undefined })
    void this.flight.catch(error => {
      markResultSaveFailure(op, `任务操作结果保存失败：${error instanceof Error ? error.message : String(error)}`)
      this.host.abort(new Error(op.error))
    })
  }
  private async endConfirmedProcesses(plan: ConfirmedPlan): Promise<NonNullable<ChrysOperationControl['results']>> {
    const scan = async () => new Map((await this.host.scan()).map(row => [row.pid, row]))
    const { approved } = plan
    const changed = (row: ApprovedProcess, current: ChrysProcessBlocker) => {
      if (row.createdAt && current.createdAt && row.createdAt !== current.createdAt) return '进程身份已变化，未结束新进程'
      if (sessionIds(row.sessions) !== sessionIds(current.sessions)) return '会话清单已变化，未结束新会话'
      if (!sameHostPath(current.installationEntry, plan.installationEntry) || !sameHostPath(row.installationEntry, plan.installationEntry)) return '会话所属安装已变化，未结束进程'
      if (icodeProcessOwner(row.pid)?.registration !== row.registration) return '会话连接已变化，未结束新连接'
    }
    const ownerMismatch = (row: ChrysProcessBlocker, afterStop: boolean) => {
      const owner = icodeProcessOwner(row.pid)
      if (!owner) return
      const connected = owner.sessions?.()
      const expected = new Set(row.sessions?.map(session => session.id))
      if (owner.kind !== 'session' || !sameHostPath(owner.entry, plan.installationEntry) || !expected.size || !connected
        || connected.some(session => !expected.has(session.id))
        || !afterStop && connected.length !== expected.size) return '进程所属会话已变化，未结束进程'
    }
    const forceRefusal = (row: ChrysProcessBlocker, current: ChrysProcessBlocker) => {
      if (!row.canTerminate || !current.canTerminate) return current.protectedReason || row.protectedReason || '无法确认进程归属，请手动退出'
      if (processIdentity(current) !== processIdentity(row)) return '进程身份已变化，未结束新进程'
    }
    const stops = new Set<() => Promise<void>>()
    const rejected = new Map<number, string>()
    const first = await scan()
    for (const row of approved.values()) {
      const current = first.get(row.pid)
      if (!current) { rejected.set(row.pid, '会话已退出，未结束新进程'); continue }
      const change = changed(row, current) ?? ownerMismatch(row, false)
      if (change) { rejected.set(row.pid, change); continue }
      const reason = forceRefusal(row, current)
      if (reason) rejected.set(row.pid, reason)
      const stop = icodeProcessOwner(row.pid)?.stop
      if (stop) stops.add(stop)
    }
    await Promise.allSettled([...stops].map(async stop => stop()))
    let remaining = await scan()
    let stale = false
    const results: NonNullable<ChrysOperationControl['results']> = []
    const windows: ChrysProcessBlocker[] = []
    const depth = (row: ChrysProcessBlocker) => { let n = 0, parent = row.parentPid; const visited = new Set<number>(); while (parent && approved.has(parent) && !visited.has(parent)) { visited.add(parent); n++; parent = approved.get(parent)!.parentPid } return n }
    for (const row of [...approved.values()].sort((a, b) => depth(b) - depth(a))) {
      if (stale && !row.registration) { remaining = await scan(); stale = false }
      const current = remaining.get(row.pid)
      if (!current) { results.push({ pid: row.pid, state: 'exited' }); continue }
      try {
        const reason = rejected.get(row.pid) ?? changed(row, current) ?? ownerMismatch(row, true) ?? forceRefusal(row, current)
        if (reason) throw new Error(reason)
        if (!this.host.terminate && process.platform === 'win32') { windows.push(row); continue }
        stale = true
        const state = await (this.host.terminate ?? terminateIdentifiedIcodeProcess)(row)
        results.push({ pid: row.pid, state })
      } catch (error) { results.push({ pid: row.pid, state: 'failed', error: (error instanceof Error ? error.message : String(error)).slice(0, 512) }) }
    }
    if (windows.length) results.push(...await terminateWindowsSessions(windows))
    await delay(100)
    const live = await scan()
    for (const result of results) {
      const row = approved.get(result.pid)!, current = live.get(result.pid)
      if (!current || processIdentity(current) !== processIdentity(row)) continue
      if (result.state !== 'failed') { result.state = 'failed'; result.error = '结束请求已发送，但进程仍未退出' }
      if (changed(row, current) || !row.canTerminate && current.canTerminate) continue
      this.manualExits.set(exitKey(plan.operationId, current), { registration: row.registration, reason: result.error || '会话仍未退出' })
    }
    return results
  }
}
