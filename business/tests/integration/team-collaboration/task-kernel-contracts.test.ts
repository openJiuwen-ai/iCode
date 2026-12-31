// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import Ajv from 'ajv'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { checkedTaskKernelCommand, isTaskKernelCommand, type TaskView } from '../../../domain/team-collaboration/contracts/task-kernel.js'
import { taskKernelCliCommand, executeTaskKernelCli } from '../../../domain/team-collaboration/src/client/task-kernel-cli.js'
import { TaskCliTransitionGuard } from '../../../domain/team-collaboration/src/client/task-transition-guard.js'
import { checkedTaskConfigurationEffective } from '../../../domain/team-collaboration/contracts/task-configuration.js'
import { executeConfigurationCli, configurationCliCommand, taskConfigurationCli } from '../../../domain/team-collaboration/src/client/task-configuration-cli.js'
import { checkedCliContributions } from '../../../../framework/shared/plugin-validation/cli-contribution.js'

caseTest('personal task discovery validates the participant filter in its public contract and CLI schema', { category: 'unit', reason: 'The optional participant filter must share the strict identifier and JSON schema boundary used by task discovery.' }, async () => {
  const command = { contractVersion: 1, action: 'task.list', scope: { projectId: 'project-a' }, input: { limit: 20, participantId: 'member-a' } }
  assert.deepEqual(checkedTaskKernelCommand(command), command)
  for (const participantId of ['', null, 10, ['member-a']]) assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...command.input, participantId } }), /invalid/i)
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const actions = Object.assign({}, ...taskKernelCliContributions.map(item => item.documentation?.actions)), ajv = new Ajv()
  assert.equal(ajv.validate(actions['task.list'].inputSchema, { scope: command.scope, input: command.input }), true, ajv.errorsText())
  const personal = {...command,input:{...command.input,includePersonalWork:true}}
  assert.deepEqual(checkedTaskKernelCommand(personal),personal)
  assert.equal(ajv.validate(actions['task.list'].inputSchema,{scope:personal.scope,input:personal.input}),true,ajv.errorsText())
  for (const input of [{limit:20,includePersonalWork:true}, {...personal.input,limit:21}, {...personal.input,includePersonalWork:false}]) {
    assert.throws(()=>checkedTaskKernelCommand({...command,input}),/invalid/i)
    assert.equal(ajv.validate(actions['task.list'].inputSchema,{scope:command.scope,input}),false)
  }
})

caseTest('task creation preserves a task owner independently of mapped node owners', { category: 'unit', reason: 'Explicit template creation must carry the selected task owner through the public command without forcing every node to have that owner.' }, () => {
  const command = { contractVersion: 1, action: 'task.create', operationId: 'create-assigned-task', scope: { projectId: 'project-a', taskId: 'task-a' }, input: {
    title: 'Assigned task', goal: 'Deliver', completionCriteria: 'Verified', ownerId: 'task-owner',
    flow: { nodes: [{ nodeId: 'work', title: 'Work', required: true, ownerId: 'node-owner' }], edges: [] },
  } }
  assert.deepEqual(checkedTaskKernelCommand(command), command)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...command.input, ownerId: '' } }), /invalid/i)
})

caseTest('task list and detail CLI schemas require the same snapshot summary', { category: 'unit', reason: 'The strict public output schemas must accept the new response and reject missing, invalid or private summary fields.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const actions = Object.assign({}, ...taskKernelCliContributions.map(item => item.documentation?.actions))
  const schemas = new Ajv(), summary = { activeRequiredNodeCount: 2, completedRequiredNodeCount: 1, notApplicableRequiredNodeCount: 1, resultCount: 3 }
  const view = { contractVersion: 1, subject: 'owner', access: 'member', task: {}, nodes: [], summary, requirement: {}, flow: {}, policy: {}, snapshotCursor: 'opaque', readSequence: 4 }
  for (const action of ['task.view.get', 'task.context.get', 'task.list']) {
    const value = action === 'task.list' ? { contractVersion: 1, tasks: [{ summary, readSequence: 4 }], nextCursor: null, hasMore: false } : { ...view, ...(action === 'task.context.get' ? { work: {} } : {}) }
    const schema = actions[action].outputSchema
    assert.equal(schemas.validate(schema, { status: 'ok', value }), true, schemas.errorsText())
    const target = (response: typeof value): Record<string, unknown> => action === 'task.list' ? (response as { tasks: Record<string, unknown>[] }).tasks[0] : response
    const withoutSummary = structuredClone(value); delete target(withoutSummary).summary
    assert.equal(schemas.validate(schema, { status: 'ok', value: withoutSummary }), false)
    const withoutSequence = structuredClone(value); delete target(withoutSequence).readSequence
    assert.equal(schemas.validate(schema, { status: 'ok', value: withoutSequence }), false)
    for (const invalid of [{ ...summary, resultCount: -1 }, { ...summary, completedRequiredNodeCount: 1.5 }, { ...summary, privatePath: '/private/session' }]) {
      const changed = structuredClone(value); target(changed).summary = invalid
      assert.equal(schemas.validate(schema, { status: 'ok', value: changed }), false)
    }
  }
})

caseTest('effective configuration requests cannot inject identity or team scope', { category: 'unit', reason: 'The service must obtain the team and caller from authoritative project access instead of trusting command fields.' }, () => {
  const command = { contractVersion: 1, action: 'task.configuration.effective', projectId: 'project-a' }
  assert.deepEqual(checkedTaskConfigurationEffective(command), command)
  for (const value of [{ ...command, teamId: 'other' }, { ...command, subject: 'owner' }, { ...command, projectId: '../invalid' }, { ...command, contractVersion: 2 }]) assert.throws(() => checkedTaskConfigurationEffective(value), /invalid configuration command/)
})


caseTest('configuration CLI asserts session scope and forwards authority without replacing service permissions', { category: 'unit', reason: 'Explicit project selection must preserve the original identity fence and reach service authorization; errors remain explicit rather than becoming empty configuration.' }, async () => {
  const context = { contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'project-a' }, authority: { subject: 'owner', serviceBindingId: `sha256:${'a'.repeat(64)}` }, source: { sessionId: 'native-session', cwd: '/selected/project', owner: { adapterId: 'chrys', instanceId: 'selected-installation', environment: 'local' } }, locator: { componentId: 'team-collaboration', requestId: 'request-a' } }
  const command = { action: 'task-configuration.cli.read' as const, values: { kind: 'task.configuration.effective', input: '{}', context: JSON.stringify(context) } }
  assert.deepEqual(configurationCliCommand(command), { contractVersion: 1, action: 'task.configuration.effective', projectId: 'project-a' })
  assert.deepEqual(configurationCliCommand({ ...command, values: { ...command.values, input: JSON.stringify({ projectId: 'project-b' }) } }), {contractVersion:1,action:'task.configuration.effective',projectId:'project-b'})
  assert.throws(() => configurationCliCommand({ ...command, values: { ...command.values, input: JSON.stringify({ scope: { projectId: 'project-b', teamId: 'team' } }) } }))
  assert.throws(() => configurationCliCommand({ ...command, values: { ...command.values, context: '{}' } }), /bound work context/)
  for (const invalid of [{ ...context, scope: {} }, { ...context, locator: { ...context.locator, componentId: 'data-platform' } }]) assert.throws(() => configurationCliCommand({ ...command, values: { ...command.values, context: JSON.stringify(invalid) } }), /bound work context/)
  let calls = 0
  const invalid = await executeConfigurationCli({ ...command, values: { ...command.values, input: JSON.stringify({ projectId: 'project-b' }) } }, async (forwarded, binding) => { calls++; assert.deepEqual(binding, context); assert.equal((forwarded as {projectId:string}).projectId,'project-b'); throw Object.assign(new Error('Target project denied'),{status:403}) })
  assert.equal(invalid.status, 'rejected'); assert.equal(calls, 1)
  if(invalid.status==='rejected')assert.equal(invalid.error.message,'Target project denied')
  const result = await executeConfigurationCli(command, async (forwarded, binding) => {
    calls++; assert.deepEqual(binding, context); assert.deepEqual(forwarded, configurationCliCommand(command)); throw Object.assign(new Error('Account changed'), { status: 403 })
  })
  assert.equal(calls, 2); assert.deepEqual(result, { status: 'rejected', error: { code: 'permission-denied', message: 'Account changed' } })
  const unknown = await executeConfigurationCli(command, async () => { throw new Error('connection lost') })
  assert.equal(unknown.status, 'unknown'); assert.ok('error' in unknown && unknown.error.code === 'result-unknown')
})

caseTest('configuration CLI keeps the operation identity and rejects undeclared fields', { category: 'unit', reason: 'The CLI must preserve retry identity without allowing its JSON payload to replace authenticated envelope fields.' }, () => {
  const input = { action: 'task-configuration.cli.write' as const, values: { kind:'task.configuration.project.adopt','operation-id':'operation-1', input: JSON.stringify({ scope: { teamId: 'team', projectId: 'project' }, input:{expectedRevision:0,catalogDigest:'a'.repeat(64)} }) } }
  assert.equal((configurationCliCommand(input) as { operationId: string }).operationId, 'operation-1')
  assert.throws(() => configurationCliCommand({ ...input, values: { ...input.values, input: JSON.stringify({ operationId: 'forged' }) } }), /invalid configuration CLI/)
  assert.throws(() => configurationCliCommand({ ...input, values: { ...input.values, kind: 'task.configuration.effective' } }), /invalid configuration CLI/)
  assert.equal(taskConfigurationCli.length, 2)
  checkedCliContributions(taskConfigurationCli)
  for (const contribution of taskConfigurationCli) for (const [kind, documentation] of Object.entries(contribution.documentation?.actions ?? {})) for (const example of documentation.examples) {
    const command = configurationCliCommand({ action: contribution.action as 'task-configuration.cli.read' | 'task-configuration.cli.write', values: example.values }) as {action:string}
    assert.equal(command.action, kind)
  }
})

caseTest('task contract rejects injected identity and constrains selected result and cursor', { category: 'unit', reason: 'Authenticated task commands must reject untrusted authority fields and must bound the references and cursor accepted by the service.' }, () => {
  const command = { contractVersion: 1, action: 'node.complete', operationId: 'op-1', scope: { projectId: 'project', taskId: 'task', nodeId: 'node' }, expected: { taskRevision: 3, nodeRevision: 2, roundId: 'round' }, input: { resultRefs: [{ resultId: 'result', version: 1 }], reason: 'Reviewed' } }
  assert.equal(isTaskKernelCommand(command), true)
  assert.deepEqual(checkedTaskKernelCommand(command), command)
  for (const candidate of [
    { ...command, actorId: 'owner' },
    { ...command, scope: { ...command.scope, principal: 'owner' } },
    { ...command, expected: { ...command.expected, canManage: true } },
    { ...command, input: { ...command.input, approvedBy: 'owner' } },
    { ...command, input: { ...command.input, resultRefs: [{ resultId: 'result', version: 0 }] } },
    { ...command, input: { ...command.input, resultRefs: [{ resultId: 'result', version: 1 }, { resultId: 'result', version: 1 }] } },
  ]) assert.throws(() => checkedTaskKernelCommand(candidate), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ contractVersion: 1, action: 'task.changes.list', scope: { projectId: 'p', taskId: 't' }, input: { cursor: 'safe', limit: 201 } }), /invalid task command/)
  const basis = { nodeId: 'node', nodeRevision: 2, roundId: 'round' }
  const flow = { contractVersion: 1, action: 'task.flow.apply', operationId: 'flow-op', scope: { projectId: 'p', taskId: 't' }, expected: { taskRevision: 1 }, input: { reason: 'Expand', expectedNodes: [basis], nodes: [{ nodeId: 'new', title: 'New node', required: true, ownerId: null, impact: 'keep' }], edges: [] } }
  assert.deepEqual(checkedTaskKernelCommand(flow), flow, 'the baseline may include a node omitted from the candidate flow')
  assert.throws(() => checkedTaskKernelCommand({ ...flow, input: { ...flow.input, expectedNodes: [] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...flow, input: { ...flow.input, expectedNodes: [basis, basis] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...flow, input: { ...flow.input, expectedNodes: [{ ...basis, actor: 'forged' }] } }), /invalid task command/)
  const requirements = { contractVersion: 1, action: 'task.requirements.propose', operationId: 'requirements-op', scope: flow.scope, expected: flow.expected, input: { goal: 'Goal', completionCriteria: 'Criteria', reason: 'Change', impacts: [], expectedNodes: [basis], proposalId: 'proposal' } }
  assert.deepEqual(checkedTaskKernelCommand(requirements), requirements)
  const requirementsWithoutImpacts = { contractVersion: 1, action: 'task.requirements.apply', operationId: 'requirements-omit-impacts', scope: flow.scope, expected: flow.expected, input: { goal: 'Goal', scope: 'Clarified scope', completionCriteria: 'Criteria', reason: 'Change', expectedNodes: [basis] } }
  assert.deepEqual(checkedTaskKernelCommand(requirementsWithoutImpacts), requirementsWithoutImpacts)
  assert.throws(() => checkedTaskKernelCommand({ ...requirements, input: { ...requirements.input, impacts: [{ nodeId: 'node', impact: 'invalid' }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...requirements, input: { ...requirements.input, expectedNodes: [{ ...basis, roundId: '' }] } }), /invalid task command/)
  assert.equal(isTaskKernelCommand({ action: 'node.complete', taskId: 'old-workspace-task' }), false)
})

caseTest('task CLI keeps operation identity separate from strict JSON payload', { category: 'unit', reason: 'The CLI must dispatch only declared task commands and preserve the original operation identity for safe outcome reconciliation.' }, () => {
  const input = { action: 'unified-task.cli.write' as const, values: { kind: 'progress.append', 'operation-id': 'stable-operation', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: { entryId: 'e', roundId: 'r', text: 'Progress', requirementRevision: 1, flowRevision: 1 } }) } }
  const command = taskKernelCliCommand(input)
  if (command.action !== 'progress.append') throw new Error('unexpected command')
  assert.equal(command.operationId, 'stable-operation')
  assert.equal(command.action, 'progress.append')
  assert.throws(() => taskKernelCliCommand({ ...input, values: { ...input.values, actorId: 'forged' } }), /invalid task CLI/)
  assert.throws(() => taskKernelCliCommand({ ...input, values: { ...input.values, input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, operationId: 'different' }) } }), /invalid task CLI/)
  assert.throws(() => taskKernelCliCommand({ ...input, values: { ...input.values, kind: 'task.view.get' } }), /invalid task CLI/)
})

