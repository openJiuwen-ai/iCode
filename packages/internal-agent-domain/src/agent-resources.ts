// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

export type { PreparedWorkSkill, PrepareWorkSkillRequest } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { ConfigurationDefinition, ResourceCategory } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

export interface ResourcePageQuery { page: number; pageSize: number; keyword?: string; category?: string }
export interface CatalogPageQuery extends ResourcePageQuery { toolType?: string; groupId?: string; scope?: 'private' | 'group' | 'public'; sort?: 'recent' | 'name' }
export interface ResourcePageMeta { page: number; pageSize: number; total: number }
export interface ResourcePage<T> { items: T[]; pagination: ResourcePageMeta }
export interface CatalogUpdateRequest { action: 'catalog.check-update'; publicationId: string; recordedVersion: string }
export type CatalogUpdateResult = Pick<CatalogUpdateRequest, 'publicationId' | 'recordedVersion'> & (
  | { state: 'unavailable' }
  | (Pick<PublishedResource, 'category' | 'toolType'> & (
    | { state: 'no-version' }
    | { state: 'ready'; recordedVersionVisible: boolean; candidate: Pick<ResourceVersion, 'version' | 'sha256' | 'bytes' | 'publishedBy'> }
  ))
)

export const sharedResourceCategories = ['agent', 'model', 'skill', 'mcp', 'plugin'] as const
export function isSharedResourceCategory(value: unknown): value is typeof sharedResourceCategories[number] {
  return sharedResourceCategories.some(category => category === value)
}

export type ResourceOwner = { kind: 'personal'; subject: string } | { kind: 'group'; groupId: string }
export type ResourceVisibility = { kind: 'private' } | { kind: 'group'; groupId: string } | { kind: 'public' }
export interface ResourceFile { path: string; content: string; sha256: string; executable?: boolean }
export interface ResourcePackage { definition: ConfigurationDefinition; files: ResourceFile[]; dependencies: Array<{ resourceId: string; version: string }> }
export interface ResourceVersion { skillPathVersion?: 2; mcpDistributionVersion?: 1; version: string; sha256: string; bytes: number; objectKey?: string; credentialRefs: string[]; createdAt: string; note?: string; dependencyCount?: number; withdrawn?: boolean; withdrawnAt?: string; publishedBy?: string }
export interface PublishFile { path: string; sha256: string; executable?: boolean }
export interface PublishManifest { definition: ConfigurationDefinition; files: PublishFile[]; dependencies: Array<{ resourceId: string; version: string }>; objectKey: string; packageSha256: string; packageBytes: number }
export interface PublishedResource { id: string; owner: ResourceOwner; visibility: ResourceVisibility; name: string; description?: string; category: ResourceCategory; toolType: string | null; status: 'draft' | 'published' | 'withdrawn'; versions: ResourceVersion[]; createdAt: string; withdrawnImplicitly?: boolean; subscriberCount?: number }
export function packageObjectKey(packageSha256: string): string { return `skills/${packageSha256.slice(0, 2)}/${packageSha256}` }
export const clientPackageMaximumBytes = 256 * 1024 * 1024
export function publishObjectKey(packageSha256: string, nonce: string): string { return `${packageObjectKey(packageSha256)}-${nonce}` }
export function releaseClaimsObjectKey(release: { objectKey?: string; sha256: string }, key: string): boolean {
  return release.objectKey === key || packageObjectKey(release.sha256) === key
}
export interface PublishOwnerChoice { owner: ResourceOwner; label: string; visibilities: ResourceVisibility[] }
export interface PublishOptions { skillPathVersion?: 2; mcpDistributionVersion?: 1; publications: PublishedResource[]; owners: PublishOwnerChoice[]; groups: Array<{ id: string; name: string }> }
export type PublicationChange = (
  | { action: 'resource.visibility'; id: string; visibility: ResourceVisibility }
  | { action: 'resource.owner'; id: string; owner: ResourceOwner }
  | { action: 'resource.ownership'; id: string; owner: ResourceOwner; visibility: ResourceVisibility }
  | { action: 'resource.withdraw'; id: string }
  | { action: 'resource.relist'; id: string }
  | { action: 'version.withdraw'; id: string; version: string }
  | { action: 'version.relist'; id: string; version: string }
) & { expectedManagementRevision?: string }
export type PublicationEffect =
  | { kind: 'withdraw-resource' }
  | { kind: 'withdraw-version'; version: string; resourceWillWithdraw: boolean }
  | { kind: 'relist-version'; version: string }
  | { kind: 'relist-resource'; mode: 'manual' | 'implicit'; restoreVersion?: string; remainingWithdrawn: number; status: 'draft' | 'published' }
