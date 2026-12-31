// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { testGate } from '../../../../engineering/testing/async.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import {
  assertLocatorChecked,
  assertLocatorCount,
  assertLocatorDisabled,
  assertLocatorInnerText,
  launchTestBrowser,
  selectAntdOption,
  waitForAntdOverlayHidden,
} from '../../../../engineering/testing/browser.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import type { ClientComponentsSnapshot } from '../../../../framework/shared/plugin-contracts/client-components.js'
import type { ClientRequestIdentity } from '../../../../framework/shared/plugin-contracts/calls.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { packEnterpriseConnections } from '../../../domain/enterprise-connections/pack.js'
import {
  checkedExternalRecordListResponse,
  checkedExternalSectionResponse,
  checkedExternalSourceDescriptor,
  checkedExternalSourceFacets,
  EXTERNAL_RECORDS_CAPABILITY,
  EXTERNAL_RECORDS_DISPATCH_ACTIONS,
  EXTERNAL_RECORDS_ERROR_CODES,
  externalRecordNotFound,
  externalRecordsResponseTooLarge,
  extractRecordKeyFromLink,
  formatExternalMaterialTitle,
  type ExternalAuthSource,
  type ExternalRecordDetail,
  type ExternalRecordListResult,
  type ExternalSourceDescriptor,
} from '../../../../framework/shared/plugin-contracts/external-records.js'
import {
  checkedSourceMappingHints,
  checkedTaskExternalSourceProjection,
} from '../../../domain/team-collaboration/contracts/task-kernel.js'
import {
  checkedExternalRecordsCommand,
  EXTERNAL_RECORDS_CALL_TIMEOUT_MS,
  EXTERNAL_RECORDS_MAX_BATCH_SIZE,
  type ExternalProviderStatus,
} from '../../../domain/enterprise-connections/src/client/external-records-commands.js'
import { createExternalDataSourceHub } from '../../../domain/enterprise-connections/src/client/external-records-hub.js'
import { buildTaskExternalSourceProjection, normalizeTaskMaterialLinkUrl, sanitizeTaskMaterialTitle, type TaskExternalImportCandidate, type TaskExternalRecordsInput } from '@icode-teams/plugin-sdk/ui/workspace'

const identityA: ClientRequestIdentity = { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` }
const identityB: ClientRequestIdentity = { contractVersion: 1, subject: 'bob', serviceBindingId: `sha256:${'a'.repeat(64)}` }

const sampleDescriptorA: ExternalSourceDescriptor = {
  displayName: '缺陷工单',
  itemLabel: '工单',
  match: { keyPrefixes: ['BUG'] },
  views: [
    { key: 'myTodos', label: '我的待办', default: true },
    { key: 'myCreate', label: '我创建的' },
  ],
  sections: [
    { key: 'comments', label: '评论' },
    { key: 'changes', label: '关联变更' },
  ],
}

const sampleDescriptorB: ExternalSourceDescriptor = {
  displayName: '研发需求',
  itemLabel: '需求',
  match: { keyPrefixes: ['REQ'], urlHosts: ['req.example.internal'] },
  views: [{ key: 'assigned', label: '指派给我', default: true }],
}

function componentsStore(initial: ClientComponentsSnapshot['components']) {
  let revision = 1
  let snapshot: ClientComponentsSnapshot = { contractVersion: 1, revision, ready: true, components: initial }
  const listeners = new Set<() => void>()
  return {
    components: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    update(next: ClientComponentsSnapshot['components']) {
      snapshot = { contractVersion: 1, revision: ++revision, ready: true, components: next }
      for (const listener of listeners) listener()
    },
  }
}

function sampleDetail(key: string, overrides: Partial<ExternalRecordDetail> = {}): ExternalRecordDetail {
  return {
    key,
    title: `条目摘要 ${key}`,
    url: `https://tracker.example.internal/item/${key}`,
    status: '处理中',
    badge: { text: '严重', tone: 'error' },
    subtitle: '平台产品 · 处理人：张三 · 创建人：李四',
    owner: '张三',
    attributes: [
      { label: '产品', value: 'iCode Teams' },
      { label: '影响范围', value: '全量构建节点' },
    ],
    ...overrides,
  }
}

