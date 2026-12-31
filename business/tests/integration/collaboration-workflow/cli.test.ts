// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { CliRegistry } from '../../../../framework/shared/cli/cli-registry.js'
import { registerPluginCommands } from '../../../../framework/client/cli/src/plugin-commands.js'
import { pluginCliInventory, resolvePluginCliCommand } from '../../../../framework/client/plugins/src/cli-commands.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { collaborationCommands, executeWorkflowCli } from '../../../domain/collaboration-workflow/src/client/cli.js'
import { validateSource } from '../../../domain/collaboration-workflow/src/shared/validate.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'
import Ajv from 'ajv'
import type { WorkflowDraft } from '../../../domain/collaboration-workflow/contracts/authoring.js'

caseTest('targeted workflow validation help describes the actual source result and required node standards', { category: 'unit', reason: 'The installed validation help must supply the accepted field/reference format and a schema matching the real compiler result without inspecting packaged implementation.' }, async () => {
  const metadata = collaborationCommands.find(command => command.id === 'validate')!
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const result = await executeWorkflowCli(metadata.action, { 'source-file': '/selected/feature.ts' }, { source: async () => ({ source, validation: validateSource(source) }), json: async () => { throw new Error('unexpected read') }, call: async () => { throw new Error('validation must remain local') } })
  const validate = new Ajv().compile(metadata.documentation!.outputSchema)
  assert.equal(validate(result), true, JSON.stringify(validate.errors))
  const incomplete = structuredClone(result) as { value: { manifest: { standards: Array<Record<string, unknown>> } } }
  delete incomplete.value.manifest.standards[0].completion
  assert.equal(validate(incomplete), false, 'help must not describe an incomplete standard as a valid compiler result')
  const unlabeled = structuredClone(result) as { value: { manifest: { edges: Array<{ label: string }> } } }
  for (const label of ['', ' ']) { unlabeled.value.manifest.edges[0].label = label; assert.equal(validate(unlabeled), false, 'edge labels must be required and nonblank, as enforced by the real compiler') }
})

caseTest('shared workflow CLI examples dispatch the documented actions', { category: 'unit', reason: 'Published CLI metadata must describe commands the plugin actually accepts.' }, async () => {
  checkedCliContributions(collaborationCommands)
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const actions: string[] = []
  const io = { source: async () => ({ source, validation: validateSource(source) }), json: async () => ({}), call: async (command: Parameters<Parameters<typeof executeWorkflowCli>[2]['call']>[0]) => { actions.push(command.action); return {} } }
  for (const id of ['shared-templates', 'shared-template-read', 'shared-template-publish']) {
    const item = collaborationCommands.find(command => command.id === id)!
    assert.ok(item.documentation?.examples?.length)
    await executeWorkflowCli(item.action, item.documentation.examples[0].values, io)
  }
  assert.deepEqual(actions, ['shared.template.list', 'shared.template.read', 'shared.template.publish'])
})