export interface PublicationAction { visible: boolean; enabled: boolean; reason?: string; effect?: PublicationEffect }
export interface PublicationOwnershipChoice {
  key: string; owner: ResourceOwner; label: string; defaultScopeKey: string
  scopes: Array<{ key: string; visibility: ResourceVisibility; label: string }>
}
export interface PublicationManagementCard {
  publication: PublishedResource
  managementRevision: string
  stateReason?: string
  versionNotice?: string
  actions: Record<'retryPublish' | 'history' | 'ownership' | 'withdraw' | 'relist', PublicationAction>
  versions: Record<string, { withdraw: PublicationAction; relist: PublicationAction }>
  ownership: { ownerKey: string; scopeKey: string; blockedOwnerKeys: Record<string, string>; blockedScopeKeys: Record<string, string> }
}
export interface PublicationManagementPage { contractVersion: 1; guard: 'management-revision-v1'; owners: PublicationOwnershipChoice[]; cards: PublicationManagementCard[] }
export function checkedPublicationManagementPage(value: unknown): PublicationManagementPage {
  const object = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)
  const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0
  const owner = (v: unknown) => object(v) && (v.kind === 'personal' && text(v.subject) || v.kind === 'group' && text(v.groupId))
  const visibility = (v: unknown) => object(v) && (v.kind === 'private' || v.kind === 'public' || v.kind === 'group' && text(v.groupId))
  const reasonMap = (v: unknown) => object(v) && Object.entries(v).every(([key, reason]) => text(key) && text(reason))
  const effect = (v: unknown): boolean => object(v) && (v.kind === 'withdraw-resource'
    || v.kind === 'withdraw-version' && text(v.version) && typeof v.resourceWillWithdraw === 'boolean'
    || v.kind === 'relist-version' && text(v.version)
    || v.kind === 'relist-resource' && ['manual', 'implicit'].includes(v.mode) && ['draft', 'published'].includes(v.status) && Number.isSafeInteger(v.remainingWithdrawn) && v.remainingWithdrawn >= 0 && (v.mode === 'manual' && v.restoreVersion === undefined || v.mode === 'implicit' && text(v.restoreVersion)))
  const action = (v: unknown): boolean => object(v) && typeof v.visible === 'boolean' && typeof v.enabled === 'boolean' && (!v.visible || v.enabled || text(v.reason)) && (v.effect === undefined || effect(v.effect))
  if (!object(value) || value.contractVersion !== 1 || value.guard !== 'management-revision-v1' || !Array.isArray(value.owners) || !Array.isArray(value.cards)) throw new Error('发布管理视图合同不支持，请升级服务端后重新读取')
  const keys = new Set<string>(), scopes = new Set<string>()
  for (const entry of value.owners) {
    if (!object(entry) || !text(entry.key) || keys.has(entry.key) || !owner(entry.owner) || !text(entry.label) || !text(entry.defaultScopeKey) || !Array.isArray(entry.scopes) || !entry.scopes.length) throw new Error('发布归属选项无效')
    keys.add(entry.key)
    const own = new Set<string>()
    for (const scope of entry.scopes) {
      if (!object(scope) || !text(scope.key) || own.has(scope.key) || !visibility(scope.visibility) || !text(scope.label)) throw new Error('发布共享范围选项无效')
      own.add(scope.key); scopes.add(scope.key)
    }
    if (!own.has(entry.defaultScopeKey)) throw new Error('发布默认范围缺失')
  }
  const ids = new Set<string>()
  for (const card of value.cards) {
    if (!object(card) || !object(card.publication)) throw new Error('发布卡片缺失')
    const p = card.publication
    if (!text(p.id) || ids.has(p.id) || !text(p.name) || !isSharedResourceCategory(p.category) || !(p.toolType === null || text(p.toolType)) || !owner(p.owner) || !visibility(p.visibility) || !['draft', 'published', 'withdrawn'].includes(p.status) || !text(p.createdAt) || !Array.isArray(p.versions) || !/^v1:[a-f0-9]{64}$/.test(card.managementRevision) || !object(card.actions) || !object(card.versions) || !object(card.ownership) || !text(card.ownership.ownerKey) || !text(card.ownership.scopeKey) || !reasonMap(card.ownership.blockedOwnerKeys) || !reasonMap(card.ownership.blockedScopeKeys) || card.stateReason !== undefined && !text(card.stateReason) || card.versionNotice !== undefined && !text(card.versionNotice)) throw new Error('发布卡片管理状态无效')
    ids.add(p.id)
    if (p.description !== undefined && typeof p.description !== 'string' || p.withdrawnImplicitly !== undefined && typeof p.withdrawnImplicitly !== 'boolean' || p.subscriberCount !== undefined && (!Number.isSafeInteger(p.subscriberCount) || p.subscriberCount < 0)) throw new Error('发布卡片字段无效')
    if (Object.keys(card.ownership.blockedOwnerKeys).some(key => !keys.has(key)) || Object.keys(card.ownership.blockedScopeKeys).some(key => !scopes.has(key))) throw new Error('发布禁用选项不在合同内')
    for (const key of ['retryPublish', 'history', 'ownership', 'withdraw', 'relist']) if (!action(card.actions[key])) throw new Error('发布操作资格缺失')
    if (card.actions.ownership.enabled && !keys.has(card.ownership.ownerKey)) throw new Error('当前发布归属选项缺失')
    if (card.actions.withdraw.enabled && card.actions.withdraw.effect?.kind !== 'withdraw-resource' || card.actions.relist.enabled && card.actions.relist.effect?.kind !== 'relist-resource') throw new Error('发布操作后果缺失')
    const versions = new Set<string>()
    for (const release of p.versions) {
      if (!object(release) || !text(release.version) || versions.has(release.version) || !/^[a-f0-9]{64}$/.test(release.sha256) || !Number.isSafeInteger(release.bytes) || release.bytes < 0 || !Array.isArray(release.credentialRefs) || !release.credentialRefs.every(text) || !text(release.createdAt) || release.withdrawn !== undefined && typeof release.withdrawn !== 'boolean' || release.withdrawnAt !== undefined && !text(release.withdrawnAt)) throw new Error('发布版本字段无效')
      versions.add(release.version)
      if (release.note !== undefined && typeof release.note !== 'string' || release.publishedBy !== undefined && !text(release.publishedBy) || release.objectKey !== undefined && !text(release.objectKey) || release.dependencyCount !== undefined && (!Number.isSafeInteger(release.dependencyCount) || release.dependencyCount < 0)) throw new Error('发布版本可选字段无效')
      const actions = card.versions[release.version]
      if (!object(actions) || !action(actions.withdraw) || !action(actions.relist)) throw new Error('发布版本操作资格缺失')
      for (const [name, kind] of [['withdraw', 'withdraw-version'], ['relist', 'relist-version']]) if (actions[name].enabled && (actions[name].effect?.kind !== kind || actions[name].effect.version !== release.version)) throw new Error('发布版本操作后果无效')
    }
    if (Object.keys(card.versions).length !== versions.size) throw new Error('发布版本操作与版本列表不符')
  }
  return value as unknown as PublicationManagementPage
}
export type ReviewedPublication = Pick<PublishedResource, 'id' | 'owner' | 'visibility'>
type PublicationAddress = { reviewedTarget: ReviewedPublication; id?: never } | { id: string; reviewedTarget?: never }
export type ResourceCommand =
  | CatalogUpdateRequest
  | { action: 'catalog.list'; view?: 'acquisition' }
  | { action: 'catalog.page'; query: CatalogPageQuery }
  | { action: 'catalog.owners'; ids: string[] }
  | { action: 'publication.page'; query: ResourcePageQuery }
  | { action: 'publication.detail'; id: string }
  | { action: 'resource.detail'; id: string }
  | { action: 'publication.list'; view?: 'management' }
  | { action: 'publication.publish-options' }
  | { action: 'resource.get' | 'resource.launch-get'; id: string; version: string; contractVersion: 2; skillPathVersion?: 2; mcpDistributionVersion?: 1 }
  | { action: 'resource.create'; owner: ResourceOwner; visibility: ResourceVisibility; name: string; category: ResourceCategory; toolType: string | null; expectAbsent?: true }
  | PublicationChange
  | ({ action: 'version.publish'; version: string; manifest: PublishManifest; uploadToken?: string; note?: string } & PublicationAddress)
  | ({ action: 'version.publish.ticket'; version: string; manifest: PublishManifest; contentMd5Base64?: string } & PublicationAddress)
  | { action: 'version.publish.abort'; id: string; version: string; objectKey: string; uploadToken: string }
  | { action: 'acquisition.record'; kind: 'shared'; publicationId: string; version: string; name: string; category: ResourceCategory }
  | { action: 'acquisition.record'; kind: 'published'; publicationId: string; version: string; name: string; category: ResourceCategory }
  | { action: 'acquisition.record'; kind: 'market'; source: 'mcp-market' | 'skill-market'; remoteId: string; skillId?: string; publisherId?: string; version: string; name: string; category: ResourceCategory }
  | { action: 'acquisition.list'; view?: 'restore'; key?: string }
  | { action: 'acquisition.remove-if-current'; key: string; expectedAcquisitionRevision: string }
  | { action: 'acquisition.remove'; kind: 'shared'; publicationId: string }
  | { action: 'acquisition.remove'; kind: 'published'; publicationId: string }
  | { action: 'acquisition.remove'; kind: 'market'; source: 'mcp-market' | 'skill-market'; remoteId: string }

