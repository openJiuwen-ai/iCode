// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedResourcePageMeta, type ResourcePageMeta } from './pagination.js'
import type { PublishedResource, ResourceOwner, ResourceVisibility, ResourcePackage, PublishOwnerChoice } from '@icode-teams/internal-agent-domain/agent-resources'
import { isSharedResourceCategory } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedConfigurationChange, type ResourceApplyResult, type ResourceApplyView, type SharedSkillDiscovery } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { ConfigurationCatalog, ConfigurationLibraryStatus, LocalApplicationView } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const applicationRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const applicationText = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const applicationNames = (value: unknown): value is string[] => Array.isArray(value) && value.every(applicationText)

export function checkedSharedSkillDiscovery(value: unknown): SharedSkillDiscovery {
  if (!applicationRecord(value) || !applicationText(value.directory) || !Array.isArray(value.agents) || !Array.isArray(value.failures)
    || value.agents.some(agent => !applicationRecord(agent) || !applicationText(agent.id) || !applicationText(agent.name))
    || value.failures.some(failure => !applicationRecord(failure) || !applicationText(failure.name) || !applicationText(failure.message))) throw new Error('共享 Skill 发现信息无效，请升级组件后重试')
  return value as unknown as SharedSkillDiscovery
}

export function checkedResourceApplyResult(value: unknown): ResourceApplyResult {
  if (!applicationRecord(value) || !applicationText(value.nativeId)) throw new Error('资源应用回复不完整，请重新读取后核对实际状态')
  if (value.mcpBindingId !== undefined && !applicationText(value.mcpBindingId)) throw new Error('MCP 应用标识无效')
  if (value.mcpTakeover !== undefined && (!applicationRecord(value.mcpTakeover) || value.overwrite !== true ||
    !(value.mcpTakeover.foreign === true ? value.mcpTakeover.name === undefined : applicationText(value.mcpTakeover.name)))) throw new Error('MCP 接管信息无效')
  if (value.targetKey !== undefined && (typeof value.targetKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.targetKey))) throw new Error('覆盖确认依据无效，请重新读取')
  if (value.warnings !== undefined && (!Array.isArray(value.warnings) || value.warnings.some(item => typeof item !== 'string'))) throw new Error('资源应用警告回复不完整，请核对实际状态')
  if (value.conflict !== undefined) {
    const conflict = value.conflict
    if (!applicationRecord(conflict) || !applicationText(conflict.target) || (conflict.kind === 'unmanaged'
      ? typeof conflict.actualDigest !== 'string' || !/^[a-f0-9]{64}$/.test(conflict.actualDigest) || conflict.existing !== undefined
      : !['foreign-managed', 'local-modified'].includes(String(conflict.kind)) || typeof conflict.locallyModified !== 'boolean' || !applicationRecord(conflict.existing) || !applicationText(conflict.existing.resourceId) || !applicationText(conflict.existing.digest)
        || ['serviceOrigin', 'environmentLabel', 'name', 'version'].some(key => conflict.existing && (conflict.existing as Record<string, unknown>)[key] !== undefined && !applicationText((conflict.existing as Record<string, unknown>)[key])))) throw new Error('Skill 覆盖确认回复不完整，请重新读取后核对实际状态')
  }
  if (value.overwrite === true && value.appliedRevision === undefined) return value as unknown as ResourceApplyResult
  if (value.overwrite === undefined && applicationText(value.appliedRevision) && applicationText(value.target)) {
    if (value.change !== undefined) checkedConfigurationChange(value.change)
    return value as unknown as ResourceApplyResult
  }
  throw new Error('资源应用回复不完整，请重新读取后核对实际状态')
}

