// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionOwner } from './native-session.js'
export { isValidSessionSnapshotFormat, SESSION_SNAPSHOT_FORMAT_PATTERN } from './session-snapshot.js'

export type SessionExportFormat = string

export const sessionExportActions = [
  'session.export.capabilities',
  'session.export.open',
  'session.export.read',
  'session.export.close',
] as const
export type SessionExportAction = typeof sessionExportActions[number]

export interface SessionExportMetadata {
  format: SessionExportFormat
  schemaVersion: number
  sessionId: string
  checkpoint: string
  sha256: string
  bytes: number
  turnCounter: number
  completeness: 'saved-native-state'
  history: 'current-saved-branch'
}
export type SessionExportCommand =
  | { action: 'session.export.capabilities'; owner?: SessionOwner }
  | { action: 'session.export.open'; sessionId: string; mode: 'full-stream'; expectedOwner: SessionOwner; expectedCheckpoint?: string }
  | { action: 'session.export.read'; handle: string; offset: number; owner?: SessionOwner }
  | { action: 'session.export.close'; handle: string; owner?: SessionOwner }
export interface SessionExportPage {
  offset: number
  nextOffset: number
  data: string
  done: boolean
  metadata?: SessionExportMetadata
}
export const sessionExportCapabilities = {
  contractVersion: 1,
  modes: ['full-stream'],
  since: false,
  nativeImport: false,
  format: 'icode-session-json',
  schemaVersions: [1],
  maxChunkBytes: 262144,
  maxSourceBytes: 536870912,
  maxOpenExports: 4,
  handleLifetimeMs: 300000,
  completeness: 'saved-native-state',
  history: 'current-saved-branch',
  finality: 'saved-checkpoint-only',
} as const

export const codexSessionExportCapabilities = {
  contractVersion: 1,
  modes: ['full-stream'],
  since: false,
  nativeImport: true,
  format: 'codex-rollout-jsonl',
  schemaVersions: [1],
  maxChunkBytes: 262144,
  maxSourceBytes: 536870912,
  maxOpenExports: 4,
  handleLifetimeMs: 300000,
  completeness: 'saved-native-state',
  history: 'current-saved-branch',
  finality: 'saved-checkpoint-only',
} as const

export interface SessionExportCapabilitiesBase {
  contractVersion: 1
  modes: readonly ['full-stream']
  since: boolean
  nativeImport: boolean
  format: SessionExportFormat
  schemaVersions: readonly number[]
  maxChunkBytes: number
  maxSourceBytes: number
  maxOpenExports: number
  handleLifetimeMs: number
  completeness: 'saved-native-state'
  history: 'current-saved-branch'
  finality: 'saved-checkpoint-only'
}

export type SessionExportCapabilities = SessionExportCapabilitiesBase & {
  supportsCaptureList?: boolean
  source: { nativeOwner: SessionOwner; sessionsRoot?: string }
}

const exportRecord = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session export object')
  return value as Record<string, unknown>
}
const exportText = (value: unknown, max = 4096): string => {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) throw new Error('Invalid session export text')
  return value
}
const exportExact = (value: Record<string, unknown>, required: string[], optional: string[] = []): void => {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid session export fields')
  }
}
const exportOwner = (value: unknown): SessionOwner => {
  const owner = exportRecord(value)
  exportExact(owner, ['adapterId', 'instanceId', 'environment'])
  if (typeof owner.adapterId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(owner.adapterId) || owner.environment !== 'local') {
    throw new Error('Invalid session export owner')
  }
  return { adapterId: owner.adapterId, instanceId: exportText(owner.instanceId, 8192), environment: 'local' }
}

export function checkedSessionExportCommand(value: unknown): SessionExportCommand & { owner: SessionOwner } {
  const raw = exportRecord(value)
  if (raw.action === 'session.export.capabilities') {
    exportExact(raw, ['action', 'owner'])
    return { action: 'session.export.capabilities', owner: exportOwner(raw.owner) }
  }
  if (raw.action === 'session.export.open') {
    exportExact(raw, ['action', 'sessionId', 'mode', 'expectedOwner'], ['expectedCheckpoint'])
    if (raw.mode !== 'full-stream') throw new Error('Invalid session export mode')
    const expectedOwner = exportOwner(raw.expectedOwner)
    return {
      action: 'session.export.open',
      sessionId: exportText(raw.sessionId, 256),
      mode: 'full-stream',
      expectedOwner,
      owner: expectedOwner,
      ...(raw.expectedCheckpoint === undefined ? {} : { expectedCheckpoint: exportText(raw.expectedCheckpoint, 256) }),
    }
  }
  if (raw.action === 'session.export.read') {
    exportExact(raw, ['action', 'handle', 'offset', 'owner'])
    if (!Number.isSafeInteger(raw.offset) || (raw.offset as number) < 0) throw new Error('Invalid session export offset')
    return {
      action: 'session.export.read',
      handle: exportText(raw.handle, 256),
      offset: raw.offset as number,
      owner: exportOwner(raw.owner),
    }
  }
  if (raw.action === 'session.export.close') {
    exportExact(raw, ['action', 'handle', 'owner'])
    return {
      action: 'session.export.close',
      handle: exportText(raw.handle, 256),
      owner: exportOwner(raw.owner),
    }
  }
  throw new Error('Invalid session export action')
}