caseTest('task type CLI exposes in-place changes and requires a pinned preview for explicit default template adoption', { category: 'unit', reason: 'The strict action parser and directed help must preserve scope, revision, operation identity and the default of keeping the current flow.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const actions = Object.assign({}, ...taskKernelCliContributions.map(command => command.documentation?.actions))
  const body = { scope: { projectId: 'p', taskId: 't' }, expected: { taskRevision: 4 }, input: { typeKey: 'bug', reason: 'Correct classification' } }
  const parse = (input: unknown) => taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.type.change', 'operation-id': 'original-type-change', input: JSON.stringify(input) } })
  const command = parse(body)
  assert.equal(command.action, 'task.type.change')
  assert.equal('operationId' in command && command.operationId, 'original-type-change')
  assert.equal(Object.hasOwn(command.input!, 'defaultTemplate'), false)
  assert.ok(actions['task.type.preview'])
  assert.ok(actions['task.type.propose'])
  const adoption = { ...body, input: { ...body.input, configuration: { projectRevision: 0, source: 'builtin', typeRevision: 1, template: { id: 'template', version: '1.0.0', manifestSha256: 'a'.repeat(64) } }, defaultTemplate: { expectedNodes: [{ nodeId: 'node', nodeRevision: 2, roundId: 'round' }], expectedChangeSequence: 9, confirmRetirement: true } } }
  assert.equal(parse(adoption).action, 'task.type.change')
  const schemas = new Ajv()
  assert.equal(schemas.validate(actions['task.type.change'].inputSchema, adoption), true)
  for (const value of [
    { ...body, input: { ...body.input, defaultTemplate: adoption.input.defaultTemplate } },
    { ...adoption, input: { ...adoption.input, actorId: 'forged' } },
    { ...adoption, input: { ...adoption.input, defaultTemplate: { ...adoption.input.defaultTemplate, expectedChangeSequence: -1 } } },
    { ...adoption, input: { ...adoption.input, configuration: { ...adoption.input.configuration, template: { ...adoption.input.configuration.template, version: 'latest' } } } },
    { ...body, scope: { ...body.scope, taskId: '' } },
  ]) assert.throws(() => parse(value), /invalid task command/)
})

caseTest('documented task CLI examples are accepted by their actual command validator', { category: 'unit', reason: 'Help examples must remain usable with the registered action and operation envelope.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const schemas = new Ajv({ allErrors: true })
  for (const contribution of taskKernelCliContributions) {
    for (const [kind, documentation] of Object.entries(contribution.documentation?.actions ?? {})) {
      for (const example of documentation.examples) {
        assert.equal(example.values.kind, kind)
        const validate = schemas.compile(documentation.inputSchema)
        const command = taskKernelCliCommand({ action: contribution.action as 'unified-task.cli.read' | 'unified-task.cli.write', values: example.values })
        const hasFlatQuery = ['query', 'limit', 'cursor'].some(field => Object.hasOwn(example.values, field))
        const payload = hasFlatQuery ? { scope: command.scope, input: command.input } : JSON.parse(String(example.values.input))
        assert.equal(validate(payload), true, `${kind}: ${schemas.errorsText(validate.errors)}`)
        assert.equal(command.action, kind)
      }
    }
  }
  const actions = Object.assign({}, ...taskKernelCliContributions.map(command => command.documentation?.actions))
  for (const [kind, input] of [
    ['task.list', { scope: { projectId: 'p' }, input: { limit: 20, templateId: 't' } }],
    ['node.action.request', { scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, expected: { taskRevision: 1, nodeRevision: 1, roundId: 'r' }, input: { requestId: 'q', kind: 'complete', reason: 'Done' } }],
    ['task.action.request', { scope: { projectId: 'p', taskId: 't' }, expected: { taskRevision: 1 }, input: { requestId: 'q', kind: 'reopen', reason: 'Redo' } }],
  ] as const) {
    assert.equal(schemas.validate(actions[kind].inputSchema, input), false, `${kind} schema rejected invalid input`)
    const effect = kind === 'task.list' ? 'read' : 'write'
    assert.throws(() => taskKernelCliCommand({ action: `unified-task.cli.${effect}`, values: { kind, input: JSON.stringify(input), ...(effect === 'write' ? { 'operation-id': 'op' } : {}) } }))
  }
})

caseTest('task CLI help exposes configured-task confirmation and shared template inputs', { category: 'unit', reason: 'The published action schemas must accept the actual configured-task command contract.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const actions = Object.assign({}, ...taskKernelCliContributions.map(command => command.documentation?.actions))
  const schemas = new Ajv({ allErrors: true })
  for (const kind of ['node.complete', 'node.applicability.decide', 'node.action.decide', 'task.flow.apply', 'task.change.decide']) {
    const body = JSON.parse(String(actions[kind].examples[0].values.input))
    body.input.taskGoalAchieved = true
    assert.equal(schemas.validate(actions[kind].inputSchema, body), true, kind)
    assert.equal(taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind, input: JSON.stringify(body), 'operation-id': 'op' } }).action, kind)
  }
  const body = { scope: { projectId: 'p' }, input: { title: 'Task', goal: 'Goal', completionCriteria: 'Done', templateRef: { kind: 'shared', id: 'template', version: '1.0.0', manifestSha256: 'a'.repeat(64), nodeMapping: [{ templateNodeId: 'source', nodeId: 'node' }] }, flow: { nodes: [{ nodeId: 'node', title: 'Work', required: true }], edges: [] } } }
  assert.equal(schemas.validate(actions['task.create'].inputSchema, body), true)
  assert.equal(taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.create', input: JSON.stringify(body), 'operation-id': 'op' } }).action, 'task.create')
})

caseTest('material CLI help examples retain the actual fixed version and command envelope', { category: 'unit', reason: 'Protects discoverable material inputs against the production validator and JSON Schema.' }, async () => {
  const { taskMaterialCli, taskMaterialCliCommand } = await import('../../../domain/team-collaboration/src/client/task-materials.js')
  const { checkedTaskMaterialCommand } = await import('../../../domain/team-collaboration/contracts/task-materials.js')
  const schemas = new Ajv()
  for (const contribution of taskMaterialCli) for (const example of contribution.documentation!.examples) {
    const body = JSON.parse(String(example.values.input))
    assert.equal(schemas.validate(contribution.documentation!.inputSchema, body), true, contribution.id)
    if (!['task.material.upload-local', 'task.material.download', 'task.material.deliver'].includes(contribution.action)) {
      assert.equal(checkedTaskMaterialCommand({ ...body, ...(contribution.effect === 'write' ? { operationId: example.values['operation-id'] } : {}) }).action, contribution.action)
    } else {
      assert.equal(taskMaterialCliCommand({ action: contribution.action, values: example.values }).action, contribution.action)
    }
  }
})

caseTest('session and relation CLI examples use fixed routes and preserve request identity', { category: 'unit', reason: 'Help must provide the exact business scope without allowing an arbitrary action or replacing the original request.' }, async () => {
  const { taskExtensionCli, executeTaskExtensionCli } = await import('../../../domain/team-collaboration/src/client/task-extension-cli.js')
  assert.equal(taskExtensionCli.some(item => /task\.session\.(capture|import|revoke|snapshot)/.test(item.action)), false)
  for (const action of ['get','link','unlink','fork.prepare','fork.load','fork.get','fork.open']) assert.ok(taskExtensionCli.some(item => item.action === `task-extension.cli.task.session.${action}`))
  const schemas = new Ajv()
  for (const contribution of taskExtensionCli) for (const example of contribution.documentation!.examples) {
    const body = JSON.parse(String(example.values.input))
    assert.equal(schemas.validate(contribution.documentation!.inputSchema, body), true, contribution.id)
    let forwarded: Record<string, unknown> | undefined
    const result = await executeTaskExtensionCli({ action: contribution.action, values: example.values }, async value => { forwarded = value; return { accepted: true } })
    assert.equal(result.status, 'ok', contribution.id)
    assert.equal(forwarded?.action, body.action)
    if (contribution.effect === 'write') {
      const properties = contribution.documentation!.inputSchema.properties as Record<string, unknown>
      const identity = ['requestId', 'operationId'].filter(field => Object.hasOwn(properties, field))
      assert.equal(identity.length, 1, contribution.id)
      assert.equal(forwarded?.[identity[0]], example.values['operation-id'], contribution.id)
      assert.equal(schemas.validate(contribution.documentation!.inputSchema, forwarded), true, contribution.id)
    }
  }
})

