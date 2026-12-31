// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Drawer, Flex, Pagination, Radio, Select, Space, Spin, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import type { AgentExecutionLifecycle, AgentExecutionLifecycleReport, AgentExecutionPhaseView } from '../../../../contracts/agent-inventory.js'
import type { AgentExecutionState } from '../../../../../framework/shared/plugin-contracts/agent-lifecycle.js'
import { readAgentLifecycle } from '../../data/agent-inventory.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'
import { time } from './execution-details.js'

type Props = {
  session: Pick<SessionController, 'request'>
  nodeId?: string
  componentId?: string
  onOpenTrace(id: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
}

type WindowRange = '30m' | '1h' | '6h' | '24h'
const rangeMs: Record<WindowRange, number> = {
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
}
const rangeOptions: Array<{ value: WindowRange; label: string }> = [
  { value: '30m', label: '30 分钟' },
  { value: '1h', label: '1 小时' },
  { value: '6h', label: '6 小时' },
  { value: '24h', label: '24 小时' },
]

const stateLabels: Record<AgentExecutionState, string> = {
  preparing: '准备中', running: '执行中', waiting_user: '等待用户', suspected_stalled: '疑似停滞',
  failed: '执行失败', completed: '已完成', recovered: '已恢复', unknown: '状态未知',
}
const stateColors: Record<AgentExecutionState, string> = {
  preparing: 'default', running: 'processing', waiting_user: 'warning', suspected_stalled: 'volcano',
  failed: 'error', completed: 'success', recovered: 'cyan', unknown: 'default',
}
const stateFilterOptions = [
  { value: '', label: '全部状态' },
  ...(Object.entries(stateLabels) as Array<[AgentExecutionState, string]>).map(([value, label]) => ({ value, label })),
]
const phaseLabels: Record<AgentExecutionPhaseView['name'], string> = {
  request: '收到业务请求', authorize: '校验身份与权限', discover_instance: '发现 Agent 实例', prepare_workspace: '准备工作区',
  prepare_resources: '准备 Skill / MCP', build_context: '构建业务上下文', session_open: '创建或恢复原生会话',
  send_task: '发送任务', agent_run: 'Agent 执行', submit_result: '结果提交', confirm_business: '业务确认完成',
}
const durationLabel = (summary: { p50: number; p95: number } | null) => summary
  ? `P50 ${summary.p50}ms · P95 ${summary.p95}ms` : '暂无样本'
const phaseSymbol = (phase: AgentExecutionPhaseView) => phase.status === 'failed' ? '✗'
  : phase.status === 'completed' ? '✓' : phase.status === 'waiting' ? '…' : phase.status === 'unknown' ? '?' : '·'

function PhaseTimeline({ execution, onOpenTrace, onOpenLogs }: {
  execution: AgentExecutionLifecycle
  onOpenTrace(id: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
}) {
  const traceId = execution.evidence.traceIds.find(id => /^[a-f0-9]{32}$/i.test(id))
  return <Flex vertical gap={4}>
    {execution.phases.map((phase, index) => <Flex key={`${phase.name}-${index}`} wrap gap="small" align="center">
      <Typography.Text type={phase.status === 'failed' ? 'danger' : phase.status === 'completed' ? 'success' : phase.status === 'waiting' ? 'warning' : phase.status === 'unknown' ? 'warning' : 'secondary'}
        style={{ width: 16 }}>{phaseSymbol(phase)}</Typography.Text>
      <Typography.Text style={{ minWidth: 142 }}>{phaseLabels[phase.name]}</Typography.Text>
      {phase.durationMs !== undefined && <Typography.Text type="secondary">{phase.durationMs}ms</Typography.Text>}
      {phase.status === 'running' && <Tag color="processing">进行中</Tag>}
      {phase.status === 'waiting' && <Tag color="warning">等待中</Tag>}
      {phase.status === 'unknown' && <Tag>结果未知</Tag>}
      {phase.errorCategory && <Tag color="error">{phase.errorCategory}</Tag>}
      {phase.retries > 0 && <Tag>重试 {phase.retries}</Tag>}
      {phase.recovery && <Tag color="cyan">{phase.recovery}</Tag>}
      {phase.traceIds.map(id => /^[a-f0-9]{32}$/i.test(id)
        ? <Button key={id} size="small" type="link" onClick={() => onOpenTrace(id)}>{id.slice(0, 8)}…</Button>
        : null)}
    </Flex>)}
    {traceId && <Space wrap size="small">
      <Typography.Text type="secondary">关联证据</Typography.Text>
      {execution.evidence.traceIds.slice(0, 3).map(id => <Button key={id} size="small" onClick={() => onOpenTrace(id)}>Trace {id.slice(0, 8)}</Button>)}
      {onOpenLogs && <Button size="small" onClick={() => onOpenLogs({ traceId, componentId: execution.componentIds[0] })}>查看日志</Button>}
    </Space>}
  </Flex>
}

function MetricsSummary({ report }: { report: AgentExecutionLifecycleReport }) {
  const { metrics } = report
  return <Flex vertical gap={4}>
    <Space wrap>
      <Typography.Text strong>执行质量 · 近 {Math.round(report.retentionMs / 60_000)} 分钟</Typography.Text>
      <Tag>共 {metrics.total} 次</Tag>
      {metrics.failures > 0 && <Tag color="error">失败 {metrics.failures}</Tag>}
      {metrics.recoveries > 0 && <Tag color="cyan">恢复 {metrics.recoveries}</Tag>}
      {metrics.waitingUser > 0 && <Tag color="warning">等待用户 {metrics.waitingUser}</Tag>}
      {metrics.suspectedStalled > 0 && <Tag color="volcano">疑似停滞 {metrics.suspectedStalled}</Tag>}
    </Space>
    <Space wrap size={16}>
      <Typography.Text type="secondary">会话创建 {durationLabel(metrics.sessionCreationMs)}</Typography.Text>
      <Typography.Text type="secondary">首次响应 {durationLabel(metrics.firstResponseMs)}</Typography.Text>
      <Typography.Text type="secondary">任务执行 {durationLabel(metrics.taskExecutionMs)}</Typography.Text>
      {metrics.resourcePeak && <Typography.Text type="secondary">
        资源峰值 {(metrics.resourcePeak.rssBytes / 1048576).toFixed(1)} MiB · {metrics.resourcePeak.cpuMs} ms
      </Typography.Text>}
      {metrics.totalTokens !== undefined && <Typography.Text type="secondary">{metrics.totalTokens} Tokens</Typography.Text>}
    </Space>
  </Flex>
}

function LifecycleCard({ execution, onOpenTrace, onOpenLogs }: {
  execution: AgentExecutionLifecycle
  onOpenTrace(id: string): void
  onOpenLogs?(scope: { traceId?: string; componentId?: string }): void
}) {
  return <Card size="small" title={<Space wrap>
    <Tag color={stateColors[execution.state]}>{stateLabels[execution.state]}</Tag>
    {execution.mode && <Tag>{execution.mode === 'collaboration' ? '协作任务' : '交互会话'}</Tag>}
    {execution.nodeIds.length > 1 && <Tag color="blue">跨节点 · {execution.nodeIds.length}</Tag>}
    <Typography.Text copyable>{execution.executionId}</Typography.Text>
  </Space>} extra={<Typography.Text type="secondary">{time(execution.startedAt)} · {execution.elapsedMs} ms</Typography.Text>}>
    <Flex vertical gap="small">
      <Space wrap size={8}>
        {execution.nodeIds.length > 0 && <Typography.Text type="secondary">节点 {execution.nodeIds.join(' → ')}</Typography.Text>}
        {execution.componentIds.length > 0 && <Typography.Text type="secondary">组件 {execution.componentIds.join(' · ')}</Typography.Text>}
        {execution.identities.operationKeys.length > 0 && <Typography.Text type="secondary">
          会话 {execution.identities.operationKeys[0]!.slice(0, 12)}
        </Typography.Text>}
      </Space>
      {execution.stalled && <Alert type="warning" showIcon title={`疑似停滞 · 已 ${Math.round((execution.stalledMs ?? 0) / 1000)} 秒无有效进度`} />}
      <PhaseTimeline execution={execution} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} />
      {execution.evidence.missingEvidence.length > 0 && <Typography.Text type="warning">
        证据不完整 · {execution.evidence.missingEvidence.join('；')}
      </Typography.Text>}
    </Flex>
  </Card>
}

export function ExecutionLifecycleSection({ session, nodeId, componentId, onOpenTrace, onOpenLogs }: Props) {
  const [range, setRange] = useState<WindowRange>('30m')
  const [stateFilter, setStateFilter] = useState<string>('')
  const [offset, setOffset] = useState(0)
  const limit = 20

  const selectRange = (next: WindowRange) => {
    setRange(next)
    setOffset(0)
  }

  const read = useCallback((signal: AbortSignal) => {
    const nowMs = Date.now()
    const since = new Date(nowMs - rangeMs[range]).toISOString()
    const until = new Date(nowMs).toISOString()
    return readAgentLifecycle(session, {
      ...(nodeId ? { nodeId, crossNode: true } : { crossNode: true }),
      ...(componentId ? { componentId } : {}),
      ...(stateFilter ? { state: stateFilter as AgentExecutionState } : {}),
      since,
      until,
      limit,
      offset,
    }, signal)
  }, [session, nodeId, componentId, range, stateFilter, offset])

  const { result, refresh } = usePageRead(read)
  return <Flex vertical gap="small">
    <Flex wrap justify="space-between" align="center" gap="small">
      <Space wrap size={8}>
        <Radio.Group size="small" optionType="button" value={range} options={rangeOptions} onChange={e => selectRange(e.target.value)} />
        <Select size="small" aria-label="按执行状态筛选" style={{ width: 120 }} value={stateFilter} options={stateFilterOptions}
          onChange={value => { setStateFilter(value); setOffset(0) }} />
      </Space>
      <Button size="small" onClick={refresh}>刷新</Button>
    </Flex>
    {!result ? <Spin />
      : result instanceof Error ? <Alert type="error" showIcon title={result.message} action={<Button onClick={refresh}>重试</Button>} />
        : <>
          <MetricsSummary report={result} />
          {result.evidenceTruncated && <Alert type="warning" showIcon title="观测记录超出单次扫描上限，仅展示最新部分" />}
          {result.invalid > 0 && <Alert type="warning" title={`${result.invalid} 条执行证据格式异常`} />}
          {!result.executions.length && <Typography.Text type="secondary">暂无执行生命周期记录</Typography.Text>}
          {result.executions.map(execution => <LifecycleCard key={execution.executionId} execution={execution} onOpenTrace={onOpenTrace} onOpenLogs={onOpenLogs} />)}
          {result.total > limit && (
            <Pagination size="small" current={Math.floor(offset / limit) + 1} pageSize={limit} total={result.total}
              showSizeChanger={false} onChange={page => setOffset((page - 1) * limit)} />
          )}
        </>}
  </Flex>
}

export function LifecycleButton(props: Props & { label?: string }) {
  const [open, setOpen] = useState(false)
  const title = props.nodeId
    ? `${props.componentId ?? '全部组件'} · 执行生命周期`
    : '全网 Agent 执行生命周期（跨节点）'
  return <>
    <Button size="small" onClick={() => setOpen(true)}>{props.label ?? '执行生命周期'}</Button>
    <Drawer title={title} size={780} open={open} onClose={() => setOpen(false)}>
      {open && <ExecutionLifecycleSection
        session={props.session}
        nodeId={props.nodeId}
        componentId={props.componentId}
        onOpenTrace={id => { setOpen(false); props.onOpenTrace(id) }}
        onOpenLogs={props.onOpenLogs ? scope => { setOpen(false); props.onOpenLogs!(scope) } : undefined}
      />}
    </Drawer>
  </>
}
