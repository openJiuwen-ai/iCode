// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { compareReleaseVersions } from '../../../../../engineering/release/contracts/release-versions.js'
import { telemetryBucketLimit, unarchivedImportant, type TelemetryAggregateResult } from '../../../../../observability/telemetry/contracts/evidence.js'
import type { ObservationStorageHealth } from '../../data/health.js'
import type { StoredDeploymentPreview } from '../../../../../operations/applications/deployment/contracts/deployment-records.js'
import type { EvidenceContext } from '../diagnostics/evidence-model.js'

export interface ServerDeploymentInput {
  status: string
  parentPhase?: string
  parentError?: string
  error?: string
}

export interface ServerComponentInput {
  id: string
  type?: string
  version: string
  health: string
  lastError?: string
  previousVersion?: string
  previousSha256?: string
  dependents?: string[]
  deployments?: ServerDeploymentInput[]
}

export interface ServerReleaseInput {
  componentId: string
  version: string
  sha256?: string
}

export interface ServerOptionInput {
  componentId: string
  targetVersion?: string
  status: 'current' | 'available' | 'blocked' | 'unavailable'
  reason?: string
  blockers?: Array<{ nodeName?: string; nodeId?: string; componentId?: string; reason: string }>
}

export interface ServerModelState {
  catalogReady: boolean
  optionsStatus: 'loading' | 'ready' | 'failed'
}

export interface ServerRowModel {
  id: string
  version: string
  healthLabel: string
  healthError?: string
  unavailableReason?: string
  versions: string[]
  selectedTarget: string
  sameVersionChange: boolean
  statusLabel: string
  stageLabel: string
  canPreview: boolean
  previewDisabledReason?: string
  previewLabel: '预览版本变更' | '查看阻塞预览'
  hasOption: boolean
  optionStatus?: ServerOptionInput['status']
  rollback?: { version: string; sha256: string; enabled: boolean; reason?: string }
}

export interface ServerSummary {
  total: number
  upgradable: number
  blocked: number
  state: 'loading' | 'failed' | 'partial' | 'ready'
}

const healthLabels: Record<string, string> = { healthy: '健康', pending: '待确认', critical: '故障', offline: '离线' }
const stageLabels: Record<string, string> = {
  preparing: '准备中', ready: '准备完成', switching: '升级中', restoring: '恢复中', completed: '已完成',
  'rolled-back': '已回退', failed: '失败', superseded: '已接管', revoked: '已撤回', 'pending-confirmation': '结果待确认',
  pending: '准备中', queued: '排队中',
}

const statusLabel = (option: ServerOptionInput | undefined, state: ServerModelState) => {
  if (state.optionsStatus === 'loading') return '正在检查升级条件…'
  if (state.optionsStatus === 'failed') return '升级条件检查失败'
  if (!option) return state.optionsStatus === 'ready' ? '未提供升级条件' : state.catalogReady ? '正在检查升级条件…' : '发布目录不可用'
  if (option.status === 'current') return '已是最新'
  if (option.status === 'available') return '可升级'
  if (option.status === 'blocked') return `升级受阻${option.reason ? `：${option.reason}` : ''}`
  return `无可用版本${option.reason ? `：${option.reason}` : ''}`
}

const stageLabel = (component: ServerComponentInput) => {
  const latest = component.deployments?.at(-1)
  if (!latest) return '—'
  const phase = latest.parentPhase || latest.status
  const cancelling = latest.parentPhase && ['pending', 'ready'].includes(latest.status)
    && ['failed', 'rolled-back', 'revoked', 'superseded'].includes(latest.parentPhase)
  const error = latest.parentError || latest.error
  return `${stageLabels[phase] || phase}${cancelling ? ' · Host 取消中' : ''}${error ? ` · ${error.slice(0, 180)}` : ''}`
}