caseTest('task replica keeps unread changes when a receipt arrives first and ignores old projections', { category: 'unit', reason: 'Out-of-order responses and a local write must not skip another member’s event or overwrite newer task and node revisions.' }, async () => {
  const { TaskReplica } = await import('../../../domain/team-collaboration/contracts/task-replica.js')
  const task = { projectId: 'p', taskId: 't', displayKey: 'T-test', title: 'T', purpose: 'ordinary' as const, typeKey: 'default' as const, typeName: '普通任务', templateRef: null, ownerId: 'a', revision: 1, requirementRevision: 1, flowRevision: 1, policyRevision: 1, cycle: 1, status: 'in-progress' as const, started: true, activeDecisionId: null, createdBy: 'a', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
  const node = { nodeId: 'n', title: 'Node', ownerId: 'a', required: true, active: true, revision: 1, round: { roundId: 'r', roundNo: 1, cycle: 1, state: 'in-progress' as const, decisionId: null, applicabilityDecisionId: null } }
  const otherNode = { ...node, nodeId: 'other', ownerId: 'b' }
  const requirement = { revision: 1, goal: 'goal', scope: '', completionCriteria: 'criteria', reason: 'initial' }
  const flow = { revision: 1, nodes: [node, otherNode].map(item => ({ nodeId: item.nodeId, title: item.title, required: item.required, ownerId: item.ownerId, impact: 'keep' as const, join: 'all' as const })), edges: [], reason: 'initial' }
  const policy = { revision: 1 as const, id: 'default-single-node-v1' as const, rules: { nodeOwnerOrBusinessOwnerDirect: true as const, memberContribute: true as const, assignment: 'member' as const, memberFlow: 'add-only' as const, businessOwnerTaskDecision: true as const, requiredResult: true as const, dependency: 'declared-join' as const, conditional: 'owner-attested' as const, rework: 'manual' as const } }
  const summary = { activeRequiredNodeCount: 2, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 }
  const snapshot: TaskView = { contractVersion: 1, subject: 'a', access: 'member', task, nodes: [node, otherNode], summary, requirement, flow, policy, snapshotCursor: 'cursor-five', readSequence: 5 }
  const replica = new TaskReplica(snapshot)
  for (const state of ['pending', 'in-progress', 'recheck'] as const) {
    assert.equal(new TaskReplica({ ...snapshot, nodes: [{ ...node, round: { ...node.round, state } }], summary: { ...summary, activeRequiredNodeCount: 1 } }).state.view.nodes[0]!.round.state, state)
  }
  const completed = { ...node, round: { ...node.round, state: 'completed' as const, decisionId: 'completion' } }
  assert.equal(new TaskReplica({ ...snapshot, nodes: [completed, otherNode], summary: { ...summary, completedRequiredNodeCount: 1, resultCount: 1 } }).state.view.nodes[0]!.round.decisionId, 'completion')
  assert.throws(() => new TaskReplica({ ...snapshot, nodes: [{ ...completed, round: { ...completed.round, decisionId: null } }] }), /invalid bounded task node projection/)
  assert.throws(() => new TaskReplica({ ...snapshot, nodes: [{ ...node, round: { ...node.round, state: 'unrecognized' as never } }] }), /invalid bounded task node projection/)
  const bugView = { ...snapshot, task: { ...task, typeKey: 'bug' } }
  assert.equal(new TaskReplica(bugView).state.view.task.typeKey, 'bug')
  assert.throws(() => new TaskReplica({ ...bugView, task: { ...bugView.task, typeKey: 'bad type key' } }), /invalid task snapshot/)
  const newerNode = { ...node, revision: 3 }
  const projection = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, task, nodes: [newerNode], readSequence: 7 }
  assert.equal(replica.applyReceipt({ contractVersion: 1, subject: 'a', access: 'member' as const, operationId: 'my-op', state: 'committed', changeSequence: 7, data: { task, node: newerNode, reference: {} } }, projection), true)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.equal(replica.state.view.summary, null)
  assert.throws(() => replica.applyParts({ ...projection, subject: 'another-user' }), /scope changed/)
  assert.throws(() => replica.applyReceipt({ contractVersion: 1, subject: 'another-user', access: 'member' as const, operationId: 'foreign-op', state: 'committed', changeSequence: 7, data: { task, reference: {} } }, projection), /receipt and task projection do not match/)
  assert.equal(replica.applyParts({ contractVersion: 1, subject: 'a', access: 'member' as const, task, nodes: [{ ...node, revision: 2 }], readSequence: 6 }), false)
  assert.equal(replica.state.view.nodes[0]!.revision, 3)
  assert.equal(replica.state.view.summary, null)
  const event = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 6, kind: 'progress', reference: { nodeId: 'other' } }], nextCursor: 'cursor-six', hasMore: true, readSequence: 6 }
  assert.throws(() => replica.consumePage('cursor-five', event), /projections are required/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.throws(() => replica.consumePage('cursor-five', event, { contractVersion: 1, subject: 'a', access: 'member' as const, task, nodes: [{ ...otherNode, revision: 2 }], readSequence: 6 }), /fresh affected task projections/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.throws(() => replica.consumePage('cursor-five', event, { contractVersion: 1, subject: 'a', access: 'member' as const, task, nodes: [newerNode], readSequence: 7 }), /missing affected task node/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.equal(replica.consumePage('cursor-five', event, { contractVersion: 1, subject: 'a', access: 'member' as const, task, nodes: [{ ...otherNode, revision: 2 }], readSequence: 7 }), true)
  assert.equal(replica.state.view.nodes[0]!.revision, 3)
  assert.equal(replica.state.view.nodes[1]!.revision, 2)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-six')
  assert.equal(replica.state.view.summary, null)
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [6])
  assert.equal(replica.consumePage('cursor-five', event, projection), false)
  assert.equal(replica.consumePage('cursor-six', { ...event, changes: [{ sequence: 7, kind: 'progress', reference: {} }], nextCursor: 'cursor-seven', hasMore: false, readSequence: 7 }, projection), true)
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [6, 7])
  replica.acknowledgeChanges(6)
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [7])
  assert.throws(() => replica.acknowledgeChanges(6), /unknown pending task change/)
  const changedTask = { ...task, revision: 2, requirementRevision: 2 }
  assert.throws(() => replica.applyParts({ contractVersion: 1, subject: 'a', access: 'member' as const, task: changedTask, nodes: [], readSequence: 8 }), /full current view/)
  const updatedRequirement = { ...requirement, revision: 2, goal: 'new goal' }
  assert.equal(replica.applyCurrentView({ contractVersion: 1, subject: 'a', access: 'member' as const, task: changedTask, nodes: [newerNode, { ...otherNode, revision: 2 }], summary, requirement: updatedRequirement, flow, policy, snapshotCursor: 'snapshot-eight', readSequence: 8 }), true)
  assert.deepEqual(replica.state.view.requirement, updatedRequirement)
  assert.deepEqual(replica.state.view.summary, summary)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-seven')
  const requirementsEvent = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 8, kind: 'task.requirements.apply', reference: { taskId: 't' } }], nextCursor: 'cursor-eight', hasMore: false, readSequence: 8 }
  assert.throws(() => replica.consumePage('cursor-seven', requirementsEvent, { contractVersion: 1, subject: 'a', access: 'member' as const, task: changedTask, nodes: [], readSequence: 8 }), /full current view/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-seven')
  assert.equal(replica.consumePage('cursor-seven', requirementsEvent, { contractVersion: 1, subject: 'a', access: 'member' as const, task: changedTask, nodes: [newerNode, { ...otherNode, revision: 2 }], summary, requirement: updatedRequirement, flow, policy, snapshotCursor: 'snapshot-eight', readSequence: 8 }), true)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-eight')
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [7, 8])
  const inapplicable = { ...newerNode, revision: 4, round: { ...newerNode.round, state: 'not-applicable' as const, decisionId: null, applicabilityDecisionId: 'na-decision' } }
  const applicabilityEvent = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 9, kind: 'node.applicability.decide', reference: { taskId: 't', nodeId: 'n' } }], nextCursor: 'cursor-nine', hasMore: false, readSequence: 9 }
  assert.throws(() => replica.consumePage('cursor-eight', applicabilityEvent, { contractVersion: 1, subject: 'a', access: 'member', task: changedTask, nodes: [inapplicable], readSequence: 9 }), /full current view/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-eight')
  assert.equal(replica.consumePage('cursor-eight', applicabilityEvent, { contractVersion: 1, subject: 'a', access: 'member', task: changedTask, nodes: [inapplicable, { ...otherNode, revision: 2 }], summary: { ...summary, notApplicableRequiredNodeCount: 1 }, requirement: updatedRequirement, flow, policy, snapshotCursor: 'snapshot-nine', readSequence: 9 }), true)
  assert.equal(replica.state.view.nodes[0]!.round.state, 'not-applicable')
  assert.throws(() => new TaskReplica({ ...replica.state.view, summary: { ...summary, notApplicableRequiredNodeCount: 1 }, nodes: [{ ...inapplicable, round: { ...inapplicable.round, decisionId: 'misleading-completion' } }] }), /invalid bounded task node projection/)
  const reopened = { ...otherNode, revision: 3, round: { ...otherNode.round, roundId: 'new-round', roundNo: 2, state: 'pending' as const } }
  const reopenEvent = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 10, kind: 'node.action.decide', reference: { taskId: 't', nodeId: 'other', affectedNodeIds: ['n'] } }], nextCursor: 'cursor-ten', hasMore: false, readSequence: 10 }
  assert.throws(() => replica.consumePage('cursor-nine', reopenEvent, { contractVersion: 1, subject: 'a', access: 'member', task: changedTask, nodes: [reopened], readSequence: 10 }), /full current view/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-nine')
  assert.equal(replica.consumePage('cursor-nine', reopenEvent, { contractVersion: 1, subject: 'a', access: 'member', task: changedTask, nodes: [inapplicable, reopened], summary: { ...summary, notApplicableRequiredNodeCount: 1 }, requirement: updatedRequirement, flow, policy, snapshotCursor: 'snapshot-ten', readSequence: 10 }), true)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-ten')
  const directReopenEvent = { ...reopenEvent, changes: [{ sequence: 11, kind: 'node.reopen', reference: { taskId: 't', nodeId: 'other' } }], nextCursor: 'cursor-eleven', readSequence: 11 }
  assert.throws(() => replica.consumePage('cursor-ten', directReopenEvent, { contractVersion: 1, subject: 'a', access: 'member', task: changedTask, nodes: [reopened], readSequence: 11 }), /full current view/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-ten')
  const publicSnapshot: TaskView = { ...replica.state.view, summary: { ...summary, notApplicableRequiredNodeCount: 1 }, access: 'public' as const, snapshotCursor: 'public-snapshot', readSequence: 2 }
  assert.throws(() => replica.reset(publicSnapshot), /create a new replica/)
  const publicReplica = new TaskReplica(publicSnapshot)
  assert.throws(() => publicReplica.applyParts(projection), /scope changed/)
  assert.throws(() => replica.consumePage('cursor-ten', { ...event, changes: [{ sequence: 11, kind: 'progress', reference: { nodeId: 'n', body: 'x'.repeat(5000) } }], nextCursor: 'cursor-eleven', readSequence: 11 }, { ...projection, readSequence: 11 }), /reference exceeds limit/)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-ten')
  assert.throws(() => replica.applyParts({ contractVersion: 1, subject: 'a', access: 'member' as const, task: { ...task, projectId: 'other' }, nodes: [], readSequence: 9 }), /scope changed/)
})

function replicaSummarySnapshot(): TaskView {
  const task = { projectId: 'p', taskId: 't', displayKey: 'T-test', title: 'T', purpose: 'ordinary' as const, typeKey: 'default', typeName: '普通任务', templateRef: null, ownerId: 'a', revision: 1, requirementRevision: 1, flowRevision: 1, policyRevision: 1, cycle: 1, status: 'in-progress' as const, started: true, activeDecisionId: null, createdBy: 'a', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
  const node = { nodeId: 'n', title: 'Node', ownerId: 'a', required: true, active: true, revision: 1, round: { roundId: 'r', roundNo: 1, cycle: 1, state: 'in-progress' as const, decisionId: null, applicabilityDecisionId: null } }
  return { contractVersion: 1, subject: 'a', access: 'member', task, nodes: [node], summary: { activeRequiredNodeCount: 1, completedRequiredNodeCount: 0, notApplicableRequiredNodeCount: 0, resultCount: 0 }, requirement: { revision: 1, goal: 'goal', scope: '', completionCriteria: 'criteria', reason: 'initial' }, flow: { revision: 1, nodes: [{ nodeId: 'n', title: 'Node', required: true, ownerId: 'a', impact: 'keep', join: 'all' }], edges: [], reason: 'initial' }, policy: { revision: 1, id: 'default-single-node-v1', rules: { nodeOwnerOrBusinessOwnerDirect: true, memberContribute: true, assignment: 'member', memberFlow: 'add-only', businessOwnerTaskDecision: true, requiredResult: true, dependency: 'declared-join', conditional: 'owner-attested', rework: 'manual' } }, snapshotCursor: 'cursor-five', readSequence: 5 }
}

caseTest('task replica invalidates summaries after every incremental merge and restores only full snapshots', { category: 'unit', reason: 'TaskParts can advance the sequence after a result append without changing any task/node revision or carrying authoritative counts.' }, async () => {
  const { TaskReplica } = await import('../../../domain/team-collaboration/contracts/task-replica.js')
  const snapshot = replicaSummarySnapshot(), replica = new TaskReplica(snapshot)
  const parts = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, task: snapshot.task, nodes: [], readSequence: 6 }
  assert.deepEqual(replica.state.view.summary, snapshot.summary)
  const detached = replica.state; detached.view.summary!.resultCount = 100
  snapshot.summary.resultCount = 200
  assert.equal(replica.state.view.summary!.resultCount, 0, 'input snapshots and state reads cannot mutate retained counts')
  assert.equal(replica.applyParts(parts), true)
  assert.equal(replica.state.view.summary, null, 'a result-only update cannot inherit counts from the previous sequence')
  assert.equal(replica.state.view.readSequence, 6); assert.equal(replica.state.view.task.revision, snapshot.task.revision)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-five'); assert.equal(replica.state.lastChangeSequence, 5)
  assert.deepEqual(replica.state.view.nodes, snapshot.nodes)
  const current = { ...replicaSummarySnapshot(), readSequence: 6, snapshotCursor: 'snapshot-six', summary: { ...replicaSummarySnapshot().summary, resultCount: 1 } }
  assert.equal(replica.applyCurrentView(current), true)
  assert.deepEqual(replica.state.view.summary, current.summary); assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.equal(replica.applyCurrentView(replicaSummarySnapshot()), false)
  assert.deepEqual(replica.state.view.summary, current.summary, 'a late full snapshot cannot restore older counts')
  assert.equal(replica.applyParts(parts), true)
  assert.equal(replica.state.view.summary, null, 'same-sequence parts do not assert authoritative counts')
  const receipt = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, operationId: 'result-op', state: 'committed' as const, changeSequence: 6, data: { task: snapshot.task, reference: { resultId: 'result' } } }
  assert.equal(replica.applyReceipt(receipt, current), true)
  assert.deepEqual(replica.state.view.summary, current.summary); assert.equal(replica.state.view.snapshotCursor, 'cursor-five')
  assert.equal(replica.applyReceipt(receipt, parts), true); assert.equal(replica.state.view.summary, null)
  const event = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 6, kind: 'result.submit', reference: { taskId: 't', nodeId: 'n' } }], nextCursor: 'cursor-six', hasMore: false, readSequence: 6 }
  assert.equal(replica.consumePage('cursor-five', event, { ...parts, nodes: snapshot.nodes }), true)
  assert.equal(replica.state.view.summary, null); assert.equal(replica.state.view.snapshotCursor, 'cursor-six')
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [6])
  assert.equal(replica.applyCurrentView(current), true); assert.deepEqual(replica.state.view.summary, current.summary)
  assert.equal(replica.state.view.snapshotCursor, 'cursor-six'); assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [6])
  assert.equal(replica.applyParts({ ...parts, readSequence: 7 }), true); assert.equal(replica.state.view.summary, null)
  const latest = { ...current, readSequence: 7, snapshotCursor: 'snapshot-seven', summary: { ...current.summary, resultCount: 2 } }
  assert.equal(replica.reset(latest), true); assert.deepEqual(replica.state.view.summary, latest.summary)
  assert.equal(replica.state.view.snapshotCursor, 'snapshot-seven'); assert.equal(replica.state.lastChangeSequence, 7)
  assert.deepEqual(replica.state.pendingChanges.map(change => change.sequence), [6], 'resnapshot does not silently acknowledge pending records')
})

caseTest('task replica rejects invalid snapshots and incremental failures without changing summary or cursor', { category: 'unit', reason: 'Unavailable counts must stay explicit, while identity, revision, receipt and incomplete-page failures remain atomic.' }, async () => {
  const { TaskReplica } = await import('../../../domain/team-collaboration/contracts/task-replica.js')
  const snapshot = replicaSummarySnapshot(), replica = new TaskReplica(snapshot)
  const parts = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, task: snapshot.task, nodes: snapshot.nodes, readSequence: 6 }
  const unchanged = (body: () => unknown, error: RegExp) => { const before = replica.state; assert.throws(body, error); assert.deepEqual(replica.state, before) }
  for (const summary of [undefined, null, { ...snapshot.summary, resultCount: -1 }, { ...snapshot.summary, resultCount: 1.5 }, { ...snapshot.summary, resultCount: Number.NaN }, { ...snapshot.summary, completedRequiredNodeCount: 1, notApplicableRequiredNodeCount: 1 }]) {
    const invalid = { ...snapshot, summary } as unknown as TaskView
    assert.throws(() => new TaskReplica(invalid), /invalid task snapshot/)
    unchanged(() => replica.applyCurrentView(invalid), /invalid task snapshot/)
    unchanged(() => replica.reset(invalid), /invalid task snapshot/)
  }
  const sourceSyncMinimal = { ...snapshot, requirement: { revision: 1, origin: 'source-sync' as const, reason: 'source-sync' } }
  assert.equal(new TaskReplica(sourceSyncMinimal).state.view.requirement.origin, 'source-sync')
  assert.equal(new TaskReplica({ ...snapshot, requirement: { revision: 1, origin: 'source-sync' as const, reason: 'external-import', scope: '补充范围', goal: '补充目标', completionCriteria: '' } }).state.view.requirement.scope, '补充范围')
  for (const badRequirement of [
    { revision: 1, goal: 'goal', completionCriteria: 'criteria', reason: 'initial' },
    { revision: 1, scope: '', completionCriteria: 'criteria', reason: 'initial' },
    { revision: 1, goal: 'goal', scope: '', reason: 'initial' },
    { revision: 1, goal: 'goal', scope: 'x'.repeat(8001), completionCriteria: 'criteria', reason: 'initial' },
    { revision: 1, origin: 'unknown', reason: 'source-sync' },
    { revision: 1, origin: 'source-sync', reason: 'source-sync', scope: null },
    { revision: 1, origin: 'source-sync', reason: 'source-sync', scope: 'x'.repeat(8001) },
    { revision: 1, origin: 'source-sync', reason: 'source-sync', goal: 123 },
  ]) {
    const invalid = { ...snapshot, requirement: badRequirement } as unknown as TaskView
    assert.throws(() => new TaskReplica(invalid), /invalid task snapshot/)
    unchanged(() => replica.applyCurrentView(invalid), /invalid task snapshot/)
    unchanged(() => replica.reset(invalid), /invalid task snapshot/)
  }
  for (const changed of [{ ...parts, subject: 'other' }, { ...parts, access: 'public' as const }, { ...parts, task: { ...parts.task, projectId: 'other' } }]) unchanged(() => replica.applyParts(changed), /scope changed/)
  unchanged(() => replica.applyParts({ ...parts, task: { ...parts.task, revision: 2 } }), /full current view/)
  const receipt = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, operationId: 'unknown', state: 'unknown' as never, changeSequence: 6, data: { task: snapshot.task, reference: {} } }
  unchanged(() => replica.applyReceipt(receipt, parts), /receipt and task projection do not match/)
  unchanged(() => replica.acknowledgeChanges(6), /unknown pending task change/)
  const event = { contractVersion: 1 as const, subject: 'a', access: 'member' as const, changes: [{ sequence: 6, kind: 'result.submit', reference: { taskId: 't', nodeId: 'n' } }], nextCursor: 'cursor-six', hasMore: false, readSequence: 6 }
  unchanged(() => replica.consumePage('cursor-five', event, { ...parts, nodes: [] }), /missing affected task node/)
  assert.equal(replica.consumePage('wrong-cursor', event, parts), false); assert.deepEqual(replica.state.view.summary, snapshot.summary)
  assert.equal(replica.applyParts(parts), true); assert.equal(replica.state.view.summary, null)
  const unavailable = replica.state
  assert.equal(replica.applyCurrentView(snapshot), false); assert.deepEqual(replica.state, unavailable)
  assert.equal(replica.applyParts({ ...parts, readSequence: 5 }), false); assert.deepEqual(replica.state, unavailable)
  assert.equal(replica.applyParts({ ...parts, readSequence: 7, nodes: [{ ...snapshot.nodes[0], revision: 2 }] }), true)
  const newer = replica.state
  assert.equal(replica.applyParts({ ...parts, readSequence: 8 }), false, 'a higher sequence cannot roll back node revisions')
  assert.deepEqual(replica.state, newer)
  const full = { ...snapshot, nodes: newer.view.nodes, readSequence: 7, summary: { ...snapshot.summary, resultCount: 1 } }
  assert.equal(replica.consumePage('cursor-five', event, full), true)
  assert.deepEqual(replica.state.view.summary, full.summary); assert.equal(replica.state.view.snapshotCursor, 'cursor-six')
})

