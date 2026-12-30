// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { mkdtemp, mkdir, writeFile, rm, symlink, chmod, realpath, copyFile, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText, assertLocatorText } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readSkillScope, skillRoleScope } from '../../../domain/agent-adapter-icode/src/client/configuration/skill-scope.js'
import { saveFileDocument, listFileResources, readFileDocument } from '../../../domain/agent-adapter-icode/src/client/configuration/files.js'
import { checkedChrysConfiguration, type ChrysConfigurationDocument } from '@icode-teams/internal-agent-domain/chrys-configuration'
import { skillFrontmatter } from '@icode-teams/plugin-sdk/foundation/agent-runtime/skill-document'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { mountSkillDetails } from '../../../domain/agent-adapter-icode/src/client/ui/skill-editor.js'
import { skillInventoryCounts } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-skills'
import { nativeConfigurationPython } from './icode-native-configuration-runtime.js'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { inspectSharedSkillEdit, saveSharedSkillEdit } from '@icode-teams/plugin-sdk/node/configuration-files'
import { acquireFileLock } from '../../../../framework/shared/file-lock/file-lock.js'
import { sharedSkillConfiguration } from '../../../foundation/agent-management/src/client/configuration-shared-skills.js'
import { ConfigurationOperations, configurationSaveRead } from '../../../foundation/agent-management/src/client/configuration-operations.js'

caseTest('iCode Skill discovery reports canonical file aliases without changing resource keys or link write protection', {category:'unit',reason:'Real isolated directories and a Windows junction or Unix directory link verify physical-source grouping independently of native scope labels and preserve the existing linked-source write guard.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-skill-alias-'))
  try{
    const content='---\nname: example\ndescription: Review\n---\nInstructions\n'
    const saved=await saveFileDocument(root,'skill','example',content,null)
    await symlink(join(root,'skills','example'),join(root,'skills','alias'),process.platform==='win32'?'junction':'dir')
    const resources=await listFileResources(root,true)
    assert.deepEqual(resources.map(item=>item.key),['alias','example'])
    assert.equal(resources[0]!.skill?.sourceId,resources[1]!.skill?.sourceId)
    assert.deepEqual(saved.resource.skill,resources[1]!.skill,'successful saves keep the same grouping and physical identity as inventory reads')
    assert.equal(resources[0]!.path,join(root,'skills','alias','SKILL.md'))
    assert.equal(await realpath(resources[0]!.path!),await realpath(resources[1]!.path!))
    const entries=resources.flatMap(item=>[{...item,id:'shared_'+item.key},{...item,id:'project_'+item.key}])
    assert.deepEqual(skillInventoryCounts(entries),{count:1,sources:1})
    await assert.rejects(saveFileDocument(root,'skill','alias',content,null),/link/i)
    await saveFileDocument(root,'skill','other',content.replace('name: example','name: other'),null)
    assert.deepEqual(skillInventoryCounts((await listFileResources(root,true)).map(item=>({...item,id:item.key}))),{count:2,sources:2})
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Skill scope keeps role defaults and explicit opt-outs distinct, never claiming current-session loading', { category: 'unit', reason: 'Native profile metadata projection checks real discovery rules without launching or changing any user Agent.' }, () => {
  const role = { kind: 'agent' as const, key: 'Code', name: 'Code' }
  const initial = skillRoleScope(role, { name: 'Code' })
  assert.equal(initial.sharedUser, true); assert.equal(initial.project, true); assert.equal(initial.scriptTimeout, 300)
  const explicit = skillRoleScope(role, { name: 'Code', skills: { paths: ['./skills'], auto_load_user_agents_skills: false, auto_load_cwd_agents_skills: false, inline: [{ name: 'example', instructions: 'keep' }], script_timeout: 42, script_extensions: ['.py'] } })
  assert.deepEqual(explicit.paths, ['./skills']); assert.equal(explicit.sharedUser, false); assert.equal(explicit.project, false); assert.deepEqual(explicit.inlineNames, ['example']); assert.equal(explicit.scriptTimeout, 42)
  assert.throws(() => skillRoleScope(role, { name: 'Code', skills: { paths: 'bad' } }), /string array/)
  const target = { entry: '/chrys', target: '/chrys', configRoot: '/config', version: '0.22.6' }
  assert.equal(checkedChrysConfiguration({ action: 'chrys.configuration.skill-open', key: 'example', target }).action, 'chrys.configuration.skill-open')
  assert.throws(() => checkedChrysConfiguration({ action: 'chrys.configuration.skill-open', key: '../example', target }), /Invalid/)
})

