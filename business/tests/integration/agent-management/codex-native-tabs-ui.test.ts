// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import type { Page } from 'playwright'
import { launchTestBrowser, assertLocatorHidden, assertLocatorVisible, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { codexSources } from '../../../domain/agent-adapter-codex/src/client/agent-files.js'
import type { AgentCategorySummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'
import { agentFiles } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'

caseTest('Codex Hook routes initial, fresh and directory reads without stale common loading feedback', {
  category:'unit',reason:'Actual common editor and Codex controller handle deferred file and Hook responses, refresh failures and retries; no Hook permissions or file contents are changed.',timeout:30_000,
},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.calls=[];window.hookVersion=1;window.failHook=false;
    const context={signal:new AbortController().signal,setDirty(){},changed(){},terminal:async()=>({context:{cwd:'/first',terminals:[]}}),call:async command=>{
      window.calls.push(command);
      if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};
      if(command.action==='instance.list')return {installations:[{id:'11111111-1111-4111-8111-111111111111',kind:'cli',entry:'/codex',target:'/codex',configRoot:'/user',version:'0.160.1',status:'ready'}]};
      if(command.action==='agent.files.list'){if(window.holdAgent)await new Promise(resolve=>window.releaseAgent=resolve);return {inventory:{roles:[],sources:[],root:'/user',version:'0.160.1'}}}
      if(command.action==='config.native.read'){if(window.holdModel)await new Promise(resolve=>window.releaseModel=resolve);return {document:{key:'user_config',path:'/user/config.toml',content:'model="saved-model"',revision:'a'.repeat(64),format:'toml'}}}
      if(command.action==='codex.config.category'&&command.category==='hook'){
        const version=window.hookVersion;if(window.holdHook)await new Promise(resolve=>window.releaseHook=resolve);
        if(window.failHook)throw Error('Hook request failed');
        return {configuration:{hooks:[{id:'review',name:'Hook '+version,event:'Stop',action:'echo safe',source:command.cwd,state:'enabled',trust:'untrusted'}]}}
      }
      throw Error('Unexpected '+command.action)
    }};
    void (async()=>{const [instance]=await createAgentUi(context).loadInstances();window.controller=mountConfigurationEditor(document.querySelector('main'),context,instance.configurationPort,(body,mount)=>instance.mountConfiguration(body,mount));window.controller.setWorkingDirectory('/first');window.controller.selectCategory('hook');window.controller.activate()})();
  `},bundle:true,write:false,format:'iife',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  const hookCalls=()=>page.evaluate('window.calls.filter(c=>c.action==="codex.config.category"&&c.category==="hook")') as Promise<Array<{cwd:string;fresh?:boolean}>>
  try{
    await page.setContent('<style>[hidden]{display:none!important}</style><main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.locator('[data-hook-detail] h4').getByText('Hook 1',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.calls.some(c=>c.action==="agent.files.list")'),false)
    await assertLocatorText(page.locator('[data-status-message]'), '');assert.equal((await hookCalls()).length,1)
    await assertLocatorInnerText(page.locator('[data-hook-detail]'), /untrusted/)
    await page.evaluate('window.hookVersion=2');await page.locator('[data-reload]').click()
    await page.locator('[data-hook-detail] h4').getByText('Hook 2',{exact:true}).waitFor()
    assert.equal((await hookCalls()).at(-1)?.fresh,true)
    await page.evaluate('window.hookVersion=3;window.controller.invalidate();window.controller.activate(true)')
    await page.locator('[data-hook-detail] h4').getByText('Hook 3',{exact:true}).waitFor()
    assert.equal((await hookCalls()).length,3)
    await page.evaluate('window.controller.setWorkingDirectory("/second")')
    await page.waitForFunction('window.calls.filter(c=>c.category==="hook").at(-1).cwd==="/second"')
    await page.getByText('来源：/second',{exact:true}).waitFor()
    await page.evaluate('window.failHook=true');await page.locator('[data-reload]').click()
    await page.locator('[data-summary-error]').getByText('读取失败：Hook request failed',{exact:true}).waitFor()
    await assertLocatorText(page.locator('[data-status-message]'), '')
    await page.evaluate('window.failHook=false;window.hookVersion=4');await page.getByRole('button',{name:'重试读取',exact:true}).click()
    await page.locator('[data-hook-detail] h4').getByText('Hook 4',{exact:true}).waitFor()
    assert.equal(await page.locator('[data-summary-error]').isVisible(),false)
    await page.evaluate('window.controller.selectCategory("model")')
    await page.getByLabel('默认模型',{exact:true}).waitFor()
    await page.evaluate('window.hookVersion=5;window.controller.invalidate();window.controller.activate(true)')
    await page.waitForFunction('document.querySelector("[data-common]").dataset.queryState==="ready"')
    await page.evaluate('window.controller.selectCategory("hook")')
    await page.locator('[data-hook-detail] h4').getByText('Hook 5',{exact:true}).waitFor()
    assert.equal((await hookCalls()).at(-1)?.fresh,true)
    await page.evaluate('window.holdAgent=true;window.controller.selectCategory("agent")')
    await page.waitForFunction('typeof window.releaseAgent==="function"')
    await assertLocatorInnerText(page.locator('[data-status]'), /正在读取/)
    await page.evaluate('window.controller.selectCategory("hook")')
    await page.locator('[data-hook-detail] h4').getByText('Hook 5',{exact:true}).waitFor()
    await assertLocatorText(page.locator('[data-status-message]'), '')
    await page.evaluate('window.holdModel=true;window.controller.selectCategory("model")')
    await page.waitForFunction('typeof window.releaseModel==="function"')
    await page.evaluate('window.releaseAgent()')
    await assertLocatorInnerText(page.locator('[data-status]'), /正在读取/, 'the old Agent completion must not clear the Model request status')
    await page.evaluate('window.holdModel=false;window.releaseModel()');await page.getByLabel('默认模型',{exact:true}).waitFor()
    await page.getByLabel('默认模型',{exact:true}).fill('unsaved-model')
    await page.evaluate('window.controller.selectCategory("hook");window.controller.activate(true)')
    await page.locator('[data-hook-detail] h4').getByText('Hook 5',{exact:true}).waitFor()
    await page.evaluate('window.holdModel=false;window.controller.selectCategory("model")')
    await page.getByLabel('默认模型',{exact:true}).waitFor();assert.equal(await page.getByLabel('默认模型',{exact:true}).inputValue(),'unsaved-model')
    assert.equal(await page.evaluate('window.controller.hasDrafts()'),true)
  }finally{await browser.close()}
})

caseTest('Codex Agent overview matches declaration and effective counts for legacy and layered sources', {
  category:'unit',reason:'Actual file discovery, role projection, adapter overview and common editor run together in a browser; old metadata, global settings, same-name inactive declarations, readonly fields and failed refreshes retain distinct meanings.',timeout:60_000,
},async()=>{
  const root=await mkdtemp(join(tmpdir(),'codex-agent-counts-')),user=join(root,'user'),project=join(root,'project'),projectRoot=join(project,'.codex')
  let server:ReturnType<typeof createServer>|undefined,browser:Awaited<ReturnType<typeof launchTestBrowser>>|undefined
  try{
    await mkdir(join(user,'agents'),{recursive:true});await mkdir(join(projectRoot,'agents'),{recursive:true})
    const content='[agents]\nmax_depth=2\n[agents.reviewer]\ndescription="Review code"\n'
    await writeFile(join(user,'config.toml'),content)
    await writeFile(join(user,'agents','writer.toml'),'name="writer"\ndescription="Write code"\ndeveloper_instructions="Write carefully"\n')
    await writeFile(join(projectRoot,'config.toml'),'[agents]\nmax_depth=1\n')
    await writeFile(join(projectRoot,'agents','reviewer.toml'),'name="reviewer"\ndescription="Untrusted review"\ndeveloper_instructions="Project only"\n')
    const id='11111111-1111-4111-8111-111111111111',target={tool:'codex' as const,id}
    const fixtures=[]
    for(const version of ['0.155.1','0.160.1','0.161.0']){
      const runtime={target,root:user,version,...(version==='0.161.0'?{nativeAgentLayers:[{root:user,scope:'user' as const},{root:projectRoot,scope:'project' as const,enabled:false,disabledReason:'untrusted fixture'}]}:{})}
      const state=await codexSources(runtime),{inventory}=await agentFiles({action:'agent.files.list',target},runtime,codexSources)
      fixtures.push({version,inventory,documents:state.sources.map(source=>source.document),reviewer:state.roles.find(role=>role.key==='reviewer')!.files[0],inactive:state.declarations?.find(role=>role.key==='reviewer')?.files[0]})
    }
    const script=`
      import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';
      import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
      const fixture=${JSON.stringify(fixtures)}[Number(new URLSearchParams(location.search).get('fixture'))],requests=[];window.requests=requests;window.fixture=fixture;
      const context={signal:new AbortController().signal,setDirty(){},changed(){},terminal:async()=>({context:{cwd:${JSON.stringify(project)},terminals:[]}}),call:async command=>{
        requests.push(command);
        if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};
        if(command.action==='instance.list')return {installations:[{id:${JSON.stringify(id)},kind:'cli',entry:'/fixture/codex',target:'/fixture/codex',configRoot:${JSON.stringify(user)},version:fixture.version,status:'ready'}]};
        if(command.action==='agent.files.list'){if(window.failInventory)throw Error('Agent inventory unavailable');return {inventory:fixture.inventory}};
        if(command.action==='agent.files.read')return {document:fixture.documents.find(document=>document.key===command.key)};
        if(command.action==='config.native.read')return {document:{key:'user_config',path:${JSON.stringify(join(user,'config.toml'))},content:${JSON.stringify(content)},format:'toml',revision:'a'.repeat(64)}};
        if(command.action==='codex.config.category')return {configuration:{model:'fixture',skills:[],mcpServers:[],readAt:new Date().toISOString()}};
        throw Error('Unexpected '+command.action)
      }};
      const [instance]=await createAgentUi(context).loadInstances();await instance.refreshSummary(()=>{});window.instance=instance;
      window.resources=await instance.configurationPort.list('agent',${JSON.stringify(project)});
      window.readSettings=()=>instance.configurationPort.read('agent',window.resources.find(resource=>resource.id===fixture.inventory.settings),${JSON.stringify(project)});
      window.editor=mountConfigurationEditor(document.querySelector('main'),context,instance.configurationPort,()=>{throw Error('Unexpected native route')});window.editor.setWorkingDirectory(${JSON.stringify(project)});window.editor.selectCategory('agent');`
    const compiled=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
    server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');response.end(request.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}</style><main></main><script type="module" src="/app.js"></script>`)})
    server.listen(0,'127.0.0.1');await once(server,'listening');browser=await launchTestBrowser()
    for(let index=0;index<fixtures.length;index++){
      const page:Page=await browser.newPage();page.setDefaultTimeout(5000)
      try{
        await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?fixture=${index}`)
        await page.locator('[data-list] button').first().waitFor()
        const layered:boolean=fixtures[index].version==='0.161.0'
        const summary:AgentCategorySummary=await page.evaluate('window.instance.categories.find(row=>row.category==="agent")')
        assert.deepEqual(summary.counts,layered?[{label:'配置',count:1},{label:'原生启用',count:2},{label:'项目声明／未启用',count:2}]:[{label:'配置',count:2}])
        assert.equal(summary.count,layered?5:2)
        assert.equal(await page.locator('[data-list] button').count(),summary.count)
        await assertLocatorInnerText(page.locator('[data-status-message]'), layered?/项目声明／未启用 2 项 · 配置 1 项 · 原生发现 2 项/:/配置 2 项/)
        assert.equal(await page.evaluate('window.readSettings().then(document=>document.resource.origin.fact)'),'declaration')
        await page.locator(`[data-resource-id="${fixtures[index].reviewer}"]`).click()
        assert.equal(await page.getByLabel('描述',{exact:true}).inputValue(),'Review code')
        assert.equal(await page.getByLabel('描述',{exact:true}).isEditable(),true)
        if(layered){
          assert.deepEqual(await page.locator('[data-source-group]').allTextContents(),['配置声明','原生启用来源','项目声明／未启用／只读'])
          await page.locator(`[data-resource-id="${fixtures[index].inactive}"]`).click()
          assert.equal(await page.getByLabel('描述',{exact:true}).inputValue(),'Untrusted review')
          assert.equal(await page.getByLabel('描述',{exact:true}).isEditable(),false)
          assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isVisible(),false)
        }
        await page.evaluate('window.failInventory=true;window.instance.refreshSummary(()=>{},true)')
        const failed:AgentCategorySummary=await page.evaluate('window.instance.categories.find(row=>row.category==="agent")')
        assert.equal(failed.count,undefined);assert.equal(failed.counts,undefined);assert.match(failed.loadError??'',/Agent inventory unavailable/)
        await page.getByRole('button',{name:'读取配置',exact:true}).click()
        await page.locator('[data-common][data-query-state=error]').waitFor()
        await assertLocatorInnerText(page.locator('[data-status-message]'), /Agent inventory unavailable/)
        assert.equal(await page.evaluate('window.requests.some(request=>request.action.endsWith(".save"))'),false)
      }finally{await page.close()}
    }
  }finally{
    await browser?.close()
    if(server)await new Promise<void>(resolve=>{server!.close(()=>resolve());server!.closeAllConnections()})
    await rm(root,{recursive:true,force:true})
  }
})

caseTest('Codex overview keeps MCP snapshots within their directory and ignores late native results', {
  category:'unit',reason:'Deferred declaration and native responses exercise the actual adapter overview: same-context failures retain prior results, directory changes clear them immediately and old native completions cannot overwrite a newer project.',timeout:30_000,
},async()=>{
  const compiled=await build({stdin:{contents:`
    import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';
    window.requests=[];
    const context={signal:new AbortController().signal,setDirty(){},changed(){},terminal:async()=>({context:{cwd:'/first',terminals:[]}}),call:async command=>{
      window.requests.push(command);
      if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};
      if(command.action==='instance.list')return {installations:[{id:'11111111-1111-4111-8111-111111111111',kind:'cli',entry:'/fixture/codex',target:'/fixture/codex',configRoot:'/user',version:'0.160.1',status:'ready'}]};
      if(command.action==='agent.files.list')return {inventory:{roles:[]}};
      if(command.action==='config.native.read'){
        if(window.holdFiles)await new Promise(resolve=>window.releaseFiles=resolve);
        return {document:{key:'user_config',content:'[mcp_servers.declared]\\ncommand="echo"',revision:'a'.repeat(64),format:'toml',path:'/user/config.toml'}}
      }
      if(command.action==='codex.config.category'){
        if(command.category!=='mcp')return {configuration:{model:'fixture',skills:[]}};
        if(command.cwd==='/first'){
          if(window.failFirst)throw Error('First MCP refresh failed');
          return {configuration:{mcpServers:[{name:'one',tools:1},{name:'two',tools:2}],readAt:'first-read'}}
        }
        if(command.cwd==='/second')return await new Promise((resolve,reject)=>{window.finishSecond=()=>resolve({configuration:{mcpServers:[{name:'late',tools:1},{name:'late-two',tools:2},{name:'late-three',tools:3}],readAt:'second-read'}});window.failSecond=()=>reject(Error('Second MCP failed'))});
        return {configuration:{mcpServers:[{name:'third',tools:1}],readAt:'third-read'}}
      }
      throw Error('Unexpected '+command.action)
    }};
    void (async()=>{const [instance]=await createAgentUi(context).loadInstances();window.instance=instance;await instance.refreshSummary(()=>{})})();
    `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  const snapshot=():Promise<AgentCategorySummary>=>page.evaluate('window.instance.categories.find(row=>row.category==="mcp")')
  try{
    await page.setContent('<main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.waitForFunction('window.instance?.categories.find(row=>row.category==="mcp").observation?.state==="ready"')
    assert.deepEqual((await snapshot()).observation,{state:'ready',count:2,readAt:'first-read'})
    await page.evaluate('window.failFirst=true;window.instance.refreshSummary(()=>{},true)')
    await page.waitForFunction('window.instance.categories.find(row=>row.category==="mcp").observation?.state==="error"')
    assert.deepEqual((await snapshot()).observation,{state:'error',count:2,readAt:'first-read',error:'First MCP refresh failed'})

    await page.evaluate('window.holdFiles=true;window.change=window.instance.setWorkingDirectory("/second",()=>{});void 0')
    const loading=await snapshot();assert.equal(loading.loading,true);assert.equal(loading.count,undefined);assert.equal(loading.counts,undefined);assert.equal(loading.readAt,undefined);assert.equal(loading.observation,undefined)
    await page.evaluate('window.holdFiles=false;window.releaseFiles();window.change')
    await page.waitForFunction('window.instance.categories.find(row=>row.category==="mcp").observation?.state==="loading"')
    assert.equal((await snapshot()).observation?.count,undefined)
    await page.evaluate('window.failSecond()')
    await page.waitForFunction('window.instance.categories.find(row=>row.category==="mcp").observation?.state==="error"')
    const failed=await snapshot();assert.equal(failed.count,1);assert.deepEqual(failed.observation,{state:'error',error:'Second MCP failed'})

    await page.evaluate('window.instance.refreshSummary(()=>{},true)')
    await page.waitForFunction('window.instance.categories.find(row=>row.category==="mcp").observation?.state==="loading"')
    await page.evaluate('window.instance.setWorkingDirectory("/third",()=>{})')
    await page.waitForFunction('window.instance.categories.find(row=>row.category==="mcp").observation?.readAt==="third-read"')
    await page.evaluate('window.finishSecond()')
    assert.deepEqual((await snapshot()).observation,{state:'ready',count:1,readAt:'third-read'})
  }finally{await browser.close()}
})

caseTest('Native Codex category tabs return to the same Agent draft and directory picker receives the typed path', {category:'unit',reason:'Browser mounts the actual Codex adapter module to verify category callbacks bridge native and safe-summary panes without recreating drafts.',timeout:30000},async()=>{
 const doc={key:'a'.repeat(32),path:'/fixture/config.toml',label:'Agent注册',content:'[agents]\nmax_depth = 2\n',revision:'b'.repeat(64),format:'toml',scope:'roles',dialect:'codex'},id='11111111-1111-1111-1111-111111111111'
 const script=`import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';const doc=${JSON.stringify(doc)},id=${JSON.stringify(id)};const ctx={signal:new AbortController().signal,setDirty:dirty=>document.body.dataset.dirty=String(dirty),call:async command=>{if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};if(command.action==='instance.list')return {installations:[{id,name:'Codex',kind:'cli',entry:'/fixture/codex',target:'/fixture/codex',configRoot:'/fixture',version:'0.155.1',status:'ready'}]};if(command.action==='agent.files.list')return {inventory:{target:{tool:'codex',id},root:'/fixture',version:'0.155.1',roles:[],settings:doc.key}};if(command.action==='agent.files.read')return {document:doc};if(command.action==='config.native.read'){if(location.search.includes('unreadable'))throw Error('Fixture config is unreadable');return {document:{key:'user_config',content:'model=\"safe-summary\"',revision:'c'.repeat(64),format:'toml',path:'/fixture/config.toml'}}};if(command.action==='codex.config.category'&&location.search.includes('unreadable'))throw new Error('Fixture config is unreadable');if(command.action==='codex.config.category')return {configuration:{configRoot:'/fixture',model:'safe-summary',skills:[],mcpServers:[]}};throw new Error('Unexpected request '+command.action)},terminal:async command=>{if(command.action==='terminal.list')return {context:{cwd:'/fixture/initial',terminals:[],mode:'local'}};document.querySelector('[data-picked]').textContent=JSON.stringify(command);return {cancelled:true}},changed(){}};const [instance]=await createAgentUi(ctx).loadInstances();await instance.refreshSummary(()=>{});window.overview=instance.categories;const controller=instance.mountConfiguration(document.querySelector('main'),ctx);controller.activate();document.querySelector('[data-pick]').onclick=()=>instance.startup.chooseDirectory('/fixture/typed');`
 const compiled=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
 const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(compiled.outputFiles[0].text)}else{res.setHeader('content-type','text/html; charset=utf-8');res.end(`<style>${uiCss}</style><main></main><button data-pick>选择目录</button><p data-picked></p><script type="module" src="/app.js"></script>`)}});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
 try{await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`);assert.deepEqual(await page.evaluate(()=>(window as unknown as {overview:Array<{category:string;count?:number;counts?:Array<{label:string;count:number}>}>}).overview.filter(item=>['model','skill','mcp'].includes(item.category)).map(item=>({category:item.category,count:item.count}))),[{category:'model',count:2},{category:'skill',count:0},{category:'mcp',count:0}]);await page.getByLabel('最大嵌套深度',{exact:true}).fill('3');await page.getByRole('button',{name:'Model',exact:true}).filter({visible:true}).click();await page.getByText('safe-summary',{exact:true}).waitFor();await page.getByRole('button',{name:'Agent',exact:true}).filter({visible:true}).click();assert.equal(await page.getByLabel('最大嵌套深度',{exact:true}).inputValue(),'3');assert.equal(await page.locator('body').getAttribute('data-dirty'),'true');await page.getByRole('button',{name:'选择目录',exact:true}).click();await assertLocatorInnerText(page.locator('[data-picked]'), JSON.stringify({action:'terminal.choose-directory',cwd:'/fixture/typed'}));await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}/?unreadable=1`);await page.getByLabel('最大嵌套深度',{exact:true}).waitFor();const failed=await page.evaluate(()=>(window as unknown as {overview:Array<{category:string;description:string;loadError?:string;unavailableReason?:string}>}).overview.find(item=>item.category==='model'));assert.match(failed?.loadError??'',/Fixture config is unreadable/);assert.equal(failed?.unavailableReason,undefined)}finally{await browser.close();server.close();await once(server,'close')}
})

