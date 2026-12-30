// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export function queryMatch(query: string | undefined, title: string): boolean {
  return query === undefined || query.trim().toLowerCase().split(/\s+/u).every(term=>title.toLowerCase().includes(term))
}

export interface TaskSessionContinuedFrom {
  sessionId?: string
  snapshotId: string
  streamId: string
  sourceRevision: number
  originAuthorId?: string
  originAuthor?: string
  originTitle?: string
  origin?: 'import' | 'stream-register'
  recordedAt?: string
}

export interface TaskSessionOriginSummary {
  sessionId?: string
  title?: string
  sourceRevision: number
}

export interface TaskSessionLineageFields {
  continuedFrom?: TaskSessionContinuedFrom
  originSession?: TaskSessionOriginSummary
  originAuthor?: string
}

export interface LineageMemberRef {
  id: string
  name: string
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function resolveTaskSessionLineage(
  projectSession: unknown,
  members?: readonly LineageMemberRef[],
): TaskSessionLineageFields {
  if (!projectSession || typeof projectSession !== 'object' || Array.isArray(projectSession)) return {}
  const raw = (projectSession as { continuedFrom?: unknown }).continuedFrom
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entry = raw as Record<string, unknown>
  const snapshotId = asNonEmptyString(entry.snapshotId)
  const streamId = asNonEmptyString(entry.streamId)
  const sourceRevision = typeof entry.sourceRevision === 'number' && Number.isSafeInteger(entry.sourceRevision) && entry.sourceRevision >= 1
    ? entry.sourceRevision
    : undefined
  if (!snapshotId || !streamId || sourceRevision === undefined) return {}
  const sessionId = asNonEmptyString(entry.sessionId)
  const originAuthorId = asNonEmptyString(entry.originAuthorId)
  const originTitle = asNonEmptyString(entry.originTitle)
  const originAuthor = asNonEmptyString(entry.originAuthor)
    ?? (originAuthorId ? members?.find(member => member.id === originAuthorId)?.name ?? originAuthorId : undefined)
  const origin = entry.origin === 'import' || entry.origin === 'stream-register' ? entry.origin : undefined
  const recordedAt = asNonEmptyString(entry.recordedAt)
  const continuedFrom: TaskSessionContinuedFrom = {
    ...(sessionId ? { sessionId } : {}),
    snapshotId,
    streamId,
    sourceRevision,
    ...(originAuthorId ? { originAuthorId } : {}),
    ...(originAuthor ? { originAuthor } : {}),
    ...(originTitle ? { originTitle } : {}),
    ...(origin ? { origin } : {}),
    ...(recordedAt ? { recordedAt } : {}),
  }
  const originSession: TaskSessionOriginSummary = {
    ...(sessionId ? { sessionId } : {}),
    ...(originTitle ? { title: originTitle } : {}),
    sourceRevision,
  }
  return {
    continuedFrom,
    originSession,
    ...(originAuthor ? { originAuthor } : {}),
  }
}

export function projectTaskSessionWithLineage<T extends { projectSessionId: string }>(
  link: T,
  projectSessions: ReadonlyMap<string, unknown>,
  members?: readonly LineageMemberRef[],
): T & TaskSessionLineageFields {
  const lineage = resolveTaskSessionLineage(projectSessions.get(link.projectSessionId), members)
  return lineage.continuedFrom ? { ...link, ...lineage } : link
}

export function formatForkOriginLabel(lineage: TaskSessionLineageFields): string | undefined {
  if (!lineage.continuedFrom) return undefined
  if (lineage.originAuthor) return `派生自 ${lineage.originAuthor}`
  return `派生自版本 ${lineage.continuedFrom.sourceRevision}`
}
