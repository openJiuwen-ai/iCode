// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, flowTest, checkpoint as assert, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorHidden, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { parseChrysConfiguration } from '@icode-teams/internal-agent-domain/chrys-configuration-fields'
import { isConfigurationSaveBlockedError, isConfigurationSaveUnconfirmedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { at, parseConfiguration, patchConfiguration } from '@icode-teams/internal-agent-adapter-ui/configuration-fields'
import { nativeTemplate } from '../../../domain/agent-resources/src/shared/native-template.js'
import { codexConfigurationSources, validateCodexConfiguration } from '../../../domain/agent-adapter-codex/src/client/configuration-files.js'
import { agentFiles, type AgentFilesRuntime } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { openCodeCategorySources } from '../../../domain/agent-adapter-opencode/src/client/categories.js'
import { validateOpenCodeConfiguration } from '../../../domain/agent-adapter-opencode/src/client/configuration-contract.js'
import { piConfigurationSources, validatePiConfiguration } from '../../../domain/agent-adapter-pi/src/client/configuration-files.js'
import { chrysConfigurationPort } from '../../../domain/agent-adapter-icode/src/client/ui/configuration-port.js'
import { validateModel, parseModel } from '@icode-teams/internal-agent-domain/chrys-model'
import { nativeModels, readNativeModel, saveNativeModel } from '../../../domain/agent-adapter-icode/src/client/configuration/native-model.js'
import { preparePackage } from '../../../domain/agent-resources/src/client/package.js'
import { codexConfigurationPort } from '../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js'
import { openCodeConfigurationPort } from '../../../domain/agent-adapter-opencode/src/client/ui/configuration-port.js'
import { piConfigurationPort } from '../../../domain/agent-adapter-pi/src/client/ui/configuration-port.js'
import { pluginStateErrorCode } from '../../../../framework/shared/plugin-contracts/plugins.js'
import { configurationLibrary } from '../../../foundation/agent-management/src/client/configuration-library.js'
import { configurationTransport, checkConfigurationSave } from '../../../foundation/agent-management/contracts/configuration-transport.js'
import { configurationSaveFailure } from '../../../foundation/agent-management/src/client/ui/configuration-save-feedback.js'
import { shareConfigurationQueries, shareConfigurationRequests } from '@icode-teams/internal-agent-adapter-ui'
import { ConfigurationOperations, configurationSaveRead, configurationSaveScope } from '../../../foundation/agent-management/src/client/configuration-operations.js'
import { testGate } from '../../../../engineering/testing/async.js'
import { configurationResourceStore, configurationPath, sameConfigurationPath, answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationNotCommittedCode, configurationWrite, loadingResult, savedConfiguration, type ConfigurationDocument, type ConfigurationPort } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { configurationLoadPolicy } from '../../../foundation/agent-management/src/client/configuration-load-policy.js'
import { skillResourceGroups, skillResourceSources, skillInventoryCounts, preferredSkillResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { bindObservedOperation, observedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { initializeConfigurationLibrary } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { inspectManagedSkillTarget, installManagedSkill, planManagedSkillInstall } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { sharedSkillAddress } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { USER_SHARED_SKILLS_TARGET } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'

caseTest('New Agent creation waits for configuration details and ignores late enrichment after editing begins', {category:'unit',reason:'A real browser holds list/detail/enrichment promises separately to reproduce creation races without fixed sleeps.',timeout:30_000},async()=>{
  const bundle=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const gate=name=>new Promise(resolve=>{window[name]=resolve});const list=gate('releaseList'),detail=gate('releaseDetail'),enrichment=gate('releaseEnrichment');
    const resource={id:'Code',name:'Code',scope:'user',source:'/config/Code.yaml'};
    const native=()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return 'fixture'}});
    const port={target:'iCode',toolType:'icode',context:{tool:'icode',instance:'/icode',entry:'/icode',configRoot:'/config',version:'0.38',scope:'user'},categories:['agent'],
      async list(){await list;return [resource]},async read(){await detail;return {resource,path:resource.source,content:'original',revision:'1',format:'fixture'}},
      async enrichList(){window.enrichmentStarted=true;await enrichment;window.enrichmentReturned=true;return [{...resource,name:'Late result'}]},
      creation(){return {title:'新建 Agent',nameLabel:'名称',fields:[]}},async create(){throw Error('unexpected save')},groups(){return []},validate(){}};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){document.body.dataset.dirty=String(value)},reportError(e){throw e}},port,native);window.controller.selectCategory('agent');`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main style="height:700px"></main><script type="module" src="/app.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    await page.waitForFunction(()=>!!(window as any).releaseList)
    await page.evaluate(()=>(window as any).releaseList())
    const add=page.getByRole('button',{name:'＋ 新建 Agent',exact:true});await add.waitFor()
    assert.equal(await add.isDisabled(),true,'list arrival does not finish the selected document read')
    await add.dispatchEvent('click')
    assert.equal(await page.locator('[data-new-editor]').isVisible(),false,'the event handler also guards reading')
    await page.locator('[data-list] button').click()
    await page.locator('[data-status-message]').filter({hasText:'当前配置正在读取，请稍后操作'}).waitFor()
    await page.evaluate(()=>(window as any).releaseDetail())
    await page.waitForFunction(()=>!(document.querySelector('[data-add]') as HTMLButtonElement)?.disabled&&(window as any).enrichmentStarted)
    await assertLocatorInnerText(page.locator('[data-status-message]'), '', 'the read guard message ends with its read')
    await add.click();await page.getByRole('textbox',{name:'名称',exact:true}).fill('My draft')
    await page.evaluate(()=>(window as any).releaseEnrichment())
    await page.waitForFunction(()=>(window as any).enrichmentReturned)
    assert.equal(await page.locator('[data-new-editor]').isVisible(),true)
    assert.equal(await page.getByRole('textbox',{name:'名称',exact:true}).inputValue(),'My draft')
    await assertLocatorInnerText(page.locator('[data-list]'), /^Code\n/);assert.doesNotMatch(await page.locator('[data-list]').innerText(),/Late result/)
    assert.equal(await page.locator('body').getAttribute('data-dirty'),'true')
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('Configuration drafts rebind after installation upgrade and reject changed files or ownership', {category:'unit',reason:'Real browser retains draft text across replacement ports, writes only using fresh native metadata and preserves conflicts for export without changing disk.',timeout:30_000},async()=>{
  const bundle=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    let version='0.38',revision=1,content='original';window.writes=[];
    const native=()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return 'fixture'}});
    const port=(v,root='/config')=>({target:'iCode '+v,toolType:'icode',context:{tool:'icode',instance:'/icode',entry:'/icode',configRoot:root,version:v,scope:'user'},categories:['agent'],async list(){return [{id:'Code',name:'Code',scope:'user',source:root+'/Code.yaml'}]},async read(category,resource){return {resource,path:root+'/Code.yaml',content,revision:String(revision),format:'fixture',native:{version:v}}},groups(c,d,text){return [{title:'Agent',fields:[{id:'value',label:'Agent value',value:text}]}]},patch(c,d,text,f,value){return value},validate(){},async save(c,d,text){if(v!==version||d.native.version!==version)throw Error('old installation');if(d.revision!==String(revision))throw Error('file changed');window.writes.push(v);content=text;revision++;return {...d,content,revision:String(revision)}}});
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){document.body.dataset.dirty=String(value)},reportError(e){throw e}},port(version),native);controller.selectCategory('agent');
    window.upgrade=(change,root)=>{version=String(Number(version)+0.01);if(change){content='external edit';revision++}controller.rebindConfiguration(port(version,root),native)};window.disk=()=>content;`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main style="height:700px"></main><script type="module" src="/app.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    await page.getByLabel('Agent value').fill('kept draft');await page.evaluate(()=>(window as any).upgrade(false))
    await page.waitForFunction(()=>document.querySelector('[data-common]')?.getAttribute('data-query-state')==='ready'&&document.querySelector('[data-target]')?.textContent==='iCode 0.39')
    assert.equal(await page.getByLabel('Agent value').inputValue(),'kept draft');await page.getByLabel('Agent value').fill('continued editing');await page.getByRole('button',{name:'保存到当前 Agent'}).click()
    await page.waitForFunction(()=>document.body.dataset.dirty==='false');assert.equal(await page.evaluate(()=>(window as any).disk()),'continued editing');assert.deepEqual(await page.evaluate(()=>(window as any).writes),['0.39'])
    await page.getByLabel('Agent value').fill('conflicting draft');await page.evaluate(()=>(window as any).upgrade(true));await page.getByRole('status').filter({hasText:'草稿存在冲突'}).waitFor()
    assert.equal(await page.getByLabel('Agent value').inputValue(),'conflicting draft');await page.getByRole('button',{name:'保存到当前 Agent'}).click();await page.getByRole('alert').filter({hasText:'不能直接覆盖'}).waitFor();assert.equal(await page.evaluate(()=>(window as any).disk()),'external edit')
    const download=page.waitForEvent('download');await page.getByRole('button',{name:'导出草稿'}).click();assert.equal((await download).suggestedFilename(),'agent-configuration-drafts.json')
    await page.evaluate(()=>(window as any).upgrade(false,'/other-owner'));await page.getByRole('status').filter({hasText:'配置目录或归属已变化'}).waitFor();await page.getByRole('button',{name:'保存到当前 Agent'}).click()
    assert.equal(await page.getByLabel('Agent value').inputValue(),'conflicting draft');assert.equal(await page.evaluate(()=>(window as any).writes.length),1)
    await page.getByLabel('Agent value').fill('continued editing');await page.getByRole('button',{name:'保存到当前 Agent'}).click();assert.equal(await page.evaluate(()=>(window as any).writes.length),1,'reverting text cannot remove the ownership fence');assert.equal(await page.locator('body').getAttribute('data-dirty'),'true')
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

for (const linked of [false, true]) flowTest(`Editing an installed shared Skill preserves its package and binding and keeps update conflict protection (linked root: ${linked})`, { category: 'business', timeout: 60000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'shared-skill-business-'))
  const observed = observedTestContext('shared-skill-edit'), managerDir = join(root, 'plugins/agent-management/data'), resourceDir = join(root, 'plugins/agent-resources/data')
  const home = join(root, 'home'), agents = join(home, '.agents'), configRoot = join(root, 'config'), builtinDirectory = join(root, 'builtin')
  const content = '---\nname: review\ndescription: Review\ncustom: keep\n---\nOriginal\n', changed = content.replace('Original', 'Edited locally')
  const entry = await realpath(process.execPath), target = { entry, target: entry, configRoot, version: '0.38.0' }
  try {
    await mkdir(managerDir, { recursive: true }); await mkdir(configRoot); await mkdir(builtinDirectory); await mkdir(home)
    if (linked) {
      const physical = join(root, 'external')
      await mkdir(physical)
      await symlink(physical, agents, process.platform === 'win32' ? 'junction' : 'dir')
    }
    await initializeConfigurationLibrary(resourceDir)
    const source = join(resourceDir, 'copies', 'review'); await mkdir(source, { recursive: true }); await writeFile(join(source, 'SKILL.md'), content)
    const store = configurationResourceStore(resourceDir)
    const created = await store.save({ category: 'skill', name: 'review', toolType: null, payload: { kind: 'skill', directory: source, content } }, null)
    const card = created.resources[0]!, identity = { resourceId: card.id, serviceOrigin: 'local', name: 'review', version: '1.0.0' }
    await installManagedSkill(resourceDir, source, agents, 'review', identity)
    await store.bind({ resourceId: card.id, target: USER_SHARED_SKILLS_TARGET, nativeId: sharedSkillAddress(await realpath(agents), 'review'), category: 'skill', appliedRevision: card.revision }, created.revision!)
    const catalogBefore = await store.read(), markerPath = join(agents, 'skills/review/.teams-resource.json'), markerBefore = await readFile(markerPath, 'utf8')
    ;(globalThis as any).BUNDLE_VERSION = 'test'
    const management = (await import('../../../foundation/agent-management/src/client/index.js')).default
    await management(observed.context, { lifecycle: 'installation-validation', dataDir: managerDir, extensions: testAgentExtensions() })
    const service = observed.context.get('agent-management') as { call(request: unknown, call: any): Promise<any> }
    const invalidations: string[] = []
    const native = async (component: string, input: any): Promise<unknown> => {
      const id = component === 'agent-adapter-icode' ? 'chrys' : component.replace('agent-adapter-', '')
      if (input.action === 'adapter.describe') return { id, name: id, uiBundleId: component, actions: ['chrys.configuration.*', 'configuration.invalidate'] }
      const command = input.command
      if (command.action === 'configuration.invalidate') { invalidations.push(id); return { invalidated: true } }
      if (id !== 'chrys') throw new Error('Unexpected adapter query')
      if (command.action === 'adapter.probe') return { status: { installed: true, discovery: { state: 'single', selected: entry, installations: [{ ...target, method: 'external', paths: { config: { path: configRoot, confidence: 'verified' } } }] } } }
      return chrysConfiguration(command, { HOME: home, USERPROFILE: home }, undefined, undefined, { builtinDirectory, protectedPrompts: false })
    }
    const saving=bindObservedOperation(flow,()=>observed.records,{name:'agent.management.call',componentId:'agent-management',terminal:'ok',checkpoints:{result:{event:'operation.completed',attributes:{name:'agent.management.call',action:'adapter.call'}}}})
    const transport = configurationTransport(<T>(request: Record<string, unknown>) => (request.action==='adapter.call'&&request.operationId?saving.run(()=>service.call(request,native)):service.call(request,native)) as Promise<T>, 'chrys')
    const port = shareConfigurationQueries(chrysConfigurationPort(target, transport))
    let document!: ConfigurationDocument
    await flow.precondition('the installed shared file has an editable exact-source snapshot', async (check: Assertions) => {
      const rows = await port.list('skill')
      document = await port.read('skill', rows.find(row => row.id === 'shared_review')!)
      check.equal(document.readOnly, false); check.ok(document.sharedSkillEdit); check.equal(port.canRemove?.('skill', document), false)
    })
    const library = configurationLibrary(port, { ...store, isAcquired: async () => true }, JSON.stringify(['chrys', entry]))
    await library.read()
    await saving.checkpoint('result', async (check: Assertions) => {
      const saved = await library.save('skill', document, changed)
      check.equal(saved.content, changed); check.equal(saved.path, document.path); check.equal(saved.change?.target.scope, 'shared')
      check.equal(await readFile(join(agents, 'skills/review/SKILL.md'), 'utf8'), changed)
      check.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), content)
      check.equal(await readFile(markerPath, 'utf8'), markerBefore)
      check.deepEqual(await store.read(), catalogBefore)
      check.ok(invalidations.includes('chrys')); check.ok(invalidations.includes('codex'))
      check.equal((await inspectManagedSkillTarget(agents, 'review', identity)).status, 'local-modified')
      await check.rejects(planManagedSkillInstall(resourceDir, source, agents, 'review', identity), /modified|修改/)
      await check.rejects(readFile(join(configRoot, 'skills/review/SKILL.md')), { code: 'ENOENT' })
    })
    await observedOperation(flow, () => observed.records, { name: 'agent.management.call', componentId: 'agent-management', terminal: 'error' }, async (check: Assertions) => {
      await check.rejects(service.call({ action: 'adapter.call', adapterId: 'chrys', command: { action: 'chrys.configuration.save', target, kind: 'skill', key: 'shared_review', content, expectedRevision: document.revision, sharedEdit: document.sharedSkillEdit } }, native), /已被修改/)
      check.equal(await readFile(join(agents, 'skills/review/SKILL.md'), 'utf8'), changed)
    })
  } finally { await observed.context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Native removal preserves the adapter change receipt only after confirming the current revision', {
  category: 'unit', reason: 'The shared dispatcher combines read-only removal planning and revision fencing with the adapter-owned change receipt; stale confirmation must never invoke removal.'
}, async () => {
  const resource = { id: 'model/test', name: 'test', scope: 'user' }
  const document: ConfigurationDocument = { resource, revision: 'current', content: '{}', format: 'json', native: {} }
  const change = savedConfiguration({ tool: 'pi', instance: 'test', scope: 'user' }, 'model', 'removed')
  let removals = 0
  const port = {
    toolType: 'pi', read: async () => document,
    remove: async (_category: string, current: ConfigurationDocument) => { assert.equal(current, document); removals++; return change }
  } as unknown as ConfigurationPort
  const request = { action: 'configuration.application', category: 'model', resource }
  assert.deepEqual(await answerConfigurationApplication(port, { ...request, operation: 'removal-plan' }), { revision: 'current' })
  assert.equal(removals, 0)
  assert.deepEqual(await answerConfigurationApplication(port, { ...request, operation: 'remove', expectedRevision: 'stale' }), { removed: false, changed: true })
  assert.equal(removals, 0)
  const result = await answerConfigurationApplication(port, { ...request, operation: 'remove', expectedRevision: 'current' }) as { removed: boolean; change: unknown }
  assert.equal(result.removed, true)
  assert.equal(result.change, change)
  assert.equal(removals, 1)
})

caseTest('Skill presentation groups native identities and file aliases without guessing scope precedence', {category:'unit',reason:'Adapter-owned identity fixtures distinguish aliases, independent same-name files, unrelated display labels and explicit native activation without changing writable addresses.'},()=>{
  const resources=[
    {id:'global',name:'Review',scope:'全局',skill:{key:'review',sourceId:'/global/SKILL.md'}},
    {id:'project',name:'Review',scope:'项目',skill:{key:'review',sourceId:'/project/SKILL.md'}},
    {id:'alias',name:'Alias',scope:'链接',skill:{key:'alias',sourceId:'/global/SKILL.md'}},
    {id:'alias-project',name:'Alias',scope:'项目',skill:{key:'alias',sourceId:'/other/SKILL.md'}},
    {id:'unrelated',name:'Review',scope:'用户',skill:{key:'different',sourceId:'/different/SKILL.md'}},
    {id:'settings',name:'Review',scope:'发现路径'},
  ]
  const groups=skillResourceGroups(resources)
  assert.deepEqual(groups.map(group=>group.map(item=>item.id)),[['global','project','alias','alias-project'],['unrelated'],['settings']])
  assert.deepEqual(skillResourceSources(groups[0]!).map(group=>group.map(item=>item.id)),[['global','alias'],['project'],['alias-project']])
  assert.deepEqual(skillInventoryCounts(resources),{count:3,sources:5})
  assert.equal(preferredSkillResource(groups[0]!)?.id,'global','project scope alone does not prove native precedence')
  const confirmed={...resources[1]!,origin:{id:'native-project',fact:'effective' as const,scope:'project' as const,access:'read-only' as const,activation:'effective' as const}}
  assert.equal(preferredSkillResource([resources[0]!,confirmed])?.id,'project')
  assert.equal(preferredSkillResource([resources[0]!,confirmed],'global')?.id,'global','an explicit source selection remains selected')
})

caseTest('Skill source switching preserves independent drafts, read-only access and the exact save target', {category:'unit',reason:'A real browser mounts the production common editor with controlled adapter sources and native activation evidence; it verifies grouping, alias counts, failed reads, search, source-specific CAS and retained drafts.',timeout:60000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const identity=(id,source,scope,readOnly=false,activation)=>({id,name:'Review',scope,source,readOnly,skill:{key:'review',sourceId:source},origin:{id,fact:'declaration',scope:'user',access:readOnly?'read-only':'read-write',activation}});
    const resources=[identity('user','/user/review/SKILL.md','用户'),identity('shared','/global/review/SKILL.md','全局'),identity('project','/project/review/SKILL.md','项目',true,'effective'),identity('broken','/broken/review/SKILL.md','其他',true),{...identity('alias','/global/review/SKILL.md','别名',true),name:'Alias'}, {...identity('different','/different/SKILL.md','用户'),skill:{key:'different',sourceId:'/different/SKILL.md'}},{id:'settings',name:'Skill 发现设置',scope:'用户'}];
    const stored=new Map(resources.map(r=>[r.id,{content:r.id+' original',revision:r.id+'-1'}]));window.saves=[];window.reads=[];
    const port={target:'fixture',toolType:'fixture',categories:['skill'],async list(){return resources},async read(category,resource){window.reads.push(resource.id);if(resource.id==='broken')throw Error('source cannot be read');return {resource,...stored.get(resource.id),format:'markdown',readOnly:resource.readOnly,readOnlyReason:resource.readOnly?'项目来源 · 只读':undefined,native:{}}},groups(){return[]},patch(c,d,s){return s},validate(){},async save(category,document,content){if(document.readOnly)throw Error('read only');const prior=stored.get(document.resource.id);if(prior.revision!==document.revision)throw Error('revision conflict');window.saves.push({id:document.resource.id,content,expectedRevision:document.revision});const value={...document,content,revision:document.resource.id+'-2'};stored.set(document.resource.id,value);return value}};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){document.body.dataset.dirty=String(value)}},port,()=>{throw Error('unexpected native editor')});window.controller.selectCategory('skill');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:900px"></main><script type="module" src="/ui.js"></script>')})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000);await page.goto(`http://127.0.0.1:${(server.address() as {port:number}).port}`)
    const selector=page.getByLabel('Skill 来源',{exact:true}),content=page.getByLabel('原始配置文件内容',{exact:true})
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project original')
    assert.equal(await page.locator('[data-list] button').count(),3,'different native keys and discovery settings remain separate despite display labels')
    assert.equal(await selector.locator('option').count(),4,'source navigation and counts both deduplicate physical files')
    assert.equal(await selector.locator('option[value=alias]').count(),0,'another discovery entry for the same file is not another source')
    await assertLocatorInnerText(page.locator('[data-list] button').first(), /4 个来源/)
    await assertLocatorInnerText(page.locator('[data-status-message]'), /Skill 2 项 · 5 个来源 · 配置 1 项/)
    assert.equal(await selector.isEnabled(),true,'read-only documents still allow source navigation')
    assert.equal(await content.getAttribute('readonly'),'')
    await selector.selectOption('user');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user original')
    await page.locator('[data-raw] summary').click();await content.fill('user draft')
    await selector.selectOption('shared');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='shared original');await page.locator('[data-raw] summary').click();await content.fill('shared draft')
    assert.equal(await page.locator('[data-category=skill]').getAttribute('data-draft-count'),'2')
    await selector.selectOption('project');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project original')
    assert.equal(await page.locator('[data-actions]').isVisible(),false)
    assert.equal(await selector.isEnabled(),true)
    await selector.selectOption('user');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user draft')
    await selector.selectOption('broken');await page.getByRole('status').filter({hasText:'source cannot be read'}).waitFor()
    assert.equal(await page.locator('[data-editor]').isVisible(),false);assert.equal(await page.locator('[data-detail-failure]').isVisible(),true);assert.equal(await content.inputValue(),'user draft','the retained draft is hidden, never shown under the failed source')
    await page.getByLabel('搜索配置').fill('/project/review');assert.equal(await page.locator('[data-list] button').count(),1,'search includes unselected sources')
    await page.getByLabel('搜索配置').fill('')
    await page.locator('[data-list] button[data-resource-id=different]').click();await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='different original')
    assert.equal(await page.locator('[data-skill-sources]').isVisible(),false,'one source needs no selector')
    await page.locator('[data-list] button').first().click();await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user draft')
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.waitForFunction(()=>(window as any).saves.length===1)
    assert.deepEqual(await page.evaluate(()=>(window as any).saves),[{id:'user',content:'user draft',expectedRevision:'user-1'}])
    await selector.selectOption('shared');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='shared draft')
    assert.equal(await page.locator('[data-category=skill]').getAttribute('data-draft-count'),'1')
    assert.equal(await page.locator('body').getAttribute('data-dirty'),'true')
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
})

caseTest('Skill source choices keep one physical file and preserve the selected read-only entry across refresh', {
  category: 'unit', reason: 'A browser mounts the common editor for all four tool identities with controlled physical aliases; presentation deduplication must not grant permissions, select a different native ID or hide a distinct project file.',
}, async () => {
  const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const item=(id,source,scope,readOnly,activation)=>({id,name:'review',source,scope,readOnly,skill:{key:'review',sourceId:source},origin:{id,fact:'declaration',scope:'user',access:readOnly?'read-only':'read-write',activation}});
    window.rows=[item('writable','/home/.agents/skills/review/SKILL.md','用户',false),item('shared','/home/.agents/skills/review/SKILL.md','全局共享',true,'effective'),item('project','/project/.agents/skills/review/SKILL.md','当前项目',true)];window.reads=[];window.saves=[];
    window.mount=toolType=>{const port={target:'fixture',toolType,categories:['skill'],async list(){return window.rows},async read(category,resource){window.reads.push(resource.id);return {resource,content:resource.id+' original',revision:'one',format:'markdown',native:{},readOnly:resource.readOnly}},groups(){return[]},patch(c,d,s){return s},validate(){},async save(...args){window.saves.push(args);throw Error('unexpected write')}};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>{throw Error('unexpected native editor')});window.controller.selectCategory('skill')};
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser' })
  const browser = await launchTestBrowser()
  try {
    for (const tool of ['icode', 'codex', 'opencode', 'pi']) {
      const page = await browser.newPage(); page.setDefaultTimeout(5000)
      try {
        await page.setContent('<main></main>'); await page.addScriptTag({ content: compiled.outputFiles[0].text })
        await page.evaluate(tool => (window as any).mount(tool), tool)
        const source = page.getByLabel('Skill 来源', { exact: true }), content = page.getByLabel('原始配置文件内容', { exact: true })
        await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-content]')?.value === 'shared original')
        assert.deepEqual(await source.locator('option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['shared', 'project'])
        assert.equal(await source.inputValue(), 'shared'); assert.equal(await content.getAttribute('readonly'), '')
        assert.equal(await page.locator('[data-actions]').isVisible(), false)
        await source.selectOption('project'); await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-content]')?.value === 'project original')
        await source.selectOption('shared'); await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-content]')?.value === 'shared original')
        await page.evaluate(() => { (window as any).rows = (window as any).rows.filter((row: any) => row.id !== 'project') })
        await page.getByRole('button', { name: '读取配置', exact: true }).click()
        await page.waitForFunction(() => document.querySelector<HTMLElement>('[data-skill-sources]')?.hidden === true)
        assert.equal(await source.locator('option').count(), 1)
        assert.equal(await source.inputValue(), 'shared'); assert.equal(await content.inputValue(), 'shared original')
        assert.equal(await content.getAttribute('readonly'), '')
        await assertLocatorInnerText(page.locator('[data-list] button'), /全局共享/)
        assert.doesNotMatch(await page.locator('[data-list] button').innerText(), /当前项目|用户/)
        assert.deepEqual(await page.evaluate(() => (window as any).saves), [])
        assert.equal(await page.evaluate(() => (window as any).reads.includes('writable')), false)
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})

caseTest('Save feedback follows the displayed revision without polling Agent loading', {category:'unit',reason:'A real browser saves and reloads external changes with controlled time; saved badges stay bound to their source and revision, drafts survive, and no loading queries run.'},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {savedConfiguration,loadingResult} from '@icode-teams/plugin-sdk/foundation/agent-runtime';
    const resources=['user','project'].map(id=>({id,name:'Review',scope:id,skill:{key:'review',sourceId:'/'+id+'/SKILL.md'}}));
    const stored=new Map(resources.map(resource=>[resource.id,{resource,content:resource.id+' original',revision:resource.id+'-0',format:'markdown',native:{}}]));
    const context={tool:'fixture',instance:'one',scope:'user'};window.saves=[];window.pending=[];
    const port={target:'fixture',context,categories:['skill'],async list(){return resources},async read(c,r){return {...stored.get(r.id)}},groups(){return[]},patch(c,d,s){return s},validate(){},
      async save(c,d,content){if(stored.get(d.resource.id).revision!==d.revision)throw Error('revision conflict');const revision=d.resource.id+'-'+(window.saves.length+1),change={...savedConfiguration(context,c,revision),phase:'checking'};const saved={...d,content,revision,change};stored.set(d.resource.id,saved);window.saves.push(saved);return {...saved}},
      operation(id){return new Promise(resolve=>{window.pending.push(()=>{const saved=window.saves.find(s=>s.change.operationId===id);resolve({...loadingResult(saved.change,'pending','requires new session'),phase:'complete'})})})}};
    window.external=(id)=>{const prior=stored.get(id);stored.set(id,{...prior,content:id+' external',revision:id+'-external',change:undefined})};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>{throw Error('unexpected native editor')});window.controller.selectCategory('skill');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000);await page.clock.install()
    await page.setContent('<main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    const content=page.getByLabel('原始配置文件内容',{exact:true}),badge=page.locator('[data-save-result-title]'),sources=page.getByLabel('Skill 来源',{exact:true})
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user original')
    await page.locator('[data-raw] summary').click();await content.fill('saved A');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await badge.filter({hasText:'保存成功'}).waitFor();await page.clock.runFor(600);assert.deepEqual(await page.evaluate(()=>(window as any).pending),[])
    await page.evaluate(()=>(window as any).external('user'));await page.getByRole('button',{name:'读取配置',exact:true}).click()
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user external')
    assert.equal(await badge.isVisible(),false,'external revision cannot inherit the old save badge')
    await sources.selectOption('project');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project original')
    await page.locator('[data-raw] summary').click();await content.fill('project draft')
    await sources.selectOption('user');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user external')
    await page.locator('[data-raw] summary').click();await content.fill('saved B');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByText('保存成功',{exact:true}).waitFor();await page.clock.runFor(600);assert.deepEqual(await page.evaluate(()=>(window as any).pending),[])
    await sources.selectOption('project');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project draft')
    assert.equal(await badge.isVisible(),false,'another source never borrows the save result')
    await sources.selectOption('user');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='saved B')
    await assertLocatorInnerText(page.locator('[data-save-summary]'), '✓ 已保存', 'same source and revision retain the save result')
    await page.evaluate(()=>(window as any).external('user'));await sources.selectOption('project')
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project draft');await sources.selectOption('user')
    await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='user external');assert.equal(await badge.isVisible(),false)
    await sources.selectOption('project');await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-content]')?.value==='project draft')
    assert.equal(await page.locator('[data-category=skill]').getAttribute('data-draft-count'),'1')
  }finally{await browser.close()}
})

