// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { visibleRefresh } from '../../data/visible-refresh.js'
import { Alert, Button, Card, Empty, Modal, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ClientUpdateResult } from '../../../../../operations/applications/deployment/contracts/client-update.js'
import { isControlPushEligibleNode, type NodeState } from '../../../../../operations/devices/contracts/device.js'
import { createClientUpdatesApi, newClientUpdateRequest } from '../../data/client-updates.js'
import { clientUpdateDeviceLabels, clientUpdateOutcomeLabels, clientUpdateProgress, clientUpdateSummary, formatTime, staleReportText } from './push-model.js'
import type { ClientPageSession } from '../../shell/session.js'

export type ClientPushSelection = { nodeIds: string[] } | { groupId: string }
export interface ClientPushRequest {
  selection?: ClientPushSelection
  recordId?: string
  label: string
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

export function ClientPushModal({ open, request, nodes, session, onClose }: {
  open: boolean
  request?: ClientPushRequest
  nodes: NodeState[]
  session: ClientPageSession
  onClose: () => void
}) {
  const api = useMemo(() => createClientUpdatesApi(session), [session])
  const sessionState = useSyncExternalStore(session.subscribe, session.snapshot, session.snapshot)
  const [update, setUpdate] = useState<ClientUpdateResult>()
  const [expired, setExpired] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [progressError, setProgressError] = useState('')
  const [status, setStatus] = useState('')
  const [startPending, setStartPending] = useState(false)
  const sequence = useRef(0)
  const refreshSequence = useRef(0)
  const selectionKey = request ? JSON.stringify(request.recordId ? { recordId: request.recordId } : request.selection) : ''
  const userId = sessionState.status === 'authenticated' ? sessionState.session.userId : ''
  const nodeName = (id: string) => nodes.find(node => node.id === id)?.hostname ?? id
  const applyUpdate = useCallback((value: ClientUpdateResult) => {
    setUpdate(value)
    setExpired(!value.authorizedAt && Date.parse(value.selection.requestExpiresAt) <= Date.now())
  }, [])

  const previewSelection = useCallback(async (frozen: Awaited<ReturnType<ReturnType<typeof createClientUpdatesApi>['select']>>, signal: AbortSignal): Promise<ClientUpdateResult> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const input = newClientUpdateRequest(frozen)
      try {
        const value = await api.preview(input, signal)
        if (attempt === 0 && !value.authorizedAt && Date.parse(value.selection.requestExpiresAt) <= Date.now()) continue
        return value
      } catch (caught) {
        if (attempt === 0 && errorMessage(caught).includes('expired')) continue
        throw caught
      }
    }
    throw new Error('client update preview retry exhausted')
  }, [api])

  useEffect(() => {
    if (!open || !request) { refreshSequence.current++; setUpdate(undefined); setExpired(false); setLoading(false); setError(''); setProgressError(''); setStatus(''); return }
    const current = ++sequence.current, controller = new AbortController()
    let mounted = true
    refreshSequence.current++
    setUpdate(undefined); setExpired(false); setLoading(true); setError(''); setProgressError(''); setStatus(''); setStartPending(false)
    void (async () => {
      try {
        const value = request.recordId
          ? await api.run(request.recordId, false, controller.signal)
          : await previewSelection(await api.select({ ...request.selection!, allLatest: true, targets: [] }, controller.signal), controller.signal)
        if (mounted && sequence.current === current && !controller.signal.aborted) applyUpdate(value)
      } catch (caught) {
        if (mounted && sequence.current === current && !controller.signal.aborted) setError(errorMessage(caught))
      } finally {
        if (mounted && sequence.current === current && !controller.signal.aborted) setLoading(false)
      }
    })()
    return () => { mounted = false; controller.abort() }
  }, [api, applyUpdate, open, previewSelection, request, selectionKey])

  const refresh = useCallback(async () => {
    if (!update) return
    const current = ++refreshSequence.current
    try {
      const value = await api.run(update.id, false)
      if (current === refreshSequence.current && value.id === update.id) {
        applyUpdate(value)
        setProgressError('')
      }
    } catch (caught) {
      if (current === refreshSequence.current) setProgressError(`进度读取失败：${errorMessage(caught)}`)
    }
  }, [api, applyUpdate, update])

  const active = Boolean(update?.authorizedAt && update.devices.some(device => ['pending', 'preparing', 'prepared', 'applying'].includes(device.status)))
  useEffect(() => { if (!active) setProgressError('') }, [active])
  useEffect(() => {
    if (!open || !active) return
    return visibleRefresh(refresh)
  }, [active, open, refresh])

  const authorize = async () => {
    if (!update) return
    const current = ++refreshSequence.current
    setStartPending(true); setStatus('正在授权…'); setError(''); setProgressError('')
    try {
      const value = await api.run(update.id, true)
      if (current !== refreshSequence.current) return
      applyUpdate(value)
      setStatus(value.outcome === 'prepared' ? '推送已完成，客户端重启后生效'
        : value.outcome === 'failed' ? '推送失败'
          : value.outcome === 'superseded' ? '目标已被新推送替换，本次无需继续等待'
            : '已授权，正在后台执行')
    } catch (caught) {
      setStatus('')
      setError(errorMessage(caught))
    } finally { setStartPending(false) }
  }

  const owner = update?.ownerUserId === userId
  const summary = update && clientUpdateSummary(update)
  const progress = update ? clientUpdateProgress(update) : ''
  const actionable = Boolean(update && !update.authorizedAt && !expired && update.devices.some(device => ['preview', 'pending'].includes(device.status)))
  const actionReason = update && !owner ? `只读：创建人 ${update.ownerUserId}，仅创建人可授权`
    : expired ? '预览已过期，请关闭后重新预览' : !actionable ? '没有可授权的客户端目标' : undefined
  const shortId = (value: string) => value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
  const metricItems = [
    { label: '目标客户端', value: summary?.devices ?? 0, tone: '' },
    { label: '待处理', value: summary?.waiting ?? 0, tone: '' },
    { label: '已推送待重启', value: summary?.awaitingRestart ?? 0, tone: (summary?.awaitingRestart ?? 0) > 0 ? 'is-info' : '' },
    { label: '重启生效中', value: summary?.applying ?? 0, tone: (summary?.applying ?? 0) > 0 ? 'is-info' : '' },
    { label: '已生效', value: summary?.applied ?? 0, tone: (summary?.applied ?? 0) > 0 ? 'is-success' : '' },
    { label: '已是目标版本', value: summary?.alreadyTarget ?? 0, tone: '' },
    { label: '已被替换', value: summary?.superseded ?? 0, tone: '' },
    { label: '失败 / 不可推送', value: summary?.failed ?? 0, tone: (summary?.failed ?? 0) > 0 ? 'is-danger' : '', tip: '失败、回退、取消或不可推送' },
  ]
  return <Modal open={open} centered title={request?.label ?? '推送与生效'} width={960} style={{ maxWidth: 'calc(100vw - 32px)' }}
    styles={{ body: { maxHeight: 'calc(100vh - 210px)', overflowY: 'auto' } }}
    onCancel={onClose} footer={[
      <Button key="close" onClick={onClose}>关闭</Button>,
      update?.authorizedAt ? <Button key="refresh" onClick={() => void refresh()}>刷新状态</Button> : (
        <Tooltip key="authorize" title={actionReason}>
          <span><Button type="primary" loading={startPending} disabled={!actionable || !owner} onClick={() => void authorize()}>授权推送</Button></span>
        </Tooltip>
      ),
    ]}>
    {loading ? <Space><Spin /><Typography.Text>正在生成冻结预览…</Typography.Text></Space> : null}
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {progressError ? <Alert style={{ marginTop: 12 }} type="error" showIcon message={progressError} /> : null}
    {status ? <Alert role="status" style={{ marginTop: 12 }} type="info" showIcon message={status} /> : null}
    <div className="control-sr-only" role="status" aria-live="polite" aria-atomic="true" data-client-push-progress>{progress}</div>
    {update ? <Space direction="vertical" size={14} className="control-push" style={{ width: '100%' }}>
      <div className="control-modal-meta">
        <Tag bordered={false} className={`control-status-badge ${update.outcome === 'failed' ? 'is-critical' : update.outcome === 'prepared' ? 'is-healthy' : 'is-info'}`}>
          {clientUpdateOutcomeLabels[update.outcome]}
        </Tag>
        <Tooltip title={`创建人 ID：${update.ownerUserId}`}>
          <span className="control-modal-meta-item">创建人 <code className="control-mono">{shortId(update.ownerUserId)}</code></span>
        </Tooltip>
        <span className="control-modal-meta-item">创建于 {formatTime(update.createdAt)}</span>
        {update.authorizedAt ? <span className="control-modal-meta-item">授权于 {formatTime(update.authorizedAt)}</span> : null}
      </div>
      {!owner ? <Alert type="warning" showIcon message={`只读：该推送由 ${update.ownerUserId} 创建，只有创建人可以授权`} /> : null}
      <div className="control-modal-metrics">
        {metricItems.map(item => (
          <div key={item.label} className="control-modal-metric">
            <div className="control-modal-metric-label">
              <span>{item.label}</span>
              {item.tip ? <Tooltip title={item.tip}><span className="control-info-icon" aria-label={item.tip}>ⓘ</span></Tooltip> : null}
            </div>
            <div className={`control-modal-metric-value ${item.tone}`}>{item.value}</div>
          </div>
        ))}
      </div>
      <Table rowKey={device => device.nodeId} size="small" pagination={false} dataSource={update.devices} scroll={{ x: 'max-content' }} columns={[
        {
          title: '客户端', key: 'node', width: 170,
          render: (_: unknown, device: ClientUpdateResult['devices'][number]) => (
            <Space direction="vertical" size={0}>
              <Typography.Text strong>{nodeName(device.nodeId)}</Typography.Text>
              <Tooltip title={device.nodeId}>
                <Typography.Text type="secondary" className="control-mono">{shortId(device.nodeId)}</Typography.Text>
              </Tooltip>
            </Space>
          ),
        },
        {
          title: '状态', key: 'status', width: 100,
          render: (_: unknown, device: ClientUpdateResult['devices'][number]) => {
            const tone = device.status === 'applied' || device.status === 'already-target' ? 'is-healthy'
              : device.status === 'failed' || device.status === 'rejected' || device.status === 'rolled-back' ? 'is-critical'
                : device.status === 'prepared' || device.status === 'applying' ? 'is-info' : ''
            return <Tag bordered={false} className={`control-status-badge ${tone}`}>{clientUpdateDeviceLabels[device.status]}</Tag>
          },
        },
        {
          title: '推送准备', key: 'prepared', width: 135,
          render: (_: unknown, device: ClientUpdateResult['devices'][number]) => device.status === 'superseded' ? '已替换'
            : device.preparedAt ? `已准备 ${formatTime(device.preparedAt)}`
              : ['pending', 'preparing'].includes(device.status) ? clientUpdateDeviceLabels[device.status] : device.status === 'preview' ? '待推送'
                : device.status === 'already-target' ? '已是目标版本' : '未完成',
        },
        {
          title: '实际生效', key: 'applied', width: 120,
          render: (_: unknown, device: ClientUpdateResult['devices'][number]) => device.appliedAt ? `已生效 ${formatTime(device.appliedAt)}`
            : device.status === 'applying' ? '重启生效中' : device.status === 'prepared' ? '待本地重启' : device.status === 'rolled-back' ? '已回退到原版本' : device.status === 'cancelled' ? '已取消' : device.status === 'already-target' ? '已是目标版本' : device.status === 'failed' ? '失败' : '—',
        },
        {
          title: '说明 / 错误', key: 'error',
          render: (_: unknown, device: ClientUpdateResult['devices'][number]) => {
            const parts = [device.error, device.staleReport ? `迟到报告：${staleReportText(device.staleReport)}` : ''].filter(Boolean)
            return parts.length ? <Typography.Text type={device.error ? 'danger' : 'secondary'} style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{parts.join('；')}</Typography.Text> : '—'
          },
        },
      ]} />
      <Card size="small"
        title={<Space size={8}><span>冻结目标与版本</span><Typography.Text type="secondary">{`${update.selection.nodeIds.length} 台客户端 · ${update.releases.length} 个组件`}</Typography.Text></Space>}>
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {`目标客户端：${update.selection.nodeIds.slice(0, 12).map(nodeName).join('、')}${update.selection.nodeIds.length > 12 ? ` 等 ${update.selection.nodeIds.length} 台` : ''}`}
          </Typography.Text>
          {update.releases.length ? <div className="control-release-grid">
            {update.releases.map(release => (
              <div key={`${release.componentId}@${release.version}`} className="control-release-row" title={`${release.componentId} · ${release.version}`}>
                <span className="control-release-name">
                  {release.componentId} · <span className="control-release-version control-mono">{release.version}</span>
                </span>
              </div>
            ))}
          </div> : <Typography.Text type="secondary">无冻结组件变更</Typography.Text>}
        </Space>
      </Card>
    </Space> : null}
  </Modal>
}

