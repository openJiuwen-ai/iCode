// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { DependencyGraphEdge, DependencyGraphNode, DependencyGraphSnapshot } from '../../../../../operations/applications/src/dependency-graph.js'

export type DependencyDirection = 'both' | 'out' | 'in'
export type DependencyDepth = 'one' | 'all'

export interface DependencyQuery {
  type: string
  host: string
  search: string
  direction: DependencyDirection
  depth: DependencyDepth
}

export const emptyDependencyQuery: DependencyQuery = { type: '', host: '', search: '', direction: 'both', depth: 'one' }

export interface DependencyPoint { x: number; y: number }

export interface DependencyView {
  nodes: DependencyGraphNode[]
  edges: DependencyGraphEdge[]
  positions: Map<string, DependencyPoint>
  related: Set<string>
}

export interface DependencyRelation {
  id: string
  componentId: string
  version: string
  range: string
  status: string
  installed: boolean
  metadata: string
  satisfaction: string
  satisfied?: boolean
}

export interface DependencySelection {
  node: DependencyGraphNode
  direct: DependencyRelation[]
  reverse: DependencyRelation[]
}

const metadataLabels: Record<DependencyGraphNode['dependencyMetadata'], string> = {
  reported: '运行时上报', catalog: '发布目录补充', missing: '没有可验证的声明',
}

const typeLabels: Record<DependencyGraphNode['type'], string> = {
  platform: '平台', feature: '功能', managed: '托管', 'compat-host': '兼容宿主',
  infrastructure: '基础设施', skill: '技能', reference: '引用',
}

export const dependencyMetadataLabel = (value: DependencyGraphNode['dependencyMetadata']): string => metadataLabels[value]

export const dependencyTypeLabel = (value: DependencyGraphNode['type']): string => typeLabels[value] ?? value

export const dependencySatisfactionLabel = (satisfied: boolean | undefined): string =>
  satisfied === undefined ? '未验证' : satisfied ? '满足' : '不满足'

export const dependencySourceKindLabel = (sourceKind: DependencyGraphEdge['sourceKind']): string =>
  sourceKind === 'reported' ? '运行时上报' : '发布目录'

export const dependencyHostLabel = (host: DependencyGraphNode['host']): string =>
  host === 'core' ? '客户端' : host === 'service' ? '服务端' : '资源'

export function dependencyEdgePath(from: DependencyPoint, to: DependencyPoint, halfWidth: number, nodeHeight: number): string {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (Math.abs(dx) < 1) {
    const x = from.x + halfWidth
    const arc = Math.min(72, Math.max(38, Math.abs(dy) * 0.35))
    return `M ${x} ${from.y} C ${x + arc} ${from.y}, ${x + arc} ${to.y}, ${x} ${to.y}`
  }
  const sign = dx >= 0 ? 1 : -1
  const sx = from.x + sign * halfWidth
  const tx = to.x - sign * halfWidth
  if (Math.abs(dx) > 300 && Math.abs(dy) < nodeHeight * 0.9) {
    const bow = dy >= 0 ? -48 : 48
    return `M ${sx} ${from.y} C ${from.x + dx * 0.35} ${from.y + bow}, ${from.x + dx * 0.65} ${to.y + bow}, ${tx} ${to.y}`
  }
  return `M ${sx} ${from.y} C ${from.x + dx * 0.45} ${from.y}, ${from.x + dx * 0.55} ${to.y}, ${tx} ${to.y}`
}

export function dependencyScc(nodes: DependencyGraphNode[], edges: DependencyGraphEdge[]): string[][] {
  const ids = new Set(nodes.map(node => node.id))
  const out = new Map(nodes.map(node => [node.id, [] as string[]]))
  for (const edge of edges) if (ids.has(edge.source) && ids.has(edge.target)) out.get(edge.source)!.push(edge.target)
  for (const values of out.values()) values.sort()
  let index = 0
  const stack: string[] = [], onStack = new Set<string>(), indexes = new Map<string, number>(), low = new Map<string, number>()
  const groups: string[][] = []
  const visit = (id: string) => {
    indexes.set(id, index); low.set(id, index++); stack.push(id); onStack.add(id)
    for (const next of out.get(id)!) {
      if (!indexes.has(next)) {
        visit(next)
        low.set(id, Math.min(low.get(id)!, low.get(next)!))
      } else if (onStack.has(next)) low.set(id, Math.min(low.get(id)!, indexes.get(next)!))
    }
    if (low.get(id) === indexes.get(id)) {
      const group: string[] = []
      let item: string
      do {
        item = stack.pop()!
        onStack.delete(item)
        group.push(item)
      } while (item !== id)
      groups.push(group.sort())
    }
  }
  for (const node of [...nodes].sort((a, b) => a.id.localeCompare(b.id))) if (!indexes.has(node.id)) visit(node.id)
  return groups
}