export function checkedResourceApplyView(value: unknown): ResourceApplyView {
  const invalid = () => { throw new Error('应用目标回复不符合当前合同，请检查插件版本') }
  const installation = (entry: unknown) => entry === undefined || applicationRecord(entry) && applicationText(entry.directory)
    && ['owned', 'local-modified', 'foreign-managed', 'absent', 'unmanaged', 'unverified', 'legacy-address'].includes(String(entry.state))
    && (entry.message === undefined || applicationText(entry.message))
  if (!applicationRecord(value) || value.contractVersion !== 2 || !applicationText(value.catalogRevision) || !applicationText(value.resourceRevision)
    || !applicationRecord(value.eligibility) || ![true, false].includes(value.eligibility.allowed as boolean)
    || value.eligibility.allowed === false && !applicationText(value.eligibility.reason)
    || !Array.isArray(value.targets) || !Array.isArray(value.relations)) return invalid()
  for (const target of value.targets) {
    if (!installation(target && (target as Record<string, unknown>).sharedInstallation)) return invalid()
    if (!applicationRecord(target) || !applicationRecord(target.owner) || target.owner.environment !== 'local'
      || !applicationText(target.owner.adapterId) || !applicationText(target.owner.instanceId) || !applicationText(target.name)
      || target.target !== undefined && !applicationText(target.target) || !Array.isArray(target.rows)
      || !applicationNames(target.requiresCredentials) || !applicationNames(target.requiresParameters)) return invalid()
    const ids = new Set<string>()
    for (const row of target.rows) {
      if (!applicationRecord(row) || !applicationText(row.rowId) || ids.has(row.rowId) || !applicationText(row.label)
        || !['unapplied', 'current', 'outdated', 'ambiguous'].includes(String(row.relationState))
        || !['apply', 'sync', 'none'].includes(String(row.action)) || !applicationNames(row.applicationKeys)
        || !applicationNames(row.requiresCredentials) || !applicationNames(row.requiresParameters)
        || row.applicationTarget !== undefined && !applicationText(row.applicationTarget)
        || row.expectedBindingId !== undefined && !applicationText(row.expectedBindingId)
        || row.expectedNativeId !== undefined && !applicationText(row.expectedNativeId)
        || row.action === 'sync' && !applicationText(row.expectedNativeId)
        || row.action !== 'none' && !applicationText(target.target)) return invalid()
      ids.add(row.rowId)
    }
  }
  for (const relation of value.relations) {
    if (!installation(relation && (relation as Record<string, unknown>).sharedInstallation)) return invalid()
    if (!applicationRecord(relation) || !['resourceId', 'target', 'category', 'nativeId', 'appliedRevision', 'key', 'label'].every(key => applicationText(relation[key]))
      || !['current', 'outdated'].includes(String(relation.state))) return invalid()
  }
  return value as unknown as ResourceApplyView
}
import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import type { ResourceRemovalPlan, UnapplyCompleted, UnapplyEffect, UnapplyResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import type { ClientRequestIdentity } from '@icode-teams/plugin-sdk/host'

export interface Acquired { publicationId: string; version: string; localId: string; localRevision: string; sha256: string; acquiredAt: string }
export interface Derived { localId: string; publicationId: string; version: string }
export interface Published { publicationId: string; version: string; localId: string; localRevision: string; sha256: string; publishedAt: string }
export type MarketSource = 'mcp-market' | 'skill-market'
export interface Subscription { localId: string; source: MarketSource; remoteId: string; skillId?: string; publisherId?: string; remoteVersion: string; publicationId: string; subscribedAt: string }
export interface AppliedRecord { localId: string; target: string; nativeId: string; mcpBindingId?: string; version: string; appliedRevision: string }
export interface McpPublicationPending { operationId: string; name: string; version: string; phase: 'creating' | 'submitting' | 'published' | 'linked'; hasCard: boolean; needsCopy: boolean; history: 'pending' | 'recorded' | 'failed' }
export interface LocalInventory {
  catalog: ConfigurationCatalog; acquired: Acquired[]; derived: Derived[]; published: Published[]; subscriptions: Subscription[]
  incompleteAcquisitions?: Array<{ localId: string; operationId: string; first: boolean }>
  pendingPublications?: McpPublicationPending[]
}
export type UpdateSource = { state: 'unsupported' | 'blocked'; reason: string } | {
  state: 'ready'; sourceKey: string; recordedVersion: string; publicationId: string
  channel: { kind: 'square' } | { kind: 'mcp' | 'skill'; subscription: Subscription }
}
export interface UpdateBasis { localId: string; sourceKey: string; recordedVersion: string; targetVersion: string }
export type UpdateNext = { action: 'resource.obtain'; id: string; version: string; updateBasis: UpdateBasis }
  | { action: 'resource.subscribe'; kind: 'mcp' | 'skill'; remoteId: string; skillId?: string; publisherId?: string; version: string; updateBasis: UpdateBasis }
export type UpdateCheck = { state: 'unsupported' | 'blocked' | 'source-unavailable' | 'no-version'; message: string }
  | { state: 'same'; recordedVersion: string; targetVersion: string }
  | { state: 'available'; recordedVersion: string; targetVersion: string; recordedVersionVisible: boolean; publishedBy?: string; next: UpdateNext }
export interface EntryState { visible: boolean; enabled: boolean; reason?: string }
export interface LocalResourceCard {
  sourceUnavailable?: 'missing' | 'redirected'
  skillSource?: { entryRoot: string; realRoot: string; origin: import('@icode-teams/plugin-sdk/node/skill-source').SkillSourceOrigin }
  localId: string; source: 'market' | 'square' | 'copy' | 'collected' | 'local'; sourceAdapter?: string; sourceError?: string
  origin?: Acquired; subscription?: Subscription; publication?: Published
  missing: boolean; recordedVersion?: string; recovery?: { publicationId: string; version: string; target: RestoreContentTarget; subscription?: Subscription }
  applicationCount: number; pendingCount: number; applicationVersions: Record<string, string>
  actions: Record<'apply' | 'checkUpdate' | 'copy' | 'edit' | 'remove' | 'publish', EntryState>
  removalOperation: 'unshare' | 'remove'
}
export interface PendingMcpApplication {
  resourceName?: string; bindingId: string; previousBindingId?: string; removing?: boolean; targetRoot?: string
  pinId: string; expectedKey: string; digest: string; resourceId: string; target: string; nativeId: string; operationId: string
}

export interface McpOperationTarget {
  target: string; nativeId?: string; applicationTarget?: string; mcpBinding?: { id: string }
}

export function matchesPendingMcp(item: Pick<PendingMcpApplication, 'bindingId' | 'previousBindingId' | 'target' | 'nativeId'>, link: McpOperationTarget) {
  if (link.mcpBinding) return [item.previousBindingId, item.bindingId].includes(link.mcpBinding.id)
  if (item.target !== link.target) return false
  if (link.nativeId) return item.nativeId === link.nativeId
  return !link.applicationTarget || item.nativeId.startsWith(link.applicationTarget + '/mcp/')
}

export interface LocalResourcePage extends LocalInventory { mcpInstallations?: McpInstallationView[]; pendingMcpApplications?: PendingMcpApplication[]; mcpMaintenance?: string[]; skillRemovalIssues?: string[]; missing: string[]; applied: AppliedRecord[]; applicationView: LocalApplicationView; cards: Record<string, LocalResourceCard> }
export interface LocalResourceListPage extends LocalResourcePage {
  pagination: ResourcePageMeta
  summary: { resourceCount: number; hasAcquiredOrPublished: boolean; names: Array<{ id: string; name: string; category: string }> }
}
export function checkedLocalResourceListPage(value: unknown): LocalResourceListPage {
  const state = checkedLocalResourcePage(value) as LocalResourceListPage
  checkedResourcePageMeta(state.pagination, state.catalog.resources.length)
  if (!state.summary || !Number.isSafeInteger(state.summary.resourceCount) || state.summary.resourceCount < state.pagination.total
    || typeof state.summary.hasAcquiredOrPublished !== 'boolean' || !Array.isArray(state.summary.names)
    || state.summary.names.length !== state.summary.resourceCount || state.summary.names.some(item => !item || typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.category !== 'string')) throw new Error('资源库分页摘要无效')
  return state
}


export interface AcquisitionTarget { publicationId: string; version: string; localId: string | null; sourceKey: string | null; market?: { source: MarketSource; remoteId: string }; purpose?: 'restore-content'; resourceRevision?: string; sha256?: string; contentKey?: string; packageSha256?: string }
export interface RestoreContentTarget extends AcquisitionTarget { purpose: 'restore-content'; localId: string; sourceKey: string; resourceRevision: string; sha256: string }
export function checkedRestoreContentTarget(value: unknown): RestoreContentTarget {
  if (!record(value) || value.purpose !== 'restore-content' || Object.keys(value).some(key => !['localId','publicationId','purpose','resourceRevision','sha256','sourceKey','version','contentKey','packageSha256'].includes(key)) || !text(value.localId) || !text(value.publicationId) || !isResourceVersion(value.version) || !text(value.sourceKey) || !text(value.resourceRevision) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) || ['contentKey','packageSha256'].some(key => value[key] !== undefined && (typeof value[key] !== 'string' || !/^[a-f0-9]{64}$/.test(value[key])))) throw new Error('内容恢复目标无效，请重新读取卡片')
  return value as unknown as RestoreContentTarget
}
export interface AcquisitionConflict { id: string; name: string; category: string; localId: string; version: string; nextVersion: string; canCopy?: boolean; bundledMcp?: boolean; problemKind?: 'missing' | 'invalid'; problem?: string }
export interface LocalContentCheck { localId: string; resourceRevision: string; contentKey: string; changed: boolean; canCopy: boolean; actualDigest?: string; problemKind?: 'missing' | 'invalid'; problem?: string; recovery?: LocalResourceCard['recovery'] }
export function checkedLocalContentCheck(value: unknown, localId: string): LocalContentCheck {
  if (!record(value) || value.localId !== localId || !text(value.resourceRevision) || typeof value.contentKey !== 'string' || !/^[a-f0-9]{64}$/.test(value.contentKey) || typeof value.changed !== 'boolean' || typeof value.canCopy !== 'boolean' || value.problem !== undefined && !text(value.problem)) throw new Error('本机内容检查结果无效，请重新读取')
  if (value.recovery !== undefined) { if (!record(value.recovery) || checkedRestoreContentTarget(value.recovery.target).localId !== localId) throw new Error('本机内容恢复目标无效') }
  return value as unknown as LocalContentCheck
}
export interface AcquisitionBasis { channel: string; targets: AcquisitionTarget[]; conflicts: AcquisitionConflict[] }
export interface ConflictResolution { basis: AcquisitionBasis; choice: 'overwrite' | 'copy'; names?: Record<string, string> }
export type PendingSync = { state: 'known'; count: number } | { state: 'unavailable'; reason: string }
export interface AcquisitionFacts {
  contractVersion: 1; guard: 'acquisition-v1'; warnings: string[]; copies: Array<{ id: string; name: string }>
}
export type AcquisitionResult = AcquisitionFacts & (
  | { state: 'ok'; localId: string; version: string; acquired: Array<{ id: string; version: string }>; credentials: string[]; pendingSync: PendingSync; accountHistory: { state: 'recorded' | 'unconfirmed' | 'unchanged'; kind: 'shared' | 'published' | 'market' } }
  | { state: 'conflict'; basis: AcquisitionBasis; conflicts: AcquisitionConflict[]; conflict?: AcquisitionConflict; message: string }
  | { state: 'partial' | 'unconfirmed'; message: string; written: Array<{ id: string; version: string }> }
)
export type RestoreResult = { state: 'failed'; message: string } | AcquisitionResult
export interface SquareAcquisitionCard { defaultVersion?: string; versions: Record<string, { kind: 'obtain' | 'obtained' | 'blocked'; enabled: boolean; reason?: string }> }
export interface ResourceBrowseState { libraryUpgrade?: Extract<ConfigurationLibraryStatus, { state: 'legacy' }> }
export interface SquareAcquisitionPage extends ResourceBrowseState { contractVersion: 1; guard: 'acquisition-page-v1'; items: PublishedResource[]; cards: Record<string, SquareAcquisitionCard> }
export interface MarketEntry { id: string; skillId?: string; publisherId?: string; name: string; description?: string; version: string; publisher?: string; updatedAt?: string }
export type MarketList = { state: 'ok'; items: MarketEntry[]; page: number; pageSize: number; total: number } | { state: 'not-configured' | 'unauthenticated' | 'unavailable'; message: string }
export type MarketAcquisitionPage = ResourceBrowseState & { contractVersion: 1; guard: 'acquisition-page-v1' } & (
  | { state: 'ok'; items: Array<MarketEntry & { acquisition: { kind: 'subscribe' | 'check-update' | 'blocked'; enabled: boolean; localId?: string; recordedVersion?: string; reason?: string } }>; page: number; pageSize: number; total: number }
  | { state: 'not-configured' | 'unauthenticated' | 'unavailable'; message: string }
)
export function checkedAcquisitionResult(value: unknown): AcquisitionResult {
  const v = value as AcquisitionResult | undefined
  if (!v || v.contractVersion !== 1 || v.guard !== 'acquisition-v1' || !Array.isArray(v.warnings) || v.warnings.some(x => typeof x !== 'string') || !Array.isArray(v.copies) || v.copies.some(x => typeof x?.id !== 'string' || !x.id || typeof x.name !== 'string')) throw new Error('获取结果合同无效，结果尚未确认，请刷新核实')
  if (v.state === 'ok') {
    if (!v.localId || !isResourceVersion(v.version) || !Array.isArray(v.acquired) || !v.acquired.length || v.acquired.some(x => typeof x?.id !== 'string' || !isResourceVersion(x.version)) || !Array.isArray(v.credentials) || v.credentials.some(x => typeof x !== 'string') || !['recorded','unconfirmed','unchanged'].includes(v.accountHistory?.state) || !['shared','published','market'].includes(v.accountHistory?.kind) || !(v.pendingSync?.state === 'known' ? Number.isSafeInteger(v.pendingSync.count) && v.pendingSync.count >= 0 : v.pendingSync?.state === 'unavailable' && typeof v.pendingSync.reason === 'string' && !!v.pendingSync.reason)) throw new Error('获取完成事实无效，请刷新核实')
  } else if (v.state === 'conflict') {
    checkedConflictResolution({ basis: v.basis, choice: 'overwrite' })
    if (!Array.isArray(v.conflicts) || !v.conflicts.length || JSON.stringify(v.conflicts) !== JSON.stringify(v.basis.conflicts)) throw new Error('获取冲突事实无效')
  } else if (!['partial','unconfirmed'].includes(v.state) || typeof v.message !== 'string' || !v.message || !Array.isArray(v.written) || v.written.some(x => !x?.id || !isResourceVersion(x.version))) throw new Error('获取结果未能确认，请刷新核实')
  return v
}
export function checkedConflictResolution(value: unknown): ConflictResolution {
  const v = value as ConflictResolution | undefined
  if (!v || !['overwrite','copy'].includes(v.choice) || typeof v.basis?.channel !== 'string' || !v.basis.channel || !Array.isArray(v.basis.targets) || !v.basis.targets.length || v.basis.targets.length > 500 || !Array.isArray(v.basis.conflicts) || !v.basis.conflicts.length || v.basis.conflicts.some(x => !x?.id || !x.localId || typeof x.name !== 'string' || typeof x.category !== 'string' || !isResourceVersion(x.version) || !isResourceVersion(x.nextVersion)) || v.basis.targets.some(x => !x?.publicationId || !isResourceVersion(x.version) || !(x.localId === null && x.sourceKey === null || typeof x.localId === 'string' && !!x.localId && typeof x.sourceKey === 'string' && !!x.sourceKey)) || new Set(v.basis.targets.map(x => JSON.stringify([x.publicationId,x.version]))).size !== v.basis.targets.length || v.basis.conflicts.some(c => !v.basis.targets.some(t => t.localId === c.localId && t.version === c.nextVersion)) || v.names !== undefined && (!v.names || typeof v.names !== 'object' || Array.isArray(v.names) || Object.values(v.names).some(x => typeof x !== 'string'))) throw new Error('覆盖确认范围无效，请重新获取并确认')
  return v
}
export function checkedSquareAcquisitionPage(value: unknown): SquareAcquisitionPage {
  const v = value as SquareAcquisitionPage | undefined
  if (!v || v.contractVersion !== 1 || v.guard !== 'acquisition-page-v1' || !Array.isArray(v.items) || !v.cards || typeof v.cards !== 'object' || new Set(v.items.map(x => x?.id)).size !== v.items.length) throw new Error('资源广场页面合同不支持，请升级后重试')
  for (const item of v.items) {
    const card = v.cards[item?.id]
    if (!item?.id || !item.name || !isSharedResourceCategory(item.category) || !Array.isArray(item.versions) || !card?.versions || card.defaultVersion !== undefined && !item.versions.some(x => x.version === card.defaultVersion) || item.versions.some(x => !isResourceVersion(x.version) || !Array.isArray(x.credentialRefs) || !card.versions[x.version] || !['obtain','obtained','blocked'].includes(card.versions[x.version]!.kind) || typeof card.versions[x.version]!.enabled !== 'boolean' || card.versions[x.version]!.kind === 'blocked' && !card.versions[x.version]!.reason)) throw new Error('资源广场卡片事实无效')
  }
  return v
}
export function checkedMarketAcquisitionPage(value: unknown): MarketAcquisitionPage {
  const v = value as MarketAcquisitionPage | undefined
  if (!v || v.contractVersion !== 1 || v.guard !== 'acquisition-page-v1') throw new Error('企业市场页面合同不支持，请升级后重试')
  if (v.state !== 'ok') { if (!['not-configured','unauthenticated','unavailable'].includes(v.state) || typeof v.message !== 'string' || !v.message) throw new Error('企业市场状态无效'); return v }
  if (!Array.isArray(v.items) || !Number.isSafeInteger(v.page) || v.page < 1 || !Number.isSafeInteger(v.pageSize) || v.pageSize < 1 || !Number.isSafeInteger(v.total) || v.total < 0 || v.items.some(x => !x?.id || !x.name || !isResourceVersion(x.version) || !x.acquisition || !['subscribe','check-update','blocked'].includes(x.acquisition.kind) || typeof x.acquisition.enabled !== 'boolean' || x.acquisition.kind === 'check-update' && (!x.acquisition.localId || !isResourceVersion(x.acquisition.recordedVersion)) || x.acquisition.kind === 'blocked' && !x.acquisition.reason)) throw new Error('企业市场卡片事实无效')
  return v
}

