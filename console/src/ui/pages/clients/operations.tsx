// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { visibleRefresh } from '../../data/visible-refresh.js'
import { Alert, App as AntdApp, Button, Card, Empty, Select, Space, Spin, Table, Tag, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { OperationKind, OperationState } from '../../../../../operations/applications/contracts/operations.js'
import { isControlPushEligibleNode } from '../../../../../operations/devices/contracts/device.js'
import type { ClientContext } from './model.js'
import type { ClientPageSession } from '../../shell/session.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { createOperationsApi, newOperationRequestId, type OperationBatch } from '../../data/operations.js'
import { diagnosticFields, operationCountsText, operationHistory, operationKindLabels, operationProgress, operationStatusLabels, type OperationRow } from './operations-model.js'

const kindOptions = (['diagnose', 'collect-logs', 'refresh-state', 'flush-telemetry', 'restart-core'] as OperationKind[])
  .map(value => ({ value, label: operationKindLabels[value] }))
const formatTime = (value: string | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '—'
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

export function ClientOperationsPanel({ context, session, active }: { context: ClientContext; session: ClientPageSession; active: boolean }) {
  const api = useMemo(() => createOperationsApi(session), [session])
  const { modal } = AntdApp.useApp()
  const [lease] = useState(() => createPageLease())
  const sequence = useRef(0)
  const [kind, setKind] = useState<OperationKind>('diagnose')
  const [operations, setOperations] = useState<OperationState[]>([])
  const [batches, setBatches] = useState<OperationBatch[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [downloadingId, setDownloadingId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const eligibleNodes = useMemo(() => context.nodes.filter(isControlPushEligibleNode), [context.nodes])
  const scopeKey = context.group?.id ?? eligibleNodes.map(node => node.id).join(',')
  const nodeName = (nodeId: string) => context.nodes.find(node => node.id === nodeId)?.hostname ?? nodeId

  const load = useCallback(async () => {
    const current = ++sequence.current
    setLoading(true)
    try {
      const [nextOperations, nextBatches] = await Promise.all([api.list(lease.signal()), api.batches(lease.signal())])
      if (!lease.active() || current !== sequence.current) return
      setOperations(nextOperations); setBatches(nextBatches); setLoaded(true); setError('')
    } catch (caught) {
      if (lease.active() && current === sequence.current) { setError(errorMessage(caught)); setLoaded(false) }
    } finally {
      if (lease.active() && current === sequence.current) setLoading(false)
    }
  }, [api, lease])
  useEffect(() => {
    if (!active) return
    setLoaded(false)
    void load()
  }, [active, load, scopeKey])
  useEffect(() => () => lease.dispose(), [lease])

  const history = useMemo(() => operationHistory(batches, operations), [batches, operations])
  const visibleHistory = useMemo(() => history.slice(0, 10), [history])
  const progress = useMemo(() => loaded ? operationProgress(history) : '', [history, loaded])
  const pending = useMemo(() => operations.some(operation => operation.status === 'pending')
    || history.some(entry => entry.counts.accepted > 0), [history, operations])
  useEffect(() => {
    if (!active || !pending || !lease.active()) return
    return visibleRefresh(load)
  }, [active, lease, load, pending])

  const submit = () => {
    const selection = context.group ? { groupId: context.group.id } : { nodeIds: eligibleNodes.map(node => node.id) }
    const execute = async () => {
      setSubmitting(true); setStatus(''); setError('')
      try {
        const batch = await api.create({ requestId: newOperationRequestId(), selection, kind }, lease.signal())
        setStatus(`已下发：受理 ${batch.accepted.length} 个，未接受 ${batch.rejected.length} 个；接受请求不等于执行完成。`)
        await load()
      } catch (caught) {
        setError(errorMessage(caught))
      } finally { setSubmitting(false) }
    }
    if (kind === 'restart-core') {
      modal.confirm({
        title: '重启这些客户端的 Core？',
        content: context.group
          ? '服务端会在提交时按群组最新成员解析目标；重启会使客户端短暂断连，不自动重试。'
          : `将向 ${eligibleNodes.length} 个客户端下发重启；客户端会短暂断连，不自动重试。`,
        okText: '确认重启', cancelText: '取消', okButtonProps: { danger: true },
        onOk: execute,
      })
      return
    }
    void execute()
  }

  const downloadLogs = async (row: OperationRow) => {
    if (!row.operationId) return
    setDownloadingId(row.operationId)
    setError('')
    try {
      const issued = await api.logDownloadUrl(row.operationId, lease.signal())
      if (!lease.active()) return
      const anchor = document.createElement('a')
      anchor.href = issued.downloadUrl
      anchor.download = `${nodeName(row.nodeId)}-${row.operationId}.jsonl.gz`
      anchor.rel = 'noopener noreferrer'
      anchor.click()
    } catch (caught) {
      if (lease.active()) setError(errorMessage(caught))
    } finally {
      if (lease.active()) setDownloadingId(current => current === row.operationId ? null : current)
    }
  }

  const columnsFor = (batchKind: OperationKind) => [
    { title: '客户端', key: 'node', render: (_: unknown, row: OperationRow) => nodeName(row.nodeId) },
    { title: '状态', key: 'status', render: (_: unknown, row: OperationRow) => <Tag>{operationStatusLabels[row.status]}</Tag> },
    {
      title: '回执', key: 'receipt', render: (_: unknown, row: OperationRow) => row.status === 'rejected' ? `未接受：${row.reason ?? '未提供原因'}`
        : row.status === 'accepted' || row.status === 'pending' ? '等待节点执行或上报'
          : row.status === 'succeeded' && batchKind === 'collect-logs' && row.operationId
            ? <Space size={8}><span>已上传</span><Button size="small" loading={downloadingId === row.operationId} onClick={() => void downloadLogs(row)}>下载日志</Button></Space>
            : row.error ?? '已收到回执',
    },
    { title: '完成时间', key: 'completedAt', render: (_: unknown, row: OperationRow) => formatTime(row.completedAt) },
  ]

  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <div className="control-sr-only" role="status" aria-live="polite" aria-atomic="true" data-client-operations-progress>{active ? progress : ''}</div>
    <Alert type="info" showIcon message={context.group
      ? `操作范围：群组 ${context.group.name}（提交时服务端解析成员，不是 selection 冻结）`
      : eligibleNodes.length
        ? `操作范围：${eligibleNodes.length} 个客户端（提交时由服务端逐节点校验）`
        : '当前选中对象由桌面端托管，不参与 Control 运维操作'} />
    <Typography.Text type="secondary">操作与批次记录仅当前管理员可见；接受请求不等于执行完成。</Typography.Text>
    <Space wrap>
      <Select aria-label="操作类型" value={kind} options={kindOptions} style={{ width: 180 }} onChange={value => setKind(value)} />
      <Button type="primary" loading={submitting} disabled={!context.group && !eligibleNodes.length} onClick={submit}>下发操作</Button>
      <Button onClick={() => void load()}>刷新</Button>
      {loading ? <Spin size="small" /> : null}
    </Space>
    {status ? <Typography.Text type="success">{status}</Typography.Text> : null}
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {!loading && !history.length ? <Empty description="没有操作批次" /> : null}
    {visibleHistory.map(({ batch, rows, counts }) => <Card key={batch.id} size="small"
      title={<Space wrap><Tag>{operationKindLabels[batch.kind] ?? batch.kind}</Tag><Typography.Text type="secondary">{formatTime(batch.createdAt)}</Typography.Text>
        <Typography.Text type="secondary">{operationCountsText(counts)}</Typography.Text></Space>}>
      <Table rowKey={row => row.operationId ?? `rejected-${row.nodeId}`} size="small" pagination={false} dataSource={rows} columns={columnsFor(batch.kind)}
        scroll={{ x: 'max-content' }} expandable={{
          rowExpandable: row => Boolean(row.result && Object.keys(row.result).length),
          expandedRowRender: row => <Space direction="vertical" size={4}>{diagnosticFields(row.result).length
            ? diagnosticFields(row.result).map(field => <Typography.Text key={field.key}><strong>{field.key}</strong>：{String(field.value)}</Typography.Text>)
            : <Typography.Text type="secondary">回执没有可展示的标量字段</Typography.Text>}</Space>,
        }} />
    </Card>)}
    {batches.length > 10 ? <Typography.Text type="secondary">仅显示最近 10 个批次；历史接口尚未提供分页。</Typography.Text> : null}
  </Space>
}
