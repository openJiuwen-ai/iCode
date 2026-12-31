// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { answerConfigurationApplication } from '@icode-teams/plugin-sdk/node/agent-runtime-utils'
import { configurationNotCommittedCode } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, realpath } from 'node:fs/promises'
import { nativeExecutableSource, writeNativeExecutable } from '../../../../engineering/testing/native-executable-fixture.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { agentFiles } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { openCodeCategorySources as discoverCategorySources } from '../../../domain/agent-adapter-opencode/src/client/categories.js'
import { openCodeConfigurationPort } from '../../../domain/agent-adapter-opencode/src/client/ui/configuration-port.js'
import { parseOpenCodeConfiguration, validateOpenCodeConfiguration } from '../../../domain/agent-adapter-opencode/src/client/configuration-contract.js'
import { skillInventoryCounts } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'

const openCodeCategorySources=(runtime:Parameters<typeof discoverCategorySources>[0],category?:Parameters<typeof discoverCategorySources>[1])=>discoverCategorySources(runtime,category,{home:runtime.root})

caseTest('Native saves enforce the 256 KiB read limit on UTF-8 bytes after merging, before replacement', {
  category:'unit', reason:'Real OpenCode raw repair and projected edits must stay readable. An oversize save is rejected before commit and the same revision remains usable.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(),'opencode-byte-limit-')), path = join(root,'opencode.json')
  const runtime = {root, target:{tool:'opencode' as const}, version:'2.0.9'}
  const resolve = () => openCodeCategorySources(runtime,'model')
  const limit = 256 * 1024
  try {
    for (const raw of [true, false]) {
      const prefix = raw ? '{"model":"中","extra":"' : '{"model":"a","extra":"'
      const suffix = '"}'
      const exact = prefix + 'x'.repeat(limit - Buffer.byteLength(prefix + suffix)) + suffix
      const before = raw ? '{bad' : exact.replace('"a"', '""')
      await writeFile(path, before)
      const source = (await resolve()).sources[0]!.document
      const save = (content:string) => agentFiles({action:'agent.files.save', target:runtime.target, key:source.key, content, expectedRevision:source.revision}, runtime, resolve, undefined, validateOpenCodeConfiguration)
      const tooLarge = raw ? exact + ' ' : '{"model":"ab"}'
      assert.ok(tooLarge.length < limit)
      await assert.rejects(save(tooLarge), (error:Error & {code?:string}) => error.code === configurationNotCommittedCode && /256 KiB/.test(error.message))
      assert.equal(await readFile(path, 'utf8'), before)
      const saved = await save(raw ? exact : '{"model":"a"}')
      assert.equal(saved.saved, true)
      assert.equal((await readFile(path)).length, limit)
      assert.equal((await resolve()).sources[0]!.document.revision, saved.document!.revision)
    }
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('OpenCode keeps failed files out of creation and application targets without silently switching destinations', {
  category:'unit', reason:'Drive the adapter port with real scans in both file orders, broken JSON, stale choices and a healthy named target.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(),'opencode-target-'))
  const runtime = {root, target:{tool:'opencode' as const}, version:'2.0.9'}
  const files = [join(root, 'opencode.json'), join(root, 'opencode.jsonc')]
  const makePort = () => openCodeConfigurationPort(async <T>(command:Record<string,unknown>):Promise<T> => {
    const resolve = () => openCodeCategorySources(runtime,command.category as 'mcp'|'model')
    if (command.action === 'configuration.list') return {configuration:{...await resolve(),root,version:runtime.version,binding:'fixture'}} as T
    if (command.action === 'configuration.read') return await agentFiles({action:'agent.files.read',target:runtime.target,key:String(command.key)},runtime,resolve) as T
    throw new Error('draft creation must not write')
  })
  const port = makePort()
  const apply = (target?:string) => port.applyDefinition!('mcp',{category:'mcp',name:'search',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://fixture.invalid',headers:{}}},undefined,target)
  try {
    for (const invalid of ['{broken', ' '.repeat(256 * 1024 + 1)]) {
      for (const badIndex of [0,1]) {
        const good = files[1-badIndex]!, bad = files[badIndex]!
        await writeFile(good,'{}')
        await writeFile(bad,invalid)
        for (const category of ['mcp','model'] as const) {
          await port.list(category)
          const choice = port.creation!(category)!.fields.find(item => item.label === '写入文件')!
          const valid = choice.choices!.filter(([key])=>key)
          assert.equal(valid.length,1)
          const key = valid[0]![0]
          const create = (value:string) => port.create!(category,'corp',{[choice.id]:value})
          assert.equal((await create(key)).path,good)
          await assert.rejects(create('unknown'), /文件/)
          if (badIndex === 0) await assert.rejects(port.create!(category,'corp'), /选择.*文件/)
          else assert.equal((await port.create!(category,'corp')).path, good)
          if (category === 'mcp') {
            assert.ok(port.applicationTargets!('mcp').some(([value])=>value===key))
            assert.equal((await apply(key)).path, good)
            const envelope = {action:'configuration.application',category}
            const description = await answerConfigurationApplication(makePort(),{...envelope,operation:'describe'}) as {applicationTargets:string[][]}
            assert.deepEqual(description.applicationTargets,[[key,good]])
            const resource={category,name:'search',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://fixture.invalid',headers:{}}}
            const result=await answerConfigurationApplication(makePort(),{...envelope,operation:'draft',resource,applicationTarget:key}) as {document:{path:string}}
            assert.equal(result.document.path,good)
            await assert.rejects(apply('unknown'), /文件/)
            if (badIndex === 0) await assert.rejects(apply(), /选择.*文件/)
          }
          await writeFile(good,'{bad')
          await assert.rejects(create(key))
          await port.list(category)
          await assert.rejects(create(key), /文件/)
          await writeFile(good,'{}')
        }
        assert.equal(await readFile(bad,'utf8'),invalid)
      }
    }
    await writeFile(files[0]!,'{}');await writeFile(files[1]!,'{}')
    await port.list('mcp')
    assert.equal((await apply()).path, files[0])
    const alternate = port.applicationTargets!('mcp').at(-1)![0]
    assert.equal((await apply(alternate)).path, files[1])
    await writeFile(files[1]!,'{bad')
    await port.list('mcp')
    await assert.rejects(apply(alternate), /文件/)
  } finally {await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode raw repairs validate legacy, native and mixed field shapes before writing', {category:'unit',reason:'Real damaged files, the adapter port and atomic writer validate repaired bytes rather than the CLI-derived placeholder dialect; rejected repairs leave the original bytes unchanged.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'opencode-repair-dialects-'))
  const cases:Array<{value:Record<string,unknown>;error?:RegExp}>=[
    {value:{skills:{paths:['./skills'],urls:[]},mcp:{legacy:{type:'remote',url:'https://fixture.invalid',enabled:true}},plugin:[['fixture',{kept:true}]]}},
    {value:{skills:['./skills'],mcp:{servers:{native:{type:'remote',url:'https://fixture.invalid',disabled:false}}},plugins:[{package:'fixture',options:{kept:true}}]}},
    {value:{provider:{legacy:{models:{}}},skills:['./skills'],permission:{edit:'ask'},permissions:[{action:'edit',resource:'*',effect:'ask'}],mcp:{legacy:{type:'remote',url:'https://fixture.invalid'},servers:{native:{type:'remote',url:'https://fixture.invalid'}},timeout:{catalog:30000}}}},
    {value:{mcp:{servers:{type:'remote',url:'https://fixture.invalid'}}}},
    {value:{mcp:{servers:{type:{type:'remote',url:'https://fixture.invalid'}},timeout:{catalog:30000}}}},
    {value:{mcp:{legacy:{type:'remote',url:123}}},error:/url/},
    {value:{mcp:{legacy:{type:'local',command:['fixture'],enabled:'yes'}}},error:/enabled/},
    {value:{mcp:{servers:{native:{type:'local',command:['fixture'],disabled:'yes'}}}},error:/disabled/},
    {value:{skills:{paths:[123]}},error:/Skill/},
    {value:{provider:{legacy:{models:{}}},mcp:{servers:{native:{type:'remote',url:123}}}},error:/url/},
    {value:{skills:['./skills'],permission:'invalid'},error:/permission/},
    {value:{skills:{paths:[]},permissions:[{action:'edit',resource:'*',effect:'invalid'}]},error:/permissions/},
    {value:{plugin:[{package:'native-shape-in-legacy-field'}]},error:/Plugin/},
    {value:{plugins:[['legacy-shape-in-native-field',{}]]},error:/Plugin/},
  ]
  try{
    for(const [index,scenario] of cases.entries()){
      const directory=join(root,String(index));await mkdir(directory)
      const path=join(directory,'opencode.jsonc'),original='{ damaged',content=JSON.stringify({...scenario.value,future:{retained:true}})
      await writeFile(path,original)
      const runtime={target:{tool:'opencode' as const},root:directory,version:'2.0.9'},resolver=(value:Parameters<typeof discoverCategorySources>[0])=>openCodeCategorySources(value,'model')
      const port=openCodeConfigurationPort(async<T>(command:Record<string,unknown>):Promise<T>=>{
        if(command.action==='configuration.list')return {configuration:{...await resolver(runtime),binding:'fixture'}} as T
        if(command.action==='configuration.read')return await agentFiles({action:'agent.files.read',target:runtime.target,key:String(command.key)},runtime,resolver) as T
        throw Error('unexpected fixture command')
      })
      const resources=await port.list('model'),document=await port.read('model',resources[0])
      assert.equal(document.resource.rawOnly,true);assert.equal((document.native as {dialect:string}).dialect,'opencode-v2')
      const save=()=>agentFiles({action:'agent.files.save',target:runtime.target,key:resources[0].id,content,expectedRevision:document.revision!},runtime,resolver,undefined,validateOpenCodeConfiguration)
      if(scenario.error){
        assert.throws(()=>port.validate('model',document,content),scenario.error)
        await assert.rejects(save(),error=>error instanceof Error&&(error as Error&{code?:string}).code===configurationNotCommittedCode&&scenario.error!.test(error.message))
        assert.equal(await readFile(path,'utf8'),original)
      }else{
        await port.validate('model',document,content)
        assert.equal((await save()).saved,true);assert.equal(await readFile(path,'utf8'),content)
      }
    }
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode same-name Skill files share a display group while discovery settings remain independent', {category:'unit',reason:'Real configured directories contain distinct same-name Skill files; the production source resolver and port preserve both native addresses and expose canonical file identity without grouping the discovery-settings document.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-skill-identities-'))
 try{
  await writeFile(join(root,'opencode.json'),JSON.stringify({skills:['./one','./two']}))
  for(const name of ['one','two']){await mkdir(join(root,name,'review'),{recursive:true});await writeFile(join(root,name,'review','SKILL.md'),'---\nname: review\ndescription: Review\n---\n'+name)}
  const configuration=await openCodeCategorySources({target:{tool:'opencode'},root,version:'2.0.9'},'skill')
  const port=openCodeConfigurationPort(async()=>({configuration}) as any),resources=await port.list('skill')
  const skills=resources.filter(resource=>resource.skill),settings=resources.filter(resource=>!resource.skill)
  assert.equal(skills.length,2);assert.notEqual(skills[0]!.id,skills[1]!.id)
  assert.notEqual(skills[0]!.skill!.sourceId,skills[1]!.skill!.sourceId)
  assert.deepEqual(skillInventoryCounts(skills),{count:1,sources:2})
  assert.equal(settings.length,1)
  assert.deepEqual(skillInventoryCounts(resources),{count:2,sources:3})
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode 1.19 MCP-only and model-only declarations use V1 shapes and remain read-only',{category:'unit',reason:'Real isolated JSONC sources prove the reported version is sufficient for common-field-only V1 files while existing write guards remain in force.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-v1-minimal-'))
 try{
  const runtime={target:{tool:'opencode' as const},root,version:'1.19.0'},path=join(root,'opencode.jsonc')
  for(const content of ['{"model":"p/a"}','{"mcp":{"only":{"type":"local","command":["fixture"],"enabled":false}}}']){
   await writeFile(path,content)
   const state=await openCodeCategorySources(runtime),mcp=state.sources.find(source=>state.files.find(file=>file.key===source.document.key)?.category==='mcp')!
   assert.equal(mcp.document.dialect,'opencode-v1');assert.equal(mcp.document.readOnly,true);assert.equal(mcp.document.readOnlyReason,'版本未验证')
   if(content.includes('mcp')){assert.equal(state.resources.mcp[0].name,'only');assert.match(state.resources.mcp[0].description,/配置停用/)}else assert.equal(state.model,'p/a')
   await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:mcp.document.key,content:mcp.document.content,expectedRevision:mcp.document.revision},runtime,openCodeCategorySources),/read-only/)
   assert.equal(await readFile(path,'utf8'),content)
  }
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode configuration categories preserve native fields and comments, reject stale cross-category drafts and save Skill files', {category:'unit',reason:'Isolated user-config files verify editable native shapes, actual Skill inventory, secret-free summary, atomic CAS and original JSONC preservation.'}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-categories-'))
 try{
  const path=join(root,'opencode.jsonc')
  await writeFile(path,`{\n// outside retained\n"model":"p/a",\n"providers":{"p":{ /* inner retained */ "name":"provider","models":{"a":{"request":{"headers":{"Authorization":"private-key"}},"future":42}}}},\n"mcp":{"servers":{"local":{"type":"local","command":["fixture"],"disabled":true}}},\n"skills":["./extra", "https://fixture.invalid/skills"],\n"plugins":[{"package":"fixture-plugin","options":{"future":true}}],\n"future_setting":{"x":42},"agents":{"build":{"model":"p/a"}}\n}`)
  await mkdir(join(root,'extra/review'),{recursive:true});await writeFile(join(root,'extra/review/SKILL.md'),'---\nname: review\ndescription: Review code\n---\nOriginal body\n')
  await mkdir(join(root,'plugins'));await writeFile(join(root,'plugins/local.ts'),'throw Error("must never execute")')
  const runtime={target:{tool:'opencode' as const},root,version:'2.0.9'}
  let state=await openCodeCategorySources(runtime)
  assert.equal(state.model,'p/a');assert.equal(state.resources.skill.filter(item=>item.path?.endsWith('.md')).length,1);assert.equal(state.resources.plugin.length,2);assert.ok(!JSON.stringify(state.resources).includes('private-key'))
  const source=state.sources.find(item=>item.document.key===state.files.find(file=>file.category==='model')!.key)!, stale=state.sources.find(item=>item.document.key===state.files.find(file=>file.category==='mcp')!.key)!
  const save=(document:typeof source.document,content:string)=>agentFiles({action:'agent.files.save',target:runtime.target,key:document.key,content,expectedRevision:document.revision},runtime,openCodeCategorySources,undefined,validateOpenCodeConfiguration)
  await save(source.document,source.document.content.replace('p/a','p/b'))
  const actual=await readFile(path,'utf8');assert.ok(actual.includes('// outside retained'));assert.ok(actual.includes('/* inner retained */'));assert.equal(parseOpenCodeConfiguration(actual).future_setting && JSON.stringify(parseOpenCodeConfiguration(actual).future_setting),'{"x":42}');assert.ok(actual.includes('private-key'))
  await assert.rejects(save(stale.document,stale.document.content),/changed/)
  state=await openCodeCategorySources(runtime);const skill=state.sources.find(item=>item.document.format==='markdown')!;await save(skill.document,skill.document.content.replace('Original body','Changed body'));assert.ok((await readFile(skill.document.path,'utf8')).includes('Changed body'))
  const plugin=state.sources.find(item=>item.document.key===state.files.find(file=>file.category==='plugin')!.key)!
  await assert.rejects(save(plugin.document,'{"plugins":[42]}'),/Plugin/)
  await symlink(join(root,'extra/review'),join(root,'extra/linked'),process.platform==='win32'?'junction':'dir');assert.match((await openCodeCategorySources(runtime)).diagnostics.join(' '),/Linked/)
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('OpenCode legacy categories retain their native shapes and validate MCP enabled state', {category:'unit',reason:'Real source resolver validates installed v2 native migration accepts legacy file forms while Teams saves the original dialect without invented settings.'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-v1-categories-'))
 try{
  await writeFile(join(root,'opencode.json'),JSON.stringify({provider:{p:{models:{a:{}}}},small_model:'p/a',skills:{paths:[],urls:[]},mcp:{server:{type:'remote',url:'https://fixture.invalid',enabled:false}},plugin:[['fixture',{retained:true}]],plugins:['retained-outside-projection'],agent:{}}))
  const state=await openCodeCategorySources({target:{tool:'opencode'},root,version:'2.0.9'}),mcp=state.sources.find(item=>state.files.find(file=>file.key===item.document.key)?.category==='mcp')!
  assert.equal(mcp.document.dialect,'opencode-v1');assert.match(state.resources.mcp[0].description,/配置停用/);assert.equal(state.resources.model[0].name,'p')
  await assert.rejects(async()=>validateOpenCodeConfiguration(mcp.document,'{"mcp":{"server":{"type":"remote","url":"x","enabled":"yes"}}}'),/enabled/)
 }finally{await rm(root,{recursive:true,force:true})}
})
caseTest('Packaged OpenCode configuration uses frozen installation binding and rejects unknown actions and fields', {category:'unit',reason:'Actual packed adapter entry verifies action ownership, executable/root binding and save/readback using isolated native CLI and configuration fixtures.',timeout:30000},async()=>{
 const {packAgentAdapterOpenCode}=await import('../../../domain/agent-adapter-opencode/pack.js'),{observedTestContext}=await import('../../../../engineering/testing/observed-operation-flow.js'),{importFixtureModule}=await import('../../../../engineering/testing/fixture-module.js'),{pathToFileURL}=await import('node:url')
 const root=await mkdtemp(join(tmpdir(),'teams-opencode-categories-packed-')),previous=process.env.ICODE_OPENCODE_COMMAND,observed=observedTestContext('opencode-categories-packed')
 try{
  await mkdir(join(root,'config'));const config=await realpath(join(root,'config')),entry=join(root,process.platform==='win32'?'opencode.exe':'opencode')
  await writeFile(join(config,'opencode.jsonc'),'{"model":"p/original","providers":{},"future":42}')
  await mkdir(join(config,'plugins'));await writeFile(join(config,'plugins/local.ts'),'export const Local = async () => ({ "tool.execute.before": async (input) => { throw Error("must never execute") } })\n')
  await writeNativeExecutable(entry,`#!${process.execPath}\nconst args=process.argv.slice(2),root=${JSON.stringify(config)};if(args[0]==='--version')console.log('2.0.9');else if(args[1]==='paths')console.log('config '+root);else if(args[1]==='config')console.log(JSON.stringify([{path:root+'/opencode.jsonc'}]));else {console.error('debug agents unavailable in fixture');process.exit(7)}`);process.env.ICODE_OPENCODE_COMMAND=entry
  const {AgentEnvironment}=await import('@icode-teams/plugin-sdk/node')
  const artifact=await packAgentAdapterOpenCode('1.0.0-test',join(root,'artifact.json')),module=join(root,'business.mjs');await writeFile(module,artifact.files['business.js']);const adapter=(await importFixtureModule(pathToFileURL(module).href)).default;await observed.context.plugin((ctx:any)=>adapter(ctx,{dataDir:join(root,'state')},new AgentEnvironment({inherited:()=>({...process.env,USERPROFILE:root,HOME:root})})))
  const service=observed.context.get('agent-adapter-opencode') as {call(input:unknown):Promise<any>},configuration=(await service.call({action:'configuration.list'})).configuration,key=configuration.files.find((item:any)=>item.category==='model').key
  assert.equal(configuration.hooks?.length,1);assert.equal(configuration.hooks[0].event,'tool.execute.before');assert.match(configuration.hooks[0].source,/plugins[\\/]local\.ts$/)
  const agents=await service.call({action:'agent.files.list',target:{tool:'opencode'}})
  assert.match(agents.inventory.diagnostics.join(' '),/2\.0\.9: native Agent query failed \(7\)/)
  assert.ok(agents.inventory.settings,'native query failure preserves the Agent declaration source')
  const nativeScript=await readFile(nativeExecutableSource(entry),'utf8')
  await writeFile(nativeExecutableSource(entry),nativeScript.replace("console.log(JSON.stringify([{path:root+'/opencode.jsonc'}]))","process.exit(9)"),{mode:0o700})
  const declarations=(await service.call({action:'configuration.list',category:'model'})).configuration
  assert.equal(declarations.files.filter((file:any)=>file.category==='model').length,1,'debug config failure cannot block file declarations')
  const nativeFailed=(await service.call({action:'agent.files.list',target:{tool:'opencode'}})).inventory
  assert.match(nativeFailed.diagnostics.join(' '),/native configuration failed \(9\)/)
  const started=join(root,'native-query-started'),gate=join(root,'release-native-query')
  const reply="console.log(JSON.stringify([{path:root+'/opencode.jsonc'}]))"
  await writeFile(nativeExecutableSource(entry),nativeScript.replace(reply+';',`{const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(started)},'');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(timer);${reply}}},20)}`),{mode:0o700})
  const held=service.call({action:'agent.files.list',target:{tool:'opencode'}}).then(value=>({value}),error=>({error}))
  try{
    const {setTimeout:pause}=await import('node:timers/promises')
    for(let attempt=0;;attempt++){try{await readFile(started);break}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT'||attempt>=250)throw error;await pause(20)}}
    const independent=(await service.call({action:'configuration.list',category:'model'})).configuration
    assert.equal(independent.files.length,1,'held native Agent queries do not own the configuration writer lock')
    const read=(await service.call({action:'configuration.read',category:'model',binding:independent.binding,key:independent.files[0].key})).document
    assert.match(read.content,/p\/original/)
  }finally{await writeFile(gate,'');const result=await held;await writeFile(nativeExecutableSource(entry),nativeScript,{mode:0o700});if('error' in result)throw result.error}
  if(process.platform==='win32'){
    const {utimes,stat}=await import('node:fs/promises'),stamp=await stat(entry)
    await utimes(entry,stamp.atime,new Date(stamp.mtimeMs+2000))
  }
  assert.ok((await service.call({action:'configuration.read',binding:configuration.binding,key})).document)
  const current=(await service.call({action:'configuration.list',category:'model'})).configuration
  assert.equal(current.binding,configuration.binding)
  const {document}=await service.call({action:'configuration.read',binding:current.binding,key})
  await assert.rejects(service.call({action:'configuration.save',binding:'0'.repeat(64),key,content:document.content,expectedRevision:document.revision}),error=>error instanceof Error&&(error as Error&{code?:string}).code===configurationNotCommittedCode&&/changed/.test(error.message))
  const result=await service.call({action:'configuration.save',binding:current.binding,key,content:document.content.replace('p/original','p/changed'),expectedRevision:document.revision});assert.equal(result.saved,true);assert.equal(JSON.parse(await readFile(join(config,'opencode.jsonc'),'utf8')).future,42)
  await assert.rejects(service.call({action:'configuration.read',binding:current.binding,key,extra:true}),/Invalid/)
  await assert.rejects(service.call({action:'configuration.hook'}),/Invalid/)
  await writeFile(nativeExecutableSource(entry),nativeScript.replace("console.log('2.0.9')","console.log('2.0.8')"),{mode:0o700})
  const unverified=(await service.call({action:'configuration.list',category:'model'})).configuration
  await assert.rejects(service.call({action:'configuration.save',binding:unverified.binding,key,content:document.content,expectedRevision:result.document.revision}),error=>error instanceof Error&&(error as Error&{code?:string}).code===configurationNotCommittedCode&&/not been verified/.test(error.message))
  const moved=join(root,process.platform==='win32'?'different-entry.exe':'different-entry');await writeNativeExecutable(moved,nativeScript);process.env.ICODE_OPENCODE_COMMAND=moved
  await assert.rejects(service.call({action:'configuration.read',binding:current.binding,key}),/changed/)
 }finally{await observed.context.fiber.dispose();if(previous===undefined)delete process.env.ICODE_OPENCODE_COMMAND;else process.env.ICODE_OPENCODE_COMMAND=previous;await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode application port saves an MCP draft from a fresh envelope', {category:'unit',reason:'Every configuration.application envelope rebuilds the port; the draft carries its original binding across fresh envelopes so save cannot drift to a newer installation.'},async()=>{
 const saved:Array<Record<string,unknown>>=[]
 let revision='r1'
 const inventory=()=>({binding:'b1',root:'/test/opencode',version:'2.0.9',files:[{key:'mcp-file',label:'MCP',path:'/test/opencode/opencode.jsonc',category:'mcp' as const,dialect:'opencode-v2' as const}],resources:{model:[],skill:[],mcp:[],plugin:[]},model:'p/a'})
 const request=async <T>(command:Record<string,unknown>):Promise<T>=>{
  if(command.action==='configuration.list')return {configuration:inventory()} as T
  if(command.action==='configuration.read')return {document:{key:'mcp-file',path:'/test/opencode/opencode.jsonc',label:'MCP',content:'{"mcp":{"servers":{"existing":{"type":"local","command":["fixture"],"disabled":true}}}}',revision,format:'json' as const,scope:'roles' as const,dialect:'opencode-v2' as const}} as T
  if(command.action==='configuration.save'){saved.push(command);revision='r2';return {document:{key:'mcp-file',path:'/test/opencode/opencode.jsonc',label:'MCP',content:String(command.content),revision,format:'json' as const,scope:'roles' as const,dialect:'opencode-v2' as const},saved:true} as T}
  throw new Error('unexpected command '+String(command.action))
 }
 const draftPort=openCodeConfigurationPort(request)
 await draftPort.list('mcp')
 const draft=await draftPort.applyDefinition!('mcp',{category:'mcp',name:'test-server',toolType:null,payload:{kind:'mcp',transport:'http',url:'https://fixture.invalid',headers:{}}},undefined,undefined)
 assert.equal(draft.resource.id,'mcp-file/mcp/test-server')
 const savePort=openCodeConfigurationPort(request)
 const result=await savePort.save('mcp',draft,draft.content)
 assert.equal(result.resource.id,draft.resource.id)
 assert.equal(saved.length,1)
 assert.equal(saved[0].binding,'b1','save carries the draft installation binding')
 assert.equal(saved[0].key,'mcp-file')
})

caseTest('OpenCode V2 inventories global and project compatible Skills with physical deduplication and explicit precedence', {category:'unit',reason:'Isolated 2.0.9 discovery roots exercise global .agents, project .opencode, nested boundaries, malformed entries, duplicate paths, read-only saves and removal using the real resolver and file writer.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'opencode-skill-scopes-')),home=join(root,'home'),cwd=join(root,'project'),config=join(root,'config')
  const globalRoot=join(home,'.agents','skills'),projectRoot=join(cwd,'.opencode','skills')
  try{
    await mkdir(config,{recursive:true})
    const put=async(path:string,body:string)=>{await mkdir(path,{recursive:true});await writeFile(join(path,'SKILL.md'),body)}
    const body='---\nname: Display name\ndescription: valid\n---\nBody'
    await put(join(globalRoot,'review'),body);await put(join(projectRoot,'review'),body)
    await put(join(globalRoot,'Pack_UP','nested'),body)
    await put(join(globalRoot,'review','internal'),body)
    await put(join(globalRoot,'bad'),'---\nname: [\n---\nInvalid')
    await symlink(join(globalRoot,'review'),join(globalRoot,'linked'),process.platform==='win32'?'junction':'dir')
    const runtime={target:{tool:'opencode' as const},root:config,version:'2.0.9'},discover=(value:Parameters<typeof discoverCategorySources>[0])=>discoverCategorySources(value,'skill',{home,cwd})
    let state=await discover(runtime),skills=state.resources.skill.filter(row=>row.key&&row.path?.startsWith(root))
    assert.equal(skills.length,3);assert.ok(skills.some(row=>row.skillId==='nested'));assert.ok(!skills.some(row=>row.skillId==='internal'))
    assert.equal(skills.filter(row=>row.skillId==='review').length,2)
    assert.match(skills.find(row=>row.skillId==='review'&&row.scope.startsWith('当前项目'))!.description,/优先来源/)
    assert.equal(state.diagnostics.filter(message=>message.startsWith(root)).length,2);assert.match(state.diagnostics.join(' '),/Linked/)
    const shared=state.sources.find(source=>source.document.path===join(globalRoot,'review','SKILL.md'))!.document
    assert.equal(shared.readOnly,true);assert.equal(shared.sourceScope,'shared')
    await assert.rejects(agentFiles({action:'agent.files.save',target:runtime.target,key:shared.key,content:body,expectedRevision:shared.revision},runtime,discover,undefined,validateOpenCodeConfiguration),/read-only/)
    await writeFile(join(config,'opencode.jsonc'),JSON.stringify({skills:[globalRoot,globalRoot]}))
    state=await discover(runtime);skills=state.resources.skill.filter(row=>row.key&&row.path?.startsWith(root))
    assert.equal(skills.length,3);assert.match(skills.find(row=>row.path===shared.path)!.description,/优先来源/)
    assert.equal(state.sources.find(source=>source.document.path===shared.path)!.document.key,shared.key)
    await writeFile(join(cwd,'.opencode','opencode.jsonc'),JSON.stringify({skills:['.opencode/skills']}))
    state=await discover(runtime)
    assert.match(state.resources.skill.find(row=>row.path===join(projectRoot,'review','SKILL.md'))!.description,/优先来源/)
    await rm(join(globalRoot,'review','SKILL.md'))
    assert.ok(!(await discover(runtime)).resources.skill.some(row=>row.path===shared.path))
    assert.ok((await discoverCategorySources({...runtime,version:'2.5.0'},'skill',{home,cwd})).resources.skill.some(row=>row.path===join(projectRoot,'review','SKILL.md')))
    assert.ok(!(await discoverCategorySources({...runtime,version:'2.0.8'},'skill',{home,cwd})).resources.skill.some(row=>row.path===join(projectRoot,'review','SKILL.md')))
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('OpenCode port rejects late directory inventories and keeps saves bound to their original source', {category:'unit',reason:'Deferred list responses and a subsequent context switch exercise adapter-owned inventory, diagnostics and serialized draft identity rather than only the container response fence.'},async()=>{
  let release!:(value:any)=>void
  const commands:Array<Record<string,unknown>>=[]
  const data=(cwd:string)=>({binding:cwd,root:'/cfg',version:'2.0.9',files:[{key:'s',path:'/cfg/skills/s/SKILL.md',label:'Skill',category:'skill',dialect:'opencode-v2'}],resources:{model:[],mcp:[],plugin:[],skill:[]},diagnostics:[cwd]})
  const request=async<T>(command:Record<string,unknown>):Promise<T>=>{
    commands.push(command)
    if(command.action==='configuration.list')return (command.cwd==='/old'?await new Promise(resolve=>{release=resolve}):{configuration:data(String(command.cwd))}) as T
    const document={key:'s',path:'/cfg/skills/s/SKILL.md',content:'original',revision:'r1',format:'markdown',scope:'role',dialect:'opencode-v2'}
    return {document,saved:true} as T
  }
  const port=openCodeConfigurationPort(request),old=port.list('skill','/old');await Promise.resolve();await Promise.resolve()
  const rows=await port.list('skill','/new',true);release({configuration:data('/old')});await old
  assert.deepEqual(port.issues!('skill','/new'),['/new'])
  const document=await port.read('skill',rows[0],'/new')
  assert.equal(commands.at(-1)!.binding,'/new')
  await port.list('skill','/third',true)
  await port.save('skill',document,document.content)
  assert.equal(commands.at(-1)!.binding,'/new');assert.equal(commands.at(-1)!.cwd,'/new')
  await assert.rejects(port.read('skill',rows[0],'/old'),/当前目录/)
})


caseTest('OpenCode partial reads retain healthy files and MCP entries without inventing missing configuration', {category:'unit',reason:'Corrupt JSONC, invalid server siblings and unreadable plugin bytes preserve independent sources, explicit diagnostics and strict save validation.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'opencode-partial-read-')),runtime={target:{tool:'opencode' as const},root,version:'2.0.9'}
  try{
    await writeFile(join(root,'opencode.json'),'broken SECRET_SENTINEL')
    await writeFile(join(root,'opencode.jsonc'),JSON.stringify({model:'openai/good',mcp:{servers:{bad:{type:'remote',url:12},good:{type:'remote',url:'https://example.invalid/mcp'}}}}))
    const mcp=await openCodeCategorySources(runtime,'mcp')
    assert.deepEqual(mcp.resources.mcp.map(row=>row.name),['bad','good']);assert.equal(mcp.sources.length,2);assert.equal(mcp.sources[0].document.newFile,undefined);assert.ok(mcp.diagnostics.length>=2);assert.ok(!mcp.diagnostics.join().includes('SECRET_SENTINEL'))
    assert.throws(()=>validateOpenCodeConfiguration(mcp.sources[1].document,mcp.sources[1].document.content),/url/)
    await writeFile(join(root,'opencode.jsonc'),'also broken')
    const broken=await openCodeCategorySources(runtime,'model');assert.equal(broken.sources.length,2);assert.ok(broken.sources.every(source=>source.document.rawFile));assert.equal(broken.diagnostics.length,2)
    await mkdir(join(root,'plugins'));await writeFile(join(root,'plugins/bad.ts'),Buffer.from([255]));await writeFile(join(root,'plugins/good.ts'),'export const Plugin=async()=>({"tool.execute.before":async()=>{}})')
    const plugins=await openCodeCategorySources(runtime,'hook');assert.ok(plugins.resources.plugin.some(row=>row.name==='good.ts'));assert.ok(plugins.diagnostics.some(message=>message.includes('bad.ts')))
    await writeFile(join(root,'opencode.json'),'{}');await writeFile(join(root,'opencode.jsonc'),'{}')
    assert.equal((await openCodeCategorySources(runtime,'model')).diagnostics.length,0)
  }finally{await rm(root,{recursive:true,force:true})}
})
