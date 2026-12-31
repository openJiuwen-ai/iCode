// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { uploadWithTicket, type UploadFetch } from '../upload-ticket.js'
import { open, realpath, rm } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { localSourceFile, stagedFileExport } from './file-export.js'
import { locateSessionFile, extractSessionIndex, type SourceCaptureInput } from '@icode-teams/internal-data-tools/icode-session'
import { projectIcodeReportSnapshot, readIcodeProjection, type SourceCaptureResult } from '../session.js'
import type { SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { CallClientPlugin, ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { checkedClientRequestIdentity } from '@icode-teams/plugin-sdk/host'
import { SESSION_BLOCK_BYTES, type SessionSnapshotLocator, isValidSessionSnapshotFormat, type SessionStorageContext, type SessionStorageScope, type SharedSnapshotRef, type SessionSourceIdentity, type SessionExportDescriptor } from '@icode-teams/internal-session-ui/session-sharing'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import { SharedSessionQueue, inspectQueuePendingWork, parsePersistedQueueState, sessionInstanceId, type CaptureInspector, type CaptureJob, type DrainOptions, type LocalSessionSourceIdentity, type StagedExporter } from './queue.js'

const record = (value: unknown): Record<string, unknown> => { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid session response'); return value as Record<string, unknown> }
export const SESSION_SOURCE_ADAPTER = 'agent-adapter-chrys'
export const sourceAdapterFor = (owner: SessionOwner): string => `agent-adapter-${owner.adapterId}`
const text = (value: unknown, name: string) => { if (typeof value !== 'string' || !value || value.length > 256) throw new Error(`invalid ${name}`); return value }
const opaqueId = (value: unknown, name: string) => { const id = text(value, name); if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) throw new Error(`invalid opaque ${name}`); return id }
export interface SessionCaptureInput extends SessionStorageContext { action: 'shared-session.capture'; nativeOwner: SessionOwner; expectedIdentity?: ClientRequestIdentity; expectedInstanceId?: string; operationId?: string; sessionId: string; workspaceId: string; selection: 'entire-session'; streamId?: string; refresh?: boolean; expectedCheckpoint?: string; continuedFrom?: SharedSnapshotRef }
function checkedNativeOwner(value: unknown): SessionOwner {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('source-owner-unavailable: exact local Agent owner required')
  const owner = record(value)
  if (typeof owner.adapterId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(owner.adapterId) || owner.environment !== 'local' || typeof owner.instanceId !== 'string' || !owner.instanceId || owner.instanceId.length > 8192 || owner.instanceId.includes('\0') || Object.keys(owner).some(key => !['adapterId', 'instanceId', 'environment'].includes(key))) throw new Error('source-owner-unavailable: exact local Agent owner required')
  return { adapterId: owner.adapterId, instanceId: owner.instanceId, environment: owner.environment }
}

export function inspectSnapshotViaAgentManagement(
  call: CallClientPlugin,
  options?: { filePath?: string; tempDir?: string; preInspected?: { filePath: string; stamp: string; inspected: Record<string, unknown> } },
): CaptureInspector {
  return async ({ chunks, readObject, sha256, sizeBytes, localFile, result, request }) => {
    let inspectPath = localFile?.path ?? options?.filePath
    let tempFile: string | undefined
    if (!inspectPath) {
      if (!options?.tempDir) throw new Error('unsupported-format: snapshot inspect requires a local file path')
      tempFile = join(options.tempDir, `inspect-${randomUUID()}.tmp`)
      const handle = await open(tempFile, 'wx', 0o600)
      try {
        for (const chunk of chunks) await handle.writeFile(await readObject(chunk))
        await handle.sync()
      } catch (error) {
        await handle.close()
        await rm(tempFile, { force: true })
        throw error
      }
      await handle.close()
      inspectPath = tempFile
    }
    try {
      const reused = options?.preInspected && localFile && localFile.path === options.preInspected.filePath && localFile.stamp === options.preInspected.stamp
        ? options.preInspected.inspected
        : undefined
      const inspected = record(reused ?? await call('agent-management', {
        action: 'session.snapshot.inspect',
        owner: request.identity.nativeOwner,
        filePath: inspectPath,
      })) as { format: string; schemaVersion: number; sessionId: string; checkpoint: string; cwd: string; title?: string; turnCounter?: number; compatible: boolean; reason?: string }
      if (!isValidSessionSnapshotFormat(inspected.format) || typeof inspected.compatible !== 'boolean') {
        throw new Error('unsupported-format: invalid snapshot inspect response')
      }
      if (!inspected.compatible) {
        if (!request.reporting) throw new Error(`unsupported-format: ${inspected.reason ?? 'native snapshot is incompatible'}`)
        if (inspected.cwd) result.descriptor.source = { cwd: inspected.cwd, deviceId: request.identity.instanceId }
        if (result.local) {
          result.sha256 = sha256
          result.descriptor.content = { sha256, sizeBytes }
          result.descriptor.checkpoint = `sha256:${sha256}`
          result.descriptor.branchId = result.descriptor.checkpoint
          result.descriptor.format = 'session-json/report-v1'
          if (request.expectedCheckpoint !== undefined && request.expectedCheckpoint !== result.descriptor.checkpoint) {
            throw new Error('source-checkpoint-unavailable: requested native checkpoint differs')
          }
        }
        return {
          ...(inspected.title ? { title: inspected.title } : {}),
          ...(inspected.sessionId ? { nativeSessionId: inspected.sessionId } : {}),
        }
      }
      if (!inspected.cwd) throw new Error('unsupported-format: native source directory is missing')
      if (!Number.isSafeInteger(inspected.schemaVersion) || inspected.schemaVersion < 1 || !inspected.sessionId || !inspected.checkpoint) {
        throw new Error('unsupported-format: native snapshot metadata is incomplete')
      }
      result.descriptor.source = { cwd: inspected.cwd, deviceId: request.identity.instanceId }
      if (result.local) {
        result.sha256 = sha256
        result.descriptor.content = { sha256, sizeBytes }
        result.descriptor.checkpoint = inspected.checkpoint
        result.descriptor.branchId = inspected.checkpoint
        result.descriptor.format = `${inspected.format}/v${inspected.schemaVersion}`
        if (request.expectedCheckpoint !== undefined && request.expectedCheckpoint !== inspected.checkpoint) {
          throw new Error('source-checkpoint-unavailable: requested native checkpoint differs')
        }
        result.descriptor.native = {
          format: inspected.format,
          schemaVersion: inspected.schemaVersion,
          sessionId: inspected.sessionId,
          checkpoint: inspected.checkpoint,
          sha256,
          bytes: sizeBytes,
          turnCounter: inspected.turnCounter ?? 0,
          completeness: 'saved-native-state',
          history: 'current-saved-branch',
        }
      } else if (result.descriptor.native) {
        if (inspected.sessionId.toLowerCase() !== result.descriptor.native.sessionId.toLowerCase()) {
          throw new Error('unsupported-format: snapshot sessionId mismatch')
        }
      }
      return {
        ...(inspected.title ? { title: inspected.title } : {}),
        nativeSessionId: inspected.sessionId,
      }
    } finally {
      if (tempFile) await rm(tempFile, { force: true })
    }
  }
}

export function stagedAdapterExport(call: CallClientPlugin, sessionId: string, owner: SessionOwner, expectedCheckpoint?: string, authorize?: () => boolean): StagedExporter {
  const expectedOwner = checkedNativeOwner(owner)
  let claimedFormat = ''
  return {
    async open() {
      if (authorize?.() === false) throw new Error('collection-consent-revoked')
      const capabilities = record(await call('agent-management', { action: 'session.export.capabilities', owner: expectedOwner }))
      if (!isValidSessionSnapshotFormat(capabilities.format) || !Array.isArray(capabilities.modes) || !capabilities.modes.includes('full-stream')) throw new Error('unsupported-capability: full-stream export required')
      if (authorize?.() === false) throw new Error('collection-consent-revoked')
      claimedFormat = capabilities.format
      const result = record(await call('agent-management', { action: 'session.export.open', sessionId, mode: 'full-stream', expectedOwner, ...(expectedCheckpoint ? { expectedCheckpoint } : {}) }))
      return { handle: text(result.handle, 'handle') }
    },
    async read(handle, offset) {
      if (authorize?.() === false) throw new Error('collection-consent-revoked')
      const page = record(await call('agent-management', { action: 'session.export.read', handle, offset, owner: expectedOwner }))
      if (authorize?.() === false) throw new Error('collection-consent-revoked')
      if (page.offset !== offset || typeof page.data !== 'string' || page.data.length > 349528 || typeof page.done !== 'boolean') throw new Error('invalid export page')
      const bytes = Buffer.from(page.data, 'base64')
      if (bytes.length > 262144 || bytes.toString('base64') !== page.data || page.nextOffset !== offset + bytes.length) throw new Error('invalid export cursor')
      if (!page.done) return { bytes, done: false }
      const m = record(page.metadata); const checkpoint = text(m.checkpoint, 'checkpoint')
      const formatMatches = claimedFormat ? m.format === claimedFormat : isValidSessionSnapshotFormat(m.format)
      if (!formatMatches || !Number.isSafeInteger(m.schemaVersion) || Number(m.schemaVersion) < 1 || m.sessionId !== sessionId || m.bytes !== offset + bytes.length || m.completeness !== 'saved-native-state' || m.history !== 'current-saved-branch' || typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256) || expectedCheckpoint && expectedCheckpoint !== checkpoint) throw new Error('unsupported-format: export completion differs')
      const descriptorFormat = `${String(m.format)}/v${Number(m.schemaVersion)}`
      return { bytes, done: true, result: { descriptor: { mode: 'full-stream', format: descriptorFormat, checkpoint, branchId: checkpoint, selection: 'entire-session', complete: true, native: m as unknown as NonNullable<SessionExportDescriptor['native']> }, sha256: m.sha256, sizeBytes: Number(m.bytes) } }
    },
    async close(handle) { await call('agent-management', { action: 'session.export.close', handle, owner: expectedOwner }) },
  }
}
export function observeSharedSessionClient<T>(observe: { run<R>(name: string, attributes: Record<string, string>, body: () => Promise<R>): Promise<R> }, version: string, action: string, body: () => Promise<T>): Promise<T> {
  if (!['shared-session.capture', 'shared-session.capture.operation', 'shared-session.capture.abandon', 'shared-session.capture.abort', 'shared-session.queue.status', 'shared-session.drain'].includes(action)) throw new Error('invalid shared-session client action')
  return observe.run(`data.client.${action}`, { componentId: 'data-platform', version, 'business.scope': 'data-platform' }, body)
}
export class SharedSessionClient {
  private running: Promise<unknown> = Promise.resolve()
  private stopping = false
  private readonly pendingCache = new Map<string, { mtimeMs: number; size: number; consent: boolean | undefined; pending: boolean; nextAttemptAt?: number; reports: [string, string][] }>()
  constructor(private readonly dataDir: string, private readonly reportConsent?: () => boolean, private readonly upload: UploadFetch = fetch, private readonly hasSessionManagement: () => boolean = () => true,
    private readonly scheduleProjectText?: (identity: ClientRequestIdentity, sessionId: string, path: string, projectId: string) => Promise<void>,
  ) {}
  async dispose() {
    this.stopping = true
    await Promise.allSettled([this.running])
  }
  private async partition(call: CallClientPlugin, expected?: unknown) {
    const identity = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
    if (expected !== undefined) {
      const pinned = checkedClientRequestIdentity(expected)
      if (pinned.subject !== identity.subject || pinned.serviceBindingId !== identity.serviceBindingId) throw new Error('account-request-identity-changed')
    }
    const instanceId = await sessionInstanceId(this.dataDir)
    return { identity, queue: new SharedSessionQueue(this.dataDir, { subject: identity.subject, serviceBindingId: identity.serviceBindingId, instanceId }), instanceId }
  }
  private async invoke(call: CallClientPlugin, identity: ClientRequestIdentity, request: unknown, componentId = 'data-platform-server'): Promise<Record<string, unknown>> {
    return record(await call('account-access', { action: 'invoke-bound', expectedIdentity: identity, componentId, input: request, timeoutMs: 10000 }))
  }
  private sync(call: CallClientPlugin, identity: ClientRequestIdentity, _context: SessionStorageContext, request: unknown) {
    return this.invoke(call, identity, request)
  }
  private scope(raw: unknown): SessionStorageScope {
    const scope = record(raw)
    if (scope.kind === 'personal-session') {
      if (Object.keys(scope).sort().join(',') !== 'kind,sessionSpaceId') throw new Error('Invalid personal session scope')
      return { kind: 'personal-session', sessionSpaceId: opaqueId(scope.sessionSpaceId, 'sessionSpaceId') }
    }
    if (scope.kind === 'project-session') {
      if (Object.keys(scope).sort().join(',') !== 'kind,projectId') throw new Error('Invalid project session scope')
      return { kind: 'project-session', projectId: opaqueId(scope.projectId, 'projectId') }
    }
    throw new Error('Session scope is required')
  }
  clearPendingCache(): void {
    this.pendingCache.clear()
  }
  async hasAnyPendingWork(): Promise<boolean> {
    for await (const entry of this.pendingStates()) {
      if (entry.pending) return true
    }
    return false
  }
  async pendingReports(): Promise<Map<string, Set<string>>> {
    const reports = new Map<string, Set<string>>()
    if (this.stopping) throw new Error('Session capture is stopping')
    for await (const entry of this.pendingStates()) {
      for (const [sessionId, key] of entry.reports) {
        const sources = reports.get(sessionId) ?? new Set<string>()
        sources.add(key)
        reports.set(sessionId, sources)
      }
    }
    return reports
  }
  private async *pendingStates() {
    if (this.stopping) return
    const root = join(this.dataDir, 'shared-session')
    let entries: string[]
    try { entries = await readdir(root) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.pendingCache.clear(); return } throw error }
    const consent = this.reportConsent?.()
    const now = Date.now()
    const seen = new Set<string>()
    for (const name of entries) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue
      seen.add(name)
      const statePath = join(root, name, 'state.json')
      let info: { mtimeMs: number; size: number }
      try {
        const stats = await stat(statePath)
        info = { mtimeMs: stats.mtimeMs, size: stats.size }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.pendingCache.delete(name); continue }
        throw error
      }
      const cached = this.pendingCache.get(name)
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.consent === consent
        && (cached.nextAttemptAt === undefined || cached.nextAttemptAt > now)) {
        yield cached
        continue
      }
      let text: string
      try { text = await readFile(statePath, 'utf8') } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.pendingCache.delete(name); continue }
        throw error
      }
      const parsed = parsePersistedQueueState(text)
      const checked = inspectQueuePendingWork(parsed, consent, now)
      const reports: [string, string][] = parsed.jobs.filter(job => job.reporting)
        .map(job => [job.identity.nativeSessionId, `${job.streamId}:${job.sourceRevision}`])
      const entry = {
        reports,
        mtimeMs: info.mtimeMs,
        size: info.size,
        consent,
        pending: checked.pending,
        ...(checked.nextAttemptAt === undefined ? {} : { nextAttemptAt: checked.nextAttemptAt }),
      }
      this.pendingCache.set(name, entry)
      yield entry
    }
    for (const key of this.pendingCache.keys()) {
      if (!seen.has(key)) this.pendingCache.delete(key)
    }
  }
  async changed(sessionId: string): Promise<void> {
    this.pendingCache.clear()
    const root = join(this.dataDir, 'shared-session')
    let entries: string[]
    try { entries = await readdir(root) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    for (const name of entries) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue
      let state: { partition: { subject: string; serviceBindingId: string; instanceId: string } }
      try { state = JSON.parse(await readFile(join(root, name, 'state.json'), 'utf8')) as typeof state }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      await new SharedSessionQueue(this.dataDir, state.partition).changed(sessionId)
    }
  }
  call(value: unknown, call: CallClientPlugin): Promise<unknown> {
    if (this.stopping) return Promise.reject(new Error('Session capture is stopping'))
    const next = this.running.then(() => this.execute(value, call), () => this.execute(value, call))
    this.running = next
    return next
  }
  drainScheduled(call: CallClientPlugin, options?: DrainOptions): Promise<unknown> {
    if (this.stopping) return Promise.reject(new Error('Session capture is stopping'))
    const drainOptions: DrainOptions = { ...options, respectBackoff: true }
    const next = this.running.then(() => this.execute({ action: 'shared-session.drain' }, call, drainOptions), () => this.execute({ action: 'shared-session.drain' }, call, drainOptions))
    this.running = next
    return next
  }
  private async execute(value: unknown, call: CallClientPlugin, drainOptions?: DrainOptions): Promise<unknown> {
    if (this.stopping) throw new Error('Session capture is stopping')
    this.pendingCache.clear()
    const raw = record(value)
    const { identity, queue, instanceId } = await this.partition(call, raw.expectedIdentity)
    if (raw.action === 'shared-session.changed') { await queue.changed(text(raw.sessionId, 'sessionId')); return { outcome: 'capture-requested' } }
    if (raw.action === 'shared-session.queue.status') {
      return { ...record(await queue.status()), sourceIdentity: { adapterId: SESSION_SOURCE_ADAPTER, instanceId } }
    }
    if (raw.action === 'shared-session.capture.operation') return queue.operation(opaqueId(raw.operationId, 'operationId'))
    if (raw.action === 'shared-session.capture.abandon') return queue.abandonOpening(opaqueId(raw.operationId, 'operationId'), this.scope(raw.scope))
    if (raw.action === 'shared-session.drain') {
      const captures: unknown[] = []
      for (const request of await queue.pendingCaptures()) {
        if (request.reporting && this.reportConsent?.() !== true) continue
        try {
          const current = request.localFile && !request.captureOperation ? { ...request, localFile: await localSourceFile(request.localFile.path) } : request
          const autoReport = current.reportProjection === 'icode' || (current.reporting && current.localFile
            && current.identity.adapterId === SESSION_SOURCE_ADAPTER && current.identity.nativeOwner.instanceId.startsWith('session-root:'))
          const authorize = current.reporting ? this.reportConsent : undefined
          captures.push(await queue.captureStep(
            current,
            current.localFile ? stagedFileExport(current.localFile, authorize)
              : stagedAdapterExport(call, current.identity.nativeSessionId, current.identity.nativeOwner, current.expectedCheckpoint, authorize),
            16,
            autoReport ? projectIcodeReportSnapshot : inspectSnapshotViaAgentManagement(call, { tempDir: queue.directory }),
          ))
        }
        catch (error) { captures.push({ outcome: 'capture-failed', message: error instanceof Error ? error.message : String(error) }) }
      }
      let result = await this.drain(queue, call, identity, drainOptions)
      let completed = result.completed
      while (drainOptions?.deadline && Date.now() < drainOptions.deadline && result.completed && result.readyRemaining) {
        result = await this.drain(queue, call, identity, drainOptions)
        completed += result.completed
      }
      return { captures, ...result, completed }
    }
    if (raw.action === 'shared-session.capture.abort') {
      const nativeOwner = checkedNativeOwner(raw.nativeOwner)
      const identity: LocalSessionSourceIdentity = { nativeOwner, instanceId, nativeSessionId: text(raw.sessionId, 'sessionId'), workspaceId: opaqueId(raw.workspaceId, 'workspaceId'), adapterId: sourceAdapterFor(nativeOwner) }
      return queue.abortCapture(identity, async handle => { await call('agent-management', { action: 'session.export.close', handle, owner: nativeOwner }) }, raw.scope === undefined ? undefined : this.scope(raw.scope))
    }
    if (raw.action !== 'shared-session.capture') throw new Error('unknown local shared-session action')
    if (raw.expectedInstanceId !== undefined && raw.expectedInstanceId !== instanceId) throw new Error('session-instance-identity-changed')
    const context: SessionStorageContext = { scope: this.scope(raw.scope), bindingId: text(raw.bindingId, 'bindingId'), scopeRevision: Number(raw.scopeRevision) }
    if (context.scope.kind !== 'personal-session') throw new Error('personal session scope required')
    if (!Number.isSafeInteger(context.scopeRevision) || context.scopeRevision < 1 || raw.selection !== 'entire-session') throw new Error('explicit sharing selection and scope revision required')
    if (this.reportConsent?.() !== true) throw new Error('collection-consent-disabled')
    const sessionId = opaqueId(raw.sessionId, 'sessionId')
    opaqueId(raw.workspaceId, 'workspaceId')
    const nativeOwner = checkedNativeOwner(raw.nativeOwner)
    const explicitProjectId = raw.explicitProjectId === undefined ? undefined : opaqueId(raw.explicitProjectId, 'explicitProjectId')
    const streamId = raw.streamId === undefined ? undefined : opaqueId(raw.streamId, 'streamId')
    const operationId = raw.operationId === undefined ? undefined : opaqueId(raw.operationId, 'operationId')
    const expectedCheckpoint = raw.expectedCheckpoint === undefined ? undefined : text(raw.expectedCheckpoint, 'expectedCheckpoint')
    const fingerprint = operationId === undefined ? undefined : createHash('sha256').update(JSON.stringify({ context, nativeOwner, sessionId, workspaceId: raw.workspaceId, selection: raw.selection, ...(streamId === undefined ? {} : { streamId }), expectedCheckpoint: expectedCheckpoint ?? null, continuedFrom: raw.continuedFrom ?? null })).digest('hex')
    if (operationId && fingerprint) {
      const operation = await queue.reserveOperation(operationId, fingerprint, context.scope)
      if (operation.state === 'completed') return operation.receipt
      if (operation.state === 'opening' || operation.state === 'aborted') throw new Error('capture-operation-requires-reconciliation')
    }
    const capabilities = record(await call('agent-management', { action: 'session.export.capabilities', owner: nativeOwner }))
    if (!isValidSessionSnapshotFormat(capabilities.format) || !Array.isArray(capabilities.modes) || !capabilities.modes.includes('full-stream')) throw new Error('unsupported-capability: full-stream export required')
    if (!this.reportConsent()) throw new Error('collection-consent-revoked')
    const source = record(capabilities.source), selectedOwner = checkedNativeOwner(source.nativeOwner)
    if (selectedOwner.adapterId !== nativeOwner.adapterId || selectedOwner.instanceId !== nativeOwner.instanceId) throw new Error('source-owner-changed')
    const format = capabilities.format
    const hasSessionsRoot = typeof source.sessionsRoot === 'string' && isAbsolute(source.sessionsRoot) && !source.sessionsRoot.includes('\0')
    if (format === 'icode-session-json') {
      if (!hasSessionsRoot) throw new Error('source-owner-unavailable: verified native session root required')
      const file = await locateSessionFile(await realpath(source.sessionsRoot as string), sessionId)
      if (!file) throw new Error('source-session-unavailable')
      const localFile = await localSourceFile(file), localSourceKey = createHash('sha256').update(localFile.path).digest('hex')
      const sourceIdentity: LocalSessionSourceIdentity = { nativeOwner, localSourceKey, instanceId, nativeSessionId: sessionId, workspaceId: localSourceKey, adapterId: sourceAdapterFor(nativeOwner) }
      await queue.source(sourceIdentity, undefined, streamId)
      const continuedFrom = raw.continuedFrom as SharedSnapshotRef | undefined
      return queue.captureStep(
        { ...context, explicitProjectId, reporting: true as const, localFile, identity: sourceIdentity, ...(raw.refresh === undefined ? {} : { refresh: raw.refresh === true }), ...(expectedCheckpoint === undefined ? {} : { expectedCheckpoint }), ...(operationId && fingerprint ? { captureOperation: { id: operationId, fingerprint } } : {}), ...(continuedFrom ? { continuedFrom } : {}) },
        stagedFileExport(localFile, this.reportConsent),
        16,
        inspectSnapshotViaAgentManagement(call, { tempDir: queue.directory }),
      )
    }
    const listing = capabilities.supportsCaptureList === true
      ? await call('agent-management', { action: 'session.capture.list', owner: nativeOwner, targetSessionIds: [sessionId], limit: 1 }) as SessionCaptureListResult
      : undefined
    const localFilePath = listing?.items.find(item => item.sessionId === sessionId)?.filePath
    const canonicalFile = localFilePath ? await realpath(localFilePath) : undefined
    const localSourceKey = canonicalFile
      ? createHash('sha256').update(canonicalFile).digest('hex')
      : createHash('sha256').update(JSON.stringify([nativeOwner.adapterId, nativeOwner.instanceId, sessionId])).digest('hex')
    const sourceIdentity: LocalSessionSourceIdentity = { nativeOwner, localSourceKey, instanceId, nativeSessionId: sessionId, workspaceId: localSourceKey, adapterId: sourceAdapterFor(nativeOwner) }
    await queue.source(sourceIdentity, undefined, streamId)
    const continuedFrom = raw.continuedFrom as SharedSnapshotRef | undefined
    return queue.captureStep(
      { ...context, explicitProjectId, reporting: true as const, identity: sourceIdentity, ...(raw.refresh === undefined ? {} : { refresh: raw.refresh === true }), ...(expectedCheckpoint === undefined ? {} : { expectedCheckpoint }), ...(operationId && fingerprint ? { captureOperation: { id: operationId, fingerprint } } : {}), ...(continuedFrom ? { continuedFrom } : {}) },
      stagedAdapterExport(call, sessionId, nativeOwner, expectedCheckpoint, this.reportConsent),
      16,
      inspectSnapshotViaAgentManagement(call, { ...(canonicalFile ? { filePath: canonicalFile } : {}), tempDir: queue.directory }),
    )
  }
  async captureReport(input: SourceCaptureInput, call: CallClientPlugin): Promise<SourceCaptureResult & { identity: ClientRequestIdentity } | Exclude<SourceCaptureResult, { index: unknown }>> {
    if (this.stopping) throw new Error('Session capture is stopping')
    const run = () => this.captureReportNow(input, call)
    const next = this.running.then(run, run); this.running = next; return next
  }
  private async captureReportNow(input: SourceCaptureInput, call: CallClientPlugin): Promise<SourceCaptureResult & { identity: ClientRequestIdentity } | Exclude<SourceCaptureResult, { index: unknown }>> {
      if (this.stopping) return { sessionId: input.sessionId, revoked: true }
      this.pendingCache.clear()
      const authorized = () => this.reportConsent?.() !== false && input.consent?.() !== false
      if (!authorized()) return { sessionId: input.sessionId, revoked: true } as const
      const file = await locateSessionFile(await realpath(input.sessionsRoot), input.sessionId, input.directory)
      if (!file) return { sessionId: input.sessionId, failure: 'Session file is missing' } as const
      if (!authorized()) return { sessionId: input.sessionId, revoked: true } as const
      const { identity: account, queue, instanceId } = await this.partition(call)
      const localFile = await localSourceFile(file), localSourceKey = createHash('sha256').update(localFile.path).digest('hex')
      const context: SessionStorageContext = { scope: { kind: 'personal-session', sessionSpaceId: `report-${localSourceKey}` }, bindingId: `report-${instanceId}-${localSourceKey}`, scopeRevision: 1 }
      const identity: LocalSessionSourceIdentity = { instanceId, nativeSessionId: input.sessionId, workspaceId: localSourceKey, adapterId: SESSION_SOURCE_ADAPTER, localSourceKey, nativeOwner: { adapterId: 'chrys', instanceId: `session-root:${createHash('sha256').update(dirname(dirname(file))).digest('hex')}`, environment: 'local' } }
      await queue.source(identity)
      const receipt = record(await queue.captureStep({ ...context, reporting: true, reportProjection: 'icode', identity, localFile }, stagedFileExport(localFile, authorized), 16, projectIcodeReportSnapshot))
      if (receipt.outcome === 'capturing') return { sessionId: input.sessionId, pending: true } as const
      const snapshot = await queue.snapshot(identity, context.bindingId, readIcodeProjection)
      if (!snapshot?.sha256 || !snapshot.sizeBytes || !snapshot.projection) throw new Error('Source snapshot projection is unavailable')
      const current = checkedClientRequestIdentity(await call('account-access', { action: 'request-identity' }))
      if (current.subject !== account.subject || current.serviceBindingId !== account.serviceBindingId || !authorized()) { await queue.unpin(context.bindingId); return { sessionId: input.sessionId, revoked: true } as const }
      const index = extractSessionIndex({ sessionId: input.sessionId, generation: input.generation, parsed: snapshot.projection, contentHash: snapshot.sha256, earliest: snapshot.earliest, mtime: new Date(snapshot.file?.mtimeMs ?? localFile.mtimeMs).toISOString(), source: { mtimeMs: snapshot.file?.mtimeMs ?? localFile.mtimeMs, size: snapshot.file?.size ?? localFile.size }, mutationsDir: join(dirname(file), 'mutations') })
      return { index, identity: account, parsed: snapshot.projection, sourceSnapshot: { sha256: snapshot.sha256, size: snapshot.sizeBytes, source: { context, streamId: snapshot.streamId, sourceRevision: snapshot.sourceRevision, root: snapshot.root, descriptor: snapshot.descriptor } }, raw: () => queue.stream(snapshot.root), release: () => queue.unpin(context.bindingId) }
  }
  private async drain(queue: SharedSessionQueue, call: CallClientPlugin, identity: ClientRequestIdentity, options?: DrainOptions) {
    const deadline = options?.deadline ?? Date.now() + 12000
    return queue.drain(async (job: CaptureJob, byteBudget, save) => {
      if (job.reporting && this.reportConsent?.() !== true) return false
      if (Date.now() >= deadline) return false
      const context: SessionStorageContext = { scope: job.scope, bindingId: job.bindingId, scopeRevision: job.scopeRevision }
      const sync = (request: unknown) => {
        if (job.reporting && this.reportConsent?.() !== true) throw new Error('capture-consent-revoked')
        return this.sync(call, identity, context, request)
      }
      const publicIdentity: SessionSourceIdentity = { instanceId: job.identity.instanceId, nativeSessionId: job.identity.nativeSessionId, workspaceId: job.identity.workspaceId, adapterId: job.identity.adapterId }
      const title = job.title ?? ''
      await sync({ ...context, action: 'shared-session.source.register', operationId: `source:${createHash('sha256').update(JSON.stringify([job.streamId, context.bindingId, context.scopeRevision, title])).digest('hex')}`, streamId: job.streamId, identity: publicIdentity, ...(title ? { title } : {}), ...(job.continuedFrom ? { continuedFrom: job.continuedFrom } : {}) })
      await sync({ ...context, action: 'shared-session.bind', operationId: `bind:${context.bindingId}:${context.scopeRevision}`, expectedScopeRevision: context.scopeRevision - 1, streamId: job.streamId, selection: job.descriptor.selection })
      if (!job.publicationId) {
        const prepared = await sync({ ...context, action: 'shared-session.snapshot.prepare', direct: true, operationId: `direct-prepare:${job.id}`, streamId: job.streamId, sourceRevision: job.sourceRevision, root: job.root, descriptor: job.descriptor })
        job.publicationId = text(prepared.publicationId, 'publicationId'); await save()
      }
      const publication = await sync({ ...context, action: 'shared-session.snapshot.status', publicationId: job.publicationId })
      if (publication.state === 'ready') job.snapshotRef = publication.snapshotRef as SharedSnapshotRef
      if (!job.snapshotRef) {
        let bytes = 0
        for (const object of job.objects) {
          if (job.verified.includes(object.sha256)) continue
          if (Date.now() >= deadline || bytes + object.sizeBytes > byteBudget) break
          const payload = await queue.readObject(object)
          const contentMd5Base64 = createHash('md5').update(payload).digest('base64')
          const request = { ...context, publicationId: job.publicationId, object }
          const prepared = await sync({ ...request, action: 'shared-session.object.prepare', direct: true, contentMd5Base64 })
          if (prepared.state === 'upload') {
            if (job.reporting && this.reportConsent?.() !== true) throw new Error('capture-consent-revoked')
            if (!prepared.ticket) throw new Error('Session direct upload ticket required')
            const remaining = deadline - Date.now()
            if (remaining < 1_000) break
            await uploadWithTicket(prepared.ticket as Parameters<typeof uploadWithTicket>[0], payload, this.upload, remaining)
          }
          else if (prepared.state !== 'uploaded' && prepared.state !== 'verified') throw new Error('invalid object prepare response')
          if (prepared.state !== 'verified') await sync({ ...request, action: 'shared-session.object.verify' })
          job.verified.push(object.sha256); bytes += object.sizeBytes; await save()
        }
        if (job.objects.some(object => !job.verified.includes(object.sha256))) return false
        const finalized = await sync({ ...context, action: 'shared-session.snapshot.finalize', operationId: `finalize:${job.id}`, publicationId: job.publicationId })
        job.snapshotRef = finalized.snapshotRef as SharedSnapshotRef
        if (!job.snapshotRef?.snapshotId) throw new Error('invalid finalize receipt')
        await save()
      }
      if ((job.captureKey || job.explicitProjectId) && job.snapshotRef?.snapshotId && this.hasSessionManagement()) {
        if (job.reporting && this.reportConsent?.() !== true) throw new Error('capture-consent-revoked')
        await this.invoke(call, identity, {
          action: 'project-session.snapshot.grant',
          streamId: job.streamId,
          snapshotId: job.snapshotRef.snapshotId,
          ...(job.captureKey ? { captureKey: job.captureKey } : {}),
          ...(job.explicitProjectId ? { explicitProjectId: job.explicitProjectId } : {}),
        }, 'session-management-server')
        if (job.reporting && job.explicitProjectId && job.localFile && job.descriptor.native?.format === 'icode-session-json' && this.reportConsent?.() === true) {
          await this.scheduleProjectText?.(identity, job.identity.nativeSessionId, job.localFile.path, job.explicitProjectId)
        }
      }
      return true
    }, undefined, options)
  }
}

