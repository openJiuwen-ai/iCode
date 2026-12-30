// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { IncomingMessage, ServerResponse } from 'node:http'

import type { ComponentState } from '../../../framework/shared/component-contracts/component-state.js'
import type { NodeState } from '../../devices/contracts/device.js'
import type { PluginRetirement } from '../../../engineering/release/contracts/plugin-retirement.js'
import type { ReleaseManifest } from '../../../engineering/release/contracts/releases.js'
import type { ServerComponentState } from '../deployment/contracts/host-state.js'
import { dependencySatisfied } from '../../../framework/shared/dependencies/dependencies.js'
import { compareReleaseVersions, isReleaseVersion } from '../../../engineering/release/contracts/release-versions.js'
import { json } from '../../../framework/shared/http/http.js'
import type { AdminActor } from '../../../console/contracts/identity.js'
import { HttpError } from '../../../framework/shared/http/request-contract.js'

export interface DependencyGraphNode {
  id: string
  componentId: string
  name: string
  version: string
  type: ComponentState['type'] | 'reference'
  host: 'core' | 'service' | 'resource'
  status: string
  installed: boolean
  dependencyMetadata: 'reported' | 'catalog' | 'missing'
}

export interface DependencyGraphEdge {
  id: string
  source: string
  target: string
  componentId: string
  range: string
  host: 'core' | 'service' | 'resource'
  sourceKind: 'reported' | 'catalog'
  satisfied?: boolean
}

export interface DependencyGraphSnapshot {
  view: 'catalog' | 'client' | 'server'
  title: string
  observedAt: string
  scopeNote: string
  catalogRevision?: string
  nodes: DependencyGraphNode[]
  edges: DependencyGraphEdge[]
}

type CurrentComponent = ComponentState | ServerComponentState

export interface DependencyCatalogReleaseRef {
  componentId: string
  version: string
}

export interface DependencyCatalogQuery {
  includeCurrent?: boolean
  releases?: readonly DependencyCatalogReleaseRef[]
}

const isCatalogComponentId = (value: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) && !['__proto__', 'constructor', 'prototype'].includes(value)

export function catalogRefsFor(components: readonly CurrentComponent[]): DependencyCatalogReleaseRef[] {
  const seen = new Set<string>()
  const refs: DependencyCatalogReleaseRef[] = []
  for (const component of components) {
    if (component.version === 'uninstalled' || Object.hasOwn(component, 'dependencies')) continue
    if (!isCatalogComponentId(component.id) || !isReleaseVersion(component.version)) continue
    const key = `${component.id}@${component.version}`
    if (seen.has(key)) continue
    seen.add(key)
    refs.push({ componentId: component.id, version: component.version })
  }
  return refs
}

function releaseHost(release: ReleaseManifest): 'core' | 'service' | 'resource' {
  if (release.hostApi === 'skill-v1') return 'resource'
  return release.hostApi.startsWith('server') ? 'service' : 'core'
}

function dependenciesFor(component: CurrentComponent, host: 'core' | 'service' | 'resource', releases: ReleaseManifest[]) {
  if (Object.hasOwn(component, 'dependencies')) return { dependencies: component.dependencies ?? [], sourceKind: 'reported' as const }
  const exact = releases.find(release => release.componentId === component.id && release.version === component.version && releaseHost(release) === host)
  return exact ? { dependencies: exact.dependencies ?? [], sourceKind: 'catalog' as const } : undefined
}