export type LocalCopyResult = { state: 'completed' | 'partial'; resource: SharedConfigurationResource; catalog: ConfigurationCatalog; warnings: string[] }
export type ReviewedPublishTarget = ({ kind: 'existing'; id: string } | { kind: 'new' }) & { owner: ResourceOwner; visibility: ResourceVisibility }
export type PublishTarget = ReviewedPublishTarget | { kind: 'existing'; id: string }
export function isReviewedPublishTarget(value: unknown): value is ReviewedPublishTarget {
  const target = value as ReviewedPublishTarget | undefined
  if (!target || !(target.kind === 'new' || target.kind === 'existing' && text(target.id))) return false
  const { owner, visibility } = target
  return (owner?.kind === 'personal' && text(owner.subject) || owner?.kind === 'group' && text(owner.groupId))
    && (visibility?.kind === 'private' || visibility?.kind === 'public' || visibility?.kind === 'group' && text(visibility.groupId))
}
export function publishTargetKey(target: ReviewedPublishTarget): string {
  const { owner, visibility } = target
  return JSON.stringify([target.kind === 'existing' ? target.id : null, owner.kind, owner.kind === 'personal' ? owner.subject : owner.groupId,
    visibility.kind, visibility.kind === 'group' ? visibility.groupId : null])
}
import type { SkillFileSelection, SkillFileView } from './skill-file-contract.js'
export type PublishSource = Pick<SharedConfigurationResource, 'id' | 'name' | 'category' | 'toolType' | 'revision'> & { sourceDirectory?: string }
export const publishPreviewChunkBytes = 32 * 1024
export interface PublishReviewPackage { definition: ResourcePackage['definition']; dependencies: ResourcePackage['dependencies']; files: Array<{ path: string; sha256: string; bytes: number; executable?: boolean }> }
export type PublishPreparation =
  | { state: 'choose-source'; publicationId: string; identity: ClientRequestIdentity; sources: PublishSource[] }
  | { state: 'options'; source: PublishSource; identity: ClientRequestIdentity; sourceNote: string; targets: Array<{ publication: PublishedResource; allowed: boolean; reason?: string; needsCopy: boolean }>; owners: PublishOwnerChoice[]; groups: Array<{ id: string; name: string }>; newNeedsCopy: boolean }
  | { state: 'selection'; identity: ClientRequestIdentity; view: SkillFileView }
  | { state: 'content'; selection?: SkillFileSelection; source: PublishSource; identity: ClientRequestIdentity; target: ReviewedPublishTarget; review: PublishReviewPackage; omittedFields?: string[]; packageSha256: string; sourceFingerprint: string; needsCopy: boolean; comparison: { state: 'same' | 'different' | 'no-version'; version?: string; sha256?: string; withdrawn?: boolean; previous?: PublishReviewPackage } }
  | { state: 'file'; identity: ClientRequestIdentity; packageSha256: string; side: 'current' | 'previous'; path: string; sha256: string; offset: number; totalBytes: number; content: string }