caseTest('workflow receipts preserve complete diagnostics and exact commit identity without changing the saved request', { category: 'unit', reason: 'Compact JSON must represent the same validated source and authoritative save, preserve replay and errors, and fail explicitly on an inconsistent committed response.' }, async () => {
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8'), validation = validateSource(source)
  if (!validation.valid) throw new Error('invalid fixture')
  for (const id of ['draft-save', 'shared-draft-save']) {
  const saved: { contractVersion: 1; requestId: string; replayed: boolean; draft: WorkflowDraft } = { contractVersion: 1, requestId: 'request-one', replayed: false, draft: { revision: 3, operationId: 'save-once', source, manifest: validation.manifest, savedAt: '2026-11-07T00:00:00.000Z' } }
  let response = structuredClone(saved), failure: Error | undefined, calls = 0
  const args = { project: 'project-one', team: 'team-one', request: 'request-one', 'source-file': '/selected/source.ts', 'expected-revision': 2, 'operation-id': 'save-once' }
  const io = { source: async () => ({ source, validation }), json: async () => ({}), call: async (command: Parameters<Parameters<typeof executeWorkflowCli>[2]['call']>[0]) => { calls++; assert.deepEqual(command, { action: id === 'shared-draft-save' ? 'shared.draft.save' : 'draft.save', projectId: args.project, teamId: args.team, requestId: args.request, expectedDraftRevision: 2, operationId: 'save-once', source, manifest: validation.manifest }); if (failure) throw failure; return response } }
  const ajv = new Ajv(), saveSchema = ajv.compile(collaborationCommands.find(c => c.id === id)!.documentation!.outputSchema), validateSchema = ajv.compile(collaborationCommands.find(c => c.id === 'validate')!.documentation!.outputSchema)
  const full = await executeWorkflowCli('cli.' + id, args, io)
  assert.deepEqual(full, { status: 'ok', value: response }); assert.equal(saveSchema(full), true, JSON.stringify(saveSchema.errors))
  for (const replayed of [false, true]) {
    response.replayed = replayed
    const result = await executeWorkflowCli('cli.' + id, { ...args, receipt: true }, io)
    assert.deepEqual(result, { status: 'ok', value: { contractVersion: 1, requestId: saved.requestId, replayed, draft: { revision: 3, operationId: 'save-once', savedAt: saved.draft.savedAt, sourceSha256: validation.manifest.source.sha256, manifestSha256: validation.manifest.manifestSha256 } } })
    assert.equal(saveSchema(result), true, JSON.stringify(saveSchema.errors))
  }
  const beforeValidation = calls, receiptResult = await executeWorkflowCli('cli.validate', { 'source-file': args['source-file'], receipt: true }, io)
  assert.deepEqual(receiptResult, { status: 'ok', value: { valid: true, diagnostics: [], sourceSha256: validation.manifest.source.sha256, manifestSha256: validation.manifest.manifestSha256, nodeCount: validation.manifest.nodes.length, standardCount: validation.manifest.standards.length, edgeCount: validation.manifest.edges.length } })
  assert.equal(validateSchema(receiptResult), true, JSON.stringify(validateSchema.errors)); assert.equal(calls, beforeValidation)
  const invalid = { ...io, source: async () => ({ source, validation: { valid: false, diagnostics: [{ path: 'nodes[0]', message: 'required input is unbound' }] } }) }
  assert.deepEqual(await executeWorkflowCli('cli.validate', { 'source-file': args['source-file'], receipt: true }, invalid), await executeWorkflowCli('cli.validate', { 'source-file': args['source-file'] }, invalid))
  assert.equal(calls, beforeValidation)
  for (const mutate of [
    (v: typeof saved) => { v.requestId = 'another-request' },
    (v: typeof saved) => { v.draft.revision++ },
    (v: typeof saved) => { v.draft.operationId = 'another-operation' },
    (v: typeof saved) => { v.draft.source += '\n// another source' },
    (v: typeof saved) => { v.draft.manifest.nodes[0].title = 'different content with unchanged claimed digest' },
  ]) {
    response = structuredClone(saved); mutate(response); const before = calls
    assert.equal((await executeWorkflowCli('cli.' + id, { ...args, receipt: true }, io)).status, 'unknown')
    assert.equal(calls, before + 1, 'an unverified committed reply must never be retried automatically')
  }
  for (const [status, expected] of [[403, 'permission-denied'], [409, 'revision-conflict'], [422, 'invalid-input']] as const) {
    failure = Object.assign(new Error('original server rejection'), { status })
    assert.deepEqual(await executeWorkflowCli('cli.' + id, { ...args, receipt: true }, io), { status: 'rejected', error: { code: expected, message: failure.message } })
  }
  }
})

