// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, writeFile, readFile, rm, symlink, mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { captureOpenCodeText } from '../../../domain/agent-adapter-opencode/src/client/session-snapshot.js'
import { OpenCodeInstanceProbe, probeOpenCode } from '../../../domain/agent-adapter-opencode/src/client/runtime.js'
import { openCodeSources } from '../../../domain/agent-adapter-opencode/src/client/configuration.js'
import { agentFiles } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { openCodeFileDialect } from '../../../domain/agent-adapter-opencode/src/client/configuration-contract.js'
import { configurationNotCommittedCode } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

caseTest('OpenCode 2.4.5 text capture pairs native user text with the visible response and detects prompt edits before idle', {
  category: 'unit',
  reason: 'An anonymized reverse-order message page exercises the native user, assistant and idle record formats.',
}, async () => {
  const time = { created: 1_700_000_000_000 }
  const prompt = { id: 'u1', type: 'user', text: 'Sample question', files: [{ content: 'attachment' }], time }
  const rows = [
    { id: 'i1', type: 'idle', outcome: 'complete', time },
    { id: 'a1', type: 'assistant', finish: 'stop', time, content: [
      { type: 'reasoning', text: 'internal' },
      { type: 'tool', text: 'hidden output' },
      { type: 'text', text: 'Visible reply' },
    ] },
    prompt,
  ]
  const service = { httpJson: async () => ({ data: rows }) }
  const command = {
    action: 'session.capture.text', sessionId: 'ses_test',
    owner: { adapterId: 'opencode', instanceId: 'sample', environment: 'local' },
  } as const
  const initial = await captureOpenCodeText(service, command)
  assert.deepEqual(initial.turns.map(t => [t.turnId, t.turnNumber, t.role, t.content, t.phase]), [
    ['u1', 1, 'user', 'Sample question', 'unknown'],
    ['a1', 1, 'assistant', 'Visible reply', 'final'],
  ])
  const retry = await captureOpenCodeText(service, { ...command, cursor: initial.cursor })
  assert.equal(retry.replace, false)
  assert.deepEqual(retry.turns, [])
  prompt.text = 'Edited question'
  const changed = await captureOpenCodeText(service, { ...command, cursor: initial.cursor })
  assert.equal(changed.replace, true)
  assert.deepEqual(changed.turns.map(t => t.content), [prompt.text, 'Visible reply'])
})

caseTest('OpenCode file contracts distinguish MCP-only files without guessing unknown formats',{category:'unit',reason:'Version and file-format contracts must not depend on unrelated optional settings or accept malformed native output.'},async()=>{
  assert.equal(openCodeFileDialect('1.19.0',{model:'p/a'}),'opencode-v1')
  assert.equal(openCodeFileDialect('1.19.0',{mcp:{one:{type:'local',command:['fixture']}}}),'opencode-v1')
  assert.equal(openCodeFileDialect('1.19.0',{mcp:{servers:{one:{type:'local',command:['fixture']}}}}),'opencode-v2')
  assert.equal(openCodeFileDialect('2.0.9',{mcp:{servers:{one:{type:'local',command:['fixture']}}}}),'opencode-v2')
  assert.equal(openCodeFileDialect('unverified',{mcp:{one:{type:'local',command:['fixture']}}}),'opencode-v1')
  assert.equal(openCodeFileDialect('unverified',{agents:{}}),'opencode-v2')
  assert.equal(openCodeFileDialect('unverified',{model:'p/a'}),'opencode-v2')
  assert.equal(openCodeFileDialect('unverified',{model:'p/a',mode:'subagent'},true),'opencode-v2')
  assert.throws(()=>openCodeFileDialect('unverified',{future_agents:{one:{}}}),/format is unconfirmed/)
  assert.equal(openCodeFileDialect('2.0.9',{provider:{},plugins:[]}),'opencode-v1')
  assert.throws(()=>openCodeFileDialect('unverified',{agent:{},agents:{}}),/conflicting/)

})

