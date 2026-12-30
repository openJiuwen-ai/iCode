// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installationConfigurationParser } from './configuration/native-parser.js'
import { constants } from 'node:fs'
import { assertOwnedPathPermissions, ensurePrivateDirectory, protectPrivatePath } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { acquireProcessLock } from '@icode-teams/plugin-sdk/host/async-control'
import type { SessionImportPlan, SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { SessionImportBaselineOpenResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-baseline'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { ChrysSessionExports } from './session-export.js'
import { checkedSessionImportCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import { checkedSessionImportProvenance, sessionImportProvenanceFile, sessionImportProvenanceMaxBytes, type SessionImportInheritedBaseline } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import type { ChrysInstallation } from './discovery.js'
import { chrysConfiguration } from './configuration/configuration.js'
import { stageImportSnapshot, ownedDirectory, mappedDirectory } from './import-snapshot.js'
import { verifyImportedNative } from './import-native-probe.js'
import { activeChrysSession, confirmedChrysTerminal, resumeChrysTerminal } from './session-terminal.js'
import { importDigest as sha, readImportRecord, saveImportRecord } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { readSessionImportProvenance } from './import-provenance.js'
import { MINIMUM_WORK_ICODE_VERSION, supportsVerifiedWorkVersion } from './version.js'
export interface NativeImportJob {
  key: string
  authority: SessionImportReceipt['authority']
  command: Exclude<import('@icode-teams/plugin-sdk/foundation/agent-runtime/session-import').SessionImportCommand, { action: 'session.import.capabilities' }>
}
interface Saved {
  digest: string
  binding: string
  proof: string
  preparedSha256: string
  plan: SessionImportPlan
  workingDirs: string[]
  inherited?: SessionImportInheritedBaseline
  receipt: SessionImportReceipt
}
export function sessionImportBaselineExportOwner(authority: SessionImportReceipt['authority'], owner: SessionOwner): string {
  if (!authority || Object.keys(authority).sort().join(',') !== 'deviceId,serviceBinding,subject' || Object.values(authority).some(value => typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0'))
    || owner.adapterId !== 'chrys' || owner.environment !== 'local' || !owner.instanceId || owner.instanceId.length > 4096 || owner.instanceId.includes('\0')) throw new Error('Invalid native baseline authority')
  return `session-import-baseline:${sha([authority, owner, 'session-management'])}`
}
const DEFAULT_SHORT_WAIT_MS = 1500

function boundedWait(work: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    work.then(finish, finish)
  })
}

export class ChrysSessionImports {
  private readonly running = new Map<string, { task: Promise<void>; controller: AbortController }>()
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly failures = new Map<string, unknown>()
  private readonly shortWaitMs: number
  private stopped = false
  constructor(private readonly dataDir: string, private readonly terminalDataDir: string, options: { shortWaitMs?: number } = {}) {
    this.shortWaitMs = options.shortWaitMs ?? DEFAULT_SHORT_WAIT_MS
  }
  private binding(i: ChrysInstallation) { return sha([i.entry, i.target, i.version, i.runtimeBindingDigest, i.paths.config, i.paths.sessionRoot, i.paths.python]) }
  private async configuration(i: ChrysInstallation, p: SessionImportPlan, signal?: AbortSignal) {
    if (!['darwin', 'linux', 'win32'].includes(process.platform) || !supportsVerifiedWorkVersion(i.version) || ['config', 'sessionRoot', 'python'].some(k => !i.paths[k]?.path || i.paths[k].confidence !== 'verified')) throw new Error('unsupported-capability: this iCode installation does not meet the minimum supported import baseline')
    const target = { entry: i.entry, target: i.target, configRoot: i.paths.config.path!, version: i.version!, ...(i.runtimeBindingDigest ? { runtimeBindingDigest: i.runtimeBindingDigest } : {}) }
    const [role, model] = await Promise.allSettled([
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'agent', key: p.configuration.role }, i.environment, signal, undefined, undefined, await installationConfigurationParser(i)),
      chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'model', key: p.configuration.model }, i.environment, signal, undefined, undefined, await installationConfigurationParser(i)),
    ])
    if (role.status !== 'fulfilled' || model.status !== 'fulfilled' || !('document' in role.value) || !role.value.document || !('document' in model.value) || !model.value.document) throw new Error('receiver-configuration-required: choose an available recipient role and model')
    return sha([role.value.document.revision, model.value.document.revision])
  }
  async capabilities(i: ChrysInstallation) {
    return { contractVersion: 1, supported: ['darwin', 'linux', 'win32'].includes(process.platform) && supportsVerifiedWorkVersion(i.version) && ['config', 'sessionRoot', 'python'].every(k => i.paths[k]?.path && i.paths[k].confidence === 'verified'), minimumVersion: MINIMUM_WORK_ICODE_VERSION, format: 'icode-session-json', schemaVersions: [1], maxBytes: 536870912, maxConcurrentJobs: 2, history: 'current-saved-branch', verification: 'icode-acp-session-load' }
  }
  async openBaseline(i: ChrysInstallation, authority: SessionImportReceipt['authority'], nativeSessionId: string, exports: ChrysSessionExports): Promise<SessionImportBaselineOpenResult> {
    if (this.stopped) throw new Error('Native import adapter is stopping')
    const owner: SessionOwner = { adapterId: 'chrys', instanceId: i.entry, environment: 'local' }, exportOwner = sessionImportBaselineExportOwner(authority, owner)
    const root = i.paths.sessionRoot
    if (!supportsVerifiedWorkVersion(i.version) || !root?.path || root.confidence !== 'verified' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(nativeSessionId)) throw new Error('Native baseline requires the exact supported local source')
    const canonicalRoot = await ownedDirectory(root.path)
    const sessions = join(canonicalRoot, 'sessions'), nativeDir = join(sessions, nativeSessionId.replaceAll('-', '').slice(0, 12))
    if (await ownedDirectory(sessions) !== sessions || await ownedDirectory(nativeDir, true) !== nativeDir) throw new Error('unsafe-path: directory ownership, links or permissions')
    const marker = await readImportRecord<Record<string, unknown>>(join(nativeDir, 'teams-import.json'))
    if (!marker || Object.keys(marker).sort().join(',') !== 'contractVersion,digest,key,origin,requestId,sessionId' || marker.contractVersion !== 1 || marker.sessionId !== nativeSessionId
      || typeof marker.key !== 'string' || !/^[a-f0-9]{64}$/.test(marker.key) || typeof marker.digest !== 'string' || !/^[a-f0-9]{64}$/.test(marker.digest) || typeof marker.requestId !== 'string' || !marker.requestId || marker.requestId.length > 128) throw new Error('Native baseline has no valid import ownership record')
    const directory = join(await realpath(this.dataDir), 'native-imports')
    if (await ownedDirectory(directory, true) !== directory) throw new Error('unsafe-path: directory ownership, links or permissions')
    const saved = await readImportRecord<Saved>(join(directory, marker.key + '.json'))
    if (!saved || saved.binding !== this.binding(i) || saved.digest !== marker.digest || saved.receipt.requestId !== marker.requestId || saved.receipt.native.sessionId !== nativeSessionId
      || sha(saved.receipt.authority) !== sha(authority) || sha(saved.receipt.owner) !== sha(owner) || !['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)
      || !['icode-0.29.2-acp-session-load', 'icode-acp-session-load'].includes(saved.receipt.loadedEvidence?.kind ?? '') || typeof saved.proof !== 'string' || !/^[a-f0-9]{64}$/.test(saved.proof) || typeof saved.preparedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(saved.preparedSha256)) throw new Error('Native baseline job, recipient or loaded evidence differs')
    const evidence = saved.receipt.loadedEvidence
    if (!evidence || Object.keys(evidence).filter(key => !['nativeVersion', 'sourceHistorySha256', 'restoredUnfinishedTurn'].includes(key)).sort().join(',') !== 'baseline,compressedBlocks,compressedMessages,cwd,historySha256,kind,liveMessages,model,nativePeakRssBytes,role,verifiedAt'
      || evidence.sourceHistorySha256 !== undefined && !/^[a-f0-9]{64}$/.test(evidence.sourceHistorySha256)
      || evidence.restoredUnfinishedTurn !== undefined && typeof evidence.restoredUnfinishedTurn !== 'boolean'
      || evidence.baseline !== 'receiver-captured' || evidence.cwd !== saved.receipt.native.cwd || evidence.role !== saved.receipt.configuration.role || evidence.model !== saved.receipt.configuration.model
      || typeof evidence.historySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.historySha256) || typeof evidence.verifiedAt !== 'string' || !Number.isFinite(Date.parse(evidence.verifiedAt))
      || [evidence.liveMessages, evidence.compressedBlocks, evidence.compressedMessages, evidence.nativePeakRssBytes].some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('Native baseline loaded evidence is damaged')
    const prepare = { action: 'session.import.prepare', requestId: saved.receipt.requestId, expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding }, owner, plan: saved.plan }
    checkedSessionImportCommand(prepare)
    if (sha(prepare) !== saved.digest || sha(saved.receipt.snapshot) !== sha(saved.plan.snapshot.metadata) || sha(saved.receipt.source) !== sha(saved.plan.source)
      || sha(saved.receipt.mapping) !== sha(saved.plan.mapping) || sha(saved.receipt.configuration) !== sha(saved.plan.configuration)) throw new Error('Native baseline original import input changed')
    const provenance = await readSessionImportProvenance(nativeDir, nativeSessionId)
    if (!provenance || sha(provenance) !== sha(importProvenance(saved))
      || sha(marker.origin) !== sha({ source: saved.receipt.source, snapshot: saved.receipt.snapshot, recipient: provenance.recipient })) throw new Error('Native baseline provenance changed')
    const file = await open(join(directory, marker.key + '.snapshot'), constants.O_RDONLY | constants.O_NOFOLLOW)
    let admitted = false
    try {
      const info = await file.stat()
      if (this.stopped) throw new Error('Native import adapter is stopping')
      const result = await exports.admitPrepared(exportOwner, file, { format: 'icode-session-json', schemaVersion: 1, sessionId: nativeSessionId, checkpoint: nativeSessionId, sha256: saved.preparedSha256, bytes: info.size, turnCounter: provenance.inherited.turnCounter, completeness: 'saved-native-state', history: 'current-saved-branch' }, join(directory, marker.key + '.snapshot'))
      admitted = true
      return { contractVersion: 1, kind: 'session-import-baseline', handle: result.handle, owner, nativeSessionId, recipient: { ...provenance.recipient }, provenance, provenanceSha256: sha(provenance), expected: { sha256: saved.preparedSha256, bytes: info.size }, maxChunkBytes: result.maxChunkBytes }
    } finally { if (!admitted) await file.close() }
  }
  async call(i: ChrysInstallation, job: NativeImportJob): Promise<SessionImportReceipt | undefined> {
    if (this.stopped) throw new Error('Native import adapter is stopping')
    if (!job || !/^[a-f0-9]{64}$/.test(job.key) || !job.authority || Object.keys(job.authority).sort().join(',') !== 'deviceId,serviceBinding,subject' || Object.values(job.authority).some(x => typeof x !== 'string' || !x || x.length > 4096)) throw new Error('Invalid native import job')
    const command = checkedSessionImportCommand(job.command)
    if (command.action === 'session.import.prepare') {
      if (command.owner.adapterId !== 'chrys') {
        throw new Error('unsupported-capability: iCode adapter only imports chrys sessions')
      }
      if (command.plan.snapshot.metadata.format !== 'icode-session-json' || command.plan.snapshot.metadata.schemaVersion !== 1) {
        throw new Error('unsupported-format: iCode adapter only imports icode-session-json schemaVersion 1 snapshots')
      }
    }
    if (command.action === 'session.import.capabilities' || command.expectedAuthority.subject !== job.authority.subject || command.expectedAuthority.serviceBinding !== job.authority.serviceBinding) throw new Error('Native import authority changed')
    if (this.failures.has(job.key)) throw new Error('Native import receipt persistence failed; reconcile this request before continuing')
    await ensurePrivateDirectory(join(this.dataDir, 'native-imports'))
    const directory = join(await realpath(this.dataDir), 'native-imports')
    if (await ownedDirectory(directory, true) !== directory) throw new Error('unsafe-path: directory ownership, links or permissions')
    if (this.stopped) throw new Error('Native import adapter is stopping')
    const path = join(directory, job.key + '.json'), staged = join(directory, job.key + '.snapshot')
    const read = async () => {
      const saved = await readImportRecord<Saved>(path)
      if (saved && (saved.binding !== this.binding(i) || saved.receipt.requestId !== command.requestId || JSON.stringify(saved.receipt.authority) !== JSON.stringify(job.authority))) throw new Error('Native import receipt owner or installation changed')
      return saved
    }
    if (command.action === 'session.import.get') return (await read())?.receipt
    if (this.running.has(job.key)) {
      const saved = await read()
      if (command.action === 'session.import.prepare' && saved?.digest !== sha(command)) throw new Error('idempotency-conflict: import request input changed')
      return saved?.receipt
    }
    if (!this.pending.has(job.key) && new Set([...this.pending.keys(), ...this.running.keys()]).size >= 2) throw new Error('capacity-exceeded: native import job limit')
    const previous = this.pending.get(job.key)
    const task = (async () => {
      if (previous) await Promise.allSettled([previous])
      if (this.stopped) throw new Error('Native import adapter is stopping')
      if (this.failures.has(job.key)) throw new Error('Native import receipt persistence failed; reconcile this request before continuing')
      const release = await acquireProcessLock(path + '.lock')
      let background = false
      try {
        const saved = await read()
        if (this.stopped) throw new Error('Native import adapter is stopping')
        if (this.failures.has(job.key)) throw new Error('Native import receipt persistence failed; reconcile this request before continuing')
        if (command.action === 'session.import.prepare') {
          const digest = sha(command)
          if (saved) {
            if (saved.digest !== digest) throw new Error('idempotency-conflict: import request input changed')
            if (saved.preparedSha256) return saved.receipt
          }
          if (command.owner.instanceId !== i.entry) throw new Error('Native import selected installation changed')
          const sessionId = saved?.receipt.native.sessionId ?? randomUUID(), cwd = await mappedDirectory(command.plan.source.cwd, command.plan.mapping)
          const receipt: SessionImportReceipt = { contractVersion: 1, requestId: command.requestId, authority: job.authority, owner: command.owner, source: command.plan.source, snapshot: command.plan.snapshot.metadata, mapping: command.plan.mapping, configuration: command.plan.configuration, native: { sessionId, cwd }, stage: 'preparing', updatedAt: new Date().toISOString() }
          const record: Saved = { digest, binding: this.binding(i), proof: '', preparedSha256: '', plan: command.plan, workingDirs: [], receipt }
          await saveImportRecord(path, record)
          const controller = new AbortController(), temp = staged + '.' + randomUUID()
          const preparing = (async () => {
            try {
              record.proof = await this.configuration(i, command.plan, controller.signal)
              if (controller.signal.aborted) throw new Error('Native import preparation stopped')
              const prepared = await stageImportSnapshot(command.plan, sessionId, temp, controller.signal)
              record.preparedSha256 = await hashImportFile(temp)
              if (controller.signal.aborted) throw new Error('Native import preparation stopped')
              await rename(temp, staged)
              record.workingDirs = prepared.workingDirs
              record.inherited = prepared.inherited
              if (prepared.cwd !== cwd) throw new Error('Native import workspace changed')
              record.receipt.stage = 'prepared'
            } catch {
              controller.abort(); record.preparedSha256 = ''; record.workingDirs = []
              record.receipt.stage = 'failed'; record.receipt.diagnostic = '快照完整性、目录映射或接收机角色／模型校验失败；请核对本次准备请求。'
            } finally {
              record.receipt.updatedAt = new Date().toISOString()
              try { await rm(temp, { force: true }); await saveImportRecord(path, record) } finally { try { release() } finally { this.running.delete(job.key) } }
            }
          })()
          const tracked = preparing.catch(error => { this.failures.set(job.key, error) })
          this.running.set(job.key, { task: tracked, controller }); background = true
          await boundedWait(tracked, this.shortWaitMs)
          if (this.failures.has(job.key)) throw new Error('Native import receipt persistence failed; reconcile this request before continuing')
          return record.receipt
        }
        if (!saved) throw new Error('Import request does not exist; prepare the exact snapshot first')
        if (!saved.preparedSha256 || !saved.proof || !Array.isArray(saved.workingDirs)) throw new Error('Import preparation has not completed; inspect this exact request')
        if (['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) {
          const nativeDir = join(i.paths.sessionRoot.path!, 'sessions', saved.receipt.native.sessionId.replaceAll('-', '').slice(0, 12))
          const provenance = await readSessionImportProvenance(nativeDir, saved.receipt.native.sessionId)
          if (!provenance || sha(provenance) !== sha(importProvenance(saved))) throw new Error('Imported native provenance changed')
        }
        if (command.action === 'session.import.load' && ['loaded', 'opened', 'open-unknown'].includes(saved.receipt.stage)) return saved.receipt
        if (command.action === 'session.import.open') {
          if (saved.receipt.stage === 'opened') return saved.receipt
          if (saved.receipt.stage === 'open-unknown') {
            if (await confirmedChrysTerminal(this.terminalDataDir, i, saved.receipt.native.sessionId)) { saved.receipt.stage = 'opened'; saved.receipt.updatedAt = new Date().toISOString(); await saveImportRecord(path, saved) }
            return saved.receipt
          }
          if (saved.receipt.stage !== 'loaded' || !saved.receipt.loadedEvidence) throw new Error('Native import has not verified loaded history')
          saved.receipt.stage = 'open-unknown'; saved.receipt.updatedAt = new Date().toISOString(); await saveImportRecord(path, saved)
          const record = saved, controller = new AbortController()
          const opening = (async () => {
            let requested = false
            try {
              if (await this.configuration(i, record.plan, controller.signal) !== record.proof) throw new Error('Recipient configuration changed')
              for (const directory of new Set([record.receipt.native.cwd, ...record.workingDirs])) await ownedDirectory(directory)
              controller.signal.throwIfAborted()
              requested = true
              const result = await resumeChrysTerminal(this.terminalDataDir, i, record.receipt.native, undefined, record.receipt.configuration, { validate: async () => {
                const file = join(i.paths.sessionRoot.path!, 'sessions', record.receipt.native.sessionId.replaceAll('-', '').slice(0, 12), 'session.json')
                await verifyImportedNative(i, record.receipt, file, record.workingDirs, controller.signal)
              } })
              record.receipt.stage = 'opened'; record.receipt.terminal = { status: result.status, ...('focus' in result ? { focus: result.focus } : {}) }; record.receipt.diagnostic = undefined
            } catch {
              controller.abort()
              record.receipt.stage = requested ? 'open-unknown' : 'loaded'
              record.receipt.diagnostic = requested ? '终端启动结果需要核对；请查询原请求，不要重复打开。' : '接收机目录或配置发生变化，尚未请求打开终端。'
            } finally {
              record.receipt.updatedAt = new Date().toISOString()
              try { await saveImportRecord(path, record) } finally { try { release() } finally { this.running.delete(job.key) } }
            }
          })()
          this.running.set(job.key, { task: opening.catch(error => { this.failures.set(job.key, error) }), controller }); background = true
          return record.receipt
        }
        saved.receipt.stage = 'load-unknown'; saved.receipt.diagnostic = undefined; saved.receipt.updatedAt = new Date().toISOString(); await saveImportRecord(path, saved)
        const record = saved, controller = new AbortController()
        const loading = (async () => {
          try {
            if (await this.configuration(i, record.plan, controller.signal) !== record.proof) throw new Error('Receiver import configuration changed')
            for (const directory of new Set([record.receipt.native.cwd, ...record.workingDirs])) await ownedDirectory(directory)
            const canonicalRoot = await ownedDirectory(i.paths.sessionRoot.path!), sessions = join(canonicalRoot, 'sessions')
            await mkdir(sessions, { recursive: true, mode: 0o700 })
            if (await ownedDirectory(sessions) !== sessions) throw new Error('unsafe-path: directory ownership, links or permissions')
            const nativeDir = join(sessions, record.receipt.native.sessionId.replaceAll('-', '').slice(0, 12)), marker = join(nativeDir, 'teams-import.json')
            if (await hashImportFile(staged) !== record.preparedSha256) throw new Error('Prepared native snapshot changed')
            try {
              await mkdir(nativeDir, { mode: 0o700 })
              await protectPrivatePath(nativeDir)
              await saveImportRecord(marker, { contractVersion: 1, key: job.key, digest: record.digest, sessionId: record.receipt.native.sessionId, requestId: record.receipt.requestId,
                origin: { source: record.receipt.source, snapshot: record.receipt.snapshot, recipient: { subject: record.receipt.authority.subject, deviceId: record.receipt.authority.deviceId, serviceBindingId: 'sha256:' + createHash('sha256').update(record.receipt.authority.serviceBinding).digest('hex') } } })
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
            if (await ownedDirectory(nativeDir, true) !== nativeDir) throw new Error('unsafe-path: directory ownership, links or permissions')
            const existing = await readImportRecord<{ key: string; digest: string; sessionId: string }>(marker)
            if (!existing || existing.key !== job.key || existing.digest !== record.digest || existing.sessionId !== record.receipt.native.sessionId) throw new Error('Native import collision: existing session is not owned by this request')
            const nativeFile = join(nativeDir, 'session.json')
            const provenance = importProvenance(record)
            const rawProvenance = await readImportRecord(join(nativeDir, sessionImportProvenanceFile), sessionImportProvenanceMaxBytes)
            const previousProvenance = rawProvenance === undefined ? undefined : checkedSessionImportProvenance(rawProvenance, record.receipt.native.sessionId)
            if (previousProvenance) {
              if (sha(previousProvenance) !== sha(provenance)) throw new Error('Imported native provenance changed')
            } else {
              try { await lstat(nativeFile); throw new Error('Imported native provenance is missing') }
              catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
              await saveImportRecord(join(nativeDir, sessionImportProvenanceFile), provenance)
            }
            try { const info = await lstat(nativeFile); if (!info.isFile() || info.isSymbolicLink()) throw new Error('Unsafe imported session file'); await assertOwnedPathPermissions(nativeFile, true) }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
              const temp = join(nativeDir, '.import-' + randomUUID())
              try { await copyFile(staged, temp, constants.COPYFILE_EXCL); const f = await open(temp, 'r+'); try { await f.sync() } finally { await f.close() }; await protectPrivatePath(temp); await rename(temp, nativeFile) }
              finally { await rm(temp, { force: true }) }
            }
            if (await activeChrysSession(i, record.receipt.native.sessionId)) throw new Error('Imported native copy is in use; inspect the original request without creating another copy')
            record.receipt.loadedEvidence = await verifyImportedNative(i, record.receipt, staged, record.workingDirs, controller.signal)
            record.receipt.stage = 'loaded'
          } catch {
            record.receipt.stage = controller.signal.aborted ? 'load-unknown' : 'failed'
            record.receipt.diagnostic = '完整历史、接收机目录或配置尚未通过原生加载核验；请核对本次导入，不要重复创建副本。'
            controller.abort()
          } finally {
            record.receipt.updatedAt = new Date().toISOString()
            try { await saveImportRecord(path, record) } finally { try { release() } finally { this.running.delete(job.key) } }
          }
        })()
        const tracked = loading.catch(error => { this.failures.set(job.key, error) })
        this.running.set(job.key, { task: tracked, controller }); background = true
        await boundedWait(tracked, this.shortWaitMs)
        if (this.failures.has(job.key)) throw new Error('Native import receipt persistence failed; reconcile this request before continuing')
        return record.receipt
      } finally { if (!background) release() }
    })()
    this.pending.set(job.key, task)
    try { return structuredClone(await task) } finally { if (this.pending.get(job.key) === task) this.pending.delete(job.key) }
  }
  async dispose() {
    this.stopped = true
    for (const job of this.running.values()) job.controller.abort()
    const results = await Promise.allSettled([...this.running.values()].map(j => j.task))
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failures.length || this.failures.size) throw new AggregateError([...failures.map(r => r.reason), ...this.failures.values()], 'Native import cleanup or receipt persistence failed')
  }
}
function importProvenance(record: Saved) {
  const { snapshotId, streamId, contributorId, deviceId } = record.receipt.source
  return checkedSessionImportProvenance({
    contractVersion: 1, kind: 'icode-session-import', nativeSessionId: record.receipt.native.sessionId,
    source: { snapshotId, streamId, contributorId, deviceId }, snapshot: record.receipt.snapshot,
    recipient: { subject: record.receipt.authority.subject, deviceId: record.receipt.authority.deviceId, serviceBindingId: 'sha256:' + createHash('sha256').update(record.receipt.authority.serviceBinding).digest('hex') },
    inherited: record.inherited,
  }, record.receipt.native.sessionId)
}
async function hashImportFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size > 536870912) throw new Error('Invalid prepared native snapshot')
    await assertOwnedPathPermissions(path, true)
    const buffer = Buffer.alloc(262144), hash = createHash('sha256')
    let offset = 0
    for (;;) { const { bytesRead } = await file.read(buffer, 0, buffer.length, offset); if (!bytesRead) break; offset += bytesRead; hash.update(buffer.subarray(0, bytesRead)) }
    const after = await file.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('Prepared native snapshot changed')
    return hash.digest('hex')
  } finally { await file.close() }
}
