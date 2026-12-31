// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { McpDistribution } from '@icode-teams/plugin-sdk/foundation/agent-runtime/mcp-distribution-contract'

export type ManagedCategory = 'agent' | 'model' | 'skill' | 'mcp' | 'hook'
export type ConfigurationOperationLock = (path: string, options?: { waitMs?: number }) => Promise<() => Promise<void>>
export type ConfigurationFact = 'declaration' | 'effective' | 'runtime' | 'scan'
export type ConfigurationScope = 'user' | 'project' | 'shared' | 'builtin' | 'agent'
export type ConfigurationReadState = 'not-requested' | 'loading' | 'ready' | 'error' | 'unsupported'
export interface ConfigurationQueryContext { tool: string; instance: string; entry?: string; target?: string; configRoot?: string; mcpFile?: string; version?: string; cwd?: string; scope: ConfigurationScope }
export interface ConfigurationOrigin { id: string; fact: ConfigurationFact; scope: ConfigurationScope; access: 'read-only' | 'read-write'; reason?: string; readAt?: string; activation?: 'effective' | 'inactive' }
export interface ConfigurationSkillIdentity { key: string; sourceId?: string }
export interface SharedSkillEditTarget { root: string; relativePath: string; fileIdentity: string; ownershipRevision: string }
export interface ConfigurationIssue {
  message: string
  code?: 'read' | 'permission' | 'missing' | 'format' | 'invalid' | 'unsafe' | 'unknown'
  path?: string
  resourceId?: string
  fieldId?: string
  scope?: 'source' | 'document' | 'field' | 'metadata'
}
export interface ConfigurationResource { id: string; name: string; description?: string; scope: string; source?: string; readOnly?: boolean; origin?: ConfigurationOrigin; skill?: ConfigurationSkillIdentity; issue?: ConfigurationIssue; rawOnly?: boolean }
export interface ConfigurationObservation {
  context: ConfigurationQueryContext
  fact: 'runtime' | 'effective'
  readAt: string
  summary?: string
  valueLabel?: string
  rows: Array<{ id: string; name: string; source: string; scope: ConfigurationScope; value: string; status?: string }>
}
export interface ConfigurationDocument { resource: ConfigurationResource; content: string; revision: string | null; format: string; path?: string; readOnly?: boolean; readOnlyReason?: string; native: unknown; originalContent?: string; rawTitle?: string; formatDescription?: string; contentReadOnly?: boolean; saveNotice?: string; change?: ConfigurationChange; operationError?: string; sharedSkillEdit?: SharedSkillEditTarget; issues?: ConfigurationIssue[] }
export type ConfigurationSaveCheck = { state: 'saved' | 'changed'; revision: string; content: string } | { state: 'writing' | 'unknown' } | { state: 'failed'; reason?: 'revision-conflict' }
export interface ConfigurationField {
  id: string; label: string; value: string; kind?: 'text' | 'password' | 'textarea' | 'select' | 'number' | 'toggle' | 'list' | 'map' | 'checklist' | 'table'; choices?: Array<[string, string]>; hint?: string; readOnly?: boolean; unsetLabel?: string; sensitive?: boolean
  columns?: Array<{ key: string; label: string; kind?: 'text' | 'number' | 'select' | 'textarea'; choices?: Array<[string, string]> }>
  error?: string
  min?: number
  max?: number
  integer?: boolean
  valueType?: 'object' | 'string' | 'boolean' | 'number'
}
export interface ConfigurationGroup { title: string; description?: string; fields: ConfigurationField[]; advanced?: boolean; tab?: string }
export interface ConfigurationPort {
  target: string
  toolType?: string
  context?: Readonly<ConfigurationQueryContext>
  operation?(operationId: string): Promise<ConfigurationChange | undefined>
  checkSave?(operationId: string): Promise<ConfigurationSaveCheck>
  latestOperation?(path: string | undefined, revision: string | null, sourceId?: string, sourceKind?: string): Promise<ConfigurationChange | undefined>
  versionWarning?: string
  observationMode?: 'automatic' | 'manual'
  inspect?(category: ManagedCategory, cwd?: string, fresh?: boolean): Promise<ConfigurationObservation>
  issues?(category: ManagedCategory, cwd?: string): readonly (string | ConfigurationIssue)[]
  readState?(category: ManagedCategory, cwd?: string): 'ready' | 'partial' | 'failed'
  definition?(category: ManagedCategory, document: ConfigurationDocument, content: string): ConfigurationDefinition | Promise<ConfigurationDefinition>
  mcpReferenceScope?(): Promise<{ source: 'configRoot' | 'mcpFile'; path: string }>
  applyDefinition?(category: ManagedCategory, definition: ConfigurationDefinition | StoredConfigurationDefinition, destination?: ConfigurationDocument, applicationTarget?: string): Promise<ConfigurationDocument>
  applicationTargetKind?: 'role' | 'file'
  applicationTargets?(category: ManagedCategory): Array<[string, string]>
  prepareForOperation?(operation: 'describe' | 'read' | 'draft' | 'remove', category?: ManagedCategory): Promise<void>
  categories: ManagedCategory[]
  nativeOnly?: ResourceCategory[]
  unavailableReason?(category: ResourceCategory): string | undefined
  list(category: ManagedCategory, cwd?: string, fresh?: boolean): Promise<ConfigurationResource[]>
  enrichList?(category: ManagedCategory, cwd: string | undefined, signal: AbortSignal): Promise<ConfigurationResource[] | undefined>
  read(category: ManagedCategory, resource: ConfigurationResource, cwd?: string): Promise<ConfigurationDocument>
  enrich?(category: ManagedCategory, document: ConfigurationDocument, cwd: string | undefined, signal: AbortSignal): Promise<ConfigurationDocument>
  conflictFields?(category: ManagedCategory, document: ConfigurationDocument, content: string): ConfigurationField[]
  groups(category: ManagedCategory, document: ConfigurationDocument, content: string): ConfigurationGroup[]
  patch(category: ManagedCategory, document: ConfigurationDocument, content: string, field: string, value: string): string
  validate(category: ManagedCategory, document: ConfigurationDocument, content: string): void | Promise<void>
  save(category: ManagedCategory, document: ConfigurationDocument, content: string, options?: { operationId?: string; mcpWrite?: McpWrite }): Promise<ConfigurationDocument>
  creation?(category: ManagedCategory): { title: string; nameLabel: string; fields: ConfigurationField[]; id?: string } | undefined
  create?(category: ManagedCategory, id: string, values?: Record<string, string>): Promise<ConfigurationDocument>
  canCreate?(category: ManagedCategory): boolean
  canRemove?(category: ManagedCategory, document: ConfigurationDocument): boolean
  remove?(category: ManagedCategory, document: ConfigurationDocument): Promise<void | ConfigurationChange>
  actions?(category: ManagedCategory, document: ConfigurationDocument): Array<{ label: string; run(): Promise<void | { notice?: string }> }>
  mountExtras?(container: HTMLElement, category: ManagedCategory, document: ConfigurationDocument, draft: { content(): string; changed(value: string): void; error(message: string): void; signal: AbortSignal; openResource?(category: ManagedCategory, id: string, section?: string): void }): void
}
export const isManagedCategory = (category: ManagedCategory | 'plugin'): category is ManagedCategory => ['agent', 'model', 'skill', 'mcp', 'hook'].includes(category)

