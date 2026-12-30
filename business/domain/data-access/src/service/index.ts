// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { GroupDataScope, VisibleGroupsResult } from '@icode-teams/plugin-sdk/foundation/team-groups'
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import type { BusinessPrincipal, CallBusinessPlugin, PluginCaller, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import {
  checkedDataAccessRequest, type DataAccessFilters, type DataFreshness, type DataProduct, type DataRecordBody,
  type SessionTreeChild, type SessionTreeNode,
} from '../contract.js'
import {
  CODEX_ROLLOUT_SOURCE_FORMAT, extractCodexFirstUserInputFromPrefix, isCodexInjectedUserContext, parseSessionObjectBytes,
} from '@icode-teams/internal-session-ui/codex-rollout'
import { createDataPlatformSource } from './data-platform-source-trusted.js'
import { callInternalSessionData, checkedInternalCallers, INTERNAL_SESSION_DATA_ACTIONS } from './internal-session-data.js'
import { createRateLimiter } from './rate-limit.js'
import { startProjectionWorker } from './projection-worker.js'
import { startSyncWorker } from './sync-worker.js'
import { startEnrichmentWorker } from './enrichment-worker.js'
import { extractFirstUserInput, normalizePreviewText, PREVIEW_CHARS } from './message-stats.js'
import { initStore, type AuditEntry, type DataAccessStorage, type ProjectionRow } from './store.js'

declare const BUNDLE_VERSION: string

export const version = BUNDLE_VERSION

const products: DataProduct[] = [
  {
    id: 'agent-session',
    version: 1,
    display_name: 'Agent 会话数据',
    description: '每次 Agent 会话的清单、标准化索引、原始对象引用',
    filters: ['started_at', 'team_id', 'user_id', 'session_id', 'repository_identity'],
    schema_ref: 'docs/specs/data-opening.md',
    data_form: 'session-tree',
    data_origin: 'data-platform',
  },
]

const fail = (status: number, message: string) => Object.assign(new Error(message), { status })

const SHARING_CAPABILITY = 'data-access-server:sharing'

const sha256 = (value: NodeJS.ArrayBufferView): string => createHash('sha256').update(value).digest('hex')

const TREE_MAX_DEPTH = 6
const TREE_MAX_NODES = 200

const fingerprint = (product: string, filters: DataAccessFilters, limit: number, scope: string): string => {
  const canonical: Record<string, unknown> = {}
  for (const key of Object.keys(filters).sort()) {
    const value = (filters as Record<string, unknown>)[key]
    canonical[key] = Array.isArray(value) ? [...new Set(value)].sort() : value
  }
  return `${product}:${limit}:${scope}:${JSON.stringify(canonical)}`
}

const rowToBody = (row: ProjectionRow): DataRecordBody => ({
  session_id: row.record_key,
  snapshot_id: row.snapshot_id,
  checkpoint_reason: row.checkpoint_reason,
  started_at: row.started_at,
  ...(row.ended_at !== undefined ? { ended_at: row.ended_at } : {}),
  user_id: row.user_id,
  team_id: row.team_id,
  team_path: row.team_path,
  ...(row.lineage !== undefined ? { lineage: row.lineage } : {}),
  repository_identities: row.repository_identities,
  index: row.index,
  object: { ref: row.object_ref, sha256: row.object_sha256, bytes: row.object_bytes, format_version: row.format_version },
  ...(row.message_stats !== undefined ? { message_stats: row.message_stats } : {}),
  ...(row.message_stats_error !== undefined ? { message_stats_error: row.message_stats_error } : {}),
  ...(row.agent_tool !== undefined ? { agent_tool: row.agent_tool } : {}),
  ...(row.source_format !== undefined ? { source_format: row.source_format } : {}),
  ...(row.total_tokens !== undefined ? { total_tokens: row.total_tokens } : {}),
})

interface CursorPayload { f: string; k: string; t: string }

const freshnessFields = (watermarkMs: number | null): DataFreshness => {
  if (watermarkMs === null) return { data_fresh_through: null, projection_lag_seconds: null, stale: false }
  const lag = Math.max(0, Math.floor((Date.now() - watermarkMs) / 1000))
  return { data_fresh_through: new Date(watermarkMs).toISOString(), projection_lag_seconds: lag, stale: lag > 600 }
}

const decodeCursor = (storage: DataAccessStorage, token: string, expectedFingerprint: string): CursorPayload => {
  let payload: CursorPayload
  try {
    const decoded = JSON.parse(storage.verifyCursor(token)) as Partial<CursorPayload>
    if (typeof decoded.f !== 'string' || typeof decoded.k !== 'string' || typeof decoded.t !== 'string'
      || !Number.isFinite(Date.parse(decoded.t))) throw new Error('malformed')
    payload = decoded as CursorPayload
  } catch {
    throw fail(400, 'cursor_invalid: page cursor is not usable')
  }
  if (payload.f !== expectedFingerprint) throw fail(400, 'filter_mismatch: query conditions changed between pages')
  return payload
}

const shortCode = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error)
  const separator = message.indexOf(':')
  return separator > 0 && separator <= 32 ? message.slice(0, separator) : 'invalid'
}

