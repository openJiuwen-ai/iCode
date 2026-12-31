// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Alert, Button, Card, Empty, Input, Space, Spin, Table, Tooltip, Typography } from 'antd'
import { useEffect, useMemo, useState } from 'react'
import { telemetryRecordIdentity, type TelemetryQueryResult } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { ServerLogQueryResult } from '../../../../../observability/telemetry/contracts/server-logs.js'
import { createEvidenceApi } from '../../data/evidence.js'
import { createServerLogsApi } from '../../data/server-logs.js'
import type { ClientPageSession } from '../../shell/session.js'
import { groupTraces, mergeTelemetry } from '../diagnostics/evidence-model.js'
import { TraceWaterfall } from '../diagnostics/trace-waterfall.js'
import { diagnosisId, observedFailures } from '../diagnostics/diagnosis-model.js'
import type { ObservationStorageAlert } from './model.js'

export function DiagnosisSearch({ traceId, onSearch, onClear }: {
  traceId?: string
  onSearch: (id: string) => void
  onClear?: () => void
}) {
  const [draft, setDraft] = useState(traceId ?? '')
  const [invalid, setInvalid] = useState(false)
  return <Card size="small">
    <form className="control-filter-bar" onSubmit={event => {
      event.preventDefault()
      const id = diagnosisId(draft)
      setInvalid(!id)
      if (id) onSearch(id)
    }}>
      <Input aria-label="诊断 ID" placeholder="输入诊断 ID 或粘贴含 ID 的报错" value={draft}
        onChange={event => { setDraft(event.target.value); setInvalid(false) }}
        status={invalid ? 'error' : undefined} className="control-filter-search" allowClear />
      <Button type="primary" htmlType="submit">查找证据</Button>
      {onClear ? <Button onClick={onClear}>返回 Trace 列表</Button> : null}
    </form>
    {invalid ? <Typography.Text type="danger" role="alert">请输入有效的 32 位诊断 ID</Typography.Text> : null}
  </Card>
}

type Source<T> = { value: T } | { error: string }
const readSource = async <T,>(read: Promise<T>): Promise<Source<T>> => {
  try { return { value: await read } }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) } }
}