caseTest('task flow validates bounded graph semantics and precise template identities', { category: 'unit', reason: 'Task graph structure and trial provenance must reject invalid edges, unverifiable scope injection, and unbounded conditions before dispatch.' }, () => {
  const nodes = [
    { nodeId: 'analysis', title: 'Analyze', required: true, instructions: 'Inspect sources', inputs: 'Requirement', outputs: 'Evidence', completion: 'Review', confirmation: 'Owner' },
    { nodeId: 'build', title: 'Build', required: true, join: 'any' },
    { nodeId: 'review', title: 'Review', required: true },
  ]
  const edges = [
    { from: 'analysis', to: 'build', kind: 'dependency' },
    { from: 'build', to: 'review', kind: 'conditional', condition: { nodeId: 'build', output: 'result', equals: { status: 'ready' } } },
    { from: 'review', to: 'analysis', kind: 'rework', condition: { nodeId: 'review', output: 'result', equals: 'retry' } },
    { from: 'review', to: 'build', kind: 'information' },
  ]
  const flow = { nodes, edges }
  const base = { contractVersion: 1, action: 'task.create', operationId: 'create-flow', scope: { projectId: 'project', taskId: 'task' }, input: { title: 'Task', goal: 'Goal', scope: 'In scope', completionCriteria: 'Done', flow } }
  assert.deepEqual(checkedTaskKernelCommand(base), base)
  assert.equal(checkedTaskKernelCommand({ ...base, input: { ...base.input, typeKey: 'analysis' } }).action, 'task.create')
  const alternatives = { nodes, edges: [
    { id: 'ready', from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'analysis', output: 'result', equals: { a: 1 } } },
    { id: 'needs-review', from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'analysis', output: 'result', equals: { a: 2 } } },
  ] }
  assert.deepEqual(checkedTaskKernelCommand({ ...base, input: { ...base.input, flow: alternatives } }).action, 'task.create')
  const ancestorCondition = { nodes, edges: [
    { from: 'analysis', to: 'build', kind: 'dependency' },
    { from: 'build', to: 'review', kind: 'conditional', condition: { nodeId: 'analysis', output: 'result', equals: true } },
    { from: 'review', to: 'analysis', kind: 'rework', condition: { nodeId: 'analysis', output: 'result', equals: false } },
  ] }
  assert.throws(() => checkedTaskKernelCommand({ ...base, input: { ...base.input, flow: ancestorCondition } }), /invalid task command/)
  const invalidFlows = [
    { nodes, edges: [...edges, { from: 'review', to: 'analysis', kind: 'dependency' }] },
    { nodes, edges: [{ from: 'analysis', to: 'unknown', kind: 'dependency' }] },
    { nodes, edges: [{ from: 'analysis', to: 'analysis', kind: 'information' }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'conditional' }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'review', output: 'result', equals: true } }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'missing', output: 'result', equals: true } }] },
    { nodes, edges: [{ from: 'analysis', to: 'review', kind: 'rework', condition: { nodeId: 'analysis', output: 'result', equals: true } }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'dependency' }, { from: 'analysis', to: 'build', kind: 'dependency' }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'dependency', condition: { nodeId: 'analysis', output: 'result', equals: true } }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'analysis', output: 'result', equals: 'x'.repeat(9000) } }] },
    { nodes, edges: [{ from: 'analysis', to: 'build', kind: 'conditional', condition: { nodeId: 'analysis', output: 'result', equals: { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } } } }] },
    { nodes, edges: [{ id: 'same', from: 'analysis', to: 'build', kind: 'dependency' }, { id: 'same', from: 'build', to: 'review', kind: 'dependency' }] },
    { nodes: nodes.map(node => ({ ...node, join: 'sometimes' })), edges: [] },
  ]
  for (const candidate of invalidFlows) assert.throws(() => checkedTaskKernelCommand({ ...base, input: { ...base.input, flow: candidate } }), /invalid task command/)
  const templateRef = { id: 'workflow', version: '1.2.3', manifestSha256: 'a'.repeat(64), nodeMapping: nodes.map(node => ({ templateNodeId: node.nodeId, nodeId: node.nodeId })) }
  const trial = { ...base, input: { ...base.input, purpose: 'template-trial', typeKey: 'default', templateRef, trialBasis: { participantIds: ['owner'], materials: [], directory: null } } }
  assert.deepEqual(checkedTaskKernelCommand(trial), trial)
  assert.throws(() => checkedTaskKernelCommand({ ...base, input: { ...base.input, purpose: 'template-trial' } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...trial, input: { ...trial.input, templateRef: { ...templateRef, teamId: 'forged' } } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...trial, input: { ...trial.input, templateRef: { ...templateRef, nodeMapping: templateRef.nodeMapping.slice(1) } } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...base, input: { ...base.input, nodeId: 'two-heads', nodeTitle: 'Other' } }), /invalid task command/)
  assert.deepEqual(checkedTaskKernelCommand({ contractVersion: 1, action: 'task.template.get', scope: { projectId: 'project', taskId: 'task' } }).action, 'task.template.get')
  assert.throws(() => checkedTaskKernelCommand({ contractVersion: 1, action: 'task.template.get', scope: { projectId: 'project', taskId: 'task' }, input: { actor: 'forged' } }), /invalid task command/)
})

caseTest('applicability command carries bounded human declarations and exact source decisions', { category: 'unit', reason: 'A human decision must retain the exact upstream round and decision, distinguish JSON null from absence, and reject forged or duplicate evidence.' }, () => {
  const scope = { projectId: 'p', taskId: 't', nodeId: 'target' }
  const expected = { taskRevision: 2, nodeRevision: 3, roundId: 'target-round' }
  const first = { edgeId: 'edge-one', sourceRoundId: 'source-round', sourceNodeRevision: 4, sourceDecisionId: 'source-decision', declaredValue: null }
  const second = { edgeId: 'edge-two', sourceRoundId: 'na-round', sourceNodeRevision: 2, sourceDecisionId: 'na-decision' }
  const pending = { edgeId: 'edge-one', roundId: 'upstream-round', nodeRevision: 2, decisionId: null }
  const resolved = { edgeId: 'edge-two', roundId: 'other-round', nodeRevision: 3, decisionId: 'other-decision' }
  const input = { decisionId: 'applicability-one', verdict: 'not-applicable', reason: 'Reviewed the exact source decisions', prerequisites: [pending, resolved], assessments: [first, second] }
  const command = { contractVersion: 1, action: 'node.applicability.decide', operationId: 'owner-decision', scope, expected, input }
  assert.deepEqual(checkedTaskKernelCommand(command), command)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, assessments: [first, first] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, assessments: [{ ...first, observedValue: null }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, assessments: [{ ...first, sourceNodeRevision: 0 }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, actorId: 'forged-owner' } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, assessments: [{ ...first, declaredValue: 'x'.repeat(9000) }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, prerequisites: [pending, pending] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, prerequisites: [{ ...pending, nodeRevision: 0 }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, prerequisites: [{ ...pending, decisionId: undefined }] } }), /invalid task command/)
  assert.throws(() => checkedTaskKernelCommand({ ...command, input: { ...input, prerequisites: Array.from({ length: 257 }, (_, index) => ({ ...pending, edgeId: `edge-${index}` })) } }), /invalid task command/)
  const cli = taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: command.action, input: JSON.stringify({ scope, expected, input }), 'operation-id': command.operationId } })
  assert.deepEqual(cli, command)
})

