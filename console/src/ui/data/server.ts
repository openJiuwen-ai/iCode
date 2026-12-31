// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ProductVersionState } from '../../../../engineering/release/contracts/product-release.js'
import type { DeploymentDetail, DeploymentDetailQuery, DeploymentOverview, DeploymentPage, ServerUpgradeOption } from '../../../../operations/applications/deployment/contracts/admin-deployment.js'
import type { DeploymentIsolation } from '../../../../operations/applications/deployment/contracts/deployment-plan.js'
import type { ServerComponentState } from '../../../../operations/applications/deployment/contracts/host-state.js'
import type { StoredDeploymentExecution, StoredDeploymentPreview } from '../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { DeploymentStatus } from '../../../../operations/applications/deployment/contracts/deployment-history.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { SessionController } from '../shell/session.js'

export interface ServerCatalog {
  revision: string
  releases: ReleaseManifest[]
  canWithdraw: boolean
}

export interface ServerOverviewQuery {
  page: number
  activePage: number
  q: string
  outcome: string
}

export interface ServerPreviewSelection {
  scope: 'server'
  targets: Array<{ componentId: string; version: string }>
  nodeIds: []
  allLatest?: true
  latestTargets?: string[]
  action?: 'rollback'
  previousSha256?: string
}

export interface ServerPageApi {
  current(signal?: AbortSignal): Promise<{ components: ServerComponentState[]; productVersion?: ProductVersionState }>
  catalog(signal?: AbortSignal): Promise<ServerCatalog>
  options(signal?: AbortSignal): Promise<ServerUpgradeOption[]>
  overview(query: ServerOverviewQuery, signal?: AbortSignal): Promise<DeploymentOverview>
  detail(id: string, query: DeploymentDetailQuery, signal?: AbortSignal): Promise<DeploymentDetail>
  warningDevices(id: string, key: string, page: number, signal?: AbortSignal): Promise<DeploymentPage<{ nodeId: string; name: string }>>
  isolation(signal?: AbortSignal): Promise<Array<DeploymentIsolation & { nodeId: string }>>
  status(id: string, signal?: AbortSignal): Promise<DeploymentStatus>
  record(id: string, signal?: AbortSignal): Promise<{ preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }>
  preview(selection: ServerPreviewSelection, signal?: AbortSignal): Promise<StoredDeploymentPreview>
  start(id: string, policy: 'independent' | 'manual', signal?: AbortSignal): Promise<StoredDeploymentPreview>
  withdraw(requestId: string, signal?: AbortSignal): Promise<unknown>
  switchNow(requestId: string, signal?: AbortSignal): Promise<StoredDeploymentPreview>
}

const revisionPattern = /^[a-f0-9]{64}$/
const invalid = (message: string) => new Error(message)
const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const deploymentPage = (value: unknown): value is DeploymentPage<unknown> => hasObject(value)
  && Number.isSafeInteger(value.total) && Number.isSafeInteger(value.page) && Number.isSafeInteger(value.pageSize) && Array.isArray(value.items)
const optionalString = (value: unknown): boolean => value === undefined || typeof value === 'string'
const validInstant = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
const optionalInstant = (value: unknown) => value === undefined || validInstant(value)
const optionalId = (value: unknown) => value === undefined || typeof value === 'string' && revisionPattern.test(value)
const validPlan = (value: unknown): boolean => hasObject(value)
  && (value.schemaVersion === 1 || value.schemaVersion === 2) && typeof value.id === 'string' && revisionPattern.test(value.id)
  && typeof value.catalogRevision === 'string' && revisionPattern.test(value.catalogRevision)
  && typeof value.createdBy === 'string' && value.createdBy.length > 0 && validInstant(value.createdAt)
  && Array.isArray(value.hosts) && value.hosts.every(host => hasObject(host) && typeof host.nodeId === 'string'
    && Array.isArray(host.components) && host.components.every(component => hasObject(component) && typeof component.change === 'boolean')
    && (host.retirement === undefined || hasObject(host.retirement) && hasObject(host.retirement.installations)))
