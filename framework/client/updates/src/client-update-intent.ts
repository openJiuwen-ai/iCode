// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { lstat, mkdir, readFile } from 'node:fs/promises'
import { acquireFileLock } from '../../../shared/file-lock/file-lock.js'
import { execFile } from 'node:child_process'
import { promisify, isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import type { ObserveService } from '../../../shared/plugin-contracts/observation.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import type { ClientUpdateReport, ClientUpdateTarget, ClientUpdateTargetUnchanged, KnownClientUpdateTarget } from '../contracts/client-update-intent.js'
import type { InstallationPermit, InstallationTransaction } from '../contracts/installation.js'
import { installationTerminal } from '../contracts/installation.js'
import { checkedInstallationTarget, commitInstallationJson, installationDirectory, readInstallationTransaction, withInstallationIntent } from './installation-state.js'
import { launchInstaller, pinInstaller, verifyPinnedInstaller } from '../../installation/src/installer-executor.js'
import { retireInstallationPayloads } from '../../installation/src/installation-retention.js'
import { checkBinding, type InstallationBinding } from '../../installation/src/management/installation.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { PlatformUpdateState } from '../../../shared/installation-contracts/platform-update-state.js'
import { ClientDownloadCapabilityError, ClientDownloadInterruptedError } from '../contracts/client-updates.js'
import { readProductInstallation } from '../../installation/src/product-installation.js'
import { componentsDigest, productInstallationDigest } from '../../../shared/installation/components-digest.js'

const exec = promisify(execFile)
export class UpdateManagementHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'UpdateManagementHttpError'
  }
}

export interface ClientUpdateRetryResponse {
  retried: true
  requestId: string
  targetId: string
  revision: number
  previousTargetId: string
  previousRevision: number
  retriesUsed: number
  maxRetries: number
}

const SIGNED_URL_REFRESH_LEAD_MS = 120_000
interface IntentState {
  schema: 2
  current?: { target: ClientUpdateTarget; cancelled?: string; bootstrapFailure?: string; resultDisposition?: 'accepted' | 'rejected' }
  next?: ClientUpdateTarget
  reports: ClientUpdateReport[]
  repair?: { id: string; planId: string }
  rejectedReports?: Array<{ report: ClientUpdateReport; error: string }>
}
export interface UpdateHeartbeat {
  target?: ClientUpdateTarget
  targetUnchanged?: ClientUpdateTargetUnchanged
  revoked?: { targetId: string; revision: number; reason: string }
  acknowledged?: { targetId: string; revision: number }
  acknowledgedRepair?: string
  rejectedReport?: { targetId: string; revision: number; error: string }
  requireFullComponents?: true
}

export interface PreparedUpdateHeartbeat {
  report?: ClientUpdateReport
  repair?: { id: string; planId: string }
  knownTarget?: KnownClientUpdateTarget
}

function parseCompactUtcTimestamp(raw: string): number | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(raw)
  if (!match) return undefined
  const ms = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
  return Number.isFinite(ms) ? ms : undefined
}

export function urlsNearExpiry(target: ClientUpdateTarget, nowMs = Date.now()): boolean {
  const cutoffMs = nowMs + SIGNED_URL_REFRESH_LEAD_MS
  for (const rawUrl of Object.values(target.artifactUrls ?? {})) {
    if (!URL.canParse(rawUrl)) continue
    const params = new URL(rawUrl).searchParams
    const unixExpiry = params.get('expires') ?? params.get('Expires')
    if (unixExpiry && /^\d+$/.test(unixExpiry) && Number(unixExpiry) * 1000 <= cutoffMs) return true
    const amzDate = params.get('X-Amz-Date')
    const amzExpires = params.get('X-Amz-Expires')
    if (amzDate && amzExpires && /^\d+$/.test(amzExpires)) {
      const signedAt = parseCompactUtcTimestamp(amzDate)
      if (signedAt !== undefined && signedAt + Number(amzExpires) * 1000 <= cutoffMs) return true
    }
  }
  return false
}

