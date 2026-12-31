// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { workflowAssistantContributions } from '../../../domain/collaboration-workflow/src/assistant-contributions.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiCapabilityComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { packCollaborationWorkflow } from '../../../domain/collaboration-workflow/pack.js'
import type { WorkflowDiagram, WorkflowManifest, ValidationResult } from '../../../domain/collaboration-workflow/src/contract.js'
import { canonical, sha256 } from '../../../domain/collaboration-workflow/src/shared/source.js'
import { validateUiContribution } from '../../../../framework/client/ui/src/contracts/ui-contributions.js'
import { accountIdentityState } from '../../../foundation/account-access/src/contract.js'
import { workflowAssistantPage } from '@icode-teams/internal-collab-ui/assistant-pages'

caseTest('client artifact loads source and renders neutral geometry without an execution workflow plugin', { category: 'unit', reason: 'Real client Worker load proves the parser bundle, source loading, portable contract and shared layout entry are usable.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'collaboration-workflow-client-'))
  const context = new Context(), telemetry = setupTelemetry({ serviceName: 'collaboration-client-test', emit: () => undefined })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000,
    undefined, undefined, 30_000, undefined,
    () => uiApiCapabilityComponentIds.map(componentId => ({ componentId, version: '0.0.0-dev', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [...SUPPORTED_UI_API_VERSIONS] })))

  const install = async (artifact: BundleArtifact) => {
    const dir = join(root, artifact.manifest.id)
    await mkdir(dir)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [name, value] of Object.entries(artifact.files)) await writeFile(join(dir, name), value)
    await host.apply(artifact.manifest, dir)
  }
  try {
    await host.restore()
    await install({ manifest: { id: 'account-access', version: '1.0.0', hostApi: '4', business: 'business.js', contract: 'contract.js', contributions: [], pluginScope: { layer: 'platform', id: 'account-access' } }, files: {
      'business.js': `export const version='1.0.0'; export default ctx=>{
        let subject='alice', switchAfterIdentity=false, failInvocation=false, identityReads=0, invocations=[];
        const identity=()=>({contractVersion:1,subject,serviceBindingId:'sha256:'+'a'.repeat(64)});
        ctx.provide('account-access',{version,health:()=>true,call:async input=>{
          if(input.action==='fixture.configure'){subject=input.subject;switchAfterIdentity=!!input.switchAfterIdentity;failInvocation=!!input.failInvocation;return true}
          if(input.action==='fixture.inspect')return {identityReads,invocations};
          if(input.action==='request-identity'){identityReads++;const captured=identity();if(switchAfterIdentity){subject='bob';switchAfterIdentity=false}return captured}
          if(input.action!=='invoke-bound')throw new Error('Unbound relay is forbidden');
          if(JSON.stringify(input.expectedIdentity)!==JSON.stringify(identity()))throw Object.assign(new Error('Request account changed'),{status:409});
          invocations.push(input);
          if(failInvocation)throw new Error('Connection closed after write');
          return {forwarded:input};
        }});
      }`, 'contract.js': 'export {}',
    } })
    const artifact = await packCollaborationWorkflow('1.0.0', join(root, 'artifact.json'))
    assert.equal(artifact.manifest.dependencies?.some(d => d.componentId === 'workflow-designer'), false)
    assert.ok(artifact.manifest.dependencies?.find(d=>d.componentId==='project-management')?.actions?.includes('project.members.search'))
    const portable = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['contract.js']).toString('base64')}`)
    assert.equal(portable.COLLABORATION_WORKFLOW_CONTRACT, 1)
    const ui = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']).toString('base64')}`)
    assert.equal(ui.uiApi, '11')
    assert.equal(artifact.manifest.uiApi, ui.uiApi)
    assert.deepEqual(ui.uiExtensions, { provides: [workflowAssistantPage], consumes: [accountIdentityState], contributes: workflowAssistantContributions })
    assert.deepEqual(artifact.manifest.uiExtensions, ui.uiExtensions)
    assert.deepEqual(ui.contributions, [
      {id:'project-template-library',slot:'region',title:'项目任务模板',target:'project.template-library'},{ id: 'assistant-workflow', slot: 'region', title: '项目模板处理', target: 'assistant.workflow' }, { id: 'assistant-shared-authoring', slot: 'region', title: '共享模板处理', target: 'assistant.shared-authoring' }, { id: 'project-workflow-library', slot: 'region', title: '任务模板', target: 'project.workflow-library' }, { id: 'shared-workflow-library', slot: 'region', title: '任务模板', target: 'shared.workflow-library' }])
    assert.deepEqual(artifact.manifest.contributions, ui.contributions)
    for (const contribution of artifact.manifest.contributions ?? []) validateUiContribution(contribution, ui.uiApi)

    assert.equal(Object.hasOwn(artifact.files, 'orchestration-skill.md'), false)
    assert.equal(Object.hasOwn(artifact.files, 'contract-types.ts'), false)
    assert.ok(artifact.manifest.dependencies?.some(item => item.componentId === 'skill-teams-configuration' && item.host === 'resource'))
    await install(artifact)
    const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
    const path = join(root, 'feature.ts'); await writeFile(path, source)
    const loaded = await host.call('collaboration-workflow', { action: 'source.load', path }) as { source: string; validation: ValidationResult }
    assert.equal(loaded.source, source); assert.equal(loaded.validation.valid, true)
    const cli = await host.call('collaboration-workflow', { action: 'cli.validate', values: { 'source-file': path } }) as { status: string }
    assert.equal(cli.status, 'ok')
    const rejected = await host.call('collaboration-workflow', { action: 'cli.validate', values: { 'source-file': path, actor: 'owner' } }) as { status: string }
    assert.equal(rejected.status, 'rejected')
    const result = await host.call('collaboration-workflow', { action: 'definition.layout', source }) as { validation: ValidationResult; diagram: WorkflowDiagram }
    assert.equal(result.validation.valid, true)
    assert.equal(result.diagram.positions.develop.x, result.diagram.positions['test-plan'].x)
    assert.ok(result.diagram.positions.accept.x > result.diagram.positions.develop.x)
    assert.ok(result.validation.valid)
    for (const skills of [[], [{ kind: 'repository', repositoryId: 'primary', path: '.agents/skills/teams-collaboration', sha256: 'b'.repeat(64), required: true }]]) {
      const historicalSource = source.replace('configuration: {}, guidance:', `skills: ${JSON.stringify(skills)}, configuration: {}, guidance:`)
      const manifest: WorkflowManifest = structuredClone(result.validation.manifest)
      for (const standard of manifest.standards) Object.assign(standard, { skills })
      manifest.source.sha256 = sha256(historicalSource)
      const { manifestSha256: _hash, ...body } = manifest
      manifest.manifestSha256 = sha256(canonical(body))
      const original: WorkflowManifest = structuredClone(manifest)
      const layout = (text: string, pinned: unknown) => host.call('collaboration-workflow', { action: 'definition.layout', source: text, manifest: pinned }) as Promise<{ validation: ValidationResult; diagram?: WorkflowDiagram }>
      const historical = await layout(historicalSource, manifest)
      assert.ok(historical.validation.valid, JSON.stringify(historical))
      assert.deepEqual(historical.validation.manifest, original)
      assert.deepEqual(historical.diagram, result.diagram, 'Retired bindings do not change node geometry')
      assert.deepEqual(manifest, original, 'Reading a pinned definition must not migrate history')
      for (const input of [
        [historicalSource + '\n', manifest],
        [historicalSource, { ...manifest, manifestSha256: '0'.repeat(64) }],
        [historicalSource, { ...manifest, title: 'tampered' }],
        [historicalSource, null],
      ] as const) {
        const invalid = await layout(input[0], input[1])
        assert.equal(invalid.validation.valid, false)
        assert.equal(invalid.diagram, undefined)
      }
      const fresh = await host.call('collaboration-workflow', { action: 'definition.validate', source: historicalSource, manifest }) as ValidationResult
      assert.equal(fresh.valid, false, 'Snapshot layout does not authorize publishing retired fields')
      const unpinned = await host.call('collaboration-workflow', { action: 'definition.layout', source: historicalSource }) as { validation: ValidationResult }
      assert.equal(unpinned.validation.valid, false, 'Retired fields require an exact adopted manifest')
    }
    await assert.rejects(host.call('collaboration-workflow', { action: 'source.load', path: 'relative.ts' }), /absolute/)
    const invalidUtf8 = join(root, 'invalid.ts'); await writeFile(invalidUtf8, Buffer.from([0xff]))
    await assert.rejects(host.call('collaboration-workflow', { action: 'source.load', path: invalidUtf8 }), /encoded data|encoding/i)
    const identity = { contractVersion: 1 as const, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
    const read = { action: 'template.read', teamId: 'team', template: { id: 'feature-delivery', version: '1.0.0' } }
    const forwarded = await host.call('collaboration-workflow', read) as { forwarded: { action: string; componentId: string; input: { teamId: string }; expectedIdentity: unknown } }
    assert.equal(forwarded.forwarded.action, 'invoke-bound')
    assert.equal(forwarded.forwarded.componentId, 'collaboration-workflow-server')
    assert.equal(forwarded.forwarded.input.teamId, 'team')
    assert.deepEqual(forwarded.forwarded.expectedIdentity, identity)
    const inspect = () => host.call('account-access', { action: 'fixture.inspect' }) as Promise<{ identityReads: number; invocations: Array<{ expectedIdentity: unknown; input: { operationId: string } }> }>
    const boundContext = JSON.stringify({ contractVersion: 1, componentId: 'collaboration-workflow', scope: { projectId: 'project-one' }, authority: { subject: identity.subject, serviceBindingId: identity.serviceBindingId }, source: { sessionId: 'native', cwd: root, owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' } }, locator: { requestId: 'query', componentId: 'collaboration-workflow' } })
    const bounded = { action: 'cli.shared-templates', values: { context: boundContext, query: '问题', limit: 10 } }
    const named = await host.call('collaboration-workflow', bounded) as { status: string; value: { forwarded: { expectedIdentity: unknown; input: unknown } } }
    assert.equal(named.status, 'ok'); assert.deepEqual(named.value.forwarded.expectedIdentity, identity); assert.deepEqual(named.value.forwarded.input, { action: 'shared.template.list', scope: {}, query: '问题', limit: 10 })
    const beforeBoundFence = await inspect()
    assert.equal((await host.call('collaboration-workflow', bounded, undefined, { requestContext: { expectedIdentity: identity } }) as { status: string }).status, 'ok')
    assert.equal((await inspect()).identityReads, beforeBoundFence.identityReads, 'native binding preserves the outer request fence')
    assert.equal((await host.call('collaboration-workflow', bounded, undefined, { requestContext: { expectedIdentity: { ...identity, subject: 'bob' } } }) as { status: string }).status, 'rejected')
    const beforeConfigurationFence = await inspect()
    const forgedConfiguration = JSON.stringify({ ...JSON.parse(boundContext), scope: { kind: 'configuration', configurationId: 'a'.repeat(64) + '.11111111-1111-4111-8111-111111111111' }, locator: { componentId: 'collaboration-workflow', requestId: '11111111-1111-4111-8111-111111111111' } })
    for (const values of [{ context: forgedConfiguration, limit: 20 }, { context: forgedConfiguration, template: 'builtin.task.default', version: '2.0.0', summary: true }]) {
      const action = 'template' in values ? 'cli.shared-template-read' : 'cli.shared-templates'
      assert.equal((await host.call('collaboration-workflow', { action, values }) as { status: string }).status, 'rejected')
      assert.equal((await host.call('collaboration-workflow', { action, values }, undefined, { requestContext: { expectedIdentity: { ...identity, subject: 'bob' } } }) as { status: string }).status, 'rejected')
    }
    assert.equal((await inspect()).invocations.length, beforeConfigurationFence.invocations.length, 'configuration browsing requires the original confirmed Owner receipt before reaching service')
    const beforeBoundConflict = await inspect()
    const selectedProject = await host.call('collaboration-workflow', { action: 'cli.templates', values: { context: boundContext, team: 'team', project: 'other-project', query: '问题', limit: 10 } }) as {status:string;value:{forwarded:{input:{projectId:string};expectedIdentity:unknown}}}
    assert.equal(selectedProject.status,'ok');assert.equal(selectedProject.value.forwarded.input.projectId,'other-project');assert.deepEqual(selectedProject.value.forwarded.expectedIdentity,identity)
    const beforeIdentityChanges = await inspect();assert.equal(beforeIdentityChanges.invocations.length,beforeBoundConflict.invocations.length+1)
    await host.call('account-access', { action: 'fixture.configure', subject: 'bob' })
    assert.equal((await host.call('collaboration-workflow', bounded) as { status: string }).status, 'rejected')
    await host.call('account-access', { action: 'fixture.configure', subject: 'alice' })
    assert.equal((await host.call('collaboration-workflow', { ...bounded, values: { ...bounded.values, context: boundContext.replace(identity.serviceBindingId, 'sha256:' + 'b'.repeat(64)) } }) as { status: string }).status, 'rejected')
    assert.equal((await inspect()).invocations.length, beforeIdentityChanges.invocations.length, 'changed native account/service never reaches the backend')
    const captured = await inspect()
    await host.call('collaboration-workflow', read, undefined, { requestContext: { expectedIdentity: identity } })
    assert.equal((await inspect()).identityReads, captured.identityReads, 'An existing request fence is preserved, never recaptured')
    await host.call('account-access', { action: 'fixture.configure', subject: 'bob' })
    await assert.rejects(host.call('collaboration-workflow', read, undefined, { requestContext: { expectedIdentity: identity } }), /account changed/)
    const beforeSwitch = await inspect()
    await host.call('account-access', { action: 'fixture.configure', subject: 'alice', switchAfterIdentity: true })
    await assert.rejects(host.call('collaboration-workflow', read), /account changed/)
    assert.equal((await inspect()).invocations.length, beforeSwitch.invocations.length, 'Account changes between capture and relay send no business request')
    await host.call('account-access', { action: 'fixture.configure', subject: 'alice', failInvocation: true })
    const publication = { action: 'cli.shared-template-publish', values: { 'source-file': path, version: '1.0.0', 'operation-id': 'stable-publication', 'expected-revision': 0 } }
    const beforeUnknown = await inspect()
    const unknown = await host.call('collaboration-workflow', publication) as { status: string }
    const afterUnknown = await inspect()
    assert.equal(unknown.status, 'unknown')
    assert.equal(afterUnknown.invocations.length, beforeUnknown.invocations.length + 1, 'Unknown publication is not automatically repeated')
    assert.deepEqual(afterUnknown.invocations.at(-1)!.expectedIdentity, identity)
    assert.equal(afterUnknown.invocations.at(-1)!.input.operationId, 'stable-publication')
    await host.call('account-access', { action: 'fixture.configure', subject: 'alice' })
    assert.equal((await host.call('collaboration-workflow', publication) as { status: string }).status, 'ok')
    assert.deepEqual((await inspect()).invocations.at(-1), afterUnknown.invocations.at(-1), 'An explicit CLI retry preserves the original publication operation')
  } finally { await host.close(); await telemetry.shutdown(); await context.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

caseTest('workflow preview structural proposals preserve fixed versions and require explicit adoption', { category: 'unit', reason: 'Verifies immutable definition drafts, explicit structure review, and publish payload isolation without a service or Agent.' }, async () => {
  const { libraryFor, copyWorkflow, simulateWorkflowChange, validateWorkflow, definitionKey, publishLibraryDraft } = await import('../../../domain/collaboration-workflow/src/client/ui/library-state.js')
  const state = libraryFor('canvas-review-contract'), fixed = copyWorkflow(state.versions[0]!), before = JSON.stringify(fixed)
  const expanded = simulateWorkflowChange(fixed, '两路验证后汇合', 'expand')
  assert.equal(JSON.stringify(fixed), before)
  assert.equal(expanded.nodes.length, 4)
  assert.equal(expanded.edges.length, 4)
  assert.deepEqual(validateWorkflow(expanded), [])
  assert.equal(expanded.nodes[0].id, fixed.nodes[0].id)
  assert.notEqual(definitionKey(expanded), definitionKey(fixed))
  const revised = simulateWorkflowChange(expanded, '增加输出核对', 'revise')
  assert.deepEqual(revised.nodes.map(node => node.id), expanded.nodes.map(node => node.id))
  const removed = simulateWorkflowChange(revised, '删除汇合工作', 'remove')
  assert.equal(removed.nodes.length, 3)
  assert.deepEqual(validateWorkflow(removed), [])
  const published = publishLibraryDraft(state, expanded, null)
  assert.equal(published.version, 'v2')
  assert.equal(JSON.stringify(state.versions[0]), before)
  assert.equal('trial' in published, false)
  assert.equal('materials' in published, false)
  expanded.nodes[0].title = 'later draft change'
  assert.notEqual(published.nodes[0].title, expanded.nodes[0].title)
})

caseTest('workflow editor validation reports invalid references, duplicate identifiers and dependency cycles', { category: 'unit', reason: 'Invalid graph definitions are rejected with affected node references rather than silently repaired.' }, async () => {
  const { libraryFor, copyWorkflow, validateWorkflow } = await import('../../../domain/collaboration-workflow/src/client/ui/library-state.js')
  const workflow = copyWorkflow(libraryFor('canvas-invalid-contract').versions[1]!)
  workflow.nodes = [{ ...workflow.nodes[0], id: 'design' }, { ...workflow.nodes[0], id: 'verify' }]
  workflow.nodes.push({ ...workflow.nodes[0] })
  workflow.edges.push({ from: 'missing-node', to: 'design', kind: 'dependency' }, { from: 'design', to: 'verify', kind: 'dependency' }, { from: 'verify', to: 'design', kind: 'dependency' })
  const before = JSON.stringify(workflow), errors = validateWorkflow(workflow)
  assert.ok(errors.some(error => error.includes('节点编号重复：design')))
  assert.ok(errors.some(error => error.includes('missing-node → design')))
  assert.ok(errors.some(error => error.includes('硬依赖存在循环') && error.includes('design')))
  assert.equal(JSON.stringify(workflow), before)
})

caseTest('rerun attachment download retains the original trial version and integrity metadata', {
  category: 'unit', reason: 'Capture the API 11 request for an adopted file without creating or changing a trial.',
}, async () => {
  const { downloadTrialFile } = await import('../../../domain/collaboration-workflow/src/client/ui/workflow-trial.js')
  const requestIdentity = { contractVersion: 1, subject: 'alice', serviceBindingId: 'sha256:' + 'a'.repeat(64) }
  const reference = { kind: 'task-material' as const, scope: { projectId: 'project', taskId: 'source' }, materialId: 'prototype', version: 2 }
  const expected = { sha256: 'b'.repeat(64), sizeBytes: 123, contentType: 'text/html' }
  const input = { reference, name: '原型.html', ...expected }
  const calls: unknown[] = []
  const context: Parameters<typeof downloadTrialFile>[0] = {
    contributionId: 'fixture', device: 'local', preview: false, signal: new AbortController().signal,
    setDirty() {}, reportError(error) { throw error }, regionInput: { taskId: 'rerun', requestIdentity },
    filePreview: {
      open() { throw new Error('unexpected preview') },
      async download(item, identity) { calls.push({ identity, reference: item.reference, expected: item.expected, name: item.name, label: item.label }) },
    },
  }
  await downloadTrialFile(context, input)
  await assert.rejects(downloadTrialFile(context, { ...input, reference: { ...reference, version: 0 } }))
  await assert.rejects(downloadTrialFile(context, { ...input, sha256: '' }))
  assert.deepEqual(calls, [{ identity: requestIdentity, reference, expected, name: input.name, label: 'v2' }])
})
