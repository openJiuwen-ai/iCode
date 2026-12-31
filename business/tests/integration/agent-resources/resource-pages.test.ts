// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { selectAntdOption, assertLocatorText, assertLocatorTextContains } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { launchResourceUiBrowser as launchTestBrowser, captureResourceUi, marketCardBoxes, waitForTooltipSettled, publicationUiReadFixture, resourceUiReadFixture, resourceUiStateFixture } from './application-ui-fixtures.js'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

const publishIdentity = { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
const publishPageReply = (command: Record<string, unknown>, source: any, groupId: string) => {
  const publication = { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', name: source.name, category: source.category, toolType: source.toolType, owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, status: 'published', versions: [], createdAt: '2026-01-01T00:00:00.000Z' }
  if (command.action === 'version.publish') return { state: 'published', publication, localId: command.localId, version: command.version, localLink: 'recorded', accountHistory: 'recorded', warnings: [] }
  if (command.stage === 'options') return { state: 'options', source, identity: publishIdentity, targets: [], owners: [
    { owner: { kind: 'personal', subject: 'user-a' }, label: '个人发布', visibilities: [{ kind: 'private' }, { kind: 'public' }] },
    { owner: { kind: 'group', groupId }, label: '团队发布：平台团队', visibilities: [{ kind: 'group', groupId }, { kind: 'public' }] },
  ], groups: [{ id: groupId, name: '平台团队' }], sourceNote: '', newNeedsCopy: false }
  return { state: 'content', target: command.target, source, identity: publishIdentity, review: { definition: { category: 'model', name: 'k3', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: k3\nname: k3\nprovider: anthropic\nmodel_id: k3-v2\napi_key: ${credential:MODEL_API_KEY}\n' } }, files: [], dependencies: [] }, packageSha256: 'a'.repeat(64), sourceFingerprint: 'f'.repeat(64), needsCopy: false, comparison: { state: 'no-version' } }
}

async function resourceDetailFixture(extraCards = false) {
  const bundle = await build({ stdin: { contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${resourceUiStateFixture}
window.detailReadsSettled=0;
mount(document.querySelector('main'),{state:resourceState,contributionId:'agent-resource-market',signal:resourceStateLifetime.signal,observation:{tracedJson:async(_name,url,init)=>{
  const body=JSON.parse(init.body);
  try{const response=await fetch(url,init);return {response,value:await response.json()}}
  finally{if(body.action==='resource.detail')window.detailReadsSettled++}
}}});`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const release = (version: string) => ({ version, sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00.000Z', dependencyCount: 0 })
  const initial = { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner: { kind: 'personal', subject: 'publisher' }, visibility: { kind: 'public' }, name: 'fresh-detail-skill', description: '旧详情', category: 'skill', toolType: null, status: 'published', versions: [release('1.0.0'), release('1.1.0')], createdAt: '2026-01-01T00:00:00.000Z' }
  const unrelated = { ...initial, id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'unrelated-skill' }
  const state = { publication: structuredClone(initial), subject: 'user-a', failure: null as { status: number; message: string } | null, pause: false, rejectObtain: false }
  const inventory = { catalog: { resources: [], applications: [], revision: 'fixture' }, acquired: [], published: [], derived: [], subscriptions: [] }
  const calls: Array<Record<string, unknown>> = []
  let resume: (() => void) | undefined, start!: () => void
  const detailStarted = new Promise<void>(resolve => { start = resolve })
  const browser = await launchTestBrowser(), page = await browser.newPage()
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method !== 'POST') { response.writeHead(200, { 'content-type': 'text/html' }); response.end(`<style>${uiCss}</style><main></main><script type="module" src="/app.js"></script>`); return }
    let raw = ''; for await (const chunk of request) raw += chunk
    const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
    try {
      let result: unknown
      if (command.action === 'identity') result = { account: { userId: state.subject, username: state.subject }, roster: { groups: [] } }
      else if (['catalog.page', 'catalog.owners'].includes(String(command.action))) result = [initial, unrelated, ...(extraCards ? [3, 4].map(i => ({ ...initial, id: `extra-${i}`, name: `其他资源 ${i}`, description: i === 3 ? '' : '一句话描述' })) : [])]
      else if (command.action === 'market.list') result = { state: 'ok', page: 1, pageSize: command.pageSize, total: 4, items: [1, 2, 3, 4].map(i => ({ id: `market-${i}`, name: `企业资源 ${i}`, description: i === 1 ? initial.description : '简短用途说明', version: '1.0.0', publisherId: 'publisher', skillId: `skill-${i}` })) }
      else if (command.action === 'resource.detail') {
        if (command.id !== initial.id) throw new Error('Unexpected detail target')
        start()
        if (state.pause) await new Promise<void>(resolve => { resume = resolve })
        if (state.failure) throw Object.assign(new Error(state.failure.message), { status: state.failure.status })
        result = state.publication
      } else if (command.action === 'directory.lookup') result = []
      else if (command.action === 'resource.inspect') result = [{ resource: state.publication, version: command.version, files: ['SKILL.md'], dependencies: [] }]
      else if (command.action === 'resource.obtain' && state.rejectObtain) throw Object.assign(new Error('资源版本已下架'), { status: 403 })
      else throw new Error('Unexpected detail fixture action: ' + String(command.action))
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: resourceUiReadFixture(command, result, inventory) }))
    } catch (error) {
      response.writeHead((error as { status?: number }).status ?? 500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: (error as Error).message }))
    }
  }).listen(0, '127.0.0.1')
  server.unref()
  await once(server, 'listening')
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  const card = page.locator('.resource-card').filter({ has: page.getByRole('heading', { name: initial.name, exact: true }) })
  await card.waitFor()
  return { page, state, initial, calls, errors, detailStarted, release, details: card.getByRole('button', { name: '查看详情', exact: true }), resume() { resume?.() }, async close() { resume?.(); await browser.close(); server.close(); await once(server, 'close') } }
}

for (const theme of ['light', 'dark']) caseTest(`clipped descriptions share an accessible full preview across resource views: ${theme}`, {
  category: 'unit', reason: '使用真实公共样式验证网格、列表和企业市场：短描述不弹浮层，截断描述支持悬浮和键盘查看，切换视图清除旧浮层，覆盖明暗主题。',
}, async () => {
  const f = await resourceDetailFixture(true)
  try {
    const text = '这里是资源的完整业务描述，包含使用范围、输入条件和执行步骤。'.repeat(18)
    f.initial.description = text
    await f.page.setViewportSize({ width: 1100, height: 850 })
    await f.page.reload()
    await f.page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
    const description = f.page.locator('.resource-card,.resource-row').filter({ has: f.page.getByText('fresh-detail-skill', { exact: true }) }).locator('.resource-description')
    const short = f.page.locator('.resource-card').filter({ has: f.page.getByRole('heading', { name: 'unrelated-skill', exact: true }) }).locator('.resource-description')
    await description.waitFor()
    const heights = (await marketCardBoxes(f.page, 'grid', 4)).map(box => box.height)
    assert.equal(heights.length, 4)
    assert.ok(Math.max(...heights) - Math.min(...heights) < 1, '长短描述及跨行卡片等高')
    assert.equal(await description.evaluate(node => node.scrollHeight > node.clientHeight), true)
    await f.page.clock.install()
    await short.focus(); await short.hover()
    assert.equal(await short.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), true)
    await f.page.clock.runFor(500)
    assert.equal(await f.page.getByRole('tooltip').count(), 0)
    await captureResourceUi(f.page, `14-${theme}-short-description`)
    await description.hover()
    await f.page.getByRole('tooltip').getByText(text, { exact: true }).waitFor()
    await captureResourceUi(f.page, `15-${theme}-grid-description`)
    await f.page.getByRole('button', { name: '列表视图' }).click()
    await f.page.getByRole('tooltip').waitFor({ state: 'hidden' })
    const rowHeights = await f.page.locator('.resource-row').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))
    assert.equal(rowHeights.length, 4)
    assert.ok(Math.max(...rowHeights) - Math.min(...rowHeights) < 1, '长条列表的长、短、空描述均等高')
    await captureResourceUi(f.page, `19-${theme}-list-equal-height`)
    await description.focus()
    await f.page.getByRole('tooltip').getByText(text, { exact: true }).waitFor()
    await waitForTooltipSettled(f.page)
    await captureResourceUi(f.page, `16-${theme}-list-keyboard-description`)
    assert.equal(await f.page.getByRole('tooltip').isVisible(), true)
    await description.press('Escape')
    await f.page.getByRole('tooltip').waitFor({ state: 'hidden' })
    await f.page.getByRole('button', { name: '企业市场', exact: true }).click()
    await f.page.locator('.resource-description').first().focus()
    await f.page.getByRole('tooltip').getByText(text, { exact: true }).waitFor()
    await captureResourceUi(f.page, `17-${theme}-enterprise-description`)
    const marketHeights = (await marketCardBoxes(f.page, 'grid', 4)).map(box => box.height)
    assert.equal(marketHeights.length, 4)
    assert.ok(Math.max(...marketHeights) - Math.min(...marketHeights) < 1, '企业市场跨行卡片等高')
    await f.page.getByRole('button', { name: '公开', exact: true }).click()
    await f.page.getByRole('tooltip').waitFor({ state: 'hidden' })
    await description.focus()
    await f.page.getByRole('tooltip').waitFor()
    await f.page.evaluate(() => (window as any).setResourceIdentity({ revision: 2, status: 'ready', value: { identity: null, identityRevision: 'logged-out' } }))
    await f.page.getByText('请先登录 Teams 账号', { exact: true }).waitFor()
    await f.page.getByRole('tooltip').waitFor({ state: 'hidden' })
    await captureResourceUi(f.page, `18-${theme}-logout-clears-description`)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('resource details refresh only the selected publication on every open without changing pages', {
  category: 'unit', reason: 'A browser opens the production detail entry against a stale two-card list. Changed remote metadata and versions must render from a single-ID response on each open, while no additional catalog reads occur.',
}, async () => {
  const fixture = await resourceDetailFixture()
  try {
    fixture.state.publication = { ...fixture.initial, description: '下架后的新详情', versions: [fixture.release('1.0.0')] }
    const catalogReads = fixture.calls.filter(call => call.action === 'catalog.page').length
    await fixture.details.click()
    const dialog = fixture.page.locator('.resource-dialog')
    await dialog.getByText('下架后的新详情', { exact: true }).waitFor()
    assert.deepEqual(await dialog.locator('.arc-version strong').allTextContents(), ['v1.0.0'])
    assert.equal(await dialog.getByRole('button', { name: '获取', exact: true }).isEnabled(), true)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    fixture.state.publication = { ...fixture.initial, description: '再次打开的新详情', versions: [fixture.release('1.2.0')] }
    await fixture.details.click()
    await dialog.getByText('再次打开的新详情', { exact: true }).waitFor()
    assert.deepEqual(await dialog.locator('.arc-version strong').allTextContents(), ['v1.2.0'])
    assert.deepEqual(fixture.calls.filter(call => call.action === 'resource.detail').map(call => call.id), [fixture.initial.id, fixture.initial.id])
    assert.equal(fixture.calls.filter(call => call.action === 'catalog.page').length, catalogReads)
    assert.equal(fixture.calls.some(call => call.action === 'resource.obtain'), false)
    assert.deepEqual(fixture.errors, [])
  } finally { await fixture.close() }
})

for (const failure of [{ status: 503, message: '详情服务不可用' }, { status: 403, message: '资源已下架或无权访问' }]) caseTest(`resource details stop on a failed fresh read: ${failure.status}`, {
  category: 'unit', reason: 'Fresh-read errors must surface without opening cached detail, reading dependencies, reloading the broad catalog or starting an obtain.',
}, async () => {
  const fixture = await resourceDetailFixture()
  try {
    fixture.state.failure = failure
    await fixture.details.click()
    await fixture.page.getByRole('dialog').filter({ hasText: failure.message }).waitFor()
    assert.equal(await fixture.page.locator('.resource-dialog .arc-versions').count(), 0)
    assert.equal(fixture.calls.filter(call => call.action === 'resource.detail').length, 1)
    assert.equal(fixture.calls.filter(call => call.action === 'catalog.page').length, 1)
    assert.equal(fixture.calls.some(call => ['resource.inspect', 'resource.obtain'].includes(String(call.action))), false)
  } finally { await fixture.close() }
})

caseTest('resource details discard a pending response after account replacement', {
  category: 'unit', reason: 'The real account lifetime guard must prevent an old account detail request from mounting a dialog after the user switches accounts.',
}, async () => {
  const fixture = await resourceDetailFixture()
  try {
    fixture.state.pause = true
    await fixture.details.click()
    await fixture.detailStarted
    fixture.state.subject = 'user-c'
    await fixture.page.evaluate(() => (window as any).setResourceIdentity({ revision: 2, status: 'ready', value: { identity: { contractVersion: 1, subject: 'user-c', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, identityRevision: 'fixture-2' } }))
    fixture.resume()
    await fixture.page.waitForFunction(() => (window as any).detailReadsSettled === 1)
    assert.equal(await fixture.page.locator('.resource-dialog').count(), 0)
    assert.equal(fixture.calls.some(call => call.action === 'resource.obtain'), false)
    assert.deepEqual(fixture.errors, [])
  } finally { await fixture.close() }
})

caseTest('resource obtain stops once when the selected version is withdrawn during confirmation', {
  category: 'unit', reason: 'After a valid detail and inspect, the server rejects the chosen version. The production UI must show failure without choosing another version, refreshing the catalog or retrying the write.',
}, async () => {
  const fixture = await resourceDetailFixture()
  try {
    await fixture.details.click()
    const row = fixture.page.locator('.resource-dialog .arc-version').filter({ has: fixture.page.getByText('v1.1.0', { exact: true }) })
    await row.getByRole('button', { name: '获取', exact: true }).click()
    const confirmation = fixture.page.getByRole('dialog').filter({ hasText: '将获取 fresh-detail-skill@1.1.0' })
    await confirmation.waitFor()
    fixture.state.rejectObtain = true
    await confirmation.getByRole('button', { name: '确认', exact: true }).click()
    await fixture.page.getByRole('dialog').filter({ hasText: '资源版本已下架' }).waitFor()
    assert.deepEqual(fixture.calls.filter(call => call.action === 'resource.obtain').map(call => ({ id: call.id, version: call.version })), [{ id: fixture.initial.id, version: '1.1.0' }])
    assert.equal(fixture.calls.filter(call => call.action === 'resource.detail').length, 1)
    assert.equal(fixture.calls.filter(call => call.action === 'catalog.page').length, 1)
    assert.equal(await fixture.page.getByText('操作成功', { exact: true }).count(), 0)
  } finally { await fixture.close() }
})

caseTest('Agent resource pages obtain separately from the Teams plugin market', { category: 'unit', reason: 'Isolated browser rendering fixture validates static page controls and navigation without business services.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: new URLSearchParams(location.search).get('page'), signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const publicationId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const groupId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString()
  const entry = (index: number, name: string, category: string, toolType: string | null, owner: Record<string, string>, visibility: Record<string, string>, description?: string, credentialRefs: string[] = []) => ({
    id: index === 1 ? publicationId : `bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbb${String(index).padStart(4, '0')}`,
    owner, visibility, name, category, toolType, status: 'published',
    ...(description === undefined ? {} : { description }),
    versions: [{ version: index === 1 ? '1.0.0' : `1.0.${index}`, sha256: 'a'.repeat(64), bytes: 1, credentialRefs, createdAt: at(index) }],
    createdAt: at(index),
  })
  const resources = [
    entry(1, 'fixture-skill', 'skill', null, { kind: 'personal', subject: 'user-a' }, { kind: 'public' }, '统一代码审查步骤与质量要求'),
    entry(2, 'fixture-agent-a', 'agent', 'icode', { kind: 'group', groupId }, { kind: 'group', groupId }, '组合团队规则、模型与研发工具'),
    entry(3, 'fixture-mcp-a', 'mcp', null, { kind: 'group', groupId }, { kind: 'group', groupId }, undefined, ['API_TOKEN']),
    entry(4, 'fixture-model-a', 'model', 'codex', { kind: 'personal', subject: 'user-b' }, { kind: 'public' }),
    entry(5, 'fixture-plugin-a', 'plugin', 'icode', { kind: 'group', groupId }, { kind: 'group', groupId }),
    entry(6, 'fixture-private-agent', 'agent', null, { kind: 'personal', subject: 'user-b' }, { kind: 'private' }),
    entry(7, 'fixture-review-skill', 'skill', null, { kind: 'personal', subject: 'user-a' }, { kind: 'public' }),
    entry(8, 'fixture-agent-b', 'agent', 'codex', { kind: 'group', groupId }, { kind: 'group', groupId }),
    entry(9, 'fixture-mcp-b', 'mcp', null, { kind: 'personal', subject: 'user-b' }, { kind: 'private' }),
    entry(10, 'fixture-model-b', 'model', null, { kind: 'group', groupId }, { kind: 'public' }),
    entry(11, 'fixture-retained-hook', 'hook', 'icode', { kind: 'personal', subject: 'user-a' }, { kind: 'private' }),
  ]
  const resource = resources[0]
  const calls: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [{ id: groupId, name: '平台团队', myRole: 'member' }] } }
        : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? resources
          : command.action === 'resource.inspect' ? [{ resource, version: '1.0.0', files: ['SKILL.md'], dependencies: [] }]
          : command.action === 'resource.obtain' ? { state: 'ok', acquired: [{ id: command.id, version: command.version }] }
          : command.action === 'local.create-model' ? { id: 'local-new', revision: 'r1' }
          : command.action === 'publish.prepare' ? publishPageReply(command, { id: 'local-new', category: 'model', name: '团队评审模型', toolType: 'icode', revision: 'r1' }, groupId)
          : command.action === 'resource.create' ? (() => { const created = { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', owner: command.owner, visibility: command.visibility, name: command.name, category: command.category, toolType: command.toolType, status: 'published', versions: [] as unknown[], createdAt: at(12) }; resources.push(created as never); return created })()
          : command.action === 'version.publish' ? (() => { const target = resources.find(item => item.id === command.id) as { versions: unknown[] } | undefined; target?.versions.push({ version: command.version, sha256: 'b'.repeat(64), bytes: 1, credentialRefs: ['MODEL_API_KEY'], createdAt: at(12) }); return {} })()
            : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [], applications: [], revision: null }, acquired: [] } : []
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=agent-resource-market`)
    assert.equal(await page.getByRole('button', { name: '＋ 发布资源' }).count(), 0, '创建模型入口已迁至我的资源页')
    assert.equal(await page.getByRole('region', { name: '资源工具栏' }).isVisible(), true)
    await page.getByText('可见资源 10', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: 'Hook', exact: true }).count(), 0)
    assert.equal(await page.getByRole('heading', { name: 'fixture-retained-hook' }).count(), 0)
    const firstPage = 10
    assert.equal(await page.locator('.resource-card').count(), firstPage)
    await page.getByText('可见资源 10', { exact: true }).waitFor()
    assert.equal(await page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    const first = page.locator('.resource-card').first()
    await assertLocatorText(first.locator('h3'), 'fixture-model-b')
    await assertLocatorText(first.locator('.resource-card-top-tags .resource-badge').first(), 'Model')
    const cardHeaderAndMeta = `${await first.locator('.resource-card-top-tags').textContent() ?? ''} ${await first.locator('.resource-meta').textContent() ?? ''} ${await first.locator('.resource-card-owner').textContent() ?? ''}`
    assert.match(cardHeaderAndMeta, /平台团队/)
    assert.match(cardHeaderAndMeta, /1\.0\.10/)
    assert.match(cardHeaderAndMeta, /公开/)
    assert.equal(await first.locator('footer').getByRole('button', { name: '获取', exact: true }).isVisible(), true)
    const callsCatalog = () => calls.filter(call => call.action === 'catalog.page').length
    await page.locator('[data-categories]').getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByText('可见资源 2', { exact: true }).waitFor()
    assert.equal(await page.locator('.resource-card').count(), 2)
    assert.equal(callsCatalog(), 2)
    await page.locator('[data-categories]').getByRole('button', { name: '全部', exact: true }).click()
    await page.getByText('可见资源 10', { exact: true }).waitFor()
    const search = page.getByPlaceholder('搜索 Agent、MCP、Skill、模型、插件…')
    await search.fill('fixture-skill')
    await page.getByText('可见资源 1', { exact: true }).waitFor()
    await search.fill('')
    await page.getByText('可见资源 10', { exact: true }).waitFor()
    await page.locator('[data-scopes]').getByRole('button', { name: '团队共享', exact: true }).click()
    await page.getByText('可见资源 4', { exact: true }).waitFor()
    const teamCards = await page.locator('.resource-card h3').allTextContents()
    assert.deepEqual(teamCards.slice().sort(), ['fixture-agent-a', 'fixture-agent-b', 'fixture-mcp-a', 'fixture-plugin-a'])
    await page.locator('[data-scopes]').getByRole('button', { name: '公开', exact: true }).click()
    await page.getByText('可见资源 4', { exact: true }).waitFor()
    await page.getByRole('heading', { name: 'fixture-model-b', exact: true }).waitFor()
    const orgCards = await page.locator('.resource-card h3').allTextContents()
    assert.deepEqual(orgCards.slice().sort(), ['fixture-model-a', 'fixture-model-b', 'fixture-review-skill', 'fixture-skill'])
    await page.locator('[data-scopes]').getByRole('button', { name: '仅自己', exact: true }).click()
    await page.getByText('可见资源 2', { exact: true }).waitFor()
    await page.locator('[data-scopes]').getByRole('button', { name: '全部', exact: true }).click()
    await page.getByText('可见资源 10', { exact: true }).waitFor()
    assert.equal(callsCatalog(), 9)
    await page.getByRole('button', { name: '列表视图' }).click()
    assert.equal(await page.locator('.resource-row').count(), firstPage)
    await page.getByRole('button', { name: '网格视图' }).click()
    assert.equal(await page.locator('.resource-card').count(), firstPage)
    await search.fill('fixture-skill')
    await page.getByText('可见资源 1', { exact: true }).waitFor()
    await page.getByRole('button', { name: '获取', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    const obtainToast = page.getByRole('status').filter({ hasText: '已获取到我的资源' })
    await obtainToast.waitFor()
    assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0, '获取成功提示不得以全屏模态阻塞后续操作')
    await obtainToast.getByRole('button', { name: '知道了' }).click()
    assert.equal(await obtainToast.count(), 0)
    assert.deepEqual(calls.find(call => call.action === 'resource.obtain'), { action: 'resource.obtain', id: publicationId, version: '1.0.0' })
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('shared resource views exclude Hook while preserving the five supported categories', { category: 'unit', reason: 'Browser fixtures include retained Hook entries and verify every shared-resource page hides them without hiding supported categories.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: new URLSearchParams(location.search).get('page'), signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const categories = ['agent', 'model', 'skill', 'mcp', 'plugin', 'hook']
  const resources = categories.map(category => ({ id: `fixture-${category}`, name: `fixture-${category}`, category, toolType: null,
    owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, status: 'published',
    createdAt: '2026-01-01T00:00:00Z', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: '2026-01-01T00:00:00Z' }] }))
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw)
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } }
        : command.action === 'local.account' ? { signedIn: true }
        : command.action === 'acquisition.list' ? [{kind:'shared',publicationId:'fixture-agent',version:'1.0.0',name:'fixture-agent',category:'agent',acquiredAt:'2026-01-01',status:'ok'}]
        : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: resources.map(item => ({ ...item, revision: 'local', payload: { kind: 'native', format: 'json', content: '{}' } })), applications: [] }, acquired: [], derived: [] }
        : resources
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    for (const id of ['agent-resource-market', 'agent-resource-published', 'agent-resource-local']) {
      await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=${id}`)
      await page.getByRole('heading', { name: 'fixture-agent', exact: true }).waitFor()
      const restoreEntry = id === 'agent-resource-local' ? ['恢复历史获取'] : []
      assert.deepEqual((await page.locator('main h3').allTextContents()).sort(), [...categories.filter(category => category !== 'hook').map(category => `fixture-${category}`), ...restoreEntry].sort())
      assert.deepEqual(await page.locator('[data-categories] button, .resource-filters .catalog-categories button').allTextContents(), ['全部', 'Agent', 'Model', 'Skill', 'MCP', 'Plugin'])
      for (const [category, label] of [['agent', 'Agent'], ['model', 'Model'], ['skill', 'Skill'], ['mcp', 'MCP'], ['plugin', 'Plugin']]) {
        await page.getByRole('button', { name: label, exact: true }).click()
        await page.waitForFunction(expected => document.querySelectorAll('main h3').length === expected.length && expected.every(name => [...document.querySelectorAll('main h3')].some(node => node.textContent === name)), [...restoreEntry, `fixture-${category}`])
        assert.deepEqual((await page.locator('main h3').allTextContents()).sort(), [...restoreEntry, `fixture-${category}`].sort())
      }
      await page.getByRole('button', { name: '全部', exact: true }).first().click()
      await page.waitForFunction(count => document.querySelectorAll('main h3').length === count, 5 + restoreEntry.length)
      assert.equal(await page.locator('main h3').count(), 5 + restoreEntry.length)
      assert.equal(await page.getByRole('heading', { name: 'fixture-hook', exact: true }).count(), 0)
    }
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('local resource page edits model definitions and publishes with group selection', { category: 'unit', reason: 'Isolated browser rendering fixture validates local library edit and publish dialogs without business services.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: new URLSearchParams(location.search).get('page'), signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const groupId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const localResource = { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', revision: 'a'.repeat(64), category: 'model', name: 'k3', description: '旧描述', toolType: 'icode', payload: { kind: 'native', format: 'yaml', content: 'id: k3\nname: k3\nprovider: anthropic\nmodel_id: k3\napi_key: sk-old\n' } }
  const calls: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [{ id: groupId, name: '平台团队', myRole: 'owner' }] } }
        : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [localResource], applications: [], revision: 'r'.repeat(64) }, acquired: [], derived: [] }
        : command.action === 'local.update-model' ? {...localResource, name:(command.model as {name:string}).name, revision:'b'.repeat(64)}
        : command.action === 'local.apply-targets' ? { contractVersion: 2, targets: [], relations: [], catalogRevision: 'r'.repeat(64), resourceRevision: localResource.revision, eligibility: { allowed: true } }
        : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? []
        : ['publication.page', 'publication.detail'].includes(String(command.action)) ? []
        : command.action === 'publish.prepare' || command.action === 'version.publish' ? publishPageReply(command, localResource, groupId)
        : {}
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=agent-resource-local`)
    await page.getByRole('heading', { name: 'k3' }).waitFor()
    assert.equal(calls.filter(call => call.action === 'local.page').length, 1, '基础卡片一次读取')
    assert.equal(calls.filter(call => call.action === 'catalog.page').length, 0, '纯本地卡片不需要远端归属补充')
    await page.getByRole('button', { name: '编辑' }).click()
    const editor = page.getByRole('dialog')
    assert.equal(await editor.getByLabel('模型 ID', { exact: true }).inputValue(), 'k3')
    assert.equal(await editor.getByLabel('API 密钥', { exact: true }).inputValue(), 'sk-old')
    await editor.getByLabel('模型 ID', { exact: true }).fill('k3-v2')
    await editor.getByRole('button', { name: '保存' }).click()
    await page.getByText('「k3」修改已保存。已应用的 Agent 不会自动更新。').waitFor()
    await page.getByRole('button', { name: '知道了' }).click()
    assert.deepEqual(calls.find(call => call.action === 'local.update-model'), { action: 'local.update-model', localId: localResource.id, expectedResourceRevision: localResource.revision, model: { name: 'k3', provider: 'anthropic', modelId: 'k3-v2', baseUrl: '', apiKey: 'sk-old', description: '旧描述' } })
    await page.getByRole('button', { name: '发布', exact: true }).click()
    const publish = page.getByRole('dialog')
    await publish.getByRole('heading', { name: '发布资源：k3' }).waitFor()
    await publish.press('Escape')
    assert.equal(await publish.count(), 0, 'Escape closes the original publish decision without publishing')
    assert.equal(calls.some(call => call.action === 'version.publish'), false)
    await page.getByRole('button', { name: '发布', exact: true }).click()
    await publish.getByRole('heading', { name: '发布资源：k3' }).waitFor()
    const ownership = publish.getByRole('combobox', { name: '归属' })
    await ownership.waitFor()
    await selectAntdOption(page, ownership, '团队发布：平台团队')
    const sharing = publish.getByRole('combobox', { name: '共享范围' })
    await selectAntdOption(page, sharing, '团队共享（平台团队）')
    assert.equal(await publish.getByLabel('版本号').inputValue(), '1.0.0')
    await publish.getByRole('button', { name: '下一步', exact: true }).click()
    const reviewDialog = page.getByRole('dialog')
    await assertLocatorText(reviewDialog.locator('pre'), /model_id: k3-v2\napi_key: /)
    await reviewDialog.getByRole('button', { name: '发布', exact: true }).click()
    await page.getByText('「k3」v1.0.0 已发布。', { exact: true }).waitFor()
    assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0, '发布成功提示使用非阻塞浮条')
    await page.getByRole('button', { name: '知道了' }).click()
    const target = calls.find(call => call.action === 'version.publish')?.target as { owner: unknown; visibility: unknown }
    assert.deepEqual(target.owner, { kind: 'group', groupId })
    assert.deepEqual(target.visibility, { kind: 'group', groupId })
    assert.equal(calls.find(call => call.action === 'version.publish')?.version, '1.0.0')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('published page shows no status badge on zero-version drafts and exposes retry', { category: 'unit', reason: 'Isolated browser rendering fixture validates publication status rendering: zero-version drafts (first-publish residue) carry no status badge — neither 已发布 nor 发布失败 — and offer 重试发布; published and withdrawn cards keep their badges and action sets.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: new URLSearchParams(location.search).get('page'), signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString()
  const items = [
    { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, name: 'failed-skill', category: 'skill', toolType: null, status: 'draft', versions: [], createdAt: at(1) },
    { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, name: 'ok-skill', category: 'skill', toolType: null, status: 'published', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: at(2) }], createdAt: at(2) },
    { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' }, name: 'gone-skill', category: 'skill', toolType: null, status: 'withdrawn', versions: [{ version: '2.0.0', sha256: 'a'.repeat(64), bytes: 1, credentialRefs: [], createdAt: at(3) }], createdAt: at(3) },
  ]
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } }
        : ['publication.page', 'publication.detail'].includes(String(command.action)) ? items
        : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [], applications: [], revision: null }, acquired: [], derived: [] }
        : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? []
        : []
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=agent-resource-published`)
    await page.getByRole('heading', { name: 'failed-skill' }).waitFor()
    assert.equal(await page.getByText('发布失败', { exact: true }).count(), 0)
    const cardOf = (name: string) => page.locator('article', { has: page.getByRole('heading', { name }) })
    assert.equal(await cardOf('failed-skill').getByText('已发布', { exact: true }).count(), 0)
    assert.equal(await cardOf('failed-skill').getByText('已下架', { exact: true }).count(), 0)
    const okMeta = await cardOf('ok-skill').locator('p').textContent() ?? ''
    assert.doesNotMatch(okMeta, /1\.0\.0/, '版本号不在卡片 Meta 展示（版本历史承担）')
    assert.equal(await page.getByText('草稿', { exact: true }).count(), 0)
    assert.equal(await cardOf('failed-skill').getByRole('button', { name: '重试发布' }).count(), 1)
    assert.equal(await cardOf('failed-skill').getByRole('button', { name: '发布新版' }).count(), 0)
    assert.equal(await cardOf('failed-skill').getByRole('button', { name: '归属与共享范围' }).count(), 0)
    assert.equal(await cardOf('failed-skill').getByRole('button', { name: '下架' }).count(), 0)
    for (const action of ['版本历史', '归属与共享范围', '下架']) assert.equal(await cardOf('ok-skill').getByRole('button', { name: action }).count(), 1)
    await assertLocatorText(cardOf('ok-skill').locator('.resource-badge-ok'), '已发布')
    await assertLocatorText(cardOf('gone-skill').locator('.resource-badge-danger'), '已下架')
    assert.match(await cardOf('ok-skill').getByRole('button', { name: '下架' }).getAttribute('class') ?? '', /\bui-button-danger\b/)
    assert.equal(await cardOf('ok-skill').getByRole('button', { name: '发布新版' }).count(), 0)
    assert.deepEqual(await cardOf('ok-skill').getByRole('button').allInnerTexts(), ['版本历史', '归属与共享范围', '下架'])
    assert.equal(await cardOf('gone-skill').getByRole('button', { name: '重新上架' }).count(), 1)
    assert.equal(await cardOf('gone-skill').getByRole('button', { name: '下架' }).count(), 0)
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('owner labels name the directory failure instead of hiding it behind a bare id', { category: 'unit', reason: 'Publisher names come from the account directory; when that lookup fails the card must still render and show the id together with the failure reason, so an unresolved name is never mistaken for a resource without an owner.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: 'agent-resource-market', signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const unreachable = '5611f0cc-d016-472c-8cb4-eb3ff596e731'
  const resources = [
    { id: 'resource-long-owner', owner: { kind: 'personal', subject: unreachable }, visibility: { kind: 'public' }, name: 'long-owner-skill', category: 'skill', toolType: null, status: 'published', versions: [{ version: '1.0.0', credentialRefs: [], createdAt: '2026-10-01T00:00:00Z' }] },
    { id: 'resource-short-owner', owner: { kind: 'personal', subject: 'user-b' }, visibility: { kind: 'public' }, name: 'short-owner-mcp', category: 'mcp', toolType: null, status: 'published', versions: [{ version: '1.0.0', credentialRefs: [], createdAt: '2026-10-02T00:00:00Z' }] },
  ]
  const calls: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
      if (command.action === 'directory.lookup') { response.writeHead(503, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'business request failed (503): 账号目录服务不可用' })); return }
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } } : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? resources : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [], applications: [], revision: null }, acquired: [], derived: [] } : []
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=agent-resource-market`)
    const cardOf = (name: string) => page.locator('.resource-card').filter({ has: page.getByRole('heading', { name, exact: true }) })
    await cardOf('long-owner-skill').waitFor()
    await assertLocatorText(cardOf('long-owner-skill').locator('.resource-owner'), '发布者 ID：5611f0cc…e731（名称解析失败：账号目录服务不可用）')
    await assertLocatorText(cardOf('short-owner-mcp').locator('.resource-owner'), '发布者 ID：user-b（名称解析失败：账号目录服务不可用）')
    const directory = calls.filter(call => call.action === 'directory.lookup')
    assert.equal(directory.length, 1)
    assert.deepEqual([...(directory[0]!.userIds as string[])].sort(), [unreachable, 'user-b'].sort())
    assert.equal(await page.locator('.resource-card').count(), 2, 'the list still renders when names cannot be resolved')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('resource cards prioritize long names and summaries while keeping full identities and controls reachable', { category: 'unit', reason: 'Populated audit regression uses the actual shared UI styles at desktop and narrow widths, verifies two-line names and three-line summaries, and opens read-only details without acquiring or inventing publisher identity.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} window.setResourceIdentity({revision:2,status:'ready',value:{identity:{contractVersion:1,subject:'owner-a',serviceBindingId:'sha256:'+'a'.repeat(64)},identityRevision:'owner-a'}}); mount(document.querySelector('main'), { state:resourceState, contributionId: 'agent-resource-market', signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const longName = 'mission-plan-comparison-and-multi-stage-release-review-skill-long-name'
  const description = '比较多个阶段的协作计划、责任分工、验收要求与版本发布约束，保留完整上下文，帮助区分资源用途。'.repeat(4)
  const unknownPublisher = '5611f0cc-d016-472c-8cb4-eb3ff596e731'
  const resources = [
    { id: 'resource-readable-own', owner: { kind: 'personal', subject: 'owner-a' }, visibility: { kind: 'private' }, name: longName, description, category: 'skill', toolType: null, status: 'published', versions: [{ version: '1.0.0', credentialRefs: [], createdAt: '2026-10-01T00:00:00Z' }] },
    { id: 'resource-readable-other', owner: { kind: 'personal', subject: unknownPublisher }, visibility: { kind: 'public' }, name: 'other-resource-with-a-long-name-and-unknown-publisher', description, category: 'mcp', toolType: null, status: 'published', versions: [{ version: '2.0.0', credentialRefs: ['API_TOKEN'], createdAt: '2026-09-01T00:00:00Z' }] },
  ]
  const calls: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
      const result = command.action === 'identity' ? { account: { userId: 'owner-a', username: '可核验用户名' }, roster: { groups: [] } } : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? resources : command.action === 'resource.detail' ? resources.find(item => item.id === command.id) : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [], applications: [], revision: null }, acquired: [], derived: [] } : []
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end(`<style>${uiCss}\n#resource-fixture{width:calc(100vw - 298px);margin-left:274px;min-width:0}@media(max-width:700px){#resource-fixture{width:calc(100vw - 32px);margin-left:16px}}</style><div id="resource-fixture"><main></main></div><script type="module" src="/app.js"></script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1196, height: 852 } })
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    const own = page.locator('.resource-card').filter({ has: page.getByRole('heading', { name: longName, exact: true }) })
    const other = page.locator('.resource-card').filter({ has: page.getByRole('heading', { name: resources[1].name, exact: true }) })
    await own.waitFor()
    for (const width of [1196, 768, 390]) {
      await page.setViewportSize({ width, height: 852 })
      const geometry = await own.evaluate(card => {
        const name = card.querySelector('h3')!, summary = card.querySelector('.resource-description')!
        return {
          pageClient: document.documentElement.clientWidth, pageScroll: document.documentElement.scrollWidth,
          cardClient: card.clientWidth, cardScroll: card.scrollWidth,
          nameHeight: name.getBoundingClientRect().height, nameLine: Number.parseFloat(getComputedStyle(name).lineHeight),
          summaryHeight: summary.getBoundingClientRect().height, summaryLine: Number.parseFloat(getComputedStyle(summary).lineHeight),
        }
      })
      assert.ok(geometry.pageScroll <= geometry.pageClient + 1, `页面不因资源或工具栏横滚：${JSON.stringify(geometry)}`)
      assert.ok(geometry.cardScroll <= geometry.cardClient + 1, `资源文本留在卡片内：${JSON.stringify(geometry)}`)
      assert.ok(Math.abs(geometry.nameHeight - geometry.nameLine * 2) <= 1, `名称保留两行：${JSON.stringify(geometry)}`)
      assert.ok(Math.abs(geometry.summaryHeight - geometry.summaryLine * 3) <= 1, `用途摘要保留三行：${JSON.stringify(geometry)}`)
      for (const label of ['搜索资源', '工具筛选', '群组筛选', '排序方式']) assert.equal(await page.getByLabel(label, { exact: true }).isVisible(), true)
      assert.equal(await own.getByRole('button', { name: '获取', exact: true }).isVisible(), true)
      assert.equal(await own.getByRole('button', { name: '查看详情', exact: true }).isVisible(), true)
    }
    await assertLocatorText(own.locator('.resource-owner'), '可核验用户名')
    await assertLocatorText(other.locator('.resource-owner'), '发布者 ID：5611f0cc…e731')
    const details = other.getByRole('button', { name: '查看详情', exact: true })
    await details.focus(); await details.press('Enter')
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await details.evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click() })
    assert.equal(await page.getByRole('dialog').count(), 1, '重复点击不叠加详情弹窗')
    assert.equal(await details.isDisabled(), true)
    await page.keyboard.press('Tab')
    assert.equal(await dialog.evaluate(node => node.contains(document.activeElement)), true, 'Tab 焦点留在弹窗内')
    await page.keyboard.press('Shift+Tab')
    assert.equal(await dialog.evaluate(node => node.contains(document.activeElement)), true, 'Shift+Tab 焦点不能落到背景操作')
    await assertLocatorText(dialog.getByRole('heading'), resources[1].name)
    await assertLocatorText(dialog, /发布者 ID：5611f0cc…e731/, '目录解析不到的发布者按短码显示')
    await assertLocatorTextContains(dialog, description, '完整说明不可只靠悬停读取')
    await assertLocatorText(dialog, /API_TOKEN/, '凭据明细（具体占位符名）')
    assert.equal(await dialog.evaluate(node => { const panel = node.querySelector('section')!; return panel.scrollWidth <= panel.clientWidth + 1 }), true)
    await dialog.press('Escape')
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal(await details.evaluate(button => button === document.activeElement), true, '关闭后焦点回到详情入口')
    await details.click()
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
    assert.equal(await page.getByRole('dialog').count(), 0)
    assert.equal(await details.evaluate(button => button === document.activeElement), true)
    assert.deepEqual(calls.map(call => call.action), ['catalog.page', 'identity', 'directory.lookup', 'resource.detail', 'resource.inspect', 'resource.detail', 'resource.inspect'], '每次详情仅查询所选资源及依赖，复用已有发布者名称，不重读全目录、获取、订阅或执行资源')
    await page.getByRole('button', { name: '列表视图' }).click()
    assert.equal(await page.locator('.resource-row').count(), 2)
    assert.equal(await page.locator('.resource-row').getByRole('button', { name: '查看详情', exact: true }).count(), 2)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1), true)
    await page.getByLabel('搜索资源', { exact: true }).fill('no-matching-resource')
    await page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
    assert.equal(await page.locator('[data-results] [data-resource-empty]').count(),0)
    assert.equal(await page.getByRole('button', { name: '＋ 发布资源' }).count(), 0, '创建模型入口已迁至我的资源页')
    assert.equal(await page.getByLabel('搜索资源', { exact: true }).isVisible(), true)
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('market segment adapts the page size to the rendered grid and maps login failures to guidance', { category: 'unit', reason: 'Browser fixture verifies the enterprise-market segment: page size follows the measured grid columns (full rows at any width, debounced reload on resize with the page preserved) and a rejected login surfaces the mapped guidance with the entered account kept for retry.' }, async () => {
  const bundle = await build({ stdin: { contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: 'agent-resource-market', signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const entries = Array.from({ length: 20 }, (_, index) => ({ id: `entry-${index}`, publisherId: 'p1', name: `市场条目 ${String(index + 1).padStart(2, '0')}`, version: '1.0.0', publisher: '平台', updatedAt: '2026-10-01' }))
  let loginAttempts = 0
  const calls: Array<Record<string, unknown>> = []
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>; calls.push(command)
      if (command.action === 'market.login') {
        loginAttempts += 1
        if (loginAttempts === 1) { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'business request failed (500): 账号或密码错误，请重新输入' })); return }
        response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: { status: 'authenticated' } })); return
      }
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } }
        : ['catalog.page', 'catalog.owners'].includes(String(command.action)) ? []
          : ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? { catalog: { resources: [], applications: [], revision: null }, acquired: [], subscriptions: [] }
            : command.action === 'market.list' ? (() => {
              if (loginAttempts === 0) return { state: 'unauthenticated', message: '访问企业市场需要部门账号登录' }
              const page = command.page as number, pageSize = command.pageSize as number
              return { state: 'ok', items: entries.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize), page, pageSize, total: entries.length }
            })()
              : []
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: ['local.page', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action)) ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, publicationUiReadFixture(command, result, { subject: 'user-a', groups: [] }), {catalog:{resources:[],applications:[],revision:'fixture'},acquired:[],published:[],derived:[],subscriptions:[]}) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end(`<style>${uiCss}\n#resource-fixture{width:calc(100vw - 298px);margin-left:274px;min-width:0}</style><div id="resource-fixture"><main></main></div><script type="module" src="/app.js"></script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } })
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?page=agent-resource-market`)
    await page.getByText('可见资源 0', { exact: true }).waitFor()
    const columnsOf = () => page.evaluate(() => {
      const results = document.querySelector('[data-results]')!
      const grid = results.classList.contains('resource-grid') ? results as HTMLElement : results.querySelector<HTMLElement>('.resource-grid')!
      return getComputedStyle(grid).gridTemplateColumns.split(' ').filter(track => Number.parseFloat(track) > 0).length
    })
    const capacityOf = (columns: number) => columns * Math.ceil(12 / columns)
    const marketPageSizes = () => calls.filter(call => call.action === 'market.list').map(call => call.pageSize as number)
    const lastMarketPageSize = () => marketPageSizes().at(-1)
    await page.locator('[data-scopes]').getByRole('button', { name: '企业市场', exact: true }).click()
    await page.getByText('访问企业市场需要部门账号认证').waitFor()
    await page.getByRole('button', { name: '使用部门账号登录' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor()
    await dialog.getByLabel('账号').fill('dept-1')
    await dialog.getByLabel('密码').fill('wrong-password')
    await dialog.getByRole('button', { name: '登录' }).click()
    await dialog.getByText('账号或密码错误，请重新输入').waitFor()
    assert.equal(await dialog.getByLabel('账号').inputValue(), 'dept-1', '凭据被拒后保留输入便于重试')
    await dialog.getByRole('button', { name: '登录' }).click()
    await page.locator('.resource-card').first().waitFor()
    assert.equal(await dialog.count(), 0, '登录成功后弹窗关闭')
    const wideColumns = await columnsOf()
    assert.equal(wideColumns, 5, `宽视口应为 5 列（实测 ${wideColumns}）`)
    await page.locator('.resource-card').nth(capacityOf(wideColumns) - 1).waitFor()
    assert.equal(await lastMarketPageSize(), capacityOf(wideColumns), '每页条数按实测列数补整')
    assert.equal(await page.locator('.resource-card').count(), capacityOf(wideColumns), '首页渲染条数与每页条数一致')
    assert.equal(await page.locator('.resource-card').count() % wideColumns, 0, '宽视口最后一行必须填满')
    await page.locator('.market-kind-toggle').getByRole('button', { name: 'Skill', exact: true }).click()
    await page.getByText('企业市场 · Skill · 共 20 条', { exact: true }).waitFor()
    assert.equal(loginAttempts, 2, '切换到 Skill 复用已成功的登录，不再提交凭据')
    assert.equal(await page.getByRole('button', { name: '使用部门账号登录' }).count(), 0)
    assert.equal(calls.filter(call => call.action === 'market.list').at(-1)?.kind, 'skill')
    await page.locator('.market-kind-toggle').getByRole('button', { name: 'MCP', exact: true }).click()
    await page.getByText('企业市场 · MCP · 共 20 条', { exact: true }).waitFor()
    await page.getByRole('button', { name: '2', exact: true }).click()
    await page.getByText(`市场 ${capacityOf(wideColumns) + 1}–20，共 20 条`).waitFor()
    await page.setViewportSize({ width: 1520, height: 900 })
    await page.getByText('市场 13–20，共 20 条').waitFor()
    const narrowColumns = await columnsOf()
    assert.equal(narrowColumns, 4, `窄视口应为 4 列（实测 ${narrowColumns}）`)
    assert.equal(await lastMarketPageSize(), capacityOf(narrowColumns), '缩放后按新列数重拉当前页')
    assert.equal(await page.locator('.resource-card').count(), entries.length - capacityOf(narrowColumns))
    assert.equal(await page.locator('.resource-card').count() % narrowColumns, 0, '窄视口最后一行必须填满')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})


caseTest('market selection ignores an older MCP search after Skill has returned', {category:'unit',reason:'Controlled promises return the old MCP query after the new Skill query through the production mount; only current parameters may commit items, failure or loading state.'},async()=>{
  const bundle=await build({stdin:{contents:`
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${resourceUiStateFixture}
window.calls=[];window.hold=false;
const local={catalog:{resources:[],applications:[],revision:null},acquired:[],published:[],derived:[],subscriptions:[],missing:[],applied:[],applicationView:{resources:{},applications:{}},cards:{}};
const handle=async body=>{
 if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
 if(body.action==='catalog.page')return [];
 if(body.action==='local.list')return local;
 if(body.action==='market.list'){
   if(body.kind==='mcp'&&window.hold)return new Promise(resolve=>{window.releaseOld=()=>resolve({state:'ok',items:[{id:'old-mcp',name:'Stale MCP',version:'1'}],total:1,page:1,pageSize:12})});
   return {state:'ok',items:[{id:body.kind,name:body.kind==='skill'?'Current Skill':'Initial MCP',version:'1',skillId:'s',publisherId:'p'}],total:1,page:1,pageSize:12};
 }
 throw new Error('unexpected '+body.action);
};
const observation={tracedJson:async(_name,url,init)=>{const body=JSON.parse(init.body);window.calls.push(body);const result=await window.__resourceApplicationFixture(body,await handle(body),local);if(result.items?.[0]?.id==="old-mcp")window.oldMcpRead=true;return {response:{ok:true,status:200},value:{result}}}};
mount(document.querySelector('main'),{contributionId:'agent-resource-market',signal:new AbortController().signal,state:resourceState,observation});
`,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser',define:{BUNDLE_VERSION:'"test"'}})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main></main>');await page.addScriptTag({content:bundle.outputFiles[0].text})
    await page.getByRole('button',{name:'企业市场',exact:true}).click();await page.getByRole('heading',{name:'Initial MCP'}).waitFor()
    await page.evaluate(()=>{(window as any).hold=true})
    await page.getByRole('searchbox').fill('old');await page.getByRole('searchbox').press('Enter')
    await page.waitForFunction(()=>typeof (window as any).releaseOld==='function')
    await page.locator('.market-kind-toggle').getByRole('button',{name:'Skill',exact:true}).click();await page.getByRole('heading',{name:'Current Skill'}).waitFor()
    await page.evaluate(() => (window as any).releaseOld())
    await page.waitForFunction(() => (window as any).oldMcpRead)
    assert.equal(await page.getByRole('heading',{name:'Stale MCP'}).count(),0)
    assert.equal(await page.getByRole('heading',{name:'Current Skill'}).count(),1)
    assert.equal(await page.locator('.market-kind-toggle').getByRole('button',{name:'Skill',exact:true}).getAttribute('aria-pressed'),'true')
  }finally{await browser.close()}
})

caseTest('obtain toast navigates to My Resources without blocking and check-update refreshes card before toast', {
  category: 'unit',
  reason: 'Verifies non-blocking success toast navigation shortcut in market view and local card refresh ordering + action button hierarchy after checking updates.',
}, async () => {
  const pubId = '11111111-1111-4111-8111-111111111111'
  const localId = '22222222-2222-4222-8222-222222222222'
  const bundle = await build({
    stdin: {
      contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${resourceUiStateFixture}
window.navigated=[];
const navigation={async go(hash){window.navigated.push(hash);return true;},current(){return undefined;},subscribe(){return ()=>{};}};
const pageId=new URLSearchParams(location.search).get('page')||'agent-resource-market';
mount(document.querySelector('main'),{contributionId:pageId,signal:new AbortController().signal,state:resourceState,navigation,reportError(err){throw err;},observation:{tracedJson:async(_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()};}}});
`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' },
  })
  const owner = { adapterId: 'chrys', instanceId: 'iCode-1', environment: 'local' }
  const target = 'chrys:iCode-1'
  let version = '1.0.0'
  let revision = 'a'.repeat(64)
  const makeLocal = () => ({
    catalog: {
      resources: [{ id: localId, revision, category: 'mcp', name: 'demo-mcp', toolType: 'icode', payload: { kind: 'native', format: 'json', content: '{}' } }],
      applications: [{ resourceId: localId, target, nativeId: 'Code/mcp/demo-mcp', revision: 'a'.repeat(64), appliedAt: '2026-01-01T00:00:00Z' }],
      revision,
    },
    acquired: [{ localId, publicationId: pubId, version }],
    published: [], derived: [], subscriptions: [],
    applied: [{ localId, target, nativeId: 'Code/mcp/demo-mcp', version: '1.0.0' }],
  })
  const pub = {
    id: pubId, owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' },
    name: 'demo-mcp', category: 'mcp', toolType: 'icode', status: 'published', createdAt: '2026-01-01T00:00:00Z',
    versions: [
      { version: '1.0.0', sha256: 'a'.repeat(64), bytes: 10, credentialRefs: [], createdAt: '2026-01-01T00:00:00Z' },
      { version: '1.1.0', sha256: 'b'.repeat(64), bytes: 12, credentialRefs: [], createdAt: '2026-01-02T00:00:00Z' },
    ],
  }
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return }
    if (req.method === 'POST') {
      let raw = ''; for await (const chunk of req) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>
      const local = makeLocal()
      let reply: unknown
      if (command.action === 'identity') reply = { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } }
      else if (command.action === 'catalog.page' || command.action === 'catalog.list') reply = [pub]
      else if (command.action === 'local.page' || command.action === 'local.list') reply = local
      else if (command.action === 'local.apply-targets') {
        const outdated = revision !== 'a'.repeat(64)
        reply = { contractVersion: 2, targets: [{ owner, target, name: 'iCode', rows: [{ rowId: 'r1', label: 'Code', action: outdated ? 'sync' : 'none', relationState: outdated ? 'outdated' : 'current', requiresCredentials: [], requiresParameters: [], applicationTarget: 'Code', expectedNativeId: 'Code/mcp/demo-mcp' }] }], relations: [{ key: `${target}::Code/mcp/demo-mcp`, target, nativeId: 'Code/mcp/demo-mcp', category: 'mcp', label: 'Code', rowId: 'r1' }], catalogRevision: revision, resourceRevision: revision, eligibility: { allowed: true } }
      }
      else if (command.action === 'resource.inspect') reply = [{ resource: pub, version: command.version, files: ['mcp.json'] }]
      else if (command.action === 'resource.check-update') reply = { state: 'available', recordedVersion: '1.0.0', targetVersion: '1.1.0', recordedVersionVisible: true, next: { action: 'resource.obtain', id: pubId, version: '1.1.0', updateBasis: { localId, sourceKey: JSON.stringify(['publication', pubId]), recordedVersion: '1.0.0', targetVersion: '1.1.0' } } }
      else if (command.action === 'resource.obtain') {
        version = String(command.version); revision = 'b'.repeat(64)
        reply = { state: 'ok', acquired: [{ id: pubId, version }], warnings: [], pendingSync: { state: 'known', count: 1 } }
      } else if (command.action === 'acquisition.list') reply = []
      else {
        reply = {}
      }
      const localAction = ['local.page', 'local.list', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action))
      const wrapped = localAction ? resourceUiReadFixture(command, reply, reply) : resourceUiReadFixture(command, reply, local)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result: wrapped })); return
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const port = (server.address() as { port: number }).port
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-market`)
    await page.getByRole('button', { name: '获取', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    const marketToast = page.getByRole('status').filter({ hasText: '已获取到我的资源' })
    await marketToast.waitFor()
    assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0)
    await marketToast.getByRole('button', { name: '前往我的资源', exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).navigated), ['#subscriptions?category=mcp&keyword=demo-mcp'])
    assert.equal(await marketToast.count(), 0)

    version = '1.0.0'; revision = 'a'.repeat(64)
    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-local`)
    await page.getByRole('heading', { name: 'demo-mcp' }).waitFor()
    await page.getByRole('button', { name: '检查更新', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
    const updateToast = page.getByRole('status').filter({ hasText: '已获取到我的资源' })
    await updateToast.waitFor()
    const cardText = await page.locator('article').first().innerText()
    assert.match(cardText, /v1\.1\.0/, '成功浮条出现时卡片已同步刷新为新版本')
    assert.match(cardText, /待同步/, '成功浮条出现时状态表已更新为待同步')
    assert.match(await page.getByRole('button', { name: '同步', exact: true }).getAttribute('class') ?? '', /\bui-button-primary\b/)
    assert.match(await page.getByRole('button', { name: '取消应用', exact: true }).getAttribute('class') ?? '', /\bui-button-danger\b/)
    assert.match(await page.getByRole('button', { name: '移除资源', exact: true }).getAttribute('class') ?? '', /\bui-button-danger\b/)
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('obtain card shows immediate loading modal with MCP config copy, publish review stays open while submitting, and upgraded tuple targets render readable names', {
  category: 'unit',
  reason: 'Covers PR #1312 lane B fixes in isolated browser fixtures: immediate obtain confirmation feedback without 0-file wording for MCP, in-flight loading state on publish commit without hiding drafts behind 无凭据要求, and human-readable formatting of serialized v1->v2 target tuples.',
}, async () => {
  const bundle = await build({
    stdin: {
      contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture}
window.navigated=[];
mount(document.querySelector('main'), { state:resourceState, contributionId: new URLSearchParams(location.search).get('page'), signal: new AbortController().signal, navigation: { go: async (h) => { window.navigated.push(h) } }, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' },
  })
  const pubId = 'cccccccc-cccc-cccc-cccc-cccccccccccc'
  const mcpLocalId = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  const skillLocalId = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee'
  const mcpPub = { id: pubId, owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'public' }, name: 'demo-mcp-cfg', category: 'mcp', toolType: null, status: 'published', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 120, credentialRefs: ['API_KEY'], createdAt: '2026-12-10T10:00:00Z' }], createdAt: '2026-12-10T10:00:00Z' }
  const draftPub = { id: 'ffffffff-ffff-ffff-ffff-ffffffffffff', owner: { kind: 'personal', subject: 'user-a' }, visibility: { kind: 'private' }, name: 'pending-draft-mcp', category: 'mcp', toolType: null, status: 'draft', versions: [], createdAt: '2026-12-10T10:00:00Z' }
  let releaseInspect: (() => void) | undefined
  let releasePublish: (() => void) | undefined
  const inspectStarted = new Promise<void>(resolve => { releaseInspect = resolve })
  let inspectGateResolve: (() => void) | undefined
  const inspectGate = new Promise<void>(resolve => { inspectGateResolve = resolve })
  let publishStartedResolve: (() => void) | undefined
  const publishStarted = new Promise<void>(resolve => { publishStartedResolve = resolve })
  let publishGateResolve: (() => void) | undefined
  const publishGate = new Promise<void>(resolve => { publishGateResolve = resolve })
  const localCatalog = {
    resources: [
      { id: skillLocalId, category: 'skill', name: 'upgraded-skill', toolType: null, revision: 'a'.repeat(64), payload: { kind: 'skill', directory: '/tmp/up-skill', content: '# up' } },
      { id: mcpLocalId, category: 'mcp', name: 'upgraded-mcp', toolType: null, revision: 'b'.repeat(64), payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: {} } },
    ],
    applications: [
      { resourceId: skillLocalId, target: JSON.stringify(['chrys', 'fixture-icode']), category: 'skill', nativeId: 'shared_upgraded-skill', appliedRevision: 'a'.repeat(64) },
      { resourceId: mcpLocalId, target: JSON.stringify(['codex', 'fixture-codex']), category: 'mcp', nativeId: 'old-mcp', appliedRevision: 'c'.repeat(64) },
    ],
    revision: 'rev-1',
  }
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return }
    if (req.method === 'POST') {
      let raw = ''; for await (const chunk of req) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>
      const local = { catalog: localCatalog, acquired: [], derived: [], published: [], subscriptions: [], missing: [], applied: [{ localId: skillLocalId, target: JSON.stringify(['chrys', 'fixture-icode']), nativeId: 'shared_upgraded-skill', version: '1.0.0', appliedRevision: 'rev-1' }] }
      let reply: unknown = {}
      if (command.action === 'identity') reply = { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [] } }
      else if (command.action === 'catalog.page' || command.action === 'catalog.list') reply = [mcpPub]
      else if (command.action === 'catalog.owners') reply = [mcpPub]
      else if (command.action === 'publication.page' || command.action === 'publication.list') reply = [draftPub, mcpPub]
      else if (['local.page', 'local.list', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action))) reply = local
      else if (command.action === 'local.adapters') reply = { adapters: [{ id: 'chrys', name: 'iCode', toolType: 'icode' }, { id: 'codex', name: 'Codex', toolType: 'codex' }] }
      else if (command.action === 'local.apply-targets') reply = { targets: [], relations: [] }
      else if (command.action === 'acquisition.list') reply = []
      else if (command.action === 'resource.inspect') { releaseInspect?.(); await inspectGate; reply = [{ resource: mcpPub, version: '1.0.0', files: [] }] }
      else if (command.action === 'resource.obtain') reply = { state: 'ok', acquired: [{ id: pubId, version: '1.0.0' }], warnings: [], pendingSync: { state: 'known', count: 0 } }
      else if (command.action === 'publish.prepare' && command.stage === 'options') {
        reply = { state: 'options', source: { id: mcpLocalId, name: 'upgraded-mcp', category: 'mcp', toolType: null, revision: 'b'.repeat(64) }, identity: { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, targets: [], owners: [{ owner: { kind: 'personal', subject: 'user-a' }, label: '个人发布', visibilities: [{ kind: 'private' }] }], groups: [], sourceNote: '', newNeedsCopy: false }
      } else if (command.action === 'publish.prepare' && command.stage === 'content') {
        reply = { state: 'content', target: command.target, source: { id: mcpLocalId, name: 'upgraded-mcp', category: 'mcp', toolType: null, revision: 'b'.repeat(64) }, identity: { contractVersion: 1, subject: 'user-a', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, review: { definition: localCatalog.resources[1], files: [], dependencies: [] }, packageSha256: 'e'.repeat(64), sourceFingerprint: 'f'.repeat(64), needsCopy: false, comparison: { state: 'no-version' } }
      } else if (command.action === 'version.publish') {
        publishStartedResolve?.(); await publishGate
        reply = { state: 'published', publication: mcpPub, version: String(command.version), localId: mcpLocalId, localLink: 'recorded', accountHistory: 'recorded', warnings: [] }
      }
      const localAction = ['local.page', 'local.list', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action))
      const wrapped = localAction ? resourceUiReadFixture(command, reply, reply)
        : ['publication.page', 'publication.list'].includes(String(command.action)) ? resourceUiReadFixture(command, publicationUiReadFixture(command, reply as never, { subject: 'user-a', groups: [] }), local)
          : resourceUiReadFixture(command, reply, local)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result: wrapped })); return
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const port = (server.address() as { port: number }).port
    const page = await browser.newPage()

    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-market`)
    await page.getByRole('button', { name: '获取', exact: true }).click()
    await inspectStarted
    const obtainDialog = page.getByRole('dialog', { name: '获取资源' })
    await obtainDialog.getByText('正在获取资源信息…').waitFor()
    assert.equal(await obtainDialog.getByRole('button', { name: '确认', exact: true }).isDisabled(), true)
    inspectGateResolve?.()
    await obtainDialog.getByText('将获取 demo-mcp-cfg@1.0.0（MCP配置）。获取不会执行或应用内容。').waitFor()
    assert.equal(await obtainDialog.getByText(/0 个文件/).count(), 0)
    await obtainDialog.getByRole('button', { name: '确认', exact: true }).click()
    await page.getByRole('status').filter({ hasText: '已获取到我的资源' }).waitFor()

    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-local`)
    await page.getByRole('heading', { name: 'upgraded-skill' }).waitFor()
    const localText = await page.locator('#agent-resource-local').innerText()
    assert.match(localText, /iCode（fixture-icode）/)
    assert.match(localText, /Codex（fixture-codex）/)
    assert.doesNotMatch(localText, /shared_upgraded-skill|old-mcp/)
    assert.doesNotMatch(localText, /\["chrys","fixture-icode"\]/)
    assert.doesNotMatch(localText, /\["codex","fixture-codex"\]/)

    const mcpCard = page.locator('article', { has: page.getByRole('heading', { name: 'upgraded-mcp' }) })
    await mcpCard.getByRole('button', { name: '发布', exact: true }).click()
    const optionsDialog = page.getByRole('dialog')
    await optionsDialog.getByRole('heading', { name: '发布资源：upgraded-mcp' }).waitFor()
    await optionsDialog.getByRole('button', { name: '下一步', exact: true }).click()
    const reviewDialog = page.getByRole('dialog')
    await reviewDialog.getByRole('heading', { name: '核对共享内容与差异' }).waitFor()
    await reviewDialog.getByRole('button', { name: '发布', exact: true }).click()
    await publishStarted
    await page.waitForFunction(() => document.querySelector('[aria-label="发布"]')?.classList.contains('ant-btn-loading'))
    assert.equal(await reviewDialog.getByRole('button', { name: '发布', exact: true }).isDisabled(), true)
    assert.equal(await reviewDialog.getByRole('button', { name: '返回修改', exact: true }).isDisabled(), true)
    publishGateResolve?.()
    const publishToast = page.getByRole('status').filter({ hasText: '「demo-mcp-cfg」v1.0.0 已发布。' })
    await publishToast.waitFor()
    assert.equal(await page.locator('[role="dialog"][aria-modal="true"]').count(), 0)
    await publishToast.getByRole('button', { name: '前往我的发布', exact: true }).click()
    assert.equal((await page.evaluate(() => (window as any).navigated)).at(-1), '#publications')

    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-published`)
    const draftCard = page.locator('article', { has: page.getByRole('heading', { name: 'pending-draft-mcp' }) })
    await draftCard.waitFor()
    assert.doesNotMatch(await draftCard.innerText(), /无凭据要求/)
    const pubCard = page.locator('article', { has: page.getByRole('heading', { name: 'demo-mcp-cfg' }) })
    await pubCard.getByRole('button', { name: '版本历史', exact: true }).click()
    const historyDialog = page.getByRole('dialog')
    await historyDialog.getByRole('heading', { name: '版本历史：demo-mcp-cfg' }).waitFor()
    assert.equal(await historyDialog.locator('.arc-dialog-close').count(), 1)
    assert.equal(await historyDialog.locator('.arc-dialog-footer').count(), 1)
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('resource plaza and My Resources support manual and lifecycle refresh without leaking listeners', {
  category: 'unit',
  reason: 'Real browser mount verifies on-demand refresh buttons, focus/hashchange/same-route navigation refresh, non-reentrant in-flight deduplication, local-modified Skill sync detection and clean listener disposal on unmount.',
}, async () => {
  const bundle = await build({
    stdin: {
      contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture}
const navListeners = new Set();
let navCurrent = { hash: location.hash || '#home', path: (location.hash || '#home').replace(/^#\\/?/, '').split('?')[0], params: {} };
window.__triggerNav = (path) => { navCurrent = { hash: '#' + path, path, params: {} }; for (const fn of navListeners) fn(); };
const controller = new AbortController();
window.__unmount = () => { cleanup?.(); controller.abort(); };
const cleanup = mount(document.querySelector('main'), {
  state: resourceState,
  contributionId: new URLSearchParams(location.search).get('page'),
  signal: controller.signal,
  navigation: {
    go: async (h) => { window.__triggerNav(h.replace(/^#\\/?/, '').split('?')[0]); return true; },
    current: () => navCurrent,
    subscribe: (fn) => { navListeners.add(fn); return () => navListeners.delete(fn); },
  },
  observation: { tracedJson: async (_name, url, init) => { if (controller.signal.aborted) window.__afterUnmount.push(JSON.parse(init.body).action); const response = await fetch(url, init); return { response, value: await response.json() }; } },
});`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' },
  })
  const groupId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const pubId = '11111111-1111-1111-1111-111111111111'
  const skillLocalId = '22222222-2222-2222-2222-222222222222'
  const teamSkillPub = { id: pubId, owner: { kind: 'group', groupId }, visibility: { kind: 'group', groupId }, name: 'team-vis-skill', category: 'skill', toolType: null, status: 'published', versions: [{ version: '1.0.0', sha256: 'a'.repeat(64), bytes: 64, credentialRefs: [], createdAt: '2026-12-10T10:00:00Z' }], createdAt: '2026-12-10T10:00:00Z' }
  const localSkill = { id: skillLocalId, category: 'skill', name: 'local-mod-skill', toolType: null, revision: 'a'.repeat(64), payload: { kind: 'skill', directory: '/tmp/local-mod-skill', content: '# v1' } }
  const calls: Array<Record<string, unknown>> = []
  let visibleInPlaza = true
  let skillSharedState: 'owned' | 'local-modified' = 'owned'
  let pauseCatalog = false
  let releaseCatalog: (() => void) | undefined
  let catalogPausedResolve: (() => void) | undefined
  let catalogPaused = new Promise<void>(resolve => { catalogPausedResolve = resolve })
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(bundle.outputFiles[0].text); return }
    if (req.method === 'POST') {
      let raw = ''; for await (const chunk of req) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>
      calls.push(command)
      const appLink = { resourceId: skillLocalId, target: 'user-shared-skills', category: 'skill', nativeId: 'local-mod-skill', appliedRevision: localSkill.revision }
      const appKey = JSON.stringify([appLink.resourceId, appLink.target, appLink.category, appLink.nativeId])
      const local = {
        catalog: {
          resources: [localSkill],
          applications: [appLink],
          revision: 'rev-1',
        },
        acquired: [{ localId: skillLocalId, publicationId: pubId, version: '1.0.0' }],
        derived: [], published: [], subscriptions: [], missing: [],
        applied: [{ localId: skillLocalId, target: 'user-shared-skills', nativeId: 'local-mod-skill', version: '1.0.0', appliedRevision: 'rev-1' }],
      }
      let reply: unknown = {}
      if (command.action === 'identity') reply = { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [{ id: groupId, name: '协作团队', myRole: 'member' }] } }
      else if (command.action === 'catalog.page' || command.action === 'catalog.list') {
        if (pauseCatalog) {
          catalogPausedResolve?.()
          await new Promise<void>(resolve => { releaseCatalog = resolve })
        }
        reply = visibleInPlaza ? [teamSkillPub] : []
      } else if (command.action === 'catalog.owners') reply = [teamSkillPub]
      else if (command.action === 'local.page' || command.action === 'local.list') reply = local
      else if (command.action === 'local.skill-discovery') reply = { directory: '/tmp/shared-skills', agents: [{ id: 'icode', name: 'iCode' }], failures: [] }
      else if (command.action === 'local.apply-targets') {
        reply = {
          contractVersion: 2,
          catalogRevision: 'rev-1',
          resourceRevision: localSkill.revision,
          eligibility: { allowed: true },
          targets: [{
            target: 'user-shared-skills',
            name: '本机共享 Skill 目录',
            owner: { adapterId: 'user-shared-skills', instanceId: 'user-shared-skills', environment: 'local' },
            applied: true,
            requiresCredentials: [],
            requiresParameters: [],
            sharedInstallation: { state: skillSharedState, directory: '/tmp/shared-skills/local-mod-skill' },
            rows: [{
              rowId: 'row-1',
              label: 'local-mod-skill',
              relationState: 'current',
              action: skillSharedState === 'local-modified' ? 'sync' : 'none',
              expectedNativeId: 'local-mod-skill',
              applicationKeys: [appKey],
              requiresCredentials: [],
              requiresParameters: [],
            }],
          }],
          relations: [{
            ...appLink,
            key: appKey,
            state: 'current',
            label: 'local-mod-skill',
            rowId: 'row-1',
            sharedInstallation: { state: skillSharedState, directory: '/tmp/shared-skills/local-mod-skill' },
          }],
        }
      } else if (command.action === 'acquisition.list') reply = []
      const localAction = ['local.page', 'local.list', 'local.detail', 'local.names', 'local.publication-versions'].includes(String(command.action))
      const wrapped = localAction ? resourceUiReadFixture(command, reply, reply) : resourceUiReadFixture(command, reply, local)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result: wrapped })); return
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const port = (server.address() as { port: number }).port
    const page = await browser.newPage()

    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-market#resources`)
    await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).waitFor()
    const plazaRefresh = page.locator('.page-toolbar').getByRole('button', { name: '刷新', exact: true })
    assert.equal(await plazaRefresh.isVisible(), true)

    visibleInPlaza = false
    await plazaRefresh.click()
    await page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
    assert.equal(await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).count(), 0)

    visibleInPlaza = true
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).waitFor()

    visibleInPlaza = false
    await page.evaluate(() => (window as any).__triggerNav('resources'))
    await page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
    assert.equal(await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).count(), 0)

    visibleInPlaza = true
    await page.evaluate(() => { location.hash = '#resources?reload=1'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).waitFor()

    const beforePaused = calls.filter(c => c.action === 'catalog.page').length
    pauseCatalog = true
    catalogPaused = new Promise<void>(resolve => { catalogPausedResolve = resolve })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await catalogPaused
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); (window as any).__triggerNav('resources') })
    assert.equal(calls.filter(c => c.action === 'catalog.page').length, beforePaused + 1, 'in-flight refresh deduplicates concurrent focus/nav triggers')
    pauseCatalog = false
    releaseCatalog?.()
    await page.getByRole('heading', { name: 'team-vis-skill', exact: true }).waitFor()

    const beforeUnmount = calls.filter(c => c.action === 'catalog.page').length
    await page.evaluate(() => (window as any).__unmount())
    await page.evaluate(() => {
      ;(window as any).__afterUnmount = []
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new HashChangeEvent('hashchange'))
      ;(window as any).__triggerNav('resources')
    })
    assert.deepEqual(await page.evaluate(() => (window as any).__afterUnmount), [])
    assert.equal(calls.filter(c => c.action === 'catalog.page').length, beforeUnmount, 'unmount removes all auto-refresh listeners on #resources')

    await page.goto(`http://127.0.0.1:${port}/?page=agent-resource-local#subscriptions`)
    await page.getByRole('heading', { name: 'local-mod-skill', exact: true }).waitFor()
    await page.locator('.arc-status.ok', { hasText: '最新' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0)
    const localRefresh = page.getByRole('button', { name: '刷新', exact: true })
    assert.equal(await localRefresh.isVisible(), true)

    skillSharedState = 'local-modified'
    await localRefresh.click()
    await page.locator('.arc-status.warn', { hasText: '存在本地修改' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 1)

    skillSharedState = 'owned'
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.locator('.arc-status.ok', { hasText: '最新' }).waitFor()
    assert.equal(await page.getByRole('button', { name: '同步', exact: true }).count(), 0)

    const localBeforeUnmount = calls.filter(c => c.action === 'local.page').length
    await page.evaluate(() => (window as any).__unmount())
    await page.evaluate(() => {
      ;(window as any).__afterUnmount = []
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new HashChangeEvent('hashchange'))
      ;(window as any).__triggerNav('subscriptions')
    })
    assert.deepEqual(await page.evaluate(() => (window as any).__afterUnmount), [])
    assert.equal(calls.filter(c => c.action === 'local.page').length, localBeforeUnmount, 'unmount removes all auto-refresh listeners on #subscriptions')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

caseTest('publishDialog selects team group scope by default when switching owner to a team even if public is listed first', {
  category: 'unit',
  reason: 'Real browser dialog verifies personal owner still defaults initially to private while switching 归属 to a team defaults 共享范围 to that team group scope rather than 公开.',
}, async () => {
  const bundle = await build({
    stdin: {
      contents: `import {mount} from './business/domain/agent-resources/src/client/ui/index.ts'; ${resourceUiStateFixture} mount(document.querySelector('main'), { state:resourceState, contributionId: 'agent-resource-local', signal: new AbortController().signal, observation: {tracedJson: async (_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}} });`,
      resolveDir: process.cwd(),
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' },
  })
  const groupId = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
  const localResource = { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', revision: 'a'.repeat(64), category: 'skill', name: 'team-default-skill', toolType: null, payload: { kind: 'skill', directory: '/tmp/team-default-skill', content: '# demo' } }
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.writeHead(200, { 'content-type': 'text/javascript' }); response.end(bundle.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw) as Record<string, unknown>
      const localResult = command.action === 'local.list' || command.action === 'local.page' ? { catalog: { resources: [localResource], applications: [], revision: 'r'.repeat(64) }, acquired: [], derived: [] } : undefined
      const result = command.action === 'identity' ? { account: { userId: 'user-a', username: 'Alice' }, roster: { groups: [{ id: groupId, name: '平台团队', myRole: 'owner' }] } }
        : localResult ?? (command.action === 'local.apply-targets' ? { contractVersion: 2, targets: [], relations: [], catalogRevision: 'r'.repeat(64), resourceRevision: localResource.revision, eligibility: { allowed: true } }
        : command.action === 'publish.prepare' && command.stage === 'options' ? {
            state: 'options', source: localResource, identity: publishIdentity, targets: [],
            owners: [
              { owner: { kind: 'personal', subject: 'user-a' }, label: '个人发布', visibilities: [{ kind: 'public' }, { kind: 'private' }, { kind: 'group', groupId }] },
              { owner: { kind: 'group', groupId }, label: '团队：平台团队', visibilities: [{ kind: 'public' }, { kind: 'group', groupId }] },
            ],
            groups: [{ id: groupId, name: '平台团队' }], sourceNote: '', newNeedsCopy: false,
          }
        : [])
      const localAction = command.action === 'local.list' || command.action === 'local.page'
      response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ result: localAction ? resourceUiReadFixture(command, result, result) : resourceUiReadFixture(command, result, { catalog: { resources: [], applications: [], revision: 'fixture' }, acquired: [], published: [], derived: [], subscriptions: [] }) })); return
    }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end('<main></main><script type="module" src="/app.js"></script>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`)
    await page.getByRole('heading', { name: 'team-default-skill' }).waitFor()
    await page.getByRole('button', { name: '发布', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const ownerSelect = dialog.getByRole('combobox', { name: '归属' })
    const scopeSelect = dialog.getByRole('combobox', { name: '共享范围' })
    await ownerSelect.waitFor()
    const selectedText = (select: typeof ownerSelect) => select.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " ant-select ")][1]').locator('.ant-select-content').innerText()
    assert.equal(await selectedText(ownerSelect), '个人发布')
    assert.equal(await selectedText(scopeSelect), '仅自己')
    await selectAntdOption(page, ownerSelect, '团队：平台团队')
    assert.equal(await selectedText(scopeSelect), '团队共享（平台团队）')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})