caseTest('Configuration paths retain native spelling and compare legacy Windows roots without merging distinct directories', {category:'unit',reason:'Real filesystem paths, a directory alias and missing children verify canonical identity while retaining the spelling required by case-sensitive filesystems.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'Configuration-Case-'))
  try{
    const directory=join(root,'MiXeD'),other=join(root,'Other'),alias=join(root,'Alias')
    await mkdir(directory);await mkdir(other)
    await symlink(directory,alias,process.platform==='win32'?'junction':'dir')
    assert.equal(await configurationPath(directory),await realpath(directory))
    assert.equal(await sameConfigurationPath(alias,directory),true)
    assert.equal(await sameConfigurationPath(directory,other),false)
    assert.equal(await configurationPath(join(alias,'New','config.json')),join(await realpath(directory),'New','config.json'))
    if(process.platform==='win32')assert.equal(await sameConfigurationPath(directory.toLowerCase(),directory),true)
    else{
      const distinct=join(root,'mixed');await mkdir(distinct)
      assert.equal(await sameConfigurationPath(distinct,directory),false)
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Configuration operation lookup recovers only the requested source and leaves other incomplete operations untouched', {category:'unit',reason:'Durable old and new incomplete records verify source selection precedes native recovery and does not probe deleted resources or another instance.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-source-lookup-')),journal=new ConfigurationOperations(root),target={tool:'pi',instance:'pi',scope:'user' as const}
  try{
    const command={action:'configuration.save',key:'removed',content:'new',expectedRevision:'old'},id='d'.repeat(32)
    await assert.rejects(journal.save({operationId:id,adapterId:'pi',command},target,'model',configurationSaveRead(command)!,async()=>{throw Error('write interrupted')},async c=>c),/interrupted/)
    const recordPath=join(root,id+'.json'),record=JSON.parse(await readFile(recordPath,'utf8'))
    assert.equal(record.sourceId,'removed')
    delete record.sourceId;await writeFile(recordPath,JSON.stringify(record))
    let reads=0
    const missing=async()=>{reads++;throw Error('source was removed')}
    assert.equal(await journal.latestChange('pi',join(root,'other.json'),'other',missing,'pi','other'),undefined)
    assert.equal(await journal.latestChange('pi',undefined,'other',missing,'different-instance','removed'),undefined)
    assert.equal(await journal.latestChange('pi',undefined,'other',missing,'pi','removed','agent'),undefined)
    assert.equal(reads,0)
    await assert.rejects(journal.latestChange('pi',undefined,'old',missing,'pi','removed'),/source was removed/)
    assert.equal(reads,1)
    const port=shareConfigurationQueries({target:'pi',categories:['model'],list:async()=>[],read:async()=>({resource:{id:'removed',name:'Removed',scope:'user'},content:'old',revision:'old',format:'json',native:{key:'removed'}}),latestOperation:async()=>journal.latestChange('pi',undefined,'old',missing,'pi','removed'),groups:()=>[],patch:(_category,_document,content)=>content,validate(){},save:async()=>{throw Error('unused')}})
    const document=await port.read('model',{id:'removed',name:'Removed',scope:'user'})
    assert.equal(document.content,'old');assert.equal(document.change,undefined);assert.equal(document.operationError,undefined);assert.equal(reads,1,'ordinary reads never inspect old saves')
  }finally{await journal.close();await rm(root,{recursive:true,force:true})}
})

caseTest('Configuration save retries only confirmed precommit failures and reconciles a lost successful reply without replay', {category:'unit',reason:'The real native atomic writer, journal and UI transport distinguish a rejected precommit, explicit retry, postcommit uncertainty and a lost response using unchanged native revisions.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-retry-')),journal=new ConfigurationOperations(join(root,'operations')),target={tool:'pi',instance:'pi',configRoot:root,version:'0.85.1',scope:'user' as const}
  const runtime={target:{tool:'pi' as const},root,version:'0.85.1'}
  let denied=true,writes=0,lostReply=false
  const ids:string[]=[],invoke=async(command:Record<string,unknown>)=>{
    if(command.action==='configuration.save')writes++
    return agentFiles({action:command.action==='configuration.save'?'agent.files.save':'agent.files.read',target:runtime.target,key:'settings',...(command.action==='configuration.save'?{content:command.content as string,expectedRevision:command.expectedRevision as string}:{})} as Parameters<typeof agentFiles>[0],runtime,value=>piConfigurationSources(value,'settings'),async()=>{if(denied)throw Error('fixture denied before commit')},(_document,content)=>validatePiConfiguration(content))
  }
  const call=async<T>(request:Record<string,unknown>):Promise<T>=>{
    if(request.action==='configuration.operation.target')return {scope:await configurationSaveScope(request.command as Record<string,unknown>,target,invoke)} as T
    if(request.action==='configuration.operation')return await journal.status(String(request.operationId),'pi',invoke,true) as T
    const command=request.command as Record<string,unknown>;ids.push(String(request.operationId))
    const result=await journal.save({operationId:String(request.operationId),adapterId:'pi',command},target,'model',configurationSaveRead(command)!,invoke)
    assert.equal(result.operation.change?.phase,'complete')
    if(!result.result)throw Error('original operation unresolved')
    if(lostReply){lostReply=false;throw Error('fixture reply lost after commit')}
    return result.result as T
  }
  try{
    await writeFile(join(root,'settings.json'),'{}')
    const initial=await agentFiles({action:'agent.files.read',target:runtime.target,key:'settings'},runtime,value=>piConfigurationSources(value,'settings'))
    const command={action:'configuration.save',key:'settings',content:'{"defaultModel":"new"}',expectedRevision:initial.document!.revision},request=configurationTransport(call,'pi')
    await assert.rejects(request(command),/denied before commit/)
    assert.equal((await journal.get(ids[0]))!.phase,'failed');assert.equal(await readFile(join(root,'settings.json'),'utf8'),'{}')
    denied=false
    const saved=await request<{document:{revision:string}}>(command)
    assert.notEqual(ids[0],ids[1]);assert.equal(writes,2);assert.equal(await readFile(join(root,'settings.json'),'utf8'),command.content)
    lostReply=true
    const next=await request<{document:{revision:string}}>({...command,content:'{"defaultModel":"next"}',expectedRevision:saved.document.revision})
    assert.ok(next.document.revision);assert.equal(writes,3)
    const uncertain=Error('fixture after commit')
    await assert.rejects(configurationWrite(async committing=>{committing();throw uncertain}),error=>error===uncertain&&(error as {code?:string}).code!==configurationNotCommittedCode)
    const lockRefusal=Object.assign(Error('fixture lock contention'),{exitCode:75})
    await assert.rejects(configurationWrite(async()=>{throw lockRefusal}),error=>error instanceof Error&&error.cause===lockRefusal&&(error as Error&{code?:string;exitCode?:number}).code===configurationNotCommittedCode&&(error as Error&{exitCode?:number}).exitCode===75)
  }finally{await journal.close();await rm(root,{recursive:true,force:true})}
})

caseTest('Concurrent configuration reconciliation preserves a saved native file without replaying its write', {category:'unit',reason:'Four real native reads are held at a barrier before updating one unknown journal record, covering competing recovery writers without sleeps or weakened lock protection.'},async t=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-parallel-reconcile-')),journal=new ConfigurationOperations(join(root,'operations'))
  const target={tool:'pi',instance:'pi',configRoot:root,version:'0.85.1',scope:'user' as const},runtime={target:{tool:'pi' as const},root,version:'0.85.1'},operationId='b'.repeat(32)
  const gates=Array.from({length:4},(_,index)=>testGate(t,`reconciliation native read ${index}`))
  let writes=0,reads=0,reconciling=false
  const invoke=async(command:Record<string,unknown>)=>{
    const saving=command.action==='configuration.save'
    if(saving)writes++
    const result=await agentFiles({action:saving?'agent.files.save':'agent.files.read',target:runtime.target,key:'settings',...(saving?{content:command.content as string,expectedRevision:command.expectedRevision as string}:{})} as Parameters<typeof agentFiles>[0],runtime,value=>piConfigurationSources(value,'settings'),async()=>{},(_document,content)=>validatePiConfiguration(content))
    if(saving)throw Error('reply lost after commit')
    if(reconciling)await gates[reads++]!.enter()
    return result
  }
  let recovering:Promise<unknown>|undefined
  try{
    await writeFile(join(root,'settings.json'),'{}')
    const initial=await invoke({action:'configuration.read',key:'settings'})
    const command={action:'configuration.save',key:'settings',content:'{"defaultModel":"saved-model"}',expectedRevision:initial.document!.revision}
    await assert.rejects(journal.save({operationId,adapterId:'pi',command},target,'model',configurationSaveRead(command)!,invoke,async change=>change),/reply lost/)
    assert.equal((await journal.get(operationId))!.phase,'unknown')
    reconciling=true
    const results=Promise.all(gates.map(()=>journal.status(operationId,'pi',invoke,true)))
    recovering=results
    const outcome=results.then(value=>({value}),error=>({error}))
    await Promise.all(gates.map(gate=>gate.entered))
    gates.forEach(gate=>gate.release())
    const recovered=await outcome
    if('error' in recovered)throw recovered.error
    for(const result of recovered.value){assert.equal(result.operation.phase,'saved');assert.equal((result.result!.document as {content:string}).content,command.content)}
    assert.equal(reads,gates.length);assert.equal(writes,1)
    assert.equal((await journal.get(operationId))!.phase,'saved')
    assert.equal(await readFile(join(root,'settings.json'),'utf8'),command.content)
  }finally{gates.forEach(gate=>gate.release());if(recovering)await Promise.allSettled([recovering]);await journal.close();await rm(root,{recursive:true,force:true})}
})

caseTest('Unconfirmed save replies retain their identity and never become a definite failure message', {category:'unit',reason:'Transport reply loss and an unavailable reconciliation endpoint exercise the real failure formatter without claiming a failed write or creating a second operation.'},async()=>{
  const ids:string[]=[]
  let lookupFails=false
  const request=configurationTransport(async<T>(command:Record<string,unknown>):Promise<T>=>{
    if(command.action==='configuration.operation.target')return {scope:['file:settings']} as T
    if(command.action==='configuration.operation'){
      if(lookupFails)throw Error('lookup unavailable')
      return {operation:{operationId:command.operationId,phase:'unknown'}} as T
    }
    ids.push(String(command.operationId));throw Error('reply lost')
  },'pi')
  const command={action:'configuration.save',key:'settings',content:'{}',expectedRevision:'before'}
  for(const fail of [false,true]){
    lookupFails=fail
    await assert.rejects(request(command),error=>{
      const message=configurationSaveFailure(error)
      assert.match(message,/Configuration save outcome is unconfirmed/);assert.doesNotMatch(message,/^保存失败|^保存成功/)
      const foreign=Object.assign(Error((error as Error).message),{code:(error as Error&{code:string}).code})
      assert.equal(configurationSaveFailure(foreign),message,'independent plugin bundles preserve the uncertain result')
      return true
    })
  }
  assert.equal(ids.length,1,'checking the same unresolved operation never dispatches another write')
  assert.match(configurationSaveFailure(Error('write denied')),/^保存失败：write denied/)
})

caseTest('Agent loading policies preserve explicit session choices and reject unverified version assumptions', {category:'unit',reason:'Version and category rules distinguish native discovery, startup defaults and current runtime sessions without inventing reload support.'},()=>{
  const change=(tool:string,version:string,category:'model'|'skill')=>savedConfiguration({tool,version,instance:tool,scope:'user'},category,'revision')
  assert.equal(configurationLoadPolicy(change('icode','0.37.0','skill')).state,'pending')
  assert.equal(configurationLoadPolicy(change('icode','0.39.0','skill')).state,'pending')
  assert.equal(configurationLoadPolicy(change('opencode','2.0.9','model')).state,'pending')
  assert.equal(configurationLoadPolicy(change('opencode','2.5.0','model')).state,'pending')
  assert.match(configurationLoadPolicy({...change('pi','0.85.1','model'),path:'/config/models.json'}).reason,/当前模型选择保留/)
  assert.match(configurationLoadPolicy(change('pi','0.86.0','skill')).reason,/不作为会话加载证据/)
  for(const [tool,legacy] of [['icode','0.28.0'],['opencode','2.0.8'],['pi','0.84.0']] as const)assert.equal(configurationLoadPolicy(change(tool,legacy,'model')).state,'unconfirmed')
})

caseTest('Configuration commits return before refresh and durable reconciliation never replays a write', {category:'unit',reason:'A held runtime refresh and restarted metadata journal verify prompt commit replies, readback recovery, secret-free metadata and duplicate operation fencing.',timeout:10000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-operations-')),target={tool:'pi',instance:'pi',scope:'user' as const},operationId='a'.repeat(32),command={action:'configuration.save',key:'settings',content:'{"token":"private-credential"}',expectedRevision:'before'},read=configurationSaveRead(command)!
  let writes=0,content='',revision='before',release!:()=>void,entered!:()=>void
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve)
  const invoke=async(input:Record<string,unknown>)=>{if(input.action==='configuration.save'){writes++;content=String(input.content);revision='after'}return {saved:true,document:{path:join(root,'settings.json'),content,revision}}}
  const journal=new ConfigurationOperations(join(root,'operations'))
  try{
    assert.deepEqual(configurationSaveRead({...command,privateField:'credential',target:{entry:'fixture',privateField:'credential'}}),read)
    const request={operationId,adapterId:'pi',command},result=await journal.save(request,target,'model',read,invoke,async change=>{entered();await held;return loadingResult(change,'pending','new session')})
    assert.equal(result.operation.phase,'saved');assert.equal(result.operation.change?.phase,'checking');assert.equal(writes,1)
    await started
    const duplicate=await journal.save(request,target,'model',read,invoke,async change=>change);assert.equal(duplicate.operation.revision,'after');assert.equal(writes,1)
    await assert.rejects(journal.save({...request,command:{...command,content:'different'}},target,'model',read,invoke,async change=>change),/同一操作编号/)
    const file=join(root,'operations',operationId+'.json'),metadata=await readFile(file,'utf8')
    assert.equal(metadata.includes('private-credential'),false);assert.equal(metadata.includes('"content"'),false)
    release();await journal.close()
    const restart=new ConfigurationOperations(join(root,'operations'))
    try{
      const checked=await restart.status(operationId,'pi',invoke,true);assert.equal(checked.operation.change?.state,'pending');assert.equal(writes,1)
      const pending={...checked.operation,phase:'writing',change:undefined,revision:undefined}
      await writeFile(file,JSON.stringify(pending))
      const recovered=await restart.status(operationId,'pi',invoke,true);assert.equal(recovered.operation.phase,'saved');assert.equal(recovered.operation.revision,'after');assert.equal(writes,1)
      content='later change';revision='later';await writeFile(file,JSON.stringify(pending))
      const unknown=await restart.status(operationId,'pi',invoke,true);assert.equal(unknown.operation.phase,'unknown');assert.equal(unknown.result,undefined);assert.equal(writes,1)
      await writeFile(file,JSON.stringify({...pending,read:{action:'configuration.save',content:'forged'}}))
      await assert.rejects(restart.status(operationId,'pi',invoke,true),/记录损坏/);assert.equal(writes,1)
    }finally{await restart.close()}
  }finally{release();await journal.close();await rm(root,{recursive:true,force:true})}
})

caseTest('Later configuration saves fence old refresh results and preserve successful commits on refresh failure', {category:'unit',reason:'Two saved versions and a rejected background refresh cannot publish stale evidence or turn a successful native write into a save failure.',timeout:10000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-refresh-order-')),journal=new ConfigurationOperations(root),target={tool:'pi',instance:'pi',scope:'user' as const}
  let revision=0,release!:()=>void,entered!:()=>void
  const held=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve)
  const save=(id:string,text:string,refresh:(change:import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationChange)=>Promise<import('@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract').ConfigurationChange>)=>journal.save({adapterId:'pi',operationId:id.repeat(32),command:{action:'configuration.save',content:text}},target,text==='one'?'mcp':'model',{action:'configuration.read'},async()=>({document:{path:join(root,'config.json'),content:text,revision:String(++revision)}}),refresh)
  try{
    await save('b','one',async change=>{entered();await held;return loadingResult(change,'pending','old result')});await started
    const failed=new Promise<void>(resolve=>{void save('c','two',async()=>{resolve();throw Error('refresh unavailable')})});await failed;release();await journal.close()
    const older=(await journal.get('b'.repeat(32)))!,newer=(await journal.get('c'.repeat(32)))!
    assert.equal(older.phase,'saved');assert.match(older.change!.reason,/后续版本/)
    assert.equal(newer.phase,'saved');assert.equal(newer.change!.state,'unconfirmed');assert.equal(newer.revision,'2')
    assert.deepEqual(newer.change!.affectedCategories,['model','mcp'])
  }finally{release();await journal.close();await rm(root,{recursive:true,force:true})}
})

caseTest('Configuration saves show a restart hint without checking loading and failed writes retain drafts', {category:'unit',reason:'The real editor reads and saves despite unavailable history/loading endpoints and never reports a rejected write as saved.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {shareConfigurationQueries} from './packages/internal-agent-adapter-ui/src/configuration-query.ts';
    import {savedConfiguration,loadingResult} from '@icode-teams/plugin-sdk/foundation/agent-runtime';
    let content='{}',revision='one',change;window.saveCount=0;window.failSave=false;window.historyCalls=0;window.loadingCalls=0;
    const resource={id:'fixture',name:'Fixture',scope:'user'},document=()=>({resource,content,revision,format:'json',native:{}});
    const port=shareConfigurationQueries({target:'Fixture',toolType:'pi',context:{tool:'pi',instance:'fixture',scope:'user'},categories:['model'],list:async()=>[resource],read:async()=>document(),latestOperation:async()=>{window.historyCalls++;throw Error('fixture recovery unavailable')},operation:async()=>{window.loadingCalls++;throw Error('fixture loading unavailable')},groups:()=>[],patch(){return content},validate(){},save:async(_category,_document,text)=>{window.saveCount++;if(window.failUnknown)throw Object.assign(Error('reply lost'),{code:'configuration-save-unconfirmed'});if(window.failSave)throw Error('write denied');content=text;revision='two';change={...savedConfiguration({tool:'pi',instance:'fixture',scope:'user'},'model',revision),phase:'checking'};return {...document(),change}}});
    const editor=mountConfigurationEditor(window.document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){window.dirty=value},reportError(error){throw error}},port,()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));editor.selectCategory('model');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setContent('<main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.locator('[data-raw] summary').click();const input=page.getByLabel('原始配置文件内容',{exact:true})
    await input.fill('{"model":"new"}');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    const state=page.locator('[data-save-result-title]');await state.filter({hasText:'保存成功'}).waitFor();await page.locator('[data-save-result-message]').filter({hasText:'重新打开会话或重启 Agent'}).waitFor()
    assert.equal(await page.evaluate('window.dirty'),false);assert.equal(await page.evaluate('window.saveCount'),1);assert.equal(await input.inputValue(),'{"model":"new"}')
    await page.evaluate('window.failSave=true');await input.fill('{"model":"retry"}');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByRole('alert').filter({hasText:'修改内容仍在当前窗口'}).waitFor();assert.equal(await page.evaluate('window.dirty'),true);assert.equal(await input.inputValue(),'{"model":"retry"}')
    await assertLocatorInnerText(state, '保存失败')
    await page.evaluate('window.failUnknown=true');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await state.filter({hasText:'暂时无法确认是否保存成功'}).waitFor();await page.getByRole('alert').filter({hasText:'文件可能已经写入'}).waitFor();assert.doesNotMatch(await page.getByRole('alert').innerText(),/reply lost/)
    assert.equal(await page.evaluate('window.dirty'),true);assert.equal(await input.inputValue(),'{"model":"retry"}')
    await page.getByRole('button',{name:'放弃修改',exact:true}).click()
    await page.locator('[data-status]').filter({hasText:'已放弃当前修改'}).waitFor()
    assert.equal(await input.inputValue(),'{"model":"new"}');assert.equal(await page.evaluate('window.dirty'),false)
    assert.equal(await page.evaluate('window.historyCalls'),0);assert.equal(await page.evaluate('window.loadingCalls'),0)
  }finally{await browser.close()}
})

import { legacyLibraryFixture } from '../agent-resources/legacy-library-fixture.js'
import { legacyNativeUiFixture } from './legacy-native-ui-fixture.js'

for (const state of ['v1', 'pending'] as const) caseTest(`native configuration remains editable with the real blocked library client: ${state}`, {
  category: 'unit', reason: 'Browser editor, real management provider and isolated native files exercise four categories plus native-only save callbacks; public integration never reads/writes the blocked library.', timeout: 90_000,
}, async () => {
  const fixture = await legacyLibraryFixture(state)
  const surface = await legacyNativeUiFixture(fixture), browser = await launchTestBrowser()
  try {
    const before = await fixture.snapshot(), page = await browser.newPage()
    page.setDefaultTimeout(5000)
    for (const category of ['agent', 'model', 'mcp', 'skill']) {
      await page.goto(surface.url + '?category=' + category)
      await page.getByRole('heading', { name: 'Native ' + category, exact: true }).waitFor()
      assert.equal(await page.locator('[data-common]').getAttribute('data-query-state'), 'ready')
      await assertLocatorInnerText(page.locator('[data-library-status]'), '我的资源需要升级')
      assert.equal(await page.locator('[data-collection-control]').isVisible(), false)
      assert.equal(await page.locator('[data-library]').isVisible(), false)
      await page.locator('[data-raw]').evaluate(node => { (node as HTMLDetailsElement).open = true })
      const content = JSON.stringify({ value: 'saved ' + category })
      await page.locator('[data-content]').fill(content)
      await page.locator('[data-save]').click()
      await page.locator('[data-save-result-title]').filter({ hasText: '保存成功' }).waitFor()
      assert.equal(await readFile(join(surface.nativeRoot, category + '.json'), 'utf8'), content)
      await page.locator('[data-remove]').click()
      const confirmation=page.getByRole('alertdialog')
      await confirmation.getByRole('button',{name:category==='mcp'?'确认取消应用':'确认移除',exact:true}).click()
      await page.locator('[data-empty]').filter({ hasText: '当前范围暂无配置' }).waitFor()
      await assert.rejects(readFile(join(surface.nativeRoot, category + '.json')), { code: 'ENOENT' })
    }
    await page.goto(surface.url + '?category=hook')
    await page.getByRole('button', { name: 'Save native Hook', exact: true }).waitFor()
    await page.locator('[data-library-status]').waitFor()
    assert.equal(await page.locator('[data-native-choose]').isVisible(), false)
    const savedCheck = page.waitForResponse(response => response.url().endsWith('/api') && response.request().postDataJSON()?.action === 'resource.library-status')
    await page.getByRole('button', { name: 'Save native Hook', exact: true }).click()
    await savedCheck
    await page.waitForFunction(() => !(window as any).editor.isBusy())
    assert.equal(await readFile(join(surface.nativeRoot, 'hook.json'), 'utf8'), '{"value":"native-saved"}')
    await assertLocatorInnerText(page.locator('[data-status-message]'), '')
    assert.equal(surface.counts.catalog, 0)
    assert.equal(surface.counts.save, 5); assert.equal(surface.counts.remove, 4)
    assert.equal(fixture.peers(), 0)
    assert.deepEqual(await fixture.snapshot(), before)
  } finally { await browser.close(); await surface.close(); await fixture.close() }
})

caseTest('native editor preserves catalog CAS and reports corrupt library instead of treating it as legacy', {
  category: 'unit', reason: 'A real catalog changes after load and blocks native writes; malformed JSON also stops operations explicitly rather than silently disabling integration.', timeout: 60_000,
}, async () => {
  const fixture = await legacyLibraryFixture('v1')
  await fixture.upgrade()
  const surface = await legacyNativeUiFixture(fixture), browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000)
    await page.goto(surface.url + '?category=model')
    await page.getByRole('heading', { name: 'Native model', exact: true }).waitFor()
    const store = configurationResourceStore(fixture.data), catalog = await store.read()
    await store.save({ category: 'mcp', name: 'concurrent', toolType: null, payload: { kind: 'mcp', transport: 'stdio', command: 'fixture' } }, catalog.revision)
    await page.locator('[data-raw]').evaluate(node => { (node as HTMLDetailsElement).open = true })
    await page.locator('[data-content]').fill('{"value":"must not save"}')
    await page.locator('[data-save]').click()
    await page.locator('[data-save-result-title]').getByText('保存失败',{exact:true}).waitFor()
    await assertLocatorInnerText(page.locator('[data-save-result-message]'), /我的资源已变化/)
    assert.equal(surface.counts.save, 0)
    assert.equal(await readFile(join(surface.nativeRoot, 'model.json'), 'utf8'), '{"value":"before"}')
    await writeFile(join(fixture.data, 'configuration-resources.json'), '{broken')
    await page.goto(surface.url + '?category=model')
    await page.waitForFunction(() => document.querySelector('[data-common]')?.getAttribute('data-query-state') === 'partial')
    await page.getByRole('heading',{name:'Native model',exact:true}).waitFor()
    await assertLocatorText(page.locator('[data-source-issues-list]'), /公共资源库读取失败/)
    assert.equal(await page.locator('[data-save]').isDisabled(),true)
    assert.equal(await page.locator('[data-library-status]').isVisible(), false)
    assert.equal(surface.counts.save, 0)
    assert.equal(fixture.peers(), 0)
  } finally { await browser.close(); await surface.close(); await fixture.close() }
})

caseTest('legacy native save acknowledgment only consumes the current entry and reports a public draft once', {
  category: 'unit', reason: 'A staged public draft for entry A cannot taint an unrelated native save B; after a legacy transition only A reports an incomplete registration, once.', timeout: 60_000,
}, async () => {
  const fixture = await legacyLibraryFixture('v1')
  await fixture.upgrade()
  const store = configurationResourceStore(fixture.data), state = await store.read()
  await store.save({ category: 'hook', name: 'Public Hook', toolType: 'fixture', payload: { kind: 'native', format: 'json', content: '{}' } }, state.revision)
  const surface = await legacyNativeUiFixture(fixture), browser = await launchTestBrowser()
  try {
    const page = await browser.newPage(); page.setDefaultTimeout(5000)
    await page.goto(surface.url + '?category=hook')
    await page.locator('[data-native-choose]').waitFor()
    await page.locator('[data-native-choose]').click()
    await page.getByRole('button', { name: 'Public Hook · fixture', exact: true }).click()
    await page.locator('[data-status-message]').filter({ hasText: '应用草稿已生成' }).waitFor()
    await writeFile(join(fixture.manager, 'configuration-resources.json'), fixture.raw)
    await page.evaluate(() => (window as any).selectNativeKey('unrelated'))
    await page.locator('[data-status-close]').click()
    const save = async () => {
      const checked = page.waitForResponse(response => response.url().endsWith('/api') && response.request().postDataJSON()?.action === 'resource.library-status')
      await page.getByRole('button', { name: 'Save native Hook', exact: true }).click()
      await checked; await page.waitForFunction(() => !(window as any).editor.isBusy())
    }
    await save()
    await assertLocatorInnerText(page.locator('[data-status-message]'), '')
    await page.evaluate(() => (window as any).selectNativeKey('hook'))
    await save()
    await assertLocatorInnerText(page.locator('[data-status-message]'), /原生配置已保存.*应用关系尚未登记/)
    await page.locator('[data-status-close]').click()
    await save()
    await assertLocatorInnerText(page.locator('[data-status-message]'), '')
    assert.equal(surface.counts.save, 3)
    assert.equal(await readFile(join(surface.nativeRoot, 'hook.json'), 'utf8'), '{"value":"native-saved"}')
    assert.equal(await readFile(join(fixture.manager, 'configuration-resources.json'), 'utf8'), fixture.raw)
    assert.equal(fixture.peers(), 0)
  } finally { await browser.close(); await surface.close(); await fixture.close() }
})

caseTest('Independent configuration owners share native requests without sharing mutable results or writes', {category:'unit',reason:'Two UI owners can reuse the same frozen read while response mutation, a changed directory, a refresh and configuration writes remain isolated.'},async()=>{
  let calls=0,release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
  const request=shareConfigurationRequests(async <T>(command:Record<string,unknown>):Promise<T>=>{calls++;await held;return {document:{content:'original'},cwd:command.cwd} as T})
  const first=request<{document:{content:string}}>({action:'agent.files.read',target:{tool:'codex',id:'one'},key:'source',cwd:'/old'})
  const same=request<{document:{content:string}}>({cwd:'/old',key:'source',target:{id:'one',tool:'codex'},action:'agent.files.read'})
  const changed=request({action:'agent.files.read',target:{tool:'codex',id:'one'},key:'source',cwd:'/new'})
  release();const [a,b]=await Promise.all([first,same,changed]);assert.equal(calls,2);a.document.content='changed';assert.equal(b.document.content,'original')
  await Promise.all([request({action:'config.native.save',key:'source',content:'new'}),request({action:'config.native.save',key:'source',content:'new'})]);assert.equal(calls,4,'writes are never coalesced')
})

caseTest('Configuration in-flight reads share a frozen context but fresh reads and other directories stay independent', {category:'unit',reason:'Controlled promises verify coalescing without caching completed results, masking errors or combining different query contexts.'},async()=>{
  let calls=0,release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve})
  const port=shareConfigurationQueries({toolType:'fixture',target:'fixture',context:{tool:'fixture',instance:'one',version:'1',scope:'user'},categories:['mcp'],async list(){calls++;await held;return []},async read(){throw Error('unused')},groups(){return []},patch(){throw Error('unused')},validate(){},async save(){throw Error('unused')}})
  const first=port.list('mcp','/one'),same=port.list('mcp','/one'),other=port.list('mcp','/two'),fresh=port.list('mcp','/one',true)
  assert.equal(first,same);assert.notEqual(first,other);assert.notEqual(first,fresh)
  release();await Promise.all([first,same,other,fresh]);assert.equal(calls,3);await port.list('mcp','/one');assert.equal(calls,4)
})

caseTest('配置查询装饰器透明传递后台操作编号', { category: 'unit', reason: '真实 shareConfigurationQueries 必须将 save 的第四参传到原始 port，避免 UI 保存丢失恢复日志身份。' }, async () => {
  let received: unknown
  const document = { resource: { id: 'mcp:one', name: 'one', scope: 'user' }, content: '{}', revision: 'one', format: 'json', native: {} } as ConfigurationDocument
  const port = shareConfigurationQueries({ target: 'fixture', categories: ['mcp'], list: async () => [], read: async () => document, groups: () => [], patch: (_category, _document, content) => content, validate() {}, async save(_category, _document, _content, options) { received = options; return document } })
  const options = { operationId: '1'.repeat(32) }
  await port.save('mcp', document, document.content, options)
  assert.deepEqual(received, options)
})