caseTest('Task extension CLI cannot dispatch a write through a read registration or replace a request identity', { category: 'unit', reason: 'Exercises the production CLI dispatcher at its privilege and retry boundary; invalid envelopes must cause no business invocation.' }, async () => {
  const { taskExtensionCli, executeTaskExtensionCli } = await import('../../../domain/team-collaboration/src/client/task-extension-cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  checkedCliContributions(taskExtensionCli)
  const calls: Record<string, unknown>[] = []
  const dispatch = async (command: Record<string, unknown>) => { calls.push(command); throw new Error('lost reply') }
  const input = { action: 'task.context.load', scope: { projectId: 'p', taskId: 't', nodeId: 'n', linkId: 'l' }, requestId: 'original-request' }
  for (const value of [
    { action: 'task-extension.cli.task.context.get', values: { input: JSON.stringify(input) } },
    { action: 'task-extension.cli.task.context.load', values: { input: JSON.stringify(input) } },
    { action: 'task-extension.cli.task.context.load', values: { input: JSON.stringify(input), 'operation-id': 'replacement' } },
    { action: 'task-extension.cli.task.context.load', values: { input: JSON.stringify(input), 'operation-id': 'original-request', identity: 'owner' } },
  ]) assert.equal((await executeTaskExtensionCli(value, dispatch)).status, 'rejected')
  assert.equal(calls.length, 0)
  const value = { action: 'task-extension.cli.task.context.load', values: { input: JSON.stringify(input), 'operation-id': 'original-request' } }
  assert.equal((await executeTaskExtensionCli(value, dispatch)).status, 'unknown')
  assert.equal((await executeTaskExtensionCli(value, dispatch)).status, 'unknown')
  assert.deepEqual(calls, [input, input])
  const relation = { action: 'task.relation.add', contractVersion: 1, scope: { projectId: 'p', taskId: 't' }, input: { relatedTaskId: 'other' } }
  await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.add', values: { input: JSON.stringify(relation), 'operation-id': 'relation-1' } }, dispatch)
  assert.deepEqual(calls[2], { ...relation, operationId: 'relation-1' })
})

caseTest('packaged Task Skill only teaches admitted unified commands and distinguishes basis, completion and native reading', { category: 'unit', reason: 'Published Agent instructions must match the current CLI parser and retain the fixed-basis, permission and unknown-outcome boundaries.' }, async () => {
  const text = await readFile(new URL('../../../../.agents/skills/teams-collaboration/SKILL.md', import.meta.url), 'utf8')
  const root = new URL('../../../../.agents/skills/teams-collaboration/', import.meta.url)
  const pending = [new URL('SKILL.md', root)], reached = new Set<string>(), references: string[] = []
  while (pending.length) {
    const page = pending.shift()!
    assert.ok(page.href.startsWith(root.href), 'packaged guidance links stay inside their Skill')
    if (reached.has(page.href)) continue
    reached.add(page.href)
    const body = await readFile(page, 'utf8'); references.push(body)
    for (const link of body.matchAll(/\[[^\]]*\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)) pending.push(new URL(link[1], page))
  }
  for (const topic of ['task-management', 'task-collaboration', 'template-trial', 'node-work', 'session-handoff', 'project-work', 'requirement-discussion', 'release-tracking']) assert.ok(reached.has(new URL(`references/${topic}.md`, root).href), `missing reachable topic: ${topic}`)
  const guidance = references.join('\n')
  assert.ok(Buffer.byteLength(text) <= 8192, 'keep common guidance within its share of the 32 KiB fixed context budget')
  assert.doesNotMatch(guidance, /\bMission\b|collaboration mission|inputs adopt|result validate|result confirm|result request-changes|progress add|question add/)
  const context = JSON.stringify({contractVersion:1,componentId:'team-collaboration',scope:{projectId:'project',taskId:'task',nodeId:'node'},authority:{subject:'member',serviceBindingId:'sha256:'+'a'.repeat(64)},source:{sessionId:'session',cwd:'/work',owner:{adapterId:'chrys',instanceId:'/icode',environment:'local'}},locator:{requestId:'request',componentId:'team-collaboration'}})
  const examplesIn = (body: string) => [...body.matchAll(/`(?:(?:"\$ICODE_TEAMS_CLI" )?business collaboration )?task (read|write) --kind ([a-z.]+)([^`]*)`/g)]
  const examples = examplesIn(guidance)
  assert.ok(examples.length >= 6, 'validate each common query/write example against the bound CLI')
  for (const action of ['task.summary.get','task.context.get','node.context.get','progress.append','result.submit','task.create']) assert.ok(examples.some(example => example[2] === action), `missing common executable example: ${action}`)
  assert.equal(examples.some(example => example[2] === 'task.progress.append'), false, 'retired task.progress.append must not appear in CLI skill examples')
  const parseExample = (example: RegExpMatchArray) => {
    const input = /--input '([^']+)'/.exec(example[3])?.[1], operation = /--operation-id ([A-Za-z0-9._:-]+)/.exec(example[3])?.[1]
    return taskKernelCliCommand({ action: example[1] === 'read' ? 'unified-task.cli.read' : 'unified-task.cli.write', values: { kind: example[2], context: example[2] === 'task.create' ? JSON.stringify({...JSON.parse(context),scope:{projectId:'project'}}) : context, ...(input ? {input} : {}), ...(operation ? { 'operation-id': operation } : {}) } })
  }
  for (const example of examples) assert.equal(parseExample(example).action, example[2])
  const dependency = /`"\$ICODE_TEAMS_CLI" business collaboration configuration read --kind (task\.configuration\.effective)([^`]*)`/.exec(guidance)
  assert.ok(dependency, 'the required default-configuration read has a complete public example')
  const { configurationCliCommand } = await import('../../../domain/team-collaboration/src/client/task-configuration-cli.js')
  const input = /--input '([^']+)'/.exec(dependency[2])?.[1]
  assert.deepEqual(configurationCliCommand({action:'task-configuration.cli.read',values:{kind:dependency[1],input,context:JSON.stringify({...JSON.parse(context),scope:{projectId:'project'}})}}), {contractVersion:1,action:'task.configuration.effective',projectId:'project'})
  for (const invalid of ["`task read --kind not.admitted`", "`\"$ICODE_TEAMS_CLI\" business collaboration task write --kind progress.append --operation-id invalid --input '{'`"]) {
    const extracted = examplesIn(invalid)
    assert.equal(extracted.length, 1, 'both prefixes remain checked without --json')
    assert.throws(() => parseExample(extracted[0]), 'malformed and undeclared examples cannot bypass the production parser')
  }
  for (const term of ['result.submit', 'node.complete', 'node.action.request', 'node.action.decide', 'businessOwner', 'requirementRevision', 'flowRevision', 'roundId', 'identical ID/payload', 'not-applicable', 'context initial prepare', 'acknowledgedToken', 'business-cli-read-confirmation', 'business projects binding match --path . --json', 'ask_user', 'business task material upload', 'business task material download', 'business task material publish', 'business task material link', 'deliverableKey']) assert.ok(guidance.includes(term), 'Missing essential Task guidance: ' + term)
})

caseTest('task CLI uses overridable launch focus and stable write identities', { category:'unit', reason:'The native binding removes model discovery while preserving exact scope, basis and retry identity; forged scopes and credentials are rejected.' }, () => {
  const context=JSON.stringify({contractVersion:1,componentId:'team-collaboration',scope:{projectId:'p',taskId:'t',nodeId:'n'},authority:{subject:'member',serviceBindingId:'sha256:'+'a'.repeat(64)},source:{sessionId:'native',cwd:'/work',owner:{adapterId:'chrys',instanceId:'/icode',environment:'local'}},locator:{requestId:'request',componentId:'team-collaboration'}})
  const read=taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'task.summary.get',context}})
  assert.deepEqual(read,{contractVersion:1,action:'task.summary.get',scope:{projectId:'p',taskId:'t'}})
  const progressPayload={roundId:'r1',text:'Blocked on review',requirementRevision:1,flowRevision:1}
  const input={action:'unified-task.cli.write' as const,values:{kind:'progress.append',context,'operation-id':'same-request',input:JSON.stringify({input:progressPayload})}}
  const first=taskKernelCliCommand(input)
  assert.deepEqual(taskKernelCliCommand(input),first)
  if(first.action!=='progress.append')throw new Error('wrong action')
  assert.ok(first.input.entryId);assert.deepEqual(first.scope,{projectId:'p',taskId:'t',nodeId:'n'})
  const explicit=(scope:object)=>taskKernelCliCommand({action:'unified-task.cli.write',values:{kind:'progress.append','operation-id':'same-request',input:JSON.stringify({scope,input:progressPayload})}})
  assert.deepEqual(explicit({nodeId:'n',taskId:'t',projectId:'p'}),explicit({projectId:'p',taskId:'t',nodeId:'n'}))
  assert.deepEqual(taskKernelCliCommand({...input,values:{...input.values,input:JSON.stringify({scope:{taskId:'other',nodeId:'other-node'},input:progressPayload})}}).scope,{projectId:'p',taskId:'other',nodeId:'other-node'})
  assert.throws(()=>taskKernelCliCommand({...input,values:{...input.values,input:JSON.stringify({scope:{projectId:'other'},input:progressPayload})}}),/taskId/)
  assert.deepEqual(taskKernelCliCommand({...input,values:{...input.values,input:JSON.stringify({scope:{projectId:'other',taskId:'other-task',nodeId:'other-node'},input:progressPayload})}}).scope,{projectId:'other',taskId:'other-task',nodeId:'other-node'})
  const node=taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context}})
  assert.deepEqual(node.scope,{projectId:'p',taskId:'t',nodeId:'n'})
  for (const kind of ['task.summary.get', 'task.context.get', 'node.context.get', 'node.get', 'task.flow.get', 'task.requirements.get'] as const) {
    assert.equal(taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, context } }).action, kind)
    assert.equal(taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, context, input: '{}' } }).action, kind)
  }
  assert.deepEqual(
    taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.get', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' } }) } }),
    { contractVersion: 1, action: 'node.get', scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: {} },
  )
  assert.deepEqual(
    taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.flow.get', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' } }) } }),
    { contractVersion: 1, action: 'task.flow.get', scope: { projectId: 'p', taskId: 't' }, input: {} },
  )
  const projectContext=JSON.stringify({...JSON.parse(context),scope:{projectId:'p'}})
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'task.summary.get',context:projectContext,task:'created-task'}}).scope,{projectId:'p',taskId:'created-task'})
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context:projectContext,task:'created-task',node:'created-node'}}).scope,{projectId:'p',taskId:'created-task',nodeId:'created-node'})
  assert.throws(()=>taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context,task:'different'}}),/nodeId/)
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context,task:'different',node:'selected'}}).scope,{projectId:'p',taskId:'different',nodeId:'selected'})
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context,node:'design'}}).scope,{projectId:'p',taskId:'t',nodeId:'design'})
  assert.throws(()=>taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context:projectContext,task:'created-task',node:'node',input:JSON.stringify({scope:{taskId:'different'}})}}),/explicit scope/)
  assert.throws(()=>taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context:JSON.stringify({...JSON.parse(context),token:'forged'})}}),/fields/)
})

caseTest('project CLI task creation preserves identity and lets the service resolve its configured flow', { category: 'unit', reason: 'Retrying the same user-requested creation must recover the same task without inventing a client-side node.' }, () => {
  const input = { action: 'unified-task.cli.write' as const, values: { kind: 'task.create', 'operation-id': 'create-once', input: JSON.stringify({ scope: { projectId: 'p' }, input: { title: 'New task', goal: 'Goal', completionCriteria: 'Evidence' } }) } };
  const first = taskKernelCliCommand(input), retry = taskKernelCliCommand(input);
  assert.deepEqual(retry, first); assert.ok('taskId' in first.scope && first.scope.taskId);
  if (first.action !== 'task.create') throw new Error('wrong action');
  assert.equal(first.input.nodeTitle, undefined); assert.equal(first.input.nodeId, undefined); assert.equal(first.input.flow, undefined);
  const another = taskKernelCliCommand({ ...input, values: { ...input.values, 'operation-id': 'another' } });
  assert.notDeepEqual(another.scope, first.scope);
  assert.throws(() => taskKernelCliCommand({ ...input, values: { ...input.values, input: JSON.stringify({ scope: { projectId: 'p' }, input: { title: 'New task', goal: 'Goal', completionCriteria: 'Evidence', nodeId: 'partial' } }) } }), /invalid task command/);
});