export function serverRows(
  components: ServerComponentInput[],
  releases: ServerReleaseInput[],
  options: ServerOptionInput[],
  state: ServerModelState,
): ServerRowModel[] {
  return components.map(component => {
    const option = options.find(item => item.componentId === component.id)
    const versions = state.catalogReady
      ? releases.filter(release => release.componentId === component.id).map(release => release.version).sort(compareReleaseVersions).reverse()
      : []
    const sameVersionChange = option?.targetVersion === component.version && (option?.status === 'available' || option?.status === 'blocked')
    const selectedTarget = option?.targetVersion && versions.includes(option.targetVersion) ? option.targetVersion : versions[0] ?? ''
    const unavailable = component.version === 'unavailable'
    const rollbackVersion = component.previousVersion
    const rollbackRelease = rollbackVersion && component.previousSha256
      ? releases.find(release => release.componentId === component.id && release.version === rollbackVersion && release.sha256 === component.previousSha256)
      : undefined
    const rollbackReason = !rollbackVersion ? undefined
      : !component.previousSha256 ? '未报告归档摘要'
        : !state.catalogReady ? '发布目录不可用'
          : !rollbackRelease ? '目录中缺少可恢复版本'
            : component.type === 'platform' ? '平台 Host 不支持此处恢复'
              : undefined
    return {
      id: component.id,
      version: component.version,
      healthLabel: healthLabels[component.health] || component.health || '未知',
      ...(component.lastError ? { healthError: component.lastError } : {}),
      ...(component.version === 'unavailable' && component.lastError ? { unavailableReason: component.lastError } : {}),
      versions,
      selectedTarget,
      sameVersionChange,
      statusLabel: statusLabel(option, state),
      stageLabel: stageLabel(component),
      canPreview: state.optionsStatus === 'ready' && !unavailable && versions.length > 0 && (sameVersionChange || versions.some(version => version !== component.version)),
      ...(unavailable || state.optionsStatus !== 'ready' ? { previewDisabledReason: unavailable ? component.lastError ?? '组件当前身份不可用' : '升级条件不可用或正在刷新' } : {}),
      previewLabel: option?.status === 'blocked' ? '查看阻塞预览' : '预览版本变更',
      hasOption: option !== undefined,
      ...(option ? { optionStatus: option.status } : {}),
      ...(rollbackVersion ? { rollback: { version: rollbackVersion, sha256: component.previousSha256 ?? '', enabled: rollbackReason === undefined, ...(rollbackReason ? { reason: rollbackReason } : {}) } } : {}),
    }
  })
}

export function serverSummary(rows: ServerRowModel[], optionsStatus: ServerModelState['optionsStatus']): ServerSummary {
  if (optionsStatus === 'loading') return { total: rows.length, upgradable: 0, blocked: 0, state: 'loading' }
  if (optionsStatus === 'failed') return { total: rows.length, upgradable: 0, blocked: 0, state: 'failed' }
  return {
    total: rows.length,
    upgradable: rows.filter(row => row.optionStatus === 'available').length,
    blocked: rows.filter(row => row.optionStatus === 'blocked').length,
    state: rows.some(row => !row.hasOption) ? 'partial' : 'ready',
  }
}

export interface ServerHealthInput {
  status: 'loading' | 'ready' | 'failed'
  hasSnapshot: boolean
  lastSuccessAt?: string
}

export interface ServerHealthView {
  kind: 'loading' | 'empty' | 'unknown' | 'stale' | 'refreshing' | 'healthy' | 'unhealthy'
  label: string
  tone: 'is-info' | 'is-warning' | 'is-healthy' | 'is-critical'
  current: boolean
  unhealthy: number
  lastSuccessAt?: string
}

export function serverHealthView(rows: ServerRowModel[], input: ServerHealthInput): ServerHealthView {
  const unhealthy = rows.filter(row => row.healthLabel !== '健康').length
  const base = { unhealthy, ...(input.lastSuccessAt ? { lastSuccessAt: input.lastSuccessAt } : {}) }
  if (!input.hasSnapshot) return input.status === 'failed'
    ? { ...base, kind: 'unknown', label: '健康状态未知', tone: 'is-warning', current: false }
    : { ...base, kind: 'loading', label: '状态读取中', tone: 'is-info', current: false }
  if (input.status === 'failed') return { ...base, kind: 'stale', label: '当前健康状态未知', tone: 'is-warning', current: false }
  if (input.status === 'loading') return { ...base, kind: 'refreshing', label: '正在刷新', tone: 'is-info', current: false }
  if (rows.length === 0) return { ...base, kind: 'empty', label: '没有服务端组件', tone: 'is-info', current: true }
  return unhealthy
    ? { ...base, kind: 'unhealthy', label: `${unhealthy} 个组件异常`, tone: 'is-critical', current: true }
    : { ...base, kind: 'healthy', label: '全部运行健康', tone: 'is-healthy', current: true }
}

