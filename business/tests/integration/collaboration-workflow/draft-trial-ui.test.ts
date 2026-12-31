// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { validateSource, validatePinnedSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { initialTaskTemplates } from '../../../domain/collaboration-workflow/src/service/default-task-templates.js'
import { builtinTemplate, builtinTemplates } from '../../../domain/collaboration-workflow/src/service/builtin-templates.js'
import { definitionOf, workflowSource } from '../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'
import { observeBrowserReads, launchTestBrowser, assertLocatorInnerText, assertLocatorText, assertLocatorValue, assertLocatorDisabled } from '../../../../engineering/testing/browser.js'


function textContrast(foreground: string, background: string) {
  const luminance = (color: string) => color.match(/\d+(?:\.\d+)?/g)!.slice(0, 3).map(value => Number(value) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0)
  const [low, high] = [luminance(foreground), luminance(background)].sort((a, b) => a - b)
  return (high + .05) / (low + .05)
}

function executionEnvironmentResponse(command:any):any {
  const projectId=command.projectId??'project', binding={projectId,bindingId:'binding-one',revision:2,root:'/workspace/project'}
  if(command.action==='icode.environment.preview')return {available:true,binding,selectionRevision:4,root:binding.root,instance:executionEnvironmentResponse({action:'work.instances'}).instances[0],plan:executionEnvironmentResponse({action:'work.preview'})}
  if(command.action==='binding.list')return {contractVersion:1,selection:{bindingId:binding.bindingId,revision:4},bindings:[binding]}
  if(command.action==='binding.selected')return {contractVersion:1,valid:true,subject:'owner',root:binding.root,binding,selection:{bindingId:binding.bindingId,revision:4}}
  if(command.action==='binding.resolve')return {contractVersion:1,valid:true,subject:'owner',root:binding.root,binding}
  if(command.action==='work.instances')return {contractVersion:1,instances:[{owner:{adapterId:'chrys',instanceId:'test-icode',environment:'local'},name:'iCode',selected:true,capability:{status:'supported'}}]}
  if(command.action==='work.preview')return {available:true,configuration:{role:'builder',model:'test-model'},configurationRevision:'1',instanceRevision:'1',instanceName:'iCode',roleName:'开发者',modelName:'测试模型'}
  if(command.action==='project.members.search')return {contractVersion:1,subject:'owner',projectId,members:[{userId:'owner',username:'负责人',role:'owner'},{userId:'member',username:'协作成员',role:'member'}],hasMore:false,nextCursor:null}
}

