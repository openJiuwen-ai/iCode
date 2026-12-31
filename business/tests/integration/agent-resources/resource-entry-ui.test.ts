// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { captureResourceUi, launchResourceUiBrowser, resourceUiReadFixture, resourceUiStateFixture } from './application-ui-fixtures.js'
import { collectionFixture } from './configuration-collection-fixtures.js'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { observeBrowserReads, assertLocatorCount, assertLocatorDisabled, assertLocatorHidden, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'

async function captureSaveFeedback(page: Page, name: string, region: 'full' | 'header' | 'status' = 'header') {
  const directory = process.env.ICODE_SAVE_FEEDBACK_SCREENSHOTS
  if (!directory) return
  await mkdir(directory, { recursive: true })
  const path = join(directory, name + '.png')
  if (region === 'status') await page.screenshot({ path, fullPage: true })
  else await page.screenshot({ path, clip: region === 'header' ? { x: 280, y: 122, width: 920, height: 190 } : { x: 24, y: 24, width: 1152, height: 430 } })
}

let bundles: Promise<{ app: string; adapter: string }> | undefined
function compiled() {
  bundles ??= (async () => {
    const adapter = await build({ stdin: { resolveDir: process.cwd(), contents: `
export const version='test',agentUiApi=1;
export function createAgentUi(context){
 return {dispose(){},mountAdoption(container){container.textContent='接入已有工具';return ()=>{}},
 async loadInstances(){const result=await context.call({action:'fixture.instances'});return result.ids.map(id=>{
 const resource={id:'review',name:'团队审查配置',scope:'当前用户'};
 const port={toolType:'fixture',target:id,categories:['agent','model','skill','mcp'].filter(category=>!result.unsupportedByAgent?.[id]?.includes(category)),
  unavailableReason:category=>result.unsupportedByAgent?.[id]?.includes(category)?'此工具暂不支持该类型':undefined,
  async list(category){await context.call({action:'fixture.list',category,id});return category==='mcp'?[resource,{...resource,id:'QA/mcp/demo',name:'demo'}]:[resource]},
  async read(category,selected){await context.call({action:'fixture.read',category,id,nativeId:selected.id});return {resource:selected,content:'已保存的配置',format:'text',revision:'native-'+id,path:'/fixture/'+id+'/review'}},
  groups(category,document,content){return [{title:'配置内容',fields:[{id:'content',label:'配置内容',value:content}]}]},
  patch(category,document,content,key,value){return value},validate(){},
  async save(){throw Error('入口流程不得保存配置')}};
 return {id,name:'Agent '+id,kind:'fixture',state:'正常',identity:'fixture '+id,path:'/fixture/'+id,
  categories:['agent','model','skill','mcp','hook','plugin'].map(category=>({category,label:category==='mcp'?'MCP':category,description:'已有配置',count:1,...(result.unavailable||category==='hook'||category==='plugin'||result.unsupportedByAgent?.[id]?.includes(category)?{unavailableReason:'此工具暂不支持该类型'}:{})})),
  facts:[],startup:{cwd:'/fixture',terminals:[],launchLabel:'启动',hint:'',async chooseDirectory(){return {cancelled:true}},async selectTerminal(){},async launch(){throw Error('入口流程不得启动 Agent')}},
  configurationPort:port,
  mountConfiguration(){return {activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return id}}},
  mountMaintenance(){return ()=>{}}};
 })}}}
` }, bundle: true, format: 'esm', platform: 'browser', write: false })
    const app = await build({ stdin: { resolveDir: process.cwd(), contents: `
import {mount as mountResources} from './business/domain/agent-resources/src/client/ui/index.ts';
import {mount as mountAgents,uiApi,uiExtensions} from './business/foundation/agent-management/src/client/ui/index.ts';
import manifest from './business/foundation/agent-management/manifest.json';
import {supportsUiState} from './framework/client/ui/src/contracts/ui.ts';
import {validateUiExtensions} from './framework/client/ui/src/contracts/ui-state.ts';
validateUiExtensions(manifest.id,manifest.client.uiApi,manifest.client.uiExtensions);
if(manifest.client.uiApi!==uiApi||JSON.stringify(uiExtensions)!==JSON.stringify(manifest.client.uiExtensions))throw Error('Agent 管理导航契约与清单不匹配');
${resourceUiStateFixture}
window.entryTest={blocked:false,navigations:[],errors:[]};
let lifetime,unmount;
const observation={observeBrowserOperation:async(name,attrs,work)=>work({event(){},result(){}}),
 tracedJson:async(name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}};
const navigation={async go(hash){window.entryTest.navigations.push(hash);if(window.entryTest.blocked)return false;history.pushState({entryFixture:'keep'},'',hash);mountPage();return true},
 current(){return undefined},subscribe(){return ()=>{}}};
function mountPage(){
 if(lifetime)lifetime.abort();if(unmount)unmount();document.querySelector('main').replaceChildren();
 lifetime=new AbortController();
 const page=location.hash.split('?')[0];
 const context={...(page!=='#agent'||supportsUiState(uiApi)?{state:resourceState,navigation}:{}),observation,device:'local',preview:false,signal:lifetime.signal,
  setDirty(value){document.body.dataset.dirty=String(value)},reportError(error){window.entryTest.errors.push(String(error))}};
 if(page==='#agent')unmount=mountAgents(document.querySelector('main'),{...context,contributionId:'agent-management-page'});
 else unmount=mountResources(document.querySelector('main'),{...context,contributionId:page==='#resources'?'agent-resource-market':'agent-resource-local'});
}
window.entryNavigate=hash=>navigation.go(hash);
mountPage();
` }, bundle: true, format: 'esm', platform: 'browser', write: false, define: { BUNDLE_VERSION: '"test"' } })
    return { app: app.outputFiles[0].text, adapter: adapter.outputFiles[0].text }
  })()
  return bundles
}

async function fixture(options: { full?: boolean; agents?: number; unavailable?: boolean; unsupportedByAgent?: Record<string, string[]>; hash?: string; theme?: string; failLocal?: boolean; failDiscovery?: boolean; mcpConfirmError?: string } = {}) {
  const code = await compiled()
  const local = { catalog: { resources: options.full ? [{ id: 'resource-one', name: '已有模型', category: 'model', toolType: 'fixture', revision: 'r1', scope: 'user', payload: { kind: 'native', format: 'text', content: 'saved' } }] : [], applications: [], revision: 'catalog-1' }, acquired: [], published: [], subscriptions: [], derived: [] }
  const calls: Array<Record<string, any>> = []
  const control = { failRead: false, holdDiscovery: false, failDiscovery: options.failDiscovery }
  let releaseDiscovery: (() => void) | undefined
  const server = createServer(async (req, res) => {
    if (req.url === '/app.js' || req.url === '/adapter.js') { res.setHeader('content-type', 'text/javascript'); res.end(req.url === '/app.js' ? code.app : code.adapter); return }
    if (req.url === '/api/bundles/contributions') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ bundles: [{ id: 'fixture-ui', version: 'test', module: '/adapter.js' }] })); return }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<html data-theme="${options.theme ?? 'light'}"><style>${uiCss}body{margin:0;padding:24px}main{height:calc(100vh - 48px);min-width:0}</style><main></main><script type="module" src="/app.js"></script></html>`); return }
    let raw = ''; for await (const part of req) raw += part
    const envelope = JSON.parse(raw), body = envelope.action === 'adapter.call' ? envelope.command : envelope
    calls.push(body)
    try {
      let result: unknown
      if (body.action === 'local.page') { if (options.failLocal) throw Error('资源目录读取失败'); result = resourceUiReadFixture(body, local, local) }
      else if (body.action === 'acquisition.list') result = resourceUiReadFixture(body, [], local)
      else if (body.action === 'local.apply-targets') result = resourceUiReadFixture(body, { targets: [] }, local)
      else if (body.action === 'local.mcp.preview') result = { contractVersion: 1, form: { ...body.form, type: 'http', name: 'stale-http-mcp', url: 'https://example.test/mcp', headers: {} }, definition: { id: '44444444-4444-4444-8444-444444444444', category: 'mcp', name: 'stale-http-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp', headers: {} }, revision: 'b'.repeat(64) }, format: 'HTTP', fileCount: 0, bytes: 0, requirements: '需要接收者可访问 HTTP 服务', reviewedHash: 'a'.repeat(64), catalogRevision: local.catalog.revision }
      else if (body.action === 'local.mcp.confirm') { if (options.mcpConfirmError) throw Error(options.mcpConfirmError); result = { state: 'failed', message: '确认测试未注入失败' } }
      else if (body.action === 'local.mcp.status') result = { state: 'not-started' }
      else if (body.action === 'catalog.page') result = resourceUiReadFixture(body, [], local)
      else if (body.action === 'identity') result = { account: { userId: 'user-a', username: '测试用户' }, roster: { groups: [] } }
      else if (body.action === 'adapter.list' || body.action === 'local.adapters') result = { adapters: [{ id: 'fixture', name: '测试 Agent', uiBundleId: 'fixture-ui' }] }
      else if (body.action === 'working-directory.list') result = { directories: {}, recentDirectories: {} }
      else if (body.action === 'work.default.get') result = { instances: [], effectiveOwner: null }
      else if (body.action === 'fixture.instances') {
        if (control.holdDiscovery) await new Promise<void>(resolve => { releaseDiscovery = resolve })
        if (control.failDiscovery) throw Error('Agent 发现失败')
        result = { ids: Array.from({ length: options.agents ?? 1 }, (_, i) => String(i + 1)), unavailable: options.unavailable ?? false, unsupportedByAgent: options.unsupportedByAgent }
      } else if (body.action === 'fixture.list') result = {}
      else if (body.action === 'fixture.read') { if (control.failRead) throw Error('配置文件读取失败'); result = {} }
      else if (body.action === 'resource.library-status') result = { guard: 'resource-library-status-v1', state: 'ready' }
      else if (body.action === 'resource.collect.plan') result = { catalogRevision: local.catalog.revision, requiresOverwrite: false, resource: local.catalog.resources.find(row => row.id === 'collected') }
      else if (body.action === 'resource.collect') {
        const { definition, target, nativeId } = body
        const resource = { ...definition, id: 'collected', revision: 'r2', provenance: { target, nativeId } }
        local.catalog.resources.push(resource)
        local.catalog.revision = 'catalog-2'
        result = { resource, catalog: local.catalog }
      }
      else if (body.action === 'resource.list') result = { resources: [], applications: [], revision: 'catalog-1' }
      else throw Error('入口测试不允许的请求：' + body.action)
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ result }))
    } catch (error) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: (error as Error).message })) }
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await launchResourceUiBrowser(), page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(7000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
  await page.goto(url + (options.hash ?? '#subscriptions'))
  return { page, calls, control, errors, url, release() { releaseDiscovery?.() }, async close() { releaseDiscovery?.(); await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

const assertReadOnly = (calls: Array<Record<string, any>>) => assert.equal(calls.some(call => call.action!=='resource.collect.plan'&&/save|collect|apply$|create|install|attach|launch/.test(String(call.action))), false, '添加入口只导航、读取，不写入配置或资源')

for (const theme of ['light', 'dark']) caseTest(`empty resource entry offers two direct paths and opens saved Agent configuration: ${theme}`, {
  category: 'unit', reason: '生产资源页、Agent 管理页和配置编辑器串联，验证空态直达、原有保存入口不变、消费路由及无隐式写入。',
}, async () => {
  const f = await fixture({ theme })
  try {
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByText('还没有资源', { exact: true }).waitFor()
    await captureResourceUi(f.page, `entry-01-${theme}-empty`)
    await f.page.getByRole('button', { name: '从 Agent 配置添加', exact: true }).click()
    await f.page.locator('[data-config-dialog][open]').waitFor()
    await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-config-tool-list]').isVisible(), false)
    await captureResourceUi(f.page, `entry-02-${theme}-single-agent`)
    await f.page.locator('[data-editor-heading]').getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-resource-menu]').count(), 0, '资源操作不再通过更多菜单中转')
    await captureResourceUi(f.page, `entry-03-${theme}-collection-visible`)
    assert.equal(new URL(f.page.url()).hash, '#agent')
    assert.deepEqual(await f.page.evaluate(() => history.state), { entryFixture: 'keep' })
    assertReadOnly(f.calls)
    await f.page.reload()
    await f.page.getByText('Agent 1', { exact: true }).first().waitFor()
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0, '刷新不会重复弹出配置')
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('resource addition menu preserves category and separates browsing from creation', {
  category: 'unit', reason: '有资源时仍能发现添加方式；筛选类型通过宿主导航传入配置，创建模型仍复用原表单且不自动创建。',
}, async () => {
  const f = await fixture({ full: true })
  try {
    await f.page.getByRole('heading', { name: '已有模型', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    await f.page.getByRole('menu').waitFor()
    assert.deepEqual(await f.page.getByRole('menuitem').allTextContents(), ['从 Agent 配置添加', '去资源广场获取', '创建模型', '创建 MCP'])
    await captureResourceUi(f.page, 'entry-04-populated-menu')
    await f.page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    await f.page.getByRole('dialog').waitFor()
    await captureResourceUi(f.page, 'entry-05-create-model')
    await f.page.getByRole('button', { name: '取消', exact: true }).click()
    await f.page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    await f.page.getByRole('menuitem', { name: '从 Agent 配置添加', exact: true }).click()
    await f.page.getByRole('dialog').locator('[data-category="model"][aria-pressed="true"]').waitFor()
    await assertLocatorText(f.page.locator('[data-config-tool-title]'), /Agent 1/)
    await captureResourceUi(f.page, 'entry-06-category-model')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('MCP create shows a definite pre-commit failure without entering the unconfirmed state', { category: 'unit', reason: 'A failed confirmation with no operation record proves nothing was written; the production modal must show the real error and keep the preview instead of locking into result verification.' }, async () => {
  const f = await fixture({ full: true, mcpConfirmError: '确认后的内容或资源目录已变化，请重新预览' })
  try {
    await f.page.getByRole('heading', { name: '已有模型', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    await f.page.getByRole('menuitem', { name: '创建 MCP', exact: true }).click()
    const dialog = f.page.getByRole('dialog', { name: '创建 MCP' })
    await dialog.getByLabel('MCP 名称').fill('stale-http-mcp')
    await dialog.getByLabel('连接 JSON').fill('{"url":"https://example.test/mcp"}')
    await dialog.getByRole('button', { name: '识别并预览' }).click()
    await dialog.getByText('需要接收者可访问 HTTP 服务').waitFor()
    await dialog.getByRole('button', { name: '确认添加' }).click()
    await dialog.getByText('确认后的内容或资源目录已变化，请重新预览').waitFor()
    await assertLocatorCount(dialog.getByText(/尚未查到导入记录/), 0)
    await assertLocatorCount(dialog.getByRole('button', { name: '返回修改' }), 1)
    await assertLocatorCount(dialog.getByRole('button', { name: '确认添加' }), 1)
    assert.equal(f.calls.filter(call => call.action === 'local.mcp.confirm').length, 1)
    assert.equal(f.calls.filter(call => call.action === 'local.mcp.status').length, 1)
    await dialog.getByRole('button', { name: '返回修改' }).click()
    await dialog.getByLabel('HTTP 地址').waitFor()
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('model dialog follows theme changes without losing input and Escape cancels without a write', {
  category: 'unit', reason: 'Changing theme must update the live dialog without remounting the form. Keyboard cancellation must preserve the original resource list.',
}, async () => {
  const f = await fixture({ full: true })
  try {
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    await f.page.getByRole('menuitem', { name: '创建模型', exact: true }).click()
    const dialog = f.page.getByRole('dialog', { name: '创建模型' })
    const name = dialog.getByRole('textbox', { name: '名称', exact: true })
    await name.fill('本地示例模型')
    const initial = await name.evaluate(node => getComputedStyle(node).backgroundColor)
    await f.page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    await f.page.waitForFunction(before => {
      const field = document.querySelector('.resource-model-form input[aria-label="名称"]')
      return field && getComputedStyle(field).backgroundColor !== before
    }, initial)
    assert.equal(await name.inputValue(), '本地示例模型')
    const advanced = dialog.locator('.arc-param-toggle')
    await advanced.click()
    await captureResourceUi(f.page, 'model-live-theme-dark')
    await advanced.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    assertReadOnly(f.calls)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('resource empty and menu browsing use host navigation and respect a cancelled transition', {
  category: 'unit', reason: '导航取消时保留来源页，空态与菜单均到资源广场；无绕过宿主守卫的 location 赋值。',
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByText('还没有资源', { exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).entryTest.blocked = true })
    await f.page.getByRole('button', { name: '从 Agent 配置添加', exact: true }).click()
    await f.page.waitForFunction(() => (window as any).entryTest.navigations.length === 1)
    assert.equal(new URL(f.page.url()).hash, '#subscriptions')
    assert.equal(f.calls.some(call => call.action === 'adapter.list'), false)
    await captureResourceUi(f.page, 'entry-07-navigation-cancelled')
    await f.page.evaluate(() => { (window as any).entryTest.blocked = false })
    await f.page.getByRole('button', { name: '浏览资源广场', exact: true }).click()
    await f.page.getByRole('region', { name: '资源工具栏' }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#resources')
    await captureResourceUi(f.page, 'entry-08-resource-square')
    await f.page.evaluate(() => (window as any).entryNavigate('#subscriptions'))
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    await f.page.getByRole('menuitem', { name: '去资源广场获取', exact: true }).click()
    await f.page.getByRole('region', { name: '资源工具栏' }).waitFor()
    assert.equal(new URL(f.page.url()).hash, '#resources')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('filtered resource emptiness clears filters instead of offering first-use guidance', {
  category: 'unit', reason: '搜索为空与真实空库区分；清空会重新查询并恢复原资源，不产生写入。',
}, async () => {
  const f = await fixture({ full: true })
  try {
    await f.page.getByRole('heading', { name: '已有模型', exact: true }).waitFor()
    await f.page.getByRole('searchbox', { name: '搜索资源', exact: true }).fill('不存在的配置')
    await f.page.getByText('没有符合条件的资源。', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '从 Agent 配置添加', exact: true }).count(), 0)
    await captureResourceUi(f.page, 'entry-09-filter-empty')
    await f.page.getByRole('button', { name: '清空筛选', exact: true }).click()
    await f.page.getByRole('heading', { name: '已有模型', exact: true }).waitFor()
    assert.equal(await f.page.getByRole('searchbox', { name: '搜索资源', exact: true }).inputValue(), '')
    await captureResourceUi(f.page, 'entry-10-filter-restored')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

for (const mode of ['exact', 'missing-instance', 'missing-resource']) caseTest('MCP 配置定位 ' + mode, {
  category: 'unit', reason: '直接定位指定实例的非首项，已失效的链接不得读取其他连接。',
}, async () => {
  const query = new URLSearchParams({ configuration: 'open', category: 'mcp', target: JSON.stringify(['fixture', mode === 'missing-instance' ? '3' : '2']), nativeId: mode === 'missing-resource' ? 'missing' : 'QA/mcp/demo' })
  const f = await fixture({ agents: 2, hash: '#agent?' + query })
  try {
    if (mode === 'exact') {
      await f.page.locator('[data-configuration-editor]:visible [data-editor]:visible').waitFor()
      await assertLocatorInnerText(f.page.locator('[data-config-tool-title]'), 'Agent 2 配置')
      await assertLocatorHidden(f.page.locator('[data-config-tool-list]'))
    } else await f.page.getByText(mode === 'missing-instance' ? /目标 Agent 不可用/ : /未找到刚才应用/).waitFor()
    const reads = f.calls.filter(row => row.action === 'fixture.read')
    assert.deepEqual(reads.map(row => [row.id, row.category, row.nativeId]), mode === 'exact' ? [['2', 'mcp', 'QA/mcp/demo']] : [])
    assert.equal(new URL(f.page.url()).hash, '#agent')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('multiple Agents expose the existing selector and retain the requested category after switching', {
  category: 'unit', reason: '配置选择器直接展开，明确显示来源并复用现有切换；一次进入不新增选择弹窗或隐式保存。',
}, async () => {
  const f = await fixture({ agents: 2, hash: '#agent?configuration=open&category=mcp&kept=yes', theme: 'dark' })
  try {
    await f.page.locator('[data-config-tool-list]').waitFor()
    assert.equal(await f.page.getByRole('dialog').count(), 1)
    await captureResourceUi(f.page, 'entry-11-multiple-agents')
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name: 'Agent 2', exact: true }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-config-tool-title]')?.textContent === 'Agent 2 配置')
    assert.equal(await f.page.locator('[data-configuration-editor]:visible [data-category="mcp"][aria-pressed="true"]').count(), 1)
    assert.equal(new URL(f.page.url()).hash, '#agent?kept=yes')
    await captureResourceUi(f.page, 'entry-12-agent-switched')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('resource entry prefers an Agent supporting the requested category and explains unavailable choices', {
  category: 'unit', reason: '首个实例不支持 MCP 时优先进入支持者；下拉中保留不可用实例及原因，不能通过切换悄悄转到 Agent 分类。',
}, async () => {
  const f = await fixture({ agents: 3, unsupportedByAgent: { '1': ['mcp'] }, hash: '#agent?configuration=open&category=mcp', theme: 'dark' })
  try {
    await f.page.waitForFunction(() => document.querySelector('[data-config-tool-title]')?.textContent === 'Agent 2 配置')
    await f.page.locator('[data-config-tool-list]').waitFor()
    const unsupported = f.page.locator('[data-config-tool-list]').getByRole('button', { name: /Agent 1/ })
    assert.equal(await unsupported.isDisabled(), true)
    await assertLocatorText(unsupported, /此工具暂不支持该类型/)
    assert.equal(f.calls.some(call => call.action === 'fixture.read' && call.id === '1'), false)
    await captureResourceUi(f.page, 'entry-22-preferred-supported-agent')
    await unsupported.dispatchEvent('click')
    await assertLocatorText(f.page.locator('[data-config-tool-title]'), 'Agent 2 配置')
    await f.page.locator('[data-config-tool]').click()
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name: 'Agent 3', exact: true }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-config-tool-title]')?.textContent === 'Agent 3 配置')
    assert.equal(await f.page.locator('[data-configuration-editor]:visible [data-category="mcp"][aria-pressed="true"]').count(), 1)
    assert.equal(f.calls.some(call => call.action === 'fixture.read' && call.category !== 'mcp'), false)
    await captureResourceUi(f.page, 'entry-23-supported-agent-switched')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('switching Agents follows an explicitly changed category instead of the original entry category', {
  category:'unit',reason:'从 MCP 进入后用户主动切到 Model，再展开选择器时按当前 Model 判断支持能力，切换后保留 Model。',
},async()=>{
  const f=await fixture({agents:2,unsupportedByAgent:{'1':['mcp']},hash:'#agent?configuration=open&category=mcp'})
  try{
    await f.page.waitForFunction(()=>document.querySelector('[data-config-tool-title]')?.textContent==='Agent 2 配置')
    await f.page.locator('[data-config-tool]').click()
    await f.page.locator('[data-configuration-editor]:visible [data-category="model"]').click()
    await f.page.locator('[data-configuration-editor]:visible [data-category="model"][aria-pressed="true"]').waitFor()
    await f.page.locator('[data-config-tool]').click()
    const first=f.page.locator('[data-config-tool-list]').getByRole('button',{name:'Agent 1',exact:true})
    assert.equal(await first.isEnabled(),true,'该 Agent 虽不支持 MCP，但支持用户当前选择的 Model')
    await first.click()
    await f.page.waitForFunction(()=>document.querySelector('[data-config-tool-title]')?.textContent==='Agent 1 配置')
    assert.equal(await f.page.locator('[data-configuration-editor]:visible [data-category="model"][aria-pressed="true"]').count(),1)
    await captureResourceUi(f.page,'entry-25-explicit-category-change')
    assertReadOnly(f.calls)
  }finally{await f.close()}
})

caseTest('no Agent supports the requested category without silently opening another category', {
  category: 'unit', reason: '所有 Agent 都不支持所选分类时仍说明该分类不可用；不读取其他分类、不隐式安装或保存。',
}, async () => {
  const f = await fixture({ agents: 2, unsupportedByAgent: { '1': ['mcp'], '2': ['mcp'] }, hash: '#agent?configuration=open&category=mcp' })
  try {
    await f.page.getByRole('dialog').getByText('此工具暂不支持该类型', { exact: true }).last().waitFor()
    assert.equal(await f.page.locator('[data-config-tool-list] button:not(:disabled)').count(), 0)
    assert.equal(f.calls.some(call => call.action === 'fixture.read'), false)
    await captureResourceUi(f.page, 'entry-24-category-unavailable-for-all')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

for (const scenario of ['none', 'unavailable', 'discovery-error'] as const) caseTest(`Agent configuration entry offers setup or retry without mounting an empty editor: ${scenario}`, {
  category: 'unit', reason: '零实例、能力不可用与真实发现失败均有承接，保留读取错误、不自动安装或接入。',
}, async () => {
  const f = await fixture({ agents: scenario === 'none' ? 0 : 1, unavailable: scenario === 'unavailable', failDiscovery: scenario === 'discovery-error', hash: '#agent?configuration=open' })
  try {
    const panel = f.page.locator('[data-config-dialog][open] [data-config-entry-state]')
    if (scenario === 'discovery-error') {
      await panel.filter({ hasText: 'Agent 发现失败' }).waitFor()
      await assertLocatorText(f.page.locator('#agent-management > [data-status]'), /Agent 发现失败/)
      await captureResourceUi(f.page, 'entry-13-discovery-error')
      f.control.failDiscovery = false
      await panel.getByRole('button', { name: '重试' }).click()
      await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).waitFor()
      assert.equal(await panel.count(), 0)
    } else {
      await panel.filter({ hasText: '暂无可读取配置的 Agent' }).waitFor()
      assert.equal(await f.page.locator('[data-configuration-editor]').count(), 0)
      await captureResourceUi(f.page, `entry-13-${scenario}`)
      await panel.getByRole('button', { name: '接入已有工具' }).click()
      await f.page.locator('[data-add-panel][open]').waitFor()
      assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    }
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('unsupported requested categories and failed file reads remain explicit', {
  category: 'unit', reason: '不把不支持类型替换成其他类型；文件读取失败保留原因，不显示成功或触发保存。',
}, async () => {
  const f = await fixture({ hash: '#agent?configuration=open&category=plugin' })
  try {
    await f.page.getByRole('dialog').waitFor()
    await f.page.getByRole('dialog').getByText('当前工具不支持此配置类别。', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('dialog').locator('[data-status]').isVisible(), false, '不支持类型不能残留正在读取的提示')
    assert.equal(f.calls.some(call => call.action === 'fixture.read'), false)
    await captureResourceUi(f.page, 'entry-14-unsupported-category')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    f.control.failRead = true
    await f.page.evaluate(() => (window as any).entryNavigate('#agent?configuration=open&category=model'))
    const editor = f.page.locator('[data-configuration-editor]:visible')
    await editor.locator('[data-detail-failure] [role=alert]').filter({ hasText: '配置文件读取失败' }).waitFor()
    await editor.locator('[data-status-message]').filter({ hasText: '团队审查配置 读取失败：配置文件读取失败' }).waitFor()
    assert.equal(await editor.locator('[data-save]').isVisible(), false)
    await captureResourceUi(f.page, 'entry-15-file-read-error')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('resource directory failures never masquerade as an empty resource library', {
  category: 'unit', reason: '失败与空态严格区分，读取失败只展示错误和只读重试。',
}, async () => {
  const f = await fixture({ failLocal: true })
  try {
    await f.page.getByRole('alert').filter({ hasText: '资源目录读取失败' }).waitFor()
    assert.equal(await f.page.getByText('还没有资源', { exact: true }).count(), 0)
    await captureResourceUi(f.page, 'entry-16-resource-read-error')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('unknown configuration categories fail explicitly without reading another category', {
  category: 'unit', reason: '非法展示参数不能悄悄切到其他配置类型，也不能触发配置读取或写入。',
}, async () => {
  const f = await fixture({ hash: '#agent?configuration=open&category=unknown' })
  try {
    await f.page.getByText('配置入口未打开：无法识别要打开的配置类型', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    assert.equal(f.calls.some(call => call.action === 'fixture.read'), false)
    assert.equal(new URL(f.page.url()).hash, '#agent')
    await captureResourceUi(f.page, 'entry-18-invalid-category')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('Agent configuration opens before discovery and closing discards the entry intent', {
  category: 'unit', reason: '延迟实例发现时立即显示可关闭的配置弹窗，关闭后延迟返回不会再打开弹窗或读取配置。',
}, async () => {
  const f = await fixture({ full: true, theme: 'dark' })
  try {
    await f.page.getByRole('button', { name: '添加资源', exact: true }).click()
    f.control.holdDiscovery = true
    const discovering = f.page.waitForRequest(req => req.postData()?.includes('fixture.instances') === true)
    await f.page.getByRole('menuitem', { name: '从 Agent 配置添加' }).click()
    await discovering
    await f.page.locator('[data-config-dialog][open] [data-config-entry-state][aria-busy=true]').waitFor()
    assert.equal(new URL(f.page.url()).hash, '#agent')
    await captureResourceUi(f.page, 'entry-loading-dark')
    await f.page.keyboard.press('Escape')
    await f.page.locator('[data-config-dialog]').waitFor({ state: 'hidden' })
    f.release()
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    assert.equal(f.calls.some(call => call.action === 'fixture.read'), false)
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('opening configuration from resources mounts immediately without activation side effects and unmounts on close', {
  category: 'unit', reason: '左侧实例列表和资源入口切换到实例配置时不触发隐式激活写操作，关闭弹窗后干净卸载编辑器。',
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByRole('button', { name: '从 Agent 配置添加' }).click()
    await f.page.locator('[data-config-dialog][open]').waitFor()
    await f.page.locator('[data-configuration-editor]').waitFor()
    await f.page.getByRole('button', { name: '关闭配置' }).click()
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    assertReadOnly(f.calls)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('resource navigation consumes encoded filters once and keeps unrelated parameters', {
  category: 'unit', reason: '名称中的空格和特殊字符进入分页查询，普通侧栏重进不继承上次筛选。',
}, async () => {
  const keyword = '测试 + MCP & #1?'
  const f = await fixture({ hash: '#subscriptions?keep=1&category=mcp&keyword=' + encodeURIComponent(keyword) })
  try {
    const search = f.page.getByLabel('搜索资源', { exact: true })
    await search.waitFor()
    assert.equal(await search.inputValue(), keyword)
    assert.equal(new URL(f.page.url()).hash, '#subscriptions?keep=1')
    assert.equal(f.calls.find(call => call.action === 'local.page')?.query.keyword, keyword)
    await f.page.evaluate(() => (window as any).entryNavigate('#subscriptions'))
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByText('还没有资源', { exact: true }).waitFor()
    assert.equal(await search.inputValue(), '')
    assert.equal(f.calls.filter(call => call.action === 'local.page').at(-1)?.query.category, undefined)
  } finally { await f.close() }
})

caseTest('Agent collection returns to my resources through the declared host navigation capability', {
  category: 'unit', reason: '按实际插件清单与框架契约注入导航，收录后通过查看我的资源返回，不能误报草稿或二次写入。',
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByRole('button', { name: '从 Agent 配置添加' }).click()
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    const view = f.page.getByRole('button', { name: '查看我的资源', exact: true })
    await view.waitFor()
    await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    await f.page.locator('[data-status][data-collected]').waitFor()
    await captureResourceUi(f.page, 'entry-return-action')
    await view.click()
    await f.page.waitForURL('**/#subscriptions')
    await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('搜索资源', { exact: true }).inputValue(), '团队审查配置')
    const query = f.calls.filter(call => call.action === 'local.page').at(-1)!.query
    assert.equal(query.keyword, '团队审查配置')
    assert.equal(query.category, 'agent')
    assert.equal(query.page, 1)
    await captureResourceUi(f.page, 'entry-return-result')
    assert.equal(f.calls.filter(call => call.action === 'resource.collect').length, 1)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('leaving during Agent discovery cannot open a late configuration dialog', {
  category: 'unit', reason: '受控发现延迟期间离开页面，迟到响应不能在资源页挂载旧弹窗，也不能继续读配置或写入。',
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByText('还没有资源', { exact: true }).waitFor()
    f.control.holdDiscovery = true
    const discoveryRead = await observeBrowserReads(f.page, { action: 'adapter.call', allowAbort: true })
    const discovering = f.page.waitForRequest(req => req.method() === 'POST' && req.postData()?.includes('fixture.instances') === true)
    await f.page.getByRole('button', { name: '从 Agent 配置添加', exact: true }).click()
    await discovering
    await f.page.locator('[data-config-dialog][open] [data-config-entry-state][aria-busy=true]').waitFor()
    await captureResourceUi(f.page, 'entry-loading-light')
    await f.page.evaluate(() => (window as any).entryNavigate('#resources'))
    f.release()
    await f.page.getByRole('region', { name: '资源工具栏' }).waitFor()
    await discoveryRead()
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    assert.equal(f.calls.some(call => call.action === 'fixture.read'), false)
    await captureResourceUi(f.page, 'entry-17-late-discovery')
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

caseTest('resource addition remains reachable at narrow widths and through the keyboard', {
  category: 'unit', reason: '窄窗口中入口、菜单及配置窗口均可见且无页面横滚，键盘可打开菜单并使用原有取消操作。',
}, async () => {
  const f = await fixture({ theme: 'dark' })
  try {
    await f.page.setViewportSize({ width: 390, height: 850 })
    await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
    await f.page.getByRole('tab', { name: '已添加' }).click()
    await f.page.getByText('还没有资源', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await captureResourceUi(f.page, 'entry-19-narrow-empty')
    const add = f.page.getByRole('button', { name: '添加资源', exact: true })
    await add.focus(); await add.press('Enter')
    await f.page.getByRole('menu').waitFor()
    await captureResourceUi(f.page, 'entry-20-keyboard-menu')
    await f.page.getByRole('menuitem', { name: '从 Agent 配置添加', exact: true }).focus()
    await f.page.keyboard.press('Enter')
    await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.deepEqual(f.errors, [])
    await captureResourceUi(f.page, 'entry-21-narrow-agent')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    assert.equal(await f.page.locator('[data-config-dialog][open]').count(), 0)
    assertReadOnly(f.calls)
  } finally { await f.close() }
})

for (const theme of ['light', 'dark']) for (const mode of ['new', 'update', 'readonly', 'source-skill', 'recognized']) caseTest(`configuration collection uses backend decisions and saved content: ${theme}/${mode}`, {
  category: 'unit', reason: '生产编辑器顶部直接提供添加或更新；后端认回但本地未关联时仍显示更新；只读和来源 Skill 可导出，操作不会保存原生草稿或发布资源。',
}, async () => {
  const f = await collectionFixture(mode, theme)
  try {
    const label = ['update', 'source-skill', 'recognized'].includes(mode) ? '更新到我的资源' : '添加到我的资源'
    const action = f.page.locator('[data-editor-heading]').getByRole('button', { name: label, exact: true })
    await action.waitFor()
    assert.equal(await action.isEnabled(), true)
    assert.equal(await f.page.locator('[data-resource-menu]').count(), 0)
    assert.equal(await f.page.locator('aside [data-library]').isVisible(), mode !== 'source-skill')
    assert.doesNotMatch(await f.page.locator('[data-list]').innerText(), /公共资源/)
    const details = await f.page.locator('[data-resource-link]').textContent() ?? ''
    if (mode === 'source-skill') assert.match(details, /来源于当前 Agent 工具目录/)
    assert.doesNotMatch(details, /公共资源|公共定义|尚未加入/, '新增或更新由后台判定，详情不再用本地关联推断未加入')
    if (mode === 'update') assert.match(details, /我的资源 · 团队审查配置/)
    if (mode === 'readonly') assert.equal(await f.page.locator('aside [data-library]').isDisabled(), true)
    if (mode === 'readonly') {
      assert.equal(await f.page.locator('[data-actions]').isVisible(), false)
      assert.equal(await f.page.getByLabel('配置内容', { exact: true }).isDisabled(), false)
      assert.equal(await f.page.getByLabel('配置内容', { exact: true }).getAttribute('readonly'), '')
    }
    await captureResourceUi(f.page, `collect-01-${theme}-${mode}`)
    await action.click()
    await f.page.getByText('「团队审查配置」已保存到我的资源', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    const result = await f.page.evaluate(() => (window as any).collectionTest)
    assert.equal(result.calls.filter((call: any) => call.action === 'collect').length, 1)
    assert.equal(result.calls.some((call: any) => /native-save|catalog-save|publish/.test(call.action)), false)
    assert.equal(result.savedResource.payload.content, '已保存的内容 A')
    assert.equal(result.savedResource.provenance.nativeId, 'one')
    assert.deepEqual(result.navigations, [], '添加成功不自动离开编辑器')
    await captureResourceUi(f.page, `collect-02-${theme}-${mode}-saved`)
    await f.page.evaluate(() => { (window as any).collectionTest.blockNavigation = true })
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).click()
    assert.deepEqual(await f.page.evaluate(() => (window as any).collectionTest.navigations), ['#subscriptions?category=' + (mode === 'source-skill' ? 'skill' : 'model') + '&keyword=' + encodeURIComponent('团队审查配置')])
    assert.equal(await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).isVisible(), true, '宿主取消导航后仍留在当前配置')
    assert.equal(await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).isVisible(), true, '添加成功后顶部动作保持更新状态')
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('configuration editor exposes linked updates inline and keeps resource selection in the sidebar', {
  category: 'unit', reason: '待同步时展示独立载入入口，点击只产生应用草稿；选择已有资源直接展开，不自动保存。',
}, async () => {
  const f = await collectionFixture('pending', 'dark')
  try {
    const load = f.page.getByRole('button', { name: '从我的资源载入' })
    await load.waitFor()
    await f.page.locator('[data-resource-link] [data-pending]').waitFor()
    await captureResourceUi(f.page, 'entry-linked-pending')
    await f.page.locator('aside [data-library]').click()
    await f.page.locator('[data-library-choices] button').waitFor()
    await captureResourceUi(f.page, 'entry-sidebar-choose')
    await f.page.locator('[data-library-cancel]').click()
    await load.click()
    await f.page.getByText(/应用草稿已生成/).waitFor()
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.every((c: any) => c.action === 'plan')), true)
  } finally { await f.close() }
})

caseTest('a navigation error after collection keeps the saved receipt and allows navigation retry', {
  category: 'unit', reason: '已保存后导航异常不能误报草稿或触发再次收录。',
}, async () => {
  const f = await collectionFixture()
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    await f.page.evaluate(() => { (window as any).collectionTest.navigationError = true })
    const view = f.page.getByRole('button', { name: '查看我的资源', exact: true })
    await view.click()
    await f.page.getByText('资源已保存，无法打开「我的资源」：导航服务暂不可用').waitFor()
    assert.doesNotMatch(await f.page.locator('[data-status]').innerText(), /草稿已保留/)
    await captureResourceUi(f.page, 'entry-return-failed')
    await f.page.evaluate(() => { (window as any).collectionTest.navigationError = false })
    await view.click()
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => c.action === 'collect').length), 1)
    const destination = '#subscriptions?category=model&keyword=' + encodeURIComponent('团队审查配置')
    assert.deepEqual(await f.page.evaluate(() => (window as any).collectionTest.navigations), [destination, destination])
  } finally { await f.close() }
})

caseTest('Agent 配置添加 Skill 时单独确认凭据风险，取消不会写卡', {
  category: 'unit', reason: '编辑器明确显示相对路径和风险类别，只有主动继续才回传本次确认。'
}, async () => {
  const f = await collectionFixture('source-skill')
  try {
    const { page } = f
    await page.evaluate(() => { (window as any).collectionTest.confirmSkill = true })
    const action = page.locator('[data-editor-heading]').getByRole('button', { name: '更新到我的资源', exact: true })
    await action.click()
    await page.getByText(/以下文件可能包含凭据.*\.env/).waitFor()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.equal(await page.evaluate(() => (window as any).collectionTest.savedResource), undefined)
    await action.click()
    await page.getByRole('button', { name: '仍然保存' }).click()
    await page.locator('[data-collected]').waitFor()
    const calls = await page.evaluate(() => (window as any).collectionTest.calls.filter((call: any) => call.action === 'collect'))
    assert.deepEqual(calls.map((item: any) => item.confirmationId), [undefined, undefined, 'confirm-skill'])
    assert.equal(calls.some((item: any) => item.confirmedOverwrite), false)
  } finally { await f.close() }
})

caseTest('optional resource update conflicts preserve the successful Agent save', {
  category: 'unit', reason: '资源目录变化不重试、不回滚原生写入，提示区分本机已成功和更新失败。',
}, async () => {
  const f = await collectionFixture('bound')
  try {
    const { page } = f
    await page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    const field = page.getByLabel('配置内容', { exact: true })
    await field.fill('本机已经保存')
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await page.evaluate(() => { (window as any).collectionTest.collectError = true })
    await page.getByRole('button', { name: '同时更新', exact: true }).click()
    await page.getByText('已保存到当前 Agent，更新我的资源失败：资源目录已变化，请重新读取').waitFor()
    assert.equal(await field.inputValue(), '本机已经保存')
    const test = await page.evaluate(() => (window as any).collectionTest)
    assert.equal(test.dirty, false)
    assert.deepEqual(test.calls.filter((call: any) => call.action !== 'plan').map((call: any) => call.action), ['native-save', 'collect'])
    assert.equal(await page.locator('[data-view-resources]').isVisible(), false)
    await captureResourceUi(page, 'collection-update-conflict')
  } finally { await f.close() }
})

for (const mode of ['pending', 'native-pending']) caseTest(`manual resource update cannot bypass the overwrite confirmation: ${mode}`, {
  category: 'unit', reason: '普通和原生配置使用同一提示。跳过或重复点击顶部按钮均不写入，确认后仅提交展示的内容和版本一次。',
}, async () => {
  const f = await collectionFixture(mode)
  try {
    const { page } = f
    const update = page.getByRole('button', { name: '更新到我的资源', exact: true })
    const confirm = page.getByRole('button', { name: '确认覆盖', exact: true })
    const writes = () => page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => c.action !== 'plan'))
    await update.click()
    await confirm.waitFor()
    await assertLocatorInnerText(page.locator('[data-update-offer]'), /团队审查配置.*未同步.*覆盖/)
    await captureResourceUi(page, 'collection-manual-' + mode)
    await page.getByRole('button', { name: '暂不更新' }).click()
    assert.equal(await confirm.count(), 0)
    await update.click()
    await update.click()
    assert.equal(await confirm.count(), 1)
    assert.deepEqual(await writes(), [])
    await page.evaluate(() => { (window as any).collectionTest.holdCollect = true })
    await confirm.click()
    await page.waitForFunction(() => !!(window as any).collectionTest.releaseCollect)
    assert.equal(await update.isDisabled(), true)
    await update.dispatchEvent('click')
    const calls = await writes()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].confirmedOverwrite, true)
    assert.equal(calls[0].expectedRevision, 'catalog-1')
    assert.equal(calls[0].definition.payload.content, '已保存的内容 A')
    await page.evaluate(() => (window as any).collectionTest.releaseCollect())
    await page.getByRole('button', { name: '查看我的资源' }).waitFor()
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('manual resource update ignores another target pending on the same card', {
  category: 'unit', reason: '已有其他 Agent 待同步时，当前目标已是最新，主动更新不额外确认。',
}, async () => {
  const f = await collectionFixture('other-pending')
  try {
    await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).click()
    await f.page.getByRole('button', { name: '查看我的资源' }).waitFor()
    const calls = await f.page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => c.action === 'collect'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].confirmedOverwrite, undefined)
  } finally { await f.close() }
})

caseTest('manual native confirmation cannot silently advance the catalog version or follow a new selection', {
  category: 'unit', reason: '切换原生条目撤销确认。确认期间目录有新版本时，不能用刚读到的版本覆盖其他修改。',
}, async () => {
  const f = await collectionFixture('native-pending')
  try {
    const { page } = f
    const update = page.getByRole('button', { name: '更新到我的资源', exact: true })
    const confirm = page.getByRole('button', { name: '确认覆盖', exact: true })
    await update.click()
    await confirm.waitFor()
    await page.locator('[data-native-switch]').click()
    await page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    assert.equal(await confirm.count(), 0)
    await page.locator('[data-native-switch]').click()
    await update.click()
    await page.evaluate(() => (window as any).collectionTest.changeCatalog())
    await confirm.click()
    await page.locator('[data-status-message]').filter({hasText:'资源目录已变化'}).waitFor()
    const calls = await page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => c.action === 'collect'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].expectedRevision, 'catalog-1')
    assert.equal(await page.locator('[data-view-resources]').isVisible(), false)
  } finally { await f.close() }
})

caseTest('the header and post-save offer share one confirmation for the same saved content', {
  category: 'unit', reason: '保存后在两个入口之间切换，顶部按钮不能绕过确认，也不能提交保存前的旧内容。',
}, async () => {
  const f = await collectionFixture('pending')
  try {
    const { page } = f
    const update = page.getByRole('button', { name: '更新到我的资源', exact: true })
    await update.waitFor()
    await page.getByLabel('配置内容', { exact: true }).fill('实际保存的新内容')
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    const offer = page.locator('[data-update-offer]')
    await offer.waitFor()
    const prompt = await offer.innerText()
    await update.click()
    assert.equal(await offer.count(), 1)
    await assertLocatorInnerText(offer, prompt)
    const calls = () => page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => c.action === 'collect'))
    assert.deepEqual(await calls(), [])
    await offer.getByRole('button', { name: '确认覆盖' }).click()
    await page.getByRole('button', { name: '查看我的资源' }).waitFor()
    const writes = await calls()
    assert.equal(writes.length, 1)
    assert.equal(writes[0].definition.payload.content, '实际保存的新内容')
    assert.equal(writes[0].confirmedOverwrite, true)
  } finally { await f.close() }
})

for (const mode of ['bound', 'pending', 'native-bound', 'native-pending']) caseTest(`saving a bound configuration offers an explicit resource update: ${mode}`, {
  category: 'unit', reason: '两个编辑器保存后仅在确认时更新绑定资源。可跳过、继续编辑，未同步版本需明确覆盖。',
}, async () => {
  const f = await collectionFixture(mode, mode.endsWith('pending') ? 'dark' : 'light')
  try {
    const { page } = f
    const input = mode.startsWith('native') ? page.locator('[data-native-field]') : page.getByLabel('配置内容', { exact: true })
    const confirm = page.getByRole('button', { name: mode.endsWith('pending') ? '确认覆盖' : '同时更新', exact: true })
    const save = async (content: string) => {
      await input.fill(content)
      await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
      await confirm.waitFor()
    }
    await page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    await save('仅保存到本机')
    if (mode.endsWith('pending')) await assertLocatorInnerText(page.locator('[data-update-offer]'), /未同步.*覆盖/)
    await captureResourceUi(page, 'collection-offer-' + mode)
    await page.getByRole('button', { name: '暂不更新' }).click()
    assert.equal(await confirm.isVisible(), false)
    await save('本次保存')
    await input.fill('继续编辑')
    assert.equal(await confirm.isVisible(), false)
    await save('用户确认的内容')
    const writes = () => page.evaluate(() => (window as any).collectionTest.calls.filter((c: any) => ['catalog-save', 'collect'].includes(c.action)))
    assert.deepEqual(await writes(), [])
    await confirm.click()
    await page.getByRole('button', { name: '查看我的资源' }).waitFor()
    const calls = await writes()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].definition.payload.content, '用户确认的内容')
    assert.equal(calls[0].expectedRevision, 'catalog-1')
    assert.equal(calls[0].confirmedOverwrite, mode.endsWith('pending') ? true : undefined)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('configuration collection explains unsaved drafts and exports only after explicit native save', {
  category: 'unit', reason: '修改配置先阻止导出；显式原生保存后才能导出新内容，既不偷偷保存旧内容，也不组合两次写入。',
}, async () => {
  const f = await collectionFixture('new', 'dark')
  try {
    const action = f.page.getByRole('button', { name: '添加到我的资源', exact: true })
    await action.waitFor()
    await f.page.getByLabel('配置内容', { exact: true }).fill('用户尚未保存的新内容')
    assert.equal(await action.isDisabled(), true)
    await f.page.locator('[data-collection-control] > span').focus()
    await f.page.getByRole('tooltip').filter({ hasText: '请先保存到当前 Agent' }).waitFor()
    await captureResourceUi(f.page, 'collect-03-dirty-blocked')
    await action.dispatchEvent('click')
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.some((call: any) => call.action === 'collect')), false)
    await f.page.getByLabel('配置内容', { exact: true }).focus()
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.waitForFunction(() => !(window as any).collectionTest.dirty)
    assert.equal(await action.isEnabled(), true)
    await action.click()
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).waitFor()
    const result = await f.page.evaluate(() => (window as any).collectionTest)
    assert.deepEqual(result.calls.filter((call: any) => ['native-save', 'collect'].includes(call.action)).map((call: any) => call.action), ['native-save', 'collect'])
    assert.equal(result.savedResource.payload.content, '用户尚未保存的新内容')
    await captureResourceUi(f.page, 'collect-04-explicitly-saved-draft')
  } finally { await f.close() }
})

caseTest('discarding a configuration draft restores collection of the saved native version', {
  category: 'unit', reason: '放弃修改重新读取原生内容；添加只使用回读版本，不残留草稿，不触发原生写入。',
}, async () => {
  const f = await collectionFixture()
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    await f.page.getByLabel('配置内容', { exact: true }).fill('应被放弃的内容')
    await f.page.getByRole('button', { name: '放弃修改', exact: true }).click()
    await f.page.getByText('已放弃当前修改。', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.savedResource.payload.content), '已保存的内容 A')
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.some((call: any) => call.action === 'native-save')), false)
    await captureResourceUi(f.page, 'collect-05-discarded-draft')
  } finally { await f.close() }
})

caseTest('collection refusal is explained without presenting a writable operation', {
  category: 'unit', reason: '已获取版本等后端拒绝必须提前禁用并能键盘查看原因；不自行降级新建，不调用收录或原生写入。',
}, async () => {
  const f = await collectionFixture('refused')
  try {
    const action = f.page.getByRole('button', { name: '更新到我的资源', exact: true })
    await action.waitFor(); assert.equal(await action.isDisabled(), true)
    await f.page.locator('[data-collection-control] > span').focus()
    await f.page.getByRole('tooltip').filter({ hasText: '本资源来自teams，暂不支持更新' }).waitFor()
    await captureSaveFeedback(f.page, '05-teams-update-disabled')
    await captureResourceUi(f.page, 'collect-06-backend-refusal')
    await action.dispatchEvent('click')
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.some((call: any) => call.action === 'collect')), false)
  } finally { await f.close() }
})

caseTest('collection planning errors offer a read-only retry and do not guess add versus update', {
  category: 'unit', reason: '判定失败不能套用本地关联或当空库；重试仅重新读取判定，不触发收录、保存或发布。',
}, async () => {
  const f = await collectionFixture('plan-error', 'dark')
  try {
    const retry = f.page.getByRole('button', { name: '重试', exact: true })
    await retry.waitFor()
    assert.equal(await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).isDisabled(), true)
    await f.page.locator('[data-collection-control] > span').focus()
    await f.page.getByRole('tooltip').filter({ hasText: '资源判定服务暂不可用' }).waitFor()
    await captureResourceUi(f.page, 'collect-07-plan-error')
    await f.page.evaluate(() => { (window as any).collectionTest.planError = false })
    await retry.dispatchEvent('click')
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    assert.equal(await retry.isVisible(), false)
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.every((call: any) => call.action === 'plan')), true)
    await f.page.getByRole('tooltip').waitFor({ state: 'hidden' })
    await captureResourceUi(f.page, 'collect-08-plan-recovered')
  } finally { await f.close() }
})

caseTest('collection write failures preserve the saved configuration and never show success navigation', {
  category: 'unit', reason: '后端版本冲突明确失败，不显示添加成功、不执行原生保存，不清空当前编辑内容。',
}, async () => {
  const f = await collectionFixture()
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    await f.page.evaluate(() => { (window as any).collectionTest.collectError = true })
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    await f.page.locator('[data-status-message]').filter({ hasText: '资源目录已变化' }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '查看我的资源', exact: true }).isVisible(), false)
    assert.equal(await f.page.getByLabel('配置内容', { exact: true }).inputValue(), '已保存的内容 A')
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.some((call: any) => call.action === 'native-save')), false)
    await captureResourceUi(f.page, 'collect-09-write-failed')
  } finally { await f.close() }
})

caseTest('collection submission disables duplicate writes until the original operation completes', {
  category: 'unit', reason: '受控写入延迟证明按钮、切换及重复派发受现有 busy 守卫约束，一次点击只提交一次。',
}, async () => {
  const f = await collectionFixture('new', 'dark')
  try {
    const action = f.page.getByRole('button', { name: '添加到我的资源', exact: true })
    await action.waitFor()
    await f.page.evaluate(() => { (window as any).collectionTest.holdCollect = true })
    await action.click()
    await f.page.waitForFunction(() => typeof (window as any).collectionTest.releaseCollect === 'function')
    assert.equal(await action.isDisabled(), true)
    await action.dispatchEvent('click')
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.filter((call: any) => call.action === 'collect').length), 1)
    await captureResourceUi(f.page, 'collect-10-write-pending')
    await f.page.evaluate(() => (window as any).collectionTest.releaseCollect())
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).waitFor()
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('a delayed collection plan cannot relabel another configuration or submit its native identity', {
  category: 'unit', reason: '受控旧条目判定在切换后才返回，不能覆盖新条目按钮；最终请求必须携带新条目身份和内容。',
}, async () => {
  const f = await collectionFixture()
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    await f.page.evaluate(() => {
      const test = (window as any).collectionTest
      test.holdPlan = 'one'; test.planOverrides.one = { resource: { id: 'old', name: '旧资源', revision: 'old' } }; test.select('model')
    })
    await f.page.waitForFunction(() => typeof (window as any).collectionTest.heldPlans.one === 'function')
    assert.equal(await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).isDisabled(), true)
    await captureResourceUi(f.page, 'collect-19-plan-loading')
    assert.equal(await f.page.getByRole('button', { name: '我的资源', exact: true }).count(), 0)
    assert.equal(await f.page.getByText('正在读取资源状态', { exact: true }).count(), 0)
    await captureSaveFeedback(f.page, '06-collection-loading-disabled')
    await f.page.locator('[data-list]').getByRole('button', { name: /部署配置/ }).click()
    await f.page.getByRole('heading', { name: '部署配置', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    await f.page.evaluate(() => (window as any).collectionTest.heldPlans.one())
    await f.page.waitForFunction(() => (window as any).collectionTest.returnedPlan === 'one')
    assert.equal(await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).waitFor()
    const saved = await f.page.evaluate(() => (window as any).collectionTest.savedResource)
    assert.equal(saved.provenance.nativeId, 'two'); assert.equal(saved.payload.content, '已保存的内容 B')
    await captureResourceUi(f.page, 'collect-11-late-plan-new-target')
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('leaving an editor invalidates a pending collection plan without late UI or writes', {
  category: 'unit', reason: '判定请求仍在等待时销毁编辑器，迟到响应不得重挂按钮、出现错误或执行任何写入。',
}, async () => {
  const f=await collectionFixture()
  try{
    await f.page.getByRole('button',{name:'添加到我的资源',exact:true}).waitFor()
    await f.page.evaluate(()=>{const test=(window as any).collectionTest;test.holdPlan='one';test.select('model')})
    await f.page.waitForFunction(()=>typeof (window as any).collectionTest.heldPlans.one==='function')
    await f.page.evaluate(()=>{const test=(window as any).collectionTest;test.dispose();test.heldPlans.one()})
    await f.page.waitForFunction(() => (window as any).collectionTest.returnedPlan === 'one')
    assert.equal(await f.page.locator('[data-collect]').count(),0)
    assert.equal(await f.page.evaluate(()=>(window as any).collectionTest.calls.some((call:any)=>call.action!=='plan')),false)
    assert.deepEqual(f.errors,[])
  }finally{await f.close()}
})

for (const mode of ['legacy', 'no-library', 'native-unsupported']) caseTest(`unavailable collection capability preserves the configuration surface: ${mode}`, {
  category: 'unit', reason: '旧库、无资源集成、未声明原生类别均不冒出添加入口；原配置仍可浏览，不以替代实现执行收录。',
}, async () => {
  const f = await collectionFixture(mode)
  try {
    if (mode === 'native-unsupported') await f.page.getByText('当前原生扩展：one', { exact: true }).waitFor()
    else await f.page.getByRole('heading', { name: '团队审查配置', exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-collect]:visible,[data-native-collect]:visible').count(), 0)
    if (mode === 'legacy') await f.page.getByText('我的资源需要升级', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.length), 0)
    await captureResourceUi(f.page, `collect-12-${mode}`)
  } finally { await f.close() }
})

caseTest('native extension collection uses the same plan and follows selection and draft changes', {
  category: 'unit', reason: '原生扩展声明资源能力后顶部可添加，切换条目重新判定，草稿阻止收录，后端结果决定更新文案。',
}, async () => {
  const f = await collectionFixture('native', 'dark')
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-native-library]').count(), 0)
    assert.equal(await f.page.locator('[data-native-choose]').isVisible(), true)
    await captureResourceUi(f.page, 'collect-13-native-ready')
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).click()
    await f.page.getByRole('button', { name: '查看我的资源', exact: true }).waitFor()
    await f.page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    const saved=await f.page.evaluate(()=>(window as any).collectionTest.savedResource)
    assert.equal(saved.category,'plugin');assert.equal(saved.provenance.nativeId,'one')
    await captureResourceUi(f.page, 'collect-13-native-saved')
    await f.page.locator('[data-native-switch]').click()
    await f.page.getByText('当前原生扩展：two', { exact: true }).waitFor()
    await f.page.waitForFunction(() => (window as any).collectionTest.calls.some((call: any) => call.action === 'plan' && call.nativeId === 'two'))
    await f.page.getByLabel('原生配置内容', { exact: true }).fill('原生草稿')
    assert.equal(await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).isDisabled(), true)
    await f.page.locator('[data-native-collection-control] > span').focus()
    await f.page.getByRole('tooltip').filter({ hasText: '请先保存到当前 Agent' }).waitFor()
    await captureResourceUi(f.page, 'collect-14-native-draft')
  } finally { await f.close() }
})

caseTest('saving a native configuration refreshes collection permissions even when the definition is unchanged', {
  category: 'unit', reason: 'A native save can change resource ownership without changing the editor snapshot. The collection control must reflect the new binding immediately.',
}, async () => {
  const f = await collectionFixture('native')
  try {
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    await f.page.locator('[data-native-switch]').click()
    await f.page.waitForFunction(() => (window as any).collectionTest.calls.some((c: any) => c.action === 'plan' && c.nativeId === 'two'))
    await f.page.evaluate(() => {
      const test = (window as any).collectionTest
      test.planOverrides.two = { resource: { id: 'acquired' }, refusal: '本资源来自teams，暂不支持更新' }
    })
    await f.page.locator('[data-native-save]').click()
    const update = f.page.getByRole('button', { name: '更新到我的资源', exact: true })
    await update.waitFor()
    assert.equal(await update.isDisabled(), true)
    assert.equal(await f.page.evaluate(() => (window as any).collectionTest.calls.some((c: any) => c.action === 'collect')), false)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const theme of ['light', 'dark']) caseTest(`configuration collection header wraps without hiding actions: narrow/${theme}`, {
  category: 'unit', reason: '320 像素下顶部按钮、只读内容与左侧资源入口可访问，没有横向滚动；覆盖两种主题。',
}, async () => {
  const f = await collectionFixture('readonly', theme)
  try {
    await f.page.setViewportSize({ width: 320, height: 850 })
    await f.page.getByRole('button', { name: '添加到我的资源', exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await captureResourceUi(f.page, `collect-15-narrow-${theme}`)
    await assertLocatorDisabled(f.page.locator('aside [data-library]'))
  } finally { await f.close() }
})
