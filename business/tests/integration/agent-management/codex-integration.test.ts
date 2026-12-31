// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { chmod, mkdir, mkdtemp, realpath, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentInstanceStore } from '../../../foundation/agent-management/src/client/instances.js'
import { windowsCodexPackages } from '../../../domain/agent-adapter-codex/src/client/windows-installation.js'
import { codexCanConfigure, codexCanWrite } from '../../../domain/agent-adapter-codex/src/shared/codex-capabilities.js'
import { savedConfiguration, loadingResult } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { refreshCodexMcp } from '../../../domain/agent-adapter-codex/src/client/configuration-refresh.js'
import { extractCodexProviderEnvKeys, resolveCodexProcessEnvironment } from '../../../domain/agent-adapter-codex/src/client/process-env.js'
import { formatCodexTurnError } from '../../../domain/agent-adapter-codex/src/client/app-server.js'

caseTest('Codex npm Windows aliases resolve the verified platform package and reject mismatched metadata', {category:'unit',reason:'A temporary official npm alias layout verifies the native package identity without running a shell shim or changing an installed package.'},async()=>{
  for(const hoisted of [false,true]){
  const root=await mkdtemp(join(tmpdir(),'teams-codex-npm-')),shim=join(root,'codex.cmd'),pkg=join(root,'node_modules','@openai','codex'),native=join(hoisted?root:pkg,'node_modules','@openai','codex-win32-x64'),engine=join(native,'vendor','x86_64-pc-windows-msvc','bin','codex.exe')
  try{
    await mkdir(join(pkg,'bin'),{recursive:true});await writeFile(join(pkg,'bin','codex.js'),'// official entry fixture')
    await mkdir(join(native,'vendor','x86_64-pc-windows-msvc','bin'),{recursive:true});await writeFile(engine,'native fixture');await writeFile(shim,'node_modules\\@openai\\codex\\bin\\codex.js')
    await writeFile(join(pkg,'package.json'),JSON.stringify({name:'@openai/codex',version:'0.160.1',bin:{codex:'bin/codex.js'},optionalDependencies:{'@openai/codex-win32-x64':'npm:@openai/codex@0.160.1-win32-x64'}}))
    const metadata={name:'@openai/codex',version:'0.160.1-win32-x64',os:['win32'],cpu:['x64']};await writeFile(join(native,'package.json'),JSON.stringify(metadata))
    assert.equal(await resolveCodexNpmEngine(shim,{platform:'win32',arch:'x64'}),await realpath(engine))
    if (process.platform==='win32' && process.arch==='x64') {
      const { inspectCodexConfiguration } = await import('../../../domain/agent-adapter-codex/src/client/installation.js')
      const { analysisProcesses } = await import('@icode-teams/plugin-sdk/node')
      await writeNativeExecutable(engine, [
        "if (process.argv[2]==='--version') console.log('codex-cli 0.160.1')",
        "else require('node:fs').writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)))",
      ].join('\n'))
      const checked = await inspectCodexConfiguration(shim)
      assert.equal(checked.entry,await realpath(engine))
      const cwd=join(root,'source with spaces')
      await mkdir(cwd)
      const args=['exec','-C',cwd,'第一行 "quoted" & %PATH%\n第二行\\']
      const manager=analysisProcesses(15000)
      try {
        await writeFile(cwd+'.ready','')
        await manager.run(cwd,execute=>execute(checked.entry,args,process.env))
        assert.deepEqual(JSON.parse(await readFile(join(cwd,'argv.json'),'utf8')),args)
        await writeFile(cwd+'.ready','')
        await assert.rejects(manager.run(cwd,execute=>execute(shim,args,process.env)),/resolved executable/)
      } finally { await manager.dispose() }
    }
    await writeFile(join(native,'package.json'),JSON.stringify({...metadata,version:'0.155.1-win32-x64'}));await assert.rejects(resolveCodexNpmEngine(shim,{platform:'win32',arch:'x64'}),/引擎包身份无效/)
    await writeFile(join(native,'package.json'),JSON.stringify(metadata));await writeFile(shim,'unrelated executable');await assert.rejects(resolveCodexNpmEngine(shim,{platform:'win32',arch:'x64'}),/入口身份/)
  }finally{await rm(root,{recursive:true,force:true})}
  }
})