caseTest('shared template workspace opens the canvas and preserves selection mode', { category:'unit', reason:'Chromium exercises the real shared region, node details, duplicate labels, responsive layout and select intent with controlled template responses.', timeout:30000 }, async () => {
  const { build } = await import('esbuild')
  const directory=await mkdtemp(join(tmpdir(),'shared-workspace-')),file=join(directory,'ui.js'),browser=await launchTestBrowser()
  const visualDirectory=process.env.ICODE_TEMPLATE_VISUAL_DIR
  if(visualDirectory)await mkdir(visualDirectory,{recursive:true})
  const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}, ordinary=initialTaskTemplates[0], feature=initialTaskTemplates[1]
  const multi=definitionOf(feature.manifest);multi.id='multi-workflow';multi.title='双节点模板';multi.nodes=multi.nodes.slice(0,2);multi.edges=multi.edges.slice(0,1)
  const multiSource=workflowSource(multi), multiValidation=validateSource(multiSource);if(!multiValidation.valid)throw new Error('invalid multi-node fixture')
  const legacy=builtinTemplate('team','project','builtin.direct','1.0.0')!
  const duplicates=['custom-one','custom-two'].map((id,index)=>{const definition=definitionOf(ordinary.manifest);definition.id=id;definition.standards[0].id=`${id}.work`;definition.nodes[0].standard.id=definition.standards[0].id;definition.standards[0].guidance[0]=`  ${definition.standards[0].guidance[0]}  `;definition.standards[0].guidance.push('原样保留\n节点规则');definition.standards[0].inputs={description:{type:'string',required:false,description:'需求说明'}};definition.standards[0].outputs={result:{type:'string',required:false,description:'交付成果'}};const source=workflowSource(definition)+'\n// immutable shared source fixture\n', validation=validateSource(source);if(!validation.valid)throw new Error('invalid duplicate fixture');return {contractVersion:1,template:{id,version:'1.0.0'},revision:1,ownerId:index?'other':'owner',source,manifest:validation.manifest,publishedAt:'2026-11-06T00:00:00Z'}})
  const records=[...initialTaskTemplates.map(item=>({contractVersion:1,template:{id:item.manifest.id,version:item.version},revision:item.revision,ownerId:'builtin',source:item.source,manifest:item.manifest,publishedAt:'2026-11-06T00:00:00Z'})),...duplicates,{contractVersion:1,template:{id:multi.id,version:'9.0.0'},revision:1,ownerId:'owner',source:multiSource,manifest:multiValidation.manifest,publishedAt:'2026-11-06T00:00:00Z'},{contractVersion:1,template:{id:multi.id,version:'1.0.0'},revision:2,ownerId:'owner',source:multiSource,manifest:multiValidation.manifest,publishedAt:'2026-11-06T00:00:00Z'}]
  let wrongSummary=false, repairedSummaryReads=0
  try {
    await build({stdin:{contents:`import {mountSharedWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';import {createElement} from 'react';import {mountReact} from './packages/plugin-sdk/src/ui/workspace/components.tsx';import {PageHeading} from './packages/plugin-sdk/src/ui/workspace/page-heading.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const q=new URLSearchParams(location.search);const context={regionInput:{teamId:'team',projectId:'project',requestIdentity:${JSON.stringify(identity)},canManage:true,canCreate:true,typeOptions:[{id:'feature',name:'功能开发'}],...(q.has('select')?{purpose:'select'}:{}),...(q.has('deep')?{templateId:q.get('deep')==='multi'?'multi-workflow':q.get('deep')==='legacy'?'builtin.direct':'builtin.task.feature',templateVersion:q.get('deep')==='multi'?(q.has('old')?'9.0.0':'1.0.0'):q.get('deep')==='legacy'||q.has('old')?'1.0.0':'${feature.version}'}:{})},signal:new AbortController().signal,appearance:{mode:()=>document.documentElement.dataset.theme==='dark'?'dark':'light',subscribe:callback=>{window.addEventListener('template-test-theme',callback);return()=>window.removeEventListener('template-test-theme',callback)}},setDirty:()=>{},emitIntent:value=>{window.lastIntent=value},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};mountReact(document.getElementById('heading'),context,createElement(PageHeading,{title:'任务模板'}));mountSharedWorkflowLibrary(document.getElementById('app'),context);`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,format:'iife',platform:'browser',outfile:file,logLevel:'silent'})
    const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(6000)
    const browserErrors:string[]=[];page.on('pageerror',error=>browserErrors.push(error.message))
    await page.route('http://127.0.0.1:43234/**',async route=>{
      if(route.request().method()!=='POST'){await route.fulfill({contentType:'text/html',body:'<div class="framework-root"><div class="framework-shell"><div class="shell-workspace"><main class="framework-main"><div class="page-scroll"><div id="heading"></div><div id="app"></div></div></main></div></div></div><script src="/ui.js"></script>'});return}
      const command=route.request().postDataJSON();let result:any
      if(executionEnvironmentResponse(command)!==undefined)result=executionEnvironmentResponse(command)
      else if(command.action==='shared.template.list')result={contractVersion:1,templates:records.map(item=>({template:item.template,revision:item.revision,seriesRevision:item.template.id==='multi-workflow'?2:item.revision,ownerId:item.ownerId,title:item.manifest.title,manifestSha256:item.manifest.manifestSha256,builtin:item.ownerId==='builtin'}))}
      else if(command.action==='shared.template.read'){result=records.find(item=>item.template.id===command.template.id && item.template.version===command.template.version) ?? builtinTemplate('team','project',command.template.id,command.template.version);if(result?.builtin)result={...result,ownerId:'builtin'};if(!result)throw new Error('unknown fixture template');if(command.template.id==='custom-one'){repairedSummaryReads++;if(wrongSummary){wrongSummary=false;result={...result,manifest:{...result.manifest,manifestSha256:'0'.repeat(64)}}}}}
      else if(command.action==='definition.layout')result={validation:validatePinnedSource(command.source,command.manifest)}
      else if(command.action==='definition.validate')result=validateSource(command.source)
      else if(command.action==='trial.snapshot.create')result={contractVersion:1,...command,createdBy:'owner'}
      else if(command.action==='project.access.resolve')result={contractVersion:1,projectId:'project',teamId:'team',subject:'owner',access:'member',permissions:{manage:true}}
      else if(command.action==='task.configuration.effective')result={contractVersion:1,entries:[{typeId:'feature',name:'功能开发'}]}
      else if(command.action==='task.create')result={contractVersion:1,state:'committed',subject:'owner',operationId:command.operationId,data:{task:{projectId:'project',taskId:command.scope.taskId,purpose:'template-trial',title:command.input.title,status:'not-started',templateRef:command.input.templateRef}}}
      else throw new Error(`unexpected action ${command.action}`)
      await route.fulfill({json:{result}})
    })
    await page.route('http://127.0.0.1:43234/ui.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile(file)}))
    await page.goto('http://127.0.0.1:43234/');await page.getByRole('button',{name:'节点 直接处理'}).waitFor().catch(async cause=>{if(visualDirectory)await page.screenshot({path:join(visualDirectory,'initial-failure.png'),fullPage:true});throw new Error(`${cause}\n${browserErrors.join('\n')}\n${await page.locator('body').innerText()}`)})
    const list=page.getByRole('complementary',{name:'任务模板列表'})
    const capture=async(name:string)=>{if(visualDirectory)await page.screenshot({path:join(visualDirectory,name+'.png'),animations:'disabled',fullPage:true})}
    assert.equal(await list.getByRole('button',{name:/^双节点模板/}).count(),1);assert.equal(await list.getByRole('button',{name:/^通用任务/}).count(),3);assert.equal(await list.getByRole('button',{name:/^通用任务 本人维护/}).count(),1);assert.equal(await list.getByRole('button',{name:/^通用任务 其他成员维护/}).count(),1);assert.equal(await list.getByText(/定义 [0-9]/).count(),0)
    assert.equal(await page.getByRole('button',{name:'节点 直接处理'}).getAttribute('aria-pressed'),'true');assert.equal(await page.getByRole('region',{name:'输入依据',exact:true}).isVisible(),true);assert.equal(await page.getByRole('region',{name:'预期产出',exact:true}).isVisible(),true);assert.equal(await page.getByRole('textbox').count(),1);assert.equal(await page.getByRole('heading',{name:'直接处理',exact:true}).count(),1);await capture('ordinary-light')
    await list.getByRole('button',{name:/^功能开发/}).click();await page.getByRole('button',{name:'节点 需求与方案分析'}).waitFor();assert.equal(await page.getByRole('button',{name:'节点 需求与方案分析'}).count(),1);await assertLocatorInnerText(page.getByRole('region',{name:'工作要求',exact:true}), /明确业务目标/)
    await capture('feature-light');assert.equal(await list.getByText('需求与方案分析 → 开发与回归验证 → PR 审查与合入',{exact:true}).count(),1)
    for(const [title,guidance] of [['开发与回归验证','按方案编码'],['PR 审查与合入','执行提交前通用自检']]){await page.getByRole('button',{name:`节点 ${title}`}).click();await assertLocatorInnerText(page.getByRole('region',{name:'工作要求',exact:true}), new RegExp(guidance));await assertLocatorInnerText(page.getByRole('region',{name:'完成条件',exact:true}), /\S/);assert.equal(await page.getByRole('heading',{name:title,exact:true}).count(),1)}
    await list.getByRole('button',{name:/^问题修复/}).click();for(const title of ['定位与根因分析','修复与回归验证','PR 审查与合入'])await page.getByRole('button',{name:`节点 ${title}`}).waitFor();assert.equal(await page.getByRole('heading',{name:'定位与根因分析',exact:true}).count(),1);assert.equal(await page.getByRole('button',{name:'试运行',exact:true}).count(),1);await capture('bug-light');await page.getByRole('button',{name:'完整详情'}).click();await page.getByRole('dialog',{name:'定位与根因分析 · 完整详情'}).getByText('稳定编号',{exact:false}).waitFor();await page.getByRole('dialog',{name:'定位与根因分析 · 完整详情'}).getByRole('button',{name:'Close',exact:true}).click()
    await list.getByRole('button',{name:/^通用任务 本人维护/}).click();await page.getByRole('region',{name:'输入依据',exact:true}).getByText('需求说明',{exact:true}).waitFor();await page.getByRole('region',{name:'预期产出',exact:true}).getByText('交付成果',{exact:true}).waitFor();assert.equal(await page.getByRole('textbox').count(),1);await capture('custom-reading-light');
    await page.getByRole('button',{name:'流程设置',exact:true}).click();const fixedSettings=page.getByRole('dialog',{name:'流程设置',exact:true});await fixedSettings.getByRole('tab',{name:'源码与版本',exact:true}).click();await assertLocatorText(fixedSettings.getByRole('tabpanel').locator('pre'), duplicates[0].source);await fixedSettings.getByRole('tab',{name:'完整定义',exact:true}).click();assert.deepEqual(JSON.parse((await fixedSettings.getByRole('tabpanel').locator('pre').textContent())!),definitionOf(duplicates[0].manifest));assert.equal(await fixedSettings.getByRole('textbox').count(),0);await fixedSettings.getByRole('button',{name:'Close',exact:true}).click();await fixedSettings.waitFor({state:'hidden'})
    const readingLightBackground=await page.getByLabel('搜索任务模板').evaluate(element=>getComputedStyle(element.closest('.ant-input-affix-wrapper')!).backgroundColor)
    await page.evaluate(()=>{document.documentElement.dataset.theme='dark';window.dispatchEvent(new Event('template-test-theme'))});await page.waitForFunction(light=>getComputedStyle(document.querySelector('[aria-label="搜索任务模板"]')!.closest('.ant-input-affix-wrapper')!).backgroundColor!==light,readingLightBackground)
    for(const width of [390,320]){await page.setViewportSize({width,height:844});await page.locator('.workflow-node-groups').evaluate(element=>{element.parentElement!.parentElement!.scrollTop=0;element.closest('.page-scroll')!.scrollTop=0});await capture(`narrow-reading-dark-${width}`);await page.getByRole('region',{name:'预期产出',exact:true}).scrollIntoViewIfNeeded();await page.getByRole('region',{name:'预期产出',exact:true}).getByText('交付成果',{exact:true}).waitFor();assert.equal(await page.getByRole('textbox').count(),1);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await capture(`narrow-reading-dark-${width}-details`)}
    await page.setViewportSize({width:1280,height:900});await page.evaluate(()=>{document.documentElement.dataset.theme='light';window.dispatchEvent(new Event('template-test-theme'))});await page.waitForFunction(light=>getComputedStyle(document.querySelector('[aria-label="搜索任务模板"]')!.closest('.ant-input-affix-wrapper')!).backgroundColor===light,readingLightBackground);await page.locator('.workflow-node-groups').evaluate(element=>{element.parentElement!.parentElement!.scrollTop=0;element.closest('.page-scroll')!.scrollTop=0})
    await list.getByRole('button',{name:/^双节点模板/}).click();await page.getByRole('button',{name:'节点 开发与回归验证'}).click();await assertLocatorInnerText(page.getByRole('region',{name:'工作要求',exact:true}), /按方案编码/)
    await page.getByRole('button',{name:'试运行',exact:true}).click();await page.getByLabel('试运行名称').fill('节点往返');await page.getByLabel('测试需求与输入材料').fill('验证');await page.getByLabel('试运行完成标准').fill('有结果');await page.getByRole('button',{name:'建立试运行任务'}).click();await page.waitForURL(/#projects\?project=project&tab=templates&task=/)
    await page.goto('http://127.0.0.1:43234/?deep=multi');await page.getByRole('button',{name:'节点 开发与回归验证'}).waitFor();assert.equal(await page.getByRole('button',{name:'节点 开发与回归验证'}).getAttribute('aria-pressed'),'true');await page.getByRole('button',{name:/^编\s*辑$/}).click();assert.equal(await page.getByLabel('预期交付').getAttribute('readonly'),null)
    const fields='{"result":{"type":"string","required":false,"description":"交付成果"}}';await page.getByLabel('预期交付').fill(fields);await page.getByRole('button',{name:'节点 需求与方案分析'}).click();assert.notEqual(await page.getByLabel('预期交付').inputValue(),fields);await page.getByRole('button',{name:'节点 开发与回归验证'}).click();assert.equal(await page.getByLabel('预期交付').inputValue(),fields)
    await page.goto('http://127.0.0.1:43234/?deep=multi');await page.getByRole('button',{name:'节点 开发与回归验证'}).waitFor();assert.equal(await page.getByRole('button',{name:'节点 开发与回归验证'}).getAttribute('aria-pressed'),'true');await page.getByRole('button',{name:/^恢复草稿 · 双节点模板/}).click();assert.equal(await page.getByLabel('预期交付').inputValue(),fields)
    await page.getByRole('button',{name:'流程设置',exact:true}).click();const settings=page.getByRole('dialog',{name:'流程设置',exact:true});await settings.getByRole('tab',{name:'完整定义',exact:true}).click()
    const raw=JSON.parse(await settings.getByLabel('完整定义 JSON').inputValue());const selectedDefinition=raw.nodes.find((node:any)=>node.id==='develop-verify'), selectedStandard=raw.standards.find((standard:any)=>standard.id===selectedDefinition.standard.id && standard.version===selectedDefinition.standard.version);selectedStandard.roles.participants=['协作成员'];selectedStandard.roles.confirmers=['验收人'];selectedStandard.configuration={context:{type:'string',required:false,description:'工作上下文'}};selectedDefinition.configuration={context:'保留完整配置'};selectedStandard.inputs.basis={type:'string',required:false,description:'任务目标'};selectedDefinition.inputs.basis={kind:'task',field:'goal'}
    await settings.getByLabel('完整定义 JSON').fill(JSON.stringify({...raw,id:'changed-identity'}));await settings.getByRole('button',{name:'应用到草稿',exact:true}).click();await settings.getByText('完整定义须保留模板稳定编号',{exact:true}).waitFor()
    await settings.getByLabel('完整定义 JSON').fill(JSON.stringify(raw));await settings.getByRole('button',{name:'应用到草稿',exact:true}).click();await settings.waitFor({state:'hidden'})
    const savedDefinition=await page.evaluate(()=>{const key=Object.keys(localStorage).find(key=>key.startsWith('shared-workflow-draft:')&&key.endsWith(':multi-workflow'))!;return JSON.parse(localStorage.getItem(key)!).base});assert.deepEqual(savedDefinition.standards.find((standard:any)=>standard.id===selectedStandard.id && standard.version===selectedStandard.version).roles.participants,['协作成员']);assert.deepEqual(savedDefinition.nodes.find((node:any)=>node.id==='develop-verify').configuration,{context:'保留完整配置'});assert.deepEqual(savedDefinition.nodes.find((node:any)=>node.id==='develop-verify').inputs.basis,{kind:'task',field:'goal'});assert.deepEqual(JSON.parse(await page.getByLabel('预期交付').inputValue()),JSON.parse(fields))
    await page.getByRole('button',{name:'节点 需求与方案分析'}).click();await page.getByRole('button',{name:'添加关系'}).click();await page.getByLabel('关系 2 类型').click();await page.getByText('条件 · 满足输出条件后开展',{exact:true}).last().click();await page.getByLabel('条件 JSON 值').fill('{');await list.getByRole('button',{name:/^功能开发/}).click();await page.getByText('请先修正尚未应用的关系条件，再切换模板').waitFor();await page.getByLabel('条件 JSON 值').fill('null');await page.getByRole('button',{name:'恢复草稿 · 双节点模板',exact:true}).click();await list.getByRole('button',{name:'恢复草稿 · 双节点模板',exact:true}).getByText('需求与方案分析 → 开发与回归验证',{exact:true}).waitFor();const restoredEdges=await page.evaluate(()=>JSON.parse(localStorage.getItem(Object.keys(localStorage).find(key=>key.startsWith('shared-workflow-draft:')&&key.endsWith(':multi-workflow'))!)!).value.edges);assert.equal(restoredEdges.length,2);assert.equal(restoredEdges[1].kind,'conditional');assert.equal(restoredEdges[1].condition.equals,null)
    await page.setViewportSize({width:1280,height:650});const shortHeight=(await page.getByRole('region',{name:'任务模板',exact:true}).boundingBox())!.height
    await page.setViewportSize({width:1280,height:1000});await page.waitForFunction(height=>document.querySelector('[aria-label="任务模板"]')!.getBoundingClientRect().height>height,shortHeight)
    await capture('custom-editable');
    await page.getByLabel('搜索任务模板').fill('不存在的模板');await page.getByText('没有匹配的任务模板',{exact:true}).waitFor();await page.getByLabel('搜索任务模板').clear()
    const lightInputBackground=await page.getByLabel('作业要求',{exact:true}).evaluate(element=>getComputedStyle(element).backgroundColor)
    await page.evaluate(()=>{document.documentElement.dataset.theme='dark';window.dispatchEvent(new Event('template-test-theme'))})
    await page.waitForFunction(light=>getComputedStyle(document.querySelector('[aria-label="作业要求"]')!).backgroundColor!==light,lightInputBackground)
    await capture('custom-dark')
    for(const width of [390,320]){await page.setViewportSize({width,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));assert.equal(await list.isVisible(),true);assert.equal(await page.getByRole('region',{name:'任务流画布'}).isVisible(),true);await page.locator('.workflow-node-groups').evaluate(element=>{element.parentElement!.parentElement!.scrollTop=0;element.closest('.page-scroll')!.scrollTop=0});await capture(`narrow-editing-dark-${width}`);await page.getByRole('region',{name:'预期产出',exact:true}).scrollIntoViewIfNeeded();assert.equal(await page.getByLabel('预期交付').isVisible(),true);await capture(`narrow-editing-dark-${width}-details`)}
    wrongSummary=true;repairedSummaryReads=0;await page.goto('http://127.0.0.1:43234/?recovery=1');const retryRow=list.getByRole('button',{name:/^通用任务 本人维护/});await retryRow.scrollIntoViewIfNeeded();await retryRow.getByText('流程读取失败，点击重试',{exact:true}).waitFor();await retryRow.click();await page.getByRole('region',{name:'输入依据',exact:true}).getByText('需求说明',{exact:true}).waitFor();assert.equal(repairedSummaryReads,2);assert.equal(await retryRow.getByText('流程读取失败，点击重试',{exact:true}).count(),0)
    await page.goto('http://127.0.0.1:43234/?select=1&deep=1');await page.getByRole('button',{name:'节点 需求与方案分析'}).waitFor();assert.equal(await page.getByRole('button',{name:'新建任务模板'}).count(),0)
    await page.getByRole('button',{name:'采用任务模板'}).click();assert.deepEqual(await page.evaluate(()=>({type:(window as any).lastIntent?.type,id:(window as any).lastIntent?.template?.id})),{type:'workflow.apply',id:'builtin.task.feature'})
    await page.goto('http://127.0.0.1:43234/?select=1&deep=1&old=1');await page.getByText('历史版本',{exact:true}).waitFor();await page.getByRole('button',{name:'节点 分析需求'}).waitFor();assert.equal(await page.getByRole('button',{name:'节点 开发实现'}).count(),0);assert.equal(await list.getByRole('button',{name:/^功能开发/}).count(),1);await page.getByRole('button',{name:'采用任务模板'}).click();assert.equal(await page.evaluate(()=>(window as any).lastIntent.template.version),'1.0.0')
    await page.goto('http://127.0.0.1:43234/?select=1&deep=multi&old=1');await page.getByRole('button',{name:'节点 开发与回归验证'}).waitFor();await page.getByText('历史版本',{exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:/^双节点模板/}).getAttribute('aria-pressed'),'true');await page.getByRole('button',{name:'采用任务模板'}).click();assert.equal(await page.evaluate(()=>(window as any).lastIntent.template.version),'9.0.0')
    await page.goto('http://127.0.0.1:43234/?select=1&deep=legacy');await page.getByRole('button',{name:'节点 处理任务'}).waitFor();await page.getByRole('button',{name:'采用任务模板'}).click();assert.deepEqual(await page.evaluate(()=>({id:(window as any).lastIntent.template.id,hash:(window as any).lastIntent.template.manifestSha256})),{id:'builtin.direct',hash:legacy.manifest.manifestSha256});assert.deepEqual(browserErrors,[])
  } finally {await browser.close();await rm(directory,{recursive:true,force:true})}
})

caseTest('shared template trial uses the project enabled type and fixed version', { category:'unit', reason:'Chromium drives the production shared library and trial form against controlled transport responses.', timeout:30000 }, async () => {
  const { build } = await import('esbuild')
  const directory=await mkdtemp(join(tmpdir(),'shared-trial-browser-')),file=join(directory,'ui.js'),browser=await launchTestBrowser()
  const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}, item=initialTaskTemplates[1], template={id:item.manifest.id,version:item.version}
  const input={teamId:'team',projectId:'project',canManage:true,canCreate:true,projects:[{id:'project',name:'项目 A',teamId:'team',canManage:true}],requestIdentity:identity,typeOptions:[{id:'custom-type',name:'自定义工作'}]}, calls:any[]=[]
  const direct=initialTaskTemplates[0], directTemplate={id:direct.manifest.id,version:direct.version}
  let releaseFirst!:()=>void, firstDone!:()=>void, delayFirst=true
  const firstWait=new Promise<void>(resolve=>{releaseFirst=resolve}), firstFinished=new Promise<void>(resolve=>{firstDone=resolve})
  try {
    await build({stdin:{contents:`import {mountSharedWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const context={regionInput:{...${JSON.stringify(input)},canCreate:!location.search.includes('member'),...(location.search.includes('no-project')?{projectId:undefined,teamId:''}:{})},signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},emitIntent:value=>{window.lastIntent=value},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};mountSharedWorkflowLibrary(document.getElementById('app'),context);`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,format:'iife',platform:'browser',outfile:file,logLevel:'silent'})
    const page=await browser.newPage({viewport:{width:1280,height:900}});page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43232/**',async route=>{
      if(route.request().method()!=='POST'){await route.fulfill({contentType:'text/html',body:'<div id="app"></div><script src="/ui.js"></script>'});return}
      const command=route.request().postDataJSON();calls.push(command);let result:any
      if(executionEnvironmentResponse(command)!==undefined)result=executionEnvironmentResponse(command)
      else if(command.action==='shared.template.list')result={contractVersion:1,templates:[{template,revision:1,seriesRevision:1,ownerId:'builtin',title:item.manifest.title,manifestSha256:item.manifest.manifestSha256,builtin:true},{template:directTemplate,revision:1,seriesRevision:1,ownerId:'builtin',title:direct.manifest.title,manifestSha256:direct.manifest.manifestSha256,builtin:true}]}
      else if(command.action==='shared.template.read') { const selected=command.template.id===template.id?item:direct; if(selected===item && delayFirst){delayFirst=false;await firstWait} result={contractVersion:1,template:{id:selected.manifest.id,version:selected.version},revision:1,ownerId:'builtin',source:selected.source,manifest:selected.manifest,publishedAt:'2026-11-06T00:00:00Z'} }
      else if(command.action==='definition.layout')result={validation:validatePinnedSource(command.source,command.manifest)}
      else if(command.action==='definition.validate')result=validateSource(command.source)
      else if(command.action==='trial.snapshot.create')result={contractVersion:1,...command,createdBy:'owner'}
      else if(command.action==='shared.template.publish')result={contractVersion:1,template:command.template,revision:1,ownerId:'owner',source:command.source,manifest:command.manifest,publishedAt:'2026-11-06T00:00:00Z'}
      else if(command.action==='project.template.publish')result={contractVersion:1,projectId:command.projectId,id:item.manifest.id,title:item.manifest.title,category:null,isDefault:false,revision:2,deletedAt:null,source:command.source,manifest:item.manifest,digest:item.manifest.manifestSha256,publishedBy:'owner',publishedAt:'2026-11-06T00:00:00Z'}
      else if(command.action==='project.access.resolve')result={contractVersion:1,projectId:'project',teamId:'team',subject:'owner',access:'member',permissions:{manage:true}}
      else if(command.action==='task.configuration.effective')result={contractVersion:1,entries:[{typeId:'custom-type',name:'自定义工作'}]}
      else if(command.action==='task.create')result={contractVersion:1,state:'committed',subject:'owner',operationId:command.operationId,data:{task:{projectId:'project',taskId:command.scope.taskId,purpose:'template-trial',title:command.input.title,status:'not-started',templateRef:command.input.templateRef}}}
      else throw new Error(`unexpected command ${command.action}`)
      await route.fulfill({json:{result}});if(command.action==='shared.template.read' && command.template.id===template.id) firstDone()
    })
    await page.route('http://127.0.0.1:43232/ui.js',async route=>route.fulfill({contentType:'application/javascript',body:await readFile(file)}))
    await page.goto('http://127.0.0.1:43232/');
    const readTemplate = await observeBrowserReads(page, { action: 'shared.template.read' })
    const staleRead=page.waitForResponse(res=>res.request().method()==='POST'&&res.request().postDataJSON().action==='shared.template.read'&&res.request().postDataJSON().template?.id===template.id);await page.getByRole('button',{name:/^功能开发/}).click();await page.getByRole('button',{name:/^通用任务/}).click()
    await page.getByRole('heading',{name:'通用任务'}).waitFor();releaseFirst();await firstFinished;await staleRead;await readTemplate();assert.equal(await page.getByRole('heading',{name:'通用任务'}).count(),1)
    await page.getByRole('button',{name:/^功能开发/}).click()
    await page.getByRole('button',{name:/^编\s*辑$/}).click();await page.getByLabel('作业要求',{exact:true}).fill('第一处修改')
    await page.getByRole('button',{name:'试运行',exact:true}).click();await page.getByLabel('试运行名称').fill('共享草稿试运行');await page.getByLabel('测试需求与输入材料').fill('核对草稿');await page.getByLabel('试运行完成标准').fill('留下结果');await page.getByRole('button',{name:'建立试运行任务'}).click();await page.waitForURL(/#projects\?project=project&tab=templates&task=/)
    const draftCreate=calls.find(command=>command.action==='task.create');assert.equal(draftCreate.input.templateRef.kind,'draft-snapshot');assert.deepEqual(draftCreate.input.trialBasis.directory,{bindingId:'binding-one',expectedRevision:2,selectionRevision:4});assert.equal(draftCreate.input.typeKey,'custom-type');assert.ok(calls.some(command=>command.action==='trial.snapshot.create'&&command.manifest.standards.some((standard:any)=>standard.guidance.includes('第一处修改'))))

    if(process.env.ICODE_TEMPLATE_VISUAL_DIR){await mkdir(process.env.ICODE_TEMPLATE_VISUAL_DIR,{recursive:true});await page.screenshot({path:join(process.env.ICODE_TEMPLATE_VISUAL_DIR,'feature-copy-editable.png'),animations:'disabled',fullPage:true})}
    await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith('shared-workflow-draft:') && localStorage.getItem(key)?.includes('第一处修改')))
    await page.evaluate(() => { const key=Object.keys(localStorage).find(item=>item.startsWith('shared-workflow-draft:'))!;localStorage.setItem(key,localStorage.getItem(key)!+' ') })
    await page.getByLabel('作业要求',{exact:true}).fill('第二处修改');await page.getByText(/另一处已修改本机草稿/).waitFor()
    assert.equal(await page.evaluate(() => { const key=Object.keys(localStorage).find(item=>item.startsWith('shared-workflow-draft:'))!;return localStorage.getItem(key)!.includes('第二处修改') }),false)
    await page.reload();await page.getByRole('button',{name:/^恢复草稿 · (?:分步推进 · )?功能开发/}).click();await page.getByLabel('作业要求',{exact:true}).fill('恢复后的修改')
    await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith('shared-workflow-draft:') && localStorage.getItem(key)?.includes('恢复后的修改')))
    await page.getByRole('button',{name:'发布版本',exact:true}).click();await page.getByRole('button',{name:/^发\s*布$/}).click();await page.waitForFunction(() => !Object.keys(localStorage).some(key => key.startsWith('shared-workflow-draft:')));assert.ok(calls.some(command=>command.action==='project.template.publish' && command.projectId==='project'))
    await page.getByRole('button',{name:/^功能开发/}).click();await page.getByRole('button',{name:'试运行',exact:true}).click()
    await page.getByLabel('试运行名称').fill('共享模板测试');await page.getByLabel('测试需求与输入材料').fill('核对结果');await page.getByLabel('试运行完成标准').fill('结果可查看');await page.getByRole('button',{name:'建立试运行任务'}).click()
    await page.waitForURL(/#projects\?project=project&tab=templates&task=/)
    await page.getByRole('dialog',{name:'任务模板试运行',exact:true}).waitFor({state:'hidden'});
    const create=calls.find(command=>command.action==='task.create'&&command.input.templateRef.kind==='shared');assert.deepEqual(create.input.trialBasis.directory,{bindingId:'binding-one',expectedRevision:2,selectionRevision:4});assert.deepEqual(create.input.trialBasis.participantIds,['owner']);assert.equal(create.input.typeKey,'custom-type');assert.equal(create.input.templateRef.kind,'shared');assert.equal(create.input.templateRef.manifestSha256,item.manifest.manifestSha256)
    assert.deepEqual(create.input.flow.nodes.map((node:any)=>node.title),['需求与方案分析','开发与回归验证','PR 审查与合入']);assert.deepEqual(create.input.flow.edges,JSON.parse(JSON.stringify(item.manifest.edges)));assert.equal(create.input.templateRef.nodeMapping.length,3)
    await page.goto('http://127.0.0.1:43232/?no-project=1');await page.getByRole('button',{name:'节点 需求与方案分析'}).waitFor();await page.getByRole('button',{name:'试运行',exact:true}).click();assert.equal(await page.getByLabel('试运行名称').count(),0);await page.getByLabel('试运行项目').click();await page.getByText('项目 A',{exact:true}).last().click();await page.getByLabel('试运行名称').waitFor();
    await page.goto('http://127.0.0.1:43232/?member=1');assert.equal(await page.getByRole('button',{name:'新建任务模板',exact:true}).isDisabled(),true)
    await page.getByRole('button',{name:/^功能开发/}).click();assert.equal(await page.getByRole('button',{name:'创建副本',exact:true}).count(),0);await page.getByRole('button',{name:'试运行',exact:true}).click();await page.getByLabel('试运行名称').waitFor()
  } finally {releaseFirst();await browser.close();await rm(directory,{recursive:true,force:true})}
})

caseTest('a historical project template link opens its exact fixed version outside the default directory', { category:'unit', reason:'Chromium exercises an explicit old fixed reference through the production project template region without adding it to the default directory.', timeout:30000 }, async () => {
  const { build }=await import('esbuild')
  const directory=await mkdtemp(join(tmpdir(),'old-template-link-')),file=join(directory,'ui.js'),browser=await launchTestBrowser()
  const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}, fixed=builtinTemplate('team','project','builtin.direct','1.0.0')!
  const input={schema:'project-workflow-library-v1',projectId:'project',teamId:'team',actor:{id:'owner',name:'Owner'},access:'owner',purpose:'manage',templateId:'builtin.direct',templateVersion:'1.0.0',requestIdentity:identity}
  const reads:any[]=[]
  try {
    await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const input=${JSON.stringify(input)};const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,format:'iife',platform:'browser',outfile:file,logLevel:'silent'})
    const page=await browser.newPage();page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43236/**',async route=>{
      if(route.request().method()!=='POST'){await route.fulfill({contentType:'text/html',body:'<div id="app"></div><script src="/ui.js"></script>'});return}
      const command=route.request().postDataJSON();let result:any
      if(command.action==='project.access.resolve')result={contractVersion:1,projectId:'project',teamId:'team',subject:'owner',businessOwnerId:'owner',access:'member',rolesRevision:0,roleIds:['owner'],capabilities:['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage'],permissions:{read:true,manage:true}}
      else if(command.action==='template.list')result={contractVersion:1,templates:builtinTemplates('team','project').map(item=>({...item,title:item.manifest.title,seriesRevision:item.revision}))}
      else if(command.action==='template.read'){reads.push(command.template);result=fixed}
      else if(command.action==='definition.layout')result={validation:validatePinnedSource(command.source,command.manifest)}
      else if(command.action==='definition.validate')result=validateSource(command.source,command.manifest)
      else if(command.action==='task.list')result={contractVersion:1,tasks:[],hasMore:false}
      else throw new Error(`unexpected action ${command.action}`)
      await route.fulfill({json:{result}})
    })
    await page.route('http://127.0.0.1:43236/ui.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile(file)}))
    await page.goto('http://127.0.0.1:43236/');await page.getByRole('button',{name:'节点 处理任务'}).waitFor();assert.ok(reads.length>0);assert.ok(reads.every(ref=>ref.id==='builtin.direct'&&ref.version==='1.0.0'))
    assert.equal(await page.getByLabel('模板版本').count(),1)
  } finally {await browser.close();await rm(directory,{recursive:true,force:true})}
})

caseTest('draft canvas trial freezes commands across a lost response and reload, and history opens the same Task', { category: 'unit', reason: 'Chromium drives the production draft editor, persisted two-step creation and real trial navigation contract against controlled transport responses.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild')
  const directory = await mkdtemp(join(tmpdir(), 'draft-trial-browser-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const input = { schema: 'project-workflow-library-v1', projectId: 'project-one', teamId: 'team-one', actor: { id: 'owner', name: 'Owner' }, access: 'owner', purpose: 'manage', requestIdentity: identity }
  const calls: any[] = [], uploads: string[] = [], textMaterials = Array.from({length: 20}, (_, index) => index === 0 ? `  ${'材'.repeat(1996)}  ` : `${String(index).padStart(2, '0')}${'材'.repeat(1998)}`); let snapshot: any, task: any, loseTaskReply = true
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const input=${JSON.stringify(input)};const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:value=>{window.lastIntent=value}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }); page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43219/**', async route => {
      if (route.request().method() === 'POST') {
        if (route.request().url().endsWith('/content-upload')) { const bytes = route.request().postDataBuffer()!; uploads.push(bytes.toString('utf8')); const { createHash } = await import('node:crypto'); await route.fulfill({ json: { uploaded: true, sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') } }); return }
        const c = route.request().postDataJSON(); calls.push(c); let result: any
        if(executionEnvironmentResponse(c)!==undefined)result=executionEnvironmentResponse(c)
        else if (c.action === 'project.access.resolve') result = { contractVersion: 1, ...input, subject: 'owner', businessOwnerId: 'owner', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true } }
        else if (c.action === 'template.list') result = { contractVersion: 1, templates: [] }
        else if (c.action === 'definition.layout') result = {validation:validatePinnedSource(c.source,c.manifest)}
        else if (c.action === 'definition.validate') result = validateSource(c.source)
        else if (c.action === 'trial.snapshot.create') { snapshot ??= { contractVersion: 1, ...c, createdBy: 'owner', createdAt: 'now' }; result = snapshot }
        else if (c.action === 'task.create') { task ??= { projectId: c.scope.projectId, taskId: c.scope.taskId, purpose: c.input.purpose, title: c.input.title, status: 'not-started', templateRef: c.input.templateRef }; if (loseTaskReply) { loseTaskReply = false; await route.abort('failed'); return } result = { contractVersion: 1, state: 'committed', subject: 'owner', operationId: c.operationId, data: { task } } }
        else if (['task.material.prepare', 'task.material.complete', 'task.material.publish'].includes(c.action)) result = { contractVersion: 1, operationId: c.operationId }
        else if (c.action === 'task.list') result = { contractVersion: 1, tasks: task ? [task] : [], hasMore: false, nextCursor: null }
        else throw new Error(`unexpected browser action ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().endsWith('/ui.js')) await route.fulfill({ contentType: 'text/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43219/')
    await page.getByRole('button', { name: '新建模板', exact: true }).click()
    await page.getByRole('button', { name: '新建试运行', exact: true }).click()
    await page.getByLabel('测试需求与输入材料', { exact: true }).fill('固定试运行输入')
    await page.getByLabel('试运行完成标准', { exact: true }).fill('核对同一任务结果')
    await page.getByLabel('试运行输入材料', { exact: true }).fill(textMaterials.join('\n'))
    await page.getByLabel('试运行文件附件').setInputFiles({ name: 'basis.txt', mimeType: 'text/plain', buffer: Buffer.from('fixed file') })
    await page.getByRole('button', { name: '建立试运行任务', exact: true }).click()
    await page.getByRole('button', { name: '核对并重试原试运行', exact: true }).waitFor()
    await page.locator('.ant-alert-error').waitFor()
    assert.equal(loseTaskReply, false)
    await page.reload()
    await page.getByRole('button', { name: '恢复试运行创建', exact: true }).click()
    await page.getByLabel('重新选择固定附件').setInputFiles({ name: 'basis.txt', mimeType: 'text/plain', buffer: Buffer.from('wrong file') })
    await page.getByRole('button', { name: '核对并重试原试运行', exact: true }).click()
    await page.getByText('请重新选择固定附件 basis.txt 后重试').waitFor()
    await page.getByLabel('重新选择固定附件').setInputFiles({ name: 'basis.txt', mimeType: 'text/plain', buffer: Buffer.from('fixed file') })
    await page.getByRole('button', { name: '核对并重试原试运行', exact: true }).click()
    await page.waitForFunction(() => (window as any).lastIntent?.type === 'experience.navigate')
    const creates = calls.filter(c => c.action === 'task.create'), snapshots = calls.filter(c => c.action === 'trial.snapshot.create')
    assert.equal(creates.length, 3); assert.deepEqual(creates[0], creates[1]); assert.deepEqual(creates[0], creates[2]); assert.deepEqual(snapshots[0], snapshots[1]); assert.equal(creates[0].input.templateRef.kind, 'draft-snapshot'); const fixedBasis = creates[0].input.trialBasis; assert.deepEqual(fixedBasis.participantIds, ['owner']); assert.deepEqual(fixedBasis.materials, []); assert.equal(fixedBasis.materialFiles.length, 20); assert.ok(Buffer.byteLength(JSON.stringify(creates[0])) < 60 * 1024); assert.ok(textMaterials.every(value => uploads.includes(value)));  assert.equal(fixedBasis.files[0].name, 'basis.txt'); assert.equal(fixedBasis.files[0].reference.scope.taskId, task.taskId); assert.equal(calls.filter(c => c.action === 'task.material.prepare').length, 21); assert.equal(calls.filter(c => c.action === 'task.material.publish').length, 21)
    assert.equal(calls.some(c => c.action === 'template.publish'), false)
    await page.getByRole('button', { name: '新建模板', exact: true }).click()
    await page.getByRole('button', { name: '完整定义', exact: true }).click()
    const draft = JSON.parse(await page.getByLabel('完整任务流 JSON').inputValue()); draft.title = 'Later edited draft'; await page.getByLabel('完整任务流 JSON').fill(JSON.stringify(draft)); await page.getByRole('button', { name: '应用到未发布修改', exact: true }).click()
    await page.getByRole('button', { name: '恢复草稿 Later edited draft' }).waitFor()
    await page.reload()
    await page.getByRole('button', { name: '恢复草稿 Later edited draft' }).click()
    assert.equal(await page.getByText('Later edited draft', { exact: true }).count() > 0, true)
    assert.notEqual(JSON.parse(snapshot.source.slice(snapshot.source.indexOf('(') + 1, snapshot.source.lastIndexOf(')'))).title, draft.title)
    await page.getByRole('button', { name: '试运行历史', exact: true }).click()
    await page.getByRole('button', { name: task.title, exact: true }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).lastIntent), { type: 'experience.navigate', page: 'templates', taskId: task.taskId })
    assert.equal(calls.filter(c => c.action === 'task.create').length, 3)
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('trial return uses its fixed shared template and preserves project and draft routes', { category:'unit', reason:'Chromium drives the production trial workspace with controlled fixed references, including mismatched basis and legacy navigation.', timeout:30000 }, async () => {
  const { build } = await import('esbuild')
  const directory=await mkdtemp(join(tmpdir(),'trial-return-')),file=join(directory,'ui.js'),browser=await launchTestBrowser()
  const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}, fixed=builtinTemplate('team-one','project-one','builtin.direct','1.0.0')!
  const input={schema:'project-workflow-library-v1',projectId:'project-one',teamId:'team-one',actor:{id:'owner',name:'Owner'},access:'owner',purpose:'manage',taskId:'trial-one',scene:'normal',requestIdentity:identity,members:[],project:{id:'project-one',teamId:'team-one',name:'Project',teamName:'Team',description:'',repository:'',repositoryUrl:'',ownerId:'owner',isPublic:false,localPath:'/local/project'}}
  const base={id:fixed.template.id,version:fixed.template.version,manifestSha256:fixed.manifest.manifestSha256,nodeMapping:[{templateNodeId:'work',nodeId:'work'}]};let mode:'project'|'draft'|'shared'|'mismatch'='project'
  try {
    await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const input=${JSON.stringify(input)};const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},regions:{mount:(el)=>{el.textContent='试运行任务区域';return ()=>{}}},emitIntent:value=>{window.lastIntent=value},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,format:'iife',platform:'browser',outfile:file,logLevel:'silent'})
    const page=await browser.newPage();page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43235/**',async route=>{
      if(route.request().method()!=='POST'){await route.fulfill({contentType:'text/html',body:'<div id="app"></div><script src="/ui.js"></script>'});return}
      const c=route.request().postDataJSON(), ref=mode==='draft'?{...base,kind:'draft-snapshot',snapshotId:'draft-one'}:mode==='project'?base:{...base,kind:'shared'};let result:any
      if(c.action==='project.access.resolve')result={contractVersion:1,projectId:input.projectId,teamId:input.teamId,subject:'owner',businessOwnerId:'owner',access:'member',rolesRevision:0,roleIds:['owner'],capabilities:['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage'],permissions:{read:true,manage:true}}
      else if(c.action==='template.list')result={contractVersion:1,templates:[]}
      else if(c.action==='task.view.get')result={contractVersion:1,task:{projectId:input.projectId,taskId:input.taskId,purpose:'template-trial',templateRef:ref}}
      else if(c.action==='task.template.get')result={contractVersion:1,template:{templateRef:mode==='mismatch'?{...ref,version:'9.0.0'}:ref,manifest:fixed.manifest,trialBasis:{participantIds:[],materials:[]}}}
      else if(c.action==='task.requirements.get')result={contractVersion:1,requirement:{goal:'目标',completionCriteria:'结果'}}
      else if(c.action==='task.list')result={contractVersion:1,tasks:[],hasMore:false}
      else throw new Error(`unexpected action ${c.action}`)
      await route.fulfill({json:{result}})
    })
    await page.route('http://127.0.0.1:43235/ui.js',async route=>route.fulfill({contentType:'text/javascript',body:await readFile(file)}))
    await page.goto('http://127.0.0.1:43235/?project=1');await page.getByText('试运行任务区域').waitFor();await page.getByRole('button',{name:'返回模板',exact:true}).click();assert.deepEqual(await page.evaluate(()=>(window as any).lastIntent),{type:'experience.navigate',page:'templates',templateId:base.id,templateVersion:base.version})
    await page.getByRole('button',{name:'编辑模板',exact:true}).click();assert.deepEqual(await page.evaluate(()=>(window as any).lastIntent),{type:'experience.navigate',page:'templates',templateId:base.id,templateVersion:base.version})
    mode='draft';await page.goto('http://127.0.0.1:43235/?draft=1');await page.getByText('试运行任务区域').waitFor();await page.getByRole('button',{name:'返回模板',exact:true}).click();assert.deepEqual(await page.evaluate(()=>(window as any).lastIntent),{type:'experience.navigate',page:'templates'});await page.getByRole('button',{name:'编辑模板',exact:true}).click();assert.equal(await page.evaluate(()=>(window as any).lastIntent.templateVersion),'draft')
    mode='shared';await page.goto('http://127.0.0.1:43235/?shared=1');await page.getByText('试运行任务区域').waitFor();await page.getByRole('button',{name:'返回模板',exact:true}).click();assert.equal(new URL(page.url()).hash,`#extension/team-collaboration/task-configuration-center?team=team-one&project=project-one&template=${base.id}&version=${base.version}`)
    mode='mismatch';await page.goto('http://127.0.0.1:43235/?mismatch=1');await page.getByText(/试运行共享模板固定版本或摘要不一致/).waitFor();assert.equal(await page.getByRole('button',{name:'返回模板',exact:true}).isDisabled(),true)
  } finally {await browser.close();await rm(directory,{recursive:true,force:true})}
})

caseTest('real trial stays in template route and explicitly adopts only its structure into a project draft', { category: 'unit', reason: 'The production template region composes a trial task through the public region contract using controlled service responses; this does not claim an installed-client run.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild')
  const { builtinTemplates } = await import('../../../domain/collaboration-workflow/src/service/builtin-templates.js')
  const directory = await mkdtemp(join(tmpdir(), 'trial-workspace-browser-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'b'.repeat(64) }, fixed = builtinTemplates('team-one', 'project-one')[0]
  const input = { schema: 'project-workflow-library-v1', projectId: 'project-one', teamId: 'team-one', actor: { id: 'owner', name: 'Owner' }, access: 'owner', purpose: 'manage', taskId: 'trial-one', nodeId: 'analysis', scene: 'normal', requestIdentity: identity, members: [{ id: 'owner', name: 'Owner' }], project: { id: 'project-one', teamId: 'team-one', name: 'Project', teamName: 'Team', description: '', repository: '', repositoryUrl: '', ownerId: 'owner', isPublic: false, localPath: '/local/project' } }
  const pdfPage = await browser.newPage()
  await pdfPage.setContent('<h1>Fixed source PDF</h1>')
  const sourceBytes = await pdfPage.pdf()
  await pdfPage.close()
  const { createHash } = await import('node:crypto'); let corruptDownload = true, textDownload: 'denied' | 'corrupt' | 'valid' = 'denied'
  const originalFile = { reference: {kind:'task-material',scope:{projectId:'project-one',taskId:'trial-one'},materialId:'file-one',version:1}, name:'source.pdf', contentType:'application/pdf', sizeBytes:sourceBytes.length, sha256:createHash('sha256').update(sourceBytes).digest('hex') }
  const sourceTextBytes = Buffer.from('固定来源文本'), sourceText = { reference: {kind:'task-material',scope:{projectId:'project-one',taskId:'trial-one'},materialId:'text-one',version:1}, name:'source.txt', contentType:'text/plain', sizeBytes:sourceTextBytes.length, sha256:createHash('sha256').update(sourceTextBytes).digest('hex') }
  const ref = { id: fixed.template.id, version: fixed.template.version, manifestSha256: fixed.manifest.manifestSha256, nodeMapping: [{ templateNodeId: 'analysis', nodeId: 'analysis' }] }, calls: any[] = []
  const flow = { nodes: [{ nodeId: 'analysis', nodeType: 'task-analysis', title: '任务分析', ownerId: 'test-member', join: 'all', instructions: '' }, { nodeId: 'extra', title: '补充验证', ownerId: 'test-member', join: 'all', instructions: '核对实际结果' }], edges: [{ id: 'edge-1', from: 'analysis', to: 'extra', kind: 'dependency', label: '前置工作' }] }
  try {
    await build({ stdin: { contents: `import React from 'react';import {createFilePreview} from './framework/client/ui/src/file-preview/service.tsx';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const input=${JSON.stringify(input)};const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},regions:{mount:(el,request)=>{window.region=request;el.textContent='真实任务区域';return ()=>{}}},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:value=>{window.lastIntent=value}};context.filePreview=createFilePreview(context);createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }); page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43220/**', async route => {
      if (route.request().method() === 'POST') {
        if (route.request().url().endsWith('/content')) { const reference = route.request().postDataJSON().reference, isText = reference.materialId === sourceText.reference.materialId; assert.deepEqual(reference, isText ? sourceText.reference : originalFile.reference); if (isText && textDownload === 'denied') { await route.fulfill({ status: 403, json: { code: 'permission-denied' } }); return } const bytes = isText ? textDownload === 'corrupt' ? Buffer.alloc(sourceTextBytes.length, 65) : sourceTextBytes : sourceBytes; await route.fulfill({ body: bytes, headers: { 'content-type': isText ? sourceText.contentType : originalFile.contentType, 'content-length': String(bytes.length), 'x-icode-content-sha256': isText ? sourceText.sha256 : corruptDownload ? 'b'.repeat(64) : originalFile.sha256 } }); return }
        const c = route.request().postDataJSON(); calls.push(c); let result: any
        if(executionEnvironmentResponse(c)!==undefined)result=executionEnvironmentResponse(c)
        else if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: input.projectId, teamId: input.teamId, subject: 'owner', businessOwnerId: 'owner', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true } }
        else if (c.action === 'template.list') result = { contractVersion: 1, templates: [{ ...fixed, title: fixed.manifest.title, seriesRevision: fixed.revision }] }
        else if (c.action === 'binding.list') result = {contractVersion:1, selection:{bindingId:'binding-one',revision:4}, bindings:[{projectId:input.projectId,bindingId:'binding-one',revision:2,root:input.project.localPath}]}
        else if (c.action === 'binding.resolve') result = {contractVersion:1, valid:true, subject:'owner', root:input.project.localPath, binding:{projectId:input.projectId,bindingId:'binding-one',revision:2}}
        else if (c.action === 'task.view.get') result = { contractVersion: 1, task: { projectId: input.projectId, taskId: input.taskId, purpose: 'template-trial', templateRef: ref, flowRevision: 1, requirementRevision: 1 }, requirement: { goal: '已有要求' }, flow }
        else if (c.action === 'task.list') result = { contractVersion: 1, tasks: [{ projectId: input.projectId, taskId: input.taskId, purpose: 'template-trial', templateRef: ref, title: '运行一', status: 'in-progress' }], hasMore: false }
        else if (c.action === 'task.template.get') result = { contractVersion: 1, template: { templateRef: ref, source: fixed.source, manifest: fixed.manifest, trialBasis: { participantIds: ['owner'], materials: ['已有材料'], materialFiles: [sourceText], files: [originalFile], directory: null } } }
        else if (c.action === 'task.flow.get') result = { contractVersion: 1, flow }
        else if (c.action === 'task.requirements.get') result = { contractVersion: 1, requirement:{goal:'已有要求',completionCriteria:'检查成果'} }
        else if (c.action === 'content.list') result = { contractVersion: 1, content: [{id:'result-one',nodeId:'analysis',kind:'result',version:1}], hasMore:false }
        else if (c.action === 'content.get') result = { contractVersion: 1, content: {id:'result-one',nodeId:'analysis',body:{text:'原节点成果'}} }
        else if (c.action === 'trial.snapshot.create') result = { contractVersion: 1, ...c, createdBy: 'owner', createdAt: 'now' }
        else if (c.action === 'task.create') result = { contractVersion:1, state:'committed', subject:'owner', operationId:c.operationId, data:{ task:{projectId:input.projectId, taskId:c.scope.taskId, purpose:'template-trial'} } }
        else if (c.action === 'definition.layout') result = {validation:validatePinnedSource(c.source,c.manifest)}
        else if (c.action === 'definition.validate') result = validateSource(c.source, c.manifest)
        else if (c.action === 'template.read') result = fixed
        else throw new Error(`unexpected action ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().endsWith('/ui.js')) await route.fulfill({ contentType: 'text/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43220/')
    await page.getByText('当前账号无权访问此内容。 材料下载失败（403）').waitFor()
    assert.equal(await page.getByText('真实任务区域').count(), 0)
    assert.equal(await page.getByRole('button',{name:'返回模板',exact:true}).isEnabled(),true)
    await page.getByRole('button', { name: '关闭提示', exact: true }).click()
    await page.getByText('内容读取失败，已关闭提示。').waitFor()
    assert.equal(await page.getByText('当前账号无权访问此内容。 材料下载失败（403）').count(), 0)
    textDownload = 'corrupt'; await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByText('读取失败。 附件摘要不匹配').waitFor()
    assert.equal(await page.getByText('真实任务区域').count(), 0)
    await page.getByRole('button', { name: '关闭提示', exact: true }).click()
    await page.getByText('内容读取失败，已关闭提示。').waitFor()
    assert.equal(await page.getByText('读取失败。 附件摘要不匹配').count(), 0)
    textDownload = 'valid'; await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByText('真实任务区域').waitFor()
    assert.equal(await page.evaluate(() => (window as any).region.input.templateTrial), true)
    assert.equal(await page.evaluate(() => (window as any).region.input.taskId), input.taskId)
    assert.equal(await page.evaluate(() => (window as any).region.input.nodeId), input.nodeId)
    assert.equal(calls.find(c => c.action === 'task.list').input.templateId, fixed.template.id)
    await page.getByText('创建时输入与采用依据', {exact:true}).click(); await page.getByText('材料：已有材料', {exact:true}).waitFor(); await page.getByText('需求：已有要求', {exact:true}).waitFor()
    await page.getByRole('button', { name: '下载', exact: true }).click(); await page.getByText('文件超限或与固定版本不符').waitFor(); corruptDownload = false
    const downloaded = page.waitForEvent('download'); await page.getByRole('button', { name: '下载', exact: true }).click(); assert.equal((await downloaded).suggestedFilename(), 'source.pdf')
    await page.getByRole('button', { name: '从节点重跑' }).click()
    await page.getByLabel('重跑起始节点').click(); await page.getByText('补充验证', { exact: true }).click()
    await page.getByText('任务要求：已有要求', { exact: true }).click()
    const checkbox = page.getByRole('checkbox', { name: /附件：source.pdf/ })
    assert.equal(await checkbox.isChecked(), false)
    await page.getByRole('button', { name: '查看', exact: true }).click()
    const preview = page.getByRole('dialog', { name: '文件预览' })
    if (await page.evaluate(() => navigator.pdfViewerEnabled)) {
      await preview.locator('iframe[title="source.pdf"][src^="blob:"]').waitFor()
    } else {
      await preview.getByText('当前浏览器不支持 PDF 阅读').waitFor()
      assert.equal(await preview.getByRole('button', { name: '下载', exact: true }).isEnabled(), true)
    }
    await preview.getByRole('button', { name: '关闭预览' }).click()
    assert.equal(await checkbox.isChecked(), false)
    await page.getByText('附件：source.pdf · 版本 1', { exact: true }).click()
    await page.getByText('固定来源文本', { exact: true }).click()
    await page.getByLabel('前置成果 analysis').click(); await page.getByText('原节点成果 · result-one', { exact: true }).click()
    await page.getByRole('button', { name: '采用输入并准备任务分析' }).click()
    await page.getByLabel('试运行完成标准', { exact: true }).fill('检查重跑成果')
    await page.getByRole('button', { name: '建立试运行任务', exact: true }).click()
    await page.waitForFunction(() => (window as any).lastIntent?.page === 'templates' && !!(window as any).lastIntent?.taskId)
    const rerun = calls.find(c => c.action === 'task.create')
    assert.deepEqual(rerun.input.trialBasis.directory, {bindingId:'binding-one',expectedRevision:2,selectionRevision:4})
    assert.equal(rerun.input.trialBasis.restart.sourceTaskId, input.taskId)
    assert.deepEqual(rerun.input.trialBasis.restart.adoptedInputs, ['requirement', 'material-file-0', 'file-0']); assert.deepEqual(rerun.input.trialBasis.files, [originalFile]); assert.deepEqual(rerun.input.trialBasis.materialFiles, [sourceText])
    assert.deepEqual(rerun.input.trialBasis.restart.adoptedResults, [{nodeId:'analysis',resultId:'result-one',version:1}])
    assert.deepEqual(rerun.input.flow.nodes.map((node: any) => node.nodeId), ['analysis','extra']); assert.equal(rerun.input.flow.edges.length, 1)
    await page.getByRole('button', { name: '采纳运行结构到草稿' }).click()
    await page.waitForFunction(() => (window as any).lastIntent?.page === 'templates' && !(window as any).lastIntent?.taskId)
    const draft = await page.evaluate(() => { const key = Object.keys(localStorage).find(k => k.startsWith('workflow-canvas-draft:'))!; return JSON.parse(localStorage.getItem(key)!) })
    assert.equal(draft.value.nodes.length, 2); assert.equal(draft.value.nodes[1].title, '补充验证'); assert.equal(draft.value.edges.length, 1)
    assert.equal(JSON.stringify(draft).includes('test-member'), false); assert.equal(JSON.stringify(draft).includes('已有材料'), false); assert.equal(JSON.stringify(draft).includes('已有要求'), false); assert.equal(JSON.stringify(draft).includes('原节点成果'), false); assert.notEqual(draft.base.id, fixed.template.id)
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 })
      const region = page.getByRole('region', { name: '模板调试工作区' })
      assert.equal(await region.evaluate(el => el.scrollWidth <= el.clientWidth), true, 'trial actions must fit their own region')
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'narrow template trial must not overflow the viewport')
    }
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('member submits a fixed-basis project template change and owner loads it for review', { category: 'unit', reason: 'The production canvas, immutable proposal request and owner review are exercised through browser controls against bounded transport fixtures.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild')
  const { newWorkflow, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const directory = await mkdtemp(join(tmpdir(), 'workflow-proposal-browser-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const definition = newWorkflow('project-template'), source = workflowSource(definition), validation = validateSource(source); if (!validation.valid) throw new Error('invalid template fixture')
  const fixed = { contractVersion: 1, projectId: 'p', teamId: 'team', template: { id: definition.id, version: '1.0.0' }, revision: 1, source, manifest: validation.manifest, publishedBy: 'owner', publishedAt: 'now' }, calls: any[] = []
  let proposal: any
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const subject=new URLSearchParams(location.search).get('subject');const identity={contractVersion:1,subject,serviceBindingId:'sha256:'+'c'.repeat(64)},input={schema:'project-workflow-library-v1',projectId:'p',teamId:'team',actor:{id:subject,name:subject},access:subject==='owner'?'owner':'member',purpose:'manage',requestIdentity:identity};const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:()=>{}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } }); page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43221/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON(), subject = JSON.parse(route.request().headers()['x-icode-expected-identity']).subject; calls.push(c); let result: any
        if(executionEnvironmentResponse(c)!==undefined)result=executionEnvironmentResponse(c)
        else if (c.action === 'project.access.resolve') result = { contractVersion:1, projectId:'p', teamId:'team', subject, businessOwnerId:'owner', access:'member', rolesRevision:0, roleIds:subject==='owner'?['owner']:['member'], capabilities:subject==='owner'?['project.manage','workflow.manage','env.use','env.manage','env.prod','testcase.use','testcase.manage','task.use','task.manage']:['env.use','testcase.use','task.use'], permissions:{read:true,manage:subject==='owner'} }
        else if (c.action === 'template.list') result = { contractVersion:1, templates:[{...fixed,title:fixed.manifest.title,seriesRevision:1}] }
        else if (c.action === 'template.read') result = fixed
        else if (c.action === 'definition.layout') result = {validation:validatePinnedSource(c.source,c.manifest)}
        else if (c.action === 'definition.validate') result = validateSource(c.source, c.manifest)
        else if (c.action === 'proposal.submit') { proposal = { contractVersion:1,...c,createdBy:subject,createdAt:'now' }; result = proposal }
        else if (c.action === 'proposal.list') { const { source: _source, manifest: _manifest, ...summary } = proposal; result = {contractVersion:1,proposals:[{...summary,title:proposal.manifest.title}],hasMore:false} }
        else if (c.action === 'proposal.read') result = proposal
        else throw new Error(`unexpected action ${c.action}`)
        await route.fulfill({json:{result}}); return
      }
      if (route.request().url().includes('/ui.js')) await route.fulfill({contentType:'text/javascript',body:await readFile(file)})
      else await route.fulfill({contentType:'text/html',body:'<div id="app"></div><script src="/ui.js"></script>'})
    })
    await page.goto('http://127.0.0.1:43221/?subject=member')
    await page.getByRole('button', {name:'新任务流模板',exact:true}).click()
    await page.getByRole('button', {name:'创建修改稿',exact:true}).click()
    await page.getByLabel('作业要求', {exact:true}).fill('成员提出的验证要求')
    await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith('workflow-canvas-draft:') && localStorage.getItem(key)?.includes('成员提出的验证要求')))
    await page.evaluate(() => { const key = Object.keys(localStorage).find(k => k.startsWith('workflow-canvas-draft:'))!; (window as any).originalDraft = localStorage.getItem(key); localStorage.setItem(key, '{"otherTab":true}') })
    await page.getByRole('button', {name:'检查定义',exact:true}).click()
    await page.getByText('另一处已修改本机草稿，请先恢复并核对', {exact:true}).first().waitFor()
    await page.evaluate(() => { const key = Object.keys(localStorage).find(k => k.startsWith('workflow-canvas-draft:'))!; localStorage.setItem(key, (window as any).originalDraft) })
    await page.getByLabel('作业要求', {exact:true}).fill('成员提出的验证要求与复核')
    await page.getByRole('button', {name:'提交修改稿',exact:true}).click()
    await page.getByRole('dialog').getByRole('button', {name:'提交修改稿',exact:true}).click()
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'))
    assert.equal(proposal.createdBy, 'member'); assert.equal(proposal.basisSha256, fixed.manifest.manifestSha256); assert.match(proposal.source, /成员提出的验证要求与复核/)
    assert.equal(calls.some(c => c.action === 'template.publish'), false)
    await page.goto('http://127.0.0.1:43221/?subject=owner')
    await page.getByRole('button', {name:'新任务流模板',exact:true}).click()
    await page.getByRole('button', {name:'成员修改稿',exact:true}).click()
    await page.getByRole('button', {name:'载入画布审阅',exact:true}).click()
    await page.waitForFunction(() => (document.querySelector('[aria-label="作业要求"]') as HTMLTextAreaElement | null)?.value === '成员提出的验证要求与复核'); assert.equal(await page.getByLabel('作业要求', {exact:true}).inputValue(), '成员提出的验证要求与复核')
    assert.equal(calls.filter(c => c.action === 'proposal.read').length, 1)
  } finally { await browser.close(); await rm(directory, {recursive:true,force:true}) }
})

caseTest('configuration return rechecks permission and preserves project canvas changes made during validation', { category: 'unit', reason: 'Chromium drives the production project canvas and configuration return panel against controlled Owner replies, including revoked permission, an in-flight validation, double clicks and an unchanged successful return; no real native execution is claimed.', timeout: 35000 }, async () => {
  const { build } = await import('esbuild')
  const { newWorkflow } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const directory = await mkdtemp(join(tmpdir(), 'configuration-return-canvas-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const definition = newWorkflow('project-return'), source = workflowSource(definition), validation = validateSource(source)
  if (!validation.valid) throw new Error('Invalid original template')
  const changed = structuredClone(definition); changed.standards[0].guidance = ['iCode 返回的作业要求']
  const draftSource = workflowSource(changed), draftValidation = validateSource(draftSource)
  if (!draftValidation.valid) throw new Error('Invalid returned template')
  const fixed = { contractVersion: 1, projectId: 'project', teamId: 'team', template: { id: definition.id, version: '1.0.0' }, revision: 1, source, manifest: validation.manifest, publishedBy: 'owner', publishedAt: 'now' }
  const basis = { source, manifest: validation.manifest, expectedRevision: 1, template: { ...fixed.template, sourceSha256: validation.manifest.source.sha256, manifestSha256: validation.manifest.manifestSha256 } }
  const draft = { revision: 1, source: draftSource, manifest: draftValidation.manifest, operationId: 'original-draft', savedAt: 'now' }
  const session = { requestId: 'original-request', title: '模板配置', createdAt: '2026-11-07T00:00:00Z', preparation: 'prepared', start: 'started', context: 'loaded', opened: false }
  const calls: any[] = [], errors: string[] = []
  let canApply = true, holdValidation = false, releaseValidation: (() => void) | undefined, enteredValidation = false, markValidationEntered!: () => void
  const validationEntered = new Promise<void>(resolve => { markValidationEntered = resolve })
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'c'.repeat(64)},input={schema:'project-workflow-library-v1',projectId:'project',teamId:'team',actor:{id:'owner',name:'Owner'},access:'owner',purpose:'manage',requestIdentity:identity};window.completedValidations=0;const context={regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init),value=await response.json();if(JSON.parse(init.body).action==='definition.validate')window.completedValidations++;return {response,value}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:()=>{}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } }); page.setDefaultTimeout(6000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('http://127.0.0.1:43222/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON(); calls.push(c); let result: any
        if(executionEnvironmentResponse(c)!==undefined)result=executionEnvironmentResponse(c)
        else if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: 'project', teamId: 'team', subject: 'owner', businessOwnerId: 'owner', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true } }
        else if (c.action === 'template.list') result = { contractVersion: 1, templates: [{ ...fixed, title: definition.title, seriesRevision: 1 }] }
        else if (c.action === 'template.read') result = fixed
        else if (c.action === 'assistant.session.options') result = { title: definition.title, canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode' } }
        else if (c.action === 'assistant.session.list') result = { sessions: [session], hasMore: false }
        else if (c.action === 'assistant.session.get') result = session
        else if (c.action === 'assistant.configuration.draft.get') result = { contractVersion: 1, requestId: session.requestId, canApply, basis, draft }
        else if (c.action === 'definition.layout') result = {validation:validatePinnedSource(c.source,c.manifest)}
        else if (c.action === 'definition.validate') {
          if (holdValidation) { holdValidation = false; enteredValidation = true; markValidationEntered(); await new Promise<void>(resolve => { releaseValidation = resolve }) }
          result = validateSource(c.source, c.manifest)
        } else throw new Error(`Unexpected configuration return action ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().includes('/ui.js')) await route.fulfill({ contentType: 'text/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43222/')
    await page.getByRole('button', { name: definition.title, exact: true }).click()
    await page.getByRole('button', { name: '修改模板', exact: true }).click()
    const originalInstructions = await page.getByLabel('作业要求', { exact: true }).inputValue()
    const openReturn = async () => {
      await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
      await page.getByRole('button', { name: '刷新启动状态', exact: true }).click()
      await page.getByRole('button', { name: '读取返回草稿', exact: true }).click().catch(async cause => { throw new Error(`${cause}\n${await page.locator('body').innerText()}\n${JSON.stringify(calls)}\n${errors.join('\n')}`) })
      await page.getByRole('button', { name: '载入画布审阅', exact: true }).waitFor()
    }
    await openReturn()
    canApply = false
    await page.getByRole('button', { name: '载入画布审阅', exact: true }).click()
    await page.getByText('原模板依据或修改权限已变化，草稿仍可查看', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '载入画布审阅', exact: true }).isDisabled(), true)
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), originalInstructions)
    canApply = true
    await page.getByRole('button', { name: /读取返回草稿$/ }).click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(button => button.textContent === '载入画布审阅' && !button.disabled))
    const validationsBefore = await page.evaluate(() => (window as any).completedValidations)
    holdValidation = true
    await page.getByRole('button', { name: '载入画布审阅', exact: true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click() })
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('The enabled return action did not request validation')), 6000)
      void validationEntered.then(() => { clearTimeout(timeout); resolve() })
    })
    assert.equal(enteredValidation, true)
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
    await page.getByLabel('作业要求', { exact: true }).fill('用户在校验期间修改的要求')
    releaseValidation!()
    await page.waitForFunction(before => (window as any).completedValidations > before, validationsBefore)
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '用户在校验期间修改的要求')
    assert.equal(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('workflow-canvas-draft:')).some(key => JSON.parse(localStorage.getItem(key)!).returnedDraft)), false)
    await page.getByLabel('作业要求', { exact: true }).fill(originalInstructions)
    await openReturn()
    await page.getByRole('button', { name: '载入画布审阅', exact: true }).click()
    await page.waitForFunction(() => (document.querySelector('[aria-label="作业要求"]') as HTMLTextAreaElement)?.value === 'iCode 返回的作业要求')
    assert.equal(calls.some(c => c.action === 'template.publish' || c.action === 'task.create'), false)
    assert.equal(calls.filter(c => c.action === 'assistant.configuration.draft.get').every(c => c.requestId === session.requestId && c.target.scene === 'project-template' && c.target.templateId === definition.id && c.target.projectId === 'project' && c.target.teamId === 'team'), true)
    assert.deepEqual(errors, [])
  } finally { releaseValidation?.(); await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('task and trial environment preparation reject changed directories and unavailable Agents before creation', {category:'unit',reason:'Exercises the common environment reader with controlled public project and Agent ports, including selection races and explicit failures.'},async()=>{
  const {projectExecutionEnvironment}=await import('../../../domain/collaboration-workflow/src/client/ui/project-environment.js')
  const identity={subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)}
  let changed=false,missing=false,unavailable=false,broken=false,previewUnavailable=false,disabledInstance=false
  const call=async(_component:string,raw:unknown)=>{
    const command=raw as any
    if(command.action==='binding.selected'){
      if(broken)throw new Error('directory permission failed')
      const value=executionEnvironmentResponse(command)
      if(missing)return {contractVersion:1,valid:false,diagnostic:'请先设置本机项目根目录。'}
      if(changed)throw new Error('本机项目目录选择已变化，请重新检查')
      return value
    }
    if(command.action==='work.instances'){
      if(unavailable)return {contractVersion:1,instances:[]}
      if(disabledInstance)return {contractVersion:1,instances:[{owner:{adapterId:'chrys',instanceId:'/local/icode',environment:'local'},name:'iCode · 0.36.0',selected:true,disabledReason:'iCode 实例已停用',capability:{status:'unavailable'}}]}
    }
    if(command.action==='work.preview'&&previewUnavailable){
      return {available:false,reason:'当前 iCode 版本尚未验证会话准备或恢复能力。',instanceName:'iCode · 0.29.1'}
    }
    return executionEnvironmentResponse(command)
  }
  const ready=await projectExecutionEnvironment('project',identity,call)
  assert.equal(ready.available,true)
  if(ready.available){assert.equal(ready.selectionRevision,4);assert.equal(ready.binding.revision,2);assert.equal(ready.plan.configuration.model,'test-model')}
  missing=true;assert.deepEqual(await projectExecutionEnvironment('project',identity,call),{available:false,setup:'directory',reason:'请先设置本机项目根目录。'});missing=false
  changed=true;await assert.rejects(projectExecutionEnvironment('project',identity,call),/选择已变化/);changed=false
  unavailable=true
  const noAgent=await projectExecutionEnvironment('project',identity,call)
  assert.equal(noAgent.available,false)
  if(!noAgent.available&&noAgent.setup==='agent'){assert.equal(noAgent.root,'/workspace/project');assert.equal(noAgent.selectionRevision,4);assert.equal(noAgent.binding.bindingId,'binding-one')}else{assert.fail('expected agent setup with preserved directory')}
  unavailable=false
  disabledInstance=true
  const disabled=await projectExecutionEnvironment('project',identity,call)
  assert.equal(disabled.available,false)
  if(!disabled.available&&disabled.setup==='agent'){assert.equal(disabled.root,'/workspace/project');assert.equal(disabled.instanceName,'iCode · 0.36.0');assert.equal(disabled.reason,'iCode 实例已停用')}else{assert.fail('expected disabled agent setup with preserved directory')}
  disabledInstance=false
  previewUnavailable=true
  const previewBlocked=await projectExecutionEnvironment('project',identity,call)
  assert.equal(previewBlocked.available,false)
  if(!previewBlocked.available&&previewBlocked.setup==='agent'){assert.equal(previewBlocked.root,'/workspace/project');assert.equal(previewBlocked.instanceName,'iCode · 0.29.1');assert.equal(previewBlocked.reason,'当前 iCode 版本尚未验证会话准备或恢复能力。')}else{assert.fail('expected preview-blocked agent setup with preserved directory')}
  previewUnavailable=false
  broken=true;await assert.rejects(projectExecutionEnvironment('project',identity,call),/directory permission failed/)
})

caseTest('task configuration waits for an explicit project without reading retired shared or type catalogs', {category:'unit',reason:'The production global page reads its project index once and waits for an explicit project, so another hidden template directory is never opened.'},async()=>{
  const {build}=await import('esbuild'),identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)},actions:string[]=[]
  const built=await build({stdin:{contents:`import {mountTaskConfigurationCenter} from './business/domain/team-collaboration/src/client/ui/task-configuration-center.tsx';import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';mountTaskConfigurationCenter(document.getElementById('root'),{signal:new AbortController().signal,state:projectStateFixture(${JSON.stringify(identity)}),appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty(){},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}}}});`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'browser',format:'iife',write:false,logLevel:'silent'})
  const browser=await launchTestBrowser()
  try{const page=await browser.newPage();await page.route('http://configuration.test/**',async route=>{
    if(route.request().method()!=='POST')return route.fulfill({contentType:'text/html',body:'<main id="root"></main>'})
    const command=route.request().postDataJSON();actions.push(command.action)
    if(!['request-identity','project.list'].includes(command.action))throw Error('unexpected catalog '+command.action)
    await route.fulfill({json:{result:command.action==='request-identity'?identity:{contractVersion:1,projects:[]}}})
  });await page.goto('http://configuration.test');await page.addScriptTag({content:built.outputFiles[0].text});await page.getByText('选择项目查看任务模板',{exact:true}).waitFor();assert.deepEqual(actions,['request-identity','project.list']);assert.equal(await page.getByRole('button',{name:'管理任务类型',exact:true}).count(),0)}finally{await browser.close()}
})

caseTest('returned draft keeps dirty false until manual edit, copy syncs URL and builtin display name, and trial modal closes cleanly', { category: 'unit', reason: 'Chromium drives the production shared template library, assistant copy/return flow, URL sync, dirty state baseline, empty field placeholders, localized file picker and trial modal transition against controlled transport responses.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild')
  const directory = await mkdtemp(join(tmpdir(), 'shared-draft-dirty-url-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const ordinary = initialTaskTemplates[0]
  const builtinRecord = { contractVersion: 1, template: { id: ordinary.manifest.id, version: ordinary.version }, revision: ordinary.revision, ownerId: 'builtin', source: ordinary.source, manifest: ordinary.manifest, publishedAt: '2026-11-06T00:00:00Z' }
  const input = { teamId: 'team', canManage: true, canCreate: true, templateId: ordinary.manifest.id, templateVersion: ordinary.version, projects: [{ id: 'project', name: '项目 A', teamId: 'team', canManage: true }], requestIdentity: identity }
  let session: any, basis: any, currentDraft: any = null
  const errors: string[] = []
  try {
    await build({
      stdin: {
        contents: `
          import {mountSharedWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';
          import {mountAssistantSharedAuthoring} from './business/domain/collaboration-workflow/src/client/ui/assistant-shared-authoring.tsx';
          import {workflowAssistant} from './business/domain/collaboration-workflow/src/client/ui/assistant-page.ts';
          import {workflowAssistantPage} from './packages/internal-collab-ui/src/assistant-pages.ts';
          import {accountIdentityState} from './business/foundation/account-access/src/contract.ts';
          import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style = document.createElement('style'); style.textContent = uiCss; document.head.append(style);
          const runtime = new UiStateRuntime();
          const account = runtime.prepare('account-access', { provides: [accountIdentityState], consumes: [] });
          const identity = ${JSON.stringify(identity)};
          account.provide(accountIdentityState).publish({ identity, identityRevision: 'one' });
          runtime.activate(account);
          const lease = runtime.prepare('collaboration-workflow', { provides: [workflowAssistantPage], consumes: [accountIdentityState] });
          workflowAssistant.install({ state: lease.access, signal: lease.controller.signal, provide: lease.provide.bind(lease) });
          runtime.activate(lease);
          const consumer = runtime.prepare('test-assistant', { provides: [], consumes: [accountIdentityState, workflowAssistantPage] });
          runtime.activate(consumer);
          window.dirty = false;
          window.hashTransitionSawOpenDialog = false;
          window.addEventListener('hashchange', () => {
            if (document.querySelector('[role="dialog"]')) window.hashTransitionSawOpenDialog = true;
          });
          const context = {
            contributionId: 'shared-dirty-url-test',
            regionInput: ${JSON.stringify(input)},
            state: lease.access,
            route: { hash: location.hash },
            signal: new AbortController().signal,
            appearance: { mode: () => 'light', subscribe: () => () => {} },
            setDirty: value => { window.dirty = value; },
            reportError: error => { window.renderError = String(error); },
            observation: {
              tracedJson: async (_n, url, init) => { const response = await fetch(url, init); return { response, value: await response.json() }; },
              tracedFetch: (_n, url, init) => fetch(url, init),
            },
          };
          mountSharedWorkflowLibrary(document.getElementById('app'), context);
          window.readPage = () => consumer.access.read(workflowAssistantPage);
          let dispose;
          window.closeAssistant = () => { dispose?.(); dispose = undefined; };
          window.openAssistant = () => {
            const object = window.readPage().value.object;
            window.closeAssistant();
            dispose = mountAssistantSharedAuthoring(document.getElementById('assistant'), {
              ...context,
              state: consumer.access,
              regionInput: { schema: 'teams-assistant-view-v1', requestIdentity: identity, object, view: 'launch', query: '', mine: true },
              emitIntent: window.closeAssistant,
            });
          };
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    })
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    page.setDefaultTimeout(6000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('http://127.0.0.1:43243/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill(route.request().url().endsWith('/ui.js')
          ? { contentType: 'application/javascript', body: await readFile(file) }
          : { contentType: 'text/html', body: '<div id="app"></div><div id="assistant"></div><script src="/ui.js"></script>' })
        return
      }
      const c = route.request().postDataJSON()
      let result: unknown
      if (executionEnvironmentResponse(c) !== undefined) result = executionEnvironmentResponse(c)
      else if (c.action === 'shared.template.list') result = { contractVersion: 1, templates: [{ template: builtinRecord.template, revision: builtinRecord.revision, seriesRevision: builtinRecord.revision, ownerId: 'builtin', title: builtinRecord.manifest.title, manifestSha256: builtinRecord.manifest.manifestSha256, builtin: true }] }
      else if (c.action === 'shared.template.read') result = builtinRecord
      else if (c.action === 'definition.validate') result = validateSource(c.source, c.manifest)
      else if (c.action === 'assistant.session.options') result = { title: c.target.templateId === 'builtin.task.default' ? '通用任务' : '通用任务 · 副本', canLaunch: true, canModify: c.target.templateId !== 'builtin.task.default', environment: { available: true, instanceName: 'iCode' } }
      else if (c.action === 'assistant.session.list') result = { sessions: session && c.target.templateId === basis?.manifest.id ? [{ ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }] : [], hasMore: false }
      else if (c.action === 'assistant.session.prepare') {
        basis = c.initial.basis
        session = { requestId: c.requestId, title: basis.manifest.title, createdAt: new Date().toISOString(), preparation: 'prepared', context: 'not-loaded', start: 'not-started', opened: false }
        result = session
      }
      else if (c.action === 'assistant.session.start') { session = { ...session, context: 'loaded', start: 'started', native: { sessionId: 'native-dirty-1', cwd: '/work' } }; result = session }
      else if (c.action === 'assistant.session.get') result = { ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }
      else if (c.action === 'assistant.configuration.draft.get') result = { contractVersion: 1, requestId: c.requestId, basis, draft: currentDraft, canApply: true }
      else if (c.action === 'trial.snapshot.create') result = { contractVersion: 1, ...c, createdBy: 'owner' }
      else if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: 'project', teamId: 'team', subject: 'owner', access: 'member', permissions: { manage: true } }
      else if (c.action === 'task.configuration.effective') result = { contractVersion: 1, entries: [{ typeId: 'default', name: '通用任务' }] }
      else if (c.action === 'task.create') result = { contractVersion: 1, state: 'committed', subject: 'owner', operationId: c.operationId, data: { task: { projectId: 'project', taskId: c.scope.taskId, purpose: 'template-trial', title: c.input.title, status: 'not-started', templateRef: c.input.templateRef } } }
      else throw new Error(`unexpected action ${c.action}`)
      await route.fulfill({ json: { result } })
    })
    await page.goto(`http://127.0.0.1:43243/#extension/team-collaboration/task-configuration-center?team=team&project=project&template=builtin.task.default&version=${ordinary.version}`)
    await page.getByRole('heading', { name: '通用任务', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => (window as any).readPage().value.object.title), '通用任务')
    await page.evaluate(() => (window as any).openAssistant())
    const assistantDialog = page.getByRole('dialog')
    await assistantDialog.getByText('通用任务', { exact: true }).first().waitFor()
    await assistantDialog.getByRole('button', { name: '创建副本并调整', exact: true }).click()
    await assistantDialog.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '通用任务 · 副本', exact: true }).waitFor()
    const copyParams = await page.evaluate(() => {
      const params = new URLSearchParams(location.hash.split('?')[1])
      return { draft: params.get('draft'), template: params.get('template'), version: params.get('version') }
    })
    assert.ok(copyParams.draft?.startsWith('workflow-'))
    assert.equal(copyParams.template, copyParams.draft)
    assert.equal(copyParams.version, null)
    assert.equal(await page.getByRole('textbox', { name: '输入依据', exact: true }).inputValue(), '')
    assert.equal(await page.getByRole('textbox', { name: '预期交付', exact: true }).inputValue(), '')
    assert.equal(await page.evaluate(() => (window as any).dirty), false)

    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    const authoringDialog = page.getByRole('dialog')
    await authoringDialog.getByRole('button', { name: '新建会话', exact: true }).click()
    await authoringDialog.getByText('已启动', { exact: true }).first().waitFor()
    const draftDef = definitionOf(basis.manifest)
    draftDef.title = '通用任务 · 副本 v1'
    draftDef.standards[0].guidance = ['由 iCode 返回的新要求']
    const verification = definitionOf(initialTaskTemplates[1].manifest)
    draftDef.standards.push(structuredClone(verification.standards.find(standard => standard.id === 'builtin.standard.pr-review-merge')!))
    draftDef.nodes.push({ ...structuredClone(verification.nodes.find(node => node.id === 'pr-review-merge')!), id: 'quality-review', title: '质量复核' })
    draftDef.edges.push({ id: 'analysis-review', label: '复核', from: draftDef.nodes[0].id, to: 'quality-review', kind: 'dependency' })
    const draftSource = workflowSource(draftDef), draftValidation = validateSource(draftSource)
    if (!draftValidation.valid) throw new Error(`invalid returned draft fixture: ${JSON.stringify(draftValidation.diagnostics)}`)
    currentDraft = { revision: 1, source: draftSource, manifest: draftValidation.manifest, operationId: 'op-clean-1', savedAt: new Date().toISOString() }
    await authoringDialog.getByRole('button', { name: '读取返回草稿', exact: true }).click()
    const applyButton = authoringDialog.getByRole('button', { name: '载入画布审阅', exact: true })
    await applyButton.waitFor()
    const applyClasses = await applyButton.getAttribute('class') ?? ''
    assert.ok(applyClasses.includes('ant-btn-primary'))
    assert.equal(applyClasses.includes('ant-btn-background-ghost'), false)
    await applyButton.click()
    await authoringDialog.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '通用任务 · 副本 v1', exact: true }).waitFor()
    const currentDraftEntry = page.getByLabel('任务模板列表', { exact: true }).getByRole('button', { name: '恢复草稿 · 通用任务 · 副本 v1', exact: true })
    assert.equal(await currentDraftEntry.count(), 1, 'The active draft title must update in the same render as the returned canvas')
    await assertLocatorInnerText(currentDraftEntry, /直接处理 → 质量复核/, 'The sidebar must use the current React draft before any unrelated interaction')
    assert.equal(await page.evaluate(() => (window as any).dirty), false)
    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    await authoringDialog.getByRole('button', { name: '读取返回草稿', exact: true }).click()
    await authoringDialog.getByText('已同步画布', { exact: true }).waitFor()
    assert.equal(await authoringDialog.getByRole('button', { name: '载入画布审阅', exact: true }).count(), 0, 'the exact synchronized revision must not offer another load action')
    await authoringDialog.getByRole('button', { name: 'Close', exact: true }).click()
    await authoringDialog.waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: '试运行', exact: true }).click()
    const trialDialog = page.getByRole('dialog', { name: '任务模板试运行', exact: true })
    await trialDialog.getByLabel('试运行项目').click()
    await page.getByText('项目 A', { exact: true }).last().click()
    await trialDialog.getByRole('button', { name: '选择文件' }).waitFor()
    await page.setViewportSize({ width: 1280, height: 1000 })
    await trialDialog.screenshot({ path: join(directory, 'trial-required-fields.png'), animations: 'disabled' })
    assert.equal(await trialDialog.getByLabel('试运行完成标准').evaluate(element => {
      let scroll = element.parentElement!
      while (getComputedStyle(scroll).overflowY !== 'auto') scroll = scroll.parentElement!
      const field = element.getBoundingClientRect(), viewport = scroll.getBoundingClientRect()
      return scroll.scrollTop === 0 && field.top >= viewport.top && field.bottom <= viewport.bottom
    }), true, 'required trial criteria should fit the initial tall viewport before optional attachments')
    await page.setViewportSize({ width: 1280, height: 720 })

    const submitButton = trialDialog.getByRole('button', { name: '建立试运行任务', exact: true })
    const box = await submitButton.boundingBox()
    assert.ok(box && box.y + box.height <= 720, 'trial submit button must remain visible inside a 720px viewport')
    await trialDialog.getByLabel('试运行名称').fill('无误报试运行')
    await trialDialog.getByLabel('测试需求与输入材料').fill('核对干净草稿不触发未保存离开提示')
    await trialDialog.getByLabel('试运行完成标准').fill('平滑跳转无重叠弹窗')
    await submitButton.click()
    await page.waitForURL(/#projects\?project=project&tab=templates&task=/)
    assert.equal(await page.evaluate(() => (window as any).hashTransitionSawOpenDialog), false)
    assert.equal(await page.evaluate(() => (window as any).dirty), false)

    await page.getByLabel('作业要求', { exact: true }).fill('用户手工新增的未保存编辑')
    await page.waitForFunction(() => (window as any).dirty === true)
    assert.equal(await page.evaluate(() => (window as any).renderError), undefined)
    assert.deepEqual(errors, [])
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('P1-2: workflow node inspector surfaces declared deliverables and launch modal avoids disabled default with multiple unselected sessions', {
  category: 'unit',
  reason: 'Browser regression verifying workflowExperience preserves deliverables so node inspector displays structured deliverable requirements, and WorkflowConfigurationPanel defaults to 新建会话 when multiple unremembered sessions exist instead of dead-ending on a disabled 打开原会话 button.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { definitionOf, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const { initialTaskTemplates } = await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const { validateSource } = await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const directory = await mkdtemp(join(tmpdir(), 'p4c-workflow-deliverables-')), file = join(directory, 'ui.js')
  const browser = await launchTestBrowser()
  try {
    const def = definitionOf(initialTaskTemplates[0].manifest)
    def.id = 'custom-deliverable-template'
    def.title = '含交付物规范模板'
    def.standards[0].inputs = { goal: { type: 'string', required: false, description: '任务目标，作为质量复核的判定依据' } }
    def.standards[0].deliverables = [
      { key: 'design-doc', name: '架构设计文档', kind: 'material', required: true, waivable: false, description: '质量复核结论与检查清单据此，须发布为任务材料并关联到采纳成果' },
    ]
    const source = workflowSource(def), checked = validateSource(source)
    if (!checked.valid) throw new Error('invalid deliverable workflow fixture')
    const sharedRecord = { contractVersion: 1, template: { id: def.id, version: '1.0.0' }, revision: 1, seriesRevision: 1, ownerId: 'owner', source, manifest: checked.manifest }
    await build({
      stdin: {
        contents: `
          import { mountSharedWorkflowLibrary } from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const controller = new AbortController();
          const context = {
            device: 'local', preview: false, contributionId: 'shared-workflow-library', signal: controller.signal,
            regionInput: { teamId: 'team', canManage: true, canCreate: true, purpose: 'manage', projectId: 'project', templateId: '${def.id}', templateVersion: '1.0.0', requestIdentity: { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:${'a'.repeat(64)}' } },
            appearance: { mode: () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', subscribe: callback => {const observer=new MutationObserver(callback);observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});return()=>observer.disconnect()} },
            observation: { tracedJson: async (_n, u, i) => { const response = await fetch(u, i); return { response, value: await response.json() }; }, tracedFetch: (_n, u, i) => fetch(u, i) },
            setDirty: () => {},
            reportError: e => { window.renderError = String(e); },
          };
          mountSharedWorkflowLibrary(document.getElementById('app'), context);
        `,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    })
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } }); page.setDefaultTimeout(10_000)
    await page.route('http://127.0.0.1:43244/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return }
      const c = route.request().postDataJSON() as Record<string, unknown>
      let result: unknown
      if (c.action === 'shared.template.list') result = { contractVersion: 1, templates: [{ template: sharedRecord.template, revision: 1, seriesRevision: 1, ownerId: 'owner', title: def.title, manifestSha256: sharedRecord.manifest.manifestSha256, builtin: false }] }
      else if (c.action === 'shared.template.read') result = sharedRecord
      else if (c.action === 'definition.validate') result = validateSource(String(c.source), c.manifest as never)
      else if (c.action === 'assistant.session.options') result = { title: def.title, canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode', roleName: 'Code', modelName: 'Model' } }
      else if (c.action === 'assistant.session.list') result = {
        sessions: [
          { requestId: 'hist-1', title: def.title, createdAt: '2026-11-26T00:00:00Z', preparation: 'prepared', context: 'loaded', start: 'started', opened: true },
          { requestId: 'hist-2', title: def.title, createdAt: '2026-11-26T01:00:00Z', preparation: 'prepared', context: 'loaded', start: 'started', opened: true },
        ],
        hasMore: false,
      }
      else throw new Error(`unexpected action ${String(c.action)}`)
      await route.fulfill({ json: { result } })
    })
    await page.goto('http://127.0.0.1:43244/')
    await page.addScriptTag({ content: await readFile(file, 'utf8') })
    const deliverables = page.getByRole('region', { name: '交付物要求', exact: true })
    await deliverables.waitFor()
    await deliverables.getByText('架构设计文档', { exact: true }).waitFor()
    await deliverables.getByText('design-doc', { exact: true }).waitFor()
    await deliverables.getByText('材料', { exact: true }).waitFor()
    await deliverables.getByText('必需', { exact: true }).waitFor()
    await deliverables.getByText('不可豁免', { exact: true }).waitFor()
    await deliverables.getByText('质量复核结论与检查清单据此，须发布为任务材料并关联到采纳成果', { exact: true }).waitFor()

    await page.setViewportSize({ width: 1600, height: 1000 })
    await page.evaluate(() => { document.getElementById('app')!.style.cssText = 'padding-top:120px;margin-left:244px;margin-right:24px'; window.dispatchEvent(new Event('resize')) })
    await page.getByRole('button', { name: /^编\s*辑$/ }).click()
    assert.equal(await page.locator('.workflow-node-advanced>summary').evaluate(element => {
      const viewport = element.parentElement!.parentElement!.parentElement!, bounds = viewport.getBoundingClientRect(), summary = element.getBoundingClientRect()
      return viewport.scrollTop === 0 && summary.top >= bounds.top && summary.bottom <= bounds.bottom
    }), true, 'the closed advanced-settings summary must be whole in the initial wide inspector')
    await page.locator('.workflow-node-advanced>summary').click()
    await page.getByLabel('确认要求', { exact: true }).fill('保留高级设置编辑能力')
    await assertLocatorValue(page.getByLabel('确认要求', { exact: true }), '保留高级设置编辑能力')
    for (const mode of ['light', 'dark'] as const) {
      await page.evaluate(mode => { document.documentElement.dataset.theme = mode }, mode)
      await deliverables.getByText('必需', { exact: true }).screenshot({ path: join(process.env.ICODE_TEMPLATE_VISUAL_DIR ?? directory, `required-${mode}.png`), animations: 'disabled' })
      const colors = await deliverables.getByText('必需', { exact: true }).evaluate(element => ({ foreground: getComputedStyle(element).color, background: getComputedStyle(element).backgroundColor }))
      assert.ok(textContrast(colors.foreground, colors.background) >= 4.5, `${mode} required badge must retain readable small-text contrast: ${JSON.stringify(colors)}`)
    }
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.getByLabel('确认要求', { exact: true }).scrollIntoViewIfNeeded()
    await assertLocatorValue(page.getByLabel('确认要求', { exact: true }), '保留高级设置编辑能力')
    await deliverables.getByText('质量复核结论与检查清单据此，须发布为任务材料并关联到采纳成果', { exact: true }).scrollIntoViewIfNeeded()

    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const createBtn = dialog.getByRole('button', { name: '新建会话', exact: true })
    await createBtn.waitFor()
    await page.waitForFunction(() => [...document.querySelectorAll('[role="dialog"] button')].some(b => b.textContent?.trim() === '新建会话' && !(b as HTMLButtonElement).disabled))
    await assertLocatorDisabled(createBtn, false)
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined)
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})
