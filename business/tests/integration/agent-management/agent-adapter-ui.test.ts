// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

async function fixture(invalidModule = false, controlled = false, background = false, multipleInstances = false, distinctDirectories = false, summaryLoadError = false, effectiveOwner: { adapterId: string; instanceId: string } | null = null) {
  let releaseBackground!:()=>void
  const gate=new Promise<void>(resolve=>{releaseBackground=resolve})
  let releaseSlow!: () => void
  const slow = new Promise<void>(resolve => { releaseSlow = resolve })
  let releaseRetry!: () => void
  const retryGate = new Promise<void>(resolve => { releaseRetry = resolve })
  const directories: Record<string, string> = {}
  const attachment = { removed: new Set<string>(), revision: 0 }
  const recentDirectories: Record<string, string[]> = {}
  let delayedDirectoryRead: Promise<void> | undefined
  let releaseDirectoryRead = () => {}
  const delayDirectoryRead = () => { delayedDirectoryRead = new Promise<void>(resolve => { releaseDirectoryRead = resolve }) }
  const requests: Array<Record<string, unknown>> = []
  const descriptors = ['alpha', 'beta', 'gamma', 'delta'].map(id => ({ id, name: `Native ${id}`, uiBundleId: `test-adapter-${id}` }))
  const compiled = await build({ stdin: { contents: "import {mount} from './business/foundation/agent-management/src/client/ui/index.ts';import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';mount(document.querySelector('main'),{observation:browserObservation,contributionId:'test',device:'local',preview:false,signal:new AbortController().signal,setDirty(dirty){document.body.dataset.dirty=String(dirty)},reportError(error){throw error}})", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const baseExtension = `export const version='fixture';export const agentUiApi=${invalidModule ? 99 : 1};
    export function createAgentUi(ctx){return {async loadInstances(){const inventory=await ctx.call({action:'inventory'});if(inventory.removed)return [];const {revision}=inventory;const {context:t}=await ctx.terminal({action:'terminal.list'});return (${multipleInstances ? '[inventory.id, inventory.id+"-secondary"]' : '[inventory.id]'}).map(id=>{const name=id===inventory.id?inventory.name:inventory.name+' secondary';return {id,name,kind:'native',state:'Ready',version:'1.0',path:'/fixture/'+id,identity:'fixture-device · fixture-user',facts:[{label:'Config root',value:'/fixture/'+id}],categories:['agent','model','skill','mcp','hook','plugin'].map(category=>({category,label:category==='mcp'?'MCP':category[0].toUpperCase()+category.slice(1),description:'Native '+category,count:1})),startup:{cwd:${distinctDirectories ? "'/fixture/default-'+id" : 't.cwd'},terminals:t.terminals,selectedTerminal:t.selectedTerminal,launchLabel:'Start '+name,hint:'Open the selected native instance',chooseDirectory:cwd=>ctx.terminal({action:'terminal.choose-directory',cwd}),async selectTerminal(terminal){await ctx.terminal({action:'terminal.select',terminal})},launch:input=>ctx.terminal({action:'terminal.launch',adapterId:id,instanceId:id,...input})},mountConfiguration(container,child){let dirty=false,category='agent';container.innerHTML='<textarea aria-label="Native file"></textarea><button>Save native file</button>';const input=container.querySelector('textarea');input.value='original '+id;input.addEventListener('input',()=>{dirty=true;child.setDirty(true)});container.querySelector('button').addEventListener('click',async()=>{await ctx.call({action:'save',id,content:input.value,category});dirty=false;child.setDirty(false)});return {setWorkingDirectory(cwd){container.dataset.configurationCwd=cwd},activate(){},selectCategory(value){category=value},hasDrafts:()=>dirty,isBusy:()=>false,getTargetLabel:()=>'/fixture/'+id,dispose(){container.replaceChildren()}}},mountMaintenance(container){container.dataset.revision=String(revision);const label=document.createElement('span'),remove=document.createElement('button'),note=document.createElement('p');label.textContent='Native maintenance '+id;remove.textContent='Fixture remove';remove.dataset.removalCard='';remove.onclick=()=>void ctx.call({action:'attachment.remove',id}).then(()=>{note.textContent='Removal sent'},error=>{note.textContent=error.message});container.append(label,remove,note);return()=>{document.body.dataset.maintenanceDisposed=String(Number(document.body.dataset.maintenanceDisposed??0)+1);container.replaceChildren()}}}})},mountAdoption(container,child,changed){const button=document.createElement('button');button.textContent='Explicitly adopt';button.addEventListener('click',async()=>{await ctx.call({action:'adopt'});changed()});container.append(button);return()=>container.replaceChildren()},dispose(){}}}`
  const extension = summaryLoadError
    ? baseExtension.replace('export function createAgentUi', 'function createBaseAgentUi') + `
export function createAgentUi(ctx){const base=createBaseAgentUi(ctx);return {...base,async loadInstances(){const rows=await base.loadInstances();for(const instance of rows){const model=instance.categories.find(row=>row.category==='model');model.loadError='summary failed once';delete model.count;instance.refreshSummary=async (updated,fresh)=>{if(!fresh)return;model.loading=true;delete model.loadError;updated();const result=await ctx.call({action:'retry-summary'});model.loading=false;model.count=result.count;model.description=result.description;updated()}}return rows}}}`
    : background
      ? baseExtension.replace('export function createAgentUi','function createBaseAgentUi')+`
export function createAgentUi(ctx){const base=createBaseAgentUi(ctx);let sequence=0;return {...base,async loadInstances(){const sequenceId=++sequence,rows=await base.loadInstances();for(const instance of rows)instance.refreshSummary=async updated=>{const result=await ctx.call({action:'background',sequence:sequenceId});instance.categories.find(row=>row.category==='model').description=result.description;updated();if(sequenceId===1)window.oldSummaries.push(instance.id)};return rows}}}`
      : baseExtension
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(compiled.outputFiles[0].text); return }
    if (req.url?.startsWith('/extensions/')) { res.setHeader('content-type', 'text/javascript'); res.end(extension); return }
    if (req.url === '/api/bundles/contributions') { res.end(JSON.stringify({ bundles: descriptors.map(d => ({ id: d.uiBundleId, version: 'fixture', module: `/extensions/${d.id}.js?r=authoritative` })) })); return }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html'); res.end(`<style>${uiCss}</style><main class="framework-root"></main><script type="module" src="/app.js"></script>`); return }
    let raw = ''; for await (const chunk of req) raw += chunk
    const command = JSON.parse(raw); requests.push(command)
    if (summaryLoadError && command.action==='adapter.call' && command.command.action==='retry-summary') { await retryGate; res.end(JSON.stringify({ result: { count: 3, description: 'recovered summary' } })); return }
    if (background && command.action==='adapter.call' && command.command.action==='background') {if(command.command.sequence===1)await gate;res.end(JSON.stringify({result:{description:'generation '+command.command.sequence}}));return}
    if (controlled && command.action === 'adapter.call' && command.adapterId === 'alpha') await slow
    if (controlled && command.action === 'adapter.call' && command.adapterId === 'gamma') {res.statusCode=500;res.end(JSON.stringify({error:'controlled failure'}));return}
    if (command.action === 'adapter.list') res.end(JSON.stringify({ result: { adapters: descriptors } }))
    else if (command.action === 'work.default.get') res.end(JSON.stringify({ result: { contractVersion: 1, owner: effectiveOwner, effectiveOwner, instances: [] } }))
    else if (command.action === 'working-directory.list') { const snapshot = JSON.stringify({ result: { directories, recentDirectories } }); const delay = delayedDirectoryRead; delayedDirectoryRead = undefined; if (delay) await delay; res.end(snapshot) }
    else if (command.action === 'working-directory.set') { const key = JSON.stringify([command.adapterId, command.instanceId]); directories[key] = command.cwd; recentDirectories[key] = [command.cwd, ...(recentDirectories[key] ?? []).filter(path => path !== command.cwd)].slice(0, 5); res.end(JSON.stringify({ result: { saved: true, directories, recentDirectories } })) }
    else if (command.action === 'adapter.call') { const adapter = descriptors.find(d => d.id === command.adapterId)!; res.end(JSON.stringify({ result: command.command.action === 'inventory' ? { id: adapter.id, name: adapter.name, removed: attachment.removed.has(adapter.id), revision: attachment.revision } : {} })) }
    else if (command.action === 'terminal.list') res.end(JSON.stringify({ result: { context: { cwd: '/fixture/work', terminals: [{ id: 'terminal', name: 'Terminal' }], selectedTerminal: 'terminal', mode: 'terminal', hostname: 'fixture-device', user: 'fixture-user' } } }))
    else if (command.action === 'terminal.choose-directory') res.end(JSON.stringify({ result: { cancelled: false, cwd: '/fixture/chosen' } }))
    else res.end(JSON.stringify({ result: { message: 'Native launch requested' } }))
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 2560, height: 1440 } }); page.setDefaultTimeout(5000)
  const close = async () => { releaseSlow(); releaseBackground(); releaseRetry(); releaseDirectoryRead(); await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    const initialTitle = invalidModule
      ? /Native alpha 界面扩展契约不匹配/
      : controlled
        ? 'Native beta 1.0'
        : effectiveOwner
          ? `Native ${effectiveOwner.adapterId} 1.0`
          : 'Native alpha 1.0'
    await page.getByText(initialTitle, { exact: !invalidModule }).first().waitFor()
  } catch (error) {
    await close()
    throw error
  }
  return { page, requests, attachment, releaseBackground, releaseSlow, releaseRetry, delayDirectoryRead, releaseDirectoryRead: () => releaseDirectoryRead(), close }
}

