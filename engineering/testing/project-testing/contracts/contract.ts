// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export const testingSchemaVersion = 2 as const
export type QualityOutcome = 'passed' | 'failed' | 'error' | 'cancelled'
export interface QualityLink { title: string; url: string }
export type QualityReference = { title: string } & ({ url: string; path?: string } | { path: string; url?: string })
export interface QualityDimension { key: string; title: string }
export interface QualityMethodColumn { key: string; title: string; methods: string[] }
export interface QualityStageDefinition { key: string; title: string }
export interface QualityConcern {
  key: string; dimensionKey: string; parentKey?: string; title: string
  expectation?: string; references: QualityLink[]; owners: string[]
}
export interface CoverageLink {
  concernKey: string; capability: { sourceId: string; key: string }
  scope: string; limits: string[]; basis: 'declared' | 'observed' | 'pending'
}
export interface QualityMapInput {
  schemaVersion: 2; sourceId: string; revision: string
  dimensions: QualityDimension[]; concerns: QualityConcern[]; links: CoverageLink[]
  methodColumns?: QualityMethodColumn[]; stages?: QualityStageDefinition[]
}
export interface Imported { projectId: string; importedAt: string; importedBy: string }
export interface QualityMap extends QualityMapInput, Imported { mapId: string }
export interface QualityScenario {
  title: string; Given: string; When: string; Then: string
}
export type QualityPresentationValue =
  | string
  | number
  | boolean
  | null
  | QualityPresentationValue[]
  | { [key: string]: QualityPresentationValue }
