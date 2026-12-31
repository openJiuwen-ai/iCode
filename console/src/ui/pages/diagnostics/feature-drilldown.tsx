// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Descriptions, Flex, Input, Select, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useState } from 'react'
import type { BusinessAnalysis, FeatureBusinessQuery } from '../../../../../observability/diagnostics/contracts/feature-analysis.js'
import type { FeatureAnalysisSummary, FeatureOutcome } from '../../../../../observability/diagnostics/contracts/feature-summary.js'
import { readFeatureBusinesses } from '../../data/evidence.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'

type Props = {
  session: Pick<SessionController, 'request'>
  window: { since: string; until: string }
  summary: FeatureAnalysisSummary
  featureLabel: string
  initialNodeId?: string
  initialComponentId?: string
  onOpenTrace(traceId: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
  onInspectDiagnosis?(id: string): void
}

const localTime = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })
const outcomeLabels: Record<FeatureOutcome, string> = {
  completed: '已完成', failed: '已失败', recovered: '已恢复', pending: '待确认', unmatched: '未匹配',
}
const outcomeColors: Record<FeatureOutcome, string> = {
  completed: 'success', failed: 'error', recovered: 'processing', pending: 'warning', unmatched: 'default',
}
const statusOptions = [
  { value: '', label: '全部结果' },
  ...Object.entries(outcomeLabels).map(([value, label]) => ({ value, label })),
]
const validTraceId = (id: string | undefined) => Boolean(id && /^[a-f0-9]{32}$/i.test(id))

function TraceButton({ traceId, onOpenTrace, label = '查看 Trace' }: { traceId?: string; onOpenTrace(traceId: string): void } & { label?: string }) {
  return validTraceId(traceId)
    ? <Button size="small" type="link" onClick={() => onOpenTrace(traceId!)}>{label}</Button>
    : <Typography.Text type="secondary">无 Trace</Typography.Text>
}

function BusinessDetail({ business, onOpenTrace, onOpenLogs, onInspectDiagnosis, summary }: {
  business: BusinessAnalysis
  onOpenTrace(traceId: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
  onInspectDiagnosis?(id: string): void
  summary: FeatureAnalysisSummary
}) {
  return <Flex vertical gap="small" style={{ overflowWrap: 'anywhere' }}>
    <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} styles={{ content: { minWidth: 0, overflowWrap: 'anywhere' } }}>
      <Descriptions.Item label="业务实例">
        <Typography.Text copyable={{ text: business.businessId }}>{business.businessId}</Typography.Text>
        <Typography.Text type="secondary"> · {business.identityKind}</Typography.Text>
      </Descriptions.Item>
      <Descriptions.Item label="功能 / 路径">{summary.featureId}{business.pathId ? ` · ${business.pathId}` : ''}</Descriptions.Item>
      <Descriptions.Item label="操作者 / 触发">
        {business.actor ?? '—'} · {business.trigger ?? '—'}
      </Descriptions.Item>
      <Descriptions.Item label="开始">{localTime(business.startedAt)}</Descriptions.Item>
      <Descriptions.Item label="结束">{localTime(business.endedAt)}</Descriptions.Item>
      <Descriptions.Item label="耗时">{Math.max(0, Date.parse(business.endedAt) - Date.parse(business.startedAt))} ms</Descriptions.Item>
      <Descriptions.Item label="节点" span={3}>{business.nodeIds.length ? business.nodeIds.join('、') : '—'}</Descriptions.Item>
      <Descriptions.Item label="组件与版本" span={3}>
        {business.components.map(component => `${component.id} ${component.versions.join('/')}`).join(' · ') || '—'}
      </Descriptions.Item>
      {business.firstFailure && <Descriptions.Item label="首个失败步骤" span={3}>
        <Space wrap>
          <Typography.Text type="danger">{business.firstFailure.name}</Typography.Text>
          <Typography.Text>{business.firstFailure.componentId} · {business.firstFailure.version}</Typography.Text>
          <Typography.Text type="secondary">{localTime(business.firstFailure.startedAt)}</Typography.Text>
          {business.firstFailure.error?.message && <Typography.Text type="danger">{business.firstFailure.error.message}</Typography.Text>}
          <TraceButton traceId={business.firstFailure.traceId} onOpenTrace={onOpenTrace} label="查看失败 Trace" />
          {onOpenLogs && business.firstFailure.traceId && validTraceId(business.firstFailure.traceId) && (
            <Button size="small" type="link" onClick={() => onOpenLogs({ traceId: business.firstFailure!.traceId, componentId: business.firstFailure!.componentId })}>查看日志</Button>
          )}
          {onInspectDiagnosis && business.firstFailure.traceId && validTraceId(business.firstFailure.traceId) && (
            <Button size="small" type="link" onClick={() => onInspectDiagnosis(business.firstFailure!.traceId!)}>定位问题</Button>
          )}
        </Space>
      </Descriptions.Item>}
      {business.lastSuccess && <Descriptions.Item label="最后成功步骤" span={3}>
        <Space wrap>
          <Typography.Text>{business.lastSuccess.name}</Typography.Text>
          <Typography.Text>{business.lastSuccess.componentId} · {business.lastSuccess.version}</Typography.Text>
          <Typography.Text type="secondary">{localTime(business.lastSuccess.endedAt)}</Typography.Text>
          <TraceButton traceId={business.lastSuccess.traceId} onOpenTrace={onOpenTrace} />
        </Space>
      </Descriptions.Item>}
      {!!business.unmatchedOperations?.length && <Descriptions.Item label="缺失证据的合同操作" span={3}>
        {business.unmatchedOperations.map(operation => `${operation.componentId} · ${operation.name}`).join('；')}
      </Descriptions.Item>}
    </Descriptions>
    {!!business.reachedCheckpoints.length && <Space wrap>
      <Typography.Text strong>检查点</Typography.Text>
      {business.reachedCheckpoints.map(point => <Tag key={JSON.stringify([point.componentId, point.event, point.at])}>
        {point.name} · {point.componentId}
      </Tag>)}
    </Space>}
    {!!business.traceIds.length && <Space wrap>
      <Typography.Text strong>Trace</Typography.Text>
      {business.traceIds.map(traceId => <TraceButton key={traceId} traceId={traceId} onOpenTrace={onOpenTrace} label={traceId.slice(0, 8) + '…'} />)}
    </Space>}
  </Flex>
}