export function ServerDiagnosis({ session, traceId, active, observationStatus, onJumpLogs }: {
  session: Pick<ClientPageSession, 'request'>
  traceId: string
  active: boolean
  observationStatus?: ObservationStorageAlert
  onJumpLogs?: (scope: { traceId: string; componentId?: string }) => void
}) {
  const evidenceApi = useMemo(() => createEvidenceApi(session), [session])
  const logApi = useMemo(() => createServerLogsApi(session), [session])
  const [trace, setTrace] = useState<Source<TelemetryQueryResult>>()
  const [pendingChunks, setPendingChunks] = useState<number>()
  const [logs, setLogs] = useState<Source<ServerLogQueryResult>>()
  const [reload, setReload] = useState(0)
  const [archive, setArchive] = useState<Source<TelemetryQueryResult>>()
  const [archiveTime, setArchiveTime] = useState('')
  const [archiveCenter, setArchiveCenter] = useState<number>()
  const [archiveLoading, setArchiveLoading] = useState(false)

  useEffect(() => {
    if (!active) return
    const abort = new AbortController()
    setTrace(undefined)
    setPendingChunks(undefined)
    setLogs(undefined)
    void readSource(evidenceApi.telemetry({ traceId, limit: 1_000 }, abort.signal, setPendingChunks))
      .then(result => { if (!abort.signal.aborted) setTrace(result) })
    void readSource(logApi.query({ traceId, limit: 200 }, abort.signal))
      .then(result => { if (!abort.signal.aborted) setLogs(result) })
    return () => abort.abort()
  }, [active, evidenceApi, logApi, reload, traceId])

  const traceValue = trace && 'value' in trace ? trace.value : undefined
  const logValue = logs && 'value' in logs ? logs.value : undefined
  useEffect(() => {
    if (!active || archiveCenter === undefined) return
    const abort = new AbortController()
    const hour = 60 * 60 * 1000
    setArchive(undefined)
    setArchiveLoading(true)
    void readSource(evidenceApi.telemetry({
      traceId, limit: 1_000,
      since: new Date(archiveCenter - hour).toISOString(),
      until: new Date(archiveCenter + hour).toISOString(),
    }, abort.signal)).then(result => {
      if (abort.signal.aborted) return
      setArchive(result)
      setArchiveLoading(false)
    })
    return () => abort.abort()
  }, [active, archiveCenter, evidenceApi, reload, traceId])

  const evidence = useMemo(() => {
    const sources = [traceValue, archive && 'value' in archive ? archive.value : undefined]
    return mergeTelemetry(sources.filter(value => value !== undefined))
  }, [archive, traceValue])
  const group = useMemo(() => groupTraces(evidence.records)[0], [evidence])
  const failures = useMemo(() => observedFailures(evidence.records), [evidence])
  const logErrors = useMemo(() => {
    const grouped = new Map<string, { log: ServerLogQueryResult['items'][number]; count: number }>()
    for (const log of logValue?.items ?? []) {
      if (log.level !== 'error') continue
      const key = JSON.stringify([log.process, log.componentId, log.message])
      grouped.set(key, { log, count: 1 + (grouped.get(key)?.count ?? 0) })
    }
    return [...grouped.values()].reverse()
  }, [logValue])
  const logAnchor = logErrors[0]?.log.at ?? logValue?.items.at(-1)?.at
  const archiveCandidate = Date.parse(archiveTime || logAnchor || '')
  const archiveComplete = archive && 'value' in archive
  const archiveSearched = Boolean(archiveComplete || traceValue?.traceCoverage)
  const traceAbsence = archiveComplete ? '所选时段的热存储和归档均未找到匹配的 Trace'
    : archiveSearched
      ? (logValue?.items.length ? '已找到日志，当前热存储与归档均未找到匹配的 Trace' : '当前热存储与归档均未找到匹配的 Trace')
      : (logValue?.items.length ? '已找到日志，热存储未找到匹配的 Trace' : '热存储未找到匹配的 Trace')
  const hasEvidence = Boolean(group || logValue?.items.length)
  const queryFailed = Boolean(trace && 'error' in trace || logs && 'error' in logs)
  const emptySummary = queryFailed ? '部分证据查询失败'
    : hasEvidence ? '已找到关联记录，未记录明确的失败原因' : '暂未找到此诊断 ID 的证据'

  return <Space direction="vertical" size={12} style={{ width: '100%' }}>
    <Card size="small" title="诊断结果"
      extra={<Space wrap><Typography.Text copyable code>{traceId}</Typography.Text>
        <Button size="small" onClick={() => setReload(value => value + 1)} disabled={!trace || !logs}>重新查询</Button>
        <Tooltip title="按同一个 ID 查询当前保留的 Trace 和已脱敏服务端日志。覆盖范围受采集和保留策略限制。">
          <span className="control-info-icon" aria-label="诊断证据范围">ⓘ</span>
        </Tooltip>
      </Space>}>
      {!trace && pendingChunks && <Typography.Text role="status">正在建立归档索引，剩余 {pendingChunks} 个分块</Typography.Text>}
      {!trace || !logs ? <Spin aria-label="读取诊断证据" /> : null}
      {failures.length ? <Space direction="vertical" size={8}>
        {failures.map(record => <div key={telemetryRecordIdentity(record)}>
          <Typography.Text strong>{record.attributes?.['result.outcome'] === 'cancelled'
            ? '请求连接已中断' : record.error?.message || record.name}</Typography.Text>
          <div><Typography.Text type="secondary">
            {record.componentId}@{record.version} · {record.kind === 'event' ? '事件 ' : ''}{record.name}{record.error?.type ? ' · ' + record.error.type : ''}
          </Typography.Text></div>
        </div>)}
      </Space> : logErrors.length ? <Space direction="vertical" size={8}>
        {logErrors.slice(0, 5).map(({ log, count }) => <div key={log.seq}>
          <Typography.Paragraph strong ellipsis={{ rows: 2, expandable: true }}>{log.message}</Typography.Paragraph>
          <div><Typography.Text type="secondary">
            {log.componentId} · 日志来源{count > 1 ? ' · ' + count + ' 次' : ''}
          </Typography.Text></div>
        </div>)}
      </Space> : trace && logs
        ? <Typography.Text>{emptySummary}</Typography.Text> : null}
    </Card>
    {observationStatus?.cause === 'retention'
      ? <Alert type="info" showIcon message={`环境热存储已轮换 ${observationStatus.value} 条重要记录，可按报错时间查归档`} />
      : observationStatus ? <Alert type="warning" showIcon message={`${observationStatus.title} · ${observationStatus.meta}`} /> : null}
    {logValue?.health.gap ? <Alert type="warning" showIcon message="环境的服务端日志采集存在缺口" /> : null}
    {evidence.truncated || logValue?.truncated
      ? <Alert type="warning" showIcon message="部分证据达到查询上限" /> : null}
    <Card size="small" title="Trace">
      {trace && 'error' in trace ? <Alert type="error" showIcon message={'Trace 查询失败 · ' + trace.error} /> : null}
      {group ? <TraceWaterfall group={group} truncated={evidence.truncated} onJumpLogs={onJumpLogs} />
        : traceValue ? <Empty description={traceAbsence} /> : !trace ? <Spin /> : null}
      {trace && (!group || group.orphan || archiveCenter !== undefined) ? <Space direction="vertical" size={8}>
        <Space wrap>
          <Input type="datetime-local" aria-label="报错时间（本地时间）" value={archiveTime} onChange={event => setArchiveTime(event.target.value)} />
          <Button size="small" loading={archiveLoading} disabled={!Number.isFinite(archiveCandidate)}
            onClick={() => archiveCenter === archiveCandidate ? setReload(value => value + 1) : setArchiveCenter(archiveCandidate)}>
            {archiveTime || !logAnchor ? '查询归档' : '按日志时间查询归档'}
          </Button>
          <Tooltip title="归档按报错时间前后各一小时查找。日历使用本地时区。"><span className="control-info-icon" tabIndex={0} aria-label="归档查询范围">ⓘ</span></Tooltip>
        </Space>
        {archive && 'error' in archive ? <Alert type="error" showIcon message={'归档查询失败 · ' + archive.error} /> : null}
      </Space> : null}
    </Card>
    <Card size="small" title={logValue ? '服务端日志 · ' + logValue.items.length + ' / ' + logValue.total + ' 条' : '服务端日志'}>
      {logs && 'error' in logs ? <Alert type="error" showIcon message={'日志查询失败 · ' + logs.error} />
        : logValue?.items.length ? <Table rowKey="seq" size="small" dataSource={logValue.items} scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 20, hideOnSinglePage: true, showSizeChanger: false, showTotal: (total, [first, last]) => first + '–' + last + ' / ' + total + ' 条' }}
          expandable={{ expandedRowRender: log => <Space direction="vertical">
            <Typography.Text type="secondary">{log.process} · {log.at}{log.spanId ? ' · Span ' + log.spanId : ''}</Typography.Text>
            <pre className="control-log-detail-body">{log.message}</pre>
          </Space> }}
          columns={[
            { title: '时间', dataIndex: 'at', render: (at: string) => new Date(at).toLocaleString('zh-CN') },
            { title: '级别', dataIndex: 'level' },
            { title: '来源组件', dataIndex: 'componentId' },
            { title: '消息', dataIndex: 'message', width: 560, ellipsis: true },
          ]} />
          : logs ? <Empty description="未找到关联服务端日志" /> : <Spin />}
    </Card>
  </Space>
}