caseTest('registered collaboration CLI keeps exact actions and rejects parameters that could impersonate identity', { category: 'unit', reason: 'Uses the shared CLI registry and installed-command resolver, with business parsing owned by the workflow plugin.' }, async () => {
  const source = await readFile(new URL('../../../domain/collaboration-workflow/examples/feature.collaboration.txt', import.meta.url), 'utf8')
  const manifests: FeatureBundleManifest[] = [{ id: 'collaboration-workflow', version: '1.0.0', hostApi: '5', business: 'business.js', cliCommands: collaborationCommands }]
  type Command = Parameters<Parameters<typeof executeWorkflowCli>[2]['call']>[0]
  const calls: Command[] = []
  let failure: Error | undefined
  const io = { source: async () => ({ source, validation: validateSource(source) }), json: async () => ({}), call: async (command: Command) => { calls.push(command); if (failure) throw failure; return { accepted: command } } }
  const registry = new CliRegistry()
  await registerPluginCommands(registry, async (path, input) => {
    if (path === '/api/cli/commands') return { commands: pluginCliInventory(manifests) }
    assert.equal(path, '/api/cli/execute')
    const routed = resolvePluginCliCommand(manifests, input)
    assert.equal(routed.componentId, 'collaboration-workflow')
    return { result: await executeWorkflowCli(routed.input.action, routed.input.values, io) }
  })
  const validated = await registry.run(['business', 'workflow', 'validate', '--source-file', '/selected/feature.ts', '--json'], 'teams')
  assert.equal(validated.exitCode, 0)
  await assert.rejects(registry.run(['business', 'workflow', 'shared', 'publish', '--source-file', '/selected/feature.ts', '--version', '1.0.0', '--operation-id', 'p1', '--expected-revision', '0', '--actor', 'owner'], 'teams'), /unknown option/)
  assert.equal(calls.length, 0, 'spoofed identity cannot reach owner calls')
  const snapshotArgs = ['business', 'workflow', 'trial', 'snapshot', 'create', '--project', 'project-one', '--team', 'team', '--snapshot', 'draft-one', '--source-file', '/selected/feature.ts', '--operation-id', 'draft-snapshot-operation', '--json']
  assert.equal((await registry.run(snapshotArgs, 'teams')).exitCode, 0)
  assert.equal(calls[0].action, 'trial.snapshot.create')
  if (calls[0].action === 'trial.snapshot.create') { assert.equal(calls[0].snapshotId, 'draft-one'); assert.equal(calls[0].operationId, 'draft-snapshot-operation'); assert.equal(calls[0].projectId, 'project-one'); assert.equal(calls[0].source, source) }
  assert.equal((await registry.run(['business', 'workflow', 'trial', 'snapshot', 'read', '--project', 'project-one', '--team', 'team', '--snapshot', 'draft-one', '--json'], 'teams')).exitCode, 0)
  assert.equal(calls[1].action, 'trial.snapshot.read')
  assert.equal((await registry.run(['business', 'workflow', 'proposal', 'submit', '--project', 'project-one', '--team', 'team', '--template', 'feature-delivery', '--version', '1.0.0', '--basis-sha256', 'a'.repeat(64), '--source-file', '/selected/feature.ts', '--operation-id', 'prop-1', '--expected-revision', '1', '--json'], 'teams')).exitCode, 0)
  assert.equal(calls[2].action, 'proposal.submit')
  assert.equal((await registry.run(['business', 'workflow', 'proposal', 'list', '--project', 'project-one', '--team', 'team', '--template', 'feature-delivery', '--json'], 'teams')).exitCode, 0)
  assert.equal(calls[3].action, 'proposal.list')
  assert.equal((await registry.run(['business', 'workflow', 'proposal', 'read', '--project', 'project-one', '--team', 'team', '--proposal', 'prop-1', '--json'], 'teams')).exitCode, 0)
  assert.equal(calls[4].action, 'proposal.read')
  calls.length = 0
  const args = ['business', 'workflow', 'shared', 'publish', '--source-file', '/selected/feature.ts', '--version', '1.0.0', '--operation-id', 'p1', '--expected-revision', '0', '--json']
  assert.equal((await registry.run(args, 'teams')).exitCode, 0)
  const publication = calls.at(0)!
  assert.equal(publication.action, 'shared.template.publish')
  if (publication.action === 'shared.template.publish') { assert.equal(publication.operationId, 'p1'); assert.equal(publication.template.id, 'feature-delivery'); assert.equal(publication.expectedRevision, 0) }
  calls.length = 0
  assert.equal((await registry.run(['business', 'workflow', 'list', '--project', 'project-one', '--include-deleted', '--query', 'feat', '--json'], 'teams')).exitCode, 0)
  assert.deepEqual(calls[0], { action: 'project.template.list', projectId: 'project-one', includeDeleted: true, query: 'feat' })
  assert.equal((await registry.run(['business', 'workflow', 'read', '--project', 'project-one', '--template', 'feature', '--revision', '2', '--json'], 'teams')).exitCode, 0)
  assert.deepEqual(calls[1], { action: 'project.template.read', projectId: 'project-one', templateId: 'feature', revision: 2 })
  assert.equal((await registry.run(['business', 'workflow', 'publish', '--project', 'project-one', '--file', '/selected/feature.json', '--set-default', '--json'], 'teams')).exitCode, 0)
  const publishedProject = calls.at(2)!
  assert.equal(publishedProject.action, 'project.template.publish')
  if (publishedProject.action === 'project.template.publish') { assert.equal(publishedProject.projectId, 'project-one'); assert.equal(publishedProject.setDefault, true); assert.equal(publishedProject.source, source) }
  assert.equal((await registry.run(['business', 'workflow', 'delete', '--project', 'project-one', '--template', 'bug', '--clear-default', '--json'], 'teams')).exitCode, 0)
  assert.deepEqual(calls[3], { action: 'project.template.delete', projectId: 'project-one', templateId: 'bug', clearDefault: true })
  assert.equal((await registry.run(['business', 'workflow', 'set-default', '--project', 'project-one', '--template', 'feature', '--json'], 'teams')).exitCode, 0)
  assert.deepEqual(calls[4], { action: 'project.template.set-default', projectId: 'project-one', templateId: 'feature' })
  assert.equal((await registry.run(['business', 'workflow', 'validate', '--file', '/selected/feature.json', '--json'], 'teams')).exitCode, 0)
  assert.equal((await registry.run(['business', 'workflow', 'layout', '--file', '/selected/feature.json', '--json'], 'teams')).exitCode, 0)
  assert.equal(calls[5].action, 'definition.layout')
  failure = Object.assign(new Error('not a team administrator'), { status: 403 })
  assert.equal((await registry.run(args, 'teams')).exitCode, 1)
  failure = new Error('connection closed after write')
  const before = calls.length
  assert.equal((await registry.run(args, 'teams')).exitCode, 3)
  assert.equal(calls.length, before + 1, 'unknown publication is never automatically retried')
  assert.throws(() => resolvePluginCliCommand(manifests, { componentId: 'collaboration-workflow', commandId: 'publish', values: {}, action: 'something-else' }), /request fields/)
})