caseTest('retired task.progress.append is explicitly rejected and progress.append requires exact node basis', { category: 'unit', reason: 'Task progress must belong to an explicit node round and basis; retired task.progress.append must fail explicitly rather than fall back to a node.' }, () => {
  assert.equal(isTaskKernelCommand({ contractVersion: 1, action: 'task.progress.append', scope: { projectId: 'p', taskId: 't' }, operationId: 'op-legacy', input: { entryId: 'e', text: 'Legacy task progress' } }), false);
  assert.throws(() => checkedTaskKernelCommand({ contractVersion: 1, action: 'task.progress.append', scope: { projectId: 'p', taskId: 't' }, operationId: 'op-legacy', input: { entryId: 'e', text: 'Legacy task progress' } }), /invalid task command/);
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.progress.append', 'operation-id': 'progress-operation', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' }, input: { entryId: 'e', text: 'Coordinated the work' } }) } }), /unknown write kind/);
  const nodeProgress = { action: 'unified-task.cli.write' as const, values: { kind: 'progress.append', 'operation-id': 'progress-operation', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: { entryId: 'e', roundId: 'r', text: 'Node progress', requirementRevision: 1, flowRevision: 1 } }) } };
  assert.deepEqual(taskKernelCliCommand(nodeProgress), { contractVersion: 1, action: 'progress.append', operationId: 'progress-operation', scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: { entryId: 'e', roundId: 'r', text: 'Node progress', requirementRevision: 1, flowRevision: 1 } });
  assert.throws(() => taskKernelCliCommand({ ...nodeProgress, values: { ...nodeProgress.values, input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' }, input: { entryId: 'e', text: 'Missing node' } }) } }), /invalid task command/);
});

caseTest('Mission and delivery help examples pass their declared production command parsers', { category: 'unit', reason: 'The legacy definitions must document real inputs even though the current package does not register these routes.' }, async () => {
  const { missionCliContributions, executeMissionCli } = await import('../../../domain/team-collaboration/src/client/mission-cli.js')
  const { deliveryCliContributions, mapDeliveryCli } = await import('../../../domain/team-collaboration/src/client/delivery-cli.js')
  const { checkedDeliveryCommand } = await import('../../../domain/team-collaboration/contracts/commands.js')
  const schemas = new Ajv({ allErrors: true })
  for (const contribution of missionCliContributions) {
    const documentation = contribution.documentation!
    const entries = documentation.actions ? Object.entries(documentation.actions) : [[contribution.action, documentation]] as const
    for (const [kind, action] of entries) for (const example of action.examples) {
      assert.equal(schemas.validate(action.inputSchema, JSON.parse(String(example.values.input))), true, `${kind}: ${schemas.errorsText()}`)
      const result = await executeMissionCli({ action: contribution.action, values: example.values as { input: string; 'operation-id'?: string; kind?: string } }, async command => command)
      assert.equal(result.status, 'ok', kind)
    }
  }
  for (const contribution of deliveryCliContributions) for (const example of contribution.documentation!.examples) {
    assert.equal(schemas.validate(contribution.documentation!.inputSchema, example.values), true, contribution.action)
    const command = mapDeliveryCli(contribution.action, example.values)
    if (contribution.action === 'artifact.upload') { delete command.file; Object.assign(command, { name: 'artifact.txt', sizeBytes: 0, digest: '0'.repeat(64) }) }
    assert.equal(checkedDeliveryCommand(command).action, contribution.action)
  }
})

caseTest('packaged business CLI commands include discoverable documentation', { category: 'unit', reason: 'Every installed business CLI contribution must ship usable input, output, examples and errors with its manifest.' }, async () => {
  const { mkdtemp, readdir, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const packs = [
    (await import('../../../domain/agent-resources/src/client/pack.js')).packAgentResources,
    (await import('../../../foundation/hook-management/pack.js')).packHookManagement,
    (await import('../../../domain/workflow-designer/src/client/pack.js')).packWorkflowDesigner,
    (await import('../../../domain/team-collaboration/src/client/pack.js')).packTeamCollaboration,
    (await import('../../../domain/collaboration-workflow/src/client/pack.js')).packCollaborationWorkflow,
    (await import('../../../domain/enterprise-connections/src/client/pack.js')).packEnterpriseConnections,
    (await import('../../../foundation/project-management/src/client/pack.js')).packProjectManagement,
    (await import('../../../foundation/account-access/src/client/pack.js')).packAccountAccess,
    (await import('../../../foundation/auth-management/src/client/pack.js')).packAuthManagement,
    (await import('../../../foundation/client-configuration/pack.js')).packClientConfiguration,
    (await import('../../../foundation/team-groups/src/client/pack.js')).packTeamGroups,
    (await import('../../../foundation/agent-execution/pack.js')).packAgentExecution,
    (await import('../../../foundation/agent-management/src/client/pack.js')).packAgentManagement,
    (await import('../../../domain/data-access/src/client/pack.js')).packDataAccess,
    (await import('../../../domain/data-platform/src/client/pack.js')).packDataPlatform,
    (await import('../../../domain/session-management/src/client/pack.js')).packSessionManagement,
    (await import('../../../domain/code-attribution/src/client/pack.js')).packCodeAttribution,
  ]
  const businessRoot = join(process.cwd(), 'business')
  const packPaths = (await readdir(businessRoot, { recursive: true })).map(path => String(path).replaceAll('\\', '/')).filter(path => path.endsWith('/pack.ts'))
  const withCommands: string[] = []
  for (const path of packPaths) if (/manifest\.cliCommands\s*=/.test(await readFile(join(businessRoot, path), 'utf8'))) withCommands.push(path)
  assert.deepEqual(withCommands.sort(), [
    'domain/agent-resources/src/client/pack.ts',
    'foundation/hook-management/pack.ts',
    'domain/workflow-designer/src/client/pack.ts',
    'foundation/agent-execution/pack.ts', 'foundation/agent-management/src/client/pack.ts', 'domain/collaboration-workflow/src/client/pack.ts',
    'domain/data-access/src/client/pack.ts', 'domain/data-platform/src/client/pack.ts',
    'domain/session-management/src/client/pack.ts', 'domain/code-attribution/src/client/pack.ts',
    'domain/enterprise-connections/src/client/pack.ts', 'foundation/project-management/src/client/pack.ts',
    'domain/team-collaboration/src/client/pack.ts',
    'foundation/account-access/src/client/pack.ts', 'foundation/auth-management/src/client/pack.ts',
    'foundation/client-configuration/pack.ts', 'foundation/team-groups/src/client/pack.ts',
  ].sort(), 'Add every CLI-providing pack to this coverage check')
  const directory = await mkdtemp(join(tmpdir(), 'business-cli-docs-'))
  try {
    const { packDataPlatform } = await import('../../../domain/data-platform/src/client/pack.js')
    const { packSessionManagement } = await import('../../../domain/session-management/src/client/pack.js')
    const dataPlatform = await packDataPlatform('1.0.0', join(directory, 'data-platform.json'))
    const sessionManagement = await packSessionManagement('1.0.0', join(directory, 'session-management.json'))
    assert.ok(dataPlatform.manifest.cliCommands?.length, 'data-platform exposes session capture and queue CLI commands')
    assert.ok(sessionManagement.manifest.cliCommands?.length, 'session-management exposes project and personal session CLI commands')
    assert.equal(dataPlatform.manifest.cliCommands!.some(cmd => cmd.id.includes('recipient') || cmd.definition.path.includes('share')), false, 'Removed legacy personal-recipient sharing CLI must not be reintroduced by the data-platform package')
    assert.equal(sessionManagement.manifest.cliCommands!.some(cmd => cmd.id.includes('recipient') || cmd.definition.path.includes('share')), false, 'Removed legacy personal-recipient sharing CLI must not be reintroduced by the session-management package')
    for (const [index, pack] of packs.entries()) {
      const artifact = await pack('1.0.0', join(directory, `${index}.json`))
      if (artifact.manifest.id === 'team-collaboration') {
        const entry = artifact.manifest.contributions?.find(item => item.id === 'task-configuration-center')
        assert.equal(entry?.slot, 'page'); if (entry?.slot !== 'page') throw new Error('configuration page missing'); assert.equal(entry.groupId, 'team')
      }
      assert.ok(artifact.manifest.cliCommands?.length, `pack ${index} contributes commands`)
      checkedCliContributions(artifact.manifest.cliCommands)
      for (const command of artifact.manifest.cliCommands!) {
        const documentation = command.documentation
        assert.ok(documentation, `${command.id}: missing documentation`)
        for (const [kind, doc] of Object.entries(documentation.actions ?? { command: documentation })) {
          assert.ok(doc.summary && Object.keys(doc.inputSchema).length && Object.keys(doc.outputSchema).length, `${command.id}/${kind}: incomplete schemas`)
          assert.ok(doc.examples.length && Object.keys(doc.errors).length, `${command.id}/${kind}: missing examples or errors`)
        }
        if (documentation.actions) {
          const kind = command.definition.options?.find(option => option.name === 'kind')
          assert.ok(kind, `${command.id}: action documentation requires --kind`)
          const declared = kind.description.replace(/^Declared action: /, '').split(',').map(value => value.trim())
          assert.deepEqual(Object.keys(documentation.actions).sort(), declared.sort(), `${command.id}: documented actions differ from declared kinds`)
        }
      }
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

caseTest('explicit read targets preserve frozen execution scope, authority and write rejection', {category:'unit',reason:'Exercises the production CLI parser and dispatch with real invocation assertions; the selector is read-only and cannot replace the project, account, service or node implicitly.'}, async()=>{
  const original={contractVersion:1,componentId:'team-collaboration',scope:{projectId:'p',taskId:'bound',nodeId:'bound-node'},authority:{subject:'member',serviceBindingId:'sha256:'+'a'.repeat(64)},source:{sessionId:'original',cwd:'/frozen',owner:{adapterId:'chrys',instanceId:'/icode',environment:'local'}},locator:{requestId:'request',componentId:'team-collaboration'}}
  const context=JSON.stringify(original), values={kind:'task.summary.get',context,'query-target':JSON.stringify({taskId:'located'})}
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values}).scope,{projectId:'p',taskId:'located'})
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'node.context.get',context,'query-target':JSON.stringify({taskId:'located',nodeId:'located-node'})}}).scope,{projectId:'p',taskId:'located',nodeId:'located-node'})
  assert.deepEqual(taskKernelCliCommand({action:'unified-task.cli.read',values:{kind:'task.summary.get',context}}).scope,{projectId:'p',taskId:'bound'})
  for(const patch of [{'query-target':JSON.stringify({taskId:'located',projectId:'elsewhere'})},{'query-target':JSON.stringify({nodeId:'located'})},{task:'located'},{input:JSON.stringify({scope:{taskId:'located'}})}]) assert.throws(()=>taskKernelCliCommand({action:'unified-task.cli.read',values:{...values,...patch}}))
  for(const kind of ['progress.append','task.cancel','node.start'])assert.throws(()=>taskKernelCliCommand({action:'unified-task.cli.write',values:{...values,kind,'operation-id':'keep-original',input:JSON.stringify({input:{text:'forbidden'},expected:{taskRevision:1}})}}))
  const forwarded:any[]=[]
  const result=await executeTaskKernelCli({action:'unified-task.cli.read',values},async(command,invocation)=>{forwarded.push({command,invocation});return {task:{title:'Located'}}})
  assert.equal(result.status,'ok');assert.equal(forwarded.length,1);assert.deepEqual(forwarded[0].invocation,original)
  assert.deepEqual(original.scope,{projectId:'p',taskId:'bound',nodeId:'bound-node'});assert.equal(original.source.cwd,'/frozen')
})

caseTest('bounded history queries validate literal terms, filter shapes and timezone ranges before dispatch', {category:'unit',reason:'The public contract must reject malformed filters, oversized pages and date ranges before any query can leak data or silently broaden a search.'},()=>{
  const base={contractVersion:1,scope:{projectId:'p',taskId:'t'},action:'content.list',input:{kind:'progress',limit:5,query:'接口 变更',actorId:'member',nodeId:'n',createdFrom:'2026-11-06T00:00:00+08:00',createdBefore:'2026-11-07T00:00:00+08:00'}}
  assert.deepEqual(checkedTaskKernelCommand(base),base)
  for(const patch of [{limit:201},{query:' '},{createdFrom:'yesterday'},{createdFrom:'2026-11-06T00:00:00'},{createdBefore:'2026-11-05T00:00:00Z'},{actorId:'Member A'},{status:'pending'},{order:'semantic'}])assert.throws(()=>checkedTaskKernelCommand({...base,input:{...base.input,...patch}}))
  assert.equal(checkedTaskKernelCommand({...base,action:'task.requests.list',input:{limit:5,query:'交接',status:'pending'}}).action,'task.requests.list')
  assert.throws(()=>checkedTaskKernelCommand({...base,action:'task.decisions.list',input:{limit:5,status:'pending'}}))
})

caseTest('personal work propagates infrastructure failures instead of presenting an empty action list', {category:'unit',reason:'The same readiness guards classify expected waiting states; a failed database read must remain an error rather than hide real personal obligations.'},async()=>{
  const {personalTaskWork}=await import('../../../domain/team-collaboration/src/service/task-personal-work.js')
  const failure=Object.assign(new Error('database disconnected'),{code:'08006'})
  const tx={dialect:'postgres',schema:'team_collaboration',query:async(sql:string)=>{
    if(sql.includes('FROM task_kernel_nodes'))return{rows:[{node_id:'node',owner_id:'member',active:true,state:'pending'}]}
    if(sql.includes('FROM task_kernel_requests')||sql.includes('FROM task_kernel_content'))return{rows:[]}
    throw failure
  }}
  await assert.rejects(personalTaskWork(tx as any,{id:'task',status:'not-started',flow_revision:1} as any,'member',{permissions:{contribute:true,manage:false}} as any),error=>error===failure)
})

caseTest('restart graph retains one analysis root, parallel joins and conditional prerequisites', {category:'unit',reason:'The deterministic public restart selection must preserve declared edges and never turn conditional prerequisites into unconditional substitutes.'}, async () => {
  const { taskRestartSelection } = await import('../../../domain/team-collaboration/contracts/task-kernel.js')
  const nodes=[{nodeId:'analysis',nodeType:'task-analysis'},{nodeId:'design'},{nodeId:'frontend'},{nodeId:'backend'},{nodeId:'verify'}]
  const edges=[{id:'ad',from:'analysis',to:'design',kind:'dependency'},{id:'df',from:'design',to:'frontend',kind:'conditional',condition:{nodeId:'design',output:'ready',equals:true}},{id:'db',from:'design',to:'backend',kind:'dependency'},{id:'fv',from:'frontend',to:'verify',kind:'dependency'},{id:'bv',from:'backend',to:'verify',kind:'dependency'}]
  const original=structuredClone({nodes,edges})
  const all=taskRestartSelection({nodes,edges},'analysis');assert.equal(all.nodeIds.size,5);assert.deepEqual(all.edges,edges)
  const design=taskRestartSelection({nodes,edges},'design');assert.equal(design.nodeIds.size,5);assert.deepEqual(design.edges,edges)
  assert.throws(()=>taskRestartSelection({nodes,edges},'frontend'),/verify.*backend/)
  const anyNodes=nodes.map(node=>({...node,...(node.nodeId==='verify'?{join:'any' as const}:{})}))
  const branch=taskRestartSelection({nodes:anyNodes,edges},'frontend');assert.deepEqual([...branch.nodeIds],['frontend','verify','analysis']);assert.deepEqual(branch.edges,[edges[3],{id:'analysis-restart',from:'analysis',to:'frontend',kind:'dependency',label:'重跑前确认任务分析'}])
  const conditional={nodes:nodes.slice(0,2),edges:[{id:'condition',from:'analysis',to:'design',kind:'conditional',condition:{nodeId:'analysis',output:'ready',equals:true}}]}
  assert.deepEqual(taskRestartSelection(conditional,'design').edges,conditional.edges,'retained conditional input cannot acquire an unconditional alternative')
  assert.deepEqual({nodes,edges},original,'source graph remains immutable')
})

