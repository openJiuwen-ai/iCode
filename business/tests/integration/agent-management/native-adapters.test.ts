// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { configurationNotCommittedCode } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { writeNativeExecutable, nativeExecutableSource } from '../../../../engineering/testing/native-executable-fixture.js'
import { Context } from '@deepseek-ai/cordis'
import { getActiveRemoteDesktop, setActiveRemoteDesktop, type RemoteDesktopCapabilities } from '../../../../framework/shared/plugin-contracts/remote-delegation.js'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile, readFile, stat, utimes, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { packAgentAdapterCodex } from '../../../domain/agent-adapter-codex/pack.js'
import { packAgentAdapterPi } from '../../../domain/agent-adapter-pi/pack.js'
import { createPiProjectSession, locatePiSessionFile, piSessionsRoot, readPiSessionHeader } from '../../../domain/agent-adapter-pi/src/client/session-locator.js'
import { checkedAdapterDescription } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter'
import { AgentAdapterRegistry } from '@icode-teams/plugin-sdk/foundation/agent-runtime/adapter-registry'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
import { packAgentAdapterOpenCode } from '../../../domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterDsh } from '../../../domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../../domain/agent-adapter-claude-code/pack.js'
import { AgentEnvironment } from '@icode-teams/plugin-sdk/node/local-terminal'
import { discoverCodex } from '../../../domain/agent-adapter-codex/src/client/installation.js'
import { agentEnvironmentKeys, type WindowsAgentEnvironment } from '@icode-teams/plugin-sdk/node/process-environment'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { piInvocation } from '../../../domain/agent-adapter-pi/src/client/probe.js'
import { resolveOpenCodeLaunch } from '../../../domain/agent-adapter-opencode/src/client/launch.js'
import { resolveDshLaunch } from '../../../domain/agent-adapter-dsh/src/client/launch.js'
import { probeDsh } from '../../../domain/agent-adapter-dsh/src/client/runtime.js'
import { resolveClaudeLaunch } from '../../../domain/agent-adapter-claude-code/src/client/launch.js'
import { launchFileIdentity } from '@icode-teams/plugin-sdk/node/local-terminal'
import { launchContextDigest, launchEnvironmentDigest, runtimeContextDigest } from '@icode-teams/plugin-sdk/node/local-terminal'

const rejectedBeforeCommit=(message:RegExp)=>(error:unknown)=>error instanceof Error&&(error as Error&{code?:string}).code===configurationNotCommittedCode&&message.test(error.message)

caseTest('Daily Agent contexts ignore installation bytes while installation proofs still detect replacement', {
 category:'unit',reason:'Five production resolvers share path/context identity; actual content and inode replacements remain detectable by the separate installation proof.',timeout:30_000,
},async()=>{
 const root=await mkdtemp(join(tmpdir(),'agent-launch-identity-'))
 try {
  const script=join(root,'agent.cjs'),fixed=new Date('2026-01-01T00:00:00Z')
  await writeFile(script,'console.log("0.85.1") // one\n');await utimes(script,fixed,fixed)
  const env:NodeJS.ProcessEnv={...process.env,ICODE_PI_SCRIPT:script,PI_CODING_AGENT_DIR:root};delete env.ICODE_PI_COMMAND
  const environment=new AgentEnvironment({platform:'linux',inherited:()=>env})
 const identities=()=>Promise.all([environment.use(piInvocation).then(item=>item.binding),resolveOpenCodeLaunch(script,script,env).then(item=>item.binding),resolveDshLaunch(script,script,env).then(item=>item.binding),resolveClaudeLaunch(script,script,env).then(item=>item.binding)])
  const proof = await launchFileIdentity(script)
  const original=await identities(),before=await stat(script,{bigint:true})
  await new Promise(resolve=>setTimeout(resolve,20))
  await utimes(script,fixed,fixed)
  const after=await stat(script,{bigint:true})
  assert.notEqual(before.ctimeNs,after.ctimeNs);assert.equal(before.mtimeNs,after.mtimeNs);assert.equal(before.ino,after.ino)
  assert.deepEqual(await identities(),original)
  assert.deepEqual(await launchFileIdentity(script),proof)
  await writeFile(script,'console.log("0.85.1") // two\n');await utimes(script,fixed,fixed)
  assert.deepEqual(await identities(),original)
  const editedProof=await launchFileIdentity(script);assert.notDeepEqual(editedProof,proof)
  await rename(script,join(root,'old.cjs'));await writeFile(script,'console.log("0.85.1") // two\n');await utimes(script,fixed,fixed)
  assert.deepEqual(await identities(),original)
  assert.notDeepEqual(await launchFileIdentity(script),editedProof)
  await utimes(script,fixed,new Date(fixed.getTime()+5000))
  assert.deepEqual(await identities(),original,'mtime alone does not invalidate a daily context')
  const other=join(root,'other.cjs');await copyFile(script,other)
  assert.notEqual((await resolveOpenCodeLaunch(other,other,env)).binding,original[1])
  assert.notEqual((await resolveDshLaunch(other,other,env)).binding,original[2])
  assert.notEqual((await resolveClaudeLaunch(other,other,env)).binding,original[3])
  await assert.rejects(resolveOpenCodeLaunch(root,root,env),/regular file/)
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Shared launch contexts pin effective environment, command arguments, versions and configuration roots', {
 category:'unit',reason:'Proves deterministic context keys, environment isolation, Windows case handling, and separation of launch and runtime identity.',
},async()=>{
 const launch={adapterId:'fixture',entry:'/bin/agent',target:'/bin/agent',command:'/bin/node',args:['/bin/main.js','--mode','one'],files:[['/bin/node','/bin/node']],environment:{TOKEN:'secret',PATH:'/bin'}}
 const original=launchContextDigest(launch)
 assert.equal(launchContextDigest({...launch,environment:{PATH:'/bin',TOKEN:'secret'}}),original)
 for(const changed of [{command:'/other/node'},{args:['/bin/main.js','--mode','two']},{files:[['/bin/node','/other/node']]},{environment:{TOKEN:'different',PATH:'/bin'}}])assert.notEqual(launchContextDigest({...launch,...changed}),original)
 assert.equal(launchEnvironmentDigest({Path:'a'},'win32'),launchEnvironmentDigest({PATH:'a'},'win32'))
 assert.throws(()=>launchEnvironmentDigest({Path:'a',PATH:'b'},'win32'),/conflicting/)
 const context={adapterId:'fixture',entry:launch.entry,target:launch.target,launchBinding:original,version:'1.0.0',configRoot:'/config'}
 for(const changed of [{version:'1.0.1'},{configRoot:'/other'},{launchBinding:'other'}])assert.notEqual(runtimeContextDigest({...context,...changed}),runtimeContextDigest(context))
})

caseTest('Daily launch resolution never opens a large executable or Node for content hashing', {
 category:'unit',reason:'Real production resolvers inspect a 256 MiB file while guarded filesystem readers fail on any attempted content read; unrelated module/config reads are unaffected.',timeout:30_000,
},async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'agent-no-binary-read-'))),entry=join(root,'large.exe')
 const handle=await fs.promises.open(entry,'wx');try{await handle.truncate(256*1024*1024)}finally{await handle.close()}
 const blocked=new Set([entry,process.execPath].map(path=>path.toLowerCase()))
 const originals={open:fs.promises.open,readFile:fs.promises.readFile,readFileSync:fs.readFileSync,createReadStream:fs.createReadStream}
 let contentReads=0
 const check=(path:unknown)=>{if(blocked.has(String(path).toLowerCase())){contentReads++;throw new Error('Daily probe attempted to read executable bytes')}}
 try {
  fs.promises.open=((...args:Parameters<typeof fs.promises.open>)=>{check(args[0]);return originals.open(...args)}) as typeof fs.promises.open
  fs.promises.readFile=((...args:Parameters<typeof fs.promises.readFile>)=>{check(args[0]);return originals.readFile(...args)}) as typeof fs.promises.readFile
  fs.readFileSync=((...args:Parameters<typeof fs.readFileSync>)=>{check(args[0]);return originals.readFileSync(...args)}) as typeof fs.readFileSync
  fs.createReadStream=((...args:Parameters<typeof fs.createReadStream>)=>{check(args[0]);return originals.createReadStream(...args)}) as typeof fs.createReadStream
  syncBuiltinESMExports()
  const env={...process.env,ICODE_PI_SCRIPT:entry,PI_CODING_AGENT_DIR:root};delete (env as NodeJS.ProcessEnv).ICODE_PI_COMMAND
  const environment=new AgentEnvironment({platform:'linux',inherited:()=>env})
  const results=await Promise.allSettled([environment.use(piInvocation),resolveOpenCodeLaunch(entry,entry,env),resolveDshLaunch(entry,entry,env),resolveClaudeLaunch(entry,entry,env)])
  assert.equal(contentReads,0)
  for(const result of results)assert.equal(result.status,'fulfilled',result.status==='rejected'?String(result.reason):undefined)
 } finally {
  fs.promises.open=originals.open;fs.promises.readFile=originals.readFile;fs.readFileSync=originals.readFileSync;fs.createReadStream=originals.createReadStream;syncBuiltinESMExports()
  await rm(root,{recursive:true,force:true})
 }
})

