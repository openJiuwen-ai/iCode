// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash, randomUUID } from 'node:crypto'
import type { CallBusinessPlugin, PluginCaller, PluginDatabase, PluginDatabaseTransaction } from '@icode-teams/plugin-sdk/host'
import {
  isPersonalSessionScope,
  PROJECT_SESSION_OWNER,
  SharedSessionError,
  type PersonalSessionEntry,
  type PersonalSessionScope,
  type ProjectSessionTaskLinkRef,
  type ProjectSessionTaskMeta,
  type SessionSourceIdentity,
  type SharedSnapshotRef,
} from '@icode-teams/internal-session-ui/session-sharing'
import { archiveSourceGet, archiveTextPublish, archiveTextRead, confirmedTextIndex } from './archive-peer.js'
import { projectAggregates, projectPage } from './project-query.js'
import { adapterDisplayLabel } from '../session-display.js'
import { normalizeCanonicalAdapterId, redactSessionText } from '../redact.js'
import { normalizeTimestampParam, recordSnapshotGrant, sessionManagementStore } from './store.js'

type Json = Record<string, unknown>
type Db = PluginDatabaseTransaction

function fail(code: ConstructorParameters<typeof SharedSessionError>[0], message: string, status?: number): never {
  throw new SharedSessionError(code, message, status)
}

const isRecord = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, name: string, max = 256): string => {
  if (typeof v !== 'string' || !v || v.length > max || v.includes('\0')) fail('invalid-input', name, 400)
  return v
}
const optStr = (v: unknown, max = 512): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || v.includes('\0')) fail('invalid-input', 'string required', 400)
  const trimmed = v.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}
const sha = (v: string): string => createHash('sha256').update(v).digest('hex')
const canonical = (value: unknown): string => JSON.stringify(value, (_k, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item)

const VALID_ATTRIBUTION_SOURCES = new Set(['explicit', 'repo-path', 'member-domain', 'project-fallback', 'task-inherited'])

export interface TextHead {
  stream_id: string
  text_version: string | null
  text_revision: string | number | null
  synced_ms: string | number | null
}

export interface SessionIndexRow extends TextHead {
  owner_id: string
  owner_peer: string
  identity: SessionSourceIdentity
  source_title: string | null
  source_created_at: Date
  indexed_revision: string | number
  adapter_id: string
  tool: string
  title: string
  cwd: string | null
  repo_identity: string | null
  touched_files: string[]
  turn_count: number
  latest_preview: string
  meaningful: boolean
  updated_at: Date | null
}

export function textAvailability(head: TextHead, count: number) {
  if (!count || !head.text_version || !Number(head.text_revision) || head.synced_ms == null) return { hasTextIndex: false }
  return {
    hasTextIndex: true,
    textVersion: head.text_version,
    textSyncedAt: new Date(Number(head.synced_ms)).toISOString(),
  }
}

export interface UnifiedHelpers {
  projectAccess(projectId: string, subject: string, callPlugin?: CallBusinessPlugin): Promise<{ manage: boolean }>
  contributionId(projectId: string, streamId: string): string
  hasPeerPlugin?: (componentId: string) => boolean
}

export interface TaskRefRow {
  reference_id: string
  session_id: string
  task_id: string | null
  node_id: string | null
  link_id: string | null
  label: string
  task_title: string | null
  display_key: string | null
  node_title: string | null
  primary_domain: string | null
  related_domains: string[] | null
  created_by: string
  created_at: Date
}

export interface BindingRow {
  binding_id: string
  owner_id: string
  owner_peer: string
  scope: unknown
  scope_revision: string
  stream_id: string
  selection: string
  latest_snapshot_id: string | null
  latest_source_revision: string
  claimed_at: Date | null
  revoked_at: Date | null
  revoked_by: string | null
  domain_key: string | null
  related_domain_keys: string[] | null
  attribution_source: string | null
  base_domain_key: string | null
  base_attribution_source: string | null
  grant_origin: string | null
}

export function parseTaskMeta(raw: unknown): ProjectSessionTaskMeta | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isRecord(raw)) fail('invalid-input', 'taskMeta must be an object', 400)
  const taskTitle = optStr(raw.taskTitle, 256)
  const displayKey = optStr(raw.displayKey, 128)
  const nodeTitle = optStr(raw.nodeTitle, 256)
  const primaryDomain = raw.primaryDomain === null ? null : optStr(raw.primaryDomain, 128)
  let relatedDomains: string[] | undefined
  if (raw.relatedDomains !== undefined) {
    if (!Array.isArray(raw.relatedDomains)) fail('invalid-input', 'taskMeta.relatedDomains must be an array', 400)
    relatedDomains = [...new Set(raw.relatedDomains.map(d => optStr(d, 128)).filter((d): d is string => Boolean(d)))]
  }
  return {
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(displayKey !== undefined ? { displayKey } : {}),
    ...(nodeTitle !== undefined ? { nodeTitle } : {}),
    ...(primaryDomain !== undefined ? { primaryDomain } : {}),
    ...(relatedDomains !== undefined ? { relatedDomains } : {}),
  }
}

export function toTaskLinkRef(r: TaskRefRow): ProjectSessionTaskLinkRef {
  const related = Array.isArray(r.related_domains) ? r.related_domains.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  return {
    referenceId: r.reference_id,
    ...(r.task_id ? { taskId: r.task_id } : {}),
    ...(r.node_id ? { nodeId: r.node_id } : {}),
    ...(r.link_id ? { linkId: r.link_id } : {}),
    label: r.label,
    ...(r.task_title ? { taskTitle: r.task_title } : {}),
    ...(r.display_key ? { displayKey: r.display_key } : {}),
    ...(r.node_title ? { nodeTitle: r.node_title } : {}),
    ...(r.primary_domain !== null && r.primary_domain !== undefined ? { primaryDomain: r.primary_domain } : {}),
    ...(related.length > 0 ? { relatedDomains: related } : {}),
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
  }
}

export function hasTaskOwnedDomain(refs: ReadonlyArray<TaskRefRow>): boolean {
  return refs.some(r =>
    (Boolean(r.primary_domain) && r.primary_domain !== 'other')
    || (Array.isArray(r.related_domains) && r.related_domains.some(d => Boolean(d) && d !== 'other')),
  )
}

export async function recomputeBindingTaskDomains(tx: Db, projectId: string, sessionId: string): Promise<void> {
  const binding = (await sessionManagementStore(tx).query<BindingRow>('binding', [sessionId])).rows[0]
  if (!binding) return
  const refs = (await sessionManagementStore(tx).query<TaskRefRow>('linksForSession', [projectId, sessionId])).rows

  const baseDomain = binding.base_domain_key ?? (binding.attribution_source !== 'task-inherited' ? binding.domain_key : null)
  const baseAttr = binding.base_attribution_source ?? (binding.attribution_source !== 'task-inherited' ? (binding.attribution_source ?? 'explicit') : 'explicit')

  if (hasTaskOwnedDomain(refs)) {
    const primary = refs.find(r => r.primary_domain && r.primary_domain !== 'other')?.primary_domain ?? null
    const relatedSet = new Set<string>()
    for (const r of refs) {
      if (r.primary_domain && r.primary_domain !== 'other' && r.primary_domain !== primary) relatedSet.add(r.primary_domain)
      for (const rel of Array.isArray(r.related_domains) ? r.related_domains : []) {
        if (rel && rel !== 'other' && rel !== primary) relatedSet.add(rel)
      }
    }
    const effectivePrimary = primary ?? [...relatedSet][0] ?? null
    if (effectivePrimary) relatedSet.delete(effectivePrimary)
    await sessionManagementStore(tx).query('setBindingDomain', [
      sessionId,
      effectivePrimary,
      JSON.stringify([...relatedSet]),
      'task-inherited',
      baseDomain,
      baseAttr,
    ])
  } else {
    await sessionManagementStore(tx).query('setBindingDomain', [
      sessionId,
      baseDomain,
      JSON.stringify([]),
      baseAttr,
      baseDomain,
      baseAttr,
    ])
  }
}