export type PublishReceipt = { state: 'published'; publication: PublishedResource; version: string; localId: string; publishedLocalId?: string; createdCopy?: { id: string; name: string; state: 'completed' | 'partial' }; localLink: 'recorded' | 'failed'; accountHistory: 'recorded' | 'failed'; warnings: string[] }
  | { state: 'unconfirmed'; publicationId?: string; version: string; localId: string; message: string; warnings: string[] }
  | { state: 'draft-created'; publicationId: string; version: string; localId: string; message: string; warnings: string[] }
export interface PublishPrepareInput { action: 'publish.prepare'; stage: 'options' | 'selection' | 'content' | 'file'; selection?: SkillFileSelection; localId?: string; publicationId?: string; target?: PublishTarget; identity?: ClientRequestIdentity; reviewedPackageSha256?: string; filePath?: string; fileSha256?: string; fileSide?: 'current' | 'previous'; offset?: number; previousVersion?: string; previousSha256?: string }
export interface PublishRecoveryInput { action: 'publish.reconcile' | 'publish.end-recovery'; operationId: string; confirmEnd?: true }
export interface LocalPublishInput { selection?: SkillFileSelection; action: 'version.publish'; localId: string; target: PublishTarget; version: string; reviewedPackageSha256: string; sourceFingerprint: string; createCopy: boolean; identity: ClientRequestIdentity; note?: string }
export function copyNameError(name: unknown, skillPackage: boolean): string | undefined {
  if (typeof name !== 'string' || !name || name.length > 160 || name.includes('\0')) return '本地副本名称无效'
  if (skillPackage && (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64)) return 'Skill 副本名称需为小写字母、数字和单横线，最多64字符'
}
export function checkedLocalCopyResult(value: unknown): LocalCopyResult {
  const v = value as LocalCopyResult | undefined
  if (!v || !['completed', 'partial'].includes(v.state) || !v.resource?.id || !v.catalog?.resources?.some(item => item.id === v.resource.id) || !Array.isArray(v.warnings) || v.warnings.some(item => typeof item !== 'string') || v.state === 'partial' && !v.warnings.length) throw new Error('副本保存结果未确认，请刷新核实；本次不继续后续操作')
  return v
}
export function checkedPublishPreparation(value: unknown): PublishPreparation {
  const v = value as PublishPreparation | undefined
  if (!v || !v.identity || v.identity.contractVersion !== 1 || !v.identity.subject || !/^sha256:[a-f0-9]{64}$/.test(v.identity.serviceBindingId)) throw new Error('发布准备回复无效')
  if (v.state === 'choose-source' && typeof v.publicationId === 'string' && Array.isArray(v.sources) && v.sources.every(item => item?.id && item.name)) return v
  if (v.state === 'options' && v.source?.id && Array.isArray(v.targets) && v.targets.every(item => item.publication?.id && typeof item.allowed === 'boolean' && typeof item.needsCopy === 'boolean' && (item.allowed || typeof item.reason === 'string')) && Array.isArray(v.owners) && Array.isArray(v.groups) && typeof v.newNeedsCopy === 'boolean' && typeof v.sourceNote === 'string') return v
  if (v.state === 'selection' && v.view?.operationId && v.view.model?.purpose?.kind === 'publish' && Array.isArray(v.view.model.choices) && Array.isArray(v.view.selected)) return v
  if (v.state === 'content' && (v.source?.category !== 'skill' || v.selection?.operationId && v.selection.key && Array.isArray(v.selection.paths)) && v.source?.id && isReviewedPublishTarget(v.target) && reviewMetadata(v.review) && /^[a-f0-9]{64}$/.test(v.packageSha256) && /^[a-f0-9]{64}$/.test(v.sourceFingerprint) && typeof v.needsCopy === 'boolean' && ['same', 'different', 'no-version'].includes(v.comparison?.state)
    && (v.omittedFields === undefined || Array.isArray(v.omittedFields) && v.omittedFields.length > 0 && v.omittedFields.every(field => typeof field === 'string' && /^[A-Za-z_][A-Za-z0-9_.]*$/.test(field)) && new Set(v.omittedFields).size === v.omittedFields.length)) {
    const comparison = v.comparison
    if (comparison?.state === 'no-version' ? comparison.previous === undefined && comparison.version === undefined && comparison.sha256 === undefined && comparison.withdrawn === undefined : ['same', 'different'].includes(comparison?.state) && isResourceVersion(comparison.version) && /^[a-f0-9]{64}$/.test(comparison.sha256 ?? '') && typeof comparison.withdrawn === 'boolean' && reviewMetadata(comparison.previous)) return v
  }
  if (v.state === 'file' && /^[a-f0-9]{64}$/.test(v.packageSha256) && ['current', 'previous'].includes(v.side) && text(v.path) && /^[a-f0-9]{64}$/.test(v.sha256) && Number.isSafeInteger(v.offset) && v.offset >= 0 && Number.isSafeInteger(v.totalBytes) && v.totalBytes >= v.offset && typeof v.content === 'string' && v.content.length <= Math.ceil(publishPreviewChunkBytes / 3) * 4 && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(v.content) && v.content.length / 4 * 3 - (v.content.endsWith('==') ? 2 : v.content.endsWith('=') ? 1 : 0) === Math.min(publishPreviewChunkBytes, v.totalBytes - v.offset)) return v
  throw new Error('发布准备回复缺少必要业务事实，请检查组件版本')
}
function reviewMetadata(value: PublishReviewPackage | undefined): boolean {
  return !!value && !!value.definition && isSharedResourceCategory(value.definition.category) && text(value.definition.name) && !!value.definition.payload && Array.isArray(value.dependencies) && value.dependencies.length <= 32 && value.dependencies.every(item => item && text(item.resourceId) && isResourceVersion(item.version)) && Array.isArray(value.files) && value.files.length <= 20_000 && new Set(value.files.map(file => file?.path)).size === value.files.length && value.files.every(file => file && Object.keys(file).every(key => ['path', 'sha256', 'bytes', 'executable'].includes(key)) && text(file.path) && /^[a-f0-9]{64}$/.test(file.sha256) && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && (file.executable === undefined || typeof file.executable === 'boolean'))
}
export function checkedPublishReceipt(value: unknown): PublishReceipt {
  const v = value as PublishReceipt | undefined
  if (!v || !isResourceVersion(v.version) || !v.localId || !Array.isArray(v.warnings) || v.warnings.some(item => typeof item !== 'string')) throw new Error('发布结果未确认，请先到我的发布核实，不要直接重复发布')
  if (v.state === 'unconfirmed' && (v.publicationId === undefined || typeof v.publicationId === 'string' && v.publicationId.length > 0) && typeof v.message === 'string' && v.message) return v
  if (v.state === 'draft-created' && typeof v.publicationId === 'string' && v.publicationId && typeof v.message === 'string' && v.message) return v
  if (v.state !== 'published' || !v.publication?.id || !['recorded', 'failed'].includes(v.localLink) || !['recorded', 'failed'].includes(v.accountHistory)) throw new Error('发布结果未确认，请先到我的发布核实，不要直接重复发布')
  if (v.publishedLocalId !== undefined && (!v.publishedLocalId || v.localLink !== 'recorded') || v.createdCopy !== undefined && (!v.createdCopy.id || !v.createdCopy.name || !['completed', 'partial'].includes(v.createdCopy.state))) throw new Error('发布副本回执无效，请刷新核实')
  return v
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
export const isResourceVersion = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
export const isResourceId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value)
export type AccountCleanup = { mode: 'current-account' } | { mode: 'skip'; reason: string }
export function checkedPublication(value: unknown): PublishedResource {
  if (!record(value) || !isResourceId(value.id) || !text(value.name) || !isSharedResourceCategory(value.category)
    || !(value.toolType === null || text(value.toolType)) || !record(value.owner) || !(value.owner.kind === 'personal' && text(value.owner.subject) || value.owner.kind === 'group' && text(value.owner.groupId))
    || !record(value.visibility) || !(['private', 'public'].includes(String(value.visibility.kind)) || value.visibility.kind === 'group' && text(value.visibility.groupId))
    || Object.keys(value.owner).sort().join(',') !== (value.owner.kind === 'personal' ? 'kind,subject' : 'groupId,kind')
    || Object.keys(value.visibility).sort().join(',') !== (value.visibility.kind === 'group' ? 'groupId,kind' : 'kind')
    || !['draft', 'published', 'withdrawn'].includes(String(value.status)) || !text(value.createdAt) || !Array.isArray(value.versions)
    || value.withdrawnImplicitly !== undefined && (value.withdrawnImplicitly !== true || value.status !== 'withdrawn')
    || value.versions.some(v => !record(v) || v.skillPathVersion !== undefined && (value.category !== 'skill' || v.skillPathVersion !== 2) || !isResourceVersion(v.version) || !text(v.sha256) || !/^[a-f0-9]{64}$/.test(v.sha256) || !Number.isSafeInteger(v.bytes) || Number(v.bytes) < 0 || !Array.isArray(v.credentialRefs) || !v.credentialRefs.every(text) || !text(v.createdAt) || v.withdrawn !== undefined && v.withdrawn !== true || v.withdrawnAt !== undefined && !text(v.withdrawnAt))
    || new Set(value.versions.map(v => v.version)).size !== value.versions.length
    || value.status === 'draft' && value.versions.length > 0
    || value.status === 'published' && value.versions.every(v => v.withdrawn === true)
    || value.withdrawnImplicitly === true && (!value.versions.length || value.versions.some(v => v.withdrawn !== true))) throw new Error('发布物回复无效，结果尚未确认')
  return value as unknown as PublishedResource
}
export function checkedRemovalResult(value: unknown, localId: string): ConfigurationCatalog & { warnings?: string[] } {
  if (!record(value) || !text(value.revision) || !Array.isArray(value.resources) || !Array.isArray(value.applications)
    || value.resources.some(resource => !record(resource) || !text(resource.id) || resource.id === localId)
    || value.applications.some(link => !record(link) || !text(link.resourceId) || link.resourceId === localId)
    || value.warnings !== undefined && (!Array.isArray(value.warnings) || !value.warnings.every(text))) throw new Error('移除结果无效，结果尚未确认，请刷新核实')
  return value as unknown as ConfigurationCatalog & { warnings?: string[] }
}
export function checkedUpdateBasis(value: unknown): UpdateBasis {
  if (!record(value) || Object.keys(value).sort().join(',') !== 'localId,recordedVersion,sourceKey,targetVersion' || !text(value.localId) || (!text(value.sourceKey) || value.sourceKey.length > 1024) || !isResourceVersion(value.recordedVersion) || !isResourceVersion(value.targetVersion)) throw new Error('更新上下文无效，请重新检查更新')
  return value as unknown as UpdateBasis
}
export function checkedUpdateCheck(value: unknown): UpdateCheck {
  if (!record(value)) throw new Error('检查更新回复无效，请检查插件版本')
  if (['unsupported', 'blocked', 'source-unavailable', 'no-version'].includes(String(value.state)) && text(value.message)) return value as UpdateCheck
  if (!isResourceVersion(value.recordedVersion) || !isResourceVersion(value.targetVersion)) throw new Error('检查更新版本无效')
  if (value.state === 'same' && value.recordedVersion === value.targetVersion) return value as UpdateCheck
  if (value.state === 'available' && value.recordedVersion !== value.targetVersion && typeof value.recordedVersionVisible === 'boolean' && (value.publishedBy === undefined || text(value.publishedBy)) && record(value.next)) {
    const next = value.next, basis = checkedUpdateBasis(next.updateBasis)
    if (next.version === basis.targetVersion && value.targetVersion === basis.targetVersion && value.recordedVersion === basis.recordedVersion && (next.action === 'resource.obtain' && text(next.id) || next.action === 'resource.subscribe' && text(next.remoteId) && (next.kind === 'skill' && text(next.skillId) || next.kind === 'mcp' && text(next.publisherId)))) return value as UpdateCheck
  }
  throw new Error('检查更新回复无效，请检查插件版本')
}
export function checkedLocalResourcePage(value: unknown): LocalResourcePage {
  if (!record(value) || !record(value.catalog) || !Array.isArray(value.catalog.resources) || !Array.isArray(value.catalog.applications) || !['acquired', 'derived', 'published', 'subscriptions', 'missing', 'applied'].every(key => Array.isArray(value[key])) || !record(value.cards) || !record(value.applicationView) || !record(value.applicationView.resources) || !record(value.applicationView.applications)) throw new Error('资源卡片状态缺失，请检查插件版本')
  for (const resource of value.catalog.resources) {
    const card = record(resource) ? value.cards[String(resource.id)] : undefined
    if (!record(card) || card.localId !== resource.id || !['market', 'square', 'copy', 'collected', 'local'].includes(String(card.source)) || typeof card.missing !== 'boolean' || !Number.isInteger(card.applicationCount) || Number(card.applicationCount) < 0 || !Number.isInteger(card.pendingCount) || Number(card.pendingCount) < 0 || !record(card.applicationVersions) || !record(card.actions) || !['unshare', 'remove'].includes(String(card.removalOperation))) throw new Error('资源卡片状态无效，请检查插件版本')
    if (card.recovery !== undefined) {
      if (!record(card.recovery)) throw new Error('资源恢复目标缺失，请检查插件版本')
      const target = checkedRestoreContentTarget(card.recovery.target)
      if (target.localId !== resource.id || target.publicationId !== card.recovery.publicationId || target.version !== card.recovery.version) throw new Error('资源恢复目标与卡片不符')
    }
    for (const action of ['apply', 'checkUpdate', 'copy', 'edit', 'remove', 'publish']) {
      const entry = card.actions[action]
      if (!record(entry) || typeof entry.visible !== 'boolean' || typeof entry.enabled !== 'boolean' || entry.visible && !entry.enabled && !text(entry.reason)) throw new Error('资源操作资格缺失，请检查插件版本')
    }
  }
  return value as unknown as LocalResourcePage
}

