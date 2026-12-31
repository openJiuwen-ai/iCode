// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { HttpError } from '../../../framework/shared/http/request-contract.js'
import type { AgentExecutionLifecycleQuery, AgentExecutionLifecycleReport } from '../../../console/contracts/agent-inventory.js'
import {
  clientRequestIdPattern,
  matchesClientRequest,
  problemDiagnosisId,
  type ObservationRecordReader,
  type TelemetryRecord,
} from '../../telemetry/contracts/evidence.js'
import type {
  DiagnosticSupportingEvidence,
  DiagnosticToolCallResult,
  DiagnosticToolDescriptor,
  DiagnosticToolName,
  StructuredDiagnosisResult,
} from '../contracts/alerts-and-tools.js'
import {
  featureHistoryResolutions,
  featureHistoryRetentionMs,
  type FeatureHistoryResolution,
} from '../contracts/history.js'
import type { ObservationHealthView } from '../contracts/observation-health.js'
import { unarchivedImportant } from '../../telemetry/contracts/evidence.js'
import { analyzeBusinessInstances, matchesFeatureComponent, summarizeFeatures, type FeatureCatalog } from './feature-analysis.js'
import type { FeatureHistoryProjection } from './history-projection.js'
import { historyWindowFits } from './history-store.js'
import { diagnosticEvidence, diagnosticProblemByFingerprint, diagnosticProblems, redactDiagnosticLogSummary } from './observability/problems.js'
import type { ProblemTriageStore } from './problem-triage-store.js'

const MAX_RECORDS_PER_CALL = 200
const MAX_SCAN_RECORDS = 10_000
const MAX_CALLS_PER_MINUTE = 60

export const diagnosticToolDescriptors: readonly DiagnosticToolDescriptor[] = [
  { name: 'diagnosis.lookup', purpose: '根据诊断 ID（Trace ID 或请求 UUID）查询执行证据与首个失败步骤', readOnly: true, parameters: ['diagnosisId'] },
  { name: 'problems.list', purpose: '查询时间窗内的问题聚类、生命周期与处置状态', readOnly: true, parameters: ['since', 'until', 'nodeId', 'componentId', 'limit'] },
  { name: 'problems.impact', purpose: '查询指定问题指纹的业务影响实例数、节点比例、功能失败比例与版本分布', readOnly: true, parameters: ['fingerprint', 'since', 'until', 'nodeId', 'componentId'] },
  { name: 'features.summary', purpose: '获取业务功能完成率、结果确认率、失败阶段与未匹配路径统计', readOnly: true, parameters: ['since', 'until', 'featureId', 'nodeId', 'componentId'] },
  { name: 'features.instances', purpose: '查询指定功能或筛选条件下的脱敏业务实例列表', readOnly: true, parameters: ['since', 'until', 'featureId', 'status', 'nodeId', 'componentId', 'version', 'limit'] },
  { name: 'trace.get', purpose: '获取指定 Trace 的脱敏跨组件执行步骤链路', readOnly: true, parameters: ['traceId', 'limit'] },
  { name: 'agent.execution.get', purpose: '获取跨节点或单节点的 Agent 执行全生命周期时间线与停滞/资源证据', readOnly: true, parameters: ['executionId', 'nodeId', 'componentId', 'state', 'since', 'until', 'limit'] },
  { name: 'release.compare', purpose: '基于历史投影对比新旧版本的功能完成率、确认率与耗时 P95', readOnly: true, parameters: ['baselineVersion', 'candidateVersion', 'componentId', 'featureId', 'since', 'until', 'resolution'] },
  { name: 'observation.health', purpose: '查询采集、队列、限流、归档、查询超限、历史投影缺口与业务结果确认率健康状态', readOnly: true, parameters: [] },
]

export interface DiagnosticToolsDependencies {
  observation: ObservationRecordReader
  catalog: FeatureCatalog
  history?: Pick<FeatureHistoryProjection, 'query' | 'versionQuality' | 'versionComparison' | 'health'>
  triageStore?: ProblemTriageStore
  readAgentLifecycle(query: AgentExecutionLifecycleQuery & { visibleNodeIds?: readonly string[]; crossNode?: boolean; groupScoped?: boolean }): Promise<AgentExecutionLifecycleReport>
  readObservationHealth(): Promise<ObservationHealthView>
  now(): number
}