export type QualityPresentation = Record<string, QualityPresentationValue>
export interface QualityUseCaseGuideDemo {
  sceneId: string
  route: string
}
export interface QualityUseCaseStep {
  id: string
  action: string
  expect: string
  capture?: boolean
}
export interface QualityUseCaseStage {
  id: string
  title: string
  goal: string
  page?: string
  mode?: 'agent' | 'ui' | 'automated'
  skill?: string
  prompt?: string
  cli?: string[]
  teardown?: boolean
  steps: QualityUseCaseStep[]
}
export interface QualityCaseDefinition {
  title: string
  summary: string
  actors: string[]
  stages: QualityUseCaseStage[]
}
export interface DfxMeasurementItem { label: string; value: string }
export interface DfxBudgetDeclaration {
  key: string
  label: string
  description?: string
  budget: string
  unit?: string
  baseline?: string
  tags?: string[]
  relatedUseCases?: string[]
}
export interface QualityUseCaseFlowRef {
  flowKey: string
  stepKey: string
}
export interface QualityUseCase {
  id: string
  group: string
  title: string
  actors: string[]
  steps: QualityScenario[] | string[]
  source: QualityReference
  domainKey?: string
  relatedDomainKeys?: string[]
  flowRefs?: QualityUseCaseFlowRef[]
  presentation?: QualityPresentation
}
export interface QualityCapability {
  key: string; title: string; method: string; owners: string[]; scope: string
  conditions: string[]; limits: string[]; assets: string[]
  entry: { command?: string; url?: string }; maintenance: QualityLink[]
  stages?: string[]
  useCases?: QualityUseCase[]; architectureRules?: QualityReference[]
  presentation?: QualityPresentation
}
export interface CatalogSourceRevision {
  repository: string
  revision: string
  role?: string
}
export interface CatalogProvenance {
  sources: CatalogSourceRevision[]
  blueprintRevision?: string
  inputDigest?: string
}
export interface CatalogInput {
  schemaVersion: 2; sourceId: string; repository: string; revision: string; capabilities: QualityCapability[]
  provenance?: CatalogProvenance
}
export interface CatalogSnapshot extends CatalogInput, Imported { catalogId: string }
export interface TestSourceDefinition {
  name: string; provider: string; namespace: string; externalProject: string; reportingSubjects: string[]
}
export interface ProjectTestSource extends TestSourceDefinition {
  sourceId: string; projectId: string; revision: number; currentCatalogId?: string; updatedAt: string; updatedBy: string
}
export interface QualityTarget {
  kind: 'source' | 'artifact' | 'deployment'; identity: string; label: string
  repository?: string; revision?: string; artifactDigest?: string
}
export type RunCaseStatus = 'passed' | 'failed' | 'error' | 'skipped'
export interface RunEvidenceTargetBox {
  x: number
  y: number
  w: number
  h: number
  kind?: 'click' | 'focus'
}
export interface RunEvidenceFrameRef {
  label: string
  objectKey: string
  sha256: string
  sizeBytes: number
  contentType: 'image/webp' | 'image/png' | 'image/jpeg'
  targetBox?: RunEvidenceTargetBox
}
export interface RunEvidenceCheck {
  label: string
  passed: boolean
  detail?: string
}
export interface RunEvidenceMetric {
  label: string
  value: string
  status?: 'ok' | 'warn' | 'fail'
}
export interface RunCaseStepOutcome {
  stageId: string
  stepId: string
  status: RunCaseStatus
  durationMs?: number
  command?: string
  actual?: string
  error?: string
  checks?: RunEvidenceCheck[]
  metrics?: RunEvidenceMetric[]
  frames?: RunEvidenceFrameRef[]
}
export interface RunDfxMetricOutcome {
  key?: string
  label: string
  budget?: string
  actual: string
  delta?: string
  status: 'passed' | 'warn' | 'failed'
}
export interface RunDfxViolation {
  label: string
  detail?: string
}
export interface RunEvidenceArtifactRef {
  label: string
  objectKey: string
  sha256: string
  sizeBytes: number
  contentType: string
}
export interface RunCaseOutcome {
  caseId: string
  status: RunCaseStatus
  title?: string
  durationMs?: number
  reportAnchor?: string
  stepOutcomes?: RunCaseStepOutcome[]
  dfxMetrics?: RunDfxMetricOutcome[]
  violations?: RunDfxViolation[]
  artifacts?: RunEvidenceArtifactRef[]
}
export type RunCaseBriefOutcome = Pick<RunCaseOutcome, 'caseId' | 'status' | 'title' | 'durationMs' | 'reportAnchor'>
export interface QualityTelemetryMetric {
  key: string
  label: string
  unit: string
  value: number | null
  description?: string
  caseId?: string
  points?: (number | null)[]
}
export interface QualityTelemetry {
  maxAgeMinutes?: number
  provider: string
  stage: 'test' | 'production'
  bucketMs: number
  coverage: string
  metrics: QualityTelemetryMetric[]
}
export interface RunInput {
  telemetry?: QualityTelemetry
  schemaVersion: 2; sourceId: string; catalogId?: string; mapId?: string
  external: { runId: string; jobId: string; attempt: number }
  target: QualityTarget; testRevision?: string; profile: string
  environment: { name: string; envId?: string; revision?: number; dimensions: Record<string, string> }
  scope: { capabilityKeys: string[]; selectors: string[]; limits: string[] }
  outcome: QualityOutcome; summary: string; report: QualityLink
  counts?: { unit: 'check' | 'case' | 'batch'; total: number; passed: number; failed: number; error: number; skipped: number; missing: number; executed?: number; inherited?: number }
  caseOutcomes?: RunCaseOutcome[]
  startedAt?: string; finishedAt?: string
}
export interface TestRun extends RunInput, Imported { runId: string }
export interface DfxSample extends Pick<TestRun, 'runId' | 'sourceId' | 'startedAt' | 'finishedAt' | 'importedAt'> {
  environment: string
  caseId: string
  metric: RunDfxMetricOutcome
}
export type DfxCaseRiskStatus = 'passed' | 'failed' | 'warn' | 'stale' | 'unverified'
export interface DfxCaseRiskEntry {
  caseId: string
  dimension: string
  group: string
  title: string
  status: DfxCaseRiskStatus
  rawStatus?: 'passed' | 'failed' | 'warn'
  expired: boolean
  measuredAt?: string
  measuredCommit?: string
  environment?: string
  reportUrl?: string
  failedMetrics?: string[]
  warnMetrics?: string[]
  commitsSinceMeasured?: number | null
  affectedComponents: string[]
  affectedFiles: string[]
  zeroDrift: boolean
  driftSummary: string
  rerunCommand: string
}
export interface DfxImpactAssessment {
  schemaVersion: 1
  toCommit: string
  evaluatedAt: string
  maxAgeMinutes: number
  sourceAvailable: boolean
  notice?: string
  cases: DfxCaseRiskEntry[]
}
export interface RunBrief extends Pick<TestRun, 'runId' | 'sourceId' | 'external' | 'target' | 'profile' | 'outcome' | 'startedAt' | 'finishedAt' | 'importedAt'> {
  environment: { name: string }
  capabilityKeys: string[]
  report?: QualityLink
  caseOutcomes?: RunCaseBriefOutcome[]
}
export type ComponentTier = 'domain' | 'foundation' | 'platform'
export interface ChangedComponentInfo {
  componentId: string
  tier: ComponentTier
  coverage?: 'e2e' | 'integration-only'
  area?: string
}
export interface IntegrationOnlyNotice {
  componentId: string
  area: string
}
export interface PrImpactSummaryInput {
  schemaVersion: 2
  sourceId: string
  prNumber: number
  mergeCommit?: string
  headCommit: string
  baseCommit: string
  title: string
  prUrl?: string
  businessSummary?: string
  summaryExemptReason?: string
  changedComponents: ChangedComponentInfo[]
  affectedAreas: string[]
  requiredCaseIds: string[]
  standaloneE2eIds: string[]
  integrationOnlyComponents: IntegrationOnlyNotice[]
  escalation: 'none' | 'skeleton' | 'platform-review'
  recordedAt?: string
}
export interface PrImpactSummary extends PrImpactSummaryInput, Imported { impactId: string }
export type CaseFreshnessStatus = 'fresh_pass' | 'stale' | 'uncovered' | 'blocked'
export interface ReleaseScopePrEntry {
  prNumber: number
  title: string
  prUrl?: string
  mergeCommit?: string
  businessSummary?: string
  summaryExemptReason?: string
  components: string[]
}
export interface ReleaseScopeAreaGroup {
  area: string
  prs: ReleaseScopePrEntry[]
  components: string[]
  integrationOnlyComponents: string[]
}
export interface ReleaseCaseFreshness {
  caseId: string
  title: string
  area: string
  runner: 'windows' | 'linux' | 'standalone' | 'platform'
  skeleton: boolean
  status: CaseFreshnessStatus
  triggerReasons: string[]
  lastPassCommit?: string
  lastPassVersion?: string
  lastPassAt?: string
  lastReport?: QualityLink
  latestStatus?: RunCaseStatus
  staleComponents?: string[]
}
export interface ReleaseRerunCommands {
  windows?: string
  linux?: string
  standalone: Array<{ id: string; title: string; command: string }>
}
export interface ReleaseReadinessSnapshotInput {
  schemaVersion: 2
  sourceId: string
  fromCommit: string
  toCommit: string
  fromLabel?: string
  targetVersion: string
  status: 'ready' | 'needs_verification'
  platformEscalationAdvised: boolean
  platformChangedComponents: string[]
  foundationChangedComponents: string[]
  releaseScopeByArea: ReleaseScopeAreaGroup[]
  caseFreshness: ReleaseCaseFreshness[]
  rerunCommands: ReleaseRerunCommands
  integrationOnlyComponents: IntegrationOnlyNotice[]
  generatedAt: string
}
export interface ReleaseReadinessSnapshot extends ReleaseReadinessSnapshotInput, Imported { readinessId: string }
export type DeliveryReleaseStatus = 'planned' | 'in_progress' | 'released' | 'rolled_back'
export type DeliveryStageStatus = 'planned' | 'in_progress' | 'released' | 'rolled_back'
export interface DeliveryStageEvent {
  stage: string
  status: DeliveryStageStatus
  reachedAt?: string
  note?: string
}
export interface DeliveryReleaseInput {
  schemaVersion: 2
  sourceId: string
  releaseKey: string
  targetVersion: string
  title?: string
  currentStage: string
  status: DeliveryReleaseStatus
  stages: DeliveryStageEvent[]
  plannedAt?: string
  releasedAt?: string
  updatedAt: string
  hotfix?: boolean
  rolledBack?: boolean
  fromCommit?: string
  toCommit?: string
  fromLabel?: string
  prNumbers?: number[]
  changeSummary?: string
  readinessId?: string
  runIds?: string[]
  links: QualityLink[]
}
export interface DeliveryRelease extends DeliveryReleaseInput, Imported { releaseId: string }
export interface TestingPage<T> { items: T[]; hasMore: boolean; nextOffset: number | null }
export interface CaseExecutionSummary {
  runId: string
  sourceId: string
  caseId: string
  status: RunCaseStatus
  title?: string
  durationMs?: number
  reportAnchor?: string
  external: RunInput['external']
  target: QualityTarget
  testRevision?: string
  profile: string
  environment: { name: string; envId?: string }
  runOutcome: QualityOutcome
  report: QualityLink
  startedAt?: string
  finishedAt?: string
  importedAt: string
}
export interface QualityFlowStep {
  key: string
  title: string
  summary?: string
  domainKeys: string[]
}
export interface QualityFlow {
  key: string
  title: string
  summary?: string
  steps: QualityFlowStep[]
}
export type CatalogBlueprintIssueKind =
  | 'unknown-domain'
  | 'unknown-related-domain'
  | 'unknown-flow'
  | 'unknown-flow-step'
  | 'flow-step-domain-mismatch'
  | 'missing-blueprint'