export interface ApplicationRecordRequest { target: string; version: string }
export type LocalApplyResult = ResourceApplyResult & { applicationRecord?: { status: 'recorded' } | { status: 'failed'; message: string } }
export function checkedApplicationRecordRequest(value: unknown): ApplicationRecordRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('无效应用版本登记')
  const record = value as Record<string, unknown>
  if (Object.keys(record).sort().join(',') !== 'target,version' || typeof record.target !== 'string' || !record.target || record.target.length > 256
    || typeof record.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.version)) throw new Error('无效应用版本登记')
  return record as unknown as ApplicationRecordRequest
}
export function checkedLocalApplyResult(value: unknown, expectsRecord: boolean): LocalApplyResult {
  const result = checkedResourceApplyResult(value) as LocalApplyResult
  const record = result.applicationRecord
  if ('overwrite' in result) {
    if (record !== undefined) throw new Error('待确认应用不能包含版本登记结果')
  } else if (expectsRecord || record !== undefined) {
    if (!record || typeof record !== 'object' || !['recorded', 'failed'].includes(record.status)
      || record.status === 'failed' && (typeof record.message !== 'string' || !record.message)) throw new Error('资源已应用，但版本登记结果未确认，请核对实际状态')
  }
  return result
}

export interface CascadeUnapplyStep {
  target: string
  nativeId: string
  mcpBindingId?: string
  expectedPlanKey?: string
  owner?: { adapterId: string; instanceId: string; environment: 'local' }
  allowUnreachable?: true
  confirmModified?: true
  confirmHandover?: true
}

