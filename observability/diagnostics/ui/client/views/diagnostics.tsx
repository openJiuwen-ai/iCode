// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { useEffect, useState } from 'react'
import { Button, Input, Table, Tag, Tooltip, Typography } from 'antd'
import { ApiOutlined, AppstoreOutlined, CheckOutlined, CloudOutlined, CopyOutlined, InfoCircleOutlined, RadarChartOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import type { LocalState } from '../../../../../framework/client/shared/local-state/local-state.js'
import { browserTelemetryState } from '../../../../telemetry/src/adapters/browser/telemetry.js'

interface DiagnosticsViewProps {
  state?: LocalState
  error: string
  online: boolean
  localOnline?: boolean
  extensionError: string
  onRefresh: () => void
}

type PillTone = 'ok' | 'warn' | 'err' | 'neu'

const diagnosticsCss = `
.diag-l1-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:18px}
.diag-l1-title{margin:0;font-size:22px;font-weight:650;letter-spacing:-.015em;line-height:1.25;color:var(--ui-color-text)}
.diag-l1-actions{display:flex;align-items:center;gap:8px}
.diag-l1-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:0 0 18px}
@media(max-width:1080px){.diag-l1-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:600px){.diag-l1-kpis{grid-template-columns:1fr}}
.diag-l1-kpi{padding:14px 16px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);display:grid;gap:10px;min-width:0}
.diag-l1-kpi-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.diag-l1-kpi-label{display:inline-flex;align-items:center;gap:7px;font-size:13px;font-weight:550;color:var(--ui-color-text-secondary);min-width:0}
.diag-l1-kpi-icon{width:24px;height:24px;border-radius:7px;display:inline-grid;place-items:center;flex:none;background:var(--ui-color-surface-sunken);border:1px solid var(--ui-color-divider);color:var(--ui-color-muted);font-size:13px}
.diag-l1-kpi-meta{font-family:var(--ui-font-family-mono);font-size:12px;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.diag-l1-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
.diag-l1-card-title{display:inline-flex;align-items:center;gap:8px}
.diag-l1-card-controls{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.diag-l1-trace{margin-top:16px;border:var(--ui-border-block);border-radius:var(--ui-radius-card);background:var(--ui-color-surface);box-shadow:var(--ui-shadow-block);overflow:hidden}
.diag-l1-trace>summary{list-style:none;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;cursor:pointer;user-select:none;font-size:13.5px;font-weight:600;color:var(--ui-color-text);transition:background-color .14s ease}
.diag-l1-trace>summary::-webkit-details-marker{display:none}
.diag-l1-trace>summary:hover{background:var(--ui-color-fill)}
.diag-l1-trace-summary-meta{font-family:var(--ui-font-family-mono);font-size:12px;font-weight:500;color:var(--ui-color-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.diag-l1-trace-body{padding:0 16px 16px;display:grid;gap:10px;border-top:1px solid var(--ui-color-divider)}
.diag-l1-trace-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:10px;font-size:12px;color:var(--ui-color-muted)}
.diag-l1-pre{margin:0;padding:12px 14px;border-radius:var(--ui-radius);border:1px solid var(--ui-color-border);background:var(--ui-color-surface-sunken);color:var(--ui-color-text);font-family:var(--ui-font-family-mono);font-size:12px;line-height:1.6;max-height:280px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere}
.diag-l1-alert{display:flex;align-items:center;gap:10px;padding:12px 16px;margin:0 0 16px;border-radius:var(--ui-radius-card);border:1px solid color-mix(in srgb,var(--ui-color-danger) 28%,transparent);background:var(--ui-color-danger-soft);color:var(--ui-color-danger);font-size:13px;line-height:1.5}
`

function statusPill(label: string, tone: PillTone) {
  return <span className="ui-pill" data-dot="true" data-tone={tone}>{label}</span>
}

function healthPill(health: string) {
  const tone: PillTone = health === 'healthy' ? 'ok' : health === 'critical' ? 'err' : 'neu'
  const label = health === 'healthy' ? '正常' : health === 'critical' ? '异常' : health
  return statusPill(label, tone)
}

export function DiagnosticsView({ state, error, online, localOnline = online, extensionError, onRefresh }: DiagnosticsViewProps) {
  const [observation, setObservation] = useState(browserTelemetryState)
  const [filterMode, setFilterMode] = useState<'all' | 'abnormal'>('all')
  const [searchText, setSearchText] = useState('')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  useEffect(() => {
    const timer = setInterval(() => setObservation(browserTelemetryState()), 1_000)
    return () => clearInterval(timer)
  }, [])

  const components = state?.components ?? []
  const abnormalComponents = components.filter(item => item.health !== 'healthy')
  const healthyCount = components.length - abnormalComponents.length
  const needle = searchText.trim().toLocaleLowerCase()
  const filteredComponents = components.filter(item => {
    if (filterMode === 'abnormal' && item.health === 'healthy') return false
    if (!needle) return true
    return [item.id, item.type, item.version, item.health].some(part => String(part ?? '').toLocaleLowerCase().includes(needle))
  })

  const obsSummary = `SDK 排队 ${Number.isFinite(observation.queued) ? observation.queued : '未知'} · 上传中 ${observation.inFlight} · 丢弃 ${observation.dropped} · 失败 ${observation.failed} · 超时 ${observation.timedOut} · 无效 ${observation.invalid}`
  const localStatus = error ? { label: '无法连接', tone: 'err' as const } : state ? (localOnline ? { label: '已连接', tone: 'ok' as const } : { label: '未连接', tone: 'err' as const }) : { label: '连接中', tone: 'neu' as const }
  const cloudStatus = error ? { label: '未知', tone: 'neu' as const } : state ? (online ? { label: '已连接', tone: 'ok' as const } : { label: '离线', tone: 'warn' as const }) : { label: '连接中', tone: 'neu' as const }
  const obsStatus = observation.lastError ? { label: '上报异常', tone: 'warn' as const } : observation.lastReportedAt ? { label: '运行正常', tone: 'ok' as const } : { label: '等待上报', tone: 'neu' as const }
  const componentStatus = !state ? { label: error ? '未读取' : '加载中', tone: 'neu' as const } : abnormalComponents.length > 0 ? { label: `${abnormalComponents.length} 项异常`, tone: 'err' as const } : { label: '全部正常', tone: 'ok' as const }

  const rawSnapshot = JSON.stringify({
    connectivity: { localOnline, online, error: error || undefined, extensionError: extensionError || undefined },
    node: state?.node ? { id: state.node.id, hostname: state.node.hostname, lastSeenAt: state.node.lastSeenAt } : null,
    browserObservation: observation,
    components: {
      total: components.length,
      healthy: healthyCount,
      abnormal: abnormalComponents.map(item => ({ id: item.id, type: item.type, version: item.version, health: item.health })),
    },
  }, null, 2)

  const copySnapshot = async () => {
    if (!navigator.clipboard?.writeText) {
      setCopyState('failed')
      return
    }
    try {
      await navigator.clipboard.writeText(rawSnapshot)
      setCopyState('copied')
      setTimeout(() => setCopyState('idle'), 1800)
    } catch {
      setCopyState('failed')
    }
  }

  const copyLabel = copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制诊断信息'

  return <>
    <style>{diagnosticsCss}</style>
    <div className="diag-l1-head">
      <h2 id="connection-heading" className="diag-l1-title">系统诊断</h2>
      <div className="diag-l1-actions">
        <Button icon={copyState === 'copied' ? <CheckOutlined /> : <CopyOutlined />} onClick={() => void copySnapshot()}>{copyLabel}</Button>
        <Button icon={<ReloadOutlined />} onClick={onRefresh}>刷新</Button>
      </div>
    </div>

    <div className="diag-summary-grid diag-l1-kpis" role="region" aria-labelledby="connection-heading">
      <div className="diag-stat-card diag-l1-kpi">
        <div className="diag-stat-head diag-l1-kpi-top">
          <span className="diag-l1-kpi-label"><span className="diag-l1-kpi-icon" aria-hidden="true"><ApiOutlined /></span>本地服务</span>
          {statusPill(localStatus.label, localStatus.tone)}
        </div>
        <div className="diag-stat-meta diag-l1-kpi-meta">{state?.node ? `${state.node.hostname} · ${state.node.id.slice(0, 8)}` : '等待节点握手'}</div>
      </div>
      <div className="diag-stat-card diag-l1-kpi">
        <div className="diag-stat-head diag-l1-kpi-top">
          <span className="diag-l1-kpi-label"><span className="diag-l1-kpi-icon" aria-hidden="true"><CloudOutlined /></span>云端服务</span>
          {statusPill(cloudStatus.label, cloudStatus.tone)}
        </div>
        <div className="diag-stat-meta diag-l1-kpi-meta">{state?.node ? `最后在线 ${new Date(state.node.lastSeenAt).toLocaleString()}` : '尚未同步'}</div>
      </div>
      <div className="diag-stat-card diag-l1-kpi" aria-labelledby="browser-observation-heading">
        <div className="diag-stat-head diag-l1-kpi-top">
          <span id="browser-observation-heading" className="diag-l1-kpi-label">
            <span className="diag-l1-kpi-icon" aria-hidden="true"><RadarChartOutlined /></span>
            <span>浏览器观测</span>
            <Tooltip title={obsSummary}><InfoCircleOutlined style={{ color: 'var(--ui-color-muted)', fontSize: 13 }} /></Tooltip>
          </span>
          {statusPill(obsStatus.label, obsStatus.tone)}
        </div>
        <div className="diag-stat-meta diag-l1-kpi-meta">{observation.lastError || (observation.lastReportedAt ? `最近上报 ${new Date(observation.lastReportedAt).toLocaleTimeString()}` : '尚无本机接收记录')}</div>
      </div>
      <div className="diag-stat-card diag-l1-kpi">
        <div className="diag-stat-head diag-l1-kpi-top">
          <span className="diag-l1-kpi-label"><span className="diag-l1-kpi-icon" aria-hidden="true"><AppstoreOutlined /></span>组件健康</span>
          {statusPill(componentStatus.label, componentStatus.tone)}
        </div>
        <div className="diag-stat-meta diag-l1-kpi-meta">{state ? `${healthyCount} / ${components.length} 正常` : '等待组件清单'}</div>
      </div>
    </div>

    {error && <p className="error diag-l1-alert" role="alert">{error}</p>}

    <section aria-labelledby="components-heading" className="panel">
      <div className="diag-l1-card-head">
        <div className="diag-l1-card-title">
          <h2 id="components-heading" style={{ margin: 0, fontSize: 'var(--ui-font-size-h3)', fontWeight: 650 }}>组件清单</h2>
          <span className="ui-count-badge">{components.length}</span>
        </div>
        <div className="diag-l1-card-controls">
          <div className="ui-seg" role="group" aria-label="组件健康筛选">
            <button type="button" aria-pressed={filterMode === 'all'} onClick={() => setFilterMode('all')}>全部</button>
            <button type="button" aria-pressed={filterMode === 'abnormal'} onClick={() => setFilterMode('abnormal')}>异常 {abnormalComponents.length}</button>
          </div>
          <Input allowClear value={searchText} onChange={event => setSearchText(event.target.value)} prefix={<SearchOutlined style={{ color: 'var(--ui-color-muted)' }} />} placeholder="搜索组件" style={{ width: 200 }} aria-label="搜索组件" />
        </div>
      </div>
      <Table rowKey="id" size="middle" pagination={false} loading={!state && !error}
        dataSource={filteredComponents}
        locale={{ emptyText: state ? (searchText || filterMode === 'abnormal' ? '没有匹配的组件。' : '尚未安装组件。') : error ? '组件清单尚未读取，请恢复连接后重新检查。' : '正在读取组件清单…' }}
        columns={[
          { title: '组件', dataIndex: 'id', key: 'id', render: (id: string) => <span style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', fontWeight: 550 }}>{id}</span> },
          { title: '类型', dataIndex: 'type', key: 'type', render: (type: string) => <Tag>{type}</Tag> },
          { title: '版本', dataIndex: 'version', key: 'version', render: (version: string) => <Typography.Text copyable={{ text: version }} style={{ fontFamily: 'var(--ui-font-family-mono)', fontSize: 'var(--ui-font-size-caption)', color: 'var(--ui-color-text-secondary)' }}>{version}</Typography.Text> },
          { title: '健康', dataIndex: 'health', key: 'health', align: 'right', render: (health: string) => healthPill(health) },
        ]} />
    </section>

    <details className="diag-l1-trace">
      <summary>
        <span>原始诊断快照与观测日志</span>
        <span className="diag-l1-trace-summary-meta">{obsSummary}</span>
      </summary>
      <div className="diag-l1-trace-body">
        <div className="diag-l1-trace-bar">
          <span>JSON 诊断快照</span>
          <Button size="small" icon={copyState === 'copied' ? <CheckOutlined /> : <CopyOutlined />} onClick={() => void copySnapshot()}>{copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制快照'}</Button>
        </div>
        <pre className="diag-l1-pre">{rawSnapshot}</pre>
      </div>
    </details>

    {extensionError && <p className="error diag-l1-alert" role="alert" style={{ marginTop: 16 }}>扩展加载失败：{extensionError}</p>}
  </>
}