caseTest('external-records contract validation, structured link matching and generic material helpers enforce strict boundaries', {
  category: 'unit',
  reason: 'Verifies input guards (rejecting raw tokens, bad providerIds and oversized batches), backtracking-free structured link extraction and generic task link normalization.',
}, () => {
  checkpoint.deepEqual(checkedExternalRecordsCommand({ action: 'datasource.providers' }), { action: 'datasource.providers' })
  checkpoint.deepEqual(checkedExternalRecordsCommand({ action: 'datasource.sources', providerId: 'tracker-a' }), { action: 'datasource.sources', providerId: 'tracker-a' })
  checkpoint.deepEqual(checkedExternalRecordsCommand({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', view: 'myCreate', query: 'sort', pageIndex: 2, pageSize: 200 }), {
    action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', view: 'myCreate', query: 'sort', pageIndex: 2, pageSize: 200,
  })
  checkpoint.deepEqual(checkedExternalRecordsCommand({ action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey: 'prod', keys: ['BUG20260001', 'BUG20260002', 'BUG20260003'] }), {
    action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey: 'prod', keys: ['BUG20260001', 'BUG20260002', 'BUG20260003'],
  })
  checkpoint.throws(() => checkedExternalRecordsCommand({
    action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey: 'prod',
    keys: ['BUG20260001', 'BUG20260002', 'BUG20260003', 'BUG20260004'],
  }), /keys/)
  checkpoint.throws(() => checkedExternalRecordsCommand({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', token: 'secret' }), /token/)
  checkpoint.throws(() => checkedExternalRecordsCommand({ action: 'datasource.items.list', providerId: 'Bad_Id', sourceKey: 'prod' }), /providerId/)
  checkpoint.throws(() => checkedExternalRecordsCommand({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', pageSize: 201 }), /pageSize/)
  checkpoint.throws(() => checkedExternalRecordsCommand({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', query: 'a'.repeat(201) }), /query/)
  checkpoint.throws(() => checkedExternalRecordsCommand({ action: 'datasource.items.section', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG20260001', sectionKey: 'bad section' }), /sectionKey/)

  checkpoint.equal(extractRecordKeyFromLink({ title: 'BUG202611280001 · 快速排序越界', url: 'https://example.org/other' }, { keyPrefixes: ['BUG'] }), 'BUG202611280001')
  checkpoint.equal(extractRecordKeyFromLink({ title: 'PROJ-1234 · 标题', url: 'https://example.org/other' }, { keyPrefixes: ['PROJ-'] }), 'PROJ-1234')
  checkpoint.equal(extractRecordKeyFromLink({ title: '外部链接', url: 'https://tracker.example.internal/detail/bug202611280002' }, { keyPrefixes: ['BUG'] }), 'BUG202611280002')
  checkpoint.equal(extractRecordKeyFromLink({ title: '条目', url: 'https://tracker.example.internal/view?id=BUG202611280003&tab=info' }, { keyPrefixes: ['BUG'] }), 'BUG202611280003')
  checkpoint.equal(extractRecordKeyFromLink({ title: '条目', url: 'https://tracker.example.internal/#/item/BUG202611280004' }, { keyPrefixes: ['BUG'] }), 'BUG202611280004')
  checkpoint.equal(extractRecordKeyFromLink({ title: '普通文档', url: 'https://wiki.example.internal/docs/bug-guide' }, { keyPrefixes: ['BUG'] }), null)

  checkpoint.equal(extractRecordKeyFromLink({ title: 'REQ-100 · 需求', url: 'https://other.example.internal/REQ-100' }, { keyPrefixes: ['REQ-'], urlHosts: ['req.example.internal'] }), null)
  checkpoint.equal(extractRecordKeyFromLink({ title: '需求链接', url: 'https://req.example.internal/items/REQ-100' }, { keyPrefixes: ['REQ-'], urlHosts: ['req.example.internal'] }), 'REQ-100')

  const longTitle = formatExternalMaterialTitle('BUG202611280001', '长'.repeat(300))
  checkpoint.equal(longTitle.startsWith('BUG202611280001 · '), true)
  checkpoint.equal(longTitle.length, 255)
  checkpoint.equal(longTitle.endsWith('…'), true)

  checkpoint.equal(normalizeTaskMaterialLinkUrl('https://tracker.example.internal/item/BUG1'), 'https://tracker.example.internal/item/BUG1')
  checkpoint.equal(normalizeTaskMaterialLinkUrl('javascript:alert(1)'), null)
  checkpoint.equal(normalizeTaskMaterialLinkUrl('https://user:pass@tracker.example.internal/item/BUG1'), null)
  checkpoint.equal(sanitizeTaskMaterialTitle('  hello\u0007  world  ', 'fallback'), 'hello world')

  checkpoint.equal(checkedExternalSourceDescriptor(sampleDescriptorA).displayName, '缺陷工单')
  checkpoint.throws(() => checkedExternalSourceDescriptor({ displayName: 'x', itemLabel: 'y', match: {} }), /match/)
  checkpoint.throws(() => checkedExternalRecordListResponse({ state: 'ok', page: { items: [] } }, 1, 20, 'prod'), /hasMore/)
  checkpoint.throws(() => checkedExternalSectionResponse({ state: 'ok', page: { items: [] } }, 1, 20, 'prod'), /total/)
  const nf = externalRecordNotFound('BUG1')
  checkpoint.equal(nf.status, 404)
  checkpoint.equal(nf.code, EXTERNAL_RECORDS_ERROR_CODES.notFound)
  const tl = externalRecordsResponseTooLarge()
  checkpoint.equal(tl.status, 413)
  checkpoint.equal(tl.code, EXTERNAL_RECORDS_ERROR_CODES.responseTooLarge)
})

caseTest('ExternalDataSourceHub handles capability discovery, TTL caching, identity/provider isolation, concurrency cap, login-required short-circuit and explicit errors', {
  category: 'unit',
  reason: 'Exercises every client hub invariant without hardcoding provider IDs or silently swallowing 4 MiB, 404 or incompatible provider states.',
}, async () => {
  let clock = 1_000_000
  const store = componentsStore([])
  const calls: Array<{ target: string; input: Record<string, unknown>; timeoutMs?: number }> = []
  let inFlight = 0
  let maxInFlight = 0
  let slowMode = false
  const slowResolvers: Array<() => void> = []
  let slowCount = 0

  const dispatch = {
    async call(target: string, raw: unknown, options?: { timeoutMs?: number }) {
      const input = raw as Record<string, unknown>
      calls.push({ target, input, timeoutMs: options?.timeoutMs })
      if (target === 'broken-provider') {
        if (input.action === 'datasource.describe') return { state: 'ok', descriptor: { displayName: '', itemLabel: '' } }
        throw new Error('did not open the requested dispatch action')
      }
      if (input.action === 'datasource.describe') {
        return { state: 'ok', descriptor: target === 'tracker-a' ? sampleDescriptorA : sampleDescriptorB }
      }
      if (input.action === 'datasource.sources') {
        return { state: 'ok', sources: [{ key: 'prod', name: '生产环境', status: 'authenticated' }] }
      }
      if (input.action === 'datasource.items.get') {
        if (slowMode) {
          slowCount++
          const seq = slowCount
          await new Promise<void>(resolve => { slowResolvers.push(resolve) })
          return { state: 'ok', item: sampleDetail(String(input.key), { title: `call-${seq}` }) }
        }
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 15))
        inFlight--
        const key = String(input.key)
        if (key === 'BUG202600000404') throw externalRecordNotFound(key)
        if (key === 'BUG202600000401') return { state: 'login-required', sourceKey: String(input.sourceKey) }
        return { state: 'ok', item: sampleDetail(key, { title: `${target}:${input.sourceKey}:${key}` }) }
      }
      if (input.action === 'datasource.items.list') {
        if (input.pageSize === 200) throw externalRecordsResponseTooLarge()
        if (input.query === 'missing-has-more') return { state: 'ok', page: { items: [sampleDetail('BUG202600000001')] } }
        if (input.query === 'bad-total') return { state: 'ok', page: { items: [], total: -1, hasMore: false } }
        if (input.query === 'exact-last-page') return { state: 'ok', page: { items: [sampleDetail('BUG202600000001'), sampleDetail('BUG202600000002')], hasMore: false } }
        return { state: 'ok', page: { items: [sampleDetail('BUG202600000001')], hasMore: true } }
      }
      if (input.action === 'datasource.items.section') {
        if (input.key === 'BUG202600000502') return { state: 'ok', page: { items: [] } }
        return { state: 'ok', page: { total: 25, items: [{ id: 'c1', author: '王五', timestamp: '2026-11-28', body: '已复现' }] } }
      }
      throw new Error(`unexpected action ${String(input.action)}`)
    },
  }

  const hub = createExternalDataSourceHub({ components: store.components, dispatch }, { ttlMs: 180_000, concurrency: 3, now: () => clock })

  checkpoint.deepEqual(await hub.execute({ action: 'datasource.providers' }, identityA), { providers: [] })
  checkpoint.equal(calls.length, 0)
  await checkpoint.rejects(hub.execute({ action: 'datasource.sources', providerId: 'tracker-a' }, identityA), /未安装/)

  store.update([
    { id: 'inactive-provider', type: 'feature', version: '1.0.0', active: false, capabilities: [EXTERNAL_RECORDS_CAPABILITY] },
    { id: 'broken-provider', type: 'feature', version: '1.0.0', active: true, capabilities: [EXTERNAL_RECORDS_CAPABILITY] },
    { id: 'tracker-a', type: 'feature', version: '1.2.0', active: true, capabilities: [EXTERNAL_RECORDS_CAPABILITY] },
    { id: 'unrelated-plugin', type: 'feature', version: '1.0.0', active: true },
  ])
  const discovered = await hub.execute({ action: 'datasource.providers' }, identityA)
  checkpoint.equal(discovered.providers.length, 3)
  checkpoint.equal(discovered.providers.find(p => p.providerId === 'inactive-provider')?.status, 'inactive')
  checkpoint.equal(discovered.providers.find(p => p.providerId === 'broken-provider')?.status, 'incompatible')
  const trackerA = discovered.providers.find(p => p.providerId === 'tracker-a')
  checkpoint.equal(trackerA?.status, 'available')
  if (trackerA?.status === 'available') checkpoint.equal(trackerA.descriptor.displayName, '缺陷工单')

  const batchResult = await hub.execute({ action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey: 'prod', keys: ['BUG202600000001', 'BUG202600000002', 'BUG202600000404'] }, identityA)
  checkpoint.equal(batchResult.state, 'ok')
  if (batchResult.state === 'ok') {
    checkpoint.equal(batchResult.results.length, 3)
    checkpoint.equal(batchResult.results[0]?.status, 'ok')
    checkpoint.equal(batchResult.results[2]?.status, 'not-found')
  }
  checkpoint.equal(maxInFlight <= EXTERNAL_RECORDS_MAX_BATCH_SIZE, true)
  checkpoint.equal(calls.find(c => c.input.action === 'datasource.items.get')?.timeoutMs, EXTERNAL_RECORDS_CALL_TIMEOUT_MS)

  const beforeCached = calls.length
  const cachedSingle = await hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000001' }, identityA)
  checkpoint.equal(cachedSingle.state, 'ok')
  checkpoint.equal(calls.length, beforeCached)

  await hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000001' }, identityB)
  checkpoint.equal(calls.length, beforeCached + 1)

  const beforeFlight = calls.length
  const [f1, f2] = await Promise.all([
    hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000099' }, identityA),
    hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000099' }, identityA),
  ])
  checkpoint.equal(f1.state, 'ok')
  checkpoint.equal(f2.state, 'ok')
  checkpoint.equal(calls.length, beforeFlight + 1)

  const beforeSources = calls.length
  const sources = ['prod', 'prod:west']
  const details = await Promise.all(sources.map(sourceKey =>
    hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey, key: 'BUG42' }, identityA)))
  checkpoint.equal(calls.length, beforeSources + 2)
  for (const [index, sourceKey] of sources.entries()) {
    const detail = details[index]!
    checkpoint.equal(detail.state, 'ok')
    checkpoint.equal(detail.item.title, `tracker-a:${sourceKey}:BUG42`)
    const batch = await hub.execute({ action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey, keys: ['BUG42'] }, identityA)
    checkpoint.deepEqual(batch, { state: 'ok', results: [{ status: 'ok', key: 'BUG42', item: detail.item }] })
  }
  checkpoint.equal(calls.length, beforeSources + 2)

  clock += 180_001
  const beforeExpired = calls.length
  await hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000001' }, identityA)
  checkpoint.equal(calls.length, beforeExpired + 1)

  slowMode = true
  const staleRead = hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000777' }, identityA)
  store.update([{ id: 'tracker-a', type: 'feature', version: '1.2.1', active: true, capabilities: [EXTERNAL_RECORDS_CAPABILITY] }])
  const freshRead = hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000777' }, identityA)
  checkpoint.equal(slowCount, 2)
  slowResolvers.shift()!()
  await staleRead
  slowResolvers.shift()!()
  const freshResult = await freshRead
  checkpoint.equal(freshResult.state, 'ok')
  if (freshResult.state === 'ok') checkpoint.equal(freshResult.item.title, 'call-2')
  const cachedAfterUpgrade = await hub.execute({ action: 'datasource.items.get', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000777' }, identityA)
  checkpoint.equal(slowCount, 2)
  if (cachedAfterUpgrade.state === 'ok') checkpoint.equal(cachedAfterUpgrade.item.title, 'call-2')
  slowMode = false

  const beforeLogin = calls.length
  const loginBatch = await hub.execute({
    action: 'datasource.items.batch-get', providerId: 'tracker-a', sourceKey: 'prod',
    keys: ['BUG202600000401', 'BUG202600000101', 'BUG202600000102'],
  }, identityA)
  checkpoint.deepEqual(loginBatch, { state: 'login-required', sourceKey: 'prod' })
  checkpoint.equal(calls.length - beforeLogin <= EXTERNAL_RECORDS_MAX_BATCH_SIZE, true)

  const exactLastPage = await hub.execute({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', query: 'exact-last-page', pageIndex: 1, pageSize: 2 }, identityA)
  checkpoint.equal(exactLastPage.state, 'ok')
  if (exactLastPage.state === 'ok') checkpoint.equal(exactLastPage.page.hasMore, false)

  await checkpoint.rejects(
    hub.execute({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', query: 'missing-has-more', pageIndex: 1, pageSize: 2 }, identityA),
    (error: unknown) => (error as { status?: number; code?: string }).status === 502 && (error as { code?: string }).code === 'datasource-invalid-response',
  )
  await checkpoint.rejects(
    hub.execute({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', query: 'bad-total', pageIndex: 1, pageSize: 2 }, identityA),
    (error: unknown) => (error as { status?: number; code?: string }).status === 502 && (error as { code?: string }).code === 'datasource-invalid-response',
  )
  await checkpoint.rejects(
    hub.execute({ action: 'datasource.items.list', providerId: 'tracker-a', sourceKey: 'prod', pageSize: 200 }, identityA),
    (error: unknown) => (error as { status?: number; code?: string }).status === 413 && (error as { code?: string }).code === 'datasource-response-too-large',
  )

  const section = await hub.execute({ action: 'datasource.items.section', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000001', sectionKey: 'comments', pageIndex: 1, pageSize: 20 }, identityA)
  checkpoint.equal(section.state, 'ok')
  if (section.state === 'ok') {
    checkpoint.equal(section.page.total, 25)
    checkpoint.equal(section.page.hasMore, true)
  }
  await checkpoint.rejects(
    hub.execute({ action: 'datasource.items.section', providerId: 'tracker-a', sourceKey: 'prod', key: 'BUG202600000502', sectionKey: 'comments', pageIndex: 1, pageSize: 20 }, identityA),
    (error: unknown) => (error as { status?: number; code?: string }).status === 502 && (error as { code?: string }).code === 'datasource-invalid-response',
  )
  hub.dispose()
})

flowTest('packed enterprise-connections discovers external-records-v1 providers dynamically over BundleHost hostDispatch and enforces expectedIdentity fence', {
  category: 'business',
  timeout: 45_000,
}, async (flow, t) => {
  const root = await mkdtemp(join(tmpdir(), 'enterprise-ext-records-host-'))
  const observed = observedTestContext('enterprise-ext-records-host')
  const host = new BundleHost(
    observed.context,
    createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')),
    createPluginIsolationObservation,
    5_000,
    undefined,
    undefined,
    30_000,
    undefined,
    () => uiApiCapabilityComponentIds.map(componentId => ({
      componentId,
      version: '1.0.0',
      hostApi: 'component-v1',
      supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS],
    })),
  )
  host.setUsageGuard(async () => {}, () => true, async () => {})
  t.after(async () => {
    await host.close()
    await rm(root, { recursive: true, force: true })
  })

  await host.restore()
  const installPlugin = async (manifest: FeatureBundleManifest, files: Record<string, string>) => {
    const dir = join(root, 'sources', manifest.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content)
    await host.apply(manifest, dir)
  }

  await installPlugin(
    { id: 'account-access', version: '1.4.21', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'account-access' } },
    {
      'contract.mjs': 'export {}',
      'business.mjs': `export const version='1.4.21';let current=${JSON.stringify(identityA)};let flipTo=null;export default ctx=>ctx.provide('account-access',{version,health:()=>true,call:(input)=>{
        if(input?.action==='test-set-identity'){current=input.identity;flipTo=input.flipTo??null;return {ok:true}}
        if(input?.action==='request-identity'){const value=current;if(flipTo){current=flipTo;flipTo=null;}return value;}
        return {ok:true};
      }})`,
    },
  )
  await installPlugin(
    { id: 'team-groups', version: '2.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'team-groups' } },
    { 'contract.mjs': 'export {}', 'business.mjs': `export const version='2.0.0';export default ctx=>ctx.provide('team-groups',{version,health:()=>true,call:()=>({})})` },
  )
  await installPlugin(
    { id: 'agent-management', version: '1.1.16', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, peerActions: ['work.instances', 'work.defaults', 'context.prepare', 'context.load', 'context.get'] },
    { 'contract.mjs': 'export {}', 'business.mjs': `export const version='1.1.16';export default ctx=>ctx.provide('agent-management',{version,health:()=>true,call:()=>({})})` },
  )

  const packed = await packEnterpriseConnections('2.1.0', join(root, 'enterprise-connections.json'))
  const ecManifest = {
    ...packed.manifest,
    dependencies: (packed.manifest.dependencies ?? []).filter(dep => dep.host !== 'core' && dep.host !== 'service' && dep.host !== 'resource'),
  } as FeatureBundleManifest
  await installPlugin(ecManifest, packed.files)

  const callParent = [{ name: 'plugin.call', componentId: 'enterprise-connections' }]

  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.providers', componentId: 'enterprise-connections', terminal: 'ok', parentOperations: callParent }, async (a: Assertions) => {
    const result = await host.call('enterprise-connections', { action: 'datasource.providers' })
    a.deepEqual(result, { providers: [] })
    a.equal(host.components().find(item => item.id === 'enterprise-connections')?.health, 'healthy')
  })

  await installPlugin(
    {
      id: 'sample-tracker-a',
      version: '0.3.0',
      hostApi: '6',
      sourceKind: 'third-party',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'sample-tracker-a' },
      capabilities: [EXTERNAL_RECORDS_CAPABILITY],
      dispatchActions: [...EXTERNAL_RECORDS_DISPATCH_ACTIONS],
    },
    {
      'contract.mjs': 'export {}',
      'business.mjs': `export const version='0.3.0';let getCalls=0;export default ctx=>ctx.provide('sample-tracker-a',{version,health:()=>true,call:(input)=>{
        if(input.action==='test-stats')return {getCalls};
        if(input.action==='datasource.describe')return {state:'ok',descriptor:${JSON.stringify(sampleDescriptorA)}};
        if(input.action==='datasource.sources')return {state:'ok',sources:[{key:'prod',name:'生产工单',status:'authenticated'}]};
        if(input.action==='datasource.items.list')return {state:'ok',page:{items:[{key:'BUG202611280001',title:'排序越界',status:'定位中',badge:{text:'严重',tone:'error'},owner:'张三',url:'https://tracker.example.internal/BUG202611280001'}],hasMore:false}};
        if(input.action==='datasource.items.get'){getCalls++;return {state:'ok',item:{key:input.key,title:input.key==='BUG202611280099'?'B-PRIVATE-SECRET':'排序越界',status:'定位中',badge:{text:'严重',tone:'error'},owner:'张三',url:'https://tracker.example.internal/'+input.key,attributes:[{label:'描述',value:'边界条件异常'}]}};}
        if(input.action==='datasource.items.section')return {state:'ok',page:{total:1,items:[{id:'c-1',author:'张三',timestamp:'2026-11-28',body:'正在定位'}]}};
        throw new Error('unsupported '+input.action);
      }})`,
    },
  )
  await installPlugin(
    {
      id: 'sample-tracker-b',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'third-party',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'sample-tracker-b' },
      capabilities: [EXTERNAL_RECORDS_CAPABILITY],
      dispatchActions: ['datasource.describe', 'datasource.sources', 'datasource.items.list', 'datasource.items.get'],
    },
    {
      'contract.mjs': 'export {}',
      'business.mjs': `export const version='1.0.0';export default ctx=>ctx.provide('sample-tracker-b',{version,health:()=>true,call:(input)=>{
        if(input.action==='datasource.describe')return {state:'ok',descriptor:${JSON.stringify(sampleDescriptorB)}};
        if(input.action==='datasource.sources')return {state:'ok',sources:[{key:'main',name:'需求库',status:'authenticated'}]};
        throw new Error('unsupported '+input.action);
      }})`,
    },
  )

  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.providers', componentId: 'enterprise-connections', terminal: 'ok', parentOperations: callParent }, async (a: Assertions) => {
    const discovered = await host.call('enterprise-connections', { action: 'datasource.providers' }, undefined, { requestContext: { expectedIdentity: identityA } }) as { providers: ExternalProviderStatus[] }
    a.deepEqual(discovered.providers.map(p => [p.providerId, p.status]), [['sample-tracker-a', 'available'], ['sample-tracker-b', 'available']])
  })

  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.items.batch-get', componentId: 'enterprise-connections', terminal: 'ok', parentOperations: callParent }, async (a: Assertions) => {
    const batch = await host.call('enterprise-connections', { action: 'datasource.items.batch-get', providerId: 'sample-tracker-a', sourceKey: 'prod', keys: ['BUG202611280001'] }, undefined, { requestContext: { expectedIdentity: identityA } }) as { state: string; results: Array<{ status: string; key: string }> }
    a.equal(batch.state, 'ok')
    a.equal(batch.results[0]?.key, 'BUG202611280001')
    a.equal(batch.results[0]?.status, 'ok')
  })

  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.items.section', componentId: 'enterprise-connections', terminal: 'ok', parentOperations: callParent }, async (a: Assertions) => {
    const section = await host.call('enterprise-connections', { action: 'datasource.items.section', providerId: 'sample-tracker-a', sourceKey: 'prod', key: 'BUG202611280001', sectionKey: 'comments' }, undefined, { requestContext: { expectedIdentity: identityA } }) as { state: string; page: { items: unknown[] } }
    a.equal(section.state, 'ok')
    a.equal(section.page.items.length, 1)
  })

  await host.call('account-access', { action: 'test-set-identity', identity: identityB })
  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.items.get', componentId: 'enterprise-connections', terminal: 'ok', parentOperations: callParent }, async (a: Assertions) => {
    const warmed = await host.call('enterprise-connections', { action: 'datasource.items.get', providerId: 'sample-tracker-a', sourceKey: 'prod', key: 'BUG202611280099' }, undefined, { requestContext: { expectedIdentity: identityB } }) as { state: string; item: { title: string } }
    a.equal(warmed.state, 'ok')
    a.equal(warmed.item.title, 'B-PRIVATE-SECRET')
  })
  const statsBeforeMismatch = await host.call('sample-tracker-a', { action: 'test-stats' }) as { getCalls: number }
  await observedOperation(flow, () => observed.records, { name: 'plugin.call', componentId: 'enterprise-connections', terminal: 'error' }, async (a: Assertions) => {
    await a.rejects(
      host.call('enterprise-connections', { action: 'datasource.items.get', providerId: 'sample-tracker-a', sourceKey: 'prod', key: 'BUG202611280099' }, undefined, { requestContext: { expectedIdentity: identityA } }),
      (error: unknown) => (error as { status?: number; message?: string }).status === 409 && (error as { message?: string }).message === 'account-request-identity-changed',
    )
    const statsAfterMismatch = await host.call('sample-tracker-a', { action: 'test-stats' }) as { getCalls: number }
    a.equal(statsAfterMismatch.getCalls, statsBeforeMismatch.getCalls)
  })

  await host.call('account-access', { action: 'test-set-identity', identity: identityB, flipTo: identityA })
  await observedOperation(flow, () => observed.records, { name: 'enterprise-connections.datasource.items.get', componentId: 'enterprise-connections', terminal: 'error', parentOperations: callParent }, async (a: Assertions) => {
    await a.rejects(
      host.call('enterprise-connections', { action: 'datasource.items.get', providerId: 'sample-tracker-a', sourceKey: 'prod', key: 'BUG202611280088' }, undefined, { requestContext: { expectedIdentity: identityB } }),
      (error: unknown) => (error as { status?: number; message?: string }).status === 409 && (error as { message?: string }).message === 'account-request-identity-changed',
    )
  })
})

let cachedExternalUiBundle: Promise<string> | undefined

async function externalRecordsUiFixture(options: {
  providers?: ExternalProviderStatus[]
  authenticated?: boolean
  readonly?: boolean
  projectImport?: {
    sources: ExternalAuthSource[]
    existingSources?: TaskExternalRecordsInput['existingSources']
    list(sourceKey: string, pageIndex: number): ExternalRecordListResult | { error: string }
  }
  links?: Array<{ materialId: string; title: string; url: string; author: string; at: string; removable?: boolean }>
} = {}) {
  cachedExternalUiBundle ??= build({
    stdin: {
      contents: `
        import { uiCss } from './framework/client/ui/src/styles.js';
        import { browserObservation } from './observability/telemetry/src/adapters/browser/telemetry.js';
        import { mountEnterpriseRegion } from './business/domain/enterprise-connections/src/client/ui/regions.js';
        import { notifyExternalRecordsRefresh } from './business/domain/enterprise-connections/src/client/ui/external-records-panel.js';
        import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.js';
        const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style);
        document.body.innerHTML = '<div id="root"></div><pre id="intent"></pre><pre id="nav"></pre>';
        globalThis.__notifyExternalRecordsRefresh = notifyExternalRecordsRefresh;
        const config = JSON.parse(decodeURIComponent(location.hash.slice(1)));
        const context = {
          device: 'local', preview: false, contributionId: 'task-external-records', teamId: 'team-a', projectId: 'project-a',
          signal: new AbortController().signal,
          observation: {
            ...browserObservation,
            async tracedJson(name, url, init) {
              const answer = await browserObservation.tracedJson(name, url, init);
              const command = JSON.parse(init.body);
              if (command.action === 'datasource.providers') globalThis.__providersRead = answer.value.result.providers.length;
              if (command.action === 'datasource.items.list' && globalThis.__holdList) {
                await globalThis.__holdList(command.sourceKey);
                globalThis.__releasedSource = command.sourceKey;
              }
              return answer;
            },
          },
          state: projectStateFixture(config.identity, 'team-a', 'project-a'),
          navigation: {
            async go(hash) { document.getElementById('nav').textContent = hash; return true; },
            current: () => ({ hash: '#projects', path: 'projects', params: {} }),
            subscribe: () => () => {},
          },
          setDirty: () => {}, reportError: error => { throw error; },
          appearance: { mode: () => 'light', subscribe: () => () => {} },
          regionInput: {
            schema: 'task-external-records-v1', requestIdentity: config.identity, projectId: 'project-a', teamId: 'team-a',
            taskId: config.mode === 'project-import' ? '' : 'task-1', readonly: config.readonly, links: config.links,
            mode: config.mode, existingSources: config.existingSources,
          },
          emitIntent: intent => { document.getElementById('intent').textContent = JSON.stringify(intent); },
        };
        mountEnterpriseRegion(document.getElementById('root'), context);
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'esm',
    define: { 'process.env.NODE_ENV': '"production"', BUNDLE_VERSION: '"2.1.0-test"' },
  }).then(result => result.outputFiles[0]!.text)

  const script = await cachedExternalUiBundle
  const calls: Array<{ action: string; body: Record<string, unknown>; timeout?: string }> = []
  const errors: string[] = []
  let providers: ExternalProviderStatus[] = options.providers ?? [{ providerId: 'tracker-a', version: '0.3.0', status: 'available', descriptor: sampleDescriptorA }]
  let authenticated = options.authenticated ?? true
  let failFirstListTooLarge = false

  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(script); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url === '/api/bundles/enterprise-connections/call-bound') {
      let raw = ''
      request.on('data', chunk => { raw += chunk })
      request.on('end', () => {
        try {
          const body = JSON.parse(raw) as Record<string, unknown>
          const action = String(body.action)
          calls.push({ action, body, timeout: typeof request.headers['x-icode-business-call-timeout-ms'] === 'string' ? request.headers['x-icode-business-call-timeout-ms'] : undefined })
          let result: unknown
          if (action === 'datasource.providers') {
            result = { providers }
          } else if (action === 'datasource.sources' && options.projectImport) {
            result = { state: 'ok', sources: options.projectImport.sources }
          } else if (action === 'datasource.items.list' && options.projectImport) {
            const command = checkedExternalRecordsCommand(body)
            if (command.action !== 'datasource.items.list' || command.providerId !== 'tracker-a' || !command.pageIndex || !command.pageSize) {
              throw new Error('unexpected project import query')
            }
            const answer = options.projectImport.list(command.sourceKey, command.pageIndex)
            if ('error' in answer) {
              response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
              return
            }
            result = checkedExternalRecordListResponse(answer, command.pageIndex, command.pageSize, command.sourceKey)
          } else if (action === 'datasource.sources') {
            result = { state: 'ok', sources: [{ key: 'prod', name: '生产源', status: authenticated ? 'authenticated' : 'anonymous' }] }
          } else if (action === 'datasource.items.batch-get') {
            if (!authenticated) result = { state: 'login-required', sourceKey: 'prod' }
            else {
              const keys = body.keys as string[]
              if (keys.length > EXTERNAL_RECORDS_MAX_BATCH_SIZE) throw new Error(`batch size ${keys.length} exceeds ${EXTERNAL_RECORDS_MAX_BATCH_SIZE}`)
              result = {
                state: 'ok',
                results: keys.map(key => key === 'BUG202600000404'
                  ? { key, status: 'not-found', message: `record not found: ${key}` }
                  : { key, status: 'ok', item: sampleDetail(key) }),
              }
            }
          } else if (action === 'datasource.items.list') {
            if (!authenticated) result = { state: 'login-required', sourceKey: 'prod' }
            else if (failFirstListTooLarge && body.pageSize === 20) {
              failFirstListTooLarge = false
              response.writeHead(413, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 413, code: 'datasource-response-too-large', error: 'response exceeds the 4 MiB budget' }))
              return
            } else {
              const pageIndex = Number(body.pageIndex ?? 1)
              result = {
                state: 'ok',
                page: {
                  pageIndex,
                  pageSize: Number(body.pageSize ?? 20),
                  hasMore: pageIndex === 1,
                  items: pageIndex === 1
                    ? [sampleDetail('BUG202611280001'), sampleDetail('BUG202611280002', { title: '新待关联条目' })]
                    : [sampleDetail('BUG202611280003', { title: '第二页条目' })],
                },
              }
            }
          } else if (action === 'datasource.items.section') {
            result = body.sectionKey === 'comments'
              ? { state: 'ok', page: { pageIndex: 1, pageSize: 20, total: 1, hasMore: false, items: [{ id: 'c1', author: '评审员', timestamp: '2026-11-28', body: '懒加载评论正文' }] } }
              : { state: 'ok', page: { pageIndex: 1, pageSize: 20, total: 1, hasMore: false, items: [{ id: 'm1', title: 'fix: 懒加载变更标题', author: '张三', timestamp: '2026-11-28', url: 'https://git.example.internal/mr/9', meta: '合入人：李四' }] } }
          } else {
            throw new Error(`unexpected action ${action}`)
          }
          response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
        } catch (cause) {
          errors.push(String(cause))
          response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(cause) }))
        }
      })
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const closeServer = () => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
  let browser: Awaited<ReturnType<typeof launchTestBrowser>>
  let page: Awaited<ReturnType<Awaited<ReturnType<typeof launchTestBrowser>>['newPage']>>
  try {
    browser = await launchTestBrowser()
    page = await browser.newPage()
  } catch (error) {
    await closeServer()
    throw error
  }
  page.setDefaultTimeout(8_000)
  page.on('pageerror', err => errors.push(err.message))
  const port = (server.address() as { port: number }).port
  const hash = encodeURIComponent(JSON.stringify({
    identity: identityA,
    readonly: options.readonly ?? false,
    mode: options.projectImport ? 'project-import' : undefined,
    existingSources: options.projectImport?.existingSources,
    links: options.links ?? [],
  }))
  return {
    page,
    calls,
    errors,
    url: `http://127.0.0.1:${port}/#${hash}`,
    setProviders(next: ExternalProviderStatus[]) { providers = next },
    setAuthenticated(next: boolean) { authenticated = next },
    triggerTooLargeOnce() { failFirstListTooLarge = true },
    async close() {
      await browser.close()
      await closeServer()
    },
  }
}

function projectImportFixture() {
  const sources = [
    { key: 'prod', name: '一号源', status: 'authenticated' },
    { key: 'prod:west', name: '二号源', status: 'authenticated' },
  ]
  return {
    sources,
    existingSources: [
      { identityKey: JSON.stringify(['tracker-a', 'prod', 'BUG43']), taskId: 'linked', title: '已导入' },
      { identityKey: JSON.stringify(['tracker-a', 'prod', 'west:BUG42']), taskId: 'other', title: '含分隔符的编号' },
    ],
    list(sourceKey: string, pageIndex: number): ExternalRecordListResult | { error: string } {
      const source = sources.find(item => item.key === sourceKey)
      if (source?.status !== 'authenticated') throw new Error(`unexpected source ${sourceKey}`)
      const first = pageIndex === 1
      const key = first ? 'BUG42' : 'BUG43'
      const id = (sourceKey === 'prod' ? 40 : 80) + pageIndex
      const item = { key, title: `${source.name} ${key}`, url: `https://records.example.internal/item/${id}` }
      return { state: 'ok', page: { pageIndex, pageSize: 20, items: [item], hasMore: first } }
    },
  }
}

caseTest('project import rejects stale rows after a source error and binds single and cross-page imports to the successful retry', {
  category: 'unit',
  reason: 'Exercises the mounted project-import region and SDK projection with controlled datasource responses and captured intents.',
}, async t => {
  const projectImport = projectImportFixture()
  const list = projectImport.list
  let fail = true
  projectImport.list = (key, index) => key === 'prod:west' && fail ? { error: '查询二号源失败' } : list(key, index)
  const fixture = await externalRecordsUiFixture({ projectImport })
  t.after(() => fixture.close())
  const { page } = fixture
  await page.goto(fixture.url)
  const source = page.getByRole('combobox', { name: '缺陷工单鉴权源' })
  const batch = page.getByRole('button', { name: /^导入为任务/ }).first()
  const row = (title: string) => page.getByRole('row').filter({ hasText: title })
  await row('一号源 BUG42').getByRole('checkbox').check()
  await page.getByRole('button', { name: '导入为任务 (1)' }).waitFor()
  await selectAntdOption(page, source, '二号源')
  await page.getByText('查询二号源失败').waitFor()
  await assertLocatorDisabled(batch, true)
  await assertLocatorCount(page.getByRole('row').getByRole('button'), 0)
  await assertLocatorCount(row('一号源 BUG42'), 0)
  await assertLocatorInnerText(page.locator('#intent'), '')

  fail = false
  await page.getByRole('button', { name: /刷\s*新/ }).click()
  const second = row('二号源 BUG42')
  await second.getByRole('button', { name: '导入为任务' }).click()
  const imports = async () => {
    const intent = JSON.parse(await page.locator('#intent').innerText()) as { type: string; items: TaskExternalImportCandidate[] }
    checkpoint.equal(intent.type, 'task.external.import')
    return intent.items.map(({ title, externalSource: { identityKey, url } }) => ({ title, identityKey, url }))
  }
  const expected = { title: '二号源 BUG42', identityKey: '["tracker-a","prod:west","BUG42"]', url: 'https://records.example.internal/item/81' }
  checkpoint.deepEqual(await imports(), [expected])
  await second.getByRole('checkbox').check()
  await page.getByRole('button', { name: '下一页' }).click()
  await row('二号源 BUG43').getByRole('checkbox').check()
  await page.getByRole('button', { name: '导入为任务 (2)' }).click()
  checkpoint.deepEqual(await imports(), [
    expected,
    { title: '二号源 BUG43', identityKey: '["tracker-a","prod:west","BUG43"]', url: 'https://records.example.internal/item/82' },
  ])
  await selectAntdOption(page, source, '一号源')
  await row('一号源 BUG42').waitFor()
  await page.getByRole('button', { name: '下一页' }).click()
  await row('一号源 BUG43').getByRole('button', { name: '查看任务' }).click()
  checkpoint.deepEqual(JSON.parse(await page.locator('#intent').innerText()), { type: 'task.external.open', taskId: 'linked' })
  checkpoint.deepEqual(fixture.errors, [])
})

caseTest('project import drops a delayed list across a round trip and requires fresh results even on return to the same key', {
  category: 'unit',
  reason: 'Pauses already-read responses at the UI transport boundary to exercise source changes independently of network cancellation.',
}, async t => {
  const projectImport = projectImportFixture()
  const fixture = await externalRecordsUiFixture({ projectImport })
  t.after(() => fixture.close())
  const { page } = fixture
  await page.goto(fixture.url)
  await page.getByRole('row', { name: /一号源 BUG42/ }).getByRole('checkbox').check()
  const source = page.getByRole('combobox', { name: '缺陷工单鉴权源' })
  const old = testGate(t, 'second source response')
  const fresh = testGate(t, 'return to first source')
  await page.exposeFunction('__holdList', (key: string) => key === 'prod' ? fresh.enter() : old.enter())
  await selectAntdOption(page, source, '二号源')
  await old.entered
  const rows = page.getByRole('row').filter({ hasText: 'BUG42' })
  await assertLocatorCount(rows, 0)
  await selectAntdOption(page, source, '一号源')
  await fresh.entered
  await assertLocatorCount(rows, 0)
  fresh.release()
  await page.getByText('一号源 BUG42').waitFor()
  old.release()
  await page.waitForFunction('globalThis.__releasedSource === "prod:west"')
  await assertLocatorChecked(rows.getByRole('checkbox'), false)
  await assertLocatorDisabled(page.getByRole('button', { name: /^导入为任务/ }).first(), true)
  await rows.getByRole('button', { name: '导入为任务' }).click()
  const { items } = JSON.parse(await page.locator('#intent').innerText())
  checkpoint.equal(items[0].externalSource.identityKey, '["tracker-a","prod","BUG42"]')
  checkpoint.equal(items[0].externalSource.url, 'https://records.example.internal/item/41')
  checkpoint.deepEqual(fixture.errors, [])
})

caseTest('project import clears selection on automatic source replacement even when no list can be requested', {
  category: 'unit',
  reason: 'Checks source discovery, login gating and recovery through the production region refresh listener.',
}, async t => {
  const projectImport = projectImportFixture()
  const fixture = await externalRecordsUiFixture({ projectImport })
  t.after(() => fixture.close())
  const { page } = fixture
  await page.goto(fixture.url)
  await page.getByRole('row', { name: /一号源 BUG42/ }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '导入为任务 (1)' }).waitFor()
  projectImport.sources.shift()
  projectImport.sources[0]!.status = 'expired'
  await page.evaluate('globalThis.__notifyExternalRecordsRefresh()')
  await page.getByText(/prod:west.*未登录/).waitFor()
  const lists = () => fixture.calls.filter(entry => entry.action === 'datasource.items.list').map(entry => entry.body.sourceKey)
  checkpoint.deepEqual(lists(), ['prod'])
  await assertLocatorDisabled(page.getByRole('button', { name: /^导入为任务/ }).first(), true)
  projectImport.sources[0]!.status = 'authenticated'
  await page.getByRole('button', { name: '重新加载' }).click()
  const row = page.getByRole('row', { name: /二号源 BUG42/ })
  await row.waitFor()
  checkpoint.deepEqual(lists(), ['prod', 'prod:west'])
  await assertLocatorChecked(row.getByRole('checkbox'), false)
  await assertLocatorInnerText(page.locator('#intent'), '')
  checkpoint.deepEqual(fixture.errors, [])
})

caseTest('project import forgets a login challenge when discovery switches to a different authenticated source', {
  category: 'unit',
  reason: 'Exercises the provider refresh path without a manual source selection or a retry against the removed source.',
}, async t => {
  const projectImport = projectImportFixture()
  const list = projectImport.list
  projectImport.list = (key, index) => key === 'prod' ? { state: 'login-required', sourceKey: key } : list(key, index)
  const fixture = await externalRecordsUiFixture({ projectImport })
  t.after(() => fixture.close())
  const { page } = fixture
  await page.goto(fixture.url)
  await page.getByText(/prod.*未登录/).waitFor()
  projectImport.sources.shift()
  await page.evaluate('globalThis.__notifyExternalRecordsRefresh()')
  await page.getByRole('combobox', { name: '缺陷工单鉴权源' }).waitFor({ state: 'detached' })
  await assertLocatorCount(page.getByText(/prod.*未登录/), 0)
  await page.getByText('二号源 BUG42').waitFor()
  checkpoint.deepEqual(fixture.calls.filter(entry => entry.action === 'datasource.items.list').map(entry => entry.body.sourceKey), ['prod', 'prod:west'])
  checkpoint.deepEqual(fixture.errors, [])
})

caseTest('project import disables a checked batch on discovery failure and refreshes the source list before retrying', {
  category: 'unit',
  reason: 'Holds the authenticated source list unavailable independently of the records endpoint, then recovers with a different source.',
}, async t => {
  const projectImport = projectImportFixture()
  const fixture = await externalRecordsUiFixture({ projectImport })
  t.after(() => fixture.close())
  const { page } = fixture
  await page.goto(fixture.url)
  await page.getByRole('row', { name: /一号源 BUG42/ }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '导入为任务 (1)' }).waitFor()
  const endpoint = '**/api/bundles/enterprise-connections/call-bound'
  await page.route(endpoint, route => route.request().postDataJSON().action === 'datasource.sources'
    ? route.fulfill({ status: 502, json: { error: '读取鉴权源失败' } })
    : route.continue())
  await page.evaluate('globalThis.__notifyExternalRecordsRefresh()')
  await page.getByText('读取鉴权源失败').waitFor()
  await assertLocatorDisabled(page.getByRole('button', { name: /^导入为任务/ }).first(), true)
  await page.unroute(endpoint)
  projectImport.sources.shift()
  await page.getByRole('button', { name: /刷\s*新/ }).click()
  await page.getByText('二号源 BUG42').waitFor()
  checkpoint.deepEqual(fixture.calls.filter(entry => entry.action === 'datasource.items.list').map(entry => entry.body.sourceKey), ['prod', 'prod:west'])
  checkpoint.deepEqual(fixture.errors, [])
})

caseTest('task external-records UI panel stays silent when empty, recovers on refresh, lazy-loads dynamic sections, links items and clears on account switch', {
  category: 'unit',
  reason: 'Verifies the production task-external-records region in Chromium across absent/refresh recovery, inactive/incompatible notices, unauthenticated login guidance, chunked batch cards, lazy sections, persisted all-view preference, 4 MiB retry and generic link intent emission.',
  timeout: 60_000,
}, async t => {
  const absent = await externalRecordsUiFixture({ providers: [] })
  t.after(() => absent.close())
  const statusResponse = absent.page.waitForResponse(response => response.url().endsWith('/api/bundles/enterprise-connections/call-bound') && response.status() === 200)
  await absent.page.goto(absent.url)
  await statusResponse
  await absent.page.waitForFunction(() => (window as any).__providersRead === 0)
  checkpoint.equal(await absent.page.locator('section[data-provider-id]').count(), 0)
  absent.setProviders([{ providerId: 'tracker-a', version: '0.3.0', status: 'available', descriptor: sampleDescriptorA }])
  await absent.page.evaluate('globalThis.__notifyExternalRecordsRefresh()')
  await absent.page.locator('section[aria-label="关联缺陷工单"]').waitFor()
  checkpoint.deepEqual(absent.errors, [])

  const inactive = await externalRecordsUiFixture({
    providers: [{ providerId: 'tracker-a', version: '0.3.0', status: 'inactive' }],
    links: [{ materialId: 'm1', title: 'BUG202611280001 · 历史关联', url: 'https://tracker.example.internal/item/BUG202611280001', author: 'alice', at: '2026-11-28T00:00:00Z' }],
  })
  t.after(() => inactive.close())
  await inactive.page.goto(inactive.url)
  await inactive.page.getByText(/已安装但未启用/).waitFor()
  inactive.setProviders([{ providerId: 'tracker-a', version: '0.2.0', status: 'incompatible', error: 'missing datasource.describe' }])
  await inactive.page.getByRole('button', { name: '重新检测' }).click()
  await inactive.page.getByText(/协议不兼容/).waitFor()
  inactive.setProviders([{ providerId: 'tracker-a', version: '0.3.0', status: 'available', descriptor: sampleDescriptorA }])
  await inactive.page.getByRole('button', { name: '重新检测' }).click()
  await inactive.page.getByText('条目摘要 BUG202611280001').waitFor()
  checkpoint.deepEqual(inactive.errors, [])

  const unauth = await externalRecordsUiFixture({
    authenticated: false,
    links: [{ materialId: 'm1', title: 'BUG202611280001 · 历史关联', url: 'https://tracker.example.internal/item/BUG202611280001', author: 'alice', at: '2026-11-28T00:00:00Z' }],
  })
  t.after(() => unauth.close())
  await unauth.page.goto(unauth.url)
  await unauth.page.getByText(/前往「设置 → 外部系统鉴权设置」完成登录/).waitFor()
  await unauth.page.getByRole('button', { name: '前往外部系统鉴权设置' }).click()
  checkpoint.equal(await unauth.page.locator('#nav').innerText(), '#extension/auth-management/auth-management-settings')
  checkpoint.equal(await unauth.page.getByRole('link', { name: '打开原文' }).count(), 1)
  await unauth.page.getByRole('button', { name: '移除关联 BUG202611280001' }).click()
  await unauth.page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click()
  await unauth.page.waitForFunction('document.getElementById("intent").textContent.length > 0')
  checkpoint.deepEqual(JSON.parse(await unauth.page.locator('#intent').innerText()), { type: 'task.materials.unlink', materialIds: ['m1'] })
  checkpoint.deepEqual(unauth.errors, [])

  const active = await externalRecordsUiFixture({
    authenticated: true,
    links: [
      { materialId: 'm1', title: 'BUG202611280001 · 排序越界', url: 'https://tracker.example.internal/item/BUG202611280001', author: 'alice', at: '2026-11-28T00:00:00Z' },
      { materialId: 'm1-dup', title: 'BUG202611280001 · 重复链接', url: 'https://tracker.example.internal/item/BUG202611280001?tab=detail', author: 'bob', at: '2026-11-28T00:00:30Z' },
      { materialId: 'm2', title: 'BUG202611280011 · 内存泄漏', url: 'https://tracker.example.internal/item/BUG202611280011', author: 'alice', at: '2026-11-28T00:01:00Z', removable: false },
      { materialId: 'm3', title: 'BUG202611280012 · 超时重试', url: 'https://tracker.example.internal/item/BUG202611280012', author: 'alice', at: '2026-11-28T00:02:00Z', removable: true },
      { materialId: 'm3-locked', title: 'BUG202611280012 · 节点绑定链接', url: 'https://tracker.example.internal/item/BUG202611280012?node=1', author: 'bob', at: '2026-11-28T00:02:30Z', removable: false },
      { materialId: 'm4', title: 'BUG202600000404 · 已删除条目', url: 'https://tracker.example.internal/item/BUG202600000404', author: 'alice', at: '2026-11-28T00:03:00Z' },
    ],
  })
  t.after(() => active.close())
  await active.page.goto(active.url)
  await active.page.getByText('条目摘要 BUG202611280001').waitFor()
  await active.page.getByText('条目摘要 BUG202611280012').waitFor()
  await active.page.getByText('记录不存在或无权查看').waitFor()
  const batchCalls = active.calls.filter(call => call.action === 'datasource.items.batch-get')
  checkpoint.deepEqual(batchCalls.map(call => (call.body.keys as string[]).length), [3, 1])
  checkpoint.equal(batchCalls[0]?.timeout, String(EXTERNAL_RECORDS_CALL_TIMEOUT_MS))

  checkpoint.equal(await active.page.getByRole('button', { name: '移除关联 BUG202611280011' }).count(), 0)
  checkpoint.equal(await active.page.getByRole('button', { name: '移除关联 BUG202611280012' }).count(), 0)
  await active.page.getByRole('button', { name: 'BUG202611280011', exact: true }).click()
  await active.page.getByText('全量构建节点').waitFor()
  checkpoint.equal(await active.page.getByRole('dialog').getByRole('button', { name: /移除关联/ }).count(), 0)
  await active.page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await waitForAntdOverlayHidden(active.page)

  await active.page.getByRole('button', { name: '移除关联 BUG202611280001' }).click()
  await active.page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click()
  await active.page.waitForFunction('document.getElementById("intent").textContent.includes("m1-dup")')
  checkpoint.deepEqual(JSON.parse(await active.page.locator('#intent').innerText()), { type: 'task.materials.unlink', materialIds: ['m1', 'm1-dup'] })
  await waitForAntdOverlayHidden(active.page)

  await active.page.getByRole('button', { name: '移除关联 BUG202600000404' }).click()
  await active.page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click()
  await active.page.waitForFunction('document.getElementById("intent").textContent.includes("m4")')
  checkpoint.deepEqual(JSON.parse(await active.page.locator('#intent').innerText()), { type: 'task.materials.unlink', materialIds: ['m4'] })
  await waitForAntdOverlayHidden(active.page)

  checkpoint.equal(active.calls.some(call => call.action === 'datasource.items.section'), false)
  await active.page.getByRole('button', { name: 'BUG202611280001', exact: true }).click()
  await active.page.getByText('全量构建节点').waitFor()
  checkpoint.equal(active.calls.some(call => call.action === 'datasource.items.section'), false)
  await active.page.getByRole('tab', { name: '评论' }).click()
  await active.page.getByText('懒加载评论正文').waitFor()
  await active.page.getByRole('tab', { name: '关联变更' }).click()
  await active.page.getByText('fix: 懒加载变更标题').waitFor()
  await active.page.evaluate('document.getElementById("intent").textContent = ""')
  await active.page.getByRole('dialog').getByRole('button', { name: /移除关联/ }).click()
  await active.page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click()
  await active.page.waitForFunction('document.getElementById("intent").textContent.includes("m1-dup")')
  checkpoint.deepEqual(JSON.parse(await active.page.locator('#intent').innerText()), { type: 'task.materials.unlink', materialIds: ['m1', 'm1-dup'] })
  await waitForAntdOverlayHidden(active.page)
  checkpoint.equal(await active.page.getByRole('dialog').count(), 0)

  await active.page.evaluate('document.getElementById("intent").textContent = ""')

  active.triggerTooLargeOnce()
  await active.page.getByRole('button', { name: '关联缺陷工单' }).click()
  await active.page.getByText(/单次响应超出 4 MiB 限制/).waitFor()
  await active.page.getByRole('button', { name: /缩减为每页 10 条重试/ }).click()
  await active.page.getByText('新待关联条目').waitFor()

  const listCallsBeforeAll = active.calls.filter(call => call.action === 'datasource.items.list').length
  const allViewResponse = active.page.waitForResponse(response => response.url().endsWith('/api/bundles/enterprise-connections/call-bound') && response.status() === 200 && Boolean(response.request().postData()?.includes('"datasource.items.list"')))
  await selectAntdOption(active.page, active.page.getByRole('combobox', { name: '筛选视角' }), '全部视角')
  await allViewResponse
  const allViewCall = active.calls.filter(call => call.action === 'datasource.items.list')[listCallsBeforeAll]
  checkpoint.ok(allViewCall)
  checkpoint.equal(allViewCall?.body.view, undefined)

  await active.page.getByRole('dialog').getByRole('button', { name: /取\s*消/ }).click()
  await waitForAntdOverlayHidden(active.page)
  const listCallsBeforeReopen = active.calls.filter(call => call.action === 'datasource.items.list').length
  const reopenResponse = active.page.waitForResponse(response => response.url().endsWith('/api/bundles/enterprise-connections/call-bound') && response.status() === 200 && Boolean(response.request().postData()?.includes('"datasource.items.list"')))
  await active.page.getByRole('button', { name: '关联缺陷工单' }).click()
  await reopenResponse
  await active.page.getByText('新待关联条目').waitFor()
  const reopenedCall = active.calls.filter(call => call.action === 'datasource.items.list')[listCallsBeforeReopen]
  checkpoint.ok(reopenedCall)
  checkpoint.equal(reopenedCall?.body.view, undefined)

  const alreadyLinkedCheckbox = active.page.getByRole('row', { name: /BUG202611280001/ }).getByRole('checkbox')
  checkpoint.equal(await alreadyLinkedCheckbox.isDisabled(), true)
  await active.page.getByRole('row', { name: /BUG202611280002/ }).getByRole('checkbox').check()
  await active.page.getByRole('button', { name: /确认关联 \(1\)/ }).click()
  await active.page.waitForFunction('document.getElementById("intent").textContent.length > 0')
  const emitted = JSON.parse(await active.page.locator('#intent').innerText()) as { type: string; items: Array<{ title: string; url: string }> }
  checkpoint.equal(emitted.type, 'task.materials.link')
  checkpoint.deepEqual(emitted.items, [{ title: 'BUG202611280002 · 新待关联条目', url: 'https://tracker.example.internal/item/BUG202611280002' }])

  await active.page.evaluate('window.dispatchEvent(new Event("teams-account-state-changed"))')
  await active.page.getByRole('alert').filter({ hasText: '账号或团队已变化' }).waitFor()
  checkpoint.deepEqual(active.errors, [])

  const readonlyPanel = await externalRecordsUiFixture({
    authenticated: true,
    readonly: true,
    links: [
      { materialId: 'm1', title: 'BUG202611280001 · 只读条目', url: 'https://tracker.example.internal/item/BUG202611280001', author: 'alice', at: '2026-11-28T00:00:00Z' },
      { materialId: 'm4', title: 'BUG202600000404 · 只读失效条目', url: 'https://tracker.example.internal/item/BUG202600000404', author: 'alice', at: '2026-11-28T00:03:00Z' },
    ],
  })
  t.after(() => readonlyPanel.close())
  await readonlyPanel.page.goto(readonlyPanel.url)
  await readonlyPanel.page.getByText('条目摘要 BUG202611280001').waitFor()
  await readonlyPanel.page.getByText('记录不存在或无权查看').waitFor()
  checkpoint.equal(await readonlyPanel.page.getByRole('button', { name: /移除关联/ }).count(), 0)
  checkpoint.equal(await readonlyPanel.page.getByRole('button', { name: '关联缺陷工单' }).count(), 0)
  await readonlyPanel.page.getByRole('button', { name: 'BUG202611280001', exact: true }).click()
  await readonlyPanel.page.getByText('全量构建节点').waitFor()
  checkpoint.equal(await readonlyPanel.page.getByRole('dialog').getByRole('button', { name: /移除关联/ }).count(), 0)
  checkpoint.deepEqual(readonlyPanel.errors, [])
})

caseTest('external-records optional facets and listColumns validate strictly and task-domain projection/hints stay decoupled', {
  category: 'unit',
  reason: 'Verifies backwards-compatible generic SPI extensions (listColumns, facets) in framework/shared and task-domain projection/mappingHints validation in team-collaboration-contracts without breaking v1 providers.',
}, () => {
  const dtsDescriptor = checkedExternalSourceDescriptor({
    displayName: 'DTS 单据',
    itemLabel: '单据',
    match: { keyPrefixes: ['DTS'] },
    views: [{ key: 'mine', label: '我处理的', default: true }],
    listColumns: [
      { key: 'severity', label: '严重级别', filterable: true },
      { key: 'discoverVersion', label: '发现版本', filterable: true },
    ],
  })
  checkpoint.equal(dtsDescriptor.listColumns?.length, 2)
  checkpoint.equal(dtsDescriptor.listColumns?.[0].key, 'severity')

  const listResult = checkedExternalRecordListResponse({
    state: 'ok',
    page: {
      items: [{
        key: 'DTS202612070001',
        title: '高并发场景下连接池偶发超时',
        url: 'https://dts.example.internal/ticket/DTS202612070001',
        status: '定位中',
        badge: { text: '严重', tone: 'error' },
        facets: [
          { key: 'severity', label: '严重级别', kind: 'badge', value: '严重', tone: 'error', showInList: true, filterable: true },
          { key: 'discoverVersion', label: '发现版本', kind: 'enum', value: '2026.12', showInList: true, filterable: true },
          { key: 'modules', label: '责任模块', kind: 'tags', value: ['gateway', 'db'], showInList: true, filterable: true },
        ],
      }],
      hasMore: false,
      total: 1,
    },
  }, 1, 20, 'dts-prod')
  checkpoint.equal(listResult.state, 'ok')
  if (listResult.state === 'ok') {
    const item = listResult.page.items[0]
    checkpoint.equal(item.facets?.length, 3)
    const projection = buildTaskExternalSourceProjection({
      providerId: 'dts-connector',
      providerName: 'DTS 单据',
      sourceKey: 'dts-prod',
      item,
      observedAt: '2026-12-07T08:00:00.000Z',
    })
    checkpoint.equal(projection.providerId, 'dts-connector')
    checkpoint.equal(projection.externalKey, 'DTS202612070001')
    checkpoint.equal(projection.externalState, '定位中')
    checkpoint.equal(projection.facets.length, 3)
  }

  const legacyProjection = buildTaskExternalSourceProjection({
    providerId: 'legacy-tracker',
    providerName: '缺陷工单',
    sourceKey: 'prod',
    item: sampleDetail('BUG202612070009'),
    observedAt: '2026-12-07T08:00:00.000Z',
  })
  checkpoint.equal(legacyProjection.facets[0]?.key, 'badge')
  checkpoint.equal(legacyProjection.facets[0]?.value, '严重')

  checkpoint.deepEqual(checkedSourceMappingHints({ priority: 'p1', deliveryDate: '2026-12-10', labels: ['dts', 'gateway'] }), { priority: 'p1', deliveryDate: '2026-12-10', labels: ['dts', 'gateway'] })
  checkpoint.throws(() => checkedSourceMappingHints({ deliveryDate: '2026-02-30' }), /invalid task command/)
  checkpoint.throws(() => checkedSourceMappingHints({ priority: 'p9' }), /invalid task command/)
  checkpoint.throws(() => checkedExternalSourceFacets(Array.from({ length: 17 }, (_, i) => ({ key: `k${i}`, label: `L${i}`, kind: 'text', value: 'v' }))), /16/)
  checkpoint.throws(() => checkedTaskExternalSourceProjection({ providerId: 'dts-connector', providerName: 'DTS', kind: 'ticket', externalKey: 'DTS1', identityKey: 'id1', url: 'javascript:alert(1)', facets: [], observedAt: '2026-12-07T08:00:00Z' }), /invalid task command/)
})