const validImpact = (value: unknown): boolean => hasObject(value) && hasObject(value.server)
  && Array.isArray(value.server.selected) && value.server.selected.every(item => hasObject(item)
    && typeof item.componentId === 'string' && typeof item.targetVersion === 'string' && optionalString(item.fromVersion))
  && Array.isArray(value.server.actual) && Array.isArray(value.server.blocked) && hasObject(value.clients)
  && Number.isFinite(value.clients.upgradeable) && Number.isFinite(value.clients.unavailable) && Number.isFinite(value.clients.unaffected)
  && Array.isArray(value.clients.devices)
const validStatusPreview = (value: unknown): boolean => hasObject(value)
  && typeof value.id === 'string' && revisionPattern.test(value.id)
  && typeof value.createdBy === 'string' && value.createdBy.length > 0 && validInstant(value.createdAt)
  && optionalInstant(value.authorizedAt) && optionalId(value.childPlanId) && optionalString(value.error)
  && optionalInstant(value.withdrawnAt) && optionalId(value.supersededBy)
const validStatusExecution = (value: unknown): boolean => hasObject(value)
  && typeof value.requestId === 'string' && revisionPattern.test(value.requestId) && hasObject(value.plan)
  && typeof value.plan.id === 'string' && revisionPattern.test(value.plan.id)
  && typeof value.plan.createdBy === 'string' && validInstant(value.plan.createdAt) && Array.isArray(value.hosts)
const validStoredPreview = (value: unknown): boolean => validStatusPreview(value) && hasObject(value)
  && typeof value.catalogRevision === 'string' && revisionPattern.test(value.catalogRevision)
  && typeof value.releaseSnapshotId === 'string' && revisionPattern.test(value.releaseSnapshotId)
  && hasObject(value.selection) && Array.isArray(value.selection.targets) && Array.isArray(value.selection.nodeIds)
  && Array.isArray(value.hostTargets) && Array.isArray(value.desiredTargets)
  && Array.isArray(value.predecessorIds) && Array.isArray(value.predecessorHosts)
  && (value.plan === undefined || validPlan(value.plan) && hasObject(value.plan)
    && value.plan.catalogRevision === value.catalogRevision && value.plan.createdBy === value.createdBy)
  && (value.impact === undefined || validImpact(value.impact))
  && (value.blockingReasons === undefined || Array.isArray(value.blockingReasons) && value.blockingReasons.every(item => typeof item === 'string'))
  && (value.compatibilityWarnings === undefined || Array.isArray(value.compatibilityWarnings) && value.compatibilityWarnings.every(item => hasObject(item)
    && typeof item.nodeId === 'string' && typeof item.componentId === 'string' && typeof item.dependencyId === 'string' && typeof item.reason === 'string'))
const validStoredExecution = (value: unknown): boolean => validStatusExecution(value)
  && hasObject(value) && validPlan(value.plan) && Array.isArray(value.serverOperations)