interface PendingLinkRow {
  owner_id: string
  adapter_id: string
  native_session_id: string
  project_id: string
  task_id: string
  node_id: string | null
  round_id: string | null
  link_id: string
  label: string
  task_title: string | null
  display_key: string | null
  node_title: string | null
  primary_domain: string | null
  related_domains: string[] | null
}

async function allocateLinkId(tx: Db, prefix: 'auto' | 'batch', candidate: string): Promise<string> {
  const existing = (await sessionManagementStore(tx).query<{ reference_id: string }>('referenceByLinkId', [candidate])).rows[0]
  return existing ? `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 24)}` : candidate
}

export async function reconcilePendingTaskLinks(
  tx: Db,
  ownerId: string,
  adapterId: string,
  nativeSessionId: string,
  projectId: string,
  sessionId: string,
): Promise<number> {
  const normAdapter = normalizeCanonicalAdapterId(adapterId)
  const rows = (await sessionManagementStore(tx).query<PendingLinkRow>(
    'pendingTaskLinksForSession',
    [ownerId, normAdapter, nativeSessionId, projectId],
  )).rows
  if (!rows.length) return 0
  for (const row of rows) {
    const existingRef = (await sessionManagementStore(tx).query<{ reference_id: string; link_id: string | null }>(
      'activeReferenceForScope',
      [projectId, sessionId, row.task_id, row.node_id ?? null],
    )).rows[0]
    const effectiveLinkId = existingRef?.link_id ?? await allocateLinkId(tx, 'auto', row.link_id)
    const refId = existingRef?.reference_id ?? `task-link:${sha(JSON.stringify([projectId, row.task_id, row.node_id ?? null, effectiveLinkId, sessionId])).slice(0, 32)}`
    const related = Array.isArray(row.related_domains) ? row.related_domains : []
    await sessionManagementStore(tx).query('link', [
      refId,
      projectId,
      sessionId,
      row.label,
      row.task_id,
      row.node_id ?? null,
      row.round_id ?? null,
      effectiveLinkId,
      ownerId,
      row.task_title ?? null,
      row.display_key ?? null,
      row.node_title ?? null,
      row.primary_domain ?? null,
      JSON.stringify(related),
    ])
  }
  await sessionManagementStore(tx).query('deletePendingTaskLinksForSession', [ownerId, normAdapter, nativeSessionId, projectId])
  await recomputeBindingTaskDomains(tx, projectId, sessionId)
  return rows.length
}