const auditPreservingCause = async (storage: DataAccessStorage, entry: AuditEntry, original: unknown): Promise<void> => {
  try {
    await storage.audit(entry)
  } catch (auditError) {
    const detail = auditError instanceof Error ? auditError.message : String(auditError)
    throw Object.assign(new Error(`data-access audit append failed: ${detail}`), { cause: original })
  }
}

export default async function dataAccessServer(ctx: Context, config: ServerPluginConfig) {
  const internalCallers = checkedInternalCallers(process.env.ICODE_DATA_ACCESS_INTERNAL_CALLERS)
  const source = createDataPlatformSource()
  if (!config.database) throw new Error('data-access requires the host plugin database')
  const storage = await initStore(config.database)
  const limiter = createRateLimiter()
  const worker = await startProjectionWorker(ctx, storage, version)
  const sync = await startSyncWorker(ctx, storage, source, version)
  const enrich = startEnrichmentWorker(ctx, storage, source, version)

  const groupScope = async (callPlugin: CallBusinessPlugin | undefined): Promise<GroupDataScope[]> => {
    if (!callPlugin) throw fail(403, 'data access requires the platform channel')
    const result = await callPlugin('team-groups-server', { action: 'data-scope' })
    if (!Array.isArray(result) || result.some(group => !group || typeof group.id !== 'string' || typeof group.name !== 'string'
      || typeof group.ownerUserId !== 'string' || !Array.isArray(group.userIds) || group.userIds.some((id: unknown) => typeof id !== 'string')
      || !Array.isArray(group.capabilities) || group.capabilities.some((key: unknown) => typeof key !== 'string'))) throw new Error('invalid group data scope')
    return result
  }
  const resolveGroupRoles = async (callPlugin: CallBusinessPlugin | undefined): Promise<Map<string, 'owner' | 'admin' | 'member'>> => {
    if (!callPlugin) throw fail(403, 'data access requires the platform channel')
    const visible = await callPlugin('team-groups-server', { action: 'visible-groups' }) as VisibleGroupsResult
    if (!visible || !Array.isArray(visible.groups) || visible.groups.some(group => !group || typeof group.id !== 'string'
      || (group.myRole !== 'owner' && group.myRole !== 'admin' && group.myRole !== 'member'))) throw new Error('invalid visible groups response')
    return new Map(visible.groups.map(group => [group.id, group.myRole]))
  }
  const resolveAccess = async (subject: string, callPlugin: CallBusinessPlugin | undefined) => {
    if (!callPlugin) throw fail(403, 'data access requires the platform channel')
    const groups = await groupScope(callPlugin)
    const sharing = (group: { capabilities: string[] }) => group.capabilities.includes(SHARING_CAPABILITY)
    const usersFor = (): Set<string> => new Set([subject, ...groups.filter(sharing).flatMap(group => group.userIds)])
    const revision = await storage.authorizationRevision()
    const fingerprintFor = (product: string, groupIds?: readonly string[], mine?: boolean) => createHash('sha256').update(JSON.stringify({
      revision, product, mine: mine === true, group: groupIds ?? null,
      users: mine === true ? [subject] : [...usersFor()].sort(),
      groups: mine === true ? [] : groups.filter(sharing),
    })).digest('hex').slice(0, 24)
    return { revision, groups, sharing, usersFor, fingerprintFor }
  }
  const resolveUserNames = async (userIds: string[], callPlugin?: CallBusinessPlugin): Promise<Map<string, string>> => {
    if (!callPlugin || !userIds.length) return new Map()
    const response = await callPlugin('account-access-server', { action: 'lookup-users', userIds }) as unknown
    if (!Array.isArray(response) || response.some(user => !user || typeof (user as { id?: unknown }).id !== 'string'
      || typeof (user as { username?: unknown }).username !== 'string')) throw new Error('invalid user directory response')
    return new Map((response as Array<{ id: string; username: string }>).map(user => [user.id, user.username]))
  }
  const PREVIEW_HEAD_BYTES = 262_144
  const tryParse = (text: string): { ok: true; value: unknown } | { ok: false } => {
    try { return { ok: true, value: JSON.parse(text) } } catch { return { ok: false } }
  }
  const unescapeJsonString = (raw: string): { ok: true; value: string } | { ok: false } => {
    try { return { ok: true, value: JSON.parse(`"${raw}"`) as string } } catch { return { ok: false } }
  }
  const extractTruncated = (headText: string): string | undefined => {
    const match = /"text"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(headText)
    if (!match) return undefined
    const unescaped = unescapeJsonString(match[1])
    return unescaped.ok ? unescaped.value : undefined
  }
  const PREVIEW_CONCURRENCY = 4
  const previewCache = new Map<string, string>()
  const firstInputPreview = async (
    row: Pick<ProjectionRow, 'product' | 'record_key' | 'object_sha256' | 'object_bytes' | 'source_format' | 'preview_text'>,
    signal: AbortSignal,
  ): Promise<string> => {
    const hasInjectedPreview = row.preview_text !== undefined && isCodexInjectedUserContext(row.preview_text)
    if (row.preview_text && !hasInjectedPreview) return row.preview_text.slice(0, PREVIEW_CHARS)
    const cached = previewCache.get(row.object_sha256)
    if (cached !== undefined) {
      await storage.recordPreviewText(row.product, row.record_key, cached, row.object_sha256, hasInjectedPreview)
      return cached.slice(0, PREVIEW_CHARS)
    }
    if (signal.aborted) return '（预览超时）'
    let previewText: string | undefined
    try {
      const read = await source.readObjectWithMetadata(row.object_sha256, {
        maxBytes: row.object_bytes > 0 ? Math.min(PREVIEW_HEAD_BYTES, row.object_bytes) : PREVIEW_HEAD_BYTES,
        signal,
      })
      if (read !== undefined) {
        signal.throwIfAborted()
        const head = read.bytes
        const bytesRead = head.length
        const headText = head.toString('utf8')
        const effectiveFormat = row.source_format ?? read.sourceFormat
        let firstUserText: string | undefined
        if (effectiveFormat === CODEX_ROLLOUT_SOURCE_FORMAT) {
          firstUserText = extractCodexFirstUserInputFromPrefix(headText, row.object_bytes > 0 ? bytesRead >= row.object_bytes : bytesRead < PREVIEW_HEAD_BYTES)
        } else {
          const parsed = tryParse(headText)
          firstUserText = parsed.ok && bytesRead >= row.object_bytes
            ? extractFirstUserInput(parsed.value)
            : (parsed.ok ? extractFirstUserInput(parsed.value) : undefined) ?? extractTruncated(headText)
        }
        previewText = normalizePreviewText(firstUserText)
      }
    } catch {
      previewText = undefined
    }
    if (signal.aborted) return '（预览超时）'
    if (previewText !== undefined) {
      if (previewCache.size >= 256) previewCache.delete(previewCache.keys().next().value as string)
      previewCache.set(row.object_sha256, previewText)
      await storage.recordPreviewText(row.product, row.record_key, previewText, row.object_sha256, hasInjectedPreview)
      return previewText.slice(0, PREVIEW_CHARS)
    }
    return '（预览不可用）'
  }
  const mapWithConcurrency = async <T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> => {
    const results = new Array<R>(items.length)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const index = next++
        if (index >= items.length) return
        results[index] = await map(items[index])
      }
    }))
    return results
  }
  ctx.provide('data-access-server', {
    version,
    health() {
      return worker.lastError() === undefined && sync.lastError() === undefined && enrich.lastError() === undefined
    },
    async managementSnapshot() {
      const status = await storage.status()
      const syncStatus = await storage.syncStatus()
      const productStats = Object.fromEntries(await Promise.all(products.map(async product =>
        [product.id, await storage.stats(product.id)] as const)))
      return {
        projection: {
          applied_seq: status.applied_seq,
          ...(status.applied_at !== undefined ? { applied_at: status.applied_at } : {}),
          ...(status.last_error !== undefined ? { last_error: status.last_error } : {}),
          records: Object.values(productStats).reduce((sum, item) => sum + item.records, 0),
        },
        sync: {
          ...(syncStatus.watermark !== undefined ? { watermark: syncStatus.watermark } : {}),
          ...(syncStatus.synced_at !== undefined ? { synced_at: syncStatus.synced_at } : {}),
          ...(syncStatus.last_error !== undefined ? { last_error: syncStatus.last_error } : {}),
        },
        enrichment: await storage.enrichmentStatus(),
        products: productStats,
      }
    },
    async call(input: unknown, principal?: BusinessPrincipal, callPlugin?: CallBusinessPlugin, caller?: PluginCaller) {
      const rawAction = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>).action : undefined
      if (typeof rawAction === 'string' && (INTERNAL_SESSION_DATA_ACTIONS as readonly string[]).includes(rawAction)) {
        return ctx.observe.run(`data-access.${rawAction}.server`, {
          componentId: 'data-access-server', version, 'feature.id': 'data-access',
          'feature.version': version, 'business.scope': 'data-access', 'release.id': `data-access@${version}`, 'component.role': 'server',
        }, async operation => {
          const result = await callInternalSessionData({
            source,
            internalCallers,
            callPlugin,
            caller,
            principal,
            signCursor: payload => storage.signCursor(payload),
            verifyCursor: token => storage.verifyCursor(token),
          }, input as Record<string, unknown>)
          operation.result({ outcome: (result as { outcome?: string }).outcome ?? 'ok' })
          return result
        })
      }
      const started = Date.now()
      const request = checkedDataAccessRequest(input)
      const name = request.action === 'products.list' ? 'data-access.query.server' : `data-access.${request.action}.server`
      return ctx.observe.run(name, {
        componentId: 'data-access-server', version, 'feature.id': 'data-access',
        'feature.version': version, 'business.scope': 'data-access', 'release.id': `data-access@${version}`, 'component.role': 'server',
      }, async operation => {
        if (!principal) throw fail(401, 'business identity is required')
        let authorizationRevision: number | undefined
        const auditEntry = (status: 'ok' | 'error', extra: Record<string, unknown>, error?: unknown): AuditEntry => ({
          at: new Date().toISOString(), subject: principal.subject, action: request.action, ...(authorizationRevision === undefined ? {} : { authorization_revision: authorizationRevision }), ...extra,
          status, ...(status === 'error' ? { code: shortCode(error) } : {}), elapsed_ms: Date.now() - started,
        })
        try {
          limiter.check(principal.subject)
          const access = await resolveAccess(principal.subject, callPlugin)
          authorizationRevision = access.revision
          if (request.action === 'access.list') {
            const roles = await resolveGroupRoles(callPlugin)
            const memberIds = [...new Set(access.groups.flatMap(group => [group.ownerUserId, ...group.userIds]))]
            const names = await resolveUserNames(memberIds, callPlugin)
            await storage.audit(auditEntry('ok', { returned: access.groups.length }))
            return {
              revision: access.revision,
              groups: access.groups.map(group => ({
                id: group.id, name: group.name, ownerUserId: group.ownerUserId, userIds: group.userIds,
                sharing: access.sharing(group),
                manageable: roles.get(group.id) === 'owner' || roles.get(group.id) === 'admin',
              })),
              ...(names.size ? { usernames: Object.fromEntries(names) } : {}),
              can_manage: false,
              users: [],
              grants: [],
            }
          }
          if (request.action === 'sharing.set') {
            const written = await callPlugin!('team-groups-server', { action: 'set-capability', groupId: request.group_id, capability: SHARING_CAPABILITY, enabled: request.enabled })
            if (!written || typeof (written as { revision?: unknown }).revision !== 'number') throw new Error('invalid capability write response')
            operation.result({ outcome: 'committed', action: request.action, groupId: request.group_id, enabled: request.enabled })
            await storage.audit(auditEntry('ok', { group_id: request.group_id, enabled: request.enabled }))
            return { sharing: request.enabled }
          }
          if (request.action === 'products.list') {
            const visible = request.mine === true ? new Set([principal.subject]) : access.usersFor()
            const listed = await Promise.all(products.map(async product =>
              ({ ...product, stats: await storage.stats(product.id, [...visible]) })))
            operation.result({ outcome: 'served', action: request.action, productCount: listed.length })
            await storage.audit(auditEntry('ok', { returned: listed.length }))
            return { products: listed, can_manage: false, ...(sync.lastError() ? { sync_notice: sync.lastError() } : {}) }
          }
          if (request.action === 'items.query') {
            if (!products.some(product => product.id === request.product)) throw fail(404, 'product not found')
            const scoped = request.group_ids?.map(id => access.groups.find(group => group.id === id) ?? null)
            if (scoped !== undefined && scoped.some(group => group === null)) throw fail(404, 'unknown group')
            const visible = request.mine === true
              ? new Set([principal.subject])
              : scoped === undefined ? access.usersFor() : new Set(scoped.filter(group => group && access.sharing(group)).flatMap(group => group?.userIds ?? []))
            const limit = Math.min(request.limit ?? 100, 500)
            const fingerprintValue = fingerprint(request.product, request.filters ?? {}, limit, access.fingerprintFor(request.product, request.group_ids, request.mine))
            let resume: { startedMs: number; afterKey: string } | undefined
            if (request.page_cursor !== undefined) {
              const cursor = decodeCursor(storage, request.page_cursor, fingerprintValue)
              resume = { startedMs: Date.parse(cursor.t), afterKey: cursor.k }
            }
            const page = await storage.query({ product: request.product, filters: request.filters ?? {}, limit, visibleUserIds: [...visible], ...(resume !== undefined ? { resume } : {}) })
            const items = page.rows
            const next = page.more && items.length
              ? storage.signCursor(JSON.stringify({ f: fingerprintValue, k: items[items.length - 1].record_key, t: items[items.length - 1].started_at }))
              : undefined
            const names = await resolveUserNames([...new Set(items.map(row => row.user_id))], callPlugin)
            operation.result({ outcome: 'served', action: request.action, returned: items.length })
            await storage.audit(auditEntry('ok', { product: request.product, filters: request.filters ?? {}, limit, page: request.page_cursor !== undefined, returned: items.length }))
            const previewBudget = AbortSignal.timeout(1500)
            return {
              items: await mapWithConcurrency(items, PREVIEW_CONCURRENCY, async row => ({
                ...rowToBody(row),
                preview: await firstInputPreview(row, previewBudget),
                ...(names.has(row.user_id) ? { user_name: names.get(row.user_id) } : {}),
              })),
              ...(next !== undefined ? { next_page_cursor: next } : {}),
              ...freshnessFields(page.watermarkMs),
            }
          }
          if (request.action === 'stats.query') {
            if (!products.some(product => product.id === request.product)) throw fail(404, 'product not found')
            const scoped = request.group_ids?.map(id => access.groups.find(group => group.id === id) ?? null)
            if (scoped !== undefined && scoped.some(group => group === null)) throw fail(404, 'unknown group')
            const visible = request.mine === true
              ? new Set([principal.subject])
              : scoped === undefined ? access.usersFor() : new Set(scoped.filter(group => group && access.sharing(group)).flatMap(group => group?.userIds ?? []))
            const aggregated = await storage.aggregate({ product: request.product, filters: request.filters ?? {}, visibleUserIds: [...visible], dimensions: request.dimensions, messages: request.messages })
            operation.result({ outcome: 'served', action: request.action, returned: aggregated.records })
            await storage.audit(auditEntry('ok', {
              product: request.product, filters: request.filters ?? {}, returned: aggregated.records,
              ...(request.dimensions !== undefined ? { dimensions: request.dimensions.length } : {}),
            }))
            return { ...aggregated, ...freshnessFields(await storage.watermarkMs(request.product, [...visible])) }
          }
          if (request.action === 'insights.summary') {
            if (!products.some(product => product.id === request.product)) throw fail(404, 'product not found')
            const tz = request.tz ?? 'Asia/Shanghai'
            const topTopicsLimit = request.top_topics_limit ?? 12
            let visible: Set<string>
            if (request.mine === true) {
              visible = new Set([principal.subject])
            } else {
              const roles = await resolveGroupRoles(callPlugin)
              const isManager = (groupId: string) => {
                const role = roles.get(groupId)
                return role === 'owner' || role === 'admin'
              }
              if (request.group_ids !== undefined) {
                const scoped = request.group_ids.map(id => access.groups.find(group => group.id === id) ?? null)
                if (scoped.some(group => group === null)) throw fail(404, 'unknown group')
                const resolvedGroups = scoped as GroupDataScope[]
                if (resolvedGroups.some(group => !isManager(group.id))) {
                  throw fail(403, 'team insights requires group owner or admin role')
                }
                visible = new Set(resolvedGroups.flatMap(group => group.userIds))
              } else {
                const managed = access.groups.filter(group => isManager(group.id))
                if (managed.length === 0) {
                  throw fail(403, 'team insights requires group owner or admin role')
                }
                visible = new Set(managed.flatMap(group => group.userIds))
              }
            }
            const summary = await storage.insightsSummary({
              product: request.product,
              filters: request.filters ?? {},
              visibleUserIds: [...visible],
              tz,
              topTopicsLimit,
            })
            const names = await resolveUserNames(summary.by_user.map(user => user.user_id), callPlugin)
            const byUser = summary.by_user.map(user => ({
              ...user,
              ...(names.has(user.user_id) ? { user_name: names.get(user.user_id) } : {}),
            }))
            operation.result({ outcome: 'served', action: request.action, returned: summary.totals.records, sharingEnabled: true })
            await storage.audit(auditEntry('ok', { product: request.product, filters: request.filters ?? {}, returned: summary.totals.records }))
            return {
              sharing_enabled: true,
              totals: summary.totals,
              daily: summary.daily,
              by_agent_tool: summary.by_agent_tool,
              by_model: summary.by_model,
              by_user: byUser,
              top_topics: summary.top_topics,
              ...freshnessFields(await storage.watermarkMs(request.product, [...visible])),
            }
          }
          if (request.action === 'items.get') {
            const row = await storage.byKey(request.product, request.key)
            if (!row) throw fail(404, 'record not found')
            if (!access.usersFor().has(row.user_id)) throw fail(404, 'record not found')
            operation.result({ outcome: 'served', action: request.action, returned: 1 })
            await storage.audit(auditEntry('ok', { product: request.product, key: request.key, returned: 1 }))
            return { ...rowToBody(row), ...freshnessFields(await storage.watermarkMs(request.product, [...access.usersFor()])) }
          }
          if (request.action === 'session.tree') {
            const rootRow = await storage.byKey(request.product, request.key)
            if (!rootRow) throw fail(404, 'record not found')
            const visible = access.usersFor()
            if (!visible.has(rootRow.user_id)) throw fail(404, 'record not found')
            let nodes = 0
            let truncated = false
            const buildNode = async (row: ProjectionRow, depth: number): Promise<SessionTreeNode | undefined> => {
              if (depth > TREE_MAX_DEPTH || nodes >= TREE_MAX_NODES) {
                truncated = true
                return undefined
              }
              nodes += 1
              const refs = await storage.contentRefs(row.product, row.record_key)
              const children: SessionTreeChild[] = refs.map(ref => ({ kind: 'content' as const, ...ref }))
              if (depth === TREE_MAX_DEPTH) {
                if ((await storage.childRecords(row.product, row.record_key, [...visible])).length > 0) truncated = true
              } else {
                for (const childRow of await storage.childRecords(row.product, row.record_key, [...visible])) {
                  const node = await buildNode(childRow, depth + 1)
                  if (node === undefined) break
                  children.push({ kind: 'session', node })
                }
              }
              return { recordKey: row.record_key, summary: rowToBody(row), children }
            }
            const tree = await buildNode(rootRow, 1)
            if (tree === undefined) throw new Error('unreachable: the root node is always within the tree budget')
            operation.result({ outcome: 'served', action: request.action, returned: nodes, truncated })
            await storage.audit(auditEntry('ok', { product: request.product, key: request.key, returned: nodes, ...(truncated ? { truncated } : {}) }))
            return { ...tree, truncated, ...freshnessFields(await storage.watermarkMs(request.product, [...visible])) }
          }
          if (request.action === 'options.list') {
            const visible = access.usersFor()
            const facts = await Promise.all(products.map(product => storage.filterOptions(product.id, [...visible])))
            const ids = [...new Set(facts.flatMap(fact => fact.userIds))]
            const names = await resolveUserNames(ids, callPlugin)
            const candidates = {
              teams: [...new Set(facts.flatMap(fact => fact.teamIds))].sort().map(id => ({ id, name: access.groups.find(group => group.id === id)?.name ?? id })),
              users: ids.sort().filter(id => names.has(id)).map(id => ({ id, username: names.get(id)! })),
            }
            operation.result({ outcome: 'served', action: request.action, teams: candidates.teams.length, users: candidates.users.length })
            await storage.audit(auditEntry('ok', { returned: candidates.teams.length + candidates.users.length }))
            return candidates
          }
          if (request.action === 'sync.run') {
            await sync.trigger()
            const syncError = sync.lastError()
            operation.result({ outcome: 'served', action: request.action, ok: syncError === undefined })
            await storage.audit(auditEntry('ok', { ok: syncError === undefined, ...(syncError !== undefined ? { last_error: syncError } : {}) }))
            return { action: 'sync.run', ok: syncError === undefined, ...(syncError !== undefined ? { lastError: syncError } : {}) }
          }
          let found: Awaited<ReturnType<typeof storage.byObjectRef>>
          try {
            const primary = await storage.byObjectRef(request.object_id)
            found = primary && access.usersFor().has(primary.row.user_id) ? primary : undefined
            if (!found) {
              const sha = primary?.objectSha256 ?? (/^[0-9a-f]{64}$/.test(request.object_id) ? request.object_id : undefined)
              if (sha !== undefined) {
                for (const candidate of await storage.objectCandidates(sha)) {
                  if (access.usersFor().has(candidate.row.user_id)) { found = candidate; break }
                }
              }
            }
          } catch (error) {
            if ((error as { status?: number }).status === 403) throw fail(404, 'object not found')
            throw error
          }
          if (!found) throw fail(404, 'object not found')
          const read = await source.readObjectWithMetadata(found.objectSha256)
          if (read === undefined) throw fail(404, 'object not found')
          const { bytes, sourceFormat: locatedFormat } = read
          if (sha256(bytes) !== found.objectSha256) throw fail(500, 'object content does not match the recorded sha256')
          if (found.row.user_id !== principal.subject) {
            const freshAccess = await resolveAccess(principal.subject, callPlugin)
            authorizationRevision = freshAccess.revision
            if (!freshAccess.usersFor().has(found.row.user_id)) throw fail(404, 'object not found')
          }
          const sourceFormat = found.row.source_format ?? locatedFormat
          const truncated = request.max_bytes !== undefined && bytes.length > request.max_bytes
          const content = truncated
            ? bytes.subarray(0, request.max_bytes).toString('utf8')
            : parseSessionObjectBytes(bytes, sourceFormat)
          operation.result({ outcome: 'served', action: request.action, bytes: bytes.length, proxied: true, ...(truncated ? { truncated } : {}) })
          await storage.audit(auditEntry('ok', { object_id: request.object_id, bytes: bytes.length, ...(truncated ? { truncated } : {}) }))
          return {
            object_id: request.object_id, sha256: found.objectSha256, bytes: bytes.length,
            ...(truncated ? { truncated, content } : { content }),
          }
        } catch (error) {
          const extra = request.action === 'items.query'
            ? { product: request.product, filters: request.filters ?? {}, limit: Math.min(request.limit ?? 100, 500) }
            : request.action === 'stats.query' || request.action === 'insights.summary' ? { product: request.product, filters: request.filters ?? {} }
              : request.action === 'items.get' || request.action === 'session.tree' ? { product: request.product, key: request.key }
                : request.action === 'objects.get' ? { object_id: request.object_id } : {}
          await auditPreservingCause(storage, auditEntry('error', extra, error), error)
          throw error
        }
      })
    },
  })
}