caseTest('collaboration-workflow manifest cliScopeResolver covers every browsing and authoring command granted by configuration sessions', {
  category: 'unit',
  reason: 'Prevents HTTP 403 CLI scope exceeds its Owner declaration when bound workflow configuration sessions invoke shared-authoring-read or browsing commands through client-core.',
}, async () => {
  const { resolvePluginCliScope } = await import('../../../../framework/client/plugins/src/cli-commands.js')
  const { workflowAssistantCliResolver } = await import('../../../domain/collaboration-workflow/src/assistant-contributions.js')
  const rawManifest = JSON.parse(await readFile(new URL('../../../domain/collaboration-workflow/manifest.json', import.meta.url), 'utf8')).client as FeatureBundleManifest
  assert.deepEqual(rawManifest.cliScopeResolver, workflowAssistantCliResolver, 'manifest.json cliScopeResolver stays aligned with workflowAssistantCliResolver')
  const manifest: FeatureBundleManifest = { ...rawManifest, cliCommands: collaborationCommands }
  for (const granted of [
    ['shared-authoring-read', 'shared-templates', 'shared-template-read', 'validate', 'layout'],
    ['shared-authoring-read', 'shared-templates', 'shared-template-read', 'shared-draft-save', 'shared-template-publish', 'trial-snapshot-create', 'trial-snapshot-read', 'validate', 'layout', 'edit'],
    ['authoring-read', 'shared-templates', 'shared-template-read', 'shared-template-publish', 'templates', 'template-read', 'standard-read', 'trial-snapshot-create', 'trial-snapshot-read', 'proposal-submit', 'proposal-list', 'proposal-read', 'operation', 'draft-save', 'validate', 'layout', 'edit'],
  ]) {
    const scope = await resolvePluginCliScope(
      [manifest],
      { componentId: 'collaboration-workflow', reference: { requestId: '11111111-1111-4111-8111-111111111111' } },
      async (componentId, input) => {
        assert.equal(componentId, 'collaboration-workflow')
        assert.equal((input as { action: string }).action, 'assistant.cli.scope')
        return { contractVersion: 1, revision: 'rev-1', commands: granted.map(commandId => ({ componentId: 'collaboration-workflow', commandId })) }
      },
    )
    assert.deepEqual(scope?.commands.map(c => c.commandId), granted)
  }
})