export async function stageNativeReport(input: {
  dataDir: string
  account: ClientRequestIdentity
  owner: SessionOwner
  sourcePath?: string
  metadata: NonNullable<SessionExportDescriptor['native']>
  content: string | Buffer
  watermark: string
  cwd?: string
  title?: string
  consent: () => boolean
}): Promise<SessionSnapshotLocator> {
  const { account, owner, metadata, content, dataDir } = input
  if (!input.consent()) throw new Error('capture-consent-revoked')
  const instanceId = await sessionInstanceId(dataDir)
  const queue = new SharedSessionQueue(dataDir, { subject: account.subject, serviceBindingId: account.serviceBindingId, instanceId })
  const workspaceId = createHash('sha256').update(input.sourcePath
    ? await realpath(input.sourcePath)
    : JSON.stringify([owner.adapterId, owner.instanceId, metadata.sessionId])).digest('hex')
  const identity = {
    nativeOwner: owner, localSourceKey: workspaceId, instanceId, nativeSessionId: metadata.sessionId, workspaceId, adapterId: sourceAdapterFor(owner),
  }
  const context: SessionStorageContext = {
    scope: { kind: 'personal-session', sessionSpaceId: 'report-' + workspaceId },
    bindingId: 'report-' + instanceId + '-' + workspaceId, scopeRevision: 1,
  }
  const descriptor: SessionExportDescriptor = {
    mode: 'full-stream', format: metadata.format + '/v' + metadata.schemaVersion, checkpoint: metadata.checkpoint,
    branchId: metadata.checkpoint, selection: 'entire-session', complete: true, native: metadata,
    content: { sha256: metadata.sha256, sizeBytes: metadata.bytes },
    ...(input.cwd ? { source: { cwd: input.cwd, deviceId: instanceId } } : {}),
  }
  await queue.source(identity)
  const file = typeof content === 'string' ? await open(content, 'r') : undefined
  try {
    const exporter: StagedExporter = {
      async open() { return { handle: metadata.sha256 } },
      async read(_handle, offset) {
        if (!input.consent()) throw new Error('capture-consent-revoked')
        const size = Math.min(metadata.bytes - offset, SESSION_BLOCK_BYTES)
        const bytes = Buffer.isBuffer(content) ? content.subarray(offset, offset + size) : Buffer.alloc(size)
        if (file && (await file.read(bytes, 0, size, offset)).bytesRead !== size) throw new Error('session export truncated')
        const done = offset + size === metadata.bytes
        return { bytes, done, ...(done ? { result: { descriptor, sha256: metadata.sha256, sizeBytes: metadata.bytes } } : {}) }
      },
      async close() {},
    }
    await queue.captureStep(
      { ...context, identity, reporting: true, refresh: true, captureKey: createHash('sha256').update(input.watermark).digest('hex') }, exporter,
      Math.ceil(metadata.bytes / SESSION_BLOCK_BYTES), async () => ({ title: input.title }), metadata.sha256,
    )
    const snapshot = await queue.snapshot(identity)
    if (!snapshot || snapshot.sha256 !== metadata.sha256 || snapshot.sizeBytes !== metadata.bytes) throw new Error('session export snapshot unavailable')
    return { context, streamId: snapshot.streamId, sourceRevision: snapshot.sourceRevision, root: snapshot.root, descriptor: snapshot.descriptor }
  } finally {
    await file?.close()
  }
}
