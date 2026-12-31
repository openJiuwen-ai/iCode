// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { observeBrowserReads, assertLocatorVisible, launchTestBrowser, openAntdSelectDropdown, selectAntdOption } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { startUiServer } from '../../../client/gateway/src/server.js'

const registry = 'https://registry.example.test'
const entry = (name: string, subscribed = false) => ({ name, description: `${name} description`, audience: 'all', subscribed, publisherUserId: 'publisher-one' })
const installed = (name: string, id: string) => ({ id, version: '2.0.0', enabled: true, previousVersion: '1.0.0', market: { name, registry } })
const localInstalled = (id: string, path = `/tmp/dev-plugins/${id}`) => ({ id, version: '0.1.0', enabled: true, local: { path } })
const extension = (id: string, name: string) => ({ id, name, extensionType: 'h5', version: '1.0.0', enabled: true, health: 'healthy', permissions: [], publisher: 'test-publisher', source: 'https://example.test/manifest.json', contributions: { pages: [{ id: 'home', title: `${name} page` }] } })

async function fixture() {
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = 'teams-extension-ui-fixture'
  const state = {
    entries: [entry('both', true), entry('installed-only'), entry('subscribed-only', true), entry('market-only')],
    installed: [installed('both', 'both-id'), installed('installed-only', 'installed-id'), installed('withdrawn', 'withdrawn-id')],
    localPlugins: [] as Array<ReturnType<typeof localInstalled>>,
    extensions: [{ ...extension('both-id', 'duplicated-market-install'), extensionType: 'native', source: `npm:${registry}both`, health: 'critical', lastError: 'plugin startup failed', permissions: ['client.state.read'] }, extension('manual-id', 'manual-extension')],
    marketError: false, inventoryError: false, localPluginsError: false, delayedVersion: '', pendingVersions: new Map<string, ServerResponse>(),
    publications: [] as ReturnType<typeof entry>[], publisherGroups: [] as Array<{ id: string; name: string }>,
    delayedOperation: '', pendingOperations: new Map<string, ServerResponse>(),
    actions: [] as Array<{ path: string; body: Record<string, unknown> }>,
    uploads: [] as Buffer[],
  }
  const streams = new Set<ServerResponse>()
  const core = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost')
    const json = (value: unknown, status = 200) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (url.pathname === '/api/bundles/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write('event: ready\ndata: {}\n\n')
      streams.add(response); response.once('close', () => streams.delete(response)); return
    }
    if (url.pathname === '/api/plugin-market/versions') {
      const name = url.searchParams.get('name')!
      if (name === state.delayedVersion) { state.pendingVersions.set(name, response); return }
      return json({ versions: [{ version: '2.0.0', description: `${name} latest`, releaseNotes: '', engines: { teams: '>=1' } }] })
    }
    if (request.method === 'POST' && url.pathname === '/api/plugin-market/publish') {
      const chunks: Buffer[] = []; request.on('data', chunk => { chunks.push(chunk) }); request.on('end', () => {
        state.uploads.push(Buffer.concat(chunks)); json({ npm: { name: '@teams-user-fixture/uploaded', version: '1.2.3' } })
      }); return
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/plugin-market/')) {
      let raw = ''; request.on('data', chunk => { raw += chunk }); request.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>
        state.actions.push({ path: url.pathname, body })
        const item = state.entries.find(item => item.name === body.name)
        if (url.pathname.endsWith('/unsubscribe') && item) item.subscribed = false
        if (url.pathname.endsWith('/subscribe') && item) item.subscribed = true
        const [, , , id, action] = url.pathname.split('/')
        const local = state.installed.find(item => item.id === id)
        if (local && action === 'disable') local.enabled = false
        if (local && action === 'enable') local.enabled = true
        if (local && action === 'rollback') local.version = local.previousVersion
        if (local && action === 'uninstall') state.installed = state.installed.filter(item => item.id !== id)
        if (url.pathname === state.delayedOperation) { state.pendingOperations.set(url.pathname, response); return }
        json({ ok: true })
      }); return
    }
    if (request.method === 'POST' && url.pathname.startsWith('/api/local-plugins/')) {
      let raw = ''; request.on('data', chunk => { raw += chunk }); request.on('end', () => {
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
        state.actions.push({ path: url.pathname, body })
        const [, , , id, action] = url.pathname.split('/')
        const local = state.localPlugins.find(item => item.id === id)
        if (local && action === 'disable') local.enabled = false
        if (local && action === 'enable') local.enabled = true
        if (local && action === 'uninstall') state.localPlugins = state.localPlugins.filter(item => item.id !== id)
        json({ plugins: state.localPlugins })
      }); return
    }
    if (url.pathname === '/api/local-plugins') return state.localPluginsError ? json({ error: 'local plugins unavailable' }, 503) : json({ plugins: state.localPlugins })
    if (url.pathname === '/api/plugin-market') return state.marketError ? json({ error: 'market unavailable' }, 503) : json({ registry, entries: state.entries })
    if (url.pathname === '/api/plugin-market/installed') return json({ plugins: state.installed })
    if (url.pathname === '/api/plugin-market/publications') return json({ entries: state.publications })
    if (url.pathname === '/api/plugin-market/publisher-groups') return json({ groups: state.publisherGroups })
    if (url.pathname === '/api/extensions') return state.inventoryError ? json({ error: 'inventory unavailable' }, 503) : json({ extensions: state.extensions })
    if (url.pathname === '/api/bundles/account-access/ui.js') {
      response.writeHead(200, { 'content-type': 'text/javascript' }).end(`export const version='stub';export const uiApi='2';
export default async function(ctx,config){config.register({id:'gate',slot:'startup',title:'登录门桩'})}
export function mount(container,context){setTimeout(()=>context.continue(),0)}`); return
    }
    if (url.pathname === '/api/bundles/contributions') return json({ bundles: [{ id: 'account-access', version: 'stub', module: '/api/bundles/account-access/ui.js?v=stub' }] })
    if (url.pathname === '/api/local-state') return json({ connected: true, components: [] })
    json({})
  }).listen(0, '127.0.0.1')
  await once(core, 'listening')
  const daemon = createServer((request, response) => {
    if (request.url === '/api/events') { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': ready\n\n'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ platform: { currentVersion: '1.0.0' } }))
  }).listen(0, '127.0.0.1')
  await once(daemon, 'listening')
  const gateway = startUiServer(0, `http://127.0.0.1:${(core.address() as { port: number }).port}`, { daemonUrl: `http://127.0.0.1:${(daemon.address() as { port: number }).port}` })
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage(); page.setDefaultTimeout(6000)
  const origin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`
  return { page, state, open: (tab = 'mine') => page.goto(`${origin}/#extensions?tab=${tab}`), async close() {
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
    await browser.close()
    for (const stream of streams) stream.end()
    for (const response of state.pendingVersions.values()) response.end()
    for (const response of state.pendingOperations.values()) response.end()
    await Promise.all([core, daemon, gateway].map(server => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })))
    await gateway.closeTrace()
  } }
}

