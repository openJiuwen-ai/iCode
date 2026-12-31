// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolveOperationOwner } from '../../../domain/agent-adapter-icode/src/client/installation-path.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorAttribute, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { UpdateCheck } from '../../../domain/agent-adapter-icode/src/client/ui/update-check.js'
import type { ChrysRuntimeStatus } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'

caseTest('Only equivalent absolute Windows paths share an iCode installation', {
  category: 'unit', reason: 'Only the host maps historical task paths to a unique installation. Relative aliases and ambiguous matches stay unassigned.',
}, () => {
  const owner = (installationEntry: string | undefined, entries: string[], platform: NodeJS.Platform = 'win32') =>
    resolveOperationOwner({ id: 'history', state: 'finished', result: 'failed', toVersion: '1.0.0', installationEntry, startedAt: '2026-12-01' }, entries.map(entry => ({ entry })), platform)
  const entry = String.raw`C:\Tools\bin\icode.exe`
  const unc = String.raw`\\host\share\bin\icode.exe`
  assert.equal(owner('c:/tools/./tmp/../BIN/icode.exe', [entry]), entry)
  assert.equal(owner('//Host/Share/bin/icode.exe', [unc]), unc)
  for (const other of ['bin/icode.exe', 'C:bin/icode.exe', 'D:/Tools/bin/icode.exe']) assert.equal(owner(other, [entry]), other)
  for (const platform of ['linux', 'darwin'] as const) assert.equal(owner('/opt/A/icode', ['/opt/a/icode'], platform), '/opt/A/icode')
  const ambiguous = [entry, entry.toLowerCase()]
  assert.equal(owner('C:/TOOLS/BIN/icode.exe', ambiguous), 'C:/TOOLS/BIN/icode.exe')
  assert.equal(owner(entry, ambiguous), entry)
  assert.equal(owner(undefined, [entry]), undefined)
  const migration = { id: 'migration', state: 'installing' as const, step: 'verify' as const, toVersion: '1.1.0', startedAt: '2026-12-01', installationEntry: '/old', resultEntry: '/new' }
  assert.equal(resolveOperationOwner(migration, [{ entry: '/old' }], 'linux'), '/old')
  assert.equal(resolveOperationOwner(migration, [{ entry: '/old' }, { entry: '/new' }], 'linux'), '/new')
  const interrupted = { ...migration, previousMethod: 'uv' as const, resultEntry: '/old' }
  const target = { entry: '/new', identity: { directory: 'dir', launcher: null } }
  assert.equal(resolveOperationOwner({ ...interrupted, recoveryTarget: target }, [{ entry: '/new' }], 'linux'), '/old')
  const published = { ...target, identity: { ...target.identity, launcher: 'launcher' } }
  assert.equal(resolveOperationOwner({ ...interrupted, recoveryTarget: published }, [{ entry: '/new' }], 'linux'), '/new')
  assert.equal(resolveOperationOwner({ ...interrupted, recoveryTarget: published }, [{ entry: '/old' }], 'linux'), '/old')
})

caseTest('Update failures stay scoped to missing installation records despite browser and backend clock differences', { category: 'unit', reason: 'Missing entries still have distinct recorded paths, and an unchanged backend timestamp cannot supersede a later transport failure merely because the backend clock is ahead.' }, async () => {
  const status: ChrysRuntimeStatus = { installed: false, versionKnown: false, platform: 'linux-x86_64', discovery: { state: 'none', installations: [], selected: '/missing/a' }, maintenance: { state: 'failed', error: 'old timeout', checkedAt: '2099-01-01T00:00:00Z' } }
  const updates = new UpdateCheck(async () => { throw new Error('HTTP 503 injected before backend') }, () => {})
  try {
    await updates.check(status)
    assert.match(updates.view(status).maintenance!.error!, /HTTP 503 injected/)
    const other = { ...status, discovery: { ...status.discovery!, selected: '/missing/b' } }
    assert.equal(updates.view(other).maintenance!.error, 'old timeout')
    const newer: ChrysRuntimeStatus = { ...status, maintenance: { state: 'idle', checkedAt: '2100-01-01T00:00:00Z' } }
    assert.equal(updates.view(newer).maintenance!.state, 'idle', 'a genuinely newer backend check supersedes the UI failure')
  } finally { updates.dispose() }
})

