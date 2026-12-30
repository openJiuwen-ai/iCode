// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Button, Card, Empty, Space, Spin, Tag, Tooltip, Typography } from 'antd'
import { useEffect, useState } from 'react'
import type { AppliedClientUpdates } from '../../../../../operations/applications/deployment/contracts/client-update.js'
import type { EvidenceOperation, EvidenceOperationEnvelope, EvidenceProblem, EvidenceProblemEnvelope } from '../../../../../observability/telemetry/contracts/evidence.js'
import { createClientUpdatesApi } from '../../data/client-updates.js'
import { createEvidenceApi, type EvidenceFilter } from '../../data/evidence.js'
import type { EvidenceSession } from '../diagnostics/evidence.js'

type Read<T> = { status: 'loading' } | { status: 'error' } | { status: 'ready'; value: T }
interface TimelineSources {
  problems: Read<EvidenceProblemEnvelope>
  operations: Read<EvidenceOperationEnvelope>
  changes: Read<AppliedClientUpdates>
}

const loading: TimelineSources = { problems: { status: 'loading' }, operations: { status: 'loading' }, changes: { status: 'loading' } }
const emptyLabels = {
  problems: '未观察到问题',
  operations: '未观察到操作',
  changes: '活跃请求中未观察到生效变更',
}
const sourceLabels = { problems: '问题证据', operations: '操作证据', changes: '版本变更' }
const operationLabels = {
  completed: '操作完成', failed: '操作失败', recovered: '操作恢复', 'pending-confirmation': '操作缺少完成证据',
}

type TimelineEntry =
  | { type: 'problem'; id: string; at: string; problem: EvidenceProblem; traceIds: readonly string[] }
  | { type: 'operation'; id: string; at: string; operation: EvidenceOperation }
  | { type: 'change'; id: string; at: string; change: AppliedClientUpdates['items'][number] }

function timelineEntries(problems: readonly EvidenceProblem[], operations: readonly EvidenceOperation[], changes: AppliedClientUpdates['items']): TimelineEntry[] {
  const byOperation = new Map(operations.map(operation => [operation.operationId, operation]))
  const entries: TimelineEntry[] = [
    ...problems.map((problem): TimelineEntry => {
      const opTraces = byOperation.get(problem.latestOperationId)?.traceIds
      return {
        type: 'problem', id: problem.fingerprint, at: problem.firstSeenAt, problem,
        traceIds: opTraces?.length ? opTraces : problem.latestTraceId ? [problem.latestTraceId] : [],
      }
    }),
    ...operations.map((operation): TimelineEntry => ({
      type: 'operation', id: operation.operationId,
      at: operation.status === 'failed' && operation.firstFailure ? operation.firstFailure.startedAt : operation.startedAt,
      operation,
    })),
    ...changes.map((change): TimelineEntry => ({ type: 'change', id: change.requestId, at: change.appliedAt, change })),
  ]
  return entries.sort((left, right) => Date.parse(right.at) - Date.parse(left.at) || left.type.localeCompare(right.type) || left.id.localeCompare(right.id))
}
const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function EntryDetails({ entry, onTrace }: { entry: TimelineEntry; onTrace: (traceId: string) => void }) {
  if (entry.type === 'problem') {
    const { problem, traceIds } = entry
    return <>
      <Space wrap><Tag color={problem.status === 'open' ? 'error' : 'success'}>{problem.status === 'open' ? '问题未恢复' : '问题已恢复'}</Tag>
        <Typography.Text strong>{problem.name}</Typography.Text><Typography.Text type="secondary">{problem.componentId} · {problem.count} 次</Typography.Text></Space>
      <Typography.Text className="control-timeline-detail">{problem.error}</Typography.Text>
      <Space wrap size={4}>
        {traceIds.map(traceId => <Button key={traceId} size="small" title={traceId} onClick={() => onTrace(traceId)}>打开关联 Trace</Button>)}
        {!traceIds.length ? <Typography.Text type="secondary">缺少关联 Trace</Typography.Text> : null}
      </Space>
    </>
  }
  if (entry.type === 'operation') {
    const operation = entry.operation
    return <>
      <Space wrap><Tag color={operation.status === 'failed' ? 'error' : operation.status === 'pending-confirmation' ? 'warning' : undefined}>
        {operationLabels[operation.status]}</Tag><Typography.Text strong>{operation.firstFailure?.name ?? operation.lastSuccess?.name ?? '操作'}</Typography.Text>
        <Typography.Text type="secondary">{operation.components.map(component => component.id + '@' + component.version).join('、')}</Typography.Text></Space>
      {operation.firstFailure?.error ? <Typography.Text className="control-timeline-detail">{operation.firstFailure.error.message}</Typography.Text> : null}
      <Space wrap size={4}>
        {operation.traceIds.map(traceId => <Button key={traceId} size="small" title={traceId} onClick={() => onTrace(traceId)}>打开 Trace {traceId.slice(0, 12)}…</Button>)}
        {!operation.traceIds.length ? <Typography.Text type="secondary">缺少关联 Trace</Typography.Text> : null}
      </Space>
    </>
  }
  return <Space wrap><Tooltip title="时间来自设备生效回执。该变更与诊断证据按时间并列，尚未建立因果关联。">
    <Tag color="blue">同期版本变更</Tag></Tooltip>
    <Typography.Text strong>{entry.change.targets.map(target => target.componentId + '@' + target.version).join('、')}</Typography.Text>
  </Space>
}

