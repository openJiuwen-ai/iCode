// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, mkdir, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir, homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { agentFiles as mechanicalFiles, type AgentFilesRuntime } from '@icode-teams/internal-agent-adapter-ui/agent-files-node'
import { codexSources, validateCodexSaved } from '../../../domain/agent-adapter-codex/src/client/agent-files.js'
import { codexSkillSources, codexConfigurationSources, validateCodexConfiguration } from '../../../domain/agent-adapter-codex/src/client/configuration-files.js'
import { openCodeSources } from '../../../domain/agent-adapter-opencode/src/client/configuration.js'
import type { AgentFileCommand } from '@icode-teams/internal-agent-adapter-ui/agent-file-contract'
const agentFiles = (command: AgentFileCommand, runtime: AgentFilesRuntime) => mechanicalFiles(command, runtime, runtime.target.tool === 'codex' ? codexSources : openCodeSources, runtime.target.tool === 'codex' ? validateCodexSaved : undefined)
import { nativeRolePort } from '@icode-teams/internal-agent-adapter-ui'
import { checkedAgentFiles as checkedCommand } from '@icode-teams/internal-agent-adapter-ui/agent-file-contract'
import { parseAgentFile, patchAgentFile } from '@icode-teams/internal-agent-adapter-ui/agent-file-parse'

async function isolateUserHome(context:{after(cleanup:()=>Promise<void>):void}){
  const root=await mkdtemp(join(tmpdir(),'agent-file-user-')),previous={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE}
  process.env.HOME=root;process.env.USERPROFILE=root
  context.after(async()=>{for(const [name,value]of Object.entries(previous)){if(value===undefined)delete process.env[name];else process.env[name]=value}await rm(root,{recursive:true,force:true})})
}

