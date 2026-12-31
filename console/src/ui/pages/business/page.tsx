// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, App as AntdApp, Button, Card, Descriptions, Empty, Input, Modal, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd'
import type { TableColumnsType } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import type { ControlView } from '../../shell/navigation.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { SearchIcon } from '../../shell/search-icon.js'
import { catalogChanged, errorMessage, type BusinessCatalog } from './catalog.js'
import { BusinessCommits } from './commits.js'
import {
  businessRows, businessSourceLabels, filterBusinessRows, withdrawAvailability, withdrawBlockReason, withdrawRequest,
  type BusinessArtifact, type BusinessQuery, type BusinessRow, type BusinessStatus,
} from './model.js'

export interface BusinessPageSession {
  request<T>(path: string, init?: RequestInit): Promise<T>
}

const emptyQuery = (): BusinessQuery => ({ q: '', role: '', source: '', platform: '', status: '' })
const roleLabels = { client: '客户端', server: '服务端' } as const
const statusLabels: Record<BusinessStatus, string> = { available: '目录可用', unavailable: '目录不可用', unknown: '状态未知' }
const statusOptions = [{ value: '', label: '全部状态' }, ...Object.entries(statusLabels).map(([value, label]) => ({ value, label }))]
const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value
export function BusinessPage({ session, catalogReads, showView, onOpenTrace }: {
  session: BusinessPageSession
  catalogReads: BusinessCatalog
  showView: (view: ControlView, target?: { componentId: string; version: string }) => void
  onOpenTrace?: (traceId: string) => void
}) {
  const { message } = AntdApp.useApp()
  const [lease] = useState(() => createPageLease())
  const { directory, catalog, nodes, server, withdrawing, refresh, withdrawVersion } = catalogReads
  const [query, setQuery] = useState<BusinessQuery>(emptyQuery)
  const [withdraw, setWithdraw] = useState<{ row: BusinessRow; version: string }>()
  const [reason, setReason] = useState('')
  const [withdrawError, setWithdrawError] = useState('')

  useEffect(() => () => lease.dispose(), [lease])

  const available = catalog.value?.releases
  const rows = useMemo(() => businessRows({
    components: directory.value?.components ?? [], manifests: directory.value?.manifests ?? [], available,
    nodes: nodes.value, server: server.value,
  }), [directory.value, available, nodes.value, server.value])
  const filtered = useMemo(() => filterBusinessRows(rows, query), [rows, query])
  const catalogReady = !directory.loading && Boolean(directory.value) && !catalog.loading && Boolean(catalog.value)
  const canWithdraw = catalog.value?.canWithdraw ?? false
  const refreshing = directory.loading || catalog.loading
  const initialDirectoryRead = directory.loading && !directory.value
  const withdrawalRow = withdraw && rows.find(row => row.componentId === withdraw.row.componentId)
  const blockReason = withdrawBlockReason({ catalogReady, canWithdraw })
  const availability = withdrawAvailability({
    catalogReady, canWithdraw, reason, versions: withdrawalRow?.availableVersions ?? [],
    ...(withdraw ? { target: { componentId: withdraw.row.componentId, version: withdraw.version } } : {}),
  })
  const currentVersion = (row: BusinessRow) => {
    const read = row.role === 'server' ? server : nodes
    return read.loading && !read.value ? '读取中…' : row.current
  }
  const platformOptions = useMemo(() => [{ value: '', label: '全部平台' },
    ...[...new Set(rows.flatMap(row => row.platforms))].sort().map(platform => ({ value: platform, label: platform }))], [rows])

  const openWithdraw = (row: BusinessRow) => {
    setWithdraw({ row, version: row.availableVersions[0] ?? '' })
    setReason('')
    setWithdrawError('')
  }
  const closeWithdraw = () => {
    setWithdraw(undefined)
    setReason('')
    setWithdrawError('')
  }
  const submitWithdraw = async () => {
    if (!withdraw || !catalog.value || !availability.enabled || withdrawing) return
    setWithdrawError('')
    try {
      await withdrawVersion(withdrawRequest(catalog.value.revision, withdraw.row, withdraw.version, reason))
      if (!lease.active()) return
      message.success('版本已撤回')
      closeWithdraw()
    } catch (error) {
      if (!lease.active()) return
      const text = errorMessage(error)
      if (catalogChanged(error)) {
        message.warning(`${text}；发布目录已变化，请重新选择版本`)
        closeWithdraw()
      } else setWithdrawError(text)
    }
  }

  const columns: TableColumnsType<BusinessRow> = [
    {
      title: '组件', key: 'componentId', width: 165,
      render: (_: unknown, row: BusinessRow) => (
        <Typography.Text strong ellipsis={{ tooltip: row.componentId }} style={{ display: 'block', maxWidth: 150 }}>
          {row.componentId}
        </Typography.Text>
      ),
    },
    { title: '来源', key: 'source', width: 86, render: (_: unknown, row: BusinessRow) => <Tag bordered={false} className="control-status-badge">{row.sourceLabel}</Tag> },
    { title: '角色', key: 'role', width: 68, render: (_: unknown, row: BusinessRow) => <Tag bordered={false} className="control-status-badge">{roleLabels[row.role]}</Tag> },
    {
      title: '平台', key: 'platform', width: 94,
      render: (_: unknown, row: BusinessRow) => {
        const text = row.platforms.join('、') || '未标注'
        return <Typography.Text ellipsis={{ tooltip: text }} style={{ display: 'block', maxWidth: 82 }}>{text}</Typography.Text>
      },
    },
    {
      title: '状态', key: 'status', width: 88,
      render: (_: unknown, row: BusinessRow) => {
        const tone = row.status === 'available' ? 'is-healthy' : row.status === 'unavailable' ? 'is-warning' : ''
        return <Tag bordered={false} className={`control-status-badge ${tone}`}>{statusLabels[row.status]}</Tag>
      },
    },
    {
      title: '当前版本', key: 'current', width: 155,
      render: (_: unknown, row: BusinessRow) => (
        <Typography.Text className="control-mono" ellipsis={{ tooltip: row.current }} style={{ display: 'block', maxWidth: 140 }}>
          {currentVersion(row)}
        </Typography.Text>
      ),
    },
    {
      title: '目录版本', key: 'versions', width: 150,
      render: (_: unknown, row: BusinessRow) => {
        const text = row.versions.join('、') || '—'
        return <Typography.Text className="control-mono" ellipsis={{ tooltip: text }} style={{ display: 'block', maxWidth: 135 }}>{text}</Typography.Text>
      },
    },
    {
      title: '操作', key: 'action', width: 186, render: (_: unknown, row: BusinessRow) => {
        const label = row.role === 'server' ? '前往服务端部署' : '前往客户端推送'
        const withdrawReason = blockReason || (!row.availableVersions.length ? '目录中没有可撤回的版本' : '')
        return <Space size={4} wrap>
          <Button size="small" aria-label={`${row.componentId} ${label}`}
            onClick={() => showView(row.role === 'server' ? 'server' : 'clients',
              row.role === 'server' ? { componentId: row.componentId, version: row.availableVersions[0] ?? row.versions[0] ?? '' } : undefined)}>{label}</Button>
          <Tooltip title={withdrawReason || undefined}>
            <span>
              <Button size="small" danger disabled={withdrawing || Boolean(withdrawReason)} aria-label={`${row.componentId} 撤回`}
                onClick={() => openWithdraw(row)}>撤回</Button>
            </span>
          </Tooltip>
        </Space>
      },
    },
  ]

  const artifactColumns: TableColumnsType<BusinessArtifact> = [
    { title: '版本', dataIndex: 'version', key: 'version' },
    { title: '状态', dataIndex: 'status', key: 'status', render: (value: BusinessStatus) => <Tag>{statusLabels[value]}</Tag> },
    { title: 'SHA-256', dataIndex: 'sha256', key: 'sha256', render: (value: string) => <Typography.Text code>{value}</Typography.Text> },
    { title: '来源提交', dataIndex: 'sourceCommit', key: 'sourceCommit', render: (value?: string) => value ?? '未标注' },
    { title: '构建时间', dataIndex: 'builtAt', key: 'builtAt', render: (value?: string) => value ? formatTime(value) : '未标注' },
  ]

  const expandedRowRender = (row: BusinessRow) => <Descriptions size="small" column={1} bordered items={[
    { key: 'current', label: '当前版本', children: currentVersion(row) },
    { key: 'versions', label: '目录版本', children: row.versions.join('、') || '—' },
    {
      key: 'artifacts', label: '制品身份', children: row.artifacts.length
        ? <Table<BusinessArtifact> rowKey="version" size="small" pagination={false} dataSource={row.artifacts} columns={artifactColumns} scroll={{ x: 'max-content' }} />
        : <Typography.Text type="secondary">目录版本未提供制品摘要</Typography.Text>,
    },
  ]} />

  return (
    <Space direction="vertical" size={16} className="control-page-stack">
      {directory.error ? <Alert type="error" showIcon message={`组件目录读取失败：${directory.error}`} /> : null}
      {nodes.error ? <Alert type="error" showIcon message={`客户端数据读取失败：${nodes.error}；客户端当前版本不可用`} /> : null}
      {server.error ? <Alert type="error" showIcon message={`服务端组件读取失败：${server.error}；服务端当前版本不可用`} /> : null}
      {catalog.error ? <Alert type="error" showIcon message={`发布目录读取失败：${catalog.error}；撤回不可用`} /> : null}
      <Tabs items={[
        {
          key: 'catalog', label: '组件目录', forceRender: true, children: <Space direction="vertical" size={16} className="control-page-stack">
            <div className="control-fleet-metrics">
              <article className="control-kpi-card">
                <div className="control-kpi-label">组件总数</div>
                <div className="control-kpi-value">{directory.value ? rows.length : '—'}</div>
                {directory.value ? <div className="control-kpi-foot">{`客户端 ${rows.filter(r => r.role === 'client').length} · 服务端 ${rows.filter(r => r.role === 'server').length}`}</div> : null}
              </article>
              <article className="control-kpi-card">
                <div className="control-kpi-label">Teams 自带</div>
                <div className="control-kpi-value">{directory.value ? rows.filter(r => r.source === 'teams').length : '—'}</div>
                <div className="control-kpi-foot">随平台统一发布</div>
              </article>
              <article className="control-kpi-card">
                <div className="control-kpi-label">目录可用</div>
                <div className="control-kpi-value is-success">{directory.value && available ? rows.filter(r => r.status === 'available').length : '—'}</div>
                <div className="control-kpi-foot">{catalogReady && !canWithdraw ? '当前环境未开放撤回' : '支持推送与部署'}</div>
              </article>
              <article className="control-kpi-card">
                <div className="control-kpi-label">当前筛选</div>
                <div className="control-kpi-value">{directory.value ? filtered.length : '—'}</div>
                {directory.value ? <div className="control-kpi-foot">{`共 ${rows.length} 个组件`}</div> : null}
              </article>
            </div>
            {catalogReady && !canWithdraw ? <Alert type="info" showIcon message="当前环境未开放撤回能力" /> : null}
            <Card size="small" className="control-filter-card">
              <div className="control-filter-bar">
                <Input prefix={<SearchIcon />} allowClear aria-label="搜索组件或版本" placeholder="组件 ID 或版本" value={query.q}
                  onChange={event => setQuery(current => ({ ...current, q: event.target.value }))} className="control-filter-search" />
                <Select aria-label="组件角色" value={query.role} style={{ width: 140 }}
                  onChange={role => setQuery(current => ({ ...current, role }))}
                  options={[{ value: '', label: '全部角色' }, { value: 'client', label: roleLabels.client }, { value: 'server', label: roleLabels.server }]} />
                <Select aria-label="组件来源" value={query.source} style={{ width: 160 }}
                  onChange={source => setQuery(current => ({ ...current, source }))}
                  options={[{ value: '', label: '全部来源' }, { value: 'teams', label: businessSourceLabels.teams }, { value: 'legacy', label: businessSourceLabels.legacy }]} />
                <Select aria-label="组件平台" value={query.platform} style={{ width: 160 }}
                  onChange={platform => setQuery(current => ({ ...current, platform }))} options={platformOptions} />
                <Select aria-label="目录状态" value={query.status} style={{ width: 140 }}
                  onChange={status => setQuery(current => ({ ...current, status }))} options={statusOptions} />
                <Button onClick={() => setQuery(emptyQuery())}>清除筛选</Button>
              </div>
            </Card>
            <Card size="small" title={<Space size={8} className="control-card-title"><span>组件目录</span>
              {initialDirectoryRead ? <Typography.Text type="secondary">读取中…</Typography.Text>
                : directory.value ? <Typography.Text type="secondary">{`显示 ${filtered.length} / 共 ${rows.length} 条`}</Typography.Text> : null}
            </Space>} extra={<Button loading={refreshing} disabled={withdrawing} onClick={refresh}>刷新</Button>}>
              {initialDirectoryRead ? <Spin /> : filtered.length
                ? <Table<BusinessRow> rowKey="componentId" size="small" dataSource={filtered} columns={columns} pagination={false}
                    scroll={{ x: 'max-content' }} expandable={{ expandedRowRender }} />
                : <Empty description={directory.error ? '组件目录不可用' : '当前筛选没有可发布组件'} />}
            </Card>
          </Space>,
        },
        {
          key: 'history', label: '发布记录', forceRender: true, children: <Card size="small">
            <Empty description="发布记录合同未接入">
              <Typography.Text type="secondary">发布与撤回动作记录接口尚未提供，不以下发部署记录代替。</Typography.Text>
            </Empty>
          </Card>,
        },
      ]} />
      <BusinessCommits session={session} onOpenTrace={onOpenTrace} />
      <Modal open={Boolean(withdraw)} centered title={withdraw ? `撤回 ${withdraw.row.componentId}` : '撤回版本'} width={560}
        okText="撤回版本" cancelText="取消" okButtonProps={{ danger: true, disabled: !availability.enabled, loading: withdrawing }}
        onOk={() => void submitWithdraw()} onCancel={closeWithdraw}>
        {withdraw ? <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div>
            <Typography.Text strong>撤回版本</Typography.Text>
            {withdraw.row.availableVersions.length > 1
              ? <Select aria-label="撤回版本" value={withdraw.version} style={{ width: '100%', marginTop: 4 }}
                  onChange={version => setWithdraw(current => current ? { ...current, version } : current)}
                  options={withdraw.row.availableVersions.map(version => ({ value: version, label: version }))} />
              : <Typography.Text code style={{ display: 'block', marginTop: 4 }}>{withdraw.version || '无可用版本'}</Typography.Text>}
          </div>
          <div>
            <Typography.Text strong>发布目录版本</Typography.Text>
            <Typography.Text code style={{ display: 'block', marginTop: 4, overflowWrap: 'anywhere' }}>{catalog.value?.revision ?? '—'}</Typography.Text>
          </div>
          <div>
            <Typography.Text strong>撤回原因</Typography.Text>
            <Input.TextArea aria-label="撤回原因" value={reason} maxLength={4096} rows={3} style={{ marginTop: 4 }}
              onChange={event => setReason(event.target.value)} />
          </div>
          <Typography.Text type="secondary">撤回后该版本不再出现在目录中可选的发布目标；已安装实例不会被卸载或回滚；发布目录已变化时提交会被拒绝。</Typography.Text>
          {availability.enabled ? null : <Typography.Text type="warning">{availability.reason}</Typography.Text>}
          {withdrawError ? <Alert type="error" showIcon message={withdrawError} /> : null}
        </Space> : null}
      </Modal>
    </Space>
  )
}
