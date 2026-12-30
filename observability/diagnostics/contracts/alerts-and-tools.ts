// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type AlertSeverity = 'warning' | 'critical'
export type AlertStatus = 'firing' | 'resolved'

export const alertRuleTypes = [
  'entry_slo_breach',
  'entry_evidence_gap',
  'feature_completion_drop',
  'release_regression',
  'concentrated_fault',
  'agent_stalled',
  'telemetry_loss',
  'incomplete_evidence',
  'resource_anomaly',
] as const
export type AlertRuleType = typeof alertRuleTypes[number]

export interface AlertRuleConfig {
  featureCompletionThreshold: number
  minSamples: number
  releaseRegressionDrop: number
  concentratedFaultNodes: number
  concentratedFaultWindowMinutes: number
  confirmationThreshold: number
  resourceRssBytesThreshold: number
  cooldownMs: number
  consecutiveWindows: number
  evaluateIntervalMs: number
}

export const defaultAlertRuleConfig: AlertRuleConfig = {
  featureCompletionThreshold: 0.95,
  minSamples: 50,
  releaseRegressionDrop: 0.05,
  concentratedFaultNodes: 5,
  concentratedFaultWindowMinutes: 10,
  confirmationThreshold: 0.95,
  resourceRssBytesThreshold: 2 * 1024 * 1024 * 1024,
  cooldownMs: 15 * 60_000,
  consecutiveWindows: 3,
  evaluateIntervalMs: 60_000,
}

export interface ObservabilityAlertEvidence {
  windowStartMs?: number
  windowEndMs?: number
  affectedIntents?: number
  affectedNodeIds?: string[]
  sampleVersion?: string
  featureId?: string
  fingerprint?: string
  traceId?: string
  nodeIds?: string[]
  executionId?: string
  componentId?: string
  baselineVersion?: string
  version?: string
}

export type AlertDeliveryStatus = 'disabled' | 'pending' | 'delivered' | 'failed' | 'unknown'

export interface ObservabilityAlert {
  delivery?: AlertDeliveryStatus
  id: string
  dedupKey: string
  rule: AlertRuleType
  severity: AlertSeverity
  status: AlertStatus
  title: string
  detail: string
  firstTriggeredAt: string
  cycle?: { id: string; startedAt: string }
  lastTriggeredAt: string
  resolvedAt?: string
  occurrences: number
  cooldownUntil: string
  evidence: ObservabilityAlertEvidence
}

export interface EvidenceCompleteness {
  complete: boolean
  reasons: string[]
}

export interface DomainEvidenceCompleteness {
  history: EvidenceCompleteness
  release: EvidenceCompleteness
  problems: EvidenceCompleteness
  executions: EvidenceCompleteness
}

export interface EntryWindowSummary {
  startMs: number
  endMs: number
  settledAt: number
  valid: number
  cancelled: number
  associated: number
  missingInstances: number
  extraInstances: number
  duplicateInstances: number
  onTime: number
  onTimeRate: number | null
  p95Ms: number | null
  firstAttemptOpened: number
  firstAttemptRate: number | null
  correlationRate: number | null
  deadlineKnownRate: number | null
  finalConfirmationRate: number | null
  results: Record<'opened' | 'failed' | 'unknown' | 'waiting' | 'pending' | 'setup', number>
  gaps: string[]
  verdict: 'unverified' | 'breached' | 'met'
  nodeIds: string[]
  affectedNodeIds: string[]
  sample?: { traceId: string; version: string }
  slow: number
}

export interface ObservabilityAlertEnvelope {
  view?: 'preview' | 'confirmed'
  entryReplayGap?: { startMs: number; endMs: number }
  entryWindows?: EntryWindowSummary[]
  observedAt: string
  lastEvaluatedAt?: string
  activeCount: number
  resolvedCount: number
  completeness: DomainEvidenceCompleteness
  config: AlertRuleConfig
  alerts: ObservabilityAlert[]
}

export interface AlertDeliveryHealth {
  enabled: boolean
  delivered: number
  failed: number
  dropped: number
  lastError: string | null
  lastAttemptAt: string | null
  lastDeliveredAt: string | null
}

export const diagnosticToolNames = [
  'diagnosis.lookup',
  'problems.list',
  'problems.impact',
  'features.summary',
  'features.instances',
  'trace.get',
  'agent.execution.get',
  'release.compare',
  'observation.health',
] as const
export type DiagnosticToolName = typeof diagnosticToolNames[number]

export interface DiagnosticToolDescriptor {
  name: DiagnosticToolName
  purpose: string
  readOnly: true
  parameters: string[]
}

export interface DiagnosticSupportingEvidence {
  kind: 'trace' | 'problem' | 'feature' | 'execution' | 'release' | 'health'
  id: string
  summary: string
}

export interface StructuredDiagnosisResult {
  confirmedFacts: string[]
  possibleCauses: string[]
  supportingEvidence: DiagnosticSupportingEvidence[]
  missingEvidence: string[]
  suggestedSteps: string[]
}

export interface DiagnosticToolCallResult<T = unknown> {
  tool: DiagnosticToolName
  readOnly: true
  redacted: true
  observedAt: string
  budget: {
    maxRecords: number
    returnedRecords: number
    truncated: boolean
    callsRemainingInWindow: number
  }
  data: T
  diagnosis: StructuredDiagnosisResult
}