function redactRecord(record: TelemetryRecord) {
  return {
    kind: record.kind,
    name: record.name,
    componentId: record.componentId,
    version: record.version,
    nodeId: record.nodeId,
    traceId: record.traceId,
    spanId: record.spanId,
    ...(record.parentSpanId ? { parentSpanId: record.parentSpanId } : {}),
    ...(record.operationId ? { operationId: record.operationId } : {}),
    status: record.status,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    ...(record.status === 'error' ? { error: record.error?.message ? redactDiagnosticLogSummary(record.error.message) : 'error' } : {}),
  }
}

function redactDiagnosticProblem<T extends { error: string; cause: string }>(problem: T): T {
  return {
    ...problem,
    error: redactDiagnosticLogSummary(problem.error),
    cause: redactDiagnosticLogSummary(problem.cause),
  }
}

function completeWindow(health: ObservationHealthView) {
  const storage = health.observationStorage
  return !storage.evidenceGap
    && storage.dropped === 0
    && storage.evicted === 0
    && unarchivedImportant(storage) === 0
    && storage.saveFailures === 0
    && storage.restoreFailures === 0
    && (health.archive?.droppedRecords ?? 0) === 0
    && (health.archive?.flushFailures ?? 0) === 0
}

function parseWindow(args: Record<string, unknown>, nowMs: number, defaultHours = 1, maxHours = 24) {
  const untilMs = typeof args.until === 'string' ? Date.parse(args.until) : nowMs
  const sinceMs = typeof args.since === 'string' ? Date.parse(args.since) : untilMs - defaultHours * 3_600_000
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs <= sinceMs) {
    throw new HttpError(400, '无效的时间窗口参数')
  }
  if (untilMs - sinceMs > maxHours * 3_600_000) {
    throw new HttpError(400, `查询窗口不能超过 ${maxHours} 小时`)
  }
  return { sinceMs, untilMs, since: new Date(sinceMs).toISOString(), until: new Date(untilMs).toISOString() }
}

function boundedLimit(raw: unknown, fallback = 20): number {
  if (raw === undefined || raw === null) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_RECORDS_PER_CALL) {
    throw new HttpError(400, `limit 必须为 1 到 ${MAX_RECORDS_PER_CALL} 的整数`)
  }
  return parsed
}