caseTest('Codex App uses its engine version and retains installation identity after update', {category:'unit',reason:'Distinct App and engine versions test capability gates and stable adoption identity across versioned installation paths without modifying a real installation.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-identity-')),store=new AgentInstanceStore(root)
  try{
    const base={kind:'app' as const,entry:join(root,'v1','ChatGPT.exe'),target:join(root,'v1','ChatGPT.exe'),version:'26.1.0',installationIdentity:'OpenAI.Codex_2p2nqsd0c76g0',configRoot:join(root,'config'),checkedAt:new Date().toISOString(),status:'external-app' as const,engine:{entry:join(root,'v1','codex.exe'),target:join(root,'v1','codex.exe'),version:'0.160.1'}}
    assert.equal(codexCanConfigure(base as any),true);assert.equal(codexCanWrite(base as any),true)
    assert.equal(codexCanWrite({...base,engine:{...base.engine,version:'0.175.0'}} as any),true)
    assert.equal(codexCanWrite({...base,engine:{...base.engine,version:'0.154.0'}} as any),false)
    const first=await store.adopt('codex',base,base.target)
    const updated={...base,entry:join(root,'v2','ChatGPT.exe'),target:join(root,'v2','ChatGPT.exe'),version:'26.2.0'}
    const next=await store.adopt('codex',updated,updated.target)
    assert.equal(next.id,first.id);assert.equal((await store.list()).length,1)
    const cli=await store.adopt('codex',{...base,kind:'cli',installationIdentity:'cli:other',entry:join(root,'cli.exe'),target:join(root,'cli.exe')},join(root,'cli.exe'))
    assert.notEqual(cli.id,first.id);assert.equal((await store.list()).length,2)
    await store.refresh('codex',{...next,version:'26.3.0'},next)
    await assert.rejects(store.refresh('codex',{...next,version:'26.4.0'},next),/旧复核结果未写入/)
    assert.equal((await store.list('codex')).find(row=>row.installation.id===next.id)!.installation.version,'26.3.0')
    assert.deepEqual(await windowsCodexPackages(async()=>'[]'),[])
    await assert.rejects(windowsCodexPackages(async()=>'{}'),/查询结果无效/)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex MCP reload targets owning threads and never promotes query success to verified loading', {category:'unit',reason:'Injected App Server requests distinguish queued refresh, partial failure and discovery from evidence tied to a saved revision and runtime session.'},async()=>{
  const change=savedConfiguration({tool:'codex',instance:'fixture',scope:'user'},'mcp','revision-1'),calls:Array<[string,unknown]>=[]
  const target={sessions:['thread-one'],engineVersion:'0.160.1',request:async(method:string,params:unknown)=>{calls.push([method,params]);return method==='mcpServerStatus/list'?{data:[],nextCursor:null}:{}}}
  const queued=await refreshCodexMcp(change,'0.160.1',[target]);assert.equal(queued.state,'pending');assert.equal(queued.operationId,change.operationId)
  assert.deepEqual(calls.map(row=>row[0]),['config/mcpServer/reload','mcpServerStatus/list']);assert.equal(calls[0][1],null);assert.equal((calls[1][1] as any).threadId,'thread-one')
  const partial=await refreshCodexMcp(change,'0.160.1',[target,{sessions:['thread-two'],request:async()=>{throw new Error('offline')}}]);assert.equal(partial.state,'unconfirmed');assert.equal(partial.revision,'revision-1')
  assert.equal((await refreshCodexMcp(change,'unknown',[target])).state,'unconfirmed')
  calls.length=0;const newer=await refreshCodexMcp(change,'0.175.0',[{...target,engineVersion:'0.175.0'}]);assert.equal(newer.state,'pending');assert.equal(calls.length,2)
  calls.length=0;const incompatible=await refreshCodexMcp(change,'0.160.1',[{...target,engineVersion:'0.154.0'}]);assert.equal(incompatible.state,'unconfirmed');assert.equal(calls.length,0)
  assert.throws(()=>loadingResult(change,'verified','query succeeded'),/Load evidence/)
  assert.throws(()=>loadingResult(change,'verified','wrong revision',[{processId:'process',sessionId:'thread',revision:'old',checkedAt:new Date().toISOString(),method:'read'}]),/Load evidence/)
})
import { inspectCodex, resolveCodexNpmEngine } from '../../../domain/agent-adapter-codex/src/client/installation.js'
import { CodexChat } from '../../../domain/agent-adapter-codex/src/client/chat.js'
import { readCodexConfiguration } from '../../../domain/agent-adapter-codex/src/client/configuration.js'
import { CodexAppServer, CodexRpcError } from '../../../domain/agent-adapter-codex/src/client/app-server.js'
import { codexAgentLayers } from '../../../domain/agent-adapter-codex/src/client/agent-discovery.js'
import { CodexConfigurationReader } from '../../../domain/agent-adapter-codex/src/client/configuration.js'

const fakeCodex = `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('codex-cli 0.153.0\\n'); process.exit(0) }
if (!process.argv.includes('app-server')) process.exit(3)
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
    if (!line) continue
    const request = JSON.parse(line)
    if (request.method === 'initialize') process.stdout.write(JSON.stringify({ id: request.id, result: { userAgent: 'fake-codex' } }) + '\\n')
    if (request.method === 'account/read') process.stdout.write(JSON.stringify({ id: request.id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt' } } }) + '\\n')
    if (request.method === 'config/read') process.stdout.write(JSON.stringify({ id: request.id, result: { config: { model: 'test-model', sandbox_mode: 'workspace-write', secret_value: 'must-not-return' }, origins: {} } }) + '\\n')
    if (request.method === 'skills/list') process.stdout.write(JSON.stringify({ id: request.id, result: { data: [{ cwd: '/test', errors: [], skills: [{ name: 'example', path: '/test/skills/example', enabled: true, scope: 'user', description: '' }] }] } }) + '\\n')
    if (request.method === 'mcpServerStatus/list') process.stdout.write(JSON.stringify({ id: request.id, result: { data: [{ name: 'example-server', tools: { search: {} }, authStatus: 'notRequired', resourceTemplates: [], resources: [] }], nextCursor: null } }) + '\\n')
    if (request.method === 'thread/start') {
      if (request.params?.approvalPolicy !== 'never' || request.params?.sandbox !== 'read-only') process.exit(4)
      process.stdout.write(JSON.stringify({ id: request.id, result: { thread: { id: 'thread-1' } } }) + '\\n')
    }
    if (request.method === 'turn/start') {
      process.stdout.write(JSON.stringify({ id: request.id, result: { turn: { id: 'turn-1' } } }) + '\\n')
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ method: 'item/agentMessage/delta', params: { delta: 'Hello from Codex' } }) + '\\n')
        process.stdout.write(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }) + '\\n')
      }, 25)
    }
  }
})
`

caseTest('Codex close during environment resolution cannot launch a replacement process afterwards', {
  category: 'unit', reason: 'Connection startup now awaits an environment snapshot; a concurrent close must finish without creating an unowned App Server after disposal.',
}, async () => {
  const { CodexAppServer } = await import('../../../domain/agent-adapter-codex/src/client/app-server.js')
  const connection = new CodexAppServer(process.execPath, tmpdir())
  const starting = connection.start()
  const failed = assert.rejects(starting, /closed during startup/)
  await connection.close()
  await failed
})

