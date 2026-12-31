// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { visibleRefresh } from '../../data/visible-refresh.js'
import type { ProductVersionState } from '../../../../../engineering/release/contracts/product-release.js'
import { Alert, App as AntdApp, Button, Card, Descriptions, Empty, Input, Modal, Pagination, Radio, Select, Space, Spin, Table, Tabs, Tag, Tooltip, Typography } from 'antd'
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import type { DeploymentDetail, DeploymentDetailQuery, DeploymentOverview, DeploymentPage, ServerUpgradeOption } from '../../../../../operations/applications/deployment/contracts/admin-deployment.js'
import type { DeploymentStatus, DeploymentSummary } from '../../../../../operations/applications/deployment/contracts/deployment-history.js'
import type { DeploymentIsolation } from '../../../../../operations/applications/deployment/contracts/deployment-plan.js'
import type { StoredDeploymentPreview } from '../../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { ServerComponentState } from '../../../../../operations/applications/deployment/contracts/host-state.js'
import { telemetryBucketLimit, type ProcessRuntimeHealth, type TelemetryAggregateResult } from '../../../../../observability/telemetry/contracts/evidence.js'
import { createPageLease } from '../../shell/page-lifecycle.js'
import { SearchIcon } from '../../shell/search-icon.js'
import { createEvidenceApi } from '../../data/evidence.js'
import { createHealthApi, type ObservationArchiveHealth, type ObservationStorageHealth, type ServerRuntimeDiagnosticsSnapshot } from '../../data/health.js'
import { createServerPageApi, type ServerCatalog, type ServerOverviewQuery, type ServerPreviewSelection } from '../../data/server.js'
import { ClientTracePanel } from '../diagnostics/evidence.js'
import { DiagnosisSearch, ServerDiagnosis } from './diagnosis.js'
import { ServerLogsPanel } from '../diagnostics/logs.js'
import { classifyStartError, decodeStartAttempt, deploymentDetailId, encodeStartAttempt, reconcileDeployment, startRetryAvailability, validateStartResult, type DeploymentRecord, type StartAttempt } from './deployment-flow.js'
import { serverTabs as serverTabKeys, type ServerLocation, type ServerNavigate, type ServerTab } from './navigation.js'
import {
  allServerPreviewAvailability, bucketRows, deploymentOutcomeLabel, deploymentTaskCounts, initialServerVersions, observationStorageAlert,
  serverBucketAllowed, serverBucketMs, serverBucketOptions, serverEvidenceContext, serverHealthView, serverMetricsView, serverPreviewView, serverRangeOptions, serverRows,
  serverSummary, serverWindow, serverWindowLabel, type BucketRow, type ServerBucketKey, type ServerMetricsView, type ServerRangeKey, type ServerRowModel,
} from './model.js'

type LoadState = 'loading' | 'ready' | 'failed'
type ServerRead = 'components' | 'catalog' | 'options' | 'isolation'
interface HistoryQuery { q: string; outcome: string; page: number }
const initialDetailQuery = (): DeploymentDetailQuery => ({ page: 1, status: 'attention', query: '', warningPage: 1 })

const serverTabs: ReadonlyArray<{ key: ServerTab; label: string }> = [
  { key: serverTabKeys[0], label: '概览' },
  { key: serverTabKeys[1], label: '组件' },
  { key: serverTabKeys[2], label: '部署任务' },
  { key: serverTabKeys[3], label: 'Trace' },
  { key: serverTabKeys[4], label: '日志' },
]
const componentHealthOptions = [
  { value: '', label: '全部健康状态' }, { value: '健康', label: '健康' }, { value: '待确认', label: '待确认' },
  { value: '故障', label: '故障' }, { value: '离线', label: '离线' },
]

export interface ServerPageSession {
  readonly currentUserId?: string
  request<T>(path: string, init?: RequestInit): Promise<T>
}

type StartPhase = 'idle' | 'submitting' | 'reconciling' | 'accepted' | 'unresolved' | 'rejected'
type TaskReference = Pick<DeploymentSummary, 'id' | 'title'> & Partial<DeploymentSummary>