function iso(value: Date | string | number | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

export async function handleIndexUpsert(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  const streamId = str(input.streamId, 'streamId')
  const tool = optStr(input.tool, 128) ?? optStr(input.adapterId, 128) ?? 'unknown'
  const adapterId = normalizeCanonicalAdapterId(optStr(input.adapterId, 128) ?? tool)
  const probe = isRecord(input.text) && input.text.probe === true
  if (Object.hasOwn(input, 'turns')) fail('invalid-input', 'use text.messages to publish session text', 400)
  const indexedRevision = typeof input.indexedRevision === 'number' && Number.isSafeInteger(input.indexedRevision) && input.indexedRevision >= 0
    ? input.indexedRevision
    : 0
  let captureKey: string | undefined
  if (input.captureKey !== undefined) {
    const key = str(input.captureKey, 'captureKey', 64)
    if (!/^[a-f0-9]{64}$/.test(key)) fail('invalid-input', 'invalid capture key', 400)
    captureKey = key
  }

  const metadata = (value: unknown, limit: number) => {
    const raw = optStr(value, 64 * 1024)
    return raw ? redactSessionText(raw).text.slice(0, limit) : undefined
  }
  const redactedTitle = metadata(input.title, 256)
  const redactedCwd = metadata(input.cwd, 4096)
  const redactedRepo = metadata(input.repoIdentity, 512)

  const touchedSet = new Set<string>()
  if (Array.isArray(input.touchedFiles)) {
    for (const file of input.touchedFiles) {
      if (typeof file === 'string' && file.trim()) {
        touchedSet.add(redactSessionText(file.trim()).text.slice(0, 512))
        if (touchedSet.size >= 200) break
      }
    }
  }
  let projectId: string | undefined
  let domainKey: string | undefined
  let attributionSource: string = 'repo-path'
  const explicitAssign = input.explicit === true || (isRecord(input.projectAttribution) && input.projectAttribution.explicit === true)
  if (input.projectAttribution !== undefined && input.projectAttribution !== null) {
    if (!isRecord(input.projectAttribution)) fail('invalid-input', 'projectAttribution must be an object', 400)
    projectId = str(input.projectAttribution.projectId, 'projectAttribution.projectId')
    domainKey = optStr(input.projectAttribution.domainKey, 128)
    const attr = optStr(input.projectAttribution.attributionSource, 64)
    if (attr && VALID_ATTRIBUTION_SOURCES.has(attr) && attr !== 'task-inherited') attributionSource = attr
    await helpers.projectAccess(projectId, subject, callPlugin)
  }

  const src = await archiveSourceGet(callPlugin, { streamId })
  if (!src.found || !src.identity) fail('not-found', 'source stream', 404)
  if (src.ownerId !== subject) fail('permission-denied', 'only the stream owner can update its index', 403)
  const effectiveAdapterId = src.identity.adapterId ? normalizeCanonicalAdapterId(src.identity.adapterId) : adapterId

  let targetStreamId = streamId
  let targetSessionId: string | undefined
  let targetScope: { kind: 'project-session'; projectId: string } | undefined
  let preExistingBinding: BindingRow | undefined
  let explicitlyExcluded = false

  const preClaims = (await sessionManagementStore(database).query<BindingRow>('claims', [streamId, PROJECT_SESSION_OWNER])).rows
  if (preClaims.some(row => !projectId || canonical(row.scope) !== canonical({ kind: 'project-session', projectId }))) {
    fail('revision-conflict', 'session is already contributed to another project', 409)
  }

  if (projectId) {
    targetScope = { kind: 'project-session' as const, projectId }
    const scopeJson = canonical(targetScope)
    const existingByNative = (await sessionManagementStore(database).query<BindingRow>('findAnyBindingByNative', [
      subject,
      PROJECT_SESSION_OWNER,
      scopeJson,
      effectiveAdapterId,
      src.identity.nativeSessionId,
    ])).rows[0]

    if (existingByNative) {
      if (existingByNative.revoked_at && !explicitAssign) {
        explicitlyExcluded = true
      } else if (existingByNative.stream_id !== streamId) {
        targetStreamId = existingByNative.stream_id
      }
    }

    targetSessionId = existingByNative && !explicitlyExcluded
      ? existingByNative.binding_id
      : helpers.contributionId(projectId, targetStreamId)
    preExistingBinding = (await sessionManagementStore(database).query<BindingRow>('binding', [targetSessionId])).rows[0]
    if (preExistingBinding?.revoked_at && !explicitAssign) {
      explicitlyExcluded = true
    }

    if (explicitlyExcluded) {
      return {
        streamId: targetStreamId,
        adapterId: effectiveAdapterId,
        turnCount: 0,
        redactedTurns: 0,
        meaningful: false,
        excluded: true,
      }
    }

    const activeOther = targetStreamId === streamId
      ? preClaims
      : (await sessionManagementStore(database).query<BindingRow>('claims', [targetStreamId, PROJECT_SESSION_OWNER])).rows
    if (activeOther.some(row => row.binding_id !== targetSessionId || canonical(row.scope) !== scopeJson)) {
      fail('revision-conflict', 'session is already contributed to another project', 409)
    }
  }

  const publishedResult = await archiveTextPublish(callPlugin, {
    streamId: targetStreamId,
    ownerId: subject,
    tool,
    adapterId: effectiveAdapterId,
    indexedRevision,
    ...(redactedTitle !== undefined ? { title: redactedTitle } : {}),
    ...(redactedCwd !== undefined ? { cwd: redactedCwd } : {}),
    ...(redactedRepo !== undefined ? { repoIdentity: redactedRepo } : {}),
    ...(input.touchedFiles !== undefined ? { touchedFiles: [...touchedSet] } : {}),
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    projectId: projectId ?? null,
    writerId: streamId,
  })

  if (probe) {
    return {
      streamId: targetStreamId,
      version: publishedResult.version,
      turnCount: publishedResult.turnCount,
      ...(publishedResult.recoverable ? { recoverable: true } : {}),
    }
  }

  const replay = publishedResult.replay === true
  if (publishedResult.published === false || (replay && (!isRecord(input.text) || input.text.final !== true))) {
    return {
      ...publishedResult,
      streamId: targetStreamId,
      adapterId: effectiveAdapterId,
      ...(publishedResult.published && preExistingBinding && !preExistingBinding.revoked_at ? { projectSessionId: targetSessionId } : {}),
    }
  }

  const textIndex = isRecord(input.text) ? confirmedTextIndex(publishedResult, targetStreamId, input.text.version) : undefined
  if (projectId) await helpers.projectAccess(projectId, subject, callPlugin)

  return await database.transaction(async tx => {
    const store = sessionManagementStore(tx)
    if (projectId) {
      await store.query('lock', [`pending-task-link:${subject}:${effectiveAdapterId}:${src.identity!.nativeSessionId}:${projectId}`])
    }
    await store.query('lock', [`project-session.stream:${streamId}`])
    if (targetStreamId !== streamId) {
      await store.query('lock', [`project-session.stream:${targetStreamId}`])
    }

    const txClaims = (await store.query<BindingRow>('claims', [streamId, PROJECT_SESSION_OWNER])).rows
    if (txClaims.some(row => !projectId || canonical(row.scope) !== canonical({ kind: 'project-session', projectId }))) {
      fail('revision-conflict', 'session is already contributed to another project', 409)
    }

    let existingBinding: BindingRow | undefined
    if (projectId && targetSessionId && targetScope) {
      const scopeJson = canonical(targetScope)
      await store.query('lock', [`project-session.claim:${projectId}:${targetSessionId}`])
      existingBinding = (await store.query<BindingRow>('lockedBinding', [targetSessionId])).rows[0]
      if (existingBinding && (existingBinding.owner_id !== subject || existingBinding.stream_id !== targetStreamId ||
        existingBinding.owner_peer !== PROJECT_SESSION_OWNER || canonical(existingBinding.scope) !== scopeJson)) {
        fail('revision-conflict', 'contribution identity belongs to another pointer', 409)
      }
      if (existingBinding?.revoked_at && (!explicitAssign || replay || !preExistingBinding?.revoked_at)) {
        return {
          streamId: targetStreamId,
          adapterId: effectiveAdapterId,
          turnCount: 0,
          redactedTurns: 0,
          meaningful: false,
          excluded: true,
        }
      }
      if (!existingBinding) {
        const nativeBinding = (await store.query<BindingRow>('findAnyBindingByNative', [
          subject, PROJECT_SESSION_OWNER, scopeJson, effectiveAdapterId, src.identity!.nativeSessionId,
        ])).rows[0]
        if (nativeBinding) fail('revision-conflict', 'project session target has changed', 409)
      }
      const activeOther = targetStreamId === streamId
        ? txClaims
        : (await store.query<BindingRow>('claims', [targetStreamId, PROJECT_SESSION_OWNER])).rows
      if (activeOther.some(row => row.binding_id !== targetSessionId || canonical(row.scope) !== scopeJson)) {
        fail('revision-conflict', 'session is already contributed to another project', 409)
      }
    }

    const existingIndex = (await store.query<SessionIndexRow>('sessionIndex', [targetStreamId])).rows[0]
    if (existingIndex && existingIndex.owner_id !== subject) fail('permission-denied', 'session index owner changed', 403)
    const currentRevision = Number(existingIndex?.text_revision ?? 0)
    const incomingRevision = Number(publishedResult.textRevision ?? 0)
    if (currentRevision > incomingRevision ||
      (currentRevision > 0 && currentRevision === incomingRevision && existingIndex?.text_version !== publishedResult.textVersion)) {
      fail('revision-conflict', 'session index has a different text head', 409)
    }
    if (textIndex && currentRevision === incomingRevision && existingIndex?.updated_at != null &&
      Number(existingIndex.synced_ms) === textIndex.syncedMs && existingIndex.turn_count === textIndex.turnCount &&
      existingIndex.latest_preview === textIndex.latestPreview && existingIndex.meaningful === textIndex.meaningful &&
      (!projectId || existingBinding)) {
      return {
        streamId: targetStreamId, adapterId: effectiveAdapterId, published: true,
        version: textIndex.textVersion, turnCount: textIndex.turnCount, meaningful: textIndex.meaningful,
        ...(replay ? { replay: true, latestPreview: textIndex.latestPreview } : {}),
        redactedTurns: publishedResult.redactedTurns,
        ...(existingBinding ? { projectSessionId: existingBinding.binding_id } : {}),
      }
    }
    if (replay && textIndex) {
      const head = await archiveSourceGet(callPlugin, { streamId: targetStreamId })
      if (!head.found || head.streamId !== targetStreamId || head.ownerId !== subject ||
        head.textVersion !== textIndex.textVersion || head.textRevision !== textIndex.textRevision || head.syncedMs !== textIndex.syncedMs) {
        fail('revision-conflict', 'session text head changed during replay', 409)
      }
    }

    if (!textIndex) {
      for (const file of publishedResult.touchedFiles ?? []) {
        if (typeof file === 'string' && file.trim() && touchedSet.size < 200) touchedSet.add(file.trim().slice(0, 512))
      }
      for (const file of existingIndex?.touched_files ?? []) {
        if (touchedSet.size < 200) touchedSet.add(file)
      }
    }
    const index = textIndex ?? {
      indexedRevision,
      tool,
      title: redactedTitle ?? publishedResult.title
        ?? (existingIndex?.updated_at != null && existingIndex.title ? existingIndex.title : undefined)
        ?? (src.title ? redactSessionText(src.title).text : src.identity!.nativeSessionId),
      cwd: redactedCwd ?? publishedResult.cwd ?? existingIndex?.cwd ?? null,
      repoIdentity: redactedRepo ?? publishedResult.repoIdentity ?? existingIndex?.repo_identity ?? null,
      touchedFiles: [...touchedSet],
      turnCount: publishedResult.turnCount && publishedResult.turnCount > 0 ? publishedResult.turnCount : (existingIndex?.turn_count ?? 0),
      latestPreview: publishedResult.latestPreview || existingIndex?.latest_preview || '',
      meaningful: Boolean(publishedResult.meaningful || existingIndex?.meaningful),
      textVersion: publishedResult.textVersion ?? existingIndex?.text_version ?? null,
      textRevision: publishedResult.textRevision ?? existingIndex?.text_revision ?? null,
      syncedMs: publishedResult.syncedMs ?? existingIndex?.synced_ms ?? null,
    }
    const sourceTitle = replay ? index.title : redactedTitle ?? existingIndex?.source_title ?? src.title ?? null
    await store.query('upsertSessionIndex', [
      targetStreamId,
      existingIndex?.owner_id ?? subject,
      existingIndex?.owner_peer ?? PROJECT_SESSION_OWNER,
      JSON.stringify(existingIndex?.identity ?? src.identity!),
      sourceTitle,
      normalizeTimestampParam(tx, existingIndex?.source_created_at ?? src.createdAt),
      Math.max(index.indexedRevision, Number(existingIndex?.indexed_revision ?? 0)),
      effectiveAdapterId,
      index.tool,
      index.title,
      index.cwd,
      index.repoIdentity,
      JSON.stringify(index.touchedFiles),
      index.turnCount,
      index.latestPreview,
      index.meaningful,
      index.textVersion,
      index.textRevision,
      index.syncedMs,
    ])

    let projectSessionId: string | undefined
    let reconciledTasks = 0
    if (projectId && targetSessionId && targetScope) {
      const previous = existingBinding?.revoked_at ? undefined : existingBinding
      if (!replay || !existingBinding) await store.query('claim', [
        targetSessionId,
        subject,
        PROJECT_SESSION_OWNER,
        canonical(targetScope),
        targetStreamId,
        previous?.latest_snapshot_id ?? null,
        previous?.latest_source_revision ?? 0,
      ])
      if (captureKey !== undefined && targetStreamId === streamId) {
        await recordSnapshotGrant(tx, streamId, captureKey, { bindingId: targetSessionId })
      }
      if (!existingBinding) {
        await store.query('setBindingGrantOrigin', [targetSessionId, explicitAssign ? 'explicit' : 'auto-attributed'])
      }
      const refreshed = (await store.query<BindingRow>('binding', [targetSessionId])).rows[0]
      if (refreshed && domainKey && (!refreshed.domain_key || (refreshed.attribution_source !== 'explicit' && refreshed.attribution_source !== 'task-inherited'))) {
        await store.query('setBindingDomain', [
          targetSessionId,
          domainKey,
          JSON.stringify(Array.isArray(refreshed.related_domain_keys) ? refreshed.related_domain_keys : []),
          attributionSource,
          domainKey,
          attributionSource,
        ])
      } else if (refreshed && !domainKey && !refreshed.domain_key && !previous && attributionSource === 'project-fallback') {
        await store.query('setBindingDomain', [
          targetSessionId,
          null,
          JSON.stringify(Array.isArray(refreshed.related_domain_keys) ? refreshed.related_domain_keys : []),
          'project-fallback',
          null,
          'project-fallback',
        ])
      }
      reconciledTasks = await reconcilePendingTaskLinks(tx, subject, effectiveAdapterId, src.identity!.nativeSessionId, projectId, targetSessionId)
      projectSessionId = targetSessionId
    }

    return {
      streamId: targetStreamId,
      adapterId: effectiveAdapterId,
      turnCount: index.turnCount,
      ...(textIndex ? { version: textIndex.textVersion, published: true } : {}),
      ...(replay ? { replay: true, latestPreview: index.latestPreview } : {}),
      redactedTurns: publishedResult.redactedTurns ?? 0,
      meaningful: index.meaningful,
      ...(projectSessionId ? { projectSessionId } : {}),
      ...(reconciledTasks > 0 ? { reconciledTasks } : {}),
    }
  })
}

interface JoinedBindingRow extends BindingRow, TextHead {
  identity: SessionSourceIdentity
  source_title: string | null
  source_created_at: Date
  indexed_revision: string | number | null
  adapter_id: string
  tool: string
  title: string
  cwd: string | null
  repo_identity: string | null
  touched_files: string[] | null
  turn_count: number
  latest_preview: string
  meaningful: boolean
  updated_at: Date | null
  snapshot?: SharedSnapshotRef | null
  native_revision?: number | string | null
  synced_at: Date | null
}

const PROJECT_QUERY_MAX_CONCURRENT = 6
const PROJECT_QUERY_MAX_PENDING = PROJECT_QUERY_MAX_CONCURRENT * 4
const PROJECT_QUERY_MAX_PENDING_PER_PROJECT = PROJECT_QUERY_MAX_PENDING / 2
let projectQueryInFlight = 0
const projectQueryQueues: Array<{ projectId: string; waiters: Array<() => void> }> = []

async function withProjectQuerySlot<T>(projectId: string, run: () => Promise<T>): Promise<T> {
  if (projectQueryInFlight < PROJECT_QUERY_MAX_CONCURRENT) {
    projectQueryInFlight += 1
  } else {
    const queue = projectQueryQueues.find(q => q.projectId === projectId)
    const pending = projectQueryQueues.reduce((sum, q) => sum + q.waiters.length, 0)
    if (pending >= PROJECT_QUERY_MAX_PENDING || (queue && queue.waiters.length >= PROJECT_QUERY_MAX_PENDING_PER_PROJECT)) {
      fail('capacity-exceeded', '项目会话查询队列已满，请稍后重试', 429)
    }
    await new Promise<void>(resolve => {
      if (queue) queue.waiters.push(resolve)
      else projectQueryQueues.push({ projectId, waiters: [resolve] })
    })
  }
  try {
    return await run()
  } finally {
    const queue = projectQueryQueues.shift()
    if (queue) {
      const next = queue.waiters.shift()!
      if (queue.waiters.length) projectQueryQueues.push(queue)
      next()
    } else {
      projectQueryInFlight -= 1
    }
  }
}

export async function handleProjectQuery(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  const projectId = str(input.projectId, 'projectId')
  return await withProjectQuerySlot(projectId, () => runProjectQuery(database, projectId, input, subject, callPlugin, helpers))
}

async function normalizeProjectBindings(
  database: Db,
  projectId: string,
  rows: readonly JoinedBindingRow[],
) {
  if (rows.length === 0) return []
  const scope = { kind: 'project-session' as const, projectId }
  const sessionIds = rows.map(r => r.binding_id)
  const streamIds = rows.map(r => r.stream_id)

  const refRows = await sessionManagementStore(database).query<TaskRefRow>('links', [projectId, sessionIds])
  const childRows = await sessionManagementStore(database).query<{ parent_stream_id: string; cnt: string }>('childCounts', [streamIds, canonical(scope), PROJECT_SESSION_OWNER])
  const parentRows = await sessionManagementStore(database).query<{
    stream_id: string
    parent_source_revision: string
    parent_session_id: string | null
    parent_owner_id: string | null
    parent_title: string | null
  }>('projectParents', [PROJECT_SESSION_OWNER, canonical(scope), streamIds])

  const refsBySession = new Map<string, ProjectSessionTaskLinkRef[]>()
  for (const r of refRows.rows) {
    const list = refsBySession.get(r.session_id) ?? []
    list.push(toTaskLinkRef(r))
    refsBySession.set(r.session_id, list)
  }
  const childCountByStream = new Map<string, number>(childRows.rows.map(r => [r.parent_stream_id, Number(r.cnt)]))
  const parentByStream = new Map(parentRows.rows.map(row => [row.stream_id, row]))

  return rows.map(row => {
    const isIndexed = row.updated_at != null
    const hasSnapshot = Boolean(row.snapshot || row.native_revision != null)
    const availability = textAvailability(row, isIndexed ? row.turn_count : 0)
    const { hasTextIndex } = availability
    const adapterId = normalizeCanonicalAdapterId((isIndexed ? row.adapter_id : undefined) ?? row.identity?.adapterId ?? (isIndexed ? row.tool : undefined))
    const descriptor = row.snapshot?.descriptor
    const turnCount = isIndexed
      ? row.turn_count
      : (typeof descriptor?.native?.turnCounter === 'number' ? descriptor.native.turnCounter : 0)
    const snapshotBytes = typeof descriptor?.native?.bytes === 'number'
      ? descriptor.native.bytes
      : (typeof descriptor?.content?.sizeBytes === 'number' ? descriptor.content.sizeBytes : undefined)
    const taskRefs = refsBySession.get(row.binding_id) ?? []
    const meaningful = row.meaningful === true || hasSnapshot || taskRefs.length > 0
    const childCount = childCountByStream.get(row.stream_id) ?? 0
    const parentRow = parentByStream.get(row.stream_id)
    const lineage = (parentRow || childCount > 0)
      ? {
          ...(parentRow?.parent_session_id ? { parentSessionId: parentRow.parent_session_id } : {}),
          ...(parentRow?.parent_owner_id ? { parentAuthorId: parentRow.parent_owner_id } : {}),
          ...(parentRow?.parent_title ? { parentTitle: redactSessionText(parentRow.parent_title).text } : {}),
          ...(parentRow ? { parentRevision: Number(parentRow.parent_source_revision) } : {}),
          childCount,
        }
      : undefined

    const syncedAt = iso(row.synced_at)
    const claimedAt = iso(row.claimed_at)
    const updatedAt = iso(row.updated_at) ?? syncedAt ?? claimedAt ?? iso(row.source_created_at) ?? new Date(0).toISOString()
    const createdAt = iso(row.source_created_at) ?? claimedAt ?? updatedAt
    const touchedFiles = Array.isArray(row.touched_files) ? row.touched_files : []
    const relatedDomainKeys = Array.isArray(row.related_domain_keys) ? row.related_domain_keys : []
    const snapshotState = hasSnapshot ? 'synced' : (hasTextIndex ? 'text-ready' : 'pending')
    const canContinue = hasSnapshot || hasTextIndex

    return {
      sessionId: row.binding_id,
      projectSessionId: row.binding_id,
      streamId: row.stream_id,
      nativeSessionId: row.identity.nativeSessionId,
      adapterId,
      tool: isIndexed ? row.tool : adapterId,
      toolDisplayName: adapterDisplayLabel(adapterId),
      title: (isIndexed && row.title ? row.title : undefined) || redactSessionText(row.source_title || row.identity.nativeSessionId).text,
      authorId: row.owner_id,
      cwd: row.cwd ?? descriptor?.source?.cwd ?? undefined,
      touchedFiles,
      turnCount,
      latestPreview: isIndexed ? row.latest_preview : '',
      meaningful,
      sourceKind: hasSnapshot ? (hasTextIndex ? 'both' : 'shared-snapshot') : (hasTextIndex ? 'domain-indexed' : 'shared-snapshot'),
      snapshotState,
      hasNativeSnapshot: hasSnapshot,
      ...availability,
      canContinue,
      ...(row.native_revision != null ? { latestRevision: Number(row.native_revision) } : {}),
      ...(row.snapshot ? { latestRevision: row.snapshot.sourceRevision, latestReadySnapshotRef: row.snapshot } : {}),
      ...(snapshotBytes !== undefined ? { snapshotBytes } : {}),
      domainKey: row.domain_key ?? null,
      relatedDomainKeys,
      attributionSource: row.attribution_source ?? 'explicit',
      grantOrigin: row.grant_origin ?? 'explicit',
      taskRefs,
      ...(lineage ? { lineage } : {}),
      ...(claimedAt ? { claimedAt } : {}),
      ...(syncedAt ? { syncedAt } : {}),
      updatedAt,
      createdAt,
    }
  })
}

async function runProjectQuery(
  database: PluginDatabase,
  projectId: string,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  await helpers.projectAccess(projectId, subject, callPlugin)

  const scope = { kind: 'project-session' as const, projectId }
  const visibilityMode = input.visibilityMode === 'all' ? 'all' : 'workspace'
  const meaningfulOnly = input.meaningfulOnly === true
  const taskLinkState = input.taskLinkState === 'linked' || input.taskLinkState === 'unlinked' ? input.taskLinkState : undefined
  const sourceKindFilter = input.sourceKind === 'shared-snapshot' || input.sourceKind === 'domain-indexed' ? input.sourceKind : undefined
  const domainKeyFilter = optStr(input.domainKey, 128)
  const domainKeysFilter = Array.isArray(input.domainKeys)
    ? input.domainKeys.map(d => optStr(d, 128)).filter((d): d is string => Boolean(d))
    : (domainKeyFilter ? [domainKeyFilter] : [])
  const taskIdFilter = optStr(input.taskId, 256)
  const nodeIdFilter = optStr(input.nodeId, 256)
  const adapterFilter = optStr(input.adapterId, 128) ? normalizeCanonicalAdapterId(optStr(input.adapterId, 128)) : undefined
  const authorFilter = optStr(input.authorId, 256)
  const queryText = optStr(input.query, 512)?.toLowerCase()
  const sinceMs = optStr(input.since, 64) ? Date.parse(optStr(input.since, 64)!) : undefined
  const untilMs = optStr(input.until, 64) ? Date.parse(optStr(input.until, 64)!) : undefined
  const sortBy = input.sortBy === 'syncedAt' || input.sortBy === 'turnCount' ? input.sortBy : 'activity'
  const includeFacets = input.includeFacets === true
  const limit = typeof input.limit === 'number' && Number.isSafeInteger(input.limit) && input.limit >= 1 && input.limit <= 100 ? input.limit : 50
  const position = typeof input.cursor === 'string' && input.cursor.startsWith('o:') ? Number(input.cursor.slice(2)) : 0
  const offset = Number.isSafeInteger(position) && position >= 0 ? position : 0
  const includeTotal = input.includeTotal === true && offset === 0
  const base = { projectId, scope: canonical(scope), meaningfulOnly: meaningfulOnly || visibilityMode === 'workspace' }
  const { sessions, count, facets } = await database.transaction(async tx => {
    const store = sessionManagementStore(tx)
    const { rows } = await store.query<JoinedBindingRow & { result_count: string | number }>(projectPage(tx, {
      ...base, domainKeys: domainKeysFilter, taskId: taskIdFilter, nodeId: nodeIdFilter, taskLinkState,
      sourceKind: sourceKindFilter, adapterId: adapterFilter, authorId: authorFilter, query: queryText,
      since: sinceMs, until: untilMs, sortBy, limit, offset, includeTotal,
    }))
    const sessions = await normalizeProjectBindings(tx, projectId, rows)
    const count = Number(rows[0]?.result_count ?? 0)
    const facets = includeFacets ? await readProjectFacets(tx, base, subject) : undefined
    return { sessions, count, facets }
  }, { readOnlySnapshot: true })
  const hasMore = count > limit
  return {
    contractVersion: 1,
    subject,
    projectId,
    domainKey: domainKeyFilter ?? null,
    sessions,
    ...(includeTotal ? { totalCount: count } : {}),
    hasMore,
    nextCursor: hasMore ? `o:${offset + limit}` : null,
    ...(facets ? { facets } : {}),
  }
}

async function readProjectFacets(tx: Db, base: { projectId: string; scope: string; meaningfulOnly: boolean }, subject: string) {
  const { rows } = await sessionManagementStore(tx).query<{
    kind: 'summary' | 'adapter' | 'domain'
    bucket: string
    total: string | number
    mine_count: string | number
    linked_count: string | number
    shared_count: string | number
  }>(projectAggregates(tx, base, subject))
  const summary = rows.find(row => row.kind === 'summary')!
  const total = Number(summary.total)
  const linkedCount = Number(summary.linked_count)
  const sharedSnapshotCount = Number(summary.shared_count)
  const buckets = (kind: 'domain' | 'adapter') => Object.fromEntries(
    rows.filter(row => row.kind === kind).map(row => [row.bucket, Number(row.total)]),
  )
  return {
    total, totalCount: total, mineCount: Number(summary.mine_count),
    linkedCount, unlinkedCount: total - linkedCount,
    sharedSnapshotCount, domainIndexedCount: total - sharedSnapshotCount,
    byDomain: buckets('domain'), byAdapter: buckets('adapter'),
  }
}

function textReadQueryParams(input: Json) {
  return {
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.version !== undefined ? { version: input.version } : {}),
    ...(input.view !== undefined ? { view: input.view } : {}),
    ...(input.fromTurn !== undefined ? { fromTurn: input.fromTurn } : {}),
    ...(input.lastTurns !== undefined ? { lastTurns: input.lastTurns } : {}),
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
  }
}

