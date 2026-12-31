// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { attachDiagnosticTraceId, withDiagnosticId } from '../../../../framework/client/ui/src/contracts/browser-observation.js';
import { UiOperations } from '../../../domain/session-management/src/client/ui-operations.js'
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { caseTest } from '../../../../engineering/testing/flow-test.js';
import { waitFor } from '../../../../engineering/testing/async.js';
import type { EntryFact } from '../../../domain/team-collaboration/src/client/entry-measurement.js';
import type { TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js';
import { conditionAssessments } from '../../../domain/team-collaboration/src/client/ui/experience-applicability-model.js';
import { groupMaterialVersions, resultMaterialVersions } from '../../../domain/team-collaboration/src/client/ui/experience-materials.js';
import { formatExperienceError, LiveExperienceController } from '../../../domain/team-collaboration/src/client/ui/experience-live.js';
import { isTaskSessionAction } from '../../../domain/team-collaboration/src/client/task-session.js';
import { ContinuationOperation } from '../../../domain/team-collaboration/src/client/ui/experience-sessions.js';
import { ProjectRequestError, KnownWriteFailure } from '@icode-teams/plugin-sdk/ui/workspace';
import type { ProjectExperienceInput } from '@icode-teams/plugin-sdk/ui/workspace';
import { builtinTaskTypeVersions, defaultTaskTypes } from '../../../domain/team-collaboration/contracts/default-task-types.js';
import { observeBrowserReads, assertAntdOptions, launchTestBrowser, selectAntdOption, openAntdSelectDropdown, closeAntdSelectDropdown, waitForAntdOverlayHidden, waitForAntdSelectDropdownHidden, assertLocatorInnerText, assertLocatorInnerTextContains, assertLocatorCount, assertLocatorVisible, assertLocatorChecked, assertLocatorDisabled, assertLocatorEnabled, assertLocatorAttribute } from '../../../../engineering/testing/browser.js'
async function captureEntryFacts(page: import('playwright').Page) {
  const facts: EntryFact[] = [];
  await page.route('**/api/browser-session', async route => {
    assert.equal(route.request().method(), 'POST');
    await route.fulfill({
      headers: { 'set-cookie': 'entry_fixture=active; HttpOnly; Path=/api; SameSite=Strict' },
      json: { csrfToken: 'entry-fixture-token' },
    });
  });
  await page.route('**/api/observability/entry-facts', async route => {
    const request = route.request();
    assert.equal(request.method(), 'POST');
    assert.equal(await request.headerValue('x-icode-csrf'), 'entry-fixture-token');
    assert.match(await request.headerValue('cookie') ?? '', /(?:^|; *)entry_fixture=active(?:;|$)/);
    facts.push(request.postDataJSON());
    await route.fulfill({ json: { accepted: true } });
  });
  return facts;
}

const shots = mkdtempSync(join(tmpdir(), 'icode-task-experience-shots-'));
after(() => rmSync(shots, { recursive: true, force: true }));

caseTest('material grouping keeps document identity and result-scoped current links without merging equal names', {category:'unit',reason:'Exercises production projection selectors for a reused document; a current link in another node must never select the historical version here.'}, () => {
  const common={title:'prd.md',kind:'文件' as const,url:'',author:'alice',at:'now'}
  const materials=[
    {...common,id:'prd',version:1,links:[{nodeId:'a',submissionId:'result',current:false},{nodeId:'b',submissionId:'other',current:true}]},
    {...common,id:'prd',version:2,links:[{nodeId:'a',submissionId:'result',current:true}]},
    {...common,id:'independent',version:1,links:[{nodeId:'a',submissionId:'result',current:true}]},
  ]
  const selected=resultMaterialVersions(materials,'a','result')
  const groups=groupMaterialVersions(selected)
  assert.equal(groups.length,2)
  assert.deepEqual(groups[0].map(item=>item.version),[2,1])
  assert.deepEqual(groups[0].filter(item=>item.links?.some(link=>link.current)).map(item=>item.version),[2])
})

caseTest('task editing survives only its verified UI scope and rejects retired owners without restoring business projections', {
  category: 'unit', reason: 'Exercises the unsent editor lifetime independently from TaskKernel reads, including remount, actor/service/project/node isolation, stale callbacks and UI bundle retirement.',
}, async () => {
  const { openExperienceEditing } = await import('../../../domain/team-collaboration/src/client/ui/experience-edit-session.js');
  const lifetime = new AbortController(), firstMount = new AbortController();
  const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` };
  const context = (mount = new AbortController(), overrides = identity) => ({ state: { signal: lifetime.signal }, signal: mount.signal, regionInput: { requestIdentity: overrides }, setDirty() {} }) as unknown as Parameters<typeof openExperienceEditing>[0];
  const overlapOld = new AbortController(), overlapNew = new AbortController(), overlapInput = { ...input, project: { ...input.project, id: 'overlap' } };
  openExperienceEditing(context(overlapOld), overlapInput);
  const overlapping = openExperienceEditing(context(overlapNew), overlapInput);
  overlapOld.abort(); overlapping.draft('field', { text: 'replacement-owned' }, 'task', 'node'); overlapNew.abort();
  assert.equal(openExperienceEditing(context(), overlapInput).drafts('task', 'node').field.text, 'replacement-owned', 'an empty retired view cannot delete a newer editor owner');
  const first = openExperienceEditing(context(firstMount), input);
  first.draft('same-field', { text: 'unsubmitted private progress' }, 'task', 'node');
  first.rememberDialog('task', 'node', { dialog: 'progress', workflow: { id: 'ui-only', version: '1', title: 'unsent', taskTypes: [], description: '', nodes: [], edges: [] } });
  const parallel = openExperienceEditing(context(), input);
  assert.equal(parallel.dialog('task', 'node'), undefined, 'another live surface does not automatically open the active editor');
  parallel.rememberDialog('task', 'node', { dialog: '', workflow: { id: 'ui-only', version: '1', title: '', taskTypes: [], description: '', nodes: [], edges: [] } });
  firstMount.abort();
  const recovered = openExperienceEditing(context(), input);
  assert.equal(recovered.drafts('task', 'node')['same-field'].text, 'unsubmitted private progress');
  assert.equal(recovered.dialog('task', 'node')?.dialog, 'progress');
  assert.equal(openExperienceEditing(context(), input).dialog('task', 'node'), undefined, 'the recovered surface owns its reopened dialog');
  assert.deepEqual(recovered.drafts('task', 'another-node'), {}); assert.equal(recovered.dialog('task', 'another-node'), undefined);
  assert.deepEqual(recovered.drafts('another-task', 'node'), {});
  recovered.draft('same-field', { text: 'newer editor text' }, 'task', 'node');
  assert.throws(() => first.clearDraft('same-field'), /abort/i);
  assert.equal(recovered.drafts('task', 'node')['same-field'].text, 'newer editor text');
  assert.deepEqual(openExperienceEditing(context(new AbortController(), { ...identity, serviceBindingId: `sha256:${'b'.repeat(64)}` }), input).drafts('task', 'node'), {});
  assert.deepEqual(openExperienceEditing(context(new AbortController(), { ...identity, subject: 'bob' }), { ...input, actor: { id: 'bob', name: 'Bob' } }).drafts('task', 'node'), {});
  assert.deepEqual(openExperienceEditing(context(), { ...input, project: { ...input.project, id: 'another-project' } }).drafts('task', 'node'), {});
  assert.deepEqual(openExperienceEditing(context(), { ...input, access: 'public' }).drafts('task', 'node'), {});
  recovered.pause(); assert.throws(() => recovered.clearDraft('same-field'), /retired/i); recovered.resume();
  const targeted = new LiveExperienceController({ ...input, taskId: 'task', nodeId: 'node' }, async () => { throw new Error('draft editing must not call the service'); }, undefined, undefined, recovered);
  targeted.draft('unselected-node-field', { text: '并行节点未提交的交接内容' }, { taskId: 'task', nodeId: 'another-node' });
  assert.equal(recovered.drafts('task', 'another-node')['unselected-node-field'].text, '并行节点未提交的交接内容');
  assert.equal(recovered.drafts('task', 'node')['unselected-node-field'], undefined, 'card-local drafts must not inherit the selected node scope');
  lifetime.abort(); assert.throws(() => recovered.drafts('task', 'node'), /abort/i);
  const replacement = context(); replacement.state = { signal: new AbortController().signal } as NonNullable<typeof replacement.state>;
  assert.deepEqual(openExperienceEditing(replacement, input).drafts('task', 'node'), {}, 'a replaced UI bundle never inherits the retired editor lifetime');
});

caseTest('preview progress keeps its literal record separate from results and completion', { category: 'unit', reason: 'The same progress form is used by task and template previews; reporting must preserve actor identity, keep results and status unchanged, and reject public writes.' }, async () => {
  const { ExperienceController } = await import('../../../domain/team-collaboration/src/client/ui/experience-model.js');
  const controller = new ExperienceController('teams', false);
  const before = structuredClone(controller.getSnapshot().tasks[0].nodes[1]);
  const text = '报告阻塞：等待接口样例；原始正文继续保留。';
  controller.progress(input, 'T-901', 'frontend', text);
  const task = controller.getSnapshot().tasks[0], entry = task.events[0];
  assert.equal(entry.kind, '进展'); assert.equal(entry.text, text); assert.equal(entry.author, input.actor.id); assert.equal(entry.nodeId, 'frontend');
  assert.deepEqual(task.nodes[1].submissions, before.submissions); assert.equal(task.nodes[1].status, before.status); assert.equal(task.nodes[1].adopted, before.adopted);
  const snapshot = controller.getSnapshot();
  assert.throws(() => controller.progress({ ...input, access: 'public' }, 'T-901', 'frontend', '公开写入'), /只读/);
  assert.equal(controller.getSnapshot(), snapshot);
});

caseTest('returning from a filtered task list rehydrates the selected workspace node', {
  category: 'unit', reason: 'A list summary has no node details even when a previous task replica is cached.',
}, async () => {
  const f = fixture();
  let hide = false;
  const controller = new LiveExperienceController(input, async command => {
    if (hide && command.action === 'task.list') return { contractVersion: 1, tasks: [], hasMore: false, nextCursor: null };
    return f.call(command);
  });
  await controller.list();
  await controller.select('t', 'n');
  controller.updateInput({ ...input, page: 'tasks', taskId: undefined, nodeId: undefined });
  hide = true;
  await controller.list();
  assert.equal(controller.getSnapshot().tasks.length, 0);
  hide = false;
  const restored = controller.setListQuery({ query: 'Real' });
  assert.equal(controller.getSnapshot().loading, true);
  await restored;
  assert.equal(controller.getSnapshot().loading, false);
  assert.notEqual(controller.getSnapshot().taskReads?.t, 'ready');
  controller.updateInput({ ...input, page: 'workspace', taskId: 't', nodeId: 'n' });
  await controller.select('t', 'n');
  assert.equal(controller.getSnapshot().tasks[0]?.nodes[0]?.id, 'n');
  assert.equal(controller.getSnapshot().taskReads?.t, 'ready');
});

caseTest('live input updates preserve loaded task details and drafts within their original scope', { category: 'unit', reason: 'Checks the actual controller during retained region page changes; scope changes must require a new controller rather than reuse its transport.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController(input, f.call);
  await controller.list(); await controller.select('t', 'n'); controller.draft('alice:t:n', { text: '保留未提交内容' });
  const before = controller.getSnapshot(), count = f.calls.length;
  controller.updateInput({ ...input, page: 'tasks', taskId: undefined, nodeId: undefined });
  assert.equal(controller.getSnapshot(), before); assert.equal(controller.getSnapshot().drafts['alice:t:n'].text, '保留未提交内容');
  assert.equal(controller.view('t').task.taskId, 't'); assert.equal(f.calls.length, count);
  assert.throws(() => controller.updateInput({ ...input, project: { ...input.project, id: 'other' } }), /需要新的控制器/);
  assert.throws(() => controller.updateInput({ ...input, actor: { id: 'other', name: 'Other' } }), /需要新的控制器/);
  assert.throws(() => controller.updateInput({ ...input, access: 'public' }), /需要新的控制器/);
});

caseTest('global and project configuration share the project catalog and preserve scope, revisions and readonly access', {category:'unit',reason:'Chromium mounts both production entry points and the real project library; exercises publishing, defaults, scope switches and member permissions with controlled transport.',timeout:60000},async()=>{
  const {build}=await import('esbuild'),{mkdtemp,readFile,rm}=await import('node:fs/promises')
  const {newWorkflow}=await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js'),{validateSource}=await import('../../../domain/collaboration-workflow/src/shared/validate.js')
  const root=await mkdtemp(join(tmpdir(),'project-template-ui-')),file=join(root,'ui.js'),browser=await launchTestBrowser()
  const identity={contractVersion:1,subject:'member',serviceBindingId:'sha256:'+'a'.repeat(64)},calls:any[]=[]
  let manage=true
  const catalogs=new Map<string,any[]>()
  for(const projectId of ['project','other'])catalogs.set(projectId,['default','feature'].map((id,index)=>{
    const definition=newWorkflow(id);definition.title=projectId==='project'?['通用任务','需求交付'][index]:`其他项目 ${id}`
    const source=JSON.stringify(definition),validation=validateSource(source);if(!validation.valid)throw new Error('bad fixture')
    return {contractVersion:1,projectId,id,title:definition.title,isDefault:index===0,latestRevision:1,revision:1,deletedAt:null,manifestSha256:validation.manifest.manifestSha256,flow:{nodes:validation.manifest.nodes.map(node=>({id:node.id,title:node.title})),edges:validation.manifest.edges.map(edge=>({from:edge.from,to:edge.to,kind:edge.kind,...(edge.label?{label:edge.label}:{})}))},source,manifest:validation.manifest,updatedBy:'member',updatedAt:'2026-11-30T00:00:00Z'}
  }))
  try{
    await build({stdin:{contents:`import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountTaskConfigurationCenter,mountScopeTaskConfiguration} from './business/domain/team-collaboration/src/client/ui/task-configuration-center.tsx';import {mountProjectTemplateLibrary} from './business/domain/collaboration-workflow/src/client/ui/project-template-library.tsx';const identity=${JSON.stringify(identity)};const context={state:projectStateFixture(identity,'team','project'),regionInput:{requestIdentity:identity,projectId:'project',teamId:'team'},signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:value=>{window.dirty=value},regions:{mount:(element,request)=>{if(request.target!=='project.template-library')throw Error('wrong catalog');return mountProjectTemplateLibrary(element,{...request.context,regionInput:request.input})}},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};(location.search.includes('project-entry')?mountScopeTaskConfiguration:mountTaskConfigurationCenter)(document.getElementById('app'),context);`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:file,logLevel:'silent'})
    const page=await browser.newPage({viewport:{width:1300,height:900}});page.setDefaultTimeout(8000)
    await page.route('http://127.0.0.1/**',async route=>{
      const request=route.request()
      if(!request.url().includes('/api/'))return route.fulfill({contentType:'text/html',body:`<div id="app"></div><script>${await readFile(file,'utf8')}</script>`})
      const command=request.postDataJSON();calls.push(command)
      let result:any
      const projectId=command.projectId ?? command.scope?.projectId,templates=catalogs.get(projectId)!
      if(command.action==='definition.validate')result=validateSource(command.source)
      else if(command.action==='request-identity')result=identity
      else if(command.action==='project.list')result={contractVersion:1,projects:['project','other'].map(id=>({subject:'member',project:{projectId:id,teamId:'team',name:id==='project'?'当前项目':'其他项目'},permissions:{write:manage}}))}
      else if(command.action==='project.access.resolve')result={contractVersion:1,subject:'member',projectId,teamId:'team',access:'member',permissions:{read:true,manage}}
      else if(command.action==='task.configuration.effective')result={contractVersion:1,projectId,teamId:'team',model:'project-templates',templates,defaultTemplateId:templates.find(item=>item.isDefault)?.id,permissions:{manage},entries:[]}
      else if(command.action==='project.template.list')result={contractVersion:1,projectId,templates,permissions:{manage}}
      else if(command.action==='project.template.read')result=templates.find(item=>item.id===command.templateId)
      else if(command.action==='project.template.set-default'){for(const item of templates)item.isDefault=item.id===command.templateId;result=templates.find(item=>item.isDefault)}
      else if(command.action==='project.template.publish'){
        const validation=validateSource(command.source);if(!validation.valid)throw new Error('bad publication')
        const item=templates.find(item=>item.id===validation.manifest.id);assert.equal(command.expectedRevision,item.revision)
        Object.assign(item,{title:validation.manifest.title,source:command.source,manifest:validation.manifest,manifestSha256:validation.manifest.manifestSha256,revision:item.revision+1,latestRevision:item.revision+1});result=item
      }else throw new Error(`unexpected action ${command.action}`)
      await route.fulfill({json:{result}})
    })
    await page.goto('http://127.0.0.1/')
    await page.getByRole('button',{name:'通用任务',exact:true}).waitFor()
    assert.equal(await page.getByRole('article').filter({has:page.getByRole('button',{name:'需求交付',exact:true})}).getByText('任务分析',{exact:true}).count(),1)
    assert.equal(await page.getByRole('button',{name:'管理任务类型'}).count(),0)
    assert.equal(calls.some(command=>command.action.startsWith('shared.')||command.action.startsWith('task.configuration.type.')),false)
    await page.getByRole('article').filter({has:page.getByRole('button',{name:'需求交付',exact:true})}).getByRole('button',{name:'设为默认',exact:true}).click()
    await page.getByRole('article').filter({has:page.getByRole('button',{name:'需求交付',exact:true})}).getByText('默认',{exact:true}).waitFor()
    await page.getByRole('button',{name:'需求交付',exact:true}).click()
    const source=JSON.parse(await page.getByRole('textbox',{name:'模板定义'}).inputValue());source.title='需求交付新版'
    await page.getByRole('textbox',{name:'模板定义'}).fill(JSON.stringify(source))
    await page.getByRole('textbox',{name:'作业要求',exact:true}).fill('沿用项目要求并核对验收结果')
    await page.getByRole('button',{name:'Close',exact:true}).click()
    await page.getByText('放弃未发布修改？',{exact:true}).waitFor()
    await page.getByRole('button',{name:'继续编辑',exact:true}).click()
    try{await page.getByRole('button',{name:'发布模板',exact:true}).click()}catch(cause){throw new Error(await page.locator('body').innerText(),{cause})}
    await page.getByRole('button',{name:'需求交付新版',exact:true}).waitFor()
    await page.goto('http://127.0.0.1/?project-entry')
    await page.getByRole('button',{name:'需求交付新版',exact:true}).waitFor()
    assert.equal(await page.getByRole('article').filter({has:page.getByRole('button',{name:'需求交付新版',exact:true})}).getByText('默认',{exact:true}).count(),1)
    await page.goto('http://127.0.0.1/')
    await selectAntdOption(page,'模板所属项目','其他项目')
    await page.getByRole('button',{name:'其他项目 default',exact:true}).waitFor()
    assert.equal(await page.getByRole('button',{name:'需求交付新版',exact:true}).count(),0)
    assert.equal(catalogs.get('other')![1].title,'其他项目 feature')
    manage=false;await page.goto('http://127.0.0.1/?project-entry')
    await page.getByRole('button',{name:'需求交付新版',exact:true}).click()
    assert.equal(await page.getByRole('textbox',{name:'模板定义'}).count(),0)
    assert.equal(await page.getByRole('button',{name:'发布模板',exact:true}).count(),0)
    assert.equal(await page.getByRole('button',{name:'新建模板',exact:true}).count(),0)
    assert.equal(calls.filter(command=>command.action==='project.template.publish').length,1)
    assert.equal(catalogs.get('project')![1].manifest.standards.find((item:any)=>item.id===catalogs.get('project')![1].manifest.nodes[0].standard.id&&item.version===catalogs.get('project')![1].manifest.nodes[0].standard.version).guidance[0],'沿用项目要求并核对验收结果')
  }finally{await browser.close();await rm(root,{recursive:true,force:true})}
})

const input: ProjectExperienceInput = { schema: 'project-experience-v1', project: { id: 'p', name: 'Project', description: '', teamId: 'team', teamName: 'Team', repository: '', repositoryUrl: '', ownerId: 'alice', isPublic: false, localPath: '/project' }, actor: { id: 'alice', name: 'Alice' }, members: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }], access: 'owner', page: 'workspace', scene: 'normal', taskId: 't' };
function listedTask(view: TaskView, resultCount = 0): import('../../../domain/team-collaboration/contracts/task-kernel.js').TaskListItem {
  const required = view.nodes.filter(node => node.active && node.required);
  return { ...view.task, readSequence: view.readSequence, summary: { activeRequiredNodeCount: required.length, completedRequiredNodeCount: required.filter(node => node.round.state === 'completed').length, notApplicableRequiredNodeCount: required.filter(node => node.round.state === 'not-applicable').length, resultCount } };
}
function fixture() {
  const view = { contractVersion: 1, subject: 'alice', access: 'member', task: { projectId: 'p', taskId: 't', displayKey: 'T-1', title: 'Real task', purpose: 'ordinary', typeKey: 'default', typeName: '普通任务', templateRef: null, ownerId: 'alice', revision: 1, requirementRevision: 1, flowRevision: 1, policyRevision: 1, cycle: 1, status: 'in-progress', started: true, activeDecisionId: null, createdBy: 'alice', createdAt: 'now', updatedAt: 'now' }, nodes: [{ nodeId: 'n', title: 'Node', ownerId: 'alice', required: true, active: true, revision: 1, round: { roundId: 'r', roundNo: 1, cycle: 1, state: 'in-progress', decisionId: null as string | null, applicabilityDecisionId: null as string | null } }], requirement: { revision: 1, goal: 'Goal', scope: 'Scope', completionCriteria: 'Evidence', reason: 'Initial' }, flow: { revision: 1, nodes: [{ nodeId: 'n', title: 'Node', required: true, ownerId: 'alice', impact: 'keep', join: 'all', instructions: 'Do work', inputs: 'Input', outputs: 'Result', completion: 'Verify', confirmation: 'Owner' }], edges: [], reason: 'Initial' }, policy: { revision: 1 }, snapshotCursor: 'one', readSequence: 1 };
  const decisions = new Map<string, Record<string, unknown>>();
  const sources: Record<string, unknown>[] = [];
  const calls: Record<string, unknown>[] = [];
  let writeError: Error | undefined, operationId = '';
  let releaseWrite: (() => void) | undefined;
  let hold = false;
  const call = async (command: Record<string, unknown>): Promise<unknown> => {
    calls.push(structuredClone(command)); const commandInput = command.input as Record<string, unknown>;
    if (command.action === 'project.blueprint.get') return { contractVersion: 1, subject: view.subject, projectId: 'p', blueprint: null, permissions: { read: true, publish: true } };
    if (command.action === 'task.configuration.effective') return { contractVersion: 1, projectId: 'p', model:'project-templates', defaultTemplateId:'default', projectRevision: 0, entries: [{ typeId: 'default', name: '普通任务', template: { id: 'builtin.task.default', version: '1.0.0', manifestSha256: 'a'.repeat(64) }, templateTitle: '直接处理' }] };
    if (command.action === 'task.list') return { contractVersion: 1, tasks: [listedTask(view as unknown as TaskView)], hasMore: false, nextCursor: null };
    if (command.action === 'task.overview.summary') return { contractVersion: 1, total: 1, byStatus: { inProgress: 1, notStarted: 0, completed: 0, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } };
    if (command.action === 'task.view.get') return { ...structuredClone(view), summary: listedTask(view as unknown as TaskView).summary };
    if (command.action === 'node.context.get') return { contractVersion: 1, subject: view.subject, task: view.task, flow: view.flow, node: view.nodes.find(node => node.nodeId === (command.scope as Record<string, unknown>).nodeId), access: view.access, templateNode: { templateRef: (view.task as unknown as TaskView['task']).templateRef, node: { id: (view.task as unknown as TaskView['task']).templateRef?.nodeMapping.find(item => item.nodeId === (command.scope as Record<string, unknown>).nodeId)?.templateNodeId, standard: { id: 'pinned-standard', version: '1.0.0' }, inputs: {}, configuration: {} }, standard: { id: 'pinned-standard', version: '1.0.0', purpose: '固定标准用途', guidance: ['固定要求与采用依据'], completion: ['核对实际成果'], confirmation: ['业务确认'], inputs: {}, outputs: {} } } };
    if (command.action === 'task.decision.get') { const decision = decisions.get(String(commandInput.decisionId)); if (!decision) throw new Error('fixture decision missing'); return { decision }; }
    if (command.action === 'task.source.list') return { sources, hasMore: false };
    if (command.action === 'task.source.get') return { contractVersion: 1, source: sources.find(source => source.linkId === commandInput.linkId) };
    if (command.action === 'task.sync-source.get') return { contractVersion: 1, source: { sourceRef: { provider: 'github', instance: 'https://api.github.com', repositoryId: '1', kind: 'issue', number: 7 }, digest: 'a'.repeat(64), externalVersion: '2026-01-01', evidence: { title: 'Issue', state: 'closed', url: 'https://github.com/a/b/issues/7', ...(commandInput.includeBody ? { text: 'Full issue body' } : {}) } } };
    if (command.action === 'content.list') return { content: [], hasMore: false };
    if (command.action === 'task.requests.list') return { items: [], hasMore: false };
    if (command.action === 'task.session.list') return { sessions: [], hasMore: false, nextCursor: null };
    if (command.action === 'task.changes.list') return { contractVersion: 1, subject: view.subject, access: view.access, changes: [], readSequence: view.readSequence, nextCursor: 'all-seen', hasMore: false };
    if (command.action === 'operation.get') return { contractVersion: 1, operationId: commandInput.operationId, state: 'committed', changeSequence: 8 };
    operationId = String(command.operationId);
    if (hold) await new Promise<void>(resolve => { releaseWrite = resolve; });
    if (writeError) throw writeError;
    const target = view.nodes.find(node => node.nodeId === (command.scope as Record<string, unknown>)?.nodeId) ?? view.nodes[0];
    if (command.action === 'node.assign') target.ownerId = String(commandInput.ownerId); view.task.revision++; target.revision++; view.snapshotCursor = 'snapshot-after-write';
    return { contractVersion: 1, operationId, state: 'committed', changeSequence: 8 };
  };
  return { view, sources, decisions, calls, call, fail: (error: Error) => { writeError = error; }, hold: () => { hold = true; }, release: () => releaseWrite?.() };
}
caseTest('task detail collections load concurrently and node selection stays within the loaded projection', { category: 'unit', reason: 'Reproduces network waterfalls and repeated full reads on graph selection while checking independent read overlap, atomic publication and fresh reads when changing tasks.' }, async () => {
  const f = fixture();
  f.view.nodes.push({ ...structuredClone(f.view.nodes[0]), nodeId: 'second', title: 'Second', round: { ...f.view.nodes[0].round, roundId: 'second-round' } });
  f.view.flow.nodes.push({ ...f.view.flow.nodes[0], nodeId: 'second', title: 'Second' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Set<string>();
  const controller = new LiveExperienceController(input, async command => {
    const action = String(command.action);
    if (['content.list', 'task.requests.list', 'task.source.list'].includes(action)) {
      started.add(action === 'content.list' ? `${action}:${(command.input as { kind: string }).kind}` : action);
      await gate;
    }
    return f.call(command);
  });
  await controller.list();
  const pending = controller.select('t', 'n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...started].sort(), ['content.list:progress', 'content.list:result', 'task.requests.list', 'task.source.list']);
  assert.equal(controller.getSnapshot().taskReads?.t, 'loading');
  assert.equal(controller.getSnapshot().tasks[0].nodes.length, 0, 'do not publish incomplete details as ready');
  release(); await pending;
  const count = f.calls.length;
  for (const nodeId of ['second', 'n', 'second']) {
    await controller.select('t', nodeId);
    assert.equal(controller.getSnapshot().selectedNode, nodeId);
    assert.equal(controller.getSnapshot().tasks[0].nodes.find(node => node.id === nodeId)?.title, nodeId === 'n' ? 'Node' : 'Second');
  }
  assert.equal(f.calls.length, count, 'local node selection must not reread the whole graph');
  controller.change(state => { state.selectedTask = 'another-task'; });
  await controller.select('t', 'n');
  assert.ok(f.calls.length > count, 'returning from another task still refreshes its authoritative state');
});

caseTest('failed task collection reads remain explicit and selection retries the snapshot', { category: 'unit', reason: 'Parallel detail fetching must never convert a rejected collection into a partial ready graph or let node selection skip a failed refresh.' }, async () => {
  const f = fixture(); let fail = false;
  const controller = new LiveExperienceController(input, async command => {
    if (fail && command.action === 'task.source.list') throw new Error('source access rejected');
    return f.call(command);
  });
  await controller.list(); await controller.select('t', 'n');
  fail = true;
  await assert.rejects(controller.refresh('t'), /source access rejected/);
  assert.equal(controller.getSnapshot().taskReads?.t, 'error');
  await assert.rejects(controller.select('t', 'n'), /source access rejected/);
  fail = false; await controller.select('t', 'n');
  assert.equal(controller.getSnapshot().taskReads?.t, 'ready');
});

caseTest('retired task reads cannot clear the selected task error or replace its access', { category: 'unit', reason: 'A slow graph load may finish after navigation; its task projection can update without owning the active task error or permissions.' }, async () => {
  const f = fixture(); let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.source.list') await gate;
    return f.call(command);
  });
  await controller.list(); const pending = controller.select('t', 'n');
  await new Promise(resolve => setImmediate(resolve));
  controller.change(state => { state.selectedTask = 'other'; state.selectedNode = 'other-node'; state.error = 'current task failed'; state.access = 'public'; });
  release(); await pending;
  assert.equal(controller.getSnapshot().selectedTask, 'other');
  assert.equal(controller.getSnapshot().selectedNode, 'other-node');
  assert.equal(controller.getSnapshot().error, 'current task failed');
  assert.equal(controller.getSnapshot().access, 'public');
  assert.equal(controller.getSnapshot().taskReads?.t, 'ready');
});

caseTest('retired task polling failures cannot replace the newly selected task error', { category: 'unit', reason: 'A focus-triggered changes request owns only the task selected when it began, including rejected replies after navigation.' }, async () => {
  const f = fixture(); let reject!: (error: Error) => void, wake!: () => void;
  const gate = new Promise<never>((_resolve, fail) => { reject = fail; });
  const controller = new LiveExperienceController(input, async command => command.action === 'task.changes.list' ? gate : f.call(command));
  await controller.list(); await controller.select('t', 'n');
  const stop = controller.start({ hidden: () => false, listen: callback => { wake = callback; return () => {}; } });
  try {
    const pending = wake();
    controller.change(state => { state.selectedTask = 'other'; state.error = 'new task failure'; });
    reject(new Error('old poll failure')); await pending;
    assert.equal(controller.getSnapshot().error, 'new task failure');
  } finally { stop(); }
});

caseTest('type changes update list filters and stale list replies cannot replace a newer detail classification', { category: 'unit', reason: 'A list request can finish after a committed type change; both the displayed name and filter key must retain the newer task revision.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController(input, f.call);
  await controller.list(); await controller.select('t');
  const oldTask = listedTask(f.view as unknown as TaskView);
  let release!: () => void, reached!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { reached = resolve; });
  const call = controller.call;
  (controller as { call: typeof call }).call = async command => {
    if (command.action === 'task.list') { reached(); await waiting; return { contractVersion: 1, tasks: [oldTask], hasMore: false }; }
    if (command.action === 'task.type.change') { f.calls.push(command); f.view.task.typeKey = 'bug'; f.view.task.typeName = '问题修复'; f.view.task.revision++; return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: 2 }; }
    return call(command);
  };
  const pendingList = controller.list(); await started;
  await controller.changeType('t', 'bug'); release(); await pendingList;
  assert.equal(controller.getSnapshot().tasks[0].typeKey, 'bug');
  assert.equal(controller.getSnapshot().tasks[0].type, '问题修复');
  const write = f.calls.find(command => command.action === 'task.type.change')!;
  assert.deepEqual(write.scope, { projectId: 'p', taskId: 't' });
  assert.equal(Object.hasOwn(write.input as object, 'defaultTemplate'), false);
});

caseTest('external task type change waits for a snapshot covering the change during a concurrent read', {
  category: 'unit', reason: 'An iCode write can commit between a browser detail read and its change poll. The browser must refresh to the observed commit without losing the change cursor.',
}, async () => {
  const f = fixture(), typed = f.view as unknown as TaskView;
  let holdRead = false, release!: () => void, started!: () => void, polled!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const observed = new Promise<void>(resolve => { polled = resolve; });
  const cursors: string[] = [];
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.view.get' && holdRead) {
      holdRead = false;
      const snapshot = structuredClone(await f.call(command));
      started();
      await waiting;
      return snapshot;
    }
    if (command.action === 'task.changes.list') {
      const cursor = String((command.input as { cursor: string }).cursor);
      cursors.push(cursor);
      polled();
      return { contractVersion: 1, subject: 'alice', access: 'member', readSequence: 2,
        changes: cursor === 'one' ? [{ sequence: 2, kind: 'task.type.change', reference: { taskId: 't', requiresFullView: true } }] : [],
        nextCursor: 'two', hasMore: false };
    }
    return f.call(command);
  });
  await controller.select('t', 'n');
  holdRead = true;
  const earlierRead = controller.refresh('t');
  await entered;
  typed.task = { ...typed.task, typeKey: 'bug', typeName: '问题修复', revision: 2, policyRevision: 2 };
  typed.policy = { ...typed.policy, revision: 2 };
  typed.readSequence = 2;
  const poll = controller.poll();
  await observed;
  release();
  await Promise.all([earlierRead, poll]);
  assert.equal(controller.view('t').task.revision, 2);
  assert.equal(controller.getSnapshot().tasks[0].type, '问题修复');
  assert.equal(controller.getSnapshot().selectedNode, 'n');
  await controller.poll();
  assert.deepEqual(cursors, ['one', 'two']);
});

caseTest('task type dialog keeps the flow by default and previews explicit template retirement before one atomic write', { category: 'unit', reason: 'Chromium drives the actual task menu, type dialog, default choice, impact confirmation, directed write and cross-device refresh against controlled transport; PostgreSQL flows separately verify authority and atomicity.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-type-ui-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser();
  const f = fixture(), typed = f.view as unknown as TaskView, base = f.call;
  const names: Record<string, string> = { default: '普通任务', bug: '问题修复', feature: '功能开发' };
  const configuration = (typeKey: string) => ({ projectRevision: 0, source: 'builtin', typeRevision: 1, template: { id: `template.${typeKey}`, version: '1.0.0', manifestSha256: 'a'.repeat(64) } });
  const creationTemplate: NonNullable<TaskView['task']['templateRef']> = { kind: 'shared', ...configuration('default').template, nodeMapping: [{ templateNodeId: 'source', nodeId: 'n' }] };
  const adoptedTemplate = (typeKey: string) => ({ kind: 'shared' as const, ...configuration(typeKey).template, nodeMapping: [{ templateNodeId: 'source', nodeId: 'new' }] });
  typed.task.templateRef = structuredClone(creationTemplate);
  let wrongNodeTemplate = false, observedSequence=typed.readSequence;
  f.call = async command => {
    const body = command.input as Record<string, unknown>;
    if(command.action==='task.changes.list'){
      const changes=typed.readSequence>observedSequence?[{sequence:typed.readSequence,kind:'task.type.change',reference:{taskId:'t',requiresFullView:true}}]:[];
      observedSequence=typed.readSequence;return{contractVersion:1,subject:'alice',access:typed.access,readSequence:typed.readSequence,changes,nextCursor:'type-changes-'+typed.readSequence,hasMore:false};
    }

    if (command.action === 'project.blueprint.get') return { contractVersion: 1, subject: 'alice', projectId: 'p', blueprint: null, permissions: { read: true, publish: true } };
    if (command.action === 'task.configuration.effective') return { contractVersion:1,model:'project-templates',defaultTemplateId:'default',projectId:'p',entries: Object.entries(names).map(([typeId, name]) => ({ typeId, name, template: configuration(typeId).template })) };
    if (command.action === 'task.material.list') return { materials: [{ materialId:'kept-material',version:1,name:'保留的原节点材料',kind:'url',state:'published',createdBy:'alice',createdAt:'now',url:'https://example.org/kept-material' }], links: [{ linkId:'kept-link',materialId:'kept-material',version:1,nodeId:'n',roundId:'r',resultId:'kept-result',resultVersion:1,current:true,createdBy:'alice',createdAt:'now' }], hasMore: false };
    if (command.action === 'task.relation.list') return { relations: [{ relatedTaskId: 'other', title: '另一个关联的超长任务'.repeat(20), status: 'active' }], hasMore: false };
    if (command.action === 'node.context.get' && (command.scope as { nodeId: string }).nodeId === 'new') {
      const context = await base(command) as import('../../../domain/team-collaboration/contracts/task-kernel.js').TaskNodeContext;
      return { ...context, templateNode: { ...context.templateNode!, node: { ...context.templateNode!.node, id: 'source' }, templateRef: wrongNodeTemplate ? creationTemplate : typed.flow.templateRef, standard: { ...context.templateNode!.standard, guidance: ['采用后固定要求与采用依据'] } } };
    }
    if (command.action === 'task.type.preview') {
      f.calls.push(command);
      const typeKey = String(body.typeKey);
      return { contractVersion: 1, subject: 'alice', access: 'member', taskId: 't', taskRevision: typed.task.revision, typeKey, typeName: names[typeKey], configuration: configuration(typeKey), defaultTemplate: { expectedNodes: typed.nodes.map(node => ({ nodeId: node.nodeId, nodeRevision: node.revision, roundId: node.round.roundId })), expectedChangeSequence: typed.readSequence }, hasExecutionRecords: true, retiringNodes: typed.nodes, flow: { nodes: [{ nodeId: 'new', title: 'Configured replacement', required: true, ownerId: 'alice', impact: 'keep' }], edges: [] }, templateRef: adoptedTemplate(typeKey) };
    }
    if (command.action === 'task.type.change') {
      f.calls.push(structuredClone(command));
      typed.task.typeKey = String(body.typeKey); typed.task.typeName = names[String(body.typeKey)]; typed.task.revision++; typed.task.policyRevision++; typed.policy.revision=typed.task.policyRevision; typed.readSequence++; typed.snapshotCursor = `cursor-${typed.readSequence}`;
      if (body.defaultTemplate) { typed.task.flowRevision++; typed.flow = { revision: typed.task.flowRevision, reason: 'Explicit adoption', templateRef: adoptedTemplate(String(body.typeKey)), nodes: [{ nodeId: 'new', title: 'Configured replacement', required: true, ownerId: 'alice', impact: 'keep', join: 'all' }], edges: [] }; typed.nodes = [{ nodeId: 'new', title: 'Configured replacement', ownerId: 'alice', required: true, active: true, revision: 1, round: { roundId: 'new-round', roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null } }]; }
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: typed.readSequence, data: { task: typed.task, reference: { requiresFullView: true } } };
    }
    return base(command);
  };
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const abort=new AbortController();window.intents=[];mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'type-ui-test',signal:abort.signal,regionInput:{...${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},nodeId:new URLSearchParams(location.search).get('node')||'n'},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:value=>window.intents.push(value)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43218/**', async route => {
      if (route.request().method() === 'POST') { await route.fulfill({ json: { result: await f.call(route.request().postDataJSON()) } }); return; }
      await route.fulfill({ contentType: 'text/html', body: '<div id="app" style="height:100vh"></div>' });
    });
    await page.goto('http://127.0.0.1:43218/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '任务更多操作', exact: true }).click(); await page.getByRole('menuitem', { name: '修改任务类型', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: '修改任务类型' });
    const templateChoice = dialog.getByRole('checkbox', { name: '同时应用此类型的默认任务模板' });
    assert.equal(await templateChoice.isChecked(), false);
    await dialog.getByRole('combobox', { name: '任务类型' }).click(); await page.getByTitle('问题修复', { exact: true }).last().click();
    await dialog.getByRole('button', { name: '保存类型变更', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    await page.getByText('任务类型已修改，当前流程保持不变。', { exact: true }).waitFor();
    assert.equal(f.calls.filter(command => command.action === 'task.type.change').length, 1);
    assert.equal(Object.hasOwn(f.calls.find(command => command.action === 'task.type.change')!.input as object, 'defaultTemplate'), false);
    assert.equal(typed.nodes[0].nodeId, 'n'); assert.equal(typed.task.taskId, 't');
    await page.getByRole('button', { name: '完整要求 ↗', exact: true }).click(); await page.getByRole('dialog').getByText('固定要求与采用依据', { exact: true }).waitFor(); await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '任务更多操作', exact: true }).click(); await page.getByRole('menuitem', { name: '修改任务类型', exact: true }).click();
    dialog = page.getByRole('dialog', { name: '修改任务类型' });
    assert.equal(await dialog.getByRole('checkbox', { name: '同时应用此类型的默认任务模板' }).isChecked(), false);
    await dialog.getByRole('combobox', { name: '任务类型' }).click(); await page.getByTitle('功能开发', { exact: true }).last().click();
    await dialog.getByRole('checkbox', { name: '同时应用此类型的默认任务模板' }).check(); await dialog.getByText('停用现有节点', { exact: true }).waitFor();
    assert.equal(await dialog.getByRole('button', { name: '保存类型变更', exact: true }).isDisabled(), true);
    await dialog.getByText('Configured replacement', { exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 1);
    await waitForAntdSelectDropdownHidden(page);
    if (process.env.ICODE_TASK_TYPE_ARTIFACT_DIR) await page.screenshot({ path: join(process.env.ICODE_TASK_TYPE_ARTIFACT_DIR, 'type-change.png'), fullPage: true });
    await dialog.getByRole('checkbox', { name: /确认停用现有节点/ }).check(); await dialog.getByRole('button', { name: '保存类型变更', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    const writes = f.calls.filter(command => command.action === 'task.type.change');
    assert.equal(writes.length, 2); assert.equal((writes[1].input as { defaultTemplate: { confirmRetirement: boolean } }).defaultTemplate.confirmRetirement, true);
    assert.equal(typed.task.taskId, 't'); assert.equal(typed.task.typeKey, 'feature'); assert.equal(typed.nodes[0].title, 'Configured replacement');
    assert.deepEqual(typed.task.templateRef, creationTemplate, 'creation provenance remains immutable after adopting the new flow');
    const navigatedToNew = await page.evaluate(() => (window as unknown as { intents: Array<{type:string;nodeId?:string}> }).intents.some(intent => intent.type === 'experience.navigate' && intent.nodeId === 'new'));
    await page.goto('http://127.0.0.1:43218/?node=new'); await page.addScriptTag({content:await readFile(file,'utf8')});
    await page.getByRole('button', { name: '完整要求 ↗', exact: true }).click(); await page.getByRole('dialog').getByText('采用后固定要求与采用依据', { exact: true }).waitFor(); await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    wrongNodeTemplate = true; await page.reload(); await page.addScriptTag({content:await readFile(file,'utf8')});
    await page.getByText('固定节点标准与当前任务依据不一致', { exact: true }).waitFor();
    assert.equal(await page.getByText('采用后固定要求与采用依据', { exact: true }).count(), 0, 'a stale creation template cannot be accepted for the adopted node');
    wrongNodeTemplate = false; await page.reload(); await page.addScriptTag({content:await readFile(file,'utf8')});
    await page.getByRole('button', { name: '完整要求 ↗', exact: true }).click(); await page.getByRole('dialog').getByText('采用后固定要求与采用依据', { exact: true }).waitFor(); await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('button',{name:'任务更多操作',exact:true}).waitFor();await page.getByRole('tab',{name:'详情',exact:true}).click();
    const materialsRegion = page.getByRole('region', { name: '最新材料与关联' });
    assert.equal(await page.getByRole('region', { name: '任务属性' }).evaluate(root => Array.from(root.querySelectorAll('div')).some(row => Array.from(row.childNodes).some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim() === '0'))), false);
    const remove = materialsRegion.getByRole('button', { name: /^移\s*除$/ });
    await remove.click({ trial: true });
    assert.equal(await remove.evaluate(button => button.getBoundingClientRect().right <= button.closest('section')!.getBoundingClientRect().right), true);
    await materialsRegion.getByText('保留的原节点材料',{exact:true}).waitFor();await materialsRegion.getByText('历史节点',{exact:true}).waitFor();
    assert.equal(f.calls.some(command=>String(command.action).startsWith('task.material.')&&command.action!=='task.material.list'),false);
    typed.task.typeKey = 'bug'; typed.task.typeName = '问题修复'; typed.task.revision++; typed.readSequence++;
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('combobox', { name: '按类型筛选' }).click(); await page.getByTitle('问题修复', { exact: true }).last().click();
    await page.getByRole('button', { name: /Real task/ }).waitFor();
    assert.equal(await page.getByRole('button', { name: /Real task/ }).count(), 1);
    await page.getByRole('combobox', { name: '按类型筛选' }).click(); await page.getByTitle('功能开发', { exact: true }).last().click();
    assert.equal(await page.getByRole('button', { name: /Real task/ }).count(), 0);
    assert.equal(navigatedToNew, true);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.equal(f.calls.some(command => command.action === 'task.create'), false);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('fixed node standards distinguish current adoption, retired provenance and unmapped custom nodes', { category: 'unit', reason: 'The production component consumes the fixed node-context contract across adoption and retirement, rejects mismatched scope, mapping, standard and flow basis, and never reads member-only context for a public view.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'fixed-node-standard-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser();
  const reference = (id: string, nodeId: string): NonNullable<TaskView['task']['templateRef']> => ({ kind: 'shared', id, version: '1.0.0', manifestSha256: 'a'.repeat(64), nodeMapping: [{ nodeId, templateNodeId: 'source' }] });
  const creation = reference('creation', 'original'), adopted = reference('adopted', 'current');
  const baseline = fixture().view as unknown as TaskView;
  const view: TaskView = { ...baseline, task: { ...baseline.task, templateRef: creation, flowRevision: 2 }, flow: { ...baseline.flow, revision: 2, templateRef: adopted } };
  const context = (nodeId: string, active: boolean, pinned: TaskView['task']['templateRef']) => ({ contractVersion: 1, subject: 'alice', access: 'member', task: view.task, flow: view.flow, node: { ...baseline.nodes[0], nodeId, active }, templateNode: pinned ? { templateRef: pinned, node: { id: 'source', standard: { id: 'fixed', version: '1.0.0' }, inputs: {}, configuration: { internalConfiguration: true } }, standard: { id: 'fixed', version: '1.0.0', purpose: 'Selected node fixed standard', guidance: ['Pinned guidance'], completion: [], confirmation: [], inputs: { internalInputKey: { type: 'string', required: true, description: '可读输入说明' } }, outputs: { internalOutputKey: { type: 'object', required: true, description: '可读交付说明' } } } } : null });
  try {
    await build({ stdin: { contents: `import {createRoot} from 'react-dom/client';import {LiveTemplateStandard} from './business/domain/team-collaboration/src/client/ui/experience-template.tsx';const root=createRoot(document.getElementById('app'));window.renderCase=data=>{window.reads=[];const controller={input:${JSON.stringify(input)},view:()=>data.view,call:async command=>{window.reads.push(command);return data.context}};root.render(<div data-standard-case={data.name}><LiveTemplateStandard key={data.name} controller={controller} taskId="t" nodeId={data.nodeId}/></div>)};`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: file, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    await page.route('http://127.0.0.1:43243/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }));
    await page.goto('http://127.0.0.1:43243/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    let serial = 0;
    const render = async (nodeId: string, reply: unknown, projection = view, expectedReads = 1) => { const name = String(++serial); await page.evaluate((data: unknown) => (window as unknown as { renderCase(data: unknown): void }).renderCase(data), { name, nodeId, context: reply, view: projection } as unknown); await page.waitForFunction(({ name, expectedReads }) => document.querySelector('[data-standard-case]')?.getAttribute('data-standard-case') === name && (window as unknown as { reads: unknown[] }).reads.length === expectedReads && !document.body.textContent?.includes('读取固定节点标准'), { name, expectedReads }); };
    const guidance = page.getByText('Pinned guidance', { exact: true }), mismatch = page.getByText('固定节点标准与当前任务依据不一致', { exact: true });
    const originalView = { ...view, task: { ...view.task, flowRevision: 1 }, flow: { ...view.flow, revision: 1, templateRef: undefined } };
    await render('original', { ...context('original', true, creation), task: originalView.task, flow: originalView.flow }, originalView); await guidance.waitFor();
    await render('current', context('current', true, adopted)); await guidance.waitFor();
    await page.getByText('可读输入说明', { exact: true }).waitFor(); await page.getByText('可读交付说明', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /fixed@1\.0\.0|internalInputKey|internalOutputKey|internalConfiguration|Selected node fixed standard|manifestSha256/);
    const details = page.getByRole('button', { name: '标准与依据详情', exact: true });
    assert.equal(await details.getAttribute('aria-expanded'), 'false'); await details.click();
    await page.getByText('fixed@1.0.0', { exact: true }).waitFor();
    await assertLocatorInnerText(page.locator('body'), /internalInputKey/); await assertLocatorInnerText(page.locator('body'), /internalConfiguration/);
    const raw = await page.locator('pre').allTextContents();
    assert.deepEqual(JSON.parse(raw[0]), adopted); assert.equal(JSON.parse(raw[1]).guidance[0], 'Pinned guidance'); assert.deepEqual(JSON.parse(raw[3]), { internalConfiguration: true });
    await details.click(); await page.getByText('fixed@1.0.0', { exact: true }).waitFor({ state: 'hidden' });
    const duplicateView = { ...view, flow: { ...view.flow, nodes: view.flow.nodes.map(node => ({ ...node, nodeId: 'current', instructions: 'Pinned guidance', outputs: '可读交付说明' })) } };
    await render('current', { ...context('current', true, adopted), flow: duplicateView.flow }, duplicateView);
    assert.equal(await guidance.count(), 0, 'requirements already rendered by the main node card are not repeated');
    assert.equal(await page.getByText('可读交付说明', { exact: true }).count(), 0);
    const firstAdoption = { ...view, task: { ...view.task, templateRef: null } };
    await render('current', { ...context('current', true, adopted), task: firstAdoption.task }, firstAdoption); await guidance.waitFor();
    await render('original', context('original', false, creation)); await guidance.waitFor();
    await render('previous', context('previous', false, reference('intermediate-adoption', 'previous'))); await guidance.waitFor();
    await render('custom', context('custom', true, null));
    await page.waitForFunction(() => (window as unknown as { reads: unknown[] }).reads.length === 1 && !document.body.textContent?.includes('读取固定节点标准'));
    assert.equal(await guidance.count(), 0); assert.equal(await mismatch.count(), 0);
    const noTemplate = { ...originalView, task: { ...originalView.task, templateRef: null } };
    await render('custom', context('custom', true, null), noTemplate, 0);
    await page.waitForFunction(() => !document.body.textContent?.includes('Pinned guidance'));
    assert.equal(await page.evaluate(() => (window as unknown as { reads: unknown[] }).reads.length), 0);
    const valid = context('current', true, adopted);
    const invalid = [
      { ...valid, task: { ...valid.task, projectId: 'other' } },
      { ...valid, subject: 'other' },
      { ...valid, node: { ...valid.node, nodeId: 'other' } },
      { ...valid, task: { ...valid.task, flowRevision: 1 } },
      { ...valid, templateNode: { ...valid.templateNode!, templateRef: { ...adopted, version: '2.0.0' } } },
      { ...valid, templateNode: { ...valid.templateNode!, templateRef: reference('adopted', 'other') } },
      { ...valid, templateNode: { ...valid.templateNode!, node: { ...valid.templateNode!.node, id: 'other' } } },
      { ...valid, templateNode: { ...valid.templateNode!, standard: { ...valid.templateNode!.standard, version: '2.0.0' } } },
      { ...valid, templateNode: null },
    ];
    for (const reply of invalid) { await render('current', reply); await mismatch.waitFor(); assert.equal(await guidance.count(), 0); }
    await render('current', valid, { ...view, access: 'public' }, 0);
    await mismatch.waitFor({ state: 'hidden' });
    assert.equal(await guidance.count(), 0); assert.equal(await page.evaluate(() => (window as unknown as { reads: unknown[] }).reads.length), 0);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('node switching keeps one current requirements card and ignores a retired asynchronous standard read', { category: 'unit', reason: 'Chromium switches the production workspace across three nodes and back, then releases a delayed fixed-standard reply after another node is selected; requirements, completion and progress must all remain in the selected node.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm, mkdir } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'node-switch-requirements-')), file = join(directory, 'ui.js'), f = fixture(), view = f.view as unknown as TaskView;
  const nodes = [{ id: 'n', title: '定位问题' }, { id: 'repair', title: '修复问题' }, { id: 'verify', title: '回归验证' }];
  view.nodes = nodes.map(node => ({ ...view.nodes[0], nodeId: node.id, title: node.title, round: { ...view.nodes[0].round, roundId: 'round-' + node.id } }));
  view.flow.nodes = nodes.map(node => ({ ...view.flow.nodes[0], nodeId: node.id, title: node.title, instructions: `${node.title}的专属作业要求`, completion: `${node.title}的完成条件` }));
  const progress = nodes.map(node => ({ id: 'progress-' + node.id, kind: 'progress', nodeId: node.id, roundId: 'round-' + node.id, body: { text: `${node.title}的当前进展` }, actorId: 'alice', createdAt: '2026-11-07T01:00:00Z' }));
  let hold = '', release: (() => void) | undefined;
  const call = async (command: Record<string, unknown>): Promise<unknown> => {
    const scope = command.scope as Record<string, unknown>, body = command.input as Record<string, unknown>;
    if (command.action === 'task.changes.list' && view.readSequence > 1) return { contractVersion: 1, subject: 'alice', access: 'member', changes: body.cursor === 'template-updated' ? [] : [{ sequence: view.readSequence, kind: 'task.flow.change', reference: { taskId: 't' } }], readSequence: view.readSequence, nextCursor: 'template-updated', hasMore: false };
    if (command.action === 'task.material.list') return { materials: [], links: [], hasMore: false };
    if (command.action === 'task.relation.list') return { relations: [], hasMore: false };
    if (command.action === 'content.list') return { content: body.kind === 'progress' ? progress.map(({ id }) => ({ id })) : [], hasMore: false };
    if (command.action === 'content.get') return { content: progress.find(entry => entry.id === body.id) };
    if (command.action !== 'node.context.get') return f.call(command);
    const nodeId = String(scope.nodeId), reference = view.flow.templateRef!;
    const result = { contractVersion: 1, subject: 'alice', access: 'member', task: structuredClone(view.task), flow: structuredClone(view.flow), node: structuredClone(view.nodes.find(node => node.nodeId === nodeId)), templateNode: { templateRef: reference, node: { id: 'source-' + nodeId, standard: { id: 'standard-' + nodeId, version: '1.0.0' }, inputs: {}, configuration: {} }, standard: { id: 'standard-' + nodeId, version: '1.0.0', purpose: '节点固定标准', guidance: [`${nodeId}固定标准`], completion: [], confirmation: [], inputs: {}, outputs: {} } } };
    if (nodeId === hold) { hold = ''; await new Promise<void>(resolve => { release = resolve; }); }
    return result;
  };
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';import {uiCss} from './framework/client/ui/src/styles.js';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);window.nodeReplies=[];mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'node-switch-test',signal:new AbortController().signal,regionInput:${JSON.stringify({ ...input, nodeId: undefined, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:error=>{window.renderError=String(error)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i),value=await response.json();if(value.result?.templateNode)window.nodeReplies.push(value.result.node.nodeId);return {response,value}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43245/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      await route.fulfill({ json: { result: await call(route.request().postDataJSON()) } });
    });
    await page.goto('http://127.0.0.1:43245/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const verify = async (index: number) => {
      const node = nodes[index], card = page.locator('section[aria-label="节点工作要求"]'), activity = page.getByRole('region', { name: '当前节点进展与成果', exact: true });
      await card.getByText(`${node.title}的专属作业要求`, { exact: true }).waitFor();
      assert.equal(await card.count(), 1);
      const text = await card.innerText(), current = await activity.innerText();
      assert.ok(text.includes(`${node.title}的完成条件`)); assert.ok(current.includes(`${node.title}的当前进展`));
      for (const other of nodes.filter(other => other.id !== node.id)) { assert.ok(!text.includes(`${other.title}的专属作业要求`)); assert.ok(!text.includes(`${other.title}的完成条件`)); assert.ok(!current.includes(`${other.title}的当前进展`)); }
    };
    await verify(0);
    for (const index of [1, 2, 1, 0, 2, 0]) { await page.getByRole('button', { name: `节点 ${nodes[index].title}`, exact: true }).click(); await verify(index); }
    view.flow.templateRef = { kind: 'shared', id: 'adopted-template', version: '1.0.0', manifestSha256: 'a'.repeat(64), nodeMapping: nodes.map(node => ({ nodeId: node.id, templateNodeId: 'source-' + node.id })) };
    view.flow.revision++; view.task.flowRevision = view.flow.revision; view.task.revision++; view.readSequence++;
    hold = 'n';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByText('读取固定节点标准…', { exact: true }).waitFor(); assert.ok(release);
    await page.getByRole('button', { name: '节点 修复问题', exact: true }).click(); await verify(1);
    release!(); await page.waitForFunction(() => (window as unknown as { nodeReplies: string[] }).nodeReplies.includes('n')); await verify(1);
    for (const index of [2, 0, 1, 2]) { await page.getByRole('button', { name: `节点 ${nodes[index].title}`, exact: true }).click(); await verify(index); }
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.equal(f.calls.some(command => typeof command.operationId === 'string'), false, 'node navigation and standard reads perform no writes');
    if (process.env.ICODE_NODE_SWITCH_EVIDENCE) { await mkdir(process.env.ICODE_NODE_SWITCH_EVIDENCE, { recursive: true }); await page.screenshot({ path: join(process.env.ICODE_NODE_SWITCH_EVIDENCE, 'node-switch-after-delayed-standard.png'), fullPage: true }); }
  } finally { release?.(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('current node progress appears in the workspace without becoming a result or hiding historical process records', { category: 'unit', reason: 'Reproduces persisted CLI progress through the actual live controller and mounted workspace, checks node and round scope after a new round, and keeps completion choices restricted to real results.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'node-progress-workspace-')), file = join(directory, 'ui.js'), f = fixture();
  const entries = [
    { id: 'current-one', nodeId: 'n', roundId: 'r', title: '已核对接口', text: '接口核对原文与下一步。'.repeat(12) },
    { id: 'current-two', nodeId: 'n', roundId: 'r', title: '已补充页面', text: '页面进展原文' },
    { id: 'task-wide', title: '整个任务的协调', text: '任务级进展原文' },
    { id: 'other-node', nodeId: 'another', roundId: 'other-round', title: '另一节点的进展', text: '另一节点原文' },
    { id: 'old-round', nodeId: 'n', roundId: 'previous-round', title: '上一轮的进展', text: '上一轮原文' },
  ].map(entry => ({ ...entry, kind: 'progress', body: { title: entry.title, text: entry.text }, actorId: 'bob', createdAt: '2026-11-07T00:01:00Z' }));
  const result = { id: 'real-result', kind: 'result', nodeId: 'n', roundId: 'r2', body: { text: '已核对的实际交付成果' }, actorId: 'alice', createdAt: '2026-11-07T01:02:00Z', requirementRevision: 1 };
  let withResult = false, rejectProgress = false, holdProgressPoll = false;
  const progressCommands: Record<string, unknown>[] = [];
  let releaseProgressPoll!: () => void, progressPollEntered!: () => void;
  const progressPoll = new Promise<void>(resolve => { releaseProgressPoll = resolve; });
  const progressPolling = new Promise<void>(resolve => { progressPollEntered = resolve; });
  const call = async (command: Record<string, unknown>) => {
    const body = command.input as Record<string, unknown>;
    if (command.action === 'task.changes.list' && holdProgressPoll) { progressPollEntered(); await progressPoll; }
    if (command.action === 'progress.append') {
      entries.unshift({ ...entries[0], id: String(body.entryId), nodeId: 'n', roundId: String(body.roundId), title: '', body: { title: '', text: String(body.text) }, actorId: 'alice', createdAt: '2026-11-07T03:00:00Z' });
      f.view.readSequence++;
    }
    if (command.action === 'task.list') return { contractVersion: 1, tasks: [listedTask(f.view as unknown as TaskView, withResult ? 1 : 0)], hasMore: false, nextCursor: null };
    if (command.action === 'task.view.get') return { ...structuredClone(f.view), summary: listedTask(f.view as unknown as TaskView, withResult ? 1 : 0).summary };
    if (command.action === 'content.list') { const refs = body.kind === 'progress' ? entries.map(({ id }) => ({ id })) : withResult ? [{ id: result.id }] : []; return {content:body.order === 'oldest' ? refs : refs.toReversed(),hasMore:false}; }
    if (command.action === 'content.get') return { content: body.kind === 'result' ? result : entries.find(entry => entry.id === body.id) };
    if (command.action === 'task.material.list') return { materials: [], links: [], hasMore: false };
    if (command.action === 'task.relation.list') return { relations: [], hasMore: false };
    return f.call(command);
  };
  const controller = new LiveExperienceController(input, call); await controller.select('t', 'n');
  assert.equal(controller.getSnapshot().tasks[0].nodes[0].roundId, 'r');
  assert.equal(controller.getSnapshot().tasks[0].nodes[0].submissions.length, 0);
  assert.equal(controller.getSnapshot().tasks[0].events.length, 5);
  assert.deepEqual(controller.getSnapshot().tasks[0].events.map(entry=>entry.id),entries.map(entry=>entry.id).toReversed(),'the UI keeps recent progress first when discovery defaults to newest');
  assert.equal(controller.getSnapshot().tasks[0].events.find(entry => entry.id === 'old-round')?.roundId, 'previous-round');
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';import {uiCss} from './framework/client/ui/src/styles.js';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'node-progress-test',signal:new AbortController().signal,regionInput:${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:error=>{window.renderError=String(error)},observation:{tracedJson:async(_n,u,i)=>{if(JSON.parse(i.body).action==='progress.append')window.progressPosts=(window.progressPosts||0)+1;const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43244/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'progress.append') {
        progressCommands.push(command);
        if (rejectProgress) { rejectProgress = false; await route.fulfill({ status: 400, json: { error: '进展写入被拒绝' } }); return; }
      }
      await route.fulfill({ json: { result: await call(command) } });
    });
    const mount = async () => { await page.goto('http://127.0.0.1:43244/'); await page.addScriptTag({ content: await readFile(file, 'utf8') }); await page.getByRole('button', { name: '记录进展', exact: true }).waitFor(); };
    const region = page.getByRole('region', { name: '当前节点进展与成果' });
    const close = async (name?: string) => { const dialog = page.getByRole('dialog', name ? { name, exact: true } : {}); await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); };
    await mount();
    assert.equal(await region.getByRole('button', { name: /^查看详情：/ }).count(), 1, 'only the latest current-round progress is expanded by default');
    await region.getByRole('button', { name: '较早进展 · 1 条', exact: true }).click();
    for (const title of ['已核对接口', '已补充页面']) await region.getByRole('button', { name: `查看详情：${title}`, exact: true }).waitFor();
    assert.equal(await region.getByRole('button', { name: /^查看详情：/ }).count(), 2);
    assert.doesNotMatch(await region.innerText(), /整个任务的协调|另一节点的进展|上一轮的进展|暂无/);
    assert.equal(await region.getByLabel('成果数 0', { exact: true }).count(), 1);
    assert.equal(await region.getByRole('button', { name: '以此成果完成节点', exact: true }).count(), 0);
    await region.getByRole('button', { name: '查看详情：已核对接口', exact: true }).click();
    await page.getByRole('dialog').getByText(entries[0].body.text, { exact: true }).waitFor();
    await page.getByRole('dialog').getByText('记录依据', { exact: true }).click();
    await page.getByRole('dialog').getByText('记录轮次：r', { exact: true }).waitFor(); await close();
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    for (const entry of entries) await page.getByRole('button', { name: `查看详情：${entry.title}`, exact: true }).waitFor();
    await page.getByRole('button', { name: '查看详情：上一轮的进展', exact: true }).click();
    await page.getByRole('dialog').getByText('记录依据', { exact: true }).click();
    await page.getByRole('dialog').getByText('记录轮次：previous-round', { exact: true }).waitFor(); await close();
    f.view.nodes[0].round.roundId = 'r2'; f.view.nodes[0].round.roundNo = 2; f.view.readSequence++;
    await mount();
    assert.equal(await region.getByRole('button', { name: /^查看详情：/ }).count(), 0, 'a new round does not display progress from the previous round');
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    for (const entry of entries) await page.getByRole('button', { name: `查看详情：${entry.title}`, exact: true }).waitFor();
    withResult = true; f.view.readSequence++;
    await mount();
    await region.getByText(result.body.text, { exact: true }).waitFor();
    assert.equal(await region.getByLabel('成果数 1', { exact: true }).count(), 1);
    await region.getByRole('button', { name: '查看成果', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '以此成果完成节点', exact: true }).click();
    const review = page.getByRole('dialog', { name: '验收 · Real task', exact: true });
    const choices = review.getByRole('radiogroup', { name: '验收成果', exact: true });
    assert.equal(await choices.getByRole('radio').count(), 1);
    assert.equal(await choices.getByRole('radio', { name: '成果 v1', exact: true }).isChecked(), true, 'the only real result is selected by default');
    const cards = await choices.innerText();
    assert.match(cards, /已核对的实际交付成果/);
    assert.doesNotMatch(cards, /已核对接口|已补充页面/);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.equal(f.calls.some(command => typeof command.operationId === 'string'), false, 'reading progress and completion choices writes no business state');
    await close('验收 · Real task');
    await page.getByRole('button', { name: '记录进展', exact: true }).click();
    const progressDialog = page.getByRole('dialog', { name: '记录进展', exact: true });
    const progressText = '核对异常路径的原文进展，保持节点进行中。';
    await progressDialog.getByLabel('进展正文', { exact: true }).fill(progressText);
    await progressDialog.getByRole('button', { name: '保留草稿', exact: true }).click();
    await progressDialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '记录进展', exact: true }).click();
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).inputValue(), progressText);
    rejectProgress = true;
    await progressDialog.getByRole('button', { name: '记录进展', exact: true }).click();
    await progressDialog.getByRole('alert').filter({ hasText: '进展写入被拒绝' }).waitFor();
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).inputValue(), progressText, 'a rejected write retains literal unsent input');
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).isDisabled(), false);
    assert.equal(await page.getByText('进展已记录', { exact: true }).count(), 0, 'a rejected write cannot show success');
    await progressDialog.getByRole('button', { name: '保留草稿', exact: true }).click();
    await progressDialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '记录进展', exact: true }).click();
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).inputValue(), progressText);
    holdProgressPoll = true;
    const beforeProgressPosts = progressCommands.length;
    const previousPosts = await page.evaluate(() => (window as any).progressPosts ?? 0);
    await progressDialog.getByRole('button', { name: '记录进展', exact: true }).click();
    await progressPolling;
    await region.getByText(progressText, { exact: true }).waitFor();
    assert.equal(await progressDialog.isVisible(), true, 'a committed background projection does not finish the original controller request');
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).isDisabled(), true);
    const pendingButton = progressDialog.locator('button[type="submit"]');
    assert.equal(await pendingButton.isDisabled(), true);
    assert.match(await pendingButton.getAttribute('class') ?? '', /ant-btn-loading/);
    assert.equal(await progressDialog.getByRole('button', { name: '保留草稿', exact: true }).isDisabled(), true);
    await page.keyboard.press('Escape');
    assert.equal(await progressDialog.isVisible(), true, 'in-flight submission remains visibly pending');
    await progressDialog.locator('form').evaluate(form => { (form as HTMLFormElement).requestSubmit(); (form as HTMLFormElement).requestSubmit(); });
    assert.equal(await page.evaluate(() => (window as any).progressPosts), previousPosts + 1, 'the browser initiates only one progress command');
    assert.equal(progressCommands.length, beforeProgressPosts + 1, 'repeated submits cannot append another operation while the original request is pending');
    holdProgressPoll = false; releaseProgressPoll();
    await progressDialog.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '记录进展', exact: true }).click();
    assert.equal(await progressDialog.getByLabel('进展正文', { exact: true }).inputValue(), '', 'only a completed successful operation clears the draft');
    await progressDialog.getByRole('button', { name: '保留草稿', exact: true }).click();
    await progressDialog.waitFor({ state: 'hidden' });
    await region.getByText(progressText, { exact: true }).waitFor();
    const write = f.calls.find(command => command.action === 'progress.append')!;
    assert.equal((write.input as Record<string, unknown>).text, progressText);
    assert.equal((write.input as Record<string, unknown>).roundId, 'r2');
    assert.equal(await region.getByLabel('成果数 1', { exact: true }).count(), 1);
    assert.equal(f.calls.some(command => ['result.submit', 'node.complete', 'node.action.request'].includes(String(command.action))), false, 'recording progress does not submit a result or decide completion');
  } finally { releaseProgressPoll(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('live task shows synchronized source separately from adopted evidence', { category: 'unit', reason: 'The task workspace must present a synchronized source and its full body without claiming that its latest version was adopted.' }, async () => {
  const f = fixture(); Object.assign(f.view.task, { hasSynchronizedSource: true, sourceHistory: true });
  const controller = new LiveExperienceController(input, f.call); await controller.select('t', 'n');
  const source = controller.getSnapshot().tasks[0].sources[0];
  assert.equal(source.kind, 'issue #7'); assert.equal(source.adopted, undefined); assert.ok(source.synchronized);
  assert.equal((await controller.synchronizedSource('t')).text, 'Full issue body');
});
caseTest('live flow expansion never fabricates preset implementation branches', { category: 'unit', reason: 'A real task must enter explicit flow editing instead of generating development-specific nodes without analysis.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController(input, f.call); await controller.select('t', 'n');
  assert.equal('expand' in controller, false);
  assert.equal(f.calls.some(command => command.action === 'task.flow.apply' || command.action === 'task.flow.propose'), false);
  assert.deepEqual(controller.getSnapshot().tasks[0].workflow.nodes.map(node => node.id), ['n']);
});
caseTest('large task collections remain bounded and navigable in batches', { category: 'unit', reason: 'Tests client cursor navigation beyond the in-memory task bound without claiming server pagination correctness.' }, async () => {
  const f = fixture(); let requests = 0;
  const controller = new LiveExperienceController({ ...input, page: 'tasks', taskId: undefined }, async command => {
    if (command.action !== 'task.list') return f.call(command);
    requests++; const current = Number((command.input as Record<string, unknown>).cursor ?? 0), count = current === 5 ? 1 : 100;
    return { contractVersion: 1, tasks: Array.from({ length: count }, (_, index) => ({ ...listedTask(f.view as unknown as TaskView), taskId: `task-${current}-${index}` })), hasMore: current < 5, nextCursor: current < 5 ? String(current + 1) : null };
  });
  await controller.list(); assert.equal(controller.getSnapshot().tasks.length, 500); assert.deepEqual(controller.getSnapshot().taskPage, { hasPrevious: false, hasMore: true }); assert.equal(requests, 5);
  await controller.taskPage('next'); assert.equal(controller.getSnapshot().tasks.length, 1); assert.deepEqual(controller.getSnapshot().taskPage, { hasPrevious: true, hasMore: false });
  await controller.taskPage('previous'); assert.equal(controller.getSnapshot().tasks.length, 500);
  assert.equal(f.calls.some(command => command.action === 'task.view.get' || command.action === 'content.get'), false, 'list pagination never loads task details to invent counts');
});
function summaryFixture() {
  const f = fixture(), view = f.view as unknown as TaskView, base = f.call, node = view.nodes[0];
  view.readSequence = 5;
  view.nodes = [
    { ...node, round: { ...node.round, state: 'completed',decisionId:'complete-current' } },
    { ...node, nodeId: 'skip', round: { ...node.round, roundId: 'skip-round', state: 'not-applicable',applicabilityDecisionId:'skip-decision' } },
    { ...node, nodeId: 'pending', round: { ...node.round, roundId: 'pending-round', state: 'pending' } },
    { ...node, nodeId: 'optional', required: false, round: { ...node.round, roundId: 'optional-round', state: 'completed',decisionId:'complete-optional' } },
    { ...node, nodeId: 'retired', active: false, round: { ...node.round, roundId: 'retired-round', state: 'completed',decisionId:'complete-retired' } },
  ];
  for(const item of view.nodes) if(item.round.decisionId) f.decisions.set(item.round.decisionId,{decisionId:item.round.decisionId,active:true,actorId:'alice',createdAt:'now',body:{resultRefs:[],requirementRevision:1}});
  f.decisions.set('skip-decision',{decisionId:'skip-decision',active:true,actorId:'alice',createdAt:'now',body:{verification:'owner-attested',verdict:'not-applicable',sources:[],requirementRevision:1,flowRevision:1,policyRevision:1}});
  view.flow.nodes = view.nodes.filter(item => item.active).map(item => ({ ...view.flow.nodes[0], nodeId: item.nodeId, title: item.nodeId, required: item.required }));
  const results = [
    { id: 'current', nodeId: 'n', roundId: 'r' },
    { id: 'historical', nodeId: 'n', roundId: 'older-round' },
    { id: 'retired-result', nodeId: 'retired', roundId: 'retired-round' },
  ].map(item => ({ ...item, kind: 'result', body: { text: item.id }, actorId: 'alice', createdAt: 'now', requirementRevision: 1 }));
  f.call = async command => {
    const body = command.input as Record<string, unknown>;
    if (command.action === 'task.list') return { contractVersion: 1, tasks: [listedTask(view, results.length)], hasMore: false, nextCursor: null };
    if (command.action === 'task.view.get') return { ...structuredClone(view), summary: listedTask(view, results.length).summary };
    if (command.action === 'content.list') return { content: body.kind === 'result' ? results.map(({ id }) => ({ id })) : [{ id: 'ordinary-progress' }], hasMore: false };
    if (command.action === 'content.get') return { content: body.kind === 'result' ? results.find(item => item.id === body.id) : { id: 'ordinary-progress', nodeId: 'n', roundId: 'r', kind: 'progress', body: { text: 'Progress is not a result' }, actorId: 'alice', createdAt: 'now' } };
    if (command.action === 'task.material.list') return { materials: [], links: [], hasMore: false };
    if (command.action === 'task.relation.list') return { relations: [], hasMore: false };
    if (command.action === 'result.submit') {
      results.push({ id: String(body.resultId), nodeId: 'n', roundId: 'r', kind: 'result', body: { text: String(body.text) }, actorId: 'alice', createdAt: 'now', requirementRevision: 1 });
      view.readSequence++; f.calls.push(command);
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: view.readSequence };
    }
    return base(command);
  };
  return { ...f, typed: view, results };
}
caseTest('task summary freshness survives late lists, own result writes and late detail reads', { category: 'unit', reason: 'Task revision does not advance for result append; statistics must compare the permission-projected read sequence and count real results from retired nodes and historical rounds.' }, async () => {
  const f = summaryFixture(), controller = new LiveExperienceController({ ...input, page: 'tasks', taskId: undefined }, f.call);
  const expected = { activeRequiredNodeCount: 3, completedRequiredNodeCount: 1, notApplicableRequiredNodeCount: 1, resultCount: 3 };
  await controller.list();
  assert.deepEqual(controller.getSnapshot().tasks[0].summary, expected);
  assert.deepEqual(controller.getSnapshot().tasks[0].nodes, [], 'unopened rows carry authoritative counts without loading nodes');
  assert.equal(f.calls.some(command => command.action === 'task.view.get'), false);
  await controller.select('t', 'n');
  assert.deepEqual(controller.getSnapshot().tasks[0].summary, expected, 'opening details retains historical and retired-node results in the task total');
  assert.equal(controller.getSnapshot().tasks[0].nodes.find(node => node.id === 'n')!.submissions.length, 2);
  let releaseList!: () => void, startedList!: () => void;
  const listGate = new Promise<void>(resolve => { releaseList = resolve; }), listStarted = new Promise<void>(resolve => { startedList = resolve; });
  const call = controller.call;
  (controller as { call: typeof call }).call = async command => {
    if (command.action === 'task.list') { const stale = await call(command); startedList(); await listGate; return stale; }
    return call(command);
  };
  const pendingList = controller.list(); await listStarted;
  const revision = f.typed.task.revision;
  await controller.submit(input, 't', 'n', { text: 'A real new result' });
  releaseList(); await pendingList;
  assert.equal(f.typed.task.revision, revision);
  assert.equal(controller.getSnapshot().tasks[0].summary?.resultCount, 4, 'the older list cannot undo an own committed result');
  assert.equal(controller.getSnapshot().tasks[0].readSequence, 6);
  (controller as { call: typeof call }).call = call;
  f.results.push({ ...f.results[0], id: 'from-another-actor' }); f.typed.readSequence = 7;
  await controller.list();
  assert.equal(controller.getSnapshot().tasks[0].summary?.resultCount, 5, 'a fresher list updates statistics for already loaded details');
  let releaseView!: () => void, startedView!: () => void;
  const viewGate = new Promise<void>(resolve => { releaseView = resolve; }), viewStarted = new Promise<void>(resolve => { startedView = resolve; });
  (controller as { call: typeof call }).call = async command => {
    if (command.action === 'task.view.get') { const stale = await call(command); startedView(); await viewGate; return stale; }
    return call(command);
  };
  const pendingView = controller.refresh('t'); await viewStarted;
  f.results.push({ ...f.results[0], id: 'newer-than-held-view' }); f.typed.readSequence = 8;
  await controller.list(); releaseView(); await pendingView;
  assert.equal(controller.getSnapshot().tasks[0].summary?.resultCount, 6);
  assert.equal(controller.getSnapshot().tasks[0].readSequence, 8, 'the held view cannot overwrite fresher list statistics');
  for (const invalid of [undefined, { ...expected, resultCount: -1 }, { ...expected, completedRequiredNodeCount: 4 }]) {
    const broken = new LiveExperienceController(input, async command => command.action === 'task.list' ? { contractVersion: 1, tasks: [{ ...listedTask(f.typed), summary: invalid }], hasMore: false } : f.call(command));
    await assert.rejects(() => broken.list(), /统计|response|object/i);
    assert.equal(broken.getSnapshot().tasks.length, 0, 'missing or invalid summaries never turn into false zeroes');
  }
  const publicController = new LiveExperienceController({ ...input, access: 'public' }, async command => command.action === 'task.list' ? { contractVersion: 1, tasks: [{ ...listedTask(f.typed), readSequence: 2, summary: { ...expected, resultCount: 1 } }], hasMore: false } : f.call(command));
  await publicController.list();
  assert.equal(publicController.getSnapshot().tasks[0].readSequence, 2);
  assert.equal(publicController.getSnapshot().tasks[0].summary?.resultCount, 1, 'a different access projection never compares against the member controller sequence');
});

caseTest('detail statistics keep the snapshot summary when a result is appended before later content reads', { category: 'unit', reason: 'Deterministically places a new result between TaskView and content.list, then releases a held list with the old sequence; mixed-time result cards must never rewrite the authoritative summary freshness.' }, async () => {
  const f = summaryFixture(), base = f.call;
  let added = false, releaseList!: () => void, startedList!: () => void;
  const listGate = new Promise<void>(resolve => { releaseList = resolve; }), listStarted = new Promise<void>(resolve => { startedList = resolve; });
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.list') { const old = await base(command); startedList(); await listGate; return old; }
    if (command.action === 'content.list' && (command.input as Record<string, unknown>).kind === 'result' && !added) {
      added = true; f.results.push({ ...f.results[0], id: 'committed-after-view' }); f.typed.readSequence++;
    }
    return base(command);
  });
  const heldList = controller.list(); await listStarted;
  await controller.select('t', 'n');
  const detail = controller.getSnapshot().tasks[0];
  assert.equal(added, true); assert.equal(detail.nodes.find(node => node.id === 'n')!.submissions.length, 3, 'the later content read observes the newly committed result');
  assert.equal(detail.readSequence, 5);
  assert.equal(detail.summary?.resultCount, 3, 'statistics retain the server snapshot count rather than tagging a later content count with the old sequence');
  releaseList(); await heldList;
  assert.equal(controller.getSnapshot().tasks[0].summary?.resultCount, 3);
  (controller as { call: typeof base }).call = base;
  await controller.list();
  assert.equal(controller.getSnapshot().tasks[0].readSequence, 6); assert.equal(controller.getSnapshot().tasks[0].summary?.resultCount, 4, 'the new authoritative snapshot advances normally');
});

caseTest('task lists and project overview show server statistics before any task detail read', { category: 'unit', reason: 'Chromium mounts the production list and overview with authoritative summary rows, excludes not-applicable nodes from the denominator, and verifies result totals without N+1 detail reads.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-list-summary-ui-')), file = join(directory, 'ui.js'), f = summaryFixture(), calls: string[] = [];
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';const params=new URLSearchParams(location.search);mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'task-summary-test',signal:new AbortController().signal,regionInput:{...${JSON.stringify({ ...input, taskId: undefined, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},page:params.get('page')},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:error=>{window.renderError=String(error)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(5000);
    await page.route('http://127.0.0.1:43245/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>; calls.push(String(command.action));
      await route.fulfill({ json: { result: await f.call(command) } });
    });
    await page.goto('http://127.0.0.1:43245/?page=tasks'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const row = page.getByRole('row').filter({ has: page.getByRole('button', { name: /Real task/ }) });
    await row.waitFor(); await row.getByText('1/2', { exact: true }).waitFor();
    assert.equal((await row.getByRole('cell').allTextContents()).at(-1), '3');
    assert.doesNotMatch(await row.innerText(), /无适用节点/);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);

    await page.goto('http://127.0.0.1:43245/?page=overview'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const overviewSummary = page.getByRole('region', { name: '任务分布', exact: true });
    await overviewSummary.waitFor();
    await overviewSummary.getByText('1', { exact: true }).first().waitFor();
    assert.equal(calls.includes('task.overview.summary'), true);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.equal(calls.includes('task.view.get'), false); assert.equal(calls.includes('content.list'), false); assert.equal(calls.includes('content.get'), false);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});
function conditionalFixture() {
  const f = fixture(), view = f.view as unknown as TaskView;
  view.nodes.unshift({ nodeId: 'source', title: 'Source', required: true, active: true, ownerId: 'alice', revision: 3, round: { roundId: 'source-round', roundNo: 1, cycle: 1, state: 'completed', decisionId: 'source-complete', applicabilityDecisionId: null } });
  view.flow.nodes.unshift({ nodeId: 'source', title: 'Source', required: true, ownerId: 'alice', impact: 'keep', join: 'all' });
  view.flow.edges = [{ id: 'condition-edge', from: 'source', to: 'n', kind: 'conditional', condition: { nodeId: 'source', output: 'accepted', equals: true } }];
  f.decisions.set('source-complete', { decisionId: 'source-complete', active: true, actorId: 'alice', createdAt: 'now', body: { resultRefs: [{ resultId: 'source-result', version: 1 }], requirementRevision: 1 } });
  return { ...f, typed: view };
}
caseTest('live task writes wait for committed projection and preserve unread change cursor', { category: 'unit', reason: 'UI protocol ordering: an own write receipt is not an event cursor and no optimistic assignment may be displayed.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController(input, f.call);
  await controller.select('t', 'n'); f.hold();
  const saving = controller.assign(input, 't', 'n', 'bob', { delivered: 'Result', unresolved: '', next: 'Verify' });
  assert.equal(controller.getSnapshot().tasks[0].nodes[0].owner, 'alice');
  assert.equal(controller.getSnapshot().busy, true);
  f.release(); await saving;
  assert.equal(controller.getSnapshot().tasks[0].nodes[0].owner, 'bob');
  const poll = f.calls.find(c => c.action === 'task.changes.list');
  assert.equal((poll?.input as Record<string, unknown>).cursor, 'one');
  assert.deepEqual(f.calls.find(c => c.action === 'node.assign')?.expected, { taskRevision: 1, nodeRevision: 1, roundId: 'r' });
  await controller.poll();
  assert.equal((f.calls.at(-1)?.input as Record<string, unknown>).cursor, 'all-seen');
});
caseTest('live task conflict retains draft and unknown write requires original operation reconciliation', { category: 'unit', reason: 'UI transport failures must preserve user input and block a second operation until the original receipt is known.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController(input, f.call); await controller.select('t', 'n'); controller.draft('draft', { text: 'Keep me' });
  f.fail(new Error('connection interrupted'));
  await assert.rejects(controller.assign(input, 't', 'n', 'bob', { delivered: '', unresolved: '', next: '' }), /interrupted/);
  const operationId = controller.getSnapshot().pendingOperation;
  assert.ok(operationId); assert.equal(controller.getSnapshot().drafts.draft.text, 'Keep me');
  await assert.rejects(controller.assign(input, 't', 'n', 'bob', { delivered: '', unresolved: '', next: '' }), /核对原操作/);
  await controller.reconcile(); assert.equal(controller.getSnapshot().pendingOperation, undefined);
  assert.equal((f.calls.find(c => c.action === 'operation.get')?.input as Record<string, unknown>).operationId, operationId);
  f.fail(new ProjectRequestError('revision-conflict', 409, true));
  await assert.rejects(controller.assign(input, 't', 'n', 'bob', { delivered: '', unresolved: '', next: '' }), /revision-conflict/);
  assert.equal(controller.getSnapshot().pendingOperation, undefined); assert.equal(controller.getSnapshot().drafts.draft.text, 'Keep me');
});
caseTest('task UI clears only proven unstarted capacity rejection and retains uncertain 429 operations', {category:'unit',reason:'The production write controller reports a KnownWriteFailure to forms only for the declared pre-admission marker; other 429 errors preserve the durable operation and drafts for reconciliation.'},async()=>{
  const f=fixture();let lookupStatus=404;
  const controller=new LiveExperienceController(input,command=>{if(command.action==='operation.get'&&lookupStatus)throw new ProjectRequestError('receipt unavailable',lookupStatus,true);return f.call(command)});await controller.select('t','n');controller.draft('draft',{text:'Retain this draft'});
  f.fail(new ProjectRequestError('business request failed (429): task-write-not-started: task write queue timed out',429,true));
  await assert.rejects(controller.progress(input,'t','n','Progress'),cause=>cause instanceof KnownWriteFailure);
  assert.equal(controller.getSnapshot().pendingOperation,undefined);assert.equal(controller.getSnapshot().drafts.draft.text,'Retain this draft');
  lookupStatus=0;f.fail(new ProjectRequestError('task-write-not-started: rejected invocation',429,true));await controller.progress(input,'t','n','Existing receipt');assert.equal(controller.getSnapshot().pendingOperation,undefined);
  lookupStatus=503;f.fail(new ProjectRequestError('task-write-not-started: rejected invocation',429,true));await assert.rejects(controller.progress(input,'t','n','Unknown receipt'),/回执尚未核对/);assert.ok(controller.getSnapshot().pendingOperation);
  lookupStatus=0;await controller.reconcile();
  f.fail(new ProjectRequestError('429 after an unknown dispatch',429,true));await assert.rejects(controller.progress(input,'t','n','Progress'),/unknown dispatch/);
  assert.ok(controller.getSnapshot().pendingOperation);await assert.rejects(controller.progress(input,'t','n','Again'),/核对原操作/);
  await controller.reconcile();assert.equal(controller.getSnapshot().pendingOperation,undefined);
});
caseTest('task change pages merge only new member records and keep the cursor when a record read fails', {category:'unit',reason:'Exercises the production changes/TaskReplica consumer across multiple pages, a failed content read, duplicate recovery and a malformed page without reloading historic content or unrelated lists.'},async()=>{
  const f=fixture(),base=f.call,entries=new Map<string,Record<string,unknown>>(),cursors:string[]=[];
  let changed=false,failRead=true,malformed=false;
  const controller=new LiveExperienceController(input,async command=>{
    const body=command.input as Record<string,unknown>;
    if(command.action==='task.changes.list'){
      cursors.push(String(body.cursor));
      if(!changed)return{contractVersion:1,subject:'alice',access:'member',readSequence:1,changes:[],nextCursor:'one',hasMore:false};
      const reference=(id:string,kind='progress')=>({taskId:'t',nodeId:'n',roundId:'r',kind,id,version:1});
      if(malformed)return{contractVersion:1,subject:'alice',access:'member',readSequence:6,changes:[{sequence:6,kind:'progress.append',reference:reference('bad')},{sequence:5,kind:'progress.append',reference:reference('bad')}],nextCursor:'must-not-consume',hasMore:false};
      if(body.cursor==='one')return{contractVersion:1,subject:'alice',access:'member',readSequence:4,changes:[{sequence:2,kind:'progress.append',reference:reference('new-progress')}],nextCursor:'two',hasMore:true};
      if(body.cursor==='two')return{contractVersion:1,subject:'alice',access:'member',readSequence:4,changes:[{sequence:3,kind:'result.submit',reference:reference('new-result','result')},{sequence:4,kind:'session.snapshot-ready',reference:{linkId:'member-link',nodeId:'n',roundId:'r'}}],nextCursor:'four',hasMore:false};
      return{contractVersion:1,subject:'alice',access:'member',readSequence:4,changes:[],nextCursor:'four',hasMore:false};
    }
    if(command.action==='task.view.get'){
      const value=await base(command) as TaskView;
      if(changed){value.readSequence=malformed?6:4;value.summary.resultCount=1}
      return value;
    }
    if(command.action==='content.get'){
      if(failRead&&body.id==='new-result')throw new Error('new result read interrupted');
      return{contractVersion:1,content:entries.get(String(body.id)),readSequence:malformed?6:4};
    }
    return base(command);
  });
  await controller.select('t','n');controller.draft('draft',{text:'keep draft'});const initial=f.calls.length;
  entries.set('new-progress',{id:'new-progress',kind:'progress',nodeId:'n',roundId:'r',body:{text:'Alice progress'},actorId:'alice',createdAt:'2026-11-07T08:00:00Z'});
  entries.set('new-result',{id:'new-result',kind:'result',nodeId:'n',roundId:'r',requirementRevision:1,body:{text:'Bob result'},actorId:'bob',createdAt:'2026-11-07T08:00:01Z'});
  entries.set('bad',{id:'bad',kind:'progress',nodeId:'n',roundId:'r',body:{text:'Must not apply'},actorId:'bob',createdAt:'2026-11-07T08:00:02Z'});
  changed=true;await assert.rejects(controller.poll(),/interrupted/);
  assert.deepEqual(cursors,['one','two']);assert.equal(controller.getSnapshot().tasks[0].events.length,1);
  failRead=false;await controller.poll();assert.deepEqual(cursors,['one','two','two']);
  const task=controller.getSnapshot().tasks[0];assert.equal(task.events.length,1);assert.equal(task.nodes[0].submissions.length,1);assert.equal(task.nodes[0].submissions[0].author,'bob');assert.equal(task.summary?.resultCount,1);assert.equal(controller.getSnapshot().drafts.draft.text,'keep draft');
  assert.equal(f.calls.slice(initial).some(command=>['content.list','task.requests.list','task.source.list','task.list','task.configuration.effective'].includes(String(command.action))),false,'changes do not reload histories, sources or lists');
  await controller.poll();assert.equal(cursors.at(-1),'four');
  malformed=true;await assert.rejects(controller.poll(),/commit order/);assert.equal(controller.getSnapshot().tasks[0].events.some(event=>event.id==='bad'),false);
  malformed=false;await controller.poll();assert.equal(cursors.at(-1),'four','malformed changes never advance the consumer cursor');
});
caseTest('public controller does not write and hidden polling sends no requests until focus', { category: 'unit', reason: 'Controller lifecycle bounds timers and public UI commands; server permissions remain authoritative.' }, async () => {
  const f = fixture(), controller = new LiveExperienceController({ ...input, access: 'public' }, f.call); await controller.select('t', 'n'); const before = f.calls.length;
  await assert.rejects(controller.assign(input, 't', 'n', 'bob', { delivered: '', unresolved: '', next: '' }), /公开/); assert.equal(f.calls.length, before);
  let hidden = true, wake = () => {}; const stop = controller.start({ hidden: () => hidden, listen: listener => { wake = listener; return () => { wake = () => {}; }; } });
  await new Promise(resolve => setTimeout(resolve, 1100)); assert.equal(f.calls.length, before);
  hidden = false; wake(); await waitFor(() => f.calls.length, count => count > before, 'wake triggers live poll'); assert.ok(f.calls.length > before);
  stop(); const stopped = f.calls.length; wake(); await new Promise(resolve => setTimeout(resolve, 20)); assert.equal(f.calls.length, stopped);
});
caseTest('continuation preparation keeps request identity and never repeats uncertain native start after reload', { category: 'unit', reason: 'Local continuation receipts distinguish preparation, native startup, read confirmation, and business association.' }, async () => {
  const values = new Map<string, string>(), calls: Record<string, unknown>[] = [];
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  let prepare = 0;
  const call = async (command: Record<string, unknown>) => { calls.push(command); if (command.action === 'task.context.load') throw new Error('native reply lost'); return { preparation: command.action === 'task.context.prepare' && ++prepare === 1 ? 'preparing' : 'prepared', context: 'awaiting-read', start: 'started', association: { status: 'not-linked' } }; };
  const operation = new ContinuationOperation('identity-and-scope', storage, call, 'p');
  await operation.prepare({ action: 'task.context.prepare', scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: 'l' }, snapshotId: 'fixed' }); await operation.prepare();
  assert.equal(calls[0].requestId, calls[1].requestId); assert.equal(calls[0].snapshotId, 'fixed');
  await assert.rejects(operation.load(), /reply lost/);
  const reloaded = new ContinuationOperation('identity-and-scope', storage, call, 'p');
  await assert.rejects(reloaded.load(), /核对原请求/); await reloaded.observe();
  assert.equal(calls.filter(c => c.action === 'task.context.load').length, 1);
  assert.equal(reloaded.value?.receipt?.context, 'awaiting-read'); assert.throws(() => reloaded.finish(), /尚未关联/);
});

caseTest('a confirmed not-started context can retry only its original request', { category: 'unit', reason: 'A local lost response is retryable only after the authoritative receipt says no native start occurred.' }, async () => {
  const values = new Map<string, string>(), calls: Record<string, unknown>[] = [];
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  let loads = 0;
  const call = async (command: Record<string, unknown>) => {
    calls.push(command);
    if (command.action === 'task.context.load' && ++loads === 1) throw new Error('local response lost');
    return { preparation: 'prepared', context: command.action === 'task.context.load' ? 'awaiting-read' : 'not-loaded', start: command.action === 'task.context.load' ? 'unknown' : 'not-started', association: { status: 'not-linked' } };
  };
  const operation = new ContinuationOperation('not-started', storage, call, 'p');
  await operation.prepare({ action: 'task.context.initial.prepare', scope: { projectId: 'p', taskId: 't', nodeId: 'n' } });
  await assert.rejects(operation.load(), /response lost/); await operation.observe(); await operation.load();
  const attempts = calls.filter(command => command.action === 'task.context.load');
  assert.equal(attempts.length, 2); assert.equal(attempts[0].requestId, attempts[1].requestId);
});


caseTest('workspace navigation follows the latest click before task reads settle', { category: 'unit', reason: 'Chromium drives four tasks through the production mount and retained host inputs, holding old reads and failing current reads to verify route, heading, graph and detail ownership.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-selection-')), file = join(directory, 'ui.js');
  const fixtures = ['t', 'second', 'third', 'fourth'].map((id, index) => {
    const f = fixture(); f.view.task.taskId = id; f.view.task.title = `Task ${index + 1}`; f.view.task.displayKey = `T-${index + 1}`;
    f.view.nodes[0].nodeId = `node-${id}`; f.view.nodes[0].title = `Node ${index + 1}`;
    f.view.flow.nodes[0].nodeId = `node-${id}`; f.view.flow.nodes[0].title = `Node ${index + 1}`; f.view.flow.nodes[0].instructions = `Instructions ${index + 1}`;
    if (id === 'third') {
      f.view.nodes.push({ nodeId: `node-${id}-b`, title: `Node ${index + 1}B`, ownerId: 'alice', required: true, active: true, revision: 1, round: { roundId: `r-${id}-b`, roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null } });
      f.view.flow.nodes.push({ nodeId: `node-${id}-b`, title: `Node ${index + 1}B`, ownerId: 'alice', required: true, impact: 'keep', join: 'all', instructions: `Instructions ${index + 1}B`, inputs: '', outputs: '', completion: '', confirmation: '' });
    }
    return f;
  });
  const held = new Map<string, () => void>(), replies: string[] = [];
  let hold = '', fail = '';
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
      let value=${JSON.stringify({ ...input, nodeId: 'node-t', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })};
      if(location.search==='?default=1')value={...value,taskId:undefined,nodeId:undefined};
      const listeners=new Set();let snapshot={input:value,context:{}};window.intents=[];window.replies=[];
      const update=intent=>{window.intents.push(intent);if(intent.type!=='experience.navigate'&&intent.type!=='experience.selection')return;value={...value,taskId:intent.taskId,nodeId:intent.nodeId};history.replaceState(null,'','#task='+value.taskId+'&node='+(value.nodeId||''));snapshot={input:value,context:{}};for(const listener of listeners)listener()};
      mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(value.requestIdentity,'team','p'),contributionId:'selection-test',signal:new AbortController().signal,regionInput:value,inputs:{read:()=>snapshot,subscribe:listener=>{listeners.add(listener);return()=>listeners.delete(listener)}},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:error=>{window.renderError=String(error)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);const value=await response.json();window.replies.push({taskId:JSON.parse(i.body).scope?.taskId,action:JSON.parse(i.body).action,error:value.error});return {response,value}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:update});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(5000);
    await page.route('http://127.0.0.1:43249/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON(), id = command.scope?.taskId, f = fixtures.find(f => f.view.task.taskId === id) ?? fixtures[0];
      if (command.action === 'task.view.get' && id === hold) { hold = ''; await new Promise<void>(resolve => held.set(id, resolve)); }
      if (command.action === 'task.view.get' && id === fail) { await route.fulfill({ status: 503, json: { error: `Read failed ${id}` } }); replies.push(id); return; }
      const result = command.action === 'task.list' ? { contractVersion: 1, tasks: fixtures.map(f => listedTask(f.view as unknown as TaskView)), hasMore: false, nextCursor: null }
        : command.action === 'task.material.list' ? { materials: [], links: [], hasMore: false }
        : command.action === 'task.relation.list' ? { relations: [], hasMore: false } : await f.call(command);
      await route.fulfill({ json: { result } }); replies.push(id);
    });
    await page.goto('http://127.0.0.1:43249/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const verify = async (index: number) => {
      const f = fixtures[index];
      await page.getByRole('heading', { name: f.view.task.title, exact: true }).waitFor();
      await page.locator('[data-workspace-node-title]', { hasText: f.view.nodes[0].title }).waitFor();
      await page.getByText(`Instructions ${index + 1}`, { exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { level: 2 }).count(), 1);
    };
    const choose = (index: number) => page.getByRole('button', { name: new RegExp(`^Task ${index + 1} `) }).click();
    await verify(0);
    hold = 'second'; await choose(1);
    await page.waitForURL(/#task=second&node=$/);
    await page.getByLabel('任务加载中', { exact: true }).waitFor();
    assert.ok(held.has('second'), 'the detail request is still held when navigation completes');
    await choose(2); await verify(2); await page.waitForURL(/#task=third&node=$/);
    const before = replies.length; held.get('second')!(); held.delete('second');
    await page.waitForFunction(() => (window as unknown as { replies: Array<{taskId: string; action: string}> }).replies.some(reply => reply.taskId === 'second' && reply.action === 'task.source.list'));
    await verify(2); assert.match(page.url(), /#task=third&node=$/); assert.ok(replies.length > before);
    await page.getByRole('button', { name: '节点 Node 3', exact: true }).click();
    await page.waitForURL(/#task=third&node=node-third$/); await verify(2);
    fail = 'fourth'; await choose(3); await page.waitForURL(/#task=fourth&node=$/);
    await page.getByText('Read failed fourth', { exact: true }).waitFor();
    await choose(0); await verify(0); assert.equal(await page.getByText('Read failed fourth', { exact: true }).count(), 0);
    fail = ''; await choose(3); await verify(3); await choose(1); await verify(1);
    hold = 'third'; fail = 'third'; await choose(2); await page.waitForURL(/#task=third&node=$/);
    await choose(3); await verify(3); held.get('third')!(); held.delete('third');
    await page.waitForFunction(() => (window as unknown as { replies: Array<{error?: string}> }).replies.some(reply => reply.error === 'Read failed third'));
    await verify(3); assert.match(page.url(), /#task=fourth&node=$/);
    assert.equal(await page.getByText('Read failed third', { exact: true }).count(), 0);
    fail = ''; hold = 't';
    await page.goto('http://127.0.0.1:43249/?default=1'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByLabel('任务加载中', { exact: true }).waitFor();
    await choose(1); await verify(1); await page.waitForURL(/#task=second&node=$/);
    assert.ok(held.has('t')); held.get('t')!(); held.delete('t');
    await page.waitForFunction(() => (window as unknown as { replies: Array<{taskId: string; action: string}> }).replies.some(reply => reply.taskId === 't' && reply.action === 'task.source.list'));
    await verify(1); assert.match(page.url(), /#task=second&node=$/);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.equal(fixtures.some(f => f.calls.some(command => typeof command.operationId === 'string')), false);
  } finally { for (const release of held.values()) release(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('workspace waits for task details and distinguishes a failed read from a missing node', { category: 'unit', reason: 'Reproduces the list-before-detail browser race with a held response, verifies explicit retry after a transport failure and preserves missing-node feedback after a successful snapshot.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-loading-browser-')), file = join(directory, 'ui.js'), f = fixture();
  const browser = await launchTestBrowser();
  let releaseRead!: () => void, markRead!: () => void, failRead = false;
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  const readStarted = new Promise<void>(resolve => { markRead = resolve; });
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
      const abort=new AbortController();mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'task-loading-test',signal:abort.signal,
      regionInput:{...${JSON.stringify({ ...input, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},nodeId:new URLSearchParams(location.search).get('node')},
      appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},
      observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`,
      resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(5000);
    await page.route('http://127.0.0.1:43214/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'task.view.get') {
        markRead(); await readGate;
        if (failRead) { await route.fulfill({ status: 503, json: { error: '详情读取暂时失败' } }); return; }
      }
      const result = command.action === 'task.material.list' ? { materials: [], links: [], hasMore: false }
        : command.action === 'task.relation.list' ? { relations: [], hasMore: false } : await f.call(command);
      await route.fulfill({ json: { result } });
    });
    const mount = async (nodeId: string) => { await page.goto(`http://127.0.0.1:43214/?node=${nodeId}`); await page.addScriptTag({ content: await readFile(file, 'utf8') }); };
    const missing = page.getByText('链接对应的任务或节点不存在', { exact: true });
    await mount('n'); await readStarted;
    await page.getByLabel('任务加载中', { exact: true }).waitFor();
    assert.equal(await missing.count(), 0, 'list completion cannot imply a missing node while details are pending');
    releaseRead(); await page.getByRole('button', { name: '记录进展', exact: true }).waitFor();
    assert.equal(await missing.count(), 0); assert.equal(await page.getByLabel('任务加载中', { exact: true }).count(), 0);
    failRead = true; await mount('n');
    await page.getByText('详情读取暂时失败', { exact: true }).waitFor();
    assert.equal(await missing.count(), 0, 'a failed read is not evidence that the node is missing');
    assert.equal(await page.getByLabel('任务加载中', { exact: true }).count(), 0);
    failRead = false; await page.getByRole('button', { name: '重新读取', exact: true }).click();
    await page.getByRole('button', { name: '记录进展', exact: true }).waitFor();
    assert.equal(await page.getByText('详情读取暂时失败', { exact: true }).count(), 0);
    await mount('missing'); await missing.waitFor();
    assert.equal(await page.getByLabel('任务加载中', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { releaseRead(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('production task experience renders server state and submits assignment through the bound UI entry', { category: 'unit', reason: 'Browser adapter test exercises production mounting and async form dispatch against controlled transport replies; it does not claim backend authorization coverage.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-experience-browser-')); const file = join(directory, 'ui.js');
  const f = conditionalFixture();
  const baseCall = f.call;
  f.call = async command => {
    if (command.action === 'task.owner.transfer') {
      f.calls.push(command);
      f.typed.task.ownerId = String((command.input as { ownerId: string }).ownerId);
      f.typed.task.revision++;
      f.typed.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.typed.readSequence };
    }
    if (command.action === 'content.list' && (command.input as Record<string, unknown>).kind === 'progress') return { content: [{ id: 'shared-task-update', scope: 'task' }], hasMore: false };
    if (command.action === 'content.get' && (command.input as Record<string, unknown>).id === 'shared-task-update') return { content: { id: 'shared-task-update', kind: 'progress', scope: 'task', body: { text: 'Task-wide coordination' }, actorId: 'bob', createdAt: 'now' } };
    return baseCall(command);
  };
  f.typed.task.templateRef = { kind: 'draft-snapshot', id: 'template', snapshotId: 'snapshot', manifestSha256: 'a'.repeat(64), nodeMapping: [{ templateNodeId: 'n', nodeId: 'n' }] };
  f.sources.push({ linkId: 'source-link', scope: { projectId: 'p', taskId: 't' }, state: 'attached', adoptedScope: 'Selected source scope', reason: 'Explicit adoption', observation: { sourceRef: { provider: 'github', instance: 'github.com', repositoryId: 'repo', kind: 'issue', number: 7 }, externalVersion: 'fixed-v1', digest: 'a'.repeat(64), evidence: { title: 'Fixed requirement', url: 'https://github.com/example/project/issues/7', state: 'open', text: 'Captured source body at adoption' } } });
  const browser = await launchTestBrowser();
  let releaseImportCheck!: () => void;
  const importCheckGate = new Promise<void>(resolve => { releaseImportCheck = resolve; });
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx'; import { uiCss } from './framework/client/ui/src/styles.ts'; const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const abort = new AbortController();
      mountProjectExperience(document.getElementById('app'), {state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'), contributionId:'task-test', signal:abort.signal, regionInput:${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })}, appearance:{mode:()=> 'light',subscribe:()=>()=>{}}, setDirty:()=>{}, reportError:error=>{window.renderError=String(error)}, observation:{tracedJson:async(_name,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_name,url,init)=>fetch(url,init)}, emitIntent:()=>{} });`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43210/**', async route => {
      if (route.request().method() === 'POST') {
        const wire = route.request().postDataJSON() as Record<string, unknown>
        if (wire.action === 'ui.result') {
          await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
          return
        }
        const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
        if (command.action === 'project-session.list') { await route.fulfill({ json: { result: operations.submit(async () => ({ sessions: [] })) } }); return; }
        if (command.action === 'task.session.options') { f.calls.push(command); await route.fulfill({ json: { result: { directory: { bindingId: 'binding', expectedRevision: 1 }, instances: [{ owner: { adapterId: 'chrys', instanceId: 'local', environment: 'local' }, name: 'iCode', configuration: {} }], sources: [] } } }); return; }
        if (command.action === 'task.session.list') { f.calls.push(command); await route.fulfill({ json: { result: { sessions: ['link-one', 'link-two'].map(linkId => ({ scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId }, sessionOwnerId: 'alice',projectSessionId:linkId,nativeIdentity:{nativeSessionId:linkId},title:linkId==='link-one'?'First shared session':'Second shared session',latestReady:{syncedAt:'2026-11-07T08:00:00Z',snapshotRef:{snapshotId:linkId+'-snapshot',sourceRevision:1}},pending:null,latestSnapshot: { snapshotId: linkId + '-snapshot', sourceRevision: 1 } })), nextCursor: null } } }); return; }
        if(command.action==='icode.entry.sessions'){await route.fulfill({json:{result:{sessions:[],hasMore:false}}});return}
        if(command.action==='icode.entry.preview'){f.calls.push(command);await route.fulfill({json:{result:{projectName:'Project',taskTitle:'Real task',nodeTitle:'Node',recent:{exists:false,available:false,proof:'a'.repeat(64)},newSession:{available:true,proof:'b'.repeat(64),cwd:'/recipient/work'},sharedSessions:['link-one','link-two'].map(linkId=>({scope:{projectId:'p',taskId:'t',nodeId:'n',linkId},title:linkId==='link-one'?'First shared session':'Second shared session',contributor:'Alice',syncedAt:'2026-11-07T08:00:00Z',pending:false,snapshotId:linkId+'-snapshot',option:{available:true,proof:'c'.repeat(64),cwd:'/recipient/work'}}))}}});return;}
        if(command.action==='icode.entry.open'){f.calls.push(command);await route.fulfill({json:{result:{status:'pending',message:'正在加载原生会话历史…'}}});return;}
        if(command.action==='icode.entry.status'){f.calls.push(command);await importCheckGate;await route.fulfill({json:{result:{status:'attention',message:'准备阶段请求审批；未自动批准。'}}});return;}
        if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
        if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
        await route.fulfill({ json: { result: await f.call(command) } }); return;
      }
      await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app" style="height:100vh"></div></body></html>' });
    });
    await captureEntryFacts(page);
    await page.goto('http://127.0.0.1:43210/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '任务更多操作', exact: true }).waitFor({timeout:8000}).catch(async error => { console.log(await page.locator('body').innerText(), await page.evaluate(() => (window as unknown as { renderError?: string }).renderError)); throw error; });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    await page.getByRole('button', { name: '查看详情：任务要求', exact: true }).click(); await page.getByRole('dialog').getByText('Goal', { exact: true }).waitFor(); await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    await page.getByRole('button', { name: '查看详情：进展', exact: true }).filter({ hasText: 'Task-wide coordination' }).waitFor();
    await page.getByRole('tab', { name: '流程', exact: true }).click();
    assert.equal(await page.getByText('预览操作 ▾', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '完整要求 ↗', exact: true }).click(); await page.getByRole('dialog').getByText('固定要求与采用依据', { exact: true }).waitFor(); await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click(); await page.getByRole('dialog').waitFor({ state: 'hidden' });
    assert.equal(Object.hasOwn(f.typed.flow.nodes.find(node => node.nodeId === 'n')!, 'templateNode'), false);
    await page.getByRole('button', { name: '判断节点适用性', exact: true }).click();
    assert.equal(await page.getByLabel('人工声明 Source accepted').inputValue(), '', 'conditions are never auto-filled from the expected comparison value');
    await page.getByLabel('人工声明 Source accepted').fill('true');
    await page.getByLabel('节点适用性判断理由').fill('人工核对来源成果，条件成立');
    await page.getByRole('button', { name: '提交适用性判断', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
    const decision = f.calls.find(command => command.action === 'node.applicability.decide');
    assert.equal((decision?.input as Record<string, unknown>).verdict, 'applicable');
    assert.deepEqual((decision?.input as Record<string, unknown>).assessments, [{ edgeId: 'condition-edge', sourceRoundId: 'source-round', sourceNodeRevision: 3, sourceDecisionId: 'source-complete', declaredValue: true }]);
    const revision = f.typed.task.revision;
    await page.getByRole('button', { name: '任务更多操作' }).click();
    await page.getByRole('menuitem', { name: '转派任务负责人' }).click();
    const transfer = page.getByRole('dialog', { name: '转派任务负责人' });
    await transfer.getByRole('combobox', { name: '新负责人' }).click();
    await page.getByText('Bob', { exact: true }).last().click();
    await transfer.getByLabel('转派原因').fill('继续同一任务');
    await transfer.getByRole('button', { name: '确认转派' }).click();
    await transfer.waitFor({ state: 'hidden' });
    await page.getByText('Bob', { exact: true }).first().waitFor();
    const handoff = f.calls.find(command => command.action === 'task.owner.transfer');
    assert.deepEqual(handoff?.input, { ownerId: 'bob', reason: '继续同一任务' });
    assert.deepEqual(handoff?.expected, { taskRevision: revision });
    assert.equal(f.typed.nodes.find(item => item.nodeId === 'n')?.ownerId, 'alice');
    await page.getByRole('button', { name: '分配Node负责人', exact: true }).click();
    await page.getByRole('button', { name: '分工与交接', exact: true }).click();
    await page.getByRole('combobox', { name: '交接负责人' }).click();
    await page.getByText('Bob', { exact: true }).last().click();
    await page.getByRole('button', { name: '保存分工与交接', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('[role="dialog"]'), undefined, { timeout: 6000 }).catch(async error => { console.log(await page.locator('body').innerText()); throw error; });
    assert.equal(f.calls.filter(command => command.action === 'node.assign').length, 1);
    assert.equal((f.calls.find(command => command.action === 'node.assign')?.input as Record<string, unknown>).ownerId, 'bob');
    await page.getByRole('button', { name: '查看详情：Fixed requirement', exact: true }).click();
    await page.getByText('Captured source body at adoption', { exact: true }).waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.getByRole('tab', { name: '会话', exact: true }).last().click();
    await page.getByRole('group', { name: /Second shared session/ }).waitFor();
    await page.getByRole('button', { name: '用 Agent 处理', exact: true }).click();
    const launch=page.getByRole('dialog',{name:'启动协作会话'});
    await launch.getByRole('radio', { name: '新建会话', exact: true }).waitFor();
    assert.equal(await launch.getByRole('region', { name: '共享来源', exact: true }).count(), 0);
    assert.equal(await launch.getByRole('radio', { name: '导入共享会话', exact: true }).count(), 0);
    assert.equal(f.calls.some(command => command.action === 'icode.entry.open'), false, 'local launch preview does not start or import a shared session');
    await launch.getByRole('button',{name:'取消',exact:true}).click();
  } finally { releaseImportCheck(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('one sync click refreshes the task list and opens the resulting workspace without a creation form', { category: 'unit', reason: 'Exercises the production task-page browser adapter with controlled synchronization receipts; actual host and provider behavior has separate PostgreSQL integration coverage.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-sync-browser-')), file = join(directory, 'ui.js'), f = fixture(), calls: Record<string, unknown>[] = [];
  const browser = await launchTestBrowser();
  try {
    const pageInput = { ...input, page: 'tasks', taskId: undefined, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } };
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx'; const abort=new AbortController();window.intents=[];mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'task-test',signal:abort.signal,regionInput:${JSON.stringify(pageInput)},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:value=>window.intents.push(value)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43211/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app" style="height:100vh"></div></body></html>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>; calls.push(command);
      let result: unknown;
      if (command.action === 'task.sync.latest') result = { jobId: null };
      else if (command.action === 'task.sync.connections') result = { connections: [{ connectionId: 'connection', login: 'alice', instance: 'github', revision: 1 }] };
      else if (command.action === 'task.sync.start') { f.view.task.title = 'Synced issue'; result = { jobId: (command.input as Record<string, unknown>).jobId, background: { state: 'queued' } }; }
      else if (command.action === 'task.sync.status') result = { jobId: (command.input as Record<string, unknown>).jobId, created: 1, updated: 0, unchanged: 0, background: { state: 'complete' } };
      else if (command.action === 'task.relation.list') result = { relations: [], hasMore: false };
      else if (command.action === 'task.material.list') result = { materials: [], links: [], hasMore: false };
      else result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:43211/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '同步需求', exact: true }).click();
    await page.getByText(/同步完成 · 新增 1 · 更新 0 · 失败 0/).waitFor();
    await page.getByText('Synced issue', { exact: true }).first().click();
    await page.waitForFunction(() => (window as unknown as { intents: Array<{ type: string; page?: string }> }).intents.some(intent => intent.type === 'experience.navigate' && intent.page === 'workspace'));
    assert.equal(await page.getByRole('dialog').count(), 0); assert.equal(calls.filter(command => command.action === 'task.sync.start').length, 1);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('UI task creation sends the selected project template and follows a non-builtin project default', {category:'unit',reason:'Drives the production creation controller against a project directory whose default identity is not default; server integration separately proves immutable adoption.'},async()=>{
  for(const selected of [undefined,'chosen']){
    const f=fixture();let created:any
    const controller=new LiveExperienceController(input,async command=>{
      if(command.action==='task.configuration.effective')return {contractVersion:1,model:'project-templates',projectId:'p',defaultTemplateId:'project-default',entries:['project-default','chosen'].map(typeId=>({typeId,name:typeId,template:{id:typeId,version:'4'}}))}
      if(command.action==='task.create'){created=command;throw new KnownWriteFailure('captured before commit',422)}
      return f.call(command)
    })
    await controller.list()
    const workflow={id:'unused',version:'1',title:'Unused canvas',taskTypes:[],description:'',nodes:[{id:'n',title:'Node',role:'Owner',instructions:'Work'}],edges:[]}
    await assert.rejects(controller.create(input,{title:'Task',goal:'Goal',criteria:'Evidence',...(selected?{templateId:selected}:{})},workflow),/captured before commit/)
    assert.equal(created.input.templateId,selected ?? 'project-default')
    assert.equal(Object.hasOwn(created.input,'typeKey'),false);assert.equal(Object.hasOwn(created.input,'templateRef'),false);assert.equal(Object.hasOwn(created.input,'flow'),false)
  }
})

caseTest('create retry completes associations against the original committed task instead of creating another', { category: 'unit', reason: 'Creation and source association are distinct committed operations; a failed follow-up cannot duplicate the created task.' }, async () => {
  const f = fixture(); let creates = 0, failed = false;
  const materials = { list: async () => [], save: async () => {} } as unknown as import('../../../domain/team-collaboration/src/client/ui/experience-materials.js').ExperienceMaterials;
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.create') { creates++; f.view.task.taskId = String((command.scope as Record<string, unknown>).taskId); return { contractVersion: 1, state: 'committed', operationId: command.operationId }; }
    if (command.action === 'task.relation.list') return { relations: [], hasMore: false };
    if (command.action === 'task.relation.add') { if (!failed) { failed = true; throw new Error('association unavailable'); } return { contractVersion: 1, state: 'committed', operationId: command.operationId }; }
    return f.call(command);
  }, materials);
  await controller.list();
  const flow = { id: 'flow', version: '1', title: 'One node', taskTypes: [], description: '', nodes: [{ id: 'n', title: 'Node', role: 'Owner', instructions: 'Work' }], edges: [] };
  await assert.rejects(controller.create(input, { title: 'Created once', goal: 'Goal', criteria: 'Evidence', related: 'related' }, flow), /已创建.*关联待补办/);
  const originalTask = controller.getSnapshot().pendingCreation; assert.ok(originalTask);
  assert.equal(await controller.completeCreation(), originalTask);
  assert.equal(creates, 1); assert.equal(controller.getSnapshot().pendingCreation, undefined);
});

caseTest('deterministic 4xx task.create rejection clears pendingCreation so corrected retry sends the updated draft while unknown failure retains it', {
  category: 'unit',
  reason: 'A definitive 4xx validation rejection never commits a task; leaving pendingCreation stuck in sessionStorage would replay the stale invalid command and block retries.',
}, async () => {
  const f = fixture();
  const sentCreates: Array<Record<string, unknown>> = [];
  let storedPending: Record<string, unknown> | undefined;
  let storedCreation: LiveExperienceController['creation'];
  let mode: 'reject-400' | 'commit' | 'unknown-500' = 'reject-400';
  const controller = new LiveExperienceController(
    input,
    async command => {
      if (command.action === 'task.create') {
        sentCreates.push(structuredClone(command));
        if (mode === 'reject-400') throw new ProjectRequestError('项目已配置业务蓝图，创建任务必须指定 primaryDomain', 400);
        if (mode === 'unknown-500') throw new ProjectRequestError('gateway timeout', 504);
        f.view.task.taskId = String((command.scope as Record<string, unknown>).taskId);
        return { contractVersion: 1, state: 'committed', operationId: command.operationId };
      }
      return f.call(command);
    },
    undefined,
    {
      get: () => storedPending,
      set: value => { storedPending = value; },
      getCreation: () => storedCreation,
      setCreation: value => { storedCreation = value; },
    },
  );
  await controller.list();
  const flow = { id: 'flow', version: '1', title: 'One node', taskTypes: [], description: '', nodes: [{ id: 'n', title: 'Node', role: 'Owner', instructions: 'Work' }], edges: [] };

  await assert.rejects(
    controller.create(input, { title: 'Missing domain', goal: 'Goal', criteria: 'Evidence' }, flow),
    /primaryDomain/,
  );
  assert.equal(controller.getSnapshot().pendingCreation, undefined);
  assert.equal(controller.getSnapshot().pendingOperation, undefined);
  assert.equal(storedCreation, undefined);
  assert.equal(storedPending, undefined);

  mode = 'commit';
  const createdId = await controller.create(input, { title: 'With domain', goal: 'Goal', criteria: 'Evidence', primaryDomain: 'area-collaboration' }, flow);
  assert.ok(createdId);
  assert.equal(sentCreates.length, 2);
  assert.equal((sentCreates[1].input as Record<string, unknown>).primaryDomain, 'area-collaboration');
  assert.equal((sentCreates[1].input as Record<string, unknown>).title, 'With domain');
  assert.equal(controller.getSnapshot().pendingCreation, undefined);

  mode = 'unknown-500';
  await assert.rejects(
    controller.create(input, { title: 'Unknown outcome', goal: 'Goal', criteria: 'Evidence', primaryDomain: 'area-collaboration' }, flow),
    /gateway timeout/,
  );
  assert.ok(controller.getSnapshot().pendingCreation);
  assert.ok(controller.getSnapshot().pendingOperation);
  assert.ok(storedCreation);
});

caseTest('enterprise source adoption preserves the fixed owner reference and retries the same attach without duplicating the task', { category: 'unit', reason: 'UI follow-up protocol persists its source operation and link IDs; only the owner service captures external evidence, and public views never request member-only sources.' }, async () => {
  const f = fixture(); let creates = 0, failed = false; const attachments: Record<string, unknown>[] = [];
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.create') { creates++; f.view.task.taskId = String((command.scope as Record<string, unknown>).taskId); return { contractVersion: 1, state: 'committed', operationId: command.operationId }; }
    if (command.action === 'task.source.attach') { attachments.push(command); if (!failed) { failed = true; throw new Error('source capture response unknown'); } return { contractVersion: 1, state: 'committed', operationId: command.operationId, linkId: (command.input as Record<string, unknown>).linkId }; }
    return f.call(command);
  });
  await controller.list();
  const enterprise = { connectionId: 'github-current-owner', sourceRef: { provider: 'github' as const, instance: 'github.com', repositoryId: '123', kind: 'issue' as const, number: 7 } };
  const draft = { title: 'Explicit user title', goal: 'Implement selected scope', criteria: 'Verify', sources: [{ id: 'source-one', title: 'Private issue', provider: 'GitHub', kind: 'issue', state: 'open', url: 'https://github.com/private/repo/issues/7', body: 'Must never become adoption evidence', enterprise }] };
  const flow = { id: 'flow', version: '1', title: 'One node', taskTypes: [], description: '', nodes: [{ id: 'n', title: 'Node', role: 'Owner', instructions: 'Work' }], edges: [] };
  await assert.rejects(controller.create(input, draft, flow), /共享给项目成员/); assert.equal(creates, 0);
  await assert.rejects(controller.create(input, { ...draft, shareSources: true }, flow), /已创建/);
  await controller.completeCreation(); assert.equal(creates, 1); assert.equal(attachments.length, 2); assert.deepEqual(attachments[0], attachments[1]);
  assert.deepEqual((attachments[0].input as Record<string, unknown>).sourceRef, enterprise.sourceRef);
  assert.equal(JSON.stringify(attachments).includes(draft.sources[0].body), false);
  f.calls.length = 0; f.view.access = 'public'; await controller.refresh(f.view.task.taskId); assert.equal(f.calls.some(call => call.action === 'task.source.list' || call.action === 'task.source.get'), false);
});

caseTest('retained flow shows stale applicability until the current policy is attested', { category: 'unit', reason: 'The UI controller projects persisted owner decisions against the current snapshot and rejects outdated drafts.' }, async () => {
  const f = conditionalFixture(), target = f.typed.nodes[1];
  const controller = new LiveExperienceController(input, f.call);
  const state = () => controller.getSnapshot().tasks[0].nodes.find(node => node.id === target.nodeId)!.applicability?.state;
  const body = { verification: 'owner-attested', verdict: 'applicable', requirementRevision: 1, flowRevision: 1, sources: [] };
  target.round.applicabilityDecisionId = 'original';
  f.decisions.set('original', { active: true, body: { ...body, policyRevision: 1 } });
  await controller.select('t', 'n');
  assert.equal(state(), 'current');
  const draft = controller.applicabilityBasis('t', 'n');
  f.typed.task.revision++;
  f.typed.policy.revision = f.typed.task.policyRevision = 2;
  await controller.refresh('t');
  assert.equal(state(), 'stale');
  assert.match(formatExperienceError(new Error('business request failed (409): applicability decision is no longer current')), /适用性判断已失效/);
  await assert.rejects(controller.decideApplicability(draft, 'applicable', { 'condition-edge': 'true' }, 'Old draft'), /依据已变更/);
  target.round.applicabilityDecisionId = 'reassessed';
  target.revision++;
  f.decisions.set('reassessed', { active: true, body: { ...body, policyRevision: 2 } });
  await controller.refresh('t');
  assert.equal(state(), 'current');
});

caseTest('owner applicability commands pin manual declarations and preserve the original operation after an unknown result', { category: 'unit', reason: 'Real UI controller validates owner-only command shape, immutable source basis, operation replay and separate not-applicable projection; backend policy is exercised by TaskKernel flows.' }, async () => {
  const f = conditionalFixture(), writes: Record<string, unknown>[] = []; let unknown = true;
  const controller = new LiveExperienceController(input, async command => {
    if (command.action !== 'node.applicability.decide') return f.call(command);
    writes.push(structuredClone(command)); if (unknown) { unknown = false; throw new Error('decision response lost'); }
    const value = command.input as Record<string, unknown>, source = f.typed.nodes[0], target = f.typed.nodes[1];
    target.round.state = 'not-applicable'; target.round.decisionId = null; target.round.applicabilityDecisionId = String(value.decisionId); target.revision++; f.typed.task.revision++;
    f.decisions.set(String(value.decisionId), { decisionId: value.decisionId, active: true, actorId: 'alice', body: { verification: 'owner-attested', verdict: 'not-applicable', reason: value.reason, requirementRevision: 1, flowRevision: 1, policyRevision: 1, sources: [{ predecessor: { nodeId: source.nodeId, roundId: source.round.roundId, nodeRevision: source.revision, state: 'completed', decisionId: source.round.decisionId } }] } });
    return { contractVersion: 1, state: 'committed', operationId: command.operationId };
  });
  await controller.select('t', 'n'); const basis = controller.applicabilityBasis('t', 'n');
  assert.equal(controller.getSnapshot().tasks[0].nodes.find(node => node.id === 'n')?.applicability?.state, 'required');
  assert.throws(() => conditionAssessments(basis, {}), /人工声明/);
  assert.equal(conditionAssessments(basis, { 'condition-edge': 'null' })[0].declaredValue, null, 'JSON null is explicit, not an omitted declaration');
  await assert.rejects(controller.decideApplicability(basis, 'not-applicable', { 'condition-edge': 'false' }, '人工核对来源成果后该分支不适用'), /response lost/);
  assert.equal(controller.getSnapshot().tasks[0].nodes.find(node => node.id === 'n')?.status, '进行中');
  await controller.retryOriginal(); assert.deepEqual(writes[0], writes[1]);
  const command = writes[0].input as Record<string, unknown>;
  assert.deepEqual(command.prerequisites, [{ edgeId: 'condition-edge', roundId: 'source-round', nodeRevision: 3, decisionId: 'source-complete' }]);
  assert.deepEqual(command.assessments, [{ edgeId: 'condition-edge', sourceRoundId: 'source-round', sourceNodeRevision: 3, sourceDecisionId: 'source-complete', declaredValue: false }]);
  const target = controller.getSnapshot().tasks[0].nodes.find(node => node.id === 'n')!;
  assert.equal(target.status, '不适用'); assert.equal(target.adopted, undefined); assert.equal(target.applicability?.state, 'current');
  f.typed.nodes[0].revision++; await controller.refresh('t');
  assert.equal(controller.getSnapshot().tasks[0].nodes.find(node => node.id === 'n')?.applicability?.state, 'stale');
  await assert.rejects(controller.decideApplicability(basis, 'applicable', { 'condition-edge': 'true' }, 'stale'), /依据已变更/);
  const member = new LiveExperienceController({ ...input, access: 'member', actor: { id: 'bob', name: 'Bob' } }, f.call);
  await assert.rejects(member.select('t', 'n'), /任务快照与当前账号或项目不一致/);
  assert.deepEqual(member.getSnapshot().tasks, []);
  f.view.subject = 'bob';
  await member.select('t', 'n');
  await assert.rejects(member.decideApplicability(member.applicabilityBasis('t', 'n'), 'applicable', { 'condition-edge': 'true' }, 'member'), /只有任务负责人或业务Owner/);
  f.typed.nodes[0].round.state = 'not-applicable'; f.typed.nodes[0].round.decisionId = null; f.typed.nodes[0].round.applicabilityDecisionId = 'source-inactive';
  const inactive = conditionAssessments((await import('../../../domain/team-collaboration/src/client/ui/experience-applicability-model.js')).applicabilityBasis(f.typed, 'n'), { 'condition-edge': 'false' });
  assert.equal(Object.hasOwn(inactive[0], 'declaredValue'), false); assert.equal(inactive[0].sourceDecisionId, 'source-inactive');
});

caseTest('task context reads are distinguished from local launch receipt reads', { category: 'unit', reason: 'The task context and local receipt share an action name but have different scopes and authorization paths.' }, () => {
  assert.equal(isTaskSessionAction({ action: 'task.context.get', contractVersion: 1, scope: { projectId: 'p', taskId: 't' } }), false);
  assert.equal(isTaskSessionAction({ action: 'task.context.get', projectId: 'p', requestId: 'request' }), true);
});

caseTest('returning to an open terminal completes the interaction and a later explicit resume reads progress after exit', { category: 'unit', reason: 'Production session UI and durable request state are exercised with explicit transport responses; actual native locking and model reads are verified separately.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild')
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path')
  const directory = await mkdtemp(join(tmpdir(), 'busy-native-ui-')), file = join(directory, 'ui.js'), calls: Record<string, unknown>[] = [], owner = { adapterId: 'chrys', instanceId: 'icode', environment: 'local' }
  const browser = await launchTestBrowser(); let nativeOpen = true
  try {
    const pageInput = { ...input, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } }
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {LiveSessionPanel} from './business/domain/team-collaboration/src/client/ui/experience-sessions.tsx';const root=createRoot(document.getElementById('app')),controller=new AbortController(),input=${JSON.stringify(pageInput)},context={signal:controller.signal,regionInput:input,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}};let key=0;window.remount=()=>flushSync(()=>root.render(React.createElement(LiveSessionPanel,{key:key++,context,input,taskId:'t'})));window.remount();`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage(); page.setDefaultTimeout(12000)
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43214/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return }
      const wire = route.request().postDataJSON() as Record<string, unknown>
      if (wire.action === 'ui.result') {
        await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
        return
      }
      const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
      calls.push(command)
      let result: unknown
      if (command.action === 'project-session.list') result = { sessions: [] }
      else if (command.action === 'shared-session.queue.status') result = { jobs: [], sources: {}, captures: {} }
      else if (command.action === 'status') result = { consent: { enabled: true }, auth: 'ready', server: 'ready', sync: { running: false }, queue: { prepared: 0, sending: 0, failed: 0, conflict: 0 } }
      else if (command.action === 'task.session.options') result = { directory: { bindingId: 'binding' }, instances: [{ owner, name: 'iCode', configuration: { role: 'Prep', model: 'model' } }], sources: [{ owner, sessionId: 'original-native', workspaceId: 'binding', title: 'Original terminal' }] }
      else if (command.action === 'task.session.list') result = { sessions: [{ scope: { projectId: 'p', taskId: 't', linkId: 'own-link' }, sessionOwnerId: 'alice', projectSessionId:'project-original', nativeIdentity:{...owner,nativeSessionId:'original-native'}, title:'Original terminal', latestReady:null,pending:null,latestSnapshot: null }] }
      else if (command.action === 'project-session.assign') result = { bindingId: 'project-original' }
      else if (command.action === 'task.session.link') { if(calls.filter(c=>c.action==='task.session.link').length===1){await route.fulfill({status:503,json:{error:'association response lost'}});return} result = { status: 'linked' } }
      else if (command.action === 'task.context.resume.prepare') result = nativeOpen ? { status: 'already-open', requestId: command.requestId, context: 'not-refreshed', native: { sessionId: 'original-native', cwd: '/work' }, focus: 'focused', message: '已回到原会话。' } : { preparation: 'prepared', context: 'not-loaded', start: 'not-started', association: { status: 'not-linked' } }
      else if (command.action === 'task.context.load') result = { preparation: 'prepared', context: 'loaded', start: 'started', native: { sessionId: 'original-native', cwd: '/work' }, nativePreparation: { stage: 'opened' }, association: { status: 'linked', id: 'own-link' } }
      else throw new Error(`Unexpected busy UI command ${command.action}`)
      await route.fulfill({ json: { result: wire.action === 'ui.submit' ? operations.submit(async () => result) : result } })
    })
    await page.goto('http://127.0.0.1:43214/'); await page.addScriptTag({ content: await readFile(file, 'utf8') })
    const chooseOriginal = async () => {
      const manualToggle = page.getByRole('button', { name: '手动关联与本机会话' })
      if ((await manualToggle.getAttribute('aria-expanded')) !== 'true') await manualToggle.click()
      await page.getByRole('button', { name: '选择本机会话', exact: true }).click()
      await page.getByRole('group', { name: /Original terminal/ }).waitFor()
      await selectAntdOption(page, page.getByRole('combobox', { name: '选择本机会话' }), 'Original terminal')
    }
    await chooseOriginal()
    await page.getByRole('button', { name: '关联本机会话', exact: true }).click()
    await page.getByText('association response lost', { exact: true }).waitFor()
    await page.getByText('关联操作结果待核对', { exact: true }).waitFor()
    const disabledOnRemount = await page.evaluate(() => {
      (window as any).remount()
      return Array.from(document.querySelectorAll('button')).find(button => button.textContent?.trim() === '重试原关联操作')?.disabled ?? false
    })
    assert.equal(disabledOnRemount, true, 'retry button must start disabled on remount before initial refresh settles')
    await page.locator('button:not([disabled]):not(.ant-btn-loading)').filter({ hasText: /^重试原关联操作$/ }).click()
    await page.getByText('关联操作结果待核对', {exact:true}).waitFor({state:'hidden'})
    const writes=calls.filter(c=>c.action==='task.session.link');assert.equal(writes.length,2);assert.deepEqual(writes[0],writes[1])
    assert.equal(await page.evaluate(()=>localStorage.length),0)
    await chooseOriginal()
    const assign = calls.findIndex(c => c.action === 'project-session.assign'), link = calls.findIndex(c => c.action === 'task.session.link')
    assert.ok(assign >= 0 && link > assign); assert.equal(calls[link].sessionId, 'project-original')
    assert.equal(calls.some(c => String(c.action).includes('capture')), false)
    const resume = page.getByRole('button', { name: '打开本机会话', exact: true })
    await resume.click()
    await page.getByText('已回到原会话。', { exact: true }).waitFor()
    await page.getByText('原会话已打开，无法确认是否已加载最新任务进展').waitFor()
    await page.getByRole('button', { name: '新建会话继续' }).waitFor()
    assert.equal(await page.getByText('上下文已读取', { exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '原终端关闭后接续' }).count(), 0)
    assert.equal(calls.filter(c => c.action === 'task.context.load').length, 0)
    assert.equal(await page.evaluate(() => sessionStorage.length), 0)
    await page.evaluate(() => (window as any).remount())
    await chooseOriginal()
    assert.equal(calls.filter(c => c.action === 'task.context.resume.prepare').length, 1)
    nativeOpen = false
    await resume.click(); await page.getByText('上下文已读取', { exact: true }).waitFor()
    const attempts = calls.filter(c => c.action === 'task.context.resume.prepare')
    assert.equal(attempts.length, 2); assert.notEqual(attempts[0].requestId, attempts[1].requestId)
    assert.equal(calls.filter(c => c.action === 'task.context.load').length, 1); assert.equal(calls.some(c => c.action === 'task.context.initial.prepare'), false)
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('iCode startup uses one readonly modal with exact scope, configuration and explicit final action', {
  category: 'unit', reason: 'Chromium verifies task scope, stale previews, duplicate submissions and the entry receipts generated by the production modal.', timeout: 60000,
}, () => runStartupScenario('launch'));

caseTest('iCode startup recovers uncertain task opens without duplicating commands', {
  category: 'unit', reason: 'A fresh task scope isolates admission, bounded verification, interrupted requests and explicit retries.', timeout: 60000,
}, () => runStartupScenario('recovery'));

caseTest('iCode startup keeps project polling exclusive and cancels outstanding work', {
  category: 'unit', reason: 'A separate project session exercises slow replies, cancellation, recovery isolation and public access without prior task state.', timeout: 60000,
}, () => runStartupScenario('polling'));

async function runStartupScenario(scenario: 'launch' | 'recovery' | 'polling') {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'modal-icode-')), file = join(directory, 'ui.js'), calls: any[] = [];
  const browser = await launchTestBrowser(); let unavailable = false, missing = false, changedOnSubmit = false, attentionOnSubmit = false, rejectOnSubmit = false, rootMissing = false, nativeState = 'restorable', slow: Promise<void> | undefined, release: (() => void) | undefined, recovery: any, archived: any, conflictingOperation: any, recoveryChecks = 0;
  const waitingMessage = '正在创建';
  let refreshUnconfirmed = false, waitForModel = false, uncertain = false, unadmitted = false, missingAdmission = false, interrupted = false, terminalFailure = false;
  let pollReply: Promise<{ status: 'pending' | 'opened'; message: string } | undefined>;
  let replyToPoll: (result?: { status: 'pending' | 'opened'; message: string }) => void;
  const holdPoll = () => { pollReply = new Promise(resolve => { replyToPoll = resolve; }); };
  holdPoll();
  const longTaskId='task-d8064c9e36da483a97565ca69c04c947';
  const plan = (scope: any) => ({sharedSessions:[],projectName:'实际项目名称', ...(scope.taskId ? {taskTitle:scope.taskId==='old-task'?'迟到的旧任务':'实际任务标题',taskKey:scope.taskId,...(scope.nodeId ? {nodeTitle:'明确节点'} : {})} : {}),recent:{sourceRequestId:'original-request',exists:!missing,available:!unavailable&&!missing,proof:'a'.repeat(64),cwd:'/original/parent/with-many-repositories',instanceName:'iCode · 0.29.2',roleName:'原开发角色',modelName:'原模型名称',...(!missing?{session:{title:'真正的原生标题',successfulAt:'2026-11-06T08:00:00Z',state:nativeState}}:{}),...((unavailable||missing)?{reason:missing?'当前范围暂无会话':'原会话被其他进程占用'}:{})},newSession:{available:true,proof:'b'.repeat(64),cwd:'/current/new-project-root',instanceName:'iCode · 0.30.0',roleName:'当前角色',modelName:'当前模型'}});
  try {
    await build({ stdin: { contents: `import {startAssistantFixture} from './business/tests/integration/teams-assistant/assistant-ui.fixture.tsx';startAssistantFixture({projectId:'p'}).catch(error=>{document.body.textContent=error.stack;throw error});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent', define: {BUNDLE_VERSION:'"1.0.0-test"','process.env.NODE_ENV':'"production"'} });
    const page = await browser.newPage(); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43212/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' }); return; }
      const request = route.request();
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/otlp/')) { await route.fulfill({ json: {} }); return; }
      assert.match(pathname, /^\/api\/bundles\/[^/]+\/call(?:-bound)?$/);
      const command = request.postDataJSON();
      assert.equal(typeof command?.action, 'string');
      calls.push(command);
      if(command.action==='project.access.resolve'){await route.fulfill({json:{result:{subject:'alice',access:'member',projectId:'p'}}});return}
      if(command.action==='task.view.get'){await route.fulfill({json:{result:{subject:'alice',access:'member',task:{projectId:'p',taskId:command.scope.taskId},nodes:[{nodeId:command.scope.nodeId||'n'}]}}});return}
      if(command.action==='task.session.list'){await route.fulfill({json:{result:{sessions:[],nextCursor:null}}});return}
      if(command.action==='icode.entry.sessions'){await route.fulfill({json:{result:{sessions:missing?[]:[{requestId:'original-request',title:'真正的原生标题',successfulAt:'2026-11-06T08:00:00Z',available:!unavailable}],hasMore:false}}});return}
      if(command.action==='icode.entry.preview'){const value={...plan(command.scope),...(recovery?{pendingOperation:recovery}:{}),...(archived?{unresolvedOperations:[archived]}:{})};if(rootMissing)Object.assign(value.newSession,{available:false,setup:'directory',reason:'项目根目录不可用'});if(command.part==='new')delete (value as any).recent;else if(command.part==='recent')delete (value as any).newSession;if(slow)await slow;await route.fulfill({json:{result:value}}).catch(()=>{});return}
      if (command.action === 'icode.entry.check' && archived) {
        assert.deepEqual(command, { ...archived, action: 'icode.entry.check' });
        await route.fulfill({ json: { result: { status: 'attention', message: '旧请求的启动结果待核对' } } });
        return;
      }
      if (refreshUnconfirmed && command.action === 'icode.entry.open' && command.mode === 'default') {
        await route.fulfill({ json: { result: { status: 'attention', reason: 'request-ended', context: 'not-refreshed', message: '原会话已打开，无法确认是否已加载最新任务进展' } } });
        return;
      }
      if (waitForModel && command.action === 'icode.entry.open') {
        await route.fulfill({ json: { result: { status: 'pending', message: waitingMessage } } });
        return;
      }
      if (waitForModel && command.action === 'icode.entry.status') {
        const result = await pollReply;
        if (result) await route.fulfill({ json: { result } });
        else await route.abort();
        return;
      }
      if(unadmitted && command.action==='icode.entry.open'){unadmitted=false;missingAdmission=true;recovery={...command};await route.abort();return}
      if(missingAdmission && command.action==='icode.entry.status'){await route.fulfill({json:{result:{status:'attention',recovery:'verify',message:'未找到请求'}}});return}
      if(terminalFailure && command.action==='icode.entry.status'){assert.deepEqual(command,{...recovery,action:'icode.entry.status'});recoveryChecks++;await route.fulfill({json:{result:{status:'attention',recovery:'retry',message:'模型配置已失效，请重新选择模型。'}}});return}
      if(interrupted && command.action==='icode.entry.status'){await route.fulfill({json:{result:{status:'attention',recovery:'retry',message:'后台任务已中断，请重试。'}}});return}
      if(interrupted && command.action==='icode.entry.check')interrupted=false;
      if(missingAdmission && command.action==='icode.entry.check'){assert.deepEqual(command,{...recovery,action:'icode.entry.check'});missingAdmission=false;await route.fulfill({json:{result:{status:'attention',recovery:'retry-open',message:'请求尚未开始，请重试。'}}});return}
      if(uncertain && command.action==='icode.entry.status'){assert.deepEqual(command,{...recovery,action:'icode.entry.status'});recoveryChecks++;await route.fulfill({json:{result:{status:'attention',recovery:'verify',message:'结果尚未确认'}}});return}
      if (command.action === 'icode.entry.check' || command.action === 'icode.entry.status') {
        const afterPending = recoveryChecks === 1 && recovery.scope.taskId
        const expected = afterPending ? { ...recovery, action: 'icode.entry.status', waitForUpdate: true } : { ...recovery, action: command.action }
        assert.deepEqual(command, expected)
        const result = ++recoveryChecks === 1 ? { status: 'pending', message: waitingMessage } : { status: 'opened', message: '已恢复' }
        await route.fulfill({ json: { result } })
        return
      }
      if (conflictingOperation && command.action === 'icode.entry.open') {
        recovery = conflictingOperation;
        conflictingOperation = undefined;
        await route.fulfill({ json: { result: { status: 'attention', message: '当前范围已有会话准备请求，请核对原请求。' } } });
        return;
      }
      if(rejectOnSubmit && command.action==='icode.entry.open'){recovery={...command};recoveryChecks=0;rejectOnSubmit=false;await route.fulfill({status:400,json:{error:'Invalid work fields'}});return}
      if(attentionOnSubmit && command.action==='icode.entry.open'){attentionOnSubmit=false;rootMissing=true;await route.fulfill({json:{result:{status:'attention',message:'启动结果待核对',requestId:'different-business-request'}}});return}
      assert.equal(command.action,'icode.entry.open');if(changedOnSubmit){changedOnSubmit=false;unavailable=true;await route.fulfill({json:{result:{status:'attention',reason:'preview-changed',message:'原会话状态已变化'}}});return}await new Promise(resolve=>setTimeout(resolve,150));await route.fulfill({json:{result:{status:'opened',message:'已打开'}}});
    });
    const entryFacts = await captureEntryFacts(page);
    await page.goto('http://127.0.0.1:43212/#projects'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const enter=()=>page.getByRole('button',{name:'用 Agent 处理',exact:true}).click(), dialog=()=>page.getByRole('dialog'), writes=()=>calls.filter(c=>c.action==='icode.entry.open');
    const latest=()=>dialog().getByRole('region',{name:'关联会话',exact:true});
    const above=async(first:import('playwright').Locator,second:import('playwright').Locator)=>{
      const a=await first.boundingBox(),b=await second.boundingBox();assert.ok(a&&b&&a.y+a.height<=b.y+1,'related information stays above the following choice or configuration');
    };
    const screenshot=async(name:string)=>{
      if(!process.env.ICODE_LAUNCH_LAYOUT_EVIDENCE)return;
      await (await import('node:fs/promises')).mkdir(process.env.ICODE_LAUNCH_LAYOUT_EVIDENCE,{recursive:true});
      await dialog().screenshot({path:join(process.env.ICODE_LAUNCH_LAYOUT_EVIDENCE,name+'.png'),animations:'disabled'});
    };
    if (scenario === 'launch') {
      assert.equal(await page.getByRole('button',{name:'新建会话',exact:true}).count(),0);
      await enter();await dialog().getByText('真正的原生标题',{exact:true}).waitFor();assert.equal(await dialog().count(),1);assert.equal(writes().length,0);
      await latest().getByText('已关闭，可恢复',{exact:true}).waitFor();await dialog().getByText('/original/parent/with-many-repositories',{exact:true}).waitFor();await dialog().getByText('原模型名称',{exact:true}).waitFor();await dialog().getByText('iCode · 0.29.2',{exact:true}).waitFor();
      await dialog().getByRole('button', { name: '取消', exact: true }).click({ trial: true });
      await above(latest().getByRole('radio'),latest().getByText('真正的原生标题',{exact:true}));await above(latest().getByText('真正的原生标题',{exact:true}),latest().getByText(/最近使用/));await above(latest(),dialog().getByRole('radio',{name:'新建会话',exact:true}));await above(dialog().getByRole('radio',{name:'新建会话',exact:true}),dialog().getByRole('region',{name:'运行环境',exact:true}));
      assert.equal(await dialog().getByRole('radio').count(),2);assert.equal(await dialog().getByRole('button',{name:'更换目录',exact:true}).count(),0);await screenshot('latest-restorable-normal');
      await dialog().getByRole('radio',{name:'新建会话',exact:true}).check();await dialog().getByText('/current/new-project-root',{exact:true}).waitFor();await dialog().getByText('当前模型',{exact:true}).waitFor();await dialog().getByText('iCode · 0.30.0',{exact:true}).waitFor();assert.equal(writes().length,0);
      assert.equal(await latest().getByText('真正的原生标题',{exact:true}).isVisible(),true);assert.equal(await dialog().getByText('原模型名称',{exact:true}).count(),0);assert.equal(await dialog().getByRole('button',{name:'更换目录',exact:true}).isEnabled(),true);await screenshot('new-selected-normal');
      await page.setViewportSize({width:390,height:844});await page.waitForFunction(()=>document.documentElement.scrollWidth<=innerWidth);
      await above(latest(),dialog().getByRole('radio',{name:'新建会话',exact:true}));const bounds=await dialog().boundingBox();assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=390);await screenshot('new-selected-narrow');
      await dialog().getByRole('radio',{name:'返回原会话',exact:true}).check();await dialog().getByText('/original/parent/with-many-repositories',{exact:true}).waitFor();await dialog().getByText('原开发角色',{exact:true}).waitFor();await screenshot('latest-restorable-narrow');await page.setViewportSize({width:1280,height:900});
      await dialog().getByRole('button',{name:'取消',exact:true}).click();assert.equal(writes().length,0);await enter();await dialog().getByRole('button',{name:'打开原会话',exact:true}).click({clickCount:2});await dialog().waitFor({state:'hidden'});assert.equal(writes().length,1);assert.equal(writes()[0].previewProof,'a'.repeat(64));assert.deepEqual(writes()[0].scope,{projectId:'p'});
      nativeState='open';changedOnSubmit=true;await enter();await latest().getByText('已打开',{exact:true}).waitFor();await dialog().getByRole('button',{name:'打开原会话',exact:true}).click();await latest().getByText('原会话被其他进程占用',{exact:true}).waitFor();await latest().getByText('不可用',{exact:true}).waitFor();assert.equal(await dialog().getByRole('radio',{name:'返回原会话'}).isDisabled(),true);await dialog().getByRole('button',{name:'重新读取',exact:true}).click({trial:true});assert.equal(writes().length,2);assert.equal(await dialog().count(),1);
      await dialog().getByRole('radio',{name:'新建会话',exact:true}).check();await dialog().getByRole('button',{name:'新建会话',exact:true}).click();await dialog().waitFor({state:'hidden'});assert.equal(writes()[2].mode,'new');assert.equal(writes()[2].previewProof,'b'.repeat(64));
      unavailable=false;missing=true;await page.evaluate(()=>(window as any).setScope({kind:'node',taskId:'t',nodeId:'n'}));await enter();await dialog().getByText('明确节点',{exact:true}).waitFor();await dialog().getByRole('button',{name:'查看完整任务 ID',exact:true}).waitFor();await dialog().getByText('实际任务标题',{exact:false}).waitFor();await latest().getByText('当前范围暂无会话',{exact:true}).waitFor();assert.equal(await latest().getByRole('radio').isDisabled(),true);assert.equal(await latest().getByText('真正的原生标题',{exact:true}).count(),0);assert.equal(await dialog().getByRole('radio',{name:'新建会话',exact:true}).isChecked(),true);await dialog().getByRole('button',{name:'新建会话',exact:true}).click();await dialog().waitFor({state:'hidden'});assert.deepEqual(writes()[3].scope,{projectId:'p',taskId:'t',nodeId:'n'});
      await waitFor(() => entryFacts.length, count => count === 2, 'task entry intent and open receipts');
      assert.deepEqual(entryFacts.map(fact => [fact.operationId, fact.event]), [
        [writes()[3].operationId, 'intent'],
        [writes()[3].operationId, 'opened'],
      ]);
      missing=false;slow=new Promise(resolve=>{release=resolve});await page.evaluate(()=>(window as any).setScope({kind:'task',taskId:'old-task'}));const readOldTask = await observeBrowserReads(page, { action: 'icode.entry.preview', allowAbort: true });const staleOldTaskReq=page.waitForRequest(req=>req.method()==='POST'&&req.postDataJSON()?.action==='icode.entry.preview'&&req.postDataJSON()?.scope?.taskId==='old-task');await enter();const oldTaskReq=await staleOldTaskReq;const oldTaskSettled=Promise.race([oldTaskReq.response(),page.waitForEvent('requestfailed',req=>req===oldTaskReq).then(()=>null)]);await dialog().getByText('正在检查配置…',{exact:true}).waitFor();assert.equal(await dialog().getByRole('button',{name:'新建会话',exact:true}).isDisabled(),true);assert.equal(await dialog().getByRole('radio',{name:'新建会话',exact:true}).isEnabled(),true);await dialog().getByRole('button',{name:'取消'}).click();
      await page.evaluate(()=>(window as any).setScope({kind:'task',taskId:'new-task'}));slow=undefined;await enter();await dialog().getByText('实际任务标题',{exact:false}).waitFor();release!();await oldTaskSettled;await readOldTask();assert.equal(calls.at(-1).scope.taskId,'new-task');assert.equal(writes().length,4);assert.equal(await dialog().getByText('迟到的旧任务',{exact:false}).count(),0);assert.equal(await dialog().count(),1);
      await dialog().getByRole('button',{name:'取消'}).click();
      await page.evaluate(id=>(window as any).setScope({kind:'task',taskId:id}),longTaskId);await enter();await dialog().getByText('实际任务标题',{exact:false}).waitFor();
      await assertLocatorInnerText(dialog(), /task-d8064c9e…/);assert.equal((await dialog().innerText()).includes(longTaskId),false);
      const identifier=dialog().getByRole('button',{name:'查看完整任务 ID',exact:true});await identifier.click();await page.getByText(longTaskId,{exact:true}).waitFor();await identifier.click();
      assert.equal(writes().length,4);await dialog().getByRole('button',{name:'取消'}).click();
      unavailable=true;const beforeConfiguration=writes().length;await enter();
      await dialog().getByRole('button',{name:'重新读取',exact:true}).waitFor();
      await dialog().getByRole('button',{name:'重新读取',exact:true}).click({trial:true});
      unavailable=false;await dialog().getByRole('button',{name:'重新读取',exact:true}).click();
      await dialog().getByRole('button',{name:'打开原会话',exact:true}).waitFor();
      assert.equal(writes().length,beforeConfiguration);await dialog().getByRole('button',{name:'取消',exact:true}).click();

      refreshUnconfirmed = true;
      await page.evaluate(() => (window as any).setScope({ kind: 'node', taskId: 't', nodeId: 'n' }));
      const beforeOpen = writes().length;
      for (const confirm of [false, true]) {
        await enter();
        await dialog().getByRole('button', { name: '打开原会话', exact: true }).click();
        await dialog().getByText('原会话已打开，无法确认是否已加载最新任务进展').waitFor();
        const close = dialog().getByRole('button', { name: '关闭', exact: true }).and(dialog().locator('.ant-btn-primary'));
        await close.waitFor();
        if (confirm) {
          await dialog().getByRole('button', { name: '选择新建会话', exact: true }).click();
          await assertLocatorChecked(dialog().getByRole('radio', { name: '新建会话', exact: true }));
          await dialog().getByRole('button', { name: '新建会话', exact: true }).click({ clickCount: 2 });
        } else await close.click();
        await dialog().waitFor({ state: 'hidden' });
      }
      assert.deepEqual(writes().slice(beforeOpen).map(entry => entry.mode), ['default', 'default', 'new']);
      assert.deepEqual(writes().at(-1).scope, { projectId: 'p', taskId: 't', nodeId: 'n' });
      return;
    }

    await page.getByRole('button', { name: '用 Agent 处理', exact: true }).waitFor();
    if (scenario === 'recovery') {
      await page.evaluate(id => (window as any).setScope({ kind: 'task', taskId: id }), longTaskId);
      const beforeAdmission = writes().length;
      unadmitted=true;await enter();await dialog().getByRole('radio',{name:'新建会话',exact:true}).check();
      await dialog().getByRole('button',{name:'新建会话',exact:true}).click();
      const unadmittedCommand=writes().at(-1),beforeAdmissionCheck=calls.filter(c=>c.action==='icode.entry.check').length;
      await dialog().getByText('暂时无法确认会话状态，请稍后重试。',{exact:true}).waitFor({timeout:10000});
      assert.equal(calls.filter(c=>c.action==='icode.entry.check').length,beforeAdmissionCheck);
      await dialog().getByRole('button',{name:'刷新启动状态',exact:true}).click();
      await dialog().getByText('请求尚未开始，请重试。',{exact:true}).waitFor();
      await dialog().getByRole('button',{name:'重试创建',exact:true}).click({clickCount:2});await dialog().waitFor({state:'hidden'});
      assert.deepEqual(writes().at(-1),unadmittedCommand);assert.equal(writes().length,beforeAdmission+2);recovery=undefined;

      attentionOnSubmit=true;await enter();await dialog().getByRole('radio',{name:'新建会话',exact:true}).check();await dialog().getByRole('button',{name:'新建会话',exact:true}).click();await dialog().getByText('启动结果待核对',{exact:true}).waitFor();
      const retryOriginal = writes().at(-1), beforeRetry = writes().length;
      await dialog().getByRole('button',{name:/^详\s*情$/}).click();
      assert.equal(await dialog().getByText('诊断 ID', {exact:true}).count(), 1);
      assert.equal(await dialog().getByText(String(retryOriginal!.operationId), {exact:true}).count(), 1);
      assert.equal(await dialog().getByText('different-business-request', {exact:true}).count(), 0);
      await screenshot('diagnostic-id');
      for (const name of ['核对原请求', '重新检查', '另建会话']) assert.equal(await dialog().getByRole('button', {name, exact:true}).count(),0);
      assert.equal(await dialog().getByRole('radio',{name:'返回原会话',exact:true}).isDisabled(),true);
      assert.equal(await dialog().getByRole('radio',{name:'新建会话',exact:true}).isEnabled(),true);
      recovery=retryOriginal;recoveryChecks=0;rootMissing=false;
      await dialog().getByRole('button',{name:'刷新启动状态',exact:true}).click({clickCount:2});
      await dialog().waitFor({state:'hidden'});assert.equal(recoveryChecks,2);assert.equal(writes().length,beforeRetry);recovery=undefined;

      recovery=retryOriginal;recoveryChecks=0;interrupted=true;const beforeReopen=calls.length;
      await page.getByRole('button',{name:'切换主题',exact:true}).click();await enter();
      await dialog().getByText('正在确认会话状态',{exact:true}).first().waitFor();await screenshot('recovery-dark');
      assert.equal(await dialog().getByText(waitingMessage,{exact:true}).count(),0);
      await dialog().getByText('后台任务已中断，请重试。',{exact:true}).waitFor();
      assert.equal(calls.slice(beforeReopen).some(c=>c.action==='icode.entry.check'||c.action==='icode.entry.open'),false);
      await dialog().getByRole('button',{name:'核对状态',exact:true}).click();
      await dialog().waitFor({state:'hidden'});assert.equal(recoveryChecks,2);assert.equal(writes().length,beforeRetry);recovery=undefined;

      const checksBeforeLost=calls.filter(c=>c.action==='icode.entry.check').length;rejectOnSubmit=true;await enter();await dialog().getByRole('radio',{name:'新建会话',exact:true}).check();
      await dialog().getByRole('button',{name:'新建会话',exact:true}).click();
      await dialog().waitFor({state:'hidden'});assert.equal(recoveryChecks,2);assert.equal(writes().length,beforeRetry+1);assert.equal(calls.filter(c=>c.action==='icode.entry.check').length,checksBeforeLost);recovery=undefined;

      recovery=retryOriginal;recoveryChecks=0;uncertain=true;const beforeUncertain=writes().length,checksBeforeUnknown=calls.filter(c=>c.action==='icode.entry.check').length;
      await enter();await dialog().getByText('正在确认会话状态',{exact:true}).first().waitFor();
      const readsDuringUnknown=calls.filter(c=>c.action==='icode.entry.preview').length;
      await dialog().getByText('暂时无法确认会话状态，请稍后重试。',{exact:true}).waitFor({timeout:10000});
      assert.equal(recoveryChecks,3);await page.waitForTimeout(1700);assert.equal(recoveryChecks,3);assert.equal(calls.filter(c=>c.action==='icode.entry.check').length,checksBeforeUnknown);
      assert.equal(writes().length,beforeUncertain);assert.equal(await dialog().getByRole('button',{name:'刷新启动状态',exact:true}).count(),1);
      assert.equal(calls.filter(c=>c.action==='icode.entry.preview').length,readsDuringUnknown,'status verification does not reload either preview branch');
      assert.equal(await dialog().getByText('/current/new-project-root',{exact:true}).isVisible(),true);assert.equal(await dialog().getByText('当前模型',{exact:true}).isVisible(),true);
      await dialog().getByRole('button',{name:'关闭',exact:true}).click();
      recoveryChecks=0;await enter();await dialog().getByText('正在确认会话状态',{exact:true}).first().waitFor();
      await dialog().getByRole('button',{name:'收起窗口',exact:true}).click();const cancelledChecks=recoveryChecks;
      await page.waitForTimeout(1700);assert.equal(recoveryChecks,cancelledChecks);assert.equal(writes().length,beforeUncertain);
      uncertain=false;recovery=undefined;

      recovery=retryOriginal;recoveryChecks=0;terminalFailure=true;const beforeTerminal=calls.length;
      await enter();await dialog().getByText('模型配置已失效，请重新选择模型。',{exact:true}).waitFor();
      const terminalReads=calls.slice(beforeTerminal).filter(c=>c.action==='icode.entry.preview').length;
      await page.waitForTimeout(1700);assert.equal(recoveryChecks,1);
      assert.equal(calls.slice(beforeTerminal).filter(c=>c.action==='icode.entry.preview').length,terminalReads);
      assert.equal(calls.slice(beforeTerminal).some(c=>c.action==='icode.entry.check'||c.action==='icode.entry.open'),false);
      assert.equal(await dialog().getByText('/current/new-project-root',{exact:true}).isVisible(),true);
      await dialog().getByRole('button',{name:'核对状态',exact:true}).click({trial:true});
      await dialog().getByRole('button',{name:'重新发起',exact:true}).click({trial:true});
      assert.equal(await dialog().getByText('暂时无法确认会话状态，请稍后重试。',{exact:true}).count(),0);
      await dialog().getByRole('button',{name:'取消',exact:true}).click();terminalFailure=false;recovery=undefined;
      return;
    }

    await page.getByRole('button', { name: '切换主题', exact: true }).click();
    await page.evaluate(() => (window as any).setScope({ kind: 'project' }));
    archived = { action: 'icode.entry.open', scope: { projectId: 'p' }, mode: 'new', operationId: 'archived-project-request' };
    await enter();await dialog().getByRole('button',{name:'打开原会话',exact:true}).waitFor();
    assert.equal(await dialog().getByText('待核对的旧请求',{exact:true}).count(),0);
    await dialog().getByRole('button',{name:'取消',exact:true}).click();archived=undefined;

    recoveryChecks = 0;
    conflictingOperation = { action: 'icode.entry.open', scope: { projectId: 'p' }, mode: 'new', operationId: 'other-window-request' };
    await enter();await dialog().getByRole('button', { name: '打开原会话', exact: true }).click();
    await dialog().waitFor({ state: 'hidden' });assert.equal(recoveryChecks, 2);recovery = undefined;

    waitForModel = true;
    const nextPoll = () => page.waitForRequest(request => request.method() === 'POST'
      && new URL(request.url()).pathname === '/api/bundles/team-collaboration/call-bound'
      && request.postDataJSON().action === 'icode.entry.status');
    const startWaiting = async () => {
      await enter();
      await dialog().getByRole('radio', { name: '新建会话', exact: true }).check();
      const firstStatus = nextPoll();
      await dialog().getByRole('button', { name: '新建会话', exact: true }).click({ clickCount: 2 });
      await dialog().getByText(waitingMessage, { exact: true }).first().waitFor();
      return await firstStatus;
    };
    const writesBeforeWaiting = writes().length;
    const firstPoll = await startWaiting();
    const readsDuringWaiting = calls.filter(call => call.action === 'icode.entry.preview').length;
    const recheck = dialog().getByRole('button', { name: '重新检查', exact: true });
    assert.equal(await recheck.count(), 0);
    await dialog().getByRole('button', { name: '收起窗口', exact: true }).click({ trial: true });
    const pendingBounds = await dialog().boundingBox();
    assert.ok(pendingBounds);
    await screenshot('pending-between-polls');
    const original = writes().at(-1);
    let pendingPoll = Promise.resolve(firstPoll);
    for (let round = 0; round < 2; round++) {
      assert.deepEqual((await pendingPoll).postDataJSON(), { ...original, action: 'icode.entry.status' });
      assert.equal(await recheck.count(), 0);
      assert.deepEqual(await dialog().boundingBox(), pendingBounds);
      assert.equal(await dialog().getByText(waitingMessage, { exact: true }).first().isVisible(), true);

      if (round === 0) {
        await screenshot('pending-during-poll');
        const heldCalls = calls.length;
        await page.waitForTimeout(1700);
        assert.equal(calls.length, heldCalls, 'a slow status request prevents overlap');
      }
      pendingPoll = nextPoll();
      const reply = replyToPoll!;
      holdPoll();
      reply({ status: 'pending', message: waitingMessage });
    }
    assert.deepEqual((await pendingPoll).postDataJSON(), { ...original, action: 'icode.entry.status' });
    replyToPoll!({ status: 'opened', message: '已打开' });
    await dialog().waitFor({ state: 'hidden' });
    assert.equal(writes().length, writesBeforeWaiting + 1);
    assert.equal(calls.filter(call => call.action === 'icode.entry.preview').length, readsDuringWaiting);

    holdPoll();
    await startWaiting();
    replyToPoll!();
    await dialog().getByText('正在确认会话状态', { exact: true }).first().waitFor();
    await dialog().getByRole('button', { name: '收起窗口', exact: true }).click();

    holdPoll();
    const inFlight = await startWaiting();
    const failed = page.waitForEvent('requestfailed', { predicate: request => request === inFlight });
    await dialog().getByRole('button', { name: '收起窗口', exact: true }).click();
    await failed;
    replyToPoll!({ status: 'pending', message: waitingMessage });
    const callCountAfterCancel = calls.length;
    await page.waitForTimeout(1700);
    assert.equal(calls.length, callCountAfterCancel);
    assert.equal(writes().length, writesBeforeWaiting + 3);
    assert.equal(await dialog().count(), 0);
    waitForModel = false;
    recovery={action:'icode.entry.open',scope:{projectId:'p'},mode:'new',operationId:'old-isolated-instance',previewProof:'c'.repeat(64)};
    terminalFailure=true;await page.evaluate(()=>(window as any).setScope({kind:'project'}));
    const beforeExplicit=writes().length, beforeChecks=calls.filter(c=>c.action==='icode.entry.check').length;
    await enter();await dialog().getByText('模型配置已失效，请重新选择模型。',{exact:true}).waitFor();
    assert.equal(writes().length,beforeExplicit);
    assert.equal(calls.filter(c=>c.action==='icode.entry.check').length,beforeChecks);
    await dialog().getByRole('radio',{name:'新建会话',exact:true}).click();
    await dialog().getByText('/current/new-project-root',{exact:true}).waitFor();
    await dialog().getByRole('button',{name:'新建会话',exact:true}).click();await dialog().waitFor({state:'hidden'});
    const explicit=writes().at(-1);assert.notEqual(explicit.operationId,recovery.operationId);
    assert.equal(explicit.previewProof,'b'.repeat(64));assert.equal(explicit.mode,'new');assert.deepEqual(explicit.scope,{projectId:'p'});
    assert.equal(calls.filter(c=>c.action==='icode.entry.check').length,beforeChecks);
    recovery=undefined;terminalFailure=false;
    const before=calls.length;await page.evaluate(()=>(window as any).setScope({kind:'project'},'public'));await page.waitForFunction(()=>document.querySelector<HTMLButtonElement>('[aria-label="用 Agent 处理"]')?.disabled===true);assert.equal(await dialog().count(),0);assert.equal(calls.slice(before).some(c=>c.action==='icode.entry.open'||c.action==='icode.entry.preview'),false);
  } finally { replyToPoll!(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
}

caseTest('task-wide shared progress appears in the task collaboration process without a node', { category: 'unit', reason: 'Historical node_id IS NULL progress entries must remain readable in readTask and historical task.progress.append change streams must not break poll.' }, async () => {
  const f = fixture();
  let polled = false;
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.changes.list') {
      if (polled) return { contractVersion: 1, subject: f.view.subject, access: f.view.access, changes: [], nextCursor: 'c2', hasMore: false, readSequence: f.view.readSequence };
      polled = true;
      f.view.readSequence += 1;
      return {
        contractVersion: 1,
        subject: f.view.subject,
        access: f.view.access,
        changes: [{ sequence: f.view.readSequence, kind: 'task.progress.append', reference: { kind: 'progress', id: 'task-entry-legacy', version: 1 } }],
        nextCursor: 'c2',
        hasMore: false,
        readSequence: f.view.readSequence,
      };
    }
    if (command.action === 'content.list' && (command.input as Record<string, unknown>).kind === 'progress') {
      return { content: polled ? [{ id: 'task-entry', scope: 'task' }, { id: 'task-entry-legacy', scope: 'task' }] : [{ id: 'task-entry', scope: 'task' }], hasMore: false };
    }
    if (command.action === 'content.get' && (command.input as Record<string, unknown>).id === 'task-entry') return { content: { id: 'task-entry', kind: 'progress', scope: 'task', body: { text: 'Task-wide coordination' }, actorId: 'bob', createdAt: 'now' } };
    if (command.action === 'content.get' && (command.input as Record<string, unknown>).id === 'task-entry-legacy') return { content: { id: 'task-entry-legacy', kind: 'progress', scope: 'task', body: { text: 'Historical polled coordination' }, actorId: 'bob', createdAt: 'now' } };
    return f.call(command);
  });
  await controller.select('t', 'n');
  const entry = controller.getSnapshot().tasks[0].events.find(item => item.id === 'task-entry');
  assert.equal(entry?.text, 'Task-wide coordination'); assert.equal(entry?.nodeId, '');
  await controller.poll('t');
  const polledEntry = controller.getSnapshot().tasks[0].events.find(item => item.id === 'task-entry-legacy');
  assert.equal(polledEntry?.text, 'Historical polled coordination'); assert.equal(polledEntry?.nodeId, '');
});

caseTest('task owners and authors show only names available in the current project scope', { category: 'unit', reason: 'Reproduces public and member views whose readable task facts contain an identity absent from the authorized member directory; cards, graph, requirements, results and material labels must remain readable without fetching another directory.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-visible-names-')), file = join(directory, 'ui.js'), f = fixture();
  const absent = 'a98cf003-b842-4a63-9760-a426507ea0b1';
  f.view.task.ownerId = absent; f.view.task.createdBy = absent; f.view.nodes[0].ownerId = absent; f.view.flow.nodes[0].ownerId = absent;
  const calls: Record<string, unknown>[] = [], browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const params=new URLSearchParams(location.search),known=params.get('known')==='yes',access=params.get('access')||'public',identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},regionInput={...${JSON.stringify(input)},access,nodeId:'n',page:params.get('page')||'workspace',members:known?[{id:${JSON.stringify(absent)},name:'Visible colleague'}]:[],requestIdentity:identity};mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43242/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }); return; }
      const command = route.request().postDataJSON(); calls.push(command); let result: unknown;
      if (command.action === 'content.list') result = { content: [{ id: String(command.input.kind) }], hasMore: false };
      else if (command.action === 'content.get') result = { content: { id: command.input.id, nodeId: 'n', actorId: absent, requirementRevision: 1, body: { text: command.input.kind === 'result' ? 'Original result body' : 'Original progress body' }, createdAt: '2026-11-07T00:00:00Z' } };
      else if (command.action === 'task.material.list') result = { materials: [{ materialId: 'material', version: 1, name: 'Original material', kind: 'url', state: 'published', createdBy: absent, createdAt: 'now', url: 'https://example.org/material' }], links: [], hasMore: false };
      else if (command.action === 'task.relation.list') result = { relations: [], hasMore: false };
      else result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    const mount = async (query: string) => { f.view.access = query.includes('access=public') ? 'public' : 'member'; await page.goto(`http://127.0.0.1:43242/?${query}`); await page.addScriptTag({ content: await readFile(file, 'utf8') }); };
    const publicCalls: Record<string, unknown>[] = [];
    for (const access of ['public', 'member']) {
      const before = calls.length;
      await mount(`access=${access}&page=tasks`); await page.getByRole('button', { name: /Real task/ }).waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(absent));
      await mount(`access=${access}`); await page.getByText('工作要求', { exact: true }).waitFor();
      assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(absent));
      assert.ok(await page.getByText('负责人', { exact: true }).count() > 0);
      await page.getByText('Original result body', { exact: true }).waitFor(); await page.getByRole('region', { name: '节点成果' }).getByText(/提交者 ·/).waitFor();
      await page.getByRole('tab', { name: '详情', exact: true }).click();
      await page.getByRole('region', { name: '最新材料与关联' }).getByText('Original material', { exact: true }).waitFor();
      await assertLocatorInnerText(page.locator('body'), /材料提供者/); assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(absent));
      if (access === 'public') publicCalls.push(...calls.slice(before));
    }
    await mount('access=member&known=yes'); await page.getByText('工作要求', { exact: true }).waitFor();
    assert.ok(await page.getByText('Visible colleague', { exact: true }).count() > 0);
    assert.equal(publicCalls.some(command => /member|profile|directory|session|work\.(?:prepare|start)/.test(String(command.action))), false, 'public display never widens identity or session scope');
    assert.equal(calls.some(command => /member|profile|directory|project-session|task\.session\.(?:options|link|unlink)|work\.(?:prepare|start)/.test(String(command.action))), false, 'display never widens identity or native scope');
    assert.equal(f.view.task.ownerId, absent); assert.equal(f.view.task.createdBy, absent); assert.equal(f.view.nodes[0].ownerId, absent);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('task identity labels unify on taskId and preserve trial labels without replacing machine identity', { category: 'unit', reason: 'Display abbreviation must unify UI labels onto taskId while preserving short IDs and trial labels and visibly shortening UUID and machine IDs.' }, async () => {
  const { taskDisplayId } = await import('../../../domain/team-collaboration/src/client/ui/experience-task-identity.js');
  const task = { id: 'task-6d2996f7ffece719cf29f79a7ea30b1a' };
  assert.equal(taskDisplayId(task), 'task-6d2996f7…');
  assert.equal(taskDisplayId({ id: 'd8064c9e-36da-483a-9756-5ca69c04c947' }), 'd8064c9e…');
  assert.equal(taskDisplayId({ id: 'task-short' }), 'task-short');
  const trial = { id: 'trial:20261104abcdef', trial: {} } as Parameters<typeof taskDisplayId>[0];
  assert.equal(taskDisplayId(trial), '运行 abcdef');
  assert.equal(task.id, 'task-6d2996f7ffece719cf29f79a7ea30b1a');
});

caseTest('compact task identifiers retain exact search, copy and navigation on narrow cards', { category: 'unit', reason: 'Production browser UI must expose full taskId on demand, keep owners visible, and never use an ambiguous abbreviation as a navigation identity.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-identity-browser-')), file = join(directory, 'ui.js'), f = fixture();
  const tasks = [
    { ...listedTask(f.view as unknown as TaskView), taskId: 'task-6d2996f7ffece719cf29f79a7ea30b1a', displayKey: 'task-6d2996f7ffece719cf29f79a7ea30b1a', title: 'First long task', ownerId: 'bob' },
    { ...listedTask(f.view as unknown as TaskView), taskId: 'task-6d2996f7ffece719cf29f79a7ea30b1b', displayKey: 'task-6d2996f7ffece719cf29f79a7ea30b1b', title: 'Second long task', ownerId: 'bob' },
    { ...listedTask(f.view as unknown as TaskView), taskId: 'task-short', displayKey: 'task-short', title: 'Short key task' },
  ];
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx'; import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const params=new URLSearchParams(location.search),abort=new AbortController();window.intents=[];
      mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'task-identity-test',signal:abort.signal,
      regionInput:{...${JSON.stringify({ ...input, taskId: undefined, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},page:params.get('page'),...(params.get('task')?{taskId:params.get('task'),nodeId:'n'}:{})},
      appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},
      observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:value=>window.intents.push(value)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const browserContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page = await browserContext.newPage(); page.setDefaultTimeout(5000);
    const readIds: string[] = [];
    await page.route('http://127.0.0.1:43215/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      let result: unknown;
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        const query = String((command.input as Record<string, unknown> | undefined)?.query ?? '').trim().toLowerCase();
        const matched = query
          ? tasks.filter(task => [task.taskId, task.title].some(value => value.toLowerCase().includes(query)))
          : tasks;
        result = { contractVersion: 1, tasks: matched, hasMore: false, nextCursor: null };
      }
      else if (command.action === 'task.view.get') {
        const taskId = String((command.scope as Record<string, unknown>).taskId); readIds.push(taskId);
        const task = tasks.find(task => task.taskId === taskId)!;
        result = { ...structuredClone(f.view), task, summary: task.summary };
      } else if (command.action === 'task.material.list') result = { materials: [], links: [], hasMore: false };
      else if (command.action === 'task.relation.list') result = { relations: [], hasMore: false };
      else result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    const mount = async (pageName: string, taskId = '') => { await page.goto(`http://127.0.0.1:43215/?page=${pageName}&task=${taskId}`); await page.addScriptTag({ content: await readFile(file, 'utf8') }); };
    await mount('tasks');
    const first = page.getByRole('button', { name: /First long task/ }), second = page.getByRole('button', { name: /Second long task/ });
    await first.waitFor(); await assertLocatorInnerText(first, /task-6d2996f7…/); assert.doesNotMatch(await first.innerText(), /ffece719/);
    await assertLocatorInnerText(page.getByRole('button', { name: /Short key task/ }), /task-short/);
    await page.getByRole('columnheader', { name: '任务' }).getByRole('button').click();
    const search = page.getByRole('dialog', { name: '任务筛选' }).getByRole('textbox', { name: '搜索任务', exact: true });
    await search.fill(tasks[1].taskId); await first.waitFor({ state: 'detached' }); await second.waitFor(); assert.equal(await first.count(), 0);
    await search.fill(tasks[0].taskId); await second.waitFor({ state: 'detached' }); await first.waitFor(); assert.equal(await second.count(), 0);
    await search.fill('task-6d2996f7…'); await search.press('Enter'); await second.waitFor(); await first.waitFor(); assert.equal(await first.count(), 1);
    await second.click();
    await page.waitForFunction(id => (window as unknown as { intents: { type: string; taskId: string }[] }).intents.some(intent => intent.type === 'experience.navigate' && intent.taskId === id), tasks[1].taskId);
    assert.ok(readIds.includes(tasks[1].taskId));
    await first.click();
    await page.waitForFunction(id => (window as unknown as { intents: { type: string; taskId: string }[] }).intents.some(intent => intent.type === 'experience.navigate' && intent.taskId === id), tasks[0].taskId);
    assert.ok(readIds.includes(tasks[0].taskId));

    await mount('workspace', tasks[0].taskId);
    await page.getByRole('button', { name: '查看完整任务 ID', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '查看完整任务 ID', exact: true }).count(), 1);
    assert.equal(await page.getByRole('tab', { name: '概览', exact: true }).getAttribute('aria-selected'), 'true');
    await page.setViewportSize({ width: 800, height: 1000 });
    const card = page.getByRole('button', { name: /First long task/ });
    const owner = card.getByText('Bob', { exact: true }); await owner.waitFor();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent?.includes('First long task') && button.getBoundingClientRect().width <= 270));
    const bounds = await card.boundingBox(), ownerBounds = await owner.boundingBox(), idBounds = await card.getByText('task-6d2996f7…', { exact: true }).boundingBox();
    assert.ok(bounds && ownerBounds && idBounds);
    assert.ok(bounds.width <= 270 && idBounds.x >= ownerBounds.x + ownerBounds.width, 'owner and identifier occupy separate visible columns');
    assert.ok(idBounds.x + idBounds.width <= bounds.x + bounds.width);
    assert.equal(await card.evaluate(element => element.scrollWidth > element.clientWidth), false, 'task card must not overflow horizontally');

    const identifier = page.getByRole('button', { name: '查看完整任务 ID', exact: true }); await identifier.click();
    await page.getByText(tasks[0].taskId, { exact: true }).waitFor();
    assert.equal(await page.getByText('显示编号', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '复制任务 ID', exact: true }).click();
    await page.getByRole('button', { name: '已复制', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), tasks[0].taskId);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('compact basis and activity preserve original details, proposal identity, keyboard context and source permissions', { category: 'unit', reason: 'Production and preview browser adapters render bounded literal excerpts, disclose full text on demand, preserve navigation and enforce actual proposal/source identities against controlled transport.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-reading-browser-')), file = join(directory, 'ui.js'), f = fixture();
  const changes = '列表接口新增可选字段 nextCursor。';
  const longText = `${changes}\n${'后续处理保持原接口约定，API v2 字段逐项记录。'.repeat(100)}\n原文最后一行`;
  f.view.flow.nodes[0].inputs = `列表接口约定\n${'输入原文详细约定。'.repeat(80)}`;
  f.view.requirement.scope = '完整任务范围。'.repeat(80);
  f.view.task.requirementRevision = 4; f.view.requirement.revision = 4;
  let proposalId = 'proposal-one', pending = false, sourceFailure = false;
  let observed=JSON.stringify([f.view.flow.nodes[0].inputs,proposalId,pending,f.view.access]);
  const baseCall = f.call;
  f.call = async command => {
    const commandInput = command.input as Record<string, unknown>;
    if(command.action==='task.changes.list'){
      const next=JSON.stringify([f.view.flow.nodes[0].inputs,proposalId,pending,f.view.access]);
      if(next!==observed){observed=next;f.view.readSequence++;return{contractVersion:1,subject:'alice',access:f.view.access,readSequence:f.view.readSequence,changes:[{sequence:f.view.readSequence,kind:'task.requirements.propose',reference:{taskId:'t'}}],nextCursor:'changes-'+f.view.readSequence,hasMore:false};}
      return{contractVersion:1,subject:'alice',access:f.view.access,readSequence:f.view.readSequence,changes:[],nextCursor:String(commandInput.cursor),hasMore:false};
    }

    if (command.action === 'content.list' && commandInput.kind === 'progress') return { content: Array.from({ length: 12 }, (_, i) => ({ id: `entry-${i}` })), hasMore: false };
    if (command.action === 'content.get') return { content: { id: commandInput.id, kind: 'progress', nodeId: 'n', body: { text: longText }, actorId: 'bob', createdAt: '2026-11-05T04:34:56.000Z' } };
    if (command.action === 'task.requests.list') return { items: pending ? [{ id: proposalId }] : [], hasMore: false };
    if (command.action === 'task.request.get') return { request: { requestId: proposalId, kind: 'requirements', actorId: 'bob', status: 'pending', body: { goal: '待决定的真实要求'.repeat(20), scope: '新的范围', completionCriteria: '新的完成标准' }, createdAt: '2026-11-05T04:34:56.000Z' } };
    if (command.action === 'task.source.get' && sourceFailure) throw new Error('固定来源暂时不可用');
    return baseCall(command);
  };
  f.sources.push({ linkId: 'fixed', scope: { projectId: 'p', taskId: 't' }, state: 'attached', adoptedScope: '固定采用的范围', reason: '实际采用理由', observation: { sourceRef: { provider: 'github', instance: 'github.com', repositoryId: 'repo', kind: 'issue', number: 7 }, externalVersion: 'evidence-17', digest: 'a'.repeat(64), evidence: { title: '列表接口来源', url: 'https://github.com/example/project/issues/7', state: 'open', text: '完整固定来源正文' } } });
  Object.assign(f.view.task, { hasSynchronizedSource: true });
  const projected = new LiveExperienceController(input, f.call); await projected.select('t', 'n');
  const seed = projected.getSnapshot().tasks[0]; f.calls.length = 0;
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountExperienceWithAssistant as mountProjectExperience } from './business/tests/integration/teams-assistant/assistant-ui.fixture.tsx'; import { experienceController } from './business/domain/team-collaboration/src/client/ui/experience-model.ts'; import { uiCss } from './framework/client/ui/src/styles.ts';
      const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const mode=new URLSearchParams(location.search).get('mode'), preview=mode!=='live';
      const regionInput={...${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},templateTrial:mode==='trial'};
      if(preview)experienceController('p').change(state=>{state.tasks=[{...${JSON.stringify(seed)},purpose:mode==='trial'?'template-trial':'ordinary'}];state.selectedTask='t';state.selectedNode='n';state.tab='requirements'});
      const abort=new AbortController();window.intents=[];mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'reading-test',preview,signal:abort.signal,regionInput,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:value=>window.intents.push(value)}).catch(e=>{window.renderError=String(e);document.body.dataset.fixtureError=String(e)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent', define: {BUNDLE_VERSION:'"1.0.0-test"','process.env.NODE_ENV':'"production"'} });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43216/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app" style="height:100vh"></div></body></html>' }); return; }
      if(route.request().url().includes('/api/otlp/')){await route.fulfill({json:{}});return}
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if(command.action==='icode.entry.sessions'){await route.fulfill({json:{result:{sessions:[],hasMore:false}}});return}
      if(command.action==='icode.entry.preview'){await route.fulfill({json:{result:{sharedSessions:[],projectName:'Project',recent:{exists:false,available:false,proof:'none'},newSession:{available:false,proof:'none',reason:'Agent未配置'}}}});return}
      if(command.action==='task.session.list'){await route.fulfill({json:{result:{sessions:[],nextCursor:null}}});return}
      try {
        const result = command.action === 'task.material.list' ? { materials: [], links: [], hasMore: false } : command.action === 'task.relation.list' ? { relations: [], hasMore: false } : await f.call(command);
        await route.fulfill({ json: { result } });
      } catch (cause) { await route.fulfill({ status: 503, json: { error: cause instanceof Error ? cause.message : String(cause) } }); }
    });
    const mount = async (mode: string) => { await page.goto(`http://127.0.0.1:43216/?mode=${mode}`); await page.addScriptTag({ content: await readFile(file, 'utf8') }); await page.getByRole('button', { name: '记录进展', exact: true }).waitFor().catch(async error=>{console.log('reading fixture',await page.locator('body').innerText(),await page.evaluate(()=>(window as any).renderError));throw error}); };
    const recordName = `查看详情：${changes}`;
    const nodeRecordName = '查看详情：进展';
    const close = async (name?: string) => { const dialog = page.getByRole('dialog', name ? { name, exact: true } : {}); await dialog.getByRole('button', { name: 'Close', exact: true }).click(); await dialog.waitFor({ state: 'hidden' }); };
    for (const mode of ['live', 'preview', 'trial']) {
      await mount(mode);
      const inputRow = page.getByRole('button', { name: '查看详情：节点输入', exact: true });
      await inputRow.waitFor();
      assert.equal(await page.getByText(longText, { exact: true }).count(), 0);
      assert.equal(await page.getByText(f.view.flow.nodes[0].inputs, { exact: true }).count(), 0);
      await page.getByRole('tab', { name: '详情', exact: true }).click();
      const record = page.getByRole('button', { name: nodeRecordName, exact: true }).first();
      await assertLocatorInnerTextContains(page.locator('#task-activity-feed'), '11/05');
      assert.equal((await page.locator('#task-activity-feed').innerText()).includes('2026-11-05T'), false);
      await record.focus(); await page.keyboard.press('Enter');
      await page.getByRole('dialog').getByText(longText, { exact: true }).waitFor();
      await page.getByRole('dialog').getByText(/2026-11-05/).waitFor();
      await close();
      await page.waitForFunction(id => document.activeElement?.getAttribute('data-reading-id') === id, await record.getAttribute('data-reading-id'));
      assert.equal(await page.getByRole('tab', { name: '详情', exact: true }).getAttribute('aria-selected'), 'true');
      await page.getByRole('tab', { name: '流程', exact: true }).click();
      assert.deepEqual(await page.evaluate(() => (window as unknown as { intents: unknown[] }).intents), []);
      await inputRow.focus(); await page.keyboard.press('Space');
      await page.getByRole('dialog').getByText(f.view.flow.nodes[0].inputs, { exact: true }).waitFor(); await close();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '查看详情：节点输入');
      await page.getByRole('tab', { name: '详情', exact: true }).click();
      await page.getByRole('button', { name: nodeRecordName, exact: true }).first().click();
      await page.getByRole('dialog').getByText(longText, { exact: true }).waitFor(); await close();
      assert.equal(await page.getByRole('tab', { name: '详情', exact: true }).getAttribute('aria-selected'), 'true');
      await page.getByRole('tab', { name: '流程', exact: true }).click();
    }
    await mount('live');
    assert.equal(f.calls.filter(command => command.action === 'task.source.get').length, 0, 'fixed evidence is not fetched before details open');
    assert.equal(f.calls.filter(command => command.action === 'task.sync-source.get' && (command.input as Record<string, unknown>).includeBody === true).length, 0);
    await page.getByRole('button', { name: '查看详情：列表接口来源', exact: true }).click();
    await page.getByRole('dialog').getByText('完整固定来源正文', { exact: true }).waitFor();
    await page.getByRole('dialog').getByText('固定采用依据', { exact: true }).waitFor(); await close();
    await page.getByRole('button', { name: '查看详情：Issue', exact: true }).click();
    await page.getByRole('dialog').getByText('Full issue body', { exact: true }).waitFor();
    await page.getByRole('dialog').getByText('同步来源正文', { exact: true }).waitFor(); await close();
    sourceFailure = true;
    await page.getByRole('button', { name: '查看详情：列表接口来源', exact: true }).click();
    await page.getByRole('dialog').getByText('固定来源暂时不可用', { exact: true }).waitFor();
    await page.getByRole('dialog').getByRole('link', { name: '打开来源', exact: true }).waitFor(); await close(); sourceFailure = false;
    assert.equal(await page.getByText('待决定', { exact: true }).count(), 0, 'ordinary requirement/source revisions do not invent a review action');
    await page.screenshot({ path: join(directory, 'desktop.png'), fullPage: true });
    const nodeInputs = f.view.flow.nodes[0].inputs; f.view.flow.nodes[0].inputs = '{}';
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('button', { name: '查看详情：节点输入', exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('button', { name: '查看详情：{}', exact: true }).count(), 0);
    f.view.flow.nodes[0].inputs = nodeInputs;
    pending = true; await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).waitFor();
    await page.getByText('待决定', { exact: true }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '展开任务列表', exact: true }).waitFor();
    const proposalBounds = await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).boundingBox();
    const statusBounds = await page.getByText('待决定', { exact: true }).boundingBox();
    assert.ok(proposalBounds && statusBounds && statusBounds.x >= proposalBounds.x && statusBounds.x + statusBounds.width <= proposalBounds.x + proposalBounds.width + 1, JSON.stringify({proposalBounds,statusBounds}));
    await page.screenshot({ path: join(directory, 'narrow.png'), fullPage: true });
    await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '确认生效', exact: true }).waitFor();
    proposalId = 'proposal-two'; await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    pending = false; await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: '切换 Teams 助手', exact: true }).click();
    await page.getByRole('tab', { name: '操作记录', exact: true }).click();
    const mobileRecords = page.locator('.global-tool-panel').getByRole('button', { name: recordName, exact: true });
    await mobileRecords.last().scrollIntoViewIfNeeded(); await mobileRecords.last().focus();
    const before = await page.locator('[aria-label="助手内容"]').evaluate(element => element.scrollTop);
    await page.keyboard.press('Enter');
    await page.getByRole('dialog').getByText(longText, { exact: true }).waitFor();
    await page.locator('.global-tool-panel').waitFor({ state: 'hidden' });
    assert.equal(await page.getByRole('dialog').count(), 1);
    await page.keyboard.press('Escape');
    await page.locator('.global-tool-panel').getByRole('button', { name: recordName, exact: true }).last().waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('data-reading-id') === 'progress:entry-0');
    assert.equal(await page.locator('[aria-label="助手内容"]').evaluate(element => element.scrollTop), before);
    const reads = f.calls.filter(command => command.action === 'task.source.get' || command.action === 'task.sync-source.get').length;
    f.view.access = 'public'; await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.getByLabel(/^节点状态：.*，只读$/).waitFor();
    assert.equal(await page.getByRole('combobox', { name: '节点状态', exact: true }).count(), 0);
    assert.equal(f.calls.filter(command => command.action === 'task.source.get' || command.action === 'task.sync-source.get').length, reads);
    assert.equal(await page.getByRole('button', { name: '查看详情：列表接口来源', exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('proposal decisions reject a replaced request identity', { category: 'unit', reason: 'The detail action must decide the proposal actually shown, even when a refresh replaces a request with identical text.' }, async () => {
  for (const kind of ['requirements', 'flow', 'type']) {
    const f = fixture(); let requestId = 'original';
    const controller = new LiveExperienceController(input, async command => {
      if (command.action === 'task.requests.list') return { items: [{ id: requestId }], hasMore: false };
      if (command.action === 'task.request.get') return { request: { requestId, kind, nodeId: null, actorId: 'bob', status: 'pending', body: { goal: 'Same goal', scope: 'Same scope', completionCriteria: 'Same evidence', nodes: [], edges: [], typeConfiguration: { type: { name: '问题修复' } }, defaultTemplate: {}, flow: { nodes: [{ nodeId: 'proposed', title: 'Configured node', required: true, ownerId: 'alice', impact: 'keep' }], edges: [] } }, createdAt: 'now' } };
      return f.call(command);
    });
    await controller.select('t', 'n');
    const shown = kind === 'requirements' ? controller.getSnapshot().tasks[0].requirementProposal! : kind === 'type' ? controller.getSnapshot().tasks[0].typeProposal! : controller.getSnapshot().tasks[0].workflowProposal!;
    requestId = 'replacement'; await controller.refresh('t');
    assert.throws(() => kind === 'requirements' ? controller.confirmRequirements(input, 't', true, shown.requestId) : kind === 'type' ? controller.confirmType('t', true, shown.requestId!) : controller.confirmWorkflow(input, 't', true, shown.requestId), /待决定内容已变化/);
    assert.equal(f.calls.some(command => command.action === 'task.change.decide'), false);
  }
});

caseTest('task association retries survive reload with the exact link and operation and never advance task state', {category:'unit',reason:'A lost association response must not create a second link after reload or permit another write until the original command is recovered.'},async()=>{
  const {SessionAssociationOperation}=await import('../../../domain/team-collaboration/src/client/ui/session-association-operation.js')
  const values=new Map<string,string>(), storage={getItem:(key:string)=>values.get(key)??null,setItem:(key:string,value:string)=>{values.set(key,value)},removeItem:(key:string)=>{values.delete(key)}}
  const scope={projectId:'p',taskId:'t',nodeId:'n'}, calls:Record<string,unknown>[]=[], command={action:'task.session.link',scope:{...scope,linkId:'fixed-link'},operationId:'fixed-operation',sessionId:'project-session',roundId:'round'}
  const first=new SessionAssociationOperation('key',storage,scope,async c=>{calls.push(c);throw new Error('response lost')})
  await assert.rejects(first.execute(command),/response lost/)
  const reopened=new SessionAssociationOperation('key',storage,scope,async c=>{calls.push(c);return {projectSessionId:'project-session'}})
  await assert.rejects(reopened.execute({...command,operationId:'different'}),/原关联操作/)
  await reopened.execute(); assert.deepEqual(calls,[command,command]); assert.equal(values.size,0)
  const unlink={action:'task.session.unlink',scope:command.scope,operationId:'unlink-original'}
  await assert.rejects(new SessionAssociationOperation('key',storage,scope,async()=>{throw new Error('lost unlink')}).execute(unlink),/lost unlink/)
  await new SessionAssociationOperation('key',storage,scope,async c=>{assert.deepEqual(c,unlink);return {detached:true}}).execute()
  assert.equal(values.size,0); assert.equal(calls.some(c=>/progress|complete|start/.test(String(c.action))),false)
})

caseTest('complex multi-stage workflow renders stage headers, edge badges, neighbor strip, and topological collapsed stepper', { category: 'unit', reason: 'Chromium exercises the shared WorkflowCanvas and ProjectExperience against a multi-lane, conditional, information, and rework DAG without claiming backend persistence.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'complex-workflow-ux-')), file = join(directory, 'ui.js'), f = fixture();
  const mkNode = (nodeId: string, title: string, state: 'pending' | 'in-progress' | 'completed' | 'not-applicable') => {
    const decisionId = state === 'completed' ? `d-${nodeId}` : null;
    const applicabilityDecisionId = state === 'not-applicable' ? `ad-${nodeId}` : null;
    if (decisionId) f.decisions.set(decisionId, { decisionId, kind: 'node.complete', actorId: 'alice', createdAt: 'now', body: { resultId: `res-${nodeId}` } });
    if (applicabilityDecisionId) f.decisions.set(applicabilityDecisionId, { decisionId: applicabilityDecisionId, kind: 'node.applicability', actorId: 'alice', createdAt: 'now', body: { verification: 'owner-attested', verdict: 'not-applicable', reason: '公有云免专网', requirementRevision: 1, flowRevision: 1, policyRevision: 1, sources: [] } });
    return {
      nodeId, title, ownerId: 'alice', required: true, active: true, revision: 1,
      round: { roundId: `r-${nodeId}`, roundNo: 1, cycle: 1, state, decisionId, applicabilityDecisionId },
    };
  };
  const mkDef = (nodeId: string, title: string, join: 'all' | 'any' = 'all') => ({
    nodeId, title, required: true, ownerId: 'alice', impact: 'keep', join, instructions: `${title} 要求`, inputs: '上游交付物', outputs: '验收报告', completion: '通过验证', confirmation: '负责人确认',
  });
  f.view.nodes = [
    mkNode('spec', '架构定稿', 'completed'),
    mkNode('client', '客户端改造', 'in-progress'),
    mkNode('kms', '服务端托管', 'completed'),
    mkNode('sec', '渗透基线', 'completed'),
    mkNode('int', '端到端联调', 'pending'),
    mkNode('hsm', '专有云加密机', 'not-applicable'),
    mkNode('mig', '在线双写迁移', 'pending'),
    mkNode('gate', '红蓝对抗门禁', 'pending'),
  ];
  f.view.flow.nodes = [
    mkDef('spec', '架构定稿'),
    mkDef('client', '客户端改造'),
    mkDef('kms', '服务端托管'),
    mkDef('sec', '渗透基线'),
    mkDef('int', '端到端联调', 'all'),
    mkDef('hsm', '专有云加密机'),
    mkDef('mig', '在线双写迁移'),
    mkDef('gate', '红蓝对抗门禁', 'any'),
  ];
  f.view.flow.edges = [
    { id: 'e1', from: 'spec', to: 'client', kind: 'dependency' },
    { id: 'e2', from: 'spec', to: 'kms', kind: 'dependency' },
    { id: 'e3', from: 'spec', to: 'sec', kind: 'dependency' },
    { id: 'e4', from: 'spec', to: 'int', kind: 'information' },
    { id: 'e5', from: 'client', to: 'int', kind: 'dependency' },
    { id: 'e6', from: 'kms', to: 'int', kind: 'dependency' },
    { id: 'e7', from: 'sec', to: 'int', kind: 'dependency' },
    { id: 'e8', from: 'kms', to: 'hsm', kind: 'conditional', condition: { nodeId: 'kms', output: 'cloudMode', equals: 'private' } },
    { id: 'e9', from: 'sec', to: 'mig', kind: 'conditional', condition: { nodeId: 'sec', output: 'hasLegacy', equals: true } },
    { id: 'e10', from: 'int', to: 'gate', kind: 'dependency' },
    { id: 'e11', from: 'mig', to: 'gate', kind: 'dependency' },
    { id: 'e12', from: 'gate', to: 'int', kind: 'rework' },
  ] as unknown as typeof f.view.flow.edges;
  const projected = new LiveExperienceController(input, f.call);
  await projected.select('t', 'int');
  const seed = projected.getSnapshot().tasks[0];
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import { mountExperienceWithAssistant as mountProjectExperience } from './business/tests/integration/teams-assistant/assistant-ui.fixture.tsx'; import { experienceController } from './business/domain/team-collaboration/src/client/ui/experience-model.ts'; import { uiCss } from './framework/client/ui/src/styles.ts';
      const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const regionInput=${JSON.stringify({ ...input, requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })};
      experienceController('p').change(state=>{state.tasks=[${JSON.stringify(seed)}];state.selectedTask='t';state.selectedNode='int';state.tab='requirements'});
      const abort=new AbortController();window.intents=[];mountProjectExperience(document.getElementById('app'),{state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),contributionId:'complex-ux-test',preview:true,signal:abort.signal,regionInput,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:value=>window.intents.push(value)}).catch(e=>{window.renderError=String(e)});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent', define: { BUNDLE_VERSION: '"1.0.0-test"', 'process.env.NODE_ENV': '"production"' } });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43219/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="app" style="height:100vh"></div></body></html>' }); return; }
      if (route.request().url().includes('/api/otlp/')) { await route.fulfill({ json: {} }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'icode.entry.preview') { await route.fulfill({ json: { result: { sharedSessions: [], projectName: 'Project', recent: { exists: false, available: false, proof: 'none' }, newSession: { available: false, proof: 'none', reason: 'Agent未配置' } } } }); return; }
      if (command.action === 'task.session.list') { await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } }); return; }
      const result = command.action === 'task.material.list' ? { materials: [], links: [], hasMore: false } : command.action === 'task.relation.list' ? { relations: [], hasMore: false } : await f.call(command);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:43219/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const canvas = page.getByRole('region', { name: '任务流画布', exact: true });
    await canvas.waitFor();
    await canvas.getByText('阶段 2 · 并行 3', { exact: true }).waitFor();
    await canvas.getByText('汇聚3', { exact: true }).waitFor();
    await canvas.getByText('任一', { exact: true }).waitFor();
    await canvas.getByText('◇ 条件').first().waitFor();
    await canvas.getByText('⇢ 信息').first().waitFor();
    await canvas.getByText('↺ 返工').first().waitFor();
    await canvas.getByRole('button', { name: '展开全高画布', exact: true }).click();
    await canvas.getByRole('button', { name: '恢复紧凑画布高度', exact: true }).waitFor();
    const topology = page.locator('[aria-label="节点上下游脉络"]');
    await topology.waitFor();
    await topology.getByText('汇聚：需全部 3 项前置完成', { exact: true }).waitFor();
    await topology.getByRole('button', { name: /↺ 返工 · 红蓝对抗门禁/ }).click();
    await page.locator('[data-workspace-node-title]', { hasText: '红蓝对抗门禁' }).waitFor();
    await page.getByRole('button', { name: '收起任务流', exact: true }).click();
    const stepper = page.locator('[aria-label="紧凑任务流步骤"]');
    await stepper.waitFor();
    assert.ok((await stepper.getByText('并行', { exact: true }).count()) >= 2);
    await stepper.getByRole('button', { name: '客户端改造' }).click();
    await page.locator('[data-workspace-node-title]', { hasText: '客户端改造' }).waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('launch modal in node sessions tab survives retained region updates and same-node task revision refreshes', {
  category: 'unit',
  reason: 'Verifies ScopedICode and LiveSessionPanel keep an open modal and in-flight new-session preview intact across Region.update context churn and background task/node revision polling, while closing cleanly on explicit dismiss or node switch.',
  timeout: 30000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-launch-refresh-')), file = join(directory, 'ui.js'), f = fixture();
  const secondNode = { ...f.view.nodes[0], nodeId: 'n2', title: 'Second node' };
  f.view.nodes.push(secondNode);
  f.view.flow.nodes.push({ ...f.view.flow.nodes[0], nodeId: 'n2', title: 'Second node' });
  const browser = await launchTestBrowser();
  let holdNew = true, releaseNew: (() => void) | undefined, markNew: (() => void) | undefined;
  let newReady = new Promise<void>(resolve => { markNew = resolve; });
  let previewNewCount = 0, sessionListCount = 0, pushRevision = false;
  const openCalls: Record<string, unknown>[] = [];
  try {
    await build({
      stdin: {
        contents: `import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.ts';
          import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
          let value = ${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })};
          const listeners = new Set();
          let snapshot = { input: value, context: {} };
          const publish = (nextInput, nextContext = {}) => { value = nextInput; snapshot = { input: value, context: nextContext }; for (const listener of listeners) listener(); };
          window.pushRegionUpdate = patch => publish({ ...value, ...patch }, { updatedAt: Date.now() });
          mountProjectExperience(document.getElementById('app'), {
            state: projectStateFixture(identity, 'team', 'p'),
            contributionId: 'launch-refresh-test',
            signal: new AbortController().signal,
            regionInput: value,
            inputs: { read: () => snapshot, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } },
            appearance: { mode: () => 'light', subscribe: () => () => {} },
            setDirty: () => {},
            reportError: e => { window.renderError = String(e); },
            observation: {
              tracedJson: async (_n, u, i) => { const response = await fetch(u, i); return { response, value: await response.json() }; },
              tracedFetch: (_n, u, i) => fetch(u, i),
            },
            emitIntent: intent => { if (intent.type === 'experience.navigate') publish({ ...value, taskId: intent.taskId, nodeId: intent.nodeId }); },
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } }); page.setDefaultTimeout(8000);
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43255/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const wire = route.request().postDataJSON() as Record<string, unknown>
      if (wire.action === 'ui.result') {
        await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
        return
      }
      const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
      if (command.action === 'project-session.list') { await route.fulfill({ json: { result: operations.submit(async () => ({ sessions: [] })) } }); return; }
      if (command.action === 'task.session.list') { sessionListCount++; await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } }); return; }
      if (command.action === 'icode.entry.sessions') { await route.fulfill({ json: { result: { sessions: [], hasMore: false } } }); return; }
      if (command.action === 'icode.entry.preview') {
        if (command.part === 'new') {
          previewNewCount++;
          markNew?.();
          if (holdNew) await new Promise<void>(resolve => { releaseNew = resolve; });
        }
        await route.fulfill({ json: { result: { projectName: 'Project', taskTitle: f.view.task.title, nodeTitle: 'Node', ...(command.part !== 'new' ? { recent: { exists: false, available: false, proof: 'a'.repeat(64) } } : {}), ...(command.part !== 'recent' ? { newSession: { available: true, proof: 'b'.repeat(64), cwd: '/work/repo', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' } } : {}) } } });
        return;
      }
      if (command.action === 'icode.entry.open') { openCalls.push(command); await route.fulfill({ json: { result: { status: 'opened', message: '已打开' } } }); return; }
      if (command.action === 'task.changes.list' && pushRevision) {
        pushRevision = false;
        f.view.task.revision++;
        f.view.nodes[0].revision++;
        f.view.readSequence++;
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', changes: [{ sequence: f.view.readSequence, kind: 'node.assign', nodeId: 'n' }], readSequence: f.view.readSequence, nextCursor: `c-${f.view.readSequence}`, hasMore: false } } });
        return;
      }
      if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      await route.fulfill({ json: { result: await f.call(command) } });
    });
    await captureEntryFacts(page);
    await page.goto('http://127.0.0.1:43255/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('tab', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    const modal = page.getByRole('dialog', { name: '启动协作会话' });
    await modal.waitFor();
    await newReady;
    await modal.getByRole('radio', { name: '新建会话', exact: true }).click();
    assert.equal(await modal.getByRole('button', { name: '新建会话', exact: true }).isDisabled(), true);
    const linksBefore = sessionListCount;

    pushRevision = true;
    const refreshed = await observeBrowserReads(page, { action: 'task.view.get' });
    const focusPoll = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.view.get');
    await page.evaluate(() => {
      (window as any).pushRegionUpdate({ project: { id: 'p', name: 'Project v2', description: 'updated', teamId: 'team', teamName: 'Team', repositories: [], repository: '', repositoryUrl: '', ownerId: 'alice', isPublic: false, localPath: '/work/repo' } });
      window.dispatchEvent(new Event('focus'));
    });
    await focusPoll;
    await refreshed();
    assert.equal(pushRevision, false, 'the background changes poll must have supplied the new revision');
    assert.equal(await modal.count(), 1, 'modal stays mounted after retained update and task revision refresh');
    assert.equal(previewNewCount, 1, 'in-flight preview is not aborted or restarted on Region.update');
    assert.equal(sessionListCount, linksBefore, 'LiveSessionPanel does not re-fetch sessions on wrapper context updates');

    holdNew = false;
    releaseNew!();
    await page.waitForFunction(() => !document.querySelector('[role="dialog"] button.ant-btn-primary')?.hasAttribute('disabled'));
    await modal.getByRole('button', { name: '新建会话', exact: true }).click();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(openCalls.length, 1);
    assert.deepEqual(openCalls[0].scope, { projectId: 'p', taskId: 't', nodeId: 'n' });
    assert.equal(openCalls[0].mode, 'new');

    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await modal.waitFor();
    await modal.getByRole('button', { name: '取消', exact: true }).click();
    await modal.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '新建会话', exact: true }).click();
    await modal.waitFor();
    await page.evaluate(() => (window as any).pushRegionUpdate({ nodeId: 'n2' }));
    await modal.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { releaseNew?.(); await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('stale task cursor snapshot-required recovers in-place without resetting tabs or swallowing non-409 errors', {
  category: 'unit',
  reason: 'Verifies bounded snapshot recovery for both client-protocol snapshotRequired envelopes and 409 snapshot-required errors, stale-cursor reset on manual reload, bounded pagination restart, and localized surfacing of non-409/non-snapshot errors.',
}, async () => {
  const f = fixture(), base = f.call;
  let snapshotVersion = 1;
  let changesMode: 'ok' | 'envelope-snapshot' | 'error-409-code' | 'error-409-legacy' | 'error-403' | 'error-409-conflict' | 'error-500' = 'ok';
  let requestPageFailures = 1;
  let viewReads = 0;
  const seenCursors: string[] = [];
  const controller = new LiveExperienceController(input, async command => {
    const body = (command.input ?? {}) as Record<string, unknown>;
    if (command.action === 'task.view.get') {
      viewReads++;
      const view = structuredClone(await base(command)) as TaskView;
      view.snapshotCursor = `cursor-v${snapshotVersion}`;
      view.task.title = `Real task v${snapshotVersion}`;
      return view;
    }
    if (command.action === 'task.requests.list' && body.cursor === 'req-page-1' && requestPageFailures > 0) {
      requestPageFailures--;
      throw new ProjectRequestError('business request failed (409): invalid page cursor', 409, true, 'snapshot-required');
    }
    if (command.action === 'task.requests.list' && !body.cursor && requestPageFailures === 1) {
      return { contractVersion: 1, items: [], nextCursor: 'req-page-1', hasMore: true, readSequence: 1 };
    }
    if (command.action === 'task.changes.list') {
      seenCursors.push(String(body.cursor));
      if (changesMode === 'envelope-snapshot') {
        changesMode = 'ok';
        snapshotVersion++;
        return { contractVersion: 1, snapshotRequired: true };
      }
      if (changesMode === 'error-409-code') {
        changesMode = 'ok';
        snapshotVersion++;
        throw new ProjectRequestError('business request failed (409): cursor scope or authorization changed; obtain a new snapshot', 409, true, 'snapshot-required');
      }
      if (changesMode === 'error-409-legacy') {
        changesMode = 'ok';
        snapshotVersion++;
        throw new ProjectRequestError('business request failed (409): cursor scope or authorization changed; obtain a new snapshot', 409, true);
      }
      if (changesMode === 'error-403') throw new ProjectRequestError('business request failed (403): project is not visible', 403, true, 'forbidden');
      if (changesMode === 'error-409-conflict') throw new ProjectRequestError('business request failed (409): task or node has changed', 409, true, 'revision-conflict');
      if (changesMode === 'error-500') throw new ProjectRequestError('business request failed (500): internal error', 500, true);
      return { contractVersion: 1, subject: 'alice', access: 'member', readSequence: 1, changes: [], nextCursor: String(body.cursor), hasMore: false };
    }
    return base(command);
  });

  await controller.select('t', 'n');
  assert.equal(requestPageFailures, 0, 'mid-pagination 409 snapshot-required restarts page 1 cleanly');
  controller.change(state => { state.tab = 'process'; });
  controller.draft('progress', { text: '未提交草稿' });

  changesMode = 'envelope-snapshot';
  const readsBeforeEnvelope = viewReads;
  await controller.poll('t');
  assert.equal(viewReads, readsBeforeEnvelope + 1, 'exactly one bounded resnapshot per poll');
  assert.equal(controller.getSnapshot().tasks[0].title, 'Real task v2');
  assert.equal(controller.getSnapshot().tab, 'process', 'active sub-tab is preserved');
  assert.equal(controller.getSnapshot().drafts.progress.text, '未提交草稿', 'unsaved draft is preserved');
  assert.equal(controller.getSnapshot().error, undefined);
  await controller.poll('t');
  assert.equal(seenCursors.at(-1), 'cursor-v2', 'subsequent poll advances to the fresh snapshot cursor');

  changesMode = 'error-409-code';
  await controller.poll('t');
  assert.equal(controller.getSnapshot().tasks[0].title, 'Real task v3');
  assert.equal(controller.getSnapshot().tab, 'process');
  await controller.poll('t');
  assert.equal(seenCursors.at(-1), 'cursor-v3');

  changesMode = 'error-409-legacy';
  await controller.poll('t');
  assert.equal(controller.getSnapshot().tasks[0].title, 'Real task v4');
  await controller.poll('t');
  assert.equal(seenCursors.at(-1), 'cursor-v4');

  let wake = () => {};
  const stop = controller.start({ hidden: () => false, listen: listener => { wake = listener; return () => { wake = () => {}; }; } });
  try {
    changesMode = 'error-403';
    await assert.rejects(controller.poll('t'), err => err instanceof ProjectRequestError && err.status === 403);
    wake();
    assert.equal(
      await waitFor(() => controller.getSnapshot().error, error => error === '当前账号无权访问该内容或执行此操作', 'localized 403 error'),
      '当前账号无权访问该内容或执行此操作',
    );

    changesMode = 'error-409-conflict';
    wake();
    assert.equal(
      await waitFor(() => controller.getSnapshot().error, error => error === '任务或节点已被更新，请重新读取后再试', 'localized 409 error'),
      '任务或节点已被更新，请重新读取后再试',
    );

    changesMode = 'error-500';
    wake();
    assert.equal(
      await waitFor(() => controller.getSnapshot().error, error => error === '服务暂时不可用，请稍后重试', 'localized 500 error'),
      '服务暂时不可用，请稍后重试',
    );

    changesMode = 'ok';
    snapshotVersion++;
    await controller.select('t', 'n');
    assert.equal(controller.getSnapshot().error, undefined);
    await controller.poll('t');
    assert.equal(seenCursors.at(-1), 'cursor-v5', 'manual reload after error replaces stale cursor');
  } finally {
    stop();
  }

  assert.equal(
    formatExperienceError(new ProjectRequestError('business request failed (409): cursor scope or authorization changed; obtain a new snapshot', 409, true, 'snapshot-required')),
    '任务范围或权限已变化，请重新读取最新状态',
  );
  assert.equal(formatExperienceError(new Error('task list failed')), 'task list failed');
  assert.equal(
    formatExperienceError(new ProjectRequestError('business request failed (422): any-join requires at least one active completed prerequisite', 422, false)),
    '任一汇聚（any-join）节点至少需要一个已完成的活跃前置节点',
  );
  assert.equal(
    formatExperienceError(new ProjectRequestError('business request failed (422): mixed all-join conditions require explicit flow rearrangement', 422, false)),
    '全汇聚（all-join）节点存在未满足或不适用的前置分支，请先显式调整任务流程',
  );
  assert.equal(
    formatExperienceError(new ProjectRequestError('business request failed (422): completed downstream nodes require explicit impact or reopening', 422, false)),
    '已完成的下游节点受本次变更影响，请同时为其选择影响策略或重新打开',
  );
});

caseTest('task error presentation identifies the observed transport failure without hiding validation or permission failures', {
  category: 'unit',
  reason: 'Exercises the actual formatter with the observed Core HTTP400 transport message and keeps unrelated errors, native error identity and raw diagnostics intact.',
}, () => {
  const transport = new ProjectRequestError('fetch failed', 400, true);
  assert.equal(formatExperienceError(transport), '请求未能完成，请重新读取最新状态');
  const traceId = 'c4c1ef3b9ef14686a9f50c5533a6055e';
  const response = new Response(null, { status: 400 });
  attachDiagnosticTraceId(response, traceId);
  assert.equal(withDiagnosticId(transport, response), transport);
  assert.equal(formatExperienceError(transport), '请求未能完成，请重新读取最新状态（诊断 ID：' + traceId + '）');
  assert.equal(transport.message, 'fetch failed');
  assert.equal(transport.status, 400);
  assert.equal(formatExperienceError(new ProjectRequestError('business request failed (400): fetch failed', 400, true)), '请求未能完成，请重新读取最新状态');
  assert.equal(formatExperienceError(new ProjectRequestError('required input is missing', 400, true)), 'required input is missing');
  assert.equal(formatExperienceError(new ProjectRequestError('validation failed: fetch failed', 400, true)), 'validation failed: fetch failed');
  assert.equal(formatExperienceError(new ProjectRequestError('fetch failed', 403, true)), 'fetch failed');
  assert.equal(formatExperienceError(new Error('fetch failed')), 'fetch failed');
});

caseTest('team-collaboration client plugin converts only 409 snapshot-required on task.changes.list into a protocol resnapshot directive', {
  category: 'unit',
  reason: 'Verifies the client plugin boundary emits { contractVersion: 1, snapshotRequired: true } exclusively for status=409 code=snapshot-required on task.changes.list while re-throwing 403, non-snapshot 409, and 500 errors unmodified.',
}, async () => {
  const { Context } = await import('@deepseek-ai/cordis');
  const hadVersion = Object.prototype.hasOwnProperty.call(globalThis, 'BUNDLE_VERSION');
  const previousVersion = (globalThis as Record<string, unknown>).BUNDLE_VERSION;
  (globalThis as Record<string, unknown>).BUNDLE_VERSION = 'test-1';
  const { default: teamCollaboration } = await import('../../../domain/team-collaboration/src/client/index.js');
  const dataDir = mkdtempSync(join(tmpdir(), 'icode-tc-client-409-'));
  const ctx = new Context();
  let provided: { call(input: unknown, callPlugin?: (target: string, command: unknown) => Promise<unknown>): Promise<unknown> } | undefined;
  const fakeCtx = Object.assign(ctx, {
    logger: () => ({ warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }),
    observe: { run: async (_name: string, _attrs: unknown, work: () => Promise<unknown>) => work() },
    provide: (_name: string, service: typeof provided) => { provided = service; },
  });
  teamCollaboration(fakeCtx as never, { dataDir, businessUrl: 'http://127.0.0.1:45832' } as never);
  assert.ok(provided);
  const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` };
  const changesCommand = { contractVersion: 1, action: 'task.changes.list', scope: { projectId: 'p', taskId: 't' }, input: { cursor: 'stale', limit: 20 } };
  let serverError: Error | undefined;
  const callPlugin = async (_target: string, command: unknown) => {
    if ((command as { action?: string }).action === 'request-identity') return identity;
    if (serverError) throw serverError;
    return { contractVersion: 1, subject: 'alice', access: 'member', changes: [], nextCursor: 'next', hasMore: false, readSequence: 1 };
  };
  try {
    serverError = Object.assign(new Error('business request failed (409): cursor scope or authorization changed; obtain a new snapshot'), { status: 409, code: 'snapshot-required' });
    assert.deepEqual(await provided.call(changesCommand, callPlugin), { contractVersion: 1, snapshotRequired: true });

    serverError = Object.assign(new Error('business request failed (409): task or node has changed'), { status: 409, code: 'revision-conflict' });
    await assert.rejects(() => provided!.call(changesCommand, callPlugin), (err: Error & { status?: number; code?: string }) => err.status === 409 && err.code === 'revision-conflict');

    serverError = Object.assign(new Error('business request failed (403): project is not visible'), { status: 403, code: 'forbidden' });
    await assert.rejects(() => provided!.call(changesCommand, callPlugin), (err: Error & { status?: number }) => err.status === 403);

    serverError = Object.assign(new Error('business request failed (500): database unavailable'), { status: 500 });
    await assert.rejects(() => provided!.call(changesCommand, callPlugin), (err: Error & { status?: number }) => err.status === 500);
  } finally {
    await ctx.fiber.dispose();
    const { rm: removeDir } = await import('node:fs/promises');
    await removeDir(dataDir, { recursive: true, force: true });
    if (hadVersion) (globalThis as Record<string, unknown>).BUNDLE_VERSION = previousVersion;
    else delete (globalThis as Record<string, unknown>).BUNDLE_VERSION;
  }
});

caseTest('requirement proposal submits completed-node impact policy, displays versions cleanly, and confirms without an empty drawer shell', { category: 'unit', reason: 'Browser UI verifies member requirement-change proposals only send impacts for completed nodes, owner approval shows unified fields/feedback and closes cleanly, and the read-only requirement drawer shows version and unified labels.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'req-proposal-impact-')), file = join(directory, 'ui.js'), f = fixture();
  f.decisions.set('d-analysis', { decisionId: 'd-analysis', kind: 'node.complete', actorId: 'alice', createdAt: '2026-11-25T08:00:00.000Z', body: { resultId: 'res-analysis' } });
  f.view.nodes = [
    { nodeId: 'analysis', title: '需求分析', ownerId: 'alice', active: true, required: true, revision: 2, round: { roundId: 'r-analysis', roundNo: 1, cycle: 1, state: 'completed', decisionId: 'd-analysis', applicabilityDecisionId: null } },
    { nodeId: 'impl', title: '方案实现', ownerId: 'bob', active: true, required: true, revision: 1, round: { roundId: 'r-impl', roundNo: 1, cycle: 1, state: 'in-progress', decisionId: null, applicabilityDecisionId: null } },
  ];
  f.view.flow.nodes = [
    { nodeId: 'analysis', title: '需求分析', ownerId: 'alice', required: true, impact: 'keep', join: 'all', instructions: '分析需求', inputs: '', outputs: '分析结论', completion: '产出方案', confirmation: '负责人确认' },
    { nodeId: 'impl', title: '方案实现', ownerId: 'bob', required: true, impact: 'keep', join: 'all', instructions: '实现功能', inputs: '', outputs: '代码', completion: '通过测试', confirmation: '负责人确认' },
  ];
  f.view.flow.edges = [{ id: 'e1', from: 'analysis', to: 'impl', kind: 'dependency' }] as unknown as typeof f.view.flow.edges;
  let pendingProposal: Record<string, unknown> | undefined;
  const proposedPayloads: Record<string, unknown>[] = [];
  const baseCall = f.call;
  f.call = async command => {
    const commandInput = command.input as Record<string, unknown> | undefined;
    if (command.action === 'task.requirements.propose') {
      proposedPayloads.push(commandInput ?? {});
      pendingProposal = {
        requestId: 'req-prop-2', kind: 'requirements', actorId: 'bob', status: 'pending',
        createdAt: '2026-11-25T08:30:00.000Z',
        body: {
          goal: commandInput?.goal, scope: commandInput?.scope, completionCriteria: commandInput?.completionCriteria,
          reason: commandInput?.reason, impacts: commandInput?.impacts,
        },
      };
      f.view.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', data: f.view };
    }
    if (command.action === 'task.requests.list') return { items: pendingProposal ? [{ id: 'req-prop-2' }] : [], hasMore: false };
    if (command.action === 'task.request.get') return { request: pendingProposal };
    if (command.action === 'task.change.decide' && commandInput?.decision === 'accept' && pendingProposal) {
      const body = pendingProposal.body as Record<string, unknown>;
      f.view.task.revision++;
      f.view.task.requirementRevision = 2;
      f.view.requirement = { revision: 2, goal: String(body.goal), scope: String(body.scope), completionCriteria: String(body.completionCriteria), reason: String(body.reason ?? '') };
      f.view.nodes[0].revision++;
      f.view.nodes[0].round.state = 'recheck';
      f.view.nodes[0].round.decisionId = null;
      f.view.readSequence++;
      pendingProposal = undefined;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', data: f.view };
    }
    return baseCall(command);
  };
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const role=new URLSearchParams(location.search).get('role')||'member';
          const subject=role==='owner'?'alice':'bob';
          const identity={contractVersion:1,subject,serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(input)},access:role,actor:{id:subject,name:role==='owner'?'Alice':'Bob',role},nodeId:'impl',requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43256/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    f.view.subject = 'bob';
    await page.goto('http://127.0.0.1:43256/?role=member');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '查看详情：任务要求', exact: true }).waitFor();
    await assertLocatorInnerText(page.getByRole('button', { name: '查看详情：任务要求', exact: true }), /v1/);
    await page.getByRole('button', { name: '任务更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '修改任务要求', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '任务要求' });
    await dialog.getByText('已完成节点影响策略', { exact: true }).waitFor();
    await dialog.screenshot({ path: join(directory, 'required-node-impacts.png'), animations: 'disabled' });
    assert.equal(await dialog.getByRole('combobox', { name: '已完成节点影响策略：需求分析' }).evaluate(element => {
      let scroll = element.parentElement!
      while (getComputedStyle(scroll).overflowY !== 'auto') scroll = scroll.parentElement!
      const field = element.closest('.ant-select')!.getBoundingClientRect(), viewport = scroll.getBoundingClientRect()
      return scroll.scrollTop === 0 && field.top >= viewport.top && field.bottom <= viewport.bottom
    }), true, 'completed-node impact choice should be whole in the initial 1000px requirement form');
    await page.setViewportSize({ width: 390, height: 720 });
    await dialog.getByRole('combobox', { name: '已完成节点影响策略：需求分析' }).scrollIntoViewIfNeeded();
    assert.equal(await dialog.getByRole('combobox', { name: '已完成节点影响策略：需求分析' }).isVisible(), true);
    const submitBounds = await dialog.getByRole('button', { name: '提交变更提案', exact: true }).boundingBox();
    assert.ok(submitBounds && submitBounds.y >= 0 && submitBounds.y + submitBounds.height <= 720, 'short viewport keeps submission outside the form scroll');
    await page.setViewportSize({ width: 1440, height: 1000 });

    assert.equal(await dialog.getByRole('combobox', { name: '已完成节点影响策略：需求分析' }).count(), 1);
    assert.equal(await dialog.getByRole('combobox', { name: '已完成节点影响策略：方案实现' }).count(), 0);
    await dialog.getByLabel('目标').fill('支持已完成节点影响策略');
    await dialog.getByLabel('范围').fill('前端与服务合同');
    await dialog.getByLabel('完成标准').fill('通过双端联调');
    await dialog.getByLabel('变更原因').fill('补齐验收范围');
    await selectAntdOption(page, dialog.getByRole('combobox', { name: '已完成节点影响策略：需求分析' }), '重新核对');
    await dialog.getByRole('button', { name: '提交变更提案', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(proposedPayloads.length, 1);
    assert.equal(proposedPayloads[0].reason, '补齐验收范围');
    assert.deepEqual(proposedPayloads[0].impacts, [{ nodeId: 'analysis', impact: 'recheck' }]);

    f.view.subject = 'alice';
    await page.goto('http://127.0.0.1:43256/?role=owner');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: '要求变更' });
    await drawer.getByText('待确认 v2（当前生效 v1）', { exact: true }).waitFor();
    await drawer.getByText('变更原因', { exact: true }).waitFor();
    await drawer.getByText('补齐验收范围', { exact: true }).waitFor();
    await drawer.getByText('已完成节点影响策略', { exact: true }).waitFor();
    await drawer.getByText('需求分析', { exact: true }).waitFor();
    await drawer.getByText('重新核对', { exact: true }).waitFor();
    await drawer.getByRole('button', { name: '确认生效', exact: true }).click();
    await drawer.waitFor({ state: 'hidden' });
    await page.getByText('要求变更已生效（v2）', { exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);

    const reqButton = page.getByRole('button', { name: '查看详情：任务要求', exact: true });
    await assertLocatorInnerText(reqButton, /v2/);
    await reqButton.click();
    const reqDrawer = page.getByRole('dialog', { name: '任务要求' });
    await reqDrawer.getByText('当前 v2', { exact: true }).waitFor();
    await reqDrawer.getByText('目标', { exact: true }).waitFor();
    await reqDrawer.getByText('支持已完成节点影响策略', { exact: true }).waitFor();
    await reqDrawer.getByText('范围', { exact: true }).waitFor();
    await reqDrawer.getByText('完成标准', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('departed member display name is preserved in handover dropdown, node details, and history records', { category: 'unit', reason: 'After removing a team member, server-provided task people metadata keeps the departed member readable instead of falling back to raw UUID or generic role labels, and handover requires picking a current member.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'departed-member-display-')), file = join(directory, 'ui.js'), f = fixture();
  const departedId = '73b19641-6b8e-4b3a-a731-0f1d2e3c4a55';
  f.view.task.ownerId = 'alice';
  f.view.nodes[0].ownerId = departedId;
  f.view.flow.nodes[0].ownerId = departedId;
  f.view.nodes.push({ nodeId: 'n2', title: '后续核验', ownerId: 'alice', required: true, active: true, revision: 1, round: { roundId: 'r-n2', roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null } });
  f.view.flow.nodes.push({ nodeId: 'n2', title: '后续核验', ownerId: 'alice', required: true, impact: 'keep', join: 'all', instructions: '核验', inputs: '', outputs: '', completion: '', confirmation: '' });
  const assignedCalls: Record<string, unknown>[] = [];
  const baseCall = f.call;
  f.call = async command => {
    if (command.action === 'task.view.get') {
      const view = await baseCall(command) as Record<string, unknown>;
      return { ...view, people: [{ id: 'alice', username: 'Alice' }, { id: departedId, username: 'e2e-member' }] };
    }
    if (command.action === 'task.list') {
      const listed = await baseCall(command) as Record<string, unknown>;
      return { ...listed, people: [{ id: 'alice', username: 'Alice' }, { id: departedId, username: 'e2e-member' }] };
    }
    if (command.action === 'content.list' && (command.input as Record<string, unknown>).kind === 'progress') {
      return { content: [{ id: 'p-departed' }], hasMore: false };
    }
    if (command.action === 'content.get' && (command.input as Record<string, unknown>).id === 'p-departed') {
      return { content: { id: 'p-departed', kind: 'progress', nodeId: 'n', actorId: departedId, body: { text: '离职前提交的进展' }, createdAt: '2026-11-25T09:00:00.000Z' } };
    }
    if (command.action === 'node.assign') {
      assignedCalls.push(command.input as Record<string, unknown>);
      f.view.nodes[0].ownerId = String((command.input as Record<string, unknown>).ownerId);
      f.view.flow.nodes[0].ownerId = f.view.nodes[0].ownerId;
      f.view.task.revision++; f.view.nodes[0].revision++; f.view.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', data: f.view };
    }
    return baseCall(command);
  };
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(input)},members:[{id:'alice',name:'Alice',role:'owner'}],nodeId:'n',requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43257/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43257/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByText('e2e-member（已移出）', { exact: true }).first().waitFor();
    const graphNode = page.getByRole('button', { name: /^节点 / }).first().locator('..');
    const departedStatus = graphNode.getByText('已移出', { exact: true });
    assert.equal(await departedStatus.count(), 1, 'Membership status must remain separate from the clipped display name');
    const statusBox = await departedStatus.boundingBox(), nodeBox = await graphNode.boundingBox();
    assert.ok(statusBox && nodeBox && statusBox.x >= nodeBox.x && statusBox.x + statusBox.width <= nodeBox.x + nodeBox.width, 'The complete departed status must fit inside the node');
    assert.doesNotMatch(await page.locator('body').innerText(), new RegExp(departedId));

    await page.getByRole('tab', { name: '详情', exact: true }).click();
    await page.getByText(/离职前提交的进展/).waitFor();
    const historyText = await page.locator('#task-activity-feed').innerText();
    assert.match(historyText, /e2e-member（已移出）[\s\S]*离职前提交的进展/);
    assert.doesNotMatch(historyText, /记录作者/);
    assert.doesNotMatch(historyText, new RegExp(departedId));

    await page.getByRole('tab', { name: '流程', exact: true }).click();
    await page.getByRole('button', { name: '分配Node负责人', exact: true }).click();
    await page.getByRole('button', { name: '分工与交接', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '分工与交接' });
    await dialog.getByText('e2e-member（已移出）', { exact: true }).waitFor();
    assert.doesNotMatch(await dialog.innerText(), new RegExp(departedId));
    await dialog.getByRole('button', { name: '保存分工与交接', exact: true }).click();
    await dialog.getByText('原负责人已移出团队，请选择当前团队成员作为新负责人', { exact: true }).waitFor();
    assert.equal(assignedCalls.length, 0);

    await selectAntdOption(page, dialog.getByRole('combobox', { name: '交接负责人' }), 'Alice');
    await dialog.getByRole('button', { name: '保存分工与交接', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(assignedCalls.length, 1);
    assert.equal(assignedCalls[0].ownerId, 'alice');
    await graphNode.getByText('已移出', { exact: true }).waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('member display names with employee numbers label pickers, filters and tooltips while username-only members keep the account identity', { category: 'unit', reason: 'Experience UI renders display name + tooltip, keeps username-only fallback, and matches name/account/employeeNumber in filters and handover pickers.', timeout: 60000 }, async () => {
  const { build } = await import('esbuild'), { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'member-display-name-')), file = join(directory, 'ui.js'), f = fixture(), assignedCalls: Record<string, unknown>[] = [];
  const people = [{ id: 'alice', username: 'alice', displayName: '爱丽丝', employeeNumber: 'E1001', department: '平台研发部' }, { id: 'bob', username: 'bob', displayName: '鲍勃', employeeNumber: 'E1002', department: '效能工程部' }, { id: 'carol', username: 'carol' }];
  f.view.nodes[0].ownerId = f.view.flow.nodes[0].ownerId = 'bob';
  f.view.nodes.push({ nodeId: 'n2', title: '后续核验', ownerId: 'carol', required: true, active: true, revision: 1, round: { roundId: 'r-n2', roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null } });
  f.view.flow.nodes.push({ nodeId: 'n2', title: '后续核验', ownerId: 'carol', required: true, impact: 'keep', join: 'all', instructions: '核验', inputs: '', outputs: '', completion: '', confirmation: '' });
  const baseCall = f.call;
  f.call = async command => {
    if (command.action === 'task.view.get' || command.action === 'task.list') return { ...(await baseCall(command) as Record<string, unknown>), people };
    if (command.action === 'node.assign') {
      assignedCalls.push(command.input as Record<string, unknown>);
      f.view.nodes[0].ownerId = f.view.flow.nodes[0].ownerId = String((command.input as Record<string, unknown>).ownerId);
      f.view.task.revision++; f.view.nodes[0].revision++; f.view.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', data: f.view };
    }
    return baseCall(command);
  };
  const browser = await launchTestBrowser();
  try {
    const members = [{ id: 'alice', name: '爱丽丝', username: 'alice', employeeNumber: 'E1001', department: '平台研发部', role: 'owner' }, { id: 'bob', name: '鲍勃', username: 'bob', employeeNumber: 'E1002', department: '效能工程部', role: 'member' }, { id: 'carol', name: 'carol', username: 'carol', role: 'member' }];
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput:{...${JSON.stringify(input)},actor:{id:'alice',name:'爱丽丝'},members:${JSON.stringify(members)},requestIdentity:identity},appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const r=await fetch(u,i);return {response:r,value:await r.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43257/**', async route => {
      if (route.request().method() !== 'POST') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
      const cmd = route.request().postDataJSON() as Record<string, unknown>;
      if (cmd.action === 'task.material.list') return route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } });
      if (cmd.action === 'task.relation.list') return route.fulfill({ json: { result: { relations: [], hasMore: false } } });
      return route.fulfill({ json: { result: await f.call(cmd) } });
    });
    await page.goto('http://127.0.0.1:43257/'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const namedOwner = page.getByRole('button', { name: '分配Node负责人', exact: true }).getByText('鲍勃', { exact: true }); await namedOwner.waitFor(); await namedOwner.hover();
    const tooltip = page.locator('[role="tooltip"]').filter({ hasText: 'E1002' }); await tooltip.waitFor();
    await assertLocatorInnerText(tooltip, /鲍勃\s+bob · E1002 · 效能工程部/);
    await page.mouse.move(0, 0); await tooltip.waitFor({ state: 'hidden' });
    assert.equal(await page.getByText('carol', { exact: true }).count(), 1);
    const namedBtn = await page.getByRole('button', { name: '分配Node负责人', exact: true }).first().innerText();
    assert.match(namedBtn, /鲍勃/); assert.doesNotMatch(namedBtn, /bob/);
    await page.getByRole('button', { name: '节点 后续核验', exact: true }).click();
    const plainBtn = await page.getByRole('button', { name: '分配后续核验负责人', exact: true }).first().innerText();
    assert.match(plainBtn, /carol/); assert.doesNotMatch(plainBtn, /E100\d/);
    await page.getByRole('button', { name: '节点 Node', exact: true }).click();
    const ownerFilter = page.getByRole('combobox', { name: '按负责人筛选', exact: true });
    const dropdown = await openAntdSelectDropdown(page, ownerFilter);
    await assertAntdOptions(dropdown, ['爱丽丝E1001', '鲍勃E1002', 'carol']);
    for (const [query, expected] of [['E1002', ['鲍勃E1002']], ['alice', ['爱丽丝E1001']]] as const) { await ownerFilter.fill(query); await assertAntdOptions(dropdown, expected); }
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '分配Node负责人', exact: true }).click();
    await page.getByRole('button', { name: '分工与交接', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '分工与交接' });
    await selectAntdOption(page, dialog.getByRole('combobox', { name: '交接负责人' }), '爱丽丝');
    await dialog.getByRole('button', { name: '保存分工与交接', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    assert.equal(assignedCalls.length, 1); assert.equal(assignedCalls[0].ownerId, 'alice');
    await page.getByText('爱丽丝', { exact: true }).first().waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
})

caseTest('session title sanitizer strips raw system prompts and distinguishes parallel sessions while keeping ordinary titles', {
  category: 'unit',
  reason: 'Verifies cleanSessionTitle and formatSessionDisplayTitle strip system-prompt boilerplate and internal Skill paths, leave ordinary titles untouched, and differentiate parallel sessions by directory tail and local time.',
}, async () => {
  const { cleanSessionTitle, formatSessionDisplayTitle, isSystemPromptTitle } = await import('../../../domain/team-collaboration/src/client/ui/experience-reading.js');
  const rawPrompt = '本次场景：节点协作。使用 teams-collaboration，按需读取 references/task-collaboration.md。项目：隔离项目...';
  assert.equal(isSystemPromptTitle(rawPrompt), true);
  assert.equal(cleanSessionTitle(rawPrompt), '');
  const labelA = formatSessionDisplayTitle(rawPrompt, { nodeTitle: '任务分析', cwd: 'C:\\work\\golden-repo', timestamp: '2026-11-26T13:15:00.000Z' });
  const labelB = formatSessionDisplayTitle(rawPrompt, { nodeTitle: '任务分析', cwd: 'C:\\work\\s8-b', timestamp: '2026-11-26T13:20:00.000Z' });
  assert.doesNotMatch(labelA, /本次场景|teams-collaboration|references\//);
  assert.doesNotMatch(labelB, /本次场景|teams-collaboration|references\//);
  assert.match(labelA, /任务分析会话/);
  assert.match(labelA, /golden-repo/);
  assert.match(labelB, /s8-b/);
  assert.notEqual(labelA, labelB);

  const promptWithTask = '本次场景：节点协作。使用 teams-collaboration，按需读取 references/task-collaboration.md。项目：隔离项目。当前任务：黄金交付。当前环节：任务分析。';
  assert.equal(cleanSessionTitle(promptWithTask), '黄金交付');
  const withTaskA = formatSessionDisplayTitle(promptWithTask, { nodeTitle: '任务分析', cwd: '/repo/golden-repo', timestamp: '2026-11-26T13:15:00.000Z' });
  const withTaskB = formatSessionDisplayTitle(promptWithTask, { nodeTitle: '任务分析', cwd: '/repo/s8-b', timestamp: '2026-11-26T13:20:00.000Z' });
  assert.match(withTaskA, /黄金交付.*golden-repo/);
  assert.match(withTaskB, /黄金交付.*s8-b/);
  assert.notEqual(withTaskA, withTaskB);

  assert.equal(isSystemPromptTitle('修复登录超时'), false);
  assert.equal(formatSessionDisplayTitle('修复登录超时', { nodeTitle: '任务分析', cwd: '/repo/s8-b', timestamp: '2026-11-26T13:20:00.000Z' }), '修复登录超时');
});

caseTest('workspace default active node syncs with sessions tab, formats local timestamps, guards completion checkboxes, and keeps launch/restore loading copy accurate', {
  category: 'unit',
  reason: 'Chromium verifies ?task= without node= resolves the default node consistently in the sessions tab, omits the orphan continuation button, formats local timestamps in materials/completion modal, disables completion until required checkboxes are checked, refreshes stale task lists on missing relations, and renders truthful launch/restore loading states without UUID flash.',
  timeout: 60000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'workspace-ui-polish-')), file = join(directory, 'ui.js'), f = fixture();
  const taskId = '9a0b8c04-1111-4222-8333-444455556666';
  f.view.task.taskId = taskId;
  f.view.task.displayKey = taskId;
  f.view.task.title = '黄金交付任务';
  f.view.nodes[0].nodeId = 'node-analysis';
  f.view.nodes[0].title = '任务分析';
  f.view.flow.nodes[0].nodeId = 'node-analysis';
  f.view.flow.nodes[0].title = '任务分析';
  Object.assign(f.view.flow.nodes[0], { nodeType: 'task-analysis' });
  const relatedTaskId = 'rel-task-2';
  let listCount = 0;
  let holdOpen: Promise<void> | undefined, releaseOpen: (() => void) | undefined;
  let holdPreview: Promise<void> | undefined, releasePreview: (() => void) | undefined;
  let holdCompletionPoll: Promise<void> | undefined, releaseCompletionPoll: (() => void) | undefined;
  let completionCalls = 0;
  let pendingRestore = false;
  const rawSystemPrompt = '本次场景：节点协作。使用 teams-collaboration，按需读取 references/task-collaboration.md。项目：隔离项目...';
  const baseCall = f.call;
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(input)},taskId:${JSON.stringify(taskId)},nodeId:undefined,requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(8000);
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43258/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const wire = route.request().postDataJSON() as Record<string, unknown>
      if (wire.action === 'ui.result') {
        await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
        return
      }
      const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        listCount++;
        const primary = listedTask(f.view as unknown as TaskView, 1);
        const tasks = listCount >= 2 ? [primary, { ...primary, taskId: relatedTaskId, displayKey: 'TASK-43', title: '独立跟进任务' }] : [primary];
        await route.fulfill({ json: { result: { contractVersion: 1, tasks, hasMore: false, nextCursor: null } } });
        return;
      }
      if (command.action === 'content.list') {
        const kind = (command.input as Record<string, unknown>).kind;
        await route.fulfill({ json: { result: { content: kind === 'result' ? [{ id: 'res-1' }] : [], hasMore: false } } });
        return;
      }
      if (command.action === 'content.get') {
        await route.fulfill({ json: { result: { content: { id: 'res-1', kind: 'result', nodeId: 'node-analysis', roundId: 'r', actorId: 'alice', requirementRevision: 1, body: { text: '已核对交付成果' }, createdAt: '2026-11-26T13:17:36.678Z' } } } });
        return;
      }
      if (command.action === 'task.material.list') {
        await route.fulfill({ json: { result: { materials: [{ materialId: 'm-1', version: 1, name: '本地验收记录.txt', kind: 'url', state: 'published', createdBy: 'alice', createdAt: '2026-11-26T13:17:36.678Z', url: 'https://example.org/doc' }], links: [], hasMore: false } } });
        return;
      }
      if (command.action === 'task.relation.list') {
        await route.fulfill({ json: { result: { relations: [{ relatedTaskId, title: '独立跟进任务', status: 'in-progress' }], hasMore: false } } });
        return;
      }
      if (command.action === 'project-session.list') { await route.fulfill({ json: { result: operations.submit(async () => ({ sessions: [] })) } }); return; }
      if (command.action === 'task.session.list') {
        await route.fulfill({
          json: {
            result: {
              sessions: [
                { scope: { projectId: 'p', taskId, nodeId: 'node-analysis', linkId: 'link-a' }, sessionOwnerId: 'alice', projectSessionId: 'ps-a', nativeIdentity: { adapterId: 'chrys', instanceId: 'local', workspaceId: 'w1', nativeSessionId: 'sess-a' }, title: rawSystemPrompt, createdAt: '2026-11-26T13:15:00.000Z', latestReady: { syncedAt: '2026-11-26T13:16:00.000Z', snapshotRef: { provider: 'data-platform-server', snapshotId: 'snap-a', bindingId: 'b', scopeRevision: 1, streamId: 's', sourceRevision: 1, root: { sha256: 'a'.repeat(64), sizeBytes: 1, kind: 'page' }, descriptor: { mode: 'full-stream', format: 'v1', checkpoint: '1', branchId: 'main', selection: 'entire-session', complete: true, source: { cwd: 'C:\\work\\golden-repo', deviceId: 'dev' } } } }, latestSnapshot: null },
                { scope: { projectId: 'p', taskId, nodeId: 'node-analysis', linkId: 'link-b' }, sessionOwnerId: 'alice', projectSessionId: 'ps-b', nativeIdentity: { adapterId: 'chrys', instanceId: 'local', workspaceId: 'w2', nativeSessionId: 'sess-b' }, title: rawSystemPrompt, createdAt: '2026-11-26T13:20:00.000Z', latestReady: { syncedAt: '2026-11-26T13:21:00.000Z', snapshotRef: { provider: 'data-platform-server', snapshotId: 'snap-b', bindingId: 'b', scopeRevision: 1, streamId: 's', sourceRevision: 1, root: { sha256: 'b'.repeat(64), sizeBytes: 1, kind: 'page' }, descriptor: { mode: 'full-stream', format: 'v1', checkpoint: '1', branchId: 'main', selection: 'entire-session', complete: true, source: { cwd: 'C:\\work\\s8-b', deviceId: 'dev' } } } }, latestSnapshot: null },
              ],
              nextCursor: null,
            },
          },
        });
        return;
      }
      if (command.action === 'icode.entry.sessions') {
        await route.fulfill({ json: { result: { sessions: [{ requestId: 'req-orig', title: rawSystemPrompt, successfulAt: '2026-11-26T13:16:00.000Z', available: true }], hasMore: false } } });
        return;
      }
      if (command.action === 'icode.entry.preview') {
        if (holdPreview) await holdPreview;
        await route.fulfill({
          json: {
            result: {
              projectName: 'Teams', taskKey: 'TASK-42', taskTitle: '黄金交付任务', nodeTitle: '任务分析',
              ...(command.part !== 'new' ? { recent: { exists: true, available: true, sourceRequestId: 'req-orig', proof: 'a'.repeat(64), cwd: 'C:\\work\\golden-repo', instanceName: 'iCode', roleName: 'Code', modelName: 'Model', session: { title: rawSystemPrompt, successfulAt: '2026-11-26T13:16:00.000Z', state: 'restorable' } } } : {}),
              ...(command.part !== 'recent' ? { newSession: { available: true, proof: 'b'.repeat(64), cwd: 'C:\\work\\golden-repo', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' } } : {}),
            },
          },
        });
        return;
      }
      if (command.action === 'icode.entry.open') {
        if (holdOpen) await holdOpen;
        if (pendingRestore && command.mode === 'default') {
          await route.fulfill({ json: { result: { status: 'pending', message: '正在创建' } } });
          return;
        }
        await route.fulfill({ json: { result: { status: 'opened', message: '已打开' } } });
        return;
      }
      if (command.action === 'icode.entry.status') {
        await route.fulfill({ json: { result: { status: 'pending', message: '正在创建' } } });
        return;
      }
      if (command.action === 'node.complete') {
        completionCalls++;
        f.view.nodes[0].round.state = 'completed';
        f.view.nodes[0].round.decisionId = 'completion-decision';
        f.decisions.set('completion-decision', { decisionId: 'completion-decision', actorId: 'alice', createdAt: '2026-11-26T13:20:00.000Z', body: { resultRefs: [{ resultId: 'res-1', version: 1 }], requirementRevision: 1 } });
        f.view.task.status = 'completed';
        f.view.task.revision++;
        f.view.nodes[0].revision++;
        f.view.readSequence++;
      }
      if (command.action === 'task.changes.list' && completionCalls && holdCompletionPoll) await holdCompletionPoll;
      await route.fulfill({ json: { result: await baseCall(command) } });
    });

    await captureEntryFacts(page);
    await page.goto('http://127.0.0.1:43258/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    await page.getByText('项目任务', { exact: true }).locator('..').getByText('2', { exact: true }).waitFor();
    await page.getByRole('button', { name: /独立跟进任务/ }).waitFor();

    await page.getByRole('tab', { name: '详情', exact: true }).click();
    await page.getByRole('region', { name: '最新材料与关联' }).getByText('本地验收记录.txt', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /2026-11-26T13:17:36/);

    await page.getByRole('tab', { name: '流程', exact: true }).click();
    await page.getByRole('region', { name: '节点成果' }).getByRole('button', { name: '查看成果', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '以此成果完成节点', exact: true }).click();
    const completeDialog = page.getByRole('dialog', { name: '验收 · 黄金交付任务', exact: true });
    await completeDialog.waitFor();
    assert.doesNotMatch(await completeDialog.innerText(), /2026-11-26T13:17:36/);
    assert.equal(await completeDialog.getByRole('button', { name: '提交新成果', exact: true }).count(), 0, 'the Owner review never offers result submission');
    await completeDialog.getByRole('note', { name: '验收后流程' }).getByText('通过后任务完成，无后续节点', { exact: true }).waitFor();
    assert.equal(await completeDialog.getByRole('checkbox').count(), 1, 'flow and goal confirmations are one explicit choice');
    const confirmBtn = completeDialog.getByRole('button', { name: '验收通过', exact: true });
    assert.equal(await confirmBtn.isDisabled(), true);
    await completeDialog.getByRole('checkbox', { name: '确认任务目标已达成，并沿用流程 v1', exact: true }).click();
    assert.equal(await confirmBtn.isDisabled(), false);
    await completeDialog.getByRole('button', { name: 'Close', exact: true }).click();
    await completeDialog.waitFor({ state: 'hidden' });

    await page.getByRole('tab', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: /^用 Agent (开始|继续处理|处理返工)$/ }).waitFor();
    assert.equal(await page.getByText('选择节点以查看共享会话', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: '选择接续方式', exact: true }).count(), 0);
    await page.getByText(/golden-repo/).waitFor();
    const sessionsText = await page.locator('body').innerText();
    assert.doesNotMatch(sessionsText, /本次场景|teams-collaboration|references\//);
    assert.match(sessionsText, /golden-repo/);
    assert.match(sessionsText, /s8-b/);
    const refreshSessions = page.getByRole('button', { name: '刷新', exact: true });
    await refreshSessions.locator('.anticon-reload').waitFor();
    await assertLocatorEnabled(refreshSessions);

    holdPreview = new Promise<void>(resolve => { releasePreview = resolve; });
    await page.getByRole('button', { name: /^用 Agent (开始|继续处理|处理返工)$/ }).click();
    const launchDialog = page.getByRole('dialog', { name: '启动协作会话' });
    await launchDialog.getByText('9a0b8c04…', { exact: true }).waitFor();
    await launchDialog.getByText('黄金交付任务', { exact: true }).waitFor();
    assert.doesNotMatch(await launchDialog.innerText(), /1111-4222/);
    releasePreview!(); holdPreview = undefined;

    await launchDialog.getByRole('radio', { name: '新建会话', exact: true }).check();
    holdOpen = new Promise<void>(resolve => { releaseOpen = resolve; });
    await launchDialog.getByRole('button', { name: '新建会话', exact: true }).click();
    await launchDialog.getByRole('button', { name: '正在创建…', exact: true }).waitFor();
    assert.equal(await launchDialog.getByRole('button', { name: '重试创建', exact: true }).count(), 0);
    releaseOpen!(); holdOpen = undefined;
    await launchDialog.waitFor({ state: 'hidden' });

    pendingRestore = true;
    await page.getByRole('button', { name: /^用 Agent (开始|继续处理|处理返工)$/ }).click();
    await launchDialog.getByRole('button', { name: '打开原会话', exact: true }).waitFor();
    assert.doesNotMatch(await launchDialog.innerText(), /本次场景|teams-collaboration|references\//);
    await launchDialog.getByRole('button', { name: '打开原会话', exact: true }).click();
    await launchDialog.getByText('正在恢复并打开原会话…', { exact: true }).waitFor();
    assert.equal(await launchDialog.getByText('正在创建', { exact: true }).count(), 0);
    await launchDialog.getByRole('button', { name: '收起窗口', exact: true }).click();
    await launchDialog.waitFor({ state: 'hidden' });

    await page.getByRole('tab', { name: '概览', exact: true }).click();
    await page.getByRole('region', { name: '节点成果' }).getByRole('button', { name: '查看成果', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '以此成果完成节点', exact: true }).click();
    const completing = page.getByRole('dialog', { name: '验收 · 黄金交付任务', exact: true });
    const confirmation = completing.getByRole('checkbox');
    await confirmation.check();
    holdCompletionPoll = new Promise<void>(resolve => { releaseCompletionPoll = resolve; });
    const complete = completing.getByRole('button', { name: /验收通过/ });
    await complete.click();
    await page.getByRole('main').getByText('已完成', { exact: true }).first().waitFor();
    assert.equal(await confirmation.isChecked(), true);
    assert.equal(await confirmation.isDisabled(), true);
    assert.equal(await complete.isDisabled(), true);
    assert.equal(await complete.getAttribute('class').then(value => value?.includes('ant-btn-loading')), true);
    assert.equal(completionCalls, 1);
    releaseCompletionPoll!(); holdCompletionPoll = undefined;
    await completing.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally {
    releaseOpen?.(); releasePreview?.(); releaseCompletionPoll?.();
    await browser.close(); await rm(directory, { recursive: true, force: true });
  }
});

caseTest('P0-1: approving resubmitted result succeeds with PostgreSQL jsonb-reordered resultRefs and still blocks genuinely different selection', {
  category: 'unit',
  reason: 'Exercises LiveExperienceController approval validation against realistic PG jsonb key-reordered pending request payloads (reject -> resubmit -> approve) and confirms mismatched result selection remains blocked.',
}, async () => {
  const f = fixture();
  f.view.nodes[0].ownerId = 'member-1';
  const decidedCalls: Array<Record<string, unknown>> = [];
  const ownerInput: ProjectExperienceInput = {
    ...input,
    actor: { id: 'alice', name: 'Alice' },
    access: 'owner',
    members: [{ id: 'alice', name: 'Alice' }, { id: 'member-1', name: 'Member' }],
  };
  const requestItems = [
    { requestId: 'req-complete-v1', kind: 'node-complete', nodeId: 'n', roundId: 'r', actorId: 'member-1', status: 'rejected', body: { resultRefs: [{ version: 1, resultId: 'impl-v1' }] }, createdAt: '2026-11-26T00:02:30.000Z' },
    { requestId: 'req-complete-v2', kind: 'node-complete', nodeId: 'n', roundId: 'r', actorId: 'member-1', status: 'pending', body: { resultRefs: [{ version: 1, resultId: 'impl-v2-final' }] }, createdAt: '2026-11-26T00:04:30.000Z' },
  ];
  const resultItems = [
    { id: 'impl-v1', nodeId: 'n', roundId: 'r', version: 1, actorId: 'member-1', requirementRevision: 1, flowRevision: 1, createdAt: '2026-11-26T00:02:00.000Z', body: { text: '初版实现' } },
    { id: 'impl-v2-final', nodeId: 'n', roundId: 'r', version: 1, actorId: 'member-1', requirementRevision: 1, flowRevision: 1, createdAt: '2026-11-26T00:04:00.000Z', body: { text: '修订后最终实现' } },
  ];
  const controller = new LiveExperienceController(ownerInput, async command => {
    const action = String(command.action);
    const body = (command.input ?? {}) as Record<string, unknown>;
    if (action === 'task.requests.list') {
      return { items: requestItems.map(item => ({ id: item.requestId })), hasMore: false };
    }
    if (action === 'task.request.get') {
      return { request: requestItems.find(item => item.requestId === body.requestId) };
    }
    if (action === 'content.list' && body.kind === 'result') {
      return { content: resultItems.map(item => ({ id: item.id })), hasMore: false };
    }
    if (action === 'content.get' && body.kind === 'result') {
      return { content: resultItems.find(item => item.id === body.id) };
    }
    if (action === 'node.action.decide') {
      decidedCalls.push(command);
    }
    return f.call(command);
  });
  await controller.list();
  await controller.select('t', 'n');
  await assert.rejects(
    async () => controller.complete(ownerInput, 't', 'n', 'impl-v1'),
    /所选成果与待确认请求不同，请先退回原请求/,
  );
  assert.equal(decidedCalls.length, 0);
  await controller.complete(ownerInput, 't', 'n', 'impl-v2-final', true);
  assert.equal(decidedCalls.length, 1);
  const inputPayload = decidedCalls[0].input as Record<string, unknown>;
  assert.equal(inputPayload.requestId, 'req-complete-v2');
  assert.equal(inputPayload.decision, 'accept');
});

caseTest('P1-1 & P1-3 & Wave-2: task workspace hides empty requirement placeholders, surfaces task-level progress and session sync failures, avoids loading false-empty, clears stale reason and prevents false self-save conflict banner', {
  category: 'unit',
  reason: 'Browser regression covering single-node task progress visibility, empty requirement placeholder cleanup, merged requirement edit button, history count badge, non-competing session tab CTA, sync failure surface, loading placeholder in iCode modal, unobstructed requirements modal footer, clean reason reset, and zero false conflict banner on self-save.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'p4c-task-ui-'));
  const file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  let holdSessions: Promise<void> | undefined;
  let releaseSessions: (() => void) | undefined;
  try {
    const f = fixture();
    f.view.task.displayKey = 'TASK-9';
    f.view.task.title = '单节点普通任务';
    f.view.requirement.reason = '上一轮已保存的变更原因';
    f.view.nodes[0].title = '任务处理';
    f.view.nodes[0].round.state = 'completed';
    f.view.nodes[0].round.decisionId = 'dec-1';
    f.decisions.set('dec-1', { decisionId: 'dec-1', nodeId: 'n', roundId: 'r', kind: 'node-complete', actorId: 'alice', createdAt: '2026-11-26T01:00:00.000Z', body: { resultRefs: [], requirementRevision: 1 } });
    f.view.flow.nodes[0] = { nodeId: 'n', title: '任务处理', required: true, ownerId: 'alice', impact: 'keep', join: 'all', instructions: '按规范完成开发', inputs: '', outputs: '', completion: '通过本地检查', confirmation: '' };
    const pageInput: ProjectExperienceInput & { requestIdentity: { contractVersion: 1; subject: string; serviceBindingId: string } } = {
      ...input,
      taskId: 't',
      access: 'owner',
      requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` },
    };
    await build({
      stdin: {
        contents: `
          import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.ts';
          import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          const controller = new AbortController();
          const input = ${JSON.stringify(pageInput)};
          const context = {
            device: 'local', preview: false, contributionId: 'project-experience', signal: controller.signal,
            state: projectStateFixture(input.requestIdentity, 'team', 'p'),
            regionInput: input,
            appearance: { mode: () => 'light', subscribe: () => () => {} },
            observation: {
              tracedJson: async (_n, u, i) => { const response = await fetch(u, i); return { response, value: await response.json() }; },
              tracedFetch: (_n, u, i) => fetch(u, i),
            },
            setDirty: () => {},
            reportError: e => { window.renderError = String(e); },
          };
          mountProjectExperience(document.getElementById('app'), context);
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    const taskProgressEntry = {
      id: 'prog-task-1', nodeId: null, roundId: null, actorId: 'alice',
      requirementRevision: 1, flowRevision: 1, createdAt: '2026-11-26T01:30:00.000Z',
      body: { text: '任务级最新推进记录：已完成接口联调' },
    };
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43259/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const wire = route.request().postDataJSON() as Record<string, unknown>
      if (wire.action === 'ui.result') {
        await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
        return
      }
      const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
      const cmdInput = (command.input ?? {}) as Record<string, unknown>;
      if (command.action === 'content.list' && cmdInput.kind === 'progress') {
        await route.fulfill({ json: { result: { content: [{ id: taskProgressEntry.id }], hasMore: false } } });
        return;
      }
      if (command.action === 'content.get' && cmdInput.kind === 'progress') {
        await route.fulfill({ json: { result: { content: taskProgressEntry } } });
        return;
      }
      if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      if (command.action === 'project-session.list') { await route.fulfill({ json: { result: operations.submit(async () => ({ sessions: [] })) } }); return; }
      if (command.action === 'task.requirements.apply') {
        const body = command.input as Record<string, unknown>;
        f.view.requirement.revision += 1;
        f.view.requirement.goal = String(body.goal ?? f.view.requirement.goal);
        f.view.requirement.scope = String(body.scope ?? f.view.requirement.scope);
        f.view.requirement.completionCriteria = String(body.completionCriteria ?? f.view.requirement.completionCriteria);
        f.view.requirement.reason = String(body.reason ?? '');
        f.view.task.requirementRevision = f.view.requirement.revision;
        f.view.task.revision += 1;
        f.view.readSequence += 1;
        f.view.snapshotCursor = `cursor-v${f.view.requirement.revision}`;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } });
        return;
      }
      if (command.action === 'task.session.list') {
        await route.fulfill({
          json: {
            result: {
              sessions: [{
                scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: 'link-failed' },
                sessionOwnerId: 'alice', projectSessionId: 'ps-failed',
                nativeIdentity: { adapterId: 'chrys', instanceId: 'local', workspaceId: 'w1', nativeSessionId: 'sess-failed' },
                title: '故障排查会话', createdAt: '2026-11-26T01:00:00.000Z',
                latestReady: null, latestSnapshot: null,
              }],
              nextCursor: null,
            },
          },
        });
        return;
      }
      if (command.action === 'shared-session.queue.status') {
        await route.fulfill({ json: { result: operations.submit(async () => ({ jobs: [{ bindingId: 'ps-failed', streamId: 'stream-failed', lastError: 'upload-ticket-timeout' }], sources: {}, captures: {} })) } });
        return;
      }
      if (command.action === 'status') {
        await route.fulfill({ json: { result: operations.submit(async () => ({ consent: { enabled: true }, auth: 'ready', server: 'ready', sync: { running: false }, queue: { prepared: 0, sending: 0, failed: 1, conflict: 0 } })) } });
        return;
      }
      if (command.action === 'icode.entry.sessions') {
        if (holdSessions) await holdSessions;
        await route.fulfill({ json: { result: { sessions: [], hasMore: false } } });
        return;
      }
      if (command.action === 'icode.entry.preview') {
        await route.fulfill({
          json: {
            result: {
              projectName: 'Teams', taskKey: 'TASK-9', taskTitle: '单节点普通任务', nodeTitle: '任务处理',
              ...(command.part !== 'new' ? { recent: { exists: false, available: false, proof: 'a'.repeat(64), instanceName: 'iCode' } } : {}),
              ...(command.part !== 'recent' ? { newSession: { available: true, proof: 'b'.repeat(64), cwd: '/work', instanceName: 'iCode', roleName: 'Code', modelName: 'Model' } } : {}),
            },
          },
        });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43259/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    assert.equal(await page.getByRole('region', { name: '任务级最新进展', exact: true }).count(), 0);
    assert.equal(await page.getByRole('region', { name: '当前节点进展', exact: true }).getByText(taskProgressEntry.body.text, { exact: true }).count(), 0, 'historical task-wide progress must not be attributed to the current node');
    assert.equal(await page.getByText('未配置输入依据').count(), 0);
    assert.equal(await page.getByText('未配置预期产出').count(), 0);

    const detailTab = page.getByRole('tab', { name: '详情', exact: true });
    await detailTab.waitFor();
    await detailTab.click();
    const legacyHistoryRecord = page.getByRole('button', { name: '查看详情：进展', exact: true }).filter({ hasText: taskProgressEntry.body.text });
    await legacyHistoryRecord.waitFor();
    assert.equal((await legacyHistoryRecord.innerText()).includes('任务处理'), false, 'historical node_id IS NULL progress renders without a node suffix');
    await legacyHistoryRecord.click();
    await page.getByRole('dialog').getByText(taskProgressEntry.body.text, { exact: true }).waitFor();
    await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

    assert.equal(await page.getByRole('button', { name: '变更要求', exact: true }).count(), 0);

    await page.getByRole('button', { name: '任务更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '修改任务要求', exact: true }).click();
    const reqModal = page.getByRole('dialog', { name: '任务要求', exact: true });
    await reqModal.waitFor();
    const reasonInput = reqModal.getByRole('textbox', { name: '变更原因', exact: true });
    assert.equal(await reasonInput.inputValue(), '', 'reopening requirements modal must not leak previous revision reason');
    assert.equal(await reasonInput.getAttribute('placeholder'), '请说明本次需求变更或返工原因');
    await reqModal.getByRole('combobox', { name: /已完成节点影响策略/ }).click();
    const keepDraftBtn = reqModal.getByRole('button', { name: '保留草稿', exact: true });
    const btnBox = await keepDraftBtn.boundingBox();
    assert.ok(btnBox && btnBox.height > 0);
    await reasonInput.fill('需求补齐与返工修订');
    await reqModal.getByRole('textbox', { name: '目标', exact: true }).fill('更新后的目标 v2');
    await page.evaluate(() => {
      const w = window as unknown as { sawFalseConflict?: boolean; conflictObserver?: MutationObserver };
      w.sawFalseConflict = false;
      w.conflictObserver = new MutationObserver(() => {
        if (document.body.innerText.includes('当前要求已有新版本，本地草稿已保留')) w.sawFalseConflict = true;
      });
      w.conflictObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await reqModal.getByRole('button', { name: '保存并生效', exact: true }).click();
    await reqModal.waitFor({ state: 'hidden' });
    const sawFalseConflict = await page.evaluate(() => {
      const w = window as unknown as { sawFalseConflict?: boolean; conflictObserver?: MutationObserver };
      w.conflictObserver?.disconnect();
      return Boolean(w.sawFalseConflict);
    });
    assert.equal(sawFalseConflict, false, 'self-commit v1 -> v2 must never flash false version-conflict banner');

    await page.getByRole('button', { name: '任务更多操作', exact: true }).click();
    await page.getByRole('menuitem', { name: '修改任务要求', exact: true }).click();
    await reqModal.waitFor();
    await reqModal.getByText('当前 v2', { exact: true }).waitFor();
    assert.equal(await reqModal.getByText('当前要求已有新版本，本地草稿已保留', { exact: true }).count(), 0);
    assert.equal(await reqModal.getByRole('textbox', { name: '变更原因', exact: true }).inputValue(), '');
    await reqModal.getByRole('button', { name: '保留草稿', exact: true }).click();
    await reqModal.waitFor({ state: 'hidden' });

    await page.getByRole('tab', { name: '流程', exact: true }).click();
    await page.getByRole('tab', { name: '会话', exact: true }).click();
    await page.getByText('同步失败', { exact: true }).waitFor();
    assert.ok(await page.locator('a[href="#agent-sessions"]').count() >= 1);
    const sessionCta = page.getByRole('button', { name: '用 Agent 处理', exact: true });
    await assertLocatorAttribute(sessionCta, 'class', /\bant-btn-primary\b/);
    await assertLocatorAttribute(page.getByRole('button', { name: '新建会话', exact: true }), 'class', /\bant-btn-default\b/);

    holdSessions = new Promise<void>(resolve => { releaseSessions = resolve; });
    await sessionCta.click();
    const launchDialog = page.getByRole('dialog', { name: '启动协作会话' });
    await launchDialog.getByText('正在加载关联会话…', { exact: true }).waitFor();
    assert.equal(await launchDialog.getByText('暂无关联会话', { exact: true }).count(), 0);
    assert.equal(await launchDialog.getByRole('button', { name: '新建会话', exact: true }).isDisabled(), true, 'primary CTA must stay disabled while default associated sessions are loading');
    releaseSessions!(); holdSessions = undefined;
    await launchDialog.getByRole('button', { name: '取消', exact: true }).click();
    await launchDialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.deepEqual(pageErrors, []);
  } finally {
    releaseSessions?.();
    await browser.close(); await rm(directory, { recursive: true, force: true });
  }
});

caseTest('Track D unit: sync classification avoids false red failure on fresh sessions, orders active nodes topologically, and normalizes legacy completion typo', {
  category: 'unit',
  reason: 'Directly verifies classifyLinkSync, extractSessionLineage, orderActiveFlowNodes, isOpaqueWorkspacePath, and normalizeNodeDisplayText without needing PostgreSQL.',
}, async () => {
  const { classifyLinkSync, extractSessionLineage } = await import('../../../domain/team-collaboration/src/client/ui/experience-sessions.js');
  const { orderActiveFlowNodes } = await import('../../../domain/team-collaboration/src/client/ui/experience-live.js');
  const { normalizeNodeDisplayText, readableCwdTail } = await import('../../../domain/team-collaboration/src/client/ui/experience-reading.js');
  const { isOpaqueWorkspacePath, middleTruncatePath } = await import('@icode-teams/internal-collab-ui/assistant');

  const freshLink = {
    projectSessionId: 'ps-fresh',
    scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: 'l-fresh' },
    roundId: 'r',
    sessionOwnerId: 'alice',
    nativeIdentity: { adapterId: 'icode', instanceId: 'local', workspaceId: 'w', nativeSessionId: 'sess-fresh' },
    title: '新启动会话',
    createdAt: '2026-11-27T01:00:00.000Z',
    latestReady: null,
    latestSnapshot: null,
  };

  assert.deepEqual(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [],
      sources: [],
      subscriptions: [],
      captures: [],
      status: { consent: { enabled: true }, auth: 'ready', server: 'unavailable', sync: { running: false }, queue: { failed: 0, conflict: 0 } },
    }),
    { state: 'pending' },
  );

  assert.deepEqual(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [],
      sources: [],
      subscriptions: [{ bindingId: 'ps-fresh', pending: true }],
      captures: [],
      status: { consent: { enabled: true }, auth: 'ready', server: 'unavailable', sync: { running: false }, queue: { failed: 0, conflict: 0 } },
    }),
    { state: 'syncing' },
  );

  assert.equal(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [{ bindingId: 'ps-fresh', lastError: 'upload failed' }],
      sources: [],
      captures: [],
      status: { consent: { enabled: true }, auth: 'ready', server: 'ready' },
    }).state,
    'failed',
  );
  assert.equal(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [{ bindingId: 'ps-fresh', lastError: 'transient network error', attempts: 1, nextAttemptAt: Date.now() + 60_000 }],
      sources: [],
      captures: [],
      status: { consent: { enabled: true }, auth: 'ready', server: 'ready' },
    }).state,
    'syncing',
  );
  assert.equal(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [],
      sources: [],
      captures: [],
      status: { consent: { enabled: true }, auth: 'unauthenticated', server: 'ready' },
    }).state,
    'failed',
  );
  assert.equal(
    classifyLinkSync(freshLink, undefined, 'alice', {
      jobs: [],
      sources: [],
      captures: [],
      status: { consent: { enabled: true }, auth: 'ready', server: 'unavailable', lastError: 'ECONNREFUSED', queue: { failed: 1, conflict: 0 } },
    }).state,
    'pending',
  );

  assert.equal(extractSessionLineage(freshLink), undefined);
  const derivedLink = { ...freshLink, continuedFrom: { snapshotId: 'snap-0', streamId: 'stream-0', sourceRevision: 2 } };
  assert.deepEqual(extractSessionLineage(derivedLink), {
    label: 'Fork 派生',
    parentSessionId: undefined,
    parentStreamId: 'stream-0',
    parentSnapshotId: 'snap-0',
    parentTitle: undefined,
    parentRevision: 2,
  });

  const f = fixture();
  f.view.nodes = [
    { ...f.view.nodes[0], nodeId: 'aaa-develop', title: '开发实现', active: true },
    { ...f.view.nodes[0], nodeId: 'bbb-verify', title: '验证结果', active: true },
    { ...f.view.nodes[0], nodeId: 'zzz-analysis', title: '任务分析', active: true },
  ];
  f.view.flow.nodes = [
    { ...f.view.flow.nodes[0], nodeId: 'zzz-analysis', title: '任务分析' },
    { ...f.view.flow.nodes[0], nodeId: 'aaa-develop', title: '开发实现' },
    { ...f.view.flow.nodes[0], nodeId: 'bbb-verify', title: '验证结果' },
  ];
  (f.view.flow as Record<string, unknown>).edges = [
    { id: 'e1', from: 'zzz-analysis', to: 'aaa-develop', kind: 'dependency' },
    { id: 'e2', from: 'aaa-develop', to: 'bbb-verify', kind: 'dependency' },
  ];
  assert.deepEqual(orderActiveFlowNodes(f.view as unknown as TaskView).map(n => n.nodeId), ['zzz-analysis', 'aaa-develop', 'bbb-verify']);

  assert.equal(isOpaqueWorkspacePath('/home/alice/.teams/assistant-workspaces/0123456789abcdef0123456789abcdef'), true);
  assert.equal(middleTruncatePath('/home/alice/workspaces/0123456789abcdef0123456789abcdef'), '受管工作空间');
  assert.equal(isOpaqueWorkspacePath('/work/s8-b'), false);
  assert.equal(readableCwdTail('/work/s8-b'), 's8-b');
  assert.equal(readableCwdTail('/work/0123456789abcdef0123456789abcdef'), '');
  assert.equal(
    normalizeNodeDisplayText('任务目标、范围、完成标准已明确；显式确认当前后续流修订，并已发布关联 PRD 材料（或由有权 Owner 显式豁免）。'),
    '任务目标、范围、完成标准已明确；显式确认当前后续流程修订，并已发布关联 PRD 材料（或由有权 Owner 显式豁免）。',
  );
});

caseTest('Track D browser: multi-node default focus, downstream materials, completion PRD status, fork/dir session labels, applicability zero-flash, diff drawer and route toast cleanup', {
  category: 'unit',
  reason: 'Browser regression covering Track D SLOs 1-4 in a realistic multi-node feature workflow with upstream PRD, conditional applicability self-commit, requirement proposal diff, fork/parallel sessions, and route toast cleanup.',
  timeout: 60_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'track-d-ui-'));
  const file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    const f = fixture();
    f.view.task.displayKey = 'TASK-88';
    f.view.task.title = '功能开发全链路';
    f.view.requirement.goal = 'v1 原始目标';
    f.view.requirement.scope = 'v1 原始范围';
    f.view.requirement.completionCriteria = 'v1 验收标准';
    (f.view as Record<string, unknown>).nodes = [
      { nodeId: '01-develop', title: '开发实现', active: true, required: true, ownerId: 'alice', revision: 1, round: { roundId: 'r-dev', roundNo: 1, cycle: 1, state: 'pending', decisionId: null, applicabilityDecisionId: null, previousState: null } },
      { nodeId: '02-analysis', title: '任务分析', active: true, required: true, ownerId: 'alice', revision: 1, round: { roundId: 'r-ana', roundNo: 1, cycle: 1, state: 'in-progress', decisionId: null, applicabilityDecisionId: null, previousState: null } },
    ];
    (f.view.flow as Record<string, unknown>).nodes = [
      {
        nodeId: '02-analysis', title: '任务分析', nodeType: 'task-analysis', required: true, ownerId: 'alice', impact: 'keep', join: 'all',
        instructions: '明确需求目标与方案', inputs: '', outputs: '',
        completion: '任务目标、范围、完成标准已明确；显式确认当前后续流修订，并已发布关联 PRD 材料（或由有权 Owner 显式豁免）。',
        confirmation: '',
        deliverables: [{ key: 'prd', name: 'PRD 文档', kind: 'material', required: true }],
      },
      {
        nodeId: '01-develop', title: '开发实现', required: true, ownerId: 'alice', impact: 'keep', join: 'all',
        instructions: '按 PRD 实现功能', inputs: '', outputs: '', completion: '完成自检', confirmation: '',
      },
    ];
    (f.view.flow as Record<string, unknown>).edges = [
      { id: 'edge-ana-dev', from: '02-analysis', to: '01-develop', kind: 'conditional', condition: { output: 'needsDev', equals: true } },
    ];

    const pageInput: ProjectExperienceInput & { requestIdentity: { contractVersion: 1; subject: string; serviceBindingId: string } } = {
      ...input,
      taskId: 't',
      access: 'owner',
      requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` },
    };
    await build({
      stdin: {
        contents: `
          import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.ts';
          import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import { createFilePreview } from './framework/client/ui/src/file-preview/service.tsx';
          const controller = new AbortController();
          const input = ${JSON.stringify(pageInput)};
          const context = {
            device: 'local', preview: false, contributionId: 'track-d-experience', signal: controller.signal,
            state: projectStateFixture(input.requestIdentity, 'team', 'p'),
            regionInput: input,
            appearance: { mode: () => 'light', subscribe: () => () => {} },
            observation: {
              tracedJson: async (_n, u, i) => { const response = await fetch(u, i); return { response, value: await response.json() }; },
              tracedFetch: (_n, u, i) => fetch(u, i),
            },
            setDirty: () => {},
            reportError: e => { window.renderError = String(e); },
          };
          mountProjectExperience(document.getElementById('app'), { ...context, filePreview: createFilePreview(context) });
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(10_000);
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    let sessionMode: 'empty' | 'populated' = 'empty';
    const analysisResult = { id: 'res-ana-1', kind: 'result', nodeId: '02-analysis', roundId: 'r-ana', actorId: 'alice', requirementRevision: 1, body: { text: 'PRD 评审定稿' }, createdAt: '2026-11-27T01:00:00.000Z' };
    const taskProgress = { id: 'prog-task-multi', kind: 'progress', nodeId: null, roundId: null, actorId: 'alice', requirementRevision: 1, flowRevision: 1, createdAt: '2026-11-27T01:05:00.000Z', body: { text: '多节点任务的任务级进展同步' } };
    let pendingReqProposal: Record<string, unknown> | null = {
      requestId: 'req-prop-1', kind: 'requirements', nodeId: null, actorId: 'bob', status: 'pending',
      createdAt: '2026-11-27T01:06:00.000Z',
      body: { goal: 'v2 新目标', scope: 'v1 原始范围', completionCriteria: 'v2 新验收标准', reason: '补充范围' },
    };

    const { createHash } = await import('node:crypto');
    const prd = (version: number) => Buffer.from('# 方案正文 v' + version);
    const digest = (version: number) => createHash('sha256').update(prd(version)).digest('hex');
    const reads: number[] = [];
    const operations = new UiOperations()
    await page.route('http://127.0.0.1:43261/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const wire = route.request().postDataJSON() as Record<string, unknown>
      if (route.request().url().endsWith('/team-collaboration-server/content')) {
        const version = (wire.reference as { version: number }).version;
        assert.deepEqual(wire.reference, {kind:'task-material',scope:{projectId:'p',taskId:'t'},materialId:'mat-prd',version});
        reads.push(version);
        await route.fulfill({ body: prd(version), headers: { 'content-type':'text/markdown', 'content-length':String(prd(version).length), 'x-icode-content-sha256':digest(version) } });
        return;
      }
      if (wire.action === 'ui.result') {
        await route.fulfill({ json: { result: operations.read(String(wire.id)) } })
        return
      }
      const command = wire.action === 'ui.submit' ? wire.command as Record<string, unknown> : wire
      const cmdInput = (command.input ?? {}) as Record<string, unknown>;
      if (command.action === 'content.list') {
        const list = cmdInput.kind === 'result' ? [{ id: analysisResult.id }] : [{ id: taskProgress.id }];
        await route.fulfill({ json: { result: { content: list, hasMore: false } } });
        return;
      }
      if (command.action === 'content.get') {
        await route.fulfill({ json: { result: { content: cmdInput.kind === 'result' ? analysisResult : taskProgress } } });
        return;
      }
      if (command.action === 'task.requests.list') {
        await route.fulfill({ json: { result: { items: pendingReqProposal ? [{ id: pendingReqProposal.requestId }] : [], hasMore: false } } });
        return;
      }
      if (command.action === 'task.request.get') {
        await route.fulfill({ json: { result: { request: pendingReqProposal } } });
        return;
      }
      if (command.action === 'task.change.decide') {
        pendingReqProposal = null;
        f.view.requirement.revision = 2;
        f.view.requirement.goal = 'v2 新目标';
        f.view.requirement.completionCriteria = 'v2 新验收标准';
        f.view.task.requirementRevision = 2;
        f.view.task.revision += 1;
        f.view.nodes[1].revision += 1;
        f.view.nodes[1].round.state = 'completed';
        f.view.nodes[1].round.decisionId = 'dec-ana-1';
        f.decisions.set('dec-ana-1', { decisionId: 'dec-ana-1', nodeId: '02-analysis', roundId: 'r-ana', kind: 'node-complete', actorId: 'alice', createdAt: '2026-11-27T01:08:00.000Z', body: { resultRefs: [{ resultId: 'res-ana-1', version: 1 }], adoptedMaterials:[{materialId:'mat-prd',version:2,linkId:'prd-v2',resultId:'res-ana-1',deliverableKey:'prd'}], requirementRevision: 2 } });
        f.view.readSequence += 1;
        f.view.snapshotCursor = 'cursor-v2';
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } });
        return;
      }
      if (command.action === 'task.material.list') {
        const published = f.decisions.has('dec-ana-1') ? [1,2,3] : [1,2];
        await route.fulfill({
          json: {
            result: {
              materials: published.map(version=>({ materialId: 'mat-prd', version, name: '功能PRD.md', kind: 'file', state: 'published', createdBy: 'alice', createdAt: '2026-11-27T01:02:00.000Z', file:{contentType:'text/markdown',sizeBytes:prd(version).length,sha256:digest(version)} })),
              links: published.map(version=>({ linkId:'prd-v'+version,materialId: 'mat-prd', version, nodeId: '02-analysis',roundId:'r-ana', resultId: 'res-ana-1', deliverableKey: 'prd',current:version===published.at(-1) })),
              hasMore: false,
            },
          },
        });
        return;
      }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      if (command.action === 'project-session.list') { await route.fulfill({ json: { result: operations.submit(async () => ({ sessions: [] })) } }); return; }
      if (command.action === 'task.session.list') {
        const sessions = sessionMode === 'empty' ? [] : [
          {
            scope: { projectId: 'p', taskId: 't', nodeId: '02-analysis', linkId: 'l-1' },
            sessionOwnerId: 'alice', projectSessionId: 'ps-1',
            nativeIdentity: { adapterId: 'icode', instanceId: 'local', workspaceId: 'w1', nativeSessionId: 'sess-1' },
            title: '实现登录模块', createdAt: '2026-11-27T01:00:00.000Z',
            latestReady: null, latestSnapshot: null,
            cwd: '/work/s8-b',
            continuedFrom: { snapshotId: 'snap-origin', streamId: 'stream-origin', sourceRevision: 1 },
          },
        ];
        await route.fulfill({ json: { result: { sessions, nextCursor: null } } });
        return;
      }
      if (command.action === 'shared-session.queue.status') {
        await route.fulfill({ json: { result: operations.submit(async () => ({ jobs: [], sources: {}, subscriptions: [], captures: {} })) } });
        return;
      }
      if (command.action === 'status') {
        await route.fulfill({ json: { result: operations.submit(async () => ({ consent: { enabled: true }, auth: 'ready', server: 'unavailable', sync: { running: false }, queue: { prepared: 0, sending: 0, failed: 0, conflict: 0 } })) } });
        return;
      }
      if (command.action === 'node.applicability.decide') {
        f.view.task.revision += 1;
        f.view.nodes[0].revision += 1;
        f.view.nodes[0].round.applicabilityDecisionId = 'dec-app-1';
        f.decisions.set('dec-app-1', {
          decisionId: 'dec-app-1', nodeId: '01-develop', roundId: 'r-dev', kind: 'node-applicability', actorId: 'alice', createdAt: '2026-11-27T01:10:00.000Z',
          body: { verification: 'owner-attested', verdict: 'applicable', reason: '需要开发实现', requirementRevision: f.view.requirement.revision, flowRevision: 1, policyRevision: 1, sources: [] },
        });
        f.view.readSequence += 1;
        f.view.snapshotCursor = `cursor-${f.view.readSequence}`;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43261/#projects?project=p&tab=workspace&task=t');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    const firstNodeTitle = page.locator('[data-workspace-node-title]', { hasText: '任务分析' });
    await firstNodeTitle.waitFor();
    assert.equal(await page.getByRole('tab', { name: '概览', exact: true }).getAttribute('aria-selected'), 'true');
    await page.getByText(/显式确认当前后续流程修订/).waitFor();
    assert.equal(await page.getByText(/显式确认当前后续流修订/).count(), 0);

    await page.getByRole('region', { name: '当前节点进展', exact: true }).waitFor();
    assert.equal(await page.getByRole('region', { name: '任务级最新进展', exact: true }).count(), 0);
    assert.equal(await page.getByText('多节点任务的任务级进展同步', { exact: true }).count(), 0);

    await page.getByRole('button', { name: '变更任务分析状态', exact: true }).click();
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).click();
    const completeModal = page.getByRole('dialog', { name: '验收 · 功能开发全链路', exact: true });
    await completeModal.waitFor();
    assert.equal(await completeModal.getByRole('radio', { name: '成果 v1', exact: true }).isChecked(), true);
    await completeModal.getByText('已就绪', { exact: true }).waitFor();
    assert.equal(await completeModal.getByText('待上传', { exact: true }).count(), 0);
    const preview = page.getByRole('dialog', { name: '文件预览', exact: true });
    const checkPreview = async (version: number) => {
      await preview.getByRole('article').getByText('方案正文 v' + version, {exact:true}).waitFor();
      await preview.getByRole('button', {name:'关闭预览'}).click();
      await preview.waitFor({state:'hidden'});
    };
    await completeModal.getByRole('button', {name:'功能PRD.md · v2',exact:true}).click();
    await checkPreview(2);
    assert.equal(await completeModal.getByRole('radio', { name: '成果 v1', exact: true }).isChecked(), true);
    await completeModal.getByRole('button', { name: 'Close', exact: true }).click();
    await completeModal.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '查看详情：要求变更', exact: true }).click();
    const diffDrawer = page.getByRole('dialog', { name: '要求变更' });
    await diffDrawer.getByText('当前生效 v1', { exact: true }).first().waitFor();
    await diffDrawer.getByText('v1 原始目标', { exact: true }).waitFor();
    await diffDrawer.getByText('提案 v2', { exact: true }).first().waitFor();
    await diffDrawer.getByText('v2 新目标', { exact: true }).waitFor();
    await diffDrawer.getByText('已变更', { exact: true }).first().waitFor();
    await diffDrawer.getByText('未变更', { exact: true }).waitFor();
    await diffDrawer.getByRole('button', { name: '确认生效', exact: true }).click();
    await diffDrawer.waitFor({ state: 'hidden' });
    await page.getByText('要求变更已生效（v2）', { exact: true }).waitFor();
    await page.evaluate(() => { window.location.hash = '#projects?project=p&tab=overview'; });
    await page.getByText('要求变更已生效（v2）', { exact: true }).waitFor({ state: 'hidden' });

    await page.getByRole('tab', { name: '会话', exact: true }).click();
    await page.getByRole('button', { name: '用 Agent 处理', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: '新建会话', exact: true }).count(), 1);
    sessionMode = 'populated';
    await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.getByText('待首次同步', { exact: true }).waitFor();
    await page.getByText('Fork 派生', { exact: true }).waitFor();
    await page.getByText('s8-b', { exact: true }).waitFor();
    assert.equal(await page.getByText('同步失败', { exact: true }).count(), 0);

    await page.getByRole('button', { name: /开发实现/ }).first().click();
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    const materialsRegion = page.getByRole('region', { name: '最新材料与关联' });
    await materialsRegion.getByText('功能PRD.md', { exact: true }).waitFor();
    assert.equal(await materialsRegion.getByText('功能PRD.md', { exact: true }).count(),1,'three published versions form one document card')
    await materialsRegion.getByRole('button',{name:'版本 (3)',exact:true}).waitFor()
    await materialsRegion.getByRole('button',{name:'功能PRD.md',exact:true}).click()
    await checkPreview(3)
    await page.getByText('PRD 文档', { exact: true }).waitFor();
    assert.equal(await page.getByText('未添加材料', { exact: true }).count(), 0);

    await page.getByRole('tab', { name: '流程', exact: true }).click();
    await page.getByRole('tab', { name: '概览', exact: true }).click();
    const handoff = page.getByRole('region', {name:'上游交接'});
    await handoff.getByRole('button',{name:'功能PRD.md · v2',exact:true}).click();
    await checkPreview(2);
    assert.deepEqual(reads,[2,3,2]);
    await page.getByRole('button',{name:/任务分析/}).first().click()
    await page.getByRole('button',{name:'查看成果',exact:true}).click()
    const materialResult=page.getByRole('dialog',{name:'成果详情',exact:true})
    await materialResult.getByRole('button',{name:'功能PRD.md · v2',exact:true}).waitFor()
    assert.equal(await materialResult.getByRole('button',{name:'功能PRD.md · v1',exact:true}).count(),0)
    await materialResult.getByRole('button',{name:'版本历史（3）',exact:true}).click()
    await page.getByRole('menuitem',{name:'v1',exact:true}).waitFor()
    await page.getByRole('menuitem',{name:'v2 · 已采用',exact:true}).waitFor()
    await page.getByRole('menuitem',{name:'v3 · 当前提交',exact:true}).waitFor()
    await page.keyboard.press('Escape')
    await materialResult.getByRole('button',{name:'Close',exact:true}).click()
    await materialResult.waitFor({state:'hidden'})
    await page.getByRole('button',{name:/开发实现/}).first().click()
    await page.getByRole('button', { name: '判断节点适用性', exact: true }).click();
    const appModal = page.getByRole('dialog', { name: '业务Owner判断节点适用性', exact: true });
    await appModal.waitFor();
    try {
      await appModal.getByLabel(/人工声明/).fill('true');
      await appModal.getByLabel('节点适用性判断理由', { exact: true }).fill('经核对 PRD 需要开发');
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)} | MODAL_TEXT=${await appModal.innerText()}`);
    }
    await page.evaluate(() => {
      const w = window as unknown as { sawStaleApp?: boolean; appObserver?: MutationObserver };
      w.sawStaleApp = false;
      w.appObserver = new MutationObserver(() => {
        if (document.body.innerText.includes('判断依据已变更，原草稿保留')) w.sawStaleApp = true;
      });
      w.appObserver.observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await appModal.getByRole('button', { name: '提交适用性判断', exact: true }).click();
    await appModal.waitFor({ state: 'hidden' });
    const sawStaleApp = await page.evaluate(() => {
      const w = window as unknown as { sawStaleApp?: boolean; appObserver?: MutationObserver };
      w.appObserver?.disconnect();
      return Boolean(w.sawStaleApp);
    });
    assert.equal(sawStaleApp, false, 'submitting applicability must never flash stale-basis warning during self-commit close');

    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});


caseTest('colliding normalized linked sessions keep distinct row actions and original link scopes', {
  category: 'unit', reason: 'Renders the real LiveSessionPanel with the observed same task/same repository basename collision; full identity and cwd remain available, and each row owns its read and continue actions across refresh.', timeout: 30000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'session-label-collision-')), file = join(directory, 'ui.js');
  const nativeIds = ['e691a7d2-5fcc-44cd-909f-4cb697a069c2', '135e2b38-1a27-4000-bec2-7e790b786e31'];
  const cwds = ['C:\\work\\协作验收 Golden Repo', 'C:\\work\\s8-b\\协作验收 Golden Repo'];
  const raw = '本次场景：节点协作。使用 teams-collaboration，按需读取 references/task-collaboration.md。当前任务：双会话材料验收。当前环节：任务分析。';
  const links = [...nativeIds, 'ordinary-native'].map((nativeSessionId, index) => ({
    scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: `original-link-${index}` }, roundId: 'r', createdAt: '2026-11-29T01:00:00Z',
    projectSessionId: `project-session-${index}`, sessionOwnerId: 'alice', nativeIdentity: { adapterId: 'chrys', nativeSessionId, instanceId: 'original-instance', workspaceId: 'original-workspace' },
    title: index < 2 ? raw : '单独排查会话', hasTextIndex: index === 0, latestReady: { syncedAt: `2026-11-29T01:0${index}:00Z`, snapshotRef: { descriptor: { source: { cwd: cwds[index] ?? 'C:\\ordinary' } } } },
  }));
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';
      import {LiveSessionPanel} from './business/domain/team-collaboration/src/client/ui/experience-sessions.tsx';
      import {uiCss} from './framework/client/ui/src/styles.ts';
      const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
      window.reads=[];
      const regions={mount:(_node,request)=>{window.reads.push(request.input);window.closeRead=()=>request.onIntent({type:'project-session.close'});return ()=>{}}};
      const context={regions,signal:new AbortController().signal,regionInput:{requestIdentity:identity},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return{response,value:await response.json()}}}};
      createRoot(document.getElementById('app')).render(<LiveSessionPanel context={context} input={${JSON.stringify(input)}} taskId="t" nodeId="n" nodeTitle="任务分析"/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage(); page.setDefaultTimeout(5000);
    const operations = new UiOperations(); let reads = 0; let unlinked: unknown;
    const respond = async (command: Record<string, unknown>) => {
      if (command.action === 'task.session.list') { reads++; return { sessions: (command.scope as { nodeId?: string }).nodeId ? links : [], nextCursor: null }; }
      if (command.action === 'task.session.unlink') { unlinked = command.scope; return { status: 'unlinked' }; }
      if (command.action === 'project-session.list') return { sessions: [], next: undefined };
      throw new Error(`Unexpected session fixture action: ${command.action}`);
    };
    await page.route('http://127.0.0.1:47228/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }); return; }
      const request = route.request().postDataJSON();
      const result = request.action === 'ui.submit' ? operations.submit(() => respond(request.command)) : request.action === 'ui.result' ? operations.read(request.id) : await respond(request);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:47228'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const row = (index: number) => page.getByRole('group').filter({ hasText: index < 2 ? nativeIds[index].slice(-8) : '单独排查会话' });
    await page.getByRole('group').filter({ hasText: '双会话材料验收' }).first().waitFor();
    assert.equal(await page.getByRole('group').filter({ hasText: '双会话材料验收' }).count(), 2, 'both original links render independently');
    await row(0).waitFor(); await row(1).waitFor();
    assert.notEqual(await row(0).innerText(), await row(1).innerText());
    for (let index = 0; index < 2; index++) {
      await row(index).getByText(`#${nativeIds[index].slice(-8)}`, { exact: true }).hover();
      const tooltip = page.getByRole('tooltip').filter({ hasText: nativeIds[index] }); await tooltip.waitFor();
      await assertLocatorInnerTextContains(tooltip, nativeIds[index]);
      await assertLocatorInnerTextContains(tooltip, cwds[index]);
      await page.mouse.move(0, 0); await tooltip.waitFor({ state: 'hidden' });
    }
    assert.doesNotMatch(await row(2).innerText(), /ordinary-native|#/);
    await row(1).getByText(/快照同步于/).waitFor();
    await row(1).getByText('问答未就绪', { exact: true }).waitFor();
    await assertLocatorCount(row(0).getByText('问答未就绪'), 0);
    assert.equal(await row(1).getByRole('button', { name: '查看问答' }).isDisabled(), true);
    assert.equal(await row(1).getByRole('button', { name: '从此会话继续' }).isEnabled(), true);
    await row(0).getByRole('button', { name: '查看问答' }).click();
    await page.waitForFunction(() => (window as any).reads.length === 1);
    await page.evaluate(() => (window as any).closeRead());
    await row(1).getByRole('button', { name: '从此会话继续' }).click();
    await page.waitForFunction(() => (window as any).reads.length === 2);
    assert.deepEqual(await page.evaluate(() => (window as any).reads.map(({ sessionId, initialMode, targetScope }: any) => [sessionId, initialMode, targetScope])), [
      ['project-session-0', 'read', { projectId: 'p', taskId: 't', nodeId: 'n' }],
      ['project-session-1', 'fork', { projectId: 'p', taskId: 't', nodeId: 'n' }],
    ]);
    await page.evaluate(() => (window as any).closeRead());
    await row(1).getByRole('button', { name: '更多会话操作' }).click();
    const unlinkReply = page.waitForResponse(response => {
      if (response.request().method() !== 'POST') return false;
      const request = response.request().postDataJSON();
      return (request.action === 'ui.submit' ? request.command.action : request.action) === 'task.session.unlink';
    });
    await page.getByRole('menuitem', { name: '解除任务关联' }).click();
    await unlinkReply;
    await page.waitForFunction(() => !document.querySelector('button[aria-label="刷新"]')?.classList.contains('ant-btn-loading'));
    assert.deepEqual(unlinked, links[1].scope);
    const before = reads; await page.getByRole('button', { name: '刷新', exact: true }).click();
    await page.waitForFunction(() => !document.querySelector('button[aria-label="刷新"]')?.classList.contains('ant-btn-loading')); assert.ok(reads > before);
    assert.equal(await row(1).getByRole('button', { name: '从此会话继续' }).isEnabled(), true);
    assert.doesNotMatch(await page.locator('body').innerText(), /Unexpected session fixture/);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('four-stage task canvas reserves a control area outside node cards at zoom and fit', {
  category: 'unit', reason: 'Real Chromium geometry reproduces the original four-stage card/tool overlap and verifies separate control space at initial zoom, fit and 120%, preserving the same node selection and labels in both themes.', timeout: 30000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'canvas-control-space-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    await build({ stdin: { contents: `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
      import {ConfigProvider,theme} from 'antd';import {WorkflowCanvas} from '@icode-teams/internal-collab-ui/workflow';import {uiCss} from './framework/client/ui/src/styles.ts';
      const mode=new URLSearchParams(location.search).get('theme')||'light';document.documentElement.dataset.theme=mode;
      const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);document.body.style.margin='0';
      function App(){const[selected,setSelected]=useState('n4');return <ConfigProvider theme={{algorithm:mode==='dark'?theme.darkAlgorithm:theme.defaultAlgorithm,token:{motion:false}}}><div style={{width:1100}}><WorkflowCanvas nodes={[1,2,3,4].map(i=>({id:'n'+i,title:'阶段'+i,status:'已完成'}))} edges={[1,2,3].map(i=>({from:'n'+i,to:'n'+(i+1),kind:'dependency'}))} selected={selected} onSelect={setSelected}/></div></ConfigProvider>}createRoot(document.getElementById('app')).render(<App/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
    await page.route('http://canvas-control.test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' }));
    for (const mode of ['light', 'dark']) {
      await page.goto(`http://canvas-control.test/?theme=${mode}`); await page.addScriptTag({ content: await readFile(file, 'utf8') });
      const canvas = page.getByRole('region', { name: '任务流画布', exact: true });
      await canvas.getByRole('button', { name: '节点 阶段4', exact: true }).waitFor();
      const assertSafe = async () => {
        const bar = await canvas.getByRole('button', { name: '缩小任务流', exact: true }).evaluate(element => element.closest('.ant-space')!.parentElement!.getBoundingClientRect().toJSON());
        const viewport = (await canvas.locator(':scope > div').first().boundingBox())!;
        for (const card of await canvas.getByRole('button', { name: /^节点 阶段/ }).all()) {
          const box = (await card.boundingBox())!;
          const visibleBottom = Math.min(box.y + box.height, viewport.y + viewport.height);
          if (box.x < bar.x + bar.width && box.x + box.width > bar.x) assert.ok(visibleBottom + 4 <= bar.y, `${mode}: visible node bottom ${visibleBottom} overlaps controls at ${bar.y}`);
        }
      };
      await assertSafe();
      await canvas.getByRole('button', { name: '适合全部', exact: true }).click(); await assertSafe();
      await canvas.getByRole('button', { name: '自动布局', exact: true }).click();
      await canvas.getByRole('button', { name: '放大任务流', exact: true }).click({ clickCount: 2 }); await assertSafe();
      await canvas.getByRole('button', { name: '节点 阶段3', exact: true }).click();
      assert.equal(await canvas.getByRole('button', { name: '节点 阶段3', exact: true }).getAttribute('aria-pressed'), 'true');
    }
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('workspace phase and primary action follow the state x role matrix', {
  category: 'unit',
  reason: 'Pure derivation of workspace phase badge, single primary action by state x role, and relative time formatting.',
}, async () => {
  const { workspacePhase, workspacePrimary } = await import('../../../domain/team-collaboration/src/client/ui/experience-workspace-phase.js');
  const { relativeTime } = await import('../../../domain/team-collaboration/src/client/ui/experience-person.js');
  const baseTask = { id: 't1', title: 'T', type: '普通任务', owner: 'owner', lifecycle: 'active' as const, requirements: [], workflow: { id: 'w', version: '1', title: 'W', description: '', taskTypes: [], nodes: [], edges: [] }, nodes: [], sources: [], materials: [], events: [] };
  const node = (patch: Partial<import('../../../domain/team-collaboration/src/client/ui/experience-model.js').PreviewNode>) => ({ id: 'n1', title: 'N', instructions: '', owner: 'member', status: '待开始' as const, submissions: [], sessions: [], ...patch });

  assert.equal(workspacePhase(baseTask, node({ status: '待开始', round: 1 })), '待开始');
  assert.equal(workspacePhase(baseTask, node({ status: '进行中', round: 1 })), '进行中');
  assert.equal(workspacePhase(baseTask, node({ status: '进行中', round: 1, requested: { author: 'member', status: '已完成' } })), '待验收');
  assert.equal(workspacePhase(baseTask, node({ status: '进行中', round: 2 })), '返工中');
  assert.equal(workspacePhase(baseTask, node({ status: '已完成', round: 2 })), '已完成');
  assert.equal(workspacePhase({ ...baseTask, lifecycle: 'cancelled' }, node({ status: '进行中' })), '已取消');

  assert.deepEqual(workspacePrimary('待开始', { assignee: true, decider: false }), { kind: 'icode', label: '用 Agent 开始' });
  assert.equal(workspacePrimary('待开始', { assignee: false, decider: true }), undefined);
  assert.deepEqual(workspacePrimary('进行中', { assignee: true, decider: false }), { kind: 'icode', label: '用 Agent 继续处理' });
  assert.equal(workspacePrimary('进行中', { assignee: false, decider: true }), undefined);
  assert.deepEqual(workspacePrimary('待验收', { assignee: false, decider: true }), { kind: 'review', label: '验收' });
  assert.equal(workspacePrimary('待验收', { assignee: true, decider: false }), undefined);
  assert.deepEqual(workspacePrimary('返工中', { assignee: true, decider: false }), { kind: 'icode', label: '用 Agent 处理返工' });
  assert.equal(workspacePrimary('返工中', { assignee: false, decider: true }), undefined);
  assert.equal(workspacePrimary('已完成', { assignee: true, decider: true }), undefined);

  const now = Date.parse('2026-11-30T12:00:00Z');
  assert.equal(relativeTime(now - 20_000, now), '刚刚');
  assert.equal(relativeTime(now - 3 * 60_000, now), '3 分钟前');
  assert.equal(relativeTime(now - 2 * 3600_000, now), '2 小时前');
  assert.equal(relativeTime(now - 5 * 86400_000, now), '5 天前');
});

caseTest('node status actions expose supported transitions and distinguish member requests from direct decisions', {
  category: 'unit', reason: 'The node menu must not offer an invalid reset of an in-progress round or represent a progress report as a state change, and must respect applicability, lifecycle and actor authority.',
}, async () => {
  const { nodeStatusActions } = await import('../../../domain/team-collaboration/src/client/ui/experience-node-actions.js');
  const f = fixture(), controller = new LiveExperienceController(input, f.call);
  await controller.list(); await controller.select('t', 'n');
  const task = controller.getSnapshot().tasks[0], node = task.nodes[0];
  const member = { ...input, access: 'member' as const, actor: { id: 'bob', name: 'Bob' } };
  assert.deepEqual(nodeStatusActions(input, task, node).map(item => item.key), ['complete', 'progress']);
  assert.equal(nodeStatusActions(member, task, node)[0].label, '申请完成节点');
  assert.equal(nodeStatusActions(input, task, { ...node, status: '待开始' })[0].label, '开始节点');
  assert.equal(nodeStatusActions(member, task, { ...node, status: '待开始' })[0].label, '申请开始节点');
  assert.equal(nodeStatusActions(input, task, { ...node, status: '已完成' })[0].label, '重开节点');
  assert.equal(nodeStatusActions(member, task, { ...node, status: '已完成' })[0].label, '申请重开节点');
  assert.equal(nodeStatusActions(input, task, { ...node, requested: { status: '已完成', author: 'bob' } })[0].label, '验收');
  const stale = nodeStatusActions(input, task, { ...node, status: '待开始', applicability: { state: 'stale' } });
  assert.equal(stale.find(item => item.key === 'start')?.disabled, true);
  assert.equal(stale.find(item => item.key === 'complete')?.disabled, true);
  const dependent = { ...task, workflow: { ...task.workflow, edges: [{ from: 'upstream', to: node.id, kind: 'dependency' as const }] } };
  assert.equal(nodeStatusActions(input, dependent, { ...node, status: '待开始' }).find(item => item.key === 'start')?.disabled, true);
  dependent.nodes = [...task.nodes, { ...node, id: 'upstream', status: '已完成' }];
  assert.equal(nodeStatusActions(input, dependent, { ...node, status: '待开始' }).find(item => item.key === 'start')?.disabled, false);
  assert.deepEqual(nodeStatusActions({ ...input, access: 'public' }, task, node), []);
  assert.deepEqual(nodeStatusActions(input, { ...task, lifecycle: 'cancelled' }, node), []);
  assert.deepEqual(nodeStatusActions(input, task, { ...node, status: '不适用' }), []);
});

caseTest('node owner and status controls act on an unselected card without redirecting its handoff or completion drafts', {
  category: 'unit', reason: 'Chromium mounts the production workspace to verify card-local assignment, failed writes, exact node targeting, separate selection and keyboard controls, and the shared header controls in light and dark themes.', timeout: 60000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'node-actions-ui-')), file = join(directory, 'ui.js');
  const f = fixture();
  f.view.nodes.push({ ...structuredClone(f.view.nodes[0]), nodeId: 'second', title: 'Parallel node', round: { ...f.view.nodes[0].round, roundId: 'second-round', state: 'pending' } });
  f.view.flow.nodes.push({ ...f.view.flow.nodes[0], nodeId: 'second', title: 'Parallel node', completion: '核对并行节点的成果' });
  const writes: Record<string, unknown>[] = [];
  const browser = await launchTestBrowser();
  let rejectAssignment = false;
  try {
    await build({ stdin: { contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
      import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
      import {uiCss} from './framework/client/ui/src/styles.ts';
      const mode=new URLSearchParams(location.search).get('theme')||'light';document.documentElement.dataset.theme=mode;
      const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
      const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
      const regionInput={...${JSON.stringify(input)},requestIdentity:identity};
      mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>mode,subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)}});`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43268/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.operationId) writes.push(command);
      if (command.action === 'node.assign' && rejectAssignment) {
        await route.fulfill({ status: 403, json: { error: 'current project membership is required' } }); return;
      }
      if (command.action === 'node.start') {
        const node = f.view.nodes.find(entry => entry.nodeId === (command.scope as { nodeId: string }).nodeId)!;
        node.round.state = 'in-progress'; node.revision++; f.view.task.revision++; f.view.readSequence++;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } }); return;
      }
      if (command.action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (command.action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      await route.fulfill({ json: { result: await f.call(command) } });
    });
    await page.goto('http://127.0.0.1:43268/?theme=light'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const canvas = page.getByRole('region', { name: '任务流画布', exact: true });
    const selected = canvas.getByRole('button', { name: '节点 Node', exact: true });
    const other = canvas.getByRole('button', { name: '节点 Parallel node', exact: true });
    await other.waitFor();
    assert.equal(await selected.getAttribute('aria-pressed'), 'true');
    assert.equal(await page.locator('button button').count(), 0, 'card controls must not nest interactive buttons');
    await other.click();
    assert.equal(await other.getAttribute('aria-pressed'), 'true');
    const owner = page.getByRole('button', { name: '分配Parallel node负责人', exact: true });
    await owner.focus(); await page.keyboard.press('Enter');
    await selectAntdOption(page, page.getByRole('combobox', { name: '分配Parallel node负责人', exact: true }), 'Bob');
    await other.locator('..').getByText('Bob', { exact: true }).waitFor();
    assert.equal((writes[0].scope as { nodeId: string }).nodeId, 'second');
    assert.equal((writes[0].expected as { roundId: string }).roundId, 'second-round');
    assert.equal(f.view.nodes[0].ownerId, 'alice');
    assert.equal(await other.getAttribute('aria-pressed'), 'true');

    rejectAssignment = true;
    await owner.click();
    await selectAntdOption(page, page.getByRole('combobox', { name: '分配Parallel node负责人', exact: true }), 'Alice');
    await page.locator('.ant-popover').getByRole('alert').waitFor();
    assert.equal(f.view.nodes[1].ownerId, 'bob');
    rejectAssignment = false;
    await page.getByRole('button', { name: '分工与交接', exact: true }).click();
    const handoff = page.getByRole('dialog', { name: '分工与交接', exact: true });
    await handoff.getByText('Parallel node', { exact: true }).waitFor();
    await handoff.getByLabel('下一步', { exact: true }).fill('接手并行节点的交付');
    await handoff.getByRole('button', { name: '保存分工与交接', exact: true }).click();
    await handoff.waitFor({ state: 'hidden' });
    const handoffWrite = writes.at(-1)!;
    assert.equal((handoffWrite.scope as { nodeId: string }).nodeId, 'second');
    assert.match((handoffWrite.input as { reason: string }).reason, /接手并行节点的交付/);

    const status = page.getByRole('button', { name: '变更Parallel node状态', exact: true });
    await status.click(); await page.getByRole('menuitem', { name: '开始节点', exact: true }).click();
    await status.filter({ hasText: '进行中' }).waitFor();
    assert.equal(writes.at(-1)!.action, 'node.start');
    assert.equal((writes.at(-1)!.scope as { nodeId: string }).nodeId, 'second');
    await status.click();
    assert.equal(await page.getByRole('menuitem', { name: '开始节点', exact: true }).count(), 0);
    assert.equal(await page.getByRole('menuitem', { name: '待开始', exact: true }).count(), 0);
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).click();
    const review = page.getByRole('dialog', { name: '验收 · Real task', exact: true });
    await review.getByText('核对并行节点的成果', { exact: true }).waitFor();
    assert.equal(await review.getByRole('button', { name: '验收通过', exact: true }).isDisabled(), true);
    await review.getByRole('button', { name: 'Close', exact: true }).click();
    await status.click(); await page.getByRole('menuitem', { name: '报告阻塞', exact: true }).click();
    const progress = page.getByRole('dialog', { name: '记录进展', exact: true });
    await progress.getByText('Parallel node', { exact: true }).waitFor();
    assert.equal(writes.filter(command => command.action === 'progress.append').length, 0, 'opening a report must not write canned progress');
    await progress.getByLabel('进展正文', { exact: true }).fill('并行节点等待接口确认');
    await progress.getByRole('button', { name: 'Close', exact: true }).click();
    await status.click(); await page.getByRole('menuitem', { name: '报告阻塞', exact: true }).click();
    assert.equal(await progress.getByLabel('进展正文', { exact: true }).inputValue(), '并行节点等待接口确认');
    await progress.getByRole('button', { name: 'Close', exact: true }).click();
    assert.equal(await other.getAttribute('aria-pressed'), 'true');

    await selected.click();
    await page.getByRole('button', { name: '收起任务流', exact: true }).click();
    await page.getByRole('button', { name: '分配Node负责人', exact: true }).click();
    await page.getByRole('combobox', { name: '分配Node负责人', exact: true }).waitFor();
    await page.getByRole('button', { name: '分配Node负责人', exact: true }).click();
    await page.getByRole('button', { name: '变更Node状态', exact: true }).click();
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).waitFor();
    await page.keyboard.press('Escape');

    await page.goto('http://127.0.0.1:43268/?theme=dark'); await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await other.click();
    await page.getByRole('button', { name: '分配Parallel node负责人', exact: true }).waitFor();
    const card = other.locator('..');
    const box = (await card.boundingBox())!;
    for (const button of await card.getByRole('button').all()) {
      const bounds = (await button.boundingBox())!;
      assert.ok(bounds.x >= box.x - 1 && bounds.x + bounds.width <= box.x + box.width + 1, 'node action must fit within its card');
    }
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('review drawer selects newest result card, rejects pending completion with reason, guides rework without pending request, and approves with preserved contract confirmations', {
  category: 'unit',
  reason: 'Browser regression for the Owner review drawer covering radio result cards, default newest selection, expandable full text, Owner/member action separation, rejection with reason via node.action.decide, iCode fallback when no completion request is pending, and approval with taskGoalAchieved and analysisConfirmation.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'review-drawer-ux-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    const f = fixture();
    f.view.task.title = '规范化项目标签';
    f.view.nodes[0].nodeId = 'node-analysis';
    f.view.nodes[0].title = '任务分析';
    f.view.nodes[0].ownerId = 'alice';
    f.view.flow.nodes[0] = { ...f.view.flow.nodes[0], nodeId: 'node-analysis', title: '任务分析', ownerId: 'alice', nodeType: 'task-analysis' } as typeof f.view.flow.nodes[0];
    const nowMs = Date.now();
    const longResultText = '第一行：测试 6/6 通过，覆盖边界用例\n第二行：交付 project-tag.mjs 与 project-tag.test.mjs\n第三行：完整日志详情，包含 24 码点与前导连字符断言输出，展开后应可见。';
    const resultItems = [
      { id: 'res-v1', kind: 'result', nodeId: 'node-analysis', roundId: 'r', version: 1, actorId: 'bob', requirementRevision: 1, flowRevision: 1, createdAt: new Date(nowMs - 65 * 60_000).toISOString(), body: { text: '初版实现，尚缺边界单测' } },
      { id: 'res-v2', kind: 'result', nodeId: 'node-analysis', roundId: 'r', version: 1, actorId: 'bob', requirementRevision: 1, flowRevision: 1, createdAt: new Date(nowMs - 3 * 60_000).toISOString(), body: { text: longResultText } },
    ];
    let pendingRequest: Record<string, unknown> | null = {
      requestId: 'req-complete-v2', kind: 'node-complete', nodeId: 'node-analysis', roundId: 'r',
      actorId: 'bob', status: 'pending', body: { resultRefs: [{ resultId: 'res-v2', version: 1 }] },
      createdAt: new Date(nowMs - 2 * 60_000).toISOString(),
    };
    const decideCalls: Record<string, unknown>[] = [];
    const completeCalls: Record<string, unknown>[] = [];
    const ownerInput: ProjectExperienceInput = {
      ...input,
      actor: { id: 'alice', name: 'Alice' },
      access: 'owner',
      members: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    };
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(ownerInput)},nodeId:'node-analysis',requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43266/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      const action = String(command.action);
      const body = (command.input ?? {}) as Record<string, unknown>;
      if (action === 'task.list') { await route.fulfill({ json: { result: { contractVersion: 1, tasks: [listedTask(f.view as unknown as TaskView, resultItems.length)], hasMore: false, nextCursor: null } } }); return; }
      if (action === 'task.view.get') { await route.fulfill({ json: { result: { ...structuredClone(f.view), summary: listedTask(f.view as unknown as TaskView, resultItems.length).summary } } }); return; }
      if (action === 'content.list') {
        const refs = body.kind === 'result' ? resultItems.map(item => ({ id: item.id })) : [];
        await route.fulfill({ json: { result: { content: body.order === 'oldest' ? refs : refs.toReversed(), hasMore: false } } });
        return;
      }
      if (action === 'content.get') { await route.fulfill({ json: { result: { content: resultItems.find(item => item.id === body.id) } } }); return; }
      if (action === 'task.requests.list') { await route.fulfill({ json: { result: { items: pendingRequest ? [{ id: pendingRequest.requestId }] : [], hasMore: false } } }); return; }
      if (action === 'task.request.get') { await route.fulfill({ json: { result: { request: pendingRequest } } }); return; }
      if (action === 'task.material.list') { await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } }); return; }
      if (action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      if (action === 'task.session.list') { await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } }); return; }
      if (action === 'project-session.list') { await route.fulfill({ json: { result: { sessions: [] } } }); return; }
      if (action === 'node.action.decide') {
        decideCalls.push(command);
        if (body.decision === 'reject' && pendingRequest) {
          pendingRequest = { ...pendingRequest, status: 'rejected' };
          f.view.task.revision++; f.view.nodes[0].revision++; f.view.readSequence++;
        }
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } });
        return;
      }
      if (action === 'node.complete') {
        completeCalls.push(command);
        f.view.nodes[0].round.state = 'completed';
        f.view.nodes[0].round.decisionId = 'dec-complete-1';
        f.decisions.set('dec-complete-1', { decisionId: 'dec-complete-1', actorId: 'alice', createdAt: new Date().toISOString(), body: { resultRefs: body.resultRefs, requirementRevision: 1 } });
        f.view.task.status = 'completed';
        f.view.task.revision++; f.view.nodes[0].revision++; f.view.readSequence++;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: f.view.readSequence } } });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43266/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: '核对成果并完成', exact: true }).click();
    const drawer = page.getByRole('dialog', { name: '验收 · 规范化项目标签', exact: true });
    await drawer.waitFor();

    const radios = drawer.getByRole('radiogroup', { name: '验收成果', exact: true });
    assert.equal(await radios.getByRole('radio').count(), 2);
    assert.equal(await radios.getByRole('radio', { name: '成果 v2', exact: true }).isChecked(), true);
    const cardsText = await radios.innerText();
    assert.match(cardsText, /Bob/);
    assert.match(cardsText, /分钟前/);
    assert.match(cardsText, /待验收/);
    assert.equal(await drawer.getByRole('button', { name: '提交新成果', exact: true }).count(), 0);

    await drawer.getByRole('button', { name: '退回修改', exact: true }).click();
    const confirmReject = drawer.getByRole('button', { name: '确认退回', exact: true });
    assert.equal(await confirmReject.isDisabled(), true);
    await drawer.getByLabel('退回原因', { exact: true }).fill('缺少前导连字符的边界单测，请补充后重新提交');
    assert.equal(await confirmReject.isDisabled(), false);
    await confirmReject.click();
    await drawer.waitFor({ state: 'hidden' });
    assert.equal(decideCalls.length, 1);
    const rejectPayload = decideCalls[0].input as Record<string, unknown>;
    assert.equal(rejectPayload.requestId, 'req-complete-v2');
    assert.equal(rejectPayload.decision, 'reject');
    assert.equal(rejectPayload.reason, '缺少前导连字符的边界单测，请补充后重新提交');

    await page.getByRole('button', { name: /^变更.*状态$/ }).click();
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).click();
    await drawer.waitFor();
    await drawer.getByRole('button', { name: '退回修改', exact: true }).click();
    const sessionsModal = page.getByRole('dialog', { name: '任务会话与接续', exact: true });
    await sessionsModal.waitFor();
    await sessionsModal.getByRole('button', { name: 'Close', exact: true }).click();
    await sessionsModal.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: /^变更.*状态$/ }).click();
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).click();
    await drawer.waitFor();
    await drawer.getByRole('note', { name: '验收后流程' }).getByText('通过后任务完成，无后续节点', { exact: true }).waitFor();
    assert.equal(await drawer.getByRole('checkbox').count(), 1);
    const approveBtn = drawer.getByRole('button', { name: '验收通过', exact: true });
    assert.equal(await approveBtn.isDisabled(), true);
    await drawer.getByRole('checkbox', { name: '确认任务目标已达成，并沿用流程 v1', exact: true }).check();
    assert.equal(await approveBtn.isDisabled(), false);
    await approveBtn.click();
    await drawer.waitFor({ state: 'hidden' });
    assert.equal(completeCalls.length, 1);
    const completePayload = completeCalls[0].input as Record<string, unknown>;
    assert.deepEqual(completePayload.resultRefs, [{ resultId: 'res-v2', version: 1 }]);
    assert.equal(completePayload.taskGoalAchieved, true);
    assert.deepEqual(completePayload.analysisConfirmation, { flowRevision: 1 });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});

caseTest('task owner member uses direct single-task commands and node controls while non-owner member stays on proposal/request paths', {
  category: 'unit',
  reason: 'Verifies LiveExperienceController command routing, nodeStatusActions labels, permission helpers and error formatting for Task Owner single-task delegation without expanding non-owner or public permissions.',
}, async () => {
  const { canManageTask, canDecideNode } = await import('../../../domain/team-collaboration/src/client/ui/experience-model.js');
  const { nodeStatusActions } = await import('../../../domain/team-collaboration/src/client/ui/experience-node-actions.js');

  const taskOwnerInput: ProjectExperienceInput = {
    ...input,
    access: 'member',
    actor: { id: 'bob', name: 'Bob' },
    members: [
      { id: 'alice', name: 'Alice' },
      { id: 'bob', name: 'Bob' },
      { id: 'carol', name: 'Carol' },
    ],
  };
  const nonOwnerMemberInput: ProjectExperienceInput = {
    ...taskOwnerInput,
    actor: { id: 'carol', name: 'Carol' },
  };
  const publicTaskOwnerInput: ProjectExperienceInput = {
    ...taskOwnerInput,
    access: 'public',
  };

  assert.equal(canManageTask(taskOwnerInput, { owner: 'bob' }), true);
  assert.equal(canManageTask(taskOwnerInput, { owner: 'alice' }), false);
  assert.equal(canManageTask(taskOwnerInput, { owner: '' }), false);
  assert.equal(canManageTask(publicTaskOwnerInput, { owner: 'bob' }), false);
  assert.equal(canDecideNode(taskOwnerInput, { owner: 'bob' }, { owner: 'carol' }), true);
  assert.equal(canDecideNode(nonOwnerMemberInput, { owner: 'bob' }, { owner: 'carol' }), true);
  assert.equal(canDecideNode(nonOwnerMemberInput, { owner: 'bob' }, { owner: 'alice' }), false);
  assert.equal(canDecideNode(publicTaskOwnerInput, { owner: 'bob' }, { owner: 'bob' }), false);

  const ownerFix = conditionalFixture();
  ownerFix.view.subject = 'bob';
  ownerFix.view.task.ownerId = 'bob';
  ownerFix.view.nodes[1].ownerId = 'carol';
  ownerFix.view.nodes[1].round.state = 'pending';
  const ownerWrites: string[] = [];
  const ownerCtrl = new LiveExperienceController(taskOwnerInput, async command => {
    const action = String(command.action);
    if (
      action.startsWith('task.requirements.')
      || action.startsWith('task.flow.')
      || action === 'node.applicability.decide'
      || action.startsWith('task.type.')
      || action === 'task.cancel'
      || action === 'task.reopen'
      || action === 'task.action.request'
      || action.startsWith('node.start')
      || action.startsWith('node.complete')
      || action === 'node.action.request'
    ) {
      ownerWrites.push(action);
      if (action === 'task.cancel') ownerFix.view.task.status = 'cancelled';
      if (action === 'task.reopen') ownerFix.view.task.status = 'in-progress';
      if (action === 'node.start') ownerFix.view.nodes[1].round.state = 'in-progress';
      ownerFix.view.task.revision++;
      ownerFix.view.nodes[1].revision++;
      ownerFix.view.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: ownerFix.view.readSequence };
    }
    return ownerFix.call(command);
  });
  await ownerCtrl.select('t', 'n');
  const ownerTask = ownerCtrl.getSnapshot().tasks[0];
  const carolNode = ownerTask.nodes.find(entry => entry.id === 'n')!;
  const readyCarolNode = { ...carolNode, applicability: { state: 'current' as const, verdict: 'applicable' as const, reason: 'ok' } };
  assert.equal(nodeStatusActions(taskOwnerInput, ownerTask, { ...readyCarolNode, status: '待开始' })[0].label, '开始节点');
  assert.equal(nodeStatusActions(taskOwnerInput, ownerTask, { ...readyCarolNode, status: '进行中' })[0].label, '完成节点');
  assert.equal(nodeStatusActions(taskOwnerInput, ownerTask, { ...readyCarolNode, status: '已完成' })[0].label, '重开节点');
  assert.equal(nodeStatusActions(taskOwnerInput, ownerTask, { ...readyCarolNode, status: '进行中', requested: { status: '已完成', author: 'carol' } })[0].label, '验收');

  await ownerCtrl.requirements(taskOwnerInput, 't', { goal: 'Updated goal', scope: 'Updated scope', criteria: 'Updated criteria', baseVersion: 1, impacts: { source: 'keep' } });
  await ownerCtrl.workflow(taskOwnerInput, 't', ownerTask.workflow);
  await ownerCtrl.decideApplicability(ownerCtrl.applicabilityBasis('t', 'n'), 'applicable', { 'condition-edge': 'true' }, '任务负责人确认适用');
  await ownerCtrl.changeType('t', 'bug');
  await ownerCtrl.status(taskOwnerInput, 't', 'n', '进行中');
  await ownerCtrl.complete(taskOwnerInput, 't', 'n', 'res-1');
  await ownerCtrl.lifecycle(taskOwnerInput, 't', 'cancel', { reason: '不再需要' });
  await ownerCtrl.lifecycle(taskOwnerInput, 't', 'reopen', { reason: '重新启动', nodeIds: ['n'] });

  assert.deepEqual(ownerWrites, [
    'task.requirements.apply',
    'task.flow.apply',
    'node.applicability.decide',
    'task.type.change',
    'node.start',
    'node.complete',
    'task.cancel',
    'task.reopen',
  ]);

  const memberFix = conditionalFixture();
  memberFix.view.subject = 'carol';
  memberFix.view.task.ownerId = 'bob';
  memberFix.view.nodes[1].ownerId = 'alice';
  memberFix.view.nodes[1].round.state = 'pending';
  const memberWrites: string[] = [];
  const memberCtrl = new LiveExperienceController(nonOwnerMemberInput, async command => {
    const action = String(command.action);
    if (
      action.startsWith('task.requirements.')
      || action.startsWith('task.flow.')
      || action === 'node.applicability.decide'
      || action.startsWith('task.type.')
      || action === 'task.cancel'
      || action === 'task.reopen'
      || action === 'task.action.request'
      || action.startsWith('node.start')
      || action.startsWith('node.complete')
      || action === 'node.action.request'
    ) {
      memberWrites.push(action);
      memberFix.view.task.revision++;
      memberFix.view.nodes[1].revision++;
      memberFix.view.readSequence++;
      return { contractVersion: 1, operationId: command.operationId, state: 'committed', changeSequence: memberFix.view.readSequence };
    }
    return memberFix.call(command);
  });
  await memberCtrl.select('t', 'n');
  const memberTask = memberCtrl.getSnapshot().tasks[0];
  const aliceNode = memberTask.nodes.find(entry => entry.id === 'n')!;
  const readyAliceNode = { ...aliceNode, applicability: { state: 'current' as const, verdict: 'applicable' as const, reason: 'ok' } };
  assert.equal(nodeStatusActions(nonOwnerMemberInput, memberTask, { ...readyAliceNode, status: '待开始' })[0].label, '申请开始节点');
  assert.equal(nodeStatusActions(nonOwnerMemberInput, memberTask, { ...readyAliceNode, status: '进行中' })[0].label, '申请完成节点');

  await assert.rejects(
    memberCtrl.decideApplicability(memberCtrl.applicabilityBasis('t', 'n'), 'applicable', { 'condition-edge': 'true' }, '非负责人尝试判断'),
    /只有任务负责人或业务Owner/,
  );
  await memberCtrl.requirements(nonOwnerMemberInput, 't', { goal: 'Proposed goal', scope: 'Proposed scope', criteria: 'Proposed criteria', baseVersion: 1, impacts: { source: 'keep' } });
  await memberCtrl.workflow(nonOwnerMemberInput, 't', memberTask.workflow);
  await memberCtrl.changeType('t', 'bug');
  await memberCtrl.status(nonOwnerMemberInput, 't', 'n', '进行中');
  await memberCtrl.complete(nonOwnerMemberInput, 't', 'n', 'res-1');
  await memberCtrl.lifecycle(nonOwnerMemberInput, 't', 'cancel', { reason: '申请取消' });
  memberFix.view.task.status = 'cancelled';
  await memberCtrl.refresh('t');
  await memberCtrl.lifecycle(nonOwnerMemberInput, 't', 'reopen', { reason: '申请重开', nodeIds: ['n'] });

  assert.deepEqual(memberWrites, [
    'task.requirements.propose',
    'task.flow.propose',
    'task.type.propose',
    'node.action.request',
    'node.action.request',
    'task.action.request',
    'task.action.request',
  ]);

  assert.equal(
    formatExperienceError(new Error('task owner or business owner is required')),
    '当前账号无权访问该内容或执行此操作',
  );
  assert.equal(
    formatExperienceError(new Error('node owner, task owner or business owner is required')),
    '当前账号无权访问该内容或执行此操作',
  );
  assert.equal(
    formatExperienceError(new ProjectRequestError('task owner or business owner is required', 403, false, 'permission-denied')),
    '当前账号无权访问该内容或执行此操作',
  );
});

caseTest('ExperienceMaterials and LiveExperienceController remove task-level materials and clear pending cache for re-adding', {
  category: 'unit',
  reason: 'Verifies ExperienceMaterials.remove clears matching sessionStorage pending cache so removing and re-adding the same URL or file allocates a fresh materialId/operationId, and LiveExperienceController.removeMaterial deduplicates targets, refreshes once, and blocks public access.',
}, async () => {
  const { ExperienceMaterials } = await import('../../../domain/team-collaboration/src/client/ui/experience-materials.js');

  const store = new Map<string, string>();
  const originalSessionStorage = globalThis.sessionStorage;
  const materialCalls: Array<{ action: string; operationId?: string; input: Record<string, unknown> }> = [];
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
    },
  });

  try {
    const context = {
      signal: new AbortController().signal,
      regionInput: { requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: `sha256:${'a'.repeat(64)}` } },
      observation: {
        tracedJson: async (_name: string, _url: string, init?: RequestInit) => {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { action: string; operationId?: string; input: Record<string, unknown> };
          materialCalls.push({ action: parsed.action, operationId: parsed.operationId, input: parsed.input });
          return {
            response: new Response(null, { status: 200 }),
            value: { result: { contractVersion: 1, operationId: parsed.operationId, material: { materialId: parsed.input.materialId, version: parsed.input.version, state: 'published' } } },
          };
        },
      },
    } as unknown as import('../../../../framework/client/ui/src/contracts/ui.js').UiMountContext;

    const materials = new ExperienceMaterials(context, 'p');
    const urlMaterial = { title: '参考文档', kind: '链接' as const, url: 'https://docs.example.internal/spec' };

    await materials.save('t', urlMaterial);
    const firstRef = materialCalls.find(call => call.action === 'task.material.reference')!;
    const firstMaterialId = String(firstRef.input.materialId);
    assert.ok(firstMaterialId);

    await materials.remove('t', firstMaterialId, 1);
    const removeCall = materialCalls.find(call => call.action === 'task.material.remove')!;
    assert.deepEqual(removeCall.input, { materialId: firstMaterialId, version: 1 });
    assert.ok(removeCall.operationId);

    await materials.save('t', urlMaterial);
    const refs = materialCalls.filter(call => call.action === 'task.material.reference');
    assert.equal(refs.length, 2);
    assert.notEqual(refs[1]!.input.materialId, firstMaterialId);
    assert.notEqual(refs[1]!.operationId, firstRef.operationId);

    const fix = conditionalFixture();
    const removedTargets: Array<{ taskId: string; materialId: string; version: number }> = [];
    let listCalls = 0;
    const mockMaterials = {
      list: async () => {
        listCalls++;
        return removedTargets.length
          ? []
          : [{ id: 'm1', version: 1, title: 'wrong.pdf', kind: '文件' as const, url: '', author: 'alice', at: 'now' }];
      },
      save: async () => {},
      remove: async (taskId: string, materialId: string, version = 1) => {
        removedTargets.push({ taskId, materialId, version });
      },
    } as unknown as InstanceType<typeof ExperienceMaterials>;

    const liveCtrl = new LiveExperienceController(input, async command => {
      if (command.action === 'task.relation.list') return { relations: [], hasMore: false };
      return fix.call(command);
    }, mockMaterials);
    await liveCtrl.select('t', 'n');
    const listsBefore = listCalls;
    const count = await liveCtrl.removeMaterial('t', [
      { materialId: 'm1', version: 1 },
      { materialId: 'm1', version: 1 },
      { materialId: 'm2', version: 2 },
    ]);
    assert.equal(count, 2);
    assert.deepEqual(removedTargets, [
      { taskId: 't', materialId: 'm1', version: 1 },
      { taskId: 't', materialId: 'm2', version: 2 },
    ]);
    assert.equal(listCalls, listsBefore + 1, 'refreshes once after batch removal');
    assert.equal(liveCtrl.getSnapshot().tasks[0]?.materials.length, 0);

    const publicCtrl = new LiveExperienceController({ ...input, access: 'public' }, fix.call, mockMaterials);
    await assert.rejects(publicCtrl.removeMaterial('t', [{ materialId: 'm1', version: 1 }]), /材料写入不可用/);
  } finally {
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: originalSessionStorage });
  }
});

caseTest('attachments section allows removing unlinked task-level files and links via Popconfirm while protecting node-linked and unauthorized materials', {
  category: 'unit',
  reason: 'Mounts the real ProjectExperience UI in Chromium to verify that unlinked task-level files and URLs show a Popconfirm-guarded remove button for authorized actors, remove cleanly via task.material.remove, and hide removal for node-linked or unauthorized materials.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'material-remove-ui-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    const f = fixture();
    f.view.subject = 'bob';
    f.view.task.title = '任务级材料移除回归';
    f.view.task.ownerId = 'alice';
    const memberInput: ProjectExperienceInput = {
      ...input,
      actor: { id: 'bob', name: 'Bob' },
      access: 'member',
      members: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    };
    const { createHash } = await import('node:crypto');
    const markdown = Buffer.from('# 交付物预览');
    const sha256 = createHash('sha256').update(markdown).digest('hex');
    const materialsState: Array<Record<string, unknown>> = [
      { materialId: 'm-bob-file', version: 1, name: 'bob-mistake.pdf', kind: 'file', state: 'published', createdBy: 'bob', createdAt: '2026-12-02T00:00:00Z', file: { contentType: 'application/pdf', sizeBytes: 2048, sha256: 'a'.repeat(64) } },
      { materialId: 'm-bob-url', version: 1, name: '误贴参考链接', kind: 'url', state: 'published', createdBy: 'bob', createdAt: '2026-12-02T00:01:00Z', url: 'https://docs.example.internal/mistake' },
      { materialId: 'm-alice-file', version: 1, name: 'alice-doc.pdf', kind: 'file', state: 'published', createdBy: 'alice', createdAt: '2026-12-02T00:02:00Z', file: { contentType: 'application/pdf', sizeBytes: 1024, sha256: 'b'.repeat(64) } },
      { materialId: 'm-linked-file', version: 1, name: 'node-deliverable.md', kind: 'file', state: 'published', createdBy: 'bob', createdAt: '2026-12-02T00:03:00Z', file: { contentType: 'text/markdown', sizeBytes: markdown.length, sha256 } },
    ];
    const linksState = [
      { linkId: 'link-1', materialId: 'm-linked-file', version: 1, nodeId: f.view.nodes[0].nodeId, roundId: f.view.nodes[0].round.roundId, current: true, createdBy: 'bob', createdAt: '2026-12-02T00:03:00Z' },
    ];
    const removedCalls: Array<Record<string, unknown>> = [];

    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          import {createFilePreview} from './framework/client/ui/src/file-preview/service.tsx';
          const identity={contractVersion:1,subject:'bob',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(memberInput)},requestIdentity:identity};
          const context={state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}};
          mountProjectExperience(document.getElementById('app'), {...context,filePreview:createFilePreview(context)});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43267/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (route.request().url().endsWith('/team-collaboration-server/content')) {
        assert.deepEqual(command.reference, {kind:'task-material',scope:{projectId:memberInput.project.id,taskId:f.view.task.taskId},materialId:'m-linked-file',version:1});
        await route.fulfill({ body: markdown, headers: { 'content-type':'text/markdown', 'content-length': String(markdown.length), 'x-icode-content-sha256':sha256 } });
        return;
      }
      const action = String(command.action);
      const body = (command.input ?? {}) as Record<string, unknown>;
      if (action === 'task.list') { await route.fulfill({ json: { result: { contractVersion: 1, tasks: [listedTask(f.view as unknown as TaskView, 0)], hasMore: false, nextCursor: null } } }); return; }
      if (action === 'task.view.get') { await route.fulfill({ json: { result: { ...structuredClone(f.view), summary: listedTask(f.view as unknown as TaskView, 0).summary } } }); return; }
      if (action === 'content.list') { await route.fulfill({ json: { result: { content: [], hasMore: false } } }); return; }
      if (action === 'task.requests.list') { await route.fulfill({ json: { result: { items: [], hasMore: false } } }); return; }
      if (action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      if (action === 'task.session.list') { await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } }); return; }
      if (action === 'project-session.list') { await route.fulfill({ json: { result: { sessions: [] } } }); return; }
      if (action === 'task.material.list') { await route.fulfill({ json: { result: { contractVersion: 1, materials: materialsState, links: linksState, hasMore: false, nextCursor: null } } }); return; }
      if (action === 'task.material.remove') {
        removedCalls.push(body);
        const idx = materialsState.findIndex(item => item.materialId === body.materialId && item.version === body.version);
        const [removed] = idx >= 0 ? materialsState.splice(idx, 1) : [];
        f.view.readSequence++;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, material: { ...removed, removedBy: 'bob', removedAt: '2026-12-02T01:00:00Z' }, changeSequence: f.view.readSequence } } });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43267/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    const materialsRegion = page.getByRole('region', { name: '最新材料与关联' });
    await materialsRegion.getByText('bob-mistake.pdf').waitFor();
    await materialsRegion.getByText('误贴参考链接').waitFor();
    await materialsRegion.getByText('alice-doc.pdf').waitFor();
    await materialsRegion.getByText('node-deliverable.md').waitFor();

    await materialsRegion.getByRole('button', { name: 'node-deliverable.md', exact: true }).click();
    await page.getByRole('dialog', { name: '文件预览' }).getByRole('article').getByText('交付物预览').waitFor();
    await page.getByRole('button', { name: '关闭预览' }).click();
    assert.deepEqual(removedCalls, []);

    assert.equal(await materialsRegion.getByRole('button', { name: '移除材料 bob-mistake.pdf' }).count(), 1);
    assert.equal(await materialsRegion.getByRole('button', { name: '移除材料 误贴参考链接' }).count(), 1);
    assert.equal(await materialsRegion.getByRole('button', { name: '移除材料 alice-doc.pdf' }).count(), 0);
    assert.equal(await materialsRegion.getByRole('button', { name: '移除材料 node-deliverable.md' }).count(), 0);

    await materialsRegion.getByRole('button', { name: '移除材料 bob-mistake.pdf' }).click();
    await page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click();
    await materialsRegion.getByText('bob-mistake.pdf', { exact: true }).waitFor({ state: 'detached' });
    await waitForAntdOverlayHidden(page);

    await materialsRegion.getByRole('button', { name: '移除材料 误贴参考链接' }).click();
    await page.getByRole('tooltip').getByRole('button', { name: /移\s*除/ }).click();
    await materialsRegion.getByText('误贴参考链接', { exact: true }).waitFor({ state: 'detached' });
    await waitForAntdOverlayHidden(page);

    assert.deepEqual(removedCalls, [
      { materialId: 'm-bob-file', version: 1 },
      { materialId: 'm-bob-url', version: 1 },
    ]);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task.external-records region receives aligned removable flags and only unlinks removable links via task.materials.unlink', {
  category: 'unit',
  reason: 'Mounts the real ProjectExperience UI in Chromium with a task.external-records region harness to verify links[].removable matches the attachments removal rules (author, node-linked) and task.materials.unlink only invokes task.material.remove for removable URL materials.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'external-records-unlink-ui-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    const f = fixture();
    f.view.subject = 'bob';
    f.view.task.title = '外部记录取消关联权限对齐';
    f.view.task.ownerId = 'alice';
    const memberInput: ProjectExperienceInput = {
      ...input,
      actor: { id: 'bob', name: 'Bob' },
      access: 'member',
      members: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    };
    const materialsState: Array<Record<string, unknown>> = [
      { materialId: 'm-bob-dts', version: 1, name: 'DTS001 · 本人关联', kind: 'url', state: 'published', createdBy: 'bob', createdAt: '2026-12-02T00:00:00Z', url: 'https://tracker.example.internal/item/DTS001' },
      { materialId: 'm-alice-dts', version: 1, name: 'DTS002 · 他人关联', kind: 'url', state: 'published', createdBy: 'alice', createdAt: '2026-12-02T00:01:00Z', url: 'https://tracker.example.internal/item/DTS002' },
      { materialId: 'm-linked-dts', version: 1, name: 'DTS003 · 节点关联', kind: 'url', state: 'published', createdBy: 'bob', createdAt: '2026-12-02T00:02:00Z', url: 'https://tracker.example.internal/item/DTS003' },
    ];
    const linksState = [
      { linkId: 'link-dts-node', materialId: 'm-linked-dts', version: 1, nodeId: f.view.nodes[0].nodeId, roundId: f.view.nodes[0].round.roundId, current: true, createdBy: 'bob', createdAt: '2026-12-02T00:02:00Z' },
    ];
    const removedCalls: Array<Record<string, unknown>> = [];

    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'bob',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const regionInput={...${JSON.stringify(memberInput)},requestIdentity:identity};
          const regions={mount(_el,req){
            if(req.target==='task.external-records'){
              window.__externalInput=req.input;
              window.__externalIntent=req.onIntent;
            }
            return ()=>{};
          }};
          mountProjectExperience(document.getElementById('app'),{state:projectStateFixture(identity,'team','p'),signal:new AbortController().signal,regionInput,regions,appearance:{mode:()=>'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},emitIntent:()=>{}});`,
        resolveDir: process.cwd(), loader: 'tsx',
      },
      bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent',
    });

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43268/**', async route => {
      if (route.request().method() !== 'POST') { await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' }); return; }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      const action = String(command.action);
      const body = (command.input ?? {}) as Record<string, unknown>;
      if (action === 'task.list') { await route.fulfill({ json: { result: { contractVersion: 1, tasks: [listedTask(f.view as unknown as TaskView, 0)], hasMore: false, nextCursor: null } } }); return; }
      if (action === 'task.view.get') { await route.fulfill({ json: { result: { ...structuredClone(f.view), summary: listedTask(f.view as unknown as TaskView, 0).summary } } }); return; }
      if (action === 'content.list') { await route.fulfill({ json: { result: { content: [], hasMore: false } } }); return; }
      if (action === 'task.requests.list') { await route.fulfill({ json: { result: { items: [], hasMore: false } } }); return; }
      if (action === 'task.relation.list') { await route.fulfill({ json: { result: { relations: [], hasMore: false } } }); return; }
      if (action === 'task.session.list') { await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } }); return; }
      if (action === 'project-session.list') { await route.fulfill({ json: { result: { sessions: [] } } }); return; }
      if (action === 'task.material.list') { await route.fulfill({ json: { result: { contractVersion: 1, materials: materialsState, links: linksState, hasMore: false, nextCursor: null } } }); return; }
      if (action === 'task.material.remove') {
        removedCalls.push(body);
        const idx = materialsState.findIndex(item => item.materialId === body.materialId && item.version === body.version);
        const [removed] = idx >= 0 ? materialsState.splice(idx, 1) : [];
        f.view.readSequence++;
        await route.fulfill({ json: { result: { contractVersion: 1, operationId: command.operationId, material: { ...removed, removedBy: 'bob', removedAt: '2026-12-02T01:00:00Z' }, changeSequence: f.view.readSequence } } });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    await page.goto('http://127.0.0.1:43268/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('tab', { name: '详情', exact: true }).click();
    await page.waitForFunction(() => Boolean((window as unknown as { __externalInput?: { links?: unknown[] } }).__externalInput?.links?.length === 3));

    const initialLinks = await page.evaluate(() =>
      ((window as unknown as { __externalInput: { links: Array<{ materialId: string; removable?: boolean }> } }).__externalInput.links)
        .map(({ materialId, removable }) => ({ materialId, removable })),
    );
    assert.deepEqual(initialLinks, [
      { materialId: 'm-bob-dts', removable: true },
      { materialId: 'm-alice-dts', removable: false },
      { materialId: 'm-linked-dts', removable: false },
    ]);

    await page.evaluate(() => {
      const emit = (window as unknown as { __externalIntent: (intent: unknown) => void }).__externalIntent;
      emit({
        type: 'task.materials.unlink',
        materialIds: ['m-alice-dts', 'm-linked-dts'],
      });
      emit({
        type: 'task.materials.unlink',
        materialIds: ['m-bob-dts', 'm-alice-dts'],
      });
    });
    await page.waitForFunction(() => (window as unknown as { __externalInput?: { links?: unknown[] } }).__externalInput?.links?.length === 2);
    assert.deepEqual(removedCalls, [{ materialId: 'm-bob-dts', version: 1 }]);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task management phase 1 UI switches provider-native columns, edits priority inline, and dispatches server filters', { category: 'unit', reason: 'Verifies TaskManagementPanel dynamic source-native columns, inline attribute editing, and server-side query dispatch in Chromium against mocked service replies.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-mgmt-v1-browser-')), file = join(directory, 'ui.js'), f = fixture();
  const dtsSource = {
    providerId: 'dts-connector',
    providerName: 'DTS 单据',
    externalId: 'DTS202612070001',
    externalKey: 'DTS202612070001',
    identityKey: 'dts-connector:dts:DTS202612070001',
    externalState: '待回归',
    externalStateTone: 'warning' as const,
    url: 'https://dts.example.internal/DTS202612070001',
    syncedAt: '2026-12-07T08:00:00.000Z',
    facets: [
      { key: 'severity', label: '严重程度', kind: 'enum' as const, value: '致命', tone: 'danger' as const, showInList: true, filterable: true },
      { key: 'foundVersion', label: '引入版本', kind: 'text' as const, value: 'V2.3', showInList: true, filterable: true },
    ],
  };
  let dtsTask = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-dts-1',
    displayKey: 'T-101',
    title: 'DTS 崩溃回归修复',
    status: 'in-progress' as const,
    priority: 'p1' as 'p0' | 'p1' | 'p2' | 'p3' | null,
    deliveryDate: '2026-12-08',
    labels: ['release', 'dts'],
    externalSource: dtsSource,
    revision: 3,
  };
  const completedTask = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-done-1',
    displayKey: 'T-102',
    title: '已完成交付任务',
    status: 'completed' as const,
    revision: 2,
  };
  const facetsSummary = {
    contractVersion: 1,
    labels: ['release', 'dts'],
    providers: [{
      providerId: 'dts-connector',
      providerName: 'DTS 单据',
      count: 1,
      columns: [
        { key: 'severity', label: '严重程度', kind: 'enum', filterable: true, showInList: true, values: ['致命'] },
        { key: 'foundVersion', label: '引入版本', kind: 'text', filterable: true, showInList: true, values: ['V2.3'] },
      ],
    }],
  };
  const listInputs: Array<Record<string, unknown>> = [];
  const attrUpdates: Array<{ expected: unknown; input: unknown }> = [];
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'tasks' })},requestIdentity:identity};
          const listeners=new Set();
          const baseContext={
            state:projectStateFixture(identity,'team','p'),
            contributionId:'task-mgmt-v1-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          };
          let snapshot={context:baseContext,input:baseInput};
          baseContext.inputs={
            read:()=>snapshot,
            subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn);},
          };
          window.__switchPage=page=>{
            snapshot={context:baseContext,input:{...baseInput,page}};
            for(const fn of listeners)fn();
          };
          mountProjectExperience(document.getElementById('app'),baseContext);`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43248/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        const listInput = (command.input as Record<string, unknown>) ?? {};
        listInputs.push(listInput);
        const statuses = Array.isArray(listInput.statuses) ? (listInput.statuses as string[]) : undefined;
        const rows = statuses?.includes('in-progress')
          ? [dtsTask]
          : listInput.view === 'done'
            ? [completedTask]
            : listInput.view === 'active'
              ? [dtsTask]
              : [dtsTask, completedTask];
        await route.fulfill({ json: { result: { contractVersion: 1, tasks: rows, hasMore: false, nextCursor: null, facetsSummary } } });
        return;
      }
      if (command.action === 'task.attributes.update') {
        attrUpdates.push({ expected: command.expected, input: command.input });
        const patch = command.input as { priority?: 'p0' | 'p1' | 'p2' | 'p3' | null };
        if (patch.priority !== undefined) dtsTask = { ...dtsTask, priority: patch.priority, revision: dtsTask.revision + 1 };
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 2, data: { task: dtsTask } } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:43248/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /DTS 崩溃回归修复/ }).waitFor();
    await page.getByText('P1', { exact: true }).waitFor();
    await page.getByText('DTS 单据 (1)', { exact: true }).click();
    await page.getByRole('columnheader', { name: '严重程度' }).waitFor();
    await page.getByRole('columnheader', { name: '引入版本' }).waitFor();
    await page.getByText('致命', { exact: true }).waitFor();
    await page.getByText('V2.3', { exact: true }).waitFor();
    await page.getByText('待回归', { exact: true }).waitFor();
    await page.getByRole('button', { name: '设置优先级' }).first().click();
    await page.getByText('P0 紧急', { exact: true }).click();
    await page.getByText('P0', { exact: true }).waitFor();
    assert.equal(attrUpdates.length, 1);
    assert.deepEqual(attrUpdates[0], { expected: { taskRevision: 3 }, input: { priority: 'p0' } });
    const triageReq = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.triageOnly === true);
    await page.getByText('待整理', { exact: true }).click();
    await triageReq;
    assert.equal(await page.getByRole('textbox', { name: '搜索任务', exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: /筛选/ }).count(), 0);
    const searchReq = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.query === '仅在目标中命中');
    await page.getByRole('columnheader', { name: '任务' }).getByRole('button').click();
    const taskSearchInput = page.getByRole('dialog', { name: '任务筛选' }).getByRole('textbox', { name: '搜索任务', exact: true });
    await taskSearchInput.fill('仅在目标中命中');
    await searchReq;
    await taskSearchInput.press('Enter');
    await page.getByRole('button', { name: /DTS 崩溃回归修复/ }).waitFor();
    const doneReq = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.view === 'done');
    await page.getByText('已完成 / 历史', { exact: true }).click();
    await doneReq;
    await page.getByRole('button', { name: /已完成交付任务/ }).waitFor();
    await page.getByRole('columnheader', { name: '状态' }).getByRole('button').click();
    const statusPopover = page.getByRole('dialog', { name: '状态筛选' });
    await statusPopover.waitFor();
    await statusPopover.getByRole('textbox', { name: '搜索状态' }).fill('进行中');
    await Promise.all([
      page.waitForResponse(res => {
        if (res.request().method() !== 'POST') return false;
        const body = res.request().postDataJSON();
        return body?.action === 'task.list' && Array.isArray(body?.input?.statuses) && body.input.statuses.includes('in-progress') && body?.input?.includeSourceHistory === false && body?.input?.view === undefined;
      }),
      statusPopover.getByRole('button', { name: /确\s*定/ }).click(),
    ]);
    await page.getByRole('button', { name: /DTS 崩溃回归修复/ }).waitFor();
    await page.getByRole('columnheader', { name: '严重程度' }).getByRole('button').click();
    const severityPopover = page.getByRole('dialog', { name: '严重程度筛选' });
    await severityPopover.waitFor();
    await severityPopover.getByRole('button', { name: '致命', exact: true }).click();
    await Promise.all([
      page.waitForResponse(res => {
        if (res.request().method() !== 'POST') return false;
        const body = res.request().postDataJSON();
        return body?.action === 'task.list' && Array.isArray(body?.input?.sourceFacets) && body.input.sourceFacets.some((sf: { key: string; value: string }) => sf.key === 'severity' && sf.value === '致命');
      }),
      severityPopover.getByRole('button', { name: /确\s*定/ }).click(),
    ]);
    await page.getByRole('columnheader', { name: '优先级' }).getByRole('button').click();
    const priorityPopover = page.getByRole('dialog', { name: '优先级筛选' });
    await priorityPopover.waitFor();
    await Promise.all([
      page.waitForResponse(res => {
        if (res.request().method() !== 'POST') return false;
        const body = res.request().postDataJSON();
        return body?.action === 'task.list' && body?.input?.sortBy === 'priority' && body?.input?.sortDir === 'asc';
      }),
      priorityPopover.getByRole('button', { name: '优先级从低到高 (P3→P0)' }).click(),
    ]);
    await page.getByRole('button', { name: /清空筛选/ }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-column-filter-active="true"]').length === 0);
    const overviewSummaryReq = page.waitForResponse(res => {
      if (res.request().method() !== 'POST') return false;
      const body = res.request().postDataJSON();
      return body?.action === 'task.overview.summary';
    });
    await page.evaluate(() => (window as unknown as { __switchPage: (p: string) => void }).__switchPage('overview'));
    await overviewSummaryReq;
    const summaryCard = page.getByRole('region', { name: '任务分布', exact: true });
    await summaryCard.waitFor();
    await summaryCard.getByRole('button', { name: /已完成\s*1/ }).waitFor();
    assert.equal(listInputs.some(item => item.view === 'active'), true);
    assert.equal(listInputs.some(item => item.view === 'done' && item.statuses === undefined), true);
    assert.equal(listInputs.some(item => Array.isArray(item.statuses) && item.statuses.includes('in-progress') && item.includeSourceHistory === false), true);
    assert.equal(listInputs.some(item => item.sourceProviderId === 'dts-connector'), true);
    assert.equal(listInputs.some(item => item.triageOnly === true), true);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task management UI binds blueprint top-level domains, filters by domainKeys, edits task domains inline, and hides controls when no blueprint exists', {
  category: 'unit',
  reason: 'Verifies live React task list filter bar, domain badges, inline domain editor modal, create-task domain selectors, and no-blueprint hiding in Chromium.',
  timeout: 60000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-domain-ui-browser-')), file = join(directory, 'ui.js'), f = fixture();
  let taskRow = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-dom-1',
    displayKey: 'T-201',
    title: '支付结算领域任务',
    status: 'in-progress' as const,
    primaryDomain: 'billing' as string | null,
    relatedDomains: ['risk'],
    revision: 2,
  };
  let hasBlueprint = true;
  const blueprintResponse = () => ({
    contractVersion: 1,
    subject: 'alice',
    projectId: 'p',
    blueprint: hasBlueprint ? {
      contractVersion: 1,
      schemaVersion: 2,
      projectId: 'p',
      blueprintId: 'bp-1',
      sourceId: 'repo-bp',
      revision: 'rev-1',
      importedAt: '2026-12-07T00:00:00.000Z',
      importedBy: 'alice',
      layers: [{ key: 'core', title: '核心域' }],
      domains: [
        { key: 'billing', layerKey: 'core', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
        { key: 'risk', layerKey: 'core', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
        { key: 'billing-sub', layerKey: 'core', parentKey: 'billing', title: '计费子域', summary: '子域', boundaries: [], owners: [], modules: [], docs: [] },
      ],
    } : null,
    permissions: { read: true, publish: true },
  });
  const listInputs: Array<Record<string, unknown>> = [];
  const attrUpdates: Array<{ expected: unknown; input: unknown }> = [];
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'tasks' })},requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'task-domain-ui-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43249/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'project.blueprint.get') {
        await route.fulfill({ json: { result: blueprintResponse() } });
        return;
      }
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        const listInput = (command.input as Record<string, unknown>) ?? {};
        listInputs.push(listInput);
        await route.fulfill({ json: { result: { contractVersion: 1, tasks: [taskRow], hasMore: false, nextCursor: null } } });
        return;
      }
      if (command.action === 'task.attributes.update') {
        attrUpdates.push({ expected: command.expected, input: command.input });
        const patch = command.input as { primaryDomain?: string | null; relatedDomains?: string[] };
        taskRow = {
          ...taskRow,
          primaryDomain: patch.primaryDomain !== undefined ? patch.primaryDomain : taskRow.primaryDomain,
          relatedDomains: patch.relatedDomains !== undefined ? patch.relatedDomains : taskRow.relatedDomains,
          revision: taskRow.revision + 1,
        };
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 2, data: { task: taskRow } } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:43249/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /支付结算领域任务/ }).waitFor();
    await page.getByText('计费结算', { exact: true }).waitFor();
    await page.getByText('+1', { exact: true }).waitFor();
    await page.getByRole('columnheader', { name: '领域' }).getByRole('button').click();
    const domainPopover = page.getByRole('dialog', { name: '领域筛选' });
    await domainPopover.waitFor();
    await domainPopover.getByText('风控治理', { exact: true }).waitFor();
    await domainPopover.getByText('其他', { exact: true }).waitFor();
    assert.equal(await domainPopover.getByText('计费子域', { exact: true }).count(), 0);
    await domainPopover.getByRole('textbox', { name: '搜索领域' }).fill('风控');
    await Promise.all([
      page.waitForResponse(res => {
        if (res.request().method() !== 'POST') return false;
        const body = res.request().postDataJSON();
        return body?.action === 'task.list' && Array.isArray(body?.input?.domainKeys) && body.input.domainKeys.includes('risk');
      }),
      domainPopover.getByRole('button', { name: /确\s*定/ }).click(),
    ]);
    await domainPopover.waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: '设置所属领域' }).first().click();
    const editModal = page.getByRole('dialog');
    await editModal.waitFor();
    const primaryCombo = editModal.getByRole('combobox', { name: '主归属领域' });
    await primaryCombo.waitFor({ state: 'visible' });
    const primaryDropdown = await openAntdSelectDropdown(page, primaryCombo);
    await primaryDropdown.locator('.ant-select-item-option').filter({ hasText: '风控治理' }).click();
    await editModal.getByRole('button', { name: /确\s*定|OK/ }).click();
    await page.waitForFunction(() => document.body.innerText.includes('所属领域') === false || true);
    await page.getByText('风控治理', { exact: true }).first().waitFor();
    assert.equal(attrUpdates.length, 1);
    assert.deepEqual(attrUpdates[0], { expected: { taskRevision: 2 }, input: { primaryDomain: 'risk', relatedDomains: [] } });
    await page.getByRole('button', { name: '创建任务' }).first().click();
    const createModal = page.getByRole('dialog');
    const createPrimary = createModal.getByRole('combobox', { name: '主归属领域' });
    await createPrimary.waitFor();
    const createPrimaryDropdown = await openAntdSelectDropdown(page, createPrimary);
    await createPrimaryDropdown.getByText('其他', { exact: true }).waitFor();
    await closeAntdSelectDropdown(page);
    const createRelated = createModal.getByRole('combobox', { name: '关联领域' });
    await createRelated.waitFor();
    const createRelatedDropdown = await openAntdSelectDropdown(page, createRelated);
    await createRelatedDropdown.getByText('计费结算', { exact: true }).waitFor();
    await assertLocatorCount(createRelatedDropdown.getByText('其他', { exact: true }), 0);
    await closeAntdSelectDropdown(page);
    await createModal.getByRole('button', { name: '保留草稿' }).click();
    hasBlueprint = false;
    taskRow = { ...taskRow, primaryDomain: null, relatedDomains: [] };
    await page.goto('http://127.0.0.1:43249/?no-bp=1');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /支付结算领域任务/ }).waitFor();
    assert.equal(await page.getByRole('columnheader', { name: '领域' }).count(), 0);
    assert.equal(listInputs.some(item => Array.isArray(item.domainKeys) && item.domainKeys.includes('risk')), true);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('project overview page loads blueprint domains for task creation modal and surfaces explicit retry on blueprint read failure', {
  category: 'unit',
  reason: 'Regression test ensuring page=overview loads blueprint domains for create-task validation/submission and never silently hides domain inputs when blueprint loading fails.',
  timeout: 60000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'overview-domain-create-browser-')), file = join(directory, 'ui.js'), f = fixture();
  let failBlueprint = false;
  const createdCommands: Array<Record<string, unknown>> = [];
  const blueprintResponse = {
    contractVersion: 1,
    subject: 'alice',
    projectId: 'p',
    blueprint: {
      contractVersion: 1,
      schemaVersion: 2,
      projectId: 'p',
      blueprintId: 'bp-1',
      sourceId: 'repo-bp',
      revision: 'rev-1',
      importedAt: '2026-12-07T00:00:00.000Z',
      importedBy: 'alice',
      layers: [{ key: 'core', title: '核心域' }],
      domains: [
        { key: 'billing', layerKey: 'core', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
        { key: 'risk', layerKey: 'core', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
        { key: 'billing-sub', layerKey: 'core', parentKey: 'billing', title: '计费子域', summary: '子域', boundaries: [], owners: [], modules: [], docs: [] },
      ],
    },
    permissions: { read: true, publish: true },
  };
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'overview' })},requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'overview-domain-create-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43249/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'project.blueprint.get') {
        if (failBlueprint) {
          await route.fulfill({ status: 503, json: { error: 'blueprint unavailable' } });
          return;
        }
        await route.fulfill({ json: { result: blueprintResponse } });
        return;
      }
      if (command.action === 'task.create') {
        createdCommands.push(command);
        f.view.task.taskId = String((command.scope as Record<string, unknown>).taskId);
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 2, data: { task: f.view.task } } } });
        return;
      }
      if (command.action === 'task.relation.list') {
        await route.fulfill({ json: { result: { relations: [], hasMore: false } } });
        return;
      }
      if (command.action === 'task.material.list') {
        await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });

    await page.goto('http://127.0.0.1:43249/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor();
    await page.getByRole('button', { name: '创建任务' }).first().click();
    const createModal = page.getByRole('dialog');
    const primaryCombo = createModal.getByRole('combobox', { name: '主归属领域' });
    await primaryCombo.waitFor({ state: 'visible' });
    await createModal.getByRole('textbox', { name: '标题' }).fill('概览页新建任务');
    await createModal.getByRole('textbox', { name: '目标' }).fill('验证概览页必填主归属领域');
    await createModal.getByRole('textbox', { name: '完成标准' }).fill('任务携带 primaryDomain 创建成功');
    await createModal.getByRole('button', { name: '创建任务' }).click();
    await createModal.getByText('请选择主归属领域（无匹配项请选择「其他」）', { exact: true }).waitFor();
    assert.equal(createdCommands.length, 0);

    const primaryDropdown = await openAntdSelectDropdown(page, primaryCombo);
    await primaryDropdown.getByText('计费结算', { exact: true }).waitFor();
    await primaryDropdown.getByText('其他', { exact: true }).waitFor();
    await assertLocatorCount(primaryDropdown.getByText('计费子域', { exact: true }), 0);
    await primaryDropdown.locator('.ant-select-item-option').filter({ hasText: '计费结算' }).click();
    await waitForAntdSelectDropdownHidden(page);

    const relatedCombo = createModal.getByRole('combobox', { name: '关联领域' });
    const relatedDropdown = await openAntdSelectDropdown(page, relatedCombo);
    await relatedDropdown.locator('.ant-select-item-option').filter({ hasText: '风控治理' }).click();
    await closeAntdSelectDropdown(page);

    await createModal.getByRole('button', { name: '创建任务' }).click();
    await createModal.waitFor({ state: 'hidden' });
    assert.equal(createdCommands.length, 1);
    assert.equal((createdCommands[0].input as Record<string, unknown>).primaryDomain, 'billing');
    assert.deepEqual((createdCommands[0].input as Record<string, unknown>).relatedDomains, ['risk']);

    failBlueprint = true;
    await page.goto('http://127.0.0.1:43249/?bp-error=1');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor();
    await page.getByRole('button', { name: '创建任务' }).first().click();
    const errorModal = page.getByRole('dialog');
    await errorModal.getByText('项目领域加载失败', { exact: true }).waitFor();
    assert.equal(await errorModal.getByRole('button', { name: '创建任务' }).isDisabled(), true);
    failBlueprint = false;
    await errorModal.getByRole('button', { name: /重\s*试/ }).click();
    await errorModal.getByRole('combobox', { name: '主归属领域' }).waitFor({ state: 'visible' });
    assert.equal(await errorModal.getByRole('button', { name: '创建任务' }).isDisabled(), false);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('TaskDomainEditorModal preserves unsaved edits across background prop array reference polls and resets on reopen', {
  category: 'unit',
  reason: 'Prevents 3-second polling fresh array references from wiping user edits while modal stays open, while resetting cleanly when closed and reopened.',
  timeout: 30000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-domain-modal-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `
          import { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { TaskDomainEditorModal } from './business/domain/team-collaboration/src/client/ui/task-domain-ui.tsx';

          const OPTIONS = [
            { key: 'billing', title: '计费结算' },
            { key: 'risk', title: '风控治理' },
            { key: 'ops', title: '运维保障' },
          ];
          window.__saved = [];
          function Harness() {
            const [open, setOpen] = useState(true);
            const [primary, setPrimary] = useState('billing');
            const [related, setRelated] = useState(['risk']);
            const [pollCount, setPollCount] = useState(0);
            window.__triggerPoll = () => {
              // Simulate structuredClone(this.state) producing a brand-new array reference
              setRelated(prev => [...prev]);
              setPollCount(c => c + 1);
            };
            window.__setModalState = (nextOpen, nextPrimary, nextRelated) => {
              setOpen(nextOpen);
              if (nextPrimary !== undefined) setPrimary(nextPrimary);
              if (nextRelated !== undefined) setRelated(nextRelated);
            };
            return (
              <div data-poll-count={pollCount}>
                <TaskDomainEditorModal
                  open={open}
                  taskTitle="测试任务"
                  initialPrimaryDomain={primary}
                  initialRelatedDomains={related}
                  domainOptions={OPTIONS}
                  onCancel={() => setOpen(false)}
                  onSave={value => window.__saved.push(value)}
                />
              </div>
            );
          }
          createRoot(document.getElementById('app')).render(<Harness />);
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      jsx: 'automatic',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(8000);
    await page.setContent('<!doctype html><html><body><div id="app"></div></body></html>');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    const modal = page.getByRole('dialog');
    await modal.waitFor();

    const dropdown = await openAntdSelectDropdown(page, modal.getByRole('combobox', { name: '主归属领域' }));
    await dropdown.locator('.ant-select-item-option').filter({ hasText: '运维保障' }).click();
    await modal.getByTitle('运维保障', { exact: true }).waitFor();

    await page.evaluate(() => {
      (window as unknown as { __triggerPoll(): void }).__triggerPoll();
      (window as unknown as { __triggerPoll(): void }).__triggerPoll();
    });
    await page.waitForFunction(() => document.querySelector('[data-poll-count="2"]') !== null);

    await modal.getByTitle('运维保障', { exact: true }).waitFor();
    await modal.getByRole('button', { name: /确\s*定|OK/ }).click();
    const saved = await page.evaluate(() => (window as unknown as { __saved: Array<{ primaryDomain: string | null; relatedDomains: string[] }> }).__saved);
    assert.deepEqual(saved, [{ primaryDomain: 'ops', relatedDomains: ['risk'] }]);

    await page.evaluate(() => {
      const w = window as unknown as { __setModalState(open: boolean, primary?: string | null, related?: string[]): void };
      w.__setModalState(false);
    });
    await modal.waitFor({ state: 'hidden' });
    await page.evaluate(() => {
      const w = window as unknown as { __setModalState(open: boolean, primary?: string | null, related?: string[]): void };
      w.__setModalState(true, 'risk', ['billing']);
    });
    await modal.waitFor();
    await modal.getByRole('button', { name: /确\s*定|OK/ }).click();
    const savedAfterReopen = await page.evaluate(() => (window as unknown as { __saved: Array<{ primaryDomain: string | null; relatedDomains: string[] }> }).__saved);
    assert.deepEqual(savedAfterReopen[1], { primaryDomain: 'risk', relatedDomains: ['billing'] });
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('TaskDomainEditorModal stays open with unsaved selections when task.attributes.update fails and closes on retry success', {
  category: 'unit',
  reason: 'Verifies TaskManagementPanel awaits inlineUpdate before closing TaskDomainEditorModal so 409 conflicts or errors preserve the user selection until a retry succeeds.',
  timeout: 60000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-domain-save-retry-')), file = join(directory, 'ui.js'), f = fixture();
  let taskRow = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-dom-retry-1',
    displayKey: 'T-202',
    title: '冲突重试领域任务',
    status: 'in-progress' as const,
    primaryDomain: 'billing' as string | null,
    relatedDomains: ['risk'],
    revision: 3,
  };
  let failNextUpdate = true;
  const attrUpdates: Array<{ expected: unknown; input: unknown }> = [];
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'tasks' })},requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'task-domain-save-retry-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43250/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'project.blueprint.get') {
        await route.fulfill({
          json: {
            result: {
              contractVersion: 1,
              subject: 'alice',
              projectId: 'p',
              blueprint: {
                contractVersion: 1,
                schemaVersion: 2,
                projectId: 'p',
                blueprintId: 'bp-retry',
                sourceId: 'repo-bp',
                revision: 'rev-1',
                importedAt: '2026-12-07T00:00:00.000Z',
                importedBy: 'alice',
                layers: [{ key: 'core', title: '核心域' }],
                domains: [
                  { key: 'billing', layerKey: 'core', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
                  { key: 'risk', layerKey: 'core', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
                  { key: 'ops', layerKey: 'core', title: '运维保障', summary: '运维', boundaries: [], owners: [], modules: [], docs: [] },
                ],
              },
              permissions: { read: true, publish: true },
            },
          },
        });
        return;
      }
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        await route.fulfill({ json: { result: { contractVersion: 1, tasks: [taskRow], hasMore: false, nextCursor: null } } });
        return;
      }
      if (command.action === 'task.attributes.update') {
        attrUpdates.push({ expected: command.expected, input: command.input });
        if (failNextUpdate) {
          failNextUpdate = false;
          await route.fulfill({ status: 409, json: { error: '任务版本冲突，请重试' } });
          return;
        }
        const patch = command.input as { primaryDomain?: string | null; relatedDomains?: string[] };
        taskRow = {
          ...taskRow,
          primaryDomain: patch.primaryDomain !== undefined ? patch.primaryDomain : taskRow.primaryDomain,
          relatedDomains: patch.relatedDomains !== undefined ? patch.relatedDomains : taskRow.relatedDomains,
          revision: taskRow.revision + 1,
        };
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 3, data: { task: taskRow } } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });

    await page.goto('http://127.0.0.1:43250/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /冲突重试领域任务/ }).waitFor();

    await page.getByRole('button', { name: '设置所属领域' }).first().click();
    const editModal = page.getByRole('dialog');
    await editModal.waitFor();
    const primaryDropdown = await openAntdSelectDropdown(page, editModal.getByRole('combobox', { name: '主归属领域' }));
    await primaryDropdown.locator('.ant-select-item-option').filter({ hasText: '运维保障' }).click();
    await editModal.getByTitle('运维保障', { exact: true }).waitFor();

    await editModal.getByRole('button', { name: /确\s*定|OK/ }).click();
    await page.getByText(/任务版本冲突，请重试/).waitFor();
    await assertLocatorVisible(editModal);
    await editModal.getByTitle('运维保障', { exact: true }).waitFor();
    assert.equal(attrUpdates.length, 1);

    await editModal.getByRole('button', { name: /确\s*定|OK/ }).click();
    await editModal.waitFor({ state: 'hidden' });
    await page.getByText('运维保障', { exact: true }).first().waitFor();
    assert.equal(attrUpdates.length, 2);
    assert.deepEqual(attrUpdates[1], { expected: { taskRevision: 3 }, input: { primaryDomain: 'ops', relatedDomains: ['risk'] } });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('configuration dialog memoizes options request to unlock new session and PhaseBadge scopes multi-node label', {
  category: 'unit',
  reason: 'Browser regression for ProjectTaskConfigurationDialog option loading stability and multi-node PhaseBadge label prefixing.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'lane-c-regression-')), file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { ProjectTaskConfigurationDialog } from './business/domain/team-collaboration/src/client/ui/assistant-configuration.tsx';
          import { PhaseBadge } from './business/domain/team-collaboration/src/client/ui/experience-workspace-phase.tsx';
          const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
          let optionCalls = 0;
          let resolveOptions;
          const optionsDeferred = new Promise(resolve => { resolveOptions = resolve; });
          window.__optionCalls = () => optionCalls;
          window.__resolveOptions = () => resolveOptions?.();
          const context = {
            device: 'desktop',
            preview: false,
            signal: new AbortController().signal,
            regionInput: { requestIdentity: identity },
            appearance: { mode: () => 'dark', subscribe: () => () => {} },
            setDirty: () => {},
            reportError: e => { window.__renderError = String(e); },
            emitIntent: () => {},
            observation: {
              tracedJson: async (_name, _url, init) => {
                const raw = JSON.parse(String(init?.body ?? '{}'));
                const body = raw.input ?? raw;
                if (body.action === 'assistant.session.options') {
                  optionCalls++;
                  await optionsDeferred;
                  return { response: { ok: true, status: 200 }, value: { result: { title: '项目任务配置', canLaunch: true, directory: '/work/repo', agent: { name: 'iCode', role: 'default', model: 'deepseek-flash' } } } };
                }
                if (body.action === 'assistant.session.list') {
                  return { response: { ok: true, status: 200 }, value: { result: { sessions: [], hasMore: false } } };
                }
                return { response: { ok: true, status: 200 }, value: { result: {} } };
              },
              tracedFetch: async () => new Response('{}', { status: 200 }),
            },
          };
          const project = { id: 'p1', teamId: 't1' };
          function Harness() {
            const [ticks, setTicks] = useState(0);
            window.__triggerParentRerender = () => setTicks(v => v + 1);
            return React.createElement('div', { 'data-ticks': ticks },
              React.createElement(PhaseBadge, { phase: '待开始', nodeTitle: '核心实现' }),
              React.createElement(ProjectTaskConfigurationDialog, { context, project, onClose: () => {} })
            );
          }
          createRoot(document.getElementById('app')).render(React.createElement(Harness));
        `,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent('<!doctype html><div id="app"></div>');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByText('核心实现 · 待开始', { exact: true }).waitFor();
    const loadingNewSessionBtn = page.getByRole('button', { name: /新建会话/ });
    await loadingNewSessionBtn.waitFor();
    await page.getByText('检测本机环境…', { exact: true }).waitFor();
    assert.equal(await loadingNewSessionBtn.isDisabled(), true, 'new session button stays disabled while options are loading');
    assert.equal(await loadingNewSessionBtn.evaluate(el => el.classList.contains('ant-btn-loading')), true, 'new session button displays loading spinner while options are loading');
    await page.evaluate(() => (window as unknown as { __resolveOptions: () => void }).__resolveOptions());
    const newSessionBtn = page.getByRole('button', { name: '新建会话', exact: true });
    await newSessionBtn.waitFor();
    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === '新建会话');
      return Boolean(btn && !(btn as HTMLButtonElement).disabled);
    });
    assert.equal(await page.getByText('检测本机环境…', { exact: true }).count(), 0);
    const callsBefore = await page.evaluate(() => (window as unknown as { __optionCalls: () => number }).__optionCalls());
    await page.evaluate(() => (window as unknown as { __triggerParentRerender: () => void }).__triggerParentRerender());
    await page.locator('[data-ticks="1"]').waitFor();
    const callsAfter = await page.evaluate(() => (window as unknown as { __optionCalls: () => number }).__optionCalls());
    assert.equal(callsBefore, 1, 'assistant.session.options should fire once on mount');
    assert.equal(callsAfter, 1, 'parent re-render must not abort and restart assistant.session.options');
    assert.equal(await newSessionBtn.isDisabled(), false, 'new session button remains enabled after parent re-render');
    assert.equal(await page.evaluate(() => (window as unknown as { __renderError?: string }).__renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task management Excel-style column headers support value multi-select, search-to-filter, only-shortcut, exact delivery date, and preserved catalogs', {
  category: 'unit',
  reason: 'Verifies Excel-style column header popovers (select-all, checkbox toggle, search+Enter, hover only-pick, delivery date exact/preset filter, option catalog preservation across filtered fetches, and clear) in Chromium.',
  timeout: 45000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'task-excel-filter-browser-')), file = join(directory, 'ui.js'), f = fixture();
  const taskA = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-excel-a',
    displayKey: 'T-301',
    title: '客户端启动优化',
    typeKey: 'feature',
    typeName: '功能开发',
    ownerId: 'alice',
    status: 'in-progress' as const,
    priority: 'p0' as const,
    deliveryDate: '2026-12-18',
    labels: ['perf', 'client'],
    revision: 1,
  };
  const taskB = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'task-excel-b',
    displayKey: 'T-302',
    title: '服务端内存泄漏修复',
    typeKey: 'bugfix',
    typeName: '问题修复',
    ownerId: 'bob',
    status: 'not-started' as const,
    priority: 'p2' as const,
    deliveryDate: '2026-12-25',
    labels: ['server'],
    revision: 1,
  };
  const allRows = [taskA, taskB];
  const facetsSummary = { contractVersion: 1, labels: ['client', 'perf', 'server'], providers: [] };
  const listInputs: Array<Record<string, unknown>> = [];
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'tasks' })},requestIdentity:identity};
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'task-excel-filter-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43251/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'task.overview.summary') {
        await route.fulfill({ json: { result: { contractVersion: 1, total: 3, byStatus: { inProgress: 1, notStarted: 1, completed: 1, cancelled: 0 }, risks: { overdue: 0, dueThisWeek: 0, unassigned: 0 } } } });
        return;
      }
      if (command.action === 'task.list') {
        const listInput = (command.input as Record<string, unknown>) ?? {};
        listInputs.push(listInput);
        let rows = [...allRows];
        if (Array.isArray(listInput.typeKeys) && listInput.typeKeys.length) {
          rows = rows.filter(r => (listInput.typeKeys as string[]).includes(r.typeKey));
        }
        if (Array.isArray(listInput.ownerIds) && listInput.ownerIds.length) {
          rows = rows.filter(r => (listInput.ownerIds as string[]).includes(r.ownerId ?? 'unassigned'));
        }
        if (typeof listInput.deliveryDateFrom === 'string' && typeof listInput.deliveryDateTo === 'string') {
          rows = rows.filter(r => r.deliveryDate === listInput.deliveryDateFrom);
        }
        await route.fulfill({ json: { result: { contractVersion: 1, tasks: rows, hasMore: false, nextCursor: null, facetsSummary } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });
    await page.goto('http://127.0.0.1:43251/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /客户端启动优化/ }).waitFor();
    await page.getByRole('button', { name: /服务端内存泄漏修复/ }).waitFor();

    await page.getByRole('columnheader', { name: '类型' }).getByRole('button').click();
    const typePopover = page.getByRole('dialog', { name: '类型筛选' });
    await typePopover.waitFor();
    await typePopover.getByText('功能开发', { exact: true }).hover();
    await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && JSON.stringify(res.request().postDataJSON()?.input?.typeKeys) === JSON.stringify(['feature'])),
      typePopover.getByRole('button', { name: '仅选功能开发', exact: true }).click(),
    ]);
    await page.getByRole('button', { name: /服务端内存泄漏修复/ }).waitFor({ state: 'detached' });
    assert.equal(await page.locator('thead [data-column-filter="类型"]').getAttribute('data-column-filter-active'), 'true');

    await page.getByRole('columnheader', { name: '类型' }).getByRole('button').click();
    const reopenedType = page.getByRole('dialog', { name: '类型筛选' });
    await reopenedType.getByText('问题修复', { exact: true }).waitFor();
    await reopenedType.getByRole('checkbox', { name: '全选', exact: true }).click();
    await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.typeKeys === undefined),
      reopenedType.getByRole('button', { name: /确\s*定/ }).click(),
    ]);
    await page.getByRole('button', { name: /服务端内存泄漏修复/ }).waitFor();
    assert.equal(await page.locator('thead [data-column-filter="类型"]').getAttribute('data-column-filter-active'), 'false');

    await page.getByRole('columnheader', { name: '负责人' }).getByRole('button').click();
    const ownerPopover = page.getByRole('dialog', { name: '负责人筛选' });
    await ownerPopover.waitFor();
    const ownerSearch = ownerPopover.getByRole('textbox', { name: '搜索负责人' });
    await ownerSearch.fill('Bob');
    await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && JSON.stringify(res.request().postDataJSON()?.input?.ownerIds) === JSON.stringify(['bob'])),
      ownerSearch.press('Enter'),
    ]);
    await page.getByRole('button', { name: /客户端启动优化/ }).waitFor({ state: 'detached' });
    await page.getByRole('button', { name: /服务端内存泄漏修复/ }).waitFor();

    await page.getByRole('columnheader', { name: '交付日期' }).getByRole('button').click();
    const datePopover = page.getByRole('dialog', { name: '交付日期筛选' });
    await datePopover.waitFor();
    await datePopover.getByRole('button', { name: '2026-12-25', exact: true }).click();
    await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.deliveryDateFrom === '2026-12-25' && res.request().postDataJSON()?.input?.deliveryDateTo === '2026-12-25'),
      datePopover.getByRole('button', { name: /确\s*定/ }).click(),
    ]);

    await page.getByRole('columnheader', { name: '负责人' }).getByRole('button').click();
    const ownerClearPopover = page.getByRole('dialog', { name: '负责人筛选' });
    await Promise.all([
      page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON()?.action === 'task.list' && res.request().postDataJSON()?.input?.ownerIds === undefined && res.request().postDataJSON()?.input?.deliveryDateFrom === '2026-12-25'),
      ownerClearPopover.getByRole('button', { name: '清除筛选', exact: true }).click(),
    ]);
    await assertLocatorAttribute(page.locator('thead [data-column-filter="负责人"]'), 'data-column-filter-active', 'false');
    await assertLocatorAttribute(page.locator('thead [data-column-filter="交付日期"]'), 'data-column-filter-active', 'true');
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError ?? ''), '');
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('source-sync task without adopted requirement text opens in LiveExperienceController and hydrates synchronized source', {
  category: 'unit',
  reason: 'Reproduces the UI task-open failure where source-sync tasks omit requirement.scope/goal/completionCriteria per TaskRequirementSnapshot contract; verifies LiveExperienceController + TaskReplica accept and project it cleanly.',
}, async () => {
  const f = fixture();
  (f.view.task as Record<string, unknown>).ownerId = null;
  (f.view.task as Record<string, unknown>).started = false;
  (f.view.task as Record<string, unknown>).status = 'not-started';
  (f.view.task as Record<string, unknown>).hasSynchronizedSource = true;
  (f.view as unknown as { requirement: unknown }).requirement = { revision: 1, origin: 'source-sync', reason: 'source-sync' };
  const controller = new LiveExperienceController(input, f.call);
  await controller.select('t', 'n');
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.taskReads?.t, 'ready');
  assert.equal(snapshot.error, undefined);
  const loaded = snapshot.tasks.find(task => task.id === 't');
  assert.ok(loaded);
  assert.equal(loaded!.requirements[0]?.goal, '');
  assert.equal(loaded!.requirements[0]?.scope, '');
  assert.equal(loaded!.requirements[0]?.criteria, '');
  assert.equal(loaded!.sources[0]?.synchronized?.digest, 'a'.repeat(64));
});

caseTest('LiveExperienceController suspends 3s and 30s intervals while hidden and resumes when visible', {
  category: 'unit',
  reason: 'Verifies ExperienceLiveController clears both 3s and 30s intervals immediately when transitioning to hidden and resumes polling when returning to visible.',
}, async () => {
  const f = fixture();
  const controller = new LiveExperienceController(input, f.call);
  await controller.list();
  await controller.select('t', 'n');
  let hidden = false;
  let wake: (() => void) | undefined;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = origSetTimeout(callback, delay, ...args);
    if (delay === 3000 || delay === 30000) activeTimers.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    activeTimers.delete(handle);
    return origClearTimeout(handle);
  }) as typeof clearTimeout;
  let stop: (() => void) | undefined;
  try {
    stop = controller.start({
      hidden: () => hidden,
      listen: listener => { wake = listener; return () => { wake = undefined; }; },
    });
    assert.equal(activeTimers.size, 2, 'visible start arms both 3s and 30s poll timers');

    const callsBeforeHide = f.calls.length;
    hidden = true;
    await wake?.();
    assert.equal(activeTimers.size, 0, 'transition to hidden must clear both 3s and 30s poll timers');
    assert.equal(f.calls.length, callsBeforeHide, 'transition to hidden must not send requests');

    hidden = false;
    await wake?.();
    assert.equal(activeTimers.size, 2, 'returning to visible re-arms both 3s and 30s poll timers');
    assert.ok(f.calls.length > callsBeforeHide, 'returning to visible refreshes task state');
  } finally {
    stop?.();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
  assert.equal(activeTimers.size, 0, 'stop cleans up all poll timers');
});

caseTest('iCode launch dialog switches back to existing session from dropdown re-selection and when another available session exists', {
  category: 'unit',
  reason: 'Regression for switching from 新建会话 back to 返回原会话: re-selecting the already-selected session in the AntD Select dropdown must restore default mode, and an unavailable current selection must not disable the 返回原会话 card when another available session exists.',
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'icode-switch-back-'));
  const file = join(directory, 'bundle.js');
  const browser = await launchTestBrowser();
  let modeFixture: 'single-available' | 'mixed-availability' | 'all-unavailable' = 'single-available';
  try {
    await build({
      stdin: {
        contents: `import {startAssistantFixture} from './business/tests/integration/teams-assistant/assistant-ui.fixture.tsx';startAssistantFixture({projectId:'p'}).catch(error=>{document.body.textContent=error.stack;throw error});`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      outfile: file,
      logLevel: 'silent',
      define: { BUNDLE_VERSION: '"1.0.0-test"', 'process.env.NODE_ENV': '"production"' },
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43213/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="root"></div>' });
        return;
      }
      if (route.request().url().includes('/api/otlp/')) {
        await route.fulfill({ json: {} });
        return;
      }
      const command = route.request().postDataJSON();
      if (command.action === 'project.access.resolve') {
        await route.fulfill({ json: { result: { subject: 'alice', access: 'member', projectId: 'p' } } });
        return;
      }
      if (command.action === 'task.session.list') {
        await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } });
        return;
      }
      if (command.action === 'icode.entry.sessions') {
        const list =
          modeFixture === 'single-available'
            ? [{ requestId: 'req-s1', title: '已有会话一', successfulAt: '2026-12-15T01:00:00Z', available: true }]
            : modeFixture === 'mixed-availability'
              ? [
                  { requestId: 'req-s1', title: '占用中的会话一', successfulAt: '2026-12-15T02:00:00Z', available: false },
                  { requestId: 'req-s2', title: '可恢复的会话二', successfulAt: '2026-12-15T01:00:00Z', available: true },
                ]
              : [{ requestId: 'req-s1', title: '占用中的会话一', successfulAt: '2026-12-15T02:00:00Z', available: false }];
        await route.fulfill({ json: { result: { sessions: list, hasMore: false } } });
        return;
      }
      if (command.action === 'icode.entry.preview') {
        const sourceId = command.sourceRequestId ?? 'req-s1';
        const isS2 = sourceId === 'req-s2';
        const recentAvailable = modeFixture === 'single-available' || (modeFixture === 'mixed-availability' && isS2);
        const value: Record<string, unknown> = {
          projectName: '演示项目',
          newSession: {
            available: true,
            cwd: '/new-root',
            instanceName: 'iCode · 0.39.0',
            roleName: 'Code Agent',
            modelName: 'qwen4-max',
            proof: 'b'.repeat(64),
          },
          recent: {
            exists: true,
            available: recentAvailable,
            sourceRequestId: sourceId,
            cwd: isS2 ? '/repo-s2' : '/repo-s1',
            instanceName: 'iCode · 0.39.0',
            roleName: 'Code Agent',
            modelName: 'qwen4-max',
            reason: recentAvailable ? undefined : '原会话已在其他进程打开',
            session: {
              title: isS2 ? '可恢复的会话二' : modeFixture === 'single-available' ? '已有会话一' : '占用中的会话一',
              state: recentAvailable ? 'restorable' : 'open',
              successfulAt: isS2 ? '2026-12-15T01:00:00Z' : '2026-12-15T02:00:00Z',
            },
            proof: (isS2 ? 'c' : 'a').repeat(64),
          },
        };
        if (command.part === 'new') delete value.recent;
        else if (command.part === 'recent') delete value.newSession;
        await route.fulfill({ json: { result: value } });
        return;
      }
      await route.fulfill({ json: { result: { status: 'opened', message: '已打开' } } });
    });

    await page.goto('http://127.0.0.1:43213/#projects');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    const openDialog = () => page.getByRole('button', { name: '用 Agent 处理', exact: true }).click();
    const dialog = () => page.getByRole('dialog');

    await openDialog();
    await dialog().getByRole('radio', { name: '返回原会话', exact: true }).waitFor();
    await dialog().getByRole('button', { name: '打开原会话', exact: true }).waitFor();
    await dialog().getByRole('radio', { name: '新建会话', exact: true }).check();
    await dialog().getByRole('button', { name: '新建会话', exact: true }).waitFor();
    const sessionDropdown1 = await openAntdSelectDropdown(page, dialog().getByRole('combobox', { name: '选择关联会话', exact: true }));
    await sessionDropdown1.getByText(/已有会话一/).click();
    await dialog().getByRole('button', { name: '打开原会话', exact: true }).waitFor();
    await assertLocatorChecked(dialog().getByRole('radio', { name: '返回原会话', exact: true }), true);
    await dialog().getByRole('button', { name: '取消', exact: true }).click();

    modeFixture = 'mixed-availability';
    await page.evaluate(() => localStorage.clear());
    await openDialog();
    const sessionDropdown2 = await openAntdSelectDropdown(page, dialog().getByRole('combobox', { name: '选择关联会话', exact: true }));
    await sessionDropdown2.getByText(/占用中的会话一/).click();
    await dialog().getByText('原会话已在其他进程打开', { exact: true }).waitFor();
    await dialog().getByRole('radio', { name: '新建会话', exact: true }).check();
    await dialog().getByRole('button', { name: '新建会话', exact: true }).waitFor();
    await assertLocatorDisabled(dialog().getByRole('radio', { name: '返回原会话', exact: true }), false);
    await dialog().getByRole('radio', { name: '返回原会话', exact: true }).check();
    await dialog().getByText('/repo-s2', { exact: true }).waitFor();
    await dialog().getByRole('button', { name: '打开原会话', exact: true }).waitFor();
    await assertLocatorEnabled(dialog().getByRole('button', { name: '打开原会话', exact: true }));
    await dialog().getByRole('button', { name: '取消', exact: true }).click();

    modeFixture = 'all-unavailable';
    await page.evaluate(() => localStorage.clear());
    await openDialog();
    await dialog().getByText('原会话已在其他进程打开', { exact: true }).waitFor();
    await assertLocatorDisabled(dialog().getByRole('radio', { name: '返回原会话', exact: true }), true);
    await dialog().getByRole('button', { name: '取消', exact: true }).click();
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task list propagates activeNodeOwnerIds and incremental poll detects task status changes', {
  category: 'unit',
  reason: 'Verifies uc-tc-08 active node assignee projection in task.list and uc-02 task status synchronization during incremental polling.',
}, async () => {
  const f = fixture();
  let listedActiveOwners: string[] | undefined = ['member-dev'];
  let pollChanges: Array<Record<string, unknown>> = [];
  const controller = new LiveExperienceController(input, async command => {
    if (command.action === 'task.list') {
      const reply = await f.call(command) as { tasks: Array<Record<string, unknown>> };
      if (listedActiveOwners) reply.tasks = reply.tasks.map(t => ({ ...t, activeNodeOwnerIds: listedActiveOwners }));
      return reply;
    }
    if (command.action === 'task.changes.list') {
      const currentChanges = pollChanges;
      pollChanges = [];
      return { contractVersion: 1, subject: 'alice', access: 'member', changes: currentChanges, nextCursor: 'c2', hasMore: false, readSequence: 10 };
    }
    return f.call(command);
  });
  await controller.list();
  assert.deepEqual(controller.getSnapshot().tasks[0].activeNodeOwnerIds, ['member-dev'], 'task.list must carry activeNodeOwnerIds onto PreviewTask');

  await controller.select('t', 'n');
  assert.equal(controller.getSnapshot().tasks[0].serverStatus, '进行中');

  f.view.task.status = 'completed';
  f.view.readSequence = 10;
  pollChanges = [{ sequence: 2, kind: 'progress.append', reference: { contentId: 'p1', nodeId: 'n' } }];
  await controller.poll('t');
  assert.equal(controller.getSnapshot().tasks[0].serverStatus, '已完成', 'poll must trigger full refresh when task.status changes');
});

caseTest('project experience deduplicates identical list and detail errors and explains disabled approval button via tooltip', {
  category: 'unit',
  reason: 'Real Chromium verifies that concurrent task.list and task.view.get failures with the same message render a single error alert whose retry recovers both, and that ReviewDrawer explains why 验收通过 is disabled via Tooltip without permanent helper copy.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'task-experience-ux-'));
  const file = join(directory, 'ui.js');
  const f = fixture();
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
import {uiCss} from './framework/client/ui/src/styles.js';
const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
mountProjectExperience(document.getElementById('app'),{
  state:projectStateFixture({contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)},'team','p'),
  contributionId:'experience-ux-test',
  signal:new AbortController().signal,
  regionInput:${JSON.stringify({ ...input, nodeId: 'n', requestIdentity: { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) } })},
  appearance:{mode:()=>'light',subscribe:()=>()=>{}},
  setDirty:()=>{},
  reportError:error=>{window.renderError=String(error)},
  observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
  emitIntent:()=>{},
});`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      define: { 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
    });

    let failBoth = true;
    const failedActions = new Set<string>();
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(10_000);
    await page.route('http://127.0.0.1:43219/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (failBoth && (command.action === 'task.list' || command.action === 'task.view.get')) {
        failedActions.add(String(command.action));
        await route.fulfill({ status: 503, json: { error: '协作服务暂时不可用' } });
        return;
      }
      const result = command.action === 'task.material.list'
        ? { materials: [], links: [], hasMore: false }
        : command.action === 'task.relation.list'
          ? { relations: [], hasMore: false }
          : await f.call(command);
      await route.fulfill({ json: { result } });
    });

    await page.goto('http://127.0.0.1:43219/');
    const failuresRead = await observeBrowserReads(page, { action: 'task.list' }, { action: 'task.view.get' });
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    await page.getByText('协作服务暂时不可用', { exact: true }).waitFor();
    await waitFor(() => failedActions.has('task.list') && failedActions.has('task.view.get'), Boolean, 'both list and detail read failed');
    await failuresRead();
    await assertLocatorCount(page.getByRole('alert').filter({ hasText: '协作服务暂时不可用' }), 1);
    await assertLocatorCount(page.getByRole('button', { name: '重新读取', exact: true }), 1);

    failBoth = false;
    await page.getByRole('button', { name: '重新读取', exact: true }).click();
    const statusTrigger = page.getByRole('button', { name: '变更Node状态', exact: true }).first();
    await statusTrigger.waitFor();
    await assertLocatorCount(page.getByRole('alert').filter({ hasText: '协作服务暂时不可用' }), 0);

    await statusTrigger.click();
    await page.getByRole('menuitem', { name: '完成节点', exact: true }).click();
    const drawer = page.getByRole('dialog');
    await drawer.waitFor();
    const approveButton = drawer.getByRole('button', { name: '验收通过', exact: true });
    await approveButton.waitFor();
    await assertLocatorDisabled(approveButton, true);
    await page.waitForFunction(() => {
      const btn = [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === '验收通过');
      if (!btn) return false;
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.left >= 0 && rect.right <= window.innerWidth && rect.bottom <= window.innerHeight;
    });
    await approveButton.hover({ force: true });
    await page.getByRole('tooltip', { name: '请先提交验证成果后再验收通过' }).waitFor();
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('a stale task or oversized preparation releases the request before native start', { category: 'unit', reason: 'Only a definitive rejection before launch may release a pending task. A capacity error during load must keep the original request.' }, async () => {
  const { ProjectRequestError } = await import('@icode-teams/plugin-sdk/ui/workspace');
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const limit = new ProjectRequestError('too large', 413, true, 'capacity-exceeded');
  let oversized = true;
  const operation = new ContinuationOperation('stale-task', storage, async command => {
    if (oversized) throw limit;
    if (command.action === 'task.context.load') throw new ProjectRequestError('stale', 409, true, 'task-context-stale');
    return { preparation: 'prepared', start: 'not-started', context: 'not-loaded' };
  }, 'p');
  const command = { action: 'task.context.initial.prepare' };
  await assert.rejects(operation.prepare(command), /too large/);
  assert.equal(values.size, 0);
  oversized = false;
  await operation.prepare(command);
  const first = operation.value?.requestId;
  await assert.rejects(operation.load(), /stale/);
  assert.equal(values.size, 0);
  await operation.prepare(command);
  assert.notEqual(operation.value?.requestId, first);
  oversized = true;
  await assert.rejects(operation.load(), /too large/);
  assert.equal(operation.value?.loadAttempted, true);
  assert.equal(values.size, 1);
});

caseTest('D8 ProjectOverviewPage hides undeployed cards and cold-start checklist items without mounting absent regions', {
  category: 'unit',
  reason: 'Verifies ProjectOverviewPage probes context.regions.has to avoid mounting undeployed overview regions, hides undeployed cards from grid and customize drawer, and filters dead checklist items.',
  timeout: 120000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), 'overview-trimmed-'));
  const file = join(root, 'app.js');
  const overviewInput: ProjectExperienceInput = {
    ...input,
    taskId: undefined,
    page: 'overview',
    hasBlueprint: true,
    overviewConfig: {
      cards: [
        { id: 'my-work', enabled: true },
        { id: 'task-summary', enabled: true },
        { id: 'quality', enabled: true },
        { id: 'environments', enabled: true },
        { id: 'domains', enabled: true },
        { id: 'ai-guide', enabled: true },
      ],
    },
    aiReadiness: [
      { key: 'workflow', label: '工作流模板', status: 'pending', detail: '配置任务模板', targetPage: 'templates' },
      { key: 'blueprint', label: '业务蓝图', status: 'pending', detail: '冷启动业务蓝图', targetPage: 'blueprint' },
      { key: 'quality', label: '质量门禁', status: 'pending', detail: '配置质量门禁', targetPage: 'testing' },
      { key: 'environments', label: '项目环境', status: 'pending', detail: '配置项目环境', targetPage: 'environments' },
      { key: 'sessions', label: '会话共享', status: 'ready', detail: '已就绪', targetPage: 'sessions' },
    ],
  };
  let blueprintRequests = 0;
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify(overviewInput)},requestIdentity:identity};
          const installed = new Set(['project.overview.ai-guide']);
          const mountedTargets = [];
          window.__mountedTargets = mountedTargets;
          const regions = {
            has: target => installed.has(target),
            subscribe: () => () => {},
            mount: (container, req) => {
              mountedTargets.push(req.target);
              if (!installed.has(req.target)) throw new Error(\`Region \${req.target}: expected one provider, found 0\`);
              const el = document.createElement('section');
              el.setAttribute('aria-label', 'AI 指南');
              el.textContent = 'AI 指南已挂载';
              container.append(el);
              req.onIntent?.({ type: 'overview.card-visibility', cardId: 'ai-guide', visible: true });
              return () => el.remove();
            },
          };
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'overview-trimmed-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            regions,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43251/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'project.blueprint.get') {
        blueprintRequests++;
        await route.fulfill({ status: 404, json: { error: 'blueprint plugin absent' } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });

    await page.goto('http://127.0.0.1:43251/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('heading', { name: '待我处理', exact: true }).waitFor();
    await page.getByRole('heading', { name: '任务分布', exact: true }).waitFor();
    await page.getByText('AI 指南已挂载', { exact: true }).waitFor();

    assert.equal(blueprintRequests, 0);
    const mountedTargets = await page.evaluate(() => (window as unknown as { __mountedTargets: string[] }).__mountedTargets);
    assert.deepEqual(mountedTargets, ['project.overview.ai-guide']);
    await assertLocatorCount(page.locator('[data-readiness-key="workflow"]'), 1);
    await assertLocatorCount(page.locator('[data-readiness-key="sessions"]'), 1);
    await assertLocatorCount(page.locator('[data-readiness-key="blueprint"]'), 0);
    await assertLocatorCount(page.locator('[data-readiness-key="quality"]'), 0);
    await assertLocatorCount(page.locator('[data-readiness-key="environments"]'), 0);
    await assertLocatorCount(page.getByText('冷启动蓝图'), 0);

    await page.getByRole('button', { name: '定制概览' }).click();
    const drawer = page.getByRole('dialog');
    await drawer.waitFor();
    await assertLocatorCount(drawer.getByText('待我处理', { exact: true }), 1);
    await assertLocatorCount(drawer.getByText('任务分布', { exact: true }), 1);
    await assertLocatorCount(drawer.getByText('AI 指南', { exact: true }), 1);
    await assertLocatorCount(drawer.getByText('质量门禁', { exact: true }), 0);
    await assertLocatorCount(drawer.getByText('项目环境', { exact: true }), 0);
    await assertLocatorCount(drawer.getByText('业务域进展', { exact: true }), 0);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

caseTest('D5 task experience hides domain UI when project-blueprint is absent and renders filters and backfills unassigned historical tasks once enabled', {
  category: 'unit',
  reason: 'Verifies reactive context.regions.has(project.blueprint) probing in task list and create modal, zero blueprint requests when absent, and D5 unassigned historical task display, filtering, and manual backfill when enabled.',
  timeout: 120000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises'), { tmpdir } = await import('node:os'), { join } = await import('node:path');
  const f = fixture();
  const root = await mkdtemp(join(tmpdir(), 'd5-task-ui-'));
  const file = join(root, 'app.js');
  let historicalTask = {
    ...listedTask(f.view as unknown as TaskView),
    taskId: 'hist-1',
    displayKey: 'hist-1',
    title: '精简期历史任务',
    revision: 1,
    primaryDomain: null as string | null,
    relatedDomains: [] as string[],
  };
  const blueprintUrls: string[] = [];
  const listInputs: Array<Record<string, unknown>> = [];
  const attrUpdates: Array<{ expected: unknown; input: unknown }> = [];
  const createdInputs: Array<Record<string, unknown>> = [];
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import {projectStateFixture} from './business/tests/integration/project-management/project-state.fixture.ts';
          import {mountProjectExperience} from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
          import {uiCss} from './framework/client/ui/src/styles.ts';
          const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);
          const identity={contractVersion:1,subject:'alice',serviceBindingId:'sha256:'+'a'.repeat(64)};
          const baseInput={...${JSON.stringify({ ...input, taskId: undefined, page: 'tasks' })},requestIdentity:identity};
          const installed = new Set();
          const listeners = new Set();
          window.__enableBlueprintRegion = () => {
            installed.add('project.blueprint');
            for (const listener of listeners) listener();
          };
          const regions = {
            has: target => installed.has(target),
            subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
            mount: (_container, req) => { throw new Error(\`Region \${req.target}: expected one provider, found 0\`); },
          };
          mountProjectExperience(document.getElementById('app'),{
            state:projectStateFixture(identity,'team','p'),
            contributionId:'d5-task-ui-test',
            signal:new AbortController().signal,
            regionInput:baseInput,
            regions,
            appearance:{mode:()=>'light',subscribe:()=>()=>{}},
            setDirty:()=>{},
            reportError:e=>{window.renderError=String(e)},
            observation:{tracedJson:async(_n,u,i)=>{const response=await fetch(u,i);return {response,value:await response.json()}},tracedFetch:(_n,u,i)=>fetch(u,i)},
            emitIntent:()=>{},
          });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(6000);
    await page.route('http://127.0.0.1:43252/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="app"></div>' });
        return;
      }
      const url = route.request().url();
      const command = route.request().postDataJSON() as Record<string, unknown>;
      if (command.action === 'project.blueprint.get') {
        blueprintUrls.push(url);
        await route.fulfill({
          json: {
            result: {
              contractVersion: 1,
              subject: 'alice',
              projectId: 'p',
              blueprint: {
                contractVersion: 1,
                schemaVersion: 2,
                projectId: 'p',
                blueprintId: 'bp-d5-ui',
                sourceId: 'repo-bp',
                revision: 'd'.repeat(40),
                importedAt: '2026-12-23T00:00:00.000Z',
                importedBy: 'alice',
                layers: [{ key: 'core', title: '核心域' }],
                domains: [
                  { key: 'billing', layerKey: 'core', title: '计费结算', summary: '计费', boundaries: [], owners: [], modules: [], docs: [] },
                  { key: 'risk', layerKey: 'core', title: '风控治理', summary: '风控', boundaries: [], owners: [], modules: [], docs: [] },
                ],
              },
              permissions: { read: true, publish: true },
            },
          },
        });
        return;
      }
      if (command.action === 'task.list') {
        listInputs.push((command.input as Record<string, unknown>) ?? {});
        await route.fulfill({ json: { result: { contractVersion: 1, tasks: [historicalTask], hasMore: false, nextCursor: null } } });
        return;
      }
      if (command.action === 'task.create') {
        createdInputs.push((command.input as Record<string, unknown>) ?? {});
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 2, data: { task: historicalTask } } } });
        return;
      }
      if (command.action === 'task.attributes.update') {
        attrUpdates.push({ expected: command.expected, input: command.input });
        const patch = command.input as { primaryDomain?: string | null; relatedDomains?: string[] };
        historicalTask = {
          ...historicalTask,
          primaryDomain: patch.primaryDomain !== undefined ? patch.primaryDomain : historicalTask.primaryDomain,
          relatedDomains: patch.relatedDomains !== undefined ? patch.relatedDomains : historicalTask.relatedDomains,
          revision: historicalTask.revision + 1,
        };
        await route.fulfill({ json: { result: { contractVersion: 1, subject: 'alice', access: 'member', operationId: command.operationId, state: 'committed', changeSequence: 3, data: { task: historicalTask } } } });
        return;
      }
      const result = await f.call(command);
      await route.fulfill({ json: { result } });
    });

    await page.goto('http://127.0.0.1:43252/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('button', { name: /精简期历史任务/ }).waitFor();
    assert.equal(blueprintUrls.length, 0);
    await assertLocatorCount(page.getByRole('columnheader', { name: '领域' }), 0);

    await page.getByRole('button', { name: '创建任务' }).first().click();
    const trimmedCreateModal = page.getByRole('dialog');
    await trimmedCreateModal.waitFor();
    await assertLocatorCount(trimmedCreateModal.getByRole('combobox', { name: '主归属领域' }), 0);
    await trimmedCreateModal.getByRole('button', { name: '保留草稿' }).click();
    await trimmedCreateModal.waitFor({ state: 'hidden' });

    await page.evaluate(() => (window as unknown as { __enableBlueprintRegion: () => void }).__enableBlueprintRegion());
    await page.getByRole('columnheader', { name: '领域' }).waitFor();
    assert.ok(blueprintUrls.some(url => url.includes('/api/bundles/project-blueprint/call-bound')));
    await page.getByText('未归属领域', { exact: true }).waitFor();

    await page.getByRole('columnheader', { name: '领域' }).getByRole('button').click();
    const filterPopover = page.getByRole('dialog', { name: '领域筛选' });
    await filterPopover.waitFor();
    await filterPopover.getByText('未归属领域', { exact: true }).waitFor();
    await filterPopover.getByRole('textbox', { name: '搜索领域' }).fill('未归属');
    await Promise.all([
      page.waitForResponse(res => {
        if (res.request().method() !== 'POST') return false;
        const body = res.request().postDataJSON();
        return body?.action === 'task.list' && Array.isArray(body?.input?.domainKeys) && body.input.domainKeys.length === 1 && body.input.domainKeys[0] === 'unassigned';
      }),
      filterPopover.getByRole('button', { name: /确\s*定/ }).click(),
    ]);
    await filterPopover.waitFor({ state: 'hidden' });

    await page.getByRole('button', { name: '设置所属领域' }).first().click();
    const editModal = page.getByRole('dialog');
    await editModal.waitFor();
    const primaryCombo = editModal.getByRole('combobox', { name: '主归属领域' });
    const primaryDropdown = await openAntdSelectDropdown(page, primaryCombo);
    await primaryDropdown.locator('.ant-select-item-option').filter({ hasText: '风控治理' }).click();
    await editModal.getByRole('button', { name: /确\s*定|OK/ }).click();
    await page.getByText('风控治理', { exact: true }).first().waitFor();
    assert.deepEqual(attrUpdates, [{ expected: { taskRevision: 1 }, input: { primaryDomain: 'risk', relatedDomains: [] } }]);

    await page.getByRole('button', { name: '创建任务' }).first().click();
    const enabledCreateModal = page.getByRole('dialog');
    await enabledCreateModal.waitFor();
    await enabledCreateModal.getByRole('combobox', { name: '主归属领域' }).waitFor({ state: 'visible' });
    await enabledCreateModal.getByRole('button', { name: '保留草稿' }).click();
    await enabledCreateModal.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});

caseTest('LiveSessionPanel hides manual association controls and dead open button when project.sessions region is absent', {
  category: 'unit',
  reason: 'Verifies LiveSessionPanel replaces the unusable manual association Collapse (which previously left a permanently disabled 打开本机会话 button) with one concise Chinese hint when session-management is offline.',
  timeout: 30_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'session-panel-offline-'));
  const file = join(directory, 'ui.js');
  const browser = await launchTestBrowser();
  try {
    await build({
      stdin: {
        contents: `import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { LiveSessionPanel } from './business/domain/team-collaboration/src/client/ui/experience-sessions.tsx';
        import { uiCss } from './framework/client/ui/src/styles.ts';
        const style = document.createElement('style');
        style.textContent = uiCss;
        document.head.append(style);
        const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
        const regions = {
          has: (target) => target !== 'project.sessions',
          mount: () => { throw new Error('project.sessions must not be mounted when absent'); },
        };
        const context = {
          regions,
          signal: new AbortController().signal,
          regionInput: { requestIdentity: identity },
          observation: { tracedJson: async (_n, u, i) => { const response = await fetch(u, i); return { response, value: await response.json() }; } },
        };
        createRoot(document.getElementById('app')).render(<LiveSessionPanel context={context} input={${JSON.stringify(input)}} taskId="t" nodeId="n" nodeTitle="任务分析" />);`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      format: 'iife',
      platform: 'browser',
      outfile: file,
      logLevel: 'silent',
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    const actions: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('http://127.0.0.1:47229/**', async route => {
      if (route.request().method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' });
        return;
      }
      const req = route.request().postDataJSON();
      actions.push(String(req.action));
      if (req.action === 'task.session.list') {
        await route.fulfill({ json: { result: { sessions: [], nextCursor: null } } });
        return;
      }
      throw new Error(`Unexpected RPC when session-management is absent: ${String(req.action)}`);
    });
    await page.goto('http://127.0.0.1:47229');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByText('未启用会话管理插件，暂不支持手动关联云端或本机会话。', { exact: true }).waitFor();
    await assertLocatorCount(page.getByText('手动关联与本机会话', { exact: true }), 0);
    await assertLocatorCount(page.getByRole('button', { name: '打开本机会话', exact: true }), 0);
    await assertLocatorCount(page.getByRole('button', { name: '选择本机会话', exact: true }), 0);
    await assertLocatorCount(page.getByRole('button', { name: '关联本机会话', exact: true }), 0);
    await assertLocatorEnabled(page.getByRole('button', { name: '新建会话', exact: true }));
    assert.equal(actions.some(action => action.startsWith('project-session.')), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await rm(directory, { recursive: true, force: true });
  }
});

caseTest('task collaboration workspace shows non-hardcoded success toast, session tab count badge, and immediate refresh after launch and restore', {
  category: 'unit',
  reason: 'Verifies end-to-end UI feedback and live session count synchronization across ProjectExperience, ScopedICode, and LiveSessionPanel for non-iCode tools, generic fallback, restore flow, zero-count hiding, and public readonly isolation.',
  timeout: 45_000,
}, async () => {
  const { build } = await import('esbuild');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'task-session-feedback-ui-'));
  const file = join(root, 'ui.js');
  const browser = await launchTestBrowser();
  const f = fixture();
  const identity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) };
  let nodeLinks: Array<Record<string, unknown>> = [];
  let taskLinks: Array<Record<string, unknown>> = [];
  let nextNewInstanceName: string | undefined = 'Codex · 0.9.0';
  let associatedSessions: Array<Record<string, unknown>> = [];
  const sessionListCalls: Array<Record<string, unknown>> = [];
  let publicSessionListCalls = 0;
  let publicMode = false;
  try {
    await build({
      stdin: {
        contents: `import { projectStateFixture } from './business/tests/integration/project-management/project-state.fixture.ts';
        import { mountProjectExperience } from './business/domain/team-collaboration/src/client/ui/project-experience.tsx';
        import { uiCss } from './framework/client/ui/src/styles.ts';
        const style = document.createElement('style');
        style.textContent = uiCss;
        document.head.append(style);
        const identity = ${JSON.stringify(identity)};
        const params = new URLSearchParams(location.search);
        const access = params.get('access') === 'public' ? 'public' : 'owner';
        const regionInput = { ...${JSON.stringify({ ...input, nodeId: 'n' })}, access, requestIdentity: identity };
        mountProjectExperience(document.getElementById('app'), {
          state: projectStateFixture(identity, 'team', 'p'),
          contributionId: 'session-feedback-test',
          signal: new AbortController().signal,
          regionInput,
          regions: {
            has: target => target !== 'project.blueprint',
            mount: () => () => {},
          },
          appearance: { mode: () => 'light', subscribe: () => () => {} },
          setDirty: () => {},
          reportError: cause => { window.renderError = String(cause); },
          observation: {
            tracedJson: async (_n, url, init) => {
              const response = await fetch(url, init);
              return { response, value: await response.json() };
            },
            tracedFetch: (_n, url, init) => fetch(url, init),
          },
          emitIntent: () => {},
        });`,
        resolveDir: process.cwd(),
        loader: 'tsx',
      },
      bundle: true,
      platform: 'browser',
      format: 'iife',
      outfile: file,
      logLevel: 'silent',
    });

    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    page.setDefaultTimeout(8000);
    await page.route('http://127.0.0.1:43288/**', async route => {
      const req = route.request();
      if (req.method() !== 'POST') {
        await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div>' });
        return;
      }
      const command = req.postDataJSON();
      if (command.action === 'task.material.list') {
        await route.fulfill({ json: { result: { materials: [], links: [], hasMore: false } } });
        return;
      }
      if (command.action === 'task.relation.list') {
        await route.fulfill({ json: { result: { relations: [], hasMore: false } } });
        return;
      }
      if (command.action === 'ui.submit') {
        await route.fulfill({ json: { result: { state: 'accepted', id: 'ui-op-1' } } });
        return;
      }
      if (command.action === 'ui.result') {
        await route.fulfill({ json: { result: { state: 'completed', result: { sessions: [], next: null } } } });
        return;
      }
      if (command.action === 'task.session.list') {
        sessionListCalls.push(command);
        if (publicMode) publicSessionListCalls++;
        const scopedNodeId = (command.scope as { nodeId?: string } | undefined)?.nodeId;
        await route.fulfill({
          json: {
            result: {
              sessions: scopedNodeId ? nodeLinks : taskLinks,
              hasMore: false,
              nextCursor: null,
            },
          },
        });
        return;
      }
      if (command.action === 'icode.entry.sessions') {
        await route.fulfill({ json: { result: { sessions: associatedSessions, hasMore: false } } });
        return;
      }
      if (command.action === 'icode.entry.preview') {
        if (command.part === 'new') {
          await route.fulfill({
            json: {
              result: {
                projectName: 'Project',
                taskTitle: 'Real task',
                nodeTitle: 'Node',
                newSession: {
                  available: true,
                  proof: 'a'.repeat(64),
                  cwd: '/project',
                  ...(nextNewInstanceName ? { instanceName: nextNewInstanceName } : {}),
                  roleName: 'Code Agent',
                  modelName: 'Model-1',
                },
              },
            },
          });
          return;
        }
        const selected = associatedSessions.find(item => item.requestId === command.sourceRequestId);
        await route.fulfill({
          json: {
            result: {
              projectName: 'Project',
              taskTitle: 'Real task',
              nodeTitle: 'Node',
              recent: selected
                ? {
                    exists: true,
                    available: true,
                    proof: 'b'.repeat(64),
                    sourceRequestId: selected.requestId,
                    cwd: '/project',
                    instanceName: 'Codex · 0.9.0',
                    session: { title: String(selected.title), state: 'restorable', successfulAt: '2026-12-28T09:00:00Z' },
                  }
                : { exists: false, available: false, proof: 'c'.repeat(64), reason: '当前范围暂无本人成功使用的会话。' },
            },
          },
        });
        return;
      }
      if (command.action === 'icode.entry.open') {
        if (command.mode === 'default') {
          await route.fulfill({
            json: {
              result: {
                status: 'opened',
                message: '已恢复原会话。',
                instanceName: 'Codex · 0.9.0',
                requestId: command.sourceRequestId ?? 'req-codex-1',
                sessionId: 'native-codex-1',
              },
            },
          });
          return;
        }
        if (nextNewInstanceName) {
          nodeLinks = [
            {
              scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: 'link-codex-1' },
              sessionOwnerId: 'alice',
              projectSessionId: 'ps-codex-1',
              nativeIdentity: { adapterId: 'codex', instanceId: 'default', environment: 'local', nativeSessionId: 'native-codex-1' },
              title: 'Codex 节点协作会话',
              createdAt: '2026-12-28T09:01:00Z',
              latestReady: { syncedAt: '2026-12-28T09:01:00Z', snapshotRef: { snapshotId: 'snap-1', sourceRevision: 1 } },
              pending: null,
              latestSnapshot: { snapshotId: 'snap-1', sourceRevision: 1 },
            },
          ];
          associatedSessions = [
            { requestId: 'req-codex-1', title: 'Codex 节点协作会话', available: true, successfulAt: '2026-12-28T09:01:00Z' },
          ];
          await route.fulfill({
            json: {
              result: {
                status: 'opened',
                message: '已打开 Codex 会话。',
                instanceName: nextNewInstanceName,
                requestId: 'req-codex-1',
                sessionId: 'native-codex-1',
              },
            },
          });
          return;
        }
        taskLinks = [
          {
            scope: { projectId: 'p', taskId: 't', linkId: 'link-generic-2' },
            sessionOwnerId: 'alice',
            projectSessionId: 'ps-generic-2',
            nativeIdentity: { adapterId: 'generic', instanceId: 'default', environment: 'local', nativeSessionId: 'native-generic-2' },
            title: '通用任务级协作会话',
            createdAt: '2026-12-28T09:02:00Z',
            latestReady: { syncedAt: '2026-12-28T09:02:00Z', snapshotRef: { snapshotId: 'snap-2', sourceRevision: 1 } },
            pending: null,
            latestSnapshot: { snapshotId: 'snap-2', sourceRevision: 1 },
          },
        ];
        await route.fulfill({
          json: {
            result: {
              status: 'opened',
              message: '已打开协作会话。',
              requestId: 'req-generic-2',
              sessionId: 'native-generic-2',
            },
          },
        });
        return;
      }
      await route.fulfill({ json: { result: await f.call(command) } });
    });

    const entryFacts = await captureEntryFacts(page);
    await page.goto('http://127.0.0.1:43288/');
    await page.addScriptTag({ content: await readFile(file, 'utf8') });

    const sessionsTab = page.getByRole('tab', { name: '会话', exact: true });
    await sessionsTab.waitFor();
    await waitFor(() => sessionListCalls.length, count => count >= 2, 'initial session summary list');
    await assertLocatorCount(sessionsTab.locator('[data-session-count]'), 0);

    await page.getByRole('button', { name: '用 Agent 继续处理', exact: true }).click();
    const cancelModal = page.getByRole('dialog', { name: '启动协作会话' });
    await cancelModal.waitFor();
    await cancelModal.getByRole('button', { name: '取消', exact: true }).click();
    await cancelModal.waitFor({ state: 'hidden' });
    await assertLocatorCount(page.locator('.ant-message-notice'), 0);
    await assertLocatorCount(sessionsTab.locator('[data-session-count]'), 0);

    await page.getByRole('button', { name: '用 Agent 继续处理', exact: true }).click();
    const codexModal = page.getByRole('dialog', { name: '启动协作会话' });
    await codexModal.waitFor();
    await codexModal.getByRole('button', { name: '新建会话', exact: true }).click();
    await codexModal.waitFor({ state: 'hidden' });
    await page.getByText('已在终端打开 Codex 会话', { exact: true }).waitFor();
    await assertLocatorCount(page.locator('.ant-message-notice').filter({ hasText: 'iCode' }), 0);
    await sessionsTab.locator('[data-session-count="1"]').waitFor();

    await sessionsTab.click();
    await page.getByText('Codex 节点协作会话', { exact: true }).waitFor();

    nextNewInstanceName = undefined;
    await page.getByRole('button', { name: '用 Agent 继续处理', exact: true }).click();
    const genericModal = page.getByRole('dialog', { name: '启动协作会话' });
    await genericModal.waitFor();
    await genericModal.getByRole('radio', { name: '新建会话', exact: true }).click();
    await genericModal.getByRole('button', { name: '新建会话', exact: true }).click();
    await genericModal.waitFor({ state: 'hidden' });
    await page.getByText('已在终端打开协作会话', { exact: true }).waitFor();
    await page.getByText('通用任务级协作会话', { exact: true }).waitFor();
    await sessionsTab.locator('[data-session-count="2"]').waitFor();

    await page.getByRole('button', { name: '用 Agent 继续处理', exact: true }).click();
    const restoreModal = page.getByRole('dialog', { name: '启动协作会话' });
    await restoreModal.waitFor();
    await restoreModal.getByRole('radio', { name: '返回原会话', exact: true }).click();
    await restoreModal.getByRole('button', { name: '打开原会话', exact: true }).click();
    await restoreModal.waitFor({ state: 'hidden' });
    await page.getByText('已恢复原会话', { exact: true }).waitFor();
    await waitFor(() => entryFacts.length, count => count === 6, 'two new sessions and one restore acknowledged');
    assert.deepEqual(entryFacts.map(fact => fact.event), ['intent', 'opened', 'intent', 'opened', 'intent', 'opened']);
    assert.equal(new Set(entryFacts.map(fact => fact.operationId)).size, 3);
    for (const index of [0, 2, 4]) assert.equal(entryFacts[index].operationId, entryFacts[index + 1].operationId);

    f.view.access = 'public';
    await page.goto('http://127.0.0.1:43288/?access=public');
    publicMode = true;
    await page.addScriptTag({ content: await readFile(file, 'utf8') });
    await page.getByRole('tab', { name: '会话', exact: true }).waitFor();
    await assertLocatorCount(page.getByRole('tab', { name: '会话', exact: true }).locator('[data-session-count]'), 0);
    assert.equal(publicSessionListCalls, 0);
    assert.equal(await page.evaluate(() => (window as unknown as { renderError?: string }).renderError), undefined);
  } finally {
    await browser.close();
    await rm(root, { recursive: true, force: true });
  }
});
