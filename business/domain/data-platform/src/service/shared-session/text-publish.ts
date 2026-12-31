// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { PluginDatabase } from '@icode-teams/plugin-sdk/host'
import { SharedSessionError, type SessionSourceIdentity } from '@icode-teams/internal-session-ui/session-sharing'
import { normalizeCanonicalAdapterId, redactSessionText } from './redact.js'
import { sessionStore } from './store.js'
import type { SessionTextObjects } from './text-objects.js'
import {
  checkTextUpdate,
  indexedVersion,
  prepareSessionText,
  publishSessionText,
  versionRow,
  type PreparedSessionText,
  type TextIndex,
} from './text-version.js'

type Json = Record<string, unknown>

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
const toIso = (value: Date | string | number): string => (value instanceof Date ? value : new Date(value)).toISOString()

interface SourceRow {
  stream_id: string
  owner_id: string
  owner_peer: string
  identity: SessionSourceIdentity
  title: string | null
  created_at: Date
}

function archiveIndex(index: TextIndex) {
  return {
    streamId: index.stream_id,
    adapterId: index.adapter_id,
    tool: index.tool,
    title: index.title,
    cwd: index.cwd,
    repoIdentity: index.repo_identity,
    touchedFiles: index.touched_files,
    turnCount: index.turn_count,
    latestPreview: index.latest_preview,
    meaningful: index.meaningful,
    indexedRevision: Number(index.indexed_revision),
    textVersion: index.text_version,
    textRevision: index.text_revision != null ? Number(index.text_revision) : null,
    syncedMs: index.synced_ms != null ? Number(index.synced_ms) : null,
    updatedAt: toIso(index.updated_at),
  }
}

export async function handleArchiveTextPublish(
  database: PluginDatabase,
  input: Json,
  textObjects: SessionTextObjects,
): Promise<Record<string, unknown>> {
  const streamId = str(input.streamId, 'streamId')
  const ownerId = str(input.ownerId, 'ownerId')
  const tool = optStr(input.tool, 128) ?? optStr(input.adapterId, 128) ?? 'unknown'
  const adapterId = normalizeCanonicalAdapterId(optStr(input.adapterId, 128) ?? tool)
  const projectId = input.projectId === undefined || input.projectId === null ? undefined : str(input.projectId, 'projectId')
  const writerId = input.writerId === undefined ? streamId : str(input.writerId, 'writerId')
  const probe = isRecord(input.text) && input.text.probe === true
  if (Object.hasOwn(input, 'turns')) fail('invalid-input', 'use text.messages to publish session text', 400)
  const text = input.text === undefined || probe ? undefined : checkTextUpdate(input.text)
  const indexedRevision = typeof input.indexedRevision === 'number' && Number.isSafeInteger(input.indexedRevision) && input.indexedRevision >= 0
    ? input.indexedRevision
    : 0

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
  const preSrc = (await sessionStore(database).query<{ owner_id: string; identity: SessionSourceIdentity }>('sourceIdentity', [streamId])).rows[0]
  if (!preSrc) fail('not-found', 'source stream', 404)
  if (preSrc.owner_id !== ownerId) fail('permission-denied', 'only the stream owner can update its index', 403)

  const transact = (prepared?: PreparedSessionText) => database.transaction(async tx => {
    const store = sessionStore(tx)
    await store.query('lock', [`project-session.stream:${streamId}`])
    const src = (await store.query<SourceRow>('source', [streamId])).rows[0]
    if (!src) fail('not-found', 'source stream', 404)
    if (src.owner_id !== ownerId) fail('permission-denied', 'only the stream owner can update its index', 403)
    const effectiveAdapterId = src.identity?.adapterId ? normalizeCanonicalAdapterId(src.identity.adapterId) : adapterId

    const existingIndex = (await store.query<TextIndex>('textIndex', [streamId])).rows[0]
    if (probe) {
      const version = indexedVersion(existingIndex)
      const head = version && isRecord(input.text) && 'recoverFrom' in input.text
        ? await versionRow(tx, streamId, version) : undefined
      const recoverable = head && isRecord(input.text) && head.base_version === input.text.recoverFrom
        && head.writer_id === writerId && head.project_id === (projectId ?? null)
      return { probe: true, streamId, version, turnCount: existingIndex?.turn_count ?? 0, ...(recoverable ? { recoverable: true } : {}) }
    }
    if (input.expectedVersion !== undefined && input.expectedVersion !== indexedVersion(existingIndex)) {
      fail('revision-conflict', 'session text version has changed', 409)
    }

    const mergedTouched = new Set(touchedSet)
    let turnCount = existingIndex?.turn_count ?? 0
    let latestPreview = existingIndex?.latest_preview ?? ''
    let meaningful = existingIndex?.meaningful ?? false
    let redactedTurns = 0

    if (text) {
      const result = await publishSessionText(tx, prepared, streamId, projectId, existingIndex, text, writerId)
      if (result.stage) return { prepare: () => prepareSessionText(database, textObjects, streamId, existingIndex, text, result.fresh) }
      if (result.replay && result.published && text.final) {
        if (!existingIndex || indexedVersion(existingIndex) !== result.version || existingIndex.synced_ms == null) {
          fail('revision-conflict', 'published session text head is unavailable', 409)
        }
        return { ...result, ...archiveIndex(existingIndex) }
      }
      if (!result.published || result.replay) {
        return { streamId, adapterId: effectiveAdapterId, ...result }
      }
      ;({ turnCount, latestPreview, meaningful, redactedTurns } = result)
      for (const message of text.messages) {
        for (const path of message.touchedFiles ?? []) if (mergedTouched.size < 200) mergedTouched.add(path)
      }
    }
    if (!text || text.offset >= (existingIndex?.turn_count ?? 0) && input.touchedFiles === undefined) {
      for (const file of existingIndex?.touched_files ?? []) if (mergedTouched.size < 200) mergedTouched.add(file)
    }

    const resolvedTitle = redactedTitle ?? existingIndex?.title ?? (src.title ? redactSessionText(src.title).text : src.identity.nativeSessionId)
    const resolvedCwd = redactedCwd ?? existingIndex?.cwd ?? null
    const resolvedRepo = redactedRepo ?? existingIndex?.repo_identity ?? null
    const resolvedIndexedRevision = Math.max(indexedRevision, Number(existingIndex?.indexed_revision ?? 0))

    await store.query('upsertTextIndex', [
      streamId,
      resolvedIndexedRevision,
      effectiveAdapterId,
      tool,
      resolvedTitle,
      resolvedCwd,
      resolvedRepo,
      JSON.stringify([...mergedTouched]),
      turnCount,
      latestPreview,
      meaningful,
    ])
    if (redactedTitle) {
      await store.query('setTitle', [streamId, redactedTitle])
    }

    const saved = (await store.query<TextIndex>('textIndex', [streamId])).rows[0]!
    return {
      ...archiveIndex(saved),
      redactedTurns,
      ...(text ? { version: text.version, published: true } : {}),
      identity: src.identity,
      ownerId: src.owner_id,
      ownerPeer: src.owner_peer,
      sourceTitle: resolvedTitle,
      sourceCreatedAt: toIso(src.created_at),
    }
  })

  const initial = await transact()
  if ('prepare' in initial && typeof initial.prepare === 'function') {
    const prepared = await initial.prepare()
    return await transact(prepared)
  }
  return initial
}
