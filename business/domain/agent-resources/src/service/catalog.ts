// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { isSharedResourceCategory, type CatalogPageQuery, type CatalogUpdateRequest, type CatalogUpdateResult, type PublishedResource } from '@icode-teams/internal-agent-domain/agent-resources'
import { catalogResourcePage, latestAvailableVersion } from '../shared/pagination.js'
import { validUpdateVersion } from '../shared/validation.js'
import { canManage, type PublicationGroup } from './publication-policy.js'

type Roster = ReadonlyMap<string, PublicationGroup>

export function canRead(item: PublishedResource, subject: string, roster: Roster): boolean {
  if (item.status !== 'published') return canManage(item, subject, roster)
  return item.visibility.kind === 'public' || item.owner.kind === 'personal' && item.owner.subject === subject || item.owner.kind === 'group' && roster.has(item.owner.groupId) || item.visibility.kind === 'group' && roster.has(item.visibility.groupId)
}

export function catalogReader(subject: string, roster: Roster) {
  function visible(item: PublishedResource) {
    return item.status === 'published' && isSharedResourceCategory(item.category) && canRead(item, subject, roster)
      && (canManage(item, subject, roster) || item.versions.some(version => !version.withdrawn))
  }
  function project(item: PublishedResource) {
    return canManage(item, subject, roster) ? item : { ...item, versions: item.versions.filter(version => !version.withdrawn) }
  }
  function detail(item: PublishedResource) {
    return visible(item) ? project(item) : null
  }
  function page(items: readonly PublishedResource[], query: CatalogPageQuery) {
    const selected = catalogResourcePage(items.filter(visible), query)
    return { items: selected.items.map(project), pagination: selected.pagination }
  }
  function checkUpdate(items: readonly PublishedResource[], { publicationId, recordedVersion }: CatalogUpdateRequest): CatalogUpdateResult {
    const source = items.find(item => item.id === publicationId)
    const item = source && detail(source)
    if (!item) return { state: 'unavailable', publicationId, recordedVersion }
    if (!item.versions.every(validUpdateVersion)) throw new Error('资源广场来源或版本回复无效')
    const identity = { publicationId, recordedVersion, category: item.category, toolType: item.toolType }
    const latest = latestAvailableVersion(item)
    if (!latest) return { state: 'no-version', ...identity }
    const { version, sha256, bytes, publishedBy } = latest
    return {
      state: 'ready', ...identity, recordedVersionVisible: item.versions.some(entry => entry.version === recordedVersion),
      candidate: { version, sha256, bytes, ...(publishedBy !== undefined ? { publishedBy } : {}) },
    }
  }
  return { visible, detail, page, checkUpdate }
}