caseTest('Update entry and maintenance share the latest failure, retry result and installation identity', { category: 'unit', reason: 'The actual adapter and maintenance view share injected backend timeout and pre-backend HTTP 503 failures; controlled late replies verify instance isolation without changing installation tasks.', timeout: 30_000 }, async () => {
  const script = `import {createAgentUi} from './business/domain/agent-adapter-icode/src/client/ui/index.ts';import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
    const requests=[],operation={id:'previous',state: 'finished', result: 'completed',cleanupComplete:true,installationEffect:'target-verified',installationEntry:'/fixture/a',actualVersion:'0.38.0',toVersion:'0.38.0',startedAt:'2026-01-01'};
    const state=entry=>({installed:true,versionKnown:true,version:'0.38.0',platform:'linux-x86_64',operation,maintenance:{state:'idle'},launch:{mode:'terminal',hostname:'test',user:'test',cwd:'/fixture'},discovery:{state:'single',selected:entry,installations:[{entry,target:entry,method:'pyapp',version:'0.38.0',owner:'test',paths:{config:{confidence:'unknown'}}}]}});
    let backend=state('/fixture/a'),mode='timeout',instance,close,finish,holdCatalog=false,finishCatalog,inventoryRefreshes=0;const clone=value=>structuredClone(value);
    const ctx={signal:new AbortController().signal,setDirty(){},reportError(error){throw error},changed(){inventoryRefreshes++},terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'terminal',hostname:'test',user:'test'}}),
      call:async command=>{requests.push(command.action);if(command.action==='status')return {status:clone(backend)};if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};
        if(command.action==='operation-current')return {operation:clone(operation),active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};
        if(command.action==='check-update'){
          if(mode==='503')throw Error('HTTP 503 injected before backend');
          if(mode==='hold'){await new Promise(resolve=>{finish=resolve});throw Error('HTTP 503 late A');}
          backend.maintenance=mode==='timeout'?{state:'failed',error:'business call exceeded its 10000ms budget',checkedAt:new Date().toISOString()}:{state:'idle',availableVersion:'0.39.0',checkedAt:new Date().toISOString()};return {status:clone(backend)};
        }
        if(command.action==='catalog'){if(holdCatalog){holdCatalog=false;await new Promise(resolve=>{finishCatalog=resolve;requests.push('catalog-held')});requests.push('catalog-released')};return {releases:[{version:backend.discovery.selected==='/fixture/b'?'0.40.0':'0.39.0',publishedAt:'2026-01-01',artifacts:[{id:(backend.discovery.selected==='/fixture/b'?'0.40.0':'0.39.0')+':linux-x86_64',platform:'linux-x86_64',fileName:'icode.tar.gz',sha256:'a'.repeat(64),size:1,url:'https://archive.example/icode.tar.gz'}]}]}};throw Error(command.action)}};
    const adapter=createAgentUi(ctx),paint=()=>{document.querySelector('[data-entry]').textContent=instance.updateLabel??'检查更新'};
    const read=async fresh=>{[instance]=await adapter.loadInstances({fresh});paint();await instance.refreshSummary(paint)};
    const open=()=>{close?.();close=instance.mountMaintenance(document.querySelector('main'),{observation:browserObservation,contributionId:'fixture',device:'local',preview:false,signal:new AbortController().signal,setDirty(){},reportError(error){throw error}})};
    document.querySelector('[data-entry]').onclick=open;
    Object.assign(window,{requests,read,open,backend:()=>clone(backend),inventoryRefreshes:()=>inventoryRefreshes,mode:value=>{mode=value},finish:()=>finish(),holdCatalog:()=>{holdCatalog=true},finishCatalog:()=>finishCatalog(),switch:async()=>{backend=state('/fixture/b');backend.maintenance={state:'idle',availableVersion:'0.40.0',checkedAt:new Date().toISOString()};await read(false);open()}});await read(false);`
  const bundle=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm',define:{BUNDLE_VERSION:'"fixture"'}})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<button data-entry></button><main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try {
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    await page.locator('[data-entry]').filter({hasText:'检查更新失败'}).waitFor();await page.locator('[data-entry]').click()
    await page.locator('[data-catalog-error]').filter({hasText:'10000ms budget'}).waitFor()
    const oldTime=await page.locator('[data-maintenance]').getAttribute('data-checked-at')
    await page.evaluate(()=>{(window as any).mode('503');return (window as any).read(true)})
    await page.locator('[data-catalog-error]').filter({hasText:'HTTP 503 injected'}).waitFor()
    await assertLocatorInnerText(page.locator('[data-entry]'), '检查更新失败')
    assert.match(await page.evaluate(()=>(window as any).backend().maintenance.error),/10000ms budget/,'503 is injected before the backend can update its previous result')
    assert.doesNotMatch(await page.locator('[data-maintenance]').textContent()??'',/10000ms budget/)
    assert.notEqual(await page.locator('[data-maintenance]').getAttribute('data-checked-at'),oldTime)
    await page.evaluate(()=>(window as any).open())
    await page.locator('[data-catalog-error]').filter({hasText:'HTTP 503 injected'}).waitFor()
    await page.evaluate(()=>(window as any).mode('success'));await page.locator('main [data-check-update]').click()
    await page.locator('[data-entry]').filter({hasText:'升级至 0.39.0'}).waitFor()
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[data-form] select')?.value==='0.39.0')
    await assertLocatorInnerText(page.locator('[data-catalog-error]'), '')
    assert.doesNotMatch(await page.locator('[data-maintenance]').textContent()??'',/503|10000ms/)
    await page.evaluate(()=>{(window as any).holdCatalog();(window as any).open()})
    await page.waitForFunction(()=>(window as any).requests.includes('catalog-held'))
    await page.evaluate(()=>(window as any).mode('503'));await page.locator('main [data-check-update]').click()
    await page.locator('[data-catalog-error]').filter({hasText:'HTTP 503 injected'}).waitFor()
    await page.evaluate(()=>(window as any).finishCatalog())
    await page.waitForFunction(()=>(window as any).requests.includes('catalog-released'))
    await assertLocatorInnerText(page.locator('[data-catalog-error]'), /HTTP 503 injected/, 'an older catalog reply must not clear the latest check error')
    await assertLocatorInnerText(page.locator('[data-entry]'), '检查更新失败', 'a manual failure also updates the external entry')
    assert.equal(await page.locator('[data-form] select').inputValue(),'','failed checks remove previously available versions')
    await page.evaluate(()=>(window as any).mode('success'));await page.locator('main [data-check-update]').click()
    await page.locator('[data-entry]').filter({hasText:'升级至 0.39.0'}).waitFor()
    await page.evaluate(()=>{(window as any).mode('hold');return (window as any).read(true)})
    await page.locator('[data-catalog-error]').filter({hasText:'正在检查更新'}).waitFor()
    const checks=await page.evaluate(()=>(window as any).requests.filter((action:string)=>action==='check-update').length)
    await page.locator('main [data-check-update]').click()
    assert.equal(await page.evaluate(()=>(window as any).requests.filter((action:string)=>action==='check-update').length),checks,'manual and background checks share the same in-flight request')
    await page.evaluate(()=>(window as any).switch());await page.locator('[data-entry]').filter({hasText:'升级至 0.40.0'}).waitFor()
    await page.evaluate(()=>(window as any).finish())
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[data-form] select')?.value==='0.40.0')
    await assertLocatorInnerText(page.locator('[data-catalog-error]'), '')
    await assertLocatorInnerText(page.locator('[data-entry]'), '升级至 0.40.0')
    await assertLocatorInnerText(page.locator('[data-current-version]'), '0.38.0')
    assert.equal(await page.evaluate(()=>(window as any).inventoryRefreshes()),0,'check-only changes must not replace the installation or its open maintenance panel')
    assert.equal(await page.evaluate(()=>(window as any).requests.some((action:string)=>['upgrade','repair','uninstall'].includes(action))),false)
  } finally { await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve())) }
})

