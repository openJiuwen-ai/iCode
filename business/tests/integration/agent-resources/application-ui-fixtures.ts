// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { checkedResourcePageQuery, catalogResourcePage, publicationResourcePage, resourcePage, matchesResourceQuery } from '../../../domain/agent-resources/src/shared/pagination.js'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { applicationFreshness, catalogSourceSkill, configurationApplicationKey, type ConfigurationCatalog, type LocalApplicationView, type ResourceApplyRelation, type ResourceApplyTarget, type ResourceApplyView } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { parseChrysApplicationNativeId } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { pendingApplicationCount, projectMarketAcquisition, projectSquareAcquisition, projectLocalCards } from '../../../domain/agent-resources/src/client/resource-policy.js'
import { restoreHistoryPage, publicationManagementPage, type PublicationGroup } from '../../../domain/agent-resources/src/service/publication-policy.js'
import type { PublishedResource } from '@icode-teams/internal-agent-domain/agent-resources'

export async function marketCardBoxes(page: Page, view: 'grid' | 'list', count: number) {
  const sample = await page.waitForFunction(({ selector, count, height }) => {
    if (height !== undefined && innerHeight !== height) return null
    const results = document.querySelector('[data-resource-results]')
    if (!results || results.getAttribute('aria-busy') === 'true') return null
    const cards = Array.from(results.querySelectorAll(selector))
    if (cards.length !== count || !cards.every(card => card.querySelector('.resource-description'))) return null
    const boxes = cards.map(card => card.getBoundingClientRect())
    if (boxes.some((box, i) => !box.height || !box.width || getComputedStyle(cards[i]).visibility !== 'visible')) return null
    return boxes.map(({ height, y }) => ({ height, y }))
  }, { selector: view === 'grid' ? '.resource-card' : '.resource-row', count, height: page.viewportSize()?.height })
  try { return (await sample.jsonValue())! } finally { await sample.dispose() }
}

export async function waitForTooltipSettled(page: Page) {
  await page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll<HTMLElement>('[role="tooltip"]')]
    return nodes.length > 0 && nodes.every(node => {
      const box = node.getBoundingClientRect()
      return !/ant-zoom-big-fast-(appear|enter|leave)/.test(node.parentElement?.className ?? '') && box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
    })
  })
}

export async function captureResourceUi(page: Page, name: string) {
  const directory = process.env.ICODE_UI_SCREENSHOTS
  if (!directory) return
  await mkdir(directory, { recursive: true })
  if (await page.getByRole('tooltip').count()) await waitForTooltipSettled(page)
  await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true, animations: 'disabled' })
}

export function publicationUiReadFixture(body: Record<string, unknown>, reply: unknown, identity: { subject: string; groups: PublicationGroup[] }) {
  if (!Array.isArray(reply)) return reply
  const resources = reply as PublishedResource[], roster = new Map(identity.groups.map(group => [group.id, group]))
  if (body.action === 'publication.page') {
    const full = publicationManagementPage(resources, identity.subject, roster)
    const selected = publicationResourcePage(full.cards.map(card => card.publication), checkedResourcePageQuery(body.query))
    const cards = new Map(full.cards.map(card => [card.publication.id, card]))
    return { ...full, cards: selected.items.map(item => cards.get(item.id)), pagination: selected.pagination }
  }
  if (body.action === 'publication.detail') return publicationManagementPage(resources, identity.subject, roster, new Set([String(body.id)]))
  if (body.action !== 'publication.list' || body.view !== 'management') return reply
  return publicationManagementPage(resources, identity.subject, roster)
}

