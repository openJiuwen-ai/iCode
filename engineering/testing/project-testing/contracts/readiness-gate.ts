// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type {
  DfxCaseRiskEntry,
  DfxImpactAssessment,
  ReleaseCaseFreshness,
  ReleaseReadinessSnapshotInput,
  ReleaseRerunCommands,
} from './contract.js'

export type ReadinessSoftGateDecision = 'all_fresh_pass' | 'has_failures_only' | 'missing_results'

export interface ReadinessSoftGateSummary {
  decision: ReadinessSoftGateDecision
  total: number
  freshPass: ReleaseCaseFreshness[]
  failedWithResult: ReleaseCaseFreshness[]
  missingResult: ReleaseCaseFreshness[]
  hasCurrentResultsForAll: boolean
  missingRerunCommands: ReleaseRerunCommands
}

export interface ProdSoftGateAuditRecord {
  schemaVersion: 1
  decision: ReadinessSoftGateDecision
  targetVersion: string
  fromCommit: string
  toCommit: string
  fromLabel?: string
  actor: string
  evaluatedAt: string
  acknowledgedMissing: boolean
  ackMissingReason?: string
  totalRequired: number
  freshPassCount: number
  failedWithResultCaseIds: string[]
  missingResultCaseIds: string[]
  dfxImpact?: DfxImpactAssessment
}

export interface ProdSoftGateEvaluation {
  allowed: boolean
  requiresAck: boolean
  acknowledged: boolean
  ackMissingReason?: string
  summary: ReadinessSoftGateSummary
  auditRecord: ProdSoftGateAuditRecord
  dfxImpact?: DfxImpactAssessment
  markdown: string
}

export function isPlatformAcceptanceCase(caseId: string, runner?: ReleaseCaseFreshness['runner']): boolean {
  return runner === 'platform' || caseId.startsWith('platform-')
}

export function filterRerunCommandsByCases(
  commands: ReleaseRerunCommands,
  cases: readonly ReleaseCaseFreshness[],
): ReleaseRerunCommands {
  const winIds = cases.filter(c => c.runner === 'windows').map(c => c.caseId).sort()
  const linuxIds = cases.filter(c => c.runner === 'linux').map(c => c.caseId).sort()
  const standaloneSet = new Set(cases.filter(c => c.runner === 'standalone' || c.runner === 'platform').map(c => c.caseId))
  return {
    ...(winIds.length
      ? { windows: `node --import tsx business/tests/e2e/runner/orchestrator.ts --usecases ${winIds.join(',')}` }
      : {}),
    ...(linuxIds.length
      ? { linux: `node --import tsx business/tests/e2e/runner/codex-runner.ts --usecases ${linuxIds.join(',')}` }
      : {}),
    standalone: commands.standalone.filter(item => standaloneSet.has(item.id)),
  }
}

export function summarizeReadinessSoftGate(snapshot: ReleaseReadinessSnapshotInput): ReadinessSoftGateSummary {
  const freshPass: ReleaseCaseFreshness[] = []
  const failedWithResult: ReleaseCaseFreshness[] = []
  const missingResult: ReleaseCaseFreshness[] = []
  for (const item of snapshot.caseFreshness) {
    if (item.status === 'fresh_pass') freshPass.push(item)
    else if (item.status === 'blocked') failedWithResult.push(item)
    else missingResult.push(item)
  }
  const decision: ReadinessSoftGateDecision = missingResult.length > 0
    ? 'missing_results'
    : failedWithResult.length > 0
      ? 'has_failures_only'
      : 'all_fresh_pass'

  return {
    decision,
    total: snapshot.caseFreshness.length,
    freshPass,
    failedWithResult,
    missingResult,
    hasCurrentResultsForAll: missingResult.length === 0,
    missingRerunCommands: filterRerunCommandsByCases(snapshot.rerunCommands, missingResult),
  }
}