caseTest('Codex project effective models stay separate from editable user declarations and native diagnostics retain valid Skills', {category:'unit',reason:'The actual port binds directory-scoped reads, refuses writing or exporting inherited results and reports per-source native errors without hiding independently discovered entries.'},async()=>{
  const calls:Array<Record<string,unknown>>=[]
  const port=codexConfigurationPort('one',async <T>(command:Record<string,unknown>):Promise<T>=>{calls.push(command);if(command.action==='config.native.read')return {document:{key:'user_config',path:'/user/config.toml',content:'model="user-model"\n',revision:'r1',format:'toml',dialect:'codex',scope:'role'}} as T;if(command.action==='codex.config.category')return {configuration:command.category==='model'?{model:'project-model',modelProvider:'native-provider',readAt:'2026-11-24T00:00:00Z',cwd:command.cwd}:{skills:[{name:'valid',path:'/project/valid/SKILL.md',sourceKey:'skill_valid',scope:'repo',enabled:true}],skillDiagnostics:['/project/broken/SKILL.md: invalid frontmatter']}} as T;throw Error('Unexpected native write')})
  const resources=await port.list('model','/project');assert.equal(resources.length,2);assert.equal(resources[0].origin?.fact,'declaration');assert.equal(resources[1].origin?.fact,'effective')
  const project=await port.read('model',resources[1],'/project');assert.equal(project.readOnly,true);assert.equal(port.groups('model',project,project.content)[0].fields[0].value,'project-model');assert.equal(calls.at(-1)?.cwd,'/project')
  await assert.rejects(port.save('model',project,project.content),/只读/);await assert.rejects(async()=>port.definition!('model',project,project.content),/仅供查看/)
  const skills=await port.list('skill','/project');assert.equal(skills.length,1);assert.deepEqual(port.issues?.('skill','/project'),['/project/broken/SKILL.md: invalid frontmatter']);assert.deepEqual(port.issues?.('skill','/different'),[])
})

caseTest('OpenCode creation and shared MCP application only offer healthy write targets', {
  category:'unit', reason:'Both native creation and the resource application dispatcher require a deliberate write target when the primary file is damaged.', timeout:30000,
},async()=>{
  const bad={key:'bad',category:'mcp',label:'opencode.json',path:'/fixture/opencode.json',dialect:'opencode-v2',rawOnly:true,issue:{code:'format',scope:'document',message:'格式有误'}}
  const good={key:'good',category:'mcp',label:'opencode.jsonc',path:'/fixture/opencode.jsonc',dialect:'opencode-v2'}
  const resource={category:'mcp',name:'search',toolType:null,payload:{kind:'mcp',transport:'stdio',command:'shared'}}
  const reads:unknown[]=[]
  let writes=0
  const request=async <T>(command:Record<string,unknown>):Promise<T>=>{
    if(command.action==='configuration.list')return {configuration:{binding:'fixed',version:'2.0.9',root:'/fixture',files:[bad,good],resources:{mcp:[]},diagnostics:['格式有误']}} as T
    if(command.action==='configuration.read'){
      reads.push(command.key)
      return {document:{...(command.key==='good'?good:bad),content:command.key==='good'?'{}':'{bad',rawFile:command.key==='bad',revision:'rev',format:'jsonc',scope:'role'}} as T
    }
    writes++;throw Error('unexpected write')
  }
  const application=(command:Record<string,unknown>)=>answerConfigurationApplication(openCodeConfigurationPort(request),{action:'configuration.application',category:'mcp',...command})
  const description=await application({operation:'describe'}) as {applicationTargets:string[][]}
  assert.deepEqual(description.applicationTargets,[['good','/fixture/opencode.jsonc']])
  await assert.rejects(application({operation:'draft',resource}),/请选择|重新选择写入文件/)
  await assert.rejects(application({operation:'draft',resource,applicationTarget:'bad'}),/重新选择写入文件/)
  assert.deepEqual(reads,[])
  const draft=await application({operation:'draft',resource,applicationTarget:'good'}) as {document:ConfigurationDocument}
  assert.equal(draft.document.resource.id,'good/mcp/search')
  assert.deepEqual(reads,['good'])
  assert.equal(writes,0)
  reads.length=0
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {openCodeConfigurationPort} from './business/domain/agent-adapter-opencode/src/client/ui/configuration-port.ts';
    const state={revision:'catalog',resources:[],applications:[]};
    const port=openCodeConfigurationPort(window.nativeRequest);
    mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,
      ()=>({activate(){},selectCategory(){},isBusy(){return false},hasDrafts(){return false},dispose(){}}),
      {client:{read:async()=>state,isAcquired:async()=>false},target:'fixture',status:async()=>({guard:'resource-library-status-v1',state:'ready'})}).selectCategory('mcp');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000)
    await page.exposeFunction('nativeRequest',request)
    await page.setContent('<main style="height:800px"></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.getByRole('heading',{name:'opencode.json',exact:true}).waitFor()
    await page.locator('[data-add]').click()
    await page.getByLabel('Server 名称',{exact:true}).fill('search')
    const select=page.locator('[data-create-field]')
    assert.deepEqual(await select.locator('option').allTextContents(),['请选择写入文件','/fixture/opencode.jsonc'])
    const submit=page.locator('[data-create-submit]')
    await submit.click()
    await page.locator('[data-status-message]').filter({hasText:'选择写入文件'}).waitFor()
    assert.deepEqual(reads,['bad'])
    await select.selectOption('good');await submit.click()
    await page.getByRole('heading',{name:'search',exact:true}).waitFor()
    assert.deepEqual(reads,['bad','good'])
    assert.equal(writes,0)
  }finally{await browser.close()}
})

caseTest('Configuration version warning survives initial query failure and remains independent of query recovery',{category:'unit',reason:'The production OpenCode port and common editor display installation verification before any document exists and retain explicit errors without inventing a successful empty inventory.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {openCodeConfigurationPort} from './business/domain/agent-adapter-opencode/src/client/ui/configuration-port.ts';
    let failed=true;window.recover=()=>failed=false;
    const request=async command=>{if(command.action==='configuration.list'){if(failed)throw Error('native source is unavailable');return {configuration:{binding:'one',root:'/user',version:window.fixtureVersion,category:command.category,files:[],resources:{model:[],mcp:[],skill:[],plugin:[]}}}};throw Error(command.action)};
    const port=openCodeConfigurationPort(request,{tool:'opencode',instance:'one',version:window.fixtureVersion,scope:'user'});
    window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));window.editor.selectCategory('mcp');
    `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    for(const version of ['1.19.0','2.0.8','2.0.9','2.5.0']){
      const verified=version==='2.0.9'||version==='2.5.0'
      const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setContent('<main style="height:800px"></main>');await page.evaluate(value=>Object.assign(window,{fixtureVersion:value}),version);await page.addScriptTag({content:compiled.outputFiles[0].text})
      await page.locator('[data-common][data-query-state=error]').waitFor()
      assert.equal(await page.locator('[data-version-warning]').isVisible(),!verified)
      if(!verified)await assertLocatorInnerText(page.locator('[data-version-warning]'), '版本未验证')
      await assertLocatorInnerText(page.locator('[data-status-message]'), /native source is unavailable/)
      assert.equal(await page.locator('[data-editor]').isVisible(),false)
      await page.evaluate('window.recover()');await page.getByRole('button',{name:'读取配置',exact:true}).click();await page.locator('[data-common][data-query-state=ready]').waitFor()
      assert.equal(await page.locator('[data-version-warning]').isVisible(),!verified)
      await assertLocatorInnerText(page.locator('[data-status-message]'), /配置 0 项/)
      assert.equal(await page.getByRole('button',{name:'＋ 添加 MCP',exact:true}).isVisible(),verified)
      await page.close()
    }
  }finally{await browser.close()}
})

caseTest('Automatic MCP discovery preserves declarations through timeout and readonly Agent navigation', {category:'unit',reason:'Production common editor and Codex port run in a real browser; an automatic held native status query must preserve declaration fields, readonly permissions and navigation independently of status completion.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {codexConfigurationPort} from './business/domain/agent-adapter-codex/src/client/ui/configuration-port.ts';
    window.runtimeCalls=0;
    const request=async command=>{
      if(command.action==='config.native.read')return {document:{key:'user_config',content:'[mcp_servers.declared]\\nurl="https://fixture.invalid/mcp"\\n',revision:'a'.repeat(64),format:'toml',path:'/user/config.toml',scope:'role',dialect:'codex',readOnly:true,readOnlyReason:'版本未验证'}};
      if(command.action==='codex.config.category'){window.runtimeCalls++;return new Promise((_resolve,reject)=>{window.failStatus=()=>reject(Error('Codex 超时 [query-timeout] · mcpServerStatus/list · 20000ms'))})}
      if(command.action==='agent.files.list')return {inventory:{root:'/user',version:'0.161.0',roles:[{key:'review',name:'Reviewer',mode:'subagent',files:['review']}],target:command.target}};
      if(command.action==='agent.files.read')return {document:{key:'review',content:'description="Review code"\\nmodel="visible-model"\\n',revision:'b'.repeat(64),format:'toml',path:'/user/agents/review.toml',scope:'role',dialect:'codex',readOnly:true,readOnlyReason:'版本未验证'}};
      throw Error('Unexpected command '+command.action)
    };
    window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},codexConfigurationPort('one',request),()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},getTargetLabel(){return 'fixture'},dispose(){}}));window.editor.selectCategory('mcp');
    `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main style="height:900px"></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.getByLabel('URL',{exact:true}).waitFor();assert.equal(await page.evaluate('window.runtimeCalls'),1)
    await page.locator('[data-tabs]').getByRole('button',{name:'Agent',exact:true}).click();await page.getByLabel('绑定模型',{exact:true}).waitFor();await page.locator('[data-tabs]').getByRole('button',{name:'MCP',exact:true}).click();await page.getByLabel('URL',{exact:true}).waitFor();assert.equal(await page.evaluate('window.runtimeCalls'),1)
    await page.evaluate('window.failStatus()');await page.locator('[data-configuration-observation][data-query-state="error"]').waitFor()
    const status = page.locator('[data-configuration-observation]')
    await assertLocatorInnerText(status, /MCP 状态查询失败/)
    await assertLocatorHidden(status.locator('[data-observation-details]'))
    await status.getByRole('button', {name:'查看详情'}).click()
    await assertLocatorInnerText(page.locator('[data-configuration-observation]'), /query-timeout/);assert.equal(await page.getByLabel('URL',{exact:true}).inputValue(),'https://fixture.invalid/mcp');assert.equal(await page.locator('[data-list] button').count(),1);assert.equal(await page.getByRole('button',{name:'＋ 添加 MCP',exact:true}).isVisible(),false,'read-only sources do not offer creation controls')
    await page.screenshot({path:'coverage/codex-mcp-explicit-timeout.png'})
    await page.locator('[data-tabs]').getByRole('button',{name:'Agent',exact:true}).click();await page.getByLabel('绑定模型',{exact:true}).waitFor();assert.equal(await page.getByLabel('绑定模型',{exact:true}).inputValue(),'visible-model');assert.equal(await page.getByLabel('绑定模型',{exact:true}).getAttribute('readonly'),'');assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isVisible(),false)
    await page.screenshot({path:'coverage/codex-readonly-agent.png'})
    await page.locator('[data-tabs]').getByRole('button',{name:'MCP',exact:true}).click();await page.getByLabel('URL',{exact:true}).waitFor();assert.equal(await page.evaluate('window.runtimeCalls'),1)
  }finally{await browser.close()}
})

caseTest('Late configuration responses cannot replace the selected directory and drafts retain their original directory', {category:'unit',reason:'A real browser changes directory while a list is held, then changes it again with an unsaved draft; stale responses and accidental writes to the new project are independently rejected.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.saves=[];
    const resource=directory=>({id:'same-id',name:directory,scope:'当前项目',source:directory+'/config'});
    const port={toolType:'fixture',target:'one',categories:['skill'],async list(category,directory){if(directory==='/old')return new Promise(resolve=>{window.releaseOld=()=>resolve([resource(directory)])});return [resource(directory??'/initial')]},async read(category,r,directory){return {resource:r,content:directory??'/initial',revision:'r1',format:'text',native:{directory}}},groups(category,d,content){return [{title:'配置',fields:[{id:'value',label:'值',value:content}]}]},patch(category,d,content,field,value){return value},validate(){},async save(category,d,content){window.saves.push(d.native.directory);return {...d,content,revision:'r2'}}};
    window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)}},port,()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));window.editor.selectCategory('skill');
    `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main style="height:900px"></main>');await page.addScriptTag({content:compiled.outputFiles[0].text});await page.getByLabel('值',{exact:true}).waitFor()
    await page.evaluate('window.editor.setWorkingDirectory("/old")');await page.waitForFunction('typeof window.releaseOld === "function"');await page.evaluate('window.editor.setWorkingDirectory("/new")');await page.waitForFunction('document.querySelector("[data-title]").textContent === "/new"')
    await page.evaluate('window.releaseOld()');await assertLocatorInnerText(page.locator('[data-title]'), '/new')
    await page.getByLabel('值',{exact:true}).fill('draft');await page.evaluate('window.editor.setWorkingDirectory("/third")');assert.equal(await page.getByLabel('值',{exact:true}).inputValue(),'draft')
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.waitForFunction('document.querySelector("[data-title]").textContent === "/third"');assert.deepEqual(await page.evaluate('window.saves'),['/new'])
  }finally{await browser.close()}
})

caseTest('Inactive project Agent declarations render separately and remain read-only beside same-name effective roles', {category:'unit',reason:'The production Codex port and shared editor render native-layer metadata with duplicate display names; the selected declaration must keep its own identity, visible fields and blocked write/export permissions.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {codexConfigurationPort} from './business/domain/agent-adapter-codex/src/client/ui/configuration-port.ts';
    window.writes=0;
    const source=key=>({key,path:key==='inactive'?'/project/.codex/agents/review.toml':'/user/agents/review.toml',scope:'role',sourceScope:key==='inactive'?'project':'user',activation:key==='inactive'?'inactive':'effective',readOnly:true,readOnlyReason:key==='inactive'?'项目声明／未启用／只读':'此版本只读'});
    const port=codexConfigurationPort('one',async command=>{
      if(command.action==='agent.files.list')return {inventory:{root:'/user',version:'0.161.0',roles:[{key:'reviewer',name:'Reviewer',mode:'subagent',files:['effective']}],declarations:[{key:'reviewer',name:'Reviewer',mode:'subagent',files:['inactive']}],sources:[source('effective'),source('inactive')]}};
      if(command.action==='agent.files.read')return {document:{...source(command.key),content:'description="Review"\\nmodel="'+(command.key==='inactive'?'project-model':'user-model')+'"\\ndeveloper_instructions="Read only"\\n',revision:'a'.repeat(64),format:'toml',dialect:'codex'}};
      window.writes++;throw Error('Unexpected write');
    });
    window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>{throw Error('Unexpected native surface')});window.editor.selectCategory('agent');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main style="height:900px"></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.getByLabel('绑定模型',{exact:true}).waitFor();assert.equal(await page.getByLabel('绑定模型',{exact:true}).inputValue(),'user-model')
    await assertLocatorInnerText(page.locator('[data-list] [data-source-group=effective]'), '原生启用来源');await assertLocatorInnerText(page.locator('[data-list] [data-source-group=inactive]'), '项目声明／未启用／只读');assert.equal(await page.locator('[data-list] button').count(),2)
    await page.locator('[data-resource-id=inactive]').click();assert.equal(await page.getByLabel('绑定模型',{exact:true}).inputValue(),'project-model');assert.equal(await page.getByLabel('绑定模型',{exact:true}).getAttribute('readonly'),'');assert.equal(await page.getByLabel('指令',{exact:true}).inputValue(),'Read only');assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isVisible(),false)
    await page.evaluate(()=>{(document.querySelector('[data-save]') as HTMLButtonElement).dispatchEvent(new Event('click'))});await page.getByRole('alert').filter({hasText:'当前配置为只读'}).waitFor();assert.equal(await page.evaluate('window.writes'),0);assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isVisible(),false)
    await page.locator('[data-resource-id=effective]').click();assert.equal(await page.getByLabel('绑定模型',{exact:true}).inputValue(),'user-model')
  }finally{await browser.close()}
})

caseTest('Reopening native-only configuration refreshes its own port and never enters shared file queries', {category:'unit',reason:'The actual common container and native summary exercise native-only routing on reopen, including refresh intent and directory identity without manufacturing an editable configuration.',timeout:30000},async()=>{
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {mountNativeSummary} from './packages/internal-agent-adapter-ui/src/native-summary.ts';
    window.nativeCalls=[];window.sharedCalls=0;
    const context={signal:new AbortController().signal,setDirty(){}};
    const port={toolType:'fixture',target:'fixture',categories:['agent'],nativeOnly:['hook'],async list(category){if(category==='agent')return [];window.sharedCalls++;throw Error('Native-only category entered shared queries')},async read(){throw Error('Unexpected file read')},groups(){return []},patch(){throw Error('Unexpected patch')},validate(){},async save(){throw Error('Unexpected save')}};
    window.editor=mountConfigurationEditor(document.querySelector('main'),context,port,(container,mount)=>mountNativeSummary(container,mount,{target:'fixture',categories:['hook'],port,async readCategory(category,cwd,fresh){window.nativeCalls.push({category,cwd,fresh});return {hook:[{title:'原生 Hook',rows:[{label:'读取结果',value:'native-hook-'+window.nativeCalls.length}]}]}}}));
    window.editor.setWorkingDirectory('/fixture/project');window.editor.selectCategory('hook');
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main style="height:900px"></main>');await page.addScriptTag({content:compiled.outputFiles[0].text});await page.getByText('native-hook-1',{exact:true}).waitFor()
    await page.evaluate(()=>(window as unknown as {editor:{activate(fresh:boolean):void}}).editor.activate(true));await page.getByText('native-hook-2',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.sharedCalls'),0)
    assert.deepEqual(await page.evaluate('window.nativeCalls'),[{category:'hook',cwd:'/fixture/project',fresh:false},{category:'hook',cwd:'/fixture/project',fresh:true}])
  }finally{await browser.close()}
})

caseTest('library removal requires exact resource identity and rejects ambiguous native removal before writes', { category: 'unit', reason: 'Multiple Skill cards can share Pi settings. Exact removal targets B, while the editor must refuse ambiguous removal even if provenance resolves a card.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-exact-remove-'))
  try {
    const store = configurationResourceStore(root), target = '["pi","pi"]'
    const definition = (name: string) => ({ category: 'skill' as const, name, toolType: null, payload: { kind: 'skill' as const, directory: join(root, 'copies', name), content: '# Skill' } })
    for (const name of ['a', 'b']) {
      const payload = definition(name).payload
      await mkdir(payload.directory, { recursive: true })
      await writeFile(join(payload.directory, 'SKILL.md'), payload.content)
    }
    let state = await store.save(definition('a'), null)
    const a = state.resources[0]
    state = await store.save(definition('b'), state.revision)
    const b = state.resources.at(-1)!
    state = await store.save({ category: 'skill', name: 'settings', toolType: 'pi', payload: { kind: 'native', format: 'json', content: '{}' } }, state.revision, undefined, { target, nativeId: 'settings' })
    const snapshot = state.resources.at(-1)!
    for (const card of [a, b]) state = await store.bind({ resourceId: card.id, target, category: 'skill', nativeId: 'settings', appliedRevision: card.revision }, state.revision!)
    let nativeWrites = 0
    const port = { remove: async () => { nativeWrites++ } } as unknown as ConfigurationPort
    const library = configurationLibrary(port, store, target)
    const document = { resource: { id: 'settings', name: 'settings', scope: 'user' }, content: '{}', revision: 'native', format: 'json', native: {} } satisfies ConfigurationDocument
    await library.read()
    assert.equal(library.linked('skill', 'settings')?.resource.id, snapshot.id, 'provenance is display context only')
    await assert.rejects(library.remove('skill', document), /关联多项资源/)
    assert.equal(nativeWrites, 0)
    await assert.rejects(library.removed('skill', 'settings', undefined as never), /取消关联需要指定资源/)
    await assert.rejects(library.removed('skill', 'settings', snapshot.id), /无法定位/)
    assert.deepEqual(await store.read(), state)
    await library.removed('skill', 'settings', b.id)
    assert.deepEqual((await store.read()).applications.map(row => row.resourceId), [a.id])
    await library.remove('skill', document)
    assert.equal(nativeWrites, 1)
    assert.equal((await store.read()).applications.length, 0)
    await library.remove('skill', document)
    assert.equal(nativeWrites, 2, 'a provenance-only card does not create a binding to remove')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('library removal checks catalog CAS before native writes and reports a later unbind conflict', { category: 'unit', reason: 'Stale editor state must not delete native entries. A catalog advance during removal leaves explicit partial success and retains the binding without retrying native effects.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-remove-cas-'))
  try {
    const store = configurationResourceStore(root), target = '["codex","one"]'
    const definition = { category: 'mcp' as const, name: 'server', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://fixture.test/mcp' } }
    let state = await store.save(definition, null)
    const card = state.resources[0]
    state = await store.bind({ resourceId: card.id, target, category: 'mcp', nativeId: 'mcp:server', appliedRevision: card.revision }, state.revision!)
    let nativeWrites = 0
    const port = { remove: async () => {
      nativeWrites++
      const fresh = await store.read()
      await store.save({ ...definition, description: 'changed during native operation' }, fresh.revision, card.id)
    } } as unknown as ConfigurationPort
    const library = configurationLibrary(port, store, target)
    const document = { resource: { id: 'mcp:server', name: 'server', scope: 'user' }, content: '{}', revision: 'native', format: 'json', native: {} } satisfies ConfigurationDocument
    await library.read()
    state = await store.save({ ...definition, description: 'another editor' }, state.revision, card.id)
    await assert.rejects(library.remove('mcp', document), /重新读取后移除/)
    assert.equal(nativeWrites, 0)
    await library.read()
    await assert.rejects(library.remove('mcp', document), /原生操作已完成，但应用关系未解绑/)
    assert.equal(nativeWrites, 1)
    assert.equal((await store.read()).applications[0].resourceId, card.id)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('library native saves preserve provenance snapshots and bound resource revisions until confirmation', { category: 'unit', reason: '只有当前目标的真实绑定可以建议更新。来源快照和其他目标不受本机保存影响。' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-library-snapshot-'))
  try {
    const store = configurationResourceStore(root), target = '["codex","one"]'
    const definition = { category: 'mcp' as const, name: 'server', toolType: null, payload: { kind: 'mcp' as const, transport: 'http' as const, url: 'https://before.test/mcp' } }
    let state = await store.save(definition, null, undefined, { target, nativeId: 'mcp:server' })
    const card = state.resources[0]
    state = await store.bind({ resourceId: card.id, target: '["codex","other"]', category: 'mcp', nativeId: 'mcp:server', appliedRevision: card.revision }, state.revision!)
    const port = {
      save: async (_category, document, content) => ({ ...document, content }),
      definition: () => ({ ...definition, payload: { ...definition.payload, url: 'https://after.test/mcp' } })
    } satisfies Pick<ConfigurationPort, 'save' | 'definition'>
    const library = configurationLibrary(port as unknown as ConfigurationPort, store, target)
    const document = { resource: { id: 'mcp:server', name: 'server', scope: 'user' }, content: '{}', revision: 'native', format: 'json', native: {} } satisfies ConfigurationDocument
    await library.read()
    assert.equal(library.linked('mcp', document.resource.id)?.via, 'provenance')
    assert.equal(library.linked('mcp', document.resource.id)?.applications.length, 1)
    await library.save('mcp', document, '{"changed":true}')
    assert.deepEqual(await store.read(), state)
    assert.equal(library.updateCandidate(document.resource.id, port.definition()), undefined)
    state = await store.bind({ resourceId: card.id, target, category: 'mcp', nativeId: document.resource.id, appliedRevision: card.revision }, state.revision!)
    await library.read()
    await library.save('mcp', document, '{"changed":true}')
    assert.deepEqual(await store.read(), state)
    assert.equal(library.updateCandidate(document.resource.id, definition), undefined)
    assert.equal(library.updateCandidate(document.resource.id, port.definition()), undefined, '原生编辑不建议用本机连接覆盖共享定义')
    assert.deepEqual(library.choices('mcp'), [], '必须从资源卡预览并应用')
    const source = { category: 'skill' as const, name: 'source', toolType: null, payload: { kind: 'skill' as const, directory: join(root, 'native-source'), content: '# Before' } }
    await mkdir(source.payload.directory, { recursive: true })
    await writeFile(join(source.payload.directory, 'SKILL.md'), source.payload.content)
    state = await store.save(source, state.revision, undefined, { target, nativeId: 'source' })
    await library.read()
    await library.save('skill', { ...document, resource: { ...document.resource, id: 'source', name: 'source' } }, '# After')
    assert.deepEqual(await store.read(), state)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('configuration editor shows the snapshot notice even when another target still applies the card', { category: 'unit', reason: 'The actual save button must describe provenance-only saves based on current link origin, including cards with applications on other targets.', timeout: 60000 }, async () => {
  const compiled = await build({ stdin: { contents: `
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const resource={id:'public',revision:'card-v1',category:'mcp',name:'server',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://before.test/mcp'},provenance:{target:'["codex","one"]',nativeId:'mcp:server'}};
    const state={resources:[resource],applications:[{resourceId:'public',target:'["codex","other"]',category:'mcp',nativeId:'mcp:server',appliedRevision:'card-v1'}],revision:'catalog-v1'};
    let content='{}';window.nativeSaves=0;window.catalogSaves=0;
    const entry={id:'mcp:server',name:'server',scope:'user'};
    const nativeDocument=()=>({resource:entry,content,revision:'native',format:'json',native:{}});
    const port={target:'Codex',toolType:'codex',categories:['mcp'],list:async()=>[entry],read:async()=>nativeDocument(),groups:()=>[],patch:()=>content,validate(){},save:async(_category,_document,value)=>{content=value;window.nativeSaves++;return nativeDocument()}};
    const client={collectPlan:async()=>({resource,catalogRevision:state.revision,requiresOverwrite:false}),read:async()=>state,save:async()=>{window.catalogSaves++;throw new Error('unexpected public save')},bind:async()=>{throw new Error('unexpected bind')},unbind:async()=>{throw new Error('unexpected unbind')}};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){},reportError(e){throw e}},port,()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}),{target:'["codex","one"]',client,status:async()=>({guard:'resource-library-status-v1',state:'ready'})});
    controller.selectCategory('mcp');
  `, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main></main>')
    await page.addScriptTag({ content: compiled.outputFiles[0].text })
    await page.locator('[data-resource-link]').waitFor()
    await page.getByRole('button', { name: '更新到我的资源', exact: true }).waitFor()
    await page.locator('[data-raw] summary').click()
    await page.getByLabel('原始配置文件内容').fill('{"changed":true}')
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await page.locator('[data-save-result-title]').filter({hasText:'保存成功'}).waitFor();await page.locator('[data-save-result-message]').filter({hasText:'我的资源仍是上次快照'}).waitFor()
    assert.equal(await page.evaluate('window.nativeSaves'), 1)
    assert.equal(await page.evaluate('window.catalogSaves'), 0)
  } finally { await browser.close() }
})

caseTest('Native configuration filters preserve empty allow lists, comments, unknown fields and stale-file protection', {category:'unit',reason:'Temporary native TOML and JSONC files exercise production source resolvers and atomic CAS writes, not personal configuration.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-unified-config-'))
  try {
    const initial='# user comment\nmodel = "old"\nunknown = "keep"\n[mcp_servers.github]\ncommand = "server" # command note\nenabled_tools = ["read"]\ndisabled_tools = ["write"]\n'
    await writeFile(join(root,'config.toml'),initial)
    const runtime={target:{tool:'codex' as const,id:'00000000-0000-0000-0000-000000000001'},root,version:'0.160.1'}
    const source=(await codexConfigurationSources(runtime)).sources[0]
    assert.equal(source.document.readOnlyReason,undefined)
    const newer=(await codexConfigurationSources({...runtime,version:'0.175.0'})).sources[0].document
    assert.equal(newer.readOnly,undefined)
    const unverified=(await codexConfigurationSources({...runtime,version:'0.154.0'})).sources[0].document
    assert.equal(unverified.readOnly,true);assert.equal(unverified.readOnlyReason,'版本未验证')
    const readonlyPort=codexConfigurationPort(runtime.target.id,async<T>()=>({document:unverified}) as T)
    assert.equal((await readonlyPort.read('model',{id:'model',name:'默认模型',scope:'用户'})).readOnlyReason,'版本未验证')
    const changed=patchConfiguration(initial,'toml',['mcp_servers','github','enabled_tools'],[])
    const data=parseConfiguration(changed,'toml');assert.deepEqual((data.mcp_servers as Record<string,Record<string,unknown>>).github.enabled_tools,[])
    assert.equal(changed.includes('# command note'),true);assert.equal(data.unknown,'keep')
    const result=await agentFiles({action:'agent.files.save',target:runtime.target,key:'user_config',content:changed,expectedRevision:source.document.revision},runtime,codexConfigurationSources,undefined,(_doc,text)=>validateCodexConfiguration(text))
    assert.equal('saved' in result&&result.saved,true)
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:'user_config',content:initial,expectedRevision:source.document.revision},runtime,codexConfigurationSources),/changed/)
    assert.equal(await readFile(join(root,'config.toml'),'utf8'),changed)
    const yaml='# top\nname: Code\ntools:\n  mcp:\n    - name: github # keep server\n      allowed_tools: [read]\nother: keep\n'
    const patched=patchConfiguration(yaml,'yaml',['tools','mcp',0,'allowed_tools'],[])
    const envText='[mcp_servers.github.env]\nTOKEN="fixture" # retained\n'
    const envPatched=patchConfiguration(envText,'toml',['mcp_servers','github','env'],{TOKEN:'fixture',REGION:'test'})
    assert.equal(envPatched.includes('# retained'),true);assert.deepEqual({...((parseConfiguration(envPatched,'toml').mcp_servers as Record<string,Record<string,unknown>>).github.env as Record<string,unknown>)},{TOKEN:'fixture',REGION:'test'})
    assert.equal(patched.includes('# keep server'),true);assert.equal(parseConfiguration(patched,'yaml').other,'keep')
    await assert.rejects(Promise.resolve().then(()=>validateCodexConfiguration(' [mcp_servers.bad]\ncommand="run"\nurl="http://example"\n')),/不能同时/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex common port keeps MCP filters independent and protects provider names containing path separators', {category:'unit',reason:'Production native projection and patches preserve exact provider/server keys, empty allow lists and blacklist precedence.',timeout:30000},async()=>{
  const content='model="default"\n[model_providers."custom/vendor"]\nname="Vendor"\nbase_url="https://before.example"\n[mcp_servers."github/team"]\ncommand="server"\nenabled_tools=["read"]\ndisabled_tools=["write"]\n'
  const native={key:'user_config',content,format:'toml',dialect:'codex',scope:'role',revision:'a'.repeat(64)}
  const port=codexConfigurationPort('00000000-0000-0000-0000-000000000001',async<T>()=>({document:native}) as T)
  const servers=await port.list('mcp'),server=servers.find(s=>s.id==='mcp:github/team')!
  assert.equal(servers.length,1)
  const document=await port.read('mcp',server),groups=port.groups('mcp',document,content)
  const allow=groups.flatMap(g=>g.fields).find(f=>f.label==='允许的工具')!
  const patched=port.patch('mcp',document,content,allow.id,'[]');port.validate('mcp',document,patched)
  assert.deepEqual((parseConfiguration(patched,'toml').mcp_servers as Record<string,Record<string,unknown>>)['github/team'].enabled_tools,[])
  assert.deepEqual((parseConfiguration(patched,'toml').mcp_servers as Record<string,Record<string,unknown>>)['github/team'].disabled_tools,['write'])
  const models=await port.list('model'),model=await port.read('model',models[0])
  const address=port.groups('model',model,content).flatMap(g=>g.fields).find(f=>f.label==='Base URL')!
  const modelPatched=port.patch('model',model,content,address.id,'https://after.example')
  assert.equal((parseConfiguration(modelPatched,'toml').model_providers as Record<string,Record<string,unknown>>)['custom/vendor'].base_url,'https://after.example')
})

caseTest('Codex Skill resources expose an enable switch without synthetic policy entries and preserve native rules', {category:'unit',reason:'Native Skill inventory and configuration projection exercise enable, disable, comment preservation and readback without touching personal files.',timeout:30000},async()=>{
  let content='# keep comment\nmodel="keep"\n[[skills.config]]\npath="/fixture/disabled/SKILL.md"\nenabled=false # keep rule\nextra="retain"\n',revision='a'.repeat(64)
  const skill={name:'disabled',path:'/fixture/disabled/SKILL.md',enabled:false,sourceKey:'skill_fixture'}
  const document=()=>({key:'user_config',content,revision,format:'toml',dialect:'codex',scope:'role'})
  const port=codexConfigurationPort('00000000-0000-0000-0000-000000000001',async<T>(command:Record<string,unknown>)=>{
    if(command.action==='codex.config.category')return {configuration:{skills:[skill]}} as T
    if(command.action==='config.native.read')return {document:command.key==='skill_fixture'?{...document(),content:'# disabled\nUseful instructions',format:'markdown',readOnly:true}:document()} as T
    if(command.action==='config.native.save'){assert.equal(command.expectedRevision,revision);content=command.content as string;revision='b'.repeat(64);return {document:document(),saved:true} as T}
    throw new Error('Unexpected command')
  })
  const resources=await port.list('skill');assert.equal(resources.length,1);assert.equal(resources[0].name,'disabled')
  const doc=await port.read('skill',resources[0]),fields=port.groups('skill',doc,doc.content).flatMap(group=>group.fields)
  assert.equal(fields.some(f=>f.label.includes('JSON')),false)
  const toggle=fields.find(f=>f.label==='启用此 Skill')!;assert.equal(toggle.kind,'toggle');assert.equal(toggle.value,'false')
  const changed=port.patch('skill',doc,doc.content,toggle.id,'true');port.validate('skill',doc,changed)
  assert.equal(changed.includes('# keep rule'),true);assert.equal(changed.includes('extra="retain"'),true)
  const saved=await port.save('skill',doc,changed);assert.equal(port.groups('skill',saved,saved.content)[0].fields[0].value,'true')
  const fresh={...doc,content:'model="keep"\n'}
  const disabled=port.patch('skill',fresh,fresh.content,toggle.id,'false');assert.equal((parseConfiguration(disabled,'toml').skills as {config:Array<{enabled:boolean}>}).config[0].enabled,false)
})

caseTest('Codex MCP creation uses a connection form without synthetic servers and preserves unrelated native settings', {category:'unit',reason:'Real browser drives the common editor and Codex adapter from an empty MCP catalog through cancel, draft creation, HTTP configuration and save/readback.',timeout:60000},async()=>{
  const compiled=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {codexConfigurationPort} from './business/domain/agent-adapter-codex/src/client/ui/configuration-port.ts';
    let content='# personal note\\nmodel="keep-model"\\nunknown="keep"\\n[mcp_servers]\\n',revision='a'.repeat(64);window.saves=0;
    const nativeDocument=()=>({key:'user_config',content,revision,format:'toml',dialect:'codex',scope:'role',path:'/fixture/config.toml'});
    const request=async command=>{if(command.action==='config.native.read')return {document:nativeDocument()};if(command.action==='config.native.save'){if(command.expectedRevision!==revision)throw new Error('stale');content=command.content;revision='b'.repeat(64);window.saved=content;window.saves++;return {document:nativeDocument(),saved:true}};throw new Error('unexpected action')};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)},reportError(e){throw e}},codexConfigurationPort('00000000-0000-0000-0000-000000000001',request),()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));controller.selectCategory('mcp');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:900px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage(),address=server.address();if(!address||typeof address==='string')throw new Error('Missing port');await page.goto(`http://127.0.0.1:${address.port}`)
    await page.getByRole('button',{name:'＋ 添加 MCP',exact:true}).waitFor();assert.equal(await page.locator('[data-list] button').count(),0)
    await page.getByRole('button',{name:'＋ 添加 MCP',exact:true}).click();await page.getByLabel('Server 名称',{exact:true}).fill('cancel-me')
    await page.locator('[data-tabs]').getByRole('button',{name:'Model',exact:true}).click();assert.equal(await page.getByLabel('Server 名称',{exact:true}).isVisible(),true)
    await page.getByRole('button',{name:'取消',exact:true}).click();assert.equal(await page.locator('body').getAttribute('data-dirty'),'false')
    await page.getByRole('button',{name:'＋ 添加 MCP',exact:true}).click();await page.getByLabel('Server 名称',{exact:true}).fill('github');await page.getByLabel('连接方式',{exact:true}).selectOption('http');await page.getByLabel('命令或服务地址',{exact:true}).fill('https://fixture.example/mcp');await page.getByRole('button',{name:'继续配置',exact:true}).click()
    await page.getByLabel('URL',{exact:true}).waitFor();assert.equal(await page.getByLabel('URL',{exact:true}).inputValue(),'https://fixture.example/mcp');assert.equal(await page.evaluate('window.saves'),0);assert.equal(await page.locator('[data-raw]').getAttribute('open'),null)
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.locator('[data-save-result-title]').filter({hasText:'保存成功'}).waitFor()
    const saved=await page.evaluate('window.saved') as string,data=parseConfiguration(saved,'toml');assert.equal(data.model,'keep-model');assert.equal(data.unknown,'keep');assert.equal(saved.includes('# personal note'),true)
    const mcp=(data.mcp_servers as Record<string,Record<string,unknown>>).github;assert.equal(mcp.url,'https://fixture.example/mcp');assert.equal(mcp.command,undefined);assert.equal(mcp.enabled,false);assert.equal(await page.evaluate('window.saves'),1);assert.equal(await page.locator('[data-list] button').count(),1)
    assert.equal((await page.locator('[data-list] button').first().evaluate(element => element.getBoundingClientRect().height)) >= 52, true)
    assert.equal(await page.locator('[data-list] button').first().evaluate(element => getComputedStyle(element).justifyContent), 'start')
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
})