caseTest('Adapter UI modules share identity, startup and six configuration entries without implicit mutations', { category: 'unit', reason: 'Real browser loads four separately served extension URLs and verifies common structure and explicit shared terminal requests.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    for (const id of ['alpha', 'beta', 'gamma', 'delta']) {
      await f.page.locator('[data-all]').click()
      await f.page.locator('[data-results] button').filter({ hasText: `Native ${id}` }).click()
      await assertLocatorInnerText(f.page.locator('[data-title]'), `Native ${id} 1.0`)
      assert.equal(await f.page.locator('[data-config-entry]').count(), 6)
      assert.deepEqual(await f.page.locator('[data-config-entry]').evaluateAll(items => items.map(item => item.getAttribute('data-config-entry'))), ['agent', 'model', 'skill', 'mcp', 'hook', 'plugin'])
      assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/work')
      assert.equal(await f.page.getByLabel('终端', { exact: true }).inputValue(), 'terminal')
    }
    const startupLayout = await f.page.evaluate(() => {
      const terminalField = document.querySelector('[data-terminal-field]')!.getBoundingClientRect()
      const terminalSelect = document.querySelector('[data-terminal]')!.getBoundingClientRect()
      const terminalLabel = document.querySelector('[data-terminal-field] .ui-chip-k')!.getBoundingClientRect()
      const start = document.querySelector('[data-start]')!.getBoundingClientRect()
      return {
        sameRow: Math.abs((terminalField.y + terminalField.height / 2) - (start.y + start.height / 2)) < 4,
        toRight: start.x > terminalField.x,
        labelInline: Math.abs((terminalLabel.y + terminalLabel.height / 2) - (terminalSelect.y + terminalSelect.height / 2)) < 4,
        selectFlushRight: terminalField.right - terminalSelect.right <= 12,
        compactWidth: terminalField.width < 220,
      }
    })
    assert.deepEqual(startupLayout, { sameRow: true, toRight: true, labelInline: true, selectFlushRight: true, compactWidth: true })
    assert.equal(await f.page.getByLabel('终端', { exact: true }).isVisible(), true)
    assert.deepEqual(await f.page.getByLabel('终端', { exact: true }).locator('option').allTextContents(), ['Terminal'])
    assert.equal(await f.page.locator('[data-start]').isEnabled(), true)
    assert.deepEqual(f.requests.filter(item => item.action === 'terminal.launch' || (item.command as { action?: string })?.action === 'adopt'), [])
    await f.page.getByLabel('工作目录', { exact: true }).fill('/fixture/typed')
    await f.page.getByRole('button', { name: '选择工作目录', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-cwd]') as HTMLInputElement)?.value === '/fixture/chosen')
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/chosen')
    assert.deepEqual(f.requests.find(item => item.action === 'terminal.choose-directory'), { action: 'terminal.choose-directory', cwd: '/fixture/typed' })
    await f.page.getByRole('button', { name: 'Start Native delta', exact: true }).click()
    await f.page.getByText('Native launch requested', { exact: true }).waitFor()
    assert.deepEqual(f.requests.find(item => item.action === 'terminal.launch'), { action: 'terminal.launch', adapterId: 'delta', instanceId: 'delta', cwd: '/fixture/chosen', terminal: 'terminal' })
    await f.page.setViewportSize({ width: 420, height: 800 })
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    const narrowTerminalLayout = await f.page.evaluate(() => {
      const terminalField = document.querySelector('[data-terminal-field]')!.getBoundingClientRect()
      const terminalSelect = document.querySelector('[data-terminal]')!.getBoundingClientRect()
      const terminalLabel = document.querySelector('[data-terminal-field] .ui-chip-k')!.getBoundingClientRect()
      return {
        labelInline: Math.abs((terminalLabel.y + terminalLabel.height / 2) - (terminalSelect.y + terminalSelect.height / 2)) < 4,
        selectFlushRight: terminalField.right - terminalSelect.right <= 12,
      }
    })
    assert.deepEqual(narrowTerminalLayout, { labelInline: true, selectFlushRight: true })
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByText('Native maintenance delta', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-facts]').isVisible(), false)
    await f.page.getByText('实例信息', { exact: true }).click()
    await assertLocatorInnerText(f.page.locator('[data-maintenance-facts]'), 'Config root：/fixture/delta')
    assert.equal(await f.page.evaluate(() => {
      const panel = document.querySelector('[data-maintenance-panel]')!
      const card = panel.querySelector('[data-instance-details]')!, removal = panel.querySelector('[data-removal-card]')!
      return Boolean(card.compareDocumentPosition(removal) & Node.DOCUMENT_POSITION_FOLLOWING)
    }), true)
  } finally { await f.close() }
})