export function FeatureDrilldown({ session, window, summary, featureLabel, initialNodeId, initialComponentId, onOpenTrace, onOpenLogs, onInspectDiagnosis }: Props) {
  const [status, setStatus] = useState('')
  const [nodeId, setNodeId] = useState(initialNodeId ?? '')
  const [componentId, setComponentId] = useState(initialComponentId ?? '')
  const [version, setVersion] = useState('')
  const [nodeDraft, setNodeDraft] = useState(initialNodeId ?? '')
  const [componentDraft, setComponentDraft] = useState(initialComponentId ?? '')
  const [versionDraft, setVersionDraft] = useState('')
  const [failureStage, setFailureStage] = useState<{ componentId: string; name: string }>()
  const [offset, setOffset] = useState(0)
  const limit = 10
  const failureStageComponentId = failureStage?.componentId
  const failureStageName = failureStage?.name
  const read = useCallback((signal: AbortSignal) => {
    const query: FeatureBusinessQuery = {
      featureId: summary.featureId, since: window.since, until: window.until, limit, offset,
      ...(status ? { status: status as FeatureOutcome } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(componentId ? { componentId } : {}),
      ...(version ? { version } : {}),
      ...(failureStageComponentId && failureStageName ? { failureStageComponentId, failureStageName } : {}),
    }
    return readFeatureBusinesses(session, query, signal)
  }, [
    session, window.since, window.until, summary.featureId, status, nodeId, componentId, version,
    failureStageComponentId, failureStageName, offset,
  ])
  useEffect(() => { setOffset(0) }, [summary.featureId, window.since, window.until])
  const { result } = usePageRead(read)
  const applyFilters = () => {
    setNodeId(nodeDraft.trim()); setComponentId(componentDraft.trim()); setVersion(versionDraft.trim()); setOffset(0)
  }
  const toggleStage = (stage: { componentId: string; name: string }) => {
    setFailureStage(current => current && current.componentId === stage.componentId && current.name === stage.name ? undefined : stage)
    setOffset(0)
  }
  return <Flex vertical gap="small" style={{ minWidth: 0 }}>
    <Typography.Text>已完成 {summary.outcomes.completed} · 失败 {summary.outcomes.failed} · 已恢复 {summary.outcomes.recovered} · 待确认 {summary.outcomes.pending} · 未匹配 {summary.outcomes.unmatched}</Typography.Text>
    {summary.failureStages.length > 0 && <Flex wrap gap="small" align="center">
      <Typography.Text strong>失败阶段</Typography.Text>
      {summary.failureStages.map(stage => {
        const active = failureStage?.componentId === stage.componentId && failureStage.name === stage.name
        return <Button key={JSON.stringify([stage.componentId, stage.name])} size="small" type={active ? 'primary' : 'default'}
          onClick={() => toggleStage({ componentId: stage.componentId, name: stage.name })}>
          {stage.componentId} · {stage.name} · {stage.observed}
        </Button>
      })}
    </Flex>}
    {summary.unmatchedStages.length > 0 && <Typography.Text type="secondary">
      未匹配路径缺少证据 · {summary.unmatchedStages.map(stage => `${stage.componentId} · ${stage.name} ×${stage.observed}`).join('；')}
    </Typography.Text>}
    <Flex wrap gap="small" align="center">
      <Select aria-label="按业务结果筛选" options={statusOptions} value={status} style={{ width: 130 }}
        onChange={value => { setStatus(value); setOffset(0) }} />
      <Input allowClear aria-label="按节点筛选业务实例" placeholder="节点 ID" value={nodeDraft} style={{ width: 150 }}
        onChange={event => { setNodeDraft(event.target.value); if (!event.target.value) { setNodeId(''); setOffset(0) } }} onPressEnter={applyFilters} />
      <Input allowClear aria-label="按组件筛选业务实例" placeholder="组件 ID" value={componentDraft} style={{ width: 170 }}
        onChange={event => { setComponentDraft(event.target.value); if (!event.target.value) { setComponentId(''); setOffset(0) } }} onPressEnter={applyFilters} />
      <Input allowClear aria-label="按版本筛选业务实例" placeholder="版本" value={versionDraft} style={{ width: 120 }}
        onChange={event => { setVersionDraft(event.target.value); if (!event.target.value) { setVersion(''); setOffset(0) } }} onPressEnter={applyFilters} />
      <Button onClick={applyFilters}>筛选实例</Button>
    </Flex>
    {!result ? <Spin />
      : result instanceof Error ? <Alert type="error" showIcon title={result.message} />
        : <>
          <Flex wrap align="center" gap="small">
            <Typography.Text strong>{featureLabel} · 业务实例 {result.total} 次</Typography.Text>
            <Tooltip title={result.completeness.reason}><Tag>仅已保留记录</Tag></Tooltip>
            {result.total > limit && result.items.length > 0 && <Typography.Text type="secondary">
              显示 {result.offset + 1}–{result.offset + result.items.length} / {result.total}
            </Typography.Text>}
            {result.truncated && <Tag color="warning">未全部显示</Tag>}
          </Flex>
          <Table<BusinessAnalysis> size="small" rowKey={row => JSON.stringify([row.businessId, row.identityKind, row.startedAt])}
            dataSource={result.items} tableLayout="fixed" scroll={{ x: 860 }}
            locale={{ emptyText: '当前筛选条件下没有业务实例' }}
            pagination={{ current: Math.floor(offset / limit) + 1, pageSize: limit, total: result.total, showSizeChanger: false,
              hideOnSinglePage: result.total <= limit, onChange: page => setOffset((page - 1) * limit) }}
            expandable={{ expandedRowRender: business => <BusinessDetail business={business} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} onInspectDiagnosis={onInspectDiagnosis} summary={summary} /> }}
            columns={[
              { title: '时间', width: 165, render: (_, row) => localTime(row.startedAt) },
              { title: '节点', width: 130, ellipsis: true, render: (_, row) => row.nodeIds.join('、') },
              { title: '组件 / 版本', ellipsis: true, render: (_, row) => row.components.map(component => `${component.id}@${component.versions.join('/')}`).join(' · ') },
              { title: '结果', width: 86, render: (_, row) => <Tag color={outcomeColors[row.status]}>{outcomeLabels[row.status]}</Tag> },
              { title: '耗时', width: 86, align: 'right', render: (_, row) => `${Math.max(0, Date.parse(row.endedAt) - Date.parse(row.startedAt))} ms` },
              { title: '证据', width: 110, render: (_, row) => <TraceButton traceId={row.firstFailure?.traceId ?? row.lastSuccess?.traceId ?? row.traceIds[0]} onOpenTrace={onOpenTrace} /> },
            ]} />
        </>}
  </Flex>
}
