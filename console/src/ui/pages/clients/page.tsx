// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, App as AntdApp, Button, Card, Checkbox, Drawer, Empty, Input, Pagination, Radio, Select, Space, Spin, Statistic, Table, Tabs, Tag, Tooltip, Typography } from 'antd'
import type { TableColumnsType } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import { isControlPushEligibleNode, type AttachedEndpointSummary, type NodeState } from '../../../../../operations/devices/contracts/device.js'
import { createClientDataApi, type ClientGroup } from '../../data/clients.js'
import { attachedEndpointCount, clientContext, clientPage, clientSelectionSummary, eligiblePushNodes, filterClients, selectableClientIds, type ClientQuery, type ClientRow, type ClientSortKey } from './model.js'
import { ClientPushModal, ClientUpdateRecordsModal, type ClientPushRequest, type ClientPushSelection } from './push.js'
import { ClientOperationsPanel } from './operations.js'
import { ClientEvidencePanel } from './evidence.js'
import { ClientTracePanel } from '../diagnostics/evidence.js'
import { ClientDiagnosis, isAbnormalComponent } from './diagnosis.js'
import { encodeDiagnosisScope, parseDiagnosisScope, traceRangeOptions, traceWindowFor, traceWindowLabel, type DiagnosisScope, type TraceRangeKey } from '../diagnostics/diagnosis-scope.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { controlTabs, type ControlTab, type NavigationController } from '../../shell/navigation.js'
import { SearchIcon } from '../../shell/search-icon.js'
import type { ClientPageSession } from '../../shell/session.js'

const healthLabels: Record<string, string> = { healthy: '健康', pending: '待确认', critical: '故障', offline: '离线' }
const healthOptions = [
  { value: '', label: '全部状态' }, { value: 'healthy', label: '健康' }, { value: 'pending', label: '待确认' },
  { value: 'critical', label: '故障' }, { value: 'offline', label: '离线' },
]
const tabLabels: Record<ControlTab, string> = {
  overview: '概览', diagnosis: '定位问题', components: '组件', release: '推送与生效', evidence: '问题证据', traces: 'Trace', operations: '操作与审计',
}

const emptyQuery = (): ClientQuery => ({
  q: '', health: '', platform: '', version: '', page: 1, pageSize: 20, sortKey: 'hostname', sortDirection: 'asc',
})

const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

const healthBadge = (health: string) => {
  const tone = health === 'healthy' ? 'is-healthy' : health === 'critical' ? 'is-critical' : health === 'pending' ? 'is-warning' : ''
  return <Tag bordered={false} className={`control-status-badge ${tone}`}>{healthLabels[health] ?? health}</Tag>
}

