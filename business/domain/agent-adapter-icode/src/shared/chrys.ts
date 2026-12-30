// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { ChrysConfigurationRuntimeStatus } from '@icode-teams/internal-agent-domain/chrys-configuration'
import type { ChrysCatalog, ChrysPlatform } from './chrys-release-catalog.js'
export interface ChrysInstallationAvailability {
  launch: { available: boolean; reason?: string }
  configuration: { available: boolean; reason?: string }
  work: { available: boolean; reason?: string }
}
export { chrysPlatforms, isChrysPlatform, isVersion, availableChrysUpdate, checkedChrysArchiveOrigin, checkedChrysArtifactUrl, checkedChrysCatalog, checkedChrysReleases, type ChrysPlatform, type ChrysReleaseArtifact, type ChrysRelease, type ChrysReleaseNotes, type ChrysCatalogStatus, type ChrysCatalog, type ChrysCatalogRequest, type ChrysCatalogResponse } from './chrys-release-catalog.js'
export { checkedCommand, type AgentToolHealth, type AgentToolState, type AgentToolProvider, type PiChatState, type PiConfigurationSummary, type CodexKind, type CodexCandidate, type CodexInstallation, type CodexChatState, type CodexConfigurationSummary, type AgentManagementCommand } from '@icode-teams/plugin-sdk/foundation/agent-runtime/protocol-contract'
export { sessionExportActions, sessionExportCapabilities, codexSessionExportCapabilities, checkedSessionExportCommand, type SessionExportFormat, type SessionExportAction, type SessionExportMetadata, type SessionExportCommand, type SessionExportPage } from '@icode-teams/plugin-sdk/foundation/agent-runtime/session-export'
export type UpgradeState = 'preparing' | 'installing' | 'finished'
export type UpgradeResult = 'completed' | 'rolled-back' | 'failed' | 'cancelled'
export const upgradeSteps = ['prepare', 'download', 'wait', 'install', 'remove', 'verify', 'restore'] as const
export type UpgradeStep = typeof upgradeSteps[number]
export interface ChrysProcessBlocker {
  pid: number
  executable: string
  reason: 'launcher' | 'runtime' | 'command' | 'process-name' | 'injected' | 'descendant'
  parentPid?: number
  executablePath?: string
  userId?: string
  createdAt?: string
  installationEntry?: string
  canTerminate?: boolean
  protectedReason?: string
  sessions?: Array<{ id: string; title?: string; cwd?: string; metadataError?: string }>
}
export interface ChrysProcessPlan {
  id: string
  operationId: string
  installationEntry: string
  scope: 'installation' | 'user'
  expiresAt: string
  processes: Array<ChrysProcessBlocker & { manualExitReason?: string }>
}
type OperationStatus = ChrysConfigurationRuntimeStatus['operation']
export const upgradeRunning = (op: OperationStatus) => Boolean(op && (op.state === 'preparing' || op.state === 'installing' && op.step))
export const needsInstallationCheck = (op: OperationStatus) => Boolean(op && op.state === 'installing' && !op.step)
export const upgradeBlocked = (op: OperationStatus) => Boolean(op && op.state !== 'finished')
export function legacyReinstall(op: ChrysUpgradeOperation) {
  const target = op.recoveryTarget
  return !op.verificationScope && op.installationEffect === 'unverified' && Boolean(target?.identity && target.dataOperationId)
    && (!target?.dataPaths || Boolean(target.dataIdentity))
    && ![op.issue, op.recoveryIssue].some(issue => issue?.code === 'target-changed' || issue?.code === 'data-overlap')
}

export interface ChrysOperationActions { cancel: boolean; terminate: boolean; retry: boolean; reconcile: boolean; recover?: boolean; abandon?: boolean }
export interface ChrysOperationDiagnostics {
  recoveryIssue?: ChrysOperationIssue
  cleanupWarning?: ChrysOperationIssue
  connectionWarning?: string
  cleanupIssue?: ChrysOperationIssue
  operationId: string
  state: UpgradeState
  result?: UpgradeResult
  error?: string
  issue?: ChrysOperationIssue
  controls?: ChrysOperationControl[]
  confirmation?: ChrysUpgradeOperation['confirmation']
  related: Array<{ id: string; kind: 'original' | 'recovery' | 'check'; state: UpgradeState; result?: UpgradeResult }>
  text: string
  nextOffset?: number
  summary?: { title: string; stage: string; cause: string; installation: string; nextAction: string; path?: string; sourcePath?: string; destinationPath?: string }
  task?: Pick<ChrysUpgradeOperation,'toVersion'|'fromVersion'|'actualVersion'|'installationEntry'|'resultEntry'|'installationEffect'|'cleanupComplete'|'recoveryPath'|'retryOf'>
}