export function dependencyOverviewLayout(nodes: DependencyGraphNode[], edges: DependencyGraphEdge[]): Map<string, DependencyPoint> {
  const nodeIds = new Set(nodes.map(node => node.id))
  const validEdges = edges.filter(edge => nodeIds.has(edge.source) && nodeIds.has(edge.target))
  const connectedIds = new Set<string>()
  for (const edge of validEdges) {
    connectedIds.add(edge.source)
    connectedIds.add(edge.target)
  }
  const connectedNodes = nodes.filter(node => connectedIds.has(node.id))
  const isolatedIds = nodes.filter(node => !connectedIds.has(node.id)).map(node => node.id).sort()
  const positions = new Map<string, DependencyPoint>()

  let maxConnectedRows = 0
  let maxColumnIndex = 0

  if (connectedNodes.length) {
    const groups = dependencyScc(connectedNodes, validEdges), groupOf = new Map<string, number>()
    groups.forEach((group, index) => group.forEach(id => groupOf.set(id, index)))
    const incoming = new Map(groups.map((_, index) => [index, new Set<number>()]))
    const outgoing = new Map(groups.map((_, index) => [index, new Set<number>()]))
    for (const edge of validEdges) {
      const from = groupOf.get(edge.source), to = groupOf.get(edge.target)
      if (from !== undefined && to !== undefined && from !== to) {
        outgoing.get(from)!.add(to)
        incoming.get(to)!.add(from)
      }
    }
    const initialInDegree = new Map(groups.map((_, index) => [index, incoming.get(index)!.size]))
    const byFirst = (left: number, right: number) => groups[left]![0]!.localeCompare(groups[right]![0]!)
    const queue = [...incoming].filter(([, values]) => !values.size).map(([id]) => id).sort(byFirst)
    const layer = new Map(queue.map(id => [id, 0]))
    while (queue.length) {
      const current = queue.shift()!
      for (const next of [...outgoing.get(current)!].sort(byFirst)) {
        layer.set(next, Math.max(layer.get(next) ?? 0, (layer.get(current) ?? 0) + 1))
        incoming.get(next)!.delete(current)
        if (!incoming.get(next)!.size) queue.push(next)
      }
    }
    for (let id = 0; id < groups.length; id++) {
      if ((initialInDegree.get(id) ?? 0) !== 0) continue
      const targets = [...outgoing.get(id)!]
      if (!targets.length) continue
      const minTargetLayer = Math.min(...targets.map(target => layer.get(target) ?? 0))
      if (minTargetLayer > 1) layer.set(id, minTargetLayer - 1)
    }

    const columns = new Map<number, string[]>()
    groups.forEach((group, id) => {
      const column = layer.get(id) ?? 0
      columns.set(column, [...(columns.get(column) ?? []), ...group])
    })
    const sortedColumns = [...columns.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids.sort())
    maxColumnIndex = Math.max(0, sortedColumns.length - 1)

    const outNeighbors = new Map<string, string[]>()
    const inNeighbors = new Map<string, string[]>()
    for (const node of connectedNodes) {
      outNeighbors.set(node.id, [])
      inNeighbors.set(node.id, [])
    }
    for (const edge of validEdges) {
      if (edge.source === edge.target) continue
      outNeighbors.get(edge.source)!.push(edge.target)
      inNeighbors.get(edge.target)!.push(edge.source)
    }

    const orderColumn = (column: string[], reference: string[], neighbors: Map<string, string[]>) => {
      const refIndex = new Map(reference.map((id, index) => [id, index]))
      const currentIndex = new Map(column.map((id, index) => [id, index]))
      const score = new Map<string, number>()
      for (const id of column) {
        const linked = (neighbors.get(id) ?? []).map(neighbor => refIndex.get(neighbor)).filter((v): v is number => v !== undefined)
        score.set(id, linked.length ? linked.reduce((sum, v) => sum + v, 0) / linked.length : currentIndex.get(id)!)
      }
      column.sort((left, right) => {
        const diff = score.get(left)! - score.get(right)!
        return Math.abs(diff) > 1e-6 ? diff : left.localeCompare(right)
      })
    }

    for (let pass = 0; pass < 3; pass++) {
      for (let col = 1; col < sortedColumns.length; col++) orderColumn(sortedColumns[col]!, sortedColumns[col - 1]!, inNeighbors)
      for (let col = sortedColumns.length - 2; col >= 0; col--) orderColumn(sortedColumns[col]!, sortedColumns[col + 1]!, outNeighbors)
    }

    sortedColumns.forEach((ids, column) => {
      maxConnectedRows = Math.max(maxConnectedRows, ids.length)
      ids.forEach((id, row) => positions.set(id, { x: 120 + column * 260, y: 100 + row * 105 }))
    })
  }

  if (isolatedIds.length) {
    const gridColumns = connectedNodes.length ? Math.max(4, maxColumnIndex + 1) : Math.max(1, Math.min(5, Math.ceil(Math.sqrt(isolatedIds.length))))
    const startY = connectedNodes.length ? 100 + maxConnectedRows * 105 + 48 : 100
    isolatedIds.forEach((id, index) => {
      const col = index % gridColumns
      const row = Math.floor(index / gridColumns)
      positions.set(id, { x: 120 + col * 260, y: startY + row * 105 })
    })
  }

  return positions
}

