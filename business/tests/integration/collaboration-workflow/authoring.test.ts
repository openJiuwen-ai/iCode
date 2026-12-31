// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { observeBrowserReads, launchTestBrowser, selectAntdOption } from '../../../../engineering/testing/browser.js'
import { testGate } from '../../../../engineering/testing/async.js'
import type { Request } from 'playwright'

import { fileURLToPath } from 'node:url'
import { packBuiltinSkill } from '../../../../engineering/release/build/builtin-skills.js'
import { skillDigest } from '../../../../framework/shared/plugin-validation/builtin-skills.js'
import { checkHostDispatch } from '../../../../framework/shared/plugin-validation/runtime-policy.js'
import { obtainBuiltinSkill } from '../../../domain/agent-resources/src/client/builtin-skills.js'
import { installBuiltinSkill } from '../../../domain/agent-adapter-icode/src/client/builtin-skill-install.js'
import type { PreparedBuiltinSkill } from '../../../../framework/shared/plugin-contracts/builtin-skills.js'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { authoringEditing, workflowAuthoringClient } from '../../../domain/collaboration-workflow/src/client/authoring.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { canonical, sha256 } from '../../../domain/collaboration-workflow/src/shared/source.js'
import type { WorkflowAuthoring, WorkflowAuthoringWorkResult } from '../../../domain/collaboration-workflow/contracts/authoring.js'
import { WorkLaunchCoordinator } from '../../../foundation/agent-execution/src/client/work-launch.js'
import { AgentAdapterRegistry } from '../../../foundation/agent-execution/contracts/adapter-registry.js'
import type { WorkLaunchCommand, WorkLaunchPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/work-launch'
import type { CallClientPlugin } from '../../../../framework/shared/plugin-contracts/calls.js'
const shots = mkdtempSync(join(tmpdir(), 'icode-authoring-shots-'))
after(() => rmSync(shots, { recursive: true, force: true }))
import { collaborationCommands, executeWorkflowCli } from '../../../domain/collaboration-workflow/src/client/cli.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerPluginCommands } from '../../../../framework/client/cli/src/plugin-commands.js'
import { pluginCliInventory, resolvePluginCliCommand } from '../../../../framework/client/plugins/src/cli-commands.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
for (const shared of [false, true]) caseTest(`${shared?'shared':'project'} workflow authoring enters the production work coordinator with exact identity, directory, Agent and immutable basis`, { category: 'unit', reason: 'Real WorkLaunchCoordinator persistence/preflight/start with controlled project and native adapter ports; no installed iCode execution is claimed.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'workflow-authoring-'))
  const businessUrl = 'https://teams.example/tenant-one', binding = { projectId: 'project-one', bindingId: 'binding-one', revision: 7, root }
  const owner = { adapterId: 'chrys', instanceId: 'selected-icode', environment: 'local' as const }, configuration = { role: 'builder', model: 'default' }
  const instance = { owner, name: 'iCode', selected: true, installation: { id: owner.instanceId, kind: 'cli', entry: '/selected/icode', target: '/selected/icode', configRoot: '/selected/config', version: '1.0.0', checkedAt: new Date().toISOString(), status: 'available' } }
  let subject = 'owner', managerCalls = 0, nativeStarts = 0, basisRecord: WorkflowAuthoring | undefined, reserveDigest: string | undefined
  let startedPlan: WorkLaunchPlan | undefined
  const identity = () => ({ contractVersion: 1 as const, subject, serviceBindingId: `sha256:${sha256(businessUrl)}` })
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8'), validation = validateSource(source)
  if (!validation.valid) throw new Error('fixture invalid')
  const artifact = await packBuiltinSkill(fileURLToPath(new URL('../../../../', import.meta.url)), 'teams-configuration', '1.0.0')
  const workflowManifest = JSON.parse(await readFile(new URL('../../../domain/collaboration-workflow/manifest.json', import.meta.url), 'utf8')).client
  const executionManifest = JSON.parse(await readFile(new URL('../../../foundation/agent-execution/manifest.json', import.meta.url), 'utf8')).client
  let selected = { artifact, sha256: skillDigest(JSON.stringify(artifact)) }
  const resourceDir = join(root, 'resource-cache'), configRoot = join(root, 'native-config')
  instance.installation.configRoot = configRoot
  await mkdir(configRoot)
  const guidance = { id: artifact.name, componentId: artifact.componentId }
  const contentSha256 = artifact.files.find(file => file.path === 'SKILL.md')!.sha256
  let builtinApplies = 0
  const directoryResult = () => ({ contractVersion: 1, subject, valid: true, root, binding, repositoryIdentity: 'repository-one', repositoryMatch: true, bindingState: 'unchanged' })
  const coordinator = new WorkLaunchCoordinator({ dataDir: root, businessUrl, resources: { skills: async () => [selected] }, launcher: { root, profile: 'source', commandPath: '/bound/teams', invocation: { command: '/bound/teams', args: [] } }, dispatch: { call: async (target, raw) => {
    if (target === 'collaboration-workflow') {
      checkHostDispatch(executionManifest, workflowManifest, raw)
      return workflowAuthoringClient(raw, call, { businessUrl }, guidance)
    }
    if (target === 'agent-resources') { assert.equal((raw as { action: string }).action, 'builtin.obtain'); return [await obtainBuiltinSkill(resourceDir, selected)] }
    assert.equal(target, 'project-management'); const c = raw as { action: string; projectId?: string }
    if (c.action === 'launch.authority') return { contractVersion: 1, subject }
    if (c.action === 'launch.project') return { contractVersion: 1, subject, project: { projectId: c.projectId }, permissions: { read: true } }
    return directoryResult()
  } } }, new AgentAdapterRegistry(['agent-adapter-icode']))
  const adapter: CallClientPlugin = async (target, raw) => {
    assert.equal(target, 'agent-adapter-icode')
    const v = raw as { action?: string; command: { action: string; plan: WorkLaunchPlan; skills?: PreparedBuiltinSkill[]; preparation?: { cwd: string; guidance?: { contentSha256: string } }; prompt?: string } }
    if (v.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: target, actions: ['work.capabilities', 'work.preflight', 'work.start', 'work.builtin.install'] }
    if (v.command.action === 'work.capabilities') return { status: 'supported' }
    if (v.command.action === 'work.builtin.install') { builtinApplies++; return Promise.all(v.command.skills!.map(source => installBuiltinSkill(resourceDir, configRoot, source))) }
    if (v.command.action === 'work.preflight') { startedPlan = v.command.plan; return { status: 'ready', requestSha256: sha256(canonical({ ...v.command.plan, configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) } })), configurationProof: { roleFingerprint: 'b'.repeat(64), modelFingerprint: 'c'.repeat(64) }, builtinSkills: (v.command.plan.builtinSkills ?? []).map(pin => ({ ...pin, discovery: 'verified', reading: 'unverified' })) } }
    if (v.command.action === 'work.bootstrap.create') {
      nativeStarts++
      assert.equal(v.command.preparation?.cwd, root)
      assert.equal(v.command.preparation?.guidance?.contentSha256, contentSha256)
      return { stage: 'created', sessionId: 'native-authoring-one' }
    }
    if (v.command.action === 'work.bootstrap.send') {
      assert.ok(v.command.prompt?.includes('补充并行验证'))
      return { stage: 'attention', sessionId: 'native-authoring-one', diagnostic: 'Controlled native port holds the first preparation; no OS session is claimed.' }
    }
    throw new Error('unexpected native effect')
  }
  const call: CallClientPlugin = async (target, raw) => {
    const c = raw as Record<string, any>
    if (target === 'account-access') {
      if (c.action === 'request-identity') return identity()
      assert.equal(c.action, 'invoke-bound'); assert.deepEqual(c.expectedIdentity, identity())
      const command = c.input
      if (command.action === 'authoring.reserve' || command.action === 'shared.authoring.reserve') {
        const digest = canonical(command)
        if (reserveDigest && reserveDigest !== digest) throw new Error('fixed request conflict')
        reserveDigest = digest
        basisRecord ??= { contractVersion: 1, projectId: command.projectId, teamId: command.teamId, requestId: command.requestId, createdBy: subject, createdAt: new Date().toISOString(), instruction: command.instruction, basis: command.basis, basisSha256: sha256(canonical(command.basis)), draft: null }
      }
      if (!basisRecord || basisRecord.createdBy !== subject) throw new Error('permission denied')
      return basisRecord
    }
    if (target === 'project-management') {
      if (c.action === 'project.access.resolve') return { contractVersion: 1, subject, projectId: c.projectId, teamId: 'team-one', businessOwnerId: shared?'environment-owner':'owner', access: 'member', rolesRevision: 0, roleIds: !shared && subject === 'owner' ? ['owner'] : ['member'], capabilities: !shared && subject === 'owner' ? ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'] : ['env.use', 'testcase.use', 'task.use'], permissions: { read: true, manage: !shared&&subject === 'owner' } }
      assert.deepEqual(c.expectedIdentity, identity())
      if (c.action === 'binding.list') return { contractVersion: 1, bindings: [binding], selection: { revision: 1, bindingId: binding.bindingId } }
      if (c.action === 'binding.resolve') { assert.equal(c.expectedRevision, 7); return directoryResult() }
    }
    if (target === 'agent-management') {
      managerCalls++
      if (c.action === 'work.instances') return { contractVersion: 1, instances: [{ ...instance, capability: { status: 'supported' } }] }
      if (c.action === 'work.defaults') return { contractVersion: 1, owner, configuration }
      return coordinator.call('collaboration-workflow', c as WorkLaunchCommand, [instance], adapter)
    }
    throw new Error(`unexpected authoring dependency ${target}`)
  }
  const scope = { projectId: 'project-one', teamId: 'team-one' }, requestId = 'fixed-authoring'
  const action=(name:string)=>shared?`shared.${name}`:name
  const prepare = { action: action('authoring.work.prepare'), ...scope, requestId, instruction: '补充并行验证', basis: { ...(shared?{kind:'shared'}:{}), source, manifest: validation.manifest, expectedRevision: 0 }, directory: { bindingId: binding.bindingId, expectedRevision: binding.revision }, owner, configuration }
  try {
    const result = await workflowAuthoringClient(prepare, call, { businessUrl }, guidance) as WorkflowAuthoringWorkResult
    assert.equal(result.receipt.preparation, 'ready'); assert.equal(result.receipt.launch, 'not-started'); assert.equal(nativeStarts, 0)
    assert.equal(builtinApplies, 0); await assert.rejects(readFile(join(configRoot, 'skills', artifact.name, 'SKILL.md')), { code: 'ENOENT' })
    assert.deepEqual(result.receipt.context.guidance[0], { componentId: artifact.componentId, kind: 'orchestration-guidance', id: artifact.name })
    assert.equal(result.receipt.directory?.root, root); assert.deepEqual(result.receipt.intent.owner, owner)
    assert.equal(result.receipt.context.basis[0].revision.value, result.authoring.basisSha256)
    const boundContext = await coordinator.entry({ componentId: 'collaboration-workflow', requestId })
    assert.deepEqual(boundContext.context, result.receipt.context, 'the formal native context reader reauthorizes through the installed manifest boundary')
    assert.throws(() => checkHostDispatch(executionManifest, workflowManifest, { action: 'shared.template.publish' }), /did not open/, 'authoring authorization must not expose mutation dispatch')
    assert.ok(result.receipt.context.details!.includes('teams-configuration'))
    assert.ok(result.receipt.context.details!.includes(`business workflow ${shared ? 'shared ' : ''}authoring read --project project-one --team team-one --request fixed-authoring --json`))
    assert.deepEqual(result.receipt.context.reads[0].values, { project: 'project-one', team: 'team-one', request: 'fixed-authoring' })
    assert.match(result.receipt.context.summary, /补充并行验证/); assert.match(result.receipt.context.summary, /编写协作模板草稿/); assert.doesNotMatch(result.receipt.context.summary, /request ID|CLI|等待用户|Load the installed/);
    assert.equal(result.receipt.context.reads[0].commandId, shared?'shared-authoring-read':'authoring-read'); assert.equal(result.receipt.context.returns[0].commandId, shared?'shared-draft-save':'draft-save'); assert.equal(result.receipt.intent.business.purpose,shared?'shared-workflow-authoring':'workflow-authoring')
    const start = { action: action('authoring.work.start'), ...scope, requestId }
    const unchangedCalls=managerCalls
    await assert.rejects(workflowAuthoringClient(start,call,{businessUrl:'https://other.example/tenant'},guidance),/identity changed/)
    assert.equal(managerCalls,unchangedCalls)
    const frozenSelection = selected
    selected = { artifact: { ...artifact, version: '1.0.1' }, sha256: '' }
    selected.sha256 = skillDigest(JSON.stringify(selected.artifact))
    await assert.rejects(workflowAuthoringClient(start, call, { businessUrl }, guidance), /Skill selection changed/)
    assert.equal(builtinApplies, 0, 'a stale request must fail before changing the selected native directory')
    await assert.rejects(readFile(join(configRoot, 'skills', artifact.name, 'SKILL.md')), { code: 'ENOENT' })
    selected = frozenSelection
    const launched = await workflowAuthoringClient(start, call, { businessUrl }, guidance) as WorkflowAuthoringWorkResult
    assert.equal(launched.receipt.launch, 'unknown'); assert.equal(launched.receipt.materials.read, 'unverified'); assert.equal(nativeStarts, 1)
    assert.equal(builtinApplies, 1); assert.equal(launched.receipt.builtinSkills?.[0]?.sha256, selected.sha256)
    assert.equal(launched.receipt.builtinSkills?.[0]?.reading, 'unverified'); assert.equal(skillDigest(await readFile(join(configRoot, 'skills', artifact.name, 'SKILL.md'))), contentSha256)
    assert.equal(startedPlan?.cwd, root); assert.equal(startedPlan?.cliCommand, '/bound/teams'); assert.deepEqual(JSON.parse(startedPlan!.invocationContext), { requestId, componentId: 'collaboration-workflow' })
    await workflowAuthoringClient(start, call, { businessUrl }, guidance); assert.equal(nativeStarts, 1, 'unknown start cannot launch a duplicate')
    await assert.rejects(workflowAuthoringClient({ ...prepare, basis: { ...prepare.basis, expectedRevision: 2 } }, call, { businessUrl }, guidance), /fixed request conflict/)
    const before = managerCalls; subject = 'other-member'
    await assert.rejects(workflowAuthoringClient(start, call, { businessUrl }, guidance), shared?/permission denied/:/business owner/)
    assert.equal(managerCalls, before); assert.equal(nativeStarts, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('registered authoring CLI returns exact source and stable draft operation to its owner without publishing', { category: 'unit', reason: 'Actual CLI registry parses fixed scope/revision/operation and routes the production workflow CLI; service persistence is covered by the PostgreSQL business flow.' }, async () => {
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const manifests: FeatureBundleManifest[] = [{ id: 'collaboration-workflow', version: '1.0.0', hostApi: '5', business: 'business.js', cliCommands: collaborationCommands }]
  const commands: any[] = [], registry = new CliRegistry()
  await registerPluginCommands(registry, async (path, input) => {
    if (path === '/api/cli/commands') return { commands: pluginCliInventory(manifests) }
    const routed = resolvePluginCliCommand(manifests, input)
    return { result: await executeWorkflowCli(routed.input.action, routed.input.values, { source: async () => ({ source, validation: validateSource(source) }), json: async () => ({}), call: async c => { commands.push(c); return { contractVersion: 1, draft: { revision: 1 } } } }) }
  })
  const args = ['business', 'workflow', 'draft', 'save', '--project', 'project-one', '--team', 'team-one', '--request', 'fixed-authoring', '--source-file', '/selected/draft.ts', '--operation-id', 'draft-one', '--expected-revision', '0', '--json']
  assert.equal((await registry.run(args, 'teams')).exitCode, 0)
  assert.equal(commands[0].action, 'draft.save'); assert.equal(commands[0].operationId, 'draft-one'); assert.equal(commands[0].requestId, 'fixed-authoring'); assert.equal(commands[0].source, source); assert.equal(commands[0].expectedDraftRevision, 0)
  await assert.rejects(registry.run([...args, '--actor', 'owner'], 'teams'), /unknown option/)
  assert.equal(commands.length, 1)
  assert.equal((await registry.run(['business', 'workflow', 'authoring', 'read', '--project', 'project-one', '--team', 'team-one', '--request', 'fixed-authoring', '--json'], 'teams')).exitCode, 0)
  assert.equal(commands[1].action, 'authoring.read')
})

caseTest('authoring read editing commands execute the exact current draft through registered CLI metadata', { category: 'unit', reason: 'A client-owned edit plan must use installed paths and the current draft revision, not reconstruct a parent command or reuse the immutable basis revision.' }, async () => {
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8'), validation = validateSource(source)
  if (!validation.valid) throw new Error('invalid fixture')
  const record: WorkflowAuthoring = { contractVersion: 1, projectId: 'project-one', teamId: 'team-one', requestId: 'fixed-authoring', createdBy: 'owner', createdAt: new Date().toISOString(), instruction: 'Edit the current draft', basis: { source, manifest: validation.manifest, expectedRevision: 9 }, basisSha256: 'a'.repeat(64), draft: { revision: 2, source, manifest: validation.manifest, operationId: 'previous-save', savedAt: new Date().toISOString() } }
  for (const shared of [false, true]) {
  const selected = shared ? { ...record, basis: { ...record.basis, kind: 'shared' as const } } : record
  const editing = authoringEditing(selected), registry = new CliRegistry(), calls: unknown[] = []
  const manifests: FeatureBundleManifest[] = [{ id: 'collaboration-workflow', version: '1.0.0', hostApi: '5', business: 'business.js', cliCommands: collaborationCommands }]
  await registerPluginCommands(registry, async (path, input) => {
    if (path === '/api/cli/commands') return { commands: pluginCliInventory(manifests) }
    const routed = resolvePluginCliCommand(manifests, input)
    return { result: await executeWorkflowCli(routed.input.action, routed.input.values, { source: async () => ({ source, validation }), json: async () => { throw new Error('unexpected file') }, call: async command => { calls.push(command); return { contractVersion: 1, requestId: record.requestId, replayed: false, draft: { revision: 3, operationId: 'save-once', source, manifest: validation.manifest, savedAt: '2026-11-07T00:00:00.000Z' } } } }) }
  })
  assert.equal((await registry.run(editing.validate.argv, 'teams')).exitCode, 0)
  assert.deepEqual(calls, [], 'validation does not publish or save')
  await assert.rejects(registry.run(editing.save.argv, 'teams'), /missing required parameter: operation-id/)
  assert.equal((await registry.run([...editing.save.argv, '--operation-id', 'save-once'], 'teams')).exitCode, 0)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { action: shared ? 'shared.draft.save' : 'draft.save', projectId: record.projectId, teamId: record.teamId, requestId: record.requestId, expectedDraftRevision: 2, operationId: 'save-once', source, manifest: validation.manifest })
  }
})

caseTest('live workflow canvas prepares and starts iCode, recovers the same request, and requires explicit returned-draft review', { category: 'unit', reason: 'Chromium drives the production template UI and bound actions against controlled replies; native execution and server authorization are verified separately.', timeout: 30000 }, async () => {
  const { build } = await import('esbuild')
  const { workflowSource, definitionOf } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const directory = await mkdtemp(join(tmpdir(), 'workflow-authoring-browser-')), file = join(directory, 'ui.js')
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: `sha256:${'a'.repeat(64)}` }
  const input = { schema: 'project-workflow-library-v1', projectId: 'project-one', teamId: 'team-one', actor: { id: 'owner', name: 'Owner' }, access: 'owner', purpose: 'manage', requestIdentity: identity }
  let authoring: WorkflowAuthoring | undefined, work: any, starts = 0, startAttempts = 0
  const calls: Record<string, any>[] = [], browser = await launchTestBrowser()
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const input=${JSON.stringify(input)};const context={contributionId:'workflow-test',regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:()=>{}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 1100 } }); page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43219/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON() as Record<string, any>; calls.push(c)
        assert.deepEqual(JSON.parse(route.request().headers()['x-icode-expected-identity']), identity)
        let result: unknown
        if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: input.projectId, teamId: input.teamId, subject: 'owner', businessOwnerId: 'owner', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true } }
        else if (c.action === 'assistant.session.options') result = { title: '模板配置', canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode', roleName: 'builder', modelName: 'default' } }
        else if (c.action === 'assistant.session.list') { assert.deepEqual(c.target, { scene: 'project-template', projectId: input.projectId, teamId: input.teamId, templateId: authoring?.basis.manifest.id ?? c.target.templateId }); assert.equal(c.offset, 0); result = { sessions: work ? [work] : [], hasMore: false } }
        else if (c.action === 'template.list') result = { contractVersion: 1, templates: [] }
        else if (c.action === 'authoring.list') result = { contractVersion: 1, requests: authoring ? [{ requestId: authoring.requestId, createdAt: authoring.createdAt, instruction: authoring.instruction, draftRevision: authoring.draft?.revision ?? 0 }] : [] }
        else if (c.action === 'authoring.work.options') result = { directory: { bindingId: 'binding-one', expectedRevision: 7 }, root: '/fixed/project', instance: { owner: { adapterId: 'chrys', instanceId: 'selected-icode', environment: 'local' }, name: 'iCode' }, configuration: { role: 'builder', model: 'default' } }
        else if (c.action === 'definition.validate') result = validateSource(c.source)
        else if (c.action === 'assistant.session.prepare') {
          const basis = authoring?.basis ?? c.initial.basis
          assert.deepEqual(c.target, { scene: 'project-template', projectId: input.projectId, teamId: input.teamId, templateId: basis.manifest.id })
          if (authoring) assert.equal(c.requestId, authoring.requestId)
          authoring ??= { contractVersion: 1, projectId: input.projectId, teamId: input.teamId, requestId: c.requestId, createdBy: 'owner', createdAt: new Date().toISOString(), instruction: '创建包含并行验证及人工成果确认的模板', basis, basisSha256: sha256(canonical(basis)), draft: null }
          work ??= { requestId: c.requestId, title: basis.manifest.title, createdAt: authoring.createdAt, preparation: 'prepared', context: 'not-loaded', start: 'not-started', opened: false }
          result = work
        } else if (c.action === 'assistant.session.start') {
          assert.equal(c.requestId, authoring!.requestId)
          startAttempts++
          if (startAttempts === 1) { await route.fulfill({ status: 400, json: { error: '启动前鉴权检查失败，尚未创建会话' } }); return }
          if (work.start === 'not-started') starts++
          work.start = 'unknown'; work.context = 'unknown'; result = work
        }
        else if (c.action === 'assistant.session.get') { assert.equal(c.requestId, authoring!.requestId); result = work }
        else if (c.action === 'assistant.configuration.draft.get') { assert.equal(c.requestId, authoring!.requestId); result = { contractVersion: 1, requestId: c.requestId, basis: authoring!.basis, draft: authoring!.draft, canApply: true } }
        else if (c.action === 'authoring.get') result = authoring
        else throw new Error(`Unexpected browser workflow action: ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().endsWith('/ui.js')) await route.fulfill({ contentType: 'text/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43219/')
    await page.getByRole('button', { name: '新建模板', exact: true }).click()
    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    await page.getByRole('button', { name: '新建会话', exact: true }).click()
    await page.getByText('启动前鉴权检查失败，尚未创建会话', { exact: true }).waitFor()
    assert.equal(starts, 0)
    assert.equal(calls.filter(c => c.action === 'assistant.session.prepare').length, 1)
    await page.getByRole('button').filter({ hasText: /^刷新启动状态$/ }).click()
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some(button => button.textContent === '刷新启动状态' && !button.disabled))
    await page.getByRole('button').filter({ hasText: /^继续创建$/ }).click()
    await page.getByText('待确认状态', { exact: true }).first().waitFor()
    assert.equal(startAttempts, 2)
    assert.equal(new Set(calls.filter(c => c.action === 'assistant.session.start').map(c => c.requestId)).size, 1, 'a confirmed preflight rejection retries the original request')
    await page.getByRole('button').filter({ hasText: /^刷新启动状态$/ }).click()
    assert.equal(starts, 1); await page.screenshot({ path: join(directory, 'workflow-authoring-start.png') })
    const requestId = authoring!.requestId
    await page.getByRole('button', { name: /^恢复草稿 / }).first().waitFor()
    await page.reload()
    await page.getByRole('button', { name: /^恢复草稿 / }).first().click()
    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    await page.getByRole('button').filter({ hasText: /^刷新启动状态$/ }).click()
    await page.getByText('待确认状态', { exact: true }).first().waitFor()
    assert.equal(starts, 1); assert.ok(calls.filter(c => c.action === 'assistant.session.prepare').every(c => c.requestId === requestId))
    const definition = definitionOf(authoring!.basis.manifest); definition.title = 'iCode 返回待审阅模板'
    const returnedSource = workflowSource(definition) + '\n// Original authoring source\n', returned = validateSource(returnedSource); if (!returned.valid) throw new Error('returned fixture invalid')
    authoring!.draft = { revision: 1, source: returnedSource, manifest: returned.manifest, operationId: 'return-one', savedAt: new Date().toISOString() }
    await page.getByRole('button', { name: '读取返回草稿', exact: true }).click()
    await page.getByRole('button', { name: '载入画布审阅', exact: true }).click()
    await page.getByRole('heading', { name: 'iCode 返回待审阅模板', exact: true }).waitFor()
    assert.equal(calls.filter(c => c.action === 'template.publish').length, 0)
    assert.equal(calls.filter(c => c.action === 'task.create').length, 0)
    assert.equal(await page.getByRole('button', { name: '创建共享模板', exact: true }).count(), 1)
    await page.getByRole('button', { name: '恢复草稿 iCode 返回待审阅模板', exact: true }).waitFor(); await page.reload()
    await page.getByRole('button', { name: '恢复草稿 iCode 返回待审阅模板', exact: true }).click()
    const revalidate = page.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'definition.validate')
    await page.getByRole('button', { name: '检查定义', exact: true }).click(); await revalidate
    assert.equal(calls.filter(c => c.action === 'definition.validate').at(-1)?.source, returnedSource)
    await page.screenshot({ path: join(directory, 'workflow-authoring-canvas.png'), fullPage: true })
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

caseTest('shared template assistant reviews exact returned source, preserves fixed versions and withdraws stale page actions', {category:'unit',reason:'Chromium uses the production shared canvas, public UI state runtime and shared assistant region with controlled service/native responses; PostgreSQL persistence and adoption are exercised in the business flow.',timeout:45000},async()=>{
  const {build}=await import('esbuild')
  const {initialTaskTemplates}=await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const {definitionOf,copyBuiltinWorkflow,workflowSource}=await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const directory=await mkdtemp(join(tmpdir(),'shared-authoring-browser-')),file=join(directory,'ui.js'),browser=await launchTestBrowser()
  const definition=copyBuiltinWorkflow(definitionOf(initialTaskTemplates[1].manifest),'shared-visual-template'),source=workflowSource(definition),validation=validateSource(source)
  if(!validation.valid)throw new Error('invalid shared canvas fixture')
  let fixed:any={contractVersion:1,template:{id:definition.id,version:'1.0.0'},revision:1,ownerId:'owner',source,manifest:validation.manifest,publishedAt:'now'},authoring:WorkflowAuthoring|undefined,work:any,configuration:any,starts=0
  const identity={contractVersion:1,subject:'owner',serviceBindingId:'sha256:'+'a'.repeat(64)},calls:any[]=[]
  let releasePrepare:(()=>void)|undefined,releaseStart:(()=>void)|undefined
  let holdRead=false,releaseRead:(()=>void)|undefined,receiptFailure=false,projectMember=true
  const input={teamId:'',canManage:true,canCreate:true,requestIdentity:identity,projects:[{id:'project-one',teamId:'team-one',name:'执行环境',canManage:false}]}
  try{
    await build({stdin:{contents:`import {mountSharedWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';import {mountAssistantSharedAuthoring} from './business/domain/collaboration-workflow/src/client/ui/assistant-shared-authoring.tsx';import {workflowAssistant} from './business/domain/collaboration-workflow/src/client/ui/assistant-page.ts';import {workflowAssistantPage} from './packages/internal-collab-ui/src/assistant-pages.ts';import {accountIdentityState} from './business/foundation/account-access/src/contract.ts';import {UiStateRuntime} from './framework/client/ui/src/ui-state-runtime.ts';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const runtime=new UiStateRuntime(),account=runtime.prepare('account-access',{provides:[accountIdentityState],consumes:[]}),identity=${JSON.stringify(identity)};account.provide(accountIdentityState).publish({identity,identityRevision:'one'});runtime.activate(account);const lease=runtime.prepare('collaboration-workflow',{provides:[workflowAssistantPage],consumes:[accountIdentityState]});workflowAssistant.install({state:lease.access,signal:lease.controller.signal,provide:lease.provide.bind(lease)});runtime.activate(lease);const consumer=runtime.prepare('test-assistant',{provides:[],consumes:[accountIdentityState,workflowAssistantPage]});runtime.activate(consumer);const controller=new AbortController(),context={contributionId:'shared-authoring-test',regionInput:${JSON.stringify(input)},state:lease.access,route:{hash:location.hash},signal:controller.signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:value=>{window.dirty=value},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};window.disposePage=mountSharedWorkflowLibrary(document.getElementById('app'),context);window.readPage=()=>consumer.access.read(workflowAssistantPage);window.requestPage=(type,value,objectKey)=>consumer.access.request(workflowAssistantPage,{type,value,objectKey:objectKey??window.readPage().value.object.key});let dispose;window.closeAssistant=()=>{dispose?.();dispose=undefined};window.openFixedAssistant=(object,view,query='',refresh=0)=>{window.closeAssistant();dispose=mountAssistantSharedAuthoring(document.getElementById('assistant'),{...context,state:undefined,regionInput:{schema:'teams-assistant-view-v1',requestIdentity:identity,object,view,query,mine:true,refresh},emitIntent:window.closeAssistant})};window.openAssistant=view=>{const object=window.readPage().value.object;window.closeAssistant();dispose=mountAssistantSharedAuthoring(document.getElementById('assistant'),{...context,state:consumer.access,regionInput:{schema:'teams-assistant-view-v1',requestIdentity:identity,object,view,query:'',mine:true},emitIntent:window.closeAssistant})};`,resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'browser',format:'iife',outfile:file,logLevel:'silent'})
    const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:43239/**',async route=>{
      if(route.request().method()==='POST'){
        const c=route.request().postDataJSON();calls.push(c);let result:unknown
        assert.deepEqual(JSON.parse(route.request().headers()['x-icode-expected-identity']),identity)
        if(c.action==='project.list')result={contractVersion:1,projects:[{contractVersion:1,subject:'owner',project:{projectId:'project-one',teamId:'team-one',name:'执行环境'},permissions:{read:true,write:false}}]}
        else if(c.action==='assistant.session.options')result={title:'共享模板配置',canLaunch:true,canModify:true,environment:{available:true,instanceName:'iCode'}}
        else if(c.action==='assistant.session.list'){assert.deepEqual(c.target,{scene:'shared-template',templateId:c.target.templateId});assert.equal(c.offset,0);result={sessions:configuration&&authoring?.basis.manifest.id===c.target.templateId?[configuration]:[],hasMore:false}}
        else if(c.action==='project.access.resolve')result={contractVersion:1,subject:'owner',projectId:c.projectId,teamId:'team-one',access:projectMember?'member':'public',rolesRevision:0,roleIds:projectMember?['member']:[],capabilities:projectMember?['env.use','testcase.use','task.use']:[],permissions:{read:true,manage:false}}
        else if(c.action==='shared.template.list')result={contractVersion:1,templates:[{template:fixed.template,revision:fixed.revision,seriesRevision:fixed.revision,title:fixed.manifest.title,ownerId:fixed.ownerId,manifestSha256:fixed.manifest.manifestSha256}]}
        else if(c.action==='shared.template.read')result=fixed
        else if(c.action==='definition.validate')result=validateSource(c.source,c.manifest)
        else if(c.action==='shared.authoring.list')result={contractVersion:1,requests:authoring?[{requestId:authoring.requestId,createdAt:authoring.createdAt,instruction:authoring.instruction,draftRevision:authoring.draft?.revision??0}]:[]}
        else if(c.action==='assistant.session.prepare'){
          if (!authoring) await new Promise<void>(resolve=>{releasePrepare=resolve})
          const previous=authoring?.basis.manifest.id===c.target.templateId?authoring:undefined,basis=c.initial?.basis??previous?.basis
          assert.ok(basis);assert.deepEqual(c.target,{scene:'shared-template',templateId:basis.manifest.id})
          if(previous){assert.equal(c.requestId,previous.requestId);assert.deepEqual(basis,previous.basis)}
          else{authoring={contractVersion:1,projectId:'project-one',teamId:'team-one',requestId:c.requestId,createdBy:'owner',createdAt:new Date().toISOString(),instruction:basis.expectedRevision===0?'创建共享模板':'保留原节点，优化模板标题',basis,basisSha256:sha256(canonical(basis)),draft:null};configuration={requestId:c.requestId,title:basis.manifest.title,createdAt:authoring.createdAt,preparation:basis.expectedRevision===0?'preparing':'prepared',context:'not-loaded',start:'not-started',opened:false,...(basis.expectedRevision===0?{diagnostic:'受控准备尚未完成'}:{})}}
          result=configuration
        }
        else if(c.action==='assistant.session.start'){await new Promise<void>(resolve=>{releaseStart=resolve});assert.equal(c.requestId,authoring!.requestId);if(configuration.start==='not-started')starts++;configuration.start='unknown';configuration.context='unknown';result=configuration}
        else if(c.action==='assistant.session.get'){assert.equal(c.requestId,authoring!.requestId);result=configuration}
        else if(c.action==='assistant.configuration.draft.get'){assert.equal(c.requestId,authoring!.requestId);assert.deepEqual(c.target,{scene:'shared-template',templateId:authoring!.basis.manifest.id});if(holdRead)await new Promise<void>(resolve=>{releaseRead=resolve});result={contractVersion:1,requestId:c.requestId,basis:authoring!.basis,draft:authoring!.draft,canApply:true}}
        else if(c.action==='shared.authoring.get')result=authoring
        else if(c.action==='shared.authoring.read'){if(holdRead)await new Promise<void>(resolve=>{releaseRead=resolve});result={authoring}}
        else if(c.action==='shared.authoring.work.get'||c.action==='shared.authoring.work.reconcile'){if(receiptFailure){await route.fulfill({status:404,json:{error:'本机未保存该启动回执'}});return}result=work}
        else if(c.action==='shared.template.publish'){fixed={contractVersion:1,template:c.template,revision:fixed.revision+1,ownerId:'owner',source:c.source,manifest:c.manifest,publishedAt:'now'};result=fixed}
        else throw new Error(`unexpected shared canvas action ${c.action}`)
        await route.fulfill({json:{result}});return
      }
      if(route.request().url().endsWith('/ui.js'))await route.fulfill({contentType:'application/javascript',body:await readFile(file)})
      else await route.fulfill({contentType:'text/html',body:'<div id="app"></div><div id="assistant"></div><script src="/ui.js"></script>'})
    })
    await page.goto('http://127.0.0.1:43239/#extension/team-collaboration/task-configuration-center')
    await page.getByRole('button',{name:'通过 iCode 调整',exact:true}).waitFor()
    assert.equal(calls.filter(c=>c.action.includes('authoring')).length,0)
    await page.evaluate(()=>(window as any).openAssistant('records'))
    await page.getByRole('button',{name:'原项目生成记录',exact:true}).click()
    const history=page.getByRole('region',{name:'模板生成记录'})
    await selectAntdOption(page, history.getByLabel('模板运行项目'), '执行环境');await history.getByText('暂无生成请求',{exact:true}).waitFor();assert.equal(await page.getByRole('dialog').count(),0);assert.equal(calls.filter(c=>c.action==='definition.validate').length,0)
    assert.equal(calls.filter(c=>c.action==='shared.authoring.work.options'||c.action==='shared.authoring.work.prepare'||c.action==='shared.authoring.work.start').length,0)
    await page.evaluate(()=>(window as any).closeAssistant());await history.waitFor({state:'hidden'})
    await page.evaluate(()=>(window as any).openAssistant('launch'))
    const dialog=page.getByRole('dialog')
    await dialog.getByRole('button',{name:'新建会话',exact:true}).click()
    await dialog.getByRole('status').filter({hasText:'正在准备配置会话'}).waitFor()
    assert.equal(await dialog.getByRole('button',{name:'继续创建',exact:true}).count(),0)
    assert.equal(await dialog.getByRole('button',{name:'读取返回草稿',exact:true}).count(),0)
    assert.ok(releasePrepare); releasePrepare()
    await dialog.getByRole('status').filter({hasText:'准备完成，正在启动 iCode'}).waitFor()
    await dialog.getByText('准备完成',{exact:true}).waitFor()
    assert.equal(await dialog.getByRole('button',{name:'读取返回草稿',exact:true}).count(),0)
    await dialog.getByRole('button',{name:'刷新启动状态',exact:true}).click()
    assert.ok(releaseStart); releaseStart()
    await dialog.getByText('待确认状态',{exact:true}).first().waitFor()
    assert.equal(starts,1);assert.equal((authoring!.basis as any).kind,'shared');assert.equal(authoring!.basis.template?.version,'1.0.0');assert.equal(authoring!.basis.expectedRevision,1)
    const requestId=authoring!.requestId
    await dialog.getByRole('button',{name:'Close'}).click();await dialog.waitFor({state:'hidden'})
    await page.evaluate(()=>(window as any).openAssistant('launch'));await dialog.getByRole('button',{name:'刷新启动状态',exact:true}).click();await dialog.getByText('待确认状态',{exact:true}).first().waitFor();assert.equal(starts,1);assert.equal(authoring!.requestId,requestId)
    assert.ok(calls.filter(c=>c.action==='assistant.session.prepare').every(c=>c.requestId===requestId))
    definition.title='共享 iCode 返回待审模板';const returnedSource=workflowSource(definition)+'\n// exact shared authoring source\n',returned=validateSource(returnedSource);if(!returned.valid)throw new Error('invalid returned canvas fixture')
    authoring!.draft={revision:1,source:returnedSource,manifest:returned.manifest,operationId:'returned-one',savedAt:new Date().toISOString()}
    await dialog.getByRole('button',{name:'读取返回草稿',exact:true}).click();await dialog.getByRole('button',{name:'载入画布审阅',exact:true}).click();await dialog.waitFor({state:'hidden'});await page.getByRole('heading',{name:definition.title,exact:true}).waitFor()
    assert.equal(calls.filter(c=>c.action==='shared.template.publish'||c.action==='template.publish'||c.action==='task.create').length,0);assert.equal(await page.evaluate(()=>(window as any).dirty),false)
    await page.reload();await page.getByRole('button',{name:`恢复草稿 · ${definition.title}`,exact:true}).click();await page.getByRole('heading',{name:definition.title,exact:true}).waitFor()
    await page.getByRole('button',{name:'发布版本',exact:true}).click();await page.getByRole('dialog',{name:'发布任务模板'}).getByRole('button',{name:/^发\s*布$/}).click();await page.getByRole('dialog',{name:'发布任务模板'}).waitFor({state:'hidden'})
    assert.equal(fixed.source,returnedSource);assert.equal(fixed.template.version,'1.0.1');assert.equal(fixed.revision,2);assert.equal(calls.filter(c=>c.action==='template.publish'||c.action==='task.create').length,0)
    await page.screenshot({path:join(shots,'icode-shared-template-authoring-reviewed.png'),fullPage:true,animations:'disabled'})
    await page.getByRole('button',{name:'新建任务模板',exact:true}).click();await page.getByRole('button',{name:'通过 iCode 调整',exact:true}).click()
    await dialog.getByRole('button',{name:'新建会话',exact:true}).click();await dialog.getByRole('alert').filter({hasText:'受控准备尚未完成'}).waitFor()
    assert.equal(authoring!.basis.expectedRevision,0);assert.equal(authoring!.basis.template,undefined);assert.equal((authoring!.basis as any).kind,'shared');assert.equal(starts,1)
    await dialog.getByRole('button',{name:'Close'}).click();await dialog.waitFor({state:'hidden'})
    const newDefinition=definitionOf(authoring!.basis.manifest);newDefinition.title='异步返回不应覆盖';const lateSource=workflowSource(newDefinition),lateValidation=validateSource(lateSource);if(!lateValidation.valid)throw new Error('invalid late source')
    authoring!.draft={revision:1,source:lateSource,manifest:lateValidation.manifest,operationId:'late-return',savedAt:new Date().toISOString()}
    const lateValue={configuration:true as const,target:{scene:'shared-template' as const,templateId:authoring!.basis.manifest.id},requestId:authoring!.requestId,draftRevision:1,operationId:'late-return'}
    holdRead=true;const reading=page.waitForRequest(request=>request.method()==='POST'&&request.postDataJSON().action==='assistant.configuration.draft.get')
    await page.evaluate(value=>{(window as any).late=(window as any).requestPage('authoring.apply',value).then(()=> 'accepted',(error:unknown)=>String(error))},lateValue);await reading
    await page.getByRole('button',{name:'节点 任务分析',exact:true}).click();await page.getByLabel('作业要求',{exact:true}).fill('用户后来修改的要求')
    releaseRead!();holdRead=false;const changed=await page.evaluate(()=>(window as any).late);assert.match(changed,/画布已变化|画布依据或返回稿已变化/);assert.equal(await page.getByLabel('作业要求',{exact:true}).inputValue(),'用户后来修改的要求')
    holdRead=true;const leaving=page.waitForRequest(request=>request.method()==='POST'&&request.postDataJSON().action==='assistant.configuration.draft.get')
    await page.evaluate(value=>{(window as any).late=(window as any).requestPage('authoring.apply',value).then(()=> 'accepted',(error:unknown)=>String(error))},lateValue);await leaving
    const fixedObject=await page.evaluate(()=>(window as any).readPage().value.object),oldKey=fixedObject.key
    await page.evaluate(()=>(window as any).disposePage());releaseRead!();holdRead=false;assert.match(await page.evaluate(()=>(window as any).late),/AbortError|aborted/)
    const withdrawn=await page.evaluate(async({oldKey,requestId})=>{try{await (window as any).requestPage('authoring.apply',{projectId:'project-one',teamId:'team-one',requestId,draftRevision:1,operationId:'returned-one'},oldKey);return 'accepted'}catch(error){return String(error)}},{oldKey,requestId})
    assert.match(withdrawn,/原页面处理对象已离开|原处理对象已不可用/)
    work={authoring,receipt:{requestId:authoring!.requestId,launch:'not-started'}}
    const beforeViewing=calls.length
    await page.setViewportSize({width:440,height:900})
    await page.evaluate(object=>(window as any).openFixedAssistant(object,'records'),fixedObject)
    await page.getByRole('button',{name:'原项目生成记录',exact:true}).click()
    await selectAntdOption(page, '模板运行项目', '执行环境')
    const records=page.getByRole('region',{name:'模板生成记录'});await records.getByRole('button',{name:/创建共享模板/}).click();await records.getByText('返回草稿 v1 · 异步返回不应覆盖',{exact:true}).waitFor();await records.getByText('未启动',{exact:true}).waitFor()
    assert.equal(await page.getByRole('dialog').count(),0);assert.equal(await records.getByRole('button',{name:'载入画布审阅',exact:true}).count(),0)
    receiptFailure=true;await records.getByRole('button',{name:'刷新记录',exact:true}).click();await records.getByRole('alert').filter({hasText:'本机未保存该启动回执'}).waitFor();assert.equal(await records.getByText('未启动',{exact:true}).count(),0)
    receiptFailure=false;work.receipt.launch='confirmed';work.receipt.native={adapterId:'chrys',instanceId:'selected-icode',environment:'local',sessionId:'native-session-confirmed',cwd:'/isolated/project'}
    await page.evaluate(object=>(window as any).openFixedAssistant(object,'sessions','',1),fixedObject)
    await page.getByRole('button',{name:'原项目生成记录',exact:true}).click()
    const sessions=page.getByRole('region',{name:'模板生成会话'});await sessions.getByText('已观察到原生会话',{exact:true}).waitFor();assert.equal(await sessions.getByText('native-session-confirmed',{exact:true}).isVisible(),false);await sessions.getByRole('button',{name:/引用信息/}).click();await sessions.getByText('native-session-confirmed',{exact:true}).waitFor();assert.equal(await page.getByText('运行中',{exact:true}).count(),0)
    await page.screenshot({path:join(shots,'icode-shared-authoring-inline-history.png'),fullPage:true,animations:'disabled'})
    await page.evaluate(object=>(window as any).openFixedAssistant(object,'sessions','没有匹配',2),fixedObject);await page.getByRole('button',{name:'原项目生成记录',exact:true}).click();await page.getByText('没有匹配的生成请求',{exact:true}).waitFor()
    projectMember=false;const beforeDenied=calls.length;await page.evaluate(object=>(window as any).openFixedAssistant(object,'records','',3),fixedObject);await page.getByRole('button',{name:'原项目生成记录',exact:true}).click();await page.getByRole('alert').filter({hasText:'读取生成请求需要运行项目的当前成员权限'}).waitFor();assert.equal(calls.slice(beforeDenied).some(c=>c.action==='shared.authoring.list'),false)
    assert.equal(calls.slice(beforeViewing).some(c=>c.action==='definition.validate'||c.action==='shared.authoring.work.options'||c.action==='shared.authoring.work.prepare'||c.action==='shared.authoring.reserve'||c.action==='shared.authoring.work.start'||['assistant.session.prepare','assistant.session.start','assistant.session.resume'].includes(c.action)||c.action.startsWith('sessions.')),false);assert.equal(starts,1)
    assert.equal(await page.evaluate(()=>(window as any).renderError),undefined)
  }finally{await browser.close();await rm(directory,{recursive:true,force:true})}
})

caseTest('project and shared assistant template details keep opaque references behind explicit disclosure', { category: 'unit', reason: 'Production readonly providers in Chromium use controlled Owner facts; verifies self attribution, readable time, exact request/author/native references after disclosure, and that browsing never prepares or starts work.', timeout: 35000 }, async () => {
  const { build } = await import('esbuild')
  const directory = await mkdtemp(join(tmpdir(), 'assistant-template-references-')), file = join(directory, 'ui.js')
  const author = 'c5ee9d0f-d1fd-4cc2-9750-952fabd3057a', requestId = '3713196f-4541-4dd2-9f16-8eae2480c074', nativeId = 'bc9cc6fb-5716-460f-9770-b5fc440e2a16'
  const identity = { contractVersion: 1, subject: author, serviceBindingId: `sha256:${'a'.repeat(64)}` }, createdAt = '2026-11-07T00:00:00Z'
  const authoring = { contractVersion: 1, requestId, projectId: 'project', teamId: 'team', createdBy: author, createdAt, instruction: '审阅既有模板处理要求', basis: { kind: 'shared', manifest: { id: 'template' }, template: { id: 'template', version: '1.0.0' } }, draft: null }
  const receipt = { contractVersion: 1, requestId, launch: 'confirmed', native: { sessionId: nativeId } }
  const calls: string[] = [], errors: string[] = [], browser = await launchTestBrowser()
  try {
    await build({ stdin: { contents: `import {mountAssistantWorkflow} from './business/domain/collaboration-workflow/src/client/ui/assistant-workflow.tsx';import {mountAssistantSharedAuthoring} from './business/domain/collaboration-workflow/src/client/ui/assistant-shared-authoring.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);let stop;window.show=(kind,view)=>{stop?.();const region=kind==='shared'?'assistant.shared-authoring':'assistant.workflow';const context={contributionId:'template-reference-test',signal:new AbortController().signal,regionInput:{schema:'teams-assistant-view-v1',requestIdentity:${JSON.stringify(identity)},object:{key:'template',title:'任务模板',kind:'template',region,input:{projectId:'project',teamId:'team',templateId:'template'},access:{view:true,modify:true,launch:true,sessions:true,records:true}},view,query:'',mine:true},appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)}};stop=(kind==='shared'?mountAssistantSharedAuthoring:mountAssistantWorkflow)(document.getElementById('app'),context)};window.show('project','records');`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, format: 'iife', platform: 'browser', outfile: file, logLevel: 'silent', define: { 'process.env.NODE_ENV': '"production"' } })
    const page = await browser.newPage({ viewport: { width: 900, height: 900 } }); page.setDefaultTimeout(6000); page.on('pageerror', error => errors.push(error.message))
    await page.route('http://127.0.0.1:43220/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON(); calls.push(c.action)
        assert.deepEqual(JSON.parse(route.request().headers()['x-icode-expected-identity']), identity)
        let result: unknown
        if (c.action === 'project.list') result = { contractVersion: 1, projects: [{ contractVersion: 1, subject: author, project: { projectId: 'project', teamId: 'team', name: '执行项目' }, permissions: { read: true } }] }
        else if (c.action === 'assistant.session.list') {
          assert.deepEqual(c.target, c.target.scene === 'shared-template' ? { scene: 'shared-template', templateId: 'template' } : { scene: 'project-template', projectId: 'project', teamId: 'team', templateId: 'template' })
          assert.equal(c.offset, 0); result = { sessions: [], hasMore: false }
        }
        else if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: 'project', teamId: 'team', subject: author, access: 'member', rolesRevision: 0, roleIds: ['member'], capabilities: ['env.use', 'testcase.use', 'task.use'], permissions: { read: true } }
        else if (c.action === 'authoring.list' || c.action === 'shared.authoring.list') result = { contractVersion: 1, requests: [{ requestId, createdAt, instruction: authoring.instruction, draftRevision: 0 }] }
        else if (c.action === 'authoring.get') result = authoring
        else if (c.action === 'shared.authoring.read') result = { authoring }
        else if (c.action === 'authoring.work.get' || c.action === 'shared.authoring.work.get') result = { authoring, receipt }
        else throw new Error(`Unexpected readonly template action: ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      await route.fulfill(route.request().url().endsWith('/ui.js') ? { contentType: 'text/javascript', body: await readFile(file) } : { contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43220/')
    await page.getByRole('button', { name: '原项目生成记录', exact: true }).click()
    await page.getByRole('button', { name: '查看处理请求', exact: true }).click()
    const detail = page.getByRole('dialog', { name: '模板处理请求', exact: true }); await detail.getByText(/我 ·/).waitFor()
    assert.equal(await detail.locator('time').getAttribute('datetime'), createdAt)
    assert.equal(await detail.getByText(requestId, { exact: true }).isVisible(), false)
    assert.equal(await detail.getByText(author, { exact: true }).isVisible(), false)
    await detail.getByRole('button', { name: /引用信息/ }).click(); await detail.getByText(requestId, { exact: true }).waitFor(); await detail.getByText(author, { exact: true }).waitFor()
    await detail.getByRole('button', { name: 'Close', exact: true }).click(); await detail.waitFor({ state: 'hidden' })
    await page.evaluate(() => (window as any).show('project', 'sessions'))
    await page.getByRole('button', { name: '原项目生成记录', exact: true }).click()
    await page.getByText('启动已确认', { exact: true }).waitFor(); assert.equal(await page.getByText(nativeId, { exact: true }).isVisible(), false)
    await page.getByRole('button', { name: /引用信息/ }).click(); await page.getByText(nativeId, { exact: true }).waitFor()
    await page.evaluate(() => (window as any).show('shared', 'records'))
    await page.getByRole('button', { name: '原项目生成记录', exact: true }).click()
    await page.getByLabel('模板运行项目').click(); await page.getByText('执行项目', { exact: true }).click()
    await page.getByRole('button', { name: /审阅既有模板处理要求/ }).click()
    const shared = page.getByRole('region', { name: '生成请求记录详情', exact: true }); await shared.getByText(/我 ·/).waitFor(); await shared.getByText('已观察到原生会话', { exact: true }).waitFor()
    assert.equal(await shared.getByText(requestId, { exact: true }).isVisible(), false); assert.equal(await shared.getByText(nativeId, { exact: true }).isVisible(), false)
    await shared.getByRole('button', { name: /引用信息/ }).click(); await shared.getByText(requestId, { exact: true }).waitFor(); await shared.getByText(author, { exact: true }).waitFor(); await shared.getByText(nativeId, { exact: true }).waitFor()
    await page.evaluate(() => (window as any).show('shared', 'sessions'))
    await page.getByRole('button', { name: '原项目生成记录', exact: true }).click()
    const session = page.getByRole('region', { name: '生成请求会话详情', exact: true }); await session.getByText('已观察到原生会话', { exact: true }).waitFor()
    assert.equal(await session.getByText(nativeId, { exact: true }).isVisible(), false)
    assert.equal(await page.getByText('运行中', { exact: true }).count(), 0)
    assert.equal(calls.some(action => /reserve|prepare|start|apply|publish|sessions\.list/.test(action)), false)
    assert.equal(calls.filter(action => action === 'assistant.session.list').length >= 4, true)
    assert.equal(await page.evaluate(() => (window as any).renderError), undefined); assert.deepEqual(errors, [])
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})

for (const requestFirst of [false, true]) {
caseTest('shared workflow canvas auto-syncs v1 to v2, resolves manual-edit conflicts explicitly, and guards switch, permission and invalid drafts' + (requestFirst ? ' with an already running draft read' : ''), { category: 'unit', reason: 'Chromium drives the production canvas with both request/observer orders; a held real draft read must not pollute another template after switching.', timeout: 45000 }, async t => {
  const { build } = await import('esbuild')
  const { initialTaskTemplates } = await import('../../../domain/collaboration-workflow/src/service/default-task-templates.js')
  const { definitionOf, copyBuiltinWorkflow, workflowSource } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const { classifyDraftSync } = await import('../../../domain/collaboration-workflow/src/client/ui/shared-workflow-drafts.js')
  const directory = await mkdtemp(join(tmpdir(), 'shared-draft-autosync-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const baseDef = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[1].manifest), 'shared-autosync-tpl')
  const baseSource = workflowSource(baseDef), baseVal = validateSource(baseSource)
  if (!baseVal.valid) throw new Error('invalid base fixture')
  const otherDef = copyBuiltinWorkflow(definitionOf(initialTaskTemplates[0].manifest), 'shared-other-tpl')
  const otherSource = workflowSource(otherDef), otherVal = validateSource(otherSource)
  if (!otherVal.valid) throw new Error('invalid other fixture')

  const makeDraft = (revision: number, operationId: string, mutate: (d: ReturnType<typeof definitionOf>) => void, customId?: string) => {
    const def = structuredClone(baseDef)
    if (customId) def.id = customId
    mutate(def)
    const src = workflowSource(def), val = validateSource(src)
    if (!val.valid) throw new Error(`invalid draft v${revision}: ${JSON.stringify(val.diagnostics)}`)
    return { revision, source: src, manifest: val.manifest, operationId, savedAt: new Date(1700000000000 + revision * 1000).toISOString() }
  }

  const v1 = makeDraft(1, 'op-v1', def => {
    def.title = '自动同步模板 v1'
    const std = structuredClone(def.standards[0])
    delete std.nodeType; std.inputs = {}; std.outputs = {}; std.configuration = {}
    std.id = `${def.id}.review`; std.version = '1.0.0'; std.purpose = '评审确认'; std.guidance = ['核对新增评审节点']
    def.standards.push(std)
    def.nodes.push({ id: 'review', title: '评审确认', standard: { id: std.id, version: std.version }, configuration: {}, join: 'all', inputs: {} })
    def.edges.push({ id: 'edge-review', from: def.nodes[def.nodes.length - 2].id, to: 'review', kind: 'dependency', label: '前置工作' })
  })
  const v2 = makeDraft(2, 'op-v2', def => {
    def.title = '自动同步模板 v2'
    def.standards[0].guidance = ['第二轮自动同步更新的要求']
  })
  const v3 = makeDraft(3, 'op-v3', def => {
    def.title = '冲突候选草稿 v3'
    def.standards[0].guidance = ['冲突候选 v3 要求']
  })
  const v4 = makeDraft(4, 'op-v4', def => {
    def.title = '采用冲突草稿 v4'
    def.standards[0].guidance = ['采用冲突 v4 要求']
  })
  const v5 = makeDraft(5, 'op-v5', def => { def.title = '权限变更不应覆盖 v5' })
  const v6Invalid = { revision: 6, source: 'export default defineWorkflow({ invalid: true });\n', manifest: v4.manifest, operationId: 'op-v6', savedAt: new Date(1700000006000).toISOString() }
  const v7WrongId = makeDraft(7, 'op-v7', def => { def.title = '身份不匹配草稿 v7' }, 'wrong-template-id')

  assert.equal(classifyDraftSync({ requestId: 'r1', basisSource: baseSource, basisManifestSha256: baseVal.manifest.manifestSha256, incomingDraft: v1, currentSource: baseSource, currentManifestSha256: baseVal.manifest.manifestSha256 }), 'apply-from-basis')
  assert.equal(classifyDraftSync({ requestId: 'r1', basisSource: baseSource, basisManifestSha256: baseVal.manifest.manifestSha256, incomingDraft: v2, currentSource: v1.source, currentManifestSha256: v1.manifest.manifestSha256, returnedRequestId: 'r1', returnedDraft: v1 }), 'apply-next-revision')
  assert.equal(classifyDraftSync({ requestId: 'r1', basisSource: baseSource, basisManifestSha256: baseVal.manifest.manifestSha256, incomingDraft: v1, currentSource: v1.source, currentManifestSha256: v1.manifest.manifestSha256, returnedRequestId: 'r1', returnedDraft: v1 }), 'already-synced')
  assert.equal(classifyDraftSync({ requestId: 'r2', basisSource: baseSource, basisManifestSha256: baseVal.manifest.manifestSha256, incomingDraft: v2, currentSource: v1.source, currentManifestSha256: v1.manifest.manifestSha256, returnedRequestId: 'r1', returnedDraft: v1 }), 'conflict')

  const fixedMain = { contractVersion: 1, template: { id: baseDef.id, version: '1.0.0' }, revision: 1, ownerId: 'owner', source: baseSource, manifest: baseVal.manifest, publishedAt: 'now' }
  const fixedOther = { contractVersion: 1, template: { id: otherDef.id, version: '1.0.0' }, revision: 1, ownerId: 'owner', source: otherSource, manifest: otherVal.manifest, publishedAt: 'now' }
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const input = { teamId: 'team-one', canManage: true, canCreate: true, requestIdentity: identity, projects: [] }
  let session: any, basis: any, currentDraft: any = null, canApply = true
  let draftGate: ReturnType<typeof testGate<Request>> | undefined
  let heldDraft: ReturnType<typeof testGate<Request>> | undefined
  let initialSessions: ReturnType<typeof testGate<Request>>, firstSessionList = true
  const calls: any[] = [], pageErrors: string[] = []
  try {
    await build({ stdin: { contents: `import {mountSharedWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/shared-workflow-library.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const context={contributionId:'shared-autosync-test',regionInput:${JSON.stringify(input)},signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);const value=await response.json();if(value.result?.draft?.operationId==='op-v8')window.receivedV8=true;return {response,value}},tracedFetch:(_n,url,init)=>fetch(url,init)}};mountSharedWorkflowLibrary(document.getElementById('app'),context);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000)
    page.on('pageerror', err => pageErrors.push(err.message))
    await page.route('http://127.0.0.1:43241/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON(); calls.push(c); let result: unknown
        if (c.action === 'shared.template.list') result = { contractVersion: 1, templates: [fixedMain, fixedOther].map(item => ({ template: item.template, revision: item.revision, seriesRevision: item.revision, title: item.manifest.title, ownerId: item.ownerId, manifestSha256: item.manifest.manifestSha256 })) }
        else if (c.action === 'shared.template.read') result = c.template.id === fixedMain.template.id ? fixedMain : fixedOther
        else if (c.action === 'definition.validate') result = validateSource(c.source, c.manifest)
        else if (c.action === 'assistant.session.options') result = { title: baseDef.title, canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode' } }
        else if (c.action === 'assistant.session.prepare') {
          basis = c.initial.basis
          session = { requestId: c.requestId, title: basis.manifest.title, createdAt: new Date().toISOString(), preparation: 'prepared', context: 'not-loaded', start: 'not-started', opened: false }
          result = session
        }
        else if (c.action === 'assistant.session.start') { session = { ...session, context: 'loaded', start: 'started', native: { sessionId: 'native-auto-1', cwd: '/work' } }; result = session }
        else if (c.action === 'assistant.session.get') result = { ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }
        else if (c.action === 'assistant.session.list') {
          if (firstSessionList) { firstSessionList = false; await initialSessions.enter(route.request()) }
          const matched = session && c.target.templateId === baseDef.id
            ? [{ ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }]
            : []
          result = { sessions: matched, hasMore: false }
        }
        else if (c.action === 'assistant.configuration.draft.get') {
          const gate = draftGate; draftGate = undefined
          if (gate) await gate.enter(route.request())
          result = { contractVersion: 1, requestId: c.requestId, basis, draft: currentDraft, canApply }
        }
        else throw new Error(`unexpected shared autosync action ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().endsWith('/ui.js')) await route.fulfill({ contentType: 'application/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    initialSessions = testGate<Request>(t, 'initial session list before shared canvas launch')
    await page.goto('http://127.0.0.1:43241/')
    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await initialSessions.entered
    assert.equal(await dialog.count(), 0, 'Default session selection must settle before presenting launch actions')
    initialSessions.release()
    await dialog.getByText('暂无本机记录', { exact: true }).waitFor()
    const launched = page.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'assistant.session.start')
    await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
    await launched
    await dialog.getByText('已启动', { exact: true }).first().waitFor()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })

    currentDraft = v1
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('heading', { name: '自动同步模板 v1', exact: true }).waitFor()
    await page.getByRole('button', { name: '节点 评审确认', exact: true }).waitFor()
    await page.getByText('已同步草稿 v1', { exact: true }).waitFor()
    assert.equal(calls.filter(c => c.action === 'shared.template.publish').length, 0)
    const persistedV1 = await page.evaluate(() => {
      const key = Object.keys(localStorage).find(k => k.startsWith('shared-workflow-draft:') && k.endsWith(':shared-autosync-tpl'))!
      return JSON.parse(localStorage.getItem(key)!)
    })
    assert.equal(persistedV1.returnedRequestId, session.requestId)
    assert.equal(persistedV1.returnedDraft.revision, 1)

    await page.getByRole('button', { name: '节点 评审确认', exact: true }).click()
    await page.getByRole('heading', { name: '评审确认', exact: true }).waitFor()

    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    await dialog.getByText('v1 · 待审阅草稿', { exact: true }).waitFor()
    await dialog.getByText('已同步画布', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })

    currentDraft = v2
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('heading', { name: '自动同步模板 v2', exact: true }).waitFor()
    await page.getByText('已同步草稿 v2', { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '节点 评审确认', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: '节点 需求与方案分析', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '第二轮自动同步更新的要求')

    await page.getByLabel('作业要求', { exact: true }).fill('用户手工修改的作业要求')
    assert.equal(await page.getByText('已同步草稿 v2', { exact: true }).count(), 0)
    currentDraft = v3
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('iCode 已更新草稿 v3', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '用户手工修改的作业要求')

    await page.getByRole('button', { name: '保留当前修改', exact: true }).click()
    assert.equal(await page.getByText('iCode 已更新草稿 v3', { exact: true }).count(), 0)
    const readList = await observeBrowserReads(page, { action: 'assistant.session.list' })
    const keepListResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON().action === 'assistant.session.list')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await keepListResponse
    await readList()
    assert.equal(await page.getByText('iCode 已更新草稿 v3', { exact: true }).count(), 0)
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '用户手工修改的作业要求')

    currentDraft = v4
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('iCode 已更新草稿 v4', { exact: true }).waitFor()
    await page.getByRole('button', { name: '采用草稿 v4', exact: true }).click()
    await page.getByRole('heading', { name: '采用冲突草稿 v4', exact: true }).waitFor()
    await page.getByText('已同步草稿 v4', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '采用冲突 v4 要求')

    currentDraft = v6Invalid
    const readInvalid = await observeBrowserReads(page, { action: 'definition.validate' })
    const invalidDraftResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON().action === 'assistant.configuration.draft.get')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await invalidDraftResponse
    await readInvalid()
    assert.equal(await page.getByRole('heading', { name: '采用冲突草稿 v4', exact: true }).count(), 1)
    currentDraft = v7WrongId
    const readWrongId = await observeBrowserReads(page, { action: 'assistant.configuration.draft.get' })
    const wrongIdDraftResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON().action === 'assistant.configuration.draft.get')
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await wrongIdDraftResponse
    await readWrongId()
    assert.equal(await page.getByRole('heading', { name: '采用冲突草稿 v4', exact: true }).count(), 1)

    const v8 = makeDraft(8, 'op-v8', def => { def.title = '切换模板后不应污染 v8' })
    currentDraft = v8
    heldDraft = testGate<Request>(t, 'draft.get before template switch')
    draftGate = heldDraft
    const listButton = page.getByRole('complementary', { name: '任务模板列表' }).getByRole('button', { name: new RegExp(`^${otherDef.title}`) })
    if (requestFirst) {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await heldDraft.entered
    }
    const inFlight = heldDraft.entered
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const inFlightReq = await inFlight
    const inFlightSettled = inFlightReq.response()
    await listButton.click()
    await page.getByRole('heading', { name: otherDef.title, exact: true }).waitFor()
    heldDraft.release()
    if (await inFlightSettled) await page.waitForFunction(() => (window as any).receivedV8)
    else assert.ok(inFlightReq.failure(), 'the switched draft request was cancelled')
    assert.equal(await page.getByRole('heading', { name: otherDef.title, exact: true }).count(), 1)
    assert.equal(await page.getByRole('heading', { name: '切换模板后不应污染 v8', exact: true }).count(), 0)

    canApply = false
    currentDraft = v5
    const readDenied = await observeBrowserReads(page, { action: 'assistant.configuration.draft.get' })
    const deniedDraftResponse = page.waitForResponse(res => res.request().method() === 'POST' && res.request().postDataJSON().action === 'assistant.configuration.draft.get')
    await page.getByRole('button', { name: '恢复草稿 · 采用冲突草稿 v4', exact: true }).click()
    await page.getByRole('heading', { name: '采用冲突草稿 v4', exact: true }).waitFor()
    await deniedDraftResponse
    await readDenied()
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    assert.equal(await page.getByRole('heading', { name: '采用冲突草稿 v4', exact: true }).count(), 1)
    assert.equal(calls.filter(c => c.action === 'shared.template.publish' || c.action === 'template.publish').length, 0)
    assert.equal(await page.evaluate(() => (window as any).renderError), undefined)
    assert.deepEqual(pageErrors, [])
  } finally { heldDraft?.release(); await browser.close(); await rm(directory, { recursive: true, force: true }) }
})
}

caseTest('project workflow canvas auto-syncs multi-round drafts v1 to v2 and protects manual edits with explicit conflict actions', { category: 'unit', reason: 'Chromium drives LiveWorkflowLibrary and TemplateEditor with controlled configuration session replies, verifying automatic v1->v2 sync, conflict keep/adopt, auto-read tray, and zero auto-publication.', timeout: 45000 }, async () => {
  const { build } = await import('esbuild')
  const { workflowSource, definitionOf } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-live-model.js')
  const directory = await mkdtemp(join(tmpdir(), 'project-draft-autosync-')), file = join(directory, 'ui.js'), browser = await launchTestBrowser()
  const identity = { contractVersion: 1, subject: 'owner', serviceBindingId: `sha256:${'b'.repeat(64)}` }
  const input = { schema: 'project-workflow-library-v1', projectId: 'project-auto', teamId: 'team-auto', actor: { id: 'owner', name: 'Owner' }, access: 'owner', purpose: 'manage', requestIdentity: identity }
  let session: any, basis: any, currentDraft: any = null
  const calls: any[] = [], pageErrors: string[] = []
  try {
    await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LiveWorkflowLibrary} from './business/domain/collaboration-workflow/src/client/ui/workflow-live.tsx';import {uiCss} from './framework/client/ui/src/styles.ts';const style=document.createElement('style');style.textContent=uiCss;document.head.append(style);const input=${JSON.stringify(input)};const context={contributionId:'project-autosync-test',regionInput:input,signal:new AbortController().signal,appearance:{mode:()=> 'light',subscribe:()=>()=>{}},setDirty:()=>{},reportError:e=>{window.renderError=String(e)},observation:{tracedJson:async(_n,url,init)=>{const response=await fetch(url,init);return {response,value:await response.json()}},tracedFetch:(_n,url,init)=>fetch(url,init)},emitIntent:()=>{}};createRoot(document.getElementById('app')).render(<LiveWorkflowLibrary context={context} input={input}/>);`, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: file, logLevel: 'silent' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }); page.setDefaultTimeout(6000)
    page.on('pageerror', err => pageErrors.push(err.message))
    await page.route('http://127.0.0.1:43242/**', async route => {
      if (route.request().method() === 'POST') {
        const c = route.request().postDataJSON(); calls.push(c); let result: unknown
        if (c.action === 'project.access.resolve') result = { contractVersion: 1, projectId: input.projectId, teamId: input.teamId, subject: 'owner', businessOwnerId: 'owner', access: 'member', rolesRevision: 0, roleIds: ['owner'], capabilities: ['project.manage', 'workflow.manage', 'env.use', 'env.manage', 'env.prod', 'testcase.use', 'testcase.manage', 'task.use', 'task.manage'], permissions: { read: true, manage: true } }
        else if (c.action === 'template.list') result = { contractVersion: 1, templates: [] }
        else if (c.action === 'definition.validate') result = validateSource(c.source, c.manifest)
        else if (c.action === 'assistant.session.options') result = { title: '项目模板配置', canLaunch: true, canModify: true, environment: { available: true, instanceName: 'iCode' } }
        else if (c.action === 'assistant.session.prepare') {
          basis = c.initial.basis
          session = { requestId: c.requestId, title: basis.manifest.title, createdAt: new Date().toISOString(), preparation: 'prepared', context: 'not-loaded', start: 'not-started', opened: false }
          result = session
        }
        else if (c.action === 'assistant.session.start') { session = { ...session, context: 'loaded', start: 'started', native: { sessionId: 'native-proj-1', cwd: '/work' } }; result = session }
        else if (c.action === 'assistant.session.get') result = { ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }
        else if (c.action === 'assistant.session.list') {
          const matched = session && c.target.templateId === basis?.manifest.id
            ? [{ ...session, ...(currentDraft ? { draft: { revision: currentDraft.revision, operationId: currentDraft.operationId, savedAt: currentDraft.savedAt } } : {}) }]
            : []
          result = { sessions: matched, hasMore: false }
        }
        else if (c.action === 'assistant.configuration.draft.get') result = { contractVersion: 1, requestId: c.requestId, basis, draft: currentDraft, canApply: true }
        else throw new Error(`unexpected project autosync action ${c.action}`)
        await route.fulfill({ json: { result } }); return
      }
      if (route.request().url().endsWith('/ui.js')) await route.fulfill({ contentType: 'application/javascript', body: await readFile(file) })
      else await route.fulfill({ contentType: 'text/html', body: '<div id="app"></div><script src="/ui.js"></script>' })
    })
    await page.goto('http://127.0.0.1:43242/')
    await page.getByRole('button', { name: '新建模板', exact: true }).click()
    await page.getByRole('button', { name: '通过 iCode 调整', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: '新建会话', exact: true }).click()
    await dialog.getByText('已启动', { exact: true }).first().waitFor()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })

    const makeProjectDraft = (revision: number, operationId: string, mutate: (def: ReturnType<typeof definitionOf>) => void) => {
      const def = definitionOf(basis.manifest)
      mutate(def)
      const src = workflowSource(def), val = validateSource(src)
      if (!val.valid) throw new Error(`invalid project draft v${revision}`)
      return { revision, source: src, manifest: val.manifest, operationId, savedAt: new Date(1700000100000 + revision * 1000).toISOString() }
    }

    currentDraft = makeProjectDraft(1, 'proj-op-1', def => {
      def.title = '项目自动同步 v1'
      const std = structuredClone(def.standards[0])
      delete std.nodeType; std.inputs = {}; std.outputs = {}
      std.id = `${def.id}.verify`; std.version = '1.0.0'; std.purpose = '验收节点'; std.guidance = ['项目模板新增验收节点']
      def.standards.push(std)
      def.nodes.push({ id: 'verify', title: '验收节点', standard: { id: std.id, version: std.version }, configuration: {}, join: 'all', inputs: {} })
      def.edges.push({ id: 'edge-verify', from: def.nodes[0].id, to: 'verify', kind: 'dependency', label: '前置工作' })
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('heading', { name: '项目自动同步 v1', exact: true }).waitFor()
    await page.getByRole('button', { name: '节点 验收节点', exact: true }).waitFor()
    await page.getByText('已同步草稿 v1', { exact: true }).waitFor()

    currentDraft = makeProjectDraft(2, 'proj-op-2', def => {
      def.title = '项目自动同步 v2'
      def.standards[0].guidance = ['项目模板第二轮要求']
    })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByRole('heading', { name: '项目自动同步 v2', exact: true }).waitFor()
    await page.getByText('已同步草稿 v2', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '项目模板第二轮要求')

    await page.getByLabel('作业要求', { exact: true }).fill('项目手工修改内容')
    currentDraft = makeProjectDraft(3, 'proj-op-3', def => { def.title = '项目冲突草稿 v3'; def.standards[0].guidance = ['v3 要求'] })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('iCode 已更新草稿 v3', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), '项目手工修改内容')
    await page.getByRole('button', { name: '保留当前修改', exact: true }).click()
    assert.equal(await page.getByText('iCode 已更新草稿 v3', { exact: true }).count(), 0)

    currentDraft = makeProjectDraft(4, 'proj-op-4', def => { def.title = '项目采用草稿 v4'; def.standards[0].guidance = ['v4 采用要求'] })
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await page.getByText('iCode 已更新草稿 v4', { exact: true }).waitFor()
    await page.getByRole('button', { name: '采用草稿 v4', exact: true }).click()
    await page.getByRole('heading', { name: '项目采用草稿 v4', exact: true }).waitFor()
    await page.getByText('已同步草稿 v4', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('作业要求', { exact: true }).inputValue(), 'v4 采用要求')

    assert.equal(calls.filter(c => c.action === 'template.publish' || c.action === 'shared.template.publish').length, 0)
    assert.equal(await page.evaluate(() => (window as any).renderError), undefined)
    assert.deepEqual(pageErrors, [])
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }) }
})
