// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createHash } from 'node:crypto'
import { acquisitionRecordKey, type AcquisitionEntry, type AcquisitionView, type RestoreHistoryPage, isSharedResourceCategory, type PublishedResource, type ResourceVersion, type ResourceOwner, type ResourceVisibility, type PublicationChange, type PublicationAction, type PublicationEffect, type PublicationManagementCard, type PublicationManagementPage, type PublishOwnerChoice } from '@icode-teams/internal-agent-domain/agent-resources'

export interface PublicationGroup { id: string; name?: string; myRole: 'owner' | 'admin' | 'member' }
type Roster = ReadonlyMap<string, PublicationGroup>
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const ownerTuple = (owner: ResourceOwner) => owner.kind === 'personal' ? ['personal', owner.subject] : ['group', owner.groupId]
const scopeTuple = (scope: ResourceVisibility) => scope.kind === 'group' ? ['group', scope.groupId] : [scope.kind]
export const publicationOwnerKey = (owner: ResourceOwner): string => JSON.stringify(ownerTuple(owner))
export const publicationScopeKey = (scope: ResourceVisibility): string => JSON.stringify(scopeTuple(scope))
export const sameOwner = (a: ResourceOwner, b: ResourceOwner): boolean => publicationOwnerKey(a) === publicationOwnerKey(b)
export const canManage = (item: Pick<PublishedResource, 'owner'>, subject: string, roster: Roster): boolean => canCreateOwner(item.owner, subject, roster)
export const canCreateOwner = (owner: ResourceOwner, subject: string, roster: Roster): boolean => owner.kind === 'personal' ? owner.subject === subject : ['owner', 'admin'].includes(roster.get(owner.groupId)?.myRole ?? '')
export function visibilityAllowed(value: ResourceVisibility, item: Pick<PublishedResource, 'owner'>, roster: Roster): boolean {
  return !(value.kind === 'private' && item.owner.kind === 'group') && !(value.kind === 'group' && !roster.has(value.groupId)) && !(item.owner.kind === 'group' && value.kind === 'group' && value.groupId !== item.owner.groupId)
}
export function checkedVisibility(value: ResourceVisibility, item: Pick<PublishedResource, 'owner'>, roster: Roster): void {
  if (visibilityAllowed(value, item, roster)) return
  if (value.kind === 'private' && item.owner.kind === 'group') fail(400, '团队资源不能仅自己可见，请同时调整归属与共享范围')
  if (value.kind === 'group' && !roster.has(value.groupId)) fail(403, '共享群组成员身份无效')
  fail(400, '团队资源仅能分享至所属群组')
}
export function publicationOwnerChoices(subject: string, roster: Roster): PublishOwnerChoice[] {
  const candidates: ResourceOwner[] = [{ kind: 'personal', subject }, ...[...roster.keys()].map(groupId => ({ kind: 'group' as const, groupId }))]
  const scopes: ResourceVisibility[] = [{ kind: 'private' }, ...[...roster.keys()].map(groupId => ({ kind: 'group' as const, groupId })), { kind: 'public' }]
  return candidates.filter(candidate => canCreateOwner(candidate, subject, roster)).map(owner => ({ owner, label: owner.kind === 'personal' ? '个人发布' : `团队：${roster.get(owner.groupId)?.name ?? owner.groupId}`, visibilities: scopes.filter(scope => visibilityAllowed(scope, { owner }, roster)) }))
}
export function managementRevision(item: PublishedResource): string {
  const tuple = [item.id, item.name, item.category, item.toolType, ownerTuple(item.owner), scopeTuple(item.visibility), item.status, item.withdrawnImplicitly === true, item.versions.map(v => [v.version, v.withdrawn === true, v.withdrawnAt ?? null])]
  return `v1:${createHash('sha256').update(JSON.stringify(tuple)).digest('hex')}`
}
function stateReason(item: PublishedResource): string | undefined {
  if (item.withdrawnImplicitly && (item.status !== 'withdrawn' || !item.versions.length || item.versions.some(v => !v.withdrawn))) return '发布状态不一致，无法安全确定恢复版本'
  if (item.versions.length && item.versions.every(v => v.withdrawn) && !item.withdrawnImplicitly) return '版本已全部下架，但缺少自动下架状态，无法安全确定恢复版本'
  if (item.status === 'published' && !item.versions.length || item.status === 'draft' && item.versions.length) return '发布状态与版本记录不一致'
}
const identityKey = (item: PublishedResource) => JSON.stringify([item.name, item.category, item.toolType])
export function publicationConflictIndex(resources: readonly PublishedResource[]) {
  const index = new Map<string, Map<string, number>>()
  for (const item of resources) {
    const key = identityKey(item), owners = index.get(key) ?? new Map<string, number>(), owner = publicationOwnerKey(item.owner)
    owners.set(owner, (owners.get(owner) ?? 0) + 1); index.set(key, owners)
  }
  return index
}
function ownerConflict(item: PublishedResource, next: ResourceOwner, index: ReturnType<typeof publicationConflictIndex>): string | undefined {
  if (!sameOwner(item.owner, next) && (index.get(identityKey(item))?.get(publicationOwnerKey(next)) ?? 0) > 0) return next.kind === 'group' ? '团队内已有同名资源' : '个人名下已有同名资源'
}
function scopeConflict(item: PublishedResource, next: ResourceVisibility, index: ReturnType<typeof publicationConflictIndex>): string | undefined {
  if (next.kind !== 'group') return
  const groupOwner: ResourceOwner = { kind: 'group', groupId: next.groupId }
  const others = (index.get(identityKey(item))?.get(publicationOwnerKey(groupOwner)) ?? 0) - Number(sameOwner(item.owner, groupOwner))
  if (others > 0) return '团队内已有同名资源'
}
function relistEffect(item: PublishedResource): Extract<PublicationEffect, { kind: 'relist-resource' }> {
  const releases = item.versions.filter(v => v.withdrawn)
  if (item.withdrawnImplicitly) {
    const last = [...releases].sort((a, b) => (b.withdrawnAt ?? '').localeCompare(a.withdrawnAt ?? ''))[0]!
    return { kind: 'relist-resource', mode: 'implicit', restoreVersion: last.version, remainingWithdrawn: releases.length - 1, status: 'published' }
  }
  return { kind: 'relist-resource', mode: 'manual', remainingWithdrawn: releases.length, status: item.versions.length ? 'published' : 'draft' }
}
function versionAction(item: PublishedResource, release: ResourceVersion | undefined, withdrawing: boolean, facts = { reason: stateReason(item), liveCount: item.versions.filter(v => !v.withdrawn).length }): PublicationAction {
  const reason = facts.reason ?? (item.status === 'withdrawn' ? '资源已整体下架，请先重新上架资源' : !release ? '资源版本不存在' : Boolean(release.withdrawn) === withdrawing ? withdrawing ? '资源版本已下架' : '资源版本未处于下架状态' : undefined)
  if (reason) return { visible: item.status !== 'withdrawn' && Boolean(release?.withdrawn) !== withdrawing, enabled: false, reason }
  const effect: PublicationEffect = withdrawing ? { kind: 'withdraw-version', version: release!.version, resourceWillWithdraw: facts.liveCount === 1 } : { kind: 'relist-version', version: release!.version }
  return { visible: true, enabled: true, effect }
}
export function publicationManagementPage(resources: readonly PublishedResource[], subject: string, roster: Roster, selectedIds?: ReadonlySet<string>): PublicationManagementPage {
  const choices = publicationOwnerChoices(subject, roster), index = publicationConflictIndex(resources)
  const owners = choices.map(choice => ({ key: publicationOwnerKey(choice.owner), owner: choice.owner, label: choice.owner.kind === 'personal' ? '个人' : choice.label,
    defaultScopeKey: publicationScopeKey(choice.owner.kind === 'personal' ? { kind: 'private' } : { kind: 'group', groupId: choice.owner.groupId }),
    scopes: choice.visibilities.map(visibility => ({ key: publicationScopeKey(visibility), visibility, label: visibility.kind === 'private' ? '仅自己' : visibility.kind === 'public' ? '公开' : `团队：${roster.get(visibility.groupId)?.name ?? visibility.groupId}` })) }))
  const scopeOptions = new Map(owners.flatMap(owner => owner.scopes.map(scope => [scope.key, scope.visibility] as const)))
  const cards = resources.filter(item => isSharedResourceCategory(item.category) && canManage(item, subject, roster) && (!selectedIds || selectedIds.has(item.id))).map(publication => {
    const reason = stateReason(publication), blockedOwnerKeys: Record<string, string> = {}, blockedScopeKeys: Record<string, string> = {}
    const facts = { reason, liveCount: publication.versions.filter(v => !v.withdrawn).length }
    for (const choice of owners) { const conflict = ownerConflict(publication, choice.owner, index); if (conflict) blockedOwnerKeys[choice.key] = conflict }
    for (const [key, scope] of scopeOptions) { const conflict = scopeConflict(publication, scope, index); if (conflict) blockedScopeKeys[key] = conflict }
    const action = (visible: boolean, effect?: PublicationEffect): PublicationAction => ({ visible, enabled: visible && !reason, ...(reason ? { reason } : {}), ...(!reason && effect ? { effect } : {}) })
    const card: PublicationManagementCard = { publication, managementRevision: managementRevision(publication), ...(reason ? { stateReason: reason } : {}),
      ...(publication.status === 'withdrawn' ? { versionNotice: '资源已整体下架，版本操作已冻结；请先在卡片上重新上架资源。' } : {}),
      actions: { retryPublish: action(publication.status === 'draft' && !publication.versions.length), history: { visible: publication.status === 'withdrawn' || publication.versions.length > 0 || !!reason, enabled: true },
        ownership: action(publication.status !== 'withdrawn' && publication.versions.length > 0), withdraw: action(publication.status !== 'withdrawn' && publication.versions.length > 0, { kind: 'withdraw-resource' }),
        relist: action(publication.status === 'withdrawn', publication.status === 'withdrawn' && !reason ? relistEffect(publication) : undefined) },
      versions: Object.fromEntries(publication.versions.map(v => [v.version, { withdraw: versionAction(publication, v, true, facts), relist: versionAction(publication, v, false, facts) }])),
      ownership: { ownerKey: publicationOwnerKey(publication.owner), scopeKey: publicationScopeKey(publication.visibility), blockedOwnerKeys, blockedScopeKeys } }
    return card
  })
  return { contractVersion: 1, guard: 'management-revision-v1', owners, cards }
}