caseTest('Codex shared light connections keep directory identity and use each request deadline', {category:'unit',reason:'Portable native processes read relative files from two directories; an active Hook keeps the first process alive beyond its initial deadline while a later model refresh must use its own budget and isolated snapshot.',timeout:15000},async()=>{
  const {setTimeout:delay}=await import('node:timers/promises')
  const root=await mkdtemp(join(tmpdir(),'codex-light-context-')),one=join(root,'one'),two=join(root,'two'),reader=new CodexConfigurationReader(process.execPath,root)
  try{
    await mkdir(one);await mkdir(two)
    const script=String.raw`const fs=require('node:fs');let buffer='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{buffer+=chunk;let index;while((index=buffer.indexOf('\n'))>=0){const request=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);const send=result=>process.stdout.write(JSON.stringify({id:request.id,result})+'\n');if(request.method==='initialize')send({userAgent:'fixture'});else if(request.method==='config/read')setTimeout(()=>send({config:{model:fs.readFileSync('snapshot','utf8')}}),50);else if(request.method==='hooks/list')setTimeout(()=>send({data:[]}),2000)}});`
    for(const [directory,value] of [[one,'first'],[two,'second']]){await writeFile(join(directory,'app-server'),script);await writeFile(join(directory,'snapshot'),value)}
    const first=await reader.read('model',one,false,Date.now()+1500);assert.equal(first.model,'first');first.model='caller-mutation';assert.equal((await reader.read('model',one)).model,'first')
    const hook=reader.read('hook',one,false,Date.now()+5000);await delay(1600)
    await writeFile(join(one,'snapshot'),'updated')
    const [updated,other]=await Promise.all([reader.read('model',one,true,Date.now()+5000),reader.read('model',two,true,Date.now()+5000)])
    assert.equal(updated.model,'updated');assert.equal(other.model,'second');await hook
    await reader.dispose();await assert.rejects(reader.layers(one),/reader is closed/)
  }finally{await reader.dispose();await rm(root,{recursive:true,force:true})}
})

caseTest('Codex protocol diagnostics distinguish initialization, query, exit and malformed responses without stderr disclosure', {category:'unit',reason:'Isolated native stdio processes reproduce each failure phase and verify machine-readable errors without extending production timeouts.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-diagnostics-'))
  try{
    for(const mode of ['initialization-timeout','query-timeout','process-exited','protocol-error'] as const){
      const entry=join(root,'codex-'+mode+(process.platform==='win32'?'.exe':''))
      const source=mode==='initialization-timeout'?fakeCodex.replace("if (request.method === 'initialize') process.stdout.write", "if (false) process.stdout.write"):mode==='process-exited'?fakeCodex.replace("if (request.method === 'initialize') process.stdout.write", "if (request.method === 'initialize') { console.error('Bearer private-token');process.exit(7) }; if (false) process.stdout.write"):mode==='protocol-error'?fakeCodex.replace("if (request.method === 'initialize') process.stdout.write", "if (request.method === 'initialize') {console.log('malformed-protocol');continue}; if(false) process.stdout.write"):fakeCodex
      await writeNativeExecutable(entry,source);await chmod(entry,0o755)
      const rpc=new CodexAppServer(entry,root,undefined,undefined,{initializeMs:mode==='initialization-timeout'?200:5000})
      try{await assert.rejects(async()=>{await rpc.start();if(mode==='query-timeout')await rpc.request('fixture/no-response',{},100)},error=>{assert.ok(error instanceof CodexRpcError);assert.equal(error.code,mode);assert.ok(error.method===('query-timeout'===mode?'fixture/no-response':'initialize'));assert.ok(!error.message.includes('private-token'));return true})}finally{await rpc.close()}
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex explicit MCP query follows cursors and omits resource detail under the verified protocol', {category:'unit',reason:'Two native pages verify actual cursor traversal and release-specific detail selection rather than dropping later servers or retrying a different protocol.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-mcp-pages-'))
  try{
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex')
    const script=fakeCodex.replace("if (request.method === 'mcpServerStatus/list') process.stdout.write(JSON.stringify({ id: request.id, result: { data: [{ name: 'example-server', tools: { search: {} }, authStatus: 'notRequired', resourceTemplates: [], resources: [] }], nextCursor: null } }) + '\\n')", "if (request.method === 'mcpServerStatus/list') { if(request.params.detail!=='toolsAndAuthOnly')process.exit(8);process.stdout.write(JSON.stringify({id:request.id,result:{data:[{name:request.params.cursor?'second':'first',tools:{tool:{}},runtimeStatus:'connected'}],nextCursor:request.params.cursor?null:'next-page'}})+'\\n') }")
    assert.notEqual(script,fakeCodex);await writeNativeExecutable(entry,script);await chmod(entry,0o755)
    const result=await readCodexConfiguration(entry,root,'mcp',root,'0.161.0')
    assert.deepEqual(result.mcpServers?.map(row=>row.name),['first','second']);assert.equal(result.diagnostics?.filter(row=>row.method==='mcpServerStatus/list').length,2);assert.equal(result.cwd,root)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex project discovery distinguishes enabled layers from disabled declarations and keeps source diagnostics', {category:'unit',reason:'Native protocol fixtures check project trust filtering and independent Skill/MCP diagnostics without converting failed discovery into an empty result.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-native-sources-'))
  try{
    const cwd=join(root,'project');await mkdir(cwd)
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex'),layers=[{name:{type:'user',file:join(root,'config.toml')},config:{},version:'1'},{name:{type:'project',dotCodexFolder:join(cwd,'.codex')},config:{},version:'1'},{name:{type:'project',dotCodexFolder:join(root,'.codex')},disabledReason:'untrusted',config:{},version:'1'}]
    const script=fakeCodex.replace("if (request.method === 'config/read') process.stdout.write",`if(request.method==='config/read'&&request.params.includeLayers){process.stdout.write(JSON.stringify({id:request.id,result:{config:{},layers:${JSON.stringify(layers)}}})+'\\n');continue};if (request.method === 'config/read') process.stdout.write`).replace('errors: [], skills:',"errors: [{path:'/fixture/broken/SKILL.md',message:'invalid frontmatter'}], skills:").replace("tools: { search: {} }, authStatus:","tools: {}, toolsError:'Bearer fixture-private-token',pluginId:'plugin-one',authStatus:")
    await writeNativeExecutable(entry,script);await chmod(entry,0o755)
    assert.deepEqual(await codexAgentLayers(entry,root,cwd),[{root,scope:'user'},{root:join(root,'.codex'),scope:'project',enabled:false,disabledReason:'untrusted'},{root:join(cwd,'.codex'),scope:'project'}])
    const skills=await readCodexConfiguration(entry,root,'skill',root);assert.equal(skills.skills?.length,1);assert.match(skills.skillDiagnostics?.[0]??'',/broken.*invalid frontmatter/)
    const mcp=await readCodexConfiguration(entry,root,'mcp',root);assert.equal(mcp.mcpServers?.[0].tools,undefined);assert.equal(mcp.mcpServers?.[0].toolsError,'原生工具发现失败（未返回工具清单）');assert.equal(JSON.stringify(mcp).includes('fixture-private-token'),false);assert.equal(mcp.mcpServers?.[0].pluginId,'plugin-one')
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Concurrent Codex configuration queries share file identity checks without probing the account', {category:'unit',reason:'The packed adapter and real version/account fixture prove simultaneous reads preserve the executable target/version/root check without launching a verification process per category or caching later checks.',timeout:30000},async()=>{
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js'),{packAgentAdapterCodex}=await import('../../../domain/agent-adapter-codex/pack.js'),{importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js'),{pathToFileURL}=await import('node:url')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-verification-')),previous=process.env.CODEX_HOME,observed=observedTestContext('codex-verification')
  try{
    process.env.CODEX_HOME=root
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex'),log=join(root,'verification.log')
    const script=fakeCodex.replace("if (process.argv.includes('--version')) {",`if (process.argv.includes('--version')) { require('node:fs').appendFileSync(${JSON.stringify(log)},'verified\\n');`).replace("if (request.method === 'account/read') process.stdout.write",`if(request.method==='account/read')throw Error('Configuration must not probe the account');if (false) process.stdout.write`)
    await writeNativeExecutable(entry,script);await chmod(entry,0o755);await writeFile(join(root,'config.toml'),'model="fixture-model"\n')
    const artifact=await packAgentAdapterCodex('test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state')})
    const service=observed.context.get('agent-adapter-codex') as {call(input:unknown):Promise<unknown>},installation={id:'12345678-1234-1234-1234-123456789abc',kind:'cli',entry,target:await realpath(entry),version:'0.153.0',configRoot:root,status:'ready',checkedAt:new Date().toISOString()}
    const read=(category:'model'|'skill'|'mcp')=>service.call({command:{action:'codex.config.category',id:installation.id,category,cwd:root},installation})
    await Promise.all([read('model'),read('skill'),read('mcp')]);assert.equal((await readFile(log,'utf8')).trim().split('\n').length,1)
    await read('model');assert.equal((await readFile(log,'utf8')).trim().split('\n').length,2)
  }finally{await observed.context.fiber.dispose();if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(root,{recursive:true,force:true})}
})