caseTest('task kernel and extension CLIs surface actionable field-level diagnostics and PowerShell --input-file hints on invalid input', { category: 'unit', reason: 'Callers on Windows PowerShell or standalone sessions need exact field-level diagnostics instead of generic catch-all invalid-input strings while preserving status/code contracts.' }, async () => {
  const { executeTaskExtensionCli } = await import('../../../domain/team-collaboration/src/client/task-extension-cli.js')
  const neverForward = async () => { throw new Error('must not dispatch invalid CLI input') }

  const badJson = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'task.create', 'operation-id': 'op-1', input: '{input:{title:bad}}' } }, neverForward)
  assert.equal(badJson.status, 'rejected')
  assert.equal(badJson.error.code, 'invalid-input')
  assert.match(badJson.error.message, /failed to parse --input JSON/)
  assert.match(badJson.error.message, /--input-file/)

  const unwrapped = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'task.create', 'operation-id': 'op-1', input: JSON.stringify({ title: 'No wrapper' }) } }, neverForward)
  assert.equal(unwrapped.status, 'rejected')
  assert.match(unwrapped.error.message, /unexpected top-level field\(s\): title/)
  assert.match(unwrapped.error.message, /\{"input":\{\.\.\.\}\}/)

  const reserved = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'task.create', 'operation-id': 'op-1', input: JSON.stringify({ action: 'task.create', scope: { projectId: 'p' }, input: { title: 'T', goal: 'G', completionCriteria: 'C' } }) } }, neverForward)
  assert.equal(reserved.status, 'rejected')
  assert.match(reserved.error.message, /Omit action\/contractVersion\/operationId/)

  const wrongCategory = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'task.summary.get', 'operation-id': 'op-1', input: '{}' } }, neverForward)
  assert.equal(wrongCategory.status, 'rejected')
  assert.match(wrongCategory.error.message, /task\.summary\.get.*read action/)

  const missingScope = await executeTaskKernelCli({ action: 'unified-task.cli.read', values: { kind: 'node.context.get', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' } }) } }, neverForward)
  assert.equal(missingScope.status, 'rejected')
  assert.match(missingScope.error.message, /missing required scope field\(s\): nodeId/)

  const missingInputFields = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'progress.append', 'operation-id': 'op-2', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: { text: 'hello' } }) } }, neverForward)
  assert.equal(missingInputFields.status, 'rejected')
  assert.match(missingInputFields.error.message, /missing required input field\(s\):.*roundId.*requirementRevision.*flowRevision/)

  for (const kind of ['task.context.get', 'task.summary.get', 'task.view.get', 'task.template.get'] as const) {
    const emptyInput = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' }, input: {} }) } })
    assert.equal(emptyInput.action, kind)
    assert.equal(Object.hasOwn(emptyInput, 'input'), false)
  }
  const emptyNodeContext = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.context.get', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: {} }) } })
  assert.equal(emptyNodeContext.action, 'node.context.get')
  assert.equal(Object.hasOwn(emptyNodeContext, 'input'), false)

  const emptyQueryList = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.list', input: JSON.stringify({ scope: { projectId: 'p' }, input: { limit: 20, query: '' } }) } })
  assert.equal(emptyQueryList.action, 'task.list')
  assert.equal(Object.hasOwn(emptyQueryList.input, 'query'), false)

  const unexpectedNoInput = await executeTaskKernelCli({ action: 'unified-task.cli.read', values: { kind: 'task.summary.get', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' }, input: { unexpected: true } }) } }, neverForward)
  assert.equal(unexpectedNoInput.status, 'rejected')
  assert.match(unexpectedNoInput.error.message, /unexpected input field\(s\): unexpected/)

  const badLimit = await executeTaskKernelCli({ action: 'unified-task.cli.read', values: { kind: 'task.list', input: JSON.stringify({ scope: { projectId: 'p' }, input: { limit: 999 } }) } }, neverForward)
  assert.equal(badLimit.status, 'rejected')
  assert.match(badLimit.error.message, /input\.limit/)

  const badStatus = await executeTaskKernelCli({ action: 'unified-task.cli.read', values: { kind: 'task.list', input: JSON.stringify({ scope: { projectId: 'p' }, input: { limit: 20, status: 'bogus' } }) } }, neverForward)
  assert.equal(badStatus.status, 'rejected')
  assert.match(badStatus.error.message, /input\.status/)

  const badExpectedRev = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'task.cancel', 'operation-id': 'op-rev', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' }, expected: { taskRevision: 0 }, input: { reason: 'Cancel' } }) } }, neverForward)
  assert.equal(badExpectedRev.status, 'rejected')
  assert.match(badExpectedRev.error.message, /expected\.taskRevision/)

  const missingExpected = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.complete', 'operation-id': 'op-3', input: JSON.stringify({ scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, input: { resultRefs: [{ resultId: 'r', version: 1 }], reason: 'done' } }) } }, neverForward)
  assert.equal(missingExpected.status, 'rejected')
  assert.match(missingExpected.error.message, /missing required "expected" object.*taskRevision.*nodeRevision.*roundId/)

  const extBadJson = await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.add', values: { input: '{action:bad}', 'operation-id': 'rel-1' } }, neverForward)
  assert.equal(extBadJson.status, 'rejected')
  assert.equal(extBadJson.error.code, 'invalid-input')
  assert.match(extBadJson.error.message, /failed to parse --input/)
  assert.match(extBadJson.error.message, /--input-file/)

  const extMissingAction = await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.add', values: { input: JSON.stringify({ contractVersion: 1, scope: { projectId: 'p', taskId: 't' }, input: { relatedTaskId: 't2' } }), 'operation-id': 'rel-1' } }, neverForward)
  assert.equal(extMissingAction.status, 'rejected')
  assert.match(extMissingAction.error.message, /expected "action":"task\.relation\.add".*missing "action" field/)

  const extMissingOp = await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.add', values: { input: JSON.stringify({ action: 'task.relation.add', contractVersion: 1, scope: { projectId: 'p', taskId: 't' }, input: { relatedTaskId: 't2' } }) } }, neverForward)
  assert.equal(extMissingOp.status, 'rejected')
  assert.match(extMissingOp.error.message, /require a valid --operation-id/)

  const extMismatchOp = await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.add', values: { input: JSON.stringify({ action: 'task.relation.add', contractVersion: 1, scope: { projectId: 'p', taskId: 't' }, input: { relatedTaskId: 't2' }, operationId: 'other' }), 'operation-id': 'rel-1' } }, neverForward)
  assert.equal(extMismatchOp.status, 'rejected')
  assert.match(extMismatchOp.error.message, /JSON "operationId" must match --operation-id/)

  const extReadOp = await executeTaskExtensionCli({ action: 'task-extension.cli.task.relation.list', values: { input: JSON.stringify({ action: 'task.relation.list', contractVersion: 1, scope: { projectId: 'p', taskId: 't' }, input: { limit: 10 } }), 'operation-id': 'unexpected' } }, neverForward)
  assert.equal(extReadOp.status, 'rejected')
  assert.match(extReadOp.error.message, /Unexpected --operation-id on read command/)
})

caseTest('task list flat options preserve the JSON business command and reject ambiguous or out-of-action input', { category: 'unit', reason: 'Real installed CLI registration must map convenience parameters to the same task validator without inventing scope, overriding payload fields or admitting them on other actions.' }, async () => {
  const { CliRegistry } = await import('../../../../framework/client/cli/src/registry.js')
  const { registerPluginCommands } = await import('../../../../framework/client/cli/src/plugin-commands.js')
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const registry = new CliRegistry(), calls: unknown[] = []
  await registerPluginCommands(registry, async (path, input) => {
    if (path === '/api/cli/commands') return { commands: taskKernelCliContributions.map(command => ({ ...command, componentId: 'team-collaboration', componentVersion: '1.0.0' })) }
    const request = input as { commandId: string; values: Record<string, unknown> }
    const contribution = taskKernelCliContributions.find(command => command.id === request.commandId)!
    return { result: await executeTaskKernelCli({ action: contribution.action as 'unified-task.cli.read', values: request.values }, async command => { calls.push(command); return { tasks: [], nodes: [], hasMore: false, nextCursor: null } }) }
  })
  for (const kind of ['task.list', 'node.list']) {
    const scope = { projectId: 'project-a', ...(kind === 'node.list' ? { taskId: 'task-a' } : {}) }
    const query = { query: 'review', limit: 20, cursor: 'opaque_cursor' }
    const prefix = ['business', 'collaboration', 'task', 'read', '--kind', kind]
    assert.equal((await registry.run([...prefix, '--input', JSON.stringify({ scope }), '--query', query.query, '--limit', String(query.limit), '--cursor', query.cursor], 'icode-teams')).exitCode, 0)
    assert.equal((await registry.run([...prefix, '--input', JSON.stringify({ scope, input: query })], 'icode-teams')).exitCode, 0)
    assert.deepEqual(calls.at(-2), calls.at(-1))
    for (const field of ['query', 'limit', 'cursor'] as const) assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, input: JSON.stringify({ scope, input: { [field]: query[field] } }), [field]: query[field] } }), /either/)
    assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, input: JSON.stringify({ scope }), limit: 201 } }), /invalid/)
    assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind, limit: 20 } }), /scope|context/)
  }
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.summary.get', input: JSON.stringify({ scope: { projectId: 'project-a', taskId: 'task-a' } }), query: 'review' } }), /only/)
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'task.create', 'operation-id': 'op', query: 'review', input: '{}' } }), /unexpected option/)
})

caseTest('sync, iCode and work-launch CLI contributions stay within the 64-command cap and validate all actions strictly', { category: 'unit', reason: 'Verify the 6 new multiplexed CLI commands in sync-work-cli.ts plus task.configuration.permissions satisfy host manifest validation, stay under the 64-command cap, map every documented example and reject retired delivery/override inputs.' }, async () => {
  const { syncWorkCliContributions, syncWorkCliCommand, executeSyncWorkCli } = await import('../../../domain/team-collaboration/src/client/sync-work-cli.js')
  assert.equal(syncWorkCliContributions.length, 6)
  checkedCliContributions(syncWorkCliContributions)
  assert.deepEqual(
    configurationCliCommand({action:'task-configuration.cli.read',values:{kind:'task.configuration.effective',input:'{"projectId":"project"}'}}),
    {contractVersion:1,action:'task.configuration.effective',projectId:'project'},
  )
  for (const contribution of syncWorkCliContributions) {
    for (const [kind, doc] of Object.entries(contribution.documentation?.actions ?? {})) {
      for (const example of doc.examples) {
        const parsed = syncWorkCliCommand({ action: contribution.action as never, values: example.values })
        assert.ok(parsed.command.action, `${contribution.id}/${kind}`)
      }
    }
  }
  const seen: unknown[] = []
  const dispatch = {
    sync: async (cmd: unknown) => { seen.push(['sync', cmd]); return { ok: 'sync' } },
    icode: async (cmd: unknown) => { seen.push(['icode', cmd]); return { ok: 'icode' } },
    projectLaunch: async (cmd: unknown) => { seen.push(['project-launch', cmd]); return { ok: 'project' } },
    releaseLaunch: async (cmd: unknown) => { seen.push(['release-launch', cmd]); return { ok: 'release' } },
    taskSession: async (cmd: unknown) => { seen.push(['task-session', cmd]); return { ok: 'task-session' } },
  }
  assert.equal((await executeSyncWorkCli({ action: 'sync-work.cli.sync-write', values: { kind: 'start', 'operation-id': 'job-1', input: JSON.stringify({ scope: { projectId: 'p1' }, input: { connectionId: 'c1', connectionRevision: 2 } }) } }, dispatch)).status, 'ok')
  assert.deepEqual(seen.at(-1), ['sync', { contractVersion: 1, action: 'task.sync.start', scope: { projectId: 'p1' }, input: { jobId: 'job-1', connectionId: 'c1', connectionRevision: 2 } }])

  assert.equal((await executeSyncWorkCli({ action: 'sync-work.cli.icode-write', values: { kind: 'open', 'operation-id': 'ic-1', input: JSON.stringify({ scope: { projectId: 'p1' }, mode: 'new' }) } }, dispatch)).status, 'ok')
  assert.deepEqual(seen.at(-1), ['icode', { action: 'icode.entry.open', scope: { projectId: 'p1' }, mode: 'new', operationId: 'ic-1' }])

  assert.equal((await executeSyncWorkCli({ action: 'sync-work.cli.work-launch-write', values: { kind: 'task-context-review', 'operation-id': 'ctx-1', input: JSON.stringify({ projectId: 'p1' }) } }, dispatch)).status, 'ok')
  assert.deepEqual(seen.at(-1), ['task-session', { action: 'task.context.review', projectId: 'p1', requestId: 'ctx-1' }])

  assert.equal((await executeSyncWorkCli({ action: 'sync-work.cli.work-launch-write', values: { kind: 'task-session-resume', 'operation-id': 'res-1', input: JSON.stringify({ scope: { projectId: 'p1', taskId: 't1', linkId: 'l1' }, owner: { adapterId: 'chrys', instanceId: 'local', environment: 'local' }, sessionId: 's1' }) } }, dispatch)).status, 'ok')
  assert.deepEqual(seen.at(-1), ['task-session', { action: 'task.session.resume', scope: { projectId: 'p1', taskId: 't1', linkId: 'l1' }, owner: { adapterId: 'chrys', instanceId: 'local', environment: 'local' }, sessionId: 's1' }])

  const retiredDelivery = await executeSyncWorkCli({ action: 'sync-work.cli.work-launch-read', values: { kind: 'release-instances', input: JSON.stringify({ selection: { kind: 'task-node', projectId: 'p1', taskId: 't1', nodeId: 'n1' } }) } }, dispatch)
  assert.equal(retiredDelivery.status, 'rejected')
  assert.match(retiredDelivery.error.message, /selection\.kind === "release"/)

  const mismatch = await executeSyncWorkCli({ action: 'sync-work.cli.sync-write', values: { kind: 'cancel', 'operation-id': 'job-1', input: JSON.stringify({ scope: { projectId: 'p1' }, input: { jobId: 'job-2' } }) } }, dispatch)
  assert.equal(mismatch.status, 'rejected')
  assert.match(mismatch.error.message, /must match --operation-id/)
})

