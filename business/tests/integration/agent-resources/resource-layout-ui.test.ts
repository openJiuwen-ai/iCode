// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { selectAntdOption, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { build } from 'esbuild'
import { uiCss } from '../../../../framework/client/ui/src/styles.js'
import { applicationFixtureHandler, captureResourceUi, launchResourceUiBrowser, marketCardBoxes } from './application-ui-fixtures.js'

let compiled: Promise<string> | undefined
async function fixture(contribution: string, count: number | 'hook-only', theme = 'light', marketState = 'ok') {
  compiled ??= build({ stdin: { resolveDir: process.cwd(), contents: `
import {mount} from './business/domain/agent-resources/src/client/ui/index.ts';
${applicationFixtureHandler}
window.calls=[];
const resources=Array.from({length:window.layout.count},(_,i)=>({id:'00000000-0000-0000-0000-'+String(i+1).padStart(12,'0'),name:'布局资源 '+(i+1),description:i%3===0?'':i%3===1?'简短描述':'较长的资源描述，包含适用范围和使用场景。'.repeat(24),category:'model',toolType:'icode',revision:'r'+i,payload:{kind:'native',format:'json',content:'{}'},owner:{kind:'personal',subject:'user-a'},visibility:{kind:'public'},status:'published',createdAt:'2026-01-01T00:00:00.000Z',versions:[{version:'1',sha256:'a'.repeat(64),bytes:1,credentialRefs:[],createdAt:'2026-01-01T00:00:00.000Z'}]}));
const local={catalog:{resources,applications:[],revision:'fixture'},acquired:[],derived:[],published:[],subscriptions:[],missing:[],applied:[]};
if(window.layout.hookOnly)local.catalog.resources=[{id:'00000000-0000-0000-0000-000000000001',name:'本机 Hook',category:'hook',toolType:'icode',revision:'r1',payload:{kind:'native',format:'json',content:'{}'}}];
const handle=body=>{
 if(body.action==='local.list')return local;
 if(body.action==='catalog.list'||body.action==='publication.list')return resources;
 if(body.action==='identity')return {account:{userId:'user-a',username:'测试用户'},roster:{groups:[]}};
 if(body.action==='directory.lookup'||body.action==='acquisition.list')return [];
 if(body.action==='local.apply-targets')return {targets:[]};
 if(body.action==='resource.library-status')return {guard:'resource-library-status-v1',state:'ready'};
 if(body.action==='market.list'){
  if(window.layout.marketState!=='ok')return {state:window.layout.marketState,message:'测试连接提示'};
  const items=resources.map((r,i)=>({id:r.id,name:'企业资源 '+(i+1),description:r.description,version:'1.0.0',publisher:'企业发布者',publisherId:'publisher',skillId:'skill-'+i})).filter(item=>!body.keyword||item.name.includes(body.keyword));
  return {state:'ok',page:body.page,pageSize:body.pageSize,total:items.length,items:items.slice((body.page-1)*body.pageSize,body.page*body.pageSize)};
 }
 throw Error('Unexpected layout fixture '+body.action);
};
const observation={tracedJson:async(_name,_url,init)=>{
 const body=JSON.parse(init.body);window.calls.push(body);
 if(body.action==='catalog.page'&&window.layout.releaseRefresh===null)await new Promise(resolve=>window.layout.releaseRefresh=resolve);
 if(body.action==='catalog.page'&&window.layout.failRefresh){
  return {response:{ok:false,status:500},value:{error:'广场刷新失败'}};
 }
 try{return {response:{ok:true,status:200},value:{result:await window.__resourcePublicationFixture(body,await fixtureHandle(body),{subject:'user-a',groups:[]})}}}
 catch(error){return {response:{ok:false,status:500},value:{error:error.message}}}
 finally{if(body.action==='catalog.page')window.layout.squareReads=(window.layout.squareReads??0)+1}
}};
mount(document.querySelector('main'),{state:resourceState,contributionId:window.layout.contribution,signal:resourceStateLifetime.signal,observation});
` }, bundle: true, format: 'iife', platform: 'browser', write: false, define: { BUNDLE_VERSION: '"test"' } }).then(result => result.outputFiles[0]!.text)
  const browser = await launchResourceUiBrowser(), page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setContent(`<!doctype html><html data-theme="${theme}"><style>${uiCss}body{margin:0;padding:24px}main{height:calc(100vh - 48px);min-width:0}</style><main></main></html>`)
  await page.evaluate(layout => { (window as any).layout = layout }, { contribution, count: count === 'hook-only' ? 0 : count, hookOnly: count === 'hook-only', marketState })
  await page.addScriptTag({ content: await compiled })
  const results = page.locator('[data-resource-results]'), cards = results.locator('article')
  await page.waitForFunction(() => document.querySelector('[data-resource-results]')?.getAttribute('aria-busy') !== 'true' && !document.querySelector('[data-resource-results]')?.textContent?.includes('正在读取'))
  const firstCardBox = async () => {
    const box = await page.waitForFunction(() => {
      const node = document.querySelector('[data-resource-results] article')
      if (!node) return null
      const rect = node.getBoundingClientRect()
      if (rect.height > 0 && rect.width > 0 && getComputedStyle(node).visibility === 'visible') {
        return { height: rect.height, y: rect.y }
      }
      return null
    })
    const value = await box.jsonValue()
    await box.dispose()
    if (!value) throw new Error('未取得可见资源卡片的尺寸')
    return value
  }
  return { page, results, cards, firstCardBox, errors, async close() { await browser.close() } }
}