caseTest('A held Codex trust query cannot block independent file declarations', {category:'unit',reason:'The actual packed adapter waits on native config layers while a second request reads the declared TOML. Native network waiting must not own the file lock used for scoped reads and atomic writes.',timeout:15000},async()=>{
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js'),{packAgentAdapterCodex}=await import('../../../domain/agent-adapter-codex/pack.js'),{importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js'),{pathToFileURL}=await import('node:url')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-trust-lock-')),previous=process.env.CODEX_HOME,observed=observedTestContext('codex-trust-lock')
  const entered=join(root,'query-entered'),release=join(root,'query-release');let pending:Promise<unknown>|undefined
  try{
    process.env.CODEX_HOME=root
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex'),script=fakeCodex.replaceAll('0.153.0','0.161.0').replace("if (request.method === 'config/read') process.stdout.write",`if(request.method==='config/read'&&request.params.includeLayers){require('node:fs').writeFileSync(${JSON.stringify(entered)},'entered');const timer=setInterval(()=>{if(!require('node:fs').existsSync(${JSON.stringify(release)}))return;clearInterval(timer);process.stdout.write(JSON.stringify({id:request.id,result:{config:{},layers:[]}})+'\\n')},10);continue};if (request.method === 'config/read') process.stdout.write`)
    await writeNativeExecutable(entry,script);await chmod(entry,0o755);await writeFile(join(root,'config.toml'),'model="declared-model"\n')
    const artifact=await packAgentAdapterCodex('test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state')})
    const service=observed.context.get('agent-adapter-codex') as {call(input:unknown):Promise<any>},installation={id:'12345678-1234-1234-1234-123456789abc',kind:'cli',entry,target:await realpath(entry),version:'0.161.0',configRoot:root,status:'ready',checkedAt:new Date().toISOString()}
    pending=service.call({command:{action:'agent.files.list',target:{tool:'codex',id:installation.id},cwd:root},installation});void pending.catch(()=>{})
    const waitUntil=Date.now()+5000
    while(true){try{await readFile(entered);break}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT'||Date.now()>=waitUntil)throw error;await new Promise(resolve=>setTimeout(resolve,10))}}
    let timer:NodeJS.Timeout|undefined
    try{
      const declared=await Promise.race([service.call({command:{action:'config.native.read',id:installation.id,key:'user_config'},installation}),new Promise<never>((_resolve,reject)=>{timer=setTimeout(()=>reject(Error('File declaration blocked behind native trust query')),1000)})])
      assert.match(declared.document.content,/declared-model/)
    }finally{clearTimeout(timer);await writeFile(release,'release')}
    const result=await pending as {inventory:{roles:unknown[]}};assert.deepEqual(result.inventory.roles,[])
  }finally{await writeFile(release,'release');await pending?.catch(()=>{});await observed.context.fiber.dispose();if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(root,{recursive:true,force:true})}
})