export interface CascadeUnappliedEntry {
  target: string
  nativeId: string
  effects: UnapplyEffect[]
  rescued?: true
}

export interface McpInstallationView {
  state: 'current' | 'history' | 'retained' | 'deleting'
  agents: string[]
  canReinstall: boolean
  id: string
  resourceId: string
  name: string
  generation: string
  directory: string
  digest: string
  blocked: boolean
  reason: string
  expectedKey: string
}
export type McpRemovalChoice = { plan: NonNullable<ResourceRemovalPlan['mcp']>; deleteIds: string[] }
export const mcpCopyNotice = '将复制资源原件及配置，不包含运行目录中的本地修改和运行数据。'
export const mcpDeletionNotice = '将删除这份 MCP 程序文件。如有手工复制配置添加到其他工具，删除后相关连接可能失效。\n上述目录内的本机修改、配置和运行数据也会一并删除，请先自行保存需要的内容，并停止使用它的 Agent、工具和进程。Teams 无法核实所有外部使用。程序在这些目录之外保存的文件和数据不会删除。'
export interface RemoveCascadeInput {
  action: 'local.remove-cascade'
  mcpRemoval?: McpRemovalChoice
  localId: string
  expectedRevision: string
  expectedResourceRevision: string
  expectedContentKey?: string
  applications: CascadeUnapplyStep[]
  accountCleanup: AccountCleanup
}