caseTest('Common adapter modal preserves frozen draft ownership on close, refresh and attempted instance switches', { category: 'unit', reason: 'Controlled adapter editor retains its mounted draft through generic modal lifecycle and inventory refresh while mutation remains bound to its owning adapter.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '管理 Agent 配置', exact: true }).click()
    await f.page.getByLabel('Native file', { exact: true }).fill('unsaved native draft')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(), true)
    await f.page.getByRole('button', { name: '保留草稿并关闭', exact: true }).click()
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native beta' }).click()
    await assertLocatorInnerText(f.page.locator('[data-title]'), 'Native alpha 1.0')
    await f.page.locator('[data-all]').click()
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    assert.equal(await f.page.getByLabel('Native file', { exact: true }).inputValue(), 'unsaved native draft')
    assert.equal(await f.page.locator('[data-config-header] h2').getAttribute('title'), '/fixture/alpha')
    await f.page.getByRole('button', { name: 'Save native file', exact: true }).click()
    await f.page.waitForFunction(() => document.body.dataset.dirty === 'false')
    const save = f.requests.find(item => (item.command as { action?: string })?.action === 'save')!
    assert.deepEqual(save, { action: 'adapter.call', adapterId: 'alpha', command: { action: 'save', id: 'alpha', content: 'unsaved native draft', category: 'model' } })
    await f.page.keyboard.press('Escape')
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(), false)
  } finally { await f.close() }
})