caseTest('Codex configuration shares its deadline across identity verification and native MCP phases', {category:'unit',reason:'The real packed adapter runs deliberately slow CLI identity and native initialization phases and a held status query. It must return a classified timeout before the host deadline, then accept another file read without restarting.',timeout:45000},async()=>{
  const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js'),{packAgentAdapterCodex}=await import('../../../domain/agent-adapter-codex/pack.js'),{importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js'),{pathToFileURL}=await import('node:url')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-budget-')),previous=process.env.CODEX_HOME,observed=observedTestContext('codex-budget')
  try{
    process.env.CODEX_HOME=root
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex')
    const script=fakeCodex.split('\n').map(line=>line.includes("if (process.argv.includes('--version'))")?"if(process.argv.includes('--version')){setTimeout(()=>{process.stdout.write('codex-cli 0.153.0\\n');process.exit(0)},3000);return}":line.includes("if (request.method === 'initialize')")?line.replace('process.stdout.write','setTimeout(()=>process.stdout.write')+',4000)':line.includes("if (request.method === 'account/read')")?line.replace('process.stdout.write','setTimeout(()=>process.stdout.write')+',3000)':line.replace("if (request.method === 'mcpServerStatus/list')",'if (false)')).join('\n')
    await writeNativeExecutable(entry,script);await chmod(entry,0o755);await writeFile(join(root,'config.toml'),'model="fixture-model"\n')
    const artifact=await packAgentAdapterCodex('test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state')})
    const service=observed.context.get('agent-adapter-codex') as {call(input:unknown):Promise<any>},installation={id:'12345678-1234-1234-1234-123456789abc',kind:'cli',entry,target:await realpath(entry),version:'0.153.0',configRoot:root,status:'ready',checkedAt:new Date().toISOString()},started=performance.now()
    await assert.rejects(service.call({command:{action:'codex.config.category',id:installation.id,category:'mcp',cwd:root},installation}),error=>{assert.equal((error as CodexRpcError).code,'query-timeout');assert.equal((error as CodexRpcError).method,'mcpServerStatus/list');assert.ok((error as CodexRpcError).elapsedMs<19500,'version verification and initialization consume the shared query budget');return true})
    const elapsed=performance.now()-started;assert.ok(elapsed>=24000&&elapsed<29000,`native phases must fit the 30s host budget: ${elapsed}ms`)
    const next=await service.call({command:{action:'config.native.read',id:installation.id,key:'user_config'},installation});assert.match(next.document.content,/fixture-model/)
  }finally{await observed.context.fiber.dispose();if(previous===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previous;await rm(root,{recursive:true,force:true})}
})