caseTest('Later tasks retire only rejected request errors while unknown upgrade replies retain their request identity', { category: 'unit', reason: 'A real controller and task card observe another window through the polling clock; rejected attempts move to history, unrelated installations and unresolved request IDs remain protected.', timeout: 30_000 }, async () => {
  const script = `import {UpgradeController} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-controller.ts';import {mountUpgradeTask} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-task.ts';
    let operation,original,found;const mode=location.search.slice(1),requests=[];
    const call=async input=>{requests.push(input);if(input.action==='operation-current')return {operation,active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};if(input.action==='operation-lookup')return {operation:found};if(input.action==='operation-retire-request')return {retired:true};if(input.action==='upgrade'){original=input;if(mode)throw Error('reply lost');return {rejected:{requestId:input.requestId,error:'business call exceeded its 10000ms budget'}}}throw Error(input.action)};
    if(mode==='invalid')sessionStorage.setItem('icode.pending-upgrade-request','broken')
    const controller=new UpgradeController(call,()=>{});mountUpgradeTask(document.querySelector('main'),controller,()=>{});
    const task=entry=>({id:crypto.randomUUID(),requestId:crypto.randomUUID(),installationEntry:entry,state: 'finished', result: 'completed',cleanupComplete:true,installationEffect:'target-verified',actualVersion:'0.39.0',toVersion:'0.39.0',startedAt:new Date().toISOString()});
    Object.assign(window,{controller,requests,replace:entry=>{operation=task(entry)},resolveOriginal:()=>{operation=found={...task('/fixture/icode'),requestId:original.requestId,toVersion:mode==='conflict'?'0.41.0':original.version}},state:()=>controller.current});
    await controller.refresh();if(mode!=='invalid')await controller.start({version:'0.39.0',expectedEntry:'/fixture/icode'});`
  const bundle = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm' })
  const server = createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port
  try {
    await page.clock.install();await page.goto(url)
    await page.locator('[data-task-error]').filter({hasText:'升级未开始'}).waitFor()
    await page.evaluate(()=>(window as any).replace('/other/icode'));await page.clock.runFor(10_000)
    await assertLocatorInnerText(page.locator('[data-task-error]'), /升级未开始/, 'another installation cannot clear this attempt')
    await page.evaluate(()=>(window as any).replace('/fixture/icode'));await page.clock.runFor(10_000)
    await page.getByRole('heading',{name:'已升级至 0.39.0',exact:true}).waitFor()
    await assertLocatorInnerText(page.locator('[data-task-error]'), '')
    await page.getByText('查看此前请求',{exact:true}).click()
    await assertLocatorInnerText(page.locator('[data-request-history]'), /10000ms budget/)
    const history=await page.evaluate(()=>(window as any).state().requestHistory[0]);assert.equal(history.outcome,'rejected');assert.equal(history.installationEntry,'/fixture/icode');assert.ok(history.requestId);assert.ok(history.supersededBy)
    await page.goto(url+'?unknown');await page.locator('[data-task-error]').filter({hasText:'请求结果未确认'}).waitFor()
    const pending=await page.evaluate(()=>(window as any).state().pending.requestId)
    await page.evaluate(()=>(window as any).replace('/fixture/icode'));await page.clock.runFor(1500)
    assert.equal(await page.evaluate(()=>(window as any).state().pending.requestId),pending)
    assert.equal(await page.evaluate(()=>(window as any).state().requestHistory.length),0)
    await page.evaluate(()=>{(window as any).resolveOriginal();return (window as any).controller.refresh()})
    assert.equal(await page.evaluate(()=>(window as any).state().pending),undefined)
    await assertLocatorInnerText(page.locator('[data-task-error]'), '')
    assert.equal(await page.evaluate(()=>(window as any).requests.filter((item:any)=>item.action==='upgrade').length),1)
    await page.goto(url+'?retire')
    await page.getByRole('heading',{name:'升级 iCode 至 0.39.0'}).waitFor()
    await page.locator('[aria-label="升级阶段"] li').nth(3).waitFor()
    await page.getByRole('button',{name:'重新发送原请求'}).click()
    await page.getByRole('button',{name:'结束未受理请求'}).click()
    await page.waitForFunction(()=>!(window as any).state().pending)
    const sent=await page.evaluate(()=>(window as any).requests.filter((r:any)=>['upgrade','operation-retire-request'].includes(r.action)))
    assert.deepEqual(sent.map((r:any)=>r.action),['upgrade','upgrade','operation-retire-request'])
    assert.equal(new Set(sent.map((r:any)=>r.requestId)).size,1)
    await page.goto(url+'?conflict')
    await page.getByRole('button',{name:'核对原请求'}).waitFor()
    await page.evaluate(()=>{const w=window as any;w.resolveOriginal();return w.controller.refresh()})
    await page.waitForFunction(()=>!(window as any).state().pending)
    await assertLocatorInnerText(page.locator('[data-task-error]'), /请求编号已被其他任务使用/)
    await page.evaluate(()=>(window as any).controller.start({version:'0.39.0',expectedEntry:'/fixture/icode'}))
    const ids=await page.evaluate(()=>(window as any).requests.filter((r:any)=>r.action==='upgrade').map((r:any)=>r.requestId))
    assert.equal(new Set(ids).size,2)
    await page.goto(url+'?invalid')
    await page.getByRole('button',{name:'清除无效记录'}).click()
    await page.waitForFunction(()=>!(window as any).state().error && !sessionStorage.getItem('icode.pending-upgrade-request'))
    assert.equal(await page.evaluate(()=>(window as any).requests.every((r:any)=>r.action==='operation-current')),true)
  } finally { await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve())) }
})

