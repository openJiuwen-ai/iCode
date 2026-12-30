// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { launchTestBrowser, selectAntdOption, openAntdSelectDropdown, assertLocatorInnerText, assertLocatorTextContains, assertLocatorHidden } from '../../../../engineering/testing/browser.js'
import { mkdtemp, mkdir, readFile, rm, writeFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { parseIcodeHooks, patchIcodeHook } from '@icode-teams/internal-agent-domain/icode-hooks'
import { codeHookCandidates } from '../../../foundation/hook-management/src/client/native/hook-code.js'
import { createChrysHookWriter } from '../../../domain/agent-adapter-icode/src/client/hook-writer.js'
import { codexNativeHooks } from '../../../foundation/hook-management/src/client/native/codex.js'
import { openCodeNativeHooks } from '../../../foundation/hook-management/src/client/native/opencode.js'
import { piNativeHooks } from '../../../foundation/hook-management/src/client/native/pi.js'
import type { NativeHookRequest, AdapterHookTarget } from '../../../foundation/hook-management/src/contract.js'

const source = '# original header\nversion: 1\nsettings:\n  max_parallel_hooks: 4 # retain settings\nhooks:\n  - id: first # retain first\n    event: session_start\n    enabled: true\n    run:\n      type: command\n      argv: [echo, first]\n      env: {CUSTOM: keep}\n  # second comment\n  - id: second\n    event: after_tool_call\n    run: {type: script, path: check.py}\n    match: {tool_name: write_file}\n'

const target = (tool: AdapterHookTarget['tool'], configRoot: string, version: string): AdapterHookTarget => ({ tool, entry: '/fixture/entry', target: '/fixture/entry', configRoot, version })

caseTest('Hook entry patch preserves other entries, unknown fields and YAML comments', { category: 'unit', reason: 'Real multi-entry documents verify structured edits never replace unrelated Hook/configuration nodes.' }, () => {
  const before = parseIcodeHooks(source, 'yaml')
  const edited = patchIcodeHook(source, 'yaml', 'first', { ...before.hooks[0], enabled: false })
  const after = parseIcodeHooks(edited, 'yaml')
  assert.equal(after.hooks[0].enabled, false); assert.deepEqual(after.hooks[1], before.hooks[1]); assert.deepEqual(after.settings, before.settings)
  assert.deepEqual(after.hooks[0].run.env, { CUSTOM: 'keep' })
  for (const comment of ['original header', 'retain settings', 'retain first', 'second comment']) assert.ok(edited.includes(comment))
  const appended = patchIcodeHook(edited, 'yaml', null, {id:'third',event:'session_end',run:{type:'shell',shell:'echo goodbye'}})
  assert.equal(parseIcodeHooks(appended, 'yaml').hooks.length, 3)
  const deleted = patchIcodeHook(appended, 'yaml', 'first', null)
  assert.deepEqual(parseIcodeHooks(deleted, 'yaml').hooks.map(hook=>hook.id), ['second','third'])
  const json = JSON.stringify({version:1,settings:{max_parallel_hooks:7},hooks:before.hooks,unrecognized:{retain:true}}, null, 2)
  const jsonEdited = patchIcodeHook(json, 'json', 'first', {...before.hooks[0],enabled:false})
  assert.deepEqual(JSON.parse(jsonEdited).unrecognized, {retain:true}); assert.deepEqual(JSON.parse(jsonEdited).hooks[1], before.hooks[1])
  assert.equal(parseIcodeHooks(patchIcodeHook('{"version":1}', 'json', null, before.hooks[0]), 'json').hooks.length, 1)
})

caseTest('Hook file source resolves native precedence and reports malformed content without executing hooks', { category: 'unit', reason: 'Temporary native directories test file-selection semantics and clear parse errors in the migrated ownership store.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hooks-'))
  try {
    const entry = join(root, 'icode'); await writeFile(entry, 'fixture installation')
    const binding = { entry, target: await realpath(entry), configRoot: root, version: '0.28.0' }
    const writer = createChrysHookWriter(async () => binding)
    const target = { tool: 'chrys' as const, kind: 'hooks', label: 'iCode', version: '0.28.0', writable: true, binding: { entry, target: binding.target, configRoot: root } }
    await mkdir(join(root,'hooks')); await writeFile(join(root,'hooks/hooks.yaml'), source); await writeFile(join(root,'hooks/hooks.json'), '{"hooks":[]}')
    const reading = await writer.read(target)
    assert.equal(reading.path, join(root,'hooks/hooks.yaml'))
    assert.equal(reading.entries.length, 2)
    await rm(join(root,'hooks/hooks.yaml'))
    const jsonReading = await writer.read(target)
    assert.equal(jsonReading.path, join(root,'hooks/hooks.json'))
    await writeFile(join(root,'hooks/hooks.yaml'),'hooks: [broken')
    await assert.rejects(writer.read(target))
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Hook parsing rejects malformed entries and duplicate identities without modifying the file', { category:'unit',reason:'Invalid native formats and action contracts must remain explicit errors.' },()=>{
  assert.throws(()=>parseIcodeHooks('hooks: [bad]','yaml'),/Hook/)
  assert.throws(()=>patchIcodeHook(source,'yaml','missing',null),/变化/)
  assert.throws(()=>patchIcodeHook(source,'yaml',null,parseIcodeHooks(source,'yaml').hooks[0]),/存在/)
  assert.throws(()=>parseIcodeHooks('{','json'))
  assert.equal(parseIcodeHooks('hooks: [{id: valid, event: session_start, enabled: no, run: {type: command, argv: [echo]}}]','yaml').hooks[0].enabled,false)
  assert.throws(()=>parseIcodeHooks('hooks: [{id: bad, event: session_start, enabled: "no", run: {type: command, argv: [echo]}}]','yaml'),/布尔/)
  assert.throws(()=>parseIcodeHooks('{"hooks":[{"id":"bad","event":"session_start","enabled":"no","run":{"type":"command","argv":["echo"]}}]}','json'),/布尔/)
  assert.throws(()=>parseIcodeHooks('version: 1\nhooks:\n  - id: dup\n    event: session_start\n    run: {type: command, argv: [echo, a]}\n  - id: dup\n    event: session_start\n    run: {type: command, argv: [echo, b]}\n','yaml'),/唯一 id/)
})