for (const contribution of ['agent-resource-market', 'agent-resource-local', 'agent-resource-published']) caseTest(`ordinary resource pagination: ${contribution}`, {
  category: 'unit', reason: '真实页面驱动默认10条、20/50/100、前后页、输入跳页、跨页搜索/筛选、响应乱序和失败；断言实际请求，不依赖屏幕高度或固定页条。',
}, async () => {
  const { applicationFixtureHandler } = await import('./application-ui-fixtures.js')
  const bundle = await build({ stdin: { contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
window.calls=[];window.failPage=false;window.held=[];window.completed=[];
const resources=Array.from({length:125},(_,i)=>({id:'00000000-0000-0000-0000-'+String(i+1).padStart(12,'0'),name:'资源 '+String(i+1).padStart(3,'0'),description:i===122?'跨页唯一命中':'普通描述',category:i%2?'model':'agent',toolType:'icode',revision:'r'+i,payload:{kind:'native',format:'json',content:'{}'},owner:{kind:'personal',subject:'user-a'},visibility:{kind:'public'},status:'published',createdAt:'2026-01-01T00:00:00.000Z',versions:[{version:'1',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-01T00:00:00.000Z'}]}));
const local={catalog:{resources,applications:[],revision:'fixture'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
const handle=async body=>{
 if(['catalog.list','publication.list','local.list'].includes(body.action)&&body.query?.keyword==='延迟查询')await new Promise(resolve=>window.held.push(resolve));
 if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups:[]}};
 if(body.action==='local.list')return local;
 if(body.action==='catalog.list'||body.action==='publication.list')return resources;
 if(body.action==='local.apply-targets')return {targets:[]};
 if(body.action==='acquisition.list'||body.action==='directory.lookup')return [];
 throw new Error('Unexpected pagination fixture request '+body.action);
};
${applicationFixtureHandler}
const observation={tracedJson:async(_name,_url,init)=>{
 const body=JSON.parse(init.body);window.calls.push(body);
 try{if(window.failPage&&body.action.endsWith('.page'))throw new Error('分页查询失败');
 let result=await fixtureHandle(body);result=await window.__resourcePublicationFixture(body,result,{subject:'user-a',groups:[]});
 window.completed.push(body);
 return {response:{ok:true,status:200},value:{result}}}catch(error){return {response:{ok:false,status:500},value:{error:error.message}}}
}};
mount(document.querySelector('main'),{state:resourceState,contributionId:${JSON.stringify(contribution)},signal:resourceStateLifetime.signal,observation});
`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const browser = await launchTestBrowser(), page = await browser.newPage()
  page.setDefaultTimeout(8000)
  try {
    await page.setViewportSize({ width: 1100, height: 650 })
    await page.clock.install()
    await page.setContent(`<style>${uiCss}</style><main></main>`); await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
    const pager = page.getByRole('navigation', { name: '资源分页' }), cards = page.locator('main article')
    await pager.getByText('共 125 条', { exact: true }).waitFor()
    assert.equal(await cards.count(), 10)
    assert.equal(await pager.evaluate(node => getComputedStyle(node).position), 'static', '分页条自然排版，不固定或粘连')
    await captureResourceUi(page, `${contribution}-pagination-light`)
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await captureResourceUi(page, `${contribution}-pagination-dark`)
    await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
    await pager.locator('[aria-label="下一页"]').click()
    await page.waitForFunction(() => document.querySelector('.ant-pagination-item-active')?.textContent === '2')
    assert.equal(await cards.count(), 10)
    const action = contribution === 'agent-resource-market' ? 'catalog.page' : contribution === 'agent-resource-local' ? 'local.page' : 'publication.page'
    assert.deepEqual(await page.evaluate(action => (window as any).calls.filter((c: any) => c.action === action).at(-1).query, action), { page: 2, pageSize: 10, ...(contribution === 'agent-resource-market' ? { sort: 'recent' } : {}) })
    const jumper = pager.locator('.ant-pagination-options-quick-jumper input')
    await jumper.fill('3'); await jumper.press('Enter')
    await page.waitForFunction(() => document.querySelector('.ant-pagination-item-active')?.textContent === '3')
    await pager.locator('[aria-label="上一页"]').click()
    await page.waitForFunction(() => document.querySelector('.ant-pagination-item-active')?.textContent === '2')
    for (const size of [20, 50, 100, 10]) {
      await selectAntdOption(page, pager.getByRole('combobox'), `${size} 条/页`)
      await page.waitForFunction(({ action, size }) => (window as any).calls.filter((c: any) => c.action === action).at(-1)?.query.pageSize === size, { action, size })
      await page.waitForFunction(size => document.querySelectorAll('main article').length === size
        && document.querySelector('.ant-pagination-item-active')?.textContent === '1', size)
    }
    const search = page.getByRole('searchbox', { name: '搜索资源' })
    const beforeComposition = await page.evaluate(action => (window as any).calls.filter((c: any) => c.action === action).length, action)
    await search.dispatchEvent('compositionstart')
    await search.fill('跨页唯一命中')
    await page.clock.fastForward(350)
    assert.equal(await page.evaluate(action => (window as any).calls.filter((c: any) => c.action === action).length, action), beforeComposition)
    await search.dispatchEvent('compositionend'); await search.press('Enter')
    await page.waitForFunction(() => document.querySelectorAll('main article').length === 1)
    assert.equal(await pager.isVisible(), false)
    assert.equal(await cards.count(), 1); await assertLocatorTextContains(cards.first(), '资源 123')
    await search.fill('没有匹配'); await search.press('Enter')
    await page.waitForFunction(() => document.querySelectorAll('main article').length === 0)
    assert.equal(await pager.isVisible(), false); assert.equal(await cards.count(), 0)
    await search.fill('延迟查询'); await search.press('Enter')
    await page.waitForFunction(() => (window as any).held.length === 1)
    await search.fill('跨页唯一命中'); await search.press('Enter')
    await page.waitForFunction(() => document.querySelectorAll('main article').length === 1)
    assert.equal(await pager.isVisible(), false)
    await page.evaluate(() => (window as any).held.splice(0).forEach((resolve: () => void) => resolve()))
    await page.waitForFunction(() => (window as any).completed.some((c: any) => c.query?.keyword === '延迟查询'))
    await assertLocatorTextContains(cards.first(), '资源 123', '迟到结果不能覆盖最新查询')
    await search.fill(''); await pager.getByText('共 125 条', { exact: true }).waitFor()
    await page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
    await pager.getByText('共 62 条', { exact: true }).waitFor(); assert.equal(await cards.count(), 10)
    await page.evaluate(() => { (window as any).failPage = true; document.documentElement.dataset.theme = 'dark' })
    await pager.locator('[aria-label="下一页"]').click()
    await page.getByText('分页查询失败', { exact: true }).waitFor()
    await assertLocatorText(pager.locator('.ant-pagination-item-active'), '1', '失败保留已提交页码和数据')
    assert.equal(await cards.count(), 10)
    assert.equal(await page.evaluate(() => (window as any).calls.some((c: any) => ['local.list', 'catalog.list', 'publication.list'].includes(c.action))), false, '页面列表不得请求全量清单')
  } finally { await browser.close() }
})

async function deferredResourceUi(contribution: string, holds: string[]) {
  const { applicationFixtureHandler } = await import('./application-ui-fixtures.js')
  const bundle = await build({ stdin: { contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${applicationFixtureHandler}
window.calls=[];window.completed=[];window.held={};window.holds=new Set(${JSON.stringify(holds)});
window.release=(key,error)=>{window.holds.delete(key);for(const settle of window.held[key]||[])settle(error);delete window.held[key]};
const resources=[{id:'00000000-0000-0000-0000-000000000001',name:'慢速 Skill',category:'skill',toolType:null,revision:'r1',payload:{kind:'skill',directory:'C:/fixture/slow',content:'---\\nname: slow\\n---\\n'}},{id:'00000000-0000-0000-0000-000000000002',name:'快速 Model',category:'model',toolType:'icode',revision:'r2',payload:{kind:'native',format:'json',content:'{}'}}];
const links=resources.map(r=>({resourceId:r.id,target:r.category==='skill'?'user-shared-skills':'fast-target',category:r.category,nativeId:r.category==='skill'?JSON.stringify(['shared-skill-v2','c:/users/test/.agents','slow']):'model',appliedRevision:r.revision}));
const local={catalog:{resources,applications:links,revision:'catalog'},acquired:[],published:[],derived:[],subscriptions:[],missing:[],applied:[]};
const publications=resources.map(r=>({...r,owner:${contribution === 'agent-resource-published' ? "{kind:'group',groupId:'group-1'}" : "{kind:'personal',subject:'publisher'}"},visibility:{kind:'public'},status:'published',createdAt:'2026-01-01T00:00:00.000Z',versions:[{version:'1',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-01T00:00:00.000Z'}]}));
const groups=[{id:'group-1',name:'展示团队',myRole:'owner'}];
const handle=body=>{
 if(body.action==='local.list')return local;
 if(body.action==='catalog.list'||body.action==='publication.list')return publications;
 if(body.action==='identity')return {account:{userId:'user-a',username:'Alice'},roster:{groups}};
 if(body.action==='directory.lookup')return [{id:'publisher',username:'已解析发布者'}];
 if(body.action==='local.skill-discovery')return {directory:'C:/users/test/.agents/skills',agents:[{id:'codex',name:'已检测 Agent'}],failures:[]};
 if(body.action==='local.apply-targets'){const r=resources.find(x=>x.id===body.localId),link=links.find(x=>x.resourceId===r.id);return {contractVersion:2,resourceRevision:r.revision,catalogRevision:'catalog',eligibility:{allowed:true},relations:[{...link,key:JSON.stringify([r.id,link.target,link.category,link.nativeId]),state:'current',label:'ready',...(r.category==='skill'?{sharedInstallation:{state:'owned',directory:'C:/users/test/.agents/skills/slow'}}:{})}],targets:r.category==='skill'?[]:[{owner:{adapterId:'chrys',instanceId:'fast',environment:'local'},target:link.target,name:'快速目标',requiresCredentials:[],requiresParameters:[],rows:[]}]};}
 if(body.action==='acquisition.list')return [];
 throw Error('Unexpected deferred fixture '+body.action);
};
const observation={tracedJson:async(_name,_url,init)=>{
 const body=JSON.parse(init.body),key=body.action+(body.localId?':'+body.localId:'');window.calls.push(body);
 try{if(window.holds.has(key)){const error=await new Promise(resolve=>(window.held[key]??=[]).push(resolve));if(error)throw Error(error)}
 const result=await window.__resourcePublicationFixture(body,await fixtureHandle(body),{subject:'user-a',groups});window.completed.push(key);
 return {response:{ok:true,status:200},value:{result}};
 }catch(error){window.completed.push(key);return {response:{ok:false,status:500},value:{error:error.message}}}
}};
window.pageLifetime=new AbortController();
mount(document.querySelector('main'),{state:resourceState,contributionId:${JSON.stringify(contribution)},signal:window.pageLifetime.signal,observation});
`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'iife', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
  const browser = await launchTestBrowser(), page = await browser.newPage()
  page.setDefaultTimeout(5000); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
  await page.setContent(`<style>${uiCss}</style><main></main>`); await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  const held = (key: string) => page.waitForFunction(key => (window as any).held[key]?.length, key)
  const release = (key: string, error?: string) => page.evaluate(({ key, error }) => (window as any).release(key, error), { key, error })
  const settled = (key: string) => page.waitForFunction(key => (window as any).completed.includes(key), key)
  return { page, errors, held, release, settled, async close() { await browser.close() } }
}

for (const contribution of ['agent-resource-local', 'agent-resource-market', 'agent-resource-published']) caseTest(`resource first paint keeps loading and retry explicit: ${contribution}`, {
  category: 'unit', reason: '暂停真实页面的分页读取：首次等待必须有可见反馈，失败可重试；刷新时保留已有卡片，失败不能提交错误页码。',
}, async () => {
  const action = contribution === 'agent-resource-local' ? 'local.page' : contribution === 'agent-resource-market' ? 'catalog.page' : 'publication.page'
  const f = await deferredResourceUi(contribution, [action])
  try {
    await f.held(action)
    await f.page.getByRole('status').getByText('正在读取资源…', { exact: true }).waitFor()
    assert.equal(await f.page.locator('main article').count(), 0)
    await f.release(action, '列表暂不可用')
    await f.page.getByRole('alert').getByText('读取资源失败：列表暂不可用', { exact: true }).waitFor()
    await f.page.getByRole('dialog').getByRole('button', { name: '知道了', exact: true }).click()
    await f.page.getByRole('button', { name: '重试', exact: true }).click()
    await f.page.waitForFunction(count => document.querySelectorAll('[data-resource-results] article').length === count, 2)
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    await f.page.evaluate(action => (window as any).holds.add(action), action)
    await f.page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
    await f.held(action)
    assert.equal(await f.page.locator('main article').count(), 2, '重新查询期间已有卡片仍在')
    await f.release(action, '刷新失败')
    await f.page.getByRole('dialog').getByText('刷新失败', { exact: true }).waitFor()
    assert.equal(await f.page.locator('main article').count(), 2)
    assert.equal(await f.page.locator('[data-resource-results] article').count(), 2)
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const failure of [false, true]) caseTest(`resource first paint does not wait for Skill discovery or a slow target: failure=${failure}`, {
  category: 'unit', reason: '保留 Skill 检测和一个安装核验在途时检查卡片已出现、其他资源状态已更新；释放后分别验证真实成功或明确失败，不能把未核验的 Skill 显示为最新。',
}, async () => {
  const target = 'local.apply-targets:00000000-0000-0000-0000-000000000001'
  const f = await deferredResourceUi('agent-resource-local', ['local.skill-discovery', target])
  try {
    await f.held('local.skill-discovery'); await f.held(target)
    const skill = f.page.locator('main article').filter({ has: f.page.getByRole('heading', { name: '慢速 Skill', exact: true }) })
    const model = f.page.locator('main article').filter({ has: f.page.getByRole('heading', { name: '快速 Model', exact: true }) })
    await skill.waitFor(); await model.getByText(/^快速目标/).waitFor()
    await skill.getByText(/^正在检测本机 Agent/).waitFor()
    assert.equal(await skill.getByText('最新', { exact: true }).count(), 0)
    await f.release('local.skill-discovery', failure ? '检测被拒绝' : undefined)
    await skill.getByText(failure ? /^Agent 检测未完成/ : /^已检测 Agent/).waitFor()
    await f.release(target, failure ? '目标不可达' : undefined)
    if (failure) await skill.getByText(/目标实例解析失败：目标不可达/).waitFor()
    else await skill.getByText('最新', { exact: true }).waitFor()
    await model.getByText('最新', { exact: true }).waitFor()
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const contribution of ['agent-resource-market', 'agent-resource-published']) caseTest(`resource first paint does not wait for display names: ${contribution}`, {
  category: 'unit', reason: '暂停账号群组名称和发布者目录解析，验证已授权列表与分页仍可展示和筛选；迟到的旧页名称查询不能把筛选前卡片画回来，解析失败必须可见。',
}, async () => {
  const f = await deferredResourceUi(contribution, ['identity', 'directory.lookup'])
  try {
    await f.held('identity')
    await f.page.waitForFunction(count => document.querySelectorAll('[data-resource-results] article').length === count, 2)
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    assert.equal(await f.page.locator('main article').count(), 2)
    await f.page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
    await f.page.waitForFunction(count => document.querySelectorAll('[data-resource-results] article').length === count, 1)
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    const focused = await f.page.locator('main article button').first().elementHandle()
    await focused!.focus()
    await f.release('identity')
    if (contribution === 'agent-resource-market') {
      await f.held('directory.lookup'); await f.release('directory.lookup', '目录不可达')
      await f.page.locator('main article').getByText(/名称解析失败：目录不可达/).waitFor()
    } else await f.page.locator('main article').getByText(/归属 展示团队/).waitFor()
    assert.equal(await focused!.evaluate(element => element.isConnected && element === document.activeElement), true, '名称更新不重建卡片或丢失键盘焦点')
    assert.equal(await f.page.locator('main article').count(), 1)
    assert.equal(await f.page.getByRole('heading', { name: '慢速 Skill', exact: true }).count(), 0)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const end of ['filter', 'account', 'unmount']) for (const failed of [false, true]) caseTest(`resource first paint ignores late enrichment after ${end}: failed=${failed}`, {
  category: 'unit', reason: '分别在筛选、账号切换、页面卸载后释放旧 Skill 检测及目标查询，迟到的成功或失败不得污染当前卡片或重新挂载内容。',
}, async () => {
  const target = 'local.apply-targets:00000000-0000-0000-0000-000000000001'
  const f = await deferredResourceUi('agent-resource-local', ['local.skill-discovery', target])
  try {
    await f.held('local.skill-discovery'); await f.held(target)
    if (end === 'account') {
      await f.page.evaluate(() => (window as any).setResourceIdentity({ revision: 2, status: 'ready', value: { identity: null, identityRevision: 'signed-out' } }))
      await f.page.waitForFunction(() => (window as any).held['local.skill-discovery']?.length === 2)
    }
    if (end === 'unmount') await f.page.evaluate(() => { (window as any).pageLifetime.abort(); document.querySelector('main')!.replaceChildren() })
    else {
      await f.page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
      await f.page.waitForFunction(count => document.querySelectorAll('[data-resource-results] article').length === count, 1)
      assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    }
    await f.release('local.skill-discovery', failed ? '旧检测失败' : undefined); await f.release(target, failed ? '旧目标失败' : undefined)
    await Promise.all([f.settled('local.skill-discovery'), f.settled(target)])
    assert.equal(await f.page.getByText(/旧检测失败|旧目标失败/).count(), 0)
    assert.equal(await f.page.locator('main article').count(), end === 'unmount' ? 0 : 1)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})