caseTest('Codex discovery, verification and explicit adoption preserve the selected executable', { category: 'unit', reason: 'Isolated executable fixture checks real file probing, App Server handshake, stored instance identity and target-change rejection.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-test-'))
  try {
    await mkdir(join(root,'real'))
    const executable = join(root,'real',process.platform==='win32'?'codex.exe':'codex')
    const entry = process.platform==='win32'?join(root,'alias','codex.exe'):join(root,'codex')
    await writeNativeExecutable(executable, fakeCodex)
    await chmod(executable, 0o755)
    if(process.platform==='win32')await symlink(join(root,'real'),join(root,'alias'),'junction');else await symlink(executable,entry)
    const store = new AgentInstanceStore(join(root, 'state'))
    assert.deepEqual(await store.list(), [])
    const checked = await inspectCodex('cli', entry)
    assert.equal(checked.version, '0.153.0')
    assert.equal(checked.target, await realpath(executable))
    const adopted = await store.adopt('codex', await inspectCodex('cli', entry), checked.target, checked.version)
    assert.equal((await store.list())[0].installation.id, adopted.id)
    assert.equal((await store.adopt('codex', await inspectCodex('cli', entry), checked.target, checked.version)).id, adopted.id)
    await assert.rejects(store.adopt('codex', await inspectCodex('cli', entry), join(root, 'another-target'), checked.version), /changed/)
    await store.remove('codex', adopted.id)
    assert.deepEqual(await store.list(), [])
    await writeFile(join(root, 'state', 'agent-instances.json'), '{bad json')
    await assert.rejects(store.list())
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Codex read-only App Server session stays bound to one installation', { category: 'unit', reason: 'Isolated stdio protocol fixture validates initialize, thread and turn events without contacting a real account or changing product data.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-chat-'))
  try {
    const entry = join(root,process.platform==='win32'?'codex.exe':'codex')
    await writeNativeExecutable(entry, fakeCodex)
    await chmod(entry, 0o755)
    const session = new CodexChat({ id: 'instance-one', entry, configRoot: root })
    try {
      const pending = session.send('Hello')
      assert.equal(session.snapshot().installationId, 'instance-one')
      const first = await pending
      assert.equal(first.threadId, 'thread-1')
      for (let index = 0; index < 50 && session.snapshot().status === 'streaming'; index++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(session.snapshot().status, 'idle')
      assert.equal(session.snapshot().messages.at(-1)?.text, 'Hello from Codex')
      await session.stop()
      assert.equal(session.snapshot().status, 'stopped')
      await assert.rejects(session.send('again'), /stopped/)
    } finally { await session.dispose() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Codex Skill aliases retain native addresses and report unresolved source identity independently', {category:'unit',reason:'A real stdio App Server fixture returns canonical and linked Skill paths plus a missing file; physical-source grouping retains every native ID and reports the failed identity check without losing valid discovery.',timeout:30000},async()=>{
  const {mkdir,symlink,realpath}=await import('node:fs/promises')
  const {skillInventoryCounts}=await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const {codexConfigurationPort}=await import('../../../domain/agent-adapter-codex/src/client/ui/configuration-port.js')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-skill-identities-'))
  try{
    const directory=join(root,'skills','review'),alias=join(root,'alias'),path=join(directory,'SKILL.md')
    await mkdir(directory,{recursive:true});await writeFile(path,'# Review\n');await symlink(directory,alias,process.platform==='win32'?'junction':'dir')
    const skills=[{name:'review',path,enabled:true,scope:'user'},{name:'review',path:join(alias,'SKILL.md'),enabled:true,scope:'repo'},{name:'broken',path:join(root,'missing','SKILL.md'),enabled:true,scope:'user'}]
    const original="[{ name: 'example', path: '/test/skills/example', enabled: true, scope: 'user', description: '' }]"
    assert.ok(fakeCodex.includes(original))
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex');await writeNativeExecutable(entry,fakeCodex.replace(original,JSON.stringify(skills)));await chmod(entry,0o755)
    const configuration=await readCodexConfiguration(entry,root,'skill',root)
    assert.equal(configuration.skills!.length,3)
    const actual=await realpath(path)
    assert.equal(configuration.skills![0]!.canonicalSourceId,process.platform==='win32'?actual.toLowerCase():actual)
    assert.equal(configuration.skills![0]!.canonicalSourceId,configuration.skills![1]!.canonicalSourceId)
    assert.notEqual(configuration.skills![0]!.sourceKey,configuration.skills![1]!.sourceKey)
    assert.equal(configuration.skills![2]!.canonicalSourceId,undefined)
    assert.match(configuration.skillDiagnostics!.join('\n'),/missing.*Skill source identity could not be resolved/)
    const port=codexConfigurationPort('fixture',async()=>({configuration}) as any),resources=await port.list('skill',root)
    assert.deepEqual(skillInventoryCounts(resources),{count:2,sources:2})
    assert.equal(resources[1]!.source,join(alias,'SKILL.md'))
    assert.equal(port.issues!('skill',root).length,1)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex configuration read exposes only verified summary fields', { category: 'unit', reason: 'Isolated App Server fixture returns an effective config with a secret and verifies the UI projection omits it.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-config-'))
  try {
    const entry = join(root,process.platform==='win32'?'codex.exe':'codex')
    await writeNativeExecutable(entry, fakeCodex)
    await chmod(entry, 0o755)
    const summary = await readCodexConfiguration(entry, root)
    assert.equal(summary.model, 'test-model')
    assert.equal(summary.skills[0].name, 'example')
    assert.equal(summary.mcpServers[0].tools, 1)
    assert.equal(JSON.stringify(summary).includes('must-not-return'), false)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Codex model and Skill reads never request the MCP runtime inventory', {category:'unit',reason:'Native stdio fixture terminates if MCP is requested, proving independent effective model and Skill reads cannot wait on MCP startup.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-codex-category-'))
  try {
    const entry=join(root,process.platform==='win32'?'codex.exe':'codex')
    await writeNativeExecutable(entry,fakeCodex.replace("if (request.method === 'mcpServerStatus/list') process.stdout.write", "if (request.method === 'mcpServerStatus/list') process.exit(9); if (false) process.stdout.write"))
    await chmod(entry,0o755)
    const model=await readCodexConfiguration(entry,root,'model')
    assert.equal(model.model,'test-model')
    assert.equal('skills' in model,false)
    assert.equal('mcpServers' in model,false)
    const skill=await readCodexConfiguration(entry,root,'skill')
    assert.equal(skill.skills?.[0].name,'example')
    assert.equal('mcpServers' in skill,false)
    await assert.rejects(readCodexConfiguration(entry,root,'mcp'),/exit|closed/i)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex configuration reader shares light requests and isolates paginated MCP discovery', {category:'unit',reason:'A portable Node stdio process records actual process identities, cwd and requests to prove connection reuse, MCP isolation, pagination and explicit freshness.',timeout:30000},async()=>{
  const {mkdir,readFile}=await import('node:fs/promises')
  const {CodexConfigurationReader}=await import('../../../domain/agent-adapter-codex/src/client/configuration.js')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-read-window-')),reader=new CodexConfigurationReader(process.execPath,root)
  try{
    await mkdir(join(root,'skills'))
    await writeFile(join(root,'snapshot'),'first-model')
    await writeFile(join(root,'app-server'),String.raw`
const fs=require('node:fs');let buffer='';
process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{buffer+=chunk;let index;while((index=buffer.indexOf('\n'))>=0){const request=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);fs.appendFileSync('requests',JSON.stringify({method:request.method,pid:process.pid,cwd:process.cwd(),params:request.params})+'\n');let result;
if(request.method==='initialize')result={userAgent:'fixture'};
else if(request.method==='config/read')result={config:{model:fs.readFileSync('snapshot','utf8')}};
else if(request.method==='skills/list')result={data:[{cwd:process.cwd(),skills:[]}]};
else if(request.method==='mcpServerStatus/list')result={data:[{name:request.params.cursor?'second':'first',tools:{search:{}},runtimeStatus:'ready'}],nextCursor:request.params.cursor?null:'page-2'};
if(result)process.stdout.write(JSON.stringify({id:request.id,result})+'\n');}});
`)
    const [model,skills,mcp]=await Promise.all([reader.read('model',root),reader.read('skill',root),reader.read('mcp',root)])
    assert.equal(model.model,'first-model');assert.deepEqual(skills.skills,[]);assert.deepEqual(mcp.mcpServers?.map(server=>server.name),['first','second'])
    const requests=(await readFile(join(root,'requests'),'utf8')).trim().split('\n').map(line=>JSON.parse(line) as {method:string;pid:number;cwd:string;params?:{cwd?:string}})
    assert.equal(requests.filter(request=>request.method==='initialize').length,2)
    assert.equal(requests.find(request=>request.method==='config/read')!.pid,requests.find(request=>request.method==='skills/list')!.pid)
    assert.notEqual(requests.find(request=>request.method==='config/read')!.pid,requests.find(request=>request.method==='mcpServerStatus/list')!.pid)
    assert.equal(requests.find(request=>request.method==='config/read')!.params?.cwd,root)
    await writeFile(join(root,'snapshot'),'second-model')
    assert.equal((await reader.read('model',root)).model,'first-model')
    assert.equal((await reader.read('model',root,true)).model,'second-model')
  }finally{await reader.dispose();await rm(root,{recursive:true,force:true})}
})


caseTest('Codex configuration disposal closes an in-flight isolated MCP process', {category:'unit',reason:'A real portable stdio process acknowledges MCP discovery but never replies; adapter disposal must reject the pending read and stop its owned process.',timeout:5000},async()=>{
  const {readFile}=await import('node:fs/promises'),{setTimeout:delay}=await import('node:timers/promises')
  const {CodexConfigurationReader}=await import('../../../domain/agent-adapter-codex/src/client/configuration.js')
  const root=await mkdtemp(join(tmpdir(),'teams-codex-dispose-')),reader=new CodexConfigurationReader(process.execPath,root)
  try{
    await writeFile(join(root,'app-server'),String.raw`const fs=require('node:fs');let buffer='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{buffer+=chunk;let index;while((index=buffer.indexOf('\n'))>=0){const request=JSON.parse(buffer.slice(0,index));buffer=buffer.slice(index+1);if(request.method==='initialize')process.stdout.write(JSON.stringify({id:request.id,result:{userAgent:'fixture'}})+'\n');if(request.method==='mcpServerStatus/list')fs.writeFileSync('mcp-started','started');}});`)
    const pending=reader.read('mcp',root),outcome=pending.then(()=>false,()=>true)
    let started=false
    for(let attempt=0;attempt<100&&!started;attempt++){
      try{started=(await readFile(join(root,'mcp-started'),'utf8'))==='started'}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      if(!started)await delay(10)
    }
    assert.equal(started,true);await reader.dispose();assert.equal(await outcome,true)
    await assert.rejects(reader.read('model',root),/reader is closed/)
  }finally{await reader.dispose();await rm(root,{recursive:true,force:true})}
})

caseTest('Codex session export supports both adopted App and CLI instances, macOS bundled CLI layout, and launchd PATH resolution', {
  category: 'unit',
  reason: 'Verifies session.export.capabilities works for adopted Codex App and CLI installations, prefers ready CLI while honoring explicit expectedOwner, observes failures, resolves macOS ChatGPT.app codex-cli/bin/codex layout, and preserves/augments macOS PATH.',
  timeout: 30_000,
}, async () => {
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { packAgentAdapterCodex } = await import('../../../domain/agent-adapter-codex/pack.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { pathToFileURL } = await import('node:url')
  const { darwinAppBundledCliEntries } = await import('../../../domain/agent-adapter-codex/src/client/installation.js')
  const { resolveCodexProcessEnvironment } = await import('../../../domain/agent-adapter-codex/src/client/process-env.js')
  const { readManagedCodexInstances, selectExportCodexInstance } = await import('../../../domain/agent-adapter-codex/src/client/managed-instances.js')

  const bundledEntries = darwinAppBundledCliEntries('/Applications/ChatGPT.app')
  assert.deepEqual(bundledEntries, [
    join('/Applications/ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
    join('/Applications/ChatGPT.app', 'Contents', 'Resources', 'codex'),
  ])

  const root = await mkdtemp(join(tmpdir(), 'teams-codex-app-export-'))
  const observed = observedTestContext('codex-app-export')
  try {
    const darwinEnv = await resolveCodexProcessEnvironment({ HOME: root, PATH: '/usr/bin:/bin' }, 'darwin')
    const darwinPathParts = (darwinEnv.PATH ?? '').split(':')
    assert.equal(darwinPathParts[0], '/usr/bin')
    assert.equal(darwinPathParts[1], '/bin')
    assert.ok(darwinPathParts.includes('/opt/homebrew/bin'))
    assert.ok(darwinPathParts.includes('/usr/local/bin'))

    const linuxEnv = await resolveCodexProcessEnvironment({ HOME: root, PATH: '/usr/bin:/bin' }, 'linux')
    assert.equal(linuxEnv.PATH, '/usr/bin:/bin')

    const pluginsRoot = join(root, 'plugins')
    const codexDataDir = join(pluginsRoot, 'agent-adapter-codex', 'data')
    const managementDataDir = join(pluginsRoot, 'agent-management', 'data')
    const appConfigRoot = join(root, 'codex-app-home')
    const cliConfigRoot = join(root, 'codex-cli-home')
    await mkdir(codexDataDir, { recursive: true })
    await mkdir(managementDataDir, { recursive: true })
    await mkdir(appConfigRoot, { recursive: true })
    await mkdir(cliConfigRoot, { recursive: true })

    const artifact = await packAgentAdapterCodex('test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    await observed.context.plugin((await importFixtureModule(pathToFileURL(modulePath).href)).default, { dataDir: codexDataDir })
    const service = observed.context.get('agent-adapter-codex') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }
    const caller = { componentId: 'data-platform' }

    await assert.rejects(
      service.call({ action: 'session.export.capabilities' }, undefined, caller),
      /Codex session export requires an adopted Codex CLI or Codex App installation/,
    )

    const appInstance = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'app' as const,
      entry: '/Applications/ChatGPT.app',
      target: '/Applications/ChatGPT.app',
      version: '26.1201.41126',
      configRoot: appConfigRoot,
      checkedAt: new Date().toISOString(),
      status: 'external-app' as const,
      engine: {
        entry: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        target: '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
        version: '0.174.0-alpha.17',
      },
    }
    await writeFile(join(managementDataDir, 'agent-instances.json'), JSON.stringify([{ adapterId: 'codex', installation: appInstance }]))

    const managedAppOnly = await readManagedCodexInstances(managementDataDir)
    assert.equal(managedAppOnly.length, 1)
    assert.equal(selectExportCodexInstance(managedAppOnly)?.id, appInstance.id)

    const appCapabilities = await service.call({ action: 'session.export.capabilities' }, undefined, caller)
    assert.equal(appCapabilities.source.sessionsRoot, join(appConfigRoot, 'sessions'))
    assert.deepEqual(appCapabilities.source.nativeOwner, { adapterId: 'codex', instanceId: appInstance.id, environment: 'local' })

    const cliInstance = {
      id: '22222222-2222-4222-8222-222222222222',
      kind: 'cli' as const,
      entry: '/usr/local/bin/codex',
      target: '/usr/local/bin/codex',
      version: '0.174.0-alpha.17',
      configRoot: cliConfigRoot,
      checkedAt: new Date().toISOString(),
      status: 'ready' as const,
    }
    await writeFile(
      join(managementDataDir, 'agent-instances.json'),
      JSON.stringify([
        { adapterId: 'codex', installation: appInstance },
        { adapterId: 'codex', installation: cliInstance },
      ]),
    )

    const defaultCapabilities = await service.call({ action: 'session.export.capabilities' }, undefined, caller)
    assert.equal(defaultCapabilities.source.sessionsRoot, join(cliConfigRoot, 'sessions'))
    assert.deepEqual(defaultCapabilities.source.nativeOwner, { adapterId: 'codex', instanceId: cliInstance.id, environment: 'local' })

    const explicitApp = selectExportCodexInstance([appInstance, cliInstance], appInstance.id)
    assert.equal(explicitApp?.id, appInstance.id)
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('inspectCodex CLI verifies app-server using resolved engine entry instead of raw npm shim path', {
  category: 'unit',
  reason: 'Windows npm installs expose codex.cmd which Node cannot spawn directly without a shell; inspectCodex must pass the resolved native engine path from inspectCodexConfiguration to verifyCodexAppServer.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-inspect-shim-'))
  try {
    const shimPath = join(root, 'codex.cmd')
    const enginePath = join(root, 'vendor', 'codex.exe')
    const configRoot = join(root, '.codex')
    await mkdir(join(root, 'vendor'), { recursive: true })
    await writeFile(shimPath, '@ECHO off\r\n')
    await writeFile(enginePath, 'native-binary-fixture')

    let verifiedCommand: string | undefined
    let verifiedConfigRoot: string | undefined
    const result = await inspectCodex('cli', shimPath, undefined, {
      inspectConfiguration: async entry => {
        assert.equal(entry, shimPath)
        return { entry: enginePath, target: enginePath, version: '0.175.0', configRoot }
      },
      verifyAppServer: async (command, rootDir) => {
        verifiedCommand = command
        verifiedConfigRoot = rootDir
        return { authenticated: true }
      },
    })

    assert.equal(verifiedCommand, enginePath)
    assert.equal(verifiedConfigRoot, configRoot)
    assert.equal(result.entry, enginePath)
    assert.equal(result.target, enginePath)
    assert.equal(result.installationIdentity, `cli:${enginePath}`)
    assert.equal(result.status, 'ready')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('resolveCodexProcessEnvironment refreshes declared config.toml provider env keys from Windows registry and formatCodexTurnError scrubs secrets', {
  category: 'unit',
  reason: 'Verifies Windows Codex app-server inherits configured provider env_key/bearer_token_env_var from registry strictly in memory, surfaces real config.toml syntax errors, and formats scrubbed turn.error diagnostics.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-codex-env-'))
  try {
    assert.deepEqual(await extractCodexProviderEnvKeys(root), [])

    await writeFile(join(root, 'config.toml'), [
      'model_provider = "deepseek"',
      'model = "deepseek-flash"',
      '[model_providers.deepseek]',
      'name = "DeepSeek"',
      'base_url = "https://api.deepseek.com"',
      'env_key = "DEEPSEEK_API_KEY"',
      'bearer_token_env_var = "CUSTOM_BEARER_TOKEN"',
      '[model_providers.deepseek.env_http_headers]',
      'X-Org = "ORG_HEADER_KEY"',
    ].join('\n'))
    const extracted = await extractCodexProviderEnvKeys(root)
    assert.deepEqual(extracted.sort(), ['CUSTOM_BEARER_TOKEN', 'DEEPSEEK_API_KEY', 'ORG_HEADER_KEY'])

    let queriedKeys: readonly string[] = []
    const resolvedWin = await resolveCodexProcessEnvironment(
      { PATH: 'C:\\Windows\\System32', ORG_HEADER_KEY: 'already-set' },
      {
        platform: 'win32',
        configRoot: root,
        readWindowsPersisted: async keys => {
          queriedKeys = keys
          return { DEEPSEEK_API_KEY: 'ds-registry-value', CUSTOM_BEARER_TOKEN: 'bearer-registry-value' }
        },
      },
    )
    assert.deepEqual([...queriedKeys].sort(), ['CUSTOM_BEARER_TOKEN', 'DEEPSEEK_API_KEY'])
    assert.equal(resolvedWin.DEEPSEEK_API_KEY, 'ds-registry-value')
    assert.equal(resolvedWin.CUSTOM_BEARER_TOKEN, 'bearer-registry-value')
    assert.equal(resolvedWin.ORG_HEADER_KEY, 'already-set')

    let linuxCalled = false
    const resolvedLinux = await resolveCodexProcessEnvironment(
      { PATH: '/usr/bin' },
      { platform: 'linux', configRoot: root, readWindowsPersisted: async () => { linuxCalled = true; return {} } },
    )
    assert.equal(linuxCalled, false)
    assert.equal(resolvedLinux.DEEPSEEK_API_KEY, undefined)

    await writeFile(join(root, 'config.toml'), '[model_providers.deepseek\ninvalid toml')
    await assert.rejects(extractCodexProviderEnvKeys(root))

    assert.equal(
      formatCodexTurnError({ status: 'failed', error: { message: 'Missing environment variable: DEEPSEEK_API_KEY', codexErrorInfo: 'Unauthorized' } }),
      'Missing environment variable: DEEPSEEK_API_KEY · Unauthorized',
    )
    assert.equal(
      formatCodexTurnError({ status: 'failed', error: { message: 'Auth failed for Bearer secret_token_12345678 and sk-abcdefgh123456' } }),
      'Auth failed for [REDACTED] and [REDACTED]',
    )
    assert.equal(formatCodexTurnError({ status: 'failed' }), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
