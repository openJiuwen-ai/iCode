// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { nativeHookActions, nativeHookPeerActions, checkedNativeHookRequest, type NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'
import { hookDigest, assertUnchangedOwnedHooks, ownedHooks, type NativeHookFile } from '../../../foundation/hook-management/src/client/native/owned-hooks.js'
import { composedNativeHookDefinition } from '../../../foundation/hook-management/src/client/native/run.js'
import { parseIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { chrysHookProviderBundle } from '../../support/chrys-hook-provider.js'

caseTest('native Hook envelope rejects forged ownership and requires an exact bound installation and revision', {category:'unit',reason:'Request fields cannot supply caller identity; mutations require native scope, stable id and CAS.'},()=>{
 const target={tool:'chrys',entry:'/fixture/icode',target:'/fixture/icode',configRoot:'/fixture/config',version:'0.28.0'}
 assert.throws(()=>checkedNativeHookRequest({action:'hooks.register',target,registrationId:'sample',definition:{},owner:'forged'}),/ownership/)
 assert.throws(()=>checkedNativeHookRequest({action:'hooks.remove',target,registrationId:'sample'}),/revision/)
 assert.throws(()=>checkedNativeHookRequest({action:'hooks.list',target:{...target,scope:'project'}}),/binding/)
})

caseTest('hook-management binds Hook ownership to the immediate plugin and fences native iCode writes', {category:'unit',reason:'An isolated business fixture calls the real hook-management plugin entry through Worker/BundleHost; the peer boundary supplies caller identity instead of the request.',timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-hook-owner-')),ctx=new Context()
 const telemetry=setupTelemetry({serviceName:'hook-owner-fixture',emit:()=>{}});telemetry.provide(ctx)
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'state','inventory.json')),createPluginIsolationObservation,5000)
 host.setLauncher({root,profile:'prod',commandPath:join(root,'bin','icode-teams'),invocation:{command:process.execPath,args:[]}})
 const entry=join(root,'icode'),configRoot=join(root,'config')
 await writeFile(entry,'fixture installation: no executable user hook');await mkdir(configRoot);await mkdir(join(configRoot,'hooks'))
 const original='# preserve user comment\nversion: 1\nsettings: {max_parallel_hooks: 4}\nhooks:\n  - id: user-hook # keep this comment\n    event: session_end\n    run: {type: command, argv: [echo, user]}\n'
 await writeFile(join(configRoot,'hooks/hooks.yaml'),original)
 const target={tool:'chrys' as const,entry,target:await realpath(entry),configRoot,version:'0.28.0'}
 const apply=async(manifest:FeatureBundleManifest,code:string)=>{
  const directory=join(root,'sources',manifest.id);await mkdir(directory,{recursive:true});await writeFile(join(directory,'business.mjs'),code);await writeFile(join(directory,'contract.mjs'),'export {}');await writeFile(join(directory,'manifest.json'),JSON.stringify(manifest));await host.apply(manifest,directory)
 }
 try {
  await host.restore()
  await apply({id:'agent-adapter-icode',version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{implements:[{point:'agent.adapter',version:1,id:'chrys'},{point:'agent.hook-writer',version:1,id:'chrys'}]}},await chrysHookProviderBundle(target))
  const built=await build({entryPoints:['business/foundation/hook-management/src/client/index.ts'],bundle:true,format:'esm',platform:'node',mainFields:['module','main'],write:false,define:{BUNDLE_VERSION:'"1.0.0"'},banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}})
  const manager:FeatureBundleManifest={id:'hook-management',version:'1.0.0',hostApi:'5',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{defines:[{point:'agent.hook-writer',version:1}],consumes:[{point:'agent.adapter',version:1}]},peerActions:[...nativeHookPeerActions]}
  await apply(manager,built.outputFiles![0].text)
  for(const id of ['fixture-business','fixture-other','fixture-manager','fixture-reader']) {
   const scope=id==='fixture-manager'?'agent-management':'fixture-business-scope'
   const code=`export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:(input,call)=>call('hook-management',input)})`
   await apply({id,version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:scope},dependencies:[{componentId:manager.id,range:'>=1.0.0 <2.0.0-0',actions:id==='fixture-reader'?['hooks.list']:[...nativeHookActions]}]},code)
  }
  const call=(id:string,action:string,extra:Record<string,unknown>={})=>host.call(id,{action,target,...extra}) as Promise<any>
  assert.equal((await call('fixture-business','hooks.capabilities')).capabilities.operations.register,true)
  const definition={event:'session_start',enabled:true}
 const delivery={action:'fixture-business.hook-event'}
  await assert.rejects(call('fixture-reader','hooks.register',{registrationId:'denied',definition,delivery}),/ownership boundary/)
  await assert.rejects(call('fixture-reader','hook.targets.list'),/ownership boundary/)
  await assert.rejects(call('fixture-reader','hooks.list',{command:{action:'hooks.register',target,registrationId:'wrapped',definition}}),/direct request/)
  await assert.rejects(call('fixture-business','hooks.register',{registrationId:'invalid-timeout',definition:{...definition,execution:{timeout_seconds:-1}},delivery}),/positive finite/)
 await assert.rejects(call('fixture-business','hooks.register',{registrationId:'no-mode',definition}),/must declare an owner handler or delivery action/)
 await assert.rejects(call('fixture-business','hooks.register',{registrationId:'both-modes',definition,delivery,handler:{path:join(root,'handler.mjs')}}),/not both/)
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),original)
  const added=await call('fixture-business','hooks.register',{registrationId:'example',definition,delivery})
  assert.equal(added.registration.owner,'fixture-business');assert.notEqual(added.registration.owner,target.tool)
  const content=await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8')
  assert.ok(content.includes('preserve user comment'));assert.ok(content.includes('keep this comment'))
  assert.equal(parseIcodeHooks(content,'yaml').hooks.length,2)
 const generated=parseIcodeHooks(content,'yaml').hooks.find(hook=>hook.id==='teams.fixture-business.example')!
 assert.equal(generated.run.type,'command')
 assert.deepEqual(generated.run.argv as string[],[process.execPath,'hooks','deliver','--registration','teams.fixture-business.example','--event','session_start'])
  await assert.rejects(call('fixture-business','hooks.register',{registrationId:'oversized',definition:{...definition,description:'x'.repeat(300000)},delivery}),/size/)
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),content)
  const again=await call('fixture-business','hooks.register',{registrationId:'example',definition,delivery})
  assert.equal(again.revision,added.revision);assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),content)
  await assert.rejects(call('fixture-business','hooks.register',{registrationId:'example',definition,delivery,featureId:'changed-feature'}),/metadata.*revision/)
  await assert.rejects(call('fixture-other','hooks.remove',{registrationId:'example',expectedRevision:added.revision}),/does not own/)
  await assert.rejects(call('fixture-business','hooks.register',{registrationId:'forged',definition,delivery,owner:'fixture-other'}),/ownership/)
  await assert.rejects(host.call(manager.id,{action:'hooks.register',target,registrationId:'direct',definition,delivery}),/verified immediate/)
  await assert.rejects(call('fixture-business','hooks.update',{registrationId:'example',definition:{...definition,enabled:false},expectedRevision:'a'.repeat(64)}),/revision conflict/)
  const disabled=await call('fixture-business','hooks.set-enabled',{registrationId:'example',enabled:false,expectedRevision:added.revision})
  assert.equal(disabled.registration.definition.enabled,false)
  const keptDisabled=await call('fixture-business','hooks.update',{registrationId:'example',definition:{event:'session_start',match:{tool_name:'write_file'}},expectedRevision:disabled.revision})
  assert.equal(keptDisabled.registration.enabled,false);assert.equal(keptDisabled.registration.definition.enabled,false)
  const updated=await call('fixture-business','hooks.update',{registrationId:'example',definition:{...definition,match:{tool_name:'write_file'}},expectedRevision:keptDisabled.revision})
  const dataDir=join(root,'state/plugins/hook-management/data')
  const parsedOriginal=parseIcodeHooks(original,'yaml').hooks.map(({id,...definition}:{id:string}&Record<string,unknown>)=>({id,definition}))
  await assert.rejects(assertUnchangedOwnedHooks(dataDir,target,join(configRoot,'hooks/hooks.yaml'),parsedOriginal),/belongs to fixture-business/)
  const managed=await call('fixture-manager','hooks.register',{registrationId:'separate',definition,delivery})
  assert.equal(managed.registration.owner,'fixture-manager')
  await call('fixture-manager','hooks.remove',{registrationId:'separate',expectedRevision:managed.revision})
  assert.ok(parseIcodeHooks(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),'yaml').hooks.some(h=>h.id==='teams.fixture-business.example'))
  const editorView=await host.call(manager.id,{action:'hook.native.read',target,key:'hooks.yaml'}) as {entries:Array<{id:string;source:string;readOnly?:boolean}>}
  const managedEntry=editorView.entries.find(entry=>entry.id==='teams.fixture-business.example')!
  assert.equal(managedEntry.source,'hooks.yaml · fixture-business');assert.equal(managedEntry.readOnly,true)
  assert.ok(editorView.entries.some(entry=>entry.source.includes('fixture-business')))
  const listed=await call('fixture-business','hooks.list')
  await call('fixture-business','hooks.remove',{registrationId:'example',expectedRevision:listed.revision})
  const removed=parseIcodeHooks(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),'yaml')
  assert.deepEqual(removed.hooks.map(h=>h.id),['user-hook']);assert.deepEqual(removed.settings,{max_parallel_hooks:4})
  const collision='teams.fixture-business.user-collision'
  await writeFile(join(configRoot,'hooks/hooks.yaml'),original.replace('user-hook',collision))
  await assert.rejects(call('fixture-business','hooks.register',{registrationId:'user-collision',definition,delivery}),/hooks\.yaml.*同名条目 teams\.fixture-business\.user-collision.*未覆盖.*备份配置/)
  await writeFile(join(configRoot,'hooks/hooks.yaml'),original)
  await call('fixture-business','hooks.register',{registrationId:'manual',definition,delivery})
  await writeFile(join(configRoot,'hooks/hooks.yaml'),(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8')).replace('event: session_start','event: session_end'))
  const inspected=await call('fixture-business','hooks.list')
  assert.equal(inspected.repaired,false)
  assert.equal(inspected.registrations[0].state,'drifted')
  const reconciled=await call('fixture-business','hooks.repair',{expectedRevision:inspected.revision})
  assert.equal(reconciled.repaired,true)
  assert.equal(reconciled.registrations[0].state,'configured')
  const restoredRun=parseIcodeHooks(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),'yaml').hooks.find(hook=>hook.id==='teams.fixture-business.manual')!.run
 assert.equal(restoredRun.type,'command')
 assert.deepEqual(restoredRun.argv as string[],[process.execPath,'hooks','deliver','--registration','teams.fixture-business.manual','--event','session_start'])
  assert.equal(reconciled.revision,hookDigest(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8')))
  assert.equal((await call('fixture-business','hooks.list')).repaired,false)
  await call('fixture-business','hooks.remove',{registrationId:'manual',expectedRevision:reconciled.revision})
  assert.equal(parseIcodeHooks(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),'yaml').hooks.some(hook=>hook.id==='teams.fixture-business.manual'),false)
  await assert.rejects(call('fixture-business','status'),/ownership boundary/)
  await assert.rejects(call('fixture-business','hooks.list',{target:{...target,configRoot:join(root,'forged-root')}}),/unavailable/)
  assert.ok(updated.revision!==hookDigest(original))
  const ownershipDir=join(dataDir,'hook-ownership')
  assert.deepEqual(await readdir(ownershipDir),[])
  await call('fixture-business','hooks.register',{registrationId:'manual',definition,delivery})
  const ledgerPath=join(ownershipDir,(await readdir(ownershipDir))[0])
  const ledger=JSON.parse(await readFile(ledgerPath,'utf8')),lastNative=await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8')
  const unchangedDigest=hookDigest(lastNative)
  await writeFile(ledgerPath,JSON.stringify({...ledger,pending:{before:unchangedDigest,after:unchangedDigest}}))
  assert.equal((await call('fixture-business','hooks.list')).registrations.length,1)
  assert.equal(JSON.parse(await readFile(ledgerPath,'utf8')).pending,undefined,'a legacy transaction with a matching unchanged document is recovered on the next product read')
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),lastNative)

  const transactionId='12345678-1234-1234-1234-123456789abc'
  const currentLedger=JSON.parse(await readFile(ledgerPath,'utf8'))
  const committed={...currentLedger,entries:currentLedger.entries.map((entry:any)=>({...entry,featureId:'recovered'}))}
  const transactionPath=`${ledgerPath}.${transactionId}.txn`
  await writeFile(transactionPath,JSON.stringify(committed))
  const committedNative=lastNative+'# transaction committed\n'
  await writeFile(ledgerPath,JSON.stringify({...currentLedger,pending:{before:unchangedDigest,after:hookDigest(committedNative),transactionId}}))
  await writeFile(join(configRoot,'hooks/hooks.yaml'),committedNative)
  assert.equal((await call('fixture-business','hooks.list')).registrations[0].featureId,'recovered')
  assert.equal(JSON.parse(await readFile(ledgerPath,'utf8')).pending,undefined,'a journaled transaction completes from its durable ledger image')
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),committedNative,'the native document already committed and remains untouched')
  await assert.rejects(readFile(transactionPath),/ENOENT/)

 } finally {await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})

