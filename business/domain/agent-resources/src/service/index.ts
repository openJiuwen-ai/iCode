// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { randomUUID } from 'node:crypto'
import { checkedResourcePageQuery, publicationResourcePage } from '../shared/pagination.js'
import { canRead, catalogReader } from './catalog.js'
import type { Context } from '@deepseek-ai/cordis'
import type { BusinessPrincipal, ServerPluginConfig } from '@icode-teams/plugin-sdk/host'
import type { CallBusinessPlugin } from '@icode-teams/plugin-sdk/host'
import type { ContentObjectDescriptor } from '@icode-teams/plugin-sdk/host/content-stream'
import { scanTextForSecrets } from '@icode-teams/plugin-sdk/node/secret-scanner'
import { isSharedResourceCategory, acquisitionRecordKey, packageObjectKey, type AcquisitionEntry, type AcquisitionView, type PublicationManagementPage, type PublishedResource, type PublishManifest, type ResourceCommand, type PublicationChange, type ResourceOwner, type ResourceVisibility, type PublishOptions } from '@icode-teams/internal-agent-domain/agent-resources'
import { checkedPublishManifest, validName, validObjectKey, validResourceId, validVersion } from '../shared/validation.js'
import { accountAcquisitionStore, resourcePublicationStore } from './store.js'
import { restoreHistoryPage, canManage, canCreateOwner, sameOwner, checkedVisibility, publicationOwnerChoices, publicationManagementPage, planPublicationChange, publicationOwnerKey, publicationScopeKey, type PublicationGroup } from './publication-policy.js'
import { migrateLegacyObjectKeys, migrateObjectKeyOnDemand } from './migration.js'

declare const BUNDLE_VERSION: string
export const version = BUNDLE_VERSION
const fail = (status: number, message: string): never => { throw Object.assign(new Error(message), { status }) }
const validId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)
const owner = (value: unknown): value is ResourceOwner => !!value && typeof value === 'object' && ((value as ResourceOwner).kind === 'personal' && validName((value as { subject?: unknown }).subject) || (value as ResourceOwner).kind === 'group' && validId((value as { groupId?: unknown }).groupId))
const visibility = (value: unknown): value is ResourceVisibility => !!value && typeof value === 'object' && ((value as ResourceVisibility).kind === 'private' || (value as ResourceVisibility).kind === 'public' || (value as ResourceVisibility).kind === 'group' && validId((value as { groupId?: unknown }).groupId))
type Group = PublicationGroup
async function groups(call?: CallBusinessPlugin): Promise<Map<string, Group>> {
  if (!call) return fail(503, '团队名册不可用')
  const response: unknown = await call('team-groups-server', { action: 'visible-groups' })
  if (!response || typeof response !== 'object' || !Array.isArray((response as { groups?: unknown }).groups)) return fail(503, '团队名册响应无效')
  const entries = (response as { groups: Group[] }).groups
  if (entries.some(group => !validId(group?.id) || !['owner', 'admin', 'member'].includes(group.myRole))) return fail(503, '团队名册响应无效')
  return new Map(entries.map(group => [group.id, group]))
}
function withSubscriberCount(item: PublishedResource, counts: ReadonlyMap<string, number>): PublishedResource {
  return { ...item, subscriberCount: counts.get(item.id) ?? 0 }
}
function withManagementSubscriberCounts(page: PublicationManagementPage, counts: ReadonlyMap<string, number>): PublicationManagementPage {
  return { ...page, cards: page.cards.map(card => ({ ...card, publication: withSubscriberCount(card.publication, counts) })) }
}
function checkedAcquisition(command: Extract<ResourceCommand, { action: 'acquisition.record' }>): AcquisitionEntry {
  if (!validName(command.name) || !validVersion(command.version) || !isSharedResourceCategory(command.category)) fail(400, '无效获取记录')
  if (command.kind === 'shared' || command.kind === 'published') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(command.publicationId)) fail(400, '无效获取记录')
    return { kind: command.kind, publicationId: command.publicationId, version: command.version, name: command.name, category: command.category, acquiredAt: new Date().toISOString() }
  }
  if (command.source !== 'mcp-market' && command.source !== 'skill-market' || typeof command.remoteId !== 'string' || !command.remoteId || command.remoteId.length > 160 || command.skillId !== undefined && (typeof command.skillId !== 'string' || !command.skillId || command.skillId.length > 160) || command.publisherId !== undefined && (typeof command.publisherId !== 'string' || !command.publisherId || command.publisherId.length > 64)) fail(400, '无效获取记录')
  return { kind: 'market', source: command.source, remoteId: command.remoteId, ...(command.skillId !== undefined ? { skillId: command.skillId } : {}), ...(command.publisherId !== undefined ? { publisherId: command.publisherId } : {}), version: command.version, name: command.name, category: command.category, acquiredAt: new Date().toISOString() }
}
function acquisitionStatus(entry: AcquisitionEntry, subject: string, current: { resources: PublishedResource[] }, roster: Map<string, Group>): AcquisitionView['status'] {
  if (entry.kind === 'market') return 'market'
  const publication = current.resources.find(item => item.id === entry.publicationId)
  if (!publication || !isSharedResourceCategory(publication.category)) return 'gone'
  if (publication.status !== 'published') return 'resource-withdrawn'
  if (!canRead(publication, subject, roster)) return 'no-access'
  const release = publication.versions.find(item => item.version === entry.version)
  if (!release) return 'gone'
  if (release.withdrawn) return 'version-withdrawn'
  return 'ok'
}
function assertPublishManifestContainsNoSecrets(manifest: PublishManifest): void {
  const { definition } = manifest
  const candidates: Array<string | undefined> = [definition.description]
  if (definition.payload.kind === 'skill' || definition.payload.kind === 'native') {
    candidates.push(definition.payload.content)
  } else if (definition.payload.kind === 'mcp') {
    candidates.push(
      definition.payload.url,
      ...(definition.payload.args ?? []),
      ...Object.values(definition.payload.env ?? {}),
      ...Object.values(definition.payload.headers ?? {}),
    )
  }
  for (const text of candidates) {
    if (typeof text !== 'string' || !text) continue
    const finding = scanTextForSecrets(text)
    if (finding) {
      fail(400, `资源定义包含疑似敏感凭据（${finding.label}），请移除明文密钥或改用 \${credential:...} 引用后重试`)
    }
  }
}

