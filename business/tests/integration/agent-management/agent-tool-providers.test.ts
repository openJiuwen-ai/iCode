// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { fileAgentToolStateStore, isAgentAttached } from '../../../foundation/agent-management/src/client/provider-state.js'
import { fileWorkingDirectoryStore } from '../../../foundation/agent-management/src/client/working-directories.js'
import { caseTest, flowTest, checkpoint as assert, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { mkdtemp, writeFile, readFile, rm, mkdir, realpath, chmod, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommandAgentToolProvider } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import { resolvePiCommand } from '../../../domain/agent-adapter-pi/src/shared/pi-command.js'
import { launchCliTerminal, resolveCliEntry } from '@icode-teams/plugin-sdk/node/local-terminal'
import { packAgentAdapterOpenCode } from '../../../domain/agent-adapter-opencode/pack.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { managementBundles, writeAdapterArtifact } from './adapter-fixture.js'
const delay=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
async function waitFor(path:string){const deadline=Date.now()+5000;while(Date.now()<deadline){try{return await readFile(path,'utf8')}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;await delay(20)}}throw Error('Fixture process did not start')}
caseTest('Shared command probes distinguish missing tools, nonzero exits and independent healthy providers',{category:'unit',reason:'Injected execution validates isolated provider facts and error propagation without running user commands.'},async()=>{
 const healthy=new CommandAgentToolProvider({id:'opencode',name:'OpenCode',icon:'terminal',command:'fixture',capabilities:['agent.run'],execute:async()=>({stdout:'OpenCode 2.0.9',stderr:''})})
 const missing=new CommandAgentToolProvider({id:'pi',name:'Pi',icon:'terminal',command:'missing',capabilities:[],execute:async()=>{throw Object.assign(Error('missing'),{code:'ENOENT'})}})
 const broken=new CommandAgentToolProvider({id:'broken',name:'Broken',icon:'terminal',command:'broken',capabilities:[],execute:async()=>{throw Object.assign(Error('exit 7'),{code:7,stderr:'diagnostic failed'})}})
 const [good,absent,failed]=await Promise.all([healthy.probe(),missing.probe(),broken.probe()]);assert.equal(good.health,'healthy');assert.equal(good.version,'2.0.9');assert.equal(absent.health,'unavailable');assert.equal(absent.detected,false);assert.equal(failed.health,'critical');assert.equal(failed.detected,true);assert.equal(failed.lastError,'diagnostic failed')
})
caseTest('Version probe timeout kills its owned process and reports the configured limit',{category:'unit',reason:'Real isolated process verifies timeout termination rather than inferring cancellation from an error string.',timeout:10000,skip:process.platform==='win32'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-probe-timeout-'))
 try{const command=join(root,'slow');await writeFile(command,`#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(join(root,'pid'))},String(process.pid));setInterval(()=>{},1000);`,{mode:0o700});const provider=new CommandAgentToolProvider({id:'slow',name:'Slow',icon:'terminal',command,timeoutMs:1000,capabilities:[]});const start=performance.now(),result=await provider.probe();assert.equal(result.health,'critical');assert.equal(result.lastError,'Version probe exceeded 1000 ms; its process was terminated');assert.ok(performance.now()-start<3000);const pid=Number(await readFile(join(root,'pid'),'utf8'));assert.throws(()=>process.kill(pid,0),/ESRCH|no such process/)}finally{await rm(root,{recursive:true,force:true})}
})
caseTest('CLI launch uses an escaped terminal invocation instead of executing Agent in Teams',{category:'unit',reason:'Real application-directory fixture and injected dispatcher verify discovery, refusal, separate arguments and escaped paths on every host.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-terminal-launch-'));try{const command=join(root,"agent's cli");await writeFile(command,'#!/bin/sh\nexit 0\n',{mode:0o700});await mkdir(join(root,'Terminal.app'));const calls:Array<{command:string;args:string[]}>=[];await launchCliTerminal({entry:await resolveCliEntry(command),args:["a'b"],cwd:root,dataDir:root,platform:'darwin',macApplicationDirectories:[root],dispatch:async(command,args)=>{calls.push({command,args})}});assert.equal(calls[0].command,'/usr/bin/osascript');assert.equal(calls[0].args[0],'-e');const launches=calls[0].args[1].split('\n').filter(line=>line.startsWith('do script '));assert.equal(launches.length,1);assert.match(launches[0],/^do script ".*"$/);assert.doesNotMatch(calls[0].args[1],/set agentTab|busy of|front window|selected tab/);const files=await readdir(join(root,'launch'));const script=await readFile(join(root,'launch',files[0]),'utf8');assert.match(script,/agent'\\''s cli/);assert.match(script,/'a'\\''b'/);assert.match(script,/cd '/);await assert.rejects(launchCliTerminal({entry:command,cwd:root,dataDir:root,platform:'darwin',macApplicationDirectories:[join(root,'absent-applications')],dispatch:async(command,args)=>{calls.push({command,args})}}),/Selected terminal is unavailable/);assert.equal(calls.length,1)}finally{await rm(root,{recursive:true,force:true})}
})
caseTest('owned terminal commands produce process receipts and failed dispatch never replays them', {category:'unit',reason:'Executes only the generated Unix command against a temporary fixture executable; no desktop application or user Agent is launched.',skip:process.platform==='win32'},async()=>{
 const {execFile}=await import('node:child_process')
 const root=await mkdtemp(join(tmpdir(),'teams-terminal-receipts-'))
 try{
  const entry=join(root,"agent's cli"),output=join(root,'output.json'),receipt=join(root,'receipt.json')
  await writeFile(entry,'#!'+process.execPath+'\nrequire("node:fs").writeFileSync(process.env.ICODE_TEST_TERMINAL_OUTPUT,JSON.stringify({args:process.argv.slice(2),cwd:process.cwd()}))\n',{mode:0o700})
  await mkdir(join(root,'Terminal.app'))
  const calls:Array<{command:string;args:string[]}>=[]
  const base={entry,args:["a'b"],cwd:root,dataDir:root,platform:'darwin' as const,macApplicationDirectories:[root],environment:{ICODE_TEST_TERMINAL_OUTPUT:output},receiptPath:receipt}
  await launchCliTerminal({...base,dispatch:async(command,args)=>{calls.push({command,args})}})
  assert.equal(calls.length,1);assert.equal(calls[0].command,'/usr/bin/osascript')
  const commands=calls[0].args[1].split('\n').filter(line=>line.startsWith('do script '))
  assert.equal(commands.length,1)
  const files=await readdir(join(root,'launch'));assert.equal(files.length,1)
  const script=join(root,'launch',files[0])
  assert.equal(JSON.parse(commands[0].slice('do script '.length)),"'"+script.replaceAll("'","'\\''")+"'")
  await assert.rejects(readFile(output),error=>(error as NodeJS.ErrnoException).code==='ENOENT')
  await assert.rejects(readFile(receipt),error=>(error as NodeJS.ErrnoException).code==='ENOENT')
  await new Promise<void>((resolve,reject)=>execFile(script,error=>error?reject(error):resolve()))
  assert.deepEqual(JSON.parse(await readFile(output,'utf8')),{args:["a'b"],cwd:await realpath(root)})
  const completed=JSON.parse(await readFile(receipt,'utf8'))
  assert.equal(completed.state,'exited');assert.equal(completed.exitCode,0);assert.ok(Number.isSafeInteger(completed.pid)&&completed.pid>0)
  let attempts=0
  const failedOutput=join(root,'failed-output.json'),failedReceipt=join(root,'failed-receipt.json')
  await assert.rejects(launchCliTerminal({...base,environment:{ICODE_TEST_TERMINAL_OUTPUT:failedOutput},receiptPath:failedReceipt,dispatch:async()=>{attempts++;throw Error('fixture dispatch failed')}}),/fixture dispatch failed/)
  assert.equal(attempts,1)
  assert.equal((await readdir(join(root,'launch'))).length,2)
  for(const file of [failedOutput,failedReceipt])await assert.rejects(readFile(file),error=>(error as NodeJS.ErrnoException).code==='ENOENT')
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('Pi command resolution preserves Node script arguments and validates explicit configuration',{category:'unit',reason:'Native invocation calculation retains script entry and arguments independently of plugin layout.'},()=>{
 const before={ICODE_PI_COMMAND:process.env.ICODE_PI_COMMAND,ICODE_PI_SCRIPT:process.env.ICODE_PI_SCRIPT};try{delete process.env.ICODE_PI_COMMAND;process.env.ICODE_PI_SCRIPT='/fixture/pi.js';assert.deepEqual(resolvePiCommand(),{command:process.execPath,args:['/fixture/pi.js']});process.env.ICODE_PI_COMMAND='/fixture/pi';assert.throws(()=>resolvePiCommand(),/not both/);delete process.env.ICODE_PI_SCRIPT;assert.deepEqual(resolvePiCommand(),{command:'/fixture/pi',args:[]})}finally{for(const[key,value]of Object.entries(before)){if(value===undefined)delete process.env[key];else process.env[key]=value}}
})
flowTest('Adapter worker replacement drains an active version process and registry never caches a stale service',{category:'business',timeout:30000,skip:process.platform==='win32'},async flow=>{
 const root=await mkdtemp(join(tmpdir(),'teams-adapter-drain-')),before=process.env.ICODE_OPENCODE_COMMAND,records:TelemetryRecord[]=[];let core:Awaited<ReturnType<typeof startCore>>|undefined
 try{
  const entry=join(root,'opencode');await writeFile(entry,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(join(root,'pid'))},String(process.pid));const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(join(root,'release'))})){clearInterval(timer);console.log('2.0.9')}},20);`,{mode:0o700});process.env.ICODE_OPENCODE_COMMAND=entry
  const artifact=await packAgentAdapterOpenCode('1.0.0',join(root,'old.json')),old=await writeAdapterArtifact(join(root,'old'),artifact)
  core=await startCore({credential:'drain',dataDir:join(root,'state'),daemonUrl:'http://127.0.0.1:1',initialBundles:[old],recordTelemetry:record=>records.push(record)})
  const request=async(path:string,input:unknown)=>{const headers:Record<string,string>={authorization:'Bearer drain','content-type':'application/json'};traceHeaders(headers);const r=await fetch(`http://127.0.0.1:${core!.port}${path}`,{method:'POST',headers,body:JSON.stringify(input)});return{status:r.status,body:await r.json()}}
  const registry=new AgentAdapterRegistry(['agent-adapter-opencode']),call=async(id:string,input:unknown)=>{const r=await request(`/api/bundles/${id}/call`,input);if(r.status!==200)throw Error(JSON.stringify(r.body));return r.body.result}
  await flow.precondition('native worker drain and replacement respect generic host ownership',async(check:Assertions)=>{
  check.equal((await registry.list(call))[0].name,'OpenCode')
  const probing=registry.invoke(call,'opencode',{action:'adapter.probe'});const pid=Number(await waitFor(join(root,'pid')));check.ok(pid>0)
  const replacement=await packAgentAdapterOpenCode('1.0.1',join(root,'new.json'));replacement.files['business.js']=replacement.files['business.js'].replaceAll('"OpenCode"','"Replacement OpenCode"');const next=await writeAdapterArtifact(join(root,'next'),replacement)
  let replaced=false;const replacing=request('/api/bundles/apply',next).then(result=>{replaced=true;return result});await delay(100)
  await flow.precondition('the host keeps the old worker alive until its current probe settles',(check:Assertions)=>{check.equal(replaced,false);check.doesNotThrow(()=>process.kill(pid,0))})
  await writeFile(join(root,'release'),'ready');check.equal((await probing as {provider:{health:string}}).provider.health,'healthy');check.equal((await replacing).status,200)
  check.equal((await registry.list(call))[0].name,'Replacement OpenCode')
  await observedOperation(flow,()=>records,{name:'plugin.disable',componentId:'agent-adapter-opencode',terminal:'ok',parentOperations:[{name:'core.local_api',componentId:'client-core'}]},async(check:Assertions)=>{check.equal((await request('/api/bundles/agent-adapter-opencode/disable',{})).status,200)})
  await check.rejects(registry.list(call),/disabled|unavailable|not|draining/i);check.throws(()=>process.kill(pid,0),/ESRCH|no such process/)

  })
 }finally{await core?.close();if(before===undefined)delete process.env.ICODE_OPENCODE_COMMAND;else process.env.ICODE_OPENCODE_COMMAND=before;await rm(root,{recursive:true,force:true})}
})
caseTest('Management removal persists across restart, preserves installations and rejects obsolete toggles', {category:'unit',reason:'Real packaged host verifies per-instance attachment persistence, exact reattachment and non-destructive removal without touching native installations.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-management-state-')),before=process.env.ICODE_OPENCODE_COMMAND;let core:Awaited<ReturnType<typeof startCore>>|undefined
 try{
  const entry=join(root,'opencode');await writeFile(entry,`#!${process.execPath}\nconsole.log('2.0.9')`,{mode:0o700});process.env.ICODE_OPENCODE_COMMAND=entry
  const dataDir=join(root,'state'),bundles=await managementBundles(join(root,'bundles')),managementData=join(dataDir,'plugins/agent-management/data')
  await mkdir(managementData,{recursive:true})
  const installations=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'].map(id=>({adapterId:'codex',installation:{id,kind:'cli',entry,target:entry,checkedAt:'2026-10-23T00:00:00Z',status:'ready'}}))
  const instancePath=join(managementData,'agent-instances.json');await writeFile(instancePath,JSON.stringify(installations));const original=await readFile(instancePath,'utf8')
  await installClientPlatformFixture(dataDir, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const start=()=>startCore({credential:'state',dataDir,daemonUrl:'http://127.0.0.1:1',initialBundles:bundles});core=await start()
  const request=async(input:unknown)=>{const r=await fetch(`http://127.0.0.1:${core!.port}/api/bundles/agent-management/call`,{method:'POST',headers:{authorization:'Bearer state','content-type':'application/json'},body:JSON.stringify(input)});const body=await r.json();if(r.status!==200)throw Error(JSON.stringify(body));return body.result}
  const adapter=(adapterId:string,command:unknown)=>request({action:'adapter.call',adapterId,command})
  const savedDirectories=await request({action:'working-directory.set',adapterId:'opencode',instanceId:'opencode',cwd:root})
  assert.deepEqual(savedDirectories.recentDirectories[JSON.stringify(['opencode','opencode'])],[root])
  await assert.rejects(request({action:'working-directory.set',adapterId:'unknown',instanceId:'native',cwd:root}),/not registered/)
  const first=installations[0].installation.id,second=installations[1].installation.id
  await Promise.all([adapter('opencode',{action:'attachment.remove',id:'opencode'}),adapter('codex',{action:'instance.remove',id:first}),adapter('codex',{action:'attachment.remove',id:second})])
  assert.equal(await readFile(instancePath,'utf8'),original)
  assert.equal(await readFile(entry,'utf8'),`#!${process.execPath}\nconsole.log('2.0.9')`)
  assert.deepEqual((await adapter('codex',{action:'instance.list'})).installations,[])
  await core.close();core=await start()
  assert.deepEqual(await adapter('opencode',{action:'attachment.list'}),{removed:['opencode'],legacyRemoved:false,attached:[]})
  assert.equal((await adapter('opencode',{action:'adapter.probe'})).provider.detected,true)
  assert.deepEqual((await adapter('codex',{action:'instance.list'})).installations,[])
  assert.equal((await request({action:'working-directory.list'})).directories[JSON.stringify(['opencode','opencode'])],root)
  assert.deepEqual((await request({action:'working-directory.list'})).recentDirectories[JSON.stringify(['opencode','opencode'])],[root])
  await assert.rejects(request({action:'terminal.launch',adapterId:'opencode',instanceId:'opencode',cwd:root}),/removed|移除/i)
  await assert.rejects(adapter('opencode',{action:'configuration.save'}),/removed|移除/i)
  await adapter('codex',{action:'attachment.add',id:first})
  assert.deepEqual((await adapter('codex',{action:'instance.list'})).installations,[installations[0].installation])
  assert.deepEqual((await adapter('codex',{action:'attachment.list'})).removed,[second])
  assert.equal(await readFile(instancePath,'utf8'),original)
  await assert.rejects(adapter('codex',{action:'attachment.add',id:'33333333-3333-4333-8333-333333333333'}),/managed|installation|found|discover/i)
  await adapter('opencode',{action:'attachment.add',id:'opencode'})
  assert.deepEqual((await adapter('opencode',{action:'attachment.list'})).removed,[])
  for(const action of ['enable','disable','instance-state.repair'])await assert.rejects(adapter('opencode',{action}),/removed|attachment|support|移除|不可清空/i)
  const statePath=join(managementData,'provider-state.json')
  for(const bad of ['{invalid',JSON.stringify({disabled:['../escape']}),JSON.stringify({disabled:3})]){
   await writeFile(statePath,bad);await assert.rejects(adapter('opencode',{action:'attachment.remove',id:'opencode'}));await assert.rejects(adapter('opencode',{action:'instance-state.repair'}));assert.equal(await readFile(statePath,'utf8'),bad)
  }
 }finally{await core?.close();if(before===undefined)delete process.env.ICODE_OPENCODE_COMMAND;else process.env.ICODE_OPENCODE_COMMAND=before;await rm(root,{recursive:true,force:true})}
})