caseTest('Code Hook clues ignore comments and strings and never execute Plugin or Extension code', {category:'unit',reason:'Literal registration candidates remain explicitly static and incomplete; dangerous source is inspected as text only.'},()=>{
  const pi='// pi.on("fake", fn)\nconst text = `pi.on("fake", fn)`;\npi.on("tool_call", handler)\npi.on(dynamic, handler)\nthrow Error("do not execute")'
  assert.deepEqual(codeHookCandidates(pi,'extension.ts','pi').map(item=>item.event),['tool_call'])
  const opencode='/* "tool.execute.before": fn */\nreturn { "tool.execute.before": async () => {}, "tool.execute.after": handler }; ctx.tool.hook("execute.before", handler)'
  assert.deepEqual(codeHookCandidates(opencode,'plugin.ts','opencode').map(item=>item.event),['tool.execute.before','tool.execute.after','tool.execute.before'])
  assert.equal(codeHookCandidates(pi,'extension.ts','pi')[0].state,'静态线索 · 未确认加载')
})

caseTest('Codex native Hook listing keeps enabled and trust separate and reports declared trust', {category:'unit',reason:'Read-only merge reads the bound hooks.json as text and never grants trust or runs a Hook.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-hooks-'))
  try {
    await writeFile(join(root,'hooks.json'), JSON.stringify([{key:'a',eventName:'PreToolUse',handlerType:'command',command:'echo check',trustStatus:'untrusted',enabled:true,isManaged:false,matcher:'cmd'}], null, 2))
    const listed = await codexNativeHooks({action:'hooks.list',target:target('codex',root,'0.160.1')} as NativeHookRequest) as { capabilities:{operations:{list:boolean}}, native:Array<{event:string;state:string;trust?:string}> }
    assert.equal(listed.capabilities.operations.list,true)
    assert.equal(listed.native[0].event,'PreToolUse'); assert.equal(listed.native[0].state,'配置启用'); assert.equal(listed.native[0].trust,'untrusted')
    const shared = await codexNativeHooks({action:'hooks.capabilities',target:target('codex',root,'0.155.1')} as NativeHookRequest) as { capabilities:{operations:{list:boolean}} }
    assert.equal(shared.capabilities.operations.list,true)
    const unsupported = await codexNativeHooks({action:'hooks.capabilities',target:target('codex',root,'0.150.0')} as NativeHookRequest) as { capabilities:{operations:{list:boolean},reason:string} }
    assert.equal(unsupported.capabilities.operations.list,false); assert.ok(unsupported.capabilities.reason)
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('Codex native Hook listing returns an empty listing for a missing hooks.json and fails explicitly on malformed content', {category:'unit',reason:'The read-only Codex reader treats an absent hooks.json as no declared Hooks and rejects malformed JSON or a missing hooks array instead of guessing.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-missing-'))
  try {
    const missing=await codexNativeHooks({action:'hooks.list',target:target('codex',root,'0.160.1')} as NativeHookRequest) as { native:Array<unknown> }
    assert.deepEqual(missing.native,[])
    await writeFile(join(root,'hooks.json'),'{')
    await assert.rejects(codexNativeHooks({action:'hooks.list',target:target('codex',root,'0.160.1')} as NativeHookRequest),SyntaxError)
    await writeFile(join(root,'hooks.json'),'{}')
    await assert.rejects(codexNativeHooks({action:'hooks.list',target:target('codex',root,'0.160.1')} as NativeHookRequest),/必须包含 hooks 数组/)
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode and Pi Hook source inspection stays scoped and non-executing', {category:'unit',reason:'Temporary source roots prove registered callback clues are read as text without running callback code or importing modules.'},async()=>{
 const root = await mkdtemp(join(tmpdir(),'teams-code-hooks-'))
 try {
  await mkdir(join(root,'plugins'));await writeFile(join(root,'plugins/guard.ts'),'throw Error("must never execute");export const guard = {"tool.execute.before": fn}')
  const oc = await openCodeNativeHooks({action:'hooks.list',target:target('opencode',root,'2.0.9')} as NativeHookRequest) as { native:Array<{event:string;source:string}> }
  assert.equal(oc.native.length,1);assert.equal(oc.native[0].source,join(root,'plugins/guard.ts'))
  await mkdir(join(root,'extensions'));await writeFile(join(root,'extensions/guard.ts'),'throw Error("must never execute");pi.on("tool_call", handler)')
  const pi = await piNativeHooks({action:'hooks.list',target:target('pi',root,'0.85.1')} as NativeHookRequest) as { native:Array<{event:string}> }
  assert.equal(pi.native.length,1);assert.equal(pi.native[0].event,'tool_call')
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Hook browser presentation supports search, event filtering, entry drafts and read-only sources', {category:'unit',reason:'An isolated browser bundle verifies actual shared DOM rendering and native entry edits without loading user plugins or opening the live preview.',timeout:30000},async()=>{
  const {build}=await import('esbuild')
  const built=await build({stdin:{contents:`
import { mountHookEntries } from './packages/plugin-sdk/src/ui/agent/hook-editor.ts';
import { mountChrysHookFields } from './business/domain/agent-adapter-icode/src/client/ui/hook-fields.ts';
import { parseIcodeHooks, patchIcodeHook, hookAction } from '@icode-teams/internal-agent-domain/icode-hooks';
let content=${JSON.stringify(source)}, selected, readonly=false;const abort=new AbortController();
const draw=()=>{const hooks=parseIcodeHooks(content,'yaml').hooks;window.fixtureContent=content;mountHookEntries(document.getElementById('root'),{entries:hooks.map(h=>({id:h.id,name:h.id,event:h.event,action:hookAction(h),source:'fixture/hooks.yaml',state:h.enabled===false?'配置停用':'配置启用'})),signal:abort.signal,selected,note:'Fixture only',select:id=>{selected=id},...(readonly?{}:{edit:{error:message=>{throw Error(message)},add(){},remove:id=>{content=patchIcodeHook(content,'yaml',id,null);draw()},fields:(container,id)=>mountChrysHookFields(container,{hook:hooks.find(h=>h.id===id),signal:abort.signal,error:message=>{throw Error(message)},write:(id,next)=>{content=patchIcodeHook(content,'yaml',id,next);selected=next.id;draw()}})}})})};window.fixtureReadonly=()=>{readonly=true;draw()};draw();
`,resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'browser',format:'iife',write:false})
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage({viewport:{width:1400,height:900}})
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({content:built.outputFiles![0].text})
    assert.equal(await page.locator('[data-hook-list] button').count(),2)
    await page.getByRole('textbox',{name:'搜索 Hook'}).fill('second');assert.equal(await page.locator('[data-hook-list] button').count(),1)
    await page.getByRole('textbox',{name:'搜索 Hook'}).fill('');await page.getByRole('combobox',{name:'筛选 Hook 事件'}).selectOption('after_tool_call');assert.equal(await page.locator('[data-hook-list] button').count(),1)
    await page.locator('[data-hook-list] button').click();await page.getByRole('combobox',{name:'配置启用',exact:true}).selectOption('false')
    const edited=await page.evaluate(()=>String((window as unknown as {fixtureContent:string}).fixtureContent));const hooks=parseIcodeHooks(edited,'yaml').hooks
    assert.equal(hooks[1].enabled,false);assert.equal(hooks[0].enabled,true);assert.ok(edited.includes('retain first'))
    await page.evaluate(()=>(window as unknown as {fixtureReadonly():void}).fixtureReadonly())
    assert.equal(await page.getByRole('button',{name:'＋ 添加 Hook',exact:true}).count(),0);assert.equal(await page.getByRole('button',{name:'删除此条',exact:true}).count(),0)
    await assertLocatorTextContains(page.locator('[data-hook-detail]'), 'fixture/hooks.yaml')
  }finally{await browser.close()}
})

caseTest('Hook management settings entry mounts its declared contribution and requests native targets through its bundle endpoint', {category:'unit',reason:'The shipped settings entry is compiled from source and mounted in Chromium against a stubbed observation context; the contribution contract and the business call path are exercised without a live Core.',timeout:30000},async()=>{
  const {build}=await import('esbuild')
  const built=await build({stdin:{contents:`
import { contributions, uiApi, mount } from './business/foundation/hook-management/src/client/ui/index.ts';
window.entry={contributions,uiApi};window.calls=[];
const targets=[
  {target:{tool:'chrys',entry:'/fixture/icode',target:'/fixture/icode',configRoot:'/fixture/config',version:'0.28.0'},label:'iCode',writable:true,key:'hooks.yaml'},
  {target:{tool:'codex',entry:'/fixture/codex',target:'/fixture/codex',configRoot:'/fixture/codex-config',version:'0.160.1'},label:'Codex',writable:false,key:'hooks.json'},
  {target:{tool:'git',repo:'/fixture/repo'},label:'Git',writable:true,key:'pre-commit'},
  {target:{tool:'git',repo:'/fixture/repo'},label:'Git',writable:true,key:'post-commit'}];
const reading={tool:'chrys',writable:true,key:'hooks.yaml',entries:[],owners:{},diagnostics:[],content:'version: 1\\nhooks: []\\n',revision:'a'.repeat(64)};
const observation={
  observeBrowserOperation:(name,attributes,run)=>run({event(){},result(){}}),
  tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);window.calls.push({url,action:body.action,key:body.key,target:body.target});
    return {response:{ok:true,status:200},value:{result:body.action==='hooks.check'?{registrations:[{nativeId:'teams.security.audit',owner:'security',featureId:'safety-check',state:'missing',target:targets[0].target}]}:body.action==='hooks.executions'?{executions:[]}:body.action==='hook.targets.list'?{targets}:body.target.tool==='git'?{...reading,key:body.key,entries:[{id:'git-hook',name:body.key,event:body.key,action:'echo git',source:body.key,state:'启用'}]}:body.target.tool==='codex'?{...reading,entries:[{id:'codex-hook',name:'Codex event',event:'SessionStart',action:'echo codex',source:'hooks.json',state:'启用'}]}:reading}};}};
mount(document.getElementById('root'),{signal:new AbortController().signal,setDirty(){},reportError(error){throw error},appearance:{mode:()=>document.documentElement.dataset.theme==='dark'?'dark':'light',subscribe(listener){const observer=new MutationObserver(listener);observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});return()=>observer.disconnect()}},observation});
`,resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'browser',format:'iife',write:false,define:{BUNDLE_VERSION:'"0.0.0-test"'}})
  const browser=await launchTestBrowser()
  try {
    const page=await browser.newPage({viewport:{width:1400,height:900}})
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({content:built.outputFiles![0].text})
    const entry=await page.evaluate(()=>(window as unknown as {entry:{contributions:Array<{id:string;slot:string;title:string}>;uiApi:string}}).entry)
    assert.deepEqual(entry.contributions,[{id:'hook-management-settings',slot:'settings',title:'Hook 诊断'}])
    assert.equal(entry.uiApi,'6')
    await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.some(call=>call.action==='hook.native.read'))
    const target=page.getByRole('combobox',{name:'Hook 目标'})
    await target.waitFor()
    const calls=await page.evaluate(()=>(window as unknown as {calls:Array<{url:string;action:string}>}).calls)
    assert.deepEqual(calls.map(call=>call.action),['hooks.check','hooks.executions','hook.targets.list','hook.native.read'])
    await assertLocatorInnerText(page.locator('[data-hook-registrations]'), /security \/ safety-check.*missing/)
    assert.equal(await page.getByRole('button',{name:'＋ 添加 Hook',exact:true}).count(),0)
    await selectAntdOption(page,target,'Codex · hooks.json')
    await page.getByRole('heading',{name:'Codex event'}).waitFor()
    await selectAntdOption(page,target,'Git · post-commit')
    await page.getByRole('heading',{name:'post-commit',exact:true}).waitFor()
    const selected=await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;key?:string;target?:unknown}>}).calls.filter(call=>call.action==='hook.native.read').at(-1))
    assert.deepEqual(selected?.target,{tool:'git',repo:'/fixture/repo'})
    assert.equal(selected?.key,'post-commit')
    await target.blur()
    await page.evaluate(()=>{document.documentElement.dataset.theme='dark'})
    await assertLocatorInnerText(target.locator('..'), /Git · post-commit · \/fixture\/repo/)
    await selectAntdOption(page,target,'Git · pre-commit')
    await page.getByRole('heading',{name:'pre-commit',exact:true}).waitFor()
    assert.equal(await page.getByRole('button',{name:'＋ 添加 Hook',exact:true}).count(),0)
  }finally{await browser.close()}
})