export const USER_SHARED_SKILLS_TARGET = 'user-shared-skills' as const
export const USER_SHARED_SKILLS_OWNER = { adapterId: 'user-shared-skills', instanceId: 'user-shared-skills', environment: 'local' as const } as const

export function checkedConfigurationTarget(value: unknown): [adapterId: string, instanceId: string] {
  const message = 'Invalid resource instance key'
  if (typeof value !== 'string' || value.length > 4096) throw new Error(message)
  let parts: unknown
  try {
    parts = JSON.parse(value)
  } catch (error) {
    throw new Error(message, { cause: error })
  }
  if (!Array.isArray(parts) || parts.length !== 2) throw new Error(message)
  const [adapterId, instanceId] = parts
  if (typeof adapterId !== 'string' || typeof instanceId !== 'string' || !adapterId.trim() || !instanceId.trim()
    || adapterId.includes('\0') || instanceId.includes('\0') || JSON.stringify([adapterId, instanceId]) !== value) throw new Error(message)
  return [adapterId, instanceId]
}

export type ResourceCategory = ManagedCategory | 'plugin'
export interface ConfigurationDefinition {
  category: ResourceCategory
  name: string
  description?: string
  toolType: string | null
  payload: { kind: 'mcp'; transport: 'stdio' | 'http'; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; distribution?: McpDistribution }
    | { kind: 'skill'; directory: string; content: string }
    | { kind: 'native'; format: string; content: string }
}
export interface StoredConfigurationDefinition extends Omit<ConfigurationDefinition, 'payload'> {
  payload: Exclude<ConfigurationDefinition['payload'], { kind: 'skill' }>
    | { kind: 'skill'; directory: string; contentDigest: string; manifest: string }
}
export interface McpProgram { generation: string; originalId: string; installationId: string }
export interface McpInstallation { id: string; resourceId: string; generation: string; digest: string; name: string; identity: string; deleting?: true }
export interface McpWrite {
  binding: McpBinding
  owner: string
  operationId: string
  expectedGeneration: string | null
  action: 'save' | 'remove'
  name: string
  revision: string | null
}
export interface McpBinding { id: string; entry: string; generation: string; fingerprint: string }
export interface SharedConfigurationResource extends StoredConfigurationDefinition { mcpProgram?: McpProgram; id: string; revision: string; provenance?: { target: string; nativeId: string } }
export interface McpTargetIdentity { adapterId: string; instanceId: string; root: string; source: 'configRoot' | 'entry' | 'mcpFile' }
export interface ConfigurationApplication { mcpBinding?: McpBinding; mcpInstallationId?: string; resourceId: string; target: string; category: ResourceCategory; nativeId: string; appliedRevision: string; created?: true; contentDigest?: string; mcpTargetIdentity?: McpTargetIdentity }
export interface ConfigurationCatalog { sourceSkillIds?: string[]; mcpInstallations?: McpInstallation[]; resources: SharedConfigurationResource[]; applications: ConfigurationApplication[]; revision: string | null }