function formatLatestResultTag(item: ReleaseCaseFreshness): string {
  if (item.latestStatus === 'error') return 'INFRA/异常'
  if (item.latestStatus === 'failed') return 'FAIL/失败'
  if (item.latestStatus === 'skipped') return 'SKIP/跳过'
  return 'FAIL/失败'
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll('|', '\\|').replaceAll('\n', ' ').trim()
}

function formatDfxRiskStatus(entry: DfxCaseRiskEntry): string {
  if (entry.status === 'passed') return '达标'
  if (entry.status === 'warn') {
    return entry.warnMetrics?.length ? `待定基线（${entry.warnMetrics.join('、')}）` : '待定基线'
  }
  if (entry.status === 'failed') {
    const expiredTag = entry.expired ? '·已过期' : ''
    const metricsPart = entry.failedMetrics?.length ? `（${entry.failedMetrics.join('、')}）` : ''
    return `超标${expiredTag}${metricsPart}`
  }
  if (entry.status === 'stale') {
    const raw = entry.rawStatus === 'passed' ? '原达标' : entry.rawStatus === 'warn' ? '原待定基线' : '原已测'
    return `过期（${raw}）`
  }
  return '未验证'
}

function formatDfxMeasuredInfo(entry: DfxCaseRiskEntry): string {
  if (entry.status === 'unverified') return '无实测记录'
  const parts: string[] = []
  if (entry.measuredCommit) parts.push(`\`${entry.measuredCommit.slice(0, 8)}\``)
  else parts.push('未记录 SHA')
  if (entry.measuredAt) parts.push(entry.measuredAt)
  if (entry.reportUrl) parts.push(`[报告](${entry.reportUrl})`)
  return parts.join(' · ')
}

export function formatDfxImpactMarkdown(assessment: DfxImpactAssessment): string[] {
  const passedCount = assessment.cases.filter(c => c.status === 'passed').length
  const warnCount = assessment.cases.filter(c => c.status === 'warn').length
  const failedCount = assessment.cases.filter(c => c.status === 'failed').length
  const staleCount = assessment.cases.filter(c => c.status === 'stale').length
  const unverifiedCount = assessment.cases.filter(c => c.status === 'unverified').length
  const driftCount = assessment.cases.filter(c => !c.zeroDrift && c.status !== 'unverified').length

  const lines: string[] = [
    '### DFX 增量风险评估（不阻断，交发版人决策）',
    '',
    `- **目标提交**：\`${assessment.toCommit.slice(0, 12)}\` · 有效期 ${assessment.maxAgeMinutes} 分钟`,
    `- **DFX 状态总览**：共 ${assessment.cases.length} 项 · 达标 ${passedCount} · 待定基线 ${warnCount} · 超标 ${failedCount} · 过期 ${staleCount} · 未验证 ${unverifiedCount} · 存在增量漂移 ${driftCount}`,
  ]
  if (assessment.notice) {
    lines.push(`- **DFX 数据说明**：${assessment.notice}`)
  }
  lines.push(
    '',
    '| DFX 专项 | 分组 | 最新实测状态 | 实测 SHA / 时间 | 相对待发版本增量漂移 | 一键人工单专项回归命令 |',
    '| --- | --- | --- | --- | --- | --- |',
  )
  for (const entry of assessment.cases) {
    const nameCell = escapeMarkdownCell(`\`${entry.caseId}\` ${entry.title}`)
    const groupCell = escapeMarkdownCell(entry.group)
    const statusCell = escapeMarkdownCell(formatDfxRiskStatus(entry))
    const measuredCell = escapeMarkdownCell(formatDfxMeasuredInfo(entry))
    const driftCell = escapeMarkdownCell(entry.driftSummary)
    const cmdCell = `\`${escapeMarkdownCell(entry.rerunCommand)}\``
    lines.push(`| ${nameCell} | ${groupCell} | ${statusCell} | ${measuredCell} | ${driftCell} | ${cmdCell} |`)
  }
  return lines
}

