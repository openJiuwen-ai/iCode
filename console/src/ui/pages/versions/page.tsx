// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Checkbox, Descriptions, Empty, Input, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd'
import type { TableColumnsType } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { VersionComparisonSnapshot } from '../../../../../engineering/release/contracts/version-comparison.js'
import { createVersionsApi } from '../../data/versions.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { VersionQualityPanel } from './quality.js'
import {
  checkedVersionBranch, maxVersionNodes, toggleVersionNode, versionBaselineLines, versionChangedFiles, versionCodeCell,
  versionCollectEnabled, versionCollectionView, versionDeviceCells, versionDevices, versionDiffRows, versionErrors, versionInputLines,
  versionInstallationCell, versionPurposes, versionReadSummary, versionReleaseCell, versionReleaseIdentity,
  versionSideComponents, type VersionCell, type VersionComponent, type VersionSide, type VersionTone,
} from './model.js'

type LoadState = 'idle' | 'loading' | 'ready' | 'failed'

interface SideState {
  draft: string
  branch: string
  nodeIds: string[]
  onlyDiff: boolean
  expanded: string
  snapshot?: VersionComparisonSnapshot
  state: LoadState
  error: string
  collecting: boolean
}

export interface VersionsPageSession {
  request<T>(path: string, init?: RequestInit): Promise<T>
}

const sideLabel: Record<VersionSide, string> = { client: '客户端', server: '服务端' }
const tagColor: Record<VersionTone, string | undefined> = { default: undefined, success: 'success', warning: 'warning', danger: 'error' }
const initialSide = (): SideState => ({
  draft: 'main', branch: 'main', nodeIds: [], onlyDiff: false, expanded: '', state: 'idle', error: '', collecting: false,
})
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)
const formatTime = (value: string) => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value

function VersionCellView({ cell }: { cell: VersionCell }) {
  return (
    <span className="control-versions-cell">
      <Tag color={tagColor[cell.tone]}>{cell.label}</Tag>
      {cell.notes.map(note => <Typography.Text key={note} type="secondary" className="control-versions-note">{note}</Typography.Text>)}
    </span>
  )
}