caseTest('hook diagnostics pins configured git hooks first, themes filter controls and truncates multiline scripts in list cards', {
  category: 'unit',
  reason: 'Covers PR #1312 lane B Hook diagnostics fixes: configured Git hook targets are sorted ahead of unconfigured ones and labelled clearly, filter input/select use --ui-* theme tokens instead of unstyled native controls, and multiline shell actions collapse to single-line ellipsis previews in the list column.',
}, async () => {
  const { build } = await import('esbuild')
  const built = await build({
    stdin: {
      contents: `import {mount} from './business/foundation/hook-management/src/client/ui/index.ts';
const targets=[
  {target:{tool:'git',repo:'/fixture/repo',kind:'applypatch-msg'},label:'Git',writable:true,key:'applypatch-msg'},
  {target:{tool:'git',repo:'/fixture/repo',kind:'pre-commit'},label:'Git',writable:true,key:'pre-commit'},
  {target:{tool:'git',repo:'/fixture/repo',kind:'post-commit'},label:'Git',writable:true,key:'post-commit'}
];
const longScript='#!/bin/sh\\nif [ -f /tmp/test ]; then\\n  echo line1\\n  echo line2\\n  echo line3\\n  echo line4\\nfi';
const reading={tool:'git',writable:true,key:'post-commit',entries:[{id:'teams.dp.post-commit',name:'teams.dp.post-commit',event:'post-commit',action:longScript,source:'post-commit',state:'原生配置',details:{script:longScript}}],owners:{},diagnostics:[],content:longScript,revision:'a'.repeat(64)};
const observation={
  observeBrowserOperation:(name,attributes,run)=>run({event(){},result(){}}),
  tracedJson:async(name,url,init)=>{const body=JSON.parse(init.body);
    return {response:{ok:true,status:200},value:{result:body.action==='hooks.check'?{registrations:[{nativeId:'teams.dp.post-commit',owner:'data-platform',featureId:'git-commits',state:'configured',target:{tool:'git',repo:'/fixture/repo',kind:'post-commit'}}]}:body.action==='hooks.executions'?{executions:[]}:body.action==='hook.targets.list'?{targets}:reading}};}
};
mount(document.getElementById('root'),{signal:new AbortController().signal,setDirty(){},reportError(error){throw error},appearance:{mode:()=>'dark',subscribe(){return()=>{}}},observation});`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' },
  })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    await page.setContent(`<style>:root{--ui-color-surface:rgb(30, 30, 36);--ui-color-text:rgb(242, 243, 245);--ui-color-border:rgb(59, 61, 71);--ui-color-muted:rgb(154, 160, 173);--ui-color-ring:rgb(124, 92, 255);--ui-color-primary:rgb(124, 92, 255);--ui-color-surface-sunken:rgb(22, 22, 27);--ui-radius:8px;--ui-space-1:4px;--ui-space-2:8px;--ui-space-3:12px;--ui-font-size-note:13px;--ui-font-size-caption:12px;--ui-font-family-mono:monospace}</style><main id="root"></main>`)
    await page.addScriptTag({ content: built.outputFiles![0].text })
    await page.getByRole('heading', { name: 'teams.dp.post-commit' }).waitFor()
    const target = page.getByRole('combobox', { name: 'Hook 目标' })
    const dropdown = await openAntdSelectDropdown(page, target)
    const options = await dropdown.locator('.ant-select-item-option').allInnerTexts()
    assert.ok(options.length >= 3)
    assert.match(options[0]!, /Git · post-commit（已配置 · 1 项）/, 'configured Git hook must be pinned first and labelled')
    const filterStyles = await page.evaluate(() => {
      const input = document.querySelector<HTMLInputElement>('[data-hook-tools] input')!
      const select = document.querySelector<HTMLSelectElement>('[data-hook-tools] select')!
      const preview = document.querySelector<HTMLElement>('[data-hook-list] .hook-action-preview')!
      return {
        inputBg: getComputedStyle(input).backgroundColor,
        selectBg: getComputedStyle(select).backgroundColor,
        selectColor: getComputedStyle(select).color,
        previewWhiteSpace: getComputedStyle(preview).whiteSpace,
        previewOverflow: getComputedStyle(preview).textOverflow,
        previewText: preview.textContent ?? '',
      }
    })
    assert.equal(filterStyles.inputBg, 'rgb(30, 30, 36)')
    assert.equal(filterStyles.selectBg, 'rgb(30, 30, 36)')
    assert.equal(filterStyles.selectColor, 'rgb(242, 243, 245)')
    assert.equal(filterStyles.previewWhiteSpace, 'nowrap')
    assert.equal(filterStyles.previewOverflow, 'ellipsis')
    assert.equal(filterStyles.previewText.includes('\n'), false, 'list preview should collapse multiline script to single line')
  } finally { await browser.close() }
})