caseTest('My extensions combines subscriptions and local installations without losing withdrawn or manual extensions', { category: 'unit', reason: 'Real Teams extensions UI in Chromium uses controlled API inventories to verify rendering, filtering and action routing, not actual installation execution.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.open()
    const cards = f.page.locator('.plugin-market > .resource-grid > article')
    await cards.filter({ has: f.page.getByRole('heading', { name: 'withdrawn', exact: true }) }).waitFor()
    assert.deepEqual(await cards.locator('h3').allTextContents(), ['both', 'subscribed-only', 'installed-only', 'withdrawn'])
    assert.equal(await cards.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).count(), 1)
    const both = cards.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) })
    await both.getByText('plugin startup failed', { exact: true }).waitFor()
    assert.equal(await both.getByText('异常', { exact: true }).count(), 1)
    await both.getByText('扩展详情', { exact: true }).click()
    assert.equal(await both.getByText('client.state.read', { exact: false }).isVisible(), true)
    assert.equal(await both.getByText(`npm:${registry}both`, { exact: true }).isVisible(), true)
    await f.page.getByLabel('搜索市场扩展').fill('no-such-extension')
    await f.page.getByText('没有匹配的扩展。', { exact: true }).waitFor()
    assert.equal(await cards.count(), 0)
    await f.page.getByLabel('搜索市场扩展').fill('withdrawn')
    await cards.first().waitFor()
    assert.equal(await cards.count(), 1)
    const withdrawn = cards.first()
    assert.equal(await withdrawn.getByText('此扩展当前不在可见市场目录中，仍可管理本机安装。').count(), 1)
    assert.equal(await withdrawn.getByRole('button', { name: '查看版本与安装' }).count(), 0)
    await withdrawn.getByRole('button', { name: /停\s*用/, exact: true }).click()
    await withdrawn.getByRole('button', { name: /启\s*用/, exact: true }).waitFor()
    await withdrawn.getByRole('button', { name: '回滚至 1.0.0' }).click()
    await withdrawn.getByText('本机 1.0.0 · 已停用', { exact: true }).waitFor()
    await withdrawn.getByRole('button', { name: /卸\s*载/, exact: true }).click()
    await f.page.getByText('没有匹配的扩展。', { exact: true }).waitFor()
    assert.equal(await cards.count(), 0)
    assert.deepEqual(f.state.actions.map(item => item.path), ['/api/plugin-market/withdrawn-id/disable', '/api/plugin-market/withdrawn-id/rollback', '/api/plugin-market/withdrawn-id/uninstall'])
    await f.page.getByLabel('搜索市场扩展').fill('')
    await cards.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).getByRole('button', { name: '取消订阅' }).click()
    await f.page.getByRole('status').filter({ hasText: '已取消订阅' }).waitFor()
    assert.equal(await cards.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).count(), 1)
    await cards.filter({ has: f.page.getByRole('heading', { name: 'subscribed-only', exact: true }) }).getByRole('button', { name: '取消订阅' }).click()
    await cards.filter({ has: f.page.getByRole('heading', { name: 'subscribed-only', exact: true }) }).waitFor({ state: 'detached' })
    await f.page.getByText('手动安装与其他扩展', { exact: true }).click()
    await f.page.getByRole('heading', { name: 'manual-extension', exact: true }).waitFor()
    assert.equal(await f.page.getByRole('heading', { name: 'duplicated-market-install', exact: true }).count(), 0)
    assert.equal(await f.page.getByText('Manifest URL', { exact: true }).count(), 1)
    const manual = f.page.locator('.extension-card').filter({ has: f.page.getByRole('heading', { name: 'manual-extension', exact: true }) })
    await manual.getByText('扩展详情', { exact: true }).click()
    assert.equal(await manual.getByText('https://example.test/manifest.json', { exact: true }).isVisible(), true)
    await f.page.getByRole('tab', { name: '扩展市场', exact: true }).click()
    await f.page.getByRole('heading', { name: 'market-only', exact: true }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: /卸\s*载/, exact: true }).count(), 0)
    assert.equal(await f.page.getByText('手动安装与其他扩展', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('An earlier local extension operation cannot clear publications or publisher groups after changing tabs', { category: 'unit', reason: 'A delayed controlled mutation response verifies asynchronous state ownership in the real browser UI, without claiming backend operation execution.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    f.state.publications = [entry('my-publication')]
    f.state.publisherGroups = [{ id: 'team-one', name: 'Fixture Team' }]
    f.state.delayedOperation = '/api/plugin-market/both-id/disable'
    await f.open()
    const requested = f.page.waitForRequest(request => new URL(request.url()).pathname === f.state.delayedOperation)
    await f.page.locator('.resource-card').filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).getByRole('button', { name: /停\s*用/, exact: true }).click()
    await requested
    await f.page.getByRole('tab', { name: '扩展发布', exact: true }).click()
    await f.page.getByRole('heading', { name: 'my-publication', exact: true }).waitFor()
    await f.page.getByLabel('可见范围').getByText('指定团队', { exact: true }).click()
    await selectAntdOption(f.page, '选择可管理团队', 'Fixture Team')
    const delayed = f.state.pendingOperations.get(f.state.delayedOperation)!
    delayed.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
    f.state.pendingOperations.delete(f.state.delayedOperation)
    await f.page.getByRole('status').filter({ hasText: '本机状态已更新' }).waitFor()
    assert.equal(await f.page.getByRole('heading', { name: 'my-publication', exact: true }).count(), 1)
    const reopenedDropdown = await openAntdSelectDropdown(f.page, '选择可管理团队')
    const reopenedOption = reopenedDropdown.getByText('Fixture Team', { exact: true })
    await assertLocatorVisible(reopenedOption)
  } finally { await f.close() }
})