caseTest('iCode Model creation collects provider and model ID and saves validated native YAML', {category:'unit',reason:'Real browser drives the production iCode adapter creation form; the model draft stays local until save, then passes native model validation.',timeout:60000},async()=>{
  const compiled=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {chrysConfigurationPort} from './business/domain/agent-adapter-icode/src/client/ui/configuration-port.ts';
    window.saves=0;
    const inventory={resources:[]};
    const request=async command=>{if(command.action==='chrys.configuration.list')return {inventory};if(command.action==='chrys.configuration.save'){if(command.kind!=='model')throw new Error('unexpected save kind '+command.kind);window.saved=command.content;window.saves++;return {document:{resource:{kind:'model',key:command.key,name:'team-review'},content:command.content,revision:'saved',format:'yaml'}}};throw new Error('unexpected command '+command.action)};
    const catalog={status:async()=>({guard:'resource-library-status-v1',state:'ready'}),target:'/fixture/icode',client:{read:async()=>({resources:[],applications:[],revision:null}),isAcquired:async()=>false,save:async()=>({resources:[],applications:[],revision:null}),bind:async()=>({resources:[],applications:[],revision:null}),unbind:async()=>({resources:[],applications:[],revision:null})}};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)},reportError(e){throw e}},chrysConfigurationPort({entry:'/fixture/icode',target:'/fixture/icode',version:'0.28.0',configRoot:'/fixture/home'},request),()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}),catalog);controller.selectCategory('model');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:900px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage(),address=server.address();if(!address||typeof address==='string')throw new Error('Missing port');await page.goto(`http://127.0.0.1:${address.port}`)
    await page.getByRole('button',{name:'＋ 添加模型',exact:true}).waitFor()
    await page.getByRole('button',{name:'＋ 添加模型',exact:true}).click()
    await page.getByLabel('模型名称',{exact:true}).fill('team-review');await page.getByLabel('服务商',{exact:true}).selectOption('anthropic');await page.getByLabel('模型 ID',{exact:true}).fill('claude-sonnet-4-5')
    await page.getByRole('button',{name:'继续配置',exact:true}).click()
    await page.locator('[data-model-fields]').waitFor();await page.getByRole('button',{name:'添加到我的资源',exact:true}).waitFor();assert.equal(await page.locator('[data-model-field=provider]').inputValue(),'anthropic');assert.equal(await page.locator('[data-model-field=model_id]').inputValue(),'claude-sonnet-4-5');assert.equal(await page.evaluate('window.saves'),0)
    assert.equal(await page.getByLabel('流式输出',{exact:true}).evaluate(element=>getComputedStyle(element).width),'48px')
    assert.equal(await page.getByLabel('流式输出',{exact:true}).evaluate(element=>getComputedStyle(element).height),'28px')
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.locator('[data-save-result-title]').filter({hasText:'保存成功'}).waitFor()
    const saved=await page.evaluate('window.saved') as string,data=parseChrysConfiguration(saved,'yaml')
    assert.ok(typeof data.id==='string')
    assert.match(data.id,/^[a-f0-9]{12}$/)
    assert.deepEqual({name:data.name,provider:data.provider,model_id:data.model_id},{name:'team-review',provider:'anthropic',model_id:'claude-sonnet-4-5'})
    validateModel(data)
    assert.equal(await page.evaluate('window.saves'),1)
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
  const direct=chrysConfigurationPort({entry:'/fixture/icode',target:'/fixture/icode',version:'0.28.0',configRoot:'/fixture/home'},async()=>({inventory:{resources:[]}}) as never)
  await assert.rejects(direct.create!('model','team-review',{[JSON.stringify(['provider'])]:'unknown-provider'}),/受支持的服务商/)
})

caseTest('Agent controls configure tools, Skill discovery, child roles and approval without JSON entry and preserve native extensions', {category:'unit',reason:'A real browser drives the production iCode port and common collection controls; editing nested settings preserves MCP definitions and unknown child fields.',timeout:60000},async()=>{
  const profile={name:'Code',model:{profile_id:''},instructions:'Be helpful',tools:{builtins:['filesystem.read','filesystem.write'],custom:[],mcp:[{name:'fixture',command:'run',extension:'keep'}],shell_filter:null},skills:{paths:[],auto_load_user_agents_skills:true,auto_load_cwd_agents_skills:true},sub_agents:{max_total_concurrency:3,agents:[{profile:'General',max_concurrency:3,native_extension:'keep'}]},approval:{default:'auto',overrides:{shell:'require'},user_can_override:false},native_extension:{keep:true}}
  const compiled=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {chrysConfigurationPort} from './business/domain/agent-adapter-icode/src/client/ui/configuration-port.ts';
    let content=${JSON.stringify(JSON.stringify(profile))};let revision='original';
    const inventory={resources:[{kind:'agent',key:'Code',name:'Code'},{kind:'agent',key:'General',name:'General'}]};
    const nativeDocument=()=>({resource:inventory.resources[0],content,revision,format:'json'});
    const request=async command=>{if(command.action==='chrys.configuration.list')return {inventory};if(command.action==='chrys.configuration.read')return {document:nativeDocument()};if(command.action==='chrys.configuration.save'){if(command.expectedRevision!==revision)throw new Error('stale');content=command.content;revision='saved';window.saved=JSON.parse(content);return {document:nativeDocument()}};throw new Error('unexpected command')};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){},reportError(e){throw e}},chrysConfigurationPort({entry:'/fixture/icode',target:'/fixture/icode',version:'0.28.0',configRoot:'/fixture/home'},request),()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));controller.selectCategory('agent');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:900px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage({viewport:{width:1500,height:1100}}),address=server.address();if(!address||typeof address==='string')throw new Error('Missing port');await page.goto(`http://127.0.0.1:${address.port}`)
    await page.locator('[data-title]').filter({hasText:'Code'}).waitFor();assert.equal(await page.getByLabel('修改文件',{exact:true}).count(),1,await page.locator('main').innerText());await page.locator('[data-section-tabs]').getByRole('button',{name:'工具',exact:true}).click();await page.getByLabel('修改文件',{exact:true}).uncheck()
    await page.locator('[data-section-tabs]').getByRole('button',{name:'Skills',exact:true}).click()
    await page.getByLabel('加载工作目录 Skill',{exact:true}).uncheck()
    await page.getByRole('button',{name:'＋ 添加额外搜索路径',exact:true}).click();await page.getByLabel('额外搜索路径 1',{exact:true}).fill('/fixture/skills');await page.getByLabel('额外搜索路径 1',{exact:true}).dispatchEvent('change')
    await page.locator('[data-section-tabs]').getByRole('button',{name:'子 Agent',exact:true}).click()
    await page.getByLabel('子 Agent 1 并发上限',{exact:true}).fill('4');await page.getByLabel('子 Agent 1 并发上限',{exact:true}).dispatchEvent('change')
    await page.locator('[data-section-tabs]').getByRole('button',{name:'工具',exact:true}).click()
    await page.getByLabel('按工具覆盖 1 值',{exact:true}).selectOption('skip')
    assert.equal(await page.locator('[data-groups]').getByText(/JSON/).count(),0)
    assert.deepEqual(await page.locator('[data-section-tabs] button').allTextContents(),['基本','指令','工具','子 Agent','Skills','MCP','记忆','上下文压缩'])
    await page.locator('[data-section-tabs]').getByRole('button',{name:'记忆',exact:true}).click();await page.getByRole('button',{name:'＋ 添加记忆文件',exact:true}).click();await page.getByLabel('记忆文件 1',{exact:true}).fill('notes.md');await page.getByLabel('记忆文件 1',{exact:true}).dispatchEvent('change')
    await page.locator('[data-section-tabs]').getByRole('button',{name:'上下文压缩',exact:true}).click();await page.getByLabel('LAST_WORDS 最大输出 Token',{exact:true}).fill('16000');await page.getByLabel('LAST_WORDS 最大输出 Token',{exact:true}).dispatchEvent('change')
    await page.locator('[data-section-tabs]').getByRole('button',{name:'基本',exact:true}).click();assert.equal(await page.getByLabel('名称',{exact:true}).inputValue(),'Code');assert.equal(await page.getByLabel('修改文件',{exact:true}).isVisible(),false)

    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.locator('[data-save-result-title]').filter({hasText:'保存成功'}).waitFor()
    const saved=await page.evaluate('window.saved') as typeof profile & {memory:{files:string[]};compaction:{last_words_max_output_tokens:number}}
    assert.deepEqual(saved.memory.files,['notes.md']);assert.equal(saved.compaction.last_words_max_output_tokens,16000)
    assert.deepEqual(saved.tools.builtins,['filesystem.read']);assert.equal(saved.skills.auto_load_cwd_agents_skills,false);assert.deepEqual(saved.skills.paths,['/fixture/skills']);assert.equal(saved.sub_agents.agents[0].max_concurrency,4);assert.equal(saved.approval.overrides.shell,'skip')
    assert.equal(saved.sub_agents.agents[0].native_extension,'keep');assert.equal(saved.tools.mcp[0].extension,'keep');assert.deepEqual(saved.native_extension,{keep:true})
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
})

caseTest('Read-only Skill scope remains browsable and role actions open the native discovery section', {category:'unit',reason:'A real browser checks the production Manager and iCode adapter together: scope first, collapsed content, enabled inspection actions, and role navigation without writes.',timeout:60000},async()=>{
  const compiled=await build({stdin:{contents:String.raw`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {chrysConfigurationPort} from './business/domain/agent-adapter-icode/src/client/ui/configuration-port.ts';
    const role=(key,sharedUser)=>({key,name:key,paths:[],sharedUser,project:true,inlineNames:[],scriptTimeout:300,scriptExtensions:['.py']});window.opens=0;
    const request=async command=>{if(command.action==='chrys.configuration.list')return {inventory:{resources:[{kind:'skill',key:'shared_example',name:'example',scope:'shared'},{kind:'agent',key:'Code',name:'Code'}]}};
      if(command.action==='chrys.configuration.skill-open'){window.opens++;return {opened:'/fixture/shared/example'}}
      if(command.action==='chrys.configuration.read')return {document:command.kind==='skill'?{resource:{kind:'skill',key:'shared_example',name:'example',scope:'shared'},content:'---\nname: example\ndescription: Long description\n---\n\n# Long instructions\n',revision:'skill',format:'markdown',readOnly:true,path:'/fixture/shared/example/SKILL.md',skill:{installationPath:'/fixture/shared/example',scope:'shared',inventorySource:'/fixture/shared',roles:[role('Code',true),role('Explore',false)],attachments:[]}}:{resource:{kind:'agent',key:'Code',name:'Code'},content:JSON.stringify({name:'Code',skills:{auto_load_user_agents_skills:true}}),revision:'role',format:'json'}};throw new Error('Unexpected write or request')};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)},reportError(e){throw e}},chrysConfigurationPort({entry:'/fixture/icode',target:'/fixture/icode',version:'0.28.0',configRoot:'/fixture/home'},request),()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}}));controller.selectCategory('skill');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:900px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage(),address=server.address();if(!address||typeof address==='string')throw new Error('Missing port');await page.goto(`http://127.0.0.1:${address.port}`)
    const table=page.getByRole('table',{name:'各角色的范围配置'});await table.waitFor();await assertLocatorInnerText(table, /Code.*配置包含此目录.*Explore.*未开启/s)
    assert.equal(await page.locator('[data-skill-body]').isVisible(),false);assert.equal(await page.locator('[data-skill-description]').isVisible(),false);assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isVisible(),false)
    assert.equal(await page.locator('[data-editor-heading] [data-read-only]').isVisible(),true)
    const raw=page.locator('[data-content]');assert.equal(await raw.evaluate(node=>(node as HTMLTextAreaElement).readOnly),true);assert.equal(await raw.isDisabled(),false)
    const original=await raw.inputValue();await raw.evaluate(node=>{(node as HTMLTextAreaElement).value='changed';node.dispatchEvent(new Event('input',{bubbles:true}))});assert.equal(await raw.inputValue(),original)
    await page.getByRole('button',{name:'扫描规则 ›',exact:true}).click();assert.equal(await page.locator('[data-skill-range]').isVisible(),true)
    await page.getByRole('button',{name:'打开目录',exact:true}).click();await page.waitForFunction(()=> (window as unknown as {opens:number}).opens===1)
    await page.getByText('查看内容',{exact:true}).click();assert.equal(await page.locator('[data-skill-body]').isVisible(),true)
    await table.getByRole('button',{name:'配置 Code',exact:true}).click();await page.getByLabel('加载用户共享 Skill',{exact:true}).waitFor();await assertLocatorText(page.locator('[data-section-tabs] button[aria-pressed=true]'), 'Skills');assert.notEqual(await page.locator('body').getAttribute('data-dirty'),'true')
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
})

caseTest('iCode Agent tabs switch to external ACP drafts, preserve typed options and validate compression budgets', {category:'unit',reason:'The production native adapter exercises type cleanup, typed ACP configuration, per-role MCP edits and native compression bounds.',timeout:30000},async()=>{
  const profile={name:'Code',display_name:'Code Agent',instructions:'keep',model:{profile_id:''},tools:{mcp:[{name:'fixture',transport:'stdio',command:'run',extension:'keep'}]},memory:{files:[]},compaction:{last_words_max_output_tokens:20000},native_extension:'keep'}
  const content=JSON.stringify(profile),native={resource:{kind:'agent',key:'Code',name:'Code'},content,revision:'original',format:'json'}
  const port=chrysConfigurationPort({entry:'/fixture/icode',target:'/fixture/icode',version:'0.28.0',configRoot:'/fixture/home'},async<T>(command:Record<string,unknown>)=>{
    if(command.action==='chrys.configuration.list')return {inventory:{resources:[native.resource]}} as T
    return {document:native} as T
  })
  const [resource]=await port.list('agent'),doc=await port.read('agent',resource),groups=port.groups('agent',doc,content)
  const created=await port.create!('agent','Custom');assert.equal(created.format,'yaml');assert.equal(created.content.startsWith('name: Custom'),true);assert.equal(parseConfiguration(created.content,'yaml').name,'Custom')
  const transport=groups.flatMap(g=>g.fields).find(f=>f.label==='Server')!
  const mcpChanged=port.patch('agent',doc,content,transport.id,JSON.stringify([{...profile.tools.mcp[0],description:'edited'}]))
  assert.equal((JSON.parse(mcpChanged).tools.mcp[0]).extension,'keep')
  const type=groups.flatMap(g=>g.fields).find(f=>f.label==='Agent 类型')!
  const acp=port.patch('agent',doc,content,type.id,'acp'),data=JSON.parse(acp)
  assert.equal(data.tools,undefined);assert.equal(data.model,undefined);assert.equal(data.sub_agent_only,true);assert.equal(data.native_extension,'keep');assert.equal(JSON.parse(content).instructions,'keep')
  const acpGroups=port.groups('agent',doc,acp);assert.deepEqual([...new Set(acpGroups.map(g=>g.tab))],['基本','ACP'])
  const options=acpGroups.flatMap(g=>g.fields).find(f=>f.label==='配置选项')!
  const changed=port.patch('agent',doc,acp,options.id,JSON.stringify([{key:'feature',type:'boolean',value:'false'},{key:'label',type:'string',value:'false'}]))
  assert.deepEqual(JSON.parse(changed).acp.config_options,{feature:false,label:'false'})
  const builtin=port.patch('agent',doc,changed,type.id,'builtin');assert.equal(JSON.parse(builtin).acp,undefined)
  assert.throws(()=>port.validate('agent',doc,JSON.stringify({...profile,compaction:{last_words_max_output_tokens:999}})),/1000/)
})

caseTest('Pi native configuration edits preserve full model definitions without touching credentials and reject stale revisions', {category:'unit',reason:'Production Pi sources and atomic writer run only in a temporary root; authentication is outside the editable file allowlist.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-pi-config-'))
  try {
    const credentials='{"provider":{"token":"fixture-only"}}\n'
    await writeFile(join(root,'auth.json'),credentials)
    await writeFile(join(root,'models.json'),'{"providers":{"custom":{"models":[{"id":"m","contextWindow":128000}],"api":"openai-completions"}},"unknown":{"keep":true}}\n')
    const runtime={root,target:{tool:'pi' as const},version:'0.85.1'}
    const source=(await piConfigurationSources(runtime)).sources.find(s=>s.document.key==='models')!
    assert.equal(source.document.readOnlyReason,undefined)
    const newer=(await piConfigurationSources({...runtime,version:'0.86.0'})).sources.find(s=>s.document.key==='models')!.document
    assert.equal(newer.readOnly,undefined)
    const unverified=(await piConfigurationSources({...runtime,version:'0.85.0'})).sources.find(s=>s.document.key==='models')!.document
    assert.equal(unverified.readOnly,true);assert.equal(unverified.readOnlyReason,'版本未验证')
    const readonlyPort=piConfigurationPort(async<T>()=>({document:unverified}) as T)
    assert.equal((await readonlyPort.read('model',{id:'models',name:'模型',scope:'用户'})).readOnlyReason,'版本未验证')
    const changed=patchConfiguration(source.document.content,'json',['providers','custom','baseUrl'],'https://fixture.example')
    const saved=await agentFiles({action:'agent.files.save',target:runtime.target,key:'models',content:changed,expectedRevision:source.document.revision},runtime,piConfigurationSources,undefined,(_doc,text)=>validatePiConfiguration(text))
    assert.equal('saved' in saved&&saved.saved,true)
    assert.deepEqual((parseConfiguration(changed,'json').providers as Record<string,Record<string,unknown>>).custom.models,[{id:'m',contextWindow:128000}])
    assert.equal(await readFile(join(root,'auth.json'),'utf8'),credentials)
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:'models',content:'{}',expectedRevision:source.document.revision},runtime,piConfigurationSources),/changed/)
    await assert.rejects(agentFiles({action:'agent.files.read',target:runtime.target,key:'auth'},runtime,piConfigurationSources),/source|key|file/i)
    await assert.rejects(Promise.resolve().then(()=>validatePiConfiguration('{/* JSONC is not Pi JSON */}')),/格式/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode native permission rules participate in MCP edits and remain ordered and revision bound', {category:'unit',reason:'Actual scoped source resolver keeps native V2 permissions separate from server connection data and preserves unrelated categories.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-policy-'))
  try {
    await mkdir(root,{recursive:true})
    const path=join(root,'opencode.jsonc')
    const initial='{// root\n"model":"provider/m","unknown":42,"mcp":{"servers":{"github":{"type":"local","command":["run"],"disabled":false}}},"permissions":[{"action":"github_*","resource":"*","effect":"ask"}]}\n'
    await writeFile(path,initial)
    const runtime={target:{tool:'opencode' as const},root,version:'2.0.9'}
    const source=(await openCodeCategorySources(runtime)).sources.find(s=>s.document.label.includes('mcp 原生'))!
    const changed=patchConfiguration(source.document.content,'jsonc',['permissions'],[{action:'github_read',resource:'*',effect:'allow'},{action:'github_*',resource:'*',effect:'deny'}])
    validateOpenCodeConfiguration(source.document,changed)
    const merged=source.merge(changed),data=parseConfiguration(merged,'jsonc')
    assert.equal(data.model,'provider/m');assert.equal(data.unknown,42);assert.equal(merged.includes('// root'),true)
    assert.deepEqual(data.permissions,[{action:'github_read',resource:'*',effect:'allow'},{action:'github_*',resource:'*',effect:'deny'}])
    await assert.rejects(Promise.resolve().then(()=>validateOpenCodeConfiguration(source.document,'{"permissions":[{"action":"x","effect":"allow"}]}')),/有序规则/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Common configuration editor retains separate native drafts and refuses stale saves across category switches', {category:'unit',reason:'Real browser mounts the production Manager editor with a deterministic native port; user edits remain file-bound while a concurrent disk revision rejects overwrite.',timeout:60000},async()=>{
  const compiled=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    let revision=1;const stored={agent:'original agent',model:'original model',skill:'original skill',mcp:'original mcp'};
    const port={target:'fixture/user',categories:['agent','model','skill','mcp'],async list(category){return [{id:category,name:category,scope:'user'},...(category==='model'?[{id:'model-other',name:'other model',scope:'user'}]:[])]},async read(category,resource){return {resource,content:stored[category],revision:String(revision),format:'fixture',native:{}}},groups(category,d,c){return [{title:'Definition',fields:[{id:'text',label:'Native value',value:c}]}]},patch(category,d,c,f,v){return v},validate(){},canCreate(category){return category==='mcp'},async create(category,id){return {resource:{id,name:id,scope:'user'},content:'new config',revision:null,format:'fixture',native:{}}},async save(category,d,c){if(d.revision!==null&&d.revision!==String(revision))throw new Error('file changed');stored[category]=c;revision++;return {...d,content:c,revision:String(revision)}}};
    const controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)},reportError(e){throw e}},port,()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return 'fixture/user'}}));
    window.bump=()=>revision++;window.controller=controller;controller.setWorkingDirectory('/initial');controller.selectCategory('model');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main style="height:700px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try{const page=await browser.newPage();const address=server.address();if(!address||typeof address==='string')throw new Error('Missing fixture port');await page.goto(`http://127.0.0.1:${address.port}`)
    await page.getByLabel('Native value').waitFor();assert.equal(await page.getByLabel('Native value').inputValue(),'original model')
    await page.getByLabel('Native value').fill('changed model')
    assert.equal(await page.locator('[data-category=model]').getAttribute('data-draft-count'),'1','typing marks the category before blur')
    assert.equal(await page.locator('[data-resource-id=model] [data-draft-badge]').isVisible(),true)
    assert.equal(await page.locator('[data-editor-draft]').isVisible(),true)
    await page.locator('[data-list]').getByRole('button',{name:'other model',exact:true}).click()
    await page.getByLabel('Native value').fill('other model draft')
    assert.equal(await page.locator('[data-category=model]').getAttribute('data-draft-count'),'2')
    await page.locator('[data-list]').getByRole('button',{name:'model',exact:true}).click()
    assert.equal(await page.getByLabel('Native value').inputValue(),'changed model')
    await page.locator('[data-tabs]').getByRole('button',{name:'Agent',exact:true}).click();await page.getByLabel('Native value').waitFor();await page.getByLabel('Native value').fill('changed agent');await page.getByLabel('Native value').dispatchEvent('change')
    await page.locator('[data-tabs]').getByRole('button',{name:'Model',exact:true}).click();assert.equal(await page.getByLabel('Native value').inputValue(),'changed model')
    await page.evaluate('window.bump()');await page.getByRole('button',{name:'保存到当前 Agent'}).click();await page.getByRole('alert').filter({hasText:'配置已发生变化'}).waitFor();assert.equal(await page.getByLabel('原始配置文件内容').inputValue(),'changed model');assert.equal(await page.locator('body').getAttribute('data-dirty'),'true')
    await page.getByRole('button',{name:'放弃修改'}).click();assert.equal(await page.getByLabel('Native value').inputValue(),'original model');assert.equal(await page.locator('body').getAttribute('data-dirty'),'true')
    assert.equal(await page.locator('[data-category=model]').getAttribute('data-draft-count'),'1','discard clears only the current resource')
    assert.equal(await page.locator('[data-category=agent]').getAttribute('data-draft-count'),'1')
    await page.locator('[data-list]').getByRole('button',{name:'other model',exact:true}).click()
    assert.equal(await page.getByLabel('Native value').inputValue(),'other model draft')
    await page.getByRole('button',{name:'放弃修改'}).click()
    await page.getByRole('status').filter({hasText:'已放弃当前修改'}).waitFor()
    assert.equal(await page.locator('[data-category=model]').getAttribute('data-draft-count'),'0')
    await page.locator('[data-tabs]').getByRole('button',{name:'Agent',exact:true}).click();assert.equal(await page.getByLabel('Native value').inputValue(),'changed agent')
    await page.getByRole('button',{name:'放弃修改'}).click();await page.getByRole('status').filter({hasText:'已放弃当前修改'}).waitFor()
    await page.locator('[data-tabs]').getByRole('button',{name:'MCP',exact:true}).click();await page.getByLabel('新资源标识').fill('new-server');await page.getByRole('button',{name:'添加配置',exact:true}).click();await page.getByRole('status').filter({hasText:'新配置草稿'}).waitFor()
    await page.locator('[data-tabs]').getByRole('button',{name:'Model',exact:true}).click();await page.locator('[data-tabs]').getByRole('button',{name:'MCP',exact:true}).click();assert.equal(await page.getByLabel('Native value').inputValue(),'new config')
    await page.getByRole('button',{name:'放弃修改'}).click();await page.getByRole('status').filter({hasText:'已放弃当前修改'}).waitFor();assert.equal(await page.locator('[data-list]').getByRole('button',{name:/new-server/}).count(),0);assert.equal(await page.getByLabel('Native value').inputValue(),'original mcp');assert.equal(await page.locator('body').getAttribute('data-dirty'),'false')
    await page.getByLabel('新资源标识').fill('saved-server');await page.getByRole('button',{name:'添加配置',exact:true}).click();await page.getByRole('status').filter({hasText:'新配置草稿'}).waitFor()
    await page.getByRole('button',{name:'保存到当前 Agent'}).click();await page.locator('[data-save-result-title]').filter({hasText:'保存成功'}).waitFor();assert.equal(await page.locator('[data-status]').isHidden(),true);assert.equal(await page.getByLabel('Native value').inputValue(),'new config');assert.equal(await page.locator('body').getAttribute('data-dirty'),'false')
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()))}
})

