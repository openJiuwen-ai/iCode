// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { analyticsSql } from './analytics-sql.js'
import { initializeAnalytics } from './analytics-schema-init.js'
import { observeSharedSession, SHARED_ARCHIVE_ACTIONS } from './shared-session/observe.js'
import { SharedSessionService } from './shared-session/service.js'
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { BusinessPrincipal, PluginCaller, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import { DataStore, type BodyAnchor, type ObjectAnchorInput, type ObjectRegistryRow } from './sql.js'
import { sessionSourceDigest } from './sql-core.js'
import { SCHEMA_VERSION } from './schema.js'
import { ObsObjectStore } from './objects.js'
import { callDataAccessPeer, DATA_ACCESS_PEER_ACTIONS } from './data-access.js'
import {
  checkedBodyAudit, checkedBodyDownload, checkedBodyStatus,
  checkedEventBatchPut, checkedObjectAbort, checkedObjectBegin, checkedObjectVerify, checkedPaging,
  checkedWorkspaceStatePut, checkedWorkspaceStatesList, checkedAgentConfigPut,
  checkedSideQuestionPut, checkedSessionArchiveGet, checkedSessionArchivePut, checkedSessionRollbackPut,
  checkedSessionPut, checkedSessionVerify, cursorFor, fail, inspectUnitSchema, unsupportedUnitState, type UnitKind,
} from './ingest.js'
import {
  BODY_STATUS_DEFAULT_OBJECTS, MAX_OBJECT_BYTES, MAX_PENDING_OBJECTS_PER_USER, PENDING_TTL_SECONDS, SESSION_ARCHIVE_SCHEMA, TICKET_TTL_SECONDS,
  type BodyAuditSessionReport, type BodyObjectReport, type BodyObjectRole, type BodyState, type ObjectBeginItemResult,
  type ObjectVerifyItemResult, type SessionArchiveManifest, type SessionArchiveManifestFinal, type SessionArchiveManifestRollback,
} from '../contract.js'


declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION

const COMPONENT_ID = 'data-platform-server'
const FEATURE_ID = 'data-platform'

const UNIT_KINDS: Record<string, UnitKind> = {
  'session.put': 'session',
  'eventBatch.put': 'eventBatch',
  'session.archive.put': 'sessionArchive',
  'workspace-state.put': 'workspaceState',
  'session.rollback.put': 'sessionRollback',
  'agent_config.put': 'agentConfig',
  'side_question.put': 'sideQuestion',
}

interface ServerConfig {
  tenant: string
  trustedSubject?: string
  statementTimeoutMs: number
}

const ALLOWED_DATA_PLATFORM_RUNTIME_KEYS = new Set([
  'tenant',
  'trustedSubject',
  'statementTimeoutMs',
  'objectRoot',
])

const nonEmptyConfigString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

async function loadDataPlatformRuntimeConfig(dataDir: string | undefined): Promise<Record<string, unknown>> {
  if (!dataDir) return {}
  let source: string
  try {
    source = await readFile(join(dataDir, 'runtime-configuration.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  const parsed = JSON.parse(source) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('invalid persisted data-platform runtime configuration')
  }
  return parsed as Record<string, unknown>
}

async function persistDataPlatformRuntimeConfig(dataDir: string | undefined, values: Record<string, string | number | boolean>): Promise<void> {
  if (!dataDir) return
  await mkdir(dataDir, { recursive: true })
  const file = join(dataDir, 'runtime-configuration.json')
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, JSON.stringify(values), { mode: 0o600, flag: 'wx' })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

function readConfig(config: ServerPluginConfig, persisted: Record<string, unknown>): ServerConfig {
  const rawConfig = config as unknown as Record<string, unknown>
  const nestedConfig = rawConfig.config && typeof rawConfig.config === 'object' && !Array.isArray(rawConfig.config)
    ? rawConfig.config as Record<string, unknown>
    : {}
  const merged: Record<string, unknown> = { ...nestedConfig, ...rawConfig, ...persisted }
  const secrets = config.secrets ?? {}
  const tenant = nonEmptyConfigString(merged.tenant) ?? process.env.ICODE_DATA_PLATFORM_TENANT ?? 'default'
  const trustedSubject = nonEmptyConfigString(secrets.trustedSubject)
    ?? nonEmptyConfigString(merged.trustedSubject)
    ?? nonEmptyConfigString(process.env.ICODE_DATA_PLATFORM_TRUSTED_SUBJECT)
  const timeoutRaw = merged.statementTimeoutMs ?? process.env.ICODE_DATA_PLATFORM_STATEMENT_TIMEOUT_MS ?? 5_000
  const statementTimeoutMs = Number(timeoutRaw)
  return {
    tenant,
    ...(trustedSubject ? { trustedSubject } : {}),
    statementTimeoutMs,
  }
}

const object = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
const iso = (value: unknown): string | undefined => (value instanceof Date ? value.toISOString() : typeof value === 'string' && value ? value : undefined)

async function createIndexService(ctx: Context, config: ServerPluginConfig, shared: SharedSessionService) {
  let settings = readConfig(config, await loadDataPlatformRuntimeConfig(config.dataDir))
  const database = config.database
  if (!database) throw new Error('Analytics requires the host plugin database')
  const logger = ctx.logger(COMPONENT_ID)
  const storage = config.objectStorage
  if (!storage) {
    throw new Error('对象存储能力未注入：需要 server-v3 声明与部署绑定（config.objectStorage 缺失），不降级为本地磁盘')
  }
  for (const permission of ['upload', 'download', 'stat'] as const) {
    if (!storage.limits.permissions.includes(permission)) {
      throw new Error(`对象存储权限不完整：缺少 ${permission}（部署绑定必须完整允许声明的操作）`)
    }
  }
  const store = new DataStore({ database, tenant: settings.tenant, logger, statementTimeoutMs: settings.statementTimeoutMs })
  const objects = new ObsObjectStore({ tenant: settings.tenant, storage, logger })

  const schema = await store.probe()
  if (!schema.ok) {
    try { await store.close() }
    catch (closeError) {
      throw new Error(`L1 不可用：${schema.reason}（schema_version 期望 ${SCHEMA_VERSION}；请检查主库中数据平台的迁移账本）；关闭连接失败：${closeError instanceof Error ? closeError.message : String(closeError)}`, { cause: closeError })
    }
    throw new Error(`L1 不可用：${schema.reason}（schema_version 期望 ${SCHEMA_VERSION}；请检查主库中数据平台的迁移账本）`)
  }

  const writeObjectBytes = async (bytes: Uint8Array, channel: string, userId: string): Promise<{ sha256: string; sizeBytes: number }> => {
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const row = (await store.objectRegistryRows([sha256])).get(sha256)
    if (row?.state === 'verified') {
      if (row.sizeBytes !== bytes.length) fail(409, `object-size-mismatch: ${sha256}（登记 ${row.sizeBytes}，实际 ${bytes.length}）`)
      return { sha256, sizeBytes: row.sizeBytes }
    }
    const etag = await objects.uploadBytes(sha256, bytes)
    await store.upsertVerifiedObject({ sha256, sizeBytes: bytes.length, channel, userId, etag })
    return { sha256, sizeBytes: bytes.length }
  }

  logger.info('data.server.initialized', {
    tenant: settings.tenant, bodyTransport: 'obs', schema: schema.schemaVersion,
    objectStorage: { permissions: [...storage.limits.permissions], maxUploadBytes: storage.limits.maxUploadBytes ?? null, maxAccessTtlSeconds: storage.limits.maxAccessTtlSeconds },
  })

  const assertSessionOwnerIfPresent = async (sessionId: string, userId: string): Promise<void> => {
    const owner = await store.getSessionOwnerForRead(sessionId)
    if (owner !== undefined && owner.userId !== userId) {
      fail(403, 'forbidden: session belongs to another user')
    }
  }

  const userIdOf = (principal: BusinessPrincipal | undefined): string => {
    if (principal?.subject) return principal.subject
    if (settings.trustedSubject) return settings.trustedSubject
    return fail(401, 'business identity is required：受信入口需要 ICODE_DATA_PLATFORM_TRUSTED_SUBJECT 才能执行写命令')
  }

  const quarantineUnit = async (kind: UnitKind, schema: string, payload: Record<string, unknown>, userId: string) => {
    const bytes = Buffer.from(JSON.stringify(payload))
    const written = await writeObjectBytes(bytes, `quarantine:${kind}`, userId)
    await store.registerQuarantinedUnit({ channel: kind, sha256: written.sha256 })
    logger.warn('data.ingest.unsupported-schema', { kind, schema, object: written.sha256 })
    const state = unsupportedUnitState(kind, payload)
    if (state?.kind === 'session') {
      await store.markSessionUnsupported({ sessionId: state.sessionId, generation: state.generation, contentHash: state.contentHash, userId })
    }
    if (state?.kind === 'eventBatch') await store.markBatchUnsupported(state)
    return { outcome: 'unsupported' as const, schema, quarantinedObject: written.sha256 }
  }

  const unsupportedCapture = (snapshotState: unknown) => String(snapshotState) === 'unsupported'
    ? { capture: 'failed' as const, failure: 'unit schema is not supported: this session row is registered without being parsed' }
    : { capture: 'ok' as const }

  const requireVerifiedObjects = async (refs: Array<{ sha256: string; size: number }>): Promise<Map<string, string | null>> => {
    const rows = await store.objectRegistryRows(refs.map(ref => ref.sha256))
    const etags = new Map<string, string | null>()
    for (const ref of refs) {
      const row = rows.get(ref.sha256)
      if (row === undefined || row.state !== 'verified') {
        fail(400, `object-not-registered: ${ref.sha256}（正文引用必须先经 object.begin/object.verify 完成 OBS 上传与登记）`)
      }
      if (row.sizeBytes !== ref.size) {
        fail(400, `object-not-registered: ${ref.sha256} size mismatch（registry ${row.sizeBytes} != declared ${ref.size}）`)
      }
      etags.set(ref.sha256, row.etag)
    }
    return etags
  }

  const anchored = (ref: { sha256: string; size: number }, etags: Map<string, string | null>): ObjectAnchorInput =>
    ({ sha256: ref.sha256, size: ref.size, etag: etags.get(ref.sha256) ?? null })


  const readSessionManifest = async (sessionId: string): Promise<SessionArchiveManifest | undefined> => {
    const raw = await store.sessionManifest(sessionId)
    if (raw === undefined) return undefined
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(409, `session manifest is not an object: ${sessionId}`)
    const manifest = raw as Record<string, unknown>
    if (manifest.schema !== SESSION_ARCHIVE_SCHEMA) fail(409, `session manifest schema mismatch: ${sessionId}`)
    return {
      schema: SESSION_ARCHIVE_SCHEMA,
      tenant: settings.tenant,
      sessionId,
      generation: typeof manifest.generation === 'number' ? manifest.generation : 0,
      branchId: typeof manifest.branchId === 'string' ? manifest.branchId : '',
      turn: typeof manifest.turn === 'number' ? manifest.turn : 0,
      updatedAt: typeof manifest.updatedAt === 'string' ? manifest.updatedAt : '',
      ...(manifest.final === undefined ? {} : { final: manifest.final as SessionArchiveManifestFinal }),
      rollbacks: Array.isArray(manifest.rollbacks) ? manifest.rollbacks as SessionArchiveManifestRollback[] : [],
    }
  }


  const objectBegin = async (input: Record<string, unknown>, userId: string) => {
    const request = checkedObjectBegin(input)
    const rows = await store.objectRegistryRows(request.objects.map(item => item.sha256))
    const outcomes: Array<ObjectBeginItemResult | { pending: true; reissue: boolean; sha256: string; sizeBytes: number; channel?: string }> = []
    for (const item of request.objects) {
      const row = rows.get(item.sha256)
      if (row !== undefined && row.sizeBytes !== item.sizeBytes) {
        fail(400, `object-not-registered: ${item.sha256} size mismatch（registry ${row.sizeBytes} != declared ${item.sizeBytes}；同一 sha 的长度必须一致）`)
      }
      if (row?.state === 'verified') {
        outcomes.push({ sha256: item.sha256, status: 'stored' })
        continue
      }
      if (row?.state === 'pending' && row.ticketExpiresAt !== null && row.ticketExpiresAt.getTime() > Date.now()) {
        outcomes.push({ pending: true, reissue: true, sha256: item.sha256, sizeBytes: item.sizeBytes, ...('channel' in item ? { channel: item.channel } : {}) })
        continue
      }
      if (row === undefined) {
        outcomes.push({ pending: true, reissue: false, sha256: item.sha256, sizeBytes: item.sizeBytes, ...('channel' in item ? { channel: item.channel } : {}) })
        continue
      }
      const stat = await objects.stat(item.sha256)
      if (stat.found && stat.sizeBytes === item.sizeBytes) {
        await store.upsertVerifiedObject({ sha256: item.sha256, sizeBytes: item.sizeBytes, channel: item.channel ?? row.channel, userId, etag: stat.changeTag })
        outcomes.push({ sha256: item.sha256, status: 'stored' })
        continue
      }
      outcomes.push({ pending: true, reissue: false, sha256: item.sha256, sizeBytes: item.sizeBytes, ...('channel' in item ? { channel: item.channel } : {}) })
    }
    const freshPending = outcomes.filter((outcome): outcome is { pending: true; reissue: boolean; sha256: string; sizeBytes: number; channel?: string } => 'pending' in outcome && !outcome.reissue)
    if (freshPending.length) {
      const existing = await store.countPendingObjects(userId)
      if (existing + freshPending.length > MAX_PENDING_OBJECTS_PER_USER) {
        fail(429, `pending-objects-exceeded：该用户在途 pending 登记 ${existing} 个，本次将新增 ${freshPending.length} 个，超过上限 ${MAX_PENDING_OBJECTS_PER_USER}`)
      }
    }
    const resolved: ObjectBeginItemResult[] = []
    for (const outcome of outcomes) {
      if (!('pending' in outcome)) { resolved.push(outcome); continue }
      const uploadId = randomUUID()
      const ticket = await objects.uploadTicket(outcome.sha256, outcome.sizeBytes)
      const leaseUntil = new Date(Date.now() + PENDING_TTL_SECONDS * 1_000)
      if (outcome.reissue) await store.reissueObjectTicket({ sha256: outcome.sha256, uploadId, leaseUntil })
      else await store.upsertPendingObject({ sha256: outcome.sha256, sizeBytes: outcome.sizeBytes, channel: outcome.channel ?? 'body', userId, uploadId, leaseUntil })
      resolved.push({ sha256: outcome.sha256, status: 'ticket', uploadId, ticket, expiresAt: ticket.expiresAt })
    }
    return { items: resolved }
  }

  const objectVerify = async (input: Record<string, unknown>) => {
    const request = checkedObjectVerify(input)
    const rows = await store.objectRegistryRows(request.items.map(item => item.sha256))
    const items: ObjectVerifyItemResult[] = []
    for (const item of request.items) {
      const row = rows.get(item.sha256)
      if (row === undefined || row.uploadId === null || row.uploadId !== item.uploadId) {
        items.push({ sha256: item.sha256, status: 'unknown' })
        continue
      }
      const stat = await objects.stat(item.sha256)
      if (!stat.found) {
        items.push({ sha256: item.sha256, status: 'missing' })
        continue
      }
      if (stat.sizeBytes !== row.sizeBytes) {
        items.push({ sha256: item.sha256, status: 'mismatch', expectedSize: row.sizeBytes, actualSize: stat.sizeBytes })
        continue
      }
      if (item.etag !== undefined && item.etag !== stat.changeTag) {
        items.push({ sha256: item.sha256, status: 'mismatch', expectedSize: row.sizeBytes, expectedEtag: item.etag, actualEtag: stat.changeTag })
        continue
      }
      await store.upsertVerifiedObject({ sha256: item.sha256, sizeBytes: row.sizeBytes, channel: row.channel, userId: row.firstUserId, etag: stat.changeTag })
      items.push({ sha256: item.sha256, status: 'verified', sizeBytes: row.sizeBytes, changeTag: stat.changeTag })
    }
    return { items }
  }

  const objectAbort = async (input: Record<string, unknown>) => {
    const request = checkedObjectAbort(input)
    const aborted = await store.abortObjects(request.uploadIds)
    return { items: request.uploadIds.map(uploadId => ({ uploadId, status: aborted.has(uploadId) ? 'aborted' as const : 'unknown' as const })) }
  }


  const checkBodyAnchor = async (role: BodyObjectRole, anchor: BodyAnchor, rows: Map<string, ObjectRegistryRow>): Promise<BodyObjectReport> => {
    const row = rows.get(anchor.sha256)
    const base = { role, sha256: anchor.sha256, sizeBytes: anchor.sizeBytes, etag: anchor.etag }
    if (anchor.ref) return { ...base, ...await shared.checkStoredSnapshot(anchor.ref) }
    if (row === undefined) return { ...base, state: 'registry-divergent', detail: 'registry-row-missing' }
    if (row.state !== 'verified') {
      return { ...base, state: 'registry-divergent', detail: `registry-state-${row.state}` }
    }
    if (row.sizeBytes !== anchor.sizeBytes || (anchor.etag !== null && row.etag !== anchor.etag)) {
      return { ...base, state: 'registry-divergent', detail: `anchor-mismatch（registry size=${row.sizeBytes} etag=${row.etag ?? 'null'}）` }
    }
    const stat = await objects.stat(anchor.sha256)
    if (!stat.found) return { ...base, state: 'missing', detail: 'object-not-in-storage' }
    if (stat.sizeBytes !== row.sizeBytes || (row.etag !== null && stat.changeTag !== row.etag)) {
      return { ...base, state: 'mismatch', detail: `live-mismatch（stat size=${stat.sizeBytes} changeTag=${stat.changeTag}）` }
    }
    return { ...base, state: 'consistent' }
  }

  const checkSessionBody = async (sessionId: string, maxObjects: number): Promise<{ bodyState: BodyState; partial: boolean; checked: number; total: number; objects: BodyObjectReport[] }> => {
    const references = await store.sessionBodyReferences(sessionId)
    const checkedPayloads = references.eventPayloads.slice(0, maxObjects)
    let partial = references.eventPayloads.length > checkedPayloads.length
    const entries: Array<{ role: BodyObjectRole; anchor: BodyAnchor }> = []
    if (references.snapshot !== null) entries.push({ role: 'snapshot', anchor: references.snapshot })
    if (references.codeChange !== null) entries.push({ role: 'codeChange', anchor: references.codeChange })
    for (const rollback of references.rollbacks) {
      entries.push({ role: 'superseded', anchor: rollback.superseded })
      entries.push({ role: 'codeChange', anchor: rollback.codeChange })
    }
    for (const payload of checkedPayloads) entries.push({ role: 'eventPayload', anchor: payload })
    const total = (references.snapshot !== null ? 1 : 0) + (references.codeChange !== null ? 1 : 0)
      + references.eventPayloads.length + references.rollbacks.length * 2
    const rows = await store.objectRegistryRows(entries.map(entry => entry.anchor.sha256))
    const seen = new Set<string>()
    const objectsReport: BodyObjectReport[] = []
    for (const entry of entries) {
      const dedupeKey = `${entry.role}:${entry.anchor.sha256}`
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)
      objectsReport.push(await checkBodyAnchor(entry.role, entry.anchor, rows))
    }
    partial ||= objectsReport.some(report => report.partial)
    const states = new Set(objectsReport.map(report => report.state))
    const bodyState: BodyState = objectsReport.length === 0 || (states.size === 1 && states.has('consistent')) ? 'consistent'
      : states.size === 1 && states.has('missing') ? 'missing'
        : states.has('registry-divergent') ? 'divergent'
          : 'degraded'
    await store.markSessionBodyState({ sessionId, bodyState })
    return { bodyState, partial, checked: objectsReport.length, total, objects: objectsReport }
  }

  const resolveBodyDownload = async (input: { sessionId: string; role?: BodyObjectRole; sha256?: string; repositoryIdentity?: string }): Promise<BodyAnchor> => {
    const references = await store.sessionBodyReferences(input.sessionId)
    const workspaceStates = await store.workspaceStateAnchors(input.sessionId)
    if (input.sha256 !== undefined) {
      const all = [
        ...(references.snapshot !== null ? [references.snapshot] : []),
        ...(references.codeChange !== null ? [references.codeChange] : []),
        ...references.eventPayloads,
        ...references.rollbacks.flatMap(rollback => [rollback.superseded, rollback.codeChange]),
        ...workspaceStates.map(item => item.anchor),
      ]
      const anchor = all.find(candidate => candidate.sha256 === input.sha256)
      if (anchor === undefined) fail(400, `sha256 is not referenced by this session: ${input.sha256}`)
      return anchor
    }
    const role = input.role!
    if (role === 'workspaceState') {
      const matched = workspaceStates.filter(item => item.repositoryIdentity === input.repositoryIdentity)
      if (!matched.length) fail(404, `该会话没有此仓库的工作区镜像正文：${input.repositoryIdentity}`)
      return matched[0]!.anchor
    }
    const candidates: BodyAnchor[] = role === 'snapshot'
      ? references.snapshot === null ? [] : [references.snapshot]
      : role === 'codeChange'
        ? [...(references.codeChange === null ? [] : [references.codeChange]), ...references.rollbacks.map(rollback => rollback.codeChange)]
        : role === 'superseded'
          ? references.rollbacks.map(rollback => rollback.superseded)
          : references.eventPayloads
    const unique = [...new Map(candidates.map(anchor => [anchor.sha256, anchor])).values()]
    if (!unique.length) fail(404, `该会话没有角色为 ${role} 的正文对象`)
    if (unique.length > 1) fail(400, `role ${role} 命中 ${unique.length} 个候选对象：请用 sha256 精确定位`)
    return unique[0]!
  }

  ctx.effect(() => () => store.close())

  const dispatch = async (input: Record<string, unknown>, principal: BusinessPrincipal | undefined,
    caller?: PluginCaller): Promise<unknown> => {
    const action = typeof input.action === 'string' ? input.action : fail(400, 'action is required')
    if ((DATA_ACCESS_PEER_ACTIONS as readonly string[]).includes(action)) {
      return await callDataAccessPeer(store, objects, input, principal,
        (snapshot, owner, path, checkBudget) => shared.reportContent(snapshot, owner, path, checkBudget))
    }
    if (action === 'sessions.metadata.lookup') {
      const peerCaller = caller?.componentId
      const callerUserId = principal?.subject
      if (!peerCaller && !callerUserId) fail(401, 'business identity or peer caller is required')
      const rawSessionIds = Array.isArray(input.sessionIds) ? input.sessionIds : []
      if (rawSessionIds.length > 500 || rawSessionIds.some(item => typeof item !== 'string' || !item)) {
        fail(400, 'sessionIds must be an array of at most 500 non-empty strings')
      }
      const rawRepoIds = Array.isArray(input.repositoryIdentities) ? input.repositoryIdentities : []
      if (rawRepoIds.length > 64 || rawRepoIds.some(item => typeof item !== 'string' || !item)) {
        fail(400, 'repositoryIdentities must be an array of at most 64 non-empty strings')
      }
      const requestedUserId = peerCaller && typeof input.userId === 'string' && input.userId ? input.userId : callerUserId
      const items = rawSessionIds.length
        ? await store.lookupSessionsMetadata({
          sessionIds: [...new Set(rawSessionIds as string[])],
          ...(peerCaller ? {} : { userId: callerUserId }),
        })
        : []
      const matchedIdentities = rawRepoIds.length && requestedUserId
        ? await store.matchedUserRepositoryIdentities({
          userId: requestedUserId,
          repositoryIdentities: [...new Set(rawRepoIds as string[])],
        })
        : []
      return { outcome: 'ok', items, matchedIdentities }
    }
    const unitKind = UNIT_KINDS[action]
    if (unitKind !== undefined) {
      const declared = inspectUnitSchema(input.schema, unitKind)
      if (!declared.supported) return await quarantineUnit(unitKind, declared.schema, input, userIdOf(principal))
    }
    switch (action) {
      case 'status': {
        const probe = await store.probe()
        return {
          outcome: 'ok', componentId: COMPONENT_ID, schemaVersion: SCHEMA_VERSION, tenant: settings.tenant,
          l1: probe.ok ? 'ready' : 'unreachable', l2: (await objects.probe()).ok ? 'ready' : 'unreachable',
          bodyTransport: 'obs',
          objectStorage: {
            permissions: [...storage.limits.permissions],
            maxUploadBytes: storage.limits.maxUploadBytes ?? null,
            maxAccessTtlSeconds: storage.limits.maxAccessTtlSeconds,
          },
          trustedSubjectConfigured: settings.trustedSubject !== undefined,
        }
      }
      case 'session.put': {
        const userId = userIdOf(principal)
        const request = checkedSessionPut(input, userId)
        const snapshotRef = request.snapshot.source ? await shared.reportSnapshot(request.snapshot.source, userId) : undefined
        if (snapshotRef && ((snapshotRef.descriptor.content?.sha256 ?? snapshotRef.descriptor.native?.sha256) !== request.snapshot.sha256 || (snapshotRef.descriptor.content?.sizeBytes ?? snapshotRef.descriptor.native?.bytes) !== request.snapshot.size)) fail(409, 'Report snapshot body metadata differs')
        const etags = await requireVerifiedObjects(snapshotRef ? [] : [request.snapshot])
        const outcome = await store.putSession({ ...request, snapshot: snapshotRef ? { ...request.snapshot, ref: snapshotRef } : anchored(request.snapshot, etags) })
        return { outcome: outcome === 'new' ? 'stored' : outcome, sequence: request.sequence }
      }
      case 'eventBatch.put': {
        const request = checkedEventBatchPut(input, userIdOf(principal))
        const payloadRef = request.payloadSource ? await shared.reportSnapshot(request.payloadSource, request.userId) : undefined
        if (payloadRef) {
          const descriptor = payloadRef.descriptor
          if ((descriptor.content?.sha256 ?? descriptor.native?.sha256) !== request.payloadSha256
            || (descriptor.content?.sizeBytes ?? descriptor.native?.bytes) !== request.payloadSize) {
            fail(409, 'Event batch payload differs from the published session snapshot')
          }
        }
        const etags = await requireVerifiedObjects(payloadRef ? [] : [{ sha256: request.payloadSha256, size: request.payloadSize }])
        const outcome = await store.putEventBatch({ ...request, payloadRef, payloadEtag: etags.get(request.payloadSha256) ?? null })
        return { outcome: outcome === 'new' ? 'stored' : outcome, storedEvents: outcome === 'conflict' ? 0 : request.eventCount, unparsedCount: request.unparsedCount, completeness: request.completeness }
      }
      case 'object.begin': return await objectBegin(input, userIdOf(principal))
      case 'object.verify': {
        userIdOf(principal)
        return await objectVerify(input)
      }
      case 'object.abort': {
        userIdOf(principal)
        return await objectAbort(input)
      }
      case 'body.status': {
        const userId = userIdOf(principal)
        const request = checkedBodyStatus(input)
        const session = await store.getSession(request.sessionId)
        if (!session) fail(404, `session not found: ${request.sessionId}`)
        if (String(session.user_id) !== userId) fail(403, 'forbidden: session belongs to another user')
        return await checkSessionBody(request.sessionId, request.maxObjects)
      }
      case 'body.audit': {
        userIdOf(principal)
        const request = checkedBodyAudit(input)
        const items: BodyAuditSessionReport[] = []
        for (const sessionId of await store.recentSessionIds(request.limit)) {
          const report = await checkSessionBody(sessionId, BODY_STATUS_DEFAULT_OBJECTS)
          items.push({
            sessionId, bodyState: report.bodyState,
            ...(report.partial ? { partial: true } : {}),
            checked: report.checked, total: report.total, bodyCheckedAt: new Date().toISOString(),
          })
        }
        return { items }
      }
      case 'body.download': {
        const userId = userIdOf(principal)
        const request = checkedBodyDownload(input)
        const owner = await store.getSessionOwnerForRead(request.sessionId)
        if (owner === undefined) fail(404, `session not found: ${request.sessionId}`)
        if (owner.userId !== userId) fail(403, `content_forbidden: the session body belongs to another user`)
        const target = await resolveBodyDownload(request)
        if (target.ref) return { kind: 'session-snapshot', snapshotRef: target.ref }
        const row = (await store.objectRegistryRows([target.sha256])).get(target.sha256)
        if (row === undefined || row.state !== 'verified') {
          fail(409, `object-not-verified: ${target.sha256}（下载要求 object_registry 已验证）`)
        }
        const ticket = await objects.downloadTicket(target.sha256)
        return { ticket, expiresAt: ticket.expiresAt }
      }
      case 'sessions.list': {
        const principalId = userIdOf(principal)
        const { limit, offset } = checkedPaging(input)
        const rows = await store.listSessions({
          limit, offset, userId: principalId,
          ...(typeof input.from === 'string' ? { from: input.from } : {}),
          ...(typeof input.to === 'string' ? { to: input.to } : {}),
        })
        const items = rows.map(row => ({
          sessionId: String(row.external_session_id),
          ...(iso(row.title) === undefined ? {} : { title: String(row.title) }),
          turns: Number(row.turn_count ?? 0),
          messages: Number(row.message_count ?? 0),
          totalTokens: Number(row.total_tokens ?? 0),
          ...(iso(row.content_hash) === undefined ? {} : { contentHash: String(row.content_hash) }),
          capturedAt: iso(row.observed_at) ?? new Date().toISOString(),
          ...unsupportedCapture(row.snapshot_state),
          ...(row.body_state === null || row.body_state === undefined ? {} : { bodyState: String(row.body_state) }),
          ...(iso(row.body_checked_at) === undefined ? {} : { bodyCheckedAt: iso(row.body_checked_at)! }),
        }))
        const next = cursorFor(offset + rows.length)
        return { items, ...(rows.length === limit && next !== undefined ? { nextCursor: next } : {}) }
      }
      case 'sessions.verify': {
        const principalId = userIdOf(principal)
        const request = checkedSessionVerify(input)
        const rows = await store.verifySessions({ userId: principalId, sessionIds: request.items.map(item => item.sessionId) })
        const byId = new Map(rows.map(row => [String(row.external_session_id), row]))
        return {
          outcome: 'ok',
          items: request.items.map(item => {
            const row = byId.get(item.sessionId)
            if (row === undefined) return { sessionId: item.sessionId, exists: false, synchronized: false }
            if (item.agentTool && item.agentTool !== row.agent_tool) {
              return { sessionId: item.sessionId, exists: true, synchronized: false, agentTool: row.agent_tool }
            }
            if (item.agentTool && row.source_digest &&
                row.source_digest !== sessionSourceDigest(principalId, item.agentTool, item.storageKey) &&
                row.source_digest !== sessionSourceDigest(principalId, item.agentTool)) {
              return { sessionId: item.sessionId, exists: true, synchronized: false, sourceConflict: true }
            }
            const contentHash = String(row.content_hash)
            return {
              sessionId: item.sessionId, exists: true, synchronized: contentHash === item.contentHash, contentHash,
              ...(item.agentTool === undefined ? {} : {
                agentTool: row.agent_tool, title: row.title ?? undefined, createdAt: iso(row.created_at),
                modelId: row.model_id ?? undefined, sourceFormat: row.source_format ?? undefined,
                parentSessionId: row.parent_external_session_id ?? undefined,
              }),
              observedAt: iso(row.observed_at) ?? '', turns: Number(row.turn_count ?? 0),
              messages: Number(row.message_count ?? 0), totalTokens: Number(row.total_tokens ?? 0),
            }
          }),
        }
      }
      case 'sessions.get': {
        const userId = userIdOf(principal)
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : fail(400, 'sessionId is required')
        const session = await store.getSession(sessionId)
        if (!session) fail(404, `session not found: ${sessionId}`)
        if (String(session.user_id) !== userId) fail(403, 'forbidden: session belongs to another user')
        const batches = await store.listBatches(sessionId, 50, 0)
        const turns = await store.listTurns(sessionId, 500)
        return {
          session: {
            sessionId, turns: Number(session.turn_count ?? 0), messages: Number(session.message_count ?? 0),
            totalTokens: Number(session.total_tokens ?? 0), capturedAt: iso(session.observed_at) ?? '',
            ...unsupportedCapture(session.snapshot_state), ...(iso(session.title) === undefined ? {} : { title: String(session.title) }),
            ...(session.body_state === null || session.body_state === undefined ? {} : { bodyState: String(session.body_state) }),
            ...(iso(session.body_checked_at) === undefined ? {} : { bodyCheckedAt: iso(session.body_checked_at)! }),
          },
          turns: turns.map(row => ({ turnNumber: Number(row.turn_number), durationMs: row.duration_ms === null ? undefined : Number(row.duration_ms), endReason: row.end_reason ?? undefined })),
          batches: batches.map(row => ({ batchId: String(row.batch_id), eventCount: Number(row.event_count), unparsedCount: Number(row.unparsed_count), gapCount: Number(row.gap_count ?? 0), completeness: String(row.completeness_state) })),
        }
      }
      case 'turns.list': {
        const userId = userIdOf(principal)
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : fail(400, 'sessionId is required')
        await assertSessionOwnerIfPresent(sessionId, userId)
        const { limit } = checkedPaging(input)
        const rows = await store.listTurns(sessionId, limit)
        return { items: rows.map(row => ({ turnNumber: Number(row.turn_number), ...(row.turn_id === null ? {} : { turnId: String(row.turn_id) }), ...(iso(row.started_at) === undefined ? {} : { startedAt: iso(row.started_at) }), ...(iso(row.ended_at) === undefined ? {} : { endedAt: iso(row.ended_at) }), ...(row.duration_ms === null ? {} : { durationMs: Number(row.duration_ms) }), ...(row.end_reason === null ? {} : { endReason: String(row.end_reason) }) })) }
      }
      case 'events.list': {
        const userId = userIdOf(principal)
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : fail(400, 'sessionId is required')
        await assertSessionOwnerIfPresent(sessionId, userId)
        const { limit, offset } = checkedPaging(input)
        const rows = await store.listEvents({
          sessionId, limit, offset,
          ...(typeof input.eventType === 'string' ? { eventType: input.eventType } : {}),
          ...(typeof input.fromSequence === 'number' ? { fromSequence: input.fromSequence } : {}),
          ...(typeof input.toSequence === 'number' ? { toSequence: input.toSequence } : {}),
        })
        const items = rows.map(row => ({
          sessionId, sequence: Number(row.sequence), eventType: String(row.event_type),
          ...(row.turn_id === null ? {} : { turnId: String(row.turn_id) }),
          ...(row.tool_name === null ? {} : { toolName: String(row.tool_name) }),
          ...(row.duration_ms === null ? {} : { durationMs: Number(row.duration_ms) }),
          at: iso(row.occurred_at) ?? new Date(0).toISOString(),
          coverage: 'event' as const,
        }))
        const next = cursorFor(offset + rows.length)
        return { items, truncated: rows.length === limit, ...(rows.length === limit && next !== undefined ? { nextCursor: next } : {}) }
      }
      case 'batches.list': {
        const userId = userIdOf(principal)
        const sessionId = typeof input.sessionId === 'string' ? input.sessionId : fail(400, 'sessionId is required')
        await assertSessionOwnerIfPresent(sessionId, userId)
        const { limit, offset } = checkedPaging(input)
        const rows = await store.listBatches(sessionId, limit, offset)
        const next = cursorFor(offset + rows.length)
        return { items: rows.map(row => ({ batchId: String(row.batch_id), firstSequence: Number(row.first_event_sequence), lastSequence: Number(row.last_event_sequence), eventCount: Number(row.event_count), unparsedCount: Number(row.unparsed_count), gapCount: Number(row.gap_count ?? 0), completeness: String(row.completeness_state), processing: String(row.processing_state), observedAt: iso(row.observed_at) ?? '' })), ...(rows.length === limit && next !== undefined ? { nextCursor: next } : {}) }
      }
      case 'stats.capabilities': {
        userIdOf(principal)
        const from = typeof input.from === 'string' ? input.from : fail(400, 'from is required')
        const to = typeof input.to === 'string' ? input.to : fail(400, 'to is required')
        const rows = await store.stats({ from, to })
        return {
          from, to,
          bodyTransport: 'obs', maxObjectBytes: MAX_OBJECT_BYTES,
          ticketTtlSeconds: Math.min(TICKET_TTL_SECONDS, storage.limits.maxAccessTtlSeconds),
          items: rows.map(row => ({ bucket: String(row.bucket), sessions: Number(row.sessions), turns: Number(row.turns), events: Number(row.events), gaps: Number(row.gaps), unparsed: Number(row.unparsed) })),
        }
      }
      case 'workspace-state.put': {
        const userId = userIdOf(principal)
        const request = checkedWorkspaceStatePut(input, userId)
        await assertSessionOwnerIfPresent(request.sessionId, userId)
        const etags = await requireVerifiedObjects([request.body])
        const outcome = await store.putWorkspaceState({ ...request, body: anchored(request.body, etags) })
        return { outcome: outcome === 'new' ? 'stored' : outcome }
      }
      case 'agent_config.put': {
        const userId = userIdOf(principal)
        const request = checkedAgentConfigPut(input)
        await assertSessionOwnerIfPresent(request.sessionId, userId)
        await requireVerifiedObjects([request.agentConfig])
        const outcome = await store.putAgentConfig(request)
        return { outcome: outcome === 'new' ? 'stored' : outcome, contentHash: request.contentHash, workspaceKind: request.workspaceKind }
      }
      case 'side_question.put': {
        const userId = userIdOf(principal)
        const request = checkedSideQuestionPut(input, userId)
        await assertSessionOwnerIfPresent(request.sessionId, userId)
        const outcome = await store.putSideQuestions(request)
        return { outcome: outcome === 'new' ? 'stored' : outcome, sessionId: request.sessionId, entries: request.entries.length }
      }
      case 'workspaceStates.list': {
        const userId = userIdOf(principal)
        const request = checkedWorkspaceStatesList(input)
        const owner = await store.getSessionOwnerForRead(request.sessionId)
        if (owner !== undefined && owner.userId !== userId) {
          fail(403, 'forbidden: workspace states belong to another user')
        }
        return { sessionId: request.sessionId, items: await store.listWorkspaceStates(request.sessionId, userId) }
      }
      case 'session.archive.put': {
        const userId = userIdOf(principal)
        const request = checkedSessionArchivePut(input, userId)
        await assertSessionOwnerIfPresent(request.sessionId, userId)
        const snapshotRef = request.snapshot.source ? await shared.reportSnapshot(request.snapshot.source, userId) : undefined
        if (snapshotRef && ((snapshotRef.descriptor.content?.sha256 ?? snapshotRef.descriptor.native?.sha256) !== request.snapshot.sha256 || (snapshotRef.descriptor.content?.sizeBytes ?? snapshotRef.descriptor.native?.bytes) !== request.snapshot.size)) fail(409, 'Report archive snapshot body metadata differs')
        const etags = await requireVerifiedObjects(snapshotRef ? [request.codeChange] : [request.snapshot, request.codeChange])
        const existing = await readSessionManifest(request.sessionId)
        const manifest: SessionArchiveManifest = {
          schema: SESSION_ARCHIVE_SCHEMA,
          tenant: settings.tenant,
          sessionId: request.sessionId,
          generation: request.generation,
          branchId: request.branchId,
          turn: request.turn,
          updatedAt: new Date().toISOString(),
          final: {
            sessionSnapshot: { sha256: request.snapshot.sha256, size: request.snapshot.size, ...(snapshotRef ? { ref: snapshotRef } : {}) },
            codeChange: { sha256: request.codeChange.sha256, size: request.codeChange.size, fileCount: request.codeChange.fileCount },
            capturedAt: request.capturedAt,
          },
          rollbacks: existing === undefined ? [] : existing.rollbacks,
        }
        const outcome = await store.putSessionArchive({
          ...request,
          snapshot: snapshotRef ? { ...request.snapshot, ref: snapshotRef } : anchored(request.snapshot, etags),
          codeChange: { ...anchored(request.codeChange, etags), fileCount: request.codeChange.fileCount },
          manifest,
        })
        return { outcome: outcome === 'new' ? 'stored' : outcome, sessionId: request.sessionId, generation: request.generation, archivedAt: request.capturedAt }
      }
      case 'session.rollback.put': {
        const userId = userIdOf(principal)
        const request = checkedSessionRollbackPut(input)
        await assertSessionOwnerIfPresent(request.sessionId, userId)
        const etags = await requireVerifiedObjects([request.superseded, request.codeChange])
        const existing = await readSessionManifest(request.sessionId)
        const entry: SessionArchiveManifestRollback = {
          rollbackId: request.rollbackId,
          occurredAt: request.occurredAt,
          fromTurn: request.fromTurn,
          toTurn: request.toTurn,
          ...(request.oldBranchId === undefined ? {} : { oldBranchId: request.oldBranchId }),
          ...(request.newBranchId === undefined ? {} : { newBranchId: request.newBranchId }),
          ...(request.supersededFromSequence === undefined ? {} : { supersededFromSequence: request.supersededFromSequence }),
          ...(request.supersededToSequence === undefined ? {} : { supersededToSequence: request.supersededToSequence }),
          superseded: { sha256: request.superseded.sha256, size: request.superseded.size },
          codeChange: { sha256: request.codeChange.sha256, size: request.codeChange.size, fileCount: request.codeChange.fileCount },
        }
        const rollbacks = [...(existing?.rollbacks ?? []).filter(row => row.rollbackId !== entry.rollbackId), entry]
          .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt))
        const manifest: SessionArchiveManifest = {
          schema: SESSION_ARCHIVE_SCHEMA,
          tenant: settings.tenant,
          sessionId: request.sessionId,
          generation: existing?.generation ?? 0,
          branchId: existing?.branchId || request.newBranchId || request.oldBranchId || '',
          turn: existing?.turn ?? request.toTurn,
          updatedAt: new Date().toISOString(),
          ...(existing?.final === undefined ? {} : { final: existing.final }),
          rollbacks,
        }
        const outcome = await store.putSessionRollback({
          ...request,
          superseded: anchored(request.superseded, etags),
          codeChange: { ...anchored(request.codeChange, etags), fileCount: request.codeChange.fileCount },
          manifest,
        })
        return { outcome: outcome === 'new' ? 'stored' : outcome, sessionId: request.sessionId, rollbackId: request.rollbackId, rollbacks: rollbacks.length }
      }
      case 'session.archive.get': {
        const userId = userIdOf(principal)
        const request = checkedSessionArchiveGet(input)
        const owner = await store.getSessionOwnerForRead(request.sessionId)
        if (owner === undefined) fail(404, `session not found: ${request.sessionId}`)
        if (owner.userId !== userId) fail(403, 'forbidden: session archive belongs to another user')
        const manifest = await readSessionManifest(request.sessionId)
        if (manifest === undefined) fail(404, `session manifest not found: ${request.sessionId}`)
        return manifest
      }
      default:
        return fail(400, `unknown action ${action}`)
    }
  }

  return {
    version,
    health() {
      return true
    },
    async managementSnapshot(): Promise<unknown> {
      const counts = await store.snapshot()
      return {
        componentId: COMPONENT_ID, version, schemaVersion: SCHEMA_VERSION, tenant: settings.tenant,
        bodyTransport: 'obs',
        objectStorage: {
          permissions: [...storage.limits.permissions],
          maxUploadBytes: storage.limits.maxUploadBytes ?? null,
          maxAccessTtlSeconds: storage.limits.maxAccessTtlSeconds,
        },
        counts,
      }
    },
    async configure(values: Record<string, string | number | boolean>) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        return fail(400, 'invalid data-platform runtime configuration object')
      }
      const unknown = Object.keys(values).filter(key => !ALLOWED_DATA_PLATFORM_RUNTIME_KEYS.has(key))
      if (unknown.length > 0) {
        return fail(400, `unknown data-platform runtime configuration keys: ${unknown.join(', ')}`)
      }
      const nextSettings = readConfig(config, values)
      await persistDataPlatformRuntimeConfig(config.dataDir, values)
      settings = nextSettings
      return { outcome: 'configured' }
    },
    async call(value: unknown, principal?: BusinessPrincipal, _callPlugin?: CallBusinessPlugin, caller?: PluginCaller): Promise<unknown> {
      const input = object(value)
      const action = typeof input.action === 'string' ? input.action : 'unknown'
      if (!(DATA_ACCESS_PEER_ACTIONS as readonly string[]).includes(action)) {
        await store.expirePendingObjects().catch((error: unknown) => {
          logger.warn('data.server.pending-reclaim', { reason: error instanceof Error ? error.message : String(error) })
        })
      }
      return ctx.observe.run(`data.server.${action}`, {
        componentId: COMPONENT_ID, version, 'business.scope': FEATURE_ID, 'component.role': 'server', 'release.id': `${FEATURE_ID}@${version}`,
      }, async operation => {
        const result = await dispatch(input, principal, caller)
        operation.result({ outcome: (result as { outcome?: string }).outcome ?? 'ok' })
        return result
      })
    },
  }
}