caseTest('hook-management capability matrix keeps unsupported writes unavailable and inspects code Hooks without loading them', {category:'unit',reason:'The real hook-management business entry runs in a formal Worker and reads Codex/OpenCode/Pi sources as text; no real installation or user extension is executed.',timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-hook-tools-')),ctx=new Context(),telemetry=setupTelemetry({serviceName:'hook-tools-fixture',emit:()=>{}});telemetry.provide(ctx)
 const roots=Object.fromEntries(['codex','opencode','pi'].map(tool=>[tool,join(root,tool+'-config')]))
 for(const tool of ['codex','opencode','pi']) await mkdir(roots[tool])
 await writeFile(join(roots.codex,'hooks.json'),JSON.stringify([{key:'fixture-key',eventName:'SessionStart',handlerType:'command',command:'echo fixture',trustStatus:'untrusted',enabled:true,isManaged:false}]))
 await mkdir(join(roots.opencode,'plugins'));await writeFile(join(roots.opencode,'plugins/fixture.ts'),'throw Error("must not load");export const fixture={"tool.execute.before": handler}')
 await mkdir(join(roots.pi,'extensions'));await writeFile(join(roots.pi,'extensions/fixture.ts'),'throw Error("must not load");pi.on("tool_call",handler)')
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'state','inventory.json')),createPluginIsolationObservation,5000)
 try {
  await host.restore()
  for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi']) {
   const adpDir=join(root,'sources',id);await mkdir(adpDir,{recursive:true})
   const adpManifest:FeatureBundleManifest={id,version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{implements:[{point:'agent.adapter',version:1,id:id.replace('agent-adapter-','')}]}}
   await writeFile(join(adpDir,'business.mjs'),`export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:()=>({})})`);await writeFile(join(adpDir,'contract.mjs'),'export {}');await writeFile(join(adpDir,'manifest.json'),JSON.stringify(adpManifest));await host.apply(adpManifest,adpDir)
  }
  const built=await build({entryPoints:['business/foundation/hook-management/src/client/index.ts'],bundle:true,format:'esm',platform:'node',mainFields:['module','main'],write:false,define:{BUNDLE_VERSION:'"1.0.0"'},banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}})
  const manager:FeatureBundleManifest={id:'hook-management',version:'1.0.0',hostApi:'5',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'platform',id:'agent-management'},extensions:{defines:[{point:'agent.hook-writer',version:1}],consumes:[{point:'agent.adapter',version:1}]},peerActions:[...nativeHookPeerActions]}
  const dir=join(root,'sources',manager.id);await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'business.mjs'),built.outputFiles![0].text);await writeFile(join(dir,'contract.mjs'),'export {}');await writeFile(join(dir,'manifest.json'),JSON.stringify(manager));await host.apply(manager,dir)
  for(const tool of ['codex','opencode','pi'] as const) {
   const target:NativeHookTarget={tool,entry:join(root,tool),target:join(root,tool),configRoot:roots[tool],version:tool==='codex'?'0.160.1':tool==='opencode'?'2.0.9':'0.85.1'}
   const capabilities=await host.call(manager.id,{action:'hooks.capabilities',target}) as {capabilities:{operations:{list:boolean;register:boolean};reason:string}}
   assert.equal(capabilities.capabilities.operations.list,true);assert.equal(capabilities.capabilities.operations.register,false);assert.ok(capabilities.capabilities.reason)
   const listed=await host.call(manager.id,{action:'hooks.list',target}) as {native:Array<{event:string;trust?:string}>,registrations:unknown[]}
   assert.equal(listed.native.length,1);assert.deepEqual(listed.registrations,[])
   if(tool==='codex') assert.equal(listed.native[0].trust,'untrusted')
   await assert.rejects(host.call(manager.id,{action:'hooks.register',target,registrationId:'unsupported',definition:{event:'native'},delivery:{action:'fixture.hook-event'}}),/暂不|尚未验证/)
  }
 } finally {
  await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})
 }
})

