// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Empty, Space, Spin, Tag, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { evidenceItemLimit, type EvidenceOperation, type EvidenceProblem, type EvidenceScope } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { EvidenceContext } from '../diagnostics/evidence-model.js'
import type { EvidenceSession } from '../diagnostics/evidence.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { createEvidenceApi } from '../../data/evidence.js'
import { evidenceScopeLabel, mergeEvidenceTotals, mergeProblems, mergeProblemTotals, type EvidenceTotals } from './evidence-model.js'

import { formatTime, errorMessage } from '../diagnostics/evidence-format.js'

const statusLabels: Record<string, string> = {
  open: '未恢复', recovered: '已恢复', completed: '完成', failed: '失败', 'pending-confirmation': '缺少完成证据',
}
const scopeSummary = (scopes: readonly EvidenceScope[]) => scopes.length > 1 ? `${scopes.length} 项范围` : scopes.length ? evidenceScopeLabel(scopes[0]!) : '范围未知'
function EvidenceMeta({ totals, incomplete }: { totals?: EvidenceTotals; incomplete?: boolean }) {
  if (!totals) return null
  const deduplicated = totals.reportedTotal > totals.total
  return <Space wrap size={4}>
    <Tag title={totals.truncated ? `服务端各节点合计 ${totals.reportedTotal} 条；每条节点结果最多 ${evidenceItemLimit} 条，未返回部分数量未知`
      : deduplicated ? `服务端各节点合计 ${totals.reportedTotal} 条；跨节点同指纹问题已合并，不代表有隐藏条目` : undefined}>{`共 ${totals.total} 条`}</Tag>
    <Tag color={totals.truncated ? 'orange' : incomplete ? 'warning' : undefined}
      title={incomplete ? '存在查询失败的节点；这里只统计成功返回的节点' : `服务端每个节点最多返回 ${evidenceItemLimit} 条`}>
      {totals.truncated ? '已截断' : incomplete ? '仅成功节点' : '未截断'}
    </Tag>
    <Tag>观测 {formatTime(totals.observedAt)}</Tag>
    <Tag>{scopeSummary(totals.scopes)}</Tag>
  </Space>
}