export function useDiagnosisSources(nodeId: string, filter: EvidenceFilter, session: EvidenceSession) {
  const [readScope, setReadScope] = useState({ nodeId, filter, sources: loading })
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    setReadScope({ nodeId, filter, sources: loading })
    const evidence = createEvidenceApi(session)
    function read<K extends keyof TimelineSources, T>(key: K, request: Promise<T>, ready: (value: T) => TimelineSources[K]) {
      void request.then(value => {
        if (!abort.signal.aborted) setReadScope(current => ({ ...current, sources: { ...current.sources, [key]: ready(value) } }))
      }, () => {
        if (!abort.signal.aborted) setReadScope(current => ({ ...current, sources: { ...current.sources, [key]: { status: 'error' } } }))
      })
    }
    read('problems', evidence.problems(nodeId, abort.signal, filter), value => ({ status: 'ready', value }))
    read('operations', evidence.operations(nodeId, abort.signal, { ...filter, order: 'diagnosis' }), value => ({ status: 'ready', value }))
    read('changes', createClientUpdatesApi(session).applied({ nodeId, ...filter }, abort.signal), value => ({ status: 'ready', value }))
    return () => abort.abort()
  }, [filter, nodeId, refresh, session])

  const sources = readScope.nodeId === nodeId && readScope.filter === filter ? readScope.sources : loading
  return { sources, reload: () => setRefresh(value => value + 1) }
}

export function DiagnosisTimeline({ sources, reload, issueComponents, hasAbnormal, onTrace }: {
  sources: TimelineSources
  reload: () => void
  issueComponents?: ReadonlySet<string>
  hasAbnormal: boolean
  onTrace: (traceId: string) => void
}) {
  const [showRoutine, setShowRoutine] = useState(false)
  const { problems, operations, changes } = sources
  const inIssue = (componentId: string) => !issueComponents || issueComponents.has(componentId)
  const visibleProblems = problems.status === 'ready' ? problems.value.items.filter(item => inIssue(item.componentId)) : []
  const relatedOperations = new Set(visibleProblems.map(item => item.latestOperationId))
  const visibleOperations = operations.status === 'ready' ? operations.value.items.filter(item =>
    !issueComponents || relatedOperations.has(item.operationId) || item.components.some(component => inIssue(component.id))) : []
  const visibleChanges = changes.status === 'ready' ? changes.value.items
    .map(item => ({ ...item, targets: item.targets.filter(target => inIssue(target.componentId)) }))
    .filter(item => item.targets.length > 0) : []
  const routine = (entry: TimelineEntry) => entry.type === 'operation' && entry.operation.status === 'completed'
    && !relatedOperations.has(entry.operation.operationId)
  const entries = timelineEntries(visibleProblems, visibleOperations, visibleChanges)
  const routineCount = entries.filter(routine).length
  const timeline = showRoutine ? entries : entries.filter(entry => !routine(entry))
  const visibleCounts = { problems: visibleProblems.length, operations: visibleOperations.length, changes: visibleChanges.length }
  const queryIncomplete = Object.values(sources).some(source => source.status !== 'ready')
  const isLoading = Object.values(sources).some(source => source.status === 'loading')
  return <Card size="small" title="诊断时间线" extra={<Button size="small" onClick={reload}>刷新证据</Button>}>
    <Space direction="vertical" size={12} className="control-diagnosis-timeline">
      <Space wrap size={4} role="group" aria-label="证据来源">
        {(Object.keys(sourceLabels) as Array<keyof TimelineSources>).map(key => {
          const source = sources[key]
          if (source.status === 'loading') return <Tag key={key}>{sourceLabels[key]} <Spin size="small" /></Tag>
          if (source.status === 'error') return <Tag key={key} color="error">{sourceLabels[key]}查询失败</Tag>
          if (source.value.truncated) return <Tag key={key} color="warning">{sourceLabels[key]}已截断</Tag>
          return <Tag key={key}>{visibleCounts[key] ? sourceLabels[key] + ' ' + visibleCounts[key]
            : key === 'problems' && hasAbnormal ? '未返回问题证据' : emptyLabels[key]}</Tag>
        })}
        {changes.status === 'ready' ? <Tooltip trigger={['hover', 'focus']} title="覆盖 Control 活跃请求中的设备生效回执。">
          <Tag tabIndex={0}>版本覆盖有限</Tag></Tooltip> : null}
      </Space>
      {routineCount ? <Button size="small" aria-expanded={showRoutine} onClick={() => setShowRoutine(value => !value)}>
        {showRoutine ? '折叠常规操作' : '显示 ' + routineCount + ' 条常规操作'}
      </Button> : null}
      {timeline.length ? <ol className="control-timeline-list" role="list" aria-label="按时间排列的诊断证据">
        {timeline.map(entry => <li className="control-timeline-entry" key={entry.type + '/' + entry.id}>
          <time dateTime={entry.at} title={entry.type === 'problem' ? '首次观测 ' + entry.at : entry.at}>{time.format(Date.parse(entry.at))}</time>
          <div className="control-timeline-content"><EntryDetails entry={entry} onTrace={onTrace} /></div>
        </li>)}
      </ol> : !isLoading ? <Empty description={queryIncomplete ? '未能读取完整时间线' : routineCount && !Object.values(sources).some(source => source.status === 'ready' && source.value.truncated)
        ? '所选范围内只有常规操作' : '所选范围的已返回记录中没有优先证据'} /> : null}
    </Space>
  </Card>
}