caseTest('Bulk configuration discard includes retained drafts in a different native tool',{category:'unit',reason:'Closing from a clean editor must still account for hidden tool drafts; discard remounts their original state without save calls.',timeout:30000},async()=>{
  const f=await fixture()
  const switchTo=async(name:string)=>{
    await f.page.getByLabel('切换配置的 Agent 工具',{exact:true}).click()
    await f.page.locator('[data-config-tool-list]').getByRole('button',{name,exact:true}).click()
  }
  try{
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.getByLabel('Native file',{exact:true}).filter({visible:true}).fill('Hidden alpha draft')
    await switchTo('Native beta')
    assert.equal(await f.page.getByLabel('Native file',{exact:true}).filter({visible:true}).inputValue(),'original beta')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    const dialog=f.page.getByRole('dialog',{name:'有未保存的草稿',exact:true})
    await dialog.waitFor()
    await dialog.getByRole('button',{name:'放弃所有修改并关闭',exact:true}).click()
    assert.equal(await f.page.locator('body').getAttribute('data-dirty'),'false')
    assert.equal(f.requests.some(row=>(row.command as {action?:string})?.action==='save'),false)
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await switchTo('Native alpha')
    assert.equal(await f.page.getByLabel('Native file',{exact:true}).filter({visible:true}).inputValue(),'original alpha')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),false)
  }finally{await f.close()}
})

caseTest('Unsupported adapter UI modules fail explicitly before native inventory or mutation', { category: 'unit', reason: 'An incompatible dynamically served module cannot be replaced by a hardcoded tool UI or execute native commands.', timeout: 60_000 }, async () => {
  const f = await fixture(true)
  try {
    await assertLocatorInnerText(f.page.locator('[data-status]'), /Native alpha 界面扩展契约不匹配/)
    assert.deepEqual(f.requests.filter(item => item.action === 'adapter.call' || String(item.action).startsWith('terminal.')), [])
  } finally { await f.close() }
})