caseTest('iCode reading checks updates in the background without refresh loops or late UI writes', { category: 'unit', reason: 'The actual adapter renders local instances before a deferred update response, coalesces reads, expires cached checks, scopes version changes, retries failures explicitly and ignores disposal.', timeout: 30_000 }, async () => {
  const script = `import {createAgentUi} from './business/domain/agent-adapter-icode/src/client/ui/index.ts';
    const requests=[],mode=location.search.slice(1),entry='/fixture/icode';let finish,changes=0,offset=0;
    const now=Date.now;Date.now=()=>now()+offset;
    const status={installed:mode!=='absent',versionKnown:true,version:'0.38.0',platform:'linux-x86_64',maintenance:{state:'idle'},
      ...(mode==='busy'?{operation:{id:'busy',state: 'installing', step: 'install',installationEffect:'unverified',cleanupComplete:false}}:{}),
      discovery:{state:'single',selected:entry,installations:[{entry,target:entry,method:['external','managed-runtime'].includes(mode)?mode:'pyapp',version:'0.38.0',owner:'test',paths:{}}]}};
    const ctx={signal:new AbortController().signal,setDirty(){},reportError(error){throw error},changed(){changes++;void read()},
      terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'terminal',hostname:'test',user:'test'}}),
      call:async command=>{requests.push(command.action);
        if(command.action==='status')return {status:structuredClone(status)};
        if(command.action==='attachment.list')return {removed:mode==='detached'?[entry]:[],legacyRemoved:false,attached:[]};
        if(command.action==='operation-current')return {active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};
        if(command.action==='check-update'){const checked=structuredClone(status);await new Promise((resolve,reject)=>{finish=error=>error?reject(Error(error)):resolve()});checked.maintenance={state:'idle',checkedAt:new Date(Date.now()).toISOString(),availableVersion:'0.39.0'};if(status.version===checked.version)status.maintenance=checked.maintenance;return {status:checked}};
        throw Error(command.action)}};
    const adapter=createAgentUi(ctx);async function read(fresh=false){const [instance]=await adapter.loadInstances({fresh});const render=()=>{document.querySelector('main').textContent=JSON.stringify({state:instance.state,update:instance.updateLabel})};render();void instance.refreshSummary?.(render);}
    Object.assign(window,{read,requests,finish:error=>finish(error),changes:()=>changes,advance:()=>offset+=30*60_000+1,dispose:()=>adapter.dispose(),replace:()=>{status.version='0.39.0';status.discovery.installations[0].version='0.39.0';status.maintenance={state:'idle'};return read()}});await read();`
  const bundle = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage(); page.setDefaultTimeout(5000)
  const url = 'http://127.0.0.1:'+(server.address() as {port:number}).port
  const waitChecks = (count: number) => page.waitForFunction(count => (window as any).requests.filter((action:string)=>action==='check-update').length===count,count)
  const readValue = async () => JSON.parse(await page.locator('main').innerText())
  try {
    await page.goto(url); await waitChecks(1)
    assert.equal((await readValue()).state,'已安装 · 0.38.0','local rendering must complete while the remote request is still pending')
    await page.evaluate(()=>Promise.all([(window as any).read(),(window as any).read(true)])); await waitChecks(1)
    await page.evaluate(()=>(window as any).finish()); await page.waitForFunction(()=>document.querySelector('main')?.textContent?.includes('升级至 0.39.0'))
    await page.evaluate(()=>(window as any).read()); await waitChecks(1)
    assert.equal(await page.evaluate(()=>(window as any).changes()),0,'background checks must only update the badge, without reloading any adapter')
    await page.evaluate(()=>{(window as any).advance();return (window as any).read()}); await waitChecks(2)
    await page.evaluate(()=>(window as any).finish('catalog offline')); await page.waitForFunction(()=>document.querySelector('main')?.textContent?.includes('检查更新失败'))
    await page.evaluate(()=>(window as any).read()); await waitChecks(2)
    await page.evaluate(()=>(window as any).read(true)); await waitChecks(3)
    await page.evaluate(()=>(window as any).finish()); await page.waitForFunction(()=>document.querySelector('main')?.textContent?.includes('升级至 0.39.0'))
    await page.evaluate(()=>(window as any).replace()); await waitChecks(4)
    assert.equal((await readValue()).update,undefined,'an upgraded installation must not inherit the old badge')
    const changes = await page.evaluate(()=>{(window as any).dispose();return (window as any).changes()})
    await page.evaluate(()=>(window as any).finish()); await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
    assert.equal(await page.evaluate(()=>(window as any).changes()),changes,'a closed view must not refresh from a late check')
    await page.goto(url);await waitChecks(1)
    await page.evaluate(()=>(window as any).replace())
    await page.evaluate(()=>(window as any).finish());await waitChecks(2)
    assert.equal((await readValue()).update,undefined,'a late response from the previous version cannot update the new instance')
    await page.evaluate(()=>(window as any).finish());await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
    assert.equal((await readValue()).update,undefined,'the newly installed version has no newer release')
    for (const mode of ['absent','external','managed-runtime','detached','busy']) {
      await page.goto(url+'?'+mode);await page.waitForFunction(()=>document.querySelector('main')?.textContent?.startsWith('{'))
      await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)))
      assert.equal(await page.evaluate(()=>(window as any).requests.includes('check-update')),false,mode+' must not request updates')
    }
  } finally { await browser.close(); await new Promise<void>(resolve=>server.close(()=>resolve())) }
})

