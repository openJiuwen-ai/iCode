// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionCaptureBinding } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-capture'

export interface AgentInstallation {
  id: string
  kind: string
  entry: string
  target: string
  version?: string
  configRoot?: string
  runtimeBindingDigest?: string
  installationIdentity?: string
  appVersion?: string
  engine?: { entry: string; target: string; version: string }
  configurationBinding?: { state: 'verified' | 'teams-only'; reason?: string }
  capabilityLimit?: string
  sharedConfiguration?: string[]
  checkedAt: string
  status: string
}
export type AgentAdapterSupportStatus = 'supported' | 'unsupported'
export interface AgentSessionCapabilities {
  capture?: boolean
  sessionsDirectory?: string
  export?: boolean
  import?: boolean
  sessionIdFormat?: 'uuid' | 'opaque'
  canonicalToolId?: string
  sessionEnvVars?: string[]
}
export interface AgentConfigurationCapabilities {
  minVersion?: string
  readOnlyReason?: string
  requiresConfigRoot?: boolean
  versionLabel?: 'engine' | 'version'
  applyCategories?: string[]
  applicationTargetKind?: 'role' | 'file'
}
export type AgentAdapterDisplayTone = 'cat-1' | 'cat-2' | 'cat-3' | 'cat-4' | 'cat-5' | 'cat-6'
export interface AgentAdapterDisplay {
  monogram?: string
  tone?: AgentAdapterDisplayTone
}
export interface AgentAdapterDescription {
  id: string
  toolType?: string
  name: string
  uiBundleId: string
  actions: string[]
  execution?: { status: string; send: string; stop: string; reset: string }
  nativeSessions?: boolean
  workSessions?: boolean
  workAnalysis?: boolean
  workflowEntry?: boolean
  instanceProbeProjection?: boolean
  recordActions?: { inspect: string; discover: string }
  snapshotFormats?: string[]
  supportStatus?: AgentAdapterSupportStatus
  unsupportedReason?: string
  sessionCapabilities?: AgentSessionCapabilities
  captureMinVersion?: string
  configurationCapabilities?: AgentConfigurationCapabilities
  display?: AgentAdapterDisplay
}
export interface AgentInvocation {
  command: string
  args: string[]
  kind?: 'cli' | 'app'
  environment?: Record<string, string>
  unsetEnvironment?: string[]
}
export interface AgentAdapterEnvelope {
  command: Record<string, unknown>
  installation?: AgentInstallation
  captureRoot?: SessionCaptureBinding
  exportInstanceId?: string
}
const ADAPTER_ID_PATTERN = /^[a-z][a-z0-9-]*$/
const CANONICAL_TOOL_PATTERN = /^[a-z][a-z0-9-]{1,31}$/
const SESSION_ENV_VAR_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/
function isValidSessionCapabilities(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const caps = value as Record<string, unknown>
  const allowed = ['capture', 'sessionsDirectory', 'export', 'import', 'sessionIdFormat', 'canonicalToolId', 'sessionEnvVars']
  if (Object.keys(caps).some(key => !allowed.includes(key))) return false
  if (caps.capture !== undefined && typeof caps.capture !== 'boolean') return false
  if (caps.sessionsDirectory !== undefined && (caps.capture !== true || typeof caps.sessionsDirectory !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,63}$/.test(caps.sessionsDirectory))) return false
  if (caps.export !== undefined && typeof caps.export !== 'boolean') return false
  if (caps.import !== undefined && typeof caps.import !== 'boolean') return false
  if (caps.sessionIdFormat !== undefined && caps.sessionIdFormat !== 'uuid' && caps.sessionIdFormat !== 'opaque') return false
  if (caps.canonicalToolId !== undefined && (typeof caps.canonicalToolId !== 'string' || !CANONICAL_TOOL_PATTERN.test(caps.canonicalToolId))) return false
  if (caps.sessionEnvVars !== undefined && (!Array.isArray(caps.sessionEnvVars) || caps.sessionEnvVars.length > 8 || caps.sessionEnvVars.some(item => typeof item !== 'string' || !SESSION_ENV_VAR_PATTERN.test(item)))) return false
  return true
}
function isValidConfigurationCapabilities(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const caps = value as Record<string, unknown>
  const allowed = ['minVersion', 'readOnlyReason', 'requiresConfigRoot', 'versionLabel', 'applyCategories', 'applicationTargetKind']
  if (Object.keys(caps).some(key => !allowed.includes(key))) return false
  if (caps.minVersion !== undefined && (typeof caps.minVersion !== 'string' || !caps.minVersion)) return false
  if (caps.readOnlyReason !== undefined && (typeof caps.readOnlyReason !== 'string' || !caps.readOnlyReason || caps.readOnlyReason.length > 512)) return false
  if (caps.requiresConfigRoot !== undefined && typeof caps.requiresConfigRoot !== 'boolean') return false
  if (caps.versionLabel !== undefined && caps.versionLabel !== 'engine' && caps.versionLabel !== 'version') return false
  if (caps.applyCategories !== undefined && (!Array.isArray(caps.applyCategories) || caps.applyCategories.some(item => typeof item !== 'string' || !item))) return false
  if (caps.applicationTargetKind !== undefined && caps.applicationTargetKind !== 'role' && caps.applicationTargetKind !== 'file') return false
  return true
}
const DISPLAY_TONES: ReadonlySet<string> = new Set(['cat-1', 'cat-2', 'cat-3', 'cat-4', 'cat-5', 'cat-6'])
function isValidDisplay(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const display = value as Record<string, unknown>
  if (Object.keys(display).some(key => key !== 'monogram' && key !== 'tone')) return false
  if (display.monogram !== undefined && (typeof display.monogram !== 'string' || !display.monogram || display.monogram.length > 4)) return false
  if (display.tone !== undefined && (typeof display.tone !== 'string' || !DISPLAY_TONES.has(display.tone))) return false
  return true
}
export function checkedAdapterDescription(value: unknown, componentId: string): AgentAdapterDescription {
  if (!value || typeof value !== 'object') throw new Error('Invalid Agent adapter description')
  const result = value as AgentAdapterDescription
  if (!ADAPTER_ID_PATTERN.test(result.id) || typeof result.name !== 'string' || !result.name || result.uiBundleId !== componentId
    || result.nativeSessions !== undefined && typeof result.nativeSessions !== 'boolean'
    || result.workSessions !== undefined && typeof result.workSessions !== 'boolean'
    || result.workAnalysis !== undefined && typeof result.workAnalysis !== 'boolean'
    || result.workflowEntry !== undefined && typeof result.workflowEntry !== 'boolean'
    || result.instanceProbeProjection !== undefined && typeof result.instanceProbeProjection !== 'boolean'
    || !Array.isArray(result.actions) || result.actions.some(action => typeof action !== 'string' || !action)
    || result.recordActions && (typeof result.recordActions.inspect !== 'string' || typeof result.recordActions.discover !== 'string')
    || result.toolType !== undefined && typeof result.toolType !== 'string'
    || result.snapshotFormats !== undefined && (!Array.isArray(result.snapshotFormats) || result.snapshotFormats.some(format => typeof format !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(format)))
    || result.supportStatus !== undefined && result.supportStatus !== 'supported' && result.supportStatus !== 'unsupported'
    || result.unsupportedReason !== undefined && (typeof result.unsupportedReason !== 'string' || !result.unsupportedReason || result.unsupportedReason.length > 512)
    || result.sessionCapabilities !== undefined && !isValidSessionCapabilities(result.sessionCapabilities)
    || result.captureMinVersion !== undefined && (result.sessionCapabilities?.capture !== true
      || typeof result.captureMinVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(result.captureMinVersion))
    || result.configurationCapabilities !== undefined && !isValidConfigurationCapabilities(result.configurationCapabilities)
    || result.display !== undefined && !isValidDisplay(result.display)) throw new Error('Invalid Agent adapter description')
  return result
}
