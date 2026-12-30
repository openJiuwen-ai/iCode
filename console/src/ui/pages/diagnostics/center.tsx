// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Descriptions, Flex, Grid, Input, Radio, Select, Space, Spin, Table, Tabs, Tag, Timeline, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useState } from 'react'
import type { DiagnosticExecution, DiagnosticProblem, ProblemOutcome, ProblemReport, ProblemTriageState, ProblemTriageStatus } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { FeatureAnalysisSummary } from '../../../../../observability/diagnostics/contracts/feature-summary.js'
import { readDiagnosticPackage, readFeatureSummaries, readProblemReport } from '../../data/evidence.js'
import { updateProblemTriage } from '../../data/observability.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'
import { FeatureDrilldown } from './feature-drilldown.js'
import { useDiagnosticRead } from './live-read.js'
import { AlertStatusSummary, ObservabilityAlertsPanel, useConfirmedAlerts } from './insights-panels.js'
import { featureLabels } from './feature-labels.js'
import { FeatureHistoryPanel } from './history.js'
import { ObservationHealthPanel } from './health.js'
import { globalDiagnosisId } from './diagnosis-model.js'
import { traceRangeOptions, traceWindowFor, traceWindowLabel, type TraceRangeKey } from './diagnosis-scope.js'

interface CenterProps {
  initialRequestId?: string
  session: Pick<SessionController, 'request'>
  onOpenTrace(traceId: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
}

const outcomeLabels: Record<ProblemOutcome, string> = { failed: '明确失败', unconfirmed: '结果待确认', recovered: '已恢复' }
const lifecycleLabels: Record<'new' | 'ongoing' | 'recovered' | 'recurrence', string> = { new: '新发现', ongoing: '持续发生', recovered: '已恢复', recurrence: '复发' }
const lifecycleColors: Record<'new' | 'ongoing' | 'recovered' | 'recurrence', string> = { new: 'warning', ongoing: 'error', recovered: 'success', recurrence: 'volcano' }
const triageLabels: Record<ProblemTriageStatus, string> = { open: '未处理', acknowledged: '已确认', in_progress: '处理中', resolved: '已解决', ignored: '已忽略' }
const triageColors: Record<ProblemTriageStatus, string> = { open: 'default', acknowledged: 'gold', in_progress: 'processing', resolved: 'success', ignored: 'default' }
const triageOptions = (Object.entries(triageLabels) as Array<[ProblemTriageStatus, string]>).map(([value, label]) => ({ value, label }))
const localTime = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })
const ratioText = (ratio: number | null) => ratio === null ? '统计不可用' : (ratio * 100).toFixed(1) + '%'