caseTest('OpenCode 1.19 declarations stay readable independently of native query failures and unverified contracts are never guessed',{category:'unit',reason:'Isolated native CLI transcripts exercise resolved-object versus source-list contracts, explicit failures and source/override guards without accessing user configuration.',timeout:60000},async()=>{
  const {inspectOpenCodeFiles}=await import('../../../domain/agent-adapter-opencode/src/client/runtime.js')
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-v1-probe-'))
  try{
    await mkdir(join(root,'config'));const config=await realpath(join(root,'config')),entry=join(root,'opencode'),log=join(root,'calls')
    const script=(version:string,reply:string,fail=false)=>`#!${process.execPath}\nconst fs=require('node:fs'),args=process.argv.slice(2),root=${JSON.stringify(config)};fs.appendFileSync(${JSON.stringify(log)},args.join(' ')+'\\n');if(args[0]==='--version')console.log(${JSON.stringify(version)});else if(args[1]==='paths')console.log('config '+root);else{if(process.cwd()!==root)throw Error('wrong cwd');${fail?"process.exit(9);":""}if(args[1]==='config')console.log(${JSON.stringify(reply)});else if(args.join(' ')==='agent list')process.stdout.write('build (primary)\\n  [\\n  {"permission":"*","action":"allow","pattern":"*"}\\n]\\n');else throw Error('unexpected command');}`
    const env={...process.env,ICODE_OPENCODE_COMMAND:entry,OPENCODE_CONFIG:undefined,OPENCODE_CONFIG_DIR:undefined,OPENCODE_CONFIG_CONTENT:undefined}
    await writeFile(entry,script('1.19.0','{"model":"p/a","mcp":{"one":{"type":"local","command":["fixture"]}}}'),{mode:0o700})
    const inspected=await inspectOpenCodeFiles(env);assert.equal(inspected.nativeRoles,undefined);assert.ok(!(await readFile(log,'utf8')).includes('debug config'),'V1 native queries with known write side effects are not executed')
    await writeFile(entry,script('2.0.9','{}'),{mode:0o700})
    await assert.rejects(inspectOpenCodeFiles(env),/2\.0\.9.*source-list contract/)
    assert.equal((await inspectOpenCodeFiles(env,{nativeRoles:false})).root,config)
    await writeFile(entry,script('2.0.9','{broken secret-value'),{mode:0o700})
    await assert.rejects(inspectOpenCodeFiles(env),error=>error instanceof Error&&/invalid JSON/.test(error.message)&&!error.message.includes('secret-value')&&error.cause===undefined)
    await writeFile(entry,script('2.0.9','{}',true),{mode:0o700})
    await assert.rejects(inspectOpenCodeFiles(env),/native configuration failed \(9\)/)
    assert.equal((await inspectOpenCodeFiles(env,{nativeRoles:false})).root,config)
    await writeFile(entry,script('2.0.8','not a known contract'),{mode:0o700});await writeFile(log,'')
    assert.equal((await inspectOpenCodeFiles(env)).nativeRoles,undefined)
    assert.ok(!(await readFile(log,'utf8')).includes('debug config'),'below-baseline versions do not try either native contract')
    await assert.rejects(inspectOpenCodeFiles({...env,OPENCODE_CONFIG:join(root,'outside.json')},{nativeRoles:false}),/not a supported user configuration source/)
    await assert.rejects(inspectOpenCodeFiles({...env,OPENCODE_CONFIG_CONTENT:'{"token":"secret"}'},{nativeRoles:false}),error=>error instanceof Error&&/inline configuration/.test(error.message)&&!error.message.includes('secret'))
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode adapter edits only native Agent JSONC segments and protects stale drafts', { category:'unit',reason:'Temporary user-config fixture checks preservation of unrelated native fields and comments with CAS.' },async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-adapter-'))
  try {
    const original='{\n // retained comment\n "providers": {"unknown":{"value":42}},\n "agents": {"review":{"model":"x/a","description":"review","mode":"subagent"}}\n}\n'
    await writeFile(join(root,'opencode.jsonc'),original)
    const runtime={target:{tool:'opencode' as const},root,version:'2.0.9'}
    const state=await openCodeSources(runtime),source=state.sources[0]
    await agentFiles({action:'agent.files.save',target:runtime.target,key:source.document.key,content:source.document.content.replace('x/a','x/b'),expectedRevision:source.document.revision},runtime,openCodeSources)
    const saved=await readFile(join(root,'opencode.jsonc'),'utf8')
    assert.ok(saved.includes('// retained comment'));assert.ok(saved.includes('"providers": {"unknown":{"value":42}}'));assert.ok(saved.includes('x/b'))
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:source.document.key,content:source.document.content,expectedRevision:source.document.revision},runtime,openCodeSources),/changed/)
  }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode native built-in snapshots are read-only and redact request headers', {category:'unit',reason:'Native built-ins must remain distinct from user overrides and never expose request credentials.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-native-'))
  try{
    const runtime={target:{tool:'opencode' as const},root,version:'2.0.9',nativeRoles:[{id:'build',mode:'primary',request:{headers:{Authorization:'secret'}}}]}
    const state=await openCodeSources(runtime),snapshot=state.sources.find(item=>item.document.role==='build')!
    assert.equal(snapshot.document.readOnly,true);assert.equal(state.roles[0].builtin,true);assert.ok(!snapshot.document.content.includes('secret'))
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:snapshot.document.key,content:'{}',expectedRevision:snapshot.document.revision},runtime,openCodeSources),/read-only/)
    const newer=await openCodeSources({...runtime,version:'2.5.0'})
    assert.ok(newer.sources.some(item=>item.document.role==='build'&&item.document.readOnly===true))
    const unverified=await openCodeSources({...runtime,version:'2.0.8'})
    assert.ok(unverified.sources.length>0);assert.ok(unverified.sources.every(item=>item.document.readOnly===true))
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:unverified.sources[0].document.key,content:unverified.sources[0].document.content,expectedRevision:unverified.sources[0].document.revision},{...runtime,version:'2.0.8'},openCodeSources),/read-only/)
  }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode role markdown stays native while linked sources are isolated and direct access remains rejected', {category:'unit',reason:'Real role files prove healthy content remains readable, links produce diagnostics, and stale direct reads or writes cannot follow a replaced source.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-md-'))
  try{
    await mkdir(join(root,'agents'))
    const content='---\nmodel: x/a\nmode: subagent\npermissions:\n  shell: deny\n---\n# Native prompt\nKeep body.\n'
    await writeFile(join(root,'agents/review.md'),content)
    const runtime={target:{tool:'opencode' as const},root,version:'2.0.9'}
    const state=await openCodeSources(runtime),source=state.sources.find(item=>item.document.role==='review')!
    await agentFiles({action:'agent.files.save',target:runtime.target,key:source.document.key,content:content.replace('x/a','x/b'),expectedRevision:source.document.revision},runtime,openCodeSources)
    assert.equal(await readFile(join(root,'agents/review.md'),'utf8'),content.replace('x/a','x/b'))
    const linkedPath=join(root,'agents/linked.md')
    await writeFile(linkedPath,content)
    const beforeLink=(await openCodeSources(runtime)).sources.find(item=>item.document.role==='linked')!.document
    await rm(linkedPath)
    await symlink(join(root,'agents/review.md'),linkedPath)
    const partial=await openCodeSources(runtime)
    assert.ok(partial.roles.some(role=>role.key==='review'))
    assert.ok(!partial.roles.some(role=>role.key==='linked'))
    assert.ok(!partial.sources.some(item=>item.document.key===beforeLink.key))
    assert.ok(partial.diagnostics?.some(message=>message.includes(linkedPath)))
    const {document}=await agentFiles({action:'agent.files.read',target:runtime.target,key:source.document.key},runtime,openCodeSources)
    assert.ok(document)
    assert.equal(document.content,content.replace('x/a','x/b'))
    await assert.rejects(agentFiles({action:'agent.files.read',target:runtime.target,key:beforeLink.key},runtime,openCodeSources),/no longer in this installation inventory/)
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:beforeLink.key,content:content.replace('x/a','x/unsafe'),expectedRevision:beforeLink.revision},runtime,openCodeSources),/no longer in this installation inventory/)
    assert.equal(await readFile(join(root,'agents/review.md'),'utf8'),content.replace('x/a','x/b'))
    await rm(linkedPath)
    await writeFile(linkedPath,content)
    const restored=await openCodeSources(runtime)
    assert.ok(restored.roles.some(role=>role.key==='linked'))
    assert.ok(!restored.diagnostics?.some(message=>message.includes(linkedPath)))
  }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode native inspection uses user config cwd and rejects project sources', {category:'unit',reason:'Isolated executable fixture verifies adapter command protocol and target identity without touching user configuration.'},async()=>{
  const { inspectOpenCodeFiles }=await import('../../../domain/agent-adapter-opencode/src/client/runtime.js')
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-probe-')),prior=process.env.ICODE_OPENCODE_COMMAND
  try{
    const executable=join(root,'opencode-fixture');await mkdir(join(root,'config'));const config=await realpath(join(root,'config'))
    await writeFile(join(config,'opencode.jsonc'), '{}')
    const script=`#!${process.execPath}\nconst args=process.argv.slice(2);const root=${JSON.stringify(config)};if(args[0]==='--version')console.log('2.0.9');else if(args[1]==='paths')console.log('config '+root);else {if(process.cwd()!==root)throw Error('wrong cwd');if(args[1]==='config')console.log(JSON.stringify([{path:root+'/opencode.jsonc'},{path:root}]));else console.log(JSON.stringify(Array.from({length:7},(_,i)=>({id:'agent-'+i,mode:'primary'}))));}\n`
    await writeFile(executable,script,{mode:0o700});process.env.ICODE_OPENCODE_COMMAND=executable
    const result=await inspectOpenCodeFiles();assert.equal(result.root,config);assert.equal(result.version,'2.0.9');assert.equal(result.nativeRoles?.length,7)
    await writeFile(executable,script.replace("root+'/opencode.jsonc'","root+'/../project/opencode.jsonc'"),{mode:0o700})
    await assert.rejects(inspectOpenCodeFiles(),/outside/)
    await writeFile(executable,script,{mode:0o700})
    await rm(join(config,'opencode.jsonc'))
    await writeFile(join(root,'outside.jsonc'),'{}')
    await symlink(join(root,'outside.jsonc'),join(config,'opencode.jsonc'))
    await assert.rejects(inspectOpenCodeFiles(),/linked source outside/)
    await rm(join(config,'opencode.jsonc'))
    await assert.rejects(inspectOpenCodeFiles(), { code: 'ENOENT' })
    await writeFile(join(config,'opencode.jsonc'),'{}')
    await mkdir(join(root,'outside'))
    await symlink(join(root,'outside'),join(config,'linked'),'dir')
    await writeFile(executable,script.replace('{path:root}]',"{path:root+'/linked'}]"),{mode:0o700})
    await assert.rejects(inspectOpenCodeFiles(),/linked source outside/)
    await rm(join(config,'linked'))
    await writeFile(executable,script,{mode:0o700})
    assert.equal((await inspectOpenCodeFiles()).nativeRoles?.length,7)

  }finally{if(prior===undefined)delete process.env.ICODE_OPENCODE_COMMAND;else process.env.ICODE_OPENCODE_COMMAND=prior;await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode missing Agent section can be added to JSONC with trailing comments and commas', {category:'unit',reason:'Native JSONC insertion must preserve unrelated fields and remain parseable for first role creation.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-opencode-first-role-'))
  try{
    await writeFile(join(root,'opencode.jsonc'),'{\n"theme": "keep", // preserve\n}\n')
    const runtime={target:{tool:'opencode' as const},root,version:'2.0.9'},state=await openCodeSources(runtime),source=state.sources[0]
    await agentFiles({action:'agent.files.save',target:runtime.target,key:source.document.key,content:'{"review":{"mode":"subagent"}}',expectedRevision:source.document.revision},runtime,openCodeSources)
    const actual=await openCodeSources(runtime);assert.equal(actual.roles[0].key,'review');assert.ok((await readFile(join(root,'opencode.jsonc'),'utf8')).includes('// preserve'))
  }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('Packaged OpenCode native operations serialize same-revision writes under the adapter file lock',{category:'unit',reason:'Two real concurrent native commands share one nonblocking adapter lock; a refused request retains its draft and stale retry cannot commit.',timeout:30000},async()=>{
 const {packAgentAdapterOpenCode}=await import('../../../domain/agent-adapter-opencode/pack.js')
 const {observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js')
 const {importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js')
 const {pathToFileURL}=await import('node:url')
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-write-lock-')),previous=process.env.ICODE_OPENCODE_COMMAND,observed=observedTestContext('opencode-lock')
 try{
  await mkdir(join(root,'config'));const config=await realpath(join(root,'config')),entry=join(root,'opencode')
  await writeFile(join(config,'opencode.jsonc'),'{"agents":{"review":{"mode":"subagent","model":"p/original"}},"theme":"keep"}')
  await writeFile(entry,`#!${process.execPath}\nconst args=process.argv.slice(2),root=${JSON.stringify(config)};if(args[0]==='--version')console.log('2.0.9');else if(args[1]==='paths')console.log('config '+root);else if(args[1]==='config')console.log(JSON.stringify([{path:root+'/opencode.jsonc'}]));else console.log(JSON.stringify([{id:'build',mode:'primary'}]));`,{mode:0o700});process.env.ICODE_OPENCODE_COMMAND=entry
  const artifact=await packAgentAdapterOpenCode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);await observed.context.plugin((await importFixtureModule(pathToFileURL(module).href)).default,{dataDir:join(root,'state')})
  const service=observed.context.get('agent-adapter-opencode') as {call(input:unknown):Promise<any>},target={tool:'opencode'}
  const listed=await service.call({command:{action:'agent.files.list',target}}),key=listed.inventory.settings
  const {document}=await service.call({command:{action:'agent.files.read',target,key}})
  const results=await Promise.allSettled(['p/first','p/second'].map(model=>service.call({command:{action:'agent.files.save',target,key,content:document.content.replace('p/original',model),expectedRevision:document.revision}})))
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1)
  const rejected=results.find(result=>result.status==='rejected') as PromiseRejectedResult
  assert.ok(rejected.reason instanceof Error)
  assert.equal((rejected.reason as Error & {code?:string}).code,configurationNotCommittedCode)
  if (!/changed/.test(rejected.reason.message)) assert.equal((rejected.reason as Error & {exitCode?:number}).exitCode, process.platform==='win32'?1:75)
  await assert.rejects(service.call({command:{action:'agent.files.save',target,key,content:document.content,expectedRevision:document.revision}}),/changed/)
  assert.equal(JSON.parse(await readFile(join(config,'opencode.jsonc'),'utf8')).theme,'keep')
 }finally{await observed.context.fiber.dispose();if(previous===undefined)delete process.env.ICODE_OPENCODE_COMMAND;else process.env.ICODE_OPENCODE_COMMAND=previous;await rm(root,{recursive:true,force:true})}
})

for (const viaOverride of [false, true]) caseTest(`OpenCode rechecks a fixed POSIX wrapper${viaOverride ? ' behind OPENCODE_BIN_PATH' : ''} after ten minutes even with continuous cache hits`, {
  category: 'harness', reason: 'A shell wrapper forwards to a replaceable executable. A controlled clock measures expiry and concurrent process starts.',
  skip: process.platform === 'win32',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-wrapper-')))
  try {
    const entry = join(root, 'opencode'), binary = join(root, 'actual'), log = join(root, 'probes')
    const env: NodeJS.ProcessEnv = { HOME: root, ICODE_OPENCODE_COMMAND: entry }
    const target = viaOverride ? '$OPENCODE_BIN_PATH' : '$HOME/actual'
    await writeFile(entry, `#!/bin/sh\necho probe >> "$HOME/probes"\nexec "${target}" "$@"\n`, { mode: 0o755 })
    if (viaOverride) {
      env.OPENCODE_BIN_PATH = join(root, 'forward')
      await writeFile(env.OPENCODE_BIN_PATH, '#!/bin/sh\nexec "$HOME/actual" "$@"\n', { mode: 0o755 })
    }
    const install = (version: string) => writeFile(binary, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
    let now = 0
    const cache = new OpenCodeInstanceProbe(() => now)
    const probe = async () => (await probeOpenCode(env, cache)).provider
    await install('1.14.18')
    assert.equal((await probe()).version, '1.14.18')
    await install('2.0.9')
    for (now = 60_000; now < 600_000; now += 60_000) assert.equal((await probe()).version, '1.14.18')
    const results = await Promise.all(Array.from({ length: 10 }, probe))
    assert.deepEqual(results.map(result => result.version), Array(10).fill('2.0.9'))
    assert.equal(await readFile(log, 'utf8'), 'probe\nprobe\n')
    await rm(binary)
    now += 600_000
    assert.equal((await probe()).health, 'critical')
    await install('2.0.10')
    assert.equal((await probe()).version, '2.0.10')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Managed OpenCode uses the current installation for work, export and native writes after a wrapper upgrade', {
  category: 'harness', reason: 'Packaged providers and a fixed shell entry exercise real discovery and binding checks while the delegated executable changes.',
  skip: process.platform === 'win32', timeout: 60_000,
}, async () => {
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node/local-terminal')
  const { createExtensionRegistry } = await import('@icode-teams/plugin-sdk/host')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { packAgentManagement } = await import('../../../foundation/agent-management/src/client/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-managed-')))
  const ctx = observedTestContext('opencode-managed-upgrade').context
  try {
    const entry = join(root, 'opencode'), binary = join(root, 'actual')
    await writeFile(entry, '#!/bin/sh\necho "$1" >> "$HOME/log"\nexec "$HOME/actual" "$@"\n', { mode: 0o755 })
    const upgrade = (version: string) => writeFile(binary, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
    await writeFile(join(root, 'opencode.json'), '{"model":"fixture/test"}')
    const env = new AgentEnvironment({ inherited: () => ({ HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: root }) })
    const artifact = await packAgentAdapterOpenCode('1.0.0-test', join(root, 'adapter.json'))
    const management = await packAgentManagement('1.0.0-test', join(root, 'manager.json'))
    const load = async (file: string, source: string) => {
      await writeFile(file, source)
      return (await importFixtureModule(pathToFileURL(file).href)).default
    }
    const factory = await load(join(root, 'adapter.mjs'), artifact.files['business.js']!)
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir: join(root, 'adapter') }, env)
    install.inject = ['observe']
    await ctx.plugin(install)
    const { id: componentId, version } = artifact.manifest
    const entries = artifact.manifest.extensions!.implements!.map(({ version: pointVersion, ...entry }) =>
      ({ ...entry, componentId, version, pointVersion, active: true }))
    const extensions = createExtensionRegistry(() => ({ contractVersion: 1, revision: 1, entries }))
    await ctx.plugin(await load(join(root, 'manager.mjs'), management.files['business.js']!), {
      dataDir: join(root, 'manager'), lifecycle: 'installation-validation', extensions,
    })
    const adapter = ctx.get(componentId) as any, manager = ctx.get('agent-management') as any
    const peer = (id: string, input: any) => {
      if (id === componentId) return adapter.call(input, undefined, { componentId: 'agent-management' })
      assert.equal(id, 'agent-execution')
      return input.installation ?? input.instances.find((item: any) => item.owner.adapterId === 'opencode').installation
    }
    const call = (action: string, args = {}) => manager.call({ action, ...args }, peer, {
      componentId: action.startsWith('work.') ? 'team-collaboration' : 'data-platform',
    })
    await upgrade('2.4.0')
    const { owner } = (await call('session.capture.sources')).sources[0]
    await call('session.capture.sources')
    const old = await call('native.call', { owner, command: { action: 'native.capabilities' } })
    assert.equal(old.version, '2.4.0')
    assert.equal(await readFile(join(root, 'log'), 'utf8'), '--version\n')
    await upgrade('2.4.1')
    assert.equal((await call('work.preview', { owner })).available, true)
    await upgrade('2.4.2')
    assert.equal((await call('session.export.capabilities', { owner })).source.nativeOwner.adapterId, 'opencode')
    assert.equal((await call('work.preview', { owner })).available, true)
    await upgrade('2.4.3')
    assert.equal((await call('work.prepare')).version, '2.4.3')
    await upgrade('2.4.4')
    assert.equal((await call('native.call', { owner, command: { action: 'native.rename', sessionId: 'ses_fixture', name: 'New' } })).version, '2.4.4')
    await assert.rejects(adapter.call({ command: { action: 'work.verify-binding' }, installation: old }, undefined, { componentId: 'agent-execution' }), /binding changed/)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode Linux discovery searches version-manager and user bin directories beyond PATH', { category: 'unit', reason: 'Isolated HOME directory verifies Linux CLI search directories and explicit absolute-path non-fallback without touching user installations.' }, async () => {
  const { linuxCliSearchDirectories } = await import('@icode-teams/plugin-sdk/node')
  const { resolveOpenCodeEntry } = await import('../../../domain/agent-adapter-opencode/src/client/launch.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-linux-discovery-')))
  try {
    const nvmOld = join(root, '.nvm', 'versions', 'node', 'v20.11.0', 'bin')
    const nvmNew = join(root, '.nvm', 'versions', 'node', 'v22.12.0', 'bin')
    const openCodeBin = join(root, '.opencode', 'bin')
    await mkdir(nvmOld, { recursive: true })
    await mkdir(nvmNew, { recursive: true })
    await mkdir(openCodeBin, { recursive: true })
    const dirs = await linuxCliSearchDirectories({ HOME: root, PATH: '' })
    assert.ok(dirs.includes(join(root, '.local', 'bin')))
    assert.ok(dirs.includes(nvmNew))
    assert.ok(dirs.indexOf(nvmNew) < dirs.indexOf(nvmOld), 'newer nvm version should precede older version')
    if (process.platform === 'linux') {
      const nvmEntry = join(nvmNew, 'opencode')
      await writeFile(nvmEntry, `#!/bin/sh\necho 2.0.9\n`, { mode: 0o755 })
      const resolvedNvm = await resolveOpenCodeEntry('opencode', { HOME: root, PATH: '' })
      assert.equal(resolvedNvm.target, nvmEntry)
      await rm(nvmEntry)
      const localBinEntry = join(openCodeBin, 'opencode')
      await writeFile(localBinEntry, `#!/bin/sh\necho 2.0.9\n`, { mode: 0o755 })
      const resolvedLocal = await resolveOpenCodeEntry('opencode', { HOME: root, PATH: '' })
      assert.equal(resolvedLocal.target, localBinEntry)
      await assert.rejects(
        resolveOpenCodeEntry(join(root, 'missing-opencode'), { HOME: root, PATH: '' }),
        error => (error as NodeJS.ErrnoException).code === 'ENOENT',
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode adapter declares workSessions, enforces caller authorization, and merges auth env on launch', { category: 'unit', reason: 'Real packed OpenCode adapter with an isolated HTTP session fixture validates describe metadata, caller boundaries, and auth environment forwarding.', timeout: 30000 }, async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { resolve } = await import('node:path')
  const { pathToFileURL } = await import('node:url')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { checkedAdapterDescription } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-work-auth-')))
  const observed = observedTestContext('opencode-work-auth')
  try {
    const configRoot = join(root, 'config')
    await mkdir(configRoot, { recursive: true })
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build', agents: { build: { name: 'Build' } } }))
    const serverScript = resolve(import.meta.dirname, '../agent-execution/fixtures/opencode-server.mjs')
    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}\nconst args=process.argv.slice(2);\nif(args[0]==='--version'){console.log('2.0.9');process.exit(0);}\nif(args[0]==='serve'){const c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(serverScript)},${JSON.stringify(root)},...args],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));}else process.exit(9);\n`,
      { mode: 0o755 },
    )
    const env = new AgentEnvironment({
      platform: 'linux',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
    })
    const artifact = await packAgentAdapterOpenCode('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir: join(root, 'plugins', 'agent-adapter-opencode', 'data') }, env)
    install.inject = ['observe']
    await observed.context.plugin(install)
    const service = observed.context.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: (id: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<any>
    }
    const described = checkedAdapterDescription(await service.call({ action: 'adapter.describe' }), 'agent-adapter-opencode')
    assert.equal(described.workSessions, true)
    assert.equal(described.nativeSessions, true)

    const probe = await service.call({ action: 'adapter.probe' })
    assert.equal(probe.provider.health, 'healthy')
    assert.equal(probe.configRoot, configRoot)
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
    }

    const mockAuthCall = async (id: string, input: unknown) => {
      if (id === 'auth-management' && (input as { action?: string }).action === 'resolve-env') {
        return { env: { ICODE_TEAMS_API_TOKEN: 'fixture-token' } }
      }
      throw new Error(`Unexpected peer call: ${id}`)
    }
    const launched = await service.call({ action: 'adapter.launch' }, mockAuthCall)
    assert.equal(launched.invocation.command, probe.launch.command)
    assert.equal(launched.invocation.environment.ICODE_TEAMS_API_TOKEN, 'fixture-token')

    await assert.rejects(
      service.call({ command: { action: 'work.capabilities' }, installation }, undefined, { componentId: 'unrelated' }),
      /execution coordinator/,
    )
    await assert.rejects(
      service.call({ command: { action: 'work.start', plan: {} }, installation }, undefined, { componentId: 'agent-management' }),
      /execution coordinator/,
    )
    const mgmtCaps = await service.call({ command: { action: 'work.capabilities', sharedSkills: true }, installation }, undefined, { componentId: 'agent-management' })
    assert.equal(mgmtCaps.status, 'supported')
    assert.equal(mgmtCaps.nativePreparation, false)
    assert.equal(mgmtCaps.sharedSkills.status, 'available')
    const mgmtDefaults = await service.call({ command: { action: 'work.defaults' }, installation }, undefined, { componentId: 'agent-management' })
    assert.deepEqual(mgmtDefaults, { role: 'build', model: 'fixture/model', roleLabel: 'Build', modelLabel: 'fixture/model' })
    const execCtxCaps = await service.call({ command: { action: 'context.capabilities' }, installation }, undefined, { componentId: 'agent-execution' })
    assert.deepEqual(execCtxCaps, {
      contextPackage: true,
      mechanism: 'business-cli',
      nativeImport: false,
      automaticLoading: false,
      confirmation: 'business-cli-read-confirmation',
      nativePreparation: false,
    })
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode work launch handles capabilities, preview, preflight skill blocking, desktop/headless start, resume, adoption, and context actions', { category: 'unit', reason: 'Isolated OpenCode v2 HTTP server fixture and temp shared Skill root exercise the full L2 work and context launch lifecycle without touching user state.', timeout: 60000 }, async () => {
  const { createHash } = await import('node:crypto')
  const { resolve } = await import('node:path')
  const { OpenCodeNativeSessions } = await import('../../../domain/agent-adapter-opencode/src/client/native-sessions.js')
  const { readOpenCodeSessionBinding } = await import('../../../domain/agent-adapter-opencode/src/client/session-invocation.js')
  const {
    adoptOpenCodeOriginalInvocation,
    openCodeSavedSessionConfiguration,
    openCodeSavedSessionDirectory,
    openCodeWorkLaunch,
    previewOpenCodeWork,
    previewOpenCodeWorkBatch,
  } = await import('../../../domain/agent-adapter-opencode/src/client/work-launch.js')
  const { canonicalSharedSkillRoot } = await import('@icode-teams/plugin-sdk/node')
  const { userSharedAgentsRoot } = await import('@icode-teams/plugin-sdk/node')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-work-launch-')))
  let nativeService: InstanceType<typeof OpenCodeNativeSessions> | undefined
  try {
    const home = join(root, 'home')
    const configRoot = join(root, 'config')
    const cwd = join(root, 'workspace')
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    const resourceDataDir = join(root, 'plugins', 'agent-resources', 'data')
    await mkdir(home, { recursive: true })
    await mkdir(configRoot, { recursive: true })
    await mkdir(cwd, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(
      join(configRoot, 'opencode.jsonc'),
      '// user comment\n{\n  "model": "fixture/model",\n  "default_agent": "build",\n  "agents": { "build": { "name": "Build" } }\n}\n',
    )

    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, OPENCODE_CONFIG_DIR: configRoot }
    const serverScript = resolve(import.meta.dirname, '../agent-execution/fixtures/opencode-server.mjs')
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: process.execPath,
      target: process.execPath,
      version: '2.0.9',
      configRoot,
      status: 'ready',
      launchCommand: process.execPath,
      launchArgs: [serverScript, root],
    }
    nativeService = new OpenCodeNativeSessions(process.execPath, '2.0.9', [serverScript, root], env)
    const getNative = () => nativeService!

    const caps = await openCodeWorkLaunch(dataDir, installation, { action: 'work.capabilities', sharedSkills: true }, { environment: env }) as any
    assert.equal(caps.status, 'supported')
    assert.equal(caps.nativePreparation, false)
    assert.equal(caps.sharedSkills.status, 'available')
    assert.equal(caps.sharedSkills.root, await canonicalSharedSkillRoot(userSharedAgentsRoot(env)))

    const unverifiedCaps = await openCodeWorkLaunch(dataDir, { ...installation, version: '1.19.0' }, { action: 'work.capabilities' }, { environment: env }) as any
    assert.equal(unverifiedCaps.status, 'unsupported')

    const defaults = await openCodeWorkLaunch(dataDir, installation, { action: 'work.defaults' }, { environment: env }) as any
    assert.deepEqual(defaults, { role: 'build', model: 'fixture/model', roleLabel: 'Build', modelLabel: 'fixture/model' })
    const newPreview = await previewOpenCodeWork(installation, undefined, { environment: env, getNative })
    assert.equal(newPreview.available, true)
    if (newPreview.available) {
      assert.deepEqual(newPreview.configuration, { role: 'build', model: 'fixture/model' })
      assert.equal(newPreview.roleName, 'Build')
      assert.equal(newPreview.modelName, 'fixture/model')
    }

    const skillMd = '---\nname: teams-collaboration\ndescription: Fixture collaboration skill\n---\n# Teams Skill\n'
    const skillMdSha = createHash('sha256').update(skillMd).digest('hex')
    const artifactPayload = JSON.stringify({
      schemaVersion: 1,
      componentId: 'skill-teams-collaboration',
      version: '1.0.0',
      type: 'skill',
      hostApi: 'skill-v1',
      name: 'teams-collaboration',
      dependencies: [],
      files: [{ path: 'SKILL.md', sha256: skillMdSha, executable: false, content: Buffer.from(skillMd).toString('base64') }],
    })
    const artifactSha = createHash('sha256').update(artifactPayload).digest('hex')
    const builtinSourceDir = join(resourceDataDir, 'builtin', artifactSha)
    await mkdir(builtinSourceDir, { recursive: true })
    await writeFile(join(builtinSourceDir, 'artifact.json'), artifactPayload)
    const preparedSkill = {
      componentId: 'skill-teams-collaboration',
      version: '1.0.0',
      name: 'teams-collaboration',
      sha256: artifactSha,
      directory: builtinSourceDir,
    }
    const fakePin = {
      ...preparedSkill,
      directory: join(userSharedAgentsRoot(env), 'skills', 'teams-collaboration'),
      files: [{ path: 'SKILL.md', sha256: skillMdSha, executable: false }],
      contentSha256: skillMdSha,
    }
    const basePlan = {
      contractVersion: 1 as const,
      cwd,
      mode: 'new' as const,
      configuration: { role: 'build', model: 'fixture/model' },
      invocationContext: JSON.stringify({ requestId: 'req-opencode-1', componentId: 'team-collaboration' }),
      cliCommand: join(root, 'teams-cli'),
      sharedSkillRoot: caps.sharedSkills.root,
    }

    const blockedPreflight = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.preflight', plan: { ...basePlan, builtinSkills: [fakePin] } },
      { environment: env, getNative },
    ) as any
    assert.equal(blockedPreflight.status, 'skill-unavailable')
    assert.equal(blockedPreflight.code, 'skill-unavailable')

    const installedPins = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.builtin.install', skills: [preparedSkill] },
      { environment: env },
    ) as any[]
    assert.equal(installedPins.length, 1)
    const inspectedPins = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.builtin.inspect', skills: [preparedSkill] },
      { environment: env },
    ) as any[]
    assert.equal(inspectedPins[0].contentSha256, skillMdSha)

    const readyPreflight = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.preflight', plan: { ...basePlan, builtinSkills: installedPins } },
      { environment: env, getNative },
    ) as any
    assert.equal(readyPreflight.status, 'ready')
    assert.equal(readyPreflight.builtinSkills.length, 1)
    assert.equal(readyPreflight.builtinSkills[0].discovery, 'verified')
    assert.equal(readyPreflight.builtinSkills[0].reading, 'unverified')

    const terminalCalls: Array<{ invocation: any; options: any }> = []
    const desktopStart = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.start', plan: { ...basePlan, builtinSkills: installedPins, configurationProof: readyPreflight.configurationProof } },
      {
        environment: env,
        getNative,
        runtimeEnv: { ICODE_TEAMS_AUTH: 'live' },
        launchTerminal: async (invocation, options) => {
          terminalCalls.push({ invocation, options })
          return { message: '已请求在所选终端启动当前 Agent。' }
        },
      },
    ) as any
    assert.equal(desktopStart.status, 'requested')
    assert.equal(desktopStart.terminalStatus, 'started')
    assert.equal(desktopStart.handoff.kind, 'terminal-requested')
    assert.equal(desktopStart.native.adapterId, 'opencode')
    assert.equal(desktopStart.native.sessionId, 'native')
    assert.equal(desktopStart.native.cwd, cwd)
    assert.equal(terminalCalls[0].options.toolName, 'OpenCode')
    assert.deepEqual(terminalCalls[0].invocation.args.slice(-2), ['--session', 'native'])
    assert.equal(terminalCalls[0].invocation.environment.OPENCODE_CONFIG_DIR, configRoot)
    assert.equal(terminalCalls[0].invocation.environment.ICODE_TEAMS_AUTH, 'live')

    const savedBinding = await readOpenCodeSessionBinding(dataDir, installation, { sessionId: 'native', cwd })
    assert.ok(savedBinding)
    assert.equal(savedBinding.invocation.ICODE_TEAMS_CLI, basePlan.cliCommand)
    assert.equal(savedBinding.invocation.ICODE_TEAMS_WORK_CONTEXT, basePlan.invocationContext)

    const headlessStart = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.start', plan: { ...basePlan, mode: 'resume', sessionId: 'native', configurationProof: readyPreflight.configurationProof } },
      {
        environment: env,
        getNative,
        launchTerminal: async (_invocation, options) => {
          assert.equal(options.toolName, 'OpenCode')
          return {
            message: '当前 Linux 环境无图形桌面终端，请手动执行 OpenCode 命令。',
            instructions: `cd '${cwd}' && opencode --session 'native'`,
          }
        },
      },
    ) as any
    assert.equal(headlessStart.status, 'requested')
    assert.equal(headlessStart.terminalStatus, undefined)
    assert.equal(headlessStart.handoff.kind, 'manual-required')
    assert.ok(headlessStart.handoff.instructions.includes('--session'))

    const batchPreview = await previewOpenCodeWorkBatch(
      installation,
      [
        { sessionId: 'native', cwd },
        { sessionId: 'missing-session', cwd },
      ],
      { environment: env, getNative },
    )
    assert.equal(batchPreview[0].available, true)
    if (batchPreview[0].available) assert.equal(batchPreview[0].state, 'restorable')
    assert.equal(batchPreview[1].available, false)

    const recoveryAvailable = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.recovery', plan: { ...basePlan, mode: 'resume', sessionId: 'native' } },
      { environment: env, getNative },
    ) as any
    assert.equal(recoveryAvailable.status, 'available')
    const recoveryMissing = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.recovery', plan: { ...basePlan, mode: 'resume', sessionId: 'missing-session' } },
      { environment: env, getNative },
    ) as any
    assert.equal(recoveryMissing.status, 'missing')

    assert.deepEqual(await openCodeSavedSessionDirectory(installation, 'native', { environment: env, getNative }), { sessionId: 'native', cwd })
    const savedConfig = await openCodeSavedSessionConfiguration(installation, { sessionId: 'native', cwd }, { environment: env, getNative })
    assert.deepEqual(savedConfig.configuration, { role: 'build', model: 'fixture/model' })

    let resumedEnv: Record<string, string> | undefined
    const resumed = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.session.resume', native: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local', sessionId: 'native', cwd } },
      {
        environment: env,
        getNative,
        launchTerminal: async invocation => {
          resumedEnv = invocation.environment
          return { message: '已在终端恢复原 OpenCode 会话。' }
        },
      },
    ) as any
    assert.equal(resumed.status, 'resumed')
    assert.equal(resumedEnv?.ICODE_TEAMS_WORK_CONTEXT, basePlan.invocationContext)

    const resumedHeadless = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'work.session.resume', native: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local', sessionId: 'native', cwd } },
      {
        environment: env,
        getNative,
        launchTerminal: async () => ({
          message: '当前无桌面终端，请手动执行恢复命令。',
          instructions: `cd '${cwd}' && opencode --session native`,
        }),
      },
    ) as any
    assert.equal(resumedHeadless.status, 'manual-required')
    assert.match(resumedHeadless.instructions, /--session native/)

    const adoptIdentity = { contractVersion: 1 as const, subject: 'user-1', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const adoptLocator = { requestId: 'req-opencode-1', componentId: 'team-collaboration' }
    const adoptContext = {
      contractVersion: 1,
      componentId: 'team-collaboration',
      scope: { projectId: 'project-1', taskId: 'task-1' },
      authority: { subject: adoptIdentity.subject, serviceBindingId: adoptIdentity.serviceBindingId },
      source: {
        sessionId: 'native',
        cwd,
        owner: { adapterId: 'opencode', instanceId: installation.id, environment: 'local' },
      },
      locator: adoptLocator,
    }
    const adoptInvocation = {
      ICODE_TEAMS_CLI: basePlan.cliCommand,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(adoptLocator),
      ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(adoptContext),
    }
    await assert.rejects(
      adoptOpenCodeOriginalInvocation(
        dataDir,
        installation,
        {
          action: 'work.invocation.adopt',
          native: { sessionId: 'native', cwd },
          invocation: { ICODE_TEAMS_CLI: basePlan.cliCommand, ICODE_TEAMS_WORK_CONTEXT: basePlan.invocationContext },
        },
        async () => adoptIdentity,
        { environment: env, getNative },
      ),
      /ICODE_TEAMS_INVOCATION_CONTEXT/,
    )
    await assert.rejects(
      adoptOpenCodeOriginalInvocation(
        dataDir,
        installation,
        {
          action: 'work.invocation.adopt',
          native: { sessionId: 'native', cwd },
          invocation: adoptInvocation,
        },
        async () => ({ ...adoptIdentity, subject: 'different-user' }),
        { environment: env, getNative },
      ),
      /account or service changed/,
    )
    await assert.rejects(
      adoptOpenCodeOriginalInvocation(
        dataDir,
        installation,
        {
          action: 'work.invocation.adopt',
          native: { sessionId: 'native', cwd },
          invocation: adoptInvocation,
        },
        async () => adoptIdentity,
        { environment: env, getNative },
      ),
      /different original work scope or authority|exact original locator/,
    )
    const adoptDataDir = join(root, 'adopt-data')
    await mkdir(adoptDataDir, { recursive: true })
    const adopted = await adoptOpenCodeOriginalInvocation(
      adoptDataDir,
      installation,
      {
        action: 'work.invocation.adopt',
        native: { sessionId: 'native', cwd },
        invocation: adoptInvocation,
      },
      async () => adoptIdentity,
      { environment: env, getNative },
    )
    assert.equal(adopted.adopted, true)
    assert.deepEqual(adopted.locator, adoptLocator)
    const adoptedAgain = await adoptOpenCodeOriginalInvocation(
      adoptDataDir,
      installation,
      {
        action: 'work.invocation.adopt',
        native: { sessionId: 'native', cwd },
        invocation: adoptInvocation,
      },
      async () => adoptIdentity,
      { environment: env, getNative },
    )
    assert.equal(adoptedAgain.adopted, true)
    const { bindOpenCodeSessionInvocation } = await import('../../../domain/agent-adapter-opencode/src/client/session-invocation.js')
    const conflictingScopeContext = { ...adoptContext, scope: { projectId: 'project-other', taskId: 'task-1' } }
    await assert.rejects(
      bindOpenCodeSessionInvocation(adoptDataDir, installation, { sessionId: 'native', cwd }, {
        ICODE_TEAMS_CLI: basePlan.cliCommand,
        ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(adoptLocator),
        ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify(conflictingScopeContext),
      }),
      /different original work scope or authority/,
    )
    const pureLocatorOpenCodeResume = await bindOpenCodeSessionInvocation(adoptDataDir, installation, { sessionId: 'native', cwd }, {
      ICODE_TEAMS_CLI: basePlan.cliCommand,
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-opencode-resume-2', componentId: 'team-collaboration' }),
    })
    assert.equal(pureLocatorOpenCodeResume.ICODE_TEAMS_WORK_CONTEXT, JSON.stringify(adoptLocator))
    const conflictingLocator = { requestId: 'req-opencode-other', componentId: 'team-collaboration' }
    await assert.rejects(
      adoptOpenCodeOriginalInvocation(
        adoptDataDir,
        installation,
        {
          action: 'work.invocation.adopt',
          native: { sessionId: 'native', cwd },
          invocation: {
            ICODE_TEAMS_CLI: basePlan.cliCommand,
            ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(conflictingLocator),
            ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify({ ...adoptContext, locator: conflictingLocator }),
          },
        },
        async () => adoptIdentity,
        { environment: env, getNative },
      ),
      /exact original locator/,
    )
    await assert.rejects(
      adoptOpenCodeOriginalInvocation(
        adoptDataDir,
        installation,
        {
          action: 'work.invocation.adopt',
          native: { sessionId: 'native', cwd },
          invocation: {
            ICODE_TEAMS_CLI: basePlan.cliCommand,
            ICODE_TEAMS_WORK_CONTEXT: JSON.stringify(adoptLocator),
            ICODE_TEAMS_INVOCATION_CONTEXT: JSON.stringify({ ...adoptContext, scope: { projectId: 'project-other' } }),
          },
        },
        async () => adoptIdentity,
        { environment: env, getNative },
      ),
      /different original work scope or authority/,
    )

    const ctxVerified = await openCodeWorkLaunch(
      dataDir,
      installation,
      { action: 'context.verify-session', native: { sessionId: 'native', cwd } },
      { environment: env, getNative },
    ) as any
    assert.deepEqual(ctxVerified, { verified: true })
    await assert.rejects(
      openCodeWorkLaunch(dataDir, installation, { action: 'context.verify-session', native: { sessionId: 'missing-session', cwd } }, { environment: env, getNative }),
      /exact saved OpenCode session/,
    )
    let contextEnv: Record<string, string> | undefined
    const contextDataDir = join(root, 'context-data')
    await mkdir(contextDataDir, { recursive: true })
    const ctxStarted = await openCodeWorkLaunch(
      contextDataDir,
      installation,
      { action: 'context.start', plan: { ...basePlan, builtinSkills: installedPins } },
      {
        environment: env,
        getNative,
        launchTerminal: async invocation => {
          contextEnv = invocation.environment
          return { message: '已请求在所选终端启动当前 Agent。' }
        },
      },
    ) as any
    assert.equal(ctxStarted.status, 'requested')
    assert.equal(ctxStarted.terminalStatus, 'started')
    assert.equal(contextEnv?.ICODE_TEAMS_CONTEXT_PACKAGE, basePlan.invocationContext)
  } finally {
    await nativeService?.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode 2.4.5 maps to opencode-v2 dialect and discovers v2 skill roots', {
  category: 'unit',
  reason: 'Regression test for P1-3: openCodeVersionDialect and openCodeCategorySources must treat all verified v2 OpenCode versions (including 2.4.5) as opencode-v2 with v2 skill discovery roots.',
}, async () => {
  const { openCodeVersionDialect } = await import('../../../domain/agent-adapter-opencode/src/client/configuration-contract.js')
  const { openCodeCategorySources } = await import('../../../domain/agent-adapter-opencode/src/client/categories.js')
  assert.equal(openCodeVersionDialect('1.19.0'), 'opencode-v1')
  assert.equal(openCodeVersionDialect('1.20.0'), 'opencode-v1')
  assert.equal(openCodeVersionDialect('2.0.9'), 'opencode-v2')
  assert.equal(openCodeVersionDialect('2.4.5'), 'opencode-v2')
  assert.equal(openCodeVersionDialect('2.5.0'), 'opencode-v2')
  assert.equal(openCodeVersionDialect('2.0.8'), undefined)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-v245-skills-')))
  try {
    const home = join(root, 'home')
    const configRoot = join(root, 'config')
    const cwd = join(root, 'project')
    const sharedSkillDir = join(home, '.agents', 'skills', 'demo-v2-skill')
    const projectSkillDir = join(cwd, '.opencode', 'skills', 'proj-v2-skill')
    await Promise.all([sharedSkillDir, projectSkillDir, configRoot].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model' }))
    await writeFile(join(sharedSkillDir, 'SKILL.md'), '---\nname: demo-v2-skill\ndescription: Shared v2 skill\n---\n# Shared\n')
    await writeFile(join(projectSkillDir, 'SKILL.md'), '---\nname: proj-v2-skill\ndescription: Project v2 skill\n---\n# Project\n')

    const state = await openCodeCategorySources(
      { target: { tool: 'opencode' }, root: configRoot, version: '2.4.5' },
      'skill',
      { home, cwd },
    )
    const skillIds = state.resources.skill.map(item => item.skillId).filter(Boolean)
    assert.ok(skillIds.includes('demo-v2-skill'), '2.4.5 must discover ~/.agents/skills/* v2 root')
    assert.ok(skillIds.includes('proj-v2-skill'), '2.4.5 must discover <cwd>/.opencode/skills/* v2 root')
    assert.ok(state.files.some(file => file.dialect === 'opencode-v2'), '2.4.5 config file must use opencode-v2 dialect')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode work actions verify configRoot, isolate interactive native session cache, and preserve existing bound invocation env', {
  category: 'unit',
  reason: 'Regression test for P1-6: work.* calls must reject mismatched configRoot, use ephemeral native servers so interactive native states/busy() are never polluted, and launch with the effectiveInvocationEnv returned by bindOpenCodeSessionInvocation.',
  timeout: 30_000,
}, async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { pathToFileURL } = await import('node:url')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const { bindOpenCodeSessionInvocation } = await import('../../../domain/agent-adapter-opencode/src/client/session-invocation.js')
  const { openCodeWorkLaunch } = await import('../../../domain/agent-adapter-opencode/src/client/work-launch.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-p16-')))
  const observed = observedTestContext('opencode-p16')
  try {
    const configRoot = join(root, 'config')
    const cwd = join(root, 'workspace')
    const dataDir = join(root, 'plugins', 'agent-management', 'data')
    await Promise.all([configRoot, cwd, dataDir].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build' }))
    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}
const http = require('node:http')
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('2.4.5'); process.exit(0) }
if (args[0] !== 'serve') process.exit(9)
const port = Number(args[args.indexOf('--port') + 1])
const authorization = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const cwd = ${JSON.stringify(cwd)}
const session = { id: 'active_sess', title: 'Active session', location: { directory: cwd }, time: { updated: 1700000000000 } }
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== authorization) { res.writeHead(401).end('{}'); return }
  const p = new URL(req.url, 'http://fixture').pathname
  if (p === '/api/info') { res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] })); return }
  if (p === '/api/session/active') { res.end(JSON.stringify({ data: { active_sess: true } })); return }
  if (p === '/api/session/active_sess') { res.end(JSON.stringify({ data: session })); return }
  if (p === '/api/session/active_sess/message') { res.end(JSON.stringify({ data: [], cursor: { next: null } })); return }
  if (p === '/api/session/active_sess/permission') { res.end(JSON.stringify({ data: [] })); return }
  if (p === '/api/session/active_sess/form') { res.end(JSON.stringify({ data: [] })); return }
  res.writeHead(404).end('{}')
})
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + port }) + '\\n')
})
`,
      { mode: 0o755 },
    )
    const envObj = { ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }
    let refreshStep = 0
    const agentEnv = new AgentEnvironment({
      platform: 'win32',
      inherited: () => envObj,
      readWindows: async () => ({
        ICODE_OPENCODE_COMMAND: entry,
        OPENCODE_CONFIG_DIR: configRoot,
        PATH: `/refreshed-${++refreshStep}`,
      }),
    })
    const artifact = await packAgentAdapterOpenCode('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir: join(root, 'plugins', 'agent-adapter-opencode', 'data') }, agentEnv)
    install.inject = ['observe']
    await observed.context.plugin(install)
    const service = observed.context.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const probed = await service.call({ command: { action: 'adapter.probe' } })
    const validInstallation = {
      id: 'opencode',
      kind: 'cli',
      entry: probed.entry,
      target: probed.target,
      version: probed.provider.version,
      configRoot: probed.configRoot,
      runtimeBindingDigest: probed.launch.binding,
      status: 'ready',
    }

    await assert.rejects(
      service.call(
        {
          command: { action: 'work.defaults' },
          installation: { ...validInstallation, configRoot: join(root, 'wrong-config') },
        },
        undefined,
        { componentId: 'agent-management' },
      ),
      /binding changed/,
    )

    const preview = await service.call(
      { command: { action: 'work.preview', native: { sessionId: 'active_sess', cwd } }, installation: validInstallation },
      undefined,
      { componentId: 'agent-management' },
    )
    assert.equal(preview.available, true)
    assert.equal(preview.state, 'open')
    const refreshed = await service.call({ command: { action: 'adapter.probe', refreshEnvironment: true } })
    assert.equal(refreshed.provider.health, 'healthy')
    assert.equal(refreshed.environment.generation, 1, 'refreshEnvironment must advance generation because work.preview did not pollute interactive native busy() state')

    const workInstallation = {
      ...validInstallation,
      launchCommand: probed.launch.command,
      launchArgs: probed.launch.args,
    }
    const originalInvocation = {
      ICODE_TEAMS_CLI: join(root, 'teams-cli'),
      ICODE_TEAMS_WORK_CONTEXT: JSON.stringify({ requestId: 'req-original', componentId: 'team-collaboration' }),
    }
    await bindOpenCodeSessionInvocation(dataDir, workInstallation, { sessionId: 'active_sess', cwd }, originalInvocation)
    let launchedEnv: Record<string, string> | undefined
    const started = await openCodeWorkLaunch(
      dataDir,
      workInstallation,
      {
        action: 'work.start',
        plan: {
          contractVersion: 1,
          cwd,
          mode: 'resume',
          sessionId: 'active_sess',
          configuration: { role: 'build', model: 'fixture/model' },
          cliCommand: join(root, 'teams-cli'),
          invocationContext: JSON.stringify({ requestId: 'req-replacement', componentId: 'team-collaboration' }),
        },
      },
      {
        environment: envObj,
        launchTerminal: async invocation => {
          launchedEnv = invocation.environment
          return { message: '已请求在所选终端启动当前 Agent。' }
        },
      },
    ) as any
    assert.equal(started.status, 'requested')
    assert.equal(
      launchedEnv?.ICODE_TEAMS_WORK_CONTEXT,
      originalInvocation.ICODE_TEAMS_WORK_CONTEXT,
      'work.start must launch with effectiveInvocationEnv returned by bindOpenCodeSessionInvocation',
    )
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode Windows npm .cmd shim resolves large JS entrypoints (> 100 KiB), rejects invalid commands, and narrows optional auth errors', {
  category: 'unit',
  reason: 'Regression test for P0-2 and P1 manifest/auth-env findings: readFirstLine allows > 64 KiB JS shims, resolveOpenCodeEntry rejects empty/NUL commands, account-access is required in manifest.json, and resolveTeamsAuthEnvironment only swallows auth-management incompatibility.',
}, async () => {
  const { resolveOpenCodeEntry, resolveOpenCodeLaunch } = await import('../../../domain/agent-adapter-opencode/src/client/launch.js')
  const { resolveTeamsAuthEnvironment } = await import('../../../domain/agent-adapter-opencode/src/client/session-invocation.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-large-shim-')))
  try {
    const pkgDir = join(root, 'node_modules', 'opencode-ai')
    const binDir = join(pkgDir, 'bin')
    await mkdir(binDir, { recursive: true })
    const script = join(binDir, 'opencode')
    const largePayload = '#!/usr/bin/env node\n' + '// ' + 'x'.repeat(110 * 1024) + '\nconsole.log("2.4.5")\n'
    await writeFile(script, largePayload)
    await writeFile(join(pkgDir, 'package.json'), JSON.stringify({ name: 'opencode-ai', bin: { opencode: './bin/opencode' } }))
    const localNode = join(root, 'node.exe')
    await writeFile(localNode, 'fake-node-binary')
    const shimPath = join(root, 'opencode.cmd')
    await writeFile(shimPath, [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*',
    ].join('\r\n'))

    const launch = await resolveOpenCodeLaunch(shimPath, shimPath, {}, 'win32')
    assert.equal(launch.command, localNode)
    assert.deepEqual(launch.args, [script])
    assert.match(launch.binding, /^[a-f0-9]{64}$/)

    await writeFile(script, '#!/bin/sh\n' + '# ' + 'y'.repeat(110 * 1024) + '\n')
    await assert.rejects(resolveOpenCodeLaunch(shimPath, shimPath, {}, 'win32'), /expected Node interpreter/)

    await assert.rejects(resolveOpenCodeEntry('', {}), /command is invalid/)
    await assert.rejects(resolveOpenCodeEntry('opencode\0evil', {}), /command is invalid/)

    const manifest = JSON.parse(await readFile(join(import.meta.dirname, '../../../domain/agent-adapter-opencode/manifest.json'), 'utf8')) as {
      client: { dependencies: Array<{ componentId: string; optional?: boolean }> }
    }
    const accountDep = manifest.client.dependencies.find(d => d.componentId === 'account-access')
    const authDep = manifest.client.dependencies.find(d => d.componentId === 'auth-management')
    assert.ok(accountDep)
    assert.equal(accountDep.optional, undefined, 'account-access must be a required dependency')
    assert.equal(authDep?.optional, true, 'auth-management remains optional')

    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => {
        throw Object.assign(new Error('plugin did not declare dependency auth-management'), { code: 'UNDECLARED_DEPENDENCY' })
      }),
      /did not declare dependency/,
    )
    await assert.rejects(
      resolveTeamsAuthEnvironment(async () => {
        throw Object.assign(new Error('requires account-access@>=1.0.0-0 <2.0.0-0'), { code: 'INCOMPATIBLE_DEPENDENCY' })
      }),
      /account-access/,
    )
    const skipped = await resolveTeamsAuthEnvironment(async () => {
      throw Object.assign(new Error('requires auth-management@>=1.0.0-0 <2.0.0-0'), { code: 'INCOMPATIBLE_DEPENDENCY' })
    })
    assert.deepEqual(skipped, {})
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode native.* verifies configRoot and work.* rejects mode=new with sessionId or invalid sessionId/model', {
  category: 'unit',
  reason: 'Regression test for P1 configRoot parity on native.* and strict sessionId/model/mode=new validation in work-launch.ts.',
  timeout: 30_000,
}, async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  const { pathToFileURL } = await import('node:url')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const { openCodeWorkLaunch } = await import('../../../domain/agent-adapter-opencode/src/client/work-launch.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-validation-')))
  const observed = observedTestContext('opencode-validation')
  try {
    const configRoot = join(root, 'config')
    const cwd = join(root, 'workspace')
    const dataDir = join(root, 'data')
    await Promise.all([configRoot, cwd, dataDir].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build' }))
    const entry = join(root, 'opencode')
    await writeFile(entry, `#!${process.execPath}\nif (process.argv[2] === '--version') console.log('2.4.5'); else process.exit(9)\n`, { mode: 0o755 })

    const env = new AgentEnvironment({
      platform: 'linux',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
    })
    const artifact = await packAgentAdapterOpenCode('1.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js'])
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir }, env)
    install.inject = ['observe']
    await observed.context.plugin(install)
    const service = observed.context.get('agent-adapter-opencode') as { call(input: unknown): Promise<any> }

    const probe = await service.call({ command: { action: 'adapter.probe' } })
    const validInst = {
      id: 'opencode',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
    }
    await assert.rejects(
      service.call({ command: { action: 'native.capabilities' }, installation: { ...validInst, configRoot: join(root, 'wrong') } }),
      /binding changed/,
    )
    const caps = await service.call({ command: { action: 'native.capabilities' }, installation: validInst })
    assert.ok(caps.capabilities)
    await writeFile(entry, `#!${process.execPath}\nconsole.log('2.4.6')\n`)
    const updated = await service.call({ action: 'adapter.probe', projection: 'instances' })
    assert.equal(updated.provider.version, '2.4.6')
    await assert.rejects(service.call({ command: { action: 'native.capabilities' }, installation: validInst }), /binding changed/)
    const newCaps = await service.call({ command: { action: 'native.capabilities' }, installation: { ...validInst, version: updated.provider.version } })
    assert.deepEqual(newCaps, caps)

    const workInst = { ...validInst, kind: 'cli', status: 'ready', launchCommand: probe.launch.command, launchArgs: probe.launch.args }
    const basePlan = {
      contractVersion: 1 as const,
      cwd,
      mode: 'new' as const,
      configuration: { role: 'build', model: 'fixture/model' },
      invocationContext: JSON.stringify({ requestId: 'req-1', componentId: 'team-collaboration' }),
    }
    await assert.rejects(
      openCodeWorkLaunch(dataDir, workInst, { action: 'work.preflight', plan: { ...basePlan, sessionId: 'existing-id' } }),
      /must not specify an existing sessionId/,
    )
    await assert.rejects(
      openCodeWorkLaunch(dataDir, workInst, { action: 'work.start', plan: { ...basePlan, sessionId: 'existing-id' } }),
      /must not specify an existing sessionId/,
    )
    for (const badId of ['-flag', 'has space', 'bad\x07ctrl', 'a'.repeat(129)]) {
      await assert.rejects(
        openCodeWorkLaunch(dataDir, workInst, { action: 'work.preflight', plan: { ...basePlan, mode: 'resume', sessionId: badId } }),
        /Invalid OpenCode native session/,
      )
    }
    for (const badModel of ['-bad-flag', '-bad/model', 'deepseek-flash', 'deepseek/', '/deepseek-flash', 'provider/has space', 'bad\x00model', 'p/' + 'm'.repeat(127)]) {
      await assert.rejects(
        openCodeWorkLaunch(dataDir, workInst, { action: 'work.preflight', plan: { ...basePlan, configuration: { role: 'build', model: badModel } } }),
        /Invalid OpenCode model/,
      )
      await assert.rejects(
        openCodeWorkLaunch(dataDir, workInst, { action: 'work.start', plan: { ...basePlan, configuration: { role: 'build', model: badModel } } }),
        /Invalid OpenCode model/,
      )
      await assert.rejects(
        openCodeWorkLaunch(dataDir, workInst, {
          action: 'work.session.resume',
          model: badModel,
          native: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local', sessionId: 'valid-id', cwd },
        }),
        /Invalid OpenCode model/,
      )
    }
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: '-injected-flag', default_agent: 'build' }))
    await assert.rejects(
      openCodeWorkLaunch(dataDir, workInst, {
        action: 'work.session.resume',
        native: { adapterId: 'opencode', instanceId: 'opencode', environment: 'local', sessionId: 'valid-id', cwd },
      }),
      /Invalid OpenCode model/,
    )
  } finally {
    await observed.context.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode configuration port isolates per-category cache and redacts sensitive keys in definition captures', {
  category: 'unit',
  reason: 'Regression test for P1 UI config port cache isolation across model/mcp/skill/agent switches and secret redaction in definition() captures.',
}, async () => {
  const { openCodeConfigurationPort } = await import('../../../domain/agent-adapter-opencode/src/client/ui/configuration-port.js')
  const mcpDocContent = JSON.stringify({
    mcp: {
      servers: {
        remoteSrv: { type: 'remote', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer mcp-secret-token', 'X-Key': 'hdr-secret' } },
        localSrv: { type: 'local', command: ['npx', 'srv'], environment: { GH_PAT: 'ghp_super_secret', API_KEY: 'env-secret' } },
        nativeSrv: { type: 'remote', url: 'https://native.example.com', timeout: 5000, headers: { Authorization: 'Bearer native-secret' }, oauth: { clientSecret: 'oauth-secret' } },
      },
    },
  })
  const modelDocContent = JSON.stringify({
    model: 'myprov/m1',
    providers: {
      myprov: {
        name: 'My Provider',
        options: { baseURL: 'https://api.example.com', apiKey: 'sk-live-secret-1', api_key: 'sk-live-secret-2', token: 'tok-secret', secret: 'sec-val', password: 'pw-val', authorization: 'Bearer auth-val' },
        headers: { 'X-Custom': 'hdr-val' },
        environment: { SECRET_VAR: 'env-val' },
        env: { OTHER_VAR: 'env-val-2' },
      },
    },
  })
  const request = async <T>(command: Record<string, unknown>): Promise<T> => {
    if (command.action === 'agent.files.list') {
      return { inventory: { root: '/cfg', version: '2.4.5', roles: [], diagnostics: ['agent-diag'] } } as T
    }
    if (command.action === 'configuration.list') {
      const cat = String(command.category)
      return {
        configuration: {
          binding: `b-${cat}`,
          root: '/cfg',
          version: '2.4.5',
          files: [{ key: `${cat}-file`, label: cat, path: `/cfg/${cat}.jsonc`, category: cat, dialect: 'opencode-v2' }],
          resources: { model: [], skill: [], mcp: [], plugin: [] },
          diagnostics: [`${cat}-diag`],
        },
      } as T
    }
    if (command.action === 'configuration.read') {
      const isMcp = command.key === 'mcp-file'
      return {
        document: {
          key: String(command.key),
          path: isMcp ? '/cfg/mcp.jsonc' : '/cfg/model.jsonc',
          label: isMcp ? 'mcp' : 'model',
          content: isMcp ? mcpDocContent : modelDocContent,
          revision: 'rev-1',
          format: 'jsonc',
          scope: 'roles',
          dialect: 'opencode-v2',
        },
      } as T
    }
    throw new Error(`unexpected ${String(command.action)}`)
  }
  const port = openCodeConfigurationPort(request)
  const mcpRows = await port.list('mcp', '/proj')
  const modelRows = await port.list('model', '/proj')
  await port.list('skill', '/proj')
  await port.list('agent', '/proj')

  assert.deepEqual(port.issues!('mcp', '/proj'), ['mcp-diag'])
  assert.deepEqual(port.issues!('model', '/proj'), ['model-diag'])
  assert.deepEqual(port.issues!('skill', '/proj'), ['skill-diag'])
  assert.deepEqual(port.issues!('agent', '/proj'), ['agent-diag'])

  const appliedMcp = await port.applyDefinition!('mcp', {
    category: 'mcp',
    name: 'added-remote',
    toolType: null,
    payload: { kind: 'mcp', transport: 'http', url: 'https://added.example.com', headers: {} },
  })
  assert.equal(appliedMcp.resource.id, 'mcp-file/mcp/added-remote')
  assert.equal((appliedMcp.native as { binding?: string }).binding, 'b-mcp')
  const createdModel = await port.create!('model', 'second-prov')
  assert.equal((createdModel.native as { binding?: string }).binding, 'b-model')

  const modelDoc = await port.read('model', modelRows[0]!, '/proj')
  const modelDef = await port.definition!('model', modelDoc, modelDoc.content)
  assert.equal(modelDef.payload.kind, 'native')
  if (modelDef.payload.kind === 'native') {
    for (const leaked of ['sk-live-secret-1', 'sk-live-secret-2', 'tok-secret', 'sec-val', 'pw-val', 'auth-val', 'hdr-val', 'env-val', 'env-val-2']) {
      assert.equal(modelDef.payload.content.includes(leaked), false, `model definition must redact ${leaked}`)
    }
    assert.ok(modelDef.payload.content.includes('https://api.example.com'), 'non-sensitive baseURL preserved')
    assert.ok(modelDef.payload.content.includes('myprov/m1'), 'non-sensitive model preserved')
  }

  for (const row of mcpRows) {
    const doc = await port.read('mcp', row, '/proj')
    const def = await port.definition!('mcp', doc, doc.content)
    const serialized = JSON.stringify(def)
    for (const leaked of ['mcp-secret-token', 'hdr-secret', 'ghp_super_secret', 'env-secret', 'native-secret', 'oauth-secret']) {
      assert.equal(serialized.includes(leaked), false, `mcp definition for ${row.name} must redact ${leaked}`)
    }
  }
})

