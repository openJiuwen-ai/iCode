// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { textCopy } from '../../../../../framework/client/ui/src/contracts/context-menu.js'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Input, Radio, Select, Space, Spin, Switch, Tooltip, Typography } from 'antd'
import { serverLogExportLimit, type ServerLogLevel, type ServerLogProcess, type ServerLogQueryResult } from '../../../../../observability/telemetry/contracts/server-logs.js'
import { createServerLogsApi, type ServerLogQueryParams } from '../../data/server-logs.js'
import type { ClientPageSession } from '../../shell/session.js'
import { diagnosisId } from './diagnosis-model.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { SearchIcon } from '../../shell/search-icon.js'
import { failedDeltaWindow, fullLogWindow, mergeDeltaWindow, prependEarlierWindow, type ServerLogWindow } from './log-window.js'

type LogRangeKey = 'all' | '15m' | '1h' | '6h' | '24h'

const logRangeOptions: Array<{ value: LogRangeKey; label: string; ms?: number }> = [
  { value: 'all', label: '全部保留' },
  { value: '15m', label: '15 分钟', ms: 15 * 60_000 },
  { value: '1h', label: '1 小时', ms: 60 * 60_000 },
  { value: '6h', label: '6 小时', ms: 6 * 60 * 60_000 },
  { value: '24h', label: '24 小时', ms: 24 * 60 * 60_000 },
]

const levelOptions: Array<{ value: '' | ServerLogLevel; label: string }> = [
  { value: '', label: '全部级别' },
  { value: 'error', label: 'ERROR' },
  { value: 'warn', label: 'WARN' },
  { value: 'info', label: 'INFO' },
  { value: 'debug', label: 'DEBUG' },
]

const processOptions: Array<{ value: '' | ServerLogProcess; label: string }> = [
  { value: '', label: '全部进程' },
  { value: 'control', label: 'control' },
  { value: 'service', label: 'service' },
]

const DISPLAY_LIMIT = 200
const FOLLOW_INTERVAL_MS = 2_000

const emptyLogWindow = (): ServerLogWindow => ({
  entries: [], afterSeq: 0, cumulativeMatches: 0, pendingCount: 0,
  hasEarlier: false, needsFullResync: false,
})