caseTest('Teams extension tabs retain selected package and publication draft before and after uploading', { category: 'unit', reason: 'Real browser form and file selection use controlled upload responses to verify draft persistence across tabs; no Registry publication is performed.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.open('publish')
    await f.page.getByLabel('npm 包名').fill('@teams-user-fixture/draft')
    await f.page.getByLabel('发布版本').fill('0.1.0')
    await f.page.getByLabel('插件描述').fill('Unregistered extension draft')
    const bytes = Buffer.from('fixture npm package bytes')
    await f.page.getByLabel('选择 npm pack 包').setInputFiles({ name: 'extension.tgz', mimeType: 'application/octet-stream', buffer: bytes })
    await f.page.getByRole('tab', { name: '扩展市场', exact: true }).click()
    await f.page.getByRole('tab', { name: '扩展市场', exact: true, selected: true }).waitFor()
    assert.equal(await f.page.getByLabel('npm 包名').isVisible(), false)
    await f.page.getByRole('tab', { name: '我的扩展', exact: true }).click()
    await f.page.getByRole('tab', { name: '我的扩展', exact: true, selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '扩展发布', exact: true }).click()
    await f.page.getByRole('tab', { name: '扩展发布', exact: true, selected: true }).waitFor()
    assert.equal(await f.page.getByLabel('npm 包名').inputValue(), '@teams-user-fixture/draft')
    assert.equal(await f.page.getByLabel('发布版本').inputValue(), '0.1.0')
    assert.equal(await f.page.getByLabel('插件描述').inputValue(), 'Unregistered extension draft')
    assert.equal(await f.page.getByLabel('选择 npm pack 包').evaluate((input: HTMLInputElement) => input.files?.[0]?.name), 'extension.tgz')
    await f.page.getByRole('button', { name: '发布 npm 包', exact: true }).click()
    await f.page.getByRole('status').filter({ hasText: 'npm 已发布 @teams-user-fixture/uploaded@1.2.3' }).waitFor()
    assert.deepEqual(f.state.uploads, [bytes])
    await f.page.getByRole('tab', { name: '扩展市场', exact: true }).click()
    await f.page.getByRole('tab', { name: '扩展市场', exact: true, selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '扩展发布', exact: true }).click()
    await f.page.getByRole('tab', { name: '扩展发布', exact: true, selected: true }).waitFor()
    assert.equal(await f.page.getByLabel('npm 包名').inputValue(), '@teams-user-fixture/uploaded')
    assert.equal(await f.page.getByLabel('发布版本').inputValue(), '1.2.3')
    assert.equal(await f.page.getByLabel('选择 npm pack 包').evaluate((input: HTMLInputElement) => input.files?.[0]?.name), 'extension.tgz')
    await f.page.getByRole('button', { name: '登记版本及受众' }).click()
    await f.page.getByRole('status').filter({ hasText: '市场登记成功' }).waitFor()
    assert.deepEqual(f.state.actions.at(-1), { path: '/api/plugin-market/register', body: { name: '@teams-user-fixture/uploaded', version: '1.2.3', description: 'Unregistered extension draft', audience: 'all' } })
  } finally { await f.close() }
})

