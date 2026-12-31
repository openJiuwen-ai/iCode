// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ReleaseComponent, ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'

export interface BusinessNodeFacts {
  components: Array<{ id: string; version: string }>
}
export interface BusinessServerFacts {
  id: string
  version: string
  lastError?: string
}

export interface BusinessCatalogInput {
  components: ReleaseComponent[]
  manifests: ReleaseManifest[]
  available?: ReleaseManifest[]
  nodes?: BusinessNodeFacts[]
  server?: BusinessServerFacts[]
}

export type BusinessSource = 'teams' | 'legacy'
export type BusinessStatus = 'available' | 'unavailable' | 'unknown'
export interface BusinessQuery {
  q: string
  role: '' | 'client' | 'server'
  source: '' | BusinessSource
  platform: string
  status: '' | BusinessStatus
}

export interface BusinessArtifact {
  version: string
  sha256: string
  status: BusinessStatus
  sourceCommit?: string
  builtAt?: string
}

export interface BusinessRow {
  componentId: string
  role: 'client' | 'server'
  source: BusinessSource
  sourceLabel: string
  current: string
  versions: string[]
  availableVersions: string[]
  status: BusinessStatus
  platforms: string[]
  artifacts: BusinessArtifact[]
}

export const businessSourceLabels: Record<BusinessSource, string> = { teams: 'Teams 自带', legacy: '历史未标注' }

const clientVersions = (nodes: BusinessNodeFacts[], componentId: string): string => {
  const counts = new Map<string, number>()
  for (const node of nodes) {
    const version = node.components.find(component => component.id === componentId)?.version
    if (version) counts.set(version, (counts.get(version) ?? 0) + 1)
  }
  if (!counts.size) return '未安装'
  return [...counts].map(([version, count]) => `${version} · ${count} 台`).join('、')
}

const currentVersion = (component: ReleaseComponent, input: BusinessCatalogInput): string => {
  if (component.role === 'server') {
    if (!input.server) return '服务端数据不可用'
    const server = input.server.find(server => server.id === component.componentId)
    if (!server) return '未安装'
    if (server.version === 'unavailable') return server.lastError ? `身份不可读 · ${server.lastError}` : '身份不可读'
    return server.version
  }
  if (!input.nodes) return '客户端数据不可用'
  return clientVersions(input.nodes, component.componentId)
}

export function businessRows(input: BusinessCatalogInput): BusinessRow[] {
  const manifestsByComponent = new Map<string, ReleaseManifest[]>()
  for (const manifest of input.manifests) {
    const manifests = manifestsByComponent.get(manifest.componentId)
    if (manifests) manifests.push(manifest)
    else manifestsByComponent.set(manifest.componentId, [manifest])
  }
  const available = input.available ? new Set(input.available.map(manifest => `${manifest.componentId}@${manifest.version}`)) : undefined
  const status = (componentId: string, version: string): BusinessStatus => !available
    ? 'unknown' : available.has(`${componentId}@${version}`) ? 'available' : 'unavailable'
  return input.components.flatMap(component => {
    const manifests = manifestsByComponent.get(component.componentId) ?? []
    if (manifests.some(manifest => manifest.sourceKind === 'third-party')) return []
    const source: BusinessSource = manifests.length && manifests.every(manifest => manifest.sourceKind === 'teams') ? 'teams' : 'legacy'
    const artifacts = manifests.filter(manifest => component.versions.includes(manifest.version)).map(manifest => ({
      version: manifest.version,
      sha256: manifest.sha256,
      status: status(component.componentId, manifest.version),
      ...(manifest.source?.commit ? { sourceCommit: manifest.source.commit } : {}),
      ...(manifest.builtAt ? { builtAt: manifest.builtAt } : {}),
    }))
    const availableVersions = component.versions.filter(version => status(component.componentId, version) === 'available')
    const rowStatus: BusinessStatus = availableVersions.length ? 'available'
      : artifacts.length && artifacts.every(artifact => artifact.status === 'unavailable') ? 'unavailable' : 'unknown'
    return [{
      componentId: component.componentId,
      role: component.role,
      source,
      sourceLabel: businessSourceLabels[source],
      current: currentVersion(component, input),
      versions: [...component.versions],
      availableVersions,
      status: rowStatus,
      platforms: [...new Set(manifests.flatMap(manifest => manifest.runtimePlatform ? [manifest.runtimePlatform] : []))].sort(),
      artifacts,
    }]
  })
}

export function filterBusinessRows(rows: BusinessRow[], query: BusinessQuery): BusinessRow[] {
  const q = query.q.trim().toLowerCase()
  return rows.filter(row => (!query.role || row.role === query.role)
    && (!query.source || row.source === query.source)
    && (!query.platform || row.platforms.includes(query.platform))
    && (!query.status || row.status === query.status)
    && (!q || [row.componentId, ...row.versions, ...row.platforms].some(value => value.toLowerCase().includes(q))))
}

export interface WithdrawAvailability {
  enabled: boolean
  reason: string
}

export function withdrawBlockReason(input: { catalogReady: boolean; canWithdraw: boolean }): string {
  if (!input.catalogReady) return '发布目录未就绪，暂不可撤回'
  if (!input.canWithdraw) return '当前环境未开放撤回能力'
  return ''
}

export function withdrawAvailability(input: {
  catalogReady: boolean
  canWithdraw: boolean
  reason: string
  target?: { componentId: string; version: string }
  versions: string[]
}): WithdrawAvailability {
  const block = withdrawBlockReason(input)
  if (block) return { enabled: false, reason: block }
  if (!input.versions.length) return { enabled: false, reason: '目录中没有可撤回的版本' }
  if (!input.target || !input.versions.includes(input.target.version)) return { enabled: false, reason: '请选择目录中的撤回版本' }
  if (!input.reason.trim()) return { enabled: false, reason: '请填写撤回原因' }
  return { enabled: true, reason: '' }
}

export function withdrawRequest(catalogRevision: string, row: BusinessRow, version: string, reason: string) {
  return { catalogRevision, targets: [{ componentId: row.componentId, version }], reason: reason.trim() }
}