caseTest('Attachment storage migrates legacy removals without reattaching siblings and preserves damaged records', {category:'unit',reason:'Real atomic storage verifies legacy opt-out migration, concurrent per-instance changes and failure preservation.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-attachment-store-')),file=join(root,'provider-state.json')
 try{
  const store=fileAgentToolStateStore(root)
  await writeFile(file,JSON.stringify({disabled:['chrys','codex']}))
  const legacy=await store.read('codex');assert.equal(isAgentAttached(legacy,'one'),false);assert.equal(isAgentAttached(legacy,'two'),false)
  await Promise.all([store.setAttached('codex','one',true),fileAgentToolStateStore(root).setAttached('opencode','opencode',false)])
  const next=await fileAgentToolStateStore(root).read('codex');assert.equal(isAgentAttached(next,'one'),true);assert.equal(isAgentAttached(next,'two'),false)
  assert.deepEqual(await store.read('chrys'),{removed:[],legacyRemoved:true,attached:[]})
  assert.deepEqual(await store.read('opencode'),{removed:['opencode'],legacyRemoved:false,attached:[]})
  assert.equal(JSON.parse(await readFile(file,'utf8')).schemaVersion,2)
  await store.setAttached('codex','one',false);assert.equal(isAgentAttached(await store.read('codex'),'one'),false)
  const valid=await readFile(file,'utf8')
  if(process.platform!=='win32'&&process.getuid?.()!==0){await chmod(root,0o500);try{await assert.rejects(store.setAttached('codex','one',true),/EACCES|permission|denied/)}finally{await chmod(root,0o700)}assert.equal(await readFile(file,'utf8'),valid)}
  for(const bad of ['{broken','[]',JSON.stringify({disabled:['codex','codex']}),JSON.stringify({schemaVersion:2,legacyRemoved:[],removed:{codex:[null]},attached:{}})]){await writeFile(file,bad);await assert.rejects(store.read('codex'));await assert.rejects(store.setAttached('codex','one',true));assert.equal(await readFile(file,'utf8'),bad)}
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Client working-directory preferences preserve per-instance paths and reject damaged records', {category:'unit',reason:'Atomic client storage survives recreation, concurrent updates and unavailable saved directories without resetting to Home.'}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-working-directory-')),data=join(root,'state'),a=join(root,'a'),b=join(root,'b'),alpha=JSON.stringify(['alpha','instance']),beta=JSON.stringify(['beta','instance'])
 try {
  await mkdir(a);await mkdir(b)
  const store=fileWorkingDirectoryStore(data);assert.deepEqual(await store.read(),{})
  await Promise.all([store.set(alpha,a),fileWorkingDirectoryStore(data).set(beta,b)])
  assert.deepEqual(await fileWorkingDirectoryStore(data).read(),{[alpha]:a,[beta]:b})
  await rm(a,{recursive:true});assert.equal((await store.read())[alpha],a)
  await assert.rejects(store.set(alpha,a));await assert.rejects(store.set(alpha,'relative'))
  await writeFile(join(data,'working-directories.json'),'[]')
  await assert.rejects(store.read(),/记录损坏/);await assert.rejects(store.set(beta,b),/记录损坏/)
  assert.equal(await readFile(join(data,'working-directories.json'),'utf8'),'[]')
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Working directory history migrates the original schema and persists bounded per-instance recency',{category:'unit',reason:'Real preference files verify explicit schema evolution, atomic snapshots, deduplication, instance isolation and stale-path rejection.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-recent-directories-')),data=join(root,'state'),alpha=JSON.stringify(['alpha','instance']),beta=JSON.stringify(['beta','instance'])
 try {
  const paths=Array.from({length:7},(_,index)=>join(root,`project-${index}`))
  await Promise.all(paths.map(path=>mkdir(path)));await mkdir(data)
  const file=join(data,'working-directories.json'),legacy={[alpha]:paths[0],[beta]:paths[1]}
  await writeFile(file,JSON.stringify(legacy))
  const store=fileWorkingDirectoryStore(data)
  assert.deepEqual(await store.snapshot(),{directories:legacy,recentDirectories:{[alpha]:[paths[0]],[beta]:[paths[1]]}})
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),legacy)
  for(const path of paths.slice(1))await store.set(alpha,path)
  const snapshot=await fileWorkingDirectoryStore(data).snapshot()
  assert.deepEqual(snapshot.recentDirectories[alpha],paths.slice(2).reverse())
  assert.deepEqual(snapshot.recentDirectories[beta],[paths[1]])
  assert.equal(snapshot.directories[alpha],paths[6])
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),{version:2,...snapshot})
  const selected=await store.set(alpha,paths[4])
  assert.deepEqual(selected.recentDirectories[alpha],[paths[4],paths[6],paths[5],paths[3],paths[2]])
  await rm(paths[6],{recursive:true})
  await assert.rejects(store.set(alpha,paths[6]),/ENOENT/)
  await assert.rejects(store.set(alpha,file),/有效的绝对目录路径/)
  assert.deepEqual(await store.snapshot(),selected)
  assert.deepEqual((await readdir(data)).filter(name=>name.includes('.part-')),[])
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('Working directory history refuses malformed or unsupported schemas without overwriting them',{category:'unit',reason:'Invalid snapshots cannot silently reset preferences or hide inconsistent current and recent directories.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-invalid-recent-directories-')),key=JSON.stringify(['alpha','instance'])
 try {
  const store=fileWorkingDirectoryStore(root),file=join(root,'working-directories.json')
  const valid={version:2,directories:{[key]:root},recentDirectories:{[key]:[root]}}
  const invalid:unknown[]=[{...valid,version:3},{...valid,recentDirectories:{}},{...valid,recentDirectories:{[key]:[root,root]}},{...valid,recentDirectories:{[key]:['relative']}},{...valid,recentDirectories:{[key]:[join(root,'other')]}},{...valid,recentDirectories:{[key]:Array.from({length:6},(_,i)=>i?join(root,String(i)):root)}},{bad:root},{...valid,unexpected:true}]
  for(const value of invalid){const raw=JSON.stringify(value);await writeFile(file,raw);await assert.rejects(store.snapshot(),/记录损坏/);await assert.rejects(store.set(key,root),/记录损坏/);assert.equal(await readFile(file,'utf8'),raw)}
  await writeFile(file,'{');await assert.rejects(store.snapshot(),/记录损坏/)
 }finally{await rm(root,{recursive:true,force:true})}
})