export function createServerPageApi(session: Pick<SessionController, 'request'>): ServerPageApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  const write = <T>(path: string, body: unknown, signal?: AbortSignal) => session.request<T>(path, {
    method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}),
  })
  return {
    async current(signal) {
      const value = await read<unknown>('/api/server-overview?view=current', signal)
      if (!value || typeof value !== 'object' || !Array.isArray((value as { components?: unknown }).components)) throw invalid('invalid server components')
      return value as { components: ServerComponentState[]; productVersion?: ProductVersionState }
    },
    async catalog(signal) {
      const value = await read<unknown>('/api/releases/catalog', signal)
      if (!value || typeof value !== 'object') throw invalid('invalid release catalog')
      const catalog = value as { revision?: unknown; releases?: unknown; canWithdraw?: unknown }
      if (typeof catalog.revision !== 'string' || !revisionPattern.test(catalog.revision)
        || !Array.isArray(catalog.releases) || typeof catalog.canWithdraw !== 'boolean') throw invalid('invalid release catalog')
      return { revision: catalog.revision, releases: catalog.releases as ReleaseManifest[], canWithdraw: catalog.canWithdraw }
    },
    async options(signal) {
      const value = await read<unknown>('/api/deployments/server-options', signal)
      if (!Array.isArray(value)) throw invalid('invalid server upgrade options')
      return value as ServerUpgradeOption[]
    },
    async overview(query, signal) {
      const params = new URLSearchParams({ page: String(query.page), activePage: String(query.activePage) })
      if (query.q) params.set('q', query.q)
      if (query.outcome) params.set('outcome', query.outcome)
      const value = await read<unknown>(`/api/deployments/overview?${params.toString()}`, signal)
      if (!value || typeof value !== 'object') throw invalid('invalid deployment overview')
      const overview = value as { active?: unknown; activePage?: unknown; activeCount?: unknown; recent?: unknown; history?: unknown }
      if (!Array.isArray(overview.active) || !Number.isSafeInteger(overview.activePage) || !Number.isSafeInteger(overview.activeCount)
        || !overview.history || typeof overview.history !== 'object' || !Array.isArray((overview.history as { items?: unknown }).items)) throw invalid('invalid deployment overview')
      return value as DeploymentOverview
    },
    async detail(id, query, signal) {
      const params = new URLSearchParams({ page: String(query.page), status: query.status, q: query.query, warningPage: String(query.warningPage ?? 1) })
      if (query.nodeId) params.set('nodeId', query.nodeId)
      const value = await read<unknown>(`/api/deployments/${encodeURIComponent(id)}/detail?${params.toString()}`, signal)
      if (!value || typeof value !== 'object' || !hasObject((value as { summary?: unknown }).summary)) throw invalid('invalid deployment detail')
      if ('device' in value) {
        const device = (value as { device?: unknown }).device
        if (!hasObject(device) || typeof device.nodeId !== 'string' || typeof device.name !== 'string' || typeof device.phase !== 'string'
          || !Array.isArray(device.components) || !Array.isArray(device.warnings)) throw invalid('invalid deployment detail')
      } else {
        const detail = value as { warnings?: unknown; warningTotal?: unknown; devices?: unknown }
        if (!Array.isArray(detail.warnings) || !Number.isSafeInteger(detail.warningTotal) || !deploymentPage(detail.devices)) throw invalid('invalid deployment detail')
      }
      return value as DeploymentDetail
    },
    async warningDevices(id, key, page, signal) {
      const value = await read<unknown>(`/api/deployments/${encodeURIComponent(id)}/warnings?${new URLSearchParams({ key, page: String(page) }).toString()}`, signal)
      if (!deploymentPage(value)) throw invalid('invalid deployment warning devices')
      return value as DeploymentPage<{ nodeId: string; name: string }>
    },
    async isolation(signal) {
      const value = await read<unknown>('/api/deployments/isolation', signal)
      if (!Array.isArray(value)) throw invalid('invalid deployment isolation')
      return value as Array<DeploymentIsolation & { nodeId: string }>
    },
    async status(id, signal) {
      const value = await read<unknown>(`/api/deployments/${encodeURIComponent(id)}/status`, signal)
      if (!hasObject(value) || !(value.preview === null || validStatusPreview(value.preview))
        || !(value.execution === null || validStatusExecution(value.execution))) throw invalid('invalid deployment status')
      return value as unknown as DeploymentStatus
    },
    async record(id, signal) {
      const value = await read<unknown>(`/api/deployments/${encodeURIComponent(id)}/record`, signal)
      if (!hasObject(value) || !(value.preview === null || validStoredPreview(value.preview))
        || !(value.execution === null || validStoredExecution(value.execution))) throw invalid('invalid deployment record')
      return value as unknown as { preview: StoredDeploymentPreview | null; execution: StoredDeploymentExecution | null }
    },
    async preview(selection, signal) {
      const value = await write<unknown>('/api/deployments/preview', selection, signal)
      if (!validStoredPreview(value)) throw invalid('invalid deployment preview')
      return value as unknown as StoredDeploymentPreview
    },
    async start(id, policy, signal) {
      const value = await write<unknown>(`/api/deployments/${encodeURIComponent(id)}/start`, { policy }, signal)
      if (!validStoredPreview(value)) throw invalid('invalid deployment start')
      return value as unknown as StoredDeploymentPreview
    },
    withdraw(requestId, signal) {
      return write<unknown>(`/api/deployments/${encodeURIComponent(requestId)}/withdraw`, {}, signal)
    },
    async switchNow(requestId, signal) {
      const value = await write<unknown>(`/api/deployments/${encodeURIComponent(requestId)}/switch`, {}, signal)
      if (!validStoredPreview(value)) throw invalid('invalid deployment switch')
      return value as unknown as StoredDeploymentPreview
    },
  }
}