caseTest('Undeclared hook keeps the adapter native view while a declared hook uses the shared editor', {category:'unit',reason:'Real browser mounts the production common editor with fake ports: an adapter that declares hook enters the shared editor, one that names hook as native-only keeps its own read view, and one that names neither gets the shared empty state instead of a blank native panel.',timeout:60000},async()=>{
  const unused = async () => { throw new Error('fixture request') }
  assert.equal(codexConfigurationPort('fixture', unused).categories.includes('hook'), false)
  assert.deepEqual(codexConfigurationPort('fixture', unused).nativeOnly,['hook'])
  assert.equal(openCodeConfigurationPort(unused).categories.includes('hook'), false)
  assert.deepEqual(openCodeConfigurationPort(unused).nativeOnly,['hook','plugin'])
  assert.equal(piConfigurationPort(unused).categories.includes('hook'), false)
  assert.deepEqual(piConfigurationPort(unused).nativeOnly,['hook','plugin'])
  assert.equal(chrysConfigurationPort({ entry: '/test/chrys', target: '/test/chrys', configRoot: '/test/config', version: '0.28.0' }, unused).categories.includes('hook'), true)
  const compiled=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.nativeCalls=[];window.nativeMounts=[];
    const stored={model:'original model',skill:'original skill',hook:'version: 1\\nhooks: []\\n'};
    const port=(declared,nativeOnly=[],reason)=>Object.assign({target:'fixture/user',categories:declared,nativeOnly,async list(category){return [{id:category,name:category,scope:'user'}]},async read(category,resource){return {resource,content:stored[category],revision:'1',format:category==='hook'?'yaml':'fixture',native:{}}},groups(category,document,content){return category==='hook'?[]:[{title:'Definition',fields:[{id:'text',label:'Native value',value:content}]}]},patch(category,document,content,field,value){return value},validate(){},async save(category,document,content){return {...document,content}}},reason?{unavailableReason:reason}:{});
    const native=()=>({activate(){window.nativeCalls.push('activate')},selectCategory(value){window.nativeCalls.push(value)},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return 'fixture/user'}});
    window.mount=(selector,port)=>mountConfigurationEditor(document.querySelector(selector),{signal:new AbortController().signal,setDirty(){},reportError(error){throw error}},port,()=>{window.nativeMounts.push(selector);return native()});
    window.undeclared=window.mount('#undeclared',port(['model','skill']));
    window.nativeOnly=window.mount('#native-only',port(['model','skill'],['hook']));
    window.declared=window.mount('#declared',port(['model','skill','hook']));
    window.undeclared.selectCategory('skill');
    window.nativeOnly.selectCategory('hook');
    window.declared.selectCategory('hook');`,resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser'})
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/ui.js'?'text/javascript':'text/html');response.end(request.url==='/ui.js'?compiled.outputFiles[0].text:'<main id="undeclared" style="height:700px"></main><main id="native-only" style="height:700px"></main><main id="declared" style="height:700px"></main><script type="module" src="/ui.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening')
  const browser=await launchTestBrowser()
  try{const page=await browser.newPage();const address=server.address();if(!address||typeof address==='string')throw new Error('Missing fixture port');await page.goto(`http://127.0.0.1:${address.port}`)
    const undeclared=page.locator('#undeclared'),nativeOnly=page.locator('#native-only'),declared=page.locator('#declared')
    await undeclared.getByLabel('Native value').waitFor();assert.equal(await undeclared.getByLabel('Native value').inputValue(),'original skill')
    await page.waitForFunction(()=>[...(document.querySelector('#undeclared')?.querySelectorAll<HTMLButtonElement>('[data-tabs] button')??[])].some(b=>b.textContent==='MCP'&&b.disabled))
    assert.equal(await undeclared.locator('[data-tabs]').getByRole('button',{name:'Hook',exact:true}).evaluate(node=>(node as HTMLButtonElement).disabled),true)
    assert.equal(await undeclared.locator('[data-native]').isVisible(),false)
    assert.deepEqual(await page.evaluate(()=>(window as any).nativeMounts),['#native-only'])
    await nativeOnly.locator('[data-native]').waitFor()
    assert.equal(await nativeOnly.locator('[data-native]').isVisible(),true)
    assert.equal(await nativeOnly.locator('[data-native-choose]').isVisible(), false)
    assert.equal(await nativeOnly.locator('[data-workspace]').isVisible(),false)
    assert.equal(await nativeOnly.getByText('当前工具不支持此配置类别。',{exact:true}).count(),0)
    assert.equal(await nativeOnly.locator('[data-tabs]').getByRole('button',{name:'Hook',exact:true}).evaluate(node=>(node as HTMLButtonElement).disabled),false)
    assert.equal((await page.evaluate(()=>(window as any).nativeCalls)).includes('hook'),true)
    await nativeOnly.locator('[data-tabs]').getByRole('button',{name:'Skill',exact:true}).click()
    await nativeOnly.locator('[data-workspace]').waitFor();assert.equal(await nativeOnly.locator('[data-workspace]').isVisible(),true)
    assert.equal(await nativeOnly.locator('[data-native]').isVisible(),false)
    assert.equal(await declared.locator('[data-native]').isVisible(),false)
    assert.equal(await declared.getByText('当前工具不支持此配置类别。',{exact:true}).count(),0)
    await assertLocatorText(declared.locator('[data-tabs] button[aria-pressed=true]'), 'Hook')
    assert.equal((await page.evaluate(()=>(window as any).nativeMounts)).includes('#declared'),false)
  }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
})

caseTest('Every adapter routes each category to exactly one surface', {category:'unit',reason:'Four production ports are projected through the shared routing decision so an adapter cannot silently change where a category appears; the matrix is the common standard that was missing when declaring hook for one adapter moved three others.',timeout:30000},async()=>{
  const {routeConfiguration}=await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  assert.equal(typeof routeConfiguration,'function','共享路由决策必须存在，页签去向不能由调用点各自重算')
  const unused=async()=>{throw new Error('fixture request')}
  const ports={
    codex:codexConfigurationPort('fixture',unused),
    opencode:openCodeConfigurationPort(unused),
    pi:piConfigurationPort(unused),
    icode:chrysConfigurationPort({entry:'/test/chrys',target:'/test/chrys',configRoot:'/test/config',version:'0.28.0'},unused),
  }
  const expected={
    codex:{agent:'shared',model:'shared',skill:'shared',mcp:'shared',hook:'native',plugin:'empty'},
    opencode:{agent:'shared',model:'shared',skill:'shared',mcp:'shared',hook:'native',plugin:'native'},
    pi:{agent:'empty',model:'shared',skill:'shared',mcp:'empty',hook:'native',plugin:'native'},
    icode:{agent:'shared',model:'shared',skill:'shared',mcp:'shared',hook:'shared',plugin:'empty'},
  } as const
  const failures:string[]=[]
  for(const [name,port] of Object.entries(ports)){
    for(const category of ['agent','model','skill','mcp','hook','plugin'] as const){
      const route=routeConfiguration(port,category)
      const want=expected[name as keyof typeof expected][category]
      if(route.kind!==want)failures.push(`${name}/${category}: 期望 ${want}，实际 ${route.kind}`)
      if(route.kind==='empty'&&!route.reason?.trim())failures.push(`${name}/${category}: 空态没有说明原因`)
      if(route.kind==='native'&&(port.categories as string[]).includes(category))failures.push(`${name}/${category}: 已声明管理却仍走原生视图`)
    }
  }
  assert.deepEqual(failures,[],`路由矩阵不一致：\n${failures.join('\n')}`)
})

caseTest('A category the adapter cannot manage reports the same reason the instance card already shows', {category:'unit',reason:'The instance card and the configuration dialog describe one capability in two places; this locks the shared routing reason to the wording users already read on the card so the two can no longer disagree.',timeout:30000},async()=>{
  const {routeConfiguration}=await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const unused=async()=>{throw new Error('fixture request')}
  const ports={
    codex:codexConfigurationPort('fixture',unused),
    opencode:openCodeConfigurationPort(unused),
    pi:piConfigurationPort(unused),
    icode:chrysConfigurationPort({entry:'/test/chrys',target:'/test/chrys',configRoot:'/test/config',version:'0.28.0'},unused),
  }
  const reasons={
    codex:{plugin:'当前适配器没有已验证的原生配置接口'},
    opencode:{},
    pi:{agent:'当前适配器没有可编辑的原生 Agent 角色配置',mcp:'Pi 原生不提供此配置能力'},
    icode:{plugin:'当前 iCode 接口尚未提供 Plugin 管理能力'},
  } as const
  const failures:string[]=[]
  for(const [name,port] of Object.entries(ports)){
    for(const category of ['agent','model','skill','mcp','hook','plugin'] as const){
      const route=routeConfiguration(port,category)
      const want=(reasons[name as keyof typeof reasons] as Record<string,string|undefined>)[category]
      if(want){
        if(route.kind!=='empty')failures.push(`${name}/${category}: 期望空态，实际 ${route.kind}`)
        else if(route.reason!==want)failures.push(`${name}/${category}: 原因应与实例卡片一致，期望「${want}」，实际「${route.reason}」`)
      } else if(route.kind==='empty'&&route.reason==='当前工具不支持此配置类别。')failures.push(`${name}/${category}: 用了通用兜底文案，没有说明本工具的真实原因`)
    }
  }
  assert.deepEqual(failures,[],`空态原因不一致：\n${failures.join('\n')}`)
})

caseTest('Shared resource catalog preserves target policy, detects drift and retains resources after cancelling application', {category:'unit',reason:'Private temporary resource storage and adapter fixtures verify CAS, portable connections and per-target policy boundaries'}, async()=>{
  const {configurationResourceStore}=await import('../../../foundation/agent-management/src/client/configuration-resources.js')
  const {configurationLibrary}=await import('../../../foundation/agent-management/src/client/configuration-library.js')
  const {stat}=await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'teams-resource-library-'))
  try{
    const store=configurationResourceStore(root),definition={category:'mcp' as const,name:'github',toolType:null,payload:{kind:'mcp' as const,transport:'http' as const,url:'https://example.test/mcp',headers:{Authorization:'Bearer fixture'}}}
    let state=await store.save(definition,null),resource=state.resources[0]
    if (process.platform !== 'win32') assert.equal((await stat(join(root,'configuration-resources.json'))).mode&0o777,0o600)
    await assert.rejects(store.save(definition,null),/已变化/)
    state=await store.bind({resourceId:resource.id,target:'codex-one',category:'mcp',nativeId:'mcp:github',appliedRevision:resource.revision},state.revision!)
    const initial='model="keep-model"\n[mcp_servers.github]\nurl="https://old.test/mcp"\nenabled=true\nenabled_tools=[]\ndisabled_tools=["delete"]\n[unrelated]\nkeep=true\n'
    const port=codexConfigurationPort('one',async command=>{if(command.action==='config.native.read')return {document:{key:'user_config',path:join(root,'config.toml'),format:'toml',content:initial,revision:'native-cas',scope:'settings'}} as never;throw new Error('Unexpected native write')})
    const library=configurationLibrary(port,{read:store.read,save:(d,r,id)=>store.save(d,r,id),bind:(a,r)=>store.bind(a,r),unbind:(t,c,n,rid,r)=>store.unbind(t,c,n,rid,r)},'codex-one')
    await library.read();const draft=await library.draft('mcp',resource),data=parseConfiguration(draft.content,'toml'),server=at(data,['mcp_servers','github']) as Record<string,unknown>
    assert.equal(server.url,'https://example.test/mcp');assert.deepEqual(server.enabled_tools,[]);assert.deepEqual(server.disabled_tools,['delete']);assert.equal(server.enabled,true);assert.equal(data.model,'keep-model');assert.equal(at(data,['unrelated','keep']),true)
    const exported=await port.definition!('mcp',draft,draft.content);assert.equal(exported.toolType,null);assert.equal('enabled_tools' in exported.payload,false)
    state=await store.save({...definition,payload:{...definition.payload,url:'https://new.test/mcp'}},state.revision,resource.id);await library.read();assert.equal(library.linked('mcp','mcp:github')?.pending,true)
    await assert.rejects(store.bind({resourceId:resource.id,target:'codex-one',category:'mcp',nativeId:'mcp:github',appliedRevision:resource.revision},state.revision!),/版本已变化/)
    await assert.rejects(library.removed('mcp','mcp:github',resource.id), /不允许直接解绑/)
    state=await store.read();assert.equal(state.resources.length,1);assert.equal(state.applications.length,1)
    await assert.rejects(Promise.resolve().then(()=>store.save({...definition,payload:{...definition.payload,transport:'stdio'}},state.revision)),/需要有效命令/)
    await writeFile(join(root,'configuration-resources.json'),'{broken');await assert.rejects(store.read(),(reason:unknown)=>(reason as {code?:unknown}|undefined)?.code===pluginStateErrorCode)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('library choices hide source skills, not other-target bindings or dirty declaration rows', {category:'unit',reason:'v3 档案在卡片层：choices 的过滤判据是“来源 Skill（卡片 provenance+Skill 载荷）”。声明行/其他实例的绑定行不再驱动过滤（账本行都是真实应用关系）；受管 Skill 恒可选。'}, async()=>{
  const {configurationResourceStore}=await import('../../../foundation/agent-management/src/client/configuration-resources.js')
  const {configurationLibrary}=await import('../../../foundation/agent-management/src/client/configuration-library.js')
  const root=await mkdtemp(join(tmpdir(),'teams-library-choices-'))
  try{
    const store=configurationResourceStore(root)
    const sharedDir=join(root,'agents-skills','shared-skill')
    const managedDir=join(root,'packages','publication','1.0.0')
    const content='---\nname: shared-skill\ndescription: fixture\n---\n# Skill\n'
    for (const directory of [sharedDir, managedDir]) {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'SKILL.md'), content)
    }
    let state=await store.save({category:'skill',name:'shared-skill',toolType:null,payload:{kind:'skill',directory:sharedDir,content}},null,undefined,{target:'["chrys","current"]',nativeId:'shared_shared-skill'})
    const sharedResource=state.resources[0]
    state=await store.save({category:'skill',name:'managed-skill',toolType:null,payload:{kind:'skill',directory:managedDir,content}},state.revision!)
    const managedResource=state.resources.find(r=>r.name==='managed-skill')!
    state=await store.bind({resourceId:sharedResource.id,target:'["chrys","current"]',category:'skill',nativeId:'shared_shared-skill',appliedRevision:sharedResource.revision},state.revision!)
    state=await store.bind({resourceId:managedResource.id,target:'chrys-other',category:'skill',nativeId:'shared_managed-skill',appliedRevision:managedResource.revision},state.revision!)
    const port={toolType:null,list:async()=>[],applicationTargets:()=>[]} as never
    const library=configurationLibrary(port,{read:store.read,save:(d,r,id,prov)=>store.save(d,r,id,prov),bind:(a,r)=>store.bind(a,r),unbind:(t,c,n,rid,r)=>store.unbind(t,c,n,rid,r)},'["chrys","current"]')
    await library.read()
    const choices=library.choices('skill')
    assert.equal(choices.some(r=>r.id===sharedResource.id),false,'the source skill is hidden (card provenance, non-managed directory)')
    assert.equal(choices.some(r=>r.id===managedResource.id),true,'a managed skill stays selectable regardless of other-target bindings')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Shared MCP first applications enable new connections and synchronization preserves target policy', {
  category:'unit',reason:'The four native dialects cover HTTP and stdio, new entries, explicit enable/disable and unset native defaults without changing approval or tool filters.',
},async()=>{
  const {stringify:stringifyToml}=await import('smol-toml')
  for(const tool of ['icode','codex','opencode-v1','opencode-v2'] as const)for(const transport of ['http','stdio'] as const)for(const state of ['new','enabled','disabled','native-default'] as const){
    const v1=tool==='opencode-v1',negative=tool==='opencode-v2',key=negative?'disabled':'enabled'
    const label=`${tool}/${transport}/${state}`
    const policy=tool==='icode'?{allowed_tools:[],tool_name_prefix:'keep_'}:tool==='codex'?{enabled_tools:[],disabled_tools:['delete']}:{timeout:1000}
    const existing=state==='new'?undefined:{...(tool==='icode'?{name:'github',transport:'stdio',command:'old'}:tool==='codex'?{command:'old'}:{type:'local',command:['old']}),...policy,...(state==='native-default'?{}:{[key]:negative?state==='disabled':state==='enabled'})}
    const keep=tool==='icode'?{name:'keep',transport:'stdio',command:'keep',enabled:false}:tool==='codex'?{command:'keep',enabled:false}:{type:'local',command:['keep'],[key]:negative}
    const data:Record<string,unknown>=tool==='icode'?{name:'Code',approval:{default:'require'},tools:{mcp:[keep,...(existing?[existing]:[])]}}:tool==='codex'?{model:'keep-model',approval_policy:'on-request',mcp_servers:{keep,...(existing?{github:existing}:{})}}:{model:'provider/keep',mcp:v1?{keep,...(existing?{github:existing}:{})}:{servers:{keep,...(existing?{github:existing}:{})}},...(v1?{permission:{'github_*':'ask'}}:{permissions:[{action:'github_*',resource:'*',effect:'ask'}]})}
    const format=tool==='codex'?'toml':'json'
    const content=tool==='codex'?'# retained comment\n'+stringifyToml(data):JSON.stringify(data)
    const target={entry:'/fixture/icode',target:'/fixture/icode',configRoot:'/fixture/chrys',version:'0.28.0'}
    const document={key:'mcp-file',path:'/fixture/config',format,content,revision:'native-cas',scope:'user',dialect:tool==='icode'?'icode':tool==='codex'?'codex':tool,resource:{kind:'agent',key:'Code',name:'Code'}}
    const request=async <T>(command:Record<string,unknown>):Promise<T>=>{
      if(command.action==='chrys.configuration.list')return {inventory:{target,resources:[{kind:'agent',key:'Code',name:'Code'}],readAt:'now'}} as T
      if(command.action==='configuration.list')return {configuration:{binding:'fixture-binding',version:'2.0.9',files:[{category:'mcp',key:'mcp-file',path:document.path}],resources:{mcp:[]}}} as T
      if(command.action==='chrys.configuration.read'||command.action==='config.native.read'||command.action==='configuration.read')return {document} as T
      throw new Error('Unexpected native command: '+command.action)
    }
    const port=tool==='icode'?chrysConfigurationPort(target,request):tool==='codex'?codexConfigurationPort('fixture',request):openCodeConfigurationPort(request)
    const definition={category:'mcp' as const,name:'github',toolType:null,payload:transport==='http'?{kind:'mcp' as const,transport,url:'https://new.test/mcp'}:{kind:'mcp' as const,transport,command:'new-server',args:['--fixture']}}
    const {document:draft}=await answerConfigurationApplication(port,{action:'configuration.application',operation:'draft',category:'mcp',resource:definition,...(tool==='icode'?{applicationTarget:'Code'}:{})}) as {document:ConfigurationDocument}
    await port.validate('mcp',draft,draft.content)
    const parsed=parseConfiguration(draft.content,format)
    const server=(tool==='icode'?(at(parsed,['tools','mcp']) as Array<Record<string,unknown>>).find(row=>row.name==='github'):at(parsed,tool==='codex'?['mcp_servers','github']:v1?['mcp','github']:['mcp','servers','github'])) as Record<string,unknown>
    assert.equal(server[key],state==='native-default'?undefined:negative?state==='disabled':state!=='disabled',label)
    if(state==='native-default')assert.equal(Object.hasOwn(server,key),false,label+' must retain an unset switch')
    for(const [name,value]of Object.entries(existing?policy:{}))assert.deepEqual(server[name],value,label+' retains '+name)
    const policyPath=tool==='icode'?['approval']:tool==='codex'?['approval_policy']:v1?['permission']:['permissions']
    assert.deepEqual(at(parsed,policyPath),at(data,policyPath),label+' retains approval')
    const kept=tool==='icode'?(at(parsed,['tools','mcp']) as Array<Record<string,unknown>>).find(row=>row.name==='keep'):at(parsed,tool==='codex'?['mcp_servers','keep']:v1?['mcp','keep']:['mcp','servers','keep'])
    const before=parseConfiguration(content,format),originalKeep=tool==='icode'?(at(before,['tools','mcp']) as Array<Record<string,unknown>>).find(row=>row.name==='keep'):at(before,tool==='codex'?['mcp_servers','keep']:v1?['mcp','keep']:['mcp','servers','keep'])
    assert.deepEqual(kept,originalKeep,label+' does not change another MCP')
    assert.equal(transport==='http'?server.url:tool.startsWith('opencode')?(server.command as string[])[0]:server.command,transport==='http'?'https://new.test/mcp':'new-server',label+' updates the connection')
    assert.equal(draft.resource.id,tool==='icode'?'Code/mcp/github':tool==='codex'?'mcp:github':'mcp-file/mcp/github',label+' keeps the target address')
  }
})

caseTest('iCode shared MCP applications keep role policies, stable identities and native-only connection extensions', {category:'unit',reason:'Role fixtures prevent native-index binding drift and verify that nonportable connection settings are not dropped'}, async()=>{
  const initial='name: Code\ntools:\n  mcp:\n    - name: github\n      transport: http\n      url: https://old.test/mcp\n      enabled: true\n      allowed_tools: []\n      tool_name_prefix: code_\n';const target={entry:'/test/icode',target:'/test/icode',configRoot:'/test/.chrys',version:'0.28.0'}
  const port=chrysConfigurationPort(target,async command=>command.action==='chrys.configuration.list'?{inventory:{target,resources:[{kind:'agent',key:'Code',name:'Code Agent'},{kind:'agent',key:'Explore',name:'Explore Agent'}],readAt:'now'}} as never:command.action==='chrys.configuration.mcp'?{agents:[{resource:{kind:'agent',key:'Code',name:'Code Agent'},format:'yaml',content:initial,revision:'native-revision'},{resource:{kind:'agent',key:'Explore',name:'Explore Agent'},format:'yaml',content:'name: Explore\ntools:\n  mcp: []\n',revision:'native-revision'}]} as never:{document:{resource:{kind:'agent',key:command.key,name:command.key},format:'yaml',content:command.key==='Code'?initial:'name: Explore\ntools:\n  mcp: []\n',revision:'native-revision'}} as never)
  const list=await port.list('mcp');assert.equal(list[0].id,'Code/mcp/github')
  const doc=await port.read('mcp',list[0]),definition=await port.definition!('mcp',doc,doc.content)
  const draft=await port.applyDefinition!('mcp',definition,doc,'Code'),server=at(parseConfiguration(draft.content,'yaml'),['tools','mcp',0]) as Record<string,unknown>
  assert.deepEqual(server.allowed_tools,[]);assert.equal(server.enabled,true);assert.equal(server.tool_name_prefix,'code_')
  const other=await port.applyDefinition!('mcp',definition,doc,'Explore');assert.equal(other.resource.id,'Explore/mcp/github');assert.equal(at(parseConfiguration(other.content,'yaml'),['tools','mcp',0,'enabled']),true)
  const extended=patchConfiguration(doc.content,'yaml',['tools','mcp',0,'verify_ssl'],false);assert.equal((await port.definition!('mcp',doc,extended)).toolType,'icode')
})

caseTest('iCode MCP ids keep URI encoding while read decodes names that require escaping', {category:'unit',reason:'list ids encode native server names; read must decode the id segment before matching, otherwise entries whose names contain escapable characters cannot be opened, edited or removed'}, async()=>{
  const initial='name: Code\ntools:\n  mcp:\n    - name: 高德地图\n      transport: http\n      url: https://amap.test/mcp\n      enabled: true\n'
  const target={entry:'/test/icode',target:'/test/icode',configRoot:'/test/.chrys',version:'0.28.0'}
  const port=chrysConfigurationPort(target,async command=>command.action==='chrys.configuration.list'?{inventory:{target,resources:[{kind:'agent',key:'Code',name:'Code'}],readAt:'now'}} as never:command.action==='chrys.configuration.mcp'?{agents:[{resource:{kind:'agent',key:'Code',name:'Code'},format:'yaml',content:initial,revision:'native-revision'}]} as never:{document:{resource:{kind:'agent',key:'Code',name:'Code'},format:'yaml',content:initial,revision:'native-revision'}} as never)
  const list=await port.list('mcp')
  assert.equal(list[0].name,'高德地图')
  assert.equal(list[0].id,'Code/mcp/'+encodeURIComponent('高德地图'),'list id encodes the native name')
  const doc=await port.read('mcp',list[0])
  assert.equal(doc.resource.name,'高德地图','read resolves the server by decoding the id segment')
})

caseTest('iCode Agent and Model drafts update same-identity targets in place and Agent exports project to safe fields', {category:'unit',reason:'Port fixtures verify that no-destination drafts reuse existing same-key roles and same-id models (preserving target policies and native identity) instead of failing on create, reject missing model identity explicitly, and that Agent exports become the shared safe projection accepted by the publication gate.'}, async()=>{
  const target={entry:'/test/icode',target:'/test/icode',configRoot:'/test/.chrys',version:'0.28.0'}
  const agentContent='name: Reviewer\ndisplay_name: 旧显示名\ndescription: 旧描述\ninstructions: 旧指令\nmodel:\n  profile_id: keep-model\napproval:\n  default: require\ntools:\n  mcp: []\n'
  const modelContent='id: team-review\nname: team-review\nprovider: openai\nmodel_id: fixture-model\n'
  const port=chrysConfigurationPort(target,async command=>{
    if(command.action==='chrys.configuration.list')return {inventory:{target,resources:[{kind:'agent',key:'Reviewer',name:'Reviewer'},{kind:'model',key:'team-review',name:'team-review'}],readAt:'now'}} as never
    if(command.action==='chrys.configuration.read')return {document:{resource:{kind:command.kind,key:command.key,name:command.key},content:command.kind==='agent'?agentContent:modelContent,format:'yaml',revision:'native-revision'}} as never
    throw new Error('unexpected command '+String(command.action))
  })
  const fullRole='name: Reviewer\ndisplay_name: 审阅\ndescription: 审阅角色\ninstructions: 审阅指令\nsub_agent_only: true\nmodel:\n  profile_id: x\ntools:\n  builtins: []\nskills:\n  paths: []\n'
  const [agentResource]=await port.list('agent'),agentDocument=await port.read('agent',agentResource)
  const exported=await port.definition!('agent',agentDocument,fullRole)
  assert.equal(exported.toolType,'icode');assert.equal(exported.name,'Reviewer')
  if(exported.payload.kind!=='native')throw new Error('Expected native agent projection')
  const projected=parseConfiguration(exported.payload.content,'yaml') as Record<string,unknown>
  assert.deepEqual(Object.keys(projected).sort(),['description','display_name','instructions','name','sub_agent_only'])
  assert.equal((nativeTemplate(exported,'verify')).payload.kind,'native','projected export passes the publication gate')
  const agentDraft=await port.applyDefinition!('agent',{category:'agent',name:'Reviewer',toolType:'icode',payload:{kind:'native',format:'yaml',content:'name: Reviewer\ndisplay_name: 新显示名\ndescription: 新描述\ninstructions: 新指令\n'}},undefined)
  assert.equal(agentDraft.revision,'native-revision','same-key role is updated in place, not recreated')
  assert.equal(agentDraft.originalContent,agentContent)
  const updated=parseConfiguration(agentDraft.content,'yaml')
  assert.equal(at(updated,['display_name']),'新显示名');assert.equal(at(updated,['approval','default']),'require');assert.equal(at(updated,['model','profile_id']),'keep-model')
  await assert.rejects(port.applyDefinition!('agent',{category:'agent',name:'Reviewer',toolType:'icode',payload:{kind:'native',format:'yaml',content:fullRole}},undefined),/安全投影/)
  const [modelResource]=await port.list('model'),modelDocument=await port.read('model',modelResource)
  const modelDraft=await port.applyDefinition!('model',{category:'model',name:'team-review',toolType:'icode',payload:{kind:'native',format:'yaml',content:modelDocument.content}},undefined)
  assert.equal(modelDraft.revision,'native-revision','same-id model is updated in place, not recreated')
  assert.equal(modelDraft.content,modelDocument.content);assert.equal(modelDraft.resource.id,'team-review')
  await assert.rejects(port.applyDefinition!('model',{category:'model',name:'broken',toolType:'icode',payload:{kind:'native',format:'yaml',content:'name: broken\nprovider: openai\nmodel_id: fixture\n'}},undefined),/模型资源缺少有效的原生标识/)
})

