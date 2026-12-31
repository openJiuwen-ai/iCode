// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import type { DataPlatformCommand } from '../contract.js'


export const COMPONENT_ID = 'data-platform'
export const SERVER_COMPONENT_ID = 'data-platform-server'
export const BUSINESS_SCOPE = 'data-platform'

export const DRAIN_BATCH = 20
export const DEFAULT_FLUSH_BUDGET_MS = 15_000

export const BACKGROUND_INTERVAL_MS = 60_000
export const BACKGROUND_ACTIVE_INTERVAL_MS = 60_000
export const BACKGROUND_JITTER_MS = 0
export const BACKGROUND_BUDGET_MS = 10_000

export const SESSION_CAPTURE_STAGE = 'capture'
export const SESSION_REGISTER_STAGE = 'register'
export const SIDE_QUESTION_STAGE = 'side-questions'

export const OTHER_SCAN_STAGE = 'scan'
export const OTHER_SCAN_SIDE_QUESTIONS_STAGE = 'scan-side-questions'
export const OTHER_WORKSPACE_STAGE = 'workspace'
export const SIDE_QUESTION_SCAN_QUEUE_LIMIT = 32
export const SIDE_QUESTION_SCAN_BATCH = 32
export const SIDE_QUESTION_SCAN_STAT_BATCH = 512

export const CONSENT_GATE_ERRORS = [
  '采集授权未开启：请在页面开启授权后再上报',
  '采集授权未开启：请先开启授权再同步',
] as const

export interface LaneReport {
  segments: number
  discarded: number
  completedSessions: Array<{ sessionId: string; unitId: string; noop?: boolean } | { sessionId: string; textSynced: true }>
  lastError?: string
  blockedBy?: string
}

export interface DrainQueueResult {
  uploaded: number
  uploadedUnits: string[]
  lastError?: string
  blockedBy?: string
  backoff?: { until: string; reason: string; attempt: number }
}

export interface SyncLog {
  lastTriggerAt?: string
  lastTriggerSource?: 'hook' | 'ui' | 'manual'
  lastSyncedAt?: string
  lastCompleteUploadAt?: string
}

export const operationOf = (command: DataPlatformCommand): string => {
  switch (command.action) {
    case 'status': return 'data.client.status'
    case 'flush': return 'data.client.upload.flush'
    case 'queue.list': return 'data.client.queue.list'
    case 'queue.retry': return 'data.client.queue.retry'
    case 'queue.discard': return 'data.client.queue.gc'
    case 'consent.set': return 'data.client.consent.set'
    case 'consent.acknowledgeNotice': return 'data.client.consent.notice.acknowledge'
    case 'collection.configure': return 'data.client.collection.configure'
    case 'hooks.install': return 'data.client.hooks.install'
    case 'hooks.remove': return 'data.client.hooks.remove'
    case 'hooks.inspect': return 'data.client.hooks.inspect'
    case 'hooks.repair': return 'data.client.hooks.repair'
    case 'hooks.forget': return 'data.client.hooks.forget'
    case 'hooks.discard': return 'data.client.hooks.discard'
    case 'hooks.repository.add': return 'data.client.hooks.repository.add'
    case 'hooks.repository.remove': return 'data.client.hooks.repository.remove'
    case 'hooks.executions': return 'data.client.hooks.executions'
    case 'report.sessions':
    case 'report.events':
    case 'report.stats':
    case 'report.bodyStatus': return 'data.client.report.query'
    case 'collection.detect': return 'data.client.collection.detect'
    case 'local.sources': return 'data.client.local.sources'
    case 'local.inventory.sync': return 'data.client.local.inventory.sync'
    case 'local.sessions': return 'data.client.local.sessions'
    case 'local.sync': return 'data.client.local.sync'
    case 'local.openFolder': return 'data.client.local.openFolder'
    case 'sync.trigger': return 'data.client.sync.trigger'
    case 'tasks.list': return 'data.client.tasks.list'
    case 'tasks.retry': return 'data.client.tasks.retry'
    case 'diagnostics': return 'data.client.diagnostics'
  }
}

export const attributesOf = (command: DataPlatformCommand, version: string) => ({
  componentId: COMPONENT_ID, version, action: command.action,
  'business.scope': BUSINESS_SCOPE, 'component.role': 'client', 'release.id': `${BUSINESS_SCOPE}@${version}`,
})

export const shortHash = (value: string | undefined): string => (value === undefined ? '（无）' : value.slice(0, 12))

export const workspaceSubject = (sessionId: string, repositoryIdentity: string) => `${sessionId}:${repositoryIdentity}`

export function hubOriginDigest(businessUrl: string | undefined): string | undefined {
  if (businessUrl === undefined) return undefined
  let origin: string
  try { origin = new URL(businessUrl).origin } catch (error) {
    throw new Error(`businessUrl 不是合法的 origin：${error instanceof Error ? error.message : String(error)}`)
  }
  return createHash('sha256').update(origin).digest('hex').slice(0, 32)
}

export function emitClientEvent(ctx: Context, name: string, attributes: Record<string, string | number | boolean>): void {
  ctx.observe.event(name, attributes)
}
