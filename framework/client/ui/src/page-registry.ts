// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import type { SlotContribution } from './contracts/slot-contribution.js'
import { UI_NAVIGATION_API_VERSION, type UiPageContext } from './contracts/ui.js'
import { hostPages, cardRegions, pageTabs } from './contracts/ui-contributions.js'
import { navigationGroups, navigationNodes, validatePageNavigation, type NavigationGroupId } from './contracts/navigation.js'
import type { CustomPage } from './types.js'

import { navigationLocation } from './ui-navigation.js'
export type OwnedSlot = SlotContribution & { bundleId: string }

export type PageGroup = NavigationGroupId | 'settings'
export type LayoutKind = 'overview' | 'board' | 'catalog' | 'detail' | 'settings' | 'list'
export interface PageDefinition {
  id: string; title: string; groupId?: PageGroup; order: number; layout: LayoutKind
  route: string; icon?: string; parent?: string; visible?: (context: ClientContext) => boolean; contribution?: OwnedSlot
  navigation?: 'hidden'
  external?: { extensionId: string; pageId: string; version: string; identity: string }
}
export type ClientContext = UiPageContext
export interface PageRoute { path: string; objectId?: string; tab?: string; params?: Readonly<Record<string, string>> }
const page = (id: string, title: string, groupId: PageGroup | undefined, order: number, layout: LayoutKind = 'list'): PageDefinition => ({ id, title, groupId, order, layout, route: id, icon: ['home', 'work', 'agent', 'projects', 'insights', 'members', 'publications', 'subscriptions'].includes(id) ? id : 'appstore' })
export const builtinPages: PageDefinition[] = [
  page('home', '工作台', 'personal', 0, 'overview'), { ...page('work', '我的工作', undefined, 1), navigation: 'hidden' }, page('agent', 'Agent 管理', 'personal', 2), { ...page('agent-sessions', '会话管理', 'personal', 3), icon: 'sessions' },
  page('projects', '项目', 'team', 0, 'board'), page('insights', '洞察', 'team', 1), { ...page('members', '成员与角色', undefined, 2), navigation: 'hidden' }, { ...page('team-settings', '团队设置', 'team', 3, 'settings'), icon: 'settings' }, { ...page('connections', '企业连接', 'team', 4), icon: 'connections' },
  page('subscriptions', '我的资源', 'shared', 0), { ...page('resources', '资源广场', 'shared', 1, 'catalog'), icon: 'marketplace' }, page('publications', '我的发布', 'shared', 2),
  page('account', '个人信息', 'settings', 0, 'settings'), page('preferences', '偏好设置', 'settings', 1, 'settings'), page('settings', '客户端设置', 'settings', 2, 'settings'), page('diagnostics', '系统诊断', undefined, 3, 'settings'),
  { ...page('extensions', 'Teams 扩展', undefined, 0, 'catalog'), icon: 'extensions' },
  ...['collaboration', 'compat', 'knowledge', 'data', 'configuration', 'custom'].map((id, index) => page(id, ({ collaboration: '组织与协作', compat: 'Agent 生态兼容', knowledge: '知识管理与应用', data: '数据采集与开放', configuration: '配置管理', custom: '自定义应用管理' } as Record<string, string>)[id], undefined, index + 4)),
]
export function contributionRoute(bundleId: string, id: string) { return `extension/${encodeURIComponent(bundleId)}/${encodeURIComponent(id)}` }
function navigationOrder(page: PageDefinition): number {
  const index = navigationNodes.findIndex(node => node.kind === 'group' ? page.groupId === node.groupId : page.id === node.pageId)
  return index < 0 ? navigationNodes.length : index
}
function comparePages(a: PageDefinition, b: PageDefinition): number {
  const left = JSON.stringify([a.contribution?.bundleId ?? a.external?.extensionId ?? '', a.contribution?.id ?? a.external?.pageId ?? a.id])
  const right = JSON.stringify([b.contribution?.bundleId ?? b.external?.extensionId ?? '', b.contribution?.id ?? b.external?.pageId ?? b.id])
  return navigationOrder(a) - navigationOrder(b)
    || Number(!!a.contribution || !!a.external) - Number(!!b.contribution || !!b.external)
    || a.order - b.order || (left < right ? -1 : left > right ? 1 : 0)
}
export function registeredPages(slots: OwnedSlot[], context: ClientContext, externalPages: CustomPage[] = []): PageDefinition[] {
  for (const slot of slots) {
    validatePageNavigation(slot)
    if (slot.groupId !== undefined && (slot.slot !== 'page' || slot.hostPage !== undefined)) throw new Error('UI navigation groups require an independent page')
  }
  const nativePages = slots.filter(slot => slot.slot === 'settings' || slot.slot === 'page' && !slot.hostPage).map((slot): PageDefinition => ({ id: `${slot.bundleId}:${slot.id}`, route: contributionRoute(slot.bundleId, slot.id), title: slot.title, icon: slot.icon ?? 'appstore', groupId: slot.slot === 'settings' ? 'settings' : slot.groupId ?? 'custom', order: slot.order ?? 0, layout: slot.layout ?? 'detail', contribution: slot, navigation: slot.navigation, visible: context => visibleContribution(slot, context) }))
  const external = externalPages.map((item): PageDefinition => {
    if (item.uiApi !== undefined && item.uiApi !== UI_NAVIGATION_API_VERSION) throw new Error('External UI API is not supported')
    if (['groupId', 'icon', 'order', 'when'].some(field => Object.hasOwn(item, field)) && item.uiApi !== UI_NAVIGATION_API_VERSION) throw new Error('Extension navigation metadata requires UI API 5')
    validatePageNavigation(item)
    if ([item.id, item.pageId, item.title, item.version].some(value => typeof value !== 'string' || !value) || !['h5', 'miniapp'].includes(item.type)) throw new Error('Invalid external page identity')
    return { id: `${item.id}:${item.pageId}`, route: contributionRoute(item.id, item.pageId), title: item.title, groupId: item.groupId ?? 'custom', icon: item.icon ?? 'appstore', order: item.order ?? 0, layout: 'detail', visible: context => visibleContribution(item, context),
      external: { extensionId: item.id, pageId: item.pageId, version: item.version, identity: JSON.stringify([item.id, item.pageId, item.version, item.type, item.entry, item.path]) } }
  })
  const pages = [...builtinPages, ...nativePages, ...external]
  const routes = new Set<string>()
  for (const page of pages) { if (routes.has(page.route)) throw new Error(`重复页面路由：${page.route}`); routes.add(page.route) }
  return pages.filter(page => !page.visible || page.visible(context)).sort(comparePages)
}
export function admitPageContributions(slots: OwnedSlot[], context: ClientContext, externalPages: CustomPage[]) {
  const issues: string[] = []
  const admittedSlots = slots.filter(slot => {
    try { registeredPages([slot], context); return true }
    catch (cause) { issues.push(`${slot.bundleId}/${slot.id}: ${cause instanceof Error ? cause.message : String(cause)}`); return false }
  })
  const admittedExternal = externalPages.filter(item => {
    try { registeredPages([], context, [item]); return true }
    catch (cause) { issues.push(`${item.id}/${item.pageId}: ${cause instanceof Error ? cause.message : String(cause)}`); return false }
  })
  const nativeRoute = (slot: OwnedSlot) => slot.slot === 'settings' || slot.slot === 'page' && !slot.hostPage ? contributionRoute(slot.bundleId, slot.id) : undefined
  const externalRoute = (item: CustomPage) => contributionRoute(item.id, item.pageId)
  const routeCounts = new Map<string, number>()
  for (const route of [...admittedSlots.map(nativeRoute), ...admittedExternal.map(externalRoute)]) if (route) routeCounts.set(route, (routeCounts.get(route) ?? 0) + 1)
  const duplicates = new Set([...routeCounts].filter(([, count]) => count > 1).map(([route]) => route))
  for (const route of duplicates) issues.push(`重复页面路由：${route}`)
  return { slots: admittedSlots.filter(slot => !duplicates.has(nativeRoute(slot) ?? '')), externalPages: admittedExternal.filter(item => !duplicates.has(externalRoute(item))), issues }
}
export function parseRoute(hash: string): PageRoute {
  const location = navigationLocation(hash)
  const path = location.path.startsWith('app-') ? `custom:${location.path.slice(4)}` : location.path
  return { path, objectId: location.params.object, tab: location.params.tab, params: location.params }
}
export function routeHash(route: PageRoute): string {
  const query = new URLSearchParams(route.params)
  if (route.objectId) query.set('object', route.objectId)
  if (route.tab) query.set('tab', route.tab)
  return `#${route.path}${query.size ? `?${query}` : ''}`
}
export function pageRouteHash(page: Pick<PageDefinition, 'route' | 'groupId' | 'contribution' | 'external'>, context?: Partial<ClientContext>): string {
  const team = page.groupId === 'team' && !page.contribution && !page.external && context?.teamId
  return routeHash({ path: page.route, ...(team ? { params: { team } } : {}) })
}
export function breadcrumbs(page: PageDefinition | undefined, route: PageRoute): string[] {
  if (!page) return ['页面不可用']
  const groupTitle = page.groupId === 'settings' ? '个人信息' : navigationGroups.find(group => group.id === page.groupId)?.title
  const tabs: Record<string, string> = page.id === 'extensions' ? { market: '扩展市场', mine: '我的扩展', publish: '扩展发布' } : { overview: '概览', work: '工作项', artifacts: '资料与成果' }
  return [...(groupTitle && groupTitle !== page.title ? [groupTitle, page.title] : [page.title]), ...(route.objectId ? [route.objectId] : []), ...(route.tab ? [tabs[route.tab] ?? route.tab] : [])]
}