caseTest('the iCode editor reads and saves raw native content through the adapter provider', {category:'unit',reason:'The caller-less editor path must read and commit the raw document via the provider while the ownership ledger, CAS and the adapter binding fence stay unchanged.',timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-hook-editor-')),ctx=new Context()
 const telemetry=setupTelemetry({serviceName:'hook-editor-fixture',emit:()=>{}});telemetry.provide(ctx)
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'state','inventory.json')),createPluginIsolationObservation,5000)
 const entry=join(root,'icode'),configRoot=join(root,'config')
 await writeFile(entry,'fixture installation');await mkdir(configRoot);await mkdir(join(configRoot,'hooks'))
 const original='# keep this comment\nversion: 1\nhooks: []\n'
 await writeFile(join(configRoot,'hooks/hooks.yaml'),original)
 const target={tool:'chrys' as const,entry,target:await realpath(entry),configRoot,version:'0.28.0'}
 const apply=async(manifest:FeatureBundleManifest,code:string)=>{
  const directory=join(root,'sources',manifest.id);await mkdir(directory,{recursive:true});await writeFile(join(directory,'business.mjs'),code);await writeFile(join(directory,'contract.mjs'),'export {}');await writeFile(join(directory,'manifest.json'),JSON.stringify(manifest));await host.apply(manifest,directory)
 }
 try {
  await host.restore()
  await apply({id:'agent-adapter-icode',version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{implements:[{point:'agent.adapter',version:1,id:'chrys'},{point:'agent.hook-writer',version:1,id:'chrys'}]}},await chrysHookProviderBundle(target))
  const built=await build({entryPoints:['business/foundation/hook-management/src/client/index.ts'],bundle:true,format:'esm',platform:'node',mainFields:['module','main'],write:false,define:{BUNDLE_VERSION:'"1.0.0"'},banner:{js:"import {createRequire} from 'node:module';const require=createRequire(import.meta.url);"}})
  const manager:FeatureBundleManifest={id:'hook-management',version:'1.0.0',hostApi:'5',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'agent-management'},extensions:{defines:[{point:'agent.hook-writer',version:1}],consumes:[{point:'agent.adapter',version:1}]},peerActions:[...nativeHookPeerActions]}
  await apply(manager,built.outputFiles![0].text)
  const editor=(input:Record<string,unknown>)=>host.call(manager.id,input) as Promise<any>
  const read=await editor({action:'hook.native.read',target,key:'hooks.yaml'})
  assert.equal(read.writable,true);assert.equal(read.content,original);assert.deepEqual(read.entries,[])
  const next='# keep this comment\nversion: 1\nhooks:\n  - id: user-hook\n    event: session_end\n    run: {type: command, argv: [echo, user]}\n'
  const saved=await editor({action:'hook.native.save',target,key:'hooks.yaml',content:next,expectedRevision:read.revision})
  assert.equal(saved.content,next);assert.equal(saved.entries.length,1);assert.equal(saved.entries[0].id,'user-hook')
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),next)
  assert.ok(saved.content.includes('keep this comment'))
  await assert.rejects(editor({action:'hook.native.save',target,key:'hooks.yaml',content:next,expectedRevision:read.revision}),/revision conflict/)
  await assert.rejects(editor({action:'hook.native.save',target,key:'hooks.yaml',content:'hooks: [broken',expectedRevision:saved.revision}))
  assert.equal(await readFile(join(configRoot,'hooks/hooks.yaml'),'utf8'),next)
  const removed=await editor({action:'hook.native.remove',target,key:'hooks.yaml',expectedRevision:saved.revision})
  assert.equal(removed.revision,hookDigest(undefined))
  await assert.rejects(readFile(join(configRoot,'hooks/hooks.yaml')))
 } finally {await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})