export function dependencyFocusIds(
  selected: string, edges: DependencyGraphEdge[], direction: DependencyDirection, depth: DependencyDepth,
): Set<string> {
  const included = new Set([selected])
  const walk = (edgeKey: 'source' | 'target', nodeKey: 'source' | 'target') => {
    let frontier = [selected]
    while (frontier.length) {
      const next: string[] = []
      for (const id of frontier) for (const edge of edges.filter(item => item[edgeKey] === id)) {
        if (included.has(edge[nodeKey])) continue
        included.add(edge[nodeKey])
        next.push(edge[nodeKey])
      }
      if (depth === 'one' || !next.length) break
      frontier = next
    }
  }
  if (direction !== 'in') walk('source', 'target')
  if (direction !== 'out') walk('target', 'source')
  return included
}

export function dependencyVisibleGraph(
  snapshot: DependencyGraphSnapshot | undefined, query: DependencyQuery, selected: string,
): DependencyView {
  if (!snapshot) return { nodes: [], edges: [], positions: new Map(), related: new Set() }
  const search = query.search.trim().toLowerCase()
  const nodes = snapshot.nodes.filter(node => (!query.type || node.type === query.type)
    && (!query.host || node.host === query.host)
    && (!search || [node.componentId, node.name, node.version, `${node.componentId} @ ${node.version}`]
      .some(value => String(value).toLowerCase().includes(search))))
  const ids = new Set(nodes.map(node => node.id))
  const edges = snapshot.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target))
  const related = selected && ids.has(selected)
    ? dependencyFocusIds(selected, edges, query.direction, query.depth)
    : new Set<string>()
  return { nodes, edges, positions: dependencyOverviewLayout(nodes, edges), related }
}

export function dependencyList(nodes: DependencyGraphNode[]): DependencyGraphNode[] {
  return [...nodes].sort((left, right) => left.componentId.localeCompare(right.componentId) || left.version.localeCompare(right.version))
}

export interface DependencyEdgeRow {
  key: string
  sourceId: string
  targetId: string
  source: string
  target: string
  range: string
  host: string
  sourceKind: string
  satisfaction: string
  satisfied?: boolean
}

export function dependencyEdgeRows(view: Pick<DependencyView, 'nodes' | 'edges'>): DependencyEdgeRow[] {
  const byId = new Map(view.nodes.map(node => [node.id, node]))
  return [...view.edges].map(edge => {
    const source = byId.get(edge.source), target = byId.get(edge.target)
    return {
      key: edge.id,
      sourceId: edge.source,
      targetId: edge.target,
      source: `${source?.componentId ?? edge.source} ${source?.version ?? '未知'}`,
      target: `${target?.componentId ?? edge.componentId} ${target?.version ?? '未知'}`,
      range: edge.range,
      host: dependencyHostLabel(edge.host),
      sourceKind: dependencySourceKindLabel(edge.sourceKind),
      satisfaction: dependencySatisfactionLabel(edge.satisfied),
      ...(edge.satisfied === undefined ? {} : { satisfied: edge.satisfied }),
    }
  }).sort((left, right) => left.source.localeCompare(right.source) || left.target.localeCompare(right.target) || left.range.localeCompare(right.range))
}

export function dependencyDetails(view: Pick<DependencyGraphSnapshot, 'nodes' | 'edges'>, selected: string): DependencySelection | undefined {
  const node = selected ? view.nodes.find(item => item.id === selected) : undefined
  if (!node) return undefined
  const relation = (edge: DependencyGraphEdge, id: string): DependencyRelation => {
    const other = view.nodes.find(item => item.id === id)
    return {
      id, componentId: other?.componentId ?? edge.componentId, version: other?.version ?? '未知',
      range: edge.range, status: other?.status ?? '未知', installed: other?.installed ?? false,
      metadata: other ? dependencyMetadataLabel(other.dependencyMetadata) : dependencyMetadataLabel('missing'),
      satisfaction: dependencySatisfactionLabel(edge.satisfied),
      ...(edge.satisfied === undefined ? {} : { satisfied: edge.satisfied }),
    }
  }
  return {
    node,
    direct: view.edges.filter(edge => edge.source === node.id).map(edge => relation(edge, edge.target)),
    reverse: view.edges.filter(edge => edge.target === node.id).map(edge => relation(edge, edge.source)),
  }
}