caseTest('workflow CLI exposes authoring access, list and work lifecycle for project and shared templates without expanding scope grants', { category: 'unit', reason: 'Verify all 4 newly exposed authoring lifecycle CLI commands map cleanly to project and shared Owner actions while rejecting scope conflicts and preserving existing cliScopeResolver boundaries.' }, async () => {
  const validated = checkedCliContributions(collaborationCommands)
  assert.equal(validated.length, 28)
  assert.equal(validated.some(item => item.id === 'publish'), false)
  const calls: Array<Record<string, unknown>> = []
  const io = {
    source: async () => { throw new Error('unexpected source load') },
    json: async () => { throw new Error('unexpected json load') },
    call: async (command: Parameters<Parameters<typeof executeWorkflowCli>[2]['call']>[0]) => { calls.push(command as unknown as Record<string, unknown>); return { ok: true } },
  }

  assert.equal((await executeWorkflowCli('cli.authoring-access', { team: 't1', project: 'p1', template: 'tpl-1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'template.authoring-access', teamId: 't1', projectId: 'p1', templateId: 'tpl-1' })

  assert.equal((await executeWorkflowCli('cli.authoring-access', { shared: true, template: 'tpl-1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'shared.template.authoring-access', scope: {}, templateId: 'tpl-1' })
  assert.equal((await executeWorkflowCli('cli.authoring-access', { shared: true, team: 't1', template: 'tpl-1' }, io)).status, 'rejected')

  assert.equal((await executeWorkflowCli('cli.authoring-list', { team: 't1', project: 'p1', template: 'tpl-1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'authoring.list', teamId: 't1', projectId: 'p1', templateId: 'tpl-1' })

  assert.equal((await executeWorkflowCli('cli.authoring-list', { shared: true, team: 't1', project: 'p1', template: 'tpl-1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'shared.authoring.list', teamId: 't1', projectId: 'p1', templateId: 'tpl-1' })

  assert.equal((await executeWorkflowCli('cli.authoring-work-read', { kind: 'options', team: 't1', project: 'p1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'authoring.work.options', teamId: 't1', projectId: 'p1' })

  assert.equal((await executeWorkflowCli('cli.authoring-work-read', { kind: 'get', shared: true, team: 't1', project: 'p1', request: 'req-1' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'shared.authoring.work.get', teamId: 't1', projectId: 'p1', requestId: 'req-1' })
  assert.equal((await executeWorkflowCli('cli.authoring-work-read', { kind: 'get', team: 't1', project: 'p1', request: 'req-1', input: '{"requestId":"req-1"}' }, io)).status, 'rejected')

  const largePrepareInput = JSON.stringify({
    instruction: 'x'.repeat(9000),
    basis: { kind: 'shared', source: 'export default defineWorkflow({})', manifest: { id: 'tpl-1' }, expectedRevision: 0 },
    directory: { bindingId: 'default', expectedRevision: 1 },
    owner: { adapterId: 'chrys', instanceId: 'local', environment: 'local' },
    configuration: { role: 'default', model: 'default' },
  })
  assert.equal((await executeWorkflowCli('cli.authoring-work-write', { kind: 'prepare', shared: true, team: 't1', project: 'p1', 'operation-id': 'req-2', input: largePrepareInput }, io)).status, 'ok')
  assert.equal(calls.at(-1)?.action, 'shared.authoring.work.prepare')
  assert.equal(calls.at(-1)?.requestId, 'req-2')

  assert.equal((await executeWorkflowCli('cli.authoring-work-write', { kind: 'start', team: 't1', project: 'p1', 'operation-id': 'req-2' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'authoring.work.start', teamId: 't1', projectId: 'p1', requestId: 'req-2' })

  assert.equal((await executeWorkflowCli('cli.authoring-work-write', { kind: 'reconcile', shared: true, team: 't1', project: 'p1', 'operation-id': 'req-2' }, io)).status, 'ok')
  assert.deepEqual(calls.at(-1), { action: 'shared.authoring.work.reconcile', teamId: 't1', projectId: 'p1', requestId: 'req-2' })

  assert.equal((await executeWorkflowCli('cli.authoring-work-write', { kind: 'start', team: 't1', project: 'p1', 'operation-id': 'req-2', input: '{"requestId":"other"}' }, io)).status, 'rejected')
})
