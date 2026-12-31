// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import { ScmBudgetExceeded, ScmError, type ScmRequestBudget } from '@icode-teams/plugin-sdk/host/scm'
import { ScmClient } from '@icode-teams/plugin-sdk/node/scm'
import { attributionSql } from './sql-client.js'
import { initializeCodeAttributionSchema } from './schema-init.js'
import { SCHEMA_VERSION } from './schema.js'
import { CodeAttributionStore } from './sql.js'
import { ScmRegistry, loadConnections } from './scm-registry.js'
import { checkedGitAiInstallerPlatform, resolveServerGitAiInstallerConfig } from './git-ai-installer.js'
import { createPeerSessionLookup } from './peer-sessions.js'
import {
  DEFAULT_PAGE_BYTES,
  DEFAULT_THRESHOLDS,
  MAX_BLOCKS_BYTES_PER_RUN,
  MAX_DIFF_BYTES_PER_CALLER_PER_DAY,
  SCIMILARITY_ALGORITHM_VERSION,
  checkThresholdOverride,
  localRevision,
  normalizeRanges,
  pageBlocks,
  pageDiff,
  thresholdSetIdFor,
  type ClaimView,
  type SimilarityPolicy,
  type SimilarityThresholds,
} from './attribution.js'
import {
  attributionReasonOf,
  discoverAndJudgeMergedPullRequests,
  loadDiffForRead,
  locateByUrl,
  runAttributionFor,
  type AttributionDeps,
  type ObjectBodyIo,
} from './attribution-run.js'
import {
  SCAN_ACTOR_ID,
  SCAN_INTERVAL_JITTER_FRACTION,
  SCAN_INTERVAL_MS,
  runAttributionScanTick,
  scheduleAttributionScanner,
  type AttributionScanDeps,
} from './attribution-scan.js'
import {
  checkedAdoptionPut,
  checkedBlocksRequest,
  checkedCalibrationPut,
  checkedCommitPut,
  checkedDiffRequest,
  checkedLocalAssociationsPut,
  checkedPaging,
  checkedPullRequestRef,
  checkedRepositoryPut,
  cursorFor,
  fail,
  inspectUnitSchema,
  type UnitKind,
} from './ingest.js'

declare const BUNDLE_VERSION: string

export const version = typeof BUNDLE_VERSION === 'string' ? BUNDLE_VERSION : '0.0.0-dev'

const COMPONENT_ID = 'code-attribution-server'
const FEATURE_ID = 'code-attribution'

const UNIT_KINDS: Record<string, UnitKind> = {
  'adoption.put': 'adoption',
  'repository.put': 'repository',
  'commit.put': 'commit',
}

interface ServerConfig {
  tenant: string
  trustedSubject?: string
  statementTimeoutMs: number
  scmConnectionsFile?: string
  similarityThresholdsFile?: string
  gitAiInstallProfile?: string
  gitAiInstallScriptUrlDarwin?: string
  gitAiInstallScriptUrlLinux?: string
  gitAiInstallScriptUrlWin32?: string
}

const ALLOWED_RUNTIME_KEYS = new Set([
  'tenant',
  'trustedSubject',
  'statementTimeoutMs',
  'scmConnectionsFile',
  'similarityThresholdsFile',
  'similarityThresholds',
  'gitAiInstallProfile',
  'gitAiInstallScriptUrlDarwin',
  'gitAiInstallScriptUrlLinux',
  'gitAiInstallScriptUrlWin32',
])

const nonEmptyConfigString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

async function loadRuntimeConfig(dataDir: string | undefined): Promise<Record<string, unknown>> {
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
    throw new Error('invalid persisted code-attribution runtime configuration')
  }
  return parsed as Record<string, unknown>
}

async function persistRuntimeConfig(dataDir: string | undefined, values: Record<string, string | number | boolean>): Promise<void> {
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
  const tenant = nonEmptyConfigString(merged.tenant) ?? process.env.ICODE_CODE_ATTRIBUTION_TENANT ?? 'default'
  const trustedSubject = nonEmptyConfigString(secrets.trustedSubject)
    ?? nonEmptyConfigString(merged.trustedSubject)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_TRUSTED_SUBJECT)
  const timeoutRaw = merged.statementTimeoutMs ?? process.env.ICODE_CODE_ATTRIBUTION_STATEMENT_TIMEOUT_MS ?? 5_000
  const statementTimeoutMs = Number(timeoutRaw)
  const scmConnectionsFile = nonEmptyConfigString(secrets.scmConnectionsFile)
    ?? nonEmptyConfigString(merged.scmConnectionsFile)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_SCM_CONNECTIONS_FILE)
  const similarityThresholdsFile = nonEmptyConfigString(merged.similarityThresholdsFile)
    ?? nonEmptyConfigString(merged.similarityThresholds)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_SIMILARITY_THRESHOLDS)
  const gitAiInstallProfile = nonEmptyConfigString(merged.gitAiInstallProfile)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE)
  const gitAiInstallScriptUrlDarwin = nonEmptyConfigString(merged.gitAiInstallScriptUrlDarwin)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_DARWIN)
  const gitAiInstallScriptUrlLinux = nonEmptyConfigString(merged.gitAiInstallScriptUrlLinux)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX)
  const gitAiInstallScriptUrlWin32 = nonEmptyConfigString(merged.gitAiInstallScriptUrlWin32)
    ?? nonEmptyConfigString(process.env.ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_WIN32)
  return {
    tenant,
    ...(trustedSubject ? { trustedSubject } : {}),
    statementTimeoutMs,
    ...(scmConnectionsFile ? { scmConnectionsFile } : {}),
    ...(similarityThresholdsFile ? { similarityThresholdsFile } : {}),
    ...(gitAiInstallProfile ? { gitAiInstallProfile } : {}),
    ...(gitAiInstallScriptUrlDarwin ? { gitAiInstallScriptUrlDarwin } : {}),
    ...(gitAiInstallScriptUrlLinux ? { gitAiInstallScriptUrlLinux } : {}),
    ...(gitAiInstallScriptUrlWin32 ? { gitAiInstallScriptUrlWin32 } : {}),
  }
}

const object = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})

const iso = (value: unknown): string | undefined =>
  (value instanceof Date ? value.toISOString() : typeof value === 'string' && value ? value : undefined)

const checkedTimestamp = (value: unknown, field: string): string => {
  if (typeof value !== 'string' || !value || Number.isNaN(Date.parse(value))) {
    fail(400, `${field} must be a valid ISO-8601 timestamp`)
  }
  return value
}

const optionalTimestamp = (value: unknown, field: string): string | undefined => {
  if (value === undefined) return undefined
  return checkedTimestamp(value, field)
}

