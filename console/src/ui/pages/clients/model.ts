// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { isControlPushEligibleNode, type NodeState } from '../../../../../operations/devices/contracts/device.js'
import type { ClientGroup } from '../../data/clients.js'
import type { ControlWorkspace } from '../../shell/navigation.js'

export type ClientSortKey = 'hostname' | 'accountUsername' | 'health' | 'platform' | 'productVersion' | 'lastSeenAt'
export type ClientSortDirection = 'asc' | 'desc'

export interface ClientQuery {
  q: string
  health: string
  platform: string
  version: string
  page: number
  pageSize: number
  sortKey: ClientSortKey
  sortDirection: ClientSortDirection
}

export interface ClientRow {
  node: NodeState
  productVersion: string
  pushEligible: boolean
}

export interface ClientPage {
  items: ClientRow[]
  total: number
  page: number
  pageCount: number
}

export interface ClientSelectionSummary {
  page: number
  otherPages: number
  hidden: number
  total: number
}

export interface ClientContext {
  kind: 'empty' | 'ready' | 'unavailable'
  nodes: NodeState[]
  missing: string[]
  group?: ClientGroup
}

const healthRank: Record<string, number> = { critical: 0, offline: 1, pending: 2, healthy: 3 }

export const clientRow = (node: NodeState): ClientRow => ({
  node,
  productVersion: node.productVersion?.version ?? '',
  pushEligible: isControlPushEligibleNode(node),
})

export const eligiblePushNodes = (nodes: NodeState[]): NodeState[] => nodes.filter(isControlPushEligibleNode)

export const attachedEndpointCount = (nodes: NodeState[]): number =>
  nodes.reduce((sum, node) => sum + (node.attachedEndpoints?.length ?? 0), 0)

export const selectableClientIds = (rows: ClientRow[]): string[] =>
  rows.filter(row => row.pushEligible).map(row => row.node.id)

const matchesQuery = (node: NodeState, query: ClientQuery) => {
  if (query.health && node.health !== query.health) return false
  if (query.platform && node.platform !== query.platform) return false
  if (query.version && !node.productVersion?.version?.includes(query.version) && !node.components.some(component => component.version.includes(query.version)
    || `${component.id}@${component.version}`.includes(query.version))) return false
  const q = query.q.trim().toLowerCase()
  if (!q) return true
  return [
    node.hostname,
    node.id,
    node.accountUsername ?? '',
    node.productVersion?.version ?? '',
    ...node.components.flatMap(component => [component.id, component.version, `${component.id}@${component.version}`]),
    ...(node.attachedEndpoints ?? []).flatMap(endpoint => [endpoint.endpointId, endpoint.name, endpoint.hostname, endpoint.version ?? '', endpoint.platform]),
  ].some(value => value.toLowerCase().includes(q))
}

export function filterClients(nodes: NodeState[], query: ClientQuery): ClientRow[] {
  return nodes.filter(node => matchesQuery(node, query)).map(clientRow)
}

const sortValue = (row: ClientRow, key: ClientSortKey): string | number | null => {
  switch (key) {
    case 'hostname': return row.node.hostname || null
    case 'accountUsername': return row.node.accountUsername || null
    case 'health': return healthRank[row.node.health] ?? 4
    case 'platform': return row.node.platform || null
    case 'productVersion': return row.productVersion || null
    case 'lastSeenAt': {
      const value = Date.parse(row.node.lastSeenAt)
      return Number.isFinite(value) ? value : null
    }
  }
}

export function sortClients(rows: ClientRow[], key: ClientSortKey, direction: ClientSortDirection): ClientRow[] {
  return [...rows].sort((left, right) => {
    const a = sortValue(left, key), b = sortValue(right, key)
    if (a === null && b === null) return 0
    if (a === null) return 1
    if (b === null) return -1
    const compared = key === 'productVersion' ? compareReleaseVersions(String(a), String(b))
      : typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))
    return direction === 'desc' ? -compared : compared
  })
}

export function clientPage(nodes: NodeState[], query: ClientQuery): ClientPage {
  const rows = sortClients(filterClients(nodes, query), query.sortKey, query.sortDirection)
  const pageSize = Math.max(1, Math.floor(query.pageSize) || 20)
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize))
  const page = Math.min(Math.max(1, Math.floor(query.page) || 1), pageCount)
  return { items: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length, page, pageCount }
}

export function clientSelectionSummary(selected: ReadonlySet<string>, filtered: ClientRow[], pageItems: ClientRow[]): ClientSelectionSummary {
  const filteredIds = new Set(filtered.map(row => row.node.id))
  const pageIds = new Set(pageItems.map(row => row.node.id))
  let page = 0, otherPages = 0, hidden = 0
  for (const id of selected) {
    if (!filteredIds.has(id)) hidden++
    else if (pageIds.has(id)) page++
    else otherPages++
  }
  return { page, otherPages, hidden, total: selected.size }
}

export function clientContext(nodes: NodeState[], groups: ClientGroup[], workspace: ControlWorkspace): ClientContext {
  const byId = new Map(nodes.map(node => [node.id, node]))
  if (workspace.group) {
    const group = groups.find(item => item.id === workspace.group)
    if (!group || !group.nodeIds) return { kind: 'unavailable', nodes: [], missing: [workspace.group] }
    const missing = group.nodeIds.filter(id => !byId.has(id))
    const context = group.nodeIds.flatMap(id => byId.get(id) ?? [])
    if (group.nodeIds.length && !context.length) return { kind: 'unavailable', nodes: [], missing, group }
    return { kind: context.length ? 'ready' : 'empty', nodes: context, missing, group }
  }
  if (workspace.node) {
    const node = byId.get(workspace.node)
    return node ? { kind: 'ready', nodes: [node], missing: [] } : { kind: 'unavailable', nodes: [], missing: [workspace.node] }
  }
  if (!workspace.nodes.length) return { kind: 'empty', nodes: [], missing: [] }
  const missing = workspace.nodes.filter(id => !byId.has(id))
  const context = workspace.nodes.flatMap(id => byId.get(id) ?? [])
  return { kind: context.length ? 'ready' : 'unavailable', nodes: context, missing }
}