caseTest('OpenCode native sessions guard double-send race, interrupt on prompt timeout, allow list/options at 100 states, and clear answered requests', {
  category: 'unit',
  reason: 'Regression test for P1 native session concurrency, timeout abort, 100-state list/options access, and immediate requestId cleanup.',
  timeout: 30_000,
}, async () => {
  const { OpenCodeNativeSessions } = await import('../../../domain/agent-adapter-opencode/src/client/native-sessions.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-native-p1-')))
  const fixturePath = join(root, 'server.mjs')
  const logPath = join(root, 'events.jsonl')
  await writeFile(
    fixturePath,
    `import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const logFile = ${JSON.stringify(logPath)}
const cwd = ${JSON.stringify(root)}
const log = (entry) => appendFileSync(logFile, JSON.stringify(entry) + '\\n')
let pendingPermission = [{ id: 'perm-1', permission: 'shell' }]
let agentMode = 'slow-ok'
let promptMode = 'ok'
const server = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== auth) { res.writeHead(401).end('{}'); return }
  const u = new URL(req.url, 'http://127.0.0.1')
  const p = u.pathname
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  if (p === '/api/info') { res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] })); return }
  if (p === '/api/session' && req.method === 'GET') { res.end(JSON.stringify({ data: [] })); return }
  if (p === '/api/model') { res.end(JSON.stringify({ data: [{ providerID: 'p', modelID: 'm', name: 'M', enabled: true }] })); return }
  if (p === '/api/agent') { res.end(JSON.stringify({ data: [{ id: 'build', name: 'Build', mode: 'primary' }] })); return }
  if (p === '/api/session/active') { res.end(JSON.stringify({ data: {} })); return }
  const m = p.match(/^\\/api\\/session\\/([^/]+)(\\/.*)?$/)
  if (m) {
    const sid = decodeURIComponent(m[1]), rest = m[2] || ''
    if (!rest && req.method === 'GET') { res.end(JSON.stringify({ data: { id: sid, location: { directory: cwd }, time: { updated: 1700000000000 } } })); return }
    if (rest === '/message') { res.end(JSON.stringify({ data: [], cursor: { next: null } })); return }
    if (rest === '/permission') { res.end(JSON.stringify({ data: pendingPermission })); return }
    if (rest === '/form') { res.end(JSON.stringify({ data: [] })); return }
    if (rest === '/permission/perm-1/reply' && req.method === 'POST') { pendingPermission = []; res.end(JSON.stringify({ ok: true })); return }
    if (rest === '/agent' && req.method === 'POST') {
      log({ event: 'agent', agent: body.agent })
      if (body.agent === 'fail-setup') {
        await new Promise(r => setTimeout(r, 80))
        res.writeHead(500).end('{}')
        return
      }
      await new Promise(r => setTimeout(r, 150))
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (rest === '/prompt' && req.method === 'POST') {
      log({ event: 'prompt', text: body.text })
      if (body.text === 'hang-prompt') {
        // Never respond so request times out
        return
      }
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (rest === '/interrupt' && req.method === 'POST') {
      log({ event: 'interrupt', sid })
      res.end(JSON.stringify({ ok: true }))
      return
    }
  }
  res.writeHead(404).end('{}')
})
server.listen(port, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + port }) + '\\n')
})
`,
  )
  const service = new OpenCodeNativeSessions(process.execPath, '2.4.5', [fixturePath], process.env, 300)
  try {
    const snap = await service.call({ action: 'native.read', sessionId: 's-main' })
    assert.equal(snap.requests.length, 1)
    await service.call({ action: 'native.respond', sessionId: 's-main', requestId: 'perm-1', response: { decision: 'once' } })
    await assert.rejects(
      service.call({ action: 'native.respond', sessionId: 's-main', requestId: 'perm-1', response: { decision: 'once' } }),
      /Native request expired/,
    )

    const failingSend = service.call({ action: 'native.send', sessionId: 's-main', message: 'first', parameters: { role: 'fail-setup' } })
    await new Promise(r => setTimeout(r, 15))
    await assert.rejects(
      service.call({ action: 'native.send', sessionId: 's-main', message: 'concurrent-second' }),
      /Wait for the native OpenCode execution/,
    )
    await assert.rejects(failingSend, /500/)
    const afterRollback = await service.call({ action: 'native.send', sessionId: 's-main', message: 'after-rollback' })
    assert.deepEqual(afterRollback, { accepted: true })

    await service.call({ action: 'native.read', sessionId: 's-timeout' })
    await assert.rejects(
      service.call({ action: 'native.send', sessionId: 's-timeout', message: 'hang-prompt' }),
      error => error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'),
    )
    const events = (await readFile(logPath, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(e => e.event === 'interrupt' && e.sid === 's-timeout'), 'prompt timeout must attempt POST /interrupt')

    for (let i = 0; i < 98; i++) {
      await service.call({ action: 'native.read', sessionId: `s-pad-${i}` })
    }
    const listed = await service.call({ action: 'native.list' })
    assert.ok(Array.isArray(listed.sessions))
    const opts = await service.call({ action: 'native.options' })
    assert.equal(opts.options.models.length, 1)
    await assert.rejects(
      service.call({ action: 'native.read', sessionId: 's-overflow-101' }),
      /view limit reached/,
    )
  } finally {
    await service.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('Packaged OpenCode adapter supports HTTP v2 session capture with echo guard, streaming export, snapshot codec, and dual-remapped native import with 409 conflict & GET verification', {
  category: 'unit',
  reason: 'Verifies OpenCode session.capture.list with provenance echo-upload guard, streaming session.export.* over serve --stdio without sessionsRoot, session.snapshot.{inspect,verify,read-messages,extract}, and session.import.* with ses_+msg_+part PK remapping, explicit 409 Conflict failure, atomic provenance before import, zero-LLM GET verification, and terminal/manual open.',
  timeout: 60_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { checkedAdapterDescription } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { checkedSessionImportProvenance } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const { openCodeImportProvenancePath } = await import('../../../domain/agent-adapter-opencode/src/client/session-capture.js')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-session-unify-')))
  const observed = observedTestContext('opencode-session-unify')
  const ctx = observed.context
  const managementCaller = { componentId: 'agent-management' }
  const executionCaller = { componentId: 'agent-execution' }
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

  try {
    const configRoot = join(root, 'config')
    const sourceWorkspace = join(root, 'source-workspace')
    const targetWorkspace = join(root, 'target-workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-opencode', 'data')
    await mkdir(configRoot, { recursive: true })
    await mkdir(sourceWorkspace, { recursive: true })
    await mkdir(targetWorkspace, { recursive: true })
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({
      model: 'fixture/model',
      default_agent: 'build',
      agents: { build: { name: 'Build' } },
    }))

    const serverScript = join(root, 'opencode-v2-fixture.mjs')
    const cliVersion = join(root, 'cli-version')
    const versionLog = join(root, 'version-probes')
    const probes = async () => (await readFile(versionLog, 'utf8')).trim().split('\n')
    await writeFile(cliVersion, '2.0.9')
    const forceConflictFile = join(root, 'force-409.flag')
    const bumpUpdatedFile = join(root, 'bump-updated.flag')
    const importLogFile = join(root, 'import-calls.jsonl')
    const sourceSessionId = 'ses_source_001'
    const olderSessionId = 'ses_older_002'
    const bigText = 'o'.repeat(280 * 1024)

    await writeFile(serverScript, `
import { createServer } from 'node:http'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args[0] === '--version') {
  const version = readFileSync(${JSON.stringify(cliVersion)}, 'utf8')
  appendFileSync(${JSON.stringify(versionLog)}, version + '\\n')
  console.log(version)
  process.exit(0)
}
if (!existsSync(${JSON.stringify(cliVersion)})) process.exit(127)
const port = Number(args[args.indexOf('--port') + 1])
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const dataDir = ${JSON.stringify(dataDir)}
const sourceWorkspace = ${JSON.stringify(sourceWorkspace)}
const forceConflictFile = ${JSON.stringify(forceConflictFile)}
const bumpUpdatedFile = ${JSON.stringify(bumpUpdatedFile)}
const importLogFile = ${JSON.stringify(importLogFile)}

const sessions = new Map()
const messageStore = new Map()
const globalMessageIds = new Set()

const srcMessages = [
  {
    id: 'msg_src_u1',
    info: {
      id: 'msg_src_u1',
      sessionID: ${JSON.stringify(sourceSessionId)},
      role: 'user',
      time: { created: 1710000001000 },
    },
    parts: [
      { id: 'prt_src_1', sessionID: ${JSON.stringify(sourceSessionId)}, messageID: 'msg_src_u1', type: 'text', text: 'Implement OpenCode export\\n' + ${JSON.stringify(bigText)} },
    ],
  },
  {
    id: 'msg_src_a1',
    info: {
      id: 'msg_src_a1',
      sessionID: ${JSON.stringify(sourceSessionId)},
      parentID: 'msg_src_u1',
      role: 'assistant',
      agent: 'build',
      providerID: 'anthropic',
      modelID: 'claude-sonnet-4-5',
      finish: 'stop',
      time: { created: 1710000002000, completed: 1710000004000 },
      tokens: { input: 120, output: 45, reasoning: 15, cache: { read: 30, write: 10 } },
    },
    parts: [
      {
        id: 'prt_src_2',
        sessionID: ${JSON.stringify(sourceSessionId)},
        messageID: 'msg_src_a1',
        type: 'tool',
        tool: 'edit',
        state: { status: 'completed', input: { filePath: join(sourceWorkspace, 'src/main.ts') }, output: 'patched' },
      },
      {
        id: 'prt_src_3',
        sessionID: ${JSON.stringify(sourceSessionId)},
        messageID: 'msg_src_a1',
        type: 'patch',
        files: [join(sourceWorkspace, 'src/helper.ts')],
      },
      {
        id: 'prt_src_4',
        sessionID: ${JSON.stringify(sourceSessionId)},
        messageID: 'msg_src_a1',
        type: 'text',
        text: 'Updated main.ts and helper.ts.',
      },
    ],
  },
]

sessions.set(${JSON.stringify(sourceSessionId)}, {
  id: ${JSON.stringify(sourceSessionId)},
  title: 'OpenCode unified session',
  directory: sourceWorkspace,
  location: { directory: sourceWorkspace },
  parentID: 'ses_parent_should_be_cleared',
  version: '2.4.5',
  revert: { messageID: 'msg_src_u1' },
  time: { created: 1710000001000, updated: 1710000005000 },
})
messageStore.set(${JSON.stringify(sourceSessionId)}, srcMessages)
for (const m of srcMessages) globalMessageIds.add(m.id)

sessions.set(${JSON.stringify(olderSessionId)}, {
  id: ${JSON.stringify(olderSessionId)},
  title: 'Older OpenCode session',
  directory: sourceWorkspace,
  location: { directory: sourceWorkspace },
  version: '2.4.5',
  time: { created: 1710000000000, updated: 1710000000500 },
})
messageStore.set(${JSON.stringify(olderSessionId)}, [])

createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== auth) { res.writeHead(401).end('{}'); return }
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  let rawBody = ''
  for await (const chunk of req) rawBody += chunk
  const body = rawBody ? JSON.parse(rawBody) : undefined

  if (path === '/api/info') {
    res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] }))
    return
  }
  if (path === '/api/session' && req.method === 'GET') {
    const list = [...sessions.values()].map(s => {
      if (existsSync(bumpUpdatedFile) && s.id !== ${JSON.stringify(sourceSessionId)} && s.id !== ${JSON.stringify(olderSessionId)}) {
        return { ...s, time: { ...s.time, updated: s.time.updated + 5000 } }
      }
      return s
    }).sort((a, b) => b.time.updated - a.time.updated)
    const limit = Number(url.searchParams.get('limit') || '40')
    res.end(JSON.stringify({ data: list.slice(0, limit), cursor: { next: null } }))
    return
  }
  const expMatch = /^\\/api\\/experimental\\/session\\/([^/]+)\\/export$/.exec(path)
  if (expMatch && req.method === 'GET') {
    const sid = decodeURIComponent(expMatch[1])
    const info = sessions.get(sid)
    if (!info) { res.writeHead(404).end('{}'); return }
    res.end(JSON.stringify({ info, messages: messageStore.get(sid) || [] }))
    return
  }
  if (path === '/api/experimental/session/import' && req.method === 'POST') {
    const newId = body?.info?.id
    const provHash = newId ? createHash('sha256').update(newId).digest('hex') : ''
    const provenancePrewritten = newId ? existsSync(join(dataDir, 'import-provenance', provHash + '.json')) : false
    appendFileSync(importLogFile, JSON.stringify({
      newId,
      provenancePrewritten,
      info: body?.info,
      messages: body?.messages,
      location: body?.location,
    }) + '\\n')
    if (existsSync(forceConflictFile)) {
      res.writeHead(409).end(JSON.stringify({ error: 'Session messages already exist' }))
      return
    }
    if (!newId || sessions.has(newId)) {
      res.writeHead(409).end(JSON.stringify({ error: 'Session ID already exists' }))
      return
    }
    // Enforce real OpenCode SQLite global PK on session_message.id!
    for (const msg of (body.messages || [])) {
      const mid = msg.id || msg.info?.id
      if (!mid || globalMessageIds.has(mid)) {
        res.writeHead(409).end(JSON.stringify({ error: 'Session messages already exist: ' + mid }))
        return
      }
    }
    for (const msg of (body.messages || [])) {
      globalMessageIds.add(msg.id || msg.info?.id)
    }
    const storedInfo = {
      ...body.info,
      directory: body.location?.directory || body.info.directory,
      location: { directory: body.location?.directory || body.info.directory },
      time: { created: body.info?.time?.created || 1710000010000, updated: 1710000099000 },
    }
    sessions.set(newId, storedInfo)
    messageStore.set(newId, body.messages || [])
    res.end(JSON.stringify({ data: storedInfo }))
    return
  }
  const msgMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(path)
  if (msgMatch && req.method === 'GET') {
    const sid = decodeURIComponent(msgMatch[1])
    if (!sessions.has(sid)) { res.writeHead(404).end('{}'); return }
    res.end(JSON.stringify({ data: messageStore.get(sid) || [], cursor: { next: null } }))
    return
  }
  const sessMatch = /^\\/api\\/session\\/([^/]+)$/.exec(path)
  if (sessMatch && req.method === 'GET') {
    const sid = decodeURIComponent(sessMatch[1])
    const s = sessions.get(sid)
    if (!s) { res.writeHead(404).end('{}'); return }
    res.end(JSON.stringify({ data: s }))
    return
  }
  res.writeHead(404).end('{}')
}).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ url: 'http://127.0.0.1:' + port }))
})
process.stdin.resume()
process.stdin.once('end', () => process.exit(0))
`)

    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}\nconst c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(serverScript)},...process.argv.slice(2)],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));\n`,
      { mode: 0o755 },
    )

    let terminalMode: 'manual' | 'resumed' = 'manual'
    const terminalCalls: Array<{ command: string; args: string[]; cwd: string }> = []
    const mockStartTerminal = async (invocation: { command: string; args: string[] }, opts: { cwd: string }) => {
      terminalCalls.push({ command: invocation.command, args: invocation.args, cwd: opts.cwd })
      if (terminalMode === 'manual') {
        return {
          message: 'Headless Linux requires manual resume',
          instructions: `cd ${opts.cwd} && opencode ${invocation.args.join(' ')}`,
        }
      }
      return { message: 'Opened OpenCode terminal' }
    }

    const env = new AgentEnvironment({
      platform: 'linux',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
    })
    const artifact = await packAgentAdapterOpenCode('2.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir }, env, mockStartTerminal)
    install.inject = ['observe']
    await ctx.plugin(install)
    const adapter = ctx.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: (id: string, input: unknown) => Promise<unknown>, caller?: { componentId: string }): Promise<any>
    }

    const described = checkedAdapterDescription(await adapter.call({ action: 'adapter.describe' }), 'agent-adapter-opencode')
    assert.deepEqual(described.snapshotFormats, ['opencode-session-json'])
    assert.equal(described.captureMinVersion, '2.0.9')
    assert.throws(() => checkedAdapterDescription({ ...described, captureMinVersion: 'invalid' }, 'agent-adapter-opencode'), /Invalid Agent adapter description/)
    assert.deepEqual(described.sessionCapabilities, {
      capture: true,
      export: true,
      import: true,
      sessionIdFormat: 'opaque',
      canonicalToolId: 'opencode',
      sessionEnvVars: ['OPENCODE_SESSION_ID'],
    })
    for (const action of [
      'session.capture.list',
      'session.snapshot.inspect',
      'session.snapshot.verify',
      'session.snapshot.read-messages',
      'session.snapshot.extract',
    ]) {
      assert.ok(described.actions.includes(action), `adapter.describe missing action ${action}`)
    }

    const owner = { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' as const }
    const discover = () => adapter.call({ action: 'adapter.probe', projection: 'instances' })
    const capture = () => adapter.call({ command: { action: 'session.capture.list', owner } }, undefined, managementCaller)
    assert.equal((await discover()).provider.version, '2.0.9')
    await rm(cliVersion)
    await assert.rejects(capture(), /OpenCode native server failed to start \(127\)/)
    assert.deepEqual(await probes(), ['2.0.9'])
    await writeFile(cliVersion, '2.4.0')
    assert.equal((await discover()).provider.version, '2.4.0')
    await writeFile(cliVersion, '2.4.5')
    await assert.rejects(capture(), /OpenCode server identity is not verified/)
    assert.deepEqual(await probes(), ['2.0.9', '2.4.0'])
    assert.equal((await capture()).items.length, 2)
    const probe = await discover()
    assert.equal(probe.provider.version, '2.4.5')
    assert.equal(probe.provider.health, 'healthy')
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
      checkedAt: new Date().toISOString(),
    }

    await assert.rejects(
      adapter.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, executionCaller),
      /requires agent-management/,
    )
    await assert.rejects(
      adapter.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, executionCaller),
      /requires agent-management/,
    )
    await assert.rejects(
      adapter.call({ command: { action: 'session.import.capabilities' }, installation }, undefined, managementCaller),
      /requires its execution coordinator/,
    )

    const listed = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(listed.items.length, 2)
    assert.equal(listed.items[0].sessionId, sourceSessionId)
    assert.equal(listed.items[0].watermark, '1710000005000')
    assert.equal(listed.items[0].updatedAtMs, 1710000005000)
    assert.equal(listed.items[0].cwd, sourceWorkspace)

    const filteredAfter = await adapter.call(
      { command: { action: 'session.capture.list', owner, modifiedAfterMs: 1710000001000 }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(filteredAfter.items.map((x: { sessionId: string }) => x.sessionId), [sourceSessionId])

    const filteredTarget = await adapter.call(
      { command: { action: 'session.capture.list', owner, targetSessionIds: [olderSessionId] }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(filteredTarget.items.map((x: { sessionId: string }) => x.sessionId), [olderSessionId])
    assert.deepEqual(await probes(), ['2.0.9', '2.4.0', '2.4.5'])

    const exportCaps = await adapter.call(
      { command: { action: 'session.export.capabilities' }, installation },
      undefined,
      managementCaller,
    )
    assert.equal(exportCaps.format, 'opencode-session-json')
    assert.equal(exportCaps.schemaVersion, 1)
    assert.deepEqual(exportCaps.modes, ['full-stream'])
    assert.equal(exportCaps.nativeImport, true)
    assert.deepEqual(exportCaps.source, { nativeOwner: owner })
    assert.equal('sessionsRoot' in exportCaps.source, false, 'OpenCode export capabilities must not expose sessionsRoot')

    const opened = await adapter.call(
      { command: { action: 'session.export.open', sessionId: sourceSessionId, mode: 'full-stream', expectedOwner: owner }, installation },
      undefined,
      managementCaller,
    )
    const exportChunks: Buffer[] = []
    let offset = 0
    let pagesRead = 0
    let exportMeta: any
    for (;;) {
      const page = await adapter.call(
        { command: { action: 'session.export.read', handle: opened.handle, offset } },
        undefined,
        managementCaller,
      )
      pagesRead += 1
      exportChunks.push(Buffer.from(page.data, 'base64'))
      offset = page.nextOffset
      if (page.done) {
        exportMeta = page.metadata
        break
      }
    }
    await adapter.call(
      { command: { action: 'session.export.close', handle: opened.handle } },
      undefined,
      managementCaller,
    )
    assert.ok(pagesRead >= 2, 'exported JSON > 256 KiB must stream in multiple 256 KiB pages')
    const exportedBytes = Buffer.concat(exportChunks)
    const exportedSha = createHash('sha256').update(exportedBytes).digest('hex')
    assert.equal(exportMeta.format, 'opencode-session-json')
    assert.equal(exportMeta.sha256, exportedSha)
    assert.equal(exportMeta.bytes, exportedBytes.byteLength)
    assert.equal(exportMeta.sessionId, sourceSessionId)

    const materializedPath = join(root, 'materialized-opencode.json')
    await writeFile(materializedPath, exportedBytes)

    const wrappedPath = join(root, 'wrapped-opencode.json')
    await writeFile(wrappedPath, JSON.stringify({ data: JSON.parse(exportedBytes.toString('utf8')) }))
    const inspectedWrapped = await adapter.call(
      { command: { action: 'session.snapshot.inspect', owner, filePath: wrappedPath } },
      undefined,
      managementCaller,
    )
    assert.equal(inspectedWrapped.compatible, true)
    assert.equal(inspectedWrapped.sessionId, sourceSessionId)

    const inspected = await adapter.call(
      { command: { action: 'session.snapshot.inspect', owner, filePath: materializedPath } },
      undefined,
      managementCaller,
    )
    assert.equal(inspected.compatible, true)
    assert.equal(inspected.format, 'opencode-session-json')
    assert.equal(inspected.sessionId, sourceSessionId)
    assert.equal(inspected.cwd, sourceWorkspace)
    assert.equal(inspected.title, 'OpenCode unified session')
    assert.equal(inspected.checkpoint, exportMeta.checkpoint)

    const verified = await adapter.call(
      {
        command: {
          action: 'session.snapshot.verify',
          format: 'opencode-session-json',
          filePath: materializedPath,
          expected: {
            sha256: exportMeta.sha256,
            bytes: exportMeta.bytes,
            sessionId: sourceSessionId,
            schemaVersion: 1,
            checkpoint: exportMeta.checkpoint,
            cwd: sourceWorkspace,
          },
        },
      },
      undefined,
      managementCaller,
    )
    assert.deepEqual(verified, { ok: true })
    await assert.rejects(
      adapter.call(
        {
          command: {
            action: 'session.snapshot.verify',
            format: 'opencode-session-json',
            filePath: materializedPath,
            expected: {
              sha256: 'f'.repeat(64),
              bytes: exportMeta.bytes,
              sessionId: sourceSessionId,
              schemaVersion: 1,
              checkpoint: exportMeta.checkpoint,
              cwd: sourceWorkspace,
            },
          },
        },
        undefined,
        managementCaller,
      ),
      /digest-mismatch/,
    )

    const messages = await adapter.call(
      { command: { action: 'session.snapshot.read-messages', format: 'opencode-session-json', filePath: materializedPath, offset: 0, limit: 10 } },
      undefined,
      managementCaller,
    )
    assert.equal(messages.total, 2)
    assert.equal(messages.messages[0].role, 'user')
    assert.equal(messages.messages[1].role, 'assistant')
    assert.ok(messages.messages[1].content.includes('Updated main.ts and helper.ts.'))

    const extracted = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'opencode-session-json', filePath: materializedPath, maxEvents: 2, maxTurns: 1 } },
      undefined,
      managementCaller,
    )
    assert.equal(extracted.index.agentTool, 'opencode')
    assert.equal(extracted.index.sourceFormat, 'opencode-session-json/v1')
    assert.equal(extracted.index.sessionId, sourceSessionId)
    assert.equal(extracted.index.modelProvider, 'anthropic')
    assert.equal(extracted.index.modelId, 'claude-sonnet-4-5')
    assert.equal(extracted.index.agentProfile, 'build')
    assert.equal(extracted.index.totalTokens, 220)
    assert.equal(extracted.cwd, sourceWorkspace)
    assert.deepEqual(
      extracted.domainTurnsPage.touchedFiles.sort(),
      [join(sourceWorkspace, 'src/helper.ts'), join(sourceWorkspace, 'src/main.ts')].sort(),
    )
    assert.equal(extracted.eventsPage.events.length, 2)
    assert.ok(extracted.eventsPage.nextCursor !== undefined)
    assert.equal(extracted.domainTurnsPage.turns.length, 1)
    assert.ok(extracted.domainTurnsPage.nextCursor !== undefined)

    const importCaps = await adapter.call(
      { command: { action: 'session.import.capabilities' }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(importCaps.supported, true)
    assert.equal(importCaps.format, 'opencode-session-json')
    assert.equal(importCaps.verification, 'opencode-http-session-read')

    const authority = { subject: 'user-oc', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-oc-recipient' }
    const makeJob = (requestId: string, action: 'session.import.prepare' | 'session.import.get' | 'session.import.load' | 'session.import.open') => ({
      key: hash(['opencode-import', requestId]),
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan: {
              snapshot: { path: materializedPath, metadata: exportMeta },
              source: {
                snapshotId: 'snap-oc-1',
                streamId: 'stream-oc-1',
                contributorId: 'bob',
                deviceId: 'dev-oc-source',
                cwd: sourceWorkspace,
              },
              mapping: [{ sourceRoot: sourceWorkspace, targetRoot: targetWorkspace }],
              configuration: { role: 'build', model: 'fixture/model' },
            },
          }
        : {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })

    const waitForStage = async (requestId: string, doneStages: string[]) => {
      for (let i = 0; i < 100; i++) {
        const receipt = await adapter.call(
          { command: { action: 'session.import.get', job: makeJob(requestId, 'session.import.get') }, installation },
          undefined,
          executionCaller,
        )
        if (receipt && doneStages.includes(receipt.stage)) return receipt
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for OpenCode import stage ${doneStages.join('/')}`)
    }

    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeJob('req-oc-1', 'session.import.prepare') }, installation },
      undefined,
      executionCaller,
    )
    const prepared = await waitForStage('req-oc-1', ['prepared', 'failed'])
    assert.equal(prepared.stage, 'prepared', prepared.diagnostic)
    const newSessionId = prepared.native.sessionId as string
    assert.ok(newSessionId.startsWith('ses_'))
    assert.notEqual(newSessionId, sourceSessionId)
    assert.equal(prepared.native.cwd, targetWorkspace)

    await adapter.call(
      { command: { action: 'session.import.load', job: makeJob('req-oc-1', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const loaded = await waitForStage('req-oc-1', ['loaded', 'failed'])
    assert.equal(loaded.stage, 'loaded', loaded.diagnostic)
    assert.equal(loaded.loadedEvidence.kind, 'opencode-http-session-read')
    assert.equal(loaded.loadedEvidence.cwd, targetWorkspace)
    assert.equal(loaded.loadedEvidence.liveMessages, 2)

    const importLogs = (await readFile(importLogFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.equal(importLogs.length, 1)
    assert.equal(importLogs[0].provenancePrewritten, true, 'provenance ledger MUST be written before POST /api/experimental/session/import')
    assert.equal(importLogs[0].info.id, newSessionId)
    assert.equal(importLogs[0].info.directory, targetWorkspace)
    assert.equal(importLogs[0].info.parentID, undefined, 'info.parentID must be cleared')
    assert.equal(importLogs[0].location.directory, targetWorkspace)
    const [importedU1, importedA1] = importLogs[0].messages
    assert.ok(importedU1.id.startsWith('msg_') && importedU1.id !== 'msg_src_u1')
    assert.ok(importedA1.id.startsWith('msg_') && importedA1.id !== 'msg_src_a1')
    assert.equal(importedU1.info.id, importedU1.id)
    assert.equal(importedU1.info.sessionID, newSessionId)
    assert.equal(importedA1.info.id, importedA1.id)
    assert.equal(importedA1.info.sessionID, newSessionId)
    assert.equal(importedA1.info.parentID, importedU1.id, 'msg.info.parentID must be remapped via msgIdMap')
    assert.equal(importLogs[0].info.revert.messageID, importedU1.id, 'info.revert.messageID must be remapped via msgIdMap')
    for (const part of [...importedU1.parts, ...importedA1.parts]) {
      assert.equal(part.sessionID, newSessionId)
      assert.ok(part.id.startsWith('prt_'))
    }
    assert.equal(importedU1.parts[0].messageID, importedU1.id)
    assert.equal(importedA1.parts[0].messageID, importedA1.id)

    const provPath = openCodeImportProvenancePath(dataDir, newSessionId)
    const provRecord = JSON.parse(await readFile(provPath, 'utf8'))
    assert.equal(provRecord.importedUpdatedAt, 1710000099000)
    const checkedProv = checkedSessionImportProvenance(provRecord.provenance, newSessionId)
    assert.equal(checkedProv.kind, 'opencode-session-import')
    assert.equal(checkedProv.inherited.usage.totalTokens, 220)

    const afterImportList = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.ok(
      !afterImportList.items.some((item: { sessionId: string }) => item.sessionId === newSessionId),
      'unmodified imported session must be skipped by echo-upload guard',
    )

    await writeFile(bumpUpdatedFile, '1')
    const afterTurnList = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.ok(
      afterTurnList.items.some((item: { sessionId: string }) => item.sessionId === newSessionId),
      'modified imported session must be captured once time.updated advances',
    )

    const manualOpen = await adapter.call(
      { command: { action: 'session.import.open', job: makeJob('req-oc-1', 'session.import.open') }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(manualOpen.stage, 'loaded')
    assert.equal(manualOpen.terminal.status, 'manual-required')
    assert.ok(manualOpen.terminal.instructions.includes(`--session ${newSessionId}`))

    terminalMode = 'resumed'
    const resumedOpen = await adapter.call(
      { command: { action: 'session.import.open', job: makeJob('req-oc-1', 'session.import.open') }, installation },
      undefined,
      executionCaller,
    )
    assert.equal(resumedOpen.stage, 'opened')
    assert.equal(resumedOpen.terminal.status, 'resumed')
    assert.equal(terminalCalls.at(-1)?.cwd, targetWorkspace)

    await writeFile(forceConflictFile, '1')
    await adapter.call(
      { command: { action: 'session.import.prepare', job: makeJob('req-oc-409', 'session.import.prepare') }, installation },
      undefined,
      executionCaller,
    )
    const prepared409 = await waitForStage('req-oc-409', ['prepared', 'failed'])
    assert.equal(prepared409.stage, 'prepared')
    await adapter.call(
      { command: { action: 'session.import.load', job: makeJob('req-oc-409', 'session.import.load') }, installation },
      undefined,
      executionCaller,
    )
    const failed409 = await waitForStage('req-oc-409', ['loaded', 'failed'])
    assert.equal(failed409.stage, 'failed')
    assert.match(failed409.diagnostic, /409/)
    await writeFile(cliVersion, '2.4.6')
    assert.equal((await adapter.call({ action: 'adapter.probe' })).provider.version, '2.4.6')
    await assert.rejects(capture(), /installation changed; unload before reconnecting/)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode snapshot extract supports asymmetric pagination (skipEvents/skipTurns) and enforces 64 MiB V8-safe cap, isAbsolute, O_NOFOLLOW, and HTTP streaming limits', {
  category: 'unit',
  reason: 'Regression test for P1 #4 (asymmetric pagination and single-page error counts) and P1 #11 (honest 64 MiB ceiling, O_NOFOLLOW, isAbsolute, and streaming HTTP response byte cap).',
  timeout: 45_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const { truncate } = await import('node:fs/promises')
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const { OPENCODE_SESSION_MAX_BYTES } = await import('../../../domain/agent-adapter-opencode/src/client/session-snapshot.js')
  const { OpenCodeNativeSessions } = await import('../../../domain/agent-adapter-opencode/src/client/native-sessions.js')

  assert.equal(OPENCODE_SESSION_MAX_BYTES, 64 * 1024 * 1024)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-p1-4-11-')))
  const observed = observedTestContext('opencode-p1-4-11')
  const ctx = observed.context
  const managementCaller = { componentId: 'agent-management' }
  const executionCaller = { componentId: 'agent-execution' }
  let directNative: InstanceType<typeof OpenCodeNativeSessions> | undefined

  try {
    const configRoot = join(root, 'config')
    const workspace = join(root, 'workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-opencode', 'data')
    await Promise.all([configRoot, workspace, dataDir].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build' }))

    const serverScript = join(root, 'oversize-server.mjs')
    await writeFile(serverScript, `
import { createServer } from 'node:http'
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('2.4.5'); process.exit(0) }
const port = Number(args[args.indexOf('--port') + 1])
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const limitBytes = ${OPENCODE_SESSION_MAX_BYTES}
createServer((req, res) => {
  if (req.headers.authorization !== auth) { res.writeHead(401).end('{}'); return }
  const p = new URL(req.url, 'http://127.0.0.1').pathname
  if (p === '/api/info') {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] }))
    return
  }
  if (p === '/api/experimental/session/ses_oversize_hdr/export') {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(limitBytes + 1) })
    res.end()
    return
  }
  if (p === '/api/chunked-overflow') {
    res.writeHead(200, { 'content-type': 'application/json', 'transfer-encoding': 'chunked' })
    res.write('{"data":"' + 'x'.repeat(256) + '"}')
    res.end()
    return
  }
  res.writeHead(404).end('{}')
}).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ url: 'http://127.0.0.1:' + port }))
})
process.stdin.resume()
process.stdin.once('end', () => process.exit(0))
`)

    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}\nconst c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(serverScript)},...process.argv.slice(2)],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));\n`,
      { mode: 0o755 },
    )

    const env = new AgentEnvironment({
      platform: 'linux',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
    })
    const artifact = await packAgentAdapterOpenCode('2.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir }, env)
    install.inject = ['observe']
    await ctx.plugin(install)
    const adapter = ctx.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const probe = await adapter.call({ action: 'adapter.probe' })
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
    }
    const owner = { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' as const }

    const exportCaps = await adapter.call({ command: { action: 'session.export.capabilities' }, installation }, undefined, managementCaller)
    assert.equal(exportCaps.maxSourceBytes, OPENCODE_SESSION_MAX_BYTES)
    const importCaps = await adapter.call({ command: { action: 'session.import.capabilities' }, installation }, undefined, executionCaller)
    assert.equal(importCaps.maxBytes, OPENCODE_SESSION_MAX_BYTES)

    const snapshotPayload = {
      info: {
        id: 'ses_page_001',
        title: 'Paginated session',
        directory: workspace,
        time: { created: 1710000001000, updated: 1710000006000 },
      },
      messages: [
        {
          id: 'msg_1',
          info: { id: 'msg_1', sessionID: 'ses_page_001', role: 'user', time: { created: 1710000001000 } },
          parts: [{ id: 'prt_1', type: 'text', text: 'First prompt' }],
        },
        {
          id: 'msg_2',
          info: { id: 'msg_2', sessionID: 'ses_page_001', parentID: 'msg_1', role: 'assistant', time: { created: 1710000002000, completed: 1710000003000 } },
          parts: [
            { id: 'prt_2', type: 'tool', tool: 'edit', state: { status: 'completed', input: { filePath: join(workspace, 'a.ts') }, output: 'ok' } },
            { id: 'prt_3', type: 'text', text: 'Edited a.ts' },
          ],
        },
        {
          id: 'msg_3',
          info: { id: 'msg_3', sessionID: 'ses_page_001', role: 'user', time: { created: 1710000004000 } },
          parts: [{ id: 'prt_4', type: 'text', text: 'Second prompt' }],
        },
        {
          id: 'msg_4',
          info: { id: 'msg_4', sessionID: 'ses_page_001', parentID: 'msg_3', role: 'assistant', time: { created: 1710000005000, completed: 1710000006000 } },
          parts: [
            { id: 'prt_5', type: 'patch', files: [join(workspace, 'b.ts')] },
            { id: 'prt_6', type: 'text', text: 'Patched b.ts' },
          ],
        },
      ],
    }
    const snapshotPath = join(root, 'paginated.json')
    const snapshotBytes = Buffer.from(JSON.stringify(snapshotPayload), 'utf8')
    const snapshotSha = createHash('sha256').update(snapshotBytes).digest('hex')
    await writeFile(snapshotPath, snapshotBytes)

    const onlyTurns = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'opencode-session-json', filePath: snapshotPath, skipEvents: true, maxTurns: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(onlyTurns.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal('nextCursor' in onlyTurns.eventsPage, false)
    assert.equal(onlyTurns.domainTurnsPage.turns.length, 2)
    assert.equal(onlyTurns.domainTurnsPage.nextCursor, 2)

    const onlyEvents = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'opencode-session-json', filePath: snapshotPath, skipTurns: true, maxEvents: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(onlyEvents.domainTurnsPage, { turns: [], touchedFiles: [] })
    assert.equal('nextCursor' in onlyEvents.domainTurnsPage, false)
    assert.equal(onlyEvents.eventsPage.events.length, 2)
    assert.equal(onlyEvents.eventsPage.nextCursor, 2)

    const eventsPage2 = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'opencode-session-json', filePath: snapshotPath, eventCursor: 2, maxEvents: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(eventsPage2.domainTurnsPage, { turns: [], touchedFiles: [] })
    assert.equal(eventsPage2.eventsPage.events.length, 2)
    assert.equal(eventsPage2.eventsPage.firstSequence, 3)
    assert.equal(eventsPage2.eventsPage.unparsedCount, 0)
    assert.equal(eventsPage2.eventsPage.gapCount, 0)

    const turnsPage2 = await adapter.call(
      { command: { action: 'session.snapshot.extract', format: 'opencode-session-json', filePath: snapshotPath, turnCursor: 2, maxTurns: 2 } },
      undefined,
      managementCaller,
    )
    assert.deepEqual(turnsPage2.eventsPage, {
      events: [],
      firstSequence: 0,
      lastSequence: 0,
      unparsedCount: 0,
      gapCount: 0,
      completeness: 'complete',
    })
    assert.equal(turnsPage2.domainTurnsPage.turns.length, 2)
    assert.equal(turnsPage2.domainTurnsPage.nextCursor, undefined)
    assert.deepEqual(turnsPage2.domainTurnsPage.touchedFiles, [join(workspace, 'b.ts')])

    const symlinkSnapshot = join(root, 'linked-snapshot.json')
    await symlink(snapshotPath, symlinkSnapshot)
    await assert.rejects(
      adapter.call({ command: { action: 'session.snapshot.inspect', owner, filePath: symlinkSnapshot } }, undefined, managementCaller),
      /unsafe-path|symbolic link|ELOOP/,
    )

    const oversizedPath = join(root, 'oversized-sparse.json')
    await writeFile(oversizedPath, '{')
    await truncate(oversizedPath, OPENCODE_SESSION_MAX_BYTES + 1)
    await assert.rejects(
      adapter.call({ command: { action: 'session.snapshot.inspect', owner, filePath: oversizedPath } }, undefined, managementCaller),
      /capacity-exceeded/,
    )

    const authority = { subject: 'user-cap', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-cap' }
    const runPrepareExpectFail = async (requestId: string, snapPath: string, declaredBytes: number, expectedPattern: RegExp) => {
      const key = createHash('sha256').update(JSON.stringify(['cap-test', requestId])).digest('hex')
      await adapter.call(
        {
          command: {
            action: 'session.import.prepare',
            job: {
              key,
              authority,
              command: {
                action: 'session.import.prepare',
                requestId,
                expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
                owner,
                plan: {
                  snapshot: {
                    path: snapPath,
                    metadata: {
                      format: 'opencode-session-json',
                      schemaVersion: 1,
                      sessionId: 'ses_page_001',
                      checkpoint: snapshotSha.slice(0, 32),
                      sha256: snapshotSha,
                      bytes: declaredBytes,
                      turnCounter: 2,
                      completeness: 'saved-native-state',
                      history: 'current-saved-branch',
                    },
                  },
                  source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'alice', deviceId: 'dev-src', cwd: workspace },
                  mapping: [{ sourceRoot: workspace, targetRoot: workspace }],
                  configuration: { role: 'build', model: 'fixture/model' },
                },
              },
            },
          },
          installation,
        },
        undefined,
        executionCaller,
      )
      for (let i = 0; i < 80; i++) {
        const receipt = await adapter.call(
          {
            command: {
              action: 'session.import.get',
              job: {
                key,
                authority,
                command: {
                  action: 'session.import.get',
                  requestId,
                  expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
                },
              },
            },
            installation,
          },
          undefined,
          executionCaller,
        )
        if (receipt && (receipt.stage === 'failed' || receipt.stage === 'prepared')) {
          assert.equal(receipt.stage, 'failed', `prepare ${requestId} must fail`)
          assert.match(receipt.diagnostic, expectedPattern)
          return
        }
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      throw new Error(`Timed out waiting for prepare failure on ${requestId}`)
    }

    await runPrepareExpectFail('req-relative-path', 'relative/paginated.json', snapshotBytes.byteLength, /unsafe-path.*absolute/)
    await runPrepareExpectFail('req-symlink-path', symlinkSnapshot, snapshotBytes.byteLength, /unsafe-path|symbolic link|ELOOP/)
    await runPrepareExpectFail('req-oversize-file', oversizedPath, snapshotBytes.byteLength, /capacity-exceeded/)
    await runPrepareExpectFail('req-oversize-meta', snapshotPath, OPENCODE_SESSION_MAX_BYTES + 1, /capacity-exceeded/)

    await assert.rejects(
      adapter.call(
        { command: { action: 'session.export.open', sessionId: 'ses_oversize_hdr', mode: 'full-stream', expectedOwner: owner }, installation },
        undefined,
        managementCaller,
      ),
      /capacity-exceeded/,
    )

    directNative = new OpenCodeNativeSessions(process.execPath, '2.4.5', [serverScript], process.env)
    await assert.rejects(
      directNative.httpJson('/api/chunked-overflow', { maxResponseBytes: 128 }),
      /capacity-exceeded/,
    )
    await assert.rejects(
      directNative.httpJson('/api/info', { maxResponseBytes: 536_870_912 }),
      /capacity-exceeded/,
    )
  } finally {
    await directNative?.dispose()
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode native import preserves monotonic sortable msg_/prt_ order, remaps or strips revert.partID, rolls back failed imports via DELETE, and suppresses unverified or corrupt provenance fail-closed', {
  category: 'unit',
  reason: 'Regression test for P1 #7 (rollback DELETE on failed verification, explicit warning on failed DELETE, fail-closed capture suppression for importedUpdatedAt=null / <= / corrupt provenance) and P1 #8 (strictly monotonic msg_/prt_ IDs and revert.partID remapping/stripping).',
  timeout: 60_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const { existsSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { AgentEnvironment } = await import('@icode-teams/plugin-sdk/node')
  const { openCodeImportProvenancePath, writeOpenCodeImportProvenance } = await import('../../../domain/agent-adapter-opencode/src/client/session-capture.js')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-p1-7-8-')))
  const observed = observedTestContext('opencode-p1-7-8')
  const ctx = observed.context
  const managementCaller = { componentId: 'agent-management' }
  const executionCaller = { componentId: 'agent-execution' }
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

  try {
    const configRoot = join(root, 'config')
    const sourceWorkspace = join(root, 'source-workspace')
    const targetWorkspace = join(root, 'target-workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-opencode', 'data')
    await Promise.all([configRoot, sourceWorkspace, targetWorkspace, dataDir].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build' }))

    const failVerifyFlag = join(root, 'fail-verify.flag')
    const failDeleteFlag = join(root, 'fail-delete.flag')
    const importLogFile = join(root, 'imports.jsonl')
    const deleteLogFile = join(root, 'deletes.jsonl')
    const serverScript = join(root, 'rollback-server.mjs')

    await writeFile(serverScript, `
import { createServer } from 'node:http'
import { appendFileSync, existsSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('2.4.5'); process.exit(0) }
const port = Number(args[args.indexOf('--port') + 1])
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const failVerifyFlag = ${JSON.stringify(failVerifyFlag)}
const failDeleteFlag = ${JSON.stringify(failDeleteFlag)}
const importLogFile = ${JSON.stringify(importLogFile)}
const deleteLogFile = ${JSON.stringify(deleteLogFile)}
const targetWorkspace = ${JSON.stringify(targetWorkspace)}

const sessions = new Map()
const messageStore = new Map()
const globalMessageIds = new Set()

sessions.set('ses_inflight_null', {
  id: 'ses_inflight_null',
  title: 'Inflight unverified session',
  directory: targetWorkspace,
  location: { directory: targetWorkspace },
  time: { created: 1710000001000, updated: 1710000500000 },
})
sessions.set('ses_clock_skew', {
  id: 'ses_clock_skew',
  title: 'Clock skew session',
  directory: targetWorkspace,
  location: { directory: targetWorkspace },
  time: { created: 1710000001000, updated: 1710000098000 },
})

createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== auth) { res.writeHead(401).end('{}'); return }
  const url = new URL(req.url, 'http://127.0.0.1')
  const p = url.pathname
  let rawBody = ''
  for await (const chunk of req) rawBody += chunk
  const body = rawBody ? JSON.parse(rawBody) : undefined

  if (p === '/api/info') {
    res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] }))
    return
  }
  if (p === '/api/session' && req.method === 'GET') {
    const list = [...sessions.values()].sort((a, b) => b.time.updated - a.time.updated)
    res.end(JSON.stringify({ data: list, cursor: { next: null } }))
    return
  }
  if (p === '/api/experimental/session/import' && req.method === 'POST') {
    const newId = body?.info?.id
    appendFileSync(importLogFile, JSON.stringify({ newId, info: body?.info, messages: body?.messages }) + '\\n')
    if (!newId || sessions.has(newId)) {
      res.writeHead(409).end(JSON.stringify({ error: 'Session ID already exists' }))
      return
    }
    for (const msg of (body.messages || [])) {
      const mid = msg.id || msg.info?.id
      if (!mid || globalMessageIds.has(mid)) {
        res.writeHead(409).end(JSON.stringify({ error: 'Session messages already exist: ' + mid }))
        return
      }
    }
    for (const msg of (body.messages || [])) globalMessageIds.add(msg.id || msg.info?.id)
    const storedInfo = {
      ...body.info,
      directory: body.location?.directory || body.info.directory,
      location: { directory: body.location?.directory || body.info.directory },
      time: { created: 1710000010000, updated: 1710000099000 },
    }
    sessions.set(newId, storedInfo)
    messageStore.set(newId, body.messages || [])
    res.end(JSON.stringify({ data: storedInfo }))
    return
  }
  const msgMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(p)
  if (msgMatch && req.method === 'GET') {
    const sid = decodeURIComponent(msgMatch[1])
    if (!sessions.has(sid)) { res.writeHead(404).end('{}'); return }
    const msgs = messageStore.get(sid) || []
    // Simulate post-POST message verification mismatch when flag is set
    res.end(JSON.stringify({ data: existsSync(failVerifyFlag) ? msgs.slice(0, Math.max(0, msgs.length - 1)) : msgs, cursor: { next: null } }))
    return
  }
  const sessMatch = /^\\/api\\/session\\/([^/]+)$/.exec(p)
  if (sessMatch && req.method === 'GET') {
    const sid = decodeURIComponent(sessMatch[1])
    const s = sessions.get(sid)
    if (!s) { res.writeHead(404).end('{}'); return }
    res.end(JSON.stringify({ data: s }))
    return
  }
  if (sessMatch && req.method === 'DELETE') {
    const sid = decodeURIComponent(sessMatch[1])
    appendFileSync(deleteLogFile, JSON.stringify({ sid, failed: existsSync(failDeleteFlag) }) + '\\n')
    if (existsSync(failDeleteFlag)) {
      res.writeHead(500).end(JSON.stringify({ error: 'Simulated DELETE failure' }))
      return
    }
    const msgs = messageStore.get(sid) || []
    for (const msg of msgs) globalMessageIds.delete(msg.id || msg.info?.id)
    messageStore.delete(sid)
    sessions.delete(sid)
    res.writeHead(204).end()
    return
  }
  res.writeHead(404).end('{}')
}).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ url: 'http://127.0.0.1:' + port }))
})
process.stdin.resume()
process.stdin.once('end', () => process.exit(0))
`)

    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}\nconst c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(serverScript)},...process.argv.slice(2)],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));\n`,
      { mode: 0o755 },
    )
    const env = new AgentEnvironment({
      platform: 'linux',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
    })
    const artifact = await packAgentAdapterOpenCode('2.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir }, env)
    install.inject = ['observe']
    await ctx.plugin(install)
    const adapter = ctx.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const probe = await adapter.call({ action: 'adapter.probe' })
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
    }
    const owner = { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' as const }
    const authority = { subject: 'user-p1', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-p1' }

    const makeProvenance = (nativeSessionId: string) => ({
      contractVersion: 1 as const,
      kind: 'opencode-session-import',
      nativeSessionId,
      source: { snapshotId: 'snap-1', streamId: 'stream-1', contributorId: 'alice', deviceId: 'dev-src' },
      snapshot: {
        format: 'opencode-session-json',
        schemaVersion: 1,
        sessionId: 'ses_orig',
        checkpoint: 'a'.repeat(32),
        sha256: 'a'.repeat(64),
        bytes: 128,
        turnCounter: 1,
        completeness: 'saved-native-state' as const,
        history: 'current-saved-branch' as const,
      },
      recipient: { subject: authority.subject, deviceId: authority.deviceId, serviceBindingId: 'sha256:' + 'b'.repeat(64) },
      inherited: {
        turnCounter: 1,
        usage: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheHitTokens: null },
        trajectory: { turnCount: 1, maxTurnNumber: 1, maxStartedSequence: null, eventsCopied: false as const },
      },
    })
    await writeOpenCodeImportProvenance(dataDir, makeProvenance('ses_inflight_null'), null)
    await writeOpenCodeImportProvenance(dataDir, makeProvenance('ses_clock_skew'), 1710000099000)

    const suppressedList = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.deepEqual(suppressedList.items, [], 'both importedUpdatedAt=null and updatedAtMs<=importedUpdatedAt sessions must be suppressed')

    const skewProvPath = openCodeImportProvenancePath(dataDir, 'ses_clock_skew')
    await writeFile(skewProvPath, '{not-valid-json')
    await assert.rejects(
      adapter.call({ command: { action: 'session.capture.list', owner }, installation }, undefined, managementCaller),
      /JSON|Unexpected|provenance/i,
    )
    await writeOpenCodeImportProvenance(dataDir, makeProvenance('ses_clock_skew'), 1710000099000)

    const buildSnapshot = (revert: Record<string, unknown>) => {
      const messages = []
      for (let i = 0; i < 6; i++) {
        const msgId = `msg_orig_${i}`
        const role = i % 2 === 0 ? 'user' : 'assistant'
        messages.push({
          id: msgId,
          info: {
            id: msgId,
            sessionID: 'ses_mono_src',
            ...(i > 0 && role === 'assistant' ? { parentID: `msg_orig_${i - 1}` } : {}),
            role,
            time: { created: 1710000001000 + i * 1000, completed: 1710000001500 + i * 1000 },
          },
          parts: [
            { id: `prt_orig_${i}_a`, sessionID: 'ses_mono_src', messageID: msgId, type: 'text', text: `Msg ${i} part A` },
            { id: `prt_orig_${i}_b`, sessionID: 'ses_mono_src', messageID: msgId, type: 'text', text: `Msg ${i} part B` },
          ],
        })
      }
      return {
        info: {
          id: 'ses_mono_src',
          title: 'Monotonic order session',
          directory: sourceWorkspace,
          revert,
          time: { created: 1710000001000, updated: 1710000007000 },
        },
        messages,
      }
    }

    const writeSnap = async (name: string, payload: unknown) => {
      const filePath = join(root, name)
      const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      await writeFile(filePath, bytes)
      return {
        path: filePath,
        metadata: {
          format: 'opencode-session-json',
          schemaVersion: 1,
          sessionId: 'ses_mono_src',
          checkpoint: sha256.slice(0, 32),
          sha256,
          bytes: bytes.byteLength,
          turnCounter: 3,
          completeness: 'saved-native-state' as const,
          history: 'current-saved-branch' as const,
        },
      }
    }

    const makeJob = (
      requestId: string,
      action: 'session.import.prepare' | 'session.import.get' | 'session.import.load',
      snap?: Awaited<ReturnType<typeof writeSnap>>,
    ) => ({
      key: hash(['p1-7-8', requestId]),
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan: {
              snapshot: snap!,
              source: { snapshotId: 'snap-mono', streamId: 'stream-mono', contributorId: 'bob', deviceId: 'dev-src', cwd: sourceWorkspace },
              mapping: [{ sourceRoot: sourceWorkspace, targetRoot: targetWorkspace }],
              configuration: { role: 'build', model: 'fixture/model' },
            },
          }
        : {
            action,
            requestId,
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })

    const waitStage = async (requestId: string, stages: string[]) => {
      for (let i = 0; i < 100; i++) {
        const receipt = await adapter.call(
          { command: { action: 'session.import.get', job: makeJob(requestId, 'session.import.get') }, installation },
          undefined,
          executionCaller,
        )
        if (receipt && stages.includes(receipt.stage)) return receipt
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for ${requestId} -> ${stages.join('/')}`)
    }

    const validRevertSnap = await writeSnap('valid-revert.json', buildSnapshot({ messageID: 'msg_orig_2', partID: 'prt_orig_2_b' }))
    await adapter.call({ command: { action: 'session.import.prepare', job: makeJob('req-rollback-ok', 'session.import.prepare', validRevertSnap) }, installation }, undefined, executionCaller)
    const preparedRollback = await waitStage('req-rollback-ok', ['prepared', 'failed'])
    assert.equal(preparedRollback.stage, 'prepared', preparedRollback.diagnostic)
    const rollbackSessionId = preparedRollback.native.sessionId as string

    await writeFile(failVerifyFlag, '1')
    await adapter.call({ command: { action: 'session.import.load', job: makeJob('req-rollback-ok', 'session.import.load') }, installation }, undefined, executionCaller)
    const failedVerify = await waitStage('req-rollback-ok', ['loaded', 'failed'])
    assert.equal(failedVerify.stage, 'failed')
    assert.match(failedVerify.diagnostic, /message count mismatch/)

    const deleteLogs1 = (await readFile(deleteLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.equal(deleteLogs1.length, 1)
    assert.equal(deleteLogs1[0].sid, rollbackSessionId)
    assert.equal(deleteLogs1[0].failed, false)
    assert.equal(existsSync(openCodeImportProvenancePath(dataDir, rollbackSessionId)), false, 'provenance must be deleted when rollback DELETE succeeds')

    await rm(failVerifyFlag, { force: true })
    await adapter.call({ command: { action: 'session.import.load', job: makeJob('req-rollback-ok', 'session.import.load') }, installation }, undefined, executionCaller)
    const retriedLoaded = await waitStage('req-rollback-ok', ['loaded', 'failed'])
    assert.equal(retriedLoaded.stage, 'loaded', retriedLoaded.diagnostic)

    const importLogs = (await readFile(importLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const latestImport = importLogs.at(-1)!
    const msgIds = latestImport.messages.map((m: any) => m.id as string)
    assert.equal(msgIds.length, 6)
    assert.deepEqual([...msgIds].sort(), msgIds, 'remapped msg_ IDs must stay strictly sorted lexicographically')
    for (let i = 1; i < msgIds.length; i++) {
      assert.ok(msgIds[i - 1]! < msgIds[i]!, `expected ${msgIds[i - 1]} < ${msgIds[i]}`)
    }
    const allPartIds = latestImport.messages.flatMap((m: any) => m.parts.map((p: any) => p.id as string))
    assert.equal(allPartIds.length, 12)
    assert.deepEqual([...allPartIds].sort(), allPartIds, 'remapped prt_ IDs must stay strictly sorted lexicographically')
    for (let i = 1; i < allPartIds.length; i++) {
      assert.ok(allPartIds[i - 1]! < allPartIds[i]!, `expected ${allPartIds[i - 1]} < ${allPartIds[i]}`)
    }
    assert.equal(latestImport.info.revert.messageID, latestImport.messages[2].id)
    assert.equal(latestImport.info.revert.partID, latestImport.messages[2].parts[1].id, 'revert.partID must remap via partIdMap')

    const danglingRevertSnap = await writeSnap('dangling-revert.json', buildSnapshot({ messageID: 'msg_orig_1', partID: 'prt_dangling_999' }))
    await adapter.call({ command: { action: 'session.import.prepare', job: makeJob('req-dangling-part', 'session.import.prepare', danglingRevertSnap) }, installation }, undefined, executionCaller)
    const preparedDangling = await waitStage('req-dangling-part', ['prepared', 'failed'])
    assert.equal(preparedDangling.stage, 'prepared', preparedDangling.diagnostic)
    await adapter.call({ command: { action: 'session.import.load', job: makeJob('req-dangling-part', 'session.import.load') }, installation }, undefined, executionCaller)
    const loadedDangling = await waitStage('req-dangling-part', ['loaded', 'failed'])
    assert.equal(loadedDangling.stage, 'loaded', loadedDangling.diagnostic)
    const danglingImportLog = (await readFile(importLogFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l)).at(-1)!
    assert.equal(danglingImportLog.info.revert.messageID, danglingImportLog.messages[1].id)
    assert.equal('partID' in danglingImportLog.info.revert, false, 'dangling revert.partID must be stripped')

    const failRollbackSnap = await writeSnap('fail-rollback.json', buildSnapshot({ messageID: 'msg_orig_0', partID: 'prt_orig_0_a' }))
    await adapter.call({ command: { action: 'session.import.prepare', job: makeJob('req-rollback-fail', 'session.import.prepare', failRollbackSnap) }, installation }, undefined, executionCaller)
    const preparedRollbackFail = await waitStage('req-rollback-fail', ['prepared', 'failed'])
    assert.equal(preparedRollbackFail.stage, 'prepared')
    const orphanSessionId = preparedRollbackFail.native.sessionId as string

    await writeFile(failVerifyFlag, '1')
    await writeFile(failDeleteFlag, '1')
    await adapter.call({ command: { action: 'session.import.load', job: makeJob('req-rollback-fail', 'session.import.load') }, installation }, undefined, executionCaller)
    const failedBoth = await waitStage('req-rollback-fail', ['loaded', 'failed'])
    assert.equal(failedBoth.stage, 'failed')
    assert.match(failedBoth.diagnostic, /message count mismatch/)
    assert.match(failedBoth.diagnostic, /warning: rollback DELETE/)

    const orphanProvPath = openCodeImportProvenancePath(dataDir, orphanSessionId)
    assert.equal(existsSync(orphanProvPath), true, 'provenance must be retained when rollback DELETE fails')
    const orphanProv = JSON.parse(await readFile(orphanProvPath, 'utf8'))
    assert.equal(orphanProv.importedUpdatedAt, null, 'retained provenance must stay in fail-closed importedUpdatedAt=null state')

    const listAfterOrphan = await adapter.call(
      { command: { action: 'session.capture.list', owner }, installation },
      undefined,
      managementCaller,
    )
    assert.ok(
      !listAfterOrphan.items.some((item: { sessionId: string }) => item.sessionId === orphanSessionId),
      'orphan session left behind by failed rollback DELETE must remain suppressed in capture.list',
    )
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode adapter.probe refreshEnvironment refuses to dispose serve --stdio during active background session.import.load and succeeds once import finishes', {
  category: 'unit',
  reason: 'Regression test for P1 #9: OpenCodeSessionImports.hasActiveImports() and generation-checked withService prevent refreshEnvironment from killing serve --stdio mid-POST or allowing stale generation overwrite.',
  timeout: 45_000,
}, async () => {
  const { createHash } = await import('node:crypto')
  const { existsSync } = await import('node:fs')
  const { pathToFileURL } = await import('node:url')
  const { Context } = await import('@deepseek-ai/cordis')
  const { packAgentAdapterOpenCode } = await import('../../../domain/agent-adapter-opencode/pack.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const { importFixtureModule } = await import('../../../../engineering/testing/fixture-module.js')
  const { AgentEnvironment, AgentEnvironmentBusyError } = await import('@icode-teams/plugin-sdk/node')

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-p1-9-')))
  const observed = observedTestContext('opencode-p1-9')
  const ctx = observed.context
  const executionCaller = { componentId: 'agent-execution' }

  try {
    const configRoot = join(root, 'config')
    const workspace = join(root, 'workspace')
    const dataDir = join(root, 'plugins', 'agent-adapter-opencode', 'data')
    await Promise.all([configRoot, workspace, dataDir].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(configRoot, 'opencode.jsonc'), JSON.stringify({ model: 'fixture/model', default_agent: 'build' }))

    const inFlightFile = join(root, 'post-inflight.flag')
    const releasePostFile = join(root, 'release-post.flag')
    const serverScript = join(root, 'slow-import-server.mjs')

    await writeFile(serverScript, `
import { createServer } from 'node:http'
import { existsSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('2.4.5'); process.exit(0) }
const port = Number(args[args.indexOf('--port') + 1])
const auth = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64')
const inFlightFile = ${JSON.stringify(inFlightFile)}
const releasePostFile = ${JSON.stringify(releasePostFile)}
const sessions = new Map()
const messageStore = new Map()

createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.headers.authorization !== auth) { res.writeHead(401).end('{}'); return }
  const p = new URL(req.url, 'http://127.0.0.1').pathname
  let rawBody = ''
  for await (const chunk of req) rawBody += chunk
  const body = rawBody ? JSON.parse(rawBody) : undefined

  if (p === '/api/info') {
    res.end(JSON.stringify({ version: '2.4.5', pid: process.pid, urls: ['http://127.0.0.1:' + port] }))
    return
  }
  if (p === '/api/experimental/session/import' && req.method === 'POST') {
    writeFileSync(inFlightFile, '1')
    while (!existsSync(releasePostFile)) {
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    const newId = body.info.id
    const stored = {
      ...body.info,
      directory: body.location.directory,
      location: { directory: body.location.directory },
      time: { created: 1710000010000, updated: 1710000020000 },
    }
    sessions.set(newId, stored)
    messageStore.set(newId, body.messages || [])
    res.end(JSON.stringify({ data: stored }))
    return
  }
  const msgMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(p)
  if (msgMatch && req.method === 'GET') {
    const sid = decodeURIComponent(msgMatch[1])
    res.end(JSON.stringify({ data: messageStore.get(sid) || [], cursor: { next: null } }))
    return
  }
  const sessMatch = /^\\/api\\/session\\/([^/]+)$/.exec(p)
  if (sessMatch && req.method === 'GET') {
    const sid = decodeURIComponent(sessMatch[1])
    res.end(JSON.stringify({ data: sessions.get(sid) }))
    return
  }
  res.writeHead(404).end('{}')
}).listen(port, '127.0.0.1', () => {
  console.log(JSON.stringify({ url: 'http://127.0.0.1:' + port }))
})
process.stdin.resume()
process.stdin.once('end', () => process.exit(0))
`)

    const entry = join(root, 'opencode')
    await writeFile(
      entry,
      `#!${process.execPath}\nconst c=require('node:child_process').spawn(process.execPath,[${JSON.stringify(serverScript)},...process.argv.slice(2)],{stdio:'inherit'});c.on('exit',code=>process.exit(code??1));\n`,
      { mode: 0o755 },
    )
    let refreshStep = 0
    const agentEnv = new AgentEnvironment({
      platform: 'win32',
      inherited: () => ({ ...process.env, HOME: root, ICODE_OPENCODE_COMMAND: entry, OPENCODE_CONFIG_DIR: configRoot }),
      readWindows: async () => ({
        ICODE_OPENCODE_COMMAND: entry,
        OPENCODE_CONFIG_DIR: configRoot,
        PATH: `/refreshed-${++refreshStep}`,
      }),
    })

    const artifact = await packAgentAdapterOpenCode('2.0.0-test', join(root, 'artifact.json'))
    const modulePath = join(root, 'business.mjs')
    await writeFile(modulePath, artifact.files['business.js']!)
    const factory = (await importFixtureModule(pathToFileURL(modulePath).href)).default
    const install = (context: InstanceType<typeof Context>) => factory(context, { dataDir }, agentEnv)
    install.inject = ['observe']
    await ctx.plugin(install)
    const adapter = ctx.get('agent-adapter-opencode') as {
      call(input: unknown, callPlugin?: unknown, caller?: { componentId: string }): Promise<any>
    }

    const probe = await adapter.call({ command: { action: 'adapter.probe' } })
    const installation = {
      id: 'opencode',
      kind: 'cli',
      entry: probe.entry,
      target: probe.target,
      version: probe.provider.version,
      configRoot: probe.configRoot,
      runtimeBindingDigest: probe.launch.binding,
      status: 'ready',
    }
    const owner = { adapterId: 'opencode', instanceId: 'opencode', environment: 'local' as const }
    const authority = { subject: 'user-race', serviceBinding: 'https://teams.example.test/', deviceId: 'dev-race' }

    const snapPath = join(root, 'race-snapshot.json')
    const snapBytes = Buffer.from(JSON.stringify({
      info: { id: 'ses_race_src', directory: workspace, time: { created: 1710000001000, updated: 1710000002000 } },
      messages: [
        { id: 'msg_r1', info: { id: 'msg_r1', sessionID: 'ses_race_src', role: 'user', time: { created: 1710000001000 } }, parts: [{ id: 'prt_r1', type: 'text', text: 'hello' }] },
      ],
    }), 'utf8')
    const snapSha = createHash('sha256').update(snapBytes).digest('hex')
    await writeFile(snapPath, snapBytes)

    const jobKey = createHash('sha256').update('req-race-1').digest('hex')
    const makeJob = (action: 'session.import.prepare' | 'session.import.get' | 'session.import.load') => ({
      key: jobKey,
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId: 'req-race-1',
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan: {
              snapshot: {
                path: snapPath,
                metadata: {
                  format: 'opencode-session-json',
                  schemaVersion: 1,
                  sessionId: 'ses_race_src',
                  checkpoint: snapSha.slice(0, 32),
                  sha256: snapSha,
                  bytes: snapBytes.byteLength,
                  turnCounter: 1,
                  completeness: 'saved-native-state' as const,
                  history: 'current-saved-branch' as const,
                },
              },
              source: { snapshotId: 'snap-r1', streamId: 'stream-r1', contributorId: 'alice', deviceId: 'dev-src', cwd: workspace },
              mapping: [{ sourceRoot: workspace, targetRoot: workspace }],
              configuration: { role: 'build', model: 'fixture/model' },
            },
          }
        : {
            action,
            requestId: 'req-race-1',
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })

    const waitStage = async (stages: string[]) => {
      for (let i = 0; i < 120; i++) {
        const receipt = await adapter.call(
          { command: { action: 'session.import.get', job: makeJob('session.import.get') }, installation },
          undefined,
          executionCaller,
        )
        if (receipt && stages.includes(receipt.stage)) return receipt
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      throw new Error(`Timed out waiting for stage ${stages.join('/')}`)
    }

    await adapter.call({ command: { action: 'session.import.prepare', job: makeJob('session.import.prepare') }, installation }, undefined, executionCaller)
    const prepared = await waitStage(['prepared', 'failed'])
    assert.equal(prepared.stage, 'prepared', prepared.diagnostic)

    await adapter.call({ command: { action: 'session.import.load', job: makeJob('session.import.load') }, installation }, undefined, executionCaller)
    for (let i = 0; i < 150 && !existsSync(inFlightFile); i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    assert.equal(existsSync(inFlightFile), true, 'POST /api/experimental/session/import must be in-flight')

    await assert.rejects(
      adapter.call({ command: { action: 'adapter.probe', refreshEnvironment: true } }),
      error => error instanceof AgentEnvironmentBusyError,
    )

    await writeFile(releasePostFile, '1')
    const loaded = await waitStage(['loaded', 'failed'])
    assert.equal(loaded.stage, 'loaded', loaded.diagnostic)

    const refreshed = await adapter.call({ command: { action: 'adapter.probe', refreshEnvironment: true } })
    assert.equal(refreshed.provider.health, 'healthy')
    assert.equal(refreshed.environment.generation, 1)
    assert.notEqual(refreshed.launch.binding, installation.runtimeBindingDigest, 'the refreshed environment changes the launch binding')
    const refreshedInstallation = { ...installation, runtimeBindingDigest: refreshed.launch.binding }

    const makeJob2 = (action: string) => ({
      key: createHash('sha256').update('req-race-dispose').digest('hex'),
      authority,
      command: action === 'session.import.prepare'
        ? {
            action,
            requestId: 'req-race-dispose',
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
            owner,
            plan: {
              snapshot: {
                path: snapPath,
                metadata: {
                  format: 'opencode-session-json',
                  schemaVersion: 1,
                  sessionId: 'ses_race_src',
                  checkpoint: snapSha.slice(0, 32),
                  sha256: snapSha,
                  bytes: snapBytes.byteLength,
                  turnCounter: 1,
                  completeness: 'saved-native-state' as const,
                  history: 'current-saved-branch' as const,
                },
              },
              source: { snapshotId: 'snap-r2', streamId: 'stream-r2', contributorId: 'alice', deviceId: 'dev-src', cwd: workspace },
              mapping: [{ sourceRoot: workspace, targetRoot: workspace }],
              configuration: { role: 'build', model: 'fixture/model' },
            },
          }
        : {
            action,
            requestId: 'req-race-dispose',
            expectedAuthority: { subject: authority.subject, serviceBinding: authority.serviceBinding },
          },
    })
    await assert.rejects(
      adapter.call({ command: { action: 'session.import.prepare', job: makeJob2('session.import.prepare') }, installation }, undefined, executionCaller),
      /OpenCode instance binding changed/,
    )
    await adapter.call({ command: { action: 'session.import.prepare', job: makeJob2('session.import.prepare') }, installation: refreshedInstallation }, undefined, executionCaller)
    for (let i = 0; i < 120; i++) {
      const r = await adapter.call({ command: { action: 'session.import.get', job: makeJob2('session.import.get') }, installation: refreshedInstallation }, undefined, executionCaller)
      if (r && ['prepared', 'failed'].includes(r.stage)) {
        assert.equal(r.stage, 'prepared', r.diagnostic)
        break
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    await rm(inFlightFile, { force: true })
    await rm(releasePostFile, { force: true })
    const loadPromise = adapter.call({ command: { action: 'session.import.load', job: makeJob2('session.import.load') }, installation: refreshedInstallation }, undefined, executionCaller)
    const disposePromise = ctx.fiber.dispose()
    await Promise.allSettled([loadPromise, disposePromise])
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal(existsSync(inFlightFile), false, 'disposed adapter must not spawn serve --stdio or execute POST after dispose resolves')
  } finally {
    if (existsSync(root)) await writeFile(join(root, 'release-post.flag'), '1')
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('OpenCode snapshot inspect and extract fall back to first non-empty user message text when info.title is missing or blank', {
  category: 'unit',
  reason: 'Verifies inspectOpenCodeSnapshot and extractOpenCodeSnapshot normalize and truncate the first non-empty user prompt when info.title is absent or blank, while preserving explicit titles.',
}, async () => {
  const { inspectOpenCodeSnapshot, extractOpenCodeSnapshot } = await import('../../../domain/agent-adapter-opencode/src/client/session-snapshot.js')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-opencode-title-fallback-')))
  try {
    const longPrompt = '  First\n  multi-line\tuser prompt  ' + 'x'.repeat(300)
    const expectedTruncated = longPrompt.replace(/\s+/g, ' ').trim().slice(0, 256)
    const missingTitlePath = join(root, 'missing-title.json')
    await writeFile(missingTitlePath, JSON.stringify({
      info: { id: 'ses_no_title', directory: '/workspace/oc', time: { created: 1710000001000 } },
      messages: [
        { id: 'm0', info: { id: 'm0', role: 'assistant' }, parts: [{ type: 'text', text: 'Assistant greeting' }] },
        { id: 'm1', info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: '   \n\t  ' }] },
        { id: 'm2', info: { id: 'm2', role: 'user' }, parts: [{ type: 'text', text: longPrompt }] },
      ],
    }))
    assert.equal((await inspectOpenCodeSnapshot(missingTitlePath)).title, expectedTruncated)
    assert.equal((await extractOpenCodeSnapshot(missingTitlePath)).index.title, expectedTruncated)

    const blankTitlePath = join(root, 'blank-title.json')
    await writeFile(blankTitlePath, JSON.stringify({
      info: { id: 'ses_blank_title', title: '   ', directory: '/workspace/oc', time: { created: 1710000001000 } },
      messages: [
        { id: 'm1', type: 'user', text: '  Flat user\nmessage title  ' },
      ],
    }))
    assert.equal((await inspectOpenCodeSnapshot(blankTitlePath)).title, 'Flat user message title')
    assert.equal((await extractOpenCodeSnapshot(blankTitlePath)).index.title, 'Flat user message title')

    const explicitTitlePath = join(root, 'explicit-title.json')
    await writeFile(explicitTitlePath, JSON.stringify({
      info: { id: 'ses_explicit', title: '  Explicit Title  ', directory: '/workspace/oc' },
      messages: [
        { id: 'm1', info: { id: 'm1', role: 'user' }, parts: [{ type: 'text', text: 'Should not override' }] },
      ],
    }))
    assert.equal((await inspectOpenCodeSnapshot(explicitTitlePath)).title, 'Explicit Title')
    assert.equal((await extractOpenCodeSnapshot(explicitTitlePath)).index.title, 'Explicit Title')

    const emptyUserPath = join(root, 'empty-user.json')
    await writeFile(emptyUserPath, JSON.stringify({
      info: { id: 'ses_empty_user', directory: '/workspace/oc' },
      messages: [
        { id: 'm1', info: { id: 'm1', role: 'assistant' }, parts: [{ type: 'text', text: 'Only assistant' }] },
      ],
    }))
    assert.equal((await inspectOpenCodeSnapshot(emptyUserPath)).title, undefined)
    assert.equal((await extractOpenCodeSnapshot(emptyUserPath)).index.title, undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