export async function handleProjectTextRead(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  const projectId = str(input.projectId, 'projectId')
  const sessionId = str(input.sessionId, 'sessionId')
  await helpers.projectAccess(projectId, subject, callPlugin)

  const scope = { kind: 'project-session' as const, projectId }
  const candidateRows = (await sessionManagementStore(database).query<JoinedBindingRow>('projectBindingByIdOrNative', [
    PROJECT_SESSION_OWNER,
    canonical(scope),
    sessionId,
  ])).rows
  const exactRow = candidateRows.find(r => r.binding_id === sessionId)
    ?? (candidateRows.length === 1 ? candidateRows[0] : undefined)
  if (!exactRow) {
    if (candidateRows.length > 1) {
      fail('revision-conflict', `multiple active sessions share nativeSessionId ${sessionId}; specify the unique sessionId`, 409)
    }
    fail('not-found', 'project session', 404)
  }
  if (!exactRow.text_version || !Number(exactRow.text_revision)) fail('content-missing', 'session text is not available', 404)
  if (!exactRow.meaningful && exactRow.native_revision == null) {
    const refs = (await sessionManagementStore(database).query<TaskRefRow>('linksForSession', [projectId, exactRow.binding_id])).rows
    if (!refs.length) fail('not-found', 'session text index is not available for trivial sessions', 404)
  }
  const result = await archiveTextRead(callPlugin, {
    streamId: exactRow.stream_id,
    scope: JSON.stringify([subject, projectId, exactRow.binding_id, exactRow.stream_id, exactRow.claimed_at]),
    query: textReadQueryParams(input),
  })
  await helpers.projectAccess(projectId, subject, callPlugin)
  const claim = (await sessionManagementStore(database).query<BindingRow>('active', [
    exactRow.binding_id, PROJECT_SESSION_OWNER, canonical(scope),
  ])).rows[0]
  if (!claim || claim.stream_id !== exactRow.stream_id || iso(claim.claimed_at) !== iso(exactRow.claimed_at)) fail('not-found', 'project session', 404)
  if (result.compact) return { ...result.page }
  const [match] = await normalizeProjectBindings(database, projectId, [exactRow])
  return { contractVersion: 1, subject, projectId, session: match, ...result.page }
}

