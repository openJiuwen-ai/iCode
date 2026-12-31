// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Empty, Flex, Select, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useMemo, useState } from 'react'
import { compareReleaseVersions, isReleaseVersion } from '../../../../../engineering/release/contracts/release-versions.js'
import type {
  FeatureVersionQualityResult, FeatureVersionQualityRow, VersionQualityComparisonResult,
} from '../../../../../observability/diagnostics/contracts/history.js'
import { featureLabel } from '../diagnostics/feature-labels.js'
import { readVersionComparison, readVersionQuality } from '../../data/observability.js'
import { usePageRead } from '../../shell/use-page-read.js'
import type { SessionController } from '../../shell/session.js'

const percent = (value: number | null) => value === null ? '—' : (value * 100).toFixed(1) + '%'
const deltaPercent = (value: number | null) => value === null ? '—' : `${value > 0 ? '+' : ''}${(value * 100).toFixed(1)} 个百分点`
const milliseconds = (value: number | undefined | null) => value === undefined || value === null ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`
const warningLabels: Record<VersionQualityComparisonResult['rows'][number]['warnings'][number], string> = {
  'baseline-missing': '旧版本无样本', 'candidate-missing': '新版本无样本',
  'baseline-sample-insufficient': '旧版本样本不足', 'candidate-sample-insufficient': '新版本样本不足',
  'baseline-confirmation-low': '旧版本确认率低', 'candidate-confirmation-low': '新版本确认率低',
  'new-in-candidate': '新版本新增',
}
const compareVersions = (left: string, right: string) => {
  if (isReleaseVersion(left) && isReleaseVersion(right)) return compareReleaseVersions(left, right)
  return left.localeCompare(right)
}

function VersionQualitySummary({ rows }: { rows: readonly FeatureVersionQualityRow[] }) {
  return <Table<FeatureVersionQualityRow> size="small" rowKey={row => `${row.featureId}\u0000${row.componentId}\u0000${row.version}`}
    dataSource={[...rows]} pagination={false} scroll={{ x: 'max-content' }}
    columns={[
      { title: '功能', render: (_, row) => featureLabel(row.featureId) },
      { title: '组件', dataIndex: 'componentId' },
      { title: '版本', dataIndex: 'version' },
      { title: '样本', dataIndex: 'observed', align: 'right' },
      { title: '完成率', align: 'right', render: (_, row) => percent(row.completionRate) },
      { title: '结果确认率', align: 'right', render: (_, row) => <Space size={4}>
        {percent(row.confirmationRate)}
        {row.confirmationRate !== null && row.confirmationRate < 0.95 && <Tag color="warning">依据不足</Tag>}
      </Space> },
      { title: '耗时 P95', align: 'right', render: (_, row) => milliseconds(row.durationMs?.p95) },
      { title: '证据', render: (_, row) => row.evidence === 'retained' ? <Tag color="success">可查详情</Tag>
        : row.evidence === 'historical-only' ? <Tooltip title="原始记录已过保留期，仅保留聚合"><Tag>仅历史统计</Tag></Tooltip>
          : row.evidence === 'partial' ? <Tag color="warning">部分可查</Tag> : <Tag>证据边界未知</Tag> },
    ]} />
}

function VersionComparison({ session, since, until, baselineVersion, candidateVersion }: {
  session: Pick<SessionController, 'request'>
  since: string
  until: string
  baselineVersion: string
  candidateVersion: string
}) {
  const read = useCallback((signal: AbortSignal) => readVersionComparison(session, {
    since, until, baselineVersion, candidateVersion,
  }, signal), [session, since, until, baselineVersion, candidateVersion])
  const { result } = usePageRead(read)
  if (!result) return <Spin />
  if (result instanceof Error) return <Alert type="error" showIcon title={result.message} />
  if (!result.rows.length) return <Empty description="所选版本没有可对比的功能样本" />
  return <Flex vertical gap="small">
    <Typography.Text type="secondary">{`最近 24 小时 · 有效样本门槛 ${result.thresholds.minSample} · 结果确认率门槛 ${(result.thresholds.confirmationRate * 100).toFixed(0)}%`}</Typography.Text>
    <Table<VersionQualityComparisonResult['rows'][number]> size="small" rowKey={row => `${row.featureId}\u0000${row.componentId}`}
      dataSource={result.rows} pagination={false} scroll={{ x: 900 }}
      locale={{ emptyText: '所选版本没有可对比的功能样本' }}
      columns={[
        { title: '功能', render: (_, row) => featureLabel(row.featureId) },
        { title: '组件', dataIndex: 'componentId' },
        { title: `${baselineVersion} 完成率`, align: 'right', render: (_, row) => <Space direction="vertical" size={0}>
          <span>{percent(row.baseline?.completionRate ?? null)}</span>
          <Typography.Text type="secondary">{`样本 ${row.baseline?.observed ?? 0} · 确认率 ${percent(row.baseline?.confirmationRate ?? null)}`}</Typography.Text>
        </Space> },
        { title: `${candidateVersion} 完成率`, align: 'right', render: (_, row) => <Space direction="vertical" size={0}>
          <span>{percent(row.candidate?.completionRate ?? null)}</span>
          <Typography.Text type="secondary">{`样本 ${row.candidate?.observed ?? 0} · 确认率 ${percent(row.candidate?.confirmationRate ?? null)}`}</Typography.Text>
        </Space> },
        { title: '完成率变化', align: 'right', render: (_, row) => row.completionRateDelta === null ? '—'
          : <Typography.Text type={row.completionRateDelta < 0 ? 'danger' : row.completionRateDelta > 0 ? 'success' : undefined}>
            {deltaPercent(row.completionRateDelta)}
          </Typography.Text> },
        { title: 'P95 变化', align: 'right', render: (_, row) => row.durationP95Ratio === null ? '—'
          : <Typography.Text type={row.durationP95Ratio > 1 ? 'warning' : row.durationP95Ratio < 1 ? 'success' : undefined}>
            {`${row.durationP95Ratio.toFixed(2)}×`}
          </Typography.Text> },
        { title: '判断', render: (_, row) => <Space size={4} wrap>
          <Tag color={row.comparable ? 'success' : 'warning'}>{row.comparable ? '可比较' : '无法可靠比较'}</Tag>
          {row.warnings.filter(warning => warning !== 'baseline-missing').map(warning => <Tag key={warning} color="warning">{warningLabels[warning]}</Tag>)}
        </Space> },
      ]} />
  </Flex>
}

function VersionQualityContent({ session, quality }: { session: Pick<SessionController, 'request'>; quality: FeatureVersionQualityResult }) {
  const versions = useMemo(() => [...new Set(quality.versions.map(row => row.version))].sort(compareVersions), [quality.versions])
  const [selection, setSelection] = useState<{ baseline?: string; candidate?: string }>({})
  const candidate = selection.candidate && versions.includes(selection.candidate) ? selection.candidate : versions.at(-1)
  const baseline = selection.baseline && versions.includes(selection.baseline) ? selection.baseline
    : versions.at(-2)
  return <Flex vertical gap="middle">
    <Typography.Text type="secondary">{`统计窗口 ${new Date(quality.windowStart).toLocaleString('zh-CN', { hour12: false })} → ${new Date(quality.windowEnd).toLocaleString('zh-CN', { hour12: false })}`}</Typography.Text>
    <VersionQualitySummary rows={quality.versions} />
    {baseline && candidate && <Flex vertical gap="small">
      <Flex wrap gap="small" align="center">
        <Typography.Text strong>版本对比</Typography.Text>
        <Select aria-label="旧版本" value={baseline} options={versions.map(version => ({ value: version, label: version }))}
          onChange={value => setSelection(current => ({ ...current, baseline: value }))} style={{ width: 150 }} />
        <Typography.Text type="secondary">对比</Typography.Text>
        <Select aria-label="新版本" value={candidate} options={versions.map(version => ({ value: version, label: version }))}
          onChange={value => setSelection(current => ({ ...current, candidate: value }))} style={{ width: 150 }} />
      </Flex>
      {baseline === candidate
        ? <Alert type="warning" showIcon title="请选择两个不同版本进行对比" />
        : <VersionComparison session={session} since={quality.windowStart} until={quality.windowEnd} baselineVersion={baseline} candidateVersion={candidate} />}
    </Flex>}
  </Flex>
}

export function VersionQualityPanel({ session }: { session: Pick<SessionController, 'request'> }) {
  const [{ since, until }] = useState(() => {
    const end = new Date()
    return { since: new Date(end.getTime() - 24 * 60 * 60 * 1000).toISOString(), until: end.toISOString() }
  })
  const read = useCallback((signal: AbortSignal) => readVersionQuality(session, { since, until }, signal), [session, since, until])
  const { result, refresh } = usePageRead(read)
  const observed = result && !(result instanceof Error) ? result.versions.reduce((sum, row) => sum + row.observed, 0) : undefined
  return <Card size="small" title="运行质量 · 最近 24 小时" extra={<Space size={8}>
    <Typography.Text type="secondary" role="status">{observed === undefined ? '' : `${observed} 次业务观测`}</Typography.Text>
    <Button size="small" loading={!result} onClick={refresh}>刷新质量</Button>
  </Space>}>
    {!result ? <Spin /> : result instanceof Error ? <Alert type="error" showIcon title={result.message} />
      : result.versions.length ? <VersionQualityContent session={session} quality={result} />
        : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该窗口没有业务运行质量样本" />}
  </Card>
}
