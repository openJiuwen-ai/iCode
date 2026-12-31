// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'
import { isValidSessionSnapshotFormat, type SessionExportMetadata } from './session-export.js'

export interface SessionImportPlan {
  snapshot: { path: string; metadata: SessionExportMetadata }
  source: { snapshotId: string; streamId: string; contributorId: string; deviceId: string; cwd: string }
  mapping: Array<{ sourceRoot: string; targetRoot: string }>
  configuration: { role: string; model: string }
}
export interface SessionImportAuthority { subject: string; serviceBinding: string }
export type SessionImportCommand =
  | { action: 'session.import.capabilities'; owner: SessionOwner }
  | { action: 'session.import.prepare'; requestId: string; expectedAuthority: SessionImportAuthority; owner: SessionOwner; plan: SessionImportPlan }
  | { action: 'session.import.load' | 'session.import.get' | 'session.import.open'; requestId: string; expectedAuthority: SessionImportAuthority }
export interface SessionImportEvidence {
  kind: string
  nativeVersion?: string
  sourceHistorySha256?: string
  restoredUnfinishedTurn?: boolean
  liveMessages: number
  compressedBlocks: number
  compressedMessages: number
  historySha256: string
  cwd: string
  role: string
  model: string
  baseline: 'receiver-captured'
  nativePeakRssBytes: number
  verifiedAt: string
}
export interface SessionImportReceipt {
  contractVersion: 1
  requestId: string
  authority: SessionImportAuthority & { deviceId: string }
  owner: SessionOwner
  source: SessionImportPlan['source']
  snapshot: SessionExportMetadata
  mapping: SessionImportPlan['mapping']
  configuration: SessionImportPlan['configuration']
  native: { sessionId: string; cwd: string }
  stage: 'preparing' | 'prepared' | 'load-unknown' | 'loaded' | 'open-unknown' | 'opened' | 'failed'
  loadedEvidence?: SessionImportEvidence
  terminal?: { status: 'resumed' | 'already-open'; focus?: 'focused' | 'manual' } | { status: 'manual-required'; message?: string; instructions?: string }
  diagnostic?: string
  updatedAt: string
}
export const sessionImportActions = ['session.import.capabilities', 'session.import.prepare', 'session.import.load', 'session.import.get', 'session.import.open'] as const
export const sessionImportLimits = { maxBytes: 536870912, maxMappingRoots: 32, maxRequestBytes: 32768 } as const
const record = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid session import object')
  return v as Record<string, unknown>
}
function fields(v: Record<string, unknown>, keys: string[]) {
  if (Object.keys(v).sort().join(',') !== keys.sort().join(',')) throw new Error('Invalid session import fields')
}
function string(v: unknown, max = 4096): asserts v is string {
  if (typeof v !== 'string' || !v || v.length > max || v.includes('\0')) throw new Error('Invalid session import text')
}
const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const OPAQUE_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
function owner(v: unknown): SessionOwner {
  const r = record(v); fields(r, ['adapterId', 'instanceId', 'environment'])
  if (typeof r.adapterId !== 'string' || !ADAPTER_ID_PATTERN.test(r.adapterId) || r.environment !== 'local') throw new Error('unsupported-capability: native import requires a valid local Agent owner')
  string(r.instanceId)
  return { adapterId: r.adapterId, instanceId: r.instanceId, environment: 'local' }
}
export function checkedSessionImportCommand(value: unknown): SessionImportCommand {
  const v = record(value)
  if (!sessionImportActions.includes(v.action as typeof sessionImportActions[number]) || new TextEncoder().encode(JSON.stringify(v)).byteLength > sessionImportLimits.maxRequestBytes) throw new Error('Invalid session import command')
  if (v.action === 'session.import.capabilities') { fields(v, ['action', 'owner']); owner(v.owner); return v as unknown as SessionImportCommand }
  fields(v, ['action', 'requestId', 'expectedAuthority', ...(v.action === 'session.import.prepare' ? ['owner', 'plan'] : [])])
  string(v.requestId, 128)
  const a = record(v.expectedAuthority); fields(a, ['subject', 'serviceBinding']); string(a.subject, 256); string(a.serviceBinding, 4096)
  if (v.action === 'session.import.prepare') {
    owner(v.owner)
    const p = record(v.plan); fields(p, ['snapshot', 'source', 'mapping', 'configuration'])
    const s = record(p.snapshot); fields(s, ['path', 'metadata']); string(s.path)
    const m = record(s.metadata)
    fields(m, ['format', 'schemaVersion', 'sessionId', 'checkpoint', 'sha256', 'bytes', 'turnCounter', 'completeness', 'history'])
    if (!isValidSessionSnapshotFormat(m.format) || !Number.isSafeInteger(m.schemaVersion) || (m.schemaVersion as number) < 1 || m.completeness !== 'saved-native-state' || m.history !== 'current-saved-branch') throw new Error('unsupported-format: incomplete or incompatible native snapshot')
    if (typeof m.sessionId !== 'string' || !OPAQUE_SESSION_ID_PATTERN.test(m.sessionId) || typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256) || !Number.isSafeInteger(m.bytes) || (m.bytes as number) <= 0 || (m.bytes as number) > sessionImportLimits.maxBytes || !Number.isSafeInteger(m.turnCounter) || (m.turnCounter as number) < 0) throw new Error('Invalid session import snapshot identity')
    string(m.checkpoint, 256)
    const source = record(p.source); fields(source, ['snapshotId', 'streamId', 'contributorId', 'deviceId', 'cwd']); Object.entries(source).forEach(([k, x]) => string(x, k === 'cwd' ? 4096 : 512))
    const config = record(p.configuration); fields(config, ['role', 'model']); string(config.role, 128); string(config.model, 128)
    if (/[\\/]/.test(config.role) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(config.model)) throw new Error('Invalid recipient configuration selector')
    if (!Array.isArray(p.mapping) || !p.mapping.length || p.mapping.length > sessionImportLimits.maxMappingRoots) throw new Error('Invalid session import mapping')
    p.mapping.forEach(x => { const r = record(x); fields(r, ['sourceRoot', 'targetRoot']); string(r.sourceRoot); string(r.targetRoot) })
  }
  return v as unknown as SessionImportCommand
}