caseTest('Shared Skill edits retain nested file identity and reject stale revisions, protected markers and linked targets', {
  category: 'unit', reason: 'Real isolated files exercise the shared writer CAS, original-file mapping, marker ownership and link guards independently of browser permissions.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-skill-write-')), agents = join(root, '.agents'), path = join(agents, 'skills', 'Pack_ONE', 'review', 'SKILL.md')
  const content = '---\nname: review\ndescription: Review\ncustom: preserve\n---\nOriginal\n'
  const authorize = async () => false
  try {
    await mkdir(join(agents, 'skills', 'Pack_ONE', 'review'), { recursive: true }); await writeFile(path, content)
    const initial = await inspectSharedSkillEdit(agents, 'Pack_ONE/review', authorize)
    const changed = content.replace('Original', 'Edited')
    const saved = await saveSharedSkillEdit(agents, 'Pack_ONE/review', initial.target, initial.revision, changed, authorize, acquireFileLock)
    assert.equal(await readFile(path, 'utf8'), changed); assert.equal(saved.path, path)
    assert.deepEqual(saved.target, initial.target)
    await assert.rejects(saveSharedSkillEdit(agents, 'Pack_ONE/review', initial.target, initial.revision, content, authorize, acquireFileLock), /已被修改/)
    await assert.rejects(saveSharedSkillEdit(agents, 'Pack_ONE/review', { ...saved.target, fileIdentity: join(root, 'other', 'SKILL.md') }, saved.revision, content, authorize, acquireFileLock), /来源或安装归属/)
    await assert.rejects(saveSharedSkillEdit(agents, 'Pack_ONE/review', saved.target, saved.revision, content.replace('name: review', 'name: other'), authorize, acquireFileLock), /名称必须与目录一致/)
    const builtin = join(agents, 'skills', 'Pack_ONE', '.teams-builtin-skill.json')
    await writeFile(builtin, '{}')
    assert.match((await inspectSharedSkillEdit(agents, 'Pack_ONE/review', authorize)).readOnlyReason!, /内置/)
    await assert.rejects(saveSharedSkillEdit(agents, 'Pack_ONE/review', saved.target, saved.revision, content, authorize, acquireFileLock), /内置/)
    await rm(builtin)
    const marker = join(agents, 'skills', 'Pack_ONE', '.teams-resource.json')
    await writeFile(marker, '{broken')
    await assert.rejects(inspectSharedSkillEdit(agents, 'Pack_ONE/review', authorize))
    await assert.rejects(saveSharedSkillEdit(agents, 'Pack_ONE/review', saved.target, saved.revision, content, authorize, acquireFileLock))
    await rm(marker)
    await symlink(join(agents, 'skills', 'Pack_ONE', 'review'), join(agents, 'skills', 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(inspectSharedSkillEdit(agents, 'alias', authorize), /real directory/)
    assert.equal(await readFile(path, 'utf8'), changed)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Shared Skill editing fences concurrent saves and rechecks installation identity after the shared operation lock', {
  category: 'unit', reason: 'The actual cross-process operation lock gates two writers and a controlled installation change; a stale binding cannot pass after waiting.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-skill-lock-')), agents = join(root, '.agents')
  const content = '---\nname: review\ndescription: Review\n---\nOriginal\n', authorize = async () => false
  try {
    await mkdir(agents); await saveFileDocument(agents, 'skill', 'review', content, null)
    const original = await inspectSharedSkillEdit(agents, 'review', authorize)
    const results = await Promise.allSettled(['First', 'Second'].map(text => saveSharedSkillEdit(agents, 'review', original.target, original.revision, content.replace('Original', text), authorize, acquireFileLock)))
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
    assert.equal(results.filter(result => result.status === 'rejected').length, 1)
    const current = await inspectSharedSkillEdit(agents, 'review', authorize)
    const unlock = await acquireFileLock(join(agents, '.teams-shared-skill-operation.lock'))
    let entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    let valid = true, verified = false
    const saving = saveSharedSkillEdit(agents, 'review', current.target, current.revision, content, authorize, async (path, options) => { entered(); return acquireFileLock(path, options) }, async () => { verified = true; if (!valid) throw new Error('installation changed') })
    await waiting; assert.equal(verified, false); valid = false; await unlock()
    await assert.rejects(saving, /installation changed/)
    assert.equal(await readFile(current.path, 'utf8'), current.content)
    const other = join(root, 'other'), alias = join(root, 'alias')
    await mkdir(other); await symlink(other, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(saveSharedSkillEdit(alias, 'review', current.target, current.revision, content, authorize, acquireFileLock), /指向已变化/)
    assert.deepEqual(await readdir(other), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Shared Skill authorization preserves readonly reasons and rejects changed ownership, forged paths and unverified versions', {
  category: 'unit', reason: 'The management permission projection is exercised against real isolated files and an empty resource catalog; it must never trust UI edit metadata or classify foreign markers as user files.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-skill-permission-')), home = join(root, 'home'), agents = join(home, '.agents'), builtinDirectory = join(root, 'builtin')
  const target = { entry: '/unused', target: '/unused', configRoot: join(root, 'config'), version: '0.38.0' }
  const content = '---\nname: review\ndescription: Review\n---\nOriginal\n'
  const bridge = sharedSkillConfiguration({ read: async () => ({ resources: [], applications: [], revision: null }) }, () => 'local')
  const native = (command: Record<string, unknown>) => chrysConfiguration(checkedChrysConfiguration(command), { HOME: home, USERPROFILE: home }, undefined, undefined, { builtinDirectory, protectedPrompts: false })
  const read = (key = 'shared_review', version = target.version) => bridge.invoke('chrys', { action: 'chrys.configuration.read', target: { ...target, version }, kind: 'skill', key, readMode: 'file' }, native) as Promise<{ document: ChrysConfigurationDocument }>
  try {
    await mkdir(agents, { recursive: true }); await mkdir(builtinDirectory); await saveFileDocument(agents, 'skill', 'review', content, null)
    const initial = (await read()).document
    assert.equal(initial.readOnly, false); assert.ok(initial.sharedSkillEdit)
    const command = { action: 'chrys.configuration.save', target, kind: 'skill', key: 'shared_review', content: content.replace('Original', 'Edited'), expectedRevision: initial.revision, sharedEdit: initial.sharedSkillEdit }
    const unknown = (await read('shared_review', '0.29.1')).document
    assert.equal(unknown.readOnly, true); assert.equal(unknown.readOnlyReason, '版本未验证'); assert.equal(unknown.sharedSkillEdit, undefined)
    await assert.rejects(bridge.invoke('chrys', { ...command, target: { ...target, version: '0.29.1' } }, native), /版本未验证/)
    await assert.rejects(bridge.invoke('chrys', { ...command, sharedEdit: { ...initial.sharedSkillEdit, root: join(root, 'other') } }, native), /原来源或安装归属/)
    await assert.rejects(bridge.invoke('chrys', { ...command, sharedEdit: undefined }, native), /保存目标无效/)
    const markerPath = join(agents, 'skills/review/.teams-resource.json')
    await writeFile(markerPath, JSON.stringify({ schemaVersion: 1, resourceId: '11111111-1111-1111-1111-111111111111', serviceOrigin: 'other', name: 'review', digest: 'a'.repeat(64) }))
    const foreign = (await read()).document
    assert.equal(foreign.readOnly, true); assert.match(foreign.readOnlyReason!, /归属/); assert.equal(foreign.content, content)
    await assert.rejects(bridge.invoke('chrys', command, native), /原来源或安装归属/)
    await writeFile(markerPath, '{broken')
    const corrupt = (await read()).document
    assert.equal(corrupt.readOnly, true); assert.match(corrupt.readOnlyReason!, /损坏/); assert.equal(corrupt.content, content)
    await rm(markerPath)
    await writeFile(join(agents, 'skills/review/.teams-builtin-skill.json'), '{}')
    const builtin = (await read()).document
    assert.equal(builtin.readOnly, true); assert.match(builtin.readOnlyReason!, /内置/)
    assert.equal(await readFile(initial.path!, 'utf8'), content)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Shared Skill lost replies recover the original operation once and reject a different root with identical contents', {
  category: 'unit', reason: 'The durable coordinator and shared-source bridge use real files and a dropped postcommit reply; identity fencing must survive restart without issuing a second write.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-skill-recovery-')), builtinDirectory = join(root, 'builtin')
  let home = join(root, 'home')
  const target = { entry: '/unused', target: '/unused', configRoot: join(root, 'config'), version: '0.38.0' }
  const content = '---\nname: review\ndescription: Review\n---\nOriginal\n', changed = content.replace('Original', 'Edited')
  const bridge = sharedSkillConfiguration({ read: async () => ({ resources: [], applications: [], revision: null }) }, () => 'local')
  const native = (command: Record<string, unknown>) => chrysConfiguration(checkedChrysConfiguration(command), { HOME: home, USERPROFILE: home }, undefined, undefined, { builtinDirectory, protectedPrompts: false })
  const ledgerRoot = join(root, 'operations'), first = new ConfigurationOperations(ledgerRoot), restarted = new ConfigurationOperations(ledgerRoot)
  let writes = 0
  const invoke = async (command: Record<string, unknown>) => {
    const result = await bridge.invoke('chrys', command, native)
    if (command.action === 'chrys.configuration.save') { writes++; throw new Error('reply lost after commit') }
    return result
  }
  try {
    await mkdir(join(home, '.agents'), { recursive: true }); await mkdir(builtinDirectory)
    await saveFileDocument(join(home, '.agents'), 'skill', 'review', content, null)
    const { document } = await bridge.invoke('chrys', { action: 'chrys.configuration.read', target, kind: 'skill', key: 'shared_review', readMode: 'file' }, native) as { document: ChrysConfigurationDocument }
    const command = { action: 'chrys.configuration.save', target, kind: 'skill', key: 'shared_review', content: changed, expectedRevision: document.revision, sharedEdit: document.sharedSkillEdit }
    const operationId = 'e'.repeat(32)
    await assert.rejects(first.save({ operationId, adapterId: 'chrys', command }, { tool: 'icode', instance: 'test', scope: 'shared', ...target }, 'skill', configurationSaveRead(command)!, invoke, async change => change), /reply lost/)
    await first.close()
    const recovered = await restarted.status(operationId, 'chrys', invoke, true)
    assert.equal(recovered.operation.phase, 'saved'); assert.equal(writes, 1)
    assert.equal((recovered.result!.document as ChrysConfigurationDocument).content, changed)
    assert.deepEqual(recovered.operation.read.sharedEdit, document.sharedSkillEdit)
    home = join(root, 'other-home'); await mkdir(join(home, '.agents'), { recursive: true })
    await saveFileDocument(join(home, '.agents'), 'skill', 'review', changed, null)
    await assert.rejects(restarted.status(operationId, 'chrys', invoke, true), /原来源或安装归属/)
    assert.equal(writes, 1); assert.equal(await readFile(document.path!, 'utf8'), changed)
  } finally { await first.close(); await restarted.close(); await rm(root, { recursive: true, force: true }) }
})