caseTest('a native Hook definition that carries a host-derived id is rejected by owned-hooks', {category:'unit',reason:'The native id is generated from the owner and the stable registration id; a definition that supplies id is rejected before any native file or ledger write.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-hook-definition-id-'))
  try {
    const target:NativeHookTarget={tool:'chrys',entry:'/fixture/icode',target:'/fixture/icode',configRoot:join(root,'config'),version:'0.28.0'}
    const file:NativeHookFile={path:join(root,'config','hooks','hooks.json'),content:undefined,entries:()=>[],patch:()=>''}
    await assert.rejects(ownedHooks({action:'hooks.register',target,registrationId:'with-id',definition:{id:'forged',event:'session_start',run:{type:'command',argv:['echo']}}},join(root,'data'),file,{componentId:'fixture-business'}),/host-derived/)
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('re-registering an existing Hook with a different definition is a conflict, not an update', {category:'unit',reason:'A repeated register for the same native id only succeeds when the native definition is unchanged; a different definition is rejected so the owner must use hooks.update with the current revision.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-hook-redefine-'))
  try {
    const target:NativeHookTarget={tool:'chrys',entry:'/fixture/icode',target:'/fixture/icode',configRoot:join(root,'config'),version:'0.28.0'}
    const hookPath=join(root,'config','hooks','hooks.json')
    await mkdir(join(root,'config','hooks'),{recursive:true})
    const readEntries=(content:string|undefined)=>content===undefined?[]:JSON.parse(content) as Array<{id:string;definition:Record<string,unknown>}>
    const patchEntry:NativeHookFile['patch']=(content,id,definition)=>{const list=readEntries(content).filter(item=>item.id!==id);if(definition)list.push({id,definition});return JSON.stringify(list)}
    const codec=(content:string|undefined):NativeHookFile=>({path:hookPath,content,entries:readEntries,patch:patchEntry})
    const caller={componentId:'fixture-business'},launcher={root,profile:'prod' as const,commandPath:join(root,'bin','icode-teams'),invocation:{command:process.execPath,args:[]}}
    const first={event:'session_start'},delivery={action:'fixture-business.hook-event'}
    const registered=await ownedHooks({action:'hooks.register',target,registrationId:'example',definition:first,delivery},join(root,'data'),codec(undefined),caller,undefined,launcher)
    const content=await readFile(hookPath,'utf8')
    await assert.rejects(ownedHooks({action:'hooks.register',target,registrationId:'example',definition:{event:'session_end'},delivery},join(root,'data'),codec(content),caller,undefined,launcher),/different native definition/)
    assert.equal(await readFile(hookPath,'utf8'),content)
    assert.equal(registered.revision,hookDigest(content))
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('inspection is read-only and explicit owner repair restores managed Hook projections', {category:'unit',reason:'Inspection leaves native bytes unchanged; only an explicit owner-scoped repair restores a missing or drifted projection. Duplicate IDs and codec failures remain explicit, and sibling ownership is preserved.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-hook-reconcile-'))
  try {
    const dataDir=join(root,'data'),target:NativeHookTarget={tool:'chrys',entry:'/fixture/icode',target:'/fixture/icode',configRoot:join(root,'config'),version:'0.28.0'}
    const hookPath=join(root,'config','hooks','hooks.json')
    await mkdir(join(root,'config','hooks'),{recursive:true})
    const caller={componentId:'fixture-business'},nativeId='teams.fixture-business.example'
    const launcher={root,profile:'prod' as const,commandPath:join(root,'bin','icode-teams'),invocation:{command:process.execPath,args:[]}}
    const intent={event:'session_start'},delivery={action:'fixture-business.hook-event'}
    const definition=composedNativeHookDefinition(target,intent,launcher,nativeId,'delivery','session_start')
    const readEntries=(content:string|undefined)=>content===undefined?[]:JSON.parse(content) as Array<{id:string;definition:Record<string,unknown>}>
    const patchEntry:NativeHookFile['patch']=async(content,id,next)=>{const list=readEntries(content).filter(item=>item.id!==id);if(next)list.push({id,definition:next});return JSON.stringify(list)}
    const codec=(content:string|undefined,patch:NativeHookFile['patch']=patchEntry):NativeHookFile=>({path:hookPath,content,entries:readEntries,patch})
    const current=async():Promise<string|undefined>=>readFile(hookPath,'utf8').then(text=>text,()=>undefined)
    const list=async(patch?:NativeHookFile['patch'])=>await ownedHooks({action:'hooks.list',target},dataDir,codec(await current(),patch)) as {registrations:Array<{nativeId:string;state:string;conflict?:string}>;revision:string;repaired:boolean}
    await ownedHooks({action:'hooks.register',target,registrationId:'example',definition:intent,delivery},dataDir,codec(undefined),caller,undefined,launcher)
    assert.deepEqual(readEntries(await current()).map(entry=>entry.id),[nativeId])
    await writeFile(hookPath,JSON.stringify([]))
    const missing=await list()
    assert.equal(missing.registrations[0].state,'missing')
    assert.equal(await current(),'[]')
    const restored=await ownedHooks({action:'hooks.repair',target,expectedRevision:missing.revision},dataDir,codec(await current()),caller)
    assert.ok('repaired' in restored)
    assert.equal(restored.repaired,true)
    assert.equal(restored.registrations[0].state,'configured')
    assert.equal(restored.revision,hookDigest(await current()))
    assert.deepEqual(readEntries(await current()),[{id:nativeId,definition}])
    assert.equal((await list()).repaired,false)
    await writeFile(hookPath,JSON.stringify([{id:nativeId,definition:{...definition,event:'session_end'}}]))
    const drifted=await list()
    assert.equal(drifted.registrations[0].state,'drifted')
    await ownedHooks({action:'hooks.repair',target,expectedRevision:drifted.revision},dataDir,codec(await current()),caller)
    assert.deepEqual(readEntries(await current())[0]!.definition,definition)
    const duplicate=JSON.stringify([{id:nativeId,definition},{id:nativeId,definition}])
    await writeFile(hookPath,duplicate)
    const conflicted=await list()
    assert.equal(conflicted.repaired,false)
    assert.equal(conflicted.registrations[0].state,'conflict')
    assert.match(conflicted.registrations[0].conflict!,/duplicated/)
    assert.equal(await current(),duplicate)
    await writeFile(hookPath,JSON.stringify([]))
    const refusing:NativeHookFile['patch']=async(content,id,next)=>{if(id===nativeId)throw new Error('fixture codec refused the edit');return await patchEntry(content,id,next)}
    const refused=await list(refusing)
    assert.equal(refused.repaired,false)
    assert.equal(refused.registrations[0].state,'missing')
    await assert.rejects(ownedHooks({action:'hooks.repair',target,expectedRevision:refused.revision},dataDir,codec(await current(),refusing),caller),/refused the edit/)
    const noOp:NativeHookFile['patch']=async content=>content??'[]'
    await assert.rejects(ownedHooks({action:'hooks.repair',target,expectedRevision:refused.revision},dataDir,codec(await current(),noOp),caller),/repair could not be verified/)
    assert.equal(await current(),'[]')
    await ownedHooks({action:'hooks.remove',target,registrationId:'example',expectedRevision:(await list(refusing)).revision},dataDir,codec('[]'),caller)
    assert.equal(await current(),'[]')
    assert.deepEqual((await list()).registrations,[])
    const again=await ownedHooks({action:'hooks.register',target,registrationId:'example',definition:intent,delivery},dataDir,codec(await current()),caller,undefined,launcher)
    assert.ok('registration' in again)
    assert.equal(again.registration!.state,'configured')
    await ownedHooks({action:'hooks.register',target,registrationId:'sibling',definition:intent,delivery},dataDir,codec(await current()),{componentId:'fixture-manager'},undefined,launcher)
    assert.equal(readEntries(await current()).length,2)
    await writeFile(hookPath,JSON.stringify([]))
    const repopulated=await ownedHooks({action:'hooks.register',target,registrationId:'example',definition:intent,delivery},dataDir,codec(await current()),caller,undefined,launcher)
    assert.ok('registration' in repopulated)
    assert.equal(repopulated.registration!.state,'configured')
    assert.deepEqual(readEntries(await current()).map(entry=>entry.id),[nativeId])
    assert.equal((await list()).registrations.find(entry=>entry.nativeId==='teams.fixture-manager.sibling')!.state,'missing')
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('hook-management detects unaccounted teams.* orphan entries and removes only the confirmed orphan with CAS and backup', {
  category: 'unit',
  reason: 'Breaks the collision deadlock without silent overwrite: hooks.check and hook.native.read detect unaccounted teams.<scope>.* entries, hook.orphan.remove rejects stale revisions, user custom hooks, actively owned hooks, and business-plugin callers, backs up the native file, removes only the orphan entry, and lets the owning plugin re-register cleanly.',
  timeout: 60000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-orphan-cleanup-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'hook-orphan-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation: { command: process.execPath, args: [] } })
  const entry = join(root, 'icode')
  const configRoot = join(root, 'config')
  await writeFile(entry, 'fixture installation')
  await mkdir(join(configRoot, 'hooks'), { recursive: true })
  const hooksFile = join(configRoot, 'hooks', 'hooks.yaml')
  const initialContent = [
    '# keep user header',
    'version: 1',
    'hooks:',
    '  - id: user-custom-hook',
    '    event: session_end',
    '    run: {type: command, argv: [echo, custom]}',
    '  - id: teams.fixture-business.stuck',
    '    event: session_start',
    '    run: {type: command, argv: [foreign-command, stale]}',
    '',
  ].join('\n')
  await writeFile(hooksFile, initialContent)
  const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code); await writeFile(join(directory, 'contract.mjs'), 'export {}')
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)); await host.apply(manifest, directory)
  }
  try {
    await host.restore()
    await apply({ id: 'agent-adapter-icode', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, await chrysHookProviderBundle(target))
    const built = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    const manager: FeatureBundleManifest = { id: 'hook-management', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'agent-management' }, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, peerActions: [...nativeHookPeerActions] }
    await apply(manager, built.outputFiles![0].text)
    await apply({
      id: 'fixture-business', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'fixture-business-scope' },
      dependencies: [{ componentId: manager.id, range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookActions] }],
    }, `export const version='1.0.0';export default ctx=>ctx.provide('fixture-business',{version,health:()=>true,call:(input,call)=>call('hook-management',input)})`)

    const definition = { event: 'session_start', enabled: true }
    const delivery = { action: 'fixture-business.hook-event' }
    await host.call('fixture-business', { action: 'hooks.register', target, registrationId: 'owned-entry', definition, delivery })

    await assert.rejects(
      host.call('fixture-business', { action: 'hooks.register', target, registrationId: 'stuck', definition, delivery }),
      new RegExp(`hooks\\.yaml.*同名条目 teams\\.fixture-business\\.stuck.*未覆盖.*备份配置`),
    )

    const checked = await host.call('hook-management', { action: 'hooks.check' }) as {
      healthy: boolean
      orphans: Array<{ nativeId: string; claimedOwner: string; registrationId: string; source: string; key: string; revision: string; writable: boolean }>
    }
    assert.equal(checked.healthy, false)
    assert.equal(checked.orphans.length, 1)
    const orphan = checked.orphans[0]!
    assert.equal(orphan.nativeId, 'teams.fixture-business.stuck')
    assert.equal(orphan.claimedOwner, 'fixture-business')
    assert.equal(orphan.registrationId, 'stuck')
    assert.equal(orphan.source, hooksFile)
    assert.equal(orphan.key, 'hooks.yaml')
    assert.equal(orphan.writable, true)

    const nativeRead = await host.call('hook-management', { action: 'hook.native.read', target, key: 'hooks.yaml' }) as {
      orphans?: Array<{ nativeId: string; source: string }>
      diagnostics: string[]
    }
    assert.equal(nativeRead.orphans?.length, 1)
    assert.equal(nativeRead.orphans?.[0]?.nativeId, 'teams.fixture-business.stuck')
    assert.ok(nativeRead.diagnostics.some(line => line.includes('teams.fixture-business.stuck')))

    await assert.rejects(
      host.call('hook-management', { action: 'hook.orphan.remove', target, key: 'hooks.yaml', nativeId: 'user-custom-hook', expectedRevision: orphan.revision }),
      /teams\.<owner>\.<id>/,
    )
    await assert.rejects(
      host.call('hook-management', { action: 'hook.orphan.remove', target, key: 'hooks.yaml', nativeId: 'teams.fixture-business.owned-entry', expectedRevision: orphan.revision }),
      /belongs to fixture-business/,
    )
    await assert.rejects(
      host.call('hook-management', { action: 'hook.orphan.remove', target, key: 'hooks.yaml', nativeId: orphan.nativeId, expectedRevision: '0'.repeat(64) }),
      /revision conflict/,
    )
    await assert.rejects(
      host.call('fixture-business', { action: 'hook.orphan.remove', target, key: 'hooks.yaml', nativeId: orphan.nativeId, expectedRevision: orphan.revision }),
      /outside its declared actions|ownership boundary|explicit diagnostic action/,
    )

    const beforeRemoveContent = await readFile(hooksFile, 'utf8')
    const removed = await host.call('hook-management', {
      action: 'hook.orphan.remove',
      target,
      key: orphan.key,
      nativeId: orphan.nativeId,
      expectedRevision: orphan.revision,
    }) as { removed: string; source: string; backupPath: string; revision: string }
    assert.equal(removed.removed, 'teams.fixture-business.stuck')
    assert.equal(removed.source, hooksFile)
    assert.equal(await readFile(removed.backupPath, 'utf8'), beforeRemoveContent, 'backup file must retain exact pre-removal bytes')

    const afterRemoveContent = await readFile(hooksFile, 'utf8')
    assert.equal(removed.revision, hookDigest(afterRemoveContent))
    const remainingIds = parseIcodeHooks(afterRemoveContent, 'yaml').hooks.map(item => item.id)
    assert.deepEqual(remainingIds, ['user-custom-hook', 'teams.fixture-business.owned-entry'])
    assert.ok(afterRemoveContent.includes('keep user header'))

    const checkedAfter = await host.call('hook-management', { action: 'hooks.check' }) as { healthy: boolean; orphans: unknown[] }
    assert.equal(checkedAfter.healthy, true)
    assert.deepEqual(checkedAfter.orphans, [])

    const registered = await host.call('fixture-business', { action: 'hooks.register', target, registrationId: 'stuck', definition, delivery }) as { registration: { state: string } }
    assert.equal(registered.registration.state, 'configured')
  } finally {
    await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true })
  }
})