export function planPublicationChange(resources: readonly PublishedResource[], subject: string, roster: Roster, command: PublicationChange, now: string): { item: PublishedResource; next: PublishedResource } {
  const item = resources.find(item => item.id === command.id)
  if (!item) return fail(404, '资源不存在')
  if (!canManage(item, subject, roster)) return fail(403, '没有维护权限')
  if (!isSharedResourceCategory(item.category) && command.action !== 'resource.withdraw') return fail(400, 'Hook 不属于共享资源类型')
  if (command.expectedManagementRevision !== undefined) {
    if (typeof command.expectedManagementRevision !== 'string' || !/^v1:[a-f0-9]{64}$/.test(command.expectedManagementRevision)) return fail(400, '发布管理状态标识无效，请升级客户端并重新读取')
    if (command.expectedManagementRevision !== managementRevision(item)) return fail(409, '发布信息已变化，请重新核对')
  }
  const next = structuredClone(item)
  if (command.action === 'resource.owner' || command.action === 'resource.visibility' || command.action === 'resource.ownership') {
    const owner = command.action === 'resource.visibility' ? item.owner : command.owner, visibility = command.action === 'resource.owner' ? item.visibility : command.visibility
    if (!canCreateOwner(owner, subject, roster)) return fail(403, '没有目标归属的维护权限')
    checkedVisibility(visibility, { owner }, roster)
    const index = publicationConflictIndex(resources), conflict = ownerConflict(item, owner, index) ?? scopeConflict(item, visibility, index)
    if (conflict) return fail(409, conflict)
    next.owner = owner; next.visibility = visibility
  } else if (command.action === 'resource.withdraw') {
    if (item.status !== 'withdrawn') { next.status = 'withdrawn'; delete next.withdrawnImplicitly }
  } else if (command.action === 'resource.relist') {
    if (item.status !== 'withdrawn') return fail(409, '资源未处于下架状态')
    const reason = stateReason(item); if (reason) return fail(409, reason)
    const effect = relistEffect(item)
    if (effect.restoreVersion) { const release = next.versions.find(v => v.version === effect.restoreVersion)!; delete release.withdrawn; delete release.withdrawnAt }
    delete next.withdrawnImplicitly; next.status = effect.status
  } else {
    const currentRelease = item.versions.find(v => v.version === command.version)
    if (!currentRelease) return fail(404, '资源版本不存在')
    const action = versionAction(item, currentRelease, command.action === 'version.withdraw')
    if (!action.enabled) return fail(409, action.reason!)
    const release = next.versions.find(v => v.version === command.version)!
    if (command.action === 'version.withdraw') { release.withdrawn = true; release.withdrawnAt = now; if (action.effect?.kind === 'withdraw-version' && action.effect.resourceWillWithdraw) { next.status = 'withdrawn'; next.withdrawnImplicitly = true } }
    else { delete release.withdrawn; delete release.withdrawnAt }
  }
  return { item, next }
}

export function acquisitionRevision(subject: string, entry: AcquisitionEntry): string {
  return 'v1:' + createHash('sha256').update(JSON.stringify([subject,entry.kind,entry.kind === 'market' ? [entry.source,entry.remoteId,entry.skillId ?? null,entry.publisherId ?? null] : entry.publicationId,entry.version,entry.name,entry.category,entry.acquiredAt])).digest('hex')
}
export function restoreHistoryPage(views: AcquisitionView[], subject: string): RestoreHistoryPage {
  const reasons = {ok:'可恢复',market:'需企业市场登录后尝试','resource-withdrawn':'资源已下架','version-withdrawn':'该版本已下架','no-access':'已失去查看权限',gone:'发布物已不存在'}
  return {contractVersion:1,guard:'acquisition-revision-v1',rows:views.map(record => ({key:acquisitionRecordKey(record),acquisitionRevision:acquisitionRevision(subject,record),record,restore:{enabled:record.status === 'ok' || record.status === 'market',reason:reasons[record.status]}}))}
}