export async function resolveOnlinePinOptions(root: string): Promise<{
  serviceManager?: InstallationBinding['serviceManager']
  nodeSource?: string
}> {
  let serviceManager: InstallationBinding['serviceManager']
  try {
    const binding = checkBinding(JSON.parse(await readFile(join(root, 'state/client-management.json'), 'utf8')))
    if (binding.root !== root) throw new Error('client update binding belongs to another root')
    serviceManager = binding.serviceManager
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const installedNode = join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'bin/node')
  let nodeSource: string | undefined
  try {
    const info = await lstat(installedNode)
    if (info.isFile() && sha256(await readFile(installedNode)) === sha256(await readFile(process.execPath))) {
      nodeSource = installedNode
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return {
    ...(serviceManager !== undefined ? { serviceManager } : {}),
    ...(nodeSource !== undefined ? { nodeSource } : {}),
  }
}

export class ClientUpdateIntent {
  private saved: IntentState = { schema: 2, reports: [] }
  private commands = Promise.resolve()
  private preparing?: { id: string; abort: AbortController; done: Promise<void> }
  private transaction?: InstallationTransaction
  private closed = false
  private releaseReceiver?: () => Promise<void>
  private retryAt = 0
  private error?: string
  private bootstrapFailure?: { targetId: string; error: string }
  private needsUrlRefresh = false
  private lastConfirmedComponentsDigest?: string
  private lastConfirmedProductDigest?: string
  private lastAcknowledgedReportKey?: string
  constructor(private readonly options: {
    root: string; nodeId: string; observe: ObserveService
    request(path: string, input: unknown): Promise<unknown>
    components(): Promise<ComponentState[]>
  }) {}
  private file() { return join(this.options.root, 'state/client-update.json') }
  private save() { return commitInstallationJson(this.file(), this.saved) }
  private serial<T>(work: () => Promise<T>) {
    const result = this.commands.then(work)
    this.commands = result.then(() => {}, () => {})
    return result
  }
  async restore() {
    await mkdir(join(this.options.root, 'installation'), { recursive: true, mode: 0o700 })
    this.releaseReceiver ??= await acquireFileLock(join(this.options.root, 'installation/update-receiver.lock'))
    let raw: string
    try { raw = await readFile(this.file(), 'utf8') }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    const saved = JSON.parse(raw) as IntentState
    if (saved.schema !== 2 || !Array.isArray(saved.reports) || saved.reports.length > 1024) throw new Error('invalid Daemon update intent journal; full repair is required')
    if (saved.current) checkedInstallationTarget(saved.current.target, this.options.nodeId)
    if (saved.next) checkedInstallationTarget(saved.next, this.options.nodeId)
    this.saved = saved
    await this.readTransaction()
  }
  private async readTransaction() {
    this.transaction = this.saved.current && await readInstallationTransaction(this.options.root, this.saved.current.target.id)
    return this.transaction
  }
  async refresh() { await this.serial(async () => this.readTransaction()) }
  private reportPhase(record: InstallationTransaction): ClientUpdateReport['phase'] {
    return record.phase === 'verifying' || record.phase === 'rolling-back' ? 'applying'
      : record.phase === 'repair-required' ? 'failed' : record.phase
  }
  private async collect() {
    const record = await this.readTransaction()
    const current = this.saved.current
    if (this.bootstrapFailure) {
      if (current?.target.id === this.bootstrapFailure.targetId && !record) { current.bootstrapFailure = this.bootstrapFailure.error; await this.save() }
      this.bootstrapFailure = undefined
    }
    if (!current || record && !installationTerminal(record.phase) || !record && !current.cancelled && !current.bootstrapFailure) return
    const report: ClientUpdateReport = { targetId: current.target.id, revision: current.target.revision, phase: record ? this.reportPhase(record) : current.cancelled ? 'cancelled' : 'failed',
      ...(record?.error || record?.recoveryError || current.cancelled || current.bootstrapFailure ? { error: [record?.error, record?.recoveryError, current.cancelled, current.bootstrapFailure].filter(Boolean).join('; ').slice(0, 4096) } : {}) }
    if (!this.saved.current?.resultDisposition && !this.saved.reports.some(r => r.targetId === report.targetId && r.revision === report.revision && r.phase === report.phase)) {
      this.saved.reports.push(report); await this.save()
    }
    if (this.saved.next) {
      this.saved.current = { target: this.saved.next }; delete this.saved.next
      await this.save(); await this.readTransaction()
    }
  }
  async prepareHeartbeat(): Promise<PreparedUpdateHeartbeat> {
    if (this.closed) return {}
    await this.serial(() => withInstallationIntent(this.options.root, () => this.collect()))
    const record = this.transaction, current = this.saved.current
    const report = this.saved.reports[0] ?? (record && !current?.resultDisposition ? { targetId: record.target.id, revision: record.target.revision, phase: this.reportPhase(record),
      ...(record.error ? { error: record.error.slice(0, 4096) } : {}) } : undefined)
    const held = this.saved.next ?? (current && !current.cancelled && !current.bootstrapFailure && !current.resultDisposition ? current.target : undefined)
    const phase = record ? this.reportPhase(record) : undefined
    const needsRefresh = Boolean(held && (this.needsUrlRefresh || (phase !== 'prepared' && phase !== 'applying' && !installationTerminal(record?.phase ?? 'preparing') && urlsNearExpiry(held))))
    const knownTarget: KnownClientUpdateTarget | undefined = held ? { id: held.id, revision: held.revision, ...(needsRefresh ? { refreshUrls: true as const } : {}) } : undefined
    return {
      ...(report ? { report } : {}),
      ...(this.saved.repair ? { repair: this.saved.repair } : {}),
      ...(knownTarget ? { knownTarget } : {}),
    }
  }
  async applyHeartbeatResult(report: ClientUpdateReport | undefined, result: UpdateHeartbeat): Promise<void> {
    const currentBefore = this.saved.current
    await this.serial(async () => {
      if (this.closed) return
      if (result.acknowledgedRepair) {
        if (result.acknowledgedRepair !== this.saved.repair?.id) throw new Error('repair acknowledgement does not match the device offer')
        delete this.saved.repair; await this.save()
      }
      if (result.rejectedReport && report) {
        if (result.rejectedReport.targetId !== report.targetId || result.rejectedReport.revision !== report.revision) throw new Error('report rejection belongs to another submitted result')
        this.saved.rejectedReports ??= []
        if (this.saved.rejectedReports.length >= 1024) throw new Error('too many retained rejected update reports')
        this.saved.rejectedReports.push({ report, error: result.rejectedReport.error })
        if (this.saved.current?.target.id === report.targetId && ['applied', 'failed', 'cancelled', 'rolled-back'].includes(report.phase)) this.saved.current.resultDisposition = 'rejected'
        if (this.saved.reports[0]?.targetId === report.targetId && this.saved.reports[0]?.phase === report.phase) this.saved.reports.shift()
        await this.save()
        this.options.observe.event('daemon.update.report.rejected', { targetId: report.targetId, reason: result.rejectedReport.error })
      }
      if (result.acknowledged && report) {
        if (result.acknowledged.targetId !== report.targetId || result.acknowledged.revision !== report.revision) throw new Error('update acknowledgement belongs to another sent report')
        this.lastAcknowledgedReportKey = `${report.targetId}:${report.revision}:${report.phase}`
        if (this.saved.current?.target.id === report.targetId && ['applied', 'failed', 'cancelled', 'rolled-back'].includes(report.phase)) this.saved.current.resultDisposition = 'accepted'
        if (this.saved.reports[0]?.targetId === report.targetId && this.saved.reports[0]?.phase === report.phase) { this.saved.reports.shift(); await this.save() }
      }
      if (result.revoked && this.saved.current?.target.id === result.revoked.targetId && this.saved.current.target.revision === result.revoked.revision) {
        await this.cancelCurrent(result.revoked.reason)
      }
      if (result.targetUnchanged) {
        const held = this.saved.next ?? this.saved.current?.target
        if (!held || held.id !== result.targetUnchanged.id || held.revision !== result.targetUnchanged.revision) {
          throw new Error('unchanged update target does not match the held device target')
        }
      }
      if (result.target) await this.accept(result.target)
      await this.readTransaction()
      if (this.saved.current && !this.saved.current.cancelled && !this.saved.current.bootstrapFailure && (!this.transaction || this.transaction.phase === 'preparing') && !this.preparing && this.retryAt <= Date.now()) this.prepare(this.saved.current.target)
    })
    if (currentBefore !== this.saved.current) await this.readTransaction()
  }
  needsFastHeartbeat(): boolean {
    if (this.saved.reports.length > 0 || Boolean(this.saved.repair) || this.needsUrlRefresh || Boolean(this.preparing)) return true
    const current = this.saved.current
    if (!current || current.cancelled || current.bootstrapFailure || current.resultDisposition) return false
    if (!this.transaction) return true
    if (['preparing', 'applying', 'verifying', 'rolling-back'].includes(this.transaction.phase)) return true
    if (this.transaction.phase === 'prepared') {
      const key = `${current.target.id}:${current.target.revision}:prepared`
      return this.lastAcknowledgedReportKey !== key
    }
    return false
  }
  async heartbeat() {
    if (this.closed) return
    const prepared = await this.prepareHeartbeat()
    const measured = await this.options.components()
    const digest = componentsDigest(measured)
    const productInstallation = await readProductInstallation(join(this.options.root, 'state'))
    const productDigest = productInstallation ? productInstallationDigest(productInstallation) : undefined
    const buildPayload = (includeFull: boolean) => ({
      nodeId: this.options.nodeId,
      ...(productDigest !== undefined ? { productInstallationDigest: productDigest } : {}),
      ...(includeFull && productInstallation !== undefined ? { productInstallation } : {}),
      productVersionProtocol: 1,
      componentsDigest: digest,
      ...(includeFull ? { components: measured } : {}),
      ...(prepared.report ? { report: prepared.report } : {}),
      ...(prepared.repair ? { repair: prepared.repair } : {}),
      ...(prepared.knownTarget ? { knownTarget: prepared.knownTarget } : {}),
    })
    const includeInitial = this.lastConfirmedComponentsDigest !== digest || this.lastConfirmedProductDigest !== productDigest
    let result = await this.options.request('/api/node/update-heartbeat', buildPayload(includeInitial)) as UpdateHeartbeat
    if (result.requireFullComponents) {
      if (includeInitial) throw new Error('server requested full components after full components were sent')
      this.lastConfirmedComponentsDigest = undefined
      this.lastConfirmedProductDigest = undefined
      result = await this.options.request('/api/node/update-heartbeat', buildPayload(true)) as UpdateHeartbeat
      if (result.requireFullComponents) throw new Error('server repeatedly requested full components')
    }
    this.lastConfirmedComponentsDigest = digest
    this.lastConfirmedProductDigest = productDigest
    await this.applyHeartbeatResult(prepared.report, result)
    return result
  }
  private async retireAfterTerminal(record: InstallationTransaction) {
    const release = await acquireFileLock(join(this.options.root, 'client-management.lock'))
    try {
      await withInstallationIntent(this.options.root, () => this.options.observe.run(
        'daemon.update.retention',
        { targetId: record.target.id, phase: record.phase },
        async operation => {
          const result = await retireInstallationPayloads(this.options.root, record, { retainCurrentExecutor: false })
          operation.result({ retired: result.retired.length, retainedDamaged: result.retainedDamaged.length })
        },
      ))
    } finally { await release() }
  }
  private async cancelCurrent(reason: string) {
    const cancelledRecord = await withInstallationIntent(this.options.root, () => this.cancelCurrentOwned(reason))
    if (cancelledRecord?.phase === 'cancelled') {
      await this.retireAfterTerminal(cancelledRecord)
    }
  }
  private async cancelCurrentOwned(reason: string) {
    const current = this.saved.current
    if (!current) return undefined
    const record = await this.readTransaction()
    if (record && !['preparing', 'prepared'].includes(record.phase)) return undefined
    await this.abortPreparation()
    current.cancelled = reason.slice(0, 4096); await this.save()
    if (record) {
      const pinned = await verifyPinnedInstaller(this.options.root, record.executor)
      await exec(pinned.node, [pinned.entry, 'cancel', this.options.root, current.target.id], { timeout: 15_000 })
    }
    return this.readTransaction()
  }
  private async accept(target: ClientUpdateTarget) {
    const superseded = await withInstallationIntent(this.options.root, () => this.acceptOwned(target))
    if (superseded?.phase === 'cancelled') {
      await this.retireAfterTerminal(superseded)
    }
  }
  private async acceptOwned(target: ClientUpdateTarget): Promise<InstallationTransaction | undefined> {
    checkedInstallationTarget(target, this.options.nodeId)
    this.needsUrlRefresh = false
    const newest = this.saved.next ?? this.saved.current?.target
    if (newest && target.revision < newest.revision) return undefined
    if (newest && target.revision === newest.revision) {
      if (!isDeepStrictEqual({ ...newest, artifactUrls: {} }, { ...target, artifactUrls: {} })) throw new Error('remote target revision changed immutable contents')
      if (!isDeepStrictEqual(newest.artifactUrls, target.artifactUrls)) {
        newest.artifactUrls = structuredClone(target.artifactUrls)
        await this.save()
      }
      return undefined
    }
    const record = await this.readTransaction()
    if (record && ['applying', 'verifying', 'rolling-back'].includes(record.phase)) {
      this.saved.next = structuredClone(target); await this.save(); return undefined
    }
    if (record && installationTerminal(record.phase)) await this.collect()
    await this.abortPreparation()
    let superseded: InstallationTransaction | undefined
    if (record && ['preparing', 'prepared'].includes(record.phase) && record.target.id !== target.id) {
      const pinned = await verifyPinnedInstaller(this.options.root, record.executor)
      await exec(pinned.node, [pinned.entry, 'cancel', this.options.root, record.target.id], { timeout: 15_000 })
      superseded = await readInstallationTransaction(this.options.root, record.target.id)
    }
    this.saved.current = { target: structuredClone(target) }; delete this.saved.next
    this.retryAt = 0
    await this.save(); await this.readTransaction()
    return superseded
  }
  private prepare(target: ClientUpdateTarget) {
    const abort = new AbortController()
    const done = this.options.observe.run('daemon.update.prepare', { targetId: target.id, revision: target.revision }, async () => {
      try {
        if (!target.executor) throw new Error('remote update has no frozen installer program')
        const pinOptions = await resolveOnlinePinOptions(this.options.root)
        const pinned = await pinInstaller(this.options.root, target.executor, target.artifactUrls[target.executor.sha256], abort.signal, pinOptions)
        abort.signal.throwIfAborted()
        await commitInstallationJson(join(installationDirectory(this.options.root, target.id), 'target.json'), target)
        await exec(pinned.node, [pinned.entry, 'prepare', this.options.root, target.id], { signal: abort.signal, timeout: 10 * 60_000, maxBuffer: 1024 * 1024 })
        this.error = undefined
        this.needsUrlRefresh = false
      } catch (error) {
        if (!abort.signal.aborted) {
          this.error = error instanceof Error ? error.message : String(error); this.retryAt = Date.now() + 1000
          const failedRecord = await readInstallationTransaction(this.options.root, target.id)
          if (error instanceof ClientDownloadInterruptedError || error instanceof ClientDownloadCapabilityError) {
            this.needsUrlRefresh = true
          } else if (!failedRecord) {
            this.bootstrapFailure = { targetId: target.id, error: this.error.slice(0, 4096) }
          } else {
            this.needsUrlRefresh = true
          }
          if (failedRecord?.phase === 'failed') {
            await this.retireAfterTerminal(failedRecord)
          }
          this.options.observe.event('daemon.update.prepare.failed', { targetId: target.id }, error)
        }
      }
    }).finally(() => { if (this.preparing?.abort === abort) this.preparing = undefined })
    void done.catch(error => { this.error = error instanceof Error ? error.message : String(error) })
    this.preparing = { id: target.id, abort, done }
  }
  private async abortPreparation() {
    this.preparing?.abort.abort()
    await this.preparing?.done
  }
  async authorizeInstallation(id: string) {
    const record = await this.readTransaction()
    if (this.saved.current?.target.id !== id || this.saved.current.cancelled || record?.phase !== 'prepared') throw new Error('the exact installation target is no longer prepared')
    const permit = await this.options.request('/api/node/update-authorize', { nodeId: this.options.nodeId, targetId: id, revision: record.target.revision }) as InstallationPermit
    await commitInstallationJson(join(installationDirectory(this.options.root, id), 'permit.json'), permit)
    return record
  }
  private async startInstallation(id: string) {
    const record = await this.authorizeInstallation(id)
    await launchInstaller(this.options.root, id, 'apply', record.executor)
  }
  async finishPreparation() {
    await this.preparing?.done
    if (this.error) throw new Error(this.error)
    await this.refresh()
  }
  async restart(id: string) {
    return this.serial(async () => {
      await this.startInstallation(id)
      return { accepted: true, targetId: id }
    })
  }
  async retry(expectedTargetId?: string): Promise<ClientUpdateRetryResponse> {
    if (this.closed) throw new Error('update receiver is closed')
    await this.serial(() => withInstallationIntent(this.options.root, () => this.collect()))
    const needsReportFlush = await this.serial(async () => {
      const current = this.saved.current
      if (!current) throw new Error('no client update is available to retry')
      const record = await this.readTransaction()
      const phase = record ? this.reportPhase(record) : (current.cancelled ? 'cancelled' : current.bootstrapFailure ? 'failed' : 'preparing')
      if (phase !== 'failed' && phase !== 'rolled-back') throw new Error('only a failed or rolled-back client update can be retried')
      if (expectedTargetId && current.target.id !== expectedTargetId) throw new Error('client update target has changed; refresh status before retrying')
      return this.saved.reports.length > 0 || !current.resultDisposition
    })
    if (needsReportFlush) await this.heartbeat()
    const targetId = await this.serial(async () => {
      await withInstallationIntent(this.options.root, () => this.collect())
      const current = this.saved.current
      if (!current) throw new Error('no client update is available to retry')
      const record = await this.readTransaction()
      const phase = record ? this.reportPhase(record) : (current.cancelled ? 'cancelled' : current.bootstrapFailure ? 'failed' : 'preparing')
      if (phase !== 'failed' && phase !== 'rolled-back') throw new Error('only a failed or rolled-back client update can be retried')
      if (expectedTargetId && current.target.id !== expectedTargetId) throw new Error('client update target has changed; refresh status before retrying')
      return expectedTargetId ?? current.target.id
    })
    return await this.options.request('/api/node/update-retry', { nodeId: this.options.nodeId, targetId }) as ClientUpdateRetryResponse
  }
  projection() {
    const current = this.saved.current
    if (!current) return undefined
    const phase = this.transaction && this.reportPhase(this.transaction) || (current.cancelled ? 'cancelled' : current.bootstrapFailure ? 'failed' : 'preparing')
    return { target: current.target, phase, ...(this.transaction?.error || current.bootstrapFailure || this.error || current.cancelled ? { error: this.transaction?.error ?? current.bootstrapFailure ?? this.error ?? current.cancelled } : {}) }
  }
  state(): PlatformUpdateState | undefined {
    const current = this.projection()
    if (!current) return
    const phase = current.phase === 'preparing' ? 'preparing' : current.phase === 'prepared' ? 'ready' : current.phase === 'applied' ? 'completed' : current.phase === 'applying' ? 'applying' : 'failed'
    const error = current.phase === 'rolled-back' ? `升级失败，已自动恢复上一版本。${current.error ?? ''}` : current.error
    const execution = ['applying', 'applied', 'rolled-back', 'failed'].includes(current.phase) ? {
      planId: current.target.id, status: phase === 'completed' ? 'completed' as const : phase === 'failed' ? 'failed' as const : 'applying' as const,
      items: current.target.releases.map(r => ({ componentId: r.componentId, version: r.version, sha256: r.sha256, hostApi: r.hostApi!, attemptId: current.target.id,
        dependencies: r.dependencies ?? [], phase: phase === 'completed' ? 'completed' as const : phase === 'failed' ? 'failed' as const : 'applying' as const, ...(error ? { error } : {}) })),
    } : undefined
    return { planId: current.target.id, ...(current.target.productRelease ? { productVersion: current.target.productRelease.version } : {}), requiresConfirmation: false, restartTarget: { id: current.target.id,
      phase: current.phase === 'preparing' ? 'downloading' : current.phase === 'applying' ? 'activating' : current.phase === 'rolled-back' || current.phase === 'cancelled' ? 'failed' : current.phase,
      ...(current.phase === 'failed' || current.phase === 'rolled-back' ? { retryable: true } : {}),
      ...(error ? { error } : {}) }, ...(execution ? { execution } : {}), items: current.target.releases.map(r => ({ componentId: r.componentId, version: r.version, phase, ...(error ? { error } : {}) })) }
  }
  async close() {
    this.closed = true
    try { await this.abortPreparation(); await this.commands }
    finally { const release = this.releaseReceiver; this.releaseReceiver = undefined; await release?.() }
  }
}
