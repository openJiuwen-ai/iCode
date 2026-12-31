// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

for (const adapter of ['pi', 'opencode']) caseTest(`Native ${adapter} removal and explicit reattachment preserve native health and require confirmation`, { category: 'unit', reason: 'Actual native adapter UI filters persistent removal state and confirms add/remove without uninstalling, writing configuration, or stopping sessions.', timeout: 30_000 }, async () => {
  const script = `import {createAgentUi} from './business/domain/agent-adapter-${adapter}/src/client/ui/index.ts';
    const id=${JSON.stringify(adapter)};let removed=[],legacyRemoved=true,attached=[],unhealthy=false;const requests=[];window.requests=requests;
    const context={call:async command=>{requests.push(command);if(command.action==='adapter.probe')return {provider:{detected:true,health:unhealthy?'unhealthy':'healthy',version:'fixture',lastError:unhealthy?'Native health failure':undefined},environment:{canRefresh:!location.search.includes('unsupported')}};if(command.action==='attachment.list')return {removed,legacyRemoved,attached};if(command.action==='configuration.list')return {configuration:{resources:{model:[],skill:[],mcp:[],plugin:[]},hooks:[]}};if(command.action==='attachment.add'){removed=removed.filter(value=>value!==command.id);attached.push(command.id);return {}};if(command.action==='attachment.remove'){removed.push(command.id);return {}};throw new Error('Unexpected '+command.action)},terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'local'}}),changed:()=>void render()};
    let dispose,adoption;async function render(){dispose?.();adoption?.();const [item]=await createAgentUi(context).loadInstances();document.querySelector('[data-state]').textContent=item?item.startup.disabledReason??'ready':'removed';if(item)dispose=item.mountMaintenance(document.querySelector('main'));adoption=createAgentUi(context).mountAdoption(document.querySelector('aside'),{},()=>void render())}
    document.querySelector('[data-health]').onclick=()=>{unhealthy=true;void render()};document.querySelector('[data-refresh]').onclick=()=>void render();void render();`
  const compiled = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((req, res) => { res.setHeader('content-type', req.url === '/app.js' ? 'text/javascript' : 'text/html; charset=utf-8'); res.end(req.url === '/app.js' ? compiled.outputFiles[0].text : '<main></main><aside></aside><p data-state></p><button data-health>模拟健康失败</button><button data-refresh>刷新</button><script type="module" src="/app.js"></script>') })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage(); page.setDefaultTimeout(5000)
  const mutations = () => page.evaluate(() => (window as unknown as { requests: Array<{ action: string; id?: string }> }).requests.filter(row => !['adapter.probe','attachment.list','configuration.list'].includes(row.action)))
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.getByText('removed', { exact: true }).waitFor()
    assert.deepEqual(await mutations(), [])
    assert.equal(await page.evaluate(()=>(window as unknown as {requests:Array<{refreshEnvironment?:boolean}>}).requests.some(command=>command.refreshEnvironment===true)),false,'initial mounting only probes')
    await page.getByRole('button',{name:adapter==='opencode'?'重新查找':'查找本机安装',exact:true}).click()
    await page.waitForFunction(()=>(window as unknown as {requests:Array<{refreshEnvironment?:boolean}>}).requests.some(command=>command.refreshEnvironment===true))
    await page.getByRole('button', { name: /^接入 Teams ·/ }).click()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.deepEqual(await mutations(), [])
    await page.getByRole('button', { name: /^接入 Teams ·/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: '接入 Teams', exact: true }).click()
    await page.getByText('ready', { exact: true }).waitFor()
    await page.getByRole('button', { name: '从 Teams 移除', exact: true }).click()
    await page.getByRole('button', { name: '取消', exact: true }).click()
    assert.deepEqual(await mutations(), [{ action: 'attachment.add', id: adapter }])
    await page.getByRole('button', { name: '从 Teams 移除', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '从 Teams 移除', exact: true }).click()
    await page.getByText('removed', { exact: true }).waitFor()
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await page.getByRole('button', { name: /^接入 Teams ·/ }).waitFor()
    assert.deepEqual(await mutations(), [{ action: 'attachment.add', id: adapter }, { action: 'attachment.remove', id: adapter }])
    await page.getByRole('button', { name: /^接入 Teams ·/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: '接入 Teams', exact: true }).click()
    await page.getByText('ready', { exact: true }).waitFor()
    await page.getByRole('button', { name: '模拟健康失败', exact: true }).click()
    await page.locator('[data-state]').filter({hasText:'Native health failure'}).waitFor()
    if(adapter==='opencode'){
      await page.getByRole('alert').filter({hasText:'Native health failure'}).waitFor()
      assert.equal(await page.locator('[data-attachment-row]').count(),0,'an unhealthy OpenCode entry is not offered for attachment')
    }
    assert.deepEqual(await mutations(), [{ action: 'attachment.add', id: adapter }, { action: 'attachment.remove', id: adapter }, { action: 'attachment.add', id: adapter }])
    assert.equal(await page.getByRole('button', { name: /启用 Agent|停用 Agent/ }).count(), 0)
    await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?unsupported`)
    await page.getByRole('button',{name:adapter==='opencode'?'重新查找':'查找本机安装',exact:true}).click()
    assert.equal(await page.evaluate(()=>(window as unknown as {requests:Array<{refreshEnvironment?:boolean}>}).requests.some(command=>command.refreshEnvironment===true)),false,'unsupported platforms keep ordinary discovery')
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

for (const version of ['0.85.1', '0.86.0', '0.84.0', undefined]) caseTest(`Pi Plugin lists declarations and discovered extensions as read-only resources (${version ?? 'no version'})`, { category: 'unit', reason: 'The production Pi adapter renders its native Plugin route in a real browser, preserving source identity, selection and search across navigation and refresh without issuing configuration writes.', timeout: 60_000 }, async () => {
  const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {createAgentUi} from './business/domain/agent-adapter-pi/src/client/ui/index.ts';
    const requests=[];window.requests=requests;let failed=location.search.includes('initial-failure'),gate;window.holdReads=()=>{gate=new Promise(resolve=>{window.releaseReads=()=>{gate=undefined;resolve()}})};
    const configuration={configRoot:'/fixture/.pi/agent',settingsPath:'/fixture/.pi/agent/settings.json',settingsPresent:true,customModelsPath:'/fixture/.pi/agent/models.json',customModelsPresent:false,models:[],hooks:[],configuredSkills:[],skillDirectories:[],theme:'dark',
      configuredExtensions:['C:/Shared extensions/code-review','/fixture/.pi/agent/extensions/session-tools.ts','/fixture/.pi/agent/extensions/session-tools.ts','C:/Shared extensions/notify.ts'],
      extensionFiles:['/fixture/.pi/agent/extensions/notify.ts','/fixture/.pi/agent/extensions/session-tools.ts']};
    window.emptyInventory=()=>{configuration.configuredExtensions=[];configuration.extensionFiles=[];delete configuration.theme;configuration.settingsPresent=false};
    window.failReads=()=>{failed=true};window.recoverReads=()=>{failed=false};window.manyExtensions=()=>{configuration.extensionFiles=Array.from({length:100},(_,i)=>"/fixture/extensions/group-"+i+"/notify.ts")};
    const context={call:async command=>{requests.push(command);if(command.action==='adapter.probe')return {provider:{detected:true,health:'healthy',version:${JSON.stringify(version) ?? 'undefined'}}};if(command.action==='attachment.list')return {attached:['pi'],removed:[]};if(command.action==='pi.config'){if(failed)throw Error('fixture Pi read failed');if(gate)await gate;return {configuration:structuredClone(configuration)}};throw Error('Unexpected '+command.action)},terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'local'}})};
    const [item]=await createAgentUi(context).loadInstances();window.pluginReason=item.categories.find(row=>row.category==='plugin').readOnlyReason;
    const controller=item.mountConfiguration(document.querySelector('main'),{signal:new AbortController().signal});controller.selectCategory('plugin');
  ` }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((request, response) => { response.setHeader('content-type', request.url === '/app.js' ? 'text/javascript' : 'text/html; charset=utf-8'); response.end(request.url === '/app.js' ? compiled.outputFiles[0].text : `<style>${uiCss}body{margin:0;padding:12px;box-sizing:border-box;font-family:var(--ui-font-family);font-size:var(--ui-font-size-body);background:var(--ui-color-bg);color:var(--ui-color-text)}main{height:900px;min-width:0;box-sizing:border-box}</style><main></main><script type="module" src="/app.js"></script>`) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000)
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message))
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    const view = page.locator('[data-pi-plugins]'), sidebar = view.locator('[data-pi-plugin-sidebar]'), detail = view.locator('[data-pi-plugin-detail]')
    await detail.getByRole('heading', { name: '扩展配置', exact: true }).waitFor()
    await assertLocatorInnerText(view.locator('[data-read-only]'), version === '0.84.0' ? '版本未验证' : '只读')
    assert.equal(await page.evaluate(() => (window as unknown as { pluginReason?: string }).pluginReason), version === '0.84.0' ? '版本未验证' : undefined)
    assert.equal(await view.locator('[data-pi-plugin-extensions] button').count(), 4, 'only equal path strings are merged')
    assert.equal(await sidebar.getByRole('button').filter({ hasText: 'notify.ts' }).count(), 2, 'equal names with distinct paths remain distinct')
    const session = sidebar.getByRole('button').filter({ hasText: 'session-tools.ts' })
    assert.equal(await session.count(), 1)
    await assertLocatorInnerText(session, /配置声明 · 目录扫描/)
    await session.click()
    assert.equal(await session.getAttribute('aria-current'), 'true')
    assert.equal(await session.evaluate(element => element === document.activeElement), true, 'selection preserves keyboard focus')
    assert.equal(await sidebar.getByRole('button', { name: '扩展配置', exact: true }).getAttribute('aria-current'), 'false')
    await assertLocatorInnerText(detail, /配置声明 · 目录扫描/)
    await assertLocatorInnerText(detail, /\/fixture\/\.pi\/agent\/extensions\/session-tools\.ts/)
    await sidebar.getByRole('button', { name: '主题', exact: true }).click()
    assert.equal(await detail.getByText('dark', { exact: true }).count(), 1)
    const notify = sidebar.getByRole('button').filter({ hasText: 'notify.ts' }).filter({ hasText: '目录扫描' })
    await notify.click()
    await page.getByRole('button', { name: 'Hook', exact: true }).click()
    assert.equal(await page.locator('[data-pi-plugins]').count(), 0)
    await page.getByRole('button', { name: 'Plugin', exact: true }).click()
    assert.equal(await detail.getByRole('heading', { name: 'notify.ts', exact: true }).count(), 1)
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await detail.getByRole('heading', { name: 'notify.ts', exact: true }).waitFor()
    const search = view.getByRole('searchbox', { name: '搜索扩展' })
    await search.fill('C:/Shared extensions/code-review')
    assert.equal(await view.locator('[data-pi-plugin-extensions] button').count(), 1)
    await page.getByRole('button', { name: 'Hook', exact: true }).click()
    await page.getByRole('button', { name: 'Plugin', exact: true }).click()
    assert.equal(await search.inputValue(), 'C:/Shared extensions/code-review')
    await search.fill('no-such-extension')
    assert.equal(await view.getByText('没有匹配的扩展', { exact: true }).count(), 1)
    assert.equal(await sidebar.getByRole('button', { name: '扩展配置', exact: true }).count(), 1)
    await search.fill('')
    for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width: 320, height: 900 })
      await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
      const picker=view.locator('[data-pi-plugin-picker]');await page.waitForFunction(()=>!(document.querySelector('[data-pi-plugin-picker]') as HTMLDetailsElement)?.open);await picker.locator('summary').click()
      await notify.click()
      assert.equal(await picker.evaluate(node=>(node as HTMLDetailsElement).open),false)
      const metrics = await detail.locator('dd').evaluateAll(elements => elements.map(element => ({ width: element.getBoundingClientRect().width, font: getComputedStyle(element).fontFamily, size: getComputedStyle(element).fontSize, text: element.textContent })))
      assert.equal(metrics.every(row => row.width > 0 && !row.font.includes('monospace') && row.size === '13px'), true)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      assert.equal(await detail.locator('[data-pi-plugin-facts]').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length), 2)
      await page.screenshot({path:'coverage/agent-ui-pi-plugin-'+theme+'-320.png'})
    }
    assert.equal(await view.locator('input:not([type=search]),textarea,[contenteditable=true]').count(), 0)
    assert.equal(await view.getByRole('button', { name: /保存|添加|删除|启用|停用/ }).count(), 0)
    await page.evaluate(() => (window as unknown as { holdReads(): void }).holdReads())
    await page.getByRole('button',{name:'读取配置',exact:true}).click()
    await page.locator('[data-summary-stale]').waitFor()
    await view.locator('[data-pi-plugin-picker]>summary').click()
    await search.fill('code-review')
    assert.equal(await view.locator('[data-pi-plugin-extensions] button').count(),1,'cached read-only list stays searchable while refreshing')
    await page.evaluate(() => (window as unknown as { releaseReads(): void }).releaseReads())
    await page.getByRole('button',{name:'读取配置',exact:true}).waitFor()
    await view.locator('[data-pi-plugin-picker]>summary').click();await search.fill('')
    await page.evaluate(() => (window as unknown as { manyExtensions(): void }).manyExtensions())
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await page.waitForFunction(()=>document.querySelectorAll('[data-pi-plugin-extensions] button').length===103)
    await view.locator('[data-pi-plugin-picker]>summary').click()
    assert.equal(await view.locator('[data-pi-plugin-extensions]').evaluate(node=>node.clientHeight<=360&&node.scrollHeight>node.clientHeight),true,'long inventories scroll inside the picker')
    const hints=await view.locator('[data-pi-plugin-path-hint]').allTextContents();assert.equal(new Set(hints).size,hints.length,'same-name paths are distinguishable')
    await view.locator('[data-pi-plugin-extensions] button').nth(50).click()
    assert.equal(await view.locator('[data-pi-plugin-picker]').evaluate(node=>(node as HTMLDetailsElement).open),false)
    await page.evaluate(() => (window as unknown as { emptyInventory(): void }).emptyInventory())
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await page.waitForFunction(()=>document.querySelectorAll('[data-pi-plugin-extensions] button').length===0)
    await view.locator('[data-pi-plugin-picker]>summary').click()
    await view.getByText('暂无扩展', { exact: true }).waitFor()
    assert.equal(await detail.getByRole('heading', { name: '扩展配置', exact: true }).count(), 1, 'removed selection returns to settings')
    assert.equal(await detail.getByText('未配置显式扩展', { exact: true }).count(), 1)
    assert.equal(await detail.getByText('未创建', { exact: true }).count(), 1)
    await sidebar.getByRole('button', { name: '主题', exact: true }).click()
    assert.equal(await detail.getByText('原生配置未指定', { exact: true }).count(), 1)
    await page.evaluate(() => (window as unknown as { failReads(): void }).failReads())
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await page.getByText('读取失败：fixture Pi read failed', { exact: true }).waitFor()
    assert.equal(await page.locator('[data-summary-error]').isVisible(),true)
    await assertLocatorInnerText(page.locator('[data-summary-stale]'), /^上次结果 · \d{4}-\d{2}-\d{2}T/)
    assert.equal(await detail.getByRole('heading',{name:'主题',exact:true}).isVisible(),true,'last successful data remains clearly marked')
    await page.screenshot({path:'coverage/agent-ui-pi-read-error-320.png'})
    await page.evaluate(() => (window as unknown as { recoverReads(): void }).recoverReads())
    await page.getByRole('button',{name:'重试读取',exact:true}).click()
    await page.waitForFunction(()=> (document.querySelector('[data-summary-error]') as HTMLElement)?.hidden)
    await assertLocatorInnerText(page.locator('[data-summary-stale]'), /^读取时间 · \d{4}-\d{2}-\d{2}T/)
    assert.deepEqual(await page.evaluate(() => (window as unknown as { requests: Array<{ action: string }> }).requests.filter(command => !['adapter.probe', 'attachment.list', 'pi.config'].includes(command.action))), [])
    await page.goto(page.url()+'?initial-failure')
    await page.getByRole('alert').getByText('读取失败：fixture Pi read failed',{exact:true}).waitFor()
    assert.equal(await page.locator('[data-summary-stale]').isVisible(),false,'initial failure has no cached facts')
    assert.equal(await page.locator('[data-pi-plugins]').count(),0,'initial failure is not presented as an empty inventory')
    await page.evaluate(() => (window as unknown as { recoverReads(): void }).recoverReads())
    await page.getByRole('button',{name:'重试读取',exact:true}).click()
    await page.locator('[data-pi-plugin-detail]').getByRole('heading',{name:'扩展配置',exact:true}).waitFor()
    assert.deepEqual(errors, [])
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
