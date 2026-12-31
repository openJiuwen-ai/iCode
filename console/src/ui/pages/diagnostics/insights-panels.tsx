// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Flex, Grid, Space, Spin, Table, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import type { ObservabilityAlert, ObservabilityAlertEnvelope } from '../../../../../observability/diagnostics/contracts/alerts-and-tools.js'
import { evaluateObservabilityAlerts, readConfirmedAlerts } from '../../data/observability.js'
import { useDiagnosticRead } from './live-read.js'
import type { SessionController } from '../../shell/session.js'

const localTime = (at: string | null | undefined) => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—'

const ruleLabels: Record<ObservabilityAlert['rule'], string> = {
  entry_slo_breach: '会话打开未达标',
  entry_evidence_gap: '会话入口证据不完整',
  feature_completion_drop: '功能完成率下降',
  release_regression: '版本质量回退',
  concentrated_fault: '集中故障',
  agent_stalled: 'Agent 疑似停滞',
  telemetry_loss: '遥测丢失',
  incomplete_evidence: '证据不完整',
  resource_anomaly: '资源异常',
}

const deliveryLabels = {
  disabled: '未配置通知', pending: '待投递', delivered: '接收器已确认', failed: '投递失败', unknown: '投递状态未知',
}

export function useConfirmedAlerts(session: Pick<SessionController, 'request'>, enabled: boolean) {
  const read = useCallback((signal: AbortSignal) => readConfirmedAlerts(session, signal), [session])
  return useDiagnosticRead(read, enabled ? 10_000 : null)
}

export function AlertStatusSummary({ result, onOpenTrace }: {
  result?: ObservabilityAlertEnvelope | Error
  onOpenTrace(traceId: string): void
}) {
  if (!result) return <Spin size="small" />
  if (result instanceof Error) return <Alert type="warning" showIcon title={`正式告警更新中断 · ${result.message}`} />
  const current = result.entryWindows?.at(-1)
  const gap = result.entryReplayGap
  const interval = result.config.evaluateIntervalMs
  const stale = !result.lastEvaluatedAt || Date.parse(result.observedAt) - Date.parse(result.lastEvaluatedAt) > interval + 30_000
  const missing = Object.values(result.completeness).some(domain => !domain.complete)
  const stalled = result.alerts.filter(row => row.rule === 'agent_stalled' && row.status === 'firing').length
  return <Flex vertical gap="small">
    <Space wrap size="small">
      <Tag color={result.activeCount ? 'error' : 'default'}>正式告警 {result.activeCount}</Tag>
      {stalled > 0 && <Tag color="warning">疑似停滞 {stalled}</Tag>}
      {!interval && <Tag color="warning">自动评估已关闭</Tag>}
      {stale && <Tag color="warning">{result.lastEvaluatedAt ? '评估已过期' : '尚未评估'}</Tag>}
      {missing && result.lastEvaluatedAt && <Tag color="warning">证据不完整</Tag>}
      {result.lastEvaluatedAt && <Typography.Text type="secondary">评估于 {localTime(result.lastEvaluatedAt)}</Typography.Text>}
    </Space>
    {gap && <Alert type="warning" showIcon title={`入口窗口未能补算 · ${localTime(new Date(gap.startMs).toISOString())} 至 ${localTime(new Date(gap.endMs).toISOString())}`} />}
    {current && <Space wrap size="small">
      <Typography.Text strong>协作任务打开会话</Typography.Text>
      <Typography.Text type="secondary">{localTime(new Date(current.endMs).toISOString())} 前 15 分钟</Typography.Text>
      {current.verdict === 'unverified' ? <>
        {current.valid < 100 && <Tag>样本不足 {current.valid}/100</Tag>}
        {current.gaps.some(reason => reason !== 'too-few-intents') && <Tag color="warning">入口证据不足</Tag>}
      </> : <Tag color={current.verdict === 'met' ? 'success' : 'error'}>{current.verdict === 'met' ? '达标' : '未达标'}</Tag>}
      {current.valid > 0 && <Typography.Text>按时打开 {current.onTime}/{current.valid}</Typography.Text>}
      {current.slow > 0 && <Typography.Text type="warning">其中超过 30 秒 {current.slow}</Typography.Text>}
      {current.results.opened > current.onTime && <Typography.Text type="warning">逾期打开 {current.results.opened - current.onTime}</Typography.Text>}
      {current.results.failed > 0 && <Typography.Text type="danger">失败 {current.results.failed}</Typography.Text>}
      {current.results.waiting + current.results.pending + current.results.setup > 0 &&
        <Typography.Text>等待 {current.results.waiting + current.results.pending + current.results.setup}</Typography.Text>}
      {current.results.unknown > 0 && <Typography.Text>未知 {current.results.unknown}</Typography.Text>}
      {current.sample && <Button type="link" size="small" onClick={() => onOpenTrace(current.sample!.traceId)}>受阻 Trace</Button>}
    </Space>}
  </Flex>
}

