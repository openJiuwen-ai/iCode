// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { latestAvailableVersion } from '../shared/pagination.js'
import { supportsStructuredModelEditor } from '../shared/native-template.js'
import { isSharedResourceCategory, type PublishedResource } from '@icode-teams/internal-agent-domain/agent-resources'
import { applicationFreshness, catalogSourceSkill, checkedConfigurationTarget, configurationApplicationKey, type SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { checkedUpdateBasis, checkedRestoreContentTarget, type RestoreContentTarget, type LocalInventory, type LocalResourcePage, type LocalResourceCard, type UpdateBasis, type UpdateSource, type AcquisitionTarget, type SquareAcquisitionPage, type MarketAcquisitionPage, type MarketList, type MarketSource } from '../shared/local-resource-contract.js'

export function resourceInventoryIndex(inventory: LocalInventory) {
  const group = <T>(items: readonly T[], key: (item: T) => string) => { const index = new Map<string, T[]>(); for (const item of items) { const id = key(item), rows = index.get(id) ?? []; rows.push(item); index.set(id, rows) } return index }
  const owners = new Map<string, Set<string>>()
  for (const item of [...inventory.acquired, ...inventory.subscriptions]) { const ids = owners.get(item.publicationId) ?? new Set<string>(); ids.add(item.localId); owners.set(item.publicationId, ids) }
  return { resources: new Map(inventory.catalog.resources.map(item => [item.id,item])), acquired: group(inventory.acquired, x => x.localId), published: group(inventory.published, x => x.localId), subscriptions: group(inventory.subscriptions, x => x.localId), markets: group(inventory.subscriptions, x => JSON.stringify([x.source,x.remoteId])), owners }
}
export function acquisitionTarget(inventory: LocalInventory, publicationId: string, version: string, index = resourceInventoryIndex(inventory), market?: AcquisitionTarget['market']): AcquisitionTarget {
  if (market) {
    const matches = index.markets.get(JSON.stringify([market.source,market.remoteId])) ?? []
    if (matches.length > 1 || matches[0] && matches[0].publicationId !== publicationId) throw new Error('市场目标或来源关系已变化，请重新核对')
  }
  const owners = index.owners.get(publicationId)
  if (owners && owners.size > 1) throw new Error('该发布物对应多个本机来源，无法唯一确定关联')
  const localId = owners?.values().next().value as string | undefined
  if (!localId) return { publicationId, version, localId: null, sourceKey: null, ...(market ? {market} : {}) }
  const source = resourceIdentity(inventory, localId, index)
  if (catalogSourceSkill(inventory.catalog, source.resource)) throw new Error('来源 Skill 不能被线上版本覆盖，请另存本地副本')
  if (source.subscription && (!market || source.subscription.source !== market.source || source.subscription.remoteId !== market.remoteId)) throw new Error('获取通道与本机市场来源不一致，请从原市场更新')
  if (market && !source.subscription) throw new Error('市场目标与本机来源不一致，请重新核对')
  const sourceKey = JSON.stringify([source.acquired ? ['acquired',source.acquired.publicationId,source.acquired.version,source.acquired.localRevision,source.acquired.sha256] : null, source.published ? ['published',source.published.publicationId,source.published.version,source.published.localRevision,source.published.sha256] : null, source.subscription ? [source.subscription.source,source.subscription.remoteId,source.subscription.publicationId,source.subscription.remoteVersion,source.subscription.skillId ?? null,source.subscription.publisherId ?? null] : null])
  return { publicationId, version, localId, sourceKey, resourceRevision: source.resource.revision, ...(market ? {market} : {}) }
}
export function assertAcquisitionTarget(inventory: LocalInventory, expected: AcquisitionTarget) {
  if (expected.purpose === 'restore-content') { assertRestoreContentTarget(inventory, expected); return }
  const current = acquisitionTarget(inventory, expected.publicationId, expected.version,resourceInventoryIndex(inventory),expected.market)
  if (current.localId !== expected.localId || current.sourceKey !== expected.sourceKey || current.resourceRevision !== expected.resourceRevision) throw new Error('获取目标、内容修订或来源关系已变化，请重新核对')
}
export function restoreContentTarget(inventory: LocalInventory, localId: string): RestoreContentTarget | undefined {
  if (inventory.incompleteAcquisitions?.some(item => item.localId === localId)) return undefined
  const source = resourceIdentity(inventory, localId), link = source.acquired ?? source.published
  if (!link || catalogSourceSkill(inventory.catalog, source.resource)) return undefined
  const sourceKey = source.resource.mcpProgram ? JSON.stringify([source.key, source.resource.mcpProgram.originalId]) : source.key
  return { purpose: 'restore-content', publicationId: link.publicationId, version: link.version, localId, sourceKey, resourceRevision: source.resource.revision, sha256: link.sha256 }
}
export function assertRestoreContentTarget(inventory: LocalInventory, input: unknown): RestoreContentTarget {
  const expected = checkedRestoreContentTarget(input), current = restoreContentTarget(inventory, expected.localId)
  if (!current || (Object.keys(current) as Array<keyof RestoreContentTarget>).some(key => current[key] !== expected[key])) throw new Error('恢复目标、内容修订或来源已变化，请重新读取卡片')
  return { ...current, ...(expected.contentKey ? { contentKey: expected.contentKey } : {}), ...(expected.packageSha256 ? { packageSha256: expected.packageSha256 } : {}) }
}
export function pendingApplicationCount(inventory: LocalInventory, localId: string): number {
  const resource = inventory.catalog.resources.find(item => item.id === localId)
  if (!resource) throw new Error('已获取资源的本机卡片无法确认')
  return inventory.catalog.applications.filter(link => link.resourceId === localId && applicationFreshness(resource, link) === 'outdated').length
}
export { latestAvailableVersion } from '../shared/pagination.js'
export function projectSquareAcquisition(items: PublishedResource[], inventory: LocalInventory | 'upgrade-required'): SquareAcquisitionPage {
  items = items.filter(item => isSharedResourceCategory(item.category))
  const index = inventory === 'upgrade-required' ? undefined : resourceInventoryIndex(inventory)
  const cards = Object.fromEntries(items.map(item => {
    const latest = item.status === 'published' ? latestAvailableVersion(item) : undefined
    let reason: string | undefined, recordedVersion: string | undefined
    if (inventory === 'upgrade-required') reason = '升级本机资源库后才能获取资源'
    else {
      try {
        const target = acquisitionTarget(inventory, item.id, latest?.version ?? '0', index)
        if (target.localId) recordedVersion = resourceIdentity(inventory, target.localId, index).acquired?.version
      } catch (error) { reason = error instanceof Error ? error.message : String(error) }
    }
    return [item.id, { defaultVersion: latest?.version, versions: Object.fromEntries(item.versions.map(release => {
      const blocked = item.status !== 'published' ? '资源未上架，无法获取' : release.withdrawn ? '该版本已下架，无法获取' : reason
      return [release.version, blocked ? { kind:'blocked',enabled:false,reason:blocked } : recordedVersion === release.version ? { kind:'obtained',enabled:false } : { kind:'obtain',enabled:true }]
    })) }]
  })) as SquareAcquisitionPage['cards']
  return { contractVersion:1,guard:'acquisition-page-v1',items,cards }
}
export function projectMarketAcquisition(list: MarketList, source: MarketSource, inventory: LocalInventory | 'upgrade-required'): MarketAcquisitionPage {
  if (list.state !== 'ok') return { contractVersion:1,guard:'acquisition-page-v1',...list }
  if (inventory === 'upgrade-required') return {
    ...list, contractVersion: 1, guard: 'acquisition-page-v1',
    items: list.items.map(item => ({ ...item, acquisition: { kind: 'blocked', enabled: false, reason: '升级本机资源库后才能订阅或更新资源' } })),
  }
  const index = resourceInventoryIndex(inventory)
  const items = list.items.map(item => {
    const matches = index.markets.get(JSON.stringify([source,item.id])) ?? []
    let acquisition: Extract<MarketAcquisitionPage,{state:'ok'}>['items'][number]['acquisition']
    if (matches.length > 1) acquisition = {kind:'blocked',enabled:false,reason:'市场来源关联了多个本机资源，请核对来源记录'}
    else if (matches.length) {
      const sub = matches[0]!, policy = resolveUpdateSource(inventory,sub.localId,index)
      acquisition = policy.state === 'ready' && policy.channel.kind !== 'square' ? {kind:'check-update',enabled:true,localId:sub.localId,recordedVersion:sub.remoteVersion} : {kind:'blocked',enabled:false,reason:policy.state === 'ready' ? '市场来源与更新通道不一致' : policy.reason,recordedVersion:sub.remoteVersion}
    } else {
      const reason = source === 'skill-market' ? !item.skillId && '市场条目缺少 skillId' : !item.publisherId && '市场条目缺少发布者信息'
      acquisition = reason ? {kind:'blocked',enabled:false,reason} : {kind:'subscribe',enabled:true}
    }
    return {...item,acquisition}
  })
  return {...list,contractVersion:1,guard:'acquisition-page-v1',items}
}

export function resourceIdentity(inventory: LocalInventory, localId: string, index = resourceInventoryIndex(inventory)) {
  const resource = index.resources.get(localId)
  if (!resource) throw new Error('本地资源不存在')
  const acquired = index.acquired.get(localId) ?? [], published = index.published.get(localId) ?? [], subscriptions = index.subscriptions.get(localId) ?? []
  if (acquired.length > 1 || published.length > 1 || subscriptions.length > 1 || published.length && (acquired.length || subscriptions.length)) throw new Error('本地资源来源关系不唯一')
  if (subscriptions.length && (!acquired[0] || acquired[0].publicationId !== subscriptions[0]!.publicationId || acquired[0].version !== subscriptions[0]!.remoteVersion)) throw new Error('市场订阅与获取记录不一致')
  return { resource, acquired: acquired[0], published: published[0], subscription: subscriptions[0], key: JSON.stringify([acquired[0] ?? null, published[0] ?? null, subscriptions[0] ?? null]) }
}
export function publicationBinding(inventory: LocalInventory, publicationId: string) {
  const owners = new Set(inventory.published.filter(item => item.publicationId === publicationId).map(item => item.localId))
  if (owners.size > 1) throw new Error('该发布物对应多个本机来源，无法唯一确定关联')
  const localId = [...owners][0]
  if (localId && !inventory.catalog.resources.some(item => item.id === localId)) throw new Error('发布关联引用的本机卡片已不存在，请先处理关联记录')
  return localId
}
export function publishingPolicy(inventory: LocalInventory, localId: string, publicationId?: string): { allowed: boolean; needsCopy: boolean; reason?: string } {
  if (inventory.incompleteAcquisitions?.some(item => item.localId === localId)) return { allowed: false, needsCopy: false, reason: '请先补全本机关联' }
  const source = resourceIdentity(inventory, localId)
  const needsCopy = !!source.acquired || !!source.subscription || !!source.published && source.published.publicationId !== publicationId
  if (publicationId) {
    const owner = publicationBinding(inventory, publicationId)
    if (owner && owner !== localId) return { allowed: false, needsCopy, reason: `该发布物已关联本机卡片「${inventory.catalog.resources.find(item => item.id === owner)!.name}」，请从该卡片操作，不能由另一张卡接管` }
  }
  return { allowed: true, needsCopy }
}

export function assertEditRevision(resource: SharedConfigurationResource, expectedResourceRevision?: string) {
  if (expectedResourceRevision !== undefined && resource.revision !== expectedResourceRevision) throw new Error('这份资源已被修改，请关闭编辑窗口，刷新后重新编辑')
}

export const canEditLocalModel = (resource: SharedConfigurationResource, acquired: LocalInventory['acquired']) => !acquired.some(item => item.localId === resource.id) && supportsStructuredModelEditor(resource)
export const canEditLocalMcp = (resource: SharedConfigurationResource, acquired: LocalInventory['acquired']) => !resource.provenance && !acquired.some(item => item.localId === resource.id) && resource.payload.kind === 'mcp' && (resource.payload.transport === 'http' || resource.payload.distribution !== undefined)

export function resolveUpdateSource(inventory: LocalInventory, localId: string, index = resourceInventoryIndex(inventory)): UpdateSource {
  if (inventory.incompleteAcquisitions?.some(item => item.localId === localId)) return { state: 'blocked', reason: '请先补全本机关联' }
  const resource = index.resources.get(localId)
  if (!resource) return { state: 'blocked', reason: '本地资源不存在，请重新读取' }
  if (catalogSourceSkill(inventory.catalog, resource)) return { state: 'unsupported', reason: '来源 Skill 请先另存本地副本' }
  const subscriptions = index.subscriptions.get(localId) ?? []
  const acquired = index.acquired.get(localId) ?? []
  const published = index.published.get(localId) ?? []
  const blocked = (reason: string): UpdateSource => ({ state: 'blocked', reason })
  if (subscriptions.length > 1 || acquired.length > 1 || published.length > 1 || published.length && (subscriptions.length || acquired.length)) return blocked('本地资源来源关系不唯一，请核对来源记录')
  const subscription = subscriptions[0], origin = acquired[0]
  if (subscription) {
    if (!origin || origin.publicationId !== subscription.publicationId || origin.version !== subscription.remoteVersion) return blocked('市场订阅与获取记录不一致，请核对来源记录')
    const kind = subscription.source === 'skill-market' ? 'skill' : 'mcp'
    if (resource.category !== kind || resource.toolType !== null || resource.payload.kind !== kind) return blocked('市场来源与资源类型不匹配')
    if (kind === 'skill' && !subscription.skillId) return blocked('该订阅缺少 skillId，请重新订阅')
    if (kind === 'mcp' && !subscription.publisherId) return blocked('该订阅缺少市场条目发布者信息，请重新订阅')
    if ((index.owners.get(subscription.publicationId)?.size ?? 0) > 1 || (index.markets.get(JSON.stringify([subscription.source,subscription.remoteId]))?.length ?? 0) > 1) return blocked('市场来源关联了多个本地资源')
    return { state: 'ready', sourceKey: JSON.stringify([subscription.source, subscription.remoteId, kind === 'skill' ? subscription.skillId : subscription.publisherId, subscription.publicationId]), recordedVersion: subscription.remoteVersion, publicationId: subscription.publicationId, channel: { kind, subscription } }
  }
  const link = origin
  if (!link) return { state: 'unsupported', reason: '此本地资源没有持续更新来源' }
  if ((index.owners.get(link.publicationId)?.size ?? 0) > 1) return blocked('来源关联了多个本地资源，请核对来源记录')
  return { state: 'ready', sourceKey: JSON.stringify(['acquired', link.publicationId]), recordedVersion: link.version, publicationId: link.publicationId, channel: { kind: 'square' } }
}

export function assertUpdateBasis(inventory: LocalInventory, input: unknown): Extract<UpdateSource, { state: 'ready' }> {
  const basis = checkedUpdateBasis(input), source = resolveUpdateSource(inventory, basis.localId)
  if (source.state !== 'ready') throw new Error(source.reason)
  if (source.sourceKey !== basis.sourceKey || source.recordedVersion !== basis.recordedVersion) throw new Error('资源来源或记录版本已变化，请重新检查更新')
  return source
}
export function assertUpdateCommand(source: Extract<UpdateSource, { state: 'ready' }>, basis: UpdateBasis, command: { action: string; id?: string; kind?: 'mcp' | 'skill'; remoteId?: string; skillId?: string; publisherId?: string; version?: string }) {
  const channel = source.channel
  if (command.version !== basis.targetVersion || (channel.kind === 'square' ? command.action !== 'resource.obtain' || command.id !== source.publicationId : command.action !== 'resource.subscribe' || command.kind !== channel.kind || command.remoteId !== channel.subscription.remoteId || (channel.kind === 'skill' ? command.skillId !== channel.subscription.skillId : command.publisherId !== channel.subscription.publisherId))) throw new Error('更新请求与已确认的来源或目标版本不符')
}

export function projectLocalCards(state: Omit<LocalResourcePage, 'cards'>, selectedIds?: ReadonlySet<string>): Record<string, LocalResourceCard> {
  const index = resourceInventoryIndex(state)
  return Object.fromEntries(state.catalog.resources.filter(resource => !selectedIds || selectedIds.has(resource.id)).map(resource => {
    const origin = state.acquired.find(item => item.localId === resource.id), subscription = state.subscriptions.find(item => item.localId === resource.id), publication = state.published.find(item => item.localId === resource.id)
    const source = resolveUpdateSource(state, resource.id,index), collected = catalogSourceSkill(state.catalog, resource)
    const apply = state.applicationView.resources[resource.id]
    if (!apply) throw new Error('资源应用资格缺失')
    const links = state.catalog.applications.filter(link => link.resourceId === resource.id)
    const recordedVersion = subscription?.remoteVersion ?? origin?.version ?? publication?.version
    const recoveryId = subscription?.publicationId ?? origin?.publicationId ?? publication?.publicationId
    const recovery = source.state !== 'blocked' && !collected && (origin || publication) ? restoreContentTarget(state, resource.id) : undefined
    const entry = (visible: boolean, enabled = true, reason?: string) => ({ visible, enabled: visible && enabled, ...(reason ? { reason } : {}) })
    let sourceAdapter: string | undefined, sourceError: string | undefined
    if (resource.provenance) {
      try { sourceAdapter = checkedConfigurationTarget(resource.provenance.target)[0] } catch { sourceError = '来源档案无效' }
    }
    const card: LocalResourceCard = {
      localId: resource.id, source: collected ? 'collected' : subscription ? 'market' : origin ? 'square' : state.derived.some(item => item.localId === resource.id) ? 'copy' : resource.provenance ? 'collected' : 'local',
      ...(sourceAdapter ? { sourceAdapter } : {}), ...(sourceError ? { sourceError } : {}),
      ...(origin ? { origin } : {}), ...(subscription ? { subscription } : {}), ...(publication ? { publication } : {}),
      missing: state.missing.includes(resource.id), ...(recordedVersion ? { recordedVersion } : {}),
      ...(recordedVersion && recoveryId && recovery ? { recovery: { publicationId: recoveryId, version: recordedVersion, target: recovery, ...(subscription ? { subscription } : {}) } } : {}),
      applicationCount: links.length, pendingCount: links.filter(link => state.applicationView.applications[configurationApplicationKey(link)] === 'outdated').length,
      applicationVersions: Object.fromEntries(links.map(link => [configurationApplicationKey(link), state.applied.find(item => item.localId === resource.id && item.target === link.target && item.nativeId === link.nativeId && item.mcpBindingId === link.mcpBinding?.id)?.version ?? (origin && link.appliedRevision === origin.localRevision ? origin.version : undefined) ?? (publication && link.appliedRevision === publication.localRevision ? publication.version : undefined) ?? '—'])),
      actions: { apply: entry(apply.allowed), checkUpdate: entry(source.state !== 'unsupported', source.state === 'ready', source.state === 'blocked' ? source.reason : undefined), copy: entry(true), edit: entry(canEditLocalModel(resource, state.acquired) || canEditLocalMcp(resource, state.acquired)), remove: entry(true), publish: entry(true) },
      removalOperation: collected ? 'unshare' : 'remove',
    }
    const pending = state.incompleteAcquisitions?.find(item => item.localId === resource.id)
    if (pending) {
      card.actions = { apply: entry(false), checkUpdate: entry(false), copy: entry(false), edit: entry(false), remove: entry(pending.first), publish: entry(false) }
    }
    return [resource.id, card]
  }))
}