export async function handlePersonalSessionGet(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
): Promise<PersonalSessionEntry> {
  const sessionId = str(input.sessionId, 'sessionId')
  const src = await archiveSourceGet(callPlugin, { ownerId: subject, idOrNative: sessionId })
  if (!src.found || !src.streamId || !src.identity || src.ownerId !== subject) {
    fail('not-found', 'personal session', 404)
  }
  const indexRow = (await sessionManagementStore(database).query<SessionIndexRow>('sessionIndex', [src.streamId])).rows[0]
  const isIndexed = indexRow?.updated_at != null
  const turnCount = src.turnCount ?? (isIndexed ? indexRow.turn_count : undefined)
  const availability = textAvailability(
    { stream_id: src.streamId, text_version: src.textVersion ?? null, text_revision: src.textRevision ?? null, synced_ms: src.syncedMs ?? null },
    turnCount ?? 0,
  )
  const personalScope = src.scope && typeof src.scope === 'object' && isPersonalSessionScope(src.scope as PersonalSessionScope)
    ? src.scope as PersonalSessionScope
    : undefined
  const cwd = indexRow?.cwd ?? src.cwd ?? src.latestSnapshot?.descriptor?.source?.cwd ?? undefined
  const syncedAt = iso(src.syncedAt)
  const title = (isIndexed && indexRow.title ? indexRow.title : undefined)
    || redactSessionText(src.title || src.identity.nativeSessionId).text
  const sourceRevision = src.latestSnapshot
    ? src.latestSnapshot.sourceRevision
    : Number(src.latestSourceRevision ?? 0)
  const meaningful = isIndexed
    ? (indexRow.meaningful || Boolean(src.latestSnapshot))
    : (src.meaningful != null ? (src.meaningful || Boolean(src.latestSnapshot)) : undefined)
  return {
    sessionId: src.identity.nativeSessionId,
    streamId: src.streamId,
    ...(src.bindingId && personalScope && src.scopeRevision != null
      ? { bindingId: src.bindingId, scope: personalScope, scopeRevision: Number(src.scopeRevision) }
      : {}),
    title,
    adapterId: src.identity.adapterId,
    instanceId: src.identity.instanceId,
    nativeSessionId: src.identity.nativeSessionId,
    ownerId: src.ownerId,
    identity: src.identity,
    ...(src.latestSnapshot ? { latestReadySnapshotRef: src.latestSnapshot } : {}),
    ...(syncedAt ? { syncedAt } : {}),
    ...availability,
    sourceRevision,
    ...(cwd ? { cwd } : {}),
    ...(turnCount != null ? { turnCount } : {}),
    ...(meaningful != null ? { meaningful } : {}),
  }
}