caseTest('Shared Skill definitions stay read-only in adapter ports and reject per-agent native config injection', {category:'unit',reason:'iCode and Codex adapter fixtures verify read-only shared Skill definition export, project Skill exclusion, and explicit rejection of retired per-adapter Skill injection without mutating native config files'},async()=>{
  const target={entry:'/test/icode',target:'/test/icode',configRoot:'/test/.chrys',version:'0.28.0'},markdown='---\nname: shared-skill\ndescription: fixture\n---\nBody\n',role='name: Code\nskills:\n  paths: []\n  auto_load_user_agents_skills: false\nother: keep\n'
  const writes:Record<string,unknown>[]=[]
  const skill={resource:{kind:'skill',key:'shared_shared-skill',name:'shared-skill',scope:'shared'},content:markdown,path:'/test/home/.agents/skills/shared-skill/SKILL.md',format:'markdown',revision:'skill-revision',readOnly:true,skill:{installationPath:'/test/home/.agents/skills/shared-skill',scope:'shared',roles:[],attachments:[{path:'helper.py',size:5}],inventorySource:'/test/home/.agents/skills'}}
  const port=chrysConfigurationPort(target,async command=>{
    if(command.action==='chrys.configuration.list')return {inventory:{target,resources:[{kind:'agent',key:'Code',name:'Code'},skill.resource],readAt:'now'}} as never
    if(command.action==='chrys.configuration.save'){writes.push(command);return {document:{resource:{kind:'agent',key:'Code',name:'Code'},content:command.content,format:'yaml',revision:'saved-revision'},saved:true} as never}
    return {document:command.kind==='skill'?skill:{resource:{kind:'agent',key:'Code',name:'Code'},content:role,format:'yaml',revision:'role-revision'}} as never
  })
  const [resource]=await port.list('skill','/test/project'),document=await port.read('skill',resource),definition=await port.definition!('skill',document,document.content)
  assert.equal(definition.toolType,null);assert.equal(definition.payload.kind,'skill')
  await assert.rejects(()=>port.applyDefinition!('skill',definition,document,'Code'),/统一应用至/)
  assert.equal(writes.length,0)
  assert.throws(()=>port.definition!('skill',{...document,native:{...(document.native as object),document:{...skill,resource:{...skill.resource,scope:'project'}}}},markdown),/项目 Skill/)
  const codex=codexConfigurationPort('fixture',async command=>command.action==='config.native.read'?{document:{key:'user_config',path:'/home/.codex/config.toml',format:'toml',content:'',revision:'fixture'}} as never:{configuration:{skills:[]}} as never)
  await assert.rejects(()=>codex.applyDefinition!('skill',definition),/统一应用至/)
})

caseTest('Shared MCP transport changes and cancellation remove obsolete TOML connection tables without touching other servers', {category:'unit',reason:'Native TOML projection must preserve comments and per-target policy while removing obsolete maps rather than leaving conflicting stdio and HTTP fields'},async()=>{
  const initial='# keep\n[mcp_servers.github]\ncommand="old"\nargs=["stdio"]\nenabled_tools=[]\n[mcp_servers.github.env]\nTOKEN="old"\n[mcp_servers.other]\ncommand="keep"\n'
  const port=codexConfigurationPort('fixture',async()=>({document:{key:'user_config',path:'/home/.codex/config.toml',format:'toml',content:initial,revision:'original'}} as never))
  const draft=await port.applyDefinition!('mcp',{category:'mcp',name:'github',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://fixture.test/mcp',headers:{Authorization:'Bearer fixture'}}})
  const data=parseConfiguration(draft.content,'toml');assert.equal(at(data,['mcp_servers','github','command']),undefined);assert.equal(at(data,['mcp_servers','github','env']),undefined);assert.deepEqual(at(data,['mcp_servers','github','enabled_tools']),[]);assert.equal(at(data,['mcp_servers','other','command']),'keep');assert.equal(draft.content.startsWith('# keep'),true)
  const removed=patchConfiguration(draft.content,'toml',['mcp_servers','github'],undefined);assert.equal(at(parseConfiguration(removed,'toml'),['mcp_servers','github']),undefined);assert.equal(at(parseConfiguration(removed,'toml'),['mcp_servers','other','command']),'keep')
})

caseTest('Tool-bound model templates never export or overwrite MCP and Skill settings from the same native file', {category:'unit',reason:'Model resource projections isolate shared definitions from unrelated target configuration even when Codex uses one TOML file'},async()=>{
  const initial='model="old"\n[mcp_servers.keep]\ncommand="keep"\n[skills]\nexample="keep"\n[model_providers.custom]\nbase_url="https://fixture.test"\n'
  const port=codexConfigurationPort('fixture',async()=>({document:{key:'user_config',path:'/home/.codex/config.toml',format:'toml',content:initial,revision:'original'}} as never))
  const [resource]=await port.list('model'),document=await port.read('model',resource),definition=await port.definition!('model',document,document.content)
  assert.equal(definition.payload.kind,'native');if(definition.payload.kind!=='native')throw new Error('Expected native model projection')
  const exported=parseConfiguration(definition.payload.content,'toml');assert.equal(exported.mcp_servers,undefined);assert.equal(exported.skills,undefined)
  const draft=await port.applyDefinition!('model',{...definition,payload:{...definition.payload,content:patchConfiguration(definition.payload.content,'toml',['model'],'new')}},document)
  const data=parseConfiguration(draft.content,'toml');assert.equal(data.model,'new');assert.equal(at(data,['mcp_servers','keep','command']),'keep');assert.equal(at(data,['skills','example']),'keep')
})

caseTest('Configuration collection stays visible above the editor while read-only text remains selectable', {category:'unit',reason:'A real browser exercises the common editor sidebar, catalog collection and application entry, including an empty catalog and a read-only target without native writes.',timeout:30000},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const readOnly=location.search.includes('readonly'),empty=location.search.includes('empty'),pending=location.search.includes('pending'),requests=[];window.requests=requests;
    const resource={id:'model',name:'Fixture model',scope:'用户'},document={resource,content:'{"model":"fixture"}',revision:'native',format:'json',path:'/fixture/config.json',native:{},readOnly,readOnlyReason:readOnly?'版本未验证':undefined};
    let state={revision:'catalog',resources:[{id:'shared',category:'model',name:'Shared model',toolType:'fixture',revision:'one',payload:{kind:'native',format:'json',content:'{}'}}],applications:pending?[{resourceId:'shared',target:'fixture',category:'model',nativeId:resource.id,appliedRevision:'old'}]:[]};
    const client={read:async()=>structuredClone(state),collectPlan:async()=>({resource:state.resources.find(entry=>entry.id==='collected'),catalogRevision:state.revision,requiresOverwrite:false}),collect:async({definition})=>{requests.push('collect');const resource={...definition,id:'collected',revision:'two',provenance:{target:'fixture',nativeId:'model'}};state={...state,resources:state.resources.filter(entry=>entry.id!=='collected').concat(resource)};return {resource,catalog:structuredClone(state)}}};
    const port={target:'/fixture/config.json',toolType:'fixture',categories:['model'],list:async()=>empty?[]:[resource],read:async()=>document,validate(){},groups:(c,d)=>[{title:'模型',fields:[{id:'model',label:'模型名称',value:JSON.parse(d.content).model}]}],patch(){throw Error('No edits expected')},save(){requests.push('native-write');throw Error('No writes expected')},applyDefinition:async(category,definition)=>{requests.push('apply');return {...document,resource:{...resource,id:'model:shared',name:definition.name},content:'{"model":"shared"}',originalContent:document.content}}};
    mountConfigurationEditor(window.document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>({activate(){},selectCategory(){},isBusy(){return false},hasDrafts(){return false},dispose(){}}),{client,target:'fixture',status:async()=>({guard:'resource-library-status-v1',state:'ready'})}).selectCategory('model');
  `},bundle:true,write:false,format:'esm',platform:'browser'})
  const {uiCss}=await import('../../../../framework/client/gateway/src/server.js')
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');response.end(request.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}body{font-family:var(--ui-font-family);background:var(--ui-color-bg);color:var(--ui-color-text)}main{height:850px}</style><main></main><script type="module" src="/app.js"></script>`)})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000);const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`
    for(const mode of ['','?readonly']){
      await page.goto(url+mode);await page.getByRole('heading',{name:'Fixture model',exact:true}).waitFor()
      const choose=page.locator('aside [data-library]'),field=page.getByLabel('模型名称',{exact:true})
      await page.getByRole('button',{name:'添加到我的资源',exact:true}).waitFor();assert.equal(await page.locator('[data-editor-heading] [data-collect]').isVisible(),true)
      assert.equal(await choose.isVisible(),true)
      assert.equal(await field.evaluate(node=>(node as HTMLInputElement).readOnly),mode==='?readonly')
      assert.equal(await field.isDisabled(),false)
      assert.equal(await choose.isDisabled(),mode==='?readonly')
      await page.getByRole('button',{name:'添加到我的资源',exact:true}).click()
      await page.getByText('「Fixture model」已保存到我的资源',{exact:true}).waitFor()
      assert.equal(await page.locator('[data-editor-heading] [data-collect]').isVisible(),true)
      assert.deepEqual(await page.evaluate(()=>(window as unknown as {requests:string[]}).requests),['collect'])
      await page.getByRole('button',{name:'更新到我的资源',exact:true}).waitFor()
      if(!mode){
        await choose.click();await page.locator('[data-library-picker]').waitFor()
        await page.getByRole('button',{name:'Shared model · fixture',exact:true}).click()
        await page.getByRole('heading',{name:'Shared model',exact:true}).waitFor()
        assert.equal(await page.locator('[data-library-picker]').isVisible(),false)
        assert.equal(await page.locator('[data-list] [data-resource-id]').count(),2)
        assert.equal(await page.locator('[data-editor-draft]').isVisible(),true)
        await choose.click();await page.getByText('操作未完成：请先保存或放弃修改',{exact:false}).waitFor()
        assert.equal(await page.locator('[data-library-picker]').isVisible(),false)
        assert.ok(await page.locator('[data-editor-heading] [data-collect]').isDisabled())
        assert.deepEqual(await page.evaluate(()=>(window as unknown as {requests:string[]}).requests),['collect','apply'])
        await page.locator('[data-resource-id="model"]').click();assert.equal(await field.inputValue(),'fixture')
      }
      else {await page.setViewportSize({width:320,height:900});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.screenshot({path:'coverage/agent-ui-readonly-sidebar-320.png'})}
    }
    await page.goto(url+'?empty');await page.getByRole('button',{name:'＋ 选择已有资源',exact:true}).click();await page.locator('[data-library-picker]').waitFor()
    await page.locator('[data-library-cancel]').click();assert.equal(await page.locator('[data-library-picker]').isVisible(),false)
    await page.goto(url+'?pending');await page.getByRole('button',{name:'从我的资源载入',exact:true}).click()
    await page.getByRole('heading',{name:'Shared model',exact:true}).waitFor()
    assert.deepEqual(await page.evaluate('window.requests'),['apply'])
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('Configuration sharing actions expose category additions and selected-resource collection while retaining guards', {category:'unit',reason:'MCP collection stays available while application and pending sync require confirmation in My Resources, including empty and read-only targets.',timeout:30000},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const readOnly=location.search.includes('readonly'),empty=location.search.includes('empty'),pending=location.search.includes('pending'),requests=[];window.requests=requests;
    const resource={id:'mcp:fixture',name:'Fixture MCP',scope:'用户'},document={resource,content:'{"command":"fixture"}',revision:'native',format:'json',path:'/fixture/config.json',native:{},readOnly,readOnlyReason:readOnly?'版本未验证':undefined};
    let state={revision:'catalog',resources:[{id:'shared',category:'mcp',name:'Shared MCP',toolType:null,revision:'one',payload:{kind:'mcp',transport:'stdio',command:'shared'}}],applications:pending?[{resourceId:'shared',target:'fixture',category:'mcp',nativeId:resource.id,appliedRevision:'old'}]:[]};
    const client={read:async()=>structuredClone(state),collectPlan:async()=>({resource:state.resources.find(entry=>entry.id==='collected'&&entry.provenance.nativeId===resource.id),catalogRevision:state.revision,requiresOverwrite:false}),collect:async({definition})=>{requests.push('collect');const resource={...definition,id:'collected',revision:'two',provenance:{target:'fixture',nativeId:'mcp:fixture'}};state={...state,resources:state.resources.filter(entry=>entry.id!=='collected').concat(resource)};return {resource,catalog:structuredClone(state)}}};
    const port={target:'/fixture/config.json',toolType:'fixture',categories:['mcp'],list:async()=>empty?[]:[resource],read:async()=>document,validate(){},groups:(c,d)=>[{title:'连接',fields:[{id:'command',label:'命令',value:JSON.parse(d.content).command}]}],patch(){throw Error('No edits expected')},save(){requests.push('native-write');throw Error('No writes expected')},creation:()=>({title:'新建 MCP',nameLabel:'名称',fields:[]}),canCreate:()=>!readOnly,create(){requests.push('create');throw Error('No creation expected')},applyDefinition:async(category,definition)=>{requests.push('apply');return {...document,resource:{...resource,id:'mcp:shared',name:definition.name},content:'{"command":"shared"}',originalContent:document.content}}};
    mountConfigurationEditor(window.document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>({activate(){},selectCategory(){},isBusy(){return false},hasDrafts(){return false},dispose(){}}),{client,target:'fixture',status:async()=>({guard:'resource-library-status-v1',state:'ready'})}).selectCategory('mcp');
  `},bundle:true,write:false,format:'esm',platform:'browser'})
  const {uiCss}=await import('../../../../framework/client/gateway/src/server.js')
  const server=createServer((request,response)=>{response.setHeader('content-type',request.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');response.end(request.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}body{font-family:var(--ui-font-family);background:var(--ui-color-bg);color:var(--ui-color-text)}main{height:850px}</style><main></main><script type="module" src="/app.js"></script>`)})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();page.setDefaultTimeout(5000);const url=`http://127.0.0.1:${(server.address() as {port:number}).port}`
    for(const mode of ['','?readonly']){
      await page.goto(url+mode);await page.getByRole('heading',{name:'Fixture MCP',exact:true}).waitFor()
      const actions=page.locator('[data-editor-heading] [data-collection-control]'),choose=page.locator('aside [data-library]'),field=page.getByLabel('命令',{exact:true})
      await actions.getByRole('button',{name:'添加到我的资源',exact:true}).waitFor()
      assert.equal(await choose.isVisible(),true)
      assert.equal(await choose.isDisabled(),mode==='?readonly')
      assert.equal(await field.evaluate(node=>(node as HTMLInputElement).readOnly),mode==='?readonly')
      assert.equal(await field.isDisabled(),false)
      if(!mode){
        const pickerBox=await choose.boundingBox(),addBox=await page.locator('[data-add]').boundingBox()
        assert.ok(pickerBox&&addBox&&pickerBox.y+pickerBox.height<=addBox.y)
        await page.screenshot({path:'coverage/agent-ui-resource-actions.png'})
      }
      await actions.getByRole('button',{name:'添加到我的资源',exact:true}).click()
      await page.getByText('「Fixture MCP」已保存到我的资源',{exact:true}).waitFor()
      assert.deepEqual(await page.evaluate(()=>(window as unknown as {requests:string[]}).requests),['collect'])
      await actions.getByRole('button',{name:'更新到我的资源',exact:true}).waitFor()
      if(!mode){
        await choose.click()
        await page.locator('[data-status-message]').filter({hasText:'请从“我的资源”中选择 MCP'}).waitFor()
        assert.equal(await page.locator('[data-library-picker]').isVisible(),false)
        assert.equal(await page.locator('[data-editor-draft]').isVisible(),false)
        assert.equal(await page.locator('[data-list] [data-resource-id]').count(),1)
        assert.equal(await field.inputValue(),'fixture')
        assert.deepEqual(await page.evaluate('window.requests'),['collect'])
      }else{
        await page.setViewportSize({width:320,height:900});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
        assert.equal(await actions.getByRole('button',{name:'更新到我的资源',exact:true}).isVisible(),true)
        await page.screenshot({path:'coverage/agent-ui-readonly-actions-320.png'})
      }
    }
    await page.goto(url+'?empty');await page.locator('[data-library]').click()
    await page.locator('[data-status-message]').filter({hasText:'请从“我的资源”中选择 MCP'}).waitFor()
    assert.equal(await page.locator('[data-library-picker]').isVisible(),false)
    assert.equal(await page.locator('[data-collection-control]').isVisible(),false)
    await page.locator('[data-add]').click();await page.getByLabel('名称',{exact:true}).waitFor()
    await page.goto(url+'?pending');await page.getByRole('button',{name:'从我的资源载入',exact:true}).click()
    await page.locator('[data-status-message]').filter({hasText:'请从“我的资源”中选择此 MCP'}).waitFor()
    assert.equal(await page.locator('[data-editor-draft]').isVisible(),false)
    assert.deepEqual(await page.evaluate('window.requests'),[])
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('Late resource library reads survive creation and discard but cannot replace a newer configuration target', {
  category:'unit',reason:'A real editor receives separately controlled status and catalog results while local drafts and targets change.',timeout:30_000,
},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts'
    const resource={id:'Code',name:'Code',scope:'user'}
    const documentFor=(resource,content,revision)=>({resource,path:'/config/'+resource.id,content,revision,format:'json',native:{}})
    const port={
      target:'fixture',categories:['agent','model'],async list(){return [resource]},
      async read(){return documentFor(resource,'{}','original')},groups(){return []},validate(){},
      creation(){return {title:'新建 Agent',nameLabel:'名称',fields:[]}},
      async create(category,name){return documentFor({...resource,id:name,name},'{"draft":true}',null)},
      async save(category,doc,content){window.saved=content;return {...doc,content,revision:'saved'}},
      applyDefinition(){},remove(){throw Error('unexpected removal')}
    }
    const ready={guard:'resource-library-status-v1',state:'ready'}
    const legacy={...ready,state:'legacy',paths:['/config/old.json']}
    const empty={resources:[],applications:[],revision:null}
    window.pending=[]
    const delay=()=>new Promise(resolve=>window.pending.push(resolve))
    const slowStatus=location.search==='?legacy'
    const catalog={target:'fixture',status:async()=>slowStatus?delay():ready,client:{read:delay}}
    window.release=(index,kind)=>window.pending[index](kind==='legacy'?legacy:kind==='failure'?Promise.reject(Error('过期目录')):empty)
    window.controller=mountConfigurationEditor(document.querySelector('main'),{
      signal:new AbortController().signal,setDirty(){},reportError(error){throw error}
    },port,()=>{throw Error('unexpected native editor')},catalog)
    window.changeTarget=kind=>{
      if(kind==='directory')window.controller.setWorkingDirectory('/next')
      if(kind==='instance')window.controller.rebindConfiguration({...port,target:'next'},()=>{})
      if(kind==='category')window.controller.selectCategory('model')
      if(kind==='reload')document.querySelector('[data-reload]').click()
    }
    window.controller.selectCategory('agent')
  `},bundle:true,write:false,platform:'browser',format:'iife'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.route('http://127.0.0.1/**',route=>route.fulfill({contentType:'text/html',body:'<main style="height:700px"></main>'}))
    const start=async(query='')=>{
      await page.goto('http://127.0.0.1/'+query)
      await page.addScriptTag({content:compiled.outputFiles[0].text})
      await page.locator('[data-editor]').waitFor()
      await page.locator('[data-add]:enabled').waitFor()
      assert.ok(await page.locator('[data-save]').isDisabled())
    }
    const restored=async()=>{
      await page.locator('[data-save]:enabled').waitFor()
      await page.locator('[data-remove]:enabled').waitFor()
      await page.locator('[data-library]').waitFor()
      await page.locator('[data-collect]').waitFor()
    }
    await start()
    await page.locator('[data-add]').click()
    await page.locator('[data-create-cancel]').click()
    await page.evaluate('window.release(0)')
    await restored()

    await start()
    await page.locator('[data-raw] summary').click()
    await page.locator('[data-content]').fill('{"edited":true}')
    await page.locator('[data-discard]').click()
    await page.locator('[data-status]').filter({hasText:'已放弃当前修改'}).waitFor()
    await page.evaluate('window.release(0)')
    await restored()
    assert.equal(await page.locator('[data-content]').inputValue(),'{}')

    for(const query of ['', '?legacy']){
      await start(query)
      await page.locator('[data-add]').click()
      await page.locator('[data-key]').fill('Architect')
      await page.locator('[data-create-submit]').click()
      await page.locator('[data-title]').filter({hasText:'Architect'}).waitFor()
      await page.evaluate(query?"window.release(0,'legacy')":"window.release(0)")
      await page.locator('[data-save]:enabled').waitFor()
      assert.equal(await page.locator('[data-library-status]').isVisible(),!!query)
      assert.equal(await page.locator('[data-library]').isVisible(),!query)
      assert.equal(await page.evaluate('window.controller.hasDrafts()'),true)
      assert.equal(await page.locator('[data-content]').inputValue(),'{"draft":true}')
      await page.locator('[data-save]').click()
      await page.waitForFunction('window.pending.length===2')
      assert.equal(await page.evaluate('window.saved'),undefined)
      await page.evaluate(query?"window.release(1,'legacy')":"window.release(1)")
      await page.waitForFunction('window.saved!==undefined')
      assert.equal(await page.evaluate('window.saved'),'{"draft":true}')
    }

    for(const kind of ['directory','instance','category','reload']){
      await start()
      await page.evaluate(value=>(window as any).changeTarget(value),kind)
      await page.waitForFunction('window.pending.length===2')
      await page.evaluate('window.release(1)')
      await restored()
      await page.evaluate("window.release(0,'failure')")
      assert.equal(await page.locator('[data-source-issues]').isVisible(),false)
      assert.ok(await page.locator('[data-save]').isEnabled())
      assert.ok(await page.locator('[data-library]').isVisible())
    }
  }finally{await browser.close()}
})

caseTest('Configuration removal confirms the selected target above its parent dialog without name input or duplicate writes', {
  category:'unit',reason:'A real browser drives cancellation, a delayed destructive action, error retention, stale targets and post-commit failures through the common editor and its library integration.',timeout:60_000,
},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    const owner=new URLSearchParams(location.search).get('category')||'model';
    let rows=[{id:'selected',name:'待移除配置',scope:'当前用户'},{id:'keep',name:'保留配置',scope:'当前用户'}];
    window.removed=[];window.mode='success';window.failList=false;window.failUnbind=false;
    let catalog={revision:'one',resources:[{id:'public',category:owner,name:'公共定义',toolType:'codex',revision:'r1',payload:{kind:'native',format:'json',content:'{}'}}],applications:[{target:'fixture',category:owner,nativeId:'selected',resourceId:'public',appliedRevision:'r1'}]};
    const port={toolType:'codex',target:'fixture',categories:['model','mcp','skill'],async list(){if(window.failList)throw Error('无法刷新配置列表');return rows},async read(category,resource){return {resource,content:'{}',revision:'native',format:'json',path:'/fixture/'+resource.id,native:{}}},groups(){return []},patch(c,d,s,k,v){return v},validate(){},async save(c,d,content){return {...d,content}},canRemove(){return true},async remove(category,document){window.removed.push({category,id:document.resource.id});if(window.mode==='fail')throw Error('没有权限修改配置文件');if(window.mode==='delay')await new Promise(resolve=>window.finishRemove=resolve);rows=rows.filter(r=>r.id!==document.resource.id);if(window.mode==='refresh-fail')window.failList=true}};
    const native=()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}});
    const client={async read(){return structuredClone(catalog)},async unbind(){if(window.failUnbind)throw Error('公共资源关联服务不可用');catalog={...catalog,applications:[]};return structuredClone(catalog)}};
    document.querySelector('#outer').showModal();window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){},reportError(error){throw error}},port,native,{target:'fixture',client,status:async()=>({guard:'resource-library-status-v1',state:'ready'})});window.controller.selectCategory(owner);
  `},bundle:true,write:false,format:'esm',platform:'browser'})
  const {uiCss}=await import('../../../../framework/client/gateway/src/server.js')
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html; charset=utf-8');res.end(req.url==='/app.js'?compiled.outputFiles[0].text:`<style>${uiCss}#outer{width:min(900px,95vw);height:90vh;padding:16px;border:0;background:var(--ui-color-surface);color:var(--ui-color-text)}main{height:900px}</style><dialog id="outer"><main></main></dialog><script type="module" src="/app.js"></script>`)})
  server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage({viewport:{width:1100,height:800}});page.setDefaultTimeout(5000)
    const url='http://127.0.0.1:'+(server.address() as {port:number}).port,modal=page.getByRole('alertdialog')
    const open=async(category='model')=>{await page.goto(url+'?category='+category);await page.locator('[data-remove]').click();await modal.waitFor()}
    await open()
    await assertLocatorInnerText(modal.getByRole('heading'), '移除配置「待移除配置」？')
    assert.equal(await modal.locator('input').count(),0)
    assert.equal(await modal.getByRole('button',{name:'取消',exact:true}).evaluate(node=>node===document.activeElement),true)
    assert.equal(await page.locator('dialog[open]').count(),2)
    assert.equal(await modal.getByRole('button',{name:'确认移除',exact:true}).evaluate(node=>{const rect=node.getBoundingClientRect();return document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)===node}),true)
    const box=await modal.locator('.ui-dialog-card').boundingBox();assert.ok(box&&Math.abs(box.y+box.height/2-400)<2)
    await page.screenshot({path:'coverage/agent-configuration-remove-dialog.png'})
    await modal.getByRole('button',{name:'取消',exact:true}).click();await modal.waitFor({state:'detached'})
    await page.waitForFunction('document.activeElement===document.querySelector("[data-remove]")')
    assert.deepEqual(await page.evaluate('window.removed'),[])
    await page.locator('[data-remove]').click();await page.keyboard.press('Escape');await modal.waitFor({state:'detached'})
    assert.equal(await page.locator('#outer').evaluate(node=>(node as HTMLDialogElement).open),true)
    await page.locator('[data-resource-id=keep]').click();await page.locator('[data-remove]').click()
    await assertLocatorInnerText(modal.getByRole('heading'), '移除配置「保留配置」？')
    await modal.getByRole('button',{name:'关闭确认弹窗',exact:true}).click()
    await page.locator('[data-resource-id=selected]').click();await page.evaluate('window.mode="delay"');await page.locator('[data-remove]').click()
    await modal.getByRole('button',{name:'确认移除',exact:true}).click()
    await page.waitForFunction('typeof window.finishRemove==="function"')
    assert.equal(await modal.getByRole('button',{name:'正在移除…',exact:true}).isDisabled(),true)
    assert.equal(await modal.getByRole('button',{name:'取消',exact:true}).isDisabled(),true)
    await page.keyboard.press('Escape');assert.equal(await modal.isVisible(),true)
    await modal.getByRole('button',{name:'正在移除…',exact:true}).evaluate(node=>(node as HTMLButtonElement).click())
    assert.deepEqual(await page.evaluate('window.removed'),[{category:'model',id:'selected'}])
    await page.evaluate('window.finishRemove()');await modal.waitFor({state:'detached'})
    assert.equal(await page.locator('[data-resource-id=selected]').count(),0)
    await assertLocatorText(page.locator('[data-title]'), '保留配置')
    await page.waitForFunction('document.activeElement===document.querySelector("[data-resource-id=keep]")')
    await page.locator('[data-status]').filter({hasText:'已移除「待移除配置」'}).waitFor()
    for(const mode of ['fail','unlink-fail']){
      await open();await page.evaluate(mode=>{(window as any).mode=mode==='fail'?'fail':'success';(window as any).failUnbind=mode==='unlink-fail'},mode)
      await modal.getByRole('button',{name:'确认移除',exact:true}).click()
      await modal.getByRole('alert').filter({hasText:mode==='fail'?'没有权限修改配置文件':'原生操作已完成，但应用关系未解绑'}).waitFor()
      assert.equal(await modal.getByRole('button',{name:'确认移除',exact:true}).isDisabled(),true)
      assert.equal(await page.locator('[data-resource-id=selected]').count(),1)
      await modal.getByRole('button',{name:'关闭',exact:true}).click();assert.equal(await page.evaluate('window.removed.length'),1)
    }
    await open();await page.evaluate('window.mode="refresh-fail"');await modal.getByRole('button',{name:'确认移除',exact:true}).click();await modal.waitFor({state:'detached'})
    await page.locator('[data-status]').filter({hasText:'已移除「待移除配置」，但列表刷新失败'}).waitFor();assert.equal(await page.evaluate('window.removed.length'),1)
    await open();await page.evaluate('window.controller.setWorkingDirectory("/new-workspace")');await modal.waitFor({state:'detached'})
    assert.deepEqual(await page.evaluate('window.removed'),[])
    await page.locator('[data-remove]').click();await modal.waitFor();await page.evaluate('window.controller.dispose()');await modal.waitFor({state:'detached'})
    assert.deepEqual(await page.evaluate('window.removed'),[])
    for(const category of ['mcp','skill']){
      await open(category)
      await assertLocatorInnerText(modal.getByRole('heading'), '取消应用「待移除配置」？')
      if(category==='skill')await modal.getByText('将停用此 Skill，保留本机安装文件。',{exact:false}).waitFor()
      await modal.getByRole('button',{name:'确认取消应用',exact:true}).click();await modal.waitFor({state:'detached'})
      assert.deepEqual(await page.evaluate('window.removed'),[{category,id:'selected'}])
    }
    await open();await page.evaluate('document.documentElement.dataset.theme="dark"');await page.screenshot({path:'coverage/agent-configuration-remove-dialog-dark.png'})
    await page.setViewportSize({width:320,height:800});assert.equal(await modal.evaluate(node=>node.scrollWidth<=innerWidth),true)
    const narrow=await modal.locator('.ui-dialog-card').boundingBox();assert.ok(narrow&&narrow.x>=0&&narrow.x+narrow.width<=320)
    await page.screenshot({path:'coverage/agent-configuration-remove-dialog-320.png'})
    await page.route('http://lan-share.invalid/**',async route=>{
      const path=new URL(route.request().url()).pathname
      const response=await route.fetch({url:url+path})
      await route.fulfill({response})
    })
    await page.goto('http://lan-share.invalid/')
    assert.equal(await page.evaluate(()=>window.isSecureContext),false)
    await page.locator('[data-remove]').click()
    await page.getByRole('alertdialog',{name:'移除配置「待移除配置」？'}).waitFor()
    await modal.getByRole('button',{name:'确认移除',exact:true}).click()
    await modal.waitFor({state:'detached'})
    assert.deepEqual(await page.evaluate('window.removed'),[{category:'model',id:'selected'}])
  }finally{await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()))}
})