export interface UploadTicketTransport {
  key: string
  url: string
  headers: Record<string, string>
  expiresAt: string
  successStatuses: number[]
  method: 'PUT' | 'POST'
  body: { kind: 'raw' } | { kind: 'multipart-form'; fields: Record<string, string>; fileField: 'file' }
}
export type ResourceUploadTicket =
  | { uploadMode: 'direct'; uploadToken: string; objectKey: string; ticket: UploadTicketTransport }
  | { existingObject: true; objectKey: string }
  | { uploadToken: string; objectKey: string }
export type ResourceDownloadResponse = { resource: PublishedResource }
export type ResourceLaunchGetResponse = { contractVersion: number; subject: string; resource: PublishedResource }

export type AcquisitionEntry =
  | { kind: 'shared'; publicationId: string; version: string; name: string; category: ResourceCategory; acquiredAt: string }
  | { kind: 'published'; publicationId: string; version: string; name: string; category: ResourceCategory; acquiredAt: string }
  | { kind: 'market'; source: 'mcp-market' | 'skill-market'; remoteId: string; skillId?: string; publisherId?: string; version: string; name: string; category: ResourceCategory; acquiredAt: string }
export type AcquisitionStatus = 'ok' | 'market' | 'resource-withdrawn' | 'version-withdrawn' | 'no-access' | 'gone'
export type AcquisitionView = AcquisitionEntry & { status: AcquisitionStatus }
export const acquisitionRecordKey = (entry: AcquisitionEntry): string => entry.kind === 'market' ? `${entry.source}:${entry.remoteId}` : `${entry.kind}:${entry.publicationId}`
export interface RestoreHistoryRow { key: string; acquisitionRevision: string; record: AcquisitionView; restore: { enabled: boolean; reason: string } }
export interface RestoreHistoryPage { contractVersion: 1; guard: 'acquisition-revision-v1'; rows: RestoreHistoryRow[] }
export interface AcquisitionRemovalReceipt { key: string; state: 'removed' | 'already-absent' | 'changed' }
export function checkedRestoreHistoryPage(value: unknown): RestoreHistoryPage {
  const v = value as RestoreHistoryPage | undefined
  if (!v || v.contractVersion !== 1 || v.guard !== 'acquisition-revision-v1' || !Array.isArray(v.rows)) throw new Error('恢复历史合同不支持，请升级后重新读取')
  const keys = new Set<string>()
  for (const row of v.rows) {
    const record = row?.record
    if (!record || !['shared', 'published', 'market'].includes(record.kind) || !isSharedResourceCategory(record.category) || typeof record.name !== 'string' || !record.name || typeof record.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.version) || typeof record.acquiredAt !== 'string'
      || (record.kind === 'market' ? !['skill-market','mcp-market'].includes(record.source) || typeof record.remoteId !== 'string' || !record.remoteId : typeof record.publicationId !== 'string' || !record.publicationId)
      || !['ok','market','resource-withdrawn','version-withdrawn','no-access','gone'].includes(record.status) || typeof row.key !== 'string' || row.key !== acquisitionRecordKey(record) || keys.has(row.key) || !/^v1:[a-f0-9]{64}$/.test(row.acquisitionRevision) || typeof row.restore?.enabled !== 'boolean' || typeof row.restore.reason !== 'string' || !row.restore.reason) throw new Error('恢复历史条目无效')
    keys.add(row.key)
  }
  return v
}