export function ObservabilityAlertsPanel({ session, alertsState, onOpenTrace, onOpenDiagnosis }: {
  session: Pick<SessionController, 'request'>
  onOpenTrace(traceId: string): void
  alertsState: ReturnType<typeof useConfirmedAlerts>
  onOpenDiagnosis?(id: string): void
}) {
  const wide = Grid.useBreakpoint().lg
  const [evaluating, setEvaluating] = useState(false)
  const [evaluateError, setEvaluateError] = useState<string | undefined>()

  const handleRefresh = useCallback(() => {
    setEvaluateError(undefined)
    alertsState.refresh()
  }, [alertsState])

  const handleEvaluate = useCallback(async () => {
    setEvaluating(true)
    setEvaluateError(undefined)
    try {
      await evaluateObservabilityAlerts(session)
      alertsState.refresh()
    } catch (error) {
      setEvaluateError(error instanceof Error ? error.message : '主动告警评估失败')
    } finally {
      setEvaluating(false)
    }
  }, [session, alertsState])

  const envelope = alertsState.result instanceof Error ? undefined : alertsState.result
  const evidenceLinks = (row: ObservabilityAlert) => (
    <Space size={4}>
      {row.evidence.traceId && /^[a-f0-9]{32}$/i.test(row.evidence.traceId) && (
        <Button size="small" type="link" onClick={() => onOpenTrace(row.evidence.traceId!)}>Trace</Button>
      )}
      {row.evidence.fingerprint && onOpenDiagnosis && row.evidence.traceId && (
        <Button size="small" type="link" onClick={() => onOpenDiagnosis(row.evidence.traceId!)}>问题</Button>
      )}
    </Space>
  )
  const incompleteDomains = envelope
    ? [...new Set(Object.values(envelope.completeness).filter(domain => !domain.complete).flatMap(domain => domain.reasons))]
    : []

  return (
    <Flex vertical gap="middle">
      <Flex justify="space-between" align="center" wrap gap="small">
        <Space wrap>
          <Typography.Text strong>告警记录</Typography.Text>
          {envelope && envelope.resolvedCount > 0 && <Tag>已解除 {envelope.resolvedCount}</Tag>}
        </Space>
        <Space size="small">
          <Button size="small" type="primary" loading={evaluating} onClick={() => void handleEvaluate()}>立即评估</Button>
          <Button size="small" onClick={handleRefresh}>刷新</Button>
        </Space>
      </Flex>

      {evaluateError && <Alert type="error" showIcon title={evaluateError} />}

      {incompleteDomains.length > 0 && (
        <Alert type="warning" showIcon title={`部分证据域不完整（${incompleteDomains.map(reason => reason === 'observation-storage-gap' ? '存储缺证' : reason === 'evaluation-unavailable' ? '等待评估' : reason).join('、')}），请核对受影响的告警与采集范围`} />
      )}

      {!envelope && !alertsState.result ? <Spin />
        : !envelope && alertsState.result instanceof Error ? <Alert type="error" showIcon title={alertsState.result.message} />
          : (
            <Table<ObservabilityAlert>
              size="small" tableLayout="fixed"
              rowKey="id"
              dataSource={envelope!.alerts}
              pagination={{ pageSize: 10, hideOnSinglePage: true, showSizeChanger: false }}
              locale={{ emptyText: '当前无触发或历史告警' }}
              columns={[
                {
                  title: '状态', width: wide ? 92 : 70,
                  render: (_, row) => <Tag color={row.status === 'firing' ? (row.severity === 'critical' ? 'error' : 'warning') : 'default'}>
                    {row.status === 'firing' ? (row.severity === 'critical' ? '严重' : '告警') : '已解除'}
                  </Tag>,
                },
                { title: '类型', width: 152, hidden: !wide, render: (_, row) => ruleLabels[row.rule] },
                {
                  title: '摘要',
                  render: (_, row) => (
                    <Flex vertical style={{ overflowWrap: 'anywhere' }}>
                      <Space wrap><Typography.Text strong>{row.title}</Typography.Text>
                        <Tag color={row.delivery === 'failed' ? 'error' : 'default'}>{deliveryLabels[row.delivery ?? 'unknown']}</Tag>
                      </Space>
                      <Typography.Text type="secondary">{row.detail}</Typography.Text>
                      {row.evidence.nodeIds?.length ? <Typography.Text type="secondary" ellipsis={{ tooltip: true }}>
                        关联节点 · {(row.evidence.affectedNodeIds ?? row.evidence.nodeIds).join('、')}
                      </Typography.Text> : null}
                      {!wide && (
                        <Space size="small" wrap>
                          <Typography.Text>{localTime(row.lastTriggeredAt)} · {row.occurrences} 次</Typography.Text>
                          {evidenceLinks(row)}
                        </Space>
                      )}
                    </Flex>
                  ),
                },
                { title: '次数', width: 70, hidden: !wide, dataIndex: 'occurrences' },
                { title: '最近触发', width: 168, hidden: !wide, render: (_, row) => localTime(row.lastTriggeredAt) },
                { title: '证据', width: 130, hidden: !wide, render: (_, row) => evidenceLinks(row) },
              ]}
            />
          )}
    </Flex>
  )
}