const contributions = ['agent-resource-local', 'agent-resource-market', 'agent-resource-published']
caseTest('a Hook-only local catalog offers adding resources until a real filter is active', {
  category: 'unit', reason: '本机目录含 Hook 时全库摘要非空，共享列表仍为空。仅实际筛选后展示清空操作，清空后恢复添加引导。',
}, async () => {
  const f = await fixture('agent-resource-local', 'hook-only')
  try {
    const empty = f.results.getByRole('heading', { name: '还没有资源', exact: true })
    const clear = f.results.getByRole('button', { name: '清空筛选', exact: true })
    await empty.waitFor()
    assert.equal(await f.cards.count(), 0)
    assert.equal(await clear.count(), 0)
    for (const name of ['从 Agent 配置添加', '浏览资源广场']) assert.equal(await f.results.getByRole('button', { name, exact: true }).isVisible(), true)
    await captureResourceUi(f.page, 'hook-only-empty')
    await f.page.getByRole('group', { name: '资源分类' }).getByRole('button', { name: 'Model', exact: true }).click()
    await clear.click()
    await empty.waitFor()
    assert.equal(await clear.count(), 0)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('广场回焦刷新不会中断切换企业市场的点击', {
  category: 'unit', reason: '共享范围控件在结果区之外，也会随广场列表重绘。',
}, async () => {
  const f = await fixture('agent-resource-market', 2)
  try {
    const { page } = f
    const reads = await page.evaluate(() => {
      const layout = (window as any).layout
      layout.releaseRefresh = null
      window.dispatchEvent(new Event('focus'))
      return layout.squareReads
    })
    await page.waitForFunction(() => !!(window as any).layout.releaseRefresh)
    await page.getByRole('button', { name: '企业市场', exact: true }).hover()
    await page.mouse.down()
    await page.evaluate(() => (window as any).layout.releaseRefresh())
    await page.waitForFunction(previous => (window as any).layout.squareReads > previous, reads)
    await page.mouse.up()
    await page.waitForFunction(() => (window as any).calls.some((body: any) => body.action === 'market.list'))
  } finally { await f.close() }
})

caseTest('square toolbar and focus failures keep the displayed page available for retry', {
  category: 'unit', reason: '在广场第 2 页分别触发工具栏刷新和窗口聚焦刷新，失败要明确提示，卡片、页码、分页操作与重试入口均保留。',
}, async () => {
  const f = await fixture('agent-resource-market', 26)
  try {
    const pager = f.page.getByRole('navigation', { name: '资源分页' })
    const next = pager.locator('[aria-label="下一页"]')
    const refresh = f.page.locator('.page-toolbar').getByRole('button', { name: '刷新', exact: true })
    await next.click()
    await f.page.waitForFunction(() => document.querySelector('.ant-pagination-item-active')?.textContent === '2')
    const names = await f.cards.locator('h3').allTextContents()
    assert.equal(names.length, 10)
    for (const trigger of ['toolbar', 'focus']) {
      await f.page.evaluate(() => { Object.assign((window as any).layout, { failRefresh: true, releaseRefresh: null }) })
      if (trigger === 'toolbar') await refresh.click()
      else await f.page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await f.page.waitForFunction(() => !!(window as any).layout.releaseRefresh)
      assert.equal(await f.results.evaluate(node => node.hasAttribute('inert')), trigger === 'toolbar')
      await f.page.evaluate(() => (window as any).layout.releaseRefresh())
      const dialog = f.page.getByRole('dialog')
      await dialog.getByText('广场刷新失败', { exact: true }).waitFor()
      if (trigger === 'toolbar') await captureResourceUi(f.page, 'square-refresh-error')
      await dialog.getByRole('button', { name: '知道了', exact: true }).click()
      assert.deepEqual(await f.cards.locator('h3').allTextContents(), names)
      await assertLocatorText(pager.locator('.ant-pagination-item-active'), '2')
      if (trigger === 'toolbar') await captureResourceUi(f.page, 'square-refresh-preserved')
      assert.equal(await next.isEnabled(), true)
      assert.equal(await f.results.evaluate(node => node.hasAttribute('inert') || node.hasAttribute('aria-busy')), false)
      await f.page.evaluate(() => { (window as any).layout.failRefresh = false })
      await refresh.click()
      await f.page.waitForFunction(() => !document.querySelector('[data-results][aria-busy]'))
      assert.equal(await f.page.getByRole('dialog').count(), 0)
      assert.deepEqual(await f.page.evaluate(() => (window as any).calls.filter((call: any) => call.action === 'catalog.page').slice(-2).map((call: any) => call.query.page)), [2, 2])
      assert.deepEqual(await f.cards.locator('h3').allTextContents(), names)
    }
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

const titles = ['还没有资源', '', '还没有发布的资源']

caseTest('leaving enterprise market restores the square query and never retains market results on a failed read', {
  category: 'unit', reason: 'The directories have separate data sources and filters. Retaining prior cards on refresh applies only within the same directory.',
}, async () => {
  const f = await fixture('agent-resource-market', 26)
  try {
    const scope = f.page.locator('[data-scopes]')
    const search = f.page.getByRole('searchbox', { name: '搜索资源' })
    await scope.getByRole('button', { name: '企业市场', exact: true }).click()
    await f.page.getByRole('heading', { name: '企业资源 1', exact: true }).waitFor()
    await search.fill('企业市场'.repeat(60))
    await f.page.evaluate(() => { (window as any).layout.failRefresh = true })
    const square = scope.getByRole('button', { name: '全部', exact: true })
    await square.click()
    await f.page.getByRole('dialog').getByRole('button', { name: '知道了' }).click()
    assert.equal(await square.getAttribute('aria-pressed'), 'true')
    assert.equal(await search.inputValue(), '')
    assert.equal(await f.cards.count(), 0)
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    await f.page.evaluate(() => { (window as any).layout.failRefresh = false })
    await f.results.getByRole('button', { name: '重试', exact: true }).click()
    await f.cards.first().waitFor()
    assert.equal(await f.cards.count(), 10)
    assert.equal(await f.results.getByText(/企业资源/).count(), 0)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const theme of ['light', 'dark']) for (const [index, contribution] of contributions.entries()) caseTest(`resource empty layout preserves local guidance and blank square results: ${contribution} ${theme}`, {
  category: 'unit', reason: '资源广场空结果仅保留工具栏；我的资源与我的发布保留空态操作，均不显示分页；覆盖明暗与窄屏。',
}, async () => {
  const f = await fixture(contribution, 0, theme)
  try {
    if (contribution === 'agent-resource-local') {
      await f.page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
      await f.page.getByRole('tab', { name: '已添加' }).click()
    }
    if(contribution==='agent-resource-market')await f.page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
    else await f.page.getByRole('heading', { name: titles[index], exact: true }).waitFor()
    assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
    assert.equal(await f.cards.count(), 0)
    if(contribution==='agent-resource-market'){
      assert.equal(await f.results.locator('[data-resource-empty]').count(),0)
      assert.equal(await f.page.getByRole('searchbox',{name:'搜索资源',exact:true}).isVisible(),true)
    }else{
    const geometry = await f.results.evaluate(node => {
      const state = node.querySelector<HTMLElement>('[data-resource-empty]')!, heading = state.querySelector('h3')!.getBoundingClientRect(), box = node.getBoundingClientRect(), css = getComputedStyle(state)
      return { border: css.borderTopWidth, background: css.backgroundColor, fraction: (heading.y + heading.height / 2 - box.y) / box.height, center: heading.x + heading.width / 2 - box.x - box.width / 2 }
    })
    assert.equal(geometry.border, '0px'); assert.equal(geometry.background, 'rgba(0, 0, 0, 0)')
    assert.ok(geometry.fraction > .3 && geometry.fraction < .6, '空态内容位于结果区域中部，视觉重心稍偏上')
    assert.ok(Math.abs(geometry.center) < 2, '标题以结果区水平居中')
    }
    await captureResourceUi(f.page, `layout-${contribution}-${theme}-empty`)
    await f.page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await captureResourceUi(f.page, `layout-${contribution}-${theme}-narrow-empty`)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const theme of ['light', 'dark']) for (const contribution of contributions) caseTest(`single resource retains natural height across viewport sizes: ${contribution} ${theme}`, {
  category: 'unit', reason: '一个资源不填满视口；同宽下改变窗口高度，卡片高度保持不变，默认单页隐藏分页；广场同时覆盖网格与长条列表。',
}, async () => {
  const f = await fixture(contribution, 1, theme)
  try {
    await f.cards.first().waitFor()
    const views = contribution === 'agent-resource-market' ? ['grid', 'list'] as const : ['list'] as const
    for (const view of views) {
      const measure = async () => contribution === 'agent-resource-market' ? (await marketCardBoxes(f.page, view, 1))[0] : f.firstCardBox()
      if (contribution === 'agent-resource-market') await f.page.getByRole('button', { name: view === 'grid' ? '网格视图' : '列表视图', exact: true }).click()
      await f.page.setViewportSize({ width: 1280, height: 720 })
      const initial = await measure()
      await f.page.setViewportSize({ width: 1280, height: 1100 })
      const tall = await measure()
      assert.ok(Math.abs(initial.height - tall.height) < 1, '卡片高度不取决于窗口剩余高度')
      assert.ok(tall.height < 360 && tall.y < 250, '少量结果在工具栏下自然顶排')
      assert.equal(await f.page.getByRole('navigation', { name: '资源分页' }).count(), 0)
      await f.page.setViewportSize({ width: 1280, height: 900 })
      await captureResourceUi(f.page, `layout-${contribution}-${theme}-single-${view}`)
    }
    await f.page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await captureResourceUi(f.page, `layout-${contribution}-${theme}-narrow-single`)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

for (const contribution of contributions) caseTest(`pagination appears only when useful and preserves page-size recovery: ${contribution}`, {
  category: 'unit', reason: '覆盖默认10条隐藏、11条显示，以及12条切到20条/页后单页仍能切回；筛选为一条保留容量切换，零条完全隐藏且可清空恢复。',
}, async () => {
  for (const count of [10, 11, 12]) {
    const f = await fixture(contribution, count)
    try {
      await f.cards.nth(9).waitFor()
      const pager = f.page.getByRole('navigation', { name: '资源分页' })
      if (count === 10) { assert.equal(await pager.count(), 0); continue }
      await pager.getByText(`共 ${count} 条`, { exact: true }).waitFor()
      if (count === 11) continue
      await selectAntdOption(f.page, pager.getByRole('combobox'), '20 条/页')
      await f.cards.nth(11).waitFor()
      assert.equal(await pager.isVisible(), true, '扩大容量变成单页后仍有切回入口')
      await captureResourceUi(f.page, `layout-${contribution}-12-items-size20`)
      const search = f.page.getByRole('searchbox', { name: '搜索资源', exact: true })
      await search.fill('布局资源 12'); await search.press('Enter')
      await pager.getByText('共 1 条', { exact: true }).waitFor()
      await selectAntdOption(f.page, pager.getByRole('combobox'), '10 条/页')
      await f.page.waitForFunction(() => !document.querySelector('[aria-label="资源分页"]')?.textContent)
      assert.equal(await f.cards.count(), 1)
      const keyword = '查'.repeat(200)
      await search.fill(keyword + '超'); await search.press('Enter')
      assert.equal(await search.inputValue(), keyword, '输入框只接收分页协议允许的 200 个字符')
      if(contribution==='agent-resource-market')await f.page.waitForFunction(()=>{const node=document.querySelector('[data-results]');return node?.getAttribute('data-empty')==='true'&&node.childElementCount===0})
      else await f.page.getByRole('heading', { name: '没有符合条件的资源。', exact: true }).waitFor()
      assert.equal(await f.page.evaluate(() => (window as any).calls.filter((call: any) => call.action.endsWith('.page')).at(-1).query.keyword), keyword)
      assert.equal(await pager.count(), 0)
      await captureResourceUi(f.page, `layout-${contribution}-filtered-empty`)
      if(contribution==='agent-resource-market'){await search.fill('');await search.press('Enter')}
      else await f.page.getByRole('button', { name: '清空筛选', exact: true }).click()
      await pager.getByText('共 12 条', { exact: true }).waitFor()
      assert.equal(await f.cards.count(), 10)
      assert.deepEqual(f.errors, [])
    } finally { await f.close() }
  }
})

for (const theme of ['light', 'dark']) caseTest(`enterprise market shares empty layout and preserves natural equal-height cards: ${theme}`, {
  category: 'unit', reason: '市场真空、单资源、多资源和多页均用真实页面；切换MCP/Skill仍可达，长短空描述跨行等高，单资源不随窗口高度拉伸。',
}, async () => {
  for (const count of [0, 1, 6, 31]) {
    const f = await fixture('agent-resource-market', count, theme)
    try {
      await f.page.getByRole('button', { name: '企业市场', exact: true }).click()
      if (!count) {
        await f.page.getByText(/企业市场 · MCP · 共 0 条/).waitFor()
        assert.equal(await f.results.locator('[data-resource-empty]').count(),0)
        assert.equal(await f.page.locator('[data-pagination]').isVisible(), false)
      } else {
        await f.page.getByRole('heading', { name: '企业资源 1', exact: true }).waitFor()
        const pageSize = await f.page.evaluate(() => (window as any).calls.findLast((call: any) => call.action === 'market.list').pageSize as number)
        const visible = Math.min(count, pageSize)
        const heights = (await marketCardBoxes(f.page, 'grid', visible)).map(box => box.height)
        assert.ok(Math.max(...heights) - Math.min(...heights) < 1, '同一市场长短空描述跨行保持等高')
        const height = heights[0]
        await f.page.setViewportSize({ width: 1280, height: 1100 })
        const [{ height: after }] = await marketCardBoxes(f.page, 'grid', visible)
        assert.ok(Math.abs(after - height) < 1, `市场 ${count} 条：窗口变高前 ${height}，变高后 ${after}`)
        assert.equal(await f.page.locator('[data-pagination]').isVisible(), count > 12)
        await f.page.setViewportSize({ width: 1280, height: 900 })
      }
      assert.equal(await f.page.locator('.market-kind-toggle button').count(), 2)
      await captureResourceUi(f.page, `layout-enterprise-${theme}-${count}-items`)
      assert.deepEqual(f.errors, [])
    } finally { await f.close() }
  }
})

for (const state of ['unauthenticated', 'not-configured', 'unavailable']) caseTest(`enterprise market errors remain explicit in the borderless layout: ${state}`, {
  category: 'unit', reason: '无资源和认证/配置/读取异常不混为一谈，错误面板去框并保留登录或重试及市场类型切换。',
}, async () => {
  const f = await fixture('agent-resource-market', 0, 'dark', state)
  try {
    await f.page.getByRole('button', { name: '企业市场', exact: true }).click()
    const title = state === 'unauthenticated' ? '访问企业市场需要部门账号认证' : state === 'not-configured' ? '管理员尚未配置企业市场认证源' : '企业市场暂不可用'
    await f.page.getByRole('heading', { name: title, exact: true }).waitFor()
    assert.equal(await f.results.locator('[data-resource-empty]').evaluate(node => getComputedStyle(node).borderTopWidth), '0px')
    assert.equal(await f.page.locator('[data-pagination]').isVisible(), false)
    assert.equal(await f.page.locator('.market-kind-toggle button').count(), 2)
    await captureResourceUi(f.page, `layout-enterprise-${state}`)
    if (state === 'unauthenticated') {
      await f.page.getByRole('button', { name: '使用部门账号登录', exact: true }).click()
      await f.page.getByRole('heading', { name: '使用部门账号登录', exact: true }).waitFor()
    }
    if (state === 'unavailable') {
      await f.page.evaluate(() => { (window as any).layout.marketState = 'ok' })
      await f.page.getByRole('button', { name: '重试', exact: true }).click()
      await f.page.getByText(/企业市场 · MCP · 共 0 条/).waitFor()
      assert.equal(await f.results.locator('[data-resource-empty]').count(),0)
    }
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})

caseTest('enterprise market leaves empty searches blank and restores results through the search field', {
  category: 'unit', reason: '企业市场筛选为空不增加空态文案或分页；用户清空搜索框恢复结果，不产生订阅或写入。',
}, async () => {
  const f = await fixture('agent-resource-market', 1)
  try {
    await f.page.getByRole('button', { name: '企业市场', exact: true }).click()
    await f.page.getByRole('heading', { name: '企业资源 1', exact: true }).waitFor()
    const search = f.page.getByRole('searchbox', { name: '搜索资源', exact: true })
    await search.fill('不存在的市场资源'); await search.press('Enter')
    await f.page.getByText(/企业市场 · MCP · 共 0 条/).waitFor()
    assert.equal(await f.results.locator('[data-resource-empty]').count(),0)
    assert.equal(await f.page.locator('[data-pagination]').isVisible(), false)
    await captureResourceUi(f.page, 'layout-enterprise-filtered-empty')
    await search.fill(''); await search.press('Enter')
    await f.page.getByRole('heading', { name: '企业资源 1', exact: true }).waitFor()
    assert.equal(await search.inputValue(), '')
    assert.equal(await f.page.evaluate(() => (window as any).calls.some((call: any) => call.action === 'market.subscribe')), false)
    assert.deepEqual(f.errors, [])
  } finally { await f.close() }
})
