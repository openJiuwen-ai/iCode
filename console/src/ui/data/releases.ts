// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseWithdrawal } from '../../../../engineering/release/contracts/artifacts.js'
import type { ReleaseComponent, ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import type { ServerComponentState } from '../../../../operations/applications/deployment/contracts/host-state.js'
import type { NodeState } from '../../../../operations/devices/contracts/device.js'
import type { SessionController } from '../shell/session.js'
import { createClientDataApi } from './clients.js'

export interface ReleaseCatalog {
  revision: string
  releases: ReleaseManifest[]
  canWithdraw: boolean
}

export interface ReleaseDirectory {
  components: ReleaseComponent[]
  manifests: ReleaseManifest[]
}

export interface ReleaseWithdrawalRequest {
  catalogRevision: string
  targets: Array<{ componentId: string; version: string }>
  reason: string
}

export interface ReleaseWithdrawalResult {
  catalogRevision: string
  withdrawn: ReleaseWithdrawal[]
}

export interface ReleasesApi {
  catalog(signal?: AbortSignal): Promise<ReleaseCatalog>
  directory(signal?: AbortSignal): Promise<ReleaseDirectory>
  nodes(signal?: AbortSignal): Promise<NodeState[]>
  serverCurrent(signal?: AbortSignal): Promise<ServerComponentState[]>
  withdraw(input: ReleaseWithdrawalRequest, signal?: AbortSignal): Promise<ReleaseWithdrawalResult>
}

const revisionPattern = /^[a-f0-9]{64}$/
const invalid = (message: string) => new Error(message)
const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const optionalText = (value: unknown): boolean => value === undefined || typeof value === 'string'
const releaseComponent = (value: unknown): value is ReleaseComponent => hasObject(value)
  && isText(value.componentId) && (value.role === 'client' || value.role === 'server')
  && Array.isArray(value.versions) && value.versions.every(isText)
const releaseManifest = (value: unknown): value is ReleaseManifest => hasObject(value)
  && isText(value.componentId) && isText(value.version) && isText(value.hostApi)
  && isText(value.artifact) && isText(value.sha256) && isText(value.publisher)
  && (value.sourceKind === undefined || value.sourceKind === 'teams' || value.sourceKind === 'third-party')
  && optionalText(value.runtimePlatform)
const serverComponent = (value: unknown): value is ServerComponentState => hasObject(value)
  && isText(value.id) && isText(value.version)
const withdrawal = (value: unknown): value is ReleaseWithdrawal => hasObject(value)
  && isText(value.componentId) && isText(value.version) && (value.channel === 'test' || value.channel === 'prod')
  && isText(value.reason) && isText(value.at)

export function createReleasesApi(session: Pick<SessionController, 'request'>): ReleasesApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  const write = <T>(path: string, body: unknown, signal?: AbortSignal) => session.request<T>(path, {
    method: 'POST', body: JSON.stringify(body), ...(signal ? { signal } : {}),
  })
  const clients = createClientDataApi(session)
  return {
    async catalog(signal) {
      const value = await read<unknown>('/api/releases/catalog', signal)
      if (!hasObject(value) || !isText(value.revision) || !revisionPattern.test(value.revision)
        || !Array.isArray(value.releases) || !value.releases.every(releaseManifest)
        || typeof value.canWithdraw !== 'boolean') throw invalid('invalid release catalog')
      return { revision: value.revision, releases: value.releases, canWithdraw: value.canWithdraw }
    },
    async directory(signal) {
      const value = await read<unknown>('/api/release-components?view=directory', signal)
      if (!hasObject(value) || !Array.isArray(value.components) || !value.components.every(releaseComponent)
        || !Array.isArray(value.manifests) || !value.manifests.every(releaseManifest)) throw invalid('invalid release directory')
      return { components: value.components, manifests: value.manifests }
    },
    nodes(signal) {
      return clients.nodes(signal)
    },
    async serverCurrent(signal) {
      const value = await read<unknown>('/api/server-overview?view=current', signal)
      if (!hasObject(value) || !Array.isArray(value.components) || !value.components.every(serverComponent)) throw invalid('invalid server components')
      return value.components
    },
    async withdraw(input, signal) {
      const value = await write<unknown>('/api/releases/withdraw', input, signal)
      if (!hasObject(value) || !isText(value.catalogRevision) || !Array.isArray(value.withdrawn)
        || !value.withdrawn.every(withdrawal)) throw invalid('invalid withdrawal')
      return { catalogRevision: value.catalogRevision, withdrawn: value.withdrawn }
    },
  }
}