caseTest('Shared editor carries refresh across activation and category selection while retaining drafts and rejecting late inventories', {
  category:'unit',reason:'The common controller used by iCode, Codex, OpenCode and Pi is driven through modal activation, category switches and an invalidated delayed response; assertions distinguish file refresh from retained unsaved content.',timeout:30000,
},async()=>{
  const compiled=await build({stdin:{resolveDir:process.cwd(),contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.calls=[];window.version=1;window.delay=false;window.readFailure=false;
    const row=()=>({id:'review',name:'Review '+window.version,scope:'user',skill:{key:'review',sourceId:'/skills/review/SKILL.md'}});
    const port={toolType:'icode',target:'fixture',categories:['skill','model'],async list(category,cwd,fresh){window.calls.push({category,fresh});const resources=[row()];if(window.delay){window.delay=false;return await new Promise(resolve=>{window.releaseOld=()=>resolve(resources)})}return resources},async read(category,resource){if(window.readFailure)throw Error('disk permission denied');return {resource,content:'Saved '+window.version,revision:'r'+window.version,format:'text'}},groups(category,document,content){return [{title:'Content',fields:[{id:'text',label:'Content',value:content}]}]},patch(category,document,content,key,value){return value},validate(){},async save(category,document,content){return {...document,content,revision:'saved'}}};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>{throw Error('unexpected native')});window.controller.selectCategory('skill');
  `},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try{
    const page=await browser.newPage();await page.setContent('<main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    await page.getByLabel('Content',{exact:true}).waitFor()
    await page.getByLabel('Content',{exact:true}).fill('Unsaved draft')
    await page.evaluate('window.version=2;window.controller.invalidate();window.controller.activate(true);window.controller.selectCategory("skill")')
    await page.waitForFunction('window.calls.length>=2')
    assert.equal(await page.getByLabel('Content',{exact:true}).inputValue(),'Unsaved draft')
    assert.equal(await page.evaluate('window.calls.at(-1).fresh'),true)
    await page.evaluate('window.readFailure=true')
    await page.getByRole('button',{name:'放弃修改',exact:true}).click()
    await page.getByText('disk permission denied',{exact:false}).waitFor()
    assert.equal(await page.getByLabel('Content',{exact:true}).inputValue(),'Unsaved draft')
    assert.equal(await page.evaluate('window.controller.hasDrafts()'),true)
    assert.equal(await page.getByText('已放弃当前修改。',{exact:true}).count(),0)
    await page.evaluate('window.readFailure=false')
    await page.getByRole('button',{name:'放弃修改',exact:true}).click()
    await page.waitForFunction('document.querySelector("[data-title]").textContent==="Review 2"')
    assert.equal(await page.evaluate('window.controller.hasDrafts()'),false)
    assert.equal(await page.getByLabel('Content',{exact:true}).inputValue(),'Saved 2')
    await page.evaluate('window.version=3;window.delay=true;window.controller.activate(true);window.controller.selectCategory("skill")')
    await page.waitForFunction('typeof window.releaseOld === "function"')
    await page.evaluate('window.version=4;window.controller.invalidate();window.controller.activate(true);window.controller.selectCategory("skill")')
    await page.waitForFunction('document.querySelector("[data-title]").textContent==="Review 4"')
    await page.evaluate('window.releaseOld()')
    await assertLocatorInnerText(page.locator('[data-title]'), 'Review 4')
    assert.equal(await page.getByLabel('Content',{exact:true}).inputValue(),'Saved 4')
  }finally{await browser.close()}
})

caseTest('iCode detail port keeps the refreshed directory inventory when an older list completes late', {
  category:'unit',reason:'Deferred transport responses verify the real iCode port does not replace adapter-owned issues or metadata after the common editor has moved to another query context.',
},async()=>{
  const target={entry:'/icode',target:'/icode',version:'0.38.0',configRoot:'/cfg'}
  let release!:(value:unknown)=>void
  let releaseRead!:(value:unknown)=>void
  const result=(message:string)=>({inventory:{target,resources:[],readAt:new Date().toISOString(),issues:[{kind:'skill',path:'/cfg',code:'read',message}]}})
  const port=chrysConfigurationPort(target,async<T>(command:Record<string,unknown>)=>{
    if(command.action==='chrys.configuration.read')return await new Promise<unknown>(resolve=>{releaseRead=resolve}) as T
    if(command.cwd==='/old')return await new Promise<unknown>(resolve=>{release=resolve}) as T
    return result('new directory') as T
  })
  const old=port.list('skill','/old');await Promise.resolve();await Promise.resolve()
  await port.list('skill','/new',true);assert.deepEqual(port.issues?.('skill'),['new directory'])
  release(result('old directory'));await old;assert.deepEqual(port.issues?.('skill'),['new directory'])
  const reading=port.read('skill',{id:'review',name:'Review',scope:'当前系统用户'},'/new');await Promise.resolve();await Promise.resolve()
  await port.list('skill','/latest',true)
  releaseRead({document:{resource:{kind:'skill',key:'review',name:'Review'},content:'Old content',revision:'old',format:'markdown',source:'native-file',issues:[{kind:'skill',path:'/old',code:'read',message:'old detail'}]}})
  await reading;assert.deepEqual(port.issues?.('skill'),['new directory'])
})

caseTest('Partial configuration UI isolates library, detail and field failures while retaining the selected draft', {category:'unit',reason:'A browser exercises real editor boundaries with independent catalog, file and field failures.',timeout:30_000},async()=>{
  const bundle=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.failure='library';window.writes=0;
    const resources=[{id:'good',name:'正常配置',scope:'用户',source:'/config/good.json'},{id:'bad',name:'无法读取的配置',scope:'用户',source:'/config/bad.json'}];
    const port={target:'fixture',categories:['model'],async list(){if(window.failure==='list')throw Error('列表请求失败');return resources},async read(category,resource){if(resource.id==='bad')throw Error('没有权限读取此文件');return {resource,path:resource.source,content:'{"paths":42,"model":"healthy"}',revision:'r1',format:'json'}},groups(c,d,content){const data=JSON.parse(content);return [{title:'设置',fields:[{id:'paths',label:'额外搜索路径',kind:'list',value:JSON.stringify(data.paths)},{id:'model',label:'默认模型',value:data.model}]}]},patch(c,d,s,id,value){return JSON.stringify({...JSON.parse(s),[id]:value})},validate(){},async save(c,d,content){window.writes++;return {...d,content,revision:'r2'}}};
    const native=()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){},getTargetLabel(){return 'fixture'}});
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(v){document.body.dataset.dirty=String(v)},reportError(e){throw e}},port,native,{target:'fixture',status:async()=>({guard:'resource-library-status-v1',state:'ready'}),client:{async read(){if(window.failure==='library')throw Error('资源目录无法读取');return {resources:[],applications:[],revision:null}}}});window.controller.selectCategory('model');`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'esm'})
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/app.js'?'text/javascript':'text/html');res.end(req.url==='/app.js'?bundle.outputFiles[0].text:'<main style="height:700px"></main><script type="module" src="/app.js"></script>')});server.listen(0,'127.0.0.1');await once(server,'listening');const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.goto('http://127.0.0.1:'+(server.address() as {port:number}).port)
    await page.getByLabel('默认模型',{exact:true}).waitFor();assert.equal(await page.getByLabel('默认模型',{exact:true}).inputValue(),'healthy')
    assert.equal(await page.locator('[data-field-error]').count(),1);assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isDisabled(),true)
    await page.getByLabel('默认模型',{exact:true}).fill('draft')
    await page.locator('[data-resource-id=bad]').click();await page.locator('[data-detail-failure]').waitFor();assert.equal(await page.locator('[data-editor]').isVisible(),false)
    assert.equal(await page.locator('[data-resource-id=bad]').getAttribute('aria-pressed'),'true')
    await page.locator('[data-resource-id=good]').click();assert.equal(await page.getByLabel('默认模型',{exact:true}).inputValue(),'draft')
    await page.evaluate(()=>{(window as any).failure='list'});await page.getByRole('button',{name:'读取配置',exact:true}).click();await page.locator('[data-common][data-query-state=error]').waitFor()
    assert.equal(await page.getByLabel('默认模型',{exact:true}).inputValue(),'draft');assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isDisabled(),true);assert.equal(await page.locator('[data-stale-read]').isVisible(),true)
    await page.evaluate(()=>{(window as any).failure=''});await page.getByRole('button',{name:'读取配置',exact:true}).click();await page.waitForFunction(()=>document.querySelector('[data-common]')?.getAttribute('data-query-state')==='ready')
    assert.equal(await page.getByLabel('默认模型',{exact:true}).inputValue(),'draft');assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isEnabled(),true);assert.equal(await page.evaluate(()=>(window as any).writes),0)
  }finally{await browser.close();server.close();await once(server,'close')}
})

caseTest('Unconfirmed configuration saves query their original operation and block another write until resolved', {category:'unit',reason:'Transport and real port wrappers prove confirmation does not replay a native write, including a changed draft.'},async()=>{
  let writes=0,confirmed=false,reads=0
  const request=configurationTransport(async<T>(command:Record<string,unknown>):Promise<T>=>{
    if(command.action==='configuration.operation.target')return {scope:['file:one']} as T
    if(command.action==='adapter.call'){writes++;throw Error('response lost')}
    reads++;if(!confirmed)throw Error('operation query unavailable')
    return {operation:{operationId:command.operationId,phase:'saved'},result:{document:{resource:{id:'one',name:'One',scope:'user'},content:'new',revision:'2',format:'json'}}} as T
  },'fixture')
  const source:ConfigurationDocument={resource:{id:'one',name:'One',scope:'user'},content:'old',revision:'1',format:'json',native:{}}
  const port=shareConfigurationQueries({target:'fixture',categories:['model'],async list(){return[source.resource]},async read(){return source},groups(){return[]},patch(c,d,s){return s},validate(){},async save(category,document,content){return (await request<{document:ConfigurationDocument}>({action:'config.native.save',key:'one',content,expectedRevision:document.revision})).document}})
  const {ConfigurationSaveUnconfirmedError}=await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  let failure:InstanceType<typeof ConfigurationSaveUnconfirmedError>|undefined
  try{await port.save('model',source,'new')}catch(error){assert.ok(error instanceof ConfigurationSaveUnconfirmedError);failure=error as InstanceType<typeof ConfigurationSaveUnconfirmedError>}
  await assert.rejects(port.save('model',source,'different'),isConfigurationSaveBlockedError);assert.equal(writes,1)
  confirmed=true;const saved=await failure!.recover!();assert.equal(saved.revision,'2');assert.equal(writes,1);assert.ok(reads>=2)
})

caseTest('Unconfirmed saves isolate physical files across categories and installations without replay', {category:'unit',reason:'The real operation journal, target resolver, transport and atomic Pi writer prove a lost response blocks aliases of one file while independent files remain writable.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-scoped-save-')),journal=new ConfigurationOperations(join(root,'operations'))
  const target={tool:'pi',instance:'one',configRoot:root,scope:'user' as const},runtime={target:{tool:'pi' as const},root,version:'0.85.1'}
  let writes=0,queryUnavailable=true,lostReply=true
  const ids:string[]=[]
  const invoke=async(command:Record<string,unknown>)=>{
    if(command.action==='config.native.save')writes++
    return agentFiles(command.action==='config.native.save'?{action:'agent.files.save',target:runtime.target,key:String(command.key),content:String(command.content),expectedRevision:String(command.expectedRevision)}:{action:'agent.files.read',target:runtime.target,key:String(command.key)},runtime,value=>piConfigurationSources(value,String(command.key)),undefined,(_document,content)=>validatePiConfiguration(content))
  }
  const request=configurationTransport(async<T>(envelope:Record<string,unknown>):Promise<T>=>{
    if(envelope.action==='configuration.operation.target')return {scope:await configurationSaveScope(envelope.command as Record<string,unknown>,{...target,instance:String((envelope.command as Record<string,unknown>).id??'one')},invoke)} as T
    if(envelope.action==='configuration.operation'){
      if(queryUnavailable)throw Error('operation response unavailable')
      return await journal.status(String(envelope.operationId),'pi',invoke,true) as T
    }
    const command=envelope.command as Record<string,unknown>;ids.push(String(envelope.operationId))
    const saved=await journal.save({adapterId:'pi',operationId:String(envelope.operationId),command},target,'model',configurationSaveRead(command)!,invoke,async change=>change)
    if(lostReply){lostReply=false;throw Error('reply lost after native commit')}
    return saved.result as T
  },'pi')
  try{
    await writeFile(join(root,'settings.json'),'{}');await writeFile(join(root,'models.json'),'{}')
    const initial=(await invoke({action:'config.native.read',key:'settings'})).document!
    const command={action:'config.native.save',id:'one',key:'settings',content:'{"defaultModel":"new"}',expectedRevision:initial.revision}
    let uncertain:unknown
    try{await request.configurationSave('model',command)}catch(error){uncertain=error}
    assert.equal((uncertain as {code:string}).code,'configuration-save-unconfirmed');assert.equal(writes,1)
    await assert.rejects(request.configurationSave('skill',{...command,id:'two',content:'{"skills":[]}'}),isConfigurationSaveBlockedError)
    const independent=(await invoke({action:'config.native.read',key:'models'})).document!
    await request.configurationSave('model',{...command,key:'models',content:'{"providers":{}}',expectedRevision:independent.revision})
    assert.equal(writes,2);assert.equal(await readFile(join(root,'models.json'),'utf8'),'{"providers":{}}')
    queryUnavailable=false
    await (uncertain as {confirm:()=>Promise<unknown>}).confirm()
    const fresh=(await invoke({action:'config.native.read',key:'settings'})).document!
    await request.configurationSave('skill',{...command,id:'two',content:'{"skills":[]}',expectedRevision:fresh.revision})
    const saved=await request.configurationSave<{document:{revision:string}}>('model',command)
    assert.equal(saved.document.revision,fresh.revision,'consume the original receipt even after a later confirmed version')
    assert.equal(writes,3,'confirmation and receipt consumption must not replay the original save');assert.equal(ids.length,3)
    queryUnavailable=true;lostReply=true
    const base=(await invoke({action:'config.native.read',key:'settings'})).document!
    await assert.rejects(request.configurationSave('model',{...command,expectedRevision:base.revision}),isConfigurationSaveUnconfirmedError)
    const external='{"defaultModel":"external"}'
    await writeFile(join(root,'settings.json'),external)
    const disk=(await invoke({action:'config.native.read',key:'settings'})).document!
    const reviewed={...command,id:'two',content:'{"defaultModel":"external","skills":[]}',expectedRevision:disk.revision}
    const blocked=await request.configurationSave('skill',reviewed).catch((error:unknown)=>error)
    assert.ok(isConfigurationSaveBlockedError(blocked))
    queryUnavailable=false
    assert.equal(await blocked.check(),'changed')
    assert.equal(writes,4)
    assert.equal(await readFile(join(root,'settings.json'),'utf8'),external)
    await request.configurationSave('skill',reviewed)
    assert.equal(writes,5)
    assert.equal(await readFile(join(root,'settings.json'),'utf8'),reviewed.content)
  }finally{await journal.close();await rm(root,{recursive:true,force:true})}
})

for(const phase of ['unknown','saved'] as const) caseTest(`A divergent ${phase} receipt releases only its own pending file after a validated check`, {
  category:'unit',reason:'Exercise blocked checks and original receipts with stale, active and malformed responses, without replaying a write.',
},async()=>{
  let mode='offline',writes=0,originalId=''
  const request=configurationTransport(async<T>(command:Record<string,unknown>):Promise<T>=>{
    const target=command.command as Record<string,unknown>
    if(command.action==='configuration.operation.target')return {scope:['file:'+target.key]} as T
    if(command.action==='configuration.operation'){
      if(mode==='offline')throw Error('offline')
      const operation={operationId:mode==='wrong'?'other':command.operationId,phase}
      if(mode==='unknown')return {operation:{...operation,phase:'unknown'}} as T
      if(mode==='contradictory')return {operation:{...operation,phase:'unknown'},result:{document:{content:'other',revision:'other'}}} as T
      const document=mode==='incomplete'?{content:'external'}:{content:'external',revision:'external-revision'}
      return {operation,current:{document},active:mode==='active'} as T
    }
    writes++
    if(writes===1||mode==='immediate'){originalId=String(command.operationId);throw Error('lost response')}
    return {saved:true} as T
  },'fixture')
  const save=(category:string,key:string,content:string)=>request.configurationSave(category,{action:'config.native.save',key,content,expectedRevision:'rev'})
  await assert.rejects(save('model','settings','first'),isConfigurationSaveUnconfirmedError)
  const blocked=await save('mcp','settings','draft').catch((error:unknown)=>error)
  assert.ok(isConfigurationSaveBlockedError(blocked))
  assert.equal(blocked.operationId,originalId)
  for(mode of ['offline','wrong','active','incomplete','unknown','contradictory']){
    await assert.rejects(blocked.check())
    await assert.rejects(save('mcp','settings','draft'),isConfigurationSaveBlockedError)
  }
  assert.equal(writes,1)
  await save('model','independent','other')
  mode='changed'
  assert.equal(await blocked.check(),'changed')
  assert.equal(writes,2)
  await save('mcp','settings','reviewed')
  assert.equal(writes,3)
  mode='immediate'
  await assert.rejects(save('model','settings','lost again'),error=>isConfigurationSaveUnconfirmedError(error)&&error.changed===true)
  mode='changed'
  await save('mcp','settings','fresh after reopening')
  assert.equal(writes,5,'a divergent first check must not leave a pending owner')
})

caseTest('Configuration save targets use native paths and preserve new resource identities', {category:'unit',reason:'Real filesystem aliases join one file, unrelated files and roots remain independent, and first-install native addresses stay stable without inventing a file read.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-target-')),home=join(root,'home'),alias=join(root,'alias')
  try{
    await mkdir(home);await writeFile(join(home,'config.toml'),'# private fixture')
    await symlink(home,alias,process.platform==='win32'?'junction':'dir')
    const command={action:'config.native.save',id:'one',key:'user_config',content:'secret-draft',expectedRevision:'old'}
    const target={tool:'codex',instance:'one',configRoot:home,scope:'user' as const}
    const first=await configurationSaveScope(command,target,async()=>({document:{path:join(home,'config.toml')}}))
    const alternate=await configurationSaveScope({...command,action:'agent.files.save',key:'another-key'}, {...target,instance:'two',configRoot:alias},async()=>({document:{path:join(alias,'config.toml')}}))
    assert.ok(first.some(value=>alternate.includes(value)));assert.equal(first.some(value=>value.includes('secret')||value.includes(home)),false)
    const other=await configurationSaveScope({...command,key:'other'},target,async()=>({document:{path:join(home,'other.toml')}}))
    assert.equal(first.some(value=>other.includes(value)),false)
    const create={action:'chrys.configuration.save',kind:'model',key:'new-model',content:'draft',expectedRevision:null}
    const pending=await configurationSaveScope(create,{...target,tool:'icode'},async()=>{throw Error('new resource must not be read before creation')})
    const created=await configurationSaveScope({...create,expectedRevision:'saved'},{...target,tool:'icode'},async()=>({document:{path:join(home,'new-model.yaml')}}))
    assert.ok(pending.some(value=>created.includes(value)))
    await assert.rejects(configurationSaveScope(command,target,async()=>{throw Error('read denied')}),error=>(error as {code:string}).code===configurationNotCommittedCode)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Catalog follow-up retries never repeat a committed native save', {category:'unit',reason:'A catalog bind fails after commit; retry rechecks the native revision and resumes only the unfinished association.'},async()=>{
  const {ConfigurationFollowupError}=await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  let writes=0,binds=0
  const resource={id:'one',name:'One',scope:'user'},source:ConfigurationDocument={resource,path:'/config/one',content:'old',revision:'1',format:'json',native:{}}
  let disk=source
  const shared={id:'shared',category:'model' as const,name:'One',toolType:'fixture',payload:{kind:'native' as const,format:'json',content:'new'},revision:1}
  const catalog={resources:[shared],applications:[],revision:'catalog-1'}
  const port:ConfigurationPort={target:'fixture',toolType:'fixture',categories:['model'],async list(){return[resource]},async read(){return disk},groups(){return[]},patch(c,d,s){return s},validate(){},async save(c,d,content){writes++;disk={...d,content,revision:'2'};return disk}}
  const library=configurationLibrary(port,{async read(){return catalog},async bind(binding:{created?:boolean}){
    assert.equal(binding.created,true)
    binds++;if(binds===1)throw Error('catalog unavailable');return catalog
  }} as any,'fixture')
  await library.read()
  let failure:InstanceType<typeof ConfigurationFollowupError>|undefined
  try{await library.save('model',source,'new',shared as any,{created:true,expectedNativeId:resource.id})}catch(error){assert.ok(error instanceof ConfigurationFollowupError);failure=error as InstanceType<typeof ConfigurationFollowupError>}
  assert.equal(failure!.document.revision,'2');assert.equal(disk.content,'new')
  assert.equal((await failure!.retry()).revision,'2');assert.equal(writes,1);assert.equal(binds,2)
})

