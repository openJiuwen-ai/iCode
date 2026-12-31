// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Descriptions, Flex, Space, Spin, Tag, Tooltip, Typography } from 'antd'
import { useCallback } from 'react'
import type { ObservationHealthView } from '../../../../../observability/diagnostics/contracts/observation-health.js'
import { readObservationHealth } from '../../data/observability.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'

const localTime = (at: string | null | undefined) => at ? new Date(at).toLocaleString('zh-CN', { hour12: false }) : '—'
const count = (value: number | undefined) => (value ?? 0).toLocaleString('zh-CN')
const percent = (value: number | null) => value === null ? '待确认' : (value * 100).toFixed(1) + '%'
const bytes = (value: number) => {
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(2)} GiB`
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MiB`
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KiB`
  return `${value} B`
}
const duration = (ms: number) => ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`

function Metric({ label, value, tone, hint }: { label: string; value: string; tone?: 'danger' | 'warning' | 'success'; hint?: string }) {
  const content = <Flex vertical gap={2}>
    <Typography.Text type="secondary">{label}</Typography.Text>
    <Typography.Text strong type={tone === 'danger' ? 'danger' : tone === 'warning' ? 'warning' : tone === 'success' ? 'success' : undefined}>{value}</Typography.Text>
  </Flex>
  return hint ? <Tooltip title={hint}>{content}</Tooltip> : content
}

