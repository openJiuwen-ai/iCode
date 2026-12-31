// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import {caseTest, checkpoint as assert} from '../../../../engineering/testing/flow-test.js'
import {build} from 'esbuild'
import { launchTestBrowser, type TestBrowser, assertLocatorInnerText } from '../../../../engineering/testing/browser.js'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {uiCss} from '../../../../framework/client/gateway/src/server.js'
import {mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openCodeCategorySources} from '../../../domain/agent-adapter-opencode/src/client/categories.js'
import type { AgentCategorySummary, AgentConfigurationController } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import {probeOpenCode} from '../../../domain/agent-adapter-opencode/src/client/runtime.js'

caseTest('OpenCode adoption shows probe-specific errors and exposes only healthy installations after environment refresh', {
 category:'unit',reason:'The actual adapter UI renders a real missing-entry probe, blocks a detected but broken installation, refreshes environment on explicit lookup and clears failed discovery state on recovery.',timeout:30000,
},async()=>{
 const missing=await probeOpenCode({PATH:''})
 const compiled=await build({stdin:{contents:`
  import {createAgentUi} from './business/domain/agent-adapter-opencode/src/client/ui/index.ts';
  const missing=${JSON.stringify(missing)};
  let mode='missing',attached=false;window.useMode=value=>mode=value;window.requests=[];window.changes=0;
  const ctx={changed(){},terminal:async()=>({context:{cwd:'/fixture',terminals:[]}}),call:async command=>{
    window.requests.push(command);
    if(command.action==='attachment.list')return {removed:[],legacyRemoved:true,attached:attached?['opencode']:[]};
    if(command.action==='adapter.probe'){
      if(mode==='environment-error')throw Error('读取最新 Agent 环境失败：fixture environment error');
      return {...(mode==='missing'?missing:{entry:'C:/fixture/opencode.cmd',provider:{detected:true,health:mode==='healthy'?'healthy':'critical',lastError:mode==='healthy'?undefined:'OpenCode 启动失败：C:/fixture/opencode.cmd。fixture launch error'}}),environment:{canRefresh:true}};
    }
    if(command.action==='configuration.list')throw Error('OpenCode 启动失败：C:/fixture/opencode.cmd。fixture launch error');
    throw Error('Unexpected request: '+command.action);
  }};
  const adapter=createAgentUi(ctx);adapter.mountAdoption(document.querySelector('main'),{},()=>window.changes++);
  window.inspectFailure=async()=>{mode='broken';attached=true;const [instance]=await adapter.loadInstances();await instance.refreshSummary(()=>{});return instance.categories;};
 `,resolveDir:process.cwd(),loader:'ts'},bundle:true,format:'esm',write:false,define:{BUNDLE_VERSION:'"test"'}})
 const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(compiled.outputFiles[0].text)}else{res.setHeader('content-type','text/html; charset=utf-8');res.end(`<style>${uiCss}</style><main></main><script type="module" src="/app.js"></script>`)}})
 let browser:TestBrowser|undefined
 try{
  server.listen(0,'127.0.0.1');await once(server,'listening');browser=await launchTestBrowser();const page=await browser.newPage();page.setDefaultTimeout(5000)
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
  const error=page.getByRole('alert'),refresh=page.getByRole('button',{name:'重新查找',exact:true})
  await error.waitFor();assert.ok(missing.provider.lastError);await assertLocatorInnerText(error, missing.provider.lastError)
  assert.equal(await page.locator('[data-attachment-card]').isVisible(),false)
  assert.equal(await page.locator('[data-attachment-empty]').isVisible(),false)
  type FixtureWindow=Window & {useMode(mode:string):void;requests:Array<{action:string;refreshEnvironment?:boolean}>;changes:number;inspectFailure():Promise<AgentCategorySummary[]>}
  const setMode=async(mode:string)=>{await page.evaluate(value=>(window as unknown as FixtureWindow).useMode(value),mode);await refresh.click()}
  await setMode('broken');await error.filter({hasText:'fixture launch error'}).waitFor()
  assert.equal(await page.locator('[data-attachment-row]').count(),0)
  assert.equal((await error.innerText()).includes('请先通过原生安装渠道安装'),false)
  await setMode('healthy');await page.getByRole('button',{name:'接入 Teams · OpenCode · C:/fixture/opencode.cmd',exact:true}).waitFor()
  assert.equal(await error.count(),0)
  await setMode('environment-error');await error.filter({hasText:'fixture environment error'}).waitFor()
  assert.equal(await page.locator('[data-attachment-card]').isVisible(),false)
  assert.equal(await page.locator('[data-attachment-row]').count(),0)
  await setMode('healthy');await page.getByRole('button',{name:'接入 Teams · OpenCode · C:/fixture/opencode.cmd',exact:true}).waitFor()
  const requests=await page.evaluate(()=>(window as unknown as FixtureWindow).requests)
  assert.deepEqual(requests.filter(row=>row.action==='adapter.probe').map(row=>row.refreshEnvironment),[undefined,true,true,true,true])
  assert.equal(requests.some(row=>row.action==='attachment.add'),false)
  assert.equal(await page.evaluate(()=>(window as unknown as FixtureWindow).changes),3,'an applied environment refresh updates the host even when the selected installation is unhealthy')
  await page.evaluate(()=>{(window as unknown as FixtureWindow).requests.length=0})
  const categories=await page.evaluate(async()=>{
    const host=window as unknown as FixtureWindow
    return await host.inspectFailure()
  })
  assert.equal(categories.filter(row=>row.category==='hook'||row.category==='plugin').every(row=>!row.loading&&row.loadError?.includes('fixture launch error')&&!row.loadError.includes('读取原生配置失败')),true)
 }finally{await browser?.close();if(server.listening)await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('OpenCode category UI edits native fields, preserves drafts across all tabs and explains Plugin event hooks', {category:'unit',reason:'Actual browser adapter mounts all category tabs, exercises controls and rejected saves, proves actual-file skill summaries and no cross-category draft loss.',timeout:30000},async()=>{
 const base={revision:'b'.repeat(64),format:'jsonc',scope:'role',dialect:'opencode-v2'},docs={model:{...base,key:'model',path:'/fixture/opencode.jsonc',label:'Model配置',content:'{"model":"p/a","providers":{"p":{"name":"Provider","models":{"a":{"future":42}}}}}'},skill:{...base,key:'skill',path:'/fixture/opencode.jsonc',label:'Skill配置',content:'{"skills":["/fixture/skills"]}'},mcp:{...base,key:'mcp',path:'/fixture/opencode.jsonc',label:'MCP配置',content:'{"mcp":{"servers":{"fixture":{"type":"remote","url":"https://fixture.invalid","disabled":true}}}}'},plugin:{...base,key:'plugin',path:'/fixture/opencode.jsonc',label:'Plugin配置',content:'{"plugins":[{"package":"fixture-package","options":{"unknown":42}}]}'},agent:{...base,key:'agent',scope:'roles',path:'/fixture/opencode.jsonc',label:'Agent配置',content:'{"review":{"mode":"subagent","model":"p/a"}}'}}
 const compiled=await build({stdin:{contents:`import {createAgentUi} from './business/domain/agent-adapter-opencode/src/client/ui/index.ts';import {savedConfiguration} from '@icode-teams/plugin-sdk/foundation/agent-runtime';window.loadingQueries=0;const docs=${JSON.stringify(docs)};const configuration={binding:'binding',root:'/fixture',version:'2.0.9',model:'p/a',files:['model','skill','mcp','plugin'].map(category=>({key:category,path:'/fixture/opencode.jsonc',label:category+'配置',category,dialect:'opencode-v2'})),resources:{model:[{name:'p',description:'1 用户模型',scope:'用户',key:'model'}],skill:[{name:'search-path',path:'/fixture/skills',description:'发现目录',scope:'用户'}],mcp:[{name:'fixture',description:'配置停用',scope:'用户',key:'mcp'}],plugin:[{name:'fixture-package',description:'包声明',scope:'用户',key:'plugin'}]}};if(location.search.includes('plugin-share'))docs.plugin.content=JSON.stringify({plugins:['@fixture/one@1.0.0'],model:'p/a'});const ctx={signal:new AbortController().signal,setDirty:value=>document.body.dataset.dirty=String(value),changed(){},terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'local'}}),call:async command=>{if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};if(command.action==='adapter.probe')return {provider:{detected:true,health:'healthy',version:'2.0.9'},entry:'/fixture/opencode'};if(command.action==='configuration.list')return {configuration:{...configuration,binding:window.fixtureBinding??configuration.binding,category:command.category,hooks:[]}};if(command.action==='configuration.read')return {document:docs[command.key]};if(command.action==='configuration.operation'){window.loadingQueries++;throw Error('unexpected loading query')};if(command.action==='configuration.save'){window.savedBinding=command.binding;if(!window.allowSave)throw new Error('Native file changed');docs[command.key]={...docs[command.key],content:command.content,revision:'new',change:{...savedConfiguration({tool:'opencode',instance:'opencode',scope:'user'},command.category,'new'),phase:'checking'}};return {saved:true,document:docs[command.key]}};if(command.action==='agent.files.list')return {inventory:{root:'/fixture',version:'2.0.9',settings:'agent',roles:[]}};if(command.action==='agent.files.read')return {document:docs.agent};throw new Error(command.action)}};const [instance]=await createAgentUi(ctx).loadInstances();await instance.refreshSummary?.(()=>{});window.overview=instance.categories;const controller=instance.mountConfiguration(document.querySelector('main'),ctx);window.controller=controller;controller.activate();if(location.search.includes('initial-model'))controller.selectCategory('model');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
 const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(compiled.outputFiles[0].text)}else{res.setHeader('content-type','text/html; charset=utf-8');res.end(`<style>${uiCss}main{height:1100px}</style><main></main><script type="module" src="/app.js"></script>`)}});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage({viewport:{width:2560,height:1440}});page.setDefaultTimeout(5000)
 try{
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
  await page.getByLabel('原生配置文件内容',{exact:true}).waitFor()
  const categories=await page.evaluate(()=>(window as unknown as {overview:AgentCategorySummary[]}).overview);assert.equal(categories.some(item=>item.unavailableReason),false);assert.equal(categories.find(item=>item.category==='skill')?.count,0);assert.deepEqual(categories.find(item=>item.category==='skill')?.counts,[{label:'配置',count:1},{label:'本地发现',count:0}]);assert.equal(categories.some(item=>item.readOnlyReason),false,'verified versions have no version read-only hint')
  const tab=(name:string)=>page.getByRole('button',{name,exact:true}).filter({visible:true})
  await tab('Model').click();await page.getByLabel('用户默认模型',{exact:true}).fill('p/new');await page.getByLabel('用户默认模型',{exact:true}).blur()
  const text=page.getByLabel('OpenCode 原生配置文件内容',{exact:true});assert.ok((await text.inputValue()).includes('p/new'));assert.ok((await text.inputValue()).includes('"future":42'))
  await page.evaluate(()=>{(window as unknown as {fixtureBinding:string}).fixtureBinding='changed-binding'});await tab('MCP').click();await page.getByLabel('fixture · 状态',{exact:true}).selectOption('true');assert.equal(JSON.parse(await text.inputValue()).mcp.servers.fixture.disabled,false)
  await tab('Plugin').click();await page.getByLabel('新 Plugin 包名或路径',{exact:true}).fill('second-plugin');await tab('添加 Plugin 声明').click();assert.equal(JSON.parse(await text.inputValue()).plugins[0].options.unknown,42)
  await tab('Hook').click();await page.getByText('OpenCode 没有独立 Hook 配置文件。',{exact:false}).waitFor();await tab('管理 Plugin').click();assert.equal(JSON.parse(await text.inputValue()).plugins[1],'second-plugin')
  assert.equal(await page.evaluate(()=>(window as unknown as {controller:AgentConfigurationController}).controller.draftCounts?.().plugin),1)
  assert.equal(await page.locator('[data-draft-file=plugin] [data-draft-badge]').first().isVisible(),true)
  await tab('Model').click();assert.equal(await page.getByLabel('用户默认模型',{exact:true}).inputValue(),'p/new')
  await tab('保存到当前 Agent').click();await page.getByRole('alert').filter({hasText:'配置已发生变化'}).waitFor();assert.equal(await page.getByLabel('用户默认模型',{exact:true}).inputValue(),'p/new');assert.equal(await page.locator('body').getAttribute('data-dirty'),'true');assert.equal(await page.evaluate(()=>(window as unknown as {savedBinding:string}).savedBinding),'binding','a restored draft retains its original installation binding after a new category observes another target')
  await page.clock.install();await page.evaluate('window.allowSave=true')
  await tab('保存到当前 Agent').click();await page.locator('[data-save-result-title]').getByText('保存成功',{exact:true}).waitFor();await page.locator('[data-save-result-message]').filter({hasText:'重新打开会话或重启 Agent'}).waitFor()
  await page.clock.runFor(600);assert.equal(await page.evaluate('window.loadingQueries'),0)
  assert.equal(await page.getByLabel('用户默认模型',{exact:true}).inputValue(),'p/new')
  assert.equal(await page.evaluate(()=>(window as unknown as {controller:AgentConfigurationController}).controller.draftCounts?.().model),undefined)
  await tab('Agent').click();await page.getByLabel('原生配置文件内容',{exact:true}).waitFor();await tab('Skill').click();await page.getByText('发现目录',{exact:false}).waitFor();await page.setViewportSize({width:420,height:800});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?initial-model`);await page.getByLabel('用户默认模型',{exact:true}).waitFor();assert.equal(await page.getByLabel('用户默认模型',{exact:true}).inputValue(),'p/a')
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?plugin-share`);await tab('Plugin').click();await page.getByLabel('OpenCode 原生配置文件内容',{exact:true}).waitFor();assert.equal(await page.evaluate(()=>(window as unknown as {controller:{resourceCategories?:string[]}}).controller.resourceCategories),undefined,'Plugin 原生库入口保持隐藏：收编被服务端拒绝、取消未闭环，不能给用户死路按钮');const projection=await page.evaluate(()=>(window as unknown as {controller:{resourceDefinition():{definition:{payload:{content:string}}}}}).controller.resourceDefinition().definition.payload.content);assert.deepEqual(JSON.parse(projection),{plugins:['@fixture/one@1.0.0']});await page.evaluate(()=>(window as unknown as {controller:{applyResource(value:unknown):void}}).controller.applyResource({category:'plugin',name:'Plugin配置',toolType:'opencode',payload:{kind:'native',format:'jsonc',content:JSON.stringify({plugins:['@fixture/two@2.0.0']})}}));assert.deepEqual(JSON.parse(await page.getByLabel('OpenCode 原生配置文件内容',{exact:true}).inputValue()),{plugins:['@fixture/one@1.0.0','@fixture/two@2.0.0'],model:'p/a'})
 }finally{await browser.close();server.close();await once(server,'close')}
})

caseTest('OpenCode Plugin UI keeps unverified versions readable without editable controls or application drafts', {category:'unit',reason:'Real native source inspection supplies the version-dependent read-only documents to the browser adapter. Reloads and tab switches preserve read-only controls, local save and resource application cannot mutate the source, and verified documents restore editing.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'opencode-plugin-readonly-'))
 const server=createServer()
 let browser:TestBrowser|undefined
 type FixtureWindow=Window & {controller:AgentConfigurationController;overview:AgentCategorySummary[];useVersion(version:string):void;requests:Array<{action:string}>}
 try{
  await writeFile(join(root,'opencode.jsonc'),'{"plugins":["@fixture/one@1.0.0"]}')
  const variants:Record<string,unknown>={}
  for(const version of ['2.0.8','2.0.9']){
   const state=await openCodeCategorySources({target:{tool:'opencode'},root,version})
   variants[version]={configuration:{binding:version,root,version,files:state.files,resources:state.resources,hooks:state.hooks},documents:Object.fromEntries(state.sources.map(source=>[source.document.key,source.document]))}
  }
  const compiled=await build({stdin:{contents:`
    import {createAgentUi} from './business/domain/agent-adapter-opencode/src/client/ui/index.ts';
    const variants=${JSON.stringify(variants)};
    let version='2.0.8';window.useVersion=value=>version=value;window.requests=[];
    document.body.dataset.dirty='false';
    const ctx={signal:new AbortController().signal,setDirty:value=>document.body.dataset.dirty=String(value),changed(){},
      terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'local'}}),
      call:async command=>{
        window.requests.push(command);
        if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};
        if(command.action==='adapter.probe')return {provider:{detected:true,health:'healthy',version},entry:'/fixture/opencode'};
        if(command.action==='configuration.list')return {configuration:variants[version].configuration};
        if(command.action==='configuration.read')return {document:variants[version].documents[command.key]};
        throw new Error('Unexpected command: '+command.action);
      }};
    const [instance]=await createAgentUi(ctx).loadInstances();
    window.overview=instance.categories;
    window.controller=instance.mountConfiguration(document.querySelector('main'),ctx);
    window.controller.selectCategory('plugin');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
  server.on('request',(req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');res.end(req.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}main{height:900px}</style><main></main><script type="module" src="/app.js"></script>`)})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  browser=await launchTestBrowser()
  const page=await browser.newPage({viewport:{width:1600,height:1200}});page.setDefaultTimeout(5000)
  await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
  const text=page.getByLabel('OpenCode 原生配置文件内容',{exact:true})
  const idle=()=>page.waitForFunction(()=>!(window as unknown as FixtureWindow).controller.isBusy())
  await text.waitFor();await idle()
  assert.equal(await text.isEditable(),false,'the unverified native document is read-only in the editor')
  assert.equal(await text.isDisabled(),false,'read-only content remains selectable for copying')
  assert.deepEqual(JSON.parse(await text.inputValue()),{plugins:['@fixture/one@1.0.0']})
  await page.getByText('版本未验证',{exact:true}).waitFor()
  const categories=await page.evaluate(()=>(window as unknown as FixtureWindow).overview)
  assert.equal(categories.filter(item=>item.category!=='hook').every(item=>item.readOnlyReason==='版本未验证'&&!item.unavailableReason),true)
  assert.equal(categories.find(item=>item.category==='hook')?.readOnlyReason,undefined,'Hook is read-only independently of version verification')
  assert.equal(await page.locator('[data-editor-actions]').isVisible(),false)
  assert.equal(await page.getByRole('button',{name:'添加 Plugin 声明',exact:true}).count(),0)
  const read=page.getByRole('button',{name:'读取配置',exact:true})
  await read.click();await idle();assert.equal(await text.isEditable(),false,'finishing a reload cannot unlock the source')
  await page.getByRole('button',{name:'Hook',exact:true}).click();await idle()
  await page.getByRole('button',{name:'管理 Plugin',exact:true}).click();await idle()
  assert.equal(await text.isEditable(),false,'returning from Hook keeps Plugin read-only')
  const projection=await page.evaluate(()=>(window as unknown as FixtureWindow).controller.resourceDefinition!().definition.payload)
  assert.equal(projection.kind,'native','read-only Plugin declarations can still be collected')
  await assert.rejects(page.evaluate(()=>(window as unknown as FixtureWindow).controller.applyResource!({category:'plugin',name:'Plugin配置',toolType:'opencode',payload:{kind:'native',format:'jsonc',content:JSON.stringify({plugins:['@fixture/two@2.0.0']})}})),/只读/)
  await page.locator('[data-save]').dispatchEvent('click');await idle()
  assert.equal(await page.evaluate(()=>(window as unknown as FixtureWindow).requests.filter(command=>command.action==='configuration.save').length),0,'a forced save event is rejected locally')
  assert.equal(await page.evaluate(()=>(window as unknown as FixtureWindow).controller.hasDrafts()),false)
  assert.equal(await page.locator('body').getAttribute('data-dirty'),'false')
  assert.deepEqual(JSON.parse(await text.inputValue()),{plugins:['@fixture/one@1.0.0']},'rejected resource application leaves the readable content intact')
  await page.evaluate(()=>(window as unknown as FixtureWindow).useVersion('2.0.9'))
  await read.click();await idle()
  assert.equal(await text.isEditable(),true,'a newly inspected verified document restores editing')
  assert.equal(await page.locator('[data-editor-actions]').isVisible(),true)
  assert.equal(await page.getByLabel('新 Plugin 包名或路径',{exact:true}).isEnabled(),true)
  assert.equal((await page.locator('[data-validation]').innerText()).includes('此版本未验证'),false)
  await page.evaluate(()=>(window as unknown as FixtureWindow).useVersion('2.0.8'))
  await read.click();await idle()
  assert.equal(await text.isEditable(),false,'a later unverified document locks the editor again')
 }finally{
  await browser?.close()
  if(server.listening)await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))
  await rm(root,{recursive:true,force:true})
 }
})