export function catalogSourceSkill(catalog: ConfigurationCatalog, resource: SharedConfigurationResource) {
  return resource.category === 'skill' && resource.payload.kind === 'skill' && (resource.provenance !== undefined || catalog.sourceSkillIds?.includes(resource.id) === true)
}

export type ConfigurationLibraryStatus = { guard: 'resource-library-status-v1'; state: 'ready' }
  | { guard: 'resource-library-status-v1'; state: 'legacy'; paths: string[]; pendingBackup?: string }
export class ConfigurationLibraryUpgradeRequired extends Error {
  readonly status = 501
  readonly code = 'configuration-library-upgrade-required'
  readonly paths: readonly string[]
  readonly pendingBackup?: string
  constructor(status: Extract<ConfigurationLibraryStatus, { state: 'legacy' }>, message?: string) {
    super(message ?? `Legacy local resource library detected (${status.paths.join(', ')}); upgrade via teams-resource-upgrade`)
    this.name = 'ConfigurationLibraryUpgradeRequired'
    this.paths = [...status.paths]
    if (status.pendingBackup !== undefined) this.pendingBackup = status.pendingBackup
  }
}
export function checkedConfigurationLibraryStatus(value: unknown): ConfigurationLibraryStatus {
  const v = value as Record<string, unknown> | null
  if (!v || v.guard !== 'resource-library-status-v1' || !['ready', 'legacy'].includes(String(v.state))) throw new Error('Invalid resource library status')
  if (v.state === 'legacy' && (!Array.isArray(v.paths) || !v.paths.length || !v.paths.every(path => typeof path === 'string' && path.length > 0)
    || v.pendingBackup !== undefined && (typeof v.pendingBackup !== 'string' || !v.pendingBackup))) throw new Error('Invalid legacy resource library paths')
  return value as ConfigurationLibraryStatus
}

export type ApplicationFreshness = 'current' | 'outdated'
export type ResourceApplyEligibility = { allowed: true } | { allowed: false; reason: string }
export interface LocalApplicationView {
  resources: Record<string, ResourceApplyEligibility>
  applications: Record<string, ApplicationFreshness>
}
export const configurationApplicationKey = (application: Pick<ConfigurationApplication, 'resourceId' | 'target' | 'category' | 'nativeId' | 'mcpBinding'>): string => application.mcpBinding ? JSON.stringify(['mcp', application.mcpBinding.id]) : JSON.stringify([application.resourceId, application.target, application.category, application.nativeId])
export const applicationFreshness = (resource: SharedConfigurationResource, application: ConfigurationApplication): ApplicationFreshness => resource.revision === application.appliedRevision && (!resource.mcpProgram || resource.mcpProgram.installationId === application.mcpInstallationId) ? 'current' : 'outdated'