export function ServerPage({ session, location, onNavigate }: {
  session: ServerPageSession
  location: ServerLocation
  onNavigate: ServerNavigate
}) {
  const initialTarget = useMemo(() => location.tab === 'components' && location.componentId && location.targetVersion
    ? { componentId: location.componentId, version: location.targetVersion } : undefined,
  [location.componentId, location.targetVersion, location.tab])
  const tab = location.tab
  const setTab = useCallback((next: ServerTab) => onNavigate({ tab: next }), [onNavigate])
  const api = useMemo(() => createServerPageApi(session), [session])
  const telemetryApi = useMemo(() => createEvidenceApi(session), [session])
  const healthApi = useMemo(() => createHealthApi(session), [session])
  const { message, modal } = AntdApp.useApp()
  const [lease] = useState(() => createPageLease())
  const [productVersion, setProductVersion] = useState<ProductVersionState>()
  const [components, setComponents] = useState<ServerComponentState[]>([])
  const [catalog, setCatalog] = useState<ServerCatalog>()
  const [options, setOptions] = useState<ServerUpgradeOption[]>([])
  const [isolation, setIsolation] = useState<Array<DeploymentIsolation & { nodeId: string }>>([])
  const [isolationPage, setIsolationPage] = useState(1)
  const [overview, setOverview] = useState<DeploymentOverview>()
  const [componentsState, setComponentsState] = useState<LoadState>('loading')
  const [componentsLoaded, setComponentsLoaded] = useState(false)
  const [readTimes, setReadTimes] = useState<Partial<Record<ServerRead, string>>>({})
  const [catalogState, setCatalogState] = useState<LoadState>('loading')
  const [optionsState, setOptionsState] = useState<LoadState>('loading')
  const [isolationState, setIsolationState] = useState<LoadState>('loading')
  const [overviewState, setOverviewState] = useState<LoadState>('loading')
  const [componentsError, setComponentsError] = useState('')
  const [catalogError, setCatalogError] = useState('')
  const [optionsError, setOptionsError] = useState('')
  const [isolationError, setIsolationError] = useState('')
  const [overviewError, setOverviewError] = useState('')
  const [history, setHistory] = useState<HistoryQuery>({ q: '', outcome: '', page: 1 })
  const [activePage, setActivePage] = useState(1)
  const [historyDraft, setHistoryDraft] = useState('')
  const [componentQuery, setComponentQuery] = useState(initialTarget?.componentId ?? '')
  const [componentHealth, setComponentHealth] = useState('')
  const [focusedComponents, setFocusedComponents] = useState<string[]>(initialTarget ? [initialTarget.componentId] : [])
  const [expandedComponents, setExpandedComponents] = useState<string[]>(initialTarget ? [initialTarget.componentId] : [])
  const [selectedVersions, setSelectedVersions] = useState<Record<string, string>>(() => initialServerVersions(initialTarget))
  const [previewOpen, setPreviewOpen] = useState(false)
  const [previewReadOnly, setPreviewReadOnly] = useState(false)
  const [previewPending, setPreviewPending] = useState(false)
  const [preview, setPreview] = useState<StoredDeploymentPreview>()
  const [previewError, setPreviewError] = useState('')
  const [policy, setPolicy] = useState<'independent' | 'manual'>('independent')
  const startStorageKey = session.currentUserId ? `icode-control:server-start:${session.currentUserId}` : undefined
  const [restoredStart] = useState<{ attempt?: StartAttempt; conflict?: string; error?: string }>(() => {
    if (!startStorageKey) return {}
    try {
      const saved = globalThis.sessionStorage.getItem(startStorageKey)
      return saved ? decodeStartAttempt(saved) : {}
    } catch (error) { return { error: `保存的部署恢复信息无效：${errorMessage(error)}` } }
  })
  const [startPhase, setStartPhase] = useState<StartPhase>(restoredStart.attempt ? 'unresolved' : restoredStart.error ? 'rejected' : 'idle')
  const [startAttempt, setStartAttempt] = useState<StartAttempt | undefined>(restoredStart.attempt)
  const [startSnapshot, setStartSnapshot] = useState<{ status: DeploymentStatus; record: DeploymentRecord }>()
  const [startStatus, setStartStatus] = useState(restoredStart.attempt ? '已恢复尚未确认结果的部署请求；请先查询原请求' : '')
  const [startStorageError, setStartStorageError] = useState(restoredStart.error ?? '')
  const [startConflict, setStartConflict] = useState(restoredStart.conflict ?? '')
  const hasStartConflict = Boolean(startConflict)
  const [detailTask, setDetailTask] = useState<TaskReference>()
  const [detail, setDetail] = useState<DeploymentDetail>()
  const [detailState, setDetailState] = useState<LoadState>('loading')
  const [detailError, setDetailError] = useState('')
  const [detailQuery, setDetailQuery] = useState<DeploymentDetailQuery>(initialDetailQuery)
  const [detailDraft, setDetailDraft] = useState('')
  const [warningKey, setWarningKey] = useState<string>()
  const [warningDevices, setWarningDevices] = useState<DeploymentPage<{ nodeId: string; name: string }>>()
  const [warningState, setWarningState] = useState<LoadState>('loading')
  const [warningError, setWarningError] = useState('')
  const traceFocus = location.traceId
  const traceLogScope = useMemo(() => traceFocus ? { traceId: traceFocus } : undefined, [traceFocus])
  const overviewStateRef = useRef(overviewState)
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<ServerTab>>(() => new Set<ServerTab>([tab]))
  useEffect(() => {
    setVisitedTabs(current => current.has(tab) ? current : new Set(current).add(tab))
  }, [tab])
  const [range, setRange] = useState<ServerRangeKey>('15m')
  const [bucket, setBucket] = useState<ServerBucketKey>('1m')
  const [denominator, setDenominator] = useState<'records' | 'spans'>('spans')
  const [windowBase, setWindowBase] = useState(() => Date.now())
  const [drillWindow, setDrillWindow] = useState<{ since: string; until: string }>()
  const [logJumpFilter, setLogJumpFilter] = useState<{ traceId?: string; componentId?: string; key: number }>()
  const [metrics, setMetrics] = useState<TelemetryAggregateResult>()
  const [metricsLoading, setMetricsLoading] = useState(false)
  const [storageHealth, setStorageHealth] = useState<ObservationStorageHealth>()
  const [archiveHealth, setArchiveHealth] = useState<ObservationArchiveHealth>()
  const [controlRuntime, setControlRuntime] = useState<ProcessRuntimeHealth>()
  const [serverDiagnostics, setServerDiagnostics] = useState<ServerRuntimeDiagnosticsSnapshot>()
  const [serverDiagnosticsError, setServerDiagnosticsError] = useState('')
  const [storageHealthError, setStorageHealthError] = useState('')
  const [storageHealthLoading, setStorageHealthLoading] = useState(false)
  const [metricsError, setMetricsError] = useState('')
  const [metricsSuccessAt, setMetricsSuccessAt] = useState('')
  const previewSequence = useRef(0)
  const readsInFlight = useRef(new Map<ServerRead, Promise<void>>())
  const loadedSections = useRef(new Set<ServerRead>())
  const overviewSequence = useRef(0)
  const overviewInFlight = useRef<string | undefined>(undefined)
  const overviewReplay = useRef<string | undefined>(undefined)
  const startSequence = useRef(0)
  const startInFlight = useRef(false)
  const storageSequence = useRef(0)
  const storageInFlight = useRef(false)
  const detailSequence = useRef(0)
  const restoreSequence = useRef(0)
  const handledDeployment = useRef<string | undefined>(undefined)
  const warningSequence = useRef(0)
  const metricsSequence = useRef(0)
  const logJumpSequence = useRef(0)
  const pageRoot = useRef<HTMLDivElement>(null)

  useFocusableTableScrollers(pageRoot)
  useEffect(() => () => lease.dispose(), [lease])

  const clearStartAttempt = useCallback(() => {
    if (!startStorageKey) return
    try {
      globalThis.sessionStorage.removeItem(startStorageKey)
      setStartStorageError('')
    } catch (error) { setStartStorageError(`无法清除已保存的部署恢复信息：${errorMessage(error)}`) }
  }, [startStorageKey])
  const persistStartAttempt = (attempt: StartAttempt, conflict = '') => {
    if (!startStorageKey) return
    try {
      globalThis.sessionStorage.setItem(startStorageKey, encodeStartAttempt(attempt, conflict))
      setStartStorageError('')
    } catch (error) {
      setStartStorageError(`无法保存部署恢复信息：${errorMessage(error)}`)
      throw error
    }
  }

  const loadRead = useCallback(<T,>(key: ServerRead, read: (signal: AbortSignal) => Promise<T>, apply: (value: T) => void,
    setStatus: (status: LoadState) => void, setError: (error: string) => void) => {
    const inFlight = readsInFlight.current.get(key)
    if (inFlight) return inFlight
    loadedSections.current.add(key)
    setStatus('loading'); setError('')
    const pending = read(lease.signal()).then(value => {
      if (!lease.active()) return
      apply(value)
      setReadTimes(times => ({ ...times, [key]: new Date().toISOString() }))
      setStatus('ready')
    }).catch(error => {
      if (lease.active()) { setStatus('failed'); setError(errorMessage(error)) }
    }).finally(() => { readsInFlight.current.delete(key) })
    readsInFlight.current.set(key, pending)
    return pending
  }, [lease])

  const readComponents = api.current
  const loadComponents = useCallback(() => loadRead('components', readComponents, value => {
    setComponents(value.components); setProductVersion(value.productVersion); setComponentsLoaded(true)
  }, setComponentsState, setComponentsError), [readComponents, loadRead])
  const loadUpgrade = useCallback(() => {
    void loadRead('catalog', api.catalog, setCatalog, setCatalogState, setCatalogError)
    void loadRead('options', api.options, setOptions, setOptionsState, setOptionsError)
  }, [api, loadRead])
  const loadIsolation = useCallback(() => loadRead('isolation', api.isolation, value => {
    setIsolation(value); setIsolationPage(1)
  }, setIsolationState, setIsolationError), [api, loadRead])

  useEffect(() => { void loadComponents() }, [loadComponents])
  useEffect(() => {
    if (tab !== 'overview' && tab !== 'components' && tab !== 'deployment') return
    let active = true
    const current = readsInFlight.current.get('components') ?? Promise.resolve()
    void current.then(() => {
      if (active && lease.active() && !loadedSections.current.has('catalog')) loadUpgrade()
    })
    if (tab === 'components' && !loadedSections.current.has('isolation')) void loadIsolation()
    return () => { active = false }
  }, [lease, loadIsolation, loadUpgrade, tab])

  const refreshComponents = () => {
    void loadComponents()
    loadUpgrade()
    if (tab === 'components') void loadIsolation()
  }

  useEffect(() => {
    setComponentQuery(initialTarget?.componentId ?? '')
    setFocusedComponents(initialTarget ? [initialTarget.componentId] : [])
    setExpandedComponents(initialTarget ? [initialTarget.componentId] : [])
    if (initialTarget) setSelectedVersions(current => ({ ...current, ...initialServerVersions(initialTarget) }))
  }, [initialTarget])

  const overviewQuery = useMemo<ServerOverviewQuery>(() => ({
    page: history.page, activePage, q: history.q, outcome: history.outcome,
  }), [activePage, history])
  const loadOverview = useCallback(async (query: ServerOverviewQuery, target = lease, force = false) => {
    const key = JSON.stringify(query)
    if (overviewInFlight.current === key) {
      if (force) overviewReplay.current = key
      return
    }
    overviewReplay.current = undefined
    overviewInFlight.current = key
    try {
      let replay = true
      while (replay) {
        const sequence = ++overviewSequence.current
        overviewStateRef.current = 'loading'
        setOverviewState('loading')
        setOverviewError('')
        try {
          const value = await api.overview(query, target.signal())
          if (!target.active() || sequence !== overviewSequence.current) return
          setOverview(value)
          setActivePage(value.activePage)
          overviewStateRef.current = 'ready'
          setOverviewState('ready')
        } catch (error) {
          if (!target.active() || sequence !== overviewSequence.current) return
          overviewStateRef.current = 'failed'
          setOverviewState('failed')
          setOverviewError(errorMessage(error))
        }
        replay = target.active() && overviewReplay.current === key
        if (replay) overviewReplay.current = undefined
      }
    } finally {
      if (overviewInFlight.current === key) overviewInFlight.current = undefined
    }
  }, [api, lease])

  useEffect(() => {
    setOverview(undefined)
    void loadOverview(overviewQuery)
  }, [loadOverview, overviewQuery])

  const activeCount = overview?.activeCount ?? 0
  useEffect(() => {
    if (activeCount === 0) return
    return visibleRefresh(() => loadOverview(overviewQuery))
  }, [activeCount, loadOverview, overviewQuery])

  const window = useMemo(() => serverWindow(range, new Date(windowBase)), [range, windowBase])
  const bucketAllowed = serverBucketAllowed(range, bucket)

  const loadMetrics = useCallback(async () => {
    if (!bucketAllowed) return
    const sequence = ++metricsSequence.current
    setMetricsLoading(true)
    setMetricsError('')
    try {
      const value = await telemetryApi.aggregate({
        nodeId: 'server', since: window.since, until: window.until, bucketMs: serverBucketMs(bucket), denominator,
      }, lease.signal())
      if (!lease.active() || sequence !== metricsSequence.current) return
      setMetrics(value)
      setMetricsSuccessAt(new Date().toISOString())
    } catch (error) {
      if (!lease.active() || sequence !== metricsSequence.current) return
      setMetricsError(errorMessage(error))
    } finally {
      if (lease.active() && sequence === metricsSequence.current) setMetricsLoading(false)
    }
  }, [bucket, bucketAllowed, denominator, lease, telemetryApi, window.since, window.until])

  useEffect(() => {
    if (tab !== 'overview' || !bucketAllowed) return
    void loadMetrics()
  }, [loadMetrics, tab, bucketAllowed])

  const loadStorageHealth = useCallback(async () => {
    if (storageInFlight.current) return
    storageInFlight.current = true
    const sequence = ++storageSequence.current
    setStorageHealthLoading(true); setStorageHealthError(''); setServerDiagnosticsError('')
    try {
      const [healthResult, diagResult] = await Promise.allSettled([
        healthApi.snapshot(lease.signal()),
        healthApi.serverDiagnostics(lease.signal()),
      ])
      if (!lease.active() || sequence !== storageSequence.current) return
      if (healthResult.status === 'fulfilled') {
        setStorageHealth(healthResult.value.observationStorage)
        setArchiveHealth(healthResult.value.observationArchive)
        setControlRuntime(healthResult.value.runtime)
      } else {
        setStorageHealthError(errorMessage(healthResult.reason))
      }
      if (diagResult.status === 'fulfilled') {
        setServerDiagnostics(diagResult.value)
      } else {
        setServerDiagnosticsError(errorMessage(diagResult.reason))
      }
    } finally {
      if (sequence === storageSequence.current) storageInFlight.current = false
      if (lease.active() && sequence === storageSequence.current) setStorageHealthLoading(false)
    }
  }, [healthApi, lease])
  useEffect(() => { void loadStorageHealth() }, [loadStorageHealth])

  const selectRange = (next: ServerRangeKey) => { setRange(next); setDrillWindow(undefined); setWindowBase(Date.now()) }
  const handleDrillBucket = useCallback((row: BucketRow) => {
    if (row.exemplarTraceId) {
      onNavigate({ tab: 'traces', traceId: row.exemplarTraceId })
      return
    }
    setDrillWindow({ since: row.rawStart, until: row.rawEnd })
    onNavigate({ tab: 'traces', traceId: undefined })
  }, [onNavigate])
  const handleJumpLogs = useCallback((scope: { traceId: string; componentId?: string }) => {
    setLogJumpFilter({ ...scope, key: ++logJumpSequence.current })
    setTab('logs')
  }, [setTab])
  useEffect(() => {
    if (location.tab === 'logs' && (location.traceId || location.componentId)) {
      setLogJumpFilter({
        ...(location.traceId ? { traceId: location.traceId } : {}),
        ...(location.componentId ? { componentId: location.componentId } : {}),
        key: ++logJumpSequence.current,
      })
    }
  }, [location.tab, location.traceId, location.componentId])

  const optionsStatus = optionsState === 'loading' ? 'loading' : optionsState === 'failed' ? 'failed' : 'ready'
  const rows = useMemo(() => serverRows(components, catalog?.releases ?? [], options, {
    catalogReady: catalogState === 'ready', optionsStatus,
  }), [components, catalog, catalogState, options, optionsStatus])
  const summary = serverSummary(rows, optionsStatus)
  const visibleComponents = useMemo(() => {
    const query = componentQuery.trim().toLowerCase()
    return rows.filter(row => {
      if (focusedComponents.length && !focusedComponents.includes(row.id)) return false
      if (componentHealth && row.healthLabel !== componentHealth) return false
      return !query || `${row.id} ${row.version} ${row.statusLabel} ${row.stageLabel}`.toLowerCase().includes(query)
    })
  }, [componentHealth, componentQuery, focusedComponents, rows])
  const healthyComponents = rows.filter(row => row.healthLabel === '健康').length
  const pendingComponents = rows.filter(row => row.stageLabel.startsWith('结果待确认')).length
  const health = serverHealthView(rows, { status: componentsState, hasSnapshot: componentsLoaded, ...(readTimes.components ? { lastSuccessAt: readTimes.components } : {}) })
  const allPreviewBase = allServerPreviewAvailability(rows, catalogState === 'ready')
  const allPreview = !componentsLoaded || componentsState !== 'ready'
    ? { enabled: false, reason: '组件状态不可用或不是最新数据，请先成功刷新' }
    : optionsState !== 'ready' ? { enabled: false, reason: '升级条件不可用或正在刷新，请先成功刷新' } : allPreviewBase
  const initialTargetError = initialTarget ? (() => {
    if (componentsState !== 'ready' || catalogState !== 'ready' || optionsState !== 'ready') return '目标可用性未知：请先成功刷新组件、目录和升级条件'
    const row = rows.find(item => item.id === initialTarget.componentId)
    if (!row) return `目标组件不存在：${initialTarget.componentId}`
    if (!row.versions.includes(initialTarget.version)) return `目标版本不存在：${initialTarget.componentId}@${initialTarget.version}`
    return ''
  })() : ''
  const liveStatus = useMemo(() => {
    if (!overview) return ''
    if (!overview.active.length) return overview.recent ? `最近任务：${overview.recent.title}，${deploymentOutcomeLabel(overview.recent.outcome)}` : ''
    const totals = overview.active.reduce((value, task) => {
      const counts = deploymentTaskCounts(task)
      value.completed += counts.completed
      value.pendingConfirmation += counts.pendingConfirmation
      value.running += counts.running
      value.failed += counts.failed
      return value
    }, { completed: 0, pendingConfirmation: 0, running: 0, failed: 0 })
    return `${overview.activeCount} 个活动部署任务；本页 ${overview.active.length} 个任务；目标结果：完成 ${totals.completed}，待确认 ${totals.pendingConfirmation}，进行中 ${totals.running}，失败 ${totals.failed}`
  }, [overview])

  const openPreview = async (selection: ServerPreviewSelection) => {
    if (startInFlight.current || ['submitting', 'reconciling'].includes(startPhase) || startPhase === 'unresolved' && (!hasStartConflict || !startSnapshot)) {
      message.warning('上一个部署请求仍在确认结果，请先完成状态查询')
      return
    }
    const sequence = ++previewSequence.current
    clearStartAttempt()
    setPreviewOpen(true); setPreviewReadOnly(false); setPreviewPending(true); setPreview(undefined); setPreviewError(''); setStartStatus('')
    setStartPhase('idle'); setStartAttempt(undefined); setStartSnapshot(undefined); setStartConflict('')
    try {
      const value = await api.preview(selection, lease.signal())
      if (sequence !== previewSequence.current || !lease.active()) return
      setPreview(value)
    } catch (error) {
      if (sequence === previewSequence.current && lease.active()) setPreviewError(errorMessage(error))
    } finally {
      if (sequence === previewSequence.current && lease.active()) setPreviewPending(false)
    }
  }

  const closePreview = () => {
    previewSequence.current++
    setPreviewOpen(false)
    setPreviewPending(false)
    if (previewReadOnly && preview && location.deploymentId === preview.id) onNavigate({ deploymentId: undefined })
  }

  const reconcileStart = async (attempt: StartAttempt, sequence: number, conflict = '') => {
    if (conflict) {
      try { persistStartAttempt(attempt, conflict) } catch {
        setStartPhase('unresolved')
        setStartSnapshot(undefined)
        setStartConflict(conflict)
        setStartStatus('部署冲突的恢复信息保存失败；请处理浏览器存储错误后重新查询原请求')
        return
      }
    }
    setStartPhase('reconciling')
    setStartSnapshot(undefined)
    setStartConflict(conflict)
    setStartStatus(conflict ? `${conflict}；正在查询原部署请求…` : '结果待确认，正在查询原部署请求…')
    try {
      const [status, record] = await Promise.all([api.status(attempt.requestId, lease.signal()), api.record(attempt.requestId, lease.signal())])
      if (!lease.active() || sequence !== startSequence.current) return
      const reconciliation = reconcileDeployment(attempt, status, record)
      if (reconciliation.kind === 'invalid') {
        setStartSnapshot(undefined)
        setStartPhase('unresolved')
        setPreviewError(reconciliation.reason)
        setStartStatus('对账响应未通过关联校验；不会显示成功或开放重试')
        return
      }
      setStartSnapshot({ status, record })
      if (record.preview) setPreview(record.preview)
      if (reconciliation.kind === 'accepted') {
        setStartPhase('accepted')
        clearStartAttempt()
        setStartConflict('')
        setPreviewError('')
        setStartStatus(`部署请求已受理，任务 ID：${reconciliation.detailId}；执行结果以任务详情为准`)
        await loadOverview(overviewQuery, lease, true)
      } else {
        setStartPhase('unresolved')
        setPreviewError(conflict)
        setStartStatus(conflict
          ? `${conflict}；对账尚未发现授权或执行任务，请保留原请求 ID 并处理目录冲突`
          : '对账尚未发现授权或执行任务；不要重复提交，除非严格重试检查通过')
      }
    } catch (error) {
      if (!lease.active() || sequence !== startSequence.current) return
      setStartSnapshot(undefined)
      setStartPhase('unresolved')
      setPreviewError(conflict)
      setStartStatus(`${conflict ? `${conflict}；` : ''}结果仍待确认：${errorMessage(error)}；请重新查询，不要自动重试`)
    }
  }

  const startPreview = async () => {
    if (!preview || previewReadOnly || hasStartConflict || startInFlight.current) return
    const retry = startAttempt && startSnapshot && session.currentUserId
      ? startRetryAvailability(startAttempt, startSnapshot.status, startSnapshot.record, session.currentUserId)
      : { enabled: false as const }
    if (startPhase === 'unresolved' && !retry.enabled) return
    if (startPhase !== 'unresolved' && !serverPreviewView(preview).canStart) return
    if (startPhase === 'rejected' || startPhase === 'accepted') return
    const attempt: StartAttempt = startAttempt?.requestId === preview.id ? startAttempt : {
      requestId: preview.id, policy, createdBy: preview.createdBy, catalogRevision: preview.catalogRevision,
      ...(preview.plan ? { expectedPlanId: preview.plan.id } : {}),
    }
    try { persistStartAttempt(attempt) } catch {
      setStartPhase('rejected')
      setStartStatus('')
      setPreviewError('无法保存部署恢复身份，本次请求尚未发送；请处理浏览器存储错误后重试')
      return
    }
    const sequence = ++startSequence.current
    startInFlight.current = true
    setStartAttempt(attempt)
    setStartPhase('submitting')
    setStartStatus('正在提交原部署请求…')
    setPreviewError('')
    setStartConflict('')
    try {
      const result = await api.start(attempt.requestId, attempt.policy, lease.signal())
      if (!lease.active() || sequence !== startSequence.current) return
      const validation = validateStartResult(result, attempt)
      if (!validation.accepted) throw new Error(validation.reason)
      await reconcileStart(attempt, sequence)
    } catch (error) {
      if (!lease.active() || sequence !== startSequence.current) return
      const kind = classifyStartError(error)
      if (kind === 'rejected' || kind === 'authentication') {
        clearStartAttempt()
        setStartPhase('rejected')
        setStartStatus('')
        setPreviewError(kind === 'authentication' ? '当前会话需要重新认证，未推断部署受理状态' : `本次请求未完成：${errorMessage(error)}`)
      } else {
        const conflict = kind === 'conflict' ? `部署请求冲突：${errorMessage(error)}` : ''
        setPreviewError(conflict)
        await reconcileStart(attempt, sequence, conflict)
      }
    } finally {
      if (sequence === startSequence.current) startInFlight.current = false
    }
  }

  const reconcilePreview = async () => {
    if (!startAttempt || startInFlight.current) return
    const sequence = ++startSequence.current
    startInFlight.current = true
    try { await reconcileStart(startAttempt, sequence, startConflict) }
    finally { if (sequence === startSequence.current) startInFlight.current = false }
  }

  const reopenPendingStart = () => {
    if (!startAttempt) return
    const attempt = startAttempt
    const conflict = startConflict
    handledDeployment.current = attempt.requestId
    onNavigate({ tab: 'deployment', deploymentId: attempt.requestId })
    setPreview(current => current?.id === attempt.requestId ? current : undefined)
    setPreviewReadOnly(false)
    setPreviewOpen(true)
    setPreviewPending(true)
    setPreviewError(conflict)
    const sequence = ++startSequence.current
    startInFlight.current = true
    void reconcileStart(attempt, sequence, conflict).finally(() => {
      if (sequence === startSequence.current) startInFlight.current = false
      if (sequence === startSequence.current) setPreviewPending(false)
    })
  }

  const withdraw = (task: DeploymentSummary) => {
    if (overviewState !== 'ready') { message.warning('任务快照不是最新，请先成功刷新'); return }
    modal.confirm({
      title: '撤回这个升级任务？',
      content: '未开始的目标将取消，已开始的目标保留真实执行结果。',
      okText: '撤回', cancelText: '取消', okButtonProps: { danger: true },
      onOk: async () => {
        if (overviewStateRef.current !== 'ready') { message.warning('任务快照不是最新，请先成功刷新'); return }
        try { await api.withdraw(task.requestId, lease.signal()); await loadOverview(overviewQuery, lease, true) }
        catch (error) { message.error(errorMessage(error)); throw error }
      },
    })
  }

  const switchNow = (task: DeploymentSummary) => {
    if (overviewState !== 'ready') { message.warning('任务快照不是最新，请先成功刷新'); return }
    modal.confirm({
      title: '确认切换？', content: '服务端已准备完成，确认后将开始实际切换。',
      okText: '确认切换', cancelText: '取消',
      onOk: async () => {
        if (overviewStateRef.current !== 'ready') { message.warning('任务快照不是最新，请先成功刷新'); return }
        try { await api.switchNow(task.requestId, lease.signal()); await loadOverview(overviewQuery, lease, true) }
        catch (error) { message.error(errorMessage(error)); throw error }
      },
    })
  }

  const openDetail = useCallback((task: TaskReference, navigate = true) => {
    restoreSequence.current++
    detailSequence.current++
    warningSequence.current++
    handledDeployment.current = task.id
    setPreviewOpen(false)
    setDetailTask(task)
    setDetail(undefined)
    setDetailState('loading')
    setDetailError('')
    setDetailQuery(initialDetailQuery())
    setDetailDraft('')
    setWarningKey(undefined)
    setWarningDevices(undefined)
    setWarningError('')
    if (navigate) onNavigate({ tab: 'deployment', deploymentId: task.id })
  }, [onNavigate])

  const openDetailById = (id: string) => {
    const task = overview?.active.find(item => item.id === id)
      ?? overview?.history.items.find(item => item.id === id)
      ?? (overview?.recent?.id === id ? overview.recent : undefined)
    openDetail(task ?? { id, title: '本次部署', requestId: id })
  }

  const clearDetail = useCallback(() => {
    detailSequence.current++
    warningSequence.current++
    setDetailTask(undefined)
    setDetail(undefined)
    setWarningKey(undefined)
    setWarningDevices(undefined)
  }, [])

  const closeDetail = () => {
    restoreSequence.current++
    handledDeployment.current = undefined
    clearDetail()
    if (location.deploymentId) onNavigate({ deploymentId: undefined })
  }

  const restoreDeployment = useCallback(async (id: string) => {
    const sequence = ++restoreSequence.current
    if (startInFlight.current && startAttempt) {
      startSequence.current++
      startInFlight.current = false
      setStartSnapshot(undefined)
      setStartPhase('unresolved')
      setPreviewError('')
      setStartStatus(`原部署请求 ${startAttempt.requestId} 的结果仍需对账；已阻止旧响应覆盖当前记录`)
    }
    try {
      const record = await api.record(id, lease.signal())
      if (!lease.active() || sequence !== restoreSequence.current) return
      if (record.execution || record.preview?.authorizedAt) {
        if (record.preview) setPreview(record.preview)
        if (startAttempt?.requestId === id) {
          clearStartAttempt()
          setStartAttempt(undefined)
          setStartSnapshot(undefined)
          setStartConflict('')
          setStartPhase('idle')
          setStartStatus('')
        }
        const detailId = deploymentDetailId(id, record)
        openDetail({ id: detailId, title: '本次部署', requestId: id }, false)
        if (detailId !== id) onNavigate({ tab: 'deployment', deploymentId: detailId }, 'replace')
      } else if (record.preview) {
        const pendingAttempt = startAttempt && ['submitting', 'reconciling', 'unresolved'].includes(startPhase) ? startAttempt : undefined
        const restoringAttempt = pendingAttempt?.requestId === id ? pendingAttempt : undefined
        previewSequence.current++
        clearDetail()
        setPreview(record.preview)
        setPreviewReadOnly(!restoringAttempt)
        setPreviewOpen(true)
        setPreviewPending(false)
        setPreviewError('')
        if (!pendingAttempt || restoringAttempt) setStartAttempt(restoringAttempt)
        setStartSnapshot(undefined)
        setStartPhase(pendingAttempt ? 'unresolved' : 'idle')
        setStartStatus(restoringAttempt
          ? '已恢复原部署请求；请重新查询状态后再决定是否重试'
          : '历史预览只读恢复；原执行策略不可推断，请重新生成预览以部署')
      }
    } catch (error) {
      if (!lease.active() || sequence !== restoreSequence.current) return
      clearDetail()
      setDetailTask({ id, title: '本次部署', requestId: id })
      setDetailState('failed')
      setDetailError(`部署记录读取失败：${errorMessage(error)}`)
    }
  }, [api, clearDetail, clearStartAttempt, lease, onNavigate, openDetail, startAttempt, startPhase])

  useEffect(() => {
    const id = location.tab === 'deployment' ? location.deploymentId : undefined
    if (!id) {
      if (previewReadOnly && previewOpen) {
        previewSequence.current++
        restoreSequence.current++
        setPreviewOpen(false)
        setPreviewPending(false)
      }
      if (handledDeployment.current) {
        handledDeployment.current = undefined
        restoreSequence.current++
        clearDetail()
      }
      return
    }
    if (handledDeployment.current === id) return
    handledDeployment.current = id
    void restoreDeployment(id)
  }, [clearDetail, location, previewOpen, previewReadOnly, restoreDeployment])

  useEffect(() => {
    if (!detailTask) return
    const sequence = ++detailSequence.current
    setDetailState('loading')
    setDetailError('')
    setDetail(undefined)
    void api.detail(detailTask.id, detailQuery, lease.signal()).then(value => {
      if (!lease.active() || sequence !== detailSequence.current) return
      setDetail(value)
      setDetailState('ready')
    }).catch(error => {
      if (!lease.active() || sequence !== detailSequence.current) return
      setDetailState('failed')
      setDetailError(errorMessage(error))
    })
  }, [api, detailQuery, detailTask, lease])

  const loadWarningDevices = async (key: string, page = 1) => {
    if (!detailTask) return
    const sequence = ++warningSequence.current
    setWarningKey(key)
    setWarningState('loading')
    setWarningError('')
    setWarningDevices(undefined)
    try {
      const value = await api.warningDevices(detailTask.id, key, page, lease.signal())
      if (!lease.active() || sequence !== warningSequence.current) return
      setWarningDevices(value)
      setWarningState('ready')
    } catch (error) {
      if (!lease.active() || sequence !== warningSequence.current) return
      setWarningState('failed')
      setWarningError(errorMessage(error))
    }
  }

  const updateDetail = (patch: Partial<DeploymentDetailQuery>) => {
    warningSequence.current++
    setWarningKey(undefined)
    setWarningDevices(undefined)
    setWarningError('')
    setDetailQuery(current => ({ ...current, ...patch }))
  }

  const summaryValue = (value: number) => summary.state === 'loading' ? '检查中' : summary.state === 'failed' ? '不可用' : summary.state === 'partial' ? '部分未知' : value
  const statusBadge = (label: string) => {
    const tone = label === '健康' ? 'is-healthy' : label === '故障' ? 'is-critical' : label === '待确认' ? 'is-warning' : ''
    return <Tag bordered={false} className={`control-status-badge ${tone}`}>{label}</Tag>
  }

  const columns = [
    {
      title: '服务端组件', dataIndex: 'id', key: 'id', width: 175,
      render: (_: unknown, row: ServerRowModel) => (
        <Typography.Text strong ellipsis={{ tooltip: row.id }} style={{ display: 'block', maxWidth: 160 }}>{row.id}</Typography.Text>
      ),
    },
    {
      title: '当前版本', key: 'version', width: 175, render: (_: unknown, row: ServerRowModel) => row.version === 'unavailable'
        ? <Tooltip title={row.unavailableReason}><Typography.Text type="danger">不可用</Typography.Text></Tooltip>
        : <Typography.Text className="control-mono" ellipsis={{ tooltip: row.version }} style={{ display: 'block', maxWidth: 160 }}>{row.version}</Typography.Text>,
    },
    {
      title: '升级目标', key: 'target', width: 185, render: (_: unknown, row: ServerRowModel) => {
        const requested = selectedVersions[row.id] ?? row.selectedTarget
        const target = row.versions.includes(requested) ? requested : ''
        return row.versions.length
          ? <Select size="small" value={target || undefined} placeholder="目标版本不可用" style={{ width: 170 }}
            popupMatchSelectWidth={false}
            aria-label={`${row.id} 升级目标版本`}
            onChange={value => setSelectedVersions(current => ({ ...current, [row.id]: value }))}
            options={row.versions.map(version => ({ value: version, label: version === row.version ? `${version}（当前）` : version }))} />
          : <Typography.Text type="secondary">—</Typography.Text>
      },
    },
    { title: '健康', dataIndex: 'healthLabel', key: 'health', width: 80, render: (value: string) => statusBadge(value) },
    { title: '升级状态', dataIndex: 'statusLabel', key: 'status', width: 155, render: (value: string) =>
      <Typography.Text ellipsis={{ tooltip: value }} style={{ display: 'block', maxWidth: 140 }}>{value}</Typography.Text> },
    { title: '升级阶段', dataIndex: 'stageLabel', key: 'stage', width: 135, render: (value: string) =>
      <Typography.Text ellipsis={{ tooltip: value }} style={{ display: 'block', maxWidth: 120 }}>{value}</Typography.Text> },
    {
      title: '操作', key: 'action', width: 185, render: (_: unknown, row: ServerRowModel) => {
        const requestedTarget = selectedVersions[row.id] ?? row.selectedTarget
        const target = row.versions.includes(requestedTarget) ? requestedTarget : ''
        const currentSnapshotReady = componentsLoaded && componentsState === 'ready' && catalogState === 'ready' && optionsState === 'ready'
        const actionable = currentSnapshotReady && row.canPreview && Boolean(target) && (target !== row.version || row.sameVersionChange)
        const previewReason = !currentSnapshotReady ? '组件、目录或升级条件不是最新数据，请先成功刷新'
          : requestedTarget && !target ? '所选目标版本不在当前发布目录中'
          : row.previewDisabledReason ?? (!actionable ? (row.versions.length ? '没有可预览的版本变更' : '发布目录未就绪') : undefined)
        return <div><Space size={4} wrap>
          <Tooltip title={previewReason}>
            <span>
              <Button size="small" disabled={!actionable} aria-label={`${row.id} ${row.previewLabel}`}
                onClick={() => void openPreview({ scope: 'server', targets: [{ componentId: row.id, version: target }], nodeIds: [] })}>
                {row.previewLabel}
              </Button>
            </span>
          </Tooltip>
          {row.rollback ? <Tooltip title={!currentSnapshotReady ? '组件、目录或升级条件不是最新数据，请先成功刷新' : row.rollback.reason}>
            <span>
              <Button size="small" disabled={!currentSnapshotReady || !row.rollback.enabled} aria-label={`${row.id} 恢复前版`}
                onClick={() => void openPreview({ scope: 'server', action: 'rollback', previousSha256: row.rollback!.sha256,
                  targets: [{ componentId: row.id, version: row.rollback!.version }], nodeIds: [] })}>
                恢复前版
              </Button>
            </span>
          </Tooltip> : null}
        </Space>{previewReason ? <div className="control-inline-reason">{previewReason}</div> : null}</div>
      },
    },
  ]
  const historyColumns = [
    {
      title: '任务', key: 'title', width: 360, render: (_: unknown, task: DeploymentSummary) => <div style={{ minWidth: 0 }}>
        <Typography.Text strong ellipsis={{ tooltip: task.title }} style={{ display: 'block' }}>{task.title}</Typography.Text>
        <Typography.Text type="secondary" code title={task.id}
          style={{ display: 'block', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>{task.id}</Typography.Text>
      </div>,
    },
    {
      title: '结果', key: 'outcome', width: 190, render: (_: unknown, task: DeploymentSummary) => <Space size={4} wrap>
        <Tag>{deploymentOutcomeLabel(task.outcome)}</Tag>
        {task.action === 'rollback' ? <Tag color="blue">恢复前版</Tag> : null}
      </Space>,
    },
    {
      title: '目标', key: 'targets', width: 130, render: (_: unknown, task: DeploymentSummary) => {
        const counts = deploymentTaskCounts(task)
        return <Typography.Text>{counts.completed}/{counts.total} 完成{counts.failed ? ` · ${counts.failed} 失败` : ''}{counts.rolledBack ? ` · ${counts.rolledBack} 已回退` : ''}</Typography.Text>
      },
    },
    { title: '创建时间', key: 'createdAt', width: 150, render: (_: unknown, task: DeploymentSummary) => formatTime(task.createdAt) },
    { title: '操作', key: 'action', width: 90, render: (_: unknown, task: DeploymentSummary) => <Button size="small" aria-label={`${task.title} 查看详情`} onClick={() => openDetail(task)}>查看详情</Button> },
  ]

  const metricsView = serverMetricsView({
    loading: metricsLoading,
    ...(metrics ? { result: metrics } : {}),
    ...(metricsError ? { error: metricsError } : {}),
    ...(metricsSuccessAt ? { lastSuccessAt: metricsSuccessAt } : {}),
  })

  const displayedMetrics = metricsView.kind === 'failed' ? metricsView.stale : metricsView.kind === 'loading' ? undefined : metricsView
  const unhealthyRows = useMemo(() => rows.filter(row => row.healthLabel !== '健康'), [rows])
  const blockedRows = useMemo(() => rows.filter(row => row.optionStatus === 'blocked'), [rows])
  const unhealthyComponents = unhealthyRows.length
  const overviewComponentRows = useMemo(() => {
    const score = (row: ServerRowModel) => (row.healthLabel !== '健康' ? 0 : row.optionStatus === 'blocked' ? 1 : row.optionStatus === 'available' ? 2 : 3)
    return [...rows].sort((a, b) => score(a) - score(b) || a.id.localeCompare(b.id)).slice(0, 8)
  }, [rows])
  const alertItems = useMemo(() => {
    const items: Array<{ key: string; title: string; meta: string; value: string; unit: string; tone: 'is-danger' | 'is-warning'; targetTab: ServerTab; componentIds?: string[] }> = []
    const componentMeta = (items: ServerRowModel[]) => {
      const ids = items.map(item => item.id)
      const names = `${ids.slice(0, 3).join('、')}${ids.length > 3 ? ` 等 ${ids.length} 个` : ''}`
      const readAt = readTimes.components ? `最近成功读取 ${formatTime(readTimes.components)}` : '未提供读取时间'
      const evidence = items.some(item => item.healthError || item.previewDisabledReason || item.unavailableReason || item.stageLabel !== '—') ? '可查看组件详情' : '未提供错误详情'
      return `${names} · ${readAt} · ${evidence}`
    }
    if (unhealthyComponents > 0) {
      items.push({ key: 'unhealthy', title: '组件运行异常', meta: componentMeta(unhealthyRows), value: String(unhealthyComponents), unit: '异常组件', tone: 'is-danger', targetTab: 'components', componentIds: unhealthyRows.map(row => row.id) })
    }
    if (summary.state === 'ready' && summary.blocked > 0) {
      items.push({ key: 'blocked', title: '升级目标受阻', meta: componentMeta(blockedRows), value: String(summary.blocked), unit: '受阻项', tone: 'is-warning', targetTab: 'components', componentIds: blockedRows.map(row => row.id) })
    }
    const storageAlert = observationStorageAlert(storageHealth)
    if (storageAlert) {
      items.push({ key: 'evidence-gap', ...storageAlert, targetTab: 'traces' })
    }
    return items
  }, [readTimes.components, storageHealth, summary.blocked, summary.state, unhealthyComponents, unhealthyRows, blockedRows])
  const latestTask = overview?.active[0] ?? overview?.recent
  const anomalyStateCurrent = componentsState === 'ready' && catalogState === 'ready' && optionsState === 'ready'
    && overviewState === 'ready' && !storageHealthLoading && !storageHealthError && Boolean(storageHealth)
  const latestTaskCounts = latestTask ? deploymentTaskCounts(latestTask) : undefined
  const openAlert = (item: typeof alertItems[number]) => {
    if (item.componentIds) {
      setComponentQuery('')
      setComponentHealth('')
      setFocusedComponents(item.componentIds)
      setExpandedComponents(item.componentIds)
    }
    setTab(item.targetTab)
  }

  const overviewPanel = <div className="control-server-page">
    {(alertItems.length > 0 || latestTask) ? <section className="control-panel">
      <header className="control-panel-head">
        <div className="control-panel-title">
          <h2>活动异常与变更</h2>
          {alertItems.length > 0 ? <span className="control-alert-count">{alertItems.length}</span> : null}
        </div>
        <Button type="link" size="small" onClick={() => setTab('deployment')}>部署任务 →</Button>
      </header>
      <div className="control-alerts-grid">
        {alertItems.length > 0 ? <ul className="control-alert-list">
          {alertItems.map(item => <li key={item.key}>
            <button type="button" className="control-alert-item" aria-label={`${item.title}：${item.componentIds ? '查看异常组件' : '查看证据'}`} onClick={() => openAlert(item)}>
              <span className={`control-severity-icon ${item.tone === 'is-warning' ? 'is-warning' : ''}`} aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
                  <path d="M12 9v4" />
                  <path d="M12 17h.01" />
                </svg>
              </span>
              <div className="control-alert-item-main">
                <div className="control-alert-item-title">{item.title}</div>
                <div className="control-alert-item-meta">{item.meta}</div>
              </div>
              <div className={`control-alert-item-val ${item.tone}`}>
                {item.value}
                <small>{item.unit}</small>
              </div>
            </button>
          </li>)}
        </ul> : <div className="control-alert-list"><div className="control-alert-item-meta">{anomalyStateCurrent ? '当前无活动异常' : '异常状态未知或部分数据未更新'}</div></div>}
        {latestTask && latestTaskCounts ? <Tooltip title={latestTask.title}>
          <button type="button" className="control-alert-release" onClick={() => openDetail(latestTask)}>
            <div className="control-alert-release-head">
              <span className="control-release-icon" aria-hidden="true">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09Z" />
                  <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2Z" />
                  <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
                  <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
                </svg>
              </span>
              <div className="control-alert-release-copy">
                <div className="control-alert-release-title">{latestTask.title}</div>
                <div className="control-alert-release-meta control-mono">{`${latestTask.id.slice(0, 12)}… · ${deploymentOutcomeLabel(latestTask.outcome)}`}</div>
              </div>
            </div>
            <div className="control-alert-release-summary">{`完成 ${latestTaskCounts.completed} · 待确认 ${latestTaskCounts.pendingConfirmation} · 失败 ${latestTaskCounts.failed}`}</div>
          </button>
        </Tooltip> : null}
      </div>
    </section> : null}

    <div className="control-fleet-metrics">
      <article className="control-kpi-card">
        <div className="control-kpi-label">服务端组件</div>
        <div className="control-kpi-value">{componentsLoaded ? summary.total : '—'}<small>{componentsLoaded ? `/ ${healthyComponents} 最近健康` : ''}</small></div>
        <div className="control-kpi-foot">
          <span className={health.kind === 'healthy' ? 'is-success' : health.kind === 'unhealthy' ? 'is-danger' : 'is-warning'}>{health.label}</span>
        </div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">可升级</div>
        <div className={`control-kpi-value ${summary.state === 'ready' && summary.blocked > 0 ? 'is-warning' : ''}`}>{summaryValue(summary.upgradable)}</div>
        <div className="control-kpi-foot">
          <span className={summary.state === 'ready' && summary.blocked > 0 ? 'is-warning' : ''}>{`受阻 ${summaryValue(summary.blocked)}`}</span>
          <span>·</span>
          <span>{`待确认 ${pendingComponents}`}</span>
        </div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">
          <span>错误率</span>
          <Tooltip title={denominator === 'spans'
            ? '当前所选时间窗口内，失败 Span 数 ÷ 总 Span 数（RED 口径，不含子事件放大）；无 Span 时无分母。'
            : '当前所选时间窗口内，失败记录数 ÷ 窗口总记录数；无记录时无分母。'}>
            <span className="control-info-icon" aria-label="错误率口径">ⓘ</span>
          </Tooltip>
        </div>
        <div className={`control-kpi-value ${displayedMetrics && displayedMetrics.summary.errors > 0 ? 'is-danger' : ''}`}>
          {displayedMetrics ? (displayedMetrics.summary.errorRate ?? '—') : '—'}
        </div>
        <div className="control-kpi-foot">
          <span>{displayedMetrics ? `${denominator === 'spans' ? 'Span' : '记录'} ${displayedMetrics.summary.records} · 错误 ${displayedMetrics.summary.errors}` : metricsView.kind === 'failed' ? '聚合读取失败' : '读取窗口聚合…'}</span>
        </div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">
          <span>峰值 P95 延迟</span>
          <Tooltip title="服务端按 bucket 提供延迟统计；此处显示所选窗口内 p95 最高的 bucket。">
            <span className="control-info-icon" aria-label="P95 延迟口径">ⓘ</span>
          </Tooltip>
        </div>
        <div className="control-kpi-value">{displayedMetrics?.summary.peak?.p95 ?? '—'}</div>
        <div className="control-kpi-foot">
          <span>{displayedMetrics?.summary.peak ? `p50 ${displayedMetrics.summary.peak.p50} · max ${displayedMetrics.summary.peak.max}` : '窗口内无延迟统计'}</span>
        </div>
      </article>
    </div>

    <ServerMetricsCard view={metricsView} range={range} bucket={bucket} denominator={denominator} bucketAllowed={bucketAllowed}
      onRange={selectRange} onBucket={setBucket} onDenominator={setDenominator} onDrillBucket={handleDrillBucket}
      onRefresh={() => setWindowBase(Date.now())} />

    <div className="control-bottom-grid">
      <section className="control-panel">
        <header className="control-panel-head">
          <div className="control-panel-title">
            <h2>组件状态</h2>
            <span className={`control-status-badge ${health.tone}`}>{health.current ? `${healthyComponents}/${rows.length} 健康` : health.label}</span>
          </div>
          <Button type="link" size="small" onClick={() => setTab('components')}>全部组件 →</Button>
        </header>
        {componentsState === 'loading' && !componentsLoaded ? <div style={{ padding: 24 }}><Spin /></div> : !componentsLoaded
          ? <Alert type="warning" showIcon message="健康状态未知" description={componentsError || '尚未取得组件快照'} />
          : overviewComponentRows.length
          ? <Table<ServerRowModel> rowKey="id" size="small" tableLayout="fixed" pagination={false} dataSource={overviewComponentRows}
              columns={[
                {
                  title: '组件', dataIndex: 'id', key: 'id', width: 170,
                  render: (id: string) => <Typography.Text strong ellipsis={{ tooltip: id }} style={{ display: 'block' }}>{id}</Typography.Text>,
                },
                {
                  title: '当前版本', key: 'version', width: 165,
                  render: (_: unknown, row: ServerRowModel) => <Typography.Text className="control-mono" ellipsis={{ tooltip: row.version }} style={{ display: 'block' }}>{row.version}</Typography.Text>,
                },
                { title: '健康', dataIndex: 'healthLabel', key: 'health', width: 76, render: (value: string) => statusBadge(value) },
                {
                  title: '升级状态', dataIndex: 'statusLabel', key: 'status', width: 105,
                  render: (value: string) => <Typography.Text ellipsis={{ tooltip: value }} style={{ display: 'block' }}>{value}</Typography.Text>,
                },
              ]} />
          : componentsState === 'failed'
            ? <Alert type="warning" showIcon message="当前健康状态未知" description={`最近成功读取：${readTimes.components ? formatTime(readTimes.components) : '未知'}；上次快照没有组件。`} />
            : <div style={{ padding: 24 }}><Empty description="没有服务端组件" /></div>}
      </section>
      <ObservationStorageCard
        health={storageHealth}
        archive={archiveHealth}
        controlRuntime={controlRuntime}
        serverDiagnostics={serverDiagnostics}
        serverDiagnosticsError={serverDiagnosticsError}
        error={storageHealthError}
        loading={storageHealthLoading}
        onRefresh={() => void loadStorageHealth()}
      />
    </div>
  </div>

  const componentsPanel = <Space direction="vertical" size={16} style={{ width: '100%' }}>
    {initialTarget ? <Alert type={initialTargetError ? 'warning' : 'info'} showIcon
      message={initialTargetError || `已定位 ${initialTarget.componentId}@${initialTarget.version}`} /> : null}
    <div className="control-fleet-metrics">
      <article className="control-kpi-card">
        <div className="control-kpi-label">服务端组件</div>
        <div className="control-kpi-value">{rows.length}</div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">{health.current ? '运行健康' : '最近读取健康'}</div>
        <div className={`control-kpi-value ${health.kind === 'healthy' ? 'is-success' : ''}`}>{componentsLoaded ? healthyComponents : '—'}</div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">待收敛</div>
        <div className={`control-kpi-value ${summary.state === 'ready' && summary.upgradable + summary.blocked > 0 ? 'is-warning' : ''}`}>{summaryValue(summary.upgradable + summary.blocked)}</div>
      </article>
      <article className="control-kpi-card">
        <div className="control-kpi-label">结果待确认</div>
        <div className="control-kpi-value">{pendingComponents}</div>
      </article>
    </div>
    <Card size="small" className="control-filter-card">
      <div className="control-filter-bar">
        <Input prefix={<SearchIcon />} allowClear aria-label="搜索服务端组件" placeholder="组件 ID 或版本" value={componentQuery}
          onChange={event => setComponentQuery(event.target.value)} className="control-filter-search" />
        <Select aria-label="运行健康" value={componentHealth} style={{ width: 150 }}
          options={componentHealthOptions} onChange={setComponentHealth} />
        <Button onClick={() => { setComponentQuery(''); setComponentHealth(''); setFocusedComponents([]); setExpandedComponents([]) }}>清除筛选</Button>
      </div>
    </Card>
    <Card size="small"
      title={<Space size={8} className="control-card-title"><span>服务端组件</span><Typography.Text type="secondary">{componentsState === 'loading' && !rows.length ? '读取中…' : `显示 ${visibleComponents.length} / 共 ${rows.length} 个`}</Typography.Text></Space>}
      extra={<Button size="small" onClick={refreshComponents}>刷新</Button>}>
      {componentsState === 'loading' && !componentsLoaded ? <Spin /> : !componentsLoaded
        ? <Alert type="warning" showIcon message="服务端组件不可用，健康状态未知" description={componentsError} />
        : visibleComponents.length
        ? <Table<ServerRowModel> rowKey="id" size="small" pagination={false} dataSource={visibleComponents} columns={columns} scroll={{ x: 'max-content' }}
          rowClassName={row => focusedComponents.includes(row.id) ? 'control-component-row-focused' : ''}
          expandable={{
            expandedRowKeys: expandedComponents,
            onExpandedRowsChange: keys => setExpandedComponents(keys.map(String)),
            expandedRowRender: row => {
              const component = components.find(item => item.id === row.id)
              const latest = component?.deployments?.at(-1)
              return <Descriptions size="small" column={{ xs: 1, md: 2 }} items={[
                { key: 'health', label: '健康检查', children: row.healthError || '未提供错误详情' },
                { key: 'upgrade', label: '升级条件', children: row.statusLabel },
                { key: 'preview', label: '操作限制', children: row.previewDisabledReason || row.unavailableReason || '无额外限制' },
                { key: 'deployment', label: '最近部署', children: latest ? <Typography.Text code>{latest.id || '未提供 ID'}</Typography.Text> : '未提供' },
                { key: 'phase', label: '部署阶段', children: latest ? `${latest.parentPhase || latest.status}` : '未提供' },
                { key: 'updated', label: '更新时间', children: latest?.updatedAt ? formatTime(latest.updatedAt) : '未提供' },
                { key: 'error', label: '部署错误', children: latest?.parentError || latest?.error || '未提供' },
              ]} />
            },
          }} />
        : <Empty description={rows.length ? '当前筛选没有匹配的组件' : componentsState === 'failed' ? '上次快照为空，当前健康状态未知' : '没有服务端组件'} />}
    </Card>
    <Card size="small" title="安装核验限制与隔离"
      extra={<Space size={8}><Typography.Text type="secondary">{isolation.length} 项</Typography.Text><Button size="small" onClick={() => void loadIsolation()}>刷新隔离项</Button></Space>}>
      {isolationError ? <Alert type="error" showIcon message={`隔离项读取失败：${isolationError}`} /> : isolationState === 'loading' && !isolation.length ? <Spin />
        : isolation.length ? <Table<DeploymentIsolation & { nodeId: string }> rowKey={item => `${item.nodeId}/${item.componentId}`} size="small"
            dataSource={isolation} scroll={{ x: 'max-content' }}
            pagination={{ current: isolationPage, pageSize: 10, showSizeChanger: false, onChange: setIsolationPage }}
            columns={[
              { title: '对象', key: 'node', render: (_: unknown, item) => <Space direction="vertical" size={0}><Typography.Text>{item.nodeId}</Typography.Text><Typography.Text type="secondary">{item.componentId}@{item.version}</Typography.Text></Space> },
              { title: '原因', dataIndex: 'reason', key: 'reason' },
              { title: '阻塞来源', key: 'blockedBy', render: (_: unknown, item) => item.blockedBy ? `${item.blockedBy.nodeId}/${item.blockedBy.componentId}` : '—' },
            ]} />
        : <Empty description="没有安装核验限制或隔离项" />}
    </Card>
  </Space>

  const deploymentPanel = <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <Card size="small" title="当前部署与最近结果" extra={<Space wrap>
      <Button size="small" onClick={() => void loadOverview(overviewQuery)}>刷新进度</Button>
      <Tooltip title={allPreview.reason}><span>
        <Button type="primary" disabled={!allPreview.enabled}
          onClick={() => void openPreview({ scope: 'server', allLatest: true, targets: [], nodeIds: [] })}>预览全部服务端目标</Button>
      </span></Tooltip>
    </Space>}>
      {overviewState === 'loading' && !overview ? <Spin /> : <TaskList overview={overview} writesEnabled={overviewState === 'ready'} onWithdraw={withdraw} onSwitch={switchNow} onDetail={openDetail} />}
      {overview && overviewState !== 'ready' ? <Alert type="warning" showIcon message="任务快照不是最新，撤回和确认切换已暂停" /> : null}
      {overview && overview.activeCount > 0 ? <Pagination current={overview.activePage} pageSize={20} total={overview.activeCount}
        hideOnSinglePage showSizeChanger={false} showTotal={total => `共 ${total} 个活动任务`}
        onChange={page => setActivePage(page)} /> : null}
    </Card>
    <Card size="small" title="历史任务">
      <div className="control-filter-bar control-history-toolbar">
        <Input prefix={<SearchIcon />} allowClear aria-label="搜索历史任务" placeholder="标题、组件或任务 ID" value={historyDraft}
          onChange={event => {
            const value = event.target.value
            setHistoryDraft(value)
            if (!value) setHistory(prev => ({ ...prev, q: '', page: 1 }))
          }}
          onPressEnter={() => setHistory(prev => ({ ...prev, q: historyDraft, page: 1 }))}
          className="control-filter-search" />
        <Select aria-label="历史任务结果" value={history.outcome} style={{ width: 180 }} onChange={value => setHistory(prev => ({ ...prev, outcome: value, page: 1 }))}
          options={outcomeOptions} />
        <Button onClick={() => setHistory(prev => ({ ...prev, q: historyDraft, page: 1 }))}>查询</Button>
        <Button onClick={() => { setHistoryDraft(''); setHistory({ q: '', outcome: '', page: 1 }) }}>清除筛选</Button>
      </div>
      {overviewError ? <Alert type="error" showIcon message={`历史任务读取失败：${overviewError}`} /> : overviewState === 'loading' && !overview ? <Spin />
        : overview?.history.items.length ? <>
            <Table<DeploymentSummary> rowKey="id" size="small" tableLayout="fixed" pagination={false} dataSource={overview.history.items}
              columns={historyColumns} scroll={{ x: 920 }} />
            <Pagination style={{ marginTop: 12 }} current={overview.history.page} pageSize={overview.history.pageSize}
              total={overview.history.total} showSizeChanger={false}
              showTotal={(total, [first, last]) => `第 ${first}–${last} 条 / 共 ${total} 条`} onChange={page => setHistory(prev => ({ ...prev, page }))} />
          </> : <Empty description="没有匹配的历史任务" />}
    </Card>
  </Space>

  const openDiagnosis = (traceId: string) => onNavigate({ tab: 'traces', traceId })
  const activeTraceWindow = drillWindow ?? window
  const tracesPanel = <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <DiagnosisSearch key={'search:' + (traceFocus ?? 'browse')} traceId={traceFocus} onSearch={openDiagnosis}
      onClear={traceFocus ? () => onNavigate({ tab: 'traces', traceId: undefined }) : undefined} />
    {traceFocus ? <ServerDiagnosis key={traceFocus} session={session} traceId={traceFocus}
      active={tab === 'traces'} observationStatus={observationStorageAlert(storageHealth)} onJumpLogs={handleJumpLogs} /> : null}
    <div hidden={Boolean(traceFocus)}>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Card size="small" className="control-filter-card">
          <div className="control-filter-bar">
            <Radio.Group size="small" optionType="button" aria-label="时间范围" value={range}
              onChange={event => selectRange(event.target.value as ServerRangeKey)}
              options={serverRangeOptions.map(option => ({ value: option.value, label: option.label }))} />
            <Tag style={{ margin: 0 }}>{`窗口 ${serverWindowLabel(activeTraceWindow)}`}</Tag>
            {drillWindow ? <Button size="small" onClick={() => setDrillWindow(undefined)}>恢复整窗</Button> : null}
            <Tooltip title="窗口在选定范围时固定；改变范围后请重新查询 Trace，导出的 JSON 使用同一窗口。">
              <span className="control-info-icon" aria-label="Trace 查询窗口说明">ⓘ</span>
            </Tooltip>
          </div>
        </Card>
        <ClientTracePanel context={serverEvidenceContext} session={session}
          window={activeTraceWindow} exportNodeId="server" active={tab === 'traces' && !traceFocus} onOpenDiagnosis={openDiagnosis} />
      </Space>
    </div>
  </Space>

  const logsPanel = visitedTabs.has('logs')
    ? <ServerLogsPanel session={session} active={tab === 'logs'} onJumpTrace={openDiagnosis} initialFilter={logJumpFilter} />
    : null

  const serverVersionText = componentsState === 'ready' ? productVersion?.version ?? '整体版本未确认' : '—'
  const retryAvailability = hasStartConflict
    ? { enabled: false as const, reason: '目录已冲突，请关闭并重新生成预览；不能沿用原计划重试' }
    : startAttempt && startSnapshot && session.currentUserId
      ? startRetryAvailability(startAttempt, startSnapshot.status, startSnapshot.record, session.currentUserId)
      : { enabled: false as const, reason: startAttempt && !session.currentUserId ? '无法验证部署请求创建人，不能重试' : '请先完成状态对账' }
  const reconciledStart = startAttempt && startSnapshot
    ? reconcileDeployment(startAttempt, startSnapshot.status, startSnapshot.record) : undefined
  const previewDetailId = reconciledStart?.kind === 'accepted' ? reconciledStart.detailId : undefined
  const pendingStartVisible = Boolean(startAttempt && !previewOpen && ['submitting', 'reconciling', 'unresolved'].includes(startPhase))

  return (
    <div ref={pageRoot} className="control-server-page">
      <div className="control-sr-only" role="status" aria-live="polite" aria-atomic="true">{liveStatus}</div>
      <div className="control-page-heading">
        <div className="control-page-heading-meta">
          <span className="control-version-pill">
            <span>服务端版本</span>
            <span className="control-mono">{serverVersionText}</span>
            {componentsState === 'ready' && productVersion?.status === 'modified' ? <span className="control-version-pill-meta">· 组件有差异</span> : null}
          </span>
          <span className={`control-status-badge ${health.tone}`}>
            {health.kind === 'healthy' || health.kind === 'unhealthy' ? `${healthyComponents}/${rows.length} · ${health.label}` : health.label}
          </span>
          {!health.current && readTimes.components ? <span className="control-inline-reason">最近成功读取：{formatTime(readTimes.components)}</span> : null}
        </div>

        {tab === 'overview' || tab === 'components' ? <div className="control-page-heading-actions">
          {tab === 'overview' ? <Button type="primary" onClick={() => setTab('traces')}>查找诊断证据</Button> : null}
          <Button onClick={() => { refreshComponents(); void loadOverview(overviewQuery); void loadStorageHealth() }}>刷新状态</Button>
        </div> : null}
      </div>
      {pendingStartVisible ? <Alert type="warning" showIcon message="有尚未确认结果的部署请求"
        description={`${startAttempt?.requestId} · 请查询原请求，不要重复提交`}
        action={<Button size="small" onClick={reopenPendingStart}>查询原请求</Button>} /> : null}
      {startStorageError ? <Alert type="error" showIcon message="部署恢复状态异常" description={startStorageError} /> : null}
      {(tab === 'overview' || tab === 'components' || tab === 'deployment') && componentsError ? <Alert type="error" showIcon message={`服务端组件查询失败：${componentsError}`} /> : null}
      {(tab === 'components' || tab === 'deployment') && catalogError ? <Alert type="error" showIcon message={`发布目录读取失败：${catalogError}`} /> : null}
      {(tab === 'components' || tab === 'deployment') && optionsError ? <Alert type="error" showIcon message={`升级条件检查失败：${optionsError}`} /> : null}
      {(tab === 'overview' || tab === 'deployment') && overviewError ? <Alert type="error" showIcon message={`任务进度读取失败：${overviewError}`} /> : null}
      <Tabs className="control-page-stack" activeKey={tab} onChange={value => setTab(value as ServerTab)}
        items={serverTabs.map(item => ({
          key: item.key,
          label: item.label,
          forceRender: true,
          children: item.key === 'overview' ? overviewPanel
            : item.key === 'components' ? componentsPanel
              : item.key === 'deployment' ? deploymentPanel
                : item.key === 'traces' ? (visitedTabs.has('traces') ? tracesPanel : null)
                  : logsPanel,
        }))} />
      <PreviewDialog
        open={previewOpen} pending={previewPending} preview={preview} error={previewError} startStatus={startStatus} phase={startPhase} readOnly={previewReadOnly}
        policy={policy} retry={retryAvailability} detailId={previewDetailId}
        onPolicy={setPolicy} onClose={closePreview} onStart={() => void startPreview()} onReconcile={() => void reconcilePreview()} onOpenDetail={openDetailById}
      />
      <TaskDetailDialog open={Boolean(detailTask)} task={detailTask} detail={detail} state={detailState} error={detailError}
        query={detailQuery} draft={detailDraft} onDraft={setDetailDraft} onClose={closeDetail}
        onQuery={updateDetail} onWarningDevices={key => void loadWarningDevices(key)}
        warningKey={warningKey} warningDevices={warningDevices} warningState={warningState} warningError={warningError}
        onWarningPage={page => void loadWarningDevices(warningKey!, page)} />
    </div>
  )
}

const formatMiB = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(bytes >= 1024 * 1024 ? 1 : 2)} MiB`
const formatRuntimeBrief = (rt: ProcessRuntimeHealth) => `${rt.eventLoopP99Ms.toFixed(1)} ms · ${formatMiB(rt.heapUsedBytes)}`
const formatRuntimeTooltip = (rt: ProcessRuntimeHealth) =>
  `Event Loop P99 ${rt.eventLoopP99Ms.toFixed(1)} ms · Heap ${formatMiB(rt.heapUsedBytes)} / ${formatMiB(rt.heapTotalBytes)} · RSS ${formatMiB(rt.rssBytes)} · 运行 ${Math.floor(rt.uptimeSec / 60)} 分钟`

function ObservationStorageCard({ health, archive, controlRuntime, serverDiagnostics, serverDiagnosticsError, error, loading, onRefresh }: {
  health?: ObservationStorageHealth
  archive?: ObservationArchiveHealth
  controlRuntime?: ProcessRuntimeHealth
  serverDiagnostics?: ServerRuntimeDiagnosticsSnapshot
  serverDiagnosticsError: string
  error: string
  loading: boolean
  onRefresh: () => void
}) {
  const archiveErrors = archive ? archive.flushFailures + archive.readFailures + archive.droppedRecords : 0
  const db = serverDiagnostics?.configured ? serverDiagnostics.diagnostics?.pluginDatabase : undefined
  const serviceObs = serverDiagnostics?.configured ? serverDiagnostics.diagnostics?.observation : undefined
  const serviceRuntime = serverDiagnostics?.configured ? serverDiagnostics.diagnostics?.runtime : undefined
  const serviceErrors = (serverDiagnostics?.diagnostics?.writeFailures ?? 0) + (serverDiagnostics?.diagnostics?.dropped ?? 0)
    + (serviceObs?.dropped ?? 0) + (serviceObs?.failed ?? 0)
  const dbPressureWarning = Boolean(db && (db.waiting > 0 || (db.slotRejections ?? 0) > 0 || (db.slowQueries ?? 0) > 0))
  return <section className="control-panel">
    <header className="control-panel-head">
      <div className="control-panel-title">
        <h2>观测采集</h2>
        {health ? <span className={`control-status-badge ${health.evidenceGap ? 'is-warning' : 'is-healthy'}`}>
          {health.evidenceGap ? '存在采集缺口' : '无采集缺口'}
        </span> : null}
      </div>
      <Button size="small" onClick={onRefresh} disabled={loading}>刷新接入状态</Button>
    </header>
    <div className="control-telemetry-body">
      {error ? <Alert style={{ marginBottom: 12 }} type="error" showIcon message={`观测接入状态读取失败：${error}`} /> : null}
      {serverDiagnosticsError ? <Alert style={{ marginBottom: 12 }} type="warning" showIcon message={`业务宿主运行诊断读取失败：${serverDiagnosticsError}`} /> : null}
      {health ? <>
        <div className="control-telemetry-head">
          <div>
            <span className="control-telemetry-time">{formatShortTime(health.lastReceivedAt ?? undefined)}</span>
            <span className="control-telemetry-sub">最近接收</span>
          </div>
          <span className="control-telemetry-sub">{`最近落盘 ${formatShortTime(health.lastSavedAt ?? undefined)}`}</span>
        </div>
        <div className="control-telemetry-grid">
          <div className="control-telemetry-cell">
            <Tooltip title="本地观测池当前保存的 Trace 记录数（容量上限 10,000 条，满后自动滚动覆盖最旧记录）">
              <span className="control-telemetry-cell-label">当前保留</span>
            </Tooltip>
            <strong>{health.stored !== undefined ? `${health.stored.toLocaleString('zh-CN')} / 10,000` : '—'}</strong>
          </div>
          <div className="control-telemetry-cell">
            <Tooltip title="当前在内存排队等待写盘的上报条数（队列上限 20,000 条）">
              <span className="control-telemetry-cell-label">待写队列</span>
            </Tooltip>
            <strong>{health.queued.toLocaleString('zh-CN')}</strong>
          </div>
          <div className="control-telemetry-cell">
            <Tooltip title="仅统计因队列满拒收或写盘失败导致的真实丢失，正常运行时应为 0">
              <span className="control-telemetry-cell-label">异常丢弃</span>
            </Tooltip>
            <strong className={health.dropped > 0 ? 'is-danger' : ''}>{health.dropped.toLocaleString('zh-CN')}</strong>
          </div>
          <div className="control-telemetry-cell">
            <Tooltip title="本次进程观测记录写盘失败次数">
              <span className="control-telemetry-cell-label">保存失败</span>
            </Tooltip>
            <strong className={health.saveFailures > 0 ? 'is-danger' : ''}>{health.saveFailures.toLocaleString('zh-CN')}</strong>
          </div>
          <div className="control-telemetry-cell">
            <Tooltip title={`启动恢复失败 ${health.restoreFailures} 次 · 过期段清理失败 ${health.cleanupFailures} 次`}>
              <span className="control-telemetry-cell-label">恢复/清理失败</span>
            </Tooltip>
            <strong className={(health.restoreFailures + health.cleanupFailures) > 0 ? 'is-danger' : ''}>
              {(health.restoreFailures + health.cleanupFailures).toLocaleString('zh-CN')}
            </strong>
          </div>
          <div className="control-telemetry-cell">
            <Tooltip title={(health.evictedImportant ?? 0) > 0
              ? `共淘汰 ${(health.evicted ?? 0).toLocaleString('zh-CN')} 条，其中 ${(health.evictedImportant ?? 0).toLocaleString('zh-CN')} 条为错误或操作等重要证据（已计入采集缺口）；累计去重 ${health.duplicates.toLocaleString('zh-CN')} 条`
              : `保留池满 10,000 条后按容量上限轮换的最旧普通记录数（重要错误/操作记录未被覆盖；累计去重 ${health.duplicates.toLocaleString('zh-CN')} 条）`}>
              <span className="control-telemetry-cell-label">滚动淘汰</span>
            </Tooltip>
            <strong className={(health.evictedImportant ?? 0) > 0 ? 'is-warning' : ''}>{(health.evicted ?? 0).toLocaleString('zh-CN')}</strong>
          </div>
          {archive ? <>
            <div className="control-telemetry-cell">
              <Tooltip title={`归档开关：${archive.enabled ? '已启用' : '已关闭'} · 全量保留 ${archive.retentionHours}h / 错误保留 ${archive.errorsRetentionHours}h · 分片 ${archive.chunkCount}（错误 ${archive.errorChunkCount}） · 已归档 ${archive.archivedRecords.toLocaleString('zh-CN')} 条 · 已淘汰 ${archive.prunedChunks} 片`}>
                <span className="control-telemetry-cell-label">滚动归档</span>
              </Tooltip>
              <strong>{archive.enabled ? `${formatMiB(archive.compressedBytes)} / ${formatMiB(archive.maxBytes)}` : '已关闭'}</strong>
            </div>
            <div className="control-telemetry-cell">
              <Tooltip title={`写入失败 ${archive.flushFailures} · 读取失败 ${archive.readFailures} · 队列丢弃 ${archive.droppedRecords}${archive.lastError ? ` · 最近错误：${archive.lastError}` : ''}`}>
                <span className="control-telemetry-cell-label">归档异常</span>
              </Tooltip>
              <strong className={archiveErrors > 0 ? 'is-danger' : ''}>{archiveErrors.toLocaleString('zh-CN')}</strong>
            </div>
          </> : null}
          {db ? <div className="control-telemetry-cell">
            <Tooltip title={`活跃连接池 ${db.pools} 个 · 活跃会话 ${db.sessions} · 执行中 ${db.inFlight} · 单池上限 ${db.maxConnectionsPerPool} · 单会话并发上限 ${db.maxInFlightPerSession} · 慢查询 ${db.slowQueries ?? 0} · 查错 ${db.queryErrors ?? 0} · 并发拒收 ${db.slotRejections ?? 0}${db.maxQueryMs ? ` · 最慢 ${db.maxQueryMs} ms` : ''}`}>
              <span className="control-telemetry-cell-label">业务数据库连接池</span>
            </Tooltip>
            <strong className={dbPressureWarning ? 'is-warning' : ''}>{`${Math.max(0, db.total - db.idle)}/${db.total} · 等待 ${db.waiting}`}</strong>
          </div> : null}
          {serverDiagnostics?.configured ? <div className="control-telemetry-cell">
            <Tooltip title={`日志丢弃 ${serverDiagnostics.diagnostics?.dropped ?? 0} · 写盘失败 ${serverDiagnostics.diagnostics?.writeFailures ?? 0} · OTLP 丢弃 ${serviceObs?.dropped ?? 0} · 失败 ${serviceObs?.failed ?? 0}${serverDiagnostics.diagnostics?.lastError ? ` · ${serverDiagnostics.diagnostics.lastError}` : ''}`}>
              <span className="control-telemetry-cell-label">业务宿主观测</span>
            </Tooltip>
            <strong className={serviceErrors > 0 ? 'is-danger' : ''}>{serviceErrors.toLocaleString('zh-CN')}</strong>
          </div> : null}
          {controlRuntime ? <div className="control-telemetry-cell">
            <Tooltip title={formatRuntimeTooltip(controlRuntime)}>
              <span className="control-telemetry-cell-label">Control 运行态</span>
            </Tooltip>
            <strong className={controlRuntime.eventLoopP99Ms >= 100 ? 'is-warning' : ''}>{formatRuntimeBrief(controlRuntime)}</strong>
          </div> : null}
          {serviceRuntime ? <div className="control-telemetry-cell">
            <Tooltip title={formatRuntimeTooltip(serviceRuntime)}>
              <span className="control-telemetry-cell-label">业务宿主运行态</span>
            </Tooltip>
            <strong className={serviceRuntime.eventLoopP99Ms >= 100 ? 'is-warning' : ''}>{formatRuntimeBrief(serviceRuntime)}</strong>
          </div> : null}
        </div>
        <div className="control-telemetry-foot">
          <span>{`进程启动 ${formatTime(health.startedAt ?? undefined)}`}</span>
          <Tooltip title="当前保留与待写队列为实时状态；其余计数为本次进程启动后的累计值，重启重置不代表业务恢复。">
            <span className="control-info-icon" aria-label="观测接入计数口径">ⓘ</span>
          </Tooltip>
        </div>
      </> : loading ? <Space><Spin size="small" /><Typography.Text type="secondary">正在读取观测接入状态…</Typography.Text></Space>
        : <Empty description="没有取得观测接入状态" />}
    </div>
  </section>
}

function ServerMetricsCard({ view, range, bucket, denominator, bucketAllowed, onRange, onBucket, onDenominator, onDrillBucket, onRefresh }: {
  view: ServerMetricsView
  range: ServerRangeKey
  bucket: ServerBucketKey
  denominator: 'records' | 'spans'
  bucketAllowed: boolean
  onRange: (range: ServerRangeKey) => void
  onBucket: (bucket: ServerBucketKey) => void
  onDenominator: (denominator: 'records' | 'spans') => void
  onDrillBucket: (row: BucketRow) => void
  onRefresh: () => void
}) {
  const [collapsed, setCollapsed] = useState(false)
  const [showTable, setShowTable] = useState(false)
  const [hoverIndex, setHoverIndex] = useState<number>()
  const displayed = view.kind === 'failed' ? view.stale : view.kind === 'loading' ? undefined : view
  const refreshing = view.kind === 'ready' || view.kind === 'empty' ? view.refreshing : false
  const bucketLabel = serverBucketOptions.find(option => option.value === bucket)?.label ?? bucket
  const unitLabel = denominator === 'spans' ? 'Span' : '记录'
  const rows = useMemo(() => displayed ? bucketRows(displayed.result) : [], [displayed])

  const [stage, setStage] = useState<HTMLDivElement | null>(null)
  const [size, setSize] = useState({ width: 760, height: 220 })
  useEffect(() => {
    if (!stage) return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width > 54 && height > 40) setSize({ width, height })
    })
    observer.observe(stage)
    return () => observer.disconnect()
  }, [stage])

  const chart = useMemo(() => {
    if (!rows.length) return undefined
    const p95Values = rows.map(row => row.p95Ms).filter((value): value is number => value !== undefined)
    const hasLatency = p95Values.length > 0
    const { width, height } = size
    const padLeft = 40
    const padRight = hasLatency ? 46 : 14
    const padTop = 14
    const padBottom = 26
    const plotW = width - padLeft - padRight
    const plotH = height - padTop - padBottom
    const maxCount = Math.max(1, ...rows.map(row => Math.max(row.count, row.errors)))
    const maxP95 = hasLatency ? Math.max(1, ...p95Values) : 1
    const xAt = (index: number) => rows.length === 1 ? padLeft + plotW / 2 : padLeft + (index / (rows.length - 1)) * plotW
    const yAt = (value: number) => padTop + plotH - (value / maxCount) * plotH
    const yLatencyAt = (value: number) => padTop + plotH - (value / maxP95) * plotH
    const points = rows.map((row, index) => ({
      x: xAt(index),
      yCount: yAt(row.count),
      yErr: yAt(row.errors),
      yP95: row.p95Ms !== undefined ? yLatencyAt(row.p95Ms) : undefined,
      row,
    }))
    const linePath = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${point.yCount.toFixed(1)}`).join(' ')
    const areaPath = `${linePath} L${points[points.length - 1]!.x.toFixed(1)},${(padTop + plotH).toFixed(1)} L${points[0]!.x.toFixed(1)},${(padTop + plotH).toFixed(1)} Z`
    const errorPath = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)},${point.yErr.toFixed(1)}`).join(' ')
    let p95Path = ''
    let segmentOpen = false
    for (const point of points) {
      if (point.yP95 === undefined) { segmentOpen = false; continue }
      p95Path += `${segmentOpen ? ' L' : (p95Path ? ' M' : 'M')}${point.x.toFixed(1)},${point.yP95.toFixed(1)}`
      segmentOpen = true
    }
    const ticks = [0, 0.5, 1].map(ratio => ({
      y: padTop + plotH * (1 - ratio),
      label: String(Math.round(maxCount * ratio)),
      latencyLabel: hasLatency ? `${Math.round(maxP95 * ratio)}ms` : undefined,
    }))
    return { width, height, padLeft, padRight, padTop, plotW, plotH, points, linePath, areaPath, errorPath, p95Path, hasLatency, ticks }
  }, [rows, size])

  const hovered = chart && hoverIndex !== undefined ? chart.points[hoverIndex] : undefined

  return <section className="control-panel">
    <header className="control-panel-head">
      <div className="control-panel-title">
        <h2>服务端指标（窗口聚合）</h2>
        <div className="control-chart-legend">
          <span><i className="control-legend-dot" />{unitLabel}</span>
          <span><i className="control-legend-dot is-error" />错误</span>
          {chart?.hasLatency ? <span><i className="control-legend-dot is-latency" />P95 延迟</span> : null}
        </div>
      </div>
      <div className="control-panel-tools">
        <Radio.Group size="small" optionType="button" aria-label="统计口径" value={denominator}
          onChange={event => onDenominator(event.target.value as 'records' | 'spans')}
          options={[{ value: 'spans', label: 'Span (RED)' }, { value: 'records', label: '全部记录' }]} />
        <Radio.Group size="small" optionType="button" aria-label="时间范围" value={range}
          onChange={event => onRange(event.target.value as ServerRangeKey)}
          options={serverRangeOptions.map(option => ({ value: option.value, label: option.label }))} />
        <Radio.Group size="small" optionType="button" aria-label="聚合粒度" value={bucket}
          onChange={event => onBucket(event.target.value as ServerBucketKey)}
          options={serverBucketOptions.map(option => ({ value: option.value, label: option.label }))} />
        <Button size="small" type="text" onClick={() => setCollapsed(current => !current)}>{collapsed ? '展开趋势' : '收起趋势'}</Button>
        <Button size="small" onClick={onRefresh} disabled={!bucketAllowed}>刷新指标</Button>
      </div>
    </header>
    {!bucketAllowed ? <div style={{ padding: '12px 18px 0' }}><Alert type="warning" showIcon
      message={`${bucketLabel}粒度超出当前窗口：服务端最多返回 ${telemetryBucketLimit} 个 bucket，请选择更宽的聚合粒度。`} /></div> : null}
    {view.kind === 'failed' ? <div style={{ padding: '12px 18px 0' }}><Alert type="error" showIcon message={`服务端指标读取失败：${view.error}`}
      description={view.stale
        ? `${formatTime(view.stale.lastSuccessAt ?? view.stale.summary.generatedAt)} 最近一次成功读取的指标保留在下面；它们不代表当前窗口。`
        : '没有可用的聚合结果，也没有可以保留的上一次成功读取；这里不显示 0 条记录或 0% 错误率。'} /></div> : null}
    {!collapsed ? <div className="control-chart-body">
      {view.kind === 'loading' ? <Space><Spin size="small" /><Typography.Text type="secondary">正在读取窗口聚合…</Typography.Text></Space>
        : displayed && !displayed.summary.empty && chart ? <div ref={setStage}
            className={hovered && hovered.row.count > 0 ? 'control-chart-stage is-clickable' : 'control-chart-stage'}
            onMouseLeave={() => setHoverIndex(undefined)}
            onClick={() => { if (hovered && hovered.row.count > 0) onDrillBucket(hovered.row) }}
            onMouseMove={event => {
              const rect = event.currentTarget.getBoundingClientRect()
              const x = (event.clientX - rect.left) * chart.width / rect.width
              const ratio = Math.max(0, Math.min(1, (x - chart.padLeft) / chart.plotW))
              setHoverIndex(Math.min(chart.points.length - 1, Math.round(ratio * (chart.points.length - 1))))
            }}>
            <svg viewBox={`0 0 ${chart.width} ${chart.height}`} role="img" aria-label="服务端请求、错误与 P95 延迟趋势图">
              <defs>
                <linearGradient id="controlTrafficArea" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--ui-color-primary)" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="var(--ui-color-primary)" stopOpacity="0" />
                </linearGradient>
              </defs>
              {chart.ticks.map(tick => <g key={tick.label + tick.y}>
                <line className="control-chart-gridline" x1={chart.padLeft} x2={chart.width - chart.padRight} y1={tick.y} y2={tick.y} />
                <text className="control-chart-axis" x={chart.padLeft - 8} y={tick.y + 3} textAnchor="end">{tick.label}</text>
                {tick.latencyLabel ? <text className="control-chart-axis" x={chart.width - chart.padRight + 6} y={tick.y + 3} textAnchor="start">{tick.latencyLabel}</text> : null}
              </g>)}
              <path d={chart.areaPath} fill="url(#controlTrafficArea)" />
              <path className="control-chart-line" d={chart.linePath} />
              <path className="control-chart-error-line" d={chart.errorPath} />
              {chart.p95Path ? <path className="control-chart-latency-line" d={chart.p95Path} /> : null}
              {hovered ? <>
                <line className="control-chart-cursor" x1={hovered.x} x2={hovered.x} y1={chart.padTop} y2={chart.padTop + chart.plotH} />
                <circle className="control-chart-dot" cx={hovered.x} cy={hovered.yCount} r={4} />
                {hovered.row.errors > 0 ? <circle className="control-chart-dot is-error" cx={hovered.x} cy={hovered.yErr} r={3.5} /> : null}
                {hovered.yP95 !== undefined ? <circle className="control-chart-dot is-latency" cx={hovered.x} cy={hovered.yP95} r={3.5} /> : null}
              </> : null}
              <text className="control-chart-axis" x={chart.padLeft} y={chart.height - 6} textAnchor="start">{formatUtcClock(rows[0]!.start)}</text>
              <text className="control-chart-axis" x={chart.width - chart.padRight} y={chart.height - 6} textAnchor="end">{formatUtcClock(rows[rows.length - 1]!.end)}</text>
            </svg>
            {hovered ? <div className="control-chart-tooltip" style={hovered.x > chart.width / 2 ? { left: 12, right: 'auto' } : undefined}>
              <strong>{`${formatUtcClock(hovered.row.start)} – ${formatUtcClock(hovered.row.end)} UTC`}</strong>
              <div className="control-chart-tooltip-row"><span>{unitLabel}</span><b>{hovered.row.count}</b></div>
              <div className="control-chart-tooltip-row"><span>错误</span><b>{hovered.row.errors}</b></div>
              <div className="control-chart-tooltip-row"><span>p50 / p95</span><b>{`${hovered.row.p50} / ${hovered.row.p95}`}</b></div>
              <div className="control-chart-tooltip-row"><span>最大</span><b>{hovered.row.max}</b></div>
              {hovered.row.exemplarTraceId ? <div className="control-chart-tooltip-row"><span>样本 Trace</span><b className="control-mono">{`${hovered.row.exemplarTraceId.slice(0, 8)}…`}</b></div> : null}
            </div> : null}
          </div>
          : displayed?.summary.empty ? <Empty description="窗口内无记录" /> : null}
    </div> : null}
    {displayed ? <>
      <div className="control-data-lineage">
        <div className="control-data-lineage-left">
          <span className="control-mono">{displayed.summary.window}</span>
          <Tooltip title={displayed.summary.completeness.reason}>
            <Tag color="warning">{displayed.summary.completeness.tag}</Tag>
          </Tooltip>
          <span>{displayed.summary.retention.text}</span>
          {refreshing ? <Tag>刷新中</Tag> : null}
        </div>
        <Button size="small" type="link" onClick={() => setShowTable(current => !current)}>
          {showTable ? '收起各 bucket 记录与延迟' : `各 bucket 记录与延迟 (${rows.length})`}
        </Button>
      </div>
      {showTable ? <div style={{ borderTop: '1px solid var(--ui-color-divider)' }}>
        <Table<BucketRow> rowKey="key" size="small" dataSource={rows} scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 20, showSizeChanger: false, hideOnSinglePage: true }}
          columns={[
            { title: '开始（UTC）', dataIndex: 'start', key: 'start' },
            { title: '结束（UTC）', dataIndex: 'end', key: 'end' },
            { title: unitLabel, dataIndex: 'count', key: 'count' },
            { title: '错误', dataIndex: 'errors', key: 'errors' },
            { title: 'p50', dataIndex: 'p50', key: 'p50' },
            { title: 'p95', dataIndex: 'p95', key: 'p95' },
            { title: '最大', dataIndex: 'max', key: 'max' },
            {
              title: '下钻', key: 'drill', render: (_: unknown, row: BucketRow) => (
                <Button type="link" size="small" disabled={row.count === 0} onClick={() => onDrillBucket(row)}>
                  {row.exemplarTraceId ? '样本 Trace →' : '查看窗口 →'}
                </Button>
              ),
            },
          ]} />
      </div> : null}
    </> : null}
  </section>
}

function useFocusableTableScrollers(rootRef: RefObject<HTMLDivElement | null>) {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const update = () => {
      for (const content of root.querySelectorAll<HTMLElement>('.ant-table-content')) {
        if (content.scrollWidth <= content.clientWidth) {
          content.removeAttribute('tabindex')
          content.removeAttribute('role')
          content.removeAttribute('aria-label')
          continue
        }
        const title = content.closest('.ant-card')?.querySelector('.ant-card-head-title')?.textContent?.trim()
        content.tabIndex = 0
        content.setAttribute('role', 'region')
        content.setAttribute('aria-label', title ? `${title}，可横向滚动` : '表格内容，可横向滚动')
      }
    }
    update()
    const mutation = new MutationObserver(update)
    mutation.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] })
    const resize = new ResizeObserver(update)
    resize.observe(root)
    return () => { mutation.disconnect(); resize.disconnect() }
  }, [rootRef])
}

function TaskList({ overview, writesEnabled, onWithdraw, onSwitch, onDetail }: {
  overview?: DeploymentOverview
  writesEnabled: boolean
  onWithdraw: (task: DeploymentSummary) => void
  onSwitch: (task: DeploymentSummary) => void
  onDetail: (task: DeploymentSummary) => void
}) {
  if (!overview) return <Empty description="任务进度不可用" />
  const tasks = [...overview.active, ...(overview.recent ? [overview.recent] : [])]
  if (!tasks.length) return <Empty description="暂无部署任务" />
  return <Space direction="vertical" size={12} className="control-task-list">
    {tasks.map(task => <TaskCard key={task.id} task={task} writesEnabled={writesEnabled} onWithdraw={onWithdraw} onSwitch={onSwitch} onDetail={onDetail} />)}
  </Space>
}

function TaskCard({ task, writesEnabled, onWithdraw, onSwitch, onDetail }: {
  task: DeploymentSummary
  writesEnabled: boolean
  onWithdraw: (task: DeploymentSummary) => void
  onSwitch: (task: DeploymentSummary) => void
  onDetail: (task: DeploymentSummary) => void
}) {
  const counts = deploymentTaskCounts(task)
  const rollback = task.action === 'rollback'
  const manualSwitch = task.switchPolicy === 'manual' && !task.switchAuthorizedAt && task.active
    && (task.server?.phase === 'ready' || task.server?.phase === 'completed')
  return <Card size="small"
    title={<Typography.Text strong ellipsis={{ tooltip: task.title }} style={{ display: 'block' }}>{task.title}</Typography.Text>}
    extra={<Tag bordered={false} className={`control-status-badge ${task.outcome === 'failed' || task.outcome === 'recovery-failed' ? 'is-critical' : task.outcome === 'succeeded' ? 'is-healthy' : 'is-info'}`}>
      {deploymentOutcomeLabel(task.outcome)}
    </Tag>}>
    <div className="control-task-card-row">
      <div className="control-count-strip">
        {task.server ? <span className="control-count-pill">服务端 <strong>{rollback && task.server.phase === 'rolled-back' ? '已回退到原版本' : rollback && task.server.phase === 'failed' ? '恢复失败' : serverPhaseLabel(task.server.phase)}</strong></span> : null}
        <span className="control-count-pill"><strong>{counts.total}</strong> 共</span>
        <span className="control-count-pill"><strong>{counts.completed}</strong> 完成</span>
        <span className="control-count-pill"><strong>{counts.pendingConfirmation}</strong> 待确认</span>
        <span className="control-count-pill"><strong>{counts.running}</strong> 进行中</span>
        <span className="control-count-pill"><strong>{counts.failed}</strong> 失败</span>
        <span className="control-count-pill"><strong>{counts.rolledBack}</strong> 已回退</span>
        <span className="control-count-pill"><strong>{counts.notStarted}</strong> 未开始</span>
      </div>
      <Space size={8} wrap>
        <Button size="small" aria-label={`${task.title} 查看详情`} onClick={() => onDetail(task)}>查看详情</Button>
        {task.active && !task.withdrawnAt ? <Button danger size="small" disabled={!writesEnabled} aria-label={`${task.title} 撤回任务`} onClick={() => onWithdraw(task)}>撤回任务</Button> : null}
        {manualSwitch ? <Button type="primary" size="small" disabled={!writesEnabled} aria-label={`${task.title} 确认切换`} onClick={() => onSwitch(task)}>确认切换</Button> : null}
      </Space>
    </div>
  </Card>
}

function TaskDetailDialog({ open, task, detail, state, error, query, draft, onDraft, onClose, onQuery, onWarningDevices,
  warningKey, warningDevices, warningState, warningError, onWarningPage }: {
  open: boolean
  task?: TaskReference
  detail?: DeploymentDetail
  state: LoadState
  error: string
  query: DeploymentDetailQuery
  draft: string
  onDraft: (value: string) => void
  onClose: () => void
  onQuery: (patch: Partial<DeploymentDetailQuery>) => void
  onWarningDevices: (key: string) => void
  warningKey?: string
  warningDevices?: DeploymentPage<{ nodeId: string; name: string }>
  warningState: LoadState
  warningError: string
  onWarningPage: (page: number) => void
}) {
  const taskCounts = detail ? deploymentTaskCounts(detail.summary) : undefined
  const deviceDetail = detail && 'device' in detail ? detail.device : undefined
  const listDetail = detail && 'devices' in detail ? detail : undefined
  const shortHash = (value: string) => value.length > 16 ? `${value.slice(0, 10)}…${value.slice(-6)}` : value
  return <Modal open={open} centered
    title={task ? <Typography.Text strong ellipsis={{ tooltip: task.title }} style={{ display: 'block', maxWidth: 'calc(100% - 28px)' }}>{task.title}</Typography.Text> : '任务详情'}
    width={960} style={{ maxWidth: 'calc(100vw - 32px)' }}
    styles={{ body: { maxHeight: 'calc(100vh - 210px)', overflowY: 'auto' } }}
    onCancel={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    {state === 'loading' && !detail ? <Space><Spin /><Typography.Text>正在读取任务详情…</Typography.Text></Space> : null}
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {detail && task ? <Space direction="vertical" size={14} className="control-task-detail">
      <div className="control-modal-meta">
        <Tag bordered={false} className={`control-status-badge ${detail.summary.outcome === 'failed' || detail.summary.outcome === 'recovery-failed' ? 'is-critical' : detail.summary.outcome === 'succeeded' ? 'is-healthy' : 'is-info'}`}>
          {deploymentOutcomeLabel(detail.summary.outcome)}
        </Tag>
        {detail.summary.action === 'rollback' ? <Tag bordered={false} className="control-status-badge is-info">恢复前版</Tag> : null}
        {detail.summary.server ? <Tag bordered={false} className="control-status-badge">服务端 {serverPhaseLabel(detail.summary.server.phase)}</Tag> : null}
        <Tooltip title={`任务 ID：${detail.summary.id}`}>
          <span className="control-modal-meta-item">任务 <code className="control-mono">{shortHash(detail.summary.id)}</code></span>
        </Tooltip>
        <span className="control-modal-meta-item">{formatTime(detail.summary.createdAt)}</span>
      </div>
      {detail.summary.currentError ? <Alert type="warning" showIcon message={detail.summary.currentError} /> : null}
      {detail.summary.server?.error ? <Alert type="error" showIcon message={`服务端错误：${detail.summary.server.error}`} /> : null}
      {detail.summary.errorHistory?.length ? <section className="control-task-errors" aria-label="部署错误历史">
        <h3>错误历史</h3>
        <ul>
          {detail.summary.errorHistory.map((item, index) => <li key={`${item.targetNodeId}/${item.observedAt}/${index}`}>
            <Space size={6} wrap><Tag color={item.resolvedAt ? 'default' : 'red'}>{item.resolvedAt ? '已解决' : '未解决'}</Tag><Typography.Text strong>{item.targetNodeId}</Typography.Text></Space>
            <div className="control-error-message">{item.message}</div>
            <div className="control-alert-item-meta">观察 {formatTime(item.observedAt)}{item.resolvedAt ? ` · 解决 ${formatTime(item.resolvedAt)}` : ''}</div>
            {item.resolution ? <div className="control-alert-item-meta">{item.resolution.kind === 'verified-receipt' ? '有效回执核验' : '管理员对账'}{item.resolution.actor?.userId ? ` · ${item.resolution.actor.userId}` : ''}{item.resolution.reason ? ` · ${item.resolution.reason}` : ''}</div> : null}
          </li>)}
        </ul>
      </section> : null}
      {taskCounts ? <div className="control-count-strip">
        <span className="control-count-pill"><strong>{taskCounts.total}</strong> 共计</span>
        <span className="control-count-pill"><strong>{taskCounts.completed}</strong> 完成</span>
        <span className="control-count-pill"><strong>{taskCounts.pendingConfirmation}</strong> 待确认</span>
        <span className="control-count-pill"><strong>{taskCounts.running}</strong> 进行中</span>
        <span className="control-count-pill"><strong>{taskCounts.failed}</strong> 失败</span>
        <span className="control-count-pill"><strong>{taskCounts.rolledBack}</strong> 已回退</span>
        <span className="control-count-pill"><strong>{taskCounts.notStarted}</strong> 未开始</span>
      </div> : null}
      {deviceDetail ? <DeviceDetail device={deviceDetail} onBack={() => onQuery({ nodeId: undefined, page: 1 })} /> : null}
      {listDetail ? <>
        <div className="control-filter-bar">
          <Input prefix={<SearchIcon />} allowClear aria-label="搜索设备名称或节点 ID" placeholder="设备名称或节点 ID" value={draft}
            onChange={event => {
              const value = event.target.value
              onDraft(value)
              if (!value) onQuery({ query: '', page: 1, nodeId: undefined })
            }}
            onPressEnter={() => onQuery({ query: draft, page: 1, nodeId: undefined })} className="control-filter-search" />
          <Select aria-label="设备状态" value={query.status} style={{ width: 180 }} options={deviceStatusOptions}
            onChange={status => onQuery({ status, page: 1, nodeId: undefined })} />
          <Button onClick={() => onQuery({ query: draft, page: 1, nodeId: undefined })}>查询</Button>
          <Button onClick={() => { onDraft(''); onQuery({ status: 'attention', query: '', page: 1, nodeId: undefined }) }}>清除筛选</Button>
        </div>
        {listDetail.warnings.length ? <Card size="small" title="兼容性告警与隔离项">
          <Space direction="vertical" size={8}>
            {listDetail.warnings.map(warning => <Space key={warning.key} wrap>
              <Typography.Text>{warning.problem}</Typography.Text>
              <Tag>{warning.count} 台</Tag>
              <Button size="small" aria-label={`查看 ${warning.problem} 的设备名单`} onClick={() => onWarningDevices(warning.key)}>查看设备名单</Button>
            </Space>)}
            {listDetail.warningTotal > listDetail.warnings.length ? <Pagination current={query.warningPage ?? 1} pageSize={20} total={listDetail.warningTotal}
              showSizeChanger={false} onChange={warningPage => onQuery({ warningPage })} /> : null}
          </Space>
        </Card> : <Empty description="没有兼容性告警或隔离项" />}
        {warningKey ? <Card size="small" title="告警设备">
          {warningError ? <Alert type="error" showIcon message={warningError} /> : warningState === 'loading' && !warningDevices ? <Spin />
            : warningDevices?.items.length ? <>
              <Table<{ nodeId: string; name: string }> rowKey="nodeId" size="small" pagination={false} dataSource={warningDevices.items}
                columns={[{ title: '设备', dataIndex: 'name' }, { title: '节点 ID', dataIndex: 'nodeId' }]} />
              <Pagination style={{ marginTop: 12 }} current={warningDevices.page} pageSize={warningDevices.pageSize} total={warningDevices.total}
                showSizeChanger={false} onChange={onWarningPage} />
            </> : <Empty description="没有受影响设备" />}
        </Card> : null}
        <Card size="small" title="设备">
          {state === 'loading' && !listDetail.devices.items.length ? <Spin /> : listDetail.devices.items.length ? <>
            <Table rowKey="nodeId" size="small" pagination={false} dataSource={listDetail.devices.items} scroll={{ x: 'max-content' }} columns={[
              { title: '设备', key: 'name', render: (_: unknown, item) => <Space direction="vertical" size={0}><Typography.Text>{item.name}</Typography.Text><Typography.Text type="secondary">{item.nodeId}</Typography.Text></Space> },
              { title: '阶段', key: 'phase', render: (_: unknown, item) => <Tag>{serverPhaseLabel(item.phase)}</Tag> },
              { title: '更新时间', key: 'updatedAt', render: (_: unknown, item) => item.updatedAt ? formatTime(item.updatedAt) : '—' },
              { title: '连接', key: 'offline', render: (_: unknown, item) => item.offline ? '离线' : '在线/未知' },
              { title: '告警', dataIndex: 'warningCount', key: 'warningCount' },
              { title: '操作', key: 'action', render: (_: unknown, item) => <Button size="small" aria-label={`${item.name} 查看设备`} onClick={() => onQuery({ nodeId: item.nodeId, page: 1 })}>查看设备</Button> },
            ]} />
            <Pagination style={{ marginTop: 12 }} current={listDetail.devices.page} pageSize={listDetail.devices.pageSize} total={listDetail.devices.total}
              showSizeChanger={false} onChange={page => onQuery({ page, nodeId: undefined })} />
          </> : <Empty description="没有匹配设备" />}
        </Card>
      </> : null}
    </Space> : null}
  </Modal>
}

function DeviceDetail({ device, onBack }: { device: Extract<DeploymentDetail, { device: unknown }>['device']; onBack: () => void }) {
  return <Card size="small" title={device.name} extra={<Button size="small" onClick={onBack}>返回设备列表</Button>}>
    <Space direction="vertical" size={12} className="control-device-detail">
      <Descriptions size="small" column={2}>
        <Descriptions.Item label="节点 ID">{device.nodeId}</Descriptions.Item>
        <Descriptions.Item label="阶段">{serverPhaseLabel(device.phase)}</Descriptions.Item>
        <Descriptions.Item label="更新时间">{device.updatedAt ? formatTime(device.updatedAt) : '—'}</Descriptions.Item>
        <Descriptions.Item label="需要确认">{device.requiresConfirmation ? '是' : '否'}</Descriptions.Item>
      </Descriptions>
      {device.error ? <Alert type="error" showIcon message={device.error} /> : null}
      {device.receipt ? <Alert type={device.receipt.phase === 'ready' || device.receipt.phase === 'completed' ? 'info' : 'warning'} showIcon
        message={`回执：${serverPhaseLabel(device.receipt.phase)}${device.receipt.confirmed ? ' · 已确认' : ' · 未确认'}`}
        description={device.receipt.error} /> : <Alert type="warning" showIcon message="尚未收到设备回执" />}
      <Table rowKey="componentId" size="small" pagination={false} dataSource={device.components} scroll={{ x: 'max-content' }} columns={[
        { title: '组件', dataIndex: 'componentId' },
        { title: '当前', key: 'from', render: (_: unknown, item) => item.from ?? '未安装' },
        { title: '目标', dataIndex: 'to' },
        { title: '原因', key: 'reason', render: (_: unknown, item) => item.reason ?? '—' },
      ]} />
      {device.warnings.length ? <Alert type="warning" showIcon message={`兼容性告警 ${device.warnings.length} 条`}
        description={<ul>{device.warnings.map((warning, index) => <li key={`${warning.componentId}-${warning.dependencyId}-${index}`}>{warning.componentId} · {warning.reason}</li>)}</ul>} /> : null}
    </Space>
  </Card>
}

function PreviewDialog({ open, pending, preview, error, startStatus, phase, readOnly, policy, retry, detailId, onPolicy, onClose, onStart, onReconcile, onOpenDetail }: {
  open: boolean
  pending: boolean
  preview?: StoredDeploymentPreview
  error: string
  startStatus: string
  phase: StartPhase
  readOnly: boolean
  policy: 'independent' | 'manual'
  retry: { enabled: boolean; reason?: string }
  detailId?: string
  onPolicy: (policy: 'independent' | 'manual') => void
  onClose: () => void
  onStart: () => void
  onReconcile: () => void
  onOpenDetail: (id: string) => void
}) {
  const rollback = preview?.selection.action === 'rollback'
  const view = preview ? serverPreviewView(preview) : undefined
  const incompatible = preview?.selection.scope === 'server' ? preview.impact?.clients.devices.filter(device =>
    device.status === 'blocked' || device.status === 'offline') : undefined
  const busy = phase === 'submitting' || phase === 'reconciling'
  const canStart = Boolean(preview && view && !readOnly && !pending && !busy && phase !== 'rejected'
    && (phase === 'unresolved' ? retry.enabled : view.canStart))
  const canReconcile = Boolean(preview && (phase === 'unresolved' || phase === 'accepted' && !detailId))
  const shortHash = (value: string) => value.length > 20 ? `${value.slice(0, 12)}…${value.slice(-6)}` : value
  return <Modal open={open} centered title={rollback ? '恢复前版预览' : '部署预览'} width={760} style={{ maxWidth: 'calc(100vw - 32px)' }}
    styles={{ body: { maxHeight: 'calc(100vh - 210px)', overflowY: 'auto' } }}
    onCancel={onClose}
    footer={[
      <Button key="close" onClick={onClose}>关闭</Button>,
      ...(detailId ? [<Button key="detail" type="primary" onClick={() => onOpenDetail(detailId)}>查看本次任务</Button>] : []),
      ...(canReconcile ? [<Button key="reconcile" loading={phase === 'reconciling'} onClick={onReconcile}>重新查询状态</Button>] : []),
      <Button key="start" type="primary" onClick={onStart} loading={phase === 'submitting'} disabled={!canStart}>
        {phase === 'unresolved' && retry.enabled ? '使用原计划重试' : view?.kind === 'queued-intent' ? '授权排队' : rollback ? '开始恢复' : '开始升级'}
      </Button>,
    ]}>
    {pending ? <Space><Spin /><Typography.Text>正在生成升级预览…</Typography.Text></Space> : null}
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {startStatus ? <Alert style={{ marginTop: 12 }} type={phase === 'unresolved' ? 'warning' : phase === 'rejected' ? 'error' : phase === 'accepted' ? 'success' : 'info'} showIcon message={startStatus} /> : null}
    {phase === 'unresolved' && !retry.enabled ? <Alert type="warning" showIcon message={retry.reason || '尚未满足重试条件'} /> : null}
    {preview && view ? <Space direction="vertical" size={14} className="control-preview">
      {view.kind === 'error' ? <Alert type="error" showIcon message={`预览失败：${preview.error || '未提供原因'}`} /> : null}
      {view.kind === 'withdrawn' ? <Alert type="info" showIcon message="该部署请求已撤回" /> : null}
      {view.kind === 'superseded' ? <Alert type="warning" showIcon message={`该部署请求已被 ${preview.supersededBy} 替代`} /> : null}
      {view.kind === 'incomplete' ? <Alert type="warning" showIcon message="尚未形成可执行计划，且没有前置排队信息" /> : null}
      {preview.blockingReasons?.length ? <Alert type="warning" showIcon message="存在阻塞原因，只能查看预览" description={<ul>{preview.blockingReasons.map(reason => <li key={reason}>{reason}</li>)}</ul>} /> : null}
      <div className="control-count-strip">
        <Tooltip title={`目录修订：${preview.catalogRevision}`}>
          <span className="control-count-pill">目录 <strong className="control-mono" style={{ fontSize: 12 }}>{shortHash(preview.catalogRevision)}</strong></span>
        </Tooltip>
        <span className="control-count-pill"><strong>{preview.hostTargets.length}</strong> 目标设备</span>
        <span className="control-count-pill"><strong>{view.versionChanges ?? '—'}</strong> 版本变更</span>
        {view.hasOtherChanges ? <span className="control-count-pill">含退役或启停变化</span> : null}
        {rollback && preview.selection.previousSha256 ? <Tooltip title={preview.selection.previousSha256}>
          <span className="control-count-pill">归档 <strong className="control-mono" style={{ fontSize: 12 }}>{shortHash(preview.selection.previousSha256)}</strong></span>
        </Tooltip> : null}
      </div>
      <Card size="small" title={<Space size={8}><span>服务端变更</span><Typography.Text type="secondary">{preview.impact ? `${preview.impact.server.selected.length} 项` : '影响未知'}</Typography.Text></Space>}>
        {!preview.impact ? <Typography.Text type="secondary">服务端未提供影响信息，不能按零变更处理</Typography.Text>
          : preview.impact.server.selected.length ? <div className="control-version-flow-list">
            {preview.impact.server.selected.map(item => (
              <div key={item.componentId} className="control-version-flow-row">
                <span className="control-release-name" title={item.componentId}>{item.componentId}</span>
                <span className="control-version-flow-val control-mono">
                  {item.fromVersion ? `${item.fromVersion} → ${item.targetVersion}` : item.targetVersion}
                </span>
              </div>
            ))}
          </div> : <Typography.Text type="secondary">{view.hasOtherChanges ? '没有版本变更；该请求包含退役或启停变化' : '没有服务端版本变更'}</Typography.Text>}
      </Card>
      {preview.plan?.hosts.some(host => host.retirement) ? <div className="control-preview-other-changes">
        {preview.plan.hosts.filter(host => host.retirement).map(host => <div key={host.nodeId}>{host.nodeId} · 退役 {Object.keys(host.retirement!.installations).join('、') || '已冻结安装项'}</div>)}
      </div> : null}
      {incompatible?.length ? <Alert type="warning" showIcon
        message={`升级后客户端依赖不兼容 · 在线 ${incompatible.filter(item => item.status === 'blocked').length} 台，离线 ${incompatible.filter(item => item.status === 'offline').length} 台`}
        description={<details style={{ overflowWrap: 'anywhere' }}><summary>查看受影响插件</summary>
          {incompatible.map(item => <div key={item.nodeId}><strong>{item.nodeName ?? item.nodeId}</strong>
            {item.reasons.map(reason => <div key={reason}>{reason}</div>)}</div>)}
        </details>} /> : null}
      {preview.compatibilityWarnings?.length ? <Alert type="warning" showIcon message={`兼容性告警 ${preview.compatibilityWarnings.length} 条`}
        description={preview.compatibilityWarnings.slice(0, 5).map(item => <div key={`${item.nodeId}-${item.componentId}-${item.dependencyId}`}>{item.componentId} · {item.reason}</div>)} /> : null}
      <Space direction="vertical" size={4}>
        <Typography.Text strong>执行方式</Typography.Text>
        <Radio.Group aria-label="执行方式" value={policy} disabled={readOnly || phase !== 'idle' || !view.canStart} onChange={event => onPolicy(event.target.value)}>
          <Radio value="independent">独立执行</Radio>
          <Radio value="manual">手动确认切换</Radio>
        </Radio.Group>
      </Space>
    </Space> : null}
  </Modal>
}

const outcomeOptions = [
  { value: '', label: '全部结果' }, { value: 'succeeded', label: '升级成功' }, { value: 'partial', label: '部分完成' },
  { value: 'recovered', label: '升级失败，已回退到原版本' }, { value: 'rolled-back', label: '已回退到原版本' },
  { value: 'recovery-failed', label: '恢复失败' }, { value: 'withdrawn', label: '已撤回' }, { value: 'failed', label: '失败' },
]
const deviceStatusOptions = [
  { value: 'attention', label: '异常及未完成' }, { value: '', label: '全部' }, { value: 'preparing', label: '准备中' },
  { value: 'ready', label: '准备完成' }, { value: 'switching', label: '切换中' }, { value: 'restoring', label: '恢复中' },
  { value: 'completed', label: '已完成' }, { value: 'rolled-back', label: '已回退' }, { value: 'failed', label: '失败' },
  { value: 'superseded', label: '已被替代' }, { value: 'revoked', label: '已撤回' }, { value: 'queued', label: '排队中' },
]

const serverPhaseLabel = (phase: string) => ({
  completed: '升级成功', 'rolled-back': '失败已回退', failed: '失败', revoked: '已撤回', superseded: '已被替代', cancelled: '已取消',
  ready: '待确认', preparing: '准备中', switching: '切换中', restoring: '恢复中', queued: '排队中',
} as Record<string, string>)[phase] || phase

const formatTime = (value: string | undefined) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : value ?? '—'
const formatShortTime = (value: string | undefined) => value && Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
  : value ?? '—'
const formatUtcClock = (value: string) => {
  const match = /T(\d{2}:\d{2})/.exec(value)
  return match ? match[1]! : value
}
const errorMessage = (error: unknown) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.includes('observation storage unavailable')
    ? '观测存储不可用；这不是空窗口或零记录，请稍后重试'
    : text
}