export function routeIssue(page: PageDefinition | undefined, route: PageRoute, _context: ClientContext): string | undefined {
  if (!page) return undefined
  if (pageTabs[page.id] && route.tab && !pageTabs[page.id].some(tab => tab.id === route.tab)) return '页面页签不存在。'
  if (page.id === 'extensions' && route.tab && !['market', 'mine', 'publish'].includes(route.tab)) return 'Teams 扩展页签不存在。'
  return undefined
}

export function visibleContribution(slot: Pick<SlotContribution, 'when'>, context: ClientContext): boolean {
  return (!slot.when?.team || !!context.teamId) && (!slot.when?.previewOnly || context.preview) && (!slot.when?.device || slot.when.device === context.device)
}

export function compareContributions(a: OwnedSlot, b: OwnedSlot): number {
  const left = JSON.stringify([a.bundleId, a.id]), right = JSON.stringify([b.bundleId, b.id])
  return (a.order ?? 0) - (b.order ?? 0) || (left < right ? -1 : left > right ? 1 : 0)
}
export function resolveRegionTabs(slots: OwnedSlot[], target: string, context: ClientContext) {
  return slots.filter(item => item.slot === 'region' && item.target === target && visibleContribution(item, context))
    .sort(compareContributions)
    .map(item => ({
      key: `extension:${encodeURIComponent(item.bundleId)}:${encodeURIComponent(item.id)}`,
      title: item.title,
      bundleId: item.bundleId,
      contributionId: item.id,
      ...(item.order !== undefined ? { order: item.order } : {}),
      item,
    }))
}