export interface ChrysOperationSnapshot {
  operation?: ChrysUpgradeOperation
  active: boolean
  actions: ChrysOperationActions
  observedAt: string
}
export interface ChrysOperationControl {
  id: string
  kind: 'terminate' | 'reconcile' | 'cancel'
  state: 'running' | 'completed' | 'failed' | 'unknown'
  startedAt: string
  completedAt?: string
  error?: string
  issue?: ChrysOperationIssue
  results?: Array<{ pid: number; state: 'exited' | 'terminated' | 'failed'; error?: string }>
}

export interface ChrysOperationIssue { code: string; step: UpgradeStep; message: string; guidance: string; changedFiles?: string[]; path?: string
  syscall?: string
  systemCode?: string
  sourcePath?: string
  destinationPath?: string
}
export interface ChrysInstallationProof {
  preparationOnly?: true
  entry: string
  launcher: string | null
  directory: string
  root?: string
  runtime?: string | null
  dataPaths?: { config: string; sessionRoot: string }
  dataIdentity?: { config: string | null; sessionRoot: string | null }
  dataOperationId: string
  version?: string
  effect: 'unchanged' | 'target-verified' | 'previous-restored'
}

export interface ChrysUpgradeOperation {
  id: string
  verificationScope?: 'installation'
  cleanupWarning?: ChrysOperationIssue
  connectionWarning?: string
  cleanupIssue?: ChrysOperationIssue
  recoveryIssue?: ChrysOperationIssue
  repair?: boolean
  requestId?: string
  retryOf?: string
  abandonedAt?: string
  recoveryOf?: string
  checkOf?: string
  proof?: ChrysInstallationProof
  issue?: ChrysOperationIssue
  recoveryTarget?: { entry: string; root?: string; dataPaths?: { config: string; sessionRoot: string }; dataOperationId?: string; dataIdentity?: ChrysInstallationProof['dataIdentity']; identity?: { directory: string; launcher: string | null } }
  revision?: number
  installationEffect?: 'unchanged' | 'target-verified' | 'previous-restored' | 'unverified'
  control?: ChrysOperationControl
  controls?: ChrysOperationControl[]
  cleanupComplete?: boolean
  resultEntry?: string
  launcherSha256?: string
  installationEntry?: string
  fromVersion?: string
  toVersion: string
  previousMethod?: 'pyapp' | 'teams-legacy' | 'uv' | 'none'
  state: UpgradeState
  result?: UpgradeResult
  startedAt: string
  updatedAt?: string
  step?: UpgradeStep
  artifact?: { id: string; platform: ChrysPlatform; sha256: string; size: number }
  completedAt?: string
  actualVersion?: string
  failedStep?: UpgradeStep
  idleWait?: { owner: string; startedAt: string; deadline: string; checkedAt: string; blockers: ChrysProcessBlocker[]; totalSessions?: number }
  recoveryPath?: string
  confirmation?: {
    source: 'local-operator'
    outcome: 'completed' | 'rolled-back' | 'failed'
    evidence: string
    confirmedAt: string
    expectedUpdatedAt: string
  }
  error?: string
}

export interface ChrysCommandEnvironment {
  state: 'ready' | 'not-configured' | 'isolated' | 'unmanaged' | 'failed'
  directory?: string
  shell?: string
  profile?: string
  error?: string
}

export interface ChrysLaunchContext {
  mode: 'terminal' | 'instructions'
  hostname: string
  user: string
  cwd: string
  terminals?: Array<{ id: string; name: string }>
  selectedTerminal?: string
  terminalError?: string
}

export interface ChrysLaunchInstructions extends ChrysLaunchContext {
  entry: string
  config?: string
  command: string
}