export interface CatalogBlueprintIssue {
  sourceId: string
  caseId: string
  kind: CatalogBlueprintIssueKind
  ref: string
  message: string
}
export interface BlueprintQualityProjection {
  schemaVersion: 2
  projectId: string
  blueprintId: string
  sourceId: string
  revision: string
  importedAt: string
  importedBy: string
  dimensions: QualityDimension[]
  concerns: QualityConcern[]
  flows?: QualityFlow[]
}
export interface TestingOverview {
  map: QualityMap | null; blueprintProjection?: BlueprintQualityProjection | null; blueprintIssues?: CatalogBlueprintIssue[]; catalogs: CatalogSnapshot[]; sources: ProjectTestSource[]; recent: RunBrief[]
}
export type TestingCommand = { projectId: string } & (
  | { action: 'quality.source.list' }
  | { action: 'quality.source.put'; sourceId: string; definition: TestSourceDefinition; expectedRevision: number; operationId: string }
  | { action: 'quality.catalog.publish'; catalog: CatalogInput; activate: boolean; expectedRevision: number; operationId: string }
  | { action: 'quality.catalog.get'; sourceId?: string; catalogId?: string }
  | { action: 'quality.map.publish'; map: QualityMapInput; expectedMapId: string | null; operationId: string }
  | { action: 'quality.map.get'; mapId?: string }
  | { action: 'quality.run.import'; run: RunInput; operationId: string }
  | { action: 'quality.dfx.latest'; offset?: number; limit?: number }
  | { action: 'quality.case.latest'; sourceId?: string; targetIdentity?: string; targetQuery?: string; caseIds?: string[]; offset?: number; limit?: number }
  | { action: 'quality.case.history'; sourceId: string; caseId: string; targetIdentity?: string; targetQuery?: string; offset?: number; limit?: number }
  | { action: 'quality.run.list'; dfxOnly?: boolean; telemetryOnly?: boolean; targetIdentity?: string; targetQuery?: string; sourceId?: string; includeOutcomes?: boolean; hasCaseOutcomes?: boolean; offset?: number; limit?: number }
  | { action: 'quality.run.get'; runId: string }
  | { action: 'quality.overview.get' }
  | { action: 'quality.pr-impact.import'; impact: PrImpactSummaryInput; operationId: string }
  | { action: 'quality.pr-impact.list'; sourceId?: string; prNumber?: number; offset?: number; limit?: number }
  | { action: 'quality.readiness.publish'; readiness: ReleaseReadinessSnapshotInput; operationId: string }
  | { action: 'quality.readiness.list'; sourceId?: string; targetVersion?: string; offset?: number; limit?: number }
  | { action: 'quality.readiness.get'; readinessId?: string }
  | { action: 'quality.release.publish'; release: DeliveryReleaseInput; operationId: string }
  | { action: 'quality.release.list'; sourceId?: string; targetVersion?: string; status?: DeliveryReleaseStatus; from?: string; to?: string; offset?: number; limit?: number }
  | { action: 'quality.release.get'; releaseId?: string; sourceId?: string; releaseKey?: string }
)