export interface ResolvedContribution { item: OwnedSlot; context: ClientContext; workspace: boolean; showTitle: boolean }
export function resolvePageHeader(page: PageDefinition | undefined, slots: OwnedSlot[], context: ClientContext, area: 'header' | 'header-actions' | 'header-tools' = 'header'): { entries: ResolvedContribution[]; issue?: string } {
  const targetPageId = page?.id.replace(/:/g, '.')
  const providers = targetPageId ? slots.filter(item => item.slot === 'region' && item.target === `${area}.${targetPageId}` && visibleContribution(item, context)) : []
  if (providers.length > 1) return { entries: [], issue: '顶栏内容提供者冲突。' }
  return { entries: providers.map(item => ({ item, context, workspace: false, showTitle: false })) }
}

export function resolveNavigation(page: PageDefinition, slots: OwnedSlot[], context: ClientContext): { entries: ResolvedContribution[]; issue?: string } {
  return resolveHostRegion(`navigation.${page.id}`, slots, context)
}
export function resolveHostRegion(target: string, slots: OwnedSlot[], context: ClientContext): { entries: ResolvedContribution[]; issue?: string } {
  const providers = slots.filter(item => item.slot === 'region' && item.target === target && visibleContribution(item, context))
  if (providers.length > 1) return { entries: [], issue: '导航内容提供者冲突。' }
  return { entries: providers.map(item => ({ item, context, workspace: false, showTitle: false })) }
}
export function resolveHostRegions(target: string, slots: OwnedSlot[], context: ClientContext): ResolvedContribution[] {
  const localContext: ClientContext = { device: context.device, preview: context.preview }
  return slots
    .filter(item => item.slot === 'region' && item.target === target && visibleContribution(item, localContext))
    .sort(compareContributions)
    .map(item => ({ item, context: localContext, workspace: false, showTitle: false }))
}
export interface PageComposition {
  entries: ResolvedContribution[]; cards: ResolvedContribution[]; issue?: string
  ownsHeading: boolean; fullWorkspace: boolean
}
export function resolveComposition(page: PageDefinition | undefined, route: PageRoute, slots: OwnedSlot[], context: ClientContext): PageComposition {
  const result: PageComposition = { entries: [], cards: [], ownsHeading: false, fullWorkspace: false }
  const issue = routeIssue(page, route, context)
  if (issue) return { ...result, issue }
  const legacyId = route.path.startsWith('bundle:') ? route.path.slice(7) : route.path.startsWith('bundle-') ? route.path.slice(7) : undefined
  let candidates: OwnedSlot[]
  if (legacyId !== undefined) {
    candidates = slots.filter(item => item.bundleId === legacyId && item.slot === 'page')
    if (candidates.length !== 1) return { ...result, issue: '旧插件入口没有唯一页面，请从页面导航进入。' }
  } else if (page?.contribution) candidates = [page.contribution]
  else if (page) candidates = slots.filter(item => item.slot === 'page' && item.hostPage === page.id && (!pageTabs[page.id] || (item.hostTab ?? pageTabs[page.id][0].id) === (route.tab ?? pageTabs[page.id][0].id)))
  else return result
  const contextFor = (item: OwnedSlot): ClientContext => hostPages[item.hostPage ?? '']?.context === 'local'
    ? { device: context.device, preview: context.preview, ...(item.hostTab ? { tab: item.hostTab } : {}) } : context
  candidates = candidates.filter(item => visibleContribution(item, contextFor(item))).sort((a, b) => Number(a.region === 'additional') - Number(b.region === 'additional') || compareContributions(a, b))
  const mains = candidates.filter(item => (item.region ?? 'main') === 'main')
  if (mains.length > 1) return { ...result, issue: '页面主内容提供者冲突。请停用多余贡献。' }
  result.ownsHeading = mains.length === 1 && hostPages[mains[0].hostPage ?? '']?.heading === 'main'
  result.fullWorkspace = candidates.length === 1 && candidates[0].workspace === 'full'
  result.entries = candidates.map(item => ({ item, context: contextFor(item), workspace: item.workspace === 'full', showTitle: !!item.hostPage && item.region === 'additional' }))
  if (page) result.cards = slots.filter(item => item.slot === 'card' && cardRegions[item.target as keyof typeof cardRegions]?.page === page.id && visibleContribution(item, context)).sort(compareContributions).map(item => ({ item, context, workspace: false, showTitle: false }))
  return result
}
