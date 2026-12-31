// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isValidSessionSnapshotFormat, type SessionExportMetadata } from './session-export.js'

export const sessionImportProvenanceFile = 'teams-session-import.json'
export const sessionImportProvenanceMaxBytes = 16384
export interface SessionImportInheritedBaseline {
  turnCounter: number
  usage: { totalTokens: number; inputTokens: number; outputTokens: number; cacheHitTokens: number | null }
  trajectory: { turnCount: number; maxTurnNumber: number; maxStartedSequence: number | null; eventsCopied: false }
}
export interface SessionImportProvenance {
  contractVersion: 1
  kind: string
  nativeSessionId: string
  source: { snapshotId: string; streamId: string; contributorId: string; deviceId: string }
  snapshot: SessionExportMetadata
  recipient: { subject: string; deviceId: string; serviceBindingId: string }
  inherited: SessionImportInheritedBaseline
}
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid session import provenance')
  return v as Record<string, unknown>
}
function exact(v: Record<string, unknown>, keys: string[]) {
  if (Object.keys(v).sort().join(',') !== keys.sort().join(',')) throw new Error('Invalid session import provenance fields')
}
const text = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0')
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0
const PROVENANCE_KIND_PATTERN = /^[a-z][a-z0-9-]{1,31}-session-import$/
const opaqueSessionId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(v)
export function checkedSessionImportProvenance(raw: unknown, nativeSessionId: string): SessionImportProvenance {
  if (new TextEncoder().encode(typeof raw === 'string' ? raw : JSON.stringify(raw)).length > sessionImportProvenanceMaxBytes) throw new Error('Session import provenance is too large')
  const v = object(typeof raw === 'string' ? JSON.parse(raw) : raw)
  exact(v, ['contractVersion', 'kind', 'nativeSessionId', 'source', 'snapshot', 'recipient', 'inherited'])
  const source = object(v.source), snapshot = object(v.snapshot), recipient = object(v.recipient), inherited = object(v.inherited)
  exact(source, ['snapshotId', 'streamId', 'contributorId', 'deviceId'])
  exact(snapshot, ['format', 'schemaVersion', 'sessionId', 'checkpoint', 'sha256', 'bytes', 'turnCounter', 'completeness', 'history'])
  exact(recipient, ['subject', 'deviceId', 'serviceBindingId']); exact(inherited, ['turnCounter', 'usage', 'trajectory'])
  const usage = object(inherited.usage), trajectory = object(inherited.trajectory)
  exact(usage, ['totalTokens', 'inputTokens', 'outputTokens', 'cacheHitTokens'])
  exact(trajectory, ['turnCount', 'maxTurnNumber', 'maxStartedSequence', 'eventsCopied'])
  if (v.contractVersion !== 1 || typeof v.kind !== 'string' || !PROVENANCE_KIND_PATTERN.test(v.kind) || !opaqueSessionId(v.nativeSessionId) || v.nativeSessionId !== nativeSessionId
    || Object.values(source).some(x => !text(x)) || !text(recipient.subject, 256) || !text(recipient.deviceId, 4096)
    || typeof recipient.serviceBindingId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(recipient.serviceBindingId)
    || !isValidSessionSnapshotFormat(snapshot.format) || !Number.isSafeInteger(snapshot.schemaVersion) || (snapshot.schemaVersion as number) < 1 || !opaqueSessionId(snapshot.sessionId) || snapshot.sessionId === v.nativeSessionId
    || !text(snapshot.checkpoint, 256) || typeof snapshot.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(snapshot.sha256)
    || !count(snapshot.bytes) || snapshot.bytes < 1 || snapshot.bytes > 536870912 || !count(snapshot.turnCounter)
    || snapshot.completeness !== 'saved-native-state' || snapshot.history !== 'current-saved-branch'
    || inherited.turnCounter !== snapshot.turnCounter || ['totalTokens', 'inputTokens', 'outputTokens'].some(k => !count(usage[k]))
    || usage.cacheHitTokens !== null && !count(usage.cacheHitTokens)
    || ['turnCount', 'maxTurnNumber'].some(k => !count(trajectory[k])) || trajectory.maxStartedSequence !== null && !count(trajectory.maxStartedSequence) || trajectory.eventsCopied !== false
    || (trajectory.maxTurnNumber as number) > (inherited.turnCounter as number)) throw new Error('Invalid session import provenance identity or baseline')
  return v as unknown as SessionImportProvenance
}
