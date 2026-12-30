// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedClientRequestIdentity, type ClientRequestIdentity } from '../../../../../framework/shared/plugin-contracts/calls.js'
import type { SessionOwner } from './native-session.js'
import { checkedSessionImportProvenance, type SessionImportProvenance } from './session-import-provenance.js'
import { sessionExportCapabilities, type SessionExportPage } from './session-export.js'

export const sessionImportBaselineActions = ['session.import.baseline.open', 'session.import.baseline.read', 'session.import.baseline.close'] as const
export type SessionImportBaselineCommand =
  | { action: 'session.import.baseline.open'; nativeSessionId: string; owner: SessionOwner; expectedIdentity: ClientRequestIdentity }
  | { action: 'session.import.baseline.read'; handle: string; offset: number; expectedIdentity: ClientRequestIdentity }
  | { action: 'session.import.baseline.close'; handle: string; expectedIdentity: ClientRequestIdentity }
export interface SessionImportBaselineOpenResult {
  contractVersion: 1; kind: 'session-import-baseline'; handle: string
  owner: SessionOwner; nativeSessionId: string
  recipient: SessionImportProvenance['recipient']
  provenance: SessionImportProvenance
  provenanceSha256: string
  expected: { sha256: string; bytes: number }
  maxChunkBytes: typeof sessionExportCapabilities.maxChunkBytes
}
export type SessionImportBaselinePage = SessionExportPage
export const sessionImportBaselineLimits = {
  maxRequestBytes: 32768,
  maxBytes: sessionExportCapabilities.maxSourceBytes,
  maxOpenHandles: sessionExportCapabilities.maxOpenExports,
  handleLifetimeMs: sessionExportCapabilities.handleLifetimeMs,
} as const
function fail(): never { throw new Error('Invalid session import baseline contract') }
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : fail()
const exact = (v: Record<string, unknown>, keys: string[]) => { if (Object.keys(v).sort().join(',') !== keys.sort().join(',')) fail() }
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(v)
const digest = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
function owner(raw: unknown): SessionOwner {
  const v = object(raw); exact(v, ['adapterId', 'instanceId', 'environment'])
  if (typeof v.adapterId !== 'string' || !ADAPTER_ID_PATTERN.test(v.adapterId) || v.environment !== 'local' || typeof v.instanceId !== 'string' || !v.instanceId || v.instanceId.length > 4096 || v.instanceId.includes('\0')) fail()
  return { adapterId: v.adapterId, instanceId: v.instanceId, environment: 'local' }
}
export function checkedSessionImportBaselineCommand(raw: unknown): SessionImportBaselineCommand {
  if (new TextEncoder().encode(JSON.stringify(raw)).length > sessionImportBaselineLimits.maxRequestBytes) fail()
  const v = object(raw), identity = checkedClientRequestIdentity(v.expectedIdentity)
  if (v.action === 'session.import.baseline.open') {
    exact(v, ['action', 'nativeSessionId', 'owner', 'expectedIdentity'])
    if (!uuid(v.nativeSessionId)) fail()
    return { action: v.action, nativeSessionId: v.nativeSessionId, owner: owner(v.owner), expectedIdentity: identity }
  }
  if (v.action !== 'session.import.baseline.read' && v.action !== 'session.import.baseline.close') fail()
  exact(v, ['action', 'handle', 'expectedIdentity', ...(v.action === 'session.import.baseline.read' ? ['offset'] : [])])
  if (!uuid(v.handle)) fail()
  if (v.action === 'session.import.baseline.close') return { action: v.action, handle: v.handle, expectedIdentity: identity }
  if (!Number.isSafeInteger(v.offset) || Number(v.offset) < 0 || Number(v.offset) > sessionImportBaselineLimits.maxBytes) fail()
  return { action: v.action, handle: v.handle, offset: Number(v.offset), expectedIdentity: identity }
}
export function checkedSessionImportBaselineOpenResult(raw: unknown, command: Extract<SessionImportBaselineCommand, { action: 'session.import.baseline.open' }>, currentDeviceId: string): SessionImportBaselineOpenResult {
  const v = object(raw); exact(v, ['contractVersion', 'kind', 'handle', 'owner', 'nativeSessionId', 'recipient', 'provenance', 'provenanceSha256', 'expected', 'maxChunkBytes'])
  const expected = object(v.expected); exact(expected, ['sha256', 'bytes'])
  const recipient = object(v.recipient); exact(recipient, ['subject', 'serviceBindingId', 'deviceId'])
  const provenance = checkedSessionImportProvenance(v.provenance, command.nativeSessionId), actualOwner = owner(v.owner), requestedOwner = owner(command.owner), expectedIdentity = checkedClientRequestIdentity(command.expectedIdentity)
  if (v.contractVersion !== 1 || v.kind !== 'session-import-baseline' || !uuid(v.handle) || v.nativeSessionId !== command.nativeSessionId
    || actualOwner.adapterId !== requestedOwner.adapterId || actualOwner.instanceId !== requestedOwner.instanceId || !digest(v.provenanceSha256) || !digest(expected.sha256)
    || !Number.isSafeInteger(expected.bytes) || Number(expected.bytes) < 1 || Number(expected.bytes) > sessionImportBaselineLimits.maxBytes
    || v.maxChunkBytes !== sessionExportCapabilities.maxChunkBytes || typeof currentDeviceId !== 'string' || !currentDeviceId
    || recipient.subject !== expectedIdentity.subject || recipient.serviceBindingId !== expectedIdentity.serviceBindingId || recipient.deviceId !== currentDeviceId
    || recipient.subject !== provenance.recipient.subject || recipient.serviceBindingId !== provenance.recipient.serviceBindingId || recipient.deviceId !== provenance.recipient.deviceId) fail()
  return { contractVersion: 1, kind: 'session-import-baseline', handle: v.handle, owner: actualOwner, nativeSessionId: command.nativeSessionId, recipient: { ...provenance.recipient }, provenance, provenanceSha256: v.provenanceSha256, expected: { sha256: expected.sha256, bytes: Number(expected.bytes) }, maxChunkBytes: sessionExportCapabilities.maxChunkBytes }
}