export function createDiagnosticToolkit(deps: DiagnosticToolsDependencies) {
  const actorCalls = new Map<string, number[]>()

  const consumeBudget = (actorId: string, currentMs: number): number => {
    const windowStart = currentMs - 60_000
    const recent = (actorCalls.get(actorId) ?? []).filter(ts => ts >= windowStart)
    if (recent.length >= MAX_CALLS_PER_MINUTE) {
      throw new HttpError(429, '只读诊断工具调用频率超过预算上限，请稍后重试')
    }
    recent.push(currentMs)
    actorCalls.set(actorId, recent)
    return MAX_CALLS_PER_MINUTE - recent.length
  }

  const invoke = async (
    tool: DiagnosticToolName,
    args: Record<string, unknown>,
    context: { actorId: string; visibleNodeIds: readonly string[]; groupScoped?: boolean },
  ): Promise<DiagnosticToolCallResult> => {
    const currentMs = deps.now()
    const callsRemainingInWindow = consumeBudget(context.actorId, currentMs)
    const visible = new Set(context.visibleNodeIds)
    if (!context.groupScoped) visible.add('server')
    const observedAt = new Date(currentMs).toISOString()

    const checkNodeArg = (raw: unknown): string | undefined => {
      if (raw === undefined || raw === null || raw === '') return undefined
      if (typeof raw !== 'string') throw new HttpError(400, 'invalid nodeId')
      if (!visible.has(raw)) throw new HttpError(403, 'node is not visible')
      return raw
    }

    const wrap = <T>(
      data: T,
      returnedRecords: number,
      truncated: boolean,
      diagnosis: StructuredDiagnosisResult,
    ): DiagnosticToolCallResult<T> => ({
      tool,
      readOnly: true,
      redacted: true,
      observedAt,
      budget: { maxRecords: MAX_RECORDS_PER_CALL, returnedRecords, truncated, callsRemainingInWindow },
      data,
      diagnosis,
    })

    if (tool === 'observation.health') {
      if (context.groupScoped) throw new HttpError(403, 'automation token is restricted to authorized groups')
      const health = await deps.readObservationHealth()
      const statusLabel = health.issues.some(i => i.severity === 'critical')
        ? 'critical'
        : health.issues.length ? 'warning' : 'healthy'
      const confirmedFacts = [
        `观测链路当前状态为 ${statusLabel}，OTLP 接收 ${health.nodeOtlpIngress.accepted} 批，拒绝 ${health.nodeOtlpIngress.rejected} 批（限流 ${health.nodeOtlpIngress.limited}）。`,
        `热存储保留 ${health.observationStorage.stored} 条，丢弃 ${health.observationStorage.dropped} 条，422 查询超限 ${health.queryLimits.budgetRejected} 次，429 繁忙 ${health.queryLimits.busy} 次。`,
      ]
      if (health.businessConfirmation.available && health.businessConfirmation.confirmationRate !== null) {
        confirmedFacts.push(`业务结果确认率为 ${(health.businessConfirmation.confirmationRate * 100).toFixed(1)}%（观测 ${health.businessConfirmation.observed} 次）。`)
      }
      const missingEvidence: string[] = []
      if (!health.latestEvidenceAt) missingEvidence.push('尚无已接收的观测记录')
      if (!health.history.available) missingEvidence.push(`历史投影不可用：${health.history.unavailableReason ?? '未知原因'}`)
      if (health.history.gaps.length) missingEvidence.push(`历史投影存在 ${health.history.gaps.length} 段缺口`)
      return wrap(health, 1, false, {
        confirmedFacts,
        possibleCauses: health.issues.map(item => `[${item.code}] ${item.summary}`),
        supportingEvidence: [{ kind: 'health', id: observedAt, summary: `status=${statusLabel}, stored=${health.observationStorage.stored}, dropped=${health.observationStorage.dropped}, issues=${health.issues.length}` }],
        missingEvidence,
        suggestedSteps: health.issues.length === 0
          ? ['采集、存储与历史投影链路正常，可继续分析具体功能或问题聚类。']
          : ['优先排查 OTLP 限流、存储落盘错误、归档淘汰或历史投影缺口，再判断业务零异常是否可信。'],
      })
    }

    if (tool === 'diagnosis.lookup') {
      const rawId = typeof args.diagnosisId === 'string' ? args.diagnosisId : ''
      const diagnosisId = problemDiagnosisId(rawId)
      if (!diagnosisId) throw new HttpError(400, 'invalid diagnosisId')
      const isTrace = diagnosisId.length === 32
      const exactWindow = isTrace ? { traceId: diagnosisId } : { requestId: diagnosisId }
      const records = await deps.observation.readWindow(
        exactWindow,
        record => record.kind !== 'snapshot' && visible.has(record.nodeId)
          && (isTrace ? record.traceId === diagnosisId : matchesClientRequest(record, diagnosisId)),
        MAX_RECORDS_PER_CALL + 1,
      )
      const recordsTruncated = records.length > MAX_RECORDS_PER_CALL
      const slice = records.slice(0, MAX_RECORDS_PER_CALL)
      const evidence = diagnosticEvidence(slice)
      const rawProblems = diagnosticProblems(slice, clientRequestIdPattern.test(diagnosisId))
      const truncated = recordsTruncated || rawProblems.truncated
      const redactedProblems = rawProblems.items.map(redactDiagnosticProblem)
      const supportingEvidence: DiagnosticSupportingEvidence[] = redactedProblems.slice(0, 5).map(item => ({
        kind: 'problem', id: item.fingerprint, summary: `${item.stage} · ${item.cause} (${item.componentId})`,
      }))
      const confirmedFacts: string[] = [
        `按诊断 ID ${diagnosisId} 命中 ${slice.length} 条可见记录，关联 ${rawProblems.total} 组问题。`,
      ]
      if (evidence.status === 'errors') {
        confirmedFacts.push(`首个失败步骤：${evidence.firstFailure.componentId} · ${evidence.firstFailure.name}（版本 ${evidence.firstFailure.version}）。`)
      }
      const missingEvidence: string[] = []
      if (slice.length === 0) missingEvidence.push('未在留存窗口内找到该诊断 ID 的记录，可能尚未上报或已淘汰')
      if (recordsTruncated) missingEvidence.push('记录数超过单次工具预算上限，已截断')
      if (rawProblems.truncated) missingEvidence.push(`关联问题共 ${rawProblems.total} 组，仅返回前 ${redactedProblems.length} 组`)
      return wrap({ diagnosisId, evidence, problems: redactedProblems, steps: slice.map(redactRecord) }, slice.length, truncated, {
        confirmedFacts,
        possibleCauses: redactedProblems.slice(0, 3).map(item => `${item.componentId}/${item.stage}: ${item.cause}`),
        supportingEvidence,
        missingEvidence,
        suggestedSteps: evidence.status === 'errors'
          ? ['结合 trace.get 检查完整跨组件调用链，并使用 problems.impact 确认影响面与版本分布。']
          : ['检查 observation.health 确认采集链路是否存在丢弃或延迟。'],
      })
    }

    if (tool === 'trace.get') {
      const traceId = typeof args.traceId === 'string' && /^[a-f0-9]{32}$/i.test(args.traceId.trim())
        ? args.traceId.trim().toLowerCase() : undefined
      if (!traceId) throw new HttpError(400, 'invalid traceId')
      const limit = boundedLimit(args.limit, 100)
      const records = await deps.observation.readWindow(
        { traceId },
        record => visible.has(record.nodeId) && record.traceId === traceId,
        limit + 1,
      )
      const truncated = records.length > limit
      const slice = records.slice(0, limit).map(redactRecord)
      const errors = slice.filter(item => item.status === 'error')
      return wrap({ traceId, records: slice }, slice.length, truncated, {
        confirmedFacts: [`Trace ${traceId} 共返回 ${slice.length} 条记录，其中错误步骤 ${errors.length} 条。`],
        possibleCauses: errors.slice(0, 3).map(item => `${item.componentId}/${item.name}: ${item.error ?? 'error'}`),
        supportingEvidence: [{ kind: 'trace', id: traceId, summary: `${slice.length} spans/events, ${errors.length} errors` }],
        missingEvidence: slice.length === 0 ? ['未找到该 Trace 的留存记录'] : truncated ? ['Trace 步骤超过单次读取上限，已截断'] : [],
        suggestedSteps: errors.length ? ['查看首个错误步骤的上下游组件版本，并与正常 Trace 对比。'] : ['该 Trace 未包含错误记录。'],
      })
    }

    if (tool === 'problems.list' || tool === 'problems.impact') {
      const fingerprint = tool === 'problems.impact'
        ? (typeof args.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(args.fingerprint) ? args.fingerprint : undefined)
        : undefined
      if (tool === 'problems.impact' && !fingerprint) throw new HttpError(400, 'invalid fingerprint')
      const window = parseWindow(args, currentMs, 1, 24)
      const nodeId = checkNodeArg(args.nodeId)
      const componentId = typeof args.componentId === 'string' && args.componentId.trim() ? args.componentId.trim() : undefined
      const limit = boundedLimit(args.limit, 20)
      const allVisible = await deps.observation.readWindow(
        { since: window.since, until: window.until, ...(nodeId ? { nodeIds: [nodeId] } : {}) },
        record => record.kind !== 'snapshot' && visible.has(record.nodeId)
          && (!nodeId || record.nodeId === nodeId)
          && (!componentId || record.componentId === componentId || record.attributes?.componentId === componentId),
        MAX_SCAN_RECORDS + 1,
      )
      if (allVisible.length > MAX_SCAN_RECORDS) {
        throw new HttpError(422, '相关观测记录超过 10000 条，请缩小时间窗口或按节点/组件筛选')
      }
      const windowComplete = !context.groupScoped && completeWindow(await deps.readObservationHealth())
      const problemContext = {
        catalog: deps.catalog,
        windowRecords: allVisible,
        windowComplete,
      }

      if (tool === 'problems.impact') {
        const matched = diagnosticProblemByFingerprint(allVisible, fingerprint!, problemContext)
        if (!matched) {
          return wrap({ fingerprint: fingerprint!, found: false }, 0, false, {
            confirmedFacts: [`窗口 ${window.since} 至 ${window.until} 内未找到指纹 ${fingerprint!}。`],
            possibleCauses: [],
            supportingEvidence: [],
            missingEvidence: ['问题可能发生在所选窗口之外或已淘汰'],
            suggestedSteps: ['扩大时间窗口或改用 release.compare 查看历史投影统计。'],
          })
        }
        const triage = context.groupScoped ? undefined : deps.triageStore?.get(matched.fingerprint)
        const found = {
          ...redactDiagnosticProblem(matched),
          ...(triage ? { triage } : {}),
        }
        return wrap({ fingerprint: fingerprint!, found: true, problem: found }, 1, false, {
          confirmedFacts: [
            `问题 ${found.stage} · ${found.cause} 影响 ${found.impact.affectedBusinessInstances} 个业务实例、${found.impact.affectedNodes} 个节点，生命周期为 ${found.lifecycle}。`,
            ...(found.impact.firstSeenVersion ? [`首次出现版本：${found.impact.firstSeenVersion.componentId}@${found.impact.firstSeenVersion.version}。`] : []),
          ],
          possibleCauses: [`组件 ${found.componentId} 在阶段 ${found.stage} 触发 ${found.category}/${found.cause}`],
          supportingEvidence: [
            { kind: 'problem', id: found.fingerprint, summary: `affectedInstances=${found.impact.affectedBusinessInstances}, nodes=${found.impact.affectedNodes}` },
            { kind: 'trace', id: found.latestTraceId, summary: '最新样本 Trace' },
          ],
          missingEvidence: found.impact.participatingNodes === null ? ['缺少完整参与节点分母，无法计算节点影响比例'] : [],
          suggestedSteps: ['调用 trace.get 查看最新样本链路，并检查 release.compare 确认是否为新版本回归。'],
        })
      }

      const report = diagnosticProblems(allVisible, false, problemContext, { limit })
      const items = report.items.map(item => {
        const triage = context.groupScoped ? undefined : deps.triageStore?.get(item.fingerprint)
        return {
          ...redactDiagnosticProblem(item),
          ...(triage ? { triage } : {}),
        }
      })
      return wrap({ window, total: report.total, items }, items.length, report.truncated, {
        confirmedFacts: [`窗口内共聚合 ${report.total} 组问题，返回前 ${items.length} 组。`],
        possibleCauses: items.slice(0, 3).map(item => `${item.componentId}/${item.stage}: ${item.cause}（影响 ${item.impact.affectedBusinessInstances} 实例）`),
        supportingEvidence: items.slice(0, 5).map(item => ({ kind: 'problem', id: item.fingerprint, summary: `${item.stage} · ${item.cause}` })),
        missingEvidence: report.truncated ? [`窗口内共 ${report.total} 组问题，超过单次返回上限 ${limit}，已截断`] : [],
        suggestedSteps: items.length ? ['针对影响业务实例最多的问题调用 problems.impact 与 trace.get。'] : ['当前窗口未发现错误记录，可用 observation.health 复核采集健康。'],
      })
    }

    if (tool === 'features.summary' || tool === 'features.instances') {
      const window = parseWindow(args, currentMs, 1, 24)
      const nodeId = checkNodeArg(args.nodeId)
      const componentId = typeof args.componentId === 'string' && args.componentId.trim() ? args.componentId.trim() : undefined
      const featureId = typeof args.featureId === 'string' && args.featureId.trim() ? args.featureId.trim() : undefined
      const version = tool === 'features.instances' && typeof args.version === 'string' && args.version.trim() ? args.version.trim() : undefined
      const records = await deps.observation.readWindow(
        { since: window.since, until: window.until },
        record => record.kind !== 'snapshot' && visible.has(record.nodeId),
        MAX_SCAN_RECORDS + 1,
      )
      if (records.length > MAX_SCAN_RECORDS) {
        throw new HttpError(422, '相关观测记录超过 10000 条，请缩小时间窗口或改用 release.compare 查询历史投影')
      }
      const analyses = analyzeBusinessInstances(records, deps.catalog).filter(item =>
        (!featureId || item.featureId === featureId)
        && (!nodeId || item.nodeIds.includes(nodeId))
        && matchesFeatureComponent(item, componentId, version))

      if (tool === 'features.summary') {
        const summaries = summarizeFeatures(analyses, deps.catalog.features).filter(row => !featureId || row.featureId === featureId)
        const lowConfirm = summaries.filter(row => row.confirmationRate !== null && row.confirmationRate < 0.95)
        return wrap({ window, items: summaries }, summaries.length, false, {
          confirmedFacts: summaries.filter(row => row.observed > 0).map(row =>
            `${row.featureId}：观测 ${row.observed} 次，完成率 ${row.completionRate === null ? '待确认' : `${(row.completionRate * 100).toFixed(1)}%`}，确认率 ${row.confirmationRate === null ? '—' : `${(row.confirmationRate * 100).toFixed(1)}%`}。`),
          possibleCauses: summaries.flatMap(row => row.failureStages.slice(0, 2).map(s => `${row.featureId} 在 ${s.componentId}/${s.name} 失败 ${s.observed} 次`)),
          supportingEvidence: summaries.filter(row => row.observed > 0).map(row => ({ kind: 'feature', id: row.featureId, summary: `observed=${row.observed}, failed=${row.outcomes.failed}` })),
          missingEvidence: lowConfirm.map(row => `${row.featureId} 结果确认率低于 95%，存在待确认或未匹配实例`),
          suggestedSteps: ['对完成率偏低的功能调用 features.instances 下钻失败业务实例与首个失败 Trace。'],
        })
      }

      const status = typeof args.status === 'string' && args.status.trim() ? args.status.trim() : undefined
      const limit = boundedLimit(args.limit, 20)
      const filtered = analyses.filter(item => !status || item.status === status)
      const slice = filtered.slice(0, limit).map(item => ({
        ...item,
        ...(item.firstFailure ? {
          firstFailure: {
            ...item.firstFailure,
            ...(item.firstFailure.error ? { error: { type: item.firstFailure.error.type, message: redactDiagnosticLogSummary(item.firstFailure.error.message) } } : {}),
          },
        } : {}),
      }))
      return wrap({ window, total: filtered.length, items: slice }, slice.length, filtered.length > slice.length, {
        confirmedFacts: [`筛选命中 ${filtered.length} 个业务实例，返回前 ${slice.length} 个。`],
        possibleCauses: slice.filter(item => item.firstFailure).slice(0, 3).map(item =>
          `实例 ${item.businessId} 首次失败于 ${item.firstFailure!.componentId}/${item.firstFailure!.name}`),
        supportingEvidence: slice.slice(0, 5).map(item => ({ kind: 'feature', id: item.businessId, summary: `${item.featureId ?? 'unmatched'} status=${item.status}` })),
        missingEvidence: filtered.length > slice.length ? ['实例数超过返回上限，已截断'] : [],
        suggestedSteps: slice.some(item => item.firstFailure?.traceId)
          ? ['选取代表性失败实例的 traceId 调用 trace.get 还原完整调用链。']
          : ['无失败实例。'],
      })
    }

    if (tool === 'agent.execution.get') {
      const nodeId = checkNodeArg(args.nodeId)
      const executionId = typeof args.executionId === 'string' && args.executionId.trim() ? args.executionId.trim() : undefined
      const componentId = typeof args.componentId === 'string' && args.componentId.trim() ? args.componentId.trim() : undefined
      const state = typeof args.state === 'string' && args.state.trim() ? args.state.trim() as AgentExecutionLifecycleQuery['state'] : undefined
      const limit = boundedLimit(args.limit, 20)
      const hasWindow = args.since !== undefined || args.until !== undefined
      const window = hasWindow ? parseWindow(args, currentMs, 1, 24) : undefined
      const report = await deps.readAgentLifecycle({
        ...(nodeId ? { nodeId } : {}),
        ...(executionId ? { executionId } : {}),
        ...(componentId ? { componentId } : {}),
        ...(state ? { state } : {}),
        ...(window ? { since: window.since, until: window.until } : {}),
        limit,
        visibleNodeIds: context.visibleNodeIds,
        groupScoped: context.groupScoped,
        crossNode: true,
      })
      const missingEvidence = [
        ...(report.evidenceTruncated ? ['窗口内 Agent 生命周期观测记录超过单次扫描上限，仅保留最新证据，结果可能不完整'] : []),
        ...(report.truncated && !report.evidenceTruncated ? [`共匹配 ${report.total} 次执行，超过单次返回上限 ${limit}，已截断`] : []),
        ...report.executions.flatMap(item => item.evidence.missingEvidence.map(gap => `${item.executionId}: ${gap}`)),
      ].slice(0, 5)
      return wrap(report, report.executions.length, report.truncated, {
        confirmedFacts: [
          `共匹配 ${report.total} 次 Agent 执行：失败 ${report.metrics.failures} 次，恢复 ${report.metrics.recoveries} 次，疑似停滞 ${report.metrics.suspectedStalled} 次，等待用户 ${report.metrics.waitingUser} 次。`,
        ],
        possibleCauses: report.executions
          .filter(item => item.state === 'failed' || item.state === 'suspected_stalled')
          .slice(0, 3)
          .map(item => `执行 ${item.executionId} 状态 ${item.state}，停留在阶段 ${item.currentPhase ?? '未知'}`),
        supportingEvidence: report.executions.slice(0, 5).map(item => ({
          kind: 'execution', id: item.executionId, summary: `state=${item.state}, nodes=${item.nodeIds.join(',')}, phases=${item.phases.length}`,
        })),
        missingEvidence,
        suggestedSteps: ['对失败或疑似停滞的执行查看其阶段时间线及首个失败阶段的关联 Trace。'],
      })
    }

    if (tool === 'release.compare') {
      if (context.groupScoped) throw new HttpError(403, 'automation token is restricted to authorized groups')
      if (!deps.history) throw new HttpError(503, 'feature history unavailable')
      const rawResolution = args.resolution ?? args.granularity
      if (rawResolution !== undefined && !(featureHistoryResolutions as readonly string[]).includes(String(rawResolution))) {
        throw new HttpError(400, '无效的聚合粒度（仅支持 5m / 1h / 1d）')
      }
      const resolution: FeatureHistoryResolution = (rawResolution as FeatureHistoryResolution | undefined) ?? '1h'
      const maxHours = Math.round(featureHistoryRetentionMs[resolution] / 3_600_000)
      const window = parseWindow(args, currentMs, 24, maxHours)
      if (!historyWindowFits(resolution, window.sinceMs, window.untilMs, currentMs)) {
        throw new HttpError(400, '历史统计窗口超出保留范围或桶数量超过上限')
      }
      const componentId = typeof args.componentId === 'string' && args.componentId.trim() ? args.componentId.trim() : undefined
      const featureId = typeof args.featureId === 'string' && args.featureId.trim() ? args.featureId.trim() : undefined
      const baselineVersion = typeof args.baselineVersion === 'string' && args.baselineVersion.trim() ? args.baselineVersion.trim() : undefined
      const candidateVersion = typeof args.candidateVersion === 'string' && args.candidateVersion.trim() ? args.candidateVersion.trim() : undefined
      if (!baselineVersion || !candidateVersion || baselineVersion === candidateVersion) {
        throw new HttpError(400, '版本对比需要提供不同的 baselineVersion 和 candidateVersion')
      }
      const comparison = await deps.history.versionComparison({
        resolution,
        sinceMs: window.sinceMs,
        untilMs: window.untilMs,
        nowMs: currentMs,
        baselineVersion,
        candidateVersion,
        ...(componentId ? { componentId } : {}),
        ...(featureId ? { featureId } : {}),
      })
      const regressed = comparison.rows.filter(r => r.comparable && r.completionRateDelta !== null && r.completionRateDelta < 0)
      const missingEvidence = [
        ...comparison.completeness.gaps.map(g => `历史投影缺口（${g.resolution}/${g.reason}）：${g.start} ~ ${g.end}`),
        ...comparison.rows.filter(r => !r.comparable).map(r => `${r.featureId}@${r.componentId}：${r.warnings.join(', ')}`),
      ].slice(0, 6)
      return wrap(comparison, comparison.rows.length, false, {
        confirmedFacts: [
          `对比版本 ${baselineVersion} → ${candidateVersion}，覆盖 ${comparison.rows.length} 项功能对比行。`,
          ...comparison.rows.filter(r => r.comparable && r.completionRateDelta !== null).map(r =>
            `${r.featureId}（${r.componentId}）完成率变化 ${(r.completionRateDelta! * 100 >= 0 ? '+' : '')}${(r.completionRateDelta! * 100).toFixed(1)} 个百分点。`),
        ],
        possibleCauses: regressed.slice(0, 3).map(r =>
          `${r.componentId}/${r.featureId} 在 ${candidateVersion} 完成率下降 ${Math.abs(r.completionRateDelta! * 100).toFixed(1)} 个百分点`),
        supportingEvidence: [{
          kind: 'release',
          id: `${baselineVersion}->${candidateVersion}`,
          summary: `rows=${comparison.rows.length}, regressed=${regressed.length}, gaps=${comparison.completeness.gaps.length}`,
        }],
        missingEvidence,
        suggestedSteps: regressed.length
          ? ['对完成率下降的功能调用 problems.list 与 features.instances 定位新版本首个失败步骤。']
          : ['样本满足条件时可结合 features.summary 复核各阶段耗时。'],
      })
    }

    throw new HttpError(404, `未知诊断工具：${tool}`)
  }

  return { descriptors: diagnosticToolDescriptors, invoke }
}

export type DiagnosticToolkit = ReturnType<typeof createDiagnosticToolkit>