caseTest('Configuration title switches native tools while keeping drafts bound to their original owner', { category: 'unit', reason: 'Real browser switches modal tool selection and saves retained drafts through their owning adapters.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    await f.page.locator('[data-config-body] section:not([hidden])').getByLabel('Native file', { exact: true }).fill('alpha model draft')
    const picker = f.page.getByLabel('切换配置的 Agent 工具', { exact: true })
    await picker.click()
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name: 'Native beta', exact: true }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-title]')?.textContent === 'Native beta 1.0')
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(), true)
    assert.equal(await f.page.locator('[data-config-body] section:not([hidden])').getByLabel('Native file', { exact: true }).inputValue(), 'original beta')
    await picker.click()
    assert.equal(await f.page.locator('[data-config-tool-list]').isVisible(), true)
    await f.page.locator('[data-config-owner]').click()
    assert.equal(await f.page.locator('[data-config-tool-list]').isVisible(), false, 'clicking elsewhere in the dialog closes the tool dropdown')
    await f.page.locator('[data-config-body] section:not([hidden])').getByLabel('Native file', { exact: true }).fill('beta model draft')
    await picker.click()
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name: 'Native alpha', exact: true }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-title]')?.textContent === 'Native alpha 1.0')
    assert.equal(await f.page.locator('[data-config-body] section:not([hidden])').getByLabel('Native file', { exact: true }).inputValue(), 'alpha model draft')
    await f.page.getByRole('button', { name: 'Save native file', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-config-body] section:not([hidden]) textarea') as HTMLTextAreaElement | null)?.value === 'alpha model draft')
    await picker.click()
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name: 'Native beta', exact: true }).click()
    await f.page.waitForFunction(() => document.querySelector('[data-title]')?.textContent === 'Native beta 1.0')
    assert.equal(await f.page.locator('[data-config-body] section:not([hidden])').getByLabel('Native file', { exact: true }).inputValue(), 'beta model draft')
    await f.page.getByRole('button', { name: 'Save native file', exact: true }).click()
    await f.page.waitForFunction(() => document.body.dataset.dirty === 'false')
    assert.deepEqual(f.requests.filter(item => (item.command as { action?: string })?.action === 'save'), [
      { action: 'adapter.call', adapterId: 'alpha', command: { action: 'save', id: 'alpha', content: 'alpha model draft', category: 'model' } },
      { action: 'adapter.call', adapterId: 'beta', command: { action: 'save', id: 'beta', content: 'beta model draft', category: 'model' } },
    ])
  } finally { await f.close() }
})