export function resourceUiReadFixture(body: Record<string, unknown>, reply: any, local: any, subject = 'user-a'): any {
  if (reply?.guard === 'resource-library-status-v1') return reply
  const inventory = local && { acquired:[],published:[],subscriptions:[],derived:[],...local }
  if (body.action === 'catalog.page' && Array.isArray(reply)) {
    if (!inventory) throw new Error('Square page fixture requires its declared inventory')
    const page = catalogResourcePage(reply, checkedResourcePageQuery(body.query, true))
    return { ...projectSquareAcquisition(page.items, inventory), pagination: page.pagination }
  }
  if (body.action === 'catalog.owners' && Array.isArray(reply)) return reply.filter(item => (body.ids as string[]).includes(item.id)).map(({ id, owner }) => ({ id, owner }))
  if (['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(body.action))) {
    if (!reply?.catalog) throw new Error('Local page fixture requires a declared resource inventory')
    const full = resourceUiReadFixture({ action: 'local.list' }, reply, reply, subject)
    if (body.action === 'local.names') return full.catalog.resources.map((item: any) => item.name)
    if (body.action === 'local.publication-versions') return [...new Set([...full.acquired, ...full.published].filter(item => item.publicationId === body.publicationId).map(item => item.version))]
    const selected = body.action === 'local.page' ? resourcePage(full.catalog.resources.filter((item: any) => matchesResourceQuery(item, checkedResourcePageQuery(body.query))).reverse(), checkedResourcePageQuery(body.query))
      : { items: full.catalog.resources.filter((item: any) => item.id === body.localId) }
    const items = selected.items as any[], ids = new Set(items.map(item => item.id))
    if (body.action === 'local.detail' && !items.length) throw new Error('Fixture resource does not exist')
    const rows = (entries: any[]) => entries.filter(entry => ids.has(entry.localId))
    const result = { ...full, catalog: { ...full.catalog, resources: items, applications: full.catalog.applications.filter((link: any) => ids.has(link.resourceId)) },
      acquired: rows(full.acquired), published: rows(full.published), derived: rows(full.derived), subscriptions: rows(full.subscriptions), applied: rows(full.applied),
      cards: Object.fromEntries(items.map(item => [item.id, full.cards[item.id]])) }
    return body.action === 'local.detail' ? result : { ...result, pagination: 'pagination' in selected ? selected.pagination : undefined,
      summary: { resourceCount: full.catalog.resources.length, hasAcquiredOrPublished: !!(full.acquired.length || full.published.length), names: full.catalog.resources.map(({ id, name, category }: any) => ({ id, name, category })) } }
  }
  if (body.action === 'local.content-check' && reply?.changed === undefined) {
    const resource = local?.catalog.resources.find((item: any) => item.id === body.localId)
    if (!resource) throw new Error('Content-check UI fixture requires a declared local resource')
    const cards = local.cards
    const missing = !!local.missing?.includes(resource.id)
    return { localId: resource.id, resourceRevision: resource.revision, contentKey: 'c'.repeat(64), changed: missing, canCopy: !missing, ...(missing ? { problem: '缺少主文件 SKILL.md' } : {}), ...(cards[resource.id]?.recovery ? { recovery: cards[resource.id]!.recovery } : {}), ...local.contentChecks?.[resource.id] }
  }
  if (body.action === 'local.apply' && reply?.appliedRevision) {
    const owner = body.owner as { adapterId: string; instanceId: string } | undefined
    if (!owner || typeof owner.adapterId !== 'string' || typeof owner.instanceId !== 'string') throw new Error('Application UI fixture requires an explicit owner')
    return {...reply,target:reply.target ?? JSON.stringify([owner.adapterId,owner.instanceId]),...(body.applicationRecord && !reply.applicationRecord ? {applicationRecord:{status:'recorded'}} : {})}
  }
  if (body.action === 'catalog.list' && body.view === 'acquisition' && Array.isArray(reply)) {
    if (!inventory) throw new Error('Square UI fixture requires its declared local inventory')
    return projectSquareAcquisition(reply,inventory)
  }
  if (body.action === 'resource.detail') {
    if (!inventory || !reply || reply.id !== body.id) throw new Error('Resource detail UI fixture requires the exact publication and local inventory')
    return projectSquareAcquisition([reply],inventory)
  }
  if (body.action === 'market.list' && body.view === 'acquisition' && !reply?.guard) {
    if (reply.state === 'ok' && !inventory) throw new Error('Market UI fixture requires its declared local inventory')
    return reply.state === 'ok' ? projectMarketAcquisition(reply,body.kind === 'skill' ? 'skill-market' : 'mcp-market',inventory) : {...reply,contractVersion:1,guard:'acquisition-page-v1'}
  }
  if (body.action === 'acquisition.list' && body.view === 'restore' && Array.isArray(reply)) return restoreHistoryPage(reply,subject)
  if (['resource.obtain','resource.subscribe','acquisition.restore'].includes(String(body.action)) && !reply?.guard) {
    const base = {contractVersion:1,guard:'acquisition-v1',warnings:[],copies:[],...reply}
    if (reply.state === 'ok' && (Array.isArray(reply.acquired) || reply.localId)) {
      const root = reply.acquired?.at(-1), link = inventory && [...inventory.acquired,...inventory.published].find((x:any) => x.publicationId === root?.id)
      const localId = reply.localId ?? link?.localId ?? 'ui-fixture-accepted-resource'
      const pendingSync = inventory?.catalog.resources.some((x:any) => x.id === localId) ? {state:'known',count:pendingApplicationCount(inventory,localId)} : {state:'known',count:0}
      return {...base,localId,version:root?.version ?? body.version ?? '1.0.0',acquired:reply.acquired ?? [{id:'ui-fixture-publication',version:body.version ?? '1.0.0'}],credentials:reply.credentials ?? [],pendingSync,accountHistory:{state:'recorded',kind:body.action === 'resource.subscribe' ? 'market' : 'shared'}}
    }
    if (reply.state === 'conflict' && (reply.conflicts?.length || reply.conflict)) {
      const conflicts = reply.conflicts ?? [reply.conflict]
      return {...base,conflicts,message:reply.message ?? '本地内容已修改',basis:{channel:'ui-fixture-accepted-plan',conflicts,targets:conflicts.map((c:any) => ({publicationId:c.id,version:c.nextVersion,localId:c.localId,sourceKey:'ui-fixture-source'}))}}
    }
  }
  if (body.action === 'local.list' && reply?.catalog && !Object.hasOwn(reply, 'cards')) {
    const catalog = reply.catalog as ConfigurationCatalog
    const view: LocalApplicationView = { resources: {}, applications: {} }
    for (const resource of catalog.resources) {
      view.resources[resource.id] = catalogSourceSkill(catalog, resource) ? { allowed: false, reason: '来源 Skill 请先另存本地副本' } : { allowed: true }
    }
    for (const link of catalog.applications) {
      const resource = catalog.resources.find(resource => resource.id === link.resourceId)
      if (!resource) throw new Error('UI fixture application has no resource')
      view.applications[configurationApplicationKey(link)] = applicationFreshness(resource, link)
    }
    const state = { acquired: [], derived: [], published: [], subscriptions: [], missing: [], applied: [], ...reply, applicationView: reply.applicationView ?? view }
    state.acquired = state.acquired.map((row: any) => ({ sha256: 'a'.repeat(64), ...row }))
    state.published = state.published.map((row: any) => ({ sha256: 'a'.repeat(64), ...row }))
    return { ...state, cards: projectLocalCards(state) }
  }
  if (body.action !== 'local.apply-targets' || !Array.isArray(reply?.targets) || Object.hasOwn(reply, 'resourceRevision')) return reply
  const resource = local?.catalog.resources.find((item: any) => item.id === body.localId)
  if (!resource) throw new Error('UI target fixture requires a local resource snapshot')
  const relations: ResourceApplyRelation[] = local.catalog.applications.filter((link: any) => link.resourceId === resource.id).map((link: any) => ({ ...link, key: configurationApplicationKey(link), state: applicationFreshness(resource, link), label: '未解析目标', syncDisabledReason: '目标实例未接入' }))
  if (reply.targets.some((target: any) => target.skillSource === 'shared')) return { contractVersion: 2, targets: [], relations, catalogRevision: local.catalog.revision, resourceRevision: resource.revision, eligibility: { allowed: false, reason: '此 Skill 来自 Agent 工具目录；请先另存本地副本，再应用副本。' } }
  const targets = reply.targets.map((original: any) => {
    const target: ResourceApplyTarget = { ...original, target: original.target ?? JSON.stringify([original.owner.adapterId, original.owner.instanceId]), rows: [], requiresCredentials: original.requiresCredentials ?? [], requiresParameters: original.requiresParameters ?? [] }
    const related = relations.filter(relation => relation.target === target.target)
    const layout: Array<[string | undefined, string]> = original.applicationTargets?.length ? original.applicationTargets : [[undefined, '应用此目标']]
    for (const [role, label] of layout) {
      const matches = related.filter(relation => role === undefined || parseChrysApplicationNativeId(relation.nativeId)?.role === role)
      for (const [index, relation] of (matches.length ? matches : [undefined]).entries()) {
        const rowLabel = matches.length > 1 ? `${role === undefined ? '' : label + ' · '}应用 ${index + 1}` : label
        const applied = relation !== undefined || (role === undefined ? original.applied : original.appliedApplicationTargets?.includes(role))
        const state = relation?.state ?? (applied ? 'current' : 'unapplied')
        const rowId = JSON.stringify([resource.id, target.target, role ?? null, relation?.nativeId ?? null])
        target.rows.push({ rowId, label: rowLabel, ...(role === undefined ? {} : { applicationTarget: role }), ...(relation ? { expectedNativeId: relation.nativeId } : {}), relationState: state, action: target.disabledReason ? 'none' : state === 'unapplied' ? 'apply' : state === 'outdated' ? 'sync' : 'none', ...(target.disabledReason ? { disabledReason: target.disabledReason } : {}), applicationKeys: relation ? [relation.key] : [], requiresCredentials: target.requiresCredentials, requiresParameters: target.requiresParameters })
        if (relation) { relation.rowId = rowId; relation.label = role === undefined && related.length === 1 ? target.name : rowLabel; if (target.disabledReason) relation.syncDisabledReason = target.disabledReason; else delete relation.syncDisabledReason }
      }
    }
    return target
  })
  const view: ResourceApplyView = { contractVersion: 2, targets, relations, catalogRevision: local.catalog.revision, resourceRevision: resource.revision, eligibility: { allowed: true } }
  return view
}

export async function launchResourceUiBrowser() {
  const browser = await launchTestBrowser()
  return {
    ...browser,
    async newPage(options?: Parameters<typeof browser.newPage>[0]) {
      const page = await browser.newPage(options)
      await page.exposeFunction('__resourceApplicationFixture', resourceUiReadFixture)
      await page.exposeFunction('__resourcePublicationFixture', publicationUiReadFixture)
      return page
    },
  }
}

export const resourceUiStateFixture = `
const resourceStateLifetime = new AbortController();
const resourceStateListeners = new Set();
let resourceIdentitySnapshot = { revision: 1, status: 'ready', value: {identity: {contractVersion:1,subject:'user-a',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'fixture-1'} };
window.setResourceIdentity = snapshot => { resourceIdentitySnapshot = snapshot; for (const listener of resourceStateListeners) listener(); };
const resourceState = {signal:resourceStateLifetime.signal,read(ref){if(ref.id!=='account-access.identity')throw new Error('Unexpected state');return resourceIdentitySnapshot},subscribe(ref,listener){if(ref.id!=='account-access.identity')throw new Error('Unexpected state');resourceStateListeners.add(listener);return()=>resourceStateListeners.delete(listener)},request(){throw new Error('Unexpected state request')},discover(){throw new Error('Unexpected discovery')},subscribeContributions(){throw new Error('Unexpected discovery subscription')}};
`

export const applicationFixtureHandler = `${resourceUiStateFixture}
let fixtureLocal;
const fixtureAdapters = { adapters: [
  { id: 'chrys', name: 'iCode', uiBundleId: 'agent-adapter-icode', actions: [] },
  { id: 'codex', name: 'Codex', uiBundleId: 'agent-adapter-codex', actions: [] },
  { id: 'opencode', name: 'OpenCode', uiBundleId: 'agent-adapter-opencode', actions: [] },
  { id: 'pi', name: 'Pi', uiBundleId: 'agent-adapter-pi', actions: [] },
  { id: 'dsh', name: 'DeepSeek Harness', uiBundleId: 'agent-adapter-dsh', actions: [] },
  { id: 'claude-code', name: 'Claude Code', uiBundleId: 'agent-adapter-claude-code', actions: [] },
  { id: 'agy', name: 'Antigravity CLI', uiBundleId: 'agent-adapter-agy', actions: [] },
] };
const fixtureHandle=async(body)=>{
 if(body.action==='local.adapters')return fixtureAdapters;
 if(body.action==='local.content-check')return window.__resourceApplicationFixture(body,undefined,fixtureLocal);
 // Existing fixture handles describe full inventories, not production transports. Map each new read explicitly to its fixture data source.
 const sourceAction={'catalog.page':'catalog.list','catalog.owners':'catalog.list','publication.page':'publication.list','publication.detail':'publication.list','local.page':'local.list','local.detail':'local.list','local.names':'local.list','local.publication-versions':'local.list'}[body.action];
 const reply=await handle(sourceAction?{...body,action:sourceAction}:body);
 if(reply?.guard==='resource-library-status-v1')return reply;
 if(body.action==='local.list'||sourceAction==='local.list')fixtureLocal=await window.__resourceApplicationFixture({action:'local.list'},reply,reply);
 if(body.action==='catalog.page'||body.action==='resource.detail'||(body.action==='catalog.list'||body.action==='market.list')&&body.view==='acquisition')fixtureLocal=await handle({action:'local.list'});
 const projected=await window.__resourceApplicationFixture(body,reply,fixtureLocal,resourceIdentitySnapshot.value?.identity?.subject);
 if(body.action==='local.list')fixtureLocal=projected;
 return projected;
};
`