caseTest('hook diagnostics shows loading state while targets load, refreshes targets on re-check, and confirms before removing orphan entries', {
  category: 'unit',
  reason: 'Prevents premature completion status and blank target row while hook.targets.list is still pending, verifies re-check refreshes targets as well as check/executions, and exercises the two-step confirmation flow for orphan teams.* cleanup.',
  timeout: 30000,
}, async () => {
  const { build } = await import('esbuild')
  const built = await build({
    stdin: {
      contents: `import { mount } from './business/foundation/hook-management/src/client/ui/index.ts';
let targetStep = 0;
let orphanPresent = true;
let releaseFirstTargets;
const firstTargetsGate = new Promise(resolve => { releaseFirstTargets = resolve; });
window.releaseFirstTargets = () => releaseFirstTargets();
window.calls = [];
const icodeTarget = { target: { tool: 'chrys', entry: '/fixture/icode', target: '/fixture/icode', configRoot: '/fixture/config', version: '0.28.0' }, label: 'iCode', writable: true, key: 'hooks.yaml' };
const gitTarget = { target: { tool: 'git', repo: '/fixture/repo', kind: 'post-commit' }, label: 'Git', writable: true, key: 'post-commit' };
const orphanEntry = { nativeId: 'teams.data-platform.session-start', claimedOwner: 'data-platform', registrationId: 'session-start', target: icodeTarget.target, key: 'hooks.yaml', source: '/fixture/config/hooks/hooks.yaml', revision: 'b'.repeat(64), writable: true, event: 'session_start' };
const observation = {
  observeBrowserOperation: (name, attributes, run) => run({ event() {}, result() {} }),
  tracedJson: async (name, url, init) => {
    const body = JSON.parse(init.body);
    window.calls.push(body);
    if (body.action === 'hooks.check') {
      return { response: { ok: true, status: 200 }, value: { result: { registrations: [], orphans: orphanPresent ? [orphanEntry] : [], healthy: !orphanPresent } } };
    }
    if (body.action === 'hooks.executions') {
      return { response: { ok: true, status: 200 }, value: { result: { executions: [] } } };
    }
    if (body.action === 'hook.targets.list') {
      targetStep += 1;
      if (targetStep === 1) await firstTargetsGate;
      const list = targetStep >= 2 ? [icodeTarget, gitTarget] : [icodeTarget];
      return { response: { ok: true, status: 200 }, value: { result: { targets: list } } };
    }
    if (body.action === 'hook.orphan.remove') {
      orphanPresent = false;
      return { response: { ok: true, status: 200 }, value: { result: { removed: body.nativeId, source: orphanEntry.source, backupPath: '/fixture/backup.bak', revision: 'c'.repeat(64) } } };
    }
    return { response: { ok: true, status: 200 }, value: { result: { tool: body.target.tool, writable: true, key: body.key, entries: [], owners: {}, diagnostics: [], content: 'version: 1\\nhooks: []\\n', revision: 'c'.repeat(64) } } };
  },
};
mount(document.getElementById('root'), {
  signal: new AbortController().signal,
  setDirty() {},
  reportError(error) { throw error },
  appearance: { mode: () => 'light', subscribe() { return () => {} } },
  observation,
});`,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true, platform: 'browser', format: 'iife', write: false, define: { BUNDLE_VERSION: '"0.0.0-test"' },
  })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
    await page.setContent('<html><body><main id="root"></main></body></html>')
    await page.addScriptTag({ content: built.outputFiles![0].text })

    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'hook.targets.list'))
    await assertLocatorTextContains(page.getByRole('status'), '正在检查 Hook 配置并加载目标')
    await assertLocatorTextContains(page.locator('[data-hook-targets]'), '正在加载 Hook 目标')

    await page.evaluate(() => (window as unknown as { releaseFirstTargets(): void }).releaseFirstTargets())
    await page.getByRole('combobox', { name: 'Hook 目标' }).waitFor()
    await assertLocatorTextContains(page.getByRole('status'), '发现 1 条未入账孤儿条目')
    await assertLocatorTextContains(page.locator('[data-hook-orphans]'), 'teams.data-platform.session-start')
    await assertLocatorTextContains(page.locator('[data-hook-orphans]'), '/fixture/config/hooks/hooks.yaml')

    await page.getByRole('button', { name: '清理孤儿条目' }).click()
    await page.getByRole('dialog').waitFor()
    await page.getByRole('button', { name: '取消' }).click()
    const callsAfterCancel = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls)
    assert.equal(callsAfterCancel.some(call => call.action === 'hook.orphan.remove'), false, 'cancelling confirmation must not trigger orphan cleanup')

    await page.getByRole('button', { name: '清理孤儿条目' }).click()
    await page.getByRole('dialog').waitFor()
    await page.getByRole('button', { name: '确认清理' }).click()
    await page.waitForFunction(() => (window as unknown as { calls: Array<{ action: string }> }).calls.some(call => call.action === 'hook.orphan.remove'))
    await assertLocatorTextContains(page.getByRole('status'), '已清理孤儿条目 teams.data-platform.session-start')
    await assertLocatorHidden(page.locator('[data-hook-orphans]'))

    const targetCallsBeforeRecheck = await page.evaluate(() => (window as unknown as { calls: Array<{ action: string }> }).calls.filter(call => call.action === 'hook.targets.list').length)
    await page.getByRole('button', { name: '重新检查' }).click()
    await page.waitForFunction((expected: number) => (window as unknown as { calls: Array<{ action: string }> }).calls.filter(call => call.action === 'hook.targets.list').length >= expected, targetCallsBeforeRecheck + 1)
    const dropdown = await openAntdSelectDropdown(page, page.getByRole('combobox', { name: 'Hook 目标' }))
    const options = await dropdown.locator('.ant-select-item-option').allInnerTexts()
    assert.ok(options.some(text => text.includes('Git · post-commit')), 're-check must reload newly declared targets')
  } finally { await browser.close() }
})

