// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Descriptions, Space, Table, Tag, Typography } from 'antd'
import { telemetryRecordIdentity } from '../../../../../observability/telemetry/contracts/evidence.js'
import { spanRows, type TraceGroup } from './evidence-model.js'

export function TraceWaterfall({ group, truncated, onJumpLogs }: {
  group: TraceGroup
  truncated: boolean
  onJumpLogs?: (scope: { traceId: string; componentId?: string }) => void
}) {
  const rows = spanRows(group)
  const spanStarts = new Map<string, number>()
  for (const { span } of rows) {
    const start = Date.parse(span.startedAt)
    if (!spanStarts.has(span.spanId) || (span.kind !== 'event' && span.kind !== 'snapshot')) {
      spanStarts.set(span.spanId, start)
    }
  }
  const timed = rows.map(row => {
    const start = Date.parse(row.span.startedAt), end = Date.parse(row.span.endedAt)
    const parentStart = row.span.parentSpanId ? spanStarts.get(row.span.parentSpanId) : undefined
    const valid = Number.isFinite(start) && Number.isFinite(end) && end >= start
    return { ...row, key: telemetryRecordIdentity(row.span), start, end, valid, skew: !valid || (parentStart !== undefined && start < parentStart) }
  })
  const measured = timed.filter(row => row.valid)
  const origin = Math.min(...measured.map(row => row.start))
  const end = Math.max(...measured.map(row => row.end))
  const extent = measured.length ? end - origin : 0
  const firstStartedFailure = measured.find(row => row.span.status === 'error')
  const slowest = measured.filter(row => row.span.kind !== 'event' && row.span.kind !== 'snapshot')
    .reduce<typeof timed[number] | undefined>((max, row) => !max || row.end - row.start > max.end - max.start ? row : max, undefined)
  return <Space direction="vertical" size={8} className="control-trace-waterfall">
    <Space wrap>
      <Typography.Text strong>Trace 瀑布图</Typography.Text>
      <Tag>采集覆盖未知</Tag>
      {truncated ? <Tag color="warning">查询结果已截断</Tag> : null}
      {rows.some(row => row.orphan) ? <Tag color="warning">父子链不完整</Tag> : null}
    </Space>
    {timed.some(row => row.skew) ? <Alert type="warning" showIcon message="检测到时序偏差"
      description="部分记录的起止时间无效，或子 span 早于父 span 开始。" /> : null}
    <Table rowKey={row => row.key} size="small" pagination={{ pageSize: 30, hideOnSinglePage: true, showSizeChanger: false }}
      dataSource={timed} scroll={{ x: 'max-content' }} expandable={{ expandedRowRender: ({ span }) =>
        <Space direction="vertical" size={8}>
          <Space wrap size={8}>
            {onJumpLogs && /^[a-f0-9]{32}$/i.test(span.traceId) ? <Button size="small"
              onClick={() => onJumpLogs({ traceId: span.traceId, componentId: span.componentId })}>查看关联日志</Button> : null}
          </Space>
          <Descriptions size="small" column={1} items={[
            { key: 'span', label: 'Span ID', children: <Typography.Text copyable code>{span.spanId}</Typography.Text> },
            ...(span.parentSpanId ? [{ key: 'parent', label: '父 Span', children: span.parentSpanId }] : []),
            ...(span.operationId ? [{ key: 'operation', label: 'Operation ID', children: <Typography.Text copyable code>{span.operationId}</Typography.Text> }] : []),
            { key: 'node', label: '节点', children: span.nodeId },
            { key: 'start', label: '开始时间', children: span.startedAt },
            { key: 'end', label: '结束时间', children: span.endedAt },
          ]} />
          {span.error?.stack || span.attributes || span.events?.length
            ? <pre className="control-log-detail-body">{JSON.stringify({
              ...(span.error?.stack ? { stack: span.error.stack } : {}),
              ...(span.attributes ? { attributes: span.attributes } : {}),
              ...(span.events?.length ? { events: span.events } : {}),
            }, null, 2)}</pre> : null}
        </Space>
      }} columns={[
        { title: 'Span', key: 'name', render: (_, row) => <div className="control-waterfall-span"
          style={{ paddingInlineStart: row.depth * 12 }}>
          <Typography.Text strong>{row.span.name}</Typography.Text>
          <Space wrap size={4}>
            {row.span.status === 'error' ? <Tag color="error">{row === firstStartedFailure ? '最早开始的失败' : '错误'}</Tag> : null}
            {row === slowest ? <Tag color="processing">最慢 Span</Tag> : null}
            {row.orphan ? <Tag color="warning">父子链不完整</Tag> : null}
          </Space>
          <Typography.Text type="secondary">{row.span.componentId}@{row.span.version}</Typography.Text>
          {row.span.error ? <Typography.Text type="danger">{row.span.error.message}</Typography.Text> : null}
        </div> },
        { title: measured.length ? '相对时间 · 0–' + extent + ' ms' : '相对时间', key: 'offset', render: (_, row) => {
          if (!row.valid) return <Typography.Text type="secondary">时间无效</Typography.Text>
          const offset = row.start - origin, duration = row.end - row.start
          const left = 100 * offset / Math.max(extent, 1)
          const width = 100 * duration / Math.max(extent, 1)
          return <div className="control-waterfall-timing">
            <div className="control-waterfall-track" aria-hidden="true">
              <span className={row.span.status === 'error' ? 'control-waterfall-bar control-waterfall-error' : 'control-waterfall-bar'}
                style={{ insetInlineStart: 'min(' + left + '%, calc(100% - 2px))', width: width + '%' }} />
            </div>
            <Typography.Text type="secondary">+{offset} ms · {duration} ms</Typography.Text>
          </div>
        } },
      ]} />
  </Space>
}