caseTest('Teams extensions exposes inventory failures and ignores an older package version response after selection changes', { category: 'unit', reason: 'Controlled inventory errors and ordered HTTP responses exercise browser presentation and effect cleanup without claiming backend lifecycle evidence.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    f.state.marketError = true
    await f.open()
    await f.page.getByRole('alert').filter({ hasText: 'market unavailable' }).waitFor()
    assert.equal(await f.page.getByText('暂无已安装或已订阅的市场扩展。', { exact: true }).count(), 0)
    const local = f.page.locator('.plugin-market .resource-card')
    await local.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).getByText('plugin startup failed', { exact: true }).waitFor()
    assert.equal(await local.count(), 3)
    assert.equal(await local.getByText('市场状态未知，本机安装可独立管理。', { exact: true }).count(), 3)
    assert.equal(await local.getByText('此扩展当前不在可见市场目录中，仍可管理本机安装。', { exact: true }).count(), 0)
    const critical = local.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) })
    assert.equal(await critical.getByText('异常', { exact: true }).count(), 1)
    await critical.getByRole('button', { name: /停\s*用/, exact: true }).click()
    await critical.getByRole('button', { name: /启\s*用/, exact: true }).waitFor()
    assert.equal(f.state.actions.at(-1)?.path, '/api/plugin-market/both-id/disable')
    await f.page.getByText('手动安装与其他扩展', { exact: true }).click()
    await f.page.getByRole('heading', { name: 'manual-extension', exact: true }).waitFor()
    assert.equal(await f.page.getByText('Manifest URL', { exact: true }).isVisible(), true)
    assert.equal(await f.page.getByRole('heading', { name: 'duplicated-market-install', exact: true }).count(), 0)
    f.state.marketError = false; f.state.inventoryError = true
    await f.page.reload()
    await f.page.getByText('手动安装与其他扩展', { exact: true }).click()
    const manual = f.page.locator('.plugin-market > details')
    await manual.getByRole('alert').filter({ hasText: 'inventory unavailable' }).waitFor()
    assert.equal(await manual.getByText('暂无扩展。', { exact: true }).count(), 0)
    assert.equal(await manual.locator('.extension-card').count(), 0)
    f.state.inventoryError = false; f.state.delayedVersion = 'both'
    await f.open('market')
    const both = f.page.locator('.resource-card').filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) })
    const previousVersions = await observeBrowserReads(f.page, { path: '/api/plugin-market/versions' })
    const pending = f.page.waitForRequest(request => new URL(request.url()).pathname === '/api/plugin-market/versions' && new URL(request.url()).searchParams.get('name') === 'both')
    await both.getByRole('button', { name: '查看版本与安装' }).click()
    await pending
    await f.page.locator('.resource-card').filter({ has: f.page.getByRole('heading', { name: 'installed-only', exact: true }) }).getByRole('button', { name: '查看版本与安装' }).click()
    await f.page.getByText('installed-only latest', { exact: true }).waitFor()
    const firstResponse = f.page.waitForResponse(response => new URL(response.url()).pathname === '/api/plugin-market/versions' && new URL(response.url()).searchParams.get('name') === 'both')
    const delayed = f.state.pendingVersions.get('both')!
    delayed.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ versions: [{ version: '9.0.0', description: 'stale package response', releaseNotes: '' }] }))
    f.state.pendingVersions.delete('both')
    await firstResponse
    await previousVersions()
    assert.equal(await f.page.getByText('installed-only latest', { exact: true }).count(), 1)
    assert.equal(await f.page.getByText('stale package response', { exact: true }).count(), 0)
  } finally { await f.close() }
})

