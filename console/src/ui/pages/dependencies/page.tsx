// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Empty, Input, Select, Space, Table, Tabs, Tooltip, Typography } from 'antd'
import type { TableColumnsType } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import type { DependencyGraphEdge, DependencyGraphNode, DependencyGraphSnapshot } from '../../../../../operations/applications/src/dependency-graph.js'
import { createDependenciesApi, type DependencyClient, type DependencySources } from '../../data/dependencies.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { SearchIcon } from '../../shell/search-icon.js'
import {
  dependencyDetails, dependencyEdgePath, dependencyEdgeRows, dependencyHostLabel, dependencyList, dependencyMetadataLabel,
  dependencySatisfactionLabel, dependencySourceKindLabel, dependencyTypeLabel, dependencyVisibleGraph, emptyDependencyQuery,
  type DependencyEdgeRow, type DependencyPoint, type DependencyQuery, type DependencyRelation, type DependencySelection,
} from './model.js'

type LoadState = 'loading' | 'ready' | 'failed'
type Drag = { x: number; y: number; offsetX: number; offsetY: number }
type EdgeStatusFilter = '' | 'failed'

export interface DependenciesPageSession {
  request<T>(path: string, init?: RequestInit): Promise<T>
}

const nodeWidth = 196, nodeHeight = 60, nodeRadius = 10, half = nodeWidth / 2
const minScale = 0.35, maxScale = 2.2
const clampScale = (value: number) => Math.max(minScale, Math.min(maxScale, value))
const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
const compactLabel = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 2)}…` : value

const typeOptions = [
  { value: '', label: '全部类型' }, { value: 'platform', label: '平台' }, { value: 'feature', label: '功能' },
  { value: 'managed', label: '托管' }, { value: 'compat-host', label: '兼容宿主' },
  { value: 'infrastructure', label: '基础设施' }, { value: 'skill', label: '技能' }, { value: 'reference', label: '引用' },
]
const hostOptions = [
  { value: '', label: '全部宿主' }, { value: 'core', label: '客户端' }, { value: 'service', label: '服务端' }, { value: 'resource', label: '资源' },
]
const directionOptions = [
  { value: 'both', label: '上下游' }, { value: 'out', label: '我依赖谁' }, { value: 'in', label: '谁依赖我' },
]
const depthOptions = [{ value: 'one', label: '一层' }, { value: 'all', label: '全部链路' }]
const edgeStatusOptions = [{ value: '', label: '全部状态' }, { value: 'failed', label: '仅未满足' }]
const sourceOptions = (clients: DependencyClient[]) => [
  { value: 'catalog', label: '发布目录（最新版本全景）' },
  { value: 'server', label: '服务端当前安装组合' },
  ...clients.map(client => ({ value: `client:${client.id}`, label: `客户端 · ${client.name}` })),
]

const satisfactionTone = (satisfied: boolean | undefined) =>
  satisfied === false ? 'is-critical' : satisfied === true ? 'is-healthy' : ''

const nodeStatusBadge = (selection: DependencySelection) => {
  const hasConflict = [...selection.direct, ...selection.reverse].some(item => item.satisfied === false)
  if (hasConflict) return { tone: 'is-critical', label: '依赖未满足' }
  if (selection.node.installed) return { tone: 'is-healthy', label: selection.node.status === 'healthy' ? '已安装 · 健康' : selection.node.status }
  if (selection.node.type === 'reference') return { tone: 'is-warning', label: selection.node.status }
  return { tone: 'is-info', label: selection.node.status }
}

export function DependenciesPage({ session }: { session: DependenciesPageSession }) {
  const api = useMemo(() => createDependenciesApi(session), [session])
  const [lease] = useState(() => createPageLease())
  const sequence = useRef(0)
  const sources = useRef<DependencySources | undefined>(undefined)
  const positions = useRef<Map<string, DependencyPoint>>(new Map())
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | undefined>(undefined)
  const [clients, setClients] = useState<DependencyClient[]>([])
  const [source, setSource] = useState('catalog')
  const [snapshot, setSnapshot] = useState<DependencyGraphSnapshot>()
  const [snapshotState, setSnapshotState] = useState<LoadState>('loading')
  const [error, setError] = useState('')
  const [query, setQuery] = useState<DependencyQuery>(emptyDependencyQuery)
  const [edgeStatus, setEdgeStatus] = useState<EdgeStatusFilter>('')
  const [selected, setSelected] = useState('')
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [tab, setTab] = useState('graph')

  useEffect(() => () => lease.dispose(), [lease])

  const load = useCallback(async (reload: boolean, requested: string) => {
    const current = ++sequence.current
    setSnapshotState('loading')
    setError('')
    let reading = sources.current
    if (reload || !reading) {
      try {
        reading = await api.sources(lease.signal())
      } catch (failure) {
        if (!lease.active() || current !== sequence.current) return
        sources.current = undefined
        setClients([])
        setSnapshot(undefined)
        setSnapshotState('failed')
        setError(errorMessage(failure))
        return
      }
      if (!lease.active() || current !== sequence.current) return
      sources.current = reading
      setClients(reading.clients)
    }
    let target = requested
    if (target.startsWith('client:') && !reading.clients.some(client => `client:${client.id}` === target)) {
      target = 'catalog'
      setSource('catalog')
    }
    try {
      const next = target === 'catalog' ? reading.catalogGraph
        : target === 'server' ? await api.snapshot('server', undefined, lease.signal())
        : await api.snapshot('client', target.slice('client:'.length), lease.signal())
      if (!lease.active() || current !== sequence.current) return
      setSnapshot(next)
      setSnapshotState('ready')
    } catch (failure) {
      if (!lease.active() || current !== sequence.current) return
      setSnapshot(undefined)
      setSnapshotState('failed')
      setError(errorMessage(failure))
    }
  }, [api, lease])

  useEffect(() => { void load(false, 'catalog') }, [load])

  const graph = useMemo(() => dependencyVisibleGraph(snapshot, query, selected), [snapshot, query, selected])
  const list = useMemo(() => dependencyList(graph.nodes), [graph.nodes])
  const edges = useMemo(() => dependencyEdgeRows(graph), [graph])
  const displayedEdges = useMemo(
    () => edgeStatus === 'failed' ? edges.filter(row => row.satisfied === false) : edges,
    [edges, edgeStatus],
  )
  const failedEdgeRows = useMemo(() => edges.filter(row => row.satisfied === false), [edges])
  const filtered = Boolean(query.type || query.host || query.search.trim())
  const details = useMemo(() => dependencyDetails(graph, selected), [graph, selected])
  useEffect(() => {
    if (selected && !graph.nodes.some(node => node.id === selected)) setSelected('')
  }, [graph.nodes, selected])

  const fitPoints = useCallback((points: DependencyPoint[], maxFitScale = 1, bottomReserve = 56) => {
    const width = canvas.current?.clientWidth || 840
    const height = canvas.current?.clientHeight || 600
    if (!points.length) {
      setScale(1)
      setOffset({ x: 0, y: 0 })
      return
    }
    const minX = Math.min(...points.map(point => point.x)) - half - 18
    const maxX = Math.max(...points.map(point => point.x)) + half + 18
    const minY = Math.min(...points.map(point => point.y)) - nodeHeight / 2 - 18
    const maxY = Math.max(...points.map(point => point.y)) + nodeHeight / 2 + 18
    const availableHeight = Math.max(220, height - bottomReserve)
    const next = Math.min(maxFitScale, (width - 36) / (maxX - minX), (availableHeight - 28) / (maxY - minY))
    setScale(next)
    setOffset({
      x: (width - (minX + maxX) * next) / 2,
      y: (availableHeight - (minY + maxY) * next) / 2,
    })
  }, [])

  const fit = useCallback(() => {
    fitPoints([...positions.current.values()], 1, 56)
  }, [fitPoints])

  const focusNodeIds = useCallback((ids: Iterable<string>) => {
    const points = [...ids].map(id => graph.positions.get(id)).filter((point): point is DependencyPoint => Boolean(point))
    if (!points.length) return
    fitPoints(points, 1.15, 56)
  }, [fitPoints, graph.positions])

  useEffect(() => { positions.current = graph.positions }, [graph.positions])
  const pendingFit = useRef(false)
  const [focusTarget, setFocusTarget] = useState('')
  useEffect(() => {
    if (!snapshot) return
    if ((canvas.current?.clientWidth ?? 0) > 0) fit()
    else pendingFit.current = true
  }, [snapshot, fit])
  useEffect(() => {
    if (tab !== 'graph') return
    if (focusTarget) {
      const target = focusTarget
      setFocusTarget('')
      pendingFit.current = false
      const related = graph.related.size && graph.related.has(target) ? graph.related : [target]
      focusNodeIds(related)
      return
    }
    if (!pendingFit.current) return
    pendingFit.current = false
    fit()
  }, [tab, fit, focusNodeIds, focusTarget, graph.related])

  useEffect(() => {
    const element = canvas.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      setScale(current => clampScale(current + (event.deltaY < 0 ? 0.1 : -0.1)))
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  const selectNode = (id: string) => setSelected(current => current === id ? '' : id)
  const jumpToNode = (id: string) => {
    setSelected(id)
    if (tab !== 'graph') {
      setFocusTarget(id)
      setTab('graph')
    } else if (graph.positions.has(id)) {
      focusNodeIds([id])
    }
  }
  const changeQuery = (patch: Partial<DependencyQuery>) => setQuery(current => ({ ...current, ...patch }))
  const changeSource = (value: string) => {
    setSource(value)
    setSelected('')
    void load(false, value)
  }
  const clear = () => {
    setQuery(emptyDependencyQuery)
    setEdgeStatus('')
    setSelected('')
  }
  const refresh = () => {
    setSelected('')
    void load(true, source)
  }
  const startPan = (event: ReactPointerEvent<SVGSVGElement>) => {
    if ((event.target as Element).closest?.('[data-dependency-node]')) return
    drag.current = { x: event.clientX, y: event.clientY, offsetX: offset.x, offsetY: offset.y }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const pan = (event: ReactPointerEvent<SVGSVGElement>) => {
    const current = drag.current
    if (!current) return
    setOffset({ x: current.offsetX + event.clientX - current.x, y: current.offsetY + event.clientY - current.y })
  }
  const endPan = () => { drag.current = undefined }

  const note = snapshot
    ? `${snapshot.scopeNote} · 观测时间 ${formatTime(snapshot.observedAt)}`
    : snapshotState === 'failed' ? `依赖数据读取失败：${error}` : '正在读取依赖来源…'
  const failedEdges = failedEdgeRows.length
  const emptyDescription = snapshot
    ? snapshot.nodes.length ? '没有符合筛选条件的组件' : '当前来源没有可显示的组件'
    : snapshotState === 'failed' ? `依赖数据读取失败：${error}` : '正在读取依赖来源…'

  const relationList = (relations: DependencyRelation[], empty: string) => relations.length
    ? <div className="control-dependency-relation-list">
      {relations.map((relation, index) => <button key={`${index}:${relation.id}`} type="button"
        data-dependency-select={relation.id} className={`control-dependency-relation${relation.satisfied === false ? ' is-failed' : ''}`}
        onClick={() => jumpToNode(relation.id)}>
        <span className="control-dependency-relation-head">
          <span className="control-dependency-relation-title">{relation.componentId}</span>
          <span className={`control-dependency-relation-status${relation.satisfied === false ? ' is-failed' : ''}`}>{relation.satisfaction}</span>
        </span>
        <span className="control-dependency-relation-meta">{`${relation.version} · ${relation.range}`}</span>
      </button>)}
    </div>
    : <div className="control-dependency-relation-empty">{empty}</div>

  const detailsBody = (value: DependencySelection) => {
    const badge = nodeStatusBadge(value)
    return (
      <div className="control-dependency-detail-body">
        <div className="control-dependency-detail-head">
          <div className="control-dependency-detail-title-row">
            <h2>{value.node.name}</h2>
            <Button size="small" type="link" className="control-dependency-focus-link"
              onClick={() => focusNodeIds(graph.related.size ? graph.related : [value.node.id])}>
              聚焦
            </Button>
          </div>
          <div className="control-dependency-code control-mono">{value.node.version}</div>
          <div>
            <span className={`control-status-badge ${badge.tone}`}>{badge.label}</span>
          </div>
        </div>
        <div className="control-dependency-facts">
          <div className="control-dependency-fact">
            <span>宿主</span>
            <strong>{dependencyHostLabel(value.node.host)}</strong>
          </div>
          <div className="control-dependency-fact">
            <span>类型</span>
            <strong>{dependencyTypeLabel(value.node.type)}</strong>
          </div>
          <div className="control-dependency-fact">
            <span>上游 · 谁依赖我</span>
            <strong>{value.reverse.length}</strong>
          </div>
          <div className="control-dependency-fact">
            <span>下游 · 我依赖谁</span>
            <strong>{value.direct.length}</strong>
          </div>
        </div>
        <div className="control-dependency-detail-meta">
          <span>{value.node.installed ? '已安装实例' : '目录声明或未采集引用'}</span>
          <span>·</span>
          <span>{dependencyMetadataLabel(value.node.dependencyMetadata)}</span>
        </div>
        <section className="control-dependency-relations">
          <div className="control-dependency-relations-head">
            <h3>我依赖谁</h3>
            <span>{value.direct.length}</span>
          </div>
          {relationList(value.direct, filtered ? '当前筛选内没有依赖声明' : '没有已知依赖')}
        </section>
        <section className="control-dependency-relations">
          <div className="control-dependency-relations-head">
            <h3>谁依赖我</h3>
            <span>{value.reverse.length}</span>
          </div>
          {relationList(value.reverse, filtered ? '当前筛选内没有反向依赖' : '当前来源中没有反向依赖')}
        </section>
      </div>
    )
  }

  const idleDetailsBody = () => (
    <div className="control-dependency-detail-body">
      <div className="control-dependency-idle-head">
        <h2>选择组件</h2>
        <Typography.Text type="secondary">点击图中节点或下方索引查看上下游依赖与声明状态。</Typography.Text>
      </div>
      {failedEdgeRows.length ? <section className="control-dependency-relations">
        <div className="control-dependency-relations-head">
          <h3>未满足依赖</h3>
          <span className="is-failed">{failedEdgeRows.length}</span>
        </div>
        <div className="control-dependency-relation-list">
          {failedEdgeRows.slice(0, 6).map(row => (
            <button key={row.key} type="button" className="control-dependency-relation is-failed"
              onClick={() => jumpToNode(row.sourceId)}>
              <span className="control-dependency-relation-head">
                <span className="control-dependency-relation-title">{row.source.split(' ')[0]}</span>
                <span className="control-dependency-relation-status is-failed">{row.satisfaction}</span>
              </span>
              <span className="control-dependency-relation-meta">{`→ ${row.target.split(' ')[0]} (${row.range})`}</span>
            </button>
          ))}
        </div>
      </section> : null}
      {list.length ? <section className="control-dependency-relations">
        <div className="control-dependency-relations-head">
          <h3>组件索引</h3>
          <span>{list.length}</span>
        </div>
        <div className="control-dependency-index">
          {list.map(node => (
            <button key={node.id} type="button" className="control-dependency-index-button"
              onClick={() => jumpToNode(node.id)}>
              <span className="control-dependency-index-name">{node.componentId}</span>
              <span className="control-dependency-index-meta control-mono">{compactLabel(node.version, 14)}</span>
            </button>
          ))}
        </div>
      </section> : null}
    </div>
  )

  const nodeClasses = (node: DependencyGraphNode) => {
    const classes = ['control-dependency-node', node.installed ? 'installed' : node.type === 'reference' ? 'reference' : 'published']
    if (node.id === selected) classes.push('selected')
    else if (graph.related.size) classes.push(graph.related.has(node.id) ? 'related' : 'dimmed')
    return classes.join(' ')
  }

  const edgeState = (edge: DependencyGraphEdge) => {
    const failed = edge.satisfied === false
    const related = graph.related.size > 0 && graph.related.has(edge.source) && graph.related.has(edge.target)
    const dimmed = graph.related.size > 0 && !related && !failed
    return { failed, related, dimmed }
  }

  const orderedEdges = useMemo(() => {
    const priority = (edge: DependencyGraphEdge) => {
      if (edge.satisfied === false) return 3
      if (graph.related.size && graph.related.has(edge.source) && graph.related.has(edge.target)) return 2
      if (graph.related.size) return 0
      return 1
    }
    return [...graph.edges].sort((left, right) => priority(left) - priority(right))
  }, [graph.edges, graph.related])

  const graphBody = graph.nodes.length ? <svg className="control-dependency-svg" role="group" aria-label="组件依赖关系图；完整关系见依赖清单"
    aria-describedby="control-dependency-note" onPointerDown={startPan} onPointerMove={pan} onPointerUp={endPan} onPointerCancel={endPan}>
    <defs>
      <marker id="control-dependency-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path className="control-dependency-arrow" d="M 0 0 L 10 5 L 0 10 z" />
      </marker>
      <marker id="control-dependency-arrow-related" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path className="control-dependency-arrow is-related" d="M 0 0 L 10 5 L 0 10 z" />
      </marker>
      <marker id="control-dependency-arrow-failed" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">
        <path className="control-dependency-arrow is-failed" d="M 0 0 L 10 5 L 0 10 z" />
      </marker>
    </defs>
    <g className="control-dependency-viewport" transform={`translate(${offset.x} ${offset.y}) scale(${scale})`}>
      {orderedEdges.map(edge => {
        const from = graph.positions.get(edge.source), to = graph.positions.get(edge.target)
        if (!from || !to) return null
        const state = edgeState(edge)
        const classes = ['control-dependency-edge']
        if (state.failed) classes.push('failed')
        if (state.related) classes.push('related')
        if (state.dimmed) classes.push('dimmed')
        const marker = state.failed ? 'url(#control-dependency-arrow-failed)'
          : state.related ? 'url(#control-dependency-arrow-related)'
          : 'url(#control-dependency-arrow)'
        return <path key={edge.id} className={classes.join(' ')} aria-hidden="true"
          d={dependencyEdgePath(from, to, half, nodeHeight)}
          markerEnd={marker}>
          <title>{`${edge.range} · ${dependencySourceKindLabel(edge.sourceKind)} · ${dependencySatisfactionLabel(edge.satisfied)}`}</title>
        </path>
      })}
      {graph.nodes.map(node => {
        const point = graph.positions.get(node.id)
        if (!point) return null
        const label = compactLabel(node.componentId, 24)
        const version = compactLabel(node.version, 18)
        return <g key={node.id} className={nodeClasses(node)} tabIndex={0} role="button" aria-pressed={node.id === selected}
          aria-label={`${node.componentId} ${node.version} ${node.status}${node.installed ? '，已安装' : ''}${node.id !== selected && graph.related.has(node.id) ? '，与所选直接相关' : ''}`} data-dependency-node={node.id}
          transform={`translate(${point.x - half} ${point.y - nodeHeight / 2})`}
          onClick={() => selectNode(node.id)}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            selectNode(node.id)
          }}>
          <rect width={nodeWidth} height={nodeHeight} rx={nodeRadius} />
          <text x={13} y={24} fontSize={12} fontWeight={700}>{label}</text>
          <text className="sub" x={13} y={43}>{`${version} · ${dependencyHostLabel(node.host)}`}</text>
          <title>{`${node.componentId} @ ${node.version} · ${node.status}`}</title>
        </g>
      })}
    </g>
  </svg> : <div className="control-dependency-empty">
    {emptyDescription}
  </div>

  const edgeColumns: TableColumnsType<DependencyEdgeRow> = [
    {
      title: '依赖方', dataIndex: 'source', key: 'source',
      render: (_value, row) => (
        <button type="button" className="control-dependency-table-link control-mono" onClick={() => jumpToNode(row.sourceId)}>
          {row.source}
        </button>
      ),
    },
    {
      title: '目标组件', dataIndex: 'target', key: 'target',
      render: (_value, row) => (
        <button type="button" className="control-dependency-table-link control-mono" onClick={() => jumpToNode(row.targetId)}>
          {row.target}
        </button>
      ),
    },
    {
      title: '版本范围', dataIndex: 'range', key: 'range',
      render: (value: string) => <span className="control-mono">{value}</span>,
    },
    { title: '目标宿主', dataIndex: 'host', key: 'host' },
    { title: '声明来源', dataIndex: 'sourceKind', key: 'sourceKind' },
    {
      title: '满足状态', dataIndex: 'satisfaction', key: 'satisfaction',
      render: (_value, row) => (
        <span className={`control-status-badge ${satisfactionTone(row.satisfied)}`}>{row.satisfaction}</span>
      ),
    },
  ]

  const filterToolbar = (
    <div className="control-panel control-dependency-toolbar">
      <div className="control-filter-bar">
        <Select aria-label="数据来源" data-dependency-source value={source} style={{ width: 228 }}
          onChange={changeSource} options={sourceOptions(clients)} />
        <Input prefix={<SearchIcon />} allowClear aria-label="搜索组件" placeholder="搜索组件或版本" value={query.search}
          className="control-filter-search" onChange={event => changeQuery({ search: event.target.value })} />
        <Select aria-label="类型" value={query.type} style={{ width: 112 }} options={typeOptions}
          onChange={type => changeQuery({ type })} />
        <Select aria-label="宿主" value={query.host} style={{ width: 112 }} options={hostOptions}
          onChange={host => changeQuery({ host })} />
        <Select aria-label="方向" value={query.direction} style={{ width: 112 }} options={directionOptions}
          onChange={direction => changeQuery({ direction: direction as DependencyQuery['direction'] })} />
        <Select aria-label="范围" value={query.depth} style={{ width: 106 }} options={depthOptions}
          onChange={depth => changeQuery({ depth: depth as DependencyQuery['depth'] })} />
        <Button onClick={clear}>恢复全景</Button>
      </div>
    </div>
  )

  return (
    <Space direction="vertical" size={14} className="control-page-stack">
      {error ? <Alert type="error" showIcon message={`依赖数据读取失败：${error}`} /> : null}
      <Tabs
        className="control-dependency-tabs"
        activeKey={tab}
        onChange={setTab}
        tabBarExtraContent={
          <div className="control-dependency-tab-extra">
            {snapshot ? <span className="control-dependency-summary">
              {`显示 ${graph.nodes.length} / 共 ${snapshot.nodes.length} 个组件 · ${graph.edges.length} 条依赖`}
            </span> : null}
            {failedEdges ? <span className="control-status-badge is-critical" data-dependency-failed>
              {`当前视图 ${failedEdges} 条依赖声明未满足`}
            </span> : null}
            {snapshot?.catalogRevision ? <Tooltip title={`发布目录 ${snapshot.catalogRevision}`}>
              <span className="control-dependency-revision control-mono">{`目录 ${snapshot.catalogRevision.slice(0, 8)}`}</span>
            </Tooltip> : null}
            <Button onClick={refresh} loading={snapshotState === 'loading'}>刷新</Button>
          </div>
        }
        renderTabBar={(props, DefaultTabBar) => (
          <>
            <DefaultTabBar {...props} />
            {filterToolbar}
          </>
        )}
        items={[
          {
            key: 'graph',
            label: '拓扑',
            forceRender: true,
            children: (
              <section className="control-panel control-dependency-panel">
                <div className="control-dependency-workspace">
                  <div className="control-dependency-canvas" ref={canvas}>
                    {graphBody}
                    <div className="control-dependency-legend">
                      <span className="control-dependency-legend-item">
                        <i className="control-dependency-swatch is-primary" aria-hidden="true" />
                        紫框节点为已安装或与所选相关
                      </span>
                      <span className="control-dependency-legend-item">
                        <i className="control-dependency-swatch is-dashed" aria-hidden="true" />
                        虚线为缺失引用
                      </span>
                      <span className="control-dependency-legend-item">
                        <i className="control-dependency-swatch is-failed" aria-hidden="true" />
                        点线依赖为声明未满足
                      </span>
                      <span className="control-dependency-legend-item">A → B 表示依赖</span>
                    </div>
                    <div className="control-dependency-zoom" role="group" aria-label="画布缩放">
                      <Button size="small" type="text" aria-label="缩小" onClick={() => setScale(current => clampScale(current - 0.15))}>−</Button>
                      <Button size="small" type="text" onClick={fit}>适应画布</Button>
                      <Button size="small" type="text" aria-label="放大" onClick={() => setScale(current => clampScale(current + 0.15))}>＋</Button>
                      {selected ? <Button size="small" type="text" onClick={() => focusNodeIds(graph.related.size ? graph.related : [selected])}>聚焦</Button> : null}
                    </div>
                  </div>
                  <aside className="control-dependency-details" data-dependency-details aria-label="组件依赖详情">
                    {details ? detailsBody(details) : idleDetailsBody()}
                  </aside>
                </div>
                <div className="control-data-lineage">
                  <span role="status" aria-live="polite" data-dependency-note id="control-dependency-note" className="control-dependency-note">
                    {note}
                  </span>
                </div>
              </section>
            ),
          },
          {
            key: 'list',
            label: '依赖清单',
            forceRender: true,
            children: (
              <Space direction="vertical" size={14} className="control-page-stack">
                <section className="control-panel" role="region" aria-labelledby="control-dependency-edges-title" data-dependency-edge-table>
                  <header className="control-panel-head">
                    <div className="control-panel-title">
                      <h2 id="control-dependency-edges-title">依赖关系</h2>
                      {snapshotState === 'ready' && snapshot ? <Typography.Text type="secondary">{`${displayedEdges.length} 条依赖 · ${graph.nodes.length} 个组件`}</Typography.Text> : null}
                    </div>
                    <div className="control-panel-tools">
                      <Select aria-label="依赖状态筛选" value={edgeStatus} style={{ width: 120 }} options={edgeStatusOptions}
                        onChange={value => setEdgeStatus(value as EdgeStatusFilter)} />
                    </div>
                  </header>
                  <div className="control-dependency-table-wrap">
                    {snapshotState === 'loading' ? <Typography.Text type="secondary">正在读取依赖…</Typography.Text>
                      : snapshotState === 'failed' ? <Empty description={emptyDescription} />
                      : displayedEdges.length ? <Table<DependencyEdgeRow> rowKey="key" size="small" dataSource={displayedEdges}
                      pagination={{ pageSize: 50, showSizeChanger: false, hideOnSinglePage: true }}
                      scroll={{ x: 'max-content' }} columns={edgeColumns} />
                      : <div className="control-dependency-table-empty">
                        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
                          description={edgeStatus === 'failed' ? '当前筛选没有未满足的依赖声明' : filtered ? '当前筛选没有依赖关系' : '当前来源没有依赖关系'} />
                      </div>}
                  </div>
                </section>
                <section className="control-panel">
                  <header className="control-panel-head">
                    <div className="control-panel-title">
                      <h2>组件清单</h2>
                      <Typography.Text type="secondary">{`${list.length} 个组件`}</Typography.Text>
                    </div>
                  </header>
                  <div className="control-dependency-list-body">
                    {list.length ? <div className="control-dependency-component-grid">
                      {list.map((node: DependencyGraphNode) => (
                        <button key={node.id} type="button" data-dependency-list={node.id} aria-pressed={node.id === selected}
                          className={`control-dependency-list-item${node.id === selected ? ' is-selected' : ''}`}
                          onClick={() => jumpToNode(node.id)}>
                          <span className="control-dependency-list-head">
                            <span className="control-dependency-list-name">{node.componentId}</span>
                            <span className="control-dependency-list-version control-mono">{compactLabel(node.version, 18)}</span>
                          </span>
                          <span className="control-dependency-list-meta">
                            {`${dependencyHostLabel(node.host)} · ${dependencyTypeLabel(node.type)} · ${node.status} · ${dependencyMetadataLabel(node.dependencyMetadata)}`}
                          </span>
                        </button>
                      ))}
                    </div> : <Empty description={emptyDescription} />}
                  </div>
                </section>
              </Space>
            ),
          },
        ]}
      />
    </Space>
  )
}
