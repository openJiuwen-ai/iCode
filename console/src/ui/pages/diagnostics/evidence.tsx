// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { formatTime, errorMessage } from './evidence-format.js'
import { Alert, Button, Card, Empty, Input, Pagination, Select, Space, Table, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { telemetryRecordIdentity } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { EvidenceContext } from './evidence-model.js'
import type { SessionController } from '../../shell/session.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { TraceWaterfall } from './trace-waterfall.js'
import { SearchIcon } from '../../shell/search-icon.js'
import { createEvidenceApi, type TelemetryQuery } from '../../data/evidence.js'
import { groupTraces, mergeTelemetry, spanRows, telemetryExportFile, traceSummary } from './evidence-model.js'

export type EvidenceSession = Pick<SessionController, 'request'>

function downloadEnvelope(fileName: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

const utcWindowLabel = (start: string, end: string) => {
  const iso = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString().replace(/\.\d{3}Z$/, 'Z') : value
  return `${iso(start)} → ${iso(end)}（UTC）`
}

export function ClientTracePanel({ context, session, initialTraceId, window: selectedWindow, exportNodeId, active = true, diagnosis, onOpenDiagnosis }: {
  context: EvidenceContext
  session: EvidenceSession
  initialTraceId?: string
  window?: { since: string; until: string }
  exportNodeId?: string
  active?: boolean
  onOpenDiagnosis?: (id: string) => void
  diagnosis?: { nodeId: string; componentId?: string; onTrace: (traceId: string) => void; traceActions: (traceId: string) => ReactNode }
}) {
  const api = useMemo(() => createEvidenceApi(session), [session])
  const [lease] = useState(() => createPageLease())
  const [traceId, setTraceId] = useState(initialTraceId ?? '')
  const [componentId, setComponentId] = useState(initialTraceId ? '' : diagnosis?.componentId ?? '')
  const [action, setAction] = useState('')
  const [extensionType, setExtensionType] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | 'ok' | 'error'>('')
  const [limit, setLimit] = useState(100)
  const [groupPage, setGroupPage] = useState(1)
  const [result, setResult] = useState<ReturnType<typeof mergeTelemetry>>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [partial, setPartial] = useState<string[]>([])
  const [queried, setQueried] = useState<{
    window?: { since: string; until: string }
    traceId: string
    componentId: string
    action: string
    extensionType: string
    statusFilter: '' | 'ok' | 'error'
    limit: number
    nodeIds: string[]
    contextKey: string
  }>()
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const [exportStatus, setExportStatus] = useState('')
  const sequence = useRef(0)
  const exportSequence = useRef(0)
  const queryRef = useRef<(trace?: string) => Promise<void>>(async () => {})
  const contextKey = context.group
    ? `group:${context.group.id}:${context.nodes.map(node => node.id).sort().join(',')}`
    : `nodes:${context.nodes.map(node => node.id).sort().join(',')}`
  const windowKey = selectedWindow ? `${selectedWindow.since}/${selectedWindow.until}` : ''
  const diagnosisNodeId = diagnosis?.nodeId

  const query = useCallback(async (traceOverride?: string) => {
    const current = ++sequence.current
    setLoading(true); setError(''); setPartial([]); setGroupPage(1)
    const effectiveTrace = (traceOverride ?? traceId).trim().toLowerCase()
    if (traceOverride === undefined && traceId !== effectiveTrace) setTraceId(effectiveTrace)
    const base: TelemetryQuery = {
      ...(componentId.trim() ? { componentId: componentId.trim() } : {}), ...(action.trim() ? { action: action.trim() } : {}),
      ...(extensionType ? { extensionType } : {}), ...(statusFilter ? { status: statusFilter } : {}), limit,
      ...(selectedWindow ? { since: selectedWindow.since, until: selectedWindow.until } : {}),
    }
    try {
      let completed = false
      let queriedNodeIds: string[] = []
      if (effectiveTrace) {
        const value = await api.telemetry({ ...base, traceId: effectiveTrace, nodeId: diagnosisNodeId }, lease.signal())
        if (!lease.active() || current !== sequence.current) return
        setResult(mergeTelemetry([value])); completed = true
        if (diagnosisNodeId) queriedNodeIds = [diagnosisNodeId]
      } else if (context.nodes.length === 1) {
        const nodeId = context.nodes[0]!.id
        const value = await api.telemetry({ ...base, nodeId }, lease.signal())
        if (!lease.active() || current !== sequence.current) return
        setResult(mergeTelemetry([value])); completed = true
        queriedNodeIds = [nodeId]
      } else if (context.nodes.length > 1) {
        const nodeIds = context.nodes.map(node => node.id)
        const value = await api.telemetry({ ...base, nodeIds }, lease.signal())
        if (!lease.active() || current !== sequence.current) return
        setResult(mergeTelemetry([value])); completed = true
        queriedNodeIds = nodeIds
      } else {
        setResult(mergeTelemetry([])); completed = true
      }
      if (current === sequence.current && completed) setQueried({
        ...(selectedWindow ? { window: selectedWindow } : {}), traceId: effectiveTrace,
        componentId: componentId.trim(), action: action.trim(), extensionType, statusFilter, limit,
        nodeIds: queriedNodeIds, contextKey,
      })
    } catch (caught) { if (lease.active() && current === sequence.current) setError(errorMessage(caught)) }
    finally { if (lease.active() && current === sequence.current) setLoading(false) }
  }, [action, api, componentId, context.nodes, contextKey, diagnosisNodeId, extensionType, lease, limit, selectedWindow, statusFilter, traceId])
  useEffect(() => { queryRef.current = query }, [query])
  const browsedContext = useRef<string | undefined>(undefined)
  const serverBrowse = Boolean(onOpenDiagnosis)
  useEffect(() => {
    if (!active || initialTraceId || serverBrowse && browsedContext.current === contextKey) return
    browsedContext.current = contextKey
    setTraceId('')
    void queryRef.current('')
  }, [active, contextKey, initialTraceId, serverBrowse])
  useEffect(() => {
    if (!active || !initialTraceId) return
    setTraceId(initialTraceId)
    void queryRef.current(initialTraceId)
  }, [active, contextKey, initialTraceId])
  useEffect(() => () => lease.dispose(), [lease])
  useEffect(() => { setExportStatus(''); setExportError('') }, [contextKey])

  const exportWindow = queried?.window ?? selectedWindow
  const queriedWindowKey = queried?.window ? `${queried.window.since}/${queried.window.until}` : ''
  const windowMoved = Boolean(selectedWindow && queried?.window && windowKey !== queriedWindowKey)
  const filterMoved = Boolean(queried && (queried.traceId !== traceId.trim() || queried.componentId !== componentId.trim()
    || queried.action !== action.trim() || queried.extensionType !== extensionType || queried.statusFilter !== statusFilter || queried.limit !== limit))
  const exportAvailable = Boolean(queried?.window && queried.contextKey === contextKey
    && !windowMoved && !filterMoved && (queried.nodeIds.length === 1 || queried.traceId.trim()))
  const exportScope = queried?.nodeIds.length === 1 ? `节点 ${queried.nodeIds[0]}`
    : queried?.traceId.trim() ? `Trace ${queried.traceId.trim()}` : ''
  const exportEnvelope = async () => {
    if (!exportAvailable || !queried?.window) return
    const current = ++exportSequence.current
    setExporting(true); setExportError(''); setExportStatus('')
    try {
      const value = await api.export({
        ...(queried.nodeIds.length === 1 ? { nodeId: queried.nodeIds[0]! } : {}),
        since: queried.window.since, until: queried.window.until,
        ...(queried.componentId.trim() ? { componentId: queried.componentId.trim() } : {}),
        ...(queried.action.trim() ? { action: queried.action.trim() } : {}),
        ...(queried.extensionType ? { extensionType: queried.extensionType } : {}),
        ...(queried.traceId.trim() ? { traceId: queried.traceId.trim() } : {}),
        limit: queried.limit,
      }, lease.signal())
      if (!lease.active() || current !== exportSequence.current) return
      const file = telemetryExportFile(value)
      downloadEnvelope(file.fileName, file.content)
      const scope = value.scope.nodeId ? `节点 ${value.scope.nodeId}`
        : value.scope.traceId ? `Trace ${value.scope.traceId}` : '跨节点'
      setExportStatus(value.truncated
        ? `已导出 ${file.fileName}；${scope}；窗口 ${utcWindowLabel(value.windowStart, value.windowEnd)}；已截断：共 ${value.total} 条，文件含 ${value.records.length} 条；浏览器 span 不参与导出`
        : `已导出 ${file.fileName}；${scope}；窗口 ${utcWindowLabel(value.windowStart, value.windowEnd)}；未截断，共 ${value.total} 条；浏览器 span 不参与导出`)
    } catch (caught) {
      if (lease.active() && current === exportSequence.current) setExportError(errorMessage(caught))
    } finally {
      if (lease.active() && current === exportSequence.current) setExporting(false)
    }
  }

  const groups = useMemo(() => result ? groupTraces(result.records) : [], [result])
  const traceScope = [traceId.trim() ? `Trace ${traceId.trim()}` : `${context.nodes.length} 个节点`, componentId ? `组件 ${componentId}` : '', action ? `动作 ${action}` : '', extensionType ? `扩展 ${extensionType}` : ''].filter(Boolean).join(' · ')
  const shownWindow = queried?.window ?? selectedWindow
  const shownScope = queried
    ? [queried.traceId.trim() ? `Trace ${queried.traceId.trim()}` : `${queried.nodeIds.length} 个节点`,
        queried.componentId ? `组件 ${queried.componentId}` : '', queried.action ? `动作 ${queried.action}` : '',
        queried.extensionType ? `扩展 ${queried.extensionType}` : ''].filter(Boolean).join(' · ')
    : traceScope
  const snapshotMoved = Boolean(queried && (windowMoved || filterMoved))
  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    {serverBrowse ? <Space wrap>
      <Typography.Text type="secondary">{`已加载 ${groups.length} 条 Trace${result?.truncated ? ' · 记录查询已达上限' : ''}`}</Typography.Text>
      <Tooltip title="查询上限按记录计算。较大的 Trace 可能包含多条记录。">
        <span className="control-info-icon" tabIndex={0} aria-label="Trace 查询口径">ⓘ</span>
      </Tooltip>
    </Space> : <Alert type="info" showIcon message={<Space wrap size={4}>
      <Tag>{`${snapshotMoved ? '上次查询 · ' : ''}范围 ${shownScope}`}</Tag>
      {shownWindow ? <Tag style={{ whiteSpace: 'normal' }} title="查询与导出都使用这个半开窗口">{`${snapshotMoved ? '上次查询 · ' : ''}窗口 ${utcWindowLabel(shownWindow.since, shownWindow.until)}`}</Tag> : null}
      <Tag>{`记录 ${result?.records.length ?? 0} · 每节点上限 ${limit}`}</Tag>
      <Tag color={result?.truncated ? 'orange' : undefined}>{result?.truncated ? '已截断' : '未截断'}</Tag>
      <Tag>观测 {formatTime(result?.observedAt)}</Tag>
    </Space>} description={selectedWindow
      ? '查询与导出的时间窗口由服务端按 [since, until) 解释；这里只合并记录，不计算窗口指标，空结果不等于没有错误。'
      : '仅合并记录，不计算窗口指标；完整性 unknown，空结果不等于没有错误。'} />}
    {windowMoved && exportWindow ? <Alert type="warning" showIcon message="时间范围已变化"
      description={`下面的记录与导出仍使用上次查询窗口 ${utcWindowLabel(exportWindow.since, exportWindow.until)}；请重新查询 Trace。`} /> : null}
    {filterMoved ? <Alert type="warning" showIcon message="过滤条件已变化"
      description="下面的记录与导出仍使用上次查询的 Trace ID、组件、动作、扩展类型和上限；请重新查询 Trace。" /> : null}
    <Card size="small" className="control-filter-card">
      <div className="control-filter-bar">
        {!onOpenDiagnosis ? <Input prefix={<SearchIcon />} allowClear={!diagnosis} readOnly={Boolean(diagnosis && initialTraceId)} aria-label="Trace ID" placeholder="Trace ID（留空按节点查询）" value={traceId}
          onChange={event => setTraceId(event.target.value)} onPressEnter={() => void query()} className="control-filter-search" /> : null}
        {!diagnosis ? <Input allowClear aria-label="组件过滤" placeholder="组件" value={componentId} onChange={event => setComponentId(event.target.value)} style={{ width: 150 }} /> : null}
        <Input allowClear aria-label="动作过滤" placeholder="动作" value={action} onChange={event => setAction(event.target.value)} style={{ width: 140 }} />
        <Select aria-label="扩展类型" value={extensionType} style={{ width: 130 }} onChange={setExtensionType}
          options={[{ value: '', label: '全部扩展' }, { value: 'native', label: 'native' }, { value: 'h5', label: 'h5' }, { value: 'miniapp', label: 'miniapp' }]} />
        <Select aria-label="记录状态" value={statusFilter} style={{ width: 120 }} onChange={setStatusFilter}
          options={[{ value: '', label: '全部状态' }, { value: 'error', label: '仅错误' }, { value: 'ok', label: '仅正常' }]} />
        <Select aria-label="查询上限" value={limit} style={{ width: 110 }} onChange={setLimit}
          options={[50, 100, 200, 500].map(value => ({ value, label: `${value} 条` }))} />
        <Button type={onOpenDiagnosis ? 'default' : 'primary'} onClick={() => void query()} loading={loading}>查询 Trace</Button>
        {exportAvailable && queried?.window ? <Tooltip title={`导出${exportScope}的服务端 envelope（${utcWindowLabel(queried.window.since, queried.window.until)}；浏览器 span 不参与导出），不是当前表格行`}>
          <Button onClick={() => void exportEnvelope()} loading={exporting}>导出当前窗口</Button>
        </Tooltip> : null}
      </div>
    </Card>
    {!exportNodeId && !queried?.traceId ? <Typography.Text type="secondary">
      跨节点批量 Trace 导出未提供；查询 Trace ID 后可导出该 Trace，或打开单个客户端导出节点窗口。
    </Typography.Text> : null}
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {partial.length ? <Alert type="warning" showIcon message={`${partial.length} 个节点 Trace 查询失败：${partial.slice(0, 8).join('、')}${partial.length > 8 ? '…' : ''}`} /> : null}
    {exportError ? <Alert type="error" showIcon message={`Trace 导出失败：${exportError}`} /> : null}
    {exportStatus ? <Alert type="info" showIcon message={exportStatus} /> : null}
    {!loading && !error && !groups.length ? <Card size="small"><Empty description={queried?.window
      ? `所选窗口（${utcWindowLabel(queried.window.since, queried.window.until)}）内没有匹配的 Trace 记录；空结果不等于没有错误；可扩大时间范围或更新窗口后重新查询${queried.traceId.trim() ? '；该 Trace 也可能属于其他客户端或已被淘汰' : ''}`
      : '没有匹配的 Trace 记录；空结果不等于没有错误'} /></Card> : null}
    {(serverBrowse ? groups.slice((groupPage - 1) * 10, groupPage * 10) : groups.slice(0, 20)).map(group => <Card key={group.traceId} size="small" title={<Space wrap><Typography.Text code>{group.traceId}</Typography.Text>
      <Tag>{group.spans.length} span</Tag>{group.errorCount ? <Tag color="red">{group.errorCount} 错误</Tag> : null}{group.orphan ? <Tag color="orange">缺父 span</Tag> : null}</Space>}
      extra={onOpenDiagnosis ? <Button size="small" onClick={() => onOpenDiagnosis(group.traceId)}>查看诊断</Button>
        : <Typography.Text type="secondary">{traceSummary(group).nodes} 个节点</Typography.Text>}>
      {diagnosis && queried?.traceId === group.traceId ? <>
        <TraceWaterfall group={group} truncated={Boolean(result?.truncated)} />
        {diagnosis.traceActions(group.traceId)}
      </> : <>
        {diagnosis ? <Button size="small" onClick={() => diagnosis.onTrace(group.traceId)}>查看 Trace 瀑布图</Button> : null}
        <Table rowKey={row => telemetryRecordIdentity(row.span)} size="small"
          pagination={serverBrowse ? { pageSize: 15, hideOnSinglePage: true, showSizeChanger: false } : false}
          dataSource={spanRows(group)} scroll={{ x: 'max-content' }} columns={[
          { title: 'Span', key: 'name', render: (_: unknown, row) => <span style={{ paddingLeft: row.depth * 14, display: 'inline-block' }}>
            {row.orphan ? <Tag color="orange">缺父</Tag> : null}{row.span.name}</span> },
          { title: '状态', key: 'status', render: (_: unknown, row) => <Tag>{row.span.status === 'error' ? '错误' : '正常'}</Tag> },
          { title: '组件', key: 'component', render: (_: unknown, row) => `${row.span.componentId}@${row.span.version}` },
          { title: '节点', dataIndex: ['span', 'nodeId'], key: 'nodeId' },
          { title: '耗时', key: 'duration', render: (_: unknown, row) => {
            const start = Date.parse(row.span.startedAt), end = Date.parse(row.span.endedAt)
            return Number.isFinite(start) && Number.isFinite(end) ? `${Math.max(0, end - start)} ms` : '—'
          } },
          { title: '错误', key: 'error', render: (_: unknown, row) => row.span.error?.message ?? '—' },
        ]} />
      </>}
    </Card>)}
    {serverBrowse ? <Pagination current={groupPage} onChange={setGroupPage} total={groups.length} pageSize={10}
      showSizeChanger={false} hideOnSinglePage showTotal={(total, [first, last]) => `第 ${first}–${last} 条 / 已加载 ${total} 条`} /> : null}
    {!serverBrowse && groups.length > 20 ? <Typography.Text type="secondary">仅显示最近 20 个 Trace；接口没有 total/游标。</Typography.Text> : null}
  </Space>
}