caseTest('delivery groups fence the whole revision and recover all members together', {
  category: 'unit',
  reason: 'Checks the owner-only delivery envelope, duplicate and foreign ids, failed staging, stale confirmation, unrelated entries and deterministic interrupted commit recovery.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hooks-batch-'))
  try {
    const owner = { componentId: 'example' }
    const launcher = { root, profile: 'test' as const, commandPath: process.execPath, invocation: { command: process.execPath, args: ['--test'] } }
    const dataDir = join(root, 'data')
    const target: NativeHookTarget = { tool: 'chrys', entry: process.execPath, target: process.execPath, configRoot: root, version: '1' }
    const path = join(root, 'hooks.json')
    const user = { id: 'user', definition: { event: 'session_end' } }
    const original = JSON.stringify([user])
    await writeFile(path, original)
    const deliveryGroup = (endMode: 'fire_and_forget' | 'async') => ['session_start', 'after_turn', 'session_end'].map(event => ({
      registrationId: event.replace('_', '-'),
      definition: {
        event, description: event,
        ...(event === 'session_end' ? { execution: { mode: endMode, delivery: 'durable', timeout_seconds: 8, on_error: 'warn' } } : {}),
      },
      delivery: { action: 'example.receive' },
    }))
    const deliveries = deliveryGroup('fire_and_forget')
    const plan = { action: 'hooks.plan-deliveries', target, deliveries }
    assert.throws(() => checkedNativeHookRequest({ ...plan, owner: 'forged' }), /ownership/)
    assert.throws(() => checkedNativeHookRequest({ ...plan, deliveries: [deliveries[0], deliveries[0]] }), /Duplicated/)
    assert.throws(() => checkedNativeHookRequest({ ...plan, deliveries: [{ ...deliveries[0], handler: {} }] }), /Invalid/)
    assert.throws(() => checkedNativeHookRequest({ ...plan, action: 'hooks.commit-deliveries' }), /revision/)
    const entries = (content: string) => JSON.parse(content) as ReturnType<NativeHookFile['entries']>
    const patch: NativeHookFile['patch'] = (content, id, definition) => {
      const previous = entries(content!).filter(item => item.id !== id)
      return JSON.stringify([...previous, { id, definition }])
    }
    const call = async (request: unknown, edit = patch) => ownedHooks(checkedNativeHookRequest(request), dataDir, {
      path, content: await readFile(path, 'utf8'), entries, patch: edit,
    }, owner, undefined, launcher)
    const observed = await call(plan)
    const commit = { ...plan, action: 'hooks.commit-deliveries', expectedRevision: observed.revision }
    const fileList = () => readdir(join(dataDir, 'hook-ownership'))
    await assert.rejects(call(commit, (content, id, definition) => {
      if (id.endsWith('.after-turn')) throw new Error('codec failure')
      return patch(content, id, definition)
    }), /codec failure/)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.deepEqual(await fileList(), [])
    await assert.rejects(call(commit, content => content!), /projection/)
    await assert.rejects(ownedHooks(checkedNativeHookRequest(commit), dataDir, {
      path, content: original, entries, patch, assertHeld() { throw new Error('native lock lost') },
    }, owner, undefined, launcher), /native lock lost/)
    assert.equal(await readFile(path, 'utf8'), original)
    assert.deepEqual(await fileList(), [])
    await writeFile(path, original + ' ')
    await assert.rejects(call(commit), /revision conflict/)
    assert.deepEqual(await fileList(), [])
    const installed = await call({ ...commit, expectedRevision: (await call(plan)).revision })
    assert.ok('registered' in installed)
    assert.deepEqual(installed.registered, deliveries.map(item => item.registrationId))
    const beforeUpgrade = entries(await readFile(path, 'utf8'))
    const upgrade = { ...plan, deliveries: deliveryGroup('async') }
    const preview = await call(upgrade)
    assert.ok('conflicts' in preview)
    assert.deepEqual(preview.conflicts, [])
    const upgraded = await call({ ...upgrade, action: 'hooks.commit-deliveries', expectedRevision: preview.revision })
    assert.ok('registered' in upgraded)
    assert.deepEqual(upgraded.registered, installed.registered)
    const final = await readFile(path, 'utf8')
    const configured = entries(final)
    assert.deepEqual(configured, beforeUpgrade.map(item => item.id === 'teams.example.session-end'
      ? { ...item, definition: { ...item.definition, execution: { mode: 'async', delivery: 'durable', timeout_seconds: 8, on_error: 'warn' } } }
      : item))
    await call({ ...upgrade, action: 'hooks.commit-deliveries', expectedRevision: (await call(upgrade)).revision },
      () => { throw new Error('the upgraded group must not require another native write') })
    assert.equal(await readFile(path, 'utf8'), final)
    assert.deepEqual(configured[0], user)
    const ledgerPath = join(dataDir, 'hook-ownership', (await fileList())[0])
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'))
    assert.equal(ledger.entries.length, 3)
    const recoveryPath = ledgerPath + '.12345678-1234-1234-1234-123456789abc.txn'
    for (const wroteNative of [false, true]) {
      await writeFile(recoveryPath, JSON.stringify(ledger))
      await writeFile(ledgerPath, JSON.stringify({ ...ledger, entries: [], pending: {
        before: hookDigest(original), after: hookDigest(final), transactionId: '12345678-1234-1234-1234-123456789abc',
      } }))
      await writeFile(path, wroteNative ? final : original)
      const list = await call({ action: 'hooks.list', target })
      assert.ok('registrations' in list)
      assert.equal(list.registrations?.length, wroteNative ? 3 : 0)
      assert.equal((await fileList()).length, 1)
    }
    const stale = await call(plan)
    await writeFile(ledgerPath, JSON.stringify({ ...ledger, entries: ledger.entries.slice(0, 2) }))
    await assert.rejects(call({ ...commit, expectedRevision: stale.revision }), /revision conflict/)
    await writeFile(path, JSON.stringify([...configured, configured[2]]))
    const duplicate = await call(plan)
    assert.ok('conflicts' in duplicate)
    assert.equal(duplicate.conflicts?.[0].reason, 'duplicate')
    await assert.rejects(call({ ...commit, expectedRevision: duplicate.revision, confirmed: true }), /unresolved/)
    await writeFile(path, final)
    const foreign = { ...ledger, entries: ledger.entries.map((entry: object) => ({ ...entry, owner: 'different-owner' })) }
    await writeFile(ledgerPath, JSON.stringify(foreign))
    const blocked = await call(plan)
    assert.ok('conflicts' in blocked)
    assert.deepEqual(blocked.conflicts?.map(item => item.reason), ['foreign', 'foreign', 'foreign'])
    await assert.rejects(call({ ...commit, expectedRevision: blocked.revision, confirmed: true }), /unresolved/)
    assert.equal(await readFile(path, 'utf8'), final)
    assert.deepEqual(JSON.parse(await readFile(ledgerPath, 'utf8')), foreign)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
