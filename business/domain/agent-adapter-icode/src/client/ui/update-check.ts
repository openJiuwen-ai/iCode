// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { failureMessage } from '@icode-teams/plugin-sdk/ui/observation'
import { upgradeBlocked, type ChrysRuntimeStatus } from '../../shared/chrys.js'

const intervalMs = 30 * 60_000
const resolveEntry = (status: ChrysRuntimeStatus, entry?: string) => {
  const list = status.discovery?.installations ?? []
  if (entry) return list.find(item => item.entry === entry)
  if (status.discovery?.selected) return list.find(item => item.entry === status.discovery?.selected)
  return list.length === 1 ? list[0] : undefined
}
const identity = (status: ChrysRuntimeStatus, entry?: string) => {
  const target = resolveEntry(status, entry)
  return JSON.stringify([target?.entry ?? entry ?? status.discovery?.selected, target?.target, target?.method, target?.version ?? status.version, status.platform])
}
const backendMaintenance = (status: ChrysRuntimeStatus, entry?: string) => {
  const target = resolveEntry(status, entry)
  return (target?.entry ? status.maintenanceByEntry?.[target.entry] : undefined) ?? status.maintenance
}

export class UpdateCheck {
  private current?: string
  private readonly results = new Map<string, { at: number; backendCheckedAt?: string; maintenance: NonNullable<ChrysRuntimeStatus['maintenance']> }>()
  private readonly pending = new Map<string, Promise<ChrysRuntimeStatus>>()
  private readonly listeners = new Set<(status: ChrysRuntimeStatus) => void>()
  private timer?: ReturnType<typeof setTimeout>
  private disposed = false
  private latest?: { status: ChrysRuntimeStatus; attached: boolean; fresh: boolean; entry?: string }

  constructor(private readonly call: <T>(input: Record<string, unknown>) => Promise<T>, private readonly changed: (status: ChrysRuntimeStatus) => void) {}

  view(status: ChrysRuntimeStatus, entry?: string): ChrysRuntimeStatus {
    const result = this.results.get(identity(status, entry))
    const currentMaintenance = backendMaintenance(status, entry)
    const newerBackend = currentMaintenance?.checkedAt && currentMaintenance.checkedAt !== result?.backendCheckedAt
      && (!result?.backendCheckedAt || Date.parse(currentMaintenance.checkedAt) > Date.parse(result.backendCheckedAt))
    const effective = result && !newerBackend ? result.maintenance : currentMaintenance
    if (!effective) return status
    const target = resolveEntry(status, entry)
    return {
      ...status,
      maintenance: effective,
      ...(target?.entry ? { maintenanceByEntry: { ...status.maintenanceByEntry, [target.entry]: effective } } : {}),
    }
  }

  matches(left: ChrysRuntimeStatus, right: ChrysRuntimeStatus, entry?: string) { return identity(left, entry) === identity(right, entry) }
  subscribe(listener: (status: ChrysRuntimeStatus) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  check(status: ChrysRuntimeStatus, request = this.call, entry?: string): Promise<ChrysRuntimeStatus> {
    if (this.disposed) return Promise.reject(new Error('更新检查页面已关闭'))
    const target = resolveEntry(status, entry)
    const targetEntry = target?.entry ?? entry ?? status.discovery?.selected ?? null
    const key = identity(status, targetEntry ?? undefined), pending = this.pending.get(key)
    if (this.current === key && this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (pending) return pending
    const publish = (runtime: ChrysRuntimeStatus, maintenance: NonNullable<ChrysRuntimeStatus['maintenance']>) => {
      if (this.disposed) return runtime
      const at = Date.now(), checkedAt = maintenance.checkedAt ?? new Date(at).toISOString()
      const currentMaintenance = backendMaintenance(runtime, targetEntry ?? undefined)
      if (!this.results.has(key) && this.results.size >= 32) this.results.delete(this.results.keys().next().value!)
      this.results.set(key, { at, backendCheckedAt: currentMaintenance?.checkedAt, maintenance: { ...maintenance, checkedAt } })
      const result: ChrysRuntimeStatus = {
        ...runtime,
        maintenance: { ...maintenance, checkedAt },
        ...(targetEntry ? { maintenanceByEntry: { ...runtime.maintenanceByEntry, [targetEntry]: { ...maintenance, checkedAt } } } : {}),
      }
      if (this.current === key) this.changed(result)
      for (const listener of this.listeners) listener(result)
      return result
    }
    const operation = Promise.resolve().then(() => {
      publish(status, { state: 'checking' })
      return request<{ status: ChrysRuntimeStatus }>({
        action: 'check-update',
        ...(targetEntry ? { entry: targetEntry } : {}),
        expectedEntry: targetEntry,
      })
    }).then(result => {
      if (!this.matches(status, result.status, targetEntry ?? undefined)) throw new Error('更新检查结果与请求的安装不一致，请重新检查')
      const returned = backendMaintenance(result.status, targetEntry ?? undefined)
      if (!returned) throw new Error('更新检查未返回结果，请重新检查')
      return publish(result.status, returned)
    }).catch(error => publish(status, { state: 'failed', error: failureMessage(error) }))
      .finally(() => {
        this.pending.delete(key)
        if (!this.disposed && this.current && this.current !== key && this.latest) this.read(this.latest.status, this.latest.attached, this.latest.fresh, this.latest.entry)
      })
    this.pending.set(key, operation)
    return operation
  }

  read(status: ChrysRuntimeStatus, attached: boolean, fresh = false, entry?: string) {
    this.latest = { status, attached, fresh, entry }
    const target = resolveEntry(status, entry)
    const op = status.operation
    const eligible = attached && status.discovery?.state !== 'failed'
      && Boolean(target?.version) && !target?.error && target?.method !== 'external' && target?.method !== 'managed-runtime'
      && !upgradeBlocked(op)
    this.current = eligible ? identity(status, target?.entry) : undefined
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined }
    if (this.disposed || !this.current || this.pending.size) return
    const key = this.current
    const currentMaintenance = backendMaintenance(status, target?.entry)
    const checkedAt = currentMaintenance?.state === 'checking' ? NaN : Date.parse(currentMaintenance?.checkedAt ?? '')
    const attemptedAt = this.results.get(key)?.at ?? 0
    if (!fresh && Date.now() - Math.max(Number.isFinite(checkedAt) ? checkedAt : 0, attemptedAt) < intervalMs) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed || this.current !== key) return
      void this.check(status, this.call, target?.entry)
    }, 0)
  }

  dispose() { this.disposed = true; if (this.timer) clearTimeout(this.timer); this.listeners.clear(); this.results.clear() }
}