function ProblemDetail({ problem, onOpenTrace, onOpenLogs, showTimeline, session, scope, onTriageSaved }: {
  problem: DiagnosticProblem
  showTimeline: boolean
  session: Pick<SessionController, 'request'>
  scope: ProblemReport['scope']
  onTriageSaved(next: ProblemTriageState): void
} & Pick<CenterProps, 'onOpenTrace' | 'onOpenLogs'>) {
  const { xs } = Grid.useBreakpoint()
  const { sample, outcomes, impact } = problem
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState<string>()
  const [triageStatus, setTriageStatus] = useState<ProblemTriageStatus>(problem.triage?.status ?? 'open')
  const [linkedTaskId, setLinkedTaskId] = useState(problem.triage?.linkedTaskId ?? '')
  const [savingTriage, setSavingTriage] = useState(false)
  const [triageError, setTriageError] = useState<string>()
  useEffect(() => {
    setTriageStatus(problem.triage?.status ?? 'open')
    setLinkedTaskId(problem.triage?.linkedTaskId ?? '')
  }, [problem.fingerprint, problem.triage?.status, problem.triage?.linkedTaskId, problem.triage?.updatedAt])
  const saveTriage = async () => {
    setSavingTriage(true); setTriageError(undefined)
    try {
      const saved = await updateProblemTriage(session, {
        fingerprint: problem.fingerprint,
        status: triageStatus,
        linkedTaskId: linkedTaskId.trim() || null,
      })
      onTriageSaved(saved)
    } catch (error) {
      setTriageError(error instanceof Error ? error.message : '保存处置状态失败')
    } finally {
      setSavingTriage(false)
    }
  }
  const exportPackage = async () => {
    setExporting(true); setExportError(undefined)
    try {
      const query = 'diagnosisId' in scope
        ? { fingerprint: problem.fingerprint, diagnosisId: scope.diagnosisId }
        : { fingerprint: problem.fingerprint, since: scope.since, until: scope.until,
            ...(scope.nodeId ? { nodeId: scope.nodeId } : {}), ...(scope.componentId ? { componentId: scope.componentId } : {}) }
      const value = await readDiagnosticPackage(session, query)
      const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `diagnostic-${problem.fingerprint.slice(0, 8)}.json`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch (error) {
      setExportError(error instanceof Error ? error.message : '导出失败')
    } finally {
      setExporting(false)
    }
  }
  return <Flex vertical gap="middle" style={{ overflowWrap: 'anywhere' }}>
    <Descriptions size="small" layout={xs ? 'vertical' : 'horizontal'} column={{ xs: 1, sm: 1, md: 1, lg: 2 }}
      styles={{ content: { minWidth: 0, overflowWrap: 'anywhere' } }}>
      <Descriptions.Item label="首次出现">{localTime(problem.firstSeenAt)}</Descriptions.Item>
      <Descriptions.Item label="最近出现">{localTime(problem.lastSeenAt)}</Descriptions.Item>
      <Descriptions.Item label="生命周期">
        <Tag color={lifecycleColors[problem.lifecycle]}>{lifecycleLabels[problem.lifecycle]}</Tag>
        {impact.recurrenceCount > 0 && <span>复发 {impact.recurrenceCount} 次</span>}
      </Descriptions.Item>
      <Descriptions.Item label="受影响业务实例">{impact.affectedBusinessInstances}</Descriptions.Item>
      <Descriptions.Item label="节点影响">
        {impact.participatingNodes === null
          ? `${impact.affectedNodes} 个节点 · ${ratioText(null)}`
          : `${impact.affectedNodes} / ${impact.participatingNodes} 个参与节点 (${ratioText(impact.nodeRatio)})`}
      </Descriptions.Item>
      <Descriptions.Item label="功能失败比例">
        {impact.features.length
          ? impact.features.map(feature => <div key={feature.featureId}>
            {feature.featureId} · {feature.affectedBusinessInstances}/{feature.observedBusinessInstances} ({ratioText(feature.failureRatio)})
          </div>)
          : '未关联功能或窗口统计不可用'}
      </Descriptions.Item>
      <Descriptions.Item label="首次出现版本">
        {impact.firstSeenVersion ? `${impact.firstSeenVersion.componentId} · ${impact.firstSeenVersion.version}` : '—'}
      </Descriptions.Item>
      <Descriptions.Item label="最近恢复时间">{impact.recoveredAt ? localTime(impact.recoveredAt) : '尚未恢复'}</Descriptions.Item>
      <Descriptions.Item label="受影响节点"><span style={{ wordBreak: 'break-all' }}>{problem.nodeIds.join('、')}</span></Descriptions.Item>
      <Descriptions.Item label="受影响版本">{problem.versions.join('、')}</Descriptions.Item>
      <Descriptions.Item label="版本样本" span={2}>
        {impact.versions.length
          ? <Flex vertical gap={4}>{impact.versions.map(version => <Space key={`${version.componentId}@${version.version}`} wrap>
            <Typography.Text>{version.componentId} · {version.version} · {version.affectedBusinessInstances} 个业务实例</Typography.Text>
            <Tag color={version.latest.outcome === 'recovered' ? 'success' : version.latest.outcome === 'failed' ? 'error' : 'default'}>
              {outcomeLabels[version.latest.outcome]}
            </Tag>
            {/^[a-f0-9]{32}$/i.test(version.latest.traceId)
              ? <Button size="small" type="link" onClick={() => onOpenTrace(version.latest.traceId!)}>查看版本样本</Button>
              : <Typography.Text type="warning">缺少有效 Trace ID</Typography.Text>}
          </Space>)}</Flex>
          : '—'}
      </Descriptions.Item>
      <Descriptions.Item label="执行结果" span={2}>
        {outcomes.failed} 明确失败 · {outcomes.unconfirmed} 待确认 · {outcomes.recovered} 已恢复
      </Descriptions.Item>
      <Descriptions.Item label="人工处置" span={2}>
        <Space wrap size={8}>
          <Select size="small" aria-label="问题人工处置状态" style={{ width: 112 }} value={triageStatus} options={triageOptions} onChange={setTriageStatus} />
          <Input size="small" allowClear aria-label="关联 Teams 任务 ID" placeholder="关联 Teams 任务 ID" style={{ width: 180 }}
            value={linkedTaskId} onChange={event => setLinkedTaskId(event.target.value)} onPressEnter={() => void saveTriage()} />
          <Button size="small" loading={savingTriage} onClick={() => void saveTriage()}>更新状态</Button>
          {problem.triage && <Typography.Text type="secondary">
            {problem.triage.updatedBy} · {localTime(problem.triage.updatedAt)}
          </Typography.Text>}
          {triageError && <Typography.Text type="danger">{triageError}</Typography.Text>}
        </Space>
      </Descriptions.Item>
      <Descriptions.Item label="最近错误" span={2}>{problem.error}</Descriptions.Item>
    </Descriptions>
    <Flex wrap gap="small" align="center">
      <Typography.Text strong>最近样本</Typography.Text>
      <Tag>{outcomeLabels[sample.outcome]}</Tag>
      <Typography.Text>{sample.nodeId}</Typography.Text>
      {sample.operationId && <Typography.Text copyable>{sample.operationId}</Typography.Text>}
      {/^[a-f0-9]{32}$/i.test(sample.traceId)
        ? <Button size="small" type="primary" onClick={() => onOpenTrace(sample.traceId)}>查看样本 Trace</Button>
        : <Typography.Text type="warning">缺少有效 Trace ID</Typography.Text>}
      {onOpenLogs && /^[a-f0-9]{32}$/i.test(sample.traceId) && (
        <Button size="small" onClick={() => onOpenLogs({ traceId: sample.traceId, componentId: problem.componentId })}>查看日志</Button>
      )}
      <Button size="small" loading={exporting} onClick={exportPackage}>导出诊断证据</Button>
      {exportError && <Typography.Text type="danger">{exportError}</Typography.Text>}
    </Flex>
    {showTimeline && sample.totalSteps > sample.steps.length && <Typography.Text type="secondary">
      显示错误附近 {sample.steps.length} / {sample.totalSteps} 条记录
    </Typography.Text>}
    {showTimeline && <Timeline items={sample.steps.map(step => ({
      color: step.status === 'error' ? 'red' : 'gray',
      content: <Space wrap>
        <Typography.Text type="secondary">{localTime(step.endedAt)}</Typography.Text>
        <Typography.Text type={step.status === 'error' ? 'danger' : undefined}>
          {step.name}{step.action && step.action !== step.name && ' · ' + step.action}
        </Typography.Text>
        <Typography.Text>{step.componentId} · {step.version}</Typography.Text>
      </Space>,
    }))} />}
  </Flex>
}

function OperationChain({ executions, onOpenTrace }: { executions: DiagnosticExecution[] } & Pick<CenterProps, 'onOpenTrace'>) {
  const steps = executions.flatMap(({ nodeId, operationId, steps }, execution) =>
    steps.map((step, index) => ({ ...step, nodeId, operationId, key: `${execution}-${index}` })))
  const traceCount = new Set(steps.map(step => step.traceId)).size
  return <Flex vertical gap="small">
    <Typography.Text strong>操作链 · {traceCount} 条 Trace · {steps.length} 条记录</Typography.Text>
    <Table size="small" tableLayout="fixed" dataSource={steps}
      pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
      columns={[
        { title: '结束时间', width: 168, responsive: ['md'], dataIndex: 'endedAt', render: localTime },
        { title: '步骤', render: (_, step) => <Flex vertical style={{ overflowWrap: 'anywhere' }}>
          <Typography.Text type={step.status === 'error' ? 'danger' : undefined}>
            {step.name}{step.action && step.action !== step.name && ' · ' + step.action}
          </Typography.Text>
          {step.error && <Typography.Text type="danger">{step.error}</Typography.Text>}
          <Typography.Text type="secondary">{step.componentId} · {step.version}</Typography.Text>
          {executions.length > 1 && <Typography.Text type="secondary">{step.nodeId} · {step.operationId ?? step.traceId}</Typography.Text>}
        </Flex> },
        { title: 'Trace', width: 110, render: (_, step) => /^[a-f0-9]{32}$/i.test(step.traceId)
          ? <Tooltip title={step.traceId}><Button type="link" size="small" onClick={() => onOpenTrace(step.traceId)}>
            {step.traceId.slice(0, 8)}…
          </Button></Tooltip>
          : <Typography.Text type="warning">无效 ID</Typography.Text> },
      ]} />
  </Flex>
}

function ProblemList({ report, onOpenTrace, onOpenLogs, session }: { report: ProblemReport; session: Pick<SessionController, 'request'> } & Pick<CenterProps, 'onOpenTrace' | 'onOpenLogs'>) {
  const { xs, lg } = Grid.useBreakpoint()
  const { scope } = report
  const exact = 'diagnosisId' in scope
  const [triageState, setTriageState] = useState<{ observedAt: string; overrides: Record<string, ProblemTriageState> }>({
    observedAt: report.observedAt,
    overrides: {},
  })
  const triageOverrides = triageState.observedAt === report.observedAt ? triageState.overrides : {}
  const items = report.items.map(item => triageOverrides[item.fingerprint] ? { ...item, triage: triageOverrides[item.fingerprint] } : item)
  const initial = exact && (items.slice(0, 10).find(item => item.sample.outcome === 'failed') ?? items[0])
  return <Flex vertical gap="middle">
    <Flex wrap align="center" gap="small">
      <Typography.Text strong>共 {report.total} 组问题</Typography.Text>
      <Tooltip title={report.completeness.reason}><Tag>仅已保留记录</Tag></Tooltip>
      <Typography.Text type="secondary">{exact ? '按 ID 精确查询' : xs
        ? <Tooltip title={traceWindowLabel(scope)}>{localTime(scope.since)} → {localTime(scope.until)}</Tooltip>
        : traceWindowLabel(scope)}</Typography.Text>
    </Flex>
    {report.evidence?.status === 'errors' && <Typography.Text>
      首个失败步骤 · {report.evidence.firstFailure.name} · {report.evidence.firstFailure.componentId} {report.evidence.firstFailure.version}
    </Typography.Text>}
    {report.truncated && <Alert type="warning" showIcon title={`仅显示最近 ${items.length} 组问题`} />}
    <Table<DiagnosticProblem> tableLayout="fixed" size="middle" rowKey="fingerprint" dataSource={items}
      locale={{ emptyText: !exact ? '留存记录中未见错误，业务结果需另核对'
        : report.evidence?.status === 'no-errors' ? '已找到关联记录，未见错误，最终结果待确认'
        : '未找到该 ID 的留存证据，无法判断是否上报或已被淘汰' }}
      pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
      expandable={{ expandedRowRender: problem => <ProblemDetail problem={problem} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} showTimeline={!report.executions} session={session} scope={scope}
        onTriageSaved={saved => setTriageState(prev => ({
          observedAt: report.observedAt,
          overrides: { ...(prev.observedAt === report.observedAt ? prev.overrides : {}), [saved.fingerprint]: saved },
        }))} />, expandRowByClick: true,
        defaultExpandedRowKeys: initial ? [initial.fingerprint] : [] }}
      scroll={lg ? { x: 960 } : undefined}
      columns={[
        { title: '问题 / 失败阶段', ellipsis: !xs, render: (_, row) => <Flex vertical style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>
          <Typography.Text strong ellipsis={xs ? false : { tooltip: true }}>{row.stage} · {row.cause}</Typography.Text>
          <Typography.Text type="secondary" ellipsis={xs ? false : { tooltip: true }}>{row.componentId} · {row.error}</Typography.Text>
        </Flex> },
        { title: '生命周期', width: xs ? 98 : 116, filters: Object.entries(lifecycleLabels).map(([value, text]) => ({ text, value })),
          onFilter: (value, row) => row.lifecycle === value,
          render: (_, row) => <Space size={4} wrap>
            <Tag color={lifecycleColors[row.lifecycle]}>{lifecycleLabels[row.lifecycle]}</Tag>
            {row.triage && row.triage.status !== 'open' && <Tag color={triageColors[row.triage.status]}>{triageLabels[row.triage.status]}</Tag>}
          </Space> },
        { title: '错误记录', responsive: ['md'], width: 86, dataIndex: 'count' },
        { title: '影响业务', responsive: ['md'], width: 86, render: (_, row) => row.impact.affectedBusinessInstances },
        { title: '影响节点', responsive: ['lg'], width: 100, render: (_, row) => row.impact.participatingNodes === null
          ? row.impact.affectedNodes
          : `${row.impact.affectedNodes}/${row.impact.participatingNodes}` },
        { title: '影响执行', responsive: ['lg'], width: 96, render: (_, { outcomes }) => outcomes.failed + outcomes.recovered + outcomes.unconfirmed },
        { title: '最近出现', responsive: ['lg'], width: 175, render: (_, row) => localTime(row.lastSeenAt) },
      ]} />
    {!!report.executions?.length && <OperationChain executions={report.executions} onOpenTrace={onOpenTrace} />}
  </Flex>
}

