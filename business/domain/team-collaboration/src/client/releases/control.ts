// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import type { ControlObservation, ReleaseUpgradeQuery } from '../../shared/releases/contract.js'
import { identifier, reject, ReleaseError, timestamp, unique } from '../../shared/releases/validation-fields.js'

export interface PreparedControl {
  executable: string; version: string; catalogRevision: string
}
export type UpgradeQuery = ReleaseUpgradeQuery
interface ClientSnapshot {
  id: string; lastSeenAt: string; health: string; lifecycle?: string
  components: Array<{ id: string; version: string; health: string; enabled?: boolean }>
}
const execute = promisify(execFile)
export function summarizeUpgradeSnapshot(input: unknown, query: UpgradeQuery, startedAt: string, collectedAt: string, prepared: Omit<PreparedControl, 'executable'> & { serverFingerprint: string }): ControlObservation {
  if (!Array.isArray(input)) reject(502, 'control-response-invalid', 'Control clients result is not an array')
  const clients = input as ClientSnapshot[]
  for (const client of clients) {
    if (!client || typeof client.id !== 'string' || typeof client.lastSeenAt !== 'string' || !Number.isFinite(Date.parse(client.lastSeenAt)) || !['healthy', 'pending', 'critical', 'offline'].includes(client.health) || !Array.isArray(client.components) || client.lifecycle !== undefined && !['active', 'uninstalled', 'revoked'].includes(client.lifecycle)) reject(502, 'control-response-invalid', 'Control client identity/status is invalid')
    for (const component of client.components) if (!component || typeof component.id !== 'string' || typeof component.version !== 'string' || !['healthy', 'pending', 'critical', 'offline'].includes(component.health) || component.enabled !== undefined && typeof component.enabled !== 'boolean') reject(502, 'control-response-invalid', 'Control component state is invalid')
    unique(client.components.map(component => component.id), 'Control component')
  }
  unique(clients.map(client => client.id), 'Control client')
  const counts = { matched: 0, different: 0, unknown: 0, missing: 0, total: query.mapping.nodeIds.length }
  const from = Date.parse(query.window.from), to = Date.parse(query.window.to)
  for (const nodeId of query.mapping.nodeIds) {
    const client = clients.find(client => client.id === nodeId)
    if (!client) { counts.missing++; continue }
    const component = client.components.find(component => component.id === query.mapping.componentId)
    const seen = Date.parse(client.lastSeenAt)
    if (client.lifecycle && client.lifecycle !== 'active' || client.health !== 'healthy' || seen < from || seen > to || !component || component.enabled === false || component.health !== 'healthy') { counts.unknown++; continue }
    if (component.version === query.mapping.version) counts.matched++
    else counts.different++
  }
  return {
    observationId: query.observationId, releaseId: query.releaseId, featureIds: query.featureIds, metric: 'component-version-snapshot', mapping: query.mapping,
    source: { kind: 'control-cli', context: query.context, environment: query.environment, cliVersion: prepared.version, catalogRevision: prepared.catalogRevision, serverFingerprint: prepared.serverFingerprint,
      command: 'clients list', digest: createHash('sha256').update(JSON.stringify(input)).digest('hex') },
    startedAt, collectedAt, window: query.window,
    state: counts.matched + counts.different > 0 ? 'available' : 'no-data',
    completeness: counts.missing + counts.unknown > 0 ? 'partial' : 'selected-clients-snapshot', counts,
    diagnostic: counts.missing + counts.unknown > 0 ? 'Selected clients include missing, offline, unhealthy, disabled, absent-component or out-of-window reports; snapshot is incomplete.' : null,
  }
}
export async function collectControlUpgrades(prepared: PreparedControl, query: UpgradeQuery, cancellation?: AbortSignal): Promise<ControlObservation> {
  if (!isAbsolute(prepared.executable) || !/^[a-f0-9]{64}$/.test(prepared.catalogRevision)) reject(400, 'control-preparation-invalid', 'use a verified Control CLI preparation result')
  for (const value of [prepared.version, query.context, query.environment, query.observationId, query.releaseId, query.mapping.componentId, query.mapping.version, ...query.mapping.nodeIds]) identifier(value)
  unique(query.featureIds, 'feature scope')
  if (!query.featureIds.length || query.featureIds.length > 40) reject(400, 'invalid-selection', 'select the feature scope of the upgrade observation')
  for (const id of query.featureIds) identifier(id)
  unique(query.mapping.nodeIds, 'selected client')
  if (!query.mapping.nodeIds.length || query.mapping.nodeIds.length > 200) reject(400, 'invalid-selection', 'select 1 to 200 clients explicitly')
  timestamp(query.window.from); timestamp(query.window.to)
  const startedAt = new Date().toISOString()
  if (Date.parse(query.window.from) > Date.parse(query.window.to) || Date.parse(query.window.to) > Date.parse(startedAt)) reject(400, 'invalid-window', 'heartbeat window must end before the query starts')
  const signal = cancellation ? AbortSignal.any([cancellation, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
  const entry = join(dirname(prepared.executable), '..', '@icode-teams', 'component-control-cli', 'payload', 'icode-teams-control.js')
  try {
    const contexts = JSON.parse((await execute(process.execPath, [entry, 'contexts', 'list', '--json'], { signal, maxBuffer: 2 * 1024 * 1024 })).stdout) as { contexts?: Array<{ name: string; environment: string; server: string }> }
    const context = contexts.contexts?.find(context => context.name === query.context)
    if (!context || context.environment !== query.environment) reject(400, 'control-context-mismatch', 'prepared Control context is absent or has a different environment')
    if (typeof context.server !== 'string') reject(502, 'control-response-invalid', 'Control context origin missing')
    const serverFingerprint = createHash('sha256').update(context.server).digest('hex')
    const response = await execute(process.execPath, [entry, 'clients', 'list', '--context', query.context, '--json'], { signal, maxBuffer: 8 * 1024 * 1024 })
    const after = JSON.parse((await execute(process.execPath, [entry, 'contexts', 'list', '--json'], { signal, maxBuffer: 2 * 1024 * 1024 })).stdout) as { contexts?: Array<{ name: string; environment: string; server: string }> }
    const current = after.contexts?.find(context => context.name === query.context)
    if (!current || current.environment !== query.environment || current.server !== context.server) reject(409, 'control-context-changed', 'Control context changed during query')
    return summarizeUpgradeSnapshot(JSON.parse(response.stdout), query, startedAt, new Date().toISOString(), { ...prepared, serverFingerprint })
  } catch (error) {
    return { observationId: query.observationId, releaseId: query.releaseId, featureIds: query.featureIds, metric: 'component-version-snapshot', mapping: query.mapping,
      source: { kind: 'control-cli', context: query.context, environment: query.environment, cliVersion: prepared.version, catalogRevision: prepared.catalogRevision, serverFingerprint: null, command: 'clients list', digest: null },
      startedAt, collectedAt: new Date().toISOString(), window: query.window, state: 'failed', completeness: 'none', counts: null,
      diagnostic: error instanceof ReleaseError ? error.code : error instanceof SyntaxError ? 'control-response-invalid' : error instanceof Error && error.name === 'AbortError' ? 'control-query-timeout' : 'control-query-failed' }
  }
}