caseTest('Slow and failed adapters do not block independent first paint or replace the user selection', {category:'unit',reason:'Real common UI with delayed first adapter and failed third adapter proves incremental first paint, stable registration order and failure visibility.',timeout:30000},async()=>{
  const f=await fixture(false,true)
  try {
    await f.page.locator('[data-title]').filter({hasText:'Native beta'}).waitFor()
    await assertLocatorInnerText(f.page.locator('[data-title]'), 'Native beta 1.0')
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({hasText:'Native delta'}).click()
    await f.page.getByRole('button',{name:'检查状态',exact:true}).waitFor({state:'visible'})
    f.releaseSlow()
    await f.page.waitForFunction(()=>!document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await assertLocatorInnerText(f.page.locator('[data-title]'), 'Native delta 1.0')
    await assertLocatorInnerText(f.page.locator('[data-status]'), /^Native gamma 读取失败：controlled failure（诊断 ID：[0-9a-f]{32}）$/)
    await f.page.locator('[data-all]').click()
    assert.deepEqual(await f.page.locator('[data-results] strong').allTextContents(),['Native alpha 1.0 · 可用','Native beta 1.0 · 可用','Native delta 1.0 · 可用'])
  } finally {await f.close()}
})

caseTest('A late background summary cannot overwrite an explicitly refreshed instance', {category:'unit',reason:'Controlled native summary crosses two inventory generations; actual common UI must ignore its old callback and retain the latest overview.',timeout:30000},async()=>{
  const f=await fixture(false,false,true)
  try{
    await f.page.waitForFunction(()=>!document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    await f.page.getByRole('button',{name:'管理 Model 配置',exact:true}).getByText('generation 2',{exact:true}).waitFor()
    await f.page.evaluate(() => { (window as any).oldSummaries = [] })
    f.releaseBackground()
    await f.page.waitForFunction(() => (window as any).oldSummaries.includes('alpha'))
    await assertLocatorInnerText(f.page.getByRole('button',{name:'管理 Model 配置',exact:true}), /generation 2/)
  }finally{f.releaseBackground();await f.close()}
})

caseTest('Working directories survive remount and remain independent per Agent instance', { category: 'unit', reason: 'Browser reload and instance switches verify client preference restoration instead of the terminal Home default.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByLabel('工作目录', { exact: true }).fill('/fixture/project-alpha')
    await f.page.getByLabel('工作目录', { exact: true }).press('Tab')
    await f.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await f.page.reload()
    await f.page.getByText('Native alpha 1.0', { exact: true }).first().waitFor()
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/project-alpha')
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native beta' }).click()
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/work')
    await f.page.getByLabel('工作目录', { exact: true }).fill('/fixture/project-beta')
    await f.page.getByLabel('工作目录', { exact: true }).press('Tab')
    await f.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native alpha' }).click()
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/project-alpha')
    await f.page.reload()
    await f.page.getByText('Native alpha 1.0', { exact: true }).first().waitFor()
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native beta' }).click()
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/fixture/project-beta')
  } finally { await f.close() }
})

caseTest('Recent directory choices preserve the compact default launch flow', { category: 'unit', reason: 'Actual common UI retains the default directory and adapter launch label while remembering explicit directory choices and exposing terminal settings on demand.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await assertLocatorInnerText(f.page.locator('[data-start]'), 'Start Native alpha')
    assert.equal(await f.page.locator('[data-start]').isEnabled(), true)
    assert.equal(await f.page.locator('[data-recent-field]').isVisible(), false)
    assert.equal(f.requests.some(item => item.action === 'working-directory.set'), false)
    await f.page.getByRole('button', { name: '选择工作目录', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-cwd]') as HTMLInputElement).value === '/fixture/chosen')
    assert.equal(await f.page.locator('[data-recent-field]').isVisible(), false)
    await f.page.getByLabel('工作目录', { exact: true }).fill('/fixture/second-project')
    await f.page.getByLabel('工作目录', { exact: true }).press('Tab')
    await f.page.locator('[data-recent-field]').waitFor()
    await f.page.reload()
    await f.page.locator('[data-recent-field]').waitFor()
    assert.deepEqual(await f.page.locator('[data-recent] option').allTextContents(), ['选择最近目录…', '/fixture/second-project', '/fixture/chosen'])
    await f.page.getByLabel('最近目录', { exact: true }).selectOption('/fixture/chosen')
    await f.page.waitForFunction(() => (document.querySelector('[data-cwd]') as HTMLInputElement).value === '/fixture/chosen')
    await f.page.getByLabel('终端', { exact: true }).focus()
    await f.page.keyboard.press('Tab')
    assert.equal(await f.page.getByLabel('终端', { exact: true }).isVisible(), true)
    assert.equal(f.requests.some(item => item.action === 'terminal.launch'), false)
  } finally { await f.close() }
})

caseTest('A stale preference refresh cannot replace recent directories saved while it was loading', { category: 'unit', reason: 'Delayed read snapshot crosses an acknowledged project change and must not discard new recent history.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '选择工作目录', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-cwd]') as HTMLInputElement).value === '/fixture/chosen')
    f.delayDirectoryRead()
    const reading = f.page.waitForRequest(request => request.postData()?.includes('working-directory.list') === true)
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await reading
    await f.page.getByLabel('工作目录', { exact: true }).fill('/fixture/new-project')
    await f.page.getByLabel('工作目录', { exact: true }).press('Tab')
    await f.page.locator('[data-recent-field]').waitFor()
    f.releaseDirectoryRead()
    await f.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    assert.equal(await f.page.locator('[data-cwd]').inputValue(), '/fixture/new-project')
    assert.deepEqual(await f.page.locator('[data-recent] option').allTextContents(), ['选择最近目录…', '/fixture/new-project', '/fixture/chosen'])
  } finally { await f.close() }
})

caseTest('Maintenance panels discard removed instances and use fresh closures after reattachment', { category: 'unit', reason: 'The real management page loads changing adapter inventories and proves maintenance disposal plus refreshed identity binding without native side effects.', timeout: 60_000 }, async () => {
  const f = await fixture()
  const refresh = async () => {
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')!.disabled && !document.querySelector('[data-status]')!.textContent)
  }
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    assert.equal(await f.page.locator('[data-maintenance-panel]>section:not([hidden])').getAttribute('data-revision'), '0')
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    f.attachment.revision = 1
    await refresh()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    assert.equal(await f.page.locator('[data-maintenance-panel]>section:not([hidden])').getAttribute('data-revision'), '1')
    assert.equal(await f.page.locator('body').getAttribute('data-maintenance-disposed'), '1')
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    f.attachment.removed.add('alpha')
    await refresh()
    assert.equal(await f.page.locator('[data-maintenance-panel]>section').count(), 0)
    assert.equal(await f.page.locator('body').getAttribute('data-maintenance-disposed'), '2')
    f.attachment.removed.delete('alpha'); f.attachment.revision = 2
    await refresh()
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native alpha' }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByText('Native maintenance alpha', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-panel]>section:not([hidden])').getAttribute('data-revision'), '2')
  } finally { await f.close() }
})