const externalProject = async (prefix: string) => {
  const rel = relative(homedir(), tmpdir())
  assert.ok(isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`), 'Set the test temporary directory outside the current user home')
  return mkdtemp(join(tmpdir(), prefix))
}

caseTest('Codex selected project Skill reads preserve native identity outside home and isolate unrelated broken sources', {category:'unit',reason:'Real project and linked-directory fixtures exercise cross-root discovered reads, forged identifiers, canonical containment and independent selected-entry failure.'},async context=>{
  await isolateUserHome(context)
  const root=await mkdtemp(join(tmpdir(),'teams-codex-skill-user-')),project=await externalProject('teams-codex-project-')
  try{
    await mkdir(join(project,'.git'))
    const skill=join(project,'skills','review','SKILL.md');await mkdir(join(project,'skills','review'),{recursive:true});await writeFile(skill,'# Project review\n')
    const good={name:'review',path:skill,enabled:true,scope:'repo'},broken={name:'broken',path:join(root,'missing','SKILL.md'),enabled:true,scope:'user'}
    const selectedKey='skill_'+createHash('sha256').update(skill).digest('hex').slice(0,32)
    const state=await codexSkillSources({root,cwd:project,selectedKey,nativeSkills:[broken,good]})
    assert.equal(state.sources.length,1);assert.equal(state.sources[0].document.content,'# Project review\n');assert.equal(state.sources[0].document.key,selectedKey);assert.equal(state.sources[0].document.readOnly,true)
    await assert.rejects(codexSkillSources({root,cwd:project,selectedKey:'skill_forged',nativeSkills:[good]}),/no longer uniquely/)
    const external=join(root,'external');await mkdir(external);await writeFile(join(external,'SKILL.md'),'# Outside\n');await symlink(external,join(project,'linked'),'junction')
    await assert.rejects(codexSkillSources({root,cwd:project,nativeSkills:[{...good,path:join(project,'linked','SKILL.md')}]}),/outside/)
    await rm(skill);await assert.rejects(codexSkillSources({root,cwd:project,selectedKey,nativeSkills:[good]}),/ENOENT/)
  }finally{await rm(project,{recursive:true,force:true});await rm(root,{recursive:true,force:true})}
})

caseTest('Codex standalone Agent discovery keeps user and trusted project sources read-only with project precedence', {category:'unit',reason:'Native-format files exercise layered discovery and stable physical identifiers without changing the verified-version write allowlist or inventing built-ins.'},async context=>{
  await isolateUserHome(context)
  const root=await mkdtemp(join(homedir(),'.teams-codex-standalone-')),project=await externalProject('teams-codex-agents-')
  try{
    const projectRoot=join(project,'.codex');await mkdir(join(root,'agents'));await mkdir(join(projectRoot,'agents'),{recursive:true})
    await writeFile(join(root,'config.toml'),'[agents]\nmax_threads=3\n')
    const definition=(model:string)=>`name="reviewer"\ndescription="Review"\ndeveloper_instructions="Read carefully"\nmodel=${JSON.stringify(model)}\n`
    await writeFile(join(root,'agents','reviewer.toml'),definition('user-model'));await writeFile(join(projectRoot,'agents','reviewer.toml'),definition('project-model'))
    const target={tool:'codex' as const,id:'12345678-1234-1234-1234-123456789abc'},runtime={target,root,version:'0.161.0',nativeAgentLayers:[{root,scope:'user' as const},{root:projectRoot,scope:'project' as const}]}
    const state=await codexSources(runtime),role=state.roles.find(r=>r.key==='reviewer')!,source=state.sources.find(s=>s.document.key===role.files[0])!
    assert.equal(state.roles.length,1);assert.match(source.document.content,/project-model/);assert.equal(source.document.sourceScope,'project');assert.equal(source.document.readOnly,true)
    const port=nativeRolePort(target,async<T>(command:Record<string,unknown>)=>await agentFiles(command as unknown as AgentFileCommand,runtime) as T),resources=await port.list(project),projectRole=resources.find(resource=>resource.name==='reviewer')!
    assert.equal(projectRole.origin?.scope,'project');assert.equal(projectRole.source,source.document.path);assert.equal(projectRole.readOnly,true);assert.match(projectRole.scope,/当前项目/)
    await assert.rejects(agentFiles({action:'agent.files.save',target,key:source.document.key,content:source.document.content,expectedRevision:source.document.revision},runtime),/read-only/)
    const user=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'}]});assert.match(user.sources.find(s=>s.document.key===user.roles[0].files[0])!.document.content,/user-model/)
    await writeFile(join(projectRoot,'agents','reviewer.toml'),'name="reviewer"\ndeveloper_instructions="Project review"\nmodel="project-inherited"\n')
    const inherited=await codexSources(runtime);assert.equal(inherited.roles[0].description,'Review');assert.match(inherited.sources.find(source=>source.document.key===inherited.roles[0].files[0])!.document.content,/project-inherited/)
    await writeFile(join(root,'agents','z-duplicate.toml'),definition('ignored-duplicate'))
    const duplicate=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'}]});assert.equal(duplicate.roles.length,1);assert.match(duplicate.diagnostics?.[0]??'',/重复 Agent/);assert.match(duplicate.sources.find(source=>source.document.key===duplicate.roles[0].files[0])!.document.content,/user-model/)
    await writeFile(join(root,'agents','bad.toml'),'name="broken"\n');const partial=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'}]});assert.equal(partial.roles.length,1);assert.match(partial.diagnostics?.[0]??'',/bad\.toml.*requires developer_instructions/)
    await writeFile(join(root,'agents','private-invalid.toml'),'api_key="fixture-private-token"\ninvalid=[')
    const privateSource=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'}]});assert.equal(JSON.stringify(privateSource.diagnostics).includes('fixture-private-token'),false);assert.ok(privateSource.diagnostics?.some(message=>message.includes('private-invalid.toml')&&message.includes('TOML 格式无效')))
    await writeFile(join(root,'agents','A-reviewer.toml'),definition('native-case-priority'))
    const ordered=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'}]});assert.match(ordered.sources.find(source=>source.document.key===ordered.roles[0].files[0])!.document.content,/native-case-priority/,'same-layer duplicate resolution follows native path order rather than locale-sensitive display order')
  }finally{await rm(root,{recursive:true,force:true});await rm(project,{recursive:true,force:true})}
})

caseTest('Codex role controls add root fields before native subtables without editing nested fields', { category: 'unit', reason: 'Role controls must preserve native nested TOML while adding, updating and clearing an inherited root setting.' }, () => {
  const content = '# role settings\n[model_providers.custom]\nmodel = "nested-model" # keep nested value\n\n[[skills.config]]\npath = "review"\nenabled = true\n'
  const document = { key: 'role', path: 'reviewer.toml', label: 'Reviewer', content, format: 'toml' as const, dialect: 'codex' as const, scope: 'role' as const, revision: '0'.repeat(64) }
  const original = parseAgentFile(content, 'toml')
  const added = patchAgentFile(document, content, 'model', 'role-model')
  assert.deepEqual({ ...parseAgentFile(added, 'toml') }, { ...original, model: 'role-model' })
  assert.ok(added.includes('model = "nested-model" # keep nested value'))
  const changed = patchAgentFile(document, added, 'model', 'updated-model')
  assert.deepEqual({ ...parseAgentFile(changed, 'toml') }, { ...original, model: 'updated-model' })
  const cleared = patchAgentFile(document, changed, 'model', undefined)
  assert.deepEqual(parseAgentFile(cleared, 'toml'), original)
  assert.equal(patchAgentFile(document, content, 'model', undefined), content)
})

caseTest('Codex Agent registry and role files preserve unrelated TOML and reject stale and foreign scopes', { category: 'unit', reason: 'Temporary native TOML verifies scoped source projection, multiple files, shared key draft patch and conflict fencing without modifying a personal Codex configuration.' }, async () => {
  const root = await mkdtemp(join(homedir(), '.teams-codex-agent-test-'))
  try {
    await mkdir(join(root, 'agents'))
    const registry = '# untouched header\nmodel = "main-model"\nunknown_global = "keep"\n\n[agents]\nenabled = true\n\n[agents.reviewer]\ndescription = "Reviews changes"\nconfig_file = "agents/reviewer.toml"\n\n[unrelated]\nfuture = "kept"\n'
    await writeFile(join(root, 'config.toml'), registry)
    const role = '# role comment\nmodel = "role-model"\nmodel_reasoning_effort = "medium"\nfuture_field = "keep"\n'
    await writeFile(join(root, 'agents/reviewer.toml'), role)
    const target = { tool: 'codex' as const, id: '12345678-1234-1234-1234-123456789abc' }, runtime = { target, root, version: '0.155.1' }
    const inventory = await agentFiles({ action: 'agent.files.list', target }, runtime)
    if (!inventory.inventory) throw new Error('Missing native inventory')
    assert.equal(inventory.inventory.roles[0].mode, 'subagent')
    assert.equal(inventory.inventory.roles[0].files.length, 2)
    const loaded = await agentFiles({ action: 'agent.files.read', target, key: inventory.inventory.roles[0].files[0] }, runtime)
    if (!loaded.document) throw new Error('Missing native role')
    const draft = patchAgentFile(loaded.document, loaded.document.content, 'model', 'updated-model')
    await agentFiles({ action: 'agent.files.save', target, key: loaded.document.key, content: draft, expectedRevision: loaded.document.revision }, runtime)
    assert.equal((await readFile(join(root, 'agents/reviewer.toml'), 'utf8')).includes('future_field = "keep"'), true)
    assert.equal(await readFile(join(root, 'config.toml'), 'utf8'), registry)
    const registration = await agentFiles({ action: 'agent.files.read', target, key: inventory.inventory.settings! }, runtime)
    if (!registration.document) throw new Error('Missing native registry')
    assert.equal(registration.document.content.includes('unknown_global'), false)
    const changed = patchAgentFile(registration.document, registration.document.content, 'enabled', false)
    await agentFiles({ action: 'agent.files.save', target, key: registration.document.key, content: changed, expectedRevision: registration.document.revision }, runtime)
    const savedRegistry = await readFile(join(root, 'config.toml'), 'utf8')
    assert.equal(savedRegistry.includes('unknown_global = "keep"'), true)
    assert.equal(savedRegistry.includes('[unrelated]\nfuture = "kept"'), true)
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: registration.document.key, content: changed, expectedRevision: registration.document.revision }, runtime), /changed/)
    const fresh = await agentFiles({ action: 'agent.files.read', target, key: registration.document.key }, runtime)
    if (!fresh.document) throw new Error('Missing fresh registry')
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: fresh.document.key, content: 'model = "foreign"\n', expectedRevision: fresh.document.revision }, runtime), /only Codex agents/)
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: fresh.document.key, content: fresh.document.content.replace('agents/reviewer.toml', 'agents/missing.toml'), expectedRevision: fresh.document.revision }, runtime), /missing file/)
    assert.equal(await readFile(join(root, 'config.toml'), 'utf8'), savedRegistry)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('OpenCode Agent sources retain JSONC comments and native v1 and v2 field spellings', { category: 'unit', reason: 'Temporary JSONC and MD sources validate version-aware Agent adapters, key control patching and byte-preserving scoped writes.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-agent-'))
  try {
    await mkdir(join(root, 'agent')); await mkdir(join(root, 'modes'))
    await writeFile(join(root, 'modes/planner.md'), '---\nmodel: p/m\nmode: subagent\n---\nNative primary source.\n')
    const full = '{\n // unrelated native setting\n "provider": {},\n "agent": {\n  // role comment\n  "review": {"model":"p/m", "mode":"subagent", "disable":false, "future": "keep"}\n },\n "unrelated": "kept"\n}\n'
    await writeFile(join(root, 'opencode.jsonc'), full)
    await writeFile(join(root, 'agent/build.md'), '---\nmodel: p/m\nmode: primary\ndisabled: false\n---\n\nNative instruction body.\n')
    const target = { tool: 'opencode' as const }, runtime = { target, root, version: '2.0.9' }
    const inventory = await agentFiles({ action: 'agent.files.list', target }, runtime)
    if (!inventory.inventory) throw new Error('Missing OpenCode inventory')
    assert.equal(inventory.inventory.roles.length, 3)
    const planner = inventory.inventory.roles.find(role => role.key === 'planner')!
    assert.equal(planner.mode, 'primary')
    const plannerFile = await agentFiles({ action: 'agent.files.read', target, key: planner.files[0] }, runtime)
    assert.equal(plannerFile.document?.forcedMode, 'primary')
    const review = inventory.inventory.roles.find(role => role.key === 'review')!
    const loaded = await agentFiles({ action: 'agent.files.read', target, key: review.files[0] }, runtime)
    if (!loaded.document) throw new Error('Missing JSONC source')
    assert.equal(loaded.document.dialect, 'opencode-v1')
    const changed = patchAgentFile({ ...loaded.document, role: 'review' }, loaded.document.content, 'disable', true)
    await agentFiles({ action: 'agent.files.save', target, key: loaded.document.key, content: changed, expectedRevision: loaded.document.revision }, runtime)
    const saved = await readFile(join(root, 'opencode.jsonc'), 'utf8')
    assert.equal(saved.includes('// role comment'), true)
    assert.equal(saved.includes('// unrelated native setting'), true)
    assert.equal(saved.includes('"unrelated": "kept"'), true)
    assert.equal(saved.includes('"future": "keep"'), true)
    const build = inventory.inventory.roles.find(role => role.key === 'build')!
    const markdown = await agentFiles({ action: 'agent.files.read', target, key: build.files[0] }, runtime)
    if (!markdown.document) throw new Error('Missing Markdown source')
    assert.equal(markdown.document.dialect, 'opencode-v2')
    const disabled = patchAgentFile(markdown.document, markdown.document.content, 'disabled', true)
    assert.equal(disabled.includes('Native instruction body.'), true)
    await agentFiles({ action: 'agent.files.save', target, key: markdown.document.key, content: disabled, expectedRevision: markdown.document.revision }, runtime)
    const newer = await agentFiles({ action: 'agent.files.read', target, key: build.files[0] }, { ...runtime, version: '2.1.0' })
    if (!newer.document) throw new Error('Missing newer Markdown source')
    assert.equal(newer.document.readOnly, undefined)
    const unverified = await agentFiles({ action: 'agent.files.read', target, key: build.files[0] }, { ...runtime, version: '2.0.8' })
    if (!unverified.document) throw new Error('Missing unverified Markdown source')
    assert.equal(unverified.document.readOnly, true)
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: build.files[0], content: unverified.document.content, expectedRevision: unverified.document.revision }, { ...runtime, version: '2.0.8' }), /read-only/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Native Agent file commands reject injected targets and invalid revisions before execution', { category: 'unit', reason: 'Public pure contract validates source identifiers and exact request shapes before filesystem or native-tool work.' }, () => {
  assert.throws(() => checkedCommand({ action: 'agent.files.read', target: { tool: 'opencode' }, key: '../../outside' }))
  assert.throws(() => checkedCommand({ action: 'agent.files.list', target: { tool: 'opencode', root: '/outside' } }))
  assert.throws(() => checkedCommand({ action: 'agent.files.save', target: { tool: 'opencode' }, key: 'file', content: '{}', expectedRevision: 'bad' }))
})

caseTest('First OpenCode user Agent source is explicit and atomically creates only its native definition', { category: 'unit', reason: 'A temporary first-install fixture exercises stable source identity, native role inventory refresh and conflict protection without touching a real user directory.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-first-'))
  try {
    const target = { tool: 'opencode' as const }, runtime = { target, root, version: '2.0.9' }
    const listed = await agentFiles({ action: 'agent.files.list', target }, runtime)
    if (!listed.inventory?.settings) throw new Error('Missing first-install source')
    const loaded = await agentFiles({ action: 'agent.files.read', target, key: listed.inventory.settings }, runtime)
    if (!loaded.document) throw new Error('Missing first-install document')
    assert.equal(loaded.document.newFile, true)
    const content = '{"review":{"model":"provider/model","mode":"subagent","disabled":false}}'
    const saved = await agentFiles({ action: 'agent.files.save', target, key: loaded.document.key, content, expectedRevision: loaded.document.revision }, runtime)
    assert.equal(saved.document?.key, loaded.document.key)
    assert.equal(saved.document?.newFile, undefined)
    const fresh = await agentFiles({ action: 'agent.files.list', target }, runtime)
    assert.equal(fresh.inventory?.roles[0].mode, 'subagent')
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: loaded.document.key, content: '{}', expectedRevision: loaded.document.revision }, runtime), /changed/)
    assert.equal((await readFile(join(root, 'opencode.jsonc'), 'utf8')).includes('provider/model'), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('OpenCode runtime built-ins remain visible and read-only while user overrides retain native identity', { category: 'unit', reason: 'Native runtime Agent metadata is separate from editable user files; the test prevents an empty user directory from erasing built-ins or allowing writes to synthesized file paths.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-opencode-runtime-'))
  try {
    const target = { tool: 'opencode' as const }, runtime = { target, root, version: '2.0.9', nativeRoles: [{ id: 'build', name: 'Build', mode: 'primary', hidden: false, description: 'Native build', model: { id: 'm', providerID: 'p' } }, { id: 'explore', name: 'Explore', mode: 'subagent', hidden: false }] }
    const listed = await agentFiles({ action: 'agent.files.list', target }, runtime)
    assert.equal(listed.inventory?.roles.length, 2)
    const build = listed.inventory!.roles.find(role => role.key === 'build')!
    assert.equal(build.builtin, true); assert.equal(build.source, 'runtime')
    const read = await agentFiles({ action: 'agent.files.read', target, key: build.files[0] }, runtime)
    assert.equal(read.document?.readOnly, true)
    await assert.rejects(agentFiles({ action: 'agent.files.save', target, key: build.files[0], content: '{}', expectedRevision: read.document!.revision }, runtime), /read-only/)
    await writeFile(join(root, 'opencode.jsonc'), '{"agents":{"build":{"model":"provider/override"}}}')
    const overrides = await agentFiles({ action: 'agent.files.list', target }, runtime)
    const updated = overrides.inventory!.roles.find(role => role.key === 'build')!
    assert.equal(updated.source, 'user-override'); assert.equal(updated.mode, 'primary'); assert.equal(updated.builtin, true)
    const file = await agentFiles({ action: 'agent.files.read', target, key: updated.files[0] }, runtime)
    assert.equal(file.document?.readOnly, undefined); assert.equal(file.document?.content.includes('provider/override'), true)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Codex role source refuses an intermediate link outside the current user home', { category: 'unit', reason: 'Temporary linked-directory fixture verifies canonical containment for role and Skill reads and registry saves, including Windows cross-volume paths. The test temporary directory must be outside the current user home.' }, async context => {
  await isolateUserHome(context)
  const root = await mkdtemp(join(homedir(), '.teams-codex-linked-test-'))
  const outside = await mkdtemp(join(tmpdir(), 'teams-codex-outside-'))
  try {
    const rel = relative(homedir(), outside)
    assert.ok(isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`), 'Set the test temporary directory outside the current user home')
    await writeFile(join(outside, 'reviewer.toml'), 'model = "external"\n')
    await writeFile(join(outside, 'SKILL.md'), '# External skill\n')
    await symlink(outside, join(root, 'roles'), 'junction')
    const target = { tool: 'codex' as const, id: '12345678-1234-1234-1234-123456789abc' }
    const runtime = { target, root, version: '0.155.1' }
    await writeFile(join(root, 'config.toml'), '')
    const state = await codexSources(runtime)
    const registry = state.sources[0]
    for (const path of ['roles/reviewer.toml', join(outside, 'reviewer.toml')]) {
      const content = `[agents.reviewer]\ndescription = "Review"\nconfig_file = ${JSON.stringify(path)}\n`
      await assert.rejects(validateCodexSaved(registry, content, runtime), /outside the current system user home/)
      await writeFile(join(root, 'config.toml'), content)
      const partial=await agentFiles({ action: 'agent.files.list', target }, runtime)
      assert.deepEqual(partial.inventory!.roles,[])
      assert.ok(partial.inventory!.diagnostics?.some(message=>message.includes('来源读取失败或不安全')))
      assert.ok(!partial.inventory!.sources?.some(source=>source.path===join(outside,'reviewer.toml')))
      assert.equal(partial.inventory!.sources?.length,1)
    }
    await assert.rejects(codexSkillSources({ root, nativeSkills: [{ name: 'external', path: join(root, 'roles', 'SKILL.md'), enabled: true }] }), /outside the current system user home/)
  } finally {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  }
})