const formatLogClock = (iso: string): string => {
  const date = new Date(iso)
  if (!Number.isFinite(date.getTime())) return iso
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

const levelToneClass = (level: ServerLogLevel): string => {
  if (level === 'error') return 'is-error'
  if (level === 'warn') return 'is-warn'
  if (level === 'info') return 'is-info'
  return 'is-debug'
}

const isAtBottom = (stream: HTMLDivElement | null) => !stream
  || stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 2

interface PrependScrollSnapshot {
  scrollHeight: number
  scrollTop: number
  anchorSeq?: number
  anchorTop?: number
}

type ScrollIntent = { kind: 'bottom' } | ({ kind: 'prepend' } & PrependScrollSnapshot)

const capturePrependSnapshot = (stream: HTMLDivElement): PrependScrollSnapshot => {
  const bounds = stream.getBoundingClientRect()
  const anchor = [...stream.querySelectorAll<HTMLElement>('[data-log-seq]')]
    .find(row => row.getBoundingClientRect().bottom > bounds.top)
  return {
    scrollHeight: stream.scrollHeight,
    scrollTop: stream.scrollTop,
    anchorSeq: anchor ? Number(anchor.dataset.logSeq) : undefined,
    anchorTop: anchor?.getBoundingClientRect().top,
  }
}

export function ServerLogsPanel({ session, active, onJumpTrace, fixedScope, initialFilter }: {
  session: Pick<ClientPageSession, 'request'>
  active: boolean
  onJumpTrace?: (traceId: string) => void
  fixedScope?: { traceId: string; since: string; until: string }
  initialFilter?: { traceId?: string; componentId?: string; key: number }
}) {
  const api = useMemo(() => createServerLogsApi(session), [session])
  const [lease] = useState(() => createPageLease())
  const [searchDraft, setSearchDraft] = useState('')
  const [searchText, setSearchText] = useState('')
  const [level, setLevel] = useState<'' | ServerLogLevel>('')
  const [logProcess, setLogProcess] = useState<'' | ServerLogProcess>('')
  const [componentId, setComponentId] = useState('')
  const [range, setRange] = useState<LogRangeKey>('1h')
  const [following, setFollowing] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const [exportStatus, setExportStatus] = useState('')
  const [result, setResult] = useState<ServerLogQueryResult>()
  const [logWindow, setLogWindow] = useState<ServerLogWindow>(emptyLogWindow)
  const [expandedSeq, setExpandedSeq] = useState<number>()
  const windowRef = useRef(logWindow)
  const afterSeqRef = useRef(0)
  const querySeqRef = useRef(0)
  const readyGenerationRef = useRef(-1)
  const deltaInFlightRef = useRef(false)
  const deltaAbortRef = useRef<AbortController | undefined>(undefined)
  const beforeInFlightRef = useRef(false)
  const beforeAbortRef = useRef<AbortController | undefined>(undefined)
  const frozenFilterRef = useRef<ServerLogQueryParams | undefined>(undefined)
  const streamRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)
  const scrollIntentRef = useRef<ScrollIntent | undefined>(undefined)
  const appliedInitialKeyRef = useRef<number | undefined>(undefined)
  const panelId = useId()
  useEffect(() => {
    if (!initialFilter || appliedInitialKeyRef.current === initialFilter.key) return
    appliedInitialKeyRef.current = initialFilter.key
    const nextTrace = initialFilter.traceId ?? ''
    setSearchDraft(nextTrace)
    setSearchText(nextTrace)
    setComponentId(initialFilter.componentId ?? '')
    setRange('all')
    setFollowing(false)
  }, [initialFilter])
  const entries = logWindow.entries
  const submitSearch = () => {
    const id = diagnosisId(searchDraft)
    if (id && onJumpTrace) onJumpTrace(id)
    else setSearchText(searchDraft)
  }

  const buildFilter = useCallback((forFollow = false): ServerLogQueryParams => {
    if (fixedScope) return { ...fixedScope, limit: DISPLAY_LIMIT }
    const trimmed = searchText.trim()
    const isTraceId = /^[0-9a-f]{32}$/i.test(trimmed)
    const rangeDef = logRangeOptions.find(option => option.value === range)
    const nowMs = Date.now()
    return {
      ...(!forFollow && rangeDef?.ms ? { since: new Date(nowMs - rangeDef.ms).toISOString(), until: new Date(nowMs).toISOString() } : {}),
      ...(level ? { level } : {}),
      ...(logProcess ? { process: logProcess } : {}),
      ...(componentId ? { componentId } : {}),
      ...(isTraceId ? { traceId: trimmed.toLowerCase() } : trimmed ? { q: trimmed } : {}),
      limit: DISPLAY_LIMIT,
    }
  }, [componentId, fixedScope, level, logProcess, range, searchText])

  useLayoutEffect(() => {
    const stream = streamRef.current
    const intent = scrollIntentRef.current
    if (!stream || !intent) return
    scrollIntentRef.current = undefined
    if (intent.kind === 'bottom') {
      stream.scrollTop = stream.scrollHeight
      atBottomRef.current = true
      return
    }
    stream.scrollTop = intent.scrollTop + stream.scrollHeight - intent.scrollHeight
    if (intent.anchorSeq === undefined || intent.anchorTop === undefined) return
    const anchor = [...stream.querySelectorAll<HTMLElement>('[data-log-seq]')]
      .find(row => Number(row.dataset.logSeq) === intent.anchorSeq)
    if (anchor) stream.scrollTop += anchor.getBoundingClientRect().top - intent.anchorTop
    atBottomRef.current = isAtBottom(stream)
  }, [entries])

  const loadFull = useCallback(async () => {
    const seq = ++querySeqRef.current
    deltaAbortRef.current?.abort()
    deltaAbortRef.current = undefined
    deltaInFlightRef.current = false
    beforeAbortRef.current?.abort()
    beforeAbortRef.current = undefined
    beforeInFlightRef.current = false
    setLoadingEarlier(false)
    const frozenFilter = buildFilter(false)
    readyGenerationRef.current = -1
    setLoading(true)
    setError('')
    try {
      const next = await api.query(frozenFilter, lease.signal())
      if (!lease.active() || seq !== querySeqRef.current) return
      const nextWindow = fullLogWindow(next)
      frozenFilterRef.current = frozenFilter
      readyGenerationRef.current = seq
      windowRef.current = nextWindow
      afterSeqRef.current = next.latestSeq
      scrollIntentRef.current = { kind: 'bottom' }
      setResult(next)
      setLogWindow(nextWindow)
    } catch (caught) {
      if (!lease.active() || seq !== querySeqRef.current) return
      setError(caught instanceof Error ? caught.message : '服务端日志读取失败')
    } finally {
      if (lease.active() && seq === querySeqRef.current) setLoading(false)
    }
  }, [api, buildFilter, lease])

  const pollDelta = useCallback(async () => {
    if (document.hidden || deltaInFlightRef.current) return
    const seq = querySeqRef.current
    if (readyGenerationRef.current !== seq) return
    const controller = new AbortController()
    deltaAbortRef.current = controller
    deltaInFlightRef.current = true
    const cursor = afterSeqRef.current
    try {
      const next = await api.query({ ...buildFilter(true), afterSeq: cursor }, AbortSignal.any([lease.signal(), controller.signal]))
      if (!lease.active() || seq !== querySeqRef.current) return
      const atBottom = atBottomRef.current && isAtBottom(streamRef.current)
      const outcome = mergeDeltaWindow(windowRef.current, next, atBottom)
      if (outcome.error) {
        setError(outcome.error)
        setFollowing(false)
        return
      }
      windowRef.current = outcome.state
      afterSeqRef.current = outcome.state.afterSeq
      if (atBottom && outcome.newUniqueCount > 0) scrollIntentRef.current = { kind: 'bottom' }
      setLogWindow(outcome.state)
      setResult(next)
      setError('')
    } catch (caught) {
      if (!lease.active() || seq !== querySeqRef.current) return
      const failure = failedDeltaWindow(windowRef.current, caught instanceof Error ? caught.message : '实时跟随拉取失败')
      setLogWindow(failure.state)
      setError(failure.error)
    } finally {
      if (deltaAbortRef.current === controller) {
        deltaAbortRef.current = undefined
        deltaInFlightRef.current = false
      }
    }
  }, [api, buildFilter, lease])

  const loadEarlier = useCallback(async () => {
    const stream = streamRef.current
    const earliestSeq = windowRef.current.entries[0]?.seq
    const frozenFilter = frozenFilterRef.current
    const seq = querySeqRef.current
    if (!stream || earliestSeq === undefined || !frozenFilter || beforeInFlightRef.current || readyGenerationRef.current !== seq) return
    const snapshot = capturePrependSnapshot(stream)
    const controller = new AbortController()
    beforeAbortRef.current = controller
    beforeInFlightRef.current = true
    setLoadingEarlier(true)
    setError('')
    try {
      const next = await api.query({ ...frozenFilter, beforeSeq: earliestSeq, limit: DISPLAY_LIMIT }, AbortSignal.any([lease.signal(), controller.signal]))
      if (!lease.active() || seq !== querySeqRef.current) return
      const nextWindow = prependEarlierWindow(windowRef.current, next)
      windowRef.current = nextWindow
      scrollIntentRef.current = { kind: 'prepend', ...snapshot }
      setResult(next)
      setLogWindow(nextWindow)
    } catch (caught) {
      if (!lease.active() || seq !== querySeqRef.current) return
      setError(caught instanceof Error ? caught.message : '更早日志读取失败')
    } finally {
      if (beforeAbortRef.current === controller) {
        beforeAbortRef.current = undefined
        beforeInFlightRef.current = false
        if (lease.active()) setLoadingEarlier(false)
      }
    }
  }, [api, lease])

  const requestedLoad = useRef<typeof loadFull | undefined>(undefined)
  useEffect(() => {
    if (!active || requestedLoad.current === loadFull) return
    requestedLoad.current = loadFull
    void loadFull()
  }, [active, loadFull])

  useEffect(() => {
    if (!active || !following) return
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      await pollDelta()
      if (!stopped) timer = window.setTimeout(poll, FOLLOW_INTERVAL_MS)
    }
    const onVisibilityChange = () => { if (!document.hidden) void pollDelta() }
    void poll()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      stopped = true
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [active, following, pollDelta])

  useEffect(() => () => lease.dispose(), [lease])

  const exportLogs = async () => {
    setExporting(true)
    setError('')
    setExportStatus('')
    try {
      const exported = await api.exportJson({ ...buildFilter(false), limit: serverLogExportLimit }, lease.signal())
      if (!lease.active()) return
      const jsonl = exported.items.map(item => JSON.stringify({ ...item, at: new Date(item.at).toISOString() })).join('\n') + (exported.items.length ? '\n' : '')
      const blob = new Blob([jsonl], { type: 'application/x-ndjson;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `server-logs-${new Date().toISOString().replace(/[:.]/g, '-')}${exported.truncated ? '-truncated' : ''}.jsonl`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      setExportStatus(`已按当前筛选导出 ${exported.items.length} 条 · 最多 ${serverLogExportLimit} 条 · UTC ISO · ${exported.truncated ? '结果已截断，并非全量' : '本次响应未标记截断，仍仅限服务端已保留记录'}`)
    } catch (caught) {
      if (!lease.active()) return
      setError(caught instanceof Error ? caught.message : '服务端日志导出失败')
    } finally {
      if (lease.active()) setExporting(false)
    }
  }

  const componentOptions = useMemo(() => {
    const list = result?.components ?? []
    return [{ value: '', label: '全部组件' }, ...list.map(item => ({ value: item, label: item }))]
  }, [result?.components])

  return (
    <Space direction="vertical" size={14} style={{ width: '100%' }} className="control-logs">
      <section className="control-panel">
        <div className="control-log-toolbar">
          {!fixedScope ? <>
          <Input
            prefix={<SearchIcon />}
            allowClear
            aria-label="搜索服务端日志"
            placeholder="搜索日志正文或 32 位 Trace ID"
            value={searchDraft}
            onChange={event => {
              const value = event.target.value
              setSearchDraft(value)
              if (!value) setSearchText('')
            }}
            onPressEnter={submitSearch}
            className="control-filter-search"
          />
          <Select aria-label="日志级别" value={level} style={{ width: 120 }} options={levelOptions} onChange={value => setLevel(value)} />
          <Select aria-label="日志进程" value={logProcess} style={{ width: 120 }} options={processOptions} onChange={value => setLogProcess(value)} />
          <Select
            aria-label="日志组件"
            value={componentId}
            style={{ width: 190 }}
            showSearch
            optionFilterProp="label"
            options={componentOptions}
            onChange={value => setComponentId(value)}
          />
          <Radio.Group
            size="small"
            optionType="button"
            aria-label="日志时间范围"
            value={range}
            disabled={following}
            onChange={event => setRange(event.target.value as LogRangeKey)}
            options={logRangeOptions.map(option => ({ value: option.value, label: option.label }))}
          />
          <Button type="primary" onClick={submitSearch}>查询</Button>
          <Button onClick={() => { setSearchDraft(''); setSearchText(''); setLevel(''); setLogProcess(''); setComponentId(''); setRange('1h') }}>清除</Button>
          </> : null}
          <div className="control-log-toolbar-right">
            {!fixedScope ? <Tooltip title="开启后每 2 秒按 afterSeq 游标增量拉取新日志">
              <label className="control-log-follow">
                <Switch size="small" checked={following} onChange={setFollowing} aria-label="实时跟随日志" />
                <span>实时跟随</span>
              </label>
            </Tooltip> : null}
            <Button
              size="small"
              loading={exporting}
              aria-label={`导出当前筛选 JSONL（最多 ${serverLogExportLimit} 条，UTC ISO，truncated 表示截断）`}
              title={`当前筛选 · 最多 ${serverLogExportLimit} 条 · UTC ISO · truncated 表示截断`}
              onClick={() => void exportLogs()}
            >导出 JSONL</Button>
            <Button size="small" loading={loading} onClick={() => void loadFull()}>刷新</Button>
          </div>
        </div>
        {exportStatus ? <div className="control-log-export-status" role="status">{exportStatus}</div> : null}
      </section>

      {error ? <Alert type="error" showIcon message={`服务端日志读取失败：${error}`} /> : null}

      <section className="control-panel">
        <header className="control-panel-head">
          <div className="control-panel-title">
            <h2>日志</h2>
            <span className="control-status-badge is-info">
              {result ? `已加载 ${entries.length} 条` : loading ? '读取中…' : '—'}
            </span>
            {following ? <span className="control-status-badge is-healthy">实时跟随中</span> : null}
          </div>
          {entries.length ? <Typography.Text type="secondary">
            {new Date(entries[0]!.at).toLocaleString('zh-CN')} – {new Date(entries.at(-1)!.at).toLocaleString('zh-CN')}
          </Typography.Text> : null}
          {result ? <Tooltip title={`本次查询累计匹配 ${logWindow.cumulativeMatches} 条。 ${result.completeness.reason} 长消息可能在采集时截断。`}>
            <span className="control-info-icon" tabIndex={0} aria-label="日志保留范围">ⓘ</span>
          </Tooltip> : null}
        </header>

        {result?.health.gap ? <Alert type="warning" showIcon message="日志采集存在缺口" /> : null}

        {logWindow.pendingCount > 0 || logWindow.needsFullResync ? (
          <div className="control-log-pending" role="status">
            {logWindow.pendingCount > 0 ? <span>{`${logWindow.pendingCount} 条新日志待读`}</span> : null}
            {logWindow.needsFullResync ? <span>本地窗口已截断较新尾部，需要重新同步。</span> : null}
            <Button size="small" type="primary" loading={loading} onClick={() => void loadFull()}>
              {logWindow.needsFullResync ? '回到最新并重新同步' : '回到最新'}
            </Button>
          </div>
        ) : null}

        {loading && entries.length === 0 ? (
          <div className="control-log-loading"><Spin /></div>
        ) : entries.length > 0 ? (
          <>
            {logWindow.hasEarlier ? (
              <div className="control-log-earlier">
                <Button size="small" loading={loadingEarlier} onClick={() => void loadEarlier()}>
                  加载更早
                </Button>
              </div>
            ) : null}
            <div
              className="control-log-stream"
              role="list"
              aria-label="服务端日志列表"
              tabIndex={0}
              ref={streamRef}
              onScroll={event => { atBottomRef.current = isAtBottom(event.currentTarget) }}
            >
              {entries.map(item => {
                const expanded = expandedSeq === item.seq
                const triggerId = `${panelId}-trigger-${item.seq}`
                const detailId = `${panelId}-detail-${item.seq}`
                return (
                  <div key={item.seq} data-log-seq={item.seq} className={`control-log-row ${expanded ? 'is-expanded' : ''}`} role="listitem">
                    <div className="control-log-row-summary">
                      <button
                        type="button"
                        id={triggerId}
                        data-log-expand
                        className="control-log-row-expand"
                        aria-expanded={expanded}
                        aria-controls={detailId}
                        aria-label={`${expanded ? '收起' : '展开'}日志 #${item.seq}`}
                        onClick={() => setExpandedSeq(current => current === item.seq ? undefined : item.seq)}
                      >
                        <span className="control-log-time control-mono" title={item.at}>{formatLogClock(item.at)}</span>
                        <span className={`control-log-level ${levelToneClass(item.level)}`}>{item.level.toUpperCase()}</span>
                        <span className="control-log-component control-mono" title={`${item.process} · ${item.componentId}`}>{item.componentId}</span>
                        <span ref={textCopy([{ label: '复制日志', copy: item.message }])} className="control-log-message control-mono">{item.message}</span>
                      </button>
                      {item.traceId && onJumpTrace ? (
                        <Button
                          type="link"
                          size="small"
                          className="control-log-trace control-log-trace-link control-mono"
                          aria-label={`打开 Trace ${item.traceId}`}
                          onClick={() => onJumpTrace(item.traceId!)}
                        >{item.traceId.slice(0, 8)}…</Button>
                      ) : <span className="control-log-trace-empty" aria-hidden="true" />}
                    </div>
                    {expanded ? (
                      <div id={detailId} className="control-log-row-detail" role="region" aria-labelledby={triggerId}>
                        <div className="control-log-detail-meta control-mono">
                          <span>{`时间 ${item.at}`}</span>
                          <span>{`进程 ${item.process} (pid ${item.pid})`}</span>
                          <span>{`组件 ${item.componentId}`}</span>
                          <span>{`序号 #${item.seq}`}</span>
                          {item.spanId ? <span>{`spanId ${item.spanId}`}</span> : null}
                          {item.operationId ? <span>{`op ${item.operationId}`}</span> : null}
                          {item.traceId && onJumpTrace ? <Button type="link" size="small" onClick={() => onJumpTrace(item.traceId!)}>{`Trace ${item.traceId} →`}</Button> : null}
                        </div>
                        <pre ref={textCopy([{ label: '复制日志', copy: item.message }], { block: true })} className="control-log-detail-body control-mono">{item.message}</pre>
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </>
        ) : !error ? (
          <div className="control-log-empty"><Empty description="当前筛选条件下没有匹配的服务端日志" /></div>
        ) : null}
      </section>
    </Space>
  )
}