export function installedDependencyGraph(view: 'client' | 'server', title: string, components: CurrentComponent[], releases: ReleaseManifest[], observedAt: string, catalogRevision?: string): DependencyGraphSnapshot {
  const host = view === 'client' ? 'core' as const : 'service' as const
  const nodes = new Map<string, DependencyGraphNode>()
  const declarations = new Map<string, ReturnType<typeof dependenciesFor>>()
  for (const component of components) {
    if (component.version === 'uninstalled') continue
    const componentHost = component.type === 'skill' ? 'resource' : host
    const id = `${componentHost}:${component.id}`
    const declared = dependenciesFor(component, componentHost, releases)
    declarations.set(id, declared)
    nodes.set(id, {
      id, componentId: component.id, name: 'name' in component && typeof component.name === 'string' ? component.name : component.id,
      version: component.version, type: component.type, host: componentHost, status: component.installation?.enabled === false || 'enabled' in component && component.enabled === false ? 'disabled' : component.health,
      installed: true, dependencyMetadata: declared?.sourceKind ?? 'missing',
    })
  }
  const edges: DependencyGraphEdge[] = []
  for (const node of [...nodes.values()]) {
    const declared = declarations.get(node.id)
    if (!declared) continue
    for (const dependency of declared.dependencies) {
      const dependencyHost = dependency.host ?? host
      const targetId = `${dependencyHost}:${dependency.componentId}`
      if (!nodes.has(targetId)) nodes.set(targetId, {
        id: targetId, componentId: dependency.componentId, name: dependency.componentId, version: '未知', type: 'reference', host: dependencyHost,
        status: dependencyHost === host ? '未安装' : '未采集', installed: false, dependencyMetadata: 'missing',
      })
      const target = nodes.get(targetId)!
      edges.push({ id: `edge:${edges.length}`, source: node.id, target: targetId, componentId: dependency.componentId,
        range: dependency.range, host: dependencyHost, sourceKind: declared.sourceKind,
        ...(target.installed ? { satisfied: dependencySatisfied(target.version, dependency.range) } : {}) })
    }
  }
  return { view, title, observedAt, ...(catalogRevision ? { catalogRevision } : {}), nodes: [...nodes.values()], edges,
    scopeNote: view === 'client'
      ? '该图仅表示所选客户端最后一次上报的安装组合；跨端依赖显示为未采集引用，其他客户端不在反向依赖范围内。'
      : '该图仅表示 Control 当前可验证的服务端安装组合；客户端依赖显示为未采集引用。' }
}

export function catalogDependencyGraph(release: ReleaseManifest, releases: ReleaseManifest[], observedAt: string, catalogRevision?: string): DependencyGraphSnapshot {
  const host = releaseHost(release)
  const rootId = `${host}:${release.componentId}@${release.version}`
  const nodes: DependencyGraphNode[] = [{ id: rootId, componentId: release.componentId, name: release.componentId, version: release.version,
    type: release.type ?? 'feature', host, status: '已发布', installed: false, dependencyMetadata: 'catalog' }]
  const edges: DependencyGraphEdge[] = []
  for (const dependency of release.dependencies ?? []) {
    const dependencyHost = dependency.host ?? host
    const targetId = `${dependencyHost}:${dependency.componentId}@${dependency.range}`
    const matching = releases.filter(candidate => candidate.componentId === dependency.componentId && releaseHost(candidate) === dependencyHost && dependencySatisfied(candidate.version, dependency.range))
    nodes.push({ id: targetId, componentId: dependency.componentId, name: dependency.componentId,
      version: dependency.range, type: 'reference', host: dependencyHost, status: matching.length ? `${matching.length} 个兼容发布版本` : '无兼容发布版本',
      installed: false, dependencyMetadata: 'catalog' })
    edges.push({ id: `edge:${edges.length}`, source: rootId, target: targetId, componentId: dependency.componentId,
      range: dependency.range, host: dependencyHost, sourceKind: 'catalog', satisfied: matching.length > 0 })
  }
  return { view: 'catalog', title: `${release.componentId}@${release.version}`, observedAt, ...(catalogRevision ? { catalogRevision } : {}), nodes, edges,
    scopeNote: '发布视角只展示所选确切版本的声明及兼容范围；范围节点不是已安装版本，也不代表一个部署组合。切换版本会重新构建整张图。' }
}