export function ClientPage({ session, navigation }: { session: ClientPageSession; navigation: NavigationController }) {
  const api = useMemo(() => createClientDataApi(session), [session])
  const { message, modal } = AntdApp.useApp()
  const [lease] = useState(() => createPageLease())
  const pageRoot = useRef<HTMLDivElement>(null)
  const [nodes, setNodes] = useState<NodeState[]>([])
  const [groups, setGroups] = useState<ClientGroup[]>([])
  const [nodesState, setNodesState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [groupsState, setGroupsState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [nodesError, setNodesError] = useState('')
  const [nodesReadAt, setNodesReadAt] = useState('')
  const [groupsError, setGroupsError] = useState('')
  const [query, setQuery] = useState<ClientQuery>(emptyQuery)
  const [selected, setSelected] = useState<Set<string>>(() => {
    const initial = navigation.snapshot().workspace
    return new Set(initial && !initial.node && !initial.group && !initial.tab ? initial.nodes : [])
  })
  const [groupPick, setGroupPick] = useState<string>()
  const [pushRequest, setPushRequest] = useState<ClientPushRequest>()
  const readSequence = useRef(0)
  const [recordsOpen, setRecordsOpen] = useState(false)
  const focusTarget = useRef<string | undefined>(undefined)
  const location = useSyncExternalStore(navigation.subscribe, navigation.snapshot, navigation.snapshot)
  const workspace = location.workspace

  useFocusableTableScrollers(pageRoot)
  useEffect(() => () => lease.dispose(), [lease])

  const load = useCallback(async () => {
    const current = ++readSequence.current
    setNodesState('loading'); setGroupsState('loading'); setNodesError(''); setGroupsError('')
    const [nodeRead, groupRead] = await Promise.allSettled([api.nodes(lease.signal()), api.groups(lease.signal())])
    if (!lease.active() || current !== readSequence.current) return
    if (nodeRead.status === 'fulfilled') { setNodes(nodeRead.value); setNodesState('ready'); setNodesReadAt(new Date().toISOString()) }
    else { setNodesState('failed'); setNodesError(errorMessage(nodeRead.reason)) }
    if (groupRead.status === 'fulfilled') { setGroups(groupRead.value); setGroupsState('ready') }
    else { setGroupsState('failed'); setGroupsError(errorMessage(groupRead.reason)) }
  }, [api, lease])
  useEffect(() => { void load() }, [load])

  const pushEligibleNodes = useMemo(() => eligiblePushNodes(nodes), [nodes])
  const pushEligibleIds = useMemo(() => new Set(pushEligibleNodes.map(node => node.id)), [pushEligibleNodes])
  const headlessAttachedTotal = useMemo(() => attachedEndpointCount(nodes), [nodes])
  const filtered = useMemo(() => filterClients(nodes, query), [nodes, query])
  const page = useMemo(() => clientPage(nodes, query), [nodes, query])
  const selection = clientSelectionSummary(selected, filtered, page.items)
  const platformOptions = useMemo(() => [{ value: '', label: '全部平台' }, ...[...new Set(nodes.map(node => node.platform))].sort().map(platform => ({ value: platform, label: platform }))], [nodes])
  const pageIds = selectableClientIds(page.items)
  const allPageSelected = pageIds.length > 0 && pageIds.every(id => selected.has(id))
  const somePageSelected = pageIds.some(id => selected.has(id)) && !allPageSelected
  const context = useMemo(() => workspace ? clientContext(nodes, groups, workspace) : undefined, [groups, nodes, workspace])
  const urlSelectionKey = workspace && !workspace.node && !workspace.group && !workspace.tab ? workspace.nodes.join(',') : ''
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => new Set())
  const expandedRowKeys = useMemo(
    () => page.items.filter(row => (row.node.attachedEndpoints?.length ?? 0) > 0 && !collapsedHosts.has(row.node.id)).map(row => row.node.id),
    [collapsedHosts, page.items],
  )
  useEffect(() => {
    if (nodesState !== 'ready') return
    setSelected(current => {
      const next = new Set([...current].filter(id => pushEligibleIds.has(id)))
      return next.size === current.size ? current : next
    })
  }, [nodesState, pushEligibleIds])
  useEffect(() => {
    if (!urlSelectionKey) return
    setSelected(current => {
      const rawIds = urlSelectionKey.split(',')
      const next = new Set(nodesState === 'ready' ? rawIds.filter(id => pushEligibleIds.has(id)) : rawIds)
      return current.size === next.size && [...next].every(id => current.has(id)) ? current : next
    })
  }, [nodesState, pushEligibleIds, urlSelectionKey])
  useEffect(() => {
    if (workspace?.node || workspace?.group || workspace?.tab) return
    navigation.setSelection(selected.size <= 200 ? [...selected].sort() : [])
  }, [navigation, selected, workspace?.group, workspace?.node, workspace?.tab])

  const updateQuery = (patch: Partial<ClientQuery>) => setQuery(current => ({ ...current, ...patch, page: 1 }))
  const openWorkspace = (target: Parameters<NavigationController['openWorkspace']>[0], selector: string) => {
    focusTarget.current = selector
    navigation.openWorkspace(target)
  }
  const restoreFocus = () => {
    const selector = focusTarget.current
    if (!selector) return
    const element = document.querySelector<HTMLElement>(selector)
    if (element?.isConnected) element.focus()
  }
  const openPush = (selection: ClientPushSelection, label: string) => setPushRequest({ selection, label })
  const closeClientWorkspace = () => {
    const nodes = selected.size <= 200 ? [...selected].sort() : []
    navigation.closeWorkspace()
    navigation.setSelection(nodes)
  }
  const sortBy = (sortKey: ClientSortKey) => setQuery(current => ({
    ...current, sortKey, page: 1, sortDirection: current.sortKey === sortKey && current.sortDirection === 'asc' ? 'desc' : 'asc',
  }))
  const togglePage = () => {
    setSelected(current => {
      const next = new Set(current)
      if (allPageSelected) pageIds.forEach(id => next.delete(id))
      else pageIds.forEach(id => next.add(id))
      return next
    })
  }
  const toggleNode = (nodeId: string) => {
    if (!pushEligibleIds.has(nodeId)) return
    setSelected(current => {
      const next = new Set(current)
      if (next.has(nodeId)) next.delete(nodeId); else next.add(nodeId)
      return next
    })
  }

  const columns: TableColumnsType<ClientRow> = [
    {
      key: 'select', width: 44,
      title: <Checkbox aria-label="选择当前页" disabled={!pageIds.length} checked={allPageSelected} indeterminate={somePageSelected} onChange={togglePage} />,
      render: (_: unknown, row: ClientRow) => row.pushEligible
        ? <Checkbox aria-label={`选择 ${row.node.hostname}`} checked={selected.has(row.node.id)} onChange={() => toggleNode(row.node.id)} />
        : <Tooltip title="由桌面端托管，不参与 Control 推送"><span><Checkbox disabled aria-label={`${row.node.hostname} 由桌面端托管，不可勾选`} /></span></Tooltip>,
    },
    {
      title: <SortHeader label="客户端" column="hostname" query={query} onSort={sortBy} />,
      key: 'hostname', onHeaderCell: () => ({ 'aria-sort': ariaSort('hostname', query) }),
      render: (_: unknown, row: ClientRow) => <Space size={6} wrap>
        <Button type="link" className="control-client-link" aria-label={`打开 ${row.node.hostname} 工作区`}
          data-client-node={row.node.id}
          onClick={() => openWorkspace({ node: row.node.id, tab: 'overview' }, `[data-client-node="${row.node.id}"]`)}>{row.node.hostname}</Button>
        {!row.pushEligible ? <Tag bordered={false} className="control-status-badge is-info">由桌面端托管</Tag> : null}
        {row.node.attachedEndpoints?.length ? <Tag bordered={false} className="control-status-badge is-info">{`无头托管 ${row.node.attachedEndpoints.length}`}</Tag> : null}
      </Space>,
    },
    { title: '当前账号', dataIndex: 'accountUsername', key: 'accountUsername', render: (_: unknown, row: ClientRow) => row.node.accountUsername ?? '—' },
    { title: '健康', key: 'health', render: (_: unknown, row: ClientRow) => healthBadge(row.node.health) },
    { title: '平台', dataIndex: 'platform', key: 'platform', render: (_: unknown, row: ClientRow) => row.node.platform },
    {
      title: <SortHeader label="客户端版本" column="productVersion" query={query} onSort={sortBy} />,
      key: 'productVersion', onHeaderCell: () => ({ 'aria-sort': ariaSort('productVersion', query) }),
      render: (_: unknown, row: ClientRow) => (row.productVersion || '整体版本未确认') + (row.node.productVersion?.status === 'modified' ? ' · 组件有差异' : ''),
    },
    { title: '组件', key: 'components', render: (_: unknown, row: ClientRow) => row.node.components.length },
    {
      title: <SortHeader label="最后心跳" column="lastSeenAt" query={query} onSort={sortBy} />,
      key: 'lastSeenAt', onHeaderCell: () => ({ 'aria-sort': ariaSort('lastSeenAt', query) }),
      render: (_: unknown, row: ClientRow) => formatTime(row.node.lastSeenAt),
    },
  ]

  const revoke = (node: NodeState) => modal.confirm({
    title: '撤销这个设备？', content: '设备凭据将立即失效，历史 Trace 仍保留。',
    okText: '撤销', cancelText: '取消', okButtonProps: { danger: true },
    onOk: async () => {
      try {
        await api.revoke(node.id, lease.signal())
        message.success('设备已撤销')
        navigation.closeWorkspace()
        await load()
      } catch (error) { message.error(errorMessage(error)); throw error }
    },
  })

  const drawerTitle = !workspace ? '客户端工作区'
    : context?.kind === 'unavailable' ? '对象不可访问或已不存在'
      : context?.group ? `群组 · ${context.group.name}`
        : context?.nodes.length === 1 ? context.nodes[0]!.hostname
          : context?.nodes.length ? `${context.nodes.length} 个客户端` : '客户端工作区'
  const workspaceOpen = Boolean(workspace?.node || workspace?.group || workspace?.tab)

  const onlineCount = pushEligibleNodes.filter(node => node.health !== 'offline').length
  const offlineCount = pushEligibleNodes.length - onlineCount
  const criticalCount = pushEligibleNodes.filter(node => node.health === 'critical').length
  const modifiedCount = pushEligibleNodes.filter(node => node.productVersion?.status === 'modified').length
  const onlineRate = pushEligibleNodes.length ? `${((onlineCount / pushEligibleNodes.length) * 100).toFixed(1)}% 在线` : '—'

  const versionBreakdown = useMemo(() => {
    const counts = new Map<string, number>()
    for (const node of pushEligibleNodes) {
      const key = node.productVersion?.version ?? '未确认'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [pushEligibleNodes])

  const platformBreakdown = useMemo(() => {
    const counts = new Map<string, number>()
    for (const node of pushEligibleNodes) counts.set(node.platform, (counts.get(node.platform) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [pushEligibleNodes])

  return (
    <div ref={pageRoot}>
      <Space direction="vertical" size={16} className="control-page-stack">
        {nodesError ? <Alert type="error" showIcon message={`客户端读取失败：${nodesError}`} /> : null}
        {groupsError ? <Alert type="error" showIcon message={`群组读取失败：${groupsError}；群组工作区暂不可用`} /> : null}
        <div className="control-fleet-metrics">
          <Card size="small" className="control-kpi-card">
            <Statistic title="实例总数" value={nodesState === 'ready' ? pushEligibleNodes.length : '—'} />
            <div className="control-kpi-foot">
              <span>{groupsState === 'ready' ? `${groups.length} 个群组` : '群组读取中'}</span>
              {nodesState === 'ready' && headlessAttachedTotal > 0 ? <span>{`· 无头托管 ${headlessAttachedTotal}`}</span> : null}
            </div>
          </Card>
          <Card size="small" className="control-kpi-card">
            <Statistic title="在线实例" value={nodesState === 'ready' ? onlineCount : '—'} suffix={nodesState === 'ready' ? `/ ${pushEligibleNodes.length}` : undefined} />
            <div className="control-kpi-foot">
              <span className="is-success">{nodesState === 'ready' ? onlineRate : '—'}</span>
              {nodesState === 'ready' ? <span>{`· ${offlineCount} 台离线`}</span> : null}
            </div>
          </Card>
          <Card size="small" className="control-kpi-card">
            <Statistic title="异常实例" value={nodesState === 'ready' ? criticalCount : '—'} />
            <div className="control-kpi-foot"><span>{nodesState === 'ready' ? (criticalCount > 0 ? '需优先排查' : '无异常告警') : '—'}</span></div>
          </Card>
          <Card size="small" className="control-kpi-card">
            <Statistic title="组件有差异" value={nodesState === 'ready' ? modifiedCount : '—'} />
            <div className="control-kpi-foot"><span>{nodesState === 'ready' ? `群组 ${groupsState === 'ready' ? groups.length : '—'}` : '—'}</span></div>
          </Card>
        </div>
        {nodesState === 'ready' && pushEligibleNodes.length > 0 ? <div className="control-client-insights">
          <article className="control-panel">
            <header className="control-panel-head">
              <div className="control-panel-title"><h2>客户端版本分布</h2></div>
              <span className="control-status-badge is-info">{`${versionBreakdown.length} 个版本`}</span>
            </header>
            <div className="control-insight-body">
              <div className="control-distribution-head">
                <strong>{`${versionBreakdown[0]![1]} / ${pushEligibleNodes.length}`}</strong>
                <span title={`主要版本 ${versionBreakdown[0]![0]}`}>{`主要版本 ${versionBreakdown[0]![0]}`}</span>
              </div>
              <div className="control-distribution-bar">
                {versionBreakdown.slice(0, 4).map(([label, count], index) => (
                  <i key={label} className={`control-distribution-seg-${index}`} style={{ width: `${(count / pushEligibleNodes.length) * 100}%` }} />
                ))}
              </div>
              <div className="control-distribution-legend">
                {versionBreakdown.slice(0, 4).map(([label, count], index) => (
                  <span key={label}><i className={`control-distribution-seg-${index}`} />{`${label} · ${count}`}</span>
                ))}
              </div>
            </div>
          </article>
          <article className="control-panel">
            <header className="control-panel-head">
              <div className="control-panel-title"><h2>平台分布</h2></div>
              <span className="control-status-badge">{`${platformBreakdown.length} 个平台`}</span>
            </header>
            <div className="control-insight-body">
              <div className="control-drift-list">
                {platformBreakdown.slice(0, 4).map(([platform, count]) => (
                  <div className="control-drift-row" key={platform}>
                    <span className="control-drift-name control-mono">{platform}</span>
                    <div className="control-progress-track">
                      <div className="control-progress-fill" style={{ width: `${(count / pushEligibleNodes.length) * 100}%` }} />
                    </div>
                    <strong className="control-drift-count">{count}</strong>
                  </div>
                ))}
              </div>
            </div>
          </article>
        </div> : null}
        <div className="control-client-toolbar">
          <div className="control-filter-bar">
            <Input prefix={<SearchIcon />} allowClear aria-label="搜索客户端" placeholder="搜索实例、账号或组件" value={query.q}
              onChange={event => updateQuery({ q: event.target.value })} className="control-filter-search" />
            <Select aria-label="健康状态" value={query.health} options={healthOptions} onChange={health => updateQuery({ health })} />
            <Select aria-label="客户端平台" value={query.platform} options={platformOptions} onChange={platform => updateQuery({ platform })} />
            <Input allowClear aria-label="组件版本筛选" placeholder="组件版本" value={query.version}
              onChange={event => updateQuery({ version: event.target.value })} className="control-filter-field" />
            <Button onClick={() => { setQuery(emptyQuery()); setSelected(new Set()) }}>清除筛选</Button>
          </div>
          <div className="control-client-actions">
            <Typography.Text type="secondary" role="status" aria-live="polite" className="control-client-status">{nodesState === 'loading'
              ? nodesReadAt ? `刷新中 · 上次读取 ${formatTime(nodesReadAt)} · ${page.total} 个结果` : '读取中…'
              : nodesState === 'failed'
                ? nodesReadAt ? `上次读取 ${formatTime(nodesReadAt)} · ${page.total} 个结果` : '未取得客户端数据'
                : `${page.total} 个结果`}</Typography.Text>
            <Select aria-label="打开群组工作区" value={groupPick} placeholder="打开群组" loading={groupsState === 'loading'}
              options={groups.map(group => ({ value: group.id, label: `${group.name} · ${group.clientCount} 台` }))} style={{ width: 180 }}
              onChange={groupId => { setGroupPick(undefined); openWorkspace({ group: groupId, tab: 'overview' }, '[aria-label="打开群组工作区"]') }} />
            <Button onClick={() => setRecordsOpen(true)}>推送记录</Button>
            <Button onClick={() => void load()}>刷新</Button>
          </div>
        </div>
        {selected.size ? <Card size="small" className="control-bulkbar">
          <Space wrap>
            <Typography.Text strong>已选 {selection.total}</Typography.Text>
            <Typography.Text type="secondary">当前页 {selection.page} · 其他页 {selection.otherPages} · 筛选外 {selection.hidden}</Typography.Text>
            {selected.size > 200 ? <Typography.Text type="secondary">选择超过 200 个，当前选择不可分享</Typography.Text> : null}
            <Button disabled={selected.size > 200} onClick={() => navigation.openWorkspace({ nodes: [...selected].sort(), tab: 'overview' })}>查看上下文</Button>
            <Button type="primary" onClick={() => openPush({ nodeIds: [...selected] }, '推送所选客户端')}>推送所选</Button>
            <Button onClick={() => setSelected(new Set())}>清除选择</Button>
          </Space>
        </Card> : null}
        <Card size="small" title="实例">
          {nodesState === 'loading' && !nodes.length ? <Spin /> : page.items.length ? <>
            <Table<ClientRow> rowKey={row => row.node.id} size="small" tableLayout="fixed" columns={columns} dataSource={page.items}
              pagination={false} scroll={{ x: 'max-content' }}
              expandable={{
                rowExpandable: row => Boolean(row.node.attachedEndpoints?.length),
                expandedRowKeys,
                onExpand: (expanded, row) => setCollapsedHosts(current => {
                  const next = new Set(current)
                  if (expanded) next.delete(row.node.id); else next.add(row.node.id)
                  return next
                }),
                expandedRowRender: row => <AttachedEndpointsTable endpoints={row.node.attachedEndpoints ?? []} hostName={row.node.hostname} />,
              }} />
            <Pagination style={{ marginTop: 12 }} current={page.page} pageSize={query.pageSize} total={page.total}
              showSizeChanger={false} onChange={value => setQuery(current => ({ ...current, page: value }))} />
          </> : <Empty description={nodesState === 'failed' ? (nodesReadAt ? '上次读取中没有匹配的客户端' : '客户端不可用') : '没有匹配的客户端'} />}
        </Card>
      </Space>
      <Drawer open={workspaceOpen} onClose={closeClientWorkspace} width="min(920px, 100vw)" title={drawerTitle}
        afterOpenChange={open => { if (!open) restoreFocus() }}>
        {context ? <WorkspaceContext open={workspaceOpen} context={context} tab={workspace?.tab ?? 'overview'} session={session}
          singleNode={Boolean(workspace?.node)} diagnosisState={workspace?.diagnosis} onTab={(tab, diagnosis) => navigation.setTab(tab, diagnosis)}
          onOpenNode={nodeId => navigation.openWorkspace({ node: nodeId, tab: 'overview' })} onRevoke={revoke} onPush={openPush}
          onRecords={() => setRecordsOpen(true)} /> : null}
      </Drawer>
      <ClientPushModal open={Boolean(pushRequest)} request={pushRequest} nodes={nodes} session={session}
        onClose={() => setPushRequest(undefined)} />
      <ClientUpdateRecordsModal open={recordsOpen} nodes={nodes} session={session}
        onClose={() => setRecordsOpen(false)}
        onOpen={id => { setRecordsOpen(false); setPushRequest({ recordId: id, label: '推送记录' }) }} />
    </div>
  )
}

function WorkspaceContext({ open, context, tab, session, singleNode, diagnosisState, onTab, onOpenNode, onRevoke, onPush, onRecords }: {
  open: boolean
  context: ReturnType<typeof clientContext>
  tab: ControlTab
  session: ClientPageSession
  singleNode: boolean
  diagnosisState?: string
  onTab: (tab: ControlTab, diagnosis?: string) => void
  onOpenNode: (nodeId: string) => void
  onRevoke: (node: NodeState) => void
  onPush: (selection: ClientPushSelection, label: string) => void
  onRecords: () => void
}) {
  const contextKey = context.group
    ? `group:${context.group.id}:${context.nodes.map(node => node.id).sort().join(',')}`
    : `nodes:${context.nodes.map(node => node.id).sort().join(',')}`
  const [traceFocus, setTraceFocus] = useState<string>()
  const [traceRange, setTraceRange] = useState<TraceRangeKey>('1h')
  const [traceWindow, setTraceWindow] = useState(() => traceWindowFor('1h'))
  const [traceAnchor, setTraceAnchor] = useState({ key: contextKey, open })
  if (traceAnchor.key !== contextKey || traceAnchor.open !== open) {
    setTraceAnchor({ key: contextKey, open })
    setTraceWindow(traceWindowFor(traceRange))
  }
  const selectTraceRange = (range: TraceRangeKey) => { setTraceRange(range); setTraceWindow(traceWindowFor(range)) }
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<ControlTab>>(() => new Set<ControlTab>([tab]))
  useEffect(() => {
    setVisitedTabs(current => current.has(tab) ? current : new Set(current).add(tab))
  }, [tab])
  useEffect(() => { setTraceFocus(undefined) }, [contextKey])
  if (context.kind === 'unavailable') return <Alert type="error" showIcon message="对象不可访问或已不存在" />
  if (context.kind === 'empty') return <Empty description="当前上下文没有客户端" />
  const online = context.nodes.filter(node => node.health !== 'offline').length
  const critical = context.nodes.reduce((count, node) => count + node.components.filter(isAbnormalComponent).length, 0)
  const components = context.nodes.flatMap(node => node.components.map(component => ({ node, component })))
  const eligibleContextNodes = context.nodes.filter(isControlPushEligibleNode)
  const attachedRows = context.nodes.flatMap(node => (node.attachedEndpoints ?? []).map(endpoint => ({ endpoint, hostName: node.hostname })))
  const canPush = Boolean(context.group) || eligibleContextNodes.length > 0
  const pushLabel = context.group ? '推送此群组' : eligibleContextNodes.length === 1 ? '推送到客户端' : '推送这些客户端'
  const openPush = () => context.group
    ? onPush({ groupId: context.group.id }, `推送群组 ${context.group.name}`)
    : onPush({ nodeIds: eligibleContextNodes.map(node => node.id) }, eligibleContextNodes.length === 1 ? '推送到客户端' : '推送这些客户端')
  const diagnosisScope = parseDiagnosisScope(new URLSearchParams(diagnosisState))
  const openDiagnosis = (componentId?: string) => updateDiagnosis({ ...traceWindowFor('1h'), componentId })
  const updateDiagnosis = (scope: DiagnosisScope) => onTab('diagnosis', encodeDiagnosisScope(scope))
  return <div className="control-workspace">
    {context.missing.length ? <Alert type="warning" showIcon message={`${context.missing.length} 个节点已不可访问`}
      description={context.missing.slice(0, 8).join('、') + (context.missing.length > 8 ? '…' : '')} /> : null}
    <Tabs activeKey={tab} onChange={value => value === 'diagnosis' ? openDiagnosis() : onTab(value as ControlTab)}
      items={controlTabs.filter(key => singleNode || key !== 'diagnosis').map(key => ({
        key, label: tabLabels[key], forceRender: true,
        children: key === 'overview' ? <div className="control-workspace-overview">
          <div className="control-fleet-metrics">
            <article className="control-kpi-card">
              <div className="control-kpi-label">目标客户端</div>
              <div className="control-kpi-value">{context.nodes.length}</div>
            </article>
            <article className="control-kpi-card">
              <div className="control-kpi-label">在线</div>
              <div className={`control-kpi-value ${online > 0 ? 'is-success' : ''}`}>{online}</div>
            </article>
            <article className="control-kpi-card">
              <div className="control-kpi-label">组件实例</div>
              <div className="control-kpi-value">{components.length}</div>
            </article>
            <article className="control-kpi-card">
              <div className="control-kpi-label">异常组件</div>
              <div className={`control-kpi-value ${critical > 0 ? 'is-danger' : ''}`}>{critical}</div>
              {singleNode ? <Button type="link" size="small" onClick={() => openDiagnosis()}>定位问题</Button> : null}
            </article>
          </div>
          <Table rowKey={node => node.id} size="small" pagination={false} dataSource={context.nodes} scroll={{ x: 'max-content' }}
            columns={[
              {
                title: '客户端', key: 'name', render: (_: unknown, node: NodeState) => <Space size={6} wrap>
                  <Button type="link" className="control-client-link" onClick={() => onOpenNode(node.id)}>{node.hostname}</Button>
                  {!isControlPushEligibleNode(node) ? <Tag bordered={false} className="control-status-badge is-info">由桌面端托管</Tag> : null}
                </Space>,
              },
              { title: '健康', key: 'health', render: (_: unknown, node: NodeState) => healthBadge(node.health) },
              { title: '账号', dataIndex: 'accountUsername', key: 'accountUsername', render: (_: unknown, node: NodeState) => node.accountUsername ?? '—' },
              { title: '最后心跳', key: 'lastSeenAt', render: (_: unknown, node: NodeState) => formatTime(node.lastSeenAt) },
            ]} />
          {attachedRows.length ? <Card size="small" title="无头托管端">
            <AttachedEndpointsTable endpoints={attachedRows.map(item => item.endpoint)} hostNames={new Map(attachedRows.map(item => [item.endpoint.endpointId, item.hostName]))} />
          </Card> : null}
          <Space wrap>
            <Tooltip title={!canPush ? '由桌面端托管，不参与 Control 推送' : undefined}>
              <span><Button type="primary" disabled={!canPush} onClick={openPush}>{pushLabel}</Button></span>
            </Tooltip>
            {context.nodes.length === 1 ? <Button danger onClick={() => onRevoke(context.nodes[0]!)}>撤销设备</Button> : null}
          </Space>
        </div> : key === 'diagnosis' ? (open && tab === 'diagnosis' ? (diagnosisScope
          ? <ClientDiagnosis node={context.nodes[0]!} session={session} scope={diagnosisScope} onScope={updateDiagnosis} healthBadge={healthBadge} />
          : <Alert type="warning" showIcon message="请选择排障时间窗口"
            action={<Button size="small" onClick={() => openDiagnosis()}>最近 1 小时</Button>} />) : null)
          : key === 'components' ? <Table rowKey={row => `${row.node.id}/${row.component.id}`} size="small" pagination={false}
          dataSource={components} scroll={{ x: 'max-content' }} columns={[
            { title: '客户端', key: 'node', render: (_: unknown, row) => row.node.hostname },
            { title: '组件', dataIndex: ['component', 'id'], key: 'component' },
            { title: '版本', dataIndex: ['component', 'version'], key: 'version', render: (v: string) => <span className="control-mono">{v}</span> },
            { title: '健康', key: 'health', render: (_: unknown, row) => healthBadge(row.component.health) },
            ...(singleNode ? [{ title: '操作', key: 'diagnosis', render: (_: unknown, row: typeof components[number]) =>
              isAbnormalComponent(row.component) ? <Button type="link" onClick={() => openDiagnosis(row.component.id)}>定位问题</Button> : null,
            }] : []),
          ]} /> : key === 'release' ? <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Alert type="info" showIcon message={canPush ? '推送预览会冻结当前客户端与目标版本；授权后才开始下发。' : '由桌面端托管，不参与 Control 推送。'} />
            <Space wrap>
              <Tooltip title={!canPush ? '由桌面端托管，不参与 Control 推送' : undefined}>
                <span><Button type="primary" disabled={!canPush} onClick={openPush}>{pushLabel}</Button></span>
              </Tooltip>
              <Button onClick={onRecords}>查看推送记录</Button>
            </Space>
          </Space> : key === 'evidence' ? (visitedTabs.has('evidence') ? <ClientEvidencePanel context={context} session={session}
            onTrace={traceId => { setTraceFocus(traceId); onTab('traces') }} /> : null)
            : key === 'traces' ? (visitedTabs.has('traces') ? <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <Card size="small" title="Trace 查询范围">
                <Space wrap size={12}>
                  <Space size={4} wrap>
                    <Typography.Text type="secondary">时间范围</Typography.Text>
                    <Radio.Group size="small" optionType="button" aria-label="Trace 时间范围" value={traceRange}
                      onChange={event => selectTraceRange(event.target.value as TraceRangeKey)} options={traceRangeOptions} />
                  </Space>
                  <Tag style={{ whiteSpace: 'normal' }}>{`窗口 ${traceWindowLabel(traceWindow)}`}</Tag>
                  <Button size="small" onClick={() => setTraceWindow(traceWindowFor(traceRange))}>更新窗口</Button>
                </Space>
              </Card>
              <ClientTracePanel context={context} session={session} initialTraceId={traceFocus} window={traceWindow}
                active={open && tab === 'traces'} exportNodeId={context.nodes.length === 1 ? context.nodes[0]!.id : undefined} />
            </Space> : null)
              : key === 'operations' ? (visitedTabs.has('operations') ? <ClientOperationsPanel active={open && tab === 'operations'} context={context} session={session} /> : null) : null,
      }))} />
  </div>
}

function AttachedEndpointsTable({ endpoints, hostName, hostNames }: {
  endpoints: AttachedEndpointSummary[]
  hostName?: string
  hostNames?: ReadonlyMap<string, string>
}) {
  return <div className="control-attached-endpoints" role="region" aria-label="无头托管端列表">
    <Table<AttachedEndpointSummary>
      rowKey={endpoint => `${endpoint.hostNodeId}/${endpoint.endpointId}`}
      size="small"
      pagination={false}
      dataSource={endpoints}
      scroll={{ x: 'max-content' }}
      columns={[
        {
          title: '远端无头端', key: 'name', render: (_: unknown, endpoint) => <Space size={6} wrap>
            <Typography.Text strong>{endpoint.name}</Typography.Text>
            <Typography.Text type="secondary" className="control-mono">{endpoint.hostname}</Typography.Text>
            <Tag bordered={false} className="control-status-badge is-info">无头托管</Tag>
            <Tag bordered={false} className="control-status-badge">由桌面端托管</Tag>
          </Space>,
        },
        { title: '宿主桌面', key: 'host', render: (_: unknown, endpoint) => hostNames?.get(endpoint.endpointId) ?? hostName ?? endpoint.hostNodeId },
        { title: '健康', key: 'health', render: (_: unknown, endpoint) => healthBadge(endpoint.health) },
        { title: '平台', key: 'platform', render: (_: unknown, endpoint) => <span className="control-mono">{endpoint.platform}</span> },
        { title: '版本', key: 'version', render: (_: unknown, endpoint) => <span className="control-mono">{endpoint.version ?? '—'}</span> },
        { title: '最后心跳', key: 'lastSeenAt', render: (_: unknown, endpoint) => formatTime(endpoint.lastSeenAt) },
      ]}
    />
  </div>
}

function SortHeader({ label, column, query, onSort }: { label: string; column: ClientSortKey; query: ClientQuery; onSort: (key: ClientSortKey) => void }) {
  const active = query.sortKey === column
  return <button type="button" className="control-sort" onClick={() => onSort(column)}>
    {label}<span aria-hidden="true">{active ? query.sortDirection === 'asc' ? ' ↑' : ' ↓' : ' ↕'}</span>
  </button>
}

const ariaSort = (column: ClientSortKey, query: ClientQuery): 'ascending' | 'descending' | 'none' =>
  query.sortKey !== column ? 'none' : query.sortDirection === 'asc' ? 'ascending' : 'descending'

function useFocusableTableScrollers(rootRef: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const update = () => {
      for (const content of root.querySelectorAll<HTMLElement>('.ant-table-content')) {
        if (content.scrollWidth <= content.clientWidth) {
          content.removeAttribute('tabindex'); content.removeAttribute('role'); content.removeAttribute('aria-label')
          continue
        }
        const title = content.closest('.ant-card')?.querySelector('.ant-card-head-title')?.textContent?.trim()
        content.tabIndex = 0
        content.setAttribute('role', 'region')
        content.setAttribute('aria-label', title ? `${title}，可横向滚动` : '表格内容，可横向滚动')
      }
    }
    update()
    const mutation = new MutationObserver(update)
    mutation.observe(root, { childList: true, subtree: true })
    const resize = new ResizeObserver(update)
    resize.observe(root)
    return () => { mutation.disconnect(); resize.disconnect() }
  }, [rootRef])
}