caseTest('Removing an instance with retained configuration drafts stops before the adapter mutation', { category: 'unit', reason: 'The management broker retains configuration drafts and rejects removal before sending an adapter request, then permits it after the draft is saved.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    await f.page.getByLabel('Native file', { exact: true }).fill('retained draft')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    await f.page.getByRole('button', { name: '保留草稿并关闭', exact: true }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: 'Fixture remove', exact: true }).click()
    await f.page.getByText('此实例有未保存的配置草稿，请先处理草稿，再从 Teams 移除', { exact: true }).waitFor()
    assert.equal(f.requests.some(row => (row.command as { action?: string })?.action === 'attachment.remove'), false)
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    assert.equal(await f.page.getByLabel('Native file', { exact: true }).inputValue(), 'retained draft')
    await f.page.getByRole('button', { name: 'Save native file', exact: true }).click()
    await f.page.waitForFunction(() => document.body.dataset.dirty === 'false')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: 'Fixture remove', exact: true }).click()
    await f.page.getByText('Removal sent', { exact: true }).waitFor()
    assert.deepEqual(f.requests.filter(row => (row.command as { action?: string })?.action === 'attachment.remove'), [{ action: 'adapter.call', adapterId: 'alpha', command: { action: 'attachment.remove', id: 'alpha' } }])
  } finally { await f.close() }
})

for (const multipleInstances of [false, true]) caseTest(`Configuration cwd follows ${multipleInstances ? 'same-adapter instances' : 'different tools'} through repeated modal switches`, { category: 'unit', reason: 'Real common UI passes each selected instance directory to its controller, including uncommitted input and an already mounted editor.', timeout: 60_000 }, async () => {
  const f = await fixture(false, false, false, multipleInstances, true)
  const target = multipleInstances ? 'Native alpha secondary' : 'Native beta'
  const cwd = f.page.getByLabel('工作目录', { exact: true })
  const active = f.page.locator('[data-config-body] section:not([hidden])')
  const switchTo = async (name: string) => {
    await f.page.getByLabel('切换配置的 Agent 工具', { exact: true }).click()
    await f.page.locator('[data-config-tool-list]').getByRole('button', { name, exact: true }).click()
    await f.page.waitForFunction(name => document.querySelector('[data-title]')?.textContent === name+' 1.0', name)
  }
  try {
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    assert.equal(await active.getAttribute('data-configuration-cwd'), '/fixture/default-alpha')
    await switchTo(target)
    assert.equal(await active.getAttribute('data-configuration-cwd'), multipleInstances ? '/fixture/default-alpha-secondary' : '/fixture/default-beta')
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()
    await cwd.evaluate(input => { (input as HTMLInputElement).value = '/fixture/project-B'; input.dispatchEvent(new Event('input', { bubbles: true })) })
    await f.page.locator('[data-all]').click()
    await f.page.locator('[data-results] button').filter({ hasText: 'Native alpha 1.0 ·' }).click()
    await cwd.evaluate(input => { (input as HTMLInputElement).value = '/fixture/project-A'; input.dispatchEvent(new Event('input', { bubbles: true })) })
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    assert.equal(await active.getAttribute('data-configuration-cwd'), '/fixture/project-A')
    for (const [name, directory] of [[target, '/fixture/project-B'], ['Native alpha', '/fixture/project-A'], [target, '/fixture/project-B']]) {
      await switchTo(name)
      assert.equal(await active.getAttribute('data-configuration-cwd'), directory)
      assert.equal(await cwd.inputValue(), directory)
    }
    assert.deepEqual(f.requests.filter(item => item.action === 'working-directory.set'), [], 'input drafts have not been persisted')
  } finally { await f.close() }
})