export function catalogOverviewGraph(
  releases: ReleaseManifest[],
  observedAt: string,
  catalogRevision?: string,
  retirements: readonly PluginRetirement[] = [],
): DependencyGraphSnapshot {
  const retired = new Set(retirements.map(item => `${item.host}:${item.componentId}`))
  const latest = new Map<string, ReleaseManifest>()
  for (const release of releases) {
    const id = `${releaseHost(release)}:${release.componentId}`
    if (retired.has(id)) continue
    const previous = latest.get(id)
    if (!previous || compareReleaseVersions(release.version, previous.version) > 0) latest.set(id, release)
  }
  const nodes: DependencyGraphNode[] = [...latest].sort(([a], [b]) => a.localeCompare(b)).map(([id, release]) => ({
    id, componentId: release.componentId, name: release.componentId, version: release.version,
    type: release.type ?? 'feature', host: releaseHost(release), status: '已发布', installed: false, dependencyMetadata: 'catalog',
  }))
  const nodeById = new Map(nodes.map(node => [node.id, node]))
  const edges: DependencyGraphEdge[] = []
  for (const [id, release] of latest) for (const dependency of release.dependencies ?? []) {
    const host = dependency.host ?? releaseHost(release)
    const targetId = `${host}:${dependency.componentId}`
    let target = nodeById.get(targetId)
    if (!target) {
      target = { id: targetId, componentId: dependency.componentId, name: dependency.componentId, version: '未知',
        type: 'reference', host, status: '无可用发布版本', installed: false, dependencyMetadata: 'missing' }
      nodes.push(target)
      nodeById.set(targetId, target)
    }
    edges.push({ id: `edge:${edges.length}`, source: id, target: targetId, componentId: dependency.componentId,
      range: dependency.range, host, sourceKind: 'catalog',
      ...(target.dependencyMetadata === 'catalog' ? { satisfied: dependencySatisfied(target.version, dependency.range) } : { satisfied: false }) })
  }
  return { view: 'catalog', title: '发布组件全景', observedAt, ...(catalogRevision ? { catalogRevision } : {}), nodes, edges,
    scopeNote: '每个活跃组件采用当前目录中最新可用的精确版本及该版本的依赖声明（已声明退役组件不计入全景）；红色点线表示依赖声明未满足（目标版本超出范围或没有可用发布版本）。发布全景不是经过组合校验的部署方案，历史版本的依赖可在发布目录查看。' }
}

interface DependencyGraphCapabilities {
  authenticate(request: IncomingMessage): Promise<AdminActor>
  publicNodes(): Promise<NodeState[]>
  catalog(query?: DependencyCatalogQuery): Promise<{
    releases: ReleaseManifest[]
    revision?: string
    retirements?: readonly PluginRetirement[]
  }>
  serverSnapshot(): Promise<{
    components: ServerComponentState[]
    releases: ReleaseManifest[]
    revision?: string
  }>
  now(): number
}

export function createDependencyGraphRoutes(capabilities: DependencyGraphCapabilities) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (request.method !== 'GET' || url.pathname !== '/api/dependency-graph') return
    await capabilities.authenticate(request)
    const view = url.searchParams.get('view') ?? 'sources'
    const allowed = ['view', 'nodeId', 'componentId', 'version']
    if ([...url.searchParams.keys()].some(key => !allowed.includes(key)) || allowed.some(key => url.searchParams.getAll(key).length > 1)) throw new HttpError(400, 'invalid dependency graph request')
    if (!['sources', 'server', 'client', 'catalog'].includes(view)) throw new HttpError(400, 'invalid dependency graph view')
    const observedAt = new Date(capabilities.now()).toISOString()
    if (view === 'sources') {
      const [{ releases, revision: catalogRevision, retirements }, clients] = await Promise.all([
        capabilities.catalog(),
        capabilities.publicNodes(),
      ])
      return json(response, 200, { observedAt, catalogRevision, clients: clients.map(node => ({ id: node.id, name: node.hostname, status: node.health, lastSeenAt: node.lastSeenAt })),
        catalogGraph: catalogOverviewGraph(releases, observedAt, catalogRevision, retirements) })
    }
    if (view === 'server') {
      const { components, releases, revision: catalogRevision } = await capabilities.serverSnapshot()
      return json(response, 200, installedDependencyGraph('server', '服务端当前安装组合', components, releases, observedAt, catalogRevision))
    }
    if (view === 'client') {
      const nodeId = url.searchParams.get('nodeId')
      const node = (await capabilities.publicNodes()).find(candidate => candidate.id === nodeId)
      if (!node) throw new HttpError(404, 'client dependency graph source not found')
      const { releases, revision: catalogRevision } = await capabilities.catalog({
        includeCurrent: false,
        releases: catalogRefsFor(node.components),
      })
      return json(response, 200, installedDependencyGraph('client', `${node.hostname} · 当前安装组合`, node.components, releases, observedAt, catalogRevision))
    }
    const componentId = url.searchParams.get('componentId'), version = url.searchParams.get('version')
    if (!componentId || !version) throw new HttpError(404, 'catalog dependency graph version not found')
    const exact = isCatalogComponentId(componentId) && isReleaseVersion(version) ? [{ componentId, version }] : []
    const { releases, revision: catalogRevision } = await capabilities.catalog(exact.length ? { releases: exact } : undefined)
    const release = releases.find(candidate => candidate.componentId === componentId && candidate.version === version)
    if (!release) throw new HttpError(404, 'catalog dependency graph version not found')
    return json(response, 200, catalogDependencyGraph(release, releases, observedAt, catalogRevision))
  }
}