export type RemoveCascadeResult =
  | {
      removed: true
      state: 'removed'
      unapplied: CascadeUnappliedEntry[]
      currentRevision: string
      catalog: ConfigurationCatalog
      warnings?: string[]
    }
  | {
      removed: false
      retained?: Array<{ target: string; nativeId: string; result: Exclude<UnapplyResult, UnapplyCompleted> }>
      warnings?: string[]
      state: 'unapply-blocked'
      unapplied: CascadeUnappliedEntry[]
      remaining: CascadeUnapplyStep[]
      currentRevision: string
      blocked: { target: string; nativeId: string; result: Exclude<UnapplyResult, UnapplyCompleted> }
    }
  | {
      removed: false
      retained?: Array<{ target: string; nativeId: string; result: Exclude<UnapplyResult, UnapplyCompleted> }>
      warnings?: string[]
      state: 'partial-failure'
      unapplied: CascadeUnappliedEntry[]
      remaining: CascadeUnapplyStep[]
      currentRevision: string
      stage: 'unapply' | 'remove'
      error: string
      failed?: { target: string; nativeId: string; result?: Exclude<UnapplyResult, UnapplyCompleted> }
    }

export function checkedRemoveCascadeResult(value: unknown, localId: string): RemoveCascadeResult {
  if (!record(value) || typeof value.removed !== 'boolean' || !text(value.currentRevision) || !Array.isArray(value.unapplied)
    || value.warnings !== undefined && (!Array.isArray(value.warnings) || !value.warnings.every(text))) {
    throw new Error('级联移除结果无效，结果尚未确认，请刷新核实')
  }
  if (value.removed === true) {
    if (value.state !== 'removed' || !record(value.catalog)) throw new Error('级联移除结果无效，结果尚未确认，请刷新核实')
    checkedRemovalResult({ ...value.catalog, ...(value.warnings !== undefined ? { warnings: value.warnings } : {}) }, localId)
    return value as unknown as RemoveCascadeResult
  }
  if (value.retained !== undefined && (!Array.isArray(value.retained) || value.retained.some(row =>
    !record(row) || !text(row.target) || !text(row.nativeId) || !record(row.result) || row.result.binding !== 'retained'
    || !['plan-changed', 'confirmation-required', 'failed'].includes(String(row.result.status)) || !Array.isArray(row.result.effects)))) {
    throw new Error('级联取消明细无效，请刷新核实')
  }
  if (!Array.isArray(value.remaining)) throw new Error('级联移除结果无效，结果尚未确认，请刷新核实')
  if (value.state === 'unapply-blocked') {
    if (!record(value.blocked) || !text(value.blocked.target) || !text(value.blocked.nativeId) || !record(value.blocked.result)) {
      throw new Error('级联移除阻塞结果无效，请刷新核实')
    }
    return value as unknown as RemoveCascadeResult
  }
  if (value.state === 'partial-failure') {
    if (!['unapply', 'remove'].includes(String(value.stage)) || !text(value.error)) {
      throw new Error('级联移除部分失败结果无效，请刷新核实')
    }
    return value as unknown as RemoveCascadeResult
  }
  throw new Error('级联移除结果无效，结果尚未确认，请刷新核实')
}