export function ClientEvidencePanel({ context, session, onTrace }: {
  context: EvidenceContext; session: EvidenceSession; onTrace: (traceId: string) => void
}) {
  const api = useMemo(() => createEvidenceApi(session), [session])
  const [lease] = useState(() => createPageLease())
  const sequence = useRef(0)
  const [problems, setProblems] = useState<EvidenceProblem[]>([])
  const [operations, setOperations] = useState<EvidenceOperation[]>([])
  const [totals, setTotals] = useState<{ problems?: EvidenceTotals; operations?: EvidenceTotals }>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [partial, setPartial] = useState<string[]>([])
  const scopeKey = context.group?.id ?? context.nodes.map(node => node.id).join(',')

  const load = useCallback(async () => {
    const current = ++sequence.current
    setLoading(true); setError(''); setPartial([]); setTotals({})
    if (!context.nodes.length) { setProblems([]); setOperations([]); setLoading(false); return }
    try {
      if (context.nodes.length === 1) {
        const nodeId = context.nodes[0]!.id
        const [problemEnvelope, operationEnvelope] = await Promise.all([
          api.problems(nodeId, lease.signal()),
          api.operations(nodeId, lease.signal()),
        ])
        if (!lease.active() || current !== sequence.current) return
        const mergedProblems = mergeProblems([problemEnvelope.items])
        setProblems(mergedProblems)
        setOperations(operationEnvelope.items)
        setTotals({ problems: mergeProblemTotals([problemEnvelope], mergedProblems.length), operations: mergeEvidenceTotals([operationEnvelope]) })
        return
      }
      const nodeIds = context.nodes.map(node => node.id)
      const [problemEnvelope, operationEnvelope] = await Promise.all([
        api.problemsBatch(nodeIds, lease.signal()),
        api.operationsBatch(nodeIds, lease.signal()),
      ])
      if (!lease.active() || current !== sequence.current) return
      const mergedProblems = mergeProblems([problemEnvelope.items])
      setProblems(mergedProblems)
      setOperations(operationEnvelope.items)
      setTotals({ problems: mergeProblemTotals([problemEnvelope], mergedProblems.length), operations: mergeEvidenceTotals([operationEnvelope]) })
    } catch (caught) { if (lease.active() && current === sequence.current) setError(errorMessage(caught)) }
    finally { if (lease.active() && current === sequence.current) setLoading(false) }
  }, [api, context.nodes, lease])
  useEffect(() => { void load() }, [load, scopeKey])
  useEffect(() => () => lease.dispose(), [lease])

  if (!context.nodes.length) return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <Alert type="info" showIcon message="未选择查询节点" description="当前上下文没有可查询的客户端，未发送证据查询；这不是查询失败，也不是空结果。" />
  </Space>

  const allFailed = !loading && partial.length === context.nodes.length
  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <Alert type="info" showIcon message={`查询范围：${context.nodes.length} 个节点· 每节点最多 ${evidenceItemLimit} 条`}
      description="total/truncated/observedAt/scope 来自接口响应；空结果不代表没有错误，查询失败与空列表分开显示。" />
    <Space wrap><Button onClick={() => void load()}>刷新证据</Button>{loading ? <Spin size="small" /> : null}</Space>
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {partial.length ? <Alert type="warning" showIcon message={`${partial.length} 个节点证据查询失败：${partial.slice(0, 8).join('、')}${partial.length > 8 ? '…' : ''}`} /> : null}
    <Card size="small" title={<Space wrap size={4}><span>{`问题证据 · ${problems.length}`}</span><EvidenceMeta totals={totals.problems} incomplete={partial.length > 0} /></Space>}>
      {!loading && !problems.length ? <Empty description={allFailed ? '证据查询失败，未获得节点问题证据' : '没有返回问题证据；这不等于没有错误'} /> : <Space direction="vertical" size={8} style={{ width: '100%' }}>
        {problems.map(problem => <Card key={problem.fingerprint} size="small" type="inner"
          title={<Space wrap><Tag>{statusLabels[problem.status] ?? problem.status}</Tag><Typography.Text strong>{problem.name}</Typography.Text>
            <Typography.Text type="secondary">{problem.componentId}</Typography.Text></Space>}
          extra={problem.latestTraceId ? <Button size="small" type="link" onClick={() => onTrace(problem.latestTraceId)}>打开 Trace</Button> : null}>
          <Space direction="vertical" size={4}>
            <Typography.Text>{problem.error}</Typography.Text>
            <Typography.Text type="secondary">{problem.count} 次 · {problem.nodeIds.length} 个节点 · 版本 {problem.versions.join(', ') || '—'}</Typography.Text>
            <Typography.Text type="secondary">最近 {formatTime(problem.lastSeenAt)} · 最早 {formatTime(problem.firstSeenAt)}</Typography.Text>
          </Space>
        </Card>)}
      </Space>}
    </Card>
    <Card size="small" title={<Space wrap size={4}><span>{`操作证据 · ${operations.length}`}</span><EvidenceMeta totals={totals.operations} incomplete={partial.length > 0} /></Space>}>
      {!loading && !operations.length ? <Empty description={allFailed ? '证据查询失败，未获得节点操作证据' : '没有返回操作证据'} /> : <Space direction="vertical" size={8} style={{ width: '100%' }}>
        {operations.map(operation => <Card key={`${operation.nodeId}/${operation.operationId}`} size="small" type="inner"
          title={<Space wrap><Tag>{statusLabels[operation.status] ?? operation.status}</Tag>
            <Typography.Text code>{operation.operationId}</Typography.Text><Typography.Text type="secondary">{operation.nodeId}</Typography.Text>
          </Space>}>
          <Space direction="vertical" size={4}>
            <Typography.Text type="secondary">{formatTime(operation.startedAt)} → {formatTime(operation.endedAt)} · {operation.components.map(component => `${component.id}@${component.version}`).join(', ')}</Typography.Text>
            {operation.traceIds.length ? <Space wrap>{operation.traceIds.map(traceId => <Button key={traceId} size="small" onClick={() => onTrace(traceId)}>打开 Trace {traceId.slice(0, 12)}…</Button>)}</Space>
              : <Typography.Text type="secondary">没有关联 Trace</Typography.Text>}
            {operation.firstFailure?.error ? <Alert type="error" showIcon message={operation.firstFailure.error.message} /> : null}
          </Space>
        </Card>)}
      </Space>}
    </Card>
  </Space>
}
