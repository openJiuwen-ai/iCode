// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { AppliedClientUpdates, ClientUpdateWindow, ClientUpdateInput, ClientUpdateResult, ClientUpdateSelection } from '../../../../operations/applications/deployment/contracts/client-update.js'
import type { SessionController } from '../shell/session.js'

export interface FrozenClientSelection {
  nodeIds: string[]
  targets: Array<{ componentId: string; version: string }>
  installedOnly?: true
}

export interface ClientUpdatesApi {
  select(selection: ClientUpdateSelection, signal?: AbortSignal): Promise<FrozenClientSelection>
  preview(input: ClientUpdateInput, signal?: AbortSignal): Promise<ClientUpdateResult>
  run(id: string, start: boolean, signal?: AbortSignal): Promise<ClientUpdateResult>
  applied(scope: ClientUpdateWindow, signal?: AbortSignal): Promise<AppliedClientUpdates>
  list(signal?: AbortSignal): Promise<ClientUpdateResult[]>
}

const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const targets = (value: unknown): value is Array<{ componentId: string; version: string }> => Array.isArray(value)
  && value.every(item => hasObject(item) && isText(item.componentId) && isText(item.version))

const frozen = (value: unknown): value is FrozenClientSelection => hasObject(value)
  && Array.isArray(value.nodeIds) && value.nodeIds.every(isText) && targets(value.targets)
  && (value.installedOnly === undefined || value.installedOnly === true)

const phases = ['preparing', 'prepared', 'applying', 'applied', 'rolled-back', 'failed', 'cancelled'] as const
const statuses = ['preview', 'pending', ...phases, 'superseded', 'already-target', 'rejected'] as const
const staleReport = (value: unknown) => hasObject(value)
  && phases.includes(value.phase as typeof phases[number]) && isText(value.receivedAt) && Number.isFinite(Date.parse(value.receivedAt))
  && (value.error === undefined || isText(value.error) && value.error.length <= 4096)
const device = (value: unknown) => hasObject(value) && isText(value.nodeId)
  && statuses.includes(value.status as typeof statuses[number])
  && (value.staleReport === undefined || staleReport(value.staleReport))
const result = (value: unknown): value is ClientUpdateResult => hasObject(value)
  && isText(value.id) && /^[a-f0-9]{64}$/.test(value.id) && isText(value.ownerUserId) && isText(value.createdAt)
  && isText(value.releaseSnapshotId) && isText(value.catalogRevision)
  && ['preview', 'pending', 'prepared', 'partial', 'failed', 'superseded'].includes(String(value.outcome))
  && hasObject(value.selection) && isText(value.selection.requestKey) && isText(value.selection.requestExpiresAt)
  && Array.isArray(value.selection.nodeIds) && value.selection.nodeIds.every(isText) && targets(value.selection.targets)
  && Array.isArray(value.releases) && Array.isArray(value.devices) && value.devices.every(device)

export function newClientUpdateRequest(frozen: FrozenClientSelection, now = Date.now()): ClientUpdateInput {
  const requestKey = [...crypto.getRandomValues(new Uint8Array(32))].map(byte => byte.toString(16).padStart(2, '0')).join('')
  return { ...frozen, requestKey, requestExpiresAt: new Date(now + 3_600_000).toISOString() }
}

export function createClientUpdatesApi(session: Pick<SessionController, 'request'>): ClientUpdatesApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  const write = <T>(path: string, body: unknown, signal?: AbortSignal) => session.request<T>(path, {
    method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}),
  })
  return {
    async select(selection, signal) {
      const value = await write<unknown>('/api/deployments/client-update-selection', selection, signal)
      if (!frozen(value)) throw new Error('invalid client update selection')
      return value
    },
    async preview(input, signal) {
      const value = await write<unknown>('/api/deployments/client-update-preview', input, signal)
      if (!result(value)) throw new Error('invalid client update')
      return value
    },
    async run(id, start, signal) {
      const value = await write<unknown>('/api/deployments/client-update', { id, start }, signal)
      if (!result(value)) throw new Error('invalid client update')
      return value
    },
    async applied(scope, signal) {
      const query = new URLSearchParams({ nodeId: scope.nodeId, since: scope.since, until: scope.until })
      if (scope.componentId) query.set('componentId', scope.componentId)
      const value = await read<AppliedClientUpdates>('/api/deployments/client-update-applied?' + query, signal)
      if (!hasObject(value) || !hasObject(value.scope) || value.coverage !== 'active-requests'
        || value.scope.nodeId !== scope.nodeId || value.scope.componentId !== scope.componentId
        || value.scope.since !== scope.since || value.scope.until !== scope.until
        || typeof value.truncated !== 'boolean' || !Array.isArray(value.items)
        || !value.items.every(item => hasObject(item) && isText(item.requestId) && isText(item.appliedAt)
          && Date.parse(item.appliedAt) >= Date.parse(scope.since) && Date.parse(item.appliedAt) < Date.parse(scope.until)
          && targets(item.targets) && item.targets.length > 0
          && item.targets.every(target => !scope.componentId || target.componentId === scope.componentId))) {
        throw new Error('invalid applied client updates')
      }
      return value
    },
    async list(signal) {
      const value = await read<unknown>('/api/deployments/client-updates', signal)
      if (!Array.isArray(value) || !value.every(result)) throw new Error('invalid client update')
      return value
    },
  }
}
