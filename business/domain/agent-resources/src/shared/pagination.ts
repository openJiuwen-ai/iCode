// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isSharedResourceCategory, type PublishedResource, type ResourcePageQuery, type CatalogPageQuery, type ResourcePageMeta, type ResourcePage } from '@icode-teams/internal-agent-domain/agent-resources'
export type { ResourcePageQuery, CatalogPageQuery, ResourcePageMeta, ResourcePage } from '@icode-teams/internal-agent-domain/agent-resources'

export const resourcePageSizes = [10, 20, 50, 100] as const
export const resourceQueryTextLimit = 200
const invalid = (): never => { throw Object.assign(new Error('无效资源分页查询'), { status: 400 }) }
export function checkedResourcePageQuery(value: unknown, catalog = false): CatalogPageQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid()
  const query = value as Record<string, unknown>
  const allowed = ['page', 'pageSize', 'keyword', 'category', ...(catalog ? ['toolType', 'groupId', 'scope', 'sort'] : [])]
  if (Object.keys(query).some(key => !allowed.includes(key)) || !Number.isSafeInteger(query.page) || Number(query.page) < 1
    || !resourcePageSizes.some(size => size === query.pageSize)) return invalid()
  for (const key of ['keyword', 'toolType', 'groupId']) if (query[key] !== undefined && (typeof query[key] !== 'string' || String(query[key]).length > resourceQueryTextLimit || String(query[key]).includes('\0'))) return invalid()
  if (query.category !== undefined && !isSharedResourceCategory(query.category)
    || query.scope !== undefined && !['private', 'group', 'public'].includes(String(query.scope))
    || query.sort !== undefined && !['recent', 'name'].includes(String(query.sort))) return invalid()
  return { ...query, ...(query.keyword !== undefined ? { keyword: String(query.keyword).trim() } : {}) } as unknown as CatalogPageQuery
}
export function checkedResourcePageMeta(value: unknown, itemCount: number): ResourcePageMeta {
  const meta = value as ResourcePageMeta | undefined
  if (!meta || !Number.isSafeInteger(meta.page) || meta.page < 1 || !resourcePageSizes.some(size => size === meta.pageSize)
    || !Number.isSafeInteger(meta.total) || meta.total < 0 || meta.page > Math.max(1, Math.ceil(meta.total / meta.pageSize))
    || itemCount !== Math.min(meta.pageSize, Math.max(0, meta.total - (meta.page - 1) * meta.pageSize))) throw new Error('资源分页回复无效，请检查组件版本')
  return meta
}
export function resourcePage<T>(items: readonly T[], query: ResourcePageQuery): ResourcePage<T> {
  const total = items.length, page = Math.min(query.page, Math.max(1, Math.ceil(total / query.pageSize)))
  return { items: items.slice((page - 1) * query.pageSize, page * query.pageSize), pagination: { page, pageSize: query.pageSize, total } }
}
export function matchesResourceQuery(item: { name: string; category: string; description?: string }, query: ResourcePageQuery, keyword = query.keyword?.toLocaleLowerCase('zh-CN')): boolean {
  return isSharedResourceCategory(item.category) && (!query.category || item.category === query.category)
    && (!keyword || `${item.name} ${item.description ?? ''}`.toLocaleLowerCase('zh-CN').includes(keyword))
}
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const nameOrder = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
export const latestAvailableVersion = (item: Pick<PublishedResource, 'versions'>) => item.versions.findLast(version => !version.withdrawn)
export function catalogResourcePage(items: readonly PublishedResource[], query: CatalogPageQuery): ResourcePage<PublishedResource> {
  const keyword = query.keyword?.toLocaleLowerCase('zh-CN')
  const filtered = items.filter(item => (!query.toolType || item.toolType === null || item.toolType === query.toolType)
    && (!query.groupId || item.owner.kind === 'group' && item.owner.groupId === query.groupId || item.visibility.kind === 'group' && item.visibility.groupId === query.groupId)
    && (!query.scope || item.visibility.kind === query.scope) && matchesResourceQuery(item, query, keyword))
  if (query.sort === 'name') {
    filtered.sort((a, b) => nameOrder.compare(a.name, b.name) || compareText(a.name, b.name) || compareText(a.id, b.id))
    return resourcePage(filtered, query)
  }
  const recent = filtered.map(item => ({ item, time: latestAvailableVersion(item)?.createdAt }))
  recent.sort((a, b) => Number(Boolean(b.time)) - Number(Boolean(a.time))
    || compareText(b.time ?? b.item.createdAt, a.time ?? a.item.createdAt) || compareText(a.item.id, b.item.id))
  const page = resourcePage(recent, query)
  return { items: page.items.map(entry => entry.item), pagination: page.pagination }
}
export function publicationResourcePage(items: readonly PublishedResource[], query: ResourcePageQuery): ResourcePage<PublishedResource> {
  return resourcePage(items.filter(item => matchesResourceQuery(item, query)).sort((a, b) =>
    compareText(b.versions.at(-1)?.createdAt ?? b.createdAt, a.versions.at(-1)?.createdAt ?? a.createdAt) || compareText(a.id, b.id)), query)
}