caseTest('iCode native editing preserves managed projections and rejects their creation change or removal', {category:'unit',reason:'The actual adapter file writer allows a user entry edit but rejects raw-file changes to reserved Teams entries, including removal and forged additions.',timeout:30000},async()=>{
  const {saveFileDocument,readFileDocument}=await import('../../../domain/agent-adapter-icode/src/client/configuration/files.js')
  const {assertUnchangedManagedIcodeHooks}=await import('@icode-teams/internal-agent-domain/icode-hooks')
  const root=await mkdtemp(join(tmpdir(),'teams-hook-edit-guard-'))
  try{
    await mkdir(join(root,'hooks'),{recursive:true})
    const original='version: 1\nhooks:\n  - id: teams.security.audit\n    event: session_start\n    run: {type: shell, shell: echo managed}\n  - id: personal\n    event: session_end\n    run: {type: shell, shell: echo personal}\n'
    await writeFile(join(root,'hooks','hooks.yaml'),original)
    const current=(await readFileDocument(root,'hook','hooks-yaml'))!
    const changedUser=original.replace('echo personal','echo updated')
    const saved=await saveFileDocument(root,'hook','hooks-yaml',changedUser,current.revision)
    assert.equal(saved.content,changedUser)
    await assert.rejects(saveFileDocument(root,'hook','hooks-yaml',changedUser.replace('echo managed','echo overwritten'),saved.revision),/业务托管/)
    assert.throws(()=>assertUnchangedManagedIcodeHooks(changedUser,'version: 1\nhooks: []\n','yaml'),/业务托管/)
    assert.throws(()=>assertUnchangedManagedIcodeHooks('version: 1\nhooks: []\n',original,'yaml'),/业务托管/)
    assert.equal(await readFile(join(root,'hooks','hooks.yaml'),'utf8'),changedUser)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('hook-management CLI executes read and write commands against real Owner with strict CAS and error classification', {
  category: 'unit',
  reason: 'Exercises real hookManagement Owner CLI handlers for targets/read/check/probe/declare/save/remove/cancel without bypassing caller-scoped peer actions.',
}, async () => {
  ;(globalThis as unknown as { BUNDLE_VERSION: string }).BUNDLE_VERSION = 'test'
  const { Context } = await import('@deepseek-ai/cordis')
  const { default: hookManagement } = await import('../../../foundation/hook-management/src/client/index.js')
  const { ownerCliContributions } = await import('../../../foundation/hook-management/src/client/cli.js')
  const { checkedCliContributions, checkedPluginCliResult } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const { formatPluginCliOutput } = await import('../../../../framework/client/cli/src/plugin-commands.js')
  assert.equal(checkedCliContributions(ownerCliContributions).length, ownerCliContributions.length)
  assert.equal(ownerCliContributions.some(c => ['register', 'update', 'set-enabled', 'repair', 'restore', 'discard'].some(name => c.definition.path.includes(name))), false)

  const root = await mkdtemp(join(tmpdir(), 'teams-hook-cli-owner-'))
  const dataDir = join(root, 'plugins', 'hook-management', 'data')
  const configRoot = join(root, 'icode-config')
  await mkdir(dataDir, { recursive: true })
  await mkdir(configRoot, { recursive: true })
  const ctx = new Context()
  ;(ctx as unknown as { provide(k: string, v: unknown): void }).provide('observe', {
    run: (_n: string, _a: unknown, fn: (op: { result(v: unknown): void; event(n: string, v: unknown): void }) => Promise<unknown>) => fn({ result() {}, event() {} }),
    event() {},
  })
  const gitRepos: string[] = []
  const peerCall = async (plugin: string, input: any): Promise<any> => {
    if (plugin === 'agent-adapter-icode') {
      if (input.action === 'hook-writer.describe') return { tool: 'chrys', label: 'iCode', uiBundleId: 'agent-adapter-icode', capabilities: { list: true, register: true, update: true, setEnabled: true, remove: true, kinds: ['hooks.yaml'], events: ['session_start'], payload: 'json' } }
      if (input.action === 'hook-writer.targets') return { targets: [] }
    }
    if (plugin === 'hook-writer-git') {
      if (input.action === 'hook-writer.describe') return { tool: 'git', label: 'Git', uiBundleId: 'hook-writer-git', capabilities: { list: true, register: true, update: true, setEnabled: true, remove: true, kinds: ['pre-commit'], events: ['pre-commit'], payload: 'git' } }
      if (input.action === 'hook-writer.targets') return { targets: gitRepos.map(repo => ({ tool: 'git', kind: 'pre-commit', label: 'Git', version: '1.0.0', writable: true, binding: { repo } })) }
      if (input.action === 'hook-writer.repositories') { gitRepos.splice(0, gitRepos.length, ...(input.repositories as string[])); return { repositories: [...gitRepos] } }
    }
    if (['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy'].includes(plugin)) return { provider: { health: 'unavailable' }, candidates: [] }
    throw new Error(`unexpected peer call: ${plugin} ${JSON.stringify(input)}`)
  }
  const { createExtensionRegistry } = await import('@icode-teams/plugin-sdk/host')
  const extensions = createExtensionRegistry(() => ({
    contractVersion: 1,
    revision: 1,
    entries: [
      { componentId: 'agent-adapter-icode', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'chrys', active: true },
      { componentId: 'agent-adapter-icode', version: '1.0.0', point: 'agent.hook-writer', pointVersion: 1, id: 'chrys', active: true },
      { componentId: 'hook-writer-git', version: '1.0.0', point: 'agent.hook-writer', pointVersion: 1, id: 'git', active: true },
      { componentId: 'agent-adapter-codex', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'codex', active: true },
      { componentId: 'agent-adapter-opencode', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'opencode', active: true },
      { componentId: 'agent-adapter-pi', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'pi', active: true },
      { componentId: 'agent-adapter-dsh', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'dsh', active: true },
      { componentId: 'agent-adapter-claude-code', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'claude-code', active: true },
      { componentId: 'agent-adapter-agy', version: '1.0.0', point: 'agent.adapter', pointVersion: 1, id: 'agy', active: true },
    ],
  }))
  try {
    await ctx.plugin(hookManagement as any, { dataDir, extensions } as any)
    const service = ctx.get('hook-management') as { call(input: unknown, call?: typeof peerCall, caller?: { componentId: string }): Promise<any> }
    const cli = async (id: string, values: Record<string, unknown>) => checkedPluginCliResult(await service.call({ action: `hook-management-cli.${id}`, values }, peerCall))

    const probed = await cli('probe', { 'config-root': configRoot })
    assert.equal(probed.status, 'ok')
    assert.equal((probed.value as { usable: boolean }).usable, true)

    const declared = await cli('declare', { tool: 'chrys', 'config-root': configRoot, 'operation-id': 'dec-1' })
    assert.equal(declared.status, 'ok')
    const targets = await cli('targets', {})
    assert.equal(targets.status, 'ok')
    const icodeTarget = (targets.value as { targets: Array<{ target: Record<string, unknown>; key: string }> }).targets.find(t => t.target.tool === 'chrys')!
    assert.ok(icodeTarget && icodeTarget.key)
    const formatted = formatPluginCliOutput(targets, ownerCliContributions.find(c => c.id === 'read-targets')!.output)
    assert.match(formatted, /\bkey\b/)

    const missingKey = await cli('read', { target: JSON.stringify(icodeTarget.target) })
    assert.equal(missingKey.status, 'rejected'); assert.equal(missingKey.status === 'rejected' && missingKey.error.code, 'invalid-input')
    const initialRead = await cli('read', { target: JSON.stringify(icodeTarget.target), key: icodeTarget.key })
    assert.equal(initialRead.status, 'ok')
    const readView = initialRead.value as { key: string; revision: string; entries: unknown[] }
    assert.equal(readView.key, 'hooks.yaml')
    assert.equal(readView.entries.length, 0)

    const doc = 'version: 1\nhooks:\n  - id: local-check\n    event: session_start\n    run:\n      type: shell\n      shell: echo hi\n'
    const staleSave = await cli('save', { target: JSON.stringify(icodeTarget.target), key: readView.key, content: doc, 'expected-revision': '0'.repeat(64), 'operation-id': 'save-stale' })
    assert.equal(staleSave.status, 'rejected'); assert.equal(staleSave.status === 'rejected' && staleSave.error.code, 'revision-conflict')
    const saved = await cli('save', { target: JSON.stringify(icodeTarget.target), key: readView.key, input: doc, 'expected-revision': readView.revision, 'operation-id': 'save-1' })
    assert.equal(saved.status, 'ok')
    const savedView = saved.value as { revision: string; entries: Array<{ id: string }> }
    assert.deepEqual(savedView.entries.map(e => e.id), ['local-check'])

    const replayedSave = await cli('save', { target: JSON.stringify(icodeTarget.target), key: readView.key, input: doc, 'expected-revision': readView.revision, 'operation-id': 'save-1' })
    assert.deepEqual(replayedSave, saved)
    const conflictSavePayload = await cli('save', { target: JSON.stringify(icodeTarget.target), key: readView.key, input: 'version: 1\nhooks: []\n', 'expected-revision': savedView.revision, 'operation-id': 'save-1' })
    assert.equal(conflictSavePayload.status, 'rejected')
    assert.equal(conflictSavePayload.status === 'rejected' && conflictSavePayload.error.code, 'revision-conflict')
    const conflictSaveAction = await cli('remove', { target: JSON.stringify(icodeTarget.target), key: readView.key, 'expected-revision': savedView.revision, 'operation-id': 'save-1' })
    assert.equal(conflictSaveAction.status, 'rejected')
    assert.equal(conflictSaveAction.status === 'rejected' && conflictSaveAction.error.code, 'revision-conflict')
    const afterFailedOp = await cli('declare', { tool: 'chrys', 'config-root': configRoot, 'operation-id': 'save-stale' })
    assert.equal(afterFailedOp.status, 'ok')
    const conflictCancel = await cli('cancel', { execution: 'missing-exec-1', 'operation-id': 'save-stale' })
    assert.equal(conflictCancel.status, 'rejected')
    assert.equal(conflictCancel.status === 'rejected' && conflictCancel.error.code, 'revision-conflict')

    const checked = await cli('check', {})
    assert.equal(checked.status, 'ok')
    assert.equal((checked.value as { healthy: boolean }).healthy, true)

    const orphanDoc = 'version: 1\nhooks:\n  - id: local-check\n    event: session_start\n    run:\n      type: shell\n      shell: echo hi\n  - id: teams.data-platform.orphan-one\n    event: session_end\n    run:\n      type: shell\n      shell: echo stale\n'
    const savedOrphan = await cli('save', { target: JSON.stringify(icodeTarget.target), key: readView.key, input: orphanDoc, 'expected-revision': savedView.revision, 'operation-id': 'save-orphan' })
    assert.equal(savedOrphan.status, 'ok')
    const orphanRev = (savedOrphan.value as { revision: string }).revision
    const checkedWithOrphan = await cli('check', {})
    assert.equal(checkedWithOrphan.status, 'ok')
    assert.equal((checkedWithOrphan.value as { healthy: boolean; orphans: Array<{ nativeId: string }> }).healthy, false)
    assert.deepEqual((checkedWithOrphan.value as { orphans: Array<{ nativeId: string }> }).orphans.map(item => item.nativeId), ['teams.data-platform.orphan-one'])
    const rejectUserOrphan = await cli('orphan-remove', { target: JSON.stringify(icodeTarget.target), key: readView.key, 'native-id': 'local-check', 'expected-revision': orphanRev, 'operation-id': 'orp-bad' })
    assert.equal(rejectUserOrphan.status, 'rejected')
    const removedOrphan = await cli('orphan-remove', { target: JSON.stringify(icodeTarget.target), key: readView.key, 'native-id': 'teams.data-platform.orphan-one', 'expected-revision': orphanRev, 'operation-id': 'orp-1' })
    assert.equal(removedOrphan.status, 'ok')
    const postOrphanRevision = (removedOrphan.value as { revision: string }).revision
    const afterOrphanCheck = await cli('check', {})
    assert.equal(afterOrphanCheck.status, 'ok')
    assert.equal((afterOrphanCheck.value as { healthy: boolean; orphans: unknown[] }).healthy, true)
    assert.deepEqual((afterOrphanCheck.value as { orphans: unknown[] }).orphans, [])

    const missingCancel = await cli('cancel', { execution: 'missing-exec-1', 'operation-id': 'cancel-1' })
    assert.equal(missingCancel.status, 'rejected'); assert.equal(missingCancel.status === 'rejected' && missingCancel.error.code, 'not-found')

    const gitRepo = join(root, 'repo')
    const gitDecl = await cli('declare', { tool: 'git', repository: [gitRepo], 'operation-id': 'dec-git-1' })
    assert.equal(gitDecl.status, 'ok')
    assert.deepEqual((gitDecl.value as { repositories: string[] }).repositories, [gitRepo])
    const gitTarget = { tool: 'git', repo: gitRepo, kind: 'pre-commit' }
    const unsupportedSave = await cli('save', { target: JSON.stringify(gitTarget), key: 'pre-commit', content: '#!/bin/sh\n', 'expected-revision': '0'.repeat(64), 'operation-id': 'save-git' })
    assert.equal(unsupportedSave.status, 'rejected'); assert.equal(unsupportedSave.status === 'rejected' && unsupportedSave.error.code, 'unsupported')

    const removed = await cli('remove', { target: JSON.stringify(icodeTarget.target), key: readView.key, 'expected-revision': postOrphanRevision, 'operation-id': 'rm-1' })
    assert.equal(removed.status, 'ok')
    const alreadyGone = await cli('remove', { target: JSON.stringify(icodeTarget.target), key: readView.key, 'expected-revision': (removed.value as { revision: string }).revision, 'operation-id': 'rm-2' })
    assert.equal(alreadyGone.status, 'rejected'); assert.equal(alreadyGone.status === 'rejected' && alreadyGone.error.code, 'not-found')

    const cleared = await cli('declare', { tool: 'chrys', 'clear-config-root': true, 'operation-id': 'dec-clear' })
    assert.equal(cleared.status, 'ok')
    assert.equal((cleared.value as { configRoot: null }).configRoot, null)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