function HealthDetails({ view }: { view: ObservationHealthView }) {
  const storage = view.observationStorage
  const archive = view.archive
  const confirmation = view.businessConfirmation
  const telemetry = view.telemetry
  const service = view.service
  return <Flex vertical gap="middle">
    {view.issues.length
      ? <Flex vertical gap="small">{view.issues.map(issue => <Alert key={issue.code} type={issue.severity === 'critical' ? 'error' : 'warning'} showIcon title={issue.summary} />)}</Flex>
      : <Alert type="success" showIcon title="未发现观测链路异常" />}
    <Descriptions size="small" column={{ xs: 1, sm: 2, lg: 3 }} bordered>
      <Descriptions.Item label="最新可用证据">{localTime(view.latestEvidenceAt)}</Descriptions.Item>
      <Descriptions.Item label="业务结果确认率">
        {confirmation.available
          ? confirmation.observed
            ? <Space size={4} wrap>
              <span>{percent(confirmation.confirmationRate)}</span>
              <Typography.Text type="secondary">{`${confirmation.confirmed}/${confirmation.observed} 已确认`}</Typography.Text>
              {confirmation.confirmationRate !== null && confirmation.confirmationRate < 0.95 && <Tag color="warning">依据不足</Tag>}
            </Space>
            : '暂无样本'
          : <Typography.Text type="warning">{confirmation.reason}</Typography.Text>}
      </Descriptions.Item>
      <Descriptions.Item label="历史统计">
        {view.history.available
          ? <Space size={4} wrap>
            <span>{localTime(view.history.refreshedAt)}</span>
            {view.history.gaps.length > 0 && <Tag color="warning">{`${view.history.gaps.length} 段缺口`}</Tag>}
          </Space>
          : <Typography.Text type="danger">{view.history.unavailableReason ?? '不可用'}</Typography.Text>}
      </Descriptions.Item>
      <Descriptions.Item label="节点上报">
        <Space size={4} wrap>
          <Tag color="success">{`接受 ${count(view.nodeOtlpIngress.accepted)}`}</Tag>
          <Tag color={view.nodeOtlpIngress.limited ? 'warning' : 'default'}>{`限流 ${count(view.nodeOtlpIngress.limited)}`}</Tag>
          <Tag color={view.nodeOtlpIngress.rejected ? 'error' : 'default'}>{`拒绝 ${count(view.nodeOtlpIngress.rejected)}`}</Tag>
        </Space>
      </Descriptions.Item>
      <Descriptions.Item label="Control 遥测">
        <Space size={4} wrap>
          <span>{`已发送 ${count(telemetry.delivered)}`}</span>
          <Typography.Text type={telemetry.dropped + telemetry.failed + telemetry.timedOut > 0 ? 'danger' : 'secondary'}>
            {`丢弃 ${count(telemetry.dropped)} · 失败 ${count(telemetry.failed)} · 超时 ${count(telemetry.timedOut)}`}
          </Typography.Text>
          <Typography.Text type="secondary">{`队列 ${count(telemetry.queued)} · 在途 ${count(telemetry.inFlight)}`}</Typography.Text>
        </Space>
      </Descriptions.Item>
      <Descriptions.Item label="查询超限">
        <Space size={4} wrap>
          <span>{`预算拒绝 ${count(view.queryLimits.budgetRejected)}`}</span>
          <span>{`繁忙 ${count(view.queryLimits.busy)}`}</span>
          {view.queryLimits.lastRejectedAt && <Typography.Text type="secondary">{localTime(view.queryLimits.lastRejectedAt)}</Typography.Text>}
        </Space>
      </Descriptions.Item>
      <Descriptions.Item label="观测存储" span={3}>
        <Space size={8} wrap>
          <Metric label="保留记录" value={count(storage.stored)} />
          <Metric label="待写队列" value={`${count(storage.queued)} 条 · ${bytes(storage.queuedBytes)}`} tone={storage.queued > 0 && storage.queuedBytes > storage.queued * 1024 ? 'warning' : undefined} />
          <Metric label="丢弃" value={count(storage.dropped)} tone={storage.dropped > 0 ? 'danger' : undefined} />
          <Metric label="淘汰/重要证据" value={`${count(storage.evicted)} / ${count(storage.evictedImportant)}`} tone={storage.evictedImportant > 0 ? 'warning' : undefined} />
          <Metric label="保存失败" value={count(storage.saveFailures)} tone={storage.saveFailures > 0 ? 'danger' : undefined} />
          <Metric label="恢复/清理/读取失败" value={`${count(storage.restoreFailures)} / ${count(storage.cleanupFailures)} / ${count(storage.readFailures)}`}
            tone={storage.restoreFailures + storage.cleanupFailures + storage.readFailures > 0 ? 'danger' : undefined} />
        </Space>
      </Descriptions.Item>
      <Descriptions.Item label="滚动归档" span={3}>
        {archive ? <Space size={8} wrap>
          <Metric label="占用" value={archive.usageRatio === null ? `${bytes(archive.compressedBytes)}` : `${(archive.usageRatio * 100).toFixed(1)}%`}
            tone={archive.usageRatio !== null && archive.usageRatio >= 0.9 ? 'warning' : undefined} />
          <Metric label="容量" value={`${bytes(archive.compressedBytes)} / ${bytes(archive.maxBytes)}`} />
          <Metric label="保留" value={`${archive.retentionHours}h · 错误 ${archive.errorsRetentionHours}h`} />
          <Metric label="分片/淘汰" value={`${count(archive.chunkCount)} / ${count(archive.prunedChunks)}`} />
          <Metric label="丢弃" value={count(archive.droppedRecords)} tone={archive.droppedRecords > 0 ? 'warning' : undefined} />
          <Metric label="写入/读取失败" value={`${count(archive.flushFailures)} / ${count(archive.readFailures)}`}
            tone={archive.flushFailures + archive.readFailures > 0 ? 'danger' : undefined} />
          <Metric label="最新归档" value={localTime(archive.newestAt)} />
        </Space> : <Typography.Text type="secondary">未获取到归档状态</Typography.Text>}
      </Descriptions.Item>
      {service && <Descriptions.Item label="Service 观测" span={3}>
        {service.configured
          ? <Space size={8} wrap>
            <Metric label="丢弃" value={count(service.dropped)} tone={(service.dropped ?? 0) > 0 ? 'warning' : undefined} />
            <Metric label="写入失败" value={count(service.writeFailures)} tone={(service.writeFailures ?? 0) > 0 ? 'warning' : undefined} />
            {service.observation && <Metric label="OTLP 队列" value={`${count(service.observation.queued)} · 在途 ${count(service.observation.inFlight)}`} />}
            {service.observation && <Metric label="OTLP 丢弃/失败" value={`${count(service.observation.dropped)} / ${count(service.observation.failed)}`}
              tone={service.observation.dropped + service.observation.failed > 0 ? 'warning' : undefined} />}
            {service.runtime && <Metric label="事件循环 P99" value={duration(service.runtime.eventLoopP99Ms)} />}
            {service.lastError && <Typography.Text type="danger">{service.lastError}</Typography.Text>}
          </Space>
          : <Typography.Text type="secondary">未配置业务宿主诊断</Typography.Text>}
      </Descriptions.Item>}
      <Descriptions.Item label="进程启动" span={3}>{localTime(view.startedAt)}</Descriptions.Item>
    </Descriptions>
    <Typography.Text type="secondary">计数为本次进程启动后的累计值；历史统计与原始证据分别按各自保留窗口计算。</Typography.Text>
  </Flex>
}

export function ObservationHealthPanel({ session }: { session: Pick<SessionController, 'request'> }) {
  const read = useCallback((signal: AbortSignal) => readObservationHealth(session, signal), [session])
  const { result, refresh } = usePageRead(read)
  return <Card size="small" title="观测健康"
    extra={<Button size="small" loading={!result} onClick={refresh}>刷新健康</Button>}>
    {!result ? <Spin /> : result instanceof Error ? <Alert type="error" showIcon title={result.message} />
      : <HealthDetails view={result} />}
  </Card>
}