export interface ServerPreviewView {
  kind: 'error' | 'withdrawn' | 'superseded' | 'blocked' | 'accepted' | 'queued-intent' | 'ready' | 'incomplete'
  canStart: boolean
  impactKnown: boolean
  childPlanId?: string
  versionChanges?: number
  hasOtherChanges: boolean
}

export function serverPreviewView(preview: StoredDeploymentPreview): ServerPreviewView {
  const base = { impactKnown: preview.impact !== undefined, hasOtherChanges: false }
  if (preview.error) return { ...base, kind: 'error', canStart: false }
  if (preview.withdrawnAt) return { ...base, kind: 'withdrawn', canStart: false }
  if (preview.supersededBy) return { ...base, kind: 'superseded', canStart: false }
  if (preview.blockingReasons?.length) return { ...base, kind: 'blocked', canStart: false }
  if (preview.authorizedAt) return { ...base, kind: 'accepted', canStart: false, ...(preview.childPlanId ? { childPlanId: preview.childPlanId } : {}) }
  if (!preview.plan) return preview.predecessorIds.length
    ? { ...base, kind: 'queued-intent', canStart: true }
    : { ...base, kind: 'incomplete', canStart: false }
  const hosts = preview.plan.hosts
  return {
    ...base,
    kind: 'ready',
    canStart: true,
    versionChanges: hosts.flatMap(host => host.components).filter(component => component.change).length,
    hasOtherChanges: hosts.some(host => host.retirement
      || host.components.some(component => component.enabled !== (component.baseline?.enabled ?? false))),
  }
}

export function deploymentTaskCounts(summary: {
  targets?: { total: number; completed: number; pendingConfirmation: number; running: number; failed: number; rolledBack: number; cancelled: number; notStarted: number }
  server?: { phase: string } | null
  clients: { total: number; counts: Record<string, number> }
}) {
  if (summary.targets) return { ...summary.targets }
  const counts = summary.clients.counts ?? {}
  const server = summary.server?.phase
  const inPhase = (phases: string[]) => phases.includes(server ?? '') ? 1 : 0
  return {
    total: summary.clients.total + (summary.server ? 1 : 0),
    completed: (counts.completed ?? 0) + inPhase(['completed']),
    pendingConfirmation: (counts.ready ?? 0) + inPhase(['ready']),
    running: (counts.preparing ?? 0) + (counts.switching ?? 0) + (counts.restoring ?? 0) + inPhase(['preparing', 'switching', 'restoring']),
    failed: (counts.failed ?? 0) + inPhase(['failed']),
    rolledBack: (counts['rolled-back'] ?? 0) + inPhase(['rolled-back']),
    cancelled: (counts.revoked ?? 0) + (counts.superseded ?? 0) + inPhase(['revoked', 'superseded']),
    notStarted: 0,
  }
}

export function allServerPreviewAvailability(rows: ServerRowModel[], catalogReady: boolean): { enabled: boolean; reason?: string } {
  if (!catalogReady) return { enabled: false, reason: '发布目录未就绪' }
  const unavailable = rows.filter(row => (row.id === 'control-host' || row.id === 'business-host') && row.version === 'unavailable').map(row => row.id)
  return unavailable.length ? { enabled: false, reason: `平台 Host 身份不可用：${unavailable.join('、')}` } : { enabled: true }
}

export function initialServerVersions(target?: { componentId: string; version: string }): Record<string, string> {
  return target ? { [target.componentId]: target.version } : {}
}

export function deploymentOutcomeLabel(outcome: string): string {
  return ({
    succeeded: '升级成功', preparing: '准备中，等待确认切换', running: '进行中', partial: '部分完成',
    recovered: '升级失败，已回退到原版本', 'rolled-back': '已回退到原版本', 'recovery-failed': '恢复失败', withdrawn: '已撤回', failed: '失败', queued: '排队中',
  } as Record<string, string>)[outcome] || outcome
}