export default async function agentResourcesServer(ctx: Context, config: ServerPluginConfig) {
  registerResourceService(ctx, config)
}

export function registerResourceService(ctx: Context, config: ServerPluginConfig) {
  const objectStorage = config.objectStorage
  if (!objectStorage) throw new Error('对象存储能力未注入：需要 server-v3 声明与部署绑定（config.objectStorage 缺失），不降级为本地磁盘')
  for (const permission of ['upload', 'download', 'stat'] as const) {
    if (!objectStorage.limits.permissions.includes(permission)) throw new Error(`对象存储权限不完整：缺少 ${permission}（部署绑定必须完整允许声明的操作）`)
  }
  const store = resourcePublicationStore(config.dataDir, objectStorage)
  const acquisitions = accountAcquisitionStore(config.dataDir)
  ctx.provide('agent-resources-server', {
    version, health: () => true,
    async call(input: unknown, principal?: BusinessPrincipal, call?: CallBusinessPlugin) {
      if (!principal) return fail(401, '需要已验证的登录身份')
      if (!input || typeof input !== 'object' || typeof (input as { action?: unknown }).action !== 'string') return fail(400, '无效资源命令')
      const command = input as ResourceCommand
      return ctx.observe.run(`agent.resources.${command.action}`, { componentId: 'agent-resources-server', version, 'business.scope': 'agent-resources', action: command.action }, async operation => {
        if (command.action === 'catalog.check-update' && (Array.isArray(command) || Object.keys(command).sort().join(',') !== 'action,publicationId,recordedVersion'
          || !validResourceId(command.publicationId) || !validVersion(command.recordedVersion))) return fail(400, '无效资源更新检查请求')
        const roster = await groups(call)
        const current = await store.read()
        const catalog = catalogReader(principal.subject, roster)
        if (command.action === 'catalog.check-update') return catalog.checkUpdate(current.resources, command)
        if (command.action === 'catalog.list') {
          const counts = await acquisitions.subscriberCounts()
          return current.resources.flatMap(item => { const view = catalog.detail(item); return view ? [withSubscriberCount(view, counts)] : [] })
        }
        if (command.action === 'catalog.page' || command.action === 'publication.page') {
          if (Object.keys(command).sort().join(',') !== 'action,query') return fail(400, '无效资源分页请求')
          const query = checkedResourcePageQuery(command.query, command.action === 'catalog.page')
          if (command.action === 'catalog.page') {
            const page = catalog.page(current.resources, query)
            const counts = await acquisitions.subscriberCounts(new Set(page.items.map(item => item.id)))
            return { ...page, items: page.items.map(item => withSubscriberCount(item, counts)) }
          }
          const counts = await acquisitions.subscriberCounts()
          const selected = publicationResourcePage(current.resources.filter(item => canManage(item, principal.subject, roster)), query)
          const view = withManagementSubscriberCounts(publicationManagementPage(current.resources, principal.subject, roster, new Set(selected.items.map(item => item.id))), counts)
          const byId = new Map(view.cards.map(card => [card.publication.id, card]))
          return { ...view, cards: selected.items.map(item => byId.get(item.id)!), pagination: selected.pagination }
        }
        if (command.action === 'publication.detail') {
          if (Object.keys(command).sort().join(',') !== 'action,id' || !validId(command.id)) return fail(400, '无效发布详情请求')
          const item = current.resources.find(entry => entry.id === command.id)
          if (!item) return fail(404, '资源不存在')
          if (!isSharedResourceCategory(item.category) || !canManage(item, principal.subject, roster)) return fail(403, '没有维护权限')
          return withManagementSubscriberCounts(publicationManagementPage(current.resources, principal.subject, roster, new Set([command.id])), await acquisitions.subscriberCounts())
        }
        if (command.action === 'catalog.owners') {
          if (Object.keys(command).sort().join(',') !== 'action,ids' || !Array.isArray(command.ids) || command.ids.length > 100 || command.ids.some(id => !validId(id))) return fail(400, '无效资源归属请求')
          const ids = new Set(command.ids)
          return current.resources.filter(item => ids.has(item.id) && catalog.visible(item)).map(item => ({ id: item.id, owner: item.owner }))
        }
        if (command.action === 'resource.detail') {
          if (Object.keys(command).sort().join(',') !== 'action,id' || !validId(command.id)) return fail(400, '无效资源详情请求')
          const item = current.resources.find(entry => entry.id === command.id)
          if (!item) return fail(404, '资源不存在')
          const view = catalog.detail(item)
          if (!view) return fail(403, '资源已下架或无权访问')
          return withSubscriberCount(view, await acquisitions.subscriberCounts(new Set([item.id])))
        }
        if (command.action === 'publication.list') {
          if (command.view !== undefined && command.view !== 'management') return fail(400, '无效发布列表视图')
          const counts = await acquisitions.subscriberCounts()
          if (command.view === 'management') return withManagementSubscriberCounts(publicationManagementPage(current.resources, principal.subject, roster), counts)
          return current.resources.filter(item => isSharedResourceCategory(item.category) && canManage(item, principal.subject, roster)).map(item => withSubscriberCount(item, counts))
        }
        if (command.action === 'publication.publish-options') {
          return {
            publications: current.resources.filter(item => isSharedResourceCategory(item.category) && canManage(item, principal.subject, roster)),
            owners: publicationOwnerChoices(principal.subject, roster),
            groups: [...roster.values()].map(group => ({ id: group.id, name: group.name ?? `群组ID：${group.id}` })),
            mcpDistributionVersion: 1,
            skillPathVersion: 2,
          } satisfies PublishOptions
        }
        if ((command as { action: string }).action === 'resource.content.resolve') {
          const ref = (input as { reference?: unknown }).reference
          if (!ref || typeof ref !== 'object' || Array.isArray(ref) || Object.keys(ref).some(key => !['id', 'version', 'purpose', 'skillPathVersion'].includes(key))) return fail(400, '无效内容引用')
          const { id, version: targetVersion, purpose, skillPathVersion } = ref as { id?: unknown; version?: unknown; purpose?: unknown; skillPathVersion?: unknown }
          if (skillPathVersion !== undefined && skillPathVersion !== 2) return fail(400, '无效 Skill 路径版本')
          if (!validId(id) || !validVersion(targetVersion) || purpose !== undefined && purpose !== 'get' && purpose !== 'launch' && purpose !== 'publish-compare') return fail(400, '无效内容引用')
          const target = current.resources.find(r => r.id === id)
          if (!target) return fail(404, '资源不存在')
          if (!canRead(target, principal.subject, roster)) return fail(403, '无权获取资源')
          if (purpose === 'publish-compare' && !canManage(target, principal.subject, roster)) return fail(403, '没有发布维护权限')
          if (!isSharedResourceCategory(target.category)) return fail(400, 'Hook 不属于共享资源类型')
          if (purpose !== 'launch' && target.status !== 'published' || target.status === 'withdrawn' && !canManage(target, principal.subject, roster)) return fail(403, '资源已下架或未上架')
          const release = target.versions.find(v => v.version === targetVersion)
          if (!release) return fail(404, '资源版本不存在')
          if (purpose !== 'launch' && purpose !== 'publish-compare' && release.withdrawn) return fail(403, '资源版本已下架')
          if (release.skillPathVersion && skillPathVersion !== release.skillPathVersion) return fail(409, '此版本包含新版 Skill 路径，请升级资源客户端后重试')
          let objectKey = release.objectKey
          if (!objectKey) {
            try { objectKey = (await migrateObjectKeyOnDemand(config.dataDir, store, target, release)).objectKey }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(409, '资源版本早于对象存储发布机制，无法提供下载')
              if ((error as { status?: number }).status === 409) return fail(409, (error as Error).message)
              throw error
            }
          }
          const stat = await store.statObject(objectKey)
          if (!stat.found) return fail(404, '资源包对象不存在')
          if (stat.sizeBytes !== release.bytes) return fail(409, '资源包对象尺寸与发布记录不符')
          if (/^[0-9a-f]{64}$/.test(stat.changeTag) && stat.changeTag !== release.sha256) return fail(409, '资源包对象内容与发布摘要不符')
          const useChangeTag = objectStorage.limits.capabilities?.matchChangeTagDownload === true && typeof stat.changeTag === 'string' && stat.changeTag.length > 0
          const descriptor: ContentObjectDescriptor = {
            kind: 'object',
            key: objectKey,
            ...(useChangeTag ? { changeTag: stat.changeTag } : { condition: 'none' }),
            sizeBytes: release.bytes,
            sha256: release.sha256,
            contentType: 'application/json',
          }
          return descriptor
        }
        if (command.action === 'acquisition.record') {
          const entry = checkedAcquisition(command)
          await acquisitions.record(principal.subject, entry)
          return {}
        }
        if (command.action === 'acquisition.remove') {
          if (command.kind === 'shared' || command.kind === 'published') {
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(command.publicationId)) return fail(400, '无效获取记录')
            await acquisitions.remove(principal.subject, `${command.kind}:${command.publicationId}`)
          } else {
            if (command.source !== 'mcp-market' && command.source !== 'skill-market' || typeof command.remoteId !== 'string' || !command.remoteId || command.remoteId.length > 160) return fail(400, '无效获取记录')
            await acquisitions.remove(principal.subject, `${command.source}:${command.remoteId}`)
          }
          return {}
        }
        if (command.action === 'acquisition.remove-if-current') {
          if (typeof command.key !== 'string' || !command.key || command.key.length > 200 || !/^v1:[a-f0-9]{64}$/.test(command.expectedAcquisitionRevision)) return fail(400,'无效历史清理条件')
          return acquisitions.removeIfCurrent(principal.subject,command.key,command.expectedAcquisitionRevision)
        }
        if (command.action === 'acquisition.list') {
          if (command.view !== undefined && command.view !== 'restore' || command.key !== undefined && (command.view !== 'restore' || typeof command.key !== 'string' || !command.key || command.key.length > 200)) return fail(400,'无效获取记录视图')
          const records = (await acquisitions.read()).filter(item => item.subject === principal.subject && (command.key === undefined || acquisitionRecordKey(item) === command.key))
          const views = records.map(({subject: _subject,...entry}) => ({...entry,status:acquisitionStatus(entry,principal.subject,current,roster)})).sort((a,b) => b.acquiredAt.localeCompare(a.acquiredAt))
          if (command.view !== 'restore') return views
          return restoreHistoryPage(views,principal.subject)
        }
        if (command.action === 'resource.create') {
          if ('expectAbsent' in command && command.expectAbsent !== true) return fail(400, '无效发布目标创建条件')
          if (command.category === 'hook') return fail(400, 'Hook 不属于共享资源类型')
          if (!owner(command.owner) || !visibility(command.visibility) || !validName(command.name) || !isSharedResourceCategory(command.category) || command.toolType !== null && !validName(command.toolType) || ['skill', 'mcp'].includes(command.category) && command.toolType !== null) return fail(400, '无效发布信息')
          if (!canCreateOwner(command.owner, principal.subject, roster)) return fail(403, '没有发布权限')
          return store.update(data => {
            const duplicate = data.resources.find(item => item.name === command.name && item.category === command.category && item.toolType === command.toolType && sameOwner(item.owner, command.owner))
            if (duplicate) {
              if (duplicate.status === 'withdrawn') return fail(409, '该资源已下架，请在“我的发布”重新上架')
              if (command.expectAbsent) return fail(409, '已存在同名发布目标，请重新核对归属和共享范围')
              operation.result({ outcome: 'reused' }); return structuredClone(duplicate)
            }
            const item: PublishedResource = { id: randomUUID(), owner: command.owner, visibility: command.visibility, name: command.name, category: command.category, toolType: command.toolType, status: 'draft', versions: [], createdAt: new Date().toISOString() }
            checkedVisibility(item.visibility, item, roster)
            data.resources.push(item); operation.result({ outcome: 'created' }); return item
          })
        }
        if (['resource.owner', 'resource.visibility', 'resource.ownership', 'resource.withdraw', 'resource.relist', 'version.withdraw', 'version.relist'].includes(command.action)) {
          const change = command as PublicationChange
          if (!validId(change.id)) return fail(400, '无效资源标识')
          if (change.action === 'resource.ownership' && (!owner(change.owner) || !visibility(change.visibility))) return fail(400, '无效归属或共享范围')
          if ((change.action === 'resource.owner' || change.action === 'resource.ownership') && !owner(change.owner)) return fail(400, '无效归属')
          if ((change.action === 'resource.visibility' || change.action === 'resource.ownership') && !visibility(change.visibility)) return fail(400, '无效共享范围')
          if ((change.action === 'version.withdraw' || change.action === 'version.relist') && !validVersion(change.version)) return fail(400, '无效版本')
          return store.update(data => {
            const { item, next } = planPublicationChange(data.resources, principal.subject, roster, change, new Date().toISOString())
            Object.assign(item, next)
            if (!next.withdrawnImplicitly) delete item.withdrawnImplicitly
            return structuredClone(item)
          })
        }
        const reviewed = (command.action === 'version.publish' || command.action === 'version.publish.ticket') && 'reviewedTarget' in command
        const target = reviewed ? command.reviewedTarget : undefined
        if (reviewed && ('id' in command || !target || !owner(target.owner) || !visibility(target.visibility))) return fail(400, '无效的核对发布目标')
        const id = reviewed ? target?.id : 'id' in command ? command.id : undefined
        if (!validId(id)) return fail(400, '无效资源标识')
        const item = current.resources.find(r => r.id === id)
        if (!item) return fail(404, '资源不存在')
        if (command.action === 'resource.get' || command.action === 'resource.launch-get') {
          if (command.contractVersion !== 2) return fail(409, '客户端版本过旧：获取契约已升级，请升级客户端后重试')
          const accepted = ['action', 'contractVersion', 'id', 'version', 'skillPathVersion']
          if (command.action === 'resource.get') accepted.push('mcpDistributionVersion')
          if (Object.keys(command).some(key => !accepted.includes(key))) return fail(400, command.action === 'resource.launch-get' ? '无效启动资源读取字段' : '无效资源读取字段')
          if (command.skillPathVersion !== undefined && command.skillPathVersion !== 2) return fail(400, '无效 Skill 路径版本')
          if (!validVersion(command.version)) return fail(400, '无效版本')
          if (!canRead(item, principal.subject, roster)) return fail(403, '无权获取资源')
          if (!isSharedResourceCategory(item.category)) return fail(400, 'Hook 不属于共享资源类型')
          if (command.action === 'resource.get' && item.status !== 'published' || item.status === 'withdrawn' && !canManage(item, principal.subject, roster)) return fail(403, '资源已下架或未上架')
          const release = item.versions.find(v => v.version === command.version)
          if (!release) return fail(404, '资源版本不存在')
          if (release.mcpDistributionVersion && command.mcpDistributionVersion !== 1) return fail(409, '此版本使用程序型 MCP 描述，请升级资源客户端后再获取；不会降为普通连接模板')
          if (command.action === 'resource.get' && release.withdrawn) return fail(403, '资源版本已下架')
          if (release.skillPathVersion && command.skillPathVersion !== release.skillPathVersion) return fail(409, '此版本包含新版 Skill 路径，请升级资源客户端后重试')
          if (!release.objectKey) {
            try { release.objectKey = (await migrateObjectKeyOnDemand(config.dataDir, store, item, release)).objectKey }
            catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(409, '资源版本早于对象存储发布机制，无法提供下载')
              if ((error as { status?: number }).status === 409) return fail(409, (error as Error).message)
              throw error
            }
          }
          return { ...(command.action === 'resource.launch-get' ? { contractVersion: 2, subject: principal.subject } : {}), resource: item }
        }
        if (!canManage(item, principal.subject, roster)) return fail(403, '没有维护权限')
        if (command.action === 'version.publish' || command.action === 'version.publish.ticket') {
          if (!isSharedResourceCategory(item.category)) return fail(400, 'Hook 不属于共享资源类型')
          if (!validVersion(command.version)) return fail(400, '无效版本')
          if (command.manifest === undefined && typeof (command as { bundle?: unknown }).bundle === 'object' && (command as { bundle?: unknown }).bundle !== null) return fail(409, '客户端版本过旧：发布契约已升级，请升级客户端后重试')
          const expectedPublication = { id: item.id, ownerKey: publicationOwnerKey(item.owner), scopeKey: publicationScopeKey(item.visibility) }
          if (target && (!sameOwner(target.owner, item.owner) || publicationScopeKey(target.visibility) !== expectedPublication.scopeKey)) return fail(409, '发布归属或共享范围已变化，请重新核对')
          const manifest = checkedPublishManifest(command.manifest, objectStorage.limits.maxUploadBytes ?? 1024 * 1024 * 1024)
          assertPublishManifestContainsNoSecrets(manifest)
          for (const dependency of manifest.dependencies) {
            if (dependency.resourceId === item.id) return fail(409, '资源不能依赖自身')
            const required = current.resources.find(resource => resource.id === dependency.resourceId)
            if (!required || !isSharedResourceCategory(required.category) || !required.versions.some(release => release.version === dependency.version && !release.withdrawn) || !canRead(required, principal.subject, roster)) return fail(409, '资源依赖版本不可获取')
            if (required.toolType && item.toolType && required.toolType !== item.toolType) return fail(409, '资源依赖工具类型不兼容')
          }
          if (item.status === 'withdrawn') return fail(409, '资源不可发布')
          if (item.versions.some(release => release.version === command.version)) return fail(409, '该版本号已发布，不可覆盖；请改用新的版本号发布')
          const claimants = current.resources.flatMap(resource => resource.versions
            .filter(release => release.sha256 === manifest.packageSha256)
            .map(release => ({ resource, key: release.objectKey ?? packageObjectKey(release.sha256) })))
          if (command.action === 'version.publish.ticket') {
            let contentMd5Base64: string | undefined
            if (command.contentMd5Base64 !== undefined) {
              if (typeof command.contentMd5Base64 !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(command.contentMd5Base64) || Buffer.from(command.contentMd5Base64, 'base64').length !== 16) {
                return fail(400, '无效上传内容 MD5 摘要')
              }
              contentMd5Base64 = command.contentMd5Base64
            }
            if (claimants.length) {
              const manageable = claimants.filter(entry => canManage(entry.resource, principal.subject, roster))
              const preferred = manageable[0] ?? claimants[0]!
              const claimed = await store.statObject(preferred.key)
              if (!claimed.found && manageable.length) {
                const ticket = await store.issueDirectUploadTicket(preferred.key, manifest.packageBytes, { repair: true, ...(contentMd5Base64 ? { contentMd5Base64 } : {}) })
                const uploadToken = await store.issueUploadToken(preferred.key, manifest.packageBytes, manifest.packageSha256, principal.subject, item.id, command.version, { repair: true })
                return { uploadMode: 'direct' as const, uploadToken, objectKey: preferred.key, ticket }
              }
              return { existingObject: true, objectKey: preferred.key }
            }
            if (manifest.objectKey === packageObjectKey(manifest.packageSha256)) return fail(409, '新内容发布须使用唯一对象键')
            const existing = await store.statObject(manifest.objectKey)
            if (existing.found && existing.sizeBytes === manifest.packageBytes && existing.changeTag === manifest.packageSha256) {
              return { uploadToken: await store.issueUploadToken(manifest.objectKey, manifest.packageBytes, manifest.packageSha256, principal.subject, item.id, command.version), objectKey: manifest.objectKey }
            }
            const uploadToken = await store.issueUploadToken(manifest.objectKey, manifest.packageBytes, manifest.packageSha256, principal.subject, item.id, command.version)
            return { uploadMode: 'direct' as const, uploadToken, objectKey: manifest.objectKey, ticket: await store.issueDirectUploadTicket(manifest.objectKey, manifest.packageBytes, contentMd5Base64 ? { contentMd5Base64 } : undefined) }
          }
          const stat = await store.statObject(manifest.objectKey)
          if (!stat.found) return fail(409, '对象未上传')
          if (stat.sizeBytes !== manifest.packageBytes) return fail(409, '对象尺寸不符')
          if (/^[0-9a-f]{64}$/.test(stat.changeTag) && stat.changeTag !== manifest.packageSha256) return fail(409, '对象内容与发布摘要不符（可能已被等长污染）')
          if (!claimants.length) {
            if (manifest.objectKey === packageObjectKey(manifest.packageSha256)) return fail(409, '新内容发布须使用唯一对象键')
            if (typeof command.uploadToken !== 'string') return fail(400, '缺少发布上传令牌')
            await store.checkUploadToken(command.uploadToken, manifest.objectKey, manifest.packageBytes, manifest.packageSha256)
            await store.verifyUploadedPackage(manifest.objectKey, manifest)
            await store.claimUploadToken(command.uploadToken, manifest.objectKey, manifest.packageBytes, manifest.packageSha256)
          } else {
            if (!claimants.some(entry => canRead(entry.resource, principal.subject, roster))) return fail(409, '对象已被发布引用且调用方无该内容访问权')
            const targetKey = claimants.find(entry => canManage(entry.resource, principal.subject, roster))?.key ?? claimants[0]!.key
            if (manifest.objectKey !== targetKey) return fail(409, '同内容发布必须使用已登记对象键')
            if (typeof command.uploadToken === 'string') {
              await store.checkUploadToken(command.uploadToken, targetKey, manifest.packageBytes, manifest.packageSha256, { repair: true })
              await store.verifyUploadedPackage(targetKey, manifest)
              await store.claimUploadToken(command.uploadToken, targetKey, manifest.packageBytes, manifest.packageSha256, { repair: true })
            } else if (await store.hasPendingRepairToken(targetKey)) {
              return fail(400, '缺少修复上传令牌')
            }
          }
          const published = await store.publish(expectedPublication, command.version, manifest, command.note, principal.subject)
          operation.result({ outcome: 'published' })
          return published
        }
        if (command.action === 'version.publish.abort') {
          if (!validVersion(command.version) || !validObjectKey(command.objectKey) || typeof command.uploadToken !== 'string') return fail(400, '无效放弃发布请求')
          await store.abortUpload(command.objectKey, command.uploadToken)
          operation.result({ outcome: 'aborted' })
          return { aborted: true }
        }
        return fail(400, '不支持的资源命令')
      })
    },
  })
  if (process.env.ICODE_AGENT_RESOURCES_MIGRATE_LEGACY_PACKAGES === '1') {
    const log = ctx.logger('agent-resources-server')
    const migrationAbort = new AbortController()
    const migrationTask = migrateLegacyObjectKeys(config.dataDir, store, migrationAbort.signal).then(
      result => log.info(`存量对象键迁移完成：迁移 ${result.migrated}、跳过 ${result.skipped}${result.cleanupFailures.length ? `、清理失败 ${result.cleanupFailures.length}` : ''}`),
      error => {
        if (migrationAbort.signal.aborted && error instanceof Error && error.name === 'AbortError') {
          log.info('存量对象键迁移已随插件卸载中止，下次启动可继续')
          return
        }
        log.error(`存量对象键迁移失败：${error instanceof Error ? error.message : String(error)}`)
      }
    )
    ctx.effect(() => async () => {
      migrationAbort.abort()
      await migrationTask
    }, 'legacy-object-key-migration')
  }
  return { store, acquisitions }
}
agentResourcesServer.inject = ['observe']