caseTest('Codex overview renders its native model while MCP is pending, then reports the actual MCP failure', {category:'unit',reason:'Actual adapter UI receives a gated MCP response and publishes independent category outcomes without replacing missing data with success or an empty inventory.',timeout:30000},async()=>{
 const id='11111111-1111-1111-1111-111111111111'
 const script=`import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';let rejectMcp;const pending=new Promise((_,reject)=>rejectMcp=reject);const ctx={signal:new AbortController().signal,setDirty(){},changed(){},terminal:async()=>({context:{cwd:'/fixture',terminals:[]}}),call:async command=>{if(command.action==='attachment.list')return {removed:[],legacyRemoved:false,attached:[]};if(command.action==='instance.list')return {installations:[{id:${JSON.stringify(id)},kind:'cli',entry:'/fixture/codex',target:'/fixture/codex',configRoot:'/fixture',version:'0.155.1',status:'ready'}]};if(command.action==='config.native.read')return {document:{key:'user_config',content:'model=\"declared-fast-model\"',revision:'c'.repeat(64),format:'toml',path:'/fixture/config.toml'}};if(command.action==='agent.files.list')return {inventory:{roles:[],root:'/fixture',version:'0.155.1'}};if(command.action==='codex.config.category'){if(command.category==='mcp')return pending;return {configuration:command.category==='model'?{model:'native-fast-model'}:{skills:[{name:'real-fixture-skill',path:'/fixture/skills/a/SKILL.md',sourceKey:'skill_fixture',enabled:true}]}}}throw new Error('unexpected '+command.action)}};const [instance]=await createAgentUi(ctx).loadInstances();const draw=()=>document.querySelector('main').textContent=instance.categories.map(row=>row.category+': '+row.description+' count='+row.count+' '+(row.observation?.state??'')+' '+(row.observation?.error??'')).join('\\n');draw();void instance.refreshSummary(draw);document.querySelector('button').onclick=()=>rejectMcp(new Error('MCP native timed out'));`
 const compiled=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',define:{BUNDLE_VERSION:'"fixture"'}})
 const server=createServer((req,res)=>{if(req.url==='/app.js'){res.setHeader('content-type','text/javascript');res.end(compiled.outputFiles[0].text)}else{res.setHeader('content-type','text/html; charset=utf-8');res.end('<main></main><button>Fail MCP</button><script type="module" src="/app.js"></script>')}});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage()
 try{await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`);await page.getByText(/model: 用户配置与所选项目有效结果 count=2/).waitFor();await assertLocatorInnerText(page.locator('main'), /mcp: 用户配置声明 · 原生状态自动查询 count=0 loading/);await assertLocatorInnerText(page.locator('main'), /skill: 原生发现 · 不表示当前会话已加载 count=1/);await page.getByRole('button',{name:'Fail MCP'}).click();await page.getByText(/MCP native timed out/).waitFor();await assertLocatorInnerText(page.locator('main'), /model: 用户配置与所选项目有效结果 count=2/)}finally{await browser.close();server.close();await once(server,'close')}
})

caseTest('Removed Codex records are discoverable for explicit reattachment with the same identity', { category: 'unit', reason: 'Actual Codex UI requests retained records only in the add panel and reattaches by original UUID without recreating or uninstalling the native installation.', timeout: 30_000 }, async () => {
  const id = '11111111-1111-1111-1111-111111111111'
  const script = `import {createAgentUi} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';
    const installation={id:${JSON.stringify(id)},kind:'app',entry:'/fixture/Codex.app',target:'/fixture/Codex.app',status:'ready'};
    let removed=true;const requests=[];window.requests=requests;
    const ctx={signal:new AbortController().signal,setDirty(){},changed:()=>void render(),terminal:async()=>({context:{cwd:'/fixture',terminals:[],mode:'local'}}),call:async command=>{
      requests.push(command);
      if(command.action==='attachment.list')return {removed:removed?[installation.id]:[],legacyRemoved:false,attached:[]};
      if(command.action==='instance.list')return {installations:command.includeRemoved===true||!removed?[installation]:[]};
      if(command.action==='attachment.add'){if(command.id!==installation.id)throw Error('Wrong identity');removed=false;return {}};
      throw Error('Unexpected '+command.action)
    }};
    const adapter=createAgentUi(ctx);let dispose;
    async function render(){dispose?.();const rows=await adapter.loadInstances();document.querySelector('[data-instances]').textContent=rows.map(row=>row.id).join(',')||'removed';dispose=adapter.mountAdoption(document.querySelector('main'),ctx,()=>void render())};void render();`
  const compiled = await build({ stdin: { contents: script, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer((request, response) => { response.setHeader('content-type', request.url === '/app.js' ? 'text/javascript' : 'text/html; charset=utf-8'); response.end(request.url === '/app.js' ? compiled.outputFiles[0].text : `<style>${uiCss}</style><p data-instances></p><main></main><script type="module" src="/app.js"></script>`) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage(); page.setDefaultTimeout(5000)
  const requests = () => page.evaluate(() => (window as unknown as { requests: Array<Record<string, unknown>> }).requests)
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.getByText('removed', { exact: true }).waitFor()
    await page.getByRole('button', { name: '接入 Teams · Codex app · /fixture/Codex.app', exact: true }).click()
    assert.equal((await requests()).some(row => row.action === 'attachment.add'), false)
    await page.getByRole('button', { name: '取消', exact: true }).click()
    await assertLocatorInnerText(page.locator('[data-instances]'), 'removed')
    await page.getByRole('button', { name: '接入 Teams · Codex app · /fixture/Codex.app', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '接入 Teams', exact: true }).click()
    await page.getByText(id, { exact: true }).waitFor()
    await page.getByRole('button', { name: '已接入 · Codex app · /fixture/Codex.app', exact: true }).waitFor()
    const calls = await requests()
    assert.ok(calls.some(row => row.action === 'instance.list' && row.includeRemoved === true))
    assert.ok(calls.some(row => row.action === 'instance.list' && row.includeRemoved === undefined))
    assert.deepEqual(calls.filter(row => !['instance.list', 'attachment.list'].includes(String(row.action))), [{ action: 'attachment.add', id }])
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

caseTest('Codex MCP declarations stay usable while native discovery completes and reopening refreshes automatically', {category:'unit',reason:'The actual shared editor and Codex port receive a deferred native result, preserving a draft and automatically refreshing independent native observations without a new user action.',timeout:30000},async()=>{
  const script=`import {codexConfigurationPort} from './business/domain/agent-adapter-codex/src/client/ui/configuration-port.ts';
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const doc={key:'user_config',content:'[mcp_servers.declared]\\ncommand = "echo"\\n',revision:'a'.repeat(64),format:'toml',path:'/fixture/config.toml'};
    const requests=[];window.requests=requests;
    const port=codexConfigurationPort('11111111-1111-1111-1111-111111111111',async command=>{
      requests.push(command);
      if(command.action==='config.native.read')return {document:doc};
      if(command.action==='codex.config.category')return await new Promise((resolve,reject)=>{window.finishNative=servers=>resolve({configuration:{mcpServers:servers,readAt:new Date().toISOString()}});window.failNative=()=>reject(Error('Native discovery failed'))});
      throw Error('Unexpected '+command.action)
    });
    const context={signal:new AbortController().signal,setDirty(){}};let controller;
    window.reopen=()=>{if(controller){controller.activate(true);return}controller=mountConfigurationEditor(document.querySelector('main'),context,port,()=>{throw Error('Unexpected native editor')});controller.setWorkingDirectory('/fixture/project');controller.selectCategory('mcp');controller.activate()};window.reopen();`
  const compiled=await build({stdin:{contents:script,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');response.end(request.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}</style><main></main><script type="module" src="/app.js"></script>`)})
  server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
    await page.setViewportSize({width: 1050, height: 640})
    await page.addStyleTag({content:'main[data-configuration-editor]{height:600px}'})
    const command=page.getByLabel('命令',{exact:true});await command.fill('kept-draft')
    await page.evaluate(()=>{(window as unknown as {finishNative(value:unknown[]):void}).finishNative([
      {name:'declared',tools:1},{name:'runtime-only',tools:0},
      ...Array.from({length:6},(_,i)=>({ name:'server-'+i,tools:38,pluginId:'long-plugin-name-'.repeat(8) })),
    ])})
    const status = page.locator('[data-configuration-observation]')
    const details = status.locator('[data-observation-details]')
    await assertLocatorInnerText(status.locator('[role=status]'), /^Codex 已发现 8 个 MCP 服务$/)
    await assertLocatorHidden(details)
    const workspace = page.locator('[data-workspace]')
    const before = await workspace.evaluate(el => el.clientHeight)
    await status.getByRole('button',{name:'查看详情'}).click()
    await assertLocatorVisible(details)
    await assertLocatorInnerText(details.locator('thead'), /服务名称\s+工具数\s+来源/)
    await assertLocatorHidden(details.getByRole('columnheader',{name:'连接状态'}))
    await assertLocatorInnerText(details.getByRole('row',{name:/runtime-only/}).locator('td').nth(1), /^0$/)
    assert.ok(await details.evaluate(el => {
      el.scrollTop = el.scrollHeight
      return el.scrollTop > 0 && el.scrollWidth <= el.clientWidth && el.scrollHeight - el.scrollTop <= el.clientHeight + 1
    }))
    assert.ok(await workspace.evaluate(el => el.clientHeight) > before / 2)
    assert.equal(await command.inputValue(),'kept-draft')
    await page.locator('[data-configuration-observation][data-query-state=ready]').waitFor();await assertLocatorInnerText(details, /runtime-only/);assert.equal(await page.locator('[data-list] button').count(),1,'native observations never become writable declaration rows')
    await status.getByRole('button',{name:'收起详情'}).click()
    await assertLocatorHidden(details)
    assert.equal(await workspace.evaluate(el => el.clientHeight), before)
    await page.getByRole('button',{name:'放弃修改',exact:true}).click()
    await page.evaluate(()=>(window as unknown as {reopen():void}).reopen())
    await command.waitFor();assert.equal(await command.inputValue(),'echo')
    await page.evaluate(()=>(window as unknown as {failNative():void}).failNative())
    await page.locator('[data-configuration-observation][data-query-state=error]').waitFor()
    await assertLocatorInnerText(status.locator('[role=status]'), /MCP 状态查询失败/)
    await assertLocatorHidden(details)
    await status.getByRole('button',{name:'查看详情'}).click()
    await assertLocatorInnerText(details, /Native discovery failed/)
    await assertLocatorInnerText(details, /上次查询结果/)
    await assertLocatorInnerText(details, /runtime-only/)
    assert.equal(await command.inputValue(),'echo')
    const requests=await page.evaluate(()=>(window as unknown as {requests:Array<{action:string;fresh?:boolean;cwd?:string}>}).requests.filter(request=>request.action==='codex.config.category'))
    assert.equal(requests.length,2);assert.equal(requests[0].fresh,undefined);assert.equal(requests[1].fresh,true);assert.ok(requests.every(request=>request.cwd==='/fixture/project'))
    await status.getByRole('button',{name:'重试'}).click()
    await page.evaluate(()=>{(window as unknown as {finishNative(value:unknown[]):void}).finishNative([
      {name:'declared',runtimeStatus:'connected',tools:2},{name:'partial',toolsError:'unavailable'},
    ])})
    await assertLocatorInnerText(status.locator('[role=status]'), /^Codex 已发现 2 个 MCP 服务 · 1 项工具列表读取失败$/)
    await assertLocatorVisible(details.getByRole('columnheader',{name:'连接状态'}))
    await assertLocatorInnerText(details.getByRole('row',{name:/declared/}), /declared\s+2\s+已连接/)
    await assertLocatorInnerText(details.getByRole('row',{name:/partial/}), /未提供/)
    await assertLocatorInnerText(details, /工具列表读取失败/)
    assert.doesNotMatch(await details.innerText(), /Native discovery failed|上次查询结果/)
  }finally{await browser.close();server.close();await once(server,'close')}
})