export const serverEvidenceContext: EvidenceContext = { kind: 'ready', nodes: [{ id: 'server', hostname: '服务端' }], missing: [] }

export type ServerRangeKey = '15m' | '1h' | '6h' | '24h'
export type ServerBucketKey = '1m' | '5m' | '15m'
export interface ServerRangeOption { value: ServerRangeKey; label: string; ms: number }
export interface ServerBucketOption { value: ServerBucketKey; label: string; ms: number }

const minuteMs = 60_000
export const serverRangeOptions: readonly ServerRangeOption[] = [
  { value: '15m', label: '最近 15 分钟', ms: 15 * minuteMs },
  { value: '1h', label: '最近 1 小时', ms: 60 * minuteMs },
  { value: '6h', label: '最近 6 小时', ms: 6 * 60 * minuteMs },
  { value: '24h', label: '最近 24 小时', ms: 24 * 60 * minuteMs },
]
export const serverBucketOptions: readonly ServerBucketOption[] = [
  { value: '1m', label: '1 分钟', ms: minuteMs },
  { value: '5m', label: '5 分钟', ms: 5 * minuteMs },
  { value: '15m', label: '15 分钟', ms: 15 * minuteMs },
]

const rangeMs = (range: ServerRangeKey) => serverRangeOptions.find(option => option.value === range)!.ms
export const serverBucketMs = (bucket: ServerBucketKey) => serverBucketOptions.find(option => option.value === bucket)!.ms

export function serverWindow(range: ServerRangeKey, now: Date): { since: string; until: string } {
  const until = now.getTime()
  return { since: new Date(until - rangeMs(range)).toISOString(), until: new Date(until).toISOString() }
}

export function serverBucketAllowed(range: ServerRangeKey, bucket: ServerBucketKey): boolean {
  return Math.ceil(rangeMs(range) / serverBucketMs(bucket)) <= telemetryBucketLimit
}

const utcInstant = (value: string): string => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z') : value
}

export function serverWindowLabel(window: { since: string; until: string }): string {
  return `${utcInstant(window.since)} → ${utcInstant(window.until)}（UTC）`
}

const durationText = (value: number | undefined) => value === undefined ? '—' : `${value} ms`

export interface AggregateSummary {
  window: string
  empty: boolean
  records: number
  errors: number
  errorRate?: string
  peak?: { bucketStart: string; p50: string; p95: string; max: string }
  completeness: { tag: '仅保留记录'; reason: string }
  retention: { retained: number; scanned: number; text: string }
  generatedAt: string
  dataCutoff: string
}

export function aggregateSummary(result: TelemetryAggregateResult): AggregateSummary {
  let peak: AggregateSummary['peak']
  let peakValue = -1
  for (const bucket of result.buckets) {
    if (!bucket.durationMs || bucket.durationMs.p95 <= peakValue) continue
    peakValue = bucket.durationMs.p95
    peak = {
      bucketStart: utcInstant(bucket.start),
      p50: durationText(bucket.durationMs.p50),
      p95: durationText(bucket.durationMs.p95),
      max: durationText(bucket.durationMs.max),
    }
  }
  return {
    window: serverWindowLabel({ since: result.windowStart, until: result.windowEnd }),
    empty: result.total === 0,
    records: result.total,
    errors: result.errors,
    ...(result.total === 0 || result.errorRate === null ? {} : { errorRate: `${Number((result.errorRate * 100).toFixed(2))}%` }),
    ...(peak ? { peak } : {}),
    completeness: { tag: '仅保留记录', reason: result.completeness.reason },
    retention: {
      retained: result.retainedRecords, scanned: result.scannedRecords,
      text: `本次范围扫描 ${result.scannedRecords} 条；存储共保留 ${result.retainedRecords} 条`,
    },
    generatedAt: utcInstant(result.generatedAt),
    dataCutoff: utcInstant(result.dataCutoff),
  }
}

export interface BucketRow {
  key: string
  rawStart: string
  rawEnd: string
  start: string
  end: string
  count: number
  errors: number
  p50: string
  p95: string
  max: string
  p95Ms?: number
  exemplarTraceId?: string
}

