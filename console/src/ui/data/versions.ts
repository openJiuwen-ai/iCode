// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  ComparedInstallation, ComparedRelease, SourceComponentComparison, VersionComparisonSnapshot, VersionSourceCollectionState,
} from '../../../../engineering/release/contracts/version-comparison.js'
import type { SessionController } from '../shell/session.js'

export interface VersionsApi {
  snapshot(branch: string, nodeIds: readonly string[], signal?: AbortSignal): Promise<VersionComparisonSnapshot>
  collect(branch: string, signal?: AbortSignal): Promise<VersionSourceCollectionState>
}

const readStatuses = ['ready', 'unconfigured', 'error']
const collectionStatuses = ['unconfigured', 'idle', 'running', 'succeeded', 'failed']
const purposes = ['dev', 'main', 'prod']
const roles = ['client', 'server', 'tool']
const identities = ['artifact-map', 'version-map', 'unknown', 'development', 'unreported']
const healths = ['healthy', 'pending', 'critical', 'offline']
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string'
const isFilled = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isOneOf = (value: unknown, allowed: readonly string[]): boolean => typeof value === 'string' && allowed.includes(value)
const optionalText = (value: unknown): boolean => value === undefined || typeof value === 'string'
const isRead = (value: unknown): boolean => isObject(value) && isOneOf(value.status, readStatuses) && isText(value.collectedAt) && optionalText(value.message)
const invalid = (message: string) => new Error(message)

const release = (value: unknown): value is ComparedRelease => isObject(value)
  && isFilled(value.version) && isFilled(value.sha256)
  && (value.source === undefined || (isObject(value.source) && optionalText(value.source.commit)))
  && optionalText(value.builtAt)

const comparison = (value: unknown): value is SourceComponentComparison => isObject(value)
  && isFilled(value.componentId) && isObject(value.baseline)
  && isFilled(value.baseline.version) && isFilled(value.baseline.commit) && isFilled(value.baseline.sha256)
  && isFilled(value.inputSha256) && isFilled(value.baselineInputSha256) && isOneOf(value.status, ['same', 'changed'])
  && Array.isArray(value.changedFiles) && value.changedFiles.every(file => typeof file === 'string')

const installation = (value: unknown): value is ComparedInstallation => isObject(value)
  && isFilled(value.componentId) && optionalText(value.version) && optionalText(value.sha256) && optionalText(value.commit)
  && isOneOf(value.identity, identities) && (value.health === undefined || isOneOf(value.health, healths)) && optionalText(value.message)

const nodeSummary = (value: unknown): boolean => isObject(value)
  && isFilled(value.id) && isFilled(value.hostname) && isFilled(value.platform) && isFilled(value.lastSeenAt) && isOneOf(value.health, healths)

const client = (value: unknown): boolean => isObject(value) && nodeSummary(value)
  && Array.isArray(value.components) && value.components.every(installation)

function environment(value: unknown): boolean {
  if (!isRead(value) || !isObject(value)) return false
  const server = value.server, clients = value.clients
  if (!isRead(server) || !isObject(server) || !Array.isArray(server.components) || !server.components.every(installation)) return false
  if (!isRead(clients) || !isObject(clients)) return false
  return Array.isArray(clients.available) && clients.available.every(nodeSummary)
    && Array.isArray(clients.selected) && clients.selected.every(client)
    && Array.isArray(clients.missingNodeIds) && clients.missingNodeIds.every(isFilled)
}

const sourceSnapshot = (value: unknown): boolean => value === undefined || isObject(value)
  && value.schemaVersion === 1 && isFilled(value.branch) && isFilled(value.commit) && Array.isArray(value.components)

const component = (value: unknown): boolean => isObject(value)
  && isFilled(value.componentId) && isFilled(value.name) && isOneOf(value.role, roles)
  && (value.latest === undefined || release(value.latest)) && (value.formal === undefined || release(value.formal))
  && (value.comparison === undefined || comparison(value.comparison))

const collection = (value: unknown): value is VersionSourceCollectionState => isObject(value)
  && isOneOf(value.status, collectionStatuses) && optionalText(value.automaticBranch) && optionalText(value.branch)
  && optionalText(value.startedAt) && optionalText(value.finishedAt) && optionalText(value.message)
  && (value.intervalMs === undefined || typeof value.intervalMs === 'number' && Number.isFinite(value.intervalMs))

function snapshot(value: unknown, branch: string): value is VersionComparisonSnapshot {
  if (!isObject(value) || value.schemaVersion !== 2 || value.branch !== branch || !isText(value.collectedAt)) return false
  if (!isOneOf(value.currentEnvironment, ['test', 'prod']) || !isOneOf(value.currentPurpose, purposes)) return false
  if (!Array.isArray(value.selectedNodeIds) || !value.selectedNodeIds.every(isText)) return false
  if (!isRead(value.catalog)) return false
  const source = value.source
  if (!isObject(source) || !sourceSnapshot(source.snapshot) || !isRead(source)) return false
  if (!collection(value.collection)) return false
  if (!Array.isArray(value.components) || !value.components.every(component)) return false
  const environments = value.environments
  return isObject(environments) && purposes.every(purpose => environment(environments[purpose]))
}

export function createVersionsApi(session: Pick<SessionController, 'request'>): VersionsApi {
  return {
    async snapshot(branch, nodeIds, signal) {
      const query = new URLSearchParams({ branch })
      for (const nodeId of nodeIds) query.append('nodeId', nodeId)
      const value = await session.request<unknown>(`/api/version-comparison?${query}`, signal ? { signal } : undefined)
      if (!snapshot(value, branch)) throw invalid('invalid version comparison')
      return value
    },
    async collect(branch, signal) {
      const value = await session.request<unknown>('/api/version-comparison/collect', {
        method: 'POST', body: JSON.stringify({ branch }), ...(signal ? { signal } : {}),
      })
      if (!collection(value)) throw invalid('invalid version collection')
      return value
    },
  }
}