async function createCodeAttributionService(ctx: Context, config: ServerPluginConfig) {
  let settings = readConfig(config, await loadRuntimeConfig(config.dataDir))
  const database = config.database
  if (!database) throw new Error('Code attribution requires the host plugin database')
  const logger = ctx.logger(COMPONENT_ID)
  const store = new CodeAttributionStore({
    database,
    tenant: settings.tenant,
    logger,
    statementTimeoutMs: settings.statementTimeoutMs,
  })

  const schema = await store.probe()
  if (!schema.ok) {
    try {
      await store.close()
    } catch (closeError) {
      throw new Error(`L1 不可用：${schema.reason}（schema_version 期望 ${SCHEMA_VERSION}）；关闭连接失败：${closeError instanceof Error ? closeError.message : String(closeError)}`, { cause: closeError })
    }
    throw new Error(`L1 不可用：${schema.reason}（schema_version 期望 ${SCHEMA_VERSION}）`)
  }

  let connections = await loadConnections(settings.scmConnectionsFile)
  let registry = new ScmRegistry(connections)
  const scm = new ScmClient()

  const bodyIoFor = (targetStore: CodeAttributionStore, _signal?: AbortSignal): ObjectBodyIo => ({
    readObjectBytes: async (sha256, expectedSize) => {
      const stored = await targetStore.readVerifiedObjectBody(sha256)
      if (stored === undefined) {
        fail(409, `object-not-verified: ${sha256}`)
      }
      if (expectedSize !== undefined && expectedSize !== stored.sizeBytes) {
        fail(409, `object-size-mismatch: ${sha256}（登记 ${stored.sizeBytes}，调用方声明 ${expectedSize}）`)
      }
      const buffer = Buffer.from(stored.bodyBase64, 'base64')
      if (buffer.length !== stored.sizeBytes || createHash('sha256').update(buffer).digest('hex') !== sha256) {
        fail(409, `object-corrupted: ${sha256}`)
      }
      return buffer
    },
    writeObjectBytes: async (bytes, channel, userId) => {
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const existing = await targetStore.readVerifiedObjectBody(sha256)
      if (existing !== undefined) {
        if (existing.sizeBytes !== bytes.length) {
          fail(409, `object-size-mismatch: ${sha256}（登记 ${existing.sizeBytes}，实际 ${bytes.length}）`)
        }
        return { sha256, sizeBytes: existing.sizeBytes }
      }
      const bodyBase64 = Buffer.from(bytes).toString('base64')
      await targetStore.upsertVerifiedObject({ sha256, sizeBytes: bytes.length, channel, userId, etag: sha256, bodyBase64 })
      return { sha256, sizeBytes: bytes.length }
    },
  })
  const bodyIo = bodyIoFor(store)
  const deps: AttributionDeps = {
    store,
    objects: bodyIo,
    scm,
    registry,
    logger,
    budget: { requests: 12, durationMs: 8_000, maxPages: 3 },
  }
  const calibrationId = createHash('sha256').update(String(SCIMILARITY_ALGORITHM_VERSION)).digest('hex')
  let thresholdOverride = settings.similarityThresholdsFile
    ? checkThresholdOverride(JSON.parse(await readFile(settings.similarityThresholdsFile, 'utf8')))
    : undefined

  const similarityPolicy = async (): Promise<SimilarityPolicy> => {
    if (thresholdOverride) {
      return {
        state: 'calibrated',
        algorithmVersion: thresholdOverride.algorithmVersion,
        thresholdSetId: thresholdSetIdFor(thresholdOverride.algorithmVersion, thresholdOverride.calibrationId, thresholdOverride.thresholds),
        calibrationId: thresholdOverride.calibrationId,
        ...thresholdOverride.thresholds,
      }
    }
    const cal = await store.calibration(calibrationId)
    if (cal?.state === 'calibrated' && cal.thresholdSetId) {
      const thresholds: SimilarityThresholds = { ...DEFAULT_THRESHOLDS }
      const best = [...cal.grid]
        .sort((left, right) => left.coverageAccept - right.coverageAccept)
        .find(entry => entry.tp + entry.fp > 0 && entry.tp / (entry.tp + entry.fp) >= 0.95)
      if (best) thresholds.coverageAccept = Math.ceil(best.coverageAccept * 20) / 20
      return {
        state: 'calibrated',
        algorithmVersion: SCIMILARITY_ALGORITHM_VERSION,
        thresholdSetId: cal.thresholdSetId,
        calibrationId,
        ...thresholds,
      }
    }
    return { state: 'uncalibrated', algorithmVersion: SCIMILARITY_ALGORITHM_VERSION, ...DEFAULT_THRESHOLDS }
  }

  const similarityStatus = async (): Promise<SimilarityPolicy | { state: 'unavailable'; reason: string }> => {
    try {
      return await similarityPolicy()
    } catch (error) {
      return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
  }

  logger.info('code-attribution.server.initialized', {
    tenant: settings.tenant,
    bodyTransport: 'database',
    schema: schema.schemaVersion,
    scmConnections: connections.length,
    similarity: thresholdOverride ? 'overridden' : 'from-calibration',
  })

  const userIdOf = (principal: BusinessPrincipal | undefined): string => {
    if (principal?.subject) return principal.subject
    if (settings.trustedSubject) return settings.trustedSubject
    return fail(401, 'business identity is required：受信入口需要 ICODE_CODE_ATTRIBUTION_TRUSTED_SUBJECT 才能执行写命令')
  }

  const quarantineUnit = async (kind: UnitKind, unitSchema: string, payload: Record<string, unknown>, userId: string) => {
    const bytes = Buffer.from(JSON.stringify(payload))
    const written = await bodyIo.writeObjectBytes(bytes, `quarantine:${kind}`, userId)
    await store.registerQuarantinedUnit({ channel: kind, sha256: written.sha256 })
    logger.warn('code-attribution.ingest.unsupported-schema', { kind, schema: unitSchema, object: written.sha256 })
    return { outcome: 'unsupported' as const, schema: unitSchema, quarantinedObject: written.sha256 }
  }

  const peerSessions = createPeerSessionLookup(config.hasPeerPlugin, logger)

  const enrichFindingsBatch = async (
    findings: Array<Record<string, unknown>>,
    callPlugin: CallBusinessPlugin | undefined,
  ): Promise<Array<Record<string, unknown>>> => {
    if (!findings.length) return []
    const sessionIds = [...new Set(findings.map(row => String(row.session_id ?? '')).filter(Boolean))]
    const peer = await peerSessions.optional(callPlugin, { sessionIds })
    const metaBySessionId = new Map(peer.items.map(item => [item.sessionId, item]))
    const missingIds = sessionIds.filter(id => !metaBySessionId.has(id))
    const adoptionUserBySession = missingIds.length ? await store.adoptionUserIdsBySessions(missingIds) : new Map<string, string>()
    return findings.map(row => {
      const sid = String(row.session_id ?? '')
      const meta = metaBySessionId.get(sid)
      const declaredBy = row.declared_by_user_id === null || row.declared_by_user_id === undefined
        ? undefined
        : String(row.declared_by_user_id)
      const fallbackUser = adoptionUserBySession.get(sid)
        ?? (declaredBy && declaredBy !== SCAN_ACTOR_ID ? declaredBy : undefined)
      return {
        ...row,
        session_title: meta?.title ?? null,
        session_user_id: meta?.userId ?? fallbackUser ?? null,
      }
    })
  }

  const authorizedRepositoryKeys = async (userId: string, callPlugin: CallBusinessPlugin | undefined): Promise<string[]> => {
    const verified = new Set(await store.userEvidenceRepositoryKeys(userId))
    const registrations = await store.allCallerRepositoryRegistrations(userId)
    const unchecked = registrations.filter(row => !verified.has(row.repositoryKey))
    if (unchecked.length) {
      const peer = await peerSessions.optional(callPlugin, {
        userId,
        repositoryIdentities: unchecked.map(row => row.localIdentity),
      })
      const matched = new Set(peer.matchedIdentities)
      for (const row of unchecked) {
        if (matched.has(row.localIdentity)) verified.add(row.repositoryKey)
      }
    }
    return [...verified]
  }

  const ownedFindingSessionIds = async (
    userId: string,
    filters: { repositoryKey?: string; verdict?: string; source?: string; from?: string; to?: string },
    callPlugin: CallBusinessPlugin | undefined,
  ): Promise<string[]> => {
    const sessionIds = await store.activeFindingSessionIdsInScope(filters)
    if (!sessionIds.length) return []
    const owned = new Set<string>()
    const adoptionOwners = await store.adoptionUserIdsBySessions(sessionIds)
    for (const [sessionId, ownerId] of adoptionOwners) {
      if (ownerId === userId) owned.add(sessionId)
    }
    const peer = await peerSessions.optional(callPlugin, { sessionIds })
    for (const item of peer.items) {
      if (item.userId === userId) owned.add(item.sessionId)
    }
    return [...owned]
  }

  const hasPullRequestAccess = async (
    repositoryKey: string,
    number: number,
    userId: string,
    callPlugin: CallBusinessPlugin | undefined,
    existingPr?: Record<string, unknown>,
  ): Promise<boolean> => {
    const pr = existingPr ?? await store.getPullRequest(repositoryKey, number)
    if (pr) {
      if (pr.author_external_id !== null && pr.author_external_id !== undefined && String(pr.author_external_id) === userId) {
        return true
      }
      if (Array.isArray(pr.participant_ids) && pr.participant_ids.map(String).includes(userId)) {
        return true
      }
    }
    if (await store.hasUserLocalSessionRun(repositoryKey, number, userId)) return true
    const findingSessionIds = await store.activeFindingSessionIds(repositoryKey, number)
    if (findingSessionIds.length) {
      const peer = await peerSessions.optional(callPlugin, {
        sessionIds: findingSessionIds,
      })
      if (peer.items.some(item => item.userId === userId)) return true
    }
    const repoIdentities = await store.repositoryLocalIdentities(repositoryKey)
    const prCommits = await store.listPullRequestCommits(repositoryKey, number)
    const commitShas = prCommits.map(row => String(row.commit_sha))
    if (repoIdentities.length && commitShas.length) {
      if (await store.hasUserAdoptionForCommits(repoIdentities, commitShas, userId)) return true
      if (await store.hasUserCommitBindingForCommits(repoIdentities, commitShas, userId)) return true
    }
    const callerIdentities = await store.callerLocalIdentities(repositoryKey, userId)
    if (callerIdentities.length) {
      const peer = await peerSessions.optional(callPlugin, {
        userId,
        repositoryIdentities: callerIdentities,
      })
      if (peer.matchedIdentities.length > 0) return true
    }
    return false
  }

  const requireContentAccess = async (
    repositoryKey: string,
    number: number,
    userId: string,
    callPlugin: CallBusinessPlugin | undefined,
    existingPr?: Record<string, unknown>,
  ): Promise<void> => {
    if (await hasPullRequestAccess(repositoryKey, number, userId, callPlugin, existingPr)) return
    const connection = String((await store.repositoryByKey(repositoryKey))?.connection_id ?? 'unknown')
    try {
      await store.recordScmFetch({
        connectionId: connection,
        repositoryKey,
        number,
        durationMs: 0,
        requests: 0,
        outcome: 'forbidden',
        errorCode: 'content_forbidden',
        callerId: userId,
        resource: 'content',
      })
    } catch (error) {
      logger.warn('code-attribution.forbidden-journal-failed', { repositoryKey, reason: error instanceof Error ? error.message : String(error) })
    }
    fail(403, `content_forbidden：调用者无权访问该 MR 的归因与代码正文（repositoryKey=${repositoryKey}#${number}）`)
  }

  const readDiffPayload = async (pr: Record<string, unknown>, repositoryKey: string, number: number) => {
    const ref = pr.diff_object_ref === null || pr.diff_object_ref === undefined ? null : String(pr.diff_object_ref)
    if (ref === null) return null
    try {
      return await loadDiffForRead(deps, ref, pr.diff_size === null || pr.diff_size === undefined ? undefined : Number(pr.diff_size))
    } catch (error) {
      logger.warn('code-attribution.diff-read-failed', { repositoryKey, number, reason: error instanceof Error ? error.message : String(error) })
      return null
    }
  }

  const sessionsFor = (findings: Array<Record<string, unknown>>, userId: string) => {
    const mine = new Map<string, { sessionId: string; source: string; lines: number; files: number; title?: string }>()
    let others = 0
    let otherLines = 0
    for (const finding of findings) {
      const lines = Number(finding.line_count ?? 0)
      if (String(finding.session_user_id ?? '') !== userId) {
        others += 1
        otherLines += lines
        continue
      }
      const key = `${String(finding.session_id)}:${String(finding.source)}`
      const entry = mine.get(key) ?? {
        sessionId: String(finding.session_id),
        source: String(finding.source),
        lines: 0,
        files: 0,
        ...(finding.session_title === null || finding.session_title === undefined ? {} : { title: String(finding.session_title) }),
      }
      entry.lines += lines
      entry.files += 1
      mine.set(key, entry)
    }
    return { mine: [...mine.values()].sort((left, right) => right.lines - left.lines), others: { declarations: others, lines: otherLines } }
  }

  const claimsFor = async (
    repositoryKey: string,
    number: number,
    path: string,
    callPlugin: CallBusinessPlugin | undefined,
  ): Promise<ClaimView[]> => {
    const rawFindings = await store.currentFindings(repositoryKey, number)
    const findings = await enrichFindingsBatch(rawFindings.filter(row => String(row.path) === path), callPlugin)
    const claims: ClaimView[] = []
    for (const row of findings) {
      const ranges = Array.isArray(row.ranges) ? row.ranges as Array<[number, number]> : []
      const similarity = row.local_similarity && typeof row.local_similarity === 'object' ? row.local_similarity as Record<string, unknown> : undefined
      if (!ranges.length) {
        claims.push({
          newLine: 0,
          sessionId: String(row.session_id),
          ...(row.session_title === null || row.session_title === undefined ? {} : { sessionTitle: String(row.session_title) }),
          source: String(row.source) as 'commit' | 'local_session',
          evidenceLevel: 'file_only',
          alignment: String(row.alignment) as ClaimView['alignment'],
        })
        continue
      }
      for (const [start, end] of ranges) {
        for (let line = start; line <= end; line += 1) {
          claims.push({
            newLine: line,
            sessionId: String(row.session_id),
            ...(row.session_title === null || row.session_title === undefined ? {} : { sessionTitle: String(row.session_title) }),
            source: String(row.source) as 'commit' | 'local_session',
            evidenceLevel: String(row.evidence_level) as ClaimView['evidenceLevel'],
            alignment: String(row.alignment) as ClaimView['alignment'],
            ...(similarity === undefined ? {} : { localSimilarity: { coverage: Number(similarity.coverage ?? 0), thresholdSetId: String(similarity.thresholdSetId ?? '') } }),
          })
        }
      }
    }
    return claims
  }

  const diffPage = async (input: Record<string, unknown>, userId: string, callPlugin: CallBusinessPlugin | undefined) => {
    const ref = checkedPullRequestRef(input)
    const request = checkedDiffRequest(input)
    await requireContentAccess(ref.repositoryKey, ref.number, userId, callPlugin)
    const pr = await store.getPullRequest(ref.repositoryKey, ref.number)
    if (!pr) fail(404, `MR 不存在：${ref.repositoryKey}#${ref.number}`)
    const payload = await readDiffPayload(pr, ref.repositoryKey, ref.number)
    if (!payload) fail(400, `diff_unavailable：该 MR 的正文对象缺失或校验失败（${String(pr.diff_object_ref ?? 'none')}）`)
    const page = pageDiff(payload, {
      path: request.path,
      mode: request.mode,
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      maxBytes: request.maxBytes ?? DEFAULT_PAGE_BYTES,
    })
    const claims = await claimsFor(ref.repositoryKey, ref.number, request.path, callPlugin)
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8')
    const quota = await store.chargeContentQuota({ userId, bytes, limit: MAX_DIFF_BYTES_PER_CALLER_PER_DAY })
    if (!quota.allowed) fail(429, `正文下行超出调用者 24 小时配额（${MAX_DIFF_BYTES_PER_CALLER_PER_DAY} 字节）`)
    return { ...page, claims }
  }

  const blocksPage = async (input: Record<string, unknown>, userId: string, callPlugin: CallBusinessPlugin | undefined) => {
    const ref = checkedPullRequestRef(input)
    const request = checkedBlocksRequest(input)
    await requireContentAccess(ref.repositoryKey, ref.number, userId, callPlugin)
    if (request.purpose === 'calibration') {
      const hasCommit = await store.hasActiveCommitFinding(ref.repositoryKey, ref.number)
      if (!hasCommit) fail(400, 'calibration_sample_required：仅包含有效 commit 归因样本的 MR 允许拉取标定正文块')
    } else {
      const policy = await similarityPolicy()
      if (policy.state !== 'calibrated') fail(400, 'similarity_uncalibrated：相似度阈值尚未标定，本轮不下发正文块（标定入口仍可用）')
    }
    const pr = await store.getPullRequest(ref.repositoryKey, ref.number)
    if (!pr) fail(404, `MR 不存在：${ref.repositoryKey}#${ref.number}`)
    const payload = await readDiffPayload(pr, ref.repositoryKey, ref.number)
    if (!payload) fail(400, `diff_unavailable：该 MR 的正文对象缺失或校验失败（${String(pr.diff_object_ref ?? 'none')}）`)
    const files = await store.listPullRequestFiles(ref.repositoryKey, ref.number)
    const page = pageBlocks(payload, files.map(row => ({ path: String(row.path), ordinal: Number(row.ordinal) })), {
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      maxBytes: request.maxBytes,
    })
    const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8')
    const quota = await store.chargeContentQuota({ userId, bytes, limit: MAX_DIFF_BYTES_PER_CALLER_PER_DAY })
    if (!quota.allowed) fail(429, `正文下行超出调用者 24 小时配额（${MAX_DIFF_BYTES_PER_CALLER_PER_DAY} 字节）`)
    return { ...page, runLimitBytes: MAX_BLOCKS_BYTES_PER_RUN }
  }

  const attributionView = async (
    repositoryKey: string,
    number: number,
    userId: string,
    callPlugin: CallBusinessPlugin | undefined,
  ) => {
    const pr = await store.getPullRequest(repositoryKey, number)
    if (!pr) fail(404, `MR 不存在：${repositoryKey}#${number}`)
    await requireContentAccess(repositoryKey, number, userId, callPlugin, pr)
    const projection = await store.currentProjection(repositoryKey, number)
    const findings = await enrichFindingsBatch(await store.currentFindings(repositoryKey, number), callPlugin)
    const files = await store.listPullRequestFiles(repositoryKey, number)
    const policy = await similarityPolicy()
    const localIdentities = await store.callerLocalIdentities(repositoryKey, userId)
    const hasCommitClaim = findings.some(finding => String(finding.source) === 'commit')
    const verdict = projection === undefined ? 'undetermined' : String(projection.verdict)
    const coverageState = projection === undefined ? 'none' : String(projection.coverage_state)
    return {
      pullRequest: {
        repositoryKey,
        number,
        title: pr.title === null ? undefined : String(pr.title),
        state: pr.state === null ? undefined : String(pr.state),
        webUrl: pr.web_url === null ? undefined : String(pr.web_url),
        headRef: pr.head_ref === null ? undefined : String(pr.head_ref),
        baseRef: pr.base_ref === null ? undefined : String(pr.base_ref),
        headSha: pr.head_sha === null ? undefined : String(pr.head_sha),
        changesDigest: pr.changes_digest === null ? undefined : String(pr.changes_digest),
        updatedAt: pr.updated_at === null ? undefined : iso(pr.updated_at),
        changedFiles: pr.changed_files === null ? undefined : Number(pr.changed_files),
        diffState: String(pr.diff_state),
      },
      run: projection === undefined
        ? {
          verdict: 'undetermined',
          attributedAddedLines: 0,
          totalAddedLines: 0,
          bySource: { commit: 0, local_session: 0 },
          sourceOfTruth: 'commit',
          coverageState: 'none',
          lineCompleteness: 'unknown',
          actorState: 'unresolved',
          reasons: [] as string[],
        }
        : {
          verdict,
          attributedAddedLines: Number(projection.attributed_added_lines),
          totalAddedLines: Number(projection.total_added_lines),
          bySource: projection.by_source ?? {},
          sourceOfTruth: String(projection.source_of_truth),
          coverageState,
          lineCompleteness: String(projection.line_completeness),
          actorState: String(projection.actor_state),
          reasons: Array.isArray(projection.reasons) ? projection.reasons : [],
          supersededReason: projection.superseded_reason ?? undefined,
        },
      files: files.map(row => ({
        path: String(row.path),
        changeKind: String(row.change_kind),
        additions: Number(row.additions),
        deletions: Number(row.deletions),
        binary: Boolean(row.is_binary),
        addedRanges: Array.isArray(row.added_ranges) ? row.added_ranges : [],
        attributedLines: findings
          .filter(finding => String(finding.path) === String(row.path))
          .reduce((sum, finding) => sum + Number(finding.line_count ?? 0), 0),
      })),
      sessions: sessionsFor(findings, userId),
      similarityPolicy: policy.state === 'calibrated' ? policy : { state: policy.state, algorithmVersion: policy.algorithmVersion },
      precondition: {
        hasCommitClaim,
        verdict: verdict as 'caused' | 'partially_caused' | 'not_caused' | 'undetermined',
        coverageState,
        eligible: !hasCommitClaim && verdict === 'undetermined',
      },
      candidateLocalIdentities: localIdentities,
    }
  }

  const repositoryListFilters = (input: Record<string, unknown>) => {
    const from = optionalTimestamp(input.from, 'from')
    const to = optionalTimestamp(input.to, 'to')
    return {
      ...(typeof input.repositoryKey === 'string' ? { repositoryKey: input.repositoryKey } : {}),
      ...(typeof input.verdict === 'string' ? { verdict: input.verdict } : {}),
      ...(typeof input.source === 'string' ? { source: input.source } : {}),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
    }
  }

  const attributionList = async (
    filters: { repositoryKey?: string; verdict?: string; source?: string; from?: string; to?: string },
    limit: number,
    offset: number,
    userId: string,
    callPlugin: CallBusinessPlugin | undefined,
  ) => {
    const [verifiedRepoKeys, ownedSessionIds] = await Promise.all([
      authorizedRepositoryKeys(userId, callPlugin),
      ownedFindingSessionIds(userId, filters, callPlugin),
    ])
    const rows = await store.listAttributionCurrent({
      userId,
      authorizedRepositoryKeys: verifiedRepoKeys,
      ownedSessionIds,
      limit,
      offset,
      ...filters,
    })
    if (!rows.length) return []
    const perRowData = await Promise.all(rows.map(async row => {
      const repositoryKey = String(row.repository_key)
      const number = Number(row.number)
      const [findings, files] = await Promise.all([
        store.currentFindings(repositoryKey, number),
        store.listPullRequestFiles(repositoryKey, number),
      ])
      return { row, repositoryKey, number, findings, files }
    }))
    const allRawFindings = perRowData.flatMap(entry => entry.findings)
    const enrichedAll = await enrichFindingsBatch(allRawFindings, callPlugin)
    let cursor = 0
    return perRowData.map(entry => {
      const enriched = enrichedAll.slice(cursor, cursor + entry.findings.length)
      cursor += entry.findings.length
      const { row, repositoryKey, number, files } = entry
      return {
        repositoryKey,
        number,
        verdict: String(row.verdict),
        attributedAddedLines: Number(row.attributed_added_lines),
        totalAddedLines: Number(row.total_added_lines),
        bySource: row.by_source ?? {},
        sourceOfTruth: String(row.source_of_truth),
        lineCompleteness: String(row.line_completeness),
        coverageState: String(row.coverage_state),
        reasons: Array.isArray(row.reasons) ? row.reasons : [],
        ...(row.title === null ? {} : { title: String(row.title) }),
        ...(row.web_url === null ? {} : { webUrl: String(row.web_url) }),
        ...(row.head_ref === null ? {} : { headRef: String(row.head_ref) }),
        ...(row.base_ref === null ? {} : { baseRef: String(row.base_ref) }),
        ...(row.head_sha === null ? {} : { headSha: String(row.head_sha) }),
        ...(row.pr_updated_at === null ? {} : { updatedAt: iso(row.pr_updated_at) }),
        sessionCount: sessionsFor(enriched, userId).mine.length,
        attributedFiles: new Set(enriched.filter(finding => Number(finding.line_count ?? 0) > 0).map(finding => String(finding.path))).size,
        totalFiles: files.length,
        excludedFiles: Number(row.excluded_files ?? 0),
        hasCommitClaim: enriched.some(finding => String(finding.source) === 'commit'),
      }
    })
  }

  const runBoundedSweep = async (
    input: { userId: string; windowDays: number; limit: number; repositoryKeys?: string[]; budgetMs: number },
    callPlugin: CallBusinessPlugin | undefined,
  ) => {
    const startedAt = Date.now()
    let examined = 0
    let computed = 0
    let discovered = 0
    const skipped: Array<{ number: number; reason: string }> = []
    const reasons: string[] = []
    const processed = new Set<string>()
    const verifiedRepoKeys = await authorizedRepositoryKeys(input.userId, callPlugin)
    const scopedRepoKeys = input.repositoryKeys === undefined
      ? verifiedRepoKeys
      : verifiedRepoKeys.filter(key => input.repositoryKeys!.includes(key))
    if (!scopedRepoKeys.length) {
      return { discovered: 0, examined: 0, computed: 0, remaining: 0, skipped: [], reasons: [] }
    }
    const discoveryBudget: ScmRequestBudget = { requests: deps.budget.requests, deadlineMs: startedAt + deps.budget.durationMs }
    let undiscoveredRepositories = 0
    let truncatedRepositories = 0
    const repositories = await store.callerRepositoryKeys({
      userId: input.userId,
      limit: input.limit,
      repositoryKeys: scopedRepoKeys,
    })
    for (let index = 0; index < repositories.length; index += 1) {
      const repository = repositories[index]!
      if (Date.now() - startedAt > input.budgetMs || discoveryBudget.requests <= 0 || Date.now() > discoveryBudget.deadlineMs) {
        undiscoveredRepositories = repositories.length - index
        break
      }
      const connection = registry.byId(repository.connectionId)
      if (!connection) {
        reasons.push('repository_unmapped')
        continue
      }
      try {
        const outcome = await discoverAndJudgeMergedPullRequests(deps, {
          repositoryKey: repository.repositoryKey,
          connection,
          apiPath: repository.apiPath,
          updatedAfter: new Date(Date.now() - connection.syncWindowDays * 86_400_000),
          userId: input.userId,
          budget: discoveryBudget,
          wallDeadlineMs: startedAt + input.budgetMs,
        })
        examined += outcome.examined
        computed += outcome.computed
        discovered += outcome.discovered
        skipped.push(...outcome.skipped)
        reasons.push(...outcome.isolated.map(item => item.reason))
        if (outcome.truncated) truncatedRepositories += 1
        for (const number of outcome.considered) processed.add(`${repository.repositoryKey}#${number}`)
      } catch (error) {
        if (error instanceof ScmBudgetExceeded) {
          undiscoveredRepositories = repositories.length - index
          break
        }
        reasons.push(error instanceof ScmError ? error.code : 'scm_unavailable')
      }
    }
    const candidates = await store.sweepCandidates({
      userId: input.userId,
      windowDays: input.windowDays,
      limit: input.limit + 1,
      repositoryKeys: scopedRepoKeys,
    })
    for (const candidate of candidates.slice(0, input.limit)) {
      const identity = `${candidate.repositoryKey}#${candidate.number}`
      if (processed.has(identity)) continue
      processed.add(identity)
      examined += 1
      if (Date.now() - startedAt > input.budgetMs) {
        skipped.push({ number: candidate.number, reason: 'budget_exceeded' })
        continue
      }
      try {
        const result = await runAttributionFor(deps, { repositoryKey: candidate.repositoryKey, number: candidate.number, userId: input.userId, refresh: false })
        if (result.outcome === 'stored') computed += 1
      } catch (error) {
        skipped.push({ number: candidate.number, reason: error instanceof ScmError ? error.code : 'scm_unavailable' })
      }
    }
    const remaining = Math.max(0, candidates.length - input.limit)
      + skipped.filter(item => item.reason === 'budget_exceeded').length
      + undiscoveredRepositories
      + truncatedRepositories
    return { discovered, examined, computed, remaining, skipped, reasons: [...new Set(reasons)] }
  }

  let scannerState: 'idle' | 'running' | 'not-holder' = 'idle'
  let scannerLastTickAt: string | undefined
  let scannerLastLease: 'holder' | 'not-holder' | undefined
  const scannerController = new AbortController()
  const scannerStore = new CodeAttributionStore({
    database,
    tenant: settings.tenant,
    logger,
    statementTimeoutMs: settings.statementTimeoutMs,
    signal: scannerController.signal,
  })
  const scanDeps: AttributionScanDeps = {
    ...deps,
    store: scannerStore,
    objects: bodyIoFor(scannerStore, scannerController.signal),
    signal: scannerController.signal,
    observe: ctx.observe,
  }

  const runScannerTick = async (): Promise<void> => {
    if (scannerController.signal.aborted) return
    scannerState = 'running'
    try {
      const result = await runAttributionScanTick(scanDeps, {
        componentId: COMPONENT_ID,
        version,
        leaseHolder: `${COMPONENT_ID}:${randomUUID()}`,
      })
      if (result.outcome === 'not-holder') scannerLastLease = 'not-holder'
      else if (result.outcome !== 'error' && result.outcome !== 'cancelled') scannerLastLease = 'holder'
      if (result.outcome === 'not-holder') scannerState = 'not-holder'
    } catch (error) {
      if (scannerController.signal.aborted) throw error
      logger.error('code-attribution.scan.tick-crashed', { reason: error instanceof Error ? error.message : String(error) })
    } finally {
      if (scannerState === 'running') scannerState = 'idle'
      scannerLastTickAt = new Date().toISOString()
    }
  }

  const scanner = scheduleAttributionScanner({
    controller: scannerController,
    run: runScannerTick,
    onError: error => logger.error('code-attribution.scan.lifecycle-failed', { reason: error instanceof Error ? error.message : String(error) }),
    dispose: async () => {
      const results = await Promise.allSettled([scannerStore.close(), store.close()])
      const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'code-attribution connection cleanup failed')
    },
  })
  ctx.effect(() => () => scanner.close())
  logger.info('code-attribution.scan.scheduled', { intervalMs: SCAN_INTERVAL_MS, jitterFraction: SCAN_INTERVAL_JITTER_FRACTION })

  const gitAiInstallerEnvironment = (): Readonly<Record<string, string | undefined>> => ({
    ...process.env,
    ...(settings.gitAiInstallProfile ? { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_PROFILE: settings.gitAiInstallProfile } : {}),
    ...(settings.gitAiInstallScriptUrlDarwin ? { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_DARWIN: settings.gitAiInstallScriptUrlDarwin } : {}),
    ...(settings.gitAiInstallScriptUrlLinux ? { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_LINUX: settings.gitAiInstallScriptUrlLinux } : {}),
    ...(settings.gitAiInstallScriptUrlWin32 ? { ICODE_CODE_ATTRIBUTION_GIT_AI_INSTALL_SCRIPT_URL_WIN32: settings.gitAiInstallScriptUrlWin32 } : {}),
  })

  const dispatch = async (
    input: Record<string, unknown>,
    principal: BusinessPrincipal | undefined,
    callPlugin?: CallBusinessPlugin,
    _caller?: PluginCaller,
  ): Promise<unknown> => {
    const action = typeof input.action === 'string' ? input.action : fail(400, 'action is required')
    const unitKind = UNIT_KINDS[action]
    if (unitKind !== undefined) {
      const declared = inspectUnitSchema(input.schema, unitKind)
      if (!declared.supported) return await quarantineUnit(unitKind, declared.schema, input, userIdOf(principal))
    }
    switch (action) {
      case 'status': {
        const probe = await store.probe()
        const policy = await similarityStatus()
        const scmStatus = await store.scmStatus().catch((error: unknown) => {
          logger.warn('code-attribution.scm.status-unavailable', { reason: error instanceof Error ? error.message : String(error) })
          return { pulls: 0, runs: 0, lastFetchAt: null, lastError: null }
        })
        const scanCounts = await store.scanStateCounts().catch((error: unknown) => {
          logger.warn('code-attribution.scan.counts-unavailable', { reason: error instanceof Error ? error.message : String(error) })
          return undefined
        })
        return {
          outcome: 'ok',
          componentId: COMPONENT_ID,
          schemaVersion: SCHEMA_VERSION,
          tenant: settings.tenant,
          l1: probe.ok ? 'ready' : 'unreachable',
          bodyTransport: 'database',
          trustedSubjectConfigured: settings.trustedSubject !== undefined,
          scm: {
            state: connections.length ? 'ready' : 'unconfigured',
            connections: connections.length,
            pulls: scmStatus.pulls,
            runs: scmStatus.runs,
            ...(scmStatus.lastFetchAt === null ? {} : { lastFetchAt: scmStatus.lastFetchAt }),
            ...(scmStatus.lastError === null ? {} : { lastError: scmStatus.lastError }),
          },
          similarity: {
            state: policy.state,
            ...('thresholdSetId' in policy && policy.thresholdSetId !== undefined ? { thresholdSetId: policy.thresholdSetId } : {}),
            ...('reason' in policy ? { reason: policy.reason } : {}),
            ...(thresholdOverride ? { source: 'deployment-override' as const } : {}),
          },
          scanner: {
            state: scannerState,
            ...(scanCounts === undefined ? {} : {
              activeItems: scanCounts.active,
              quietItems: scanCounts.quiet,
              parkedItems: scanCounts.parked,
              blockedItems: scanCounts.blocked,
            }),
            ...(scannerLastTickAt === undefined ? {} : { lastTickAt: scannerLastTickAt }),
          },
          maintenance: scannerLastLease ?? null,
        }
      }
      case 'adoption.put': {
        const userId = userIdOf(principal)
        const request = checkedAdoptionPut(input, userId)
        const result = await store.putAdoption(request)
        if (result.outcome === 'new' && request.items.length) {
          const repositoryKey = await store.repositoryKeyOfIdentity(request.repositoryIdentity)
          if (repositoryKey !== undefined) {
            await store.activateScanState(repositoryKey).catch((error: unknown) => {
              logger.warn('code-attribution.scan.enqueue-failed', { reason: error instanceof Error ? error.message : String(error) })
            })
          }
        }
        return {
          outcome: result.outcome === 'new' ? 'stored' : result.outcome,
          items: result.items,
          adoptedLines: result.adoptedLines,
          unmatchedFiles: request.totals.unmatchedStagedFiles,
        }
      }
      case 'adoptions.list': {
        const userId = userIdOf(principal)
        const { limit, offset } = checkedPaging(input)
        const rows = await store.listAdoptions({
          userId,
          limit,
          offset,
          ...(typeof input.repositoryIdentity === 'string' ? { repositoryIdentity: input.repositoryIdentity } : {}),
          ...(typeof input.commitSha === 'string' ? { commitSha: input.commitSha } : {}),
          ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
        })
        const items = rows.map(row => ({
          repositoryIdentity: String(row.repository_identity),
          commitSha: String(row.commit_sha),
          path: String(row.path),
          sessionId: String(row.session_id),
          ...(row.turn_id ? { turnId: String(row.turn_id) } : {}),
          match: String(row.match_kind),
          evidenceQuality: String(row.evidence_quality),
          adoptedLines: Number(row.adopted_lines),
          ...(row.diff_added_lines === null ? {} : { diffAddedLines: Number(row.diff_added_lines) }),
          observedAt: iso(row.observed_at) ?? '',
        }))
        const next = cursorFor(offset + rows.length)
        return { items, ...(rows.length === limit && next !== undefined ? { nextCursor: next } : {}) }
      }
      case 'repository.put': {
        const userId = userIdOf(principal)
        const request = checkedRepositoryPut(input)
        let resolution: 'resolved' | 'unmapped' | 'ambiguous' = 'unmapped'
        let repositoryKey = ''
        let connectionId = ''
        try {
          const connection = registry.route(request.remote.host)
          repositoryKey = registry.repositoryKey(connection, request.remote)
          connectionId = connection.id
          resolution = 'resolved'
        } catch (error) {
          if (error instanceof ScmError && error.code === 'ambiguous_connection') resolution = 'ambiguous'
          else if (!(error instanceof ScmError)) throw error
        }
        const outcome = await store.putRepository({
          localIdentity: request.repositoryIdentity,
          userId,
          repositoryKey,
          resolution,
          provider: resolution === 'resolved' ? registry.byId(connectionId)!.provider : 'unknown',
          connectionId,
          host: request.remote.host,
          apiPath: request.remote.path,
          observedAt: request.observedAt,
        })
        return {
          outcome: outcome === 'new' ? 'stored' : outcome,
          resolution,
          ...(resolution === 'resolved' ? { repositoryKey } : {}),
          ...(resolution === 'ambiguous' ? { reason: 'ambiguous_connection' } : {}),
          ...(resolution === 'unmapped' ? { reason: 'repository_unmapped' } : {}),
        }
      }
      case 'commit.put': {
        const userId = userIdOf(principal)
        const request = checkedCommitPut(input)
        const outcome = await store.putCommit({ ...request, userId })
        return { outcome: outcome === 'new' ? 'stored' : outcome, observed: true }
      }
      case 'attribution.run': {
        const userId = userIdOf(principal)
        const ref = checkedPullRequestRef(input)
        const refresh = input.refresh === true
        if (!refresh) {
          const existing = await store.getPullRequest(ref.repositoryKey, ref.number)
          if (existing) await requireContentAccess(ref.repositoryKey, ref.number, userId, callPlugin, existing)
        }
        const result = await runAttributionFor(deps, { repositoryKey: ref.repositoryKey, number: ref.number, userId, refresh })
        const storedPr = await store.getPullRequest(ref.repositoryKey, ref.number)
        if (storedPr) await requireContentAccess(ref.repositoryKey, ref.number, userId, callPlugin, storedPr)
        return {
          outcome: result.outcome,
          revision: result.revision,
          verdict: result.verdict,
          totals: result.totals,
          sessions: result.sessions,
          reasons: result.reasons,
          coverageState: result.coverageState,
          lineCompleteness: result.lineCompleteness,
          scmRequests: result.requests,
          source: 'commit',
        }
      }
      case 'attribution.locate': {
        const userId = userIdOf(principal)
        const url = typeof input.url === 'string' && input.url ? input.url : fail(400, 'url is required')
        let located: { repositoryKey: string; number: number; run: Awaited<ReturnType<typeof runAttributionFor>> }
        try {
          located = await locateByUrl(deps, { url, userId })
        } catch (error) {
          const reason = attributionReasonOf(error)
          try {
            await store.recordScmFetch({
              connectionId: error instanceof ScmError && error.code === 'ambiguous_connection' ? 'ambiguous' : 'unresolved',
              durationMs: 0,
              requests: 0,
              outcome: 'failed',
              errorCode: reason,
              callerId: userId,
              resource: 'locate',
            })
          } catch (journalError) {
            logger.warn('code-attribution.locate-journal-failed', { reason: journalError instanceof Error ? journalError.message : String(journalError) })
          }
          return {
            outcome: 'undetermined',
            repositoryKey: null,
            number: null,
            reasons: [reason],
            pullRequest: null,
            run: {
              verdict: 'undetermined',
              attributedAddedLines: 0,
              totalAddedLines: 0,
              bySource: { commit: 0, local_session: 0 },
              sourceOfTruth: 'commit',
              coverageState: 'none',
              lineCompleteness: 'unknown',
              actorState: 'unresolved',
              reasons: [reason],
            },
            files: [],
            sessions: { mine: [], others: { declarations: 0, lines: 0 } },
            similarityPolicy: await similarityPolicy(),
            precondition: { hasCommitClaim: false, verdict: 'undetermined', coverageState: 'none', eligible: false },
            candidateLocalIdentities: [],
          }
        }
        const pr = await store.getPullRequest(located.repositoryKey, located.number)
        if (!pr) {
          return {
            outcome: 'undetermined',
            repositoryKey: located.repositoryKey,
            number: located.number,
            reasons: located.run.reasons,
            pullRequest: null,
            run: {
              verdict: 'undetermined',
              attributedAddedLines: 0,
              totalAddedLines: 0,
              bySource: { commit: 0, local_session: 0 },
              sourceOfTruth: 'commit',
              coverageState: 'none',
              lineCompleteness: 'unknown',
              actorState: 'unresolved',
              reasons: located.run.reasons,
            },
            files: [],
            sessions: { mine: [], others: { declarations: 0, lines: 0 } },
            similarityPolicy: await similarityPolicy(),
            precondition: { hasCommitClaim: false, verdict: 'undetermined', coverageState: 'none', eligible: false },
            candidateLocalIdentities: [],
          }
        }
        const view = await attributionView(located.repositoryKey, located.number, userId, callPlugin)
        return {
          outcome: located.run.outcome,
          repositoryKey: located.repositoryKey,
          number: located.number,
          ...view,
          reasons: located.run.reasons,
        }
      }
      case 'attribution.get': {
        const userId = userIdOf(principal)
        const ref = checkedPullRequestRef(input)
        const view = await attributionView(ref.repositoryKey, ref.number, userId, callPlugin)
        return { outcome: 'ok', ...view }
      }
      case 'attribution.list': {
        const userId = userIdOf(principal)
        const { limit, offset } = checkedPaging(input)
        const items = await attributionList(repositoryListFilters(input), limit, offset, userId, callPlugin)
        const next = cursorFor(offset + items.length)
        return {
          outcome: 'ok',
          repositoryAuthority: registry.connectionIds,
          items,
          ...(items.length === limit && next !== undefined ? { nextCursor: next } : {}),
        }
      }
      case 'attribution.refresh': {
        const userId = userIdOf(principal)
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(input.limit, 20)) : 10
        const windowDays = typeof input.windowDays === 'number' ? Math.max(1, Math.min(input.windowDays, 365)) : 90
        const budgetMs = typeof input.budgetMs === 'number' ? Math.max(1_000, Math.min(input.budgetMs, 20_000)) : 15_000
        const filters = repositoryListFilters(input)
        const sweep = await runBoundedSweep({
          userId,
          windowDays,
          limit,
          budgetMs,
          ...(filters.repositoryKey === undefined ? {} : { repositoryKeys: [filters.repositoryKey] }),
        }, callPlugin)
        const items = await attributionList(filters, limit, 0, userId, callPlugin)
        const next = cursorFor(items.length)
        return {
          outcome: 'ok',
          repositoryAuthority: registry.connectionIds,
          items,
          ...(items.length === limit && next !== undefined ? { nextCursor: next } : {}),
          sweep: {
            discovered: sweep.discovered,
            examined: sweep.examined,
            computed: sweep.computed,
            remaining: sweep.remaining,
            skipped: sweep.skipped,
          },
        }
      }
      case 'attribution.sweep': {
        const userId = userIdOf(principal)
        const windowDays = typeof input.windowDays === 'number' ? Math.max(1, Math.min(input.windowDays, 365)) : 90
        const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(input.limit, 20)) : 10
        const repositoryKeys = Array.isArray(input.repositoryKeys)
          ? input.repositoryKeys.filter((key): key is string => typeof key === 'string')
          : undefined
        const budgetMs = typeof input.budgetMs === 'number' ? Math.max(1_000, Math.min(input.budgetMs, 20_000)) : 15_000
        const sweep = await runBoundedSweep({
          userId,
          windowDays,
          limit,
          ...(repositoryKeys === undefined ? {} : { repositoryKeys }),
          budgetMs,
        }, callPlugin)
        return {
          outcome: 'ok',
          discovered: sweep.discovered,
          examined: sweep.examined,
          computed: sweep.computed,
          remaining: sweep.remaining,
          skipped: sweep.skipped,
          reasons: sweep.reasons,
        }
      }
      case 'attribution.diff': return await diffPage(input, userIdOf(principal), callPlugin)
      case 'attribution.blocks': return await blocksPage(input, userIdOf(principal), callPlugin)
      case 'attribution.calibrationSamples': {
        const userId = userIdOf(principal)
        const { limit, offset } = checkedPaging(input)
        const verifiedRepoKeys = await authorizedRepositoryKeys(userId, callPlugin)
        const rows = await store.calibrationSamples({ userId, repositoryKeys: verifiedRepoKeys, limit, offset })
        const next = cursorFor(offset + rows.length)
        return {
          outcome: 'ok',
          similarityPolicy: await similarityPolicy(),
          items: rows.map(row => ({
            repositoryKey: String(row.repository_key),
            number: Number(row.number),
            headSha: row.head_sha === null ? undefined : String(row.head_sha),
            changesDigest: row.changes_digest === null ? undefined : String(row.changes_digest),
            verdict: String(row.verdict),
            coverageState: String(row.coverage_state),
            sessionIds: [...new Set((Array.isArray(row.claims) ? row.claims as Array<Record<string, unknown>> : []).map(claim => String(claim.sessionId)))],
            claimedRanges: (Array.isArray(row.claims) ? row.claims as Array<Record<string, unknown>> : []).map(claim => ({ path: String(claim.path), ranges: claim.ranges })),
          })),
          ...(rows.length === limit && next !== undefined ? { nextCursor: next } : {}),
        }
      }
      case 'similarityCalibration.put': {
        const userId = userIdOf(principal)
        const request = checkedCalibrationPut(input)
        if (request.algorithmVersion !== SCIMILARITY_ALGORITHM_VERSION) {
          fail(400, `algorithmVersion 与当前算法版本不一致：${request.algorithmVersion} != ${SCIMILARITY_ALGORITHM_VERSION}`)
        }
        const verifiedRepoKeys = await authorizedRepositoryKeys(userId, callPlugin)
        const eligibleSamples = await store.calibrationSamples({ userId, repositoryKeys: verifiedRepoKeys, limit: 1, offset: 0 })
        if (!verifiedRepoKeys.length || !eligibleSamples.length) {
          fail(403, 'calibration_forbidden：调用者在该租户下没有已验证仓库的可用标定样本')
        }
        const result = await store.accumulateCalibration({
          calibrationId,
          algorithmVersion: request.algorithmVersion,
          contributor: userId,
          grid: request.thresholdGrid,
          samples: request.samples,
        })
        return {
          outcome: 'stored',
          accumulated: result.accumulated,
          state: result.state,
          contributors: result.contributors,
          thresholdSetId: (await store.calibration(calibrationId))?.thresholdSetId ?? null,
        }
      }
      case 'localAssociations.put': {
        const userId = userIdOf(principal)
        const request = checkedLocalAssociationsPut(input)
        const policy = await similarityPolicy()
        if (policy.state !== 'calibrated' || policy.thresholdSetId === undefined) {
          fail(400, 'similarity_uncalibrated：服务端未标定阈值，不接受本地判据上报')
        }
        if (request.algorithmVersion !== policy.algorithmVersion || request.thresholdSetId !== policy.thresholdSetId) {
          fail(400, 'policy_mismatch：上报的阈值集与当前下发的不一致')
        }
        const pr = await store.getPullRequest(request.repositoryKey, request.number)
        if (!pr) fail(409, `MR 不存在或尚未取数：${request.repositoryKey}#${request.number}`)
        if (String(pr.head_sha ?? '') !== request.headSha || String(pr.changes_digest ?? '') !== request.changesDigest) {
          fail(409, 'MR 版本已变化（headSha/changesDigest 不一致）：请重新补统计')
        }
        const files = await store.listPullRequestFiles(request.repositoryKey, request.number)
        const byPath = new Map(files.map(row => [String(row.path), row]))
        for (const association of request.associations) {
          const file = byPath.get(association.path)
          if (!file) fail(400, `associations 指向的路径不在该 MR 的变更文件里：${association.path}`)
          const allowed = normalizeRanges((Array.isArray(file.added_ranges) ? file.added_ranges : []) as Array<[number, number]>)
          for (const [start, end] of association.mrRanges) {
            if (!allowed.some(([from, to]) => start >= from && end <= to)) {
              fail(400, `mrRanges 不在该文件 added_ranges 内：${association.path} [${start},${end}]`)
            }
          }
        }
        const sessionsById = await peerSessions.requireSessions(callPlugin, request.associations.map(association => association.sessionId))
        const identities = await store.repositoryLocalIdentities(request.repositoryKey)
        for (const association of request.associations) {
          const meta = sessionsById.get(association.sessionId)
          if (!meta) fail(400, `会话不存在或不属于调用者：${association.sessionId}`)
          if (meta.userId !== userId) fail(400, `会话不属于调用者：${association.sessionId}`)
          if (!meta.repositoryIdentities.some(identity => identities.includes(identity))) {
            fail(400, `会话的 repositoryIdentities 未映射到该仓库：${association.sessionId}`)
          }
        }
        const accepted = request.associations.filter(association => association.band === 'accepted')
        if (!accepted.length) fail(400, 'associations 至少需要一条 accepted 声明：没有强相关会话时应当「取消归因」')
        const revision = localRevision({
          headSha: request.headSha,
          changesDigest: request.changesDigest,
          thresholdSetId: request.thresholdSetId,
          associations: accepted,
        })
        const totalAdded = files.filter(row => !row.is_binary).reduce((sum, row) => sum + Number(row.additions), 0)
        const findings = accepted.map(association => ({
          sessionId: association.sessionId,
          path: association.path,
          turnId: association.turnId ?? null,
          operation: association.operation ?? null,
          ranges: normalizeRanges(association.mrRanges),
          lineCount: association.mrLines,
          evidenceLevel: association.coverage >= 1 ? 'line_exact' : 'line_derived',
          evidenceQuality: association.coverage >= 1 ? 'exact' : 'derived',
          coverage: association.coverage,
          scope: association.sessionBlock.scope,
        }))
        const attributed = findings.reduce((sum, finding) => sum + finding.lineCount, 0)
        const written = await store.writeLocalAssociations({
          repositoryKey: request.repositoryKey,
          number: request.number,
          revision,
          userId,
          headSha: request.headSha,
          changesDigest: request.changesDigest,
          thresholdSetId: request.thresholdSetId,
          summary: request.summary,
          findings,
          totalAddedLines: totalAdded,
          verdict: attributed >= totalAdded && totalAdded > 0 ? 'caused' : 'partially_caused',
        })
        if ('conflict' in written) fail(409, 'commit_judgment_exists：该 MR 已有 sha 判据，本地补录不再接受（不重试、请刷新）')
        const projection = await store.currentProjection(request.repositoryKey, request.number)
        return {
          outcome: written.outcome === 'new' ? 'stored' : written.outcome,
          sessions: request.summary.sessions,
          lines: request.summary.lines,
          verdict: projection === undefined ? 'undetermined' : String(projection.verdict),
          superseded: written.superseded,
          source: 'local_session',
          revision,
        }
      }
      case 'stats.attribution': {
        const userId = userIdOf(principal)
        const from = checkedTimestamp(input.from, 'from')
        const to = checkedTimestamp(input.to, 'to')
        const [verifiedRepoKeys, ownedSessionIds] = await Promise.all([
          authorizedRepositoryKeys(userId, callPlugin),
          ownedFindingSessionIds(userId, { from, to }, callPlugin),
        ])
        const rows = await store.statsAttribution({
          from,
          to,
          userId,
          authorizedRepositoryKeys: verifiedRepoKeys,
          ownedSessionIds,
        })
        return {
          from,
          to,
          items: rows.map(row => ({
            bucket: String(row.bucket),
            mrs: Number(row.mrs),
            caused: Number(row.caused),
            partiallyCaused: Number(row.partially_caused),
            notCaused: Number(row.not_caused),
            undetermined: Number(row.undetermined),
            attributedLines: Number(row.attributed_lines),
            totalLines: Number(row.total_lines),
            commitLines: Number(row.commit_lines),
            localLines: Number(row.local_lines),
            localMrs: Number(row.local_mrs),
            supersededByCommit: Number(row.superseded_by_commit),
          })),
        }
      }
      case 'gitAi.installer': {
        if (!principal?.subject) fail(401, 'business identity is required：读取 Git AI 安装脚本配置需要已认证主体')
        const platform = checkedGitAiInstallerPlatform(input.platform)
        const installerConfig = resolveServerGitAiInstallerConfig(platform, gitAiInstallerEnvironment())
        return { outcome: 'ok', ...installerConfig }
      }
      default:
        return fail(400, `unknown action ${action}`)
    }
  }

  return {
    version,
    async health() {
      await database.query('SELECT 1')
      return true
    },
    async managementSnapshot(): Promise<unknown> {
      const counts = await store.snapshot()
      return {
        componentId: COMPONENT_ID,
        version,
        schemaVersion: SCHEMA_VERSION,
        tenant: settings.tenant,
        bodyTransport: 'database',
        counts,
      }
    },
    async configure(values: Record<string, string | number | boolean>) {
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        return fail(400, 'invalid code-attribution runtime configuration object')
      }
      const unknown = Object.keys(values).filter(key => !ALLOWED_RUNTIME_KEYS.has(key))
      if (unknown.length > 0) {
        return fail(400, `unknown code-attribution runtime configuration keys: ${unknown.join(', ')}`)
      }
      const nextSettings = readConfig(config, values)
      const nextConnections = nextSettings.scmConnectionsFile !== settings.scmConnectionsFile
        ? await loadConnections(nextSettings.scmConnectionsFile)
        : connections
      const nextThresholdOverride = nextSettings.similarityThresholdsFile !== settings.similarityThresholdsFile
        ? (nextSettings.similarityThresholdsFile
          ? checkThresholdOverride(JSON.parse(await readFile(nextSettings.similarityThresholdsFile, 'utf8')))
          : undefined)
        : thresholdOverride
      await persistRuntimeConfig(config.dataDir, values)
      settings = nextSettings
      connections = nextConnections
      registry = new ScmRegistry(connections)
      deps.registry = registry
      scanDeps.registry = registry
      thresholdOverride = nextThresholdOverride
      return { outcome: 'configured' }
    },
    async call(value: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin, caller?: PluginCaller): Promise<unknown> {
      const input = object(value)
      const action = typeof input.action === 'string' ? input.action : 'unknown'
      await store.expirePendingObjects().catch((error: unknown) => {
        logger.warn('code-attribution.server.pending-reclaim', { reason: error instanceof Error ? error.message : String(error) })
      })
      return ctx.observe.run(`code-attribution.server.${action}`, {
        componentId: COMPONENT_ID,
        version,
        'business.scope': FEATURE_ID,
        'component.role': 'server',
        'release.id': `${FEATURE_ID}@${version}`,
      }, async operation => {
        const result = await dispatch(input, principal, callPlugin, caller)
        const record = result && typeof result === 'object' ? result as Record<string, unknown> : {}
        operation.result({
          outcome: typeof record.outcome === 'string' ? record.outcome : 'ok',
          ...(action === 'gitAi.installer' && typeof record.available === 'boolean' ? { available: record.available } : {}),
        })
        return result
      })
    },
  }
}

export default async function codeAttributionServer(ctx: Context, config: ServerPluginConfig): Promise<void> {
  if (!config.database) {
    throw new Error('Code attribution server requires host database capability')
  }
  await initializeCodeAttributionSchema(attributionSql({ database: config.database }))
  const service = await createCodeAttributionService(ctx, config)
  ctx.provide(COMPONENT_ID, service)
}