export async function handlePersonalSessionTextRead(
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
): Promise<Record<string, unknown>> {
  const sessionId = str(input.sessionId, 'sessionId')
  const src = await archiveSourceGet(callPlugin, { ownerId: subject, idOrNative: sessionId })
  if (!src.found || !src.streamId || !src.identity || src.ownerId !== subject) {
    fail('not-found', 'personal session', 404)
  }
  const result = await archiveTextRead(callPlugin, {
    streamId: src.streamId,
    scope: JSON.stringify([subject, 'personal-session', src.streamId]),
    query: textReadQueryParams(input),
  })
  if (result.compact) return { ...result.page }
  return {
    contractVersion: 1,
    subject,
    sessionId: src.identity.nativeSessionId,
    streamId: src.streamId,
    ...result.page,
  }
}

export async function handleProjectDomainSet(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  const projectId = str(input.projectId, 'projectId')
  const sessionId = str(input.sessionId, 'sessionId')
  const domainKey = input.domainKey === null ? null : str(input.domainKey, 'domainKey', 128)
  const access = await helpers.projectAccess(projectId, subject, callPlugin)
  const scope = { kind: 'project-session' as const, projectId }

  if (domainKey !== null) {
    if (helpers.hasPeerPlugin && !helpers.hasPeerPlugin('project-blueprint-server')) {
      return fail('not-found', 'project blueprint plugin is not deployed', 404)
    }
    if (!callPlugin) return fail('permission-denied', 'project blueprint service required', 403)
    const bp = await callPlugin('project-blueprint-server', { action: 'project.blueprint.get', projectId }) as {
      blueprint?: { domains?: Array<{ key?: unknown }> } | null
    } | null
    const blueprint = bp && typeof bp === 'object' ? bp.blueprint : null
    if (!blueprint || !Array.isArray(blueprint.domains)) {
      fail('not-found', 'project blueprint does not exist', 404)
    }
    if (!blueprint.domains.some(d => d && typeof d === 'object' && d.key === domainKey)) {
      fail('not-found', `blueprint domain does not exist: ${domainKey}`, 404)
    }
  }

  return await database.transaction(async tx => {
    await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${sessionId}`])
    const binding = (await sessionManagementStore(tx).query<BindingRow>('active', [sessionId, PROJECT_SESSION_OWNER, canonical(scope)])).rows[0]
    if (!binding) fail('not-found', 'project session', 404)
    if (binding.owner_id !== subject && !access.manage) {
      fail('permission-denied', 'only session author or project manager can update session domain', 403)
    }
    const refs = (await sessionManagementStore(tx).query<TaskRefRow>('linksForSession', [projectId, sessionId])).rows
    if (hasTaskOwnedDomain(refs)) {
      fail('revision-conflict', 'domain-inherited-from-task: session domain is inherited from linked task', 409)
    }
    const nextAttribution = domainKey !== null ? 'explicit' : 'project-fallback'
    await sessionManagementStore(tx).query('setBindingDomain', [
      sessionId,
      domainKey,
      JSON.stringify([]),
      nextAttribution,
      domainKey,
      nextAttribution,
    ])
    return {
      contractVersion: 1,
      subject,
      projectId,
      sessionId,
      domainKey,
      attributionSource: nextAttribution,
    }
  })
}

export async function handleProjectDomainStats(
  database: PluginDatabase,
  input: Json,
  subject: string,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  const projectId = str(input.projectId, 'projectId')
  await helpers.projectAccess(projectId, subject, callPlugin)
  const scope = { kind: 'project-session' as const, projectId }
  const weekCutoff = Date.now() - 7 * 86_400_000
  const { rows } = await sessionManagementStore(database).query<{
    domain_key: string
    total: string | number
    recent_count: string | number
  }>(projectAggregates(database, { projectId, scope: canonical(scope), meaningfulOnly: true }, subject, weekCutoff))
  const totalByDomain = Object.fromEntries(rows.map(row => [row.domain_key, Number(row.total)]))
  const recent7dByDomain = Object.fromEntries(rows.filter(row => Number(row.recent_count) > 0)
    .map(row => [row.domain_key, Number(row.recent_count)]))
  return { contractVersion: 1, subject, projectId, totalByDomain, recent7dByDomain }
}

export async function handlePendingTaskLinkRegister(
  database: PluginDatabase,
  input: Json,
  subject: string,
  caller: PluginCaller | undefined,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  if (caller?.componentId !== 'team-collaboration-server') {
    fail('permission-denied', 'pending task link registration requires team-collaboration-server', 403)
  }
  const projectId = str(input.projectId, 'projectId')
  await helpers.projectAccess(projectId, subject, callPlugin)
  const adapterId = normalizeCanonicalAdapterId(str(input.adapterId, 'adapterId', 128))
  const nativeSessionId = str(input.nativeSessionId, 'nativeSessionId', 256)
  const taskId = str(input.taskId, 'taskId', 256)
  const nodeId = optStr(input.nodeId, 256) ?? null
  const roundId = optStr(input.roundId, 256) ?? null
  const linkId = optStr(input.linkId, 256) ?? `auto-${sha(JSON.stringify([projectId, taskId, nodeId, adapterId, nativeSessionId])).slice(0, 24)}`
  const label = optStr(input.label, 256) ?? (nodeId ? `任务 ${taskId} / 节点 ${nodeId}` : `任务 ${taskId}`)
  const taskMeta = parseTaskMeta(input.taskMeta)
  const scope = { kind: 'project-session' as const, projectId }

  return await database.transaction(async tx => {
    await sessionManagementStore(tx).query('lock', [`pending-task-link:${subject}:${adapterId}:${nativeSessionId}:${projectId}`])
    const existing = (await sessionManagementStore(tx).query<BindingRow>('findBindingByNative', [
      subject,
      PROJECT_SESSION_OWNER,
      canonical(scope),
      adapterId,
      nativeSessionId,
    ])).rows[0]

    if (existing) {
      await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${existing.binding_id}`])
      const live = (await sessionManagementStore(tx).query<BindingRow>('active', [existing.binding_id, PROJECT_SESSION_OWNER, canonical(scope)])).rows[0]
      if (live) {
        const existingRef = (await sessionManagementStore(tx).query<{ reference_id: string; link_id: string | null }>(
          'activeReferenceForScope',
          [projectId, live.binding_id, taskId, nodeId],
        )).rows[0]
        const effectiveLinkId = existingRef?.link_id ?? await allocateLinkId(tx, 'auto', linkId)
        const refId = existingRef?.reference_id ?? `task-link:${sha(JSON.stringify([projectId, taskId, nodeId, effectiveLinkId, live.binding_id])).slice(0, 32)}`
        await sessionManagementStore(tx).query('link', [
          refId,
          projectId,
          live.binding_id,
          label,
          taskId,
          nodeId,
          roundId,
          effectiveLinkId,
          subject,
          taskMeta?.taskTitle ?? null,
          taskMeta?.displayKey ?? null,
          taskMeta?.nodeTitle ?? null,
          taskMeta?.primaryDomain ?? null,
          JSON.stringify(taskMeta?.relatedDomains ?? []),
        ])
        await recomputeBindingTaskDomains(tx, projectId, live.binding_id)
        return { linked: true, pending: false, sessionId: live.binding_id, linkId: effectiveLinkId, referenceId: refId, existing: Boolean(existingRef) }
      }
    }

    const existingPending = (await sessionManagementStore(tx).query<{ link_id: string }>(
      'pendingTaskLinkForScope',
      [subject, adapterId, nativeSessionId, projectId, taskId, nodeId],
    )).rows[0]
    const pendingLinkId = existingPending?.link_id ?? linkId
    await sessionManagementStore(tx).query('upsertPendingTaskLink', [
      subject,
      adapterId,
      nativeSessionId,
      projectId,
      taskId,
      nodeId,
      roundId,
      pendingLinkId,
      label,
      taskMeta?.taskTitle ?? null,
      taskMeta?.displayKey ?? null,
      taskMeta?.nodeTitle ?? null,
      taskMeta?.primaryDomain ?? null,
      JSON.stringify(taskMeta?.relatedDomains ?? []),
    ])
    return { linked: false, pending: true, linkId: pendingLinkId }
  })
}