caseTest('iCode home working directories expose shared Skills once while distinct projects retain their own files', {
  category: 'unit', reason: 'The public configuration reader uses isolated files, directory aliases and Windows spelling to verify source identity, legacy read IDs and unchanged write guards without running a personal Agent.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-skill-home-scope-'))
  const home = join(root, 'homes', 'User'), configRoot = join(root, 'config'), builtinDirectory = join(root, 'builtin')
  const environment = { HOME: home, USERPROFILE: home }
  const target = { entry: '/unused', target: '/unused', configRoot, version: '0.38.0' }
  const content = '---\nname: review\ndescription: Review\n---\nShared instructions\n'
  const query = (command: Parameters<typeof chrysConfiguration>[0]) => chrysConfiguration(command, environment, undefined, undefined, { builtinDirectory, protectedPrompts: false })
  const list = async (cwd: string) => {
    const result = await query({ action: 'chrys.configuration.list', category: 'skill', target, cwd, readMode: 'file' })
    if (!('inventory' in result) || !result.inventory) throw new Error('Missing Skill inventory')
    return result.inventory.resources
  }
  const read = async (cwd: string, key: string) => {
    const result = await query({ action: 'chrys.configuration.read', kind: 'skill', target, cwd, key, readMode: 'file' })
    if (!('document' in result) || !result.document) throw new Error('Missing Skill document')
    return result.document
  }
  try {
    await mkdir(join(home, '.agents'), { recursive: true }); await mkdir(builtinDirectory)
    await saveFileDocument(join(home, '.agents'), 'skill', 'review', content, null)
    await symlink(join(root, 'homes'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const cwd of [home, join(root, 'alias', 'User'), ...(process.platform === 'win32' ? [home.toLowerCase()] : [])]) {
      const resources = await list(cwd)
      assert.deepEqual(resources.map(row => [row.key, row.scope]), [['shared_review', 'shared']])
      const shared = await read(cwd, 'shared_review'), legacy = await read(cwd, 'project_review')
      assert.equal(shared.content, content); assert.equal(shared.readOnly, true)
      assert.equal(legacy.resource.key, 'project_review', 'existing resource addresses are retained for read-back')
      assert.equal(legacy.resource.scope, 'shared'); assert.equal(legacy.skill?.scope, 'shared')
      assert.equal(legacy.skill?.projectEnabled, undefined); assert.equal(legacy.readOnly, true)
      assert.equal(legacy.resource.skill?.sourceId, shared.resource.skill?.sourceId)
      await assert.rejects(query({ action: 'chrys.configuration.save', kind: 'skill', target, key: 'shared_review', content, expectedRevision: shared.revision }), /read-only/)
      await assert.rejects(query({ action: 'chrys.configuration.save', kind: 'skill', target, key: 'project_review', content, expectedRevision: legacy.revision }), /explicit working directory/)
    }
    const cwd = join(home, 'project')
    await mkdir(join(cwd, '.agents'), { recursive: true })
    await saveFileDocument(join(cwd, '.agents'), 'skill', 'review', content.replace('Shared instructions', 'Project instructions'), null)
    const resources = await list(cwd)
    assert.deepEqual(resources.map(row => [row.key, row.scope]), [['shared_review', 'shared'], ['project_review', 'project']])
    assert.notEqual(resources[0]!.skill?.sourceId, resources[1]!.skill?.sourceId)
    const project = await read(cwd, 'project_review')
    assert.equal(project.resource.scope, 'project'); assert.equal(project.readOnly, true)
    assert.match(project.content, /Project instructions/)
    assert.match((await read(cwd, 'shared_review')).content, /Shared instructions/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Skill inspection preserves source frontmatter and attachments, bounds previews and does not follow links', { category: 'unit', reason: 'Isolated files verify attachment reads, source preservation, symlink boundaries and stale-write protection.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-skill-detail-'))
  try {
    const text = '---\nname: example\ndescription: Example\nmetadata:\n  keep: true\n---\n\n# Review\n\nOriginal body\n'
    const doc = await saveFileDocument(root, 'skill', 'example', text, null)
    await mkdir(join(root, 'skills/example/scripts'))
    await writeFile(join(root, 'skills/example/scripts/helper.py'), 'print("untouched")\n')
    await writeFile(join(root, 'skills/example/image.png'), Buffer.from([137, 80, 78, 71]))
    if (process.platform !== 'win32') await symlink(join(root, 'skills/example/scripts/helper.py'), join(root, 'skills/example/linked.py'))
    const scope = await readSkillScope(root, 'example', [])
    assert.equal(scope.installationPath, join(root, 'skills/example'))
    assert.equal(scope.attachments.find(item => item.path === 'scripts/helper.py')?.content, 'print("untouched")\n')
    assert.equal(scope.attachments.find(item => item.path === 'image.png')?.content, undefined)
    if (process.platform !== 'win32') assert.equal(scope.attachments.find(item => item.path === 'linked.py')?.content, undefined)
    assert.deepEqual(skillFrontmatter(text).extra, { metadata: { keep: true } })
    const oversizedRole = skillRoleScope({ kind: 'agent', key: 'Code', name: 'Code' }, { name: 'Code', skills: { paths: ['x'.repeat(129 * 1024)] } })
    await assert.rejects(readSkillScope(root, 'example', [oversizedRole]), /metadata exceeds/)
    assert.equal((await listFileResources(root))[0].description, 'Example')
    await saveFileDocument(root, 'skill', 'example', text.replace('Original body', 'Edited body'), doc.revision)
    await assert.rejects(saveFileDocument(root, 'skill', 'example', text, doc.revision), /changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Public Skill read enriches the exact native file with real ACP role rules and keeps revision-bound edits', { category: 'unit', reason: 'Isolated iCode stdio fixture verifies public Skill routing and scope decoration without any personal configuration.', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-skill-public-'))
  try {
    const text = '---\nname: example\ndescription: Example\ncustom: preserve\n---\n\nInstructions\n'
    await saveFileDocument(root, 'skill', 'example', text, null)
    const entry = join(root, process.platform === 'win32' ? 'node.exe' : 'chrys')
    if (process.platform === 'win32') await copyFile(process.execPath, entry)
    await writeFile(process.platform === 'win32' ? join(root, 'acp') : entry, `#!/usr/bin/env node
let buffer='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>{buffer+=chunk;let i;while((i=buffer.indexOf('\\n'))>=0){const q=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);let result;if(q.method==='initialize')result={protocolVersion:1,agentInfo:{name:'iCode',version:'0.22.6'}};else if(q.method==='_profiles/agents/list')result={agents:[{name:'Code',builtin:true}]};else if(q.method==='_profiles/agents/read')result={profile:{name:'Code',skills:{paths:['./custom'],auto_load_user_agents_skills:false,script_timeout:42}}};else result={models:[]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n')}});
`)
    if (process.platform !== 'win32') await chmod(entry, 0o755)
    const target = { entry, target: await realpath(entry), configRoot: root, version: '0.22.6' }
    const read = await chrysConfiguration({ action: 'chrys.configuration.read', target, kind: 'skill', key: 'example' }, {})
    if (!('document' in read) || !read.document) throw new Error('Missing Skill document')
    assert.equal(read.document.path, join(root, 'skills/example/SKILL.md'))
    assert.equal(read.document.skill?.roles[0].sharedUser, false)
    assert.equal(read.document.skill?.roles[0].scriptTimeout, 42)
    assert.equal(read.document.content, text)
    const saved = await chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'skill', key: 'example', content: text.replace('Instructions', 'Changed'), expectedRevision: read.document.revision }, {})
    if (!('document' in saved) || !saved.document) throw new Error('Missing saved Skill document')
    assert.match(saved.document.content, /custom: preserve/)
    await assert.rejects(chrysConfiguration({ action: 'chrys.configuration.save', target, kind: 'skill', key: 'example', content: text, expectedRevision: read.document.revision }, {}), /changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Compact Skill details fold secondary metadata, render untrusted content safely and route edit and scope actions', { category: 'unit', reason: 'Controlled browser fixture verifies default visual hierarchy, safe Markdown rendering and intentional edit/navigation actions without touching user files.', timeout: 60_000 }, async () => {
  assert.equal(typeof mountSkillDetails, 'function')
  const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `import {mountSkillDetails} from './business/domain/agent-adapter-icode/src/client/ui/skill-editor.ts';window.events=[];const baseOpts={content:()=> '---\\nname: example\\ndescription: Example skill\\ncustom: keep\\n---\\n\\n# Review\\n\\n**Quality** and code\\n\\n<script>window.pwned=true</script>\\n\\n[bad](javascript:alert(1))\\n',scope:{installationPath:'/config/skills/example',scope:'user',inventorySource:'/config/skills',roles:[{key:'Code',name:'Code',paths:['./custom'],sharedUser:false,project:true,inlineNames:[],scriptTimeout:42,scriptExtensions:['.py']}],attachments:[{path:'scripts/helper.py',size:4,content:'test'}]},edit(){window.events.push('edit')},openDirectory(){window.events.push('open')},roleConfiguration(key){window.events.push(key)},signal:new AbortController().signal};window.mountUser=()=>mountSkillDetails(document.querySelector('main'),baseOpts);window.mountShared=()=>mountSkillDetails(document.querySelector('main'),{...baseOpts,scope:{...baseOpts.scope,scope:'shared'}});window.mountUser();` }, bundle: true, write: false, format: 'esm', platform: 'browser' })
  const server = createServer((req, res) => { if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(compiled.outputFiles[0].text) } else { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<style>${uiCss}</style><main class="framework-root" style="padding:24px;max-width:1000px"></main><script type="module" src="/app.js"></script>`) } })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 2560, height: 1440 } }); await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.getByRole('table',{name:'各角色的范围配置'}).waitFor()
    assert.equal(await page.locator('[data-skill-body]').isVisible(),false)
    assert.equal(await page.locator('[data-skill-description]').isVisible(),false)
    await assertLocatorInnerText(page.getByRole('table',{name:'各角色的范围配置'}), /Code.*配置包含此目录/s)
    await page.evaluate(() => { (window as any).mountShared() })
    await assertLocatorInnerText(page.locator('[data-shared-skill-warning]'), /auto_load_user_agents_skills/)
    await assertLocatorInnerText(page.locator('[data-shared-skill-warning]'), /Code/)
    await page.evaluate(() => { (window as any).mountUser() })
    await page.getByText('查看内容',{exact:true}).click()
    assert.equal(await page.locator('[data-skill-range]').getAttribute('open'), null)
    assert.equal(await page.locator('[data-skill-fold][open]').count(), 1)
    await assertLocatorText(page.locator('[data-skill-body] strong'), 'Quality')
    assert.equal(await page.locator('[data-skill-body] script').count(), 0)
    assert.equal(await page.locator('[data-skill-body] a').count(), 0)
    assert.equal(await page.evaluate(() => (window as any).pwned), undefined)
    await page.getByRole('button', { name: '编辑', exact: true }).click(); await page.getByRole('button', { name: '打开目录', exact: true }).click()
    await page.getByText('扫描规则 ›', { exact: true }).click(); await page.getByRole('button', { name: 'Code · 编辑范围配置' }).click()
    assert.deepEqual(await page.evaluate(() => (window as any).events), ['edit', 'open', 'Code'])
    await page.getByText('附带文件 · 1 个', { exact: true }).click(); await page.getByRole('button', { name: 'scripts/helper.py' }).click()
    await assertLocatorText(page.locator('[data-skill-asset-content]'), 'test')
  } finally { await browser.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) }
})

caseTest('Skill attachment inspection accepts a large real resource bundle but retains a finite inventory cap', { category: 'unit', reason: 'The synchronized archify Skill exceeds the former 100-file cap; test the new 256-file boundary while retaining bounded inspection.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-large-skill-'))
  try {
    const directory = join(root, 'skills', 'large')
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'SKILL.md'), '---\nname: large\ndescription: Large bundle\n---\n')
    for (let i = 0; i < 256; i++) await writeFile(join(directory, `${i}.txt`), 'x')
    assert.equal((await readSkillScope(root, 'large', [])).attachments.length, 256)
    await writeFile(join(directory, 'overflow.txt'), 'x')
    await assert.rejects(readSkillScope(root, 'large', []), /inventory limit \(256\)/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Nested Skill declarations retain native file identity, isolate invalid entries and protect every ancestor', {
  category: 'unit', reason: 'Real isolated files exercise the adapter scanner, encoded resource contract, original-file writes, stale revisions and directory-link guards without personal data.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-nested-skills-'))
  const { skillResourceKey } = await import('@icode-teams/plugin-sdk/foundation/agent-runtime')
  const issues: import('@icode-teams/internal-agent-domain/chrys-configuration').ChrysConfigurationIssue[] = []
  const text = (name: string) => `---\nname: ${name}\ndescription: Test\n---\nInstructions\n`
  const put = async (relative: string, name: string) => { const path=join(root,'skills',relative);await mkdir(path,{recursive:true});await writeFile(join(path,'SKILL.md'),text(name)) }
  try {
    await put('flat','flat');await put('Pack_ONE/nested','nested');await put('Pack_TWO/nested','nested')
    await put('broken','wrong');await put('broken/hidden','hidden');await put('a/b/too-deep','too-deep')
    const rows = await listFileResources(root,true,false,false,{version:'0.38.0',issues})
    assert.deepEqual(rows.map(row=>row.key).sort(), ['flat','broken',skillResourceKey('Pack_ONE/nested'),skillResourceKey('Pack_TWO/nested')].sort())
    assert.equal(issues.length,1);assert.match(issues[0]!.message,/名称必须与所在目录一致/)
    const selected=rows.find(row=>row.key===skillResourceKey('Pack_ONE/nested'))!
    const document=await readFileDocument(root,'skill',selected.key)
    assert.equal(document!.path,selected.path)
    await saveFileDocument(root,'skill',selected.key,text('nested')+'Updated',document!.revision)
    assert.match(await readFile(selected.path!,'utf8'),/Updated$/)
    assert.equal(await readFile(join(root,'skills/Pack_TWO/nested/SKILL.md'),'utf8'),text('nested'))
    await assert.rejects(saveFileDocument(root,'skill',selected.key,text('nested'),document!.revision),/changed/)
    await assert.rejects(readFileDocument(root,'skill',skillResourceKey('broken/hidden')),/boundary changed/)
    for(const key of ['path:..%2Fx','path:Pack_ONE%2F..','path:%2Fetc','path:C%3A%5CWindows']) assert.throws(()=>checkedChrysConfiguration({action:'chrys.configuration.read',kind:'skill',key,target:{entry:'/e',target:'/e',configRoot:root,version:'0.38.0'}}),/Invalid/)
    await symlink(join(root,'skills/Pack_ONE'),join(root,'skills/linked-pack'),process.platform==='win32'?'junction':'dir')
    const linkedKey=skillResourceKey('linked-pack/nested')
    assert.equal((await listFileResources(root,true,false,false,{version:'0.38.0'})).find(row=>row.key===linkedKey)?.linked,true)
    await assert.rejects(saveFileDocument(root,'skill',linkedKey,text('nested'),null),/Linked/)
    const target={entry:'/unused',target:'/unused',configRoot:root,version:'0.38.0'}
    for(const key of ['shared_'+selected.key,'project_'+selected.key]) await assert.rejects(chrysConfiguration({action:'chrys.configuration.save',kind:'skill',key,target,content:text('nested'),expectedRevision:null}, {HOME:root,USERPROFILE:root}),/read-only|explicit working directory/)
  } finally { await rm(root,{recursive:true,force:true}) }
})

caseTest('Pinned iCode 0.38 discovers nested Skills and refreshes native catalogs after external source changes', {
  category:'harness', reason:'The pinned official Python runtime is the discovery oracle; real isolated roots verify names, boundaries, native precedence, warnings and recursive cache invalidation without starting a model or changing user configuration.', timeout:200_000,
}, async()=>{
  const { readonlyNativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/readonly-skill-catalog.js')
  const { nativeSkillCatalog } = await import('../../../domain/agent-adapter-icode/src/client/configuration/native-skills.js')
  const python=await nativeConfigurationPython('0.38.0',process.env.ICODE_TEST_NATIVE_CONFIG_PYTHON)
  const root=await realpath(await mkdtemp(join(tmpdir(),'teams-native-skill-discovery-')))
  const home=join(root,'home'),cwd=join(root,'project'),cfg=process.platform==='win32'?join(home,'AppData/Roaming/chrys'):join(home,'.chrys'),custom=join(cwd,'Custom_PACK')
  const environment={HOME:home,USERPROFILE:home,APPDATA:join(home,'AppData/Roaming'),LOCALAPPDATA:join(home,'AppData/Local')}
  const installation={entry:python,target:python,method:'external' as const,owner:'test',version:'0.38.0',environment,paths:{python:{path:python,confidence:'verified' as const},config:{path:cfg,confidence:'verified' as const}}}
  const put=async(base:string,path:string,name:string,body='Original')=>{await mkdir(join(base,path),{recursive:true});await writeFile(join(base,path,'SKILL.md'),`---\nname: ${name}\ndescription: ${body}\n---\n${body}\n`)}
  try{
    await mkdir(cfg,{recursive:true});await mkdir(cwd,{recursive:true});await mkdir(environment.LOCALAPPDATA,{recursive:true})
    await put(join(cfg,'skills'),'Pack_ONE/review','review')
    await put(join(cfg,'skills'),'broken','different')
    await put(join(cfg,'skills'),'broken/hidden','hidden')
    await put(custom,'review','review','Custom first')
    await mkdir(join(custom,'lenient'));await writeFile(join(custom,'lenient/SKILL.md'),'---\nname: lenient\ndescription: native: scalar\n---\nNative parser accepts this\n')
    const role={name:'Code',content:'name: Code\nskills:\n  paths:\n    - ./Custom_PACK\n'}
    const read=async()=>nativeSkillCatalog(await readonlyNativeSkillCatalog(join(root,'data'),installation,cwd,role,{allowWarnings:true}))
    const first=await read()
    assert.equal(first.skills.length,2);assert.equal(await realpath(first.skills.find(row=>row.name==='review')!.source),await realpath(join(custom,'review')))
    assert.ok(first.warnings.some(warning=>warning.includes('broken')))
    assert.ok(first.roots.includes(await realpath(custom)))
    await read()
    await put(custom,'Pack_TWO/new-skill','new-skill')
    assert.ok((await read()).skills.some(row=>row.name==='new-skill'))
    await rm(join(custom,'Pack_TWO/new-skill'),{recursive:true})
    assert.equal((await read()).skills.some(row=>row.name==='new-skill'),false)
    await writeFile(join(custom,'review/SKILL.md'),'---\nname: review\ndescription: Changed\n---\nUpdated\n')
    const updated=await readonlyNativeSkillCatalog(join(root,'data'),installation,cwd,role,{allowWarnings:true})
    assert.equal((updated.skillDetails as Array<{name:string;description:string}>).find(row=>row.name==='review')?.description,'Changed')
    await assert.rejects(readonlyNativeSkillCatalog(join(root,'data'),installation,cwd,role),/skill discovery failed/)
    const builtinDirectory=join(root,'builtin');await mkdir(builtinDirectory);await mkdir(join(cfg,'agents'))
    await writeFile(join(cfg,'agents','Code.yaml'),role.content)
    const target={entry:python,target:python,configRoot:cfg,version:'0.38.0'}
    const reader=async(directory:string,selectedRole:{name:string;content:string})=>nativeSkillCatalog(await readonlyNativeSkillCatalog(join(root,'data'),installation,directory,selectedRole,{allowWarnings:true}))
    const query=(command:Parameters<typeof chrysConfiguration>[0])=>chrysConfiguration(command,environment,undefined,undefined,{builtinDirectory,protectedPrompts:false},undefined,reader)
    const listed=await query({action:'chrys.configuration.list',category:'skill',target,cwd})
    if(!('inventory' in listed)||!listed.inventory)throw Error('Missing declaration inventory')
    const external=listed.inventory.resources.find(row=>row.scope==='role'&&row.name==='review')!
    assert.ok(external.key.startsWith('source:'));assert.equal(external.readOnly,true)
    assert.ok(listed.inventory.resources.some(row=>row.key==='broken'),'invalid files stay manageable alongside native effective entries')
    const lenient=listed.inventory.resources.find(row=>row.name==='lenient')!;assert.equal(lenient.description,'native: scalar');assert.equal(lenient.skillError,undefined);assert.equal(listed.inventory.issues?.some(issue=>issue.path.includes('lenient')&&issue.code==='invalid'),false)
    const selected=await query({action:'chrys.configuration.read',kind:'skill',target,cwd,key:external.key})
    if(!('document' in selected)||!selected.document)throw Error('Missing native source document')
    assert.equal(selected.document.path,join(custom,'review/SKILL.md'));assert.equal(selected.document.readOnly,true)
    assert.equal(selected.document.skill?.roles[0]?.discovery,'selected')
    const original=listed.inventory.resources.find(row=>row.path===join(cfg,'skills/Pack_ONE/review/SKILL.md'))!
    const shadowed=await query({action:'chrys.configuration.read',kind:'skill',target,cwd,key:original.key})
    if(!('document' in shadowed)||!shadowed.document)throw Error('Missing original declaration')
    assert.equal(shadowed.document.skill?.roles[0]?.discovery,'shadowed')
    await assert.rejects(query({action:'chrys.configuration.save',kind:'skill',target,key:external.key,content:selected.document.content,expectedRevision:selected.document.revision}),/read-only/)
    await assert.rejects(query({action:'chrys.configuration.read',kind:'skill',target,cwd,key:'source:'+ 'a'.repeat(64)+':review'}),/no longer declared/)
    const {execFile}=await import('node:child_process'),{promisify}=await import('node:util')
    const program=String.raw`import asyncio,json,sys
from pathlib import Path
from chrys.service.profiles.agents.schema import SkillsConfig
from chrys.service.skills.adapter import create_skills_provider
from chrys.foundation.models.session_env import SessionEnvironment
async def main():
 provider,warnings=await create_skills_provider(SkillsConfig(paths=[sys.argv[1]]),runtime=SessionEnvironment.capture())
 assert provider is not None and 'late-skill' not in provider.skill_names()
 directory=Path(sys.argv[1])/'Dynamic_PACK'/'late-skill'
 directory.mkdir(parents=True)
 file=directory/'SKILL.md'
 file.write_text('---\nname: late-skill\ndescription: Late\n---\nFirst content\n',encoding='utf-8')
 await provider.refresh_context()
 tool=next(tool for tool in provider._chrys_tools if tool.name=='load_skill')
 first=await tool.invoke(arguments={'skill_name':'late-skill'},skip_parsing=True)
 file.write_text('---\nname: late-skill\ndescription: Late\n---\nUpdated content\n',encoding='utf-8')
 await provider.refresh_context()
 second=await tool.invoke(arguments={'skill_name':'late-skill'},skip_parsing=True)
 print(json.dumps({'first':first,'second':second}))
asyncio.run(main())`
    const actual=JSON.parse((await promisify(execFile)(python,['-I','-B','-c',program,custom],{cwd,env:{...process.env,...environment},windowsHide:true,timeout:30_000})).stdout)
    assert.match(actual.first,/First content/);assert.match(actual.second,/Updated content/)


  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Skill cache fingerprints include late siblings, nested resources and deletion without truncating the tree', {
  category:'unit',reason:'Filesystem fingerprints verify the former 128-entry and single-level gaps, independently of process or UI caches.',
},async()=>{
  const {skillsDirectoryStamp}=await import('../../../domain/agent-adapter-icode/src/client/skill-inventory-stamp.js')
  const root=await mkdtemp(join(tmpdir(),'teams-skill-stamp-'))
  try{
    for(let i=0;i<130;i++)await mkdir(join(root,'entry-'+String(i).padStart(3,'0')))
    const file=join(root,'entry-129','nested','scripts','deep','helper.py');await mkdir(join(root,'entry-129','nested','scripts','deep'),{recursive:true});await writeFile(file,'first')
    const before=await skillsDirectoryStamp(root);await writeFile(file,'second');const after=await skillsDirectoryStamp(root);assert.notEqual(before,after)
    await rm(file);assert.notEqual(await skillsDirectoryStamp(root),after)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Skill cache fingerprints accept more than 10000 entries without skipping late changes', {
  category:'unit',reason:'A real source directory at the former inspection ceiling reproduces the pre-launch failure; the complete fingerprint must still detect a change in its final entry.',timeout:120_000,
},async()=>{
  const {skillsDirectoryStamp}=await import('../../../domain/agent-adapter-icode/src/client/skill-inventory-stamp.js')
  const root=await mkdtemp(join(tmpdir(),'teams-large-skill-stamp-'))
  try{
    for(let batch=0;batch<100;batch++)await Promise.all(Array.from({length:100},(_,index)=>writeFile(join(root,`entry-${batch*100+index}.txt`),'first')))
    const before=await skillsDirectoryStamp(root)
    await writeFile(join(root,'entry-9999.txt'),'second')
    assert.notEqual(await skillsDirectoryStamp(root),before)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('iCode >= 0.39.0 inherits semver capability gates and allows shared Skill editing without discrete version allowlists', {
  category: 'unit',
  reason: 'Regression test ensuring newer iCode releases (0.39.0+) keep builtin templates, protected prompts, native parser, two-level Skill scan and shared Skill editing active.',
}, async () => {
  const {
    supportsVerifiedWorkVersion,
    supportsBuiltinProfileSource,
    usesWorkdirSettingsApi,
    usesProtectedBuiltinPrompts,
    supportsNativeConfigurationParser,
    supportsTwoLevelSkillDiscovery,
    isLegacyPreProjectTrustSwitchVersion,
  } = await import('../../../domain/agent-adapter-icode/src/client/version.js')
  const { skillDiscoveryDepth } = await import('../../../domain/agent-adapter-icode/src/client/configuration/skill-files.js')
  const { sharedSkillConfiguration } = await import('../../../foundation/agent-management/src/client/configuration-shared-skills.js')

  for (const version of ['0.38.0', '0.39.0', '0.40.1', '1.0.0']) {
    assert.equal(supportsVerifiedWorkVersion(version), true, version)
    assert.equal(supportsBuiltinProfileSource(version), true, version)
    assert.equal(usesWorkdirSettingsApi(version), true, version)
    assert.equal(usesProtectedBuiltinPrompts(version), true, version)
    assert.equal(supportsNativeConfigurationParser(version), true, version)
    assert.equal(supportsTwoLevelSkillDiscovery(version), true, version)
    assert.equal(isLegacyPreProjectTrustSwitchVersion(version), false, version)
    assert.equal(skillDiscoveryDepth(version), 2, version)
  }
  assert.equal(supportsBuiltinProfileSource('0.30.9'), false)
  assert.equal(supportsBuiltinProfileSource('0.31.0'), true)
  assert.equal(usesProtectedBuiltinPrompts('0.36.9'), false)
  assert.equal(supportsNativeConfigurationParser('0.36.9'), false)
  assert.equal(supportsTwoLevelSkillDiscovery('0.37.9'), false)
  assert.equal(skillDiscoveryDepth('0.37.0'), 1)
  assert.equal(isLegacyPreProjectTrustSwitchVersion('0.28.0'), true)
  assert.equal(isLegacyPreProjectTrustSwitchVersion('0.29.0'), false)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-shared-skill-039-')))
  const sharedRoot = join(root, '.agents')
  const skillDir = join(sharedRoot, 'skills', 'demo-skill')
  const skillFile = join(skillDir, 'SKILL.md')
  const body = '---\nname: demo-skill\ndescription: Shared 0.39\n---\nHello\n'
  try {
    await mkdir(skillDir, { recursive: true })
    await writeFile(skillFile, body)
    const { revision } = await import('../../../domain/agent-adapter-icode/src/client/configuration/files.js')
    const shared = sharedSkillConfiguration({ read: async () => ({ revision: '1', resources: [], applications: [] }) }, () => 'https://example.test')
    const nativeDoc = {
      resource: { kind: 'skill' as const, key: 'shared_demo-skill', name: 'demo-skill', scope: 'shared' as const },
      path: skillFile,
      sharedSkillRoot: sharedRoot,
      content: body,
      revision: revision(body),
      format: 'markdown' as const,
      source: 'native-file' as const,
      readOnly: true,
    }
    for (const version of ['0.37.0', '0.39.0']) {
      const readRes = await shared.invoke(
        'chrys',
        { action: 'chrys.configuration.read', kind: 'skill', key: 'shared_demo-skill', target: { entry: '/e', target: '/e', configRoot: root, version } },
        async () => ({ document: nativeDoc }),
      ) as { document: { readOnly?: boolean; readOnlyReason?: string; sharedSkillEdit?: unknown } }
      assert.equal(readRes.document.readOnly, false, `shared skill should be editable on iCode ${version}`)
      assert.equal(readRes.document.readOnlyReason, undefined, `shared skill should have no version block on iCode ${version}`)
      assert.ok(readRes.document.sharedSkillEdit, `shared skill edit handle should be populated on iCode ${version}`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