caseTest('Pi readers bypass a held writer lock and queued saves recheck revisions before committing', {
 category:'unit',reason:'A real OS lock holds a writer while reads proceed; competing writers preserve CAS, stale external edits are rejected and failure releases the lock for the next operation.',timeout:60_000,
},async()=>{
 const root=await mkdtemp(join(tmpdir(),'pi-config-contention-')),observed=observedTestContext('pi-config-contention'),ctx=observed.context
 let release:Awaited<ReturnType<typeof acquireFileLock>>|undefined
 try {
  const script=join(root,'pi.cjs');await writeFile(script,'console.log("0.85.1")');await writeFile(join(root,'settings.json'),'{}')
  const env:NodeJS.ProcessEnv={...process.env,ICODE_PI_SCRIPT:script,PI_CODING_AGENT_DIR:root};delete env.ICODE_PI_COMMAND
  const environment=new AgentEnvironment({platform:'linux',inherited:()=>env})
  const artifact=await packAgentAdapterPi('1.0.0-test',join(root,'artifact.json')),module=join(root,'adapter.mjs')
  await writeFile(module,artifact.files['business.js']);const factory=(await importFixtureModule(pathToFileURL(module).href)).default
  const install=(context:Context)=>factory(context,{},environment);install.inject=['observe'];await ctx.plugin(install)
  const service=ctx.get('agent-adapter-pi') as {call(input:unknown):Promise<any>}
  release=await acquireFileLock(join(root,'.teams-configuration.lock'))
  const read=await service.call({action:'config.native.read',key:'settings'})
  assert.equal(read.document.content,'{}','consistent reads do not acquire the held writer lock')
  const save={action:'config.native.save',key:'settings',content:'{"theme":"new"}',expectedRevision:read.document.revision}
  let completed=false
  const waiting=Promise.allSettled([service.call(save),service.call(save)]).then(result=>{completed=true;return result})
  await new Promise(resolve=>setTimeout(resolve,700));assert.equal(completed,false,'writers wait rather than reject contention')
  await release();release=undefined
  const results=await waiting
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1)
  assert.equal(results.filter(result=>result.status==='rejected').length,1)
  assert.equal(await readFile(join(root,'settings.json'),'utf8'),save.content)
  const fresh=(await service.call({action:'config.native.read',key:'settings'})).document
  release=await acquireFileLock(join(root,'.teams-configuration.lock'))
  const stale=assert.rejects(service.call({...save,expectedRevision:fresh.revision}),rejectedBeforeCommit(/changed|重新读取配置/))
  await writeFile(join(root,'settings.json'),'{"theme":"external"}')
  await release();release=undefined;await stale
  assert.equal(await readFile(join(root,'settings.json'),'utf8'),'{"theme":"external"}')
  const latest=(await service.call({action:'config.native.read',key:'settings'})).document
  release=await acquireFileLock(join(root,'.teams-configuration.lock'))
  await assert.rejects(service.call({...save,expectedRevision:latest.revision}),rejectedBeforeCommit(/等待超时/))
  assert.equal(await readFile(join(root,'settings.json'),'utf8'),'{"theme":"external"}')
  await release();release=undefined
  assert.equal((await service.call({...save,expectedRevision:latest.revision})).saved,true)
 }finally{await release?.();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

caseTest('Pi shares pending probes, retains timeout identity and keeps bound sessions usable', {
 category:'unit',reason:'The packaged adapter starts a portable Node protocol fixture; actual version subprocess counts, termination, session RPC and file writes exercise probe ownership without a model service.',timeout:60_000,
},async()=>{
 const root=await mkdtemp(join(tmpdir(),'pi-probe-ownership-')),observed=observedTestContext('pi-probe-ownership'),ctx=observed.context
 try{
  const script=join(root,'pi.cjs'),log=join(root,'probes.log'),control=join(root,'control.json')
  await writeFile(control,JSON.stringify({delay:250,version:'0.85.1'}));await writeFile(join(root,'settings.json'),'{}\n')
  await writeFile(script,`const fs=require('node:fs');
if(process.argv.includes('--version')){fs.appendFileSync(${JSON.stringify(log)},String(process.pid)+'\\n');const c=JSON.parse(fs.readFileSync(${JSON.stringify(control)},'utf8'));setTimeout(()=>{if(c.fail){console.error('fixture version process failed');process.exit(1)}console.log(c.version)},c.delay)}
else {require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);const data=q.type==='get_state'?{sessionId:'probe-session',isStreaming:false,model:{provider:'fixture',id:'model'}}:q.type==='get_messages'?{messages:[]}:{};console.log(JSON.stringify({type:'response',id:q.id,command:q.type,success:true,data}))})}`)
  const env:NodeJS.ProcessEnv={...process.env,ICODE_PI_SCRIPT:script,PI_CODING_AGENT_DIR:root};delete env.ICODE_PI_COMMAND
  const environment=new AgentEnvironment({platform:'linux',inherited:()=>env})
  const artifact=await packAgentAdapterPi('1.0.0-test',join(root,'artifact.json')),module=join(root,'adapter.mjs')
  await writeFile(module,artifact.files['business.js']);const factory=(await importFixtureModule(pathToFileURL(module).href)).default
  const install=(context:Context)=>factory(context,{},environment);install.inject=['observe'];await ctx.plugin(install)
  const service=ctx.get('agent-adapter-pi') as {call(input:unknown):Promise<any>}
  const count=async()=>(await readFile(log,'utf8')).trim().split('\n').length
  const [probe,read]=await Promise.all([service.call({action:'adapter.probe'}),service.call({action:'config.native.read',key:'settings'}),service.call({action:'pi.config',category:'hook'}),service.call({action:'config.native.list'})])
  assert.equal(await count(),1);assert.equal(probe.provider.probe.status,'ok');assert.ok(probe.provider.probe.durationMs>=250)
  assert.equal(probe.provider.probe.timeoutMs,20_000)
  const installation={id:'pi',entry:probe.entry,target:probe.target,configRoot:probe.configRoot,version:probe.provider.version}
  const native=(command:Record<string,unknown>)=>service.call({installation,command})
  await native({action:'native.create',cwd:root})
  const sends=await Promise.allSettled([service.call({action:'chat.send',providerId:'pi',message:'Retain this session'}),service.call({action:'chat.send',providerId:'pi',message:'Concurrent message'})])
  assert.equal(sends.filter(result=>result.status==='fulfilled').length,1,'concurrent first sends cannot allocate two independent legacy sessions')
  assert.match((sends.find(result=>result.status==='rejected') as PromiseRejectedResult).reason.message,/正在回复/)
  const beforeTimeout=await count()
  await writeFile(control,JSON.stringify({delay:60_000,version:'0.85.1'}))
  const results=await Promise.allSettled([service.call({action:'adapter.probe'}),service.call({action:'pi.config',category:'skill'}),native({action:'native.create',cwd:root})])
  assert.equal(await count(),beforeTimeout+1)
  assert.equal(results[0].status,'fulfilled')
  const failed=(results[0] as PromiseFulfilledResult<any>).value
  assert.equal(failed.entry,probe.entry);assert.equal(failed.target,probe.target);assert.equal(failed.configRoot,root)
  assert.equal(failed.provider.detected,true);assert.equal(failed.provider.probe.status,'timeout');assert.match(failed.provider.lastError,/已找到 Pi.*版本检查超时/)
  const timedOutPid=Number((await readFile(log,'utf8')).trim().split('\n').at(-1));assert.throws(()=>process.kill(timedOutPid,0),/ESRCH|no such process/)
  for(const result of results.slice(1)){assert.equal(result.status,'rejected');assert.match((result as PromiseRejectedResult).reason.message,/版本检查超时/);assert.doesNotMatch((result as PromiseRejectedResult).reason.message,/binding changed|configuration is unavailable/)}
  assert.equal((await native({action:'native.read',sessionId:'probe-session'})).session.id,'probe-session')
  await native({action:'native.send',sessionId:'probe-session',message:'Still available'})
  await native({action:'native.cancel',sessionId:'probe-session'})
  const retained=(await service.call({action:'chat.status',providerId:'pi'})).chat
  assert.equal(retained.messages.length,2);assert.equal(retained.status,'streaming')
  await service.call({action:'chat.stop',providerId:'pi'})
  assert.equal(await count(),beforeTimeout+1,'bound session operations never start another version process')
  await writeFile(control,JSON.stringify({delay:0,version:'0.85.1'}))
  assert.equal((await service.call({action:'adapter.probe'})).provider.health,'healthy');assert.equal(await count(),beforeTimeout+2)
  await writeFile(control,JSON.stringify({delay:0,version:'0.84.0'}))
  await assert.rejects(service.call({action:'config.native.save',key:'settings',content:'{"theme":"changed"}',expectedRevision:read.document.revision}),rejectedBeforeCommit(/not been verified/))
  assert.equal(await readFile(join(root,'settings.json'),'utf8'),'{}\n')
  await writeFile(control,JSON.stringify({delay:0,version:'0.85.1',fail:true}))
  await assert.rejects(service.call({action:'config.native.read',key:'settings'}),/fixture version process failed/)
  await assert.rejects(native({action:'native.read',sessionId:'probe-session',cwd:root,extra:'invalid'}),/Unknown native session field/)
  await assert.rejects(service.call({installation:{...installation,configRoot:join(root,'other')},command:{action:'native.read',sessionId:'probe-session'}}),/binding changed/)
  await writeFile(control,JSON.stringify({delay:0,version:'0.85.1'}));await writeFile(script,(await readFile(script,'utf8'))+'\n// same-version executable replacement\n')
  assert.equal((await service.call({action:'config.native.save',key:'settings',content:'{"theme":"changed"}',expectedRevision:read.document.revision})).saved,true)
  assert.equal((await native({action:'native.read',sessionId:'probe-session'})).session.id,'probe-session','unchanged context keeps the existing process usable')
  await assert.rejects(service.call({action:'config.native.save',key:'settings',content:'{}',expectedRevision:read.document.revision}),/changed|重新读取配置/,'the old configuration revision remains stale after saving')
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

caseTest('Codex lightweight discovery validates entry types and preserves registered App identity', { category: 'unit', reason: 'A directory named like the CLI must not count as an installed CLI. A recorded App remains an App directory, while malformed records and type replacements fail explicitly without executing the Agent.' }, async () => {
 const root=await mkdtemp(join(tmpdir(),'teams-codex-presence-types-')),observed=observedTestContext('codex-presence-types'),ctx=observed.context
 const saved={PATH:process.env.PATH,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE}
 try {
  process.env.PATH=root;process.env.HOME=root;process.env.USERPROFILE=root
  const cli=join(root,process.platform==='win32'?'codex.exe':'codex'),app=join(root,process.platform==='win32'?'CustomCodex.exe':'CustomCodex.app')
  await mkdir(cli)
  const artifact=await packAgentAdapterCodex('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs')
  await writeFile(module,artifact.files['business.js']);await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default)
  const service=ctx.get('agent-adapter-codex') as {call(input:unknown):Promise<unknown>}
  assert.ok(service,'Codex adapter must be activated in an observedTestContext before discovery is exercised')
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries:[{kind:'cli',entry:cli}]}),/CLI entry must be a file/i)
  await rm(cli,{recursive:true})
  if(process.platform==='win32')await writeFile(app,'App fixture must never execute');else await mkdir(app)
  const entries=[{kind:'app' as const,entry:app}]
  assert.deepEqual(await service.call({action:'adapter.skill-discovery',entries}),{detected:true})
  const matches=(await discoverCodex(entries)).filter(item=>item.entry===app)
  assert.equal(matches.length,1);assert.equal(matches[0].kind,'app')
  await mkdir(cli)
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries:[{kind:'cli',entry:cli}]}),/CLI entry must be a file/i)
  await rm(cli,{recursive:true})
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries:[app]}),/Invalid Codex discovery entries/)
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries:[{kind:['app'],entry:app}]}),/Invalid Codex discovery entries/)
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries:[{kind:'app',entry:'relative.app'}]}),/Invalid Codex discovery entries/)
  await rm(app,{recursive:true})
  if(process.platform==='win32')await mkdir(app);else await writeFile(app,'App entry replaced with a file')
  await assert.rejects(service.call({action:'adapter.skill-discovery',entries}),process.platform==='win32'?/App entry must be a file/i:/App entry must be a directory/i)
 } finally {
  await ctx.fiber.dispose()
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value}
  await rm(root,{recursive:true,force:true})
 }
})

