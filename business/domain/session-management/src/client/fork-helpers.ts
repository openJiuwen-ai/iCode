// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { CallClientPlugin } from '@icode-teams/plugin-sdk/host'
import type { ContextPackageReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/context-package'
import type { SessionOwner } from '@icode-teams/plugin-sdk/foundation/agent-runtime/native-session'
import type { SessionImportReceipt } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-import'
import type { ProjectSessionForkReceipt, SharedSnapshotRef } from '@icode-teams/internal-session-ui/session-sharing'

export const TRANSIENT_IMPORT_STAGES = new Set<ProjectSessionForkReceipt['stage']>(['preparing', 'load-unknown', 'open-unknown'])
export const FORK_WATCH_INTERVAL_MS = 400
export const FORK_WATCH_MAX_POLLS = 225
export const ACTIVE_FORK_CACHE_LIMIT = 64

export const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid session object')
  return value as Record<string, unknown>
}

export const id = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw new Error('Invalid session identifier')
  return value
}

export const exact = (value: Record<string, unknown>, required: string[], optional: string[] = []): void => {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid session request fields')
  }
}

export const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
    : item)

export function owner(value: unknown): SessionOwner {
  const result = object(value)
  exact(result, ['adapterId', 'instanceId', 'environment'])
  if (
    typeof result.adapterId !== 'string'
    || !/^[a-z][a-z0-9-]*$/.test(result.adapterId)
    || result.environment !== 'local'
    || typeof result.instanceId !== 'string'
    || !result.instanceId
    || result.instanceId.includes('\0')
  ) {
    throw new Error('Select an exact local Agent instance')
  }
  return result as unknown as SessionOwner
}

export function isUnsupportedImportCapabilityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /unsupported-capability|does not support native session import|not supported for native import|invalid agent management command/i.test(message)
}

export function isUnsupportedExportCapabilityError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /unsupported-capability|unsupported-format|no active adapter|not supported|invalid agent management command/i.test(message)
}

export function isNotFoundError(error: unknown): boolean {
  if (error && typeof error === 'object') {
    const record = error as { status?: unknown; code?: unknown }
    if (record.status === 404 || record.code === 'not-found') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return /\bnot-found\b|business request failed \(404\)/i.test(message)
}

export async function resolveExistingDirectory(value: unknown): Promise<string> {
  if (typeof value !== 'string' || !value || value.length > 8192 || value.includes('\0') || !isAbsolute(value)) {
    throw new Error('Absolute local directory path is required')
  }
  const info = await stat(value)
  if (!info.isDirectory()) throw new Error('Selected path is not a directory')
  return await realpath(value)
}

export async function tryExistingDirectory(value: unknown): Promise<string | undefined> {
  if (typeof value !== 'string' || !value || value.length > 8192 || value.includes('\0') || !isAbsolute(value)) {
    return undefined
  }
  try {
    const info = await stat(value)
    if (!info.isDirectory()) return undefined
    return await realpath(value)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw error
  }
}

export function resolveContextPackageStage(contextReceipt?: ContextPackageReceipt): {
  stage: ProjectSessionForkReceipt['stage']
  historyLoaded: boolean
} {
  if (!contextReceipt) return { stage: 'materializing', historyLoaded: false }
  let stage: ProjectSessionForkReceipt['stage'] = 'preparing'
  if (
    contextReceipt.preparation === 'failed'
    || contextReceipt.context === 'failed'
    || contextReceipt.context === 'unsupported'
    || contextReceipt.start === 'failed'
  ) {
    stage = 'failed'
  } else if (
    contextReceipt.start === 'started'
    && (contextReceipt.context === 'loaded' || contextReceipt.context === 'inherited')
    && contextReceipt.native
  ) {
    stage = 'opened'
  } else if (
    (contextReceipt.context === 'loaded' || contextReceipt.context === 'inherited')
    && contextReceipt.native
  ) {
    stage = 'loaded'
  } else if (
    contextReceipt.context === 'awaiting-read'
    || contextReceipt.context === 'unknown'
    || contextReceipt.start === 'unknown'
  ) {
    stage = 'load-unknown'
  } else if (contextReceipt.preparation === 'prepared') {
    stage = 'prepared'
  }
  const historyLoaded = Boolean(
    contextReceipt.native
    && (contextReceipt.context === 'loaded' || contextReceipt.context === 'inherited'),
  )
  return { stage, historyLoaded }
}

export function validateNativeImportBase(
  native: SessionImportReceipt,
  requestId: string,
  expected: {
    owner: SessionOwner
    configuration: { role: string; model: string }
    snapshot: SharedSnapshotRef
    contributorId: string
  },
  authority: { subject: string; serviceBinding: string },
  directoryRoot: string,
): void {
  if (
    native.requestId !== requestId
    || canonical(native.owner) !== canonical(expected.owner)
    || canonical(native.configuration) !== canonical(expected.configuration)
    || canonical(native.snapshot) !== canonical(expected.snapshot.descriptor.native)
    || native.source.snapshotId !== expected.snapshot.snapshotId
    || native.source.streamId !== expected.snapshot.streamId
    || native.source.contributorId !== expected.contributorId
    || canonical({ subject: native.authority.subject, serviceBinding: native.authority.serviceBinding }) !== canonical(authority)
    || native.native.cwd !== directoryRoot
    || native.native.sessionId === native.snapshot.sessionId
  ) {
    throw new Error('Native fork receipt differs from fixed request')
  }
}

export function assertLoadedNativeEvidence(native: SessionImportReceipt, directoryRoot: string): boolean {
  if (!['loaded', 'opened', 'open-unknown'].includes(native.stage)) return false
  if (!native.loadedEvidence || native.loadedEvidence.cwd !== directoryRoot || !/^[a-f0-9]{64}$/.test(native.loadedEvidence.historySha256)) {
    throw new Error('Native history has no verified load evidence')
  }
  return true
}

export async function loadSelectableWorkInstances(peer: CallClientPlugin): Promise<{
  rawInstances: Array<Record<string, unknown>>
  instances: Array<Record<string, unknown>>
}> {
  const listing = object(await peer('agent-management', { action: 'work.instances' }))
  if (!Array.isArray(listing.instances)) throw new Error('Invalid Agent instances')
  const rawInstances = listing.instances.map(object)
  const instances = await Promise.all(rawInstances.map(async instance => {
    if (instance.disabledReason || !instance.selected) {
      return { ...instance, disabledReason: instance.disabledReason ?? '请先在 Agent 管理中设为默认协作工具' }
    }
    const defaults = object(await peer('agent-management', { action: 'work.defaults', owner: instance.owner }))
    let nativeFormats: string[] = []
    try {
      const caps = object(await peer('agent-management', { action: 'session.import.capabilities', owner: instance.owner }))
      if (caps.supported === true && typeof caps.format === 'string') nativeFormats = [caps.format]
    } catch (error) {
      if (!isUnsupportedImportCapabilityError(error)) throw error
    }
    return { ...instance, configuration: defaults.configuration, nativeFormats }
  }))
  return { rawInstances, instances }
}