export default async function dataPlatformServer(ctx: Context, config: ServerPluginConfig): Promise<void> {
  if (!config.database || !config.objectStorage) throw new Error('Shared sessions require host database and object storage capabilities')
  const database = config.database
  const shared = new SharedSessionService(
    database,
    config.objectStorage,
    fetch,
    (event, attrs) => ctx.observe.event(event, attrs),
    config.hasPeerPlugin,
  )
  await shared.initialize()
  await initializeAnalytics(analyticsSql({database}))
  const index = await createIndexService(ctx, config, shared)
  ctx.provide(COMPONENT_ID, {
    version,
    async health() { await database.query('SELECT 1'); return true },
    async managementSnapshot() {
      return { ...object(await index.managementSnapshot()), sharedSessions: { state: 'ready' }, analytics: { state: 'configured' } }
    },
    async configure(values: Record<string, string | number | boolean>) {
      return index.configure(values)
    },
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin, caller?: PluginCaller): Promise<unknown> {
      const input = object(value)
      const action = input.action
      if (typeof action === 'string' && (SHARED_ARCHIVE_ACTIONS as readonly string[]).includes(action)) return observeSharedSession(ctx.observe, version, action, () => shared.call(value, principal, caller, callPlugin))
      return index.call(value, principal, callPlugin, caller)
    },
  })
}