for (const id of ['codex', 'opencode', 'pi', 'dsh', 'claude-code'] as const) caseTest(`${id} Skill presence detects local entries without launching an Agent`, { category: 'unit', reason: 'The packaged lightweight action accepts an existing non-Agent executable path without querying versions, models or native inventory, then detects its removal.' }, async () => {
 const root=await mkdtemp(join(tmpdir(),`teams-${id}-skill-presence-`)),observed=observedTestContext(`${id}-skill-presence`),ctx=observed.context
 const saved={PATH:process.env.PATH,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,ICODE_PI_COMMAND:process.env.ICODE_PI_COMMAND,ICODE_PI_SCRIPT:process.env.ICODE_PI_SCRIPT,ICODE_OPENCODE_COMMAND:process.env.ICODE_OPENCODE_COMMAND,ICODE_DSH_COMMAND:process.env.ICODE_DSH_COMMAND,ICODE_CLAUDE_COMMAND:process.env.ICODE_CLAUDE_COMMAND}
 try {
  const entry=join(root,process.platform==='win32'?`${id}.exe`:id)
  await writeFile(entry,'This is a non-executable Agent fixture');await chmod(entry,0o700)
  process.env.PATH=root;process.env.HOME=root;process.env.USERPROFILE=root
  process.env.ICODE_PI_COMMAND=entry;delete process.env.ICODE_PI_SCRIPT;process.env.ICODE_OPENCODE_COMMAND=entry;process.env.ICODE_DSH_COMMAND=entry;process.env.ICODE_CLAUDE_COMMAND=entry
  const pack=id==='codex'?packAgentAdapterCodex:id==='opencode'?packAgentAdapterOpenCode:id==='dsh'?packAgentAdapterDsh:id==='claude-code'?packAgentAdapterClaudeCode:packAgentAdapterPi
  const artifact=await pack('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs')
  await writeFile(module,artifact.files['business.js']);await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'data')})
  const service=ctx.get(`agent-adapter-${id}`) as {call(input:unknown):Promise<unknown>}
  const description=checkedAdapterDescription(await service.call({action:'adapter.describe'}),`agent-adapter-${id}`)
  assert.ok(description.actions.includes('adapter.skill-discovery'))
  const presence={action:'adapter.skill-discovery',...(id==='codex'?{entries:[{kind:'cli',entry}]}:{})}
  if(id==='codex')assert.ok((await discoverCodex([{kind:'cli',entry}])).some(item=>item.entry===entry),'owned fixture must actually enter discovery')
  assert.deepEqual(await service.call(presence),{detected:true})
  await rm(entry)
  const remaining=id==='codex'?await discoverCodex():[]
  assert.ok(!remaining.some(item=>item.entry===entry),'removed fixture must no longer be discovered')
  assert.deepEqual(await service.call(presence),{detected:remaining.length>0})
 } finally {
  await ctx.fiber.dispose()
  for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value}
  await rm(root,{recursive:true,force:true})
 }
})