export interface ResourceApplyRow {
  rowId: string
  label: string
  applicationTarget?: string
  expectedNativeId?: string
  expectedBindingId?: string
  relationState: 'unapplied' | ApplicationFreshness | 'ambiguous'
  action: 'apply' | 'sync' | 'none'
  disabledReason?: string
  applicationKeys: string[]
  requiresCredentials: string[]
  requiresParameters: string[]
}
export interface ResourceApplyTarget {
  owner: { adapterId: string; instanceId: string; environment: 'local' }
  name: string
  target?: string
  rows: ResourceApplyRow[]
  disabledReason?: string
  requiresCredentials: string[]
  requiresParameters: string[]
  applicationTargets?: Array<[string, string]>
  appliedApplicationTargets?: string[]
  applied?: true
  skillSource?: 'managed' | 'shared'
  sharedInstallation?: SharedSkillInstallation
}
export interface SharedSkillInstallation {
  directory: string
  state: 'owned' | 'local-modified' | 'foreign-managed' | 'absent' | 'unmanaged' | 'unverified' | 'legacy-address'
  message?: string
}
export interface SharedSkillDiscovery {
  directory: string
  agents: Array<{ id: string; name: string }>
  failures: Array<{ name: string; message: string }>
}
export interface ResourceApplyRelation extends ConfigurationApplication {
  key: string
  state: ApplicationFreshness
  label: string
  rowId?: string
  syncDisabledReason?: string
  sharedInstallation?: SharedSkillInstallation
}
export interface ResourceApplyView {
  contractVersion: 2
  catalogRevision: string
  resourceRevision: string
  eligibility: ResourceApplyEligibility
  targets: ResourceApplyTarget[]
  relations: ResourceApplyRelation[]
}
export type ManagedSkillConflict = { kind: 'unmanaged'; target: string; actualDigest: string } | {
  kind: 'foreign-managed' | 'local-modified'
  target: string
  existing: {
    serviceOrigin?: string
    environmentLabel?: string
    resourceId: string
    name?: string
    version?: string
    digest: string
  }
  locallyModified: boolean
}

export type ResourceApplyResult = { overwrite: true; mcpTakeover?: { name?: string; foreign?: true }; nativeId: string; conflict?: ManagedSkillConflict; targetKey?: string } | { appliedRevision: string; nativeId: string; target: string; mcpBindingId?: string; warnings?: string[]; change?: ConfigurationChange }

export interface ConfigurationCollectPlan {
  catalogRevision: string | null
  resource?: { id: string; name: string; revision: string; provenance?: { target: string; nativeId: string } }
  refusal?: string
  sourceSkill?: boolean
  pending?: boolean
  requiresOverwrite: boolean
  applicationCount?: number
}
export type SkillCollectionConfirmation = { confirmationId: string; risks: string[] }
export type ConfigurationCollectionResult =
  | SkillCollectionConfirmation
  | { resource: { id: string; name: string; revision: string; provenance?: { target: string; nativeId: string } }; sourceSkill?: boolean; catalog: ConfigurationCatalog; warnings?: string[] }

export interface ConfigurationCatalogClient {
  read(): Promise<ConfigurationCatalog>
  isAcquired?(id: string): Promise<boolean>
  checkApplication?(id: string, expectedRevision: string): Promise<void>
  save(definition: ConfigurationDefinition, expectedRevision: string | null, id?: string, provenance?: { target: string; nativeId: string }): Promise<ConfigurationCatalog>
  bind(application: ConfigurationApplication, expectedRevision: string): Promise<ConfigurationCatalog>
  bindSharedSkill?(application: ConfigurationApplication, expectedRevision: string): Promise<ConfigurationCatalog>
  unbind(target: string, category: ResourceCategory, nativeId: string, resourceId: string, expectedRevision: string, mcpBindingId?: string): Promise<ConfigurationCatalog>
  collectPlan?(request: { target: string; category: ResourceCategory; nativeId: string; definition: ConfigurationDefinition }): Promise<ConfigurationCollectPlan>
  collect?(request: { target: string; category: ResourceCategory; nativeId: string; definition: ConfigurationDefinition; expectedRevision: string | null; confirmedOverwrite?: true; confirmationId?: string }): Promise<ConfigurationCollectionResult>
}