export async function handleTaskLinksBatch(
  database: PluginDatabase,
  input: Json,
  subject: string,
  caller: PluginCaller | undefined,
  callPlugin: CallBusinessPlugin | undefined,
  helpers: UnifiedHelpers,
): Promise<Record<string, unknown>> {
  if (caller?.componentId !== 'team-collaboration-server') {
    fail('permission-denied', 'batch task link requires team-collaboration-server', 403)
  }
  const projectId = str(input.projectId, 'projectId')
  await helpers.projectAccess(projectId, subject, callPlugin)
  const scope = { kind: 'project-session' as const, projectId }

  if (Array.isArray(input.links)) {
    if (input.links.length === 0 || input.links.length > 200) {
      fail('invalid-input', 'links must be a non-empty array of at most 200 items', 400)
    }
    let linkedCount = 0
    let pendingCount = 0
    let failedCount = 0
    const items: Array<Record<string, unknown>> = []
    await database.transaction(async tx => {
      for (const rawItem of input.links as unknown[]) {
        if (!isRecord(rawItem)) {
          failedCount += 1
          items.push({ status: 'failed', reason: 'link item must be an object' })
          continue
        }
        const taskId = str(rawItem.taskId, 'link.taskId', 256)
        const nodeId = optStr(rawItem.nodeId, 256) ?? null
        const roundId = optStr(rawItem.roundId, 256) ?? null
        const requestedLinkId = optStr(rawItem.linkId, 256)
        const label = optStr(rawItem.label, 256) ?? (nodeId ? `任务 ${taskId} / 节点 ${nodeId}` : `任务 ${taskId}`)
        const taskMeta = parseTaskMeta(rawItem.taskMeta)
        const explicitSessionId = optStr(rawItem.sessionId, 256)
        const rawAdapterId = optStr(rawItem.adapterId, 128)
        const nativeSessionId = optStr(rawItem.nativeSessionId, 256)

        let targetSessionId: string | undefined
        if (explicitSessionId) {
          await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${explicitSessionId}`])
          const binding = (await sessionManagementStore(tx).query<BindingRow>('active', [explicitSessionId, PROJECT_SESSION_OWNER, canonical(scope)])).rows[0]
          if (binding) targetSessionId = binding.binding_id
          else {
            failedCount += 1
            items.push({ taskId, ...(nodeId ? { nodeId } : {}), sessionId: explicitSessionId, status: 'failed', reason: 'project session not found' })
            continue
          }
        } else if (rawAdapterId && nativeSessionId) {
          const normAdapter = normalizeCanonicalAdapterId(rawAdapterId)
          await sessionManagementStore(tx).query('lock', [`pending-task-link:${subject}:${normAdapter}:${nativeSessionId}:${projectId}`])
          const binding = (await sessionManagementStore(tx).query<BindingRow>('findBindingByNative', [
            subject,
            PROJECT_SESSION_OWNER,
            canonical(scope),
            normAdapter,
            nativeSessionId,
          ])).rows[0]
          if (binding) {
            await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${binding.binding_id}`])
            const live = (await sessionManagementStore(tx).query<BindingRow>('active', [binding.binding_id, PROJECT_SESSION_OWNER, canonical(scope)])).rows[0]
            if (live) targetSessionId = live.binding_id
          }
          if (!targetSessionId) {
            const existingPending = (await sessionManagementStore(tx).query<{ link_id: string }>(
              'pendingTaskLinkForScope',
              [subject, normAdapter, nativeSessionId, projectId, taskId, nodeId],
            )).rows[0]
            const linkId = existingPending?.link_id ?? requestedLinkId ?? `batch-${sha(JSON.stringify([projectId, taskId, nodeId, normAdapter, nativeSessionId])).slice(0, 24)}`
            await sessionManagementStore(tx).query('upsertPendingTaskLink', [
              subject,
              normAdapter,
              nativeSessionId,
              projectId,
              taskId,
              nodeId,
              roundId,
              linkId,
              label,
              taskMeta?.taskTitle ?? null,
              taskMeta?.displayKey ?? null,
              taskMeta?.nodeTitle ?? null,
              taskMeta?.primaryDomain ?? null,
              JSON.stringify(taskMeta?.relatedDomains ?? []),
            ])
            pendingCount += 1
            items.push({ taskId, ...(nodeId ? { nodeId } : {}), adapterId: normAdapter, nativeSessionId, linkId, status: 'pending' })
            continue
          }
        } else {
          failedCount += 1
          items.push({ taskId, ...(nodeId ? { nodeId } : {}), status: 'failed', reason: 'sessionId or adapterId + nativeSessionId is required' })
          continue
        }

        const existingRef = (await sessionManagementStore(tx).query<{ reference_id: string; link_id: string | null }>(
          'activeReferenceForScope',
          [projectId, targetSessionId, taskId, nodeId],
        )).rows[0]
        const linkId = existingRef?.link_id ?? await allocateLinkId(tx, 'batch', requestedLinkId ?? `batch-${sha(JSON.stringify([projectId, taskId, nodeId, targetSessionId])).slice(0, 24)}`)
        const refId = existingRef?.reference_id ?? `task-link:${sha(JSON.stringify([projectId, taskId, nodeId, linkId, targetSessionId])).slice(0, 32)}`
        await sessionManagementStore(tx).query('link', [
          refId,
          projectId,
          targetSessionId,
          label,
          taskId,
          nodeId,
          roundId,
          linkId,
          subject,
          taskMeta?.taskTitle ?? null,
          taskMeta?.displayKey ?? null,
          taskMeta?.nodeTitle ?? null,
          taskMeta?.primaryDomain ?? null,
          JSON.stringify(taskMeta?.relatedDomains ?? []),
        ])
        await recomputeBindingTaskDomains(tx, projectId, targetSessionId)
        linkedCount += 1
        items.push({ taskId, ...(nodeId ? { nodeId } : {}), sessionId: targetSessionId, linkId, referenceId: refId, status: 'linked', ...(existingRef ? { existing: true } : {}) })
      }
    })
    return { projectId, linked: linkedCount, pending: pendingCount, failed: failedCount, items }
  }

  const taskId = str(input.taskId, 'taskId', 256)
  const nodeId = optStr(input.nodeId, 256) ?? null
  const roundId = optStr(input.roundId, 256) ?? null
  const label = optStr(input.label, 256) ?? (nodeId ? `任务 ${taskId} / 节点 ${nodeId}` : `任务 ${taskId}`)
  const taskMeta = parseTaskMeta(input.taskMeta)
  if (!Array.isArray(input.sessionIds) || input.sessionIds.length === 0 || input.sessionIds.length > 200) {
    fail('invalid-input', 'sessionIds must be a non-empty array of at most 200 ids', 400)
  }
  const sessionIds = [...new Set(input.sessionIds.map(item => str(item, 'sessionId', 256)))]

  const linked: string[] = []
  const failed: Array<{ sessionId: string; reason: string }> = []
  await database.transaction(async tx => {
    for (const sessionId of sessionIds) {
      await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${sessionId}`])
      const binding = (await sessionManagementStore(tx).query<BindingRow>('active', [sessionId, PROJECT_SESSION_OWNER, canonical(scope)])).rows[0]
      if (!binding) {
        failed.push({ sessionId, reason: 'project session not found' })
        continue
      }
      const existingRef = (await sessionManagementStore(tx).query<{ reference_id: string; link_id: string | null }>(
        'activeReferenceForScope',
        [projectId, sessionId, taskId, nodeId],
      )).rows[0]
      const linkId = existingRef?.link_id ?? `batch-${sha(JSON.stringify([projectId, taskId, nodeId, sessionId])).slice(0, 24)}`
      const refId = existingRef?.reference_id ?? `task-link:${sha(JSON.stringify([projectId, taskId, nodeId, linkId, sessionId])).slice(0, 32)}`
      await sessionManagementStore(tx).query('link', [
        refId,
        projectId,
        sessionId,
        label,
        taskId,
        nodeId,
        roundId,
        linkId,
        subject,
        taskMeta?.taskTitle ?? null,
        taskMeta?.displayKey ?? null,
        taskMeta?.nodeTitle ?? null,
        taskMeta?.primaryDomain ?? null,
        JSON.stringify(taskMeta?.relatedDomains ?? []),
      ])
      await recomputeBindingTaskDomains(tx, projectId, sessionId)
      linked.push(sessionId)
    }
  })
  return { projectId, taskId, linked, failed }
}

export async function handleReferenceUpdateTaskMeta(
  database: PluginDatabase,
  input: Json,
  caller: PluginCaller | undefined,
): Promise<Record<string, unknown>> {
  if (caller?.componentId !== 'team-collaboration-server') {
    fail('permission-denied', 'task meta updates require team-collaboration-server', 403)
  }
  const projectId = str(input.projectId, 'projectId')
  const taskId = str(input.taskId, 'taskId')
  const taskMeta = parseTaskMeta(input.taskMeta) ?? {}
  return await database.transaction(async tx => {
    const metaParams = [
      projectId,
      taskId,
      taskMeta.taskTitle ?? null,
      taskMeta.displayKey ?? null,
      taskMeta.nodeTitle ?? null,
      taskMeta.primaryDomain ?? null,
      JSON.stringify(taskMeta.relatedDomains ?? []),
    ]
    await sessionManagementStore(tx).query('updateTaskMeta', metaParams)
    await sessionManagementStore(tx).query('updatePendingTaskMeta', metaParams)
    const affected = (await sessionManagementStore(tx).query<{ session_id: string }>('sessionsForTask', [projectId, taskId])).rows
    for (const row of affected) {
      await sessionManagementStore(tx).query('lock', [`project-session.claim:${projectId}:${row.session_id}`])
      await recomputeBindingTaskDomains(tx, projectId, row.session_id)
    }
    return { projectId, taskId, updatedCount: affected.length }
  })
}

export async function handleReferencesForTask(
  database: PluginDatabase,
  input: Json,
  caller: PluginCaller | undefined,
): Promise<Record<string, unknown>> {
  if (caller?.componentId !== 'team-collaboration-server') {
    fail('permission-denied', 'task reference listing requires team-collaboration-server', 403)
  }
  const projectId = str(input.projectId, 'projectId')
  const taskId = str(input.taskId, 'taskId')
  const linkId = optStr(input.linkId, 256)
  if (linkId) {
    const includeRemoved = input.includeRemoved === true
    const row = (await sessionManagementStore(database).query<{
      reference_id: string
      project_id: string
      session_id: string
      task_id: string | null
      node_id: string | null
      round_id: string | null
      link_id: string | null
      created_by: string
      created_at: Date
      removed_at: Date | null
    }>('referenceByLinkId', [linkId])).rows[0]
    if (!row || (!includeRemoved && row.removed_at)) {
      return { projectId, taskId, references: [] }
    }
    return {
      projectId,
      taskId,
      references: [{
        referenceId: row.reference_id,
        projectId: row.project_id,
        sessionId: row.session_id,
        taskId: row.task_id ?? taskId,
        nodeId: row.node_id ?? null,
        roundId: row.round_id ?? null,
        linkId: row.link_id ?? linkId,
        createdBy: row.created_by,
        createdAt: new Date(row.created_at).toISOString(),
        ...(row.removed_at ? { removedAt: new Date(row.removed_at).toISOString() } : {}),
      }],
    }
  }
  const rows = (await sessionManagementStore(database).query<{
    reference_id: string
    session_id: string
    task_id: string | null
    node_id: string | null
    round_id: string | null
    link_id: string | null
    created_by: string
    created_at: Date
  }>('referencesForTask', [projectId, taskId])).rows
  return {
    projectId,
    taskId,
    references: rows.map(row => ({
      referenceId: row.reference_id,
      projectId,
      sessionId: row.session_id,
      taskId: row.task_id ?? taskId,
      nodeId: row.node_id ?? null,
      roundId: row.round_id ?? null,
      linkId: row.link_id ?? null,
      createdBy: row.created_by,
      createdAt: new Date(row.created_at).toISOString(),
    })),
  }
}