export function bucketRows(result: TelemetryAggregateResult): BucketRow[] {
  return result.buckets.map(bucket => ({
    key: bucket.start,
    rawStart: bucket.start,
    rawEnd: bucket.end,
    start: utcInstant(bucket.start),
    end: utcInstant(bucket.end),
    count: bucket.count,
    errors: bucket.errors,
    p50: durationText(bucket.durationMs?.p50),
    p95: durationText(bucket.durationMs?.p95),
    max: durationText(bucket.durationMs?.max),
    ...(bucket.durationMs ? { p95Ms: bucket.durationMs.p95 } : {}),
    ...(bucket.exemplarTraceId ? { exemplarTraceId: bucket.exemplarTraceId } : {}),
  }))
}

export interface ServerMetricsInput {
  loading: boolean
  result?: TelemetryAggregateResult
  error?: string
  lastSuccessAt?: string
}

export type ServerMetricsView =
  | { kind: 'loading' }
  | { kind: 'ready' | 'empty'; result: TelemetryAggregateResult; summary: AggregateSummary; refreshing: boolean }
  | { kind: 'failed'; error: string; stale?: { result: TelemetryAggregateResult; summary: AggregateSummary; lastSuccessAt?: string } }

export interface ObservationStorageAlert {
  cause?: 'retention'
  title: string
  meta: string
  value: string
  unit: string
  tone: 'is-danger' | 'is-warning'
}

export function observationStorageAlert(health: ObservationStorageHealth | undefined): ObservationStorageAlert | undefined {
  if (!health?.evidenceGap) return undefined
  const readFailures = health.readFailures ?? 0
  const failures = health.saveFailures + health.restoreFailures + health.cleanupFailures + readFailures
  const evictedImportant = unarchivedImportant(health)
  const parts = [
    readFailures > 0 ? `读取失败 ${readFailures}` : '',
    health.saveFailures > 0 ? `保存失败 ${health.saveFailures}` : '',
    health.restoreFailures > 0 ? `恢复失败 ${health.restoreFailures}` : '',
    health.cleanupFailures > 0 ? `清理失败 ${health.cleanupFailures}` : '',
    health.dropped > 0 && failures > 0 ? `异常丢弃 ${health.dropped}` : '',
    evictedImportant > 0 && (failures > 0 || health.dropped > 0) ? `重要证据淘汰 ${evictedImportant}` : '',
    health.queued > 0 ? `当前排队 ${health.queued}` : '',
  ].filter(Boolean)
  const title = readFailures > 0 ? '观测存储读取异常' : failures > 0 ? '观测存储写入异常'
    : health.dropped > 0 ? '观测上报积压丢弃'
    : evictedImportant > 0 ? '重要观测证据被覆盖'
    : '观测采集存在缺口'
  const meta = parts.join(' · ') || (evictedImportant > 0 ? '热存储达到保留上限，可按报错时间查归档' : '存在未落盘或损坏的观测记录')
  if (health.dropped > 0) return { title, meta, value: String(health.dropped), unit: '异常丢弃', tone: failures > 0 ? 'is-danger' : 'is-warning' }
  if (failures > 0) return { title, meta, value: String(failures), unit: '存储失败', tone: 'is-danger' }
  if (evictedImportant > 0) return { cause: 'retention', title, meta, value: String(evictedImportant), unit: '重要记录覆盖', tone: 'is-warning' }
  return { title, meta, value: '异常', unit: '采集缺口', tone: 'is-warning' }
}

export function serverMetricsView(input: ServerMetricsInput): ServerMetricsView {
  if (input.error) {
    return input.result
      ? { kind: 'failed', error: input.error, stale: { result: input.result, summary: aggregateSummary(input.result), ...(input.lastSuccessAt ? { lastSuccessAt: input.lastSuccessAt } : {}) } }
      : { kind: 'failed', error: input.error }
  }
  if (!input.result) return { kind: 'loading' }
  const summary = aggregateSummary(input.result)
  return { kind: summary.empty ? 'empty' : 'ready', result: input.result, summary, refreshing: input.loading }
}