const confirmationWarningThreshold = 0.95
const percent = (value: number) => (value * 100).toFixed(1) + '%'
const insufficientEvidence = (row: FeatureAnalysisSummary) => row.confirmationRate !== null && row.confirmationRate < confirmationWarningThreshold

function FeatureSummary({ session, window, nodeId, componentId, openTrace, openLogs, inspectDiagnosis }: Pick<CenterProps, 'session'> & {
  window: { since: string; until: string }
  nodeId?: string
  componentId?: string
  openTrace: CenterProps['onOpenTrace']
  openLogs?: CenterProps['onOpenLogs']
  inspectDiagnosis?: (id: string) => void
}) {
  const read = useCallback((signal: AbortSignal) => readFeatureSummaries(session, { ...window, ...(nodeId ? { nodeId } : {}), ...(componentId ? { componentId } : {}) }, signal), [session, window, nodeId, componentId])
  const { result } = usePageRead(read)
  if (!result) return <Spin />
  if (result instanceof Error) return <Alert type="error" showIcon title={result.message} />
  const insufficient = result.filter(insufficientEvidence)
  return <Flex vertical gap="small">
    {!!insufficient.length && <Alert type="warning" showIcon title={`${insufficient.length} 项功能的结果确认率低于 95%，统计依据不足`}
      description="待确认和未匹配的业务没有确定结果，完成率只按已确认结果计算。" />}
    <Table<FeatureAnalysisSummary> size="small" rowKey="featureId" dataSource={result} pagination={false}
      expandable={{ rowExpandable: row => row.observed > 0, expandedRowRender: row => <FeatureDrilldown
        session={session} window={window} summary={row} featureLabel={featureLabels[row.featureId] ?? row.featureId}
        initialNodeId={nodeId} initialComponentId={componentId} onOpenTrace={openTrace} onOpenLogs={openLogs} onInspectDiagnosis={inspectDiagnosis} /> }}
      columns={[
        { title: '功能', render: (_, row) => featureLabels[row.featureId] ?? row.featureId },
        { title: '观测次数', dataIndex: 'observed', responsive: ['md'] },
        { title: '失败', dataIndex: ['outcomes', 'failed'], responsive: ['sm'] },
        { title: <Tooltip title="已完成 ÷（已完成 + 失败 + 已恢复），只按已确认结果计算">完成率</Tooltip>, align: 'right',
          render: (_, row) => row.completionRate === null ? (row.observed ? '待确认' : '暂无样本') : percent(row.completionRate) },
        { title: <Tooltip title="（已完成 + 失败 + 已恢复）÷ 观测次数；低于 95% 表示待确认或未匹配样本较多">结果确认率</Tooltip>, align: 'right',
          render: (_, row) => row.confirmationRate === null ? '暂无样本' : <Space size={4}>
            {insufficientEvidence(row) ? <Typography.Text type="warning">{percent(row.confirmationRate)}</Typography.Text>
              : <span>{percent(row.confirmationRate)}</span>}
            {insufficientEvidence(row) && <Tooltip title="统计依据不足：待确认或未匹配的业务实例占比过高"><Tag color="warning">注意</Tag></Tooltip>}
          </Space> },
      ]} />
  </Flex>
}