export function VersionsPage({ session }: { session: VersionsPageSession }) {
  const api = useMemo(() => createVersionsApi(session), [session])
  const [lease] = useState(() => createPageLease())
  const sequences = useRef<Record<VersionSide, number>>({ client: 0, server: 0 })
  const [side, setSide] = useState<VersionSide>('client')
  const [sides, setSides] = useState<Record<VersionSide, SideState>>({ client: initialSide(), server: initialSide() })

  useEffect(() => () => lease.dispose(), [lease])

  const patch = useCallback((target: VersionSide, value: Partial<SideState>) => {
    setSides(current => ({ ...current, [target]: { ...current[target], ...value } }))
  }, [])

  const load = useCallback(async (target: VersionSide, branch: string, nodeIds: readonly string[], quiet = false) => {
    const sequence = ++sequences.current[target]
    if (!quiet) patch(target, { state: 'loading', error: '' })
    try {
      const value = await api.snapshot(branch, nodeIds, lease.signal())
      if (!lease.active() || sequence !== sequences.current[target]) return
      patch(target, { snapshot: value, state: 'ready', error: '' })
    } catch (error) {
      if (!lease.active() || sequence !== sequences.current[target]) return
      patch(target, { state: quiet ? 'ready' : 'failed', error: errorMessage(error) })
    }
  }, [api, lease, patch])

  useEffect(() => {
    const current = sides[side]
    if (current.state !== 'idle') return
    void load(side, current.branch, current.nodeIds)
  }, [side, sides, load])

  useEffect(() => {
    const current = sides[side]
    if (!current.snapshot || current.state === 'loading' || current.error) return
    const { pollMs } = versionCollectionView(current.snapshot.collection)
    if (!pollMs) return
    const timer = setTimeout(() => {
      if (!document.hidden) void load(side, current.branch, current.nodeIds, true)
    }, pollMs)
    return () => clearTimeout(timer)
  }, [side, sides, load])

  useEffect(() => {
    const resume = () => {
      const current = sides[side]
      if (!document.hidden && current.snapshot) void load(side, current.branch, current.nodeIds, true)
    }
    document.addEventListener('visibilitychange', resume)
    return () => document.removeEventListener('visibilitychange', resume)
  }, [side, sides, load])

  const submit = (target: VersionSide) => {
    const current = sides[target]
    const checked = checkedVersionBranch(current.draft)
    if (checked.error) { patch(target, { error: checked.error }); return }
    patch(target, { branch: checked.branch, draft: checked.branch, error: '', expanded: '' })
    void load(target, checked.branch, current.nodeIds)
  }

  const toggleDevice = (id: string) => {
    const result = toggleVersionNode(sides.client.nodeIds, id)
    patch('client', { nodeIds: result.nodeIds, error: result.error })
  }

  const applyDevices = () => {
    patch('client', { error: '', expanded: '' })
    void load('client', sides.client.branch, sides.client.nodeIds)
  }

  const collect = async (target: VersionSide) => {
    const current = sides[target]
    if (current.collecting || !current.snapshot || versionCollectionView(current.snapshot.collection).disabled) return
    patch(target, { collecting: true, error: '' })
    const sequence = ++sequences.current[target]
    try {
      await api.collect(current.branch, lease.signal())
      if (!lease.active() || sequence !== sequences.current[target]) return
      await load(target, current.branch, current.nodeIds, true)
    } catch (error) {
      if (!lease.active() || sequence !== sequences.current[target]) return
      patch(target, { error: errorMessage(error) })
    } finally {
      if (lease.active()) patch(target, { collecting: false })
    }
  }

  const details = (target: VersionSide, snapshot: VersionComparisonSnapshot, component: VersionComponent) => {
    const files = versionChangedFiles(component, snapshot.source)
    const lines = (values: string[]) => values.length
      ? <Space direction="vertical" size={0}>{values.map(value => <Typography.Text key={value} code>{value}</Typography.Text>)}</Space>
      : <Typography.Text type="secondary">—</Typography.Text>
    const installations = target === 'client'
      ? <Space direction="vertical" size={4}>
        {versionDeviceCells(snapshot, component.componentId, true).map((device, index) => (
          <div key={`${device.id}:${index}`}>
            <Typography.Text strong>{device.missing ? `${device.id} · 不在当前实例名单` : device.hostname}</Typography.Text>
            <VersionCellView cell={device.cell} />
          </div>
        ))}
      </Space>
      : <Space direction="vertical" size={4}>
        {versionPurposes.map(purpose => (
          <div key={purpose}>
            <Typography.Text strong>{purpose}</Typography.Text>
            <VersionCellView cell={versionInstallationCell(snapshot.environments[purpose].server, component.componentId, { full: true })} />
          </div>
        ))}
      </Space>
    return (
      <Descriptions size="small" column={1} bordered items={[
        { key: 'latest', label: '最新制品身份', children: lines(versionReleaseIdentity(component.latest)) },
        { key: 'formal', label: '正式发布身份', children: lines(versionReleaseIdentity(component.formal)) },
        {
          key: 'branch', label: '目标分支', children: <Space direction="vertical" size={0}>
            <Typography.Text code>{snapshot.branch}</Typography.Text>
            <Typography.Text type="secondary">{snapshot.source.snapshot ? `commit ${snapshot.source.snapshot.commit}` : 'commit 未知'}</Typography.Text>
          </Space>,
        },
        { key: 'result', label: '比较结果', children: <VersionCellView cell={versionCodeCell(component, snapshot.source)} /> },
        { key: 'baseline', label: '比较基准', children: lines(versionBaselineLines(component.comparison)) },
        { key: 'inputs', label: '构建输入摘要', children: lines(versionInputLines(component.comparison)) },
        { key: 'installations', label: target === 'client' ? '指定设备安装身份' : '环境安装身份', children: installations },
        {
          key: 'files', label: '文件差异', children: files.files.length
            ? <ul className="control-versions-files">{files.files.map(file => <li key={file}><Typography.Text code>{file}</Typography.Text></li>)}</ul>
            : <Typography.Text type="secondary">{files.note}</Typography.Text>,
        },
        {
          key: 'basis', label: '判断依据', children: <Space direction="vertical" size={0}>
            <Typography.Text type="secondary">使用完整构建输入比较；代码声明版本不参与是否变化的判断。</Typography.Text>
            <Typography.Text type="secondary">环境 commit 由上报的制品身份或版本映射；未取得身份时保持未知。</Typography.Text>
          </Space>,
        },
      ]} />
    )
  }

  const devicePanel = (snapshot: VersionComparisonSnapshot, state: SideState) => {
    const devices = versionDevices(snapshot)
    return (
      <Card size="small"
        title={<Space size={6}>
          <span>{`指定设备 · ${snapshot.selectedNodeIds.length} 台已选择`}</span>
          <Tooltip title={`仅展示本页指定设备的实际版本，选择与客户端管理列表独立。最多选择${maxVersionNodes}台。`}>
            <span className="control-info-icon" aria-label="指定设备说明">ⓘ</span>
          </Tooltip>
        </Space>}
        extra={devices.status === 'ready' ? <Button size="small" type="primary" onClick={applyDevices}>应用选择</Button> : null}>
        {devices.status === 'ready' ? <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <div className="control-versions-devices">
            {devices.available.map(device => (
              <Checkbox key={device.id} className="control-versions-device-item" checked={state.nodeIds.includes(device.id)} onChange={() => toggleDevice(device.id)}>
                <span className="control-versions-device">
                  <Typography.Text strong>{device.hostname}</Typography.Text>
                  <Typography.Text type="secondary">{`${device.platform} · ${device.id}`}</Typography.Text>
                  <Typography.Text type="secondary">{device.health === 'offline'
                    ? `离线 · 最后上报 ${formatTime(device.lastSeenAt)}` : `最后上报 ${formatTime(device.lastSeenAt)}`}</Typography.Text>
                </span>
              </Checkbox>
            ))}
          </div>
          {devices.available.length ? null : <Typography.Text type="secondary">当前实例暂无设备。</Typography.Text>}
        </Space> : <VersionCellView cell={{
          label: versionReadSummary({ status: devices.status, collectedAt: snapshot.collectedAt, ...(devices.message ? { message: devices.message } : {}) }),
          notes: [], tone: devices.status === 'error' ? 'danger' : 'default',
        }} />}
      </Card>
    )
  }

  const table = (target: VersionSide, snapshot: VersionComparisonSnapshot, state: SideState) => {
    const { rows, tools } = versionSideComponents(snapshot, target)
    const visible = versionDiffRows(rows, state.onlyDiff)
    const columns: TableColumnsType<VersionComponent> = [
      { title: '平台组件', key: 'name', render: (_: unknown, component: VersionComponent) => <Typography.Text strong>{component.name}</Typography.Text> },
      { title: '最新制品', key: 'latest', render: (_: unknown, component: VersionComponent) => <VersionCellView cell={versionReleaseCell(component, snapshot.catalog.status)} /> },
    ]
    if (target === 'client') {
      columns.push({
        title: `${snapshot.currentPurpose} 设备版本`, key: 'devices', render: (_: unknown, component: VersionComponent) => {
          if (!snapshot.selectedNodeIds.length) return <Tag>未指定设备</Tag>
          return <Space direction="vertical" size={4}>
            {versionDeviceCells(snapshot, component.componentId).map((device, index) => <div key={`${device.id}:${index}`}>
              {device.missing
                ? <Typography.Text code>{device.id}</Typography.Text>
                : <Typography.Text strong>{device.hostname}</Typography.Text>}
              <VersionCellView cell={device.cell} />
            </div>)}
          </Space>
        },
      })
      columns.push({
        title: '正式发布版本', key: 'formal',
        render: (_: unknown, component: VersionComponent) => <VersionCellView cell={versionReleaseCell(component, snapshot.catalog.status, true)} />,
      })
    } else {
      for (const purpose of versionPurposes) {
        columns.push({
          title: `${purpose} 环境版本`, key: purpose,
          render: (_: unknown, component: VersionComponent) => (
            <VersionCellView cell={versionInstallationCell(snapshot.environments[purpose].server, component.componentId)} />
          ),
        })
      }
    }
    columns.push({
      title: '代码变化', key: 'code',
      render: (_: unknown, component: VersionComponent) => <VersionCellView cell={versionCodeCell(component, snapshot.source)} />,
    })
    return (
      <Space direction="vertical" size={12} className="control-page-stack">
        <Typography.Text type="secondary" className="control-versions-context">
          {`当前实例 ${snapshot.currentPurpose} · ${location.origin} · 本次查询 ${formatTime(snapshot.collectedAt)}`}
        </Typography.Text>
        {target === 'client' ? devicePanel(snapshot, state) : null}
        <Card size="small" title="组件版本对照" extra={<Space size={8}>
          <Checkbox checked={state.onlyDiff} onChange={event => patch(target, { onlyDiff: event.target.checked })}>仅显示差异</Checkbox>
          <Typography.Text type="secondary">{`显示 ${visible.length} / 共 ${rows.length} 个组件`}</Typography.Text>
        </Space>}>
          {visible.length ? <Table<VersionComponent> rowKey="componentId" size="small" pagination={false} dataSource={visible}
            columns={columns} scroll={{ x: 'max-content' }}
            expandable={{
              expandedRowKeys: state.expanded ? [state.expanded] : [],
              onExpand: (_expanded, component) => patch(target, { expanded: state.expanded === component.componentId ? '' : component.componentId }),
              expandedRowRender: (component: VersionComponent) => details(target, snapshot, component),
            }} />
            : <Empty description="当前筛选没有可对照的组件" />}
        </Card>
        {target === 'server' && tools.length ? (
          <Card size="small" title="管理工具 · 安装在操作机">
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {tools.map(component => (
                <div key={component.componentId} className="control-versions-tool">
                  <Button type="link" onClick={() => patch(target, { expanded: state.expanded === component.componentId ? '' : component.componentId })}>
                    {component.name}
                  </Button>
                  <Space size={12} wrap>
                    <span><Typography.Text type="secondary">最新制品 </Typography.Text><VersionCellView cell={versionReleaseCell(component, snapshot.catalog.status)} /></span>
                    <span><Typography.Text type="secondary">正式发布版本 </Typography.Text><VersionCellView cell={versionReleaseCell(component, snapshot.catalog.status, true)} /></span>
                    <span><Typography.Text type="secondary">代码变化 </Typography.Text><VersionCellView cell={versionCodeCell(component, snapshot.source)} /></span>
                    <Typography.Text type="secondary">无服务端部署版本上报</Typography.Text>
                  </Space>
                  {state.expanded === component.componentId ? details(target, snapshot, component) : null}
                </div>
              ))}
            </Space>
          </Card>
        ) : null}
        <VersionQualityPanel session={session} />
      </Space>
    )
  }

  const body = (target: VersionSide) => {
    const state = sides[target]
    const snapshot = state.snapshot
    const collection = versionCollectionView(snapshot?.collection)
    const errors = [...(snapshot ? versionErrors(snapshot, target) : []), ...(state.error ? [state.error] : [])]
    return (
      <Space direction="vertical" size={14} className="control-page-stack">
        <Card size="small" className="control-filter-card">
          <div className="control-filter-bar">
            <label className="control-versions-branch">
              <Typography.Text type="secondary" style={{ whiteSpace: 'nowrap' }}>代码仓目标分支</Typography.Text>
              <Input value={state.draft} maxLength={200} aria-label={`${sideLabel[target]}目标分支`} autoComplete="off" spellCheck={false}
                style={{ width: 200 }}
                onChange={event => patch(target, { draft: event.target.value, error: '' })}
                onPressEnter={() => submit(target)} />
            </label>
            <Button type="primary" onClick={() => submit(target)} loading={state.state === 'loading'}>查看分支</Button>
            <Button disabled={!versionCollectEnabled(snapshot?.collection, state.collecting || state.state === 'loading')} loading={state.collecting}
              onClick={() => void collect(target)}>重新采集</Button>
            <Typography.Text type="secondary" role="status" aria-live="polite" className="control-versions-collection" style={{ marginLeft: 'auto' }}>
              {collection.label}{collection.detail ? ` · ${collection.detail}` : ''}
            </Typography.Text>
          </div>
        </Card>
        {errors.length ? <Alert type="error" showIcon message={errors.join('；')} /> : null}
        {snapshot ? <Space direction="vertical" size={14} className="control-page-stack">
          <div className="control-versions-meta-bar">
            <span className="control-versions-meta-item control-versions-read">
              {`代码来源：${versionReadSummary(snapshot.source)} · ${formatTime(snapshot.source.collectedAt)}`}
            </span>
            <span className="control-versions-meta-item control-versions-read">
              {`制品目录：${versionReadSummary(snapshot.catalog)} · ${formatTime(snapshot.catalog.collectedAt)}`}
            </span>
            {versionPurposes.map(purpose => {
              const read = target === 'client' ? snapshot.environments[purpose].clients : snapshot.environments[purpose].server
              return <span key={purpose} className="control-versions-meta-item control-versions-read">
                {`${purpose} ${sideLabel[target]}：${versionReadSummary(read)} · ${formatTime(read.collectedAt)}`}
              </span>
            })}
          </div>
          {table(target, snapshot, state)}
        </Space> : state.state === 'loading'
          ? <Card size="small"><Spin /> <Typography.Text type="secondary">正在读取版本…</Typography.Text></Card>
          : <Card size="small"><Empty description={state.state === 'failed' ? '版本查询失败，请重新查询' : '尚未查询版本'} /></Card>}
      </Space>
    )
  }

  return (
    <Tabs activeKey={side} onChange={key => setSide(key as VersionSide)} items={[
      { key: 'server', label: sideLabel.server, forceRender: true, children: body('server') },
      { key: 'client', label: sideLabel.client, forceRender: true, children: body('client') },
    ]} />
  )
}