caseTest('Retrying a failed configuration summary card does not block instance management or recreate card DOM nodes', {
  category: 'unit',
  reason: 'Clicking a loadError card must refresh summaries without locking global operationPending (which previously swallowed top-bar Instance Management clicks) and update config cards in place without detaching DOM nodes.',
  timeout: 60_000,
}, async () => {
  const f = await fixture(false, false, false, false, false, true)
  try {
    const modelCard = f.page.locator('[data-config-entry="model"]')
    await modelCard.waitFor()
    assert.equal(await modelCard.getAttribute('data-load-error'), 'true')
    await assertLocatorInnerText(modelCard, /读取失败 →/)
    await modelCard.evaluate(node => { (node as HTMLElement).dataset.stableNode = 'kept' })
    const retryRequest = f.page.waitForRequest(req => req.postData()?.includes('"action":"retry-summary"') === true)
    await modelCard.click()
    await retryRequest
    await f.page.waitForFunction(() => document.querySelector('[data-config-entry="model"]')?.getAttribute('aria-busy') === 'true')
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByText('Native maintenance alpha', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-dialog]').isVisible(), true)
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    f.releaseRetry()
    await f.page.waitForFunction(() => document.querySelector('[data-config-entry="model"]')?.getAttribute('aria-busy') === 'false')
    assert.equal(await modelCard.getAttribute('data-load-error'), 'false')
    await assertLocatorInnerText(modelCard, /recovered summary/)
    await assertLocatorInnerText(modelCard, /3 项 →/)
    assert.equal(await modelCard.getAttribute('data-stable-node'), 'kept', 'summary updates must reuse existing card DOM nodes in place')
  } finally { await f.close() }
})

caseTest('Configuration modal closes on backdrop click when clean and protects unsaved drafts', {
  category: 'unit',
  reason: 'Clicking outside the configuration dialog closes cleanly while clicking inside keeps it open, and unsaved drafts still route through the draft confirmation guard.',
  timeout: 60_000,
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '管理 Agent 配置', exact: true }).click()
    const dialog = f.page.locator('[data-config-dialog]')
    await dialog.waitFor()
    const box = (await dialog.boundingBox())!
    assert.ok(box && box.x >= 4 && box.y >= 4, 'dialog leaves visible backdrop margin')
    await f.page.mouse.click(box.x + box.width / 2, box.y + 12)
    assert.equal(await dialog.isVisible(), true)
    await f.page.mouse.click(2, 2)
    assert.equal(await dialog.isVisible(), false)
    await f.page.getByRole('button', { name: '管理 Agent 配置', exact: true }).click()
    await dialog.waitFor()
    await f.page.getByLabel('Native file', { exact: true }).fill('unsaved backdrop draft')
    await f.page.mouse.click(2, 2)
    const draftGuard = f.page.getByRole('dialog', { name: '有未保存的草稿', exact: true })
    await draftGuard.waitFor()
    await draftGuard.getByRole('button', { name: '放弃所有修改并关闭', exact: true }).click()
    assert.equal(await dialog.isVisible(), false)
  } finally { await f.close() }
})

caseTest('Initial selection prefers global default work tool and pointer interaction prevents late adapter hijack', {
  category: 'unit',
  reason: 'Verifies that warm initial load lands on effectiveOwner, slow earlier adapters do not override an effectiveOwner selection, and interacting with the detail panel locks selection before a slow default adapter finishes.',
  timeout: 60_000,
}, async () => {
  const defaultFixture = await fixture(false, false, false, false, false, false, { adapterId: 'beta', instanceId: 'beta' })
  try {
    await defaultFixture.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await assertLocatorInnerText(defaultFixture.page.locator('[data-title]'), 'Native beta 1.0')
  } finally { await defaultFixture.close() }

  const slowWithDefaultBeta = await fixture(false, true, false, false, false, false, { adapterId: 'beta', instanceId: 'beta' })
  try {
    await slowWithDefaultBeta.page.locator('[data-title]').filter({ hasText: 'Native beta' }).waitFor()
    slowWithDefaultBeta.releaseSlow()
    await slowWithDefaultBeta.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await assertLocatorInnerText(slowWithDefaultBeta.page.locator('[data-title]'), 'Native beta 1.0')
  } finally { await slowWithDefaultBeta.close() }

  const slowWithPointerLock = await fixture(false, true, false, false, false, false, { adapterId: 'alpha', instanceId: 'alpha' })
  try {
    await slowWithPointerLock.page.locator('[data-title]').filter({ hasText: 'Native beta' }).waitFor()
    await slowWithPointerLock.page.locator('[data-title]').dispatchEvent('pointerdown')
    slowWithPointerLock.releaseSlow()
    await slowWithPointerLock.page.waitForFunction(() => !document.querySelector('[data-refresh]')?.hasAttribute('disabled'))
    await assertLocatorInnerText(slowWithPointerLock.page.locator('[data-title]'), 'Native beta 1.0')
  } finally { await slowWithPointerLock.close() }
})