export function ClientUpdateRecordsModal({ open, nodes, session, onClose, onOpen }: {
  open: boolean
  nodes: NodeState[]
  session: ClientPageSession
  onClose: () => void
  onOpen: (id: string) => void
}) {
  const api = useMemo(() => createClientUpdatesApi(session), [session])
  const [records, setRecords] = useState<ClientUpdateResult[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const load = useCallback(async () => {
    const current = ++sequence.current
    setLoading(true); setError('')
    try { const value = await api.list(); if (sequence.current === current) setRecords(value) }
    catch (caught) { if (sequence.current === current) setError(errorMessage(caught)) }
    finally { if (sequence.current === current) setLoading(false) }
  }, [api])
  useEffect(() => { if (open) void load(); else sequence.current++ }, [load, open])
  const eligibleCount = useMemo(() => nodes.filter(isControlPushEligibleNode).length, [nodes])
  const shortId = (value: string) => value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value
  return <Modal open={open} centered title="推送记录" width={1000} style={{ maxWidth: 'calc(100vw - 32px)' }}
    styles={{ body: { maxHeight: 'calc(100vh - 210px)', overflowY: 'auto' } }}
    onCancel={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Space style={{ justifyContent: 'space-between', width: '100%' }}>
        <Typography.Text type="secondary">{`${eligibleCount} 台可推送客户端 · 记录可由任一管理员查看，授权仅限创建人`}</Typography.Text>
        <Button size="small" onClick={() => void load()} loading={loading}>刷新</Button>
      </Space>
      {error ? <Alert type="error" showIcon message={error} /> : null}
      {!loading && !records.length && !error ? <Empty description="没有推送记录" /> : null}
      {records.length ? <Table rowKey="id" size="small" pagination={false} dataSource={records} scroll={{ x: 'max-content' }} columns={[
        { title: '创建时间', key: 'createdAt', width: 165, render: (_: unknown, record: ClientUpdateResult) => formatTime(record.createdAt) },
        {
          title: '创建人', key: 'ownerUserId', width: 130,
          render: (_: unknown, record: ClientUpdateResult) => <Tooltip title={record.ownerUserId}><code className="control-mono">{shortId(record.ownerUserId)}</code></Tooltip>,
        },
        {
          title: '结果', key: 'outcome', width: 100,
          render: (_: unknown, record: ClientUpdateResult) => {
            const tone = record.outcome === 'failed' ? 'is-critical' : record.outcome === 'prepared' ? 'is-healthy' : 'is-info'
            return <Tag bordered={false} className={`control-status-badge ${tone}`}>{clientUpdateOutcomeLabels[record.outcome]}</Tag>
          },
        },
        { title: '客户端', key: 'devices', width: 80, render: (_: unknown, record: ClientUpdateResult) => `${clientUpdateSummary(record).devices} 台` },
        { title: '待重启', key: 'prepared', width: 76, render: (_: unknown, record: ClientUpdateResult) => clientUpdateSummary(record).awaitingRestart },
        { title: '已生效', key: 'applied', width: 76, render: (_: unknown, record: ClientUpdateResult) => clientUpdateSummary(record).applied },
        { title: '已替换', key: 'superseded', width: 76, render: (_: unknown, record: ClientUpdateResult) => clientUpdateSummary(record).superseded },
        {
          title: <Tooltip title="失败、回退、取消或不可推送"><span>失败/中止</span></Tooltip>, key: 'failed', width: 92,
          render: (_: unknown, record: ClientUpdateResult) => clientUpdateSummary(record).failed,
        },
        { title: '操作', key: 'open', width: 76, render: (_: unknown, record: ClientUpdateResult) => <Button size="small" onClick={() => onOpen(record.id)}>查看</Button> },
      ]} /> : null}
    </Space>
  </Modal>
}
