// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isValidSessionSnapshotFormat, type SessionSnapshotExtractDomainTurn } from './session-snapshot.js'
import type { SessionOwner } from './native-session.js'

export const sessionCaptureActions = ['session.capture.sources', 'session.capture.list', 'session.capture.text'] as const
export type SessionCaptureAction = typeof sessionCaptureActions[number]

export const SESSION_CAPTURE_MAX_LIMIT = 200
export const SESSION_CAPTURE_MAX_TARGETS = 64

export interface SessionCaptureRoot {
  format: string
  sessionsRoot: string
}

export interface SessionCaptureBinding extends SessionCaptureRoot {
  owner: SessionOwner
}

export interface SessionCaptureSource {
  owner: SessionOwner
  sessionsRoot?: string
  adapterName: string
  canonicalToolId: string
  snapshotFormats: string[]
  supportsExport: boolean
  supportsImport: boolean
  supportsCaptureList?: boolean
  supportsCaptureText?: boolean
  sessionIdFormat: 'uuid' | 'opaque'
}

export interface SessionCaptureSourcesResult {
  sources: SessionCaptureSource[]
}

export type SessionCaptureCommand =
  | { action: 'session.capture.sources'; configuredRoot?: SessionCaptureRoot }
  | SessionCaptureListCommand
  | SessionCaptureTextCommand

export interface SessionCaptureTextCommand {
  action: 'session.capture.text'
  owner: SessionOwner
  sessionId: string
  cursor?: string
}

export interface SessionCaptureTextResult {
  sessionId: string
  cursor: string
  replace: boolean
  turns: SessionSnapshotExtractDomainTurn[]
  touchedFiles: string[]
  cwd?: string
  title?: string
  filePath?: string
  pending?: boolean
}

export interface SessionCaptureListCommand {
  action: 'session.capture.list'
  owner: SessionOwner
  cursor?: string
  limit?: number
  modifiedAfterMs?: number
  targetSessionIds?: string[]
}

export interface SessionCaptureListItem {
  sessionId: string
  title?: string
  watermark: string
  updatedAtMs: number
  sizeBytes?: number
  filePath?: string
  cwd?: string
}

export interface SessionCaptureListResult {
  items: SessionCaptureListItem[]
  nextCursor?: string
}

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session capture object')
  return value as Record<string, unknown>
}

function exactFields(value: Record<string, unknown>, required: string[], optional: string[] = []): void {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid session capture fields')
  }
}

function nonEmptyString(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) {
    throw new Error('Invalid session capture string')
  }
  return value
}

function checkedOwner(value: unknown): SessionOwner {
  const owner = record(value)
  exactFields(owner, ['adapterId', 'instanceId', 'environment'])
  if (typeof owner.adapterId !== 'string' || !/^[a-z][a-z0-9-]*$/.test(owner.adapterId) || owner.environment !== 'local') {
    throw new Error('Invalid session capture owner')
  }
  return {
    adapterId: owner.adapterId,
    instanceId: nonEmptyString(owner.instanceId, 8192),
    environment: 'local',
  }
}

function checkedRoot(root: Record<string, unknown>): SessionCaptureRoot {
  if (!isValidSessionSnapshotFormat(root.format)) throw new Error('Invalid session capture format')
  return { format: root.format, sessionsRoot: nonEmptyString(root.sessionsRoot) }
}

export function checkedSessionCaptureBinding(value: unknown): SessionCaptureBinding {
  const root = record(value)
  exactFields(root, ['owner', 'format', 'sessionsRoot'])
  return { ...checkedRoot(root), owner: checkedOwner(root.owner) }
}

export function checkedSessionCaptureCommand(value: unknown): SessionCaptureCommand {
  const raw = record(value)
  if (raw.action === 'session.capture.sources') {
    exactFields(raw, ['action'], ['configuredRoot'])
    if (raw.configuredRoot === undefined) return { action: raw.action }
    const root = record(raw.configuredRoot)
    exactFields(root, ['format', 'sessionsRoot'])
    return { action: raw.action, configuredRoot: checkedRoot(root) }
  }
  if (raw.action === 'session.capture.text') {
    exactFields(raw, ['action', 'owner', 'sessionId'], ['cursor'])
    return {
      action: raw.action,
      owner: checkedOwner(raw.owner),
      sessionId: nonEmptyString(raw.sessionId, 256),
      ...(raw.cursor === undefined ? {} : { cursor: nonEmptyString(raw.cursor, 16384) }),
    }
  }
  if (raw.action !== 'session.capture.list') throw new Error('Invalid session capture action')
  exactFields(raw, ['action', 'owner'], ['cursor', 'limit', 'modifiedAfterMs', 'targetSessionIds'])
  const command: SessionCaptureListCommand = {
    action: 'session.capture.list',
    owner: checkedOwner(raw.owner),
  }
  if (raw.cursor !== undefined) command.cursor = nonEmptyString(raw.cursor, 1024)
  if (raw.limit !== undefined) {
    if (!Number.isSafeInteger(raw.limit) || (raw.limit as number) < 1 || (raw.limit as number) > SESSION_CAPTURE_MAX_LIMIT) {
      throw new Error('Invalid session capture limit')
    }
    command.limit = raw.limit as number
  }
  if (raw.modifiedAfterMs !== undefined) {
    if (typeof raw.modifiedAfterMs !== 'number' || !Number.isFinite(raw.modifiedAfterMs) || raw.modifiedAfterMs < 0) {
      throw new Error('Invalid session capture modifiedAfterMs')
    }
    command.modifiedAfterMs = Math.trunc(raw.modifiedAfterMs)
  }
  if (raw.targetSessionIds !== undefined) {
    if (!Array.isArray(raw.targetSessionIds) || raw.targetSessionIds.length > SESSION_CAPTURE_MAX_TARGETS) {
      throw new Error('Invalid session capture targetSessionIds')
    }
    command.targetSessionIds = raw.targetSessionIds.map(item => nonEmptyString(item, 256))
  }
  return command
}