caseTest('Readable malformed native files remain repairable without weakening UTF-8, revision or whole-file validation', {category:'unit',reason:'Real Pi and OpenCode files exercise raw repair, invalid bytes, stale revisions and independent healthy sources.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'configuration-raw-repair-'))
  try{
    await writeFile(join(root,'models.json'),'{ malformed');await writeFile(join(root,'settings.json'),'{}')
    const pi={target:{tool:'pi' as const},root,version:'0.85.1'},resolver=(runtime:AgentFilesRuntime)=>piConfigurationSources(runtime,'models')
    const initial=(await agentFiles({action:'agent.files.read',target:pi.target,key:'models'},pi,resolver)).document!
    assert.equal(initial.rawFile,true);assert.equal(initial.content,'{ malformed')
    const saved=await agentFiles({action:'agent.files.save',target:pi.target,key:'models',content:'{"providers":{}}',expectedRevision:initial.revision},pi,resolver,undefined,(_document,content)=>validatePiConfiguration(content))
    assert.equal(saved.saved,true);assert.equal(saved.document!.rawFile,undefined)
    await assert.rejects(agentFiles({action:'agent.files.save',target:pi.target,key:'models',content:'{}',expectedRevision:initial.revision},pi,resolver,undefined,(_document,content)=>validatePiConfiguration(content)),/changed/)
    await writeFile(join(root,'models.json'),Buffer.from([255]));await assert.rejects(agentFiles({action:'agent.files.read',target:pi.target,key:'models'},pi,resolver),/utf/i)
    await writeFile(join(root,'opencode.json'),'{ broken');await writeFile(join(root,'opencode.jsonc'),'{"model":"ok"}')
    const oc={target:{tool:'opencode' as const},root,version:'2.0.9'},ocResolver=(runtime:AgentFilesRuntime)=>openCodeCategorySources(runtime,'model')
    const state=await ocResolver(oc),bad=state.sources.find(source=>source.document.rawFile)!
    assert.equal(state.sources.length,2)
    await agentFiles({action:'agent.files.save',target:oc.target,key:bad.document.key,content:'{"model":"fixed"}',expectedRevision:bad.document.revision},oc,ocResolver,undefined,validateOpenCodeConfiguration)
    assert.equal(await readFile(join(root,'opencode.json'),'utf8'),'{"model":"fixed"}');assert.equal(await readFile(join(root,'opencode.jsonc'),'utf8'),'{"model":"ok"}')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Separately bundled adapter and manager recover an unconfirmed save without replay or losing the draft', {category:'unit',reason:'Two independent browser bundles reproduce the real plugin boundary, with a lost save response and an explicit confirmation action.',timeout:30_000},async()=>{
  const adapter=await build({stdin:{contents:`import {shareConfigurationQueries} from './packages/internal-agent-adapter-ui/src/configuration-query.ts';import {requestConfigurationSave} from './business/foundation/agent-management/contracts/configuration-transport.ts';
    window.makePort=request=>{const resource={id:'one',name:'配置',scope:'用户'},source={resource,content:'old',revision:'1',format:'fixture',native:{}};return shareConfigurationQueries({target:'fixture',toolType:'fixture',categories:['model'],async list(){return[resource]},async read(){return source},groups(){return []},validate(){},patch(c,d,s){return s},async save(category,document,content){return(await requestConfigurationSave(request,category,{action:'config.native.save',key:'one',content,expectedRevision:document.revision})).document}})};`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'iife'})
  const manager=await build({stdin:{contents:`import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {configurationTransport} from './business/foundation/agent-management/contracts/configuration-transport.ts';
    window.writes=0;window.confirmed=false;
    const request=configurationTransport(async request=>{if(request.action==='configuration.operation.target')return {scope:['file:one']};if(request.action==='adapter.call'){window.writes++;throw Error('响应丢失')}if(!window.confirmed)throw Error('查询暂不可用');if(window.changed)return {operation:{operationId:request.operationId,phase:'unknown'},current:{document:{content:'external',revision:'3'}}};if(window.rejected)return {operation:{operationId:request.operationId,phase:'failed'}};return {operation:{operationId:request.operationId,phase:'saved'},result:{document:{resource:{id:'one',name:'配置',scope:'用户'},content:'new',revision:'2',format:'fixture',native:{}}}}},'fixture');
    window.mount=()=>{window.editor=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){document.body.dataset.dirty=String(value)}},window.makePort(request),()=>{throw Error('unexpected native view')});window.editor.selectCategory('model')};window.mount();`,resolveDir:process.cwd()},bundle:true,write:false,platform:'browser',format:'iife'})
  const browser=await launchTestBrowser(),page=await browser.newPage();page.setDefaultTimeout(5000)
  try{
    await page.setContent('<main style="height:700px"></main>');await page.addScriptTag({content:adapter.outputFiles[0].text});await page.addScriptTag({content:manager.outputFiles[0].text})
    await page.locator('[data-editor]').waitFor();await page.locator('[data-raw] summary').click();await page.getByLabel('原始配置文件内容',{exact:true}).fill('new');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByRole('button',{name:'检查保存结果',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isDisabled(),true);assert.equal(await page.getByLabel('原始配置文件内容',{exact:true}).inputValue(),'new');assert.equal(await page.evaluate(()=>(window as any).writes),1)
    await page.evaluate(()=>{(window as any).confirmed=true});await page.getByRole('button',{name:'检查保存结果',exact:true}).click();await page.waitForFunction(()=>document.body.dataset.dirty==='false')
    assert.equal(await page.getByRole('button',{name:'检查保存结果',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isEnabled(),true);assert.equal(await page.evaluate(()=>(window as any).writes),1)
    await page.evaluate(()=>{(window as any).confirmed=false;(window as any).rejected=true})
    await page.getByLabel('原始配置文件内容',{exact:true}).fill('next draft');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByRole('button',{name:'检查保存结果',exact:true}).waitFor()
    await page.evaluate(()=>{(window as any).confirmed=true});await page.getByRole('button',{name:'检查保存结果',exact:true}).click()
    await page.getByRole('status').filter({hasText:'已确认本次保存未写入文件'}).waitFor()
    assert.equal(await page.getByRole('button',{name:'检查保存结果',exact:true}).count(),0)
    assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isEnabled(),true)
    assert.equal(await page.getByLabel('原始配置文件内容',{exact:true}).inputValue(),'next draft')
    assert.equal(await page.getByLabel('原始配置文件内容',{exact:true}).evaluate((element:HTMLTextAreaElement)=>element.readOnly),false)
    assert.equal(await page.evaluate(()=>(window as any).writes),2,'confirming a rejection does not resubmit the save')
    await page.evaluate(()=>{(window as any).confirmed=false;(window as any).rejected=false})
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click();await page.getByRole('button',{name:'检查保存结果',exact:true}).waitFor()
    await page.evaluate(()=>{(window as any).editor.dispose();document.querySelector('main')!.replaceChildren();(window as any).mount()})
    await page.locator('[data-editor]').waitFor();await page.locator('[data-raw] summary').click()
    await page.getByLabel('原始配置文件内容',{exact:true}).fill('draft after reopening');await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByRole('button',{name:'检查上次保存结果',exact:true}).waitFor()
    assert.equal(await page.evaluate(()=>(window as any).writes),3)
    await page.evaluate(()=>{(window as any).confirmed=true});await page.getByRole('button',{name:'检查上次保存结果',exact:true}).click()
    await page.getByRole('status').filter({hasText:'上次操作已保存'}).waitFor()
    assert.equal(await page.getByRole('button',{name:'检查上次保存结果',exact:true}).count(),0)
    assert.equal(await page.getByLabel('原始配置文件内容',{exact:true}).inputValue(),'draft after reopening','an old operation receipt must not replace a new draft')
    assert.equal(await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).isEnabled(),true)
    assert.equal(await page.evaluate(()=>(window as any).writes),3)

    await page.evaluate('window.confirmed=false')
    await page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await page.getByRole('button',{name:'检查保存结果',exact:true}).waitFor()
    await page.evaluate('window.confirmed=true;window.changed=true')
    await page.getByRole('button',{name:'检查保存结果',exact:true}).click()
    await page.getByRole('status').filter({hasText:'配置文件已变化'}).waitFor()
    assert.equal(await page.getByRole('button',{name:'检查保存结果',exact:true}).count(),0)
    assert.equal(await page.getByLabel('原始配置文件内容',{exact:true}).inputValue(),'draft after reopening')
    assert.equal(await page.evaluate('window.writes'),4)
  }finally{await browser.close()}
})

caseTest('Configuration field errors retain invalid values and later Provider groups without copying syntax secrets into diagnostics', {category:'unit',reason:'Real field projections exercise wrong collection/scalar types, invalid named siblings and safe syntax diagnostics.'},async()=>{
  const {field,recordGroups,group}=await import('@icode-teams/internal-agent-adapter-ui/configuration-fields')
  const {configurationFieldError}=await import('../../../foundation/agent-management/src/client/ui/configuration-messages.js')
  assert.ok(field('paths','额外搜索路径','[]',{kind:'list'}).error,'a string containing JSON is still not a native array')
  assert.ok(field('enabled','启用','false',{kind:'toggle'}).error,'a string must not be shown as a disabled boolean')
  assert.match(configurationFieldError(field('timeout','超时',-1,{kind:'number',min:1}))!,/不小于/)
  const groups=recordGroups(['providers'],'服务商',{bad:null,good:{name:'healthy'}},(name,entry)=>group(name,[field('name','名称',entry.name)]))
  assert.ok(groups[0].fields[0].error);assert.equal(groups[1].fields[0].value,'healthy')
  assert.throws(()=>parseConfiguration('api_key = SECRET_SENTINEL','toml'),error=>error instanceof Error&&error.message.includes('TOML 配置格式无效')&&!error.message.includes('SECRET_SENTINEL'))
  const target={entry:'/icode',target:'/icode',configRoot:'/config',version:'0.38.0'},port=chrysConfigurationPort(target,async()=>{throw Error('unexpected request')})
  const content='name: Code\nskills: false\n',document:ConfigurationDocument={resource:{id:'Code',name:'Code',scope:'user'},content,format:'yaml',revision:'1',native:{document:{resource:{kind:'agent',key:'Code',name:'Code'},content,format:'yaml',revision:'1'}}}
  const fields=port.groups('agent',document,content).flatMap(group=>group.fields)
  assert.ok(fields.find(field=>field.label==='额外搜索路径')?.error);assert.ok(fields.find(field=>field.label==='加载用户共享 Skill')?.error)
  assert.ok(fields.some(field=>field.label==='记忆文件'),'a malformed parent must not stop later groups')

})

caseTest('Raw repair documents cannot apply or publish a category template over the whole damaged file', {category:'unit',reason:'A syntax repair exposes complete original bytes; public-resource operations must not replace unrelated categories or publish an invalid projection.'},async()=>{
  let effects=0
  const document:ConfigurationDocument={resource:{id:'raw',name:'原始配置',scope:'user',rawOnly:true},content:'{broken',format:'json',revision:'1',native:{}}
  const port:ConfigurationPort={target:'fixture',toolType:'fixture',categories:['model'],async list(){return [document.resource]},async read(){return document},groups(){return []},patch(c,d,s){return s},validate(){},async save(){effects++;return document},async applyDefinition(){effects++;return document}}
  const library=configurationLibrary(port,{async read(){return{resources:[],applications:[],revision:null}},async collect(){effects++;throw Error('unexpected')}} as any,'fixture')
  const resource={id:'public',category:'model',name:'model',toolType:'fixture',revision:1,payload:{kind:'native',format:'json',content:'{}'}} as any
  await assert.rejects(library.collectPlan('model',document),/先修复/)
  await assert.rejects(library.draft('model',resource,document),/先修复/)
  await assert.rejects(library.save('model',document,'{}',resource),/先修复/)
  assert.equal(effects,0)
})

for (const surface of ['shared', 'native', 'opencode'] as const) caseTest(`${surface} save recovery checks one operation, preserves edits and rebases conflicts without replaying writes`, {
  category: 'unit', reason: 'The real transport and editors recover a lost acknowledgement with Chinese feedback, explicit read-only checks, clipboard outcomes, conflict comparison and stale-response isolation.', timeout: 45_000,
}, async () => {
  const compiled=await build({stdin:{contents:`
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    import {mountAgentFiles} from './packages/internal-agent-adapter-ui/src/agent-files.ts';
    import {mountOpenCodeConfiguration} from './business/domain/agent-adapter-opencode/src/client/ui/configuration-ui.ts';
    import {configurationTransport,attachConfigurationOperations,checkConfigurationSave} from './business/foundation/agent-management/contracts/configuration-transport.ts';
    const abort=new AbortController(),resource={id:'settings',name:'Settings',scope:'user'},target={tool:'codex',id:'fixture'};
    const state=window.fixture={content:'{}',revision:'one',mode:'offline',writes:0,queries:[],revisions:[],allowSave:false,clipboard:'',copyFails:false};
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{async writeText(value){if(state.copyFails)throw Error('clipboard denied');state.clipboard=value}}});
    const document=()=>${surface === 'shared' ? "({resource,path:'/fixture/settings.json',content:state.content,revision:state.revision,format:'json',native:{}})" : "({key:'settings',path:'/fixture/settings.json',label:'Settings',content:state.content,revision:state.revision,format:'json',scope:'roles',dialect:'opencode-v2'})"};
    const call=configurationTransport(async request=>{
      if(request.action==='configuration.operation.target')return {scope:['file:settings']};
      if(request.action==='configuration.operation'){
        state.queries.push(request.operationId);
        if(state.mode==='hold')await new Promise(resolve=>state.release=resolve);
        if(state.mode==='offline')throw Error('network unavailable');
        const operation={operationId:state.wrongOperation?'other-operation':request.operationId,phase:state.mode==='changed'?'unknown':state.mode};
        if(state.mode==='writing'||state.mode==='failed')return {operation};
        return {operation,...(state.mode==='changed'?{current:{document:document()}}:{result:{saved:true,document:document()}})};
      }
      const command=request.command;
      if(command.action.endsWith('.save')){
        state.writes++;state.revisions.push(command.expectedRevision);state.operationId=request.operationId;
        if(command.expectedRevision!==state.revision)throw Error('revision conflict');
        if(!state.rejectBeforeWrite){state.content=command.content;state.revision='saved-'+state.writes;}
        if(!state.allowSave)throw Error('reply lost after commit');
        return {saved:true,document:document()};
      }
      if(command.action.endsWith('.read'))return {document:document()};
      if(command.action==='agent.files.list')return {inventory:{target,root:'/fixture',version:'1.0.0',settings:'settings',roles:[]}};
      if(command.action==='configuration.list')return {configuration:{binding:'binding',root:'/fixture',version:'1.0.0',files:[{key:'settings',category:'model',label:'Settings',path:'/fixture/settings.json'}],resources:{model:[],mcp:[],skill:[],plugin:[]},hooks:[]}};
      throw Error('unexpected '+command.action);
    },'fixture');
    state.losePrevious=async()=>{
      try{await call({action:'configuration.save',key:'settings',content:'{"model":"previous"}',expectedRevision:state.revision})}
      catch(error){if(error.code!=='configuration-save-unconfirmed')throw error}
    }
    const context={signal:abort.signal,setDirty(value){state.dirty=value},call,changed(){},reportError(error){state.error=String(error)}};
    const empty=()=>({activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},dispose(){}});
    ${surface === 'shared' ? `
      const port=attachConfigurationOperations({target:'Fixture',toolType:'pi',context:{tool:'pi',instance:'fixture',scope:'user'},categories:['model'],list:async()=>[resource],read:async()=> (await call({action:'configuration.read'})).document,groups:()=>[],patch(){},validate(){},save:async(_category,document,content)=>(await call({action:'configuration.save',key:'settings',content,expectedRevision:document.revision})).document},call);
      window.editor=mountConfigurationEditor(window.document.querySelector('main'),context,port,empty);window.editor.selectCategory('model');
    ` : surface === 'native' ? `
      window.editor=mountAgentFiles(window.document.querySelector('main'),context,()=>target,{request:call,checkSave:id=>checkConfigurationSave(call,id),settingsLabel:'Settings',validate(){},mountFields(){}});window.editor.activate();
    ` : `
      window.editor=mountOpenCodeConfiguration(window.document.querySelector('main'),context,empty);window.editor.selectCategory('model');
    `}
    state.close=()=>{abort.abort();window.document.querySelector('main').replaceChildren(window.document.createTextNode('另一个目标'))};
  `,resolveDir:process.cwd()},bundle:true,write:false,format:'iife',platform:'browser'})
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage();page.setDefaultTimeout(5000);await page.setContent('<main></main>');await page.addScriptTag({content:compiled.outputFiles[0].text})
    if(surface==='shared')await page.locator('[data-raw] summary').click()
    const input=page.getByLabel(surface==='shared'?'原始配置文件内容':surface==='native'?'原生配置文件内容':'OpenCode 原生配置文件内容',{exact:true})
    const save=()=>page.getByRole('button',{name:'保存到当前 Agent',exact:true}),check=()=>page.getByRole('button',{name:'检查保存结果',exact:true})
    const title=page.locator('[data-save-result-title]'),message=page.locator('[data-save-result-message]')
    await input.fill('{"model":"first"}');await save().click();await title.filter({hasText:'暂时无法确认是否保存成功'}).waitFor()
    assert.doesNotMatch(await page.getByRole('alert').innerText(),/reply lost|network unavailable/)
    await input.fill('{"model":"later"}');assert.equal(await check().isVisible(),true,'editing must not discard the unresolved attempt')
    await page.evaluate('window.fixture.copyFails=true');await page.getByRole('button',{name:'复制草稿',exact:true}).click();await page.getByText('复制失败，请手动选中编辑内容并复制。',{exact:true}).waitFor()
    await page.evaluate('window.fixture.copyFails=false');await page.getByRole('button',{name:'复制草稿',exact:true}).click();await page.getByText('草稿已复制。',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.fixture.clipboard'),'{"model":"later"}')
    await page.getByRole('button',{name:'关闭保存结果提示',exact:true}).click();await page.locator('[data-save-summary]').click();await title.filter({hasText:'暂时无法确认'}).waitFor()
    await page.evaluate('window.fixture.mode="saved";window.fixture.wrongOperation=true');await check().click();await message.filter({hasText:'暂时无法检查'}).waitFor();assert.equal(await page.evaluate('window.fixture.dirty'),true)
    await page.evaluate('window.fixture.wrongOperation=false;window.fixture.mode="writing"');await check().click();await message.filter({hasText:'仍在处理中'}).waitFor()
    await page.evaluate('window.fixture.mode="offline"');await check().click();await message.filter({hasText:'暂时无法检查'}).waitFor()
    assert.equal(await page.evaluate('window.fixture.writes'),1)
    await page.evaluate('window.fixture.mode="saved"');await check().click();await title.filter({hasText:'上次修改已保存'}).waitFor()
    assert.equal(await input.inputValue(),'{"model":"later"}');assert.equal(await page.evaluate('window.fixture.dirty'),true)
    assert.equal(await page.evaluate('new Set(window.fixture.queries).size'),1,'all checks use the original operation')
    await page.evaluate('window.fixture.allowSave=true');await save().click();await title.getByText('保存成功',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.fixture.writes'),2);assert.equal(await page.evaluate('window.fixture.dirty'),false)

    await page.evaluate('window.fixture.allowSave=false;window.fixture.mode="offline"');await input.fill('{"model":"draft"}');await save().click();await check().waitFor()
    await page.evaluate('window.fixture.mode="changed";window.fixture.content=\'{"model":"external"}\';window.fixture.revision="external"');await check().click();await page.getByRole('button',{name:'对比当前文件',exact:true}).click()
    assert.equal(await page.getByLabel('当前文件',{exact:true}).inputValue(),'{"model":"external"}')
    assert.equal(await page.getByLabel('当前草稿',{exact:true}).inputValue(),'{"model":"draft"}')
    await page.evaluate('window.fixture.content=\'{"model":"external-again"}\';window.fixture.revision="external-again"');await page.getByRole('button',{name:'使用当前文件版本继续编辑',exact:true}).click();await message.filter({hasText:'文件再次发生变化'}).waitFor()
    assert.equal(await input.inputValue(),'{"model":"draft"}');assert.equal(await page.evaluate('window.fixture.writes'),3)
    await check().click();await page.getByRole('button',{name:'对比当前文件',exact:true}).click();await page.getByRole('button',{name:'使用当前文件版本继续编辑',exact:true}).click();await save().waitFor()
    assert.equal(await input.inputValue(),'{"model":"draft"}')
    await page.evaluate('window.fixture.allowSave=true');await save().click();await title.getByText('保存成功',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.fixture.revisions.at(-1)'),'external-again');assert.equal(await page.evaluate('window.fixture.writes'),4)

    await page.evaluate('window.fixture.allowSave=false;window.fixture.rejectBeforeWrite=true;window.fixture.mode="offline"');await input.fill('{"model":"failed"}');await save().click();await check().waitFor()
    await page.evaluate('window.fixture.mode="failed"');await check().click();await title.getByText('保存失败',{exact:true}).waitFor();assert.equal(await input.inputValue(),'{"model":"failed"}');assert.equal(await save().isVisible(),true)
    await page.evaluate('window.fixture.rejectBeforeWrite=false;window.fixture.mode="offline";window.fixture.losePrevious()')
    await input.fill('{"model":"reopened"}');await save().click()
    const previous=page.getByRole('button',{name:'检查上次保存结果',exact:true})
    await previous.waitFor()
    const before=await page.evaluate<number>('window.fixture.writes')
    await page.evaluate('window.fixture.mode="changed";window.fixture.content="{}";window.fixture.revision="newer"')
    await previous.click()
    await page.getByRole('button',{name:'对比当前文件',exact:true}).click()
    assert.equal(await page.getByLabel('当前文件',{exact:true}).inputValue(),'{}')
    assert.equal(await page.getByLabel('当前草稿',{exact:true}).inputValue(),'{"model":"reopened"}')
    await page.evaluate('window.fixture.revision="newest"')
    await page.getByRole('button',{name:'使用当前文件版本继续编辑',exact:true}).click()
    await message.filter({hasText:'文件再次发生变化'}).waitFor()
    await previous.click()
    await page.getByRole('button',{name:'对比当前文件',exact:true}).click()
    await page.getByRole('button',{name:'使用当前文件版本继续编辑',exact:true}).click()
    await save().waitFor()
    assert.equal(await input.inputValue(),'{"model":"reopened"}')
    assert.equal(await page.evaluate('window.fixture.writes'),before)
    await page.evaluate('window.fixture.allowSave=true');await save().click()
    await title.getByText('保存成功',{exact:true}).waitFor()
    assert.equal(await page.evaluate('window.fixture.writes'),before+1)
    assert.equal(await page.evaluate('window.fixture.revisions.at(-1)'),'newest')
    await page.evaluate('window.fixture.allowSave=false')
    await page.evaluate('window.fixture.rejectBeforeWrite=false;window.fixture.mode="offline"');await input.fill('{"model":"closing"}');await save().click();await check().waitFor()
    await page.evaluate('window.fixture.mode="hold"');await check().click();await page.waitForFunction('typeof window.fixture.release === "function"')
    const writes=await page.evaluate('window.fixture.writes');await page.evaluate('window.fixture.close();window.fixture.mode="saved";window.fixture.release()')
    await page.getByText('另一个目标',{exact:true}).waitFor();assert.equal(await page.locator('[data-save-result-title]').count(),0);assert.equal(await page.evaluate('window.fixture.writes'),writes)
  } finally { await browser.close() }
})

caseTest('Save result checks distinguish active writes, changed files and definite failures without replaying writes', {
  category:'unit',reason:'The real operation journal and file readback retain the original operation identity and return current content only after the original writer has settled.',
},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-save-check-')),file=join(root,'config.json'),journal=new ConfigurationOperations(join(root,'operations'))
  const target={tool:'pi',instance:'fixture',scope:'user' as const},id='d'.repeat(32),read={action:'configuration.read',key:'settings'}
  let writes=0,reads=0
  const readCurrent=async()=>{reads++;const content=await readFile(file,'utf8');return {document:{path:file,revision:content,content}}}
  let release!:()=>void
  try{
    await writeFile(file,'original')
    await assert.rejects(journal.save({operationId:id,adapterId:'pi',command:{action:'configuration.save',content:'submitted'}},target,'model',read,async()=>{writes++;await writeFile(file,'submitted');throw Error('reply lost after commit')}),/reply lost/)
    const confirmed=await journal.status(id,'pi',readCurrent,true)
    assert.equal(confirmed.operation.phase,'saved');assert.equal((confirmed.result!.document as {content:string}).content,'submitted');assert.equal(writes,1)
    await writeFile(file,'external')
    const changed=await journal.status(id,'pi',readCurrent,true)
    assert.equal(changed.result,undefined);assert.equal((changed.current!.document as {content:string}).content,'external');assert.equal(changed.operation.phase,'saved');assert.equal(writes,1)
    const held=new Promise<void>(resolve=>release=resolve)
    let entered!:()=>void;const arrived=new Promise<void>(resolve=>entered=resolve)
    const activeId='e'.repeat(32)
    const active=journal.save({operationId:activeId,adapterId:'pi',command:{action:'configuration.save',content:'active'}},target,'model',read,async()=>{entered();await held;writes++;await writeFile(file,'active');return readCurrent()})
    await arrived;const before=reads
    const pending=await journal.status(activeId,'pi',readCurrent,true)
    assert.equal(pending.active,true);assert.equal(pending.operation.phase,'writing');assert.equal(pending.result,undefined);assert.equal(pending.current,undefined);assert.equal(reads,before)
    assert.deepEqual(await checkConfigurationSave(async<T>()=>({...pending,operation:{...pending.operation,phase:'saved'}} as T),activeId),{state:'writing'},'a persisted result does not finish a still-active writer')
    release();await active
    const failedId='f'.repeat(32)
    await assert.rejects(journal.save({operationId:failedId,adapterId:'pi',command:{action:'configuration.save',content:'never-written'}},target,'model',read,async()=>{throw Object.assign(Error('permission denied'),{code:configurationNotCommittedCode})}),/permission denied/)
    const beforeFailureRead=reads,failed=await journal.status(failedId,'pi',readCurrent,true)
    assert.equal(failed.operation.phase,'failed');assert.equal(reads,beforeFailureRead);assert.equal(writes,2)
    await assert.rejects(journal.status(id,'other-adapter',readCurrent,true),/未找到对应 Agent/)
    assert.equal(await readFile(file,'utf8'),'active')
  }finally{release?.();await journal.close();await rm(root,{recursive:true,force:true})}
})

for (const format of ['yaml', 'json'] as const) caseTest(`iCode ${format} source collection preserves annotations and exports native identity and credential references`, { category: 'unit', reason: 'Production native file reads, model port export, catalog persistence and package preparation verify the actual display-mask boundary without exposing or changing the source file.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-collect-boundary-'))
  try {
    await mkdir(join(root, 'models'))
    const fields = { name: 'Collected', provider: 'openai', model_id: 'example', api_key: 'native-private-key', max_context_tokens: 100000, vision: true, metadata: { owner: 'source-only' } }
    const content = format === 'json' ? JSON.stringify(fields, null, 2) : '# source comment\nname: Collected\nprovider: openai\nmodel_id: example\napi_key: native-private-key\nmax_context_tokens: 100000\nvision: true\nmetadata:\n  owner: source-only\n'
    const path = join(root, 'models/native.yaml'); await writeFile(path, content)
    const target = { entry: '/fixture/icode', target: '/fixture/icode', configRoot: root, version: '0.38.0' }
    const port = chrysConfigurationPort(target, async command => {
      if (command.action === 'chrys.configuration.list') return { inventory: { target, resources: [{ kind: 'model', key: 'native', name: 'Collected' }], readAt: 'now' } } as never
      if (command.action === 'chrys.configuration.read') return { document: await readNativeModel(root, { kind: 'model', key: 'native', name: 'Collected' }) } as never
      throw new Error('Unexpected request ' + String(command.action))
    })
    const [entry] = await port.list('model'), document = await port.read('model', entry!)
    assert.equal(parseModel(document.content).api_key, '***', 'the actual production read must establish the display mask')
    const definition = await port.definition!('model', document, document.content)
    if (definition.payload.kind !== 'native') throw new Error('Native model expected')
    assert.equal(definition.payload.format, format)
    assert.equal(parseModel(definition.payload.content).id, 'native')
    assert.equal(parseModel(definition.payload.content).api_key, '${credential:MODEL_API_KEY}')
    assert.deepEqual(parseModel(definition.payload.content).metadata, { owner: 'source-only' })
    assert.equal(JSON.stringify(definition).includes('native-private-key'), false)
    const store = configurationResourceStore(join(root, 'library'))
    const state = await store.save(definition, null, undefined, { target: JSON.stringify(['chrys', 'source']), nativeId: 'native' })
    const card = state.resources[0]!, before = await store.read()
    const bundle = await preparePackage(card)
    assert.equal(bundle.definition.payload.kind === 'native' && parseModel(bundle.definition.payload.content).metadata, undefined)
    assert.deepEqual(await store.read(), before, 'publishing cannot rewrite the local snapshot or provenance')
    assert.equal(await readFile(path, 'utf8'), content)
    assert.throws(() => port.definition!('model', document, document.content + (format === 'yaml' ? '\nid: conflicting\n' : 'invalid')), /标识|格式/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

for (const format of ['yaml', 'json'] as const) caseTest(`iCode application preserves existing ${format} target settings, clears omitted shared runtime fields and retains native revision fencing`, { category: 'unit', reason: 'The production application dispatcher and port create a draft consumed by the real native writer; final files prove that absent local connection/request settings survive while omitted shared fields and old credentials are cleared. Explicit local templates still update their declared settings.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'model-target-boundary-'))
  try {
    await mkdir(join(root, 'models'))
    const destinationSettings = { verify_ssl: false, bypass_proxy: true, http_headers: '{"Authorization":"Bearer target-header-secret","X-Target":"keep"}', chat_options: '{"reasoning_effort":"low"}' }
    const old = { id: 'existing', name: 'Existing', provider: 'openai', model_id: 'old', api_key: 'old-provider-secret', base_url: 'https://old.example.test', max_context_tokens: 200000, metadata: { owner: 'target-owned' }, target_extension: { keep: true }, ...destinationSettings }
    const original = format === 'json' ? JSON.stringify(old, null, 2) : '# target comment\nid: existing\nname: Existing\nprovider: openai\nmodel_id: old\napi_key: old-provider-secret\nbase_url: https://old.example.test\nmax_context_tokens: 200000\nmetadata:\n  owner: target-owned\ntarget_extension:\n  keep: true\n' + Object.entries(destinationSettings).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('')
    const path = join(root, 'models/existing.yaml'); await writeFile(path, original)
    const target = { entry: '/fixture/icode', target: '/fixture/icode', configRoot: root, version: '0.38.0' }
    const port = chrysConfigurationPort(target, async command => {
      if (command.action === 'chrys.configuration.list') return { inventory: { target, resources: (await nativeModels(root)).map(row => ({ kind: 'model', key: row.profile.id, name: row.profile.name })), readAt: 'now' } } as never
      if (command.action === 'chrys.configuration.read') return { document: await readNativeModel(root, { kind: 'model', key: String(command.key), name: String(command.key) }) } as never
      throw new Error('Unexpected request ' + String(command.action))
    })
    const source = { category: 'model' as const, name: 'Incoming', toolType: 'icode', payload: { kind: 'native' as const, format: 'json', content: JSON.stringify({ id: 'incoming', name: 'Incoming', provider: 'anthropic', model_id: 'new-model', vision: true, metadata: { owner: 'source-only' } }) } }
    for (const patch of [{ provider: 'anthropic', base_url: old.base_url }, { provider: 'openai', base_url: 'https://new.example.test' }, { provider: 'openai' }, { provider: 'openai', base_url: old.base_url, api_style: 'responses' }]) {
      const switched = { ...source, payload: { ...source.payload, content: JSON.stringify({ id: 'incoming', name: 'Incoming', model_id: 'new-model', ...patch }) } }
      await assert.rejects(answerConfigurationApplication(port, { action: 'configuration.application', operation: 'draft', category: 'model', resource: switched, destinationNativeId: 'existing' }), /必须先.*目标模型.*本机设置/)
      assert.equal(await readFile(path, 'utf8'), original, 'changing an endpoint must not carry private target headers or alter the file')
    }
    const sameContext = { ...source, payload: { ...source.payload, content: JSON.stringify({ id: 'incoming', name: 'Incoming', provider: 'openai', base_url: old.base_url, model_id: 'new-model', vision: true, metadata: { owner: 'source-only' } }) } }
    const reply = await answerConfigurationApplication(port, { action: 'configuration.application', operation: 'draft', category: 'model', resource: sameContext, destinationNativeId: 'existing' }) as { document: ConfigurationDocument }
    const draft = reply.document
    assert.equal(draft.format, format)
    assert.equal(draft.resource.id, 'existing')
    assert.equal(draft.originalContent?.includes('target-owned'), true)
    await port.validate('model', draft, draft.content)
    await saveNativeModel(root, { kind: 'model', key: 'existing', name: 'Existing' }, draft.content, draft.revision)
    const written = await readFile(path, 'utf8'), profile = parseModel(written)
    assert.deepEqual(profile, { id: 'existing', name: 'Incoming', provider: 'openai', base_url: old.base_url, model_id: 'new-model', vision: true, metadata: { owner: 'target-owned' }, target_extension: { keep: true }, ...destinationSettings })
    assert.equal(written.includes('old-provider-secret'), false)
    assert.equal(written.includes('source-only'), false)
    if (format === 'yaml') assert.match(written, /# target comment/)
    else assert.equal(written.trimStart().startsWith('{'), true)
    await assert.rejects(saveNativeModel(root, { kind: 'model', key: 'existing', name: 'Existing' }, draft.content, draft.revision), /changed/)
    assert.equal(await readFile(path, 'utf8'), written)
    const fresh = await port.read('model', { id: 'existing', name: 'Incoming', scope: 'user' })
    const equalExtension = await port.applyDefinition!('model', { ...source, payload: { ...source.payload, content: JSON.stringify({ id: 'incoming', name: 'Incoming', provider: 'openai', base_url: old.base_url, model_id: 'new-model', target_extension: { keep: true } }) } }, fresh)
    assert.deepEqual(parseModel(equalExtension.content).target_extension, { keep: true }, 'existing equal unknown extensions can be preserved without inventing new target semantics')
    const explicitSettings = { verify_ssl: true, bypass_proxy: false, http_headers: '', chat_options: '' }
    const explicit = await port.applyDefinition!('model', { ...source, payload: { ...source.payload, content: JSON.stringify({ id: 'incoming', name: 'Incoming', model_id: 'new', ...explicitSettings }) } }, fresh)
    for (const [field, value] of Object.entries(explicitSettings)) assert.deepEqual(parseModel(explicit.content)[field], value, 'an explicit local template can still change ' + field)
    const passthrough = await port.applyDefinition!('model', { ...source, payload: { ...source.payload, content: JSON.stringify({ id: 'incoming', name: 'Incoming', provider: 'openai', base_url: old.base_url, model_id: 'new', future_runtime_option: true }) } }, fresh)
    assert.equal(parseModel(passthrough.content).future_runtime_option, true, 'local application passes through unknown upstream model fields')
    assert.equal(await readFile(path, 'utf8'), written)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode model collection and new-target application reject incomplete secrets and unsupported source semantics before writing', { category: 'unit', reason: 'The production port distinguishes local annotations, unsupported projections, unknown runtime fields and display credentials while proving no save command occurs on rejection.' }, async () => {
  const target = { entry: '/fixture/icode', target: '/fixture/icode', configRoot: '/fixture/config', version: '0.38.0' }
  let saves = 0
  const port = chrysConfigurationPort(target, async command => {
    if (command.action === 'chrys.configuration.list') return { inventory: { target, resources: [], readAt: 'now' } } as never
    saves++; throw new Error('Unexpected write')
  })
  const native = { resource: { kind: 'model' as const, key: 'sample', name: 'Sample' }, content: 'id: sample\nname: Sample\nmodel_id: example\n', revision: 'r', format: 'yaml' as const }
  const document: ConfigurationDocument = { resource: { id: 'sample', name: 'Sample', scope: 'user' }, content: native.content, revision: 'r', format: 'yaml', native: { document: native } }
  for (const field of ['http_headers', 'chat_options']) assert.throws(() => port.definition!('model', document, native.content + `${field}: '{"Authorization":"***"}'\n`), /无法恢复的遮蔽凭据/)
  assert.throws(() => port.definition!('model', { ...document, native: { document: { ...native, issues: [{ kind: 'model', code: 'unsupported', message: 'partial' }] } } }, native.content), /部分配置/)
  const source = { category: 'model' as const, name: 'Sample', toolType: 'icode', payload: { kind: 'native' as const, format: 'yaml', content: native.content } }
  await assert.rejects(port.applyDefinition!('model', { ...source, payload: { ...source.payload, content: native.content + 'api_key: "***"\n' } }), /密钥仍被遮蔽/)
  const draft = await port.applyDefinition!('model', { ...source, payload: { ...source.payload, content: native.content + 'metadata: {owner: source-only}\nfuture_runtime_option: true\n' } })
  assert.equal(parseModel(draft.content).metadata, undefined)
  assert.equal(parseModel(draft.content).future_runtime_option, true)
  assert.equal(parseModel(draft.content).id, 'sample')
  assert.equal(draft.revision, null)
  assert.equal(saves, 0)
})