export interface ChrysRuntimeStatus extends ChrysConfigurationRuntimeStatus {
  operationOwner?: string
  installation?: { entry: string; configDirectory: string; isolated?: boolean }
  installed: boolean
  version?: string
  versionKnown: boolean
  versionError?: string
  platform: ChrysPlatform
  operation?: ChrysUpgradeOperation
  observation?: { enabled: boolean; inFlight: number; pending: number; failed: number; dropped: number }
  discovery?: { state: 'none' | 'single' | 'multiple' | 'failed'; installations: Array<{ entry: string; target: string; method: 'pyapp' | 'uv' | 'external' | 'teams-legacy' | 'managed-runtime'; runtimeBindingDigest?: string; availability?: ChrysInstallationAvailability; version?: string; error?: string; uvError?: string; owner: string; environment?: Record<string, string>; paths: Record<string, { path?: string; confidence: 'verified' | 'convention' | 'unknown' }> }>; error?: string; selected?: string; missingSelected?: true }
  maintenance?: { state: 'idle' | 'checking' | 'installing' | 'failed'; checkedAt?: string; error?: string; availableVersion?: string }
  maintenanceByEntry?: Record<string, { state: 'idle' | 'checking' | 'installing' | 'failed'; checkedAt?: string; error?: string; availableVersion?: string }>
  commandEnvironment?: ChrysCommandEnvironment
  launch?: ChrysLaunchContext
}

export interface ChrysRuntimeBindingInput {
  operationId: string
  expectedRevision: number
  root: string
  entry: string
  interpreter: string
  runtimeDirectory: string
  configRoot: string
  sessionRoot: string
  version: string
  launcherArtifact: { path: string; sha256: string }
  runtimeArtifact: { path: string; sha256: string }
}

export type ChrysRuntimeRequest = (
  | ({ action: 'bind-runtime' } & ChrysRuntimeBindingInput)
  | { action: 'status'; fresh?: boolean }
  | { action: 'catalog' }
  | { action: 'chrys.engine.locate'; entry?: string }
  | { action: 'select'; entry: string }
  | { action: 'locate'; entry: string }
  | { action: 'inspect'; entry: string }
  | { action: 'repair'; entry?: string }
  | { action: 'uninstall'; purgeData: boolean; entry?: string }
  | { action: 'launch'; cwd?: string; entry?: string }
  | { action: 'set-terminal'; terminal: string }
  | { action: 'choose-directory'; cwd?: string }
  | { action: 'launch-instructions'; cwd?: string; entry?: string }
  | { action: 'configure-environment'; entry?: string }
  | { action: 'open-path'; name: string; entry?: string }
  | { action: 'check-update'; entry?: string }
  | { action: 'chrys.maintenance'; scheduleId?: string }
  | { action: 'upgrade'; version: string; entry?: string; requestId?: string; retryOf?: string; recoveryOf?: string; acknowledged?: boolean }
  | { action: 'operation'; operationId: string }
  | { action: 'operation-current' }
  | { action: 'operation-lookup'; requestId: string }
  | { action: 'operation-retire-request'; requestId: string }
  | { action: 'operation-abandon'; operationId: string; requestId?: string }
  | { action: 'operation-process-plan'; operationId: string; scope: 'installation' | 'user' }
  | { action: 'operation-terminate'; operationId: string; planId: string; requestId: string; acknowledged: true }
  | { action: 'operation-cancel'; operationId: string; requestId: string }
  | { action: 'operation-reconcile'; operationId: string; requestId: string }
  | { action: 'operation-diagnostics'; operationId: string; offset?: number }
  | { action: 'confirm-operation'; operationId: string; expectedUpdatedAt: string; outcome: 'completed' | 'rolled-back' | 'failed'; evidence: string; acknowledged: true }
) & { expectedEntry?: string | null }

export interface ChrysEngineLocation {
  state: 'ready' | 'none' | 'failed'
  entry?: string
  version?: string
  environment?: Record<string, string>
  config?: string
  sessionRoot?: string
  python?: string
  reason?: string
}

export type ChrysRuntimeResponse =
  | { status: ChrysRuntimeStatus }
  | ChrysCatalog
  | { operation?: ChrysUpgradeOperation; retired?: boolean }
  | ChrysOperationSnapshot
  | ChrysOperationDiagnostics
  | { plan: ChrysProcessPlan }
  | { rejected: { requestId: string; error: string } }
  | { instructions: ChrysLaunchInstructions }
  | { engine: ChrysEngineLocation }