caseTest('Codex registered role controls modify that role without changing the global Agent defaults', { category: 'unit', reason: 'An inline registered role and global defaults verify the shared editor targets the selected role table rather than the global agents table.' }, () => {
  const content = '[agents]\ndefault_subagent_model = "global-model"\n\n[agents.reviewer]\ndescription = "Review"\nmodel = "old-model"\n'
  const document = { key: 'registry', path: '/fixture/config.toml', label: 'Registry', content, revision: 'a'.repeat(64), format: 'toml' as const, scope: 'roles' as const, role: 'reviewer', dialect: 'codex' as const }
  const patched = parseAgentFile(patchAgentFile(document, content, 'model', 'new-model'), 'toml')
  const agents = patched.agents as Record<string, unknown>
  assert.equal(agents.default_subagent_model, 'global-model')
  assert.equal(agents.model, undefined)
  assert.equal((agents.reviewer as Record<string, unknown>).model, 'new-model')
})

caseTest('Codex disabled project declarations stay separate from effective roles and cannot be saved', {category:'unit',reason:'Native-layer fixtures and real files prove inactive same-name declarations do not override enabled user roles, keep physical identities across trust changes, and remain backend-enforced read-only.'},async context=>{
  await isolateUserHome(context)
  const root=await mkdtemp(join(tmpdir(),'codex-enabled-user-')),project=await externalProject('codex-disabled-project-')
  try{
    const projectRoot=join(project,'.codex');await mkdir(join(root,'agents'));await mkdir(join(projectRoot,'agents'),{recursive:true})
    await writeFile(join(root,'config.toml'),'[agents]\nmax_threads=3\n');await writeFile(join(projectRoot,'config.toml'),'[agents.registered]\ndescription="Inactive registered role"\n')
    const definition=(model:string)=>`name="reviewer"\ndescription="Review"\ndeveloper_instructions="Review files"\nmodel=${JSON.stringify(model)}\n`
    await writeFile(join(root,'agents','review.toml'),definition('user-model'));await writeFile(join(projectRoot,'agents','review.toml'),definition('project-model'))
    const target={tool:'codex' as const,id:'12345678-1234-1234-1234-123456789abc'},runtime={target,root,version:'0.161.0',nativeAgentLayers:[{root,scope:'user' as const},{root:projectRoot,scope:'project' as const,enabled:false,disabledReason:'Project is not trusted'}]}
    const state=await codexSources(runtime),effective=state.roles.find(role=>role.key==='reviewer')!,declaration=state.declarations!.find(role=>role.key==='reviewer')!
    assert.notEqual(effective.files[0],declaration.files[0]);assert.match(state.sources.find(source=>source.document.key===effective.files[0])!.document.content,/user-model/)
    const inactive=state.sources.find(source=>source.document.key===declaration.files[0])!.document;assert.equal(inactive.activation,'inactive');assert.equal(inactive.readOnly,true)
    const port=nativeRolePort(target,async<T>(command:Record<string,unknown>)=>await agentFiles(command as unknown as AgentFileCommand,runtime) as T),resources=await port.list(project)
    assert.equal(new Set(resources.map(resource=>resource.id)).size,resources.length);assert.equal(resources.filter(resource=>resource.name==='reviewer').length,2)
    const resource=resources.find(resource=>resource.id===inactive.key)!,document=await port.read(resource,project);assert.equal(resource.origin?.activation,'inactive');assert.equal(resource.scope,'项目声明／未启用／只读');assert.ok(port.groups(document,document.content).some(group=>group.fields.some(field=>field.value==='project-model')))
    await assert.rejects(port.save(document,document.content+'\n# attempt'),/read-only/);assert.equal(await readFile(inactive.path,'utf8'),definition('project-model'))
    const enabled=await codexSources({...runtime,nativeAgentLayers:[{root,scope:'user'},{root:projectRoot,scope:'project'}]});assert.equal(enabled.declarations?.length,0);assert.equal(enabled.roles.find(role=>role.key==='reviewer')?.files[0],inactive.key);assert.equal(enabled.sources.find(source=>source.document.key===inactive.key)?.document.activation,'effective')
    await writeFile(join(projectRoot,'config.toml'),'[invalid')
    const partial=await codexSources(runtime);assert.ok(partial.roles.some(role=>role.key==='reviewer'));assert.ok(partial.diagnostics?.some(message=>message.includes('项目声明读取失败')))
  }finally{await rm(root,{recursive:true,force:true});await rm(project,{recursive:true,force:true})}
})