export function evaluateProdSoftGate(
  snapshot: ReleaseReadinessSnapshotInput,
  options: {
    ackMissingReason?: string
    actor?: string
    evaluatedAt?: string
    uiUrl?: string
    offlineNotice?: string
    dfxImpact?: DfxImpactAssessment
  } = {},
): ProdSoftGateEvaluation {
  const summary = summarizeReadinessSoftGate(snapshot)
  const trimmedReason = options.ackMissingReason?.trim() || undefined
  const actor = options.actor?.trim() || 'unknown'
  const evaluatedAt = options.evaluatedAt ?? new Date().toISOString()

  const requiresAck = summary.decision === 'missing_results'
  const acknowledged = requiresAck && Boolean(trimmedReason)
  const allowed = !requiresAck || acknowledged

  const auditRecord: ProdSoftGateAuditRecord = {
    schemaVersion: 1,
    decision: summary.decision,
    targetVersion: snapshot.targetVersion,
    fromCommit: snapshot.fromCommit,
    toCommit: snapshot.toCommit,
    ...(snapshot.fromLabel ? { fromLabel: snapshot.fromLabel } : {}),
    actor,
    evaluatedAt,
    acknowledgedMissing: acknowledged,
    ...(acknowledged ? { ackMissingReason: trimmedReason } : {}),
    totalRequired: summary.total,
    freshPassCount: summary.freshPass.length,
    failedWithResultCaseIds: summary.failedWithResult.map(c => c.caseId),
    missingResultCaseIds: summary.missingResult.map(c => c.caseId),
    ...(options.dfxImpact ? { dfxImpact: options.dfxImpact } : {}),
  }

  const rangeFrom = snapshot.fromLabel ?? snapshot.fromCommit.slice(0, 12)
  const lines: string[] = [
    `## Deploy PROD 软门禁核验 · ${snapshot.targetVersion}`,
    '',
    `- **版本区间**：\`${rangeFrom}\` (\`${snapshot.fromCommit.slice(0, 12)}\`) → \`${snapshot.targetVersion}\` (\`${snapshot.toCommit.slice(0, 12)}\`)`,
    `- **必跑统计**：必跑 ${summary.total} · 新鲜通过 ${summary.freshPass.length} · 已有结果但失败/异常 ${summary.failedWithResult.length} · 缺少当前有效结果 ${summary.missingResult.length}`,
  ]

  if (options.uiUrl) {
    lines.push(`- **Teams 质量交付页**：${options.uiUrl}`)
  }
  if (options.offlineNotice) {
    lines.push(`- **质量数据源说明**：${options.offlineNotice}`)
  }

  if (summary.decision === 'all_fresh_pass') {
    lines.push('', '> [!NOTE] 全部必跑真环境验收项均已新鲜通过（`fresh_pass`），软门禁通过。')
  } else if (summary.decision === 'has_failures_only') {
    lines.push(
      '',
      `> [!WARNING] 全部必跑项均已有当前有效执行结果，但存在 ${summary.failedWithResult.length} 项失败/异常（\`blocked\`）。软门禁**不因失败硬阻断发布**，请发版负责人审阅下方原报告后决定是否继续或中止。`,
    )
  } else if (acknowledged) {
    lines.push(
      '',
      `> [!WARNING] 存在 ${summary.missingResult.length} 项必跑验证缺少当前有效结果（\`uncovered\`/\`stale\`），已由 \`${actor}\` 显式确认放行并留痕。`,
    )
  } else {
    lines.push(
      '',
      `> [!CAUTION] 存在 ${summary.missingResult.length} 项必跑验证缺少当前有效结果（\`uncovered\`/\`stale\`）。请先按下方最小补跑命令跑出结果，或在紧急发版时重新触发 \`Deploy PROD\` 并填写 \`missing_verification_ack_reason\` 留痕确认。`,
    )
  }

  if (snapshot.platformEscalationAdvised) {
    const platformList = snapshot.platformChangedComponents.length
      ? snapshot.platformChangedComponents.map(c => `\`${c}\``).join('、')
      : '未归属共享源码'
    lines.push('', `> [!IMPORTANT] 平台底座变更提示：涉及 ${platformList}，已纳入全部 \`skeleton\` 骨架与平台真环境验收项，请发版负责人评估是否追加全量回归。`)
  }

  if (snapshot.integrationOnlyComponents.length) {
    lines.push(
      '',
      `- **无实机 E2E（仅源码集成覆盖）**：${snapshot.integrationOnlyComponents.map(c => `\`${c.componentId}\`（${c.area}）`).join('、')}`,
    )
  }

  if (summary.failedWithResult.length) {
    lines.push('', '### 已有结果但失败/异常（不硬阻断，请人工评估）')
    for (const item of summary.failedWithResult) {
      const reportPart = item.lastReport ? ` · [查看原报告](${item.lastReport.url})` : ''
      lines.push(`- [${formatLatestResultTag(item)}] \`${item.caseId}\` ${item.title}（${item.area} / ${item.runner}）${reportPart}`)
    }
  }

  if (summary.missingResult.length) {
    lines.push('', '### 缺少当前有效结果（需补跑出结果或显式确认）')
    for (const item of summary.missingResult) {
      const stateText = item.status === 'stale' ? '已失效（stale）' : '未执行（uncovered）'
      const stalePart = item.staleComponents?.length ? ` · 失效组件: ${item.staleComponents.map(c => `\`${c}\``).join(', ')}` : ''
      const reportPart = item.lastReport ? ` · [上次报告](${item.lastReport.url})` : ''
      lines.push(`- [${stateText}] \`${item.caseId}\` ${item.title}（${item.area} / ${item.runner}）${stalePart}${reportPart}`)
    }
  }

  if (summary.freshPass.length) {
    lines.push('', '### 已新鲜通过（fresh_pass）')
    for (const item of summary.freshPass) {
      const passRef = item.lastPassCommit ? ` · PASS @ \`${item.lastPassCommit.slice(0, 8)}\`` : ''
      const reportPart = item.lastReport ? ` · [原报告](${item.lastReport.url})` : ''
      lines.push(`- \`${item.caseId}\` ${item.title}（${item.area}）${passRef}${reportPart}`)
    }
  }

  const cmds = summary.missingResult.length ? summary.missingRerunCommands : snapshot.rerunCommands
  if (cmds.windows || cmds.linux || cmds.standalone.length) {
    lines.push('', summary.missingResult.length ? '### 缺结果项最小补跑命令' : '### 失败项可选复跑命令')
    if (cmds.windows) {
      lines.push('- **Windows 桌面池**：', '```bash', cmds.windows, '```')
    }
    if (cmds.linux) {
      lines.push('- **Linux Codex 节点池**：', '```bash', cmds.linux, '```')
    }
    for (const st of cmds.standalone) {
      const kind = isPlatformAcceptanceCase(st.id) ? '平台真环境验收' : '独立专项'
      lines.push(`- **${st.title}（${kind}）**：\`${st.command}\``)
    }
  }

  if (acknowledged) {
    lines.push(
      '',
      '### 人工缺结果放行审计留痕',
      `- **确认人**：\`${actor}\``,
      `- **确认时间**：\`${evaluatedAt}\``,
      `- **确认说明**：${trimmedReason}`,
      `- **缺结果放行用例**：${summary.missingResult.map(c => `\`${c.caseId}\``).join('、')}`,
    )
  }

  if (options.dfxImpact) {
    lines.push('', ...formatDfxImpactMarkdown(options.dfxImpact))
  }

  return {
    allowed,
    requiresAck,
    acknowledged,
    ...(trimmedReason ? { ackMissingReason: trimmedReason } : {}),
    summary,
    auditRecord,
    ...(options.dfxImpact ? { dfxImpact: options.dfxImpact } : {}),
    markdown: lines.join('\n') + '\n',
  }
}