caseTest('task CLI transition guard validates --confirm-transition and enforces turn/window cross-node confirmation', { category: 'unit', reason: 'The client CLI guard must block unconfirmed cross-node advancement and same-turn task re-closure while allowing same-node retries, explicit confirmation, and new turns/expired windows.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const writeContribution = taskKernelCliContributions.find(item => item.action === 'unified-task.cli.write')
  assert.ok(writeContribution?.definition.options?.some(opt => opt.name === 'confirm-transition' && opt.type === 'boolean'))

  const completePayload = (nodeId: string, taskGoalAchieved?: boolean) => JSON.stringify({
    scope: { projectId: 'p', taskId: 't', nodeId },
    expected: { taskRevision: 1, nodeRevision: 1, roundId: 'r1' },
    input: { resultRefs: [{ resultId: 'res-1', version: 1 }], reason: 'done', ...(taskGoalAchieved !== undefined ? { taskGoalAchieved } : {}) },
  })
  const startPayload = (nodeId: string) => JSON.stringify({
    scope: { projectId: 'p', taskId: 't', nodeId },
    expected: { taskRevision: 1, nodeRevision: 1, roundId: 'r1' },
    input: {},
  })
  assert.equal(taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-ok', 'confirm-transition': true, input: startPayload('n2') } }).action, 'node.start')
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-bad', 'confirm-transition': 'yes', input: startPayload('n2') } }), /invalid task CLI/)
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.view.get', 'confirm-transition': true, input: JSON.stringify({ scope: { projectId: 'p', taskId: 't' } }) } }), /invalid task CLI/)

  let now = 1_000_000
  const guard = new TaskCliTransitionGuard({ windowMs: 60_000, now: () => now })
  let forwarded = 0
  const commit = async (command: unknown) => {
    forwarded++
    const action = (command as { action: string }).action
    const status = action === 'node.complete' && (command as { input?: { taskGoalAchieved?: boolean } }).input?.taskGoalAchieved ? 'completed' : 'in-progress'
    return { contractVersion: 1, state: 'committed', data: { task: { status } } }
  }

  const first = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.complete', 'operation-id': 'op-1', input: completePayload('n1') } }, commit, { guard, turnId: 'turn-a' })
  assert.equal(first.status, 'ok')
  assert.match(String((first.value as { nextStep?: string }).nextStep ?? ''), /summarize the outcome and ask the user/i)
  assert.equal(forwarded, 1)

  const retrySame = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.complete', 'operation-id': 'op-1', input: completePayload('n1') } }, commit, { guard, turnId: 'turn-a' })
  assert.equal(retrySame.status, 'ok')
  assert.equal(forwarded, 2)

  const blockedStart = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-2', input: startPayload('n2') } }, commit, { guard, turnId: 'turn-a' })
  assert.equal(blockedStart.status, 'rejected')
  assert.equal(blockedStart.error.code, 'invalid-input')
  assert.match(blockedStart.error.message, /confirmation-required.*--confirm-transition/)
  assert.equal(forwarded, 2)

  const confirmedStart = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-2', 'confirm-transition': true, input: startPayload('n2') } }, commit, { guard, turnId: 'turn-a' })
  assert.equal(confirmedStart.status, 'ok')
  assert.equal(forwarded, 3)

  const windowGuard = new TaskCliTransitionGuard({ windowMs: 60_000, now: () => now })
  const win1 = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.complete', 'operation-id': 'op-w1', input: completePayload('n1') } }, commit, { guard: windowGuard })
  assert.equal(win1.status, 'ok')
  const winBlocked = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-w2', input: startPayload('n2') } }, commit, { guard: windowGuard })
  assert.equal(winBlocked.status, 'rejected')
  now += 61_000
  const winAllowed = await executeTaskKernelCli({ action: 'unified-task.cli.write', values: { kind: 'node.start', 'operation-id': 'op-w2', input: startPayload('n2') } }, commit, { guard: windowGuard })
  assert.equal(winAllowed.status, 'ok')
})

caseTest('standalone flat --project/--task/--node flags, list limit defaults, and tolerant task material download scopes prevent first-turn CLI failures', {
  category: 'unit',
  reason: 'Regression for uc-e2e-01-seg / uc-agt-04 / uc-tc-02: verifies flat standalone --project/--task/--node on task read|write, default limit=20 on task.list/node.list/task.material.list, tolerant scope.nodeId & --material + --input scope on task.material.download, actionable missing-nodeId hints, and bilingual Skill trigger coverage.',
}, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const { taskMaterialCli, taskMaterialCliCommand } = await import('../../../domain/team-collaboration/src/client/task-materials.js')

  for (const contribution of taskKernelCliContributions) {
    assert.ok(contribution.definition.options?.some(opt => opt.name === 'project' && opt.type === 'string'), `${contribution.id} exposes --project`)
  }
  const flatNodeCtx = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.context.get', project: 'proj-1', task: 'task-1', node: 'node-1' } })
  assert.deepEqual(flatNodeCtx, { contractVersion: 1, action: 'node.context.get', scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' } })

  const flatTaskList = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.list', project: 'proj-1', query: '验收' } })
  assert.deepEqual(flatTaskList, { contractVersion: 1, action: 'task.list', scope: { projectId: 'proj-1' }, input: { query: '验收', limit: 20 } })
  const jsonTaskListDefaultLimit = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.list', input: JSON.stringify({ scope: { projectId: 'proj-1' } }) } })
  assert.deepEqual(jsonTaskListDefaultLimit, { contractVersion: 1, action: 'task.list', scope: { projectId: 'proj-1' }, input: { limit: 20 } })
  const flatNodeList = taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.list', project: 'proj-1', task: 'task-1' } })
  assert.deepEqual(flatNodeList, { contractVersion: 1, action: 'node.list', scope: { projectId: 'proj-1', taskId: 'task-1' }, input: { limit: 20 } })

  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.summary.get', project: 'proj-2', input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1' } }) } }), /conflicts/)
  const boundCtx = JSON.stringify({ contractVersion: 1, componentId: 'team-collaboration', scope: { projectId: 'p', taskId: 't', nodeId: 'n' }, authority: { subject: 'member', serviceBindingId: 'sha256:' + 'a'.repeat(64) }, source: { sessionId: 's', cwd: '/work', owner: { adapterId: 'chrys', instanceId: '/icode', environment: 'local' } }, locator: { requestId: 'r', componentId: 'team-collaboration' } })
  assert.throws(() => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'task.summary.get', context: boundCtx, project: 'p', 'query-target': JSON.stringify({ taskId: 't2' }) } }), /no other explicit scope/)

  assert.throws(
    () => taskKernelCliCommand({ action: 'unified-task.cli.read', values: { kind: 'node.context.get', project: 'proj-1', task: 'task-1' } }),
    /missing required scope field\(s\): nodeId.*--node <nodeId>/,
  )

  const dlWithNodeInScope = taskMaterialCliCommand({
    action: 'task.material.download',
    values: { input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' }, input: { materialId: 'analysis-prd', version: 1 } }) },
  })
  assert.equal(dlWithNodeInScope.action, 'task.material.download')
  if (dlWithNodeInScope.action === 'task.material.download') {
    assert.deepEqual(dlWithNodeInScope.download, { scope: { projectId: 'proj-1', taskId: 'task-1' }, materialId: 'analysis-prd', version: 1 })
  }

  const dlMixedFlagAndScope = taskMaterialCliCommand({
    action: 'task.material.download',
    values: { material: 'analysis-prd', version: 1, input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1', nodeId: 'node-1' } }) },
  })
  assert.equal(dlMixedFlagAndScope.action, 'task.material.download')
  if (dlMixedFlagAndScope.action === 'task.material.download') {
    assert.deepEqual(dlMixedFlagAndScope.download, { scope: { projectId: 'proj-1', taskId: 'task-1' }, materialId: 'analysis-prd', version: 1 })
  }

  assert.throws(
    () => taskMaterialCliCommand({ action: 'task.material.download', values: { material: 'analysis-prd', input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1' }, input: { materialId: 'other' } }) } }),
    /at most one of --material or --input\.input/,
  )
  assert.throws(
    () => taskMaterialCliCommand({ action: 'task.material.download', values: { input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1', rogue: 'x' }, input: { materialId: 'analysis-prd' } }) } }),
    /unexpected field\(s\) rogue/,
  )

  const listDef = taskMaterialCli.find(item => item.id === 'task-material-list')
  assert.ok(listDef?.definition.options?.some(opt => opt.name === 'project'))
  assert.equal(listDef?.definition.options?.find(opt => opt.name === 'input')?.required, undefined)
  const flatMatList = taskMaterialCliCommand({ action: 'task.material.list', values: { project: 'proj-1', task: 'task-1' } })
  assert.equal(flatMatList.action, 'task.material.list')
  if (flatMatList.action === 'task.material.list') {
    assert.deepEqual(flatMatList.command, { contractVersion: 1, action: 'task.material.list', scope: { projectId: 'proj-1', taskId: 'task-1' }, input: { limit: 20 } })
  }

  const skillMd = await readFile(new URL('../../../../.agents/skills/teams-collaboration/SKILL.md', import.meta.url), 'utf8')
  const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skillMd)?.[1] ?? ''
  assert.match(frontmatter, /icode-teams/)
  assert.match(frontmatter, /Teams 协作/)
  assert.match(frontmatter, /环境资源/)
  assert.match(skillMd, /business projects search --query "<name>" --limit 20 --json/)
})

caseTest('task CLI exposes primaryDomain, relatedDomains, domainKeys filter and task.attributes.update', { category: 'unit', reason: 'CLI must allow creating, filtering and updating task blueprint domains including the reserved "other" bucket.' }, async () => {
  const { taskKernelCliContributions } = await import('../../../domain/team-collaboration/src/client/task-kernel-cli.js')
  const actions = Object.assign({}, ...taskKernelCliContributions.map(command => command.documentation?.actions))
  const schemas = new Ajv({ allErrors: true })

  const createPayload = {
    scope: { projectId: 'proj-1' },
    input: {
      title: '蓝图归属任务',
      goal: '验证 CLI 领域参数',
      completionCriteria: '通过校验',
      primaryDomain: 'area-collaboration',
      relatedDomains: ['plat-client'],
    },
  }
  assert.equal(schemas.validate(actions['task.create'].inputSchema, createPayload), true)
  const createCmd = taskKernelCliCommand({
    action: 'unified-task.cli.write',
    values: { kind: 'task.create', 'operation-id': 'op-create-domain', input: JSON.stringify(createPayload) },
  })
  assert.equal(createCmd.action, 'task.create')
  assert.equal((createCmd as { input: { primaryDomain?: string; relatedDomains?: string[] } }).input.primaryDomain, 'area-collaboration')
  assert.deepEqual((createCmd as { input: { relatedDomains?: string[] } }).input.relatedDomains, ['plat-client'])

  const createOther = taskKernelCliCommand({
    action: 'unified-task.cli.write',
    values: {
      kind: 'task.create',
      'operation-id': 'op-create-other',
      input: JSON.stringify({ scope: { projectId: 'proj-1' }, input: { title: '杂项任务', goal: '处理杂项', completionCriteria: '完成', primaryDomain: 'other' } }),
    },
  })
  assert.equal((createOther as { input: { primaryDomain?: string } }).input.primaryDomain, 'other')

  const updatePayload = {
    scope: { projectId: 'proj-1', taskId: 'task-1' },
    expected: { taskRevision: 2 },
    input: { primaryDomain: 'other', relatedDomains: ['area-collaboration'] },
  }
  assert.equal(schemas.validate(actions['task.attributes.update'].inputSchema, updatePayload), true)
  const updateCmd = taskKernelCliCommand({
    action: 'unified-task.cli.write',
    values: { kind: 'task.attributes.update', 'operation-id': 'op-attr-domain', input: JSON.stringify(updatePayload) },
  })
  assert.equal(updateCmd.action, 'task.attributes.update')
  assert.equal((updateCmd as { input: { primaryDomain?: string } }).input.primaryDomain, 'other')

  const listPayload = { scope: { projectId: 'proj-1' }, input: { limit: 20, domainKeys: ['area-collaboration', 'other'] } }
  assert.equal(schemas.validate(actions['task.list'].inputSchema, listPayload), true)
  const listCmd = taskKernelCliCommand({
    action: 'unified-task.cli.read',
    values: { kind: 'task.list', input: JSON.stringify(listPayload) },
  })
  assert.equal(listCmd.action, 'task.list')
  assert.deepEqual((listCmd as { input: { domainKeys?: string[] } }).input.domainKeys, ['area-collaboration', 'other'])

  assert.throws(
    () => taskKernelCliCommand({
      action: 'unified-task.cli.write',
      values: { kind: 'task.create', 'operation-id': 'op-bad-domain', input: JSON.stringify({ scope: { projectId: 'proj-1' }, input: { title: 'T', goal: 'G', completionCriteria: 'C', primaryDomain: 'bad key' } }) },
    }),
    /input\.primaryDomain/,
  )
  assert.throws(
    () => taskKernelCliCommand({
      action: 'unified-task.cli.write',
      values: { kind: 'task.attributes.update', 'operation-id': 'op-no-exp', input: JSON.stringify({ scope: { projectId: 'proj-1', taskId: 'task-1' }, input: { primaryDomain: 'other' } }) },
    }),
    /missing required "expected" object/,
  )
})

caseTest('team.delivery.summary validates strict contract fields and client forwarding', { category: 'unit', reason: 'Verifies team.delivery.summary command validation, UTC timestamp checks, unknown key rejection, manifest peerActions exposure, and client forwarding to team-collaboration-server.' }, async () => {
  const { checkedCommand } = await import('../../../domain/team-collaboration/src/contract.js')
  assert.deepEqual(
    checkedCommand({ action: 'team.delivery.summary', teamId: 'team-alpha' }),
    { action: 'team.delivery.summary', teamId: 'team-alpha' },
  )
  assert.deepEqual(
    checkedCommand({
      action: 'team.delivery.summary',
      teamId: 'team-alpha',
      from: '2026-01-01T00:00:00Z',
      to: '2026-02-01T00:00:00.500Z',
    }),
    {
      action: 'team.delivery.summary',
      teamId: 'team-alpha',
      from: '2026-01-01T00:00:00Z',
      to: '2026-02-01T00:00:00.500Z',
    },
  )

  assert.deepEqual(
    checkedCommand({ action: 'team.delivery.summary', mine: true }),
    { action: 'team.delivery.summary', mine: true },
  )
  assert.deepEqual(
    checkedCommand({ action: 'team.delivery.summary', teamId: 'team-alpha', mine: true }),
    { action: 'team.delivery.summary', teamId: 'team-alpha', mine: true },
  )

  for (const invalid of [
    { action: 'team.delivery.summary' },
    { action: 'team.delivery.summary', mine: false },
    { action: 'team.delivery.summary', teamId: 'team-alpha', mine: 'yes' },
    { action: 'team.delivery.summary', teamId: '' },
    { action: 'team.delivery.summary', teamId: '  team-alpha  ' },
    { action: 'team.delivery.summary', teamId: 'a'.repeat(129) },
    { action: 'team.delivery.summary', teamId: 'team-alpha', extra: true },
    { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-01-01' },
    { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-01-01T00:00:00+08:00' },
    { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-02-30T00:00:00Z' },
    { action: 'team.delivery.summary', teamId: 'team-alpha', to: null },
    { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-02-01T00:00:00Z', to: '2026-02-01T00:00:00Z' },
    { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-02-02T00:00:00Z', to: '2026-02-01T00:00:00Z' },
  ]) {
    assert.throws(() => checkedCommand(invalid), /invalid team collaboration command/)
  }

  const manifest = JSON.parse(await readFile(new URL('../../../domain/team-collaboration/manifest.json', import.meta.url), 'utf8')) as {
    service: { peerActions: string[] }
  }
  assert.equal(manifest.service.peerActions.includes('team.delivery.summary'), true)

  Object.assign(globalThis, { BUNDLE_VERSION: '1.0.0' })
  const { default: setupClient } = await import('../../../domain/team-collaboration/src/client/index.js')
  const { observedTestContext } = await import('../../../../engineering/testing/observed-operation-flow.js')
  const carrier = observedTestContext('team-delivery-client-forward')
  try {
    setupClient(carrier.context, { dataDir: '/tmp', businessUrl: 'http://127.0.0.1:45831' } as never)
    const plugin = carrier.context.get('team-collaboration') as {
      call(input: unknown, callPlugin?: (componentId: string, command: unknown) => Promise<unknown>): Promise<unknown>
    }
    const forwarded: Array<{ componentId: string; command: unknown }> = []
    const stubResponse = { contractVersion: 1, teamId: 'team-alpha', projects: [], totals: { total: 0, completed: 0, inProgress: 0, notStarted: 0, cancelled: 0, bugCount: 0, bugRate: 0, medianCycleHours: null }, byDomain: [], linkedSessions: [] }
    const result = await plugin.call(
      { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-01-01T00:00:00Z', to: '2026-01-31T00:00:00Z' },
      async (componentId, command) => {
        forwarded.push({ componentId, command })
        return stubResponse
      },
    )
    assert.deepEqual(result, stubResponse)
    assert.deepEqual(forwarded, [{
      componentId: 'account-access',
      command: {
        action: 'invoke',
        componentId: 'team-collaboration-server',
        input: { action: 'team.delivery.summary', teamId: 'team-alpha', from: '2026-01-01T00:00:00Z', to: '2026-01-31T00:00:00Z' },
      },
    }])
    await assert.rejects(
      plugin.call({ action: 'team.delivery.summary', teamId: '' }, async () => stubResponse),
      { status: 400 },
    )
  } finally {
    await carrier.context.fiber.dispose()
  }
})