caseTest('My extensions renders locally installed plugins with reload and uninstall controls and isolates local list failures', { category: 'unit', reason: 'Real Teams extensions UI in Chromium uses controlled /api/local-plugins responses to verify local plugin cards, action routing and error isolation.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    f.state.localPlugins = [localInstalled('local-dev-tool')]
    f.state.extensions.push({ ...extension('local-dev-tool', 'local-dev-tool'), extensionType: 'native', source: 'local:/tmp/dev-plugins/local-dev-tool' })
    await f.open()
    const cards = f.page.locator('.plugin-market > .resource-grid > article')
    const localCard = cards.filter({ has: f.page.getByRole('heading', { name: 'local-dev-tool', exact: true }) })
    await localCard.waitFor()
    assert.equal(await localCard.getByText('本地安装', { exact: true }).count(), 1)
    assert.equal(await localCard.getByText('来源：/tmp/dev-plugins/local-dev-tool', { exact: true }).count(), 1)
    await localCard.getByRole('button', { name: /重\s*载/, exact: true }).click()
    await f.page.getByRole('status').filter({ hasText: '已重新加载本地插件' }).waitFor()
    await localCard.getByRole('button', { name: /停\s*用/, exact: true }).click()
    await localCard.getByRole('button', { name: /启\s*用/, exact: true }).waitFor()
    await localCard.getByRole('button', { name: /卸\s*载/, exact: true }).click()
    await localCard.waitFor({ state: 'detached' })
    assert.deepEqual(f.state.actions.map(item => item.path), [
      '/api/local-plugins/local-dev-tool/reload',
      '/api/local-plugins/local-dev-tool/disable',
      '/api/local-plugins/local-dev-tool/uninstall',
    ])
    f.state.localPluginsError = true
    await f.page.reload()
    await f.page.getByRole('alert').filter({ hasText: 'local plugins unavailable' }).waitFor()
    await cards.filter({ has: f.page.getByRole('heading', { name: 'both', exact: true }) }).waitFor()
  } finally { await f.close() }
})
