// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import { checkPluginCall } from '../../../../shared/plugin-validation/runtime-policy.js'
import { checkedPeerActions, checkedDependencyDeclarations, checkedDispatchActions } from '../../../../shared/plugin-validation/declarations.js'

caseTest('peer operation declarations accept sixty-four exact names and retain bounded admission', {category:'unit',reason:'Agent management exports 35 required exact operations; the generic manifest bound must admit the installed contract without accepting wildcards, duplicates or unbounded lists.'},()=>{
 const actions=Array.from({length:64},(_,index)=>`sample.operation-${index}`)
 assert.deepEqual(checkedPeerActions(actions),actions)
 assert.deepEqual(checkedDependencyDeclarations([{componentId:'target',range:'>=1.0.0 <2.0.0-0',actions}],'caller')[0]!.actions,actions)
 for(const invalid of [[],[...actions,'sample.overflow'],[...actions.slice(0,-1),actions[0]],['sample.*'],['Sample.read'],['a'.repeat(129)],[42],null])assert.throws(()=>checkedPeerActions(invalid),/exact/)
 assert.throws(()=>checkedDispatchActions(actions.slice(0,33)),/exact/)
 const caller={id:'caller',pluginScope:{layer:'business' as const,id:'first'},dependencies:[{componentId:'target',range:'>=1.0.0 <2.0.0-0',actions}]}
 const target={id:'target',version:'1.0.0',pluginScope:{layer:'business' as const,id:'second'},peerActions:actions}
 checkPluginCall(caller,'target',target,{action:actions[63]})
 assert.throws(()=>checkPluginCall(caller,'target',target,{action:'sample.unlisted'}),/ownership boundary/)
})

caseTest('exact peer operations preserve ownership scopes and reject wildcard or one-sided permissions', {category:'unit',reason:'Generic peer permissions are an explicit operation-level exception; original platform/business boundaries remain enforced.'},()=>{
 const target={id:'target',version:'1.0.0',pluginScope:{layer:'business' as const,id:'second'},peerActions:['sample.read']}
 const caller={id:'caller',pluginScope:{layer:'business' as const,id:'first'},dependencies:[{componentId:'target',range:'>=1.0.0 <2.0.0-0',actions:['sample.read']}]}
 checkPluginCall(caller,'target',target,{action:'sample.read'})
 assert.throws(()=>checkPluginCall(caller,'target',target,{action:'sample.write'}),/ownership boundary/)
 assert.throws(()=>checkPluginCall(caller,'target',target,{action:undefined}),/ownership boundary/)
 assert.throws(()=>checkPluginCall({...caller,pluginScope:{layer:'platform',id:'first'}},'target',target,{action:'sample.read'}),/ownership boundary/)
 assert.throws(()=>checkPluginCall({...caller,dependencies:[{componentId:'target',range:'>=1.0.0 <2.0.0-0'}]},'target',target,{action:'sample.read'}),/ownership boundary/)
 assert.throws(()=>checkPluginCall(caller,'target',{...target,peerActions:undefined},{action:'sample.read'}),/ownership boundary/)
 assert.throws(()=>checkedPeerActions(['sample.*']),/exact/)
 assert.throws(()=>checkedDependencyDeclarations([{...caller.dependencies[0],actions:['sample.read','sample.read']}],'caller'),/exact/)
})
caseTest('formal client Workers append immediate caller identity for APIs 4 5 and 6 without trusting input or headers', {category:'unit',reason:'Real host installation and Worker dispatch verify peer and entry identities across all supported client call argument layouts.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-peer-caller-')),ctx=new Context(),telemetry=setupTelemetry({serviceName:'peer-caller',emit:()=>{}});telemetry.provide(ctx)
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'inventory.json')),createPluginIsolationObservation,5000)
 const install=async(manifest:FeatureBundleManifest,code:string)=>{
  const dir=join(root,'sources',manifest.id);await mkdir(dir,{recursive:true});await writeFile(join(dir,'business.mjs'),code);await writeFile(join(dir,'contract.mjs'),'export {}');await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest));await host.apply(manifest,dir)
 }
 try {
  await host.restore()
  for(const api of ['4','5','6']) {
   const id='provider-'+api
   await install({id,version:'1.0.0',hostApi:api,sourceKind:'teams',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'provider-scope'},peerActions:['sample.read']},`export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:(input,${api==='6'?'browser,call,caller':'call,caller'})=>({caller:caller?.componentId??null,input:input.caller,callAvailable:typeof call==='function'})})`)
  }
  await install({id:'fixture-caller',version:'1.0.0',hostApi:'4',business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'consumer-scope'},dependencies:['4','5','6'].map(api=>({componentId:'provider-'+api,range:'>=1.0.0 <2.0.0-0',actions:['sample.read']}))},"export const version='1.0.0';export default ctx=>ctx.provide('fixture-caller',{version,health:()=>true,call:(input,call)=>call(input.target,{action:input.action,caller:'forged-input'})})")
  for(const api of ['4','5','6']) {
   assert.deepEqual(await host.call('fixture-caller',{target:'provider-'+api,action:'sample.read'}),{caller:'fixture-caller',input:'forged-input',callAvailable:true})
   const direct=await host.call('provider-'+api,{action:'sample.read',caller:'forged-input'}) as {caller:unknown}
   assert.equal(direct.caller,null)
  }
  for(const api of ['2','3']) {
   const id='legacy-'+api
   await install({id,version:'1.0.0',hostApi:api,business:'business.mjs',contract:'contract.mjs',pluginScope:{layer:'business',id:'legacy-scope'}},`export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:function(){return {count:arguments.length,second:arguments[1]===undefined}}})`)
   assert.deepEqual(await host.call(id,{}),{count:2,second:true})
  }
  await assert.rejects(host.call('fixture-caller',{target:'provider-4',action:'sample.write'}),/ownership boundary/)
 } finally {await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})
