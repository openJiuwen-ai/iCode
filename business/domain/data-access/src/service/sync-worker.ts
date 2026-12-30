// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { checkedDataAccessEvent, type DataAccessEvent } from '../contract.js'
import { isCodexInjectedUserContext } from '@icode-teams/internal-session-ui/codex-rollout'
import { checkedChange } from './data-platform-source.js'
import type { DataPlatformSessionChange, DataPlatformSource } from './data-platform-source.js'
import { positiveInteger } from './env.js'
import { normalizePreviewText } from './message-stats.js'
import type { DataAccessStorage } from './store.js'

export interface SyncWorker {
  lastError(): string | undefined
  trigger(): Promise<void>
}

const SYNC_PRODUCT = 'agent-session'
const SYNC_PRODUCER = 'data-platform'
const SYNC_CHECKPOINT_REASON = 'upstream_ingest'

const externalObjectRef = (sha256: string): string => `obj_${sha256.slice(0, 16)}`

const requireChangeField = (change: DataPlatformSessionChange, value: string | undefined, label: string): string => {
  if (!value) {
    throw new Error(`scan change is missing ${label}; it cannot be mapped onto the event contract`)
  }
  return value
}

const toUpsertEvent = (change: DataPlatformSessionChange): DataAccessEvent => {
  const externalSessionId = requireChangeField(change, change.external_session_id, 'external_session_id')
  const snapshotSha256 = requireChangeField(change, change.snapshot_sha256, 'snapshot_sha256')
  const createdAt = requireChangeField(change, change.created_at, 'created_at')
  if (change.format_version === undefined || !Number.isInteger(change.format_version) || change.format_version < 1) {
    throw new Error('scan change has no usable format_version; it cannot be mapped onto the event contract')
  }
  const rawTitle = normalizePreviewText(change.title)
  const title = rawTitle && !isCodexInjectedUserContext(rawTitle) ? rawTitle : undefined
  return {
    type: 'record.upsert',
    product: SYNC_PRODUCT,
    record_key: `sess_dp_${externalSessionId}`,
    tenant_id: change.tenant ?? change.user_id,
    started_at: createdAt,
    user_id: change.user_id,
    team_id: change.team_id,
    team_path: change.team_path ?? [],
    snapshot_id: snapshotSha256,
    checkpoint_reason: SYNC_CHECKPOINT_REASON,
    ...(change.parent_external_session_id !== undefined
      ? { lineage: { parent_session_id: `sess_dp_${change.parent_external_session_id}` } } : {}),
    repository_identities: change.repository_identities,
    index: {
      agent_profile: '', model: change.model_id ?? '', tools: [], skills: [], mcps: [],
      sub_agents: [], commits: [], pull_requests: [], diffs: [],
    },
    object: {
      ref: externalObjectRef(snapshotSha256),
      sha256: snapshotSha256,
      bytes: change.snapshot_bytes,
      format_version: change.format_version,
      external: { producer: SYNC_PRODUCER, channel: change.snapshot_channel },
    },
    ...(change.agent_tool !== undefined ? { agent_tool: change.agent_tool } : {}),
    ...(change.source_format !== undefined ? { source_format: change.source_format } : {}),
    ...(change.total_tokens !== undefined && change.total_tokens > 0 ? { total_tokens: change.total_tokens } : {}),
    ...(title !== undefined ? { title } : {}),
  }
}

export async function startSyncWorker(ctx: Context, storage: DataAccessStorage, source: DataPlatformSource, version: string): Promise<SyncWorker> {
  const initial = await storage.syncStatus()
  let watermark = initial.watermark
  let lastError = initial.last_error
  const interval = positiveInteger('ICODE_DATA_ACCESS_SYNC_INTERVAL_MS', 60_000)

  const scan = () => ctx.observe.run('data-access.sync.scan', {
    componentId: 'data-access-server', version, 'business.scope': 'data-access', 'component.role': 'server',
  }, async operation => {
    const at = new Date().toISOString()
    const expected = watermark
    const changes = await source.scanSince(expected ?? '1970-01-01T00:00:00Z')
    const events: DataAccessEvent[] = []
    const skipped: string[] = []
    for (const change of changes) {
      try {
        const checked = checkedChange(change.row)
        events.push(checkedDataAccessEvent(toUpsertEvent(checked)))
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        const externalSessionId = typeof change.row.external_session_id === 'string' ? change.row.external_session_id : undefined
        skipped.push(detail)
        operation.event('sync.row-skipped', {
          'sync.skipped.session': externalSessionId ?? '', 'sync.skipped.observed_at': change.observedAt,
        })
      }
    }
    const next = changes.length > 0 ? changes[changes.length - 1].observedAt : (expected ?? '')
    const warning = skipped.length ? `成功摄取 ${events.length} 条，跳过 ${skipped.length} 条无法映射的上游行（首条原因：${skipped[0]}）；上游修复后本告警自动清除` : undefined
    const committed = await storage.commitSyncBatch(events, expected, next, at, warning)
    watermark = committed.watermark
    if (!committed.applied) {
      operation.result({ outcome: 'stale-batch-skipped', changes: 0, watermark })
      return
    }
    lastError = warning
    operation.result({ outcome: 'synced', changes: events.length, skipped: skipped.length, watermark })
  })

  let running: Promise<void> | undefined
  const refresh = (): Promise<void> => {
    running ??= Promise.resolve().then(scan).catch(error => {
      lastError = error instanceof Error ? error.message : String(error)
      return storage.recordSyncError(lastError)
    }).finally(() => { running = undefined })
    return running
  }
  const reportFailure = (error: unknown) => {
    lastError = `同步错误记录失败：${error instanceof Error ? error.message : String(error)}（${lastError}）`
    ctx.logger('data-access-server').error(lastError)
  }
  let polling: Promise<void> | undefined
  const poll = () => {
    polling ??= refresh().catch(reportFailure).finally(() => { polling = undefined })
  }
  poll()
  const timer = setInterval(poll, interval)
  timer.unref()
  const stop = async () => {
    clearInterval(timer)
    try {
      await (polling ?? running)
    } finally {
      await source.dispose()
    }
  }
  ctx.effect(() => stop)
  return { lastError: () => lastError, trigger: refresh }
}