export type ConfigurationLoadState = 'pending' | 'verified' | 'unconfirmed'
export const configurationNotCommittedCode = 'CONFIGURATION_NOT_COMMITTED'
export const revisionConflictCode = 'CONFIGURATION_REVISION_CONFLICT'
export function revisionConflict(message: string) {
  return Object.assign(new Error(message), { code: revisionConflictCode })
}
export function isRevisionConflict(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === revisionConflictCode
}
export function isNotCommitted(error: unknown): boolean {
  return isRevisionConflict(error) || !!error && typeof error === 'object' && 'code' in error && error.code === configurationNotCommittedCode
}
export async function configurationWrite<T>(work: (committing: () => void) => Promise<T>): Promise<T> {
  let committing = false
  try { return await work(() => { committing = true }) }
  catch (error) {
    if (committing || isRevisionConflict(error)) throw error
    const exitCode = error && typeof error === 'object' && 'exitCode' in error ? error.exitCode : undefined
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: error }), { code: configurationNotCommittedCode, ...(typeof exitCode === 'number' && Number.isInteger(exitCode) ? { exitCode } : {}) })
  }
}
export function configurationCommand<T>(command: Record<string, unknown>, work: (delegating: () => void) => Promise<T>): Promise<T> {
  return isConfigurationSaveCommand(command) ? configurationWrite(work) : work(() => {})
}
export interface ConfigurationLoadEvidence { processId: string; sessionId: string; revision: string; checkedAt: string; method: string }
export interface ConfigurationChange {
  operationId: string
  revision: string | null
  category: ResourceCategory
  path?: string
  resourceId?: string
  target: ConfigurationQueryContext
  savedAt: string
  state: ConfigurationLoadState
  reason: string
  evidence: ConfigurationLoadEvidence[]
  phase?: 'checking' | 'complete'
  affectedCategories?: ResourceCategory[]
}
export function loadingResult(change: ConfigurationChange, state: ConfigurationLoadState, reason: string, evidence: ConfigurationLoadEvidence[] = []): ConfigurationChange {
  if (state === 'verified' && (!change.revision || !evidence.length || evidence.some(row => row.revision !== change.revision || !row.processId || !row.sessionId))) throw new Error('Load evidence must bind the current saved revision, process, and session')
  return { ...change, state, reason, evidence }
}
export function savedConfiguration(target: ConfigurationQueryContext, category: ResourceCategory, revision: string | null, operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join(''), reason = 'Saved and read back; target runtime session load evidence is not yet available'): ConfigurationChange {
  return { operationId, revision, category, target: { ...target }, savedAt: new Date().toISOString(), state: 'unconfirmed', reason, evidence: [] }
}
export function checkedConfigurationChange(input: unknown): ConfigurationChange {
  const value = input as ConfigurationChange, validText = (text: unknown) => typeof text === 'string' && !!text && text.length <= 16384
  if (!value || !validText(value.operationId) || value.revision !== null && !validText(value.revision) || !['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'].includes(value.category) || !['pending', 'verified', 'unconfirmed'].includes(value.state) || !validText(value.reason) || !Number.isFinite(Date.parse(value.savedAt)) || !value.target || !validText(value.target.tool) || !validText(value.target.instance) || !['user', 'project', 'shared', 'builtin', 'agent'].includes(value.target.scope) || !Array.isArray(value.evidence) || value.evidence.some(row => !row || !validText(row.processId) || !validText(row.sessionId) || !validText(row.revision) || !validText(row.method) || !Number.isFinite(Date.parse(row.checkedAt)))) throw new Error('Invalid configuration change payload')
  if (value.phase !== undefined && !['checking', 'complete'].includes(value.phase)) throw new Error('Invalid configuration load verification phase')
  if (value.affectedCategories !== undefined && (!Array.isArray(value.affectedCategories) || value.affectedCategories.some(category => !['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'].includes(category)))) throw new Error('Invalid configuration affected categories')
  return loadingResult(value, value.state, value.reason, value.evidence)
}
export const isConfigurationSaveCommand = (command: Record<string, unknown>): boolean => {
  const action = String(command.action)
  return action === 'config.native.save'
    || action === 'agent.files.save'
    || action === 'configuration.save'
    || action.endsWith('.configuration.save')
    || (action === 'configuration.application' && command.operation === 'save')
}