caseTest('Packaged Codex adapter verifies frozen installation metadata without legacy plugin dependencies', {category:'unit',reason:'Real packaged entry and isolated app-server fixture cover native describe, launch binding, summary secrecy and changed-version read-only fencing.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-native-codex-')),observed=observedTestContext('native-codex-adapter-test'),ctx=observed.context,previous=process.env.CODEX_HOME
 try{
  process.env.CODEX_HOME=root
  const entry=join(root,process.platform==='win32'?'codex.exe':'codex')
  await writeNativeExecutable(entry,`#!/usr/bin/env node
if(process.argv.includes('--version')){console.log('codex-cli 0.160.1');process.exit(0)}
let b='';process.stdin.on('data',chunk=>{b+=chunk;let i;while((i=b.indexOf('\\n'))>=0){const q=JSON.parse(b.slice(0,i));b=b.slice(i+1);let result;if(q.method==='initialize')result={};if(q.method==='account/read')result={requiresOpenaiAuth:false};if(q.method==='config/read')result={config:{model:'fixture',api_key:'never-return'}};if(q.method==='skills/list')result={data:[]};if(q.method==='mcpServerStatus/list')result={data:[],nextCursor:null};if(q.id!==undefined)console.log(JSON.stringify({id:q.id,result}))}})
`);await chmod(entry,0o755)
  const artifact=await packAgentAdapterCodex('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state')})
  const service=ctx.get('agent-adapter-codex') as {call(input:unknown):Promise<any>}
  const description=checkedAdapterDescription(await service.call({action:'adapter.describe'}),'agent-adapter-codex');assert.equal(description.id,'codex');assert.deepEqual((artifact.manifest.dependencies ?? []).map(dep=>({componentId:dep.componentId,optional:Boolean(dep.optional)})),[{componentId:'account-access',optional:false},{componentId:'auth-management',optional:true}])
  const {inspection}=await service.call({command:{action:'codex.inspect',kind:'cli',entry}}),installation={...inspection,id:'11111111-1111-1111-1111-111111111111'}
  assert.deepEqual((await service.call({command:{action:'adapter.launch'},installation})).invocation,{kind:'cli',command:entry,args:[],environment:{CODEX_HOME:installation.configRoot}})
  await assert.rejects(service.call({command:{action:'codex.config',id:installation.id}}),/unavailable/)
  await assert.rejects(service.call({command:{action:'codex.config',id:installation.id},installation:{...installation,version:'0.0.1'}}),/changed/)
  const result=await service.call({command:{action:'codex.config',id:installation.id},installation});assert.equal(result.configuration.model,'fixture');assert.equal(JSON.stringify(result).includes('never-return'),false)
  await assert.rejects(service.call({command:{action:'codex.config',id:installation.id,extra:true},installation}),/invalid/i)
  await writeFile(join(root,'config.toml'),'# keep global\nmodel = "native-model"\n[agents]\nenabled = true\nmax_concurrent_threads_per_session = 3\n')
  const listed=await service.call({command:{action:'agent.files.list',target:{tool:'codex',id:installation.id}},installation});assert.equal(listed.inventory.version,'0.160.1');assert.equal(listed.inventory.roles.length,0)
  const loaded=await service.call({command:{action:'agent.files.read',target:{tool:'codex',id:installation.id},key:listed.inventory.settings},installation});assert.equal(loaded.document.content.includes('max_concurrent_threads_per_session = 3'),true)
  const source=await service.call({command:{action:'config.native.read',id:installation.id,key:'user_config'},installation})
  const changed=await service.call({command:{action:'config.native.save',id:installation.id,key:'user_config',content:source.document.content.replace('native-model','updated-model')+'\n[mcp_servers.fixture]\nurl="https://example.invalid/mcp"\n',expectedRevision:source.document.revision},installation})
  assert.deepEqual(changed.document.change.affectedCategories,['model','mcp']);assert.equal(changed.document.change.phase,'checking')
  await writeNativeExecutable(entry,(await readFile(nativeExecutableSource(entry),'utf8')).replace('codex-cli 0.160.1','codex-cli 0.154.0'))
  const {inspection:unknownVersion}=await service.call({command:{action:'codex.inspect',kind:'cli',entry}}),unverified={...unknownVersion,id:installation.id}
  const unknownListed=await service.call({command:{action:'agent.files.list',target:{tool:'codex',id:installation.id}},installation:unverified});assert.equal(unknownListed.inventory.version,'0.154.0')
  const unknownRead=await service.call({command:{action:'agent.files.read',target:{tool:'codex',id:installation.id},key:unknownListed.inventory.settings},installation:unverified});assert.equal(unknownRead.document.readOnly,true)
  await assert.rejects(service.call({command:{action:'agent.files.save',target:{tool:'codex',id:installation.id},key:unknownListed.inventory.settings,content:unknownRead.document.content,expectedRevision:unknownRead.document.revision},installation:unverified}),rejectedBeforeCommit(/has not been verified/))
  await assert.rejects(service.call({command:{action:'config.native.save',id:installation.id,key:'user_config',content:unknownRead.document.content,expectedRevision:unknownRead.document.revision},installation:unverified}),rejectedBeforeCommit(/has not been verified/))

 }finally{await ctx.fiber.dispose();if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(root,{recursive:true,force:true})}
})
if (process.platform === 'linux') caseTest('Pi manual CLI wins over a configured script until automatic discovery is restored', {
  category: 'unit', reason: 'Exercise the packaged adapter with both the remote script and a real executable across selection and reset.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'remote-pi-'))
  const ctx = observedTestContext('remote-pi-test').context
  const previous = getActiveRemoteDesktop()
  const entry = join(root, 'pi'), script = join(root, 'automatic.cjs')
  const values = { ICODE_PI_SCRIPT: script, PI_CODING_AGENT_DIR: root }
  try {
    await writeFile(entry, '#!/bin/sh\necho 0.85.1\n', { mode: 0o700 })
    await writeFile(script, 'console.log("0.85.2")')
    const remoteDesktop = {
      endpointId: 'remote-pi',
      toolEnvironment: async () => ({ state: 'ready', attempt: 1, generation: 1, values }),
    } as unknown as RemoteDesktopCapabilities
    setActiveRemoteDesktop(remoteDesktop)
    const artifact = await packAgentAdapterPi('1.0.0-test', join(root, 'artifact.json'))
    const module = join(root, 'business.mjs')
    await writeFile(module, artifact.files['business.js']!)
    await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default, { dataDir: root, remoteDesktop })
    const service = ctx.get('agent-adapter-pi') as { call(input: unknown, peers: undefined, caller: unknown): Promise<any> }
    const call = (action: string, fields = {}) => service.call({ action, ...fields }, undefined, { componentId: 'agent-management' })
    assert.equal((await call('adapter.probe')).entry, script)
    const { proof } = await call('entry.inspect', { entry })
    await call('entry.select', { entry, proof })
    assert.equal((await call('adapter.probe')).entry, entry)
    assert.equal((await call('adapter.launch')).invocation.command, entry)
    assert.equal(values.ICODE_PI_SCRIPT, script)
    await call('entry.reset', { revision: (await call('entry.status')).revision })
    assert.equal((await call('adapter.probe')).entry, script)

    const target = join(root, 'pi.cjs')
    await writeFile(target, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('0.85.1')
else require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {type,id}=JSON.parse(line)
  const data=type==='get_state'?{sessionId:'pi-session',isStreaming:false}:type==='get_messages'?{messages:[]}:{}
  if(type==='abort') console.log(JSON.stringify({type:'agent_settled'}))
  console.log(JSON.stringify({type:'response',id,command:type,success:true,data}))
})`, { mode: 0o700 })
    await rm(entry)
    await symlink(target, entry)
    const checked = await call('entry.inspect', { entry })
    await call('entry.select', { entry, proof: checked.proof })
    const probe = await call('adapter.probe')
    assert.equal(probe.entry, target)
    const installation = { id: 'pi', entry: probe.entry, target: probe.target, configRoot: probe.configRoot, version: probe.provider.version }
    const native = (command: Record<string, unknown>, instance = installation, componentId = 'agent-execution') =>
      service.call({ installation: instance, command }, undefined, { componentId })
    await native({ action: 'native.create', cwd: root })
    const sessionId = 'pi-session'
    assert.equal((await native({ action: 'native.send', sessionId, message: 'hold' })).accepted, true)
    await rm(entry)
    const cancel = { action: 'native.cancel', sessionId }
    await assert.rejects(native(cancel, installation, 'agent-management'), /入口失效/)
    await assert.rejects(native(cancel, { ...installation, entry: script }), /入口失效/)
    await assert.rejects(native(cancel, { ...installation, target: script }), /入口失效/)
    await assert.rejects(native({ ...cancel, sessionId: 'other' }), /Resume the Pi native session/)
    assert.equal((await native(cancel)).accepted, true)
    await call('entry.reset', { revision: (await call('entry.status')).revision })
  } finally {
    setActiveRemoteDesktop(previous)
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Packaged Pi adapter exports native metadata and rejects another adapter command', {category:'unit',reason:'Independent packed plugin registration validates routing ownership, real command and script entry paths, unavailable probes and session cleanup without real user settings.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-native-pi-')),observed=observedTestContext('native-pi-adapter-test'),ctx=observed.context
 const previous={ICODE_PI_COMMAND:process.env.ICODE_PI_COMMAND,ICODE_PI_SCRIPT:process.env.ICODE_PI_SCRIPT,PATH:process.env.PATH}
 try{
  const artifact=await packAgentAdapterPi('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs')
  await writeFile(module,artifact.files['business.js']);await ctx.plugin((await importFixtureModule(pathToFileURL(module).href)).default)
  const service=ctx.get('agent-adapter-pi') as {call(input:unknown):Promise<any>}
  assert.equal(checkedAdapterDescription(await service.call({action:'adapter.describe'}),'agent-adapter-pi').id,'pi');assert.equal(artifact.manifest.dependencies?.length,0)
  await assert.rejects(service.call({command:{action:'chat.status',providerId:'opencode'}}),/does not own/)
  assert.deepEqual((await service.call({command:{action:'chat.reset',providerId:'pi'}})).chat,{status:'idle',messages:[]})
  delete process.env.ICODE_PI_SCRIPT
  process.env.ICODE_PI_COMMAND=join(root,'missing-pi')
  const missing=await service.call({action:'adapter.probe'})
  assert.equal(missing.provider.detected,false);assert.equal(missing.entry,undefined,'an unavailable command has no invented path')
  process.env.ICODE_PI_COMMAND=process.execPath
  const command=await service.call({action:'adapter.probe'}),node=await realpath(process.execPath)
  assert.equal(command.provider.health,'healthy');assert.equal(command.entry,node,'command mode reports its resolved executable')
  const directLaunch=(await service.call({action:'adapter.launch'})).invocation
  assert.deepEqual({command:directLaunch.command,args:directLaunch.args},{command:node,args:[]})
  if(process.platform==='win32')assert.equal(directLaunch.environment.ICODE_PI_COMMAND,process.execPath)
  else assert.deepEqual(directLaunch,{command:node,args:[]})
  const script=join(root,'Pi CLI.cjs')
  await writeFile(script,"console.log('0.85.1')")
  delete process.env.ICODE_PI_COMMAND
  process.env.ICODE_PI_SCRIPT=relative(process.cwd(),script)
  const scripted=await service.call({action:'adapter.probe'})
  assert.equal(scripted.provider.health,'healthy');assert.equal(scripted.provider.version,'0.85.1')
  assert.equal(scripted.entry,script,'script mode reports the absolute Pi script instead of the Node host')
  const scriptLaunch=(await service.call({action:'adapter.launch'})).invocation
  assert.deepEqual({command:scriptLaunch.command,args:scriptLaunch.args},{command:node,args:[script]})
  if(process.platform==='win32')assert.equal(scriptLaunch.unsetEnvironment.includes('ICODE_PI_COMMAND'),true)
  else assert.deepEqual(scriptLaunch,{command:node,args:[script]})
  delete process.env.ICODE_PI_SCRIPT
  const cli=join(root,process.platform==='win32'?'pi.exe':'pi')
  await copyFile(process.execPath,cli);await chmod(cli,0o700)
  process.env.PATH=root+delimiter+(previous.PATH??'')
  const onPath=await service.call({action:'adapter.probe'})
  assert.equal(onPath.provider.health,'healthy');assert.equal(onPath.entry,await realpath(cli),'PATH mode reports the actual launcher, including Windows executable extensions')
  const pathLaunch=(await service.call({action:'adapter.launch'})).invocation
  assert.deepEqual({command:pathLaunch.command,args:pathLaunch.args},{command:await realpath(cli),args:[]})
  if(process.platform==='win32')assert.equal(pathLaunch.environment.PATH,process.env.PATH)
  else assert.deepEqual(pathLaunch,{command:await realpath(cli),args:[]})
 }finally{
  for(const [key,value]of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value}
  await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})
 }
})

for (const id of ['pi','opencode'] as const) caseTest(`Packaged ${id} refreshes its environment without restarting and uses it for subsequent operations`, {category:'unit',reason:'Actual adapter artifacts and executable fixtures verify entry changes, explicit deletion, launch environment, Pi catalog execution, active-session fencing and recovery from a failed native environment read.',timeout:60_000},async()=>{
 const root=await mkdtemp(join(tmpdir(),`teams-env-${id}-`)),observed=observedTestContext(`environment-${id}-test`),ctx=observed.context
 try {
  const first=join(root,'first executable.exe'),second=join(root,'second executable.exe'),fallback=join(root,process.platform==='win32'?`${id}.exe`:id)
  for(const path of [first,second,fallback]){await copyFile(process.execPath,path);await chmod(path,0o700)}
  const catalogLog=join(root,'catalog.json'),firstScript=join(root,'first Pi CLI.cjs'),secondScript=join(root,'second Pi CLI.cjs')
  for(const script of [firstScript,secondScript])await writeFile(script,`if(process.argv.includes('--version'))console.log('0.85.1');else if(process.argv.includes('--list-models')){require('node:fs').writeFileSync(process.env.CATALOG_LOG,JSON.stringify({path:process.env.PATH,script:process.env.ICODE_PI_SCRIPT,command:process.env.ICODE_PI_COMMAND}));console.log('No models available')}else process.stdin.resume()`)
  const inherited:NodeJS.ProcessEnv={...process.env,PATH:root,PATHEXT:'.EXE',PI_CODING_AGENT_DIR:root,CATALOG_LOG:catalogLog,TEST_SECRET:'never-return-this'}
  delete inherited.ICODE_PI_COMMAND;delete inherited.ICODE_PI_SCRIPT;delete inherited.ICODE_OPENCODE_COMMAND
  if(id==='opencode'){
   const preload=join(root,'OpenCode debug fixture.cjs')
   await writeFile(join(root,'opencode.jsonc'),'{"model":"fixture/model"}\n')
   await writeFile(preload,`const args=process.argv.slice(1);if(require('node:path').basename(args[0]??'')==='debug'){require('node:fs').appendFileSync(process.env.CATALOG_LOG,JSON.stringify({path:process.env.PATH,command:process.env.ICODE_OPENCODE_COMMAND,entry:process.execPath,query:args[1]})+'\\n');if(args[1]==='paths')console.log('config '+process.env.PI_CODING_AGENT_DIR);else if(args[1]==='config')console.log(JSON.stringify([{path:process.env.PI_CODING_AGENT_DIR+'/opencode.jsonc'}]));else console.log(JSON.stringify([{id:'build',mode:'primary'}]));process.exit(0)}`)
   inherited.NODE_OPTIONS=`--require=${JSON.stringify(preload.replaceAll('\\','/'))}`
  }
  if(id==='pi')inherited.ICODE_PI_SCRIPT=firstScript
  else inherited.ICODE_OPENCODE_COMMAND=first
  let latest:WindowsAgentEnvironment={PATH:root,PATHEXT:'.EXE',...(id==='pi'?{ICODE_PI_SCRIPT:secondScript}:{ICODE_OPENCODE_COMMAND:second})},failed=false,reads=0
  const environment=new AgentEnvironment({platform:'win32',inherited:()=>inherited,readWindows:async()=>{reads++;if(failed)throw Error('fixture registry denied');return latest}})
  const artifact=await (id==='pi'?packAgentAdapterPi:packAgentAdapterOpenCode)('1.0.0-test',join(root,'artifact.json')),modulePath=join(root,'adapter.mjs')
  await writeFile(modulePath,artifact.files['business.js'])
  const factory=(await importFixtureModule(pathToFileURL(modulePath).href)).default
  const install=(context:Context)=>factory(context,{dataDir:join(root,'data')},environment);install.inject=['observe']
  await ctx.plugin(install)
  const service=ctx.get(`agent-adapter-${id}`) as {call(input:unknown):Promise<any>}
  const probe=await service.call({action:'adapter.probe'})
  assert.equal(probe.entry,await realpath(id==='pi'?firstScript:first));assert.equal(reads,0)
  await assert.rejects(service.call({action:'adapter.probe',refreshEnvironment:'yes'}),/Invalid/)
  assert.equal(reads,0)
  const refreshed=await service.call({action:'adapter.probe',refreshEnvironment:true})
  assert.equal(refreshed.entry,await realpath(id==='pi'?secondScript:second))
  assert.equal(refreshed.environment.source,'windows');assert.equal(reads,1)
  assert.equal(JSON.stringify(refreshed).includes('never-return-this'),false)
  const launch=(await service.call({action:'adapter.launch'})).invocation
  assert.equal(launch.command,await realpath(id==='pi'?process.execPath:second))
  assert.deepEqual(launch.args,id==='pi'?[secondScript]:[])
  assert.equal(launch.environment.PATH,root)
  assert.equal(launch.environment.TEST_SECRET,undefined)
  assert.equal(launch.unsetEnvironment.includes(id==='pi'?'ICODE_PI_COMMAND':'ICODE_PI_SCRIPT'),true)
  assert.equal(inherited[id==='pi'?'ICODE_PI_SCRIPT':'ICODE_OPENCODE_COMMAND'],id==='pi'?firstScript:first)
  if(id==='opencode'){
   const inventory=(await service.call({action:'configuration.list'})).configuration
   const recorded=(await readFile(catalogLog,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
   assert.deepEqual(recorded.map(invocation=>invocation.query),['paths'],'declaration reads verify the refreshed native root without runtime config or role queries')
   for(const invocation of recorded)assert.deepEqual(invocation,{path:root,command:second,entry:await realpath(second),query:invocation.query})
   latest={PATH:root,PATHEXT:'.EXE',ICODE_OPENCODE_COMMAND:first}
   await service.call({action:'adapter.probe',refreshEnvironment:true})
   await assert.rejects(service.call({action:'configuration.save',binding:inventory.binding,key:inventory.files[0].key,content:'{}',expectedRevision:'a'.repeat(64)}),/changed/)
  }
  if(id==='pi'){
   await service.call({action:'pi.config'})
   assert.deepEqual(JSON.parse(await readFile(catalogLog,'utf8')),{path:root,script:secondScript})
   await writeFile(join(root,'settings.json'),'{}\n')
   const oldDocument=(await service.call({action:'config.native.read',key:'settings'})).document
   const unchanged=await service.call({action:'adapter.probe',refreshEnvironment:true})
   assert.equal(unchanged.environment.generation,refreshed.environment.generation)
   assert.equal((await service.call({action:'config.native.read',key:'settings'})).document.revision,oldDocument.revision)
   await service.call({action:'chat.send',providerId:'pi',message:'hold this session'})
   latest={PATH:root,PATHEXT:'.EXE',ICODE_PI_SCRIPT:firstScript}
   await assert.rejects(service.call({action:'adapter.probe',refreshEnvironment:true}),/结束或重置当前 Pi 会话/)
   assert.equal((await service.call({action:'adapter.probe'})).entry,secondScript)
   await service.call({action:'chat.reset',providerId:'pi'})
   assert.equal((await service.call({action:'adapter.probe',refreshEnvironment:true})).entry,firstScript)
   await assert.rejects(service.call({action:'config.native.save',key:'settings',content:'{"theme":"changed"}\n',expectedRevision:oldDocument.revision}),/重新读取配置/)
   assert.equal(await readFile(join(root,'settings.json'),'utf8'),'{}\n')
   const freshDocument=(await service.call({action:'config.native.read',key:'settings'})).document
   assert.equal((await service.call({action:'config.native.save',key:'settings',content:'{"theme":"changed"}\n',expectedRevision:freshDocument.revision})).saved,true)
   latest={PATH:root,PATHEXT:'.EXE',ICODE_PI_COMMAND:first,ICODE_PI_SCRIPT:firstScript}
   await assert.rejects(service.call({action:'adapter.probe',refreshEnvironment:true}),/not both/)
  }
  latest={PATH:root,PATHEXT:'.EXE'}
  const removed=await service.call({action:'adapter.probe',refreshEnvironment:true})
  assert.equal(removed.entry,await realpath(fallback))
  const defaultLaunch=(await service.call({action:'adapter.launch'})).invocation
  assert.equal(defaultLaunch.environment.ICODE_PI_SCRIPT,undefined)
  assert.equal(defaultLaunch.environment.ICODE_OPENCODE_COMMAND,undefined)
  assert.equal(defaultLaunch.unsetEnvironment.includes(id==='pi'?'ICODE_PI_SCRIPT':'ICODE_OPENCODE_COMMAND'),true)
  failed=true
  await assert.rejects(service.call({action:'adapter.probe',refreshEnvironment:true}),/registry denied/)
  await assert.rejects(service.call({action:'adapter.launch'}),/registry denied/)
  const registry=new AgentAdapterRegistry([`agent-adapter-${id}`]),route:CallClientPlugin=async(_target,input)=>service.call(input)
  assert.equal((await registry.resolve(route,id)).id,id)
  await assert.rejects(registry.invoke(route,id,{action:'adapter.launch'}),/registry denied/)
  failed=false
  assert.equal(((await registry.invoke(route,id,{action:'adapter.probe',refreshEnvironment:true})) as {provider:{health:string}}).provider.health,'healthy')
 } finally {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})
caseTest('Codex and Pi adapters load, answer and dispose through the formal isolated Worker host', {category:'unit',reason:'Production IsolatedPlugin path loads actual adapter artifacts with zero old plugin dependencies and exercises registration, strict ownership and worker shutdown.',timeout:30000},async()=>{
 const {IsolatedPlugin}=await import('../../../../framework/shared/plugin-isolation/isolated-plugin.js'),{createPluginIsolationObservation}=await import('../../../../observability/telemetry/src/adapters/plugin-isolation.js')
 const root=await mkdtemp(join(tmpdir(),'teams-isolated-adapters-')),observed=observedTestContext('native-adapter-worker-test'),ctx=observed.context
 try{for(const [id,pack] of [['codex',packAgentAdapterCodex],['pi',packAgentAdapterPi]] as const){const artifact=await pack('1.0.0-test',join(root,`${id}.json`)),module=join(root,`${id}.mjs`);await writeFile(module,artifact.files['business.js']);const worker=await IsolatedPlugin.start(ctx,{observation:createPluginIsolationObservation(ctx),journalDirectory:join(root,'startup'),componentId:`agent-adapter-${id}`,version:'1.0.0-test',moduleUrl:pathToFileURL(module).href,config:{dataDir:join(root,id)}},5000,5000);try{assert.equal(await worker.invoke('health'),true);assert.equal(checkedAdapterDescription(await worker.invoke('call',[{action:'adapter.describe'}]),`agent-adapter-${id}`).id,id);await assert.rejects(worker.invoke('call',[{command:{action:'unknown.native.action'}}]),/invalid/i);await assert.rejects(worker.invoke('call',[{command:{action:'config.native.save',key:'settings',content:'{}',expectedRevision:'old',extra:'invalid'}}]),rejectedBeforeCommit(/invalid/i))}finally{await worker.dispose()}}}finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})
caseTest('DSH shares in-flight first probes and accepts metadata-only first execution', { category: 'unit', reason: 'A real isolated native launcher changes only its own timestamps while reporting a version; concurrent callers must execute it once and later calls must probe again.', timeout: 45_000 }, async () => {
 const root=await mkdtemp(join(tmpdir(),'dsh-first-probe-')),entry=join(root,process.platform==='win32'?'dsh.exe':'dsh'),counter=join(root,'count'),fixed=new Date('2026-01-01T00:00:00Z')
 try {
  await writeNativeExecutable(entry,`#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(${JSON.stringify(counter)},'x');fs.utimesSync(${JSON.stringify(entry)},${fixed.getTime()/1000},${fixed.getTime()/1000});setTimeout(()=>console.log('0.0.19'),60)`)
  await utimes(entry,fixed,fixed)
  const env={...process.env,ICODE_DSH_COMMAND:entry,DSH_HOME:join(root,'home')}
  const results=await Promise.all([probeDsh(env),probeDsh(env),probeDsh(env)])
  results.forEach(result=>assert.equal(result.provider.health,'healthy'))
  assert.equal(await readFile(counter,'utf8'),'x')
  results[0].provider.name='changed by consumer';assert.notEqual(results[1].provider.name,'changed by consumer')
  assert.equal((await probeDsh(env)).provider.health,'healthy');assert.equal(await readFile(counter,'utf8'),'xx')
 }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Packaged Pi adapter supports session.capture.list (>4MB no cap), session.export.*, and session.snapshot.* including usage.reasoning', {
  category: 'unit',
  reason: 'Real packed agent-adapter-pi bundle validates Pi v3 JSONL session discovery beyond 4 MiB, 256 KiB chunked streaming export, usage.reasoning token accounting, latest session_info title, and edit/write touchedFiles extraction.',
  timeout: 45_000,
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-pi-session-capture-')))
  const observed = observedTestContext('pi-session-capture-test')
  const ctx = observed.context
  try {
    const piDir = join(root, 'pi-agent')
    const repoDir = join(root, 'repo')
    await mkdir(piDir, { recursive: true })
    await mkdir(repoDir, { recursive: true })

    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: piDir }
    delete env.ICODE_PI_COMMAND
    delete env.ICODE_PI_SCRIPT
    const environment = new AgentEnvironment({ platform: 'linux', inherited: () => env })
    const artifact = await packAgentAdapterPi('2.0.0-test', join(root, 'pi-artifact.json'))
    assert.ok(artifact.manifest.peerActions?.includes('session.capture.list'))
    assert.ok(artifact.manifest.peerActions?.includes('session.snapshot.extract'))

    const modulePath = join(root, 'pi-adapter.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: Context) => factory(context, {}, environment)
    install.inject = ['observe']
    await ctx.plugin(install)
    const service = ctx.get('agent-adapter-pi') as {
      call(input: unknown, callPlugin?: CallClientPlugin, caller?: { componentId: string }): Promise<any>
    }
    const mgmtCaller = { componentId: 'agent-management' }
    const piOwner = { adapterId: 'pi', instanceId: 'pi', environment: 'local' as const }
    const installation = { id: 'pi', configRoot: piDir }

    const desc = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-pi')
    assert.equal(desc.workSessions, true)
    assert.deepEqual(desc.snapshotFormats, ['pi-session-jsonl'])
    assert.deepEqual(desc.sessionCapabilities, {
      capture: true,
      export: true,
      import: false,
      sessionIdFormat: 'uuid',
      canonicalToolId: 'pi',
      sessionEnvVars: ['PI_SESSION_ID'],
    })
    assert.ok(desc.actions.includes('session.capture.list'))
    assert.ok(desc.actions.includes('session.snapshot.extract'))

    await assert.rejects(
      service.call({ command: { action: 'session.capture.list', owner: piOwner }, installation }, undefined, { componentId: 'other' }),
      /requires agent-management/,
    )

    const emptyList = await service.call(
      { command: { action: 'session.capture.list', owner: piOwner }, installation },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(emptyList, { items: [] })

    const sessionsDir = join(piDir, 'sessions', '--repo-encoded--')
    await mkdir(sessionsDir, { recursive: true })
    const largeId = '11111111-2222-4333-8444-555555555555'
    const smallId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'

    const largeLines: string[] = [
      JSON.stringify({ type: 'session', version: 3, id: largeId, timestamp: '2026-12-09T10:00:00.000Z', cwd: repoDir }),
      JSON.stringify({ type: 'session_info', id: 'info-1', timestamp: '2026-12-09T10:00:01.000Z', name: 'Draft Title' }),
      JSON.stringify({ type: 'model_change', id: 'mc-1', timestamp: '2026-12-09T10:00:01.500Z', provider: 'deepseek', modelId: 'deepseek-reasoner' }),
      JSON.stringify({ type: 'message', id: 'm-1', timestamp: '2026-12-09T10:00:02.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Refactor session streaming parser' }] } }),
      JSON.stringify({
        type: 'message',
        id: 'm-2',
        timestamp: '2026-12-09T10:00:04.000Z',
        message: {
          role: 'assistant',
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          stopReason: 'toolUse',
          content: [
            { type: 'text', text: 'Applying edits now.' },
            { type: 'toolCall', id: 'tc-1', name: 'edit', arguments: { path: 'src/session-snapshot.ts' } },
            { type: 'toolCall', id: 'tc-2', name: 'write', arguments: { file_path: 'src/session-export.ts' } },
            { type: 'toolCall', id: 'tc-3', name: 'bash', arguments: { command: 'echo src/ignored.ts' } },
          ],
          usage: { input: 100, output: 50, reasoning: 40, cacheRead: 10, cacheWrite: 5, totalTokens: 165 },
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'm-3',
        timestamp: '2026-12-09T10:00:05.000Z',
        message: { role: 'toolResult', toolCallId: 'tc-1', toolName: 'edit', isError: false, content: [{ type: 'text', text: 'Edited successfully' }] },
      }),
      JSON.stringify({ type: 'session_info', id: 'info-2', timestamp: '2026-12-09T10:00:06.000Z', name: 'Final Pi Title' }),
    ]
    const bigText = 'x'.repeat(200_000)
    for (let i = 0; i < 22; i++) {
      largeLines.push(JSON.stringify({
        type: 'message',
        id: `pad-u-${i}`,
        timestamp: `2026-12-09T10:${String(10 + i).padStart(2, '0')}:00.000Z`,
        message: { role: 'user', content: `Turn ${i + 2}` },
      }))
      largeLines.push(JSON.stringify({
        type: 'message',
        id: `pad-a-${i}`,
        timestamp: `2026-12-09T10:${String(10 + i).padStart(2, '0')}:05.000Z`,
        message: { role: 'assistant', content: [{ type: 'text', text: bigText }], usage: { input: 10, output: 20, reasoning: 5, totalTokens: 35 } },
      }))
    }
    const largeContent = Buffer.from(largeLines.join('\n') + '\n', 'utf8')
    assert.ok(largeContent.length > 4_200_000, 'fixture must exceed legacy 4 MB cap')
    const largeFile = join(sessionsDir, `20261209T100000_${largeId}.jsonl`)
    await writeFile(largeFile, largeContent)

    const smallFile = join(sessionsDir, `20261209T090000_${smallId}.jsonl`)
    await writeFile(smallFile, [
      JSON.stringify({ type: 'session', version: 3, id: smallId, timestamp: '2026-12-09T09:00:00.000Z', cwd: repoDir }),
      JSON.stringify({ type: 'message', id: 's-1', timestamp: '2026-12-09T09:00:01.000Z', message: { role: 'user', content: 'Fallback title from first user message' } }),
    ].join('\n') + '\n')
    const oldTime = new Date('2026-12-09T09:00:00.000Z')
    await utimes(smallFile, oldTime, oldTime)

    const outsideFile = join(root, 'outside.jsonl')
    await writeFile(outsideFile, '{"type":"session","version":3,"id":"ffffffff-ffff-4fff-8fff-ffffffffffff","cwd":"/tmp"}\n')
    await symlink(outsideFile, join(sessionsDir, '20261209T110000_ffffffff-ffff-4fff-8fff-ffffffffffff.jsonl'))

    const page1 = await service.call(
      { command: { action: 'session.capture.list', owner: piOwner, limit: 1 }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(page1.items.length, 1)
    assert.equal(page1.items[0].sessionId, largeId)
    assert.equal(page1.items[0].sizeBytes, largeContent.length)
    assert.equal(page1.items[0].cwd, repoDir)
    assert.equal(page1.nextCursor, '1')

    const page2 = await service.call(
      { command: { action: 'session.capture.list', owner: piOwner, limit: 1, cursor: page1.nextCursor }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(page2.items.length, 1)
    assert.equal(page2.items[0].sessionId, smallId)
    assert.equal(page2.nextCursor, undefined)

    const filteredByTime = await service.call(
      { command: { action: 'session.capture.list', owner: piOwner, modifiedAfterMs: oldTime.getTime() + 1000 }, installation },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(filteredByTime.items.map((item: { sessionId: string }) => item.sessionId), [largeId])

    const caps = await service.call(
      { command: { action: 'session.export.capabilities' }, installation },
      undefined,
      mgmtCaller,
    )
    assert.equal(caps.format, 'pi-session-jsonl')
    assert.equal(caps.schemaVersion, 3)
    assert.deepEqual(caps.modes, ['full-stream'])
    assert.equal(caps.nativeImport, false)
    assert.equal(caps.source.sessionsRoot, join(piDir, 'sessions'))

    const opened = await service.call(
      { command: { action: 'session.export.open', sessionId: largeId, mode: 'full-stream', expectedOwner: piOwner }, installation },
      undefined,
      mgmtCaller,
    )
    const exportedChunks: Buffer[] = []
    let offset = 0
    let done = false
    let pageCount = 0
    let metadata: Record<string, unknown> | undefined
    while (!done) {
      const page = await service.call(
        { command: { action: 'session.export.read', handle: opened.handle, offset } },
        undefined,
        mgmtCaller,
      )
      pageCount++
      exportedChunks.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      done = page.done
      if (done) metadata = page.metadata
    }
    await service.call({ command: { action: 'session.export.close', handle: opened.handle } }, undefined, mgmtCaller)

    const exportedBytes = Buffer.concat(exportedChunks)
    const expectedSha = createHash('sha256').update(largeContent).digest('hex')
    assert.ok(pageCount > 16, '4.2 MiB file must stream across multiple 256 KiB pages')
    assert.equal(exportedBytes.length, largeContent.length)
    assert.equal(metadata?.format, 'pi-session-jsonl')
    assert.equal(metadata?.schemaVersion, 3)
    assert.equal(metadata?.sha256, expectedSha)
    assert.equal(metadata?.bytes, largeContent.length)

    const stagedFile = join(root, 'staged-pi.tmp')
    await writeFile(stagedFile, exportedBytes)

    const inspected = await service.call(
      { command: { action: 'session.snapshot.inspect', owner: piOwner, filePath: stagedFile } },
      undefined,
      mgmtCaller,
    )
    assert.equal(inspected.compatible, true)
    assert.equal(inspected.format, 'pi-session-jsonl')
    assert.equal(inspected.schemaVersion, 3)
    assert.equal(inspected.sessionId, largeId)
    assert.equal(inspected.title, 'Final Pi Title')
    assert.equal(inspected.turnCounter, 23)

    const smallInspected = await service.call(
      { command: { action: 'session.snapshot.inspect', owner: piOwner, filePath: smallFile } },
      undefined,
      mgmtCaller,
    )
    assert.equal(smallInspected.title, 'Fallback title from first user message')

    const verified = await service.call(
      {
        command: {
          action: 'session.snapshot.verify',
          format: 'pi-session-jsonl',
          filePath: stagedFile,
          expected: {
            sha256: expectedSha,
            bytes: largeContent.length,
            sessionId: largeId,
            schemaVersion: 3,
            checkpoint: inspected.checkpoint,
            cwd: repoDir,
          },
        },
      },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(verified, { ok: true })

    const msgs = await service.call(
      { command: { action: 'session.snapshot.read-messages', format: 'pi-session-jsonl', filePath: stagedFile, offset: 0, limit: 3 } },
      undefined,
      mgmtCaller,
    )
    assert.equal(msgs.messages.length, 3)
    assert.equal(msgs.messages[0].role, 'user')
    assert.equal(msgs.messages[1].role, 'assistant')
    assert.ok(msgs.messages[1].parts.some((p: { type: string; name?: string }) => p.type === 'tool-call' && p.name === 'edit'))
    assert.equal(msgs.messages[2].role, 'tool')
    assert.equal(msgs.next, 3)

    const extracted = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'pi-session-jsonl', filePath: stagedFile, maxEvents: 10, maxTurns: 10 } },
      undefined,
      mgmtCaller,
    )
    assert.equal(extracted.index.agentTool, 'pi')
    assert.equal(extracted.index.sourceFormat, 'pi-session-jsonl/v3')
    assert.equal(extracted.index.schemaVersion, 3)
    assert.equal(extracted.index.title, 'Final Pi Title')
    assert.equal(extracted.index.modelProvider, 'deepseek')
    assert.equal(extracted.index.modelId, 'deepseek-reasoner')
    assert.equal(extracted.index.totalTokens, 975)
    assert.equal(extracted.index.turnCount, 23)
    assert.deepEqual(extracted.domainTurnsPage.touchedFiles.sort(), ['src/session-export.ts', 'src/session-snapshot.ts'])
    assert.equal(extracted.eventsPage.events.length, 10)
    assert.equal(extracted.eventsPage.nextCursor, 10)
    assert.equal(extracted.domainTurnsPage.turns.length, 10)
    assert.equal(extracted.domainTurnsPage.nextCursor, 10)
    const firstAssistantEvent = extracted.eventsPage.events.find((e: { eventType: string }) => e.eventType === 'message.assistant')
    assert.equal(firstAssistantEvent.outputTokens, 90)
    assert.equal(firstAssistantEvent.inputTokens, 115)

    const piEventsOnly = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'pi-session-jsonl', filePath: stagedFile, eventCursor: 10, maxEvents: 10, skipTurns: true } },
      undefined,
      mgmtCaller,
    )
    assert.equal(piEventsOnly.eventsPage.events.length, 10)
    assert.equal(piEventsOnly.eventsPage.unparsedCount, 0)
    assert.equal(piEventsOnly.eventsPage.gapCount, 0)
    assert.deepEqual(piEventsOnly.domainTurnsPage, { turns: [], touchedFiles: [] })

    const piImplicitSkipTurns = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'pi-session-jsonl', filePath: stagedFile, eventCursor: 10, maxEvents: 5 } },
      undefined,
      mgmtCaller,
    )
    assert.equal(piImplicitSkipTurns.eventsPage.events.length, 5)
    assert.deepEqual(piImplicitSkipTurns.domainTurnsPage, { turns: [], touchedFiles: [] })

    const piTurnsOnly = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'pi-session-jsonl', filePath: stagedFile, turnCursor: 10, maxTurns: 10, skipEvents: true } },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(piTurnsOnly.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(piTurnsOnly.domainTurnsPage.turns.length, 10)
    assert.deepEqual(piTurnsOnly.domainTurnsPage.touchedFiles, [])

    const piImplicitSkipEvents = await service.call(
      { command: { action: 'session.snapshot.extract', format: 'pi-session-jsonl', filePath: stagedFile, turnCursor: 10, maxTurns: 5 } },
      undefined,
      mgmtCaller,
    )
    assert.deepEqual(piImplicitSkipEvents.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(piImplicitSkipEvents.domainTurnsPage.turns.length, 5)
    assert.deepEqual(piImplicitSkipEvents.domainTurnsPage.touchedFiles, [])
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Pi project sessions are discoverable before the first message and require an explicit native identity', {
  category: 'unit',
  reason: 'Project assignment exports the session immediately and continuation must never infer a missing header ID from the filename.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-project-'))
  try {
    const sessionId = await createPiProjectSession(root, root)
    const file = await locatePiSessionFile(piSessionsRoot(root), sessionId)
    assert.ok(file)
    assert.deepEqual(await readPiSessionHeader(file!, { requireHeaderId: true }), { sessionId, cwd: root, version: 3 })
    const lines = (await readFile(file!, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal(JSON.parse(lines[0]).type, 'session')
    await writeFile(file!, JSON.stringify({ type: 'session', version: 3, cwd: root }) + '\n')
    assert.equal((await readPiSessionHeader(file!, { requireHeaderId: true }))?.sessionId, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
