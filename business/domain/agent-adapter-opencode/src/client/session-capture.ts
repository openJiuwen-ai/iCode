// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { ensurePrivateDirectory } from '@icode-teams/plugin-sdk/node/permissions'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { SESSION_CAPTURE_MAX_LIMIT, type SessionCaptureListCommand, type SessionCaptureListItem, type SessionCaptureListResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'
import { checkedSessionImportProvenance, type SessionImportProvenance } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import-provenance'
import { readImportRecord, removeImportRecord, saveImportRecord } from './import-record.js'
import type { OpenCodeNativeSessions } from './native-sessions.js'
import { extractOpenCodeDirectory } from './session-snapshot.js'

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export interface OpenCodeImportProvenanceRecord {
  contractVersion: 1
  provenance: SessionImportProvenance
  importedUpdatedAt: number | null
}

export function openCodeImportProvenancePath(dataDir: string, sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex')
  return join(dataDir, 'import-provenance', `${hash}.json`)
}

export async function writeOpenCodeImportProvenance(
  dataDir: string,
  provenance: SessionImportProvenance,
  importedUpdatedAt: number | null,
): Promise<string> {
  const validated = checkedSessionImportProvenance(provenance, provenance.nativeSessionId)
  const dir = join(dataDir, 'import-provenance')
  await ensurePrivateDirectory(dir)
  const filePath = openCodeImportProvenancePath(dataDir, validated.nativeSessionId)
  const record: OpenCodeImportProvenanceRecord = {
    contractVersion: 1,
    provenance: validated,
    importedUpdatedAt,
  }
  await saveImportRecord(filePath, record)
  return filePath
}

export async function deleteOpenCodeImportProvenance(
  dataDir: string,
  sessionId: string,
): Promise<void> {
  if (!dataDir) return
  const filePath = openCodeImportProvenancePath(dataDir, sessionId)
  await removeImportRecord(filePath)
}

export async function readOpenCodeImportProvenance(
  dataDir: string,
  sessionId: string,
): Promise<OpenCodeImportProvenanceRecord | undefined> {
  if (!dataDir) return undefined
  const filePath = openCodeImportProvenancePath(dataDir, sessionId)
  const raw = await readImportRecord<OpenCodeImportProvenanceRecord>(filePath)
  if (!raw) return undefined
  if (
    raw.contractVersion !== 1
    || !isObject(raw.provenance)
    || (raw.importedUpdatedAt !== null && (typeof raw.importedUpdatedAt !== 'number' || !Number.isFinite(raw.importedUpdatedAt)))
  ) {
    throw new Error('Invalid OpenCode import provenance ledger record')
  }
  checkedSessionImportProvenance(raw.provenance, sessionId)
  return raw
}

function parseSessionSummary(raw: unknown): { sessionId: string; updatedAtMs: number; cwd?: string; title?: string } {
  if (!isObject(raw) || typeof raw.id !== 'string' || !raw.id) {
    throw new Error('Invalid OpenCode session inventory entry')
  }
  const time = isObject(raw.time) ? raw.time : undefined
  const updated = Number(time?.updated)
  if (!Number.isFinite(updated) || updated < 0) {
    throw new Error('Invalid OpenCode session updated timestamp')
  }
  const cwd = extractOpenCodeDirectory(raw)
  return {
    sessionId: raw.id,
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim().slice(0, 256) } : {}),
    updatedAtMs: Math.trunc(updated),
    ...(cwd ? { cwd } : {}),
  }
}

export async function listOpenCodeCaptureSessions(
  service: OpenCodeNativeSessions,
  dataDir: string,
  command: SessionCaptureListCommand,
): Promise<SessionCaptureListResult> {
  const limit = command.limit ?? SESSION_CAPTURE_MAX_LIMIT
  const items: SessionCaptureListItem[] = []

  const maybeAdmit = async (rawEntry: unknown) => {
    const parsed = parseSessionSummary(rawEntry)
    if (command.modifiedAfterMs !== undefined && parsed.updatedAtMs <= command.modifiedAfterMs) {
      return
    }
    const provenance = await readOpenCodeImportProvenance(dataDir, parsed.sessionId)
    if (provenance) {
      if (provenance.importedUpdatedAt === null || parsed.updatedAtMs <= provenance.importedUpdatedAt) {
        return
      }
    }
    items.push({
      sessionId: parsed.sessionId,
      watermark: String(parsed.updatedAtMs),
      updatedAtMs: parsed.updatedAtMs,
      ...(parsed.title ? { title: parsed.title } : {}),
      ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    })
  }

  if (command.targetSessionIds) {
    for (const targetId of command.targetSessionIds) {
      if (items.length >= limit) break
      let response: unknown
      try {
        response = await service.httpJson(`/api/session/${encodeURIComponent(targetId)}`)
      } catch (error) {
        if ((error as { status?: number }).status === 404) continue
        throw error
      }
      const data = isObject(response) && isObject(response.data) ? response.data : response
      await maybeAdmit(data)
    }
    return { items }
  }

  const query = new URLSearchParams({ limit: String(limit) })
  if (command.cursor) {
    query.set('cursor', command.cursor)
  } else {
    query.set('order', 'desc')
  }
  const response = await service.httpJson(`/api/session?${query.toString()}`)
  if (!isObject(response) || !Array.isArray(response.data)) {
    throw new Error('Invalid OpenCode session inventory response')
  }
  for (const rawEntry of response.data) {
    if (items.length >= limit) break
    await maybeAdmit(rawEntry)
  }
  const nextCursor = isObject(response.cursor) && typeof response.cursor.next === 'string' && response.cursor.next
    ? response.cursor.next
    : undefined
  return {
    items,
    ...(nextCursor ? { nextCursor } : {}),
  }
}