caseTest('Codex registered role resources use distinct stable identities and save the selected table under a custom configuration root', {category:'unit',reason:'The production port, native source resolver and atomic writer verify a role projection stays distinct from global settings and both path checks accept the selected custom root.'},async context=>{
  await isolateUserHome(context)
  const root=await externalProject('codex-custom-root-')
  try{
    await writeFile(join(root,'config.toml'),'[agents]\nmax_threads=3\n\n[agents.reviewer]\ndescription="Old description"\n')
    const target={tool:'codex' as const,id:'12345678-1234-1234-1234-123456789abc'},runtime={target,root,version:'0.155.1'},port=nativeRolePort(target,async<T>(command:Record<string,unknown>)=>await agentFiles(command as unknown as AgentFileCommand,runtime) as T)
    const resources=await port.list(),global=resources.find(resource=>resource.name==='多 Agent 设置')!,role=resources.find(resource=>resource.name==='reviewer')!
    assert.notEqual(global.id,role.id);const globalDocument=await port.read(global),document=await port.read(role);assert.equal((globalDocument.native as {role?:string}).role,undefined);assert.equal((document.native as {role:string}).role,'reviewer')
    await port.save(document,port.patch(document,document.content,port.groups(document,document.content).flatMap(group=>group.fields).find(field=>field.label==='描述')!.id,'New description'))
    const data=parseAgentFile(await readFile(join(root,'config.toml'),'utf8'),'toml').agents as Record<string,unknown>
    assert.equal(data.max_threads,3);assert.equal(data.description,undefined);assert.equal((data.reviewer as Record<string,unknown>).description,'New description');assert.equal((await port.list()).find(resource=>resource.name==='reviewer')?.id,role.id)
  }finally{await rm(root,{recursive:true,force:true})}
})