export function ProblemCenter({ initialRequestId, session, onOpenTrace, onOpenLogs }: CenterProps) {
  const { xs } = Grid.useBreakpoint()
  const [activeTab, setActiveTab] = useState<'problems' | 'alerts'>('problems')
  const [live, setLive] = useState(true)
  const [range, setRange] = useState<TraceRangeKey>('15m')
  const [window, setWindow] = useState(() => traceWindowFor(range))
  const [features, setFeatures] = useState(false)
  const [history, setHistory] = useState(false)
  const [health, setHealth] = useState(false)
  const [nodeDraft, setNodeDraft] = useState('')
  const [componentDraft, setComponentDraft] = useState('')
  const [nodeId, setNodeId] = useState('')
  const [componentId, setComponentId] = useState('')
  const [idDraft, setIdDraft] = useState(initialRequestId ?? '')
  const [pendingChunks, setPendingChunks] = useState<number>()
  const diagnosisId = globalDiagnosisId(idDraft) ?? idDraft.trim()
  const following = live && !diagnosisId && activeTab === 'problems'
  const showAlerts = activeTab === 'alerts' || following && !nodeId && !componentId
  const alertsState = useConfirmedAlerts(session, showAlerts)
  const read = useCallback((signal: AbortSignal) => readProblemReport(session, diagnosisId ? { diagnosisId } : {
    ...(live ? traceWindowFor(range) : window),
    ...(nodeId ? { nodeId } : {}),
    ...(componentId ? { componentId } : {}),
  }, signal, setPendingChunks), [componentId, diagnosisId, nodeId, session, window, live, range])
  const { result, refresh: reload } = useDiagnosticRead(read, activeTab === 'alerts' ? null : following ? 60_000 : 0)
  const shown = result && !(result instanceof Error) && 'since' in result.scope ? result.scope : window
  const toggleLive = () => {
    if (live) setWindow({ since: shown.since, until: shown.until })
    setLive(!live)
  }
  const refresh = (next: TraceRangeKey) => {
    setRange(next)
    if (next !== '1m' && next !== '15m') setLive(false)
    setWindow(traceWindowFor(next))
  }
  const applyFilter = () => {
    setNodeId(nodeDraft.trim())
    setComponentId(componentDraft.trim())
  }
  const inspectDiagnosis = (id: string) => {
    setActiveTab('problems')
    setPendingChunks(undefined)
    setIdDraft(id)
  }
  const problemContent = <Flex vertical gap="middle">
    <Flex wrap gap="small" align="center">
      <Input.Search allowClear aria-label="按诊断 ID 查询" placeholder="粘贴诊断 ID 或报错信息" enterButton="查询"
        style={{ width: '100%', maxWidth: 480 }} value={idDraft} loading={!!diagnosisId && !result}
        onChange={event => { setPendingChunks(undefined); setIdDraft(event.target.value) }} onSearch={value => { if (value.trim()) reload() }} />
      {diagnosisId && <Button onClick={() => { setPendingChunks(undefined); setIdDraft('') }}>返回时间筛选</Button>}
    </Flex>
    {!diagnosisId && <Flex wrap justify="space-between" align="center" gap="small">
      <Space wrap size={8}>
        {xs ? <Select aria-label="时间范围" options={traceRangeOptions} value={range} onChange={refresh} />
          : <Radio.Group optionType="button" options={traceRangeOptions} value={range} onChange={event => refresh(event.target.value)} />}
        <Input allowClear aria-label="按节点筛选" placeholder="节点 ID（如 server）" value={nodeDraft} style={{ width: 170 }}
          onChange={event => { setNodeDraft(event.target.value); if (!event.target.value) setNodeId('') }}
          onPressEnter={applyFilter} />
        <Input allowClear aria-label="按组件筛选" placeholder="组件 ID" value={componentDraft} style={{ width: 170 }}
          onChange={event => { setComponentDraft(event.target.value); if (!event.target.value) setComponentId('') }}
          onPressEnter={applyFilter} />
        <Button onClick={applyFilter}>筛选</Button>
      </Space>
      <Space wrap size={8}>
        <Button type={features ? 'primary' : 'default'} aria-expanded={features} onClick={() => setFeatures(value => !value)}>功能完成率</Button>
        <Button type={history ? 'primary' : 'default'} aria-expanded={history} onClick={() => setHistory(value => !value)}>历史趋势</Button>
        <Button type={health ? 'primary' : 'default'} aria-expanded={health} onClick={() => setHealth(value => !value)}>观测健康</Button>
        <Button aria-pressed={live} type={live ? 'primary' : 'default'} onClick={toggleLive}>{live ? '实时跟踪' : '已固定窗口'}</Button>
        <Button loading={!result} onClick={reload}>刷新问题</Button>
      </Space>
    </Flex>}
    {features && !diagnosisId && <FeatureSummary session={session} window={shown} nodeId={nodeId || undefined} componentId={componentId || undefined}
      openTrace={onOpenTrace} openLogs={onOpenLogs} inspectDiagnosis={inspectDiagnosis} />}
    {history && !diagnosisId && <FeatureHistoryPanel session={session} />}
    {health && !diagnosisId && <ObservationHealthPanel session={session} />}
    {!result && pendingChunks && <Typography.Text role="status">正在建立归档索引，剩余 {pendingChunks} 个分块</Typography.Text>}
    {!result ? <Spin /> : result instanceof Error ? <Alert type="error" showIcon title={result.message} />
      : <ProblemList report={result} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} session={session} />}
  </Flex>
  return <Card>
    <Flex vertical gap="middle">
      {showAlerts && <AlertStatusSummary result={alertsState.result} onOpenTrace={onOpenTrace} />}
      <Tabs activeKey={activeTab} onChange={key => setActiveTab(key as typeof activeTab)} items={[
        { key: 'problems', label: '问题中心', children: problemContent },
        { key: 'alerts', label: '主动告警', children: activeTab === 'alerts' ? <ObservabilityAlertsPanel alertsState={alertsState} session={session} onOpenTrace={onOpenTrace} onOpenDiagnosis={inspectDiagnosis} /> : null },
      ]} />
    </Flex>
  </Card>
}
