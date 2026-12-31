// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Empty, Flex, Space, Spin, Table, Tag, Typography } from 'antd'
import { useCallback, useState } from 'react'
import type { FeatureHistoryResult, FeatureHistoryRow } from '../../../../../observability/diagnostics/contracts/history.js'
import { readFeatureHistory } from '../../data/observability.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'
import { featureLabel } from './feature-labels.js'

const localTime = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const percent = (value: number | null) => value === null ? '待确认' : (value * 100).toFixed(1) + '%'
const duration = (value: number | undefined) => value === undefined ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`
const evidenceLabel: Record<FeatureHistoryRow['evidence'], { text: string; color?: string }> = {
  retained: { text: '可查详情', color: 'success' },
  partial: { text: '部分可查', color: 'warning' },
  'historical-only': { text: '仅历史统计' },
  unknown: { text: '证据边界未知' },
}

function HistoryDetails({ result }: { result: FeatureHistoryResult }) {
  return <Flex vertical gap="small">
    {result.completeness.gaps.length > 0 && <Alert type="warning" showIcon
      title={`历史投影有 ${result.completeness.gaps.length} 段缺口，缺失区间没有被计入趋势`}
      description={result.completeness.reason} />}
    {result.rows.length
      ? <Table<FeatureHistoryRow> size="small" rowKey={row => `${row.start}\u0000${row.featureId}\u0000${row.componentId}\u0000${row.version}`}
        dataSource={result.rows} tableLayout="fixed" scroll={{ x: 860 }}
        pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
        columns={[
          { title: '时间桶', width: 150, render: (_, row) => localTime(row.start) },
          { title: '功能 / 组件版本', render: (_, row) => <Flex vertical>
            <Typography.Text strong>{featureLabel(row.featureId)}</Typography.Text>
            <Typography.Text type="secondary">{`${row.componentId} · ${row.version}`}</Typography.Text>
          </Flex> },
          { title: '观测', width: 66, align: 'right', dataIndex: 'observed' },
          { title: '完成率', width: 90, align: 'right', render: (_, row) => percent(row.completionRate) },
          { title: '结果确认率', width: 110, align: 'right', render: (_, row) => <Space size={4}>
            {percent(row.confirmationRate)}
            {row.confirmationRate !== null && row.confirmationRate < 0.95 && <Tag color="warning">依据不足</Tag>}
          </Space> },
          { title: 'P95', width: 84, align: 'right', render: (_, row) => duration(row.durationMs?.p95) },
          { title: '证据', width: 104, render: (_, row) => {
            const label = evidenceLabel[row.evidence]
            return <Tag color={label.color}>{label.text}</Tag>
          } },
        ]} />
      : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该窗口没有功能历史样本" />}
  </Flex>
}

export function FeatureHistoryPanel({ session }: { session: Pick<SessionController, 'request'> }) {
  const [{ since, until }] = useState(() => {
    const end = new Date()
    return { since: new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString(), until: end.toISOString() }
  })
  const read = useCallback((signal: AbortSignal) => readFeatureHistory(session, { since, until, resolution: '1h' }, signal), [session, since, until])
  const { result, refresh } = usePageRead(read)
  return <Card size="small" title="功能历史趋势 · 最近 24 小时"
    extra={<Space size={8}>
      <Typography.Text type="secondary" role="status">
        {result && !(result instanceof Error) ? `${result.rows.length} 个时间桶样本` : ''}
      </Typography.Text>
      <Button size="small" loading={!result} onClick={refresh}>刷新趋势</Button>
    </Space>}>
    {!result ? <Spin /> : result instanceof Error ? <Alert type="error" showIcon title={result.message} /> : <HistoryDetails result={result} />}
  </Card>
}