caseTest('Agent inventories isolate missing referenced roles and malformed siblings while save references remain strict', {category:'unit',reason:'Independent Codex references and OpenCode Markdown sources remain readable; incomplete registration is never accepted by the write validator.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'agent-partial-read-'))
  try{
    const runtime={target:{tool:'codex' as const,id:'fixture'},root,version:'0.172.0'}
    const config='[agents.bad]\nconfig_file="missing.toml"\n[agents.good]\nconfig_file="good.toml"\n'
    await writeFile(join(root,'config.toml'),config);await writeFile(join(root,'good.toml'),'developer_instructions="Safe role"\n')
    const state=await codexSources(runtime);assert.deepEqual(state.roles.map(role=>role.key),['good']);assert.ok(state.diagnostics?.some(message=>message.includes('bad')))
    await assert.rejects(validateCodexSaved(state.sources.find(source=>source.document.scope==='roles')!,config,runtime),/missing file/)
    assert.equal(await readFile(join(root,'config.toml'),'utf8'),config)
    await mkdir(join(root,'agents'));await writeFile(join(root,'agents/bad.md'),'---\ndescription: [\n---\n');await writeFile(join(root,'agents/good.md'),'---\ndescription: Good role\n---\nInstructions')
    const opencode=await openCodeSources({target:{tool:'opencode'},root,version:'2.0.9'});assert.ok(opencode.roles.some(role=>role.key==='good'));assert.ok(opencode.diagnostics?.some(message=>message.includes('bad.md')))
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('Codex raw model reads retain diagnostics for an invalid MCP sibling and still reject invalid saves', {category:'unit',reason:'A real mixed config.toml keeps model bytes readable without relaxing the complete write validator or inventing a replacement file.'},async()=>{
  const root=await mkdtemp(join(tmpdir(),'codex-partial-model-'))
  try{
    const content='model="good"\n[mcp_servers.bad]\ncommand="tool"\nurl="https://example.invalid"\n'
    await writeFile(join(root,'config.toml'),content)
    const runtime={target:{tool:'codex' as const,id:'fixture'},root,version:'0.172.0'}
    const result=await mechanicalFiles({action:'agent.files.read',target:runtime.target,key:'user_config'},runtime,codexConfigurationSources)
    assert.equal(result.document!.content,content);assert.ok(result.document!.diagnostics?.length);assert.equal(result.document!.newFile,undefined)
    assert.throws(()=>validateCodexConfiguration(content),/不能同时/)
    await assert.rejects(mechanicalFiles({action:'agent.files.save',target:runtime.target,key:'user_config',content,expectedRevision:result.document!.revision},runtime,codexConfigurationSources,undefined,(_document,draft)=>validateCodexConfiguration(draft)),/不能同时/)
    assert.equal(await readFile(join(root,'config.toml'),'utf8'),content)
  }finally{await rm(root,{recursive:true,force:true})}
})

caseTest('iCode and Claude Code validators pass through unknown upstream fields, providers and MCP transports while keeping type and URL security guards', {
  category: 'unit',
  reason: 'Prevents closed field/provider/transport allowlists from breaking whenever iCode or Claude Code introduces new upstream configuration fields or transport types.',
}, async () => {
  const { validateProfile } = await import('../../../domain/agent-adapter-icode/src/client/configuration/validation.js')
  const { validateModel } = await import('@icode-teams/internal-agent-domain/chrys-model')
  const { validateClaudeMcpServerEntry } = await import('../../../domain/agent-adapter-claude-code/src/client/configuration-contract.js')

  validateProfile('model', { id: 'm1', name: 'Vertex', provider: 'vertex-ai', api_style: 'messages_v2', model_id: 'gemini-2.5', future_flag: { enabled: true } })
  validateModel({ id: 'm1', name: 'Vertex', provider: 'vertex-ai', api_style: 'messages_v2', model_id: 'gemini-2.5', future_flag: true })
  assert.throws(() => validateProfile('model', { id: 'm1', name: 'Bad', provider: '', model_id: 'x' }), /provider/)
  assert.throws(() => validateProfile('model', { id: 'm1', name: 'Bad', provider: 'vertex-ai', model_id: 'x', base_url: 'file:///etc/passwd' }), /HTTP or HTTPS/)
  assert.throws(() => validateModel({ id: 'm1', name: 'Bad', provider: '中文', model_id: 'x' }), /服务商/)

  validateProfile('agent', {
    name: 'Code',
    future_agent_option: 'keep',
    tools: {
      mcp: [
        { name: 'remote-sse', transport: 'sse', url: 'https://mcp.example.test/sse', headers: { Authorization: 'Bearer x' }, future_mcp_key: 1 },
        { name: 'remote-stream', transport: 'streamable-http', url: 'https://mcp.example.test/mcp' },
        { name: 'future-custom', transport: 'websocket-v2', url: 'https://mcp.example.test/ws', custom_option: true },
      ],
    },
  })
  assert.throws(() => validateProfile('agent', { name: 'Code', tools: { mcp: [{ name: 'bad', transport: '   ' }] } }), /transport/)
  assert.throws(() => validateProfile('agent', { name: 'Code', tools: { mcp: [{ name: 'bad', transport: 'websocket-v2', url: 'file:///tmp/x' }] } }), /HTTP or HTTPS/)

  validateClaudeMcpServerEntry('future-ws', { type: 'websocket-v2', url: 'https://mcp.example.test/ws', headers: { 'X-Token': '1' }, customField: true })
  assert.throws(() => validateClaudeMcpServerEntry('bad-type', { type: '' }), /type/)
  assert.throws(() => validateClaudeMcpServerEntry('bad-url', { type: 'websocket-v2', url: 'file:///tmp/x' }), /仅支持 http\/https 协议/)
})

caseTest('Codex reads only inventory entries under the linked user Skill root', { category: 'unit', reason: 'Uses an isolated home and an external directory with a sibling file and a nested directory link.' }, async context => {
  await isolateUserHome(context)
  const outside = await mkdtemp(join(tmpdir(), 'codex-shared-root-'))
  try {
    const alias = join(homedir(), '.agents'), skill = join(outside, 'skills', 'review')
    const kind = process.platform === 'win32' ? 'junction' : 'dir'
    await mkdir(skill, { recursive: true })
    await writeFile(join(skill, 'SKILL.md'), 'shared')
    await writeFile(join(outside, 'SKILL.md'), 'private')
    await symlink(outside, alias, kind)
    const read = (path: string) => codexSkillSources({ root: homedir(), nativeSkills: [{ name: 'review', path, enabled: true }] })
    for (const root of [alias, outside]) {
      assert.equal((await read(join(root, 'skills', 'review', 'SKILL.md'))).sources[0]!.full, 'shared')
      await assert.rejects(read(join(root, 'SKILL.md')), /outside/)
    }
    await symlink(skill, join(outside, 'skills', 'another'), kind)
    await assert.rejects(read(join(alias, 'skills', 'another', 'SKILL.md')), /outside/)
  } finally { await rm(outside, { recursive: true, force: true }) }
})
