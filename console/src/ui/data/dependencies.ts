// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SessionController } from '../shell/session.js'
import type { DependencyGraphEdge, DependencyGraphNode, DependencyGraphSnapshot } from '../../../../operations/applications/src/dependency-graph.js'

export interface DependencyClient {
  id: string
  name: string
  status: string
  lastSeenAt: string
}

export interface DependencySources {
  observedAt: string
  clients: DependencyClient[]
  catalogGraph: DependencyGraphSnapshot
  catalogRevision?: string
}

export type DependencySnapshotView = 'server' | 'client'

export interface DependenciesApi {
  sources(signal?: AbortSignal): Promise<DependencySources>
  snapshot(view: DependencySnapshotView, nodeId?: string, signal?: AbortSignal): Promise<DependencyGraphSnapshot>
}

const nodeTypes = ['platform', 'feature', 'managed', 'compat-host', 'infrastructure', 'skill', 'reference']
const hosts = ['core', 'service', 'resource']
const metadata = ['reported', 'catalog', 'missing']
const invalid = (message: string) => new Error(message)
const hasObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const isText = (value: unknown): value is string => typeof value === 'string' && Boolean(value)
const isOneOf = (value: unknown, allowed: string[]): boolean => typeof value === 'string' && allowed.includes(value)

const graphNode = (value: unknown): value is DependencyGraphNode => hasObject(value)
  && isText(value.id) && isText(value.componentId) && isText(value.name) && isText(value.version)
  && isOneOf(value.type, nodeTypes) && isOneOf(value.host, hosts) && isText(value.status)
  && typeof value.installed === 'boolean' && isOneOf(value.dependencyMetadata, metadata)

const graphEdge = (value: unknown): value is DependencyGraphEdge => hasObject(value)
  && isText(value.id) && isText(value.source) && isText(value.target) && isText(value.componentId)
  && typeof value.range === 'string' && isOneOf(value.host, hosts) && isOneOf(value.sourceKind, ['reported', 'catalog'])
  && (value.satisfied === undefined || typeof value.satisfied === 'boolean')

const snapshot = (value: unknown): value is DependencyGraphSnapshot => hasObject(value)
  && isOneOf(value.view, ['catalog', 'client', 'server']) && isText(value.title) && isText(value.observedAt)
  && isText(value.scopeNote) && (value.catalogRevision === undefined || isText(value.catalogRevision))
  && Array.isArray(value.nodes) && value.nodes.every(graphNode)
  && Array.isArray(value.edges) && value.edges.every(graphEdge)

const client = (value: unknown): value is DependencyClient => hasObject(value)
  && isText(value.id) && isText(value.name) && isText(value.status) && isText(value.lastSeenAt)

export function createDependenciesApi(session: Pick<SessionController, 'request'>): DependenciesApi {
  const read = <T>(path: string, signal?: AbortSignal) => session.request<T>(path, signal ? { signal } : undefined)
  return {
    async sources(signal) {
      const value = await read<unknown>('/api/dependency-graph?view=sources', signal)
      if (!hasObject(value) || !isText(value.observedAt) || (value.catalogRevision !== undefined && !isText(value.catalogRevision))
        || !Array.isArray(value.clients) || !value.clients.every(client) || !snapshot(value.catalogGraph)) throw invalid('invalid dependency sources')
      return {
        observedAt: value.observedAt, clients: value.clients as DependencyClient[], catalogGraph: value.catalogGraph,
        ...(value.catalogRevision === undefined ? {} : { catalogRevision: value.catalogRevision }),
      }
    },
    async snapshot(view, nodeId, signal) {
      const path = view === 'server' ? '/api/dependency-graph?view=server'
        : `/api/dependency-graph?view=client&nodeId=${encodeURIComponent(nodeId ?? '')}`
      const value = await read<unknown>(path, signal)
      if (!snapshot(value)) throw invalid('invalid dependency snapshot')
      return value
    },
  }
}