caseTest('System inspection shows actionable guidance and recovery needs consent only to execute', {category:'unit',reason:'A system-checked task renders the backend guidance and a real modal without asking the user to certify installation or data results.',timeout:30_000},async()=>{
  const bundle=await build({stdin:{contents:`import {UpgradeController} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-controller.ts';import {mountUpgradeTask} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-task.ts';
    const operation={id:'failed',state: 'finished', result: 'failed',previousMethod:'none',installationEffect:'unverified',cleanupComplete:true,toVersion:'0.39.0',startedAt:new Date().toISOString(),installationEntry:'/fixture/icode',recoveryTarget:{entry:'/fixture/icode'},issue:{code:'startup-failed',state: 'installing', step: 'verify',message:'安装启动检查失败',guidance:'可执行恢复安装。'},control:{kind:'reconcile',state:'failed',error:'startup failed'}};
    const controller=new UpgradeController(async input=>input.action==='operation-diagnostics'?{operationId:input.operationId,state: 'finished', result: 'failed',related:[],text:input.offset?'installer exit 19':'startup check failed',...(input.offset?{}:{nextOffset:100})}:({operation,active:false,observedAt:new Date().toISOString(),actions:{recover:true,reconcile:false,retry:false,cancel:false,terminate:false}}),()=>{});mountUpgradeTask(document.querySelector('main'),controller,()=>{});controller.refresh();`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage()
  try{for(let pass=0;pass<2;pass++){
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port);await page.getByRole('button',{name:'恢复安装',exact:true}).waitFor()
    await assertLocatorInnerText(page.locator('[data-task-error]'), '')
    await assertLocatorInnerText(page.locator('[data-upgrade-task]'), /恢复安装/)
    await assertLocatorInnerText(page.locator('[data-upgrade-task] h3'), /新版本未通过启动检查/)
    await assertLocatorInnerText(page.locator('[data-upgrade-task]'), /可执行恢复安装/)
    await assertLocatorAttribute(page.getByRole('button', { name: '查看技术详情' }), 'title', /目标 0\.39\.0/)
    assert.equal(await page.getByText('人工确认', { exact: false }).count(), 0)
    await page.getByRole('button', { name: '恢复安装', exact: true }).click()
    const modal = page.getByRole('dialog', { name: '恢复 iCode 安装' })
    assert.equal(await modal.locator('input[type=checkbox]').count(), 0)
    assert.equal(await modal.getByRole('button', { name: '确认恢复安装', exact: true }).isEnabled(), true)
    await assertLocatorInnerText(modal, /0.39.0.*\/fixture\/icode/s)
    await page.keyboard.press('Escape'); assert.equal(await modal.count(), 0)
    await page.getByRole('button', { name: '查看技术详情', exact: true }).click()
    await page.getByRole('button', { name: '查看诊断', exact: true }).click()
    const diagnostics = page.getByRole('dialog', { name: '升级诊断' })
    await assertLocatorInnerText(diagnostics.locator('[data-diagnostic-summary]'), /处理阶段.*原因.*当前安装.*下一步/s)
    await diagnostics.getByText('技术日志', { exact: true }).click()
    await assertLocatorInnerText(diagnostics.locator('pre'), /startup check failed/)
    await diagnostics.getByRole('button', { name: '下一页日志', exact: true }).click()
    await assertLocatorInnerText(diagnostics.locator('pre'), /installer exit 19/)
    assert.equal(await diagnostics.getByRole('button', { name: '下一页日志', exact: true }).isVisible(), false)
    await diagnostics.getByRole('button', { name: '关闭', exact: true }).click()
  }}finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('iCode overview reuses recent update checks and keeps unmanaged installations local', { category: 'unit', reason: 'The actual adapter bundle reuses recent update results, preserves local identity, shows failures honestly and does not check managed-runtime installations.', timeout: 30000 }, async () => {
  const script = `import {createAgentUi} from './business/domain/agent-adapter-icode/src/client/ui/index.ts';
    const entry='/fixture/icode',requests=[],mode=location.search.slice(1);
    const ctx={signal:new AbortController().signal,changed(){},setDirty(){},reportError(){},
      terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'terminal',hostname:'test',user:'test'}}),
      call:async command=>{requests.push(command.action);if(command.action==='operation-current')return {active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};if(command.action==='status')return {status:{installed:true,versionKnown:true,version:'0.27.2',platform:'macos-aarch64',maintenance:mode==='failed'?{state:'failed',error:'business service origin is not configured'}:{state:'idle',availableVersion:'0.29.0'},discovery:{state:'single',selected:entry,installations:[{entry,target:entry,method:mode==='managed'?'managed-runtime':'pyapp',version:'0.27.2',owner:'test',paths:{}}]}}};throw Error('unexpected remote request: '+command.action)}};
    const call=ctx.call;ctx.call=async command=>{const result=await call(command);if(result.status)result.status.maintenance.checkedAt=new Date().toISOString();return result};
    const [instance]=await createAgentUi(ctx).loadInstances();
    await instance.refreshSummary(()=>{});await instance.refreshSummary(()=>{},true);await instance.setWorkingDirectory('/another',()=>{});
    document.querySelector('main').textContent=JSON.stringify({state:instance.state,update:instance.updateLabel});window.requests=requests;`
  const bundle=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm',define:{BUNDLE_VERSION:'"fixture"'}})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  const url='http://127.0.0.1:'+(server.address() as {port:number}).port
  try{
    for(const mode of ['', 'failed', 'managed']){
      await page.goto(url+'?'+mode);await page.waitForFunction(()=>document.querySelector('main')?.textContent?.startsWith('{'))
      const value=JSON.parse(await page.locator('main').innerText())
      assert.equal(value.state,'已安装 · 0.27.2')
      assert.equal(value.update,mode===''?'升级至 0.29.0':mode==='failed'?'检查更新失败':undefined)
      assert.deepEqual(await page.evaluate(()=>(window as any).requests),['status','attachment.list','operation-current'],'initial paint, status refresh and directory changes must stay local')
    }
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('iCode maintenance explains background failures and supports explicit update retries', { category: 'unit', reason: 'The real lifecycle browser UI keeps local maintenance available without a server, displays background check failures and recovers with an explicit validated platform catalog request without installing.', timeout: 30000 }, async () => {
  const script=`import {mount} from './business/domain/agent-adapter-icode/src/client/ui/lifecycle.ts';
    import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
    const entry='/fixture/icode',requests=[];window.requests=requests;window.failure='business service origin is not configured';
    const status={installed:true,versionKnown:true,version:'1.0.0',platform:'macos-aarch64',maintenance:{state:'failed',error:'business service origin is not configured'},launch:{mode:'terminal',hostname:'test',user:'test',cwd:'/fixture'},discovery:{state:'single',selected:entry,installations:[{entry,target:entry,method:'pyapp',version:'1.0.0',owner:'test',paths:{config:{path:'/fixture/.chrys',confidence:'verified'}}}]}};
    if(location.search==='?cached'){window.failure=undefined;status.maintenance={state:'idle',availableVersion:'2.0.0',checkedAt:new Date().toISOString()}};
    mount(document.querySelector('main'),{observation:browserObservation,contributionId:'fixture',device:'local',preview:false,signal:new AbortController().signal,setDirty(){},reportError(error){throw error}},undefined,{view:'maintenance',request:async command=>{requests.push(command.action);if(command.action==='operation-current')return {active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};if(command.action==='check-update'){if(window.checkFailure)throw Error(window.checkFailure);status.maintenance={state:'idle',checkedAt:new Date().toISOString()};return {status}}if(command.action==='status')return {status};if(command.action==='catalog'){if(window.failure)throw Error(window.failure);return {releases:['2.0.0','3.0.0'].map((version,index)=>({version,publishedAt:'2026-11-27',artifacts:[{id:version+':'+(index?'linux-x86_64':'macos-aarch64'),platform:index?'linux-x86_64':'macos-aarch64',fileName:'icode.tar.gz',sha256:'a'.repeat(64),size:1,url:'https://archive.example/icode.tar.gz'}]}))}}throw Error(command.action)}});`
  const bundle=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm',define:{BUNDLE_VERSION:'"fixture"'}})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    await page.locator('[data-current-version]').getByText('1.0.0',{exact:true}).waitFor()
    assert.deepEqual(await page.evaluate(()=>(window as any).requests),['status','operation-current'])
    await assertLocatorInnerText(page.locator('[data-catalog-error]'), '尚未配置服务器地址，无法检查 iCode 更新。', 'background failures must be visible without another explicit check')
    for(const [failure,message] of [
      ['business service origin is not configured','尚未配置服务器地址，无法检查 iCode 更新。'],
      ['business login is required','请先在“个人账号”登录，再检查 iCode 更新。'],
      ['server bundle chrys-release-catalog-server is not loaded','服务器未启用 iCode 版本目录，请联系管理员。'],
      ['iCode release catalog is unavailable because Archive is not configured','服务器未配置 iCode 归档源，请联系管理员。'],
      ['catalog offline','检查 iCode 更新失败：catalog offline'],
    ]){
      await page.evaluate(value=>{(window as any).failure=value},failure)
      await page.getByRole('button',{name:'检查更新',exact:true}).click()
      await page.locator('[data-catalog-error]').getByText(message,{exact:true}).waitFor()
      await page.waitForFunction(()=>!(document.querySelector('[data-check-update]') as HTMLButtonElement).disabled)
      await assertLocatorInnerText(page.locator('[data-current-version]'), '1.0.0')
      await assertLocatorInnerText(page.locator('[data-status]'), '', 'catalog errors belong to the version operation, not local status')
      assert.equal(await page.locator('[data-uninstall]').isEnabled(),true)
    }
    await page.evaluate(()=>{(window as any).failure=undefined})
    await page.getByRole('button',{name:'检查更新',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[data-form] select')?.value==='2.0.0')
    await assertLocatorInnerText(page.locator('[data-catalog-error]'), '')
    assert.deepEqual(await page.locator('[data-form] select option').allTextContents(),['2.0.0'],'update selection keeps platform eligibility')
    assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(),true)
    await page.waitForFunction(()=>!(document.querySelector('[data-check-update]') as HTMLButtonElement).disabled)
    await page.evaluate(()=>{(window as any).checkFailure='business login is required'})
    await page.getByRole('button',{name:'检查更新',exact:true}).click()
    await page.locator('[data-catalog-error]').getByText('请先在“个人账号”登录，再检查 iCode 更新。',{exact:true}).waitFor()
    assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(),false,'a failed check cannot leave an earlier version available for submission')
    assert.equal(await page.locator('[data-form] select').inputValue(),'')
    assert.equal(await page.evaluate(()=>(window as any).requests.some((action:string)=>['upgrade','repair','uninstall'].includes(action))),false)
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port+'?cached')
    await page.waitForFunction(()=>document.querySelector<HTMLSelectElement>('[data-form] select')?.value==='2.0.0')
    assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(),true,'opening a discovered update loads the eligible versions without another check click')
    assert.deepEqual(await page.evaluate(()=>(window as any).requests),['status','catalog','operation-current'])
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('a management-only iCode instance names its own cause instead of asking to attach it again', { category: 'unit', reason: 'Actual adapter browser bundle renders every configuration-unavailable cause: a failed inspection, a failed discovery, a missing launcher, an unconfirmed version and unreported paths each keep their own sentence, so a card that already says it is attached never asks the user to attach it.', timeout: 30000 }, async () => {
  const script = `import {createAgentUi} from './business/domain/agent-adapter-icode/src/client/ui/index.ts';
    const mode=location.search.slice(1),entry='/fixture/icode';
    const unresolved=mode==='unverified-paths';
    const installation={entry,target:entry,method:'uv',owner:'test',
      ...(mode==='unknown-version'?{}:{version:'0.30.0'}),
      paths:{config:unresolved?{confidence:'unknown'}:{confidence:'verified',path:'/fixture/.chrys'}},
      ...(mode==='inspection'?{error:'iCode inspection exited 7: boom'}:{})};
    const status={installed:mode!=='detached-launcher',versionKnown:true,version:'0.30.0',platform:'linux-x86_64',
      discovery:{state:mode==='discovery'?'failed':'single',...(mode==='discovery'?{error:'iCode discovery failed: EACCES'}:{}),selected:entry,installations:[installation]}};
    const ctx={signal:new AbortController().signal,changed(){},setDirty(){},reportError(){},
      terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'instructions',hostname:'test',user:'test'}}),
      call:async command=>{if(command.action==='operation-current')return {active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};if(command.action==='status')return {status};throw Error(command.action)}};
    const [instance]=await createAgentUi(ctx).loadInstances();
    document.querySelector('main').textContent=JSON.stringify({state:instance.state,reasons:Object.fromEntries(instance.categories.map(row=>[row.category,row.unavailableReason]))});`
  const bundle = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main></main><script type="module" src="/app.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  const url='http://127.0.0.1:'+ (server.address() as {port:number}).port
  const read = async (mode: string) => {
    await page.goto(url+(mode?`?${mode}`:''));
    await page.waitForFunction(()=>document.querySelector('main')?.textContent?.startsWith('{'))
    return await page.evaluate(()=>JSON.parse(document.querySelector('main')!.textContent!)) as { state: string; reasons: Record<string, string | undefined> }
  }
  try{
    const verified=await read('')
    assert.deepEqual(Object.keys(verified.reasons),['plugin'], 'a fully verified installation reports no unavailable category except the category the interface does not serve')
    assert.equal(verified.state,'已安装 · 0.30.0')
    const inspection=await read('inspection')
    assert.equal(inspection.reasons.agent,'iCode inspection exited 7: boom', 'a failed inspection keeps the inspector reason')
    const discovery=await read('discovery')
    assert.equal(discovery.reasons.agent,'iCode discovery failed: EACCES', 'a failed discovery keeps the discovery reason')
    assert.equal(discovery.state,'探测失败')
    const detached=await read('detached-launcher')
    assert.equal(detached.reasons.agent,'iCode 启动器已不在本机，请重新接入', 'a missing launcher asks for a reattach, not for an attach')
    const unknown=await read('unknown-version')
    assert.equal(unknown.reasons.agent,'尚未确认 iCode 版本，请检查状态后重试', 'an unconfirmed version names the version, not the attachment')
    const unresolved=await read('unverified-paths')
    assert.equal(unresolved.reasons.agent,'无法确认该实例的配置目录，请检查状态后重试', 'paths the engine never reported name the configuration directory')
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})
caseTest('iCode recovery requires acknowledgement and binds the failed task even without a healthy installation', { category:'unit',reason:'The production task card and request controller use a real browser: recovery is explicitly acknowledged, targets the original version and operation, and retains the request identity across a lost reply.',timeout:30_000 },async()=>{
 const compiled=await build({stdin:{contents:`import {UpgradeController} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-controller.ts';import {mountUpgradeTask} from './business/domain/agent-adapter-icode/src/client/ui/upgrade-task.ts';
 const requests=[];let accepted,failed={id:'11111111-1111-1111-1111-111111111111',state: 'finished', result: 'failed',toVersion:'2.0.0',installationEntry:'/fixture/icode',installationEffect:'unverified',cleanupComplete:true,startedAt:new Date().toISOString()};
 const call=async input=>{requests.push(input);if(input.action==='operation-current')return{operation:accepted??failed,active:!!accepted,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false,recover:!accepted}};if(input.action==='operation-lookup')return{operation:accepted};if(input.action==='upgrade'){accepted={...failed,id:'22222222-2222-2222-2222-222222222222',requestId:input.requestId,recoveryOf:input.recoveryOf,state: 'preparing', step: 'download',cleanupComplete:false};throw Error('reply lost')}throw Error('unexpected request')};
 const controller=new UpgradeController(call,()=>{});mountUpgradeTask(document.querySelector('main'),controller,()=>{});window.requests=requests;controller.refresh();`,resolveDir:process.cwd(),sourcefile:'recovery-ui.ts'},bundle:true,write:false,format:'iife',platform:'browser',target:'es2022'})
 const server=createServer((req,res)=>{res.setHeader('Content-Type',req.url==='/bundle.js'?'text/javascript':'text/html');res.end(req.url==='/bundle.js'?compiled.outputFiles[0].text:'<main></main><script src="/bundle.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening');const address=server.address() as {port:number},browser=await launchTestBrowser()
 try{
  const page=await browser.newPage();await page.goto(`http://127.0.0.1:${address.port}`);await page.getByRole('button',{name:'恢复安装',exact:true}).click();const dialog=page.getByRole('dialog',{name:'恢复 iCode 安装'})
  assert.equal(await dialog.getByRole('button',{name:'确认恢复安装'}).isDisabled(),false);assert.equal(await dialog.getByRole('checkbox').count(),0);await dialog.getByRole('button',{name:'确认恢复安装'}).click();await dialog.waitFor({state:'detached'})
  await page.waitForFunction(()=>window.sessionStorage.getItem('icode.pending-upgrade-request')===null)
  const requests=await page.evaluate(()=>(window as any).requests),upgrades=requests.filter((r:any)=>r.action==='upgrade')
  assert.equal(upgrades.length,1);assert.equal(upgrades[0].recoveryOf,'11111111-1111-1111-1111-111111111111');assert.equal(upgrades[0].version,'2.0.0');assert.equal(upgrades[0].acknowledged,true);assert.ok(requests.some((r:any)=>r.action==='operation-lookup'&&r.requestId===upgrades[0].requestId))
 }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
})

caseTest('unmanaged external and managed-runtime iCode maintenance checks stay idle without calling catalog', { category: 'unit', reason: 'External and managed-runtime installations skip catalog queries during performMaintenance; the maintenance view must stay consistent with status.maintenance instead of issuing a catalog call that contradicts idle state.', timeout: 30_000 }, async () => {
  const script = `import {mount} from './business/domain/agent-adapter-icode/src/client/ui/lifecycle.ts';
    import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';
    const method=location.search.slice(1)||'external',entry='/fixture/icode',requests=[];window.requests=requests;
    const status={installed:true,versionKnown:true,version:'0.37.0',platform:'windows-x86_64',maintenance:{state:'idle'},launch:{mode:'terminal',hostname:'test',user:'test',cwd:'/fixture'},discovery:{state:'single',selected:entry,installations:[{entry,target:entry,method,version:'0.37.0',owner:'test',paths:{config:{path:'/fixture/.chrys',confidence:'verified'}}}]}};
    mount(document.querySelector('main'),{observation:browserObservation,contributionId:'fixture',device:'local',preview:false,signal:new AbortController().signal,setDirty(){},reportError(error){throw error}},undefined,{view:'maintenance',request:async command=>{requests.push(command.action);if(command.action==='operation-current')return {active:false,observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:false,reconcile:false}};if(command.action==='check-update'){status.maintenance={state:'idle',checkedAt:new Date().toISOString()};return {status}}if(command.action==='status')return {status};if(command.action==='catalog')throw Error('unexpected catalog call for '+method);throw Error(command.action)}});`
  const bundle = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((req, res) => { res.setHeader('content-type', req.url === '/app.js' ? 'text/javascript' : 'text/html'); res.end(req.url === '/app.js' ? bundle.outputFiles[0].text : '<main></main><script type="module" src="/app.js"></script>') })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage(); page.setDefaultTimeout(5000)
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  try {
    for (const method of ['external', 'managed-runtime']) {
      await page.goto(`${url}?${method}`)
      await page.locator('[data-current-version]').getByText('0.37.0', { exact: true }).waitFor()
      await page.getByRole('button', { name: '检查更新', exact: true }).click()
      await page.waitForFunction(() => Boolean(document.querySelector<HTMLElement>('[data-maintenance]')?.dataset.checkedAt))
      await page.waitForFunction(() => !(document.querySelector('[data-check-update]') as HTMLButtonElement).disabled)
      await assertLocatorInnerText(page.locator('[data-catalog-error]'), '', `${method} must not display a catalog failure when maintenance stays idle`)
      assert.equal(await page.evaluate(() => (window as any).requests.includes('catalog')), false, `${method} must not issue catalog queries in maintenance view`)
      assert.equal(await page.locator('[data-form] button[type=submit]').isEnabled(), false)
    }
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
